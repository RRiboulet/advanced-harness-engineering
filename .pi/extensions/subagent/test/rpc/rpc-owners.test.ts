// SUB-12 unit owners: JSONL framing/transport, stream journal, usage tracker,
// settlement gate/payload, failure state and activity summary.

import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";

import { createFailureState } from "../../rpc/failure-state.ts";
import { createJsonlRecordParser, createRpcTransport } from "../../rpc/jsonl-transport.ts";
import { buildAgentSettlement, createSettlementGate } from "../../rpc/settlement.ts";
import { createStreamJournal } from "../../rpc/stream-journal.ts";
import { createRpcUsageTracker } from "../../rpc/usage-tracker.ts";
import { createChildActivityTracker } from "../../rpc/activity-tracker.ts";
import { buildSettledActivitySummary } from "../../rpc/activity-summary.ts";
import { FakeRpcChild } from "../support/rpc-harness.ts";

test("JSONL parser handles combined and split UTF-8 frames, CRLF, malformed and oversized lines", () => {
	const records: Record<string, unknown>[] = [];
	const parser = createJsonlRecordParser((record) => records.push(record), { maxLineBytes: 80 });
	const first = Buffer.from(
		`${JSON.stringify({ type: "agent_start" })}\r\n${JSON.stringify({ type: "message_end", text: "A\u2028B-😀" })}\n`,
		"utf8",
	);
	// Split in the middle of a multi-byte emoji, with two records combined in one chunk.
	const emojiStart = first.indexOf(Buffer.from("😀", "utf8"));
	assert.ok(emojiStart > 0, "expected the emoji in the combined frame");
	parser.write(first.subarray(0, emojiStart + 2));
	parser.write(first.subarray(emojiStart + 2));
	parser.write("{not-json}\n");
	parser.write(`${"x".repeat(200)}\n`);
	parser.write(`${JSON.stringify({ type: "agent_settled", aborted: false })}\n`);
	parser.end();
	assert.deepEqual(
		records.map((record) => record.type),
		["agent_start", "message_end", "agent_settled"],
	);
	assert.equal(records[1]!.text, "A\u2028B-😀");
});

test("RPC transport correlates responses and rejects pending commands on close", async () => {
	const child = new FakeRpcChild({ autoRespondGetState: false, autoRespondPrompt: false });
	const delivered: Record<string, unknown>[] = [];
	const transport = createRpcTransport({
		child,
		isAlive: () => true,
		onRecord: (record) => {
			delivered.push(record);
			transport.resolveResponse(record);
		},
	});
	const pending = transport.sendCommand({ type: "get_state" }, 5_000);
	const command = child.commands[0]!;
	assert.equal(command.type, "get_state");
	child.emitRecord({ id: command.id, type: "response", command: "get_state", success: true, data: {} });
	const response = await pending;
	assert.equal(response.success, true);
	assert.equal(delivered.length, 1);

	const rejected = transport.sendCommand({ type: "prompt", message: "x" }, 5_000);
	const error = new Error("closed");
	transport.rejectPending(error);
	await assert.rejects(rejected, /closed/);
	transport.dispose();
});

