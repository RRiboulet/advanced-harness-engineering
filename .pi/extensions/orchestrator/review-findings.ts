/**
 * Review finding continuity ledger (retro-09 / R9).
 *
 * A review is evidence for one *change*, not for a commit. Findings keep a
 * stable id, the evidence and revision that introduced them, a severity and a
 * disposition. A later review can update dispositions but can never erase an
 * earlier finding; an open P0-P2 finding keeps settlement blocked until it is
 * disproved, fixed with supporting verification, or explicitly accepted by the
 * user as deferred risk. A model report can never downgrade an earlier
 * finding's severity, and user acceptance must name exact finding ids through
 * the explicit `--accept-findings <id>... -- <reason>` override syntax.
 */

import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import * as path from "node:path";

import { redactSecrets } from "./advisor.ts";
import { sanitizeWorkerText } from "./worker-redaction.ts";

export const REVIEW_FINDINGS_ENTRY_TYPE = "orchestrator-review-findings";
export const REVIEW_FINDINGS_VERSION = 2;
/** Written only by trusted explicit-id user acceptance; older snapshots that
 *  merely carry an `acceptedBy` label are ambiguous and must be renewed. */
export const REVIEW_FINDINGS_ACCEPTANCE_PROVENANCE = "explicit-user-acceptance";

/** Bounds for restored and published finding text fields. */
export const MAX_REVIEW_FINDING_ID_CHARS = 256;
export const MAX_REVIEW_FINDING_SUMMARY_CHARS = 2_000;
export const MAX_REVIEW_FINDING_EVIDENCE_CHARS = 4_000;
export const MAX_REVIEW_FINDING_REVISION_CHARS = 512;
export const MAX_REVIEW_FINDING_SUPPORT_CHARS = 2_000;
const MAX_REVIEW_FINDING_REPORT_KEYS = 32;

/** Heading used by both /review and ordinary reviewer dispatch prompts. */
export const REVIEW_FINDINGS_CONTRACT_HEADER = "## Machine-readable findings";

export const REVIEW_FINDINGS_CONTRACT = `${REVIEW_FINDINGS_CONTRACT_HEADER}
In your final \`subagent-report\` JSON include a \`findings\` array and a \`revision\` string identifying the code state you reviewed (for example \`git rev-parse HEAD\`, plus a dirty marker when the tree is modified). Each finding must carry a stable \`id\`, \`severity\` (P0-P3), \`summary\`, original \`evidence\`, \`revision\`, and \`disposition\` (\`open\`, \`fixed\`, \`disproved\`, or \`deferred\`). Keep an earlier finding's \`id\`, original evidence, and revision unchanged when you update it. A fixed finding needs \`supportingEvidence\` naming the verification; a disproved finding needs \`supportingEvidence\` explaining why it is invalid. Do not claim user acceptance for deferred risk yourself: only the user can accept it with explicit \`--accept-findings <id>... -- <reason>\` override syntax, otherwise report it as open. Never lower an earlier finding's severity; use an evidenced fixed/disproved disposition or explicit user acceptance instead. A later passing review must explicitly account for every earlier finding by id and preserve its original evidence/revision; omitting a finding never clears it. You are an independent read-only reviewer: do not edit files, spawn further reviewers, or re-review an unchanged diff. Report only confirmed findings in \`findings\`; keep unverified leads separate (never as confirmed findings). Confirmed adversarial, security, or correctness findings block: use \`status\` \`blocked\` and list them in \`unresolved\`. Timeout, truncation, unavailable, flaky, stalled, or capped reviews never clear a finding; report remaining findings, attempts, and evidence and escalate.`;

export type ReviewFindingDisposition = "open" | "fixed" | "disproved" | "deferred";
export type ReviewFindingSeverity = "P0" | "P1" | "P2" | "P3";
export type ReviewFindingAcceptanceProvenance = "explicit-user-acceptance";

/** Controller-pinned, independent reviewer provenance for strict closure.
 *  Strict reports can never set or alter this metadata. */
export interface ReviewFindingClosureProvenance {
	source: "strict-controller";
	runId: string;
	candidateId: string;
	role: "reviewer" | "security-reviewer";
	reviewer: string;
	independent: true;
	policyDigest?: string;
	attestationId?: string;
}

export interface ReviewFindingRecord {
	id: string;
	changeKey: string;
	severity: ReviewFindingSeverity;
	summary: string;
	evidence: string;
	revision: string;
	disposition: ReviewFindingDisposition;
	supportingEvidence?: string;
	acceptedBy?: string;
	acceptanceProvenance?: ReviewFindingAcceptanceProvenance;
	/** Strict opt-in only: exact opaque candidate ID that a fixed/disproved
	 *  disposition is bound to. Absent in the default (warn/enforce) ledger. */
	candidateId?: string;
	/** Strict opt-in only: controller-pinned independent reviewer provenance. */
	closureProvenance?: ReviewFindingClosureProvenance;
	legacy?: boolean;
	/** Bounded identities of review reports that have already delivered this
	 *  finding. They distinguish a fresh review run from duplicate delivery or
	 *  replay, even when the finding's original revision is preserved. */
	seenReportKeys?: string[];
	firstSeenAt: number;
	updatedAt: number;
}

export interface ReviewFindingInput {
	id?: unknown;
	severity?: unknown;
	priority?: unknown;
	summary?: unknown;
	title?: unknown;
	description?: unknown;
	text?: unknown;
	evidence?: unknown;
	revision?: unknown;
	disposition?: unknown;
	status?: unknown;
	supportingEvidence?: unknown;
	verification?: unknown;
	resolutionEvidence?: unknown;
	reason?: unknown;
	acceptedBy?: unknown;
	userAccepted?: unknown;
}

export interface ReviewReportLike {
	status?: string;
	summary?: string;
	unresolved?: string[];
	findings?: unknown[];
	revision?: string;
	candidateId?: string;
	reviewCandidateId?: string;
}

export interface StrictReviewFindingMergeOptions extends ReviewFindingMergeOptions {
	/** Current exact candidate identity supplied by the trusted controller. */
	candidateId: unknown;
	/** Controller-pinned independent reviewer provenance (never from a report). */
	provenance?: unknown;
	reportComplete?: boolean;
	settlementStatus?: string;
	settledRole?: string;
	timedOut?: boolean;
	truncated?: boolean;
	unavailable?: boolean;
	attempt?: number;
	maxAttempts?: number;
	attemptCapExhausted?: boolean;
}

