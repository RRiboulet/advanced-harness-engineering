import assert from "node:assert/strict";
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	readFileSync,
	readdirSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import * as path from "node:path";
import { test } from "node:test";

import { readDelegationConfig } from "../../orchestrator/delegation.ts";
import { PREFERENCE_DEFINITIONS } from "../../onboarding/constants.ts";
import {
	OnboardingApplyError,
	applyOnboardingPlan,
	buildOnboardingPlan,
	formatReloadGuidance,
	resolveConfigTarget,
} from "../../onboarding/config.ts";
import { createDefaultDraft, sanitizeDraft, hydrateDraft } from "../../onboarding/draft.ts";
import { availableModelGroups, groupModelsByProvider, normalizeRegistryModels } from "../../onboarding/models.ts";
import {
	OnboardingConfigError,
	atomicWriteRaw,
	readJsonObjectSnapshot,
	readRawSnapshot,
	restoreBackup,
} from "../../onboarding/fs-safe.ts";
import { createTempWorkspace, model, readJson, writeJson } from "./onboarding-harness.ts";

function availableGroups(...models: Record<string, unknown>[]) {
	const normalized = normalizeRegistryModels(models);
	return groupModelsByProvider(normalized);
}

test("model discovery is dynamic, grouped by provider, sorted, and rejects malformed entries", () => {
	const groups = availableModelGroups({
		getAvailable: () =>
			[
				model("zeta", "z-model", "Zeta Model"),
				model("alpha", "a-model", "Alpha Model"),
				model("alpha", "a-model", "duplicate"),
				{ provider: "bad" },
				null,
			],
		getProviderDisplayName: (provider) => (provider === "alpha" ? "Alpha Lab" : provider),
	});
	assert.deepEqual(
		groups.map((group) => group.provider),
		["alpha", "zeta"],
	);
	assert.equal(groups[0]!.displayName, "Alpha Lab");
	assert.equal(groups[0]!.models.length, 1);
	assert.equal(groups[0]!.models[0]!.id, "a-model");
	assert.deepEqual(availableModelGroups({ getAvailable: () => { throw new Error("no registry"); } }), []);
	assert.deepEqual(availableModelGroups(undefined), []);
});

test("global onboarding plan previews, applies atomically, creates backups, preserves unrelated settings, and is read by the real delegation reader", () => {
	const ws = createTempWorkspace();
	try {
		writeJson(path.join(ws.agentDir, "settings.json"), {
			packages: ["/keep/me"],
			defaultThinkingLevel: "low",
			customKey: { nested: true },
			notices: { cacheWarnings: true, cacheMisses: false },
		});
		writeJson(path.join(ws.agentDir, "orchestrator-delegation.json"), {
			mode: "warn",
			customTopLevel: 42,
			roles: {
				coder: { thinking: "medium", customRoleField: true },
			},
		});
		const beforeSettings = readFileSync(path.join(ws.agentDir, "settings.json"), "utf8");
		const beforeDelegation = readFileSync(path.join(ws.agentDir, "orchestrator-delegation.json"), "utf8");
		const groups = availableGroups(
			model("anthropic", "claude-test", "Claude Test"),
			model("openai", "gpt-test", "GPT Test"),
		);
		const draft = createDefaultDraft();
		draft.scope = "global";
		draft.model = { kind: "model", provider: "anthropic", model: "claude-test" };
		draft.thinking = "high";
		draft.preferences = { "codemode.mode": "on", "notices.cacheMisses": true };
		draft.delegationMode = "enforce";
		draft.roles = {
			explore: { model: { kind: "inherit" } },
			coder: {
				model: { kind: "model", provider: "openai", model: "gpt-test" },
				thinking: "low",
				enabled: false,
				tools: ["read", "bash"],
			},
			reviewer: { model: { kind: "inherit" }, enabled: false },
			"security-reviewer": { thinking: "medium" },
		};

		const plan = buildOnboardingPlan(draft, {
			cwd: ws.cwd,
			agentDir: ws.agentDir,
			trusted: true,
			availableModels: groups,
		});
		assert.equal(plan.ok, true, plan.errors.join("\n"));
		assert.equal(plan.writes.length, 2);
		assert.ok(plan.lines.some((line) => line.includes("global agent dir")));
		assert.ok(plan.lines.some((line) => line.includes("default model")));
		assert.ok(plan.lines.some((line) => line.includes("role coder")));
		assert.ok(!plan.lines.join("\n").includes("sk-"), "preview never includes secrets");
		// Preview itself wrote nothing.
		assert.equal(readFileSync(path.join(ws.agentDir, "settings.json"), "utf8"), beforeSettings);

		const applied = applyOnboardingPlan(plan, { agentDir: ws.agentDir, now: new Date("2026-01-02T03:04:05Z") });
		assert.equal(applied.written.length, 2);
		assert.equal(applied.backups.length, 2);
		for (const backup of applied.backups) {
			assert.equal(lstatSync(backup).mode & 0o777, 0o600);
			assert.ok(readFileSync(backup, "utf8").length > 0);
		}
		const settings = readJson(path.join(ws.agentDir, "settings.json"));
		assert.equal(settings.defaultProvider, "anthropic");
		assert.equal(settings.defaultModel, "claude-test");
		assert.equal(settings.defaultThinkingLevel, "high");
		assert.deepEqual(settings.packages, ["/keep/me"]);
		assert.deepEqual(settings.customKey, { nested: true });
		assert.deepEqual(settings.codemode, { mode: "on" });
		assert.deepEqual(settings.notices, { cacheWarnings: true, cacheMisses: true });
		assert.equal(settings.defaultProjectTrust, undefined, "security-sensitive defaults are never changed");

		const delegationDoc = readJson(path.join(ws.agentDir, "orchestrator-delegation.json"));
		assert.equal(delegationDoc.mode, "enforce");
		assert.equal(delegationDoc.customTopLevel, 42);
		const roles = delegationDoc.roles as Record<string, Record<string, unknown>>;
		assert.equal(roles.explore!.inheritModel, true);
		assert.equal(roles.coder!.inheritModel, false);
		assert.equal(roles.coder!.provider, "openai");
		assert.equal(roles.coder!.model, "gpt-test");
		assert.equal(roles.coder!.thinking, "low");
		assert.equal(roles.coder!.enabled, false);
		assert.deepEqual(roles.coder!.tools, ["read", "bash"]);
		assert.equal(roles.coder!.customRoleField, true);
		assert.equal(roles.reviewer!.inheritModel, true);
		assert.equal(roles.reviewer!.enabled, false);
		assert.equal(roles["security-reviewer"]!.thinking, "medium");
		assert.ok(existsSync(path.join(ws.agentDir, "onboarding-backups")));
		assert.equal(readdirSync(path.join(ws.agentDir, "onboarding-backups")).length, 1);

		// Real delegation reader sees the written file.
		const effective = readDelegationConfig(ws.cwd, { agentDir: ws.agentDir, env: {} });
		assert.deepEqual(effective.warnings, []);
		assert.equal(effective.config.mode, "enforce");
		assert.equal(Object.keys(effective.config.roles).length, 6);
		assert.equal(effective.config.roles.coder!.inheritModel, false);
		assert.equal(effective.config.roles.coder!.provider, "openai");
		assert.equal(effective.config.roles.coder!.model, "gpt-test");
		assert.equal(effective.config.roles.coder!.thinking, "low");
		assert.equal(effective.config.roles.coder!.enabled, false);
		assert.deepEqual(effective.config.roles.coder!.tools, ["read", "bash"]);
		assert.equal(effective.config.roles.explore!.inheritModel, true);
		assert.equal(effective.config.roles.explore!.provider, undefined);
		assert.equal(effective.config.roles.reviewer!.inheritModel, true);
		assert.equal(effective.config.roles.reviewer!.enabled, false);
		// Every other built-in role still inherits the parent model by default.
		for (const role of ["research", "oracle", "reviewer", "security-reviewer"] as const) {
			assert.equal(effective.config.roles[role]!.inheritModel, true, `${role} inherits`);
			assert.equal(effective.config.roles[role]!.provider, undefined);
		}
		assert.equal(effective.config.roles["security-reviewer"]!.thinking, "medium");

		const guidance = formatReloadGuidance(plan.target!);
		assert.match(guidance, /untrusted projects ignore project files/);
		assert.match(guidance, /\/reload/);
	} finally {
		ws.cleanup();
	}
});

