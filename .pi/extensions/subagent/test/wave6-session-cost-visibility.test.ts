import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { test } from "node:test";

import {
	formatSessionCostDetails,
	formatSessionCostStatus,
	renderSessionCostFooterLines,
	summarizeMainSessionUsage,
} from "../../session-cost/cost.ts";
import {
	compactConfiguredLimits,
	createUnavailableConfiguredLimits,
	formatAuthorizedVerifiedCostOutput,
	formatLimitDetail,
	formatLimitGroupProvenance,
	projectAuthorizedRunGroup,
	readConfiguredLimits,
} from "../../session-cost/limits.ts";
import sessionCostExtension from "../../session-cost/index.ts";
import { summarizeVerifiedCost } from "../../../../tools/bench/lib/verified-cost.mjs";
import { GATE_ENTRY_TYPE, GATE_LOOP_ENTRY_TYPE } from "../../orchestrator/gate.ts";
import { ADVISOR_ENTRY_TYPE } from "../../orchestrator/advisor.ts";
import { STRICT_PROGRESS_CONTRACT_VERSION, STRICT_PROGRESS_LEDGER_KIND } from "../../orchestrator/strict-progress.ts";
import { withHarness } from "./support/lifecycle-harness.ts";
import { waitFor } from "./helpers.ts";

const SECRET_SK = "sk-live-secret-1234567890abcdef";
const SECRET_GH = "ghp_1234567890abcdefghijklmnopqrstuvwxyz";
const SECRET_BEARER = "Bearer eyJhbGciOiJIUzI1NiJ9.secretpayload.signature";

function assistantUsage(usage: Record<string, unknown>) {
	return { type: "message", message: { role: "assistant", usage } };
}

function gateEntry(attempts: number, attemptCap = 5) {
	return {
		type: "custom",
		customType: GATE_ENTRY_TYPE,
		data: {
			version: 2, kind: "attention", decision: "continue", outcome: "completed", at: 1,
			scope: "parent", attempts, attemptCap, remainingAttempts: Math.max(0, attemptCap - attempts),
			blockedBy: ["verification"], blockedConditions: ["verification"], blockedEvidence: {},
			verification: null, override: null, reason: "blocked", reasons: [], conditions: [],
		},
	};
}
function loopEntry(attempts: number, attemptCap = 4) {
	return {
		type: "custom",
		customType: GATE_LOOP_ENTRY_TYPE,
		data: {
			version: 2, action: "block", at: 1, tool: "bash", invocation: "node --test", kind: "repeated-failure",
			count: 3, detail: "boom", reason: "loop", attempts, attemptCap,
			remainingAttempts: Math.max(0, attemptCap - attempts), blocksTheTurn: 1,
		},
	};
}
function advisorEntry(at: number) {
	return {
		type: "custom",
		customType: ADVISOR_ENTRY_TYPE,
		data: {
			version: 1, at, trigger: { kind: "loop-block", key: "loop:bash|node --test|repeated-failure", summary: "loop" },
			digest: { text: "digest", bytes: 6, redacted: true },
			model: { provider: "example", model: "fixed" }, fallbackFrom: null,
			status: "ok", called: true, reason: "", verdict: "try again", usage: null, latencyMs: 1,
		},
	};
}

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
	const dir = await mkdtemp(path.join(tmpdir(), "wave6-cost-"));
	try { await fn(dir); } finally { await rm(dir, { recursive: true, force: true }); }
}