export interface StrictReviewFindingsResult {
	changeKey: string;
	candidateId: string;
	accepted: boolean;
	ready: boolean;
	blocking: boolean;
	findings: ReviewFindingRecord[];
	openBlocking: ReviewFindingRecord[];
	openNonBlocking: ReviewFindingRecord[];
	closedFindingIds: string[];
	invalidatedFindingIds: string[];
	reason?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

const STRICT_REVIEWER_ROLES = new Set(["reviewer", "security-reviewer"]);

function normalizeStrictOpaqueString(value: unknown, maxChars = 512): string {
	if (typeof value !== "string") return "";
	const raw = value.trim();
	if (!raw || raw.length > maxChars || /[\u0000-\u001f\u007f]/.test(raw)) return "";
	return raw;
}

/** Validate an opaque strict candidate ID without hashing or rewriting it. */
export function normalizeStrictCandidateId(value: unknown): string {
	return normalizeStrictOpaqueString(value, 512);
}

export function isStrictReviewerRole(value: unknown): boolean {
	return typeof value === "string" && STRICT_REVIEWER_ROLES.has(value.trim().toLowerCase());
}

/** Validate controller-pinned strict closure provenance. */
export function normalizeStrictClosureProvenance(value: unknown): ReviewFindingClosureProvenance | undefined {
	if (!isRecord(value)) return undefined;
	if (value.source !== "strict-controller" || value.independent !== true) return undefined;
	const role = typeof value.role === "string" ? value.role.trim().toLowerCase() : "";
	if (!STRICT_REVIEWER_ROLES.has(role)) return undefined;
	const runId = normalizeStrictOpaqueString(value.runId, 256);
	const candidateId = normalizeStrictCandidateId(value.candidateId);
	const reviewer = normalizeStrictOpaqueString(value.reviewer, 256);
	if (!runId || !candidateId || !reviewer) return undefined;
	const policyDigest = normalizeStrictOpaqueString(value.policyDigest, 512);
	const attestationId = normalizeStrictOpaqueString(value.attestationId, 256);
	return {
		source: "strict-controller",
		runId,
		candidateId,
		role: role as "reviewer" | "security-reviewer",
		reviewer,
		independent: true,
		...(policyDigest ? { policyDigest } : {}),
		...(attestationId ? { attestationId } : {}),
	};
}

function asString(value: unknown): string {
	return typeof value === "string" ? value.trim() : "";
}

function boundText(value: string, maxChars: number): string {
	if (value.length <= maxChars) return value;
	if (maxChars <= 3) return value.slice(0, Math.max(0, maxChars));
	return `${value.slice(0, maxChars - 3).trimEnd()}...`;
}

/** Redact credentials, then bound one restored/published text field. */
function sanitizeFindingText(value: unknown, maxChars: number): string {
	const raw = asString(value);
	if (!raw) return "";
	return boundText(redactSecrets(raw), maxChars);
}

const TRANSFORMED_FINDING_ID_PREFIX = "finding-id-sha256-";
const TRANSFORMED_FINDING_ID_PATTERN = /^finding-id-sha256-[0-9a-f]{64}$/;

/**
 * Preserve an ordinary id verbatim, but derive a stable, secret-free,
 * collision-resistant id whenever redaction or truncation would change it.
 * The redaction check applies the complete downstream worker-context policy,
 * not only the shared text redactor, so worker-only credential shapes cannot
 * collapse distinct ids before this boundary hashes them.
 * Earlier transformed ids round-trip unchanged so reload/update is idempotent.
 */
function sanitizeFindingId(value: unknown): string {
	const raw = asString(value);
	if (!raw) return "";
	if (TRANSFORMED_FINDING_ID_PATTERN.test(raw)) return raw;
	const bounded = boundText(sanitizeWorkerText(raw), MAX_REVIEW_FINDING_ID_CHARS);
	if (bounded === raw && !raw.startsWith(TRANSFORMED_FINDING_ID_PREFIX)) return raw;
	const digest = createHash("sha256").update("review-finding-id\0").update(raw).digest("hex");
	return `${TRANSFORMED_FINDING_ID_PREFIX}${digest}`;
}

/** Stable, secret-free finding identity shared by report and ledger boundaries. */
export function normalizeReviewFindingId(value: unknown): string {
	return sanitizeFindingId(value);
}

function stableFindingId(summary: string, evidence: string): string {
	const digest = createHash("sha256").update(`${summary.trim()}\0${evidence.trim()}`).digest("hex");
	return `F-${digest.slice(0, 12)}`;
}

function sanitizeReportKey(value: unknown): string {
	const raw = asString(value);
	if (!raw) return "";
	return sanitizeFindingId(raw);
}

function sanitizeReportKeys(value: unknown): string[] {
	if (!Array.isArray(value)) return [];
	const keys: string[] = [];
	const seen = new Set<string>();
	for (const item of value) {
		const key = sanitizeReportKey(item);
		if (!key || seen.has(key)) continue;
		seen.add(key);
		keys.push(key);
		if (keys.length > MAX_REVIEW_FINDING_REPORT_KEYS) {
			const dropped = keys.shift();
			if (dropped) seen.delete(dropped);
		}
	}
	return keys;
}

function appendReportKey(existing: unknown, key: string): string[] {
	const keys = sanitizeReportKeys(existing);
	const normalized = sanitizeReportKey(key);
	if (!normalized || keys.includes(normalized)) return keys;
	keys.push(normalized);
	if (keys.length > MAX_REVIEW_FINDING_REPORT_KEYS) {
		keys.splice(0, keys.length - MAX_REVIEW_FINDING_REPORT_KEYS);
	}
	return keys;
}

function mergeReportKeys(first: unknown, second: unknown): string[] {
	let keys = sanitizeReportKeys(first);
	for (const key of sanitizeReportKeys(second)) {
		keys = appendReportKey(keys, key);
	}
	return keys;
}

function reviewReportKey(runId: unknown, revision: string): string {
	const rawRunId = asString(runId);
	if (rawRunId) return sanitizeFindingId(`run:${rawRunId}`);
	return sanitizeFindingId(`revision:${revision}`);
}

export type PriorReviewFinding = Pick<
	ReviewFindingRecord,
	"id" | "severity" | "summary" | "evidence" | "revision"
>;

/** Earlier-findings prompt section shared by /review and delegated reviewers. */
export function formatPriorReviewFindingsSection(findings: readonly PriorReviewFinding[]): string {
	if (findings.length === 0) return "";
	const lines = findings.map(
		(finding) =>
			`- ${sanitizeFindingId(finding.id)} [${sanitizeFindingText(finding.severity, 8)}] ${sanitizeFindingText(finding.summary, MAX_REVIEW_FINDING_SUMMARY_CHARS)} (evidence: ${sanitizeFindingText(finding.evidence, MAX_REVIEW_FINDING_EVIDENCE_CHARS)}; revision: ${sanitizeFindingText(finding.revision, MAX_REVIEW_FINDING_REVISION_CHARS)})`,
	);
	const body = boundText(lines.join("\n"), 3000);
	return `\n\n## Earlier findings for this change\nExplicitly account for every finding below by id in your findings array (fixed with verification evidence, disproved with reasoning, or open). Do not omit them.\n${body}`;
}

/** Complete continuity prompt for a reviewer: schema plus prior open findings. */
export function formatReviewContinuityPrompt(
	findings: readonly PriorReviewFinding[],
	options: { maxChars?: number } = {},
): string {
	const text = `${REVIEW_FINDINGS_CONTRACT}${formatPriorReviewFindingsSection(findings)}`;
	const maxChars = options.maxChars;
	if (typeof maxChars !== "number" || !Number.isFinite(maxChars) || maxChars <= 0 || text.length <= maxChars) {
		return text;
	}
	const suffix = "\n... (review continuity truncated to fit prompt budget)";
	if (maxChars <= suffix.length) return text.slice(0, Math.max(0, maxChars));
	return `${text.slice(0, maxChars - suffix.length).trimEnd()}${suffix}`;
}

function normalizeSeverity(value: unknown, summary: string): ReviewFindingSeverity {
	const raw = typeof value === "string" ? value.trim().toUpperCase() : "";
	const tagged = /\[?(P[0-3])\]?/i.exec(raw)?.[1]?.toUpperCase();
	const fromSummary = /\[?(P[0-3])\]?/i.exec(summary)?.[1]?.toUpperCase();
	const picked = tagged ?? fromSummary;
	return picked === "P0" || picked === "P1" || picked === "P2" || picked === "P3" ? picked : "P1";
}

function normalizeDisposition(value: unknown): ReviewFindingDisposition {
	const raw = typeof value === "string" ? value.trim().toLowerCase() : "";
	if (raw === "fixed" || raw === "resolved" || raw === "addressed") return "fixed";
	if (raw === "disproved" || raw === "invalid" || raw === "false-positive" || raw === "dismissed") return "disproved";
	if (raw === "deferred" || raw === "accepted" || raw === "accepted_with_notes") return "deferred";
	return "open";
}

function isTrustedUserAcceptor(value: string): boolean {
	return /\b(user|human|operator)\b/i.test(value);
}

const SEVERITY_RANK: Readonly<Record<ReviewFindingSeverity, number>> = {
	P0: 0,
	P1: 1,
	P2: 2,
	P3: 3,
};

function severityWasDowngraded(previous: ReviewFindingSeverity, next: ReviewFindingSeverity): boolean {
	return SEVERITY_RANK[next] > SEVERITY_RANK[previous];
}

/** Explicit user finding-acceptance directive accepted by /gate override. */
export const FINDING_ACCEPTANCE_FLAG = "--accept-findings";
export const FINDING_ACCEPTANCE_SYNTAX = `${FINDING_ACCEPTANCE_FLAG} <id> [<id> ...] -- <reason>`;

export interface FindingAcceptanceDirective {
	ids: string[];
	reason: string;
}

/** Parse the leading explicit acceptance directive from an override reason.
 *  Only exact whitespace-delimited ids listed before the first standalone `--`
 *  are accepted; prose before/after is never scanned for finding ids. */
export function parseFindingAcceptanceDirective(text: string): FindingAcceptanceDirective | undefined {
	const raw = text.trim();
	if (!raw.startsWith(FINDING_ACCEPTANCE_FLAG)) return undefined;
	const rest = raw.slice(FINDING_ACCEPTANCE_FLAG.length);
	if (!/^\s/.test(rest)) return undefined;
	const trimmed = rest.trim();
	if (!trimmed) return undefined;
	const tokens = trimmed.split(/\s+/);
	const separator = tokens.indexOf("--");
	if (separator <= 0) return undefined;
	const ids = tokens.slice(0, separator);
	const reason = tokens.slice(separator + 1).join(" ").trim();
	if (!reason) return undefined;
	if (ids.some((id) => !id || id === "--" || /[\u0000-\u001f\u007f]/.test(id))) return undefined;
	return { ids: [...new Set(ids)], reason };
}

function normalizeInputFinding(
	input: ReviewFindingInput | string,
	changeKey: string,
	revision: string,
	now: number,
	trustedUserAcceptance?: { readonly ids: ReadonlySet<string>; readonly evidence?: string },
): ReviewFindingRecord {
	if (typeof input === "string") {
		const summary = sanitizeFindingText(input, MAX_REVIEW_FINDING_SUMMARY_CHARS);
		const evidence = summary;
		return {
			id: stableFindingId(summary, evidence),
			changeKey,
			severity: normalizeSeverity(undefined, summary),
			summary,
			evidence,
			revision,
			disposition: "open",
			firstSeenAt: now,
			updatedAt: now,
		};
	}
	const summary =
		sanitizeFindingText(input.summary, MAX_REVIEW_FINDING_SUMMARY_CHARS) ||
		sanitizeFindingText(input.title, MAX_REVIEW_FINDING_SUMMARY_CHARS) ||
		sanitizeFindingText(input.description, MAX_REVIEW_FINDING_SUMMARY_CHARS) ||
		sanitizeFindingText(input.text, MAX_REVIEW_FINDING_SUMMARY_CHARS) ||
		"Review finding";
	const evidence =
		sanitizeFindingText(input.evidence, MAX_REVIEW_FINDING_EVIDENCE_CHARS) ||
		sanitizeFindingText(input.reason, MAX_REVIEW_FINDING_EVIDENCE_CHARS) ||
		summary;
	const id = sanitizeFindingId(input.id) || stableFindingId(summary, evidence);
	let supportingEvidence =
		sanitizeFindingText(input.supportingEvidence, MAX_REVIEW_FINDING_SUPPORT_CHARS) ||
		sanitizeFindingText(input.verification, MAX_REVIEW_FINDING_SUPPORT_CHARS) ||
		sanitizeFindingText(input.resolutionEvidence, MAX_REVIEW_FINDING_SUPPORT_CHARS) ||
		sanitizeFindingText(input.reason, MAX_REVIEW_FINDING_SUPPORT_CHARS);
	let disposition = normalizeDisposition(input.disposition ?? input.status);
	// Dispositions need evidence; an unsupported "fixed"/"disproved" cannot
	// erase a finding. Deferred risk additionally requires user acceptance
	// recorded through a trusted channel, never a reviewer/model's own claim
	// (`acceptedBy`, `userAccepted`, or free text in the report).
	if (disposition === "fixed" && !supportingEvidence) disposition = "open";
	if (disposition === "disproved" && !supportingEvidence) disposition = "open";
	if (disposition === "deferred") {
		if (trustedUserAcceptance?.ids.has(id)) {
			supportingEvidence =
				supportingEvidence ||
				sanitizeFindingText(trustedUserAcceptance.evidence, MAX_REVIEW_FINDING_SUPPORT_CHARS) ||
				"explicit user acceptance";
		} else {
			disposition = "open";
		}
	}
	const acceptedBy = disposition === "deferred" ? "user" : undefined;
	return {
		id,
		changeKey,
		severity: normalizeSeverity(input.severity ?? input.priority, summary),
		summary,
		evidence,
		revision: sanitizeFindingText(input.revision, MAX_REVIEW_FINDING_REVISION_CHARS) || revision,
		disposition,
		...(supportingEvidence && (disposition === "fixed" || disposition === "disproved" || disposition === "deferred")
			? { supportingEvidence }
			: {}),
		...(acceptedBy
			? { acceptedBy, acceptanceProvenance: REVIEW_FINDINGS_ACCEPTANCE_PROVENANCE as const }
			: {}),
		firstSeenAt: now,
		updatedAt: now,
	};
}

function sanitizeFindingRecord(finding: ReviewFindingRecord): ReviewFindingRecord {
	const supportingEvidence =
		finding.supportingEvidence === undefined
			? undefined
			: sanitizeFindingText(finding.supportingEvidence, MAX_REVIEW_FINDING_SUPPORT_CHARS);
	const acceptedBy =
		finding.acceptedBy === undefined
			? undefined
			: sanitizeFindingText(finding.acceptedBy, MAX_REVIEW_FINDING_ID_CHARS);
	const acceptanceProvenance =
		finding.acceptanceProvenance === REVIEW_FINDINGS_ACCEPTANCE_PROVENANCE
			? REVIEW_FINDINGS_ACCEPTANCE_PROVENANCE
			: undefined;
	const candidateId = normalizeStrictCandidateId(finding.candidateId);
	const closureProvenance = normalizeStrictClosureProvenance(finding.closureProvenance);
	const hasStrictClosure =
		(finding.disposition === "fixed" || finding.disposition === "disproved") &&
		Boolean(candidateId) &&
		Boolean(closureProvenance && closureProvenance.candidateId === candidateId);
	const seenReportKeys = sanitizeReportKeys(finding.seenReportKeys);
	return {
		id: sanitizeFindingId(finding.id),
		changeKey: finding.changeKey,
		severity: finding.severity,
		summary: sanitizeFindingText(finding.summary, MAX_REVIEW_FINDING_SUMMARY_CHARS),
		evidence: sanitizeFindingText(finding.evidence, MAX_REVIEW_FINDING_EVIDENCE_CHARS),
		revision: sanitizeFindingText(finding.revision, MAX_REVIEW_FINDING_REVISION_CHARS),
		disposition: finding.disposition,
		...(supportingEvidence !== undefined ? { supportingEvidence } : {}),
		...(acceptedBy !== undefined ? { acceptedBy } : {}),
		...(acceptanceProvenance && finding.disposition === "deferred" && acceptedBy
			? { acceptanceProvenance }
			: {}),
		...(hasStrictClosure ? { candidateId, closureProvenance: closureProvenance! } : {}),
		...(finding.legacy === true ? { legacy: true } : {}),
		...(seenReportKeys.length > 0 ? { seenReportKeys } : {}),
		firstSeenAt: finding.firstSeenAt,
		updatedAt: finding.updatedAt,
	};
}

/** Stable identity of one change: worktree + branch, never a commit SHA. */
export function reviewChangeKey(cwd?: string): string {
	const base = cwd && cwd.trim() ? cwd.trim() : "";
	if (!base) return "";
	let root = base;
	let branch = "";
	try {
		root = execFileSync("git", ["rev-parse", "--show-toplevel"], {
			cwd: base,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
			timeout: 1000,
		}).trim() || base;
		branch = execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
			cwd: root,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
			timeout: 1000,
		}).trim();
	} catch {
		// git may be absent or the checkout mocked; still resolve a worktree
		// root by walking up to the nearest `.git` entry so subdirectories map
		// to the same change identity.
		try {
			let dir = path.resolve(base);
			while (true) {
				if (existsSync(path.join(dir, ".git"))) {
					root = dir;
					break;
				}
				const parent = path.dirname(dir);
				if (parent === dir) break;
				dir = parent;
			}
		} catch {
			root = base;
		}
	}
	return `${root}\0${branch}`;
}

