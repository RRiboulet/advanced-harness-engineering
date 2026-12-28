// SUB-11 unit owners: queue/concurrency scheduling, plan execution
// coordination and the RPC worker transport adapter, each behind narrow
// injected contracts. No extension factory, no concrete RPC required for the
// scheduler or planner; deterministic barriers pin capacity, cancellation,
// simultaneous release, retry bounds and failure policies.

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { test } from "node:test";

import type { RunRecord } from "../../index.ts";
import { buildPlan, type PlanRecord, type PlanStepSpec } from "../../plan.ts";
import { createPlanExecution, type PlanExecutionPorts } from "../../planning-execution.ts";
import { createRpcWorkerTransport } from "../../rpc/worker-transport.ts";
import { createLaunchScheduler } from "../../scheduler.ts";
import { classifyWorkerFailure, type WorkerFailureClassification } from "../../recovery.ts";
import { FakeRpcChild } from "../support/rpc-harness.ts";

interface Deferred<T = void> {
	promise: Promise<T>;
	resolve: (value: T | PromiseLike<T>) => void;
}

function deferred<T = void>(): Deferred<T> {
	let resolve!: (value: T | PromiseLike<T>) => void;
	const promise = new Promise<T>((res) => {
		resolve = res;
	});
	return { promise, resolve };
}

function makeRun(id: string, overrides: Partial<RunRecord> = {}): RunRecord {
	return {
		id,
		task: `task ${id}`,
		cwd: "/tmp",
		provider: "example",
		model: "parent/model",
		thinking: "medium",
		tmuxSession: `pi-agent-${id}`,
		tmuxTarget: `pi-agent-${id}:0.0`,
		attachCommand: "",
		runDir: `/tmp/${id}`,
		resultPath: `/tmp/${id}/result.json`,
		trusted: false,
		status: "queued",
		createdAt: 1,
		mode: "standalone",
		attempt: 1,
		...overrides,
	};
}

function schedulerFixture(initialRuns: RunRecord[], maxConcurrent: number) {
	const runs = new Map(initialRuns.map((run) => [run.id, run]));
	const launches: string[] = [];
	const cancelledBeforeLaunch: string[] = [];
	let shuttingDown = false;
	let peakActive = 0;
	let persistImpl: () => Promise<void> = async () => undefined;
	const activeSlotCount = () =>
		[...runs.values()].filter((run) => run.status === "running" || run.status === "interrupted").length;
	const observe = () => {
		peakActive = Math.max(peakActive, activeSlotCount());
	};
	const scheduler = createLaunchScheduler({
		maxConcurrent,
		transport: {
			launch: async (run) => {
				launches.push(run.id);
				observe();
			},
		},
		isShuttingDown: () => shuttingDown,
		listRuns: () => runs.values(),
		activeSlotCount: () => {
			observe();
			return activeSlotCount();
		},
		admit: (run) => {
			run.status = "running";
			run.startedAt = Date.now();
			observe();
		},
		persist: () => persistImpl(),
		cancelBeforeLaunch: async (run) => {
			cancelledBeforeLaunch.push(run.id);
			run.status = "cancelled";
			run.finishedAt = Date.now();
		},
	});
	return {
		runs,
		launches,
		cancelledBeforeLaunch,
		scheduler,
		activeSlotCount,
		peak: () => peakActive,
		setShuttingDown: (value: boolean) => {
			shuttingDown = value;
		},
		setPersist: (impl: () => Promise<void>) => {
			persistImpl = impl;
		},
	};
}

