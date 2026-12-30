// Wave 6 R5: read-only recovery messages with explicit native next steps.
//
// These fixtures use synthetic run/recovery records only. They exercise all
// seven failure classifications plus unknown classification, seeded-secret
// redaction, adaptive status/inspector/notification integration, and negative
// safety cases. No retry engine, command execution, network call, real profile,
// or live failure injection is used.

import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";

import type { RunRecord } from "../domain/run.ts";
import { createInspectorComponent } from "../inspector.ts";
import { createNotificationOwner } from "../notifications.ts";
import { humanProgressForRun, MAX_HUMAN_PROGRESS_DETAIL_CHARS, MAX_HUMAN_PROGRESS_DETAIL_LINES } from "../presentation/human-progress.ts";
import { createNotificationView } from "../presentation/notification-view.ts";
import {
	formatRecoveryDetailLines,
	recoveryMessageForRun,
	type RecoveryMessage,
} from "../presentation/recovery-message.ts";
import { runSummary } from "../presentation/run-view.ts";
import {
	classifyWorkerFailure,
	type ParentTakeoverState,
	type WorkerFailureKind,
} from "../recovery.ts";
import { withEnv, withTempAgentDir } from "./helpers.ts";

const NOW = 1_700_000_100_000;
const SECRET_TOKEN = "sk-live-recovery-1234567890abcdef";
const SECRET_GH = "ghp_recovery1234567890abcdefghijklmnopqrstuvwxyz";
const SECRET_URL = "https://alice:supersecret@example.com/repo.git";
const SEEDED_ERROR = [
	`worker failed with ${SECRET_TOKEN}`,
	`Authorization: Bearer ${SECRET_GH}`,
	`remote ${SECRET_URL}`,
	"timer=unknown",
].join("\n");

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

function makeRun(overrides: Partial<RunRecord> = {}): RunRecord {
	const id = overrides.id ?? "11111111-2222-4333-8444-555555555555";
	return {
		id,
		task: "Investigate the failed operation",
		cwd: "/tmp/wave6-recovery-fixture",
		provider: "example",
		model: "fast-model",
		thinking: "medium",
		tmuxSession: `pi-agent-${id}`,
		tmuxTarget: `pi-agent-${id}:0.0`,
		attachCommand: `pi --attach-subagent '${id}'`,
		runDir: `/tmp/wave6-recovery/${id}`,
		resultPath: `/tmp/wave6-recovery/${id}/result.json`,
		trusted: false,
		status: "failed",
		role: "coder",
		createdAt: NOW - 60_000,
		startedAt: NOW - 50_000,
		finishedAt: NOW,
		executionMode: "warn",
		...overrides,
	};
}

const FAILURE_CASES: Array<{
	kind: WorkerFailureKind;
	description: string;
	error: string;
	evidence: Parameters<typeof classifyWorkerFailure>[0];
}> = [
	{
		kind: "launch-unavailable",
		description: "worker unavailable before tools",
		error: `spawn EAGAIN: worker unavailable ${SEEDED_ERROR}`,
		evidence: {
			status: "failed",
			error: `spawn EAGAIN: worker unavailable ${SEEDED_ERROR}`,
			failure: { phase: "startup", launchError: true, sawToolExecution: false },
		},
	},
	{
		kind: "cancelled",
		description: "cancelled by user",
		error: `cancelled by user ${SEEDED_ERROR}`,
		evidence: { status: "cancelled", cancelled: true, error: `cancelled by user ${SEEDED_ERROR}` },
	},
	{
		kind: "authorization-denied",
		description: "denied by authorization",
		error: `permission-denied: approval-denied ${SEEDED_ERROR}`,
		evidence: {
			status: "failed",
			error: `permission-denied: approval-denied ${SEEDED_ERROR}`,
			failure: { authorizationDenied: true },
		},
	},
	{
		kind: "hard-host-block",
		description: "blocked by host protection",
		error: `hard-denied (host/default): host:root-delete blocked ${SEEDED_ERROR}`,
		evidence: {
			status: "failed",
			error: `hard-denied (host/default): host:root-delete blocked ${SEEDED_ERROR}`,
		},
	},
	{
		kind: "policy-stale",
		description: "policy channel stale or disconnected",
		error: `worker-policy-stale: capability execution paused ${SEEDED_ERROR}`,
		evidence: {
			status: "failed",
			error: `worker-policy-stale: capability execution paused ${SEEDED_ERROR}`,
			failure: {
				policyRejection: {
					contractVersion: 2,
					code: "worker-policy-stale",
					source: "worker",
					decidedBy: "default",
					retryable: false,
				},
			},
		},
	},
	{
		kind: "ambiguous-external-mutation",
		description: "external mutation outcome unknown",
		error: `jira_add_comment request timed out after send; outcome ambiguous ${SEEDED_ERROR}`,
		evidence: {
			status: "failed",
			error: `jira_add_comment request timed out after send; outcome ambiguous ${SEEDED_ERROR}`,
			operation: {
				toolId: "jira_add_comment",
				integrationId: "jira",
				operation: "jira_add_comment",
			},
		},
	},
	{
		kind: "nonretryable",
		description: "not classified retryable",
		error: `validation failed: deterministic worker error ${SEEDED_ERROR}`,
		evidence: {
			status: "failed",
			error: `validation failed: deterministic worker error ${SEEDED_ERROR}`,
			failure: { phase: "settled", stopReason: "error", exitCode: 1 },
		},
	},
];