/** Identify the reviewed code state: git HEAD plus a digest of dirty changes. */
export function reviewRevision(cwd?: string): string {
	const base = cwd && cwd.trim() ? cwd.trim() : "";
	if (!base) return "";
	const opts = {
		cwd: base,
		encoding: "utf8" as const,
		stdio: ["ignore", "pipe", "ignore"] as ["ignore", "pipe", "ignore"],
		timeout: 1500,
	};
	try {
		const head = execFileSync("git", ["rev-parse", "HEAD"], opts).trim();
		if (!head) return "";
		let status = "";
		try {
			status = execFileSync("git", ["status", "--porcelain=v1"], opts).trim();
		} catch {
			status = "";
		}
		if (!status) return head;
		let diff = "";
		try {
			diff = execFileSync("git", ["diff", "HEAD"], { ...opts, maxBuffer: 8 * 1024 * 1024 });
		} catch {
			diff = "";
		}
		const digest = createHash("sha256").update(status).update("\0").update(diff).digest("hex").slice(0, 12);
		return `${head}+dirty-${digest}`;
	} catch {
		return "";
	}
}

export function findingIsBlocking(finding: ReviewFindingRecord): boolean {
	if (finding.disposition !== "open") return false;
	return finding.severity !== "P3";
}

export function openBlockingFindings(
	findings: readonly ReviewFindingRecord[],
	changeKey: string,
): ReviewFindingRecord[] {
	return findings.filter((finding) => finding.changeKey === changeKey && findingIsBlocking(finding));
}

