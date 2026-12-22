import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { test } from "node:test";

import { visibleWidth } from "@earendil-works/pi-tui";

import {
	createTranscriptCostCache,
	formatCurrency,
	formatCwdForFooter,
	formatSessionCostStatus,
	formatTokens,
	readSubagentSessionCost,
	renderSessionCostFooterLines,
	sumMainSessionCost,
	summarizeMainSessionUsage,
} from "../../session-cost/cost.ts";

test("sumMainSessionCost sums all four Pi footer entry categories and ignores invalid values", () => {
	const entries = [
		{ type: "session", version: 3, id: "s1" },
		{ type: "message", message: { role: "user", content: "hi" } },
		{ type: "message", message: { role: "assistant", usage: { cost: { total: 0.12 } } } },
		{ type: "message", message: { role: "toolResult", usage: { cost: { total: 0.03 } } } },
		{ type: "message", message: { role: "toolResult" } },
		{ type: "branch_summary", usage: { cost: { total: 0.05 } } },
		{ type: "compaction", usage: { cost: { total: 0.04 } } },
		{ type: "compaction" },
		{ type: "usage", usage: { cost: { total: 0.06 } } },
		// Malformed / non-finite / negative values must be ignored cleanly
		{ type: "message", message: { role: "assistant", usage: { cost: { total: Number.NaN } } } },
		{ type: "message", message: { role: "assistant", usage: { cost: { total: Number.POSITIVE_INFINITY } } } },
		{ type: "message", message: { role: "assistant", usage: { cost: { total: -1 } } } },
		{ type: "usage", usage: { cost: { total: "0.99" } } },
		{ type: "usage" },
		null,
		undefined,
	];

	const total = sumMainSessionCost(entries);
	assert.ok(Math.abs(total - 0.3) < 1e-12, `expected 0.3, got ${total}`);
});

test("sumMainSessionCost handles empty or non-array inputs", () => {
	assert.equal(sumMainSessionCost([]), 0);
	assert.equal(sumMainSessionCost(undefined as unknown as unknown[]), 0);
	assert.equal(sumMainSessionCost(null as unknown as unknown[]), 0);
});

test("formatCurrency follows deterministic sub-dollar and >= $1.00 rules including boundary rounding", () => {
	assert.equal(formatCurrency(0), "$0.000");
	assert.equal(formatCurrency(-0), "$0.000");
	assert.equal(formatCurrency(-1.5), "$0.000");
	assert.equal(formatCurrency(Number.NaN), "$0.000");
	assert.equal(formatCurrency(Number.POSITIVE_INFINITY), "$0.000");
	assert.equal(formatCurrency(0.1), "$0.100");
	assert.equal(formatCurrency(0.81), "$0.810");
	assert.equal(formatCurrency(0.9994), "$0.999");
	assert.equal(formatCurrency(0.9995), "$1.00");
	assert.equal(formatCurrency(0.9999), "$1.00");
	assert.equal(formatCurrency(1), "$1.00");
	assert.equal(formatCurrency(3.7438), "$3.74");
	assert.equal(formatCurrency(4.551), "$4.55");
});

