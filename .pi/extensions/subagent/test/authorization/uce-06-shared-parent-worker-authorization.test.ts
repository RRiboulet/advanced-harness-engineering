import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { test } from "node:test";

import orchestratorExtension from "../../../orchestrator/index.ts";
import {
	REJECTION_LOG_ENTRY_TYPE,
	WORKER_LAUNCH_ENV,
	createCapabilityRegistry,
	resolveRepoPolicyContext,
	sessionPolicyFile,
	type CapabilityRegistry,
	type WorkerLaunchRecord,
} from "../../../orchestrator/events.ts";
import { withHarness } from "../support/lifecycle-harness.ts";
import { createSubagentExtension } from "../../index.ts";
import { createFakeHost, type FakeHost } from "../fake-pi.ts";
import { createFakeRpcSpawner, type FakeRpcChild } from "../support/rpc-harness.ts";
import { waitFor, withEnv } from "../helpers.ts";

const PARENT_SESSION_ID = "session:uce06-parent";
const FIXTURE_OP = "fixture.write";
const FIXTURE_TOOL = "fixture_write";
const FIXTURE_MCP_TOOL = "mcp__fixture__mutate";
const MCP_INTEGRATION = "mcp:fixture";

function blocked(value: unknown): value is { block: true; reason?: string } {
	return value !== null && typeof value === "object" && (value as { block?: unknown }).block === true;
}

function fixtureRegistry(repoId: string): CapabilityRegistry {
	const registry = createCapabilityRegistry();
	registry.registerRepo({ id: repoId, activation: "Select the UCE-06 fixture repository." });
	registry.registerIntegration({
		id: "fixture",
		defaultClass: "unknown",
		tools: [FIXTURE_TOOL],
		activation: "Enable the disposable UCE-06 fixture integration.",
	});
	registry.registerIntegration({
		id: MCP_INTEGRATION,
		defaultClass: "unknown",
		tools: [FIXTURE_MCP_TOOL],
		activation: "Enable and approve the disposable UCE-06 MCP fixture.",
	});
	registry.registerTool({
		id: FIXTURE_TOOL,
		integrationId: "fixture",
		defaultClass: "sensitive",
		activation: "Approve the exact fixture write.",
	});
	registry.registerTool({
		id: FIXTURE_MCP_TOOL,
		integrationId: MCP_INTEGRATION,
		defaultClass: "unknown",
		activation: `Approve ${FIXTURE_MCP_TOOL}.`,
	});
	registry.registerCapability({
		id: "fixture:write",
		defaultClass: "sensitive",
		tools: [FIXTURE_TOOL],
		integrations: ["fixture"],
		activation: "Approve the exact fixture write capability.",
	});
	registry.registerClassification({
		operation: FIXTURE_OP,
		class: "sensitive",
		capabilities: ["fixture:write"],
		source: "uce-06-fixture",
		toolId: FIXTURE_TOOL,
		integrationId: "fixture",
		readOnlyDeclarationTrusted: false,
		equivalenceKey: "fixture.write:v1",
	});
	registry.registerClassification({
		operation: `tool:${FIXTURE_MCP_TOOL}`,
		class: "unknown",
		capabilities: [],
		source: "uce-06-mcp-fixture",
		toolId: FIXTURE_MCP_TOOL,
		integrationId: MCP_INTEGRATION,
		readOnlyDeclarationTrusted: false,
		equivalenceKey: "tool:mcp__fixture__mutate:v1",
	});
	return registry;
}

function rejectionLog(host: FakeHost): Record<string, unknown>[] {
	return host.appended
		.filter((entry) => entry.customType === REJECTION_LOG_ENTRY_TYPE)
		.map((entry) => entry.data as Record<string, unknown>);
}

function lastVisibleRejection(host: FakeHost): Record<string, unknown> {
	const record = rejectionLog(host).findLast((entry) => entry.action === "visible");
	assert.ok(record, "expected a visible structured rejection record");
	return record;
}