test("scheduler saturates capacity behind a barrier, rejects oversubscription, and releases slots in order", async () => {
	const fixture = schedulerFixture(
		["r1", "r2", "r3", "r4", "r5"].map((id) => makeRun(id)),
		2,
	);
	const persistEntered = deferred();
	const persistRelease = deferred();
	let firstPersist = true;
	fixture.setPersist(async () => {
		if (!firstPersist) return;
		firstPersist = false;
		persistEntered.resolve();
		await persistRelease.promise;
	});

	const firstDrain = fixture.scheduler.drainQueue();
	await persistEntered.promise;
	assert.deepEqual(
		[...fixture.runs.values()].map((run) => `${run.id}:${run.status}`),
		["r1:running", "r2:running", "r3:queued", "r4:queued", "r5:queued"],
		"exactly maxConcurrent runs are admitted before the launch barrier",
	);
	assert.equal(fixture.scheduler.isLaunching("r1"), true);
	assert.equal(fixture.scheduler.isLaunching("r2"), true);
	assert.equal(fixture.activeSlotCount(), 2);

	// A re-entrant drain while saturated must not admit another run or oversubscribe.
	await fixture.scheduler.drainQueue();
	assert.deepEqual(fixture.launches, []);
	persistRelease.resolve();
	await firstDrain;
	assert.deepEqual(fixture.launches, ["r1", "r2"]);
	assert.equal(fixture.scheduler.isLaunching("r1"), false);
	assert.equal(fixture.peak(), 2);

	// Release both slots together: the next two queued runs launch once each.
	fixture.runs.get("r1")!.status = "completed";
	fixture.runs.get("r2")!.status = "completed";
	await Promise.all([fixture.scheduler.drainQueue(), fixture.scheduler.drainQueue()]);
	assert.deepEqual(fixture.launches, ["r1", "r2", "r3", "r4"]);
	assert.equal(fixture.runs.get("r5")!.status, "queued");
	assert.equal(fixture.peak(), 2);

	fixture.runs.get("r3")!.status = "completed";
	fixture.runs.get("r4")!.status = "completed";
	await fixture.scheduler.drainQueue();
	assert.deepEqual(fixture.launches, ["r1", "r2", "r3", "r4", "r5"]);
	assert.equal(new Set(fixture.launches).size, fixture.launches.length, "each run launches once");
	assert.equal(fixture.peak(), 2, "no oversubscription at any observed point");
});

test("scheduler cancels during admission without calling transport and waits for in-flight drains on shutdown", async () => {
	const fixture = schedulerFixture([makeRun("r1"), makeRun("r2")], 1);
	const persistEntered = deferred();
	const persistRelease = deferred();
	let firstPersist = true;
	fixture.setPersist(async () => {
		if (!firstPersist) return;
		firstPersist = false;
		persistEntered.resolve();
		await persistRelease.promise;
	});

	const drain = fixture.scheduler.drainQueue();
	await persistEntered.promise;
	assert.equal(fixture.runs.get("r1")!.status, "running");
	// Cancel the admitted run while the scheduler is blocked at its persist barrier.
	fixture.runs.get("r1")!.status = "cancelled";
	fixture.runs.get("r1")!.finishedAt = Date.now();
	persistRelease.resolve();
	await drain;

	assert.deepEqual(fixture.launches, ["r2"], "the cancelled run never reaches worker transport");
	assert.equal(fixture.runs.get("r1")!.status, "cancelled");
	assert.equal(fixture.runs.get("r2")!.status, "running");
	assert.equal(fixture.peak(), 1);

	// Shutdown observed while an admission persist is in flight never launches the admitted run.
	const shutdownFixture = schedulerFixture([makeRun("s1")], 1);
	const shutdownPersistEntered = deferred();
	const shutdownPersistRelease = deferred();
	shutdownFixture.setPersist(async () => {
		shutdownPersistEntered.resolve();
		await shutdownPersistRelease.promise;
	});
	const shutdownDrain = shutdownFixture.scheduler.drainQueue();
	await shutdownPersistEntered.promise;
	shutdownFixture.setShuttingDown(true);
	shutdownPersistRelease.resolve();
	await shutdownDrain;
	assert.deepEqual(shutdownFixture.launches, []);
	assert.deepEqual(shutdownFixture.cancelledBeforeLaunch, ["s1"]);
	assert.equal(shutdownFixture.runs.get("s1")!.status, "cancelled");

	// waitForDrains does not resolve while a transport launch is still in flight.
	const launchEntered = deferred();
	const launchRelease = deferred();
	const slowScheduler = createLaunchScheduler({
		maxConcurrent: 1,
		transport: {
			launch: async () => {
				launchEntered.resolve();
				await launchRelease.promise;
			},
		},
		isShuttingDown: () => false,
		listRuns: () => shutdownFixture.runs.values(),
		activeSlotCount: () => shutdownFixture.activeSlotCount(),
		admit: (run) => {
			run.status = "running";
		},
		persist: async () => undefined,
		cancelBeforeLaunch: async () => undefined,
	});
	shutdownFixture.runs.set("s2", makeRun("s2"));
	const slowDrain = slowScheduler.drainQueue();
	await launchEntered.promise;
	let drainsSettled = false;
	const waiting = slowScheduler.waitForDrains().then(() => {
		drainsSettled = true;
	});
	await Promise.resolve();
	assert.equal(drainsSettled, false, "waitForDrains waits for an in-flight launch");
	launchRelease.resolve();
	await slowDrain;
	await waiting;
	assert.equal(drainsSettled, true);
	assert.equal(slowScheduler.isLaunching("s2"), false);
});

