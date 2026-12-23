import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { test } from "node:test";

import orchestratorExtension from "../../orchestrator/index.ts";
import {
	POLICY_SKILL_UNLOCK_ENTRY_TYPE,
	createPolicySession,
	reconstructUnlockedSkills,
} from "../../orchestrator/policy.ts";
import { createFakeHost, type FakeHost } from "./fake-pi.ts";
import { withEnv } from "./helpers.ts";

const WORKFLOW_ENTRY = "orchestrator-policy-skill-workflow";
let toolCallCounter = 0;

async function workflowModule() {
	return await import("../../orchestrator/skill-workflow.ts");
}

async function tempDir(): Promise<string> {
	return await mkdtemp(path.join(tmpdir(), "uce-12-workflow-"));
}

async function startParent(cwd: string, branch: Record<string, unknown>[] = []): Promise<FakeHost> {
	const host = createFakeHost({
		sessionId: `session:${path.basename(cwd)}`,
		sessionFile: path.join(cwd, "session.jsonl"),
		cwd,
		branch,
		hasUI: true,
		trusted: true,
	});
	host.ctx.ui.confirm = async () => true;
	const append = host.pi.appendEntry.bind(host.pi);
	host.pi.appendEntry = (customType: string, data?: unknown) => {
		append(customType, data);
		branch.push({
			type: "custom",
			id: `entry-${branch.length}`,
			customType,
			data: structuredClone(data),
		});
	};
	orchestratorExtension(host.pi, { role: "parent" });
	await host.fire("session_start", {});
	await host.fire("before_agent_start", { prompt: "!direct run the UCE-12 workflow fixture" });
	return host;
}

async function fireToolHook(host: FakeHost, payload: Record<string, unknown>): Promise<unknown> {
	const event = { type: "tool_call", ...payload };
	let result: unknown;
	for (const handler of host.handlers.get("tool_call") ?? []) {
		const value = await handler(event, host.ctx);
		if (value !== undefined) result = value;
		if (value !== null && typeof value === "object" && (value as { block?: unknown }).block === true) {
			return value;
		}
	}
	return result;
}

async function readSkill(host: FakeHost, skill: string, input: Record<string, unknown> = {}) {
	return await fireToolHook(host, {
		toolName: "read",
		toolCallId: `call:${skill}:${++toolCallCounter}`,
		input: { path: `skills/${skill}/SKILL.md`, ...input },
	});
}

function assertBlocked(value: unknown, skill: string): void {
	assert.equal((value as { block?: unknown } | undefined)?.block, true, `expected ${skill} to be locked`);
	assert.match((value as { reason?: string } | undefined)?.reason ?? "", new RegExp(skill, "i"));
}

function workflowEntries(branch: readonly Record<string, unknown>[]): Record<string, unknown>[] {
	return branch.filter(
		(entry) => entry.type === "custom" && entry.customType === WORKFLOW_ENTRY,
	);
}

function entryData(entry: Record<string, unknown> | undefined): Record<string, unknown> {
	assert.ok(entry, "missing workflow entry");
	assert.equal(typeof entry.data, "object");
	return entry.data as Record<string, unknown>;
}

