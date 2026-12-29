/**
 * Wave 3 W3-R4: offline strict progress, stall, and spend control.
 *
 * This module is an opt-in trusted-integration seam for the future strict
 * profile. It never changes `warn` defaults, role/policy ceilings, review
 * closure semantics, or verification requirements. It provides:
 *
 * - bounded, redacted, monotonic milestones for useful work;
 * - explicit user-authorized token, time, worker, and stall budgets;
 * - preflight reservations, commit accounting, known/unknown usage, and
 *   truthful overrun flags;
 * - stall detection and escalation that preserve review/finding evidence and
 *   never impose an arbitrary review deadline;
 * - resumable `model-stop.json` and ledger state.
 *
 * `unknown` is never converted to zero, a stop never counts as a passing
 * review, and process/tool non-pass verification statuses remain unverified.
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import * as path from "node:path";

import { isSensitiveKey } from "./advisor.ts";
import { sanitizeWorkerText } from "./worker-redaction.ts";
import { FAIL_OPEN_STATUSES, type VerificationStatus } from "./verify.ts";

export const STRICT_PROGRESS_CONTRACT_VERSION = 1 as const;
export const STRICT_PROGRESS_ENTRY_TYPE = "orchestrator-strict-progress";
export const STRICT_PROGRESS_LEDGER_KIND = "strict-progress-ledger";
export const STRICT_MODEL_STOP_KIND = "model-stop";

export const MAX_STRICT_MILESTONE_SUMMARY_CHARS = 240;
export const MAX_STRICT_MILESTONE_VALUE_CHARS = 160;
export const MAX_STRICT_MILESTONE_DATA_KEYS = 12;
export const MAX_STRICT_MILESTONES = 256;
export const MAX_STRICT_WORK_ITEMS = 64;
export const MAX_STRICT_AUTHORIZATION_ID_CHARS = 128;
export const MAX_STRICT_UNKNOWN_REASONS = 16;

export type StrictUnknownMetric = number | "unknown";

export const STRICT_MILESTONE_KINDS = [
	"candidate-pinned",
	"review-dispatch",
	"verification-start",
	"verification-result",
	"finding-opened",
	"finding-revalidated",
	"finding-closed",
	"finding-blocked",
	"work-recorded",
	"stall-detected",
	"budget-reserved",
	"budget-committed",
	"escalation",
	"stop",
	"resume",
] as const;
export type StrictMilestoneKind = (typeof STRICT_MILESTONE_KINDS)[number];

export const STRICT_STOP_REASONS = [
	"cancelled",
	"token-budget-exhausted",
	"time-budget-exhausted",
	"worker-budget-exhausted",
	"reservation-exceeds-budget",
	"reservation-incomplete",
	"usage-unknown",
	"stall-budget-exceeded",
	"escalated",
	"review-incomplete",
] as const;
export type StrictStopReason = (typeof STRICT_STOP_REASONS)[number];

export type StrictFindingSeverity = "P0" | "P1" | "P2" | "P3";
export type StrictFindingEvent = "opened" | "revalidated" | "closed" | "blocked";
export type StrictFindingStatus = "open" | "revalidated" | "closed" | "blocked";
export type StrictVerificationStatus = VerificationStatus | "unknown";

export interface StrictBudget {
	/** Explicit user authorization provenance; never inferred from task text. */
	authorizedBy: "user";
	authorizationId: string;
	softTargetTokens: number;
	timeBudgetMs: number;
	workerBudget: number;
	stallBudgetMs: number;
}

export interface StrictWorkItem {
	id: string;
	label: string;
}

export type StrictMilestoneValue = string | number | boolean | null;

export interface StrictMilestone {
	kind: StrictMilestoneKind;
	sequence: number;
	at: number;
	summary: string;
	data: Readonly<Record<string, StrictMilestoneValue>>;
}

export interface StrictUsageInput {
	input?: number | "unknown" | null;
	output?: number | "unknown" | null;
	cacheRead?: number | "unknown" | null;
	cacheWrite?: number | "unknown" | null;
	totalTokens?: number | "unknown" | null;
	/** Alias for `totalTokens`. */
	tokens?: number | "unknown" | null;
	cost?: number | "unknown" | null;
	turns?: number | "unknown" | null;
	workers?: number | "unknown" | null;
	incomplete?: boolean;
	unknownReasons?: readonly string[];
}

export interface StrictUsageTotals {
	input: StrictUnknownMetric;
	output: StrictUnknownMetric;
	cacheRead: StrictUnknownMetric;
	cacheWrite: StrictUnknownMetric;
	totalTokens: StrictUnknownMetric;
	cost: StrictUnknownMetric;
	turns: StrictUnknownMetric;
	workers: StrictUnknownMetric;
	complete: boolean;
	unknownReasons: string[];
}

export interface StrictOverrunDimension {
	flag: boolean | null;
	value: number | null;
}

export interface StrictOverrun {
	flag: boolean | null;
	reason: string | null;
	tokens: StrictOverrunDimension;
	time: StrictOverrunDimension;
	workers: StrictOverrunDimension;
}

export interface StrictReservationRequest {
	workId?: string;
	label?: string;
	tokens: number | "unknown";
	timeMs: number | "unknown";
	/** Defaults to one worker when omitted. */
	workers?: number | "unknown";
}

export interface StrictReservation {
	id: string;
	workId: string;
	label: string;
	tokens: number;
	timeMs: number;
	workers: number;
	reservedAtMs: number;
}

export interface StrictCommittedRecord {
	reservationId: string;
	workId: string;
	label: string;
	reservedTokens: number;
	reservedTimeMs: number;
	reservedWorkers: number;
	committedAtMs: number;
	usage: StrictUsageTotals;
	overrun: StrictOverrun;
}

export interface StrictFindingEventRecord {
	event: StrictFindingEvent;
	status: StrictFindingStatus;
	at: number;
	summary?: string;
	evidence?: string;
	revision?: string;
}

export interface StrictFindingState {
	id: string;
	severity: StrictFindingSeverity;
	status: StrictFindingStatus;
	summary?: string;
	evidence?: string;
	revision?: string;
	events: StrictFindingEventRecord[];
	updatedAt: number;
}

export interface StrictEscalationRecord {
	reason: string;
	detail?: string;
	escalatedAtMs: number;
	source: "stall" | "manual";
}

export interface StrictStopRecord {
	schemaVersion: 1;
	kind: typeof STRICT_MODEL_STOP_KIND;
	authorizationId: string;
	reason: StrictStopReason;
	detail?: string;
	stoppedAtMs: number;
	stoppedAt: string;
	unrunWork: StrictWorkItem[];
	unrunWorkTruncated: boolean;
	usage: StrictUsageTotals;
	unknownReasons: string[];
	countsAsPassingReview: false;
	findings: StrictFindingState[];
	candidateIdentity: string | null;
	lastMilestoneSequence: number;
}

export interface StrictModelStopFile extends StrictStopRecord {
	state: StrictProgressLedger;
}

export interface StrictUsefulWork {
	edits: number;
	verifications: number;
	findings: number;
}

export interface StrictProgressLedger {
	schemaVersion: 1;
	kind: typeof STRICT_PROGRESS_LEDGER_KIND;
	contractVersion: typeof STRICT_PROGRESS_CONTRACT_VERSION;
	strictProfile: "strict";
	budget: StrictBudget;
	status: "active" | "escalated" | "stopped";
	startedAtMs: number;
	activeSinceMs: number | null;
	elapsedMs: number;
	lastUsefulWorkAtMs: number;
	usefulWork: StrictUsefulWork;
	milestones: StrictMilestone[];
	totalMilestones: number;
	omittedMilestones: number;
	candidateIdentity: string | null;
	findings: StrictFindingState[];
	plannedWork: StrictWorkItem[];
	plannedWorkTruncated: boolean;
	reservations: StrictReservation[];
	committed: StrictCommittedRecord[];
	usage: StrictUsageTotals;
	stops: StrictStopRecord[];
	lastStop: StrictStopRecord | null;
	terminalStop: StrictStopRecord | null;
	activeStop: StrictStopRecord | null;
	escalations: StrictEscalationRecord[];
}

