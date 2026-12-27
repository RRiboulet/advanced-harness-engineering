import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { test } from "node:test";

import orchestratorExtension from "../../../orchestrator/index.ts";
import {
	createAuthorizationEngine,
	createCapabilityRegistry,
	createPolicySession,
	type AuthorizationContext,
	type CapabilityRegistry,
	type PermissionRule,
} from "../../../orchestrator/events.ts";
import { createSubagentExtension } from "../../index.ts";
import { createFakeHost, type FakeHost } from "../fake-pi.ts";
import { withEnv } from "../helpers.ts";

async function policyFiles() {
	return await import("../../../orchestrator/policy-files.ts");
}

function fixtureRegistry(repoId = "repo:fixture"): CapabilityRegistry {
	const registry = createCapabilityRegistry();
	registry.registerRepo({ id: repoId, activation: "Select the exact fixture repository." });
	registry.registerRepo({ id: "repo:other", activation: "Select the other exact fixture repository." });
	registry.registerIntegration({
		id: "fixture",
		defaultClass: "unknown",
		tools: ["fixture_write", "fixture_other"],
		activation: "Enable the disposable fixture integration.",
	});
	registry.registerIntegration({
		id: "fixture-other",
		defaultClass: "unknown",
		tools: ["fixture_external"],
		activation: "Enable the other disposable fixture integration.",
	});
	for (const [id, integrationId] of [
		["fixture_write", "fixture"],
		["fixture_other", "fixture"],
		["fixture_external", "fixture-other"],
	] as const) {
		registry.registerTool({ id, integrationId, defaultClass: "sensitive", activation: `Approve ${id}.` });
	}
	registry.registerCapability({
		id: "fixture:write",
		defaultClass: "sensitive",
		tools: ["fixture_write", "fixture_other"],
		integrations: ["fixture"],
		activation: "Approve the exact fixture write.",
	});
	for (const [operation, toolId, integrationId, capabilities] of [
		["fixture.write", "fixture_write", "fixture", ["fixture:write"]],
		["fixture.other", "fixture_other", "fixture", []],
		["fixture.external", "fixture_external", "fixture-other", []],
	] as const) {
		registry.registerClassification({
			operation,
			class: "sensitive",
			capabilities: capabilities,
			source: "uce-03-fixture",
			toolId,
			integrationId,
			readOnlyDeclarationTrusted: false,
			equivalenceKey: `${operation}:v1`,
		});
	}
	return registry;
}

function context(registry: CapabilityRegistry, overrides: Partial<AuthorizationContext> = {}): AuthorizationContext {
	return {
		sessionId: "session:uce-03",
		executionId: "execution:uce-03",
		runId: "run:uce-03",
		taskId: "task:uce-03",
		repoId: "repo:fixture",
		actor: "parent",
		role: "coder",
		mode: "implement",
		modeSource: "explicit",
		toolId: "fixture_write",
		integrationId: "fixture",
		policyVersion: 1,
		catalogVersion: registry.catalogVersion,
		...overrides,
	};
}

function rule(id: string, overrides: Partial<PermissionRule> = {}): PermissionRule {
	return {
		id,
		scope: "session",
		effect: "allow",
		duration: "session",
		repoId: "repo:fixture",
		createdBy: "user",
		...overrides,
	};
}

