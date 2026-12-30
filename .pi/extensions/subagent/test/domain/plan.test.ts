// Pure rules for dependency plans: readiness, graph rejection, the failure
// policy and the retry cap. No tmux, no watcher and no filesystem: plan.ts is
// deliberately structural, so these are the tests that pin its contract.

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

import {
	abandonQueuedPlanStep,
	buildPlan,
	cancelPlan,
	cancelPreparedPlanStep,
	cancelPlanStep,
	failPlanStep,
	markStepLaunched,
	queuedStopCandidates,
	readyStepIds,
	reconcilePlan,
	resolvePlan,
	settlePlanStep,
	type PlanOptions,
	type PlanRecord,
	type PlanStepRun,
	type PlanStepSpec,
} from "../../plan.ts";
import { classifyWorkerFailure } from "../../recovery.ts";
import { withHarness } from "../support/lifecycle-harness.ts";

const retryableLaunchFailure = classifyWorkerFailure({
	status: "failed",
	error: "spawn EAGAIN: worker unavailable",
	failure: { phase: "startup", launchError: true, sawToolExecution: false },
});

function spec(id: string, overrides: Partial<PlanStepSpec> = {}): PlanStepSpec {
	return {
		id,
		task: `task ${id}`,
		cwd: "/tmp",
		provider: "p",
		model: "m",
		thinking: "off",
		handoff: "standalone",
		trusted: false,
		...overrides,
	};
}

function build(specs: PlanStepSpec[], options: PlanOptions = {}): PlanRecord {
	const built = buildPlan("plan-1", specs, options, 1_000);
	assert.equal(built.ok, true, built.ok ? undefined : built.error);
	return built.plan;
}

function launch(plan: PlanRecord, stepId: string, runId: string): void {
	assert.equal(markStepLaunched(plan, stepId, runId), true, `step ${stepId} must be launchable`);
}

function step(plan: PlanRecord, id: string) {
	const found = plan.steps.find((candidate) => candidate.id === id);
	assert.ok(found, `plan has no step ${id}`);
	return found;
}

test("fan-out with no edges makes every step ready in the requested order", () => {
	const plan = build([spec("a"), spec("b"), spec("c")]);
	assert.deepEqual(readyStepIds(plan), ["a", "b", "c"]);
	assert.deepEqual(
		plan.steps.map((step) => step.dependsOn),
		[[], [], []],
	);
});

test("steps without explicit ids are numbered in request order", () => {
	const built = buildPlan("plan-1", [spec(""), spec("")], {}, 1_000);
	assert.equal(built.ok, true);
	if (!built.ok) return;
	assert.deepEqual(
		built.plan.steps.map((step) => step.id),
		["step-1", "step-2"],
	);
});

test("rejects a cycle at creation, naming the cycle", () => {
	const built = buildPlan("plan-1", [spec("a", { dependsOn: ["b"] }), spec("b", { dependsOn: ["c"] }), spec("c", { dependsOn: ["a"] })]);
	assert.equal(built.ok, false);
	if (built.ok) return;
	assert.match(built.error, /Dependency cycle: a -> b -> c -> a/);
});

test("rejects a self-dependency at creation", () => {
	const built = buildPlan("plan-1", [spec("a", { dependsOn: ["a"] })]);
	assert.equal(built.ok, false);
	if (built.ok) return;
	assert.match(built.error, /Step "a" depends on itself/);
});

test("rejects an unknown dependency and a duplicate step id", () => {
	const unknown = buildPlan("plan-1", [spec("a", { dependsOn: ["ghost"] })]);
	assert.equal(unknown.ok, false);
	if (!unknown.ok) assert.match(unknown.error, /depends on unknown step "ghost"/);

	const duplicate = buildPlan("plan-1", [spec("a"), spec("a")]);
	assert.equal(duplicate.ok, false);
	if (!duplicate.ok) assert.match(duplicate.error, /Duplicate step id "a"/);
});

