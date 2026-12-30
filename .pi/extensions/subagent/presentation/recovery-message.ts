// Wave 6 R5 read-only recovery presentation.
//
// Projects existing WorkerFailureClassification / RunRecoveryState / parent
// takeover consent into plain, redacted, bounded language and user-invoked
// native next steps. It never retries, reroutes, takes over, executes hints,
// mutates records, reads files, or stores state. Only a classified retryable
// `launch-unavailable` outcome may retry; every other or unknown outcome is
// never promoted to retry or success.

import type { RunRecord } from "../domain/run.ts";
import type {
	ParentTakeoverState,
	RunFailureMetadata,
	RunRecoveryState,
	WorkerFailureClassification,
	WorkerFailureKind,
} from "../recovery.ts";
import { projectHints, projectProvenance, wrapDisplayLines, type Provenance } from "./provenance.ts";
import { boundDisplayText } from "./redaction.ts";

export const RECOVERY_MESSAGE_OWNER = "subagent.recovery";
export const MAX_RECOVERY_TEXT_CHARS = 240;

export type RecoveryCategory =
	| WorkerFailureKind
	| "interrupted"
	| "stalled"
	| "blocked"
	| "unavailable"
	| "unknown";

export const RECOVERY_CATEGORIES: readonly RecoveryCategory[] = [
	"launch-unavailable",
	"ambiguous-external-mutation",
	"cancelled",
	"authorization-denied",
	"hard-host-block",
	"policy-stale",
	"nonretryable",
	"interrupted",
	"stalled",
	"blocked",
	"unavailable",
	"unknown",
];

const FAILURE_KINDS = new Set<WorkerFailureKind>([
	"launch-unavailable",
	"ambiguous-external-mutation",
	"cancelled",
	"authorization-denied",
	"hard-host-block",
	"policy-stale",
	"nonretryable",
]);

const FORBIDDEN_GATE_OVERRIDE = new Set<RecoveryCategory>([
	"hard-host-block",
	"authorization-denied",
	"policy-stale",
	"cancelled",
]);

const CATEGORY_LABELS: Record<RecoveryCategory, string> = {
	"launch-unavailable": "worker unavailable",
	"ambiguous-external-mutation": "external change outcome unknown",
	cancelled: "cancelled",
	"authorization-denied": "denied by authorization",
	"hard-host-block": "blocked by host protection",
	"policy-stale": "worker policy stale or disconnected",
	nonretryable: "not retryable",
	interrupted: "paused (interrupted)",
	stalled: "stalled",
	blocked: "blocked",
	unavailable: "unavailable",
	unknown: "unknown classification",
};

const CATEGORY_DEFAULTS: Record<RecoveryCategory, { cause: string; remedy: string }> = {
	"launch-unavailable": {
		cause: "The worker was unavailable before any tool execution.",
		remedy: "Retry the same operation within the configured attempt bound, then ask the user before any parent takeover.",
	},
	"ambiguous-external-mutation": {
		cause: "The external mutation may have partially succeeded; retrying or rerouting could duplicate a side effect.",
		remedy: "Verify the external system state manually before starting a new explicitly scoped operation.",
	},
	cancelled: {
		cause: "The worker operation was cancelled; it is not retried or rerouted.",
		remedy: "Start a new explicitly scoped operation if the user still wants it done.",
	},
	"authorization-denied": {
		cause: "The worker operation was denied by central authorization or an explicit user choice; it is not retried or rerouted.",
		remedy: "Review the exact denial remedy with /permissions or request a fresh, explicitly scoped operation.",
	},
	"hard-host-block": {
		cause: "The worker operation hit a hard host protection; it is never retried or overridden.",
		remedy: "Choose a different exact operation; hard-host protections cannot be approved or retried.",
	},
	"policy-stale": {
		cause: "The worker policy channel was stale or disconnected; capability execution failed closed.",
		remedy: "Reconnect the worker to its trusted parent policy channel, apply a valid policy update, and start a new explicitly authorized operation.",
	},
	nonretryable: {
		cause: "The worker failure is not explicitly classified retryable; it is not automatically retried or rerouted.",
		remedy: "Inspect the failure, preserve the original scope, and start a new explicitly authorized operation if appropriate.",
	},
	interrupted: {
		cause: "The run is paused at its prompt with its transcript intact; it was not retried automatically.",
		remedy: "Resume the child with an explicit steer, or cancel it to release its slot.",
	},
	stalled: {
		cause: "The run stopped reporting activity; it was not retried automatically.",
		remedy: "Inspect the run, then interrupt, cancel, or wait as appropriate for the original scope.",
	},
	blocked: {
		cause: "The work is blocked by an unresolved condition; it was not retried or rerouted.",
		remedy: "Inspect the blocking condition, resolve it, and rerun the owning verification before continuing.",
	},
	unavailable: {
		cause: "The worker or service is unavailable; no automatic retry was performed.",
		remedy: "Check the environment and provider/service availability, then start a new explicitly scoped operation.",
	},
	unknown: {
		cause: "Failure classification is unknown; it is not retried or rerouted and not treated as success.",
		remedy: "Inspect the failure, preserve the original scope, and start a new explicitly authorized operation if appropriate.",
	},
};