export interface StrictProgressSnapshot {
	contractVersion: typeof STRICT_PROGRESS_CONTRACT_VERSION;
	strictProfile: "strict";
	status: "active" | "escalated" | "stopped";
	sequence: number;
	milestones: StrictMilestone[];
	omittedMilestones: number;
	latest: StrictMilestone | null;
	usefulWork: StrictUsefulWork;
	lastUsefulWorkAtMs: number;
	elapsedMs: number;
	usage: StrictUsageTotals;
	remaining: { tokens: StrictUnknownMetric; timeMs: number; workers: StrictUnknownMetric };
	reserved: { tokens: number; timeMs: number; workers: number };
	overrun: StrictOverrun;
	candidateIdentity: string | null;
	findings: StrictFindingState[];
	stop: StrictStopRecord | null;
}

export type StrictBudgetValidation =
	| { ok: true; budget: StrictBudget }
	| { ok: false; reason: string };

export type StrictReserveResult =
	| { ok: true; reservation: StrictReservation; milestone: StrictMilestone }
	| { ok: false; reason: string; stop?: StrictStopRecord; milestone?: StrictMilestone };

export interface StrictCommitResult {
	ok: boolean;
	reason?: string;
	usage: StrictUsageTotals;
	overrun: StrictOverrun;
	milestone?: StrictMilestone;
	stop?: StrictStopRecord;
}

export interface StrictStallResult {
	stalled: boolean;
	idleMs: number;
	milestone?: StrictMilestone;
	escalation?: StrictMilestone;
}

export interface StrictBudgetCheckResult {
	overrun: StrictOverrun;
	stop?: StrictStopRecord;
	stall: StrictStallResult;
}

export interface StrictStopInput {
	reason: StrictStopReason;
	detail?: string;
	unrunWork?: readonly StrictWorkItem[];
	/** Final usage observation; merged into committed totals, never zero-filled. */
	usage?: StrictUsageInput;
}

export interface StrictProgressOptions {
	/** Required unless restoring explicit state; never inferred or defaulted. */
	budget?: StrictBudget;
	/** Restore a prior ledger or resumable `model-stop.json` (object or JSON string). */
	state?: StrictProgressLedger | StrictModelStopFile | string;
	now?: () => number;
	plannedWork?: readonly StrictWorkItem[];
}