test("a dependent is ready only after every dependency completed successfully", () => {
	const plan = build([spec("a"), spec("b"), spec("c", { dependsOn: ["a", "b"] })]);
	launch(plan, "a", "run-a");
	assert.deepEqual(settlePlanStep(plan, { stepId: "a", runId: "run-a", outcome: "completed" }).launch, ["b"]);

	// One dependency completed is not enough: `a` is done but `b` is still pending.
	assert.equal(readyStepIds(plan).includes("c"), false);

	launch(plan, "b", "run-b");
	assert.deepEqual(settlePlanStep(plan, { stepId: "b", runId: "run-b", outcome: "completed" }).launch, ["c"]);
});

test("a diamond waits for both arms, not for the first one", () => {
	const plan = build([spec("root"), spec("left", { dependsOn: ["root"] }), spec("right", { dependsOn: ["root"] }), spec("join", { dependsOn: ["left", "right"] })]);
	launch(plan, "root", "r-root");
	const afterRoot = settlePlanStep(plan, { stepId: "root", runId: "r-root", outcome: "completed" });
	assert.deepEqual(afterRoot.launch, ["left", "right"]);
	// The caller starts everything the reduction named, then both arms run
	// concurrently.
	launch(plan, "left", "r-left");
	launch(plan, "right", "r-right");

	assert.deepEqual(settlePlanStep(plan, { stepId: "left", runId: "r-left", outcome: "completed" }).launch, []);
	assert.equal(readyStepIds(plan).includes("join"), false);

	assert.deepEqual(settlePlanStep(plan, { stepId: "right", runId: "r-right", outcome: "completed" }).launch, ["join"]);
});

test("stop cancels every pending step on a permanent failure and launches nothing", () => {
	const plan = build([spec("a"), spec("b", { dependsOn: ["a"] }), spec("c")], { policy: "stop" });
	launch(plan, "a", "run-a");

	const advance = settlePlanStep(plan, { stepId: "a", runId: "run-a", outcome: "failed", error: "boom" });
	assert.equal(advance.changed, true);
	assert.equal(advance.stop, true);
	assert.deepEqual(advance.launch, []);
	assert.deepEqual(advance.cancelled, ["b", "c"]);
	assert.equal(plan.status, "failed");
	assert.equal(plan.steps.find((step) => step.id === "b")?.status, "cancelled");
	assert.equal(plan.steps.find((step) => step.id === "c")?.status, "cancelled");
});

test("continue cancels dependents transitively and keeps independent branches", () => {
	const plan = build([spec("a"), spec("b", { dependsOn: ["a"] }), spec("c"), spec("d", { dependsOn: ["b"] })], { policy: "continue" });
	launch(plan, "a", "run-a");

	const advance = settlePlanStep(plan, { stepId: "a", runId: "run-a", outcome: "failed", error: "boom" });
	assert.equal(advance.stop, false);
	assert.deepEqual(advance.cancelled, ["b", "d"]);
	assert.deepEqual(advance.launch, ["c"]);
	assert.equal(plan.status, "running");
	assert.equal(plan.steps.find((step) => step.id === "a")?.status, "failed");
});

test("a failure does not fail a sibling that does not depend on it", () => {
	const plan = build([spec("a"), spec("b")], { policy: "continue" });
	launch(plan, "a", "run-a");
	launch(plan, "b", "run-b");

	settlePlanStep(plan, { stepId: "a", runId: "run-a", outcome: "failed", error: "boom" });
	assert.equal(plan.steps.find((step) => step.id === "b")?.status, "running");

	const done = settlePlanStep(plan, { stepId: "b", runId: "run-b", outcome: "completed" });
	assert.equal(done.terminal, "failed");
	assert.equal(plan.steps.find((step) => step.id === "b")?.status, "completed");
	assert.equal(plan.status, "failed");
});

