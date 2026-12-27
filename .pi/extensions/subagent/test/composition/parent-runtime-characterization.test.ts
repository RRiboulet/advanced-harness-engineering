// SUB-14 correction characterization of parent session/event ownership.
//
// These cases pin observable behavior that moves out of bootstrap/parent.ts
// when the parent runtime is decomposed into cohesive owners:
//   - session_switch clears deferred completion notifications so a later
//     agent_end cannot deliver a stale subagent-result message;
//   - session_switch fails a deferred parent takeover delivery closed instead
//     of injecting it into the new session.

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { test } from "node:test";

import {
	ORCHESTRATION_EVENTS,
	PARENT_TAKEOVER_MESSAGE_TYPE,
	type RunSettledPayload,
} from "../../../orchestrator/events.ts";
import { type RunRecord } from "../../index.ts";
import { waitFor } from "../helpers.ts";
import { withHarness, type Harness } from "../support/lifecycle-harness.ts";

function enableParentState(h: Harness, state: { idle: boolean; pending?: boolean }): void {
	Object.assign(h.ctx, {
		isIdle: () => state.idle,
		hasPendingMessages: () => state.pending === true,
	});
}

async function withIsolatedHarness<T>(fn: (h: Harness) => Promise<T>): Promise<T> {
	// A non-repository temp cwd keeps settlement from spawning shared-workspace
	// git snapshots; this session/takeover behavior never depends on repo state.
	const cwd = await mkdtemp(path.join(tmpdir(), "subagent-parent-runtime-"));
	try {
		return await withHarness({ cwd }, (h) => fn(h));
	} finally {
		await rm(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
}

test("session_switch clears deferred completion notifications", async () => {
	await withIsolatedHarness(async (h) => {
		await h.fire("agent_start");
		const run = (await h.call("subagent", { task: "deferred notification owner" })).details as unknown as RunRecord;
		await h.waitForChild(run.id);
		await h.completeRun(run, { output: "completed while busy" });
		// `completeRun` waits only for runs.json; settlement persists plans.json
		// and registers the deferred notification afterwards. Wait for the matching
		// settled event so the clearing assertion cannot pass before registration.
		await waitFor(() =>
			h.events.some((event) => {
				if (event.channel !== ORCHESTRATION_EVENTS.runSettled) return false;
				const payload = event.data as RunSettledPayload;
				return payload.runId === run.id && payload.status === "completed";
			}),
		);
		assert.equal(h.messages.length, 0, "completion is deferred while the parent turn is active");

		await h.fire("session_switch");
		await h.fire("agent_end", { messages: [] });
		assert.equal(h.messages.length, 0, "a switched session never receives the old deferred completion");
	});
});

test("session_switch fails pending deferred parent takeover delivery closed", async () => {
	await withIsolatedHarness(async (h) => {
		const parentState = { idle: true, pending: false };
		enableParentState(h, parentState);
		h.setSelectAnswer("Allow parent takeover");
		const run = (
			await h.call("subagent", {
				task: "deferred takeover owner",
				role: "coder",
				tools: ["read"],
			})
		).details as unknown as RunRecord;
		const child = await h.waitForChild(run.id);

		parentState.idle = false;
		const waiting = h.call("subagent_wait", { id: run.id, timeoutMs: 30_000 });
		child.emit("error", new Error("spawn EAGAIN: worker unavailable"));
		await waiting;
		// `offerParentTakeover` persists an intermediate `approved` record before it
		// invokes the delivery handler and persists the deferred output after. Wait
		// for the final record so the pending delivery is registered before the
		// session switch fails it closed.
		await waitFor(async () => {
			const current = (await h.readRuns()).find((candidate) => candidate.id === run.id);
			const takeover = current?.recovery?.takeover;
			return takeover?.status === "approved" && /deferred/i.test(takeover.output ?? "");
		});
		assert.equal(
			h.messages.filter((entry) => entry.message.customType === PARENT_TAKEOVER_MESSAGE_TYPE).length,
			0,
			"takeover stayed deferred while the parent was active",
		);

		await h.fire("session_switch");
		await waitFor(async () => {
			const current = (await h.readRuns()).find((candidate) => candidate.id === run.id);
			return current?.recovery?.takeover?.status === "failed";
		});
		const failed = (await h.readRuns()).find((candidate) => candidate.id === run.id);
		assert.match(failed?.recovery?.takeover?.reason ?? "", /parent session switched/i);
		assert.equal(
			h.messages.filter((entry) => entry.message.customType === PARENT_TAKEOVER_MESSAGE_TYPE).length,
			0,
			"switching the parent session injects no deferred takeover instructions",
		);
		const completed = h.events.filter(
			(event) => event.channel === ORCHESTRATION_EVENTS.parentTakeoverCompleted,
		);
		assert.equal(completed.length, 1, "the failed deferred takeover is reported once");
	});
});
