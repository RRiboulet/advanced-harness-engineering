// SUB-13 adapter units: tool/command/shortcut adapters validate and translate
// inputs and outputs, and delegate every runtime effect to the injected
// operation contracts. They must not mutate lifecycle state, persist, schedule,
// or render TUI content.

import assert from "node:assert/strict";
import { test } from "node:test";

import { createSubagentCommandAdapters } from "../../adapters/commands.ts";
import type { SubagentCommandRuntime } from "../../adapters/command-runtime.ts";
import { createManagementToolDefinitions } from "../../adapters/management-tools.ts";
import { createSubagentTool } from "../../adapters/subagent-tool.ts";
import type { SubagentToolRuntime } from "../../domain/parent-tool-runtime.ts";
import type { RunRecord } from "../../domain/run.ts";
import type { PlanRecord } from "../../plan.ts";

const NOW = 1_700_000_100_000;

function makeRun(overrides: Partial<RunRecord> = {}): RunRecord {
	return {
		id: "run-1",
		task: "adapter task",
		cwd: "/workspace",
		provider: "example",
		model: "fast",
		thinking: "medium",
		tmuxSession: "pi-agent-run-1",
		tmuxTarget: "pi-agent-run-1:0.0",
		attachCommand: "pi --attach-subagent 'run-1'",
		runDir: "/tmp/run-1",
		resultPath: "/tmp/run-1/result.json",
		trusted: false,
		status: "running",
		createdAt: NOW - 60_000,
		startedAt: NOW - 50_000,
		...overrides,
	};
}

function makePlan(overrides: Partial<PlanRecord> = {}): PlanRecord {
	return {
		id: "plan-1",
		status: "running",
		policy: "stop",
		createdAt: NOW - 60_000,
		steps: [
			{
				id: "a",
				task: "step a",
				cwd: "/workspace",
				provider: "example",
				model: "fast",
				thinking: "medium",
				handoff: "standalone",
				trusted: false,
				status: "running",
				dependsOn: [],
				runIds: ["run-a"],
				attempts: 1,
				retries: 0,
			},
		],
		...overrides,
	};
}

function makeCtx(overrides: Record<string, unknown> = {}) {
	const notifications: { message: string; type: string | undefined }[] = [];
	let selectAnswer: string | ((options: string[]) => string | undefined) | undefined;
	const selects: string[][] = [];
	return {
		ctx: {
			cwd: "/workspace",
			mode: "tui",
			hasUI: true,
			isProjectTrusted: () => true,
			sessionManager: { getSessionId: () => "session-1" },
			ui: {
				notify: (message: string, type?: string) => notifications.push({ message, type }),
				select: async (_title: string, options: string[]) => {
					selects.push([...options]);
					if (typeof selectAnswer === "function") return selectAnswer(options);
					return selectAnswer;
				},
			},
			...overrides,
		} as never,
		notifications,
		selects,
		setSelectAnswer: (value: string | ((options: string[]) => string | undefined) | undefined) => {
			selectAnswer = value;
		},
	};
}

async function callTool(
	tool: ReturnType<typeof createSubagentTool> | ReturnType<typeof createManagementToolDefinitions>[number],
	params: Record<string, unknown>,
	ctx: unknown = makeCtx().ctx,
	signal?: AbortSignal,
) {
	const execute = (tool as { execute: (...args: unknown[]) => Promise<{ content: { type: string; text: string }[]; details: Record<string, unknown> }> }).execute;
	const result = await execute("call-1", params, signal, undefined, ctx);
	return { text: result.content[0]?.text ?? "", details: result.details ?? {} };
}

function fakeRuntime(overrides: Partial<SubagentToolRuntime> = {}): SubagentToolRuntime {
	const notCalled = () => {
		throw new Error("unexpected runtime call");
	};
	return {
		launch: notCalled as never,
		wait: notCalled as never,
		inspectStatus: notCalled as never,
		listStatus: notCalled as never,
		cancel: notCalled as never,
		interrupt: notCalled as never,
		resume: notCalled as never,
		clean: notCalled as never,
		...overrides,
	};
}

