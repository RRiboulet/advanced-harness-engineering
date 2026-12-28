// A settled run's report: the standalone artifact, the bounded copy in the run
// result, and what a child from another build leaves behind.
//
// The pure contract is `report.test.ts`; this file drives the real factory so
// the claim "the parent writes it at settlement" is proven rather than inferred.

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import * as path from "node:path";
import { test } from "node:test";

import { DEFAULT_MAX_BYTES } from "@earendil-works/pi-coding-agent";

import { ORCHESTRATION_EVENTS } from "../../../orchestrator/events.ts";
import {
	REVIEW_FINDINGS_ENTRY_TYPE,
	hasUnaccountedBlockingFindings,
	mergeReviewFindings,
	restoreReviewFindings,
	reviewChangeKey,
	serializeReviewFindings,
} from "../../../orchestrator/review-findings.ts";
import type { RunRecord } from "../../index.ts";
import { CHILD_REPORT_VERSION, REPORT_FENCE, REPORT_FILE_NAME } from "../../report.ts";
import { waitFor } from "../helpers.ts";
import { completeRun, waitForRunStatus, withHarness } from "../support/lifecycle-harness.ts";

function report(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		version: CHILD_REPORT_VERSION,
		status: "ok",
		summary: "the task is done",
		files: ["src/thing.ts"],
		commands: ["node --test"],
		unresolved: [],
		...overrides,
	};
}

function withEnvelope(value: unknown, body = "I did the thing."): string {
	return `${body}\n\n\`\`\`${REPORT_FENCE}\n${JSON.stringify(value)}\n\`\`\`\n`;
}

test("a settling run writes the complete report beside its result, beyond the display cap", async () => {
	await withHarness(undefined, async (h) => {
		const tail = "TAIL-OF-THE-REPORT";
		// Well past the 50KB display cap, so the artifact can only hold the tail if
		// it is the complete text rather than a copy of `run.output`.
		const body = "a line of the child's reasoning\n".repeat(3_000);
		const output = withEnvelope(report({ summary: "the complete story" }), `${body}${tail}`);
		const run = (await h.call("subagent", { task: "write a long report" })).details as unknown as RunRecord;

		await h.completeRun(run, { output });
		const completed = await waitForRunStatus(h, "completed");

		const artifact = await readFile(path.join(run.runDir, REPORT_FILE_NAME), "utf8");
		assert.equal(artifact, output.trim(), "the artifact is the complete final text");
		assert.ok(artifact.includes(tail), "text beyond the display cap is in the artifact");
		assert.ok(Buffer.byteLength(artifact) > DEFAULT_MAX_BYTES, "the fixture must actually exceed the cap");
		assert.equal(completed.report?.artifactPath, path.join(run.runDir, REPORT_FILE_NAME));
		assert.equal(completed.report?.artifactBytes, Buffer.byteLength(artifact));
		assert.equal(completed.report?.status, "ok");
		assert.equal(completed.report?.summary, "the complete story");

		// The run index carries a bounded head and the pointer, never the tail.
		assert.equal(completed.report?.truncated, true);
		assert.ok(Buffer.byteLength(completed.report?.head ?? "") <= DEFAULT_MAX_BYTES);
		assert.ok(!completed.report?.head?.includes(tail));
		const persisted = JSON.stringify(await h.readRuns());
		assert.ok(!persisted.includes(tail), "a very long report must not be loaded whole into runs.json");
	});
});

test("the run result carries a bounded copy and leaves output's meaning unchanged", async () => {
	await withHarness(undefined, async (h) => {
		const output = withEnvelope(report({ files: ["a.ts", "b.ts"], unresolved: ["which release?"] }), "Short answer.");
		const run = (await h.call("subagent", { task: "short report" })).details as unknown as RunRecord;

		await h.completeRun(run, { output });
		const completed = await waitForRunStatus(h, "completed");

		// The pre-existing field keeps its exact meaning and truncation.
		assert.equal(completed.output, output.trim());
		assert.equal(completed.report?.head, output.trim());
		assert.equal(completed.report?.truncated, false);
		assert.equal(completed.report?.degradation, undefined);
		assert.deepEqual(completed.report?.files, ["a.ts", "b.ts"]);
		assert.deepEqual(completed.report?.commands, ["node --test"]);
		assert.deepEqual(completed.report?.unresolved, ["which release?"]);
		assert.equal(completed.report?.version, CHILD_REPORT_VERSION);
	});
});

