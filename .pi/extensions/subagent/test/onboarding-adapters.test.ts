import assert from "node:assert/strict";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { test } from "node:test";

import {
	INTEGRATION_IDS,
	INTEGRATION_LABELS,
	type IntegrationId,
} from "../../onboarding/constants.ts";
import {
	checkIntegrationLocally,
	checkIntegrationsLocally,
	collectSecretValues,
	redactSecrets,
	runIntegrationFlow,
} from "../../onboarding/integrations.ts";
import { createDefaultDraft, hydrateDraft, sanitizeDraft } from "../../onboarding/draft.ts";
import {
	REFRESH_MODELS_ACTION_LABEL,
	availableModelGroups,
	buildModelAccessReport,
	groupModelsByProvider,
	normalizeRegistryModels,
	providerAuthReport,
	refreshModelAccess,
	refreshProviderAuth,
	type ModelRegistryLike,
} from "../../onboarding/models.ts";
import { createTempWorkspace, model, writeJson } from "./onboarding-harness.ts";

function makeFlowUi(selects: (string | undefined)[], confirms: boolean[]) {
	const notifications: { message: string; type?: string }[] = [];
	const selectCalls: { title: string; options: string[] }[] = [];
	const confirmCalls: { title: string; message: string }[] = [];
	const ctx = {
		hasUI: true,
		mode: "tui",
		cwd: "/tmp",
		ui: {
			notify: (message: string, type?: string) => notifications.push({ message, type }),
			select: async (title: string, options: string[]) => {
				selectCalls.push({ title, options: [...options] });
				return selects.shift();
			},
			confirm: async (title: string, message: string) => {
				confirmCalls.push({ title, message });
				return confirms.shift() ?? false;
			},
		},
	} as any;
	return { ctx, notifications, selectCalls, confirmCalls };
}

const OK_BODY = { cancel: async () => {} };

function fakeResponse(status: number, ok = status >= 200 && status < 300) {
	return { ok, status, body: OK_BODY } as any;
}

test("models: groups only available choices and preserves provider identity for duplicate model IDs", () => {
	const groups = groupModelsByProvider(
		normalizeRegistryModels([
			model("anthropic", "shared-model", "Shared Anthropic"),
			model("openai", "shared-model", "Shared OpenAI"),
			{ provider: "anthropic", id: "shared-model", name: "Duplicate same provider" },
			{ provider: "", id: "missing-provider" },
			{ provider: "openai", id: "" },
		]),
	);
	assert.deepEqual(
		groups.map((group) => group.provider),
		["anthropic", "openai"],
	);
	for (const group of groups) {
		assert.equal(group.models.length, 1);
		assert.equal(group.models[0]!.id, "shared-model");
	}
	assert.equal(groups[0]!.models[0]!.name, "Shared Anthropic");
	assert.equal(groups[1]!.models[0]!.name, "Shared OpenAI");

	const report = buildModelAccessReport({
		getAvailable: () => [
			model("anthropic", "shared-model"),
			model("openai", "shared-model"),
		],
	});
	assert.equal(report.models.length, 2);
	assert.equal(new Set(report.models.map((item) => item.provider)).size, 2);
});

test("models: empty registry returns authentication guidance and a refresh path, not a dead end", () => {
	const registry: ModelRegistryLike = { getAvailable: () => [] };
	const report = buildModelAccessReport(registry);
	assert.equal(report.groups.length, 0);
	assert.equal(report.models.length, 0);
	const guidance = report.guidance.join("\n");
	assert.match(guidance, /\/login/);
	assert.ok(guidance.includes(REFRESH_MODELS_ACTION_LABEL));
	assert.match(report.warnings.join("\n"), /No authenticated provider models are available/);
	assert.deepEqual(availableModelGroups(registry), []);
});

test("models: missing and expired stored credentials produce actionable warnings without leaking secrets", () => {
	const registry: ModelRegistryLike = {
		getAvailable: () => [model("anthropic", "a"), model("openai", "b")],
		getProviderDisplayName: (provider) => (provider === "anthropic" ? "Anthropic" : provider),
		getProviderAuthStatus: (provider) =>
			provider === "anthropic"
				? { configured: false, source: "stored" }
				: { configured: false },
	};
	const report = buildModelAccessReport(registry);
	const anthropic = report.providers.find((item) => item.provider === "anthropic")!;
	const openai = report.providers.find((item) => item.provider === "openai")!;
	assert.equal(anthropic.displayName, "Anthropic");
	assert.equal(anthropic.state, "expired");
	assert.match(anthropic.warning ?? "", /expired or invalid/);
	assert.match(anthropic.warning ?? "", /\/login anthropic/);
	assert.ok((anthropic.guidance ?? "").includes(REFRESH_MODELS_ACTION_LABEL));
	assert.equal(openai.state, "unconfigured");
	assert.match(openai.warning ?? "", /\/login openai/);
	assert.equal(report.warnings.length, 2);
	assert.match(report.guidance.join("\n"), /Refresh available models/);

	const booleanStatus = providerAuthReport(
		{ getProviderAuthStatus: () => false } as ModelRegistryLike,
		"custom",
	);
	assert.equal(booleanStatus.state, "unconfigured");

	const brokenStatus = providerAuthReport(
		{
			getProviderAuthStatus: () => {
				throw new Error("status failed ghp_provider_secret_123456");
			},
		},
		"broken",
	);
	assert.equal(brokenStatus.state, "unknown");
	assert.match(brokenStatus.warning ?? "", /\[REDACTED\]/);
	assert.doesNotMatch(brokenStatus.warning ?? "", /ghp_provider_secret/);

	const registryError = buildModelAccessReport({
		getAvailable: () => [model("anthropic", "a")],
		getProviderAuthStatus: () => ({ configured: true }),
		getError: () => "availability failed token=registry_secret_value",
	} as ModelRegistryLike);
	assert.match(registryError.warnings.join("\n"), /Model registry reported/);
	assert.doesNotMatch(registryError.warnings.join("\n"), /registry_secret_value/);
});