export interface StrictProgressController {
	readonly budget: Readonly<StrictBudget>;
	pinCandidate(input: {
		identity: string;
		baseRevision?: string;
		policyVersion?: string | number;
	}): StrictMilestone;
	dispatchReview(input?: {
		reviewer?: string;
		candidateIdentity?: string;
		revision?: string;
		detail?: string;
	}): StrictMilestone;
	startVerification(input: {
		id?: string;
		command?: string;
		candidateIdentity?: string;
	}): StrictMilestone;
	recordVerificationResult(input: {
		id?: string;
		status: VerificationStatus | string;
		exitCode?: number | null;
		candidateIdentity?: string;
		output?: string;
		detail?: string;
	}): StrictMilestone;
	recordFinding(input: {
		id: string;
		severity: StrictFindingSeverity;
		event: StrictFindingEvent;
		summary?: string;
		evidence?: string;
		revision?: string;
	}): StrictMilestone;
	recordWork(input: { edits?: number; verifications?: number; findings?: number }): StrictMilestone;
	reserve(input: StrictReservationRequest): StrictReserveResult;
	commit(reservationId: string, usage: StrictUsageInput): StrictCommitResult;
	detectStall(): StrictStallResult;
	checkBudgets(): StrictBudgetCheckResult;
	escalate(input: { reason: string; detail?: string }): StrictMilestone;
	stop(input: StrictStopInput): StrictStopRecord;
	resume(): boolean;
	progress(): StrictProgressSnapshot;
	getState(): StrictProgressLedger;
	getModelStop(): StrictModelStopFile | null;
	writeModelStop(stateDir: string, options?: { ledgerPath?: string }): {
		stopPath: string;
		ledgerPath: string;
		stop: StrictStopRecord;
	};
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function finiteNonNegative(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function cleanText(value: unknown, maxChars: number): string {
	const raw =
		typeof value === "string"
			? value
			: value === undefined || value === null
				? ""
				: String(value);
	const redacted = sanitizeWorkerText(raw).replace(/\s+/g, " ").trim();
	if (redacted.length <= maxChars) return redacted;
	if (maxChars <= 1) return "…";
	return `${redacted.slice(0, maxChars - 1).trimEnd()}…`;
}

function cleanOptionalText(value: unknown, maxChars: number): string | undefined {
	if (value === undefined || value === null) return undefined;
	const cleaned = cleanText(value, maxChars);
	return cleaned ? cleaned : undefined;
}

function cleanDataValue(value: unknown): StrictMilestoneValue {
	if (value === null) return null;
	if (typeof value === "boolean") return value;
	if (typeof value === "number") return Number.isFinite(value) ? value : null;
	if (value === undefined) return "unknown";
	return cleanText(value, MAX_STRICT_MILESTONE_VALUE_CHARS) || null;
}

function sanitizeData(input: Record<string, unknown>): Record<string, StrictMilestoneValue> {
	const output: Record<string, StrictMilestoneValue> = {};
	const keys = Object.keys(input)
		.filter((key) => !isSensitiveKey(key))
		.sort()
		.slice(0, MAX_STRICT_MILESTONE_DATA_KEYS);
	for (const key of keys) {
		output[cleanText(key, 64) || "field"] = cleanDataValue(input[key]);
	}
	return output;
}

function boundedStringList(values: readonly unknown[] | undefined, maxChars: number): string[] {
	if (!Array.isArray(values)) return [];
	const output: string[] = [];
	const seen = new Set<string>();
	for (const value of values) {
		const cleaned = cleanText(value, maxChars);
		if (!cleaned || seen.has(cleaned)) continue;
		seen.add(cleaned);
		output.push(cleaned);
		if (output.length >= MAX_STRICT_UNKNOWN_REASONS) break;
	}
	return output;
}

function sanitizeWorkItems(
	items: readonly StrictWorkItem[] | undefined,
	where: string,
): { items: StrictWorkItem[]; truncated: boolean } {
	if (items === undefined) return { items: [], truncated: false };
	if (!Array.isArray(items)) throw new Error(`strict-progress: ${where} must be an array`);
	const seen = new Set<string>();
	const output: StrictWorkItem[] = [];
	for (const raw of items) {
		if (!isRecord(raw)) throw new Error(`strict-progress: ${where} item must be an object`);
		const id = cleanText(raw.id, MAX_STRICT_MILESTONE_VALUE_CHARS);
		if (!id) throw new Error(`strict-progress: ${where} item id is required`);
		if (seen.has(id)) continue;
		seen.add(id);
		const label = cleanText(raw.label, MAX_STRICT_MILESTONE_VALUE_CHARS) || id;
		output.push({ id, label });
		if (output.length >= MAX_STRICT_WORK_ITEMS) break;
	}
	return { items: output, truncated: items.length > output.length };
}

/** Validate explicit user-authorized budgets; missing or fabricated authority fails closed. */
export function validateStrictBudget(input: unknown): StrictBudgetValidation {
	if (!isRecord(input)) return { ok: false, reason: "budget-missing" };
	if (input.authorizedBy !== "user") return { ok: false, reason: "budget-not-user-authorized" };
	const authorizationId = cleanText(input.authorizationId, MAX_STRICT_AUTHORIZATION_ID_CHARS);
	if (!authorizationId) return { ok: false, reason: "authorization-id-missing" };
	if (!finiteNonNegative(input.softTargetTokens)) return { ok: false, reason: "token-budget-invalid" };
	if (!finiteNonNegative(input.timeBudgetMs)) return { ok: false, reason: "time-budget-invalid" };
	if (
		typeof input.workerBudget !== "number" ||
		!Number.isSafeInteger(input.workerBudget) ||
		input.workerBudget < 0
	) {
		return { ok: false, reason: "worker-budget-invalid" };
	}
	if (
		typeof input.stallBudgetMs !== "number" ||
		!Number.isFinite(input.stallBudgetMs) ||
		input.stallBudgetMs <= 0
	) {
		return { ok: false, reason: "stall-budget-invalid" };
	}
	return {
		ok: true,
		budget: {
			authorizedBy: "user",
			authorizationId,
			softTargetTokens: input.softTargetTokens,
			timeBudgetMs: input.timeBudgetMs,
			workerBudget: input.workerBudget,
			stallBudgetMs: input.stallBudgetMs,
		},
	};
}

function metricFrom(
	value: unknown,
	reason: string,
	reasons: Set<string>,
	incomplete: boolean,
): StrictUnknownMetric {
	if (finiteNonNegative(value) && !incomplete) return value;
	reasons.add(reason);
	return "unknown";
}

function normalizeUsage(input: StrictUsageInput | undefined): StrictUsageTotals {
	const raw = isRecord(input) ? (input as Record<string, unknown>) : {};
	const reasons = new Set<string>();
	const incomplete = raw.incomplete === true;
	if (!isRecord(input)) reasons.add("usage-missing");
	if (incomplete) reasons.add("usage-incomplete");
	const totalRaw = Object.hasOwn(raw, "totalTokens") ? raw.totalTokens : raw.tokens;
	const normalized: StrictUsageTotals = {
		input: metricFrom(raw.input, "usage-input-unknown", reasons, incomplete),
		output: metricFrom(raw.output, "usage-output-unknown", reasons, incomplete),
		cacheRead: metricFrom(raw.cacheRead, "usage-cache-read-unknown", reasons, incomplete),
		cacheWrite: metricFrom(raw.cacheWrite, "usage-cache-write-unknown", reasons, incomplete),
		totalTokens: metricFrom(totalRaw, "usage-total-tokens-unknown", reasons, incomplete),
		cost: metricFrom(raw.cost, "usage-cost-unknown", reasons, incomplete),
		turns: metricFrom(raw.turns, "usage-turns-unknown", reasons, incomplete),
		workers: metricFrom(raw.workers, "usage-workers-unknown", reasons, incomplete),
		complete: false,
		unknownReasons: [],
	};
	for (const reason of boundedStringList(raw.unknownReasons, 128)) reasons.add(reason);
	normalized.unknownReasons = [...reasons].slice(0, MAX_STRICT_UNKNOWN_REASONS);
	normalized.complete =
		!incomplete &&
		normalized.unknownReasons.length === 0 &&
		normalized.input !== "unknown" &&
		normalized.output !== "unknown" &&
		normalized.cacheRead !== "unknown" &&
		normalized.cacheWrite !== "unknown" &&
		normalized.totalTokens !== "unknown" &&
		normalized.cost !== "unknown" &&
		normalized.turns !== "unknown" &&
		normalized.workers !== "unknown";
	return normalized;
}

function zeroUsage(): StrictUsageTotals {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: 0,
		turns: 0,
		workers: 0,
		complete: true,
		unknownReasons: [],
	};
}

function sumUsageMetric(a: StrictUnknownMetric, b: StrictUnknownMetric): StrictUnknownMetric {
	return typeof a === "number" && typeof b === "number" ? a + b : "unknown";
}

function addUsage(a: StrictUsageTotals, b: StrictUsageTotals): StrictUsageTotals {
	const fields = [
		"input",
		"output",
		"cacheRead",
		"cacheWrite",
		"totalTokens",
		"cost",
		"turns",
		"workers",
	] as const;
	const result: StrictUsageTotals = {
		...a,
		complete: a.complete && b.complete,
		unknownReasons: [...new Set([...a.unknownReasons, ...b.unknownReasons])].slice(
			0,
			MAX_STRICT_UNKNOWN_REASONS,
		),
	};
	for (const field of fields) result[field] = sumUsageMetric(a[field], b[field]);
	if (result.complete) {
		if (fields.some((field) => result[field] === "unknown")) {
			result.complete = false;
			if (result.unknownReasons.length === 0) result.unknownReasons = ["usage-unknown"];
		}
	}
	return result;
}

function deepClone<T>(value: T): T {
	return JSON.parse(JSON.stringify(value)) as T;
}

function validateUsageTotals(value: unknown): StrictUsageTotals {
	if (!isRecord(value)) throw new Error("strict-progress: ledger usage is invalid");
	const fields = [
		"input",
		"output",
		"cacheRead",
		"cacheWrite",
		"totalTokens",
		"cost",
		"turns",
		"workers",
	] as const;
	const output: Record<string, unknown> = {};
	for (const field of fields) {
		const fieldValue = value[field];
		if (fieldValue !== "unknown" && !finiteNonNegative(fieldValue)) {
			throw new Error(`strict-progress: ledger usage.${field} is invalid`);
		}
		output[field] = fieldValue;
	}
	return {
		input: output.input as StrictUnknownMetric,
		output: output.output as StrictUnknownMetric,
		cacheRead: output.cacheRead as StrictUnknownMetric,
		cacheWrite: output.cacheWrite as StrictUnknownMetric,
		totalTokens: output.totalTokens as StrictUnknownMetric,
		cost: output.cost as StrictUnknownMetric,
		turns: output.turns as StrictUnknownMetric,
		workers: output.workers as StrictUnknownMetric,
		complete: value.complete === true,
		unknownReasons: boundedStringList(
			Array.isArray(value.unknownReasons) ? value.unknownReasons : [],
			128,
		),
	};
}

function validateLedger(value: unknown): StrictProgressLedger {
	if (!isRecord(value)) throw new Error("strict-progress: ledger must be an object");
	if (value.kind !== STRICT_PROGRESS_LEDGER_KIND) throw new Error("strict-progress: ledger kind invalid");
	if (value.schemaVersion !== 1) throw new Error("strict-progress: ledger schema invalid");
	if (value.contractVersion !== STRICT_PROGRESS_CONTRACT_VERSION) {
		throw new Error("strict-progress: ledger contract version invalid");
	}
	if (value.strictProfile !== "strict") throw new Error("strict-progress: ledger profile invalid");
	const budgetCheck = validateStrictBudget(value.budget);
	if (!budgetCheck.ok) throw new Error(`strict-progress: ledger ${budgetCheck.reason}`);
	if (value.status !== "active" && value.status !== "escalated" && value.status !== "stopped") {
		throw new Error("strict-progress: ledger status invalid");
	}
	if (!finiteNonNegative(value.startedAtMs)) throw new Error("strict-progress: ledger startedAtMs invalid");
	if (value.activeSinceMs !== null && !finiteNonNegative(value.activeSinceMs)) {
		throw new Error("strict-progress: ledger activeSinceMs invalid");
	}
	if (!finiteNonNegative(value.elapsedMs)) throw new Error("strict-progress: ledger elapsedMs invalid");
	if (!finiteNonNegative(value.lastUsefulWorkAtMs)) {
		throw new Error("strict-progress: ledger lastUsefulWorkAtMs invalid");
	}
	if (!Array.isArray(value.milestones)) throw new Error("strict-progress: ledger milestones invalid");
	if (value.milestones.length > MAX_STRICT_MILESTONES) {
		throw new Error("strict-progress: ledger milestone history exceeds bound");
	}
	if (!Array.isArray(value.findings)) throw new Error("strict-progress: ledger findings invalid");
	if (!Array.isArray(value.plannedWork)) throw new Error("strict-progress: ledger plannedWork invalid");
	if (value.plannedWork.length > MAX_STRICT_WORK_ITEMS) {
		throw new Error("strict-progress: ledger plannedWork exceeds bound");
	}
	if (!Array.isArray(value.reservations)) throw new Error("strict-progress: ledger reservations invalid");
	if (!Array.isArray(value.committed)) throw new Error("strict-progress: ledger committed invalid");
	if (!Array.isArray(value.stops)) throw new Error("strict-progress: ledger stops invalid");
	if (!Array.isArray(value.escalations)) throw new Error("strict-progress: ledger escalations invalid");
	if (!isRecord(value.usefulWork)) throw new Error("strict-progress: ledger usefulWork invalid");
	const usefulField = (name: "edits" | "verifications" | "findings"): number => {
		const field = value.usefulWork[name];
		if (typeof field !== "number" || !Number.isSafeInteger(field) || field < 0) {
			throw new Error(`strict-progress: ledger usefulWork.${name} invalid`);
		}
		return field;
	};
	const useful: StrictUsefulWork = {
		edits: usefulField("edits"),
		verifications: usefulField("verifications"),
		findings: usefulField("findings"),
	};
	const milestones = (value.milestones as unknown[]).map((item) => {
		if (!isRecord(item)) throw new Error("strict-progress: ledger milestone invalid");
		if (!STRICT_MILESTONE_KINDS.includes(item.kind as StrictMilestoneKind)) {
			throw new Error("strict-progress: ledger milestone kind invalid");
		}
		if (!Number.isSafeInteger(item.sequence) || (item.sequence as number) <= 0) {
			throw new Error("strict-progress: ledger milestone sequence invalid");
		}
		if (!finiteNonNegative(item.at)) throw new Error("strict-progress: ledger milestone time invalid");
		const data = isRecord(item.data) ? sanitizeData(item.data) : {};
		return {
			kind: item.kind as StrictMilestoneKind,
			sequence: item.sequence as number,
			at: item.at as number,
			summary: cleanText(item.summary, MAX_STRICT_MILESTONE_SUMMARY_CHARS) || item.kind,
			data,
		};
	});
	const findings = (value.findings as unknown[]).map((item) => {
		if (!isRecord(item)) throw new Error("strict-progress: ledger finding invalid");
		const id = cleanText(item.id, MAX_STRICT_MILESTONE_VALUE_CHARS);
		if (!id) throw new Error("strict-progress: ledger finding id invalid");
		if (!["P0", "P1", "P2", "P3"].includes(item.severity as string)) {
			throw new Error("strict-progress: ledger finding severity invalid");
		}
		if (!["open", "revalidated", "closed", "blocked"].includes(item.status as string)) {
			throw new Error("strict-progress: ledger finding status invalid");
		}
		const events = Array.isArray(item.events)
			? item.events.map((event) => {
					if (
						!isRecord(event) ||
						!["opened", "revalidated", "closed", "blocked"].includes(event.event as string)
					) {
						throw new Error("strict-progress: ledger finding event invalid");
					}
					return {
						event: event.event as StrictFindingEvent,
						status: event.status as StrictFindingStatus,
						at: finiteNonNegative(event.at) ? event.at : 0,
						...(cleanOptionalText(event.summary, 200) ? { summary: cleanOptionalText(event.summary, 200) } : {}),
						...(cleanOptionalText(event.evidence, 400)
							? { evidence: cleanOptionalText(event.evidence, 400) }
							: {}),
						...(cleanOptionalText(event.revision, 160)
							? { revision: cleanOptionalText(event.revision, 160) }
							: {}),
					};
				})
			: [];
		return {
			id,
			severity: item.severity as StrictFindingSeverity,
			status: item.status as StrictFindingStatus,
			...(cleanOptionalText(item.summary, 200) ? { summary: cleanOptionalText(item.summary, 200) } : {}),
			...(cleanOptionalText(item.evidence, 400) ? { evidence: cleanOptionalText(item.evidence, 400) } : {}),
			...(cleanOptionalText(item.revision, 160) ? { revision: cleanOptionalText(item.revision, 160) } : {}),
			events,
			updatedAt: finiteNonNegative(item.updatedAt) ? item.updatedAt : 0,
		};
	});
	const planned = sanitizeWorkItems(value.plannedWork as StrictWorkItem[], "ledger plannedWork");
	const reservations = (value.reservations as unknown[]).map((item) => {
		if (!isRecord(item)) throw new Error("strict-progress: ledger reservation invalid");
		if (
			!finiteNonNegative(item.tokens) ||
			!finiteNonNegative(item.timeMs) ||
			!finiteNonNegative(item.workers)
		) {
			throw new Error("strict-progress: ledger reservation value invalid");
		}
		return {
			id: cleanText(item.id, 64),
			workId: cleanText(item.workId, MAX_STRICT_MILESTONE_VALUE_CHARS),
			label: cleanText(item.label, MAX_STRICT_MILESTONE_VALUE_CHARS),
			tokens: item.tokens,
			timeMs: item.timeMs,
			workers: item.workers,
			reservedAtMs: finiteNonNegative(item.reservedAtMs) ? item.reservedAtMs : 0,
		};
	});
	const committed = (value.committed as unknown[]).map((item) => {
		if (!isRecord(item)) throw new Error("strict-progress: ledger committed invalid");
		const overrun = validateOverrun(item.overrun);
		return {
			reservationId: cleanText(item.reservationId, 64),
			workId: cleanText(item.workId, MAX_STRICT_MILESTONE_VALUE_CHARS),
			label: cleanText(item.label, MAX_STRICT_MILESTONE_VALUE_CHARS),
			reservedTokens: finiteNonNegative(item.reservedTokens) ? item.reservedTokens : 0,
			reservedTimeMs: finiteNonNegative(item.reservedTimeMs) ? item.reservedTimeMs : 0,
			reservedWorkers: finiteNonNegative(item.reservedWorkers) ? item.reservedWorkers : 0,
			committedAtMs: finiteNonNegative(item.committedAtMs) ? item.committedAtMs : 0,
			usage: validateUsageTotals(item.usage),
			overrun,
		};
	});
	const stops = (value.stops as unknown[]).map((item) => validateStopRecord(item));
	const lastStop = value.lastStop === null ? null : validateStopRecord(value.lastStop);
	const terminalStop = value.terminalStop === null ? null : validateStopRecord(value.terminalStop);
	const activeStop =
		value.activeStop === undefined || value.activeStop === null
			? null
			: validateStopRecord(value.activeStop);
	const escalations = (value.escalations as unknown[]).map((item) => {
		if (!isRecord(item)) throw new Error("strict-progress: ledger escalation invalid");
		return {
			reason: cleanText(item.reason, 128),
			...(cleanOptionalText(item.detail, 240) ? { detail: cleanOptionalText(item.detail, 240) } : {}),
			escalatedAtMs: finiteNonNegative(item.escalatedAtMs) ? item.escalatedAtMs : 0,
			source: item.source === "stall" ? "stall" : "manual",
		};
	});
	if (
		typeof value.totalMilestones !== "number" ||
		!Number.isSafeInteger(value.totalMilestones) ||
		value.totalMilestones < 0
	) {
		throw new Error("strict-progress: ledger totalMilestones invalid");
	}
	const totalMilestones = value.totalMilestones;
	const maxSequence = milestones.reduce((max, milestone) => Math.max(max, milestone.sequence), 0);
	if (totalMilestones < maxSequence) {
		throw new Error("strict-progress: ledger milestone sequence regressed");
	}
	if (
		typeof value.omittedMilestones !== "number" ||
		!Number.isSafeInteger(value.omittedMilestones) ||
		value.omittedMilestones < 0
	) {
		throw new Error("strict-progress: ledger omittedMilestones invalid");
	}
	const omittedMilestones = value.omittedMilestones;
	return {
		schemaVersion: 1,
		kind: STRICT_PROGRESS_LEDGER_KIND,
		contractVersion: STRICT_PROGRESS_CONTRACT_VERSION,
		strictProfile: "strict",
		budget: budgetCheck.budget,
		status: value.status as StrictProgressLedger["status"],
		startedAtMs: value.startedAtMs,
		activeSinceMs: value.activeSinceMs === null ? null : value.activeSinceMs,
		elapsedMs: value.elapsedMs,
		lastUsefulWorkAtMs: value.lastUsefulWorkAtMs,
		usefulWork: useful,
		milestones,
		totalMilestones,
		omittedMilestones,
		candidateIdentity: cleanOptionalText(value.candidateIdentity, 160) ?? null,
		findings,
		plannedWork: planned.items,
		plannedWorkTruncated: value.plannedWorkTruncated === true || planned.truncated,
		reservations,
		committed,
		usage: validateUsageTotals(value.usage),
		stops,
		lastStop,
		terminalStop,
		activeStop,
		escalations,
	};
}

function validateOverrun(value: unknown): StrictOverrun {
	if (!isRecord(value)) throw new Error("strict-progress: ledger overrun invalid");
	const dimension = (raw: unknown): StrictOverrunDimension => {
		if (!isRecord(raw)) throw new Error("strict-progress: ledger overrun dimension invalid");
		const flag = raw.flag === null || typeof raw.flag === "boolean" ? raw.flag : null;
		const valueNumber = raw.value === null || finiteNonNegative(raw.value) ? raw.value : null;
		return { flag, value: valueNumber as number | null };
	};
	return {
		flag: value.flag === null || typeof value.flag === "boolean" ? value.flag : null,
		reason: cleanOptionalText(value.reason, 128) ?? null,
		tokens: dimension(value.tokens),
		time: dimension(value.time),
		workers: dimension(value.workers),
	};
}

function validateStopRecord(value: unknown): StrictStopRecord {
	if (!isRecord(value)) throw new Error("strict-progress: ledger stop record invalid");
	if (value.kind !== STRICT_MODEL_STOP_KIND) throw new Error("strict-progress: stop kind invalid");
	const unrun = sanitizeWorkItems(Array.isArray(value.unrunWork) ? value.unrunWork : [], "stop unrunWork");
	return {
		schemaVersion: 1,
		kind: STRICT_MODEL_STOP_KIND,
		authorizationId: cleanText(value.authorizationId, MAX_STRICT_AUTHORIZATION_ID_CHARS),
		reason: (STRICT_STOP_REASONS as readonly string[]).includes(value.reason as string)
			? (value.reason as StrictStopReason)
			: "review-incomplete",
		...(cleanOptionalText(value.detail, 240) ? { detail: cleanOptionalText(value.detail, 240) } : {}),
		stoppedAtMs: finiteNonNegative(value.stoppedAtMs) ? value.stoppedAtMs : 0,
		stoppedAt: cleanText(value.stoppedAt, 64) || new Date(0).toISOString(),
		unrunWork: unrun.items,
		unrunWorkTruncated: value.unrunWorkTruncated === true || unrun.truncated,
		usage: validateUsageTotals(value.usage),
		unknownReasons: boundedStringList(
			Array.isArray(value.unknownReasons) ? value.unknownReasons : [],
			128,
		),
		countsAsPassingReview: false,
		findings: Array.isArray(value.findings)
			? (value.findings as unknown[]).map((finding) => {
					if (!isRecord(finding)) throw new Error("strict-progress: stop finding invalid");
					return {
						id: cleanText(finding.id, MAX_STRICT_MILESTONE_VALUE_CHARS),
						severity: finding.severity as StrictFindingSeverity,
						status: finding.status as StrictFindingStatus,
						...(cleanOptionalText(finding.summary, 200)
							? { summary: cleanOptionalText(finding.summary, 200) }
							: {}),
						...(cleanOptionalText(finding.evidence, 400)
							? { evidence: cleanOptionalText(finding.evidence, 400) }
							: {}),
						...(cleanOptionalText(finding.revision, 160)
							? { revision: cleanOptionalText(finding.revision, 160) }
							: {}),
						events: [],
						updatedAt: finiteNonNegative(finding.updatedAt) ? finding.updatedAt : 0,
					};
				})
			: [],
		candidateIdentity: cleanOptionalText(value.candidateIdentity, 160) ?? null,
		lastMilestoneSequence: finiteNonNegative(value.lastMilestoneSequence)
			? value.lastMilestoneSequence
			: 0,
	};
}

/** Read and validate a persisted strict-progress ledger or resumable model-stop file. */
export function readStrictProgressState(filePath: string): StrictProgressLedger {
	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(filePath, "utf8"));
	} catch (error) {
		throw new Error(
			`strict-progress: unreadable state (${error instanceof Error ? error.message : String(error)})`,
		);
	}
	return coerceState(parsed);
}

