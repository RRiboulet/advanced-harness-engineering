import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { test } from "node:test";

import {
	readSubagentSessionCost,
	renderSessionCostFooterLines,
	summarizeMainSessionUsage,
} from "../../session-cost/cost.ts";
import { readSessionUsage, type RunUsage } from "../usage.ts";

function providerUsage(input: number, cost = input / 100) {
	return {
		input,
		output: 2,
		cacheRead: 1,
		cacheWrite: 0,
		totalTokens: input + 3,
		cost: { total: cost },
	};
}

function persistedUsage(input: number, fromLine: number, toLine: number) {
	return {
		input,
		output: 2,
		cacheRead: 1,
		cacheWrite: 0,
		totalTokens: input + 3,
		cost: input / 100,
		turns: 1,
		incomplete: false,
		warnings: [],
		fromLine,
		toLine,
	};
}

function assistant(usage: unknown) {
	return { type: "message", message: { role: "assistant", usage } };
}

function assistantWithoutUsage() {
	return { type: "message", message: { role: "assistant", content: [] } };
}

function unrangedUsage(input: number): Record<string, unknown> {
	const usage: Record<string, unknown> = persistedUsage(input, 0, 0);
	delete usage.fromLine;
	delete usage.toLine;
	return usage;
}

function advisorCustom(usage: unknown) {
	return {
		type: "custom",
		customType: "orchestrator-advisor",
		data: {
			called: true,
			model: { provider: "fixed-provider", model: "fixed-model" },
			usage,
		},
	};
}

test("a live RPC snapshot still unions settled ranges with only the live suffix", async (t) => {
	const agentDir = await mkdtemp(path.join(tmpdir(), "uce15-live-resume-"));
	t.after(() => rm(agentDir, { recursive: true, force: true }));
	const sessionId = "fixed-session";
	const sessionFile = path.join(agentDir, "shared.jsonl");
	await writeFile(sessionFile, [
		JSON.stringify(assistant(providerUsage(3))),
		JSON.stringify(assistant(providerUsage(1_000, 10))), // inherited gap: never charge it
		JSON.stringify(assistant(providerUsage(5))),
	].join("\n") + "\n", "utf8");
	const runsDir = path.join(agentDir, "subagents", sessionId);
	await mkdir(runsDir, { recursive: true });
	await writeFile(path.join(runsDir, "runs.json"), JSON.stringify([
		{
			id: "settled",
			status: "completed",
			sessionFile,
			usageFromLine: 0,
			usage: persistedUsage(3, 0, 1),
		},
		{
			id: "live",
			status: "running",
			resumeOf: "settled",
			sessionFile,
			usageFromLine: 2,
			// An RPC snapshot already exists; this must not select the earliest suffix.
			usage: persistedUsage(5, 2, 3),
		},
	]), "utf8");

	const result = await readSubagentSessionCost(agentDir, sessionId);
	assert.equal(result.input, 8, "3 settled + 5 live, excluding the inherited 1000");
	assert.equal(result.cost, 0.08);
	assert.equal(result.incomplete, false);
	const footer = renderSessionCostFooterLines({
		cwd: "/tmp/fixed",
		usage: summarizeMainSessionUsage([]),
		subagentCost: result.cost,
		subagentUsage: result,
		runCount: result.runCount,
		model: { id: "fixed-model" },
	} as never, 500)[1] ?? "";
	assert.match(footer, /sub .*↑8/);
	assert.doesNotMatch(footer, /1\.0k|1000/);
});