test("formatSessionCostStatus formats zero, singular, and plural runs on a single sanitized line", () => {
	assert.equal(formatSessionCostStatus({ mainCost: 0.1, subagentCost: 0, runCount: 0 }), "Total $0.100");
	assert.equal(
		formatSessionCostStatus({ mainCost: 0.81, subagentCost: 3.74, runCount: 1 }),
		"Total $4.55 (main $0.810 + sub $3.74 · 1 run)",
	);
	assert.equal(
		formatSessionCostStatus({ mainCost: 0.81, subagentCost: 3.74, runCount: 9 }),
		"Total $4.55 (main $0.810 + sub $3.74 · 9 runs)",
	);
	const formatted = formatSessionCostStatus({ mainCost: -1, subagentCost: Number.NaN, runCount: 0 });
	assert.equal(formatted, "Total $0.000");
	assert.equal(/[\r\n\t]/.test(formatted), false);
});

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
	const dir = await mkdtemp(path.join(tmpdir(), "session-cost-test-"));
	try {
		await fn(dir);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

async function writeRuns(agentDir: string, sessionId: string, payload: unknown): Promise<string> {
	const sessionDir = path.join(agentDir, "tmux-subagents", sessionId);
	await mkdir(sessionDir, { recursive: true });
	const runsPath = path.join(sessionDir, "runs.json");
	await writeFile(runsPath, typeof payload === "string" ? payload : JSON.stringify(payload), "utf8");
	return sessionDir;
}

test("readSubagentSessionCost returns zeros for missing, empty, or corrupt runs.json", async () => {
	await withTempDir(async (agentDir) => {
		assert.partialDeepStrictEqual(await readSubagentSessionCost(agentDir, "missing-session"), {
			cost: 0,
			runCount: 0,
			hasLiveRuns: false,
		});

		await writeRuns(agentDir, "empty-session", "");
		assert.partialDeepStrictEqual(await readSubagentSessionCost(agentDir, "empty-session"), {
			cost: 0,
			runCount: 0,
			hasLiveRuns: false,
		});

		await writeRuns(agentDir, "corrupt-session", "{not valid json");
		assert.partialDeepStrictEqual(await readSubagentSessionCost(agentDir, "corrupt-session"), {
			cost: 0,
			runCount: 0,
			hasLiveRuns: false,
		});
	});
});

test("readSubagentSessionCost supports array, { runs: [...] }, and { runs: { id: run } } shapes", async () => {
	await withTempDir(async (agentDir) => {
		const runs = [
			{ id: "r1", status: "completed", sessionFile: "/nonexistent/r1.jsonl", usage: { cost: 0.25 } },
			{ id: "r2", status: "failed", sessionFile: "/nonexistent/r2.jsonl", usage: { cost: 0.75 } },
		];

		await writeRuns(agentDir, "arr", runs);
		assert.partialDeepStrictEqual(await readSubagentSessionCost(agentDir, "arr"), {
			cost: 1.0,
			runCount: 2,
			hasLiveRuns: false,
		});

		await writeRuns(agentDir, "obj-arr", { runs });
		assert.partialDeepStrictEqual(await readSubagentSessionCost(agentDir, "obj-arr"), {
			cost: 1.0,
			runCount: 2,
			hasLiveRuns: false,
		});

		await writeRuns(agentDir, "obj-map", { runs: { r1: runs[0], r2: runs[1] } });
		assert.partialDeepStrictEqual(await readSubagentSessionCost(agentDir, "obj-map"), {
			cost: 1.0,
			runCount: 2,
			hasLiveRuns: false,
		});
	});
});

test("readSubagentSessionCost reads live child JSONL from usageFromLine and tolerates truncated lines", async () => {
	await withTempDir(async (agentDir) => {
		const sessionId = "live-session";
		const sessionDir = path.join(agentDir, "tmux-subagents", sessionId);
		await mkdir(sessionDir, { recursive: true });
		const childFile = path.join(sessionDir, "child.jsonl");

		// Lines 0..1 are inherited parent context (should be skipped when usageFromLine = 2)
		const lines = [
			JSON.stringify({ type: "session", id: "child" }),
			JSON.stringify({ type: "message", message: { role: "assistant", usage: { cost: { total: 5.0 } } } }),
			JSON.stringify({ type: "message", message: { role: "assistant", usage: { cost: { total: 0.15 } } } }),
			JSON.stringify({ type: "message", message: { role: "toolResult", usage: { cost: { total: 0.05 } } } }),
			'{"type":"message","truncated":', // partial write
		];
		await writeFile(childFile, lines.join("\n"), "utf8");

		await writeRuns(agentDir, sessionId, [
			{ id: "r-live", status: "running", sessionFile: childFile, usageFromLine: 2, usage: null },
			{ id: "r-queued", status: "queued", usage: null },
		]);

		const res = await readSubagentSessionCost(agentDir, sessionId);
		assert.equal(res.runCount, 2);
		assert.equal(res.hasLiveRuns, true);
		assert.ok(Math.abs(res.cost - 0.2) < 1e-12, `expected 0.2, got ${res.cost}`);
	});
});

test("readSubagentSessionCost deduplicates resumed runs sharing a sessionFile without double counting", async () => {
	await withTempDir(async (agentDir) => {
		const sessionId = "resume-session";
		const sessionDir = path.join(agentDir, "tmux-subagents", sessionId);
		await mkdir(sessionDir, { recursive: true });
		const sharedFile = path.join(sessionDir, "shared.jsonl");

		// Line 0: header
		// Line 1: inherited parent entry (if forked at usageFromLine = 2, skipped; here run A starts at 0)
		// Line 1..2: Run A entries -> 0.40 + 0.10 = 0.50
		// Line 3..4: Run B entries (resumed with usageFromLine = 3) -> 0.25 + 0.05 = 0.30
		const lines = [
			JSON.stringify({ type: "session", id: "r1" }),
			JSON.stringify({ type: "message", message: { role: "assistant", usage: { cost: { total: 0.4 } } } }),
			JSON.stringify({ type: "message", message: { role: "toolResult", usage: { cost: { total: 0.1 } } } }),
			JSON.stringify({ type: "message", message: { role: "assistant", usage: { cost: { total: 0.25 } } } }),
			JSON.stringify({ type: "message", message: { role: "assistant", usage: { cost: { total: 0.05 } } } }),
		];
		await writeFile(sharedFile, lines.join("\n"), "utf8");

		// Scenario 1: Run A settled (0.50), Run B still running (usage: null) on shared file
		await writeRuns(agentDir, sessionId, [
			{ id: "r1", status: "failed", sessionFile: sharedFile, usage: { cost: 0.5 } },
			{ id: "r2", status: "running", resumeOf: "r1", sessionFile: sharedFile, usageFromLine: 3, usage: null },
		]);
		const liveRes = await readSubagentSessionCost(agentDir, sessionId);
		assert.equal(liveRes.runCount, 2);
		assert.equal(liveRes.hasLiveRuns, true);
		assert.ok(Math.abs(liveRes.cost - 0.8) < 1e-12, `expected 0.8, got ${liveRes.cost}`);

		// Scenario 2: Both settled, overlapping usageFromLine=0 on both records
		await writeRuns(agentDir, sessionId, [
			{ id: "r1", status: "failed", sessionFile: sharedFile, usageFromLine: 0, usage: { cost: 0.5 } },
			{ id: "r2", status: "completed", resumeOf: "r1", sessionFile: sharedFile, usageFromLine: 0, usage: { cost: 0.8 } },
		]);
		const overlapRes = await readSubagentSessionCost(agentDir, sessionId);
		assert.equal(overlapRes.runCount, 2);
		assert.equal(overlapRes.hasLiveRuns, false);
		assert.ok(Math.abs(overlapRes.cost - 0.8) < 1e-12, `expected 0.8, got ${overlapRes.cost}`);

		// Scenario 3: Duplicate run id in runs.json only counts once
		await writeRuns(agentDir, sessionId, [
			{ id: "r1", status: "completed", sessionFile: sharedFile, usage: { cost: 0.8 } },
			{ id: "r1", status: "completed", sessionFile: sharedFile, usage: { cost: 0.8 } },
		]);
		const dupIdRes = await readSubagentSessionCost(agentDir, sessionId);
		assert.equal(dupIdRes.runCount, 1);
		assert.ok(Math.abs(dupIdRes.cost - 0.8) < 1e-12, `expected 0.8, got ${dupIdRes.cost}`);
	});
});

test("readSubagentSessionCost caches child JSONL reads by (filePath, fromLine, mtimeMs, size)", async () => {
	await withTempDir(async (agentDir) => {
		const sessionId = "cache-session";
		const sessionDir = path.join(agentDir, "tmux-subagents", sessionId);
		await mkdir(sessionDir, { recursive: true });
		const childFile = path.join(sessionDir, "child.jsonl");

		const line1 = JSON.stringify({ type: "message", message: { role: "assistant", usage: { cost: { total: 0.25 } } } });
		await writeFile(childFile, `${line1}\n`, "utf8");
		// Pin mtime to whole seconds so subsequent utimes() preserves exact mtimeMs.
		const fixedTime = new Date(Math.floor(Date.now() / 1000) * 1000);
		await utimes(childFile, fixedTime, fixedTime);
		await writeRuns(agentDir, sessionId, [{ id: "r1", status: "running", sessionFile: childFile, usageFromLine: 0, usage: null }]);

		const cache = createTranscriptCostCache(2);
		const first = await readSubagentSessionCost(agentDir, sessionId, cache);
		assert.ok(Math.abs(first.cost - 0.25) < 1e-12);
		assert.equal(cache.size, 1);

		// Overwrite with identical byte length & restore exact mtime -> cache hit returns 0.25 without re-reading
		const lineAlt = JSON.stringify({ type: "message", message: { role: "assistant", usage: { cost: { total: 0.99 } } } });
		assert.equal(lineAlt.length, line1.length);
		await writeFile(childFile, `${lineAlt}\n`, "utf8");
		await utimes(childFile, fixedTime, fixedTime);

		const second = await readSubagentSessionCost(agentDir, sessionId, cache);
		assert.ok(Math.abs(second.cost - 0.25) < 1e-12, "expected cached cost when mtimeMs and size match");

		// Different fromLine on same file creates a distinct cache entry (and misses previous entry)
		await writeRuns(agentDir, sessionId, [{ id: "r1", status: "running", sessionFile: childFile, usageFromLine: 1, usage: null }]);
		const diffOffset = await readSubagentSessionCost(agentDir, sessionId, cache);
		assert.equal(diffOffset.cost, null, "a baseline past the available usage is unknown, not zero");
		assert.equal(diffOffset.incomplete, true);
		assert.equal(cache.size, 2);

		// Append new line -> size/mtime changes -> cache misses and parses updated file (also exercises maxEntries=2 eviction)
		await writeRuns(agentDir, sessionId, [{ id: "r1", status: "running", sessionFile: childFile, usageFromLine: 0, usage: null }]);
		const line2 = JSON.stringify({ type: "message", message: { role: "assistant", usage: { cost: { total: 0.1 } } } });
		await writeFile(childFile, `${lineAlt}\n${line2}\n`, "utf8");

		const third = await readSubagentSessionCost(agentDir, sessionId, cache);
		assert.ok(Math.abs(third.cost - 1.09) < 1e-12, `expected 1.09 after file growth, got ${third.cost}`);
		assert.equal(cache.size, 2, "bounded cache must not exceed maxEntries");
	});
});

test("readSubagentSessionCost uses settled run.usage.cost directly with zero transcript I/O for single run", async () => {
	await withTempDir(async (agentDir) => {
		const sessionId = "settled-direct";
		const sessionDir = path.join(agentDir, "tmux-subagents", sessionId);
		await mkdir(sessionDir, { recursive: true });
		const childFile = path.join(sessionDir, "child.jsonl");
		// Put a different cost on disk to prove the settled run did not read the file
		await writeFile(
			childFile,
			`${JSON.stringify({ type: "message", message: { role: "assistant", usage: { cost: { total: 9.99 } } } })}\n`,
			"utf8",
		);
		await writeRuns(agentDir, sessionId, [{ id: "r1", status: "completed", sessionFile: childFile, usage: { cost: 0.42 } }]);

		const cache = createTranscriptCostCache();
		const res = await readSubagentSessionCost(agentDir, sessionId, cache);
		assert.equal(res.cost, 0.42);
		assert.equal(res.runCount, 1);
		assert.equal(res.hasLiveRuns, false);
		assert.equal(cache.size, 0, "must not read or cache transcript for settled single run");
	});
});

test("readSubagentSessionCost falls back to transcript when settled run has usage: null, and handles missing shared transcript", async () => {
	await withTempDir(async (agentDir) => {
		const sessionId = "fallback-session";
		const sessionDir = path.join(agentDir, "tmux-subagents", sessionId);
		await mkdir(sessionDir, { recursive: true });
		const childFile = path.join(sessionDir, "child.jsonl");
		await writeFile(
			childFile,
			`${JSON.stringify({ type: "message", message: { role: "assistant", usage: { cost: { total: 0.18 } } } })}\n`,
			"utf8",
		);

		await writeRuns(agentDir, sessionId, [{ id: "r1", status: "interrupted", sessionFile: childFile, usage: null }]);
		const fromTranscript = await readSubagentSessionCost(agentDir, sessionId);
		assert.ok(Math.abs(fromTranscript.cost - 0.18) < 1e-12);
		assert.equal(fromTranscript.hasLiveRuns, false);

		// Missing shared transcript with distinct vs overlapping usageFromLine
		const missingShared = path.join(sessionDir, "missing.jsonl");
		await writeRuns(agentDir, sessionId, [
			{ id: "r1", status: "failed", sessionFile: missingShared, usageFromLine: 0, usage: { cost: 0.5 } },
			{ id: "r2", status: "failed", sessionFile: missingShared, usageFromLine: 0, usage: { cost: 0.7 } },
			{ id: "r3", status: "completed", sessionFile: missingShared, usageFromLine: 40, usage: { cost: 0.3 } },
		]);
		const missingRes = await readSubagentSessionCost(agentDir, sessionId);
		assert.equal(missingRes.runCount, 3);
		assert.ok(Math.abs(missingRes.cost - 1.0) < 1e-12, `expected max(0.5,0.7)+0.3 = 1.0, got ${missingRes.cost}`);
	});
});

test("readSubagentSessionCost discovers live standalone sessionFile via run.runDir/session/<ts>_<id>.jsonl", async () => {
	await withTempDir(async (agentDir) => {
		const sessionId = "standalone-rundir";
		const customRunDir = path.join(agentDir, "custom-runs", "r-live-1");
		const sessionDir = path.join(customRunDir, "session");
		await mkdir(sessionDir, { recursive: true });
		const transcriptPath = path.join(sessionDir, "2026-01-01T00-00-00-000Z_r-live-1.jsonl");
		await writeFile(
			transcriptPath,
			[
				JSON.stringify({ type: "session", id: "r-live-1" }),
				JSON.stringify({ type: "message", message: { role: "assistant", usage: { cost: { total: 5.0 } } } }),
				JSON.stringify({ type: "message", message: { role: "assistant", usage: { cost: { total: 0.35 } } } }),
				JSON.stringify({ type: "message", message: { role: "toolResult", usage: { cost: { total: 0.15 } } } }),
			].join("\n") + "\n",
			"utf8",
		);
		// Extra unrelated jsonl file in same dir verifies *_<id>.jsonl takes precedence over sole-file fallback
		await writeFile(path.join(sessionDir, "other.jsonl"), "{}\n", "utf8");

		await writeRuns(agentDir, sessionId, [
			{
				id: "r-live-1",
				status: "running",
				mode: "standalone",
				runDir: customRunDir,
				sessionFile: null,
				usageFromLine: 2,
				usage: null,
			},
		]);

		const cache = createTranscriptCostCache();
		const res = await readSubagentSessionCost(agentDir, sessionId, cache);
		assert.equal(res.runCount, 1);
		assert.equal(res.hasLiveRuns, true);
		assert.ok(Math.abs(res.cost - 0.5) < 1e-12, `expected 0.5, got ${res.cost}`);
		assert.equal(cache.size, 1, "discovered transcript should use stat-cached reader");
	});
});

test("readSubagentSessionCost discovers live standalone sessionFile via agentDir fallback when runDir is absent", async () => {
	await withTempDir(async (agentDir) => {
		const sessionId = "standalone-fallback";
		const sessionDir = path.join(agentDir, "tmux-subagents", sessionId, "r-live-2", "session");
		await mkdir(sessionDir, { recursive: true });
		const transcriptPath = path.join(sessionDir, "2026-01-01T00-00-00-000Z_r-live-2.jsonl");
		await writeFile(
			transcriptPath,
			`${JSON.stringify({ type: "message", message: { role: "assistant", usage: { cost: { total: 0.42 } } } })}\n`,
			"utf8",
		);

		// Omitted mode (undefined) and omitted runDir must still resolve via fallback path
		await writeRuns(agentDir, sessionId, [
			{ id: "r-live-2", status: "queued", sessionFile: null, usage: null },
		]);

		const res = await readSubagentSessionCost(agentDir, sessionId);
		assert.equal(res.runCount, 1);
		assert.equal(res.hasLiveRuns, true);
		assert.ok(Math.abs(res.cost - 0.42) < 1e-12, `expected 0.42, got ${res.cost}`);
	});
});

test("readSubagentSessionCost marks missing live standalone telemetry unknown instead of zero", async () => {
	await withTempDir(async (agentDir) => {
		const sessionId = "standalone-missing-dir";
		await writeRuns(agentDir, sessionId, [
			{
				id: "r-missing-dir",
				status: "running",
				mode: "standalone",
				runDir: path.join(agentDir, "tmux-subagents", sessionId, "r-missing-dir"),
				sessionFile: null,
				usage: null,
			},
			{
				id: "r-missing-fallback",
				status: "queued",
				sessionFile: null,
				usage: null,
			},
		]);

		const res = await readSubagentSessionCost(agentDir, sessionId);
		assert.equal(res.runCount, 2);
		assert.equal(res.hasLiveRuns, true);
		assert.equal(res.cost, null);
		assert.equal(res.incomplete, true);
		assert.ok(res.warnings?.length);
	});
});

test("readSubagentSessionCost supports sole .jsonl fallback, skips discovery for non-standalone runs, and deduplicates discovered + resumed runs", async () => {
	await withTempDir(async (agentDir) => {
		const sessionId = "standalone-edge";
		const run1Dir = path.join(agentDir, "tmux-subagents", sessionId, "r1");
		const run1SessionDir = path.join(run1Dir, "session");
		await mkdir(run1SessionDir, { recursive: true });
		const soleFile = path.join(run1SessionDir, "custom-name.jsonl");
		await writeFile(
			soleFile,
			[
				JSON.stringify({ type: "message", message: { role: "assistant", usage: { cost: { total: 0.3 } } } }),
				JSON.stringify({ type: "message", message: { role: "assistant", usage: { cost: { total: 0.2 } } } }),
			].join("\n") + "\n",
			"utf8",
		);

		// Non-standalone run has its own session dir with a file, which must NOT be discovered
		const lineageDir = path.join(agentDir, "tmux-subagents", sessionId, "r-lineage");
		await mkdir(path.join(lineageDir, "session"), { recursive: true });
		await writeFile(
			path.join(lineageDir, "session", "2026-01-01T00-00-00-000Z_r-lineage.jsonl"),
			`${JSON.stringify({ type: "message", message: { role: "assistant", usage: { cost: { total: 9.99 } } } })}\n`,
			"utf8",
		);

		await writeRuns(agentDir, sessionId, [
			// Discovered via sole .jsonl fallback
			{ id: "r1", status: "interrupted", mode: "standalone", runDir: run1Dir, sessionFile: null, usageFromLine: 0, usage: null },
			// Resumed run explicitly referencing soleFile (grouped together -> no double count)
			{ id: "r2", status: "running", mode: "resume", resumeOf: "r1", sessionFile: soleFile, usageFromLine: 1, usage: null },
			// Non-standalone run with sessionFile: null must NOT discover standalone dir
			{ id: "r-lineage", status: "running", mode: "lineage", runDir: lineageDir, sessionFile: null, usage: null },
		]);

		const res = await readSubagentSessionCost(agentDir, sessionId);
		assert.equal(res.runCount, 3);
		assert.equal(res.hasLiveRuns, true);
		assert.equal(res.cost, null, "the running lineage run has no readable telemetry");
		assert.equal(res.incomplete, true);

		// Without that incomplete lineage record, the discovered + resumed ranges
		// still reconcile to exactly one copy of the shared $0.50 baseline.
		await writeRuns(agentDir, sessionId, [
			{ id: "r1", status: "interrupted", mode: "standalone", runDir: run1Dir, sessionFile: null, usageFromLine: 0, usage: null },
			{ id: "r2", status: "running", mode: "resume", resumeOf: "r1", sessionFile: soleFile, usageFromLine: 1, usage: null },
		]);
		const deduped = await readSubagentSessionCost(agentDir, sessionId);
		assert.ok(Math.abs(deduped.cost - 0.5) < 1e-12, `expected deduplicated 0.5, got ${deduped.cost}`);
	});
});

test("summarizeMainSessionUsage aggregates tokens, cost, and latest assistant cache hit rate", () => {
	const entries = [
		{
			type: "message",
			message: {
				role: "assistant",
				usage: { input: 100, output: 20, cacheRead: 100, cacheWrite: 0, cost: { total: 0.05 } },
			},
		},
		{
			type: "message",
			message: {
				role: "toolResult",
				usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, cost: { total: 0.01 } },
			},
		},
		{
			type: "branch_summary",
			usage: { input: 20, output: 10, cacheRead: 5, cacheWrite: 0, cost: { total: 0.02 } },
		},
		{
			type: "compaction",
			usage: { input: 30, output: 15, cacheRead: 0, cacheWrite: 5, cost: { total: 0.03 } },
		},
		{
			type: "usage",
			usage: { input: 40, output: 25, cacheRead: 10, cacheWrite: 0, cost: { total: 0.04 } },
		},
		// Latest assistant message sets latestCacheHitRate = 900 / (50 + 900 + 50) * 100 = 90%
		{
			type: "message",
			message: {
				role: "assistant",
				usage: { input: 50, output: 30, cacheRead: 900, cacheWrite: 50, cost: { total: 0.15 } },
			},
		},
	];

	const summary = summarizeMainSessionUsage(entries);
	assert.equal(summary.input, 250);
	assert.equal(summary.output, 105);
	assert.equal(summary.cacheRead, 1015);
	assert.equal(summary.cacheWrite, 55);
	assert.ok(Math.abs(summary.cost - 0.3) < 1e-12);
	assert.ok(summary.latestCacheHitRate !== undefined && Math.abs(summary.latestCacheHitRate - 90) < 1e-12);

	// Latest assistant with 0 prompt tokens resets latestCacheHitRate to undefined
	const zeroPrompt = summarizeMainSessionUsage([
		...entries,
		{ type: "message", message: { role: "assistant", usage: { input: 0, output: 5, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } } } },
	]);
	assert.equal(zeroPrompt.latestCacheHitRate, undefined);
});

