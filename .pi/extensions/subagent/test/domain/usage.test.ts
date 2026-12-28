// Unit tests for child-session usage accounting.
//
// Risk covered: token and cost figures are shown to the agent and the user to
// decide whether a run is worth its spend, so a parsing bug here is a wrong
// number, not a crash.

import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { test } from "node:test";

import * as usageApi from "../../usage.ts";
import { createUsageAccumulator, formatUsage, readSessionUsage, reconcileUsageSnapshots, sumUsageAttributions, usageFromProvider, type RunUsage } from "../../usage.ts";

async function writeSession(t: { after: (fn: () => unknown) => void }, lines: string[]): Promise<string> {
	const dir = await mkdtemp(path.join(tmpdir(), "subagent-usage-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const file = path.join(dir, "session.jsonl");
	await writeFile(file, `${lines.join("\n")}\n`, "utf8");
	return file;
}

let nextUsageLineId = 0;
function usageLine(role: string, usage: Record<string, unknown>): string {
	nextUsageLineId += 1;
	return JSON.stringify({ type: "message", id: `e${nextUsageLineId}`, message: { role, usage } });
}

test("readSessionUsage returns undefined without a session file", async () => {
	assert.equal(await readSessionUsage(undefined), undefined);
	assert.equal(await readSessionUsage("/nonexistent/session.jsonl"), undefined);
});

test("readSessionUsage sums assistant and nested toolResult usage", async (t) => {
	const file = await writeSession(t, [
		JSON.stringify({ type: "session", version: 3, id: "s" }),
		usageLine("assistant", { input: 10, output: 5, cacheRead: 1, cacheWrite: 2, totalTokens: 16, cost: { total: 0.1 } }),
		usageLine("toolResult", { input: 3, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 3, cost: { total: 0.02 } }),
		usageLine("assistant", { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { total: 0.005 } }),
	]);
	const usage = await readSessionUsage(file);
	assert.ok(usage);
	assert.equal(usage.input, 14);
	assert.equal(usage.output, 6);
	assert.equal(usage.cacheRead, 1);
	assert.equal(usage.cacheWrite, 2);
	assert.equal(usage.totalTokens, 21);
	assert.ok(Math.abs(usage.cost - 0.125) < 1e-9);
	assert.equal(usage.turns, 2, "only assistant messages count as turns");
});

test("readSessionUsage honours fromLine, so inherited context is not billed to the run", async (t) => {
	// A fork copies its parent's transcript verbatim and a resumed run keeps its
	// earlier attempts, so the leading lines are not this run's work. Summing the
	// whole file would double-count every inherited token across parent and child.
	const file = await writeSession(t, [
		JSON.stringify({ type: "session", version: 3, id: "s" }),
		usageLine("assistant", { input: 100, output: 50, totalTokens: 150, cost: { total: 1 } }),
		usageLine("toolResult", { input: 10, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 10, cost: { total: 0.1 } }),
		usageLine("assistant", { input: 2, output: 3, cacheRead: 0, cacheWrite: 0, totalTokens: 5, cost: { total: 0.02 } }),
		usageLine("assistant", { input: 1, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 1, cost: { total: 0 } }),
	]);
	const whole = await readSessionUsage(file);
	assert.ok(whole);
	assert.equal(whole.input, 113, "without fromLine the whole file is the run's usage");

	const fromTwo = await readSessionUsage(file, { fromLine: 2 });
	assert.ok(fromTwo);
	assert.equal(fromTwo.input, 13, "the first two lines were inherited, not spent by this run");
	assert.equal(fromTwo.output, 3);
	assert.equal(fromTwo.totalTokens, 16);
	assert.equal(fromTwo.turns, 2, "the inherited assistant turn is not a turn of this run");
	assert.ok(Math.abs(fromTwo.cost - 0.12) < 1e-9);

	// A baseline past the end of the file leaves nothing to attribute.
	assert.equal(await readSessionUsage(file, { fromLine: 9 }), undefined);
});

test("readSessionUsage warns on malformed lines and ignores non-usage entries", async (t) => {
	const file = await writeSession(t, [
		"{not json",
		"",
		JSON.stringify({ type: "session", version: 3, id: "s" }),
		JSON.stringify({ type: "message", message: { role: "user" } }),
		JSON.stringify({ type: "usage", kind: "cache_warm", usage: { totalTokens: 999 } }),
		usageLine("assistant", { input: "nonsense", totalTokens: 4 }),
	]);
	const usage = await readSessionUsage(file);
	assert.ok(usage);
	assert.equal(usage.totalTokens, 4, "non-numeric input is dropped without erasing other valid fields");
	assert.equal(usage.input, null);
	assert.equal(usage.turns, 1);
	assert.equal(usage.incomplete, true);
});

test("readSessionUsage returns undefined when the session recorded nothing", async (t) => {
	const file = await writeSession(t, [JSON.stringify({ type: "session", version: 3, id: "s" })]);
	assert.equal(await readSessionUsage(file), undefined);
});

test("formatUsage abbreviates token counts at each magnitude", () => {
	const base = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 };
	assert.equal(formatUsage(undefined), undefined);
	assert.equal(formatUsage({ ...base, totalTokens: 999 }), "999 tok · 1 turn");
	assert.equal(formatUsage({ ...base, totalTokens: 1_500 }), "1.5k tok · 1 turn");
	assert.equal(formatUsage({ ...base, totalTokens: 12_345 }), "12k tok · 1 turn");
});

test("formatUsage pluralizes turns and suppresses a zero cost", () => {
	const base = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 10, cost: 0 };
	assert.equal(formatUsage({ ...base, turns: 1 }), "10 tok · 1 turn");
	assert.equal(formatUsage({ ...base, turns: 3 }), "10 tok · 3 turns");
	assert.equal(formatUsage({ ...base, turns: 2, cost: 0.123456 }), "10 tok · 2 turns · $0.123456");
});

