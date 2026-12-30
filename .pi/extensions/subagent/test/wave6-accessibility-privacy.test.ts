// Wave 6 R7 (ticket wave6-09): cross-surface accessibility and privacy matrix.
//
// Exercises the actual W6 01-08 render/projection surfaces at 32 and 80
// columns, with plain and ANSI themes, keyboard-only fake keybindings, seeded
// credential/PAT/URL/Bearer/auth-file sentinels, bounded diagnostics, and
// isolated temp homes/repos. No provider auth, network, real profile, or full
// gate is used.

import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";

import onboardingExtension from "../../onboarding/index.ts";
import { createDefaultDraft, sanitizeDraft } from "../../onboarding/draft.ts";
import {
	FIRST_TASK_RUN_VERIFICATION_OPTION,
	formatFirstTaskProgressLines,
	formatFirstTaskRecoveryLines,
	formatFirstTaskStrictReadinessLines,
	formatFirstTaskVerificationLines,
	formatFirstTaskVerificationPlanLines,
	readFirstTaskVerificationPlan,
} from "../../onboarding/first-task.ts";
import { createOnboardingDashboardComponent, type DashboardEnvironment } from "../../onboarding/ui.ts";
import { readOnboardingState, updateOnboardingState } from "../../onboarding/state.ts";
import {
	formatReviewFindingsPresentation,
	formatStrictReadinessPresentation,
} from "../../orchestrator/readiness-presentation.ts";
import { formatSessionCostDetails, formatSessionCostStatus, renderSessionCostFooterLines } from "../../session-cost/cost.ts";
import { createUnavailableConfiguredLimits } from "../../session-cost/limits.ts";
import sessionCostExtension from "../../session-cost/index.ts";
import { createFakeRpcSpawner } from "./support/rpc-harness.ts";
import { withHarness } from "./support/lifecycle-harness.ts";
import { waitFor, withEnv } from "./helpers.ts";
import { startRpcWorker } from "../rpc-supervisor.ts";
import { renderLifecycleResult } from "../cards.ts";
import type { RunRecord } from "../domain/run.ts";
import { createInspectorComponent } from "../inspector.ts";
import { createNotificationView } from "../presentation/notification-view.ts";
import { formatRecoveryDetailLines, recoveryMessageForRun } from "../presentation/recovery-message.ts";
import { statusGlyph } from "../tui-format.ts";
import { renderStatusRows } from "../widget.ts";
import { makeFixture } from "../../../../tools/verification-view.fixtures.mjs";
import { formatVerificationLines } from "../../../../tools/verification-view.mjs";
import { createOnboardingHost, createTempWorkspace, key, writeJson } from "./onboarding-harness.ts";

const NOW = 1_700_000_100_000;
const SECRETS = {
	sk: "sk-live-wave6-9-1234567890abcdef",
	pat: "github_pat_wave69_1234567890abcdefghijklmnopqrstuvwxyz",
	gh: "ghp_wave6nine1234567890abcdefghijklmnopqrst",
	url: "https://alice:wave6urlsecret@example.com/repo.git",
	bearer: "Bearer eyJhbGciOiJIUzI1NiJ9.wave6payload.signature",
	authFile: "sk-authfile-wave6-9f3a2b1c2d3e4f5a",
};
const SECRET_VALUES = [
	SECRETS.sk,
	SECRETS.pat,
	SECRETS.gh,
	SECRETS.url,
	SECRETS.bearer,
	SECRETS.authFile,
	"wave6urlsecret",
	"wave6payload",
];

const plainTheme = {
	fg: (_color: string, text: string) => text,
	bold: (text: string) => text,
	italic: (text: string) => text,
	dim: (text: string) => text,
	bg: (_color: string, text: string) => text,
	style: (text: string) => text,
	colors: {},
	appearance: "dark",
} as const;
const ansiTheme = {
	...plainTheme,
	fg: (_color: string, text: string) => `\x1b[36m${text}\x1b[39m`,
	bold: (text: string) => `\x1b[1m${text}\x1b[22m`,
	italic: (text: string) => `\x1b[3m${text}\x1b[23m`,
	dim: (text: string) => `\x1b[2m${text}\x1b[22m`,
	bg: (_color: string, text: string) => `\x1b[40m${text}\x1b[49m`,
};

const fakeKeybindings = {
	matches: (data: string, action: string) => {
		if (action === "tui.select.cancel") return data === "\x1b";
		if (action === "tui.select.confirm") return data === "\r" || data === "\n";
		if (action === "tui.select.up") return data === "\x1b[A";
		if (action === "tui.select.down") return data === "\x1b[B";
		return false;
	},
};

const stripSgr = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, "");

function assertNoSecrets(value: unknown, label: string): void {
	const text = typeof value === "string" ? value : JSON.stringify(value);
	for (const secret of SECRET_VALUES) {
		assert.equal(text.includes(secret), false, `${label} leaked seeded sentinel ${secret}`);
	}
}

