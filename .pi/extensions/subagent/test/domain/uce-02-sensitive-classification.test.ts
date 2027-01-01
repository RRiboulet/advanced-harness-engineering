import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { test } from "node:test";

import {
	createAuthorizationEngine,
	createCapabilityRegistry,
	createPolicySession,
	isCanonicalExactId,
	normalizeRunUsage,
	registerContextDeltaRuntime,
	type AuthorizationContext,
	type CapabilityRegistry,
	type OperationClassification,
	type PermissionRule,
} from "../../../orchestrator/events.ts";
import { sanitizeWorkerContext } from "../../worker-brief.ts";
import {
	postWorklogEntry,
	readWorklogEntries,
	startWorklogRun,
	worklogEntriesDir,
} from "../../../orchestrator/worklog.ts";
import { createFakeHost, type FakeHost } from "../fake-pi.ts";
import { withHarness } from "../support/lifecycle-harness.ts";
import { withEnv } from "../helpers.ts";

const SENTINEL = "uce-02-synthetic-credential-do-not-leak";
const TOKEN_SENTINEL = "sk-uce02syntheticcredentialdonotleak1234567890";

function blocked(value: unknown): value is { block: true; reason?: string } {
	return value !== null && typeof value === "object" && (value as { block?: unknown }).block === true;
}

async function tempDir(prefix: string): Promise<string> {
	return await mkdtemp(path.join(tmpdir(), prefix));
}

function context(registry: CapabilityRegistry, overrides: Partial<AuthorizationContext> = {}): AuthorizationContext {
	return {
		sessionId: "session:uce-02",
		executionId: "execution:uce-02",
		runId: "run:uce-02",
		taskId: "task:uce-02",
		repoId: "repo:uce-02",
		actor: "parent",
		role: "coder",
		mode: "implement",
		modeSource: "explicit",
		toolId: "bash",
		integrationId: "local",
		policyVersion: 1,
		catalogVersion: registry.catalogVersion,
		...overrides,
	};
}

function selectContext(answer: string | (() => string), prompts: string[]): never {
	return {
		hasUI: true,
		ui: {
			select: async (title: string) => {
				prompts.push(title);
				return typeof answer === "function" ? answer() : answer;
			},
		},
	} as never;
}

const headless = { hasUI: false, ui: {} } as never;

function readOnlyFixtureRegistry(
	classifierClass: OperationClassification["class"] = "ordinary",
): CapabilityRegistry {
	const registry = createCapabilityRegistry();
	registry.registerRepo({ id: "repo:uce-02", activation: "Select repo:uce-02 in /permissions." });
	registry.registerIntegration({
		id: "fixture-read",
		defaultClass: "ordinary",
		tools: ["fixture_read"],
		activation: "Enable the disposable fixture-read integration.",
	});
	registry.registerTool({
		id: "fixture_read",
		integrationId: "fixture-read",
		defaultClass: "ordinary",
		activation: "Approve the exact fixture_read operation.",
	});
	registry.registerClassification({
		operation: "tool:fixture_read",
		class: classifierClass,
		capabilities: [],
		source: "uce-02-fixture-readonly",
		toolId: "fixture_read",
		integrationId: "fixture-read",
		readOnlyDeclarationTrusted: true,
		equivalenceKey: "tool:fixture_read:v1",
	});
	return registry;
}

function unknownFixtureRegistry(): CapabilityRegistry {
	const registry = createCapabilityRegistry();
	registry.registerRepo({ id: "repo:uce-02", activation: "Select repo:uce-02 in /permissions." });
	registry.registerIntegration({
		id: "mcp:fixture",
		defaultClass: "unknown",
		tools: ["mcp__fixture__mutate", "mcp__fixture__other"],
		activation: "Enable and approve the disposable fixture MCP server.",
	});
	for (const id of ["mcp__fixture__mutate", "mcp__fixture__other"]) {
		registry.registerTool({
			id,
			integrationId: "mcp:fixture",
			defaultClass: "unknown",
			activation: `Approve the exact ${id} operation and server scope.`,
		});
	}
	return registry;
}

function reconstructPolicy(
	policy: ReturnType<typeof createPolicySession>,
	cwd: string,
	sessionId = "session:uce-02",
	sessionFile?: string,
): void {
	policy.reconstruct({
		cwd,
		ui: { notify: () => undefined },
		sessionManager: {
			getSessionId: () => sessionId,
			getSessionFile: () => sessionFile,
			getBranch: () => [],
		},
	} as never);
}