test("subagent tool translates launch outcomes and validates aborted/task-mode inputs", async () => {
	const calls: { params: unknown; ctx: unknown }[] = [];
	let nextOutcome: Awaited<ReturnType<SubagentToolRuntime["launch"]>>;
	const runtime = fakeRuntime({
		launch: async (params, ctx) => {
			calls.push({ params, ctx });
			return nextOutcome;
		},
	});
	const tool = createSubagentTool(runtime, "description");
	const { ctx } = makeCtx();

	nextOutcome = { kind: "run", run: makeRun({ id: "run-q", status: "queued" }), activeCount: 2, maxConcurrent: 4 };
	const queued = await callTool(tool, { task: "queued work" }, ctx);
	assert.match(queued.text, /^Subagent run-q queued \(2\/4 active; an interrupted run counts as active until it is cancelled\)\./);
	assert.match(queued.text, /Wait: call subagent_wait\(\{ id: "run-q" \}\) once/);
	assert.equal((queued.details as unknown as RunRecord).id, "run-q");
	assert.equal(calls.length, 1);

	nextOutcome = { kind: "run", run: makeRun({ id: "run-r" }), activeCount: 1, maxConcurrent: 4 };
	const started = await callTool(tool, { task: "started work" }, ctx);
	assert.match(started.text, /^Subagent run-r started\./);
	assert.match(started.text, /Model: example\/fast \(medium\)/);

	nextOutcome = {
		kind: "plan",
		plan: makePlan({ steps: [{ ...makePlan().steps[0]!, status: "queued" }] }),
		runs: [makeRun({ id: "run-a" })],
	};
	const plan = await callTool(tool, { tasks: [{ task: "step a" }] }, ctx);
	assert.match(plan.text, /^Plan plan-1 started: 1 step\(s\), policy stop\./);
	assert.match(plan.text, /  1\. a  run-a  queued/);
	assert.match(plan.text, /Wait: call subagent_wait\(\{ plan: "plan-1" \}\)/);
	assert.deepEqual((plan.details.runs as unknown as RunRecord[]).map((run) => run.id), ["run-a"]);

	const before = calls.length;
	const controller = new AbortController();
	controller.abort();
	await assert.rejects(() => callTool(tool, { task: "abort" }, ctx, controller.signal), /Subagent aborted\./);
	await assert.rejects(() => callTool(tool, { task: "one", tasks: [{ task: "two" }] }, ctx), /Pass either `task`/);
	assert.equal(calls.length, before, "validation refusals do not call the runtime");
});

test("wait tool validates refs and formats plan, run and ids outcomes", async () => {
	const runtime = fakeRuntime({
		wait: async (params) => {
			if (params.plan !== undefined) {
				const plan = makePlan({ status: "running" });
				const run = makeRun({ id: "run-a", status: "completed", output: "step result", finishedAt: NOW });
				return {
					kind: "plan",
					resolvedId: plan.id,
					plan,
					runs: [run],
					runsById: new Map([[run.id, run]]),
					timedOut: true,
					ended: false,
					timeoutMs: 0,
					nextTimeoutMs: 1_800_000,
				};
			}
			if (params.ids !== undefined) {
				const runs = [makeRun({ id: "run-a", status: "completed" }), makeRun({ id: "run-b", status: "running" })];
				return {
					kind: "runs",
					runs,
					pendingRuns: [runs[1]!],
					timedOut: true,
					ended: false,
					timeoutMs: 5,
					nextTimeoutMs: 1_800_000,
				};
			}
			return {
				kind: "run",
				resolvedId: "run-1",
				run: makeRun({
					activity: { phase: "active", scope: "tool", toolName: "bash", turns: 2, sequence: 1, updatedAt: NOW },
				}),
				timedOut: true,
				ended: false,
				timeoutMs: 7,
				nextTimeoutMs: 1_800_000,
			};
		},
	});
	const tool = createManagementToolDefinitions(runtime).find((entry) => entry.name === "subagent_wait")!;
	const { ctx } = makeCtx();

	const planResult = await callTool(tool, { plan: "plan-1" }, ctx);
	assert.match(planResult.text, /^Plan plan-1 did not finish within 0ms/);
	assert.match(planResult.text, /step result/);
	assert.equal((planResult.details.plan as PlanRecord).id, "plan-1");

	const runResult = await callTool(tool, { id: "run-1", timeoutMs: 7 }, ctx);
	assert.match(runResult.text, /did not settle within 7ms \(status: running\)/);
	assert.match(runResult.text, /turn 2, phase: active tool \(bash\)/);

	const idsResult = await callTool(tool, { ids: ["run-a", "run-b"] }, ctx);
	assert.match(idsResult.text, /Timed out after 5ms: 1 of 2 run\(s\) settled, 1 still running/);
	assert.match(idsResult.text, /run-b/);

	await assert.rejects(() => callTool(tool, { id: "run-1", plan: "plan-1" }, ctx), /subagent_wait takes either id or ids/);
	await assert.rejects(() => callTool(tool, { id: "run-1", ids: ["run-1"] }, ctx), /subagent_wait takes either id or ids/);
});

