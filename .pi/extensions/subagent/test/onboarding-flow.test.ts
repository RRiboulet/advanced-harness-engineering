import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { test } from "node:test";

import { visibleWidth, matchesKey } from "@earendil-works/pi-tui";

import onboardingExtension from "../../onboarding/index.ts";
import {
	DELEGATION_ENV,
	DELEGATION_MODE_DESCRIPTIONS,
	PREFERENCE_DEFINITIONS,
	PREFERENCE_INFO_ITEMS,
	THINKING_LEVEL_DESCRIPTIONS,
} from "../../onboarding/constants.ts";
import { buildOnboardingPlan, readTargetSettingsBase, resolveConfigTarget } from "../../onboarding/config.ts";
import { createDefaultDraft, sanitizeDraft } from "../../onboarding/draft.ts";
import { checkIntegrationsLocally, runIntegrationFlow } from "../../onboarding/integrations.ts";
import { groupModelsByProvider, normalizeRegistryModels, REFRESH_MODELS_ACTION_LABEL } from "../../onboarding/models.ts";
import { readDelegationConfig } from "../../orchestrator/delegation.ts";
import { runOnboardingCommand } from "../../onboarding/flow.ts";
import { createOnboardingDashboardComponent, type DashboardEnvironment, type DashboardResult } from "../../onboarding/ui.ts";
import {
	createOnboardingHost,
	createTempWorkspace,
	key,
	model,
	readJson,
	writeJson,
} from "./onboarding-harness.ts";

function groupsOf(...models: Record<string, unknown>[]) {
	return groupModelsByProvider(normalizeRegistryModels(models));
}

function makeDashboardEnv(
	ws: ReturnType<typeof createTempWorkspace>,
	overrides: Partial<DashboardEnvironment> = {},
): DashboardEnvironment {
	const groups = groupsOf(
		model("anthropic", "claude-test", "Claude Test"),
		model("openai", "gpt-test", "GPT Test"),
	);
	const draft = createDefaultDraft();
	return {
		draft,
		startStep: "welcome",
		lastCompletedStep: null,
		trusted: true,
		agentDir: ws.agentDir,
		projectDir: path.join(ws.cwd, ".pi"),
		modelGroups: groups,
		availableTools: ["read", "bash", "edit", "write", "grep", "find", "ls", "subagent", "codemode"],
		roleBase: {},
		currentDefaults: {},
		currentEffectiveThinking: "medium",
		currentDelegationMode: "warn",
		integrationResults: checkIntegrationsLocally({
			env: {},
			cwd: ws.cwd,
			agentDir: ws.agentDir,
			trusted: true,
		}),
		buildPreview: (previewDraft) => {
			const plan = buildOnboardingPlan(previewDraft, {
				cwd: ws.cwd,
				agentDir: ws.agentDir,
				trusted: true,
				availableModels: groups,
			});
			return { ok: plan.ok, errors: plan.errors, lines: plan.lines };
		},
		...overrides,
	};
}

const kb = {
	matches: (data: string, id: string) => {
		if (id === "tui.select.confirm") return matchesKey(data, "enter");
		if (id === "tui.select.up") return matchesKey(data, "up");
		if (id === "tui.select.down") return matchesKey(data, "down");
		if (id === "tui.select.cancel") return matchesKey(data, "escape");
		return false;
	},
};

function driveDashboard(
	env: DashboardEnvironment,
	keys: string[],
): { result: Promise<DashboardResult | undefined>; renders: string[][]; component: ReturnType<typeof createOnboardingDashboardComponent> } {
	const renders: string[][] = [];
	let resolveResult: (result: DashboardResult | undefined) => void = () => {};
	const result = new Promise<DashboardResult | undefined>((resolve) => {
		resolveResult = resolve;
	});
	let settled = false;
	const component = createOnboardingDashboardComponent(
		env,
		{ requestRender: () => undefined },
		{ fg: (_color, text) => text, bold: (text) => text },
		kb,
		(value) => {
			settled = true;
			resolveResult(value);
		},
	);
	for (const data of keys) {
		if (settled) break;
		component.handleInput(data);
		renders.push(component.render(80));
	}
	if (!settled) resolveResult(undefined);
	return { result, renders, component };
}

test("dashboard renders themed progress, supports quick/advanced, revisit/back/skip/cancel, and never exceeds width", async () => {
	const ws = createTempWorkspace();
	try {
		const env = makeDashboardEnv(ws);
		const driven = driveDashboard(env, [key("down"), key("enter"), "b", "q"]);
		const result = await driven.result;
		assert.equal(result?.type, "cancel");
		assert.equal(result?.draft.mode, "advanced");
		assert.ok(driven.renders[0]!.some((line) => line.includes("Pi onboarding · quick · step 1/6")));
		assert.ok(driven.renders[1]!.some((line) => line.includes("Pi onboarding · advanced · step 2/10")));
		assert.ok(driven.renders[1]!.some((line) => line.includes("Configuration scope")));
		assert.ok(driven.renders[2]!.some((line) => line.includes("Pi onboarding · advanced · step 1/10")));
		assert.ok(driven.renders[3]!.some((line) => line.includes("Pi onboarding · advanced · step 1/10")));

		const skipped = await driveDashboard(env, ["s"]).result;
		assert.equal(skipped?.type, "skip");

		const narrow = createOnboardingDashboardComponent(env, { requestRender: () => {} }, undefined, kb, () => {});
		const lines = narrow.render(32);
		for (const line of lines) {
			assert.ok(visibleWidth(line) <= 32, `line exceeds width: ${JSON.stringify(line)}`);
		}
	} finally {
		ws.cleanup();
	}
});

test("dashboard edits all six roles: inherit/override model, thinking, enable/disable, read-only tools, and baseline skills", async () => {
	const ws = createTempWorkspace();
	try {
		const env = makeDashboardEnv(ws, {
			draft: { ...createDefaultDraft(), mode: "advanced" },
			startStep: "roles",
		});
		// open explore -> model -> choose available model -> enabled off -> tools -> toggle grep off -> back -> back -> cancel
		const driven = driveDashboard(env, [
			key("enter"), // open explore role
			key("enter"), // open model view
			key("down"), // inherit -> first provider model
			key("enter"), // choose anthropic/claude-test
			key("down"), // model -> thinking
			key("down"), // thinking -> enabled
			key("enter"), // toggle enabled off
			key("down"), // enabled -> tools
			key("enter"), // open tools
			key("down"), // read -> grep
			key("enter"), // toggle grep off
			key("escape"), // back to role
			key("escape"), // back to roles
			"q",
		]);
		const result = await driven.result;
		assert.equal(result?.type, "cancel");
		assert.equal(result?.draft.roles.explore?.model?.kind, "model");
		assert.equal(result?.draft.roles.explore?.model?.provider, "anthropic");
		assert.equal(result?.draft.roles.explore?.model?.model, "claude-test");
		assert.equal(result?.draft.roles.explore?.enabled, false);
		assert.deepEqual(result?.draft.roles.explore?.tools, ["bash", "grep", "ls", "read"]);
		assert.ok(driven.renders.some((lines) => lines.some((line) => line.includes("Baseline skills mounted by subagent: none"))));
		assert.ok(
			driven.renders.some((lines) =>
				lines.some((line) => line.includes("Read-only role: only bash, find, grep, ls, read are accepted")),
			),
		);

		// Coder role shows baseline skills and full supported tools including write/edit.
		const coderEnv = makeDashboardEnv(ws, {
			draft: { ...createDefaultDraft(), mode: "advanced" },
			startStep: "roles",
		});
		const coderDriven = driveDashboard(coderEnv, [
			key("down"),
			key("down"),
			key("down"), // explore, research, oracle, coder
			key("enter"),
		]);
		assert.ok(
			coderDriven.renders.some((lines) =>
				lines.some((line) => line.includes("Baseline skills mounted by subagent: tdd, commit, prove-it-works")),
			),
		);
		const coderComponent = coderDriven.component;
		coderComponent.handleInput(key("down")); // model -> thinking
		coderComponent.handleInput(key("down")); // thinking -> enabled
		coderComponent.handleInput(key("down")); // enabled -> tools
		coderComponent.handleInput(key("enter")); // tools view
		const toolsRender = coderComponent.render(80).join("\n");
		assert.match(toolsRender, /write/);
		assert.match(toolsRender, /edit/);
		await coderDriven.result;
	} finally {
		ws.cleanup();
	}
});

