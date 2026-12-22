import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { test } from "node:test";

import { startRpcWorker, type RpcSettledPayload } from "../rpc-supervisor.ts";
import { FakeRpcChild } from "./rpc-harness.ts";

async function waitFor(predicate: () => boolean, message: string): Promise<void> {
	const deadline = Date.now() + 2_000;
	while (!predicate()) {
		if (Date.now() >= deadline) throw new Error(message);
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
}

function usage(input: number, output: number, cacheRead: number, cacheWrite: number, cost: number) {
	return {
		input,
		output,
		cacheRead,
		cacheWrite,
		totalTokens: input + output + cacheRead + cacheWrite,
		cost: { total: cost },
	};
}

test("RPC nested tool calls are replaced by their parent tool-result aggregate, not added twice", async (t) => {
	const runDir = await mkdtemp(path.join(tmpdir(), "uce15-rpc-nested-"));
	t.after(() => rm(runDir, { recursive: true, force: true }));
	const child = new FakeRpcChild({ sessionFile: path.join(runDir, "session.jsonl") });
	let settled: RpcSettledPayload | undefined;
	const worker = startRpcWorker({
		runId: "run-fixed",
		runDir,
		command: "pi",
		args: [],
		cwd: runDir,
		env: {},
		initialPrompt: "synthetic fixture",
		spawnRpc: () => child,
		onSettled: (payload) => {
			settled = payload;
		},
	});
	t.after(() => void worker.cancel());
	await waitFor(() => child.commands.length >= 2, "RPC startup did not finish");

	child.emitRecord({ type: "turn_start" });
	child.emitRecord({
		type: "message_end",
		message: {
			role: "assistant",
			stopReason: "stop",
			content: [{ type: "text", text: "done" }],
			usage: usage(100, 50, 20, 5, 0.1),
		},
	});
	// Pi gives nested calls their own ids and puts parentToolCallId on their
	// events. The eventual top-level toolResult carries the sum of those calls.
	child.emitRecord({
		type: "tool_execution_end",
		toolCallId: "tool-root/1",
		parentToolCallId: "tool-root",
		toolName: "codemode",
		result: { usage: usage(10, 2, 3, 1, 0.01) },
	});
	child.emitRecord({
		type: "tool_execution_end",
		toolCallId: "tool-root/1",
		parentToolCallId: "tool-root",
		toolName: "codemode",
		result: { usage: usage(10, 2, 3, 1, 0.01) },
	});
	child.emitRecord({
		type: "tool_execution_end",
		toolCallId: "tool-root/2",
		parentToolCallId: "tool-root",
		toolName: "codemode",
		result: { usage: usage(20, 4, 6, 2, 0.02) },
	});
	child.emitRecord({
		type: "message_end",
		message: {
			role: "toolResult",
			toolCallId: "tool-root",
			content: [],
			usage: usage(30, 6, 9, 3, 0.03),
		},
	});
	const advisorUsage = usage(5, 1, 2, 0, 0.005);
	child.emitRecord({ type: "usage", kind: "advisor", id: "advisor-fixed", usage: advisorUsage });
	child.emitRecord({ type: "usage", kind: "advisor", id: "advisor-fixed", usage: advisorUsage });
	child.emitRecord({ type: "agent_settled", aborted: false });
	await waitFor(() => settled !== undefined, "RPC worker did not settle");

	const accounted = settled!.usage;
	assert.ok(accounted);
	assert.equal(accounted.input, 135, "100 main + 30 nested aggregate + 5 advisor");
	assert.equal(accounted.output, 57);
	assert.equal(accounted.cacheRead, 31);
	assert.equal(accounted.cacheWrite, 8);
	assert.equal(accounted.cost, 0.135);
	assert.equal(accounted.promptTokens, 174);
	assert.equal(accounted.cacheHitRate, 31 / 174);
	assert.equal(accounted.incomplete, false);
});
