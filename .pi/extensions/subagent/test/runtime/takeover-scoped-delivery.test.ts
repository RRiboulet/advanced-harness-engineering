// SEC-05 takeover scoped-delivery regressions.
//
// The default takeover executor must never inject a follow-up into an active
// parent run: Pi queues an active follow-up without a fresh
// `before_agent_start`, so the orchestrator's takeover scope would never bind.
// Active parents are deferred until a distinct scoped run can start (or failed
// closed on abort/session loss); idle parents still receive the message
// immediately; the orchestrator also binds scope when the message enters
// context as a second fail-closed seam.

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { test } from "node:test";

import orchestratorExtension from "../../../orchestrator/index.ts";
import {
	ORCHESTRATION_EVENTS,
	PARENT_TAKEOVER_MESSAGE_TYPE,
	resolveRepoPolicyContext,
	subscribeOrchestrationEvent,
} from "../../../orchestrator/events.ts";
import type { RunRecord } from "../../index.ts";
import { SESSION_ID, withHarness, type Harness } from "../support/lifecycle-harness.ts";
import { createFakeHost } from "../fake-pi.ts";
import { waitFor } from "../helpers.ts";

function enableParentState(h: Harness, state: { idle: boolean; pending?: boolean }): void {
	Object.assign(h.ctx, {
		isIdle: () => state.idle,
		hasPendingMessages: () => state.pending === true,
	});
}

function takeoverMessages(h: Harness): Harness["messages"] {
	return h.messages.filter((entry) => entry.message.customType === PARENT_TAKEOVER_MESSAGE_TYPE);
}

async function startFailingRun(h: Harness): Promise<RunRecord> {
	const started = await h.call("subagent", {
		task: "scoped takeover fixture",
		role: "coder",
		tools: ["read"],
	});
	return started.details as RunRecord;
}

async function triggerLaunchFailure(h: Harness, run: RunRecord): Promise<void> {
	const child = await h.waitForChild(run.id);
	child.emit("error", new Error("spawn EAGAIN: worker unavailable"));
}

function isFinalTakeoverState(run: RunRecord | undefined): boolean {
	const takeover = run?.recovery?.takeover;
	if (!takeover || takeover.status === "offered") return false;
	// The pre-execution `approved` record is persisted before the delivery
	// handler runs; the final approved record carries the handler's output.
	return takeover.status !== "approved" || Boolean(takeover.output);
}

async function waitForTakeoverOffer(h: Harness): Promise<RunRecord> {
	let offered: RunRecord | undefined;
	await waitFor(async () => {
		const candidate = (await h.readRuns()).find((run) => run.recovery?.takeover !== undefined);
		if (!isFinalTakeoverState(candidate)) return false;
		offered = candidate;
		return true;
	});
	assert.ok(offered);
	return offered;
}

async function waitForDeferredTakeoverApproval(h: Harness, runId: string): Promise<RunRecord> {
	let deferred: RunRecord | undefined;
	await waitFor(async () => {
		const current = (await h.readRuns()).find((candidate) => candidate.id === runId);
		const takeover = current?.recovery?.takeover;
		if (takeover?.status !== "approved" || !/deferred/i.test(takeover.output ?? "")) return false;
		deferred = current;
		return true;
	});
	assert.ok(deferred);
	return deferred;
}

