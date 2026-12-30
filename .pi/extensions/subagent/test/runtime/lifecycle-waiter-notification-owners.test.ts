// Unit tests for the SUB-10 waiter and notification owners.
//
// Pins that the owners observe lifecycle transitions without mutating
// RunRecord.status: waiter registration/resolution/abort/timeout/end semantics,
// delivery claim ownership, duplicate notification suppression, pending turn
// delivery, review entries, operational warning dedup and announcement dedup.

import assert from "node:assert/strict";
import { test } from "node:test";

import type { RunRecord } from "../../domain/run.ts";
import type { PlanRecord } from "../../plan.ts";
import { ORCHESTRATION_EVENTS } from "../../../orchestrator/events.ts";
import {
	createNotificationOwner,
	REVIEW_RESULT_ENTRY_TYPE,
	type NotificationOwnerOptions,
} from "../../notifications.ts";
import { createNotificationView } from "../../presentation/notification-view.ts";
import { createWaiterOwner, type WaiterDelivery } from "../../waiters.ts";

function makeRun(overrides: Partial<RunRecord> = {}): RunRecord {
	const id = overrides.id ?? "run-1";
	return {
		id,
		task: "owner test run",
		cwd: "/workspace",
		provider: "example",
		model: "model",
		thinking: "medium",
		tmuxSession: `pi-agent-${id}`,
		tmuxTarget: `pi-agent-${id}:0.0`,
		attachCommand: "",
		runDir: `/tmp/runs/${id}`,
		resultPath: `/tmp/runs/${id}/result.json`,
		trusted: false,
		status: "running",
		deliveryState: "unconsumed",
		createdAt: 1,
		startedAt: 1,
		...overrides,
	};
}

function makePlan(overrides: Partial<PlanRecord> = {}): PlanRecord {
	return {
		id: "plan-1",
		status: "running",
		policy: "stop",
		createdAt: 1,
		steps: [
			{
				id: "step-1",
				task: "first",
				cwd: "/workspace",
				provider: "example",
				model: "model",
				thinking: "medium",
				handoff: "standalone",
				trusted: false,
				status: "running",
				dependsOn: [],
				runIds: [],
				attempts: 1,
				retries: 0,
			},
		],
		...overrides,
	};
}

function makeDeliveryStub(): {
	delivery: WaiterDelivery;
	calls: Array<{ method: string; runId?: string; planId?: string; stillHeld?: boolean }>;
} {
	const calls: Array<{ method: string; runId?: string; planId?: string; stillHeld?: boolean }> = [];
	const delivery: WaiterDelivery = {
		claimRunForWait(run) {
			calls.push({ method: "claimRun", runId: run.id });
			if ((run.deliveryState ?? "unconsumed") === "unconsumed") run.deliveryState = "wait_claimed";
		},
		claimPlanForWait(plan) {
			calls.push({ method: "claimPlan", planId: plan.id });
		},
		releaseUnsettledClaim(run, stillHeld) {
			calls.push({ method: "releaseUnsettled", runId: run.id, stillHeld });
		},
		releaseSettledClaimOnAbort(run, stillHeld) {
			calls.push({ method: "releaseSettledOnAbort", runId: run.id, stillHeld });
		},
	};
	return { delivery, calls };
}