test("shared-range transcript reads retain null assistant usage as incomplete", async (t) => {
	const agentDir = await mkdtemp(path.join(tmpdir(), "uce15-null-range-"));
	t.after(() => rm(agentDir, { recursive: true, force: true }));
	const sessionId = "fixed-null-range";
	const sessionFile = path.join(agentDir, "shared.jsonl");
	await writeFile(sessionFile, [
		JSON.stringify(assistant(providerUsage(3))),
		JSON.stringify(assistant(null)),
		JSON.stringify(assistant(providerUsage(5))),
	].join("\n") + "\n", "utf8");
	const runsDir = path.join(agentDir, "subagents", sessionId);
	await mkdir(runsDir, { recursive: true });
	await writeFile(path.join(runsDir, "runs.json"), JSON.stringify([
		{ id: "a", status: "completed", sessionFile, usage: persistedUsage(3, 0, 1) },
		{
			id: "b",
			status: "completed",
			sessionFile,
			usage: { ...persistedUsage(5, 1, 3), incomplete: true, warnings: ["persisted baseline incomplete"] },
		},
	]), "utf8");

	const result = await readSubagentSessionCost(agentDir, sessionId);
	assert.equal(result.input, 8);
	assert.equal(result.turns, 3);
	assert.equal(result.incomplete, true);
	assert.match(result.warnings?.join("\n") ?? "", /line 2.*usage|usage.*line 2/i);
});

test("null parent assistant usage is incomplete and does not erase a known baseline", () => {
	const summary = summarizeMainSessionUsage([
		assistant(providerUsage(10)),
		assistant(null),
	]);
	assert.equal(summary.hasUsage, true);
	assert.equal(summary.input, 10);
	assert.equal(summary.cost, 0.1);
	assert.equal(summary.incomplete, true);
	assert.match(summary.warnings?.join("\n") ?? "", /usage.*(?:missing|corrupt|null)|(?:missing|corrupt|null).*usage/i);

	const onlyNull = summarizeMainSessionUsage([assistant(null)]);
	assert.equal(onlyNull.input, null);
	assert.equal(onlyNull.cost, null);
	assert.equal(onlyNull.incomplete, true);
});

test("parent accounting treats an absent assistant usage property as an incomplete turn", () => {
	const onlyMissing = summarizeMainSessionUsage([assistantWithoutUsage()]);
	assert.equal(onlyMissing.hasUsage, true);
	assert.equal(onlyMissing.input, null);
	assert.equal(onlyMissing.cost, null);
	assert.equal(onlyMissing.turns, 1);
	assert.equal(onlyMissing.incomplete, true);

	const withBaseline = summarizeMainSessionUsage([
		assistant(providerUsage(3)),
		assistantWithoutUsage(),
	]);
	assert.equal(withBaseline.input, 3);
	assert.equal(withBaseline.cost, 0.03);
	assert.equal(withBaseline.turns, 2);
	assert.equal(withBaseline.incomplete, true);
	assert.match(withBaseline.warnings?.join("\n") ?? "", /assistant usage.*missing|missing.*assistant usage/i);
});

test("parent null-usage baseline preservation is independent of entry order", () => {
	const valid = assistant(providerUsage(3));
	const missing = assistant(null);
	for (const entries of [[missing, valid], [valid, missing]]) {
		const summary = summarizeMainSessionUsage(entries);
		assert.equal(summary.input, 3, JSON.stringify(entries));
		assert.equal(summary.cost, 0.03, JSON.stringify(entries));
		assert.equal(summary.turns, 2, JSON.stringify(entries));
		assert.equal(summary.incomplete, true, JSON.stringify(entries));
		assert.match(summary.warnings?.join("\n") ?? "", /usage.*(?:missing|corrupt|null)|(?:missing|corrupt|null).*usage/i);
	}
});