test("UCE-12 public workflow state requires explicit user transitions and never reconstructs legacy authority", async () => {
	const { SkillWorkflowStore, reconstructSkillWorkflows } = await workflowModule();
	const ids = ["workflow:a", "workflow:b"];
	const store = new SkillWorkflowStore({
		createWorkflowId: () => ids.shift() ?? "workflow:unexpected",
		now: () => 123,
	});
	const committed: unknown[] = [];
	const commit = (record: unknown) => committed.push(record);
	const activated = store.activate("to-spec", "interactive", commit);
	assert.equal(activated.changed, true);
	assert.deepEqual(store.getUnlockedSkills(), new Set(["to-spec"]));
	assert.equal(store.getUnlockedSkills().has("implement"), false);
	assert.equal(committed.length, 1);
	assert.deepEqual(committed[0], {
		version: 1,
		action: "activate",
		skillId: "to-spec",
		workflowId: "workflow:a",
		state: "active",
		activatedBy: "user",
		at: 123,
	});

	const crossSkillTerminal = store.complete("implement", "workflow:a", "interactive", commit);
	assert.equal(crossSkillTerminal.changed, false);
	assert.equal(crossSkillTerminal.rejection?.code, "workflow-skill-mismatch");
	assert.deepEqual(store.getUnlockedSkills(), new Set(["to-spec"]));
	assert.equal(committed.length, 1);

	const agent = store.activate("implement", "extension", commit);
	assert.equal(agent.changed, false);
	assert.equal(agent.rejection?.code, "agent-activation-denied");
	assert.deepEqual(store.getUnlockedSkills(), new Set(["to-spec"]));
	assert.equal(committed.length, 1);

	const completed = store.complete("to-spec", "workflow:a", "interactive", commit);
	assert.equal(completed.changed, true);
	assert.equal(completed.activation?.state, "completed");
	assert.deepEqual(store.getUnlockedSkills(), new Set());
	const replay = store.resume("to-spec", "workflow:a", "interactive", commit);
	assert.equal(replay.changed, false);
	assert.equal(replay.rejection?.code, "workflow-not-active");
	assert.deepEqual(store.getUnlockedSkills(), new Set());

	const legacy = [
		{
			type: "custom",
			customType: POLICY_SKILL_UNLOCK_ENTRY_TYPE,
			data: { skill: "implement", state: "active", workflowId: "workflow:legacy" },
		},
	];
	assert.deepEqual(reconstructUnlockedSkills(legacy), new Set());
	assert.deepEqual(reconstructSkillWorkflows(legacy), []);
	const restarted = new SkillWorkflowStore();
	restarted.reconstruct(legacy);
	assert.deepEqual(restarted.getUnlockedSkills(), new Set());
	const rpcUser = new SkillWorkflowStore({ createWorkflowId: () => "workflow:rpc" });
	assert.equal(rpcUser.activate("to-spec", "rpc").changed, true);
	assert.deepEqual(rpcUser.getUnlockedSkills(), new Set(["to-spec"]));
	assert.equal(rpcUser.getUnlockedSkills().has("implement"), false);
});