test("retries are new attempts, stop at the cap, and stay visible in the plan", () => {
	const plan = build([spec("a", { retries: 1 })], { retryLimit: 5 });

	launch(plan, "a", "run-1");
	const first = settlePlanStep(plan, {
		stepId: "a",
		runId: "run-1",
		outcome: "failed",
		error: "spawn EAGAIN: worker unavailable",
		failure: retryableLaunchFailure,
	});
	assert.deepEqual(first.launch, ["a"]);
	assert.equal(plan.steps[0].status, "pending");
	assert.equal(plan.steps[0].attempts, 1);
	assert.equal(plan.steps[0].retries, 1);

	// The retry is a NEW run id; the first attempt's id stays on the record.
	launch(plan, "a", "run-2");
	assert.deepEqual(plan.steps[0].runIds, ["run-1", "run-2"]);
	assert.equal(plan.steps[0].attempts, 2);

	const second = settlePlanStep(plan, {
		stepId: "a",
		runId: "run-2",
		outcome: "failed",
		error: "spawn EAGAIN: worker unavailable",
		failure: retryableLaunchFailure,
	});
	assert.deepEqual(second.launch, []);
	assert.equal(plan.steps[0].status, "failed");
	assert.equal(plan.steps[0].attempts, 2);
	assert.equal(plan.steps[0].retries, 1);
	assert.equal(plan.status, "failed");
});

test("a failed launch consumes retry budget instead of retrying forever", () => {
	const plan = build([spec("a", { retries: 1 })]);
	launch(plan, "a", "run-1");

	const retry = failPlanStep(plan, "a", "spawn EAGAIN: worker unavailable", 1_000, retryableLaunchFailure);
	assert.deepEqual(retry.launch, ["a"]);
	launch(plan, "a", "run-2");

	const capped = failPlanStep(plan, "a", "spawn EAGAIN: worker unavailable", 2_000, retryableLaunchFailure);
	assert.deepEqual(capped.launch, []);
	assert.equal(plan.steps[0].status, "failed");
	assert.equal(plan.steps[0].attempts, 2);
	assert.equal(capped.takeover?.length, 1, "retry exhaustion asks for takeover consent");
});

test("a duplicate settlement (or a stale attempt) launches nothing", () => {
	const plan = build([spec("a", { retries: 1 }), spec("b", { dependsOn: ["a"] })]);
	launch(plan, "a", "run-1");
	const first = settlePlanStep(plan, {
		stepId: "a",
		runId: "run-1",
		outcome: "failed",
		error: "spawn EAGAIN: worker unavailable",
		failure: retryableLaunchFailure,
	});
	assert.deepEqual(first.launch, ["a"]);

	// The retry is in flight; a duplicate settlement of the FIRST attempt must not
	// cancel it or start anything twice.
	const duplicate = settlePlanStep(plan, {
		stepId: "a",
		runId: "run-1",
		outcome: "failed",
		error: "spawn EAGAIN: worker unavailable",
		failure: retryableLaunchFailure,
	});
	assert.equal(duplicate.changed, false);
	assert.deepEqual(duplicate.launch, []);

	launch(plan, "a", "run-2");
	settlePlanStep(plan, { stepId: "a", runId: "run-2", outcome: "completed" });
	const again = settlePlanStep(plan, { stepId: "a", runId: "run-2", outcome: "completed" });
	assert.equal(again.changed, false);
	assert.deepEqual(again.launch, []);
});

test("a stop plan names its still-running steps so queued runs are abandoned", () => {
	const plan = build([spec("a"), spec("b")], { policy: "stop" });
	launch(plan, "a", "run-a");
	launch(plan, "b", "run-b");
	settlePlanStep(plan, { stepId: "a", runId: "run-a", outcome: "failed", error: "boom" });

	// `b` was admitted before the failure; the caller cancels it if it is still
	// queued. A live child is not in this list's control, so the step stays
	// running until it settles on its own.
	assert.deepEqual(queuedStopCandidates(plan), ["b"]);
	assert.equal(plan.status, "failed");

	settlePlanStep(plan, { stepId: "b", runId: "run-b", outcome: "completed" });
	assert.equal(plan.steps.find((step) => step.id === "b")?.status, "completed");
	assert.equal(plan.status, "failed");
});

// --- Cancellation: the second settlement source (ticket 06) ------------------

