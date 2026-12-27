// Live widget (local patch 14): install, refresh, clear, ordering and click.
//
// The widget is the only surface that updates between turns, and it is driven
// by a state it does not own: the run index, the activity snapshot, and tmux.
// So the assertions are about what a user reads at a glance — the row follows
// the child, an interrupted run never reads as active, elapsed time is measured
// from the start and not the queue wait, and the strip disappears when the last
// run finishes. The pane/stall cases live in `lifecycle-activity.test.ts`.

import assert from "node:assert/strict";
import { test } from "node:test";

import { type RunRecord } from "../../index.ts";
import { ORCHESTRATION_EVENTS, type RunSettledPayload } from "../../../orchestrator/events.ts";
import { waitFor, withTempAgentDir } from "../helpers.ts";
import { createHarness, withHarness } from "../support/lifecycle-harness.ts";

test("the widget is installed above the editor, only while a run is live, and only in TUI mode", async (t) => {
	await withHarness(undefined, async (h) => {
		assert.deepEqual(h.widgetCalls, [], "an idle session never touches the widget");

		await h.call("subagent", { task: "show a row" });
		assert.deepEqual(
			h.widgetCalls.at(-1),
			{ key: "subagent-status", hasContent: true, placement: "aboveEditor" },
			"installed lazily, when the first run goes live",
		);
		// A component factory, not a frozen string array: RPC ignores factories, so
		// the guard on ctx.mode is what keeps a dead widget out of RPC sessions.
		assert.equal(typeof h.renderWidget(), "object");
	});

	// RPC reports hasUI but forwards only string arrays, so a factory would be
	// dropped and the widget would never update.
	t.mock.timers.enable({ apis: ["setInterval"] });
	await withTempAgentDir(async () => {
		const harness = await createHarness({ mode: "rpc" });
		try {
			await harness.call("subagent", { task: "no widget here" });
			// Advance any ticker a regression might have started without waiting in real time.
			t.mock.timers.tick(1_500);
			assert.deepEqual(harness.widgetCalls, [], "no widget in a mode that cannot render one");
		} finally {
			await harness.shutdown();
		}
	});
});

test("a live run shows a row, and it follows the child's activity", async () => {
	await withHarness(undefined, async (h) => {
		const run = (await h.call("subagent", { task: "investigate the flaky test" })).details as unknown as RunRecord;
		await waitFor(() => (h.renderWidget() ?? []).length === 1);
		const [first] = h.renderWidget() as string[];
		assert.match(first, /\bstarting\b/, first);
		assert.match(first, /investigate the flaky test/, "the task tells the user which run this is");

		await h.emitRpcEvent(run, { type: "tool_execution_start", toolCallId: "t1", toolName: "bash", args: { command: "ls" } });
		await waitFor(() => (h.renderWidget() ?? [])[0]?.includes("active "));
		assert.match((h.renderWidget() as string[])[0], /active \d+s \(bash\)\s+\d+s/, h.renderWidget()?.join("\n"));
	});
});

test("confirming an interrupt updates the widget immediately", async () => {
	await withHarness({ interruptConfirmMs: "5000" }, async (h) => {
		const run = (await h.call("subagent", { task: "steer me" })).details as unknown as RunRecord;
		await waitFor(() => (h.renderWidget() ?? []).length === 1);
		h.renderWidget();
		const child = await h.waitForChild(run.id);
		child.on("command", (cmd: Record<string, unknown>) => {
			if (cmd.type === "abort") child.emitRecord({ type: "agent_settled", aborted: true });
		});

		await h.call("subagent_interrupt", { id: run.id });
		const row = (h.renderWidget() as string[])[0] as string;
		assert.match(row, /interrupted/, `the widget must not keep claiming the run is active: ${row}`);
	});
});

