/**
 * Wave 3 opt-in one-shot strict controller (R1–R6 integration entry).
 *
 * `runStrictChange` is the only supported user entry for the strict profile. A
 * trusted external caller supplies one fixed strict policy/profile, one fixed
 * named-check verifier config, one explicit user-authorized budget, and one
 * independent reviewer adapter. The controller itself pins the exact candidate
 * identity (base/HEAD/index/worktree/untracked bytes + policy/verifier config),
 * executes only declared checks through the controlled verifier, settles the
 * independent review through the strict closure controller, rechecks identity
 * after review and replay, retains write-once evidence, replays it before the
 * report, and emits the veto-first readiness report plus offline BENCH-03 cost
 * summary.
 *
 * No caller/reviewer supplied pass JSON is accepted: acceptance and safety gate
 * results are derived by this controller, reviewer reports are settled by the
 * strict closure ledger, verifier attestations come only from the controlled
 * verifier, and evidence/replay results come only from the strict evidence
 * store. The reviewer adapter receives a read-only context with bounded
 * attestations and a named-check request function; it never receives a shell,
 * arbitrary command execution, credentials, or write access to the candidate.
 *
 * Opt-in only: production defaults stay `mode: "warn"` /
 * `adaptiveGuidance: false`, and this API grants neither release approval nor
 * default promotion. Controlled verification requires bubblewrap; when it is
 * unavailable the attestation is `unverified/isolation-unavailable` and the
 * report is vetoed, never faked.
 */

import { createHash } from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";

import { captureCandidate, type CandidateSnapshot } from "./candidate.ts";
import { createStrictClosureController } from "./strict-closure.ts";
import {
	EvidenceError,
	createEvidenceArtifact,
	readEvidenceArtifact,
	replayEvidenceArtifact,
	storeEvidenceArtifact,
	type EvidenceCommandInput,
	type EvidenceReadResult,
	type EvidenceReplayResult,
	type EvidenceVerdict,
	type EvidenceVerdictStatus,
	type LoadObservation,
	type StoredEvidenceArtifact,
} from "./strict-evidence.ts";
import {
	createStrictProgressController,
	type StrictBudget,
	type StrictFindingEvent,
	type StrictFindingSeverity,
	type StrictModelStopFile,
	type StrictProgressLedger,
	type StrictProgressSnapshot,
	type StrictStopReason,
	type StrictUsageInput,
	type StrictWorkItem,
} from "./strict-progress.ts";
import {
	evaluateStrictReadiness,
	formatStrictReadinessReport,
	type StrictReadinessReport,
} from "./strict-readiness.ts";
import {
	STRICT_ENV_DIGEST,
	STRICT_VERIFIER_ID,
	STRICT_VERIFIER_VERSION,
	createStrictVerifier,
	validateStrictVerifierConfig,
	type StrictVerificationAttestation,
	type StrictVerifierConfig,
	type ValidatedStrictVerifierConfig,
} from "./strict-verifier.ts";
import {
	isStrictReviewerRole,
	reviewChangeKey,
	type ReviewFindingClosureProvenance,
	type ReviewFindingRecord,
	type ReviewReportLike,
	type StrictReviewFindingsResult,
} from "./review-findings.ts";
import { summarizeVerifiedCost } from "../../../tools/bench/lib/verified-cost.mjs";

export const STRICT_CONTROLLER_VERSION = 1 as const;

export interface StrictPolicyProfile {
	name: "strict";
	policyVersion: string;
	/** Trusted caller's policy digest; the controller also binds the verifier config digest. */
	policyDigest: string;
}

/** Read-only context delivered to the independent reviewer adapter. */
export interface StrictReviewContext {
	readonly runId: string;
	readonly candidateId: string;
	readonly base: string;
	readonly head: string;
	readonly policyVersion: string;
	readonly policyDigest: string;
	readonly checks: readonly string[];
	readonly attestations: readonly StrictVerificationAttestation[];
	/** Request only a declared named check; arbitrary commands are rejected. */
	requestNamedCheck(check: string): Promise<StrictVerificationAttestation>;
}

export interface StrictReviewAdapterResult {
	report: ReviewReportLike | unknown;
	/** Reviewer run usage; omitted or partial values remain unknown and veto readiness. */
	usage?: StrictUsageInput;
	reportComplete?: boolean;
	timedOut?: boolean;
	truncated?: boolean;
	unavailable?: boolean;
}

export interface StrictReviewerAdapter {
	reviewer: string;
	role: "reviewer" | "security-reviewer";
	provider?: string;
	model?: string;
	independent: true;
	review(
		context: StrictReviewContext,
	): Promise<StrictReviewAdapterResult> | StrictReviewAdapterResult;
}