test("UCE-12 actual user hook keeps one named workflow active across turns and compaction, then completion relocks it", async () => {
	const cwd = await tempDir();
	const branch: Record<string, unknown>[] = [];
	try {
		await withEnv({ PI_CODING_AGENT_DIR: path.join(cwd, "agent"), PI_ALLOW_CAPABILITIES: "*" }, async () => {
			const host = await startParent(cwd, branch);
			assertBlocked(await readSkill(host, "to-spec"), "to-spec");
			const invoked = await host.fire("input", { text: "/skill:to-spec design this", source: "interactive" });
			assert.equal(invoked, undefined, "normal user skill expansion must continue");
			const activated = entryData(workflowEntries(branch).at(-1));
			assert.equal(activated.action, "activate");
			assert.equal(activated.skillId, "to-spec");
			assert.equal(activated.state, "active");
			assert.equal(activated.activatedBy, "user");
			const workflowId = String(activated.workflowId);
			assert.match(workflowId, /^workflow:/);
			assert.equal(await readSkill(host, "to-spec"), undefined);
			assertBlocked(await readSkill(host, "implement"), "implement");

			await host.fire("turn_start", {});
			await host.fire("before_agent_start", { prompt: "continue the same workflow" });
			assert.equal(await readSkill(host, "to-spec"), undefined);
			await host.fire("session_compact", {});
			assert.equal(await readSkill(host, "to-spec"), undefined, "compaction reconstructed no session-wide state");
			const compactedMessages = JSON.stringify(host.messages);
			assert.equal(compactedMessages.includes(workflowId), true);
			assert.equal(compactedMessages.includes("compaction-restore"), true);

			const push = await fireToolHook(host, {
				toolName: "bash",
				toolCallId: "call:skill-cannot-grant-push",
				input: { command: "git push origin main" },
			});
			assert.equal((push as { block?: unknown } | undefined)?.block, true);
			assert.match((push as { reason?: string } | undefined)?.reason ?? "", /approval-(?:required|denied)/);

			const completed = await host.fire("input", {
				text: `/skill-workflow complete to-spec ${workflowId}`,
				source: "interactive",
			});
			assert.deepEqual(completed, { action: "handled" });
			assert.equal(entryData(workflowEntries(branch).at(-1)).state, "completed");
			assertBlocked(await readSkill(host, "to-spec"), "to-spec");
			assertBlocked(await readSkill(host, "implement"), "implement");

			const beforeAgentAttempt = workflowEntries(branch).length;
			const agentInvocation = await host.fire("input", { text: "/skill:to-spec replay", source: "extension" });
			assert.deepEqual(agentInvocation, { action: "handled" });
			assert.equal(workflowEntries(branch).length, beforeAgentAttempt);
			assertBlocked(await readSkill(host, "to-spec"), "to-spec");

			await host.fire("input", { text: "/skill:to-spec explicit-new-workflow", source: "interactive" });
			const reactivated = entryData(workflowEntries(branch).at(-1));
			assert.equal(reactivated.state, "active");
			assert.notEqual(reactivated.workflowId, workflowId);
			assert.equal(await readSkill(host, "to-spec"), undefined);
		});
	} finally {
		await rm(cwd, { recursive: true, force: true });
	}
});

test("UCE-12 abandonment is a separate terminal transition and post-terminal agent resume denies", async () => {
	const cwd = await tempDir();
	const branch: Record<string, unknown>[] = [];
	try {
		await withEnv({ PI_CODING_AGENT_DIR: path.join(cwd, "agent") }, async () => {
			const host = await startParent(cwd, branch);
			await host.fire("input", { text: "/implement build this", source: "interactive" });
			const workflowId = String(entryData(workflowEntries(branch).at(-1)).workflowId);
			assert.equal(await readSkill(host, "implement"), undefined);
			const abandoned = await host.fire("input", {
				text: `/skill-workflow abandon implement ${workflowId}`,
				source: "interactive",
			});
			assert.deepEqual(abandoned, { action: "handled" });
			assert.equal(entryData(workflowEntries(branch).at(-1)).state, "abandoned");
			assertBlocked(await readSkill(host, "implement"), "implement");
			const agentResume = await host.fire("input", {
				text: `/skill-workflow resume implement ${workflowId}`,
				source: "extension",
			});
			assert.deepEqual(agentResume, { action: "handled" });
			assertBlocked(await readSkill(host, "implement"), "implement");
			assertBlocked(await readSkill(host, "to-spec"), "to-spec");
		});
	} finally {
		await rm(cwd, { recursive: true, force: true });
	}
});