test("status tool formats frozen list/run/plan snapshots and empty state", async () => {
	const run = Object.freeze(makeRun({ id: "run-x", status: "completed", finishedAt: NOW, output: "answer" }));
	const plan = Object.freeze(makePlan({ id: "plan-x" }));
	const runtime = fakeRuntime({
		inspectStatus: async (id) => {
			if (id === "plan-x") return { kind: "plan", plan, runs: [run], runsById: new Map([[run.id, run]]) };
			if (id === "run-x") return { kind: "run", run };
			throw new Error(`Unknown subagent run or plan: ${id}`);
		},
		listStatus: async () => ({ kind: "list", runs: [run], plans: [plan], runsById: new Map([[run.id, run]]) }),
	});
	const tool = createManagementToolDefinitions(runtime).find((entry) => entry.name === "subagent_status")!;
	const { ctx } = makeCtx();

	const inspected = await callTool(tool, { id: "run-x" }, ctx);
	assert.match(inspected.text, /run-x/);
	assert.match(inspected.text, /answer/);
	const planResult = await callTool(tool, { id: "plan-x" }, ctx);
	assert.match(planResult.text, /plan plan-x/);
	assert.equal((planResult.details.runs as unknown as RunRecord[]).length, 1);
	const list = await callTool(tool, { compact: true }, ctx);
	assert.ok(list.text.includes("run-x"));
	assert.ok(list.text.includes("plan-x"));
	assert.equal((list.details.runs as unknown as RunRecord[]).length, 1);
	await assert.rejects(() => callTool(tool, { id: "missing" }, ctx), /Unknown subagent run or plan/);

	const emptyTool = createManagementToolDefinitions(
		fakeRuntime({ listStatus: async () => ({ kind: "empty" }) }),
	).find((entry) => entry.name === "subagent_status")!;
	const empty = await callTool(emptyTool, {}, ctx);
	assert.equal(empty.text, "No subagent runs in this session.");
	assert.deepEqual(empty.details, { runs: [], plans: [] });
});

test("cancel tool translates plan and run outcomes plus already-state refusals", async () => {
	let outcome: Awaited<ReturnType<SubagentToolRuntime["cancel"]>>;
	const runtime = fakeRuntime({
		cancel: async () => outcome,
	});
	const tool = createManagementToolDefinitions(runtime).find((entry) => entry.name === "subagent_cancel")!;
	const { ctx } = makeCtx();
	const plan = makePlan({ id: "plan-c", status: "cancelled" });

	outcome = { kind: "plan", resolvedId: "plan-c", plan: makePlan({ id: "plan-c", status: "running" }), runs: [], changed: false, liveNotes: [], dropped: [], kept: [] };
	const planAlready = await callTool(tool, { id: "plan-c" }, ctx);
	assert.equal(planAlready.text, "Plan plan-c is already running.");

	outcome = { kind: "plan", resolvedId: "plan-c", plan, runs: [], changed: true, liveNotes: ["a (run-a)"], dropped: ["b"], kept: ["done"] };
	const planCancelled = await callTool(tool, { id: "plan-c" }, ctx);
	assert.match(planCancelled.text, /^Plan plan-c cancelled\./);
	assert.match(planCancelled.text, /live steps cancelled: a \(run-a\)/);
	assert.match(planCancelled.text, /not started, cancelled: b/);
	assert.match(planCancelled.text, /kept with their records: done/);

	const completed = makeRun({ id: "run-c", status: "completed", finishedAt: NOW });
	outcome = { kind: "run", id: "run-c", run: completed, already: true };
	const runAlready = await callTool(tool, { id: "run-c" }, ctx);
	assert.equal(runAlready.text, "Subagent run-c is already completed.");

	const cancelled = makeRun({ id: "run-c", status: "cancelled", finishedAt: NOW, stepId: "a" });
	outcome = {
		kind: "run",
		id: "run-c",
		run: cancelled,
		already: false,
		parentPlan: { ...plan, status: "cancelled", reason: "stop" },
		advance: { changed: true, cancelled: ["b"] },
	};
	const runCancelled = await callTool(tool, { id: "run-c" }, ctx);
	assert.match(runCancelled.text, /^Subagent run-c cancelled\./);
	assert.match(runCancelled.text, /Plan plan-c step "a": cancelled\./);
	assert.match(runCancelled.text, /Also cancelled, because they can never run now: b\./);
	assert.match(runCancelled.text, /Plan status: cancelled — stop\./);
	assert.equal((runCancelled.details as unknown as RunRecord).status, "cancelled");
});

