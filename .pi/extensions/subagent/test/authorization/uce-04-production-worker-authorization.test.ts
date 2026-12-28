import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { createEventBus, createExtensionRuntime } from "@earendil-works/pi-coding-agent";

import orchestratorExtension from "../../../orchestrator/index.ts";
import {
	authorizationContextMatchesLaunch,
	bindRequestToLaunch,
	buildWorkerAuthorizationRequest,
	createPolicySession,
	defaultWorkerLaunchModeSource,
	resolveRepoPolicyContext,
	resolveWorkerLaunchModeSource,
	sessionPolicyFile,
	validateWorkerAuthorizationRequest,
	WORKER_POLICY_SYNC_PREFIX,
	type AuthorizationContext,
	type WorkerAuthorizationRequest,
} from "../../../orchestrator/events.ts";
import { createSubagentExtension, WORKER_AUTHORIZATION_PREFIX, WORKER_LAUNCH_ENV, type WorkerLaunchRecord } from "../../index.ts";
import { startRpcWorker } from "../../rpc-supervisor.ts";
import { createFakeHost, type FakeHost } from "../fake-pi.ts";
import { createFakeRpcSpawner, type FakeRpcChild } from "../support/rpc-harness.ts";
import { waitFor, withEnv } from "../helpers.ts";

function blocked(value: unknown): value is { block: true; reason?: string } {
	return value !== null && typeof value === "object" && (value as { block?: unknown }).block === true;
}

async function runPermissions(host: FakeHost, args = ""): Promise<void> {
	const text = args ? `/permissions ${args}` : "/permissions";
	const result = await host.fire("input", { text, source: "interactive" });
	assert.deepEqual(result, { action: "handled" });
}

async function fireToolHook(host: FakeHost, payload: Record<string, unknown>): Promise<unknown> {
	const event = { type: "tool_call", ...payload };
	let result: unknown;
	for (const handler of host.handlers.get("tool_call") ?? []) {
		const value = await handler(event, host.ctx);
		if (value !== undefined) result = value;
		if (blocked(value)) return value;
	}
	return result;
}

function bridgeChildSelect(child: FakeRpcChild) {
	let seq = 0;
	return async (title: string, options: string[]): Promise<string | undefined> => {
		const id = `prod-bridge-${++seq}`;
		const response = new Promise<string | undefined>((resolve) => {
			const listener = (record: Record<string, unknown>) => {
				if (record.id !== id) return;
				child.off("ui_response", listener);
				resolve(typeof record.value === "string" ? record.value : undefined);
			};
			child.on("ui_response", listener);
		});
		child.emitRecord({ type: "extension_ui_request", id, method: "select", title, options });
		return response;
	};
}

async function createParentHost(
	cwd: string,
	agentDir: string,
	answers: (title: string, options: string[]) => Promise<string | undefined> | string | undefined,
	options: { hasUI?: boolean } = {},
) {
	const { spawnRpc, spawned } = createFakeRpcSpawner();
	const notifications: string[] = [];
	const selectTitles: string[] = [];
	const host = createFakeHost({
		sessionId: "session:parent-production",
		sessionFile: path.join(agentDir, "parent.jsonl"),
		cwd,
		hasUI: options.hasUI ?? true,
		trusted: true,
		model: { provider: "example", id: "parent/model" },
	});
	Object.assign(host.pi, {
		getFlag: () => undefined,
		getActiveTools: () => ["read", "bash", "edit", "write"],
		getThinkingLevel: () => "medium",
		registerMessageRenderer: () => undefined,
		registerEntryRenderer: () => undefined,
	});
	host.ctx.ui.notify = (message: string, type?: string) => {
		notifications.push(message);
		void type;
	};
	host.ctx.ui.confirm = async () => true;
	host.ctx.ui.select = async (title: string, options: string[]) => {
		selectTitles.push(title);
		return await answers(title, options);
	};
	orchestratorExtension(host.pi, { role: "parent" });
	createSubagentExtension({ spawnRpc })(host.pi);
	await host.fire("session_start", {});
	await host.fire("before_agent_start", { prompt: "production parent authorization fixture" });
	return { host, spawned, notifications, selectTitles };
}

async function launchProductionWorker(parent: Awaited<ReturnType<typeof createParentHost>>, params: Record<string, unknown>) {
	const before = parent.spawned.length;
	const result = await parent.host.callTool("subagent", {
		task: "bounded production worker task",
		...params,
	});
	const run = result.details as { id: string; cwd: string };
	await waitFor(() => parent.spawned.length === before + 1 && parent.spawned.at(-1)!.child.commands.length >= 2);
	const spawned = parent.spawned.at(-1)!;
	const launch = JSON.parse(String(spawned.options.env[WORKER_LAUNCH_ENV])) as WorkerLaunchRecord;
	return { run, child: spawned.child, launch };
}

async function createWorkerHost(cwd: string, launch: WorkerLaunchRecord, child: FakeRpcChild) {
	const host = createFakeHost({
		sessionId: launch.runId,
		sessionFile: path.join(cwd, `worker-${launch.runId}.jsonl`),
		cwd,
		hasUI: true,
		trusted: true,
	});
	host.ctx.ui.select = bridgeChildSelect(child);
	await withEnv(
		{
			PI_SUBAGENT_CHILD: "1",
			PI_SUBAGENT_RPC: "1",
			PI_SUBAGENT_ROLE: launch.role,
			PI_SUBAGENT_CAPABILITIES: launch.capabilityCeiling.join(","),
			[WORKER_LAUNCH_ENV]: JSON.stringify(launch),
		},
		async () => {
			Object.assign(host.pi, {
				getFlag: () => undefined,
				getActiveTools: () => launch.tools,
				getThinkingLevel: () => "medium",
				registerMessageRenderer: () => undefined,
				registerEntryRenderer: () => undefined,
			});
			createSubagentExtension()(host.pi);
			await host.fire("session_start", {});
		},
	);
	return host;
}