test("models: refresh reloads availability after simulated login and reports errors/timeouts defensively", async () => {
	let available: Record<string, unknown>[] = [];
	let loggedIn = false;
	const refreshCalls: Record<string, unknown>[] = [];
	const registry: ModelRegistryLike = {
		getAvailable: () => available,
		getProviderDisplayName: (provider) => provider,
		getProviderAuthStatus: () => ({ configured: loggedIn, source: "stored" }),
		refresh: async (options) => {
			refreshCalls.push({ ...(options ?? {}) });
			if (!loggedIn) return { aborted: false, errors: new Map() };
			available = [model("anthropic", "claude-live"), model("openai", "claude-live")];
			return { aborted: false, errors: new Map() };
		},
	};

	let report = await refreshModelAccess(registry, { allowNetwork: false, timeoutMs: 500 });
	assert.equal(refreshCalls.length, 1);
	assert.equal(refreshCalls[0]!.allowNetwork, false);
	assert.equal(report.refreshed, true);
	assert.equal(report.models.length, 0);
	assert.match(report.guidance.join("\n"), /\/login/);

	loggedIn = true;
	report = await refreshModelAccess(registry, { allowNetwork: false, timeoutMs: 500 });
	assert.equal(report.models.length, 2);
	assert.deepEqual(report.groups.map((group) => group.provider), ["anthropic", "openai"]);
	assert.equal(report.warnings.some((warning) => /No authenticated/.test(warning)), false);

	const partial: ModelRegistryLike = {
		getAvailable: () => [model("anthropic", "kept")],
		refresh: async () => ({
			aborted: false,
			errors: new Map([["groq", new Error("bad credentials ghp_refresh_secret_123456")]]),
		}),
	};
	const partialReport = await refreshModelAccess(partial, { allowNetwork: false, timeoutMs: 500 });
	assert.equal(partialReport.refreshed, false);
	assert.match(partialReport.errors.join("\n"), /Provider refresh error: groq/);
	assert.doesNotMatch(partialReport.errors.join("\n"), /ghp_refresh_secret/);
	assert.equal(partialReport.models.length, 1);

	const thrown: ModelRegistryLike = {
		getAvailable: () => [model("anthropic", "still-shown")],
		refresh: async () => {
			throw new Error("network down token=throw_secret_value");
		},
	};
	const thrownReport = await refreshModelAccess(thrown, { allowNetwork: false, timeoutMs: 500 });
	assert.equal(thrownReport.refreshed, false);
	assert.match(thrownReport.errors.join("\n"), /refresh failed/);
	assert.doesNotMatch(thrownReport.errors.join("\n"), /throw_secret_value/);
	assert.equal(thrownReport.models.length, 1);

	const hanging: ModelRegistryLike = {
		getAvailable: () => [model("anthropic", "last-known")],
		refresh: () => new Promise(() => {}),
	};
	const started = Date.now();
	const timedOut = await refreshModelAccess(hanging, { allowNetwork: false, timeoutMs: 20 });
	assert.ok(Date.now() - started < 1000, "hanging refresh must be bounded");
	assert.equal(timedOut.timedOut, true);
	assert.equal(timedOut.refreshed, false);
	assert.match(timedOut.errors.join("\n"), /timed out/);
	assert.equal(timedOut.models.length, 1);

	const noRefresh = await refreshModelAccess({ getAvailable: () => [] }, { timeoutMs: 50 });
	assert.equal(noRefresh.refreshAttempted, false);
	assert.match(noRefresh.errors.join("\n"), /refresh is unavailable/);
});