test("interrupt tool translates already, confirmed, pending and no-RPC outcomes", async () => {
	let outcome: Awaited<ReturnType<SubagentToolRuntime["interrupt"]>>;
	const runtime = fakeRuntime({ interrupt: async () => outcome });
	const tool = createManagementToolDefinitions(runtime).find((entry) => entry.name === "subagent_interrupt")!;
	const { ctx } = makeCtx();

	outcome = { kind: "already", id: "run-1", run: makeRun({ status: "completed", finishedAt: NOW }) };
	assert.equal((await callTool(tool, { id: "run-1" }, ctx)).text, "Subagent run-1 is already completed.");

	outcome = { kind: "requested", id: "run-1", run: makeRun({ status: "interrupted" }), confirmed: true };
	const confirmed = await callTool(tool, { id: "run-1" }, ctx);
	assert.match(confirmed.text, /^Subagent run-1 interrupted\./);
	assert.match(confirmed.text, /Next: subagent_cancel to stop it, or steer it via RPC\./);

	outcome = { kind: "requested", id: "run-1", run: makeRun({ status: "running" }), confirmed: false };
	assert.equal((await callTool(tool, { id: "run-1" }, ctx)).text, "Interrupt requested for subagent run-1 (current status: running).");

	outcome = { kind: "no-rpc", id: "run-1", run: makeRun({ status: "running" }) };
	assert.equal((await callTool(tool, { id: "run-1" }, ctx)).text, "Subagent run-1 has no live RPC process.");
});

test("resume tool validates empty messages and translates live/resumed outcomes", async () => {
	const calls: unknown[] = [];
	let outcome: Awaited<ReturnType<SubagentToolRuntime["resume"]>>;
	const runtime = fakeRuntime({
		resume: async (params) => {
			calls.push(params);
			return outcome;
		},
	});
	const tool = createManagementToolDefinitions(runtime).find((entry) => entry.name === "subagent_resume")!;
	const { ctx } = makeCtx();

	await assert.rejects(() => callTool(tool, { id: "run-1", message: "   " }, ctx), /must not be empty/);
	assert.equal(calls.length, 0);

	const running = makeRun({ id: "run-1", status: "running" });
	outcome = { kind: "live_follow_up", run: running };
	assert.equal((await callTool(tool, { id: "run-1", message: " hi " }, ctx)).text, "Sent follow-up message to live subagent run-1 (running).");
	assert.deepEqual(calls[0], { id: "run-1", message: "hi" });

	outcome = { kind: "live_steer", run: makeRun({ id: "run-1", status: "interrupted" }) };
	assert.equal((await callTool(tool, { id: "run-1", message: "hi", mode: "steer" }, ctx)).text, "Sent steer message to live subagent run-1 (interrupted).");

	outcome = { kind: "live_refusal", run: running };
	const refused = await callTool(tool, { id: "run-1", message: "hi" }, ctx);
	assert.match(refused.text, /^Subagent run-1 still has a live child \(running\); a second pi process would append/);
	assert.match(refused.text, /Attach \(pi --attach-subagent 'run-1'\)/);

	const previous = makeRun({ id: "old", status: "completed", finishedAt: NOW });
	const resumed = makeRun({ id: "new", status: "queued", attempt: 2, sessionFile: "/tmp/s.jsonl", attachCommand: "pi --attach-subagent 'new'" });
	outcome = { kind: "resumed", previous, run: resumed, sanitizedMessage: "first line\nsecond line" };
	const result = await callTool(tool, { id: "old", message: "first line\nsecond line" }, ctx);
	assert.equal(result.text.split("\n")[0], "Resumed subagent old as new (attempt 2).");
	assert.equal(result.text.split("\n")[1], "Follow-up: first line");
	assert.equal(result.text.split("\n")[2], "Session: /tmp/s.jsonl");
	assert.equal(result.text.split("\n")[3], "Attach: pi --attach-subagent 'new'");
	assert.equal((result.details as unknown as RunRecord).id, "new");
});

