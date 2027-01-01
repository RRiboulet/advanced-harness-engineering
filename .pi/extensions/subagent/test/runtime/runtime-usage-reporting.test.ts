import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import * as path from "node:path";
import { test } from "node:test";

import type { RunRecord } from "../../index.ts";
import type { PlanRecord } from "../../plan.ts";
import type { RunUsage } from "../../usage.ts";
import { waitFor } from "../helpers.ts";
import { withHarness, type Harness } from "../support/lifecycle-harness.ts";

function completeUsage(input: number, output: number, cacheRead: number, cost: number) {
	return {
		input,
		output,
		cacheRead,
		cacheWrite: 0,
		totalTokens: input + output + cacheRead,
		cost: { total: cost },
	};
}

async function emitAssistantUsage(h: Harness, run: RunRecord, raw: unknown): Promise<void> {
	await h.emitRpcEvent(run, { type: "turn_start" });
	await h.emitRpcEvent(run, {
		type: "message_end",
		message: { role: "assistant", stopReason: "stop", content: [], usage: raw },
	});
}

async function writeDurableTranscript(
	run: RunRecord,
	records: Array<Record<string, unknown>>,
): Promise<void> {
	const sessionFile =
		run.sessionFile ?? path.join(run.runDir, "session", `2026-01-01T00-00-00-000Z_${run.id}.jsonl`);
	await mkdir(path.dirname(sessionFile), { recursive: true });
	const lines = [
		{ type: "session", version: 3, id: run.id, cwd: run.cwd },
		{ type: "model_change", id: `mc-${run.id}`, provider: run.provider, modelId: run.model },
		...records.map((record) => {
			if (typeof record.type === "string") return record;
			return {
				type: "message",
				message: {
					role: record.role ?? "assistant",
					provider: run.provider,
					model: run.model,
					content: [],
					stopReason: "stop",
					usage: record.usage,
				},
			};
		}),
	];
	await writeFile(sessionFile, `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`, "utf8");
}

test("settlement reconciles cumulative RPC and transcript snapshots without losing or doubling nested work", async () => {
	await withHarness(undefined, async (h) => {
		const run = (await h.call("subagent", { task: "nested usage reconciliation" })).details as unknown as RunRecord;
		await h.waitForChild(run.id);
		await waitFor(() => Boolean(run.sessionFile));
		assert.ok(run.sessionFile);
		const main = completeUsage(100, 50, 20, 0.1);
		await emitAssistantUsage(h, run, main);
		await h.emitRpcEvent(run, {
			type: "message_end",
			message: { role: "toolResult", toolCallId: "tool-root", content: [], usage: completeUsage(30, 6, 9, 0.03) },
		});
		await h.emitRpcEvent(run, {
			type: "usage",
			kind: "advisor",
			id: "advisor-fixed",
			usage: completeUsage(5, 1, 2, 0.005),
		});
		// The durable transcript is a matching cumulative view of the same work,
		// not another delta. It carries identity plus nested/advisor usage so the
		// complete terminal snapshot is corroborated before publication.
		await writeDurableTranscript(run, [
			{ usage: main },
			{ role: "toolResult", usage: completeUsage(30, 6, 9, 0.03) },
			{ type: "usage", kind: "advisor", usage: completeUsage(5, 1, 2, 0.005) },
		]);
		await h.completeRun(run, { output: "done" });

		const settled = (await h.readRuns()).find((candidate) => candidate.id === run.id);
		assert.equal(settled?.usage?.incomplete, false, "durable matching transcript and identity publish complete usage");
		assert.equal(settled?.usage?.input, 135, "keep the larger cumulative baseline, never 100 (lost nested) or 235 (double main)");
		assert.equal(settled?.usage?.output, 57);
		assert.equal(settled?.usage?.cacheRead, 31);
		assert.equal(settled?.usage?.totalTokens, 223);
		assert.equal(settled?.usage?.cost, 0.135);
		assert.equal(settled?.usage?.promptTokens, 166);
		assert.equal(settled?.usage?.cacheHitRate, 31 / 166);
	});
});

test("plan status and wait reconcile task totals and every retry attempt", async () => {
	await withHarness(undefined, async (h) => {
		const launched = await h.call("subagent", {
			tasks: [{ id: "task-a", task: "retry with usage", retries: 1 }],
		});
		const plan = launched.details.plan as unknown as PlanRecord;
		const first = (launched.details.runs as unknown as RunRecord[])[0]!;
		const firstChild = await h.waitForChild(first.id);
		await emitAssistantUsage(h, first, completeUsage(10, 5, 5, 0.01));
		await writeDurableTranscript(first, [{ usage: completeUsage(10, 5, 5, 0.01) }]);
		// An unexpected exit before settling is an explicitly retryable launch /
		// unavailability outcome, unlike a settled worker failure.
		firstChild.exitWith(1);
		await waitFor(async () => (await h.readRuns()).find((run) => run.id === first.id)?.status === "failed");

		let second: RunRecord | undefined;
		await waitFor(async () => {
			second = (await h.readRuns()).find((run) => run.id !== first.id && run.stepId === "task-a");
			return second?.status === "running";
		});
		assert.ok(second);
		await emitAssistantUsage(h, second, completeUsage(20, 10, 10, 0.02));
		await writeDurableTranscript(second, [{ usage: completeUsage(20, 10, 10, 0.02) }]);
		await h.completeRun(second, { output: "second completed" });

		const waited = await h.call("subagent_wait", { plan: plan.id, timeoutMs: 5_000 });
		const waitedPlan = waited.details.plan as unknown as PlanRecord & { usage?: RunUsage };
		const waitedStep = waitedPlan.steps[0] as PlanRecord["steps"][number] & { usage?: RunUsage };
		assert.equal(waitedPlan.usage?.input, 30);
		assert.equal(waitedPlan.usage?.output, 15);
		assert.equal(waitedPlan.usage?.cacheRead, 15);
		assert.equal(waitedPlan.usage?.cacheWrite, 0);
		assert.equal(waitedPlan.usage?.promptTokens, 45);
		assert.equal(waitedPlan.usage?.cacheHitRate, 15 / 45);
		assert.equal(waitedPlan.usage?.totalTokens, 60);
		assert.equal(waitedPlan.usage?.cost, 0.03);
		assert.equal(waitedPlan.usage?.turns, 2);
		assert.equal(waitedPlan.usage?.incomplete, false);
		assert.deepEqual(waitedStep.usage, waitedPlan.usage);

		const attempts = waited.details.runs as unknown as RunRecord[];
		assert.deepEqual(new Set(attempts.map((run) => run.id)), new Set([first.id, second!.id]));
		assert.equal(attempts.find((run) => run.id === first.id)?.usage?.input, 10);
		assert.equal(attempts.find((run) => run.id === second!.id)?.usage?.input, 20);
		assert.match(waited.text, /plan usage: 60 tok/);
		assert.match(waited.text, /task usage: 60 tok/);
		assert.match(waited.text, /attempt 1[\s\S]*input 10/);
		assert.match(waited.text, /attempt 2[\s\S]*input 20/);

		const inspected = await h.call("subagent_status", { id: plan.id });
		assert.match(inspected.text, /plan usage: 60 tok/);
		assert.match(inspected.text, /task usage: 60 tok/);
		const listed = await h.call("subagent_status", { compact: true });
		assert.match(listed.text, /60 tok/);
	});
});