test("summarizeMainSessionUsage skips kind: subagent usage entries while keeping advisor and other usage entries", () => {
	const entries = [
		{
			type: "message",
			message: {
				role: "assistant",
				usage: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0, cost: { total: 0.1 } },
			},
		},
		{
			type: "usage",
			kind: "subagent",
			usage: { input: 500, output: 100, cacheRead: 50, cacheWrite: 10, cost: { total: 0.75 } },
		},
		{
			type: "usage",
			kind: "advisor",
			usage: { input: 40, output: 10, cacheRead: 0, cacheWrite: 0, cost: { total: 0.05 } },
		},
		{
			type: "usage",
			usage: { input: 20, output: 5, cacheRead: 0, cacheWrite: 0, cost: { total: 0.02 } },
		},
	];

	const summary = summarizeMainSessionUsage(entries);
	assert.equal(summary.input, 160);
	assert.equal(summary.output, 35);
	assert.equal(summary.cacheRead, 0);
	assert.equal(summary.cacheWrite, 0);
	assert.ok(Math.abs(summary.cost - 0.17) < 1e-12, `expected 0.17, got ${summary.cost}`);
});

test("formatTokens and formatCwdForFooter match Pi built-in footer formatting", () => {
	assert.equal(formatTokens(0), "0");
	assert.equal(formatTokens(999), "999");
	assert.equal(formatTokens(1000), "1.0k");
	assert.equal(formatTokens(9540), "9.5k");
	assert.equal(formatTokens(158400), "158k");
	assert.equal(formatTokens(1000000), "1.0M");
	assert.equal(formatTokens(12500000), "13M");
	assert.equal(formatTokens(-5), "0");
	assert.equal(formatTokens(Number.NaN), "0");

	assert.equal(formatCwdForFooter("/home/example", "/home/example"), "~");
	assert.equal(formatCwdForFooter("/home/example/proj/sub", "/home/example"), "~/proj/sub");
	assert.equal(formatCwdForFooter("/home/example2/proj", "/home/example"), "/home/example2/proj");
	assert.equal(formatCwdForFooter("/tmp/work", "/home/example"), "/tmp/work");
	assert.equal(formatCwdForFooter("/home/example/proj", ""), "/home/example/proj");
});