test("clean tool formats runtime statistics and details", async () => {
	let outcome: Awaited<ReturnType<SubagentToolRuntime["clean"]>>;
	const runtime = fakeRuntime({ clean: async () => outcome });
	const tool = createManagementToolDefinitions(runtime).find((entry) => entry.name === "subagent_clean")!;
	const { ctx } = makeCtx();

	outcome = { deleteFiles: true, killed: 2, deleted: 1, skipped: 3, deletedTranscripts: 1, retained: ["run-keep"] };
	const toString = async (params: Record<string, unknown>) => callTool(tool, params, ctx);
	const result = await toString({ delete_files: true });
	assert.match(result.text, /^Cleaned 2 settled run\(s\), deleted 1 run dir\(s\), skipped 3\./);
	assert.match(result.text, /Also deleted 1 child session transcript\(s\)/);
	assert.match(result.text, /Kept 1 run dir\(s\) that still hold the session file of a live run: run-keep\./);
	assert.deepEqual(result.details, { killed: 2, deleted: 1, skipped: 3, deletedTranscripts: 1 });

	outcome = { deleteFiles: false, killed: 0, deleted: 0, skipped: 1, deletedTranscripts: 0, retained: [] };
	const plain = await toString({});
	assert.equal(plain.text, "Cleaned 0 settled run(s), deleted 0 run dir(s), skipped 1.");
});

test("command adapter validates TUI/no-run cases and routes lookup/selection through runtime", async () => {
	const runs = [
		makeRun({ id: "11111111-aaaa-4aaa-8aaa-aaaaaaaaaaaa", createdAt: 3, role: "coder" }),
		makeRun({ id: "11111111-bbbb-4bbb-8bbb-bbbbbbbbbbbb", createdAt: 2, task: "second task" }),
		makeRun({ id: "22222222-cccc-4ccc-8ccc-cccccccccccc", createdAt: 1, task: "unique" }),
	];
	const opened: string[] = [];
	const runtime: SubagentCommandRuntime = {
		runs: () => runs,
		openInspector: async (runId) => {
			opened.push(runId);
		},
		highestPriorityRun: () => undefined,
		isShuttingDown: () => false,
	};
	const adapters = createSubagentCommandAdapters(runtime);
	const handler = (adapters.command.definition as { handler: (args: string, ctx: unknown) => Promise<void> }).handler;
	const nonTui = makeCtx({ mode: "rpc" });
	await handler("", nonTui.ctx);
	assert.match(nonTui.notifications[0]!.message, /requires interactive TUI mode/);

	const noRuns = createSubagentCommandAdapters({ ...runtime, runs: () => [] });
	const empty = makeCtx();
	await (noRuns.command.definition as { handler: (args: string, ctx: unknown) => Promise<void> }).handler("", empty.ctx);
	assert.match(empty.notifications[0]!.message, /No subagent runs found/);
	assert.equal(opened.length, 0);

	const exact = makeCtx();
	await handler("11111111", exact.ctx);
	assert.match(exact.notifications.at(-1)!.message, /Ambiguous run id prefix/);
	assert.equal(opened.length, 0);

	await handler("11111111-aaaa-4aaa-8aaa-aaaaaaaaaaaa", exact.ctx);
	assert.deepEqual(opened, ["11111111-aaaa-4aaa-8aaa-aaaaaaaaaaaa"]);

	const picker = makeCtx();
	await handler("", picker.ctx);
	const options = picker.selects[0]!;
	assert.equal(options.length, 3);
	picker.setSelectAnswer(options[1]);
	await handler("", picker.ctx);
	assert.equal(opened.at(-1), "11111111-bbbb-4bbb-8bbb-bbbbbbbbbbbb");

	const missing = makeCtx();
	await handler("does-not-exist", missing.ctx);
	assert.match(missing.notifications.at(-1)!.message, /not found/);
});

test("shortcut adapter opens the highest-priority run and ignores non-TUI/absent targets", async () => {
	const target = makeRun({ id: "target-run", role: "explore" });
	const opened: string[] = [];
	let current: RunRecord | undefined = target;
	let shuttingDown = false;
	const runtime: SubagentCommandRuntime = {
		runs: () => (current ? [current] : []),
		openInspector: async (runId) => {
			opened.push(runId);
		},
		highestPriorityRun: () => current,
		isShuttingDown: () => shuttingDown,
	};
	const adapters = createSubagentCommandAdapters(runtime);
	const handler = (adapters.shortcut.definition as { handler: (ctx: unknown) => Promise<void> | void }).handler;

	const nonTui = makeCtx({ mode: "rpc" });
	await handler(nonTui.ctx);
	assert.equal(opened.length, 0);

	const normal = makeCtx();
	await handler(normal.ctx);
	assert.deepEqual(opened, ["target-run"]);

	current = undefined;
	const absent = makeCtx();
	await handler(absent.ctx);
	assert.match(absent.notifications.at(-1)!.message, /No subagent runs found/);

	current = target;
	shuttingDown = true;
	await handler(makeCtx().ctx);
	assert.equal(opened.length, 1, "shutdown ignores the shortcut");
});
