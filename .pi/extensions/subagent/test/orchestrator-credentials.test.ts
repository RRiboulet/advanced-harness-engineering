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
	const auth = authSourceFromRegistry(registry, { EXAMPLE_API_KEY: "env-key" });
	assert.deepEqual(auth("example"), {
		configured: true,
		source: "auth.json",
		label: "stored-key",
	});
});

test("authSourceFromRegistry falls back to live env vars when registry is unconfigured or throws", () => {
	const unconfigured = authSourceFromRegistry(
		{ getProviderAuthStatus: () => ({ configured: false }) },
		{ EXAMPLE_API_KEY: "secret" },
	);
	assert.deepEqual(unconfigured("example"), {
		configured: true,
		source: "environment",
		label: "EXAMPLE_API_KEY",
	});

	const throwing = authSourceFromRegistry(
		{
			getProviderAuthStatus: () => {
				throw new Error("boom");
			},
		},
		{ EXAMPLE_ANTHROPIC_API_KEY: "token" },
	);
	assert.deepEqual(throwing("example-anthropic"), {
		configured: true,
		source: "environment",
		label: "EXAMPLE_ANTHROPIC_API_KEY",
	});

	const noMethod = authSourceFromRegistry({}, { EXAMPLE_OPENAI_API_KEY: "resp-key" });
	assert.deepEqual(noMethod("example-openai"), {
		configured: true,
		source: "environment",
		label: "EXAMPLE_OPENAI_API_KEY",
	});
});

test("authSourceFromRegistry treats missing credentials and blank env vars accurately", () => {
	const missing = authSourceFromRegistry(
		{ getProviderAuthStatus: () => ({ configured: false }) },
		{ EXAMPLE_API_KEY: "   " },
	);
	assert.deepEqual(missing("example"), { configured: false });

	const unknown = authSourceFromRegistry(
		{
			getProviderAuthStatus: () => {
				throw new Error("unavailable");
			},
		},
		{},
	);
	assert.equal(unknown("example"), undefined);
	assert.equal(authSourceFromRegistry({}, {})("example"), undefined);
});

test("PROVIDER_ENV_VARS and providerEnvVar resolve example and custom providers", () => {
	assert.deepEqual(PROVIDER_ENV_VARS, {});
	assert.equal(providerEnvVar("example"), "EXAMPLE_API_KEY");
	assert.equal(providerEnvVar("example-anthropic"), "EXAMPLE_ANTHROPIC_API_KEY");
	assert.equal(providerEnvVar("example-openai"), "EXAMPLE_OPENAI_API_KEY");
	assert.equal(providerEnvVar("my-custom.provider"), "MY_CUSTOM_PROVIDER_API_KEY");
});

test("credentialFix names the resolved env var, /login, and auth.json", () => {
	const known = credentialFix("example");
	assert.match(known, /set EXAMPLE_API_KEY/);
	assert.match(known, /run \/login for example/);
	assert.match(known, /auth\.json/);

	const unknown = credentialFix("example-anthropic");
	assert.match(unknown, /set EXAMPLE_ANTHROPIC_API_KEY/);
	assert.match(unknown, /run \/login for example-anthropic/);
	assert.match(unknown, /auth\.json/);
});
