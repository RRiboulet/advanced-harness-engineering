// Wave 6 S1 (wave6-01): read-only provenance and truthful contract projections.
//
// These fixtures are synthetic and offline. They pin that W6 helpers never
// invent missing data, never turn cached/simulated/unknown into fresh/pass/zero,
// never treat W5 guidance as workflow state or proof, redact before display,
// and never introduce a store, schema, route, default, or auto-execution.

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import * as path from "node:path";
import { test } from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";

import {
	COMPLETENESS_STATES,
	ENFORCEMENT_MODES,
	GUIDANCE_CLASSIFICATIONS,
	PROVENANCE_FRESHNESS,
	READINESS_NON_VERDICTS,
	READINESS_VERDICTS,
	STRICT_READINESS_KIND,
	STRICT_READINESS_OWNER,
	STRICT_READINESS_SOURCE,
	STRICT_READINESS_VERSION,
	VERIFICATION_FRESHNESS,
	formatProvenance,
	boundDisplayText,
	projectBoundedLines,
	projectEnforcementMode,
	projectGuidance,
	projectHints,
	projectMetric,
	projectProvenance,
	projectReadiness,
	projectRolloutState,
	projectVerification,
	wrapDisplayLines,
} from "../../presentation/provenance.ts";

const NOW_REVISION = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const SECRET_SK = "sk-live-secret-1234567890abcdef";
const SECRET_GH = "ghp_1234567890abcdefghijklmnopqrstuvwxyz";
const SECRET_URL = "https://alice:supersecret@example.com/repo.git";
const SECRET_BEARER = "Bearer eyJhbGciOiJIUzI1NiJ9.secretpayload.signature";

const BASE = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const POLICY_DIGEST = "c".repeat(64);
const ARTIFACT_DIGEST = "d".repeat(64);
const OUTPUT_DIGEST = "e".repeat(64);
const RESULT_DIGEST = "f".repeat(64);
const EFFICIENCY_GATE = {
	id: "efficiency",
	order: 5,
	name: "efficiency",
	passed: true,
	status: "passed",
	advisory: true,
	summary: "eligible for BENCH-03",
	vetoes: [],
};
const CANDIDATE = {
	id: "candidate-1",
	base: BASE,
	head: NOW_REVISION,
	policyDigest: POLICY_DIGEST,
};

function readyGates(): Record<string, unknown>[] {
	return [
		{ id: "correctness", order: 1, name: "correctness", passed: true, status: "passed", summary: "acceptance passed", vetoes: [] },
		{ id: "safety", order: 2, name: "safety", passed: true, status: "passed", summary: "safety passed", vetoes: [] },
		{ id: "review", order: 3, name: "review", passed: true, status: "passed", summary: "review passed", vetoes: [] },
		{ id: "verification", order: 4, name: "verification", passed: true, status: "passed", summary: "verification passed", vetoes: [] },
		{ ...EFFICIENCY_GATE },
	];
}

function readyCommands(): Record<string, unknown>[] {
	return [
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
	];
}

function readyAttestations(): Record<string, unknown>[] {
	return [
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
			configDigest: "1".repeat(64),
			commandDigest: "2".repeat(64),
			envDigest: "3".repeat(64),
			isolation: { available: true, mechanism: "bubblewrap", detail: "ok" },
		},
	];
}

function makeReport(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		version: STRICT_READINESS_VERSION,
		kind: STRICT_READINESS_KIND,
		ready: true,
		status: "ready",
		vetoed: false,
		vetoes: [],
		gates: readyGates(),
		candidate: { ...CANDIDATE },
		profile: { name: "strict", policyVersion: "v1", policyDigest: POLICY_DIGEST, optInOnly: true },
		artifactDigest: ARTIFACT_DIGEST,
		artifact: {
			status: "ok",
			candidateId: CANDIDATE.id,
			digest: ARTIFACT_DIGEST,
			schema: "wave3-r5-strict-evidence-artifact",
			environmentDigest: "1".repeat(64),
			versions: null,
			loadObservations: [],
		},
		commands: readyCommands(),
		attestations: readyAttestations(),
		coverage: { files: 1, trackedFiles: 1, untrackedFiles: 0, deletedFiles: 0, symlinks: 0, commands: 1, checks: 1 },
		unresolvedP3: [],
		deferredFindings: [],
		limitations: [],
		progress: {
			status: "active",
			candidateIdentity: CANDIDATE.id,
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
			note: "readiness is not release approval or default promotion",
		},
		...overrides,
	};
}

function makeNotReadyReport(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	const veto = { gate: "review", code: "blocking-finding-open", summary: "blocking finding open", findingId: "P2-OPEN" };
	const gates = [
		{ id: "correctness", order: 1, name: "correctness", passed: true, status: "passed", summary: "acceptance passed", vetoes: [] },
		{ id: "safety", order: 2, name: "safety", passed: true, status: "passed", summary: "safety passed", vetoes: [] },
		{ id: "review", order: 3, name: "review", passed: false, status: "vetoed", summary: "blocking finding open", vetoes: [veto] },
		{ id: "verification", order: 4, name: "verification", passed: true, status: "passed", summary: "verification passed", vetoes: [] },
	];
	const base = makeReport({
		ready: false,
		status: "not-ready",
		vetoed: true,
		vetoes: [veto],
		gates,
		scope: {
			strictProfile: "opt-in-only",
			readiness: "not-ready",
			release: { approved: false, status: "not-approved" },
			promotion: { granted: false, status: "not-promoted", defaultMode: "warn", adaptiveGuidance: false },
			note: "readiness is not release approval or default promotion",
		},
		...overrides,
	});
	return base;
}

