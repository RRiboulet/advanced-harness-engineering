// Result finalisation: an RPC child's settlement reaching the parent,
// fire-and-forget notification delivery, usage accounting on cancel/exit, and
// deliveryState consumption.

import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import * as path from "node:path";
import { test } from "node:test";

import { type RunRecord } from "../../index.ts";
import { ORCHESTRATION_EVENTS, type RunSettledPayload } from "../../../orchestrator/events.ts";
import { waitFor, withTempAgentDir } from "../helpers.ts";
import { createHarness, waitForCompletionMessage, withHarness, writeChildSession } from "../support/lifecycle-harness.ts";

test("a child result finalizes the run and notifies the main session", async () => {
	await withHarness(undefined, async (h) => {
		const run = (await h.call("subagent", { task: "long task" })).details as unknown as RunRecord;
		await h.completeRun(run, {
			output: "the answer is 42",
			provider: "example",
			model: "child/model",
		});

		const finalized = (await h.readRuns())[0];
		assert.equal(finalized.status, "completed");
		assert.equal(finalized.output, "the answer is 42");
		assert.equal(finalized.model, "child/model");
		assert.ok(finalized.finishedAt);

		const notification = await waitForCompletionMessage(h);
		assert.equal(notification?.message.customType, "subagent-result");
		// Unawaited fire-and-forget runs deliver via nextTurn without triggering an extra turn.
		assert.deepEqual(notification?.options, { deliverAs: "nextTurn", triggerTurn: false });
		// The notification points at the run rather than inlining its output, and says
		// how to collect it: subagent_status({ id }) is now the route.
		assert.ok(!String(notification?.message.content).includes("the answer is 42"));
		assert.ok(String(notification?.message.content).includes(`subagent_status({ id: "${finalized.id}" })`));
	});
});

test("a failed child result keeps the error visible", async () => {
	await withHarness(undefined, async (h) => {
		const run = (await h.call("subagent", { task: "will fail" })).details as unknown as RunRecord;
		await h.failRun(run, { error: "provider exploded", stopReason: "error" });

		assert.match((await h.readRuns())[0].error ?? "", /provider exploded/);
		const notification = await waitForCompletionMessage(h);
		assert.ok(String(notification.message.content).includes("provider exploded"));
	});
});

test("a fire-and-forget run delivers once with deliverAs nextTurn and triggerTurn false", async () => {
	await withHarness(undefined, async (h) => {
		const run = (await h.call("subagent", { task: "quiet finish" })).details as unknown as RunRecord;
		assert.equal(run.deliveryState, "unconsumed");
		await h.completeRun(run, { output: "ok" });
		await waitForCompletionMessage(h);

		assert.equal(h.messages.length, 1, "fire-and-forget run sends one completion message");
		assert.deepEqual(h.messages[0]?.options, { deliverAs: "nextTurn", triggerTurn: false });
		assert.equal((await h.readRuns())[0].deliveryState, "consumed");
		assert.match(
			String(h.messages[0]?.message.content),
			new RegExp(`subagent_status\\({ id: "${run.id}" }\\)`),
			"and it is told how to collect the result",
		);
	});
});

test("a cancelled run reports the usage it burned before it was stopped", async () => {
	await withHarness(undefined, async (h) => {
		const run = (await h.call("subagent", { task: "burns tokens, then cancelled" })).details as unknown as RunRecord;
		const sessionFile = await writeChildSession(run, [
			{ input: 300, output: 100, cost: 0.02 },
			{ input: 200, output: 50, cost: 0.03 },
		]);

		await h.call("subagent_cancel", { id: run.id });
		await waitFor(async () => (await h.readRuns())[0].status === "cancelled");
		const cancelled = (await h.readRuns())[0];
		assert.equal(cancelled.usage?.totalTokens, 650, "cancel must not discard what the child already spent");
		assert.equal(cancelled.usage?.turns, 2);
		assert.equal(cancelled.sessionFile, sessionFile, "the discovered session file is recorded, so status and clean can see it");
	});
});