test("parent and transcript accounting preserve known metrics for every missing or corrupt usage permutation", async (t) => {
	const agentDir = await mkdtemp(path.join(tmpdir(), "uce15-usage-permutations-"));
	t.after(() => rm(agentDir, { recursive: true, force: true }));
	const sessionFile = path.join(agentDir, "shared.jsonl");
	const known = [assistant(providerUsage(3)), assistant(providerUsage(5))];
	const corruptFields = {
		input: "corrupt",
		output: "corrupt",
		cacheRead: "corrupt",
		cacheWrite: "corrupt",
		totalTokens: "corrupt",
		cost: { total: "corrupt" },
	};
	const boundaries = [
		["null", assistant(null)],
		["absent", assistantWithoutUsage()],
		["corrupt object", assistant("corrupt")],
		["corrupt fields", assistant(corruptFields)],
	] as const;
	const metrics = (usage: RunUsage) => ({
		input: usage.input,
		output: usage.output,
		cacheRead: usage.cacheRead,
		cacheWrite: usage.cacheWrite,
		totalTokens: usage.totalTokens,
		cost: usage.cost,
		promptTokens: usage.promptTokens,
		cacheHitRate: usage.cacheHitRate,
		turns: usage.turns,
		incomplete: usage.incomplete,
	});
	const expected = {
		input: 8,
		output: 4,
		cacheRead: 2,
		cacheWrite: 0,
		totalTokens: 14,
		cost: 0.08,
		promptTokens: 10,
		cacheHitRate: 0.2,
		turns: 3,
		incomplete: true,
	};

	for (const [label, boundary] of boundaries) {
		for (const order of [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]]) {
			const items = [...known, boundary];
			const entries = order.map((index) => items[index]!);
			const description = `${label}: ${order.join(",")}`;
			const expectedForBoundary = label === "corrupt fields"
				? { ...expected, promptTokens: null, cacheHitRate: null }
				: expected;
			const parent = summarizeMainSessionUsage(entries);
			assert.deepEqual(metrics(parent), expectedForBoundary, `parent ${description}`);

			await writeFile(sessionFile, `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`, "utf8");
			const transcript = await readSessionUsage(sessionFile);
			assert.ok(transcript, `transcript ${description}`);
			assert.deepEqual(metrics(transcript), metrics(parent), `transcript parity ${description}`);
		}
	}
});

test("parent and transcript accumulators distinguish missing fields from skipped corrupt values", async (t) => {
	const agentDir = await mkdtemp(path.join(tmpdir(), "uce15-field-permutations-"));
	t.after(() => rm(agentDir, { recursive: true, force: true }));
	const sessionFile = path.join(agentDir, "shared.jsonl");
	const { output: _output, ...withoutOutput } = providerUsage(5);
	const boundaries = [
		["missing", assistant(withoutOutput), null],
		["corrupt", assistant({ ...providerUsage(5), output: "corrupt" }), 4],
	] as const;
	for (const [label, boundary, expectedOutput] of boundaries) {
		for (const order of [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]]) {
			const items = [assistant(providerUsage(3)), boundary, assistant(providerUsage(7))];
			const entries = order.map((index) => items[index]!);
			const description = `${label} output: ${order.join(",")}`;
			const parent = summarizeMainSessionUsage(entries);
			assert.equal(parent.input, 15, description);
			assert.equal(parent.output, expectedOutput, description);
			assert.equal(parent.cost, 0.15000000000000002, description);
			assert.equal(parent.turns, 3, description);
			assert.equal(parent.incomplete, true, description);

			await writeFile(sessionFile, `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`, "utf8");
			const transcript = await readSessionUsage(sessionFile);
			assert.ok(transcript, description);
			assert.equal(transcript.input, parent.input, description);
			assert.equal(transcript.output, parent.output, description);
			assert.equal(transcript.cost, parent.cost, description);
			assert.equal(transcript.turns, parent.turns, description);
			assert.equal(transcript.promptTokens, parent.promptTokens, description);
			assert.equal(transcript.cacheHitRate, parent.cacheHitRate, description);
		}
	}
});

test("settled range rereads reconcile persisted incomplete diagnostics", async (t) => {
	const agentDir = await mkdtemp(path.join(tmpdir(), "uce15-persisted-diagnostics-"));
	t.after(() => rm(agentDir, { recursive: true, force: true }));
	const sessionId = "fixed-diagnostics";
	const sessionFile = path.join(agentDir, "shared.jsonl");
	await writeFile(sessionFile, [
		JSON.stringify(assistant(providerUsage(3))),
		JSON.stringify(assistant(providerUsage(5))),
	].join("\n") + "\n", "utf8");
	const runsDir = path.join(agentDir, "subagents", sessionId);
	await mkdir(runsDir, { recursive: true });
	await writeFile(path.join(runsDir, "runs.json"), JSON.stringify([
		{
			id: "a",
			status: "completed",
			sessionFile,
			usage: { ...persistedUsage(3, 0, 1), incomplete: true, warnings: ["persisted A diagnostic"] },
		},
		{
			id: "b",
			status: "completed",
			sessionFile,
			usage: { ...persistedUsage(5, 1, 2), incomplete: true, warnings: ["persisted B diagnostic"] },
		},
	]), "utf8");

	const result = await readSubagentSessionCost(agentDir, sessionId);
	assert.equal(result.input, 8);
	assert.equal(result.cost, 0.08);
	assert.equal(result.incomplete, true);
	assert.match(result.warnings?.join("\n") ?? "", /persisted A diagnostic/);
	assert.match(result.warnings?.join("\n") ?? "", /persisted B diagnostic/);
});