test("waiter owner resolves overlapping run waiters once and releases holds on abort, timeout and end", async () => {
	const runs = new Map<string, RunRecord>();
	const { delivery, calls } = makeDeliveryStub();
	const owner = createWaiterOwner({
		delivery,
		isWaitComplete: (run) => run.status === "completed" || run.status === "failed" || run.status === "cancelled" || run.status === "interrupted",
		getRun: (id) => runs.get(id),
		getRuns: () => runs.values(),
		formatRunsAbortMessage: (targets) => `aborted runs: ${targets.map((run) => run.id).join(",")}`,
		formatPlanAbortMessage: (plan) => `aborted plan: ${plan.id}`,
	});

	const runA = makeRun({ id: "run-a", status: "running" });
	runs.set(runA.id, runA);
	const waitOne = owner.waitForRunsSettled([runA], 5_000, undefined);
	const waitTwo = owner.waitForRunsSettled([runA], 5_000, undefined);
	assert.equal(owner.hasRunWaiter(runA.id), true);
	assert.equal(runA.deliveryState, "wait_claimed");
	assert.equal(runA.status, "running", "waiting never mutates run status");

	runA.status = "completed";
	owner.notifyRunWaiters(runA);
	owner.notifyRunWaiters(runA);
	const [one, two] = await Promise.all([waitOne, waitTwo]);
	assert.deepEqual(one, { timedOut: false, ended: false });
	assert.deepEqual(two, { timedOut: false, ended: false });
	assert.equal(owner.hasRunWaiter(runA.id), false);
	assert.equal(runA.status, "completed");
	const releaseCallsAfterNotify = calls.filter((call) => call.method === "releaseUnsettled" && call.runId === runA.id);
	assert.equal(releaseCallsAfterNotify.length, 2, "each waiter released its own claim during cleanup");
	assert.ok(releaseCallsAfterNotify.every((call) => call.stillHeld === false));

	// Aborting one overlapping waiter keeps the other waiter holding the run.
	const runB = makeRun({ id: "run-b", status: "running" });
	runs.set(runB.id, runB);
	const controller = new AbortController();
	const aborted = owner.waitForRunsSettled([runB], 5_000, controller.signal);
	const abortedOutcome = aborted.then(
		() => undefined,
		(error: unknown) => error,
	);
	const surviving = owner.waitForRunsSettled([runB], 5_000, undefined);
	controller.abort();
	const abortError = await abortedOutcome;
	assert.ok(abortError instanceof Error);
	assert.equal(abortError.message, "aborted runs: run-b");
	const abortedReleases = calls.filter(
		(call) => call.runId === runB.id && (call.method === "releaseUnsettled" || call.method === "releaseSettledOnAbort"),
	);
	assert.ok(
		abortedReleases.some((call) => call.method === "releaseUnsettled" && call.stillHeld === true),
		"the surviving waiter still holds the claim",
	);
	assert.ok(
		abortedReleases.some((call) => call.method === "releaseSettledOnAbort" && call.stillHeld === true),
		"an abort does not release a settled claim another waiter still holds",
	);
	assert.equal(owner.hasRunWaiter(runB.id), true);
	runB.status = "completed";
	owner.notifyRunWaiters(runB);
	assert.deepEqual(await surviving, { timedOut: false, ended: false });

	// Timeout returns without a transition and releases its hold.
	const runC = makeRun({ id: "run-c", status: "running" });
	runs.set(runC.id, runC);
	const timedOut = await owner.waitForRunsSettled([runC], 0, undefined);
	assert.deepEqual(timedOut, { timedOut: true, ended: false });
	assert.equal(owner.hasRunWaiter(runC.id), false);
	assert.ok(calls.some((call) => call.method === "releaseUnsettled" && call.runId === runC.id && call.stillHeld === false));

	// Session end releases pending waiters as ended, never settled.
	const runD = makeRun({ id: "run-d", status: "running" });
	runs.set(runD.id, runD);
	const ending = owner.waitForRunsSettled([runD], 5_000, undefined);
	owner.endAllWaiters();
	assert.deepEqual(await ending, { timedOut: false, ended: true });
	assert.equal(owner.hasRunWaiter(runD.id), false);
	assert.equal(runD.status, "running", "session end observer does not mutate run status");
});