test("readSessionUsage derives prompt tokens and a ratio hit rate from complete Pi buckets", async (t) => {
	const file = await writeSession(t, [
		usageLine("assistant", { input: 10, output: 5, cacheRead: 6, cacheWrite: 4, totalTokens: 25, cost: { total: 0.1 } }),
		usageLine("toolResult", { input: 2, output: 1, cacheRead: 3, cacheWrite: 1, totalTokens: 7, cost: { total: 0.02 } }),
	]);
	const usage = await readSessionUsage(file);
	assert.ok(usage);
	assert.equal(usage.promptTokens, 26);
	assert.equal(usage.cacheHitRate, 9 / 26);
	assert.equal(usage.incomplete, false);
	assert.deepEqual(usage.warnings, []);
	assert.match(formatUsage(usage) ?? "", /R9/);
	assert.match(formatUsage(usage) ?? "", /W5/);
	assert.match(formatUsage(usage) ?? "", /CH34\.6%/);
});

test("missing output and cost are independent unknowns, not zeroes", async (t) => {
	const file = await writeSession(t, [
		usageLine("assistant", { input: 10, cacheRead: 5, cacheWrite: 0, totalTokens: 15 }),
	]);
	const usage = await readSessionUsage(file);
	assert.ok(usage);
	assert.equal(usage.input, 10);
	assert.equal(usage.output, null);
	assert.equal(usage.cost, null);
	assert.equal(usage.promptTokens, 15);
	assert.equal(usage.cacheHitRate, 1 / 3);
	assert.equal(usage.incomplete, true);
	assert.match(formatUsage(usage) ?? "", /output unknown/);
	assert.match(formatUsage(usage) ?? "", /cost unknown/);
	assert.doesNotMatch(formatUsage(usage) ?? "", /\$0\.000000/);
});

test("a missing cache bucket or zero prompt denominator makes only derived hit accounting unknown", async (t) => {
	const missingCache = await writeSession(t, [
		usageLine("assistant", { input: 10, output: 2, cacheWrite: 0, totalTokens: 12, cost: { total: 0.01 } }),
	]);
	const missing = await readSessionUsage(missingCache);
	assert.ok(missing);
	assert.equal(missing.output, 2);
	assert.equal(missing.cost, 0.01);
	assert.equal(missing.promptTokens, null);
	assert.equal(missing.cacheHitRate, null);

	const zeroFile = await writeSession(t, [
		usageLine("assistant", { input: 0, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { total: 0 } }),
	]);
	const zero = await readSessionUsage(zeroFile);
	assert.ok(zero);
	assert.equal(zero.promptTokens, 0);
	assert.equal(zero.cacheHitRate, null);
	assert.equal(zero.output, 2);
	assert.equal(zero.cost, 0);
});