test("W6-R4 known usage details: units, freshness, separate main/sub and cache vs fresh input/output", () => {
	const main = summarizeMainSessionUsage([
		assistantUsage({ input: 10, output: 4, cacheRead: 6, cacheWrite: 2, totalTokens: 22, cost: { total: 0.15 } }),
	]);
	const sub = {
		input: 8, output: 2, cacheRead: 5, cacheWrite: 1, totalTokens: 16, cost: 0.25,
		turns: 1, promptTokens: 14, cacheHitRate: 5 / 14, incomplete: false, warnings: [],
		runCount: 1, hasLiveRuns: false,
	};
	const lines = formatSessionCostDetails({ mainCost: main.cost, mainUsage: main, subagentCost: sub.cost, subagentUsage: sub, runCount: 1 });
	const text = lines.join("\n");
	assert.match(text, /main usage\s+fresh · cost \$0\.150000 USD/);
	assert.match(text, /fresh input 10 tokens/);
	assert.match(text, /output 4 tokens/);
	assert.match(text, /cache read 6 tokens/);
	assert.match(text, /cache write 2 tokens/);
	assert.match(text, /subagent usage\s+fresh · runs 1/);
	assert.match(text, /session total\s+fresh · \$0\.400000 USD \(main \$0\.150000 USD \+ sub \$0\.250000 USD\)/);
	for (const line of lines) {
		assert.ok(line.length <= 240);
		assert.ok(line.slice(0, 32).trim().length > 0, "labels occupy a 32-column label column");
	}
	assert.equal(lines.every((line, index) => index === 0 || line[32] === " "), true);
});

test("W6-R4 unknown metrics never become zero or unlimited", () => {
	const missing = summarizeMainSessionUsage([assistantUsage({ input: 10, cacheRead: 5, cacheWrite: 0, totalTokens: 15 })]);
	const lines = formatSessionCostDetails({
		mainCost: missing.cost, mainUsage: missing,
		subagentCost: null, runCount: 1,
		subagentUsage: {
			input: null, output: 3, cacheRead: null, cacheWrite: null, totalTokens: null, cost: null,
			turns: 1, promptTokens: null, cacheHitRate: null, incomplete: true, warnings: ["missing"],
			runCount: 1, hasLiveRuns: false,
		},
	});
	const text = lines.join("\n");
	assert.match(text, /output unknown/);
	assert.match(text, /cost unknown/);
	assert.match(text, /session total\s+unknown · cost unknown/);
	assert.doesNotMatch(text, /unlimited/i);
	assert.doesNotMatch(text, /session total.*\$0/);
	const status = formatSessionCostStatus({
		mainCost: missing.cost, mainUsage: missing, subagentCost: null, runCount: 1,
		subagentUsage: { input: null, output: 3, cacheRead: null, cacheWrite: null, totalTokens: null, cost: null, turns: 1, promptTokens: null, cacheHitRate: null, incomplete: true, warnings: ["missing"], runCount: 1, hasLiveRuns: false },
	});
	assert.match(status, /Total cost unknown/);
	assert.doesNotMatch(status, /\$0\.000/);
});

