// Characterization of the registered extension across the lifecycle and its
// public import boundaries, before the subagent refactor moves any production
// code (SUB-01 / R1).
//
// These tests pin observable results, emitted orchestration events and durable
// files for launch, status, wait, interrupt, resume, cancel and clean through
// the lifecycle harness. They also pin the documented public import surface
// (index.ts consumers + orchestrator/events.ts boundary) rather than only the
// factory/__test__ shape.

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import * as path from "node:path";
import { test } from "node:test";

import {
	createUsageAccumulator,
	normalizeRunUsage,
	publishOrchestrationEvent,
	readSessionUsage,
	reconcileUsageSnapshots,
	resolveSubagentWaitRef as orchestratorResolveWaitRef,
	subscribeOrchestrationEvent,
	sumUsage,
	sumUsageAttributions,
	usageFromProvider,
	ORCHESTRATION_EVENTS,
	type RunSettledPayload,
	type RunStartedPayload,
	type SubagentDispatchResult,
} from "../../../orchestrator/events.ts";
import subagentExtension, {
	createSubagentExtension,
	createTurnBudgetGuard,
	getRoleBaselineSkills,
	applyMaxTurnsMargin,
	parseChildMaxTurnsEnv,
	resolveSubagentWaitRef,
	SUBAGENT_MAX_TURNS_MARGIN,
	MAX_TURNS_ENV,
	WORKER_AUTHORIZATION_PREFIX,
	WORKER_LAUNCH_ENV,
	__test__,
	type RunRecord,
} from "../../index.ts";
import * as usageDirect from "../../usage.ts";
import { waitFor } from "../helpers.ts";
import { SESSION_ID, withHarness } from "../support/lifecycle-harness.ts";

test("registered lifecycle: launch, status and wait preserve results, events and files", async () => {
	await withHarness({ maxConcurrent: "1" }, async (h, agentDir) => {
		const runsPath = path.join(agentDir, "subagents", SESSION_ID, "runs.json");

		// Refusals leave nothing launched and emit no start event.
		await assert.rejects(() => h.call("subagent", { task: "   " }), /must not be empty/);
		await assert.rejects(() => h.call("subagent", { task: "x", cwd: "/definitely/not/here" }), /does not exist/);
		assert.equal(h.spawnedRpc.length, 0, "refused launches spawn no worker");
		assert.equal(
			h.events.filter((event) => event.channel === ORCHESTRATION_EVENTS.runStarted).length,
			0,
			"refused launches publish no runStarted",
		);

		const started = await h.call("subagent", { task: "characterize lifecycle" });
		const run = started.details as unknown as RunRecord;
		assert.match(started.text, new RegExp(`Subagent ${run.id} started\\.`));
		assert.ok(started.text.includes("Wait: call subagent_wait"));

		const child = await h.waitForChild(run.id);
		assert.equal(h.spawnedRpc.length, 1, "one registered child spawn");
		assert.equal(h.spawnedRpc[0]!.options.env.PI_ORCHESTRATOR_ROLE, "worker");

		const startedEvents = h.events.filter(
			(event) => event.channel === ORCHESTRATION_EVENTS.runStarted && (event.data as RunStartedPayload).runId === run.id,
		);
		assert.equal(startedEvents.length, 1, "launch publishes exactly one runStarted");
		// runStarted is published when the run is admitted to the registry, before
		// drainQueue flips its persisted status to running.
		assert.equal((startedEvents[0]!.data as RunStartedPayload).status, "queued");

		const persistedAfterLaunch = JSON.parse(await readFile(runsPath, "utf8")) as RunRecord[];
		assert.equal(persistedAfterLaunch.length, 1);
		assert.equal(persistedAfterLaunch[0]!.id, run.id);
		assert.equal(persistedAfterLaunch[0]!.status, "running");
		assert.equal(persistedAfterLaunch[0]!.task, "characterize lifecycle");
		assert.equal(existsSync(run.runDir), true, "launch creates the run directory");

		const listed = await h.call("subagent_status", {});
		assert.ok(listed.text.includes(run.id.slice(0, 8)));
		assert.ok(listed.text.includes("characterize lifecycle"));
		const inspected = await h.call("subagent_status", { id: run.id });
		assert.match(inspected.text, /running/);
		await assert.rejects(
			() => h.call("subagent_status", { id: "ffffffff-ffff-4fff-8fff-ffffffffffff" }),
			/Unknown subagent run/,
		);

		const waitPromise = h.call("subagent_wait", { id: run.id, timeoutMs: 10_000 });
		await h.completeRun(run, { output: "lifecycle result" });
		const waited = await waitPromise;
		assert.equal(waited.details.timedOut, false);
		assert.match(waited.text, /lifecycle result/);
		assert.equal(child.killed, false, "completion does not kill the fixture worker");

		await waitFor(async () => (await h.readRuns())[0]?.deliveryState === "consumed");
		const finalRecord = (await h.readRuns())[0]!;
		assert.equal(finalRecord.status, "completed");
		assert.equal(finalRecord.output, "lifecycle result");
		assert.ok(finalRecord.report?.artifactPath);
		assert.equal(existsSync(finalRecord.report!.artifactPath), true, "report artifact is written");
		assert.equal(h.messages.length, 0, "a claimed wait suppresses the completion message");

		const settled = h.events.filter(
			(event) => event.channel === ORCHESTRATION_EVENTS.runSettled && (event.data as RunSettledPayload).runId === run.id,
		);
		assert.equal(settled.length, 1, "completion publishes runSettled exactly once");
		assert.equal((settled[0]!.data as RunSettledPayload).status, "completed");

		await assert.rejects(
			() => h.call("subagent_wait", { id: "ffffffff-ffff-4fff-8fff-ffffffffffff" }),
			/Unknown subagent run/,
		);
		await assert.rejects(
			() => h.call("subagent_wait", { id: run.id, ids: [run.id] }),
			/either id or ids/,
		);
	});
});

