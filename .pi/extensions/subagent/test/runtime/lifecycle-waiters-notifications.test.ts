// SUB-10 waiter and notification characterization (R1/R7).
//
// Pins the existing behavior at the extension boundary before extraction:
//   - overlapping run/plan waiters resolve once each under duplicate and
//     out-of-order completion delivery, honoring wait claims and notification
//     suppression;
//   - one aborted overlapping waiter releases only its own hold;
//   - interrupt settlement observes status -> usage capture -> persistence ->
//     announcement -> waiter resolution -> widget refresh, and stale activity
//     or a duplicate interrupt confirmation cannot wake or override it;
//   - a controlled prompt response gates interrupted->running, announcement
//     reset, persistence, snapshot and widget refresh; a rejected response
//     changes none of them and preserves announcement suppression;
//   - completion notifications stay deferred/suppressed while the parent turn
//     is active and never duplicate after collection.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as path from "node:path";
import { test } from "node:test";

import { type RunRecord, type SubagentTestHooks } from "../../index.ts";
import {
	ORCHESTRATION_EVENTS,
	subscribeOrchestrationEvent,
	type RunSettledPayload,
} from "../../../orchestrator/events.ts";
import { type PlanRecord } from "../../plan.ts";
import { FakeRpcChild } from "../support/rpc-harness.ts";
import { waitFor } from "../helpers.ts";
import { SESSION_ID, withHarness } from "../support/lifecycle-harness.ts";

function readPersistedRunSync(agentDir: string, runId: string): RunRecord | undefined {
	const indexPath = path.join(agentDir, "subagents", SESSION_ID, "runs.json");
	const runs = JSON.parse(readFileSync(indexPath, "utf8")) as RunRecord[];
	return runs.find((run) => run.id === runId);
}

function assistantMessage(output: string): Record<string, unknown> {
	return {
		role: "assistant",
		content: [{ type: "text", text: output }],
		stopReason: "stop",
	};
}

function deliverCompletion(child: FakeRpcChild, output: string): void {
	child.emitRecord({ type: "agent_end", willRetry: false, messages: [assistantMessage(output)] });
	// A duplicate completion frame in the same delivery turn must be ignored.
	child.emitRecord({ type: "agent_settled", aborted: false });
	child.emitRecord({ type: "agent_settled", aborted: false });
}

test("overlapping run waiters resolve once under out-of-order duplicate completions and suppress notifications", async () => {
	await withHarness({ maxConcurrent: "2" }, async (h, agentDir) => {
		const runA = (await h.call("subagent", { task: "run A" })).details as unknown as RunRecord;
		const runB = (await h.call("subagent", { task: "run B" })).details as unknown as RunRecord;
		const childA = await h.waitForChild(runA.id);
		const childB = await h.waitForChild(runB.id);

		const waitA = h.call("subagent_wait", { id: runA.id, timeoutMs: 10_000 });
		const waitBoth = h.call("subagent_wait", { ids: [runA.id, runB.id], timeoutMs: 10_000 });
		const waitB = h.call("subagent_wait", { id: runB.id, timeoutMs: 10_000 });
		await waitFor(() => runA.deliveryState === "wait_claimed" && runB.deliveryState === "wait_claimed");

		// Complete B first, out of launch order, with duplicate completion delivery.
		deliverCompletion(childB, "out of order B done");
		await waitFor(async () => (await h.readRuns()).find((run) => run.id === runB.id)?.status === "completed");
		const waitedB = await waitB;
		assert.equal(waitedB.details.timedOut, false);
		assert.equal(waitedB.details.ended, false);
		assert.match(waitedB.text, /out of order B done/);

		// A still holds the combined waiter; only A's completion releases it.
		deliverCompletion(childA, "A done");
		childA.exitWith(0);
		childB.exitWith(0);
		const [waitedA, waitedBoth] = await Promise.all([waitA, waitBoth]);

		assert.equal(waitedA.details.timedOut, false);
		assert.match(waitedA.text, /A done/);
		assert.equal(waitedBoth.details.timedOut, false);
		assert.equal(waitedBoth.details.ended, false);
		const bothRuns = waitedBoth.details.runs as RunRecord[];
		assert.deepEqual(bothRuns.map((run) => run.status), ["completed", "completed"]);
		assert.match(waitedBoth.text, /A done/);
		assert.match(waitedBoth.text, /out of order B done/);

		const persisted = await h.readRuns();
		for (const id of [runA.id, runB.id]) {
			const stored = persisted.find((run) => run.id === id);
			assert.equal(stored?.status, "completed");
			assert.equal(stored?.deliveryState, "consumed");
		}
		const settled = h.events
			.filter((event) => event.channel === ORCHESTRATION_EVENTS.runSettled)
			.map((event) => event.data as RunSettledPayload);
		assert.deepEqual(
			settled.map((payload) => [payload.runId, payload.status]),
			[
				[runB.id, "completed"],
				[runA.id, "completed"],
			],
			"duplicate completion delivers one settled announcement per run, in completion order",
		);
		assert.equal(h.messages.length, 0, "claimed runs suppress subagent-result completion messages");
		await h.fire("agent_end", { messages: [] });
		assert.equal(h.messages.length, 0, "a later parent turn end sends no stale completion notification");
	});
});