test("waiter owner holds plan waiters until terminal, supports overlap, abort and end", async () => {
	const runs = new Map<string, RunRecord>();
	const { delivery } = makeDeliveryStub();
	const owner = createWaiterOwner({
		delivery,
		isWaitComplete: (run) => run.status === "completed" || run.status === "failed" || run.status === "cancelled" || run.status === "interrupted",
		getRun: (id) => runs.get(id),
		getRuns: () => runs.values(),
		formatRunsAbortMessage: (targets) => `aborted runs: ${targets.map((run) => run.id).join(",")}`,
		formatPlanAbortMessage: (plan) => `aborted plan: ${plan.id}`,
	});
	const run = makeRun({ id: "plan-run", status: "running", planId: "plan-1", stepId: "step-1" });
	runs.set(run.id, run);
	const plan = makePlan();
	plan.steps[0]!.runIds.push(run.id);

	let resolved = 0;
	const waitA = owner.waitForPlanSettled(plan, 5_000, undefined).then((result) => {
		resolved += 1;
		return result;
	});
	const waitB = owner.waitForPlanSettled(plan, 5_000, undefined).then((result) => {
		resolved += 1;
		return result;
	});
	assert.equal(owner.hasPlanWaiter(plan.id), true);
	owner.notifyPlanWaiters(plan);
	await Promise.resolve();
	assert.equal(resolved, 0, "a running plan never wakes its waiters");

	plan.status = "completed";
	owner.notifyPlanWaiters(plan);
	owner.notifyPlanWaiters(plan);
	const [a, b] = await Promise.all([waitA, waitB]);
	assert.deepEqual(a, { timedOut: false, ended: false });
	assert.deepEqual(b, { timedOut: false, ended: false });
	assert.equal(resolved, 2);
	assert.equal(owner.hasPlanWaiter(plan.id), false);
	assert.equal(plan.status, "completed");
	assert.equal(run.status, "running", "plan waiter observation does not mutate run status");

	// Abort reports the plan message while the plan remains running.
	plan.status = "running";
	const controller = new AbortController();
	const aborted = owner.waitForPlanSettled(plan, 5_000, controller.signal);
	const abortedOutcome = aborted.then(
		() => undefined,
		(error: unknown) => error,
	);
	controller.abort();
	const abortError = await abortedOutcome;
	assert.ok(abortError instanceof Error);
	assert.equal(abortError.message, "aborted plan: plan-1");
	assert.equal(owner.hasPlanWaiter(plan.id), false);

	// End of session releases a pending plan waiter as ended.
	const ending = owner.waitForPlanSettled(plan, 5_000, undefined);
	owner.endAllWaiters();
	assert.deepEqual(await ending, { timedOut: false, ended: true });
	assert.equal(owner.hasPlanWaiter(plan.id), false);
});

function createNotificationHarness(overrides: Partial<NotificationOwnerOptions> = {}) {
	const runs = new Map<string, RunRecord>();
	const emitted: Array<{ channel: string; data: Record<string, unknown> }> = [];
	const messages: Array<{ message: Record<string, unknown>; options: Record<string, unknown> | undefined }> = [];
	const appended: Array<{ customType: string; data: unknown }> = [];
	const warnings: Array<{ message: string; type: string | undefined }> = [];
	const state = {
		shuttingDown: false,
		claimWake: false,
		persistCount: 0,
		refreshCount: 0,
		sessionContext: undefined as { ui?: { notify?: (message: string, type?: string) => void } } | undefined,
	};
	const options: NotificationOwnerOptions = {
		pi: {
			events: {
				emit: (channel: string, data: Record<string, unknown>) => {
					emitted.push({ channel, data });
					if (state.claimWake) (data.claimWake as (() => void) | undefined)?.();
				},
			},
		} as never,
		notifyOnCompletion: true,
		getRuns: () => runs,
		persist: async () => {
			state.persistCount += 1;
		},
		refreshStatusWidget: () => {
			state.refreshCount += 1;
		},
		isShuttingDown: () => state.shuttingDown,
		isWaitComplete: (run) =>
			run.status === "completed" || run.status === "failed" || run.status === "cancelled" || run.status === "interrupted",
		getSessionContext: () => state.sessionContext,
		sanitizeText: (value) => value,
		notificationView: createNotificationView({ reportSummaryDigestChars: 40 }),
		sendMessage: (message, messageOptions) => {
			messages.push({ message, options: messageOptions });
		},
		appendEntry: (customType, data) => {
			appended.push({ customType, data });
		},
		...overrides,
	};
	const owner = createNotificationOwner(options);
	return { owner, runs, emitted, messages, appended, warnings, state };
}

