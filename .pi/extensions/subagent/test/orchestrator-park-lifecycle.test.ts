// Cross-factory lifecycle: the real subagent publisher drives the real
// orchestrator subscriber over one in-process bus.
//
// The factory tests in orchestrator-gate.test.ts hand-emit the run lifecycle
// events; this file proves the ordering the design depends on, with the two
// extensions loaded into one fake host. It is the test that would have caught a
// subscription registered too late, a payload with the wrong run id, or a
// terminal status that never reaches the parked parent.

import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { test } from "node:test";

import { gateConfigPath } from "../../orchestrator/config.ts";
import { ORCHESTRATION_EVENTS, type RunSettledPayload } from "../../orchestrator/events.ts";
import { GATE_ENTRY_TYPE, type GateVerdict } from "../../orchestrator/gate.ts";
import orchestratorExtension from "../../orchestrator/index.ts";
import type { RunRecord } from "../index.ts";
import { waitFor, withEnv } from "./helpers.ts";
import { waitForCompletionMessage, withHarness } from "./lifecycle-harness.ts";

async function withGateProject<T>(block: Record<string, unknown>, fn: (cwd: string) => Promise<T>): Promise<T> {
	const cwd = await mkdtemp(path.join(tmpdir(), "orchestrator-park-lifecycle-"));
	try {
		await mkdir(path.join(cwd, ".pi", "todos"), { recursive: true });
		await writeFile(gateConfigPath(cwd), JSON.stringify({ version: 1, block }));
		await writeFile(
			path.join(cwd, ".pi", "todos", "aaaaaaaa.md"),
			`${JSON.stringify({ id: "aaaaaaaa", title: "finish", status: "open" })}\n`,
		);
		return await fn(cwd);
	} finally {
		await rm(cwd, { recursive: true, force: true });
	}
}

/** A project that opted into parking explicitly (ticket 01 spelling). */
async function withParkingProject<T>(fn: (cwd: string) => Promise<T>): Promise<T> {
	return withGateProject({ openTodos: true, waitForSubagents: true }, fn);
}

function verdictOf(result: unknown): GateVerdict {
	const proposal = (result ?? {}) as { entries?: unknown[] };
	const entry = (proposal.entries ?? []).find(
		(candidate) => (candidate as { customType?: string }).customType === GATE_ENTRY_TYPE,
	) as { data?: GateVerdict } | undefined;
	assert.ok(entry?.data, "the settlement must record a gate verdict");
	return entry.data;
}

test("a real subagent run parks the orchestrator, and cancelling it wakes the parent", async () => {
	await withParkingProject(async (cwd) => {
		await withHarness({ cwd, maxConcurrent: "4" }, async (h) => {
			// The subagent factory is already loaded and its own session_start has run.
			// Loading the orchestrator now registers its subscriptions; the second
			// session_start lets it reconstruct from the branch the same way a real
			// host would on startup.
			orchestratorExtension(h.pi as never);
			await h.fire("session_start", {});

			const { details } = await h.call("subagent", { task: "work" });
			const run = details as unknown as RunRecord;

			const parked = verdictOf(
				await h.fire("agent_before_settle", {
					entries: [],
					continue: false,
					outcome: "completed",
					context: {},
				}),
			);
			assert.equal(parked.scope, "parent");
			assert.equal(parked.parked, true, "a live run the subagent actually started must park the gate");
			assert.deepEqual(parked.liveRuns, [run.id]);
			assert.equal(parked.attempts, 0);
			assert.equal(h.messages.length, 0, "parking sends nothing");

			await h.call("subagent_cancel", { id: run.id });
			const wake = h.messages.find((message) => message.message.customType === "orchestrator-resume");
			assert.ok(wake, "the cancel must publish a terminal event that wakes the parked parent");
			assert.equal(wake.options?.triggerTurn, true);
			assert.match(String(wake.message.content), new RegExp(run.id));
		});
	});
});

test("parking then settling cleanly without parking does not wake when the live subagent later finishes", async () => {
	await withParkingProject(async (cwd) => {
		await withHarness({ cwd, maxConcurrent: "4" }, async (h) => {
			orchestratorExtension(h.pi as never);
			await h.fire("session_start", {});

			const { details } = await h.call("subagent", { task: "work" });
			const run = details as unknown as RunRecord;

			const parked = verdictOf(
				await h.fire("agent_before_settle", {
					entries: [],
					continue: false,
					outcome: "completed",
					context: {},
				}),
			);
			assert.equal(parked.parked, true);

			// Close the open todo and bypass delegation for this turn (!direct) so the
			// next settlement settles cleanly without parking (under default enforce
			// mode, live workers otherwise keep parking while waitForSubagents is true).
			await writeFile(
				path.join(cwd, ".pi", "todos", "aaaaaaaa.md"),
				`${JSON.stringify({ id: "aaaaaaaa", title: "finish", status: "closed" })}\n`,
			);
			await h.fire("before_agent_start", { prompt: "!direct settle cleanly without waiting" });
			const clean = verdictOf(
				await h.fire("agent_before_settle", {
					entries: [],
					continue: false,
					outcome: "completed",
					context: {},
				}),
			);
			assert.equal(clean.parked, false);
			assert.equal(clean.decision, "report");

			await h.call("subagent_cancel", { id: run.id });
			const wake = h.messages.find((message) => message.message.customType === "orchestrator-resume");
			assert.equal(wake, undefined, "finishing a live subagent after a non-parked settlement must not send a wake turn");
		});
	});
});