test("dashboard edits supported preferences, shows review preview, blocks applying invalid project scope, and returns apply", async () => {
	const ws = createTempWorkspace();
	try {
		const prefEnv = makeDashboardEnv(ws, {
			draft: { ...createDefaultDraft(), mode: "advanced" },
			startStep: "preferences",
		});
		const prefDriven = driveDashboard(prefEnv, [
			key("enter"), // codemode.mode
			key("down"), // keep -> on
			key("enter"), // choose on
			"q",
		]);
		const prefResult = await prefDriven.result;
		assert.equal(prefResult?.draft.preferences["codemode.mode"], "on");
		assert.ok(prefDriven.renders.some((lines) => lines.some((line) => line.includes("Codemode mode: on"))));

		const reviewDraft = createDefaultDraft();
		reviewDraft.model = { kind: "model", provider: "anthropic", model: "claude-test" };
		const reviewEnv = makeDashboardEnv(ws, {
			draft: reviewDraft,
			startStep: "review",
			lastCompletedStep: "guide",
		});
		const reviewDriven = driveDashboard(reviewEnv, [key("enter")]);
		const reviewResult = await reviewDriven.result;
		assert.equal(reviewResult?.type, "apply");
		assert.ok(reviewDriven.renders.some((lines) => lines.some((line) => line.includes("Review changes"))));
		assert.ok(reviewDriven.renders.some((lines) => lines.some((line) => line.includes("default model"))));
		assert.ok(reviewDriven.renders.some((lines) => lines.some((line) => line.includes("Apply changes"))));

		const guideEnv = makeDashboardEnv(ws, {
			draft: { ...createDefaultDraft(), mode: "advanced" },
			startStep: "guide",
		});
		const guideLines = driveDashboard(guideEnv, []).component.render(80).join("\n");
		assert.match(guideLines, /Feature discovery & getting started/);
		assert.match(guideLines, /\/delegation/);
		assert.match(guideLines, /Skills:/);
		assert.match(guideLines, /\/reload/);

		const untrustedEnv = makeDashboardEnv(ws, {
			trusted: false,
			startStep: "scope",
		});
		const untrustedDriven = driveDashboard(untrustedEnv, [key("down"), key("enter"), "q"]);
		const untrustedResult = await untrustedDriven.result;
		assert.equal(untrustedResult?.draft.scope, "global");
		assert.ok(
			untrustedDriven.renders.some((lines) => lines.some((line) => line.includes("project is not trusted"))),
		);

		// Invalid existing config disables Apply in review and shows the error instead of writing.
		writeFileSync(path.join(ws.agentDir, "settings.json"), "{broken", "utf8");
		const invalidEnv = makeDashboardEnv(ws, { draft: reviewDraft, startStep: "review" });
		const invalidReview = driveDashboard(invalidEnv, []);
		const invalidLines = invalidReview.component.render(80).join("\n");
		assert.match(invalidLines, /fix configuration errors first/);
		assert.match(invalidLines, /Invalid JSON/);
		assert.equal(await invalidReview.result, undefined);
	} finally {
		ws.cleanup();
	}
});

test("native commands: models, delegation, preferences, status, doctor, unknown, and cancellation", async () => {
	const ws = createTempWorkspace();
	try {
		const { host } = (() => {
			const h = createOnboardingHost({
				cwd: ws.cwd,
				trusted: true,
				thinkingLevel: "medium",
				modelRegistry: {
					getAvailable: () => [model("anthropic", "claude-test", "Claude Test")],
				},
			});
			onboardingExtension(h.host.pi, {
				agentDir: () => ws.agentDir,
				env: {},
				now: () => new Date("2026-01-01T00:00:00.000Z"),
			});
			return { host: h };
		})();

		// /onboarding models happy path.
		const scopeGlobal = `Global agent dir — ${ws.agentDir}`;
		const modelLabel = "[anthropic] Claude Test (claude-test)";
		const highLabel = `high — ${THINKING_LEVEL_DESCRIPTIONS.high}`;
		host.selectAnswers.push(scopeGlobal, modelLabel, highLabel, "Finish and review");
		host.confirmAnswers.push(true);
		await host.host.runCommand("onboarding", "models");
		let settings = readJson(path.join(ws.agentDir, "settings.json"));
		assert.equal(settings.defaultProvider, "anthropic");
		assert.equal(settings.defaultModel, "claude-test");
		assert.equal(settings.defaultThinkingLevel, "high");
		assert.equal(host.confirmCalls.length, 1);
		assert.match(host.confirmCalls[0]!.message, /Apply these changes/);

		// /onboarding models cancelled at confirmation writes nothing.
		const before = readFileSync(path.join(ws.agentDir, "settings.json"), "utf8");
		host.selectAnswers.push(
			scopeGlobal,
			"Clear saved default (use Pi automatic)",
			`Keep current startup level (high)`,
			"Finish and review",
		);
		host.confirmAnswers.push(false);
		await host.host.runCommand("onboarding", "models");
		assert.equal(host.confirmCalls.length, 2);
		assert.equal(readFileSync(path.join(ws.agentDir, "settings.json"), "utf8"), before);

		// /onboarding delegation edits mode + role override; real reader consumes it.
		const exploreInitial =
			"explore — inherit parent model; thinking medium; enabled; tools read,grep,find,ls,bash; skills none";
		host.selectAnswers.push(
			scopeGlobal,
			`enforce — ${DELEGATION_MODE_DESCRIPTIONS.enforce}`,
			exploreInitial,
			"Model: inherit parent model",
			modelLabel,
			"Thinking: medium",
			"high",
			"Enabled: yes",
			"Disabled",
			"Back to roles",
			"Finish and review",
		);
		host.confirmAnswers.push(true);
		await host.host.runCommand("onboarding", "delegation");
		const delegation = readJson(path.join(ws.agentDir, "orchestrator-delegation.json"));
		assert.equal(delegation.mode, "enforce");
		assert.equal(readDelegationConfig(ws.cwd, { agentDir: ws.agentDir, env: {} }).config.mode, "enforce");
		const explore = (delegation.roles as Record<string, Record<string, unknown>>).explore!;
		assert.equal(explore.provider, "anthropic");
		assert.equal(explore.model, "claude-test");
		assert.equal(explore.thinking, "high");
		assert.equal(explore.enabled, false);
		assert.equal(explore.inheritModel, false);

		// /onboarding preferences edits one real setting and preserves settings.
		const prefLabel = "Codemode mode: keep current (current: not set (Pi default))";
		host.selectAnswers.push(scopeGlobal, prefLabel, "only", "Finish and review");
		host.confirmAnswers.push(true);
		await host.host.runCommand("onboarding", "preferences");
		settings = readJson(path.join(ws.agentDir, "settings.json"));
		assert.deepEqual(settings.codemode, { mode: "only" });
		assert.equal(settings.defaultProvider, "anthropic");

		// status and doctor.
		await host.host.runCommand("onboarding", "status");
		assert.ok(host.host.notifications.some((n) => /Pi onboarding state/.test(n.message)));
		await host.host.runCommand("onboarding", "doctor");
		const doctor = host.host.notifications.find((n) => /Pi onboarding doctor/.test(n.message));
		assert.ok(doctor, "doctor notification");
		assert.match(doctor!.message, /settings: valid/);
		assert.match(doctor!.message, /codemode\.mode: only/);
		assert.match(doctor!.message, /models: 1 available across anthropic/);
		assert.doesNotMatch(doctor!.message, /ghp_|brave_local_secret|not-shown-anywhere/);

		// Invalid config is reported by doctor, not fixed silently.
		writeFileSync(path.join(ws.agentDir, "settings.json"), "{broken", "utf8");
		await host.host.runCommand("onboarding", "doctor");
		const badDoctor = host.host.notifications.filter((n) => /Pi onboarding doctor/.test(n.message)).at(-1)!;
		assert.match(badDoctor.message, /global settings invalid/);
		assert.match(badDoctor.message, /Invalid JSON/);

		await host.host.runCommand("onboarding", "bogus");
		assert.ok(host.host.notifications.some((n) => /Unknown \/onboarding subcommand/.test(n.message)));
	} finally {
		ws.cleanup();
	}
});

