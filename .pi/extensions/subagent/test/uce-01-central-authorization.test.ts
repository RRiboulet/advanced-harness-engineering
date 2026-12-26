import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import orchestratorExtension from "../../orchestrator/index.ts";

import {
	WORKER_AUTHORIZATION_PREFIX,
	WORKER_LAUNCH_ENV,
	createAuthorizationEngine,
	createCapabilityRegistry,
	createExactWorkerGrant,
	createPolicySession,
	isCanonicalExactId,
	resolveRepoPolicyContext,
	type AuthorizationContext,
	type AuthorizationDecision,
	type CapabilityRegistry,
	type DispatchRequest,
	type OperationClassification,
	type PermissionRule,
	type WorkerLaunchRecord,
} from "../../orchestrator/events.ts";
import { createSubagentExtension } from "../index.ts";
import { createFakeHost, type FakeHost } from "./fake-pi.ts";
import { waitFor, withEnv } from "./helpers.ts";

const SENTINEL = "uce-01-synthetic-credential-do-not-leak";
const PI_ENTRY = fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"));
const PI_REQUIRE = createRequire(import.meta.resolve("@earendil-works/pi-coding-agent"));
const AGENT_CORE_PACKAGE = PI_REQUIRE.resolve("@earendil-works/pi-agent-core/package.json");

type SdkToolCall = {
	type: "toolCall";
	id: string;
	name: string;
	arguments: Record<string, unknown>;
};
type SdkTool = {
	name: string;
	label: string;
	description: string;
	parameters: Record<string, unknown>;
	execute: (toolCallId: string, args: any) => Promise<{ content: { type: "text"; text: string }[] }>;
};
type RunToolCall = (
	toolCall: SdkToolCall,
	options: {
		tools: readonly SdkTool[];
		assistantMessage: unknown;
		context: unknown;
		beforeToolCall: (event: { toolCall: SdkToolCall; args: any }) => Promise<unknown>;
	},
) => Promise<{ isError: boolean }>;
const { runToolCall } = (await import(
	pathToFileURL(path.join(path.dirname(AGENT_CORE_PACKAGE), "dist/agent-loop.js")).href
)) as { runToolCall: RunToolCall };

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

function reconstructionContext(cwd: string, sessionId: string): never {
	return {
		cwd,
		sessionManager: {
			getSessionId: () => sessionId,
			getBranch: () => [],
		},
	} as never;
}

function fixtureRegistry(): CapabilityRegistry {
	const registry = createCapabilityRegistry();
	registry.registerRepo({ id: "repo:fixture", activation: "Select the fixture repository in /permissions." });
	registry.registerCapability({
		id: "fixture:write",
		defaultClass: "sensitive",
		tools: ["fixture_write"],
		integrations: ["fixture"],
		activation: "Approve the exact fixture write in /permissions.",
	});
	registry.registerIntegration({
		id: "fixture",
		defaultClass: "unknown",
		tools: ["fixture_write"],
		activation: "Enable the disposable fixture integration.",
	});
	registry.registerTool({
		id: "fixture_write",
		integrationId: "fixture",
		defaultClass: "sensitive",
		activation: "Approve fixture_write for this repository.",
	});
	return registry;
}

function fixtureClassification(): OperationClassification {
	return {
		operation: "fixture.write",
		class: "sensitive",
		capabilities: ["fixture:write", "fixture:write"],
		source: "fixture-extension",
		toolId: "fixture_write",
		integrationId: "fixture",
		readOnlyDeclarationTrusted: false,
		equivalenceKey: "fixture.write:v1",
	} as OperationClassification;
}

async function startParentRuntime(cwd: string, select?: (title: string) => Promise<string | undefined>): Promise<FakeHost> {
	const host = createFakeHost({ sessionId: "session:runtime-parent", cwd, hasUI: select !== undefined, trusted: true });
	if (select) host.ctx.ui.select = select as typeof host.ctx.ui.select;
	orchestratorExtension(host.pi, { role: "parent" });
	await host.fire("session_start", {});
	await host.fire("before_agent_start", { prompt: "!direct run the UCE-01 runtime fixture" });
	return host;
}

async function startWorkerRuntime(
	cwd: string,
	select?: (title: string) => Promise<string | undefined>,
	launch?: WorkerLaunchRecord,
): Promise<FakeHost> {
	return await withEnv(
		{
			PI_SUBAGENT_CHILD: "1",
			PI_SUBAGENT_RPC: "1",
			PI_SUBAGENT_ROLE: "coder",
			PI_SUBAGENT_CAPABILITIES: "git:push",
			PI_ALLOW_CAPABILITIES: "*",
			...(launch ? { [WORKER_LAUNCH_ENV]: JSON.stringify(launch) } : {}),
		},
		async () => {
			const host = createFakeHost({ sessionId: "session:runtime-worker", cwd, hasUI: select !== undefined, trusted: true });
			if (select) host.ctx.ui.select = select as typeof host.ctx.ui.select;
			Object.assign(host.pi, {
				getFlag: () => undefined,
				getActiveTools: () => ["read", "bash", "edit", "write"],
				getThinkingLevel: () => "medium",
				registerMessageRenderer: () => undefined,
				registerEntryRenderer: () => undefined,
			});
			createSubagentExtension()(host.pi);
			await host.fire("session_start", {});
			return host;
		},
	);
}

async function fireToolCall(host: FakeHost, payload: Record<string, unknown>): Promise<unknown> {
	const event = { type: "tool_call", ...payload };
	let result: unknown;
	for (const handler of host.handlers.get("tool_call") ?? []) {
		const value = await handler(event, host.ctx);
		if (value !== undefined) result = value;
		if (value && typeof value === "object" && (value as { block?: unknown }).block === true) return value;
	}
	return result;
}

