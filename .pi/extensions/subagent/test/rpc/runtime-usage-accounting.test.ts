import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { test } from "node:test";

import { startRpcWorker, type RpcSettledPayload } from "../../rpc-supervisor.ts";
import {
	consultAdvisor,
	formatAdvisorRecord,
	readAdvisorState,
	sumUsage as sumAdvisorUsage,
	toPiUsage,
	ADVISOR_ENTRY_TYPE,
	type AdvisorUsage,
} from "../../../orchestrator/advisor.ts";
import { FakeRpcChild } from "../support/rpc-harness.ts";

async function waitFor(predicate: () => boolean, message: string): Promise<void> {
	const deadline = Date.now() + 2_000;
	while (!predicate()) {
		if (Date.now() >= deadline) throw new Error(message);
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
}

test("RPC accounting includes nested tool-result and advisor usage once with independent buckets", async (t) => {
	const runDir = await mkdtemp(path.join(tmpdir(), "uce15-rpc-usage-"));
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
		role: "reviewer",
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
		type: "message_update",
		usage: { input: 100, output: 50, cacheRead: 20, cacheWrite: 5, totalTokens: 175, cost: { total: 0.012 } },
	});
	child.emitRecord({
		type: "message_end",
		message: {
			role: "assistant",
			stopReason: "stop",
			content: [{ type: "text", text: "done" }],
			usage: { input: 100, output: 50, cacheRead: 20, cacheWrite: 5, totalTokens: 175, cost: { total: 0.012 } },
		},
	});
	const nested = { input: 10, output: 2, cacheRead: 3, cacheWrite: 1, totalTokens: 16, cost: { total: 0.002 } };
	child.emitRecord({ type: "tool_execution_end", toolCallId: "tool-fixed", toolName: "codemode", result: {}, usage: nested });
	child.emitRecord({
		type: "message_end",
		message: { role: "toolResult", toolCallId: "tool-fixed", content: [], usage: nested },
	});
	child.emitRecord({
		type: "usage",
		kind: "advisor",
		usage: { input: 5, output: 1, cacheRead: 2, cacheWrite: 0, totalTokens: 8, cost: { total: 0.001 } },
	});
	child.emitRecord({ type: "agent_settled", aborted: false });
	await waitFor(() => settled !== undefined, "RPC worker did not settle");

	const usage = settled!.usage;
	assert.ok(usage);
	assert.equal(usage.input, 115);
	assert.equal(usage.output, 53);
	assert.equal(usage.cacheRead, 25);
	assert.equal(usage.cacheWrite, 6);
	assert.equal(usage.totalTokens, 199);
	assert.equal(usage.cost, 0.015);
	assert.equal(usage.promptTokens, 146);
	assert.equal(usage.cacheHitRate, 25 / 146);
	assert.equal(usage.turns, 1);
	assert.equal(usage.incomplete, false);
});

test("nested advisor usage keeps output and cost unknown independently and never fabricates Pi zeroes", async () => {
	const registry = {
		find: (provider: string, model: string) => ({ provider, id: model }),
		getProviderAuthStatus: () => ({ configured: true }),
		complete: async () => ({
			role: "assistant",
			content: [{ type: "text", text: "Root cause: fixture." }],
			stopReason: "stop",
			usage: { input: 12, cacheRead: 3, cacheWrite: 1, totalTokens: 16 },
		}),
	};
	const call = await consultAdvisor({
		registry: registry as never,
		config: {
			provider: "fixed-provider",
			model: "fixed-model",
			cooldownMs: 1_000,
			budget: 1,
			minGateBlocks: 2,
			timeoutMs: 1_000,
			redact: true,
			fallback: null,
		},
		digest: { text: "fixed digest", bytes: 12, truncated: false },
		env: {},
	});
	assert.ok(call.usage);
	assert.equal(call.usage.input, 12);
	assert.equal(call.usage.output, null);
	assert.equal(call.usage.cost, null);
	assert.equal(call.usage.promptTokens, 16);
	assert.equal(call.usage.cacheHitRate, 3 / 16);
	assert.equal(call.usage.incomplete, true);
	assert.throws(() => toPiUsage(call.usage!), /incomplete|unknown/i);
	assert.match(formatAdvisorRecord({
		version: 1,
		at: 1,
		trigger: { kind: "loop-block", key: "fixed", summary: "fixed trigger" },
		model: { provider: "fixed-provider", model: "fixed-model" },
		fallbackFrom: null,
		status: "ok",
		called: true,
		reason: "fixture",
		verdict: "Root cause: fixture.",
		usage: call.usage,
		digest: { text: "fixed digest", bytes: 12, truncated: false },
		latencyMs: 1,
	}), /output unknown[\s\S]*cost unknown/);
});

test("advisor fallback addition and persisted records preserve independent unknown fields", () => {
	const incomplete: AdvisorUsage = {
		input: 10,
		output: null,
		cacheRead: 2,
		cacheWrite: 0,
		totalTokens: 12,
		cost: 0.01,
		promptTokens: 12,
		cacheHitRate: 2 / 12,
		incomplete: true,
		warnings: ["provider usage: missing usage.output; accounting incomplete"],
	};
	const complete: AdvisorUsage = {
		input: 5,
		output: 2,
		cacheRead: 1,
		cacheWrite: 0,
		totalTokens: 8,
		cost: 0.02,
		promptTokens: 6,
		cacheHitRate: 1 / 6,
		incomplete: false,
		warnings: [],
	};
	const summed = sumAdvisorUsage(incomplete, complete);
	assert.ok(summed);
	assert.equal(summed.input, 15);
	assert.equal(summed.output, null);
	assert.equal(summed.cost, 0.03);
	assert.equal(summed.promptTokens, 18);
	assert.equal(summed.cacheHitRate, 3 / 18);

	const state = readAdvisorState([{
		type: "custom",
		customType: ADVISOR_ENTRY_TYPE,
		data: {
			version: 1,
			at: 1,
			trigger: { kind: "loop-block", key: "fixed", summary: "fixed" },
			model: { provider: "p", model: "m" },
			status: "ok",
			called: true,
			usage: { input: 10, cacheRead: 2, cacheWrite: 0, totalTokens: 12, cost: 0.01 },
			digest: { text: "d", bytes: 1, truncated: false },
		},
	}]);
	assert.equal(state.last?.usage?.output, null);
	assert.equal(state.last?.usage?.cost, 0.01);
	assert.equal(state.last?.usage?.incomplete, true);
});