test("renderSessionCostFooterLines renders inline Σ$total on line 2 and preserves 2-to-3 line layout", () => {
	const lines = renderSessionCostFooterLines(
		{
			cwd: "/home/example/work",
			home: "/home/example",
			branch: "feat/inline-cost",
			sessionName: "my-session",
			usage: {
				input: 158_000,
				output: 23_000,
				cacheRead: 970_000,
				cacheWrite: 0,
				cost: 0.972,
				latestCacheHitRate: 96.1,
			},
			subagentCost: 3.578,
			runCount: 4,
			contextUsage: { tokens: 77_000, contextWindow: 1_000_000, percent: 7.7 },
			model: { provider: "example-anthropic", id: "claude-opus", reasoning: true, contextWindow: 1_000_000 },
			thinkingLevel: "high",
			availableProviderCount: 2,
		},
		120,
	);

	assert.equal(lines.length, 2, "must emit 2 lines when no extension statuses exist");
	assert.equal(lines[0], "~/work (feat/inline-cost) • my-session");
	assert.ok(lines[1]!.startsWith("↑158k ↓23k R970k CH96.1% $0.972 Σ$4.55 7.7%/1.0M"));
	assert.ok(lines[1]!.endsWith("(example-anthropic) claude-opus • high"));
	assert.equal(visibleWidth(lines[1]!), 120);

	// Line 3 appears only when extensionStatuses is non-empty, sorted alphabetically and sanitized
	const withStatuses = renderSessionCostFooterLines(
		{
			cwd: "/tmp/repo",
			home: "/home/example",
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, latestCacheHitRate: undefined },
			subagentCost: 0.33,
			runCount: 1,
			contextUsage: { tokens: null, contextWindow: 200_000, percent: null },
			model: { provider: "example", id: "deepseek", reasoning: true },
			thinkingLevel: "off",
			availableProviderCount: 1,
			extensionStatuses: new Map([
				["z-last", "last\nline"],
				["a-first", "first\tstatus"],
			]),
		},
		100,
	);

	assert.equal(withStatuses.length, 3);
	assert.equal(withStatuses[0], "/tmp/repo");
	assert.ok(withStatuses[1]!.startsWith("$0.000 Σ$0.330 ?/200k"));
	assert.ok(withStatuses[1]!.endsWith("deepseek • thinking off"));
	assert.equal(withStatuses[2], "first status last line");
});

