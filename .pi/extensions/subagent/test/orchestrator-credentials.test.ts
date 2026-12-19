import assert from "node:assert/strict";
import { test } from "node:test";

import {
	PROVIDER_ENV_VARS,
	authSourceFromRegistry,
	credentialFix,
	providerEnvVar,
} from "../../orchestrator/credentials.ts";

test("authSourceFromRegistry returns configured registry status and prefers it over env vars", () => {
	const registry = {
		getProviderAuthStatus: () => ({ configured: true, source: "auth.json", label: "stored-key" }),
	};
	const auth = authSourceFromRegistry(registry, { DBX_API_KEY: "env-key" });
	assert.deepEqual(auth("dbx"), {
		configured: true,
		source: "auth.json",
		label: "stored-key",
	});
});

test("authSourceFromRegistry falls back to live env vars when registry is unconfigured or throws", () => {
	const unconfigured = authSourceFromRegistry(
		{ getProviderAuthStatus: () => ({ configured: false }) },
		{ DBX_API_KEY: "secret" },
	);
	assert.deepEqual(unconfigured("dbx"), {
		configured: true,
		source: "environment",
		label: "DBX_API_KEY",
	});

	const throwing = authSourceFromRegistry(
		{
			getProviderAuthStatus: () => {
				throw new Error("boom");
			},
		},
		{ DBX_CLAUDE_API_KEY: "token" },
	);
	assert.deepEqual(throwing("dbx-claude"), {
		configured: true,
		source: "environment",
		label: "DBX_CLAUDE_API_KEY",
	});

	const noMethod = authSourceFromRegistry({}, { DBX_RESPONSES_API_KEY: "resp-key" });
	assert.deepEqual(noMethod("dbx-responses"), {
		configured: true,
		source: "environment",
		label: "DBX_RESPONSES_API_KEY",
	});
});

test("authSourceFromRegistry treats missing credentials and blank env vars accurately", () => {
	const missing = authSourceFromRegistry(
		{ getProviderAuthStatus: () => ({ configured: false }) },
		{ DBX_API_KEY: "   " },
	);
	assert.deepEqual(missing("dbx"), { configured: false });

	const unknown = authSourceFromRegistry(
		{
			getProviderAuthStatus: () => {
				throw new Error("unavailable");
			},
		},
		{},
	);
	assert.equal(unknown("dbx"), undefined);
	assert.equal(authSourceFromRegistry({}, {})("dbx"), undefined);
});

test("PROVIDER_ENV_VARS and providerEnvVar resolve dbx and custom providers", () => {
	assert.deepEqual(PROVIDER_ENV_VARS, {});
	assert.equal(providerEnvVar("dbx"), "DBX_API_KEY");
	assert.equal(providerEnvVar("dbx-claude"), "DBX_CLAUDE_API_KEY");
	assert.equal(providerEnvVar("dbx-responses"), "DBX_RESPONSES_API_KEY");
	assert.equal(providerEnvVar("my-custom.provider"), "MY_CUSTOM_PROVIDER_API_KEY");
});

test("credentialFix names the resolved env var, /login, and auth.json", () => {
	const known = credentialFix("dbx");
	assert.match(known, /set DBX_API_KEY/);
	assert.match(known, /run \/login for dbx/);
	assert.match(known, /auth\.json/);

	const unknown = credentialFix("dbx-claude");
	assert.match(unknown, /set DBX_CLAUDE_API_KEY/);
	assert.match(unknown, /run \/login for dbx-claude/);
	assert.match(unknown, /auth\.json/);
});
