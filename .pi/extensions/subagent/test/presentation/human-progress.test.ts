// Wave 2 R8: opt-in human progress with redacted, bounded, expandable details.
//
// Risk covered: native Pi progress surfaces must stay brief by default, never
// leak credentials in tasks/errors/details, never report missing metrics as 0,
// and keep technical detail one step away without breaking existing controls.

import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";

import { renderLifecycleResultLines } from "../../cards.ts";
import type { RunRecord } from "../../domain/run.ts";
import { createInspectorComponent } from "../../inspector.ts";
import { compactRowText } from "../../listview.ts";
import { createNotificationOwner } from "../../notifications.ts";
import {
	humanProgressForRun,
	humanProgressForSnapshot,
	isAdaptiveHumanProgressEnabled,
	MAX_HUMAN_PROGRESS_DETAIL_CHARS,
	MAX_HUMAN_PROGRESS_DETAIL_LINES,
	MAX_HUMAN_PROGRESS_HEADLINE_CHARS,
	redactDisplayText,
} from "../../presentation/human-progress.ts";
import { createNotificationView } from "../../presentation/notification-view.ts";
import { boundDisplayLines, boundDisplayText } from "../../presentation/redaction.ts";
import { runSummary, listRow } from "../../presentation/run-view.ts";
import { createStatusState, observeStatus, classifyStatus, statusDetail } from "../../status.ts";
import { renderStatusRows, type StatusRow } from "../../widget.ts";
import {
	MAX_STRICT_MILESTONE_DATA_KEYS,
	MAX_STRICT_MILESTONE_SUMMARY_CHARS,
	MAX_STRICT_MILESTONE_VALUE_CHARS,
	MAX_STRICT_MILESTONES,
	createStrictProgressController,
	readStrictProgressState,
	validateStrictBudget,
} from "../../../orchestrator/strict-progress.ts";
import { withEnv, withTempAgentDir } from "../helpers.ts";

const NOW = 1_700_000_100_000;
const SECRET_TOKEN = "sk-live-secret-1234567890abcdef";
const SECRET_GH = "ghp_1234567890abcdefghijklmnopqrstuvwxyz";
const SECRET_URL = "https://alice:supersecret@example.com/repo.git";

function makeRun(overrides: Partial<RunRecord> = {}): RunRecord {
	return {
		id: "11111111-2222-4333-8444-555555555555",
		task: "Investigate the failing query",
		cwd: "/workspace",
		provider: "example",
		model: "fast-model",
		thinking: "medium",
		tmuxSession: "pi-agent-11111111-2222-4333-8444-555555555555",
		tmuxTarget: "pi-agent-11111111-2222-4333-8444-555555555555:0.0",
		attachCommand: "pi --attach-subagent '11111111-2222-4333-8444-555555555555'",
		runDir: "/tmp/run",
		resultPath: "/tmp/run/result.json",
		trusted: false,
		status: "running",
		role: "coder",
		createdAt: NOW - 60_000,
		startedAt: NOW - 50_000,
		executionMode: "warn",
		activity: { phase: "active", scope: "tool", toolName: "bash", sequence: 3, updatedAt: NOW - 1_000 },
		...overrides,
	};
}

const fakeTheme = {
	fg: (_color: string, text: string) => text,
	bg: (_color: string, text: string) => text,
	bold: (text: string) => text,
	italic: (text: string) => text,
	dim: (text: string) => text,
	style: (text: string) => text,
	colors: {},
	appearance: "dark",
};

const fakeKeybindings = {
	matches: (data: string, action: string) => {
		if (action === "tui.select.cancel") return data === "\x1b";
		if (action === "tui.select.confirm") return data === "\r" || data === "\n";
		return false;
	},
};

test("adaptive human progress is opt-in via PI_HARNESS_ADAPTIVE=1", () => {
	assert.equal(isAdaptiveHumanProgressEnabled({}), false);
	assert.equal(isAdaptiveHumanProgressEnabled({ PI_HARNESS_ADAPTIVE: "0" }), false);
	assert.equal(isAdaptiveHumanProgressEnabled({ PI_HARNESS_ADAPTIVE: "true" }), false);
	assert.equal(isAdaptiveHumanProgressEnabled({ PI_HARNESS_ADAPTIVE: "1" }), true);
});

test("human progress speaks in user language and keeps short tasks brief", () => {
	const progress = humanProgressForRun(makeRun({ task: "fix typo" }), { now: NOW });
	assert.equal(progress.kind, "active");
	assert.match(progress.headline, /working/i);
	assert.match(progress.headline, /fix typo/);
	assert.match(progress.headline, /bash/);
	assert.match(progress.headline, /50s/);
	assert.equal(progress.short, true, "a short single-line task stays brief");
	assert.equal(progress.details.length <= MAX_HUMAN_PROGRESS_DETAIL_LINES, true);
	assert.ok(progress.details.some((line) => line.startsWith("role: coder")));
	assert.ok(progress.details.some((line) => line.startsWith("policy: warn")));
	assert.ok(progress.details.some((line) => line.startsWith("worker: example/fast-model (medium)")));
	assert.ok(progress.details.some((line) => line.startsWith("attach:")));

	const labels = {
		queued: /wait/i,
		waiting: /wait/i,
		question: /answer|question/i,
		stalled: /stall/i,
		failed: /fail/i,
		completed: /complete/i,
		cancelled: /cancel/i,
		interrupted: /pause|interrupt/i,
	} as const;
	for (const [kind, pattern] of Object.entries(labels)) {
		const run = makeRun({
			status: kind === "queued" || kind === "interrupted" ? kind : kind === "completed" ? "completed" : kind === "failed" ? "failed" : kind === "cancelled" ? "cancelled" : "running",
			...(kind === "completed" || kind === "failed" || kind === "cancelled" ? { finishedAt: NOW } : {}),
			activity: kind === "waiting" ? { phase: "waiting", sequence: 4, updatedAt: NOW - 1_000 } : undefined,
		});
		const rendered = humanProgressForRun(run, { now: NOW, kind: kind as never });
		assert.match(rendered.headline, pattern, `${kind} should read in user language: ${rendered.headline}`);
	}

	const snapshot = classifyStatus(
		observeStatus(
			createStatusState({ runStatus: "running", startTimeMs: NOW - 10_000 }),
			{ snapshot: "present", sequence: 1, updatedAt: NOW - 1_000, phase: "active", activeScope: "tool", toolName: "bash" },
			NOW,
		),
		NOW,
	);
	const snapProgress = humanProgressForSnapshot(snapshot, makeRun());
	assert.match(snapProgress.headline, /working/i);
	assert.match(snapProgress.headline, /bash/);
});

test("missing metrics display unknown, never zero", () => {
	const progress = humanProgressForRun(
		makeRun({ status: "running", usage: undefined, finishedAt: NOW }),
		{ now: NOW },
	);
	const details = progress.details.join("\n");
	assert.match(details, /turns unknown/);
	assert.match(details, /tokens unknown/);
	assert.match(details, /cost unknown/);
	assert.doesNotMatch(details, /turns 0\b/);
	assert.doesNotMatch(details, /tokens 0\b/);
	assert.doesNotMatch(details, /cost \$0/);

	const withUnknownUsage = humanProgressForRun(
		makeRun({
			status: "completed",
			finishedAt: NOW,
			usage: {
				input: null,
				output: null,
				cacheRead: null,
				cacheWrite: null,
				totalTokens: null,
				cost: null,
				turns: 2,
				incomplete: true,
			},
		}),
		{ now: NOW },
	);
	assert.match(withUnknownUsage.details.join("\n"), /tokens unknown/);
	assert.match(withUnknownUsage.details.join("\n"), /cost unknown/);

	// A real zero is retained, because it is known data rather than missing data.
	const withZero = humanProgressForRun(
		makeRun({
			status: "completed",
			finishedAt: NOW,
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: 0,
				turns: 0,
			},
		}),
		{ now: NOW },
	);
	assert.match(withZero.details.join("\n"), /turns 0/);
	assert.match(withZero.details.join("\n"), /tokens 0/);
	assert.match(withZero.details.join("\n"), /cost \$0\.000000/);
});

test("progress and details redact credentials and stay bounded", () => {
	const progress = humanProgressForRun(
		makeRun({
			task: `Fix auth with ${SECRET_TOKEN} and ${SECRET_URL}`,
			error: `Request failed: Authorization: Bearer ${SECRET_GH} ${SECRET_URL}`,
			attachCommand: `pi --attach-subagent token=${SECRET_TOKEN}`,
			model: `model-${SECRET_TOKEN}`,
			output: `raw output ${SECRET_GH} `.repeat(50),
		}),
		{ now: NOW },
	);
	const rendered = [progress.headline, ...progress.details].join("\n");
	assert.equal(rendered.includes(SECRET_TOKEN), false, rendered);
	assert.equal(rendered.includes(SECRET_GH), false, rendered);
	assert.equal(rendered.includes("supersecret"), false, rendered);
	assert.match(rendered, /\[redacted\]|redacted/i);
	assert.equal(progress.details.length <= MAX_HUMAN_PROGRESS_DETAIL_LINES, true);
	for (const line of progress.details) {
		assert.ok(line.length <= MAX_HUMAN_PROGRESS_DETAIL_CHARS, `detail line must be bounded: ${line.length}`);
	}
	assert.equal(redactDisplayText(`Bearer ${SECRET_GH}`).includes(SECRET_GH), false);
});