test("W6-R4 configured limits use real owner readers, source/scope, effective values, consumed/remaining", async () => {
	await withTempDir(async (root) => {
		const cwd = path.join(root, "repo");
		const agentDir = path.join(root, "agent");
		await mkdir(path.join(cwd, ".pi"), { recursive: true });
		await mkdir(agentDir, { recursive: true });
		await writeFile(path.join(agentDir, "orchestrator-delegation.json"), JSON.stringify({
			maxEditLines: 99,
		}), "utf8");
		await writeFile(path.join(cwd, ".pi", "orchestrator.json"), JSON.stringify({
			version: 1, attemptCap: 5, loopAttemptCap: 4,
			advisor: { provider: "example", model: "fixed", budget: 4, cooldownMs: 10_000, timeoutMs: 2_000, minGateBlocks: 2 },
			delegation: {
				discoveryBudgets: { implement: 9 },
				maxEditLines: 30, maxEditedFilesPerTurn: 2, settleAttemptCap: 1,
			},
		}), "utf8");
		const limits = readConfiguredLimits({
			cwd, trusted: true, env: { PI_CODING_AGENT_DIR: agentDir }, agentDir,
			branch: [gateEntry(2), loopEntry(1), advisorEntry(6_000)],
			now: 10_000,
		});
		const delegation = Object.fromEntries(limits.delegation.limits.map((limit) => [limit.key, limit]));
		assert.equal(limits.delegation.owner, "orchestrator.delegation");
		assert.equal(limits.delegation.source, "project .pi/orchestrator.json#delegation");
		assert.equal(limits.delegation.scope, "project");
		assert.equal(delegation.discoveryBudgets.entries?.find((entry) => entry.key === "implement")?.value, 9);
		assert.equal(delegation.maxEditLines.value, 30);
		assert.equal(delegation.maxEditedFilesPerTurn.value, 2);
		assert.equal(delegation.settleAttemptCap.value, 1);
		assert.equal(delegation.maxEditLines.consumed, null, "unavailable observation stays unknown, not zero");
		assert.equal(limits.gate.owner, "orchestrator.gate");
		assert.equal(limits.gate.source, "project .pi/orchestrator.json");
		assert.equal(limits.gate.scope, "project");
		const gate = Object.fromEntries(limits.gate.limits.map((limit) => [limit.key, limit]));
		assert.equal(gate.attemptCap.value, 5);
		assert.equal(gate.attemptCap.consumed, 2);
		assert.equal(gate.attemptCap.remaining, 3);
		assert.equal(gate.loopAttemptCap.value, 4);
		assert.equal(gate.loopAttemptCap.consumed, 1);
		assert.equal(gate.loopAttemptCap.remaining, 3);
		const advisor = Object.fromEntries(limits.advisor.limits.map((limit) => [limit.key, limit]));
		assert.equal(limits.advisor.owner, "orchestrator.advisor");
		assert.equal(limits.advisor.source, "project .pi/orchestrator.json#advisor");
		assert.equal(advisor.budget.value, 4);
		assert.equal(advisor.budget.consumed, 1);
		assert.equal(advisor.budget.remaining, 3);
		assert.equal(advisor.cooldownMs.value, 10_000);
		assert.equal(advisor.cooldownMs.consumed, 4_000);
		assert.equal(advisor.cooldownMs.remaining, 6_000);
		assert.equal(advisor.timeoutMs.value, 2_000);

		const main = summarizeMainSessionUsage([assistantUsage({ input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { total: 0.01 } })]);
		const details = formatSessionCostDetails({ mainCost: main.cost, mainUsage: main, subagentCost: 0, runCount: 0, limits });
		const detailText = details.join("\n");
		assert.match(detailText, /owner orchestrator\.delegation/);
		assert.match(detailText, /owner orchestrator\.gate/);
		assert.match(detailText, /attemptCap 5 blocks \(consumed 2 blocks, remaining 3 blocks\)/);
		assert.match(detailText, /owner orchestrator\.advisor/);
		assert.match(detailText, /budget 4 attempts\/branch \(consumed 1 attempts\/branch, remaining 3 attempts\/branch\)/);
		assert.match(detailText, /maxEditLines 30 lines \(consumed unknown, remaining unknown\)/);
		assert.doesNotMatch(detailText, /unlimited/i);
		assert.doesNotMatch(detailText, /example|fixed|apiKey|credential|provider\s*[:=]/i);

		const compact = compactConfiguredLimits(limits);
		assert.match(compact, /delegation\[project\]/);
		assert.match(compact, /gate\[project\]/);
		assert.match(compact, /advisor\[project\]/);
		assert.ok(compact.length <= 480, "compact limit summary stays bounded");
		const footer = renderSessionCostFooterLines({ cwd, usage: main, subagentCost: 0, runCount: 0, model: { id: "fixed" }, limits }, 200).join("\n");
		assert.match(footer, /limits: delegation\[project\]/);
		assert.match(footer, /attemptCap=5 blocks \(2 used, 3 remaining\)/);
		const status = formatSessionCostStatus({ mainCost: main.cost, mainUsage: main, subagentCost: 0, runCount: 0, limits });
		assert.match(status, /limits: delegation\[project\]/);
		assert.ok(status.startsWith("Total $0.010"));
	});
});

