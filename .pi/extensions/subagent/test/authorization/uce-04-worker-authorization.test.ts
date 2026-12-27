import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { test } from "node:test";

import { resolveRepoPolicyContext } from "../../../orchestrator/events.ts";
import { createSubagentExtension, WORKER_AUTHORIZATION_PREFIX, WORKER_LAUNCH_ENV, type WorkerLaunchRecord } from "../../index.ts";
import { startRpcWorker } from "../../rpc-supervisor.ts";
import {
	createExactWorkerGrant,
	formatWorkerAuthorizationPrompt,
	type WorkerAuthorizationHandler,
} from "../../worker-authorization.ts";
import { createFakeHost, type FakeHost } from "../fake-pi.ts";
import { createFakeRpcSpawner, type FakeRpcChild } from "../support/rpc-harness.ts";
import { waitFor, withEnv } from "../helpers.ts";
import { withHarness } from "../support/lifecycle-harness.ts";

function fireToolHook(host: FakeHost, payload: Record<string, unknown>): Promise<unknown> {
	return (async () => {
		const event = { type: "tool_call", ...payload };
		let result: unknown;
		for (const handler of host.handlers.get("tool_call") ?? []) {
			const value = await handler(event, host.ctx);
			if (value !== undefined) result = value;
			if (value && typeof value === "object" && (value as { block?: unknown }).block === true) return value;
		}
		return result;
	})();
}

function blocked(value: unknown): value is { block: true; reason?: string } {
	return value !== null && typeof value === "object" && (value as { block?: unknown }).block === true;
}

function launchFixture(cwd: string, overrides: Partial<WorkerLaunchRecord> = {}): WorkerLaunchRecord {
	const repo = resolveRepoPolicyContext(cwd);
	return {
		parentSessionId: "session:parent-fixture",
		workerId: "worker:fixture",
		runId: "run:fixture",
		taskId: "task:fixture",
		repoId: repo.id,
		repoPolicyFile: repo.filePath,
		role: "coder",
		mode: "implement",
		tools: ["bash"],
		integrations: ["git", "local"],
		capabilityCeiling: ["git:push"],
		policyVersion: 1,
		policyFingerprint: "policy:fixture",
		...overrides,
	};
}

async function createRpcWorkerFixture(cwd: string, launch: WorkerLaunchRecord) {
	const { spawnRpc, spawned } = createFakeRpcSpawner();
	const handle = startRpcWorker({
		runId: launch.runId,
		runDir: cwd,
		command: "pi",
		args: ["--mode", "rpc"],
		cwd,
		env: {},
		initialPrompt: "fixture",
		spawnRpc,
		launchRecord: launch,
	});
	await waitFor(() => spawned.length === 1 && spawned[0]!.child.commands.length >= 2);
	return { handle, child: spawned[0]!.child };
}

