// SUB-09 lifecycle/worker ownership characterization.
//
// These cases pin the observable distinction between "the wait is complete" and
// "the worker still owns its slot and transcript", plus the controlled prompt
// response rules for an interrupted worker:
//   - interrupting a live run resolves overlapping waits with the interrupted
//     result while the child stays alive, keeps its slot and refuses a second
//     process on its transcript;
//   - a rejected prompt leaves the run interrupted and does not free/respawn
//     the worker; a successful steering prompt reuses the same RPC child.

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "node:test";

import { ORCHESTRATION_EVENTS, type RunSettledPayload } from "../../../orchestrator/events.ts";
import { type RunRecord } from "../../index.ts";
import { waitFor } from "../helpers.ts";
import { withHarness } from "../support/lifecycle-harness.ts";

test("interrupt resolves overlapping waits while the worker keeps its slot and transcript", async () => {
	await withHarness({ maxConcurrent: "1", interruptConfirmMs: "5000", sessionManager: "liveBranch" }, async (h) => {
		const first = (await h.call("subagent", { task: "interrupted owner", handoff: "fork" })).details as unknown as RunRecord;
		const child = await h.waitForChild(first.id);
		assert.ok(first.sessionFile, "forked run owns a transcript");
		assert.equal(existsSync(first.sessionFile), true);
		const queued = (await h.call("subagent", { task: "queued behind interrupted" })).details as unknown as RunRecord;
		assert.equal(queued.status, "queued");

		child.on("command", (command: Record<string, unknown>) => {
			if (command.type === "abort") child.emitRecord({ type: "agent_settled", aborted: true });
		});

		// Overlapping waits observe the same transition; one interrupt settles both.
		const waitA = h.call("subagent_wait", { id: first.id, timeoutMs: 10_000 });
		const waitB = h.call("subagent_wait", { id: first.id, timeoutMs: 10_000 });
		await new Promise((resolve) => setImmediate(resolve));
		const interrupted = await h.call("subagent_interrupt", { id: first.id });
		assert.match(interrupted.text, new RegExp(`Subagent ${first.id} interrupted\\.`));

		const [a, b] = await Promise.all([waitA, waitB]);
		for (const waited of [a, b]) {
			assert.equal(waited.details.timedOut, false);
			assert.match(waited.text, /interrupted/);
		}
		await waitFor(async () => {
			const stored = (await h.readRuns()).find((run) => run.id === first.id);
			return stored?.status === "interrupted" && stored.deliveryState === "consumed";
		});

		// Wait completion is not worker release: the child is alive, holds the
		// slot, keeps the queued run waiting and refuses another process on its transcript.
		assert.equal(child.killed, false, "the interrupted worker is still alive");
		assert.equal(existsSync(first.sessionFile), true, "the transcript remains on disk");
		let runs = await h.readRuns();
		assert.equal(runs.find((run) => run.id === first.id)?.status, "interrupted");
		assert.equal(runs.find((run) => run.id === queued.id)?.status, "queued");
		const refused = await h.call("subagent_resume", { id: first.id, message: "second process" });
		assert.match(refused.text, /still has a live child \(interrupted\)/);
		assert.equal(h.spawnedRpc.length, 1, "a refused second process must not spawn");

		const settled = h.events
			.filter(
				(event) =>
					event.channel === ORCHESTRATION_EVENTS.runSettled &&
					(event.data as RunSettledPayload).runId === first.id,
			)
			.map((event) => (event.data as RunSettledPayload).status);
		assert.deepEqual(settled, ["interrupted"], "the interrupt transition is announced once");

		// Only cancel releases the worker slot; then the queued run launches.
		await h.call("subagent_cancel", { id: first.id });
		assert.equal(child.killed, true, "cancel kills the still-owned worker");
		await waitFor(async () => (await h.readRuns()).find((run) => run.id === queued.id)?.status === "running");
		await h.waitForChild(queued.id);
		assert.equal(h.spawnedRpc.length, 2);
		runs = await h.readRuns();
		assert.equal(runs.find((run) => run.id === first.id)?.status, "cancelled");
	});
});

test("controlled prompt failure keeps a run interrupted; successful steering reuses the worker", async () => {
	await withHarness({ interruptConfirmMs: "5000" }, async (h) => {
		const run = (await h.call("subagent", { task: "prompt control" })).details as unknown as RunRecord;
		const child = await h.waitForChild(run.id);
		let rejectNextPrompt = false;
		child.on("command", (command: Record<string, unknown>) => {
			if (command.type === "abort") {
				child.emitRecord({ type: "agent_settled", aborted: true });
			} else if (command.type === "prompt" && rejectNextPrompt) {
				rejectNextPrompt = false;
				child.emitRecord({
					id: command.id,
					type: "response",
					command: "prompt",
					success: false,
					error: "prompt rejected",
				});
			}
		});

		await h.call("subagent_interrupt", { id: run.id });
		await waitFor(async () => (await h.readRuns())[0]?.status === "interrupted");

		rejectNextPrompt = true;
		await assert.rejects(
			() => h.call("subagent_resume", { id: run.id, mode: "follow_up", message: "rejected prompt" }),
			/prompt rejected/,
		);
		assert.equal((await h.readRuns())[0]?.status, "interrupted", "a rejected prompt must not mark the run running");
		assert.equal(h.spawnedRpc.length, 1, "a rejected prompt must not spawn another worker");
		assert.equal(child.killed, false);

		const steered = await h.call("subagent_resume", { id: run.id, mode: "steer", message: "continue" });
		assert.match(steered.text, /Sent steer message to live subagent/);
		await waitFor(async () => (await h.readRuns())[0]?.status === "running");
		assert.equal(h.spawnedRpc.length, 1, "a successful steering prompt reuses the same worker");
		assert.equal(h.rpcChildren.get(run.id), child);
		assert.equal(child.killed, false);
	});
});