test("cancelling a step's run settles a continue plan instead of wedging it", () => {
	const plan = build([spec("a")]);
	launch(plan, "a", "run-a");

	const advance = cancelPlanStep(plan, "a", "Cancelled: the user cancelled it.");
	assert.equal(advance.changed, true);
	assert.equal(advance.terminal, "cancelled");
	assert.equal(plan.status, "cancelled");
	assert.equal(plan.steps[0].status, "cancelled");
	assert.equal(plan.steps[0].error, "Cancelled: the user cancelled it.");
	assert.match(plan.reason ?? "", /step "a" was cancelled/);
	assert.ok(plan.finishedAt, "a plan ended by a cancel records when");
});

test("continue cancels only the cancelled step's dependents and keeps independent branches", () => {
	const plan = build([spec("a"), spec("b", { dependsOn: ["a"] }), spec("c")]);
	launch(plan, "a", "run-a");
	launch(plan, "c", "run-c");

	const advance = cancelPlanStep(plan, "a", "Cancelled.");
	assert.deepEqual(advance.cancelled, ["b"]);
	assert.deepEqual(advance.launch, []);
	assert.equal(plan.status, "running", "an independent branch is still live");
	assert.equal(step(plan, "b").status, "cancelled");
	assert.deepEqual(step(plan, "b").runIds, [], "a dependent that never ran is not launched now");
	assert.equal(step(plan, "c").status, "running");

	settlePlanStep(plan, { stepId: "c", runId: "run-c", outcome: "completed" });
	assert.equal(plan.status, "cancelled", "a plan with a cancelled step and nothing live is cancelled");
	assert.equal(step(plan, "c").status, "completed");
});

test("stop cancels everything pending and ends the plan as cancelled, not failed", () => {
	const plan = build([spec("a"), spec("b", { dependsOn: ["a"] })], { policy: "stop" });
	launch(plan, "a", "run-a");

	const advance = cancelPlanStep(plan, "a", "Cancelled.");
	assert.deepEqual(advance.cancelled, ["b"]);
	assert.equal(advance.terminal, "cancelled");
	assert.equal(plan.status, "cancelled");
	assert.deepEqual(readyStepIds(plan), [], "nothing further is ready");
});

test("cancelling a whole plan takes live and pending steps and keeps completed records", () => {
	const plan = build([spec("a"), spec("b"), spec("c")]);
	launch(plan, "a", "run-a");
	settlePlanStep(plan, { stepId: "a", runId: "run-a", outcome: "completed" });
	launch(plan, "b", "run-b");

	const result = cancelPlan(plan, "Cancelled: the plan was cancelled.");
	assert.equal(result.changed, true);
	assert.deepEqual(result.live, ["b"]);
	assert.deepEqual(result.cancelled, ["b", "c"]);
	assert.equal(plan.status, "cancelled");
	assert.equal(step(plan, "a").status, "completed");
	assert.deepEqual(step(plan, "a").runIds, ["run-a"], "a completed step keeps its record");
	assert.equal(step(plan, "b").status, "cancelled");
	assert.equal(step(plan, "c").status, "cancelled");
});

// --- Reload reconciliation (R23) ---------------------------------------------

function relaid(specs: PlanStepSpec[], launches: [string, string][], options: PlanOptions = {}): PlanRecord {
	const plan = build(specs, options);
	for (const [stepId, runId] of launches) launch(plan, stepId, runId);
	return plan;
}

function run(runId: string, status: string, createdAt: number, error?: string): PlanStepRun {
	return { runId, status, createdAt, ...(error === undefined ? {} : { error }) };
}

test("reload leaves a step whose run is still live running and launches nothing", () => {
	const plan = relaid([spec("a"), spec("b", { dependsOn: ["a"] })], [["a", "run-a"]]);

	const { advance } = reconcilePlan(plan, { a: [run("run-a", "running", 1)] }, 2_000);
	assert.equal(advance.changed, false, "a live child is not a reconciliation");
	assert.deepEqual(advance.launch, []);
	assert.equal(step(plan, "a").status, "running");
	assert.deepEqual(step(plan, "a").runIds, ["run-a"]);
});