function assertNoSeededSecrets(value: unknown, label: string): void {
	const text = typeof value === "string" ? value : JSON.stringify(value);
	for (const sentinel of [SECRET_TOKEN, SECRET_GH, "supersecret"]) {
		assert.equal(text.includes(sentinel), false, `${label} leaked seeded secret ${sentinel}`);
	}
}

function assertBoundedLines(lines: string[], label: string, maxChars = 240): void {
	for (const line of lines) {
		assert.ok(line.length <= maxChars, `${label} line must be bounded: ${line.length} ${line}`);
	}
}

test("W6-R5 seeded-secret fixtures cover all seven failure categories plus unknown classification", () => {
	for (const entry of FAILURE_CASES) {
		const classification = classifyWorkerFailure(entry.evidence);
		assert.equal(classification.kind, entry.kind, `${entry.description} must classify as ${entry.kind}`);
		const run = makeRun({
			status: entry.kind === "cancelled" ? "cancelled" : "failed",
			error: entry.error,
			recovery: {
				operationId: "op-recovery-1",
				taskId: "task-recovery-1",
				attempt: 2,
				retryLimit: 2,
				classification,
			},
		});
		const before = structuredClone(run);
		const message = recoveryMessageForRun(run, { now: NOW });
		assert.ok(message, `${entry.kind} must produce a recovery message`);
		assert.equal(message.kind, entry.kind);
		assert.equal(message.retryable, entry.kind === "launch-unavailable");
		assert.equal(message.takeoverAllowed, entry.kind === "launch-unavailable");
		assert.equal(message.attempts, 2);
		assert.equal(message.limit, 3);
		assert.equal(message.attemptsText, "2/3");
		if (entry.kind === "launch-unavailable") {
			assert.match(message.retryState, /bounded retry|retry scheduled/i);
			assert.equal(message.retryable, true);
		} else {
			assert.match(message.retryState, /not retried/i);
			assert.equal(message.retryable, false);
			assert.doesNotMatch(message.retryState, /retry scheduled/i);
		}
		const lines = formatRecoveryDetailLines(message);
		assert.ok(lines.length <= 4, "recovery detail is compact");
		assertBoundedLines(lines, entry.kind);
		assertNoSeededSecrets(message, `${entry.kind} message`);
		assertNoSeededSecrets(lines, `${entry.kind} detail`);
		assert.deepEqual(run, before, "read-only recovery projection must not mutate the run record");
	}

	// Unknown classification: no classification was produced by the recovery owner.
	const unknownRun = makeRun({ status: "failed", error: SEEDED_ERROR, recovery: undefined });
	const unknown = recoveryMessageForRun(unknownRun, { now: NOW });
	assert.ok(unknown);
	assert.equal(unknown.kind, "unknown");
	assert.equal(unknown.retryable, false);
	assert.equal(unknown.takeoverAllowed, false);
	assert.match(unknown.label, /unknown/i);
	assert.match(unknown.retryState, /not retried|unknown/i);
	assert.equal(unknown.attempts, null);
	assert.equal(unknown.limit, null);
	assert.equal(unknown.attemptsText, "unknown");
	const unknownLines = formatRecoveryDetailLines(unknown);
	assertBoundedLines(unknownLines, "unknown");
	assertNoSeededSecrets(unknown, "unknown message");
	assertNoSeededSecrets(unknownLines, "unknown detail");
	assert.doesNotMatch(unknownLines.join("\n"), /^recovery:.*\b(?:completed|ready|passed)\b/im);

	// A forged retryable flag on a non-launch classification is never promoted.
	for (const kind of ["cancelled", "authorization-denied", "hard-host-block", "policy-stale", "nonretryable", "ambiguous-external-mutation"] as const) {
		const base = classifyWorkerFailure(FAILURE_CASES.find((entry) => entry.kind === kind)!.evidence);
		const forged = { ...base, retryable: true, takeoverAllowed: true };
		const message = recoveryMessageForRun(
			makeRun({
				status: kind === "cancelled" ? "cancelled" : "failed",
				error: SEEDED_ERROR,
				recovery: {
					operationId: "op-forged",
					taskId: "task-forged",
					attempt: 1,
					retryLimit: 2,
					classification: forged,
				},
			}),
		);
		assert.ok(message);
		assert.equal(message.retryable, false, `${kind} must never become retryable`);
		assert.equal(message.takeoverAllowed, false, `${kind} must never allow takeover`);
		assert.match(message.retryState, /not retried/i);
	}

	// Forged invalid classification kind stays unknown, never success.
	const invalid = recoveryMessageForRun(
		makeRun({
			status: "failed",
			recovery: {
				operationId: "op-invalid",
				taskId: "task-invalid",
				attempt: 1,
				retryLimit: 1,
				classification: { ...classifyWorkerFailure(FAILURE_CASES[0]!.evidence), kind: "made-up" as never },
			},
		}),
	);
	assert.ok(invalid);
	assert.equal(invalid.kind, "unknown");
	assert.equal(invalid.retryable, false);
});

