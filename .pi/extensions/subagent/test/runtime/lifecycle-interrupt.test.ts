// Turn-level interrupt: `subagent_interrupt` and the "terminal for the run
// but still alive for RPC" contract of the interrupted status.
//
// `subagent_interrupt` sends an RPC `abort` command to stop the child's turn
// without killing its process, so an interrupted run keeps its concurrency slot
// until `subagent_cancel`, can be steered via RPC, and can still settle later.

import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { test } from "node:test";

import { gateConfigPath } from "../../../orchestrator/config.ts";
import { ORCHESTRATION_EVENTS, subscribeOrchestrationEvent } from "../../../orchestrator/events.ts";
import { GATE_ENTRY_TYPE, type GateVerdict } from "../../../orchestrator/gate.ts";
import orchestratorExtension from "../../../orchestrator/index.ts";
import { type RunRecord } from "../../index.ts";
import { waitFor } from "../helpers.ts";
import { waitForRunStatus, withHarness } from "../support/lifecycle-harness.ts";

/** A project that opts into parking so settlement uses the real live-run gate. */
async function withParkingProject<T>(fn: (cwd: string) => Promise<T>): Promise<T> {
	const cwd = await mkdtemp(path.join(tmpdir(), "lifecycle-interrupt-"));
	try {
		await mkdir(path.join(cwd, ".pi", "todos"), { recursive: true });
		await writeFile(
			gateConfigPath(cwd),
			JSON.stringify({ version: 1, block: { openTodos: true, waitForSubagents: true } }),
		);
		await writeFile(
			path.join(cwd, ".pi", "todos", "aaaaaaaa.md"),
			`${JSON.stringify({ id: "aaaaaaaa", title: "finish", status: "open" })}\n`,
		);
		return await fn(cwd);
	} finally {
		await rm(cwd, { recursive: true, force: true });
	}
}

function verdictOf(result: unknown): GateVerdict {
	const proposal = (result ?? {}) as { entries?: unknown[] };
	const entry = (proposal.entries ?? []).find(
		(candidate) => (candidate as { customType?: string }).customType === GATE_ENTRY_TYPE,
	) as { data?: GateVerdict } | undefined;
	assert.ok(entry?.data, "the settlement must record a gate verdict");
	return entry.data;
}

test("subagent_interrupt sends RPC abort and records interruptRequestedAt when unconfirmed", async () => {
	await withHarness({ interruptConfirmMs: "200" }, async (h) => {
		const run = (await h.call("subagent", { task: "diverging" })).details as unknown as RunRecord;
		const child = await h.waitForChild(run.id);

		const interrupted = await h.call("subagent_interrupt", { id: run.id });
		const abortCmds = child.commands.filter((cmd) => cmd.type === "abort");
		assert.equal(abortCmds.length, 1, "one abort command sent over RPC");
		assert.match(interrupted.text, /Interrupt requested for subagent/);

		const stored = (await h.readRuns())[0];
		assert.ok(stored.interruptRequestedAt);
		assert.equal(stored.status, "running");

		const status = await h.call("subagent_status", { id: run.id });
		assert.match(status.text, /interrupt:/);
	});
});

test("subagent_interrupt confirms once the RPC child emits agent_settled(aborted: true)", async () => {
	await withHarness({ interruptConfirmMs: "5000" }, async (h) => {
		const run = (await h.call("subagent", { task: "diverging" })).details as unknown as RunRecord;
		const child = await h.waitForChild(run.id);
		child.on("command", (cmd: Record<string, unknown>) => {
			if (cmd.type === "abort") {
				setTimeout(() => {
					child.emitRecord({ type: "agent_settled", aborted: true });
				}, 50);
			}
		});

		const interrupted = await h.call("subagent_interrupt", { id: run.id });
		assert.match(interrupted.text, new RegExp(`Subagent ${run.id} interrupted\\.`));
		assert.match(interrupted.text, /subagent_cancel/);

		const stored = await waitForRunStatus(h, "interrupted");
		assert.equal(stored.status, "interrupted");
		assert.equal(stored.interrupts, 1);
		assert.ok(stored.interruptedAt);
		assert.equal(stored.interruptRequestedAt, undefined, "a confirmed request is no longer outstanding");
		assert.equal(stored.finishedAt, undefined, "the child is still alive, so elapsed time keeps counting");
		assert.equal(h.messages.length, 0, "an interrupted turn is not a completion");

		const status = await h.call("subagent_status", { id: run.id });
		assert.match(status.text, /interrupted/);
	});
});