test("models: provider auth refresh resolves credentials or returns actionable redacted warnings", async () => {
	let status = { configured: false, source: "stored" };
	const working: ModelRegistryLike = {
		getProviderAuthStatus: () => status,
		getProviderAuth: async () => {
			status = { configured: true, source: "stored" };
			return { auth: { apiKey: "resolved_secret_value" } };
		},
	};
	const resolved = await refreshProviderAuth(working, "anthropic", { timeoutMs: 200 });
	assert.equal(resolved.resolved, true);
	assert.equal(resolved.report.state, "configured");
	assert.equal(resolved.warning, undefined);
	assert.doesNotMatch(JSON.stringify(resolved), /resolved_secret_value/);

	const missing = await refreshProviderAuth(
		{
			getProviderAuthStatus: () => ({ configured: false, source: "stored" }),
			getProviderAuth: async () => undefined,
		},
		"anthropic",
		{ timeoutMs: 200 },
	);
	assert.equal(missing.resolved, false);
	assert.match(missing.warning ?? "", /\/login anthropic/);

	const failing = await refreshProviderAuth(
		{
			getProviderAuthStatus: () => ({ configured: false, source: "stored" }),
			getProviderAuth: async () => {
				throw new Error("token refresh failed: Bearer auth_secret_value_123456");
			},
		},
		"anthropic",
		{ timeoutMs: 200 },
	);
	assert.equal(failing.resolved, false);
	assert.match(failing.warning ?? "", /\[REDACTED\]/);
	assert.doesNotMatch(failing.warning ?? "", /auth_secret_value/);

	const hanging = await refreshProviderAuth(
		{
			getProviderAuthStatus: () => ({ configured: false, source: "stored" }),
			getProviderAuth: () => new Promise(() => {}),
		},
		"anthropic",
		{ timeoutMs: 20 },
	);
	assert.equal(hanging.timedOut, true);
	assert.equal(hanging.resolved, false);
	assert.match(hanging.warning ?? "", /timed out/);
});

test("integrations: local checks distinguish presence/config/auth with unverified connectivity and redact secrets", () => {
	const ws = createTempWorkspace();
	try {
		const tokenFile = path.join(ws.root, "jira-token");
		writeFileSync(tokenFile, "jira_plain_sentinel_value\n", "utf8");
		writeJson(path.join(ws.agentDir, "mcp.json"), {
			mcpServers: { docs: { url: "https://example.invalid/mcp", enabled: true } },
		});
		writeJson(path.join(ws.cwd, ".devcontainer", "devcontainer.json"), { name: "test" });
		const binDir = path.join(ws.root, "bin");
		mkdirSync(binDir, { recursive: true });
		const gh = path.join(binDir, "gh");
		writeFileSync(gh, "#!/bin/sh\nexit 0\n", "utf8");
		chmodSync(gh, 0o755);

		const env = {
			PATH: binDir,
			GH_TOKEN: "ghp_integration_sentinel_123456",
			JIRA_BASE_URL: "https://jira.example.invalid",
			JIRA_TOKEN_FILE: tokenFile,
			BRAVE_API_KEY: "brave_integration_sentinel",
		};
		const results = checkIntegrationsLocally({
			env,
			cwd: ws.cwd,
			agentDir: ws.agentDir,
			trusted: true,
			now: new Date("2026-01-01T00:00:00.000Z"),
		});
		assert.deepEqual(Object.keys(results).sort(), [...INTEGRATION_IDS].sort());
		for (const id of INTEGRATION_IDS) {
			assert.equal(results[id]!.evidence.verification, "unverified", `${id} must stay unverified locally`);
		}
		assert.equal(results.gh!.evidence.presence, "present");
		assert.equal(results.gh!.evidence.configuration, "configured");
		assert.equal(results.gh!.evidence.authentication, "configured");
		assert.match(results.gh!.detail, /does not prove/);
		assert.equal(results.jira!.evidence.configuration, "configured");
		assert.equal(results.jira!.evidence.authentication, "configured");
		assert.equal(results.brave!.evidence.authentication, "configured");
		assert.equal(results.brave!.status, "configured");
		assert.equal(results.mcp!.evidence.configuration, "configured");
		assert.equal(results.mcp!.evidence.authentication, "unknown");
		assert.equal(results.devcontainers!.evidence.configuration, "configured");
		assert.equal(results.docker!.evidence.presence, "missing");
		assert.equal(results.docker!.evidence.authentication, "not-applicable");

		const serialized = JSON.stringify(results);
		assert.doesNotMatch(serialized, /ghp_integration_sentinel/);
		assert.doesNotMatch(serialized, /brave_integration_sentinel/);
		assert.doesNotMatch(serialized, /jira_plain_sentinel_value/);
		assert.doesNotMatch(serialized, /"verification":"verified"/);

		const secrets = collectSecretValues(env, ["extra_sentinel_value"]);
		assert.ok(secrets.includes("ghp_integration_sentinel_123456"));
		assert.ok(secrets.includes("brave_integration_sentinel"));
		assert.ok(secrets.includes("extra_sentinel_value"));
		assert.ok(!secrets.includes(tokenFile), "token file path is not a secret");
		const redacted = redactSecrets(
			`token=ghp_integration_sentinel_123456 Bearer extra_sentinel_value`,
			secrets,
		);
		assert.doesNotMatch(redacted, /ghp_integration_sentinel_123456|extra_sentinel_value/);
	} finally {
		ws.cleanup();
	}
});

