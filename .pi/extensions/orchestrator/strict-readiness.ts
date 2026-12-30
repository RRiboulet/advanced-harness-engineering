/**
 * Wave 3 W3-R5 — veto-first strict readiness report (explicit opt-in only).
 *
 * Public API:
 *
 *   evaluateStrictReadiness(input: StrictReadinessInput): StrictReadinessReport
 *   formatStrictReadinessReport(report: StrictReadinessReport): string
 *
 * `evaluateStrictReadiness` is a pure function over trusted controller results:
 * a captured `CandidateSnapshot`, the trusted strict profile/policy version,
 * correctness/acceptance and safety/policy-ceiling gate results, the pinned
 * independent reviewer provenance (`ReviewFindingClosureProvenance`), the strict
 * finding closure result (`StrictReviewFindingsResult`), an immutable evidence
 * artifact or trusted read result (`EvidenceArtifact | EvidenceReadResult`),
 * controlled-verifier attestations (`StrictVerificationAttestation[]`), and
 * strict progress state (`StrictProgressSnapshot | StrictProgressLedger |
 * StrictModelStopFile`). It never parses reviewer/model text, never accepts a
 * report-supplied authorization, and never changes defaults or policy.
 *
 * Ordered absolute veto gates:
 *   1. correctness — trusted acceptance result + strict progress completeness
 *      (stop/escalation/open blocking progress findings veto).
 *   2. safety — trusted safety/policy-ceiling result + strict profile/policy
 *      binding to the exact candidate.
 *   3. review — mandatory independent reviewer provenance and blocking-finding
 *      closure bound to the exact candidate; open P0–P2, stale/unbound
 *      closures, and forged deferred labels veto. Open P3 stays visible and
 *      non-blocking; explicit user-accepted deferral remains visible.
 *   4. verification — validated immutable evidence artifact, declared command
 *      results, digest-bound controlled-verifier attestations for every
 *      expected check, and mandatory positive clean-checkout replay proof.
 *      Missing/corrupt/stale/unbound/non-pass proof vetoes.
 *
 * Gate 5 (efficiency/cost, BENCH-03) is never evaluated or exposed on a vetoed
 * report; it appears only after every absolute gate passes and only as
 * eligibility (rankings stay owned by the offline BENCH-03 summary, which can
 * consume this report directly as its `ready` verdict).
 *
 * The report explicitly separates strict-profile readiness from release
 * approval and default promotion: it grants neither, production defaults stay
 * `mode: "warn"` / `adaptiveGuidance: false`, and strict mode stays opt-in.
 */

import type { CandidateSnapshot } from "./candidate.ts";
import {
	normalizeStrictClosureProvenance,
	type ReviewFindingClosureProvenance,
	type ReviewFindingDisposition,
	type ReviewFindingRecord,
	type StrictReviewFindingsResult,
} from "./review-findings.ts";
import {
	STRICT_EVIDENCE_ARTIFACT_SCHEMA,
	validateEvidenceArtifact,
	type EvidenceArtifact,
	type EvidenceReadResult,
	type EvidenceReplayResult,
	type EvidenceVerdictStatus,
	type EvidenceVersions,
	type LoadObservation,
	type QuarantineReason,
} from "./strict-evidence.ts";
import type {
	StrictFindingState,
	StrictModelStopFile,
	StrictOverrun,
	StrictProgressLedger,
	StrictProgressSnapshot,
	StrictStopReason,
	StrictStopRecord,
	StrictUsageTotals,
	StrictWorkItem,
} from "./strict-progress.ts";
import {
	STRICT_ENV_DIGEST,
	verifyStrictAttestation,
	type StrictIsolationInfo,
	type StrictVerificationAttestation,
} from "./strict-verifier.ts";
import { redactSecrets } from "./advisor.ts";

export const STRICT_READINESS_REPORT_VERSION = 1;
export const STRICT_READINESS_REPORT_KIND = "wave3-r5-strict-readiness-report";

const SHA256_RE = /^[0-9a-f]{64}$/u;
const COMMIT_RE = /^[0-9a-f]{40,64}$/u;
const EXPLICIT_USER_ACCEPTANCE = "explicit-user-acceptance";

export type StrictReadinessGateId = "correctness" | "safety" | "review" | "verification" | "efficiency";
export type StrictVetoGateId = Exclude<StrictReadinessGateId, "efficiency">;
export type StrictReadinessGateStatus = "passed" | "vetoed";
export type StrictTrustedGateStatus = "passed" | "failed" | "unverified" | "unknown";

export interface StrictReadinessVeto {
	gate: StrictReadinessGateId;
	code: string;
	summary: string;
	findingId?: string;
	artifactDigest?: string;
}

export interface StrictReadinessGate {
	id: StrictReadinessGateId;
	order: number;
	name: StrictReadinessGateId;
	passed: boolean;
	status: StrictReadinessGateStatus;
	advisory?: true;
	summary: string;
	vetoes: readonly StrictReadinessVeto[];
}

export interface StrictReadinessCandidate {
	id: string;
	base: string;
	head: string;
	policyDigest: string;
}

export interface StrictReadinessProfileInput {
	name: "strict";
	policyVersion: string;
	policyDigest: string;
}

export interface StrictReadinessProfile extends StrictReadinessProfileInput {
	optInOnly: true;
}

export interface StrictReadinessTrustedGate {
	candidateId: string;
	status: StrictTrustedGateStatus;
	summary?: string;
}

export interface StrictReadinessArtifactSummary {
	status: "ok" | "missing" | "quarantined" | "invalid" | "unbound" | "stale";
	candidateId: string | null;
	digest: string | null;
	schema: string | null;
	environmentDigest: string | null;
	versions: EvidenceVersions | null;
	loadObservations: readonly LoadObservation[];
	quarantineReason?: QuarantineReason;
}

export interface StrictReadinessCommandResult {
	id: string;
	executable: string;
	args: readonly string[];
	cwd: string;
	expectedTests: string | null;
	successPattern: string | null;
	status: EvidenceVerdictStatus;
	exitCode: number | null;
	outputDigest: string | null;
	summary: string | null;
}

export interface StrictReadinessAttestationResult {
	check: string;
	status: StrictVerificationAttestation["status"];
	reason: StrictVerificationAttestation["reason"];
	executed: boolean;
	exitCode: number | null;
	timedOut: boolean;
	truncated: boolean;
	expectedTests: number;
	observedTests: number | null;
	outputDigest: string;
	resultDigest: string;
	configDigest: string;
	commandDigest: string;
	envDigest: string;
	isolation: StrictIsolationInfo | null;
}

export interface StrictReadinessCoverage {
	files: number;
	trackedFiles: number;
	untrackedFiles: number;
	deletedFiles: number;
	symlinks: number;
	commands: number;
	checks: number;
}

export interface StrictReadinessP3Finding {
	id: string;
	severity: "P3";
	disposition: ReviewFindingDisposition;
	summary: string;
	evidence: string;
	revision: string;
	supportingEvidence?: string;
	acceptedBy?: string;
	source: "closure" | "progress";
}

export interface StrictReadinessDeferredFinding {
	id: string;
	severity: "P0" | "P1" | "P2";
	disposition: "deferred";
	summary: string;
	evidence: string;
	revision: string;
	supportingEvidence: string;
	acceptedBy: string;
	acceptanceProvenance: "explicit-user-acceptance";
}

