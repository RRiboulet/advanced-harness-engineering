// Session shutdown and reload: stopping every timer and RPC handle,
// persisting the index, kill-on-shutdown usage capture, and what survives an
// extension load.

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "node:test";

import { type RunRecord } from "../../index.ts";
import { waitFor, withEnv, withTempAgentDir } from "../helpers.ts";
import { createHarness, withHarness, writeChildSession } from "../support/lifecycle-harness.ts";

test("session_shutdown cancels live RPC handles and the shutdown flag is per extension load", async () => {
	await withTempAgentDir(async () => {
		const first = await createHarness();
		try {
			const run = (await first.call("subagent", { task: "old instance" })).details as unknown as RunRecord;
			const child = await first.waitForChild(run.id);
			assert.equal(child.killed, false);
			await first.shutdown();
			assert.equal(child.killed, true, "shutdown stops live RPC child handle");
		} finally {
			await first.shutdown();
		}

		// A fresh extension instance must start with shuttingDown = false and launch normally.
		const second = await createHarness();
		try {
			const run2 = (await second.call("subagent", { task: "new instance" })).details as unknown as RunRecord;
			await second.completeRun(run2, { output: "ok" });
			assert.equal((await second.readRuns()).find((r) => r.id === run2.id)?.status, "completed");
		} finally {
			await second.shutdown();
		}
	});
});

test("session_shutdown persists state without marking running children cancelled by default", async () => {
	await withHarness(undefined, async (h) => {
		const run = (await h.call("subagent", { task: "survives reload" })).details as unknown as RunRecord;
		const child = await h.waitForChild(run.id);
		await h.shutdown();
		assert.equal(child.killed, true, "RPC process is stopped on shutdown");
		assert.equal(
			(await h.readRuns()).find((entry) => entry.id === run.id)?.status,
			"running",
			"PI_SUBAGENT_KILL_ON_SHUTDOWN is off by default",
		);
	});
});

test("an interrupted run is not cleaned away, and its runDir survives shutdown", async () => {
	await withHarness({ interruptConfirmMs: "5000" }, async (h) => {
		const run = (await h.call("subagent", { task: "keep my session" })).details as unknown as RunRecord;
		const child = await h.waitForChild(run.id);
		child.on("command", (cmd: Record<string, unknown>) => {
			if (cmd.type === "abort") child.emitRecord({ type: "agent_settled", aborted: true });
		});

		await h.call("subagent_interrupt", { id: run.id });
		await waitFor(async () => (await h.readRuns())[0]?.status === "interrupted");

		// subagent_clean must leave it alone while this session is live.
		const cleaned = await h.call("subagent_clean", { delete_files: true });
		assert.match(cleaned.text, /skipped 1/);
		assert.equal(child.killed, false, "cleaning must not kill the interrupted child");
		assert.ok(existsSync(run.runDir), "its run dir survives");

		// Shutdown releases the RPC child while keeping the transcript/runDir.
		await h.shutdown();
		assert.equal(child.killed, true, "shutdown releases the interrupted RPC child");
		assert.equal((await h.readRuns())[0]?.status, "interrupted");
		assert.ok(existsSync(run.runDir), "the run dir is still there for subagent_resume");
	});
});

test("kill-on-shutdown cancels an interrupted run", async () => {
	await withTempAgentDir(async () => {
		await withEnv({ PI_SUBAGENT_KILL_ON_SHUTDOWN: "true" }, async () => {
			const harness = await createHarness({ interruptConfirmMs: "5000" });
			try {
				const run = (await harness.call("subagent", { task: "kill on exit" })).details as unknown as RunRecord;
				const child = await harness.waitForChild(run.id);
				child.on("command", (cmd: Record<string, unknown>) => {
					if (cmd.type === "abort") child.emitRecord({ type: "agent_settled", aborted: true });
				});
				await harness.call("subagent_interrupt", { id: run.id });
				await waitFor(async () => (await harness.readRuns())[0]?.status === "interrupted");

				await harness.shutdown();
				assert.equal((await harness.readRuns())[0]?.status, "cancelled");
				assert.equal(child.killed, true);
			} finally {
				await harness.shutdown();
			}
		});
	});
});

test("kill-on-shutdown records the usage a running child had burned", async () => {
	await withTempAgentDir(async () => {
		await withEnv({ PI_SUBAGENT_KILL_ON_SHUTDOWN: "true" }, async () => {
			const harness = await createHarness();
			try {
				const run = (await harness.call("subagent", { task: "killed from under it" })).details as unknown as RunRecord;
				await writeChildSession(run, [{ input: 250, output: 50 }]);
				await harness.shutdown();
				const killed = (await harness.readRuns())[0];
				assert.equal(killed.status, "cancelled");
				assert.equal(killed.usage?.totalTokens, 300, "a shutdown kill is a cancel, and cancels report their usage");
			} finally {
				await harness.shutdown();
			}
		});
	});
});

