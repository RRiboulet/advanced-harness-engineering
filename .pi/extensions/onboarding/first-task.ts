/**
 * Guided real first task (ONB-03, Wave 6 R6).
 *
 * Session-only guided entry, not a workflow engine or store. It asks the user
 * for one small real task in their own repository, offers plain review/edit/
 * editor handoff through existing Pi controls, and runs only the project's
 * configured verification command after explicit consent. Consent is bound to
 * the exact trusted working directory and command/config and rechecked after
 * the confirmation await. It never auto-sends a model request, edits files,
 * writes onboarding state/config, or retries automatically. Command results
 * are reported as command outcomes only: exit code 0 does not prove freshness,
 * cache bypass, or task completion. Cross-extension imports use the documented
 * `../orchestrator/events.ts` boundary only.
 */

import type { ExecResult, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import {
	boundDisplayText,
	formatProvenance,
	projectReadiness,
	readGateConfig,
	redactSecrets,
	wrapDisplayLines,
} from "../orchestrator/events.ts";

export const FIRST_TASK_OWNER = "onboarding.first-task";
export const FIRST_TASK_LINE_CHARS = 240;
export const FIRST_TASK_TASK_CHARS = 600;
export const FIRST_TASK_EXAMPLE_TASK =
	"Add one short sentence to README.md explaining how to run the project's existing verification command.";
export const FIRST_TASK_EXAMPLE_NOTICE =
	"Labeled safe example only: this does not satisfy ONB-03 (the guided real task in your own repository). Its result still reports only a configured command outcome.";

export const FIRST_TASK_INITIAL_OPTIONS = [
	"Describe a small real task in this repository",
	"Use labeled example task (does not satisfy ONB-03)",
	"Review verification setup (read-only)",
	"Exit first task",
] as const;

export const FIRST_TASK_RUN_VERIFICATION_OPTION =
	"Run configured verification (asks before; outcome only)";

export const FIRST_TASK_ACTION_OPTIONS = [
	"Review task and plain path",
	"Edit task",
	"Hand off to Pi editor (asks before; nothing auto-sent)",
	FIRST_TASK_RUN_VERIFICATION_OPTION,
	"Show recovery next steps",
	"Exit first task",
] as const;

export const FIRST_TASK_PLAIN_PATH_LINES = [
	"Plain path: choose one small change in this repository, hand it to Pi in the editor, review the diff, run the project's configured verification command, then recover or review if needed.",
	"Nothing is sent, edited, or executed until you choose it. A configured command's exit outcome is reported as a command outcome only (not proof of freshness, cache bypass, or task completion). Task text and results stay in this session and are never written to onboarding.json or any task store.",
];

export type FirstTaskSource = "user" | "example";

export type FirstTaskCommandStatus = "exited-0" | "failed" | "timed-out" | "truncated" | "unavailable";

export interface FirstTaskSessionResult {
	source: FirstTaskSource | null;
	/** Never true from a configured command outcome alone; freshness/completion evidence is not provided here. */
	verified: boolean;
	verificationStatus: FirstTaskCommandStatus | "not-run";
	satisfiesOnb03: boolean;
	persisted: false;
}

export type FirstTaskVerificationPlanStatus =
	| "available"
	| "not-configured"
	| "untrusted"
	| "unsafe"
	| "unavailable";

export interface FirstTaskVerificationPlan {
	status: FirstTaskVerificationPlanStatus;
	owner: "orchestrator.gate-config";
	source: string;
	command?: string;
	timeoutMs?: number;
	maxOutputBytes?: number;
	successPattern?: string | null;
	warnings: string[];
	message: string;
}

export interface FirstTaskVerificationOutcome {
	status: FirstTaskCommandStatus;
	exitCode: number | null;
	durationMs: number;
	killed: boolean;
	truncated: boolean;
	summary: string;
	output: string;
	/** Evidence beyond the exit code, or null when the owning plan/run did not provide it. */
	evidence: string | null;
}

export interface FirstTaskProgressInput {
	snapshot: {
		kind?: string;
		elapsedText?: string;
		activeScope?: string | null;
		toolName?: string | null;
		statusLabel?: string | null;
	};
	run?: unknown;
}

export interface FirstTaskProgress {
	kind: string;
	label: string;
	headline: string;
	short: boolean;
	delegated: boolean;
	details: string[];
	truncated: boolean;
}

export interface FirstTaskStrictReadinessInput {
	enabled?: boolean;
	report?: unknown;
	currentCandidate?: unknown;
}

export interface FirstTaskExecOptions {
	cwd?: string;
	timeout?: number;
	maxBuffer?: number;
	signal?: AbortSignal;
}

export type FirstTaskExec = (
	command: string,
	args: string[],
	options?: FirstTaskExecOptions,
) => Promise<ExecResult>;

export interface FirstTaskDeps {
	env?: NodeJS.ProcessEnv;
	now?: () => Date;
	agentDir?: () => string;
	firstTaskExec?: FirstTaskExec;
	firstTaskProgress?: FirstTaskProgressInput;
	firstTaskStrictReadiness?: FirstTaskStrictReadinessInput;
}

function bound(line: string, maxChars = FIRST_TASK_LINE_CHARS): string {
	return boundDisplayText(line, maxChars);
}

function fittedLines(lines: string[], width: number | undefined): string[] {
	return typeof width === "number" && Number.isFinite(width) ? wrapDisplayLines(lines, width) : lines;
}

function notify(ctx: ExtensionContext, message: string, type: "info" | "warning" | "error" = "info"): void {
	try {
		if (ctx.ui && typeof ctx.ui.notify === "function") {
			ctx.ui.notify(message, type);
			return;
		}
	} catch {
		// fall through to console
	}
	console.log(message);
}

function isTrusted(ctx: ExtensionContext): boolean {
	try {
		return typeof ctx.isProjectTrusted === "function" ? Boolean(ctx.isProjectTrusted()) : false;
	} catch {
		return false;
	}
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export interface FirstTaskExactDisplayCheck {
	ok: boolean;
	display?: string;
	reason?: string;
}

function assessExactDisplayText(raw: unknown, maxChars: number, label: string): FirstTaskExactDisplayCheck {
	if (typeof raw !== "string" || raw.length === 0) {
		return { ok: false, reason: `${label} is empty` };
	}
	if (/[\u0000-\u001f\u007f-\u009f]/.test(raw)) {
		return { ok: false, reason: `${label} contains control characters` };
	}
	if (raw.trim() !== raw) {
		return { ok: false, reason: `${label} has leading or trailing whitespace that display would trim` };
	}
	if (/\s{2,}/.test(raw)) {
		return { ok: false, reason: `${label} contains repeated whitespace that display would normalize` };
	}
	if (redactSecrets(raw) !== raw) {
		return { ok: false, reason: `${label} contains a value that display would redact` };
	}
	const display = boundDisplayText(raw, maxChars);
	if (display !== raw) {
		if (raw.length > maxChars) {
			return { ok: false, reason: `${label} is longer than ${maxChars} characters and display would truncate it` };
		}
		return { ok: false, reason: `${label} cannot be shown completely and exactly (display would redact or normalize it)` };
	}
	return { ok: true, display };
}

/**
 * Whether a configured verification command can be shown completely and
 * exactly at the consent prompt. Truncated, redacted, normalized, control-char
 * or otherwise reformatted commands are declined rather than executed.
 */
export function assessFirstTaskCommandDisplay(
	command: string,
	maxChars = FIRST_TASK_LINE_CHARS,
): FirstTaskExactDisplayCheck {
	return assessExactDisplayText(command, maxChars, "verification command");
}

/** Bound and redact task text for display/editor handoff. Memory only. */
export function sanitizeFirstTaskText(raw: string, maxChars = FIRST_TASK_TASK_CHARS): string {
	const normalized = String(raw ?? "")
		.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, " ")
		.replace(/\s+/g, " ")
		.trim();
	return bound(normalized, Math.max(1, Math.trunc(maxChars)));
}

/** Plain handoff prompt for the existing Pi editor control; never auto-sent. */
export function buildFirstTaskHandoffPrompt(taskText: string): string {
	const safeTask = sanitizeFirstTaskText(taskText);
	return [
		"Work on one small task in this repository:",
		safeTask || "(task text is empty; describe one small change first)",
		"First inspect the relevant files, then make the smallest change that completes the task.",
		"Run the repository's configured verification command before reporting back.",
		"Do not commit, push, or change configuration unless I explicitly ask.",
		"When done, report what changed and the exact command result; an exit code alone does not prove freshness or completion. If verification is unavailable or fails, report that honestly and suggest the next step.",
	].join("\n");
}

/** Read the project's owning verification command without running or writing anything. */
export function readFirstTaskVerificationPlan(
	cwd: string,
	options: { trusted?: boolean } = {},
): FirstTaskVerificationPlan {
	const base = {
		owner: "orchestrator.gate-config" as const,
		source: "project .pi/orchestrator.json#verification",
		warnings: [] as string[],
	};
	if (options.trusted !== true) {
		return {
			...base,
			source: "project .pi/orchestrator.json#verification (not read: project is not trusted)",
			status: "untrusted",
			message:
				"Verification unavailable: the project is not trusted, so its verification command is not read or run. Trust the project or configure verification outside this flow; no success is claimed.",
		};
	}
	const cwdCheck = assessExactDisplayText(cwd, FIRST_TASK_LINE_CHARS, "working directory");
	if (!cwdCheck.ok) {
		return {
			...base,
			source: "project .pi/orchestrator.json#verification (not read: working directory is not display-safe)",
			status: "unsafe",
			message: `Verification was declined and not executed: ${cwdCheck.reason}. Onboarding will not execute a command whose exact working directory cannot be shown completely. Inspect the project and run the command through your own safe controls (for example /gate or your own terminal) if appropriate; no success is claimed.`,
		};
	}
	try {
		const read = readGateConfig(cwd);
		const warnings = read.warning ? [bound(read.warning)] : [];
		if (!read.config.verification) {
			return {
				...base,
				warnings,
				status: "not-configured",
				message:
					"No verification command configured for this repository. Add verification.command under .pi/orchestrator.json (owner: orchestrator gate config) or run /onboarding doctor; no success is claimed without an explicit command outcome.",
			};
		}
		const command = read.config.verification.command;
		const commandCheck = assessFirstTaskCommandDisplay(command);
		if (!commandCheck.ok) {
			return {
				...base,
				warnings,
				status: "unsafe",
				message: `Verification was declined and not executed: ${commandCheck.reason}. Onboarding will not execute an unsafe or opaque command it cannot show completely and exactly at the confirmation. Inspect .pi/orchestrator.json#verification yourself and use your own safe controls (for example /gate or your own terminal) if appropriate; no success is claimed.`,
			};
		}
		const successPattern = read.config.verification.successPattern ?? null;
		if (successPattern !== null) {
			const patternCheck = assessExactDisplayText(successPattern, 512, "verification.successPattern");
			if (!patternCheck.ok) {
				return {
					...base,
					warnings,
					status: "unsafe",
					message: `Verification was declined and not executed: ${patternCheck.reason}. Onboarding will not run a plan whose exact configuration cannot be shown completely at the confirmation. Inspect .pi/orchestrator.json#verification yourself and use your own safe controls (for example /gate or your own terminal) if appropriate; no success is claimed.`,
				};
			}
		}
		return {
			...base,
			warnings,
			status: "available",
			command,
			timeoutMs: read.config.verification.timeoutMs,
			maxOutputBytes: read.config.verification.maxOutputBytes,
			successPattern,
			message: "Configured verification command is available; it runs only after explicit consent bound to this exact directory, command, and configuration.",
		};
	} catch (error) {
		return {
			...base,
			status: "unavailable",
			message: `Verification unavailable: ${bound(error instanceof Error ? error.message : String(error))}. No success is claimed.`,
		};
	}
}

export function formatFirstTaskVerificationPlanLines(
	plan: FirstTaskVerificationPlan,
	options: { width?: number } = {},
): string[] {
	const lines = [
		bound(`verification owner: ${plan.owner} · source: ${plan.source} · state: ${plan.status}`),
	];
	if (plan.status === "available" && plan.command) {
		lines.push(bound(`configured verification command (shown exactly; runs only after consent): ${plan.command}`));
	}
	for (const warning of plan.warnings) lines.push(bound(`verification config warning: ${warning}`));
	lines.push(bound(`verification status: ${plan.message}`));
	return fittedLines(lines, options.width);
}

function formatFirstTaskOutcomeStatus(status: FirstTaskCommandStatus): string {
	switch (status) {
		case "exited-0":
			return "command exited 0";
		case "failed":
			return "command did not produce an exit-0 outcome";
		case "timed-out":
			return "command was terminated (timeout or host abort)";
		case "truncated":
			return "command output was truncated";
		case "unavailable":
			return "command outcome unavailable";
	}
}

/** Bounded, redacted presentation of the configured command outcome (no freshness/completion claim). */
export function formatFirstTaskVerificationLines(
	outcome: FirstTaskVerificationOutcome,
	options: { commandSource?: string; command?: string; width?: number } = {},
): string[] {
	const exit = outcome.exitCode === null ? "unknown" : String(outcome.exitCode);
	const evidence = outcome.evidence ? bound(outcome.evidence) : "unknown (not provided)";
	const lines = [
		bound(`command outcome owner: ${FIRST_TASK_OWNER} · command source: ${options.commandSource ?? "orchestrator.gate-config"}`),
		bound("outcome scope: configured command outcome only · freshness: unknown · cache usage: unobserved"),
	];
	if (options.command) lines.push(bound(`command: ${options.command}`));
	lines.push(
		bound(
			`command outcome: ${outcome.status} (${formatFirstTaskOutcomeStatus(outcome.status)}) · exit code: ${exit} · duration: ${outcome.durationMs}ms · killed: ${outcome.killed} · truncated: ${outcome.truncated}`,
		),
	);
	lines.push(bound(`evidence: ${evidence}`));
	lines.push(bound(`summary: ${outcome.summary}`));
	if (outcome.output.trim()) {
		const allLines = outcome.output.split(/\r?\n/).filter((line) => line.trim().length > 0);
		const kept = allLines.slice(0, 4).map((line) => bound(line));
		lines.push(bound("bounded output excerpt (redacted):"));
		for (const line of kept) lines.push(bound(line));
		if (allLines.length > kept.length) lines.push(bound("… output excerpt truncated"));
	}
	lines.push(
		bound(
			"interpretation: this is a configured command outcome only; exit code 0 does not prove the command ran fresh, bypassed a cache, or that the task is complete.",
		),
	);
	return fittedLines(lines, options.width);
}

const EXITED_ZERO_RECOVERY_HINTS = [
	"/review (optional review of the change)",
	"git diff (inspect the change before committing)",
	"/checkpoint (save a recoverable snapshot)",
];

function recoveryForStatus(outcome: FirstTaskVerificationOutcome | undefined): {
	label: string;
	cause: string;
	remedy: string;
	hints: string[];
} {
	if (!outcome) {
		return {
			label: "not run",
			cause: "No configured command outcome exists for this task yet, so no success or completion is claimed.",
			remedy: "Run the configured verification command when the change is ready; if it is not configured or is declined, inspect .pi/orchestrator.json and use your own safe controls such as /gate or a terminal.",
			hints: ["/onboarding doctor", "/checkpoint", "/undo", "/review"],
		};
	}
	switch (outcome.status) {
		case "exited-0":
			return {
				label: "command exited 0; review next steps",
				cause: "The configured command exited with code 0. This is only a command outcome: it does not prove the command ran fresh, bypassed a cache, or that the task is complete, so no success or completion is claimed from it alone.",
				remedy: "Inspect the command's own evidence and the diff before committing; onboarding does not commit, push, or promote anything.",
				hints: EXITED_ZERO_RECOVERY_HINTS,
			};
		case "failed":
			return {
				label: "command outcome failed",
				cause: "The configured verification command did not produce an exit-0 outcome (non-zero exit or configured successPattern mismatch); no success is claimed.",
				remedy: "Read the bounded output, fix the change or configuration, then explicitly run the command again; onboarding never retries automatically.",
				hints: ["/review", "/checkpoint", "/undo", "/gate", "/gate --json", "/onboarding doctor"],
			};
		case "timed-out":
			return {
				label: "command timed out",
				cause: "The configured verification command exceeded its timeout or was terminated by host exec and no automatic retry happened; no success is claimed.",
				remedy: "Narrow the command or adjust verification.timeoutMs in .pi/orchestrator.json, then explicitly run verification again.",
				hints: ["/checkpoint", "/undo", "/gate --json", "/onboarding doctor"],
			};
		case "truncated":
			return {
				label: "command output truncated",
				cause: "Command output exceeded the host capture/output limit; truncated output is not treated as passing evidence and no success is claimed.",
				remedy: "Run a narrower verification command or adjust verification.maxOutputBytes, then verify again explicitly.",
				hints: ["/checkpoint", "/undo", "/gate --json", "/onboarding doctor"],
			};
		case "unavailable":
			return {
				label: "command outcome unavailable",
				cause: "The configured verification command could not be started or produced no usable result; no success is claimed.",
				remedy: "Check the configured command and host environment, then run verification again explicitly through safe controls.",
				hints: ["/onboarding doctor", "/onboarding status", "/checkpoint", "/undo"],
			};
		default:
			return {
				label: "command outcome unknown",
				cause: "The configured command outcome is not recognized; no success is claimed.",
				remedy: "Inspect the result, fix the cause, and start a new explicit verification run if appropriate.",
				hints: ["/onboarding doctor", "/onboarding status", "/checkpoint", "/undo"],
			};
	}
}

/** Plain user-driven recovery next steps; hints are display-only and never executed. */
export function formatFirstTaskRecoveryLines(
	outcome: FirstTaskVerificationOutcome | undefined,
	plan?: FirstTaskVerificationPlan,
	options: { width?: number } = {},
): string[] {
	const recovery = recoveryForStatus(outcome);
	const lines = [
		bound(`recovery: ${recovery.label}`),
		bound(`cause: ${recovery.cause}`),
		bound(`next step: ${recovery.remedy}`),
	];
	if (plan && plan.status !== "available") {
		lines.push(...formatFirstTaskVerificationPlanLines(plan));
	}
	lines.push(bound("native next steps (user-invoked hints only; never auto-run or auto-retried):"));
	for (const hint of recovery.hints) lines.push(bound(`  - ${hint}`));
	return fittedLines(lines, options.width);
}

/** Strict readiness appears only when the caller explicitly opted in. */
export function formatFirstTaskStrictReadinessLines(
	input: FirstTaskStrictReadinessInput | undefined,
	options: { width?: number } = {},
): string[] {
	if (!input || input.enabled !== true) return [];
	const projection = projectReadiness(input.report ?? null, {
		...(input.currentCandidate !== undefined ? { currentCandidate: input.currentCandidate } : {}),
	});
	const statusText =
		projection.status === "ready"
			? "READY"
			: projection.status === "not-ready"
				? "NOT READY"
				: projection.status.toUpperCase();
	const lines = [
		bound("Strict readiness (explicit opt-in; separate from onboarding completion and from the configured command outcome):"),
		bound(`Strict readiness: ${statusText}${projection.verdict ? "" : " — not a readiness verdict"}`),
		bound(`Reason: ${projection.reason}`),
		bound(`Provenance: ${formatProvenance(projection.provenance)}`),
		bound(
			projection.candidate
				? `Candidate: ${projection.candidate.id} (base ${projection.candidate.base}, head ${projection.candidate.head})`
				: "Candidate: unavailable",
		),
		bound(
			projection.currentCandidateMatched === true
				? "Current candidate: matches report candidate (owner-supplied identity)"
				: projection.currentCandidateMatched === false
					? "Current candidate: mismatch (report is stale; ready is never transferred)"
					: "Current candidate: unknown (report candidate labelled; not verified as current)",
		),
	];
	const report = isRecord(input.report) ? input.report : undefined;
	const scope = report && isRecord(report.scope) ? report.scope : undefined;
	if (scope) {
		const release = isRecord(scope.release) ? scope.release : {};
		const promotion = isRecord(scope.promotion) ? scope.promotion : {};
		lines.push(
			bound(
				`Release approval: ${release.approved === true ? "approved" : release.approved === false ? "not approved" : "unknown"} (${bound(String(release.status ?? "unknown"), 120)})`,
			),
		);
		lines.push(
			bound(
				`Default promotion: ${promotion.granted === true ? "granted" : promotion.granted === false ? "not granted" : "unknown"} (${bound(String(promotion.status ?? "unknown"), 120)})`,
			),
		);
	}
	if (lines.length > 28) {
		return fittedLines(
			[...lines.slice(0, 27), bound("… strict readiness lines truncated; run the owning readiness flow for full detail")],
			options.width,
		);
	}
	return fittedLines(lines, options.width);
}

const PROGRESS_LABELS: Record<string, string> = {
	active: "working",
	starting: "getting started",
	waiting: "waiting",
	stalled: "stalled",
	queued: "waiting for a free slot",
	interrupted: "paused",
	question: "waiting for your answer",
	completed: "completed",
	failed: "failed",
	cancelled: "cancelled",
};

function capitalize(text: string): string {
	return text.length > 0 ? `${text[0]!.toUpperCase()}${text.slice(1)}` : text;
}

/** Adaptive progress projection for the onboarding surface, gated by exact opt-in. */
export function firstTaskProgressFor(
	input: FirstTaskProgressInput | undefined,
	env: NodeJS.ProcessEnv = process.env,
): FirstTaskProgress | null {
	if (!input || env.PI_HARNESS_ADAPTIVE !== "1" || !input.snapshot) return null;
	const snapshot = input.snapshot;
	const kind = typeof snapshot.kind === "string" && snapshot.kind.trim() ? snapshot.kind.trim() : "unknown";
	const label = PROGRESS_LABELS[kind] ?? kind;
	const elapsed =
		typeof snapshot.elapsedText === "string" && snapshot.elapsedText.trim() ? snapshot.elapsedText.trim() : "unknown";
	const tool = typeof snapshot.toolName === "string" && snapshot.toolName.trim() ? snapshot.toolName.trim() : undefined;
	const scope =
		typeof snapshot.activeScope === "string" && snapshot.activeScope.trim() ? snapshot.activeScope.trim() : undefined;
	const step = tool ? `running ${tool}` : scope;
	const headline = bound(`${capitalize(label)} · ${elapsed}${step ? ` — ${step}` : ""}`, 160);
	const details = [
		bound(`status: ${label} · elapsed ${elapsed}`, 240),
		...(step ? [bound(`step: ${step}`, 240)] : []),
		bound("provenance: owner subagent.status · source StatusSnapshot · freshness unknown (supplied snapshot; not re-observed)", 240),
	];
	return {
		kind,
		label,
		headline,
		short: true,
		delegated: false,
		details,
		truncated: false,
	};
}

export function formatFirstTaskProgressLines(
	input: FirstTaskProgressInput | undefined,
	env: NodeJS.ProcessEnv = process.env,
	options: { width?: number } = {},
): string[] {
	const progress = firstTaskProgressFor(input, env);
	if (!progress) return [];
	return fittedLines(
		[bound(`progress: ${progress.headline}`), ...progress.details.map((line) => bound(`  ${line}`))],
		options.width,
	);
}

function commandInvocation(commandLine: string, platform: string = process.platform): { command: string; args: string[] } {
	if (platform === "win32") {
		return { command: "powershell", args: ["-NoProfile", "-NonInteractive", "-Command", commandLine] };
	}
	return { command: "bash", args: ["-lc", commandLine] };
}

function isExecResult(value: unknown): value is ExecResult {
	if (value === null || typeof value !== "object") return false;
	const record = value as Record<string, unknown>;
	return (
		typeof record.code === "number" &&
		Number.isFinite(record.code) &&
		typeof record.stdout === "string" &&
		typeof record.stderr === "string" &&
		typeof record.killed === "boolean" &&
		typeof record.truncated === "boolean"
	);
}

function boundCommandOutput(stdout: string, stderr: string, maxBytes: number): string {
	const text = [String(stdout ?? "").trim(), String(stderr ?? "").trim()].filter(Boolean).join("\n--- stderr ---\n");
	const limit = Number.isFinite(maxBytes) ? Math.max(0, Math.floor(maxBytes)) : 0;
	if (limit <= 0) return "";
	const buf = Buffer.from(text, "utf8");
	if (buf.length <= limit) return text;
	const marker = "\n… output truncated …\n";
	const markerBytes = Buffer.byteLength(marker, "utf8");
	if (limit <= markerBytes) {
		return buf.subarray(0, limit).toString("utf8").replace(/\uFFFD+$/u, "");
	}
	const budget = limit - markerBytes;
	const headBudget = Math.floor(budget / 3);
	const tailBudget = budget - headBudget;
	const head = buf.subarray(0, headBudget).toString("utf8").replace(/\uFFFD+$/u, "");
	let tailStart = buf.length - tailBudget;
	while (tailStart < buf.length && (buf[tailStart]! & 0xc0) === 0x80) tailStart += 1;
	const tail = buf.subarray(tailStart).toString("utf8").replace(/^\uFFFD+/u, "");
	return `${head}${marker}${tail}`;
}

/**
 * Run one configured verification command through the host exec control and
 * report only its command outcome. Never throws; host failures are
 * `unavailable`. Uses the documented `pi.exec` contract: no shell (invoked via
 * bash/powershell), `cwd`/`timeout`/`maxBuffer`, and result fields
 * `code`/`killed`/`truncated`.
 */
export async function runFirstTaskConfiguredCommand(
	spec: {
		command: string;
		timeoutMs: number;
		maxOutputBytes: number;
		successPattern?: string | null;
	},
	options: { cwd: string; exec: FirstTaskExec },
): Promise<FirstTaskVerificationOutcome> {
	const startedAt = Date.now();
	const maxOutputBytes = Number.isFinite(spec.maxOutputBytes)
		? Math.max(0, Math.floor(spec.maxOutputBytes))
		: 16_000;
	const base = {
		exitCode: null as number | null,
		durationMs: 0,
		killed: false,
		truncated: false,
		output: "",
		evidence: null as string | null,
	};
	const invocation = commandInvocation(spec.command);
	let result: ExecResult;
	try {
		result = await options.exec(invocation.command, invocation.args, {
			cwd: options.cwd,
			timeout: spec.timeoutMs,
			maxBuffer: Math.max(2 * 1024 * 1024, maxOutputBytes * 4),
		});
	} catch (error) {
		const message = bound(error instanceof Error ? error.message : String(error));
		return {
			...base,
			status: "unavailable",
			durationMs: Date.now() - startedAt,
			output: message,
			summary: `configured verification command could not be run: ${message}`,
		};
	}
	const durationMs = Date.now() - startedAt;
	if (!isExecResult(result)) {
		return {
			...base,
			status: "unavailable",
			durationMs,
			summary: "host exec returned an unrecognized result; command outcome is unavailable",
		};
	}
	const output = boundCommandOutput(result.stdout, result.stderr, maxOutputBytes);
	let status: FirstTaskCommandStatus;
	let evidence: string | null = null;
	if (result.truncated) {
		status = "truncated";
	} else if (result.killed) {
		status = "timed-out";
	} else if (result.code !== 0) {
		status = "failed";
	} else if (spec.successPattern) {
		let regex: RegExp | null = null;
		try {
			regex = new RegExp(spec.successPattern);
		} catch {
			regex = null;
		}
		if (regex && !regex.test(output)) {
			status = "failed";
			evidence = "configured verification.successPattern did not match the bounded output";
		} else {
			status = "exited-0";
		}
	} else {
		status = "exited-0";
	}
	const summary =
		status === "exited-0"
			? `configured verification command exited 0 in ${durationMs} ms (command outcome only)`
			: status === "failed"
				? evidence
					? `configured verification command exited 0 in ${durationMs} ms but its output did not match verification.successPattern (command outcome only)`
					: `configured verification command exited ${result.code} in ${durationMs} ms (command outcome only)`
				: status === "timed-out"
					? `configured verification command was terminated after ${durationMs} ms (timeout or host abort; command outcome only)`
					: status === "truncated"
						? `configured verification command output exceeded the capture limit after ${durationMs} ms (command outcome only)`
						: `configured verification command produced no usable outcome after ${durationMs} ms`;
	return {
		status,
		exitCode: result.code,
		durationMs,
		killed: result.killed,
		truncated: result.truncated,
		summary,
		output,
		evidence,
	};
}

function samePinnedPlan(
	plan: FirstTaskVerificationPlan,
	pinned: {
		command: string;
		timeoutMs: number;
		maxOutputBytes: number;
		successPattern: string | null;
	},
): boolean {
	return (
		plan.status === "available" &&
		plan.command === pinned.command &&
		(plan.timeoutMs ?? 300_000) === pinned.timeoutMs &&
		(plan.maxOutputBytes ?? 16_000) === pinned.maxOutputBytes &&
		(plan.successPattern ?? null) === pinned.successPattern
	);
}

function buildPinnedConfig(plan: FirstTaskVerificationPlan & { command: string }): {
	command: string;
	timeoutMs: number;
	maxOutputBytes: number;
	successPattern: string | null;
} {
	return {
		command: plan.command,
		timeoutMs: plan.timeoutMs ?? 300_000,
		maxOutputBytes: plan.maxOutputBytes ?? 16_000,
		successPattern: plan.successPattern ?? null,
	};
}

async function askConfirm(
	ctx: ExtensionContext,
	title: string,
	message: string,
): Promise<boolean> {
	if (typeof ctx.ui?.confirm !== "function") return false;
	try {
		return Boolean(await ctx.ui.confirm(title, message, { blockedKind: "question" }));
	} catch {
		return false;
	}
}

async function askInput(
	ctx: ExtensionContext,
	title: string,
	placeholder: string,
): Promise<string | undefined> {
	if (typeof ctx.ui?.input !== "function") return undefined;
	try {
		return await ctx.ui.input(title, placeholder);
	} catch {
		return undefined;
	}
}

/**
 * Interactive native-prompt first-task flow. Returns session-only status only;
 * no files or onboarding state are written by this function.
 */
export async function runFirstTaskFlow(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	deps: FirstTaskDeps = {},
): Promise<FirstTaskSessionResult> {
	const env = deps.env ?? process.env;
	const emptyResult: FirstTaskSessionResult = {
		source: null,
		verified: false,
		verificationStatus: "not-run",
		satisfiesOnb03: false,
		persisted: false,
	};
	if (ctx.mode !== "tui" || ctx.hasUI === false || typeof ctx.ui?.select !== "function") {
		notify(
			ctx,
			[
				"First task (guided real task in your own repository; session-only; not persisted)",
				...FIRST_TASK_PLAIN_PATH_LINES,
				"Run /onboarding first-task in interactive TUI mode; nothing was written or executed.",
			].join("\n"),
			"info",
		);
		return emptyResult;
	}

	let task: { text: string; source: FirstTaskSource } | undefined;
	let outcome: FirstTaskVerificationOutcome | undefined;
	let lastPlan: FirstTaskVerificationPlan | undefined;

	const exampleNotice = () => FIRST_TASK_EXAMPLE_NOTICE;
	const taskLabel = () => (task?.source === "example" ? "labeled example" : "real user-repository task");

	const result = (): FirstTaskSessionResult => {
		return {
			source: task?.source ?? null,
			verified: false,
			verificationStatus: outcome?.status ?? "not-run",
			satisfiesOnb03: false,
			persisted: false,
		};
	};

	while (!task) {
		const choice = await ctx.ui.select("First task in this repository", [...FIRST_TASK_INITIAL_OPTIONS], {
			blockedKind: "question",
		});
		if (!choice || choice === "Exit first task") {
			notify(ctx, "First task cancelled; nothing was written or executed.", "info");
			return emptyResult;
		}
		if (choice === "Describe a small real task in this repository") {
			const answer = await askInput(
				ctx,
				"Small real task in this repository (kept in this session only; never persisted)",
				"",
			);
			const safe = sanitizeFirstTaskText(answer ?? "");
			if (!safe) {
				notify(ctx, "First task cancelled; no task text was stored and nothing was executed.", "info");
				return emptyResult;
			}
			task = { text: safe, source: "user" };
			break;
		}
		if (choice === "Use labeled example task (does not satisfy ONB-03)") {
			task = { text: sanitizeFirstTaskText(FIRST_TASK_EXAMPLE_TASK), source: "example" };
			notify(ctx, `${exampleNotice()}\nExample task: ${task.text}`, "warning");
			break;
		}
		if (choice === "Review verification setup (read-only)") {
			lastPlan = readFirstTaskVerificationPlan(ctx.cwd, { trusted: isTrusted(ctx) });
			notify(
				ctx,
				[
					"Verification setup (read-only; nothing was run or written)",
					...formatFirstTaskVerificationPlanLines(lastPlan),
				].join("\n"),
				lastPlan.status === "available" ? "info" : "warning",
			);
			continue;
		}
	}

	if (!task) return emptyResult;

	// Notify the plain path once; the menu loop keeps every action explicit.
	notify(
		ctx,
		[
			"First task (session-only; not saved to onboarding.json or any store)",
			...FIRST_TASK_PLAIN_PATH_LINES,
			...(task.source === "example" ? [exampleNotice()] : []),
		].join("\n"),
		task.source === "example" ? "warning" : "info",
	);

	while (true) {
		const action = await ctx.ui.select("First task: next step", [...FIRST_TASK_ACTION_OPTIONS], {
			blockedKind: "question",
		});
		if (!action || action === "Exit first task") break;

		if (action === "Review task and plain path") {
			lastPlan = readFirstTaskVerificationPlan(ctx.cwd, { trusted: isTrusted(ctx) });
			notify(
				ctx,
				[
					"First task review (session-only; not persisted)",
					`task (${taskLabel()}): ${bound(task.text)}`,
					...(task.source === "example" ? [exampleNotice()] : []),
					...FIRST_TASK_PLAIN_PATH_LINES,
					...formatFirstTaskVerificationPlanLines(lastPlan),
					...(outcome
						? formatFirstTaskVerificationLines(outcome, {
								commandSource: lastPlan.source,
								...(lastPlan.command ? { command: lastPlan.command } : {}),
							})
						: []),
					...formatFirstTaskProgressLines(deps.firstTaskProgress, env),
					...formatFirstTaskStrictReadinessLines(deps.firstTaskStrictReadiness),
				].join("\n"),
				"info",
			);
			continue;
		}

		if (action === "Edit task") {
			// Any edit attempt makes a previous command result stale, including cancel.
			outcome = undefined;
			const answer = await askInput(
				ctx,
				"Edit small real task in this repository (kept in this session only; never persisted)",
				task.text,
			);
			if (answer === undefined) {
				notify(ctx, "Task edit cancelled; task unchanged and prior command outcome cleared.", "info");
				continue;
			}
			const safe = sanitizeFirstTaskText(answer);
			if (!safe) {
				notify(ctx, "Task edit was empty; task unchanged and prior command outcome cleared.", "warning");
				continue;
			}
			task = { text: safe, source: "user" };
			notify(ctx, "Task updated in this session only; prior command outcome cleared; nothing was written or executed.", "info");
			continue;
		}

		if (action === "Hand off to Pi editor (asks before; nothing auto-sent)") {
			const prompt = buildFirstTaskHandoffPrompt(task.text);
			const confirmed = await askConfirm(
				ctx,
				"Hand off first task to Pi editor?",
				[
					`Task (${taskLabel()}): ${bound(task.text)}`,
					"",
					"This places a plain prompt in the Pi editor. It is not sent or executed; sending it is your action and may use a paid provider or network.",
					"Continue?",
				].join("\n"),
			);
			if (!confirmed) {
				notify(ctx, "Handoff cancelled; nothing was placed or sent.", "info");
				continue;
			}
			if (typeof ctx.ui?.setEditorText !== "function") {
				notify(
					ctx,
					"Editor handoff is unavailable on this host; use Review task and plain path to copy the prompt. Nothing was sent or executed.",
					"warning",
				);
				continue;
			}
			try {
				ctx.ui.setEditorText(prompt);
				notify(
					ctx,
					"Prompt placed in the Pi editor; nothing was sent or executed. Review/edit it, then press enter yourself to start Pi (a model call may use paid/network services).",
					"info",
				);
			} catch (error) {
				notify(
					ctx,
					`Editor handoff failed: ${bound(error instanceof Error ? error.message : String(error))}. Nothing was sent or executed.`,
					"warning",
				);
			}
			continue;
		}

		if (action === FIRST_TASK_RUN_VERIFICATION_OPTION) {
			// Clear stale results as soon as a new attempt starts, including cancel/throw.
			outcome = undefined;
			const pinnedCwd = ctx.cwd;
			const trustedBefore = isTrusted(ctx);
			lastPlan = readFirstTaskVerificationPlan(pinnedCwd, { trusted: trustedBefore });
			if (lastPlan.status !== "available" || !lastPlan.command) {
				notify(
					ctx,
					[
						"Verification was not executed; no success is claimed.",
						...formatFirstTaskVerificationPlanLines(lastPlan),
						...formatFirstTaskRecoveryLines(outcome, lastPlan),
					].join("\n"),
					"warning",
				);
				continue;
			}
			const commandCheck = assessFirstTaskCommandDisplay(lastPlan.command);
			if (!commandCheck.ok || commandCheck.display !== lastPlan.command) {
				lastPlan = {
					owner: lastPlan.owner,
					source: lastPlan.source,
					status: "unsafe",
					warnings: lastPlan.warnings,
					message: `Verification was declined and not executed: ${commandCheck.reason ?? "verification command cannot be shown exactly"}. Onboarding will not execute an unsafe or opaque command; inspect .pi/orchestrator.json#verification and use your own safe controls (for example /gate or your own terminal) if appropriate; no success is claimed.`,
				};
				notify(
					ctx,
					[
						"Verification was not executed; no success is claimed.",
						...formatFirstTaskVerificationPlanLines(lastPlan),
						...formatFirstTaskRecoveryLines(outcome, lastPlan),
					].join("\n"),
					"warning",
				);
				continue;
			}
			const pinned = buildPinnedConfig(lastPlan as FirstTaskVerificationPlan & { command: string });
			const confirmMessage = [
				`Command (owner: ${lastPlan.owner}; source: ${lastPlan.source}): ${pinned.command}`,
				`Working directory (exact): ${pinnedCwd}`,
				`Config (exact): timeoutMs=${pinned.timeoutMs} · maxOutputBytes=${pinned.maxOutputBytes} · successPattern=${pinned.successPattern === null ? "none" : pinned.successPattern}`,
				"This runs the configured command once via the host exec control in the exact working directory above. Onboarding reports only the command outcome: exit code 0 does not prove the command ran fresh, bypassed a cache, or completed the task. It may create build/cache/temporary files, and the command itself may use network or paid services depending on what it runs. Onboarding will not retry automatically.",
				"Run now?",
			].join("\n");
			const confirmed = await askConfirm(ctx, "Run configured verification?", confirmMessage);
			if (!confirmed) {
				notify(ctx, "Verification cancelled; nothing was executed or retried; prior command outcome cleared.", "info");
				continue;
			}
			// Recheck trust, exact cwd, and exact command/config after the await.
			const trustedAfter = isTrusted(ctx);
			if (ctx.cwd !== pinnedCwd || !trustedAfter) {
				outcome = undefined;
				notify(
					ctx,
					"Verification cancelled before execution: project trust or exact working directory changed after consent. Nothing was executed and no success is claimed.",
					"warning",
				);
				continue;
			}
			const recheck = readFirstTaskVerificationPlan(pinnedCwd, { trusted: trustedAfter });
			if (!samePinnedPlan(recheck, pinned)) {
				outcome = undefined;
				lastPlan = recheck;
				notify(
					ctx,
					[
						"Verification cancelled before execution: the exact command or configuration changed after consent. Nothing was executed and no success is claimed.",
						...formatFirstTaskVerificationPlanLines(lastPlan),
					].join("\n"),
					"warning",
				);
				continue;
			}
			const piExec = (pi as { exec?: FirstTaskExec }).exec;
			const exec = deps.firstTaskExec ?? (typeof piExec === "function" ? piExec.bind(pi) : undefined);
			if (!exec) {
				outcome = undefined;
				notify(ctx, "Verification unavailable: this host has no exec control; no command was executed and no success is claimed.", "warning");
				continue;
			}
			try {
				outcome = await runFirstTaskConfiguredCommand(
					{
						command: pinned.command,
						timeoutMs: pinned.timeoutMs,
						maxOutputBytes: pinned.maxOutputBytes,
						successPattern: pinned.successPattern,
					},
					{ cwd: pinnedCwd, exec },
				);
			} catch (error) {
				outcome = undefined;
				notify(
					ctx,
					`Verification unavailable: ${bound(error instanceof Error ? error.message : String(error))}. No command outcome was produced and no success is claimed.`,
					"warning",
				);
				continue;
			}
			lastPlan = recheck;
			const lines = [
				...formatFirstTaskVerificationLines(outcome, { commandSource: recheck.source, command: pinned.command }),
				...(task.source === "example" ? [exampleNotice()] : []),
				...(outcome.status === "exited-0"
					? ["result: configured verification command exited 0 (command outcome only; freshness, cache usage, and task completion remain unknown and are not claimed)."]
					: formatFirstTaskRecoveryLines(outcome, lastPlan)),
				...formatFirstTaskProgressLines(deps.firstTaskProgress, env),
				...formatFirstTaskStrictReadinessLines(deps.firstTaskStrictReadiness),
			];
			notify(ctx, lines.join("\n"), outcome.status === "exited-0" ? "info" : "warning");
			continue;
		}

		if (action === "Show recovery next steps") {
			lastPlan = readFirstTaskVerificationPlan(ctx.cwd, { trusted: isTrusted(ctx) });
			notify(
				ctx,
				[
					"First task recovery next steps (plain hints only; nothing runs automatically)",
					...formatFirstTaskRecoveryLines(outcome, lastPlan),
				].join("\n"),
				outcome?.status === "exited-0" ? "info" : "warning",
			);
			continue;
		}
	}

	notify(
		ctx,
		"First task closed. Session-only task text and result were not saved; onboarding changed no files or configuration.",
		"info",
	);
	return result();
}