test("notification owner owns wait delivery claims, abort release and consumption without mutating run status", async () => {
	const { owner, runs, emitted, messages } = createNotificationHarness();
	const run = makeRun({ id: "claim-run", status: "running" });
	runs.set(run.id, run);

	owner.claimRunForWait(run);
	assert.equal(run.deliveryState, "wait_claimed");
	owner.claimRunForWait(run);
	assert.equal(run.deliveryState, "wait_claimed");
	owner.releaseUnsettledClaim(run, true);
	assert.equal(run.deliveryState, "wait_claimed");
	owner.releaseUnsettledClaim(run, false);
	assert.equal(run.deliveryState, "unconsumed", "a running run's unsettled claim is released only with no waiter");
	assert.equal(owner.consumeSettledRun(run), false, "a running run is not consumed");

	owner.claimRunForWait(run);
	owner.resetWaitClaim(run);
	assert.equal(run.deliveryState, "unconsumed", "reload resets stale wait_claimed");
	assert.equal(owner.consumeSettledRun(run), false);

	run.status = "completed";
	owner.claimRunForWait(run);
	assert.equal(owner.consumeSettledRun(run), true);
	assert.equal(run.deliveryState, "consumed");
	assert.equal(owner.consumeSettledRun(run), false);
	assert.equal(run.status, "completed", "delivery bookkeeping never mutates run status");

	const abortRun = makeRun({ id: "settled-abort", status: "completed" });
	runs.set(abortRun.id, abortRun);
	owner.claimRunForWait(abortRun);
	owner.releaseSettledClaimOnAbort(abortRun, true);
	assert.equal(abortRun.deliveryState, "wait_claimed");
	owner.releaseSettledClaimOnAbort(abortRun, false);
	await new Promise<void>((resolve) => setImmediate(resolve));
	assert.equal(abortRun.deliveryState, "consumed", "an unheld settled claim aborts into one completion notification");
	assert.equal(messages.length, 1);
	assert.equal(abortRun.status, "completed");

	const planRunA = makeRun({ id: "plan-run-a", status: "running", planId: "plan-1", stepId: "step-1" });
	const planRunB = makeRun({ id: "plan-run-b", status: "running", planId: "plan-1", stepId: "step-2" });
	runs.set(planRunA.id, planRunA);
	runs.set(planRunB.id, planRunB);
	const plan = makePlan({ id: "plan-1", steps: [{ ...makePlan().steps[0]!, runIds: [planRunA.id] }] });
	owner.claimPlanForWait(plan);
	assert.equal(planRunA.deliveryState, "wait_claimed");
	assert.equal(planRunB.deliveryState, "wait_claimed", "plan wait claims runs by step id and planId");
	assert.equal(planRunA.status, "running");
	assert.equal(planRunB.status, "running");
	assert.equal(emitted.length, 0);
});

test("notification owner dedups completion delivery, pending turn flushes, review entries and operational warnings", async () => {
	const { owner, runs, messages, appended, warnings, state } = createNotificationHarness();
	const run = makeRun({ id: "notify-run", status: "completed" });
	runs.set(run.id, run);

	state.sessionContext = {
		ui: {
			notify: (message, type) => {
				warnings.push({ message, type });
			},
		},
	};
	owner.notifyOperationalWarning("  same   warning ");
	owner.notifyOperationalWarning("same warning");
	assert.equal(warnings.length, 1, "identical operational warnings are deduplicated");
	owner.clearOperationalWarnings();
	owner.notifyOperationalWarning("same warning");
	assert.equal(warnings.length, 2, "session start clears warning suppression");

	owner.setAgentBusy(true);
	await owner.notifyCompletion(run);
	await owner.notifyCompletion(run);
	assert.equal(messages.length, 0, "active parent turn defers the message");
	assert.equal(run.deliveryState, "unconsumed", "a deferred completion is not consumed yet");
	assert.equal(state.persistCount, 0);
	owner.setAgentBusy(false);
	await owner.flushPendingNotifications();
	assert.equal(messages.length, 1, "duplicate pending ids flush once");
	assert.equal(run.deliveryState, "consumed");
	assert.equal(state.persistCount, 1);
	assert.equal(messages[0]?.options?.deliverAs, "nextTurn");
	assert.equal(messages[0]?.options?.triggerTurn, false);
	await owner.flushPendingNotifications();
	await owner.notifyCompletion(run);
	assert.equal(messages.length, 1, "a consumed run is never notified again");

	const wakeRun = makeRun({ id: "wake-run", status: "completed" });
	runs.set(wakeRun.id, wakeRun);
	const beforeRefresh = state.refreshCount;
	await owner.notifyCompletion(wakeRun, { wakeClaimed: true });
	assert.equal(messages.length, 1, "a claimed wake consumes without a duplicate result message");
	assert.equal(wakeRun.deliveryState, "consumed");
	assert.equal(state.refreshCount, beforeRefresh + 1);

	const reviewRun = makeRun({ id: "review-run", status: "completed", source: "review-command" });
	runs.set(reviewRun.id, reviewRun);
	await owner.notifyCompletion(reviewRun);
	assert.equal(reviewRun.deliveryState, "consumed");
	assert.equal(messages.length, 1, "review-command does not send a result message");
	assert.equal(appended.length, 1);
	assert.equal(appended[0]?.customType, REVIEW_RESULT_ENTRY_TYPE);
	assert.equal((appended[0]?.data as Record<string, unknown>).id, reviewRun.id);

	const quietRun = makeRun({ id: "quiet-run", status: "completed" });
	runs.set(quietRun.id, quietRun);
	state.shuttingDown = true;
	await owner.notifyCompletion(quietRun);
	assert.equal(quietRun.deliveryState, "unconsumed", "shutdown suppresses delivery before mutating the claim");
	state.shuttingDown = false;

	for (let index = 0; index < 20; index += 1) owner.notifyOperationalWarning(`unique warning ${index}`);
	assert.ok(warnings.length <= 18, "operational warning suppression is bounded");
	assert.equal(run.status, "completed", "notification delivery never mutates run status");
	assert.equal(reviewRun.status, "completed");
	assert.equal(quietRun.status, "completed");
});