function assertCleanAndFits(lines: readonly string[], width: number, label: string): void {
	assert.ok(lines.length > 0, `${label} rendered no lines`);
	for (const line of lines) {
		assert.ok(
			visibleWidth(line) <= width,
			`${label} line exceeds ${width}: ${visibleWidth(line)} ${JSON.stringify(line)}`,
		);
		const stripped = stripSgr(line);
		assert.equal(stripped.includes("\x1b"), false, `${label} leaked non-SGR ANSI: ${JSON.stringify(line)}`);
		assert.doesNotMatch(stripped, /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/, `${label} leaked a control character`);
	}
}

function assertThemeParity(ansiLines: readonly string[], plainLines: readonly string[], label: string): void {
	assert.equal(ansiLines.length, plainLines.length, `${label} theme line count changed`);
	for (let i = 0; i < ansiLines.length; i += 1) {
		assert.equal(stripSgr(ansiLines[i]!), stripSgr(plainLines[i]!), `${label} SGR stripping changed line ${i}`);
	}
}

function makeSeededRun(overrides: Partial<RunRecord> = {}): RunRecord {
	const id = "11111111-2222-4333-8444-555555555555";
	return {
		id,
		task: `Fix auth ${SECRETS.sk} ${SECRETS.url} \x1b[2Jclear`,
		cwd: "/tmp/wave6-matrix",
		provider: "example",
		model: `model-${SECRETS.gh}`,
		thinking: "medium",
		tmuxSession: `pi-agent-${id}`,
		tmuxTarget: `pi-agent-${id}:0.0`,
		attachCommand: `pi --attach-subagent '${id}' token=${SECRETS.sk}`,
		runDir: `/tmp/wave6-matrix/${id}`,
		resultPath: `/tmp/wave6-matrix/${id}/result.json`,
		trusted: false,
		status: "failed",
		role: "coder",
		createdAt: NOW - 60_000,
		startedAt: NOW - 50_000,
		finishedAt: NOW,
		executionMode: "warn",
		error: `failed ${SECRETS.bearer} api_key=${SECRETS.authFile} \x1b]0;evil\x07`,
		planId: "plan-9",
		resumeOf: "parent-run-1",
		attempt: 2,
		mode: "fork",
		report: {
			artifactPath: `/tmp/wave6/report-${SECRETS.url}.md`,
			artifactBytes: 100,
			head: `RAW ${SECRETS.sk}`,
			truncated: false,
			status: "failed",
			summary: `summary ${SECRETS.gh} \x1b[2Jclear`,
			revision: `rev-${SECRETS.pat.slice(0, 12)}`,
			findings: [{ id: "F-1", evidence: SECRETS.bearer, summary: `leak ${SECRETS.authFile}` }],
		},
		pane: `RAW-PANE ${SECRETS.sk} \x1b[2J`,
		output: `RAW-OUTPUT ${SECRETS.gh}`,
		recovery: {
			operationId: "op-1",
			taskId: "task-1",
			attempt: 2,
			retryLimit: 2,
			classification: {
				contractVersion: 1,
				kind: "nonretryable",
				retryable: false,
				takeoverAllowed: false,
				reason: `deterministic ${SECRETS.sk}`,
				remedy: `inspect ${SECRETS.url}`,
				equivalenceKey: "worker:failed:wave6",
			},
		},
		...overrides,
	};
}

function candidate(): Record<string, unknown> {
	return { id: "candidate-1", base: "a".repeat(40), head: "b".repeat(40), policyDigest: "c".repeat(64) };
}