test("corrupt usage lines warn, retain valid baselines, and mark accounting incomplete", async (t) => {
	const file = await writeSession(t, [
		usageLine("assistant", { input: 10, output: 4, cacheRead: 2, cacheWrite: 1, totalTokens: 17, cost: { total: 0.1 } }),
		"{not json",
		usageLine("assistant", { input: 5, output: 2, cacheRead: 1, cacheWrite: 0, totalTokens: 8, cost: { total: 0.05 } }),
	]);
	const warnings: string[] = [];
	const usage = await readSessionUsage(file, { onWarning: (warning) => warnings.push(warning) });
	assert.ok(usage);
	assert.equal(usage.input, 15);
	assert.equal(usage.output, 6);
	assert.equal(usage.cost, 0.15000000000000002);
	assert.equal(usage.incomplete, true);
	assert.equal(warnings.length, 1);
	assert.match(warnings[0] ?? "", /line 2.*corrupt/i);
	assert.deepEqual(usage.warnings, warnings);
	assert.match(formatUsage(usage) ?? "", /incomplete/);
	assert.match(formatUsage(usage) ?? "", /line 2: corrupt JSON; usage line skipped/);

	const inherited = await readSessionUsage(file, { fromLine: 2, onWarning: (warning) => warnings.push(warning) });
	assert.ok(inherited);
	assert.equal(inherited.input, 5, "the valid post-baseline line remains attributed");
	assert.equal(warnings.length, 1, "corrupt inherited context is outside this run's accounted range");
});

test("shared transcript ranges deduplicate repeats and sum only disjoint attempt slices", () => {
	const sumAttributions = (usageApi as unknown as {
		sumUsageAttributions?: (entries: Iterable<{ sessionFile?: string; usage: RunUsage | undefined }>) => RunUsage | undefined;
	}).sumUsageAttributions;
	assert.equal(typeof sumAttributions, "function", "range-aware public aggregation seam");
	if (!sumAttributions) return;
	const slice = (input: number, fromLine: number, toLine: number, output: number | null = 2): RunUsage => ({
		...usageFromProvider({
			input,
			output,
			cacheRead: 1,
			cacheWrite: 0,
			totalTokens: input + (output ?? 0) + 1,
			cost: { total: 0.01 },
		})!,
		turns: 1,
		fromLine,
		toLine,
	});
	const first = slice(10, 0, 2);
	const second = slice(5, 2, 4);
	const otherFile = slice(7, 0, 2);
	const total = sumAttributions([
		{ sessionFile: "/shared.jsonl", usage: first },
		{ sessionFile: "/shared.jsonl", usage: { ...first } },
		{ sessionFile: "/shared.jsonl", usage: second },
		{ sessionFile: "/other.jsonl", usage: otherFile },
	]);
	assert.ok(total);
	assert.equal(total.input, 22, "the duplicate [0,2) slice is counted once; disjoint and different-file slices remain");
	assert.equal(total.output, 6);
	assert.equal(total.cost, 0.03);
	assert.equal(total.turns, 3);
	assert.equal(total.incomplete, false);

	const overlap = sumAttributions([
		{ sessionFile: "/shared.jsonl", usage: first },
		{ sessionFile: "/shared.jsonl", usage: slice(20, 1, 3) },
	]);
	assert.ok(overlap);
	assert.equal(overlap.input, 10, "an ambiguous partial overlap is not added a second time");
	assert.equal(overlap.incomplete, true);
	assert.match(overlap.warnings?.join("\n") ?? "", /overlapping transcript ranges/i);

	const independent = sumAttributions([
		{ sessionFile: "/shared.jsonl", usage: first },
		{ sessionFile: "/shared.jsonl", usage: slice(5, 2, 4, null) },
	]);
	assert.ok(independent);
	assert.equal(independent.output, null);
	assert.equal(independent.cost, 0.02, "unknown output does not erase known cost");
});

test("an assistant message without a usage property is an incomplete turn", async (t) => {
	const file = await writeSession(t, [
		JSON.stringify({ type: "message", message: { role: "assistant", content: [] } }),
	]);
	const usage = await readSessionUsage(file);
	assert.ok(usage);
	assert.equal(usage.input, null);
	assert.equal(usage.cost, null);
	assert.equal(usage.turns, 1);
	assert.equal(usage.incomplete, true);
	assert.match(usage.warnings?.join("\n") ?? "", /line 1.*usage/i);
});

test("absent assistant usage preserves a valid sibling baseline and counts both turns", async (t) => {
	const file = await writeSession(t, [
		usageLine("assistant", { input: 3, output: 2, cacheRead: 1, cacheWrite: 0, totalTokens: 6, cost: { total: 0.03 } }),
		JSON.stringify({ type: "message", message: { role: "assistant", content: [] } }),
	]);
	const usage = await readSessionUsage(file);
	assert.ok(usage);
	assert.equal(usage.input, 3);
	assert.equal(usage.cost, 0.03);
	assert.equal(usage.turns, 2);
	assert.equal(usage.incomplete, true);
	assert.match(usage.warnings?.join("\n") ?? "", /line 2.*usage/i);
});

