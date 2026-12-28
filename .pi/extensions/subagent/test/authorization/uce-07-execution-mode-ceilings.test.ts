import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";

import orchestratorExtension from "../../../orchestrator/index.ts";
import {
	REJECTION_LOG_ENTRY_TYPE,
	WORKER_LAUNCH_ENV,
	createAuthorizationEngine,
	createCapabilityRegistry,
	createPolicySession,
	resolveRepoPolicyContext,
	type AuthorizationContext,
	type ContextDelta,
	type WorkerLaunchRecord,
} from "../../../orchestrator/events.ts";
import { createSubagentExtension } from "../../index.ts";
import { createFakeHost, type FakeHost } from "../fake-pi.ts";
import { createFakeRpcSpawner, type FakeRpcChild } from "../support/rpc-harness.ts";
import { waitFor, withEnv } from "../helpers.ts";

const MODE_ENTRY_TYPE = "orchestrator-execution-mode";
const SENTINEL = "uce07-synthetic-secret-do-not-leak";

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

function rejectionEntries(host: FakeHost): Record<string, unknown>[] {
	return host.appended
		.filter((entry) => entry.customType === REJECTION_LOG_ENTRY_TYPE)
		.map((entry) => entry.data as Record<string, unknown>);
}

function modeEntries(host: FakeHost): Record<string, unknown>[] {
	return host.appended
		.filter((entry) => entry.customType === MODE_ENTRY_TYPE)
		.map((entry) => entry.data as Record<string, unknown>);
}

function deliveredModeDeltas(host: FakeHost): ContextDelta[] {
	return host.messages
		.map((entry) => (entry.message.details as { delta?: ContextDelta } | undefined)?.delta)
		.filter((delta): delta is ContextDelta => Boolean(delta) && delta.kind === "mode");
}

function context(overrides: Partial<AuthorizationContext> = {}): AuthorizationContext {
	return {
		sessionId: "session:uce07",
		executionId: "execution:uce07",
		runId: "run:uce07",
		taskId: "task:uce07",
		repoId: "repo:uce07",
		actor: "parent",
		role: "parent",
		mode: "auto",
		modeSource: "none",
		toolId: "read",
		integrationId: "local",
		policyVersion: 1,
		catalogVersion: 1,
		...overrides,
	};
}

function readOnlyFixtureRegistry() {
	const registry = createCapabilityRegistry();
	registry.registerRepo({ id: "repo:uce07", activation: "Select repo:uce07 in /permissions." });
	registry.registerIntegration({
		id: "fixture-read",
		defaultClass: "unknown",
		tools: ["fixture_read", "fixture_write"],
		activation: "Trust the fixture integration to honor its read-only declaration.",
	});
	registry.registerTool({
		id: "fixture_read",
		integrationId: "fixture-read",
		defaultClass: "ordinary",
		activation: "Use the exact fixture read.",
	});
	registry.registerTool({
		id: "fixture_write",
		integrationId: "fixture-read",
		defaultClass: "unknown",
		activation: "Approve the exact fixture external mutation.",
	});
	registry.registerClassification({
		operation: "tool:fixture_read",
		class: "ordinary",
		capabilities: [],
		source: "uce07-fixture",
		toolId: "fixture_read",
		integrationId: "fixture-read",
		readOnlyDeclarationTrusted: true,
		equivalenceKey: "tool:fixture_read:v1",
	});
	registry.registerClassification({
		operation: "tool:fixture_write",
		class: "unknown",
		capabilities: [],
		source: "uce07-fixture",
		toolId: "fixture_write",
		integrationId: "fixture-read",
		readOnlyDeclarationTrusted: false,
		equivalenceKey: "tool:fixture_write:v1",
	});
	return registry;
}

interface ParentHostOptions {
	planArtifactRoot?: string;
	activeTools?: string[];
	withSubagent?: boolean;
}

function prepareHostPi(host: FakeHost, activeTools: string[]) {
	Object.assign(host.pi, {
		getFlag: () => undefined,
		getActiveTools: () => activeTools,
		getThinkingLevel: () => "medium",
		registerMessageRenderer: () => undefined,
		registerEntryRenderer: () => undefined,
	});
}