async function withIsolatedHarness<T>(fn: (h: Harness) => Promise<T>): Promise<T> {
	// A non-repository temp cwd keeps settlement from spawning shared-workspace
	// git snapshots; takeover delivery never depends on repo state.
	const cwd = await mkdtemp(path.join(tmpdir(), "subagent-takeover-scoped-"));
	try {
		return await withHarness({ cwd }, (h) => fn(h));
	} finally {
		await rm(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
}

type Host = ReturnType<typeof createFakeHost>;

async function createParentOrchestrator(cwd: string = process.cwd()): Promise<Host> {
	const host = createFakeHost({
		sessionId: SESSION_ID,
		hasUI: false,
		trusted: true,
		cwd,
	});
	const tool = (name: string) => ({ name, description: name, parameters: { type: "object", properties: {} } });
	Object.assign(host.pi, {
		getFlag: () => undefined,
		getThinkingLevel: () => "medium",
		getAllTools: () => [tool("read"), tool("write"), tool("bash")],
		getActiveTools: () => ["read", "write", "bash"],
		setActiveTools: () => undefined,
		getMcpServers: () => [],
		registerMessageRenderer: () => undefined,
		registerEntryRenderer: () => undefined,
	});
	orchestratorExtension(host.pi, { role: "parent" });
	await host.fire("session_start", {});
	return host;
}

async function assertDeliveredTakeoverIsScoped(message: Record<string, unknown>, cwd: string): Promise<void> {
	const host = await createParentOrchestrator(cwd);
	await host.fire("before_agent_start", {
		type: "before_agent_start",
		messageType: "custom",
		message,
		systemPromptOptions: { selectedTools: [] },
	});

	const allowedRead = await host.fire("tool_call", {
		type: "tool_call",
		toolName: "read",
		toolCallId: "call:takeover-read",
		input: { path: "README.md" },
	});
	assert.equal(allowedRead, undefined, "approved scoped tool remains allowed after delivery");

	const blockedWrite = (await host.fire("tool_call", {
		type: "tool_call",
		toolName: "write",
		toolCallId: "call:takeover-write",
		input: { path: "outside.txt", content: "x" },
	})) as { block?: boolean; reason?: string } | undefined;
	assert.equal(blockedWrite?.block, true, "out-of-scope tool is denied inside the delivered takeover scope");
	assert.match(blockedWrite?.reason ?? "", /parent-takeover-scope-denied/);
}

test("idle parent receives the default takeover immediately and its scope binds on the fresh run", async () => {
	await withIsolatedHarness(async (h) => {
		const parentState = { idle: true, pending: false };
		enableParentState(h, parentState);
		h.setSelectAnswer("Allow parent takeover");
		const run = await startFailingRun(h);
		await triggerLaunchFailure(h, run);

		await waitFor(() => takeoverMessages(h).length === 1);
		const delivered = takeoverMessages(h)[0]!;
		assert.equal(delivered.message.customType, PARENT_TAKEOVER_MESSAGE_TYPE);
		assert.deepEqual(delivered.options, { triggerTurn: true, deliverAs: "followUp" });
		const details = delivered.message.details as { takeover?: { runId?: string; tools?: string[] } };
		assert.equal(details.takeover?.runId, run.id);
		assert.deepEqual(details.takeover?.tools, ["read"]);
		const offered = await waitForTakeoverOffer(h);
		assert.equal(offered.recovery?.takeover?.status, "approved");

		await assertDeliveredTakeoverIsScoped(delivered.message, String(h.ctx.cwd));
	});
});

test("active parent wait defers the default takeover, sends no unscoped instructions, then starts a distinct scoped run", async () => {
	await withIsolatedHarness(async (h) => {
		const parentState = { idle: true, pending: false };
		enableParentState(h, parentState);
		h.setSelectAnswer("Allow parent takeover");
		const run = await startFailingRun(h);

		parentState.idle = false;
		const waiting = h.call("subagent_wait", { id: run.id, timeoutMs: 30_000 });
		await triggerLaunchFailure(h, run);
		await waiting;

		const deferred = await waitForDeferredTakeoverApproval(h, run.id);
		assert.match(
			deferred?.recovery?.takeover?.output ?? "",
			/deferred/i,
			"the active parent wait path acknowledges the deferred delivery",
		);
		assert.equal(
			takeoverMessages(h).length,
			0,
			"no takeover instructions enter the active parent run before a distinct scoped run can start",
		);
		assert.equal(
			h.messages.some((entry) => /Execute only the original operation scope/.test(String(entry.message.content))),
			false,
			"no unscoped takeover instructions are emitted while the parent is active",
		);

		await h.fire("agent_end", { messages: [] });
		parentState.idle = true;
		await h.fire("agent_settled", { aborted: false });

		assert.equal(takeoverMessages(h).length, 1, "the deferred takeover starts once the parent is idle");
		const delivered = takeoverMessages(h)[0]!;
		assert.equal(delivered.message.customType, PARENT_TAKEOVER_MESSAGE_TYPE);
		assert.deepEqual(delivered.options, { triggerTurn: true, deliverAs: "followUp" });
		assert.match(String(delivered.message.content), /original operation scope/);

		await h.fire("agent_settled", { aborted: false });
		assert.equal(takeoverMessages(h).length, 1, "settlement does not replay the deferred takeover");

		await assertDeliveredTakeoverIsScoped(delivered.message, String(h.ctx.cwd));
	});
});

test("aborted active parent rejects the deferred takeover without injecting unscoped instructions", async () => {
	await withIsolatedHarness(async (h) => {
		const parentState = { idle: true, pending: false };
		enableParentState(h, parentState);
		h.setSelectAnswer("Allow parent takeover");
		const run = await startFailingRun(h);

		parentState.idle = false;
		const waiting = h.call("subagent_wait", { id: run.id, timeoutMs: 30_000 });
		await triggerLaunchFailure(h, run);
		await waiting;
		await waitForDeferredTakeoverApproval(h, run.id);

		await h.fire("agent_end", { messages: [] });
		parentState.idle = true;
		await h.fire("agent_settled", { aborted: true });
		await waitFor(async () => {
			const current = (await h.readRuns()).find((candidate) => candidate.id === run.id);
			return current?.recovery?.takeover?.status === "failed";
		});
		assert.equal(takeoverMessages(h).length, 0, "aborted active parent receives no deferred takeover instructions");
		assert.match(
			(await h.readRuns()).find((candidate) => candidate.id === run.id)?.recovery?.takeover?.reason ?? "",
			/aborted/i,
		);
	});
});

test("unknown parent idleness fails closed and delivers no takeover instructions", async () => {
	await withIsolatedHarness(async (h) => {
		// The lifecycle harness context has no isIdle() until a test supplies it.
		h.setSelectAnswer("Allow parent takeover");
		const run = await startFailingRun(h);
		await triggerLaunchFailure(h, run);

		await waitFor(async () => {
			const current = (await h.readRuns()).find((candidate) => candidate.id === run.id);
			return current?.recovery?.takeover?.status === "failed";
		});
		const failed = (await h.readRuns()).find((candidate) => candidate.id === run.id);
		assert.match(failed?.recovery?.takeover?.reason ?? "", /idleness could not be confirmed/i);
		assert.equal(takeoverMessages(h).length, 0, "unsafe delivery sends no takeover instructions to the parent");
	});
});

test("orchestrator binds takeover scope when the approved message enters an active run without before_agent_start", async () => {
	const host = await createParentOrchestrator();
	const completions: unknown[] = [];
	subscribeOrchestrationEvent(host.pi, ORCHESTRATION_EVENTS.parentTakeoverCompleted, (payload) => completions.push(payload));
	const scope = {
		parentSessionId: SESSION_ID,
		idempotencyKey: "takeover:sec05-active-followup",
		operationId: "run:sec05-active-followup",
		runId: "run:sec05-active-followup",
		taskId: "task:sec05-active-followup",
		repoId: resolveRepoPolicyContext(process.cwd()).id,
		role: "coder",
		mode: "implement",
		modeSource: "explicit",
		tools: ["read"],
		capabilities: [],
	};
	await host.fire("message_start", {
		type: "message_start",
		message: {
			role: "custom",
			customType: PARENT_TAKEOVER_MESSAGE_TYPE,
			content: "approved takeover",
			display: true,
			details: { takeover: scope },
		},
	});
	const blocked = (await host.fire("tool_call", {
		type: "tool_call",
		toolName: "write",
		toolCallId: "call:active-followup-write",
		input: { path: "outside.txt", content: "x" },
	})) as { block?: boolean; reason?: string } | undefined;
	assert.equal(blocked?.block, true, "an active-run takeover message cannot execute unscoped");
	assert.match(blocked?.reason ?? "", /parent-takeover-scope-denied/);
	const allowed = await host.fire("tool_call", {
		type: "tool_call",
		toolName: "read",
		toolCallId: "call:active-followup-read",
		input: { path: "README.md" },
	});
	assert.equal(allowed, undefined);
	await host.fire("agent_settled", { aborted: false });
	assert.equal(completions.length, 1, "the active-run scope completes at settlement");
});