export function coerceState(input: StrictProgressLedger | StrictModelStopFile | string): StrictProgressLedger {
	let value: unknown = input;
	if (typeof value === "string") {
		try {
			value = JSON.parse(value);
		} catch (error) {
			throw new Error(
				`strict-progress: corrupt state JSON (${error instanceof Error ? error.message : String(error)})`,
			);
		}
	}
	if (!isRecord(value)) throw new Error("strict-progress: state must be an object");
	if (value.kind === STRICT_MODEL_STOP_KIND) {
		if (!isRecord(value.state)) {
			throw new Error("strict-progress: model-stop is not resumable without state");
		}
		return validateLedger(value.state);
	}
	return validateLedger(value);
}

function severityRank(severity: StrictFindingSeverity): number {
	switch (severity) {
		case "P0":
			return 0;
		case "P1":
			return 1;
		case "P2":
			return 2;
		case "P3":
			return 3;
	}
}

function verificationStatusOf(raw: unknown): StrictVerificationStatus {
	if (raw === "passed" || raw === "failed") return raw;
	if (typeof raw === "string" && FAIL_OPEN_STATUSES.has(raw as VerificationStatus)) {
		return raw as VerificationStatus;
	}
	return "unknown";
}

function strictBudgetEquals(a: StrictBudget, b: StrictBudget): boolean {
	return (
		a.authorizedBy === b.authorizedBy &&
		a.authorizationId === b.authorizationId &&
		a.softTargetTokens === b.softTargetTokens &&
		a.timeBudgetMs === b.timeBudgetMs &&
		a.workerBudget === b.workerBudget &&
		a.stallBudgetMs === b.stallBudgetMs
	);
}