test("a child that ends with no report block still completes, degraded and visible", async () => {
	await withHarness(undefined, async (h) => {
		const output = "I finished the task but forgot the report block.";
		const run = (await h.call("subagent", { task: "no envelope" })).details as unknown as RunRecord;

		await h.completeRun(run, { output });
		const completed = await waitForRunStatus(h, "completed");

		assert.equal(completed.output, output, "the plain final text is preserved");
		assert.equal(completed.report?.status, undefined);
		assert.match(completed.report?.degradation ?? "", /no subagent-report block/);
		assert.equal(await readFile(path.join(run.runDir, REPORT_FILE_NAME), "utf8"), output);
	});
});

test("a malformed report block still completes, degraded and visible", async () => {
	await withHarness(undefined, async (h) => {
		const output = `The answer.\n\n\`\`\`${REPORT_FENCE}\n{"version": 1, "status": "ok"\n\`\`\``;
		const run = (await h.call("subagent", { task: "broken envelope" })).details as unknown as RunRecord;

		await h.completeRun(run, { output });
		const completed = await waitForRunStatus(h, "completed");

		assert.equal(completed.output, output, "the plain final text is preserved");
		assert.equal(completed.report?.status, undefined);
		assert.match(completed.report?.degradation ?? "", /not valid JSON/);
		assert.equal(await readFile(path.join(run.runDir, REPORT_FILE_NAME), "utf8"), output);
	});
});

test("a report in the final text is read when the child sent no structured field", async () => {
	await withHarness(undefined, async (h) => {
		const output = withEnvelope(report({ summary: "from the text" }), "The answer.");
		const run = (await h.call("subagent", { task: "text-only report" })).details as unknown as RunRecord;

		await h.completeRun(run, { output });
		const completed = await waitForRunStatus(h, "completed");

		assert.equal(completed.report?.status, "ok");
		assert.equal(completed.report?.summary, "from the text");
	});
});

test("a run that fails before its child reports still leaves a readable artifact", async () => {
	await withHarness(undefined, async (h) => {
		const run = (await h.call("subagent", { task: "never reports" })).details as unknown as RunRecord;
		await h.failRun(run, { exitCode: 1 });

		const failed = await waitForRunStatus(h, "failed");
		const artifact = await readFile(path.join(run.runDir, REPORT_FILE_NAME), "utf8");
		assert.equal(artifact, failed.error, "the failure text is the run's complete final report");
		assert.equal(failed.report?.artifactBytes, Buffer.byteLength(artifact));
		assert.match(failed.report?.degradation ?? "", /no subagent-report block/);
	});
});

test("a resumed attempt does not inherit the previous attempt's report", async () => {
	await withHarness({ sessionManager: "liveBranch" }, async (h) => {
		const first = (await h.call("subagent", { task: "first attempt", handoff: "fork" })).details as unknown as RunRecord;
		await completeRun(h, first);
		const settled = (await h.readRuns()).find((run) => run.id === first.id);
		assert.ok(settled?.report?.artifactPath, "the first attempt published an artifact");

		const resumed = (await h.call("subagent_resume", { id: first.id, message: "carry on" })).details as unknown as RunRecord;

		// The ancestor's artifact lives in the ancestor's run dir and describes the
		// ancestor's answer. Carrying it would report it as this attempt's from the
		// moment the attempt is queued, and keep it if the attempt is cancelled.
		assert.equal(resumed.report, undefined);
	});
});