test("integrations: Brave probe consent, success, auth failure, timeout, missing key, and redaction continue safely", async () => {
	const ws = createTempWorkspace();
	try {
		const action = "Verify Brave key (network request; asks first)";
		const key = "brave_flow_sentinel_value";
		const base = {
			cwd: ws.cwd,
			agentDir: ws.agentDir,
			trusted: true,
			now: new Date("2026-01-01T00:00:00.000Z"),
		};
		const env = { BRAVE_API_KEY: key };

		// Missing credentials: no confirmation, no network request, actionable next steps.
		const missingUi = makeFlowUi([action, "Done"], []);
		let fetchCalls = 0;
		await runIntegrationFlow("brave", {
			...base,
			ctx: missingUi.ctx,
			env: {},
			fetchImpl: (async () => {
				fetchCalls += 1;
				return fakeResponse(200);
			}) as any,
		});
		assert.equal(fetchCalls, 0);
		assert.equal(missingUi.confirmCalls.length, 0);
		assert.ok(missingUi.notifications.some((item) => /missing or invalid/.test(item.message)));

		// Refused consent: no network request; status skipped and marked skipped.
		const refusedUi = makeFlowUi([action, "Done"], [false]);
		fetchCalls = 0;
		const skipped = await runIntegrationFlow("brave", {
			...base,
			ctx: refusedUi.ctx,
			env,
			fetchImpl: (async () => {
				fetchCalls += 1;
				return fakeResponse(200);
			}) as any,
		});
		assert.equal(fetchCalls, 0);
		assert.equal(refusedUi.confirmCalls.length, 1);
		assert.equal(skipped.status, "skipped");
		assert.equal(skipped.evidence.verification, "skipped");

		// Successful consent-gated verification.
		const okUi = makeFlowUi([action, "Done"], [true]);
		fetchCalls = 0;
		let seenHeaders: Record<string, string> = {};
		const verified = await runIntegrationFlow("brave", {
			...base,
			ctx: okUi.ctx,
			env,
			fetchImpl: (async (_url: string, init: RequestInit) => {
				fetchCalls += 1;
				seenHeaders = init.headers as Record<string, string>;
				return fakeResponse(200);
			}) as any,
		});
		assert.equal(fetchCalls, 1);
		assert.equal(seenHeaders["X-Subscription-Token"], key);
		assert.equal(verified.status, "configured");
		assert.equal(verified.evidence.verification, "verified");
		assert.doesNotMatch(JSON.stringify(verified), new RegExp(key));
		assert.doesNotMatch(JSON.stringify(okUi.notifications), new RegExp(key));

		// HTTP 401 authentication failure followed by continued navigation.
		const authUi = makeFlowUi([action, "Show setup guidance", "Done"], [true]);
		fetchCalls = 0;
		const authFailed = await runIntegrationFlow("brave", {
			...base,
			ctx: authUi.ctx,
			env,
			fetchImpl: (async () => {
				fetchCalls += 1;
				return fakeResponse(401, false);
			}) as any,
		});
		assert.equal(fetchCalls, 1);
		assert.equal(authFailed.status, "warning");
		assert.match(authFailed.summary, /authentication failed \(HTTP 401\)/);
		assert.match(authFailed.detail, /BRAVE_API_KEY/);
		assert.equal(authFailed.evidence.authentication, "invalid");
		assert.equal(authFailed.evidence.verification, "failed");
		assert.ok(authUi.notifications.some((item) => /Brave web search setup/.test(item.message)));
		assert.doesNotMatch(JSON.stringify(authFailed), new RegExp(key));
		assert.doesNotMatch(JSON.stringify(authUi.notifications), new RegExp(key));

		// Timeout: bounded even when the stub never settles.
		const timeoutUi = makeFlowUi([action, "Done"], [true]);
		fetchCalls = 0;
		const started = Date.now();
		const timedOut = await runIntegrationFlow("brave", {
			...base,
			ctx: timeoutUi.ctx,
			env,
			probeTimeoutMs: 20,
			fetchImpl: (async () => {
				fetchCalls += 1;
				return new Promise(() => {});
			}) as any,
		});
		assert.ok(Date.now() - started < 1000, "Brave timeout must be bounded");
		assert.equal(fetchCalls, 1);
		assert.equal(timedOut.status, "warning");
		assert.match(timedOut.summary, /timed out/);
		assert.equal(timedOut.evidence.verification, "failed");
		assert.doesNotMatch(JSON.stringify(timedOut), new RegExp(key));

		// Thrown error containing the secret is redacted and does not keep "configured".
		const errorUi = makeFlowUi([action, "Done"], [true]);
		fetchCalls = 0;
		const errored = await runIntegrationFlow("brave", {
			...base,
			ctx: errorUi.ctx,
			env,
			fetchImpl: (async () => {
				fetchCalls += 1;
				throw new Error(`connect failed key=${key}`);
			}) as any,
		});
		assert.equal(fetchCalls, 1);
		assert.equal(errored.status, "warning");
		assert.match(errored.summary, /could not complete/);
		assert.match(errored.detail, /\[REDACTED\]/);
		assert.doesNotMatch(JSON.stringify(errored), new RegExp(key));
		assert.doesNotMatch(JSON.stringify(errorUi.notifications), new RegExp(key));
	} finally {
		ws.cleanup();
	}
});