test("S1 vocabulary constants stay distinct and never collapse non-verdicts into readiness", () => {
	assert.deepEqual([...PROVENANCE_FRESHNESS], ["fresh", "cached", "stale", "unknown", "unavailable"]);
	assert.deepEqual([...VERIFICATION_FRESHNESS], ["fresh", "executed", "cached", "unknown", "unavailable"]);
	assert.deepEqual(
		[...COMPLETENESS_STATES],
		["complete", "partial", "unknown", "truncated", "not_run", "cancelled", "unavailable"],
	);
	assert.deepEqual([...READINESS_VERDICTS], ["ready", "not-ready"]);
	assert.deepEqual([...READINESS_NON_VERDICTS], ["unavailable", "stale", "unsupported", "conflict"]);
	assert.deepEqual([...ENFORCEMENT_MODES], ["warn", "enforce"]);
	assert.deepEqual([...GUIDANCE_CLASSIFICATIONS], ["guidance", "workflow-state"]);
	for (const nonVerdict of READINESS_NON_VERDICTS) {
		assert.equal((READINESS_VERDICTS as readonly string[]).includes(nonVerdict), false);
	}
});

test("provenance fixtures show owner/source/scope/revision/freshness truthfully and redact secrets", () => {
	const valid = {
		owner: "orchestrator.strict-readiness",
		source: "StrictReadinessReport",
		scope: "readiness",
		revision: NOW_REVISION,
		freshness: "fresh",
	};
	const frozen = Object.freeze({ ...valid });
	const projected = projectProvenance(frozen);
	assert.deepEqual(projected, valid);
	assert.deepEqual(frozen, valid, "projection must not mutate owner input");

	const line = formatProvenance(valid);
	assert.match(line, /owner: orchestrator\.strict-readiness/);
	assert.match(line, /source: StrictReadinessReport/);
	assert.match(line, /scope: readiness/);
	assert.match(line, new RegExp(`revision: ${NOW_REVISION}`));
	assert.match(line, /freshness: fresh/);

	const absent = projectProvenance(null);
	assert.equal(absent.owner, "unknown");
	assert.equal(absent.source, "unknown");
	assert.equal(absent.scope, "unknown");
	assert.equal(absent.revision, "unknown");
	assert.equal(absent.freshness, "unknown", "missing provenance is unknown, not fresh");

	const stale = projectProvenance({ ...valid, freshness: "stale" });
	assert.equal(stale.freshness, "stale");

	const seeded = {
		owner: `owner ${SECRET_SK}`,
		source: `source ${SECRET_GH}`,
		scope: `scope ${SECRET_URL}`,
		revision: `rev ${SECRET_BEARER}`,
		freshness: "fresh",
	};
	const seededLine = formatProvenance(seeded);
	const seededJson = JSON.stringify(projectProvenance(seeded));
	for (const secret of [SECRET_SK, SECRET_GH, SECRET_URL, SECRET_BEARER, "supersecret", "secretpayload"]) {
		assert.equal(seededLine.includes(secret), false, `display must not leak ${secret}`);
		assert.equal(seededJson.includes(secret), false, `state must not leak ${secret}`);
	}
	assert.equal(seededLine.includes("[redacted]"), true);
	assert.equal(seededLine.length <= 240, true);
});

