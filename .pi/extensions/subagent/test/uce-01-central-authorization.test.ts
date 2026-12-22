import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { test } from "node:test";

import orchestratorExtension from "../../orchestrator/index.ts";

import {
	createAuthorizationEngine,
	createCapabilityRegistry,
	createPolicySession,
	type AuthorizationContext,
	type AuthorizationDecision,
	type CapabilityRegistry,
	type DispatchRequest,
	type OperationClassification,
	type PermissionRule,
} from "../../orchestrator/events.ts";
import { createSubagentExtension } from "../index.ts";
import { createFakeHost, type FakeHost } from "./fake-pi.ts";
import { withEnv } from "./helpers.ts";

const SENTINEL = "uce-01-synthetic-credential-do-not-leak";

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
): Promise<FakeHost> {
	return await withEnv(
		{
			PI_SUBAGENT_CHILD: "1",
			PI_SUBAGENT_RPC: "1",
			PI_SUBAGENT_ROLE: "coder",
			PI_SUBAGENT_CAPABILITIES: "git:push",
			PI_ALLOW_CAPABILITIES: "*",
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
		assert.deepEqual(observations.map((observation) => observation.prompts.length), [1, 1]);
		for (const observation of observations) {
			assert.match(observation.prompts[0] ?? "", /jira_update_issue/);
			assert.match(observation.reason ?? "", new RegExp(`${observation.actor}:approval-denied`));
		}
	} finally {
		await rm(cwd, { recursive: true, force: true });
	}
});
