import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { test } from "node:test";

import {
	readSubagentSessionCost,
	renderSessionCostFooterLines,
	summarizeMainSessionUsage,
	sumMainSessionCost,
} from "../../session-cost/cost.ts";
import { canonicalUsage } from "../usage.ts";

function providerUsage(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		input: 10,
		output: 4,
		cacheRead: 6,
		cacheWrite: 2,
		totalTokens: 22,
		cost: { total: 0.1 },
		...overrides,
	};
}

function persistedUsage(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		input: 10,
		output: 4,
		cacheRead: 6,
		cacheWrite: 2,
		totalTokens: 22,
		cost: 0.1,
		turns: 1,
		incomplete: false,
		warnings: [],
		...overrides,
	};
}

function assistant(usage: Record<string, unknown>, id = "volatile-entry"): Record<string, unknown> {
	return { type: "message", id, message: { role: "assistant", usage } };
}

async function fixture(t: { after: (fn: () => unknown) => void }): Promise<string> {
	const dir = await mkdtemp(path.join(tmpdir(), "session-cost-usage-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	return dir;
}

async function writeRuns(agentDir: string, sessionId: string, runs: unknown[]): Promise<void> {
	const dir = path.join(agentDir, "subagents", sessionId);
	await mkdir(dir, { recursive: true });
	await writeFile(path.join(dir, "runs.json"), JSON.stringify(runs), "utf8");
}

test("parent footer accounting reconciles complete nested usage and excludes child usage", () => {
	const entries = [
		assistant(providerUsage()),
		{ type: "message", message: { role: "toolResult", usage: providerUsage({ input: 2, output: 1, cacheRead: 3, cacheWrite: 1, totalTokens: 7, cost: { total: 0.02 } }) } },
		{ type: "usage", kind: "advisor", usage: providerUsage({ input: 1, output: 2, cacheRead: 4, cacheWrite: 0, totalTokens: 7, cost: { total: 0.03 } }) },
		{ type: "usage", kind: "subagent", usage: providerUsage({ input: 1000, cost: { total: 99 } }) },
	];
	const summary = summarizeMainSessionUsage(entries);
	assert.equal(summary.input, 13);
	assert.equal(summary.output, 7);
	assert.equal(summary.cacheRead, 13);
	assert.equal(summary.cacheWrite, 3);
	assert.equal(summary.promptTokens, 29);
	assert.equal(summary.cacheHitRate, 13 / 29);
	assert.equal(summary.cost, 0.15000000000000002);
	assert.equal(summary.incomplete, false);
	assert.equal(sumMainSessionCost(entries), summary.cost);

	const lines = renderSessionCostFooterLines({
		cwd: "/tmp/fixed",
		usage: summary,
		subagentCost: 0.25,
		subagentUsage: {
			...persistedUsage({ input: 20, output: 8, cacheRead: 10, cacheWrite: 2, totalTokens: 40, cost: 0.25, promptTokens: 32, cacheHitRate: 10 / 32 }),
			runCount: 1,
			hasLiveRuns: false,
		},
		runCount: 1,
		contextUsage: { tokens: 1, contextWindow: 100, percent: 1 },
		model: { id: "fixed-model" },
	} as never, 500);
	const footer = lines[1] ?? "";
	assert.match(footer, /↑13/);
	assert.match(footer, /↓7/);
	assert.match(footer, /R13/);
	assert.match(footer, /W3/);
	assert.match(footer, /CH44\.8%/);
	assert.match(footer, /sub .*↑20 .*↓8 .*R10 .*W2 .*CH31\.3%/);
	assert.match(footer, /Σ\$0\.400/);
	assert.doesNotMatch(footer, /1000|99\.000/);
});

test("missing parent fields and zero denominators stay independently unknown in data and footer", () => {
	const missing = summarizeMainSessionUsage([
		assistant({ input: 10, cacheRead: 5, cacheWrite: 0, totalTokens: 15 }),
	]);
	assert.equal(missing.input, 10);
	assert.equal(missing.output, null);
	assert.equal(missing.cost, null);
	assert.equal(missing.promptTokens, 15);
	assert.equal(missing.cacheHitRate, 1 / 3);
	assert.equal(missing.incomplete, true);
	assert.equal(sumMainSessionCost([assistant({ input: 10, cacheRead: 5, cacheWrite: 0, totalTokens: 15 })]), null);

	const zero = summarizeMainSessionUsage([
		assistant(providerUsage({ input: 0, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { total: 0 } })),
	]);
	assert.equal(zero.promptTokens, 0);
	assert.equal(zero.cacheHitRate, null);
	assert.equal(zero.output, 2);
	assert.equal(zero.cost, 0);

	const footer = renderSessionCostFooterLines({
		cwd: "/tmp/fixed",
		usage: missing,
		subagentCost: null,
		subagentUsage: { ...missing, runCount: 1, hasLiveRuns: false },
		runCount: 1,
		model: { id: "fixed-model" },
	} as never, 500)[1] ?? "";
	assert.match(footer, /↓unknown/);
	assert.match(footer, /cost unknown/);
	assert.match(footer, /Σunknown/);
	assert.doesNotMatch(footer, /Σ\$0/);

	const zeroFooter = renderSessionCostFooterLines({
		cwd: "/tmp/fixed",
		usage: zero,
		subagentCost: 0,
		runCount: 0,
		model: { id: "fixed-model" },
	} as never, 500)[1] ?? "";
	assert.match(zeroFooter, /↑0/);
	assert.match(zeroFooter, /R0/);
	assert.match(zeroFooter, /W0/);
	assert.match(zeroFooter, /CHunknown/);
});

test("worker output and cost unknowns are independent and zero prompt hit rate is unknown", async (t) => {
	const agentDir = await fixture(t);
	const readSingle = async (sessionId: string, usage: Record<string, unknown>) => {
		const sessionFile = path.join(agentDir, `${sessionId}.jsonl`);
		await writeFile(sessionFile, `${JSON.stringify(assistant(usage))}\n`, "utf8");
		await writeRuns(agentDir, sessionId, [
			{ id: "live", status: "running", sessionFile, usageFromLine: 0, usage: null },
		]);
		return readSubagentSessionCost(agentDir, sessionId);
	};
	const missingOutput = await readSingle("missing-output", { input: 10, cacheRead: 5, cacheWrite: 0, totalTokens: 15, cost: { total: 0.01 } });
	assert.equal(missingOutput.output, null);
	assert.equal(missingOutput.cost, 0.01);
	assert.equal(missingOutput.promptTokens, 15);
	assert.equal(missingOutput.cacheHitRate, 1 / 3);

	const missingCost = await readSingle("missing-cost", { input: 10, output: 2, cacheRead: 5, cacheWrite: 0, totalTokens: 17 });
	assert.equal(missingCost.output, 2);
	assert.equal(missingCost.cost, null);
	assert.equal(missingCost.cacheHitRate, 1 / 3);

	const zero = await readSingle("zero-worker", providerUsage({ input: 0, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { total: 0 } }));
	assert.equal(zero.promptTokens, 0);
	assert.equal(zero.cacheHitRate, null);
	assert.equal(zero.output, 2);
	assert.equal(zero.cost, 0);
	assert.equal(zero.incomplete, false);
});

test("worker reader preserves valid nested baselines, warns on corrupt JSON, and counts shared ranges once", async (t) => {
	const agentDir = await fixture(t);
	const sessionId = "shared-fixed";
	const dir = path.join(agentDir, "subagents", sessionId);
	await mkdir(dir, { recursive: true });
	const sessionFile = path.join(dir, "shared.jsonl");
	const lines = [
		JSON.stringify({ type: "session", id: "volatile-session" }),
		JSON.stringify(assistant(providerUsage({ input: 1000, cost: { total: 50 } }), "inherited")),
		JSON.stringify(assistant(providerUsage(), "attempt-1")),
		JSON.stringify({ type: "message", message: { role: "toolResult", usage: providerUsage({ input: 2, output: 1, cacheRead: 3, cacheWrite: 1, totalTokens: 7, cost: { total: 0.02 } }) } }),
		JSON.stringify({ type: "usage", kind: "advisor", usage: providerUsage({ input: 1, output: 2, cacheRead: 4, cacheWrite: 0, totalTokens: 7, cost: { total: 0.03 } }) }),
		"{corrupt",
		JSON.stringify(assistant(providerUsage({ input: 5, output: 3, cacheRead: 2, cacheWrite: 1, totalTokens: 11, cost: { total: 0.04 } }), "attempt-2")),
	];
	await writeFile(sessionFile, `${lines.join("\n")}\n`, "utf8");
	await writeRuns(agentDir, sessionId, [
		{
			id: "volatile-run-a",
			status: "completed",
			sessionFile,
			usageFromLine: 2,
			usage: persistedUsage({ fromLine: 2, toLine: 5 }),
		},
		{ id: "volatile-run-b", status: "running", resumeOf: "volatile-run-a", sessionFile, usageFromLine: 2, usage: null },
	]);

	const warnings: string[] = [];
	const result = await readSubagentSessionCost(agentDir, sessionId, undefined, (warning) => warnings.push(warning));
	assert.equal(result.input, 18);
	assert.equal(result.output, 10);
	assert.equal(result.cacheRead, 15);
	assert.equal(result.cacheWrite, 4);
	assert.equal(result.promptTokens, 37);
	assert.equal(result.cacheHitRate, 15 / 37);
	assert.equal(result.cost, 0.19000000000000002);
	assert.equal(result.runCount, 2);
	assert.equal(result.incomplete, true);
	assert.ok(warnings.some((warning) => /line 6.*corrupt/i.test(warning)), JSON.stringify(warnings));
	assert.ok(result.warnings?.some((warning) => /line 6.*corrupt/i.test(warning)));
	assert.doesNotMatch(JSON.stringify(result.warnings), /volatile|shared\.jsonl/);
});

test("missing worker telemetry is unknown while disjoint and duplicate persisted ranges retain known baselines", async (t) => {
	const agentDir = await fixture(t);
	await writeRuns(agentDir, "missing-live", [
		{ id: "live", status: "running", sessionFile: path.join(agentDir, "absent.jsonl"), usage: null },
	]);
	const missing = await readSubagentSessionCost(agentDir, "missing-live");
	assert.equal(missing.cost, null);
	assert.equal(missing.output, null);
	assert.equal(missing.cacheHitRate, null);
	assert.equal(missing.incomplete, true);
	assert.ok(missing.warnings?.length);

	const absent = path.join(agentDir, "absent-shared.jsonl");
	const first = persistedUsage({ fromLine: 0, toLine: 2 });
	const second = persistedUsage({ input: 5, output: 2, cacheRead: 1, cacheWrite: 1, totalTokens: 9, cost: 0.05, fromLine: 2, toLine: 4 });
	await writeRuns(agentDir, "ranges", [
		{ id: "a", status: "completed", sessionFile: absent, usage: first },
		{ id: "a-retry-duplicate", status: "failed", sessionFile: absent, usage: first },
		{ id: "b", status: "completed", sessionFile: absent, usage: second },
	]);
	const ranged = await readSubagentSessionCost(agentDir, "ranges");
	assert.equal(ranged.input, 15);
	assert.equal(ranged.output, 6);
	assert.equal(ranged.cacheRead, 7);
	assert.equal(ranged.cacheWrite, 3);
	assert.equal(ranged.cost, 0.15000000000000002);
	assert.equal(ranged.promptTokens, 25);
	assert.equal(ranged.cacheHitRate, 7 / 25);
	assert.equal(ranged.incomplete, false);
});

test("partially overlapping ranges read their exact union without charging inherited gaps but remain incomplete", async (t) => {
	const agentDir = await fixture(t);
	const sessionFile = path.join(agentDir, "overlap.jsonl");
	const values = [1, 2, 4, 8, 16, 1000, 32, 64];
	const lines = values.map((input, index) => JSON.stringify(assistant({
		input,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: input,
		cost: { total: input / 100 },
	}, `line-${index}`)));
	await writeFile(sessionFile, `${lines.join("\n")}\n`, "utf8");
	const range = (fromLine: number, toLine: number, input: number, turns: number) => persistedUsage({
		input,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: input,
		cost: input / 100,
		turns,
		fromLine,
		toLine,
	});
	await writeRuns(agentDir, "overlap", [
		{ id: "a", status: "completed", sessionFile, usageFromLine: 0, usage: range(0, 3, 7, 3) },
		{ id: "b", status: "completed", sessionFile, usageFromLine: 2, usage: range(2, 5, 28, 3) },
		{ id: "c", status: "completed", sessionFile, usageFromLine: 6, usage: range(6, 8, 96, 2) },
	]);
	const result = await readSubagentSessionCost(agentDir, "overlap");
	assert.equal(result.input, 127);
	assert.equal(result.totalTokens, 127);
	assert.equal(result.cost, 1.27);
	assert.equal(result.turns, 7);
	assert.equal(result.promptTokens, 127);
	assert.equal(result.cacheHitRate, 0);
	assert.equal(result.incomplete, true, "ambiguous partial overlap must not be presented as complete");
	assert.match(result.warnings?.join("\n") ?? "", /overlapping transcript ranges/i);
});

test("live resume adds only its delta when settled shared ranges have inherited gaps", async (t) => {
	const agentDir = await fixture(t);
	const sessionFile = path.join(agentDir, "gapped.jsonl");
	const a = providerUsage();
	const b = providerUsage({ input: 5, output: 2, cacheRead: 1, cacheWrite: 1, totalTokens: 9, cost: { total: 0.05 } });
	const c = providerUsage({ input: 1, output: 1, cacheRead: 1, cacheWrite: 0, totalTokens: 3, cost: { total: 0.01 } });
	const inherited = providerUsage({ input: 1000, output: 500, cacheRead: 500, cacheWrite: 0, totalTokens: 2000, cost: { total: 50 } });
	await writeFile(sessionFile, `${[
		JSON.stringify({ type: "session", id: "fixed-session" }),
		JSON.stringify(assistant(inherited, "inherited-before")),
		JSON.stringify(assistant(a, "attempt-a")),
		JSON.stringify({ type: "message", message: { role: "user", content: "gap" } }),
		JSON.stringify(assistant(inherited, "inherited-gap")),
		JSON.stringify(assistant(b, "attempt-b")),
		JSON.stringify({ type: "message", message: { role: "user", content: "gap" } }),
		JSON.stringify(assistant(c, "attempt-c")),
	].join("\n")}\n`, "utf8");
	await writeRuns(agentDir, "gapped", [
		{ id: "a", status: "completed", sessionFile, usageFromLine: 2, usage: persistedUsage({ fromLine: 2, toLine: 4 }) },
		{ id: "b", status: "completed", sessionFile, usageFromLine: 5, usage: persistedUsage({ input: 5, output: 2, cacheRead: 1, cacheWrite: 1, totalTokens: 9, cost: 0.05, fromLine: 5, toLine: 7 }) },
		{ id: "c", status: "running", resumeOf: "b", sessionFile, usageFromLine: 7, usage: null },
	]);
	const result = await readSubagentSessionCost(agentDir, "gapped");
	assert.equal(result.input, 16);
	assert.equal(result.output, 7);
	assert.equal(result.cacheRead, 8);
	assert.equal(result.cacheWrite, 3);
	assert.equal(result.totalTokens, 34);
	assert.equal(result.cost, 0.16000000000000003);
	assert.equal(result.promptTokens, 27);
	assert.equal(result.cacheHitRate, 8 / 27);
	assert.equal(result.turns, 3);
	assert.equal(result.incomplete, false);
});

test("canonical parent and worker accounting is repeatable without volatile ids or paths", async (t) => {
	const readFixture = async (label: string) => {
		const agentDir = await fixture(t);
		const sessionFile = path.join(agentDir, `${label}-location.jsonl`);
		await writeFile(sessionFile, `${JSON.stringify(assistant(providerUsage(), `${label}-entry`))}\n`, "utf8");
		await writeRuns(agentDir, "deterministic", [
			{ id: `${label}-run`, status: "running", sessionFile, usageFromLine: 0, usage: null },
		]);
		return readSubagentSessionCost(agentDir, "deterministic");
	};
	const first = await readFixture("volatile-a");
	const second = await readFixture("volatile-b");
	assert.equal(first.input, 10);
	assert.equal(first.promptTokens, 18);
	assert.equal(first.cacheHitRate, 6 / 18);
	assert.deepEqual(canonicalUsage(second), canonicalUsage(first));
	assert.deepEqual(
		{ runs: second.runCount, live: second.hasLiveRuns },
		{ runs: first.runCount, live: first.hasLiveRuns },
	);
	assert.doesNotMatch(JSON.stringify(canonicalUsage(second)), /volatile|session-cost-usage/);

	const parentA = summarizeMainSessionUsage([assistant(providerUsage(), "another-volatile-a")]);
	const parentB = summarizeMainSessionUsage([assistant(providerUsage(), "another-volatile-b")]);
	assert.equal(parentA.promptTokens, 18);
	assert.equal(parentA.cacheHitRate, 6 / 18);
	assert.deepEqual(canonicalUsage(parentB), canonicalUsage(parentA));
	const render = (parent: typeof parentA, worker: typeof first) => renderSessionCostFooterLines({
		cwd: "/tmp/fixed",
		usage: parent,
		subagentCost: worker.cost,
		subagentUsage: worker,
		runCount: worker.runCount,
		model: { id: "fixed-model" },
	} as never, 500);
	assert.deepEqual(render(parentA, first), render(parentB, second));
});