test("project scope writes explicit trusted overrides, preserves orchestrator gate keys, leaves global untouched, and reader respects trust", () => {
	const ws = createTempWorkspace();
	try {
		writeJson(path.join(ws.agentDir, "settings.json"), { defaultProvider: "global", defaultModel: "global-model" });
		writeJson(path.join(ws.agentDir, "orchestrator-delegation.json"), {
			mode: "off",
			roles: { coder: { provider: "global", model: "global-coder", thinking: "low" } },
		});
		const globalSettingsBefore = readFileSync(path.join(ws.agentDir, "settings.json"), "utf8");
		const globalDelegationBefore = readFileSync(path.join(ws.agentDir, "orchestrator-delegation.json"), "utf8");

		const projectPi = path.join(ws.cwd, ".pi");
		writeJson(path.join(projectPi, "settings.json"), {
			theme: "dark",
			notices: { cacheWarnings: true },
		});
		writeJson(path.join(projectPi, "orchestrator.json"), {
			version: 1,
			block: { openTodos: true },
			workspace: { lockScope: "repo" },
			customGateNote: "keep",
			delegation: {
				mode: "off",
				roles: { coder: { provider: "old", model: "old", thinking: "low" } },
			},
		});
		const groups = availableGroups(model("anthropic", "claude-test", "Claude Test"));
		const draft = createDefaultDraft();
		draft.scope = "project";
		draft.model = { kind: "model", provider: "anthropic", model: "claude-test" };
		draft.thinking = "max";
		draft.preferences = { "codemode.mode": "on" };
		draft.delegationMode = "warn";
		draft.roles = {
			coder: { model: { kind: "inherit" } },
			explore: {
				model: { kind: "model", provider: "anthropic", model: "claude-test" },
				thinking: "high",
				enabled: true,
				tools: ["read", "grep", "bash"],
			},
			oracle: { enabled: false },
		};

		const trustedTarget = resolveConfigTarget({
			scope: "project",
			cwd: ws.cwd,
			agentDir: ws.agentDir,
			trusted: true,
		});
		assert.equal(trustedTarget.delegationSection, "delegation");
		assert.throws(
			() => resolveConfigTarget({ scope: "project", cwd: ws.cwd, agentDir: ws.agentDir, trusted: false }),
			/trusted project/,
		);

		const plan = buildOnboardingPlan(draft, {
			cwd: ws.cwd,
			agentDir: ws.agentDir,
			trusted: true,
			availableModels: groups,
		});
		assert.equal(plan.ok, true, plan.errors.join("\n"));
		assert.deepEqual(
			plan.writes.map((write) => write.path).sort(),
			[path.join(projectPi, "orchestrator.json"), path.join(projectPi, "settings.json")].sort(),
		);
		const applied = applyOnboardingPlan(plan, { agentDir: ws.agentDir, trusted: true });
		assert.equal(applied.written.length, 2);

		// Global files are byte-for-byte untouched.
		assert.equal(readFileSync(path.join(ws.agentDir, "settings.json"), "utf8"), globalSettingsBefore);
		assert.equal(readFileSync(path.join(ws.agentDir, "orchestrator-delegation.json"), "utf8"), globalDelegationBefore);

		const projectSettings = readJson(path.join(projectPi, "settings.json"));
		assert.equal(projectSettings.theme, "dark");
		assert.equal(projectSettings.defaultProvider, "anthropic");
		assert.equal(projectSettings.defaultModel, "claude-test");
		assert.equal(projectSettings.defaultThinkingLevel, "max");
		assert.deepEqual(projectSettings.notices, { cacheWarnings: true });
		assert.deepEqual(projectSettings.codemode, { mode: "on" });

		const projectGate = readJson(path.join(projectPi, "orchestrator.json"));
		assert.deepEqual(projectGate.block, { openTodos: true });
		assert.deepEqual(projectGate.workspace, { lockScope: "repo" });
		assert.equal(projectGate.customGateNote, "keep");
		assert.equal(projectGate.version, 1);
		const delegationSection = projectGate.delegation as Record<string, unknown>;
		assert.equal(delegationSection.mode, "warn");
		const projectRoles = delegationSection.roles as Record<string, Record<string, unknown>>;
		assert.equal(projectRoles.coder!.inheritModel, true);
		assert.equal(projectRoles.coder!.provider, undefined);
		assert.equal(projectRoles.coder!.model, undefined);
		assert.equal(projectRoles.explore!.provider, "anthropic");
		assert.equal(projectRoles.explore!.thinking, "high");
		assert.deepEqual(projectRoles.explore!.tools, ["read", "grep", "bash"]);
		assert.equal(projectRoles.oracle!.enabled, false);

		const trustedRead = readDelegationConfig(ws.cwd, { agentDir: ws.agentDir, trusted: true, env: {} });
		assert.equal(trustedRead.config.mode, "warn");
		assert.equal(trustedRead.config.roles.coder!.inheritModel, true);
		assert.equal(trustedRead.config.roles.coder!.provider, undefined);
		assert.equal(trustedRead.config.roles.explore!.provider, "anthropic");
		assert.equal(trustedRead.config.roles.explore!.thinking, "high");
		assert.equal(trustedRead.config.roles.oracle!.enabled, false);
		// Project custom unrelated keys remain in the file.
		assert.equal(projectGate.version, 1);

		const untrustedRead = readDelegationConfig(ws.cwd, { agentDir: ws.agentDir, trusted: false, env: {} });
		assert.equal(untrustedRead.config.mode, "off");
		assert.equal(untrustedRead.config.roles.coder!.provider, "global");
		assert.equal(untrustedRead.config.roles.coder!.model, "global-coder");
		assert.equal(untrustedRead.config.roles.explore!.provider, undefined);

		// Untrusted plan is refused.
		const untrustedPlan = buildOnboardingPlan(draft, {
			cwd: ws.cwd,
			agentDir: ws.agentDir,
			trusted: false,
			availableModels: groups,
		});
		assert.equal(untrustedPlan.ok, false);
		assert.match(untrustedPlan.errors.join("\n"), /trusted project/);
	} finally {
		ws.cleanup();
	}
});