const NATIVE_HINTS = {
	status: "subagent_status({ id })",
	wait: "subagent_wait({ id })",
	cancel: "subagent_cancel({ id })",
	interrupt: "subagent_interrupt({ id })",
	resume: "subagent_resume({ id, message })",
	clean: "subagent_clean",
	inspector: "open inspector (widget row or subagent_status)",
	checkpoint: "/checkpoint",
	undo: "/undo",
	gate: "/gate",
	gateJson: "/gate --json",
	gateOverride: "/gate override <reason>",
	gateAccept: "/gate override --accept-findings <ids> -- <reason>",
	onboardingDoctor: "/onboarding doctor",
	onboardingStatus: "/onboarding status",
} as const;

const CATEGORY_HINTS: Record<RecoveryCategory, string[]> = {
	"launch-unavailable": [
		NATIVE_HINTS.status,
		NATIVE_HINTS.wait,
		NATIVE_HINTS.clean,
		NATIVE_HINTS.onboardingDoctor,
		NATIVE_HINTS.onboardingStatus,
	],
	"ambiguous-external-mutation": [
		NATIVE_HINTS.status,
		NATIVE_HINTS.checkpoint,
		NATIVE_HINTS.undo,
		NATIVE_HINTS.gate,
		NATIVE_HINTS.gateJson,
		NATIVE_HINTS.clean,
	],
	cancelled: [
		NATIVE_HINTS.status,
		NATIVE_HINTS.clean,
		NATIVE_HINTS.checkpoint,
		NATIVE_HINTS.undo,
		NATIVE_HINTS.onboardingStatus,
	],
	"authorization-denied": [
		NATIVE_HINTS.status,
		NATIVE_HINTS.onboardingStatus,
		NATIVE_HINTS.onboardingDoctor,
	],
	"hard-host-block": [NATIVE_HINTS.status, NATIVE_HINTS.onboardingStatus],
	"policy-stale": [
		NATIVE_HINTS.status,
		NATIVE_HINTS.onboardingDoctor,
		NATIVE_HINTS.onboardingStatus,
		NATIVE_HINTS.gateJson,
	],
	nonretryable: [
		NATIVE_HINTS.status,
		NATIVE_HINTS.checkpoint,
		NATIVE_HINTS.undo,
		NATIVE_HINTS.gate,
		NATIVE_HINTS.gateJson,
		NATIVE_HINTS.onboardingDoctor,
	],
	interrupted: [
		NATIVE_HINTS.status,
		NATIVE_HINTS.resume,
		NATIVE_HINTS.interrupt,
		NATIVE_HINTS.cancel,
		NATIVE_HINTS.inspector,
		NATIVE_HINTS.checkpoint,
		NATIVE_HINTS.undo,
	],
	stalled: [
		NATIVE_HINTS.status,
		NATIVE_HINTS.wait,
		NATIVE_HINTS.interrupt,
		NATIVE_HINTS.cancel,
		NATIVE_HINTS.inspector,
		NATIVE_HINTS.clean,
	],
	blocked: [
		NATIVE_HINTS.status,
		NATIVE_HINTS.gate,
		NATIVE_HINTS.gateJson,
		NATIVE_HINTS.checkpoint,
		NATIVE_HINTS.undo,
	],
	unavailable: [
		NATIVE_HINTS.status,
		NATIVE_HINTS.onboardingDoctor,
		NATIVE_HINTS.onboardingStatus,
		NATIVE_HINTS.clean,
	],
	unknown: [
		NATIVE_HINTS.status,
		NATIVE_HINTS.onboardingStatus,
		NATIVE_HINTS.onboardingDoctor,
		NATIVE_HINTS.checkpoint,
		NATIVE_HINTS.undo,
	],
};