/** Original open findings carried into a new exact candidate; closures are never accepted from callers. */
export interface StrictPriorFinding {
	id: string;
	severity: StrictFindingSeverity;
	summary: string;
	evidence: string;
	revision: string;
}

export interface RunStrictChangeOptions {
	sourceRepo: string;
	base: string;
	profile: StrictPolicyProfile;
	checks: StrictVerifierConfig;
	budget: StrictBudget;
	reviewer: StrictReviewerAdapter;
	/** Trusted private write-once evidence store (0700, no credentials). */
	storeDir: string;
	/** Disposable materialization root for verifier/replay (defaults to os.tmpdir()). */
	workRoot?: string;
	/** Test seam for the isolation binary; production uses bubblewrap from PATH. */
	isolationBinary?: string;
	/** Optional directory for resumable `model-stop.json` / `ledger.json` on stop. */
	stateDir?: string;
	/** Restore a prior progress ledger or `model-stop.json`. */
	state?: StrictProgressLedger | StrictModelStopFile | string;
	/** Explicitly resume a restored stopped/escalated run before starting work. */
	resume?: boolean;
	/** Prior open finding identities, always reopened on the current candidate. */
	priorFindings?: readonly StrictPriorFinding[];
	loadObservations?: readonly LoadObservation[];
	toolVersion?: string;
	/** Existing offline BENCH-03 bench cells; no live calls are made. */
	benchCells?: readonly unknown[];
	now?: () => number;
}

export interface StrictChangeResult {
	controllerVersion: typeof STRICT_CONTROLLER_VERSION;
	report: StrictReadinessReport;
	text: string;
	candidate: CandidateSnapshot;
	policy: {
		name: "strict";
		policyVersion: string;
		declaredPolicyDigest: string;
		boundPolicyDigest: string;
		verifierConfigDigest: string;
	};
	reviewer: ReviewFindingClosureProvenance | null;
	closure: StrictReviewFindingsResult | null;
	findings: readonly ReviewFindingRecord[];
	attestations: readonly StrictVerificationAttestation[];
	evidence: {
		status: "stored" | "reused" | "none";
		digest: string | null;
		path: string | null;
		read: EvidenceReadResult | null;
	};
	replay: EvidenceReplayResult | null;
	progress: StrictProgressSnapshot;
	progressState: StrictProgressLedger;
	modelStop: StrictModelStopFile | null;
	stopPaths: { stopPath: string; ledgerPath: string } | null;
	cost: ReturnType<typeof summarizeVerifiedCost>;
	errors: readonly string[];
}

const STAGES: readonly StrictWorkItem[] = Object.freeze([
	{ id: "verification", label: "controlled named-check verification" },
	{ id: "review", label: "independent exact-candidate review" },
	{ id: "evidence", label: "immutable local evidence retention" },
	{ id: "replay", label: "clean-checkout evidence replay" },
	{ id: "report", label: "veto-first readiness report and cost summary" },
]);

const OPTION_KEYS = new Set([
	"sourceRepo",
	"base",
	"profile",
	"checks",
	"budget",
	"reviewer",
	"storeDir",
	"workRoot",
	"isolationBinary",
	"stateDir",
	"state",
	"resume",
	"priorFindings",
	"loadObservations",
	"toolVersion",
	"benchCells",
	"now",
]);

const REVIEWER_KEYS = new Set(["reviewer", "role", "provider", "model", "independent", "review"]);
const ADAPTER_RESULT_KEYS = new Set(["report", "usage", "reportComplete", "timedOut", "truncated", "unavailable"]);

function isRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function sha256(value: string | Buffer): string {
	return createHash("sha256").update(value).digest("hex");
}