test("UCE-02 ordinary calls do not prompt while shell classes, credential reads, headless calls, and Jira writes require scoped approval", async () => {
	const cwd = await tempDir("uce-02-sensitive-");
	const agentDir = path.join(cwd, "agent");
	try {
		await mkdir(path.join(cwd, "src"), { recursive: true });
		await mkdir(agentDir, { recursive: true });
		const authFile = path.join(agentDir, "auth.json");
		await writeFile(authFile, JSON.stringify({ password: SENTINEL }), "utf8");
		await withEnv({ PI_CODING_AGENT_DIR: agentDir, PI_ALLOW_CAPABILITIES: "*" }, async () => {
			const policy = createPolicySession({ actor: "parent" });
			reconstructPolicy(policy, cwd);
			const prompts: string[] = [];
			const deny = selectContext("Deny", prompts);

			for (const event of [
				{ toolName: "bash", toolCallId: "call:test", input: { command: "npm test -- --runInBand" } },
				{ toolName: "read", toolCallId: "call:read", input: { path: "src/app.ts" } },
				{ toolName: "edit", toolCallId: "call:edit", input: { path: "src/app.ts", oldText: "a", newText: "b" } },
			]) {
				assert.equal(await policy.evaluateCapabilities(event, deny), undefined, JSON.stringify(event));
			}
			assert.equal(prompts.length, 0, "ordinary permitted calls must not prompt");

			for (const [capability, command] of [
				["git:push", "git push origin main"],
				["gh:write", "gh pr create --fill"],
				["env:deploy", "terraform apply -auto-approve"],
				["system:sudo", "sudo apt-get update"],
			] as const) {
				const before = prompts.length;
				const result = await policy.evaluateCapabilities(
					{ toolName: "bash", toolCallId: `call:${capability}`, parentToolCallId: "call:nested", input: { command } },
					deny,
				);
				assert.ok(blocked(result), capability);
				assert.equal(prompts.length, before + 1, capability);
				assert.match(prompts.at(-1) ?? "", new RegExp(capability.replace(":", "\\:")), capability);
				assert.doesNotMatch(JSON.stringify(result), new RegExp(SENTINEL));
				assert.equal(policy.getAuthorizationDecisions().at(-1)?.operationClass, "sensitive", capability);
			}

			for (const event of [
				{ toolName: "read", toolCallId: "call:auth-read", input: { path: authFile } },
				{ toolName: "bash", toolCallId: "call:auth-cat", input: { command: `cat ${authFile}` } },
				{ toolName: "bash", toolCallId: "call:env-key", input: { command: "printenv OPENAI_API_KEY" } },
			]) {
				const before = prompts.length;
				const result = await policy.evaluateCapabilities(event, deny);
				assert.ok(blocked(result), JSON.stringify(event));
				assert.equal(prompts.length, before + 1, JSON.stringify(event));
				const decision = policy.getAuthorizationDecisions().at(-1);
				assert.ok(
					decision?.classifications.some(
						(classification) =>
							classification.capabilities.includes("credential-store:read") &&
							classification.class === "sensitive",
					),
					JSON.stringify(decision),
				);
				assert.equal(JSON.stringify(result).includes(SENTINEL), false);
				assert.equal(JSON.stringify(decision).includes(SENTINEL), false);
				assert.equal(JSON.stringify(prompts).includes(SENTINEL), false);
			}

			for (const toolName of [
				"jira_add_comment",
				"jira_transition_issue",
				"jira_create_issue",
				"jira_update_issue",
			]) {
				const before = prompts.length;
				const result = await policy.evaluateCapabilities(
					{
						toolName,
						toolCallId: `call:${toolName}`,
						parentToolCallId: "call:codemode",
						input: { issueKey: "FIX-1", summary: `password: ${SENTINEL}` },
					},
					deny,
				);
				assert.ok(blocked(result), toolName);
				assert.equal(prompts.length, before + 1, toolName);
				const decision = policy.getAuthorizationDecisions().at(-1);
				assert.equal(decision?.operationClass, "sensitive", toolName);
				assert.ok(
					decision?.classifications.some(
						(classification) =>
							classification.source === "builtin-jira" &&
							classification.capabilities.includes("external:mutate"),
					),
					JSON.stringify(decision),
				);
				assert.equal(JSON.stringify(decision).includes(SENTINEL), false);
				assert.equal(JSON.stringify(prompts).includes(SENTINEL), false);
				assert.equal(JSON.stringify(result).includes(SENTINEL), false);
			}

			const headlessResult = await policy.evaluateCapabilities(
				{
					toolName: "jira_update_issue",
					toolCallId: "call:jira-headless",
					input: { issueKey: "FIX-1", summary: SENTINEL },
				},
				headless,
			);
			assert.ok(blocked(headlessResult));
			assert.match(headlessResult.reason ?? "", /approval-required/);
			assert.match(headlessResult.reason ?? "", /non-interactive/i);
			assert.match(headlessResult.reason ?? "", /jira_update_issue|external:mutate/);
			assert.equal((headlessResult.reason ?? "").includes(SENTINEL), false);

			const worker = createPolicySession({
				actor: "worker",
				// Missing roles no longer inherit implicit coder authority; name the
				// coder profile explicitly to keep the worker sensitive-prompt case.
				role: "coder",
				workerId: "worker:uce-02",
				trustedIdentity: { runId: "run:uce-02-w", taskId: "task:uce-02-w", parentSessionId: "session:uce-02" },
			});
			reconstructPolicy(worker, cwd, "session:uce-02-worker");
			const workerPrompts: string[] = [];
			const workerResult = await worker.evaluateCapabilities(
				{
					toolName: "jira_add_comment",
					toolCallId: `call:worker:access_token=${SENTINEL}`,
					parentToolCallId: "call:parent",
					input: { issueKey: "FIX-2", body: `password: ${SENTINEL}` },
				},
				selectContext("Deny", workerPrompts),
			);
			assert.ok(blocked(workerResult));
			assert.equal(workerPrompts.length, 1);
			assert.equal(JSON.stringify(workerResult).includes(SENTINEL), false);
			assert.equal(JSON.stringify(workerPrompts).includes(SENTINEL), false);
			assert.equal(JSON.stringify(worker.getAuthorizationDecisions()).includes(SENTINEL), false);
		});
	} finally {
		await rm(cwd, { recursive: true, force: true });
	}
});

