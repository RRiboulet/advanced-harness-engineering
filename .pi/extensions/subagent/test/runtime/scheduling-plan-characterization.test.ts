// SUB-11 pre-extraction characterization for scheduling and plan execution.
//
// These cases drive the real extension factory over the deterministic fake-RPC
// harness. They pin queue capacity, cancellation during admission, simultaneous
// slot release, per-attempt launch counts, both failure policies with failed
// dependencies and bounded retries, and plan wait behavior BEFORE scheduling
// and plan execution are extracted into their own owners.

import assert from "node:assert/strict";
import { test } from "node:test";

import type { RunRecord } from "../../index.ts";
import type { PlanRecord } from "../../plan.ts";
import { createHarness, type Harness } from "../support/lifecycle-harness.ts";
import { waitFor, withTempAgentDir } from "../helpers.ts";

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

async function withDeadline<T>(promise: Promise<T>, label: string): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			promise,
			new Promise<T>((_resolve, reject) => {
				timer = setTimeout(() => reject(new Error(`Timed out waiting for ${label}`)), 10_000);
			}),
		]);
	} finally {
		if (timer) clearTimeout(timer);
	}
}

async function callPlan(
	h: Harness,
	tasks: Record<string, unknown>[],
	options: Record<string, unknown> = {},
): Promise<{ plan: PlanRecord; runs: RunRecord[] }> {
	const result = await h.call("subagent", { tasks, ...options });
	return {
		plan: result.details.plan as unknown as PlanRecord,
		runs: result.details.runs as unknown as RunRecord[],
	};
}

async function waitForPlan(
	h: Harness,
	predicate: (plan: PlanRecord) => boolean,
	label: string,
): Promise<PlanRecord> {
	let found: PlanRecord | undefined;
	await waitFor(async () => {
		const plans = await h.readPlans();
		const plan = plans[0];
		if (!plan || !predicate(plan)) return false;
		found = plan;
		return true;
	});
	assert.ok(found, label);
	return found;
}

function step(plan: PlanRecord, id: string) {
	const found = plan.steps.find((candidate) => candidate.id === id);
	assert.ok(found, `plan has no step ${id}`);
	return found;
}

async function readStepRun(h: Harness, stepId: string, status?: string): Promise<RunRecord> {
	let found: RunRecord | undefined;
	await waitFor(async () => {
		const runs = await h.readRuns();
		found = runs.find((run) => run.stepId === stepId && (status === undefined || run.status === status));
		return Boolean(found);
	});
	assert.ok(found, `no run for step ${stepId}${status ? ` in status ${status}` : ""}`);
	return found;
}

function finishFakeChild(h: Harness, runId: string, output = "ok"): void {
	const child = h.rpcChildren.get(runId);
	assert.ok(child, `missing fake child for ${runId}`);
	const assistant = {
		role: "assistant",
		content: [{ type: "text", text: output }],
		stopReason: "stop",
	};
	child.emitRecord({ type: "agent_end", willRetry: false, messages: [assistant] });
	child.emitRecord({ type: "agent_settled" });
	child.exitWith(0);
}

test("saturated launches admit only capacity, cancel without orphan workers, and leave no slot leak", async () => {
	await withTempAgentDir(async () => {
		const h = await createHarness({ maxConcurrent: "2" });
		try {
			const run1 = (await h.call("subagent", { task: "run 1" })).details as unknown as RunRecord;
			const run2 = (await h.call("subagent", { task: "run 2" })).details as unknown as RunRecord;
			const run3 = (await h.call("subagent", { task: "run 3" })).details as unknown as RunRecord;
			const run4 = (await h.call("subagent", { task: "run 4" })).details as unknown as RunRecord;
			const run5 = (await h.call("subagent", { task: "run 5" })).details as unknown as RunRecord;

			let runs = await h.readRuns();
			assert.equal(runs.filter((run) => run.status === "running").length, 2, "exactly maxConcurrent runs are active");
			assert.equal(runs.filter((run) => run.status === "queued").length, 3, "additional runs stay queued");
			assert.equal(h.spawnedRpc.length, 2, "queued runs spawn no workers");
			assert.deepEqual(
				h.spawnedRpc.map((entry) => entry.runId),
				[run1.id, run2.id],
			);

			await h.call("subagent_cancel", { id: run3.id });
			runs = await h.readRuns();
			assert.equal(runs.find((run) => run.id === run3.id)?.status, "cancelled");
			assert.equal(
				h.spawnedRpc.some((entry) => entry.runId === run3.id),
				false,
				"cancelling a queued run never spawns its worker",
			);

			await h.call("subagent_cancel", { id: run1.id });
			await waitFor(async () => (await h.readRuns()).find((run) => run.id === run4.id)?.status === "running");
			runs = await h.readRuns();
			assert.equal(runs.filter((run) => run.status === "running").length, 2, "cancel releases exactly one slot");
			assert.equal(runs.find((run) => run.id === run5.id)?.status, "queued");
			assert.equal(h.spawnedRpc.length, 3);
			assert.deepEqual(h.spawnedRpc.map((entry) => entry.runId), [run1.id, run2.id, run4.id]);

			// Release both occupied slots together: only the remaining queued run starts, once.
			finishFakeChild(h, run2.id, "run 2 done");
			finishFakeChild(h, run4.id, "run 4 done");
			await waitFor(async () => (await h.readRuns()).find((run) => run.id === run5.id)?.status === "running");
			runs = await h.readRuns();
			assert.equal(runs.filter((run) => run.status === "running").length, 1);
			assert.equal(h.spawnedRpc.length, 4);
			assert.equal(h.spawnedRpc.filter((entry) => entry.runId === run5.id).length, 1);

			await h.completeRun(run5, { output: "run 5 done" });
			await waitFor(async () => {
				const current = await h.readRuns();
				return (
					current.find((run) => run.id === run2.id)?.status === "completed" &&
					current.find((run) => run.id === run4.id)?.status === "completed" &&
					current.find((run) => run.id === run5.id)?.status === "completed"
				);
			});

			const spawnedIds = h.spawnedRpc.map((entry) => entry.runId);
			assert.equal(new Set(spawnedIds).size, spawnedIds.length, "no run spawns more than one worker");
			assert.equal(spawnedIds.includes(run3.id), false);
			runs = await h.readRuns();
			assert.equal(runs.filter((run) => run.status === "running").length, 0, "no slot leaks after completion");
		} finally {
			await h.shutdown();
		}
		assert.ok(
			h.spawnedRpc.every(({ child }) => child.killed || child.exitCode !== null),
			"every test-owned worker was killed or exited",
		);
	});
});

