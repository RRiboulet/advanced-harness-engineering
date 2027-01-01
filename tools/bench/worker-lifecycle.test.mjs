// Deterministic producer -> durable state -> collector lifecycle regressions.
//
// These tests are offline and synthetic: they drive the real subagent parent
// runtime with a fake RPC child, persist its durable state in a temporary agent
// directory, and feed that state to the benchmark accounting collector. No
// model, network, credential, real result directory or ledger is touched.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";

import {
	collectSubagentAccounting,
	buildCellAccounting,
	summarizeEvents,
	totalUsageSignal,
} from "./lib/events.mjs";
import { withHarness } from "../../.pi/extensions/subagent/test/support/lifecycle-harness.ts";
import {
	SESSION_ID,
	waitForRunStatus,
} from "../../.pi/extensions/subagent/test/support/lifecycle-harness.ts";
import { waitFor } from "../../.pi/extensions/subagent/test/helpers.ts";
import { isCompleteUsage } from "../../.pi/extensions/subagent/usage.ts";

const PROVIDER = "fixture";
const MODEL = "worker-model";
const SESSION_PREFIX = "2026-01-01T00-00-00-000Z";
const USAGE = {
	input: 20,
	output: 10,
	cacheRead: 5,
	cacheWrite: 5,
	totalTokens: 40,
	cost: { total: 0.004 },
};

function childSessionPath(run) {
	return path.join(run.runDir, "session", `${SESSION_PREFIX}_${run.id}.jsonl`);
}

function delayedChildTranscript(run, { writeDelayMs = 250 } = {}) {
	const file = childSessionPath(run);
	const records = [
		{ type: "session", version: 3, id: run.id, cwd: run.cwd },
		{ type: "model_change", id: `mc-${run.id}`, provider: PROVIDER, modelId: MODEL },
		{
			type: "message",
			id: `assistant-${run.id}`,
			message: {
				role: "assistant",
				provider: PROVIDER,
				model: MODEL,
				content: [{ type: "text", text: "worker done" }],
				stopReason: "stop",
				usage: USAGE,
			},
		},
	];
	return {
		file,
		writeNow() {
			writeFileSync(file, `${records.map((record) => JSON.stringify(record)).join("\n")}\n`, "utf8");
		},
	};
}

function parentRecordsWithUsage({ run, usageEntries, sessionDir }) {
	const records = [
		{ type: "session", version: 3, id: SESSION_ID, cwd: run.cwd },
		{ type: "model_change", id: "mc-parent", provider: PROVIDER, modelId: MODEL },
		{
			type: "message",
			id: "parent-assistant",
			message: {
				role: "assistant",
				provider: PROVIDER,
				model: MODEL,
				content: [
					{
						type: "toolCall",
						id: "call-worker-1",
						name: "subagent",
						arguments: { role: "coder", task: "do work" },
					},
				],
				usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { total: 0.001 } },
			},
		},
		{
			type: "message",
			id: "parent-result-worker-1",
			message: {
				role: "toolResult",
				toolCallId: "call-worker-1",
				toolName: "subagent",
				isError: false,
				content: [{ type: "text", text: "started" }],
				details: {
					id: run.id,
					attempt: 1,
					mode: "standalone",
					role: "coder",
					provider: PROVIDER,
					model: MODEL,
					runDir: run.runDir,
				},
			},
		},
		...usageEntries,
	];
	writeFileSync(
		path.join(sessionDir, `${SESSION_PREFIX}_${SESSION_ID}.jsonl`),
		`${records.map((record) => JSON.stringify(record)).join("\n")}\n`,
		"utf8",
	);
	return records;
}