test("native widget and run summary opt into human labels and redaction", async () => {
	const row: StatusRow = {
		runId: "1a2b3c4d-0000-4000-8000-000000000000",
		id: "1a2b3c4d",
		task: `Fix auth with ${SECRET_TOKEN}`,
		kind: "active",
		elapsedText: "2m",
		detail: `running bash with ${SECRET_URL}`,
	};
	const run = makeRun({
		task: `Fix auth with ${SECRET_TOKEN}`,
		error: `failed with Bearer ${SECRET_GH}`,
		status: "failed",
		finishedAt: NOW,
	});

	await withEnv({ PI_HARNESS_ADAPTIVE: undefined }, async () => {
		const lines = renderStatusRows([row]).join("\n");
		assert.equal(lines.includes(SECRET_TOKEN), true, "legacy rendering is unchanged when opt-in is off");
		assert.match(statusDetail(classifyStatus(createStatusState({ runStatus: "running", startTimeMs: NOW - 5_000 }), NOW)), /starting/);
	});

	await withEnv({ PI_HARNESS_ADAPTIVE: "1" }, async () => {
		const lines = renderStatusRows([row]).join("\n");
		assert.equal(lines.includes(SECRET_TOKEN), false);
		assert.equal(lines.includes("supersecret"), false);
		assert.match(lines, /working/i);

		const emptyDetail = renderStatusRows([{ ...row, detail: "" }]).join("\n");
		assert.match(emptyDetail, /working/i, "empty detail uses the human status label");

		const summary = runSummary(run);
		assert.match(summary, /progress: Failed/i);
		assert.equal(summary.includes(SECRET_TOKEN), false);
		assert.equal(summary.includes(SECRET_GH), false);
		assert.match(summary, /\[redacted\]|redacted/i);
		assert.match(summary, /usage: unknown/i, "missing usage is reported as unknown, not omitted or zero");

		const list = listRow(run);
		assert.equal(list.note?.includes(SECRET_GH), false);

		const cardLines = renderLifecycleResultLines({ content: [], details: { runs: [run], timedOut: false } }, { now: NOW }, undefined).join("\n");
		assert.match(cardLines, /failed/i);
		assert.equal(cardLines.includes(SECRET_TOKEN), false);
		assert.equal(cardLines.includes(SECRET_GH), false);
	});
});

test("W6-R1 short single-step work stays one plain headline while details respect hard bounds", () => {
	const shortRun = humanProgressForRun(
		makeRun({ task: "fix typo", role: undefined, planId: undefined, resumeOf: undefined, mode: undefined }),
		{ now: NOW, maxDetailLines: 99, maxDetailChars: 999 },
	);
	assert.equal(shortRun.short, true, "a short single-step task is headline-only until expanded");
	assert.equal(shortRun.delegated, false);
	assert.ok(shortRun.headline.length <= MAX_HUMAN_PROGRESS_HEADLINE_CHARS);
	assert.match(shortRun.headline, /working|Working/);
	assert.equal(shortRun.details.length <= MAX_HUMAN_PROGRESS_DETAIL_LINES, true);
	for (const line of shortRun.details) {
		assert.ok(line.length <= MAX_HUMAN_PROGRESS_DETAIL_CHARS, `detail must stay bounded: ${line.length}`);
	}
	const joined = shortRun.details.join("\n");
	assert.match(joined, /role: default/);
	assert.match(joined, /policy: warn/);
	assert.match(joined, /worker: example\/fast-model/);
	assert.match(joined, /usage: turns unknown · tokens unknown · cost unknown/);
	assert.match(joined, /attach: pi --attach-subagent/);

	const longTask = `Implement a delegated multi-file refactor with a very long task description ${SECRET_TOKEN}`;
	const delegated = humanProgressForRun(
		makeRun({
			task: longTask,
			planId: "plan-9",
			resumeOf: "run-parent-1",
			attempt: 2,
			mode: "fork",
			report: {
				artifactPath: "/tmp/run/report.md",
				artifactBytes: 100,
				head: "raw owner head",
				truncated: false,
				status: "ok",
				summary: `Summary with ${SECRET_GH}`,
				revision: "rev-abc123",
			},
		}),
		{ now: NOW },
	);
	assert.equal(delegated.short, false, "delegated/non-trivial work is not headline-only");
	assert.equal(delegated.delegated, true);
	assert.ok(delegated.headline.length <= MAX_HUMAN_PROGRESS_HEADLINE_CHARS);
	assert.equal(delegated.details.length <= MAX_HUMAN_PROGRESS_DETAIL_LINES, true);
	for (const line of delegated.details) {
		assert.ok(line.length <= MAX_HUMAN_PROGRESS_DETAIL_CHARS);
	}
	const detailsText = delegated.details.join("\n");
	assert.match(detailsText, /resumed from run-parent-1 \(attempt 2\)/);
	assert.match(detailsText, /mode fork/);
	assert.match(detailsText, /owner subagent\.run/);
	assert.match(detailsText, /source RunReport/);
	assert.match(detailsText, /freshness unknown/);
	assert.match(detailsText, /revision rev-abc123/);
	assert.equal(detailsText.includes(SECRET_TOKEN), false);
	assert.equal(detailsText.includes(SECRET_GH), false);
	assert.equal(JSON.stringify(delegated.provenance).includes(SECRET_TOKEN), false);

	const snapshot = classifyStatus(
		observeStatus(
			createStatusState({ runStatus: "running", startTimeMs: NOW - 10_000 }),
			{ snapshot: "present", sequence: 1, updatedAt: NOW - 1_000, phase: "active", activeScope: "tool", toolName: "bash" },
			NOW,
		),
		NOW,
	);
	const snapProgress = humanProgressForSnapshot(snapshot);
	assert.equal(snapProgress.provenance.owner, "subagent.status");
	assert.equal(snapProgress.provenance.source, "StatusSnapshot");
	assert.match(snapProgress.details.join("\n"), /owner subagent\.status · source StatusSnapshot/);
});

test("W6-PROGRESS-FRESHNESS: run and snapshot progress never fabricate fresh provenance", () => {
	const unknownRevision = humanProgressForRun(
		makeRun({ task: "fix typo", report: undefined }),
		{ now: NOW },
	);
	assert.equal(unknownRevision.provenance.revision, "unknown");
	assert.equal(unknownRevision.provenance.freshness, "unknown", "unknown revision must not be labeled fresh");
	assert.match(unknownRevision.details.join("\n"), /freshness unknown/);
	assert.doesNotMatch(unknownRevision.details.join("\n"), /freshness fresh/);

	// Positive: owner/source/revision are preserved when the owner supplies a revision,
	// but the RunRecord carries no freshness proof, so it remains unknown.
	const knownRevision = humanProgressForRun(
		makeRun({
			task: "delegated task",
			planId: "plan-1",
			report: {
				artifactPath: "/tmp/run/report.md",
				artifactBytes: 10,
				head: "head",
				truncated: false,
				status: "ok",
				revision: "rev-freshness-1",
			},
		}),
		{ now: NOW },
	);
	assert.equal(knownRevision.provenance.owner, "subagent.run");
	assert.equal(knownRevision.provenance.source, "RunReport");
	assert.equal(knownRevision.provenance.revision, "rev-freshness-1");
	assert.equal(knownRevision.provenance.freshness, "unknown");
	assert.match(knownRevision.details.join("\n"), /freshness unknown/);

	const snapshot = classifyStatus(
		observeStatus(
			createStatusState({ runStatus: "running", startTimeMs: NOW - 10_000 }),
			{ snapshot: "present", sequence: 1, updatedAt: NOW - 1_000, phase: "active", activeScope: "tool", toolName: "bash" },
			NOW,
		),
		NOW,
	);
	const snapshotProgress = humanProgressForSnapshot(snapshot);
	assert.equal(snapshotProgress.provenance.owner, "subagent.status");
	assert.equal(snapshotProgress.provenance.source, "StatusSnapshot");
	assert.equal(snapshotProgress.provenance.revision, "unknown");
	assert.equal(snapshotProgress.provenance.freshness, "unknown", "supplied snapshot was not re-observed");
	assert.match(snapshotProgress.details.join("\n"), /freshness unknown/);
	assert.doesNotMatch(snapshotProgress.details.join("\n"), /freshness fresh/);
});