test("UCE-02 credential environment dump classification includes env, export -p, set, and compgen -e without flagging assignments or interpreters", async () => {
	const cwd = await tempDir("uce-02-env-dumps-");
	try {
		await withEnv({ PI_CODING_AGENT_DIR: path.join(cwd, "agent") }, async () => {
			const policy = createPolicySession({ actor: "parent" });
			reconstructPolicy(policy, cwd);
			const prompts: string[] = [];
			const deny = selectContext("Deny", prompts);
			for (const command of [
				"printenv",
				"printenv > /tmp/out",
				"printenv>/tmp/out",
				"printenv >&2",
				"printenv>&2",
				"printenv OPENAI_API_KEY > /tmp/out",
				"printenv OPENAI_API_KEY>/tmp/out",
				"printenv OPENAI_API_KEY >&2",
				"printenv OPENAI_API_KEY>&2",
				"env",
				"command env",
				"sudo env",
				"FOO=1 env",
				"env > /tmp/out",
				"env>/tmp/out",
				"env &>/tmp/out",
				"env >& /tmp/out",
				"eval env",
				"export -p",
				"export -p > /tmp/out",
				"export -p>/tmp/out",
				"export -p >&2",
				"export -p>&2",
				"set",
				"set > /tmp/out",
				"set>/tmp/out",
				"set >&2",
				"set>&2",
				"compgen -e",
				"compgen -e OPEN",
				"compgen -e > /tmp/out",
				"compgen -e>/tmp/out",
				"compgen -e >&2",
				"compgen -e>&2",
				"printenv > /tmp/out # comment",
				"printenv>/tmp/out #x",
				"set > /tmp/out #x",
				"env > /tmp/out #x",
				"command printenv > /tmp/out #x",
				"printenv <<< x > /tmp/out",
				"set <<< x > /tmp/out",
				"env <<< x > /tmp/out",
				"printenv <<<x > /tmp/out",
				"printenv > >(tee /tmp/out)",
				"set > >(tee /tmp/out)",
				"env > >(tee /tmp/out)",
				"printenv {fd}>/tmp/out",
				"set {fd}>/tmp/out",
				"env {fd}>/tmp/out",
				"printenv {fd}>/dev/null > /tmp/out",
			]) {
				const before = prompts.length;
				const result = await policy.evaluateCapabilities(
					{ toolName: "bash", toolCallId: `call:dump:${command}`, input: { command } },
					deny,
				);
				assert.ok(blocked(result), command);
				assert.equal(prompts.length, before + 1, command);
				const decision = policy.getAuthorizationDecisions().at(-1);
				assert.ok(
					decision?.classifications.some(
						(classification) =>
							classification.capabilities.includes("credential-store:read") &&
							classification.class === "sensitive",
					),
					command,
				);
			}
			for (const command of [
				"printenv PATH > /tmp/out",
				"printenv PATH>/tmp/out",
				"printenv PATH#suffix > /tmp/out",
				"env FOO=1 git status",
				"env FOO=1 git status > /tmp/out",
				"export FOO=bar",
				"export FOO=bar > /tmp/out",
				"export FOO=bar>/tmp/out",
				"set -e",
				"set -e > /tmp/out",
				"set -o pipefail > /tmp/out",
				"python3 -c 'print(open(\".env\").read())'",
				"node -e 'console.log(process.env.GH_TOKEN)'",
			]) {
				const before = prompts.length;
				const result = await policy.evaluateCapabilities(
					{ toolName: "bash", toolCallId: `call:not-dump:${command}`, input: { command } },
					deny,
				);
				assert.equal(result, undefined, command);
				assert.equal(prompts.length, before, command);
			}
		});
	} finally {
		await rm(cwd, { recursive: true, force: true });
	}
});