test("a run exiting unexpectedly still reports its usage", async () => {
	await withHarness(undefined, async (h) => {
		const run = (await h.call("subagent", { task: "dies after spending" })).details as unknown as RunRecord;
		await writeChildSession(run, [{ input: 400, output: 100 }]);

		const child = await h.waitForChild(run.id);
		child.exitWith(1);
		await waitFor(async () => (await h.readRuns())[0]?.status === "failed");
		const failed = (await h.readRuns())[0];
		assert.equal(failed.usage?.totalTokens, 500, "an unexpected exit is not evidence of zero tokens");
	});
});

test("settling a run emits ORCHESTRATION_EVENTS.runSettled with status and usage", async () => {
	await withHarness(undefined, async (h) => {
		const run = (await h.call("subagent", { task: "emits settled event" })).details as unknown as RunRecord;
		const usage = { input: 100, output: 50, cacheRead: 0, cacheWrite: 0, totalTokens: 150, cost: { total: 0.01 } };
		await h.emitRpcEvent(run, {
			type: "message_end",
			message: {
				role: "assistant",
				usage,
			},
		});
		const sessionFile = path.join(run.runDir, "session", `2026-01-01T00-00-00-000Z_${run.id}.jsonl`);
		await mkdir(path.dirname(sessionFile), { recursive: true });
		await writeFile(
			sessionFile,
			`${[
				{ type: "session", version: 3, id: run.id, cwd: run.cwd },
				{ type: "model_change", id: `mc-${run.id}`, provider: run.provider, modelId: run.model },
				{ type: "message", message: { role: "assistant", provider: run.provider, model: run.model, usage } },
			]
				.map((record) => JSON.stringify(record))
				.join("\n")}\n`,
			"utf8",
		);
		await h.completeRun(run, { output: "done" });

		const findSettledEvent = () => h.events.find(
			(ev) => ev.channel === ORCHESTRATION_EVENTS.runSettled && (ev.data as RunSettledPayload).runId === run.id,
		);
		await waitFor(() => findSettledEvent() !== undefined);
		const settledEvent = findSettledEvent();
		assert.ok(settledEvent, "runSettled event must be emitted");
		const payload = settledEvent.data as RunSettledPayload;
		assert.equal(payload.status, "completed");
		assert.equal((await h.readRuns())[0]?.usage?.totalTokens, 150);
		assert.equal((await h.readRuns())[0]?.usage?.incomplete, false);
	});
});

test("subagent_status({ id }) marks a settled run consumed and persists across reload", async () => {
	await withTempAgentDir(async () => {
		const h1 = await createHarness();
		let runId = "";
		try {
			const run = (await h1.call("subagent", { task: "settled status consume" })).details as unknown as RunRecord;
			runId = run.id;
			await h1.completeRun(run, { output: "final output" });
			await waitForCompletionMessage(h1);
			assert.equal(h1.messages.length, 1);

			const status = await h1.call("subagent_status", { id: run.id, includeOutput: true });
			assert.equal((status.details.runs as RunRecord[])[0]?.deliveryState, "consumed");
			assert.match(status.text, /final output/);
		} finally {
			await h1.shutdown();
		}

		// Reloading from disk keeps deliveryState = "consumed" and does not re-notify.
		const h2 = await createHarness();
		try {
			const reloadedStatus = await h2.call("subagent_status", { id: runId });
			assert.equal((reloadedStatus.details.runs as RunRecord[])[0]?.deliveryState, "consumed");
			assert.equal(h2.messages.length, 0);
		} finally {
			await h2.shutdown();
		}
	});
});