test("W6-R5 takeover is explicit-consent only and every outcome has bounded native hints", () => {
	const classification = classifyWorkerFailure(FAILURE_CASES[0]!.evidence);
	const takeoverStates: Array<{ state: ParentTakeoverState; pattern: RegExp; awaiting: boolean }> = [
		{
			state: { status: "offered", idempotencyKey: "takeover:op", at: NOW, reason: `offered ${SECRET_TOKEN}` },
			pattern: /awaiting.*consent/i,
			awaiting: true,
		},
		{
			state: { status: "denied", idempotencyKey: "takeover:op", at: NOW, reason: `denied ${SECRET_GH}` },
			pattern: /denied/i,
			awaiting: false,
		},
		{
			state: { status: "approved", idempotencyKey: "takeover:op", at: NOW, output: `approved ${SECRET_URL}` },
			pattern: /approved.*pending/i,
			awaiting: false,
		},
		{
			state: { status: "executed", idempotencyKey: "takeover:op", at: NOW, output: `executed ${SECRET_TOKEN}` },
			pattern: /executed/i,
			awaiting: false,
		},
		{
			state: { status: "failed", idempotencyKey: "takeover:op", at: NOW, reason: `failed ${SECRET_GH}` },
			pattern: /failed/i,
			awaiting: false,
		},
	];
	for (const scenario of takeoverStates) {
		const message = recoveryMessageForRun(
			makeRun({
				status: "failed",
				error: SEEDED_ERROR,
				recovery: {
					operationId: "op-consent",
					taskId: "task-consent",
					attempt: 3,
					retryLimit: 2,
					classification,
					takeover: scenario.state,
				},
			}),
		);
		assert.ok(message);
		assert.match(message.retryState, scenario.pattern);
		assert.equal(message.awaitingConsent, scenario.awaiting);
		const lines = formatRecoveryDetailLines(message);
		assertBoundedLines(lines, `takeover-${scenario.state.status}`);
		assertNoSeededSecrets(message, `takeover-${scenario.state.status}`);
		assertNoSeededSecrets(lines, `takeover-${scenario.state.status}`);
	}

	// Exhausted retryable bound without an offered prompt still says consent is required.
	const exhausted = recoveryMessageForRun(
		makeRun({
			status: "failed",
			error: SEEDED_ERROR,
			recovery: {
				operationId: "op-exhausted",
				taskId: "task-exhausted",
				attempt: 3,
				retryLimit: 2,
				classification,
			},
		}),
	);
	assert.ok(exhausted);
	assert.match(exhausted.retryState, /bound exhausted.*explicit user consent/i);
	assert.equal(exhausted.awaitingConsent, true);

	// Non-retryable categories stop without prompting for takeover.
	for (const entry of FAILURE_CASES.filter((candidate) => candidate.kind !== "launch-unavailable")) {
		const message = recoveryMessageForRun(
			makeRun({
				status: entry.kind === "cancelled" ? "cancelled" : "failed",
				error: entry.error,
				recovery: {
					operationId: "op-stop",
					taskId: "task-stop",
					attempt: 1,
					retryLimit: 2,
					classification: classifyWorkerFailure(entry.evidence),
				},
			}),
		);
		assert.ok(message);
		assert.equal(message.awaitingConsent, false);
		assert.doesNotMatch(message.retryState, /awaiting.*consent|retry scheduled/i);
	}

	// Status-only outcomes render plain categories and actionable native hints.
	const interrupted = recoveryMessageForRun(makeRun({ status: "interrupted", error: undefined }));
	const stalled = recoveryMessageForRun(makeRun({ status: "running", activity: { phase: "active", sequence: 1, updatedAt: NOW } }), {
		kind: "stalled",
	});
	const blocked = recoveryMessageForRun(makeRun({ status: "failed", error: `review blocked ${SECRET_TOKEN}` }), {
		kind: "blocked",
		gateBlocked: true,
	});
	const unavailable = recoveryMessageForRun(makeRun({ status: "failed", error: "service unavailable" }), {
		kind: "unavailable",
	});
	for (const [label, message] of [
		["interrupted", interrupted],
		["stalled", stalled],
		["blocked", blocked],
		["unavailable", unavailable],
	] as const) {
		assert.ok(message, `${label} must produce a recovery message`);
		assert.ok(message.label.length > 0);
		assert.ok(message.cause.length > 0);
		assert.ok(message.remedy.length > 0);
		const lines = formatRecoveryDetailLines(message);
		assertBoundedLines(lines, label);
		assertNoSeededSecrets(message, label);
		assertNoSeededSecrets(lines, label);
	}

	// All required native commands appear as user-invoked hints across categories.
	const allMessages: Array<RecoveryMessage | null> = [
		recoveryMessageForRun(
			makeRun({
				status: "failed",
				recovery: {
					operationId: "op-hints",
					taskId: "task-hints",
					attempt: 1,
					retryLimit: 2,
					classification,
				},
			}),
		),
		recoveryMessageForRun(makeRun({ status: "cancelled", error: undefined })),
		interrupted,
		stalled,
		blocked,
		unavailable,
		recoveryMessageForRun(makeRun({ status: "failed", error: SEEDED_ERROR })),
		...FAILURE_CASES.map((entry) =>
			recoveryMessageForRun(
				makeRun({
					status: entry.kind === "cancelled" ? "cancelled" : "failed",
					recovery: {
						operationId: "op-hints",
						taskId: "task-hints",
						attempt: 1,
						retryLimit: 2,
						classification: classifyWorkerFailure(entry.evidence),
					},
				}),
			),
		),
	];
	const hints = allMessages.flatMap((message) => message?.hints ?? []);
	const hintText = hints.join("\n");
	for (const required of [
		"subagent_status",
		"subagent_wait",
		"subagent_cancel",
		"subagent_interrupt",
		"subagent_resume",
		"subagent_clean",
		"inspector",
		"/checkpoint",
		"/undo",
		"/gate",
		"/gate --json",
		"/gate override <reason>",
		"/gate override --accept-findings <ids> -- <reason>",
		"/onboarding doctor",
		"/onboarding status",
	]) {
		assert.ok(hintText.includes(required), `missing native hint: ${required}`);
	}
	const blockedLines = formatRecoveryDetailLines(blocked!);
	assert.ok(blockedLines.join("\n").includes("/gate override --accept-findings <ids> -- <reason>"));
	assert.ok(blockedLines.join("\n").includes("/gate override <reason>"));
	assertBoundedLines(blockedLines, "blocked hints");

	// Safety: security/policy/cancelled outcomes never suggest bypassing via gate override.
	for (const forbidden of ["hard-host-block", "authorization-denied", "policy-stale", "cancelled"] as const) {
		const entry = FAILURE_CASES.find((candidate) => candidate.kind === forbidden)!;
		const message = recoveryMessageForRun(
			makeRun({
				status: forbidden === "cancelled" ? "cancelled" : "failed",
				recovery: {
					operationId: "op-safety",
					taskId: "task-safety",
					attempt: 1,
					retryLimit: 2,
					classification: classifyWorkerFailure(entry.evidence),
				},
			}),
		);
		assert.ok(message);
		assert.equal(message.hints.some((hint) => /gate override/i.test(hint)), false, `${forbidden} must not suggest gate override`);
		assert.equal(message.hints.some((hint) => /drift|bypass/i.test(hint)), false);
	}
});