test("configuration refusals: invalid JSON, invalid types, symlinks, untrusted, stale, unavailable models, and read-only tool constraints", () => {
	const ws = createTempWorkspace();
	try {
		const groups = availableGroups(model("anthropic", "claude-test", "Claude Test"));
		const baseDraft = createDefaultDraft();
		baseDraft.model = { kind: "model", provider: "anthropic", model: "claude-test" };
		const opts = { cwd: ws.cwd, agentDir: ws.agentDir, trusted: true, availableModels: groups };

		// Invalid JSON.
		writeFileSync(path.join(ws.agentDir, "settings.json"), "{not json", "utf8");
		let plan = buildOnboardingPlan(baseDraft, opts);
		assert.equal(plan.ok, false);
		assert.match(plan.errors.join("\n"), /Invalid JSON/);
		assert.equal(plan.writes.length, 0);

		// Invalid known setting type.
		writeJson(path.join(ws.agentDir, "settings.json"), { notices: { cacheMisses: "yes" } });
		plan = buildOnboardingPlan(baseDraft, opts);
		assert.equal(plan.ok, false);
		assert.match(plan.errors.join("\n"), /notices\.cacheMisses must be a boolean/);

		// Symlink target config file.
		const outside = path.join(ws.root, "outside-settings.json");
		writeJson(outside, { defaultProvider: "outside" });
		rmSync(path.join(ws.agentDir, "settings.json"));
		symlinkSync(outside, path.join(ws.agentDir, "settings.json"));
		plan = buildOnboardingPlan(baseDraft, opts);
		assert.equal(plan.ok, false);
		assert.match(plan.errors.join("\n"), /symbolic link/);
		rmSync(path.join(ws.agentDir, "settings.json"));

		// Symlinked project directory.
		writeJson(path.join(ws.agentDir, "settings.json"), {});
		const realProjectPi = path.join(ws.root, "real-pi");
		mkdirSync(realProjectPi, { recursive: true });
		symlinkSync(realProjectPi, path.join(ws.cwd, ".pi"));
		const projectDraft = createDefaultDraft();
		projectDraft.scope = "project";
		projectDraft.model = { kind: "model", provider: "anthropic", model: "claude-test" };
		plan = buildOnboardingPlan(projectDraft, opts);
		assert.equal(plan.ok, false);
		assert.match(plan.errors.join("\n"), /symbolic link/);
		rmSync(path.join(ws.cwd, ".pi"));

		// Model selected that is not in the currently available registry.
		const badModelDraft = createDefaultDraft();
		badModelDraft.model = { kind: "model", provider: "anthropic", model: "missing-model" };
		plan = buildOnboardingPlan(badModelDraft, opts);
		assert.equal(plan.ok, false);
		assert.match(plan.errors.join("\n"), /not in the currently available model registry/);

		// Read-only role cannot receive write/edit tools.
		const badRoleDraft = createDefaultDraft();
		badRoleDraft.roles = { explore: { tools: ["read", "write"] } };
		plan = buildOnboardingPlan(badRoleDraft, opts);
		assert.equal(plan.ok, false);
		assert.match(plan.errors.join("\n"), /read-only; disallowed tool/);

		// Existing invalid role thinking is refused.
		writeJson(path.join(ws.agentDir, "orchestrator-delegation.json"), {
			roles: { coder: { thinking: "bogus" } },
		});
		plan = buildOnboardingPlan(baseDraft, opts);
		assert.equal(plan.ok, false);
		assert.match(plan.errors.join("\n"), /thinking must be one of/);

		// Stale write: prepare, then change the file before apply.
		writeJson(path.join(ws.agentDir, "orchestrator-delegation.json"), { mode: "warn" });
		plan = buildOnboardingPlan(baseDraft, opts);
		assert.equal(plan.ok, true, plan.errors.join("\n"));
		writeJson(path.join(ws.agentDir, "settings.json"), { changedOnDisk: true });
		assert.throws(
			() => applyOnboardingPlan(plan, { agentDir: ws.agentDir }),
			(error: unknown) => error instanceof OnboardingConfigError && error.code === "stale",
		);
		assert.deepEqual(readJson(path.join(ws.agentDir, "settings.json")), { changedOnDisk: true });

		// No-change plan applies nothing.
		const noChangeDraft = createDefaultDraft();
		const noChangePlan = buildOnboardingPlan(noChangeDraft, opts);
		assert.equal(noChangePlan.ok, true);
		assert.equal(noChangePlan.writes.length, 0);
		assert.ok(noChangePlan.lines.includes("No configuration changes."));
		assert.deepEqual(applyOnboardingPlan(noChangePlan, { agentDir: ws.agentDir }), { written: [], backups: [] });
	} finally {
		ws.cleanup();
	}
});

test("draft sanitization strips unknown/secret-like fields and hydrates safely", () => {
	const draft = createDefaultDraft();
	draft.mode = "advanced";
	draft.scope = "global";
	draft.model = { kind: "model", provider: "p", model: "m" };
	draft.preferences = { "codemode.mode": "on", "not.a.real.setting": "secret-value" as never };
	const raw = {
		...draft,
		secretToken: "ghp_shouldnotpersist",
		roles: {
			coder: { thinking: "high", apiKey: "sk-secret" },
			__proto__: { enabled: false },
		},
		integrationResults: {
			brave: { status: "configured", summary: "BRAVE_API_KEY is present", detail: "never the value" },
			evil: { status: "configured", summary: "x" },
		},
	};
	const sanitized = sanitizeDraft(raw);
	const serialized = JSON.stringify(sanitized);
	assert.ok(!serialized.includes("ghp_shouldnotpersist"));
	assert.ok(!serialized.includes("sk-secret"));
	assert.ok(!serialized.includes("secret-value"));
	assert.ok(!serialized.includes("evil"));
	assert.equal((sanitized.preferences as Record<string, unknown>)["codemode.mode"], "on");
	const hydrated = hydrateDraft(sanitized);
	assert.equal(hydrated.mode, "advanced");
	assert.equal(hydrated.model.kind, "model");
	assert.equal(hydrated.roles.coder?.thinking, "high");
	assert.equal(hydrated.integrationResults.brave?.status, "configured");
});

