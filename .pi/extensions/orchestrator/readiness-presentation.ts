// Wave 6 S4 read-only strict readiness and review presentation.
//
// Consumes W3 StrictReadinessReport v1 and review finding records without
// mutating them, re-deriving a verdict, or executing anything. Missing/absent,
// unauthorized, stale, unsupported, conflict and absent-proof inputs are never
// readiness verdicts. All text is redacted and bounded before display.

import {
	boundDisplayText,
	formatProvenance,
	projectHints,
	projectMetric,
	projectProvenance,
	projectReadiness,
	wrapDisplayLines,
	STRICT_READINESS_KIND,
	STRICT_READINESS_OWNER,
	STRICT_READINESS_SOURCE,
	STRICT_READINESS_VERSION,
	type Provenance,
	type ReadinessCandidate,
	type ReadinessStatus,
	type ReadinessVerdict,
} from "./provenance.ts";
import {
	FINDING_ACCEPTANCE_FLAG,
	REVIEW_FINDINGS_ACCEPTANCE_PROVENANCE,
	normalizeStrictClosureProvenance,
} from "./review-findings.ts";

const MAX_FIELD_CHARS = 120;
const MAX_TEXT_CHARS = 240;
const MAX_ITEMS = 20;
const MAX_HINTS = 6;
const MAX_HINT_CHARS = 200;

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function text(value: unknown, maxChars = MAX_TEXT_CHARS, fallback = "unknown"): string {
	if (typeof value !== "string" || !value.trim()) return fallback;
	return boundDisplayText(value, maxChars);
}

function optionalText(value: unknown, maxChars = MAX_TEXT_CHARS): string | null {
	if (typeof value !== "string" || !value.trim()) return null;
	return boundDisplayText(value, maxChars);
}

function booleanOrUnknown(value: unknown): boolean | "unknown" {
	return typeof value === "boolean" ? value : "unknown";
}

function pushLine(lines: string[], line: string): void {
	lines.push(boundDisplayText(line, MAX_TEXT_CHARS));
}

function listOfRecords(value: unknown, maxItems = MAX_ITEMS): { items: JsonRecord[]; truncated: boolean } {
	if (!Array.isArray(value)) return { items: [], truncated: false };
	const items = value.filter(isRecord).slice(0, maxItems);
	return { items, truncated: value.length > items.length };
}

function boundedList(value: unknown, maxItems = MAX_ITEMS): { items: string[]; truncated: boolean } {
	if (!Array.isArray(value)) return { items: [], truncated: false };
	const items = value
		.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)
		.slice(0, maxItems)
		.map((entry) => boundDisplayText(entry, MAX_TEXT_CHARS));
	return { items, truncated: value.length > items.length };
}

export interface ReadinessVetoPresentation {
	gate: string;
	code: string;
	summary: string;
	findingId: string | null;
	artifactDigest: string | null;
}

export interface ReadinessGatePresentation {
	id: string;
	order: number;
	passed: boolean | "unknown";
	status: string;
	advisory: boolean;
	summary: string;
	vetoes: ReadinessVetoPresentation[];
}

export interface ReadinessProfilePresentation {
	name: string;
	policyVersion: string;
	policyDigest: string;
	optInOnly: boolean | "unknown";
}

export interface ReadinessArtifactPresentation {
	status: string;
	candidateId: string | null;
	digest: string | null;
	schema: string | null;
	environmentDigest: string | null;
	quarantineReason: string | null;
	loadObservations: string;
}

export interface ReadinessCommandPresentation {
	id: string;
	executable: string;
	args: string[];
	argsTruncated: boolean;
	status: string;
	exitCode: number | "unknown";
	outputDigest: string | null;
	expectedTests: string;
	summary: string;
}

export interface ReadinessAttestationPresentation {
	check: string;
	status: string;
	reason: string;
	executed: boolean | "unknown";
	exitCode: number | "unknown";
	timedOut: boolean | "unknown";
	truncated: boolean | "unknown";
	expectedTests: string;
	observedTests: string;
	resultDigest: string;
	isolation: string;
}

export interface ReadinessCoveragePresentation {
	files: string;
	trackedFiles: string;
	untrackedFiles: string;
	deletedFiles: string;
	symlinks: string;
	commands: string;
	checks: string;
}

export interface ReadinessProgressPresentation {
	status: string;
	candidateIdentity: string | null;
	workers: string;
	elapsedMs: string;
	stopReason: string | null;
	unrunWork: string[];
	unrunWorkTruncated: boolean;
	unknownReasons: string[];
}

export interface ReadinessScopePresentation {
	strictProfile: string;
	readiness: string;
	release: { approved: boolean | "unknown"; status: string };
	promotion: {
		granted: boolean | "unknown";
		status: string;
		defaultMode: string;
		adaptiveGuidance: boolean | "unknown";
	};
	note: string;
}