test("an interrupted run reads as interrupted even while the child works again", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	await withHarness(undefined, async (h) => {
		const run = (await h.call("subagent", { task: "steer me" })).details as unknown as RunRecord;
		const child = await h.waitForChild(run.id);
		child.on("command", (cmd: Record<string, unknown>) => {
			if (cmd.type === "abort") child.emitRecord({ type: "agent_settled", aborted: true });
		});
		await h.call("subagent_interrupt", { id: run.id });
		await waitFor(() => (h.renderWidget() ?? [])[0]?.includes("interrupted"));
		assert.match((h.renderWidget() as string[])[0], /‖ .*interrupted\s+\d+s/);

		const rendersBeforeActivity = h.renderRequests();
		await h.emitRpcEvent(run, { type: "tool_execution_start", toolCallId: "t1", toolName: "bash", args: { command: "ls" } });
		// Wait for the activity snapshot to refresh the widget, then let the ticker run.
		await waitFor(() => h.renderRequests() > rendersBeforeActivity);
		t.mock.timers.tick(1_200);
		assert.match((h.renderWidget() as string[])[0], /interrupted/);
	});
});

test("the ticker keeps the widget alive", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	await withHarness(undefined, async (h) => {
		await h.call("subagent", { task: "live widget ticker" });
		await waitFor(() => (h.renderWidget() ?? []).length === 1);
		h.renderWidget();
		const before = h.renderRequests();

		t.mock.timers.tick(400);
		assert.ok(h.renderRequests() >= before + 2, `expected >= 2 ticks in 400ms at 200ms cadence, got ${h.renderRequests() - before}`);
	});
});

test("uncollected settled current-session runs stay visible while the ticker stops, and clear once collected", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	await withHarness(undefined, async (h) => {
		await h.fire("agent_start");
		const run = (await h.call("subagent", { task: "finish and stay visible" })).details as unknown as RunRecord;
		await waitFor(() => (h.renderWidget() ?? []).length === 1);
		const beforeTick = h.renderRequests();
		t.mock.timers.tick(1_500);
		assert.ok(h.renderRequests() > beforeTick, "the ticker requests renders while the run is live");

		await h.completeRun(run, { output: "ok" });
		// completeRun only waits for runs.json. With delivery deferred by agent_start,
		// the final refresh follows runSettled in the same event-loop turn.
		await waitFor(() =>
			h.events.some(
				(event) => event.channel === ORCHESTRATION_EVENTS.runSettled && (event.data as RunSettledPayload).runId === run.id,
			),
		);
		const rows = h.renderWidget() as string[];
		assert.equal(rows.length, 1, "uncollected settled current-session run remains in the widget");
		assert.match(rows[0]!, /✓ .*completed\s+\d+s.*finish and stay visible/);

		// Ticker must stop as soon as no run is live so no timer leaks on idle.
		const afterSettled = h.renderRequests();
		t.mock.timers.tick(1_500);
		assert.equal(h.renderRequests(), afterSettled, "ticker stops once liveRuns().length === 0");

		await h.call("subagent_status", { id: run.id });
		assert.equal(h.renderWidget(), undefined, "collecting the only settled run clears the widget");
		assert.deepEqual(
			h.widgetCalls.at(-1),
			{ key: "subagent-status", hasContent: false, placement: undefined },
			"widget is uninstalled when no live or uncollected runs remain",
		);
	});
});

test("collecting a settled run via subagent_wait({ id }) or subagent_status({ id }) removes it immediately", async () => {
	await withHarness(undefined, async (h) => {
		await h.fire("agent_start");
		const first = (await h.call("subagent", { task: "first settled run" })).details as unknown as RunRecord;
		const second = (await h.call("subagent", { task: "second settled run" })).details as unknown as RunRecord;
		await waitFor(() => (h.renderWidget() ?? []).length === 2);

		await h.completeRun(first, { output: "one" });
		await h.completeRun(second, { output: "two" });
		await waitFor(() => {
			const rows = h.renderWidget() ?? [];
			return rows.length === 2 && rows.every((line) => line.includes("completed"));
		});

		await h.call("subagent_wait", { id: first.id });
		const afterWait = h.renderWidget() as string[];
		assert.equal(afterWait.length, 1, "subagent_wait({ id }) removes only the collected run");
		assert.match(afterWait[0]!, new RegExp(`agent#${second.id.slice(0, 4)}`));

		await h.call("subagent_status", { id: second.id });
		assert.equal(h.renderWidget(), undefined, "subagent_status({ id }) removes the last run and clears the widget");
	});
});