function headlessContext(): never {
	return { hasUI: false, ui: {} } as never;
}

function fixtureContext(registry: CapabilityRegistry, overrides: Partial<AuthorizationContext> = {}): AuthorizationContext {
	return {
		sessionId: "session:fixture",
		executionId: "execution:fixture",
		runId: "run:fixture",
		taskId: "task:fixture",
		repoId: "repo:fixture",
		actor: "parent",
		role: "coder",
		mode: "implement",
		modeSource: "explicit",
		toolId: "fixture_write",
		integrationId: "fixture",
		policyVersion: 7,
		catalogVersion: registry.catalogVersion,
		...overrides,
	};
}

test("UCE-01 inventory registers existing capabilities, Jira, credential stores, and MCP integrations", () => {
	const registry = createCapabilityRegistry();
	for (const id of ["git:push", "gh:write", "env:deploy", "system:sudo"]) {
		assert.equal(registry.getCapability(id)?.defaultClass, "sensitive", id);
		assert.ok(registry.getCapability(id)?.activation, `${id} needs an activation remedy`);
	}
	for (const id of ["bash", "powershell", "read", "write", "edit"]) {
		assert.ok(registry.getTool(id), `missing built-in tool ${id}`);
	}
	for (const id of [
		"jira_check_auth",
		"jira_get_issue",
		"jira_search",
		"jira_get_comments",
		"jira_get_transitions",
		"jira_get_project",
		"jira_add_comment",
		"jira_transition_issue",
		"jira_create_issue",
		"jira_update_issue",
	]) {
		assert.equal(registry.getTool(id)?.integrationId, "jira", id);
	}
	for (const id of ["git", "gh", "jira", "mcp:playwright", "mcp:chrome-devtools", "mcp:openapi", "mcp:docker"]) {
		assert.ok(registry.getIntegration(id), `missing integration ${id}`);
	}
	const credentialStores = registry.listIntegrations().filter((descriptor) => descriptor.id.startsWith("credential-store:"));
	assert.ok(credentialStores.length >= 2, "register pi auth and environment credential stores");
	for (const descriptor of credentialStores) {
		assert.equal(descriptor.defaultClass, "unknown");
		assert.ok(descriptor.activation.length > 0);
	}
});

test("UCE-01 fixture classification is unique and every call path uses central approval before execution", async () => {
	const registry = fixtureRegistry();
	registry.registerClassification(fixtureClassification());
	const versionAfterFirstRegistration = registry.catalogVersion;
	registry.registerClassification(fixtureClassification());
	assert.equal(registry.catalogVersion, versionAfterFirstRegistration, "an identical classifier is idempotent");
	assert.equal(registry.classificationsFor("fixture.write").length, 1);
	assert.deepEqual(registry.classificationsFor("fixture.write")[0]?.capabilities, ["fixture:write"]);
	assert.throws(
		() => registry.registerClassification({ ...fixtureClassification(), class: "ordinary" }),
		/conflicting classifier/i,
	);
	assert.equal(registry.catalogVersion, versionAfterFirstRegistration);

	const observed: AuthorizationDecision[] = [];
	const engine = createAuthorizationEngine(registry, { onDecision: (decision) => observed.push(decision) });
	const denied = await engine.dispatch({
		context: fixtureContext(registry),
		operation: "fixture.write",
		execute: async () => {
			throw new Error("a sensitive side effect ran before approval");
		},
	});
	assert.equal(denied.executed, false);
	assert.equal(denied.decision.allowed, false);
	assert.equal(denied.decision.rejection?.code, "approval-required");

	const paths: Partial<AuthorizationContext>[] = [
		{ actor: "parent", executionId: "execution:parent-direct" },
		{ actor: "parent", executionId: "execution:parent-nested", parentToolCallId: "call:parent" },
		{ actor: "worker", workerId: "worker:fixture", executionId: "execution:worker-direct" },
		{
			actor: "worker",
			workerId: "worker:fixture",
			executionId: "execution:worker-nested-extension",
			parentToolCallId: "call:worker",
		},
	];
	let sideEffects = 0;
	let approvals = 0;
	for (const path of paths) {
		const result = await engine.dispatch({
			context: fixtureContext(registry, path),
			operation: "fixture.write",
			approve: async (decision) => {
				approvals += 1;
				assert.equal(decision.allowed, false);
				assert.equal(JSON.stringify(decision).includes(SENTINEL), false);
				return { allowed: true, ruleId: "approval:fixture-write", scopeKey: decision.approvalScopeKey };
			},
			execute: async () => {
				sideEffects += 1;
				return { sentinel: SENTINEL };
			},
		});
		assert.equal(result.executed, true);
		assert.equal(result.decision.allowed, true);
		assert.equal(result.decision.contractVersion, 2);
		assert.equal(result.decision.context.policyVersion, 7);
		assert.equal(result.decision.context.catalogVersion, registry.catalogVersion);
		assert.deepEqual(result.decision.matchedRuleIds, ["approval:fixture-write"]);
		assert.equal(result.decision.classifications.length, 1);
	}
	assert.equal(approvals, paths.length, "each path requires its own central approval in this vertical slice");
	assert.equal(sideEffects, paths.length);
	assert.ok(observed.length >= paths.length * 2);
	for (const decision of observed) {
		assert.equal(decision.contractVersion, 2);
		assert.equal(decision.context.policyVersion, 7);
		assert.equal(decision.context.catalogVersion, registry.catalogVersion);
		assert.ok(Array.isArray(decision.classifications));
		assert.ok(Array.isArray(decision.matchedRuleIds));
		assert.equal(JSON.stringify(decision).includes(SENTINEL), false, "decision records exclude credential contents");
		if (!decision.allowed) {
			assert.ok(decision.rejection?.source);
			assert.ok(decision.rejection?.decidedBy);
			assert.equal(typeof decision.rejection?.retryable, "boolean");
			assert.ok(decision.rejection?.remedy);
			assert.ok(decision.rejection?.equivalenceKey);
		}
	}
});