test("local integration checks detect presence without secrets, and integration flows gate network/process actions on explicit consent", async () => {
	const ws = createTempWorkspace();
	try {
		const tokenFile = path.join(ws.root, "jira-token");
		writeFileSync(tokenFile, "not-shown-anywhere\n", "utf8");
		writeJson(path.join(ws.agentDir, "mcp.json"), {
			mcpServers: { docs: { url: "https://example.invalid/mcp", enabled: true }, off: { command: "x", enabled: false } },
		});
		writeJson(path.join(ws.cwd, ".devcontainer", "devcontainer.json"), { name: "test" });
		const env = {
			GH_TOKEN: "ghp_local_secret",
			JIRA_BASE_URL: "https://jira.example.com",
			JIRA_TOKEN_FILE: tokenFile,
			BRAVE_API_KEY: "brave_local_secret",
		};
		const local = checkIntegrationsLocally({ env, cwd: ws.cwd, agentDir: ws.agentDir, trusted: true });
		assert.equal(local.gh!.status, "configured");
		assert.equal(local.jira!.status, "configured");
		assert.equal(local.brave!.status, "configured");
		assert.equal(local.mcp!.status, "configured");
		assert.match(local.mcp!.summary, /1 enabled MCP server/);
		assert.equal(local.devcontainers!.status, "configured");
		assert.deepEqual(Object.keys(local).sort(), ["brave", "devcontainers", "docker", "gh", "jira", "mcp"]);
		for (const result of Object.values(local)) {
			assert.ok(!JSON.stringify(result).includes("local_secret"));
		}

		// Helpers stub ctx.ui for direct integration flow tests.
		const makeCtx = (selects: (string | undefined)[], confirms: boolean[]) => {
			const notifications: { message: string; type?: string }[] = [];
			return {
				notifications,
				ctx: {
					hasUI: true,
					mode: "tui",
					cwd: ws.cwd,
					ui: {
						notify: (message: string, type?: string) => notifications.push({ message, type }),
						select: async () => selects.shift(),
						confirm: async () => confirms.shift() ?? false,
					},
				} as any,
			};
		};

		// Brave: declining consent makes no network request.
		let fetchCalls = 0;
		const braveCtx1 = makeCtx([
			"Verify Brave key (network request; asks first)",
			"Done",
		], [false]);
		const skipped = await runIntegrationFlow("brave", {
			ctx: braveCtx1.ctx,
			env,
			cwd: ws.cwd,
			agentDir: ws.agentDir,
			trusted: true,
			fetchImpl: (async () => {
				fetchCalls += 1;
				return { ok: true, status: 200, body: { cancel: async () => {} } } as any;
			}) as any,
		});
		assert.equal(fetchCalls, 0);
		assert.equal(skipped.status, "skipped");
		assert.ok(!JSON.stringify(braveCtx1.notifications).includes("brave_local_secret"));

		// Brave: consenting makes one request and still never echoes the key.
		const braveCtx2 = makeCtx([
			"Verify Brave key (network request; asks first)",
			"Done",
		], [true]);
		const verified = await runIntegrationFlow("brave", {
			ctx: braveCtx2.ctx,
			env,
			cwd: ws.cwd,
			agentDir: ws.agentDir,
			trusted: true,
			fetchImpl: (async () => {
				fetchCalls += 1;
				return { ok: true, status: 200, body: { cancel: async () => {} } } as any;
			}) as any,
		});
		assert.equal(fetchCalls, 1);
		assert.equal(verified.status, "configured");
		assert.match(verified.summary, /passed/);
		assert.ok(!JSON.stringify(braveCtx2.notifications).includes("brave_local_secret"));

		// MCP connection check: consent gates process spawn.
		let execCalls = 0;
		const mcpDeclined = makeCtx(
			["Check configured MCP servers (connects servers; asks first)", "Done"],
			[false],
		);
		const mcpSkipped = await runIntegrationFlow("mcp", {
			ctx: mcpDeclined.ctx,
			env,
			cwd: ws.cwd,
			agentDir: ws.agentDir,
			trusted: true,
			execImpl: async () => {
				execCalls += 1;
				return { code: 0 };
			},
		});
		assert.equal(execCalls, 0);
		assert.equal(mcpSkipped.status, "skipped");

		const mcpAllowed = makeCtx(
			["Check configured MCP servers (connects servers; asks first)", "Done"],
			[true],
		);
		const mcpOk = await runIntegrationFlow("mcp", {
			ctx: mcpAllowed.ctx,
			env,
			cwd: ws.cwd,
			agentDir: ws.agentDir,
			trusted: true,
			execImpl: async (command, args) => {
				execCalls += 1;
				assert.equal(command, "pi");
				assert.deepEqual(args, ["mcp", "list", "--json"]);
				return { code: 0 };
			},
		});
		assert.equal(execCalls, 1);
		assert.equal(mcpOk.status, "configured");

		// GitHub CLI process check: consent gates exec and never echoes credentials.
		let ghExecCalls = 0;
		const ghDeclined = makeCtx(["Verify GitHub login (network check; asks first)", "Done"], [false]);
		const ghSkipped = await runIntegrationFlow("gh", {
			ctx: ghDeclined.ctx,
			env,
			cwd: ws.cwd,
			agentDir: ws.agentDir,
			trusted: true,
			execImpl: async () => {
				ghExecCalls += 1;
				return { code: 0 };
			},
		});
		assert.equal(ghExecCalls, 0);
		assert.equal(ghSkipped.status, "skipped");
		assert.ok(!JSON.stringify(ghDeclined.notifications).includes("ghp_local_secret"));

		// Jira guidance stays local and points to the consent-gated connection check.
		const jiraCtx = makeCtx(["Show setup guidance", "Done"], []);
		const jiraResult = await runIntegrationFlow("jira", {
			ctx: jiraCtx.ctx,
			env,
			cwd: ws.cwd,
			agentDir: ws.agentDir,
			trusted: true,
		});
		assert.equal(jiraResult.status, "configured");
		assert.ok(jiraCtx.notifications.some((n) => /Jira setup/.test(n.message)));
		assert.ok(!jiraCtx.notifications.some((n) => /Bearer|not-shown-anywhere/.test(n.message)));

		// /onboarding integrations guided flow via native prompts.
		const setup = createOnboardingHost({
			cwd: ws.cwd,
			trusted: true,
			modelRegistry: { getAvailable: () => [] },
		});
		onboardingExtension(setup.host.pi, {
			agentDir: () => ws.agentDir,
			env: { ...env, BRAVE_API_KEY: "brave_local_secret" },
			now: () => new Date("2026-01-01T00:00:00.000Z"),
			execImpl: async () => ({ code: 0 }),
		});
		const braveLocalLabel = "Brave web search: configured — BRAVE_API_KEY is present in the environment";
		setup.selectAnswers.push(braveLocalLabel, "Show setup guidance", "Done", "Done");
		await setup.host.runCommand("onboarding", "integrations");
		assert.ok(setup.host.notifications.some((n) => /Brave web search setup:/.test(n.message)));
		assert.ok(setup.selectCalls.some((call) => call.options.some((option) => option.startsWith("GitHub CLI"))));
	} finally {
		ws.cleanup();
	}
});