test("agent_end flush removes notified settled runs from the widget", async () => {
	await withHarness(undefined, async (h) => {
		await h.fire("agent_start");
		const run = (await h.call("subagent", { task: "notify on agent_end" })).details as unknown as RunRecord;
		await waitFor(() => (h.renderWidget() ?? []).length === 1);

		await h.completeRun(run, { output: "done" });
		await waitFor(() => (h.renderWidget() ?? [])[0]?.includes("completed"));
		assert.equal((h.renderWidget() ?? []).length, 1, "still visible while deferred mid-turn");

		await h.fire("agent_end");
		await waitFor(() => h.renderWidget() === undefined, 1_000);
		assert.equal(h.renderWidget(), undefined, "agent_end notification delivery marks run consumed and clears widget");
	});
});

test("widget orders live non-interrupted, interrupted, and uncollected settled runs with a 4-row cap", async () => {
	await withHarness({ maxConcurrent: "2" }, async (h) => {
		await h.fire("agent_start");

		// Two settled runs (uncollected because agent_start is active). Ordering is
		// newest-finished first, so wait for the real clock to move past the older
		// finishedAt instead of mocking Date: polling helpers bound their deadline
		// with Date.now, which a frozen Date mock would freeze indefinitely.
		const settledOlder = (await h.call("subagent", { task: "settled older" })).details as unknown as RunRecord;
		await h.completeRun(settledOlder, { output: "older" });
		const olderFinishedAt = (await h.readRuns()).find((run) => run.id === settledOlder.id)?.finishedAt;
		assert.ok(olderFinishedAt !== undefined, "the older settled run must persist finishedAt");
		await waitFor(() => Date.now() > olderFinishedAt, 1_000);
		const settledNewer = (await h.call("subagent", { task: "settled newer" })).details as unknown as RunRecord;
		await h.completeRun(settledNewer, { output: "newer" });

		// One interrupted run (holds a concurrency slot).
		const interrupted = (await h.call("subagent", { task: "interrupted run" })).details as unknown as RunRecord;
		const interruptedChild = await h.waitForChild(interrupted.id);
		interruptedChild.on("command", (cmd: Record<string, unknown>) => {
			if (cmd.type === "abort") interruptedChild.emitRecord({ type: "agent_settled", aborted: true });
		});
		await h.call("subagent_interrupt", { id: interrupted.id });

		// One running + one queued run (maxConcurrent = 2, interrupted holds 1 slot).
		const running = (await h.call("subagent", { task: "live running" })).details as unknown as RunRecord;
		const queued = (await h.call("subagent", { task: "live queued" })).details as unknown as RunRecord;

		await waitFor(() => (h.renderWidget() ?? []).length === 5, 8_000);
		const rows = h.renderWidget() as string[];
		assert.equal(rows.length, 5, "4 visible rows plus +1 more overflow line");
		assert.match(rows[0]!, new RegExp(`agent#${running.id.slice(0, 4)}`), `running (oldest live non-interrupted) first: ${rows.join(" | ")}`);
		assert.match(rows[1]!, new RegExp(`agent#${queued.id.slice(0, 4)}`), `queued (newer live non-interrupted) second: ${rows.join(" | ")}`);
		assert.match(rows[2]!, new RegExp(`agent#${interrupted.id.slice(0, 4)}`), `interrupted third: ${rows.join(" | ")}`);
		assert.match(rows[3]!, new RegExp(`agent#${settledNewer.id.slice(0, 4)}`), `newest uncollected settled fourth: ${rows.join(" | ")}`);
		assert.match(rows[4]!, /\+1 more/, `older uncollected settled overflows: ${rows.join(" | ")}`);
	});
});