async function writeJson(file: string, value: unknown): Promise<void> {
	await mkdir(path.dirname(file), { recursive: true });
	await writeFile(file, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

async function tempDir(prefix: string): Promise<string> {
	return await mkdtemp(path.join(tmpdir(), prefix));
}

async function fireToolHook(host: FakeHost, payload: Record<string, unknown>): Promise<unknown> {
	const event = { type: "tool_call", ...payload };
	let result: unknown;
	for (const handler of host.handlers.get("tool_call") ?? []) {
		const value = await handler(event, host.ctx);
		if (value !== undefined) result = value;
		if (isBlocked(value)) return value;
	}
	return result;
}

function isBlocked(value: unknown): value is { block: true; reason?: string } {
	return value !== null && typeof value === "object" && (value as { block?: unknown }).block === true;
}

test("UCE-03 exact capability, tool, integration, repo, and narrowed combination rules match only their targets", () => {
	const registry = fixtureRegistry();
	const cases: { rule: PermissionRule; matching: Partial<AuthorizationContext>; operation?: string }[] = [
		{
			rule: rule("rule:capability", { capabilityId: "fixture:write" }),
			matching: {},
			operation: "fixture.write",
		},
		{
			rule: rule("rule:tool", { toolId: "fixture_write" }),
			matching: {},
			operation: "fixture.write",
		},
		{
			rule: rule("rule:integration", { integrationId: "fixture" }),
			matching: {},
			operation: "fixture.other",
		},
		{
			rule: rule("rule:repo", { repoId: "repo:fixture" }),
			matching: {},
			operation: "fixture.other",
		},
		{
			rule: rule("rule:narrow", {
				capabilityId: "fixture:write",
				toolId: "fixture_write",
				integrationId: "fixture",
				repoId: "repo:fixture",
			}),
			matching: {},
			operation: "fixture.write",
		},
	];
	for (const fixture of cases) {
		const engine = createAuthorizationEngine(registry, { getTrustedRules: () => [fixture.rule] });
		const allowed = engine.authorize(context(registry, fixture.matching), fixture.operation ?? "fixture.write");
		assert.equal(allowed.allowed, true, fixture.rule.id);
		assert.deepEqual(allowed.matchedRuleIds, [fixture.rule.id]);
	}

	const crossTarget = [
		{ rule: rule("rule:capability-cross", { capabilityId: "fixture:write" }), operation: "fixture.other", overrides: {} },
		{
			rule: rule("rule:tool-cross", { toolId: "fixture_write" }),
			operation: "fixture.other",
			overrides: { toolId: "fixture_other" },
		},
		{
			rule: rule("rule:integration-cross", { integrationId: "fixture" }),
			operation: "fixture.external",
			overrides: { toolId: "fixture_external", integrationId: "fixture-other" },
		},
		{ rule: rule("rule:repo-cross", { repoId: "repo:other" }), operation: "fixture.write", overrides: {} },
		{
			rule: rule("rule:narrow-cross", {
				capabilityId: "fixture:write",
				toolId: "fixture_write",
				integrationId: "fixture",
				repoId: "repo:fixture",
			}),
			operation: "fixture.write",
			overrides: { repoId: "repo:other" },
		},
	] as const;
	for (const fixture of crossTarget) {
		const engine = createAuthorizationEngine(registry, { getTrustedRules: () => [fixture.rule] });
		const decision = engine.authorize(
			context(registry, fixture.overrides as Partial<AuthorizationContext>),
			fixture.operation,
		);
		assert.equal(decision.allowed, false, fixture.rule.id);
		assert.equal(decision.rejection?.code, "approval-required", fixture.rule.id);
		assert.deepEqual(decision.matchedRuleIds, [], fixture.rule.id);
	}
});

test("UCE-03 public loader composes exact global, repo, and session file rules without cross-target leakage", async () => {
	const cwd = await tempDir("uce-03-scopes-");
	try {
		const { createPolicyFileLoader } = await policyFiles();
		const registry = fixtureRegistry();
		const globalFile = path.join(cwd, "agent", "permissions.json");
		const repoFile = path.join(cwd, "repo", ".pi", "permissions.json");
		const sessionFile = path.join(cwd, "session.jsonl.permissions.json");
		await writeJson(globalFile, {
			version: 1,
			rules: [
				{
					id: "rule:global-integration-deny",
					effect: "deny",
					duration: "persistent",
					integrationId: "fixture",
					repoId: "repo:fixture",
				},
			],
		});
		await writeJson(repoFile, {
			version: 1,
			rules: [{ id: "rule:repo-tool-deny", effect: "deny", duration: "persistent", toolId: "fixture_other" }],
		});
		await writeJson(sessionFile, {
			version: 1,
			rules: [
				{
					id: "rule:session-narrow-allow",
					effect: "allow",
					duration: "session",
					capabilityId: "fixture:write",
					toolId: "fixture_write",
					integrationId: "fixture",
				},
			],
		});
		const loader = createPolicyFileLoader({
			registry,
			repo: { id: "repo:fixture", filePath: repoFile },
			globalFile,
			sessionFile,
		});
		const snapshot = loader.reload();
		assert.equal(snapshot.failures.length, 0);
		assert.deepEqual(
			snapshot.rules.map((entry) => [entry.id, entry.scope]),
			[
				["rule:global-integration-deny", "global"],
				["rule:repo-tool-deny", "repo"],
				["rule:session-narrow-allow", "session"],
			],
		);
		const engine = createAuthorizationEngine(registry, {
			getTrustedRules: () => loader.snapshot.rules,
			getPolicyFailures: () => loader.snapshot.failures,
		});
		const write = engine.authorize(context(registry), "fixture.write");
		assert.equal(write.allowed, false);
		assert.deepEqual(write.matchedRuleIds, ["rule:global-integration-deny", "rule:session-narrow-allow"]);
		const other = engine.authorize(
			context(registry, { toolId: "fixture_other" }),
			"fixture.other",
		);
		assert.equal(other.allowed, false);
		assert.deepEqual(other.matchedRuleIds, ["rule:global-integration-deny", "rule:repo-tool-deny"]);
	} finally {
		await rm(cwd, { recursive: true, force: true });
	}
});

test("UCE-03 public loader rejects regex, glob, and wildcard IDs with warnings and no effect", async () => {
	const cwd = await tempDir("uce-03-patterns-");
	try {
		const { createPolicyFileLoader } = await policyFiles();
		const registry = fixtureRegistry();
		const repoFile = path.join(cwd, ".pi", "permissions.json");
		await writeJson(repoFile, {
			version: 1,
			rules: [
				{ id: "rule:regex", effect: "deny", duration: "persistent", capabilityId: "git:.*" },
				{ id: "rule:glob", effect: "deny", duration: "persistent", toolId: "fixture_*" },
				{ id: "rule:wildcard", effect: "deny", duration: "persistent", integrationId: "*" },
			],
		});
		const warnings: string[] = [];
		const loader = createPolicyFileLoader({
			registry,
			repo: { id: "repo:fixture", filePath: repoFile },
			onWarning: (warning) => warnings.push(warning),
		});
		const snapshot = loader.reload();
		assert.deepEqual(snapshot.rules, []);
		assert.equal(snapshot.failures.length, 0);
		assert.equal(snapshot.warnings.length, 3);
		assert.equal(warnings.length, 3);
		assert.match(warnings.join("\n"), /exact|regex|glob|wildcard/i);
		const engine = createAuthorizationEngine(registry, {
			getTrustedRules: () => loader.snapshot.rules,
			getPolicyFailures: () => loader.snapshot.failures,
		});
		assert.equal(engine.authorize(context(registry), "fixture.write").rejection?.code, "approval-required");
	} finally {
		await rm(cwd, { recursive: true, force: true });
	}
});

test("UCE-03 repo allow and trust constructs are visibly ignored while an exact repo deny remains effective", async () => {
	const cwd = await tempDir("uce-03-repo-");
	try {
		const { createPolicyFileLoader } = await policyFiles();
		const registry = fixtureRegistry();
		const repoFile = path.join(cwd, ".pi", "permissions.json");
		await writeJson(repoFile, {
			version: 1,
			trust: { integrations: ["fixture"] },
			rules: [
				{
					id: "rule:repo-allow",
					effect: "allow",
					duration: "persistent",
					capabilityId: "fixture:write",
					trust: true,
				},
				{ id: "rule:repo-deny", effect: "deny", duration: "persistent", capabilityId: "fixture:write" },
			],
		});
		const warnings: string[] = [];
		const loader = createPolicyFileLoader({
			registry,
			repo: { id: "repo:fixture", filePath: repoFile },
			onWarning: (warning) => warnings.push(warning),
		});
		const snapshot = loader.reload();
		assert.deepEqual(snapshot.rules.map((entry) => entry.id), ["rule:repo-deny"]);
		assert.equal(snapshot.rules[0]?.scope, "repo");
		assert.equal(snapshot.rules[0]?.repoId, "repo:fixture");
		assert.match(warnings.join("\n"), /allow|trust|ignored/i);
		const sessionAllow = rule("rule:session-allow", { capabilityId: "fixture:write" });
		const engine = createAuthorizationEngine(registry, {
			getTrustedRules: () => [sessionAllow, ...loader.snapshot.rules],
			getPolicyFailures: () => loader.snapshot.failures,
		});
		const decision = engine.authorize(context(registry), "fixture.write");
		assert.equal(decision.allowed, false);
		assert.equal(decision.rejection?.code, "permission-denied");
		assert.deepEqual(decision.matchedRuleIds, ["rule:repo-deny", "rule:session-allow"]);
	} finally {
		await rm(cwd, { recursive: true, force: true });
	}
});

test("UCE-03 strictest-wins reports every conflicting file and role/mode/worker ceiling, including hard denies", () => {
	const registry = fixtureRegistry();
	registry.registerClassification({
		operation: "fixture.hard",
		class: "hard-denied",
		capabilities: ["fixture:write"],
		source: "uce-03-fixture",
		toolId: "fixture_write",
		integrationId: "fixture",
		readOnlyDeclarationTrusted: false,
		equivalenceKey: "fixture.hard:v1",
	});
	const rules = [
		rule("rule:global-allow", { scope: "global", duration: "persistent", capabilityId: "fixture:write" }),
		rule("rule:session-allow", { capabilityId: "fixture:write" }),
		rule("rule:repo-deny", { scope: "repo", effect: "deny", duration: "persistent", capabilityId: "fixture:write" }),
		rule("rule:session-deny", { effect: "deny", toolId: "fixture_write" }),
	];
	const ceilings = [
		{
			ruleId: "role:read-only",
			code: "role-denied",
			source: "role",
			decidedBy: "default",
			remedy: "Choose a role with the exact write ceiling.",
		},
		{
			ruleId: "mode:review",
			code: "mode-denied",
			source: "mode",
			decidedBy: "default",
			remedy: "Select implement mode for this exact write.",
		},
		{
			ruleId: "worker:grant-missing",
			code: "worker-grant-required",
			source: "worker",
			decidedBy: "default",
			remedy: "Ask the user to approve the exact worker grant.",
		},
	] as const;
	for (const operation of ["fixture.write", "fixture.hard"]) {
		const engine = createAuthorizationEngine(registry, {
			getTrustedRules: () => rules,
			getTrustedCeilings: () => ceilings,
		});
		const decision = engine.authorize(
			context(registry, { actor: "worker", workerId: "worker:uce-03", mode: "review", modeSource: "explicit" }),
			operation,
		);
		assert.equal(decision.allowed, false, operation);
		assert.deepEqual(decision.matchedRuleIds, [
			"mode:review",
			"role:read-only",
			"rule:global-allow",
			"rule:repo-deny",
			"rule:session-allow",
			"rule:session-deny",
			"worker:grant-missing",
		]);
		if (operation === "fixture.hard") assert.equal(decision.rejection?.source, "host");
	}
});

test("UCE-03 malformed and unreadable files fail closed and a valid atomic reload recovers with a new version", async () => {
	const cwd = await tempDir("uce-03-reload-");
	try {
		const { createPolicyFileLoader, writePolicyFileAtomic } = await policyFiles();
		const registry = fixtureRegistry();
		const repoFile = path.join(cwd, ".pi", "permissions.json");
		const sessionFile = path.join(cwd, "session.jsonl.permissions.json");
		const allow = {
			id: "rule:session-allow",
			effect: "allow",
			duration: "session",
			operation: "fixture.write",
			capabilityId: "fixture:write",
			toolId: "fixture_write",
			integrationId: "fixture",
		};
		await writePolicyFileAtomic(sessionFile, { version: 1, rules: [allow] });
		const loader = createPolicyFileLoader({
			registry,
			repo: { id: "repo:fixture", filePath: repoFile },
			sessionFile,
		});
		const initial = loader.reload();
		assert.equal(initial.failures.length, 0);
		const engine = createAuthorizationEngine(registry, {
			getTrustedRules: () => loader.snapshot.rules,
			getPolicyFailures: () => loader.snapshot.failures,
		});
		const authorizedContext = () => context(registry, { policyVersion: loader.snapshot.version });
		assert.equal(engine.authorize(authorizedContext(), "fixture.write").allowed, true);
		assert.deepEqual(JSON.parse(await readFile(sessionFile, "utf8")).rules, [allow]);
		assert.deepEqual((await readdir(path.dirname(sessionFile))).filter((name) => name.includes(".tmp")), []);

		await writeFile(repoFile, "{not-json\n", "utf8").catch(async () => {
			await mkdir(path.dirname(repoFile), { recursive: true });
			await writeFile(repoFile, "{not-json\n", "utf8");
		});
		const malformed = loader.reload();
		assert.ok(malformed.version > initial.version);
		assert.equal(malformed.failures.length, 1);
		const denied = engine.authorize(authorizedContext(), "fixture.write");
		assert.equal(denied.allowed, false);
		assert.equal(denied.rejection?.code, "policy-invalid");
		assert.match(denied.rejection?.remedy ?? "", /repo.*permissions\.json|permissions\.json.*repo/i);
		assert.ok(denied.matchedRuleIds.includes(malformed.failures[0]!.ruleId));
		assert.ok(denied.matchedRuleIds.includes("rule:session-allow"), "the last valid allow remains auditable");

		await writePolicyFileAtomic(repoFile, { version: 1, rules: [] });
		const recovered = loader.reload();
		assert.ok(recovered.version > malformed.version);
		assert.equal(recovered.failures.length, 0);
		assert.equal(engine.authorize(authorizedContext(), "fixture.write").allowed, true);

		await rm(repoFile);
		await mkdir(repoFile, { recursive: true });
		const unreadable = loader.reload();
		assert.equal(unreadable.failures.length, 1);
		assert.equal(engine.authorize(authorizedContext(), "fixture.write").rejection?.code, "policy-invalid");
	} finally {
		await rm(cwd, { recursive: true, force: true });
	}
});

test("UCE-03 a policy file observed present fails closed when it disappears or becomes unreadable and recovers with a valid file", async () => {
	const cwd = await tempDir("uce-03-disappear-");
	try {
		const { createPolicyFileLoader } = await policyFiles();
		const registry = fixtureRegistry();
		const repoFile = path.join(cwd, ".pi", "permissions.json");
		const freshLoader = createPolicyFileLoader({
			registry,
			repo: { id: "repo:fixture", filePath: repoFile },
		});
		const fresh = freshLoader.reload();
		assert.equal(fresh.failures.length, 0);
		assert.deepEqual(fresh.rules, []);
		const freshEngine = createAuthorizationEngine(registry, {
			getTrustedRules: () => freshLoader.snapshot.rules,
			getPolicyFailures: () => freshLoader.snapshot.failures,
		});
		assert.equal(
			freshEngine.authorize(context(registry), "fixture.write").rejection?.code,
			"approval-required",
			"a never-created policy file must not fail closed",
		);

		await writeJson(repoFile, {
			version: 1,
			rules: [
				{
					id: "rule:deny-fixture-write",
					effect: "deny",
					duration: "persistent",
					capabilityId: "fixture:write",
				},
			],
		});
		const loader = createPolicyFileLoader({
			registry,
			repo: { id: "repo:fixture", filePath: repoFile },
		});
		const observed = loader.reload();
		assert.equal(observed.failures.length, 0);
		const engine = createAuthorizationEngine(registry, {
			getTrustedRules: () => loader.snapshot.rules,
			getPolicyFailures: () => loader.snapshot.failures,
		});
		assert.equal(engine.authorize(context(registry), "fixture.write").rejection?.code, "permission-denied");

		await rm(repoFile);
		const missing = loader.reload();
		assert.equal(missing.failures.length, 1);
		const closed = engine.authorize(context(registry), "fixture.write");
		assert.equal(closed.allowed, false);
		assert.equal(closed.rejection?.code, "policy-invalid");

		await writeJson(repoFile, { version: 1, rules: [] });
		const restored = loader.reload();
		assert.equal(restored.failures.length, 0);
		assert.equal(engine.authorize(context(registry), "fixture.write").rejection?.code, "approval-required");

		await rm(repoFile, { recursive: true, force: true });
		await mkdir(repoFile, { recursive: true });
		const unreadable = loader.reload();
		assert.equal(unreadable.failures.length, 1);
		assert.equal(engine.authorize(context(registry), "fixture.write").rejection?.code, "policy-invalid");

		const sessionFile = path.join(cwd, "session.jsonl.permissions.json");
		await writeJson(sessionFile, { version: 1, rules: [] });
		const sessionLoader = createPolicyFileLoader({
			registry,
			repo: { id: "repo:fixture", filePath: path.join(cwd, "missing-repo", ".pi", "permissions.json") },
			sessionFile,
		});
		assert.equal(sessionLoader.reload().failures.length, 0);
		await rm(sessionFile);
		assert.equal(sessionLoader.reload().failures.length, 1);
	} finally {
		await rm(cwd, { recursive: true, force: true });
	}
});

test("UCE-03 canonical repo identity is shared by linked worktrees and canonical for non-git directories", async () => {
	const cwd = await tempDir("uce-03-repo-identity-");
	try {
		const { resolveRepoPolicyContext } = await policyFiles();
		const main = path.join(cwd, "main");
		const linked = path.join(cwd, "linked");
		await mkdir(main);
		const git = (args: string[], at = main) => execFileSync("git", args, { cwd: at, encoding: "utf8" }).trim();
		git(["init", "-q"]);
		git(["config", "user.email", "uce-03@example.invalid"]);
		git(["config", "user.name", "UCE-03 Fixture"]);
		await writeFile(path.join(main, "README.md"), "fixture\n");
		git(["add", "README.md"]);
		git(["commit", "-qm", "fixture"]);
		git(["worktree", "add", "-q", linked, "-b", "uce-03-linked"]);
		const mainPolicy = resolveRepoPolicyContext(main);
		const linkedPolicy = resolveRepoPolicyContext(linked);
		assert.equal(linkedPolicy.id, mainPolicy.id);
		assert.equal(mainPolicy.id, await realpath(path.join(main, ".git")));
		assert.equal(linkedPolicy.filePath, mainPolicy.filePath);
		assert.equal(mainPolicy.filePath, path.join(await realpath(main), ".pi", "permissions.json"));

		const plain = path.join(cwd, "plain");
		await mkdir(plain);
		const plainPolicy = resolveRepoPolicyContext(plain);
		assert.equal(plainPolicy.id, await realpath(plain));
		assert.equal(plainPolicy.filePath, path.join(await realpath(plain), ".pi", "permissions.json"));
	} finally {
		await rm(cwd, { recursive: true, force: true });
	}
});

test("UCE-03 production policy hooks load exact files, reload denies, recover, and block agent policy writes", async () => {
	const cwd = await tempDir("uce-03-production-");
	try {
		const agentDir = path.join(cwd, "agent");
		const sessionFile = path.join(agentDir, "session.jsonl");
		const sessionPolicy = `${sessionFile}.permissions.json`;
		const repoPolicy = path.join(cwd, ".pi", "permissions.json");
		const repoId = await realpath(cwd);
		const allow = {
			id: "rule:production-session-allow",
			effect: "allow",
			duration: "session",
			operation: "shell:git:push",
			capabilityId: "git:push",
			toolId: "bash",
			integrationId: "git",
			repoId,
		};
		await writeJson(sessionPolicy, { version: 1, rules: [allow] });
		await withEnv({ PI_CODING_AGENT_DIR: agentDir, PI_ALLOW_CAPABILITIES: "*" }, async () => {
			const notifications: string[] = [];
			const policy = createPolicySession({ actor: "parent", consumeOverride: () => true });
			const reconstruct = () =>
				policy.reconstruct({
					cwd,
					ui: { notify: (message: string) => notifications.push(message) },
					sessionManager: {
						getSessionId: () => "session:uce-03-production",
						getSessionFile: () => sessionFile,
						getBranch: () => [],
					},
				} as never);
			reconstruct();
			const headless = { hasUI: false, ui: {} } as never;
			const push = (callId: string) => ({
				toolName: "bash",
				toolCallId: callId,
				input: { command: "git push origin main" },
			});
			assert.equal(await policy.evaluateCapabilities(push("call:initial"), headless), undefined);

			await writeJson(repoPolicy, {
				version: 1,
				rules: [
					{ id: "rule:agent-allow", effect: "allow", duration: "persistent", capabilityId: "git:push" },
					{ id: "rule:production-repo-deny", effect: "deny", duration: "persistent", capabilityId: "git:push" },
				],
			});
			const denied = await policy.evaluateCapabilities(push("call:denied"), headless);
			assert.equal(denied?.block, true);
			assert.match(denied?.reason ?? "", /permission-denied/);
			assert.match(notifications.join("\n"), /allow.*ignored|ignored.*allow/i);
			const denyDecision = policy.getAuthorizationDecisions().findLast(
				(decision) => decision.rejection?.code === "permission-denied",
			);
			assert.ok(denyDecision?.matchedRuleIds.includes("rule:production-repo-deny"));
			assert.ok(denyDecision?.matchedRuleIds.includes("rule:production-session-allow"));
			assert.equal(denyDecision?.matchedRuleIds.includes("rule:agent-allow"), false);

			for (const event of [
				{ toolName: "write", input: { path: repoPolicy, content: "{\"version\":1,\"rules\":[]}" } },
				{ toolName: "edit", input: { path: sessionPolicy, oldText: "deny", newText: "allow" } },
				{ toolName: "bash", input: { command: `rm -f ${JSON.stringify(repoPolicy)}` } },
			]) {
				const blocked = await policy.evaluateInvariants(event);
				assert.equal(blocked?.block, true, JSON.stringify(event));
				assert.match(blocked?.reason ?? "", /policy|permission/i);
			}
			assert.equal(JSON.parse(await readFile(repoPolicy, "utf8")).rules.length, 2);

			await writeFile(sessionPolicy, "{broken\n", "utf8");
			const malformed = await policy.evaluateCapabilities(push("call:malformed"), headless);
			assert.equal(malformed?.block, true);
			assert.match(malformed?.reason ?? "", /policy-invalid/);
			await writeJson(sessionPolicy, { version: 1, rules: [allow] });
			await rm(repoPolicy, { recursive: true, force: true });
			const disappeared = await policy.evaluateCapabilities(push("call:disappeared"), headless);
			assert.equal(disappeared?.block, true);
			assert.match(disappeared?.reason ?? "", /policy-invalid/);
			await writeJson(repoPolicy, { version: 1, rules: [] });
			assert.equal(await policy.evaluateCapabilities(push("call:recovered"), headless), undefined);
		});
	} finally {
		await rm(cwd, { recursive: true, force: true });
	}
});

test("UCE-03 actual parent and worker extension tool_call consumers enforce versioned files", async () => {
	const cwd = await tempDir("uce-03-extension-hooks-");
	try {
		const agentDir = path.join(cwd, "agent");
		const repoPolicy = path.join(cwd, ".pi", "permissions.json");
		const repoId = await realpath(cwd);
		const parentSessionFile = path.join(agentDir, "parent.jsonl");
		const parentPolicy = `${parentSessionFile}.permissions.json`;
		await writeJson(parentPolicy, {
			version: 1,
			rules: [
				{
					id: "rule:parent-file-allow",
					effect: "allow",
					duration: "session",
					operation: "shell:git:push",
					capabilityId: "git:push",
					toolId: "bash",
					integrationId: "git",
					repoId,
				},
			],
		});
		await withEnv({ PI_CODING_AGENT_DIR: agentDir, PI_ALLOW_CAPABILITIES: "*" }, async () => {
			const parent = createFakeHost({
				sessionId: "session:uce-03-parent-hook",
				sessionFile: parentSessionFile,
				cwd,
				hasUI: false,
				trusted: true,
			});
			orchestratorExtension(parent.pi, { role: "parent" });
			await parent.fire("session_start", {});
			await parent.fire("before_agent_start", { prompt: "!direct run the UCE-03 hook fixture" });
			const push = (callId: string) => ({
				toolName: "bash",
				toolCallId: callId,
				input: { command: "git push origin main" },
			});
			assert.equal(await fireToolHook(parent, push("call:parent-allowed")), undefined);

			await writeJson(repoPolicy, {
				version: 1,
				rules: [
					{ id: "rule:repo-cannot-allow", effect: "allow", duration: "persistent", capabilityId: "git:push" },
					{ id: "rule:repo-hook-deny", effect: "deny", duration: "persistent", capabilityId: "git:push" },
				],
			});
			const parentDenied = await fireToolHook(parent, push("call:parent-denied"));
			assert.ok(isBlocked(parentDenied));
			assert.match(parentDenied.reason ?? "", /parent:permission-denied/);
			const parentWrite = await fireToolHook(parent, {
				toolName: "write",
				toolCallId: "call:parent-policy-write",
				input: { path: repoPolicy, content: "{\"version\":1,\"rules\":[]}" },
			});
			assert.ok(isBlocked(parentWrite));
			assert.match(parentWrite.reason ?? "", /Policy file|policy-file|hard-denied/i);

			await withEnv(
				{
					PI_SUBAGENT_CHILD: "1",
					PI_SUBAGENT_RPC: "1",
					PI_SUBAGENT_ROLE: "coder",
					PI_SUBAGENT_CAPABILITIES: "git:push",
				},
				async () => {
					const worker = createFakeHost({
						sessionId: "session:uce-03-worker-hook",
						sessionFile: path.join(agentDir, "worker.jsonl"),
						cwd,
						hasUI: false,
						trusted: true,
					});
					Object.assign(worker.pi, {
						getFlag: () => undefined,
						getActiveTools: () => ["read", "bash", "edit", "write"],
						getThinkingLevel: () => "medium",
						registerMessageRenderer: () => undefined,
						registerEntryRenderer: () => undefined,
					});
					createSubagentExtension()(worker.pi);
					await worker.fire("session_start", {});
					const workerDenied = await fireToolHook(worker, push("call:worker-denied"));
					assert.ok(isBlocked(workerDenied));
					assert.match(workerDenied.reason ?? "", /worker:permission-denied/);
					const workerWrite = await fireToolHook(worker, {
						toolName: "write",
						toolCallId: "call:worker-policy-write",
						parentToolCallId: "call:worker-codemode",
						input: { path: repoPolicy, content: "{\"version\":1,\"rules\":[]}" },
					});
					assert.ok(isBlocked(workerWrite));
					assert.match(workerWrite.reason ?? "", /Policy file|policy-file|hard-denied/i);
				},
			);
		});
	} finally {
		await rm(cwd, { recursive: true, force: true });
	}
});
