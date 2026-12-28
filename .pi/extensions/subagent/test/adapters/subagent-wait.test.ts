import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import * as path from "node:path";
import { test } from "node:test";

import { resolveSubagentWaitRef, type PlanRecord, type RunRecord } from "../../index.ts";
import { waitFor } from "../helpers.ts";
import { completeRun, withHarness } from "../support/lifecycle-harness.ts";

test("subagent_wait claims deliveryState synchronously and suppresses duplicate subagent-result wakeups", async () => {
	await withHarness(undefined, async (h) => {
		const run = (await h.call("subagent", { task: "claimed synchronously" })).details as unknown as RunRecord;
		await h.waitForChild(run.id);

		const waitPromise = h.call("subagent_wait", { id: run.id, timeoutMs: 10_000 });
		await waitFor(async () => {
			const status = await h.call("subagent_status", { id: run.id });
			const runs = status.details.runs as RunRecord[] | undefined;
			return runs?.[0]?.deliveryState === "wait_claimed";
		});

		await h.completeRun(run, { output: "done once" });
		const waited = await waitPromise;
		assert.equal(waited.details.timedOut, false);
		assert.match(waited.text, /done once/);

		const finalRun = (await h.readRuns()).find((r) => r.id === run.id);
		assert.equal(finalRun?.deliveryState, "consumed");
		assert.equal(h.messages.length, 0, "no duplicate subagent-result wakeup when wait claimed the run");
	});
});

test("aborted multi-id subagent_wait releases or notifies already-settled runs without stranding wait_claimed", async () => {
	await withHarness({ maxConcurrent: "2" }, async (h) => {
		const a = (await h.call("subagent", { task: "settles before abort" })).details as unknown as RunRecord;
		const b = (await h.call("subagent", { task: "stays running on abort" })).details as unknown as RunRecord;
		await h.waitForChild(a.id);
		await h.waitForChild(b.id);

		const ac = new AbortController();
		const waitPromise = h.call("subagent_wait", { ids: [a.id, b.id], timeoutMs: 10_000 }, ac.signal);

		await h.completeRun(a, { output: "a finished" });
		await waitFor(async () => (await h.readRuns()).find((r) => r.id === a.id)?.status === "completed");
		assert.equal(h.messages.length, 0, "claimed run a did not notify while wait was active");

		ac.abort();
		let abortErr: unknown;
		try {
			await waitPromise;
		} catch (err) {
			abortErr = err;
		}
		assert.ok(abortErr instanceof Error, "aborted multi-id subagent_wait must reject with an Error");
		assert.match(abortErr.message, /^Subagent wait aborted\./);
		assert.ok(abortErr.message.includes(b.id), "abort message must name still-running run b");
		assert.ok(!abortErr.message.includes(a.id), "abort message must not list already-settled run a");
		assert.match(abortErr.message, /running/i);
		assert.match(abortErr.message, /still running/i);
		assert.match(abortErr.message, /subagent_status/);
		assert.match(abortErr.message, /subagent_cancel/);

		await waitFor(() => h.messages.length === 1);
		const runs = await h.readRuns();
		const runA = runs.find((r) => r.id === a.id);
		const runB = runs.find((r) => r.id === b.id);
		assert.equal(runA?.deliveryState, "consumed", "settled run a must not be stranded in wait_claimed");
		assert.equal(runB?.deliveryState, "unconsumed", "still-running run b must return to unconsumed");
	});
});