test("interrupted rows sort last, so they cannot push a live run out of view", async () => {
	// Interrupted runs are long-lived by design (one holds its slot until it is
	// cancelled), so ordering purely by age lets four of them fill every row and
	// hide a run the user just started.
	await withHarness({ maxConcurrent: "4" }, async (h) => {
		const kept = [];
		for (const name of ["first", "second", "third", "fourth"]) {
			const run = (await h.call("subagent", { task: `${name} interrupted run` })).details as unknown as RunRecord;
			const child = await h.waitForChild(run.id);
			child.on("command", (cmd: Record<string, unknown>) => {
				if (cmd.type === "abort") child.emitRecord({ type: "agent_settled", aborted: true });
			});
			await h.call("subagent_interrupt", { id: run.id });
			await waitFor(async () => (await h.readRuns()).find((entry) => entry.id === run.id)?.status === "interrupted");
			kept.push(run.id);
		}
		assert.equal((await h.readRuns()).filter((run) => run.status === "interrupted").length, 4);

		const started = (await h.call("subagent", { task: "the run I just launched" })).details as unknown as RunRecord;
		await waitFor(() => (h.renderWidget() ?? []).length === 5, 8_000);
		const rows = h.renderWidget() as string[];
		assert.equal(rows.length, 5, "four rows plus the overflow line");
		assert.match(rows[0] as string, new RegExp(`agent#${started.id.slice(0, 4)}`), `the newest live run must be visible: ${rows.join(" | ")}`);
		assert.match(rows[1] as string, new RegExp(`agent#${kept[0]?.slice(0, 4)}`), `interrupted runs are shown, just after the live one: ${rows.join(" | ")}`);
	});
});

test("a run's elapsed time starts when it starts, not when it was queued", async (t) => {
	// subagent_status and /subagents both measure from run.startedAt. If the
	// widget measured from createdAt it would count the queue wait forever, and two
	// surfaces on screen would disagree about one number.
	await withHarness({ maxConcurrent: "1" }, async (h) => {
		const first = (await h.call("subagent", { task: "holds the slot" })).details as unknown as RunRecord;
		// Backdate the queued run's createdAt by the mock clock only while it is
		// created, then restore the real clock before polling: waitFor bounds itself
		// with Date.now, which must not be frozen while it polls. The queued wait
		// still differs from the run's later real-clocked startedAt by ~2.5 s, so a
		// widget measuring from `createdAt` reports 2s or more while one measuring
		// from `startedAt` reports 0s or 1s.
		const beforeQueued = Date.now();
		t.mock.timers.enable({ apis: ["Date"] });
		t.mock.timers.setTime(beforeQueued - 2_500);
		const queued = (await h.call("subagent", { task: "waits in the queue" })).details as unknown as RunRecord;
		t.mock.timers.reset();
		await waitFor(() => (h.renderWidget() ?? []).some((line) => line.includes(`agent#${queued.id.slice(0, 4)}`) && /queued for a slot/.test(line)));

		// Free the slot so the queued run actually starts, then wait for the WIDGET to
		// say so: the run record flips first and the widget refreshes on its own
		// ticker, so asserting on a row read too early measures the refresh lag rather
		// than what the widget reports about a started run (it said "queued for a slot
		// · 3s" under load, which is correct for a queued row).
		await h.call("subagent_cancel", { id: first.id });
		await waitFor(async () => (await h.readRuns()).find((run) => run.id === queued.id)?.status === "running");
		await waitFor(() => {
			const line = (h.renderWidget() ?? []).find((rendered) => rendered.includes(`agent#${queued.id.slice(0, 4)}`));
			return Boolean(line && !/queued for a slot/.test(line));
		});

		const row = (h.renderWidget() as string[]).find((line) => line.includes(`agent#${queued.id.slice(0, 4)}`)) as string;
		const elapsed = row?.match(/\s(\d+s|[0-9]+m(?:\s+\d+s)?)\s+waits in the queue/)?.[1];
		const elapsedSeconds = Number(/(\d+)s/.exec(elapsed ?? "")?.[1]);
		assert.ok(
			Number.isFinite(elapsedSeconds) && elapsedSeconds <= 1,
			`a run that just started must not report its ~2.5 s queue wait as elapsed time: ${row}`,
		);

		// And the widget agrees with subagent_status, which measures the same thing.
		const status = await h.call("subagent_status", { id: queued.id });
		assert.match(status.text, new RegExp(`${queued.id}\\s+running · \\d+s`), status.text);
	});
});