test("Jira verification through flow uses the adapter's sanitized-origin consent and never exposes the PAT", async () => {
	const ws = createTempWorkspace();
	try {
		const secret = "jira-pat-flow-secret-12345";
		const tokenFile = path.join(ws.root, "jira-token");
		writeFileSync(tokenFile, `${secret}\n`, "utf8");
		const fetchCalls: { url: string; authorization?: string }[] = [];
		const setup = createOnboardingHost({
			cwd: ws.cwd,
			trusted: true,
			modelRegistry: { getAvailable: () => [] },
		});
		onboardingExtension(setup.host.pi, {
			agentDir: () => ws.agentDir,
			env: {
				JIRA_BASE_URL: "https://jira.example.com:8443/jira",
				JIRA_TOKEN_FILE: tokenFile,
			},
			now: () => new Date("2026-01-01T00:00:00.000Z"),
			fetchImpl: (async (url: string, init?: RequestInit) => {
				fetchCalls.push({
					url,
					authorization: (init?.headers as Record<string, string> | undefined)?.Authorization,
				});
				return { ok: true, status: 200, body: { cancel: async () => {} } } as any;
			}) as any,
		});
		setup.selectAnswers.push(
			"Jira: configured — JIRA_BASE_URL (HTTPS) and a non-empty token file are present",
			"Verify Jira connection (network request; asks first)",
			"Done",
			"Done",
		);
		setup.confirmAnswers.push(true);
		await setup.host.runCommand("onboarding", "integrations");
		assert.equal(setup.confirmCalls.length, 1);
		assert.equal(
			setup.confirmCalls[0]!.title,
			"Allow Jira connection check to https://jira.example.com:8443?",
		);
		assert.match(setup.confirmCalls[0]!.message, /https:\/\/jira\.example\.com:8443/);
		assert.ok(
			!setup.confirmCalls[0]!.message.includes(":8443/jira"),
			"confirmation shows the sanitized origin, not the configured path",
		);
		assert.ok(!setup.confirmCalls[0]!.message.includes(secret));
		assert.equal(fetchCalls.length, 1);
		assert.equal(fetchCalls[0]!.url, "https://jira.example.com:8443/jira/rest/api/3/myself");
		const finalMessage = setup.host.notifications.filter((item) => /Integration status:/.test(item.message)).at(-1)!;
		assert.match(finalMessage.message, /verification=verified/);
		for (const notification of setup.host.notifications) {
			assert.ok(!notification.message.includes(secret), "flow output must not expose the Jira PAT");
			assert.ok(!notification.message.includes("Bearer "), "flow output must not expose bearer headers");
		}
	} finally {
		ws.cleanup();
	}
});

test("command cancellation leaves untouched config and diagnostics are bounded/safe", async () => {
	const ws = createTempWorkspace();
	try {
		writeJson(path.join(ws.agentDir, "settings.json"), { theme: "dark", secretUnrelated: "keep" });
		const setup = createOnboardingHost({
			cwd: ws.cwd,
			trusted: true,
			modelRegistry: { getAvailable: () => [model("anthropic", "claude-test", "Claude Test")] },
		});
		onboardingExtension(setup.host.pi, {
			agentDir: () => ws.agentDir,
			env: {},
			now: () => new Date("2026-01-01T00:00:00.000Z"),
		});
		// Cancel at scope prompt -> no writes.
		setup.selectAnswers.push("Cancel");
		await setup.host.runCommand("onboarding", "models");
		assert.deepEqual(readJson(path.join(ws.agentDir, "settings.json")), {
			theme: "dark",
			secretUnrelated: "keep",
		});
		// Non-interactive integrations prints local checks without prompting.
		const print = createOnboardingHost({ cwd: ws.cwd, trusted: true, mode: "print", hasUI: false });
		onboardingExtension(print.host.pi, { agentDir: () => ws.agentDir, env: {}, now: () => new Date() });
		await print.host.runCommand("onboarding", "integrations");
		assert.equal(print.selectCalls.length, 0);
		assert.ok(print.host.notifications.some((n) => /Integrations \(local checks; no network\)/.test(n.message)));
		// Onboarding state file is not created by targeted status/doctor commands.
		assert.equal(existsSync(path.join(ws.agentDir, "onboarding.json")), false);
	} finally {
		ws.cleanup();
	}
});

