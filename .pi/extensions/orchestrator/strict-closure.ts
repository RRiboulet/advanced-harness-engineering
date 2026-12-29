/**
 * W3-R1 strict finding closure controller (explicit opt-in only).
 *
 * The default delegation/review ledger remains unchanged (`warn`,
 * `adaptiveGuidance: false`, existing findings semantics). Trusted callers opt
 * into strict closure by constructing this programmatic controller, pinning an
 * independent reviewer run to one opaque candidate identity before dispatch,
 * and settling review reports through the controller. Report-supplied
 * provenance/candidate fields are never trusted.
 *
 * A fixed/disproved finding is bound to the pinned candidate ID and controller
 * provenance. Any later candidate mutation reopens those closures as stale
 * blocking findings (P3 stays non-blocking). Missing pins, self/coder review,
 * incomplete/failed/timeout/truncated/unavailable runs, and attempt caps fail
 * closed without closing anything. Exact user overrides still go through the
 * existing trusted `acceptReviewFindingsByUser` channel.
 */

import {
	acceptReviewFindingsByUser,
	invalidateStaleReviewClosures,
	isStrictReviewerRole,
	mergeStrictReviewFindings,
	normalizeStrictCandidateId,
	normalizeStrictClosureProvenance,
	openBlockingFindings,
	type ReviewFindingClosureProvenance,
	type ReviewFindingRecord,
	type ReviewReportLike,
	type StrictReviewFindingsResult,
} from "./review-findings.ts";
import {
	recordStrictReviewSettlement,
	type DelegationConfig,
	type DelegationState,
	type GitCheckIgnoreRunner,
} from "./delegation.ts";
import type { RunSettledPayload } from "./events.ts";

export const STRICT_CLOSURE_VERSION = 1;
export type StrictReviewSettlementResult = StrictReviewFindingsResult;

export interface StrictReviewerPinInput {
	runId: string;
	/** Candidate identity at dispatch time; defaults to the controller's current candidate. */
	candidateId?: string;
	role: string;
	reviewer?: string;
	provider?: string;
	model?: string;
	independent?: boolean;
	policyDigest?: string;
	attestationId?: string;
}

export type StrictReviewerPinResult =
	| { ok: true; provenance: ReviewFindingClosureProvenance }
	| { ok: false; error: string };

export interface StrictClosureControllerOptions {
	changeKey: string;
	candidateId?: string;
	/** Trusted callback for the current candidate identity. */
	getCandidateId?: () => string;
	now?: () => number;
	maxAttempts?: number;
	findings?: readonly ReviewFindingRecord[];
}

export interface StrictSettlementInput {
	runId: string;
	status?: RunSettledPayload["status"];
	report?: ReviewReportLike | unknown;
	reportComplete?: boolean;
	timedOut?: boolean;
	truncated?: boolean;
	unavailable?: boolean;
	attempt?: number;
	maxAttempts?: number;
	attemptCapExhausted?: boolean;
	candidateId?: string;
	settledRole?: string;
	revision?: string;
	now?: number;
}

export interface StrictDelegationSettlementInput {
	state: DelegationState;
	config: DelegationConfig;
	payload: RunSettledPayload;
	projectVerifyCmd?: string | null;
	fallbackCwd?: string;
	branchEntries?: readonly unknown[];
	gitCheckIgnoreRunner?: GitCheckIgnoreRunner;
	reportComplete?: boolean;
	timedOut?: boolean;
	truncated?: boolean;
	unavailable?: boolean;
	attempt?: number;
	maxAttempts?: number;
	attemptCapExhausted?: boolean;
	revision?: string;
	now?: number;
}

export interface StrictUserOverrideInput {
	reason?: string;
	findingIds?: Iterable<string>;
	now?: number;
}

export interface StrictClosureController {
	readonly changeKey: string;
	readonly version: typeof STRICT_CLOSURE_VERSION;
	pinReviewer(input: StrictReviewerPinInput): StrictReviewerPinResult;
	getPin(runId: string): ReviewFindingClosureProvenance | undefined;
	getCandidateId(): string | undefined;
	setCandidate(candidateId: string, now?: number): StrictReviewFindingsResult;
	reconcile(candidateId?: string, now?: number): StrictReviewFindingsResult;
	settleReview(input: StrictSettlementInput): StrictReviewFindingsResult;
	settleDelegation(input: StrictDelegationSettlementInput): StrictReviewFindingsResult;
	acceptUserOverride(input: StrictUserOverrideInput): ReviewFindingRecord[];
	getFindings(): ReviewFindingRecord[];
	getOpenBlockingFindings(): ReviewFindingRecord[];
	getOpenNonBlockingFindings(): ReviewFindingRecord[];
	getLastSettlement(): StrictReviewFindingsResult | undefined;
	isBlocked(): boolean;
	isSignedOff(): boolean;
}