test("two subagent_interrupt calls send two RPC abort commands without double-escape suppression", async () => {
	await withHarness({ interruptConfirmMs: "0" }, async (h) => {
		const run = (await h.call("subagent", { task: "double abort" })).details as unknown as RunRecord;
		const child = await h.waitForChild(run.id);

		await h.call("subagent_interrupt", { id: run.id });
		assert.equal(child.commands.filter((cmd) => cmd.type === "abort").length, 1);

		await h.call("subagent_interrupt", { id: run.id });
		assert.equal(child.commands.filter((cmd) => cmd.type === "abort").length, 2, "second RPC abort is sent");
	});
});

test("subagent_interrupt on a queued run throws and on a terminal run reports already settled", async () => {
	await withHarness({ maxConcurrent: "1" }, async (h) => {
		const first = (await h.call("subagent", { task: "holds slot" })).details as unknown as RunRecord;
		const queued = (await h.call("subagent", { task: "queued" })).details as unknown as RunRecord;

		await assert.rejects(
			() => h.call("subagent_interrupt", { id: queued.id }),
			/has not started yet/,
		);

		await h.completeRun(first, { output: "done" });
		const res = await h.call("subagent_interrupt", { id: first.id });
		assert.match(res.text, /already completed/);
	});
});

test("an interrupted run holds its concurrency slot until subagent_cancel", async () => {
	await withHarness({ maxConcurrent: "1", interruptConfirmMs: "5000" }, async (h) => {
		const first = (await h.call("subagent", { task: "interrupted slot holder" })).details as unknown as RunRecord;
		const child = await h.waitForChild(first.id);
		child.on("command", (cmd: Record<string, unknown>) => {
			if (cmd.type === "abort") child.emitRecord({ type: "agent_settled", aborted: true });
		});

		await h.call("subagent_interrupt", { id: first.id });
		await waitFor(async () => (await h.readRuns())[0]?.status === "interrupted");

		const queued = (await h.call("subagent", { task: "must wait" })).details as unknown as RunRecord;
		assert.equal(queued.status, "queued", "interrupted run still holds the concurrency slot");

		await h.call("subagent_cancel", { id: first.id });
		await waitFor(async () => (await h.readRuns()).find((r) => r.id === queued.id)?.status === "running");
	});
});

test("two consecutive interrupts on the same run increment interrupts count", async () => {
	await withHarness({ interruptConfirmMs: "5000" }, async (h) => {
		const run = (await h.call("subagent", { task: "twice interrupted" })).details as unknown as RunRecord;
		const child = await h.waitForChild(run.id);
		child.on("command", (cmd: Record<string, unknown>) => {
			if (cmd.type === "abort") child.emitRecord({ type: "agent_settled", aborted: true });
		});

		await h.call("subagent_interrupt", { id: run.id });
		assert.equal((await h.readRuns())[0].interrupts, 1);

		await h.call("subagent_interrupt", { id: run.id });
		await waitFor(async () => (await h.readRuns())[0]?.interrupts === 2);
		const status = await h.call("subagent_status", { id: run.id });
		assert.match(status.text, /2 so far/);
	});
});