test("subagent_wait accepts timeoutMs > 600_000 and timeout output includes elapsed, turn, tool phase, and timeoutMs hint", async () => {
	await withHarness(undefined, async (h) => {
		const run = (await h.call("subagent", { task: "long tool call" })).details as unknown as RunRecord;
		await h.waitForChild(run.id);

		await h.emitRpcEvent(run, { type: "turn_start" });
		await h.emitRpcEvent(run, { type: "turn_start" });
		await h.emitRpcEvent(run, {
			type: "tool_execution_start",
			toolCallId: "t-long",
			toolName: "bash",
			args: { command: "npm test" },
		});
		await waitFor(() => (h.renderWidget() ?? [])[0]?.includes("bash"));

		// Verify timeoutMs > 600_000 is accepted without capping down
		const ac = new AbortController();
		const longWait = h.call("subagent_wait", { id: run.id, timeoutMs: 900_000 }, ac.signal);
		ac.abort();
		let abortErr: unknown;
		try {
			await longWait;
		} catch (err) {
			abortErr = err;
		}
		assert.ok(abortErr instanceof Error, "aborted single-run subagent_wait must reject with an Error");
		assert.match(abortErr.message, /^Subagent wait aborted\./);
		assert.ok(abortErr.message.includes(run.id), "abort message must name still-running run ID");
		assert.match(abortErr.message, /status:\s*running/);
		assert.match(abortErr.message, /phase:\s*active.*\(bash\)/);
		assert.match(abortErr.message, /still running/i);
		assert.match(abortErr.message, /subagent_status/);
		assert.match(abortErr.message, /subagent_cancel/);
		const runAfterAbort = (await h.readRuns()).find((r) => r.id === run.id);
		assert.equal(runAfterAbort?.deliveryState, "unconsumed", "aborted single run must return to unconsumed");

		// Now trigger an immediate timeout to inspect the formatted timeout message
		const timedOut = await h.call("subagent_wait", { id: run.id, timeoutMs: 1 });
		assert.equal(timedOut.details.timedOut, true);
		assert.match(timedOut.text, /did not settle within 1ms/);
		assert.match(timedOut.text, /elapsed:\s*\d+[smh]/);
		assert.match(timedOut.text, /turn 2/);
		assert.match(timedOut.text, /phase:\s*active.*\(bash\)/);
		assert.match(timedOut.text, /timeoutMs:\s*1800000/);
	});
});

test("resolveSubagentWaitRef handles plain IDs, short prefixes, and subagent() start prose", () => {
	const uuid = "12345678-1234-4123-8123-123456789abc";
	assert.equal(resolveSubagentWaitRef(`  ${uuid}  `, "run"), uuid);
	assert.equal(resolveSubagentWaitRef("12345678", "run"), "12345678");
	assert.equal(resolveSubagentWaitRef(uuid, "plan"), uuid);

	const runProse = [
		`Subagent ${uuid} started.`,
		"Model: openai/gpt-4o (medium)",
		"Attach: pi --attach 12345678",
		`Wait: call subagent_wait({ id: "${uuid}" }) once to collect the result`,
	].join("\n");
	assert.equal(resolveSubagentWaitRef(runProse, "run"), uuid);

	const queuedProse = [
		`Subagent ${uuid} queued (8/8 active; an interrupted run counts as active until it is cancelled).`,
		"Model: openai/gpt-4o (medium)",
		"Attach: pi --attach 12345678",
		`Wait: call subagent_wait({ id: "${uuid}" }) once to collect the result`,
	].join("\n");
	assert.equal(resolveSubagentWaitRef(queuedProse, "run"), uuid);

	const planProse = [
		`Plan ${uuid} started: 2 step(s), policy stop.`,
		"  1. a  run-1  running",
		`Wait: call subagent_wait({ plan: "${uuid}" }) once — it returns when every step is over.`,
	].join("\n");
	assert.equal(resolveSubagentWaitRef(planProse, "plan"), uuid);
});