export interface PresentedReviewFinding {
	id: string;
	severity: "P0" | "P1" | "P2" | "P3" | "unknown";
	role: string;
	reviewer: string | null;
	runId: string | null;
	status: string;
	summary: string;
	evidence: string;
	revision: string;
	disposition: "open" | "fixed" | "disproved" | "deferred" | "unknown";
	supportingEvidence: string | null;
	acceptedBy: string | null;
	acceptanceProvenance: string | null;
	blocking: boolean;
	supported: boolean;
	anomaly: string | null;
	source: string;
	provenance: Provenance;
}

export interface StrictReadinessPresentation {
	status: ReadinessStatus;
	verdict: ReadinessVerdict | null;
	isVerdict: boolean;
	verdictLabel: string;
	reason: string;
	owner: string;
	source: string;
	candidate: ReadinessCandidate | null;
	currentCandidateMatched: boolean | null;
	profile: ReadinessProfilePresentation | null;
	artifact: ReadinessArtifactPresentation | null;
	gates: ReadinessGatePresentation[];
	gatesTruncated: boolean;
	vetoes: ReadinessVetoPresentation[];
	vetoesTruncated: boolean;
	commands: ReadinessCommandPresentation[];
	attestations: ReadinessAttestationPresentation[];
	coverage: ReadinessCoveragePresentation | null;
	progress: ReadinessProgressPresentation | null;
	unresolvedP3: PresentedReviewFinding[];
	deferredFindings: PresentedReviewFinding[];
	findingsTruncated: boolean;
	limitations: string[];
	limitationsTruncated: boolean;
	scope: ReadinessScopePresentation | null;
	provenance: Provenance;
	hints: string[];
}

export interface ReadinessPresentationOptions {
	/** Trusted current candidate identity supplied by the owner, never read from input. */
	currentCandidate?: unknown;
	maxChars?: number;
	/** Optional terminal width; every rendered line is wrapped to fit. */
	width?: number;
}

export interface ReviewFindingPresentationOptions {
	role?: unknown;
	owner?: unknown;
	source?: unknown;
	freshness?: unknown;
	revisionFallback?: unknown;
	maxChars?: number;
	width?: number;
	/** Strict readiness context: fixed/disproved findings require their own bound closure. */
	requireStrictClosure?: boolean;
}

export interface ReviewFindingsPresentation {
	findings: PresentedReviewFinding[];
	blockingCount: number;
	totalCount: number;
	omittedCount: number;
	truncated: boolean;
}

const VALID_SEVERITIES = new Set(["P0", "P1", "P2", "P3"]);
const VALID_DISPOSITIONS = new Set(["open", "fixed", "disproved", "deferred"]);

function vetoKey(veto: ReadinessVetoPresentation): string {
	return [veto.gate, veto.code, veto.summary, veto.findingId ?? "", veto.artifactDigest ?? ""].join("\u0000");
}

function verdictLabel(status: ReadinessStatus): string {
	if (status === "ready") return "READY";
	if (status === "not-ready") return "NOT READY";
	if (status === "unavailable") return "UNAVAILABLE";
	if (status === "stale") return "STALE";
	if (status === "unsupported") return "UNSUPPORTED";
	return "CONFLICT";
}

function rawReportCandidate(value: unknown): ReadinessCandidate | null {
	if (!isRecord(value)) return null;
	const id = optionalText(value.id, MAX_FIELD_CHARS);
	const base = optionalText(value.base, MAX_FIELD_CHARS);
	const head = optionalText(value.head, MAX_FIELD_CHARS);
	const policyDigest = optionalText(value.policyDigest, MAX_FIELD_CHARS);
	if (!id || !base || !head || !policyDigest) return null;
	return { id, base, head, policyDigest };
}

function extractReport(input: unknown): { report: unknown; envelope: JsonRecord | null } {
	if (Array.isArray(input)) return { report: input.length > 0 ? input[0] : null, envelope: null };
	if (!isRecord(input)) return { report: input, envelope: null };
	if ("report" in input) return { report: input.report, envelope: input };
	if (Array.isArray(input.reports)) {
		return { report: input.reports.length > 0 ? input.reports[0] : null, envelope: input };
	}
	return { report: input, envelope: null };
}

function projectVeto(raw: unknown, fallbackGate = "unknown"): ReadinessVetoPresentation {
	const record = isRecord(raw) ? raw : {};
	return {
		gate: text(record.gate, 64, fallbackGate),
		code: text(record.code, 120),
		summary: text(record.summary, MAX_TEXT_CHARS),
		findingId: optionalText(record.findingId, MAX_FIELD_CHARS),
		artifactDigest: optionalText(record.artifactDigest, MAX_FIELD_CHARS),
	};
}

function projectGates(value: unknown): { items: ReadinessGatePresentation[]; truncated: boolean } {
	const { items, truncated } = listOfRecords(value, 12);
	const gates = items.map((gate, index) => {
		const vetoes = Array.isArray(gate.vetoes)
			? gate.vetoes.map((veto) => projectVeto(veto, text(gate.id, 64)))
			: [];
		return {
			id: text(gate.id, 64),
			order: typeof gate.order === "number" && Number.isFinite(gate.order) ? gate.order : index + 1,
			passed: booleanOrUnknown(gate.passed),
			status: text(gate.status, 32),
			advisory: gate.advisory === true,
			summary: text(gate.summary, MAX_TEXT_CHARS),
			vetoes,
		};
	});
	return { items: gates.sort((first, second) => first.order - second.order), truncated };
}