test("W6-R4 explicit same-value delegation layers use owner attribution instead of value diffs", async () => {
	await withTempDir(async (root) => {
		const cwd = path.join(root, "repo");
		const agentDir = path.join(root, "agent");
		const globalPath = path.join(agentDir, "orchestrator-delegation.json");
		await mkdir(path.join(cwd, ".pi"), { recursive: true });
		await mkdir(agentDir, { recursive: true });
		// Restates built-in defaults exactly; still an explicit global owner layer.
		await writeFile(globalPath, JSON.stringify({ maxEditLines: 60, maxEditedFilesPerTurn: 3 }), "utf8");
		const globalLimits = readConfiguredLimits({
			cwd,
			trusted: true,
			env: { PI_CODING_AGENT_DIR: agentDir },
			agentDir,
		});
		assert.equal(globalLimits.delegation.source, "global orchestrator-delegation.json");
		assert.equal(globalLimits.delegation.scope, "global");
		assert.equal(globalLimits.delegation.status, "configured");
		const globalMaxEditLines = globalLimits.delegation.limits.find((limit) => limit.key === "maxEditLines");
		assert.equal(globalMaxEditLines?.value, 60);
		assert.equal(globalMaxEditLines?.state, "configured");

		// Project section restates the lower layer exactly; owner attribution stays project.
		await writeFile(
			path.join(cwd, ".pi", "orchestrator.json"),
			JSON.stringify({ version: 1, delegation: { maxEditLines: 60, maxEditedFilesPerTurn: 3 } }),
			"utf8",
		);
		const projectLimits = readConfiguredLimits({
			cwd,
			trusted: true,
			env: { PI_CODING_AGENT_DIR: agentDir },
			agentDir,
		});
		assert.equal(projectLimits.delegation.source, "project .pi/orchestrator.json#delegation");
		assert.equal(projectLimits.delegation.scope, "project");
		assert.equal(projectLimits.delegation.status, "configured");
		const projectMaxEditLines = projectLimits.delegation.limits.find((limit) => limit.key === "maxEditLines");
		assert.equal(projectMaxEditLines?.value, 60);
		assert.equal(projectMaxEditLines?.state, "configured");

		// Even with no lower global file, an explicit project restatement is not a default.
		await rm(globalPath);
		const defaultGlobalLimits = readConfiguredLimits({
			cwd,
			trusted: true,
			env: { PI_CODING_AGENT_DIR: agentDir },
			agentDir,
		});
		assert.equal(defaultGlobalLimits.delegation.source, "project .pi/orchestrator.json#delegation");
		assert.equal(defaultGlobalLimits.delegation.scope, "project");
	});
});

test("W6-R4 empty, invalid, or unrelated delegation layers do not claim limit attribution", async () => {
	await withTempDir(async (root) => {
		const cwd = path.join(root, "repo");
		const agentDir = path.join(root, "agent");
		const globalPath = path.join(agentDir, "orchestrator-delegation.json");
		const projectPath = path.join(cwd, ".pi", "orchestrator.json");
		await mkdir(path.join(cwd, ".pi"), { recursive: true });
		await mkdir(agentDir, { recursive: true });
		const read = () => readConfiguredLimits({
			cwd,
			trusted: true,
			env: { PI_CODING_AGENT_DIR: agentDir },
			agentDir,
		});

		// Empty global and mode-only project objects claim no limits and stay defaults.
		await writeFile(globalPath, JSON.stringify({}), "utf8");
		await writeFile(projectPath, JSON.stringify({ version: 1, delegation: { mode: "enforce" } }), "utf8");
		let limits = read();
		assert.equal(limits.delegation.source, "default");
		assert.equal(limits.delegation.scope, "defaults");
		assert.equal(limits.delegation.status, "default");
		assert.equal(limits.delegation.limits.find((limit) => limit.key === "maxEditLines")?.state, "default");

		// Valid global limits survive an empty, mode-only, invalid, or non-limit project section.
		await writeFile(globalPath, JSON.stringify({ maxEditLines: 99 }), "utf8");
		for (const projectDelegation of [
			{},
			{ mode: "enforce" },
			{ maxEditLines: "invalid" },
			{ discoveryBudgets: { implement: -1 } },
			{ roles: { coder: { model: "example" } } },
		]) {
			await writeFile(projectPath, JSON.stringify({ version: 1, delegation: projectDelegation }), "utf8");
			limits = read();
			assert.equal(limits.delegation.source, "global orchestrator-delegation.json", JSON.stringify(projectDelegation));
			assert.equal(limits.delegation.scope, "global");
			assert.equal(limits.delegation.status, "configured");
			const maxEditLines = limits.delegation.limits.find((limit) => limit.key === "maxEditLines");
			assert.equal(maxEditLines?.value, 99);
			assert.equal(maxEditLines?.state, "configured");
		}

		// Invalid or unrelated global objects do not claim global limits.
		await rm(projectPath);
		for (const globalConfig of [
			{},
			{ mode: "enforce" },
			{ maxEditLines: 0 },
			{ discoveryBudgets: { implement: "invalid" } },
			{ roles: { coder: { model: "example" } } },
		]) {
			await writeFile(globalPath, JSON.stringify(globalConfig), "utf8");
			limits = read();
			assert.equal(limits.delegation.source, "default", JSON.stringify(globalConfig));
			assert.equal(limits.delegation.scope, "defaults");
			assert.equal(limits.delegation.status, "default");
			assert.equal(limits.delegation.limits.find((limit) => limit.key === "maxEditLines")?.state, "default");
		}
	});
});