test("explicit delegation path and environment masking are resolved and reported without mutating environment", () => {
	const ws = createTempWorkspace();
	try {
		const altAgent = path.join(ws.root, "alternate-agent");
		mkdirSync(altAgent, { recursive: true });
		const envAgentTarget = resolveConfigTarget({
			scope: "global",
			cwd: ws.cwd,
			trusted: false,
			env: { PI_CODING_AGENT_DIR: altAgent },
		});
		assert.equal(envAgentTarget.agentDir, altAgent);
		assert.equal(envAgentTarget.settingsPath, path.join(altAgent, "settings.json"));

		const explicitPath = path.join(ws.root, "custom", "delegation.json");
		writeJson(path.join(altAgent, "settings.json"), {});
		writeJson(explicitPath, { mode: "warn", roles: { coder: { thinking: "low" } } });
		const env = {
			PI_CODING_AGENT_DIR: altAgent,
			PI_ORCHESTRATOR_DELEGATION_CONFIG: explicitPath,
			PI_ORCHESTRATOR_DELEGATION: "off",
		};
		const envSnapshot = JSON.stringify(env);
		const draft = createDefaultDraft();
		draft.delegationMode = "enforce";
		draft.roles = { coder: { thinking: "high", enabled: false } };
		const plan = buildOnboardingPlan(draft, {
			cwd: ws.cwd,
			agentDir: altAgent,
			trusted: false,
			env,
		});
		assert.equal(plan.ok, true, plan.errors.join("\n"));
		assert.equal(plan.target!.delegationPath, explicitPath);
		assert.equal(plan.target!.delegationPathExplicit, true);
		assert.ok(plan.lines.some((line) => line.includes("PI_ORCHESTRATOR_DELEGATION_CONFIG selects global delegation target")));
		assert.ok(plan.lines.includes(`File: ${explicitPath}`));
		assert.ok(plan.lines.some((line) => line.includes("PI_ORCHESTRATOR_DELEGATION overrides") && line.includes("not modified")));

		// Changing the selected path between preview and apply is refused.
		const otherPath = path.join(ws.root, "other", "delegation.json");
		assert.throws(
			() =>
				applyOnboardingPlan(plan, {
					agentDir: altAgent,
					env: { ...env, PI_ORCHESTRATOR_DELEGATION_CONFIG: otherPath },
				}),
			(error: unknown) => error instanceof OnboardingConfigError && error.code === "stale-target",
		);
		assert.equal(existsSync(otherPath), false);

		const applied = applyOnboardingPlan(plan, { agentDir: altAgent, env });
		assert.deepEqual(applied.written, [explicitPath]);
		assert.equal(existsSync(path.join(altAgent, "orchestrator-delegation.json")), false);
		const written = readJson(explicitPath);
		assert.equal(written.mode, "enforce");
		const roles = written.roles as Record<string, Record<string, unknown>>;
		assert.equal(roles.coder!.thinking, "high");
		assert.equal(roles.coder!.enabled, false);

		// Real reader reads the explicit path; the environment mode masks the file mode.
		const effective = readDelegationConfig(ws.cwd, {
			agentDir: altAgent,
			trusted: false,
			env: { PI_ORCHESTRATOR_DELEGATION_CONFIG: explicitPath },
		});
		assert.deepEqual(effective.warnings, []);
		assert.equal(effective.config.mode, "enforce");
		assert.equal(effective.config.roles.coder!.thinking, "high");
		assert.equal(effective.config.roles.coder!.enabled, false);
		const masked = readDelegationConfig(ws.cwd, {
			agentDir: altAgent,
			trusted: false,
			env,
		});
		assert.equal(masked.config.mode, "off");
		assert.equal(JSON.stringify(env), envSnapshot, "environment is never edited");

		// Repeat apply is a converged no-op.
		assert.deepEqual(applyOnboardingPlan(plan, { agentDir: altAgent, env }), { written: [], backups: [] });

		// A symlinked explicit delegation target is refused.
		const outside = path.join(ws.root, "outside-delegation.json");
		writeJson(outside, { mode: "off" });
		rmSync(explicitPath);
		symlinkSync(outside, explicitPath);
		const symlinkPlan = buildOnboardingPlan(draft, { cwd: ws.cwd, agentDir: altAgent, trusted: false, env });
		assert.equal(symlinkPlan.ok, false);
		assert.match(symlinkPlan.errors.join("\n"), /symbolic link/);
	} finally {
		ws.cleanup();
	}
});

test("project trust is revalidated at write time and concurrent second-file changes abort before any write", () => {
	const ws = createTempWorkspace();
	try {
		const projectPi = path.join(ws.cwd, ".pi");
		writeJson(path.join(projectPi, "settings.json"), { theme: "dark" });
		writeJson(path.join(projectPi, "orchestrator.json"), {
			version: 1,
			block: { openTodos: true },
			delegation: { mode: "warn" },
		});
		const groups = availableGroups(model("anthropic", "claude-test", "Claude Test"));
		const draft = createDefaultDraft();
		draft.scope = "project";
		draft.model = { kind: "model", provider: "anthropic", model: "claude-test" };
		draft.delegationMode = "enforce";
		const plan = buildOnboardingPlan(draft, {
			cwd: ws.cwd,
			agentDir: ws.agentDir,
			trusted: true,
			availableModels: groups,
		});
		assert.equal(plan.ok, true, plan.errors.join("\n"));
		assert.equal(plan.writes.length, 2);
		const settingsBefore = readFileSync(path.join(projectPi, "settings.json"), "utf8");
		const orchestratorBefore = readFileSync(path.join(projectPi, "orchestrator.json"), "utf8");

		// Trust omitted or revoked after preview refuses the project write.
		assert.throws(
			() => applyOnboardingPlan(plan, { agentDir: ws.agentDir }),
			(error: unknown) => error instanceof OnboardingConfigError && error.code === "untrusted",
		);
		assert.throws(
			() => applyOnboardingPlan(plan, { agentDir: ws.agentDir, trusted: false }),
			(error: unknown) => error instanceof OnboardingConfigError && error.code === "untrusted",
		);
		assert.equal(readFileSync(path.join(projectPi, "settings.json"), "utf8"), settingsBefore);
		assert.equal(readFileSync(path.join(projectPi, "orchestrator.json"), "utf8"), orchestratorBefore);

		// Concurrent edit of the second target aborts before writing the first.
		writeJson(path.join(projectPi, "orchestrator.json"), {
			version: 1,
			block: { openTodos: true },
			delegation: { mode: "warn" },
			concurrentEdit: true,
		});
		const concurrentBefore = readFileSync(path.join(projectPi, "orchestrator.json"), "utf8");
		assert.throws(
			() => applyOnboardingPlan(plan, { agentDir: ws.agentDir, trusted: true }),
			(error: unknown) => error instanceof OnboardingConfigError && error.code === "stale",
		);
		assert.equal(readFileSync(path.join(projectPi, "settings.json"), "utf8"), settingsBefore);
		assert.equal(readFileSync(path.join(projectPi, "orchestrator.json"), "utf8"), concurrentBefore);
		assert.equal(existsSync(path.join(ws.agentDir, "onboarding-backups")), false);
	} finally {
		ws.cleanup();
	}
});