test("an interrupted run still counts as live across a reload", () => {
	const plan = relaid([spec("a")], [["a", "run-a"]]);
	const { advance } = reconcilePlan(plan, { a: [run("run-a", "interrupted", 1)] }, 2_000);
	assert.equal(advance.changed, false);
	assert.equal(step(plan, "a").status, "running");
});

test("a run the plan never recorded is adopted instead of launched a second time", () => {
	// The plan index is older than the run index: the launch was written to
	// runs.json and the crash came before plans.json.
	const plan = build([spec("a")]);
	const { advance, recovered } = reconcilePlan(plan, { a: [run("run-a", "completed", 1)] }, 2_000);
	assert.equal(advance.changed, true);
	assert.deepEqual(advance.launch, []);
	assert.deepEqual(step(plan, "a").runIds, ["run-a"]);
	assert.equal(step(plan, "a").status, "completed", "a completed step is never launched again");
	assert.equal(plan.status, "completed");
	assert.match(recovered.join("\n"), /adopted 1 run/);
});

test("a settlement that landed only in the run index is folded in, and the next wave launches", () => {
	const plan = relaid([spec("a"), spec("b", { dependsOn: ["a"] })], [["a", "run-a"]]);
	const { advance } = reconcilePlan(plan, { a: [run("run-a", "completed", 1)] }, 2_000);
	assert.equal(step(plan, "a").status, "completed");
	assert.deepEqual(advance.launch, ["b"], "the plan resumes at the first unfinished step");
	assert.equal(step(plan, "b").status, "pending", "plan.ts launches nothing itself");
});

test("a running step with no live run is reported interrupted, never complete", () => {
	const plan = relaid([spec("a"), spec("b", { dependsOn: ["a"] }), spec("c")], [
		["a", "run-a"],
		["c", "run-c"],
	]);
	const { advance, recovered } = reconcilePlan(plan, { c: [run("run-c", "running", 2)] }, 2_000);
	assert.equal(step(plan, "a").status, "failed");
	assert.match(step(plan, "a").error ?? "", /Interrupted: the session ended while step "a" was running/);
	assert.equal(step(plan, "b").status, "cancelled", "continue cancels what can never run");
	assert.equal(step(plan, "c").status, "running", "the live branch is untouched");
	assert.equal(plan.status, "running");
	assert.match(recovered.join("\n"), /no live run/);
	assert.deepEqual(advance.launch, []);
});

test("an orphaned attempt is not automatically retried without retryable evidence", () => {
	const plan = relaid([spec("a", { retries: 1 })], [["a", "run-a"]]);
	const { advance } = reconcilePlan(plan, {}, 2_000);
	assert.deepEqual(advance.launch, [], "orphaned work has ambiguous side effects and is never silently retried");
	assert.equal(step(plan, "a").status, "failed");
	assert.equal(step(plan, "a").attempts, 1);
	assert.deepEqual(advance.takeover, undefined);
});

test("a cancelled run is folded in as a cancelled step", () => {
	const plan = relaid([spec("a"), spec("b", { dependsOn: ["a"] })], [["a", "run-a"]]);
	reconcilePlan(plan, { a: [run("run-a", "cancelled", 1)] }, 2_000);
	assert.equal(step(plan, "a").status, "cancelled");
	assert.equal(step(plan, "b").status, "cancelled");
	assert.equal(plan.status, "cancelled");
});

test("reconciliation is idempotent: a second pass launches and settles nothing", () => {
	const plan = relaid([spec("a"), spec("b", { dependsOn: ["a"] })], [["a", "run-a"]]);
	const first = reconcilePlan(plan, { a: [run("run-a", "completed", 1)] }, 2_000);
	assert.deepEqual(first.advance.launch, ["b"]);

	// The settle path got there first: b was launched before a second pass could.
	launch(plan, "b", "run-b");
	const second = reconcilePlan(plan, { a: [run("run-a", "completed", 1)], b: [run("run-b", "running", 2)] }, 2_000);
	assert.equal(second.advance.changed, false);
	assert.deepEqual(second.advance.launch, []);
	assert.equal(plan.steps.length, 2);
});

