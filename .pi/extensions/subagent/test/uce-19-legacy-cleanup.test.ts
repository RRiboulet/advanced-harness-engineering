import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { test } from "node:test";

import orchestratorExtension from "../../orchestrator/index.ts";
import { GATE_OVERRIDE_ENTRY_TYPE } from "../../orchestrator/gate.ts";
import {
	WORKER_LAUNCH_ENV,
	createPolicySession,
	resolveRepoPolicyContext,
	sessionPolicyFile,
} from "../../orchestrator/events.ts";
import { createFakeHost, type FakeHost } from "./fake-pi.ts";
import { withEnv } from "./helpers.ts";

const LEGACY_EVENT_EXPORTS = [
	"ALLOW_CAPABILITIES_ENV",
	"LEGACY_WORKER_CAPABILITIES_ENV",
	"POLICY_SKILL_UNLOCK_ENTRY_TYPE",
	"LEGACY_POLICY_SKILL_UNLOCK_ENTRY_TYPE",
	"parseAllowedCapabilitiesEnv",
	"inspectLegacyAuthorityEnv",
	"buildLegacyMigrationReport",
	"formatLegacyMigrationReport",
	"reconstructUnlockedSkills",
];

function blocked(value: unknown): value is { block: true; reason?: string } {
	return value !== null && typeof value === "object" && (value as { block?: unknown }).block === true;
}

async function fireTool(host: FakeHost, payload: Record<string, unknown>): Promise<unknown> {
	const event = { type: "tool_call", ...payload };
	let result: unknown;
	for (const handler of host.handlers.get("tool_call") ?? []) {
		const value = await handler(event, host.ctx);
		if (value !== undefined) result = value;
		if (blocked(value)) return value;
	}
	return result;
}

async function startParent(cwd: string, sessionFile: string): Promise<FakeHost> {
	const host = createFakeHost({
		sessionId: "session:uce19-parent",
		sessionFile,
		cwd,
		hasUI: true,
		trusted: true,
		model: { provider: "example", id: "parent/model" },
	});
	host.ctx.ui.select = async () => "Deny";
	host.ctx.ui.confirm = async () => true;
	Object.assign(host.pi, {
		getFlag: () => undefined,
		getActiveTools: () => ["read", "bash", "edit", "write", "codemode"],
		setActiveTools: () => undefined,
		getThinkingLevel: () => "medium",
		registerMessageRenderer: () => undefined,
		registerEntryRenderer: () => undefined,
	});
	orchestratorExtension(host.pi, { role: "parent" });
	await host.fire("session_start", {});
	return host;
}

test("UCE-19 runtime manifest exposes no retired legacy authority entry points", async () => {
	const events = (await import("../../orchestrator/events.ts")) as Record<string, unknown>;
	for (const name of LEGACY_EVENT_EXPORTS) {
		assert.equal(events[name], undefined, `retired legacy export must be absent: ${name}`);
	}
	const gate = (await import("../../orchestrator/gate.ts")) as Record<string, unknown>;
	assert.equal(gate.GATE_OVERRIDE_TOOL, undefined, "model-callable orchestrator_override tool must be absent");
});

