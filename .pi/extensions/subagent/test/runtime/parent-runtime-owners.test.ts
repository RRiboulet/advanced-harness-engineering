// SUB-14 correction unit owners extracted from bootstrap/parent.ts.
//
// Each case exercises one narrow owner directly: stream subscription fan-out,
// management tool exposure memoization, wait-abort formatting, status widget
// controller TUI-only behavior and ordering, and session reload restoration.

import assert from "node:assert/strict";
import { test } from "node:test";

import type { RunRecord } from "../../domain/run.ts";
import { createRunLifecycleService } from "../../lifecycle.ts";
import { createPlanRegistry } from "../../runtime/plan-registry.ts";
import { createRunRegistry } from "../../registry.ts";
import { createParentSessionCoordinator } from "../../runtime/session-coordinator.ts";
import { createRunStreamSubscriptions } from "../../runtime/stream-subscriptions.ts";
import { createToolExposureController } from "../../runtime/management-tool-exposure.ts";
import { createStatusWidgetController } from "../../presentation/status-widget-controller.ts";
import { createWaitAbortMessages } from "../../presentation/wait-abort-messages.ts";

function makeRun(overrides: Partial<RunRecord> = {}): RunRecord {
	const id = overrides.id ?? "11111111-2222-4333-8444-555555555555";
	return {
		id,
		task: "owner fixture task",
		cwd: "/workspace",
		provider: "example",
		model: "fast",
		thinking: "medium",
		tmuxSession: `pi-agent-${id}`,
		tmuxTarget: `pi-agent-${id}:0.0`,
		attachCommand: `pi --attach-subagent '${id}'`,
		runDir: `/tmp/${id}`,
		resultPath: `/tmp/${id}/result.json`,
		trusted: false,
		status: "running",
		createdAt: 1_700_000_000_000,
		...overrides,
	};
}

test("stream subscriptions fan out snapshots and remove empty listener sets", () => {
	const streams = createRunStreamSubscriptions();
	const seen: string[] = [];
	let unsubscribeFirst: (() => void) | undefined;
	const first = (event: { runId: string }) => {
		seen.push(`first:${event.runId}`);
		unsubscribeFirst?.();
	};
	unsubscribeFirst = streams.subscribe("run-a", first);
	const unsubscribeSecond = streams.subscribe("run-a", (event) => seen.push(`second:${event.runId}`));
	streams.subscribe("run-b", () => seen.push("other"));

	streams.publish("run-a", { runId: "run-a", ts: 1, record: {} });
	assert.deepEqual(seen, ["first:run-a", "second:run-a"], "unsubscribing during delivery does not skip the snapshot");

	unsubscribeSecond();
	streams.publish("run-a", { runId: "run-a", ts: 2, record: {} });
	assert.deepEqual(seen, ["first:run-a", "second:run-a"], "removed listener sets receive nothing");
});

test("management tool exposure memoizes registration and follows active-tool changes", () => {
	let active = ["read"];
	const registrations: Array<{ name: string; exposure?: string }> = [];
	const pi = {
		getActiveTools: () => active,
		registerTool: (tool: { name: string; exposure?: string }) =>
			registrations.push({ name: tool.name, ...(tool.exposure ? { exposure: tool.exposure } : {}) }),
	};
	const tools = [{ name: "subagent_wait" }, { name: "subagent_status" }];
	const controller = createToolExposureController(pi as never, () => tools as never);
	assert.deepEqual(controller.getActiveToolsForWorkerBrief(), ["read"]);

	active = ["read", "codemode"];
	controller.registerManagementTools();
	controller.registerManagementTools();
	assert.deepEqual(registrations, [
		{ name: "subagent_wait", exposure: "codemode" },
		{ name: "subagent_status", exposure: "codemode" },
	], "the same exposure is registered once");

	active = ["read"];
	controller.registerManagementTools();
	assert.deepEqual(registrations.slice(2), [{ name: "subagent_wait" }, { name: "subagent_status" }]);
});