function projectCommands(value: unknown): { items: ReadinessCommandPresentation[]; truncated: boolean } {
	const { items, truncated } = listOfRecords(value, MAX_ITEMS);
	return {
		items: items.map((command) => {
			const args = Array.isArray(command.args)
				? command.args.filter((arg): arg is string => typeof arg === "string").slice(0, 8)
				.map((arg) => boundDisplayText(arg, MAX_FIELD_CHARS))
				: [];
			return {
				id: text(command.id, MAX_FIELD_CHARS),
				executable: text(command.executable, MAX_FIELD_CHARS),
				args,
				argsTruncated: Array.isArray(command.args) && command.args.length > args.length,
				status: text(command.status, 32),
				exitCode:
					typeof command.exitCode === "number" && Number.isFinite(command.exitCode)
						? command.exitCode
						: "unknown",
				outputDigest: optionalText(command.outputDigest, MAX_FIELD_CHARS),
				expectedTests: projectMetric(command.expectedTests),
				summary: text(command.summary, MAX_TEXT_CHARS),
			};
		}),
		truncated,
	};
}

function projectAttestations(value: unknown): { items: ReadinessAttestationPresentation[]; truncated: boolean } {
	const { items, truncated } = listOfRecords(value, MAX_ITEMS);
	return {
		items: items.map((attestation) => {
			const isolation = isRecord(attestation.isolation)
				? attestation.isolation.available === true
					? "available"
					: "unavailable"
				: "unknown";
			return {
				check: text(attestation.check, MAX_FIELD_CHARS),
				status: text(attestation.status, 32),
				reason: text(attestation.reason, 80),
				executed: booleanOrUnknown(attestation.executed),
				exitCode:
					typeof attestation.exitCode === "number" && Number.isFinite(attestation.exitCode)
						? attestation.exitCode
						: "unknown",
				timedOut: booleanOrUnknown(attestation.timedOut),
				truncated: booleanOrUnknown(attestation.truncated),
				expectedTests: projectMetric(attestation.expectedTests),
				observedTests: projectMetric(attestation.observedTests),
				resultDigest: text(attestation.resultDigest, MAX_FIELD_CHARS),
				isolation,
			};
		}),
		truncated,
	};
}

function projectCoverage(value: unknown): ReadinessCoveragePresentation | null {
	if (!isRecord(value)) return null;
	return {
		files: projectMetric(value.files),
		trackedFiles: projectMetric(value.trackedFiles),
		untrackedFiles: projectMetric(value.untrackedFiles),
		deletedFiles: projectMetric(value.deletedFiles),
		symlinks: projectMetric(value.symlinks),
		commands: projectMetric(value.commands),
		checks: projectMetric(value.checks),
	};
}

function projectProfile(value: unknown): ReadinessProfilePresentation | null {
	if (!isRecord(value)) return null;
	return {
		name: text(value.name, 64),
		policyVersion: text(value.policyVersion, MAX_FIELD_CHARS),
		policyDigest: text(value.policyDigest, MAX_FIELD_CHARS),
		optInOnly: booleanOrUnknown(value.optInOnly),
	};
}

function projectArtifact(value: unknown): ReadinessArtifactPresentation | null {
	if (!isRecord(value)) return null;
	const observations = Array.isArray(value.loadObservations) ? value.loadObservations.length : null;
	return {
		status: text(value.status, 64),
		candidateId: optionalText(value.candidateId, MAX_FIELD_CHARS),
		digest: optionalText(value.digest, MAX_FIELD_CHARS),
		schema: optionalText(value.schema, MAX_FIELD_CHARS),
		environmentDigest: optionalText(value.environmentDigest, MAX_FIELD_CHARS),
		quarantineReason: optionalText(value.quarantineReason, MAX_FIELD_CHARS),
		loadObservations: observations === null ? "unknown" : projectMetric(observations),
	};
}

function projectProgress(value: unknown): ReadinessProgressPresentation | null {
	if (!isRecord(value)) return null;
	const usage = isRecord(value.usage) ? value.usage : null;
	const stop = isRecord(value.stop) ? value.stop : null;
	const unrun = Array.isArray(value.unrunWork)
		? value.unrunWork
			.filter(isRecord)
			.slice(0, 8)
			.map((item) => text(item.id, MAX_FIELD_CHARS))
		: [];
	const reasons = Array.isArray(value.unknownReasons)
		? value.unknownReasons
			.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)
			.slice(0, 8)
			.map((entry) => boundDisplayText(entry, MAX_FIELD_CHARS))
		: [];
	return {
		status: text(value.status, 32),
		candidateIdentity: optionalText(value.candidateIdentity, MAX_FIELD_CHARS),
		workers: projectMetric(usage?.workers),
		elapsedMs: projectMetric(value.elapsedMs, { unit: "ms" }),
		stopReason: stop ? optionalText(stop.reason, MAX_FIELD_CHARS) : null,
		unrunWork: unrun,
		unrunWorkTruncated: value.unrunWorkTruncated === true || (Array.isArray(value.unrunWork) && value.unrunWork.length > unrun.length),
		unknownReasons: reasons,
	};
}