test("second-write backup failure rolls back, reports recovery, retries converge, backups restore, and repeat apply is a no-op", () => {
	const ws = createTempWorkspace();
	try {
		const settingsPath = path.join(ws.agentDir, "settings.json");
		const delegationPath = path.join(ws.agentDir, "orchestrator-delegation.json");
		writeJson(settingsPath, { defaultThinkingLevel: "low", keep: { nested: true } });
		writeJson(delegationPath, { mode: "warn", roles: { coder: { thinking: "low", custom: true } } });
		const settingsBefore = readFileSync(settingsPath, "utf8");
		const delegationBefore = readFileSync(delegationPath, "utf8");
		const draft = createDefaultDraft();
		draft.thinking = "high";
		draft.delegationMode = "enforce";
		draft.roles = { coder: { thinking: "medium", enabled: false } };
		const opts = { cwd: ws.cwd, agentDir: ws.agentDir, trusted: true };
		const plan = buildOnboardingPlan(draft, opts);
		assert.equal(plan.ok, true, plan.errors.join("\n"));
		assert.deepEqual(
			plan.writes.map((write) => write.path),
			[settingsPath, delegationPath],
		);

		// Inject a backup failure for the second file after the first was written.
		const faultDir = path.join(ws.root, "fault-backups");
		mkdirSync(faultDir, { recursive: true });
		writeFileSync(path.join(faultDir, "1-orchestrator-delegation.json"), "occupied", "utf8");
		let failure: unknown;
		try {
			applyOnboardingPlan(plan, {
				agentDir: ws.agentDir,
				backupDir: faultDir,
				now: new Date("2026-01-02T03:04:05Z"),
			});
		} catch (error) {
			failure = error;
		}
		assert.ok(failure instanceof OnboardingApplyError);
		assert.equal(failure.code, "backup-failed");
		assert.equal(failure.details.failedPath, delegationPath);
		assert.deepEqual(failure.details.completedWrites, [settingsPath]);
		assert.equal(failure.details.rollback.length, 1);
		assert.equal(failure.details.rollback[0]!.ok, true);
		assert.ok(failure.details.rollback[0]!.restoredFrom?.endsWith("0-settings.json"));
		assert.ok(failure.details.backups.some((backup) => backup.endsWith("0-settings.json")));
		assert.match(failure.message, /Completed writes:/);
		assert.match(failure.message, /Rollback:/);
		assert.match(failure.message, /Backups:/);
		assert.match(failure.message, /retry/i);
		assert.equal(readFileSync(settingsPath, "utf8"), settingsBefore, "first file rolled back");
		assert.equal(readFileSync(delegationPath, "utf8"), delegationBefore, "second file untouched");

		const settingsBackup = failure.details.backups[0]!;
		assert.equal(lstatSync(settingsBackup).mode & 0o777, 0o600);
		assert.equal(lstatSync(path.dirname(settingsBackup)).mode & 0o777, 0o700);
		assert.equal(readFileSync(settingsBackup, "utf8"), settingsBefore);

		// Retry with a clean backup dir converges to exactly the planned writes.
		const retryDir = path.join(ws.root, "retry-backups");
		const applied = applyOnboardingPlan(plan, { agentDir: ws.agentDir, backupDir: retryDir });
		assert.deepEqual(applied.written, [settingsPath, delegationPath]);
		assert.equal(applied.backups.length, 2);
		for (const backup of applied.backups) {
			assert.equal(lstatSync(backup).mode & 0o777, 0o600);
			assert.equal(lstatSync(path.dirname(backup)).mode & 0o777, 0o700);
		}
		const effective = readDelegationConfig(ws.cwd, { agentDir: ws.agentDir, env: {} });
		assert.equal(effective.config.mode, "enforce");
		assert.equal(effective.config.roles.coder!.thinking, "medium");
		assert.equal(effective.config.roles.coder!.enabled, false);

		// Repeating the same plan converges with no rewrite and no new backup.
		const afterSettings = readFileSync(settingsPath, "utf8");
		const afterDelegation = readFileSync(delegationPath, "utf8");
		const backupDirEntries = readdirSync(retryDir).sort();
		assert.deepEqual(applyOnboardingPlan(plan, { agentDir: ws.agentDir, backupDir: retryDir }), {
			written: [],
			backups: [],
		});
		assert.equal(readFileSync(settingsPath, "utf8"), afterSettings);
		assert.equal(readFileSync(delegationPath, "utf8"), afterDelegation);
		assert.deepEqual(readdirSync(retryDir).sort(), backupDirEntries);

		// A fresh preview of the same draft is a no-op.
		const noOpPlan = buildOnboardingPlan(draft, opts);
		assert.equal(noOpPlan.ok, true, noOpPlan.errors.join("\n"));
		assert.equal(noOpPlan.writes.length, 0);
		assert.ok(noOpPlan.lines.includes("No configuration changes."));
		assert.deepEqual(applyOnboardingPlan(noOpPlan, { agentDir: ws.agentDir }), { written: [], backups: [] });

		// Backup restoration recovers the original bytes for the real reader.
		const delegationBackup = applied.backups.find((backup) => backup.endsWith("orchestrator-delegation.json"));
		assert.ok(delegationBackup);
		restoreBackup(delegationBackup, delegationPath, { root: ws.agentDir });
		assert.equal(readFileSync(delegationPath, "utf8"), delegationBefore);
		const restored = readDelegationConfig(ws.cwd, { agentDir: ws.agentDir, env: {} });
		assert.equal(restored.config.mode, "warn");
		assert.equal(restored.config.roles.coder!.thinking, "low");
		assert.equal(restored.config.roles.coder!.custom, undefined);
	} finally {
		ws.cleanup();
	}
});