/**
 * Merge one review report into the ledger. A passing report without explicit
 * dispositions leaves earlier findings open; duplicate delivery is idempotent.
 */
export interface ReviewFindingMergeOptions {
	changeKey: string;
	revision?: string;
	now: number;
	runId?: string;
	/** Finding ids explicitly accepted as deferred risk by the user through a
	 * trusted channel (never taken from a reviewer report). */
	userAcceptedFindingIds?: Iterable<string>;
	/** Evidence/reason accompanying the user's explicit acceptance. */
	userAcceptanceEvidence?: string;
}

export function mergeReviewFindings(
	existing: readonly ReviewFindingRecord[],
	report: ReviewReportLike | undefined,
	options: ReviewFindingMergeOptions,
): ReviewFindingRecord[] {
	const next = existing.map((finding) => sanitizeFindingRecord(finding));
	const changeKey = options.changeKey;
	const revision =
		sanitizeFindingText(options.revision, MAX_REVIEW_FINDING_REVISION_CHARS) ||
		sanitizeFindingText(options.runId, MAX_REVIEW_FINDING_ID_CHARS) ||
		"unknown";
	const now = options.now;
	const acceptedIds = new Set<string>();
	if (options.userAcceptedFindingIds) {
		for (const id of options.userAcceptedFindingIds) {
			const normalizedId = sanitizeFindingId(id);
			if (normalizedId) acceptedIds.add(normalizedId);
		}
	}
	const trustedUserAcceptance =
		acceptedIds.size > 0 ? { ids: acceptedIds, evidence: options.userAcceptanceEvidence } : undefined;
	const reportKey = reviewReportKey(options.runId, revision);
	const incomingRaw = Array.isArray(report?.findings) ? report.findings : [];
	const incoming: ReviewFindingInput[] = incomingRaw.filter(
		(item): item is ReviewFindingInput => isRecord(item) || typeof item === "string",
	) as ReviewFindingInput[];

	interface PreparedFinding {
		normalized: ReviewFindingRecord;
		explicitOpen: boolean;
	}
	const prepareFinding = (input: ReviewFindingInput | string): PreparedFinding => {
		const normalized = normalizeInputFinding(input, changeKey, revision, now, trustedUserAcceptance);
		const explicitOpen =
			normalized.disposition === "open" &&
			typeof input !== "string" &&
			Boolean(asString(input.disposition) || asString(input.status));
		return { normalized, explicitOpen };
	};
	// Reconcile duplicate ids inside one report before any replay marker is
	// written: keep the strongest severity and never let conflicting entries
	// optimistically clear a blocking finding.
	const reconcileSameId = (group: PreparedFinding[]): PreparedFinding => {
		if (group.length === 1) return group[0]!;
		let strongest = group[0]!;
		for (const item of group.slice(1)) {
			if (SEVERITY_RANK[item.normalized.severity] < SEVERITY_RANK[strongest.normalized.severity]) {
				strongest = item;
			}
		}
		const dispositions = new Set(group.map((item) => item.normalized.disposition));
		const conflicting = dispositions.size > 1;
		const disposition: ReviewFindingDisposition =
			conflicting ? "open" : group[0]!.normalized.disposition;
		const normalized: ReviewFindingRecord = {
			...strongest.normalized,
			disposition,
		};
		if (disposition === "open") {
			delete normalized.supportingEvidence;
			delete normalized.acceptedBy;
			delete normalized.acceptanceProvenance;
		} else {
			const sameDisposition = group.filter((item) => item.normalized.disposition === disposition);
			const supportingEvidence = sameDisposition
				.map((item) => item.normalized.supportingEvidence)
				.find((value): value is string => Boolean(value));
			if (supportingEvidence) normalized.supportingEvidence = supportingEvidence;
			else delete normalized.supportingEvidence;
			if (disposition === "deferred") {
				const acceptedSource = sameDisposition.find((item) => item.normalized.acceptedBy);
				if (acceptedSource?.normalized.acceptedBy) {
					normalized.acceptedBy = acceptedSource.normalized.acceptedBy;
					normalized.acceptanceProvenance = REVIEW_FINDINGS_ACCEPTANCE_PROVENANCE;
				} else {
					delete normalized.acceptedBy;
					delete normalized.acceptanceProvenance;
				}
			} else {
				delete normalized.acceptedBy;
				delete normalized.acceptanceProvenance;
			}
		}
		return {
			normalized,
			explicitOpen: group.some((item) => item.explicitOpen) || conflicting,
		};
	};
	const upsertPrepared = (prepared: PreparedFinding): void => {
		const { normalized, explicitOpen } = prepared;
		const index = next.findIndex(
			(finding) => finding.changeKey === changeKey && finding.id === normalized.id,
		);
		if (index < 0) {
			next.push({ ...normalized, seenReportKeys: appendReportKey([], reportKey) });
			return;
		}
		const previous = next[index]!;
		const seenReportKeys = sanitizeReportKeys(previous.seenReportKeys);
		// Duplicate delivery or replay of a report that already delivered this
		// finding is a no-op, including after persistence.
		if (reportKey && seenReportKeys.includes(reportKey)) return;
		const isFreshReview =
			seenReportKeys.length > 0 ||
			normalized.revision !== previous.revision ||
			revision !== previous.revision;
		// A review report can never lower an earlier finding's severity, with or
		// without additional evidence. Only an evidenced fix/disproof or explicit
		// user acceptance removes its blocking effect.
		const effectiveSeverity = severityWasDowngraded(previous.severity, normalized.severity)
			? previous.severity
			: normalized.severity;
		// Keep the original evidence/revision and first-seen time; only accepted
		// dispositions and their supporting evidence advance the record.
		const updated: ReviewFindingRecord = {
			...previous,
			severity: effectiveSeverity,
			disposition: normalized.disposition === "open" ? previous.disposition : normalized.disposition,
			...(normalized.supportingEvidence ? { supportingEvidence: normalized.supportingEvidence } : {}),
			...(normalized.acceptedBy
				? { acceptedBy: normalized.acceptedBy, acceptanceProvenance: REVIEW_FINDINGS_ACCEPTANCE_PROVENANCE as const }
				: {}),
			seenReportKeys: appendReportKey(seenReportKeys, reportKey),
			updatedAt: now,
		};
		if (normalized.disposition === "fixed" || normalized.disposition === "disproved") {
			delete updated.acceptedBy;
			delete updated.acceptanceProvenance;
			// Ordinary reports have no candidate-bound strict provenance; clear any
			// prior strict metadata here. The strict wrapper re-binds valid closure
			// from controller-pinned options after the merge.
			delete updated.candidateId;
			delete updated.closureProvenance;
		}
		if (normalized.disposition === "deferred") {
			delete updated.candidateId;
			delete updated.closureProvenance;
		}
		// Reopening is allowed when a genuinely fresh review explicitly returns
		// an open finding, even if it preserved the finding's original revision
		// as the continuity contract requires. Replays were eliminated above.
		if (normalized.disposition === "open" && explicitOpen && isFreshReview) {
			updated.disposition = "open";
			delete updated.supportingEvidence;
			delete updated.acceptedBy;
			delete updated.acceptanceProvenance;
			delete updated.candidateId;
			delete updated.closureProvenance;
		}
		next[index] = updated;
	};
	const groupedIncoming = new Map<string, PreparedFinding[]>();
	for (const item of incoming) {
		const prepared = prepareFinding(item);
		const group = groupedIncoming.get(prepared.normalized.id);
		if (group) group.push(prepared);
		else groupedIncoming.set(prepared.normalized.id, [prepared]);
	}
	for (const group of groupedIncoming.values()) upsertPrepared(reconcileSameId(group));

	const status = typeof report?.status === "string" ? report.status : "";
	const isBlockingReport = !report || status !== "ok";
	const unresolved = Array.isArray(report?.unresolved)
		? report.unresolved.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
		: [];
	if (isBlockingReport) {
		if (unresolved.length > 0) {
			// A mixed report can carry both structured dispositions and newly found
			// textual blockers; keep every unresolved item unless a structured
			// finding already states it verbatim.
			for (const raw of unresolved) {
				const item = raw.trim();
				const alreadyStructured = incoming.some((entry) => {
					if (typeof entry === "string") return entry.trim() === item;
					const summary =
						asString(entry.summary) ||
						asString(entry.title) ||
						asString(entry.description) ||
						asString(entry.text);
					return summary === item || asString(entry.evidence) === item;
				});
				if (!alreadyStructured) upsertPrepared(prepareFinding(item));
			}
		} else if (incoming.length === 0 && report?.summary?.trim()) {
			upsertPrepared(prepareFinding(report.summary.trim()));
		}
	}
	return next;
}