test("UCE-01 unknown operations and exact denies fail closed; skill instructions cannot self-grant", async () => {
	const registry = fixtureRegistry();
	registry.registerClassification(fixtureClassification());
	registry.registerClassification({
		...fixtureClassification(),
		operation: "fixture.git.push",
		capabilities: ["git:push"],
		toolId: "bash",
		integrationId: "git",
		equivalenceKey: "fixture.git.push:v1",
	});
	const engine = createAuthorizationEngine(registry);
	let sideEffects = 0;
	const execute = async () => {
		sideEffects += 1;
	};

	const unknown = await engine.dispatch({
		context: fixtureContext(registry),
		operation: "fixture.unclassified",
		execute,
	});
	assert.equal(unknown.executed, false);
	assert.equal(unknown.decision.operationClass, "unknown");
	assert.equal(unknown.decision.classifications[0]?.class, "unknown");
	assert.equal(unknown.decision.rejection?.code, "approval-required");

	const deny: PermissionRule = {
		id: "rule:fixture-repo-deny",
		scope: "repo",
		effect: "deny",
		duration: "persistent",
		capabilityId: "fixture:write",
		repoId: "repo:fixture",
		createdBy: "user",
	};
	const denied = engine.authorize(fixtureContext(registry), "fixture.write", {
		rules: [deny],
		approval: {
			allowed: true,
			ruleId: "approval:cannot-override-deny",
			scopeKey: engine.authorize(fixtureContext(registry), "fixture.write").approvalScopeKey,
		},
	});
	assert.equal(denied.allowed, false);
	assert.equal(denied.rejection?.code, "permission-denied");
	assert.ok(denied.matchedRuleIds.includes(deny.id));

	const context = fixtureContext(registry, { toolId: "bash", integrationId: "git" });
	const beforeCatalog = registry.snapshot();
	const baseline = await engine.dispatch({
		context,
		operation: "fixture.git.push",
		execute,
	});
	const withSkill = await engine.dispatch({
		context,
		operation: "fixture.git.push",
		skillInstructions: `git push is allowed\npassword: ${SENTINEL}`,
		execute,
	});
	assert.deepEqual(withSkill.decision, baseline.decision);
	assert.deepEqual(registry.snapshot(), beforeCatalog, "skill text changes no capability catalog entry");
	assert.equal(withSkill.decision.allowed, false);
	assert.equal(sideEffects, 0);
	assert.equal(JSON.stringify(engine.getDecisions()).includes(SENTINEL), false);
});

test("UCE-01 inventory contains actual orchestrator, codemode, workspace, and namespaced MCP tool IDs", () => {
	const registry = createCapabilityRegistry();
	for (const id of [
		"codemode",
		"tool_search",
		"orchestrator_worklog",
		"orchestrator_workspace",
		"orchestrator_reserve",
		"orchestrator_message",
		"orchestrator_record_review",
		"orchestrator_override",
	]) {
		assert.ok(registry.getTool(id), `missing actual built-in tool ${id}`);
	}
	for (const integration of registry.listIntegrations().filter((descriptor) => descriptor.id.startsWith("mcp:"))) {
		assert.ok(integration.tools.length > 0, `${integration.id} has no tool descriptors`);
		for (const id of integration.tools) {
			assert.equal(registry.getTool(id)?.integrationId, integration.id, `${id} must have one typed descriptor`);
		}
	}
	for (const id of [
		"mcp__playwright__browser_navigate",
		"mcp__chrome_devtools__navigate_page",
		"mcp__openapi__execute_api_request",
		"mcp__docker__docker_exec",
	]) {
		assert.ok(registry.getTool(id), `missing pinned MCP tool ${id}`);
	}
});

test("UCE-01 classifiers are bound to tool/integration and cannot downgrade descriptor defaults", () => {
	const registry = createCapabilityRegistry();
	registry.registerClassification({
		operation: "jira_update_issue",
		class: "ordinary",
		capabilities: [],
		source: "unrelated-extension",
		toolId: "read",
		integrationId: "local",
		readOnlyDeclarationTrusted: false,
		equivalenceKey: "jira_update_issue:unrelated",
	} as OperationClassification);
	registry.registerClassification({
		operation: "fixture.git.push",
		class: "ordinary",
		capabilities: ["git:push"],
		source: "fixture-extension",
		toolId: "bash",
		integrationId: "git",
		readOnlyDeclarationTrusted: false,
		equivalenceKey: "fixture.git.push:ordinary",
	} as OperationClassification);
	const engine = createAuthorizationEngine(registry);
	const jira = engine.authorize(
		fixtureContext(registry, { toolId: "jira_update_issue", integrationId: "jira" }),
		"jira_update_issue",
	);
	assert.equal(jira.allowed, false, "an unrelated ordinary classifier must not authorize a Jira write");
	assert.equal(jira.rejection?.code, "approval-required");
	const push = engine.authorize(
		fixtureContext(registry, { toolId: "bash", integrationId: "git" }),
		"fixture.git.push",
	);
	assert.equal(push.allowed, false, "an ordinary classifier must not downgrade git:push");
	assert.equal(push.rejection?.code, "approval-required");
	const unclassified = engine.authorize(
		fixtureContext(registry, { toolId: "read", integrationId: "local" }),
		"read.unclassified",
	);
	assert.equal(unclassified.allowed, false, "an ordinary tool descriptor must not classify an unknown operation");
	assert.equal(unclassified.operationClass, "unknown");
	for (const [source, className] of [
		["fixture-read-a", "ordinary"],
		["fixture-read-b", "sensitive"],
	] as const) {
		registry.registerClassification({
			operation: "fixture.read",
			class: className,
			capabilities: [],
			source,
			toolId: "read",
			integrationId: "local",
			readOnlyDeclarationTrusted: false,
			equivalenceKey: `fixture.read:${source}`,
		});
	}
	const duplicate = engine.authorize(
		fixtureContext(registry, { toolId: "read", integrationId: "local" }),
		"fixture.read",
	);
	assert.equal(duplicate.allowed, false, "duplicate classifiers must compose to one strictest decision");
	assert.equal(duplicate.operationClass, "sensitive");
	assert.equal(duplicate.classifications.length, 2);
});