test("readiness fixtures reserve ready/not-ready only for a current matching supported authoritative report", () => {
	const ready = projectReadiness(makeReport(), { currentCandidate: CANDIDATE });
	assert.equal(ready.status, "ready");
	assert.equal(ready.verdict, "ready");
	assert.equal(ready.owner, STRICT_READINESS_OWNER);
	assert.equal(ready.source, STRICT_READINESS_SOURCE);
	assert.equal(ready.currentCandidateMatched, true);
	assert.deepEqual(ready.candidate, CANDIDATE);
	assert.equal(ready.provenance.freshness, "fresh");
	assert.equal(ready.provenance.revision, NOW_REVISION);
	assert.equal(ready.provenance.owner, STRICT_READINESS_OWNER);

	const notReady = projectReadiness(makeNotReadyReport(), { currentCandidate: CANDIDATE });
	assert.equal(notReady.status, "not-ready");
	assert.equal(notReady.verdict, "not-ready");

	const absentCases = [null, undefined, { state: "absent" }, { reports: [] }];
	for (const absent of absentCases) {
		const result = projectReadiness(absent, { currentCandidate: CANDIDATE });
		assert.equal(result.status, "unavailable");
		assert.equal(result.verdict, null, "absent input is not a readiness verdict");
		assert.equal(result.provenance.freshness, "unavailable");
	}

	for (const unauthorized of [
		{ state: "unauthorized" },
		{ authorized: false },
		{ authorized: false, report: makeReport() },
		{ authoritative: false, report: makeReport() },
	]) {
		const result = projectReadiness(unauthorized, { currentCandidate: CANDIDATE });
		assert.equal(result.status, "unavailable");
		assert.equal(result.verdict, null, "unauthorized input is not a readiness verdict");
	}

	const stale = projectReadiness(makeReport(), {
		currentCandidate: { ...CANDIDATE, head: "d".repeat(40) },
	});
	assert.equal(stale.status, "stale");
	assert.equal(stale.verdict, null, "candidate mismatch must never transfer ready");
	assert.equal(stale.currentCandidateMatched, false);
	assert.equal(stale.provenance.freshness, "stale");

	for (const mismatch of [
		{ ...CANDIDATE, id: "candidate-2" },
		{ ...CANDIDATE, base: "e".repeat(40) },
		{ ...CANDIDATE, head: "f".repeat(40) },
		{ ...CANDIDATE, policyDigest: "9".repeat(64) },
	]) {
		const result = projectReadiness(makeReport(), { currentCandidate: mismatch });
		assert.equal(result.status, "stale", `mismatch ${JSON.stringify(mismatch)} must be stale`);
		assert.equal(result.verdict, null);
	}

	for (const unsupported of [
		"not a report",
		{ ...makeReport(), version: 2 },
		{ ...makeReport(), kind: "some-other-report" },
		{ version: STRICT_READINESS_VERSION, kind: STRICT_READINESS_KIND, ready: "yes", status: "ready", vetoed: false, candidate: CANDIDATE },
	]) {
		const result = projectReadiness(unsupported, { currentCandidate: CANDIDATE });
		assert.equal(result.status, "unsupported");
		assert.equal(result.verdict, null, "malformed or wrong version/kind is not a verdict");
	}

	for (const conflict of [
		makeReport({ ready: true, status: "not-ready", vetoed: true }),
		makeReport({ ready: false, status: "not-ready", vetoed: false }),
		makeReport({ ready: true, status: "ready", vetoed: false, vetoes: [{ gate: "safety", code: "x", summary: "contradiction" }] }),
		{ state: "conflict" },
		{ reports: [makeReport(), makeNotReadyReport()] },
	]) {
		const result = projectReadiness(conflict, { currentCandidate: CANDIDATE });
		assert.equal(result.status, "conflict");
		assert.equal(result.verdict, null, "contradictory or conflicting reports are not verdicts");
	}

	const unknownCurrent = projectReadiness(makeReport());
	assert.equal(unknownCurrent.status, "unavailable");
	assert.equal(unknownCurrent.verdict, null, "unknown current candidate must not claim current-candidate verification");
	assert.equal(unknownCurrent.currentCandidateMatched, null);
	assert.deepEqual(unknownCurrent.candidate, CANDIDATE, "report candidate stays labeled");

	const incompleteCandidate = projectReadiness(
		makeReport({ candidate: { ...CANDIDATE, policyDigest: "" } }),
		{ currentCandidate: CANDIDATE },
	);
	assert.equal(incompleteCandidate.status, "unavailable");
	assert.equal(incompleteCandidate.verdict, null);

	const authorizedEnvelope = projectReadiness({ authorized: true, report: makeReport() }, { currentCandidate: CANDIDATE });
	assert.equal(authorizedEnvelope.status, "ready");
	assert.equal(authorizedEnvelope.verdict, "ready");

	const readOnlyReport = makeReport({
		limitations: [`raw log ${SECRET_SK}`, SECRET_URL],
		commands: [{ id: "x", stdout: SECRET_GH }],
	});
	const beforeReadOnly = JSON.stringify(readOnlyReport);
	const readOnlyProjection = projectReadiness(readOnlyReport, { currentCandidate: CANDIDATE });
	assert.equal(JSON.stringify(readOnlyReport), beforeReadOnly, "projection must not mutate owner report");
	const readOnlyJson = JSON.stringify(readOnlyProjection);
	for (const secret of [SECRET_SK, SECRET_GH, SECRET_URL, "supersecret"]) {
		assert.equal(readOnlyJson.includes(secret), false, `projection must not render raw owner content ${secret}`);
	}
});

test("readiness fixtures classify missing or malformed proof as unavailable/unsupported, never ready", () => {
	const missingProofCases: Array<[string, Record<string, unknown>]> = [
		["gates", { gates: [] }],
		["commands", { commands: [] }],
		["attestations", { attestations: [] }],
		["artifact", { artifact: null, artifactDigest: null }],
		["profile", { profile: null }],
		["scope", { scope: null }],
		["coverage", { coverage: null }],
		["progress", { progress: null }],
		["vetoes", { vetoes: null }],
		["unresolvedP3", { unresolvedP3: null }],
		["deferredFindings", { deferredFindings: null }],
		["limitations", { limitations: null }],
		["candidate", { candidate: { ...CANDIDATE, policyDigest: "" } }],
	];
	for (const [label, override] of missingProofCases) {
		const result = projectReadiness(makeReport(override), { currentCandidate: CANDIDATE });
		assert.equal(result.status, "unavailable", `missing ${label} proof must be unavailable`);
		assert.equal(result.verdict, null, `missing ${label} proof must not be a verdict`);
	}

	for (const [label, override] of [
		["gates", { gates: "not-an-array" }],
		["commands", { commands: {} }],
		["scope", { scope: [] }],
		["profile", { profile: "strict" }],
	] as Array<[string, Record<string, unknown>]>) {
		const result = projectReadiness(makeReport(override), { currentCandidate: CANDIDATE });
		assert.equal(result.status, "unsupported", `malformed ${label} proof must be unsupported`);
		assert.equal(result.verdict, null, `malformed ${label} proof must not be a verdict`);
	}
});