test("models command surfaces refresh/auth guidance, edits all six roles, and rejects a stale registry after confirmation", async () => {
	const ws = createTempWorkspace();
	try {
		let available: Record<string, unknown>[] = [];
		let loggedIn = false;
		const registry = {
			getAvailable: () => available,
			getProviderDisplayName: (provider: string) => provider,
			getProviderAuthStatus: () => ({ configured: loggedIn, source: "stored" }),
			refresh: async () => {
				loggedIn = true;
				available = [model("anthropic", "claude-test", "Claude Test")];
				return { aborted: false, errors: new Map() };
			},
		};
		const setup = createOnboardingHost({ cwd: ws.cwd, trusted: true, modelRegistry: registry });
		onboardingExtension(setup.host.pi, {
			agentDir: () => ws.agentDir,
			env: {},
			now: () => new Date("2026-01-01T00:00:00.000Z"),
		});
		const scopeGlobal = `Global agent dir — ${ws.agentDir}`;
		const modelLabel = "[anthropic] Claude Test (claude-test)";
		const exploreInitial =
			"explore — inherit parent model; thinking medium; enabled; tools read,grep,find,ls,bash; skills none";
		setup.selectAnswers.push(
			scopeGlobal,
			REFRESH_MODELS_ACTION_LABEL,
			modelLabel,
			"Keep current startup level (Pi default)",
			exploreInitial,
			"Model: inherit parent model",
			modelLabel,
			"Back to roles",
			"Finish and review",
		);
		setup.confirmAnswers.push(true);
		await setup.host.runCommand("onboarding", "models");
		const notes = setup.host.notifications.map((item) => item.message).join("\n");
		assert.match(notes, /No authenticated provider models are available/);
		assert.match(notes, /\/login/);
		assert.match(notes, /Refresh available models/);
		const rolePrompt = setup.selectCalls.find((call) => /Subagent roles/.test(call.title));
		assert.ok(rolePrompt, "models exposes a role selector");
		for (const role of ["explore", "research", "oracle", "coder", "reviewer", "security-reviewer"]) {
			assert.ok(rolePrompt!.options.some((option) => option.startsWith(`${role} —`)), `${role} offered`);
		}
		const settings = readJson(path.join(ws.agentDir, "settings.json"));
		assert.equal(settings.defaultProvider, "anthropic");
		assert.equal(settings.defaultModel, "claude-test");
		const delegation = readJson(path.join(ws.agentDir, "orchestrator-delegation.json"));
		const explore = (delegation.roles as Record<string, Record<string, unknown>>).explore!;
		assert.equal(explore.provider, "anthropic");
		assert.equal(explore.model, "claude-test");
		assert.equal(explore.inheritModel, false);

		// Registry becomes empty after confirmation: reject the saved selection.
		const staleWs = createTempWorkspace();
		try {
			let staleAvailable = [model("anthropic", "claude-test", "Claude Test")];
			const staleRegistry = { getAvailable: () => staleAvailable };
			const staleHost = createOnboardingHost({ cwd: staleWs.cwd, trusted: true, modelRegistry: staleRegistry });
			onboardingExtension(staleHost.host.pi, {
				agentDir: () => staleWs.agentDir,
				env: {},
				now: () => new Date("2026-01-01T00:00:00.000Z"),
			});
			const staleScope = `Global agent dir — ${staleWs.agentDir}`;
			staleHost.selectAnswers.push(staleScope, modelLabel, "Keep current startup level (Pi default)", "Finish and review");
			const originalConfirm = (staleHost.host.ctx as any).ui.confirm;
			(staleHost.host.ctx as any).ui.confirm = async (...args: any[]) => {
				staleAvailable = [];
				return originalConfirm.apply((staleHost.host.ctx as any).ui, args);
			};
			staleHost.confirmAnswers.push(true);
			await staleHost.host.runCommand("onboarding", "models");
			assert.equal(existsSync(path.join(staleWs.agentDir, "settings.json")), false);
			assert.ok(
				staleHost.host.notifications.some((item) =>
					/model registry changed after preview|no longer in the available model registry/i.test(item.message),
				),
			);
		} finally {
			staleWs.cleanup();
		}
	} finally {
		ws.cleanup();
	}
});

test("preferences show owner current values and info entries, delegation shows env precedence, and doctor uses explicit delegationRoot", async () => {
	const ws = createTempWorkspace();
	try {
		writeJson(path.join(ws.agentDir, "settings.json"), {
			codemode: { mode: "on" },
			theme: "dark",
		});
		const setup = createOnboardingHost({ cwd: ws.cwd, trusted: true, modelRegistry: { getAvailable: () => [] } });
		onboardingExtension(setup.host.pi, {
			agentDir: () => ws.agentDir,
			env: {},
			now: () => new Date("2026-01-01T00:00:00.000Z"),
		});
		const scopeGlobal = `Global agent dir — ${ws.agentDir}`;
		const infoItem = PREFERENCE_INFO_ITEMS.find((item) => item.id === "quality-gates")!;
		setup.selectAnswers.push(scopeGlobal, `Info: ${infoItem.label} — ${infoItem.nativeControl}`, "Cancel");
		await setup.host.runCommand("onboarding", "preferences");
		const prefPrompt = setup.selectCalls.find((call) => call.title === "Supported Pi preferences")!;
		assert.ok(prefPrompt.options.some((option) => option.includes("Codemode mode: keep current (current: on)")));
		assert.ok(prefPrompt.options.some((option) => option.startsWith("Info: Quality gates and reviews")));
		const notes = setup.host.notifications.map((item) => item.message).join("\n");
		assert.match(notes, /informational only; no setting changed/);
		assert.match(notes, /Trade-off:/);
		assert.match(notes, /Native control:/);
		assert.deepEqual(readJson(path.join(ws.agentDir, "settings.json")), {
			codemode: { mode: "on" },
			theme: "dark",
		});

		// Delegation shows env precedence and preserves the env-pinned effective mode.
		writeJson(path.join(ws.agentDir, "orchestrator-delegation.json"), { mode: "warn" });
		const envSetup = createOnboardingHost({ cwd: ws.cwd, trusted: true, modelRegistry: { getAvailable: () => [] } });
		onboardingExtension(envSetup.host.pi, {
			agentDir: () => ws.agentDir,
			env: { [DELEGATION_ENV]: "enforce" },
			now: () => new Date("2026-01-01T00:00:00.000Z"),
		});
		envSetup.selectAnswers.push(
			scopeGlobal,
			`off — ${DELEGATION_MODE_DESCRIPTIONS.off}`,
			"Finish and review",
		);
		envSetup.confirmAnswers.push(true);
		await envSetup.host.runCommand("onboarding", "delegation");
		assert.ok(envSetup.host.notifications.some((item) => item.message.includes(DELEGATION_ENV)));
		assert.match(envSetup.confirmCalls[0]!.message, /PI_ORCHESTRATOR_DELEGATION overrides the runtime delegation mode \(enforce\)/);
		assert.equal(readJson(path.join(ws.agentDir, "orchestrator-delegation.json")).mode, "off");
		assert.equal(readDelegationConfig(ws.cwd, { agentDir: ws.agentDir, env: {} }).config.mode, "off");
		assert.equal(
			readDelegationConfig(ws.cwd, { agentDir: ws.agentDir, env: { [DELEGATION_ENV]: "enforce" } }).config.mode,
			"enforce",
		);

		// Doctor follows an explicit delegation path outside the agent directory.
		const altPath = path.join(ws.root, "alt-config", "delegation.json");
		writeJson(altPath, { mode: "enforce" });
		const doctorHost = createOnboardingHost({ cwd: ws.cwd, trusted: true, modelRegistry: { getAvailable: () => [] } });
		onboardingExtension(doctorHost.host.pi, {
			agentDir: () => ws.agentDir,
			env: { PI_ORCHESTRATOR_DELEGATION_CONFIG: altPath },
			now: () => new Date("2026-01-01T00:00:00.000Z"),
		});
		await doctorHost.host.runCommand("onboarding", "doctor");
		const doctor = doctorHost.host.notifications.find((item) => /Pi onboarding doctor/.test(item.message))!;
		assert.match(doctor.message, /PI_ORCHESTRATOR_DELEGATION_CONFIG/);
		assert.match(doctor.message, /effective mode: enforce/);
		assert.doesNotMatch(doctor.message, /delegation configuration invalid/);
		assert.doesNotMatch(doctor.message, /points to a missing delegation file/);
	} finally {
		ws.cleanup();
	}
});