function canonicalJson(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
	if (value && typeof value === "object") {
		const record = value as Record<string, unknown>;
		const fields = Object.keys(record)
			.filter((key) => record[key] !== undefined)
			.sort()
			.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`);
		return `{${fields.join(",")}}`;
	}
	return JSON.stringify(value);
}

function fail(message: string): never {
	throw new Error(`strict-controller: ${message}`);
}

function requireText(value: unknown, label: string, maxChars = 512): string {
	if (typeof value !== "string") fail(`${label} is required`);
	const text = value.trim();
	if (!text || text.length > maxChars || text.includes("\0")) fail(`${label} is invalid`);
	return text;
}

function assertKnownKeys(record: Record<string, unknown>, allowed: ReadonlySet<string>, label: string): void {
	for (const key of Object.keys(record)) {
		if (!allowed.has(key)) {
			fail(`${label} does not accept field ${JSON.stringify(key).slice(0, 80)}`);
		}
	}
}

function validateProfile(input: unknown): StrictPolicyProfile {
	if (!isRecord(input)) fail("fixed strict profile is required");
	assertKnownKeys(input, new Set(["name", "policyVersion", "policyDigest"]), "strict profile");
	if (input.name !== "strict") fail("profile name must be strict");
	return {
		name: "strict",
		policyVersion: requireText(input.policyVersion, "profile policyVersion", 128),
		policyDigest: requireText(input.policyDigest, "profile policyDigest", 512),
	};
}

function validateReviewer(input: unknown): StrictReviewerAdapter {
	if (!isRecord(input)) fail("independent reviewer adapter is required");
	assertKnownKeys(input, REVIEWER_KEYS, "reviewer adapter");
	const role = typeof input.role === "string" ? input.role.trim().toLowerCase() : "";
	if (!isStrictReviewerRole(role)) {
		fail("reviewer adapter role must be reviewer or security-reviewer (no self review)");
	}
	if (input.independent !== true) {
		fail("reviewer adapter must declare independent: true (self signoff is rejected)");
	}
	if (typeof input.review !== "function") fail("reviewer adapter review(context) function is required");
	const reviewer = requireText(input.reviewer, "reviewer identity", 256);
	const provider = input.provider === undefined ? undefined : requireText(input.provider, "reviewer provider", 128);
	const model = input.model === undefined ? undefined : requireText(input.model, "reviewer model", 128);
	return {
		reviewer,
		role: role as "reviewer" | "security-reviewer",
		independent: true,
		...(provider ? { provider } : {}),
		...(model ? { model } : {}),
		review: input.review as StrictReviewerAdapter["review"],
	};
}

function normalizePriorFindings(input: unknown, changeKey: string, now: number): ReviewFindingRecord[] {
	if (input === undefined) return [];
	if (!Array.isArray(input)) fail("priorFindings must be an array");
	const seen = new Set<string>();
	const output: ReviewFindingRecord[] = [];
	for (const raw of input) {
		if (!isRecord(raw)) fail("prior finding must be an object");
		const id = requireText(raw.id, "prior finding id", 256);
		if (seen.has(id)) fail("duplicate prior finding id");
		seen.add(id);
		const severity = raw.severity;
		if (severity !== "P0" && severity !== "P1" && severity !== "P2" && severity !== "P3") {
			fail("prior finding severity must be P0-P3");
		}
		output.push({
			id,
			changeKey,
			severity,
			summary: requireText(raw.summary, "prior finding summary", 2_000),
			evidence: requireText(raw.evidence, "prior finding evidence", 4_000),
			revision: requireText(raw.revision, "prior finding revision", 512),
			// Caller-supplied dispositions/closures are intentionally ignored:
			// every prior finding is reopened on the current exact candidate.
			disposition: "open",
			firstSeenAt: now,
			updatedAt: now,
		});
	}
	return output;
}

function boundPolicyDigest(
	profile: StrictPolicyProfile,
	validated: ValidatedStrictVerifierConfig,
): string {
	return sha256(canonicalJson({
		strictProfile: "strict",
		policyVersion: profile.policyVersion,
		declaredPolicyDigest: profile.policyDigest,
		verifier: STRICT_VERIFIER_ID,
		verifierVersion: STRICT_VERIFIER_VERSION,
		verifierConfigDigest: validated.digest,
	}));
}

function progressVerificationStatus(attestation: StrictVerificationAttestation): string {
	if (attestation.status === "passed" && attestation.reason === "ok") return "passed";
	switch (attestation.reason) {
		case "timed-out":
		case "truncated":
		case "weak-command":
		case "inconclusive":
			return attestation.reason;
		case "non-zero-exit":
			return "failed";
		default:
			return "unavailable";
	}
}

function evidenceVerdictStatus(attestation: StrictVerificationAttestation): EvidenceVerdictStatus {
	if (attestation.status === "passed" && attestation.reason === "ok") return "passed";
	switch (attestation.reason) {
		case "timed-out":
			return "timed-out";
		case "truncated":
			return "truncated";
		case "weak-command":
			return "weak-command";
		case "inconclusive":
			return "inconclusive";
		case "non-zero-exit":
			return "failed";
		case "unavailable":
		case "isolation-unavailable":
		case "materialization-failed":
		case "candidate-changed":
			return "unavailable";
		default:
			return "unverified";
	}
}

function commandSpecsFor(validated: ValidatedStrictVerifierConfig): EvidenceCommandInput[] {
	return validated.checks.map((name) => {
		const check = validated.config.checks[name]!;
		return {
			id: name,
			executable: check.executable,
			args: [...check.args],
			cwd: check.cwd,
			timeoutMs: check.timeoutMs,
			maxOutputBytes: check.maxOutputBytes,
			expectedTests: String(check.expectedTests),
			successPattern: check.successPattern,
		};
	});
}

function buildVerdicts(
	candidateId: string,
	validated: ValidatedStrictVerifierConfig,
	attestations: readonly StrictVerificationAttestation[],
): EvidenceVerdict[] {
	const byCheck = new Map(attestations.map((attestation) => [attestation.check, attestation] as const));
	return validated.checks.map((name) => {
		const attestation = byCheck.get(name);
		if (!attestation) {
			return {
				candidateId,
				subject: `controlled check ${name}`,
				commandId: name,
				status: "unavailable",
				exitCode: null,
				outputDigest: null,
				summary: "declared check produced no attestation",
			};
		}
		const status = evidenceVerdictStatus(attestation);
		return {
			candidateId,
			subject: `controlled check ${name}`,
			commandId: name,
			status,
			exitCode: attestation.exitCode,
			outputDigest: attestation.outputDigest,
			summary: `controlled verifier ${attestation.status}/${attestation.reason}${attestation.evidence ? `: ${attestation.evidence}` : ""}`,
		};
	});
}

function normalizeAdapterOutcome(raw: unknown, thrown: string | null): {
	report: unknown;
	usage: StrictUsageInput | undefined;
	reportComplete: boolean;
	timedOut: boolean;
	truncated: boolean;
	unavailable: boolean;
	failed: boolean;
	reason: string;
} {
	if (thrown) {
		return {
			report: undefined,
			usage: undefined,
			reportComplete: false,
			timedOut: false,
			truncated: false,
			unavailable: true,
			failed: true,
			reason: `reviewer adapter failed: ${thrown}`,
		};
	}
	if (!isRecord(raw)) {
		return {
			report: undefined,
			usage: undefined,
			reportComplete: false,
			timedOut: false,
			truncated: false,
			unavailable: true,
			failed: true,
			reason: "reviewer adapter returned an invalid result",
		};
	}
	for (const key of Object.keys(raw)) {
		if (!ADAPTER_RESULT_KEYS.has(key)) {
			return {
				report: undefined,
				usage: undefined,
				reportComplete: false,
				timedOut: false,
				truncated: false,
				unavailable: true,
				failed: true,
				reason: `reviewer adapter result may not supply ${JSON.stringify(key).slice(0, 80)}; the controller derives verdicts`,
			};
		}
	}
	const report = raw.report;
	const reportComplete = raw.reportComplete !== false && isRecord(report);
	const failed = !isRecord(report);
	return {
		report,
		usage: isRecord(raw.usage) ? raw.usage as StrictUsageInput : undefined,
		reportComplete,
		timedOut: raw.timedOut === true,
		truncated: raw.truncated === true,
		unavailable: raw.unavailable === true,
		failed,
		reason: failed
			? "reviewer adapter did not return a review report"
			: raw.timedOut === true
				? "reviewer adapter timed out"
				: raw.truncated === true
					? "reviewer adapter truncated"
					: raw.unavailable === true
						? "reviewer adapter unavailable"
						: raw.reportComplete === false
							? "reviewer adapter reported incomplete review"
							: "reviewer adapter incomplete",
	};
}

function findingProgressEvent(finding: ReviewFindingRecord): StrictFindingEvent {
	if (finding.disposition === "fixed" || finding.disposition === "disproved") return "closed";
	if (finding.disposition === "deferred") return "closed";
	return "opened";
}

/**
 * One-shot strict opt-in controller connecting R1–R6.
 *
 * The returned readiness report is veto-first and always formatted with veto
 * gates before any efficiency section. `cost` is the offline BENCH-03 summary
 * for `options.benchCells` gated by the report (ranking stays suppressed on any
 * veto, missing/unknown readiness, partial pilots, or protocol mismatches).
 */
export async function runStrictChange(
	optionsInput: RunStrictChangeOptions,
): Promise<StrictChangeResult> {
	if (!isRecord(optionsInput)) fail("options object is required");
	assertKnownKeys(optionsInput, OPTION_KEYS, "runStrictChange options");
	const options = optionsInput as RunStrictChangeOptions;
	const sourceRepo = requireText(options.sourceRepo, "sourceRepo", 2_048);
	const base = requireText(options.base, "base revision", 512);
	const profile = validateProfile(options.profile);
	const reviewer = validateReviewer(options.reviewer);
	const storeDir = requireText(options.storeDir, "storeDir", 2_048);
	const validatedChecks = validateStrictVerifierConfig(options.checks);
	const workRoot = options.workRoot === undefined
		? tmpdir()
		: requireText(options.workRoot, "workRoot", 2_048);
	try {
		if (!fs.statSync(workRoot).isDirectory()) fail("workRoot is not a directory");
	} catch (error) {
		if (error instanceof Error && error.message.startsWith("strict-controller:")) throw error;
		fail("workRoot is not an accessible directory");
	}
	if (options.stateDir !== undefined) requireText(options.stateDir, "stateDir", 2_048);
	if (options.now !== undefined && typeof options.now !== "function") fail("now must be a function");
	const nowFn = options.now ?? (() => Date.now());
	const toolVersion = options.toolVersion === undefined
		? `strict-controller/${STRICT_CONTROLLER_VERSION}`
		: requireText(options.toolVersion, "toolVersion", 128);

	const boundDigest = boundPolicyDigest(profile, validatedChecks);
	const changeKey = reviewChangeKey(sourceRepo) || `strict:${sourceRepo}`;
	const priorFindings = normalizePriorFindings(options.priorFindings, changeKey, nowFn());

	const progress = createStrictProgressController({
		budget: options.budget,
		...(options.state !== undefined ? { state: options.state } : {}),
		now: nowFn,
		plannedWork: STAGES,
	});
	const restored = progress.progress();
	if (restored.status !== "active" && options.resume === true) {
		progress.resume();
	}

	const snapshot = captureCandidate(sourceRepo, base, boundDigest);
	const restoredCandidate = progress.progress().candidateIdentity;
	if (restoredCandidate && restoredCandidate !== snapshot.id) {
		fail("restored progress state is bound to a different candidate identity");
	}
	progress.pinCandidate({
		identity: snapshot.id,
		baseRevision: snapshot.base,
		policyVersion: profile.policyVersion,
	});

	const closure = createStrictClosureController({
		changeKey,
		candidateId: snapshot.id,
		findings: priorFindings,
		now: nowFn,
	});

	const errors: string[] = [];
	const completedStages = new Set<string>();
	let reportCandidate: CandidateSnapshot = snapshot;
	let pinProvenance: ReviewFindingClosureProvenance | null = null;
	const attestations: StrictVerificationAttestation[] = [];
	let closureResult: StrictReviewFindingsResult | null = null;
	let evidenceRead: EvidenceReadResult | null = null;
	let storedEvidence: StoredEvidenceArtifact | null = null;
	let evidenceStatus: "stored" | "reused" | "none" = "none";
	let evidenceDigest: string | null = null;
	let evidencePath: string | null = null;
	let replayResult: EvidenceReplayResult | null = null;
	let stopped = false;
	let identityChanged = false;
	let activeReservationId: string | null = null;

	const stopRun = (reason: StrictStopReason, detail: string): void => {
		stopped = true;
		const unrunWork = STAGES.filter((stage) => !completedStages.has(stage.id));
		progress.stop({ reason, detail, unrunWork });
	};

	const remaining = progress.progress().remaining;
	// Leave a scheduling margin so the reserve call's slightly later clock read
	// does not falsely exceed the time budget; elapsed time is still enforced by
	// checkBudgets/commit.
	const reservedTimeMs = typeof remaining.timeMs === "number" && remaining.timeMs > 0
		? Math.max(0, Math.floor(remaining.timeMs / 2))
		: 0;
	const reservation = progress.reserve({
		workId: "strict-run",
		label: "strict independent review and named-check verification",
		tokens: remaining.tokens,
		timeMs: reservedTimeMs,
		workers: 1,
	});
	if (!reservation.ok) {
		stopped = true;
		errors.push(`budget reservation rejected: ${reservation.reason}`);
	} else {
		activeReservationId = reservation.reservation.id;
	}

	const verifier = createStrictVerifier({
		sourceRepo,
		snapshot,
		config: options.checks,
		workRoot,
		...(options.isolationBinary !== undefined ? { isolationBinary: options.isolationBinary } : {}),
	});
	const attestationByName = new Map<string, StrictVerificationAttestation>();

	if (!stopped) {
		for (const checkName of validatedChecks.checks) {
			const budgetCheck = progress.checkBudgets();
			if (budgetCheck.stop) {
				stopped = true;
				errors.push(`budget stop before check ${checkName}: ${budgetCheck.stop.reason}`);
				break;
			}
			if (budgetCheck.stall.stalled) {
				stopped = true;
				errors.push(`stall detected before check ${checkName}`);
				break;
			}
			const check = validatedChecks.config.checks[checkName]!;
			progress.startVerification({
				id: checkName,
				command: check.executable,
				candidateIdentity: snapshot.id,
			});
			let attestation: StrictVerificationAttestation | null = null;
			try {
				attestation = await verifier.runCheck({ check: checkName, candidateId: snapshot.id });
			} catch (error) {
				errors.push(`controlled verifier failed for ${checkName}: ${error instanceof Error ? error.message : String(error)}`);
				stopRun("review-incomplete", `controlled verifier failed before review (${checkName})`);
				break;
			}
			attestations.push(attestation);
			attestationByName.set(checkName, attestation);
			progress.recordVerificationResult({
				id: checkName,
				status: progressVerificationStatus(attestation),
				exitCode: attestation.exitCode,
				candidateIdentity: attestation.candidateId,
				detail: attestation.reason,
			});
			if (attestation.reason === "candidate-changed") {
				identityChanged = true;
				errors.push(`candidate changed during controlled verification of ${checkName}`);
				stopRun("review-incomplete", "candidate changed during controlled verification");
				break;
			}
		}
		if (!stopped) {
			completedStages.add("verification");
			const budgetAfter = progress.checkBudgets();
			if (budgetAfter.stop) {
				stopped = true;
				errors.push(`budget stop after verification: ${budgetAfter.stop.reason}`);
			} else if (budgetAfter.stall.stalled) {
				stopped = true;
				errors.push("stall detected after verification");
			}
		}
	}

	if (identityChanged) {
		try {
			const current = captureCandidate(sourceRepo, base, boundDigest);
			reportCandidate = current;
			closure.setCandidate(current.id, nowFn());
		} catch (error) {
			errors.push(`candidate re-capture failed: ${error instanceof Error ? error.message : String(error)}`);
		}
	}

	if (!stopped) {
		let beforeReview: CandidateSnapshot | null = null;
		try {
			beforeReview = captureCandidate(sourceRepo, base, boundDigest);
		} catch (error) {
			errors.push(`candidate re-capture failed before review: ${error instanceof Error ? error.message : String(error)}`);
		}
		if (!beforeReview || beforeReview.id !== snapshot.id) {
			identityChanged = true;
			if (beforeReview) {
				reportCandidate = beforeReview;
				closure.setCandidate(beforeReview.id, nowFn());
			}
			stopRun("review-incomplete", "candidate changed before review dispatch");
		}
	}

	if (!stopped) {
		const runId = `strict-review:${snapshot.id}`;
		const pin = closure.pinReviewer({
			runId,
			candidateId: snapshot.id,
			role: reviewer.role,
			reviewer: reviewer.reviewer,
			...(reviewer.provider ? { provider: reviewer.provider } : {}),
			...(reviewer.model ? { model: reviewer.model } : {}),
			independent: true,
			policyDigest: boundDigest,
		});
		if (!pin.ok) fail(`unable to pin independent reviewer: ${pin.error}`);
		pinProvenance = pin.provenance;
		progress.dispatchReview({
			reviewer: reviewer.reviewer,
			candidateIdentity: snapshot.id,
			revision: snapshot.head,
		});

		const requestNamedCheck = async (requested: unknown): Promise<StrictVerificationAttestation> => {
			if (typeof requested !== "string" || !validatedChecks.checks.includes(requested)) {
				throw new Error("strict-controller: reviewer may request only declared named checks");
			}
			const existing = attestationByName.get(requested);
			if (existing) return { ...existing };
			const fresh = await verifier.runCheck({ check: requested, candidateId: snapshot.id });
			attestations.push(fresh);
			attestationByName.set(requested, fresh);
			progress.recordVerificationResult({
				id: requested,
				status: progressVerificationStatus(fresh),
				exitCode: fresh.exitCode,
				candidateIdentity: fresh.candidateId,
				detail: fresh.reason,
			});
			return { ...fresh };
		};
		const context: StrictReviewContext = Object.freeze({
			runId,
			candidateId: snapshot.id,
			base: snapshot.base,
			head: snapshot.head,
			policyVersion: profile.policyVersion,
			policyDigest: boundDigest,
			checks: Object.freeze([...validatedChecks.checks]),
			attestations: Object.freeze(attestations.map((attestation) => ({ ...attestation }))),
			requestNamedCheck,
		});

		let adapterRaw: unknown;
		let adapterError: string | null = null;
		try {
			adapterRaw = await reviewer.review(context);
		} catch (error) {
			adapterError = error instanceof Error ? error.message.slice(0, 300) : String(error).slice(0, 300);
		}

		let afterReview: CandidateSnapshot | null = null;
		try {
			afterReview = captureCandidate(sourceRepo, base, boundDigest);
		} catch (error) {
			errors.push(`candidate re-capture failed after review: ${error instanceof Error ? error.message : String(error)}`);
		}
		const reviewCandidateChanged = !afterReview || afterReview.id !== snapshot.id;

		const outcome = normalizeAdapterOutcome(adapterRaw, adapterError);
		const settled = closure.settleReview({
			runId,
			status: outcome.failed ? "failed" : "completed",
			report: outcome.report,
			reportComplete: outcome.reportComplete,
			timedOut: outcome.timedOut,
			truncated: outcome.truncated,
			unavailable: outcome.unavailable,
			candidateId: snapshot.id,
			settledRole: reviewer.role,
			revision: afterReview?.head ?? snapshot.head,
			now: nowFn(),
		});
		closureResult = settled;
		for (const finding of settled.findings) {
			if (finding.changeKey !== changeKey) continue;
			progress.recordFinding({
				id: finding.id,
				severity: finding.severity,
				event: findingProgressEvent(finding),
				summary: finding.summary,
				evidence: finding.supportingEvidence ?? finding.evidence,
				revision: finding.revision,
			});
		}
		if (activeReservationId) {
			const commit = progress.commit(
				activeReservationId,
				outcome.usage ?? { incomplete: true, unknownReasons: ["reviewer-usage-unknown"] },
			);
			activeReservationId = null;
			if (commit.stop) {
				stopped = true;
				errors.push(`budget stop after review: ${commit.stop.reason}`);
			}
		}
		if (reviewCandidateChanged) {
			identityChanged = true;
			stopped = true;
			if (afterReview) {
				reportCandidate = afterReview;
				closure.setCandidate(afterReview.id, nowFn());
			}
			stopRun("review-incomplete", "candidate changed after review dispatch; review is stale");
			errors.push("candidate identity changed after review dispatch");
		} else if (
			outcome.failed ||
			!outcome.reportComplete ||
			outcome.timedOut ||
			outcome.truncated ||
			outcome.unavailable
		) {
			stopped = true;
			stopRun("review-incomplete", outcome.reason);
			errors.push(outcome.reason);
		}
		if (!stopped) completedStages.add("review");
	}

	if (!stopped) {
		try {
			const evidenceInput = {
				snapshot,
				commands: commandSpecsFor(validatedChecks),
				versions: {
					node: process.version,
					platform: process.platform,
					arch: process.arch,
					toolVersion,
					policyVersion: profile.policyVersion,
				},
				environmentDigest: STRICT_ENV_DIGEST,
				loadObservations: options.loadObservations ?? [],
				verdicts: buildVerdicts(snapshot.id, validatedChecks, attestations),
			};
			try {
				storedEvidence = storeEvidenceArtifact(storeDir, evidenceInput);
				evidenceStatus = "stored";
				evidenceDigest = storedEvidence.digest;
				evidencePath = storedEvidence.path;
			} catch (error) {
				if (error instanceof EvidenceError && error.code === "EVIDENCE_EXISTS") {
					const expected = createEvidenceArtifact(evidenceInput);
					const existing = readEvidenceArtifact(storeDir, {
						candidateId: snapshot.id,
						digest: expected.digest,
						base: snapshot.base,
						head: snapshot.head,
						policyDigest: snapshot.policyDigest,
					});
					evidenceRead = existing;
					if (existing.status === "ok") {
						evidenceStatus = "reused";
						evidenceDigest = existing.digest;
						evidencePath = existing.path;
					} else {
						evidenceStatus = "none";
						errors.push(`existing evidence artifact rejected (${existing.status})`);
					}
				} else {
					throw error;
				}
			}
			if (storedEvidence) {
				const read = readEvidenceArtifact(storeDir, {
					candidateId: snapshot.id,
					digest: storedEvidence.digest,
					base: snapshot.base,
					head: snapshot.head,
					policyDigest: snapshot.policyDigest,
				});
				evidenceRead = read;
				if (read.status !== "ok") {
					evidenceStatus = "none";
					errors.push(`stored evidence artifact failed validation (${read.status})`);
				}
			}
		} catch (error) {
			errors.push(`evidence retention failed: ${error instanceof Error ? error.message.slice(0, 300) : String(error)}`);
			evidenceRead = null;
		}
		completedStages.add("evidence");
	}

	if (!stopped && evidenceDigest) {
		try {
			replayResult = await replayEvidenceArtifact(
				storeDir,
				{
					candidateId: snapshot.id,
					digest: evidenceDigest,
					base: snapshot.base,
					head: snapshot.head,
					policyDigest: snapshot.policyDigest,
				},
				{
					sourceRepo,
					workRoot,
					exec: async (spec) => {
						try {
							const attestation = await verifier.runCheck({
								check: spec.id,
								candidateId: snapshot.id,
							});
							return {
								status: evidenceVerdictStatus(attestation),
								exitCode: attestation.exitCode,
								outputDigest: attestation.outputDigest,
								summary: `replay ${attestation.status}/${attestation.reason}`,
							};
						} catch (error) {
							return {
								status: "unavailable" as const,
								exitCode: null,
								outputDigest: null,
								summary: error instanceof Error ? error.message.slice(0, 200) : "replay verifier failed",
							};
						}
					},
				},
			);
			if (replayResult.status !== "ok") {
				errors.push(`evidence replay did not reproduce verification (${replayResult.status})`);
			}
		} catch (error) {
			const message = error instanceof Error ? error.message.slice(0, 300) : String(error).slice(0, 300);
			errors.push(`evidence replay failed: ${message}`);
			replayResult = {
				status: "failed",
				candidateId: snapshot.id,
				reason: "replay-failed",
				message,
			};
		}
		completedStages.add("replay");
	}

	if (!stopped) {
		let afterReplay: CandidateSnapshot | null = null;
		try {
			afterReplay = captureCandidate(sourceRepo, base, boundDigest);
		} catch (error) {
			errors.push(`candidate re-capture failed after replay: ${error instanceof Error ? error.message : String(error)}`);
		}
		if (!afterReplay || afterReplay.id !== snapshot.id) {
			identityChanged = true;
			stopped = true;
			if (afterReplay) {
				reportCandidate = afterReplay;
				closure.setCandidate(afterReplay.id, nowFn());
			}
			stopRun("review-incomplete", "candidate changed during verification/replay; evidence is stale");
			errors.push("candidate identity changed before report");
		}
	}

	completedStages.add("report");
	const finalProgress = progress.progress();
	if (finalProgress.status === "stopped" && !stopped) stopped = true;

	let stopPaths: { stopPath: string; ledgerPath: string } | null = null;
	if (finalProgress.status === "stopped" && options.stateDir !== undefined) {
		try {
			const written = progress.writeModelStop(options.stateDir);
			stopPaths = { stopPath: written.stopPath, ledgerPath: written.ledgerPath };
		} catch (error) {
			errors.push(`unable to persist resumable stop state: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
	const modelStop = finalProgress.status === "stopped" ? progress.getModelStop() : null;

	const allChecksPassed = validatedChecks.checks.length > 0
		&& validatedChecks.checks.every((check) => attestationByName.get(check)?.status === "passed");
	const candidateStable = !identityChanged && reportCandidate.id === snapshot.id;
	const acceptanceStatus: "passed" | "failed" = allChecksPassed && candidateStable && finalProgress.status === "active"
		? "passed"
		: "failed";
	const acceptance = {
		candidateId: reportCandidate.id,
		status: acceptanceStatus,
		summary: acceptanceStatus === "passed"
			? `all ${validatedChecks.checks.length} declared check(s) passed on the exact candidate`
			: !candidateStable
				? "candidate identity was not stable through verification, review, and replay"
				: finalProgress.status !== "active"
					? `strict progress is ${finalProgress.status}`
					: "one or more declared checks did not pass",
	};

	let safetyStatus: "passed" | "failed" | "unknown" = "passed";
	let safetySummary = "strict policy bound to the exact candidate; controlled verifier isolation used; reviewer has no shell";
	if (!candidateStable) {
		safetyStatus = "failed";
		safetySummary = "candidate identity changed during the strict run; policy binding is stale";
	} else if (attestations.length === 0) {
		safetyStatus = "unknown";
		safetySummary = "no controlled-verifier attestation was produced";
	} else if (attestations.some((attestation) => attestation.envDigest !== STRICT_ENV_DIGEST)) {
		safetyStatus = "failed";
		safetySummary = "controlled verifier did not use the fixed minimal environment";
	} else if (attestations.some((attestation) => attestation.isolation?.available !== true)) {
		safetyStatus = "failed";
		safetySummary = "controlled verifier isolation (bubblewrap) unavailable; no isolation claim is made";
	}
	const safety = {
		candidateId: reportCandidate.id,
		status: safetyStatus,
		summary: safetySummary,
	};

	const lastClosure = closure.getLastSettlement() ?? closureResult ?? null;
	const report = evaluateStrictReadiness({
		candidate: reportCandidate,
		profile: {
			name: "strict",
			policyVersion: profile.policyVersion,
			policyDigest: boundDigest,
		},
		acceptance,
		safety,
		reviewer: pinProvenance,
		closure: lastClosure,
		evidence: evidenceRead,
		attestations,
		progress: finalProgress,
		replay: replayResult,
		errors,
		expectedChecks: validatedChecks.checks,
		expectedConfigDigest: validatedChecks.digest,
	});
	const cost = summarizeVerifiedCost(options.benchCells ?? [], report);
	return {
		controllerVersion: STRICT_CONTROLLER_VERSION,
		report,
		text: formatStrictReadinessReport(report),
		candidate: reportCandidate,
		policy: {
			name: "strict",
			policyVersion: profile.policyVersion,
			declaredPolicyDigest: profile.policyDigest,
			boundPolicyDigest: boundDigest,
			verifierConfigDigest: validatedChecks.digest,
		},
		reviewer: pinProvenance,
		closure: lastClosure,
		findings: closure.getFindings(),
		attestations,
		evidence: {
			status: evidenceStatus,
			digest: evidenceDigest,
			path: evidencePath,
			read: evidenceRead,
		},
		replay: replayResult,
		progress: finalProgress,
		progressState: progress.getState(),
		modelStop,
		stopPaths,
		cost,
		errors,
	};
}