test("wait abort formatters list only still-running targets and plan runs", () => {
	const done = makeRun({ id: "done", status: "completed" });
	const running = makeRun({ id: "live", status: "running", startedAt: Date.now() - 2_000, activity: { phase: "active", scope: "tool", toolName: "bash", turns: 2, sequence: 1, updatedAt: Date.now() } });
	const plan = {
		id: "plan-1",
		steps: [{ id: "a", runIds: [done.id] }, { id: "b", runIds: [running.id] }],
	} as never;
	const messages = createWaitAbortMessages({
		isWaitComplete: (run) => run.status !== "running" && run.status !== "queued" && run.status !== "interrupted",
		getRun: (id) => [done, running].find((run) => run.id === id),
		listRuns: () => [done, running],
	});
	const runsMessage = messages.formatRunsAbortMessage([done, running]);
	assert.match(runsMessage, /^Subagent wait aborted\./);
	assert.match(runsMessage, /live \(status: running, phase: active tool \(bash\), turn 2/);
	assert.doesNotMatch(runsMessage, /done/);
	const planMessage = messages.formatPlanAbortMessage(plan);
	assert.match(planMessage, /Plan plan-1 still has running worker/);
	assert.match(planMessage, /\[b\] live/);
	assert.doesNotMatch(planMessage, /\[a\]|done/);
});

test("status widget controller keeps non-TUI sessions inert and orders view rows", () => {
	let timerStarted = 0;
	let timerStopped = 0;
	const widgetCalls: Array<{ key: string; hasContent: boolean }> = [];
	const ui = {
		notify: () => undefined,
		select: async () => undefined,
		setWidget: (key: string, factory: unknown) => widgetCalls.push({ key, hasContent: typeof factory === "function" }),
	};
	const rpcCtx = { mode: "rpc", hasUI: true, ui, sessionManager: { getSessionId: () => "s" } };
	const runs = new Map<string, RunRecord>();
	runs.set("queued", makeRun({ id: "queued", status: "queued", createdAt: 30 }));
	runs.set("live", makeRun({ id: "live", status: "running", createdAt: 10 }));
	runs.set("interrupted", makeRun({ id: "interrupted", status: "interrupted", createdAt: 20 }));
	const controller = createStatusWidgetController({
		stallAfterMs: 180_000,
		toolStallAfterMs: 900_000,
		getRuns: () => runs,
		getPlan: () => undefined,
		hasPlan: () => false,
		hasCurrentSessionRun: () => false,
		getSessionContext: () => rpcCtx as never,
		isShuttingDown: () => false,
		openInspector: async () => undefined,
		startRefresh: () => {
			timerStarted += 1;
			return () => {
				timerStopped += 1;
			};
		},
	});
	controller.setStatusUi(rpcCtx as never);
	controller.refreshStatusWidget();
	assert.deepEqual(widgetCalls, [], "RPC mode never installs a widget or ticker");
	assert.equal(timerStarted, 0);

	assert.deepEqual(controller.listRunIdOrder(1_700_000_000_000), ["live", "queued", "interrupted"]);
	assert.equal(controller.highestPriorityRun(1_700_000_000_000)?.id, "live", "oldest live run outranks queued/interrupted");

	const tuiCtx = { ...rpcCtx, mode: "tui" };
	controller.setStatusUi(tuiCtx as never);
	controller.refreshStatusWidget();
	assert.deepEqual(widgetCalls, [{ key: "subagent-status", hasContent: true }]);
	assert.equal(timerStarted, 1, "TUI installs the widget and starts its ticker");
	controller.shutdown();
	assert.equal(timerStopped, 1);
	assert.deepEqual(widgetCalls.at(-1), { key: "subagent-status", hasContent: false });
	assert.equal(controller.getStatusUi(), undefined);
});

test("session coordinator restores indexes, normalizes terminated runs and drains once", async () => {
	const registry = createRunRegistry();
	const lifecycle = createRunLifecycleService();
	const plans = createPlanRegistry();
	const resetWaitClaims: string[] = [];
	let snapshots = 0;
	let reconciles = 0;
	let drains = 0;
	let opens = 0;
	let reloads = 0;
	let hasSession = false;
	let sessionId = "";
	const persistence = {
		get hasSession() {
			return hasSession;
		},
		get sessionId() {
			return sessionId;
		},
		sessionRunsDir: "/tmp/runs",
		async openSession(id: string) {
			opens += 1;
			hasSession = true;
			sessionId = id;
		},
		async persist() {},
		async reload(hooks: {
			restorePlan: (plan: unknown) => void;
			restoreRun: (run: RunRecord) => boolean;
			reconcile: () => Promise<void>;
		}) {
			reloads += 1;
			hooks.restorePlan({ id: "plan-1", steps: [] });
			const run = makeRun({ id: "restored", status: "running", rpcTerminatedOnShutdown: true, attachCommand: "" });
			assert.equal(hooks.restoreRun(run), true, "terminated active run is normalized");
			assert.equal(run.status, "failed");
			assert.equal(run.error, "Parent session ended while child was running.");
			assert.match(run.attachCommand, /restored/);
			await hooks.reconcile();
		},
		async writeIndex() {},
		async gcRunDirectories() {},
	};
	const session = createParentSessionCoordinator({
		pi: {} as never,
		persistence: persistence as never,
		plans,
		registry,
		lifecycle,
		notifications: {
			resetWaitClaim: (run: RunRecord) => resetWaitClaims.push(run.id),
			publishRunsSnapshot: () => {
				snapshots += 1;
			},
		} as never,
		gcDays: 7,
		reconcilePlans: async () => {
			reconciles += 1;
		},
		drainQueue: async () => {
			drains += 1;
		},
	});
	const ctx = { sessionManager: { getSessionId: () => "session-1" }, cwd: "/workspace" };
	await session.ensureSessionPaths(ctx as never);
	await session.ensureSessionPaths(ctx as never);
	assert.equal(opens, 1);
	assert.equal(reloads, 1);
	assert.deepEqual(resetWaitClaims, ["restored"]);
	assert.ok(plans.has("plan-1"));
	assert.equal(registry.get("restored")?.status, "failed");
	assert.equal(reconciles, 1);
	assert.equal(drains, 1);
	assert.equal(snapshots, 1);
	assert.equal(session.getContext(), ctx);
	session.addCurrentSessionRun("restored");
	assert.equal(session.hasCurrentSessionRun("restored"), true);
	session.clearCurrentSessionRuns();
	assert.equal(session.hasCurrentSessionRun("restored"), false);
});