test("mixed legacy and RPC ranges exclude inherited gaps during a live resume", async (t) => {
	const agentDir = await mkdtemp(path.join(tmpdir(), "uce15-mixed-ranges-"));
	t.after(() => rm(agentDir, { recursive: true, force: true }));
	const sessionId = "fixed-mixed-ranges";
	const sessionFile = path.join(agentDir, "shared.jsonl");
	await writeFile(sessionFile, [3, 1_000, 5, 6].map((input) =>
		JSON.stringify(assistant(providerUsage(input))),
	).join("\n") + "\n", "utf8");
	const runsDir = path.join(agentDir, "subagents", sessionId);
	await mkdir(runsDir, { recursive: true });
	const runsPath = path.join(runsDir, "runs.json");
	const writeRuns = async (settledBUsage: Record<string, unknown>) => {
		await writeFile(runsPath, JSON.stringify([
			{
				id: "a",
				status: "completed",
				sessionFile,
				usageFromLine: 0,
				usage: persistedUsage(3, 0, 1),
			},
			{
				id: "b",
				status: "completed",
				sessionFile,
				usageFromLine: 2,
				usage: settledBUsage,
			},
			{
				id: "c",
				status: "running",
				resumeOf: "b",
				sessionFile,
				usageFromLine: 3,
				usage: unrangedUsage(6),
			},
		]), "utf8");
	};

	await writeRuns(unrangedUsage(5));
	const mixed = await readSubagentSessionCost(agentDir, sessionId);
	assert.equal(mixed.input, 14, "3 + 5 + 6; the inherited 1000-token gap stays excluded");
	assert.equal(mixed.cost, 0.14);
	assert.equal(mixed.turns, 3);
	assert.equal(mixed.incomplete, false);

	await writeRuns(persistedUsage(5, 2, 3));
	const explicitlyRanged = await readSubagentSessionCost(agentDir, sessionId);
	assert.equal(explicitlyRanged.input, 14);
	assert.equal(explicitlyRanged.cost, 0.14);
	assert.equal(explicitlyRanged.turns, 3);
	assert.equal(explicitlyRanged.incomplete, false);
});

test("mixed-range planning crosses gap positions and live or settled status without charging inheritance", async (t) => {
	const agentDir = await mkdtemp(path.join(tmpdir(), "uce15-mixed-range-permutations-"));
	t.after(() => rm(agentDir, { recursive: true, force: true }));
	const sessionId = "fixed-mixed-range-permutations";
	const sessionFile = path.join(agentDir, "shared.jsonl");
	const runsDir = path.join(agentDir, "subagents", sessionId);
	await mkdir(runsDir, { recursive: true });
	const runsPath = path.join(runsDir, "runs.json");

	for (const gapAfterB of [false, true]) {
		const values = gapAfterB ? [3, 5, 1_000, 6] : [3, 1_000, 5, 6];
		await writeFile(sessionFile, `${values.map((input) =>
			JSON.stringify(assistant(providerUsage(input))),
		).join("\n")}\n`, "utf8");
		for (const status of ["running", "completed"]) {
			await writeFile(runsPath, JSON.stringify([
				{
					id: "a",
					status: "completed",
					sessionFile,
					usageFromLine: 0,
					usage: persistedUsage(3, 0, 1),
				},
				{
					id: "b",
					status: "completed",
					sessionFile,
					usageFromLine: gapAfterB ? 1 : 2,
					usage: {
						...unrangedUsage(5),
						incomplete: true,
						warnings: ["persisted B diagnostic"],
					},
				},
				{
					id: "c",
					status,
					resumeOf: "b",
					sessionFile,
					usageFromLine: 3,
					usage: persistedUsage(6, 3, 4),
				},
			]), "utf8");

			const result = await readSubagentSessionCost(agentDir, sessionId);
			const description = `gap ${gapAfterB ? "after" : "before"} B, C ${status}`;
			assert.equal(result.input, 14, description);
			assert.equal(result.cost, 0.14, description);
			assert.equal(result.turns, 3, description);
			assert.equal(result.incomplete, true, description);
			assert.match(result.warnings?.join("\n") ?? "", /persisted B diagnostic/, description);
		}
	}
});