test("parking then switching branch via session_tree does not wake when the live subagent later finishes", async () => {
	await withParkingProject(async (cwd) => {
		await withHarness({ cwd, maxConcurrent: "4" }, async (h) => {
			orchestratorExtension(h.pi as never);
			await h.fire("session_start", {});

			const { details } = await h.call("subagent", { task: "work" });
			const run = details as unknown as RunRecord;

			const parked = verdictOf(
				await h.fire("agent_before_settle", {
					entries: [],
					continue: false,
					outcome: "completed",
					context: {},
				}),
			);
			assert.equal(parked.parked, true);

			await h.fire("session_tree", {});
			await h.call("subagent_cancel", { id: run.id });
			const wake = h.messages.find((message) => message.message.customType === "orchestrator-resume");
			assert.equal(wake, undefined, "switching branch via session_tree must clear stale parked state");
		});
	});
});

// --- R4 (ticket 05): parking is the default, explicit false keeps blocking ---

test("R4 default (no explicit waitForSubagents): a real subagent run parks the orchestrator and wakes the parent when it settles", async () => {
	// `block` names no waitForSubagents key: since ticket 05 (spec R4) the
	// absent key defaults to true, so this project parks by default.
	await withGateProject({ openTodos: true }, async (cwd) => {
		await withHarness({ cwd, maxConcurrent: "4" }, async (h) => {
			orchestratorExtension(h.pi as never);
			await h.fire("session_start", {});

			const { details } = await h.call("subagent", { task: "work" });
			const run = details as unknown as RunRecord;

			const parked = verdictOf(
				await h.fire("agent_before_settle", {
					entries: [],
					continue: false,
					outcome: "completed",
					context: {},
				}),
			);
			assert.equal(parked.scope, "parent");
			assert.equal(parked.parked, true, "the R4 default parks on a live run the subagent actually started");
			assert.deepEqual(parked.liveRuns, [run.id]);
			assert.equal(parked.attempts, 0, "parking spends no gate attempt");
			assert.equal(h.messages.length, 0, "parking sends nothing");

			await h.call("subagent_cancel", { id: run.id });
			const wake = h.messages.find((message) => message.message.customType === "orchestrator-resume");
			assert.ok(wake, "the last live run settling must wake the parked parent");
			assert.equal(wake.options?.triggerTurn, true);
			assert.match(String(wake.message.content), new RegExp(run.id));
		});
	});
});

test("R4 explicit waitForSubagents: false: a live subagent run blocks the settlement with run-ID guidance and never wakes", async () => {
	await withEnv({ PI_ORCHESTRATOR_DELEGATION: "enforce" }, async () => {
		await withGateProject({ openTodos: true, waitForSubagents: false }, async (cwd) => {
			await withHarness({ cwd, maxConcurrent: "4" }, async (h) => {
				orchestratorExtension(h.pi as never);
				await h.fire("session_start", {});

				const { details } = await h.call("subagent", { task: "work" });
				const run = details as unknown as RunRecord;

				const result = (await h.fire("agent_before_settle", {
					entries: [],
					continue: false,
					outcome: "completed",
					context: {},
				})) as { entries?: unknown[]; continue?: boolean };
				assert.equal(result.continue, true, "explicit false keeps the old blocking behavior");
				const gateMsg = (result.entries ?? []).find(
					(entry) => (entry as { customType?: string }).customType === "orchestrator-delegation-gate",
				) as { content?: string } | undefined;
				assert.ok(gateMsg, "the delegation settle gate emits its continuation guidance");
				assert.match(gateMsg.content ?? "", new RegExp(run.id));
				assert.match(gateMsg.content ?? "", /subagent_wait|subagent_status/);

				await h.call("subagent_cancel", { id: run.id });
				const wake = h.messages.find((message) => message.message.customType === "orchestrator-resume");
				assert.equal(wake, undefined, "nothing parked under explicit false, so the cancel never wakes");
			});
		});
	});
});

test("R4 default: an aborted parent run clears the park so a later subagent settle does not wake", async () => {
	await withGateProject({ openTodos: true }, async (cwd) => {
		await withHarness({ cwd, maxConcurrent: "4" }, async (h) => {
			orchestratorExtension(h.pi as never);
			await h.fire("session_start", {});

			const { details } = await h.call("subagent", { task: "work" });
			const run = details as unknown as RunRecord;

			const parked = verdictOf(
				await h.fire("agent_before_settle", {
					entries: [],
					continue: false,
					outcome: "completed",
					context: {},
				}),
			);
			assert.equal(parked.parked, true);

			// Aborting skips agent_before_settle, so nothing else would disarm the park.
			await h.fire("agent_settled", { aborted: true });
			await h.call("subagent_cancel", { id: run.id });
			const wake = h.messages.find((message) => message.message.customType === "orchestrator-resume");
			assert.equal(wake, undefined, "the user aborted; a late child must not pull them back into a run");
		});
	});
});