test("previews are redacted, distinguish additions from replacements, and redact persisted integration text", () => {
	const ws = createTempWorkspace();
	try {
		writeJson(path.join(ws.agentDir, "settings.json"), {
			defaultThinkingLevel: "low",
			unrelatedSecret: { token: "sk-live-secret-value-123" },
			other: "ghp_abcdefghijklmnopqrst",
		});
		writeJson(path.join(ws.agentDir, "orchestrator-delegation.json"), {
			mode: "warn",
			unrelated: "github_pat_abcdefghijklmnopqrstuvwxyz",
		});
		const groups = availableGroups(model("anthropic", "claude-test", "Claude Test"));
		const draft = createDefaultDraft();
		draft.model = { kind: "model", provider: "anthropic", model: "claude-test" };
		draft.thinking = "high";
		draft.delegationMode = "enforce";
		const plan = buildOnboardingPlan(draft, {
			cwd: ws.cwd,
			agentDir: ws.agentDir,
			trusted: true,
			availableModels: groups,
		});
		assert.equal(plan.ok, true, plan.errors.join("\n"));
		const preview = plan.lines.join("\n");
		assert.ok(!preview.includes("sk-live-secret-value-123"));
		assert.ok(!preview.includes("ghp_abcdefghijklmnopqrst"));
		assert.ok(!preview.includes("github_pat_abcdefghijklmnopqrstuvwxyz"));
		assert.match(preview, /default model \(add\)/);
		assert.match(preview, /default thinking level \(replace\)/);

		const sanitized = sanitizeDraft({
			...createDefaultDraft(),
			integrationResults: {
				brave: {
					status: "configured",
					summary: "token ghp_abcdefghijklmnopqrst leaked",
					detail: "Authorization: Bearer abcdefghijk12345",
				},
			},
		});
		const serialized = JSON.stringify(sanitized);
		assert.ok(!serialized.includes("ghp_abcdefghijklmnopqrst"));
		assert.ok(!serialized.includes("Bearer abcdefghijk12345"));
		assert.ok(serialized.includes("[redacted]"));
		const safe = sanitizeDraft({
			...createDefaultDraft(),
			integrationResults: {
				brave: {
					status: "configured",
					summary: "BRAVE_API_KEY is present in the environment",
					detail: "No value shown.",
				},
			},
		});
		assert.ok(JSON.stringify(safe).includes("BRAVE_API_KEY is present in the environment"));
	} finally {
		ws.cleanup();
	}
});

test("explicit global delegation targets refuse project-owned, project .pi, reserved profile, and backup destinations", () => {
	const ws = createTempWorkspace();
	try {
		const draft = createDefaultDraft();
		draft.delegationMode = "warn";

		const rejectedProjectTargets = [
			path.join(ws.cwd, ".pi", "orchestrator.json"),
			path.join(ws.cwd, "nested", "delegation.json"),
			path.join(ws.root, "other-project", ".pi", "orchestrator.json"),
		];
		for (const target of rejectedProjectTargets) {
			for (const trusted of [false, true]) {
				assert.throws(
					() =>
						resolveConfigTarget({
							scope: "global",
							cwd: ws.cwd,
							agentDir: ws.agentDir,
							trusted,
							env: { PI_ORCHESTRATOR_DELEGATION_CONFIG: target },
						}),
					(error: unknown) => error instanceof OnboardingConfigError && error.code === "invalid-path",
					`global target ${target} (trusted=${trusted}) must be refused`,
				);
			}
			const plan = buildOnboardingPlan(draft, {
				cwd: ws.cwd,
				agentDir: ws.agentDir,
				trusted: true,
				env: { PI_ORCHESTRATOR_DELEGATION_CONFIG: target },
			});
			assert.equal(plan.ok, false);
			assert.match(plan.errors.join("\n"), /global delegation cannot|project configuration directory/);
			assert.equal(existsSync(target), false);
		}

		for (const reserved of ["settings.json", "mcp.json", "onboarding.json", "orchestrator.json"]) {
			const target = path.join(ws.agentDir, reserved);
			assert.throws(
				() =>
					resolveConfigTarget({
						scope: "global",
						cwd: ws.cwd,
						agentDir: ws.agentDir,
						trusted: false,
						env: { PI_ORCHESTRATOR_DELEGATION_CONFIG: target },
					}),
				(error: unknown) => error instanceof OnboardingConfigError && error.code === "invalid-path",
				`reserved profile target ${reserved} must be refused`,
			);
		}
		const backupTarget = path.join(ws.agentDir, "onboarding-backups", "delegation.json");
		assert.throws(
			() =>
				resolveConfigTarget({
					scope: "global",
					cwd: ws.cwd,
					agentDir: ws.agentDir,
					trusted: false,
					env: { PI_ORCHESTRATOR_DELEGATION_CONFIG: backupTarget },
				}),
			(error: unknown) => error instanceof OnboardingConfigError && error.code === "invalid-path",
		);

		// A symlinked ancestor outside the repository cannot redirect a global
		// write back into the project or onto reserved profile files.
		const projectLink = path.join(ws.root, "link-into-project");
		symlinkSync(ws.cwd, projectLink);
		assert.throws(
			() =>
				resolveConfigTarget({
					scope: "global",
					cwd: ws.cwd,
					agentDir: ws.agentDir,
					trusted: false,
					env: {
						PI_ORCHESTRATOR_DELEGATION_CONFIG: path.join(
							projectLink,
							".pi",
							"orchestrator.json",
						),
					},
				}),
			(error: unknown) => error instanceof OnboardingConfigError && error.code === "invalid-path",
		);
		const agentLink = path.join(ws.root, "link-into-agent");
		symlinkSync(ws.agentDir, agentLink);
		assert.throws(
			() =>
				resolveConfigTarget({
					scope: "global",
					cwd: ws.cwd,
					agentDir: ws.agentDir,
					trusted: false,
					env: {
						PI_ORCHESTRATOR_DELEGATION_CONFIG: path.join(agentLink, "settings.json"),
					},
				}),
			(error: unknown) => error instanceof OnboardingConfigError && error.code === "invalid-path",
		);

		const allowed = path.join(ws.root, "external", "delegation.json");
		const target = resolveConfigTarget({
			scope: "global",
			cwd: ws.cwd,
			agentDir: ws.agentDir,
			trusted: false,
			env: { PI_ORCHESTRATOR_DELEGATION_CONFIG: allowed },
		});
		assert.equal(target.delegationPath, allowed);
	} finally {
		ws.cleanup();
	}
});