test("W6-R5 forged takeover objects are clamped off when takeover is not allowed", () => {
	for (const kind of ["cancelled", "authorization-denied", "hard-host-block", "policy-stale", "nonretryable", "ambiguous-external-mutation"] as const) {
		const base = classifyWorkerFailure(FAILURE_CASES.find((entry) => entry.kind === kind)!.evidence);
		const forged = { ...base, retryable: true, takeoverAllowed: true };
		for (const status of ["offered", "approved", "executed"] as const) {
			const message = recoveryMessageForRun(
				makeRun({
					status: kind === "cancelled" ? "cancelled" : "failed",
					error: SEEDED_ERROR,
					recovery: {
						operationId: "op-forged-takeover",
						taskId: "task-forged-takeover",
						attempt: 3,
						retryLimit: 2,
						classification: forged,
						takeover: {
							status,
							idempotencyKey: `takeover:forged-${kind}-${status}`,
							at: NOW,
							reason: `forged ${SECRET_TOKEN}`,
							output: `forged ${SECRET_GH}`,
						},
					},
				}),
			);
			assert.ok(message);
			assert.equal(message.retryable, false, `${kind}/${status} must never become retryable`);
			assert.equal(message.takeoverAllowed, false, `${kind}/${status} must never allow takeover`);
			assert.equal(message.awaitingConsent, false, `${kind}/${status} must not await consent`);
			assert.equal(message.consent, null, `${kind}/${status} forged takeover must not be rendered as owner consent`);
			assert.doesNotMatch(message.retryState, /awaiting user consent|parent takeover (?:approved|executed)/i);
			const lines = formatRecoveryDetailLines(message).join("\n");
			assert.doesNotMatch(lines, /awaiting user consent|parent takeover (?:approved|executed)/i);
			assertNoSeededSecrets(message, `forged takeover ${kind}/${status}`);
		}
	}

	// A retryable launch-unavailable classification with takeoverAllowed=false still clamps takeover.
	const launch = classifyWorkerFailure(FAILURE_CASES[0]!.evidence);
	const clamped = recoveryMessageForRun(
		makeRun({
			status: "failed",
			error: SEEDED_ERROR,
			recovery: {
				operationId: "op-forged-clamped",
				taskId: "task-forged-clamped",
				attempt: 3,
				retryLimit: 2,
				classification: { ...launch, takeoverAllowed: false },
				takeover: { status: "offered", idempotencyKey: "takeover:clamped", at: NOW },
			},
		}),
	);
	assert.ok(clamped);
	assert.equal(clamped.takeoverAllowed, false);
	assert.equal(clamped.awaitingConsent, false);
	assert.equal(clamped.consent, null);
	assert.doesNotMatch(clamped.retryState, /awaiting user consent/i);
});