function projectScope(value: unknown): ReadinessScopePresentation | null {
	if (!isRecord(value)) return null;
	const release = isRecord(value.release) ? value.release : {};
	const promotion = isRecord(value.promotion) ? value.promotion : {};
	return {
		strictProfile: text(value.strictProfile, 64),
		readiness: text(value.readiness, 32),
		release: {
			approved: booleanOrUnknown(release.approved),
			status: text(release.status, 64),
		},
		promotion: {
			granted: booleanOrUnknown(promotion.granted),
			status: text(promotion.status, 64),
			defaultMode: text(promotion.defaultMode, 32),
			adaptiveGuidance: booleanOrUnknown(promotion.adaptiveGuidance),
		},
		note: text(value.note, MAX_TEXT_CHARS),
	};
}

function projectDisposition(value: unknown): PresentedReviewFinding["disposition"] {
	return typeof value === "string" && VALID_DISPOSITIONS.has(value.trim())
		? (value.trim() as PresentedReviewFinding["disposition"])
		: "unknown";
}

function projectSeverity(value: unknown): PresentedReviewFinding["severity"] {
	return typeof value === "string" && VALID_SEVERITIES.has(value.trim())
		? (value.trim() as PresentedReviewFinding["severity"])
		: "unknown";
}

function strictClosureValid(
	record: JsonRecord,
	candidateId: string | null,
	requireStrictClosure: boolean,
): boolean {
	const strictAnnotated = record.candidateId !== undefined || record.closureProvenance !== undefined;
	if (!strictAnnotated && !requireStrictClosure) return true;
	// Strict readiness findings must carry their own candidateId + controller-pinned
	// closureProvenance. A missing/different own candidateId is never healed from
	// the report candidate, and strict context never accepts an unbound closure.
	const closure = normalizeStrictClosureProvenance(record.closureProvenance);
	if (!closure) return false;
	const boundCandidate = typeof record.candidateId === "string" ? record.candidateId : "";
	if (!boundCandidate || boundCandidate !== closure.candidateId) return false;
	if (candidateId) {
		if (boundCandidate !== candidateId) return false;
	} else if (requireStrictClosure) {
		return false;
	}
	return true;
}

/**
 * Project one review finding read-only. Open P0-P2 block; P3 is non-blocking;
 * fixed/disproved need supporting evidence; deferred risk needs explicit
 * `acceptedBy: "user"` + `explicit-user-acceptance` provenance. An unsupported
 * resolution or self-acceptance remains blocking and is called out.
 */
export function presentReviewFinding(
	input: unknown,
	options: ReviewFindingPresentationOptions & { candidateId?: unknown } = {},
): PresentedReviewFinding {
	const record = isRecord(input) ? input : {};
	const closure = normalizeStrictClosureProvenance(record.closureProvenance) ?? null;
	const disposition = projectDisposition(record.disposition);
	const severity = projectSeverity(record.severity);
	const id = text(record.id, MAX_FIELD_CHARS);
	const summary = text(record.summary, MAX_TEXT_CHARS);
	const evidence = text(record.evidence, MAX_TEXT_CHARS);
	const revision = text(record.revision ?? options.revisionFallback, MAX_FIELD_CHARS);
	const supportingEvidence = optionalText(record.supportingEvidence, MAX_TEXT_CHARS);
	const acceptedBy = optionalText(record.acceptedBy, MAX_FIELD_CHARS);
	const acceptanceProvenance =
		record.acceptanceProvenance === REVIEW_FINDINGS_ACCEPTANCE_PROVENANCE ? REVIEW_FINDINGS_ACCEPTANCE_PROVENANCE : null;
	const role =
		closure?.role ??
		optionalText(record.role, 64) ??
		optionalText(options.role, 64) ??
		"unknown";
	const statusOption = optionalText((options as { status?: unknown }).status, 64);
	const reviewer = closure ? optionalText(closure.reviewer, MAX_FIELD_CHARS) : null;
	const runId = closure ? optionalText(closure.runId, MAX_FIELD_CHARS) : null;
	const candidateId = typeof options.candidateId === "string" ? options.candidateId : null;
	const requireStrictClosure = options.requireStrictClosure === true || Boolean(candidateId);

	let supported = true;
	let anomaly: string | null = null;
	if (disposition === "fixed" || disposition === "disproved") {
		if (!supportingEvidence) {
			supported = false;
			anomaly = `${disposition} lacks supporting evidence; treated as open`;
		} else if (!strictClosureValid(record, candidateId, requireStrictClosure)) {
			supported = false;
			anomaly = `${disposition} closure is not bound to an exact candidate; treated as open`;
		}
	} else if (disposition === "deferred") {
		if (acceptedBy !== "user") {
			supported = false;
			anomaly = "deferred label lacks acceptedBy user; treated as open";
		} else if (acceptanceProvenance !== "explicit-user-acceptance") {
			supported = false;
			anomaly = "deferred label lacks explicit user acceptance provenance; treated as open";
		} else if (!supportingEvidence) {
			supported = false;
			anomaly = "deferred label lacks the user's acceptance reason; treated as open";
		}
	} else if (disposition === "unknown") {
		supported = false;
		anomaly = "unknown disposition treated as open";
	}

	const p3 = severity === "P3";
	const resolved =
		(disposition === "fixed" || disposition === "disproved") && supported
			? true
			: disposition === "deferred" && supported
				? true
				: false;
	const blocking = !p3 && !resolved;
	const status = statusOption ?? (supported ? disposition : "open");

	const provenance = projectProvenance(
		{
			owner: options.owner ?? "orchestrator.review-findings",
			source: options.source ?? (closure ? "StrictReviewFindingsResult" : "ReviewFindingRecord"),
			scope: role,
			revision,
			freshness: options.freshness,
		},
		{ maxChars: MAX_FIELD_CHARS },
	);

	return {
		id,
		severity,
		role,
		reviewer,
		runId,
		status,
		summary,
		evidence,
		revision,
		disposition,
		supportingEvidence,
		acceptedBy,
		acceptanceProvenance,
		blocking,
		supported,
		anomaly,
		source: text(record.source, 64),
		provenance,
	};
}

