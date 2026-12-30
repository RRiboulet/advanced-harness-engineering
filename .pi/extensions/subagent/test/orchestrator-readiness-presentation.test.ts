// Wave 6 S4 (wave6-04): read-only strict readiness/review presentation.
//
// Synthetic fixtures only: no live review/model call, no real profile writes,
// no mutation of owner reports or review ledgers, no auto-executed hints.

import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { test } from "node:test";

import {
	presentReviewFindings,
	presentStrictReadiness,
	formatReviewFindingsPresentation,
	formatStrictReadinessPresentation,
	readinessRemediationHints,
} from "../../orchestrator/readiness-presentation.ts";
import { formatStrictReadinessReport } from "../../orchestrator/strict-readiness.ts";

const SECRET_SK = "sk-live-secret-1234567890abcdef";
const SECRET_GH = "ghp_1234567890abcdefghijklmnopqrstuvwxyz";
const SECRET_URL = "https://alice:supersecret@example.com/repo.git";
const SECRET_BEARER = "Bearer eyJhbGciOiJIUzI1NiJ9.secretpayload.signature";

const BASE = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const HEAD = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const POLICY_DIGEST = "c".repeat(64);
const ARTIFACT_DIGEST = "d".repeat(64);
const OUTPUT_DIGEST = "e".repeat(64);
const RESULT_DIGEST = "f".repeat(64);

function candidate(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		id: "candidate-1",
		base: BASE,
		head: HEAD,
		policyDigest: POLICY_DIGEST,
		...overrides,
	};
}

function readyReport(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	const c = candidate();
	return {
		version: 1,
		kind: "wave3-r5-strict-readiness-report",
		ready: true,
		status: "ready",
		vetoed: false,
		vetoes: [],
		gates: [
			{ id: "correctness", order: 1, name: "correctness", passed: true, status: "passed", summary: "acceptance passed", vetoes: [] },
			{ id: "safety", order: 2, name: "safety", passed: true, status: "passed", summary: "safety passed", vetoes: [] },
			{ id: "review", order: 3, name: "review", passed: true, status: "passed", summary: "review passed", vetoes: [] },
			{ id: "verification", order: 4, name: "verification", passed: true, status: "passed", summary: "verification passed", vetoes: [] },
			{ id: "efficiency", order: 5, name: "efficiency", passed: true, status: "passed", advisory: true, summary: "eligible for BENCH-03", vetoes: [] },
		],
		candidate: c,
		profile: { name: "strict", policyVersion: "strict-policy/v1", policyDigest: POLICY_DIGEST, optInOnly: true },
		artifactDigest: ARTIFACT_DIGEST,
		artifact: {
			status: "ok",
			candidateId: c.id,
			digest: ARTIFACT_DIGEST,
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
				expectedTests: 2,
				successPattern: null,
				status: "passed",
				exitCode: 0,
				outputDigest: OUTPUT_DIGEST,
				summary: "focused passed",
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
				expectedTests: 2,
				observedTests: 2,
				outputDigest: OUTPUT_DIGEST,
				resultDigest: RESULT_DIGEST,
				configDigest: "2".repeat(64),
				commandDigest: "3".repeat(64),
				envDigest: "4".repeat(64),
				isolation: { available: true, mechanism: "bubblewrap", detail: "ok" },
			},
		],
		coverage: { files: 2, trackedFiles: 1, untrackedFiles: 1, deletedFiles: 0, symlinks: 0, commands: 1, checks: 1 },
		unresolvedP3: [
			{ id: "P3-1", severity: "P3", disposition: "open", summary: "minor style", evidence: "src/x.ts:1", revision: "rev-1", source: "closure" },
		],
		deferredFindings: [],
		limitations: ["Strict profile is opt-in only."],
		progress: {
			status: "active",
			candidateIdentity: c.id,
			elapsedMs: 100,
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
			readiness: "ready",
			release: { approved: false, status: "not-approved" },
			promotion: { granted: false, status: "not-promoted", defaultMode: "warn", adaptiveGuidance: false },
			note: "Readiness is not release approval or default promotion.",
		},
		...overrides,
	};
}