test("W6-R1 provenance, raw logs, and secrets stay bounded in native widget, list, cards, and inspector", async () => {
	const run = makeRun({
		task: `Fix auth with ${SECRET_TOKEN}`,
		error: `boom ${SECRET_GH} ${SECRET_URL}\n${"stack secret ".repeat(80)}`,
		status: "failed",
		finishedAt: NOW,
		report: {
			artifactPath: "/tmp/run/report.md",
			artifactBytes: 100,
			head: `RAW-HEAD ${SECRET_TOKEN}`,
			truncated: false,
			status: "ok",
			summary: `deterministic fix ${SECRET_URL}`,
			revision: "rev-42",
			source: "child-report",
		},
		pane: `RAW-PANE ${SECRET_TOKEN}\n`.repeat(40),
		output: `RAW-OUTPUT ${SECRET_GH}\n`.repeat(40),
	});

	await withEnv({ PI_HARNESS_ADAPTIVE: undefined }, async () => {
		assert.equal(isAdaptiveHumanProgressEnabled(), false);
		assert.equal(compactRowText({ id: "run-a", status: "running", createdAt: 1, detailWorthy: false }), "run-a  running");
		const legacy = renderLifecycleResultLines({ details: { ...run, status: "completed" } }, { expanded: true }, undefined).join("\n");
		assert.ok(legacy.includes("RAW-OUTPUT") || legacy.includes("RAW-PANE"), "legacy expanded cards remain unchanged");
	});

	await withEnv({ PI_HARNESS_ADAPTIVE: "1" }, async () => {
		assert.equal(isAdaptiveHumanProgressEnabled(), true);
		assert.equal(compactRowText({ id: "run-a", status: "running", createdAt: 1, detailWorthy: false }), "run-a  working");

		const row: StatusRow = {
			runId: run.id,
			id: "11111111",
			role: "coder",
			task: run.task,
			kind: "failed",
			elapsedText: "2m",
			detail: `failed with ${SECRET_GH}`,
		};
		for (const width of [32, 80]) {
			const lines = renderStatusRows([row], { width });
			for (const line of lines) {
				assert.ok(visibleWidth(line) <= width, `widget line must fit ${width}: ${visibleWidth(line)} ${line}`);
				assert.equal(line.includes(SECRET_GH), false);
				assert.equal(line.includes(SECRET_TOKEN), false);
			}
			assert.match(lines.join("\n"), /working|failed|Failed/i);
		}

		const collapsedCard = renderLifecycleResultLines({ details: run }, { expanded: false, now: NOW }, undefined).join("\n");
		const collapsedLines = collapsedCard.split("\n");
		assert.ok(collapsedLines.length <= 4, "collapsed failure keeps its bounded error lines");
		for (const line of collapsedLines) {
			assert.ok(line.length <= MAX_HUMAN_PROGRESS_DETAIL_CHARS + 4, `collapsed card line bounded: ${line.length}`);
		}
		assert.equal(collapsedCard.includes(SECRET_TOKEN), false);
		assert.equal(collapsedCard.includes(SECRET_GH), false);
		assert.equal(collapsedCard.includes("RAW-PANE"), false);
		assert.equal(collapsedCard.includes("RAW-OUTPUT"), false);
		assert.equal(collapsedCard.includes("RAW-HEAD"), false);

		const expandedCard = renderLifecycleResultLines({ details: run }, { expanded: true, now: NOW }, undefined).join("\n");
		assert.match(expandedCard, /role: coder/);
		assert.match(expandedCard, /worker: example\/fast-model/);
		assert.match(expandedCard, /policy: warn/);
		assert.match(expandedCard, /owner subagent\.run/);
		assert.match(expandedCard, /source RunReport/);
		assert.match(expandedCard, /revision rev-42/);
		assert.match(expandedCard, /attach:/);
		assert.equal(expandedCard.includes(SECRET_TOKEN), false);
		assert.equal(expandedCard.includes(SECRET_GH), false);
		assert.equal(expandedCard.includes("RAW-PANE"), false);
		assert.equal(expandedCard.includes("RAW-OUTPUT"), false);
		assert.equal(expandedCard.includes("RAW-HEAD"), false);
	});
});

test("W6-R1 completion notifications use plain labels and bounded redacted context only when opted in", async () => {
	const createOwner = (
		run: RunRecord,
		messages: Array<Record<string, unknown>>,
		appended: Array<{ customType: string; data: unknown }>,
	) =>
		createNotificationOwner({
			pi: {} as never,
			notifyOnCompletion: true,
			getRuns: () => ({
				get: (id: string) => (id === run.id ? run : undefined),
				values: () => [run][Symbol.iterator](),
			}),
			persist: async () => undefined,
			refreshStatusWidget: () => undefined,
			isShuttingDown: () => false,
			isWaitComplete: () => true,
			getSessionContext: () => undefined,
			sanitizeText: (value: string) => value,
			notificationView: createNotificationView({ reportSummaryDigestChars: 120 }),
			sendMessage: (message: Record<string, unknown>) => {
				messages.push(message);
				return undefined;
			},
			appendEntry: (customType: string, data: unknown) => {
				appended.push({ customType, data });
			},
		});

	await withEnv({ PI_HARNESS_ADAPTIVE: undefined }, async () => {
		const legacyRun = makeRun({ task: "plain legacy task", status: "completed", finishedAt: NOW });
		const messages: Array<Record<string, unknown>> = [];
		const appended: Array<{ customType: string; data: unknown }> = [];
		await createOwner(legacyRun, messages, appended).notifyCompletion(legacyRun);
		assert.match(String(messages[0]?.content), /Subagent .* finished\./);
		assert.doesNotMatch(String(messages[0]?.content), /^Context:/m);
	});

	await withEnv({ PI_HARNESS_ADAPTIVE: "1" }, async () => {
		const run = makeRun({
			task: `Finish delegated work with ${SECRET_TOKEN}`,
			status: "completed",
			finishedAt: NOW,
			planId: "plan-7",
			stepId: "step-2",
			resumeOf: "parent-run",
			attempt: 2,
			error: `failed ${SECRET_GH} ${SECRET_URL}`,
			report: {
				artifactPath: "/tmp/run/report.md",
				artifactBytes: 100,
				head: `RAW ${SECRET_TOKEN}`,
				truncated: false,
				status: "ok",
				summary: `summary ${SECRET_URL}`,
				revision: "rev-7",
			},
		});
		const messages: Array<Record<string, unknown>> = [];
		const appended: Array<{ customType: string; data: unknown }> = [];
		await createOwner(run, messages, appended).notifyCompletion(run);
		const content = String(messages[0]?.content);
		assert.match(content, /Subagent .* completed\./);
		assert.match(content, /Context: plan plan-7 step step-2 · resumed from parent-run · attempt 2/);
		assert.match(content, /Collect the result with subagent_status/);
		assert.equal(content.includes(SECRET_TOKEN), false);
		assert.equal(content.includes(SECRET_GH), false);
		assert.equal(content.includes("supersecret"), false);
		assert.equal(JSON.stringify(messages[0]).includes(SECRET_TOKEN), false);
		assert.equal(JSON.stringify(messages[0]).includes(SECRET_GH), false);
		for (const line of content.split("\n")) {
			assert.ok(line.length <= 360, `notification line stays bounded: ${line.length}`);
		}

		const reviewRun = makeRun({
			task: `Review with ${SECRET_TOKEN}`,
			source: "review-command",
			status: "completed",
			finishedAt: NOW,
			error: `boom ${SECRET_GH}`,
			report: {
				artifactPath: "/tmp/run/report.md",
				artifactBytes: 100,
				head: `RAW ${SECRET_TOKEN}`,
				truncated: false,
				status: "ok",
				summary: `summary ${SECRET_URL}`,
			},
		});
		const reviewMessages: Array<Record<string, unknown>> = [];
		const reviewAppended: Array<{ customType: string; data: unknown }> = [];
		await createOwner(reviewRun, reviewMessages, reviewAppended).notifyCompletion(reviewRun);
		assert.equal(reviewMessages.length, 0);
		assert.equal(JSON.stringify(reviewAppended).includes(SECRET_TOKEN), false);
		assert.equal(JSON.stringify(reviewAppended).includes(SECRET_GH), false);
		assert.equal(JSON.stringify(reviewAppended).includes("supersecret"), false);
	});
});