test("subagent_wait accepts start prose strings for id, ids, plan, and plan-prose passed to id", async () => {
	await withHarness({ maxConcurrent: "3" }, async (h) => {
		const startedA = await h.call("subagent", { task: "task a" });
		const runA = startedA.details as unknown as RunRecord;
		await h.waitForChild(runA.id);
		await h.completeRun(runA, { output: "result a" });

		// Single-run start prose passed directly to id
		const waitedSingle = await h.call("subagent_wait", { id: startedA.text, timeoutMs: 10_000 });
		assert.match(waitedSingle.text, /result a/);

		// Multi-run ids array of prose strings
		const startedB = await h.call("subagent", { task: "task b" });
		const startedC = await h.call("subagent", { task: "task c" });
		const runB = startedB.details as unknown as RunRecord;
		const runC = startedC.details as unknown as RunRecord;
		await h.waitForChild(runB.id);
		await h.waitForChild(runC.id);
		await h.completeRun(runB, { output: "result b" });
		await h.completeRun(runC, { output: "result c" });

		const waitedMany = await h.call("subagent_wait", { ids: [startedB.text, startedC.text], timeoutMs: 10_000 });
		assert.match(waitedMany.text, /result b/);
		assert.match(waitedMany.text, /result c/);

		// Plan start prose passed to plan
		const startedPlan1 = await h.call("subagent", {
			tasks: [{ id: "step1", task: "plan step 1" }],
		});
		const plan1 = startedPlan1.details.plan as unknown as PlanRecord;
		const plan1Run = (startedPlan1.details.runs as unknown as RunRecord[])[0]!;
		await h.waitForChild(plan1Run.id);
		await h.completeRun(plan1Run, { output: "plan 1 ok" });

		const waitedPlan1 = await h.call("subagent_wait", { plan: startedPlan1.text, timeoutMs: 10_000 });
		assert.equal((waitedPlan1.details.plan as unknown as PlanRecord).id, plan1.id);
		assert.match(waitedPlan1.text, /plan 1 ok/);

		// Plan start prose accidentally passed to id (with plan unset) routes to plan wait
		const startedPlan2 = await h.call("subagent", {
			tasks: [{ id: "step1", task: "plan step 2" }],
		});
		const plan2 = startedPlan2.details.plan as unknown as PlanRecord;
		const plan2Run = (startedPlan2.details.runs as unknown as RunRecord[])[0]!;
		await h.waitForChild(plan2Run.id);
		await h.completeRun(plan2Run, { output: "plan 2 ok" });

		const waitedPlan2ViaId = await h.call("subagent_wait", { id: startedPlan2.text, timeoutMs: 10_000 });
		assert.equal((waitedPlan2ViaId.details.plan as unknown as PlanRecord).id, plan2.id);
		assert.match(waitedPlan2ViaId.text, /plan 2 ok/);
	});
});

test("subagent_status, subagent_cancel, subagent_interrupt, and subagent_resume accept start prose strings", async () => {
	await withHarness({ maxConcurrent: "4", interruptConfirmMs: "0" }, async (h) => {
		// 1. Run start prose in subagent_status, subagent_interrupt, subagent_resume, subagent_cancel
		const startedRun = await h.call("subagent", { task: "prose lifecycle run" });
		const run = startedRun.details as unknown as RunRecord;
		await h.waitForChild(run.id);

		const statusRun = await h.call("subagent_status", { id: startedRun.text });
		assert.equal((statusRun.details.runs as unknown as RunRecord[])[0]?.id, run.id);

		const interrupted = await h.call("subagent_interrupt", { id: startedRun.text });
		assert.match(interrupted.text, new RegExp(`Interrupt requested for subagent ${run.id}`));

		const followedUp = await h.call("subagent_resume", {
			id: startedRun.text,
			mode: "follow_up",
			message: "continue with prose",
		});
		assert.match(followedUp.text, new RegExp(`Sent follow-up message to live subagent ${run.id}`));

		const cancelledRun = await h.call("subagent_cancel", { id: startedRun.text });
		assert.match(cancelledRun.text, new RegExp(`Subagent ${run.id} cancelled\\.`));

		// 2. Completed run start prose in subagent_resume (creates new run)
		const startedDone = await h.call("subagent", { task: "prose resume completed" });
		const doneRun = startedDone.details as unknown as RunRecord;
		await completeRun(h, doneRun, { output: "first attempt done" });
		assert.ok(doneRun.sessionFile);
		await mkdir(path.dirname(doneRun.sessionFile), { recursive: true });
		await writeFile(doneRun.sessionFile, `${JSON.stringify({ type: "session", version: 3, id: doneRun.id })}\n`);

		const resumed = await h.call("subagent_resume", {
			id: startedDone.text,
			message: "second attempt",
		});
		const resumedRun = resumed.details as unknown as RunRecord;
		assert.equal(resumedRun.resumeOf, doneRun.id);

		// 3. Plan start prose in subagent_status and subagent_cancel
		const startedPlan = await h.call("subagent", {
			tasks: [{ id: "step1", task: "prose plan step" }],
		});
		const plan = startedPlan.details.plan as unknown as PlanRecord;
		const planRun = (startedPlan.details.runs as unknown as RunRecord[])[0]!;
		await h.waitForChild(planRun.id);

		const statusPlan = await h.call("subagent_status", { id: startedPlan.text });
		assert.equal((statusPlan.details.plan as unknown as PlanRecord).id, plan.id);

		const cancelledPlan = await h.call("subagent_cancel", { id: startedPlan.text });
		assert.match(cancelledPlan.text, new RegExp(`Plan ${plan.id} cancelled\\.`));
	});
});