test("structured findings and revision are sanitized and bounded in runs.json, run-settled, and the review session", async () => {
	await withHarness(undefined, async (h) => {
		const appended: Array<{ customType: string; data: unknown }> = [];
		(h.pi as Record<string, unknown>).appendEntry = (customType: string, data: unknown) => {
			appended.push({ customType, data });
		};
		const secret = "SYNTHETIC_REPORT_PATH_SECRET_51ab";
		const huge = "Q".repeat(DEFAULT_MAX_BYTES * 2);
		let dispatchedRunId: string | undefined;
		h.pi.events.emit(ORCHESTRATION_EVENTS.subagentDispatch, {
			task: "Review the change",
			role: "reviewer",
			source: "review-command",
			onDispatched: (res: { ok: boolean; runId?: string }) => {
				if (res.ok) dispatchedRunId = res.runId;
			},
		});
		await waitFor(() => dispatchedRunId !== undefined);
		const run = (await h.readRuns()).find((candidate) => candidate.id === dispatchedRunId);
		assert.ok(run, "review-command dispatch persisted a run");

		const output = withEnvelope(
			report({
				status: "blocked",
				summary: `blocking review password=${secret}`,
				revision: `rev password=${secret} ${huge}`,
				findings: [
					{
						id: "F-1",
						severity: "P1",
						summary: `open password=${secret}`,
						evidence: `src/a.ts token=${secret}`,
						revision: "rev-1",
						disposition: "open",
					},
					{
						id: "P3-1",
						severity: "P3",
						summary: `note ${huge}`,
						evidence: "docs/a.md",
						disposition: "open",
						extra: { note: `api_key="${secret}"` },
					},
				],
			}),
			"Review complete.",
		);
		await h.completeRun(run, { output });
		const completed = await waitForRunStatus(h, "completed");

		const assertSanitizedAndBounded = (label: string, value: { findings?: unknown; revision?: unknown } | undefined): void => {
			assert.ok(value, `${label} carries a report`);
			assert.equal(JSON.stringify(value).includes(secret), false, `${label} leaked the synthetic secret`);
			assert.ok(Array.isArray(value.findings), `${label} keeps the findings array`);
			assert.ok(
				Buffer.byteLength(JSON.stringify(value.findings), "utf8") <= DEFAULT_MAX_BYTES,
				`${label} bounds serialized findings`,
			);
			assert.ok(
				Buffer.byteLength(String(value.revision ?? ""), "utf8") <= DEFAULT_MAX_BYTES,
				`${label} bounds revision`,
			);
		};

		assertSanitizedAndBounded("completed.report", completed.report);
		assert.equal(completed.report?.status, "blocked");
		assert.equal(completed.report?.truncated, true);
		const findings = completed.report?.findings as Array<Record<string, unknown>>;
		assert.equal(findings[0]?.id, "F-1");
		assert.equal(findings[0]?.severity, "P1");
		assert.equal(findings[0]?.disposition, "open");
		assert.equal(findings[1]?.severity, "P3");

		const stored = (await h.readRuns()).find((candidate) => candidate.id === run.id);
		assertSanitizedAndBounded("runs.json", stored?.report);

		await waitFor(() =>
			h.events.some(
				(event) =>
					event.channel === ORCHESTRATION_EVENTS.runSettled &&
					(event.data as { runId?: string }).runId === run.id,
			),
		);
		const settled = h.events.find(
			(event) =>
				event.channel === ORCHESTRATION_EVENTS.runSettled &&
				(event.data as { runId?: string }).runId === run.id,
		);
		assertSanitizedAndBounded("run-settled", (settled?.data as { report?: { findings?: unknown; revision?: unknown } }).report);

		await waitFor(() => appended.length > 0);
		const reviewEntry = appended.find((entry) => entry.customType === "subagent-review-result");
		assert.ok(reviewEntry, "review-command appended its session entry");
		const entryData = reviewEntry.data as { findings?: unknown; revision?: unknown };
		assertSanitizedAndBounded("review session entry", entryData);
		assert.equal(JSON.stringify(reviewEntry.data).includes(secret), false);
	});
});