function decisionSummary(record: Record<string, unknown>) {
	return {
		code: record.code,
		source: record.source,
		decidedBy: record.decidedBy,
		retryable: record.retryable,
		equivalenceKey: record.equivalenceKey,
		remedy: record.remedy,
		operationClass: record.operationClass,
		policyVersion: record.policyVersion,
		catalogVersion: record.catalogVersion,
		matchedRuleIds: record.matchedRuleIds,
		repoId: record.repoId,
		role: record.role,
		mode: record.mode,
		toolId: record.toolId,
		integrationId: record.integrationId,
	};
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
		const id = `uce06-bridge-${++seq}`;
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
	options: {
		registry: CapabilityRegistry;
		activeTools?: string[];
		policyRole?: string;
		policyMode?: "auto" | "plan" | "implement" | "review";
		policyModeSource?: "explicit" | "inferred" | "none";
		answers?: (title: string, options: string[]) => Promise<string | undefined> | string | undefined;
	} = { registry: fixtureRegistry(resolveRepoPolicyContext(cwd).id) },
): Promise<{ host: FakeHost; spawned: ReturnType<typeof createFakeRpcSpawner>["spawned"] }> {
	const { spawnRpc, spawned } = createFakeRpcSpawner();
	const host = createFakeHost({
		sessionId: PARENT_SESSION_ID,
		sessionFile: path.join(agentDir, "parent.jsonl"),
		cwd,
		hasUI: true,
		trusted: true,
		model: { provider: "example", id: "parent/model" },
	});
	const activeTools = options.activeTools ?? ["read", "bash", FIXTURE_TOOL, FIXTURE_MCP_TOOL, "subagent"];
	Object.assign(host.pi, {
		getFlag: () => undefined,
		getActiveTools: () => activeTools,
		getThinkingLevel: () => "medium",
		registerMessageRenderer: () => undefined,
		registerEntryRenderer: () => undefined,
	});
	host.ctx.ui.select = async (title: string, opts: string[]) =>
		options.answers ? await options.answers(title, opts) : "Deny";
	orchestratorExtension(host.pi, {
		role: "parent",
		capabilityRegistry: options.registry,
		policyRole: options.policyRole,
		policyMode: options.policyMode,
		policyModeSource: options.policyModeSource,
	} as never);
	createSubagentExtension({ spawnRpc, capabilityRegistry: options.registry } as never)(host.pi);
	await host.fire("session_start", {});
	await host.fire("before_agent_start", { prompt: "UCE-06 shared parent/worker authorization fixture" });
	return { host, spawned };
}

function launchRecord(cwd: string, overrides: Partial<WorkerLaunchRecord> = {}): WorkerLaunchRecord {
	const repo = resolveRepoPolicyContext(cwd);
	return {
		parentSessionId: PARENT_SESSION_ID,
		workerId: "worker:uce06",
		runId: "run:uce06",
		taskId: "task:uce06",
		repoId: repo.id,
		repoPolicyFile: repo.filePath,
		role: "coder",
		mode: "implement",
		tools: ["read", "bash", FIXTURE_TOOL, FIXTURE_MCP_TOOL],
		integrations: ["local", "fixture", MCP_INTEGRATION],
		capabilityCeiling: ["fixture:write"],
		policyVersion: 1,
		...overrides,
	};
}

async function createWorkerHost(
	cwd: string,
	launch: WorkerLaunchRecord,
	registry: CapabilityRegistry,
	options: { child?: FakeRpcChild; select?: (title: string, options: string[]) => Promise<string | undefined> } = {},
): Promise<FakeHost> {
	const host = createFakeHost({
		sessionId: launch.runId,
		sessionFile: path.join(cwd, `worker-${launch.runId}.jsonl`),
		cwd,
		hasUI: true,
		trusted: true,
		mode: "rpc",
	});
	host.ctx.ui.select = options.select ?? (options.child ? bridgeChildSelect(options.child) : async () => undefined);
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
			createSubagentExtension({ capabilityRegistry: registry } as never)(host.pi);
			await host.fire("session_start", {});
		},
	);
	return host;
}

async function writeRepoDeny(cwd: string, repoId: string): Promise<void> {
	await mkdir(path.join(cwd, ".pi"), { recursive: true });
	await writeFile(
		path.join(cwd, ".pi", "permissions.json"),
		JSON.stringify({
			version: 1,
			rules: [
				{
					id: "rule:uce06-deny-mcp",
					effect: "deny",
					duration: "persistent",
					integrationId: MCP_INTEGRATION,
					repoId,
					createdBy: "user",
				},
				{
					id: "rule:uce06-deny-fixture-tool",
					effect: "deny",
					duration: "persistent",
					toolId: FIXTURE_TOOL,
					repoId,
					createdBy: "user",
				},
			],
		}),
		"utf8",
	);
}