/** Project a bounded, ordered review-findings list without mutating the ledger. */
export function presentReviewFindings(
	input: unknown,
	options: ReviewFindingPresentationOptions & { maxItems?: number; candidateId?: unknown } = {},
): ReviewFindingsPresentation {
	if (!Array.isArray(input)) {
		return { findings: [], blockingCount: 0, totalCount: 0, omittedCount: 0, truncated: false };
	}
	const requestedMax = options.maxItems ?? MAX_ITEMS;
	const maxItems =
		typeof requestedMax === "number" && Number.isFinite(requestedMax)
			? Math.max(0, Math.trunc(requestedMax))
			: MAX_ITEMS;
	const allFindings = input.map((finding) => presentReviewFinding(finding, options));
	const blockingFindings = allFindings.filter((finding) => finding.blocking);
	const nonBlockingFindings = allFindings.filter((finding) => !finding.blocking);
	const selected = new Set<PresentedReviewFinding>();
	for (const group of [blockingFindings, nonBlockingFindings]) {
		for (const finding of group) {
			if (selected.size >= maxItems) break;
			selected.add(finding);
		}
	}
	const findings = allFindings.filter((finding) => selected.has(finding));
	const omittedCount = allFindings.length - findings.length;
	return {
		findings,
		blockingCount: blockingFindings.length,
		totalCount: allFindings.length,
		omittedCount,
		truncated: omittedCount > 0,
	};
}

function projectReportFindings(
	report: JsonRecord,
	candidateId: string | null,
	scopeFreshness: Provenance["freshness"],
): { unresolvedP3: PresentedReviewFinding[]; deferredFindings: PresentedReviewFinding[]; truncated: boolean } {
	const options = {
		owner: STRICT_READINESS_OWNER,
		source: STRICT_READINESS_SOURCE,
		freshness: scopeFreshness,
		candidateId,
		requireStrictClosure: true,
		maxItems: MAX_ITEMS,
	};
	const p3Result = presentReviewFindings(report.unresolvedP3, options);
	const deferredResult = presentReviewFindings(report.deferredFindings, options);
	return {
		unresolvedP3: p3Result.findings,
		deferredFindings: deferredResult.findings,
		truncated: p3Result.truncated || deferredResult.truncated,
	};
}

function hintsFor(view: Omit<StrictReadinessPresentation, "hints">): string[] {
	const hints: string[] = [];
	if (view.status === "unavailable") {
		if (/current candidate is unknown/i.test(view.reason)) {
			hints.push("Supply the owner's current candidate identity before treating a strict report as current.");
		} else if (/absent|unauthorized/i.test(view.reason)) {
			hints.push("Run the opt-in strict readiness check (runStrictChange) on the current candidate; no report proof is available yet.");
		} else {
			hints.push("Regenerate the strict readiness report with complete proof on the current candidate.");
		}
	} else if (view.status === "stale") {
		hints.push("Candidate changed: rerun the opt-in strict readiness check (runStrictChange) on the current candidate; do not reuse this report.");
	} else if (view.status === "unsupported") {
		hints.push("Regenerate a StrictReadinessReport version 1 (wave3-r5-strict-readiness-report) from the owning W3 formatter.");
	} else if (view.status === "conflict") {
		hints.push("Resolve conflicting or contradictory strict readiness inputs and supply one current authoritative report.");
	}
	if (view.status === "not-ready") {
		const hasFindingVeto = view.vetoes.some((veto) => /finding|closure|review|deferred|override/i.test(veto.code));
		if (hasFindingVeto) {
			hints.push(
				"Fix blocking findings and rerun the owning verification; dispatch an independent reviewer with subagent({ role: \"reviewer\", task: \"...\" }) or role \"security-reviewer\" for sensitive changes.",
			);
		}
		hints.push("Rerun the declared verification checks through runStrictChange so the exact current candidate is re-proven.");
		hints.push(`User-only option for explicitly accepted risk: /gate override ${FINDING_ACCEPTANCE_FLAG} <ids> -- <reason> (never automatic).`);
	}
	if (view.unresolvedP3.length > 0) {
		hints.push("Review unresolved non-blocking P3 findings; they stay visible and do not block readiness.");
	}
	if (view.status === "ready" && hints.length === 0) {
		hints.push("No blocking remediation: this report matches the current candidate and all absolute gates passed; readiness still grants no release approval or default promotion.");
	}
	if (hints.length === 0) {
		hints.push("Inspect the readiness report detail and rerun the owning strict readiness flow on the current candidate.");
	}
	return projectHints(hints, { maxItems: MAX_HINTS, maxChars: MAX_HINT_CHARS });
}