test("review finding identities survive RPC settlement, report parsing, notification delivery and ledger reload", async () => {
	await withHarness(undefined, async (h) => {
		const appended: Array<{ customType: string; data: unknown }> = [];
		(h.pi as Record<string, unknown>).appendEntry = (customType: string, data: unknown) => {
			appended.push({ customType, data });
		};
		const secretA = "SYNTHETIC_REVIEW_ID_SECRET_A_71c3";
		const secretB = "SYNTHETIC_REVIEW_ID_SECRET_B_9e42";
		const idA = `finding password=${secretA}`;
		const idB = `finding password=${secretB}`;
		const redactedOrdinaryId = "finding password=[redacted]";
		const findings = [
			{
				id: idA,
				severity: "P1",
				summary: "open secret finding A",
				evidence: "src/a.ts:1",
				revision: "rev-1",
				disposition: "open",
			},
			{
				id: idB,
				severity: "P1",
				summary: "fixed secret finding B",
				evidence: "src/b.ts:2",
				revision: "rev-1",
				disposition: "fixed",
				supportingEvidence: "unit test passed at rev-2",
			},
			{
				id: redactedOrdinaryId,
				severity: "P1",
				summary: "ordinary redacted-shaped finding",
				evidence: "src/c.ts:3",
				revision: "rev-1",
				disposition: "open",
			},
		];
		const output = withEnvelope(
			report({ status: "blocked", summary: "three findings", revision: "rev-2", findings }),
			"Review complete.",
		);
		let dispatchedRunId: string | undefined;
		h.pi.events.emit(ORCHESTRATION_EVENTS.subagentDispatch, {
			task: "Review the change",
			role: "reviewer",
			source: "review-command",
			onDispatched: (res: { ok: boolean; runId?: string }) => {
				if (res.ok) dispatchedRunId = res.runId;
			},
		});
		await waitFor(() => dispatchedRunId !== undefined);
		const run = (await h.readRuns()).find((candidate) => candidate.id === dispatchedRunId);
		assert.ok(run, "review-command dispatch persisted a run");

		await h.completeRun(run, { output });
		const completed = await waitForRunStatus(h, "completed");
		const assertDistinctSecretFree = (label: string, value: unknown): void => {
			const serialized = JSON.stringify(value);
			assert.equal(serialized.includes(secretA), false, `${label} leaked secret A`);
			assert.equal(serialized.includes(secretB), false, `${label} leaked secret B`);
			const entries = value as unknown[];
			assert.equal(Array.isArray(entries), true, `${label} must keep the findings array`);
			const ids = entries.map((entry) => (entry as Record<string, unknown>).id as string);
			assert.equal(entries.length, 3, `${label} must preserve all three findings`);
			assert.equal(new Set(ids).size, 3, `${label} must preserve three distinct finding identities`);
			assert.ok(ids.every((id) => typeof id === "string" && id.length <= 256), `${label} must keep bounded string ids`);
		};
		assertDistinctSecretFree("completed.report.findings", completed.report?.findings);

		await waitFor(() =>
			h.events.some(
				(event) =>
					event.channel === ORCHESTRATION_EVENTS.runSettled &&
					(event.data as { runId?: string }).runId === run.id,
			),
		);
		const settled = h.events.find(
			(event) =>
				event.channel === ORCHESTRATION_EVENTS.runSettled &&
				(event.data as { runId?: string }).runId === run.id,
		);
		const settledReport = (settled?.data as { report?: { findings?: unknown[]; revision?: string } }).report;
		assertDistinctSecretFree("run-settled report.findings", settledReport?.findings);

		await waitFor(() => appended.length > 0);
		const reviewEntry = appended.find((entry) => entry.customType === "subagent-review-result");
		assert.ok(reviewEntry, "review-command appended its session entry");
		const entryData = reviewEntry.data as {
			id?: string;
			findings?: unknown[];
			revision?: string;
			changeKey?: string;
		};
		assertDistinctSecretFree("review session entry findings", entryData.findings);

		const changeKey = reviewChangeKey(run.cwd);
		assert.equal(entryData.changeKey, changeKey);
		let ledger = mergeReviewFindings(
			[],
			{
				status: "blocked",
				summary: "three findings",
				findings: settledReport?.findings,
				revision: settledReport?.revision,
			},
			{ changeKey, revision: "rev-2", now: 1, runId: run.id },
		);
		assert.equal(ledger.length, 3);
		assert.equal(new Set(ledger.map((item) => item.id)).size, 3);
		assert.equal(ledger.some((item) => item.id === redactedOrdinaryId), true);
		assert.equal(ledger.filter((item) => item.disposition === "open").length, 2);
		assert.deepEqual(
			ledger.filter((item) => item.disposition === "open").map((item) => item.summary).sort(),
			["open secret finding A", "ordinary redacted-shaped finding"],
		);
		assert.equal(ledger.filter((item) => item.disposition === "fixed").length, 1);
		assert.equal(hasUnaccountedBlockingFindings(ledger, changeKey), true);

		const persistedEntry = {
			type: "custom",
			customType: REVIEW_FINDINGS_ENTRY_TYPE,
			data: serializeReviewFindings(changeKey, ledger),
		};
		assert.equal(JSON.stringify(persistedEntry).includes(secretA), false);
		assert.equal(JSON.stringify(persistedEntry).includes(secretB), false);
		const restored = restoreReviewFindings([persistedEntry], changeKey);
		assert.equal(restored.length, 3);
		assert.deepEqual(restored.map((item) => item.id).sort(), ledger.map((item) => item.id).sort());
		assert.equal(restored.filter((item) => item.disposition === "open").length, 2);
		assert.deepEqual(
			restored.filter((item) => item.disposition === "open").map((item) => item.summary).sort(),
			["open secret finding A", "ordinary redacted-shaped finding"],
		);
		assert.equal(hasUnaccountedBlockingFindings(restored, changeKey), true);

		const restoredFromEntry = restoreReviewFindings(
			[{ type: "custom", customType: "subagent-review-result", data: entryData }],
			changeKey,
		);
		assert.equal(restoredFromEntry.length, 3);
		assert.equal(new Set(restoredFromEntry.map((item) => item.id)).size, 3);
		assert.equal(restoredFromEntry.filter((item) => item.disposition === "open").length, 2);
		assert.equal(hasUnaccountedBlockingFindings(restoredFromEntry, changeKey), true);
	});
});