test("aborting one overlapping waiter keeps the other waiter's claim and resolves it once", async () => {
	await withHarness(undefined, async (h) => {
		const run = (await h.call("subagent", { task: "shared waiter target" })).details as unknown as RunRecord;
		const child = await h.waitForChild(run.id);

		const controller = new AbortController();
		const abortedWait = h.call("subagent_wait", { id: run.id, timeoutMs: 10_000 }, controller.signal);
		const survivingWait = h.call("subagent_wait", { id: run.id, timeoutMs: 10_000 });
		const abortedOutcome = abortedWait.then(
			() => undefined,
			(error: unknown) => error,
		);
		await waitFor(() => run.deliveryState === "wait_claimed");

		controller.abort();
		const abortError = await abortedOutcome;
		assert.ok(abortError instanceof Error);
		assert.match(abortError.message, /^Subagent wait aborted\./);
		assert.equal(run.deliveryState, "wait_claimed", "the surviving waiter still holds the claim");

		deliverCompletion(child, "resolved once");
		child.exitWith(0);
		const waited = await survivingWait;
		assert.equal(waited.details.timedOut, false);
		assert.match(waited.text, /resolved once/);

		const stored = await h.readRuns();
		assert.equal(stored[0]?.status, "completed");
		assert.equal(stored[0]?.deliveryState, "consumed");
		assert.equal(
			h.events.filter((event) => event.channel === ORCHESTRATION_EVENTS.runSettled).length,
			1,
			"one completion announces exactly once",
		);
		assert.equal(h.messages.length, 0);
	});
});

test("overlapping plan waiters resolve once each after out-of-order step settlement", async () => {
	await withHarness({ maxConcurrent: "2" }, async (h) => {
		const started = await h.call("subagent", {
			tasks: [
				{ id: "first", task: "plan first step" },
				{ id: "second", task: "plan second step" },
			],
		});
		const plan = started.details.plan as unknown as PlanRecord;
		const runs = started.details.runs as unknown as RunRecord[];
		assert.equal(runs.length, 2);
		const childByStep = new Map<string, FakeRpcChild>();
		for (const run of runs) childByStep.set(run.stepId!, await h.waitForChild(run.id));

		const waitOne = h.call("subagent_wait", { plan: plan.id, timeoutMs: 10_000 });
		const waitTwo = h.call("subagent_wait", { plan: plan.id, timeoutMs: 10_000 });
		await waitFor(() => runs.every((run) => run.deliveryState === "wait_claimed"));

		// Settle the second step before the first.
		const secondRun = runs.find((run) => run.stepId === "second")!;
		const firstRun = runs.find((run) => run.stepId === "first")!;
		deliverCompletion(childByStep.get("second")!, "second done");
		await waitFor(async () => (await h.readRuns()).find((run) => run.id === secondRun.id)?.status === "completed");

		deliverCompletion(childByStep.get("first")!, "first done");
		childByStep.get("first")!.exitWith(0);
		childByStep.get("second")!.exitWith(0);
		const [one, two] = await Promise.all([waitOne, waitTwo]);

		for (const waited of [one, two]) {
			assert.equal(waited.details.timedOut, false);
			assert.equal((waited.details.plan as PlanRecord).status, "completed");
			assert.match(waited.text, /Plan .* finished: completed\./);
		}
		const persisted = await h.readRuns();
		assert.deepEqual(persisted.map((run) => run.deliveryState), ["consumed", "consumed"]);
		const planSettled = h.events.filter((event) => event.channel === ORCHESTRATION_EVENTS.planSettled);
		assert.equal(planSettled.length, 1, "one plan settlement announcement");
		assert.equal(h.messages.length, 0, "plan wait claims suppress completion messages");
		const firstOrder = h.events
			.filter((event) => event.channel === ORCHESTRATION_EVENTS.runSettled)
			.map((event) => (event.data as RunSettledPayload).runId);
		assert.deepEqual(firstOrder, [secondRun.id, firstRun.id], "completion events follow actual settlement order");
	});
});

