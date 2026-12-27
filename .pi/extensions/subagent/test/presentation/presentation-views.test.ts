// Presentation views and status classification (SUB-05 / R4).
//
// Pins that run/list/card/widget projections are read-only, that stale activity
// and stalls cannot settle a run or wake the parent, and that TUI-only
// rendering never runs in RPC mode.

import assert from "node:assert/strict";
import { test } from "node:test";

import { renderLifecycleCallLines, renderLifecycleResultLines } from "../../cards.ts";
import { advanceStatusState, createStatusState, observeStatus, withRunStatus } from "../../status.ts";
import { renderStatusRows } from "../../widget.ts";
import {
	formatDuration,
	listRow,
	planListRow,
	planSummary,
	runSummary,
} from "../../presentation/run-view.ts";
import type { RunRecord } from "../../domain/run.ts";
import type { PlanRecord } from "../../plan.ts";
import { waitFor } from "../helpers.ts";
import { withHarness } from "../support/lifecycle-harness.ts";

const NOW = 1_700_000_100_000;

function makeRun(overrides: Partial<RunRecord> = {}): RunRecord {
	return {
		id: "11111111-2222-4333-8444-555555555555",
		task: "Inspect the failing case",
		cwd: "/workspace",
		provider: "example",
		model: "fast",
		thinking: "medium",
		tmuxSession: "pi-agent-11111111-2222-4333-8444-555555555555",
		tmuxTarget: "pi-agent-11111111-2222-4333-8444-555555555555:0.0",
		attachCommand: "pi --attach-subagent '11111111-2222-4333-8444-555555555555'",
		runDir: "/tmp/run",
		resultPath: "/tmp/run/result.json",
		trusted: false,
		status: "running",
		createdAt: NOW - 60_000,
		startedAt: NOW - 50_000,
		...overrides,
	};
}

function makePlan(overrides: Partial<PlanRecord> = {}): PlanRecord {
	return {
		id: "22222222-3333-4444-8555-666666666666",
		status: "running",
		policy: "stop",
		createdAt: NOW - 60_000,
		steps: [
			{
				id: "step-1",
				task: "first",
				cwd: "/workspace",
				provider: "example",
				model: "fast",
				thinking: "medium",
				handoff: "standalone",
				trusted: false,
				status: "running",
				dependsOn: [],
				runIds: ["11111111-2222-4333-8444-555555555555"],
				attempts: 1,
				retries: 0,
			},
		],
		...overrides,
	};
}

test("read-only run and plan views render without mutating snapshots", () => {
	const run = makeRun({
		status: "completed",
		finishedAt: NOW - 10_000,
		output: "done",
		usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: 0.01, turns: 1 },
	});
	const plan = makePlan();
	const runs = new Map([[run.id, run]]);
	const beforeRun = JSON.stringify(run);
	const beforePlan = JSON.stringify(plan);

	const summary = runSummary(run, { pane: true, output: true });
	assert.ok(summary.includes("done"));
	assert.ok(summary.includes("model: example/fast (medium)"));

	const row = listRow(run);
	assert.equal(row.id, run.id);
	assert.equal(row.status, "completed");
	assert.equal(formatDuration(NOW - 5_000, NOW), "5s");

	const planRow = planListRow(plan, runs);
	assert.equal(planRow.id, plan.id);
	assert.equal(planRow.label, "plan");
	const fullPlan = planSummary(plan, runs);
	assert.match(fullPlan, /plan 22222222-3333-4444-8555-666666666666 {2}running/);

	assert.equal(JSON.stringify(run), beforeRun, "run views must not mutate the run record");
	assert.equal(JSON.stringify(plan), beforePlan, "plan views must not sync or mutate plan usage");
});

test("cards, tables and widget rows render queued, active, stalled, interrupted and completed runs", () => {
	for (const status of ["queued", "running", "interrupted", "completed"] as const) {
		const run = makeRun({ status, ...(status === "completed" ? { finishedAt: NOW - 5_000 } : {}) });
		const lines = renderLifecycleResultLines({ content: [], details: { runs: [run], timedOut: false } }, { now: NOW }, undefined);
		assert.ok(lines.some((line) => line.includes("agent#1111")), `${status} card renders the run label`);
		assert.ok(lines.some((line) => line.includes("Inspect the failing case")), `${status} card renders the task summary`);
		const summary = runSummary(run);
		assert.ok(summary.includes(status), `${status} summary includes status`);
	}

	const callLines = renderLifecycleCallLines("subagent_status", { id: "abcdef12" }, undefined);
	assert.ok(callLines[0]?.includes("subagent_status"));

	const widgetLines = renderStatusRows([
		{
			runId: "11111111-2222-4333-8444-555555555555",
			id: "11111111",
			role: "coder",
			task: "working",
			kind: "stalled",
			elapsedText: "2m",
			detail: "stalled 3m 0s (no activity)",
		},
	]);
	assert.ok(widgetLines.join("\n").includes("stalled 3m 0s (no activity)"));
});

test("stale activity after newer activity changes no classification and cannot override interruption", () => {
	let state = createStatusState({
		runStatus: "running",
		startTimeMs: 1_000,
		stallAfterMs: 10_000,
		toolStallAfterMs: 20_000,
	});
	state = observeStatus(
		state,
		{ snapshot: "present", sequence: 2, updatedAt: 2_000, phase: "active", activeScope: "provider" },
		2_500,
	);
	let current = advanceStatusState(state, 2_500);
	state = current.nextState;
	assert.equal(current.snapshot.kind, "active");

	const staleState = observeStatus(
		state,
		{ snapshot: "present", sequence: 1, updatedAt: 1_000, phase: "waiting" },
		2_600,
	);
	assert.equal(staleState, state, "an older sequence is rejected");
	current = advanceStatusState(staleState, 2_600);
	assert.equal(current.snapshot.kind, "active", "an older sequence cannot roll the display back");

	const interrupted = withRunStatus(state, "interrupted");
	current = advanceStatusState(interrupted, 1_000_000);
	assert.equal(current.snapshot.kind, "interrupted", "interrupted is authoritative over snapshots");
});

test("a stall neither settles a run nor wakes the parent", async () => {
	await withHarness({ stallSeconds: "1" }, async (h) => {
		const run = (await h.call("subagent", { task: "long silent work" })).details as unknown as RunRecord;
		await h.waitForChild(run.id);
		await new Promise((resolve) => setTimeout(resolve, 1_300));
		await waitFor(async () => (await h.readRuns())[0]?.status === "running");
		assert.equal(
			h.events.filter((event) => event.channel.endsWith("runSettled")).length,
			0,
			"a stall publishes no settlement",
		);
		assert.equal(h.messages.length, 0, "a stall does not wake the parent");
	});
});

test("TUI-only rendering does not run in RPC mode", async () => {
	await withHarness({ mode: "rpc", hasUI: true }, async (h) => {
		const run = (await h.call("subagent", { task: "rpc rendering" })).details as unknown as RunRecord;
		await h.waitForChild(run.id);
		assert.equal(h.widgetCalls.length, 0, "RPC mode installs no widget");
		assert.equal(h.renderWidget(), undefined, "RPC mode never renders a widget component");
	});
});