test("worker-only credential finding ids stay distinct and secret-free across settlement and ledger reload", async () => {
	await withHarness(undefined, async (h) => {
		const appended: Array<{ customType: string; data: unknown }> = [];
		(h.pi as Record<string, unknown>).appendEntry = (customType: string, data: unknown) => {
			appended.push({ customType, data });
		};
		const secretA = "SYNTHETIC_WORKER_ID_SECRET_A_84d1";
		const secretB = "SYNTHETIC_WORKER_ID_SECRET_B_2c9f";
		const secretC = "SYNTHETIC_WORKER_ID_SECRET_C_6a30";
		const queryAccessId = `finding ?access=${secretA}`;
		const sessionAssignmentId = `finding session=${secretB}`;
		const queryCodeId = `finding ?code=${secretC}`;
		const redactedOrdinaryId = "finding ?access=[redacted]";
		const findings = [
			{
				id: queryAccessId,
				severity: "P1",
				summary: "open query access finding",
				evidence: "src/a.ts:1",
				revision: "rev-1",
				disposition: "open",
			},
			{
				id: sessionAssignmentId,
				severity: "P1",
				summary: "fixed session assignment finding",
				evidence: "src/b.ts:2",
				revision: "rev-1",
				disposition: "fixed",
				supportingEvidence: "unit test passed at rev-2",
			},
			{
				id: queryCodeId,
				severity: "P1",
				summary: "open query code finding",
				evidence: "src/c.ts:3",
				revision: "rev-1",
				disposition: "open",
			},
			{
				id: redactedOrdinaryId,
				severity: "P1",
				summary: "ordinary worker-redacted-shaped finding",
				evidence: "src/d.ts:4",
				revision: "rev-1",
				disposition: "open",
			},
		];
		const output = withEnvelope(
			report({ status: "blocked", summary: "four findings", revision: "rev-2", findings }),
			"Review complete.",
		);
		let dispatchedRunId: string | undefined;
		h.pi.events.emit(ORCHESTRATION_EVENTS.subagentDispatch, {
			task: "Review the change",
			role: "reviewer",
			source: "review-command",
			onDispatched: (res: { ok: boolean; runId?: string }) => {
				if (res.ok) dispatchedRunId = res.runId;
			},
		});
		await waitFor(() => dispatchedRunId !== undefined);
		const run = (await h.readRuns()).find((candidate) => candidate.id === dispatchedRunId);
		assert.ok(run, "review-command dispatch persisted a run");

		await h.completeRun(run, { output });
		const completed = await waitForRunStatus(h, "completed");
		const assertDistinctSecretFree = (label: string, value: unknown): void => {
			const serialized = JSON.stringify(value);
			for (const secret of [secretA, secretB, secretC]) {
				assert.equal(serialized.includes(secret), false, `${label} leaked a worker-only secret`);
			}
			assert.equal(Array.isArray(value), true, `${label} must keep the findings array`);
			const entries = value as Array<Record<string, unknown>>;
			const ids = entries.map((entry) => entry.id as string);
			assert.equal(entries.length, 4, `${label} must preserve all four findings`);
			assert.equal(new Set(ids).size, 4, `${label} must preserve four distinct finding identities`);
			assert.ok(ids.every((id) => typeof id === "string" && id.length <= 256), `${label} must keep bounded string ids`);
			assert.ok(ids.includes(redactedOrdinaryId), `${label} must retain the ordinary redacted-shaped id`);
		};
		assertDistinctSecretFree("completed.report.findings", completed.report?.findings);

		await waitFor(() =>
			h.events.some(
				(event) =>
					event.channel === ORCHESTRATION_EVENTS.runSettled &&
					(event.data as { runId?: string }).runId === run.id,
			),
		);
		const settled = h.events.find(
			(event) =>
				event.channel === ORCHESTRATION_EVENTS.runSettled &&
				(event.data as { runId?: string }).runId === run.id,
		);
		const settledReport = (settled?.data as { report?: { findings?: unknown[]; revision?: string } }).report;
		assertDistinctSecretFree("run-settled report.findings", settledReport?.findings);

		await waitFor(() => appended.length > 0);
		const reviewEntry = appended.find((entry) => entry.customType === "subagent-review-result");
		assert.ok(reviewEntry, "review-command appended its session entry");
		const entryData = reviewEntry.data as { findings?: unknown[]; changeKey?: string };
		assertDistinctSecretFree("review session entry findings", entryData.findings);

		const changeKey = reviewChangeKey(run.cwd);
		let ledger = mergeReviewFindings(
			[],
			{
				status: "blocked",
				summary: "four findings",
				findings: settledReport?.findings,
				revision: settledReport?.revision,
			},
			{ changeKey, revision: "rev-2", now: 1, runId: run.id },
		);
		assert.equal(ledger.length, 4);
		assert.equal(new Set(ledger.map((item) => item.id)).size, 4);
		assert.equal(ledger.some((item) => item.id === redactedOrdinaryId), true);
		assert.equal(ledger.filter((item) => item.disposition === "open").length, 3);
		assert.equal(ledger.filter((item) => item.disposition === "fixed").length, 1);
		assert.equal(hasUnaccountedBlockingFindings(ledger, changeKey), true);

		const persistedEntry = {
			type: "custom",
			customType: REVIEW_FINDINGS_ENTRY_TYPE,
			data: serializeReviewFindings(changeKey, ledger),
		};
		for (const secret of [secretA, secretB, secretC]) {
			assert.equal(JSON.stringify(persistedEntry).includes(secret), false);
		}
		const restored = restoreReviewFindings([persistedEntry], changeKey);
		assert.equal(restored.length, 4);
		assert.deepEqual(restored.map((item) => item.id).sort(), ledger.map((item) => item.id).sort());
		assert.equal(restored.filter((item) => item.disposition === "open").length, 3);
		assert.equal(hasUnaccountedBlockingFindings(restored, changeKey), true);

		const restoredFromEntry = restoreReviewFindings(
			[{ type: "custom", customType: "subagent-review-result", data: entryData }],
			changeKey,
		);
		assert.equal(restoredFromEntry.length, 4);
		assert.equal(new Set(restoredFromEntry.map((item) => item.id)).size, 4);
		assert.equal(restoredFromEntry.filter((item) => item.disposition === "open").length, 3);
		assert.equal(hasUnaccountedBlockingFindings(restoredFromEntry, changeKey), true);
	});
});

test("the report instruction reaches the child's task file, on a launch and on a resume", async () => {
	// The prompt is the only thing that asks the child for an envelope, so losing it
	// degrades every report silently. The unit test covers the text; this covers
	// that a launch actually writes it, including the resume path.
	await withHarness({ sessionManager: "liveBranch" }, async (h) => {
		const first = (await h.call("subagent", { task: "first attempt", handoff: "fork" })).details as unknown as RunRecord;
		assert.match(await readFile(path.join(first.runDir, "task.md"), "utf8"), new RegExp(REPORT_FENCE, "u"));

		await completeRun(h, first);
		const resumed = (await h.call("subagent_resume", { id: first.id, message: "carry on" })).details as unknown as RunRecord;
		assert.match(await readFile(path.join(resumed.runDir, "task.md"), "utf8"), new RegExp(REPORT_FENCE, "u"));
	});
});