test("interrupt settlement orders status, capture, persistence, announcement, waiters and widget; stale activity cannot override it", async () => {
	let liveRuns: Map<string, RunRecord> | undefined;
	let captureStartedResolve!: () => void;
	const captureStarted = new Promise<void>((resolve) => {
		captureStartedResolve = resolve;
	});
	let releaseCapture!: () => void;
	const captureGate = new Promise<void>((resolve) => {
		releaseCapture = resolve;
	});
	let captureCount = 0;

	await withHarness(
		{
			interruptConfirmMs: "5000",
			extensionDeps: {
				captureRunUsage: async () => {
					captureCount += 1;
					if (captureCount === 1) {
						captureStartedResolve();
						await captureGate;
					}
				},
				onTestHooks: (hooks) => {
					liveRuns = hooks.runs;
				},
			},
		},
		async (h, agentDir) => {
			const run = (await h.call("subagent", { task: "interrupt ordering" })).details as unknown as RunRecord;
			const child = await h.waitForChild(run.id);
			await waitFor(() => h.renderWidget() !== undefined);
			h.renderWidget();

			const waitPromise = h.call("subagent_wait", { id: run.id, timeoutMs: 10_000 });
			await waitFor(() => run.deliveryState === "wait_claimed");

			const settledLog: Array<{
				status: string;
				persistedStatus: string | undefined;
				renderRequests: number;
				waitReturned: boolean;
			}> = [];
			let waitReturned = false;
			subscribeOrchestrationEvent(h.pi as never, ORCHESTRATION_EVENTS.runSettled, (payload) => {
				settledLog.push({
					status: payload.status,
					persistedStatus: readPersistedRunSync(agentDir, payload.runId)?.status,
					renderRequests: h.renderRequests(),
					waitReturned,
				});
			});
			const observeWait = waitPromise.then((result) => {
				waitReturned = true;
				return result;
			});

			child.on("command", (command: Record<string, unknown>) => {
				if (command.type === "abort") child.emitRecord({ type: "agent_settled", aborted: true });
			});
			const interruptPromise = h.call("subagent_interrupt", { id: run.id });
			await captureStarted;

			// Status flips before usage capture; persistence, announcement and waits wait.
			assert.equal(liveRuns?.get(run.id)?.status, "interrupted");
			assert.equal(readPersistedRunSync(agentDir, run.id)?.status, "running");
			assert.equal(settledLog.length, 0);
			assert.equal(waitReturned, false);
			assert.equal(h.messages.length, 0);

			releaseCapture();
			await interruptPromise;
			const waited = await observeWait;
			await waitFor(async () => {
				const stored = (await h.readRuns()).find((item) => item.id === run.id);
				return stored?.status === "interrupted" && stored.deliveryState === "consumed";
			});

			assert.equal(waited.details.timedOut, false);
			assert.match(waited.text, /interrupted/);
			assert.equal(settledLog.length, 1);
			assert.equal(settledLog[0]?.status, "interrupted");
			assert.equal(settledLog[0]?.persistedStatus, "interrupted", "announcement follows persistence");
			const renderAtAnnouncement = settledLog[0]!.renderRequests;
			assert.ok(
				h.renderRequests() > renderAtAnnouncement,
				"widget refresh follows announcement and waiter resolution",
			);
			assert.equal(h.messages.length, 0, "interrupt is not a completion notification");

			// Stale activity recorded after the interruption cannot settle or wake anything.
			child.emitRecord({
				type: "tool_execution_start",
				toolCallId: "stale-tool",
				toolName: "read",
				args: { path: "README.md" },
			});
			await waitFor(() => liveRuns?.get(run.id)?.activity?.phase === "active");
			assert.equal(liveRuns?.get(run.id)?.status, "interrupted");
			assert.equal(readPersistedRunSync(agentDir, run.id)?.status, "interrupted");
			const status = await h.call("subagent_status", { id: run.id });
			assert.match(status.text, /interrupted/);
			assert.match((h.renderWidget() ?? [])[0] ?? "", /interrupted/);
			assert.equal(settledLog.length, 1, "stale activity publishes no settlement");
			assert.equal(h.messages.length, 0, "stale activity does not wake the parent");

			// A duplicate interrupt confirmation is idempotent for announcement and waits.
			await h.call("subagent_interrupt", { id: run.id });
			await waitFor(() => liveRuns?.get(run.id)?.interrupts === 2);
			assert.equal(settledLog.length, 1, "a repeated interrupted transition is not announced twice");
			assert.equal(liveRuns?.get(run.id)?.status, "interrupted");
			assert.equal(h.messages.length, 0);
		},
	);
});