test("W6-R5 stricter classification is not hidden by a softer status", () => {
	const stricterKinds = [
		"hard-host-block",
		"authorization-denied",
		"policy-stale",
		"nonretryable",
		"ambiguous-external-mutation",
	] as const;
	for (const status of ["interrupted", "cancelled", "stalled", "blocked", "unavailable"] as const) {
		for (const kind of stricterKinds) {
			const classification = classifyWorkerFailure(FAILURE_CASES.find((entry) => entry.kind === kind)!.evidence);
			const run = makeRun({
				status: status === "cancelled" ? "cancelled" : "failed",
				error: SEEDED_ERROR,
				recovery: {
					operationId: "op-status-conflict",
					taskId: "task-status-conflict",
					attempt: 1,
					retryLimit: 2,
					classification,
				},
			});
			const message = recoveryMessageForRun(run, { kind: status });
			assert.ok(message);
			assert.equal(message.kind, kind, `${status} status must not hide ${kind} classification`);
			assert.equal(message.retryable, false);
			assert.equal(message.takeoverAllowed, false);
			assert.equal(message.hints.some((hint) => /subagent_resume/.test(hint)), false, `${status}/${kind} must not suggest resume`);
		}
	}

	// A softer/retryable classification must not override a concrete non-retryable status.
	const launch = classifyWorkerFailure(FAILURE_CASES[0]!.evidence);
	for (const status of ["interrupted", "cancelled"] as const) {
		const message = recoveryMessageForRun(
			makeRun({
				status: status === "cancelled" ? "cancelled" : "interrupted",
				error: SEEDED_ERROR,
				recovery: {
					operationId: "op-status-wins",
					taskId: "task-status-wins",
					attempt: 1,
					retryLimit: 2,
					classification: launch,
				},
			}),
		);
		assert.ok(message);
		assert.equal(message.kind, status);
		assert.equal(message.retryable, false);
		assert.equal(message.takeoverAllowed, false);
		assert.doesNotMatch(message.retryState, /retry scheduled|awaiting user consent/i);
	}

	// Status-only interrupted work keeps its valid owner state and native resume hint.
	const statusOnly = recoveryMessageForRun(makeRun({ status: "interrupted" }), { kind: "interrupted" });
	assert.ok(statusOnly);
	assert.equal(statusOnly.kind, "interrupted");
	assert.equal(statusOnly.hints.some((hint) => /subagent_resume/.test(hint)), true);

	// The adaptive progress consumer passes the status kind and must still show the stricter classification.
	const progress = humanProgressForRun(
		makeRun({
			status: "interrupted",
			error: SEEDED_ERROR,
			recovery: {
				operationId: "op-progress-conflict",
				taskId: "task-progress-conflict",
				attempt: 1,
				retryLimit: 2,
				classification: classifyWorkerFailure(FAILURE_CASES.find((entry) => entry.kind === "hard-host-block")!.evidence),
			},
		}),
	);
	assert.equal(progress.recovery?.kind, "hard-host-block");
	assert.equal(progress.details.join("\n").includes("subagent_resume"), false);
});