test("W6-R4 custom delegation path without applied limits does not claim custom source", async () => {
	await withTempDir(async (root) => {
		const cwd = path.join(root, "repo");
		const agentDir = path.join(root, "agent");
		const customDir = path.join(root, "private-home", "profiles");
		const customPath = path.join(customDir, "custom-delegation.json");
		await mkdir(path.join(cwd, ".pi"), { recursive: true });
		await mkdir(agentDir, { recursive: true });
		await mkdir(customDir, { recursive: true });
		const read = () => readConfiguredLimits({
			cwd,
			trusted: true,
			env: {
				PI_CODING_AGENT_DIR: agentDir,
				PI_ORCHESTRATOR_DELEGATION_CONFIG: customPath,
			},
			agentDir,
		});

		for (const customConfig of [{}, { mode: "off" }, { maxEditLines: "invalid" }]) {
			await writeFile(customPath, JSON.stringify(customConfig), "utf8");
			const limits = read();
			assert.equal(limits.delegation.source, "default", JSON.stringify(customConfig));
			assert.equal(limits.delegation.scope, "defaults");
			assert.equal(limits.delegation.status, "default");
		}

		// Same-value valid custom limit keeps the truthful custom source label.
		await writeFile(customPath, JSON.stringify({ maxEditLines: 60 }), "utf8");
		const limits = read();
		assert.equal(limits.delegation.source, "global delegation config (PI_ORCHESTRATOR_DELEGATION_CONFIG)");
		assert.equal(limits.delegation.scope, "global");
		assert.equal(limits.delegation.status, "configured");
		const maxEditLines = limits.delegation.limits.find((limit) => limit.key === "maxEditLines");
		assert.equal(maxEditLines?.value, 60);
		assert.equal(maxEditLines?.state, "configured");
	});
});

test("W6-R4 explicit custom delegation paths are attributed without exposing user paths", async () => {
	await withTempDir(async (root) => {
		const cwd = path.join(root, "repo");
		const agentDir = path.join(root, "agent");
		const customDir = path.join(root, "private-home", "profiles");
		const customPath = path.join(customDir, "custom-delegation.json");
		await mkdir(path.join(cwd, ".pi"), { recursive: true });
		await mkdir(agentDir, { recursive: true });
		await mkdir(customDir, { recursive: true });
		await writeFile(customPath, JSON.stringify({ maxEditLines: 11 }), "utf8");
		const limits = readConfiguredLimits({
			cwd,
			trusted: true,
			env: {
				PI_CODING_AGENT_DIR: agentDir,
				PI_ORCHESTRATOR_DELEGATION_CONFIG: customPath,
			},
			agentDir,
		});
		const maxEditLines = limits.delegation.limits.find((limit) => limit.key === "maxEditLines");
		assert.equal(limits.delegation.source, "global delegation config (PI_ORCHESTRATOR_DELEGATION_CONFIG)");
		assert.equal(limits.delegation.scope, "global");
		assert.equal(limits.delegation.status, "configured");
		assert.equal(maxEditLines?.value, 11);
		assert.equal(maxEditLines?.state, "configured");
		const details = formatSessionCostDetails({
			mainCost: 0,
			subagentCost: 0,
			runCount: 0,
			limits,
		}).join("\n");
		assert.match(details, /source global delegation config \(PI_ORCHESTRATOR_DELEGATION_CONFIG\)/);
		const rendered = [
			details,
			formatSessionCostStatus({ mainCost: 0, subagentCost: 0, runCount: 0, limits }),
			compactConfiguredLimits(limits),
		].join("\n");
		for (const exposed of [root, customPath, "private-home", "custom-delegation.json"]) {
			assert.equal(rendered.includes(exposed), false, `must not expose ${exposed}`);
		}

		// Missing custom path remains an honest degradation without leaking the path.
		await rm(customPath);
		const missing = readConfiguredLimits({
			cwd,
			trusted: true,
			env: {
				PI_CODING_AGENT_DIR: agentDir,
				PI_ORCHESTRATOR_DELEGATION_CONFIG: customPath,
			},
			agentDir,
		});
		assert.ok(missing.degraded.length > 0);
		assert.match(missing.degraded.join(" "), /PI_ORCHESTRATOR_DELEGATION_CONFIG/);
		const missingRendered = [
			formatSessionCostDetails({ mainCost: 0, subagentCost: 0, runCount: 0, limits: missing }).join("\n"),
			formatSessionCostStatus({ mainCost: 0, subagentCost: 0, runCount: 0, limits: missing }),
		].join("\n");
		for (const exposed of [root, customPath, "private-home", "custom-delegation.json"]) {
			assert.equal(missingRendered.includes(exposed), false, `must not expose ${exposed}`);
		}
	});
});