test("plan execution enforces stop policy with bounded retries and failed dependencies", async () => {
	const plans = new Map<string, PlanRecord>();
	const runs = new Map<string, RunRecord>();
	const launched: string[] = [];
	const warnings: string[] = [];
	const terminalPlanNotifications: string[] = [];
	const notifiedTerminalPlans = new Set<string>();
	const planSettled: string[] = [];
	let counter = 0;
	const ports: PlanExecutionPorts = {
		isShuttingDown: () => false,
		getPlan: (id) => plans.get(id),
		listPlans: () => plans.values(),
		runs: {
			get: (id) => runs.get(id),
			values: () => runs.values(),
			build: (plan, step) =>
				makeRun(`run-${step.id}-${++counter}`, {
					planId: plan.id,
					stepId: step.id,
					attempt: step.attempts + 1,
					mode: step.handoff as RunRecord["mode"],
				}),
			prepare: async () => undefined,
			start: async (run) => {
				runs.set(run.id, run);
				run.status = "running";
				run.startedAt = Date.now();
				launched.push(run.id);
			},
			isLaunching: () => false,
			cancelQueued: (run, reason) => {
				run.status = "cancelled";
				run.finishedAt = Date.now();
				run.error ??= reason;
			},
			cancelPrepared: (run, fallbackReason) => {
				run.status = "cancelled";
				run.finishedAt = Date.now();
				run.error ??= fallbackReason;
				runs.set(run.id, run);
			},
		},
		notifications: {
			hasPlanWaiter: () => false,
			claimRunForWait: () => undefined,
			publishRunSettled: () => undefined,
			notifyRunWaiters: () => undefined,
			publishPlanSettled: (plan) => {
				if (plan.status !== "running") planSettled.push(`${plan.id}:${plan.status}`);
			},
			notifyPlanWaiters: (plan) => {
				if (plan.status === "running" || notifiedTerminalPlans.has(plan.id)) return;
				notifiedTerminalPlans.add(plan.id);
				terminalPlanNotifications.push(`plan.id:${plan.status}`);
			},
			notifyOperationalWarning: (message) => warnings.push(message),
			notifyWarning: () => undefined,
			persist: async () => undefined,
			refreshStatusWidget: () => undefined,
		},
		checkRoleEnabled: () => undefined,
		offerParentTakeover: async () => undefined,
	};
	const execution = createPlanExecution(ports);
	const specs: PlanStepSpec[] = [
		{ id: "a", task: "task a", cwd: "/tmp", provider: "p", model: "m", thinking: "off", handoff: "standalone", trusted: false, retries: 1 },
		{ id: "b", task: "task b", cwd: "/tmp", provider: "p", model: "m", thinking: "off", handoff: "standalone", trusted: false, dependsOn: ["a"] },
		{ id: "c", task: "task c", cwd: "/tmp", provider: "p", model: "m", thinking: "off", handoff: "standalone", trusted: false },
	];
	const built = buildPlan("plan-stop", specs, { policy: "stop" }, 1_000);
	assert.equal(built.ok, true);
	if (!built.ok) return;
	const plan = built.plan;
	plans.set(plan.id, plan);
	const retryable: WorkerFailureClassification = classifyWorkerFailure({
		status: "failed",
		error: "spawn EAGAIN: worker unavailable",
		failure: { phase: "startup", launchError: true, sawToolExecution: false },
	});

	await execution.launchReadySteps(plan);
	assert.deepEqual(
		plan.steps.map((s) => `${s.id}:${s.status}:${s.attempts}`),
		["a:running:1", "b:pending:0", "c:running:1"],
	);
	assert.equal(launched.length, 2);
	const a1 = runs.get(plan.steps[0]!.runIds[0]!)!;
	a1.status = "failed";
	a1.error = retryable.reason;
	await execution.advanceForRun(a1, retryable);
	assert.equal(plan.steps[0]!.status, "running");
	assert.equal(plan.steps[0]!.attempts, 2);
	assert.equal(plan.steps[0]!.runIds.length, 2);
	assert.equal(launched.filter((id) => id.startsWith("run-a-")).length, 2);
	assert.ok(warnings.some((message) => /retry 2\/2/.test(message)));

	const a2 = runs.get(plan.steps[0]!.runIds[1]!)!;
	a2.status = "failed";
	a2.error = retryable.reason;
	await execution.advanceForRun(a2, retryable);
	assert.equal(plan.status, "failed");
	assert.equal(plan.steps[0]!.status, "failed");
	assert.equal(plan.steps[0]!.attempts, 2);
	assert.equal(plan.steps[1]!.status, "cancelled");
	assert.deepEqual(plan.steps[1]!.runIds, []);
	assert.equal(plan.steps[2]!.status, "running");
	assert.equal(launched.filter((id) => id.startsWith("run-a-")).length, 2, "no third attempt past the cap");
	assert.equal(launched.some((id) => id.startsWith("run-b-")), false, "failed dependency never launches b");
	assert.equal(planSettled.includes("plan-stop:failed"), true);
	assert.equal(terminalPlanNotifications.length, 1);

	const cRun = runs.get(plan.steps[2]!.runIds[0]!)!;
	cRun.status = "completed";
	await execution.advanceForRun(cRun);
	assert.equal(plan.status, "failed");
	assert.equal(plan.steps[2]!.status, "completed");
	assert.equal(launched.length, 3, "no work launches after the stop policy failed the plan");
	assert.equal(terminalPlanNotifications.length, 1, "an already-resolved plan waiter is not notified again");
});