function normalizePinInput(
	input: StrictReviewerPinInput,
	fallbackCandidateId: string | undefined,
): { ok: true; provenance: ReviewFindingClosureProvenance } | { ok: false; error: string } {
	if (!input || typeof input !== "object") return { ok: false, error: "reviewer pin input required" };
	const runId = typeof input.runId === "string" ? input.runId.trim() : "";
	if (!runId) return { ok: false, error: "pinned runId required" };
	const role = typeof input.role === "string" ? input.role.trim().toLowerCase() : "";
	if (!isStrictReviewerRole(role)) {
		return { ok: false, error: "strict closure requires an independent reviewer or security-reviewer role" };
	}
	if (input.independent === false) {
		return { ok: false, error: "self-review provenance cannot be pinned for strict closure" };
	}
	const candidateId = normalizeStrictCandidateId(input.candidateId ?? fallbackCandidateId);
	if (!candidateId) return { ok: false, error: "candidate identity required when pinning a reviewer" };
	const provider = typeof input.provider === "string" ? input.provider.trim() : "";
	const model = typeof input.model === "string" ? input.model.trim() : "";
	const reviewer =
		(typeof input.reviewer === "string" && input.reviewer.trim()) ||
		[provider, model].filter(Boolean).join("/") ||
		`pinned:${runId}`;
	const provenance = normalizeStrictClosureProvenance({
		source: "strict-controller",
		runId,
		candidateId,
		role,
		reviewer,
		independent: true,
		...(typeof input.policyDigest === "string" && input.policyDigest.trim()
			? { policyDigest: input.policyDigest }
			: {}),
		...(typeof input.attestationId === "string" && input.attestationId.trim()
			? { attestationId: input.attestationId }
			: {}),
	});
	if (!provenance) return { ok: false, error: "invalid reviewer provenance" };
	return { ok: true, provenance };
}

function samePin(a: ReviewFindingClosureProvenance, b: ReviewFindingClosureProvenance): boolean {
	return (
		a.source === b.source &&
		a.runId === b.runId &&
		a.candidateId === b.candidateId &&
		a.role === b.role &&
		a.reviewer === b.reviewer &&
		a.independent === b.independent &&
		a.policyDigest === b.policyDigest &&
		a.attestationId === b.attestationId
	);
}

function openNonBlockingFindings(findings: readonly ReviewFindingRecord[], changeKey: string): ReviewFindingRecord[] {
	return findings.filter(
		(finding) =>
			finding.changeKey === changeKey && finding.disposition === "open" && finding.severity === "P3",
	);
}

function rejectedResult(
	changeKey: string,
	candidateId: string,
	findings: ReviewFindingRecord[],
	invalidatedFindingIds: string[],
	reason: string,
): StrictReviewFindingsResult {
	return {
		changeKey,
		candidateId,
		accepted: false,
		ready: false,
		blocking: true,
		findings,
		openBlocking: openBlockingFindings(findings, changeKey),
		openNonBlocking: openNonBlockingFindings(findings, changeKey),
		closedFindingIds: [],
		invalidatedFindingIds,
		reason,
	};
}