test("adaptive ticker runs at 200ms with spinner motion while active/starting, and slows to 1000ms when only interrupted", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	await withHarness(undefined, async (h) => {
		const run = (await h.call("subagent", { task: "spinner test" })).details as unknown as RunRecord;
		await waitFor(() => (h.renderWidget() ?? []).length === 1);
		h.renderWidget();

		const beforeActive = h.renderRequests();
		const firstChar = (h.renderWidget() as string[])[0]!.slice(0, 1);
		t.mock.timers.tick(600);
		const afterActive = h.renderRequests();
		assert.equal(afterActive - beforeActive, 3, `expected 3 ticks in 600ms at 200ms cadence, got ${afterActive - beforeActive}`);
		const activeChar = (h.renderWidget() as string[])[0]!.slice(0, 1);
		assert.notEqual(activeChar, firstChar, `spinner glyph must change while active: ${firstChar} -> ${activeChar}`);

		const child = await h.waitForChild(run.id);
		child.on("command", (cmd: Record<string, unknown>) => {
			if (cmd.type === "abort") child.emitRecord({ type: "agent_settled", aborted: true });
		});
		const beforeInterrupt = h.renderRequests();
		await h.call("subagent_interrupt", { id: run.id });
		await waitFor(() => (h.renderWidget() ?? [])[0]?.includes("interrupted"));
		// Wait for the interrupt refresh so the ticker has switched to its idle cadence.
		await waitFor(() => h.renderRequests() > beforeInterrupt);

		const beforeIdle = h.renderRequests();
		t.mock.timers.tick(1_000);
		const afterIdle = h.renderRequests();
		assert.equal(afterIdle - beforeIdle, 1, `expected 1 tick in 1000ms at 1000ms cadence, got ${afterIdle - beforeIdle}`);
		assert.ok(firstChar.length > 0);
	});
});

test("widget sorts failed runs before completed runs among settled entries", async () => {
	await withHarness(undefined, async (h) => {
		await h.fire("agent_start");
		const completed = (await h.call("subagent", { task: "completed task", role: "explore" })).details as unknown as RunRecord;
		await h.completeRun(completed, { output: "ok" });

		const failed = (await h.call("subagent", { task: "failed task", role: "coder" })).details as unknown as RunRecord;
		await h.failRun(failed, { error: "boom" });

		await waitFor(() => {
			const rows = h.renderWidget() ?? [];
			return rows.length === 2 && rows.some((r) => r.includes("failed")) && rows.some((r) => r.includes("completed"));
		});
		const rows = h.renderWidget() as string[];
		assert.match(rows[0]!, new RegExp(`coder#${failed.id.slice(0, 4)}`), `failed must sort before completed: ${rows.join(" | ")}`);
		assert.match(rows[1]!, new RegExp(`explore#${completed.id.slice(0, 4)}`));
	});
});

test("plan runs group under a plan header with only active/failed/question/stalled children indented", async () => {
	await withHarness({ maxConcurrent: "2" }, async (h) => {
		await h.fire("agent_start");
		const res = await h.call("subagent", {
			tasks: [
				{ id: "step-a", task: "first step", role: "explore" },
				{ id: "step-b", task: "second step", role: "coder" },
				{ id: "step-c", task: "third step", role: "coder", dependsOn: ["step-a"] },
			],
		});
		const planId = (res.details as { plan: { id: string } }).plan.id;
		await waitFor(async () => (await h.readRuns()).length >= 2);
		const runs = await h.readRuns();
		const stepA = runs.find((r) => r.stepId === "step-a")!;
		await h.completeRun(stepA, { output: "done A" });

		await waitFor(() => {
			const lines = h.renderWidget() ?? [];
			return lines.some((l) => l.startsWith(`Plan #${planId.slice(0, 4)}`)) && lines.some((l) => l.includes("1/3 done"));
		});

		const lines = h.renderWidget() as string[];
		assert.match(lines[0]!, new RegExp(`Plan #${planId.slice(0, 4)}.*1/3 done`));
		// Completed step-a should be folded into the header, not shown as a child row.
		assert.equal(lines.some((l) => l.includes("first step")), false, `completed step must be folded: ${lines.join("\n")}`);
		// Active child step(s) should be indented by 2 spaces.
		const childLines = lines.slice(1);
		assert.ok(childLines.length >= 1, `expected at least one active child row: ${lines.join("\n")}`);
		for (const childLine of childLines) {
			assert.equal(childLine.startsWith("  "), true, `child row must be indented: ${childLine}`);
		}
	});
});