test("UCE-02 host-integrity denials win over allows, approvals, wildcard env, and override", async () => {
	const registry = createCapabilityRegistry();
	registry.registerRepo({ id: "repo:uce-02", activation: "Select repo:uce-02." });
	const allow: PermissionRule = {
		id: "rule:allow-host",
		scope: "session",
		effect: "allow",
		duration: "session",
		operation: "host:socket-chmod",
		toolId: "bash",
		integrationId: "local",
		repoId: "repo:uce-02",
		createdBy: "user",
	};
	const engine = createAuthorizationEngine(registry, { getTrustedRules: () => [allow] });
	const base = engine.authorize(context(registry), "host:socket-chmod");
	const denied = engine.authorize(context(registry), "host:socket-chmod", {
		rules: [allow],
		approval: { allowed: true, ruleId: "approval:host", scopeKey: base.approvalScopeKey },
	});
	assert.equal(denied.allowed, false);
	assert.equal(denied.rejection?.code, "hard-denied");
	assert.equal(denied.rejection?.source, "host");
	assert.equal(denied.rejection?.retryable, false);
	assert.ok(denied.matchedRuleIds.includes("rule:allow-host"));

	const cwd = await tempDir("uce-02-host-");
	try {
		await withEnv({ PI_ALLOW_CAPABILITIES: "*" }, async () => {
			let prompts = 0;
			const policy = createPolicySession({ actor: "parent", consumeOverride: () => true });
			reconstructPolicy(policy, cwd);
			const select = async () => {
				prompts += 1;
				return "Allow for session";
			};
			for (const command of ["chmod 666 /var/run/docker.sock", "rm -rf /"]) {
				const result = await policy.evaluateCapabilities(
					{ toolName: "bash", toolCallId: `call:host:${command}`, input: { command } },
					{ hasUI: true, ui: { select } } as never,
				);
				assert.ok(blocked(result), command);
				assert.match(result.reason ?? "", /hard-denied/);
			}
			assert.equal(prompts, 0, "hard-host operations must not prompt or be overridable");
		});
	} finally {
		await rm(cwd, { recursive: true, force: true });
	}
});

test("UCE-02 read-only declarations require user trust, repo trust is ignored, and explain identifies the trust source", async () => {
	const registry = readOnlyFixtureRegistry();
	const fixtureContext = context(registry, { toolId: "fixture_read", integrationId: "fixture-read" });
	const untrusted = createAuthorizationEngine(registry).authorize(fixtureContext, "tool:fixture_read");
	assert.equal(untrusted.allowed, false);
	assert.equal(untrusted.operationClass, "unknown");
	assert.equal(untrusted.classifications.find((entry) => entry.source === "uce-02-fixture-readonly")?.readOnlyDeclarationTrusted, false);

	const trustedEngine = createAuthorizationEngine(registry, {
		getTrustedIntegrations: () => [{ integrationId: "fixture-read", source: "user" }],
	});
	const trusted = trustedEngine.authorize(fixtureContext, "tool:fixture_read");
	assert.equal(trusted.allowed, true);
	assert.equal(trusted.operationClass, "ordinary");
	assert.equal(trusted.classifications.find((entry) => entry.source === "uce-02-fixture-readonly")?.readOnlyDeclarationTrusted, true);

	const deniedTrusted = createAuthorizationEngine(registry, {
		getTrustedIntegrations: () => [{ integrationId: "fixture-read", source: "user" }],
		getTrustedRules: () => [
			{
				id: "rule:deny-fixture-read",
				scope: "repo",
				effect: "deny",
				duration: "persistent",
				toolId: "fixture_read",
				repoId: "repo:uce-02",
				createdBy: "user",
			},
		],
	}).authorize(fixtureContext, "tool:fixture_read");
	assert.equal(deniedTrusted.allowed, false, "trusted read-only handling remains subject to other policy");
	assert.equal(deniedTrusted.rejection?.code, "permission-denied");

	const cwd = await tempDir("uce-02-trust-");
	const agentDir = path.join(cwd, "agent");
	try {
		await mkdir(path.join(cwd, ".pi"), { recursive: true });
		await mkdir(agentDir, { recursive: true });
		const repoFile = path.join(cwd, ".pi", "permissions.json");
		const globalFile = path.join(agentDir, "permissions.json");
		await writeFile(
			repoFile,
			JSON.stringify({
				version: 1,
				trust: { integrations: ["fixture-read"] },
				trustedIntegrations: ["fixture-read"],
				rules: [],
			}),
			"utf8",
		);
		await withEnv({ PI_CODING_AGENT_DIR: agentDir }, async () => {
			const warnings: string[] = [];
			const policy = createPolicySession({ registry, actor: "parent", onPolicyWarning: (warning) => warnings.push(warning) });
			reconstructPolicy(policy, cwd);
			const prompts: string[] = [];
			const repoTried = await policy.evaluateCapabilities(
				{ toolName: "fixture_read", toolCallId: "call:repo-trust", input: {} },
				selectContext("Deny", prompts),
			);
			assert.ok(blocked(repoTried), "repo trust must not satisfy read-only declaration trust");
			assert.equal(prompts.length, 1);
			assert.match(warnings.join("\n"), /trust|ignored/i);
			const repoTriedDecision = policy.getAuthorizationDecisions().at(-1);
			assert.equal(repoTriedDecision?.operationClass, "unknown");
			assert.equal(
				repoTriedDecision?.classifications.find((entry) => entry.source === "uce-02-fixture-readonly")
					?.readOnlyDeclarationTrusted,
				false,
			);

			await writeFile(
				globalFile,
				JSON.stringify({ version: 1, trustedIntegrations: ["fixture-read"], rules: [] }),
				"utf8",
			);
			const promptsBeforeTrusted = prompts.length;
			const trustedResult = await policy.evaluateCapabilities(
				{ toolName: "fixture_read", toolCallId: "call:global-trust", input: {} },
				selectContext("Deny", prompts),
			);
			assert.equal(trustedResult, undefined, "user-trusted read-only operation needs no approval");
			assert.equal(prompts.length, promptsBeforeTrusted);
			const trustedDecision = policy.getAuthorizationDecisions().at(-1);
			assert.equal(trustedDecision?.allowed, true);
			assert.equal(trustedDecision?.operationClass, "ordinary");
			assert.equal(
				trustedDecision?.classifications.find((entry) => entry.source === "uce-02-fixture-readonly")
					?.readOnlyDeclarationTrusted,
				true,
			);

			const explained = await policy.permissionsCommand(
				"explain fixture_read tool:fixture_read fixture-read",
				{ hasUI: false, ui: {} } as never,
			);
			assert.match(explained, /Integration trust/i);
			assert.match(explained, /user-trusted/i);
			assert.match(explained, /global/i);
		});
	} finally {
		await rm(cwd, { recursive: true, force: true });
	}
});