test("registered lifecycle: interrupt, wait, resume, cancel and clean preserve ownership and files", async () => {
	await withHarness({ maxConcurrent: "1", interruptConfirmMs: "5000" }, async (h) => {
		const run = (await h.call("subagent", { task: "interrupt me" })).details as unknown as RunRecord;
		const child = await h.waitForChild(run.id);
		const queued = (await h.call("subagent", { task: "queued behind interrupted" })).details as unknown as RunRecord;
		assert.equal(queued.status, "queued", "interrupted run keeps its concurrency slot");

		child.on("command", (command: Record<string, unknown>) => {
			if (command.type === "abort") child.emitRecord({ type: "agent_settled", aborted: true });
		});

		const waitPromise = h.call("subagent_wait", { id: run.id, timeoutMs: 10_000 });
		const interrupted = await h.call("subagent_interrupt", { id: run.id });
		assert.match(interrupted.text, new RegExp(`Subagent ${run.id} interrupted\\.`));
		const waited = await waitPromise;
		assert.equal(waited.details.timedOut, false);
		assert.match(waited.text, /interrupted/);

		assert.equal(child.killed, false, "the interrupted child still owns its transcript");
		let runs = await h.readRuns();
		assert.equal(runs.find((entry) => entry.id === run.id)?.status, "interrupted");
		assert.equal(runs.find((entry) => entry.id === queued.id)?.status, "queued");

		const refused = await h.call("subagent_resume", { id: run.id, message: "second process" });
		assert.match(refused.text, /still has a live child \(interrupted\)/);
		assert.equal(h.spawnedRpc.length, 1, "a refused resume spawns no second process");

		const steered = await h.call("subagent_resume", { id: run.id, mode: "steer", message: "continue" });
		assert.match(steered.text, /Sent steer message to live subagent/);
		await waitFor(async () => (await h.readRuns()).find((entry) => entry.id === run.id)?.status === "running");
		assert.equal(h.spawnedRpc.length, 1, "steering reuses the same worker");
		assert.ok(child.commands.some((command) => command.type === "abort"));
		assert.ok(child.commands.some((command) => command.type === "prompt"));

		const cancelled = await h.call("subagent_cancel", { id: run.id });
		assert.match(cancelled.text, new RegExp(`Subagent ${run.id} cancelled`));
		assert.equal(child.killed, true, "cancel kills the live worker");
		await waitFor(async () => (await h.readRuns()).find((entry) => entry.id === queued.id)?.status === "running");
		assert.equal(h.spawnedRpc.length, 2, "the queued run launches once the slot frees");

		const again = await h.call("subagent_cancel", { id: run.id });
		assert.match(again.text, /already cancelled/);
		await assert.rejects(
			() => h.call("subagent_cancel", { id: "ffffffff-ffff-4fff-8fff-ffffffffffff" }),
			/Unknown subagent run/,
		);

		const settledStatuses = h.events
			.filter(
				(event) =>
					event.channel === ORCHESTRATION_EVENTS.runSettled &&
					(event.data as RunSettledPayload).runId === run.id,
			)
			.map((event) => (event.data as RunSettledPayload).status);
		assert.deepEqual(settledStatuses, ["interrupted", "cancelled"]);

		runs = await h.readRuns();
		assert.equal(runs.find((entry) => entry.id === run.id)?.status, "cancelled");
		assert.equal(runs.find((entry) => entry.id === queued.id)?.status, "running");

		const cleaned = await h.call("subagent_clean", { delete_files: true });
		assert.match(cleaned.text, /Cleaned 1 settled run\(s\), deleted 1 run dir\(s\), skipped 1/);
		runs = await h.readRuns();
		assert.deepEqual(runs.map((entry) => entry.id), [queued.id], "clean removes the settled record only");
		assert.equal(existsSync(run.runDir), false, "delete_files removes the settled run directory");
		assert.equal(existsSync(queued.runDir), true, "the active run directory survives clean");
	});
});