test("simultaneous release starts only eligible plan work and each step once per attempt", async () => {
	const entered = deferred();
	const release = deferred();
	const gatedRuns = new Set<string>();

	await withTempAgentDir(async () => {
		const h = await createHarness({
			maxConcurrent: "2",
			extensionDeps: {
				captureRunUsage: async (run) => {
					if (run.stepId !== "a" && run.stepId !== "b") return;
					if (gatedRuns.has(run.id)) return;
					gatedRuns.add(run.id);
					if (gatedRuns.size === 2) entered.resolve();
					await release.promise;
				},
			},
		});
		try {
			const { plan } = await callPlan(h, [
				{ id: "a", task: "task a" },
				{ id: "b", task: "task b" },
				{ id: "c", task: "task c", dependsOn: ["a"] },
				{ id: "d", task: "task d", dependsOn: ["c"] },
			]);
			const runA = await readStepRun(h, "a", "running");
			const runB = await readStepRun(h, "b", "running");
			assert.equal((await h.readRuns()).filter((run) => run.stepId).length, 2, "only dependency-free steps launch");

			let waitResolved = false;
			const waitCall = h.call("subagent_wait", { plan: plan.id, timeoutMs: 10_000 });
			void waitCall.then(() => {
				waitResolved = true;
			});

			// Hold both settlements at usage capture so the two slots are released together.
			finishFakeChild(h, runA.id, "a done");
			finishFakeChild(h, runB.id, "b done");
			await withDeadline(entered.promise, "both plan settlements to enter usage capture");
			assert.equal(waitResolved, false, "plan wait stays pending while the plan is still running");
			release.resolve();

			await waitForPlan(
				h,
				(candidate) =>
					step(candidate, "a").status === "completed" &&
					step(candidate, "b").status === "completed" &&
					step(candidate, "c").status === "running",
				"eligible dependent c never started after simultaneous release",
			);
			const afterRelease = await waitForPlan(h, (candidate) => step(candidate, "c").status === "running", "c never ran");
			assert.equal(step(afterRelease, "d").status, "pending", "d waits for c, not just a");
			assert.equal(
				(await h.readRuns()).filter((run) => run.stepId === "c").length,
				1,
				"c starts exactly once after the join condition becomes true",
			);
			assert.equal(waitResolved, false, "plan wait still waits for the remaining wave");

			const runC = await readStepRun(h, "c", "running");
			await h.completeRun(runC, { output: "c done" });
			const runD = await readStepRun(h, "d", "running");
			await h.completeRun(runD, { output: "d done" });
			const finished = await withDeadline(waitCall, "plan wait to resolve");
			assert.match(finished.text, new RegExp(`Plan ${plan.id} finished: completed\\.`));
			assert.equal(waitResolved, true);

			const runs = await h.readRuns();
			const stepIds = runs.filter((run) => run.stepId).map((run) => run.stepId);
			assert.deepEqual(
				stepIds.sort(),
				["a", "b", "c", "d"],
				"each eligible step has one attempt and no duplicate run",
			);
			assert.deepEqual(step(afterRelease, "d").runIds.length, 0, "d had no run before c completed");
			const spawnedIds = h.spawnedRpc.map((entry) => entry.runId);
			assert.equal(new Set(spawnedIds).size, spawnedIds.length);
		} finally {
			release.resolve();
			await h.shutdown();
		}
	});
});