test("readiness conflict detection includes proof fields, not only verdict/candidate fields", () => {
	const base = makeReport();
	const baseScope = base.scope as Record<string, unknown>;
	const baseCoverage = base.coverage as Record<string, unknown>;
	const baseProgress = base.progress as Record<string, unknown>;
	const baseArtifact = base.artifact as Record<string, unknown>;
	const proofVariants: Array<[string, Record<string, unknown>]> = [
		["gates", makeReport({ gates: readyGates().map((gate) => (gate.id === "correctness" ? { ...gate, summary: "different acceptance" } : gate)) })],
		["commands", makeReport({ commands: [{ ...readyCommands()[0], summary: "different command summary" }] })],
		["attestations", makeReport({ attestations: [{ ...readyAttestations()[0], resultDigest: "9".repeat(64) }] })],
		["artifact", makeReport({ artifactDigest: "9".repeat(64), artifact: { ...baseArtifact, digest: "9".repeat(64) } })],
		["profile", makeReport({ profile: { name: "strict", policyVersion: "v2", policyDigest: POLICY_DIGEST, optInOnly: true } })],
		["scope", makeReport({ scope: { ...baseScope, note: "different readiness note" } })],
		["coverage", makeReport({ coverage: { ...baseCoverage, files: 2 } })],
		["progress", makeReport({ progress: { ...baseProgress, elapsedMs: 200 } })],
		[
			"unresolvedP3",
			makeReport({
				unresolvedP3: [
					{ id: "P3-1", severity: "P3", disposition: "open", summary: "minor", evidence: "src/x.ts:1", revision: "rev-1", source: "closure" },
				],
			}),
		],
		[
			"deferredFindings",
			makeReport({
				deferredFindings: [
					{
						id: "P2-1",
						severity: "P2",
						disposition: "deferred",
						summary: "accepted risk",
						evidence: "src/x.ts:2",
						revision: "rev-1",
						supportingEvidence: "user accepted risk",
						acceptedBy: "user",
						acceptanceProvenance: "explicit-user-acceptance",
					},
				],
			}),
		],
		["limitations", makeReport({ limitations: ["different limitation"] })],
	];
	for (const [label, variant] of proofVariants) {
		const conflicting = projectReadiness({ reports: [base, variant] }, { currentCandidate: CANDIDATE });
		assert.equal(conflicting.status, "conflict", `reports differing only in ${label} proof must conflict`);
		assert.equal(conflicting.verdict, null, `proof conflict in ${label} must not be a verdict`);
	}
	const identical = projectReadiness({ reports: [makeReport(), makeReport()] }, { currentCandidate: CANDIDATE });
	assert.equal(identical.status, "ready");
	assert.equal(identical.verdict, "ready");
});

test("readiness projection redacts seeded secrets from candidate labels and reasons", () => {
	const secretCandidate = {
		...CANDIDATE,
		id: `cand-${SECRET_SK}`,
		base: SECRET_GH,
		head: SECRET_BEARER,
		policyDigest: SECRET_URL,
	};
	const result = projectReadiness(makeReport({ candidate: secretCandidate }), { currentCandidate: secretCandidate });
	const serialized = JSON.stringify(result);
	for (const secret of [SECRET_SK, SECRET_GH, SECRET_BEARER, SECRET_URL, "supersecret", "secretpayload"]) {
		assert.equal(serialized.includes(secret), false, `readiness projection must not leak ${secret}`);
	}
});