test("direct flow calls enforce TUI-only guards, report partial apply recovery, and refuse revoked project trust", async () => {
	const ws = createTempWorkspace();
	try {
		// Direct flow calls bypass index.ts's non-TUI proxy and must still never prompt.
		const rpc = createOnboardingHost({ cwd: ws.cwd, trusted: true, mode: "rpc", hasUI: true, modelRegistry: { getAvailable: () => [] } });
		const deps = { agentDir: () => ws.agentDir, env: {}, now: () => new Date("2026-01-01T00:00:00.000Z") };
		for (const command of ["models", "delegation", "preferences", "integrations"]) {
			await runOnboardingCommand(rpc.host.pi, rpc.host.ctx, command, deps);
		}
		assert.equal(rpc.selectCalls.length, 0);
		assert.equal(rpc.confirmCalls.length, 0);
		assert.equal(rpc.customCalls, 0);
		assert.ok(rpc.host.notifications.length >= 4);

		// Partial failure: settings write succeeds, then delegation backup fails; report recovery.
		const partialWs = createTempWorkspace();
		try {
			const delegationFile = path.join(partialWs.agentDir, "orchestrator-delegation.json");
			writeJson(delegationFile, { mode: "warn" });
			const beforeDelegation = readFileSync(delegationFile, "utf8");
			writeFileSync(path.join(partialWs.agentDir, "onboarding-backups"), "not a directory", "utf8");
			const host = createOnboardingHost({
				cwd: partialWs.cwd,
				trusted: true,
				modelRegistry: { getAvailable: () => [model("anthropic", "claude-test", "Claude Test")] },
			});
			onboardingExtension(host.host.pi, {
				agentDir: () => partialWs.agentDir,
				env: {},
				now: () => new Date("2026-01-01T00:00:00.000Z"),
			});
			const scope = `Global agent dir — ${partialWs.agentDir}`;
			const modelLabel = "[anthropic] Claude Test (claude-test)";
			const exploreInitial =
				"explore — inherit parent model; thinking medium; enabled; tools read,grep,find,ls,bash; skills none";
			host.selectAnswers.push(
				scope,
				modelLabel,
				"Keep current startup level (Pi default)",
				exploreInitial,
				"Model: inherit parent model",
				modelLabel,
				"Back to roles",
				"Finish and review",
			);
			host.confirmAnswers.push(true);
			await host.host.runCommand("onboarding", "models");
			const messages = host.host.notifications.map((item) => item.message).join("\n");
			assert.match(messages, /Onboarding apply failed; setup is not complete/);
			assert.match(messages, /Completed writes: .*settings\.json/);
			assert.match(messages, /Backups:/);
			assert.match(messages, /Rollback:/);
			assert.match(messages, /Retry:/);
			assert.equal(existsSync(path.join(partialWs.agentDir, "settings.json")), false, "rollback removes the first new file");
			assert.equal(readFileSync(delegationFile, "utf8"), beforeDelegation);
		} finally {
			partialWs.cleanup();
		}

		// Trust revoked between preview and apply refuses the project write.
		const trustWs = createTempWorkspace();
		try {
			let trusted = true;
			const host = createOnboardingHost({
				cwd: trustWs.cwd,
				trusted: true,
				modelRegistry: { getAvailable: () => [model("anthropic", "claude-test", "Claude Test")] },
			});
			(host.host.ctx as any).isProjectTrusted = () => trusted;
			onboardingExtension(host.host.pi, {
				agentDir: () => trustWs.agentDir,
				env: {},
				now: () => new Date("2026-01-01T00:00:00.000Z"),
			});
			const projectScope = `Project overrides (trusted) — ${path.join(trustWs.cwd, ".pi")}`;
			const modelLabel = "[anthropic] Claude Test (claude-test)";
			host.selectAnswers.push(
				projectScope,
				modelLabel,
				"Keep current startup level (Pi default)",
				"Finish and review",
			);
			const originalConfirm = (host.host.ctx as any).ui.confirm;
			(host.host.ctx as any).ui.confirm = async (...args: any[]) => {
				trusted = false;
				return originalConfirm.apply((host.host.ctx as any).ui, args);
			};
			host.confirmAnswers.push(true);
			await host.host.runCommand("onboarding", "models");
			assert.equal(existsSync(path.join(trustWs.cwd, ".pi")), false);
			assert.ok(
				host.host.notifications.some((item) => /trust is required at write time|trusted project/i.test(item.message)),
			);
		} finally {
			trustWs.cleanup();
		}
	} finally {
		ws.cleanup();
	}
});

test("dashboard refresh action and integration consent verification flow show evidence without secrets", async () => {
	const ws = createTempWorkspace();
	try {
		const refreshEnv = makeDashboardEnv(ws, {
			modelGroups: [],
			startStep: "model",
			modelGuidance: ["Authenticate with /login, then choose Refresh available models."],
		});
		const refreshed = driveDashboard(refreshEnv, [key("down"), key("enter")]);
		const result = await refreshed.result;
		assert.equal(result?.type, "refresh-models");
		assert.ok(refreshed.renders[0]!.some((line) => line.includes("/login")));

		const secret = "brave_flow_probe_secret_12345";
		let fetchCalls = 0;
		const setup = createOnboardingHost({
			cwd: ws.cwd,
			trusted: true,
			modelRegistry: { getAvailable: () => [model("anthropic", "claude-test", "Claude Test")] },
		});
		onboardingExtension(setup.host.pi, {
			agentDir: () => ws.agentDir,
			env: { BRAVE_API_KEY: secret },
			now: () => new Date("2026-01-01T00:00:00.000Z"),
			fetchImpl: (async () => {
				fetchCalls += 1;
				return { ok: true, status: 200, body: { cancel: async () => {} } } as any;
			}) as any,
		});
		setup.selectAnswers.push(
			"Brave web search: configured — BRAVE_API_KEY is present in the environment",
			"Verify Brave key (network request; asks first)",
			"Done",
			"Done",
		);
		setup.confirmAnswers.push(true);
		await setup.host.runCommand("onboarding", "integrations");
		assert.equal(fetchCalls, 1);
		const integrationMessage = setup.host.notifications.filter((item) => /Integration status:/.test(item.message)).at(-1)!;
		assert.match(integrationMessage.message, /Details:/);
		assert.match(integrationMessage.message, /verification=verified/);
		assert.ok(!integrationMessage.message.includes(secret));
	} finally {
		ws.cleanup();
	}
});