function bridgeChildSelect(child: FakeRpcChild) {
	let seq = 0;
	return async (title: string, options: string[]): Promise<string | undefined> => {
		const id = `bridge-${++seq}`;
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

async function createWorkerHost(cwd: string, launch: WorkerLaunchRecord, child: FakeRpcChild): Promise<FakeHost> {
	const host = createFakeHost({
		sessionId: launch.runId,
		sessionFile: path.join(cwd, "session.jsonl"),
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
			assert.equal(process.env[WORKER_LAUNCH_ENV], undefined, "trusted launch record env is latched and scrubbed");
			await host.fire("session_start", {});
		},
	);
	return host;
}

function fixtureAuthorizer(
	mode: "once" | "session",
	observed: { prompt: string; calls: number; requests: unknown[] },
): WorkerAuthorizationHandler {
	return (info) => {
		observed.calls += 1;
		observed.prompt = info.prompt;
		observed.requests.push(info.request);
		return {
			allowed: true,
			duration: mode,
			grant: createExactWorkerGrant(info.request, info.launch, info.requestedCapabilities, mode),
		};
	};
}

test("UCE-04 real fixture RPC worker uses protected channel for narrowed session grant and rejects broader requests", async () => {
	const cwd = await mkdtemp(path.join(tmpdir(), "uce-04-worker-rpc-"));
	try {
		const launch = launchFixture(cwd);
		const observed = { prompt: "", calls: 0, requests: [] as unknown[] };
		const { spawnRpc, spawned } = createFakeRpcSpawner();
		const handle = startRpcWorker({
			runId: launch.runId,
			runDir: cwd,
			command: "pi",
			args: ["--mode", "rpc"],
			cwd,
			env: {},
			initialPrompt: "fixture",
			spawnRpc,
			launchRecord: launch,
			authorizeWorker: fixtureAuthorizer("session", observed),
		});
		await waitFor(() => spawned.length === 1 && spawned[0]!.child.commands.length >= 2);
		const child = spawned[0]!.child;
		const host = await createWorkerHost(cwd, launch, child);

		const push = await fireToolHook(host, {
			toolName: "bash",
			toolCallId: "call:worker-push",
			input: { command: "git push origin main" },
		});
		assert.equal(push, undefined, "an explicitly approved narrowed worker grant allows the exact operation");
		assert.equal(observed.calls, 1);
		for (const needle of [
			launch.parentSessionId,
			launch.workerId,
			launch.runId,
			launch.taskId,
			launch.repoId,
			"coder",
			"implement",
			"git:push",
			"bash",
			"git",
		]) {
			assert.match(observed.prompt, new RegExp(needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
		}

		const repeated = await fireToolHook(host, {
			toolName: "bash",
			toolCallId: "call:worker-push-2",
			input: { command: "git push origin main" },
		});
		assert.equal(repeated, undefined, "session grant reuses only its exact approved scope");
		assert.equal(observed.calls, 2, "each worker invocation revalidates its exact scope with the parent authorizer");

		const broader = await fireToolHook(host, {
			toolName: "bash",
			toolCallId: "call:worker-sudo",
			input: { command: "sudo ls" },
		});
		assert.ok(blocked(broader), "broader worker request must fail closed");
		assert.equal(observed.calls, 2, "broader request was rejected before the parent authorizer");
		child.emitRecord({ type: "agent_settled", aborted: false });
		await handle.cancel().catch(() => undefined);
	} finally {
		await rm(cwd, { recursive: true, force: true });
	}
});

test("UCE-04 fixture RPC once grant is shared by parallel calls and consumed at most once", async () => {
	const cwd = await mkdtemp(path.join(tmpdir(), "uce-04-worker-once-"));
	try {
		const launch = launchFixture(cwd);
		const observed = { prompt: "", calls: 0, requests: [] as unknown[] };
		const { spawnRpc, spawned } = createFakeRpcSpawner();
		const handle = startRpcWorker({
			runId: launch.runId,
			runDir: cwd,
			command: "pi",
			args: ["--mode", "rpc"],
			cwd,
			env: {},
			initialPrompt: "fixture",
			spawnRpc,
			launchRecord: launch,
			authorizeWorker: fixtureAuthorizer("once", observed),
		});
		await waitFor(() => spawned.length === 1 && spawned[0]!.child.commands.length >= 2);
		const child = spawned[0]!.child;
		const host = await createWorkerHost(cwd, launch, child);
		const call = (id: string) =>
			fireToolHook(host, {
				toolName: "bash",
				toolCallId: id,
				input: { command: "git push origin main" },
			});
		const results = await Promise.all([call("call:once-a"), call("call:once-b")]);
		assert.equal(observed.calls, 1, "equivalent parallel calls shared one explicit user decision");
		assert.equal(results.filter((result) => result === undefined).length, 1);
		assert.equal(results.filter(blocked).length, 1);
		child.emitRecord({ type: "agent_settled", aborted: false });
		await handle.cancel().catch(() => undefined);
	} finally {
		await rm(cwd, { recursive: true, force: true });
	}
});

test("UCE-04 worker parent-only and cross-run/task replay requests fail closed without prompts", async () => {
	const cwd = await mkdtemp(path.join(tmpdir(), "uce-04-worker-denied-"));
	try {
		const launch = launchFixture(cwd);
		let calls = 0;
		let genericPrompts = 0;
		const { spawnRpc, spawned } = createFakeRpcSpawner();
		const handle = startRpcWorker({
			runId: launch.runId,
			runDir: cwd,
			command: "pi",
			args: ["--mode", "rpc"],
			cwd,
			env: {},
			initialPrompt: "fixture",
			spawnRpc,
			launchRecord: launch,
			authorizeWorker: () => {
				calls += 1;
				return { allowed: false, reason: "Explicit user approval is required for a new worker grant." };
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

		// Cross-run/task/repo forged request never reaches the parent callback.
		child.emitRecord({
			type: "extension_ui_request",
			id: "auth:forged-scope",
			method: "select",
			title:
				WORKER_AUTHORIZATION_PREFIX +
				JSON.stringify({
					operation: "shell:git:push",
					toolId: "bash",
					integrationId: "git",
					approvalScopeKey: "approval:child",
					grantScopeKey: "grant:child",
					invocationScopeKey: "invocation:child",
					policyFingerprint: "policy:fixture",
					policyVersion: 1,
					context: { runId: "run:other", taskId: "task:other", repoId: launch.repoId },
					capabilities: ["git:push"],
				}),
			options: ["Allow once", "Allow for session", "Deny"],
		});
		await waitFor(() => child.uiResponses.length === 1);
		const forged = JSON.parse(String(child.uiResponses[0]!.value)) as { allowed?: boolean; reason?: string };
		assert.equal(forged.allowed, false);
		assert.match(forged.reason ?? "", /run identity mismatch/i);
		assert.equal(calls, 0, "mismatched launch identity must not consult parent approval");
		assert.equal(genericPrompts, 0);

		// A valid request whose parent callback denies (parent-only grant is not a worker grant).
		child.emitRecord({
			type: "extension_ui_request",
			id: "auth:parent-denied",
			method: "select",
			title:
				WORKER_AUTHORIZATION_PREFIX +
				JSON.stringify({
					operation: "shell:git:push",
					toolId: "bash",
					integrationId: "git",
					approvalScopeKey: "approval:child-2",
					grantScopeKey: "grant:child-2",
					invocationScopeKey: "invocation:child-2",
					policyFingerprint: "policy:fixture",
					policyVersion: 1,
					context: { runId: launch.runId, taskId: launch.taskId, repoId: launch.repoId },
					capabilities: ["git:push"],
				}),
			options: ["Allow once", "Allow for session", "Deny"],
		});
		await waitFor(() => child.uiResponses.length === 2);
		const denied = JSON.parse(String(child.uiResponses[1]!.value)) as { allowed?: boolean; reason?: string };
		assert.equal(denied.allowed, false);
		assert.match(denied.reason ?? "", /explicit user approval/i);
		assert.equal(calls, 1);
		assert.equal(genericPrompts, 0, "protected authorization never falls back to a generic prompt");
		child.emitRecord({ type: "agent_settled", aborted: false });
		await handle.cancel().catch(() => undefined);
	} finally {
		await rm(cwd, { recursive: true, force: true });
	}
});

test("UCE-04 worker rejects a broader grant response and parent launch wires trusted identity", async () => {
	const cwd = await mkdtemp(path.join(tmpdir(), "uce-04-worker-broader-"));
	try {
		const launch = launchFixture(cwd);
		const { spawnRpc, spawned } = createFakeRpcSpawner();
		const handle = startRpcWorker({
			runId: launch.runId,
			runDir: cwd,
			command: "pi",
			args: ["--mode", "rpc"],
			cwd,
			env: {},
			initialPrompt: "fixture",
			spawnRpc,
			launchRecord: launch,
		});
		await waitFor(() => spawned.length === 1 && spawned[0]!.child.commands.length >= 2);
		const child = spawned[0]!.child;
		const host = createFakeHost({
			sessionId: launch.runId,
			sessionFile: path.join(cwd, "broad.jsonl"),
			cwd,
			hasUI: true,
			trusted: true,
		});
		host.ctx.ui.select = async (title: string) => {
			const request = JSON.parse(title.slice(WORKER_AUTHORIZATION_PREFIX.length)) as {
				operation: string;
				toolId: string;
				integrationId: string;
				policyVersion: number;
			};
			return JSON.stringify({
				allowed: true,
				duration: "session",
				grant: {
					grantId: "grant:broader",
					parentSessionId: launch.parentSessionId,
					workerId: launch.workerId,
					runId: launch.runId,
					taskId: launch.taskId,
					repoId: launch.repoId,
					capabilities: ["system:sudo"],
					tools: [request.toolId],
					integrations: [request.integrationId],
					policyVersion: request.policyVersion,
					duration: "session",
				},
			});
		};
		await withEnv(
			{
				PI_SUBAGENT_CHILD: "1",
				PI_SUBAGENT_RPC: "1",
				PI_SUBAGENT_ROLE: launch.role,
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
		const broader = await fireToolHook(host, {
			toolName: "bash",
			toolCallId: "call:broader-grant",
			input: { command: "git push origin main" },
		});
		assert.ok(blocked(broader));
		assert.match(broader.reason ?? "", /approval-denied|approval-required/i);
		child.emitRecord({ type: "agent_settled", aborted: false });
		await handle.cancel().catch(() => undefined);
	} finally {
		await rm(cwd, { recursive: true, force: true });
	}
});

test("UCE-04 parent launch carries trusted launch identity for worker scope", async () => {
	await withHarness({}, async (harness) => {
		const started = await harness.call("subagent", {
			task: "Inspect fixture",
			role: "explore",
			capabilities: ["git:push"],
		});
		const run = started.details as { id: string; cwd: string };
		const env = harness.spawnedRpc[0]!.options.env;
		const raw = env[WORKER_LAUNCH_ENV];
		assert.equal(typeof raw, "string");
		const launch = JSON.parse(String(raw)) as WorkerLaunchRecord;
		assert.equal(launch.parentSessionId, harness.ctx.sessionManager.getSessionId());
		assert.equal(launch.workerId, run.id);
		assert.equal(launch.runId, run.id);
		assert.equal(launch.taskId, run.id);
		assert.equal(launch.repoId, resolveRepoPolicyContext(run.cwd).id);
		assert.equal(launch.role, "explore");
		assert.equal(launch.mode, "review");
		assert.equal(launch.modeSource, "inferred");
		assert.deepEqual(launch.capabilityCeiling, [], "read-only role clamps requested capabilities");
		assert.ok(launch.tools.includes("read"));
		assert.equal(launch.integrations.includes("git"), false, "clamped ceiling cannot add the git integration");
		await harness.completeRun(run as never);
	});
});

test("UCE-04 child with RPC/child markers and no launch record fails closed without generic UI fallback", async () => {
	const cwd = await mkdtemp(path.join(tmpdir(), "uce-04-missing-launch-"));
	try {
		let genericPrompts = 0;
		const host = createFakeHost({
			sessionId: "session:missing-launch",
			sessionFile: path.join(cwd, "missing-launch.jsonl"),
			cwd,
			hasUI: true,
			trusted: true,
		});
		host.ctx.ui.select = async () => {
			genericPrompts += 1;
			return "Allow once";
		};
		await withEnv(
			{
				PI_SUBAGENT_CHILD: "1",
				PI_SUBAGENT_RPC: "1",
				PI_SUBAGENT_ROLE: "coder",
				PI_SUBAGENT_CAPABILITIES: "git:push",
			},
			async () => {
				Object.assign(host.pi, {
					getFlag: () => undefined,
					getActiveTools: () => ["read", "bash", "edit", "write"],
					getThinkingLevel: () => "medium",
					registerMessageRenderer: () => undefined,
					registerEntryRenderer: () => undefined,
				});
				createSubagentExtension()(host.pi);
				await host.fire("session_start", {});
				const result = await fireToolHook(host, {
					toolName: "bash",
					toolCallId: "call:missing-launch-push",
					input: { command: "git push origin main" },
				});
				assert.ok(blocked(result));
				assert.match(result.reason ?? "", /trusted launch identity is missing|approval-required/i);
				assert.equal(genericPrompts, 0, "missing launch identity must never fall back to a generic UI approval");
			},
		);
	} finally {
		await rm(cwd, { recursive: true, force: true });
	}
});

test("UCE-04 replayed once response is bound to its invocation and consumed grant ID at the child hook", async () => {
	const cwd = await mkdtemp(path.join(tmpdir(), "uce-04-replay-once-"));
	try {
		const launch = launchFixture(cwd);
		let selectCalls = 0;
		let cachedResponse: string | undefined;
		const host = createFakeHost({
			sessionId: launch.runId,
			sessionFile: path.join(cwd, "replay-once.jsonl"),
			cwd,
			hasUI: true,
			trusted: true,
		});
		host.ctx.ui.select = async (title: string) => {
			selectCalls += 1;
			const request = JSON.parse(title.slice(WORKER_AUTHORIZATION_PREFIX.length)) as {
				capabilities: string[];
			};
			if (!cachedResponse) {
				const fullRequest = JSON.parse(title.slice(WORKER_AUTHORIZATION_PREFIX.length)) as Parameters<
					typeof createExactWorkerGrant
				>[0];
				cachedResponse = JSON.stringify({
					allowed: true,
					duration: "once",
					grant: createExactWorkerGrant(fullRequest, launch, request.capabilities, "once"),
				});
			}
			return cachedResponse;
		};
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
				const first = await fireToolHook(host, {
					toolName: "bash",
					toolCallId: "call:replay-once-first",
					input: { command: "git push origin main" },
				});
				assert.equal(first, undefined, "first invocation consumes the once grant");
				const replayedDifferentInput = await fireToolHook(host, {
					toolName: "bash",
					toolCallId: "call:replay-once-second",
					input: { command: "git push origin feature" },
				});
				assert.ok(blocked(replayedDifferentInput), "the same serialized once response must not authorize a different invocation");
				const replayedSameInput = await fireToolHook(host, {
					toolName: "bash",
					toolCallId: "call:replay-once-third",
					input: { command: "git push origin main" },
				});
				assert.ok(blocked(replayedSameInput), "a consumed grant ID cannot be replayed for another execution");
				assert.equal(selectCalls, 3);
			},
		);
	} finally {
		await rm(cwd, { recursive: true, force: true });
	}
});