test("UCE-02 Jira reads honor user trust while writes stay sensitive and MCP operations remain unknown", async () => {
	const cwd = await tempDir("uce-02-jira-");
	const agentDir = path.join(cwd, "agent");
	try {
		await mkdir(agentDir, { recursive: true });
		await withEnv({ PI_CODING_AGENT_DIR: agentDir }, async () => {
			const policy = createPolicySession({ actor: "parent" });
			reconstructPolicy(policy, cwd);
			const prompts: string[] = [];
			const untrustedRead = await policy.evaluateCapabilities(
				{ toolName: "jira_get_issue", toolCallId: "call:jira-untrusted", input: { issueKey: "FIX-1" } },
				selectContext("Deny", prompts),
			);
			assert.ok(blocked(untrustedRead));
			const untrustedDecision = policy.getAuthorizationDecisions().at(-1);
			assert.equal(untrustedDecision?.operationClass, "unknown");
			assert.equal(
				untrustedDecision?.classifications.find((entry) => entry.source === "builtin-jira")?.class,
				"unknown",
			);

			await writeFile(
				path.join(agentDir, "permissions.json"),
				JSON.stringify({ version: 1, trustedIntegrations: ["jira"], rules: [] }),
				"utf8",
			);
			const promptsBeforeRead = prompts.length;
			const trustedRead = await policy.evaluateCapabilities(
				{ toolName: "jira_get_issue", toolCallId: "call:jira-trusted", input: { issueKey: "FIX-1" } },
				selectContext("Deny", prompts),
			);
			assert.equal(trustedRead, undefined);
			assert.equal(prompts.length, promptsBeforeRead);
			const trustedReadDecision = policy.getAuthorizationDecisions().at(-1);
			assert.equal(trustedReadDecision?.allowed, true);
			assert.equal(trustedReadDecision?.operationClass, "ordinary");

			const trustedWrite = await policy.evaluateCapabilities(
				{
					toolName: "jira_add_comment",
					toolCallId: "call:jira-write-trusted",
					input: { issueKey: "FIX-1", body: `token: ${SENTINEL}` },
				},
				selectContext("Deny", prompts),
			);
			assert.ok(blocked(trustedWrite));
			const writeDecision = policy.getAuthorizationDecisions().at(-1);
			assert.equal(writeDecision?.operationClass, "sensitive");
			assert.ok(
				writeDecision?.classifications.some(
					(entry) => entry.capabilities.includes("external:mutate") && entry.class === "sensitive",
				),
			);

			const mcp = await policy.evaluateCapabilities(
				{
					toolName: "mcp__docker__docker_exec",
					toolCallId: "call:mcp-docker",
					input: { container: "fixture", command: "id" },
				},
				headless,
			);
			assert.ok(blocked(mcp));
			const mcpDecision = policy.getAuthorizationDecisions().at(-1);
			assert.equal(mcpDecision?.operationClass, "unknown");
			assert.ok(
				mcpDecision?.classifications.some(
					(entry) => entry.source.startsWith("builtin-mcp:") && entry.class === "unknown",
				),
				JSON.stringify(mcpDecision),
			);
		});
	} finally {
		await rm(cwd, { recursive: true, force: true });
	}
});