test("subagent_interrupt syncs activity phase to waiting on confirmation and flips back to active when steered", async () => {
	await withHarness({ interruptConfirmMs: "5000" }, async (h) => {
		const run = (await h.call("subagent", { task: "active then interrupted" })).details as unknown as RunRecord;
		const child = await h.waitForChild(run.id);
		child.on("command", (cmd: Record<string, unknown>) => {
			if (cmd.type === "abort") {
				setTimeout(() => {
					child.emitRecord({ type: "agent_settled", aborted: true });
				}, 20);
			}
		});

		child.emitRecord({ type: "turn_start" });
		child.emitRecord({
			type: "tool_execution_start",
			toolCallId: "tc-1",
			toolName: "bash",
			args: { command: "sleep 10" },
		});
		await waitFor(async () => {
			const st = await h.call("subagent_status", { id: run.id });
			return (st.details as unknown as { runs: RunRecord[] }).runs[0]?.activity?.phase === "active";
		});

		await h.call("subagent_interrupt", { id: run.id });

		const statusAfterInterrupt = await h.call("subagent_status", { id: run.id });
		const interruptedRun = (statusAfterInterrupt.details as unknown as { runs: RunRecord[] }).runs[0]!;
		assert.equal(interruptedRun.status, "interrupted");
		assert.equal(interruptedRun.activity?.phase, "waiting");
		assert.match(statusAfterInterrupt.text, /interrupted/);
		assert.match(statusAfterInterrupt.text, /activity: waiting/);
		assert.ok(
			!statusAfterInterrupt.text.includes("The child has been driven again and is working; interrupt it again or let it finish."),
			"should not falsely warn that child has been driven again immediately after interrupt",
		);

		// Driving the interrupted child again (e.g. via attached RPC/prompt) emits new
		// RPC activity while run.status remains "interrupted".
		child.emitRecord({ type: "agent_start" });
		child.emitRecord({ type: "turn_start" });

		await waitFor(async () => {
			const st = await h.call("subagent_status", { id: run.id });
			return (st.details as unknown as { runs: RunRecord[] }).runs[0]?.activity?.phase === "active";
		});

		const statusAfterSteer = await h.call("subagent_status", { id: run.id });
		const steeredRun = (statusAfterSteer.details as unknown as { runs: RunRecord[] }).runs[0]!;
		assert.equal(steeredRun.status, "interrupted");
		assert.equal(steeredRun.activity?.phase, "active");
		assert.ok(
			statusAfterSteer.text.includes("The child has been driven again and is working; interrupt it again or let it finish."),
			"should warn that child has been driven again after new RPC activity",
		);
	});
});