test("integrations: GitHub CLI probe gates exec and handles nonzero, timeout, throw, and redaction", async () => {
	const ws = createTempWorkspace();
	try {
		const action = "Verify GitHub login (network check; asks first)";
		const token = "ghp_gh_flow_sentinel_123456";
		const base = {
			cwd: ws.cwd,
			agentDir: ws.agentDir,
			trusted: true,
			env: { GH_TOKEN: token },
			now: new Date("2026-01-01T00:00:00.000Z"),
		};

		const refusedUi = makeFlowUi([action, "Done"], [false]);
		let execCalls = 0;
		const skipped = await runIntegrationFlow("gh", {
			...base,
			ctx: refusedUi.ctx,
			execImpl: async () => {
				execCalls += 1;
				return { code: 0 };
			},
		});
		assert.equal(execCalls, 0);
		assert.equal(skipped.status, "skipped");
		assert.equal(skipped.evidence.verification, "skipped");

		const okUi = makeFlowUi([action, "Done"], [true]);
		execCalls = 0;
		let observed: { command?: string; args?: string[] } = {};
		const verified = await runIntegrationFlow("gh", {
			...base,
			ctx: okUi.ctx,
			execImpl: async (command, args) => {
				execCalls += 1;
				observed = { command, args };
				return { code: 0, stdout: token, stderr: token };
			},
		});
		assert.equal(execCalls, 1);
		assert.equal(observed.command, "gh");
		assert.deepEqual(observed.args, ["auth", "status"]);
		assert.equal(verified.status, "configured");
		assert.equal(verified.evidence.verification, "verified");
		assert.doesNotMatch(JSON.stringify(verified), new RegExp(token));
		assert.doesNotMatch(JSON.stringify(okUi.notifications), new RegExp(token));

		const failUi = makeFlowUi([action, "Done"], [true]);
		const failed = await runIntegrationFlow("gh", {
			...base,
			ctx: failUi.ctx,
			execImpl: async () => ({ code: 1, stdout: token, stderr: `token=${token}` }),
		});
		assert.equal(failed.status, "warning");
		assert.match(failed.summary, /did not pass \(exit code 1\)/);
		assert.match(failed.detail, /gh auth login/);
		assert.equal(failed.evidence.verification, "failed");
		assert.doesNotMatch(JSON.stringify(failed), new RegExp(token));
		assert.doesNotMatch(JSON.stringify(failUi.notifications), new RegExp(token));

		const throwUi = makeFlowUi([action, "Done"], [true]);
		const threw = await runIntegrationFlow("gh", {
			...base,
			ctx: throwUi.ctx,
			execImpl: async () => {
				throw new Error(`spawn failed GH_TOKEN=${token}`);
			},
		});
		assert.equal(threw.status, "warning");
		assert.match(threw.detail, /\[REDACTED\]/);
		assert.doesNotMatch(JSON.stringify(threw), new RegExp(token));
		assert.doesNotMatch(JSON.stringify(throwUi.notifications), new RegExp(token));

		const timeoutUi = makeFlowUi([action, "Done"], [true]);
		const started = Date.now();
		const timedOut = await runIntegrationFlow("gh", {
			...base,
			ctx: timeoutUi.ctx,
			probeTimeoutMs: 20,
			execImpl: async () => new Promise(() => {}),
		});
		assert.ok(Date.now() - started < 1000, "gh timeout must be bounded");
		assert.equal(timedOut.status, "warning");
		assert.match(timedOut.summary, /timed out/);
		assert.equal(timedOut.evidence.verification, "failed");
		assert.doesNotMatch(JSON.stringify(timedOut), new RegExp(token));
	} finally {
		ws.cleanup();
	}
});