test("stop policy with a failed dependency retries within the bound and starts nothing further", async () => {
	await withTempAgentDir(async () => {
		const h = await createHarness({ maxConcurrent: "2" });
		try {
			await callPlan(
				h,
				[
					{ id: "a", task: "task a", retries: 1 },
					{ id: "b", task: "task b", dependsOn: ["a"] },
					{ id: "c", task: "task c" },
				],
				{ failurePolicy: "stop" },
			);
			const firstA = await readStepRun(h, "a", "running");
			const runC = await readStepRun(h, "c", "running");
			assert.equal((await h.readRuns()).some((run) => run.stepId === "b"), false, "b waits on a");

			await h.failRun(firstA);
			const retried = await waitForPlan(
				h,
				(candidate) => step(candidate, "a").runIds.length === 2 && step(candidate, "a").status === "running",
				"a never retried once",
			);
			const secondRunId = step(retried, "a").runIds[1];
			assert.notEqual(secondRunId, firstA.id);
			const secondA = await readStepRun(h, "a", "running");

			await h.failRun(secondA);
			const stopped = await waitForPlan(h, (candidate) => candidate.status === "failed", "stop plan never failed");
			assert.equal(step(stopped, "a").status, "failed");
			assert.equal(step(stopped, "a").attempts, 2);
			assert.equal(step(stopped, "b").status, "cancelled");
			assert.deepEqual(step(stopped, "b").runIds, []);
			assert.equal(step(stopped, "c").status, "running", "an already-running sibling is left alone");

			await h.completeRun(runC, { output: "c done" });
			const finalPlan = await waitForPlan(
				h,
				(candidate) => step(candidate, "c").status === "completed",
				"c never completed",
			);
			assert.equal(finalPlan.status, "failed", "stop plan stays failed after the live sibling finishes");

			const runs = await h.readRuns();
			const aRuns = runs.filter((run) => run.stepId === "a");
			assert.equal(aRuns.length, 2, "retry cap bounds a to two attempts");
			assert.equal(new Set(aRuns.map((run) => run.id)).size, 2);
			assert.equal(runs.some((run) => run.stepId === "b"), false, "failed dependency never launches b");
			assert.equal(runs.filter((run) => run.stepId === "c").length, 1);
			assert.equal(h.spawnedRpc.filter((entry) => entry.runId === firstA.id).length, 1);
			assert.equal(h.spawnedRpc.filter((entry) => entry.runId === secondRunId).length, 1);
		} finally {
			await h.shutdown();
		}
	});
});

test("continue policy retries a bounded step, cancels transitive dependents, and keeps independent work", async () => {
	await withTempAgentDir(async () => {
		const h = await createHarness({ maxConcurrent: "2" });
		try {
			const { plan } = await callPlan(
				h,
				[
					{ id: "a", task: "task a", retries: 1 },
					{ id: "b", task: "task b", dependsOn: ["a"] },
					{ id: "c", task: "task c" },
					{ id: "d", task: "task d", dependsOn: ["b"] },
				],
				{ failurePolicy: "continue" },
			);
			const firstA = await readStepRun(h, "a", "running");
			const runC = await readStepRun(h, "c", "running");

			await h.failRun(firstA);
			const retried = await waitForPlan(
				h,
				(candidate) => step(candidate, "a").runIds.length === 2 && step(candidate, "a").status === "running",
				"a never retried once",
			);
			const secondRunId = step(retried, "a").runIds[1];
			const secondA = await readStepRun(h, "a", "running");

			let waitResolved = false;
			const waitCall = h.call("subagent_wait", { plan: plan.id, timeoutMs: 10_000 });
			void waitCall.then(() => {
				waitResolved = true;
			});

			await h.failRun(secondA);
			const continuing = await waitForPlan(
				h,
				(candidate) =>
					step(candidate, "a").status === "failed" &&
					step(candidate, "b").status === "cancelled" &&
					step(candidate, "d").status === "cancelled",
				"continue plan did not cancel failed dependency's dependents",
			);
			assert.equal(continuing.status, "running", "independent branch keeps the plan alive");
			assert.equal(step(continuing, "c").status, "running");
			assert.equal(waitResolved, false, "plan wait remains pending while independent work runs");

			await h.completeRun(runC, { output: "c done" });
			const finished = await waitForPlan(h, (candidate) => candidate.status === "failed", "continue plan never failed");
			assert.equal(step(finished, "c").status, "completed");
			assert.match((await withDeadline(waitCall, "continue plan wait")).text, /Plan .* finished: failed\./);

			const runs = await h.readRuns();
			assert.equal(runs.filter((run) => run.stepId === "a").length, 2);
			assert.equal(runs.some((run) => run.stepId === "b"), false);
			assert.equal(runs.some((run) => run.stepId === "d"), false);
			assert.equal(runs.filter((run) => run.stepId === "c").length, 1);
			assert.equal(h.spawnedRpc.filter((entry) => entry.runId === secondRunId).length, 1);
		} finally {
			await h.shutdown();
		}
	});
});