test("plan execution keeps continue branches, retries bounded, and cancels dependents transitively", async () => {
	const plans = new Map<string, PlanRecord>();
	const runs = new Map<string, RunRecord>();
	const launched: string[] = [];
	const terminalPlanNotifications: string[] = [];
	const notifiedTerminalPlans = new Set<string>();
	let counter = 0;
	const ports: PlanExecutionPorts = {
		isShuttingDown: () => false,
		getPlan: (id) => plans.get(id),
		listPlans: () => plans.values(),
		runs: {
			get: (id) => runs.get(id),
			values: () => runs.values(),
			build: (plan, step) =>
				makeRun(`run-${step.id}-${++counter}`, {
					planId: plan.id,
					stepId: step.id,
					attempt: step.attempts + 1,
				}),
			prepare: async () => undefined,
			start: async (run) => {
				runs.set(run.id, run);
				run.status = "running";
				run.startedAt = Date.now();
				launched.push(run.id);
			},
			isLaunching: () => false,
			cancelQueued: (run, reason) => {
				run.status = "cancelled";
				run.finishedAt = Date.now();
				run.error ??= reason;
			},
			cancelPrepared: (run, fallbackReason) => {
				run.status = "cancelled";
				run.finishedAt = Date.now();
				run.error ??= fallbackReason;
				runs.set(run.id, run);
			},
		},
		notifications: {
			hasPlanWaiter: () => false,
			claimRunForWait: () => undefined,
			publishRunSettled: () => undefined,
			notifyRunWaiters: () => undefined,
			publishPlanSettled: () => undefined,
			notifyPlanWaiters: (plan) => {
				if (plan.status === "running" || notifiedTerminalPlans.has(plan.id)) return;
				notifiedTerminalPlans.add(plan.id);
				terminalPlanNotifications.push(`plan.id:${plan.status}`);
			},
			notifyOperationalWarning: () => undefined,
			notifyWarning: () => undefined,
			persist: async () => undefined,
			refreshStatusWidget: () => undefined,
		},
		checkRoleEnabled: () => undefined,
		offerParentTakeover: async () => undefined,
	};
	const execution = createPlanExecution(ports);
	const specs: PlanStepSpec[] = [
		{ id: "a", task: "task a", cwd: "/tmp", provider: "p", model: "m", thinking: "off", handoff: "standalone", trusted: false, retries: 1 },
		{ id: "b", task: "task b", cwd: "/tmp", provider: "p", model: "m", thinking: "off", handoff: "standalone", trusted: false, dependsOn: ["a"] },
		{ id: "c", task: "task c", cwd: "/tmp", provider: "p", model: "m", thinking: "off", handoff: "standalone", trusted: false },
		{ id: "d", task: "task d", cwd: "/tmp", provider: "p", model: "m", thinking: "off", handoff: "standalone", trusted: false, dependsOn: ["b"] },
	];
	const built = buildPlan("plan-continue", specs, { policy: "continue" }, 1_000);
	assert.equal(built.ok, true);
	if (!built.ok) return;
	const plan = built.plan;
	plans.set(plan.id, plan);
	const retryable = classifyWorkerFailure({
		status: "failed",
		error: "spawn EAGAIN: worker unavailable",
		failure: { phase: "startup", launchError: true, sawToolExecution: false },
	});

	await execution.launchReadySteps(plan);
	const a1 = runs.get(plan.steps[0]!.runIds[0]!)!;
	a1.status = "failed";
	a1.error = retryable.reason;
	await execution.advanceForRun(a1, retryable);
	assert.equal(plan.steps[0]!.attempts, 2);
	const a2 = runs.get(plan.steps[0]!.runIds[1]!)!;
	a2.status = "failed";
	a2.error = retryable.reason;
	await execution.advanceForRun(a2, retryable);

	assert.equal(plan.status, "running");
	assert.equal(plan.steps[0]!.status, "failed");
	assert.equal(plan.steps[1]!.status, "cancelled");
	assert.equal(plan.steps[2]!.status, "running");
	assert.equal(plan.steps[3]!.status, "cancelled");
	assert.deepEqual(plan.steps[1]!.runIds, []);
	assert.deepEqual(plan.steps[3]!.runIds, []);
	assert.equal(launched.filter((id) => id.startsWith("run-a-")).length, 2);
	assert.equal(launched.some((id) => id.startsWith("run-b-") || id.startsWith("run-d-")), false);
	assert.equal(terminalPlanNotifications.length, 0, "plan waiters stay pending while c runs");

	const cRun = runs.get(plan.steps[2]!.runIds[0]!)!;
	cRun.status = "completed";
	await execution.advanceForRun(cRun);
	assert.equal(plan.status, "failed");
	assert.equal(plan.steps[2]!.status, "completed");
	assert.equal(terminalPlanNotifications.length, 1);
});