test("producer waits for a delayed final worker transcript write before publishing terminal evidence", async () => {
	await withHarness({}, async (h, agentDir) => {
		const usageEntries = [];
		h.pi.appendUsage = (record) => {
			usageEntries.push({
				type: "usage",
				id: `usage-${usageEntries.length + 1}`,
				kind: record.kind,
				provider: record.provider,
				model: record.model,
				usage: record.usage,
				...(record.note ? { note: record.note } : {}),
			});
		};

		const launch = await h.call("subagent", {
			task: "complete with a delayed final transcript write",
			role: "coder",
			provider: PROVIDER,
			model: MODEL,
		});
		const run = launch.details;
		const child = await h.waitForChild(run.id);

		const delayed = delayedChildTranscript(run, { writeDelayMs: 250 });
		const initial = [
			JSON.stringify({ type: "session", version: 3, id: run.id, cwd: run.cwd }),
			JSON.stringify({ type: "model_change", id: `mc-${run.id}`, provider: PROVIDER, modelId: MODEL }),
		];
		writeFileSync(delayed.file, `${initial.join("\n")}\n`, "utf8");

		let timer;
		let finalWriteLanded = false;
		const scheduleFinalWrite = () => {
			timer = setTimeout(() => {
				delayed.writeNow();
				finalWriteLanded = true;
			}, 250);
		};
		const originalKill = child.kill.bind(child);
		child.kill = (signal) => {
			if (timer) {
				clearTimeout(timer);
				timer = undefined;
			}
			return originalKill(signal);
		};
		scheduleFinalWrite();

		child.emitRecord({
			type: "message_end",
			message: {
				role: "assistant",
				provider: PROVIDER,
				model: MODEL,
				content: [{ type: "text", text: "worker done" }],
				stopReason: "stop",
				usage: USAGE,
			},
		});
		child.emitRecord({ type: "agent_settled", aborted: false });

		await waitForRunStatus(h, "completed");
		const completed = (await h.readRuns()).find((entry) => entry.id === run.id);
		assert.ok(completed);

		assert.equal(finalWriteLanded, true, "terminal evidence must wait for the delayed final transcript write");
		await waitFor(() => child.killed, 2_000);
		assert.equal(child.killed, true, "the child is still released after the durable write");

		const parentSessionDir = path.join(agentDir, "parent-sessions");
		mkdirSync(parentSessionDir, { recursive: true });
		const parentRecords = parentRecordsWithUsage({ run, usageEntries, sessionDir: parentSessionDir });
		const summary = summarizeEvents(parentRecords);
		const sub = collectSubagentAccounting({
			parentSessionId: SESSION_ID,
			agentDir,
			parentSessionDir,
		});
		const accounting = buildCellAccounting({
			protocolModel: `${PROVIDER}/${MODEL}`,
			summary,
			subagentAccounting: sub,
			captureComplete: true,
		});
		assert.equal(usageEntries.length, 1, "complete usage is recorded once");
		assert.equal(accounting.expectedWorkers, 1);
		assert.equal(accounting.workers.length, 1);
		assert.equal(accounting.workers[0].id, run.id);
		assert.equal(accounting.workers[0].tokensKnown, true);
		assert.equal(accounting.workers[0].tokens.totalTokens, USAGE.totalTokens);
		assert.equal(accounting.captureComplete, true);
		assert.equal(accounting.tokens.known, true);
		assert.equal(accounting.tokens.total, 55);
		assert.equal(totalUsageSignal({ accounting }).known, true);
	});
});

function recordingUsageHost(h) {
	const usageEntries = [];
	h.pi.appendUsage = (record) => {
		usageEntries.push({
			type: "usage",
			id: `usage-${usageEntries.length + 1}`,
			kind: record.kind,
			provider: record.provider,
			model: record.model,
			usage: record.usage,
			...(record.note ? { note: record.note } : {}),
		});
	};
	return usageEntries;
}

async function settleCompletedWorker(h, run) {
	const child = await h.waitForChild(run.id);
	child.emitRecord({
		type: "message_end",
		message: {
			role: "assistant",
			provider: PROVIDER,
			model: MODEL,
			content: [{ type: "text", text: "worker done" }],
			stopReason: "stop",
			usage: USAGE,
		},
	});
	child.emitRecord({ type: "agent_settled", aborted: false });
	await waitForRunStatus(h, "completed");
	return (await h.readRuns()).find((entry) => entry.id === run.id);
}

function collectForCompletedWorker({ run, usageEntries, agentDir }) {
	const parentSessionDir = path.join(agentDir, "parent-sessions");
	mkdirSync(parentSessionDir, { recursive: true });
	const parentRecords = parentRecordsWithUsage({ run, usageEntries, sessionDir: parentSessionDir });
	const summary = summarizeEvents(parentRecords);
	const sub = collectSubagentAccounting({
		parentSessionId: SESSION_ID,
		agentDir,
		parentSessionDir,
	});
	const accounting = buildCellAccounting({
		protocolModel: `${PROVIDER}/${MODEL}`,
		summary,
		subagentAccounting: sub,
		captureComplete: true,
	});
	return { accounting };
}