function notReadyReport(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	const veto = { gate: "review", code: "blocking-finding-open", summary: "open blocking finding P2-OPEN", findingId: "P2-OPEN" };
	const base = readyReport({
		ready: false,
		status: "not-ready",
		vetoed: true,
		vetoes: [veto],
		gates: [
			{ id: "correctness", order: 1, name: "correctness", passed: true, status: "passed", summary: "acceptance passed", vetoes: [] },
			{ id: "safety", order: 2, name: "safety", passed: true, status: "passed", summary: "safety passed", vetoes: [] },
			{ id: "review", order: 3, name: "review", passed: false, status: "vetoed", summary: "blocking finding open", vetoes: [veto] },
			{ id: "verification", order: 4, name: "verification", passed: true, status: "passed", summary: "verification passed", vetoes: [] },
		],
		scope: {
			strictProfile: "opt-in-only",
			readiness: "not-ready",
			release: { approved: false, status: "not-approved" },
			promotion: { granted: false, status: "not-promoted", defaultMode: "warn", adaptiveGuidance: false },
			note: "Readiness is not release approval or default promotion.",
		},
		...overrides,
	});
	return base;
}

function assertNoSecrets(value: unknown, label: string): void {
	const text = typeof value === "string" ? value : JSON.stringify(value);
	for (const secret of [SECRET_SK, SECRET_GH, SECRET_URL, SECRET_BEARER, "supersecret", "secretpayload"]) {
		assert.equal(text.includes(secret), false, `${label} must not leak ${secret}`);
	}
}