test("W6-R1 delegated inspector keeps controls and shows bounded provenance details on d", async () => {
	await withTempAgentDir(async (agentDir) => {
		const runId = "dddddddd-9999-4999-8999-999999999999";
		const runDir = path.join(agentDir, runId);
		await mkdir(runDir, { recursive: true });
		let aborts = 0;
		const run = makeRun({
			id: runId,
			runDir,
			task: `Implement a multi-file change ${SECRET_TOKEN}`,
			planId: "plan-9",
			resumeOf: "parent-run",
			attempt: 2,
			mode: "fork",
			error: `boom Bearer ${SECRET_GH}`,
			status: "running",
			report: {
				artifactPath: path.join(runDir, "report.md"),
				artifactBytes: 100,
				head: `RAW ${SECRET_TOKEN}`,
				truncated: false,
				status: "ok",
				summary: `kept ${SECRET_URL}`,
				revision: "rev-inspector-1",
			},
			pane: `RAW-PANE ${SECRET_TOKEN}`,
			output: `RAW-OUTPUT ${SECRET_GH}`,
		});

		await withEnv({ PI_HARNESS_ADAPTIVE: "1" }, async () => {
			const component = createInspectorComponent({
				tui: { terminal: { rows: 40, columns: 120 }, requestRender: () => undefined } as never,
				theme: fakeTheme as never,
				keybindings: fakeKeybindings as never,
				done: () => undefined,
				getRun: () => run as never,
				runId,
				subscribeStream: () => () => undefined,
				onSteer: async () => true,
				onAbort: async () => {
					aborts += 1;
					return true;
				},
			});

			const collapsed = component.render(140).join("\n");
			assert.match(collapsed, /▸ details \(press d to expand\)/);
			assert.match(collapsed, /s steer · K abort/);
			assert.equal(collapsed.includes(SECRET_TOKEN), false);
			assert.equal(collapsed.includes(SECRET_GH), false);

			component.handleInput?.("d");
			const expanded = component.render(140).join("\n");
			assert.match(expanded, /role: coder/);
			assert.match(expanded, /policy: warn/);
			assert.match(expanded, /owner subagent\.run/);
			assert.match(expanded, /source RunReport/);
			assert.match(expanded, /revision rev-inspector-1/);
			assert.match(expanded, /resumed from parent-run \(attempt 2\)/);
			assert.match(expanded, /attach:/);
			assert.match(expanded, /error:/);
			assert.equal(expanded.includes(SECRET_TOKEN), false);
			assert.equal(expanded.includes(SECRET_GH), false);
			assert.equal(expanded.includes("RAW-PANE"), false);
			assert.equal(expanded.includes("RAW-OUTPUT"), false);

			const narrow = component.render(32);
			for (const line of narrow) assert.ok(visibleWidth(line) <= 32, `narrow inspector line must fit: ${visibleWidth(line)}`);

			component.handleInput?.("K");
			assert.equal(aborts, 1, "abort control still works");
			component.handleInput?.("s");
			assert.match(component.render(140).join("\n"), /Steer>/);
		});
	});
});

test("inspector redacts secrets and expands bounded details with d while keeping controls", async () => {
	await withTempAgentDir(async (agentDir) => {
		const runId = "eeeeeeee-9999-4999-8999-999999999999";
		const runDir = path.join(agentDir, runId);
		await mkdir(runDir, { recursive: true });
		let renderRequests = 0;
		const run = makeRun({
			id: runId,
			runDir,
			task: `Complete auth using ${SECRET_TOKEN}`,
			error: `boom Bearer ${SECRET_GH}`,
			attachCommand: `pi --attach-subagent token=${SECRET_TOKEN}`,
			model: `model-${SECRET_TOKEN}`,
			status: "failed",
			finishedAt: NOW,
		});

		await withEnv({ PI_HARNESS_ADAPTIVE: "1" }, async () => {
			const component = createInspectorComponent({
				tui: { terminal: { rows: 40, columns: 120 }, requestRender: () => { renderRequests += 1; } } as never,
				theme: fakeTheme as never,
				keybindings: fakeKeybindings as never,
				done: () => undefined,
				getRun: () => run as never,
				runId,
				subscribeStream: () => () => undefined,
				onSteer: async () => true,
				onAbort: async () => true,
			});

			const collapsed = component.render(140).join("\n");
			assert.equal(collapsed.includes(SECRET_TOKEN), false);
			assert.equal(collapsed.includes(SECRET_GH), false);
			assert.match(collapsed, /failed/i);
			assert.match(collapsed, /cost unknown/i);
			assert.match(collapsed, /turns unknown/i);
			assert.match(collapsed, /d details|press d/i);
			assert.match(collapsed, /p task · t think · o tools · e err · n tool · d details/);

			component.handleInput?.("d");
			const expanded = component.render(140).join("\n");
			assert.match(expanded, /role: coder/);
			assert.match(expanded, /policy: warn/);
			assert.match(expanded, /worker: example\/model-\[redacted\]|worker: example\/model-\[redacted\]/);
			assert.match(expanded, /attach:/);
			assert.match(expanded, /error:/);
			assert.equal(expanded.includes(SECRET_TOKEN), false);
			assert.equal(expanded.includes(SECRET_GH), false);

			component.handleInput?.("d");
			const collapsedAgain = component.render(140).join("\n");
			assert.doesNotMatch(collapsedAgain, /role: coder/);
		});
	});
});

const strictBudget = (overrides: Record<string, unknown> = {}) => ({
	authorizedBy: "user" as const,
	authorizationId: "strict-auth-1",
	softTargetTokens: 1_000,
	timeBudgetMs: 100_000,
	workerBudget: 4,
	stallBudgetMs: 5_000,
	...overrides,
});

const knownUsage = (tokens: number, workers = 1) => ({
	input: Math.max(0, tokens - 5),
	output: 5,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: tokens,
	cost: 0.001,
	turns: 1,
	workers,
});

test("W3-R4 strict milestones are bounded, redacted, monotonic, and emit required events", () => {
	let clock = 1_700_000_000_000;
	const controller = createStrictProgressController({
		budget: strictBudget(),
		now: () => clock,
		plannedWork: [
			{ id: "edit", label: "edit change" },
			{ id: "verify", label: "run focused checks" },
		],
	});

	controller.pinCandidate({
		identity: "candidate-abc123",
		baseRevision: `base-${SECRET_TOKEN}`,
		policyVersion: `policy-${SECRET_GH}`,
	});
	controller.dispatchReview({
		reviewer: `reviewer-${SECRET_GH}`,
		detail: `Authorization: Bearer ${SECRET_TOKEN} ${SECRET_URL}`,
	});
	controller.startVerification({
		id: "check-1",
		command: `node --test token=${SECRET_TOKEN}`,
	});
	controller.recordVerificationResult({
		id: "check-1",
		status: "passed",
		exitCode: 0,
		output: `tests passed ${SECRET_GH} ${SECRET_URL}`,
	});
	controller.recordFinding({
		id: "F-1",
		severity: "P2",
		event: "opened",
		summary: `broken ${SECRET_TOKEN}`,
		evidence: `Bearer ${SECRET_GH}`,
		revision: "rev-1",
	});
	controller.recordFinding({
		id: "F-1",
		severity: "P2",
		event: "revalidated",
		evidence: `still broken ${SECRET_URL} token=${SECRET_TOKEN}`,
		revision: "rev-1",
	});
	// Attempted severity downgrade is preserved rather than applied.
	controller.recordFinding({
		id: "F-1",
		severity: "P3",
		event: "closed",
		evidence: "focused fix verified",
		revision: "rev-1",
	});
	controller.recordFinding({
		id: "F-2",
		severity: "P1",
		event: "opened",
		summary: "second finding",
		evidence: "original evidence",
	});
	controller.recordFinding({
		id: "F-2",
		severity: "P1",
		event: "blocked",
		summary: "still open after incomplete review",
	});
	controller.recordWork({ edits: 2, verifications: 1, findings: 1 });

	const reserved = controller.reserve({ workId: "verify", tokens: 20, timeMs: 500, workers: 1 });
	assert.equal(reserved.ok, true, "reservation within budget succeeds");
	clock += 100;
	const committed = controller.commit("reservation-1", knownUsage(20));
	assert.equal(committed.ok, true);
	assert.equal(committed.overrun.flag, false);
	assert.equal(committed.usage.totalTokens, 20);
	assert.equal(committed.usage.totalTokens === 0, false, "known usage is not a fabricated zero");

	const armed = controller.stop({
		reason: "review-incomplete",
		detail: `stopped while handling ${SECRET_TOKEN} ${SECRET_GH} ${SECRET_URL}`,
	});
	assert.equal(armed.countsAsPassingReview, false);
	assert.deepEqual(
		armed.unrunWork.map((item) => item.id),
		["edit"],
		"completed verify work is not listed as unrun",
	);

	const state = controller.getState();
	const kinds = state.milestones.map((milestone) => milestone.kind);
	for (const required of [
		"candidate-pinned",
		"review-dispatch",
		"verification-start",
		"verification-result",
		"finding-opened",
		"finding-revalidated",
		"finding-closed",
		"finding-blocked",
		"work-recorded",
		"budget-reserved",
		"budget-committed",
		"stop",
	]) {
		assert.ok(kinds.includes(required as never), `missing strict milestone kind ${required}`);
	}
	for (let index = 1; index < state.milestones.length; index += 1) {
		assert.ok(
			state.milestones[index]!.sequence > state.milestones[index - 1]!.sequence,
			"milestone sequences must be strictly monotonic",
		);
	}
	const closed = state.milestones.find((milestone) => milestone.kind === "finding-closed");
	assert.equal(closed?.data.severity, "P2", "severity cannot be downgraded via progress events");
	const progress = controller.progress();
	assert.equal(progress.usefulWork.edits, 2);
	assert.equal(progress.usefulWork.verifications, 2);
	assert.equal(progress.usefulWork.findings >= 5, true, "finding events count as useful progress");

	for (const milestone of state.milestones) {
		assert.ok(
			milestone.summary.length <= MAX_STRICT_MILESTONE_SUMMARY_CHARS,
			`summary must be bounded: ${milestone.summary.length}`,
		);
		assert.ok(
			Object.keys(milestone.data).length <= MAX_STRICT_MILESTONE_DATA_KEYS,
			"milestone data keys must be bounded",
		);
		for (const value of Object.values(milestone.data)) {
			if (typeof value === "string") {
				assert.ok(
					value.length <= MAX_STRICT_MILESTONE_VALUE_CHARS,
					`milestone value must be bounded: ${value.length}`,
				);
			}
		}
	}
	const serialized = JSON.stringify({ state, armed, progress });
	for (const secret of [SECRET_TOKEN, SECRET_GH, "supersecret"]) {
		assert.equal(serialized.includes(secret), false, "strict progress must not leak credentials");
	}
});