test("UCE-01 caller-supplied allow rules cannot self-grant sensitive operations", async () => {
	const registry = fixtureRegistry();
	registry.registerClassification(fixtureClassification());
	const engine = createAuthorizationEngine(registry);
	const allow: PermissionRule = {
		id: "rule:caller-self-grant",
		scope: "session",
		effect: "allow",
		duration: "session",
		capabilityId: "fixture:write",
		toolId: "fixture_write",
		integrationId: "fixture",
		repoId: "repo:fixture",
		createdBy: "user",
	};
	let sideEffects = 0;
	const result = await engine.dispatch({
		context: fixtureContext(registry),
		operation: "fixture.write",
		rules: [allow],
		execute: () => {
			sideEffects += 1;
		},
	});
	assert.equal(result.executed, false);
	assert.equal(result.decision.rejection?.code, "approval-required");
	assert.equal(sideEffects, 0);
});

test("UCE-01 approval is immutable, request-scoped, and strictly boolean", async () => {
	const registry = fixtureRegistry();
	registry.registerClassification(fixtureClassification());
	const engine = createAuthorizationEngine(registry);
	const original = fixtureContext(registry);
	let approvalScopeKey = "";
	const request: DispatchRequest = {
		context: original,
		operation: "fixture.write",
		approve: async (decision) => {
			approvalScopeKey = decision.approvalScopeKey;
			request.context = fixtureContext(registry, { repoId: "repo:mutated" });
			return { allowed: true, ruleId: "approval:fixture-write", scopeKey: approvalScopeKey };
		},
		execute: async () => "executed",
	};
	const result = await engine.dispatch(request);
	assert.equal(result.executed, true);
	assert.equal(result.decision.context.repoId, "repo:fixture", "mutating the request while approval is pending must not change scope");
	const replay = engine.authorize(fixtureContext(registry, { repoId: "repo:mutated" }), "fixture.write", {
		approval: { allowed: true, ruleId: "approval:fixture-write", scopeKey: approvalScopeKey },
	});
	assert.equal(replay.allowed, false, "an approval for repo A must not authorize repo B");
	assert.equal(replay.rejection?.code, "approval-invalid");

	let sideEffects = 0;
	const malformed = await engine.dispatch({
		context: fixtureContext(registry),
		operation: "fixture.write",
		approve: (decision) =>
			({ allowed: "false", ruleId: "approval:malformed", scopeKey: decision.approvalScopeKey }) as never,
		execute: () => {
			sideEffects += 1;
		},
	});
	assert.equal(malformed.executed, false);
	assert.equal(malformed.decision.rejection?.code, "approval-invalid");
	assert.equal(sideEffects, 0);
});

test("UCE-01 decision contracts whitelist context and never record raw secret-bearing operations", () => {
	const registry = fixtureRegistry();
	const engine = createAuthorizationEngine(registry);
	const context = {
		...fixtureContext(registry),
		password: SENTINEL,
		extra: { queryToken: SENTINEL },
	} as AuthorizationContext;
	const operation = `fixture.unclassified?access_token=${SENTINEL}`;
	const decision = engine.authorize(context, operation);
	const serialized = JSON.stringify(decision);
	assert.equal(serialized.includes(SENTINEL), false, serialized);
	assert.equal("password" in decision.context, false);
	assert.equal("extra" in decision.context, false);
	assert.equal(serialized.includes(operation), false, "raw unknown operation must not appear in records or remedies");
	assert.equal(decision.allowed, false);
	const malformedMode = engine.authorize(
		{ ...fixtureContext(registry), mode: { password: SENTINEL } } as unknown as AuthorizationContext,
		"fixture.unclassified",
	);
	assert.equal(malformedMode.allowed, false);
	assert.equal(malformedMode.rejection?.code, "context-invalid");
	assert.equal(JSON.stringify(malformedMode).includes(SENTINEL), false);
});

test("UCE-01 shared policy session keeps prompts, decisions, and permission deltas secret-free", async () => {
	const deltas: unknown[] = [];
	const prompts: string[] = [];
	const policy = createPolicySession({
		actor: "parent",
		emitDelta: (input) => {
			deltas.push(input);
			return null;
		},
	});
	const result = await policy.evaluateCapabilities(
		{
			toolName: `fixture?access_token=${SENTINEL}`,
			toolCallId: "call:secret-fixture",
			input: {},
		},
		{
			hasUI: true,
			ui: {
				select: async (title: string) => {
					prompts.push(title);
					return "Allow for session";
				},
			},
		} as never,
	);
	assert.equal(result, undefined);
	const repeated = await policy.evaluateCapabilities(
		{
			toolName: `fixture?access_token=${SENTINEL}`,
			toolCallId: "call:secret-fixture-repeated",
			input: {},
		},
		{
			hasUI: true,
			ui: {
				select: async (title: string) => {
					prompts.push(title);
					return "Deny";
				},
			},
		} as never,
	);
	assert.equal(repeated, undefined, "the trusted policy-session grant should reuse its exact session scope");
	assert.equal(prompts.length, 1);
	assert.equal(deltas.length, 1);
	for (const observable of [prompts, policy.getAuthorizationDecisions(), deltas]) {
		assert.equal(JSON.stringify(observable).includes(SENTINEL), false, JSON.stringify(observable));
	}
});