test("renderSessionCostFooterLines applies warning/error context colors, dimming, provider fallback, and narrow truncation", () => {
	const ansiTheme = {
		fg: (color: string, text: string) => {
			const code = color === "dim" ? "2" : color === "error" ? "31" : color === "warning" ? "33" : "0";
			return `\x1b[${code}m${text}\x1b[0m`;
		},
	};

	const warnLines = renderSessionCostFooterLines(
		{
			cwd: "/home/example/very/long/project/path",
			home: "/home/example",
			usage: { input: 100, output: 50, cacheRead: 0, cacheWrite: 0, cost: 0, latestCacheHitRate: undefined },
			subagentCost: 0,
			runCount: 0,
			contextUsage: { tokens: 750_000, contextWindow: 1_000_000, percent: 75.0 },
			model: { provider: "example", id: "my-model", reasoning: false },
			theme: ansiTheme,
		},
		90,
	);
	assert.ok(warnLines[1]!.includes("\x1b[33m75.0%/1.0M\x1b[0m"));
	assert.ok(!warnLines[1]!.includes("$0.000") && !warnLines[1]!.includes("Σ$0.000"));
	assert.ok(warnLines[1]!.startsWith("\x1b[2m"));
	assert.ok(warnLines[1]!.includes("\x1b[2m") && warnLines[1]!.endsWith("my-model\x1b[0m"));
	assert.equal(visibleWidth(warnLines[1]!), 90);

	const errorLines = renderSessionCostFooterLines(
		{
			cwd: "/tmp",
			home: "/home/example",
			usage: { input: 500, output: 200, cacheRead: 0, cacheWrite: 0, cost: 1.25, latestCacheHitRate: undefined },
			subagentCost: 0,
			runCount: 0,
			contextUsage: { tokens: 950_000, contextWindow: 1_000_000, percent: 95.0 },
			model: { provider: "long-provider-name", id: "model-x", reasoning: false },
			availableProviderCount: 2,
			theme: ansiTheme,
		},
		52,
	);
	assert.ok(errorLines[1]!.includes("\x1b[31m95.0%/1.0M\x1b[0m"));
	// Provider prefix "(long-provider-name) " would exceed width 52, so falls back to "model-x"
	assert.ok(errorLines[1]!.includes("model-x"));
	assert.ok(!errorLines[1]!.includes("long-provider-name"));
	assert.equal(visibleWidth(errorLines[1]!), 52);

	// Very narrow width truncates cleanly without throwing or exceeding width
	const narrowLines = renderSessionCostFooterLines(
		{
			cwd: "/home/example/some/deeply/nested/workspace/directory",
			home: "/home/example",
			usage: { input: 158_000, output: 23_000, cacheRead: 970_000, cacheWrite: 5000, cost: 0.972, latestCacheHitRate: 96.1 },
			subagentCost: 3.578,
			runCount: 4,
			contextUsage: { tokens: 77_000, contextWindow: 1_000_000, percent: 7.7 },
			model: { provider: "example", id: "claude-opus", reasoning: true },
			thinkingLevel: "high",
			extensionStatuses: new Map([["a", "alpha beta gamma delta epsilon"]]),
		},
		24,
	);
	assert.equal(narrowLines.length, 3);
	for (const line of narrowLines) {
		assert.ok(visibleWidth(line) <= 24, `expected line width <= 24, got ${visibleWidth(line)}: ${line}`);
	}
});