export interface RecoveryMessageInput {
	status?: string;
	error?: string;
	recovery?: RunRecoveryState;
	failure?: RunFailureMetadata;
	classification?: WorkerFailureClassification;
	gateBlocked?: boolean;
	planId?: string;
	role?: string;
	revision?: string;
	maxChars?: number;
}

export interface RecoveryMessage {
	kind: RecoveryCategory;
	category: RecoveryCategory;
	label: string;
	cause: string;
	remedy: string;
	retryable: boolean;
	takeoverAllowed: boolean;
	retried: boolean;
	awaitingConsent: boolean;
	consent: ParentTakeoverState["status"] | null;
	retryState: string;
	attempts: number | null;
	limit: number | null;
	attemptsText: string;
	errorText?: string;
	hints: string[];
	provenance: Provenance;
}

export interface RecoveryMessageOptions {
	kind?: string;
	gateBlocked?: boolean;
	maxChars?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function bounded(value: unknown, maxChars = MAX_RECOVERY_TEXT_CHARS): string {
	return typeof value === "string" && value.trim().length > 0 ? boundDisplayText(value, maxChars) : "";
}

function validClassification(value: unknown): WorkerFailureClassification | null {
	if (!isRecord(value)) return null;
	if (value.contractVersion !== 1) return null;
	if (typeof value.kind !== "string" || !FAILURE_KINDS.has(value.kind as WorkerFailureKind)) return null;
	if (typeof value.retryable !== "boolean" || typeof value.takeoverAllowed !== "boolean") return null;
	if (typeof value.reason !== "string" || typeof value.remedy !== "string") return null;
	return value as unknown as WorkerFailureClassification;
}

function statusCategory(status: string): RecoveryCategory | null {
	switch (status.trim().toLowerCase()) {
		case "cancelled":
			return "cancelled";
		case "interrupted":
			return "interrupted";
		case "stalled":
			return "stalled";
		case "blocked":
			return "blocked";
		case "denied":
		case "authorization-denied":
			return "authorization-denied";
		case "unavailable":
			return "unavailable";
		default:
			return null;
	}
}

function validTakeover(value: unknown): ParentTakeoverState | null {
	if (!isRecord(value)) return null;
	const status = value.status;
	if (status !== "offered" && status !== "denied" && status !== "approved" && status !== "executed" && status !== "failed") {
		return null;
	}
	if (typeof value.idempotencyKey !== "string" || typeof value.at !== "number") return null;
	return value as unknown as ParentTakeoverState;
}

function finiteAttempt(value: unknown): number | null {
	return typeof value === "number" && Number.isFinite(value) && value >= 1 ? Math.trunc(value) : null;
}

function finiteLimit(value: unknown): number | null {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.trunc(value) + 1 : null;
}

function hintsFor(category: RecoveryCategory, gateBlocked: boolean): string[] {
	const base = [...CATEGORY_HINTS[category]];
	if (gateBlocked && !FORBIDDEN_GATE_OVERRIDE.has(category)) {
		base.push(NATIVE_HINTS.gateOverride, NATIVE_HINTS.gateAccept);
	}
	return projectHints(base, { maxItems: 10, maxChars: MAX_RECOVERY_TEXT_CHARS });
}

/** Project recovery state read-only; returns null when there is no failure/recovery state. */
export function projectRecoveryMessage(input: RecoveryMessageInput): RecoveryMessage | null {
	const status = typeof input.status === "string" ? input.status.trim().toLowerCase() : "";
	const fromStatus = statusCategory(status);
	const classification = validClassification(input.classification ?? input.recovery?.classification);
	// A concrete lifecycle status must not hide a stricter failure classification.
	// Only a retryable launch-unavailable classification yields to a supplied
	// non-retryable status; every other classification is the stricter owner.
	const category: RecoveryCategory | null = classification
		? fromStatus && classification.kind === "launch-unavailable"
			? fromStatus
			: classification.kind
		: fromStatus ??
			(status === "failed" || input.recovery || input.failure
				? "unknown"
				: null);
	if (!category) return null;

	const activeClassification = classification && classification.kind === category ? classification : null;
	const label = CATEGORY_LABELS[category];
	const defaults = CATEGORY_DEFAULTS[category];

	const recovery = isRecord(input.recovery) ? input.recovery : undefined;
	const attempt = finiteAttempt(recovery?.attempt);
	const limit = finiteLimit(recovery?.retryLimit);
	const attemptsText = attempt !== null ? (limit !== null ? `${attempt}/${limit}` : `${attempt}/unknown`) : "unknown";
	const retried = Boolean(recovery?.parentRunId) || (attempt !== null && attempt > 1);

	// Only a classified retryable launch-unavailable outcome can retry; forged
	// retry/takeover flags on every other category are clamped off.
	const retryable = category === "launch-unavailable" && activeClassification?.retryable === true;
	const takeoverAllowed = retryable && activeClassification?.takeoverAllowed === true;
	// A structurally valid takeover object is still not owner consent unless the
	// classified launch-unavailable outcome actually allows takeover.
	const takeover = takeoverAllowed ? validTakeover(input.recovery?.takeover) : null;

	let retryState: string;
	let awaitingConsent = false;
	if (takeover) {
		switch (takeover.status) {
			case "offered":
				retryState = "awaiting user consent for parent takeover";
				awaitingConsent = true;
				break;
			case "denied":
				retryState = "parent takeover denied by user; not executed";
				break;
			case "approved":
				retryState = "parent takeover approved; execution pending confirmation";
				break;
			case "executed":
				retryState = "parent takeover executed with original scope";
				break;
			case "failed":
				retryState = "parent takeover failed";
				break;
		}
	} else if (retryable) {
		if (attempt !== null && limit !== null) {
			if (attempt < limit) {
				retryState = `bounded retry scheduled (${attempt}/${limit} attempts used)`;
			} else {
				retryState = `retry bound exhausted (${attempt}/${limit}); parent takeover requires explicit user consent`;
				awaitingConsent = takeoverAllowed;
			}
		} else {
			retryState = "retry bound unknown; not retried automatically";
		}
	} else if (category === "cancelled") {
		retryState = "not retried";
	} else if (category === "interrupted") {
		retryState = "not retried; awaiting user resume or cancel";
	} else if (category === "stalled") {
		retryState = "not retried; awaiting user action";
	} else if (category === "unknown") {
		retryState = "not retried (classification unknown)";
	} else {
		retryState = "not retried or rerouted";
	}

	const errorText = bounded(input.error);
	const cause = bounded(activeClassification?.reason) || defaults.cause;
	const remedy = bounded(activeClassification?.remedy) || defaults.remedy;
	const source = activeClassification
		? "WorkerFailureClassification"
		: input.failure
			? "RunFailureMetadata"
			: input.recovery
				? "RunRecoveryState"
				: "RunRecord";
	const provenance = projectProvenance({
		owner: RECOVERY_MESSAGE_OWNER,
		source,
		scope: input.planId ? "plan-step" : input.role ? `role:${input.role}` : "single-step",
		revision: input.revision ?? "unknown",
		// Supplied records are projected read-only and never re-observed here, so
		// even a valid classification is not evidence of freshness.
		freshness: "unknown",
	});

	return {
		kind: category,
		category,
		label,
		cause,
		remedy,
		retryable,
		takeoverAllowed,
		retried,
		awaitingConsent,
		consent: takeover?.status ?? null,
		retryState,
		attempts: attempt,
		limit,
		attemptsText,
		...(errorText ? { errorText } : {}),
		hints: hintsFor(category, input.gateBlocked === true),
		provenance,
	};
}

/** Read-only recovery projection for a RunRecord, preserving missing metrics as unknown. */
export function recoveryMessageForRun(
	run: RunRecord,
	options: RecoveryMessageOptions = {},
): RecoveryMessage | null {
	const status = options.kind ?? run.status;
	if (!options.kind && (run.status === "running" || run.status === "queued" || run.status === "completed") && !run.recovery && !run.failure) {
		return null;
	}
	return projectRecoveryMessage({
		status,
		...(run.error ? { error: run.error } : {}),
		...(run.recovery ? { recovery: run.recovery } : {}),
		...(run.failure ? { failure: run.failure } : {}),
		...(options.gateBlocked === true ? { gateBlocked: true } : {}),
		...(run.planId ? { planId: run.planId } : {}),
		...(run.role ? { role: run.role } : {}),
		...(typeof run.report?.revision === "string" ? { revision: run.report.revision } : {}),
		...(options.maxChars !== undefined ? { maxChars: options.maxChars } : {}),
	});
}

function truncateDisplayLine(text: string, maxChars: number): string {
	if (text.length <= maxChars) return text;
	if (maxChars <= 1) return "…";
	return `${text.slice(0, maxChars - 1)}…`;
}

/**
 * Pack already-redacted components into one bounded line without re-running
 * assignment redaction (which would collapse text after a redacted
 * `Authorization:` marker). Every input was bounded/redacted by `bounded` or
 * `projectProvenance`/`projectHints` before reaching here.
 */
function packComponents(
	components: Array<{ prefix: string; text: string }>,
	maxChars: number,
): string {
	if (components.length === 0) return "";
	const separator = " · ";
	const overhead = components.reduce((total, component) => total + component.prefix.length, 0) +
		separator.length * (components.length - 1);
	let available = Math.max(1, maxChars - overhead);
	const budgets = components.map(() => 0);
	let pending = components.map((_, index) => index);
	while (available > 0 && pending.length > 0) {
		const share = Math.max(1, Math.floor(available / pending.length));
		const next: number[] = [];
		for (const index of pending) {
			const need = components[index]!.text.length - budgets[index]!;
			if (need <= 0) continue;
			const grant = Math.min(need, share, available);
			budgets[index]! += grant;
			available -= grant;
			if (budgets[index]! < components[index]!.text.length) next.push(index);
		}
		if (next.length === pending.length && share === 1 && available < next.length) break;
		pending = next;
	}
	return components
		.map((component, index) => `${component.prefix}${truncateDisplayLine(component.text, budgets[index]!)}`)
		.join(separator);
}

/** Render bounded, redacted recovery detail lines (retry state, cause/remedy, native hints). */
export function formatRecoveryDetailLines(
	message: RecoveryMessage,
	options: { maxChars?: number; width?: number } = {},
): string[] {
	const maxChars = Math.min(
		MAX_RECOVERY_TEXT_CHARS,
		Math.max(40, Math.trunc(options.maxChars ?? MAX_RECOVERY_TEXT_CHARS)),
	);
	const first = truncateDisplayLine(
		`recovery: ${message.label} · ${message.retryState} · attempts ${message.attemptsText}` +
			` · source ${message.provenance.source} · revision ${message.provenance.revision}`,
		maxChars,
	);
	const second = packComponents(
		[
			...(message.errorText ? [{ prefix: "error: ", text: message.errorText }] : []),
			{ prefix: "cause: ", text: message.cause },
			{ prefix: "remedy: ", text: message.remedy },
		],
		maxChars,
	);
	const third = truncateDisplayLine(`next: ${message.hints.join("; ")}`, maxChars);
	const lines = [first, second, third];
	const width = typeof options.width === "number" && Number.isFinite(options.width) ? options.width : undefined;
	return width ? wrapDisplayLines(lines, width) : lines;
}

/** Render the same bounded recovery lines for completion notifications. */
export function formatRecoveryNotificationLines(
	message: RecoveryMessage,
	options: { maxChars?: number; width?: number } = {},
): string[] {
	return formatRecoveryDetailLines(message, options).map((line) =>
		line.replace(/^([a-z]+):/, (_match, word: string) => `${word[0]!.toUpperCase()}${word.slice(1)}:`),
	);
}