test("W7-R1 session-cost limits keep malformed delegation markers, paths, and read errors private", async () => {
	await withTempDir(async (cwd) => {
		const completeMarker = "INERT_7F3A";
		const partialMarker = "PARTIAL_9C2D";
		const agentDir = path.join(cwd, "agent");
		const customDir = path.join(cwd, `private-${completeMarker}`);
		const customPath = path.join(customDir, `custom-${partialMarker}.json`);
		await mkdir(path.join(cwd, ".pi"), { recursive: true });
		await mkdir(agentDir, { recursive: true });
		await mkdir(customDir, { recursive: true });
		await writeFile(customPath, `{"maxEditLines":11,"probe":${completeMarker}}`, "utf8");

		const read = (override: string) => readConfiguredLimits({
			cwd,
			trusted: true,
			agentDir,
			env: {
				PI_CODING_AGENT_DIR: agentDir,
				PI_ORCHESTRATOR_DELEGATION_CONFIG: override,
			},
		});
		const limits = read(customPath);
		assert.ok(limits.degraded.length > 0);
		assert.match(limits.degraded.join(" "), /invalid JSON/i);
		assert.match(limits.degraded.join(" "), /global delegation config \(PI_ORCHESTRATOR_DELEGATION_CONFIG\)/);
		const rendered = [
			limits.degraded.join(" "),
			formatSessionCostDetails({ mainCost: 0, subagentCost: 0, runCount: 0, limits }).join("\n"),
			formatSessionCostStatus({ mainCost: 0, subagentCost: 0, runCount: 0, limits }),
			compactConfiguredLimits(limits),
			formatLimitGroupProvenance(limits.delegation),
		].join("\n");
		for (const exposed of [
			completeMarker,
			partialMarker,
			"INERT_7F",
			"PARTIAL_9C",
			cwd,
			customPath,
			customDir,
			"private-",
			"Unexpected token",
		]) {
			assert.equal(rendered.includes(exposed), false, `cost output must not expose ${exposed}`);
		}

		// Controlled read error: directory at the override path.
		const unreadablePath = path.join(customDir, `unreadable-${completeMarker}`);
		await mkdir(unreadablePath, { recursive: true });
		const unreadable = read(unreadablePath);
		const unreadableRendered = [
			unreadable.degraded.join(" "),
			formatSessionCostDetails({ mainCost: 0, subagentCost: 0, runCount: 0, limits: unreadable }).join("\n"),
			formatSessionCostStatus({ mainCost: 0, subagentCost: 0, runCount: 0, limits: unreadable }),
		].join("\n");
		assert.match(unreadableRendered, /unreadable file/);
		for (const exposed of [completeMarker, "INERT_7F", unreadablePath, customDir, cwd, "EISDIR", "illegal operation"]) {
			assert.equal(unreadableRendered.includes(exposed), false, `read-error output must not expose ${exposed}`);
		}

		// A missing explicit override remains actionable without leaking its path.
		const missingPath = path.join(customDir, `missing-${completeMarker}.json`);
		const missing = read(missingPath);
		const missingRendered = [
			missing.degraded.join(" "),
			formatSessionCostDetails({ mainCost: 0, subagentCost: 0, runCount: 0, limits: missing }).join("\n"),
			formatSessionCostStatus({ mainCost: 0, subagentCost: 0, runCount: 0, limits: missing }),
		].join("\n");
		assert.match(missingRendered, /PI_ORCHESTRATOR_DELEGATION_CONFIG/);
		assert.match(missingRendered, /missing file/);
		for (const exposed of [completeMarker, "INERT_7F", missingPath, customDir, cwd]) {
			assert.equal(missingRendered.includes(exposed), false, `missing-override output must not expose ${exposed}`);
		}
	});
});