/**
 * Record explicit user acceptance for specifically named open findings of one
 * change (used when the user activates the trusted `/gate override` path).
 * Reviewer reports cannot reach this function. User text must contain an
 * unambiguous leading `--accept-findings <id>... -- <reason>` directive with
 * exact ids; prose mentions and generic reasons defer nothing, while trusted
 * callers may also pass explicit `findingIds`.
 */
export function acceptReviewFindingsByUser(
	findings: readonly ReviewFindingRecord[],
	changeKey: string,
	options: { reason?: string; now: number; findingIds?: Iterable<string> },
): ReviewFindingRecord[] {
	const reason = asString(options.reason);
	let acceptedIds: Set<string>;
	if (options.findingIds !== undefined) {
		acceptedIds = new Set<string>();
		for (const id of options.findingIds) {
			const normalizedId = sanitizeFindingId(id);
			if (normalizedId) acceptedIds.add(normalizedId);
		}
	} else {
		acceptedIds = new Set((parseFindingAcceptanceDirective(reason)?.ids ?? []).map(sanitizeFindingId));
	}
	if (acceptedIds.size === 0) return findings.map((finding) => finding);
	const evidence = sanitizeFindingText(reason, MAX_REVIEW_FINDING_SUPPORT_CHARS) || "explicit user acceptance";
	return findings.map((finding) => {
		if (
			finding.changeKey !== changeKey ||
			finding.disposition !== "open" ||
			!acceptedIds.has(finding.id)
		) {
			return finding;
		}
		const { candidateId: _candidateId, closureProvenance: _closureProvenance, ...rest } = finding;
		return {
			...rest,
			disposition: "deferred",
			supportingEvidence: evidence,
			acceptedBy: "user",
			acceptanceProvenance: REVIEW_FINDINGS_ACCEPTANCE_PROVENANCE as const,
			updatedAt: options.now,
		};
	});
}