test("stream journal normalizes envelopes, sanitizes, sequences and flushes records", async () => {
	const dir = await mkdtemp(path.join(os.tmpdir(), "rpc-journal-owner-"));
	try {
		const events: Array<{ seq?: number; record: Record<string, unknown> }> = [];
		const journal = createStreamJournal({
			streamPath: path.join(dir, "stream.jsonl"),
			runId: "run-journal",
			onStreamEvent: (event) => events.push(event),
		});
		assert.equal(journal.appendRawRecord({ seq: 9 }), null);
		const first = journal.appendRawRecord({ type: "agent_start", seq: 50, ts: 2 });
		assert.equal(first?.type, "agent_start");
		const update = journal.appendRawRecord({
			type: "message_update",
			assistantMessageEvent: { type: "text_delta", delta: "password: hun" },
		});
		assert.equal(update?.type, "message_update");
		assert.equal(journal.appendRawRecord({ type: "agent_settled", aborted: false })?.type, "agent_settled");
		await journal.flush();
		const raw = await readFile(path.join(dir, "stream.jsonl"), "utf8");
		assert.ok(!raw.includes("hunter"));
		const lines = raw
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as { seq: number; type: string });
		assert.deepEqual(lines.map((line) => line.seq), [1, 2, 3]);
		assert.deepEqual(events.map((event) => event.seq), [1, 2, 3]);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("usage tracker accumulates assistant/nested contributions and replaces aggregates", () => {
	let notify = 0;
	const tracker = createRpcUsageTracker({ notifySnapshot: () => { notify += 1; } });
	tracker.incrementTurns();
	tracker.recordAssistantMessage({
		role: "assistant",
		usage: { input: 100, output: 20, totalTokens: 120, cost: { total: 0.01 } },
	});
	assert.equal(tracker.getLatestUsage()?.totalTokens, 120);
	tracker.recordMessageUpdate({ input: 50, output: 10, totalTokens: 60, cost: { total: 0.005 } });
	assert.equal(tracker.getLatestUsage()?.totalTokens, 180);
	tracker.recordNestedUsage({ input: 5, output: 5, totalTokens: 10, cost: { total: 0.001 } }, "child-1", "parent-1");
	assert.ok((tracker.getCompletedUsage()?.totalTokens ?? 0) >= 130);
	tracker.recordNestedUsage({ input: 20, output: 10, totalTokens: 30, cost: { total: 0.003 } }, "parent-1", "parent-1", true);
	const latest = tracker.getLatestUsage();
	assert.equal(latest?.totalTokens, 150, "aggregate replaces nested children under the same parent");
	assert.equal(tracker.getTurns(), 1);
	assert.ok(notify > 0);
});

test("settlement gate claims once and cancellation blocks every settlement", () => {
	const gate = createSettlementGate();
	assert.equal(gate.claim(), true);
	assert.equal(gate.claim(), false);
	assert.equal(gate.settled, true);
	assert.equal(gate.cancelled, false);

	const cancelled = createSettlementGate();
	cancelled.cancel();
	assert.equal(cancelled.cancelled, true);
	assert.equal(cancelled.settled, true);
	assert.equal(cancelled.claim(), false);
});

test("agent settlement payload preserves status, redaction, maxTurns and failure metadata", () => {
	const failureState = createFailureState();
	failureState.noteToolStart("bash");
	const completed = buildAgentSettlement({
		aborted: false,
		lastAssistant: {
			role: "assistant",
			stopReason: "stop",
			content: [{ type: "text", text: "done api_key: secret-value" }],
			provider: "example",
			model: "model",
		},
		maxTurnsExceeded: false,
		usage: { input: 1, output: 1, totalTokens: 2, turns: 1 },
		activitySummary: undefined,
		sessionFile: "/tmp/session.jsonl",
		failureMetadata: (overrides) => failureState.snapshot(overrides),
	});
	assert.equal(completed.status, "completed");
	assert.match(completed.output, /\[redacted\]/);
	assert.equal(completed.sessionFile, "/tmp/session.jsonl");
	assert.equal(completed.provider, "example");

	const failed = buildAgentSettlement({
		aborted: true,
		lastAssistant: undefined,
		lastAgentError: "api_key: hidden",
		maxTurnsExceeded: true,
		maxTurns: 2,
		failureMetadata: (overrides) => failureState.snapshot(overrides),
	});
	assert.equal(failed.status, "failed");
	assert.match(failed.error ?? "", /maxTurns ceiling \(2 turns\)/);
	assert.equal(failed.failure?.maxTurnsExceeded, true);
	assert.equal(failed.failure?.sawToolExecution, true);
});

test("failure state builds phase/external-mutation/policy snapshots", () => {
	const state = createFailureState();
	assert.equal(state.snapshot().phase, "startup");
	state.noteToolStart("mcp__chrome_devtools__click");
	state.noteToolEnd("mcp__chrome_devtools__click", false);
	state.setAuthorizationDenied(true);
	state.setPolicyRejection({ code: "worker-policy-invalid" } as never);
	state.setPromptAccepted();
	const metadata = state.snapshot({ stopReason: "error" });
	assert.equal(metadata.phase, "running");
	assert.equal(metadata.sawToolExecution, true);
	assert.equal(metadata.externalMutation?.integrationId, "mcp:chrome-devtools");
	assert.equal(metadata.externalMutation?.succeeded, true);
	assert.equal(metadata.authorizationDenied, true);
	assert.equal(metadata.policyRejection?.code, "worker-policy-invalid");
	assert.equal(metadata.stopReason, "error");
});

test("settled activity summary merges tracker edits and preserves no-git behavior", async () => {
	const tracker = createChildActivityTracker(() => 1000);
	tracker.onStart({ toolCallId: "1", toolName: "edit", args: { path: "a.ts", oldText: "a\nb", newText: "a" } });
	tracker.onEnd({ toolCallId: "1", isError: false });
	const summary = await buildSettledActivitySummary({
		activityTracker: tracker,
		captureGit: false,
		preGitSnapshotPromise: Promise.resolve(undefined),
		cwd: process.cwd(),
		canonicalCwd: process.cwd(),
		role: undefined,
	});
	assert.deepEqual(summary?.editedFiles.map((entry) => entry.path), ["a.ts"]);
	assert.equal(summary?.editedFiles[0]?.changedLines, 2);
});