test("UCE-02 unknown MCP operations stop before side effects and once/session approval is exact-scope", async () => {
	const cwd = await tempDir("uce-02-unknown-");
	const otherCwd = path.join(cwd, "other");
	const agentDir = path.join(cwd, "agent");
	try {
		await mkdir(otherCwd, { recursive: true });
		await mkdir(agentDir, { recursive: true });
		await withEnv({ PI_CODING_AGENT_DIR: agentDir }, async () => {
			const registry = unknownFixtureRegistry();
			const policy = createPolicySession({ registry, actor: "parent" });
			reconstructPolicy(policy, cwd);
			let spy = 0;
			const call = async (
				toolName: string,
				callId: string,
				ctx: never,
			): Promise<{ result: unknown; sideEffect: boolean }> => {
				const result = await policy.evaluateCapabilities(
					{ toolName, toolCallId: callId, input: { payload: SENTINEL } },
					ctx,
				);
				const sideEffect = !blocked(result);
				if (sideEffect) spy += 1;
				return { result, sideEffect };
			};

			const headlessCall = await call("mcp__fixture__mutate", "call:unknown-headless", headless);
			assert.ok(blocked(headlessCall.result));
			assert.equal(headlessCall.sideEffect, false);
			const headlessDecision = policy.getAuthorizationDecisions().at(-1);
			assert.equal(headlessDecision?.rejection?.code, "approval-required");
			assert.equal(headlessDecision?.rejection?.source, "permission");
			assert.equal(headlessDecision?.rejection?.decidedBy, "default");
			assert.equal(headlessDecision?.rejection?.retryable, true);
			assert.ok(headlessDecision?.rejection?.remedy);
			assert.ok(headlessDecision?.rejection?.equivalenceKey);
			assert.equal(JSON.stringify(headlessDecision).includes(SENTINEL), false);

			const denyPrompts: string[] = [];
			const denied = await call("mcp__fixture__mutate", "call:unknown-deny", selectContext("Deny", denyPrompts) as never);
			assert.ok(blocked(denied.result));
			assert.equal(denied.sideEffect, false);
			assert.equal(denyPrompts.length, 1);
			const denyDecision = policy.getAuthorizationDecisions().at(-1);
			assert.equal(denyDecision?.rejection?.code, "approval-denied");
			assert.equal(denyDecision?.rejection?.retryable, false);
			assert.equal(JSON.stringify(denyPrompts).includes(SENTINEL), false);
			assert.equal(JSON.stringify(denyDecision).includes(SENTINEL), false);

			const onceAnswers = ["Allow once", "Deny"];
			let oncePromptsCount = 0;
			const onceCtx = {
				hasUI: true,
				ui: {
					select: async (title: string) => {
						oncePromptsCount += 1;
						denyPrompts.push(title);
						return onceAnswers.shift() ?? "Deny";
					},
				},
			} as never;
			const onceFirst = await call("mcp__fixture__mutate", "call:once-1", onceCtx);
			assert.equal(blocked(onceFirst.result), false);
			assert.equal(onceFirst.sideEffect, true);
			const onceSecond = await call("mcp__fixture__mutate", "call:once-2", onceCtx);
			assert.ok(blocked(onceSecond.result), "a once grant must not be reusable");
			assert.equal(onceSecond.sideEffect, false);
			assert.equal(oncePromptsCount, 2);

			const sessionAnswers = ["Allow for session", "Deny", "Deny"];
			let sessionPromptsCount = 0;
			const sessionCtx = {
				hasUI: true,
				ui: {
					select: async (title: string) => {
						sessionPromptsCount += 1;
						denyPrompts.push(title);
						return sessionAnswers.shift() ?? "Deny";
					},
				},
			} as never;
			const sessionFirst = await call("mcp__fixture__mutate", "call:session-1", sessionCtx);
			assert.equal(blocked(sessionFirst.result), false);
			const sessionReuse = await call("mcp__fixture__mutate", "call:session-2", sessionCtx);
			assert.equal(blocked(sessionReuse.result), false);
			assert.equal(sessionPromptsCount, 1, "same exact scope reuses the session grant");
			const differentTool = await call("mcp__fixture__other", "call:session-other", sessionCtx);
			assert.ok(blocked(differentTool.result), "a session grant must not authorize a different tool");
			assert.equal(sessionPromptsCount, 2);
			reconstructPolicy(policy, otherCwd);
			const differentRepo = await call("mcp__fixture__mutate", "call:session-other-repo", sessionCtx);
			assert.ok(blocked(differentRepo.result), "a session grant must not authorize a different repository");
			assert.equal(sessionPromptsCount, 3);
			assert.equal(spy, 3, "only approved exact-scope calls reached the side-effect spy");
		});
	} finally {
		await rm(cwd, { recursive: true, force: true });
	}
});

