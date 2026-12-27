// Failure detection: every way an RPC subagent run can fail or exit before
// settling, and the terminal guard that prevents a late exit from overwriting
// a cancel.

import assert from "node:assert/strict";
import { test } from "node:test";

import { type RunRecord } from "../../index.ts";
import { waitFor } from "../helpers.ts";
import { withHarness } from "../support/lifecycle-harness.ts";

test("an RPC child exiting before settling fails the run with exit details", async () => {
	await withHarness(undefined, async (h) => {
		const run = (await h.call("subagent", { task: "dies early" })).details as unknown as RunRecord;
		const child = await h.waitForChild(run.id);
		child.emitStderr("boom on stderr\n");
		child.exitWith(1);

		await waitFor(async () => (await h.readRuns())[0]?.status === "failed");
		const failed = (await h.readRuns())[0];
		assert.equal(failed.id, run.id);
		assert.match(failed.error ?? "", /Subagent RPC process exited before settling \(code=1/);
		assert.match(failed.error ?? "", /boom on stderr/);
		assert.ok(failed.finishedAt);
	});
});

test("an RPC child exiting cleanly (code 0) without settling still fails the run", async () => {
	await withHarness(undefined, async (h) => {
		const run = (await h.call("subagent", { task: "exits 0 silently" })).details as unknown as RunRecord;
		const child = await h.waitForChild(run.id);
		child.exitWith(0);

		await waitFor(async () => (await h.readRuns())[0]?.status === "failed");
		const failed = (await h.readRuns())[0];
		assert.match(failed.error ?? "", /exited before settling \(code=0/);
	});
});

test("an RPC child killed by a signal records the signal in the failure error", async () => {
	await withHarness(undefined, async (h) => {
		const run = (await h.call("subagent", { task: "killed by sigkill" })).details as unknown as RunRecord;
		const child = await h.waitForChild(run.id);
		child.exitWith(null, "SIGKILL");

		await waitFor(async () => (await h.readRuns())[0]?.status === "failed");
		const failed = (await h.readRuns())[0];
		assert.match(failed.error ?? "", /signal=SIGKILL/);
	});
});

test("an RPC child settling with stopReason error fails the run and preserves the error", async () => {
	await withHarness(undefined, async (h) => {
		const run = (await h.call("subagent", { task: "provider failure" })).details as unknown as RunRecord;
		await h.failRun(run, { error: "rate limit exceeded", stopReason: "error" });

		const failed = (await h.readRuns())[0];
		assert.equal(failed.status, "failed");
		assert.match(failed.error ?? "", /rate limit exceeded/);
	});
});

test("a cancel that lands before or during child exit is not overwritten by failed", async () => {
	await withHarness(undefined, async (h) => {
		const run = (await h.call("subagent", { task: "cancelled mid-exit" })).details as unknown as RunRecord;
		const child = await h.waitForChild(run.id);

		await h.call("subagent_cancel", { id: run.id });
		await waitFor(async () => (await h.readRuns())[0]?.status === "cancelled");

		child.exitWith(1);
		await new Promise((resolve) => setTimeout(resolve, 150));

		const settled = (await h.readRuns())[0];
		assert.equal(settled.status, "cancelled", "a late exit must not overwrite a cancel with a failure");
		assert.equal(settled.error, undefined);
	});
});

test("a cancel during failure usage capture is not overwritten by stale failure settlement", async () => {
	let liveRuns: Map<string, RunRecord> | undefined;
	let captureStarted!: () => void;
	const firstCaptureStarted = new Promise<void>((resolve) => {
		captureStarted = resolve;
	});
	let releaseCapture!: () => void;
	const captureGate = new Promise<void>((resolve) => {
		releaseCapture = resolve;
	});
	let captureCount = 0;

	await withHarness(
		{
			extensionDeps: {
				captureRunUsage: async () => {
					captureCount += 1;
					if (captureCount === 1) {
						captureStarted();
						await captureGate;
					}
				},
				onTestHooks: (hooks) => {
					liveRuns = hooks.runs;
				},
			},
		},
		async (h) => {
			const run = (await h.call("subagent", { task: "cancelled during failure capture" })).details as unknown as RunRecord;
			const child = await h.waitForChild(run.id);
			child.exitWith(1);

			await firstCaptureStarted;
			assert.equal(captureCount, 1, "the unexpected exit starts the first usage capture");

			// Cancel while markRunFailed is blocked in its usage capture.
			await h.call("subagent_cancel", { id: run.id });
			assert.equal(captureCount, 2, "cancellation performs its own usage capture");
			const cancelled = liveRuns?.get(run.id);
			assert.ok(cancelled);
			const cancelledFinishedAt = cancelled.finishedAt;
			assert.equal(cancelled.status, "cancelled");
			assert.equal(cancelled.error, undefined);

			releaseCapture();
			// Drain the microtask chain (gate -> captureRunUsage -> markRunFailed): the
			// stale continuation mutates synchronously before its first await.
			await new Promise<void>((resolve) => setImmediate(resolve));

			assert.equal(cancelled.status, "cancelled", "a stale failure transition must not change status");
			assert.equal(cancelled.error, undefined, "a stale failure must not overwrite the cancellation error");
			assert.equal(cancelled.finishedAt, cancelledFinishedAt, "a stale failure must not rewrite finishedAt");
			assert.equal(cancelled.failure, undefined, "a stale failure must not attach failure metadata");
			assert.equal(cancelled.report, undefined, "a stale failure must not publish a failure report");
		},
	);
});

test("an interrupted run fails when its RPC child exits unexpectedly", async () => {
	await withHarness(undefined, async (h) => {
		const run = (await h.call("subagent", { task: "interrupted then dies" })).details as unknown as RunRecord;
		const child = await h.waitForChild(run.id);
		child.on("command", (cmd: Record<string, unknown>) => {
			if (cmd.type === "abort") child.emitRecord({ type: "agent_settled", aborted: true });
		});

		await h.call("subagent_interrupt", { id: run.id });
		await waitFor(async () => (await h.readRuns())[0]?.status === "interrupted");

		child.exitWith(1);
		await waitFor(async () => (await h.readRuns())[0]?.status === "failed");
		const failed = (await h.readRuns())[0];
		assert.match(failed.error ?? "", /exited before settling/);
		assert.ok(failed.finishedAt);
	});
});

test("unexpected exit drains the queue so a waiting run can start", async () => {
	await withHarness({ maxConcurrent: "1" }, async (h) => {
		const first = (await h.call("subagent", { task: "crashes" })).details as unknown as RunRecord;
		const queued = (await h.call("subagent", { task: "waiting in queue" })).details as unknown as RunRecord;
		assert.equal(queued.status, "queued");

		const child = await h.waitForChild(first.id);
		child.exitWith(1);

		await waitFor(async () => (await h.readRuns()).find((r) => r.id === queued.id)?.status === "running");
	});
});