test("clicking +N more opens ctx.ui.select and opens the chosen run in the inspector", async () => {
	await withHarness(undefined, async (h) => {
		await h.fire("agent_start");
		const runs: RunRecord[] = [];
		for (let i = 0; i < 5; i += 1) {
			const r = (await h.call("subagent", { task: `overflow task ${i}`, role: "explore" })).details as unknown as RunRecord;
			runs.push(r);
			await h.completeRun(r, { output: `out ${i}` });
		}
		await waitFor(() => (h.renderWidget() ?? []).length === 5);
		const targetRun = runs[0]!;
		h.setSelectAnswer((opts) => opts.find((o) => o.includes(targetRun.id.slice(0, 4))));

		h.clickWidgetRow(4);
		await waitFor(() => h.selectCalls.length === 1 && h.customOverlays.length === 1);
		assert.equal(h.selectCalls[0]!.options.length, 5, "picker lists all 5 runs");
		const overlayText = h.customOverlays[0]!.component.render(100).join("\n");
		assert.match(overlayText, /overflow task 0/);
	});
});

test("global alt+s shortcut opens the inspector on the highest-priority run", async () => {
	await withHarness(undefined, async (h) => {
		await h.fire("agent_start");
		const completed = (await h.call("subagent", { task: "completed first", role: "explore" })).details as unknown as RunRecord;
		await h.completeRun(completed, { output: "done" });

		const failed = (await h.call("subagent", { task: "failed second", role: "coder" })).details as unknown as RunRecord;
		await h.failRun(failed, { error: "err" });

		const active = (await h.call("subagent", { task: "active third", role: "coder" })).details as unknown as RunRecord;
		await h.waitForChild(active.id);

		await h.triggerShortcut("alt+s");
		await waitFor(() => h.customOverlays.length === 1);
		const overlayText = h.customOverlays[0]!.component.render(100).join("\n");
		assert.match(overlayText, /active third/, "alt+s must pick the active run first");
	});
});

test("cancelled plan displays cancelled count and sorts below failed/active runs", async () => {
	await withHarness(undefined, async (h) => {
		await h.fire("agent_start");

		// Launch a plan with two steps and cancel it so the plan is cancelled.
		const planRes = await h.call("subagent", {
			tasks: [
				{ id: "s1", task: "plan step 1", role: "explore" },
				{ id: "s2", task: "plan step 2", role: "explore", dependsOn: ["s1"] },
			],
		});
		const planId = (planRes.details as { plan: { id: string } }).plan.id;
		await waitFor(async () => (await h.readRuns()).some((r) => r.planId === planId));
		await h.waitForChild((await h.readRuns()).find((r) => r.planId === planId)!.id);
		await h.call("subagent_cancel", { id: planId });

		// Launch a failed standalone run (priority 3) — must sort ABOVE the cancelled plan (priority 4).
		const failed = (await h.call("subagent", { task: "standalone failure", role: "coder" })).details as unknown as RunRecord;
		await h.failRun(failed, { error: "boom" });

		await waitFor(() => {
			const lines = h.renderWidget() ?? [];
			return lines.some((l) => l.includes(`Plan #${planId.slice(0, 4)}`)) && lines.some((l) => l.includes("standalone failure"));
		});
		const lines = h.renderWidget() as string[];
		const failedIdx = lines.findIndex((l) => l.includes("standalone failure"));
		const planIdx = lines.findIndex((l) => l.includes(`Plan #${planId.slice(0, 4)}`));
		assert.ok(failedIdx >= 0 && planIdx > failedIdx, `cancelled plan must sort below failed run:\n${lines.join("\n")}`);
		assert.match(lines[planIdx]!, /0\/2 done · 2 cancelled/, `cancelled count must appear in plan header:\n${lines[planIdx]}`);
	});
});