function strictReport(ready = true): Record<string, unknown> {
	const c = candidate();
	const veto = {
		gate: "review",
		code: "blocking-finding-open",
		summary: `open ${SECRETS.gh}`,
		findingId: "P2-OPEN",
	};
	return {
		version: 1,
		kind: "wave3-r5-strict-readiness-report",
		ready,
		status: ready ? "ready" : "not-ready",
		vetoed: !ready,
		vetoes: ready ? [] : [veto],
		gates: ready
			? [
					{
						id: "correctness",
						order: 1,
						name: "correctness",
						passed: true,
						status: "passed",
						summary: "acceptance passed",
						vetoes: [],
					},
					{ id: "safety", order: 2, name: "safety", passed: true, status: "passed", summary: "safety passed", vetoes: [] },
					{ id: "review", order: 3, name: "review", passed: true, status: "passed", summary: "review passed", vetoes: [] },
					{
						id: "verification",
						order: 4,
						name: "verification",
						passed: true,
						status: "passed",
						summary: "verification passed",
						vetoes: [],
					},
				]
			: [
					{
						id: "correctness",
						order: 1,
						name: "correctness",
						passed: true,
						status: "passed",
						summary: "acceptance passed",
						vetoes: [],
					},
					{ id: "safety", order: 2, name: "safety", passed: true, status: "passed", summary: "safety passed", vetoes: [] },
					{
						id: "review",
						order: 3,
						name: "review",
						passed: false,
						status: "vetoed",
						summary: `blocking ${SECRETS.url}`,
						vetoes: [veto],
					},
					{
						id: "verification",
						order: 4,
						name: "verification",
						passed: true,
						status: "passed",
						summary: "verification passed",
						vetoes: [],
					},
				],
		candidate: c,
		profile: { name: "strict", policyVersion: "strict-policy/v1", policyDigest: c.policyDigest, optInOnly: true },
		artifactDigest: "d".repeat(64),
		artifact: {
			status: "ok",
			candidateId: c.id,
			digest: "d".repeat(64),
			schema: "wave3-r5-strict-evidence-artifact",
			environmentDigest: "1".repeat(64),
			versions: null,
			loadObservations: [],
		},
		commands: [
			{
				id: "focused",
				executable: "node",
				args: ["--test", "focused.test.ts"],
				cwd: ".",
				expectedTests: 1,
				successPattern: null,
				status: "passed",
				exitCode: 0,
				outputDigest: "e".repeat(64),
				summary: `focused passed ${SECRETS.bearer}`,
			},
		],
		attestations: [
			{
				check: "focused",
				status: "passed",
				reason: "ok",
				executed: true,
				exitCode: 0,
				timedOut: false,
				truncated: false,
				expectedTests: 1,
				observedTests: 1,
				outputDigest: "e".repeat(64),
				resultDigest: "f".repeat(64),
				configDigest: "2".repeat(64),
				commandDigest: "3".repeat(64),
				envDigest: "4".repeat(64),
				isolation: { available: true, mechanism: "bubblewrap", detail: "ok" },
			},
		],
		coverage: { files: 1, trackedFiles: 1, untrackedFiles: 0, deletedFiles: 0, symlinks: 0, commands: 1, checks: 1 },
		unresolvedP3: [
			{
				id: "P3-1",
				severity: "P3",
				disposition: "open",
				summary: `minor ${SECRETS.gh}`,
				evidence: `src/x.ts:1 ${SECRETS.bearer} \x1b[2J`,
				revision: "rev-1",
				source: "closure",
			},
		],
		deferredFindings: [],
		limitations: [`Strict profile ${SECRETS.url}`],
		progress: {
			status: "active",
			candidateIdentity: c.id,
			elapsedMs: 1,
			usage: null,
			overrun: null,
			stop: null,
			lastMilestone: null,
			unknownReasons: [],
			unrunWork: [],
			unrunWorkTruncated: false,
		},
		scope: {
			strictProfile: "opt-in-only",
			readiness: ready ? "ready" : "not-ready",
			release: { approved: false, status: "not-approved" },
			promotion: { granted: false, status: "not-promoted", defaultMode: "warn", adaptiveGuidance: false },
			note: "Readiness is not release approval or default promotion.",
		},
	};
}

function dashboardEnv(
	ws: ReturnType<typeof createTempWorkspace>,
	overrides: Partial<DashboardEnvironment> = {},
): DashboardEnvironment {
	return {
		draft: createDefaultDraft(),
		startStep: "welcome",
		lastCompletedStep: null,
		trusted: true,
		agentDir: ws.agentDir,
		projectDir: path.join(ws.cwd, ".pi"),
		modelGroups: [],
		availableTools: ["read", "bash", "edit"],
		roleBase: {},
		currentDefaults: {},
		currentEffectiveThinking: "medium",
		currentDelegationMode: "warn",
		integrationResults: {},
		buildPreview: () => ({ ok: true, errors: [], lines: [] }),
		...overrides,
	};
}

function renderDashboard(
	env: DashboardEnvironment,
	keys: string[],
	width: number,
	theme: typeof plainTheme | typeof ansiTheme,
): { lines: string[]; result: () => unknown } {
	let result: unknown;
	let finished = false;
	const component = createOnboardingDashboardComponent(
		env,
		{ requestRender: () => undefined },
		theme as never,
		fakeKeybindings as never,
		(value) => {
			finished = true;
			result = value;
		},
	);
	let lines = component.render(width);
	for (const data of keys) {
		if (finished) break;
		component.handleInput(data);
		lines = component.render(width);
	}
	return { lines, result: () => result };
}