/**
 * Present a W3 StrictReadinessReport read-only. `ready`/`not-ready` is only a
 * verdict for a valid, current-candidate-matching, supported authoritative
 * report; the trusted current candidate comes only from owner options.
 */
export function presentStrictReadiness(
	input: unknown,
	options: ReadinessPresentationOptions = {},
): StrictReadinessPresentation {
	const maxChars = Math.max(16, Math.trunc(options.maxChars ?? MAX_FIELD_CHARS));
	const projection = projectReadiness(input, { currentCandidate: options.currentCandidate, maxChars });
	const { report } = extractReport(input);
	const rawRecord = isRecord(report) ? report : null;
	const rawCandidate = rawReportCandidate(rawRecord?.candidate);
	const baseCandidate = projection.candidate ?? rawCandidate;

	const detailsRecord = rawRecord ?? {};
	const findingsView = projectReportFindings(detailsRecord, baseCandidate?.id ?? null, projection.provenance.freshness);
	const unresolvedP3 = findingsView.unresolvedP3;
	const deferredFindings = findingsView.deferredFindings;
	const gates = projectGates(detailsRecord.gates);
	const commands = projectCommands(detailsRecord.commands);
	const attestations = projectAttestations(detailsRecord.attestations);
	const limitations = boundedList(detailsRecord.limitations, 10);
	const vetoesResult = listOfRecords(detailsRecord.vetoes, MAX_ITEMS);
	const vetoes = vetoesResult.items.map((veto) => projectVeto(veto));
	const artifactDigest = optionalText(detailsRecord.artifactDigest, MAX_FIELD_CHARS);

	const scopeRaw = detailsRecord.scope;
	const base: Omit<StrictReadinessPresentation, "hints"> = {
		status: projection.status,
		verdict: projection.verdict,
		isVerdict: projection.verdict !== null,
		verdictLabel: verdictLabel(projection.status),
		reason: boundDisplayText(projection.reason, MAX_TEXT_CHARS),
		owner: STRICT_READINESS_OWNER,
		source: STRICT_READINESS_SOURCE,
		candidate: baseCandidate,
		currentCandidateMatched: projection.currentCandidateMatched,
		profile: projectProfile(detailsRecord.profile),
		artifact: projectArtifact(detailsRecord.artifact),
		gates: gates.items,
		gatesTruncated: gates.truncated,
		vetoes,
		vetoesTruncated: vetoesResult.truncated,
		commands: commands.items,
		attestations: attestations.items,
		coverage: projectCoverage(detailsRecord.coverage),
		progress: projectProgress(detailsRecord.progress),
		unresolvedP3,
		deferredFindings,
		findingsTruncated: findingsView.truncated || commands.truncated || attestations.truncated,
		limitations: limitations.items,
		limitationsTruncated: limitations.truncated,
		scope: projectScope(scopeRaw),
		provenance: projectProvenance(projection.provenance, { maxChars }),
	};
	if (!base.artifact && artifactDigest) {
		base.artifact = {
			status: "unknown",
			candidateId: null,
			digest: artifactDigest,
			schema: null,
			environmentDigest: null,
			quarantineReason: null,
			loadObservations: "unknown",
		};
	}
	return {
		...base,
		hints: hintsFor(base),
	};
}