test("resuming an interrupted run restores live tracking only on success and wakes the parked parent once", async () => {
	await withParkingProject(async (cwd) => {
		await withHarness({ cwd, maxConcurrent: "4" }, async (h) => {
			// Load the real orchestrator on the same event bus so settlement observes
			// exactly the live-run set the subagent publisher maintains.
			orchestratorExtension(h.pi as never);
			await h.fire("session_start", {});

			const settledEvents: Array<{ runId: string; status: string }> = [];
			subscribeOrchestrationEvent(h.pi as never, ORCHESTRATION_EVENTS.runSettled, (payload) => {
				settledEvents.push({ runId: payload.runId, status: payload.status });
			});

			const run = (await h.call("subagent", { task: "interrupt and resume" })).details as unknown as RunRecord;
			const child = await h.waitForChild(run.id);

			let failNextPrompt = false;
			child.on("command", (cmd: Record<string, unknown>) => {
				if (cmd.type === "abort") {
					child.emitRecord({ type: "agent_settled", aborted: true });
				} else if (cmd.type === "prompt" && failNextPrompt) {
					failNextPrompt = false;
					child.emitRecord({
						id: cmd.id,
						type: "response",
						command: "prompt",
						success: false,
						error: "prompt rejected",
					});
				}
			});

			await h.call("subagent_interrupt", { id: run.id });
			await waitFor(async () => (await h.readRuns())[0]?.status === "interrupted");
			await waitFor(() => settledEvents.length > 0);
			assert.deepEqual(settledEvents, [{ runId: run.id, status: "interrupted" }]);

			// Failed prompt must leave run.status as "interrupted" in memory and on disk,
			// and must not put the worker back into the parent's live set.
			failNextPrompt = true;
			await assert.rejects(
				h.call("subagent_resume", { id: run.id, mode: "follow_up", message: "try again" }),
				/prompt rejected/,
			);
			assert.equal((await h.readRuns())[0]?.status, "interrupted");

			const afterFailedResume = verdictOf(
				await h.fire("agent_before_settle", {
					entries: [],
					continue: false,
					outcome: "completed",
					context: {},
				}),
			);
			assert.equal(afterFailedResume.parked, false, "a failed resume must not register a live run");
			assert.equal(afterFailedResume.decision, "continue", "with no live run the open todo blocks normally");
			assert.deepEqual(afterFailedResume.liveRuns, []);
			assert.equal(h.messages.length, 0, "a non-parked settlement sends nothing");

			// Successful re-prompt transitions back to "running", clears announcedRuns,
			// and restores live tracking so the next settlement parks the parent.
			await h.call("subagent_resume", { id: run.id, mode: "steer", message: "resume for real" });
			assert.equal((await h.readRuns())[0]?.status, "running");

			const duringResumedExecution = verdictOf(
				await h.fire("agent_before_settle", {
					entries: [],
					continue: false,
					outcome: "completed",
					context: {},
				}),
			);
			assert.equal(duringResumedExecution.parked, true, "a successfully resumed worker must park the parent again");
			assert.deepEqual(duringResumedExecution.liveRuns, [run.id]);
			assert.equal(duringResumedExecution.attempts, 0, "parking spends no settlement attempt");
			assert.equal(h.messages.length, 0, "parking sends nothing");

			await h.completeRun(run, { output: "final output" });
			await waitFor(() => settledEvents.length === 2);
			assert.deepEqual(settledEvents, [
				{ runId: run.id, status: "interrupted" },
				{ runId: run.id, status: "completed" },
			]);

			await waitFor(() => h.messages.some((m) => m.message.customType === "orchestrator-resume"));
			const wakeMessages = h.messages.filter((m) => m.message.customType === "orchestrator-resume");
			assert.equal(wakeMessages.length, 1, "the parked parent is released exactly once");
			assert.equal(wakeMessages[0]?.options?.triggerTurn, true);
			assert.match(String(wakeMessages[0]?.message.content), new RegExp(run.id));
			assert.equal(
				h.messages.filter((m) => m.message.customType === "subagent-result").length,
				0,
				"the wake claims completion so no duplicate result message is sent",
			);

			await h.fire("agent_end", {});
			assert.equal(
				h.messages.filter((m) => m.message.customType === "orchestrator-resume").length,
				1,
				"a later agent_end does not release the parent a second time",
			);
		});
	});
});

test("PR8 R11 usage capture failure does not block interrupt settlement", async () => {
	let failCapture = false;
	await withHarness(
		{
			extensionDeps: {
				captureRunUsage: async () => {
					if (failCapture) throw new Error("injected usage capture failure");
				},
			} as never,
		},
		async (h) => {
			const settledEvents: Array<{ runId: string; status: string }> = [];
			subscribeOrchestrationEvent(h.pi as never, ORCHESTRATION_EVENTS.runSettled, (payload) => {
				settledEvents.push({ runId: payload.runId, status: payload.status });
			});
			const run = (await h.call("subagent", { task: "interrupt with failed usage capture" })).details as unknown as RunRecord;
			const child = await h.waitForChild(run.id);
			child.on("command", (cmd: Record<string, unknown>) => {
				if (cmd.type === "abort") child.emitRecord({ type: "agent_settled", aborted: true });
			});
			failCapture = true;
			await h.call("subagent_interrupt", { id: run.id });
			await waitFor(async () => (await h.readRuns())[0]?.status === "interrupted");
			await waitFor(() => settledEvents.length > 0);
			assert.deepEqual(settledEvents, [{ runId: run.id, status: "interrupted" }]);
			failCapture = false;
			await h.call("subagent_resume", { id: run.id, mode: "steer", message: "resume after capture failure" });
			assert.equal((await h.readRuns())[0]?.status, "running");
			await h.completeRun(run, { output: "completed after fault" });
			await waitFor(() => settledEvents.length === 2);
			assert.deepEqual(settledEvents, [
				{ runId: run.id, status: "interrupted" },
				{ runId: run.id, status: "completed" },
			]);
		},
	);
});
