import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { test } from "node:test";

import orchestratorExtension from "../../../orchestrator/index.ts";
import {
	REJECTION_LOG_ENTRY_TYPE,
	WORKER_LAUNCH_ENV,
	WORKER_POLICY_SYNC_PREFIX,
	buildWorkerPolicySyncRequest,
	createCapabilityRegistry,
	createPolicySession,
	resolveRepoPolicyContext,
	type PolicySession,
	type WorkerLaunchRecord,
	type WorkerPolicyDecision,
	type WorkerPolicySyncInfo,
} from "../../../orchestrator/events.ts";
import { createSubagentExtension } from "../../index.ts";
import { startRpcWorker } from "../../rpc-supervisor.ts";
import { createFakeHost, type FakeHost } from "../fake-pi.ts";
import { createFakeRpcSpawner, type FakeRpcChild } from "../support/rpc-harness.ts";
import { waitFor, withEnv } from "../helpers.ts";

const SENTINEL = "SYNTHETIC_UCE05_SECRET_7f3a9c";

function blocked(value: unknown): value is { block: true; reason?: string } {
	return value !== null && typeof value === "object" && (value as { block?: unknown }).block === true;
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

function confirmCtx(): never {
	return {
		hasUI: true,
		ui: {
			confirm: async () => true,
			notify: () => undefined,
			select: async () => {
				throw new Error("unexpected interactive selection");
			},
		},
	} as never;
}

async function createParentPolicy(
	cwd: string,
	agentDir: string,
	sessionId = "session:parent-uce05",
): Promise<PolicySession> {
	const policy = createPolicySession({ actor: "parent" });
	policy.reconstruct({
		cwd,
		sessionManager: {
			getSessionId: () => sessionId,
			getSessionFile: () => path.join(agentDir, "parent-session.jsonl"),
			getBranch: () => [],
		},
	} as never);
	return policy;
}

function fixtureLaunch(cwd: string, overrides: Partial<WorkerLaunchRecord> = {}): WorkerLaunchRecord {
	const repo = resolveRepoPolicyContext(cwd);
	return {
		parentSessionId: "session:parent-uce05",
		workerId: "worker:uce05",
		runId: "run:uce05",
		taskId: "task:uce05",
		repoId: repo.id,
		repoPolicyFile: repo.filePath,
		role: "coder",
		mode: "implement",
		tools: ["read", "edit", "write", "bash"],
		integrations: ["local"],
		capabilityCeiling: [],
		policyVersion: 1,
		livePolicyChannel: true,
		...overrides,
	};
}

function bridgeChildSelect(child: FakeRpcChild) {
	let seq = 0;
	return async (title: string, options: string[]): Promise<string | undefined> => {
		const id = `uce05-bridge-${++seq}`;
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

async function createWorkerHost(
	cwd: string,
	launch: WorkerLaunchRecord,
	child: FakeRpcChild,
): Promise<FakeHost> {
	const host = createFakeHost({
		sessionId: launch.runId,
		sessionFile: path.join(cwd, `worker-${launch.runId}.jsonl`),
		cwd,
		hasUI: true,
		trusted: true,
		mode: "rpc",
	});
	host.ctx.ui.select = bridgeChildSelect(child);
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
	return host;
}

function rejectionEntries(host: FakeHost): Record<string, unknown>[] {
	return host.appended
		.filter((entry) => entry.customType === REJECTION_LOG_ENTRY_TYPE)
		.map((entry) => entry.data as Record<string, unknown>);
}

test("UCE-05 live repo deny updates parent and existing RPC worker versions without rewriting prior records", async () => {
	const root = await mkdtemp(path.join(tmpdir(), "uce-05-live-worker-"));
	const cwd = path.join(root, "repo");
	const agentDir = path.join(root, "agent");
	try {
		await mkdir(cwd, { recursive: true });
		await mkdir(agentDir, { recursive: true });
		await withEnv({ PI_CODING_AGENT_DIR: agentDir }, async () => {
			const parentPolicy = await createParentPolicy(cwd, agentDir);
			const launch = fixtureLaunch(cwd);
			const syncRequests: WorkerPolicySyncInfo["request"][] = [];
			let holdNextSync = true;
			let releaseSync: (() => void) | undefined;
			let enteredSync: (() => void) | undefined;
			const entered = new Promise<void>((resolve) => {
				enteredSync = resolve;
			});
			const release = new Promise<void>((resolve) => {
				releaseSync = resolve;
			});
			const { spawnRpc, spawned } = createFakeRpcSpawner();
			startRpcWorker({
				runId: launch.runId,
				runDir: cwd,
				command: "pi",
				args: ["--mode", "rpc"],
				cwd,
				env: {},
				initialPrompt: "fixture",
				spawnRpc,
				launchRecord: launch,
				syncWorkerPolicy: async (info) => {
					syncRequests.push(structuredClone(info.request));
					// Compute the busy call's update before the live policy changes.
					const decision = await parentPolicy.syncWorkerPolicy(info);
					if (holdNextSync) {
						holdNextSync = false;
						enteredSync?.();
						await release;
					}
					return decision;
				},
			});
			await waitFor(() => spawned.length === 1 && spawned[0]!.child.commands.length >= 2);
			const worker = await createWorkerHost(cwd, launch, spawned[0]!.child);

			// Establish an earlier parent record at version 1.
			assert.equal(
				await parentPolicy.evaluateToolCall(
					{ toolName: "edit", toolCallId: "call:parent-initial", input: { path: "initial.txt" } },
					confirmCtx(),
				),
				undefined,
			);

			// In-flight busy call already captured version 1; the deny arrives
			// before its response is delivered and must not rewrite that action.
			let sideEffectSpy = 0;
			const busyCall = fireToolHook(worker, {
				toolName: "edit",
				toolCallId: "call:busy-edit",
				input: { path: "busy.txt", content: "fixture" },
			});
			await entered;
			const restrict = await parentPolicy.permissionsCommand(
				"restrict session rule:uce05-deny-edit tool edit",
				confirmCtx(),
			);
			assert.match(restrict, /Added exact session deny/);
			releaseSync?.();
			const busyResult = await busyCall.then((value) => {
				if (value === undefined) sideEffectSpy += 1;
				return value;
			});
			assert.equal(busyResult, undefined, "in-flight action authorized under version 1 stays unchanged");
			assert.equal(sideEffectSpy, 1);

			const priorParentDecisions = parentPolicy.getAuthorizationDecisions();
			const priorParentJSON = JSON.stringify(priorParentDecisions);
			assert.ok(priorParentDecisions.at(-1)?.context.policyVersion === 1);

			// Parent's next direct and nested calls both use the new live version.
			assert.ok(
				blocked(
					await parentPolicy.evaluateToolCall(
						{ toolName: "edit", toolCallId: "call:parent-direct", input: { path: "a.txt" } },
						confirmCtx(),
					),
				),
			);
			const parentNested = await parentPolicy.evaluateToolCall(
				{
					toolName: "edit",
					toolCallId: "call:parent-nested",
					parentToolCallId: "codemode:parent",
					input: { path: "b.txt" },
				},
				confirmCtx(),
			);
			assert.ok(blocked(parentNested), "nested parent call uses the same live deny");
			assert.equal(JSON.stringify(priorParentDecisions), priorParentJSON, "prior decision records are immutable");

			const parentDenials = parentPolicy
				.getRejectionLog()
				.filter((record) => record.action === "visible");
			const latestParentDenial = parentDenials.at(-1)!;
			assert.ok(latestParentDenial.policyVersion > 1, "parent next call records the new policy version");
			assert.equal(parentPolicy.getRejectionLog().at(-1)?.action, "suppressed");
			assert.equal(parentPolicy.getRejectionLog().at(-1)?.suppressionCount, 1);

			// Existing worker direct/nested calls synchronize the new version and deny.
			const direct = await fireToolHook(worker, {
				toolName: "edit",
				toolCallId: "call:worker-direct",
				input: { path: "c.txt" },
			});
			assert.ok(blocked(direct));
			const nested = await fireToolHook(worker, {
				toolName: "edit",
				toolCallId: "call:worker-nested",
				parentToolCallId: "codemode:worker",
				input: { path: "d.txt" },
			});
			assert.ok(blocked(nested));
			const records = rejectionEntries(worker);
			const visible = records.filter((record) => record.action === "visible");
			assert.equal(visible.length, 1, "direct and nested equivalents yield one visible rejection");
			assert.equal(visible[0]?.policyVersion, latestParentDenial.policyVersion);
			assert.equal(visible[0]?.action, "visible");
			assert.equal(records.at(-1)?.action, "suppressed");
			assert.equal(records.at(-1)?.suppressionCount, 1);
			assert.equal(syncRequests.every((request) => typeof request.appliedPolicyVersion === "number"), true);

			// Compaction does not roll back the live policy version or restrictions.
			await worker.fire("session_compact", { reason: "threshold" });
			const afterCompact = await fireToolHook(worker, {
				toolName: "edit",
				toolCallId: "call:worker-compacted",
				input: { path: "e.txt" },
			});
			assert.ok(blocked(afterCompact));
			assert.equal(rejectionEntries(worker).at(-1)?.policyVersion, latestParentDenial.policyVersion);

			// Reset the session rule, then prove a live repo deny also reaches an
			// existing worker using the authoritative parent state.
			const resetSession = await parentPolicy.permissionsCommand(
				"reset session rule:uce05-deny-edit",
				confirmCtx(),
			);
			assert.match(resetSession, /Reset only session rule/);
			assert.equal(
				await fireToolHook(worker, {
					toolName: "edit",
					toolCallId: "call:worker-session-repaired",
					input: { path: "f.txt" },
				}),
				undefined,
			);
			const restrictRepo = await parentPolicy.permissionsCommand(
				"restrict repo rule:uce05-deny-repo-edit tool edit",
				confirmCtx(),
			);
			assert.match(restrictRepo, /Added exact repo deny/);
			const repoDenied = await fireToolHook(worker, {
				toolName: "edit",
				toolCallId: "call:worker-repo-denied",
				input: { path: "g.txt" },
			});
			assert.ok(blocked(repoDenied));
			assert.match(repoDenied.reason ?? "", /permission-denied/);
			const repoReset = await parentPolicy.permissionsCommand(
				"reset repo rule:uce05-deny-repo-edit",
				confirmCtx(),
			);
			assert.match(repoReset, /Reset only repo rule/);
			const repaired = await fireToolHook(worker, {
				toolName: "edit",
				toolCallId: "call:worker-repaired",
				input: { path: "f.txt" },
			});
			assert.equal(repaired, undefined, "a valid update restores normal policy for the next call");
			const latestSync = syncRequests.at(-1)!;
			assert.ok(latestSync.appliedPolicyVersion > 1);
		});
	} finally {
		await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
});

test("UCE-05 unreachable or stale worker policy channel pauses capability execution and recovers on valid update", async () => {
	const root = await mkdtemp(path.join(tmpdir(), "uce-05-stale-worker-"));
	const cwd = path.join(root, "repo");
	const agentDir = path.join(root, "agent");
	try {
		await mkdir(cwd, { recursive: true });
		await mkdir(agentDir, { recursive: true });
		await withEnv({ PI_CODING_AGENT_DIR: agentDir }, async () => {
			const parentPolicy = await createParentPolicy(cwd, agentDir);
			const launch = fixtureLaunch(cwd);
			let mode: "connected" | "disconnected" | "stale" = "connected";
			let staleDecision: WorkerPolicyDecision | undefined;
			const { spawnRpc, spawned } = createFakeRpcSpawner();
			startRpcWorker({
				runId: launch.runId,
				runDir: cwd,
				command: "pi",
				args: ["--mode", "rpc"],
				cwd,
				env: {},
				initialPrompt: "fixture",
				spawnRpc,
				launchRecord: launch,
				syncWorkerPolicy: async (info) => {
					if (mode === "disconnected") {
						return {
							ok: false,
							rejection: {
								contractVersion: 2,
								code: "worker-policy-unavailable",
								source: "worker",
								decidedBy: "default",
								retryable: false,
								remedy: "Reconnect the worker to its trusted parent policy channel and apply the next valid update before retrying capability execution.",
								equivalenceKey: "worker-policy:unavailable:v1",
							},
						};
					}
					if (mode === "stale" && staleDecision) return staleDecision;
					const current = await parentPolicy.syncWorkerPolicy(info);
					return current;
				},
			});
			await waitFor(() => spawned.length === 1 && spawned[0]!.child.commands.length >= 2);
			const worker = await createWorkerHost(cwd, launch, spawned[0]!.child);

			// First establish a valid synced version.
			assert.equal(
				await fireToolHook(worker, {
					toolName: "edit",
					toolCallId: "call:sync-initial",
					input: { path: "initial.txt" },
				}),
				undefined,
			);
			const initialUpdate = await parentPolicy.syncWorkerPolicy({
				request: {
					contractVersion: 1,
					parentSessionId: launch.parentSessionId,
					workerId: launch.workerId,
					runId: launch.runId,
					taskId: launch.taskId,
					repoId: launch.repoId,
					appliedPolicyVersion: launch.policyVersion,
				},
				launch,
			});
			assert.equal(initialUpdate.ok, true);

			// Disconnect: ordinary (non-sensitive) execution pauses fail closed.
			mode = "disconnected";
			let spy = 0;
			const disconnected = await fireToolHook(worker, {
				toolName: "edit",
				toolCallId: "call:disconnected-1",
				input: { path: "offline.txt" },
			});
			if (disconnected === undefined) spy += 1;
			assert.ok(blocked(disconnected));
			assert.match(disconnected.reason ?? "", /worker-policy-unavailable/);
			assert.match(disconnected.reason ?? "", /source=worker/);
			assert.match(disconnected.reason ?? "", /Reconnect.*policy channel/i);
			assert.equal(spy, 0, "no side effect occurs while the policy channel is unavailable");

			const duplicate = await fireToolHook(worker, {
				toolName: "edit",
				toolCallId: "call:disconnected-2",
				parentToolCallId: "codemode:offline",
				input: { path: "offline.txt" },
			});
			assert.ok(blocked(duplicate));
			const disconnectRecords = rejectionEntries(worker).filter(
				(record) => record.code === "worker-policy-unavailable",
			);
			assert.equal(disconnectRecords.filter((record) => record.action === "visible").length, 1);
			assert.equal(disconnectRecords.at(-1)?.action, "suppressed");
			assert.equal(disconnectRecords.at(-1)?.suppressionCount, 1);

			// Reconnect with a valid update removes the pause and applies new state.
			mode = "connected";
			const currentAtReconnect = await parentPolicy.syncWorkerPolicy({
				request: {
					contractVersion: 1,
					parentSessionId: launch.parentSessionId,
					workerId: launch.workerId,
					runId: launch.runId,
					taskId: launch.taskId,
					repoId: launch.repoId,
					appliedPolicyVersion: launch.policyVersion,
				},
				launch,
			});
			assert.equal(currentAtReconnect.ok, true);
			if (currentAtReconnect.ok) staleDecision = currentAtReconnect;
			const recovered = await fireToolHook(worker, {
				toolName: "edit",
				toolCallId: "call:reconnected",
				input: { path: "reconnected.txt" },
			});
			assert.equal(recovered, undefined, "valid update recovers execution");

			// Advance parent state and apply version 2 to the worker first.
			const restricted = await parentPolicy.permissionsCommand(
				"restrict repo rule:uce05-deny-stale tool edit",
				confirmCtx(),
			);
			assert.match(restricted, /Added exact repo deny/);
			const deniedCurrent = await fireToolHook(worker, {
				toolName: "edit",
				toolCallId: "call:current-version",
				input: { path: "current.txt" },
			});
			assert.ok(blocked(deniedCurrent));
			assert.match(deniedCurrent.reason ?? "", /permission-denied/);

			// Now deliver the older version 1 response: it must fail closed as stale.
			mode = "stale";
			const stale = await fireToolHook(worker, {
				toolName: "edit",
				toolCallId: "call:stale",
				input: { path: "stale.txt" },
			});
			assert.ok(blocked(stale));
			assert.match(stale.reason ?? "", /worker-policy-stale/);
			assert.match(stale.reason ?? "", /update/i);

			// A valid new-version update replaces the stale pause and enforces the deny.
			mode = "connected";
			const enforced = await fireToolHook(worker, {
				toolName: "edit",
				toolCallId: "call:stale-recovered",
				input: { path: "denied-after-update.txt" },
			});
			assert.ok(blocked(enforced));
			assert.match(enforced.reason ?? "", /permission-denied/);
			const visible = rejectionEntries(worker).filter((record) => record.action === "visible");
			assert.ok(visible.some((record) => record.code === "worker-policy-stale"));
			assert.ok(visible.some((record) => record.code === "permission-denied"));

			// Malformed parent policy is structured authorization failure, not soft degradation.
			await writeFile(path.join(cwd, ".pi", "permissions.json"), "{not-json\n", "utf8");
			const malformed = await fireToolHook(worker, {
				toolName: "edit",
				toolCallId: "call:malformed",
				input: { path: "malformed.txt" },
			});
			assert.ok(blocked(malformed));
			assert.match(malformed.reason ?? "", /policy-invalid/);
			assert.match(malformed.reason ?? "", /permissions\.json/);
			await writeFile(path.join(cwd, ".pi", "permissions.json"), JSON.stringify({ version: 1, rules: [] }) + "\n", "utf8");
			const fixed = await fireToolHook(worker, {
				toolName: "edit",
				toolCallId: "call:malformed-recovered",
				input: { path: "fixed.txt" },
			});
			assert.equal(fixed, undefined, "repairing the policy file yields a valid update");
			spawned[0]!.child.emitRecord({ type: "agent_settled", aborted: false });
		});
	} finally {
		await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
});

test("UCE-05 equivalent nonretryable denials suppress across direct/nested calls and changed classes decide independently", async () => {
	const root = await mkdtemp(path.join(tmpdir(), "uce-05-suppression-"));
	const cwd = path.join(root, "repo");
	const agentDir = path.join(root, "agent");
	try {
		await mkdir(cwd, { recursive: true });
		await mkdir(agentDir, { recursive: true });
		await withEnv({ PI_CODING_AGENT_DIR: agentDir }, async () => {
			const registry = createCapabilityRegistry();
			registry.registerTool({
				id: "fixture_write",
				integrationId: "local",
				defaultClass: "sensitive",
				activation: "Approve the exact fixture write.",
			});
			registry.registerClassification({
				operation: "fixture.op",
				class: "ordinary",
				capabilities: [],
				source: "uce05-fixture-v1",
				toolId: "fixture_write",
				integrationId: "local",
				readOnlyDeclarationTrusted: false,
				equivalenceKey: "fixture.op:ordinary-v1",
			});
			const observed: Record<string, unknown>[] = [];
			const policy = createPolicySession({
				actor: "parent",
				registry,
				onRejectionRecord: (record) => observed.push(structuredClone(record)),
			});
			policy.reconstruct({
				cwd,
				sessionManager: {
					getSessionId: () => "session:uce05-suppression",
					getSessionFile: () => path.join(agentDir, "suppression.jsonl"),
					getBranch: () => [],
				},
			} as never);
			const restricted = await policy.permissionsCommand(
				"restrict repo rule:uce05-deny-fixture tool fixture_write",
				confirmCtx(),
			);
			assert.match(restricted, /Added exact repo deny/);

			let sideEffectSpy = 0;
			let promptSpy = 0;
			const ctx = {
				hasUI: true,
				ui: {
					select: async () => {
						promptSpy += 1;
						return "Deny";
					},
				},
			} as never;
			const first = await policy.evaluateToolCall(
				{
					toolName: "fixture_write",
					toolCallId: "call:volatile-direct",
					input: { operation: "fixture.op", payload: "a" },
				},
				ctx,
			);
			if (first === undefined) sideEffectSpy += 1;
			assert.ok(blocked(first));
			const firstRecord = policy.getRejectionLog().at(-1)!;
			assert.equal(firstRecord.action, "visible");
			assert.equal(typeof firstRecord.source, "string");
			assert.equal(typeof firstRecord.decidedBy, "string");
			assert.equal(typeof firstRecord.retryable, "boolean");
			assert.equal(firstRecord.retryable, false);
			assert.ok(firstRecord.remedy.includes("/permissions"));
			assert.ok(firstRecord.equivalenceKey.length > 0);
			assert.equal(firstRecord.equivalenceKey.includes("volatile"), false);
			assert.equal(firstRecord.equivalenceKey.includes("call:"), false);

			const nested = await policy.evaluateToolCall(
				{
					toolName: "fixture_write",
					toolCallId: "call:volatile-nested",
					parentToolCallId: "codemode:fixture",
					input: { operation: "fixture.op", payload: "a" },
				},
				ctx,
			);
			if (nested === undefined) sideEffectSpy += 1;
			assert.ok(blocked(nested));
			assert.match(nested.reason ?? "", /suppressed/i);
			assert.equal(sideEffectSpy, 0);
			assert.equal(promptSpy, 0, "nonretryable denials never reroute to a prompt or alternate path");
			assert.equal(policy.getRejectionLog().filter((record) => record.action === "visible").length, 1);
			assert.equal(policy.getRejectionLog().at(-1)?.action, "suppressed");
			assert.equal(policy.getRejectionLog().at(-1)?.suppressionCount, 1);
			assert.equal(observed.filter((record) => record.action === "visible").length, 1);
			assert.equal(observed.at(-1)?.suppressionCount, 1);

			// Same equivalence key with a changed operation class is decided independently.
			registry.registerClassification({
				operation: "fixture.op",
				class: "sensitive",
				capabilities: [],
				source: "uce05-fixture-v2",
				toolId: "fixture_write",
				integrationId: "local",
				readOnlyDeclarationTrusted: false,
				equivalenceKey: "fixture.op:sensitive-v2",
			});
			const changedClass = await policy.evaluateToolCall(
				{
					toolName: "fixture_write",
					toolCallId: "call:volatile-class",
					input: { operation: "fixture.op", payload: "b" },
				},
				ctx,
			);
			assert.ok(blocked(changedClass));
			assert.equal(changedClass.reason?.includes("suppressed"), false);
			assert.equal(policy.getRejectionLog().filter((record) => record.action === "visible").length, 2);
			assert.equal(policy.getRejectionLog().at(-1)?.suppressionCount, 0);
			assert.equal(policy.getRejectionLog().at(-1)?.operationClass, "sensitive");
		});
	} finally {
		await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
});

test("UCE-05 rejection presentation redacts synthetic secrets and cannot retry or reroute", async () => {
	const root = await mkdtemp(path.join(tmpdir(), "uce-05-secret-"));
	const cwd = path.join(root, "repo");
	const agentDir = path.join(root, "agent");
	try {
		await mkdir(cwd, { recursive: true });
		await mkdir(agentDir, { recursive: true });
		await withEnv({ PI_CODING_AGENT_DIR: agentDir }, async () => {
			const observed: unknown[] = [];
			const policy = createPolicySession({
				actor: "parent",
				onRejectionRecord: (record) => observed.push(record),
			});
			policy.reconstruct({
				cwd,
				sessionManager: {
					getSessionId: () => "session:uce05-secret",
					getSessionFile: () => path.join(agentDir, "secret.jsonl"),
					getBranch: () => [],
				},
			} as never);
			await policy.permissionsCommand(
				"restrict repo rule:uce05-deny-bash tool bash",
				confirmCtx(),
			);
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
			const event = {
				toolName: "bash",
				toolCallId: "call:secret-fixture",
				input: { command: `echo access_token=${SENTINEL}` },
			};
			const first = await policy.evaluateToolCall(event, ctx);
			assert.ok(blocked(first));
			const second = await policy.evaluateToolCall(
				{ ...event, toolCallId: "call:secret-fixture-2" },
				ctx,
			);
			assert.ok(blocked(second));
			assert.equal(prompts, 0, "denied operations are not retried or rerouted through prompts");
			const observables = [
				first.reason ?? "",
				second.reason ?? "",
				policy.getAuthorizationDecisions(),
				policy.getRejectionLog(),
				observed,
			];
			for (const observable of observables) {
				assert.equal(JSON.stringify(observable).includes(SENTINEL), false);
			}
		});
	} finally {
		await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
});

test("UCE-05 production parent wires live policy sync into the existing RPC worker channel", async () => {
	const root = await mkdtemp(path.join(tmpdir(), "uce-05-production-"));
	const cwd = path.join(root, "repo");
	const agentDir = path.join(root, "agent");
	try {
		await mkdir(cwd, { recursive: true });
		await mkdir(agentDir, { recursive: true });
		await withEnv({ PI_CODING_AGENT_DIR: agentDir }, async () => {
			const { spawnRpc, spawned } = createFakeRpcSpawner();
			const parent = createFakeHost({
				sessionId: "session:uce05-production-parent",
				sessionFile: path.join(agentDir, "parent-production.jsonl"),
				cwd,
				hasUI: true,
				trusted: true,
				model: { provider: "example", id: "parent/model" },
			});
			Object.assign(parent.pi, {
				getFlag: () => undefined,
				getActiveTools: () => ["read", "bash", "edit", "write"],
				getThinkingLevel: () => "medium",
				registerMessageRenderer: () => undefined,
				registerEntryRenderer: () => undefined,
			});
			parent.ctx.ui.notify = () => undefined;
			parent.ctx.ui.confirm = async () => true;
			parent.ctx.ui.select = async () => "Deny";
			orchestratorExtension(parent.pi, { role: "parent" });
			createSubagentExtension({ spawnRpc })(parent.pi);
			await parent.fire("session_start", {});
			await parent.fire("before_agent_start", { prompt: "UCE-05 production parent" });

			const started = await parent.callTool("subagent", {
				task: "bounded live policy fixture task",
				role: "coder",
			});
			const run = started.details as { id: string; cwd: string };
			await waitFor(() => spawned.length === 1 && spawned[0]!.child.commands.length >= 2);
			const child = spawned[0]!.child;
			const launch = JSON.parse(String(spawned[0]!.options.env[WORKER_LAUNCH_ENV])) as WorkerLaunchRecord;
			assert.equal(launch.livePolicyChannel, true, "production launches opt into the live policy channel");
			assert.equal(launch.runId, run.id);
			const worker = await createWorkerHost(cwd, launch, child);

			assert.equal(
				await fireToolHook(worker, {
					toolName: "edit",
					toolCallId: "call:prod-live-1",
					input: { path: "prod-a.txt" },
				}),
				undefined,
				"ordinary worker call syncs through the shared host event bus",
			);
			await parent.fire("input", {
				text: "/permissions restrict repo rule:prod-live-deny tool edit",
				source: "interactive",
			});
			const blockedEdit = await fireToolHook(worker, {
				toolName: "edit",
				toolCallId: "call:prod-live-2",
				input: { path: "prod-b.txt" },
			});
			assert.ok(blocked(blockedEdit));
			assert.match(blockedEdit.reason ?? "", /permission-denied/);
			assert.equal(rejectionEntries(worker).filter((record) => record.action === "visible").length, 1);
			// The RPC channel remains a protected policy channel, never a generic prompt.
			assert.equal(
				spawned[0]!.child.commands.some(
					(command) => typeof command.message === "string" && command.message.includes(WORKER_POLICY_SYNC_PREFIX),
				),
				false,
			);
			child.emitRecord({ type: "agent_settled", aborted: false });
			await parent.fire("session_shutdown", {});
		});
	} finally {
		await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
});

test("PR8 R5 policy revisions stay monotonic across same-session reconstruction", async () => {
	const root = await mkdtemp(path.join(tmpdir(), "pr8-r5-policy-version-"));
	const cwd = path.join(root, "repo");
	const agentDir = path.join(root, "agent");
	try {
		await mkdir(cwd, { recursive: true });
		await mkdir(agentDir, { recursive: true });
		await withEnv({ PI_CODING_AGENT_DIR: agentDir }, async () => {
			const parentPolicy = await createParentPolicy(cwd, agentDir);
			const launch = fixtureLaunch(cwd);
			let state: { policyVersion: number } = { policyVersion: 1 };
			const sync = async (): Promise<number> => {
				const result = await parentPolicy.syncWorkerPolicy({
					launch,
					request: buildWorkerPolicySyncRequest(launch, state),
				});
				assert.equal(result.ok, true);
				if (result.ok) state = result.update;
				return result.ok ? result.update.policyVersion : -1;
			};
			assert.equal(await sync(), 1);
			await parentPolicy.permissionsCommand("restrict session rule:r5-deny-edit tool edit", confirmCtx());
			assert.equal(await sync(), 2);
			parentPolicy.reconstruct({
				cwd,
				sessionManager: {
					getSessionId: () => "session:parent-uce05",
					getSessionFile: () => path.join(agentDir, "parent-session.jsonl"),
					getBranch: () => [],
				},
			} as never);
			assert.ok(parentPolicy.getWorkerPolicyState().policyVersion >= 2);
			assert.equal(await sync(), 2);
			await parentPolicy.permissionsCommand("restrict session rule:r5-deny-write tool write", confirmCtx());
			assert.equal(await sync(), 3);
		});
	} finally {
		await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
});