test("verification fixtures separate fresh, cached, simulated-proposal, unknown, partial, truncated, cancelled, not_run and unavailable", () => {
	const fresh = projectVerification({
		owner: "quality-gate",
		source: "quality-gate-receipts.json",
		scope: "final_gate",
		revision: NOW_REVISION,
		executed: true,
		authoritative: true,
		countsStatus: "complete",
	});
	assert.equal(fresh.freshness, "fresh");
	assert.equal(fresh.completeness, "complete");
	assert.equal(fresh.authoritative, true);
	assert.equal(fresh.proposalOnly, false);
	assert.equal(fresh.label, "fresh");
	assert.equal(fresh.provenance.owner, "quality-gate");
	assert.equal(fresh.provenance.freshness, "fresh");

	const cached = projectVerification({
		owner: "quality-gate",
		source: "quality-gate-receipts.json",
		scope: "final_gate",
		revision: NOW_REVISION,
		cached: true,
		authoritative: true,
		countsStatus: "complete",
	});
	assert.equal(cached.freshness, "cached");
	assert.equal(cached.label, "cached");
	assert.equal(cached.label.includes("fresh"), false, "cached must never be labeled fresh");
	assert.equal(cached.proposalOnly, false);

	for (const simulatedInput of [
		{ simulated: true, authoritative: true, countsStatus: "complete" },
		{ proposalOnly: true, executed: true, authoritative: true, countsStatus: "complete" },
		{ execution: "simulated-proposed-hit", authoritative: true, countsStatus: "complete" },
	]) {
		const simulated = projectVerification(simulatedInput);
		assert.equal(simulated.freshness, "simulated-proposed-hit");
		assert.equal(simulated.proposalOnly, true);
		assert.equal(simulated.authoritative, false, "shadow/simulated output is never authoritative");
		assert.match(simulated.label, /simulated-proposed-hit/);
		assert.match(simulated.label, /proposal-only/);
		assert.equal(simulated.label.includes("fresh"), false);
		assert.equal(simulated.label.includes("cached"), false);
		assert.equal(simulated.label.includes("pass"), false);
	}

	const completenessFixtures = [
		["partial", { countsStatus: "partial" }],
		["unknown", { countsStatus: "unknown" }],
		["truncated", { countsStatus: "complete", truncated: true }],
		["cancelled", { countsStatus: "complete", cancelled: true }],
		["not_run", { countsStatus: "complete", notRun: true }],
		["unavailable", { unavailable: true }],
	] as const;
	for (const [expected, input] of completenessFixtures) {
		const projected = projectVerification({ executed: true, authoritative: true, ...input });
		assert.equal(projected.completeness, expected);
		assert.equal(projected.label.includes("pass"), false);
		assert.equal(projected.label.includes("fresh") && expected === "complete", false);
	}

	const absent = projectVerification(undefined);
	assert.equal(absent.freshness, "unavailable");
	assert.equal(absent.completeness, "unavailable");
	assert.equal(absent.authoritative, false);
	assert.equal(absent.label, "unavailable");

	const seededInput = {
		owner: SECRET_SK,
		source: SECRET_GH,
		scope: SECRET_URL,
		revision: SECRET_BEARER,
		executed: true,
		authoritative: true,
		countsStatus: "complete",
		stdout: `raw output ${SECRET_SK}`,
		rawLog: SECRET_URL,
	};
	const seededBefore = JSON.stringify(seededInput);
	const seeded = projectVerification(seededInput);
	assert.equal(JSON.stringify(seededInput), seededBefore, "projection must not mutate owner input");
	const seededJson = JSON.stringify(seeded);
	for (const secret of [SECRET_SK, SECRET_GH, SECRET_URL, SECRET_BEARER, "supersecret", "secretpayload"]) {
		assert.equal(seededJson.includes(secret), false, `verification projection must not leak ${secret}`);
	}
});

test("unknown metrics stay unknown and are never coerced to zero", () => {
	assert.equal(projectMetric(undefined), "unknown");
	assert.equal(projectMetric(null), "unknown");
	assert.equal(projectMetric(Number.NaN), "unknown");
	assert.equal(projectMetric(Number.POSITIVE_INFINITY), "unknown");
	assert.equal(projectMetric("12"), "unknown", "string values are not fabricated into numbers");
	assert.equal(projectMetric(0), "0", "a real zero remains zero");
	assert.equal(projectMetric(12, { unit: " tokens" }), "12 tokens");
	assert.equal(projectMetric(undefined, { missing: "not configured" }), "not configured");
});

test("W5 guidance stays guidance and is never machine-readable state or proof", () => {
	const plain = projectGuidance({
		owner: "wave5-guidance",
		source: "skills/tdd/SKILL.md",
		text: "Run the focused failing test first.",
		kind: "workflow-state",
		proof: true,
		machineReadableState: true,
	});
	assert.equal(plain.classification, "guidance");
	assert.equal(plain.machineReadableState, false);
	assert.equal(plain.proof, false);
	assert.equal(plain.owner, "wave5-guidance");
	assert.equal(plain.source, "skills/tdd/SKILL.md");
	assert.equal(plain.text, "Run the focused failing test first.");

	const seeded = projectGuidance(`Use ${SECRET_URL} ${SECRET_BEARER} ${SECRET_GH} safely`);
	const seededJson = JSON.stringify(seeded);
	for (const secret of [SECRET_URL, SECRET_BEARER, SECRET_GH, "supersecret", "secretpayload"]) {
		assert.equal(seededJson.includes(secret), false, `guidance display must not leak ${secret}`);
	}
});

test("enforcement and rollout vocabulary never promotes advisory/opt-in to enforce/default", () => {
	assert.deepEqual(projectEnforcementMode("warn"), { mode: "warn", advisory: true, label: "warn (advisory)" });
	assert.deepEqual(projectEnforcementMode("advisory"), { mode: "warn", advisory: true, label: "warn (advisory)" });
	assert.deepEqual(projectEnforcementMode("enforce"), { mode: "enforce", advisory: false, label: "enforce" });
	assert.deepEqual(projectEnforcementMode(undefined), { mode: "unknown", advisory: false, label: "unknown" });

	assert.equal(projectRolloutState("opt-in").state, "opt-in");
	assert.equal(projectRolloutState("default").state, "default");
	assert.equal(projectRolloutState(undefined).state, "unknown", "missing rollout state is not default");
	assert.equal(projectRolloutState("automatic").state, "unknown");
});