test("producer fails closed when a completed worker transcript is missing", async () => {
	await withHarness({}, async (h, agentDir) => {
		const usageEntries = recordingUsageHost(h);
		const launch = await h.call("subagent", {
			task: "complete without a durable child transcript",
			role: "coder",
			provider: PROVIDER,
			model: MODEL,
		});
		const run = launch.details;
		await h.waitForChild(run.id);
		rmSync(childSessionPath(run), { force: true });

		const completed = await settleCompletedWorker(h, run);
		assert.ok(completed);
		assert.equal(completed.status, "completed");
		assert.equal(isCompleteUsage(completed.usage), false, "missing durable transcript cannot publish complete usage");
		assert.equal(completed.usage?.incomplete, true);
		assert.equal(completed.usage?.totalTokens, USAGE.totalTokens, "observed lower bound stays visible");
		assert.equal(usageEntries.length, 0, "no complete terminal usage record is appended");

		const { accounting } = collectForCompletedWorker({ run, usageEntries, agentDir });
		assert.equal(accounting.tokens.known, false);
		assert.equal(accounting.tokens.total, null);
		assert.equal(accounting.tokens.workers, null);
		assert.equal(accounting.tokens.parent, 15, "independent parent usage stays known");
	});
});

test("producer fails closed when matching transcript usage never becomes durable before the bounded wait ends", async () => {
	await withHarness({}, async (h, agentDir) => {
		const usageEntries = recordingUsageHost(h);
		const launch = await h.call("subagent", {
			task: "complete after only the transcript identity is durable",
			role: "coder",
			provider: PROVIDER,
			model: MODEL,
		});
		const run = launch.details;
		await h.waitForChild(run.id);
		const file = childSessionPath(run);
		mkdirSync(path.dirname(file), { recursive: true });
		writeFileSync(
			file,
			`${[
				{ type: "session", version: 3, id: run.id, cwd: run.cwd },
				{ type: "model_change", id: `mc-${run.id}`, provider: PROVIDER, modelId: MODEL },
			]
				.map((record) => JSON.stringify(record))
				.join("\n")}\n`,
			"utf8",
		);

		const completed = await settleCompletedWorker(h, run);
		assert.ok(completed);
		assert.equal(completed.status, "completed");
		assert.equal(isCompleteUsage(completed.usage), false, "timed-out transcript sync cannot publish complete usage");
		assert.equal(completed.usage?.incomplete, true);
		assert.equal(completed.usage?.totalTokens, USAGE.totalTokens, "observed lower bound stays visible");
		assert.ok(
			completed.usage?.warnings?.some((warning) => /terminal usage unknown: worker-transcript-usage-timeout/.test(warning)),
			JSON.stringify(completed.usage?.warnings),
		);
		assert.equal(usageEntries.length, 0, "no complete terminal usage record is appended");

		const { accounting } = collectForCompletedWorker({ run, usageEntries, agentDir });
		assert.equal(accounting.tokens.known, false);
		assert.equal(accounting.tokens.total, null);
	});
});

test("producer rejects a transcript whose durable model identity does not match the run", async () => {
	await withHarness({}, async (h) => {
		const usageEntries = recordingUsageHost(h);
		const launch = await h.call("subagent", {
			task: "complete with a wrong transcript identity",
			role: "coder",
			provider: PROVIDER,
			model: MODEL,
		});
		const run = launch.details;
		await h.waitForChild(run.id);
		const file = childSessionPath(run);
		mkdirSync(path.dirname(file), { recursive: true });
		writeFileSync(
			file,
			`${[
				{ type: "session", version: 3, id: run.id, cwd: run.cwd },
				{ type: "model_change", id: `mc-${run.id}`, provider: "other-provider", modelId: "other-model" },
				{
					type: "message",
					id: `assistant-${run.id}`,
					message: {
						role: "assistant",
						provider: "other-provider",
						model: "other-model",
						content: [{ type: "text", text: "worker done" }],
						stopReason: "stop",
						usage: USAGE,
					},
				},
			]
				.map((record) => JSON.stringify(record))
				.join("\n")}\n`,
			"utf8",
		);

		const completed = await settleCompletedWorker(h, run);
		assert.ok(completed);
		assert.equal(completed.status, "completed");
		assert.equal(isCompleteUsage(completed.usage), false, "mismatched transcript identity cannot publish complete usage");
		assert.equal(completed.usage?.incomplete, true);
		assert.ok(
			completed.usage?.warnings?.some((warning) => /terminal usage unknown: worker-transcript-identity-mismatch/.test(warning)),
			JSON.stringify(completed.usage?.warnings),
		);
		assert.equal(usageEntries.length, 0, "no complete terminal usage record is appended");
	});
});