test("empty role tools selections are refused instead of previewing (none) and restoring reader defaults", () => {
	const ws = createTempWorkspace();
	try {
		writeJson(path.join(ws.agentDir, "settings.json"), {});
		writeJson(path.join(ws.agentDir, "orchestrator-delegation.json"), { mode: "warn" });
		const beforeDelegation = readFileSync(path.join(ws.agentDir, "orchestrator-delegation.json"), "utf8");
		const draft = createDefaultDraft();
		draft.delegationMode = "enforce";
		draft.roles = {
			coder: { tools: [] },
			explore: { tools: [" ", "", "  "] },
		};
		const plan = buildOnboardingPlan(draft, {
			cwd: ws.cwd,
			agentDir: ws.agentDir,
			trusted: true,
		});
		assert.equal(plan.ok, false);
		const errors = plan.errors.join("\n");
		assert.match(errors, /Role coder tools must include at least one tool/);
		assert.match(errors, /Role explore tools must include at least one tool/);
		assert.equal(plan.writes.length, 0);
		assert.ok(!plan.lines.join("\n").includes("(none)"));
		assert.equal(
			readFileSync(path.join(ws.agentDir, "orchestrator-delegation.json"), "utf8"),
			beforeDelegation,
		);
	} finally {
		ws.cleanup();
	}
});

test("concurrent permission tightening is part of stale checks and is never reverted by apply", () => {
	const ws = createTempWorkspace();
	try {
		const settingsPath = path.join(ws.agentDir, "settings.json");
		const delegationPath = path.join(ws.agentDir, "orchestrator-delegation.json");
		writeJson(settingsPath, { defaultThinkingLevel: "low" });
		writeJson(delegationPath, { mode: "warn" });
		chmodSync(settingsPath, 0o644);
		chmodSync(delegationPath, 0o644);
		const settingsBefore = readFileSync(settingsPath, "utf8");
		const delegationBefore = readFileSync(delegationPath, "utf8");

		const draft = createDefaultDraft();
		draft.thinking = "high";
		draft.delegationMode = "enforce";
		const plan = buildOnboardingPlan(draft, {
			cwd: ws.cwd,
			agentDir: ws.agentDir,
			trusted: true,
		});
		assert.equal(plan.ok, true, plan.errors.join("\n"));
		assert.equal(plan.writes.length, 2);

		// A concurrent tightening chmod after preview must not be reverted to 0644.
		chmodSync(settingsPath, 0o600);
		assert.throws(
			() => applyOnboardingPlan(plan, { agentDir: ws.agentDir }),
			(error: unknown) => error instanceof OnboardingConfigError && error.code === "stale",
		);
		assert.equal(lstatSync(settingsPath).mode & 0o777, 0o600);
		assert.equal(readFileSync(settingsPath, "utf8"), settingsBefore);
		assert.equal(readFileSync(delegationPath, "utf8"), delegationBefore);
		assert.equal(existsSync(path.join(ws.agentDir, "onboarding-backups")), false);

		// The low-level atomic writer also treats a mode change as stale.
		const snapshot = readRawSnapshot(settingsPath, ws.agentDir);
		chmodSync(settingsPath, 0o640);
		assert.throws(
			() =>
				atomicWriteRaw(settingsPath, "{}\n", {
					root: ws.agentDir,
					expectedRaw: snapshot,
					mode: snapshot.mode ?? 0o600,
				}),
			(error: unknown) => error instanceof OnboardingConfigError && error.code === "stale",
		);
		assert.equal(lstatSync(settingsPath).mode & 0o777, 0o640);
		assert.equal(readFileSync(settingsPath, "utf8"), settingsBefore);

		// A fresh preview after the chmod preserves the tightened permissions.
		const freshPlan = buildOnboardingPlan(draft, {
			cwd: ws.cwd,
			agentDir: ws.agentDir,
			trusted: true,
		});
		assert.equal(freshPlan.ok, true, freshPlan.errors.join("\n"));
		applyOnboardingPlan(freshPlan, { agentDir: ws.agentDir });
		assert.equal(lstatSync(settingsPath).mode & 0o777, 0o640);
		assert.equal(lstatSync(delegationPath).mode & 0o777, 0o644);
		assert.equal(readJson(settingsPath).defaultThinkingLevel, "high");
		assert.equal(readJson(delegationPath).mode, "enforce");
	} finally {
		ws.cleanup();
	}
});

test("backup creation refuses symlinked backup ancestors and writes nothing outside the profile", () => {
	const ws = createTempWorkspace();
	try {
		const settingsPath = path.join(ws.agentDir, "settings.json");
		const delegationPath = path.join(ws.agentDir, "orchestrator-delegation.json");
		writeJson(settingsPath, { defaultThinkingLevel: "low" });
		writeJson(delegationPath, { mode: "warn" });
		const settingsBefore = readFileSync(settingsPath, "utf8");
		const delegationBefore = readFileSync(delegationPath, "utf8");

		const draft = createDefaultDraft();
		draft.thinking = "high";
		draft.delegationMode = "enforce";
		const plan = buildOnboardingPlan(draft, {
			cwd: ws.cwd,
			agentDir: ws.agentDir,
			trusted: true,
		});
		assert.equal(plan.ok, true, plan.errors.join("\n"));

		const outside = path.join(ws.root, "outside-backups");
		mkdirSync(outside, { recursive: true });
		const backupLink = path.join(ws.agentDir, "onboarding-backups");
		symlinkSync(outside, backupLink);
		assert.throws(
			() => applyOnboardingPlan(plan, { agentDir: ws.agentDir }),
			(error: unknown) => error instanceof OnboardingApplyError && /symbolic link/i.test(error.message),
		);
		assert.deepEqual(readdirSync(outside), []);
		assert.equal(readFileSync(settingsPath, "utf8"), settingsBefore);
		assert.equal(readFileSync(delegationPath, "utf8"), delegationBefore);
		rmSync(backupLink);

		// Custom backup roots are also checked through their ancestors.
		const externalLink = path.join(ws.root, "external-backup-link");
		const externalTarget = path.join(ws.root, "external-target");
		mkdirSync(externalTarget, { recursive: true });
		symlinkSync(externalTarget, externalLink);
		assert.throws(
			() =>
				applyOnboardingPlan(plan, {
					agentDir: ws.agentDir,
					backupDir: path.join(externalLink, "session"),
				}),
			(error: unknown) => error instanceof OnboardingApplyError && /symbolic link/i.test(error.message),
		);
		assert.deepEqual(readdirSync(externalTarget), []);
		assert.equal(readFileSync(settingsPath, "utf8"), settingsBefore);
		assert.equal(readFileSync(delegationPath, "utf8"), delegationBefore);
	} finally {
		ws.cleanup();
	}
});