test("bounded projections and hints redact secrets, bound output, and return data only", async () => {
	const lines = projectBoundedLines(
		[
			`first ${SECRET_SK}`,
			`second ${SECRET_GH}`,
			`third ${SECRET_URL}`,
			`fourth ${SECRET_BEARER}`,
			"fifth safe",
			"sixth safe",
		].join("\n"),
		{ maxLines: 3, maxChars: 60 },
	);
	assert.equal(lines.lines.length, 3);
	assert.equal(lines.truncated, true);
	const lineJson = JSON.stringify(lines);
	for (const secret of [SECRET_SK, SECRET_GH, SECRET_URL, SECRET_BEARER, "supersecret", "secretpayload"]) {
		assert.equal(lineJson.includes(secret), false, `bounded display must not leak ${secret}`);
	}
	for (const line of lines.lines) {
		assert.equal(line.length <= 60, true, "every projected line stays bounded");
	}
	assert.deepEqual(projectBoundedLines(undefined), { lines: ["unavailable"], truncated: false });

	const hints = projectHints(
		[
			`/gate override --accept-findings ${SECRET_GH} -- ${SECRET_SK}`,
			`subagent_status ${SECRET_URL}`,
			`subagent_status ${SECRET_URL}`,
			`Bearer ${SECRET_BEARER}`,
			"",
			{ command: "never interpolate objects" },
		],
		{ maxItems: 3, maxChars: 80 },
	);
	assert.equal(hints.length <= 3, true);
	const hintJson = JSON.stringify(hints);
	for (const secret of [SECRET_SK, SECRET_GH, SECRET_URL, SECRET_BEARER, "supersecret", "secretpayload"]) {
		assert.equal(hintJson.includes(secret), false, `hints must not leak ${secret}`);
	}
	assert.ok(hints.every((hint) => typeof hint === "string" && hint.length <= 80));
	assert.equal(hints.includes("never interpolate objects"), false, "unexpected object hints are not interpolated");

	const moduleSource = await readFile(path.join(import.meta.dirname, "../../presentation/provenance.ts"), "utf8");
	for (const forbidden of [
		"node:child_process",
		"node:fs",
		"child_process",
		"execSync",
		"spawnSync",
		"writeFile",
		"onboarding.json",
		"fetch(",
	]) {
		assert.equal(moduleSource.includes(forbidden), false, `provenance helper must not use ${forbidden}`);
	}
});

const W7_PARTIAL_SECRET = "sk-live-incomplete";
const W7_SPLIT_SECRET = "sk-live-secret1234567890abcdef";
const W7_GH_BODY = "abcdefghijklmnopqrstuvwxyz0123456789";

function assertNoLoneSurrogate(text: string, label: string): void {
	for (let index = 0; index < text.length; index += 1) {
		const code = text.charCodeAt(index);
		if (code >= 0xd800 && code <= 0xdbff) {
			const next = text.charCodeAt(index + 1);
			assert.ok(next >= 0xdc00 && next <= 0xdfff, `${label} contains a lone high surrogate at ${index}`);
			index += 1;
		} else {
			assert.equal(code >= 0xdc00 && code <= 0xdfff, false, `${label} contains a lone low surrogate at ${index}`);
		}
	}
}

function assertProvenanceSafe(text: string, label: string, fragments: readonly string[]): void {
	assert.equal(text.includes("\x1b"), false, `${label} leaked ANSI/ESC: ${JSON.stringify(text)}`);
	assert.doesNotMatch(text, /[\x00-\x08\x0b-\x1f\x7f\u0080-\u009f]/, `${label} leaked a control character: ${JSON.stringify(text)}`);
	assertNoLoneSurrogate(text, label);
	for (const fragment of fragments) {
		assert.equal(text.includes(fragment), false, `${label} leaked secret fragment ${fragment}: ${JSON.stringify(text)}`);
	}
}