export function hasUnaccountedBlockingFindings(
	findings: readonly ReviewFindingRecord[],
	changeKey: string,
): boolean {
	return openBlockingFindings(findings, changeKey).length > 0;
}

export function summarizeOpenFindings(
	findings: readonly ReviewFindingRecord[],
	changeKey: string,
): string | undefined {
	const open = openBlockingFindings(findings, changeKey);
	if (open.length === 0) return undefined;
	const summary = open
		.map(
			(finding) =>
				`${sanitizeFindingId(finding.id)} [${sanitizeFindingText(finding.severity, 8)}] ${sanitizeFindingText(finding.summary, MAX_REVIEW_FINDING_SUMMARY_CHARS)}`,
		)
		.join("; ");
	return boundText(summary, 300);
}

/** Reopen fixed/disproved findings whose strict closure is not bound to the
 *  exact current candidate identity. Preserves original evidence/revision. */
export function invalidateStaleReviewClosures(
	findings: readonly ReviewFindingRecord[],
	changeKey: string,
	candidateIdInput: unknown,
	now = 0,
): { findings: ReviewFindingRecord[]; invalidatedFindingIds: string[] } {
	const candidateId = normalizeStrictCandidateId(candidateIdInput);
	const invalidatedFindingIds: string[] = [];
	const next = findings.map((finding) => {
		if (finding.changeKey !== changeKey) return finding;
		if (finding.disposition !== "fixed" && finding.disposition !== "disproved") return finding;
		const provenance = normalizeStrictClosureProvenance(finding.closureProvenance);
		const valid = Boolean(
			candidateId &&
			strictCandidateClosureValid(finding, candidateId, provenance),
		);
		if (valid) return finding;
		invalidatedFindingIds.push(finding.id);
		const { supportingEvidence: _support, candidateId: _candidate, closureProvenance: _provenance, ...rest } = finding;
		return {
			...rest,
			disposition: "open" as const,
			updatedAt: now > 0 ? now : finding.updatedAt,
		};
	});
	return { findings: next, invalidatedFindingIds };
}

function strictCandidateClosureValid(
	finding: ReviewFindingRecord,
	candidateId: string,
	provenance: ReviewFindingClosureProvenance | undefined,
): boolean {
	return Boolean(
		finding.candidateId === candidateId &&
		provenance &&
		provenance.candidateId === candidateId &&
		finding.supportingEvidence?.trim(),
	);
}