test("notification owner publishes the captured review change key on run started", () => {
	const { owner, emitted } = createNotificationHarness();
	const run = makeRun({
		id: "review-pinned-run",
		status: "queued",
		source: "review-command",
		reviewChangeKey: "pinned-change-key",
	});
	owner.publishRunStarted(run);
	const runStarted = emitted.filter((event) => event.channel === ORCHESTRATION_EVENTS.runStarted);
	assert.equal(runStarted.length, 1);
	assert.equal(
		(runStarted[0]?.data as { reviewChangeKey?: string }).reviewChangeKey,
		"pinned-change-key",
		"run-started must carry the dispatch-time change key",
	);
});

test("notification owner dedups settlement announcements, snapshots and resets a run announcement", () => {
	const { owner, runs, emitted, state } = createNotificationHarness();
	const completed = makeRun({ id: "announced-run", status: "completed", finishedAt: 20 });
	const running = makeRun({ id: "live-run", status: "running" });
	const queued = makeRun({ id: "queued-run", status: "queued" });
	const interrupted = makeRun({ id: "interrupted-run", status: "interrupted" });
	for (const run of [completed, running, queued, interrupted]) runs.set(run.id, run);

	assert.equal(owner.publishRunSettled(completed), false);
	assert.equal(owner.publishRunSettled(completed), false);
	const runSettled = emitted.filter((event) => event.channel === ORCHESTRATION_EVENTS.runSettled);
	assert.equal(runSettled.length, 1);
	assert.equal(runSettled[0]?.data.runId, completed.id);
	assert.equal(runSettled[0]?.data.status, "completed");
	assert.equal(owner.publishRunSettled(running), false, "a non-terminal run is never announced as settled");
	assert.equal(emitted.filter((event) => event.channel === ORCHESTRATION_EVENTS.runSettled).length, 1);

	owner.resetRunAnnouncement(completed.id);
	state.claimWake = true;
	assert.equal(owner.publishRunSettled(completed), true, "a successful resume reset lets the later settlement announce and claim its wake");
	assert.equal(emitted.filter((event) => event.channel === ORCHESTRATION_EVENTS.runSettled).length, 2);
	state.claimWake = false;
	assert.equal(completed.status, "completed");

	const plan = makePlan({ id: "announce-plan", status: "running" });
	owner.publishPlanSettled(plan);
	assert.equal(emitted.filter((event) => event.channel === ORCHESTRATION_EVENTS.planSettled).length, 0);
	plan.status = "completed";
	owner.publishPlanSettled(plan);
	owner.publishPlanSettled(plan);
	const planSettled = emitted.filter((event) => event.channel === ORCHESTRATION_EVENTS.planSettled);
	assert.equal(planSettled.length, 1);
	assert.equal(planSettled[0]?.data.planId, plan.id);
	assert.equal(plan.status, "completed");

	owner.publishRunStarted(queued);
	const runStarted = emitted.filter((event) => event.channel === ORCHESTRATION_EVENTS.runStarted);
	assert.equal(runStarted.length, 1);
	assert.equal(runStarted[0]?.data.status, "queued");
	owner.publishRunsSnapshot();
	const snapshots = emitted.filter((event) => event.channel === ORCHESTRATION_EVENTS.runsSnapshot);
	assert.equal(snapshots.length, 1);
	const live = snapshots[0]?.data.runs as Array<{ runId: string; status: string }>;
	assert.deepEqual(
		live.map((entry) => [entry.runId, entry.status]),
		[
			[running.id, "running"],
			[queued.id, "queued"],
		],
		"interrupted runs are wait-complete and never published as live",
	);
	const known = snapshots[0]?.data.knownRuns as Array<{ runId: string }>;
	assert.ok(known.some((entry) => entry.runId === interrupted.id));
	assert.equal(interrupted.status, "interrupted", "announcement observation never mutates run status");
	assert.equal(running.status, "running");
});