test("a plan whose last settlement landed only in the run index becomes terminal", () => {
	const plan = relaid([spec("a")], [["a", "run-a"]]);
	reconcilePlan(plan, { a: [run("run-a", "failed", 1, "boom")] }, 2_000);
	assert.equal(plan.status, "failed");
	assert.match(plan.reason ?? "", /Step "a" failed: boom/);
});

test("cancelPreparedPlanStep cancels only a running step and preserves an earlier error", () => {
	const plan = build([spec("a"), spec("b")]);
	launch(plan, "a", "run-a");
	assert.equal(cancelPreparedPlanStep(plan, "a", "Cancelled before launch."), true);
	assert.equal(step(plan, "a").status, "cancelled");
	assert.equal(step(plan, "a").error, "Cancelled before launch.");
	assert.ok(step(plan, "a").finishedAt);
	assert.equal(plan.status, "running", "the caller owns plan resolution after an abandoned launch");

	plan.steps[0]!.error = "Existing error";
	launch(plan, "b", "run-b");
	assert.equal(cancelPreparedPlanStep(plan, "b", "Ignored fallback."), true);
	assert.equal(step(plan, "b").error, "Ignored fallback.");
	assert.equal(cancelPreparedPlanStep(plan, "b", "Second cancel."), false, "already cancelled is a no-op");
});

test("abandonQueuedPlanStep marks an admitted step cancelled without changing plan policy state", () => {
	const plan = build([spec("a"), spec("b")], { policy: "stop" });
	launch(plan, "a", "run-a");
	plan.status = "failed";
	assert.equal(abandonQueuedPlanStep(plan, "a", 2_000), true);
	assert.equal(step(plan, "a").status, "cancelled");
	assert.equal(step(plan, "a").finishedAt, 2_000);
	assert.equal(plan.reason, undefined, "abandonment does not write the plan-level stop reason");
	assert.equal(abandonQueuedPlanStep(plan, "missing"), false);
});

test("wave5-05 same-file writers serialize without concurrent overlap while read-only roles share paths", () => {
	const plan = build([
		spec("writer-a", { role: "coder", task: "Own mutable src/shared.ts; edit only src/shared.ts." }),
		spec("writer-b", {
			role: "coder",
			task: "Own mutable src/shared.ts; edit only src/shared.ts.",
			dependsOn: ["writer-a"],
		}),
		spec("explore-a", { role: "explore", task: "Read-only inspect src/shared.ts." }),
		spec("explore-b", { role: "explore", task: "Read-only inspect src/shared.ts." }),
	]);

	assert.deepEqual(
		readyStepIds(plan),
		["writer-a", "explore-a", "explore-b"],
		"the dependent writer waits while read-only explorers may start immediately on the shared path",
	);
	launch(plan, "writer-a", "run-writer-a");
	launch(plan, "explore-a", "run-explore-a");
	launch(plan, "explore-b", "run-explore-b");
	assert.equal(readyStepIds(plan).includes("writer-b"), false, "overlapping writers are never concurrent");
	assert.equal(step(plan, "explore-a").status, "running");
	assert.equal(step(plan, "explore-b").status, "running");

	const settledWriter = settlePlanStep(plan, {
		stepId: "writer-a",
		runId: "run-writer-a",
		outcome: "completed",
	});
	assert.deepEqual(settledWriter.launch, ["writer-b"], "the overlapping writer launches only after the first completes");
});

test("wave5-05 plan steps stay carrier-neutral without ownership metadata fields", () => {
	const plan = build([spec("writer", { role: "coder", task: "Own src/shared.ts; edit src/shared.ts." })]);
	const fields = Object.keys(step(plan, "writer"));
	for (const forbidden of [
		"ownedFiles",
		"ownedPaths",
		"ownership",
		"ownershipCarrier",
		"writeOwner",
		"pathScope",
	] as const) {
		assert.equal(fields.includes(forbidden), false, `plan schema must not add ${forbidden}`);
	}
	assert.equal(fields.some((field) => /^owned/i.test(field)), false);
});