async function emitWorkerRequest(
	child: FakeRpcChild,
	launch: WorkerLaunchRecord,
	id: string,
	overrides: {
		operation?: string;
		capabilities?: string[];
		integrationId?: string;
		toolId?: string;
		modeSource?: WorkerLaunchRecord["modeSource"];
	} = {},
) {
	const response = new Promise<Record<string, unknown>>((resolve) => {
		const listener = (record: Record<string, unknown>) => {
			if (record.id !== id) return;
			child.off("ui_response", listener);
			resolve(record);
		};
		child.on("ui_response", listener);
	});
	child.emitRecord({
		type: "extension_ui_request",
		id,
		method: "select",
		title:
			WORKER_AUTHORIZATION_PREFIX +
			JSON.stringify({
				operation: overrides.operation ?? "shell:git:push",
				toolId: overrides.toolId ?? "bash",
				integrationId: overrides.integrationId ?? "git",
				approvalScopeKey: `approval:${id}`,
				grantScopeKey: `grant:${id}`,
				invocationScopeKey: `invocation:${id}`,
				policyFingerprint: launch.policyFingerprint ?? `policy:${launch.policyVersion ?? 1}`,
				policyVersion: launch.policyVersion ?? 1,
				context: {
					sessionId: launch.runId,
					parentSessionId: launch.parentSessionId,
					workerId: launch.workerId,
					runId: launch.runId,
					taskId: launch.taskId,
					repoId: launch.repoId,
					actor: "worker",
					role: launch.role,
					mode: launch.mode,
					modeSource: overrides.modeSource ?? resolveWorkerLaunchModeSource(launch),
					toolId: overrides.toolId ?? "bash",
					integrationId: overrides.integrationId ?? "git",
					policyVersion: launch.policyVersion ?? 1,
					catalogVersion: 1,
				},
				capabilities: overrides.capabilities ?? ["git:push"],
			}),
		options: ["Allow once", "Allow for session", "Deny"],
	});
	const record = await response;
	return JSON.parse(String(record.value)) as { allowed?: boolean; reason?: string; grant?: Record<string, unknown> };
}