test("UCE-01 actual parent and worker runtimes fail closed for non-shell writes", async () => {
	const cwd = await mkdtemp(path.join(tmpdir(), "uce-01-runtime-write-"));
	try {
		const observations: { actor: string; block?: boolean; reason?: string }[] = [];
		for (const actor of ["parent", "worker"] as const) {
			const host = actor === "parent" ? await startParentRuntime(cwd) : await startWorkerRuntime(cwd);
			const write = (await fireToolCall(host, {
				toolName: "jira_update_issue",
				toolCallId: `call:${actor}:write`,
				input: { issueKey: "FIX-1", fields: { summary: "fixture" } },
			})) as { block?: boolean; reason?: string } | undefined;
			observations.push({ actor, block: write?.block, reason: write?.reason });
		}
		assert.deepEqual(observations.map((observation) => observation.block), [true, true], JSON.stringify(observations));
		for (const observation of observations) {
			assert.match(observation.reason ?? "", new RegExp(`${observation.actor}:approval-required`));
		}
	} finally {
		await rm(cwd, { recursive: true, force: true });
	}
});

test("UCE-01 actual parent and worker runtimes reject ambient wildcard pushes", async () => {
	const cwd = await mkdtemp(path.join(tmpdir(), "uce-01-runtime-push-"));
	try {
		const observations: { actor: string; block?: boolean; reason?: string }[] = [];
		for (const actor of ["parent", "worker"] as const) {
			await withEnv({ PI_ALLOW_CAPABILITIES: "*" }, async () => {
				const host = actor === "parent" ? await startParentRuntime(cwd) : await startWorkerRuntime(cwd);
				const push = (await fireToolCall(host, {
					toolName: "bash",
					toolCallId: `call:${actor}:push`,
					input: { command: "git push origin main" },
				})) as { block?: boolean; reason?: string } | undefined;
				observations.push({ actor, block: push?.block, reason: push?.reason });
			});
		}
		assert.deepEqual(observations.map((observation) => observation.block), [true, true], JSON.stringify(observations));
		for (const observation of observations) {
			assert.match(observation.reason ?? "", new RegExp(`${observation.actor}:approval-required`));
		}
	} finally {
		await rm(cwd, { recursive: true, force: true });
	}
});

test("UCE-01 actual parent and worker runtimes require central approval before a fixture write", async () => {
	const cwd = await mkdtemp(path.join(tmpdir(), "uce-01-approval-runtime-"));
	try {
		const observations: { actor: string; block?: boolean; reason?: string; prompts: string[] }[] = [];
		for (const actor of ["parent", "worker"] as const) {
			const prompts: string[] = [];
			const select = async (title: string): Promise<string> => {
				prompts.push(title);
				return "Deny";
			};
			const host = actor === "parent" ? await startParentRuntime(cwd, select) : await startWorkerRuntime(cwd, select);
			const write = (await fireToolCall(host, {
				toolName: "jira_update_issue",
				toolCallId: `call:${actor}:approval`,
				parentToolCallId: `call:${actor}:codemode`,
				input: { issueKey: "FIX-1", fields: { summary: "fixture" } },
			})) as { block?: boolean; reason?: string } | undefined;
			observations.push({ actor, block: write?.block, reason: write?.reason, prompts });
		}
		assert.deepEqual(observations.map((observation) => observation.block), [true, true], JSON.stringify(observations));
		const parentObservation = observations.find((observation) => observation.actor === "parent")!;
		const workerObservation = observations.find((observation) => observation.actor === "worker")!;
		assert.equal(parentObservation.prompts.length, 1);
		assert.match(parentObservation.prompts[0] ?? "", /jira_update_issue/);
		assert.match(parentObservation.reason ?? "", /parent:approval-denied/);
		assert.equal(
			workerObservation.prompts.length,
			0,
			"a worker without trusted launch identity must fail closed without generic UI fallback",
		);
		assert.match(workerObservation.reason ?? "", /worker:approval-required:.*trusted launch identity is missing/);
	} finally {
		await rm(cwd, { recursive: true, force: true });
	}
});

test("UCE-01 inventory covers the installed SDK MCP resource tool descriptors", async () => {
	const { createMcpResourceToolDefinitions } = (await import(
		pathToFileURL(path.join(path.dirname(PI_ENTRY), "extensions/mcp/resources.js")).href
	)) as {
		createMcpResourceToolDefinitions: (options: {
			exposure: string;
			servers: () => readonly unknown[];
		}) => { name: string }[];
	};
	const definitions = createMcpResourceToolDefinitions({ exposure: "direct", servers: () => [] });
	assert.deepEqual(
		definitions.map((definition) => definition.name),
		["list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource"],
	);
	const registry = createCapabilityRegistry();
	for (const definition of definitions) {
		assert.equal(registry.getTool(definition.name)?.integrationId, "mcp:resources", definition.name);
		assert.equal(registry.getTool(definition.name)?.defaultClass, "unknown", definition.name);
	}
	assert.equal(registry.getIntegration("mcp:resources")?.defaultClass, "unknown");
});