test("public imports and orchestrator integration preserve the compatibility boundary", async () => {
	// Public extension exports consumed by tests and re-exports.
	assert.equal(typeof subagentExtension, "function");
	assert.equal(typeof createSubagentExtension, "function");
	assert.equal(typeof applyMaxTurnsMargin, "function");
	assert.equal(typeof getRoleBaselineSkills, "function");
	assert.equal(typeof resolveSubagentWaitRef, "function");
	assert.equal(typeof createTurnBudgetGuard, "function");
	assert.equal(typeof parseChildMaxTurnsEnv, "function");
	assert.equal(typeof __test__, "object");
	assert.equal(MAX_TURNS_ENV, "PI_SUBAGENT_MAX_TURNS");
	assert.equal(typeof SUBAGENT_MAX_TURNS_MARGIN, "number");
	assert.equal(typeof WORKER_AUTHORIZATION_PREFIX, "string");
	assert.equal(typeof WORKER_LAUNCH_ENV, "string");

	// orchestrator/events.ts is the documented import boundary for cross-extension
	// consumers; its subagent usage re-exports keep their behavior.
	const raw = { input: 10, output: 5, cacheRead: 2, cacheWrite: 1, totalTokens: 18, cost: { total: 0.1 } };
	assert.deepEqual(normalizeRunUsage(raw), usageDirect.normalizeRunUsage(raw));
	assert.deepEqual(usageFromProvider(raw), usageDirect.usageFromProvider(raw));
	const left = normalizeRunUsage(raw);
	const right = normalizeRunUsage({ input: 1, output: 2, totalTokens: 3, cost: { total: 0.01 } });
	assert.deepEqual(sumUsage(left, right), usageDirect.sumUsage(left, right));
	assert.equal(typeof createUsageAccumulator, "function");
	assert.equal(typeof readSessionUsage, "function");
	assert.equal(typeof reconcileUsageSnapshots, "function");
	assert.equal(typeof sumUsageAttributions, "function");

	const prose = [
		"Subagent 12345678-1234-4123-8123-123456789abc started.",
		'Wait: call subagent_wait({ id: "12345678-1234-4123-8123-123456789abc" }) once.',
	].join("\n");
	assert.equal(orchestratorResolveWaitRef(prose, "run"), resolveSubagentWaitRef(prose, "run"));

	await withHarness({}, async (h) => {
		const settledEvents: RunSettledPayload[] = [];
		subscribeOrchestrationEvent(h.pi as never, ORCHESTRATION_EVENTS.runSettled, (payload) => {
			settledEvents.push(payload);
		});

		let dispatchResult: SubagentDispatchResult | undefined;
		publishOrchestrationEvent(h.pi as never, ORCHESTRATION_EVENTS.subagentDispatch, {
			task: "orchestrated characterization",
			cwd: h.ctx.cwd as string,
			role: "reviewer",
			source: "review-command",
			onDispatched: (result) => {
				dispatchResult = result;
			},
		} as never);
		await waitFor(() => dispatchResult !== undefined);
		assert.equal(dispatchResult?.ok, true);
		const runId = dispatchResult?.runId as string;
		const run = (await h.readRuns()).find((entry) => entry.id === runId)!;
		assert.equal(run.role, "reviewer");
		assert.equal(run.source, "review-command");

		await h.completeRun(run, { output: "orchestrated done" });
		await waitFor(() => settledEvents.some((payload) => payload.runId === runId));
		assert.equal(settledEvents.find((payload) => payload.runId === runId)?.status, "completed");
		assert.ok(
			h.events.some(
				(event) =>
					event.channel === ORCHESTRATION_EVENTS.runStarted &&
					(event.data as RunStartedPayload).runId === runId,
			),
			"orchestrator dispatch observes the subagent runStarted event",
		);
	});
});