test("snapshot reconciliation preserves the best known value independently for every nullable metric", () => {
	const metrics = ["input", "output", "cacheRead", "cacheWrite", "totalTokens", "cost"] as const;
	const larger: RunUsage = {
		input: 100,
		output: 40,
		cacheRead: 10,
		cacheWrite: 5,
		totalTokens: 155,
		cost: 1,
		turns: 3,
		incomplete: false,
		warnings: [],
	};
	const smaller: RunUsage = {
		input: 40,
		output: 16,
		cacheRead: 4,
		cacheWrite: 2,
		totalTokens: 62,
		cost: 0.4,
		turns: 2,
		incomplete: false,
		warnings: [],
		fromLine: 0,
		toLine: 2,
	};

	for (const metric of metrics) {
		for (const nullSide of ["larger", "smaller"] as const) {
			const left = { ...larger, ...(nullSide === "larger" ? { [metric]: null } : {}) };
			const right = { ...smaller, ...(nullSide === "smaller" ? { [metric]: null } : {}) };
			for (const swap of [false, true]) {
				const current = swap ? right : left;
				const transcript = swap ? left : right;
				const reconciled = reconcileUsageSnapshots(current, transcript);
				const description = `${metric} null on ${nullSide}, swap ${swap}`;
				assert.ok(reconciled, description);
				for (const name of metrics) {
					const a = left[name];
					const b = right[name];
					const expected = a === null ? b : b === null ? a : Math.max(a, b);
					assert.equal(reconciled[name], expected, `${description}: ${name}`);
				}
				assert.equal(reconciled.turns, 3, description);
				assert.equal(reconciled.incomplete, true, description);
			}
		}
	}
});

test("canonical usage output is repeatable and contains no volatile entry ids", async (t) => {
	const lines = [
		usageLine("assistant", { input: 10, output: 5, cacheRead: 6, cacheWrite: 4, totalTokens: 25, cost: { total: 0.1 } }),
	];
	const firstFile = await writeSession(t, lines);
	const secondFile = await writeSession(t, lines);
	const first = await readSessionUsage(firstFile);
	const second = await readSessionUsage(secondFile);
	assert.deepEqual(second, first);
	assert.equal(formatUsage(second), formatUsage(first));
	assert.doesNotMatch(JSON.stringify(second), /e\d+/);
});

test("PR8 R18 reconciliation preserves a dominating snapshot's transcript range", () => {
	const transcript: RunUsage = {
		...usageFromProvider({ input: 10, output: 2, cacheRead: 1, cacheWrite: 0, totalTokens: 13 })!,
		turns: 2,
		fromLine: 5,
		toLine: 9,
	};
	const current: RunUsage = {
		...transcript,
		input: 20,
		output: 4,
		cacheRead: 2,
		turns: 3,
		cost: 0.2,
		incomplete: false,
		warnings: [],
		fromLine: undefined,
		toLine: undefined,
	};
	delete current.fromLine;
	delete current.toLine;
	const merged = reconcileUsageSnapshots(current, transcript);
	assert.ok(merged);
	assert.equal(merged.fromLine, 5);
	assert.equal(merged.toLine, 9);
	const total = sumUsageAttributions([
		{ sessionFile: "/same.jsonl", usage: merged },
		{ sessionFile: "/same.jsonl", usage: merged },
	]);
	assert.ok(total);
	assert.equal(total.cost, 0.2, "the same transcript range is charged once");
	assert.equal(total.input, 20);
});

test("PR8 R19 invalid prompt buckets keep derived prompt metrics unknown", () => {
	const accumulator = createUsageAccumulator();
	accumulator.add({ input: 10, output: 2, cacheRead: 3, cacheWrite: 1, totalTokens: 16, cost: { total: 0.1 } }, true, "turn 1");
	accumulator.add({ input: 10, output: 2, cacheRead: -1, cacheWrite: 1, totalTokens: 16, cost: { total: 0.1 } }, true, "turn 2");
	const usage = accumulator.finish();
	assert.equal(usage.promptTokens, null);
	assert.equal(usage.cacheHitRate, null);
	assert.equal(usage.cacheRead, 3, "known baseline from the valid turn remains visible");
	assert.equal(usage.output, 4);
	assert.equal(usage.cost, 0.2);
	assert.equal(usage.incomplete, true);
	assert.ok(usage.warnings?.some((warning) => /corrupt usage\.cacheRead/.test(warning)));
});