test("integrations: Jira probe guides setup, gates consent, refuses malformed tokens, and redacts the PAT", async () => {
	const ws = createTempWorkspace();
	try {
		const action = "Verify Jira connection (network request; asks first)";
		const token = "jira_sentinel_token_value";
		const tokenFile = path.join(ws.root, "jira-token");
		writeFileSync(tokenFile, `${token}\n`, "utf8");
		const base = {
			cwd: ws.cwd,
			agentDir: ws.agentDir,
			trusted: true,
			now: new Date("2026-01-01T00:00:00.000Z"),
		};
		const env = {
			JIRA_BASE_URL: "https://jira.example.invalid",
			JIRA_TOKEN_FILE: tokenFile,
		};

		// Missing credentials: no prompt, no request, actionable guidance.
		const missingUi = makeFlowUi([action, "Done"], []);
		let fetchCalls = 0;
		await runIntegrationFlow("jira", {
			...base,
			ctx: missingUi.ctx,
			env: {},
			fetchImpl: (async () => {
				fetchCalls += 1;
				return fakeResponse(200);
			}) as any,
		});
		assert.equal(fetchCalls, 0);
		assert.equal(missingUi.confirmCalls.length, 0);
		assert.ok(missingUi.notifications.some((item) => /Jira is not configured/.test(item.message)));

		// Refused consent: no request.
		const refusedUi = makeFlowUi([action, "Done"], [false]);
		const skipped = await runIntegrationFlow("jira", {
			...base,
			ctx: refusedUi.ctx,
			env,
			fetchImpl: (async () => {
				fetchCalls += 1;
				return fakeResponse(200);
			}) as any,
		});
		assert.equal(fetchCalls, 0);
		assert.equal(skipped.status, "skipped");
		assert.equal(skipped.evidence.verification, "skipped");
		assert.doesNotMatch(JSON.stringify(skipped), new RegExp(token));

		// Successful probe sends the existing PAT only to the Jira endpoint.
		const okUi = makeFlowUi([action, "Done"], [true]);
		fetchCalls = 0;
		let observedUrl = "";
		let observedAuth = "";
		const verified = await runIntegrationFlow("jira", {
			...base,
			ctx: okUi.ctx,
			env,
			fetchImpl: (async (url: string, init: RequestInit) => {
				fetchCalls += 1;
				observedUrl = url;
				observedAuth = (init.headers as Record<string, string>).Authorization ?? "";
				return fakeResponse(200);
			}) as any,
		});
		assert.equal(fetchCalls, 1);
		assert.equal(observedUrl, "https://jira.example.invalid/rest/api/3/myself");
		assert.equal(observedAuth, `Bearer ${token}`);
		assert.equal(verified.status, "configured");
		assert.equal(verified.evidence.verification, "verified");
		assert.doesNotMatch(JSON.stringify(verified), new RegExp(token));
		assert.doesNotMatch(JSON.stringify(okUi.notifications), new RegExp(token));

		// Auth failure returns actionable guidance and stays safe.
		const authUi = makeFlowUi([action, "Done"], [true]);
		const authFailed = await runIntegrationFlow("jira", {
			...base,
			ctx: authUi.ctx,
			env,
			fetchImpl: (async () => fakeResponse(401, false)) as any,
		});
		assert.equal(authFailed.status, "warning");
		assert.match(authFailed.summary, /authentication failed \(HTTP 401\)/);
		assert.match(authFailed.detail, /PAT/);
		assert.equal(authFailed.evidence.authentication, "invalid");
		assert.equal(authFailed.evidence.verification, "failed");
		assert.doesNotMatch(JSON.stringify(authFailed), new RegExp(token));

		// Timeout and thrown errors are bounded/redacted.
		const timeoutUi = makeFlowUi([action, "Done"], [true]);
		const started = Date.now();
		const timedOut = await runIntegrationFlow("jira", {
			...base,
			ctx: timeoutUi.ctx,
			env,
			probeTimeoutMs: 20,
			fetchImpl: (async () => new Promise(() => {})) as any,
		});
		assert.ok(Date.now() - started < 1000, "Jira timeout must be bounded");
		assert.match(timedOut.summary, /timed out/);
		assert.equal(timedOut.evidence.verification, "failed");
		assert.doesNotMatch(JSON.stringify(timedOut), new RegExp(token));

		const throwUi = makeFlowUi([action, "Done"], [true]);
		const threw = await runIntegrationFlow("jira", {
			...base,
			ctx: throwUi.ctx,
			env,
			fetchImpl: (async () => {
				throw new Error(`request failed Authorization: Bearer ${token}`);
			}) as any,
		});
		assert.equal(threw.status, "warning");
		assert.match(threw.detail, /\[REDACTED\]/);
		assert.doesNotMatch(JSON.stringify(threw), new RegExp(token));
		assert.doesNotMatch(JSON.stringify(throwUi.notifications), new RegExp(token));

		// Malformed token file: no request, actionable failure, token content not echoed.
		const malformedFile = path.join(ws.root, "jira-malformed");
		const malformedToken = "jira sentinel token with spaces";
		writeFileSync(malformedFile, malformedToken, "utf8");
		const malformedUi = makeFlowUi([action, "Done"], [true]);
		fetchCalls = 0;
		const malformed = await runIntegrationFlow("jira", {
			...base,
			ctx: malformedUi.ctx,
			env: { JIRA_BASE_URL: "https://jira.example.invalid", JIRA_TOKEN_FILE: malformedFile },
			fetchImpl: (async () => {
				fetchCalls += 1;
				return fakeResponse(200);
			}) as any,
		});
		assert.equal(fetchCalls, 0);
		assert.equal(malformed.status, "warning");
		assert.match(malformed.summary, /token file could not be used/);
		assert.match(malformed.detail, /single-line PAT/);
		assert.doesNotMatch(JSON.stringify(malformed), /jira sentinel token with spaces/);
		assert.doesNotMatch(JSON.stringify(malformedUi.notifications), /jira sentinel token with spaces/);
	} finally {
		ws.cleanup();
	}
});