test("UCE-12 restart and cross-workflow replay grant nothing without explicit user resumption", async () => {
	const cwd = await tempDir();
	const branch: Record<string, unknown>[] = [
		{
			type: "custom",
			id: "legacy-unlock",
			customType: POLICY_SKILL_UNLOCK_ENTRY_TYPE,
			data: { skill: "to-spec", at: 1 },
		},
		{
			type: "custom",
			id: "historic-active",
			customType: WORKFLOW_ENTRY,
			data: {
				version: 1,
				action: "activate",
				skillId: "implement",
				workflowId: "workflow:historic",
				state: "active",
				activatedBy: "user",
				at: 2,
			},
		},
	];
	try {
		await withEnv({ PI_CODING_AGENT_DIR: path.join(cwd, "agent") }, async () => {
			const host = await startParent(cwd, branch);
			assertBlocked(await readSkill(host, "to-spec"), "to-spec");
			assertBlocked(await readSkill(host, "implement"), "implement");
			assert.equal(branch.some((entry) => entry.id === "legacy-unlock"), true, "audit history was erased");
			assert.deepEqual(reconstructUnlockedSkills(branch), new Set());

			const agentResume = await host.fire("input", {
				text: "/skill-workflow resume implement workflow:historic",
				source: "extension",
			});
			assert.deepEqual(agentResume, { action: "handled" });
			assertBlocked(await readSkill(host, "implement"), "implement");

			const userResume = await host.fire("input", {
				text: "/skill-workflow resume implement workflow:historic",
				source: "interactive",
			});
			assert.deepEqual(userResume, { action: "handled" });
			assert.equal(await readSkill(host, "implement"), undefined);
			assertBlocked(await readSkill(host, "to-spec"), "to-spec");

			await host.fire("input", { text: "/skill:to-spec another-workflow", source: "interactive" });
			assert.equal(await readSkill(host, "to-spec"), undefined);
			assertBlocked(
				await readSkill(host, "implement", { workflowId: "workflow:historic" }),
				"implement",
			);
			const crossWorkflowAgentReplay = await host.fire("input", {
				text: "/skill-workflow resume implement workflow:historic",
				source: "extension",
			});
			assert.deepEqual(crossWorkflowAgentReplay, { action: "handled" });
			assert.equal(await readSkill(host, "to-spec"), undefined);
			assertBlocked(await readSkill(host, "implement"), "implement");

			const restarted = await startParent(cwd, branch);
			assertBlocked(await readSkill(restarted, "to-spec"), "to-spec");
			assertBlocked(await readSkill(restarted, "implement"), "implement");
			const restartedResume = await restarted.fire("input", {
				text: "/skill-workflow resume implement workflow:historic",
				source: "interactive",
			});
			assert.deepEqual(restartedResume, { action: "handled" });
			assert.equal(await readSkill(restarted, "implement"), undefined);
			assertBlocked(await readSkill(restarted, "to-spec"), "to-spec");
			await restarted.fire("input", { text: "/skill:to-spec fresh-after-restart", source: "interactive" });
			assert.equal(await readSkill(restarted, "to-spec"), undefined);
			assertBlocked(await readSkill(restarted, "implement"), "implement");
		});
	} finally {
		await rm(cwd, { recursive: true, force: true });
	}
});

test("PR8 R16 locked-skill denial is structured and suppresses equivalent retries", async () => {
	const records: Record<string, unknown>[] = [];
	const policy = createPolicySession({
		actor: "parent",
		onRejectionRecord: (record) => records.push(record as unknown as Record<string, unknown>),
	});
	policy.reconstruct({
		cwd: process.cwd(),
		sessionManager: { getSessionId: () => "session:r16-locked", getBranch: () => [] },
	} as never);
	const ctx = { hasUI: false, ui: {} } as never;
	const first = await policy.evaluateToolCall(
		{ type: "tool_call", toolName: "read", toolCallId: "call:r16-1", input: { path: "skills/implement/SKILL.md" } },
		ctx,
	);
	const second = await policy.evaluateToolCall(
		{ type: "tool_call", toolName: "read", toolCallId: "call:r16-2", input: { path: "skills/implement/SKILL.md" } },
		ctx,
	);
	assert.match(first?.reason ?? "", /source=workflow/);
	assert.match(first?.reason ?? "", /equivalenceKey=workflow:user-only-skill:implement:v1/);
	assert.match(second?.reason ?? "", /duplicate nonretryable rejection suppressed/);
	assert.match(second?.reason ?? "", /suppressionCount=1/);
	assert.equal(records.length, 2);
	assert.equal(records[0]?.source, "workflow");
	assert.equal(records[0]?.decidedBy, "default");
	assert.equal(records[0]?.retryable, false);
	assert.equal(records[0]?.equivalenceKey, "workflow:user-only-skill:implement:v1");
	assert.equal(records[1]?.action, "suppressed");
	assert.equal(records[1]?.suppressionCount, 1);
});