test("W6-R7 onboarding dashboard: 32/80 plain+theme, keyboard traversal/help/first-task/cancel, no secret/ANSI leak", () => {
	const ws = createTempWorkspace();
	try {
		const progress = {
			snapshot: {
				kind: "active",
				elapsedText: "5s",
				activeScope: "tool",
				toolName: `bash ${SECRETS.sk} ${SECRETS.url}`,
				statusLabel: null,
			},
		};
		for (const width of [32, 80]) {
			const env = dashboardEnv(ws, { adaptiveProgress: progress, adaptiveEnv: { PI_HARNESS_ADAPTIVE: "1" } });
			const plain = renderDashboard(env, [], width, plainTheme);
			const themed = renderDashboard(env, [], width, ansiTheme);
			assertCleanAndFits(plain.lines, width, `dashboard plain ${width}`);
			assertCleanAndFits(themed.lines, width, `dashboard themed ${width}`);
			assertThemeParity(themed.lines, plain.lines, `dashboard ${width}`);
			assertNoSecrets(plain.lines, `dashboard plain ${width}`);
			assertNoSecrets(themed.lines, `dashboard themed ${width}`);
			const text = stripSgr(plain.lines.join("\n")).replace(/\n/g, " ");
			assert.match(text, /Pi onboarding/);
			assert.match(text, /Start a small real task in this repository/);
			assert.match(text, /↑\/↓ move/);
			assert.match(text, /esc\/q pause/);
			assert.match(text, /Working · 5s/);
			assert.match(text, /d details/);

			const expanded = renderDashboard(env, ["d"], width, ansiTheme);
			assertCleanAndFits(expanded.lines, width, `dashboard expanded ${width}`);
			assertNoSecrets(expanded.lines, `dashboard expanded ${width}`);
			const expandedText = stripSgr(expanded.lines.join("\n")).replace(/\n/g, " ");
			assert.match(expandedText, /status: working/);
			assert.match(expandedText, /provenance:\s+owner\s+subagent\.status/);
			assert.match(expandedText, /d hide details/);
		}

		// Keyboard-only: help opens/back, advanced selection works, first-task selectable, cancel works.
		const env = dashboardEnv(ws);
		const helped = renderDashboard(env, ["?"], 32, ansiTheme);
		assertCleanAndFits(helped.lines, 32, "dashboard help 32");
		assert.match(stripSgr(helped.lines.join("\n")), /Help & saved progress/);
		assert.match(stripSgr(helped.lines.join("\n")), /Controls:/);
		const closedHelp = renderDashboard(env, ["?", "\x1b"], 32, ansiTheme);
		assert.match(stripSgr(closedHelp.lines.join("\n")), /Welcome to Pi onboarding/);
		const advanced = renderDashboard(env, [key("down"), key("enter"), "q"], 80, plainTheme);
		assert.equal((advanced.result() as { draft: { mode: string } }).draft.mode, "advanced");
		const firstTask = renderDashboard(
			env,
			[key("down"), key("down"), key("down"), key("down"), key("down"), key("enter")],
			80,
			plainTheme,
		);
		assert.equal((firstTask.result() as { type: string }).type, "first-task");
		const cancelled = renderDashboard(env, [key("escape")], 80, plainTheme);
		assert.equal((cancelled.result() as { type: string }).type, "cancel");

		// Flag unset keeps adaptive progress out of the dashboard.
		const legacy = renderDashboard(dashboardEnv(ws, { adaptiveProgress: progress, adaptiveEnv: {} }), [], 32, plainTheme);
		assert.doesNotMatch(stripSgr(legacy.lines.join("\n")), /press d|d details|Working · 5s/);
	} finally {
		ws.cleanup();
	}
});

test("W6-R7 widget/cards/inspector: 32/80 theme/plain, keyboard controls, redaction, no color-only status", async () => {
	const ws = createTempWorkspace();
	try {
		await withEnv({ PI_HARNESS_ADAPTIVE: "1" }, async () => {
			const run = makeSeededRun();
			const row = {
				runId: run.id,
				id: "11111111",
				role: `coder ${SECRETS.sk}`,
				task: run.task,
				kind: "failed" as const,
				elapsedText: "10s",
				detail: run.error,
			};
			for (const width of [32, 80]) {
				const plain = renderStatusRows([row], { width });
				const themed = renderStatusRows([row], { width, theme: ansiTheme as never });
				assertCleanAndFits(plain, width, `widget plain ${width}`);
				assertCleanAndFits(themed, width, `widget themed ${width}`);
				assertThemeParity(themed, plain, `widget ${width}`);
				assertNoSecrets(plain, `widget plain ${width}`);
				assert.match(stripSgr(plain.join("\n")), /failed|Failed/i);
				assert.match(stripSgr(plain.join("\n")), /✗/, "failed state has a text/symbol label, not color alone");
				const completed = renderStatusRows([{ ...row, kind: "completed", detail: "done" }], { width });
				assert.match(stripSgr(completed.join("\n")), /comple/i);
				const failedGlyph = statusGlyph("failed", 0).icon;
				const completedGlyph = statusGlyph("completed", 0).icon;
				assert.notEqual(failedGlyph, completedGlyph, "state differs by symbol as well as color");
			}

			const runDir = path.join(ws.agentDir, run.id);
			mkdirSync(runDir, { recursive: true });
			for (const width of [32, 80]) {
				const themed = renderLifecycleResult({ details: run }, { expanded: true, now: NOW }, ansiTheme as never).render(width);
				const plain = renderLifecycleResult({ details: run }, { expanded: true, now: NOW }, plainTheme as never).render(width);
				assertCleanAndFits(plain, width, `cards plain ${width}`);
				assertCleanAndFits(themed, width, `cards themed ${width}`);
				assertThemeParity(themed, plain, `cards ${width}`);
				assertNoSecrets(plain, `cards plain ${width}`);
				const text = stripSgr(plain.join("\n")).replace(/\n/g, " ");
				assert.match(text, /role:\s+coder/);
				assert.match(text, /owner\s+subagent\.run/);
				assert.doesNotMatch(text, /RAW-PANE|RAW-OUTPUT|RAW /);
			}

			const calls = { aborts: 0, steers: [] as string[] };
			let closed = 0;
			const makeInspector = (theme: typeof plainTheme | typeof ansiTheme) =>
				createInspectorComponent({
					tui: { terminal: { rows: 40, columns: 100 }, requestRender: () => undefined } as never,
					theme: theme as never,
					keybindings: fakeKeybindings as never,
					done: () => {
						closed += 1;
					},
					getRun: () =>
						makeSeededRun({ id: run.id, runDir, status: "running", finishedAt: undefined }) as never,
					runId: run.id,
					subscribeStream: () => () => undefined,
					onSteer: async (_id, message) => {
						calls.steers.push(message);
						return true;
					},
					onAbort: async () => {
						calls.aborts += 1;
						return true;
					},
				});
			for (const width of [32, 80]) {
				const plainComponent = makeInspector(plainTheme);
				const themedComponent = makeInspector(ansiTheme);
				const plain = plainComponent.render(width);
				const themed = themedComponent.render(width);
				assertCleanAndFits(plain, width, `inspector plain ${width}`);
				assertCleanAndFits(themed, width, `inspector themed ${width}`);
				assertThemeParity(themed, plain, `inspector ${width}`);
				assertNoSecrets(plain, `inspector plain ${width}`);
				const text = stripSgr(plain.join(" ")).replace(/[│╭╮╰╯─├┤]/g, " ").replace(/\s+/g, " ");
				for (const control of [
					"p task",
					"t think",
					"o tools",
					"e err",
					"n tool",
					"d details",
					"s steer",
					"K abort",
					"Esc",
				]) {
					assert.ok(text.includes(control), `inspector ${width} clipped control ${control}`);
				}
				assert.match(text, /▸ details/);

				// Keyboard-only controls: expand details, steer, cancel steer, abort, close.
				plainComponent.handleInput?.("d");
				const expanded = plainComponent.render(width);
				assertCleanAndFits(expanded, width, `inspector expanded ${width}`);
				assertNoSecrets(expanded, `inspector expanded ${width}`);
				const expandedText = stripSgr(expanded.join(" ")).replace(/[│╭╮╰╯─├┤]/g, " ").replace(/\s+/g, " ");
				assert.match(expandedText, /d hide/);
				assert.match(expandedText, /recovery: not retryable/);
				plainComponent.handleInput?.("s");
				assert.match(stripSgr(plainComponent.render(width).join(" ")), /Steer>/);
				plainComponent.handleInput?.("\x1b");
				assert.match(stripSgr(plainComponent.render(width).join(" ")).replace(/[│╭╮╰╯─├┤]/g, " ").replace(/\s+/g, " "), /s steer/);
				const beforeAborts = calls.aborts;
				plainComponent.handleInput?.("K");
				assert.equal(calls.aborts, beforeAborts + 1);
			}
			const live = makeInspector(ansiTheme);
			live.handleInput?.("\x1b");
			assert.equal(closed >= 1, true, "Esc closes via keyboard");
			assert.ok(calls.aborts >= 2);
			assert.equal(calls.steers.length, 0, "canceled steer sends nothing");
		});
	} finally {
		ws.cleanup();
	}
});