test("readSubagentSessionCost treats canonical subagents/ as authoritative when it exists, without resurfacing deleted legacy runs", async () => {
	await withTempDir(async (agentDir) => {
		const sessionId = "dual-root-session";
		const canonicalDir = path.join(agentDir, "subagents", sessionId);
		const legacyDir = path.join(agentDir, "tmux-subagents", sessionId);
		await mkdir(canonicalDir, { recursive: true });
		await mkdir(legacyDir, { recursive: true });

		// Canonical has only r-new ($0.25) and r-shared ($0.50); r-deleted was cleaned from canonical
		// but remains in legacy tmux-subagents/runs.json alongside stale status: "running".
		await writeFile(
			path.join(canonicalDir, "runs.json"),
			JSON.stringify([
				{ id: "r-new", status: "completed", usage: { cost: 0.25 } },
				{ id: "r-shared", status: "completed", usage: { cost: 0.5 } },
			]),
			"utf8",
		);
		await writeFile(
			path.join(legacyDir, "runs.json"),
			JSON.stringify([
				{ id: "r-deleted", status: "running", usage: { cost: 0.1 } },
				{ id: "r-shared", status: "running", usage: { cost: 0.99 } },
			]),
			"utf8",
		);

		const result = await readSubagentSessionCost(agentDir, sessionId);
		assert.equal(result.runCount, 2);
		assert.ok(Math.abs(result.cost - 0.75) < 1e-12, `expected 0.75, got ${result.cost}`);
		assert.equal(result.hasLiveRuns, false);

		// Even when canonical runs.json is emptied to [] by subagent_clean, legacy runs must not resurface.
		await writeFile(path.join(canonicalDir, "runs.json"), "[]", "utf8");
		const afterClean = await readSubagentSessionCost(agentDir, sessionId);
		assert.partialDeepStrictEqual(afterClean, { cost: 0, runCount: 0, hasLiveRuns: false });
	});
});