test("parked parent + last live run completes normally while idle: single orchestrator-resume, zero subagent-result, status still has full output", async () => {
	await withParkingProject(async (cwd) => {
		await withHarness({ cwd, maxConcurrent: "4" }, async (h) => {
			orchestratorExtension(h.pi as never);
			await h.fire("session_start", {});

			const { details } = await h.call("subagent", { task: "work" });
			const run = details as unknown as RunRecord;

			const parked = verdictOf(
				await h.fire("agent_before_settle", {
					entries: [],
					continue: false,
					outcome: "completed",
					context: {},
				}),
			);
			assert.equal(parked.parked, true);
			assert.equal(h.messages.length, 0);

			await h.completeRun(run, { output: "final parked answer" });
			await waitForCompletionMessage(h);

			const resumeMessages = h.messages.filter((m) => m.message.customType === "orchestrator-resume");
			const resultMessages = h.messages.filter((m) => m.message.customType === "subagent-result");
			assert.equal(resumeMessages.length, 1, "orchestrator-resume must fire once");
			assert.equal(resumeMessages[0]?.options?.triggerTurn, true);
			assert.equal(resultMessages.length, 0, "subagent-result must be suppressed when orchestrator claims wake");
			assert.equal(h.messages.length, 1, "exactly one followUp message total");

			// A subsequent agent_end must not emit a delayed subagent-result.
			await h.fire("agent_end", {});
			const resultMessagesAfterEnd = h.messages.filter((m) => m.message.customType === "subagent-result");
			assert.equal(resultMessagesAfterEnd.length, 0, "subagent-result must not replay on subsequent agent_end");

			// subagent_status({ id }) still returns the run's full output.
			const status = await h.call("subagent_status", { id: run.id, includeOutput: true });
			assert.match(status.text, /final parked answer/);
		});
	});
});

test("unparked parent + run completes normally while idle: subagent-result still fires once", async () => {
	await withParkingProject(async (cwd) => {
		await withHarness({ cwd, maxConcurrent: "4" }, async (h) => {
			orchestratorExtension(h.pi as never);
			await h.fire("session_start", {});

			const { details } = await h.call("subagent", { task: "fire and forget" });
			const run = details as unknown as RunRecord;

			// Parent never parked (no agent_before_settle).
			await h.completeRun(run, { output: "unparked answer" });
			await waitForCompletionMessage(h);

			const resumeMessages = h.messages.filter((m) => m.message.customType === "orchestrator-resume");
			const resultMessages = h.messages.filter((m) => m.message.customType === "subagent-result");
			assert.equal(resumeMessages.length, 0, "unparked parent must not get orchestrator-resume");
			assert.equal(resultMessages.length, 1, "unparked idle completion must still emit subagent-result once");
		});
	});
});

test("parked parent + two live runs: run 1 finishes while run 2 runs, then run 2 finishes -> orchestrator wakes once with no duplicate subagent-result for run 2", async () => {
	await withParkingProject(async (cwd) => {
		await withHarness({ cwd, maxConcurrent: "4" }, async (h) => {
			orchestratorExtension(h.pi as never);
			await h.fire("session_start", {});

			const run1 = (await h.call("subagent", { task: "first" })).details as unknown as RunRecord;
			const run2 = (await h.call("subagent", { task: "second" })).details as unknown as RunRecord;

			const parked = verdictOf(
				await h.fire("agent_before_settle", {
					entries: [],
					continue: false,
					outcome: "completed",
					context: {},
				}),
			);
			assert.equal(parked.parked, true);
			assert.equal(parked.liveRuns?.length, 2);

			await h.completeRun(run1, { output: "first answer" });
			// Check for a premature wake only after the orchestrator has seen run 1 settle.
			await waitFor(() => h.events.some(
				(ev) => ev.channel === ORCHESTRATION_EVENTS.runSettled && (ev.data as RunSettledPayload).runId === run1.id,
			));
			assert.equal(
				h.messages.filter((m) => m.message.customType === "orchestrator-resume").length,
				0,
				"orchestrator must not wake while run 2 is still running",
			);

			await h.completeRun(run2, { output: "second answer" });
			await waitForCompletionMessage(h);
			const resumeMessages = h.messages.filter((m) => m.message.customType === "orchestrator-resume");
			assert.equal(resumeMessages.length, 1, "orchestrator must wake once when run 2 finishes");
			assert.match(String(resumeMessages[0]?.message.content), new RegExp(run1.id));
			assert.match(String(resumeMessages[0]?.message.content), new RegExp(run2.id));

			const resultMessages = h.messages.filter((m) => m.message.customType === "subagent-result");
			assert.equal(resultMessages.length, 0, "no run settling while parked may emit subagent-result");
		});
	});
});