test("UCE-04 production parent authorizer grants exact session scope and enforces live repo denies", async () => {
	const root = await mkdtemp(path.join(tmpdir(), "uce-04-prod-positive-"));
	const cwd = path.join(root, "repo");
	const agentDir = path.join(root, "agent");
	try {
		await withEnv({ PI_CODING_AGENT_DIR: agentDir }, async () => {
			await (await import("node:fs/promises")).mkdir(cwd, { recursive: true });
			const parent = await createParentHost(cwd, agentDir, async (title, options) => {
				if (title.includes("Approve explicit worker grant")) return "Allow for session";
				return options[0];
			});
			const { run, child, launch } = await launchProductionWorker(parent, {
				role: "coder",
				capabilities: ["git:push"],
			});
			assert.equal(launch.runId, run.id);
			assert.equal(launch.taskId, run.id);
			assert.equal(launch.repoId, resolveRepoPolicyContext(cwd).id);
			const worker = await createWorkerHost(cwd, launch, child);

			const push = await fireToolHook(worker, {
				toolName: "bash",
				toolCallId: "call:prod-push",
				input: { command: "git push origin main" },
			});
			assert.equal(push, undefined, "production parent explicit session grant allows the exact worker operation");
			assert.equal(parent.selectTitles.length, 1);
			const prompt = parent.selectTitles[0]!;
			for (const needle of [launch.parentSessionId, launch.workerId, launch.runId, launch.taskId, launch.repoId, "git:push", "bash", "git", "coder", "implement"]) {
				assert.match(prompt, new RegExp(needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
			}
			const repeated = await fireToolHook(worker, {
				toolName: "bash",
				toolCallId: "call:prod-push-2",
				input: { command: "git push origin main" },
			});
			assert.equal(repeated, undefined);
			assert.equal(parent.selectTitles.length, 1, "session grant reused exact scope without another prompt");

			// Parent-side session reuse: a fresh worker process with the same trusted
			// launch identity reuses the session rule without prompting again.
			const reused = await emitWorkerRequest(child, launch, "prod-reuse");
			assert.equal(reused.allowed, true);
			assert.equal(reused.grant?.duration, "session");
			assert.equal(parent.selectTitles.length, 1, "parent session rule reused for same worker/run/task scope");

			// Live repo deny beats the session grant for the next worker execution.
			await runPermissions(parent.host, "restrict repo rule:repo-prod-deny capability git:push");
			const deniedAfterRepo = await fireToolHook(worker, {
				toolName: "bash",
				toolCallId: "call:prod-denied-repo",
				input: { command: "git push origin main" },
			});
			assert.ok(blocked(deniedAfterRepo), "repo deny must win over session grant");
			assert.match(deniedAfterRepo.reason ?? "", /permission-denied|policy-invalid/);
			assert.equal(parent.selectTitles.length, 1);
			const deniedReuse = await emitWorkerRequest(child, launch, "prod-reuse-denied");
			assert.equal(deniedReuse.allowed, false);
			assert.match(deniedReuse.reason ?? "", /permission-denied|repo-prod-deny/);
			assert.equal(parent.selectTitles.length, 1, "deny is evaluated before any new prompt");
			await parent.host.fire("session_shutdown", {});
			child.emitRecord({ type: "agent_settled", aborted: false });
		});
	} finally {
		await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
});

test("UCE-04 production parent enforces role and review-mode ceilings before prompting", async () => {
	const root = await mkdtemp(path.join(tmpdir(), "uce-04-prod-ceiling-"));
	const cwd = path.join(root, "repo");
	const agentDir = path.join(root, "agent");
	try {
		await withEnv({ PI_CODING_AGENT_DIR: agentDir }, async () => {
			await (await import("node:fs/promises")).mkdir(cwd, { recursive: true });
			const parent = await createParentHost(cwd, agentDir, async () => "Allow once");
			const { launch, child } = await launchProductionWorker(parent, {
				role: "explore",
				capabilities: ["git:push"],
			});
			assert.equal(launch.role, "explore");
			assert.equal(launch.mode, "review");
			const worker = await createWorkerHost(cwd, launch, child);
			const push = await fireToolHook(worker, {
				toolName: "bash",
				toolCallId: "call:prod-ro-push",
				input: { command: "git push origin main" },
			});
			assert.ok(blocked(push));
			assert.equal(parent.selectTitles.length, 0, "role/mode ceiling denies without prompting");
			const response = JSON.parse(String(child.uiResponses.at(-1)!.value)) as { allowed?: boolean; reason?: string };
			assert.equal(response.allowed, false);
			assert.match(response.reason ?? "", /role-denied/);
			assert.match(response.reason ?? "", /mode-denied/);
			await parent.host.fire("session_shutdown", {});
			child.emitRecord({ type: "agent_settled", aborted: false });
		});
	} finally {
		await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
});

test("UCE-04 production parent rechecks repo policy changed while approval is pending", async () => {
	const root = await mkdtemp(path.join(tmpdir(), "uce-04-prod-race-"));
	const cwd = path.join(root, "repo");
	const agentDir = path.join(root, "agent");
	try {
		await withEnv({ PI_CODING_AGENT_DIR: agentDir }, async () => {
			await (await import("node:fs/promises")).mkdir(cwd, { recursive: true });
			let parentRef: Awaited<ReturnType<typeof createParentHost>> | undefined;
			const parent = await createParentHost(cwd, agentDir, async (title) => {
				if (!title.includes("Approve explicit worker grant")) return undefined;
				// A repo deny arrives while the user prompt is open; approval must not
				// install a session grant over the new restriction.
				await runPermissions(
					parentRef!.host,
					"restrict repo rule:repo-during-approval capability git:push",
				);
				return "Allow for session";
			});
			parentRef = parent;
			const { launch, child } = await launchProductionWorker(parent, {
				role: "coder",
				capabilities: ["git:push"],
			});
			const worker = await createWorkerHost(cwd, launch, child);
			const push = await fireToolHook(worker, {
				toolName: "bash",
				toolCallId: "call:prod-race",
				input: { command: "git push origin main" },
			});
			assert.ok(blocked(push));
			const response = JSON.parse(String(child.uiResponses.at(-1)!.value)) as { allowed?: boolean; reason?: string };
			assert.equal(response.allowed, false);
			assert.match(response.reason ?? "", /permission-denied|repo-during-approval/);
			await runPermissions(parent.host, "list");
			const listed = parent.notifications.at(-1) ?? "";
			assert.equal(listed.includes(`worker=${launch.runId}`), false, "no session grant installed after deny");
			await parent.host.fire("session_shutdown", {});
			child.emitRecord({ type: "agent_settled", aborted: false });
		});
	} finally {
		await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
});

test("UCE-04 production supervisor fails closed when trusted launch record is missing even with handler connected", async () => {
	const root = await mkdtemp(path.join(tmpdir(), "uce-04-prod-missing-launch-"));
	const cwd = path.join(root, "repo");
	try {
		await (await import("node:fs/promises")).mkdir(cwd, { recursive: true });
		let genericPrompts = 0;
		let handlerCalled = 0;
		const { spawnRpc, spawned } = createFakeRpcSpawner();
		const handle = startRpcWorker({
			runId: "run:no-launch",
			runDir: cwd,
			command: "pi",
			args: ["--mode", "rpc"],
			cwd,
			env: {},
			initialPrompt: "fixture",
			spawnRpc,
			authorizeWorker: () => {
				handlerCalled += 1;
				return { allowed: true, duration: "once" };
			},
			getCtx: () => ({
				hasUI: true,
				ui: {
					select: async () => {
						genericPrompts += 1;
						return "Allow once";
					},
				},
			}) as never,
		});
		await waitFor(() => spawned.length === 1 && spawned[0]!.child.commands.length >= 2);
		const child = spawned[0]!.child;
		child.emitRecord({
			type: "extension_ui_request",
			id: "missing-launch",
			method: "select",
			title:
				WORKER_AUTHORIZATION_PREFIX +
				JSON.stringify({
					operation: "shell:git:push",
					toolId: "bash",
					integrationId: "git",
					approvalScopeKey: "approval:missing",
					grantScopeKey: "grant:missing",
					invocationScopeKey: "invocation:missing",
					policyFingerprint: "policy:fixture",
					policyVersion: 1,
					context: { runId: "run:no-launch", taskId: "run:no-launch", repoId: resolveRepoPolicyContext(cwd).id },
					capabilities: ["git:push"],
				}),
			options: ["Allow once", "Allow for session", "Deny"],
		});
		await waitFor(() => child.uiResponses.length === 1);
		const response = JSON.parse(String(child.uiResponses[0]!.value)) as { allowed?: boolean; reason?: string };
		assert.equal(response.allowed, false);
		assert.match(response.reason ?? "", /unavailable|launch record/i);
		assert.equal(handlerCalled, 0);
		assert.equal(genericPrompts, 0);
		child.emitRecord({ type: "agent_settled", aborted: false });
		await handle.cancel().catch(() => undefined);
	} finally {
		await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
});

test("UCE-04 parent-only session-file allow never implicitly authorizes a worker", async () => {
	for (const hasUI of [false, true] as const) {
		const root = await mkdtemp(path.join(tmpdir(), `uce-04-parent-only-${hasUI ? "ui" : "headless"}-`));
		const cwd = path.join(root, "repo");
		const agentDir = path.join(root, "agent");
		try {
			await withEnv({ PI_CODING_AGENT_DIR: agentDir }, async () => {
				await mkdir(cwd, { recursive: true });
				await mkdir(agentDir, { recursive: true });
				const repo = resolveRepoPolicyContext(cwd);
				const sidecar = sessionPolicyFile(path.join(agentDir, "parent.jsonl"));
				await writeFile(
					sidecar,
					JSON.stringify({
						version: 1,
						rules: [
							{
								id: "rule:parent-only-file-allow",
								effect: "allow",
								duration: "session",
								capabilityId: "git:push",
								repoId: repo.id,
							},
						],
					}),
					"utf8",
				);
				const parent = await createParentHost(
					cwd,
					agentDir,
					async () => "Deny",
					{ hasUI },
				);
				const { child, launch } = await launchProductionWorker(parent, {
					role: "coder",
					capabilities: ["git:push"],
				});
				const worker = await createWorkerHost(cwd, launch, child);
				const push = await fireToolHook(worker, {
					toolName: "bash",
					toolCallId: `call:parent-only-${hasUI}`,
					input: { command: "git push origin main" },
				});
				assert.ok(blocked(push), `parent-only file allow must not authorize worker (hasUI=${hasUI})`);
				const response = JSON.parse(String(child.uiResponses.at(-1)!.value)) as {
					allowed?: boolean;
					reason?: string;
				};
				assert.equal(response.allowed, false);
				if (hasUI) {
					assert.equal(parent.selectTitles.length, 1, "worker needs its own explicit user approval");
					assert.match(response.reason ?? "", /explicit user choice/i);
				} else {
					assert.equal(parent.selectTitles.length, 0);
					assert.match(response.reason ?? "", /non-interactive|explicit worker grant approval/i);
				}
				await parent.host.fire("session_shutdown", {});
				child.emitRecord({ type: "agent_settled", aborted: false });
			});
		} finally {
			await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
		}
	}
});

test("UCE-04 worker capability request must exactly match trusted operation classification", async () => {
	const root = await mkdtemp(path.join(tmpdir(), "uce-04-exact-caps-"));
	const cwd = path.join(root, "repo");
	const agentDir = path.join(root, "agent");
	try {
		await withEnv({ PI_CODING_AGENT_DIR: agentDir }, async () => {
			await mkdir(cwd, { recursive: true });
			const parent = await createParentHost(cwd, agentDir, async () => "Allow for session");
			const { child, launch } = await launchProductionWorker(parent, {
				role: "explore",
				capabilities: ["system:sudo"],
			});
			const forged = await emitWorkerRequest(child, launch, "auth:exact-mismatch", {
				operation: "shell:ordinary",
				capabilities: ["system:sudo"],
				integrationId: "local",
			});
			assert.equal(forged.allowed, false);
			assert.match(forged.reason ?? "", /exactly match|classified operation/i);
			assert.equal(parent.selectTitles.length, 0, "classification mismatch is rejected before any user prompt");
			child.emitRecord({ type: "agent_settled", aborted: false });
			await parent.host.fire("session_shutdown", {});
		});
	} finally {
		await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
});

test("UCE-04 parent revocation of a worker session grant reaches an existing worker", async () => {
	const root = await mkdtemp(path.join(tmpdir(), "uce-04-revocation-"));
	const cwd = path.join(root, "repo");
	const agentDir = path.join(root, "agent");
	try {
		await withEnv({ PI_CODING_AGENT_DIR: agentDir }, async () => {
			await mkdir(cwd, { recursive: true });
			const answers = ["Allow for session", "Deny"];
			const parent = await createParentHost(cwd, agentDir, async (title) => {
				if (title.includes("Approve explicit worker grant")) return answers.shift() ?? "Deny";
				return "Deny";
			});
			const { child, launch } = await launchProductionWorker(parent, {
				role: "coder",
				capabilities: ["git:push"],
			});
			const worker = await createWorkerHost(cwd, launch, child);
			const call = (id: string) =>
				fireToolHook(worker, {
					toolName: "bash",
					toolCallId: id,
					input: { command: "git push origin main" },
				});
			assert.equal(await call("call:revoke-before"), undefined);
			assert.equal(parent.selectTitles.length, 1);
			await runPermissions(parent.host, "list");
			const listed = parent.notifications.at(-1) ?? "";
			const ruleId = listed.match(/rule:session:[0-9a-f-]+/iu)?.[0];
			assert.ok(ruleId, `expected parent runtime session rule in:\n${listed}`);
			await runPermissions(parent.host, "reset session " + ruleId);
			assert.match(parent.notifications.at(-1) ?? "", /Reset only session rule/i);
			const revoked = await call("call:revoke-after");
			assert.ok(blocked(revoked), "existing worker must revalidate after parent revocation");
			assert.equal(parent.selectTitles.length, 2, "revoked grant is not reused silently");
			child.emitRecord({ type: "agent_settled", aborted: false });
			await parent.host.fire("session_shutdown", {});
		});
	} finally {
		await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
});

test("PR8 R1 worker session-file allow cannot authorize a remote worker", async () => {
	const root = await mkdtemp(path.join(tmpdir(), "pr8-r1-worker-file-allow-"));
	const cwd = path.join(root, "repo");
	const agentDir = path.join(root, "agent");
	try {
		await withEnv({ PI_CODING_AGENT_DIR: agentDir }, async () => {
			await mkdir(cwd, { recursive: true });
			await mkdir(agentDir, { recursive: true });
			const parent = await createParentHost(cwd, agentDir, async () => "Deny", { hasUI: true });
			const { child, launch } = await launchProductionWorker(parent, {
				role: "coder",
				capabilities: ["git:push"],
			});
			const workerSessionFile = path.join(cwd, `worker-${launch.runId}.jsonl`);
			await writeFile(
				sessionPolicyFile(workerSessionFile),
				JSON.stringify({
					version: 1,
					rules: [
						{
							id: "rule:worker-file-allow",
							effect: "allow",
							duration: "session",
							capabilityId: "git:push",
							repoId: launch.repoId,
							createdBy: "user",
						},
					],
				}),
				"utf8",
			);
			const worker = await createWorkerHost(cwd, launch, child);
			const push = await fireToolHook(worker, {
				toolName: "bash",
				toolCallId: "call:pr8-r1",
				input: { command: "git push origin main" },
			});
			assert.ok(blocked(push), "worker session-file allow must not authorize a remote worker");
			assert.equal(parent.selectTitles.length, 1, "worker file allow cannot bypass explicit parent worker approval");
			const response = JSON.parse(String(child.uiResponses.at(-1)!.value)) as { allowed?: boolean };
			assert.equal(response.allowed, false);
			child.emitRecord({ type: "agent_settled", aborted: false });
			await parent.host.fire("session_shutdown", {});
		});
	} finally {
		await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
});

test("PR8 R2 compound worker approval revalidates a revoked parent session grant", async () => {
	const root = await mkdtemp(path.join(tmpdir(), "pr8-r2-compound-revalidation-"));
	const cwd = path.join(root, "repo");
	const agentDir = path.join(root, "agent");
	try {
		await mkdir(cwd, { recursive: true });
		await mkdir(agentDir, { recursive: true });
		const repoId = resolveRepoPolicyContext(cwd).id;
		const launch: WorkerLaunchRecord = {
			parentSessionId: "parent",
			workerId: "worker",
			runId: "run",
			taskId: "task",
			repoId,
			role: "coder",
			mode: "implement",
			modeSource: "explicit",
			tools: ["bash", "read"],
			integrations: ["local", "git", "gh"],
			capabilityCeiling: ["git:push", "gh:write"],
			policyVersion: 1,
			livePolicyChannel: true,
		};
		const parent = createPolicySession({ actor: "parent" });
		parent.reconstruct({ cwd, sessionManager: { getSessionId: () => "parent" } });
		await withEnv(
			{
				PI_CODING_AGENT_DIR: agentDir,
				PI_SUBAGENT_CHILD: "1",
				PI_SUBAGENT_RPC: "1",
				PI_SUBAGENT_ROLE: launch.role,
				[WORKER_LAUNCH_ENV]: JSON.stringify(launch),
			},
			async () => {
				const host = createFakeHost({ sessionId: launch.runId, cwd, hasUI: true, trusted: true, mode: "rpc" });
				let grants = 0;
				let ruleId: string | undefined;
				Object.assign(host.pi, {
					getFlag: () => undefined,
					getActiveTools: () => launch.tools,
					getThinkingLevel: () => "medium",
					registerMessageRenderer: () => undefined,
					registerEntryRenderer: () => undefined,
				});
				host.ctx.ui.select = async (title: string) => {
					if (title.startsWith(WORKER_POLICY_SYNC_PREFIX)) {
						return JSON.stringify(
							await parent.syncWorkerPolicy({
								launch,
								request: JSON.parse(title.slice(WORKER_POLICY_SYNC_PREFIX.length)),
							}),
						);
					}
					if (!title.startsWith(WORKER_AUTHORIZATION_PREFIX)) return "Deny";
					const request = JSON.parse(title.slice(WORKER_AUTHORIZATION_PREFIX.length));
					const decision = await parent.authorizeWorkerGrant(
						{ launch, request },
						{
							hasUI: true,
							ui: {
								select: async () => {
									grants += 1;
									if (grants === 1) return "Allow for session";
									if (grants === 2) {
										await parent.permissionsCommand(`reset session ${ruleId}`, {
											hasUI: true,
											ui: { confirm: async () => true },
										});
										return "Allow once";
									}
									return "Deny";
								},
							},
						},
					);
					if (decision.ruleId) ruleId = decision.ruleId;
					return JSON.stringify(decision);
				};
				createSubagentExtension()(host.pi);
				await host.fire("session_start", {});
				const compound = await fireToolHook(host, {
					toolName: "bash",
					toolCallId: "call:pr8-r2-compound",
					input: { command: "git push origin main && gh pr create" },
				});
				assert.ok(blocked(compound), "revoked parent session grant must cancel the compound invocation");
				assert.match(compound.reason ?? "", /revalidation failed|revoked/i);
			});
	} finally {
		await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
});

test("PR8 R4 ordinary role cannot receive a sensitive worker grant", async () => {
	const root = await mkdtemp(path.join(tmpdir(), "pr8-r4-ordinary-role-"));
	const cwd = path.join(root, "repo");
	const agentDir = path.join(root, "agent");
	try {
		await withEnv({ PI_CODING_AGENT_DIR: agentDir }, async () => {
			await mkdir(cwd, { recursive: true });
			await mkdir(agentDir, { recursive: true });
			const parent = await createParentHost(cwd, agentDir, async () => "Allow for session", { hasUI: true });
			const { child, launch } = await launchProductionWorker(parent, {
				role: "tester",
				capabilities: ["git:push"],
			});
			const worker = await createWorkerHost(cwd, launch, child);
			const push = await fireToolHook(worker, {
				toolName: "bash",
				toolCallId: "call:pr8-r4",
				input: { command: "git push origin main" },
			});
			assert.ok(blocked(push), "ordinary role must be denied sensitive worker authority");
			assert.match(push.reason ?? "", /role-denied/);
			assert.equal(parent.selectTitles.length, 0, "ordinary ceiling denies before prompt");
			child.emitRecord({ type: "agent_settled", aborted: false });
			await parent.host.fire("session_shutdown", {});
		});
	} finally {
		await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
});

test("UCE-04 isolated Jiti extension copies share worker authorization through the host Pi event bus", async () => {
	const root = await mkdtemp(path.join(tmpdir(), "uce-04-isolated-loader-"));
	const cwd = path.join(root, "repo");
	const agentDir = path.join(root, "agent");
	try {
		await withEnv({ PI_CODING_AGENT_DIR: agentDir }, async () => {
			await mkdir(cwd, { recursive: true });
			const piEntry = fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"));
			const loaderModule = (await import(
				pathToFileURL(path.join(path.dirname(piEntry), "core/extensions/index.js")).href
			)) as {
				loadExtensions: (
					paths: string[],
					cwd: string,
					eventBus?: unknown,
					runtime?: unknown,
				) => Promise<{
					extensions: { path: string; handlers: Map<string, ((...args: unknown[]) => unknown)[]> }[];
					errors: unknown[];
				}>;
			};
			const eventBus = createEventBus();
			const runtime = createExtensionRuntime();
			const orchestratorPath = fileURLToPath(
				new URL("../../../orchestrator/index.ts", import.meta.url),
			);
			const loaded = await loaderModule.loadExtensions([orchestratorPath], cwd, eventBus, runtime);
			assert.equal(loaded.errors.length, 0, JSON.stringify(loaded.errors));
			const loadedOrchestrator = loaded.extensions.find((extension) =>
				extension.path.endsWith("orchestrator/index.ts"),
			);
			assert.ok(loadedOrchestrator, "orchestrator extension must load through the SDK Jiti loader");

			const { spawnRpc, spawned } = createFakeRpcSpawner();
			const selectTitles: string[] = [];
			const notifications: string[] = [];
			const host = createFakeHost({
				sessionId: "session:isolated-parent",
				sessionFile: path.join(agentDir, "parent.jsonl"),
				cwd,
				hasUI: true,
				trusted: true,
				model: { provider: "example", id: "parent/model" },
			});
			Object.assign(host.pi, {
				getFlag: () => undefined,
				getActiveTools: () => ["read", "bash", "edit", "write"],
				getThinkingLevel: () => "medium",
				registerMessageRenderer: () => undefined,
				registerEntryRenderer: () => undefined,
			});
			(host.pi as unknown as { events: unknown }).events = {
				emit: (channel: string, data: unknown) => eventBus.emit(channel, data),
				on: (channel: string, handler: (data: unknown) => void) => eventBus.on(channel, handler),
			};
			host.ctx.ui.notify = (message: string) => {
				notifications.push(message);
			};
			host.ctx.ui.select = async (title: string) => {
				selectTitles.push(title);
				return title.includes("Approve explicit worker grant") ? "Allow for session" : "Deny";
			};
			// The loaded copy is isolated from this module graph; drive its lifecycle
			// handlers with the same parent context the subagent extension uses.
			for (const handler of loadedOrchestrator.handlers.get("session_start") ?? []) {
				await handler({ type: "session_start" }, host.ctx);
			}
			createSubagentExtension({ spawnRpc })(host.pi);
			await host.fire("session_start", {});
			await host.fire("before_agent_start", { prompt: "isolated loader production parent" });
			const launched = await host.callTool("subagent", {
				task: "isolated loader worker",
				role: "coder",
				capabilities: ["git:push"],
			});
			assert.ok(launched.details);
			await waitFor(
				() => spawned.length === 1 && spawned[0]!.child.commands.length >= 2,
			);
			const spawnedCall = spawned[0]!;
			const launch = JSON.parse(String(spawnedCall.options.env[WORKER_LAUNCH_ENV])) as WorkerLaunchRecord;
			const response = await emitWorkerRequest(
				spawnedCall.child,
				launch,
				"auth:isolated-loader",
			);
			assert.equal(
				response.allowed,
				true,
				"the isolated subagent copy must reach the isolated orchestrator handler over pi.events",
			);
			assert.equal(selectTitles.length, 1);
			assert.match(
				selectTitles[0]!,
				new RegExp(launch.runId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")),
			);
			spawnedCall.child.emitRecord({ type: "agent_settled", aborted: false });
			await host.fire("session_shutdown", {});
		});
	} finally {
		await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
});


function makeModeCeilingLaunch(cwd: string, overrides: Partial<WorkerLaunchRecord> = {}): WorkerLaunchRecord {
	const repoId = resolveRepoPolicyContext(cwd).id;
	return {
		parentSessionId: "parent",
		workerId: "worker:mode-ceiling",
		runId: "run:mode-ceiling",
		taskId: "task:mode-ceiling",
		repoId,
		role: "coder",
		mode: "implement",
		modeSource: "none",
		tools: [
			"read",
			"write",
			"edit",
			"apply_patch",
			"notebook_edit",
			"delete",
			"move",
			"rename",
			"bash",
			"powershell",
			"shell",
		],
		integrations: ["local"],
		capabilityCeiling: [],
		policyVersion: 1,
		...overrides,
	};
}

function modeCeilingRequest(
	launch: WorkerLaunchRecord,
	toolId: string,
	overrides: {
		modeSource?: WorkerAuthorizationRequest["context"]["modeSource"];
		operation?: string;
		capabilities?: string[];
	} = {},
): WorkerAuthorizationRequest {
	const normalizedTool = toolId.trim().toLowerCase();
	const operation =
		overrides.operation ??
		(["bash", "powershell", "shell"].includes(normalizedTool) ? "shell:ordinary" : `tool:${toolId}`);
	return {
		operation,
		toolId,
		integrationId: "local",
		approvalScopeKey: `approval:mode-ceiling:${toolId}`,
		grantScopeKey: `grant:mode-ceiling:${toolId}`,
		invocationScopeKey: `invocation:mode-ceiling:${toolId}`,
		policyFingerprint: launch.policyFingerprint ?? `policy:${launch.policyVersion ?? 1}`,
		policyVersion: launch.policyVersion ?? 1,
		context: {
			sessionId: launch.runId,
			parentSessionId: launch.parentSessionId,
			workerId: launch.workerId,
			runId: launch.runId,
			taskId: launch.taskId,
			repoId: launch.repoId,
			actor: "worker",
			role: launch.role,
			mode: launch.mode,
			modeSource: overrides.modeSource ?? resolveWorkerLaunchModeSource(launch),
			toolId,
			integrationId: "local",
			policyVersion: launch.policyVersion ?? 1,
			catalogVersion: 1,
		},
		capabilities: overrides.capabilities ?? [],
	};
}

async function switchParentMode(
	parent: ReturnType<typeof createPolicySession>,
	mode: "review" | "plan",
): Promise<void> {
	const switched = await parent.handleModeInput(
		{ text: `/mode ${mode}`, source: "interactive" },
		{ hasUI: true, ui: { notify: () => undefined, setStatus: () => undefined } } as never,
		{ appendEntry: () => undefined, sendMessage: () => undefined } as never,
	);
	assert.deepEqual(switched, { action: "handled" });
}

test("P2 explicit review coder cannot downgrade launch modeSource through worker request", async () => {
	const root = await mkdtemp(path.join(tmpdir(), "p2-mode-source-downgrade-"));
	const cwd = path.join(root, "repo");
	const agentDir = path.join(root, "agent");
	try {
		await mkdir(cwd, { recursive: true });
		await mkdir(agentDir, { recursive: true });
		await withEnv({ PI_CODING_AGENT_DIR: agentDir }, async () => {
			const parent = await createParentHost(cwd, agentDir, async () => "Allow once");
			await parent.host.fire("input", { text: "/mode review", source: "interactive" });
			const { launch, child } = await launchProductionWorker(parent, { role: "coder" });
			assert.equal(launch.role, "coder");
			assert.equal(launch.mode, "review");
			assert.equal(launch.modeSource, "explicit");
			const forged = await emitWorkerRequest(child, launch, "auth:mode-downgrade", {
				operation: "shell:ordinary",
				capabilities: [],
				integrationId: "local",
				toolId: "bash",
				modeSource: "none",
			});
			assert.equal(forged.allowed, false, "downgraded mode provenance must be rejected");
			assert.match(forged.reason ?? "", /mode source mismatch/i);
			assert.equal(parent.selectTitles.length, 0, "downgrade is rejected before any user prompt");
			child.emitRecord({ type: "agent_settled", aborted: false });
			await parent.host.fire("session_shutdown", {});
		});
	} finally {
		await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
});

test("P2 parent authorization derives trusted launch modeSource and preserves inferred review", async () => {
	const root = await mkdtemp(path.join(tmpdir(), "p2-mode-source-policy-"));
	const cwd = path.join(root, "repo");
	const agentDir = path.join(root, "agent");
	try {
		await mkdir(cwd, { recursive: true });
		await mkdir(agentDir, { recursive: true });
		await withEnv({ PI_CODING_AGENT_DIR: agentDir }, async () => {
			assert.equal(defaultWorkerLaunchModeSource("explore", "review"), "inferred");
			assert.equal(defaultWorkerLaunchModeSource("coder", "review"), "explicit");
			assert.equal(defaultWorkerLaunchModeSource("coder", "plan"), "explicit");
			assert.equal(defaultWorkerLaunchModeSource("coder", "implement"), "none");
			assert.equal(resolveWorkerLaunchModeSource({ role: "explore", mode: "review" }), "inferred");

			const parent = createPolicySession({ actor: "parent" });
			parent.reconstruct({ cwd, sessionManager: { getSessionId: () => "parent" } });
			let prompts = 0;
			const ctx = {
				hasUI: true,
				ui: {
					select: async () => {
						prompts += 1;
						return "Allow once";
					},
				},
			} as never;

			const explicitLaunch = makeModeCeilingLaunch(cwd, {
				role: "coder",
				mode: "review",
				modeSource: "explicit",
			});
			const downgraded = modeCeilingRequest(explicitLaunch, "bash", { modeSource: "none" });
			assert.equal(
				validateWorkerAuthorizationRequest(downgraded, explicitLaunch).ok,
				false,
				"validation rejects downgraded worker-supplied modeSource",
			);
			const bound = bindRequestToLaunch(
				{ ...downgraded, context: { ...downgraded.context, modeSource: undefined } },
				explicitLaunch,
			);
			assert.equal(bound.context.modeSource, "explicit", "binding uses trusted launch provenance");

			const forgedDecision = {
				approvalScopeKey: "approval:mode-source",
				grantScopeKey: "grant:mode-source",
				invocationScopeKey: "invocation:mode-source",
				context: { ...downgraded.context, modeSource: "none" } as AuthorizationContext,
				classifications: [{ operation: "shell:ordinary", source: "central-registry", capabilities: [] }],
			};
			const built = buildWorkerAuthorizationRequest(forgedDecision as never, explicitLaunch);
			assert.equal(built.context.modeSource, "explicit", "request building uses trusted launch provenance");
			assert.equal(
				authorizationContextMatchesLaunch(forgedDecision.context, explicitLaunch),
				false,
				"decision context with forged modeSource no longer matches launch",
			);
			assert.equal(
				authorizationContextMatchesLaunch(built.context, explicitLaunch),
				true,
				"rebuilt request context matches trusted launch",
			);

			const explicitDenied = await parent.authorizeWorkerGrant(
				{ launch: explicitLaunch, request: modeCeilingRequest(explicitLaunch, "bash") } as never,
				ctx,
			);
			assert.equal(explicitDenied.allowed, false);
			assert.match(explicitDenied.reason ?? "", /mode-denied/);
			assert.equal(prompts, 0, "explicit review ceiling denies before prompting");

			const legacyLaunch = makeModeCeilingLaunch(cwd, {
				role: "coder",
				mode: "review",
				modeSource: undefined,
			});
			const legacyDenied = await parent.authorizeWorkerGrant(
				{
					launch: legacyLaunch,
					request: modeCeilingRequest(legacyLaunch, "bash", { modeSource: undefined }),
				} as never,
				ctx,
			);
			assert.equal(legacyDenied.allowed, false);
			assert.match(legacyDenied.reason ?? "", /mode-denied/);
			assert.equal(prompts, 0, "legacy coder review launch derives explicit provenance");

			const inferredLaunch = makeModeCeilingLaunch(cwd, {
				role: "coder",
				mode: "review",
				modeSource: "inferred",
			});
			const inferredAllowed = await parent.authorizeWorkerGrant(
				{ launch: inferredLaunch, request: modeCeilingRequest(inferredLaunch, "bash") } as never,
				ctx,
			);
			assert.equal(inferredAllowed.allowed, true, "inferred review does not impose an explicit-mode denial");
			assert.equal(prompts, 1, "inferred ordinary shell still requires explicit scoped approval");
		});
	} finally {
		await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
});

test("P2 explicit plan and review ceilings deny shell aliases and file mutations on worker grants", async () => {
	const root = await mkdtemp(path.join(tmpdir(), "p2-mode-tool-ceilings-"));
	const cwd = path.join(root, "repo");
	const agentDir = path.join(root, "agent");
	try {
		await mkdir(cwd, { recursive: true });
		await mkdir(agentDir, { recursive: true });
		await withEnv({ PI_CODING_AGENT_DIR: agentDir }, async () => {
			const parent = createPolicySession({ actor: "parent" });
			parent.reconstruct({ cwd, sessionManager: { getSessionId: () => "parent" } });
			const launch = makeModeCeilingLaunch(cwd);
			const tools = [
				"write",
				"edit",
				"apply_patch",
				"notebook_edit",
				"delete",
				"move",
				"rename",
				"bash",
				"powershell",
				"shell",
			];
			for (const mode of ["review", "plan"] as const) {
				await switchParentMode(parent, mode);
				let prompts = 0;
				const ctx = {
					hasUI: true,
					ui: {
						select: async () => {
							prompts += 1;
							return "Allow for session";
						},
					},
				} as never;
				for (const toolId of tools) {
					const denied = await parent.authorizeWorkerGrant(
						{ launch, request: modeCeilingRequest(launch, toolId) } as never,
						ctx,
					);
					assert.equal(denied.allowed, false, `${mode} must deny ${toolId}`);
					assert.match(denied.reason ?? "", /mode-denied/, `${mode} ${toolId}`);
				}
				assert.equal(prompts, 0, `${mode} ceilings deny restricted tools before prompting`);
			}
		});
	} finally {
		await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
});

test("P2 pending parent review-mode switch denies ordinary shell worker grant", async () => {
	const root = await mkdtemp(path.join(tmpdir(), "p2-pending-shell-mode-"));
	const cwd = path.join(root, "repo");
	const agentDir = path.join(root, "agent");
	try {
		await mkdir(cwd, { recursive: true });
		await mkdir(agentDir, { recursive: true });
		await withEnv({ PI_CODING_AGENT_DIR: agentDir }, async () => {
			const parent = createPolicySession({ actor: "parent" });
			parent.reconstruct({ cwd, sessionManager: { getSessionId: () => "parent" } });
			const launch = makeModeCeilingLaunch(cwd);
			let prompts = 0;
			const ctx = {
				hasUI: true,
				ui: {
					select: async () => {
						prompts += 1;
						await switchParentMode(parent, "review");
						return "Allow once";
					},
				},
			} as never;
			const denied = await parent.authorizeWorkerGrant(
				{ launch, request: modeCeilingRequest(launch, "bash") } as never,
				ctx,
			);
			assert.equal(denied.allowed, false, "pending ordinary shell approval must not survive a review-mode switch");
			assert.match(denied.reason ?? "", /mode-denied/);
			assert.equal(prompts, 1);
		});
	} finally {
		await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
});

test("P2 pending parent review-mode switch installs no ordinary shell session grant", async () => {
	const root = await mkdtemp(path.join(tmpdir(), "p2-pending-shell-session-mode-"));
	const cwd = path.join(root, "repo");
	const agentDir = path.join(root, "agent");
	try {
		await mkdir(cwd, { recursive: true });
		await mkdir(agentDir, { recursive: true });
		await withEnv({ PI_CODING_AGENT_DIR: agentDir }, async () => {
			const parent = createPolicySession({ actor: "parent" });
			parent.reconstruct({ cwd, sessionManager: { getSessionId: () => "parent" } });
			const launch = makeModeCeilingLaunch(cwd);
			const ctx = {
				hasUI: true,
				ui: {
					select: async () => {
						await switchParentMode(parent, "review");
						return "Allow for session";
					},
				},
			} as never;
			const denied = await parent.authorizeWorkerGrant(
				{ launch, request: modeCeilingRequest(launch, "bash") } as never,
				ctx,
			);
			assert.equal(denied.allowed, false);
			assert.match(denied.reason ?? "", /mode-denied/);
			const listed = await parent.permissionsCommand("list", { hasUI: false } as never);
			assert.equal(listed.includes(launch.workerId), false, "denied session grant must not install a worker rule");
		});
	} finally {
		await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
});