test("W3-R4 milestone history and value bounds stay capped while sequence remains monotonic", () => {
	let clock = 1_700_000_100_000;
	const controller = createStrictProgressController({
		budget: strictBudget({ softTargetTokens: 10_000 }),
		now: () => clock,
	});
	for (let index = 0; index < 300; index += 1) {
		controller.recordWork({ edits: 1 });
	}
	const state = controller.getState();
	assert.equal(state.totalMilestones, 300);
	assert.equal(state.milestones.length <= MAX_STRICT_MILESTONES, true);
	assert.equal(state.omittedMilestones >= 300 - MAX_STRICT_MILESTONES, true);
	assert.equal(
		state.milestones[state.milestones.length - 1]?.sequence,
		300,
		"bounded history still reports monotonic sequence",
	);
	const progress = controller.progress();
	assert.equal(progress.milestones.length <= MAX_STRICT_MILESTONES, true);
	assert.equal(progress.omittedMilestones, state.omittedMilestones);
});

test("W3-R4 preflight reservations prevent starting beyond a soft stop and record truthful overruns", () => {
	let clock = 1_700_000_200_000;
	const baseBudget = strictBudget({
		softTargetTokens: 100,
		timeBudgetMs: 1_000,
		workerBudget: 2,
		stallBudgetMs: 10_000,
	});

	// Reservation overflow refuses before start, records reason and unrun work.
	const overflow = createStrictProgressController({
		budget: baseBudget,
		now: () => clock,
		plannedWork: [
			{ id: "a", label: "first cell" },
			{ id: "b", label: "second cell" },
		],
	});
	assert.equal(overflow.reserve({ workId: "a", tokens: 80, timeMs: 100, workers: 1 }).ok, true);
	const refused = overflow.reserve({ workId: "b", tokens: 30, timeMs: 100, workers: 1 });
	assert.equal(refused.ok, false);
	assert.equal(refused.stop?.reason, "reservation-exceeds-budget");
	assert.deepEqual(refused.stop?.unrunWork.map((item) => item.id), ["b"]);
	assert.equal(refused.stop?.countsAsPassingReview, false);
	const afterStop = overflow.reserve({ workId: "b", tokens: 1, timeMs: 1, workers: 1 });
	assert.equal(afterStop.ok, false);
	assert.equal(afterStop.reason, "stopped", "starting past a soft stop is refused");
	assert.equal(overflow.getModelStop()?.reason, "reservation-exceeds-budget");

	// Unknown reservation values fail closed and record the reason.
	const unknownReservation = createStrictProgressController({
		budget: baseBudget,
		now: () => clock,
		plannedWork: [{ id: "u", label: "uncertain work" }],
	});
	const badReservation = unknownReservation.reserve({
		workId: "u",
		tokens: "unknown",
		timeMs: 100,
		workers: 1,
	});
	assert.equal(badReservation.ok, false);
	assert.equal(badReservation.reason, "reservation-incomplete");
	assert.equal(badReservation.stop?.reason, "reservation-incomplete");
	assert.deepEqual(badReservation.stop?.unrunWork.map((item) => item.id), ["u"]);

	// An in-flight commit that crosses the soft target is a truthful overrun,
	// distinct from starting more work, and stops further starts.
	const overrun = createStrictProgressController({
		budget: baseBudget,
		now: () => clock,
		plannedWork: [{ id: "a", label: "in-flight" }, { id: "b", label: "next" }],
	});
	assert.equal(overrun.reserve({ workId: "a", tokens: 80, timeMs: 100, workers: 1 }).ok, true);
	clock += 200;
	const committed = overrun.commit("reservation-1", knownUsage(120));
	assert.equal(committed.ok, true);
	assert.equal(committed.overrun.flag, true);
	assert.equal(committed.overrun.tokens.flag, true);
	assert.equal(committed.overrun.tokens.value, 20, "overrun value is truthful");
	assert.equal(committed.stop?.reason, "token-budget-exhausted");
	assert.deepEqual(committed.stop?.unrunWork.map((item) => item.id), ["b"]);
	assert.equal(committed.stop?.countsAsPassingReview, false);
	assert.equal(overrun.reserve({ workId: "b", tokens: 1, timeMs: 1, workers: 1 }).ok, false);

	// Worker usage overrun is also recorded truthfully.
	const workers = createStrictProgressController({
		budget: baseBudget,
		now: () => clock,
		plannedWork: [{ id: "w", label: "worker work" }],
	});
	assert.equal(workers.reserve({ workId: "w", tokens: 10, timeMs: 100, workers: 1 }).ok, true);
	const workerCommit = workers.commit("reservation-1", knownUsage(10, 3));
	assert.equal(workerCommit.overrun.workers.flag, true);
	assert.equal(workerCommit.overrun.workers.value, 1);
	assert.equal(workerCommit.stop?.reason, "worker-budget-exhausted");

	// Time budget stop preserves findings and stops new starts, without being a
	// review deadline that closes findings.
	const timed = createStrictProgressController({
		budget: strictBudget({ softTargetTokens: 500, timeBudgetMs: 100, workerBudget: 2, stallBudgetMs: 10_000 }),
		now: () => clock,
		plannedWork: [{ id: "late", label: "late work" }],
	});
	timed.recordFinding({ id: "F-timeout", severity: "P2", event: "opened", summary: "still open" });
	const beforeTime = clock;
	assert.equal(timed.reserve({ workId: "late", tokens: 10, timeMs: 50, workers: 1 }).ok, true);
	clock = beforeTime + 150;
	const checked = timed.checkBudgets();
	assert.equal(checked.overrun.time.flag, true);
	assert.equal(checked.overrun.time.value, 50);
	assert.equal(checked.stop?.reason, "time-budget-exhausted");
	assert.equal(checked.stop?.countsAsPassingReview, false);
	assert.equal(
		checked.stop?.findings.some((finding) => finding.id === "F-timeout" && finding.status === "open"),
		true,
		"time stop never clears findings",
	);
	assert.equal(timed.reserve({ workId: "late", tokens: 1, timeMs: 1, workers: 1 }).ok, false);
});

