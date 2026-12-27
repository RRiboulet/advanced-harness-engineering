import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { test } from "node:test";

import {
	buildPlan,
	markStepLaunched,
	settlePlanStep,
	syncPlanUsage,
	type PlanRecord,
} from "../../plan.ts";
import { classifyWorkerFailure } from "../../recovery.ts";
import {
	readSessionUsage,
	reconcileUsageSnapshots,
	usageFromProvider,
} from "../../usage.ts";

const retryableLaunchFailure = classifyWorkerFailure({
	status: "failed",
	error: "spawn EAGAIN: worker unavailable",
	failure: { phase: "startup", launchError: true, sawToolExecution: false },
});

function providerUsage(input: number) {
	return {
		input,
		output: 2,
		cacheRead: 1,
		cacheWrite: 0,
		totalTokens: input + 3,
		cost: { total: input / 100 },
	};
}

function retryPlan(): PlanRecord {
	const built = buildPlan("plan-fixed", [{
		id: "step-fixed",
		task: "fixed retry fixture",
		cwd: "/tmp",
		provider: "fixed-provider",
		model: "fixed-model",
		thinking: "off",
		handoff: "standalone",
		trusted: true,
		retries: 1,
	}], {}, 1_000);
	assert.equal(built.ok, true);
	if (!built.ok) throw new Error(built.error);
	const plan = built.plan;
	assert.equal(markStepLaunched(plan, "step-fixed", "run-1"), true);
	settlePlanStep(plan, {
		stepId: "step-fixed",
		runId: "run-1",
		outcome: "failed",
		error: "spawn EAGAIN: worker unavailable",
		failure: retryableLaunchFailure,
	});
	assert.equal(markStepLaunched(plan, "step-fixed", "run-2"), true);
	settlePlanStep(plan, { stepId: "step-fixed", runId: "run-2", outcome: "completed" });
	return plan;
}

test("a null assistant usage object is an incomplete turn and preserves valid sibling baselines", async (t) => {
	const dir = await mkdtemp(path.join(tmpdir(), "uce15-null-usage-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const sessionFile = path.join(dir, "session.jsonl");
	await writeFile(sessionFile, [
		JSON.stringify({ type: "message", message: { role: "assistant", usage: null } }),
		JSON.stringify({ type: "message", message: { role: "assistant", usage: providerUsage(7) } }),
	].join("\n") + "\n", "utf8");

	const usage = await readSessionUsage(sessionFile);
	assert.ok(usage);
	assert.equal(usage.turns, 2);
	assert.equal(usage.input, 7, "the valid sibling baseline remains visible");
	assert.equal(usage.cost, 0.07);
	assert.equal(usage.incomplete, true);
	assert.match(usage.warnings?.join("\n") ?? "", /usage.*(?:missing|corrupt|null)|(?:missing|corrupt|null).*usage/i);
});

test("null nested advisor usage is incomplete rather than absent", async (t) => {
	const dir = await mkdtemp(path.join(tmpdir(), "uce15-null-advisor-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const sessionFile = path.join(dir, "session.jsonl");
	await writeFile(sessionFile, JSON.stringify({ type: "usage", kind: "advisor", usage: null }) + "\n", "utf8");

	const usage = await readSessionUsage(sessionFile);
	assert.ok(usage);
	assert.equal(usage.input, null);
	assert.equal(usage.cost, null);
	assert.equal(usage.turns, 0);
	assert.equal(usage.incomplete, true);
	assert.match(usage.warnings?.join("\n") ?? "", /usage.*(?:missing|corrupt|null)|(?:missing|corrupt|null).*usage/i);
});

test("snapshot reconciliation retains diagnostics from either cumulative view", () => {
	const larger = usageFromProvider(providerUsage(100), 1)!;
	const corrupt = {
		...usageFromProvider(providerUsage(40), 1)!,
		incomplete: true,
		warnings: ["line 2: corrupt JSON; usage line skipped"],
	};

	for (const reconciled of [
		reconcileUsageSnapshots(larger, corrupt),
		reconcileUsageSnapshots(corrupt, larger),
	]) {
		assert.ok(reconciled);
		assert.equal(reconciled.input, 100, "the larger known baseline wins");
		assert.equal(reconciled.incomplete, true);
		assert.ok(reconciled.warnings?.some((warning) => /corrupt JSON/.test(warning)), JSON.stringify(reconciled.warnings));
	}
});

test("a plan with a missing retry keeps known usage but is explicitly incomplete", () => {
	const plan = retryPlan();
	const first = usageFromProvider(providerUsage(10), 1)!;
	// The retry is absent from the supplied attempt records altogether.
	syncPlanUsage(plan, [{ runId: "run-1", stepId: "step-fixed", usage: first }]);

	assert.ok(plan.usage);
	assert.equal(plan.usage.input, 10, "the known sibling contribution is not erased");
	assert.equal(plan.usage.incomplete, true);
	assert.match(plan.usage.warnings?.join("\n") ?? "", /attempt.*usage|usage.*attempt/i);
	assert.equal(plan.steps[0]?.usage?.input, 10);
	assert.equal(plan.steps[0]?.usage?.incomplete, true);
});

test("missing attempt telemetry cannot replace a larger persisted known baseline", () => {
	const plan = retryPlan();
	const first = usageFromProvider(providerUsage(10), 1)!;
	const baseline = { ...first, input: 15, totalTokens: 18, cost: 0.15, turns: 2 };
	plan.usage = baseline;
	plan.steps[0]!.usage = baseline;

	syncPlanUsage(plan, [
		{ runId: "run-1", stepId: "step-fixed", usage: first },
		{ runId: "run-2", stepId: "step-fixed", usage: undefined },
	]);

	assert.equal(plan.usage?.input, 15);
	assert.equal(plan.usage?.cost, 0.15);
	assert.equal(plan.usage?.incomplete, true);
	assert.equal(plan.steps[0]?.usage?.input, 15);
	assert.equal(plan.steps[0]?.usage?.incomplete, true);
});

test("session-cost consumes the shared accounting contract through orchestrator events", async () => {
	const costSource = await readFile(new URL("../../../session-cost/cost.ts", import.meta.url), "utf8");
	assert.doesNotMatch(costSource, /from\s+["']\.\.\/subagent\//, "session-cost must not import subagent internals");
	assert.match(costSource, /from\s+["']\.\.\/orchestrator\/events\.ts["']/);
	const boundary = await import("../../../orchestrator/events.ts") as unknown as Record<string, unknown>;
	for (const name of ["createUsageAccumulator", "normalizeRunUsage", "readSessionUsage", "reconcileUsageSnapshots", "sumUsage", "sumUsageAttributions", "usageFromProvider"]) {
		assert.equal(typeof boundary[name], "function", `orchestrator/events.ts must expose ${name}`);
	}
});
