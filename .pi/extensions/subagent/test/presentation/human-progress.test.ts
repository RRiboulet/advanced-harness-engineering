// Wave 2 R8: opt-in human progress with redacted, bounded, expandable details.
//
// Risk covered: native Pi progress surfaces must stay brief by default, never
// leak credentials in tasks/errors/details, never report missing metrics as 0,
// and keep technical detail one step away without breaking existing controls.

import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import * as path from "node:path";
import { test } from "node:test";

import { renderLifecycleResultLines } from "../../cards.ts";
import type { RunRecord } from "../../domain/run.ts";
import { createInspectorComponent } from "../../inspector.ts";
import {
	humanProgressForRun,
	humanProgressForSnapshot,
	isAdaptiveHumanProgressEnabled,
	MAX_HUMAN_PROGRESS_DETAIL_CHARS,
	MAX_HUMAN_PROGRESS_DETAIL_LINES,
	redactDisplayText,
} from "../../presentation/human-progress.ts";
import { runSummary, listRow } from "../../presentation/run-view.ts";
import { createStatusState, observeStatus, classifyStatus, statusDetail } from "../../status.ts";
import { renderStatusRows, type StatusRow } from "../../widget.ts";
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