export function mergeStrictReviewFindings(
	existing: readonly ReviewFindingRecord[],
	report: ReviewReportLike | undefined,
	options: StrictReviewFindingMergeOptions,
): StrictReviewFindingsResult {
	const now = options.now;
	const changeKey = options.changeKey;
	const candidateId = normalizeStrictCandidateId(options.candidateId);
	const reconciled = invalidateStaleReviewClosures(existing, changeKey, candidateId, now);
	const invalidated = new Set(reconciled.invalidatedFindingIds);
	const provenance = normalizeStrictClosureProvenance(options.provenance);
	const reportRecord = isRecord(report) ? report : undefined;
	const settledRole =
		typeof options.settledRole === "string" ? options.settledRole.trim().toLowerCase() : "";
	const reportStatus = reportRecord && typeof reportRecord.status === "string" ? reportRecord.status.trim().toLowerCase() : "";

	const fail = (reason: string): StrictReviewFindingsResult => {
		const findings = reconciled.findings;
		return {
			changeKey,
			candidateId,
			accepted: false,
			ready: false,
			blocking: true,
			findings,
			openBlocking: openBlockingFindings(findings, changeKey),
			openNonBlocking: findings.filter(
				(finding) => finding.changeKey === changeKey && finding.disposition === "open" && finding.severity === "P3",
			),
			closedFindingIds: [],
			invalidatedFindingIds: [...invalidated],
			reason,
		};
	};

	if (!candidateId) return fail("strict candidate identity required");
	if (!provenance) return fail("untrusted or missing reviewer provenance");
	if (provenance.candidateId !== candidateId) {
		return fail("reviewer provenance was pinned to a different candidate identity");
	}
	if (settledRole && settledRole !== provenance.role) return fail("reviewer role does not match pinned provenance");
	if (options.settlementStatus && options.settlementStatus !== "completed") {
		return fail(`review settlement status is ${options.settlementStatus}`);
	}
	if (
		options.reportComplete === false ||
		options.timedOut === true ||
		options.truncated === true ||
		options.unavailable === true ||
		options.attemptCapExhausted === true
	) {
		return fail("incomplete, timed-out, truncated, unavailable, or cap-exhausted review");
	}
	if (
		typeof options.attempt === "number" &&
		Number.isFinite(options.attempt) &&
		typeof options.maxAttempts === "number" &&
		Number.isFinite(options.maxAttempts) &&
		options.maxAttempts >= 0 &&
		options.attempt > options.maxAttempts
	) {
		return fail("review attempt cap exceeded");
	}
	if (!reportRecord) return fail("missing review report");
	if (reportRecord.complete === false || reportRecord.incomplete === true || reportRecord.truncated === true || reportRecord.timedOut === true) {
		return fail("incomplete review report");
	}
	if (reportStatus !== "ok" && reportStatus !== "blocked") return fail("incomplete review report status");
	if (!Array.isArray(reportRecord.findings)) return fail("incomplete review report findings");
	const reportCandidate =
		(typeof reportRecord.candidateId === "string" && reportRecord.candidateId.trim()) ||
		(typeof reportRecord.reviewCandidateId === "string" && reportRecord.reviewCandidateId.trim()) ||
		"";
	if (reportCandidate && reportCandidate !== candidateId) {
		return fail("stale review report candidate identity");
	}

	const before = new Map(
		reconciled.findings
			.filter((finding) => finding.changeKey === changeKey)
			.map((finding) => [finding.id, finding] as const),
	);
	const merged = mergeReviewFindings(reconciled.findings, reportRecord as ReviewReportLike, {
		changeKey,
		revision: options.revision,
		now,
		runId: options.runId,
		userAcceptedFindingIds: options.userAcceptedFindingIds,
		userAcceptanceEvidence: options.userAcceptanceEvidence,
	});
	const findings = merged.map((finding) => {
		if (finding.changeKey !== changeKey) return finding;
		if (finding.disposition === "fixed" || finding.disposition === "disproved") {
			const previous = before.get(finding.id);
			const previousValid = Boolean(
				previous &&
				previous.disposition === finding.disposition &&
				previous.candidateId === candidateId &&
				normalizeStrictClosureProvenance(previous.closureProvenance),
			);
			return {
				...finding,
				candidateId,
				closureProvenance: previousValid ? previous!.closureProvenance! : provenance,
			};
		}
		const { candidateId: _candidateId, closureProvenance: _closureProvenance, ...rest } = finding;
		return rest;
	});
	const closedFindingIds: string[] = [];
	for (const finding of findings) {
		if (finding.changeKey !== changeKey) continue;
		if (finding.disposition !== "fixed" && finding.disposition !== "disproved") continue;
		const previous = before.get(finding.id);
		const previouslyValid = Boolean(
			previous &&
			(previous.disposition === "fixed" || previous.disposition === "disproved") &&
			previous.candidateId === candidateId &&
			normalizeStrictClosureProvenance(previous.closureProvenance),
		);
		if (!previouslyValid) closedFindingIds.push(finding.id);
	}
	const openBlocking = openBlockingFindings(findings, changeKey);
	const openNonBlocking = findings.filter(
		(finding) =>
			finding.changeKey === changeKey && finding.disposition === "open" && finding.severity === "P3",
	);
	const blocking = openBlocking.length > 0 || reportStatus !== "ok";
	return {
		changeKey,
		candidateId,
		accepted: true,
		ready: !blocking,
		blocking,
		findings,
		openBlocking,
		openNonBlocking,
		closedFindingIds,
		invalidatedFindingIds: [...invalidated],
	};
}

export interface PersistedReviewLedgerEntry {
	type?: string;
	customType?: string;
	data?: unknown;
	message?: unknown;
}

function restartFindingsFromEntry(
	entry: PersistedReviewLedgerEntry,
	changeKey: string,
): ReviewFindingRecord[] | null {
	if (entry.type !== "custom" || entry.customType !== REVIEW_FINDINGS_ENTRY_TYPE || !isRecord(entry.data)) {
		return null;
	}
	const data = entry.data;
	const entryKey = asString(data.changeKey);
	if (entryKey && changeKey && entryKey !== changeKey) return null;
	if (!Array.isArray(data.findings)) return null;
	const ledgerVersion = typeof data.version === "number" && Number.isFinite(data.version) ? data.version : 1;
	const restored: ReviewFindingRecord[] = [];
	for (const raw of data.findings) {
		if (!isRecord(raw)) continue;
		const summary = sanitizeFindingText(raw.summary, MAX_REVIEW_FINDING_SUMMARY_CHARS);
		const evidence = sanitizeFindingText(raw.evidence, MAX_REVIEW_FINDING_EVIDENCE_CHARS);
		const id = sanitizeFindingId(raw.id);
		if (!id || !summary || !evidence) continue;
		const disposition = normalizeDisposition(raw.disposition);
		const supportingEvidence = sanitizeFindingText(raw.supportingEvidence, MAX_REVIEW_FINDING_SUPPORT_CHARS);
		const acceptedBy = sanitizeFindingText(raw.acceptedBy, MAX_REVIEW_FINDING_ID_CHARS);
		const acceptanceProvenance = asString(raw.acceptanceProvenance);
		// Version 1 snapshots used prose matching that only wrote an `acceptedBy`
		// label, so a deferred label without current explicit-id provenance is
		// ambiguous and must be renewed by the user.
		const trustedExplicitAcceptance =
			ledgerVersion >= 2 &&
			acceptanceProvenance === REVIEW_FINDINGS_ACCEPTANCE_PROVENANCE &&
			isTrustedUserAcceptor(acceptedBy);
		const strictAnnotated = raw.candidateId !== undefined || raw.closureProvenance !== undefined;
		const candidateId = normalizeStrictCandidateId(raw.candidateId);
		const closureProvenance = normalizeStrictClosureProvenance(raw.closureProvenance);
		const strictClosureValid =
			Boolean(candidateId) &&
			Boolean(closureProvenance) &&
			closureProvenance?.candidateId === candidateId;
		const effectiveDisposition: ReviewFindingDisposition =
			(disposition === "fixed" || disposition === "disproved") &&
			(!supportingEvidence || (strictAnnotated && !strictClosureValid))
				? "open"
				: disposition === "deferred" && !trustedExplicitAcceptance
					? "open"
					: disposition;
		const keepAcceptance = effectiveDisposition === "deferred" && trustedExplicitAcceptance;
		const keepStrictClosure =
			(effectiveDisposition === "fixed" || effectiveDisposition === "disproved") && strictClosureValid;
		const seenReportKeys = sanitizeReportKeys(raw.seenReportKeys);
		restored.push({
			id,
			changeKey: entryKey || changeKey,
			severity: normalizeSeverity(raw.severity, summary),
			summary,
			evidence,
			revision: sanitizeFindingText(raw.revision, MAX_REVIEW_FINDING_REVISION_CHARS) || "unknown",
			disposition: effectiveDisposition,
			...(supportingEvidence && effectiveDisposition !== "open" ? { supportingEvidence } : {}),
			...(keepAcceptance && acceptedBy ? { acceptedBy } : {}),
			...(keepAcceptance ? { acceptanceProvenance: REVIEW_FINDINGS_ACCEPTANCE_PROVENANCE as const } : {}),
			...(keepStrictClosure ? { candidateId, closureProvenance: closureProvenance! } : {}),
			...(raw.legacy === true ? { legacy: true } : {}),
			...(seenReportKeys.length > 0 ? { seenReportKeys } : {}),
			firstSeenAt: typeof raw.firstSeenAt === "number" ? raw.firstSeenAt : 0,
			updatedAt: typeof raw.updatedAt === "number" ? raw.updatedAt : 0,
		});
	}
	return restored;
}