test("W7-R1 session-cost extension surfaces malformed delegation warning safely and deduplicates", async () => {
	await withTempDir(async (cwd) => {
		await mkdir(path.join(cwd, ".pi"), { recursive: true });
		await withHarness({ cwd }, async (h, agentDir) => {
			const marker = "INERT_7F3A";
			await mkdir(agentDir, { recursive: true });
			await writeFile(
				path.join(agentDir, "orchestrator-delegation.json"),
				`{"maxEditLines":11,"probe":${marker}}`,
				"utf8",
			);
			sessionCostExtension(h.pi as never, { now: () => 10_000 });
			await h.fire("session_start", { reason: "startup" });
			const degraded = () =>
				h.notifications.filter((n) => n.type === "warning" && /session-cost degraded:/.test(n.message));
			await waitFor(() => degraded().length > 0);
			assert.equal(degraded().length, 1);
			assert.match(degraded()[0]!.message, /invalid JSON/i);
			assert.match(degraded()[0]!.message, /global orchestrator-delegation\.json/);

			await h.fire("turn_end", { turnIndex: 0 });
			await h.fire("turn_end", { turnIndex: 1 });
			assert.equal(degraded().length, 1, "unchanged degradation is not re-notified");

			await h.commands.get("session-cost")!.handler("", h.ctx);
			const details = h.notifications.at(-1);
			assert.ok(details);
			assert.match(details!.message, /invalid JSON/i);
			assert.match(details!.message, /degraded/);
			const allText = h.notifications.map((n) => n.message).join("\n");
			for (const exposed of [marker, "INERT_7F"]) {
				assert.equal(allText.includes(exposed), false, `session-cost notification must not expose ${exposed}`);
			}
			await h.fire("session_shutdown");
		});
	});
});

test("W6-R4 missing owner shows not configured/unknown, never zero/unlimited; unavailable read stays unknown", () => {
	const unavailable = createUnavailableConfiguredLimits(`read failed ${SECRET_SK}`);
	const group = unavailable.advisor;
	const text = `${formatLimitGroupProvenance(group)}\n${group.limits.map(formatLimitDetail).join(" \n")}`;
	assert.match(text, /status unknown/);
	assert.match(text, /advisor budget unknown|budget unknown/);
	assert.doesNotMatch(text, /unlimited/i);
	assert.doesNotMatch(text, /[\s:=]0[\s,)]/);
	assert.equal(text.includes(SECRET_SK), false);
	const missing = readConfiguredLimits({
		cwd: path.join(tmpdir(), `wave6-empty-${process.pid}-${Date.now()}`),
		trusted: true,
		env: { PI_CODING_AGENT_DIR: path.join(tmpdir(), `wave6-agent-${process.pid}-${Date.now()}`) },
	});
	assert.equal(missing.advisor.status, "not_configured");
	const advisorText = missing.advisor.limits.map(formatLimitDetail).join(" ");
	assert.match(advisorText, /not configured/);
	assert.doesNotMatch(advisorText, /unlimited|\b0\b/);
	assert.equal(missing.gate.status, "default");
});