async function createOrchestratorHost(
	cwd: string,
	agentDir: string,
	options: ParentHostOptions = {},
): Promise<{ host: FakeHost; spawned: ReturnType<typeof createFakeRpcSpawner>["spawned"] }> {
	const { spawnRpc, spawned } = createFakeRpcSpawner();
	const host = createFakeHost({
		sessionId: "session:uce07-parent",
		sessionFile: path.join(agentDir, "parent.jsonl"),
		cwd,
		hasUI: true,
		trusted: true,
		model: { provider: "example", id: "parent/model" },
	});
	prepareHostPi(host, options.activeTools ?? ["read", "bash", "edit", "write", "subagent"]);
	host.ctx.ui.select = async () => "Deny";
	orchestratorExtension(host.pi, {
		role: "parent",
		...(options.planArtifactRoot !== undefined ? { planArtifactRoot: options.planArtifactRoot } : {}),
	} as never);
	if (options.withSubagent) {
		createSubagentExtension({ spawnRpc } as never)(host.pi);
	}
	await host.fire("session_start", {});
	await host.fire("before_agent_start", { prompt: "UCE-07 mode fixture" });
	return { host, spawned };
}

function bridgeChildSelect(child: FakeRpcChild) {
	let seq = 0;
	return async (title: string, options: string[]): Promise<string | undefined> => {
		const id = `uce07-bridge-${++seq}`;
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
	options: { child?: FakeRpcChild; agentDir?: string } = {},
): Promise<FakeHost> {
	const host = createFakeHost({
		sessionId: launch.runId,
		sessionFile: path.join(cwd, `worker-${launch.runId}.jsonl`),
		cwd,
		hasUI: true,
		trusted: true,
		mode: "rpc",
	});
	host.ctx.ui.select = options.child ? bridgeChildSelect(options.child) : async () => undefined;
	await withEnv(
		{
			PI_CODING_AGENT_DIR: options.agentDir ?? path.join(path.dirname(cwd), "agent"),
			PI_SUBAGENT_CHILD: "1",
			PI_SUBAGENT_RPC: "1",
			PI_SUBAGENT_ROLE: launch.role,
			[WORKER_LAUNCH_ENV]: JSON.stringify(launch),
		},
		async () => {
			prepareHostPi(host, [...launch.tools]);
			createSubagentExtension({} as never)(host.pi);
			await host.fire("session_start", {});
		},
	);
	return host;
}

test("UCE-07 /mode selects four distinct persisted modes, rejects agent input, and emits changed deltas only", async () => {
	const root = await mkdtemp(path.join(tmpdir(), "uce07-mode-selection-"));
	const cwd = path.join(root, "repo");
	const agentDir = path.join(root, "agent");
	try {
		await mkdir(cwd, { recursive: true });
		await mkdir(agentDir, { recursive: true });
		await withEnv({ PI_CODING_AGENT_DIR: agentDir }, async () => {
			const { host } = await createOrchestratorHost(cwd, agentDir, { planArtifactRoot: "specs" });
			assert.ok(
				host.statuses.some((entry) => entry.key === "orchestrator-mode" && /auto/.test(entry.text ?? "")),
				"default auto mode is visible on session start",
			);

			await host.runCommand("delegation", "--json");
			const beforeDelegation = JSON.parse(
				String(host.messages.at(-1)?.message.content ?? "{}"),
			) as { mode?: string; sessionModeOverride?: string | null; roles?: unknown };
			const seen: string[] = [];
			for (const selection of [
				"/mode auto",
				"/mode implement",
				"/mode review",
				"/mode plan specs/plan.md",
			]) {
				const result = await host.fire("input", { text: selection, source: "interactive" });
				assert.deepEqual(result, { action: "handled" }, selection);
				const expected = selection.split(/\s+/u)[1]!;
				seen.push(expected);
				const modeEntry = modeEntries(host).at(-1);
				assert.equal(modeEntry?.mode, expected, `${selection} persisted its exact mode`);
				assert.equal(modeEntry?.modeSource, "explicit");
				assert.ok(
					host.statuses.some(
						(entry) => entry.key === "orchestrator-mode" && (entry.text ?? "").includes(expected),
					),
					`${expected} is visible in status`,
				);
				await host.fire("before_agent_start", { prompt: "UCE-07 next turn" });
				const deltas = deliveredModeDeltas(host);
				const executionDeltas = deltas.filter((delta) => (delta.payload as { scope?: string }).scope === "execution");
				assert.ok(
					executionDeltas.some((delta) => (delta.payload as { mode?: string }).mode === expected),
					`${expected} appears in the next context delta`,
				);
				await host.fire("before_agent_start", { prompt: "UCE-07 unchanged turn" });
				assert.equal(
					deliveredModeDeltas(host).length,
					deltas.length,
					"unchanged mode state emits no additional delta",
				);
			}
			assert.deepEqual(seen, ["auto", "implement", "review", "plan"]);
			await host.runCommand("delegation", "--json");
			const afterDelegation = JSON.parse(
				String(host.messages.at(-1)?.message.content ?? "{}"),
			) as { mode?: string; sessionModeOverride?: string | null; roles?: unknown };
			assert.equal(afterDelegation.mode, beforeDelegation.mode, "execution mode never changes delegation mode");
			assert.equal(
				afterDelegation.sessionModeOverride,
				beforeDelegation.sessionModeOverride,
				"execution mode never changes the delegation session override",
			);
			assert.deepEqual(afterDelegation.roles, beforeDelegation.roles, "execution mode never changes grants or roles");

			const status = await host.fire("input", { text: "/mode", source: "interactive" });
			assert.deepEqual(status, { action: "handled" });
			const statusOutput = host.notifications.at(-1)?.message ?? "";
			assert.match(statusOutput, /plan/);
			assert.match(statusOutput, /specs\/plan\.md/);

			const explain = await host.fire("input", { text: "/mode explain", source: "interactive" });
			assert.deepEqual(explain, { action: "handled" });
			assert.match(host.notifications.at(-1)?.message ?? "", /review/);
			assert.match(host.notifications.at(-1)?.message ?? "", /plan/);

			const entriesBeforeAgent = modeEntries(host).length;
			for (const source of ["extension", "rpc-agent", "model"]) {
				const rejected = await host.fire("input", { text: "/mode review", source });
				assert.deepEqual(rejected, { action: "handled" }, `${source} /mode is consumed, never processed`);
			}
			assert.equal(modeEntries(host).length, entriesBeforeAgent, "non-user input changed no mode");
			assert.equal(modeEntries(host).at(-1)?.mode, "plan");

			const promptResult = await host.fire("input", {
				text: "Implement this feature now",
				source: "interactive",
			});
			assert.notDeepEqual(promptResult, { action: "handled" }, "plain implement language is not a mode command");
			assert.equal(modeEntries(host).at(-1)?.mode, "plan", "inferred language changed no persisted mode");

			await host.fire("session_compact", { reason: "threshold" });
			await host.fire("before_agent_start", { prompt: "UCE-07 post-compaction" });
			assert.ok(
				deliveredModeDeltas(host).some(
					(delta) =>
						(delta.payload as { scope?: string }).scope === "execution" &&
						(delta.payload as { mode?: string }).mode === "plan",
				),
				"compaction restores the current execution mode delta",
			);

			const branch = host.appended.map((entry, index) => ({
				type: "custom",
				id: `entry-${index}`,
				parentId: index === 0 ? null : `entry-${index - 1}`,
				customType: entry.customType,
				data: entry.data,
			}));
			const resumed = createFakeHost({
				sessionId: "session:uce07-parent",
				sessionFile: path.join(agentDir, "parent.jsonl"),
				cwd,
				hasUI: true,
				trusted: true,
				branch,
			});
			prepareHostPi(resumed, ["read", "write"]);
			orchestratorExtension(resumed.pi, { role: "parent", planArtifactRoot: "specs" } as never);
			await resumed.fire("session_start", {});
			assert.ok(
				resumed.statuses.some(
					(entry) => entry.key === "orchestrator-mode" && /plan/.test(entry.text ?? ""),
				),
				"persisted explicit mode is restored on session reload",
			);
			await resumed.fire("before_agent_start", { prompt: "UCE-07 resumed" });
			assert.ok(
				deliveredModeDeltas(resumed).some((delta) => (delta.payload as { mode?: string }).mode === "plan"),
				"restored mode reaches the next context",
			);
		});
	} finally {
		await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
});

test("UCE-07 inferred implement changes no authority and explicit review denies mutations before approval or side effects", async () => {
	const registry = readOnlyFixtureRegistry();
	let sideEffects = 0;
	let approvalCalls = 0;
	const inferred = createAuthorizationEngine(registry);
	const inferredWrite = inferred.authorize(
		context({ mode: "implement", modeSource: "inferred", toolId: "write", integrationId: "local" }),
		"tool:write",
		{
			rules: [
				{
					id: "rule:deny-write",
					scope: "repo",
					effect: "deny",
					duration: "persistent",
					toolId: "write",
					repoId: "repo:uce07",
					createdBy: "user",
				},
			],
		},
	);
	assert.equal(inferredWrite.allowed, false, "inferred implement elevated an otherwise denied mutation");
	assert.equal(inferredWrite.rejection?.code, "permission-denied");
	const inferredSensitive = await inferred.dispatch({
		context: context({ mode: "implement", modeSource: "inferred", toolId: "fixture_write", integrationId: "fixture-read" }),
		operation: "tool:fixture_write",
		execute: () => {
			sideEffects += 1;
		},
	});
	assert.equal(inferredSensitive.executed, false);
	assert.equal(sideEffects, 0);
	assert.equal(inferredSensitive.decision.rejection?.code, "approval-required");
	assert.equal(inferredSensitive.decision.rejection?.source, "permission");
	assert.equal(approvalCalls, 0, "inference did not authorize or bypass approval");

	for (const mode of ["review", "plan"] as const) {
		for (const [toolId, integrationId, operation, input] of [
			["mcp__fixture__mutate", "mcp:fixture", "tool:mcp__fixture__mutate", { payload: SENTINEL }],
			["jira_add_comment", "jira", "tool:jira_add_comment", { issueKey: "FIX-1", body: SENTINEL }],
		] as const) {
			let localApprovalCalls = 0;
			let localSideEffects = 0;
			const result = await createAuthorizationEngine(registry).dispatch({
				context: context({
					mode,
					modeSource: "explicit",
					toolId,
					integrationId,
				}),
				operation,
				input,
				approve: () => {
					localApprovalCalls += 1;
					return { allowed: true, ruleId: "approval:mode-present", scopeKey: "unused" };
				},
				execute: () => {
					localSideEffects += 1;
				},
			});
			assert.equal(result.executed, false, `${mode} ${toolId}`);
			assert.equal(localSideEffects, 0, `${mode} ${toolId} side effect`);
			assert.equal(localApprovalCalls, 0, `${mode} ${toolId} prompted despite ceiling`);
			assert.equal(result.decision.rejection?.code, "mode-denied");
			assert.equal(result.decision.rejection?.source, "mode");
			assert.equal(result.decision.rejection?.retryable, false);
			assert.match(result.decision.rejection?.remedy ?? "", new RegExp(`${mode}|implement`, "i"));
			assert.equal(JSON.stringify(result.decision).includes(SENTINEL), false);
		}

		const untrustedRead = createAuthorizationEngine(registry).authorize(
			context({ mode, modeSource: "explicit", toolId: "fixture_read", integrationId: "fixture-read" }),
			"tool:fixture_read",
		);
		assert.equal(untrustedRead.allowed, false, `${mode} untrusted read-only declaration must remain unknown`);
		assert.equal(untrustedRead.rejection?.source, "mode");

		const trustedRead = createAuthorizationEngine(registry, {
			getTrustedIntegrations: () => [{ integrationId: "fixture-read", source: "user:global" }],
		}).authorize(
			context({ mode, modeSource: "explicit", toolId: "fixture_read", integrationId: "fixture-read" }),
			"tool:fixture_read",
		);
		assert.equal(trustedRead.allowed, true, `${mode} approved trusted read follows normal policy`);

		const deniedTrustedRead = createAuthorizationEngine(registry, {
			getTrustedIntegrations: () => [{ integrationId: "fixture-read", source: "user:global" }],
		}).authorize(
			context({ mode, modeSource: "explicit", toolId: "fixture_read", integrationId: "fixture-read" }),
			"tool:fixture_read",
			{
				rules: [
					{
						id: "rule:uce07-deny-read",
						scope: "repo",
						effect: "deny",
						duration: "persistent",
						toolId: "fixture_read",
						repoId: "repo:uce07",
						createdBy: "user",
					},
				],
			},
		);
		assert.equal(deniedTrustedRead.allowed, false, `${mode} repo deny beats trusted read`);
		assert.equal(deniedTrustedRead.rejection?.source, "permission");
	}

	const root = await mkdtemp(path.join(tmpdir(), "uce07-review-"));
	const cwd = path.join(root, "repo");
	const agentDir = path.join(root, "agent");
	try {
		await mkdir(cwd, { recursive: true });
		await mkdir(agentDir, { recursive: true });
		await withEnv({ PI_CODING_AGENT_DIR: agentDir }, async () => {
			const { host } = await createOrchestratorHost(cwd, agentDir, { planArtifactRoot: "specs" });
			await host.fire("input", { text: "/mode review", source: "interactive" });
			for (const event of [
				{ toolName: "write", input: { path: "src/app.ts", content: "changed" } },
				{ toolName: "edit", input: { path: "src/app.ts", oldText: "a", newText: "b" } },
				{ toolName: "bash", input: { command: "echo hi > out.txt" } },
				{ toolName: "powershell", input: { command: "Set-Content out.txt hi" } },
				{ toolName: "jira_add_comment", input: { issueKey: "FIX-1", body: "fixture" } },
				{ toolName: "mcp__fixture__mutate", input: { payload: "fixture" } },
			] as const) {
				const result = await fireToolHook(host, {
					toolCallId: `call:review:${Math.random()}`,
					parentToolCallId: "call:review:codemode",
					...event,
				});
				assert.ok(blocked(result), JSON.stringify(event));
				assert.match(result.reason ?? "", /mode-denied/, JSON.stringify(event));
				assert.match(result.reason ?? "", /source=mode/, JSON.stringify(event));
			}
			assert.equal(
				await fireToolHook(host, { toolCallId: "call:review:read", toolName: "read", input: { path: "src/app.ts" } }),
				undefined,
				"local read remains allowed in review",
			);
			const rejection = rejectionEntries(host).findLast((record) => record.action === "visible");
			assert.equal(rejection?.source, "mode");
			assert.equal(rejection?.mode, "review");

			const repo = resolveRepoPolicyContext(cwd);
			const worker = await createWorkerHost(
				cwd,
				{
					parentSessionId: "session:uce07-parent",
					workerId: "worker:uce07-review",
					runId: "run:uce07-review",
					taskId: "task:uce07-review",
					repoId: repo.id,
					repoPolicyFile: repo.filePath,
					role: "coder",
					mode: "review",
					tools: ["read", "write", "edit", "bash"],
					integrations: ["local"],
					capabilityCeiling: [],
					policyVersion: 1,
				},
				{ agentDir },
			);
			const workerWrite = await fireToolHook(worker, {
				toolCallId: "call:review:worker-write",
				toolName: "write",
				input: { path: "src/app.ts", content: "worker write" },
			});
			assert.ok(blocked(workerWrite));
			assert.match(workerWrite.reason ?? "", /mode-denied/);
			assert.match(workerWrite.reason ?? "", /source=mode/);
		});
	} finally {
		await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
});

test("UCE-07 explicit plan permits only the exact contained artifact and denies aliases, traversal, symlinks, shell, Jira, unknown and worker writes", async () => {
	const root = await mkdtemp(path.join(tmpdir(), "uce07-plan-"));
	const cwd = path.join(root, "repo");
	const agentDir = path.join(root, "agent");
	try {
		await mkdir(path.join(cwd, "specs"), { recursive: true });
		await mkdir(path.join(cwd, "src"), { recursive: true });
		await mkdir(path.join(cwd, ".pi"), { recursive: true });
		await mkdir(agentDir, { recursive: true });
		const outside = path.join(cwd, "outside.md");
		await writeFile(outside, "outside\n", "utf8");
		await symlink(outside, path.join(cwd, "specs", "escape.md"));
		await symlink(cwd, path.join(cwd, "alias"));
		await withEnv({ PI_CODING_AGENT_DIR: agentDir }, async () => {
			const { host } = await createOrchestratorHost(cwd, agentDir, { planArtifactRoot: "specs" });
			const selected = await host.fire("input", {
				text: "/mode plan @specs/plan.md",
				source: "interactive",
			});
			assert.deepEqual(selected, { action: "handled" });
			assert.equal(modeEntries(host).at(-1)?.mode, "plan");

			for (const pathInput of [
				"specs/plan.md",
				"@specs/plan.md",
				pathToFileURL(path.join(cwd, "specs", "plan.md")).href,
			]) {
				const result = await fireToolHook(host, {
					toolCallId: `call:plan:allowed:${Math.random()}`,
					toolName: "write",
					input: { path: pathInput, content: "plan\n" },
				});
				assert.equal(result, undefined, `exact artifact alias ${pathInput} is writable`);
			}

			for (const event of [
				{ toolName: "write", input: { path: "specs/other.md", content: "unnamed" } },
				{ toolName: "edit", input: { path: "src/app.ts", oldText: "a", newText: "b" } },
				{ toolName: "write", input: { path: ".pi/config.json", content: "{}" } },
				{ toolName: "write", input: { path: ".pi/permissions.json", content: "{}" } },
				{ toolName: "write", input: { path: "specs/../outside.md", content: "escape" } },
				{ toolName: "write", input: { path: "@../outside.md", content: "alias escape" } },
				{ toolName: "write", input: { path: "specs/escape.md", content: "symlink escape" } },
				{ toolName: "write", input: { path: "alias/specs/../outside.md", content: "alias traversal" } },
				{ toolName: "write", input: { path: pathToFileURL(outside).href, content: "file URL escape" } },
				{ toolName: "bash", input: { command: "printf x > specs/plan.md" } },
				{ toolName: "jira_add_comment", input: { issueKey: "FIX-1", body: "fixture" } },
				{ toolName: "mcp__fixture__mutate", input: { payload: "fixture" } },
			] as const) {
				const result = await fireToolHook(host, {
					toolCallId: `call:plan:denied:${Math.random()}`,
					parentToolCallId: "call:plan:codemode",
					...event,
				});
				assert.ok(blocked(result), JSON.stringify(event));
				const policyFile = event.toolName === "write" && event.input.path === ".pi/permissions.json";
				if (policyFile) {
					assert.match(result.reason ?? "", /hard-denied|trusted-user/i, JSON.stringify(event));
				} else {
					assert.match(result.reason ?? "", /mode-denied/, JSON.stringify(event));
					assert.match(result.reason ?? "", /source=mode/, JSON.stringify(event));
					assert.match(result.reason ?? "", /artifact|specs|switch/i, JSON.stringify(event));
				}
			}

			const registry = readOnlyFixtureRegistry();
			const repo = resolveRepoPolicyContext(cwd);
			const policy = createPolicySession({
				registry,
				actor: "parent",
				mode: "plan",
				modeSource: "explicit",
				planArtifactRoot: "specs",
			} as never);
			policy.reconstruct({
				cwd,
				sessionManager: {
					getSessionId: () => "session:uce07-direct",
					getSessionFile: () => path.join(agentDir, "direct.jsonl"),
					getBranch: () => [],
				},
			} as never);
			const directCtx = { hasUI: false, ui: {} } as never;
			const directDenied = await policy.evaluateToolCall(
				{ toolName: "write", toolCallId: "call:direct:deny", input: { path: "src/app.ts", content: "x" } },
				directCtx,
			);
			assert.ok(directDenied && blocked(directDenied));
			const directAliasDenied = await policy.evaluateToolCall(
				{ toolName: "write", toolCallId: "call:direct:deny-alias", input: { path: "@specs/../outside.md", content: "x" } },
				directCtx,
			);
			assert.ok(directAliasDenied && blocked(directAliasDenied));

			const workerLaunch: WorkerLaunchRecord = {
				parentSessionId: "session:uce07-parent",
				workerId: "worker:uce07-plan",
				runId: "run:uce07-plan",
				taskId: "task:uce07-plan",
				repoId: repo.id,
				repoPolicyFile: repo.filePath,
				role: "coder",
				mode: "plan",
				tools: ["read", "write", "edit", "bash"],
				integrations: ["local"],
				capabilityCeiling: [],
				policyVersion: 1,
			};
			const worker = await createWorkerHost(cwd, workerLaunch, { agentDir });
			const workerWrite = await fireToolHook(worker, {
				toolCallId: "call:worker:plan-write",
				toolName: "write",
				input: { path: "specs/plan.md", content: "worker writes do not qualify" },
			});
			assert.ok(blocked(workerWrite));
			assert.match(workerWrite.reason ?? "", /mode-denied/);
			assert.match(workerWrite.reason ?? "", /source=mode/);
		});
	} finally {
		await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
});

test("UCE-07 direct plan artifact seam keeps side-effect spies at zero for denied paths and aliases", async () => {
	const root = await mkdtemp(path.join(tmpdir(), "uce07-plan-direct-"));
	const cwd = path.join(root, "repo");
	try {
		await mkdir(path.join(cwd, "specs"), { recursive: true });
		await mkdir(path.join(cwd, "src"), { recursive: true });
		const outside = path.join(cwd, "outside.md");
		await writeFile(outside, "outside\n", "utf8");
		await symlink(outside, path.join(cwd, "specs", "escape.md"));
		const registry = createCapabilityRegistry();
		registry.registerRepo({ id: "repo:uce07", activation: "Select repo:uce07 in /permissions." });
		registry.registerClassification({
			operation: "tool:write",
			class: "ordinary",
			capabilities: [],
			source: "uce07-direct",
			toolId: "write",
			integrationId: "local",
			readOnlyDeclarationTrusted: false,
			equivalenceKey: "tool:write:local:v1",
		});
		const engine = createAuthorizationEngine(registry, {
			getExecutionModePolicy: () => ({
				cwd,
				planArtifactRoot: "specs",
				requestedPlanArtifacts: ["specs/plan.md"],
			}),
		} as never);
		let sideEffects = 0;
		const allowed = await engine.dispatch({
			context: context({
				mode: "plan",
				modeSource: "explicit",
				toolId: "write",
				integrationId: "local",
			}),
			operation: "tool:write",
			input: { path: "@specs/plan.md", content: "x" },
			execute: () => {
				sideEffects += 1;
			},
		});
		assert.equal(allowed.executed, true);
		assert.equal(sideEffects, 1);
		for (const candidate of [
			"specs/other.md",
			"src/app.ts",
			"specs/../outside.md",
			"specs/escape.md",
			"@../outside.md",
			pathToFileURL(outside).href,
		]) {
			const before = sideEffects;
			const result = await engine.dispatch({
				context: context({
					mode: "plan",
					modeSource: "explicit",
					toolId: "write",
					integrationId: "local",
				}),
				operation: "tool:write",
				input: { path: candidate, content: "x" },
				execute: () => {
					sideEffects += 1;
				},
			});
			assert.equal(result.executed, false, candidate);
			assert.equal(sideEffects, before, candidate);
			assert.equal(result.decision.rejection?.source, "mode", candidate);
			assert.equal(result.decision.rejection?.code, "mode-denied", candidate);
			assert.match(result.decision.rejection?.remedy ?? "", /artifact|specs|plan/i, candidate);
		}
	} finally {
		await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
});

test("UCE-07 selected mode reaches new worker briefs and live mode changes apply to existing workers without changing delegation or grants", async () => {
	const root = await mkdtemp(path.join(tmpdir(), "uce07-worker-mode-"));
	const cwd = path.join(root, "repo");
	const agentDir = path.join(root, "agent");
	try {
		await mkdir(cwd, { recursive: true });
		await mkdir(agentDir, { recursive: true });
		await withEnv({ PI_CODING_AGENT_DIR: agentDir }, async () => {
			for (const mode of ["auto", "plan", "implement", "review"] as const) {
				const modeAgentDir = path.join(agentDir, `brief-${mode}`);
				await mkdir(modeAgentDir, { recursive: true });
				await withEnv({ PI_CODING_AGENT_DIR: modeAgentDir }, async () => {
					const { host, spawned } = await createOrchestratorHost(cwd, modeAgentDir, {
						planArtifactRoot: "specs",
						withSubagent: true,
					});
					await host.fire("input", {
						text: mode === "plan" ? "/mode plan specs/plan.md" : `/mode ${mode}`,
						source: "interactive",
					});
					const started = await host.callTool("subagent", {
						task: `Bounded ${mode} worker mode fixture`,
						role: "coder",
					});
					const run = started.details as { id: string; workerBrief?: { mode?: string } };
					assert.equal(run.workerBrief?.mode, mode, `new worker brief carries selected ${mode} mode`);
					await waitFor(() => spawned.length === 1);
					const launch = JSON.parse(String(spawned[0]!.options.env[WORKER_LAUNCH_ENV])) as WorkerLaunchRecord;
					assert.equal(launch.mode, mode, `new worker launch record carries selected ${mode} mode`);
					spawned[0]!.child.emitRecord({ type: "agent_settled", aborted: false });
					await host.fire("session_shutdown", {});
				});
			}

			const liveAgentDir = path.join(agentDir, "live");
			await mkdir(liveAgentDir, { recursive: true });
			await withEnv({ PI_CODING_AGENT_DIR: liveAgentDir }, async () => {
				const { host: parent, spawned } = await createOrchestratorHost(cwd, liveAgentDir, {
					planArtifactRoot: "specs",
					withSubagent: true,
				});
				await parent.fire("input", { text: "/mode implement", source: "interactive" });
				const started = await parent.callTool("subagent", {
					task: "Bounded live worker mode fixture",
					role: "coder",
				});
				const run = started.details as { id: string };
				await waitFor(() => spawned.length === 1 && spawned[0]!.child.commands.length >= 2);
				const child = spawned[0]!.child;
				const launch = JSON.parse(String(spawned[0]!.options.env[WORKER_LAUNCH_ENV])) as WorkerLaunchRecord;
				assert.equal(launch.runId, run.id);
				assert.equal(launch.mode, "implement");
				const worker = await createWorkerHost(cwd, launch, { child, agentDir: liveAgentDir });

				const first = await fireToolHook(worker, {
					toolCallId: "call:live:edit-1",
					toolName: "edit",
					input: { path: "src/live.ts", oldText: "a", newText: "b" },
				});
				assert.equal(first, undefined, "explicit implement allows ordinary edit in the existing worker");

				await parent.fire("input", { text: "/mode review", source: "interactive" });
				const second = await fireToolHook(worker, {
					toolCallId: "call:live:edit-2",
					toolName: "edit",
					input: { path: "src/live.ts", oldText: "a", newText: "b" },
				});
				assert.ok(blocked(second), "live review mode reaches the existing worker on its next tool call");
				assert.match(second.reason ?? "", /mode-denied/);
				assert.match(second.reason ?? "", /source=mode/);
				const rejection = rejectionEntries(worker).findLast((record) => record.action === "visible");
				assert.equal(rejection?.mode, "review");
				assert.equal(rejection?.source, "mode");
				assert.equal(modeEntries(parent).at(-1)?.mode, "review");
				child.emitRecord({ type: "agent_settled", aborted: false });
				await parent.fire("session_shutdown", {});
			});
		});
	} finally {
		await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
});