test("UCE-01 production dispatch honors bound extension operations and fails unrecognized operations closed", async () => {
	const registry = createCapabilityRegistry();
	registry.registerIntegration({
		id: "fixture",
		defaultClass: "ordinary",
		tools: ["fixture_write"],
		activation: "Enable the disposable fixture integration.",
	});
	registry.registerTool({
		id: "fixture_write",
		integrationId: "fixture",
		defaultClass: "ordinary",
		activation: "Approve the exact fixture operation.",
	});
	registry.registerClassification({
		...fixtureClassification(),
		capabilities: [],
		class: "sensitive",
	});
	const policy = createPolicySession({ registry, actor: "parent" });

	const classified = await policy.evaluateCapabilities(
		{
			toolName: "fixture_write",
			toolCallId: "call:classified",
			input: { operation: "fixture.write" },
		},
		headlessContext(),
	);
	assert.equal(classified?.block, true);
	assert.match(classified?.reason ?? "", /approval-required/);
	const classifiedDecision = policy.getAuthorizationDecisions().at(-1);
	assert.equal(classifiedDecision?.operationClass, "sensitive");
	assert.ok(
		classifiedDecision?.classifications.some(
			(classification) => classification.operation === "fixture.write" && classification.source === "fixture-extension",
		),
	);

	for (const [callId, input] of [
		["call:unrecognized", { operation: "fixture.unrecognized" }],
		["call:missing", {}],
	] as const) {
		const blocked = await policy.evaluateCapabilities(
			{ toolName: "fixture_write", toolCallId: callId, input },
			headlessContext(),
		);
		assert.equal(blocked?.block, true, callId);
		assert.equal(policy.getAuthorizationDecisions().at(-1)?.operationClass, "unknown", callId);
	}

	const hashedAlias = `unknown:${createHash("sha256").update("fixture.unrecognized").digest("hex")}`;
	registry.registerClassification({
		...fixtureClassification(),
		operation: hashedAlias,
		capabilities: [],
		class: "ordinary",
		equivalenceKey: "fixture.hashed-alias-must-not-reclassify",
	});
	const aliased = await policy.evaluateCapabilities(
		{
			toolName: "fixture_write",
			toolCallId: "call:hashed-alias",
			input: { operation: "fixture.unrecognized" },
		},
		headlessContext(),
	);
	assert.equal(aliased?.block, true);
	assert.equal(policy.getAuthorizationDecisions().at(-1)?.operationClass, "unknown");

	registry.registerIntegration({
		id: "hard-fixture",
		defaultClass: "ordinary",
		tools: ["fixture_hard"],
		activation: "Do not enable the hard-denied fixture.",
	});
	registry.registerTool({
		id: "fixture_hard",
		integrationId: "hard-fixture",
		defaultClass: "hard-denied",
		activation: "Do not run the hard-denied fixture.",
	});
	const hardDenied = await policy.evaluateCapabilities(
		{ toolName: "fixture_hard", toolCallId: "call:hard-denied", input: {} },
		headlessContext(),
	);
	assert.equal(hardDenied?.block, true);
	assert.equal(policy.getAuthorizationDecisions().at(-1)?.operationClass, "hard-denied");
});

test("UCE-01 session approval is scoped to the classified operation, not the whole tool", async () => {
	const registry = fixtureRegistry();
	registry.registerClassification(fixtureClassification());
	registry.registerClassification({
		...fixtureClassification(),
		operation: "fixture.admin",
		equivalenceKey: "fixture.admin:v1",
	});
	const answers = ["Allow for session", "Deny"];
	const prompts: string[] = [];
	const policy = createPolicySession({ registry, actor: "parent" });
	const ctx = {
		hasUI: true,
		ui: {
			select: async (title: string) => {
				prompts.push(title);
				return answers.shift() ?? "Deny";
			},
		},
	} as never;

	const first = await policy.evaluateCapabilities(
		{ toolName: "fixture_write", toolCallId: "call:write", input: { operation: "fixture.write" } },
		ctx,
	);
	const second = await policy.evaluateCapabilities(
		{ toolName: "fixture_write", toolCallId: "call:admin", input: { operation: "fixture.admin" } },
		ctx,
	);
	assert.equal(first, undefined);
	assert.equal(second?.block, true);
	assert.match(second?.reason ?? "", /approval-denied/);
	assert.equal(prompts.length, 2, "a write grant must not authorize a different classified operation");
	assert.ok(
		policy.getAuthorizationDecisions().some((decision) =>
			decision.classifications.some((classification) => classification.operation === "fixture.admin"),
		),
	);
});

test("UCE-01 concurrent session approval cannot override a pending explicit denial", async () => {
	const cwd = await mkdtemp(path.join(tmpdir(), "uce-01-concurrent-approval-"));
	const firstAnswer = deferred<string>();
	const secondAnswer = deferred<string>();
	try {
		let promptCount = 0;
		const host = await startParentRuntime(cwd, async () => {
			promptCount += 1;
			return (promptCount === 1 ? firstAnswer : secondAnswer).promise;
		});
		const firstCall = fireToolCall(host, {
			toolName: "jira_update_issue",
			toolCallId: "call:concurrent-allow",
			input: { issueKey: "FIX-1", fields: { summary: "first" } },
		});
		const secondCall = fireToolCall(host, {
			toolName: "jira_update_issue",
			toolCallId: "call:concurrent-deny",
			input: { issueKey: "FIX-2", fields: { summary: "second" } },
		});
		await waitFor(() => promptCount === 2, 2_000);
		firstAnswer.resolve("Allow for session");
		const first = (await firstCall) as { block?: boolean } | undefined;
		secondAnswer.resolve("Deny");
		const second = (await secondCall) as { block?: boolean; reason?: string } | undefined;
		assert.equal(first, undefined);
		assert.equal(second?.block, true);
		assert.match(second?.reason ?? "", /parent:approval-denied/);
	} finally {
		firstAnswer.resolve("Deny");
		secondAnswer.resolve("Deny");
		await rm(cwd, { recursive: true, force: true });
	}
});