test("dashboard reloads effective scope baselines on scope switch including returning to global", async () => {
	const ws = createTempWorkspace();
	try {
		writeJson(path.join(ws.agentDir, "settings.json"), {
			defaultProvider: "anthropic",
			defaultModel: "claude-test",
			defaultThinkingLevel: "high",
			codemode: { mode: "on" },
		});
		writeJson(path.join(ws.agentDir, "orchestrator-delegation.json"), {
			mode: "warn",
			roles: {
				explore: {
					provider: "anthropic",
					model: "claude-test",
					thinking: "high",
					enabled: false,
					tools: ["read"],
				},
			},
		});
		writeJson(path.join(ws.cwd, ".pi", "settings.json"), {
			defaultProvider: "openai",
			defaultModel: "gpt-test",
			defaultThinkingLevel: "low",
			codemode: { mode: "only" },
		});
		writeJson(path.join(ws.cwd, ".pi", "orchestrator.json"), {
			delegation: {
				mode: "enforce",
				roles: {
					explore: {
						provider: "openai",
						model: "gpt-test",
						thinking: "low",
						enabled: true,
						tools: ["grep", "ls"],
					},
				},
			},
		});
		const setup = createOnboardingHost({
			cwd: ws.cwd,
			trusted: true,
			modelRegistry: {
				getAvailable: () => [
					model("anthropic", "claude-test", "Claude Test"),
					model("openai", "gpt-test", "GPT Test"),
				],
			},
		});
		onboardingExtension(setup.host.pi, {
			agentDir: () => ws.agentDir,
			env: {},
			now: () => new Date("2026-01-01T00:00:00.000Z"),
		});
		const renders: string[] = [];
		setup.queueKeyDriver(
			[
				key("down"), // welcome: advanced
				key("enter"), // -> scope
				key("enter"), // global -> model
				"b", // back to scope
				key("down"), // project
				key("enter"), // project -> model
				"n", // thinking
				"n", // delegation (project)
				"n", // roles (project)
				"b", // delegation
				"b", // thinking
				"b", // model
				"b", // scope
				key("enter"), // global -> model
				"n", // thinking
				"n", // delegation (global)
				"n", // roles (global)
				"q", // cancel without writes
			],
			(lines) => renders.push(lines.join("\n")),
		);
		await setup.host.runCommand("onboarding");
		assert.match(renders[2]!, /Current: anthropic\/claude-test/);
		assert.match(renders[5]!, /Current: openai\/gpt-test/);
		assert.match(renders[7]!, /Saved target mode: enforce/);
		assert.match(renders[8]!, /explore — openai\/gpt-test, thinking low, enabled/);
		assert.match(renders[13]!, /Current: anthropic\/claude-test/);
		assert.match(renders[15]!, /Saved target mode: warn/);
		assert.match(renders[16]!, /explore — anthropic\/claude-test, thinking high, disabled/);
		assert.ok(renders.some((render) => render.includes("Configuration scope")));
	} finally {
		ws.cleanup();
	}
});

test("scope switch applies only the newly selected scope's draft and never writes stale cross-scope choices", async () => {
	const ws = createTempWorkspace();
	try {
		writeJson(path.join(ws.agentDir, "settings.json"), {
			defaultProvider: "anthropic",
			defaultModel: "claude-test",
			theme: "dark",
		});
		writeJson(path.join(ws.cwd, ".pi", "settings.json"), { theme: "light" });
		const setup = createOnboardingHost({
			cwd: ws.cwd,
			trusted: true,
			modelRegistry: {
				getAvailable: () => [model("openai", "gpt-test", "GPT Test")],
			},
		});
		onboardingExtension(setup.host.pi, {
			agentDir: () => ws.agentDir,
			env: {},
			now: () => new Date("2026-01-01T00:00:00.000Z"),
		});
		setup.confirmAnswers.push(true);
		setup.queueKeyDriver([
			key("enter"), // welcome quick -> scope
			key("enter"), // global -> model
			key("down"), // keep -> openai/gpt-test
			key("enter"), // select global-only model choice -> thinking
			"b", // back to model
			"b", // back to scope
			key("down"), // project
			key("enter"), // project -> model (fresh draft)
			"n", // thinking
			"n", // delegation
			key("down"), // keep -> warn
			key("down"), // warn -> enforce
			key("enter"), // enforce -> review
			key("enter"), // apply
		]);
		await setup.host.runCommand("onboarding");
		assert.equal(setup.confirmCalls.length, 1);
		assert.match(setup.confirmCalls[0]!.message, /Scope: trusted project overrides/);
		assert.match(setup.confirmCalls[0]!.message, /orchestrator\.json/);
		const projectOrchestrator = readJson<{ delegation: { mode: string; roles?: unknown } }>(
			path.join(ws.cwd, ".pi", "orchestrator.json"),
		);
		assert.equal(projectOrchestrator.delegation.mode, "enforce");
		assert.deepEqual(readJson(path.join(ws.cwd, ".pi", "settings.json")), { theme: "light" });
		assert.deepEqual(readJson(path.join(ws.agentDir, "settings.json")), {
			defaultProvider: "anthropic",
			defaultModel: "claude-test",
			theme: "dark",
		});
		assert.equal(existsSync(path.join(ws.agentDir, "orchestrator-delegation.json")), false);
	} finally {
		ws.cleanup();
	}
});

test("sanitizeDraft preserves only safe progress fields for review hydration", () => {
	const draft = createDefaultDraft();
	draft.scope = "project";
	draft.preferences = { [PREFERENCE_DEFINITIONS[0]!.id]: PREFERENCE_DEFINITIONS[0]!.values[0] };
	const clean = sanitizeDraft(draft);
	assert.equal(clean.scope, "project");
	assert.deepEqual(clean.preferences, { "codemode.mode": "on" });
	const target = resolveConfigTarget({ scope: "global", cwd: "/tmp/project", agentDir: "/tmp/agent", trusted: false });
	assert.equal(target.settingsPath, "/tmp/agent/settings.json");
	assert.deepEqual(readTargetSettingsBase(target), {});
});