test("controlled prompt response gates resume ordering and rejected prompts preserve interruption and suppression", async () => {
	let liveRuns: Map<string, RunRecord> | undefined;
	let holdNextPrompt = false;
	let heldPrompt: Record<string, unknown> | undefined;
	const heldPromptWaiters: Array<() => void> = [];

	await withHarness(
		{
			interruptConfirmMs: "5000",
			onSpawnRpc: (_options, child) => {
				const overridable = child as unknown as {
					handleDefaultCommand: (command: Record<string, unknown>) => void;
				};
				const original = overridable.handleDefaultCommand.bind(child);
				overridable.handleDefaultCommand = (command) => {
					if (command.type === "prompt" && holdNextPrompt) {
						holdNextPrompt = false;
						heldPrompt = command;
						for (const resolve of heldPromptWaiters.splice(0)) resolve();
						return;
					}
					original(command);
				};
			},
			extensionDeps: {
				onTestHooks: (hooks) => {
					liveRuns = hooks.runs;
				},
			},
		},
		async (h, agentDir) => {
			const run = (await h.call("subagent", { task: "prompt response ordering" })).details as unknown as RunRecord;
			const child = await h.waitForChild(run.id);
			await waitFor(() => child.commands.filter((command) => command.type === "prompt").length === 1);
			h.renderWidget();

			child.on("command", (command: Record<string, unknown>) => {
				if (command.type === "abort") child.emitRecord({ type: "agent_settled", aborted: true });
			});
			await h.call("subagent_interrupt", { id: run.id });
			await waitFor(() => liveRuns?.get(run.id)?.status === "interrupted");
			await waitFor(() => h.events.filter((event) => event.channel === ORCHESTRATION_EVENTS.runSettled).length === 1);
			const snapshotCountAtInterrupt = h.events.filter(
				(event) => event.channel === ORCHESTRATION_EVENTS.runsSnapshot,
			).length;

			// Rejected controlled prompt: nothing changes while pending or after failure.
			holdNextPrompt = true;
			const rejectedHeld = new Promise<void>((resolve) => heldPromptWaiters.push(resolve));
			const rejectedPromise = h.call("subagent_resume", {
				id: run.id,
				mode: "follow_up",
				message: "rejected resume",
			});
			await rejectedHeld;
			assert.equal(liveRuns?.get(run.id)?.status, "interrupted");
			assert.equal(readPersistedRunSync(agentDir, run.id)?.status, "interrupted");
			assert.equal(
				h.events.filter((event) => event.channel === ORCHESTRATION_EVENTS.runsSnapshot).length,
				snapshotCountAtInterrupt,
				"pending prompt does not publish a live snapshot",
			);
			child.emitRecord({
				id: heldPrompt?.id,
				type: "response",
				command: "prompt",
				success: false,
				error: "controlled rejection",
			});
			await assert.rejects(() => rejectedPromise, /controlled rejection/);
			assert.equal(liveRuns?.get(run.id)?.status, "interrupted");
			assert.equal(readPersistedRunSync(agentDir, run.id)?.status, "interrupted");
			assert.equal(
				h.events.filter((event) => event.channel === ORCHESTRATION_EVENTS.runSettled).length,
				1,
			);
			assert.equal(
				h.events.filter((event) => event.channel === ORCHESTRATION_EVENTS.runsSnapshot).length,
				snapshotCountAtInterrupt,
			);
			assert.equal(h.messages.length, 0);

			// Announcement suppression was not cleared by the rejected prompt: a
			// repeated interrupted transition still does not announce again.
			await h.call("subagent_interrupt", { id: run.id });
			await waitFor(() => liveRuns?.get(run.id)?.interrupts === 2);
			await waitFor(async () => (await h.readRuns())[0]?.interrupts === 2);
			assert.equal(
				h.events.filter((event) => event.channel === ORCHESTRATION_EVENTS.runSettled).length,
				1,
				"a rejected prompt must not clear run announcement state",
			);

			// Successful controlled prompt: status/announcement/persistence/snapshot/widget
			// all change only after the RPC response arrives.
			const snapshotLog: Array<{
				liveStatus: string | undefined;
				persistedStatus: string | undefined;
				renderRequests: number;
			}> = [];
			subscribeOrchestrationEvent(h.pi as never, ORCHESTRATION_EVENTS.runsSnapshot, () => {
				snapshotLog.push({
					liveStatus: liveRuns?.get(run.id)?.status,
					persistedStatus: readPersistedRunSync(agentDir, run.id)?.status,
					renderRequests: h.renderRequests(),
				});
			});
			holdNextPrompt = true;
			const acceptedHeld = new Promise<void>((resolve) => heldPromptWaiters.push(resolve));
			const resumePromise = h.call("subagent_resume", {
				id: run.id,
				mode: "steer",
				message: "accepted resume",
			});
			await acceptedHeld;
			assert.equal(liveRuns?.get(run.id)?.status, "interrupted", "status waits for the prompt result");
			assert.equal(readPersistedRunSync(agentDir, run.id)?.status, "interrupted");
			assert.equal(snapshotLog.length, 0, "snapshot waits for the prompt result");
			assert.equal(
				h.events.filter((event) => event.channel === ORCHESTRATION_EVENTS.runSettled).length,
				1,
			);

			child.emitRecord({
				id: heldPrompt?.id,
				type: "response",
				command: "prompt",
				success: true,
				data: { disposition: "started" },
			});
			await resumePromise;
			assert.equal(liveRuns?.get(run.id)?.status, "running");
			assert.equal(readPersistedRunSync(agentDir, run.id)?.status, "running");
			assert.ok(snapshotLog.length >= 1, "a successful resume publishes the live snapshot");
			const resumedSnapshot = snapshotLog.at(-1)!;
			assert.equal(resumedSnapshot.liveStatus, "running");
			assert.equal(resumedSnapshot.persistedStatus, "running", "persistence precedes the snapshot announcement");
			assert.ok(
				h.renderRequests() > resumedSnapshot.renderRequests,
				"widget refresh follows the resumed snapshot",
			);

			await h.completeRun(run, { output: "resumed output" });
			await waitFor(
				() => h.events.filter((event) => event.channel === ORCHESTRATION_EVENTS.runSettled).length === 2,
			);
			const settled = h.events
				.filter((event) => event.channel === ORCHESTRATION_EVENTS.runSettled)
				.map((event) => (event.data as RunSettledPayload).status);
			assert.deepEqual(settled, ["interrupted", "completed"], "successful resume re-announces the later terminal state");
		},
	);
});