test("JSON parser diagnostics use a fixed category and never include input excerpts or secrets", () => {
	const ws = createTempWorkspace();
	try {
		const secret = "sk-live-123";
		const settingsPath = path.join(ws.agentDir, "settings.json");
		writeFileSync(settingsPath, secret, "utf8");
		let caught: unknown;
		try {
			readJsonObjectSnapshot(settingsPath, ws.agentDir);
		} catch (error) {
			caught = error;
		}
		assert.ok(caught instanceof OnboardingConfigError);
		assert.equal(caught.code, "invalid-json");
		assert.match(caught.message, /Invalid JSON in /);
		assert.ok(!caught.message.includes(secret));
		assert.doesNotMatch(caught.message, /Unexpected token|is not valid JSON|position|line \d+ column/);

		const plan = buildOnboardingPlan(createDefaultDraft(), {
			cwd: ws.cwd,
			agentDir: ws.agentDir,
			trusted: true,
		});
		assert.equal(plan.ok, false);
		const diagnostic = [...plan.errors, ...plan.lines].join("\n");
		assert.match(diagnostic, /Invalid JSON in /);
		assert.ok(!diagnostic.includes(secret));
		assert.doesNotMatch(diagnostic, /Unexpected token|is not valid JSON|position|line \d+ column/);
	} finally {
		ws.cleanup();
	}
});

test("preference registry maps every supported key to its real owner through shared validation, atomic apply, no-op skip, and backup reversal", () => {
	const ws = createTempWorkspace();
	try {
		const ids = PREFERENCE_DEFINITIONS.map((definition) => definition.id);
		assert.equal(new Set(ids).size, ids.length, "preference ids are unique");
		for (const definition of PREFERENCE_DEFINITIONS) {
			assert.ok(definition.owner === "settings" || definition.owner === "delegation");
			assert.ok(definition.path.length > 0);
			assert.ok(definition.nativeControl.trim().length > 0);
			assert.ok(definition.values.length > 0);
		}
		assert.ok(PREFERENCE_DEFINITIONS.some((definition) => definition.owner === "delegation"));

		const settingsPath = path.join(ws.agentDir, "settings.json");
		const delegationPath = path.join(ws.agentDir, "orchestrator-delegation.json");
		writeJson(settingsPath, { theme: "dark", codemode: { mode: "on" }, keep: { nested: true } });
		writeJson(delegationPath, { mode: "warn", keepDelegation: true });
		chmodSync(settingsPath, 0o640);
		const beforeSettings = readFileSync(settingsPath, "utf8");
		const beforeDelegation = readFileSync(delegationPath, "utf8");
		const opts = { cwd: ws.cwd, agentDir: ws.agentDir, trusted: true };

		// Same value as the owner file is a byte-preserving no-op plan and apply.
		const noopDraft = createDefaultDraft();
		noopDraft.preferences = { "delegation.mode": "warn" };
		const noopPlan = buildOnboardingPlan(noopDraft, opts);
		assert.equal(noopPlan.ok, true, noopPlan.errors.join("\n"));
		assert.equal(noopPlan.writes.length, 0);
		assert.ok(noopPlan.lines.includes("No configuration changes."));
		assert.deepEqual(applyOnboardingPlan(noopPlan, { agentDir: ws.agentDir }), { written: [], backups: [] });
		assert.equal(readFileSync(settingsPath, "utf8"), beforeSettings);
		assert.equal(readFileSync(delegationPath, "utf8"), beforeDelegation);

		// A delegation-owned preference writes only the delegation file and real reader consumes it.
		const draft = createDefaultDraft();
		draft.preferences = { "delegation.mode": "enforce" };
		const plan = buildOnboardingPlan(draft, opts);
		assert.equal(plan.ok, true, plan.errors.join("\n"));
		assert.deepEqual(plan.writes.map((write) => write.kind), ["delegation"]);
		assert.ok(plan.lines.some((line) => /Delegation mode/.test(line)));
		assert.equal(readFileSync(settingsPath, "utf8"), beforeSettings);
		const applied = applyOnboardingPlan(plan, {
			agentDir: ws.agentDir,
			now: new Date("2026-01-02T03:04:05Z"),
		});
		assert.deepEqual(applied.written, [delegationPath]);
		assert.equal(applied.backups.length, 1);
		assert.equal(readJson(delegationPath).mode, "enforce");
		assert.equal(readJson(delegationPath).keepDelegation, true);
		assert.equal(readDelegationConfig(ws.cwd, { agentDir: ws.agentDir, env: {} }).config.mode, "enforce");
		assert.equal(lstatSync(settingsPath).mode & 0o777, 0o640, "unrelated file permissions are preserved");

		// Reversal through the existing backup restore recovers exact bytes.
		restoreBackup(applied.backups[0]!, delegationPath, { root: ws.agentDir });
		assert.equal(readFileSync(delegationPath, "utf8"), beforeDelegation);
		assert.equal(readDelegationConfig(ws.cwd, { agentDir: ws.agentDir, env: {} }).config.mode, "warn");

		// Unknown keys, unsupported values, wrong scope, and conflicting selections refuse without writes.
		const unknownDraft = createDefaultDraft();
		unknownDraft.preferences = { "trust.default": true } as any;
		const unknownPlan = buildOnboardingPlan(unknownDraft, opts);
		assert.equal(unknownPlan.ok, false);
		assert.match(unknownPlan.errors.join("\n"), /Unknown preference/);
		assert.equal(unknownPlan.writes.length, 0);

		const wrongValueDraft = createDefaultDraft();
		wrongValueDraft.preferences = { "delegation.mode": "sometimes" as any };
		const wrongValuePlan = buildOnboardingPlan(wrongValueDraft, opts);
		assert.equal(wrongValuePlan.ok, false);
		assert.match(wrongValuePlan.errors.join("\n"), /Invalid value/);

		const globalOnlyDraft = createDefaultDraft();
		globalOnlyDraft.scope = "project";
		globalOnlyDraft.preferences = { cacheWarming: "off" };
		const scopePlan = buildOnboardingPlan(globalOnlyDraft, opts);
		assert.equal(scopePlan.ok, false);
		assert.match(scopePlan.errors.join("\n"), /global agent-directory settings/);

		const conflictDraft = createDefaultDraft();
		conflictDraft.delegationMode = "warn";
		conflictDraft.preferences = { "delegation.mode": "enforce" };
		const conflictPlan = buildOnboardingPlan(conflictDraft, opts);
		assert.equal(conflictPlan.ok, false);
		assert.match(conflictPlan.errors.join("\n"), /Conflicting delegation mode/);

		// Config files are validated by the same validators before any shared plan can write.
		writeJson(settingsPath, { codemode: { mode: "sometimes" }, keep: true });
		const invalidBytes = readFileSync(settingsPath, "utf8");
		const invalidPlan = buildOnboardingPlan(draft, opts);
		assert.equal(invalidPlan.ok, false);
		assert.match(invalidPlan.errors.join("\n"), /codemode\.mode/);
		assert.equal(invalidPlan.writes.length, 0);
		assert.equal(readFileSync(settingsPath, "utf8"), invalidBytes);
		assert.equal(readFileSync(delegationPath, "utf8"), beforeDelegation);
	} finally {
		ws.cleanup();
	}
});