test("UCE-02 explicit review and plan deny unknown calls even with approval present; trusted read-only calls stay subject to policy", async () => {
	const unknown = unknownFixtureRegistry();
	for (const mode of ["review", "plan"] as const) {
		const engine = createAuthorizationEngine(unknown);
		let approvalCalls = 0;
		let sideEffects = 0;
		const result = await engine.dispatch({
			context: context(unknown, { toolId: "mcp__fixture__mutate", integrationId: "mcp:fixture", mode, modeSource: "explicit" }),
			operation: "tool:mcp__fixture__mutate",
			input: { payload: SENTINEL },
			approve: (decision) => {
				approvalCalls += 1;
				return { allowed: true, ruleId: "approval:mode-attempt", scopeKey: decision.approvalScopeKey };
			},
			execute: () => {
				sideEffects += 1;
			},
		});
		assert.equal(result.executed, false, mode);
		assert.equal(sideEffects, 0, mode);
		assert.equal(approvalCalls, 0, `${mode} ceiling must deny before approval`);
		assert.equal(result.decision.rejection?.code, "mode-denied", mode);
		assert.equal(result.decision.rejection?.source, "mode", mode);
		assert.equal(result.decision.rejection?.decidedBy, "default", mode);
		assert.equal(result.decision.rejection?.retryable, false, mode);
		assert.match(result.decision.rejection?.remedy ?? "", new RegExp(`${mode}|implement`, "i"));
		assert.equal(JSON.stringify(result.decision).includes(SENTINEL), false);
	}

	const readOnly = readOnlyFixtureRegistry();
	for (const mode of ["review", "plan"] as const) {
		const trusted = createAuthorizationEngine(readOnly, {
			getTrustedIntegrations: () => [{ integrationId: "fixture-read", source: "user" }],
		}).authorize(
			context(readOnly, { toolId: "fixture_read", integrationId: "fixture-read", mode, modeSource: "explicit" }),
			"tool:fixture_read",
		);
		assert.equal(trusted.allowed, true, `${mode} trusted read-only remains ordinary`);
		const repoTrustOnly = createAuthorizationEngine(readOnly).authorize(
			context(readOnly, { toolId: "fixture_read", integrationId: "fixture-read", mode, modeSource: "explicit" }),
			"tool:fixture_read",
			{
				approval: {
					allowed: true,
					ruleId: "approval:repo-trust-attempt",
					scopeKey: createAuthorizationEngine(readOnly).authorize(
						context(readOnly, { toolId: "fixture_read", integrationId: "fixture-read", mode, modeSource: "explicit" }),
						"tool:fixture_read",
					).approvalScopeKey,
				},
			},
		);
		assert.equal(repoTrustOnly.allowed, false, `${mode} unknown external with approval must deny`);
		assert.equal(repoTrustOnly.rejection?.source, "mode", mode);
	}

	const cwd = await tempDir("uce-02-mode-policy-");
	try {
		const policy = createPolicySession({ registry: unknownFixtureRegistry(), actor: "parent", mode: "review", modeSource: "explicit" });
		reconstructPolicy(policy, cwd);
		const prompts: string[] = [];
		const result = await policy.evaluateCapabilities(
			{ toolName: "mcp__fixture__mutate", toolCallId: "call:mode-review", input: {} },
			selectContext("Allow once", prompts),
		);
		assert.ok(blocked(result));
		assert.match(result.reason ?? "", /mode-denied/);
		assert.equal(prompts.length, 0);
	} finally {
		await rm(cwd, { recursive: true, force: true });
	}
});