test("mixed-range rereads retain known baselines across 384 complete and lagging permutations", async (t) => {
	const agentDir = await mkdtemp(path.join(tmpdir(), "uce15-lagging-mixed-ranges-"));
	t.after(() => rm(agentDir, { recursive: true, force: true }));
	const sessionId = "fixed-lagging-mixed-ranges";
	const sessionFile = path.join(agentDir, "shared.jsonl");
	const runsDir = path.join(agentDir, "subagents", sessionId);
	await mkdir(runsDir, { recursive: true });
	const runsPath = path.join(runsDir, "runs.json");
	const orders = [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]];
	let permutations = 0;

	for (const gapAfterB of [false, true]) {
		const values = gapAfterB ? [3, 5, 1_000, 6] : [3, 1_000, 5, 6];
		for (const lagging of [false, true]) {
			// In the lagging case C's six-token RPC snapshot is known, but its
			// final transcript line has not been flushed yet.
			const transcriptValues = lagging ? values.slice(0, -1) : values;
			await writeFile(sessionFile, `${transcriptValues.map((input) =>
				JSON.stringify(assistant(providerUsage(input))),
			).join("\n")}\n`, "utf8");
			for (const cStatus of ["running", "completed"]) {
				for (const cRanged of [false, true]) {
					for (const bRanged of [false, true]) {
						for (const bDiagnostic of [false, true]) {
							const bFromLine = gapAfterB ? 1 : 2;
							const runs = [
								{
									id: "a",
									status: "completed",
									sessionFile,
									usageFromLine: 0,
									usage: persistedUsage(3, 0, 1),
								},
								{
									id: "b",
									status: "completed",
									sessionFile,
									usageFromLine: bFromLine,
									usage: {
										...(bRanged ? persistedUsage(5, bFromLine, bFromLine + 1) : unrangedUsage(5)),
										incomplete: bDiagnostic,
										warnings: bDiagnostic ? ["persisted B diagnostic"] : [],
									},
								},
								{
									id: "c",
									status: cStatus,
									resumeOf: "b",
									sessionFile,
									usageFromLine: 3,
									usage: cRanged ? persistedUsage(6, 3, 4) : unrangedUsage(6),
								},
							];
							for (const order of orders) {
								await writeFile(runsPath, JSON.stringify(order.map((index) => runs[index])), "utf8");
								const result = await readSubagentSessionCost(agentDir, sessionId);
								const description = `gap ${gapAfterB ? "after" : "before"} B, ${lagging ? "lagging" : "complete"}, C ${cStatus}/${cRanged ? "ranged" : "unranged"}, B ${bRanged ? "ranged" : "unranged"}, diagnostic ${bDiagnostic}, order ${order.join("")}`;
								assert.equal(result.input, 14, description);
								assert.equal(result.cost, 0.14, description);
								assert.equal(result.turns, 3, description);
								const expectedIncomplete = bDiagnostic || (lagging && cStatus === "running");
								assert.equal(result.incomplete, expectedIncomplete, description);
								permutations += 1;
							}
						}
					}
				}
			}
		}
	}
	assert.equal(permutations, 384);
});