export function createStrictClosureController(
	options: StrictClosureControllerOptions,
): StrictClosureController {
	const changeKey = typeof options.changeKey === "string" ? options.changeKey.trim() : "";
	if (!changeKey) throw new Error("strict closure controller requires a changeKey");
	const nowFn = options.now ?? (() => Date.now());
	let currentCandidateId = normalizeStrictCandidateId(options.candidateId);
	let findings: ReviewFindingRecord[] = (options.findings ?? []).map((finding) => ({ ...finding }));
	const pins = new Map<string, ReviewFindingClosureProvenance>();
	const attemptsByCandidate = new Map<string, number>();
	let lastResult: StrictReviewFindingsResult | undefined;
	let lastReportStatus = "";

	const readCandidate = (): string | undefined => {
		if (options.getCandidateId) {
			try {
				const live = normalizeStrictCandidateId(options.getCandidateId());
				if (live) {
					if (currentCandidateId && live !== currentCandidateId) {
						advanceCandidate(live, nowFn());
					} else if (!currentCandidateId) {
						currentCandidateId = live;
					}
				}
			} catch {
				// A failed candidate read fails closed below when no valid candidate exists.
			}
		}
		return currentCandidateId || undefined;
	};

	const reconcileLedger = (candidateId: string, now: number) => {
		const reconciled = invalidateStaleReviewClosures(findings, changeKey, candidateId, now);
		findings = reconciled.findings;
		return reconciled;
	};

	const advanceCandidate = (candidateId: string, now: number): StrictReviewFindingsResult => {
		const normalized = normalizeStrictCandidateId(candidateId);
		if (!normalized) {
			return rejectedResult(changeKey, "", findings, [], "strict candidate identity required");
		}
		currentCandidateId = normalized;
		const reconciled = reconcileLedger(normalized, now);
		const result = rejectedResult(
			changeKey,
			normalized,
			findings,
			reconciled.invalidatedFindingIds,
			reconciled.invalidatedFindingIds.length > 0
				? "candidate mutated; prior closures are stale until independently revalidated"
				: "candidate requires independent review on the exact final identity",
		);
		lastResult = result;
		lastReportStatus = "";
		return result;
	};

	const resolveCandidate = (requested: string | undefined, now: number): string => {
		const before = readCandidate();
		const explicit = normalizeStrictCandidateId(requested);
		if (explicit && explicit !== before) {
			advanceCandidate(explicit, now);
			return explicit;
		}
		if (explicit) return explicit;
		if (before) return before;
		return "";
	};

	const nextAttempt = (candidateId: string, explicit: number | undefined): number => {
		if (typeof explicit === "number" && Number.isFinite(explicit) && explicit >= 0) {
			attemptsByCandidate.set(candidateId, Math.max(attemptsByCandidate.get(candidateId) ?? 0, explicit));
			return explicit;
		}
		const next = (attemptsByCandidate.get(candidateId) ?? 0) + 1;
		attemptsByCandidate.set(candidateId, next);
		return next;
	};

	const updateAfterOverride = (deferred: boolean): void => {
		const openBlocking = openBlockingFindings(findings, changeKey);
		const openNonBlocking = openNonBlockingFindings(findings, changeKey);
		if (lastResult) {
			const candidateId = currentCandidateId || lastResult.candidateId;
			const blocking = openBlocking.length > 0 || !lastResult.accepted;
			const ready =
				!blocking &&
				openBlocking.length === 0 &&
				(lastReportStatus === "ok" || lastResult.ready || deferred);
			lastResult = {
				...lastResult,
				candidateId,
				findings,
				openBlocking,
				openNonBlocking,
				blocking,
				ready,
			};
		}
	};

	const controller: StrictClosureController = {
		changeKey,
		version: STRICT_CLOSURE_VERSION,
		pinReviewer(input) {
			const fallback = currentCandidateId || readCandidate();
			const normalized = normalizePinInput(input, fallback);
			if (!normalized.ok) return normalized;
			const existing = pins.get(normalized.provenance.runId);
			if (existing && !samePin(existing, normalized.provenance)) {
				return { ok: false, error: "runId is already pinned to different reviewer provenance" };
			}
			pins.set(normalized.provenance.runId, normalized.provenance);
			return normalized;
		},
		getPin(runId) {
			return pins.get(typeof runId === "string" ? runId.trim() : "");
		},
		getCandidateId() {
			return readCandidate();
		},
		setCandidate(candidateId, now) {
			return advanceCandidate(candidateId, now ?? nowFn());
		},
		reconcile(candidateId, now) {
			const at = now ?? nowFn();
			if (candidateId !== undefined) return advanceCandidate(candidateId, at);
			const candidate = readCandidate() ?? "";
			if (!candidate) {
				const reconciled = invalidateStaleReviewClosures(findings, changeKey, "", at);
				findings = reconciled.findings;
				lastResult = rejectedResult(changeKey, "", findings, reconciled.invalidatedFindingIds, "strict candidate identity required");
				return lastResult;
			}
			const reconciled = reconcileLedger(candidate, at);
			const openBlocking = openBlockingFindings(findings, changeKey);
			const openNonBlocking = openNonBlockingFindings(findings, changeKey);
			const previous = lastResult;
			const result: StrictReviewFindingsResult = previous
				? {
						...previous,
						candidateId: candidate,
						findings,
						openBlocking,
						openNonBlocking,
						invalidatedFindingIds: reconciled.invalidatedFindingIds,
						blocking: previous.blocking || reconciled.invalidatedFindingIds.length > 0,
						ready: previous.ready && reconciled.invalidatedFindingIds.length === 0 && openBlocking.length === 0,
					}
				: rejectedResult(changeKey, candidate, findings, reconciled.invalidatedFindingIds, "review required on exact candidate");
			lastResult = result;
			return result;
		},
		settleReview(input) {
			const at = input.now ?? nowFn();
			const candidateId = resolveCandidate(input.candidateId, at);
			const runId = typeof input.runId === "string" ? input.runId.trim() : "";
			const status = input.status ?? "completed";
			const attempt = candidateId ? nextAttempt(candidateId, input.attempt) : input.attempt;
			const pin = pins.get(runId);
			const maxAttempts = input.maxAttempts ?? options.maxAttempts;
			const result = mergeStrictReviewFindings(findings, input.report as ReviewReportLike | undefined, {
				changeKey,
				candidateId,
				provenance: pin,
				now: at,
				runId: runId || undefined,
				revision: input.revision,
				settlementStatus: status,
				settledRole: input.settledRole,
				reportComplete: input.reportComplete,
				timedOut: input.timedOut,
				truncated: input.truncated,
				unavailable: input.unavailable,
				attempt,
				maxAttempts,
				attemptCapExhausted: input.attemptCapExhausted,
			});
			findings = result.findings;
			lastResult = result;
			lastReportStatus =
				result.accepted && input.report && typeof (input.report as ReviewReportLike).status === "string"
					? String((input.report as ReviewReportLike).status).trim().toLowerCase()
					: "";
			return result;
		},
		settleDelegation(input) {
			const at = input.now ?? input.payload.finishedAt ?? nowFn();
			const candidateId = resolveCandidate(undefined, at);
			const runId = typeof input.payload.runId === "string" ? input.payload.runId.trim() : "";
			const attempt = candidateId ? nextAttempt(candidateId, input.attempt) : input.attempt;
			const pin = pins.get(runId);
			const maxAttempts = input.maxAttempts ?? options.maxAttempts;
			const result = recordStrictReviewSettlement(
				input.state,
				input.config,
				input.payload,
				{
					candidateId,
					provenance: pin,
					reportComplete: input.reportComplete,
					timedOut: input.timedOut,
					truncated: input.truncated,
					unavailable: input.unavailable,
					attempt,
					maxAttempts,
					attemptCapExhausted: input.attemptCapExhausted,
					revision: input.revision,
				},
				{
					projectVerifyCmd: input.projectVerifyCmd,
					fallbackCwd: input.fallbackCwd,
					branchEntries: input.branchEntries,
					gitCheckIgnoreRunner: input.gitCheckIgnoreRunner,
				},
			);
			findings = result.findings;
			lastResult = result;
			lastReportStatus =
				result.accepted && input.payload.report && typeof input.payload.report.status === "string"
					? input.payload.report.status.trim().toLowerCase()
					: "";
			return result;
		},
		acceptUserOverride(input) {
			const before = new Map(findings.map((finding) => [finding.id, finding.disposition] as const));
			findings = acceptReviewFindingsByUser(findings, changeKey, {
				reason: input.reason,
				findingIds: input.findingIds,
				now: input.now ?? nowFn(),
			});
			const deferred = findings.some(
				(finding) =>
					finding.disposition === "deferred" &&
					before.get(finding.id) !== "deferred",
			);
			if (deferred) updateAfterOverride(true);
			return findings;
		},
		getFindings() {
			return findings.map((finding) => ({ ...finding }));
		},
		getOpenBlockingFindings() {
			return openBlockingFindings(findings, changeKey);
		},
		getOpenNonBlockingFindings() {
			return openNonBlockingFindings(findings, changeKey);
		},
		getLastSettlement() {
			return lastResult;
		},
		isSignedOff() {
			const candidateId = readCandidate();
			return Boolean(
				candidateId &&
					lastResult &&
					lastResult.accepted &&
					lastResult.ready &&
					!lastResult.blocking &&
					lastResult.candidateId === candidateId &&
					lastResult.openBlocking.length === 0 &&
					openBlockingFindings(findings, changeKey).length === 0,
			);
		},
		isBlocked() {
			return !controller.isSignedOff();
		},
	};
	return controller;
}