test("session_shutdown clears the widget and stops its ticker", async () => {
	await withHarness(undefined, async (h) => {
		const run = (await h.call("subagent", { task: "outlives nothing" })).details as unknown as RunRecord;
		await waitFor(() => (h.renderWidget() ?? []).length === 1);
		h.renderWidget();

		await h.completeRun(run, { output: "ok" });
		await h.call("subagent", { task: "second run keeps a row alive" });
		await waitFor(() => (h.renderWidget() ?? []).some((row) => row.includes("second run keeps a row alive")));
		h.renderWidget();

		const before = h.renderRequests();
		await new Promise((resolve) => setTimeout(resolve, 1_200));
		assert.ok(h.renderRequests() > before, "precondition: the ticker is live while a run is");

		await h.shutdown();
		assert.deepEqual(h.widgetCalls.at(-1), { key: "subagent-status", hasContent: false, placement: undefined });

		const afterShutdown = h.renderRequests();
		await new Promise((resolve) => setTimeout(resolve, 2_500));
		assert.equal(h.renderRequests(), afterShutdown, "no render can happen after shutdown: no ticker, no live run");
	});
});

test("reloading after shutdown resets stale wait_claimed to unconsumed", async () => {
	await withTempAgentDir(async () => {
		const first = await createHarness({ maxConcurrent: "1" });
		let firstRunId = "";
		try {
			const run = (await first.call("subagent", { task: "prior session run" })).details as unknown as RunRecord;
			firstRunId = run.id;
			await first.waitForChild(run.id);
			const ac = new AbortController();
			const waitP = first.call("subagent_wait", { id: run.id, timeoutMs: 10_000 }, ac.signal);
			await first.shutdown();
			await waitP.catch(() => undefined);
		} finally {
			await first.shutdown();
		}

		const second = await createHarness({ maxConcurrent: "2" });
		try {
			const reloadedRuns = await second.readRuns();
			assert.equal(
				reloadedRuns.find((r) => r.id === firstRunId)?.deliveryState,
				"unconsumed",
				"stale wait_claimed is reset on reload",
			);
		} finally {
			await second.shutdown();
		}
	});
});

test("reloading after shutdown transitions RPC-terminated running runs out of active state", async () => {
	await withTempAgentDir(async () => {
		const first = await createHarness({ maxConcurrent: "1" });
		let firstRunId = "";
		try {
			const run = (await first.call("subagent", { task: "killed on shutdown" })).details as unknown as RunRecord;
			firstRunId = run.id;
			await first.waitForChild(run.id);
			await first.shutdown();
			assert.equal((await first.readRuns()).find((r) => r.id === firstRunId)?.status, "running");
		} finally {
			await first.shutdown();
		}

		const second = await createHarness({ maxConcurrent: "1" });
		try {
			const status = await second.call("subagent_status", { id: firstRunId });
			const reloadedRuns = status.details.runs as RunRecord[] | undefined;
			assert.equal(reloadedRuns?.[0]?.status, "failed", "orphaned RPC run is no longer stuck as running");
			const nextRun = (await second.call("subagent", { task: "new run not wedged" })).details as unknown as RunRecord;
			assert.equal(nextRun.status, "running", "concurrency slot is free after reload");
		} finally {
			await second.shutdown();
		}
	});
});

test("worker settling during session_shutdown does not trigger a follow-up turn", async () => {
	await withHarness({ maxConcurrent: "2" }, async (h) => {
		const run1 = (await h.call("subagent", { task: "first worker" })).details as unknown as RunRecord;
		const run2 = (await h.call("subagent", { task: "sibling worker" })).details as unknown as RunRecord;
		const child1 = await h.waitForChild(run1.id);
		const child2 = await h.waitForChild(run2.id);

		// Simulate sibling worker settling mid-shutdown while sequential handle.cancel() cancels run1.
		child1.on("command", (cmd: Record<string, unknown>) => {
			if (cmd.type === "abort") {
				const assistant: Record<string, unknown> = {
					role: "assistant",
					content: [{ type: "text", text: "done during shutdown" }],
					stopReason: "stop",
				};
				child2.emitRecord({ type: "agent_end", willRetry: false, messages: [assistant] });
				child2.emitRecord({ type: "agent_settled" });
				child2.exitWith(0);
			}
		});

		await h.shutdown();
		assert.equal(h.messages.length, 0, "notifyCompletion must not trigger a follow-up turn during shutdown");
	});
});