const WORKER_SESSION_PREFIX = "2026-01-01T00-01-00-000Z";

function makeUsage(totalTokens, { input = totalTokens - 1, output = 1, cacheRead = 0, cacheWrite = 0, cost = 0.001 } = {}) {
	return { input, output, cacheRead, cacheWrite, totalTokens, cost: { total: cost } };
}

function completeWorkerRecords({ runId, provider = PROVIDER, model = MODEL, usage = makeUsage(10) }) {
	return [
		{ type: "session", version: 3, id: runId, cwd: process.cwd() },
		{ type: "model_change", id: `mc-${runId}`, provider, modelId: model },
		{
			type: "message",
			id: `assistant-${runId}`,
			message: {
				role: "assistant",
				provider,
				model,
				content: [{ type: "text", text: "done" }],
				stopReason: "stop",
				usage,
			},
		},
	];
}

function makeCollectorWorld(t, {
	workers = [],
	refusedCalls = [],
	extraRunDirs = [],
	parentProvider = PROVIDER,
	parentModel = MODEL,
	parentUsage = makeUsage(20),
	usageRecords = [],
	runsIndex,
	parentRecordsExtra = [],
}) {
	const root = mkdtempSync(path.join(os.tmpdir(), "worker-lifecycle-collector-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const agentDir = path.join(root, "agent");
	const sessionDir = path.join(root, "sessions");
	const parentId = "parent-collector-1";
	mkdirSync(sessionDir, { recursive: true });
	mkdirSync(agentDir, { recursive: true });

	const toolCalls = [];
	const results = [];
	workers.forEach((worker, index) => {
		const runId = worker.runId ?? `worker-${index + 1}`;
		const role = worker.role ?? "coder";
		const callId = worker.callId ?? `call-${index + 1}`;
		const provider = worker.provider ?? PROVIDER;
		const model = worker.model ?? MODEL;
		const runDir = path.join(agentDir, "subagents", parentId, runId);
		toolCalls.push({ type: "toolCall", id: callId, name: "subagent", arguments: { role, task: `work ${runId}` } });
		if (worker.includeResult !== false) {
			results.push({
				type: "message",
				id: `parent-result-${index + 1}`,
				message: {
					role: "toolResult",
					toolCallId: callId,
					toolName: "subagent",
					isError: false,
					content: [{ type: "text", text: "started" }],
					details: {
						id: runId,
						attempt: 1,
						mode: "standalone",
						role,
						provider,
						model,
						runDir,
					},
				},
			});
		}
		mkdirSync(path.join(runDir, "session"), { recursive: true });
		if (worker.emptyDir) return;
		if (worker.missingSession) return;
		writeFileSync(path.join(runDir, "brief.json"), JSON.stringify({ roleId: role }));
		const files = worker.sessionFiles ?? [
			{
				name: `${WORKER_SESSION_PREFIX}_${runId}.jsonl`,
				records: worker.records ?? completeWorkerRecords({ runId, provider, model, usage: worker.usage }),
			},
		];
		for (const file of files) {
			writeFileSync(
				path.join(runDir, "session", file.name),
				`${file.records.map((record) => JSON.stringify(record)).join("\n")}\n`,
				"utf8",
			);
		}
	});
	for (const extra of extraRunDirs) {
		const runDir = path.join(agentDir, "subagents", parentId, extra.runId);
		mkdirSync(path.join(runDir, "session"), { recursive: true });
		if (extra.role) writeFileSync(path.join(runDir, "brief.json"), JSON.stringify({ roleId: extra.role }));
	}
	for (const refusal of refusedCalls) {
		toolCalls.push({
			type: "toolCall",
			id: refusal.callId,
			name: "subagent",
			arguments: refusal.arguments,
		});
		results.push({
			type: "message",
			id: `parent-refusal-${refusal.callId}`,
			message: {
				role: "toolResult",
				toolCallId: refusal.callId,
				toolName: "subagent",
				isError: true,
				content: [{ type: "text", text: refusal.error }],
				details: refusal.details ?? {},
			},
		});
	}

	const parentRecords = [
		{ type: "session", version: 3, id: parentId, cwd: process.cwd() },
		{ type: "model_change", id: "mc-parent", provider: parentProvider, modelId: parentModel },
		{
			type: "message",
			id: "parent-assistant",
			message: {
				role: "assistant",
				provider: parentProvider,
				model: parentModel,
				content: toolCalls.length > 0 ? toolCalls : [{ type: "text", text: "no tools" }],
				usage: parentUsage,
			},
		},
		...results,
		...parentRecordsExtra,
		...usageRecords,
	];
	writeFileSync(
		path.join(sessionDir, `${SESSION_PREFIX}_${parentId}.jsonl`),
		`${parentRecords.map((record) => JSON.stringify(record)).join("\n")}\n`,
		"utf8",
	);
	if (runsIndex !== undefined) {
		const runsDir = path.join(agentDir, "subagents", parentId);
		mkdirSync(runsDir, { recursive: true });
		writeFileSync(
			path.join(runsDir, "runs.json"),
			typeof runsIndex === "string" ? runsIndex : `${JSON.stringify(runsIndex, null, 2)}\n`,
			"utf8",
		);
	}
	return {
		root,
		agentDir,
		sessionDir,
		parentId,
		collect() {
			return collectSubagentAccounting({
				parentSessionId: parentId,
				agentDir,
				parentSessionDir: sessionDir,
			});
		},
		account(subagentAccounting, summaryRecords = parentRecords) {
			const summary = summarizeEvents(summaryRecords);
			const accounting = buildCellAccounting({
				protocolModel: `${parentProvider}/${parentModel}`,
				summary,
				subagentAccounting,
				captureComplete: true,
			});
			return { summary, accounting };
		},
	};
}

function usageRecordFor({ id = "usage-1", role = "coder", workerId, totalTokens = 10, provider = PROVIDER, model = MODEL }) {
	return {
		type: "usage",
		id,
		kind: "subagent",
		provider,
		model,
		usage: makeUsage(totalTokens),
		note: `${role} (${workerId})`,
	};
}

test("collector keeps five real launches and two proven mode-matched refusals at five workers", (t) => {
	const world = makeCollectorWorld(t, {
		workers: [1, 2, 3, 4, 5].map((index) => ({
			runId: `worker-${index}`,
			usage: makeUsage(10),
		})),
		refusedCalls: [
			{
				callId: "call-refused-fork",
				arguments: { role: "coder", handoff: "fork", task: "denied fork" },
				error: "fork inheritance requires a structured justification recorded by the user through an interactive UI.",
			},
			{
				callId: "call-refused-lineage",
				arguments: { role: "coder", handoff: "lineage", task: "denied lineage" },
				error: "lineage inheritance requires a structured justification recorded by the user through an interactive UI.",
			},
		],
	});
	const sub = world.collect();
	const { summary, accounting } = world.account(sub);
	assert.equal(summary.orchestration.subagentSpawns, 7);
	assert.equal(summary.orchestration.subagentPreDispatchRejections, 2);
	assert.equal(summary.orchestration.subagentDispatchedSpawns, 5);
	assert.equal(sub.workers.length, 5);
	assert.equal(accounting.expectedWorkers, 5);
	assert.equal(accounting.workers.length, 5);
	assert.equal(accounting.preDispatchRejections, 2);
	assert.equal(accounting.captureComplete, true);
	assert.equal(accounting.tokens.known, true);
	assert.equal(accounting.tokens.workers, 50);
	assert.equal(accounting.tokens.total, 70);
});

test("collector rejects a genuinely incomplete worker among six identified workers without losing observed spend", (t) => {
	const incompleteRecords = [
		{ type: "session", version: 3, id: "worker-6", cwd: process.cwd() },
		{ type: "model_change", id: "mc-worker-6", provider: PROVIDER, modelId: MODEL },
		{
			type: "message",
			id: "worker-6-turn-1",
			message: {
				role: "assistant",
				provider: PROVIDER,
				model: MODEL,
				content: [{ type: "text", text: "first turn" }],
				stopReason: "stop",
				usage: makeUsage(20),
			},
		},
		{
			type: "message",
			id: "worker-6-turn-2",
			message: {
				role: "assistant",
				provider: PROVIDER,
				model: MODEL,
				content: [{ type: "thinking", thinking: "cut off" }],
				stopReason: "aborted",
				errorMessage: "Request was aborted",
				usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { total: 0 } },
			},
		},
	];
	const world = makeCollectorWorld(t, {
		workers: [1, 2, 3, 4, 5, 6].map((index) => ({
			runId: `worker-${index}`,
			usage: makeUsage(10),
			...(index === 6 ? { records: incompleteRecords } : {}),
		})),
	});
	const sub = world.collect();
	const { accounting } = world.account(sub);
	const incompleteWorker = accounting.workers.find((worker) => worker.id === "worker-6");
	assert.equal(accounting.expectedWorkers, 6);
	assert.equal(accounting.workers.length, 6);
	assert.equal(incompleteWorker.incomplete, true);
	assert.equal(incompleteWorker.tokensKnown, false);
	assert.equal(incompleteWorker.tokens.totalTokens, null);
	assert.equal(incompleteWorker.tokens.observedTotalTokens, 20);
	assert.equal(accounting.captureComplete, false);
	assert.equal(accounting.tokens.known, false);
	assert.equal(accounting.tokens.workers, null);
	assert.equal(accounting.tokens.total, null);
	assert.equal(accounting.tokens.observedWorkerTokens, 70);
	assert.ok(accounting.tokens.unknownReasons.includes("worker-session-incomplete"));
	assert.equal(accounting.tokens.unknownReasons.includes("worker-session-missing"), false, "identity is captured; the failure is usage");
	assert.equal(accounting.models.verified, false);
	assert.equal(accounting.models.workerIdentities.filter(Boolean).length, 6);
	assert.equal(totalUsageSignal({ accounting }).known, false);
});

test("collector rejects ambiguous empty directories without exact proof and never invents a total", (t) => {
	const world = makeCollectorWorld(t, {
		workers: [{ runId: "worker-1", emptyDir: true }],
		extraRunDirs: [{ runId: "unbound-empty-dir" }],
	});
	const sub = world.collect();
	const { accounting } = world.account(sub);
	assert.equal(accounting.expectedWorkers, 1);
	assert.equal(accounting.workerCountMismatch, true);
	assert.equal(accounting.captureComplete, false);
	assert.equal(accounting.tokens.known, false);
	assert.equal(accounting.tokens.total, null);
	assert.ok(accounting.tokens.unknownReasons.includes("worker-session-empty"));
	assert.ok(accounting.tokens.unknownReasons.includes("worker-session-missing"));
	assert.equal(accounting.models.verified, false);
});

test("collector fails closed on malformed and duplicate-id durable run indexes", (t) => {
	for (const [label, runsIndex] of [
		["malformed", "{"],
		[
			"duplicate-id",
			[
				{ id: "worker-1", status: "completed", runDir: "worker-1" },
				{ id: "worker-1", status: "completed", runDir: "worker-1" },
			],
		],
	]) {
		const world = makeCollectorWorld(t, {
			workers: [{ runId: "worker-1", usage: makeUsage(10) }],
			runsIndex,
		});
		const sub = world.collect();
		const { accounting } = world.account(sub);
		assert.equal(sub.captureComplete, false, label);
		assert.ok(sub.captureIssues.includes("worker-runs-index-unreadable"), label);
		assert.equal(accounting.tokens.known, false, label);
		assert.equal(accounting.tokens.total, null, label);
		assert.equal(accounting.workers[0].tokensKnown, false, label);
		assert.equal(accounting.models.verified, false, label);
	}
});

test("collector rejects conflicting transcript and usage totals while preserving the observed lower bound", (t) => {
	const world = makeCollectorWorld(t, {
		workers: [{ runId: "worker-1", usage: makeUsage(100, { input: 80, output: 20, cost: 0.01 }) }],
		usageRecords: [
			usageRecordFor({ id: "usage-conflict", workerId: "worker-1", totalTokens: 150 }),
		],
	});
	const sub = world.collect();
	const { accounting } = world.account(sub);
	const worker = accounting.workers[0];
	assert.equal(worker.incomplete, true);
	assert.equal(worker.tokensKnown, false);
	assert.equal(worker.tokens.totalTokens, null);
	assert.equal(worker.tokens.observedTotalTokens, 100);
	assert.equal(accounting.captureComplete, false);
	assert.equal(accounting.tokens.known, false);
	assert.equal(accounting.tokens.workers, null);
	assert.equal(accounting.tokens.total, null);
	assert.equal(accounting.tokens.observedWorkerTokens, 100);
	assert.ok(accounting.tokens.unknownReasons.includes("worker-usage-conflict"));
	assert.equal(accounting.models.verified, false);
	assert.equal(totalUsageSignal({ accounting }).known, false);
});

test("collector rejects duplicate usage terminals and duplicate child transcripts", (t) => {
	const duplicateUsageWorld = makeCollectorWorld(t, {
		workers: [{ runId: "worker-1", usage: makeUsage(100) }],
		usageRecords: [
			usageRecordFor({ id: "usage-dup-1", workerId: "worker-1", totalTokens: 100 }),
			usageRecordFor({ id: "usage-dup-2", workerId: "worker-1", totalTokens: 100 }),
		],
	});
	const duplicateUsageSub = duplicateUsageWorld.collect();
	const duplicateUsage = duplicateUsageWorld.account(duplicateUsageSub);
	assert.equal(duplicateUsageSub.captureComplete, false);
	assert.ok(duplicateUsageSub.captureIssues.includes("worker-usage-duplicate"));
	assert.equal(duplicateUsage.accounting.tokens.known, false);
	assert.equal(duplicateUsage.accounting.tokens.total, null);
	assert.equal(duplicateUsage.accounting.workers[0].tokens.observedTotalTokens, 100);
	assert.equal(duplicateUsage.accounting.models.verified, false);

	const duplicateRecords = completeWorkerRecords({ runId: "worker-1", usage: makeUsage(100) });
	const duplicateTranscriptWorld = makeCollectorWorld(t, {
		workers: [
			{
				runId: "worker-1",
				sessionFiles: [
					{ name: `${WORKER_SESSION_PREFIX}_worker-1.jsonl`, records: duplicateRecords },
					{ name: `${WORKER_SESSION_PREFIX}_worker-1-copy.jsonl`, records: duplicateRecords },
				],
			},
		],
	});
	const duplicateTranscriptSub = duplicateTranscriptWorld.collect();
	const duplicateTranscript = duplicateTranscriptWorld.account(duplicateTranscriptSub);
	assert.equal(duplicateTranscriptSub.captureComplete, false);
	assert.ok(duplicateTranscriptSub.captureIssues.includes("worker-session-duplicate"));
	assert.equal(duplicateTranscript.accounting.tokens.known, false);
	assert.equal(duplicateTranscript.accounting.tokens.total, null);
	assert.equal(duplicateTranscript.accounting.workerCountMismatch, true);
	assert.equal(duplicateTranscript.accounting.models.verified, false);
});

test("collector rejects a wrong worker route and an identity conflict instead of verifying it", (t) => {
	const wrongRouteWorld = makeCollectorWorld(t, {
		workers: [{ runId: "worker-1", provider: "wrong-provider", model: "wrong-model", usage: makeUsage(100) }],
	});
	const wrongRouteSub = wrongRouteWorld.collect();
	const wrongRoute = wrongRouteWorld.account(wrongRouteSub);
	assert.equal(wrongRoute.accounting.models.verified, false);
	assert.ok(wrongRoute.accounting.models.mismatchFlags.includes("protocol-vs-worker-mismatch"));
	assert.ok(wrongRoute.accounting.models.mismatchFlags.includes("worker-vs-parent-mismatch"));

	const conflictWorld = makeCollectorWorld(t, {
		workers: [{ runId: "worker-1", usage: makeUsage(100) }],
		usageRecords: [
			usageRecordFor({
				id: "usage-wrong-model",
				workerId: "worker-1",
				totalTokens: 100,
				provider: "wrong-provider",
				model: "wrong-model",
			}),
		],
	});
	const conflictSub = conflictWorld.collect();
	const conflict = conflictWorld.account(conflictSub);
	assert.equal(conflict.accounting.captureComplete, false);
	assert.ok(conflict.accounting.tokens.unknownReasons.includes("worker-model-conflict"));
	assert.equal(conflict.accounting.tokens.known, false);
	assert.equal(conflict.accounting.tokens.total, null);
	assert.equal(conflict.accounting.models.verified, false);
});

test("producer treats a genuine interruption as incomplete usage and preserves observed tokens", async () => {
	await withHarness({ interruptConfirmMs: "5000" }, async (h, agentDir) => {
		const launch = await h.call("subagent", {
			task: "interrupted worker",
			role: "coder",
			provider: PROVIDER,
			model: MODEL,
		});
		const run = launch.details;
		const child = await h.waitForChild(run.id);
		const records = [
			{ type: "session", version: 3, id: run.id, cwd: run.cwd },
			{ type: "model_change", id: `mc-${run.id}`, provider: PROVIDER, modelId: MODEL },
			{
				type: "message",
				id: `assistant-${run.id}-1`,
				message: {
					role: "assistant",
					provider: PROVIDER,
					model: MODEL,
					content: [{ type: "text", text: "partial" }],
					stopReason: "stop",
					usage: makeUsage(25),
				},
			},
		];
		const sessionFile = childSessionPath(run);
		writeFileSync(sessionFile, `${records.map((record) => JSON.stringify(record)).join("\n")}\n`, "utf8");
		child.on("command", (cmd) => {
			if (cmd.type === "abort") child.emitRecord({ type: "agent_settled", aborted: true });
		});
		await h.call("subagent_interrupt", { id: run.id });
		await waitForRunStatus(h, "interrupted");
		const durable = (await h.readRuns()).find((entry) => entry.id === run.id);
		assert.equal(durable?.status, "interrupted");

		const parentSessionDir = path.join(agentDir, "parent-sessions");
		mkdirSync(parentSessionDir, { recursive: true });
		const parentRecords = parentRecordsWithUsage({ run, usageEntries: [], sessionDir: parentSessionDir });
		const summary = summarizeEvents(parentRecords);
		const sub = collectSubagentAccounting({
			parentSessionId: SESSION_ID,
			agentDir,
			parentSessionDir,
		});
		const accounting = buildCellAccounting({
			protocolModel: `${PROVIDER}/${MODEL}`,
			summary,
			subagentAccounting: sub,
			captureComplete: true,
		});
		const worker = accounting.workers[0];
		assert.equal(worker.incomplete, true);
		assert.equal(worker.tokensKnown, false);
		assert.equal(worker.tokens.totalTokens, null);
		assert.equal(worker.tokens.observedTotalTokens, 25);
		assert.equal(accounting.tokens.known, false);
		assert.equal(accounting.tokens.total, null);
		assert.equal(accounting.tokens.observedWorkerTokens, 25);
		assert.ok(accounting.tokens.unknownReasons.includes("worker-session-incomplete"));
		assert.equal(accounting.models.verified, false);
	});
});

test("producer settles a lost terminal event as failed while preserving durable known usage", async () => {
	await withHarness({}, async (h, agentDir) => {
		const usageEntries = [];
		h.pi.appendUsage = (record) => {
			usageEntries.push({
				type: "usage",
				id: `usage-${usageEntries.length + 1}`,
				kind: record.kind,
				provider: record.provider,
				model: record.model,
				usage: record.usage,
				...(record.note ? { note: record.note } : {}),
			});
		};
		const launch = await h.call("subagent", {
			task: "child exits without settling",
			role: "coder",
			provider: PROVIDER,
			model: MODEL,
		});
		const run = launch.details;
		const child = await h.waitForChild(run.id);
		writeFileSync(
			childSessionPath(run),
			`${completeWorkerRecords({ runId: run.id, usage: USAGE }).map((record) => JSON.stringify(record)).join("\n")}\n`,
			"utf8",
		);
		child.exitWith(1);
		await waitForRunStatus(h, "failed");
		const failed = (await h.readRuns()).find((entry) => entry.id === run.id);
		assert.equal(failed.status, "failed");
		assert.match(failed.error ?? "", /exited before settling/);

		const parentSessionDir = path.join(agentDir, "parent-sessions");
		mkdirSync(parentSessionDir, { recursive: true });
		const parentRecords = parentRecordsWithUsage({ run, usageEntries, sessionDir: parentSessionDir });
		const summary = summarizeEvents(parentRecords);
		const sub = collectSubagentAccounting({
			parentSessionId: SESSION_ID,
			agentDir,
			parentSessionDir,
		});
		const accounting = buildCellAccounting({
			protocolModel: `${PROVIDER}/${MODEL}`,
			summary,
			subagentAccounting: sub,
			captureComplete: true,
		});
		assert.equal(usageEntries.length, 1);
		assert.equal(accounting.captureComplete, true);
		assert.equal(accounting.tokens.known, true);
		assert.equal(accounting.workers[0].tokens.totalTokens, USAGE.totalTokens);
		assert.equal(accounting.tokens.total, 55);
	});
});