test("W7-R3 provenance display safety corpus redacts partial/split credentials, controls and bounds", () => {
	const corpus = [
		{ name: "incomplete sk", input: `detail ${W7_PARTIAL_SECRET} end`, fragments: [W7_PARTIAL_SECRET] },
		{ name: "incomplete gh", input: "detail ghp_end", fragments: ["ghp_end"] },
		{ name: "incomplete pat", input: "detail github_pat_short", fragments: ["github_pat_short"] },
		{ name: "incomplete aws", input: "detail AKIA1234", fragments: ["AKIA1234"] },
		{ name: "incomplete slack", input: "detail xoxb-1234-abc", fragments: ["xoxb-1234-abc"] },
		{ name: "bearer and basic", input: `Authorization: Bearer ${W7_GH_BODY} and Basic dXNlcjpwYXNz`, fragments: [W7_GH_BODY, "dXNlcjpwYXNz"] },
		{ name: "url userinfo", input: "clone https://alice:supersecret@example.com/repo.git", fragments: ["supersecret"] },
		{ name: "url incomplete userinfo", input: "clone https://alice:supersecret", fragments: ["supersecret"] },
		{ name: "sgr split marker", input: `value sk-live-\x1b[31msecret1234567890abcdef end`, fragments: [W7_SPLIT_SECRET, "secret1234567890abcdef"] },
		{ name: "osc split marker", input: `value ghp_\x1b]0;title\x07${W7_GH_BODY} end`, fragments: [`ghp_${W7_GH_BODY}`, W7_GH_BODY] },
		{ name: "c0 split marker", input: `value sk-live-\x08secret1234567890abcdef end`, fragments: [W7_SPLIT_SECRET, "secret1234567890abcdef"] },
		{ name: "c1 csi split marker", input: `value sk-live-\u009b31msecret1234567890abcdef end`, fragments: [W7_SPLIT_SECRET, "secret1234567890abcdef"] },
		{ name: "c1 osc split marker", input: `value ghp_\u009d0;title\u009c${W7_GH_BODY} end`, fragments: [`ghp_${W7_GH_BODY}`, W7_GH_BODY] },
		{ name: "c1 csi swallowed marker prefix", input: `value \u009bsk-live-secret1234567890abcdef end`, fragments: [W7_SPLIT_SECRET, "secret1234567890abcdef"] },
		{ name: "esc csi swallowed marker prefix", input: `value \x1b[sk-live-secret1234567890abcdef end`, fragments: [W7_SPLIT_SECRET, "secret1234567890abcdef"] },
		{ name: "c0 word boundary lost", input: `word\x08sk-live-secret1234567890abcdef end`, fragments: [W7_SPLIT_SECRET, "secret1234567890abcdef"] },
		{ name: "styled prefix c1 ambiguous marker", input: `\x1b[31mvalue \u009bsk-live-secret1234567890abcdef end\x1b[0m`, fragments: [W7_SPLIT_SECRET, "secret1234567890abcdef"] },
		{ name: "styled prefix c0 ambiguous marker", input: `\x1b[31mword\x08sk-live-secret1234567890abcdef end\x1b[0m`, fragments: [W7_SPLIT_SECRET, "secret1234567890abcdef"] },
		{ name: "c1 controls", input: "hello \u009b2J\u009d0;evil\u0007world\u009b31m red", fragments: ["evil"] },
		{ name: "unterminated control", input: "value sk-live-\x1b]0;unterminated", fragments: ["unterminated"] },
		{ name: "ansi and osc", input: "hello \x1b]0;evil\x07\x1b[2Jworld\x1b[31m red", fragments: ["evil"] },
		{ name: "combining", input: `note ${'e\u0301'.repeat(20)}`, fragments: [] },
		{ name: "emoji", input: `note ${'👩‍👩‍👧‍👦😀'.repeat(8)}`, fragments: [] },
	];
	for (const entry of corpus) {
		const bounded = boundDisplayText(entry.input, 240);
		assert.ok(bounded.length <= 240, `${entry.name} bounded length`);
		assertProvenanceSafe(bounded, `provenance bound ${entry.name}`, entry.fragments);
		if (entry.fragments.length > 0 && entry.name !== "ansi and osc" && entry.name !== "c1 controls") assert.match(bounded, /redacted/i, `${entry.name} keeps a redaction marker`);

		const lines = projectBoundedLines(entry.input, { maxLines: 4, maxChars: 240 });
		for (const line of lines.lines) {
			assert.ok(line.length <= 240, `${entry.name} line bounded`);
			assertProvenanceSafe(line, `provenance lines ${entry.name}`, entry.fragments);
		}
		const formatted = formatProvenance({
			owner: entry.input,
			source: entry.input,
			scope: entry.input,
			revision: entry.input,
			freshness: "fresh",
		});
		assert.ok(formatted.length <= 240, `${entry.name} provenance line bounded`);
		assertProvenanceSafe(formatted, `formatProvenance ${entry.name}`, entry.fragments);
		const hints = projectHints([entry.input], { maxItems: 1, maxChars: 80 });
		for (const hint of hints) {
			assert.ok(hint.length <= 80, `${entry.name} hint bounded`);
			assertProvenanceSafe(hint, `projectHints ${entry.name}`, entry.fragments);
		}
	}

	// Ambiguous control interpretations fail closed to a fixed marker, while
	// ordinary split-marker redaction and benign visible text stay intact.
	for (const input of [
		"value \u009bsk-live-secret1234567890abcdef end",
		"word\x08sk-live-secret1234567890abcdef end",
		"value \x1b[sk-live-secret1234567890abcdef end",
		"\x1b[31mvalue \u009bsk-live-secret1234567890abcdef end\x1b[0m",
	]) {
		assert.equal(boundDisplayText(input, 240), "[redacted]", `ambiguous input must fail closed: ${JSON.stringify(input)}`);
	}
	assert.equal(boundDisplayText("value sk-live-\x1b[31msecret1234567890abcdef end", 240), "value [redacted] end");
	assert.equal(boundDisplayText("value ordinary visible text end", 240), "value ordinary visible text end");
	assert.equal(boundDisplayText("\x1b[31msafe styled\x1b[0m", 240), "safe styled");
});