test("UCE-02 subagent run/plan text, history, logs, worklog, deltas, usage, and credential-shaped IDs stay secret-free", async () => {
	const credentialShaped = `step:password:${SENTINEL}`;
	assert.equal(isCanonicalExactId(credentialShaped), false);

	await withHarness({ maxConcurrent: "4" }, async (harness, agentDir) => {
		const single = (
			await harness.call("subagent", {
				task: `Implement fixture. password: ${SENTINEL}`,
			})
		).details as Record<string, unknown>;
		const runId = String(single.id);
		await harness.emitRpcEvent(single as never, {
			type: "tool_execution_start",
			toolCallId: "tool:fixture",
			toolName: "bash",
			args: { command: `printf 'password: ${SENTINEL}'` },
		});
		await harness.completeRun(single as never, {
			output: `Done. password: ${SENTINEL}`,
			usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: 0 },
		});
		const listed = await harness.call("subagent_status", {});
		const inspected = await harness.call("subagent_status", { id: runId });

		const planned = await harness.call("subagent", {
			tasks: [
				{ id: "step-safe", task: `Plan work. password: ${SENTINEL}` },
				{ id: credentialShaped, task: "Safe task with credential-shaped ID." },
			],
		});
		const planId = String((planned.details.plan as { id: string }).id);
		await harness.call("subagent_status", { id: planId });

		const sessionDir = path.join(agentDir, "subagents", String(harness.ctx.sessionManager.getSessionId()));
		const artifacts: [string, string][] = [
			["runs.json", await readFile(path.join(sessionDir, "runs.json"), "utf8")],
			["plans.json", await readFile(path.join(sessionDir, "plans.json"), "utf8")],
			["single.result", JSON.stringify(single)],
			["plan.result", JSON.stringify(planned.details)],
			["status.list", listed.text],
			["status.inspect", inspected.text],
			["status.plan", (await harness.call("subagent_status", { id: planId })).text],
			["messages", JSON.stringify(harness.messages)],
			["events", JSON.stringify(harness.events)],
		];
		const runDir = path.join(sessionDir, runId);
		for (const name of ["task.md", "brief.json", "report.md"]) {
			try {
				artifacts.push([name, await readFile(path.join(runDir, name), "utf8")]);
			} catch {
				// Optional artifact for this run shape.
			}
		}
		try {
			artifacts.push(["stream.jsonl", await readFile(path.join(runDir, "stream.jsonl"), "utf8")]);
		} catch {
			// Optional log when no event was flushed.
		}
		for (const [name, content] of artifacts) {
			assert.equal(content.includes(SENTINEL), false, `${name} leaked the synthetic credential`);
			assert.equal(content.includes(TOKEN_SENTINEL), false, `${name} leaked the synthetic token`);
		}
		assert.equal(
			JSON.parse(await readFile(path.join(sessionDir, "plans.json"), "utf8")).some((plan: { steps: { id: string }[] }) =>
				plan.steps.some((step) => step.id === credentialShaped),
			),
			false,
			"credential-shaped plan step IDs must not persist",
		);
	});

	const worklogDir = await tempDir("uce-02-worklog-");
	try {
		await startWorklogRun(worklogDir, { runId: "run-uce-02-worklog", now: 1_800_000_000_000 });
		const entry = await postWorklogEntry(worklogDir, {
			runId: "run-uce-02-worklog",
			actor: {
				sessionId: "session:uce-02-worklog",
				role: "coder",
				branch: `feat/${SENTINEL}`,
				cwd: "/tmp/uce-02",
			},
			kind: "blocker",
			scope: [`src/${SENTINEL}.ts`],
			summary: `password: ${SENTINEL}`,
			why: `access_token=${SENTINEL}`,
			evidence: [`GH_TOKEN=${SENTINEL}`],
			now: 1_800_000_000_001,
		});
		const rawEntry = await readFile(path.join(worklogEntriesDir(worklogDir, "run-uce-02-worklog"), `${entry.id}.json`), "utf8");
		const readBack = await readWorklogEntries(worklogDir, { runId: "run-uce-02-worklog", sessionId: "session:uce-02-worklog" });
		for (const observed of [rawEntry, JSON.stringify(entry), JSON.stringify(readBack)]) {
			assert.equal(observed.includes(SENTINEL), false, "worklog persisted or returned a synthetic secret");
		}
	} finally {
		await rm(worklogDir, { recursive: true, force: true });
	}

	const host = createFakeHost({ sessionId: "session:uce-02-delta" });
	const runtime = registerContextDeltaRuntime(host.pi, { actor: "parent", now: () => 1_800_000_000_000 });
	const delta = runtime.publish({
		kind: "progress",
		payload: { text: `password: ${SENTINEL}`, token: TOKEN_SENTINEL },
	});
	assert.ok(delta);
	assert.equal(JSON.stringify(delta).includes(SENTINEL), false);
	assert.equal(JSON.stringify(delta).includes(TOKEN_SENTINEL), false);

	const usage = normalizeRunUsage({ warnings: [`password: ${SENTINEL}`, `Bearer ${TOKEN_SENTINEL}`] });
	assert.ok(usage);
	assert.equal(JSON.stringify(usage).includes(SENTINEL), false);
	assert.equal(JSON.stringify(usage).includes(TOKEN_SENTINEL), false);

	const sanitized = sanitizeWorkerContext({
		task: `Do work. password: ${SENTINEL}`,
		callback: `https://fixture.invalid/cb?access=${SENTINEL}&refresh=${SENTINEL}`,
	});
	assert.equal(JSON.stringify(sanitized).includes(SENTINEL), false);
});