test("W3-R4 stall detection escalates without clearing findings or imposing a review deadline", () => {
	let clock = 1_700_000_300_000;
	const controller = createStrictProgressController({
		budget: strictBudget({ stallBudgetMs: 5_000 }),
		now: () => clock,
		plannedWork: [{ id: "review-next", label: "next review" }],
	});
	controller.pinCandidate({ identity: "candidate-stall" });
	controller.dispatchReview({ reviewer: "reviewer" });
	const opened = controller.recordFinding({
		id: "F-open",
		severity: "P2",
		event: "opened",
		summary: "blocking issue",
	});
	assert.equal(opened.kind, "finding-opened");
	// Many turns with no edits/verification/findings must not count as progress.
	assert.equal(controller.reserve({ workId: "turns", tokens: 10, timeMs: 50, workers: 1 }).ok, true);
	const turnCommit = controller.commit("reservation-1", { ...knownUsage(10), turns: 99 });
	assert.equal(turnCommit.usage.turns, 99);
	const beforeStall = controller.getState();
	assert.equal(beforeStall.usefulWork.edits, 0);
	assert.equal(beforeStall.usefulWork.verifications, 0);
	assert.equal(beforeStall.usefulWork.findings, 1);

	clock += 5_001;
	const stall = controller.detectStall();
	assert.equal(stall.stalled, true);
	assert.equal(stall.milestone?.kind, "stall-detected");
	assert.equal(stall.escalation?.kind, "escalation");
	const state = controller.getState();
	assert.equal(state.status, "escalated");
	assert.equal(state.milestones.some((milestone) => milestone.kind === "stall-detected"), true);
	assert.equal(state.milestones.some((milestone) => milestone.kind === "escalation"), true);
	assert.equal(
		state.findings.some((finding) => finding.id === "F-open" && finding.status === "open"),
		true,
		"stall escalation must preserve open findings",
	);
	assert.equal(
		state.milestones.some((milestone) => milestone.kind === "review-dispatch"),
		true,
		"the in-flight review milestone is preserved",
	);
	assert.equal(controller.reserve({ workId: "review-next", tokens: 1, timeMs: 1, workers: 1 }).ok, false);
	const snapshot = controller.progress();
	assert.equal(snapshot.status, "escalated");
	assert.equal(
		snapshot.milestones.some((milestone) => Object.keys(milestone.data).some((key) => /timeout|deadline/iu.test(key))),
		false,
		"no arbitrary review timeout or deadline exists in strict progress state",
	);
	assert.equal(JSON.stringify(state.budget).toLowerCase().includes("timeout"), false);
	assert.equal(JSON.stringify(state.budget).toLowerCase().includes("deadline"), false);

	// Resume preserves all evidence and state; non-pass verification statuses
	// remain unverified and never close findings.
	assert.equal(controller.resume(), true);
	assert.equal(controller.getState().status, "active");
	assert.equal(
		controller.getState().findings.some((finding) => finding.id === "F-open" && finding.status === "open"),
		true,
	);
	for (const status of [
		"timed-out",
		"truncated",
		"unavailable",
		"weak-command",
		"inconclusive",
		"failed",
		"not-a-real-status",
	]) {
		controller.startVerification({ id: `check-${status}`, command: "node --test" });
		const result = controller.recordVerificationResult({
			id: `check-${status}`,
			status,
			exitCode: null,
			output: `raw output ${SECRET_TOKEN}`,
		});
		assert.equal(result.data.verified, false, `${status} must never be verified/passed`);
		assert.equal(result.data.status, status === "not-a-real-status" ? "unknown" : status);
		assert.equal(
			controller.getState().findings.some((finding) => finding.id === "F-open" && finding.status === "open"),
			true,
			`${status} must not close findings`,
		);
	}
	assert.equal(
		controller.getState().milestones.some((milestone) => milestone.kind === "finding-closed"),
		false,
		"non-pass verification never emits finding closure",
	);
	assert.equal(controller.getState().usefulWork.verifications, 0, "non-pass verification is not verified work");
	const escalation = controller
		.getState()
		.milestones.filter((milestone) => milestone.kind === "escalation")
		.at(-1);
	assert.equal(escalation?.data.closureAllowed, false);
	assert.equal(JSON.stringify(escalation).includes(SECRET_TOKEN), false);
});

