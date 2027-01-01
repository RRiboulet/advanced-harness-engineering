import assert from "node:assert/strict";
import { lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { test } from "node:test";

import { inspectHealth } from "../../onboarding/health.ts";
import { createFakeHost } from "./fake-pi.ts";
import { createTempWorkspace, model, writeJson } from "./onboarding-harness.ts";

const ENV_KEYS = [
	"HOME",
	"PI_CODING_AGENT_DIR",
	"PI_ORCHESTRATOR_DELEGATION_CONFIG",
	"PI_ORCHESTRATOR_DELEGATION",
	"GH_TOKEN",
	"GITHUB_TOKEN",
	"JIRA_BASE_URL",
	"JIRA_TOKEN_FILE",
	"BRAVE_API_KEY",
	"DOCKER_HOST",
] as const;

type EnvPatch = Partial<Record<(typeof ENV_KEYS)[number], string | undefined>>;

async function withEnv(patch: EnvPatch, fn: () => Promise<void> | void): Promise<void> {
	const previous = new Map<string, string | undefined>();
	for (const key of new Set([...ENV_KEYS, ...Object.keys(patch)])) {
		previous.set(key, process.env[key]);
		if (!(key in patch) && !ENV_KEYS.includes(key as (typeof ENV_KEYS)[number])) continue;
		const value = key in patch ? patch[key as keyof EnvPatch] : undefined;
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	try {
		await fn();
	} finally {
		for (const [key, value] of previous) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
}

function basePatch(ws: ReturnType<typeof createTempWorkspace>, extra: EnvPatch = {}): EnvPatch {
	return {
		HOME: ws.root,
		PI_CODING_AGENT_DIR: ws.agentDir,
		PI_ORCHESTRATOR_DELEGATION_CONFIG: undefined,
		PI_ORCHESTRATOR_DELEGATION: undefined,
		GH_TOKEN: undefined,
		GITHUB_TOKEN: undefined,
		JIRA_BASE_URL: undefined,
		JIRA_TOKEN_FILE: undefined,
		BRAVE_API_KEY: undefined,
		DOCKER_HOST: undefined,
		...extra,
	};
}

function writeRaw(file: string, content: string): void {
	mkdirSync(path.dirname(file), { recursive: true });
	writeFileSync(file, content, "utf8");
}

function snapshotTree(root: string): Record<string, { type: string; mode: number; content?: string }> {
	const out: Record<string, { type: string; mode: number; content?: string }> = {};
	const walk = (dir: string): void => {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const full = path.join(dir, entry.name);
			const relative = path.relative(root, full);
			const stat = lstatSync(full);
			if (stat.isDirectory()) {
				out[relative] = { type: "dir", mode: stat.mode & 0o777 };
				walk(full);
			} else if (stat.isFile()) {
				out[relative] = {
					type: "file",
					mode: stat.mode & 0o777,
					content: readFileSync(full, "utf8"),
				};
			} else {
				out[relative] = { type: "other", mode: stat.mode & 0o777 };
			}
		}
	};
	walk(root);
	return out;
}

function makeRegistry(models: Record<string, unknown>[], auth?: (provider: string) => unknown) {
	return {
		getAvailable: () => models,
		...(auth ? { getProviderAuthStatus: auth } : {}),
	};
}

function makeCtx(
	ws: ReturnType<typeof createTempWorkspace>,
	options: { trusted?: boolean; modelRegistry?: unknown } = {},
): ReturnType<typeof createFakeHost>["ctx"] {
	return createFakeHost({
		cwd: ws.cwd,
		trusted: options.trusted ?? true,
		modelRegistry: options.modelRegistry as Record<string, unknown> | undefined,
	}).ctx;
}

function healthyProfile(ws: ReturnType<typeof createTempWorkspace>): void {
	writeJson(path.join(ws.agentDir, "onboarding.json"), {
		schemaVersion: 1,
		installedAt: "2026-01-01T00:00:00.000Z",
		status: "completed",
		lastCompletedStep: "review",
		completedAt: "2026-01-01T00:05:00.000Z",
	});
	writeJson(path.join(ws.agentDir, "settings.json"), {
		defaultProvider: "anthropic",
		defaultModel: "claude-test",
		defaultThinkingLevel: "medium",
		codemode: { mode: "on" },
		hideThinkingBlock: true,
		apiKey: "sk-health-setting-secret-123456",
		secretUnrelated: "keep",
	});
	writeJson(path.join(ws.agentDir, "orchestrator-delegation.json"), {
		mode: "warn",
		roles: {
			explore: { inheritModel: true },
			reviewer: { inheritModel: true },
		},
	});
}

test("healthy profile is working, read-only, offline, and redacts sensitive settings", async () => {
	const ws = createTempWorkspace();
	try {
		healthyProfile(ws);
		await withEnv(basePatch(ws), async () => {
			const ctx = makeCtx(ws, {
				modelRegistry: makeRegistry(
					[model("anthropic", "claude-test", "Claude Test")],
					(provider) =>
						provider === "anthropic"
							? { configured: true, source: "environment" }
							: { configured: false },
				),
			});
			const before = snapshotTree(ws.root);
			let fetchCalls = 0;
			const originalFetch = globalThis.fetch;
			globalThis.fetch = (async () => {
				fetchCalls += 1;
				throw new Error("health must not use the network");
			}) as unknown as typeof fetch;
			let result;
			try {
				result = await inspectHealth(ctx);
			} finally {
				globalThis.fetch = originalFetch;
			}
			const after = snapshotTree(ws.root);
			const text = result.lines.join("\n");

			assert.equal(result.blocked, false);
			assert.equal(fetchCalls, 0);
			assert.deepEqual(after, before, "inspectHealth must not write, lock or delete files");
			assert.match(text, /status: working/);
			assert.match(text, /blocked: no/);
			assert.match(text, /onboarding state: .*completed/);
			assert.match(text, /settings: valid/);
			assert.match(text, /models: 1 available across anthropic/);
			assert.match(text, /provider anthropic: 1 model\(s\); auth configured \(environment\)/);
			assert.match(text, /default model: anthropic\/claude-test/);
			assert.match(text, /effective mode: warn/);
			assert.match(text, /all six enabled roles inherit the parent model/);
			assert.match(text, /optional issues \(do not block completion\):/);
			assert.match(text, /apiKey: \(masked\)/);
			assert.match(text, /secretUnrelated: \(masked\)/);
			assert.match(text, /Run \/reload after saving/);
			assert.ok(!text.includes("sk-health-setting-secret-123456"));
			assert.ok(!text.includes("secretUnrelated: keep"));
		});
	} finally {
		ws.cleanup();
	}
});

test("malformed state and settings produce safe required guidance without rewriting or leaking", async () => {
	const ws = createTempWorkspace();
	try {
		writeRaw(path.join(ws.agentDir, "onboarding.json"), '{"schemaVersion":1,"status":');
		writeRaw(path.join(ws.agentDir, "settings.json"), '{"apiKey":"sk-malformed-secret-987654",');
		writeRaw(path.join(ws.agentDir, "mcp.json"), '{"mcpServers":');
		await withEnv(basePatch(ws), async () => {
			const ctx = makeCtx(ws, {
				modelRegistry: makeRegistry([model("anthropic", "claude-test")], () => ({
					configured: true,
					source: "environment",
				})),
			});
			const before = snapshotTree(ws.root);
			const result = await inspectHealth(ctx);
			const after = snapshotTree(ws.root);
			const text = result.lines.join("\n");

			assert.equal(result.blocked, true);
			assert.deepEqual(after, before, "diagnostics must not repair or rewrite malformed files");
			assert.match(text, /status: blocked/);
			assert.match(text, /blocked: yes/);
			assert.match(text, /required issues \(must resolve before completion\):/);
			assert.match(text, /onboarding state is invalid/);
			assert.match(text, /global settings invalid/);
			assert.match(text, /fix: /);
			assert.match(text, /optional integration MCP servers/);
			assert.ok(!text.includes("sk-malformed-secret-987654"));
		});
	} finally {
		ws.cleanup();
	}
});

test("W7-R1 malformed delegation config surfaces safe onboarding health guidance without marker leakage", async () => {
	const ws = createTempWorkspace();
	try {
		healthyProfile(ws);
		const completeMarker = "INERT_7F3A";
		const partialMarker = "PARTIAL_9C2D";
		writeRaw(
			path.join(ws.agentDir, "orchestrator-delegation.json"),
			`{"mode":"warn","probe":${completeMarker}}`,
		);
		writeRaw(
			path.join(ws.cwd, ".pi", "orchestrator.json"),
			`{"version":1,"delegation":{"mode":${partialMarker}}}`,
		);
		await withEnv(basePatch(ws), async () => {
			const ctx = makeCtx(ws, {
				trusted: true,
				modelRegistry: makeRegistry([model("anthropic", "claude-test")], () => ({
					configured: true,
					source: "environment",
				})),
			});
			const before = snapshotTree(ws.root);
			const result = await inspectHealth(ctx);
			const text = result.lines.join("\n");
			assert.deepEqual(snapshotTree(ws.root), before);
			assert.equal(result.blocked, true);
			assert.match(text, /delegation configuration warning: global orchestrator-delegation\.json: invalid JSON/);
			assert.match(text, /delegation configuration warning: project \.pi\/orchestrator\.json: invalid JSON/);
			for (const exposed of [completeMarker, partialMarker, "INERT_7F", "PARTIAL_9C"]) {
				assert.equal(text.includes(exposed), false, `health output must not expose ${exposed}`);
			}
		});
	} finally {
		ws.cleanup();
	}
});

test("effective settings and delegation precedence honor env pins, alternate config path, and trust", async () => {
	const ws = createTempWorkspace();
	try {
		healthyProfile(ws);
		// Global settings model differs from trusted project override.
		writeJson(path.join(ws.agentDir, "settings.json"), {
			defaultProvider: "anthropic",
			defaultModel: "claude-global",
			defaultThinkingLevel: "medium",
		});
		writeJson(path.join(ws.cwd, ".pi", "settings.json"), {
			defaultProvider: "anthropic",
			defaultModel: "claude-project",
		});
		writeJson(path.join(ws.agentDir, "orchestrator-delegation.json"), {
			mode: "off",
			roles: {
				explore: { provider: "anthropic", model: "unavailable-global-pin", inheritModel: false },
			},
		});
		const altConfig = path.join(ws.root, "alt-delegation.json");
		writeJson(altConfig, {
			mode: "off",
			roles: {
				explore: { provider: "anthropic", model: "unavailable-global-pin", inheritModel: false },
			},
		});
		writeJson(path.join(ws.cwd, ".pi", "orchestrator.json"), {
			delegation: {
				mode: "enforce",
				roles: {
					explore: { inheritModel: true },
				},
			},
		});
		const registry = makeRegistry(
			[
				model("anthropic", "claude-global"),
				model("anthropic", "claude-project"),
			],
			() => ({ configured: true, source: "environment" }),
		);

		// Env mode overrides alternate global config and trusted project override.
		await withEnv(
			basePatch(ws, {
				PI_ORCHESTRATOR_DELEGATION_CONFIG: altConfig,
				PI_ORCHESTRATOR_DELEGATION: "warn",
			}),
			async () => {
				const result = await inspectHealth(makeCtx(ws, { trusted: true, modelRegistry: registry }));
				const text = result.lines.join("\n");
				assert.equal(result.blocked, false);
				assert.match(text, /default model: anthropic\/claude-project \(source: project override \(trusted\)\)/);
				assert.match(text, /effective mode: warn \(source: pinned by PI_ORCHESTRATOR_DELEGATION=warn/);
				assert.match(text, /selected by PI_ORCHESTRATOR_DELEGATION_CONFIG/);
				assert.match(text, /saved file mode changes are masked until the variable is unset/);
				assert.match(text, /explore: enabled; inherits parent model/);
			},
		);

		// Without env mode: trusted project overrides alternate global config and clears global role pin.
		await withEnv(basePatch(ws, { PI_ORCHESTRATOR_DELEGATION_CONFIG: altConfig }), async () => {
			const result = await inspectHealth(makeCtx(ws, { trusted: true, modelRegistry: registry }));
			const text = result.lines.join("\n");
			assert.equal(result.blocked, false);
			assert.match(text, /effective mode: enforce \(source: trusted project override/);
			assert.match(text, /explore: enabled; inherits parent model/);
		});

		// Untrusted project: project settings and delegation are ignored (no read, no block).
		writeRaw(path.join(ws.cwd, ".pi", "settings.json"), "{broken-untrusted");
		writeRaw(path.join(ws.cwd, ".pi", "orchestrator.json"), "{broken-untrusted");
		await withEnv(basePatch(ws, { PI_ORCHESTRATOR_DELEGATION_CONFIG: altConfig }), async () => {
			const ctx = makeCtx(ws, { trusted: false, modelRegistry: registry });
			const before = snapshotTree(ws.root);
			const result = await inspectHealth(ctx);
			const text = result.lines.join("\n");
			assert.deepEqual(snapshotTree(ws.root), before);
			assert.match(text, /project settings: ignored \(project is not trusted\)/);
			assert.match(text, /project file: .*skipped \(project not trusted\)/);
			assert.match(text, /default model: anthropic\/claude-global/);
			assert.match(text, /effective mode: off/);
			// The global unavailable role pin is effective only here, and must be flagged.
			assert.equal(result.blocked, true);
			assert.match(text, /delegation role explore selects unavailable model anthropic\/unavailable-global-pin/);
		});
	} finally {
		ws.cleanup();
	}
});

test("model/auth failures and unavailable roles are required; optional integrations never block", async () => {
	const ws = createTempWorkspace();
	try {
		healthyProfile(ws);
		await withEnv(
			basePatch(ws, {
				GH_TOKEN: "ghp_optional_secret_123456",
				BRAVE_API_KEY: "brave_optional_secret_123456",
			}),
			async () => {
				const unauth = await inspectHealth(
					makeCtx(ws, {
						modelRegistry: makeRegistry([model("anthropic", "claude-test")], () => ({
							configured: false,
							source: "stored",
						})),
					}),
				);
				const unauthText = unauth.lines.join("\n");
				assert.equal(unauth.blocked, true);
				assert.match(unauthText, /configured default provider anthropic has no usable authentication/);
				assert.match(unauthText, /fix: Authenticate anthropic in Pi/);
				assert.ok(!unauthText.includes("ghp_optional_secret_123456"));
				assert.ok(!unauthText.includes("brave_optional_secret_123456"));

				// Disappeared configured selection is flagged, not silently replaced.
				const disappeared = await inspectHealth(
					makeCtx(ws, {
						modelRegistry: makeRegistry([model("openai", "gpt-test")], () => ({
							configured: true,
							source: "environment",
						})),
					}),
				);
				const disappearedText = disappeared.lines.join("\n");
				assert.equal(disappeared.blocked, true);
				assert.match(disappearedText, /configured default model anthropic\/claude-test is not in the available registry/);
				assert.match(disappearedText, /Run \/onboarding models to choose an available model/);

				// Registry mock compatibility: getProviderAuthStatus absent -> auth unknown, available model still works.
				const mockCompat = await inspectHealth(
					makeCtx(ws, {
						modelRegistry: makeRegistry([model("anthropic", "claude-test")]),
					}),
				);
				assert.equal(mockCompat.blocked, false);
				assert.match(mockCompat.lines.join("\n"), /auth unknown/);
				assert.match(mockCompat.lines.join("\n"), /authentication status for default provider anthropic is unavailable/);

				// Registry absent must not crash.
				const noRegistry = await inspectHealth(makeCtx(ws));
				assert.equal(noRegistry.blocked, true);
				assert.match(noRegistry.lines.join("\n"), /model registry is unavailable/);

				// Pinned unavailable role is required; disabled role is skipped, not blocked.
				writeJson(path.join(ws.agentDir, "orchestrator-delegation.json"), {
					mode: "warn",
					roles: {
						coder: { provider: "anthropic", model: "missing-model", inheritModel: false },
						oracle: { enabled: false },
					},
				});
				const badRole = await inspectHealth(
					makeCtx(ws, {
						modelRegistry: makeRegistry([model("anthropic", "claude-test")], () => ({
							configured: true,
							source: "environment",
						})),
					}),
				);
				const badRoleText = badRole.lines.join("\n");
				assert.equal(badRole.blocked, true);
				assert.match(badRoleText, /delegation role coder selects unavailable model anthropic\/missing-model/);
				assert.match(badRoleText, /delegation role oracle: disabled \(skipped by configuration\)/);

				// Missing optional integrations alone do not block.
				writeJson(path.join(ws.agentDir, "orchestrator-delegation.json"), { mode: "warn", roles: {} });
				const healthy = await inspectHealth(
					makeCtx(ws, {
						modelRegistry: makeRegistry([model("anthropic", "claude-test")], () => ({
							configured: true,
							source: "environment",
						})),
					}),
				);
				assert.equal(healthy.blocked, false);
				assert.match(healthy.lines.join("\n"), /optional integration MCP servers/);
			},
		);
	} finally {
		ws.cleanup();
	}
});

test("trusted project invalid config blocks; missing state is skipped and never created", async () => {
	const ws = createTempWorkspace();
	try {
		writeJson(path.join(ws.agentDir, "settings.json"), {
			defaultProvider: "anthropic",
			defaultModel: "claude-test",
		});
		writeRaw(path.join(ws.cwd, ".pi", "settings.json"), "{broken-project");
		writeRaw(path.join(ws.cwd, ".pi", "orchestrator.json"), '{"delegation":{"mode":');
		await withEnv(basePatch(ws), async () => {
			const ctx = makeCtx(ws, {
				trusted: true,
				modelRegistry: makeRegistry([model("anthropic", "claude-test")], () => ({
					configured: true,
					source: "environment",
				})),
			});
			const before = snapshotTree(ws.root);
			const result = await inspectHealth(ctx);
			const text = result.lines.join("\n");
			assert.deepEqual(snapshotTree(ws.root), before);
			assert.equal(result.blocked, true);
			assert.match(text, /project settings invalid/);
			assert.match(text, /project delegation configuration invalid/);
			assert.match(text, /onboarding state: .*\(missing; manual \/onboarding remains available\)/);
			assert.match(text, /onboarding invitation state: missing/);
			assert.match(text, /missing \(not a fresh-install marker/);
		});
	} finally {
		ws.cleanup();
	}
});