test("PR8 R9 transformed user-only activation requires explicit confirmation", async () => {
	const cwd = await tempDir();
	try {
		await withEnv({ PI_CODING_AGENT_DIR: path.join(cwd, "agent") }, async () => {
			const policy = createPolicySession({ actor: "parent" });
			const appended: { customType: string; data: unknown }[] = [];
			const pi = {
				appendEntry: (customType: string, data?: unknown) => appended.push({ customType, data }),
				sendMessage: () => undefined,
			} as never;
			policy.reconstruct({
				cwd,
				sessionManager: { getSessionId: () => "session:r9-confirmation", getBranch: () => [] },
			} as never);
			let confirmCalls = 0;
			const declined = await policy.handleInput(
				{ text: "/skill:to-spec transformed text", source: "interactive" },
				{ hasUI: true, ui: { confirm: async () => { confirmCalls += 1; return false; } } } as never,
				pi,
			);
			assert.deepEqual(declined, { action: "handled" });
			assert.equal(confirmCalls, 1);
			assert.deepEqual(policy.getUnlockedSkills(), new Set());
			const accepted = await policy.handleInput(
				{ text: "/skill:to-spec explicit text", source: "interactive" },
				{ hasUI: true, ui: { confirm: async () => { confirmCalls += 1; return true; } } } as never,
				pi,
			);
			assert.equal(accepted, undefined);
			assert.equal(confirmCalls, 2);
			assert.deepEqual(policy.getUnlockedSkills(), new Set(["to-spec"]));
		});
	} finally {
		await rm(cwd, { recursive: true, force: true });
	}
});

test("UCE-12 policy session exposes current workflow state and handled invalid commands without authority changes", async () => {
	const cwd = await tempDir();
	try {
		await withEnv({ PI_CODING_AGENT_DIR: path.join(cwd, "agent") }, async () => {
			const policy = createPolicySession({
				actor: "parent",
				createSkillWorkflowId: (() => {
					let id = 0;
					return () => `workflow:test-${++id}`;
				})(),
			});
			const appended: { customType: string; data: unknown }[] = [];
			const pi = {
				appendEntry: (customType: string, data?: unknown) => appended.push({ customType, data }),
				sendMessage: () => undefined,
			} as never;
			policy.reconstruct({
				cwd,
				sessionManager: { getSessionId: () => "session:workflow-test", getBranch: () => [] },
			} as never);
			const ctx = { hasUI: true, ui: { confirm: async () => true, notify: () => undefined } } as never;
			const invalid = await policy.handleInput({ text: "/skill-workflow complete to-spec", source: "interactive" }, ctx, pi);
			assert.deepEqual(invalid, { action: "handled" });
			assert.deepEqual(policy.getUnlockedSkills(), new Set());
			assert.equal(appended.length, 0);
			const headless = await policy.handleInput(
				{ text: "/skill:to-spec fixture", source: "interactive" },
				{ hasUI: false, ui: {} } as never,
				pi,
			);
			assert.deepEqual(headless, { action: "handled" });
			assert.deepEqual(policy.getUnlockedSkills(), new Set());
			await policy.handleInput({ text: "/skill:to-spec fixture", source: "interactive" }, ctx, pi);
			assert.deepEqual(policy.getUnlockedSkills(), new Set(["to-spec"]));
			assert.equal(policy.getCurrentSkillWorkflow()?.workflowId, "workflow:test-1");
			assert.equal(policy.getSkillWorkflows().length, 1);
			const status = await policy.handleInput({ text: "/skill-workflow status", source: "interactive" }, ctx, pi);
			assert.deepEqual(status, { action: "handled" });
			assert.deepEqual(policy.getUnlockedSkills(), new Set(["to-spec"]));
		});
	} finally {
		await rm(cwd, { recursive: true, force: true });
	}
});