test("mixed-range rereads reconcile every nullable metric across 1,152 complete and lagging permutations", async (t) => {
	const agentDir = await mkdtemp(path.join(tmpdir(), "uce15-lagging-nullable-ranges-"));
	t.after(() => rm(agentDir, { recursive: true, force: true }));
	const sessionId = "fixed-lagging-nullable-ranges";
	const sessionFile = path.join(agentDir, "shared.jsonl");
	const runsDir = path.join(agentDir, "subagents", sessionId);
	await mkdir(runsDir, { recursive: true });
	const runsPath = path.join(runsDir, "runs.json");
	const orders = [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]];
	const metrics = ["input", "output", "cacheRead", "cacheWrite", "totalTokens", "cost"] as const;
	const complete = { input: 14, output: 6, cacheRead: 3, cacheWrite: 0, totalTokens: 23, cost: 0.14 };
	const withoutC = { input: 8, output: 4, cacheRead: 2, cacheWrite: 0, totalTokens: 14, cost: 0.08 };
	let permutations = 0;

	for (const [gapAfterB, lagging] of [[false, false], [false, true], [true, false], [true, true]] as const) {
		// In lagging cases C's final transcript line is absent and its RPC
		// snapshot is the only source for the affected contribution.
		const allValues = gapAfterB ? [3, 5, 1_000, 6] : [3, 1_000, 5, 6];
		const values = lagging ? allValues.slice(0, -1) : allValues;
		await writeFile(sessionFile, `${values.map((input) =>
			JSON.stringify(assistant(providerUsage(input))),
		).join("\n")}\n`, "utf8");
		for (const cStatus of ["running", "completed"]) {
			for (const cRanged of [false, true]) {
				for (const bRanged of [false, true]) {
					for (const metric of metrics) {
						const bFromLine = gapAfterB ? 1 : 2;
						const runs = [
							{
								id: "a",
								status: "completed",
								sessionFile,
								usageFromLine: 0,
								usage: persistedUsage(3, 0, 1),
							},
							{
								id: "b",
								status: "completed",
								sessionFile,
								usageFromLine: bFromLine,
								usage: bRanged ? persistedUsage(5, bFromLine, bFromLine + 1) : unrangedUsage(5),
							},
							{
								id: "c",
								status: cStatus,
								resumeOf: "b",
								sessionFile,
								usageFromLine: 3,
								usage: {
									...(cRanged ? persistedUsage(6, 3, 4) : unrangedUsage(6)),
									[metric]: null,
								},
							},
						];
						for (const order of orders) {
							await writeFile(runsPath, JSON.stringify(order.map((index) => runs[index])), "utf8");
							const result = await readSubagentSessionCost(agentDir, sessionId);
							const description = `${lagging ? "lagging" : "complete"}, gap ${gapAfterB ? "after" : "before"} B, C ${cStatus}/${cRanged ? "ranged" : "unranged"}, B ${bRanged ? "ranged" : "unranged"}, null ${metric}, order ${order.join("")}`;
							// A settled unranged C is an independent additive snapshot, so
							// its unknown metric remains unknown. Otherwise reconciliation
							// retains the known A+B baseline from the lagging transcript.
							const cIndependent = cStatus === "completed" && !cRanged;
							const expected: Record<(typeof metrics)[number], number | null> = {
								...complete,
								[metric]: cIndependent ? null : lagging ? withoutC[metric] : complete[metric],
							};
							for (const name of metrics) assert.equal(result[name], expected[name], `${description}: ${name}`);
							assert.equal(result.turns, 3, description);
							assert.equal(result.incomplete, true, description);
							const promptTokens = expected.input === null || expected.cacheRead === null || expected.cacheWrite === null
								? null
								: expected.input + expected.cacheRead + expected.cacheWrite;
							assert.equal(result.promptTokens, promptTokens, `${description}: promptTokens`);
							const cacheHitRate = expected.cacheRead === null || promptTokens === null || promptTokens === 0
								? null
								: expected.cacheRead / promptTokens;
							assert.equal(result.cacheHitRate, cacheHitRate, `${description}: cacheHitRate`);
							if (lagging && !cIndependent) {
								assert.match(result.warnings?.join("\n") ?? "", /transcript coverage lags persisted usage/, description);
							}
							permutations += 1;
						}
					}
				}
			}
		}
	}
	assert.equal(permutations, 1_152);
});