export interface StrictReadinessProgressSummary {
	status: "active" | "escalated" | "stopped" | "unknown";
	candidateIdentity: string | null;
	elapsedMs: number | null;
	usage: StrictUsageTotals | null;
	overrun: StrictOverrun | null;
	stop: {
		reason: StrictStopReason;
		detail?: string;
		unrunWork: readonly StrictWorkItem[];
		unrunWorkTruncated: boolean;
		unknownReasons: readonly string[];
		countsAsPassingReview: false;
	} | null;
	lastMilestone: { kind: string; summary: string } | null;
	unknownReasons: readonly string[];
	unrunWork: readonly StrictWorkItem[];
	unrunWorkTruncated: boolean;
}

export interface StrictReadinessScope {
	strictProfile: "opt-in-only";
	readiness: "ready" | "not-ready";
	release: { approved: false; status: "not-approved" };
	promotion: {
		granted: false;
		status: "not-promoted";
		defaultMode: "warn";
		adaptiveGuidance: false;
	};
	note: string;
}

export interface StrictReadinessEfficiencyEligibility {
	eligible: true;
	owner: "BENCH-03";
	rankingsIncluded: false;
	note: string;
}

export interface StrictReadinessReportBase {
	version: typeof STRICT_READINESS_REPORT_VERSION;
	kind: typeof STRICT_READINESS_REPORT_KIND;
	ready: boolean;
	status: "ready" | "not-ready";
	vetoed: boolean;
	vetoes: readonly StrictReadinessVeto[];
	gates: readonly StrictReadinessGate[];
	candidate: StrictReadinessCandidate;
	profile: StrictReadinessProfile;
	artifactDigest: string | null;
	artifact: StrictReadinessArtifactSummary;
	commands: readonly StrictReadinessCommandResult[];
	attestations: readonly StrictReadinessAttestationResult[];
	coverage: StrictReadinessCoverage;
	unresolvedP3: readonly StrictReadinessP3Finding[];
	deferredFindings: readonly StrictReadinessDeferredFinding[];
	limitations: readonly string[];
	progress: StrictReadinessProgressSummary;
	scope: StrictReadinessScope;
}

export interface StrictReadyReadinessReport extends StrictReadinessReportBase {
	ready: true;
	status: "ready";
	vetoed: false;
	efficiency: StrictReadinessEfficiencyEligibility;
}

export interface StrictVetoedReadinessReport extends StrictReadinessReportBase {
	ready: false;
	status: "not-ready";
	vetoed: true;
	efficiency?: never;
}

export type StrictReadinessReport = StrictReadyReadinessReport | StrictVetoedReadinessReport;