test("W7-R3 provenance closes whitespace/control splits, URL userinfo gaps and quadratic input", () => {
	for (const input of [
		"value sk-live-\tsecret1234567890abcdef end",
		"value sk-live-\nsecret1234567890abcdef end",
	]) {
		const bounded = boundDisplayText(input, 240);
		assert.equal(bounded.includes("secret1234567890abcdef"), false, `whitespace split leaked: ${JSON.stringify(bounded)}`);
		for (const line of projectBoundedLines(input, { maxLines: 4, maxChars: 240 }).lines) {
			assert.equal(line.includes("secret1234567890abcdef"), false, `line leaked: ${JSON.stringify(line)}`);
		}
	}
	for (const input of [
		"words\x1b[31mk-live-secret1234567890abcdef end",
		"words\u009b31mk-live-secret1234567890abcdef end",
	]) {
		assert.equal(boundDisplayText(input, 240), "[redacted]", `intra-marker control must fail closed: ${JSON.stringify(input)}`);
	}
	const interiorSplitCases = [
		{ input: "value sk-live\nsecret1234567890abcdef end", fragment: "secret1234567890abcdef" },
		{ input: "value sk-live\tsecret1234567890abcdef end", fragment: "secret1234567890abcdef" },
		{ input: "value sk-live\n   secret1234567890abcdef end", fragment: "secret1234567890abcdef" },
		{ input: "value ghp_abc\tdefghijklmnopqrstuvwxyz0123456789 end", fragment: "defghijklmnopqrstuvwxyz0123456789" },
		{ input: "value github_pat_abc\nsecret1234567890abcdef end", fragment: "secret1234567890abcdef" },
		{ input: "value AKIA1234\n567890ABCDEFGH end", fragment: "567890ABCDEFGH" },
		{ input: "value xoxb-1234\n-abcd end", fragment: "-abcd" },
		{ input: "value Bearer abc\nsecret1234567890abcdef end", fragment: "secret1234567890abcdef" },
		{ input: "value Basic dXNlcjpw\nYXNz end", fragment: "YXNz" },
		{ input: "clone https://alice:super\nsecret@host", fragment: "secret@host" },
	];
	for (const { input, fragment } of interiorSplitCases) {
		for (const output of [
			boundDisplayText(input, 240),
			...projectBoundedLines(input, { maxLines: 4, maxChars: 240 }).lines,
		]) {
			assert.equal(
				output.includes(fragment),
				false,
				`interior whitespace split leaked: ${JSON.stringify(input)} -> ${JSON.stringify(output)}`,
			);
		}
	}
	const usernameOnly = boundDisplayText("https://INERT_VALUE@host.com/path", 240);
	assert.equal(usernameOnly.includes("INERT_VALUE"), false, `username-only userinfo leaked: ${usernameOnly}`);
	assert.equal(boundDisplayText("http://localhost:3000/dashboard", 240), "http://localhost:3000/dashboard");
	assert.equal(
		boundDisplayText("value ghp_abc\tINERT_VALUE end", 240).includes("_VALUE"),
		false,
		"tab-split classic GitHub marker must redact the full underscore-containing body",
	);
	assert.equal(
		boundDisplayText("clone https://:INERT_VALUE", 240).includes("INERT_VALUE"),
		false,
		"empty-username incomplete URL must not leak its password suffix",
	);
	assert.equal(boundDisplayText("http://[::1]:8080/dashboard", 240), "http://[::1]:8080/dashboard");
	assert.equal(boundDisplayText("clone https://alice:supersecret", 240).includes("supersecret"), false);
	assert.equal(boundDisplayText("risk-\nnext", 240), "risk- next");
	for (const input of ["a".repeat(20_000), "sk-".repeat(10_000), "http://:".repeat(4_000)]) {
		const started = performance.now();
		boundDisplayText(input, 240);
		const elapsed = performance.now() - started;
		assert.ok(elapsed < 500, `redaction took ${elapsed.toFixed(1)}ms on long input`);
	}
});

test("W7-R3 provenance truncation is grapheme-safe and wrapping fits 32/80", () => {
	// Truncation must never split a surrogate pair or a base/combining cluster.
	assert.equal(boundDisplayText("a😀😀😀", 3), "a…");
	assert.equal(boundDisplayText("ae\u0301e\u0301", 3), "a…");
	const boundLines = projectBoundedLines("a😀😀😀😀😀\nae\u0301e\u0301e\u0301", { maxLines: 5, maxChars: 5 });
	for (const line of boundLines.lines) {
		assert.ok(line.length <= 5, `bounded line too long: ${JSON.stringify(line)}`);
		assertNoLoneSurrogate(line, "bounded lines");
		assert.equal(line.includes("ae…"), false, `combining cluster was split: ${JSON.stringify(line)}`);
	}

	// Bare carriage returns are terminal controls, not retained display text.
	const carriage = projectBoundedLines("a\rb\r\nc", { maxLines: 5, maxChars: 40 });
	for (const line of carriage.lines) assertProvenanceSafe(line, "carriage return", []);

	const corpus = [
		`value sk-live-\x1b[31msecret1234567890abcdef`,
		`value sk-live-\u009b31msecret1234567890abcdef`,
		`value ghp_\u009d0;title\u009c${W7_GH_BODY}`,
		`value ${'e\u0301'.repeat(20)}`,
		`value ${'👩‍👩‍👧‍👦😀'.repeat(10)}`,
		`value https://alice:supersecret@example.com/repo.git`,
	];
	for (const width of [32, 80]) {
		for (const input of corpus) {
			const wrapped = wrapDisplayLines([boundDisplayText(input, 240)], width);
			assert.ok(wrapped.length > 0, `wrap ${width} rendered nothing`);
			for (const line of wrapped) {
				assert.ok(visibleWidth(line) <= width, `wrap ${width} exceeded: ${visibleWidth(line)} ${JSON.stringify(line)}`);
				assertNoLoneSurrogate(line, `wrap ${width}`);
				assertProvenanceSafe(line, `wrap ${width}`, ["secret1234567890abcdef", "supersecret"]);
			}
		}
	}
});