function legacyFindingsFromReviewResult(
	entry: PersistedReviewLedgerEntry,
	changeKey: string,
): ReviewFindingRecord[] {
	if (entry.type !== "custom" || entry.customType !== "subagent-review-result" || !isRecord(entry.data)) {
		return [];
	}
	const data = entry.data;
	const entryKey = asString(data.changeKey);
	if (entryKey && changeKey && entryKey !== changeKey) return [];
	const status = asString(data.reportStatus);
	const summary =
		sanitizeFindingText(data.summary, MAX_REVIEW_FINDING_SUMMARY_CHARS) ||
		sanitizeFindingText(data.content, MAX_REVIEW_FINDING_SUMMARY_CHARS) ||
		"legacy review result";
	const id = sanitizeFindingId(data.id) || stableFindingId(summary, "legacy-review-result");
	const legacyId = sanitizeFindingId(`legacy-${id}`);
	if (Array.isArray(data.findings)) {
		// Newer review-result entries carry structured finding evidence; rebuild
		// them without treating the record as legacy. Older records lack this
		// field entirely and remain below.
		const unresolved = Array.isArray(data.unresolved)
			? data.unresolved.filter((item): item is string => typeof item === "string")
			: undefined;
		const revision = sanitizeFindingText(data.revision, MAX_REVIEW_FINDING_REVISION_CHARS) || "unknown";
		return mergeReviewFindings(
			[],
			{
				status: status || undefined,
				summary,
				...(unresolved ? { unresolved } : {}),
				findings: data.findings,
				...(sanitizeFindingText(data.revision, MAX_REVIEW_FINDING_REVISION_CHARS)
					? { revision: sanitizeFindingText(data.revision, MAX_REVIEW_FINDING_REVISION_CHARS) }
					: {}),
			},
			{ changeKey, revision, now: 0, runId: sanitizeFindingText(data.id, MAX_REVIEW_FINDING_ID_CHARS) || undefined },
		);
	}
	if (status === "ok") {
		// Older records carry no finding evidence. They are preserved as legacy,
		// not silently promoted to a verified clean review.
		return [
			{
				id: legacyId,
				changeKey,
				severity: "P1",
				summary: boundText(
					`legacy review record lacks finding evidence: ${summary}`,
					MAX_REVIEW_FINDING_SUMMARY_CHARS,
				),
				evidence: summary,
				revision: sanitizeFindingText(data.revision, MAX_REVIEW_FINDING_REVISION_CHARS) || "legacy",
				disposition: "open",
				legacy: true,
				firstSeenAt: 0,
				updatedAt: 0,
			},
		];
	}
	if (!status || status === "blocked" || status === "failed") {
		return [
			{
				id: legacyId,
				changeKey,
				severity: "P1",
				summary,
				evidence: summary,
				revision: sanitizeFindingText(data.revision, MAX_REVIEW_FINDING_REVISION_CHARS) || "legacy",
				disposition: "open",
				legacy: true,
				firstSeenAt: 0,
				updatedAt: 0,
			},
		];
	}
	return [];
}

/** Monotonic union of persisted snapshots: an omitted finding is never erased. */
function mergeRestoredFindings(
	ledger: readonly ReviewFindingRecord[],
	incoming: readonly ReviewFindingRecord[],
): ReviewFindingRecord[] {
	const next = ledger.map((finding) => ({ ...finding }));
	for (const record of incoming) {
		const index = next.findIndex(
			(finding) => finding.changeKey === record.changeKey && finding.id === record.id,
		);
		if (index < 0) {
			next.push({ ...record });
			continue;
		}
		const previous = next[index]!;
		const newer = record.updatedAt >= previous.updatedAt;
		const seenReportKeys = mergeReportKeys(previous.seenReportKeys, record.seenReportKeys);
		const updated: ReviewFindingRecord = {
			...previous,
			evidence: previous.evidence || record.evidence,
			revision: previous.revision || record.revision,
			summary: previous.summary || record.summary,
			...(seenReportKeys.length > 0 ? { seenReportKeys } : {}),
			firstSeenAt:
				previous.firstSeenAt > 0 && record.firstSeenAt > 0
					? Math.min(previous.firstSeenAt, record.firstSeenAt)
					: previous.firstSeenAt || record.firstSeenAt,
		};
		if (newer) {
			// Restored snapshots preserve an earlier more-severe rating too.
			updated.severity = severityWasDowngraded(previous.severity, record.severity)
				? previous.severity
				: record.severity;
			updated.disposition = record.disposition;
			if (record.supportingEvidence) updated.supportingEvidence = record.supportingEvidence;
			else delete updated.supportingEvidence;
			if (record.acceptedBy && record.disposition === "deferred") {
				updated.acceptedBy = record.acceptedBy;
				if (record.acceptanceProvenance) {
					updated.acceptanceProvenance = record.acceptanceProvenance;
				} else {
					delete updated.acceptanceProvenance;
				}
			} else {
				delete updated.acceptedBy;
				delete updated.acceptanceProvenance;
			}
			if (record.candidateId && (record.disposition === "fixed" || record.disposition === "disproved")) {
				updated.candidateId = record.candidateId;
				if (record.closureProvenance) updated.closureProvenance = record.closureProvenance;
				else delete updated.closureProvenance;
			} else {
				delete updated.candidateId;
				delete updated.closureProvenance;
			}
			if (record.legacy) updated.legacy = true;
			updated.updatedAt = record.updatedAt;
		}
		next[index] = updated;
	}
	return next;
}

/** Rebuild a change's ledger from the session branch (restart / tree switch). */
export function restoreReviewFindings(
	entries: readonly unknown[],
	changeKey: string,
): ReviewFindingRecord[] {
	let ledger: ReviewFindingRecord[] = [];
	for (const raw of entries) {
		if (!isRecord(raw)) continue;
		const entry = raw as PersistedReviewLedgerEntry;
		const persisted = restartFindingsFromEntry(entry, changeKey);
		if (persisted) {
			// Snapshots are cumulative, but an empty/partial later snapshot (for
			// example written before a review was recorded) must not erase history.
			ledger = mergeRestoredFindings(ledger, persisted);
			continue;
		}
		const legacy = legacyFindingsFromReviewResult(entry, changeKey);
		if (legacy.length > 0) {
			// Do not duplicate when a newer ledger entry already contains the id.
			for (const finding of legacy) {
				if (!ledger.some((item) => item.changeKey === changeKey && item.id === finding.id)) {
					ledger.push(finding);
				}
			}
		}
	}
	return ledger;
}

export function serializeReviewFindings(changeKey: string, findings: readonly ReviewFindingRecord[]) {
	return {
		version: REVIEW_FINDINGS_VERSION,
		changeKey,
		findings: findings
			.filter((finding) => finding.changeKey === changeKey)
			.map((finding) => sanitizeFindingRecord(finding)),
	};
}