/** Human-readable, redacted, bounded strict readiness view. */
export function formatStrictReadinessPresentation(
	input: unknown,
	options: ReadinessPresentationOptions = {},
): string {
	const view = presentStrictReadiness(input, options);
	const lines: string[] = [];
	const verdictSuffix = view.isVerdict ? "" : " — not a readiness verdict";
	pushLine(lines, `Strict readiness: ${view.verdictLabel}${verdictSuffix}`);
	if (!view.isVerdict) pushLine(lines, `Reason: ${view.reason}`);
	pushLine(lines, `Provenance: ${formatProvenance(view.provenance)}`);
	if (view.candidate) {
		pushLine(lines, `Candidate id: ${view.candidate.id}`);
		pushLine(lines, `Candidate base: ${view.candidate.base}`);
		pushLine(lines, `Candidate head: ${view.candidate.head}`);
		pushLine(lines, `Candidate policyDigest: ${view.candidate.policyDigest}`);
	} else {
		pushLine(lines, "Candidate: unavailable");
	}
	pushLine(
		lines,
		view.currentCandidateMatched === true
			? "Current candidate: matches report candidate (owner-supplied identity)"
			: view.currentCandidateMatched === false
				? "Current candidate: mismatch (report is stale; ready is never transferred)"
				: "Current candidate: unknown (report candidate labelled; not verified as current)",
	);
	if (view.profile) {
		pushLine(
			lines,
			`Profile: ${view.profile.name} policy ${view.profile.policyVersion} (digest ${view.profile.policyDigest}, optInOnly: ${String(view.profile.optInOnly)})`,
		);
	}
	if (view.artifact) {
		pushLine(
			lines,
			`Artifact: ${view.artifact.status} (digest ${view.artifact.digest ?? "none"}, candidate ${view.artifact.candidateId ?? "unknown"})`,
		);
	}
	if (view.gates.length === 0) {
		pushLine(lines, "Gates: unavailable");
	}
	const displayedVetoes = new Set<string>();
	for (const gate of view.gates) {
		const gateState = gate.passed === true ? "PASSED" : gate.passed === false ? "VETOED" : "UNKNOWN";
		pushLine(lines, `Gate ${gate.order} ${gate.id}: ${gateState} - ${gate.summary}${gate.advisory ? " (advisory)" : ""}`);
		for (const veto of gate.vetoes) {
			const key = vetoKey(veto);
			displayedVetoes.add(key);
			pushLine(
				lines,
				`  VETO ${veto.code}: ${veto.summary}${veto.findingId ? ` (finding ${veto.findingId})` : ""}${veto.artifactDigest ? ` [artifact ${veto.artifactDigest}]` : ""}`,
			);
		}
	}
	if (view.gatesTruncated) {
		pushLine(lines, `Gates truncated: showing ${view.gates.length}; remaining gate vetoes are listed from report vetoes below.`);
	}
	const additionalVetoes = view.vetoes.filter((veto) => !displayedVetoes.has(vetoKey(veto)));
	for (const veto of additionalVetoes) {
		pushLine(
			lines,
			`  VETO ${veto.code}: ${veto.summary}${veto.findingId ? ` (finding ${veto.findingId})` : ""}${veto.artifactDigest ? ` [artifact ${veto.artifactDigest}]` : ""}`,
		);
	}
	if (view.vetoesTruncated) pushLine(lines, "Vetoes truncated: additional report vetoes were not shown.");
	if (view.status === "ready") {
		pushLine(lines, "Efficiency: eligible for offline BENCH-03 reporting after all absolute gates passed (rankings omitted from readiness report).");
	} else if (view.status === "not-ready") {
		pushLine(lines, "Efficiency: omitted until every absolute veto gate passes.");
	}
	pushLine(lines, `Commands: ${view.commands.length}`);
	for (const command of view.commands) {
		pushLine(
			lines,
			`  - ${command.id}: ${command.status}${command.exitCode === "unknown" ? " (exit unknown)" : ` (exit ${command.exitCode})`} digest ${command.outputDigest ?? "none"} summary ${command.summary}`,
		);
	}
	pushLine(lines, `Attestations: ${view.attestations.length}`);
	for (const attestation of view.attestations) {
		pushLine(
			lines,
			`  - ${attestation.check}: ${attestation.status}/${attestation.reason} result ${attestation.resultDigest} isolation ${attestation.isolation} tests ${attestation.observedTests}/${attestation.expectedTests}`,
		);
	}
	if (view.coverage) {
		pushLine(
			lines,
			`Coverage: ${view.coverage.files} file(s) (${view.coverage.untrackedFiles} untracked, ${view.coverage.deletedFiles} deleted, ${view.coverage.symlinks} symlink(s)), ${view.coverage.commands} command(s), ${view.coverage.checks} check(s).`,
		);
	} else {
		pushLine(lines, "Coverage: unavailable");
	}
	if (view.progress) {
		pushLine(
			lines,
			`Progress: ${view.progress.status} · workers: ${view.progress.workers} · elapsedMs: ${view.progress.elapsedMs}${view.progress.stopReason ? ` · stopped: ${view.progress.stopReason}` : ""}`,
		);
	}
	pushLine(lines, `Unresolved P3 findings: ${view.unresolvedP3.length} (non-blocking)`);
	if (view.findingsTruncated) {
		pushLine(
			lines,
			"Findings/proof lists truncated: additional entries were omitted; blocking findings are prioritized in display but may be omitted past the display cap (counts stay full).",
		);
	}
	const rawReport = isRecord(extractReport(input).report) ? (extractReport(input).report as JsonRecord) : {};
	const findingsOptions = {
		owner: STRICT_READINESS_OWNER,
		source: STRICT_READINESS_SOURCE,
		freshness: view.provenance.freshness,
		candidateId: view.candidate?.id,
		requireStrictClosure: true,
		maxItems: MAX_ITEMS,
		omitHeader: true,
	};
	if (view.unresolvedP3.length > 0) {
		const renderedFindings = formatReviewFindingsPresentation(rawReport.unresolvedP3, findingsOptions);
		for (const line of renderedFindings.split("\n")) pushLine(lines, `  ${line}`);
	}
	if (view.deferredFindings.length > 0) {
		pushLine(lines, `User-deferred findings: ${view.deferredFindings.length}`);
		const renderedFindings = formatReviewFindingsPresentation(rawReport.deferredFindings, findingsOptions);
		for (const line of renderedFindings.split("\n")) pushLine(lines, `  ${line}`);
	}
	pushLine(lines, "Limitations:");
	for (const limitation of view.limitations) pushLine(lines, `  - ${limitation}`);
	if (view.limitationsTruncated) pushLine(lines, "  - … limitations truncated");
	if (view.scope) {
		const releaseValid = view.scope.release.approved === false && view.scope.release.status === "not-approved";
		pushLine(
			lines,
			releaseValid
				? `Release approval: not approved (approved: ${String(view.scope.release.approved)}, status: ${view.scope.release.status})`
				: "Release approval: not approved (readiness never grants release approval; reported release scope contradicts the contract and is not honored)",
		);
		const promotion = view.scope.promotion;
		const promotionValid =
			promotion.granted === false &&
			promotion.status === "not-promoted" &&
			promotion.defaultMode === "warn" &&
			promotion.adaptiveGuidance === false;
		pushLine(
			lines,
			promotionValid
				? `Default promotion: not granted (status: ${promotion.status}, mode: ${promotion.defaultMode}, adaptiveGuidance: ${String(promotion.adaptiveGuidance)})`
				: "Default promotion: not granted (readiness never grants default promotion; reported promotion scope contradicts the contract and is not honored)",
		);
		pushLine(
			lines,
			view.scope.strictProfile === "opt-in-only"
				? `Strict profile: ${view.scope.strictProfile}`
				: "Strict profile: opt-in-only (reported profile contradicts the opt-in-only contract and is not honored)",
		);
	} else {
		pushLine(lines, "Release approval: unavailable");
		pushLine(lines, "Default promotion: unavailable");
	}
	pushLine(lines, "Next steps (user-invoked hints only; nothing is executed automatically):");
	for (const hint of view.hints) pushLine(lines, `  - ${hint}`);
	const width = typeof options.width === "number" && Number.isFinite(options.width) ? options.width : undefined;
	return (width ? wrapDisplayLines(lines, width) : lines).join("\n");
}