test("integrations: Jira requires HTTPS and confirmation identifies the sanitized origin before sending the PAT", async () => {
	const ws = createTempWorkspace();
	try {
		const action = "Verify Jira connection (network request; asks first)";
		const token = "jira_https_sentinel_token_value";
		const tokenFile = path.join(ws.root, "jira-token");
		writeFileSync(tokenFile, `${token}\n`, "utf8");
		const base = {
			cwd: ws.cwd,
			agentDir: ws.agentDir,
			trusted: true,
			now: new Date("2026-01-01T00:00:00.000Z"),
		};

		for (const rawBaseUrl of [
			"http://jira.example.invalid",
			"https://user:pass@jira.example.invalid",
			"https://jira.example.invalid/?query=1",
			"https://jira.example.invalid/#fragment",
			"not-a-url",
		]) {
			const local = checkIntegrationLocally("jira", {
				...base,
				env: { JIRA_BASE_URL: rawBaseUrl, JIRA_TOKEN_FILE: tokenFile },
			});
			assert.notEqual(local.status, "configured", `${rawBaseUrl} must not be accepted`);
			assert.equal(local.evidence.verification, "unverified");
			assert.doesNotMatch(JSON.stringify(local), new RegExp(token));
		}

		let fetchCalls = 0;
		const httpUi = makeFlowUi([action, "Done"], [true]);
		await runIntegrationFlow("jira", {
			...base,
			ctx: httpUi.ctx,
			env: { JIRA_BASE_URL: "http://jira.example.invalid", JIRA_TOKEN_FILE: tokenFile },
			fetchImpl: (async () => {
				fetchCalls += 1;
				return fakeResponse(200);
			}) as any,
		});
		assert.equal(fetchCalls, 0, "plaintext HTTP must never receive the PAT");
		assert.equal(httpUi.confirmCalls.length, 0);
		assert.ok(httpUi.notifications.some((item) => /https/i.test(item.message)));
		assert.doesNotMatch(JSON.stringify(httpUi.notifications), new RegExp(token));

		const okUi = makeFlowUi([action, "Done"], [true]);
		let observedUrl = "";
		let observedAuth = "";
		const verified = await runIntegrationFlow("jira", {
			...base,
			ctx: okUi.ctx,
			env: {
				JIRA_BASE_URL: "https://jira.example.invalid:8443/context/",
				JIRA_TOKEN_FILE: tokenFile,
			},
			fetchImpl: (async (url: string, init: RequestInit) => {
				fetchCalls += 1;
				observedUrl = url;
				observedAuth = (init.headers as Record<string, string>).Authorization ?? "";
				return fakeResponse(200);
			}) as any,
		});
		assert.equal(fetchCalls, 1);
		assert.equal(okUi.confirmCalls.length, 1);
		const confirmation = `${okUi.confirmCalls[0]!.title}\n${okUi.confirmCalls[0]!.message}`;
		assert.match(confirmation, /https:\/\/jira\.example\.invalid:8443/);
		assert.doesNotMatch(confirmation, /\/context\//);
		assert.doesNotMatch(confirmation, new RegExp(token));
		assert.equal(observedUrl, "https://jira.example.invalid:8443/context/rest/api/3/myself");
		assert.equal(observedAuth, `Bearer ${token}`);
		assert.equal(verified.status, "configured");
		assert.equal(verified.evidence.verification, "verified");
		assert.doesNotMatch(JSON.stringify(verified), new RegExp(token));
		assert.doesNotMatch(JSON.stringify(okUi.notifications), new RegExp(token));
	} finally {
		ws.cleanup();
	}
});

test("integrations: MCP config parse failures use fixed diagnostics without parser excerpts or secrets", () => {
	const ws = createTempWorkspace();
	try {
		const sentinel = "ghp_mcp_parser_secret_sentinel_123456";
		writeFileSync(
			path.join(ws.agentDir, "mcp.json"),
			`{"mcpServers": {"docs": {"token": "${sentinel}"}`,
			"utf8",
		);
		const result = checkIntegrationLocally("mcp", {
			env: {},
			cwd: ws.cwd,
			agentDir: ws.agentDir,
			trusted: false,
			now: new Date("2026-01-01T00:00:00.000Z"),
		});
		assert.equal(result.status, "warning");
		assert.equal(result.evidence.configuration, "invalid");
		assert.match(result.summary, /invalid JSON/);
		assert.doesNotMatch(result.summary, /Unexpected|Expected|after property|at position/i);
		assert.doesNotMatch(JSON.stringify(result), new RegExp(sentinel));
	} finally {
		ws.cleanup();
	}
});

test("draft: integration progress stores structured evidence and fixed diagnostics, never raw free text", () => {
	const rawFreeText = "Unexpected token in JSON raw-secret-free-sentinel-123";
	const evidence = {
		presence: "present",
		configuration: "configured",
		authentication: "configured",
		verification: "verified",
	} as const;
	const sanitized = sanitizeDraft({
		...createDefaultDraft(),
		integrationResults: {
			brave: {
				status: "warning",
				summary: rawFreeText,
				detail: rawFreeText,
				checkedAt: "2026-01-01T00:00:00.000Z",
				evidence,
			},
		},
	} as any);
	const serialized = JSON.stringify(sanitized);
	assert.doesNotMatch(serialized, /raw-secret-free-sentinel/);
	assert.doesNotMatch(serialized, /Unexpected token/);
	const persisted = (sanitized.integrationResults as Record<string, any>).brave;
	assert.equal(persisted.status, "warning");
	assert.deepEqual(persisted.evidence, evidence);
	assert.equal(persisted.checkedAt, "2026-01-01T00:00:00.000Z");
	assert.match(persisted.summary, /warning/i);
	assert.doesNotMatch(persisted.detail, /raw-secret-free-sentinel/);

	const hydrated = hydrateDraft({
		...(sanitized as any),
		integrationResults: {
			brave: {
				status: "warning",
				summary: rawFreeText,
				detail: rawFreeText,
				checkedAt: "not-a-timestamp-secret-marker",
				evidence: { ...evidence, presence: "raw free text" },
			},
		},
	});
	const hydratedSerialized = JSON.stringify(hydrated);
	assert.doesNotMatch(hydratedSerialized, /raw-secret-free-sentinel/);
	assert.doesNotMatch(hydratedSerialized, /Unexpected token/);
	assert.doesNotMatch(hydratedSerialized, /not-a-timestamp-secret-marker/);
	assert.doesNotMatch(hydratedSerialized, /raw free text/);
	assert.equal(hydrated.integrationResults.brave?.status, "warning");
	assert.equal((hydrated.integrationResults.brave as any).evidence.presence, "unknown");
	assert.equal((hydrated.integrationResults.brave as any).evidence.verification, "verified");
});

test("integrations: MCP, Docker, and devcontainer probes fail safely and stay bounded", async () => {
	const ws = createTempWorkspace();
	try {
		writeJson(path.join(ws.agentDir, "mcp.json"), {
			mcpServers: { docs: { url: "https://example.invalid/mcp", enabled: true } },
		});
		writeJson(path.join(ws.cwd, ".devcontainer", "devcontainer.json"), { name: "test" });
		const base = {
			cwd: ws.cwd,
			agentDir: ws.agentDir,
			trusted: true,
			env: {},
			now: new Date("2026-01-01T00:00:00.000Z"),
		};

		const mcpAction = "Check configured MCP servers (connects servers; asks first)";
		const mcpActionRefused = makeFlowUi([mcpAction, "Done"], [false]);
		let execCalls = 0;
		const mcpSkipped = await runIntegrationFlow("mcp", {
			...base,
			ctx: mcpActionRefused.ctx,
			execImpl: async () => {
				execCalls += 1;
				return { code: 0 };
			},
		});
		assert.equal(execCalls, 0);
		assert.equal(mcpSkipped.status, "skipped");

		const mcpFailUi = makeFlowUi([mcpAction, "Done"], [true]);
		const mcpFailed = await runIntegrationFlow("mcp", {
			...base,
			ctx: mcpFailUi.ctx,
			execImpl: async () => ({ code: 2, stdout: "secret-output-value", stderr: "secret-output-value" }),
		});
		assert.equal(mcpFailed.status, "warning");
		assert.match(mcpFailed.summary, /reported a problem \(exit code 2\)/);
		assert.equal(mcpFailed.evidence.verification, "failed");
		assert.doesNotMatch(JSON.stringify(mcpFailed), /secret-output-value/);
		assert.doesNotMatch(JSON.stringify(mcpFailUi.notifications), /secret-output-value/);

		const mcpTimeoutUi = makeFlowUi([mcpAction, "Done"], [true]);
		const started = Date.now();
		const mcpTimedOut = await runIntegrationFlow("mcp", {
			...base,
			ctx: mcpTimeoutUi.ctx,
			probeTimeoutMs: 20,
			execImpl: async () => new Promise(() => {}),
		});
		assert.ok(Date.now() - started < 1000, "MCP timeout must be bounded");
		assert.match(mcpTimedOut.summary, /timed out/);
		assert.equal(mcpTimedOut.evidence.verification, "failed");

		const dockerAction = "Check Docker CLI (local command; asks first)";
		const dockerOkUi = makeFlowUi([dockerAction, "Done"], [true]);
		const dockerOk = await runIntegrationFlow("docker", {
			...base,
			ctx: dockerOkUi.ctx,
			execImpl: async (command, args) => {
				assert.equal(command, "docker");
				assert.deepEqual(args, ["--version"]);
				return { code: 0 };
			},
		});
		assert.equal(dockerOk.status, "configured");
		assert.match(dockerOk.summary, /daemon connectivity not verified/);
		assert.equal(dockerOk.evidence.verification, "verified");

		const dockerThrowUi = makeFlowUi([dockerAction, "Done"], [true]);
		const dockerErr = await runIntegrationFlow("docker", {
			...base,
			ctx: dockerThrowUi.ctx,
			execImpl: async () => {
				throw new Error("spawn docker ENOENT");
			},
		});
		assert.equal(dockerErr.status, "warning");
		assert.match(dockerErr.summary, /could not run/);
		assert.match(dockerErr.detail, /Install the docker CLI/);
		assert.equal(dockerErr.evidence.verification, "failed");

		const devAction = "Check devcontainer CLI (local command; asks first)";
		const devUi = makeFlowUi([devAction, "Done"], [true]);
		const startedDev = Date.now();
		const devTimedOut = await runIntegrationFlow("devcontainers", {
			...base,
			ctx: devUi.ctx,
			probeTimeoutMs: 20,
			execImpl: async () => new Promise(() => {}),
		});
		assert.ok(Date.now() - startedDev < 1000, "devcontainer timeout must be bounded");
		assert.equal(devTimedOut.status, "warning");
		assert.match(devTimedOut.summary, /timed out/);
		assert.equal(devTimedOut.evidence.verification, "failed");

		// Local outputs carry explicit labels/evidence for every integration id.
		const local = checkIntegrationLocally("gh", {
			env: { PATH: "", GH_TOKEN: "ghp_locally_detected_123456" },
			cwd: ws.cwd,
			agentDir: ws.agentDir,
			trusted: true,
		});
		assert.equal(local.label, INTEGRATION_LABELS.gh as string);
		assert.equal(local.evidence.verification, "unverified");
		for (const id of INTEGRATION_IDS as readonly IntegrationId[]) {
			const result = checkIntegrationLocally(id, {
				env: {},
				cwd: ws.cwd,
				agentDir: ws.agentDir,
				trusted: false,
			});
			assert.equal(result.id, id);
			assert.equal(typeof result.evidence.presence, "string");
		}
	} finally {
		ws.cleanup();
	}
});