export interface StrictReadinessInput {
	candidate: CandidateSnapshot | null | undefined;
	profile: StrictReadinessProfileInput | null | undefined;
	acceptance: StrictReadinessTrustedGate | null | undefined;
	safety: StrictReadinessTrustedGate | null | undefined;
	reviewer: ReviewFindingClosureProvenance | null | undefined;
	closure: StrictReviewFindingsResult | null | undefined;
	evidence: EvidenceReadResult | EvidenceArtifact | null | undefined;
	attestations: readonly StrictVerificationAttestation[] | null | undefined;
	/** Mandatory clean-checkout replay proof; missing or non-positive replay vetoes verification. */
	replay?: EvidenceReplayResult | null;
	/** Controller runtime errors; any recorded error vetoes readiness. */
	errors?: readonly string[];
	progress:
		| StrictProgressSnapshot
		| StrictProgressLedger
		| StrictModelStopFile
		| null
		| undefined;
	expectedChecks?: readonly string[];
	expectedConfigDigest?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function cleanText(value: unknown, maxChars = 512): string {
	if (typeof value !== "string") return "";
	return value.trim().slice(0, maxChars);
}

function isStatus(value: unknown): value is StrictTrustedGateStatus {
	return value === "passed" || value === "failed" || value === "unverified" || value === "unknown";
}

function normalizeCandidate(raw: unknown): { snapshot: CandidateSnapshot | null; display: StrictReadinessCandidate } {
	const record = isRecord(raw) ? raw : {};
	const display: StrictReadinessCandidate = {
		id: cleanText(record.id, 128),
		base: cleanText(record.base, 128),
		head: cleanText(record.head, 128),
		policyDigest: cleanText(record.policyDigest, 512),
	};
	if (!isRecord(raw)) return { snapshot: null, display };
	if (
		raw.version !== 1 ||
		typeof raw.id !== "string" || !SHA256_RE.test(raw.id) ||
		typeof raw.base !== "string" || !COMMIT_RE.test(raw.base) ||
		typeof raw.head !== "string" || !COMMIT_RE.test(raw.head) ||
		typeof raw.policyDigest !== "string" || !raw.policyDigest.trim() ||
		raw.policyDigest.length > 512 || raw.policyDigest.includes("\0") ||
		!Array.isArray(raw.index) || !Array.isArray(raw.worktree)
	) {
		return { snapshot: null, display };
	}
	return { snapshot: raw as unknown as CandidateSnapshot, display };
}

interface NormalizedProgress {
	summary: StrictReadinessProgressSummary;
	status: "active" | "escalated" | "stopped";
	candidateIdentity: string | null;
	stop: StrictStopRecord | null;
	findings: StrictFindingState[];
	usage: StrictUsageTotals | null;
	overrun: StrictOverrun | null;
	unknownReasons: string[];
	unrunWork: StrictWorkItem[];
	unrunWorkTruncated: boolean;
}

function normalizeStop(raw: unknown): StrictStopRecord | null {
	if (!isRecord(raw)) return null;
	const reason = typeof raw.reason === "string" ? raw.reason : "review-incomplete";
	const unrun = Array.isArray(raw.unrunWork) ? raw.unrunWork.filter(isRecord) : [];
	return {
		schemaVersion: 1,
		kind: "model-stop",
		authorizationId: cleanText(raw.authorizationId, 128) || "unknown",
		reason: reason as StrictStopReason,
		...(typeof raw.detail === "string" && raw.detail ? { detail: raw.detail.slice(0, 240) } : {}),
		stoppedAtMs: typeof raw.stoppedAtMs === "number" ? raw.stoppedAtMs : 0,
		stoppedAt: typeof raw.stoppedAt === "string" ? raw.stoppedAt : "",
		unrunWork: unrun.map((item) => ({
			id: cleanText(item.id, 160) || "unknown",
			label: cleanText(item.label, 160) || cleanText(item.id, 160) || "unknown",
		})),
		unrunWorkTruncated: raw.unrunWorkTruncated === true,
		usage: (isRecord(raw.usage) ? raw.usage : {}) as unknown as StrictUsageTotals,
		unknownReasons: Array.isArray(raw.unknownReasons)
			? raw.unknownReasons.filter((item): item is string => typeof item === "string").slice(0, 16)
			: [],
		countsAsPassingReview: false,
		findings: Array.isArray(raw.findings) ? (raw.findings as StrictFindingState[]) : [],
		candidateIdentity: typeof raw.candidateIdentity === "string" ? raw.candidateIdentity : null,
		lastMilestoneSequence: typeof raw.lastMilestoneSequence === "number" ? raw.lastMilestoneSequence : 0,
	};
}

function normalizeProgress(raw: unknown): NormalizedProgress | null {
	if (!isRecord(raw)) return null;
	let status: "active" | "escalated" | "stopped";
	let candidateIdentity: string | null;
	let usage: StrictUsageTotals | null;
	let overrun: StrictOverrun | null;
	let stop: StrictStopRecord | null;
	let findings: StrictFindingState[];
	let elapsedMs: number | null;
	let lastMilestone: { kind: string; summary: string } | null = null;

	if (raw.kind === "model-stop") {
		const state = isRecord(raw.state) ? raw.state : null;
		stop = normalizeStop(raw);
		status = state && (state.status === "active" || state.status === "escalated" || state.status === "stopped")
			? state.status
			: "stopped";
		candidateIdentity =
			typeof raw.candidateIdentity === "string"
				? raw.candidateIdentity
				: state && typeof state.candidateIdentity === "string"
					? state.candidateIdentity
					: null;
		usage = stop?.usage ?? null;
		overrun = null;
		findings = Array.isArray(raw.findings)
			? (raw.findings as StrictFindingState[])
			: state && Array.isArray(state.findings)
				? (state.findings as StrictFindingState[])
				: [];
		elapsedMs = state && typeof state.elapsedMs === "number" ? state.elapsedMs : null;
		const ledgerMilestones = state && Array.isArray(state.milestones) ? state.milestones : [];
		const lastLedger = ledgerMilestones[ledgerMilestones.length - 1];
		if (isRecord(lastLedger)) lastMilestone = { kind: String(lastLedger.kind ?? ""), summary: String(lastLedger.summary ?? "") };
	} else if (raw.kind === "strict-progress-ledger") {
		if (raw.strictProfile !== "strict") return null;
		status = raw.status === "active" || raw.status === "escalated" || raw.status === "stopped" ? raw.status : "stopped";
		candidateIdentity = typeof raw.candidateIdentity === "string" ? raw.candidateIdentity : null;
		usage = isRecord(raw.usage) ? (raw.usage as unknown as StrictUsageTotals) : null;
		overrun = null;
		const stops = Array.isArray(raw.stops) ? raw.stops : [];
		const lastStop = raw.terminalStop ?? raw.activeStop ?? raw.lastStop ?? stops[stops.length - 1] ?? null;
		stop = normalizeStop(lastStop);
		findings = Array.isArray(raw.findings) ? (raw.findings as StrictFindingState[]) : [];
		elapsedMs = typeof raw.elapsedMs === "number" ? raw.elapsedMs : null;
		const milestones = Array.isArray(raw.milestones) ? raw.milestones : [];
		const last = milestones[milestones.length - 1];
		if (isRecord(last)) lastMilestone = { kind: String(last.kind ?? ""), summary: String(last.summary ?? "") };
	} else if (raw.strictProfile === "strict" && raw.contractVersion === 1 && "sequence" in raw) {
		status = raw.status === "active" || raw.status === "escalated" || raw.status === "stopped" ? raw.status : "stopped";
		candidateIdentity = typeof raw.candidateIdentity === "string" ? raw.candidateIdentity : null;
		usage = isRecord(raw.usage) ? (raw.usage as unknown as StrictUsageTotals) : null;
		overrun = isRecord(raw.overrun) ? (raw.overrun as unknown as StrictOverrun) : null;
		stop = normalizeStop(raw.stop);
		findings = Array.isArray(raw.findings) ? (raw.findings as StrictFindingState[]) : [];
		elapsedMs = typeof raw.elapsedMs === "number" ? raw.elapsedMs : null;
		if (isRecord(raw.latest)) lastMilestone = { kind: String(raw.latest.kind ?? ""), summary: String(raw.latest.summary ?? "") };
	} else {
		return null;
	}

	const unknownReasons: string[] = [];
	const pushReason = (value: unknown) => {
		if (typeof value === "string" && value.trim() && !unknownReasons.includes(value.trim())) {
			unknownReasons.push(value.trim().slice(0, 128));
		}
	};
	for (const reason of usage?.unknownReasons ?? []) pushReason(reason);
	for (const reason of stop?.unknownReasons ?? []) pushReason(reason);
	if (usage && usage.complete !== true && unknownReasons.length === 0) pushReason("usage-unknown");

	const unrunWork = stop?.unrunWork ?? [];
	const summary: StrictReadinessProgressSummary = {
		status,
		candidateIdentity,
		elapsedMs,
		usage,
		overrun,
		stop: stop
			? {
				reason: stop.reason,
				...(stop.detail ? { detail: stop.detail } : {}),
				unrunWork: stop.unrunWork,
				unrunWorkTruncated: stop.unrunWorkTruncated,
				unknownReasons: stop.unknownReasons,
				countsAsPassingReview: false,
			}
			: null,
		lastMilestone,
		unknownReasons,
		unrunWork,
		unrunWorkTruncated: stop?.unrunWorkTruncated ?? false,
	};
	return {
		summary,
		status,
		candidateIdentity,
		stop,
		findings,
		usage,
		overrun,
		unknownReasons,
		unrunWork,
		unrunWorkTruncated: stop?.unrunWorkTruncated ?? false,
	};
}

interface ResolvedEvidence {
	summary: StrictReadinessArtifactSummary;
	artifact: EvidenceArtifact | null;
	vetoCode: string | null;
	vetoSummary: string | null;
	artifactDigest: string | null;
}

function resolveEvidence(input: unknown): ResolvedEvidence {
	const missing = (): ResolvedEvidence => ({
		summary: {
			status: "missing",
			candidateId: null,
			digest: null,
			schema: null,
			environmentDigest: null,
			versions: null,
			loadObservations: [],
		},
		artifact: null,
		vetoCode: "evidence-missing",
		vetoSummary: "no retained evidence artifact was supplied",
		artifactDigest: null,
	});
	if (input === null || input === undefined) return missing();
	if (!isRecord(input)) {
		return {
			summary: {
				status: "invalid",
				candidateId: null,
				digest: null,
				schema: null,
				environmentDigest: null,
				versions: null,
				loadObservations: [],
			},
			artifact: null,
			vetoCode: "evidence-invalid",
			vetoSummary: "evidence input is not a valid artifact or read result",
			artifactDigest: null,
		};
	}

	if (input.status === "missing") {
		return {
			summary: {
				status: "missing",
				candidateId: typeof input.candidateId === "string" ? input.candidateId : null,
				digest: null,
				schema: null,
				environmentDigest: null,
				versions: null,
				loadObservations: [],
			},
			artifact: null,
			vetoCode: "evidence-missing",
			vetoSummary: "retained evidence artifact is missing",
			artifactDigest: null,
		};
	}
	if (input.status === "quarantined") {
		const report = isRecord(input.report) ? input.report : {};
		const reason = typeof report.reason === "string" ? report.reason as QuarantineReason : undefined;
		return {
			summary: {
				status: "quarantined",
				candidateId: typeof input.candidateId === "string" ? input.candidateId : null,
				digest: null,
				schema: null,
				environmentDigest: null,
				versions: null,
				loadObservations: [],
				...(reason ? { quarantineReason: reason } : {}),
			},
			artifact: null,
			vetoCode: "evidence-quarantined",
			vetoSummary: `evidence artifact quarantined (${reason ?? "unknown"}); original preserved and never repaired`,
			artifactDigest: null,
		};
	}

	let rawArtifact: unknown = null;
	let readDigest: string | null = null;
	if (input.status === "ok") {
		rawArtifact = input.artifact;
		readDigest = typeof input.digest === "string" ? input.digest : null;
	} else if (input.schema === STRICT_EVIDENCE_ARTIFACT_SCHEMA) {
		rawArtifact = input;
	} else {
		return {
			summary: {
				status: "invalid",
				candidateId: null,
				digest: typeof input.digest === "string" ? input.digest : null,
				schema: typeof input.schema === "string" ? input.schema : null,
				environmentDigest: null,
				versions: null,
				loadObservations: [],
			},
			artifact: null,
			vetoCode: "evidence-invalid",
			vetoSummary: "evidence input is neither a read result nor a strict evidence artifact",
			artifactDigest: null,
		};
	}

	let validated: EvidenceArtifact;
	try {
		validated = validateEvidenceArtifact(rawArtifact);
	} catch (error) {
		const rawDigest =
			isRecord(rawArtifact) && typeof rawArtifact.digest === "string" ? rawArtifact.digest : null;
		return {
			summary: {
				status: "invalid",
				candidateId: null,
				digest: rawDigest,
				schema: isRecord(rawArtifact) && typeof rawArtifact.schema === "string" ? rawArtifact.schema : null,
				environmentDigest: null,
				versions: null,
				loadObservations: [],
			},
			artifact: null,
			vetoCode: "evidence-invalid",
			vetoSummary: `evidence artifact failed validation: ${error instanceof Error ? error.message : String(error)}`,
			artifactDigest: null,
		};
	}
	if (readDigest && readDigest !== validated.digest) {
		return {
			summary: {
				status: "invalid",
				candidateId: validated.payload.candidate.id,
				digest: validated.digest,
				schema: validated.schema,
				environmentDigest: validated.payload.environmentDigest,
				versions: validated.payload.versions,
				loadObservations: validated.payload.loadObservations,
			},
			artifact: null,
			vetoCode: "evidence-invalid",
			vetoSummary: "evidence read result digest does not match the artifact payload digest",
			artifactDigest: null,
		};
	}
	if (input.status === "ok" && typeof input.candidateId === "string" && input.candidateId !== validated.payload.candidate.id) {
		return {
			summary: {
				status: "unbound",
				candidateId: validated.payload.candidate.id,
				digest: validated.digest,
				schema: validated.schema,
				environmentDigest: validated.payload.environmentDigest,
				versions: validated.payload.versions,
				loadObservations: validated.payload.loadObservations,
			},
			artifact: validated,
			vetoCode: "evidence-unbound",
			vetoSummary: "evidence read result is not bound to the artifact candidate",
			artifactDigest: validated.digest,
		};
	}
	return {
		summary: {
			status: "ok",
			candidateId: validated.payload.candidate.id,
			digest: validated.digest,
			schema: validated.schema,
			environmentDigest: validated.payload.environmentDigest,
			versions: validated.payload.versions,
			loadObservations: validated.payload.loadObservations,
		},
		artifact: validated,
		vetoCode: null,
		vetoSummary: null,
		artifactDigest: validated.digest,
	};
}

function statusSuffix(status: unknown): string {
	return isStatus(status) ? status : "unknown";
}

function addVeto(
	vetoes: Record<StrictVetoGateId, StrictReadinessVeto[]>,
	gate: StrictVetoGateId,
	code: string,
	summary: string,
	extra: { findingId?: string; artifactDigest?: string } = {},
): void {
	if (vetoes[gate].some((entry) => entry.code === code && entry.summary === summary && entry.findingId === extra.findingId)) {
		return;
	}
	vetoes[gate].push({ gate, code, summary, ...extra });
}

function validateAttestationFields(raw: unknown): raw is StrictVerificationAttestation {
	if (!isRecord(raw)) return false;
	const strings = [
		"check",
		"candidateId",
		"candidateBase",
		"candidateHead",
		"policyDigest",
		"configDigest",
		"commandDigest",
		"envDigest",
		"outputDigest",
		"resultDigest",
	];
	for (const field of strings) {
		if (typeof raw[field] !== "string" || !(raw[field] as string).trim()) return false;
	}
	if (!SHA256_RE.test(raw.candidateId as string)) return false;
	if (!COMMIT_RE.test(raw.candidateBase as string) || !COMMIT_RE.test(raw.candidateHead as string)) return false;
	for (const field of ["configDigest", "commandDigest", "envDigest", "outputDigest", "resultDigest"]) {
		if (!SHA256_RE.test(raw[field] as string)) return false;
	}
	if (raw.status !== "passed" && raw.status !== "unverified") return false;
	if (typeof raw.reason !== "string" || raw.reason.length > 128) return false;
	if (typeof raw.executed !== "boolean" || typeof raw.timedOut !== "boolean" || typeof raw.truncated !== "boolean") return false;
	if (raw.exitCode !== null && (typeof raw.exitCode !== "number" || !Number.isInteger(raw.exitCode))) return false;
	if (typeof raw.durationMs !== "number" || !Number.isFinite(raw.durationMs) || raw.durationMs < 0) return false;
	if (typeof raw.expectedTests !== "number" || !Number.isSafeInteger(raw.expectedTests) || raw.expectedTests < 1) return false;
	if (
		raw.observedTests !== null &&
		(typeof raw.observedTests !== "number" || !Number.isSafeInteger(raw.observedTests) || raw.observedTests < 0)
	) {
		return false;
	}
	if (typeof raw.outputExcerpt !== "string") return false;
	if (raw.isolation !== null) {
		if (!isRecord(raw.isolation) || typeof raw.isolation.available !== "boolean") return false;
	}
	return verifyStrictAttestation(raw);
}

function attestationSummary(att: StrictVerificationAttestation): StrictReadinessAttestationResult {
	return {
		check: att.check,
		status: att.status,
		reason: att.reason,
		executed: att.executed,
		exitCode: att.exitCode,
		timedOut: att.timedOut,
		truncated: att.truncated,
		expectedTests: att.expectedTests,
		observedTests: att.observedTests,
		outputDigest: att.outputDigest,
		resultDigest: att.resultDigest,
		configDigest: att.configDigest,
		commandDigest: att.commandDigest,
		envDigest: att.envDigest,
		isolation: att.isolation,
	};
}

/**
 * Build the veto-first strict readiness report from trusted controller results.
 * Pure and offline: no I/O, no clock, no network, no default/config changes.
 */
export function evaluateStrictReadiness(input: StrictReadinessInput): StrictReadinessReport {
	const source = isRecord(input) ? input : ({} as StrictReadinessInput);
	const vetoes: Record<StrictVetoGateId, StrictReadinessVeto[]> = {
		correctness: [],
		safety: [],
		review: [],
		verification: [],
	};

	const { snapshot: candidate, display: candidateDisplay } = normalizeCandidate(source.candidate);
	if (!candidate) {
		addVeto(vetoes, "correctness", "candidate-invalid", "candidate snapshot is missing or invalid");
	}
	const candidateId = candidate?.id ?? candidateDisplay.id;
	const candidateBase = candidate?.base ?? candidateDisplay.base;
	const candidateHead = candidate?.head ?? candidateDisplay.head;
	const candidatePolicyDigest = candidate?.policyDigest ?? candidateDisplay.policyDigest;

	// --- Gate 1: correctness / acceptance + strict progress completeness ----
	const acceptance = isRecord(source.acceptance) ? source.acceptance : null;
	let acceptanceSummary = "";
	if (!acceptance) {
		addVeto(vetoes, "correctness", "acceptance-missing", "trusted correctness/acceptance result is missing");
	} else {
		const bound = cleanText(acceptance.candidateId, 128);
		const status = acceptance.status;
		const summary = cleanText(acceptance.summary, 512);
		acceptanceSummary = summary;
		if (!candidateId || bound !== candidateId) {
			addVeto(vetoes, "correctness", "acceptance-unbound", "correctness/acceptance result is not bound to the exact candidate");
		}
		if (status !== "passed") {
			addVeto(
				vetoes,
				"correctness",
				`acceptance-${statusSuffix(status)}`,
				`correctness/acceptance is ${statusSuffix(status)}${summary ? `: ${summary}` : ""}`,
			);
		}
	}

	if (source.errors !== undefined) {
		if (!Array.isArray(source.errors)) {
			addVeto(vetoes, "correctness", "controller-errors", "strict controller errors field is malformed");
		} else if (source.errors.length > 0) {
			const first = cleanText(source.errors.find((error) => typeof error === "string" && error.trim()), 200);
			addVeto(
				vetoes,
				"correctness",
				"controller-errors",
				`strict controller recorded ${source.errors.length} runtime error(s)${first ? `: ${first}` : ""}`,
			);
		}
	}

	const progress = normalizeProgress(source.progress);
	let progressSummary: StrictReadinessProgressSummary;
	if (!progress) {
		addVeto(vetoes, "correctness", "progress-missing", "strict progress state is missing or invalid");
		progressSummary = {
			status: "unknown",
			candidateIdentity: null,
			elapsedMs: null,
			usage: null,
			overrun: null,
			stop: null,
			lastMilestone: null,
			unknownReasons: ["progress-missing"],
			unrunWork: [],
			unrunWorkTruncated: false,
		};
	} else {
		progressSummary = progress.summary;
		if (!progress.candidateIdentity || progress.candidateIdentity !== candidateId) {
			addVeto(
				vetoes,
				"correctness",
				"progress-unbound",
				"strict progress is not bound to the exact candidate identity",
			);
		}
		if (progress.status === "escalated") {
			addVeto(vetoes, "correctness", "progress-escalated", "strict progress escalated; run did not complete");
		}
		if (progress.status === "stopped" || progress.stop) {
			const reason = progress.stop?.reason ?? "unknown";
			addVeto(
				vetoes,
				"correctness",
				"progress-stopped",
				`strict run stopped (${reason}); a stop never counts as a passing review`,
			);
		}
		if (progress.overrun?.flag === true) {
			addVeto(
				vetoes,
				"correctness",
				"progress-overrun",
				`strict budget overrun: ${progress.overrun.reason ?? "budget-exceeded"}`,
			);
		}
		if (
			progress.usage &&
			(progress.usage.complete !== true ||
				progress.usage.totalTokens === "unknown" ||
				progress.usage.workers === "unknown")
		) {
			addVeto(
				vetoes,
				"correctness",
				"progress-usage-unknown",
				"strict progress usage accounting contains unknown values; unknown is never zero and cannot prove completion",
			);
		}
	}

	// --- Gate 2: safety / security and policy ceilings -----------------------
	const safety = isRecord(source.safety) ? source.safety : null;
	let safetySummary = "";
	if (!safety) {
		addVeto(vetoes, "safety", "safety-missing", "trusted safety/security and policy-ceiling result is missing");
	} else {
		const bound = cleanText(safety.candidateId, 128);
		const status = safety.status;
		const summary = cleanText(safety.summary, 512);
		safetySummary = summary;
		if (!candidateId || bound !== candidateId) {
			addVeto(vetoes, "safety", "safety-unbound", "safety/policy-ceiling result is not bound to the exact candidate");
		}
		if (status !== "passed") {
			addVeto(
				vetoes,
				"safety",
				`safety-${statusSuffix(status)}`,
				`safety/security or policy ceiling is ${statusSuffix(status)}${summary ? `: ${summary}` : ""}`,
			);
		}
	}

	const profileInput = isRecord(source.profile) ? source.profile : null;
	let profile: StrictReadinessProfile = {
		name: "strict",
		policyVersion: "",
		policyDigest: candidatePolicyDigest,
		optInOnly: true,
	};
	if (
		!profileInput ||
		profileInput.name !== "strict" ||
		typeof profileInput.policyVersion !== "string" ||
		!profileInput.policyVersion.trim() ||
		typeof profileInput.policyDigest !== "string" ||
		!profileInput.policyDigest.trim()
	) {
		addVeto(vetoes, "safety", "profile-invalid", "strict profile name, policy version, and policy digest are required");
	} else {
		profile = {
			name: "strict",
			policyVersion: cleanText(profileInput.policyVersion, 128),
			policyDigest: profileInput.policyDigest.trim(),
			optInOnly: true,
		};
		if (!candidatePolicyDigest || profile.policyDigest !== candidatePolicyDigest) {
			addVeto(
				vetoes,
				"safety",
				"policy-digest-mismatch",
				"strict profile policy digest does not match the exact candidate policy digest",
			);
		}
	}

	// --- Gate 3: mandatory independent review + exact-candidate closure ------
	const reviewer = normalizeStrictClosureProvenance(source.reviewer);
	if (!reviewer) {
		addVeto(
			vetoes,
			"review",
			"independent-review-missing",
			"controller-pinned independent reviewer provenance is missing or invalid",
		);
	} else if (!candidateId || reviewer.candidateId !== candidateId) {
		addVeto(vetoes, "review", "independent-review-unbound", "independent reviewer provenance is bound to a different candidate");
	} else if (reviewer.policyDigest && reviewer.policyDigest !== candidatePolicyDigest) {
		addVeto(vetoes, "review", "independent-review-stale-policy", "independent reviewer provenance used a different policy digest");
	}

	const unresolvedP3: StrictReadinessP3Finding[] = [];
	const deferredFindings: StrictReadinessDeferredFinding[] = [];
	const seenP3 = new Set<string>();
	const seenBlockingVeto = new Set<string>();
	const closureRaw = isRecord(source.closure) ? source.closure as unknown as StrictReviewFindingsResult : null;
	if (!closureRaw) {
		addVeto(vetoes, "review", "closure-missing", "strict finding closure result is missing");
	} else {
		const closureCandidate = typeof closureRaw.candidateId === "string" ? closureRaw.candidateId.trim() : "";
		if (!candidateId || closureCandidate !== candidateId) {
			addVeto(vetoes, "review", "closure-unbound", "finding closure result is not bound to the exact final candidate");
		}
		if (closureRaw.accepted !== true || closureRaw.ready !== true || closureRaw.blocking !== false) {
			addVeto(
				vetoes,
				"review",
				"closure-not-signed-off",
				`blocking-finding closure is not signed off${closureRaw.reason ? `: ${closureRaw.reason}` : ""}`,
			);
		}
		if (Array.isArray(closureRaw.openBlocking) && closureRaw.openBlocking.length > 0) {
			for (const rawFinding of closureRaw.openBlocking) {
				if (!isRecord(rawFinding)) continue;
				const id = cleanText(rawFinding.id, 256) || "unknown";
				const key = `open:${id}`;
				if (seenBlockingVeto.has(key)) continue;
				seenBlockingVeto.add(key);
				addVeto(
					vetoes,
					"review",
					"blocking-finding-open",
					`open blocking finding ${id} (${cleanText(rawFinding.severity, 8) || "unknown"}) remains on the exact final candidate`,
					{ findingId: id },
				);
			}
		}

		const findings = Array.isArray(closureRaw.findings) ? closureRaw.findings : [];
		if (!Array.isArray(closureRaw.findings)) {
			addVeto(vetoes, "review", "closure-invalid", "finding closure result has no findings array");
		}
		const findingById = new Map<string, ReviewFindingRecord>();
		for (const rawFinding of findings) {
			if (!isRecord(rawFinding)) {
				addVeto(vetoes, "review", "closure-invalid", "finding closure contains a malformed finding record");
				continue;
			}
			const finding = rawFinding as unknown as ReviewFindingRecord;
			const id = cleanText(finding.id, 256) || "unknown";
			findingById.set(id, finding);
			const severity = finding.severity;
			const disposition = finding.disposition;
			const summary = cleanText(finding.summary, 2000) || "finding";
			const evidence = cleanText(finding.evidence, 4000);
			const revision = cleanText(finding.revision, 512);
			if (severity === "P0" || severity === "P1" || severity === "P2") {
				if (disposition === "open") {
					const key = `open:${id}`;
					if (!seenBlockingVeto.has(key)) {
						seenBlockingVeto.add(key);
						addVeto(
							vetoes,
							"review",
							"blocking-finding-open",
							`open blocking finding ${id} (${severity}) remains on the exact final candidate`,
							{ findingId: id },
						);
					}
				} else if (disposition === "deferred") {
					const supportingEvidence = cleanText(finding.supportingEvidence, 2000);
					const trusted =
						finding.acceptanceProvenance === EXPLICIT_USER_ACCEPTANCE &&
						finding.acceptedBy === "user" &&
						supportingEvidence.length > 0;
					if (!trusted) {
						addVeto(
							vetoes,
							"review",
							"untrusted-user-override",
							`finding ${id} is marked deferred without explicit trusted user acceptance`,
							{ findingId: id },
						);
					} else {
						deferredFindings.push({
							id,
							severity,
							disposition: "deferred",
							summary,
							evidence,
							revision,
							supportingEvidence,
							acceptedBy: "user",
							acceptanceProvenance: EXPLICIT_USER_ACCEPTANCE,
						});
					}
				} else if (disposition === "fixed" || disposition === "disproved") {
					const supportingEvidence = cleanText(finding.supportingEvidence, 2000);
					const provenance = normalizeStrictClosureProvenance(finding.closureProvenance);
					if (!supportingEvidence) {
						addVeto(
							vetoes,
							"review",
							"closure-missing-evidence",
							`finding ${id} (${severity}) is marked ${disposition} without supporting evidence`,
							{ findingId: id },
						);
					}
					if (!candidateId || finding.candidateId !== candidateId) {
						addVeto(
							vetoes,
							"review",
							"closure-stale",
							`finding ${id} (${severity}) closure is not bound to the exact final candidate`,
							{ findingId: id },
						);
					}
					if (!provenance) {
						addVeto(
							vetoes,
							"review",
							"closure-unbound",
							`finding ${id} (${severity}) closure has no trusted independent reviewer provenance`,
							{ findingId: id },
						);
					} else if (!candidateId || provenance.candidateId !== candidateId) {
						addVeto(
							vetoes,
							"review",
							"closure-stale",
							`finding ${id} (${severity}) closure provenance is bound to a different candidate`,
							{ findingId: id },
						);
					} else if (provenance.policyDigest && provenance.policyDigest !== candidatePolicyDigest) {
						addVeto(
							vetoes,
							"review",
							"closure-stale-policy",
							`finding ${id} (${severity}) closure provenance used a different policy digest`,
							{ findingId: id },
						);
					}
				} else {
					addVeto(
						vetoes,
						"review",
						"closure-invalid",
						`finding ${id} (${severity}) has an invalid disposition`,
						{ findingId: id },
					);
				}
			} else if (severity === "P3") {
				if (disposition === "open" || disposition === "deferred") {
					if (!seenP3.has(id)) {
						seenP3.add(id);
						unresolvedP3.push({
							id,
							severity: "P3",
							disposition,
							summary,
							evidence,
							revision,
							...(finding.supportingEvidence ? { supportingEvidence: cleanText(finding.supportingEvidence, 2000) } : {}),
							...(finding.acceptedBy ? { acceptedBy: cleanText(finding.acceptedBy, 128) } : {}),
							source: "closure",
						});
					}
				}
			} else {
				addVeto(
					vetoes,
					"review",
					"closure-invalid",
					`finding ${id} has an invalid severity`,
					{ findingId: id },
				);
			}
		}

		if (Array.isArray(closureRaw.invalidatedFindingIds)) {
			for (const rawId of closureRaw.invalidatedFindingIds) {
				const id = cleanText(rawId, 256);
				if (!id) continue;
				const finding = findingById.get(id);
				if (finding && finding.severity === "P3") continue;
				addVeto(
					vetoes,
					"review",
					"closure-stale",
					`prior closure for finding ${id} was invalidated as stale on the final candidate`,
					{ findingId: id },
				);
			}
		}
	}

	if (progress) {
		for (const rawFinding of progress.findings) {
			if (!isRecord(rawFinding)) continue;
			const id = cleanText(rawFinding.id, 256) || "unknown";
			const severity = rawFinding.severity;
			const status = rawFinding.status;
			if (severity === "P0" || severity === "P1" || severity === "P2") {
				if (status !== "closed") {
					addVeto(
						vetoes,
						"review",
						"progress-open-finding",
						`strict progress still records ${severity} finding ${id} as ${String(status ?? "open")}`,
						{ findingId: id },
					);
				}
			} else if (severity === "P3" && status !== "closed" && !seenP3.has(id)) {
				seenP3.add(id);
				unresolvedP3.push({
					id,
					severity: "P3",
					disposition: status === "blocked" ? "deferred" : "open",
					summary: cleanText(rawFinding.summary, 2000) || "P3 finding",
					evidence: cleanText(rawFinding.evidence, 4000),
					revision: cleanText(rawFinding.revision, 512),
					source: "progress",
				});
			}
		}
	}

	// --- Gate 4: reproducible verification proof -----------------------------
	const evidence = resolveEvidence(source.evidence);
	const commandResults: StrictReadinessCommandResult[] = [];
	if (evidence.vetoCode) {
		addVeto(vetoes, "verification", evidence.vetoCode, evidence.vetoSummary ?? "evidence artifact vetoed", {
			...(evidence.artifactDigest ? { artifactDigest: evidence.artifactDigest } : {}),
		});
	}
	const artifact = evidence.artifact;
	if (artifact) {
		const payload = artifact.payload;
		const boundCandidate = payload.candidate;
		if (
			!candidateId ||
			boundCandidate.id !== candidateId ||
			payload.snapshot.id !== candidateId
		) {
			addVeto(
				vetoes,
				"verification",
				"evidence-unbound",
				"evidence artifact is bound to a different candidate identity",
				{ artifactDigest: artifact.digest },
			);
		} else if (
			!candidate ||
			boundCandidate.base !== candidateBase ||
			boundCandidate.head !== candidateHead ||
			boundCandidate.policyDigest !== candidatePolicyDigest
		) {
			addVeto(
				vetoes,
				"verification",
				"evidence-stale",
				"evidence artifact base, HEAD, or policy digest is stale for the exact final candidate",
				{ artifactDigest: artifact.digest },
			);
		}
		if (profile.policyVersion && payload.versions.policyVersion !== profile.policyVersion) {
			addVeto(
				vetoes,
				"verification",
				"evidence-stale-policy",
				"evidence artifact policy version does not match the strict profile policy version",
				{ artifactDigest: artifact.digest },
			);
		}

		const verdictByCommand = new Map<string, (typeof payload.verdicts)[number]>();
		for (const verdict of payload.verdicts) {
			if (verdict.commandId) verdictByCommand.set(verdict.commandId, verdict);
			if (verdict.candidateId !== candidateId || verdict.status !== "passed") {
				addVeto(
					vetoes,
					"verification",
					"command-unverified",
					`evidence verdict ${verdict.subject || verdict.commandId || "unknown"} is ${verdict.status}`,
					{ artifactDigest: artifact.digest },
				);
			}
		}
		for (const command of payload.commands) {
			const verdict = verdictByCommand.get(command.id);
			if (!verdict) {
				addVeto(
					vetoes,
					"verification",
					"command-result-missing",
					`declared command ${command.id} has no recorded evidence verdict`,
					{ artifactDigest: artifact.digest },
				);
			} else if (verdict.status !== "passed" || verdict.exitCode !== 0 || !verdict.outputDigest) {
				addVeto(
					vetoes,
					"verification",
					"command-unverified",
					`declared command ${command.id} result is ${verdict.status}${verdict.exitCode !== null ? ` (exit ${verdict.exitCode})` : ""}`,
					{ artifactDigest: artifact.digest },
				);
			}
			commandResults.push({
				id: command.id,
				executable: command.executable,
				args: command.args,
				cwd: command.cwd,
				expectedTests: command.expectedTests,
				successPattern: command.successPattern,
				status: verdict?.status ?? "unknown",
				exitCode: verdict?.exitCode ?? null,
				outputDigest: verdict?.outputDigest ?? null,
				summary: verdict?.summary ?? null,
			});
		}
		if (payload.commands.length === 0) {
			addVeto(
				vetoes,
				"verification",
				"command-result-missing",
				"evidence artifact declares no verification commands",
				{ artifactDigest: artifact.digest },
			);
		}
	}

	const attestationResults: StrictReadinessAttestationResult[] = [];
	const passedChecks = new Set<string>();
	const rawAttestations = source.attestations;
	if (!Array.isArray(rawAttestations) || rawAttestations.length === 0) {
		addVeto(vetoes, "verification", "attestation-missing", "controlled-verifier attestation is missing");
	} else {
		for (const rawAttestation of rawAttestations) {
			if (!validateAttestationFields(rawAttestation)) {
				addVeto(
					vetoes,
					"verification",
					"attestation-invalid",
					"controlled-verifier attestation is malformed or fails digest binding",
				);
				continue;
			}
			const att = rawAttestation as StrictVerificationAttestation;
			attestationResults.push(attestationSummary(att));
			const bound =
				Boolean(candidateId) &&
				att.candidateId === candidateId &&
				att.candidateBase === candidateBase &&
				att.candidateHead === candidateHead &&
				att.policyDigest === candidatePolicyDigest;
			if (!bound) {
				addVeto(
					vetoes,
					"verification",
					"attestation-unbound",
					`attestation ${att.check || "unknown"} is not bound to the exact candidate base/HEAD/policy`,
				);
			}
			if (att.envDigest !== STRICT_ENV_DIGEST) {
				addVeto(
					vetoes,
					"verification",
					"attestation-unverified",
					`attestation ${att.check || "unknown"} was not produced with the controlled minimal environment`,
				);
			}
			if (source.expectedConfigDigest !== undefined && att.configDigest !== source.expectedConfigDigest) {
				addVeto(
					vetoes,
					"verification",
					"attestation-unbound",
					`attestation ${att.check || "unknown"} config digest does not match the trusted verifier config`,
				);
			}
			const passed =
				att.status === "passed" &&
				att.reason === "ok" &&
				att.executed === true &&
				att.exitCode === 0 &&
				att.timedOut === false &&
				att.truncated === false &&
				att.isolation !== null &&
				att.isolation.available === true &&
				att.expectedTests > 0 &&
				att.observedTests === att.expectedTests;
			if (!passed) {
				addVeto(
					vetoes,
					"verification",
					"attestation-unverified",
					`attestation ${att.check || "unknown"} is ${att.status}/${att.reason}; non-pass verification never proves readiness`,
				);
			} else if (bound && att.envDigest === STRICT_ENV_DIGEST) {
				passedChecks.add(att.check);
			}
		}
	}

	const replayRaw: unknown = source.replay;
	if (replayRaw === undefined || replayRaw === null) {
		addVeto(vetoes, "verification", "replay-missing", "clean-checkout evidence replay proof is missing");
	} else if (!isRecord(replayRaw) || typeof replayRaw.status !== "string") {
		addVeto(vetoes, "verification", "replay-invalid", "evidence replay result is malformed");
	} else if (replayRaw.status !== "ok") {
		const detail =
			replayRaw.status === "quarantined" && isRecord(replayRaw.report) && typeof replayRaw.report.reason === "string"
				? ` (${replayRaw.report.reason})`
				: replayRaw.status === "failed" && typeof replayRaw.message === "string"
					? `: ${cleanText(replayRaw.message, 200)}`
					: "";
		addVeto(
			vetoes,
			"verification",
			`replay-${replayRaw.status}`,
			`clean-checkout evidence replay did not reproduce verification: ${replayRaw.status}${detail}`,
		);
	} else if (!candidateId || typeof replayRaw.candidateId !== "string" || replayRaw.candidateId !== candidateId) {
		addVeto(
			vetoes,
			"verification",
			"replay-unbound",
			"clean-checkout evidence replay is bound to a different candidate identity",
		);
	} else {
		const verification = replayRaw.verification;
		const commands = isRecord(verification) && Array.isArray(verification.commands) ? verification.commands : null;
		const mismatches = isRecord(verification) && Array.isArray(verification.mismatches) ? verification.mismatches : null;
		const positive =
			replayRaw.reproducedIdentity === true &&
			isRecord(verification) &&
			verification.matched === true &&
			mismatches !== null &&
			mismatches.length === 0 &&
			commands !== null &&
			commands.length > 0 &&
			commands.every((command) => isRecord(command) && command.matched === true);
		if (!positive) {
			addVeto(
				vetoes,
				"verification",
				"replay-invalid",
				"evidence replay result does not prove a positive reproduced verification",
			);
		}
	}

	if (source.expectedChecks !== undefined) {
		if (!Array.isArray(source.expectedChecks) || source.expectedChecks.some((check) => typeof check !== "string" || !check.trim())) {
			addVeto(vetoes, "verification", "attestation-invalid", "expected verifier check list is malformed");
		} else {
			for (const rawCheck of source.expectedChecks) {
				const check = rawCheck.trim();
				if (!passedChecks.has(check)) {
					addVeto(
						vetoes,
						"verification",
						"attestation-missing",
						`no passing controlled-verifier attestation exists for expected check ${check}`,
					);
				}
			}
		}
	} else if (passedChecks.size === 0) {
		addVeto(
			vetoes,
			"verification",
			"attestation-missing",
			"no passing controlled-verifier attestation exists for the exact candidate",
		);
	}

	// --- Assemble ordered gates and veto-first verdict -----------------------
	const gateDefinitions: Array<{
		id: StrictVetoGateId;
		order: number;
		passedSummary: string;
	}> = [
		{ id: "correctness", order: 1, passedSummary: acceptanceSummary || "acceptance and strict progress passed" },
		{ id: "safety", order: 2, passedSummary: safetySummary || "safety/security and policy ceilings passed" },
		{ id: "review", order: 3, passedSummary: "independent reviewer closure signed off on the exact final candidate" },
		{ id: "verification", order: 4, passedSummary: "reproducible evidence artifact and controlled verification passed" },
	];
	const gates: StrictReadinessGate[] = gateDefinitions.map((definition) => {
		const gateVetoes = vetoes[definition.id];
		const passed = gateVetoes.length === 0;
		return {
			id: definition.id,
			order: definition.order,
			name: definition.id,
			passed,
			status: passed ? "passed" : "vetoed",
			summary: passed ? definition.passedSummary : gateVetoes.map((veto) => veto.summary).join("; ").slice(0, 512),
			vetoes: gateVetoes,
		};
	});
	const allVetoes = gates.flatMap((gate) => gate.vetoes);
	const ready = allVetoes.length === 0;

	if (ready) {
		gates.push({
			id: "efficiency",
			order: 5,
			name: "efficiency",
			passed: true,
			status: "passed",
			advisory: true,
			summary: "eligible for BENCH-03 efficiency reporting only after all absolute veto gates passed; rankings stay separate",
			vetoes: [],
		});
	}

	const files = artifact
		? artifact.payload.files
		: candidate
			? [
				...candidate.index.map((record) => ({
					kind: record.kind,
					untracked: record.kind !== "deleted" && record.untracked === true,
				})),
				...candidate.worktree.map((record) => ({
					kind: record.kind,
					untracked: record.kind !== "deleted" && record.untracked === true,
				})),
			]
			: [];
	const coverage: StrictReadinessCoverage = {
		files: files.length,
		trackedFiles: files.filter((file) => file.untracked !== true).length,
		untrackedFiles: files.filter((file) => file.untracked === true).length,
		deletedFiles: files.filter((file) => file.kind === "deleted").length,
		symlinks: files.filter((file) => file.kind === "symlink").length,
		commands: commandResults.length,
		checks: attestationResults.length,
	};

	const limitations: string[] = [
		"Strict profile is opt-in only; production defaults remain mode: warn and adaptiveGuidance: false.",
		"Readiness is distinct from release approval and default promotion; this report grants neither.",
	];
	if (attestationResults.some((att) => att.isolation?.available === true)) {
		limitations.push("Controlled verifier isolation is namespace/mount isolation (bubblewrap), not a complete OS sandbox.");
	}
	if (unresolvedP3.length > 0) {
		limitations.push(`${unresolvedP3.length} unresolved non-blocking P3 finding(s) remain visible.`);
	}
	if (deferredFindings.length > 0) {
		limitations.push(
			`${deferredFindings.length} finding(s) deferred by explicit user acceptance (${deferredFindings.map((finding) => finding.id).join(", ")}).`,
		);
	}
	if (progressSummary.unknownReasons.length > 0) {
		limitations.push(
			`Usage accounting contains unknown values (never coerced to zero): ${progressSummary.unknownReasons.join(", ")}.`,
		);
	}
	if (progressSummary.unrunWork.length > 0) {
		limitations.push(
			`Unrun work remains: ${progressSummary.unrunWork.map((item) => item.id).join(", ")}${progressSummary.unrunWorkTruncated ? " (truncated)" : ""}.`,
		);
	}
	if (ready) {
		limitations.push("Efficiency/cost rankings are owned by offline BENCH-03 and are eligible only after every absolute veto gate passed.");
	}

	const scope: StrictReadinessScope = {
		strictProfile: "opt-in-only",
		readiness: ready ? "ready" : "not-ready",
		release: { approved: false, status: "not-approved" },
		promotion: { granted: false, status: "not-promoted", defaultMode: "warn", adaptiveGuidance: false },
		note: "Strict-profile readiness grants neither release approval nor default promotion; production defaults stay warn and adaptiveGuidance false.",
	};

	const base: StrictReadinessReportBase = {
		version: STRICT_READINESS_REPORT_VERSION,
		kind: STRICT_READINESS_REPORT_KIND,
		ready,
		status: ready ? "ready" : "not-ready",
		vetoed: !ready,
		vetoes: allVetoes,
		gates,
		candidate: candidateDisplay,
		profile,
		artifactDigest: evidence.summary.status === "ok" ? evidence.artifactDigest : null,
		artifact: evidence.summary,
		commands: commandResults,
		attestations: attestationResults,
		coverage,
		unresolvedP3,
		deferredFindings,
		limitations,
		progress: progressSummary,
		scope,
	};
	if (ready) {
		return {
			...base,
			ready: true,
			status: "ready",
			vetoed: false,
			efficiency: {
				eligible: true,
				owner: "BENCH-03",
				rankingsIncluded: false,
				note: "Efficiency rankings are produced only by the separate offline BENCH-03 summary, and only after all absolute veto gates pass.",
			},
		};
	}
	return {
		...base,
		ready: false,
		status: "not-ready",
		vetoed: true,
	};
}

/** Compact human-readable rendering; veto gates always precede efficiency. */
export function formatStrictReadinessReport(report: StrictReadinessReport): string {
	const lines: string[] = [];
	lines.push(`Strict readiness: ${report.ready ? "READY" : "NOT READY"} (${report.vetoes.length} veto${report.vetoes.length === 1 ? "" : "es"}).`);
	lines.push(`Candidate: ${report.candidate.id || "unknown"} (base ${report.candidate.base || "unknown"}, head ${report.candidate.head || "unknown"})`);
	lines.push(`Profile: ${report.profile.name} policy ${report.profile.policyVersion || "unknown"} (digest ${report.profile.policyDigest || "unknown"})`);
	lines.push(`Artifact digest: ${report.artifactDigest ?? "none"}`);
	for (const gate of report.gates) {
		lines.push(`Gate ${gate.order} ${gate.id}: ${gate.passed ? "PASSED" : "VETOED"} - ${gate.summary}`);
		for (const veto of gate.vetoes) {
			lines.push(`  VETO ${veto.code}: ${veto.summary}`);
		}
	}
	if (report.ready) {
		lines.push("Efficiency: eligible for offline BENCH-03 reporting after all absolute gates passed (rankings omitted from readiness report).");
	} else {
		lines.push("Efficiency: omitted until every absolute veto gate passes.");
	}
	lines.push(`Commands: ${report.commands.length}`);
	for (const command of report.commands) {
		lines.push(`  - ${command.id}: ${command.status}${command.exitCode !== null ? ` (exit ${command.exitCode})` : ""} digest ${command.outputDigest ?? "none"}`);
	}
	lines.push(`Attestations: ${report.attestations.length}`);
	for (const attestation of report.attestations) {
		lines.push(`  - ${attestation.check}: ${attestation.status}/${attestation.reason} result ${attestation.resultDigest}`);
	}
	lines.push(
		`Coverage: ${report.coverage.files} file(s) (${report.coverage.untrackedFiles} untracked, ${report.coverage.deletedFiles} deleted, ${report.coverage.symlinks} symlink(s)), ${report.coverage.commands} command(s), ${report.coverage.checks} check(s).`,
	);
	lines.push(`Unresolved P3 findings: ${report.unresolvedP3.length}`);
	for (const finding of report.unresolvedP3) {
		lines.push(`  - ${finding.id} [P3] ${finding.summary} (${finding.disposition}, revision ${finding.revision || "unknown"})`);
	}
	if (report.deferredFindings.length > 0) {
		lines.push(`User-deferred findings: ${report.deferredFindings.map((finding) => `${finding.id}[${finding.severity}]`).join(", ")}`);
	}
	lines.push("Limitations:");
	for (const limitation of report.limitations) lines.push(`  - ${limitation}`);
	lines.push("Release approval: not approved");
	lines.push(
		`Default promotion: not granted (mode: ${report.scope.promotion.defaultMode}, adaptiveGuidance: ${report.scope.promotion.adaptiveGuidance})`,
	);
	return redactSecrets(lines.join("\n"));
}