/** Bounded user-invoked remediation hints for downstream recovery/surfaces. */
export function readinessRemediationHints(view: StrictReadinessPresentation): string[] {
	return projectHints(view.hints, { maxItems: MAX_HINTS, maxChars: MAX_HINT_CHARS });
}

/** Human-readable, redacted, bounded review-findings view. */
export function formatReviewFindingsPresentation(
	input: unknown,
	options: ReviewFindingPresentationOptions & { maxItems?: number; candidateId?: unknown; omitHeader?: boolean } = {},
): string {
	const view = presentReviewFindings(input, options);
	const lines: string[] = [];
	if (options.omitHeader !== true) {
		pushLine(
			lines,
			view.truncated
				? `Review findings: ${view.findings.length} of ${view.totalCount} shown (truncated; ${view.omittedCount} omitted) · blocking: ${view.blockingCount}`
				: `Review findings: ${view.findings.length} · blocking: ${view.blockingCount}`,
		);
	}
	const width = typeof options.width === "number" && Number.isFinite(options.width) ? options.width : undefined;
	if (view.findings.length === 0) {
		if (options.omitHeader !== true) {
			pushLine(lines, view.truncated ? "  - all findings omitted from display" : "  - none or unavailable");
		}
		return (width ? wrapDisplayLines(lines, width) : lines).join("\n");
	}
	for (const finding of view.findings) {
		pushLine(
			lines,
			`  - ${finding.id} [${finding.severity}] role ${finding.role} · status ${finding.status} · ${finding.blocking ? "BLOCKING" : "non-blocking"}`,
		);
		pushLine(lines, `    summary: ${finding.summary}`);
		pushLine(lines, `    evidence: ${finding.evidence}`);
		pushLine(lines, `    revision: ${finding.revision}`);
		pushLine(lines, `    disposition: ${finding.disposition}`);
		pushLine(lines, `    supportingEvidence: ${finding.supportingEvidence ?? "unavailable"}`);
		pushLine(lines, `    acceptedBy: ${finding.acceptedBy ?? "not accepted"}`);
		if (finding.acceptanceProvenance) pushLine(lines, `    acceptanceProvenance: ${finding.acceptanceProvenance}`);
		if (finding.anomaly) pushLine(lines, `    anomaly: ${finding.anomaly}`);
		if (finding.reviewer || finding.runId) {
			pushLine(
				lines,
				`    worker: ${finding.reviewer ?? "unknown"}${finding.runId ? ` · run ${finding.runId}` : ""}`,
			);
		}
		pushLine(lines, `    provenance: ${formatProvenance(finding.provenance)}`);
	}
	return (width ? wrapDisplayLines(lines, width) : lines).join("\n");
}

// Re-export small contract pieces for downstream S5 consumers without new stores.
export const READINESS_PRESENTATION_CONTRACT = {
	version: STRICT_READINESS_VERSION,
	kind: STRICT_READINESS_KIND,
	owner: STRICT_READINESS_OWNER,
	source: STRICT_READINESS_SOURCE,
} as const;