test("plan execution handles simultaneous dependency settlement with one eligible launch", async () => {
	const plans = new Map<string, PlanRecord>();
	const runs = new Map<string, RunRecord>();
	const launched: string[] = [];
	const persistEntered = deferred();
	const persistRelease = deferred();
	let blockPersist = false;
	let persistWaiters = 0;
	let counter = 0;
	const ports: PlanExecutionPorts = {
		isShuttingDown: () => false,
		getPlan: (id) => plans.get(id),
		listPlans: () => plans.values(),
		runs: {
			get: (id) => runs.get(id),
			values: () => runs.values(),
			build: (plan, step) =>
				makeRun(`run-${step.id}-${++counter}`, {
					planId: plan.id,
					stepId: step.id,
					attempt: step.attempts + 1,
				}),
			prepare: async () => undefined,
			start: async (run) => {
				runs.set(run.id, run);
				run.status = "running";
				run.startedAt = Date.now();
				launched.push(run.id);
			},
			isLaunching: () => false,
			cancelQueued: (run, reason) => {
				run.status = "cancelled";
				run.finishedAt = Date.now();
				run.error ??= reason;
			},
			cancelPrepared: (run, fallbackReason) => {
				run.status = "cancelled";
				run.finishedAt = Date.now();
				run.error ??= fallbackReason;
				runs.set(run.id, run);
			},
		},
		notifications: {
			hasPlanWaiter: () => false,
			claimRunForWait: () => undefined,
			publishRunSettled: () => undefined,
			notifyRunWaiters: () => undefined,
			publishPlanSettled: () => undefined,
			notifyPlanWaiters: () => undefined,
			notifyOperationalWarning: () => undefined,
			notifyWarning: () => undefined,
			persist: async () => {
				if (!blockPersist) return;
				persistWaiters += 1;
				if (persistWaiters === 2) persistEntered.resolve();
				await persistRelease.promise;
			},
			refreshStatusWidget: () => undefined,
		},
		checkRoleEnabled: () => undefined,
		offerParentTakeover: async () => undefined,
	};
	const execution = createPlanExecution(ports);
	const specs: PlanStepSpec[] = [
		{ id: "a", task: "task a", cwd: "/tmp", provider: "p", model: "m", thinking: "off", handoff: "standalone", trusted: false },
		{ id: "b", task: "task b", cwd: "/tmp", provider: "p", model: "m", thinking: "off", handoff: "standalone", trusted: false },
		{ id: "c", task: "task c", cwd: "/tmp", provider: "p", model: "m", thinking: "off", handoff: "standalone", trusted: false, dependsOn: ["a", "b"] },
	];
	const built = buildPlan("plan-join", specs, { policy: "continue" }, 1_000);
	assert.equal(built.ok, true);
	if (!built.ok) return;
	const plan = built.plan;
	plans.set(plan.id, plan);
	await execution.launchReadySteps(plan);
	const aRun = runs.get(plan.steps[0]!.runIds[0]!)!;
	const bRun = runs.get(plan.steps[1]!.runIds[0]!)!;
	aRun.status = "completed";
	bRun.status = "completed";
	blockPersist = true;
	const settleA = execution.advanceForRun(aRun);
	const settleB = execution.advanceForRun(bRun);
	await persistEntered.promise;
	assert.equal(launched.length, 2, "no step launches before both simultaneous settlements finish persisting");
	persistRelease.resolve();
	const [advanceA, advanceB] = await Promise.all([settleA, settleB]);
	assert.deepEqual(advanceA?.launch, []);
	assert.deepEqual(advanceB?.launch, ["c"]);
	assert.equal(plan.steps[2]!.status, "running");
	assert.equal(launched.filter((id) => id.startsWith("run-c-")).length, 1);
	assert.equal(launched.length, 3);

	blockPersist = false;
	const duplicate = await execution.advanceForRun(bRun);
	assert.equal(duplicate?.changed, false);
	assert.deepEqual(duplicate?.launch, []);
	assert.equal(launched.filter((id) => id.startsWith("run-c-")).length, 1, "duplicate settlement launches nothing");
});