test("W6-R5 recovery provenance reports unknown freshness for unobserved classifications", () => {
	for (const entry of FAILURE_CASES) {
		const classification = classifyWorkerFailure(entry.evidence);
		const message = recoveryMessageForRun(
			makeRun({
				status: entry.kind === "cancelled" ? "cancelled" : "failed",
				error: entry.error,
				report: {
					artifactPath: "/tmp/wave6-recovery/report.md",
					artifactBytes: 100,
					head: "",
					truncated: false,
					status: "failed",
					summary: "",
					revision: "rev-freshness-1",
				},
				recovery: {
					operationId: "op-freshness",
					taskId: "task-freshness",
					attempt: 1,
					retryLimit: 2,
					classification,
				},
			}),
		);
		assert.ok(message);
		assert.equal(message.provenance.source, "WorkerFailureClassification");
		assert.equal(message.provenance.revision, "rev-freshness-1");
		assert.equal(message.provenance.freshness, "unknown", `${entry.kind} supplied classification was not re-observed`);
		const lines = formatRecoveryDetailLines(message).join("\n");
		assert.doesNotMatch(lines, /freshness[:\s]+fresh/i);
		assert.doesNotMatch(JSON.stringify(message), /"freshness":"fresh"/);
	}
});

test("W6-R5 adaptive status, inspector, and notifications show bounded redacted recovery with native next steps", async () => {
	await withTempAgentDir(async (agentDir) => {
		const repo = await mkdtemp(path.join(tmpdir(), "wave6-recovery-repo-"));
		try {
			const runId = "99999999-2222-4333-8444-555555555555";
			const runDir = path.join(repo, runId);
			const run = makeRun({
				id: runId,
				runDir,
				resultPath: path.join(runDir, "result.json"),
				task: `Recover failed change with ${SECRET_TOKEN}`,
				status: "failed",
				error: SEEDED_ERROR,
				report: {
					artifactPath: path.join(runDir, "report.md"),
					artifactBytes: 100,
					head: `RAW ${SECRET_TOKEN}`,
					truncated: false,
					status: "failed",
					summary: `summary ${SECRET_URL}`,
					revision: "rev-recovery-9",
				},
				recovery: {
					operationId: "op-adaptive",
					taskId: "task-adaptive",
					attempt: 3,
					retryLimit: 2,
					classification: classifyWorkerFailure(FAILURE_CASES[0]!.evidence),
					takeover: {
						status: "offered",
						idempotencyKey: "takeover:op-adaptive",
						at: NOW,
					},
				},
			});
			const before = structuredClone(run);

			const makeOwner = (messages: Array<Record<string, unknown>>, appended: Array<{ customType: string; data: unknown }>) =>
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
				// Legacy surfaces stay unchanged: no new recovery block is injected.
				const legacyRun = makeRun({
					id: "77777777-2222-4333-8444-555555555555",
					status: "failed",
					error: "legacy failure",
				});
				const legacySummary = runSummary(legacyRun);
				assert.equal(/^  recovery:/m.test(legacySummary), false);
				assert.match(legacySummary, /Error: legacy failure/);
				const legacyMessages: Array<Record<string, unknown>> = [];
				const legacyAppended: Array<{ customType: string; data: unknown }> = [];
				await createNotificationOwner({
					pi: {} as never,
					notifyOnCompletion: true,
					getRuns: () => ({
						get: (id: string) => (id === legacyRun.id ? legacyRun : undefined),
						values: () => [legacyRun][Symbol.iterator](),
					}),
					persist: async () => undefined,
					refreshStatusWidget: () => undefined,
					isShuttingDown: () => false,
					isWaitComplete: () => true,
					getSessionContext: () => undefined,
					sanitizeText: (value: string) => value,
					notificationView: createNotificationView({ reportSummaryDigestChars: 120 }),
					sendMessage: (message: Record<string, unknown>) => {
						legacyMessages.push(message);
						return undefined;
					},
					appendEntry: (customType: string, data: unknown) => {
						legacyAppended.push({ customType, data });
					},
				}).notifyCompletion(legacyRun);
				assert.match(String(legacyMessages[0]?.content), /Subagent .* failed\./);
				assert.match(String(legacyMessages[0]?.content), /Status: failed/);
				assert.equal(/^Recovery:/m.test(String(legacyMessages[0]?.content)), false);
			});

			await withEnv({ PI_HARNESS_ADAPTIVE: "1" }, async () => {
				const progress = humanProgressForRun(run, { now: NOW });
				assert.ok(progress.recovery, "adaptive progress carries the read-only recovery projection");
				assert.ok(progress.details.length <= MAX_HUMAN_PROGRESS_DETAIL_LINES);
				assertBoundedLines(progress.details, "human progress", MAX_HUMAN_PROGRESS_DETAIL_CHARS);
				const progressText = progress.details.join("\n");
				assert.match(progressText, /recovery: worker unavailable/i);
				assert.match(progressText, /awaiting.*consent/i);
				assert.match(progressText, /attempts 3\/3/);
				assert.match(progressText, /next: .*subagent_status/);
				assert.match(progressText, /cause:/);
				assert.match(progressText, /remedy:/);
				assert.match(progressText, /attach:/);
				assert.equal(progressText.includes("RAW "), false);
				assertNoSeededSecrets(progress, "adaptive human progress");
				assertNoSeededSecrets(progressText, "adaptive human progress text");

				const summary = runSummary(run);
				assert.match(summary, /^  recovery: worker unavailable/im);
				assert.match(summary, /^  next: .*subagent_status/im);
				assert.match(summary, /awaiting.*consent/i);
				assert.match(summary, /attempts 3\/3/);
				assert.match(summary, /cause:/);
				assert.match(summary, /remedy:/);
				assertNoSeededSecrets(summary, "adaptive summary");
				for (const line of summary.split("\n")) {
					assert.ok(line.length <= 360, `status summary line stays bounded: ${line.length}`);
				}

				const component = createInspectorComponent({
					tui: { terminal: { rows: 40, columns: 120 }, requestRender: () => undefined } as never,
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
				assert.match(collapsed, /p task · t think · o tools · e err · n tool · d details/);
				assertNoSeededSecrets(collapsed, "collapsed inspector");
				component.handleInput?.("d");
				const expanded = component.render(140).join("\n");
				assert.match(expanded, /recovery: worker unavailable/i);
				assert.match(expanded, /awaiting.*consent/i);
				assert.match(expanded, /next: .*subagent_status/);
				assert.match(expanded, /error:/);
				assert.match(expanded, /remedy:/);
				assert.match(expanded, /attach:/);
				assert.match(expanded, /p task · t think · o tools · e err · n tool · d hide/);
				assertNoSeededSecrets(expanded, "expanded inspector");
				const narrow = component.render(32);
				for (const line of narrow) {
					assert.ok(visibleWidth(line) <= 32, `narrow inspector line must fit: ${visibleWidth(line)}`);
					assertNoSeededSecrets(line, "narrow inspector");
				}

				const messages: Array<Record<string, unknown>> = [];
				const appended: Array<{ customType: string; data: unknown }> = [];
				await makeOwner(messages, appended).notifyCompletion(run);
				const content = String(messages[0]?.content);
				assert.match(content, /Recovery: worker unavailable/i);
				assert.match(content, /awaiting.*consent/i);
				assert.match(content, /attempts 3\/3/);
				assert.match(content, /Next: .*subagent_status/);
				assert.match(content, /remedy:/i);
				assert.match(content, /Collect the result with subagent_status/);
				assertNoSeededSecrets(content, "adaptive notification");
				assertNoSeededSecrets(messages[0], "adaptive notification details");
				for (const line of content.split("\n")) {
					assert.ok(line.length <= 360, `notification line stays bounded: ${line.length}`);
				}

				const reviewRun = makeRun({
					id: "88888888-2222-4333-8444-555555555555",
					source: "review-command",
					status: "failed",
					error: SEEDED_ERROR,
					recovery: run.recovery,
				});
				const reviewMessages: Array<Record<string, unknown>> = [];
				const reviewAppended: Array<{ customType: string; data: unknown }> = [];
				const reviewOwner = createNotificationOwner({
					pi: {} as never,
					notifyOnCompletion: true,
					getRuns: () => ({
						get: (id: string) => (id === reviewRun.id ? reviewRun : undefined),
						values: () => [reviewRun][Symbol.iterator](),
					}),
					persist: async () => undefined,
					refreshStatusWidget: () => undefined,
					isShuttingDown: () => false,
					isWaitComplete: () => true,
					getSessionContext: () => undefined,
					sanitizeText: (value: string) => value,
					notificationView: createNotificationView({ reportSummaryDigestChars: 120 }),
					sendMessage: (message: Record<string, unknown>) => {
						reviewMessages.push(message);
						return undefined;
					},
					appendEntry: (customType: string, data: unknown) => {
						reviewAppended.push({ customType, data });
					},
				});
				await reviewOwner.notifyCompletion(reviewRun);
				assert.equal(reviewMessages.length, 0);
				assert.equal(reviewAppended.length, 1);
				const reviewText = String((reviewAppended[0]?.data as Record<string, unknown>).content);
				assert.match(reviewText, /Recovery: worker unavailable/i);
				assert.match(reviewText, /Next: .*subagent_status/);
				assertNoSeededSecrets(reviewAppended, "adaptive review notification");
			});

			const { deliveryState: actualDelivery, ...actualRun } = run;
			const { deliveryState: expectedDelivery, ...expectedRun } = before;
			assert.equal(actualDelivery, "consumed", "notification owner keeps its existing delivery-claim behavior");
			assert.equal(expectedDelivery, undefined);
			assert.deepEqual(actualRun, expectedRun, "presentation must not mutate the run record beyond delivery claims");
			const agentEntries = await readFile(path.join(agentDir, "runs.json"), "utf8").catch(() => "");
			assert.equal(agentEntries.includes(SECRET_TOKEN), false);
		} finally {
			await rm(repo, { recursive: true, force: true });
		}
	});
});

test("W6-R5 recovery presentation is inert: no command execution, retry policy, or store writes", async () => {
	const source = await readFile(
		new URL("../presentation/recovery-message.ts", import.meta.url),
		"utf8",
	);
	const notificationViewSource = await readFile(
		new URL("../presentation/notification-view.ts", import.meta.url),
		"utf8",
	);
	for (const [name, text] of [
		["recovery-message.ts", source],
		["notification-view.ts", notificationViewSource],
	] as const) {
		assert.doesNotMatch(text, /from\s+["']node:(?:child_process|fs|net|http|https)["']/, `${name} must not import I/O or execution modules`);
		assert.doesNotMatch(text, /\b(?:execFile|spawn|execSync|fetch)\s*\(/, `${name} must not execute commands or network calls`);
		assert.doesNotMatch(text, /\bwriteFile|appendFile|mkdir\b/, `${name} must not write stores`);
	}
	assert.doesNotMatch(source, /classifyWorkerFailure|launchStandaloneRecoveryAttempt|offerParentTakeover/, "presentation consumes classification/state instead of re-running recovery policy");
	assert.match(source, /projectHints/, "hints are sanitized as plain data");
});