test("W6 S4: valid current-candidate ready report renders verified veto-first readiness without release/promotion approval", () => {
	const report = readyReport();
	const frozen = JSON.stringify(report);
	const view = presentStrictReadiness(report, { currentCandidate: candidate() });

	assert.equal(view.status, "ready");
	assert.equal(view.verdict, "ready");
	assert.equal(view.currentCandidateMatched, true);
	assert.equal(view.provenance.owner, "orchestrator.strict-readiness");
	assert.equal(view.provenance.source, "StrictReadinessReport");
	assert.equal(view.provenance.freshness, "fresh");
	assert.deepEqual(view.gates.map((gate) => gate.id), ["correctness", "safety", "review", "verification", "efficiency"]);
	assert.equal(view.artifact?.digest, ARTIFACT_DIGEST);
	assert.equal(view.profile?.policyDigest, POLICY_DIGEST);
	assert.equal(view.commands[0]?.id, "focused");
	assert.equal(view.attestations[0]?.status, "passed");
	assert.equal(view.coverage?.commands, "1");
	assert.equal(view.unresolvedP3.length, 1);
	assert.equal(view.unresolvedP3[0]?.blocking, false);
	assert.equal(view.scope?.release.approved, false);
	assert.equal(view.scope?.release.status, "not-approved");
	assert.equal(view.scope?.promotion.granted, false);
	assert.equal(view.scope?.promotion.status, "not-promoted");
	assert.equal(view.scope?.promotion.defaultMode, "warn");
	assert.equal(view.scope?.promotion.adaptiveGuidance, false);
	assert.equal(JSON.stringify(report), frozen, "presentation must not mutate the owner report");

	const rendered = formatStrictReadinessPresentation(report, { currentCandidate: candidate() });
	assert.match(rendered, /Strict readiness: READY/);
	assert.match(rendered, /Gate 1 correctness: PASSED/);
	assert.match(rendered, /Gate 5 efficiency: PASSED/);
	assert.match(rendered, /Release approval: not approved/);
	assert.match(rendered, /Default promotion: not granted/);
	assert.match(rendered, /P3-1/);
	assert.match(rendered, /\[P3\].*non-blocking/);
	assert.match(rendered, /evidence: src\/x\.ts:1/);
	assert.match(rendered, /owner: orchestrator\.strict-readiness/);
	assert.match(rendered, /Next steps \(user-invoked hints only/);
	assert.ok(rendered.length > 0);
});

test("W6 S4: valid not-ready report preserves ordered vetoes and gives native user-invoked remediation hints", () => {
	const report = notReadyReport();
	const view = presentStrictReadiness(report, { currentCandidate: candidate() });

	assert.equal(view.status, "not-ready");
	assert.equal(view.verdict, "not-ready");
	assert.equal(view.gates.some((gate) => gate.id === "efficiency"), false);
	assert.equal(view.vetoes.some((veto) => veto.code === "blocking-finding-open" && veto.findingId === "P2-OPEN"), true);
	assert.equal(view.hints.some((hint) => /runStrictChange/.test(hint)), true);
	assert.equal(view.hints.some((hint) => /reviewer|security-reviewer/.test(hint)), true);
	assert.equal(view.hints.some((hint) => /\/gate override --accept-findings <ids> -- <reason>/.test(hint)), true);
	assert.ok(view.hints.every((hint) => /^(?!.*execSync)(?!.*child_process)/.test(hint)));

	const rendered = formatStrictReadinessPresentation(report, { currentCandidate: candidate() });
	assert.match(rendered, /Strict readiness: NOT READY/);
	assert.match(rendered, /VETO blocking-finding-open/);
	assert.match(rendered, /Gate 3 review: VETOED/);
	assert.doesNotMatch(rendered, /Gate 5 efficiency:/);
	assert.doesNotMatch(rendered, /Strict readiness: READY/);
	const hints = readinessRemediationHints(view);
	assert.equal(hints.some((hint) => /\/gate override --accept-findings <ids> -- <reason>/.test(hint)), true);
	assert.equal(hints.every((hint) => typeof hint === "string" && hint.length <= 200), true);
});

test("W6 S4: absent and unauthorized reports are unavailable and never a readiness verdict", () => {
	const absentCases: unknown[] = [
		null,
		undefined,
		{ state: "absent" },
		{ reports: [] },
		{ authorized: false, report: readyReport() },
		{ authoritative: false, report: readyReport() },
		{ state: "unauthorized" },
	];
	for (const input of absentCases) {
		const view = presentStrictReadiness(input, { currentCandidate: candidate() });
		assert.equal(view.status, "unavailable");
		assert.equal(view.verdict, null);
		assert.equal(view.isVerdict, false);
		const rendered = formatStrictReadinessPresentation(input, { currentCandidate: candidate() });
		assert.match(rendered, /Strict readiness: UNAVAILABLE/);
		assert.doesNotMatch(rendered, /Strict readiness: READY/);
		assert.doesNotMatch(rendered, /Strict readiness: NOT READY/);
		assert.match(rendered, /not a readiness verdict/i);
	}
});

test("W6 S4: malformed, wrong version, wrong kind and missing proof are unsupported or unavailable, never ready", () => {
	const unsupportedCases: unknown[] = [
		"READY",
		{ ...readyReport(), version: 2 },
		{ ...readyReport(), kind: "some-other-report" },
		{ ...readyReport(), ready: "yes" },
		{ ...readyReport(), gates: "not-an-array" },
	];
	for (const input of unsupportedCases) {
		const view = presentStrictReadiness(input, { currentCandidate: candidate() });
		assert.equal(view.status, "unsupported");
		assert.equal(view.verdict, null);
		assert.equal(view.isVerdict, false);
		const rendered = formatStrictReadinessPresentation(input, { currentCandidate: candidate() });
		assert.match(rendered, /Strict readiness: UNSUPPORTED/);
		assert.doesNotMatch(rendered, /Strict readiness: READY/);
	}

	const missingProofCases: Array<Record<string, unknown>> = [
		{ gates: [] },
		{ commands: [] },
		{ attestations: [] },
		{ artifact: null, artifactDigest: null },
		{ profile: null },
		{ scope: null },
	];
	for (const override of missingProofCases) {
		const view = presentStrictReadiness(readyReport(override), { currentCandidate: candidate() });
		assert.equal(view.status, "unavailable", `missing proof ${JSON.stringify(override)} must be unavailable`);
		assert.equal(view.verdict, null);
		assert.equal(view.isVerdict, false);
	}
});

test("W6 S4: stale candidate/revision mismatch never transfers ready, and unknown current identity does not claim current verification", () => {
	for (const mismatch of [
		candidate({ id: "candidate-2" }),
		candidate({ base: "5".repeat(40) }),
		candidate({ head: "6".repeat(40) }),
		candidate({ policyDigest: "7".repeat(64) }),
	]) {
		const view = presentStrictReadiness(readyReport(), { currentCandidate: mismatch });
		assert.equal(view.status, "stale");
		assert.equal(view.verdict, null);
		assert.equal(view.isVerdict, false);
		assert.equal(view.currentCandidateMatched, false);
		assert.equal(view.candidate?.id, "candidate-1", "report candidate stays labelled");
		const rendered = formatStrictReadinessPresentation(readyReport(), { currentCandidate: mismatch });
		assert.match(rendered, /Strict readiness: STALE/);
		assert.doesNotMatch(rendered, /Strict readiness: READY/);
		assert.match(rendered, /not a readiness verdict/i);
	}

	const unknownCurrent = presentStrictReadiness(readyReport());
	assert.equal(unknownCurrent.status, "unavailable");
	assert.equal(unknownCurrent.verdict, null);
	assert.equal(unknownCurrent.currentCandidateMatched, null);
	assert.deepEqual(unknownCurrent.candidate, candidate());
	const renderedUnknown = formatStrictReadinessPresentation(readyReport());
	assert.match(renderedUnknown, /Current candidate: unknown/);
	assert.match(renderedUnknown, /not verified as current/i);

	// An untrusted input cannot supply the current identity; only the owner option can.
	const spoofed = presentStrictReadiness(
		{ report: readyReport(), currentCandidate: candidate() },
		{ currentCandidate: candidate({ head: "9".repeat(40) }) },
	);
	assert.equal(spoofed.status, "stale");
	assert.equal(spoofed.verdict, null);
});

test("W6 S4: contradictory fields, conflicting reports and forged deferred/self-cert attempts are conflict or unavailable", () => {
	for (const conflict of [
		readyReport({ ready: true, status: "not-ready", vetoed: true }),
		readyReport({ ready: false, status: "not-ready", vetoed: false }),
		readyReport({
			scope: {
				...((readyReport().scope as Record<string, unknown>)),
				release: { approved: true, status: "approved" },
			},
		}),
		readyReport({
			profile: { ...((readyReport().profile as Record<string, unknown>)), optInOnly: false },
		}),
		readyReport({
			scope: {
				...((readyReport().scope as Record<string, unknown>)),
				promotion: { granted: true, status: "promoted", defaultMode: "enforce", adaptiveGuidance: true },
			},
		}),
		{ reports: [readyReport(), notReadyReport()] },
		notReadyReport({
			deferredFindings: [
				{
					id: "P2-SELF",
					severity: "P2",
					disposition: "deferred",
					summary: "model accepted",
					evidence: "ev",
					revision: "rev-1",
					supportingEvidence: "model says ok",
					acceptedBy: "model",
					acceptanceProvenance: "explicit-user-acceptance",
				},
			],
		}),
	]) {
		const view = presentStrictReadiness(conflict, { currentCandidate: candidate() });
		assert.equal(view.status, "conflict");
		assert.equal(view.verdict, null);
		assert.equal(view.isVerdict, false);
	}

	const selfCertified = presentStrictReadiness(
		{
			version: 1,
			kind: "wave3-r5-strict-readiness-report",
			ready: true,
			status: "ready",
			vetoed: false,
			vetoes: [],
			candidate: candidate(),
			selfCertified: true,
			text: "READY",
		},
		{ currentCandidate: candidate() },
	);
	assert.equal(selfCertified.status, "unavailable");
	assert.equal(selfCertified.verdict, null);
	assert.equal(selfCertified.isVerdict, false);
});

test("W6-READY-FORGED-SCOPE-CLAIM: forged release/promotion scope never renders as approval or default promotion", () => {
	const forgedScopes = [
		{
			...((readyReport().scope as Record<string, unknown>)),
			release: { approved: true, status: "approved" },
		},
		{
			...((readyReport().scope as Record<string, unknown>)),
			promotion: { granted: true, status: "promoted", defaultMode: "enforce", adaptiveGuidance: true },
		},
	];
	for (const scope of forgedScopes) {
		const report = readyReport({ scope });
		const view = presentStrictReadiness(report, { currentCandidate: candidate() });
		assert.equal(view.status, "conflict");
		const rendered = formatStrictReadinessPresentation(report, { currentCandidate: candidate() });
		assert.match(rendered, /Strict readiness: CONFLICT/);
		assert.match(rendered, /not a readiness verdict/i);
		assert.doesNotMatch(rendered, /Release approval: approved/i);
		assert.doesNotMatch(rendered, /Default promotion: (?:promoted|granted)/i);
		assert.match(rendered, /Release approval: not approved/);
		assert.match(rendered, /Default promotion: not granted/);
	}
});

test("W6-READY-VETO-RENDER-DROP: report-level vetoes and vetoes past the 12-gate display cap stay visible", () => {
	const topVeto = { gate: "review", code: "top-level-veto-code", summary: "report veto not matched by displayed gates", findingId: "P2-TOP" };
	const conflict = notReadyReport({
		vetoes: [topVeto],
		gates: [
			{ id: "correctness", order: 1, name: "correctness", passed: true, status: "passed", summary: "acceptance passed", vetoes: [] },
			{ id: "safety", order: 2, name: "safety", passed: true, status: "passed", summary: "safety passed", vetoes: [] },
			{ id: "review", order: 3, name: "review", passed: true, status: "passed", summary: "review passed", vetoes: [] },
			{ id: "verification", order: 4, name: "verification", passed: true, status: "passed", summary: "verification passed", vetoes: [] },
		],
	});
	assert.equal(presentStrictReadiness(conflict, { currentCandidate: candidate() }).status, "conflict");
	const conflictRendered = formatStrictReadinessPresentation(conflict, { currentCandidate: candidate() });
	assert.match(conflictRendered, /VETO top-level-veto-code/);
	assert.match(conflictRendered, /P2-TOP/);

	const reviewVeto = { gate: "review", code: "blocking-finding-open", summary: "open blocking finding", findingId: "P2-OPEN" };
	const lateVeto = { gate: "gate-13", code: "late-gate-veto", summary: "veto on gate beyond display cap", findingId: "P2-LATE" };
	const gates = [
		{ id: "correctness", order: 1, name: "correctness", passed: true, status: "passed", summary: "acceptance passed", vetoes: [] },
		{ id: "safety", order: 2, name: "safety", passed: true, status: "passed", summary: "safety passed", vetoes: [] },
		{ id: "review", order: 3, name: "review", passed: false, status: "vetoed", summary: "blocking finding open", vetoes: [reviewVeto] },
		{ id: "verification", order: 4, name: "verification", passed: true, status: "passed", summary: "verification passed", vetoes: [] },
		...Array.from({ length: 8 }, (_, index) => ({
			id: `extra-${index + 5}`,
			order: index + 5,
			name: `extra-${index + 5}`,
			passed: true,
			status: "passed",
			summary: "extra gate passed",
			vetoes: [],
		})),
		{ id: "gate-13", order: 13, name: "gate-13", passed: false, status: "vetoed", summary: "late gate vetoed", vetoes: [lateVeto] },
	];
	const late = notReadyReport({ vetoes: [reviewVeto, lateVeto], gates });
	assert.equal(presentStrictReadiness(late, { currentCandidate: candidate() }).status, "not-ready");
	const lateRendered = formatStrictReadinessPresentation(late, { currentCandidate: candidate() });
	assert.match(lateRendered, /Strict readiness: NOT READY/);
	assert.match(lateRendered, /VETO blocking-finding-open/);
	assert.match(lateRendered, /VETO late-gate-veto/);
	assert.match(lateRendered, /P2-LATE/);
	assert.match(lateRendered, /Gate.*truncated/i);
});

test("W6-READY-BLOCKING-SLICE: blocking findings past the 20-item cap stay counted and shown", () => {
	const findings = [
		...Array.from({ length: 20 }, (_, index) => ({
			id: `P3-${index + 1}`,
			severity: "P3",
			disposition: "open",
			summary: "minor style",
			evidence: "src/x.ts:1",
			revision: "rev-1",
		})),
		{
			id: "P0-ERASED",
			severity: "P0",
			disposition: "open",
			summary: "critical blocker past cap",
			evidence: "src/critical.ts:1",
			revision: "rev-1",
		},
	];
	const view = presentReviewFindings(findings);
	assert.equal(view.blockingCount, 1, "blocking count must include findings past the display cap");
	assert.equal(view.truncated, true);
	assert.ok(view.findings.some((finding) => finding.id === "P0-ERASED"), "blocking P0 must never be sliced out");
	assert.ok(view.findings.length <= 20, "display remains bounded by maxItems");
	const rendered = formatReviewFindingsPresentation(findings);
	assert.match(rendered, /blocking: 1/);
	assert.match(rendered, /P0-ERASED/);
	assert.match(rendered, /BLOCKING/);

	const report = readyReport({ unresolvedP3: findings });
	const readiness = presentStrictReadiness(report, { currentCandidate: candidate() });
	assert.ok(readiness.unresolvedP3.some((finding) => finding.id === "P0-ERASED" && finding.blocking));
	assert.equal(readiness.findingsTruncated, true);
	const readinessRendered = formatStrictReadinessPresentation(report, { currentCandidate: candidate() });
	assert.match(readinessRendered, /P0-ERASED/);
	assert.match(readinessRendered, /BLOCKING/);
	assert.match(readinessRendered, /truncated/i);
});

test("W6-READY-BLOCKING-CAP: blocking findings stay bounded by maxItems while the full blocking count and omissions are disclosed", () => {
	const findings = Array.from({ length: 25 }, (_, index) => ({
		id: `P0-${index + 1}`,
		severity: "P0",
		disposition: "open",
		summary: "blocking issue",
		evidence: "src/critical.ts:1",
		revision: "rev-1",
	}));
	const view = presentReviewFindings(findings);
	assert.equal(view.findings.length, 20, "display must stay bounded by maxItems even when every finding blocks");
	assert.equal(view.blockingCount, 25, "blocking count must remain the full count");
	assert.equal(view.totalCount, 25, "total count must remain the full count");
	assert.equal(view.omittedCount, 5, "omitted count must disclose capped blockers");
	assert.equal(view.truncated, true);
	const rendered = formatReviewFindingsPresentation(findings);
	assert.match(rendered, /blocking: 25/);
	assert.match(rendered, /truncated/i);
	assert.match(rendered, /omitted/i);
	assert.doesNotMatch(rendered, /never omitted/i);

	const zero = presentReviewFindings(findings, { maxItems: 0 });
	assert.equal(zero.findings.length, 0, "maxItems=0 must still bound the display");
	assert.equal(zero.blockingCount, 25);
	assert.equal(zero.truncated, true);
	const zeroRendered = formatReviewFindingsPresentation(findings, { maxItems: 0 });
	assert.doesNotMatch(zeroRendered, /P0-1/);
	assert.match(zeroRendered, /blocking: 25/);
	assert.match(zeroRendered, /truncated|omitted/i);

	const report = readyReport({ unresolvedP3: findings });
	const readiness = presentStrictReadiness(report, { currentCandidate: candidate() });
	assert.equal(readiness.unresolvedP3.length, 20, "strict readiness findings display must stay bounded");
	assert.equal(readiness.findingsTruncated, true);
	const readinessRendered = formatStrictReadinessPresentation(report, { currentCandidate: candidate() });
	assert.match(readinessRendered, /truncated/i);
	assert.doesNotMatch(readinessRendered, /blocking findings are never omitted/i);
});

test("W6-READY-SURFACE-BYPASS: shared readiness formatter is exposed through the events boundary", async () => {
	const events = await import("../../orchestrator/events.ts");
	assert.equal(typeof events.formatStrictReadinessPresentation, "function");
	assert.match(
		events.formatStrictReadinessPresentation(notReadyReport(), { currentCandidate: candidate() }),
		/VETO blocking-finding-open/,
	);
});

test("W6 S4: findings show role/status, stable id, original severity/evidence/revision, dispositions and user-only deferral", () => {
	const findings = [
		{
			id: "F-OPEN-P2",
			severity: "P2",
			summary: "blocking issue",
			evidence: "focused test failed",
			revision: "rev-1",
			disposition: "open",
			closureProvenance: { source: "strict-controller", runId: "run-1", candidateId: "candidate-1", role: "reviewer", reviewer: "reviewer-a", independent: true },
		},
		{
			id: "F-P3",
			severity: "P3",
			summary: "minor issue",
			evidence: "style only",
			revision: "rev-1",
			disposition: "open",
		},
		{
			id: "F-FIXED",
			severity: "P2",
			summary: "fixed issue",
			evidence: "original evidence",
			revision: "rev-1",
			disposition: "fixed",
			supportingEvidence: "test passes on exact candidate",
			closureProvenance: { source: "strict-controller", runId: "run-2", candidateId: "candidate-1", role: "security-reviewer", reviewer: "reviewer-b", independent: true },
			candidateId: "candidate-1",
		},
		{
			id: "F-FIXED-UNSUPPORTED",
			severity: "P1",
			summary: "claimed fixed without evidence",
			evidence: "original evidence",
			revision: "rev-1",
			disposition: "fixed",
		},
		{
			id: "F-USER-DEFERRED",
			severity: "P2",
			summary: "explicitly deferred",
			evidence: "original evidence",
			revision: "rev-1",
			disposition: "deferred",
			supportingEvidence: "user accepts risk for this release window",
			acceptedBy: "user",
			acceptanceProvenance: "explicit-user-acceptance",
		},
		{
			id: "F-SELF-DEFERRED",
			severity: "P1",
			summary: "model tries to accept",
			evidence: "original evidence",
			revision: "rev-1",
			disposition: "deferred",
			supportingEvidence: "model says acceptable",
			acceptedBy: "model",
		},
	];
	const view = presentReviewFindings(findings, { role: "reviewer" });
	assert.equal(view.findings.length, 6);
	assert.equal(view.blockingCount, 3, "open P2, unsupported fixed P1 and self-deferred P1 block");
	const byId = new Map(view.findings.map((finding) => [finding.id, finding]));
	assert.equal(byId.get("F-OPEN-P2")?.blocking, true);
	assert.equal(byId.get("F-OPEN-P2")?.role, "reviewer");
	assert.equal(byId.get("F-OPEN-P2")?.status, "open");
	assert.equal(byId.get("F-OPEN-P2")?.severity, "P2");
	assert.equal(byId.get("F-OPEN-P2")?.evidence, "focused test failed");
	assert.equal(byId.get("F-OPEN-P2")?.revision, "rev-1");
	assert.equal(byId.get("F-P3")?.blocking, false);
	assert.equal(byId.get("F-FIXED")?.blocking, false);
	assert.equal(byId.get("F-FIXED")?.role, "security-reviewer");
	assert.equal(byId.get("F-FIXED")?.supported, true);
	assert.equal(byId.get("F-FIXED-UNSUPPORTED")?.blocking, true);
	assert.equal(byId.get("F-FIXED-UNSUPPORTED")?.supported, false);
	assert.equal(byId.get("F-USER-DEFERRED")?.blocking, false);
	assert.equal(byId.get("F-USER-DEFERRED")?.acceptedBy, "user");
	assert.equal(byId.get("F-USER-DEFERRED")?.acceptanceProvenance, "explicit-user-acceptance");
	assert.equal(byId.get("F-SELF-DEFERRED")?.blocking, true, "model acceptance never clears a blocking finding");
	assert.equal(byId.get("F-SELF-DEFERRED")?.acceptedBy, "model");

	const rendered = formatReviewFindingsPresentation(findings);
	assert.match(rendered, /F-OPEN-P2 \[P2\] role reviewer · status open · BLOCKING/);
	assert.match(rendered, /F-P3 \[P3\]/);
	assert.match(rendered, /F-USER-DEFERRED/);
	assert.match(rendered, /acceptedBy: user/);
	assert.match(rendered, /explicit-user-acceptance/);
	assert.match(rendered, /F-SELF-DEFERRED/);
	assert.match(rendered, /BLOCKING/);
});

test("W6-READY-CANDIDATE-REWRITE: strict readiness findings never heal an unbound closure by rewriting candidateId", () => {
	const closure = {
		source: "strict-controller",
		runId: "run-closure",
		candidateId: "candidate-1",
		role: "security-reviewer",
		reviewer: "reviewer-b",
		independent: true,
	};
	const baseFinding = {
		severity: "P2",
		summary: "claim fixed",
		evidence: "original evidence",
		revision: "rev-1",
		disposition: "fixed",
		supportingEvidence: "focused tests pass on exact candidate",
	};
	const report = readyReport({
		unresolvedP3: [
			{ ...baseFinding, id: "F-MISSING-OWN-CANDIDATE", closureProvenance: closure },
			{ ...baseFinding, id: "F-DIFFERENT-OWN-CANDIDATE", candidateId: "candidate-old", closureProvenance: closure },
			{ ...baseFinding, id: "F-NO-ANNOTATION" },
		],
	});
	const frozen = JSON.stringify(report);
	const view = presentStrictReadiness(report, { currentCandidate: candidate() });
	for (const id of ["F-MISSING-OWN-CANDIDATE", "F-DIFFERENT-OWN-CANDIDATE", "F-NO-ANNOTATION"]) {
		const finding = view.unresolvedP3.find((entry) => entry.id === id);
		assert.ok(finding, `${id} must still be shown`);
		assert.equal(finding.supported, false, `${id} has no own bound closure and must never be supported`);
		assert.equal(finding.blocking, true, `${id} must stay blocking`);
		assert.equal(finding.status, "open", `${id} must be treated as open`);
		assert.match(finding.anomaly ?? "", /not bound/i);
	}
	const rendered = formatStrictReadinessPresentation(report, { currentCandidate: candidate() });
	for (const id of ["F-MISSING-OWN-CANDIDATE", "F-DIFFERENT-OWN-CANDIDATE", "F-NO-ANNOTATION"]) {
		assert.match(rendered, new RegExp(`${id} \\[P2\\][^\\n]*BLOCKING`));
	}
	assert.equal(JSON.stringify(report), frozen, "presentation must not rewrite or mutate report findings");

	// Positive: a naturally bound closure (own candidateId and matching provenance) stays supported.
	const boundReport = readyReport({
		unresolvedP3: [{ ...baseFinding, id: "F-BOUND", candidateId: "candidate-1", closureProvenance: closure }],
	});
	const boundView = presentStrictReadiness(boundReport, { currentCandidate: candidate() });
	assert.equal(boundView.unresolvedP3[0]?.supported, true);
	assert.equal(boundView.unresolvedP3[0]?.blocking, false);
	assert.equal(boundView.unresolvedP3[0]?.status, "fixed");
});

test("W6 S4: seeded secrets in evidence, vetoes, commands, limitations and findings are redacted and bounded", () => {
	const secretCandidate = candidate({ id: `cand-${SECRET_SK}`, base: SECRET_GH, head: SECRET_BEARER, policyDigest: SECRET_URL });
	const report = readyReport({
		candidate: secretCandidate,
		profile: { ...((readyReport().profile as Record<string, unknown>)), policyDigest: secretCandidate.policyDigest },
		artifact: { ...((readyReport().artifact as Record<string, unknown>)), candidateId: secretCandidate.id },
		limitations: [`raw log ${SECRET_SK}`, SECRET_URL, "still safe"],
		commands: [
			{
				id: "focused",
				executable: "node",
				args: ["--token", SECRET_SK],
				cwd: ".",
				expectedTests: 2,
				successPattern: null,
				status: "passed",
				exitCode: 0,
				outputDigest: OUTPUT_DIGEST,
				summary: `Bearer ${SECRET_BEARER} ${"x".repeat(600)}`,
			},
		],
		unresolvedP3: [
			{
				id: `P3-${SECRET_GH}`,
				severity: "P3",
				disposition: "open",
				summary: `secret summary ${SECRET_URL}`,
				evidence: `evidence ${SECRET_BEARER} ${"y".repeat(500)}`,
				revision: `rev-${SECRET_SK}`,
				source: "closure",
			},
		],
	});
	const withSecrets = { ...report, candidate: report.candidate };
	// Candidate mismatch is expected because the secret candidate is the current one supplied below too.
	const current = candidate({ id: `cand-${SECRET_SK}`, base: SECRET_GH, head: SECRET_BEARER, policyDigest: SECRET_URL });
	const view = presentStrictReadiness(withSecrets, { currentCandidate: current });
	assert.equal(view.status, "ready");
	assertNoSecrets(view, "readiness presentation");
	const rendered = formatStrictReadinessPresentation(withSecrets, { currentCandidate: current });
	assertNoSecrets(rendered, "readiness rendering");
	for (const line of rendered.split("\n")) {
		assert.ok(line.length <= 240, `rendered line exceeds 240 chars: ${line.length}`);
	}
	const renderedFindings = formatReviewFindingsPresentation([
		{
			id: `F-${SECRET_GH}`,
			severity: "P1",
			summary: `summary ${SECRET_SK}`,
			evidence: `evidence ${SECRET_URL}`,
			revision: `rev ${SECRET_BEARER}`,
			disposition: "open",
			supportingEvidence: "x".repeat(1000),
		},
	]);
	assertNoSecrets(renderedFindings, "review findings rendering");
	for (const line of renderedFindings.split("\n")) {
		assert.ok(line.length <= 240, `rendered finding line exceeds 240 chars: ${line.length}`);
	}
});

test("W6 S4: existing strict owner formatter output is preserved while redacting seeded secrets", () => {
	const report = readyReport({ limitations: [`secret ${SECRET_SK}`, "safe limitation"] });
	const rendered = formatStrictReadinessReport(report as never);
	assert.match(rendered, /^Strict readiness: READY \(0 vetoes\)\./);
	assert.match(rendered, /^Candidate: candidate-1 \(base a{40}, head b{40}\)/m);
	assert.match(rendered, /^Profile: strict policy strict-policy\/v1 \(digest c{64}\)/m);
	assert.match(rendered, /^Artifact digest: d{64}$/m);
	assert.match(rendered, /^Gate 1 correctness: PASSED/m);
	assert.match(rendered, /^Gate 5 efficiency: PASSED/m);
	assert.match(rendered, /^Efficiency: eligible for offline BENCH-03 reporting/m);
	assert.match(rendered, /^Release approval: not approved$/m);
	assert.match(rendered, /^Default promotion: not granted \(mode: warn, adaptiveGuidance: false\)$/m);
	assertNoSecrets(rendered, "strict owner formatter");
});

test("W6 S4: fixtures are read-only in isolated temp dirs, never mutate inputs, and carry no store/execution/network code", async () => {
	const dir = await mkdtemp(path.join(tmpdir(), "wave6-s4-readiness-"));
	try {
		const fixturePath = path.join(dir, "ready-report.json");
		const report = readyReport();
		const frozen = JSON.stringify(report);
		await writeFile(fixturePath, JSON.stringify(report, null, 2), "utf8");
		const before = await readFile(fixturePath, "utf8");
		const loaded = JSON.parse(await readFile(fixturePath, "utf8"));
		const view = presentStrictReadiness(loaded, { currentCandidate: candidate() });
		assert.equal(view.status, "ready");
		assert.equal(JSON.stringify(loaded), frozen);
		assert.equal(await readFile(fixturePath, "utf8"), before, "presentation must not modify the fixture file");
	} finally {
		await rm(dir, { recursive: true, force: true });
	}

	const moduleSource = await readFile(
		path.join(import.meta.dirname, "../../orchestrator/readiness-presentation.ts"),
		"utf8",
	);
	for (const forbidden of [
		"node:child_process",
		"child_process",
		"node:fs",
		"writeFile",
		"execSync",
		"spawnSync",
		"fetch(",
		"node:http",
		"orchestrator.json",
		"onboarding.json",
	]) {
		assert.equal(moduleSource.includes(forbidden), false, `readiness presentation must not use ${forbidden}`);
	}
});