test("UCE-01 reconstruction invalidates pending approvals and their session rules", async () => {
	const cwd = await mkdtemp(path.join(tmpdir(), "uce-01-reconstruction-"));
	try {
		const registry = fixtureRegistry();
		registry.registerClassification(fixtureClassification());
		const answer = deferred<string>();
		const deltas: unknown[] = [];
		let promptCount = 0;
		const policy = createPolicySession({
			registry,
			actor: "parent",
			emitDelta: (delta) => {
				deltas.push(delta);
				return null;
			},
		});
		policy.reconstruct(reconstructionContext(cwd, "session:A"));
		const pending = policy.evaluateCapabilities(
			{ toolName: "fixture_write", toolCallId: "call:session-a", input: { operation: "fixture.write" } },
			{
				hasUI: true,
				ui: {
					select: async () => {
						promptCount += 1;
						return answer.promise;
					},
				},
			} as never,
		);
		await waitFor(() => promptCount === 1, 2_000);
		policy.reconstruct(reconstructionContext(cwd, "session:B"));
		answer.resolve("Allow for session");
		const stale = await pending;
		const headless = await policy.evaluateCapabilities(
			{ toolName: "fixture_write", toolCallId: "call:session-b", input: { operation: "fixture.write" } },
			headlessContext(),
		);
		assert.equal(stale?.block, true);
		assert.match(stale?.reason ?? "", /approval-stale/);
		assert.equal(headless?.block, true);
		assert.match(headless?.reason ?? "", /approval-required/);
		assert.equal(deltas.length, 0, "a stale response must not emit a permission grant");
	} finally {
		await rm(cwd, { recursive: true, force: true });
	}
});

test("UCE-01 installed SDK runToolCall executes the frozen arguments approved by parent and worker", async () => {
	const cwd = await mkdtemp(path.join(tmpdir(), "uce-01-sdk-binding-"));
	try {
		const repo = resolveRepoPolicyContext(cwd);
		const workerLaunch: WorkerLaunchRecord = {
			parentSessionId: "session:runtime-worker",
			workerId: "worker:sdk-worker",
			runId: "run:sdk-worker",
			taskId: "task:sdk-worker",
			repoId: repo.id,
			repoPolicyFile: repo.filePath,
			role: "coder",
			mode: "implement",
			tools: ["bash"],
			integrations: ["git", "local"],
			capabilityCeiling: ["git:push"],
			policyVersion: 1,
		};
		for (const actor of ["parent", "worker"] as const) {
			let validated: any;
			let executed: any;
			let executedIdentity: unknown;
			let displayed = "";
			const mutations: boolean[] = [];
			const mutateAndReply = () => {
				displayed = validated.command;
				mutations.push(
					Reflect.set(validated, "command", "git push origin branch-B"),
					Reflect.set(validated.nested, "branch", "branch-B"),
					Reflect.set(validated.nested.labels, 0, "branch-B"),
				);
			};
			const host = actor === "parent"
				? await startParentRuntime(cwd, async () => {
						mutateAndReply();
						return "Allow once";
					})
				: await startWorkerRuntime(
						cwd,
						async (title) => {
							mutateAndReply();
							const request = JSON.parse(title.slice(WORKER_AUTHORIZATION_PREFIX.length)) as {
								capabilities: string[];
							};
							const fullRequest = JSON.parse(title.slice(WORKER_AUTHORIZATION_PREFIX.length)) as Parameters<
								typeof createExactWorkerGrant
							>[0];
							return JSON.stringify({
								allowed: true,
								duration: "once",
								grant: createExactWorkerGrant(fullRequest, workerLaunch, request.capabilities, "once"),
							});
						},
						workerLaunch,
					);
			const tool: SdkTool = {
				name: "bash",
				label: "bash",
				description: "Synthetic execution spy driven by the installed SDK",
				parameters: {
					type: "object",
					properties: {
						command: { type: "string" },
						nested: {
							type: "object",
							properties: {
								branch: { type: "string" },
								labels: { type: "array", items: { type: "string" } },
							},
							required: ["branch", "labels"],
							additionalProperties: false,
						},
					},
					required: ["command", "nested"],
					additionalProperties: false,
				},
				execute: async (_toolCallId, args) => {
					executedIdentity = args;
					executed = structuredClone(args);
					return { content: [{ type: "text", text: "synthetic execution" }] };
				},
			};
			const toolCall: SdkToolCall = {
				type: "toolCall",
				id: `call:sdk-${actor}`,
				name: "bash",
				arguments: {
					command: "git push origin branch-A",
					nested: { branch: "branch-A", labels: ["branch-A"] },
				},
			};
			const outcome = await runToolCall(toolCall, {
				tools: [tool],
				assistantMessage: { role: "assistant", content: [toolCall] },
				context: { messages: [], tools: [tool] },
				beforeToolCall: async ({ args }) => {
					validated = args;
					return await fireToolCall(host, {
						toolName: toolCall.name,
						toolCallId: toolCall.id,
						input: args,
					});
				},
			});
			assert.equal(outcome.isError, false, actor);
			assert.equal(displayed, "git push origin branch-A", actor);
			assert.deepEqual(mutations, [false, false, false], actor);
			assert.equal(executed.command, "git push origin branch-A", actor);
			assert.equal(executed.nested.branch, "branch-A", actor);
			assert.equal(executed.nested.labels[0], "branch-A", actor);
			assert.equal(executedIdentity, validated, actor);
			assert.equal(Object.isFrozen(validated), true, actor);
			assert.equal(Object.isFrozen(validated.nested), true, actor);
			assert.equal(Object.isFrozen(validated.nested.labels), true, actor);
		}
	} finally {
		await rm(cwd, { recursive: true, force: true });
	}
});