test("W6-R7 verification/readiness/review/session-cost/recovery/notifications render 32/80 with truthful labels and zero seeded secrets", async () => {
	// W6-R2 verification transparency view: width, no raw output, no false proof.
	for (const name of ["fresh", "cached", "shadowStopped"] as const) {
		for (const width of [32, 80]) {
			const lines = formatVerificationLines(makeFixture(name), { width, redactValues: [SECRETS.sk] });
			assertCleanAndFits(lines, width, `verification ${name} ${width}`);
			const text = lines.join(" ");
			assert.match(text, /fresh:/);
			if (name === "cached") assert.match(text, /cached:/);
			if (name === "shadowStopped") {
				assert.match(text, /simulated-proposed-hit/);
				assert.match(text, /fallback:/);
			}
		}
	}
	const seededVerification = makeFixture("seededSecret", {
		secret: SECRETS.sk,
		urlSecret: SECRETS.url,
		rawMarker: `RAW ${SECRETS.pat}`,
	});
	const vLines = formatVerificationLines(seededVerification, {
		width: 32,
		redactValues: [SECRETS.sk, SECRETS.pat],
	});
	assertCleanAndFits(vLines, 32, "verification seeded 32");
	assertNoSecrets(vLines, "verification seeded");

	// W6-R3 readiness and review findings.
	for (const ready of [true, false]) {
		const report = strictReport(ready);
		const before = JSON.stringify(report);
		for (const width of [32, 80]) {
			const rendered = formatStrictReadinessPresentation(report, { currentCandidate: candidate(), width });
			const lines = rendered.split("\n");
			assertCleanAndFits(lines, width, `readiness ${ready ? "ready" : "not-ready"} ${width}`);
			assertNoSecrets(rendered, `readiness ${ready} ${width}`);
			const text = stripSgr(rendered).replace(/\n/g, " ");
			assert.match(text, ready ? /Strict readiness: READY/ : /Strict readiness: NOT READY/);
			assert.match(text, /Release approval: not approved/);
			assert.match(text, /Default promotion: not granted/);
			assert.match(text, /Next steps \(user-invoked hints only/);
		}
		assert.equal(JSON.stringify(report), before, "readiness render must not mutate report");
	}
	const unavailable = formatStrictReadinessPresentation(null, { width: 32 });
	assertCleanAndFits(unavailable.split("\n"), 32, "readiness unavailable 32");
	assert.match(unavailable.replace(/\n/g, " "), /UNAVAILABLE — not a readiness verdict/);
	const findings = [
		{
			id: "P0-1",
			severity: "P0",
			role: "reviewer",
			status: "open",
			summary: `blocking ${SECRETS.gh} \x1b[2J`,
			evidence: `src/a.ts ${SECRETS.bearer}`,
			revision: "rev-1",
			disposition: "open",
		},
	];
	for (const width of [32, 80]) {
		const rendered = formatReviewFindingsPresentation(findings, { width });
		assertCleanAndFits(rendered.split("\n"), width, `findings ${width}`);
		assertNoSecrets(rendered, `findings ${width}`);
		assert.match(rendered, /BLOCKING/);
		assert.match(rendered, /summary:/);
	}

	// W6-R4 session-cost details/status/footer and W6-R5 recovery/notifications.
	const usage = {
		input: 10,
		output: 4,
		cacheRead: 6,
		cacheWrite: 2,
		totalTokens: 22,
		cost: 0.15,
		turns: 1,
		incomplete: true,
		hasUsage: true,
		warnings: [`warning ${SECRETS.gh}`],
		degraded: [`Authorization: Bearer ${SECRETS.bearer.slice(7)} \x1b[2J`],
	};
	const limits = createUnavailableConfiguredLimits(`read failed api_key=${SECRETS.authFile}`);
	const costParams = {
		mainCost: 0.15,
		mainUsage: usage,
		subagentCost: null,
		subagentUsage: { ...usage, cost: null, runCount: 1, hasLiveRuns: false },
		runCount: 1,
		limits,
	};
	for (const width of [32, 80]) {
		const details = formatSessionCostDetails(costParams, { width });
		assertCleanAndFits(details, width, `session-cost details ${width}`);
		assertNoSecrets(details, `session-cost details ${width}`);
		assert.ok(details.length <= 16, "details stay bounded/truncated at narrow width");
		const fullDetails = formatSessionCostDetails(costParams, { width, maxLines: 60 });
		assertCleanAndFits(fullDetails, width, `session-cost full details ${width}`);
		assertNoSecrets(fullDetails, `session-cost full details ${width}`);
		assert.match(fullDetails.join(" "), /fresh input 10 tokens/);
		assert.match(fullDetails.join(" "), /cache read 6 tokens/);
		if (width === 80) assert.match(fullDetails.join(" "), /status unknown/);
		if (width === 32) assert.match(details.join(" "), /details truncated/);
		const status = formatSessionCostStatus(costParams, { width });
		assertCleanAndFits(status.split("\n"), width, `session-cost status ${width}`);
		assertNoSecrets(status, `session-cost status ${width}`);
		assert.match(status, /Total/);
		const footer = renderSessionCostFooterLines(
			{
				cwd: "/tmp/wave6",
				usage,
				subagentUsage: costParams.subagentUsage,
				subagentCost: null,
				runCount: 1,
				model: { id: "fixed" },
				limits,
			},
			width,
		);
		assertCleanAndFits(footer, width, `session-cost footer ${width}`);
		assertNoSecrets(footer, `session-cost footer ${width}`);
	}
	const recovery = recoveryMessageForRun(makeSeededRun(), { now: NOW });
	assert.ok(recovery);
	const recoveryLines = formatRecoveryDetailLines(recovery, { width: 32 });
	assertCleanAndFits(recoveryLines, 32, "recovery 32");
	assertNoSecrets(recoveryLines, "recovery 32");
	assert.match(recoveryLines.join(" "), /not retried|not retryable/i);
	assert.match(recoveryLines.join(" "), /next:/);

	await withEnv({ PI_HARNESS_ADAPTIVE: "1" }, async () => {
		const view = createNotificationView({ reportSummaryDigestChars: 120, width: 32 });
		const run = makeSeededRun();
		const result = view.formatResultNotification(run);
		assertCleanAndFits(result.content.split("\n"), 32, "result notification 32");
		assertNoSecrets(result, "result notification 32");
		assert.match(result.content, /Task:|Status:|failed/);
		const review = view.formatReviewNotification({ ...run, source: "review-command" });
		assertCleanAndFits(review.text.split("\n"), 32, "review notification 32");
		assertNoSecrets(review, "review notification data 32");
		assert.match(review.text, /Review|Report:/);
	});
});

test("W6-R7 onboarding first task + /session-cost + /onboarding command paths: seeded output/state zero, isolated profile, no network/false proof", async () => {
	const ws = createTempWorkspace();
	try {
		// /onboarding first-task is accessible through the real extension command/completions.
		const host = createOnboardingHost({
			cwd: ws.cwd,
			trusted: true,
			modelRegistry: { getAvailable: () => [] },
			selectAnswers: [
				"Describe a small real task in this repository",
				"Hand off to Pi editor (asks before; nothing auto-sent)",
				FIRST_TASK_RUN_VERIFICATION_OPTION,
				"Exit first task",
			],
			inputAnswers: [`Add greeting ${SECRETS.sk} ${SECRETS.url}`],
			confirmAnswers: [true, true],
		});
		const editorTexts: string[] = [];
		(host.host.ctx.ui as unknown as { setEditorText: (text: string) => void }).setEditorText = (text) =>
			editorTexts.push(text);
		let execCalls = 0;
		writeJson(path.join(ws.cwd, ".pi", "orchestrator.json"), {
			verification: { command: "node verify.mjs", timeoutMs: 20_000, maxOutputBytes: 4_000 },
		});
		onboardingExtension(host.host.pi, {
			agentDir: () => ws.agentDir,
			env: { PI_HARNESS_ADAPTIVE: "1" },
			now: () => new Date("2026-01-01T00:00:00.000Z"),
			firstTaskExec: async () => {
				execCalls += 1;
				return {
					code: 0,
					stdout: `ok ${SECRETS.gh} \x1b[2J clear`,
					stderr: `auth ${SECRETS.authFile} ${SECRETS.bearer}`,
					killed: false,
					truncated: false,
				};
			},
		});
		const onboardingCommand = host.host.commands.get("onboarding") as {
			getArgumentCompletions?: (prefix: string) => { value: string }[] | null;
		};
		assert.ok(
			onboardingCommand?.getArgumentCompletions?.("first")?.some((entry) => entry.value === "first-task"),
			"first-task completion is discoverable",
		);
		await host.host.runCommand("onboarding", "first-task");
		assert.equal(execCalls, 1);
		assert.match(host.confirmCalls[0]!.title, /Hand off first task/);
		assert.match(host.confirmCalls[1]!.title, /Run configured verification/);
		const output = host.host.notifications.map((n) => n.message).join("\n");
		const allOutput = `${output}\n${editorTexts.join("\n")}`;
		assertNoSecrets(allOutput, "first-task output/editor");
		assert.equal(/\x1b/.test(allOutput), false, "first-task display must not carry raw ANSI");
		assert.match(output, /command outcome/i);
		assert.match(output, /configured command outcome only/i);
		assert.doesNotMatch(output, /fresh executed|not cached|no-cache|owning verification: passed/i);
		assert.doesNotMatch(output, /role|delegation|skill/i);
		assert.equal(host.host.messages.length, 0, "no model/provider call or auto-send");
		assert.equal(existsSync(path.join(ws.agentDir, "onboarding.json")), false);
		assert.ok(
			!readdirSync(ws.agentDir).some((file) =>
				readFileSync(path.join(ws.agentDir, file), "utf8").includes(SECRETS.sk),
			),
		);

		// Safe onboarding persistence whitelist: only sanitized draft fields, never raw/seeded data.
		const sanitized = sanitizeDraft({
			...createDefaultDraft(),
			extraSecret: SECRETS.sk,
			roles: { coder: { apiKey: SECRETS.bearer } },
			preferences: { "not.a.preference": SECRETS.pat } as never,
		});
		assertNoSecrets(sanitized, "sanitized onboarding draft");
		updateOnboardingState(
			ws.agentDir,
			(state) => ({
				...state,
				status: "in_progress",
				lastCompletedStep: "scope",
				progress: {
					mode: "quick",
					scope: "global",
					lastStep: "scope",
					lastCompletedStep: "scope",
					draft: sanitized,
				},
			}),
			{ createIfMissing: true, now: new Date("2026-01-01T00:00:00.000Z") },
		);
		const persisted = readOnboardingState(ws.agentDir);
		assert.equal(persisted.exists, true);
		const persistedText = readFileSync(persisted.path, "utf8");
		assertNoSecrets(persistedText, "persisted onboarding state");
		assert.doesNotMatch(persistedText, /extraSecret|apiKey|not\.a\.preference/);
		assert.match(persistedText, /"schemaVersion":\s*1/);

		// First-task helper render surfaces at 32/80 with seeded secrets + control/ANSI input.
		const plan = readFirstTaskVerificationPlan(ws.cwd, { trusted: true });
		const outcome = {
			status: "exited-0" as const,
			exitCode: 0,
			durationMs: 12,
			killed: false,
			truncated: false,
			summary: `summary ${SECRETS.sk} \x1b[2J`,
			output: `line ${SECRETS.gh} \x1b]0;evil\x07\nsecond ${SECRETS.url}`,
			evidence: `evidence ${SECRETS.authFile}`,
		};
		for (const width of [32, 80]) {
			const groups = [
				formatFirstTaskVerificationPlanLines(plan, { width }),
				formatFirstTaskVerificationLines(outcome, { commandSource: plan.source, command: plan.command, width }),
				formatFirstTaskRecoveryLines(outcome, plan, { width }),
				formatFirstTaskStrictReadinessLines(
					{ enabled: true, report: strictReport(true), currentCandidate: candidate() },
					{ width },
				),
				formatFirstTaskProgressLines(
					{ snapshot: { kind: "active", elapsedText: `5s ${SECRETS.sk}`, toolName: `bash ${SECRETS.bearer}` } },
					{ PI_HARNESS_ADAPTIVE: "1" },
					{ width },
				),
			];
			for (const lines of groups) {
				assertCleanAndFits(lines, width, `first-task helper ${width}`);
				assertNoSecrets(lines, `first-task helper ${width}`);
			}
			const verification = stripSgr(groups[1]!.join(" "));
			assert.match(verification, /configured command outcome only/i);
			assert.match(verification, /freshness: unknown/);
			assert.doesNotMatch(verification, /fresh executed|not cached|no-cache/i);
		}

		// Real /session-cost extension command + footer/status at 32/80: seeded degraded read never leaks.
		const costWs = createTempWorkspace();
		try {
			writeJson(path.join(costWs.cwd, ".pi", "orchestrator.json"), {
				version: 1,
				attemptCap: SECRETS.gh,
				delegation: { maxEditLines: 30 },
			});
			await withHarness({ cwd: costWs.cwd }, async (h) => {
				sessionCostExtension(h.pi as never, {
					now: () => 10_000,
					readSubagentCost: async () => ({
						input: 1,
						output: 1,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 2,
						cost: 0.01,
						turns: 1,
						promptTokens: 1,
						cacheHitRate: 0,
						incomplete: true,
						warnings: [`warn ${SECRETS.pat}`],
						degraded: [`read error Authorization: Bearer ${SECRETS.bearer.slice(7)}`],
						runCount: 1,
						hasLiveRuns: false,
					}),
				});
				assert.ok(h.commands.has("session-cost"), "/session-cost command is registered");
				await h.fire("session_start", { reason: "startup" });
				for (const width of [32, 80]) {
					const footer = h.renderFooter(width) ?? [];
					assertCleanAndFits(footer, width, `session-cost footer extension ${width}`);
					assertNoSecrets(footer, `session-cost footer extension ${width}`);
				}
				await h.commands.get("session-cost")!.handler("", h.ctx);
				const notice = h.notifications.map((n) => n.message).join("\n");
				assert.match(notice, /main usage/);
				assert.match(notice, /provider-reported usage\/cost only/);
				assertNoSecrets(notice, "/session-cost notice");
				await h.fire("session_shutdown");
			});
		} finally {
			costWs.cleanup();
		}
	} finally {
		ws.cleanup();
	}
});

test("W6-R7 seeded sentinel zero across RPC stream/persisted stream, no network/telemetry/credential store in new W6 display code", async () => {
	const dir = await mkdtemp(path.join(tmpdir(), "wave6-rpc-privacy-"));
	try {
		const { spawnRpc, spawned } = createFakeRpcSpawner();
		const events: unknown[] = [];
		let settled: Record<string, unknown> | undefined;
		startRpcWorker({
			runId: "run-wave6-privacy",
			runDir: dir,
			command: "pi",
			args: ["--mode", "rpc"],
			cwd: dir,
			env: {},
			initialPrompt: "go",
			spawnRpc,
			onStreamEvent: (event) => events.push(event),
			onSettled: (payload) => {
				settled = payload as unknown as Record<string, unknown>;
			},
		});
		await waitFor(() => spawned.length === 1 && spawned[0]!.child.commands.length >= 1);
		const child = spawned[0]!.child;
		child.emitRecord({
			seq: 1,
			ts: 1001,
			type: "message_update",
			assistantMessageEvent: { type: "text_delta", delta: `Authorization: Bearer ${SECRETS.gh} ` },
		});
		child.emitRecord({
			seq: 2,
			ts: 1002,
			type: "message_update",
			assistantMessageEvent: { type: "text_delta", delta: `token ${SECRETS.pat} api_key=${SECRETS.authFile}` },
		});
		child.emitRecord({
			seq: 3,
			ts: 1003,
			type: "message_end",
			message: { role: "assistant", content: [{ type: "text", text: `remote ${SECRETS.url} ${SECRETS.sk}` }] },
		});
		child.emitRecord({ seq: 4, ts: 1004, type: "agent_settled", aborted: false });
		await waitFor(() => settled !== undefined);
		const streamRaw = await readFile(path.join(dir, "stream.jsonl"), "utf8");
		assertNoSecrets(streamRaw, "rpc stream.jsonl");
		assertNoSecrets(events, "rpc stream events");
		assertNoSecrets(settled, "rpc settled payload");
		assert.match(streamRaw, /\[redacted\]/);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}

	// Static negative guard: no new telemetry/network/credential store in new W6 display code.
	const root = path.resolve(import.meta.dirname, "../../../..");
	const newDisplayFiles = [
		".pi/extensions/orchestrator/provenance.ts",
		".pi/extensions/orchestrator/readiness-presentation.ts",
		".pi/extensions/session-cost/limits.ts",
		".pi/extensions/onboarding/first-task.ts",
		".pi/extensions/subagent/presentation/human-progress.ts",
		".pi/extensions/subagent/presentation/recovery-message.ts",
		".pi/extensions/subagent/presentation/notification-view.ts",
		".pi/extensions/subagent/presentation/redaction.ts",
		"tools/verification-view.mjs",
	];
	for (const rel of newDisplayFiles) {
		const source = readFileSync(path.join(root, rel), "utf8");
		for (const forbidden of [
			"fetch(",
			"XMLHttpRequest",
			"WebSocket",
			"sendBeacon",
			"http.request",
			"https.request",
			"net.connect",
			"anthropic.com",
			"openai.com",
			"telemetry",
			"writeFile",
			"appendFile",
			"createWriteStream",
			"localStorage",
		]) {
			assert.equal(source.includes(forbidden), false, `${rel} must not add ${forbidden}`);
		}
	}
});