test("UCE-19 legacy env, conversion, and override inputs cannot authorize or reactivate policy", async () => {
	const root = await mkdtemp(path.join(tmpdir(), "uce19-legacy-"));
	const cwd = path.join(root, "repo");
	const agentDir = path.join(root, "agent");
	const sessionFile = path.join(agentDir, "parent.jsonl");
	try {
		await mkdir(cwd, { recursive: true });
		await mkdir(agentDir, { recursive: true });
		await withEnv(
			{
				PI_CODING_AGENT_DIR: agentDir,
				PI_ALLOW_CAPABILITIES: "git:push,env:deploy,*",
				PI_SUBAGENT_CAPABILITIES: "git:push,system:sudo",
				PI_SUBAGENT_WORKER_LAUNCH: undefined,
				PI_SUBAGENT_CHILD: undefined,
				PI_SUBAGENT_RPC: undefined,
				PI_SUBAGENT_ROLE: undefined,
				PI_ORCHESTRATOR_ROLE: undefined,
				PI_TMUX_SUBAGENT_CHILD: undefined,
			},
			async () => {
				const host = await startParent(cwd, sessionFile);
				assert.equal(host.tools.has("orchestrator_override"), false, "model override tool is not registered");
				assert.equal(
					host.notifications.some((entry) => /Legacy .*deprecated|migration report/i.test(entry.message)),
					false,
					"legacy env warnings/migration compatibility path is gone",
				);
				const push = await fireTool(host, {
					toolName: "bash",
					toolCallId: "call:uce19:legacy-push",
					input: { command: "git push origin main" },
				});
				assert.ok(blocked(push), "legacy wildcard env must never authorize");
				assert.match(push.reason ?? "", /git:push|approval/);

				await host.fire("input", { text: "/permissions convert parent-env git:push rule:legacy", source: "interactive" });
				const sessionPolicy = sessionPolicyFile(sessionFile);
				await assert.rejects(() => readFile(sessionPolicy, "utf8"), "legacy conversion command must not write rules");

				const auditBefore = host.appended.filter((entry) => entry.customType === GATE_OVERRIDE_ENTRY_TYPE).length;
				await host.fire("input", { text: "/gate override explicit user soft workflow", source: "interactive" });
				assert.equal(
					host.appended.filter((entry) => entry.customType === GATE_OVERRIDE_ENTRY_TYPE).length,
					auditBefore + 1,
					"retained /gate override remains explicit user-activated and audited",
				);
				await host.fire("session_shutdown", {});
			},
		);
	} finally {
		await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
});

test("UCE-19 worker caller env grant and retired override cannot widen authority", async () => {
	const root = await mkdtemp(path.join(tmpdir(), "uce19-worker-"));
	const cwd = path.join(root, "repo");
	const sessionFile = path.join(root, "worker.jsonl");
	try {
		await mkdir(cwd, { recursive: true });
		const repo = resolveRepoPolicyContext(cwd);
		let selectCalls = 0;
		await withEnv(
			{
				PI_CODING_AGENT_DIR: path.join(root, "agent"),
				PI_SUBAGENT_CAPABILITIES: "git:push",
				PI_ALLOW_CAPABILITIES: "*",
				PI_SUBAGENT_CHILD: "1",
				PI_SUBAGENT_RPC: "1",
				PI_SUBAGENT_ROLE: "coder",
				PI_ORCHESTRATOR_ROLE: "worker",
				[WORKER_LAUNCH_ENV]: JSON.stringify({
					parentSessionId: "session:uce19-parent",
					workerId: "worker:uce19",
					runId: "run:uce19",
					taskId: "task:uce19",
					repoId: repo.id,
					repoPolicyFile: repo.filePath,
					role: "coder",
					mode: "implement",
					modeSource: "explicit",
					tools: ["bash"],
					integrations: ["local", "git"],
					capabilityCeiling: [],
					policyVersion: 1,
				}),
			},
			async () => {
				const { createSubagentExtension } = await import("../index.ts");
				const host = createFakeHost({
					sessionId: "run:uce19",
					sessionFile,
					cwd,
					hasUI: true,
					trusted: true,
					mode: "rpc",
				});
				Object.assign(host.pi, {
					getFlag: () => undefined,
					getActiveTools: () => ["bash"],
					getThinkingLevel: () => "medium",
					registerMessageRenderer: () => undefined,
					registerEntryRenderer: () => undefined,
				});
				host.ctx.ui.select = async () => {
					selectCalls += 1;
					return "Allow once";
				};
				createSubagentExtension()(host.pi);
				await host.fire("session_start", {});
				const push = await fireTool(host, {
					toolName: "bash",
					toolCallId: "call:uce19:caller-grant",
					input: { command: "git push origin main" },
				});
				assert.ok(blocked(push), "caller env grant must not widen the trusted launch ceiling");
				assert.match(push.reason ?? "", /worker-capability-denied|worker/i);
				assert.equal(selectCalls, 0, "retired caller grant must not prompt from a ceiling denial");
				await host.fire("session_shutdown", {});
			},
		);
	} finally {
		await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
});