test("unknown raw IDs preserve existing error messages across all five subagent_* tools", async () => {
	await withHarness(undefined, async (h) => {
		const missing = "00000000-dead-beef";
		await assert.rejects(() => h.call("subagent_wait", { id: missing }), new RegExp(`Unknown subagent run: ${missing}`));
		await assert.rejects(() => h.call("subagent_wait", { plan: missing }), new RegExp(`Unknown subagent plan: ${missing}`));
		await assert.rejects(
			() => h.call("subagent_status", { id: missing }),
			new RegExp(`Unknown subagent run or plan: ${missing}`),
		);
		await assert.rejects(() => h.call("subagent_cancel", { id: missing }), new RegExp(`Unknown subagent run: ${missing}`));
		await assert.rejects(() => h.call("subagent_interrupt", { id: missing }), new RegExp(`Unknown subagent run: ${missing}`));
		await assert.rejects(
			() => h.call("subagent_resume", { id: missing, message: "hello" }),
			new RegExp(`Unknown subagent run: ${missing}`),
		);
	});
});

test("aborted plan subagent_wait surfaces plan ID, active step run IDs, state/activity, and recovery guidance", async () => {
	await withHarness({ maxConcurrent: "2" }, async (h) => {
		const startedPlan = await h.call("subagent", {
			tasks: [
				{ id: "step-done", task: "finishes before abort" },
				{ id: "step-live", task: "stays running on abort" },
			],
		});
		const plan = startedPlan.details.plan as unknown as PlanRecord;
		const planRuns = startedPlan.details.runs as unknown as RunRecord[];
		const doneRun = planRuns[0]!;
		const liveRun = planRuns[1]!;
		await h.waitForChild(doneRun.id);
		await h.waitForChild(liveRun.id);

		await h.emitRpcEvent(liveRun, { type: "turn_start" });
		await h.emitRpcEvent(liveRun, {
			type: "tool_execution_start",
			toolCallId: "t-plan-live",
			toolName: "read",
			args: { path: "README.md" },
		});
		await waitFor(() => (h.renderWidget() ?? []).some((line) => line.includes("read")));

		const ac = new AbortController();
		const waitPromise = h.call("subagent_wait", { plan: plan.id, timeoutMs: 10_000 }, ac.signal);

		await h.completeRun(doneRun, { output: "step-done finished" });
		await waitFor(async () => (await h.readRuns()).find((r) => r.id === doneRun.id)?.status === "completed");
		assert.equal(h.messages.length, 0, "claimed plan run must not notify while plan wait is active");

		ac.abort();
		let abortErr: unknown;
		try {
			await waitPromise;
		} catch (err) {
			abortErr = err;
		}
		assert.ok(abortErr instanceof Error, "aborted plan subagent_wait must reject with an Error");
		assert.match(abortErr.message, /^Subagent wait aborted\./);
		assert.ok(abortErr.message.includes(plan.id), "abort message must name the plan ID");
		assert.ok(abortErr.message.includes(liveRun.id), "abort message must name still-running step run ID");
		assert.ok(!abortErr.message.includes(doneRun.id), "abort message must not list already-settled step run ID");
		assert.match(abortErr.message, /status:\s*running/);
		assert.match(abortErr.message, /phase:\s*active.*\(read\)/);
		assert.match(abortErr.message, /still running/i);
		assert.match(abortErr.message, /subagent_status/);
		assert.match(abortErr.message, /subagent_cancel/);

		await waitFor(() => h.messages.length === 1);
		const runs = await h.readRuns();
		const finalDone = runs.find((r) => r.id === doneRun.id);
		const finalLive = runs.find((r) => r.id === liveRun.id);
		assert.equal(finalDone?.deliveryState, "consumed", "settled plan run must not be stranded in wait_claimed");
		assert.equal(finalLive?.deliveryState, "unconsumed", "still-running plan run must return to unconsumed");
	});
});