test("completion notification stays pending during an active turn and duplicate delivery is consumed once", async () => {
	let hooks: SubagentTestHooks | undefined;
	await withHarness(
		{
			extensionDeps: {
				onTestHooks: (captured) => {
					hooks = captured;
				},
			},
		},
		async (h) => {
			await h.fire("agent_start");
			const run = (await h.call("subagent", { task: "pending notification" })).details as unknown as RunRecord;
			await h.completeRun(run, { output: "finished once" });

			assert.equal(h.messages.length, 0, "active parent turn defers completion delivery");
			await waitFor(async () => (await h.readRuns())[0]?.status === "completed");
			const stored = (await h.readRuns())[0];
			assert.equal(stored?.deliveryState, "unconsumed");

			// Duplicate delivery attempts while the turn is active coalesce.
			assert.ok(hooks);
			await hooks.notifyCompletion(run);
			await hooks.notifyCompletion(run);
			assert.equal(h.messages.length, 0);

			await h.fire("agent_end", { messages: [] });
			await waitFor(() => h.messages.length === 1);
			assert.equal(h.messages.length, 1, "duplicate pending deliveries produce one completion message");
			assert.equal((await h.readRuns())[0]?.deliveryState, "consumed");

			await hooks.notifyCompletion(run);
			assert.equal(h.messages.length, 1, "consumed delivery suppresses later duplicate notifications");
			assert.equal(
				h.events.filter((event) => event.channel === ORCHESTRATION_EVENTS.runSettled).length,
				1,
			);
		},
	);
});