test("W3-R4 stops preserve unknown usage, unrun work, findings, and resumable model-stop/ledger files", async () => {
	const dir = await mkdtemp(path.join(tmpdir(), "strict-progress-test-"));
	try {
		let clock = 1_700_000_400_000;
		const budget = strictBudget({
			softTargetTokens: 100,
			timeBudgetMs: 10_000,
			workerBudget: 2,
			stallBudgetMs: 5_000,
		});

		// Unknown usage stays unknown, stops further starts, and is recorded in
		// both model-stop.json and the resumable ledger.
		const unknown = createStrictProgressController({
			budget,
			now: () => clock,
			plannedWork: [
				{ id: "cell-a", label: "first cell" },
				{ id: "cell-b", label: "second cell" },
				{ id: "review-c", label: "final review" },
			],
		});
		unknown.pinCandidate({ identity: "candidate-unknown" });
		unknown.dispatchReview({ reviewer: "reviewer" });
		unknown.recordFinding({
			id: "F-open",
			severity: "P2",
			event: "opened",
			summary: `open with ${SECRET_TOKEN}`,
			evidence: `Bearer ${SECRET_GH}`,
		});
		assert.equal(unknown.reserve({ workId: "cell-a", tokens: 30, timeMs: 100, workers: 1 }).ok, true);
		clock += 50;
		const commit = unknown.commit("reservation-1", {
			totalTokens: "unknown",
			incomplete: true,
			unknownReasons: ["worker-capture-incomplete"],
		});
		assert.equal(commit.ok, true);
		assert.equal(commit.usage.totalTokens, "unknown");
		assert.notEqual(commit.usage.totalTokens, 0, "unknown usage is never zero");
		assert.equal(commit.overrun.flag, null, "unknown usage cannot fabricate a false overrun flag");
		assert.equal(commit.stop?.reason, "usage-unknown");
		assert.equal(commit.stop?.countsAsPassingReview, false);
		assert.equal(commit.stop?.usage.totalTokens, "unknown");
		assert.deepEqual(commit.stop?.unrunWork.map((item) => item.id), ["cell-b", "review-c"]);
		assert.equal(
			commit.stop?.unknownReasons.includes("worker-capture-incomplete"),
			true,
			"unknown usage reasons are preserved",
		);
		assert.equal(
			commit.stop?.findings.some((finding) => finding.id === "F-open"),
			true,
			"stop preserves findings",
		);
		const afterStop = unknown.reserve({ workId: "cell-b", tokens: 10, timeMs: 100, workers: 1 });
		assert.equal(afterStop.ok, false);
		assert.equal(afterStop.reason, "stopped");
		// An in-flight review finding arriving after stop is not dropped.
		unknown.recordFinding({
			id: "F-open",
			severity: "P2",
			event: "revalidated",
			evidence: "arrived after stop",
		});
		assert.equal(
			unknown.getState().findings.find((finding) => finding.id === "F-open")?.status,
			"revalidated",
		);
		// Stop never counts as a passing review and never clears findings.
		assert.equal(unknown.progress().stop?.countsAsPassingReview, false);
		assert.equal(
			unknown.getState().milestones.some((milestone) => milestone.kind === "finding-closed"),
			false,
		);

		const unknownPaths = unknown.writeModelStop(dir);
		const unknownStopFile = JSON.parse(await readFile(unknownPaths.stopPath, "utf8"));
		const unknownLedger = JSON.parse(await readFile(unknownPaths.ledgerPath, "utf8"));
		assert.equal(unknownStopFile.kind, "model-stop");
		assert.equal(unknownStopFile.reason, "usage-unknown");
		assert.equal(unknownStopFile.usage.totalTokens, "unknown");
		assert.equal(unknownStopFile.countsAsPassingReview, false);
		assert.deepEqual(unknownStopFile.unrunWork.map((item: { id: string }) => item.id), ["cell-b", "review-c"]);
		assert.equal(unknownStopFile.state.kind, "strict-progress-ledger");
		assert.equal(unknownStopFile.state.status, "stopped");
		assert.equal(unknownLedger.kind, "strict-progress-ledger");
		assert.equal(unknownLedger.status, "stopped");
		assert.equal(unknownLedger.lastStop.reason, "usage-unknown");
		assert.equal(unknownLedger.terminalStop.reason, "usage-unknown");
		assert.equal(
			unknownLedger.findings.some((finding: { id: string; status: string }) => finding.id === "F-open" && finding.status === "revalidated"),
			true,
		);
		assert.equal(JSON.stringify(unknownStopFile).includes(SECRET_TOKEN), false);
		assert.equal(JSON.stringify(unknownStopFile).includes(SECRET_GH), false);

		// Restoring from the model-stop file is possible, and unknown committed
		// usage still blocks new starts after resume (never treated as zero).
		const restoredUnknown = createStrictProgressController({
			state: JSON.stringify(unknownStopFile),
			now: () => clock,
		});
		assert.equal(restoredUnknown.getState().status, "stopped");
		assert.equal(restoredUnknown.resume(), true);
		assert.equal(restoredUnknown.getState().status, "active");
		assert.equal(restoredUnknown.getState().findings.length > 0, true);
		assert.equal(restoredUnknown.getState().terminalStop, null);
		assert.equal(restoredUnknown.getState().lastStop?.reason, "usage-unknown");
		const blocked = restoredUnknown.reserve({ workId: "cell-b", tokens: 10, timeMs: 100, workers: 1 });
		assert.equal(blocked.ok, false);
		assert.equal(blocked.reason, "usage-unknown");

		// Known-usage stop is resumable and can continue work within budget.
		const known = createStrictProgressController({
			budget,
			now: () => clock,
			plannedWork: [
				{ id: "done", label: "done work" },
				{ id: "next", label: "next work" },
			],
		});
		known.pinCandidate({ identity: "candidate-known" });
		known.recordFinding({ id: "F-known", severity: "P1", event: "opened", summary: "open item" });
		assert.equal(known.reserve({ workId: "done", tokens: 10, timeMs: 100, workers: 1 }).ok, true);
		clock += 50;
		assert.equal(known.commit("reservation-1", knownUsage(10)).ok, true);
		const knownStop = known.stop({
			reason: "review-incomplete",
			detail: `secret ${SECRET_TOKEN}`,
		});
		assert.equal(knownStop.countsAsPassingReview, false);
		assert.deepEqual(knownStop.unrunWork.map((item) => item.id), ["next"]);
		assert.equal(knownStop.usage.totalTokens, 10);
		const knownPaths = known.writeModelStop(dir);
		const knownLedgerText = await readFile(knownPaths.ledgerPath, "utf8");
		const restoredKnown = createStrictProgressController({
			state: knownLedgerText,
			now: () => clock,
		});
		assert.equal(restoredKnown.getState().status, "stopped");
		assert.equal(restoredKnown.getState().findings.some((finding) => finding.id === "F-known"), true);
		assert.equal(restoredKnown.resume(), true);
		assert.equal(restoredKnown.getState().milestones.some((milestone) => milestone.kind === "resume"), true);
		const next = restoredKnown.reserve({ workId: "next", tokens: 20, timeMs: 100, workers: 1 });
		assert.equal(next.ok, true, "resumed run can start remaining work within unchanged budget");
		assert.equal(restoredKnown.getState().findings.some((finding) => finding.id === "F-known"), true);
		assert.equal(
			restoredKnown.getState().milestones.some((milestone) => milestone.kind === "stop"),
			true,
			"stop milestone evidence survives resume",
		);
		// Budget/time raise on restore cannot hide a stall or override authorization.
		assert.throws(
			() =>
				createStrictProgressController({
					budget: { ...budget, stallBudgetMs: 100_000 },
					state: knownLedgerText,
					now: () => clock,
				}),
			/budget-mismatch-on-restore/,
		);
		// Corrupt or mismatched ledger state is rejected, not silently repaired.
		const corruptPath = path.join(dir, "corrupt-ledger.json");
		await writeFile(corruptPath, "{not-json", "utf8");
		assert.throws(() => readStrictProgressState(corruptPath), /unreadable state/);
		const mismatch = JSON.parse(knownLedgerText);
		mismatch.contractVersion = 999;
		await writeFile(corruptPath, JSON.stringify(mismatch), "utf8");
		assert.throws(() => readStrictProgressState(corruptPath), /contract version invalid/);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("W3-R4 invalid or missing explicit user budgets fail closed", () => {
	assert.equal(validateStrictBudget(undefined).ok, false);
	assert.equal(validateStrictBudget(strictBudget({ authorizedBy: "model" })).ok, false);
	assert.equal(validateStrictBudget(strictBudget({ authorizationId: "" })).ok, false);
	assert.equal(validateStrictBudget(strictBudget({ softTargetTokens: -1 })).ok, false);
	assert.equal(validateStrictBudget(strictBudget({ softTargetTokens: Number.POSITIVE_INFINITY })).ok, false);
	assert.equal(validateStrictBudget(strictBudget({ timeBudgetMs: Number.NaN })).ok, false);
	assert.equal(validateStrictBudget(strictBudget({ workerBudget: 1.5 })).ok, false);
	assert.equal(validateStrictBudget(strictBudget({ stallBudgetMs: 0 })).ok, false);
	assert.equal(validateStrictBudget(strictBudget()).ok, true);
	assert.throws(
		() => createStrictProgressController({ budget: strictBudget({ authorizedBy: "model" as never }) }),
		/budget-not-user-authorized/,
	);
	assert.throws(() => createStrictProgressController({}), /budget-missing/);
});

const W7_REDACTION_SPLIT_SECRET = "sk-live-secret1234567890abcdef";
const W7_REDACTION_GH_BODY = "abcdefghijklmnopqrstuvwxyz0123456789";

function assertNoLoneSurrogate(text: string, label: string): void {
	for (let index = 0; index < text.length; index += 1) {
		const code = text.charCodeAt(index);
		if (code >= 0xd800 && code <= 0xdbff) {
			const next = text.charCodeAt(index + 1);
			assert.ok(next >= 0xdc00 && next <= 0xdfff, `${label} contains a lone high surrogate at ${index}`);
			index += 1;
		} else {
			assert.equal(code >= 0xdc00 && code <= 0xdfff, false, `${label} contains a lone low surrogate at ${index}`);
		}
	}
}

function assertPresentationSafe(text: string, label: string, fragments: readonly string[]): void {
	const stripped = text.replace(/\x1b\[[0-9;:]*m/g, "");
	assert.equal(stripped.includes("\x1b"), false, `${label} leaked non-SGR ANSI: ${JSON.stringify(text)}`);
	assert.doesNotMatch(stripped, /[\x00-\x08\x0b-\x1f\x7f\u0080-\u009f]/, `${label} leaked a control character: ${JSON.stringify(text)}`);
	assertNoLoneSurrogate(text, label);
	for (const fragment of fragments) {
		assert.equal(stripped.includes(fragment), false, `${label} leaked secret fragment ${fragment}: ${JSON.stringify(text)}`);
	}
}

test("W7-R3 presentation redaction corpus handles partial/split markers, controls and unicode safely", () => {
	const corpus = [
		{ name: "incomplete sk", input: "detail sk-live- end", fragments: ["sk-live-"] },
		{ name: "incomplete gh", input: "detail ghp_end", fragments: ["ghp_end"] },
		{ name: "incomplete pat", input: "detail github_pat_short", fragments: ["github_pat_short"] },
		{ name: "incomplete aws", input: "detail AKIA1234", fragments: ["AKIA1234"] },
		{ name: "incomplete slack", input: "detail xoxb-1234-abc", fragments: ["xoxb-1234-abc"] },
		{ name: "bearer and basic", input: `Authorization: Bearer ${W7_REDACTION_GH_BODY} and Basic dXNlcjpwYXNz`, fragments: [W7_REDACTION_GH_BODY, "dXNlcjpwYXNz"] },
		{ name: "url userinfo", input: "clone https://alice:supersecret@example.com/repo.git", fragments: ["supersecret"] },
		{ name: "url incomplete userinfo", input: "clone https://alice:supersecret", fragments: ["supersecret"] },
		{ name: "sgr split marker", input: `value sk-live-\x1b[31msecret1234567890abcdef end`, fragments: [W7_REDACTION_SPLIT_SECRET, "secret1234567890abcdef"] },
		{ name: "sgr split gh marker", input: `value ghp_\x1b[1m${W7_REDACTION_GH_BODY} end`, fragments: [`ghp_${W7_REDACTION_GH_BODY}`, W7_REDACTION_GH_BODY] },
		{ name: "sgr split bearer", input: `Authorization: Bearer \x1b[31m${W7_REDACTION_GH_BODY}`, fragments: [W7_REDACTION_GH_BODY] },
		{ name: "osc split marker", input: `value ghp_\x1b]0;title\x07${W7_REDACTION_GH_BODY} end`, fragments: [`ghp_${W7_REDACTION_GH_BODY}`, W7_REDACTION_GH_BODY] },
		{ name: "c0 split marker", input: `value sk-live-\x08secret1234567890abcdef end`, fragments: [W7_REDACTION_SPLIT_SECRET, "secret1234567890abcdef"] },
		{ name: "c1 csi split marker", input: `value sk-live-\u009b31msecret1234567890abcdef end`, fragments: [W7_REDACTION_SPLIT_SECRET, "secret1234567890abcdef"] },
		{ name: "c1 osc split marker", input: `value ghp_\u009d0;title\u009c${W7_REDACTION_GH_BODY} end`, fragments: [`ghp_${W7_REDACTION_GH_BODY}`, W7_REDACTION_GH_BODY] },
		{ name: "c1 csi swallowed marker prefix", input: `value \u009bsk-live-secret1234567890abcdef end`, fragments: [W7_REDACTION_SPLIT_SECRET, "secret1234567890abcdef"] },
		{ name: "esc csi swallowed marker prefix", input: `value \x1b[sk-live-secret1234567890abcdef end`, fragments: [W7_REDACTION_SPLIT_SECRET, "secret1234567890abcdef"] },
		{ name: "c0 word boundary lost", input: `word\x08sk-live-secret1234567890abcdef end`, fragments: [W7_REDACTION_SPLIT_SECRET, "secret1234567890abcdef"] },
		{ name: "styled prefix c1 ambiguous marker", input: `\x1b[31mvalue \u009bsk-live-secret1234567890abcdef end\x1b[0m`, fragments: [W7_REDACTION_SPLIT_SECRET, "secret1234567890abcdef"] },
		{ name: "styled prefix c0 ambiguous marker", input: `\x1b[31mword\x08sk-live-secret1234567890abcdef end\x1b[0m`, fragments: [W7_REDACTION_SPLIT_SECRET, "secret1234567890abcdef"] },
		{ name: "c1 controls", input: "hello \u009b2J\u009d0;evil\u0007world\u009b31m red", fragments: ["evil"] },
		{ name: "unterminated control", input: "value sk-live-\x1b]0;unterminated", fragments: ["unterminated"] },
		{ name: "ansi and osc", input: "hello \x1b]0;evil\x07\x1b[2Jworld\x1b[31m red", fragments: ["evil"] },
		{ name: "combining", input: `note ${'e\u0301'.repeat(20)}`, fragments: [] },
		{ name: "emoji", input: `note ${'👩‍👩‍👧‍👦😀'.repeat(8)}`, fragments: [] },
	];
	for (const entry of corpus) {
		const redacted = redactDisplayText(entry.input);
		assertPresentationSafe(redacted, `redactDisplayText ${entry.name}`, entry.fragments);
		if (entry.fragments.length > 0 && entry.name !== "ansi and osc" && entry.name !== "c1 controls") assert.match(redacted, /redacted/i, `${entry.name} keeps a redaction marker`);

		const bounded = boundDisplayText(entry.input, 240);
		assert.ok(bounded.length <= 240, `${entry.name} bounded length`);
		assertPresentationSafe(bounded, `boundDisplayText ${entry.name}`, entry.fragments);

		const lines = boundDisplayLines(entry.input, { maxLines: 4, maxChars: 240 });
		for (const line of lines.lines) {
			assert.ok(line.length <= 240, `${entry.name} line bounded`);
			assertPresentationSafe(line, `boundDisplayLines ${entry.name}`, entry.fragments);
		}
	}

	// Ambiguous control interpretations fail closed to a fixed marker, while
	// ordinary split-marker redaction and benign visible text stay intact.
	for (const input of [
		"value \u009bsk-live-secret1234567890abcdef end",
		"word\x08sk-live-secret1234567890abcdef end",
		"value \x1b[sk-live-secret1234567890abcdef end",
		"\x1b[31mvalue \u009bsk-live-secret1234567890abcdef end\x1b[0m",
	]) {
		assert.equal(redactDisplayText(input), "[redacted]", `ambiguous input must fail closed: ${JSON.stringify(input)}`);
	}
	assert.equal(redactDisplayText("value sk-live-\x1b[31msecret1234567890abcdef end"), "value [redacted] end");
	assert.equal(redactDisplayText("value ordinary visible text end"), "value ordinary visible text end");

	// Intentional styling difference: safe strict SGR is preserved by the
	// presentation helper (the public cards test relies on it) while secrets
	// split by SGR are still detected on the joined plain-text view.
	const safeStyled = "safe \x1b[31mstyled\x1b[0m";
	assert.equal(redactDisplayText(safeStyled), safeStyled);
	assert.equal(redactDisplayText(safeStyled).includes(W7_REDACTION_SPLIT_SECRET), false);
});

test("W7-R3 presentation closes whitespace/control splits, URL userinfo gaps and quadratic input", () => {
	for (const input of [
		"value sk-live-\tsecret1234567890abcdef end",
		"value sk-live-\nsecret1234567890abcdef end",
	]) {
		for (const output of [
			redactDisplayText(input),
			boundDisplayText(input, 240),
			...boundDisplayLines(input, { maxLines: 4, maxChars: 240 }).lines,
		]) {
			assert.equal(output.includes("secret1234567890abcdef"), false, `whitespace split leaked: ${JSON.stringify(output)}`);
		}
	}
	for (const input of [
		"words\x1b[31mk-live-secret1234567890abcdef end",
		"words\u009b31mk-live-secret1234567890abcdef end",
	]) {
		assert.equal(redactDisplayText(input), "[redacted]", `intra-marker control must fail closed: ${JSON.stringify(input)}`);
	}
	const interiorSplitCases = [
		{ input: "value sk-live\nsecret1234567890abcdef end", fragment: "secret1234567890abcdef" },
		{ input: "value sk-live\tsecret1234567890abcdef end", fragment: "secret1234567890abcdef" },
		{ input: "value sk-live\n   secret1234567890abcdef end", fragment: "secret1234567890abcdef" },
		{ input: "value ghp_abc\tdefghijklmnopqrstuvwxyz0123456789 end", fragment: "defghijklmnopqrstuvwxyz0123456789" },
		{ input: "value github_pat_abc\nsecret1234567890abcdef end", fragment: "secret1234567890abcdef" },
		{ input: "value AKIA1234\n567890ABCDEFGH end", fragment: "567890ABCDEFGH" },
		{ input: "value xoxb-1234\n-abcd end", fragment: "-abcd" },
		{ input: "value Bearer abc\nsecret1234567890abcdef end", fragment: "secret1234567890abcdef" },
		{ input: "value Basic dXNlcjpw\nYXNz end", fragment: "YXNz" },
		{ input: "clone https://alice:super\nsecret@host", fragment: "secret@host" },
	];
	for (const { input, fragment } of interiorSplitCases) {
		for (const output of [
			redactDisplayText(input),
			boundDisplayText(input, 240),
			...boundDisplayLines(input, { maxLines: 4, maxChars: 240 }).lines,
		]) {
			assert.equal(
				output.includes(fragment),
				false,
				`interior whitespace split leaked: ${JSON.stringify(input)} -> ${JSON.stringify(output)}`,
			);
		}
	}
	assert.equal(redactDisplayText("https://INERT_VALUE@host.com/path").includes("INERT_VALUE"), false);
	assert.equal(redactDisplayText("http://localhost:3000/dashboard"), "http://localhost:3000/dashboard");
	assert.equal(
		redactDisplayText("value ghp_abc\tINERT_VALUE end").includes("_VALUE"),
		false,
		"tab-split classic GitHub marker must redact the full underscore-containing body",
	);
	assert.equal(
		redactDisplayText("clone https://:INERT_VALUE").includes("INERT_VALUE"),
		false,
		"empty-username incomplete URL must not leak its password suffix",
	);
	assert.equal(redactDisplayText("http://[::1]:8080/dashboard"), "http://[::1]:8080/dashboard");
	assert.equal(redactDisplayText("clone https://alice:supersecret").includes("supersecret"), false);
	assert.equal(redactDisplayText("risk-\nnext"), "risk-\nnext");
	const safeStyled = "safe \x1b[31mstyled\x1b[0m";
	assert.equal(redactDisplayText(safeStyled), safeStyled);
	for (const input of ["a".repeat(20_000), "sk-".repeat(10_000), "http://:".repeat(4_000)]) {
		const started = performance.now();
		redactDisplayText(input);
		const elapsed = performance.now() - started;
		assert.ok(elapsed < 500, `redaction took ${elapsed.toFixed(1)}ms on long input`);
	}
});

test("W7-R3 presentation truncation is grapheme-safe and keeps documented bounds", () => {
	assert.equal(boundDisplayText("a😀😀😀", 3), "a…");
	assert.equal(boundDisplayText("ae\u0301e\u0301", 3), "a…");
	assert.equal(boundDisplayText("x".repeat(20), 10).length, 10);
	assert.equal(boundDisplayText("x".repeat(20), 0), "");
	assert.equal(boundDisplayText("x".repeat(20), 1), "…");

	// Truncating styled text must not leave an open SGR style past the ellipsis.
	const longStyled = `\x1b[31m${"x".repeat(60)}\x1b[0m`;
	for (const maxChars of [10, 32]) {
		const styledBounded = boundDisplayText(longStyled, maxChars);
		assert.ok(styledBounded.length <= maxChars, `styled bounded length: ${styledBounded.length}`);
		assert.equal(
			styledBounded.includes("\x1b[31m") && !styledBounded.slice(styledBounded.indexOf("\x1b[31m")).includes("\x1b[0m"),
			false,
			`styled truncation left open SGR at ${maxChars}: ${JSON.stringify(styledBounded)}`,
		);
		assert.equal(styledBounded.replace(/\x1b\[[0-9;:]*m/g, ""), `${"x".repeat(maxChars - 1)}…`);
	}
	const styledLines = boundDisplayLines(longStyled, { maxLines: 2, maxChars: 12 });
	assert.equal(styledLines.lines.length, 1);
	assert.equal(styledLines.lines[0]!.includes("\x1b[31m") && !styledLines.lines[0]!.includes("\x1b[0m"), false);

	const bounded = boundDisplayLines("a😀😀😀😀😀\nae\u0301e\u0301e\u0301", { maxLines: 5, maxChars: 5 });
	for (const line of bounded.lines) {
		assert.ok(line.length <= 5, `bounded line too long: ${JSON.stringify(line)}`);
		assertNoLoneSurrogate(line, "boundDisplayLines");
		assert.equal(line.includes("ae…"), false, `combining cluster was split: ${JSON.stringify(line)}`);
	}

	const progress = humanProgressForRun(
		makeRun({
			task: `Fix ${W7_REDACTION_SPLIT_SECRET} with ${'👩‍👩‍👧‍👦😀'.repeat(10)} ${'e\u0301'.repeat(30)}`,
			error: `failed sk-live-\x1b[31msecret1234567890abcdef \x1b]0;evil\x07`,
			attachCommand: `pi --attach-subagent token=${W7_REDACTION_SPLIT_SECRET}`,
			status: "failed",
			finishedAt: NOW,
		}),
		{ now: NOW },
	);
	const rendered = [progress.headline, ...progress.details].join("\n");
	assertPresentationSafe(rendered, "human progress", [W7_REDACTION_SPLIT_SECRET, "secret1234567890abcdef", "evil"]);
	assert.ok(progress.headline.length <= MAX_HUMAN_PROGRESS_HEADLINE_CHARS);
	for (const line of progress.details) {
		assert.ok(line.length <= MAX_HUMAN_PROGRESS_DETAIL_CHARS, `detail line exceeds documented bound: ${line.length}`);
		assertNoLoneSurrogate(line, "human progress detail");
	}
});