test("subagent_status({ id }) on a running run does NOT consume it, so fire-and-forget settlement still notifies once", async () => {
	await withHarness(undefined, async (h) => {
		const run = (await h.call("subagent", { task: "inspect while running" })).details as unknown as RunRecord;
		const liveStatus = await h.call("subagent_status", { id: run.id });
		assert.equal((liveStatus.details.runs as RunRecord[])[0]?.status, "running");
		assert.equal((liveStatus.details.runs as RunRecord[])[0]?.deliveryState, "unconsumed");

		await h.completeRun(run, { output: "done" });
		const msg = await waitForCompletionMessage(h);
		assert.deepEqual(msg.options, { deliverAs: "nextTurn", triggerTurn: false });
		assert.equal(h.messages.length, 1);
	});
});

test("run settling during active parent turn and collected via subagent_wait({ id }) suppresses stale follow-up on agent_end", async () => {
	await withHarness(undefined, async (h) => {
		await h.fire("agent_start");
		const run = (await h.call("subagent", { task: "collected by wait during turn" })).details as unknown as RunRecord;
		await h.completeRun(run, { output: "already collected" });

		// While the parent turn is still active, no completion message is queued yet.
		assert.equal(h.messages.length, 0);
		assert.equal((await h.readRuns())[0]?.deliveryState, "unconsumed");

		const waited = await h.call("subagent_wait", { id: run.id, timeoutMs: 1000 });
		assert.match(waited.text, /already collected/);
		assert.equal((await h.readRuns())[0]?.deliveryState, "consumed");

		await h.fire("agent_end", { messages: [] });
		assert.equal(h.messages.length, 0, "no stale completion notification after subagent_wait collected the run");
		assert.equal((await h.readRuns())[0]?.deliveryState, "consumed");
	});
});

test("run settling during active parent turn and collected via subagent_status({ id }) suppresses stale follow-up on agent_end", async () => {
	await withHarness(undefined, async (h) => {
		await h.fire("agent_start");
		const run = (await h.call("subagent", { task: "collected by status during turn" })).details as unknown as RunRecord;
		await h.completeRun(run, { output: "status collected" });

		assert.equal(h.messages.length, 0);
		assert.equal((await h.readRuns())[0]?.deliveryState, "unconsumed");

		const status = await h.call("subagent_status", { id: run.id, includeOutput: true });
		assert.match(status.text, /status collected/);
		assert.equal((await h.readRuns())[0]?.deliveryState, "consumed");

		await h.fire("agent_end", { messages: [] });
		assert.equal(h.messages.length, 0, "no stale completion notification after subagent_status collected the run");
		assert.equal((await h.readRuns())[0]?.deliveryState, "consumed");
	});
});

test("run settling during active parent turn and NOT collected before agent_end delivers one nextTurn message on agent_end", async () => {
	await withHarness(undefined, async (h) => {
		await h.fire("agent_start");
		const run = (await h.call("subagent", { task: "uncollected during turn" })).details as unknown as RunRecord;
		await h.completeRun(run, { output: "waiting for turn end" });

		assert.equal(h.messages.length, 0, "notification is deferred while parent turn is active");
		assert.equal((await h.readRuns())[0]?.deliveryState, "unconsumed");

		await h.fire("agent_end", { messages: [] });
		const msg = await waitForCompletionMessage(h);
		assert.equal(h.messages.length, 1);
		assert.deepEqual(msg.options, { deliverAs: "nextTurn", triggerTurn: false });
		assert.equal((await h.readRuns())[0]?.deliveryState, "consumed");
	});
});

test("run settling while parent is idle after agent_end sends completion message immediately", async () => {
	await withHarness(undefined, async (h) => {
		await h.fire("agent_start");
		const run = (await h.call("subagent", { task: "settles after agent_end" })).details as unknown as RunRecord;
		await h.fire("agent_end", { messages: [] });
		assert.equal(h.messages.length, 0);

		await h.completeRun(run, { output: "idle settlement" });
		const msg = await waitForCompletionMessage(h);
		assert.equal(h.messages.length, 1);
		assert.deepEqual(msg.options, { deliverAs: "nextTurn", triggerTurn: false });
		assert.equal((await h.readRuns())[0]?.deliveryState, "consumed");
	});
});