test("W6-R4 degradation/read failures are honest, bounded, and redact secrets", async () => {
	await withTempDir(async (cwd) => {
		await mkdir(path.join(cwd, ".pi"), { recursive: true });
		await writeFile(path.join(cwd, ".pi", "orchestrator.json"), `{"version":1,"attemptCap":"${SECRET_GH}","token":"${SECRET_SK}"}`, "utf8");
		const limits = readConfiguredLimits({ cwd, trusted: true, env: { PI_CODING_AGENT_DIR: path.join(cwd, "empty-agent") } });
		assert.ok(limits.degraded.length > 0);
		const rendered = formatSessionCostDetails({
			mainCost: 0.1,
			mainUsage: { ...summarizeMainSessionUsage([assistantUsage({ input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { total: 0.1 } })]), degraded: [`warning ${SECRET_BEARER}`] },
			subagentCost: null, runCount: 0, limits,
		}).join("\n");
		assert.match(rendered, /degraded/);
		for (const secret of [SECRET_SK, SECRET_GH, SECRET_BEARER, "secretpayload"]) {
			assert.equal(rendered.includes(secret), false, `must not expose ${secret}`);
		}
		assert.equal(rendered.length <= 16 * 241, true);
	});
});

test("W6-R4 benchmark soft target appears only inside a validated authorized run output", () => {
	const unauthorized = { progressState: { kind: STRICT_PROGRESS_LEDGER_KIND, schemaVersion: 1, contractVersion: STRICT_PROGRESS_CONTRACT_VERSION, strictProfile: "strict", budget: { authorizedBy: "model", authorizationId: "x", softTargetTokens: 123, timeBudgetMs: 1, workerBudget: 1, stallBudgetMs: 1 }, usage: { totalTokens: 1 }, elapsedMs: 1 } };
	assert.equal(projectAuthorizedRunGroup(unauthorized), undefined);
	assert.equal(formatSessionCostDetails({ mainCost: 0, subagentCost: 0, runCount: 0, authorizedRunOutput: unauthorized }).join("\n").includes("soft target"), false);
	const authorized = { progressState: { ...unauthorized.progressState, budget: { ...unauthorized.progressState.budget, authorizedBy: "user" } }, cost: summarizeVerifiedCost([], null) };
	const group = projectAuthorizedRunGroup(authorized);
	assert.ok(group);
	const soft = group.limits.find((limit) => limit.key === "softTargetTokens");
	assert.equal(soft?.value, 123);
	assert.equal(soft?.consumed, 1);
	assert.equal(soft?.remaining, 122);
	assert.match(formatAuthorizedVerifiedCostOutput(authorized) ?? "", /offlineOnly true.*readiness unknown.*median cost unknown/);
	const text = formatSessionCostDetails({ mainCost: 0, subagentCost: 0, runCount: 0, authorizedRunOutput: authorized }).join("\n");
	assert.match(text, /authorized run values/);
	assert.match(text, /softTargetTokens 123 tokens/);
	assert.match(text, /verified cost/);
});

test("W6-R4 extension wires limits and /session-cost details into real footer/status/notify surfaces", async () => {
	await withTempDir(async (cwd) => {
		await mkdir(path.join(cwd, ".pi"), { recursive: true });
		await writeFile(path.join(cwd, ".pi", "orchestrator.json"), JSON.stringify({ version: 1, attemptCap: 5, loopAttemptCap: 4 }), "utf8");
		await withHarness({ cwd }, async (h) => {
			sessionCostExtension(h.pi as never, { now: () => 10_000 });
			assert.ok(h.commands.has("session-cost"));
			await h.fire("session_start", { reason: "startup" });
			await waitFor(() => (h.renderFooter(200)?.join("\n") ?? "").includes("limits: delegation"));
			const footer = h.renderFooter(200)?.join("\n") ?? "";
			assert.match(footer, /gate\[project\] attemptCap=5 blocks/);
			assert.equal(h.notifications.some((n) => n.message.includes("limits:")), false, "limits are not a chat/UI spam");
			await h.commands.get("session-cost")!.handler("", h.ctx);
			const notification = h.notifications.at(-1);
			assert.ok(notification);
			assert.match(notification!.message, /owner orchestrator\.gate/);
			assert.match(notification!.message, /source project \.pi\/orchestrator\.json/);
			assert.match(notification!.message, /attemptCap 5 blocks/);
			await h.fire("session_shutdown");
		});
	});
});