test("plan execution reconciles loaded plans and launches the next eligible wave once", async () => {
	const plans = new Map<string, PlanRecord>();
	const runs = new Map<string, RunRecord>();
	const launched: string[] = [];
	let counter = 0;
	const ports: PlanExecutionPorts = {
		isShuttingDown: () => false,
		getPlan: (id) => plans.get(id),
		listPlans: () => plans.values(),
		runs: {
			get: (id) => runs.get(id),
			values: () => runs.values(),
			build: (plan, step) =>
				makeRun(`recon-${step.id}-${++counter}`, {
					planId: plan.id,
					stepId: step.id,
					attempt: step.attempts + 1,
				}),
			prepare: async () => undefined,
			start: async (run) => {
				runs.set(run.id, run);
				run.status = "running";
				run.startedAt = Date.now();
				launched.push(run.id);
			},
			isLaunching: () => false,
			cancelQueued: (run) => {
				run.status = "cancelled";
			},
			cancelPrepared: (run) => {
				run.status = "cancelled";
				runs.set(run.id, run);
			},
		},
		notifications: {
			hasPlanWaiter: () => false,
			claimRunForWait: () => undefined,
			publishRunSettled: () => undefined,
			notifyRunWaiters: () => undefined,
			publishPlanSettled: () => undefined,
			notifyPlanWaiters: () => undefined,
			notifyOperationalWarning: () => undefined,
			notifyWarning: () => undefined,
			persist: async () => undefined,
			refreshStatusWidget: () => undefined,
		},
		checkRoleEnabled: () => undefined,
		offerParentTakeover: async () => undefined,
	};
	const execution = createPlanExecution(ports);
	const specs: PlanStepSpec[] = [
		{ id: "a", task: "task a", cwd: "/tmp", provider: "p", model: "m", thinking: "off", handoff: "standalone", trusted: false },
		{ id: "b", task: "task b", cwd: "/tmp", provider: "p", model: "m", thinking: "off", handoff: "standalone", trusted: false, dependsOn: ["a"] },
		{ id: "c", task: "task c", cwd: "/tmp", provider: "p", model: "m", thinking: "off", handoff: "standalone", trusted: false, dependsOn: ["b"] },
	];
	const built = buildPlan("plan-reload", specs, { policy: "continue" }, 1_000);
	assert.equal(built.ok, true);
	if (!built.ok) return;
	const plan = built.plan;
	// The persisted plan says a is running; runs.json (newer) shows it completed.
	plan.steps[0]!.status = "running";
	plan.steps[0]!.attempts = 1;
	plan.steps[0]!.runIds = ["persisted-a"];
	runs.set("persisted-a", makeRun("persisted-a", { planId: plan.id, stepId: "a", status: "completed" }));
	plans.set(plan.id, plan);

	await execution.reconcileLoadedPlans();
	assert.equal(plan.steps[0]!.status, "completed");
	assert.equal(plan.steps[1]!.status, "running");
	assert.equal(plan.steps[2]!.status, "pending");
	assert.equal(launched.length, 1, "only the next eligible wave launches");
	assert.equal(launched[0]!.startsWith("recon-b-"), true);
	assert.equal(launched.some((id) => id.includes("-a-")), false, "completed work is not relaunched");
});

test("RPC worker transport adapter forwards launch options and returns a handle", async () => {
	const dir = await mkdtemp(path.join(tmpdir(), "subagent-transport-"));
	try {
		const spawned: { command: string; args: string[]; cwd: string; env: Record<string, string | undefined> }[] = [];
		const child = new FakeRpcChild();
		const transport = createRpcWorkerTransport({
			spawnRpc: (options) => {
				spawned.push(options);
				return child;
			},
			getCtx: () => undefined,
			isShuttingDown: () => false,
		});
		const handle = transport.start({
			runId: "transport-1",
			runDir: dir,
			command: "pi",
			args: ["--mode", "rpc"],
			cwd: dir,
			env: { PI_SUBAGENT_RPC: "1" },
			initialPrompt: "hello",
			handlers: {},
		});
		assert.equal(handle.runId, "transport-1");
		assert.equal(spawned.length, 1);
		assert.deepEqual(spawned[0], {
			command: "pi",
			args: ["--mode", "rpc"],
			cwd: dir,
			env: { PI_SUBAGENT_RPC: "1" },
		});
		child.exitWith(0);
	} finally {
		await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
});