test("UCE-06 parent, worker, nested codemode, MCP, and delegated calls share one central decision", async () => {
	const root = await mkdtemp(path.join(tmpdir(), "uce-06-parity-"));
	const cwd = path.join(root, "repo");
	const agentDir = path.join(root, "agent");
	try {
		await mkdir(cwd, { recursive: true });
		await mkdir(agentDir, { recursive: true });
		const repo = resolveRepoPolicyContext(cwd);
		await writeRepoDeny(cwd, repo.id);
		await withEnv({ PI_CODING_AGENT_DIR: agentDir }, async () => {
			const parentRegistry = fixtureRegistry(repo.id);
			const workerRegistry = fixtureRegistry(repo.id);
			const parent = await createParentHost(cwd, agentDir, {
				registry: parentRegistry,
				policyRole: "coder",
				policyMode: "implement",
				policyModeSource: "none",
			});
			const parentDirect = await fireToolHook(parent.host, {
				toolName: FIXTURE_MCP_TOOL,
				toolCallId: "call:parent-direct",
				input: { payload: "fixture" },
			});
			assert.ok(blocked(parentDirect));
			const parentDirectSummary = decisionSummary(lastVisibleRejection(parent.host));
			const parentNested = await fireToolHook(parent.host, {
				toolName: FIXTURE_MCP_TOOL,
				toolCallId: "call:parent-nested/1",
				parentToolCallId: "call:parent-codemode",
				input: { payload: "fixture" },
			});
			assert.ok(blocked(parentNested));
			const parentNestedSummary = decisionSummary(lastVisibleRejection(parent.host));
			assert.deepEqual(parentNestedSummary, parentDirectSummary, "nested parent codemode has the same central decision");
			assert.equal(parentDirectSummary.code, "permission-denied");
			assert.equal(parentDirectSummary.source, "permission");
			assert.deepEqual(parentDirectSummary.matchedRuleIds, ["rule:uce06-deny-mcp"]);

			const directLaunch = launchRecord(cwd);
			const worker = await createWorkerHost(cwd, directLaunch, workerRegistry);
			const workerDirect = await fireToolHook(worker, {
				toolName: FIXTURE_MCP_TOOL,
				toolCallId: "call:worker-direct",
				input: { payload: "fixture" },
			});
			assert.ok(blocked(workerDirect));
			const workerDirectSummary = decisionSummary(lastVisibleRejection(worker));
			const workerNested = await fireToolHook(worker, {
				toolName: FIXTURE_MCP_TOOL,
				toolCallId: "call:worker-nested/1",
				parentToolCallId: "call:worker-codemode",
				input: { payload: "fixture" },
			});
			assert.ok(blocked(workerNested));
			assert.deepEqual(decisionSummary(lastVisibleRejection(worker)), workerDirectSummary);
			assert.deepEqual(workerDirectSummary, parentDirectSummary, "worker direct/nested MCP uses the parent's central decision");

			// Non-MCP fixture operation also follows the same central decision on both runtimes.
			const parentTool = await fireToolHook(parent.host, {
				toolName: FIXTURE_TOOL,
				toolCallId: "call:parent-fixture-tool",
				input: { operation: FIXTURE_OP },
			});
			assert.ok(blocked(parentTool));
			const workerTool = await fireToolHook(worker, {
				toolName: FIXTURE_TOOL,
				toolCallId: "call:worker-fixture-tool",
				parentToolCallId: "call:worker-codemode",
				input: { operation: FIXTURE_OP },
			});
			assert.ok(blocked(workerTool));
			assert.deepEqual(
				decisionSummary(lastVisibleRejection(worker)),
				decisionSummary(lastVisibleRejection(parent.host)),
				"non-MCP fixture operation has the same decision across parent and worker",
			);

			// Nested delegation launches a worker whose operation reaches the same engine decision.
			const launched = await parent.host.callTool("subagent", {
				task: "execute the fixture operation",
				role: "coder",
				tools: [FIXTURE_TOOL, FIXTURE_MCP_TOOL, "read", "bash"],
			});
			const run = launched.details as { id: string; cwd: string };
			await waitFor(() => parent.spawned.length >= 1 && parent.spawned.at(-1)!.child.commands.length >= 2);
			const spawned = parent.spawned.at(-1)!;
			const nestedLaunch = JSON.parse(String(spawned.options.env[WORKER_LAUNCH_ENV])) as WorkerLaunchRecord;
			assert.equal(nestedLaunch.runId, run.id);
			assert.ok(nestedLaunch.integrations.includes(MCP_INTEGRATION), "delegation carries the fixture integration");
			assert.ok(nestedLaunch.integrations.includes("fixture"), "delegation carries the fixture tool integration");
			const launchedWorker = await createWorkerHost(cwd, nestedLaunch, fixtureRegistry(repo.id), {
				child: spawned.child,
			});
			const delegated = await fireToolHook(launchedWorker, {
				toolName: FIXTURE_MCP_TOOL,
				toolCallId: "call:nested-delegation",
				parentToolCallId: "call:nested-delegation-codemode",
				input: { payload: "fixture" },
			});
			assert.ok(blocked(delegated));
			assert.deepEqual(
				decisionSummary(lastVisibleRejection(launchedWorker)),
				parentDirectSummary,
				"nested delegation reaches the same central decision with matching versions and sources",
			);
			await parent.host.fire("session_shutdown", {});
			spawned.child.emitRecord({ type: "agent_settled", aborted: false });
		});
	} finally {
		await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
});

test("UCE-06 role, mode, and repo ceilings intersect identically in parent and worker direct/nested paths", async () => {
	const root = await mkdtemp(path.join(tmpdir(), "uce-06-ceilings-"));
	const cwd = path.join(root, "repo");
	const agentDir = path.join(root, "agent");
	try {
		await mkdir(path.join(cwd, ".pi"), { recursive: true });
		await mkdir(agentDir, { recursive: true });
		const repo = resolveRepoPolicyContext(cwd);
		await writeFile(
			path.join(cwd, ".pi", "permissions.json"),
			JSON.stringify({
				version: 1,
				rules: [
					{
						id: "rule:uce06-deny-push",
						effect: "deny",
						duration: "persistent",
						capabilityId: "git:push",
						repoId: repo.id,
						createdBy: "user",
					},
				],
			}),
			"utf8",
		);
		await withEnv({ PI_CODING_AGENT_DIR: agentDir }, async () => {
			const parent = await createParentHost(cwd, agentDir, {
				registry: fixtureRegistry(repo.id),
				activeTools: ["read", "bash"],
				policyRole: "explore",
				policyMode: "review",
				policyModeSource: "explicit",
			});
			const launch = launchRecord(cwd, {
				role: "explore",
				mode: "review",
				modeSource: "explicit",
				tools: ["read", "bash"],
				integrations: ["local", "git"],
				capabilityCeiling: ["git:push"],
			});
			const worker = await createWorkerHost(cwd, launch, fixtureRegistry(repo.id));
			const parentResult = await fireToolHook(parent.host, {
				toolName: "bash",
				toolCallId: "call:parent-review-push",
				input: { command: "git push origin main" },
			});
			assert.ok(blocked(parentResult));
			const parentSummary = decisionSummary(lastVisibleRejection(parent.host));
			const workerResult = await fireToolHook(worker, {
				toolName: "bash",
				toolCallId: "call:worker-review-push/1",
				parentToolCallId: "call:worker-codemode",
				input: { command: "git push origin main" },
			});
			assert.ok(blocked(workerResult));
			const workerSummary = decisionSummary(lastVisibleRejection(worker));
			assert.deepEqual(workerSummary.matchedRuleIds, parentSummary.matchedRuleIds);
			for (const id of [
				"rule:uce06-deny-push",
				"mode:review",
				"role:read-only:explore",
			]) {
				assert.ok(parentSummary.matchedRuleIds?.includes(id), `parent decision includes ${id}`);
			}
			assert.deepEqual(workerSummary, parentSummary);
		});
	} finally {
		await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
});

test("UCE-06 omitted worker capability and nested delegation widening deny centrally and ignore worker-controlled fields", async () => {
	const root = await mkdtemp(path.join(tmpdir(), "uce-06-widening-"));
	const cwd = path.join(root, "repo");
	const agentDir = path.join(root, "agent");
	try {
		await mkdir(cwd, { recursive: true });
		await mkdir(agentDir, { recursive: true });
		const repo = resolveRepoPolicyContext(cwd);
		const parentSessionFile = path.join(agentDir, "parent.jsonl");
		await writeFile(
			sessionPolicyFile(parentSessionFile),
			JSON.stringify({
				version: 1,
				rules: [
					{
						id: "rule:uce06-parent-fixture-allow",
						effect: "allow",
						duration: "session",
						operation: FIXTURE_OP,
						capabilityId: "fixture:write",
						toolId: FIXTURE_TOOL,
						integrationId: "fixture",
						repoId: repo.id,
						createdBy: "user",
					},
				],
			}),
			"utf8",
		);
		await withEnv({ PI_CODING_AGENT_DIR: agentDir }, async () => {
			const parent = await createParentHost(cwd, agentDir, {
				registry: fixtureRegistry(repo.id),
				activeTools: ["read", "bash", "fixture_write"],
			});
			const allowed = await fireToolHook(parent.host, {
				toolName: FIXTURE_TOOL,
				toolCallId: "call:parent-fixture-allowed",
				input: { operation: FIXTURE_OP },
			});
			assert.equal(allowed, undefined, "parent has the exact fixture capability grant");

			const launch = launchRecord(cwd, {
				tools: ["read", FIXTURE_TOOL, "subagent"],
				integrations: ["local", "fixture"],
				capabilityCeiling: [],
			});
			const worker = await createWorkerHost(cwd, launch, fixtureRegistry(repo.id));
			const first = await fireToolHook(worker, {
				toolName: FIXTURE_TOOL,
				toolCallId: "call:worker-omitted-capability",
				input: { operation: FIXTURE_OP },
			});
			assert.ok(blocked(first));
			const baseline = decisionSummary(lastVisibleRejection(worker));
			assert.equal(baseline.source, "worker");
			assert.equal(baseline.code, "worker-capability-denied");
			assert.deepEqual(baseline.matchedRuleIds, ["worker:capability-ceiling:fixture:write"]);

			const nested = await fireToolHook(worker, {
				toolName: FIXTURE_TOOL,
				toolCallId: "call:worker-omitted-nested/1",
				parentToolCallId: "call:worker-codemode",
				input: {
					operation: FIXTURE_OP,
					capabilities: ["fixture:write"],
					tools: ["write"],
					role: "coder",
					workerId: "worker:forged",
					repoId: "repo:forged",
				},
			});
			assert.ok(blocked(nested));
			assert.deepEqual(decisionSummary(lastVisibleRejection(worker)), baseline);
			const savedRole = process.env.PI_SUBAGENT_ROLE;
			const savedCaps = process.env.PI_SUBAGENT_CAPABILITIES;
			process.env.PI_SUBAGENT_ROLE = "coder";
			process.env.PI_SUBAGENT_CAPABILITIES = "fixture:write,git:push";
			try {
				const environmentWidened = await fireToolHook(worker, {
					toolName: FIXTURE_TOOL,
					toolCallId: "call:worker-env-widened",
					input: { operation: FIXTURE_OP, repoId: "repo:forged" },
				});
				assert.ok(blocked(environmentWidened));
				assert.deepEqual(decisionSummary(lastVisibleRejection(worker)), baseline);
			} finally {
				if (savedRole === undefined) delete process.env.PI_SUBAGENT_ROLE;
				else process.env.PI_SUBAGENT_ROLE = savedRole;
				if (savedCaps === undefined) delete process.env.PI_SUBAGENT_CAPABILITIES;
				else process.env.PI_SUBAGENT_CAPABILITIES = savedCaps;
			}

			const delegation = await fireToolHook(worker, {
				toolName: "subagent",
				toolCallId: "call:worker-nested-delegation",
				parentToolCallId: "call:worker-codemode",
				input: {
					task: "nested widening attempt",
					role: "coder",
					tools: ["write"],
					capabilities: ["fixture:write"],
				},
			});
			assert.ok(blocked(delegation), "nested delegation cannot request capabilities or tools outside the worker ceiling");
			const delegationRecord = lastVisibleRejection(worker);
			assert.equal(delegationRecord.source, "worker");
			assert.ok(
				(delegationRecord.matchedRuleIds as string[]).includes("worker:delegation:capability:fixture:write"),
			);
			assert.ok(
				(delegationRecord.matchedRuleIds as string[]).includes("worker:delegation:tool:write"),
			);
		});
	} finally {
		await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
});

test("UCE-06 read-only role profile caps worker launch loadout and brief tools", async () => {
	await withHarness({ activeTools: ["read", "write", "edit", "bash", "grep"] }, async (harness) => {
		const started = await harness.call("subagent", {
			task: "read-only worker",
			role: "explore",
			tools: ["read", "write", "edit", "bash", "grep"],
		});
		const run = started.details as {
			id: string;
			tools?: string[];
			workerBrief?: { grantedTools?: string[]; authorizationCeiling?: { tools?: string[] } };
		};
		assert.deepEqual(run.tools, ["read", "bash", "grep"]);
		assert.deepEqual(run.workerBrief?.grantedTools, ["read", "bash", "grep"]);
		const spawned = harness.spawnedRpc.at(-1)!;
		const launch = JSON.parse(String(spawned.options.env[WORKER_LAUNCH_ENV])) as WorkerLaunchRecord;
		assert.deepEqual(launch.tools, ["bash", "grep", "read"]);
		const args = spawned.options.args;
		const toolsIndex = args.indexOf("--tools");
		assert.equal(args[toolsIndex + 1], "read,bash,grep");
		await harness.completeRun(run as never);
	});
});

test("UCE-06 production worker unknown MCP approval uses the shared parent grant channel", async () => {
	const root = await mkdtemp(path.join(tmpdir(), "uce-06-mcp-approval-"));
	const cwd = path.join(root, "repo");
	const agentDir = path.join(root, "agent");
	try {
		await mkdir(cwd, { recursive: true });
		await mkdir(agentDir, { recursive: true });
		const repo = resolveRepoPolicyContext(cwd);
		await withEnv({ PI_CODING_AGENT_DIR: agentDir }, async () => {
			let prompts = 0;
			const parent = await createParentHost(cwd, agentDir, {
				registry: fixtureRegistry(repo.id),
				activeTools: ["read", "bash", FIXTURE_MCP_TOOL, "subagent"],
				answers: (title) => {
					if (title.includes("Approve explicit worker grant")) {
						prompts += 1;
						return "Allow for session";
					}
					return "Deny";
				},
			});
			const launched = await parent.host.callTool("subagent", {
				task: "approve the unknown fixture MCP operation",
				role: "coder",
				tools: [FIXTURE_MCP_TOOL, "read"],
			});
			const run = launched.details as { id: string; cwd: string };
			await waitFor(() => parent.spawned.length === 1 && parent.spawned.at(-1)!.child.commands.length >= 2);
			const spawned = parent.spawned.at(-1)!;
			const launch = JSON.parse(String(spawned.options.env[WORKER_LAUNCH_ENV])) as WorkerLaunchRecord;
			const worker = await createWorkerHost(cwd, launch, fixtureRegistry(repo.id), {
				child: spawned.child,
			});
			const first = await fireToolHook(worker, {
				toolName: FIXTURE_MCP_TOOL,
				toolCallId: "call:mcp-approved-first",
				input: { payload: "fixture" },
			});
			assert.equal(first, undefined, "explicit parent approval allows the exact unknown MCP operation");
			assert.equal(prompts, 1);
			const second = await fireToolHook(worker, {
				toolName: FIXTURE_MCP_TOOL,
				toolCallId: "call:mcp-approved-second/1",
				parentToolCallId: "call:mcp-approved-codemode",
				input: { payload: "fixture" },
			});
			assert.equal(second, undefined, "exact scoped session grant reuses through nested codemode");
			assert.equal(prompts, 1, "nested reuse does not prompt again");
			const response = JSON.parse(String(spawned.child.uiResponses.at(-1)!.value)) as {
				allowed?: boolean;
				duration?: string;
				grant?: { runId?: string; taskId?: string };
			};
			assert.equal(response.allowed, true);
			assert.equal(response.duration, "session");
			assert.equal(response.grant?.runId, run.id);
			await parent.host.fire("session_shutdown", {});
			spawned.child.emitRecord({ type: "agent_settled", aborted: false });
		});
	} finally {
		await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
});