test("wave5-05 carrier-neutral safe fanout guidance is injected and records the open carrier decision", async () => {
	await withHarness({}, async (harness) => {
		const tool = harness.tools.get("subagent");
		assert.ok(tool, "subagent tool is registered");
		const injected = ((tool.promptGuidelines as string[] | undefined) ?? []).join("\n");
		assert.match(injected, /partition bounded units/i);
		assert.match(injected, /owned mutable files\/dirs/i);
		assert.match(injected, /no concurrent writer overlap/i);
		assert.match(injected, /serialize or isolate[^\n]*\.worktrees\/<slug>/i);
		assert.match(injected, /bin\/pi-agent-dir --print/);
		assert.match(injected, /PI_CODING_AGENT_DIR/);
		assert.match(injected, /dependsOn/);
		assert.match(injected, /read-only roles[^\n]*share paths/i);
		assert.match(injected, /advisory only/i);
		assert.match(injected, /not isolation\/proof\/security boundaries/i);
		assert.match(injected, /changed files vs declared ownership/i);
		assert.match(injected, /out-of-scope edits/i);
		assert.match(injected, /reconcile before completion/i);
	});

	const docs = await readFile(new URL("../../../../../docs/harness/subagents.md", import.meta.url), "utf8");
	const playbook = await readFile(
		new URL("../../../../../skills/delegation-playbook/SKILL.md", import.meta.url),
		"utf8",
	);
	for (const [name, text] of [
		["subagents.md", docs],
		["delegation-playbook", playbook],
	] as const) {
		assert.match(text, /partition bounded units/i, `${name} requires bounded partition`);
		assert.match(text, /no concurrent writer overlap/i, `${name} forbids concurrent mutable overlap`);
		assert.match(text, /serialize or isolate/i, `${name} requires serialization or isolation`);
		assert.match(text, /\.worktrees\/<slug>/i, `${name} names linked worktrees`);
		assert.match(text, /bin\/pi-agent-dir --print/i, `${name} names the per-checkout agent dir`);
		assert.match(text, /PI_CODING_AGENT_DIR/, `${name} names the per-checkout env var`);
		assert.match(text, /launcher does not check/i, `${name} states the launcher does not check`);
		assert.match(text, /duplicate tool/i, `${name} names duplicate tool registration`);
		assert.match(text, /parent must stop before launch/i, `${name} assigns the pre-launch check to the parent`);
		assert.doesNotMatch(
			text,
			/rejected before launch|per-checkout agent dir[^\n]*is rejected|registering duplicate tools is rejected/i,
			`${name} does not claim automatic pre-launch rejection`,
		);
		assert.match(text, /dependsOn/i, `${name} uses dependency edges for ordering`);
		assert.match(text, /read-only roles/i, `${name} allows shared read-only paths`);
		assert.match(text, /advisory only/i, `${name} keeps reservations advisory`);
		assert.match(text, /not isolation\/proof\/security boundaries/i, `${name} refuses reservation-as-isolation`);
		assert.match(text, /changed files vs declared ownership/i, `${name} checks changed files against declared ownership`);
		assert.match(text, /out-of-scope edits/i, `${name} surfaces out-of-scope edits`);
		assert.match(text, /reconcile before completion/i, `${name} reconciles before completion`);
	}
	// Both ownership carriers remain unapproved/open; no schema field or default is chosen.
	for (const [name, text] of [
		["subagents.md", docs],
		["delegation-playbook", playbook],
	] as const) {
		assert.match(text, /open|unapproved|unselected/i, `${name} records the open ownership-carrier decision`);
		assert.match(text, /no default|unselected/i, `${name} chooses no ownership default`);
		assert.match(text, /ownership metadata/i, `${name} notes optional additive metadata remains open`);
		assert.match(text, /no new ownership metadata|no ownership schema|schema unchanged/i, `${name} keeps schema unchanged`);
	}

	assert.match(docs, /orchestrator_workspace[^\n]*orchestrator_reserve[^\n]*advisory only/i);
	assert.match(playbook, /orchestrator_workspace[^\n]*orchestrator_reserve[^\n]*advisory only/i);
});