function atomicWrite(filePath: string, content: string): void {
	mkdirSync(path.dirname(filePath), { recursive: true });
	const tmp = `${filePath}.tmp-${process.pid}`;
	writeFileSync(tmp, content, { encoding: "utf8", mode: 0o600 });
	renameSync(tmp, filePath);
}

/**
 * Create a strict-progress controller. The created controller is the opt-in
 * strict surface; it does not alter default stall display or `warn` behavior.
 */
export function createStrictProgressController(
	options: StrictProgressOptions,
): StrictProgressController {
	const now = options.now ?? Date.now;
	if (typeof now !== "function") throw new Error("strict-progress: now must be a function");
	let budget: StrictBudget;
	let state: StrictProgressLedger;
	if (options.state !== undefined) {
		const restored = coerceState(options.state);
		if (options.budget !== undefined) {
			const check = validateStrictBudget(options.budget);
			if (!check.ok) throw new Error(`strict-progress: ${check.reason}`);
			if (!strictBudgetEquals(check.budget, restored.budget)) {
				throw new Error("strict-progress: budget-mismatch-on-restore");
			}
			budget = check.budget;
		} else {
			budget = restored.budget;
		}
		// Do not count downtime while the state was persisted as wall time.
		state = {
			...restored,
			budget,
			activeSinceMs: restored.status === "active" ? now() : null,
		};
		if (options.plannedWork !== undefined) {
			const planned = sanitizeWorkItems(options.plannedWork, "plannedWork");
			state.plannedWork = planned.items;
			state.plannedWorkTruncated = state.plannedWorkTruncated || planned.truncated;
		}
	} else {
		const check = validateStrictBudget(options.budget);
		if (!check.ok) throw new Error(`strict-progress: ${check.reason}`);
		budget = check.budget;
		const start = now();
		const planned = sanitizeWorkItems(options.plannedWork, "plannedWork");
		state = {
			schemaVersion: 1,
			kind: STRICT_PROGRESS_LEDGER_KIND,
			contractVersion: STRICT_PROGRESS_CONTRACT_VERSION,
			strictProfile: "strict",
			budget,
			status: "active",
			startedAtMs: start,
			activeSinceMs: start,
			elapsedMs: 0,
			lastUsefulWorkAtMs: start,
			usefulWork: { edits: 0, verifications: 0, findings: 0 },
			milestones: [],
			totalMilestones: 0,
			omittedMilestones: 0,
			candidateIdentity: null,
			findings: [],
			plannedWork: planned.items,
			plannedWorkTruncated: planned.truncated,
			reservations: [],
			committed: [],
			usage: zeroUsage(),
			stops: [],
			lastStop: null,
			terminalStop: null,
			activeStop: null,
			escalations: [],
		};
	}

	const currentElapsedMs = (at: number): number =>
		state.activeSinceMs === null
			? state.elapsedMs
			: state.elapsedMs + Math.max(0, at - state.activeSinceMs);

	const freezeTime = (at: number): void => {
		if (state.activeSinceMs === null) return;
		state.elapsedMs = currentElapsedMs(at);
		state.activeSinceMs = null;
	};

	const emitMilestone = (
		kind: StrictMilestoneKind,
		summary: string,
		data: Record<string, unknown>,
	): StrictMilestone => {
		const at = now();
		const sequence = state.totalMilestones + 1;
		state.totalMilestones = sequence;
		const milestone: StrictMilestone = {
			kind,
			sequence,
			at,
			summary: cleanText(summary, MAX_STRICT_MILESTONE_SUMMARY_CHARS) || kind,
			data: sanitizeData(data),
		};
		state.milestones.push(milestone);
		while (state.milestones.length > MAX_STRICT_MILESTONES) {
			state.milestones.shift();
			state.omittedMilestones += 1;
		}
		return deepClone(milestone);
	};

	const reservedSums = (): { tokens: number; timeMs: number; workers: number } => {
		let tokens = 0;
		let timeMs = 0;
		let workers = 0;
		for (const reservation of state.reservations) {
			tokens += reservation.tokens;
			timeMs += reservation.timeMs;
			workers += reservation.workers;
		}
		return { tokens, timeMs, workers };
	};

	const computeOverrun = (at: number): StrictOverrun => {
		const elapsed = currentElapsedMs(at);
		const tokens =
			state.usage.totalTokens === "unknown"
				? { flag: null, value: null }
				: state.usage.totalTokens > budget.softTargetTokens
					? { flag: true, value: state.usage.totalTokens - budget.softTargetTokens }
					: { flag: false, value: 0 };
		const time =
			elapsed > budget.timeBudgetMs
				? { flag: true, value: elapsed - budget.timeBudgetMs }
				: { flag: false, value: 0 };
		const workers =
			state.usage.workers === "unknown"
				? { flag: null, value: null }
				: state.usage.workers > budget.workerBudget
					? { flag: true, value: state.usage.workers - budget.workerBudget }
					: { flag: false, value: 0 };
		let flag: boolean | null = false;
		let reason: string | null = null;
		if (tokens.flag === true) {
			flag = true;
			reason = reason ?? "token-budget-exhausted";
		}
		if (time.flag === true) {
			flag = true;
			reason = reason ?? "time-budget-exhausted";
		}
		if (workers.flag === true) {
			flag = true;
			reason = reason ?? "worker-budget-exhausted";
		}
		if (flag === false && (tokens.flag === null || workers.flag === null)) {
			flag = null;
			reason = reason ?? "usage-unknown";
		}
		if (flag === null && reason === null) reason = "usage-unknown";
		return { flag, reason, tokens, time, workers };
	};

	const unrunItems = (explicit?: readonly StrictWorkItem[]): {
		items: StrictWorkItem[];
		truncated: boolean;
	} => {
		if (explicit !== undefined) return sanitizeWorkItems(explicit, "unrunWork");
		const started = new Set<string>();
		for (const reservation of state.reservations) started.add(reservation.workId);
		for (const record of state.committed) started.add(record.workId);
		const remaining = state.plannedWork.filter((item) => !started.has(item.id));
		const bounded = remaining.slice(0, MAX_STRICT_WORK_ITEMS);
		return {
			items: bounded,
			truncated: state.plannedWorkTruncated || remaining.length > bounded.length,
		};
	};

	const stopInternal = (input: StrictStopInput): StrictStopRecord => {
		if (state.status === "stopped" && state.activeStop) {
			return deepClone(state.activeStop);
		}
		const at = now();
		if (input.usage !== undefined) {
			state.usage = addUsage(state.usage, normalizeUsage(input.usage));
		}
		const reason: StrictStopReason = (STRICT_STOP_REASONS as readonly string[]).includes(input.reason)
			? input.reason
			: "review-incomplete";
		const detail = cleanOptionalText(input.detail, 240);
		const unrun = unrunItems(input.unrunWork);
		const usage = deepClone(state.usage);
		const unknownReasons = [
			...new Set([
				...usage.unknownReasons,
				...(unrun.items.length > 0 ? ["unrun-work-usage-unknown"] : []),
			]),
		].slice(0, MAX_STRICT_UNKNOWN_REASONS);
		const elapsed = currentElapsedMs(at);
		const milestone = emitMilestone("stop", `Stopped (${reason})`, {
			reason,
			unrunCount: unrun.items.length,
			unrunWorkTruncated: unrun.truncated,
			usageTokens: usage.totalTokens,
			usageWorkers: usage.workers,
			findingCount: state.findings.length,
			countsAsPassingReview: false,
		});
		state.elapsedMs = elapsed;
		state.activeSinceMs = null;
		state.status = "stopped";
		const record: StrictStopRecord = {
			schemaVersion: 1,
			kind: STRICT_MODEL_STOP_KIND,
			authorizationId: budget.authorizationId,
			reason,
			...(detail ? { detail } : {}),
			stoppedAtMs: at,
			stoppedAt: new Date(at).toISOString(),
			unrunWork: unrun.items,
			unrunWorkTruncated: unrun.truncated,
			usage,
			unknownReasons,
			countsAsPassingReview: false,
			findings: deepClone(state.findings),
			candidateIdentity: state.candidateIdentity,
			lastMilestoneSequence: milestone.sequence,
		};
		state.stops.push(record);
		state.lastStop = record;
		state.terminalStop = record;
		state.activeStop = record;
		return deepClone(record);
	};

	const stallCheck = (at: number): StrictStallResult => {
		const idleMs = Math.max(0, at - state.lastUsefulWorkAtMs);
		if (state.status !== "active" || idleMs < budget.stallBudgetMs) {
			return { stalled: idleMs >= budget.stallBudgetMs, idleMs };
		}
		const milestone = emitMilestone("stall-detected", `Stall detected after ${idleMs} ms without useful work`, {
			idleMs,
			stallBudgetMs: budget.stallBudgetMs,
			usefulEdits: state.usefulWork.edits,
			usefulVerifications: state.usefulWork.verifications,
			usefulFindings: state.usefulWork.findings,
			findingCount: state.findings.length,
		});
		state.status = "escalated";
		freezeTime(at);
		const escalationRecord: StrictEscalationRecord = {
			reason: "stall-budget-exceeded",
			detail: `idle=${idleMs}ms`,
			escalatedAtMs: at,
			source: "stall",
		};
		state.escalations.push(escalationRecord);
		state.activeStop = null;
		const escalation = emitMilestone("escalation", "Escalated stalled run; findings and artifacts preserved", {
			reason: escalationRecord.reason,
			idleMs,
			findingCount: state.findings.length,
			countsAsPassingReview: false,
		});
		return { stalled: true, idleMs, milestone, escalation };
	};

	const checkBudgetsInternal = (): StrictBudgetCheckResult => {
		const at = now();
		const overrun = computeOverrun(at);
		if (state.status === "active") {
			if (state.usage.complete !== true || state.usage.totalTokens === "unknown" || state.usage.workers === "unknown") {
				return {
					overrun,
					stop: stopInternal({ reason: "usage-unknown", detail: "usage accounting incomplete" }),
					stall: { stalled: false, idleMs: Math.max(0, at - state.lastUsefulWorkAtMs) },
				};
			}
			if (state.usage.totalTokens >= budget.softTargetTokens) {
				return {
					overrun,
					stop: stopInternal({
						reason: "token-budget-exhausted",
						detail: `tokens=${state.usage.totalTokens}`,
					}),
					stall: { stalled: false, idleMs: Math.max(0, at - state.lastUsefulWorkAtMs) },
				};
			}
			if (state.usage.workers >= budget.workerBudget) {
				return {
					overrun,
					stop: stopInternal({
						reason: "worker-budget-exhausted",
						detail: `workers=${state.usage.workers}`,
					}),
					stall: { stalled: false, idleMs: Math.max(0, at - state.lastUsefulWorkAtMs) },
				};
			}
			if (currentElapsedMs(at) >= budget.timeBudgetMs) {
				return {
					overrun,
					stop: stopInternal({
						reason: "time-budget-exhausted",
						detail: `elapsed=${currentElapsedMs(at)}`,
					}),
					stall: { stalled: false, idleMs: Math.max(0, at - state.lastUsefulWorkAtMs) },
				};
			}
			const stall = stallCheck(at);
			return { overrun, stall };
		}
		return { overrun, stall: stallCheck(at) };
	};

	const snapshotState = (): StrictProgressLedger => {
		const at = now();
		const frozen = deepClone(state);
		if (frozen.activeSinceMs !== null) {
			frozen.elapsedMs = currentElapsedMs(at);
			frozen.activeSinceMs = at;
		}
		return frozen;
	};

	const controller: StrictProgressController = {
		budget: Object.freeze({ ...budget }),
		pinCandidate(input) {
			if (!isRecord(input)) throw new Error("strict-progress: candidate input is required");
			const identity = cleanText(input.identity, MAX_STRICT_MILESTONE_VALUE_CHARS);
			if (!identity) throw new Error("strict-progress: candidate identity is required");
			state.candidateIdentity = identity;
			state.lastUsefulWorkAtMs = now();
			return emitMilestone("candidate-pinned", `Candidate pinned: ${identity}`, {
				candidateIdentity: identity,
				...(input.baseRevision !== undefined ? { baseRevision: input.baseRevision } : {}),
				...(input.policyVersion !== undefined ? { policyVersion: input.policyVersion } : {}),
			});
		},
		dispatchReview(input = {}) {
			const candidateIdentity =
				cleanOptionalText(input.candidateIdentity, MAX_STRICT_MILESTONE_VALUE_CHARS) ??
				state.candidateIdentity ??
				"unknown";
			const reviewer = cleanOptionalText(input.reviewer, 80);
			const detail = cleanOptionalText(input.detail, 240);
			state.lastUsefulWorkAtMs = now();
			return emitMilestone("review-dispatch", `Review dispatched${reviewer ? ` (${reviewer})` : ""}`, {
				reviewer: reviewer ?? "unknown",
				candidateIdentity,
				...(input.revision !== undefined ? { revision: input.revision } : {}),
				...(detail ? { detail } : {}),
			});
		},
		startVerification(input) {
			if (!isRecord(input)) throw new Error("strict-progress: verification input is required");
			const id = cleanOptionalText(input.id, 64) ?? "verification";
			const command = cleanOptionalText(input.command, 160);
			const candidateIdentity =
				cleanOptionalText(input.candidateIdentity, MAX_STRICT_MILESTONE_VALUE_CHARS) ??
				state.candidateIdentity ??
				"unknown";
			state.lastUsefulWorkAtMs = now();
			return emitMilestone("verification-start", `Verification started: ${id}`, {
				verificationId: id,
				candidateIdentity,
				...(command ? { command } : {}),
			});
		},
		recordVerificationResult(input) {
			if (!isRecord(input)) throw new Error("strict-progress: verification result is required");
			const status = verificationStatusOf(input.status);
			const verified = status === "passed";
			const exitCode =
				typeof input.exitCode === "number" && Number.isFinite(input.exitCode)
					? input.exitCode
					: input.exitCode === null
						? null
						: "unknown";
			const id = cleanOptionalText(input.id, 64) ?? "verification";
			const candidateIdentity =
				cleanOptionalText(input.candidateIdentity, MAX_STRICT_MILESTONE_VALUE_CHARS) ??
				state.candidateIdentity ??
				"unknown";
			const output = cleanOptionalText(input.output, 160);
			const detail = cleanOptionalText(input.detail, 160);
			state.lastUsefulWorkAtMs = now();
			if (verified) state.usefulWork.verifications += 1;
			const milestone = emitMilestone(
				"verification-result",
				`Verification ${status}${verified ? " (verified)" : " (unverified)"}: ${id}`,
				{
					verificationId: id,
					candidateIdentity,
					status,
					verified,
					exitCode,
					...(output ? { output } : {}),
					...(detail ? { detail } : {}),
				},
			);
			if (!verified) {
				// Non-pass statuses are safety boundaries, never finding closure.
				emitMilestone("escalation", `Verification ${status} is unverified; review findings unchanged`, {
					verificationId: id,
					status,
					verified: false,
					findingCount: state.findings.length,
					closureAllowed: false,
				});
			}
			return milestone;
		},
		recordFinding(input) {
			if (!isRecord(input)) throw new Error("strict-progress: finding input is required");
			const id = cleanText(input.id, MAX_STRICT_MILESTONE_VALUE_CHARS);
			if (!id) throw new Error("strict-progress: finding id is required");
			if (!["P0", "P1", "P2", "P3"].includes(input.severity)) {
				throw new Error("strict-progress: finding severity invalid");
			}
			if (!["opened", "revalidated", "closed", "blocked"].includes(input.event)) {
				throw new Error("strict-progress: finding event invalid");
			}
			const event = input.event;
			const statusForEvent: StrictFindingStatus =
				event === "opened" ? "open" : event === "revalidated" ? "revalidated" : event;
			const at = now();
			const existing = state.findings.find((finding) => finding.id === id);
			const summary = cleanOptionalText(input.summary, 200);
			const evidence = cleanOptionalText(input.evidence, 400);
			const revision = cleanOptionalText(input.revision, 160);
			let effectiveSeverity = input.severity;
			if (existing && severityRank(existing.severity) < severityRank(input.severity)) {
				// Preserve the no-downgrade rule on the progress ledger too.
				effectiveSeverity = existing.severity;
			}
			const eventRecord: StrictFindingEventRecord = {
				event,
				status: statusForEvent,
				at,
				...(summary ? { summary } : {}),
				...(evidence ? { evidence } : {}),
				...(revision ? { revision } : {}),
			};
			if (existing) {
				existing.severity = effectiveSeverity;
				existing.status = statusForEvent;
				if (summary) existing.summary = summary;
				if (evidence) existing.evidence = evidence;
				if (revision) existing.revision = revision;
				existing.events.push(eventRecord);
				existing.updatedAt = at;
			} else {
				state.findings.push({
					id,
					severity: effectiveSeverity,
					status: statusForEvent,
					...(summary ? { summary } : {}),
					...(evidence ? { evidence } : {}),
					...(revision ? { revision } : {}),
					events: [eventRecord],
					updatedAt: at,
				});
			}
			state.usefulWork.findings += 1;
			state.lastUsefulWorkAtMs = at;
			const kindByEvent: Record<StrictFindingEvent, StrictMilestoneKind> = {
				opened: "finding-opened",
				revalidated: "finding-revalidated",
				closed: "finding-closed",
				blocked: "finding-blocked",
			};
			return emitMilestone(
				kindByEvent[event],
				`Finding ${id} ${event} (${effectiveSeverity})`,
				{
					findingId: id,
					severity: effectiveSeverity,
					findingStatus: statusForEvent,
					...(summary ? { summary } : {}),
					...(revision ? { revision } : {}),
				},
			);
		},
		recordWork(input) {
			if (!isRecord(input)) throw new Error("strict-progress: work input is required");
			const edits = input.edits ?? 0;
			const verifications = input.verifications ?? 0;
			const findings = input.findings ?? 0;
			for (const [name, value] of [
				["edits", edits],
				["verifications", verifications],
				["findings", findings],
			] as const) {
				if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
					throw new Error(`strict-progress: ${name} must be a non-negative integer`);
				}
			}
			const total = edits + verifications + findings;
			if (total > 0) {
				state.usefulWork.edits += edits;
				state.usefulWork.verifications += verifications;
				state.usefulWork.findings += findings;
				state.lastUsefulWorkAtMs = now();
			}
			return emitMilestone("work-recorded", `Useful work: ${edits} edit(s), ${verifications} verification(s), ${findings} finding(s)`, {
				edits,
				verifications,
				findings,
				usefulEdits: state.usefulWork.edits,
				usefulVerifications: state.usefulWork.verifications,
				usefulFindings: state.usefulWork.findings,
			});
		},
		reserve(input) {
			if (!isRecord(input)) return { ok: false, reason: "reservation-invalid" };
			if (state.status !== "active") {
				return {
					ok: false,
					reason: state.status === "stopped" ? "stopped" : "escalated",
				};
			}
			const at = now();
			const stall = stallCheck(at);
			if (stall.stalled) {
				return { ok: false, reason: "escalated", milestone: stall.milestone, stop: undefined };
			}
			const tokens =
				typeof input.tokens === "number" && finiteNonNegative(input.tokens)
					? input.tokens
					: null;
			const timeMs =
				typeof input.timeMs === "number" && finiteNonNegative(input.timeMs)
					? input.timeMs
					: null;
			const workersRaw = input.workers === undefined ? 1 : input.workers;
			const workers =
				typeof workersRaw === "number" &&
				Number.isSafeInteger(workersRaw) &&
				workersRaw >= 0
					? workersRaw
					: null;
			if (tokens === null || timeMs === null || workers === null) {
				const stop = stopInternal({
					reason: "reservation-incomplete",
					detail: "reservation usage/budget values are unknown or invalid",
				});
				return { ok: false, reason: "reservation-incomplete", stop };
			}
			if (state.usage.complete !== true || state.usage.totalTokens === "unknown" || state.usage.workers === "unknown") {
				const stop = stopInternal({
					reason: "usage-unknown",
					detail: "committed usage is unknown; refusing new reservation",
				});
				return { ok: false, reason: "usage-unknown", stop };
			}
			const elapsed = currentElapsedMs(at);
			const reserved = reservedSums();
			if (state.usage.totalTokens >= budget.softTargetTokens) {
				const stop = stopInternal({
					reason: "token-budget-exhausted",
					detail: `tokens=${state.usage.totalTokens}`,
				});
				return { ok: false, reason: "token-budget-exhausted", stop };
			}
			if (state.usage.workers >= budget.workerBudget) {
				const stop = stopInternal({
					reason: "worker-budget-exhausted",
					detail: `workers=${state.usage.workers}`,
				});
				return { ok: false, reason: "worker-budget-exhausted", stop };
			}
			if (elapsed >= budget.timeBudgetMs) {
				const stop = stopInternal({
					reason: "time-budget-exhausted",
					detail: `elapsed=${elapsed}`,
				});
				return { ok: false, reason: "time-budget-exhausted", stop };
			}
			const requestedTokens = state.usage.totalTokens + reserved.tokens + tokens;
			const requestedTime = elapsed + reserved.timeMs + timeMs;
			const requestedWorkers = state.usage.workers + reserved.workers + workers;
			if (
				requestedTokens > budget.softTargetTokens ||
				requestedTime > budget.timeBudgetMs ||
				requestedWorkers > budget.workerBudget
			) {
				const stop = stopInternal({
					reason: "reservation-exceeds-budget",
					detail: `tokens=${requestedTokens}/${budget.softTargetTokens} time=${requestedTime}/${budget.timeBudgetMs} workers=${requestedWorkers}/${budget.workerBudget}`,
				});
				return { ok: false, reason: "reservation-exceeds-budget", stop };
			}
			const workId =
				cleanOptionalText(input.workId, MAX_STRICT_MILESTONE_VALUE_CHARS) ??
				`work-${state.committed.length + state.reservations.length + 1}`;
			const label =
				cleanOptionalText(input.label, MAX_STRICT_MILESTONE_VALUE_CHARS) ?? workId;
			const reservationId = `reservation-${state.reservations.length + state.committed.length + 1}`;
			const reservation: StrictReservation = {
				id: reservationId,
				workId,
				label,
				tokens,
				timeMs,
				workers,
				reservedAtMs: at,
			};
			state.reservations.push(reservation);
			const milestone = emitMilestone("budget-reserved", `Budget reserved for ${workId}`, {
				reservationId,
				workId,
				label,
				tokens,
				timeMs,
				workers,
			});
			return { ok: true, reservation: deepClone(reservation), milestone };
		},
		commit(reservationId, usageInput) {
			if (typeof reservationId !== "string" || !reservationId.trim()) {
				return {
					ok: false,
					reason: "reservation-not-found",
					usage: deepClone(state.usage),
					overrun: computeOverrun(now()),
				};
			}
			const index = state.reservations.findIndex((reservation) => reservation.id === reservationId);
			if (index < 0) {
				return {
					ok: false,
					reason: "reservation-not-found",
					usage: deepClone(state.usage),
					overrun: computeOverrun(now()),
				};
			}
			const at = now();
			const reservation = state.reservations[index]!;
			state.reservations.splice(index, 1);
			const usage = normalizeUsage(usageInput);
			state.usage = addUsage(state.usage, usage);
			const overrun = computeOverrun(at);
			const milestone = emitMilestone("budget-committed", `Budget committed for ${reservation.workId}`, {
				reservationId,
				workId: reservation.workId,
				tokens: usage.totalTokens,
				cost: usage.cost,
				turns: usage.turns,
				workers: usage.workers,
				usageComplete: usage.complete,
				overrunFlag: overrun.flag ?? "unknown",
				overrunReason: overrun.reason ?? "none",
			});
			state.committed.push({
				reservationId,
				workId: reservation.workId,
				label: reservation.label,
				reservedTokens: reservation.tokens,
				reservedTimeMs: reservation.timeMs,
				reservedWorkers: reservation.workers,
				committedAtMs: at,
				usage,
				overrun,
			});
			let stop: StrictStopRecord | undefined;
			if (state.usage.complete !== true || state.usage.totalTokens === "unknown" || state.usage.workers === "unknown") {
				stop = stopInternal({
					reason: "usage-unknown",
					detail: "in-flight work returned unknown usage; stopping further starts",
				});
			} else if (state.usage.totalTokens >= budget.softTargetTokens) {
				stop = stopInternal({
					reason: "token-budget-exhausted",
					detail: `in-flight tokens=${state.usage.totalTokens}`,
				});
			} else if (state.usage.workers >= budget.workerBudget) {
				stop = stopInternal({
					reason: "worker-budget-exhausted",
					detail: `in-flight workers=${state.usage.workers}`,
				});
			} else if (currentElapsedMs(at) >= budget.timeBudgetMs) {
				stop = stopInternal({
					reason: "time-budget-exhausted",
					detail: `in-flight elapsed=${currentElapsedMs(at)}`,
				});
			}
			return {
				ok: true,
				usage: deepClone(state.usage),
				overrun,
				milestone,
				...(stop ? { stop } : {}),
			};
		},
		detectStall() {
			return stallCheck(now());
		},
		checkBudgets() {
			return checkBudgetsInternal();
		},
		escalate(input) {
			if (!isRecord(input)) throw new Error("strict-progress: escalation input is required");
			const reason = cleanText(input.reason, 128);
			if (!reason) throw new Error("strict-progress: escalation reason is required");
			const detail = cleanOptionalText(input.detail, 240);
			const at = now();
			if (state.status === "escalated" && state.escalations.at(-1)?.reason === reason) {
				const prior = [...state.milestones]
					.reverse()
					.find((milestone) => milestone.kind === "escalation");
				if (prior) return deepClone(prior);
			}
			if (state.status !== "stopped") {
				state.status = "escalated";
				freezeTime(at);
				state.activeStop = null;
			}
			state.escalations.push({
				reason,
				...(detail ? { detail } : {}),
				escalatedAtMs: at,
				source: "manual",
			});
			return emitMilestone("escalation", `Escalated: ${reason}`, {
				reason,
				...(detail ? { detail } : {}),
				findingCount: state.findings.length,
				countsAsPassingReview: false,
			});
		},
		stop(input) {
			if (!isRecord(input)) throw new Error("strict-progress: stop input is required");
			return stopInternal(input);
		},
		resume() {
			if (state.status === "active") return false;
			const at = now();
			state.status = "active";
			state.activeSinceMs = at;
			state.activeStop = null;
			state.terminalStop = null;
			state.lastUsefulWorkAtMs = at;
			emitMilestone("resume", "Strict run resumed; preserved findings and artifacts retained", {
				findingCount: state.findings.length,
				remainingSequence: state.totalMilestones,
				lastStopReason: state.lastStop?.reason ?? "none",
			});
			return true;
		},
		progress() {
			const at = now();
			const overrun = computeOverrun(at);
			const reserved = reservedSums();
			const remainingTokens =
				state.usage.totalTokens === "unknown"
					? "unknown"
					: budget.softTargetTokens - state.usage.totalTokens;
			const remainingWorkers =
				state.usage.workers === "unknown"
					? "unknown"
					: budget.workerBudget - state.usage.workers;
			return {
				contractVersion: STRICT_PROGRESS_CONTRACT_VERSION,
				strictProfile: "strict",
				status: state.status,
				sequence: state.totalMilestones,
				milestones: deepClone(state.milestones),
				omittedMilestones: state.omittedMilestones,
				latest: state.milestones.length > 0 ? deepClone(state.milestones[state.milestones.length - 1]!) : null,
				usefulWork: deepClone(state.usefulWork),
				lastUsefulWorkAtMs: state.lastUsefulWorkAtMs,
				elapsedMs: currentElapsedMs(at),
				usage: deepClone(state.usage),
				remaining: {
					tokens: remainingTokens,
					timeMs: budget.timeBudgetMs - currentElapsedMs(at),
					workers: remainingWorkers,
				},
				reserved,
				overrun,
				candidateIdentity: state.candidateIdentity,
				findings: deepClone(state.findings),
				stop: state.activeStop ? deepClone(state.activeStop) : null,
			};
		},
		getState() {
			return snapshotState();
		},
		getModelStop() {
			const stop = state.activeStop ?? state.lastStop;
			if (!stop) return null;
			return { ...deepClone(stop), state: snapshotState() };
		},
		writeModelStop(stateDir, writeOptions = {}) {
			if (typeof stateDir !== "string" || !stateDir.trim()) {
				throw new Error("strict-progress: stateDir is required");
			}
			const stop = state.activeStop ?? state.lastStop;
			if (!stop) throw new Error("strict-progress: no stop recorded");
			const stateSnapshot = snapshotState();
			const stopPath = path.join(stateDir, "model-stop.json");
			const ledgerPath = writeOptions.ledgerPath ?? path.join(stateDir, "ledger.json");
			const modelStop: StrictModelStopFile = { ...deepClone(stop), state: stateSnapshot };
			atomicWrite(stopPath, `${JSON.stringify(modelStop, null, 2)}\n`);
			atomicWrite(ledgerPath, `${JSON.stringify(stateSnapshot, null, 2)}\n`);
			return { stopPath, ledgerPath, stop: deepClone(stop) };
		},
	};
	return controller;
}