test("subagent_wait auto-routes bare plan UUID passed to id, while preserving ids hint and unknown-id errors", async () => {
	await withHarness({ maxConcurrent: "2" }, async (h) => {
		const startedPlan = await h.call("subagent", {
			tasks: [{ id: "step1", task: "bare plan uuid wait" }],
		});
		const plan = startedPlan.details.plan as unknown as PlanRecord;
		const planRun = (startedPlan.details.runs as unknown as RunRecord[])[0]!;
		await h.waitForChild(planRun.id);
		await h.completeRun(planRun, { output: "bare plan uuid ok" });

		// Bare plan UUID passed to id routes to plan wait
		const waitedViaId = await h.call("subagent_wait", { id: plan.id, timeoutMs: 10_000 });
		assert.equal((waitedViaId.details.plan as unknown as PlanRecord).id, plan.id);
		assert.equal(waitedViaId.details.status, "completed");
		assert.match(waitedViaId.text, /Plan .* finished: completed/);
		assert.match(waitedViaId.text, /bare plan uuid ok/);

		// ids array branch keeps its existing plan-ID error hint
		await assert.rejects(
			() => h.call("subagent_wait", { ids: [plan.id] }),
			new RegExp(`Unknown subagent run: ${plan.id}\\. That is a plan id: pass it as plan to wait for the whole plan\\.`),
		);

		// Unknown raw ID still throws verbatim
		const missing = "11111111-dead-beef";
		await assert.rejects(() => h.call("subagent_wait", { id: missing }), {
			message: new RegExp(`^Unknown subagent run: ${missing}$`),
		});
	});
});

test("subagent_resume rejects bare plan UUID with plan-id hint and clarifies id/message schema", async () => {
	await withHarness(undefined, async (h) => {
		const startedPlan = await h.call("subagent", {
			tasks: [{ id: "step1", task: "plan step for resume check" }],
		});
		const plan = startedPlan.details.plan as unknown as PlanRecord;
		const planRun = (startedPlan.details.runs as unknown as RunRecord[])[0]!;
		await h.waitForChild(planRun.id);
		await h.completeRun(planRun, { output: "step done" });

		await assert.rejects(() => h.call("subagent_resume", { id: plan.id, message: "follow up" }), {
			message: new RegExp(
				`^Unknown subagent run: ${plan.id}\\. That is a plan id: resume an individual step run id instead\\.$`,
			),
		});

		const resumeTool = h.tools.get("subagent_resume") as
			| {
					description?: string;
					parameters?: { properties?: { id?: { description?: string }; message?: { description?: string } } };
			  }
			| undefined;
		assert.ok(resumeTool, "subagent_resume tool must be registered");
		assert.match(resumeTool.description ?? "", /\bid\b/);
		assert.match(resumeTool.description ?? "", /\bmessage\b/);
		assert.match(resumeTool.description ?? "", /not\s+"?prompt"?/i);
		assert.match(resumeTool.parameters?.properties?.id?.description ?? "", /run id/i);
		assert.match(resumeTool.parameters?.properties?.message?.description ?? "", /not\s+"?prompt"?/i);
	});
});