test("missing advisor usage is incomplete in parent, transcript, and shared-range readers", async (t) => {
	const agentDir = await mkdtemp(path.join(tmpdir(), "uce15-missing-advisor-usage-"));
	t.after(() => rm(agentDir, { recursive: true, force: true }));
	const sessionFile = path.join(agentDir, "shared.jsonl");
	const sessionId = "fixed-missing-advisor-usage";
	const runsDir = path.join(agentDir, "subagents", sessionId);
	await mkdir(runsDir, { recursive: true });
	const runsPath = path.join(runsDir, "runs.json");
	const known = [assistant(providerUsage(3)), assistant(providerUsage(5))];
	const missingAdvisor = { type: "usage", kind: "advisor" };

	for (const position of [0, 1, 2]) {
		const entries = [...known];
		entries.splice(position, 0, missingAdvisor);
		const description = `missing advisor at entry ${position}`;
		const parent = summarizeMainSessionUsage(entries);
		assert.equal(parent.input, 8, description);
		assert.equal(parent.cost, 0.08, description);
		assert.equal(parent.turns, 2, description);
		assert.equal(parent.incomplete, true, description);

		await writeFile(sessionFile, `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`, "utf8");
		const transcript = await readSessionUsage(sessionFile);
		assert.ok(transcript, description);
		assert.equal(transcript.input, 8, description);
		assert.equal(transcript.cost, 0.08, description);
		assert.equal(transcript.turns, 2, description);
		assert.equal(transcript.incomplete, true, description);
		assert.match(transcript.warnings?.join("\n") ?? "", /usage.*(?:missing|corrupt)|(?:missing|corrupt).*usage/i, description);

		// A live ranged snapshot forces the shared-range reader rather than the
		// whole-transcript compatibility path above.
		await writeFile(runsPath, JSON.stringify([{
			id: "live",
			status: "running",
			sessionFile,
			usageFromLine: 0,
			usage: { ...persistedUsage(8, 0, 3), turns: 2 },
		}]), "utf8");
		const ranged = await readSubagentSessionCost(agentDir, sessionId);
		assert.equal(ranged.input, 8, description);
		assert.equal(ranged.cost, 0.08, description);
		assert.equal(ranged.turns, 2, description);
		assert.equal(ranged.incomplete, true, description);
		assert.match(ranged.warnings?.join("\n") ?? "", /usage.*(?:missing|corrupt)|(?:missing|corrupt).*usage/i, description);
	}
});

test("the footer accounts for incomplete custom advisor calls rejected by appendUsage", () => {
	const incompleteAdvisor = {
		input: 5,
		output: 2,
		cacheRead: 1,
		cacheWrite: 0,
		totalTokens: 8,
		cost: null,
		incomplete: true,
		warnings: ["provider usage: missing usage.cost; accounting incomplete"],
	};
	const summary = summarizeMainSessionUsage([
		assistant(providerUsage(10)),
		advisorCustom(incompleteAdvisor),
	]);

	assert.equal(summary.input, 15, "main 10 + authoritative advisor 5");
	assert.equal(summary.output, 4);
	assert.equal(summary.cost, null);
	assert.equal(summary.incomplete, true);
	const footer = renderSessionCostFooterLines({
		cwd: "/tmp/fixed",
		usage: summary,
		subagentCost: 0,
		runCount: 0,
		model: { id: "fixed-model" },
	} as never, 500)[1] ?? "";
	assert.match(footer, /↑15/);
	assert.match(footer, /cost unknown/);
	assert.match(footer, /incomplete \([1-9]\d* warnings?/);
});

test("complete custom advisor records are deduplicated only when Pi usage represents them", () => {
	const customUsage = {
		input: 5,
		output: 2,
		cacheRead: 1,
		cacheWrite: 0,
		totalTokens: 8,
		cost: 0.05,
		incomplete: false,
		warnings: [],
	};
	const custom = advisorCustom(customUsage);
	const customOnly = summarizeMainSessionUsage([custom]);
	assert.equal(customOnly.input, 5, "a complete record remains visible if appendUsage was unavailable");
	assert.equal(customOnly.cost, 0.05);
	assert.equal(customOnly.incomplete, false);

	const represented = summarizeMainSessionUsage([
		assistant(providerUsage(10)),
		{
			type: "usage",
			kind: "advisor",
			provider: "fixed-provider",
			model: "fixed-model",
			usage: providerUsage(5, 0.05),
		},
		custom,
	]);
	assert.equal(represented.input, 15, "main 10 + advisor 5 exactly once");
	assert.equal(represented.cost, 0.15000000000000002);
	assert.equal(represented.incomplete, false);
});