test("natural-language preference proposals are opt-in, share validated preview/confirm/backup/apply, and refuse unsupported/ambiguous requests without writes", async () => {
	const ws = createTempWorkspace();
	try {
		const settingsPath = path.join(ws.agentDir, "settings.json");
		const delegationPath = path.join(ws.agentDir, "orchestrator-delegation.json");
		writeJson(settingsPath, { theme: "dark", codemode: { mode: "on" } });
		writeJson(delegationPath, { mode: "warn", keep: true });
		const initialSettings = readFileSync(settingsPath, "utf8");
		const initialDelegation = readFileSync(delegationPath, "utf8");
		const scopeGlobal = `Global agent dir — ${ws.agentDir}`;
		const now = () => new Date("2026-01-01T00:00:00.000Z");

		// Without opt-in, no prompts and no writes; names the opt-in and native control.
		const gated = createOnboardingHost({ cwd: ws.cwd, trusted: true, modelRegistry: { getAvailable: () => [] } });
		onboardingExtension(gated.host.pi, { agentDir: () => ws.agentDir, env: {}, now });
		await gated.host.runCommand("onboarding", "preferences disable cache miss notices");
		assert.equal(gated.selectCalls.length, 0);
		assert.equal(gated.confirmCalls.length, 0);
		assert.ok(
			gated.host.notifications.some(
				(n) => /PI_HARNESS_ADAPTIVE=1/.test(n.message) && /No changes were written/.test(n.message),
			),
		);
		assert.equal(readFileSync(settingsPath, "utf8"), initialSettings);

		const setup = createOnboardingHost({ cwd: ws.cwd, trusted: true, modelRegistry: { getAvailable: () => [] } });
		onboardingExtension(setup.host.pi, {
			agentDir: () => ws.agentDir,
			env: { PI_HARNESS_ADAPTIVE: "1" },
			now,
		});

		// Supported request previews, asks, then applies with backup and preserves unrelated keys.
		setup.selectAnswers.push(scopeGlobal);
		setup.confirmAnswers.push(true);
		await setup.host.runCommand("onboarding", "preferences disable cache miss notices");
		assert.equal(setup.confirmCalls.length, 1);
		assert.match(setup.confirmCalls[0]!.message, /Cache miss notices/);
		assert.match(setup.confirmCalls[0]!.message, /settings\.json/);
		const settingsAfter = readJson(settingsPath);
		assert.deepEqual(settingsAfter.notices, { cacheMisses: false });
		assert.equal(settingsAfter.theme, "dark");
		assert.deepEqual(settingsAfter.codemode, { mode: "on" });
		const backupDir = path.join(ws.agentDir, "onboarding-backups");
		assert.ok(existsSync(backupDir));
		const afterApply = readFileSync(settingsPath, "utf8");
		assert.ok(setup.host.notifications.some((n) => /Onboarding changes applied/.test(n.message)));

		// Cancel writes nothing and leaves backups/bytes unchanged.
		const backupsBefore = readdirSync(backupDir).sort();
		setup.selectAnswers.push(scopeGlobal);
		setup.confirmAnswers.push(false);
		await setup.host.runCommand("onboarding", "preferences enable cache miss notices");
		assert.equal(setup.confirmCalls.length, 2);
		assert.equal(readFileSync(settingsPath, "utf8"), afterApply);
		assert.deepEqual(readdirSync(backupDir).sort(), backupsBefore);

		// Ambiguous request asks naming both owning preferences, with no scope prompt or write.
		const selectCountAfterCancel = setup.selectCalls.length;
		const confirmCountAfterCancel = setup.confirmCalls.length;
		await setup.host.runCommand("onboarding", "preferences disable notices");
		assert.equal(setup.selectCalls.length, selectCountAfterCancel);
		assert.equal(setup.confirmCalls.length, confirmCountAfterCancel);
		assert.ok(
			setup.host.notifications.some(
				(n) =>
					/ambiguous/i.test(n.message) &&
					n.message.includes("notices.cacheMisses") &&
					n.message.includes("notices.compactionCosts") &&
					/No changes were written/.test(n.message),
			),
		);
		assert.equal(readFileSync(settingsPath, "utf8"), afterApply);

		// Unsupported safety/trust request refuses and names the native control, no write.
		await setup.host.runCommand("onboarding", "preferences disable project trust");
		assert.equal(setup.selectCalls.length, selectCountAfterCancel);
		assert.equal(setup.confirmCalls.length, confirmCountAfterCancel);
		assert.ok(
			setup.host.notifications.some(
				(n) =>
					/unsupported/i.test(n.message) &&
					/native control|project trust|not edited by onboarding/i.test(n.message) &&
					/No changes were written/.test(n.message),
			),
		);
		assert.equal(readFileSync(settingsPath, "utf8"), afterApply);

		// Delegation-owned preference applies through the owning delegation config and real reader.
		setup.selectAnswers.push(scopeGlobal);
		setup.confirmAnswers.push(true);
		await setup.host.runCommand("onboarding", "preferences set delegation mode to enforce");
		assert.equal(setup.confirmCalls.length, confirmCountAfterCancel + 1);
		assert.match(setup.confirmCalls.at(-1)!.message, /Delegation mode/);
		assert.match(setup.confirmCalls.at(-1)!.message, /orchestrator-delegation\.json/);
		assert.equal(readJson(delegationPath).mode, "enforce");
		assert.equal(readJson(delegationPath).keep, true);
		assert.equal(readFileSync(settingsPath, "utf8"), afterApply);
		assert.equal(readDelegationConfig(ws.cwd, { agentDir: ws.agentDir, env: {} }).config.mode, "enforce");
		assert.equal(readFileSync(delegationPath, "utf8") === initialDelegation, false);

		// Unsupported value for a supported key refuses and names the native control.
		const confirmCountBeforeBadValue = setup.confirmCalls.length;
		await setup.host.runCommand("onboarding", "preferences set delegation mode to sometimes");
		assert.equal(setup.confirmCalls.length, confirmCountBeforeBadValue);
		assert.ok(
			setup.host.notifications.some(
				(n) =>
					/unsupported/i.test(n.message) &&
					/Delegation mode|\/delegation/.test(n.message) &&
					/No changes were written/.test(n.message),
			),
		);

		// Requests and notifications never echo secret-shaped text.
		const secret = "sk-live-secret-should-not-echo";
		await setup.host.runCommand("onboarding", `preferences disable cache miss notices ${secret}`);
		for (const notification of setup.host.notifications) {
			assert.ok(!notification.message.includes(secret));
		}

		// Outside the TUI the same request yields only a validated preview and never writes.
		const print = createOnboardingHost({
			cwd: ws.cwd,
			trusted: true,
			mode: "print",
			hasUI: false,
			modelRegistry: { getAvailable: () => [] },
		});
		onboardingExtension(print.host.pi, {
			agentDir: () => ws.agentDir,
			env: { PI_HARNESS_ADAPTIVE: "1" },
			now,
		});
		const beforePrint = readFileSync(settingsPath, "utf8");
		const beforePrintDelegation = readFileSync(delegationPath, "utf8");
		await print.host.runCommand("onboarding", "preferences enable cache miss notices");
		assert.equal(print.selectCalls.length, 0);
		assert.equal(print.confirmCalls.length, 0);
		assert.equal(readFileSync(settingsPath, "utf8"), beforePrint);
		assert.equal(readFileSync(delegationPath, "utf8"), beforePrintDelegation);
		assert.ok(
			print.host.notifications.some(
				(n) => /Validated preference proposal preview/.test(n.message) && /Cache miss notices/.test(n.message) && /no changes were written/i.test(n.message),
			),
		);
	} finally {
		ws.cleanup();
	}
});

test("interactive preferences edits delegation-owned mode through the same shared registry and apply path", async () => {
	const ws = createTempWorkspace();
	try {
		const settingsPath = path.join(ws.agentDir, "settings.json");
		const delegationPath = path.join(ws.agentDir, "orchestrator-delegation.json");
		writeJson(settingsPath, { theme: "dark" });
		writeJson(delegationPath, { mode: "warn", keep: true });
		const beforeSettings = readFileSync(settingsPath, "utf8");
		const setup = createOnboardingHost({ cwd: ws.cwd, trusted: true, modelRegistry: { getAvailable: () => [] } });
		onboardingExtension(setup.host.pi, {
			agentDir: () => ws.agentDir,
			env: {},
			now: () => new Date("2026-01-01T00:00:00.000Z"),
		});
		const scopeGlobal = `Global agent dir — ${ws.agentDir}`;
		setup.selectAnswers.push(
			scopeGlobal,
			"Delegation mode: keep current (current: warn)",
			"enforce",
			"Finish and review",
		);
		setup.confirmAnswers.push(true);
		await setup.host.runCommand("onboarding", "preferences");
		assert.equal(setup.confirmCalls.length, 1);
		assert.match(setup.confirmCalls[0]!.message, /Delegation mode/);
		assert.equal(readJson(delegationPath).mode, "enforce");
		assert.equal(readJson(delegationPath).keep, true);
		assert.equal(readFileSync(settingsPath, "utf8"), beforeSettings);
		assert.equal(readDelegationConfig(ws.cwd, { agentDir: ws.agentDir, env: {} }).config.mode, "enforce");
	} finally {
		ws.cleanup();
	}
});