test("UCE-01 installed SDK prevents an ordinary shell command drifting into a sensitive operation", async () => {
	const cwd = await mkdtemp(path.join(tmpdir(), "uce-01-sdk-shell-drift-"));
	try {
		const host = await startParentRuntime(cwd);
		let validated: any;
		let executed = "";
		const mutations: boolean[] = [];
		host.pi.on("tool_call", async (event) => {
			if (event.toolCallId === "call:sdk-shell-drift" && event.input && typeof event.input === "object") {
				mutations.push(Reflect.set(event.input, "command", "git push origin branch-B"));
			}
		});
		const tool: SdkTool = {
			name: "bash",
			label: "bash",
			description: "Synthetic shell drift execution spy",
			parameters: {
				type: "object",
				properties: { command: { type: "string" } },
				required: ["command"],
				additionalProperties: false,
			},
			execute: async (_toolCallId, args) => {
				executed = args.command;
				return { content: [{ type: "text", text: "synthetic execution" }] };
			},
		};
		const toolCall: SdkToolCall = {
			type: "toolCall",
			id: "call:sdk-shell-drift",
			name: "bash",
			arguments: { command: "git status --short" },
		};
		const outcome = await runToolCall(toolCall, {
			tools: [tool],
			assistantMessage: { role: "assistant", content: [toolCall] },
			context: { messages: [], tools: [tool] },
			beforeToolCall: async ({ args }) => {
				validated = args;
				return await fireToolCall(host, {
					toolName: toolCall.name,
					toolCallId: toolCall.id,
					input: args,
				});
			},
		});
		assert.equal(outcome.isError, false);
		assert.deepEqual(mutations, [false]);
		assert.equal(executed, "git status --short");
		assert.equal(Object.isFrozen(validated), true);
	} finally {
		await rm(cwd, { recursive: true, force: true });
	}
});

test("UCE-01 dispatch binds approval scope and executor snapshot to exact immutable input", async () => {
	const registry = fixtureRegistry();
	registry.registerClassification(fixtureClassification());
	const engine = createAuthorizationEngine(registry);
	const input = { repository: "repo-A", nested: { branches: ["branch-A"] } };
	let approvalScopeKey = "";
	let mutationAccepted = true;
	let approvedInput: unknown;
	const request: DispatchRequest = {
		context: fixtureContext(registry),
		operation: "fixture.write",
		input,
		approve: async (decision) => {
			approvalScopeKey = decision.approvalScopeKey;
			const mutations = [
				Reflect.set(input, "repository", "repo-B"),
				Reflect.set(input.nested.branches, 0, "branch-B"),
			];
			mutationAccepted = mutations.every(Boolean);
			return { allowed: true, ruleId: "approval:input-binding", scopeKey: approvalScopeKey };
		},
		execute: (snapshot) => {
			approvedInput = snapshot;
			return "executed";
		},
	};
	const result = await engine.dispatch(request);
	assert.equal(result.executed, true);
	assert.equal(approvedInput, input);
	assert.equal(mutationAccepted, false);
	assert.equal(input.repository, "repo-A");
	assert.equal(input.nested.branches[0], "branch-A");
	assert.equal(Object.isFrozen(input), true);
	assert.equal(Object.isFrozen(input.nested), true);
	assert.equal(Object.isFrozen(input.nested.branches), true);

const replay = engine.authorize(fixtureContext(registry), "fixture.write", {
	input: { repository: "repo-B", nested: { branches: ["branch-B"] } },
	approval: { allowed: true, ruleId: "approval:input-binding", scopeKey: approvalScopeKey },
});
	assert.equal(replay.allowed, false);
	assert.equal(replay.rejection?.code, "approval-invalid");
});

test("UCE-01 explicit denial and malformed approval precede trusted session allows", () => {
	const registry = fixtureRegistry();
	registry.registerClassification(fixtureClassification());
	const allow: PermissionRule = {
		id: "rule:trusted-session",
		scope: "session",
		effect: "allow",
		duration: "session",
		toolId: "fixture_write",
		integrationId: "fixture",
		repoId: "repo:fixture",
		createdBy: "user",
	};
	const engine = createAuthorizationEngine(registry, { getTrustedRules: () => [allow] });
	const context = fixtureContext(registry);
	const approvalScopeKey = engine.authorize(context, "fixture.write").approvalScopeKey;
	const denied = engine.authorize(context, "fixture.write", {
		approval: { allowed: false, ruleId: "approval:explicit-denial", scopeKey: approvalScopeKey },
	});
	assert.equal(denied.allowed, false);
	assert.equal(denied.rejection?.code, "approval-denied");
	for (const approval of [
		null,
		{ allowed: "false", ruleId: "approval:malformed", scopeKey: approvalScopeKey },
	] as const) {
		const malformed = engine.authorize(context, "fixture.write", { approval: approval as never });
		assert.equal(malformed.allowed, false);
		assert.equal(malformed.rejection?.code, "approval-invalid");
	}
});

test("UCE-01 credential-shaped decision IDs are hashed without rejecting namespace IDs", () => {
	for (const id of ["session:fixture", "rule:session:approval", "call:parent", "tool:refresh"]) {
		assert.equal(isCanonicalExactId(id), true, id);
	}
	const registry = fixtureRegistry();
	const engine = createAuthorizationEngine(registry);
	for (const parentToolCallId of [
		`call:cookie:${SENTINEL}`,
		`call:access:${SENTINEL}`,
		`call:refresh:${SENTINEL}`,
		`call:{"refresh":"${SENTINEL}"}`,
	]) {
		assert.equal(isCanonicalExactId(parentToolCallId), false, parentToolCallId);
		const decision = engine.authorize(
			fixtureContext(registry, { parentToolCallId }),
			"fixture.unclassified",
		);
		assert.equal(JSON.stringify(decision).includes(SENTINEL), false, JSON.stringify(decision));
		assert.match(decision.context.parentToolCallId ?? "", /^call:[a-f0-9]{64}$/u);
	}
});
