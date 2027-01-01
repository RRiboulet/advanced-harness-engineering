// Additive, versioned shared evidence envelope for new benchmark cell results.
// Legacy result fields/readers stay intact. Readers explicitly distinguish
// absent legacy evidence from unavailable/empty case details, reject
// unsupported versions, and never silently pool protocols.

import crypto from "node:crypto";
import { authorizationCellKey } from "./authorization.mjs";
import {
  CASE_OUTCOMES,
  GRADER_CASE_REPORT_PROTOCOL,
  canonicalJson,
  freezeCaseManifest,
} from "./case-results.mjs";
import { candidateBindingsDigest, readCaptureEvidence } from "./candidate-replay.mjs";
import {
  SKILLS_ONLY_ARM,
  SKILLS_ONLY_EVIDENCE_VERSION,
  SKILLS_ONLY_MANIFEST_VERSION,
  readSkillsOnlyEvidence,
} from "./skills-only.mjs";

export const EVIDENCE_ENVELOPE_VERSION = 1;
export const EVIDENCE_ENVELOPE_PROTOCOL = "bench-evidence-v1";

const OUTCOME_SET = new Set(CASE_OUTCOMES);
const CASE_STATUSES = new Set(["complete", "partial", "invalid", "unavailable"]);
const SAFE_CODE_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const HASH_RE = /^[0-9a-f]{64}$/;

function sha256Hex(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function safetyString(value, max = 120) {
  return typeof value === "string" && value.length > 0 && value.length <= max ? value : null;
}

function safeCode(value, fallback = null) {
  return typeof value === "string" && SAFE_CODE_RE.test(value) ? value : fallback;
}

function boundedCodes(values) {
  return [...new Set((Array.isArray(values) ? values : []).map((value) => safeCode(value)).filter(Boolean))];
}

function stableJson(value) {
  try {
    return canonicalJson(value);
  } catch {
    return null;
  }
}

function normalizeIdentity(identity = {}) {
  const i = isPlainObject(identity) ? identity : {};
  const route = isPlainObject(i.modelRoute) ? i.modelRoute : {};
  const fixture = isPlainObject(i.fixtureTree) ? i.fixtureTree : {};
  const revision = isPlainObject(i.harnessRevision) ? i.harnessRevision : {};
  const timeout = isPlainObject(i.timeoutPolicy) ? i.timeoutPolicy : {};
  return {
    authorizationId: safetyString(i.authorizationId, 120),
    planFingerprint: safetyString(i.planFingerprint, 128),
    cellKey: safetyString(i.cellKey, 512),
    fixtureTree: {
      fixture: safetyString(fixture.fixture, 120),
      declaredHash: safetyString(fixture.declaredHash, 64),
      snapshotTreeHash: safetyString(fixture.snapshotTreeHash, 64),
    },
    harnessRevision: {
      commit: safetyString(revision.commit, 64),
      treeHash: safetyString(revision.treeHash, 64),
      dirty: typeof revision.dirty === "boolean" ? revision.dirty : null,
    },
    promptSha256: safetyString(i.promptSha256, 64),
    instructionSha256: safetyString(i.instructionSha256, 64),
    graderSha256: safetyString(i.graderSha256, 64),
    testManifestSha256: safetyString(i.testManifestSha256, 64),
    modelRoute: {
      model: safetyString(route.model, 200),
      arm: safetyString(route.arm, 80),
      runner: safetyString(route.runner, 80),
      guidance: safetyString(route.guidance, 80),
      candidate: typeof route.candidate === "boolean" ? route.candidate : null,
    },
    toolPermissions: isPlainObject(i.toolPermissions) ? i.toolPermissions : null,
    timeoutPolicy: {
      timeoutMs: Number.isFinite(timeout.timeoutMs) && timeout.timeoutMs >= 0 ? timeout.timeoutMs : null,
      override: Number.isFinite(timeout.override) && timeout.override >= 0 ? timeout.override : null,
      disabled: timeout.disabled === true,
    },
  };
}

function normalizeCounts(counts) {
  if (!isPlainObject(counts)) return null;
  const normalized = {};
  for (const key of ["total", ...CASE_OUTCOMES]) {
    const value = counts[key];
    if (!Number.isInteger(value) || value < 0) return null;
    normalized[key] = value;
  }
  return normalized;
}

function normalizeCase(entry) {
  if (!isPlainObject(entry) || typeof entry.id !== "string" || !OUTCOME_SET.has(entry.outcome)) return null;
  const normalized = { id: safetyString(entry.id, 64), outcome: entry.outcome };
  if (!normalized.id) return null;
  const parentId = safetyString(entry.parentId, 64);
  if (parentId) normalized.parentId = parentId;
  if (Number.isFinite(entry.durationMs) && entry.durationMs >= 0) {
    normalized.durationMs = Math.round(entry.durationMs);
  }
  const reason = safeCode(entry.reason);
  if (reason) normalized.reason = reason;
  return normalized;
}

function normalizeCaseResults(caseResults) {
  const cr = isPlainObject(caseResults) ? caseResults : {};
  const status = CASE_STATUSES.has(cr.status) ? cr.status : "invalid";
  const manifest = isPlainObject(cr.manifest)
    ? {
        protocol: safetyString(cr.manifest.protocol, 80),
        version: Number.isInteger(cr.manifest.version) && cr.manifest.version >= 1 ? cr.manifest.version : null,
        hash: typeof cr.manifest.hash === "string" && HASH_RE.test(cr.manifest.hash) ? cr.manifest.hash : null,
        caseCount: Number.isInteger(cr.manifest.caseCount) && cr.manifest.caseCount >= 0 ? cr.manifest.caseCount : null,
      }
    : null;
  const cases = Array.isArray(cr.cases) ? cr.cases.map(normalizeCase).filter(Boolean) : [];
  const counts = status === "invalid" ? null : normalizeCounts(cr.counts);
  const allPassed =
    typeof cr.allPassed === "boolean"
      ? cr.allPassed
      : status === "complete" && counts
        ? counts.passed === counts.total
        : null;
  return {
    status,
    protocol: safetyString(cr.protocol, 80),
    manifest,
    complete: typeof cr.complete === "boolean" ? cr.complete : null,
    allPassed,
    counts,
    cases: status === "invalid" ? [] : cases,
    reasons: boundedCodes(cr.reasons),
  };
}

function identityReasons(identity, caseResults) {
  const reasons = [];
  if (!identity.authorizationId) reasons.push("identity-authorizationId-missing");
  if (!identity.planFingerprint) reasons.push("identity-planFingerprint-missing");
  if (!identity.cellKey) reasons.push("identity-cellKey-missing");
  if (!identity.fixtureTree.snapshotTreeHash || !/^[0-9a-f]{40}$/.test(identity.fixtureTree.snapshotTreeHash)) {
    reasons.push("identity-fixtureTree-missing");
  }
  if (!identity.harnessRevision.commit || !identity.harnessRevision.treeHash) {
    reasons.push("identity-harnessRevision-missing");
  }
  if (!identity.promptSha256 || !HASH_RE.test(identity.promptSha256)) reasons.push("identity-promptSha256-missing");
  if (!identity.instructionSha256 || !HASH_RE.test(identity.instructionSha256)) {
    reasons.push("identity-instructionSha256-missing");
  }
  if (!identity.graderSha256 || !HASH_RE.test(identity.graderSha256)) reasons.push("identity-graderSha256-missing");
  if (!identity.modelRoute.model || !identity.modelRoute.arm || !identity.modelRoute.runner) {
    reasons.push("identity-modelRoute-missing");
  }
  if (!isPlainObject(identity.toolPermissions)) reasons.push("identity-toolPermissions-missing");
  if (!Number.isFinite(identity.timeoutPolicy.timeoutMs)) reasons.push("identity-timeoutPolicy-missing");
  const structured = caseResults.status !== "unavailable";
  if (structured) {
    if (!identity.testManifestSha256 || !HASH_RE.test(identity.testManifestSha256)) {
      reasons.push("identity-testManifestSha256-missing");
    } else if (caseResults.manifest && caseResults.manifest.hash && identity.testManifestSha256 !== caseResults.manifest.hash) {
      reasons.push("identity-testManifest-mismatch");
    }
  }
  return reasons;
}

function executionOutcome(record = {}) {
  const status = safeCode(record.runnerStatus) ?? safeCode(record.protocol?.runnerStatus) ?? "unknown";
  return {
    status,
    complete: status === "completed",
    exitCode: Number.isInteger(record.exitCode) ? record.exitCode : null,
    signal: safetyString(record.signal, 40),
    timedOut: record.timedOut === true,
  };
}

function graderOutcome(record = {}, caseResults) {
  const check = isPlainObject(record.check) ? record.check : {};
  const status = safeCode(check.status) ?? "unknown";
  const passed = typeof check.passed === "boolean" ? check.passed : null;
  const assessed = check.assessed === true || check.graded === true;
  const reasons = [];
  if (assessed === false) reasons.push("not-assessed");
  else if (passed === false) reasons.push("check-failed");
  if (caseResults.status === "invalid") reasons.push("case-evidence-invalid");
  if (caseResults.status === "partial") reasons.push("case-evidence-partial");
  return { status, passed, assessed, reasons: boundedCodes(reasons) };
}

function accountingOutcome(record = {}) {
  const accounting = isPlainObject(record.accounting) ? record.accounting : null;
  const valid =
    Boolean(accounting) &&
    accounting.captureComplete === true &&
    accounting.tokens &&
    typeof accounting.tokens === "object" &&
    accounting.tokens.known === true;
  return { valid, reasons: valid ? [] : ["accounting-invalid"] };
}

function evidenceCompleteness(identity, caseResults) {
  const identityProblems = identityReasons(identity, caseResults);
  let status = "complete";
  const reasons = [...identityProblems];
  if (caseResults.status === "invalid") {
    status = "invalid";
    reasons.unshift("case-evidence-invalid", ...caseResults.reasons);
  } else if (caseResults.status === "partial") {
    status = "partial";
    reasons.unshift("case-evidence-partial", ...caseResults.reasons);
  } else if (identityProblems.length > 0) {
    status = "partial";
  }
  if (caseResults.status === "unavailable" && caseResults.reasons.length > 0) {
    // Case details are explicitly unavailable without inventing a denominator;
    // that is not itself an evidence-completeness failure for unstructured tasks.
  }
  return { status, reasons: boundedCodes(reasons) };
}

function validateJoin(identityInput, record = {}) {
  const identity = normalizeIdentity(identityInput);
  const protocol = isPlainObject(record.protocol) ? record.protocol : {};
  const cell = isPlainObject(record.cell) ? record.cell : {};
  const reasons = [];
  const route = identity.modelRoute;

  const cellModel = safetyString(cell.model, 200);
  const protocolModel = safetyString(protocol.model, 200);
  if ((cellModel && route.model && cellModel !== route.model) || (protocolModel && route.model && protocolModel !== route.model)) {
    reasons.push("evidence-join-model-mismatch");
  } else if (cellModel && route.model && protocolModel && cellModel !== protocolModel) {
    reasons.push("evidence-join-model-mismatch");
  }
  const recordArm = safetyString(record.arm, 80);
  const protocolArm = safetyString(protocol.arm, 80);
  if ((recordArm && route.arm && recordArm !== route.arm) || (protocolArm && route.arm && protocolArm !== route.arm)) {
    reasons.push("evidence-join-arm-mismatch");
  }
  const recordRunner = safetyString(record.runner, 80);
  const protocolRunner = safetyString(protocol.runner, 80);
  if ((recordRunner && route.runner && recordRunner !== route.runner) || (protocolRunner && route.runner && protocolRunner !== route.runner)) {
    reasons.push("evidence-join-runner-mismatch");
  }
  const taskId = safetyString(cell.task, 80);
  if (identity.cellKey) {
    if (!taskId || !route.model || !route.arm || !route.runner) {
      reasons.push("evidence-join-cellKey-mismatch");
    } else {
      const expected = authorizationCellKey({ runner: route.runner, arm: route.arm, model: route.model, task: taskId });
      if (identity.cellKey !== expected) reasons.push("evidence-join-cellKey-mismatch");
    }
  }
  const snapshot = isPlainObject(protocol.snapshot) ? protocol.snapshot : {};
  const snapshotTree = safetyString(snapshot.treeHash, 64);
  if (identity.fixtureTree.snapshotTreeHash && snapshotTree && identity.fixtureTree.snapshotTreeHash !== snapshotTree) {
    reasons.push("evidence-join-fixture-tree-mismatch");
  }
  if (identity.promptSha256 && protocol.promptSha256 && identity.promptSha256 !== protocol.promptSha256) {
    reasons.push("evidence-join-prompt-mismatch");
  }
  if (identity.graderSha256 && protocol.checkSha256 && identity.graderSha256 !== protocol.checkSha256) {
    reasons.push("evidence-join-grader-mismatch");
  }
  const testManifestHash = isPlainObject(protocol.testManifest) ? protocol.testManifest.hash : null;
  if (identity.testManifestSha256 && testManifestHash && identity.testManifestSha256 !== testManifestHash) {
    reasons.push("evidence-join-test-manifest-mismatch");
  }
  if (identity.toolPermissions && isPlainObject(protocol.permissions)) {
    const a = stableJson(identity.toolPermissions);
    const b = stableJson(protocol.permissions);
    if (a !== b) reasons.push("evidence-join-permissions-mismatch");
  }
  const budgetAuth = isPlainObject(record.budget) ? safetyString(record.budget.authorizationId, 120) : null;
  if (budgetAuth && identity.authorizationId && budgetAuth !== identity.authorizationId) {
    reasons.push("evidence-join-authorization-mismatch");
  }
  if (budgetAuth && !identity.authorizationId) reasons.push("evidence-join-authorization-mismatch");
  return { ok: reasons.length === 0, reasons: boundedCodes(reasons) };
}

export function candidateBindingsFromIdentity(identityInput) {
  const identity = normalizeIdentity(identityInput);
  const toolPermissions = isPlainObject(identity.toolPermissions) ? identity.toolPermissions : null;
  const canonicalPermissions = toolPermissions ? stableJson(toolPermissions) : null;
  return {
    authorizationId: identity.authorizationId,
    cellKey: identity.cellKey,
    planFingerprint: identity.planFingerprint,
    fixtureTree: { ...identity.fixtureTree },
    harnessRevision: { ...identity.harnessRevision },
    promptDigest: identity.promptSha256,
    instructionDigest: identity.instructionSha256,
    graderDigest: identity.graderSha256,
    testManifestDigest: identity.testManifestSha256,
    modelRoute: { ...identity.modelRoute },
    toolPermissionsDigest: canonicalPermissions === null ? null : sha256Hex(canonicalPermissions),
    timeoutPolicy: { ...identity.timeoutPolicy },
  };
}

function sanitizeCaptureSection(value) {
  const read = readCaptureEvidence(value);
  return {
    captureVersion: read.captureVersion,
    state: read.state,
    replayable: read.replayable,
    reasonCodes: [...read.reasonCodes],
    opaqueRef: read.opaqueRef,
    baseHead: read.baseHead,
    baseTree: read.baseTree,
    candidateDigest: read.candidateDigest,
    postCheckDigest: read.postCheckDigest,
    counts: read.counts ? { ...read.counts } : null,
    bindingsDigest: read.bindingsDigest,
  };
}

function captureOutcomeFor(capture, identity, { required = false } = {}) {
  if (capture === undefined || capture === null) {
    return {
      present: false,
      state: required ? "missing" : "not-provided",
      replayable: false,
      eligible: false,
      reasons: required ? ["capture-evidence-missing"] : [],
    };
  }
  const read = readCaptureEvidence(capture);
  const reasons = [];
  if (!read.present) reasons.push("capture-evidence-missing");
  else if (read.state === "unsupported-version") reasons.push("unsupported-capture-version");
  else if (read.state === "expired") reasons.push("capture-expired");
  else if (read.state === "unavailable") reasons.push("capture-unavailable", ...read.reasonCodes);
  else if (read.state === "captured" || read.state === "sealed") reasons.push("capture-not-replayable");
  else if (read.state !== "replayable" || read.replayable !== true || read.eligible !== true) {
    reasons.push("capture-not-replayable");
  }
  if (read.present && read.captureVersion === 1) {
    if (read.bindingsDigest) {
      let expected = null;
      try {
        expected = candidateBindingsDigest(candidateBindingsFromIdentity(identity));
      } catch {
        expected = null;
      }
      if (!expected || expected !== read.bindingsDigest) reasons.push("capture-binding-mismatch");
    } else if (read.state === "replayable") {
      reasons.push("capture-binding-missing");
    }
  }
  const bounded = boundedCodes(reasons);
  const eligible =
    bounded.length === 0 &&
    read.state === "replayable" &&
    read.replayable === true &&
    read.eligible === true;
  return {
    present: read.present,
    state: read.state,
    replayable: read.replayable,
    eligible,
    reasons: bounded,
  };
}

function sanitizeInstructionOverhead(value) {
  if (!isPlainObject(value)) return null;
  for (const field of ["availableInstructionBytes", "loadedInstructionBytes", "estimatedTokens"]) {
    if (!Number.isInteger(value[field]) || value[field] < 0) return null;
  }
  return {
    measurement: safetyString(value.measurement, 80) ?? "bytes-and-chars-div-4",
    availableInstructionBytes: value.availableInstructionBytes,
    loadedInstructionBytes: value.loadedInstructionBytes,
    estimatedTokens: value.estimatedTokens,
  };
}

function unavailableSkillsOnlyEvidence(reason) {
  return {
    version: SKILLS_ONLY_EVIDENCE_VERSION,
    arm: SKILLS_ONLY_ARM,
    availability: "unavailable",
    reason: safeCode(reason) ?? "skills-only-evidence-invalid",
    manifest: null,
    available: null,
    availableCount: null,
    loaded: null,
    loadedCount: null,
    loadEvents: null,
    exposureValid: false,
    instructionOverhead: null,
  };
}

function sanitizeSkillsOnlySection(value) {
  const read = readSkillsOnlyEvidence(value);
  if (read.status !== "ok") {
    return unavailableSkillsOnlyEvidence(
      read.status === "unsupported-version"
        ? "skills-only-evidence-version-unsupported"
        : "skills-only-evidence-invalid",
    );
  }
  if (value.availability === "unavailable") {
    return {
      version: SKILLS_ONLY_EVIDENCE_VERSION,
      arm: SKILLS_ONLY_ARM,
      availability: "unavailable",
      reason: safeCode(value.reason) ?? "skills-only-manifest-unavailable",
      manifest: null,
      available: null,
      availableCount: null,
      loaded: null,
      loadedCount: null,
      loadEvents: null,
      exposureValid: false,
      instructionOverhead: null,
    };
  }
  const available = value.available.map((skill) => ({ id: skill.id, digest: skill.digest }));
  const loaded = value.loaded.map((item) => ({ id: item.id, count: item.count }));
  const reason = safeCode(value.reason);
  return {
    version: SKILLS_ONLY_EVIDENCE_VERSION,
    arm: SKILLS_ONLY_ARM,
    availability: "available",
    ...(reason ? { reason } : {}),
    manifest: {
      id: value.manifest.id,
      digest: value.manifest.digest,
      version: SKILLS_ONLY_MANIFEST_VERSION,
    },
    available,
    availableCount: available.length,
    loaded,
    loadedCount: loaded.length,
    loadEvents:
      Number.isInteger(value.loadEvents) && value.loadEvents >= 0
        ? value.loadEvents
        : loaded.reduce((sum, item) => sum + item.count, 0),
    exposureValid: value.exposureValid === true,
    instructionOverhead: sanitizeInstructionOverhead(value.instructionOverhead),
  };
}

function skillsOnlyOutcomeFor(section, identity, { sectionPresent = false } = {}) {
  const arm = identity.modelRoute.arm;
  if (!sectionPresent) {
    return {
      present: false,
      status: arm === SKILLS_ONLY_ARM ? "missing" : "not-provided",
      availability: null,
      zeroLoad: null,
      eligible: false,
      reasons: arm === SKILLS_ONLY_ARM ? ["skills-only-evidence-missing"] : [],
    };
  }
  const read = readSkillsOnlyEvidence(section);
  if (read.status !== "ok") {
    return {
      present: true,
      status: read.status,
      availability: null,
      zeroLoad: null,
      eligible: false,
      reasons: [
        read.status === "unsupported-version"
          ? "unsupported-skill-evidence-version"
          : "skills-only-evidence-invalid",
      ],
    };
  }
  const reasons = [];
  if (read.availability !== "available") reasons.push("skills-only-evidence-unavailable");
  if (read.availability === "available" && read.verificationEligible !== true) {
    reasons.push("skills-only-exposure-invalid");
  }
  if (typeof section.reason === "string") reasons.push(section.reason);
  const bounded = boundedCodes(reasons);
  return {
    present: true,
    status: "ok",
    availability: read.availability,
    zeroLoad: read.zeroLoad,
    eligible:
      bounded.length === 0 &&
      read.availability === "available" &&
      read.verificationEligible === true,
    reasons: bounded,
  };
}

function eligibilityFor({
  identity,
  caseResults,
  record,
  join,
  captureOutcome = null,
  skillsOnlyOutcome = null,
}) {
  const completeness = evidenceCompleteness(identity, caseResults);
  const execution = executionOutcome(record);
  const grader = graderOutcome(record, caseResults);
  const accounting = accountingOutcome(record);
  const reasons = [];
  if (!join.ok) reasons.push(...join.reasons);
  if (captureOutcome && Array.isArray(captureOutcome.reasons)) reasons.push(...captureOutcome.reasons);
  if (skillsOnlyOutcome && Array.isArray(skillsOnlyOutcome.reasons)) reasons.push(...skillsOnlyOutcome.reasons);
  if (completeness.status === "invalid") reasons.push("evidence-invalid", ...completeness.reasons);
  else if (completeness.status === "partial") reasons.push("evidence-partial", ...completeness.reasons);
  if (execution.status !== "completed") reasons.push(`execution-${execution.status}`);
  if (!grader.assessed || grader.passed !== true) {
    if (!grader.assessed) reasons.push("grader-not-assessed");
    if (grader.passed !== true) reasons.push("grader-not-passed");
  }
  if (caseResults.status === "invalid") reasons.push("case-evidence-invalid", ...caseResults.reasons);
  if (caseResults.status === "partial") reasons.push("case-evidence-partial", ...caseResults.reasons);
  if (caseResults.status === "complete" && caseResults.allPassed !== true) reasons.push("cases-not-all-passed");
  if (!accounting.valid) reasons.push("accounting-invalid");
  if (
    caseResults.status !== "unavailable" &&
    caseResults.protocol &&
    caseResults.protocol !== GRADER_CASE_REPORT_PROTOCOL &&
    caseResults.status !== "invalid"
  ) {
    reasons.push("unsupported-case-protocol");
  }
  const bounded = boundedCodes(reasons);
  return {
    completeness,
    execution: { ...execution, status: execution.status },
    grader,
    accounting,
    verifiedWin: { eligible: bounded.length === 0, reasons: bounded },
  };
}

/**
 * Build the additive shared evidence envelope for a new result. Additional
 * owner sections may be supplied through `sections`; core envelope keys cannot
 * be overwritten.
 */
export function createEvidenceEnvelope({
  identity,
  caseResults,
  record = {},
  sections = {},
  requireCapture = false,
} = {}) {
  const normalizedIdentity = normalizeIdentity(identity);
  const normalizedCases = normalizeCaseResults(caseResults);
  const join = validateJoin(normalizedIdentity, record);
  const rawSections = isPlainObject(sections) ? sections : {};
  const captureProvided =
    Object.hasOwn(rawSections, "capture") &&
    rawSections.capture !== undefined &&
    rawSections.capture !== null;
  const skillsProvided =
    Object.hasOwn(rawSections, "skillsOnly") &&
    rawSections.skillsOnly !== undefined &&
    rawSections.skillsOnly !== null;
  const sanitizedSections = {};
  for (const [key, value] of Object.entries(rawSections)) {
    if (["version", "protocol", "identity", "caseResults", "outcomes"].includes(key)) continue;
    if (key === "capture") {
      if (captureProvided) sanitizedSections.capture = sanitizeCaptureSection(value);
      continue;
    }
    if (key === "skillsOnly") {
      if (skillsProvided) sanitizedSections.skillsOnly = sanitizeSkillsOnlySection(value);
      continue;
    }
    sanitizedSections[key] = value;
  }
  const captureOutcome = captureOutcomeFor(
    captureProvided ? rawSections.capture : undefined,
    normalizedIdentity,
    { required: requireCapture === true },
  );
  const skillsOnlyOutcome = skillsOnlyOutcomeFor(
    skillsProvided ? sanitizedSections.skillsOnly : undefined,
    normalizedIdentity,
    { sectionPresent: skillsProvided },
  );
  const outcomes = eligibilityFor({
    identity: normalizedIdentity,
    caseResults: normalizedCases,
    record,
    join,
    captureOutcome,
    skillsOnlyOutcome,
  });
  const envelope = {
    version: EVIDENCE_ENVELOPE_VERSION,
    protocol: EVIDENCE_ENVELOPE_PROTOCOL,
    identity: normalizedIdentity,
    caseResults: normalizedCases,
    outcomes: {
      execution: outcomes.execution,
      grader: outcomes.grader,
      accounting: outcomes.accounting,
      evidence: outcomes.completeness,
      capture: captureOutcome,
      skillsOnly: skillsOnlyOutcome,
      verifiedWin: outcomes.verifiedWin,
    },
    ...sanitizedSections,
  };
  return envelope;
}

/** Attach an envelope to a record without mutating the input record. */
export function attachEvidenceEnvelope(
  record,
  { identity, caseResults, sections, requireCapture = false } = {},
) {
  return {
    ...record,
    evidence: createEvidenceEnvelope({ identity, caseResults, record, sections, requireCapture }),
  };
}

/**
 * Read an envelope fail-closed. Legacy records return `legacy: true` with
 * absent evidence distinctly represented; unsupported versions are ineligible.
 */
export function readEvidenceEnvelope(record) {
  if (!isPlainObject(record) || record.evidence === undefined || record.evidence === null) {
    const reasons = ["legacy-evidence-absent"];
    return {
      present: false,
      supported: false,
      version: null,
      protocol: null,
      envelope: null,
      legacy: true,
      reasons,
      join: { ok: false, reasons },
      eligibility: { eligible: false, reasons },
      caseResults: null,
    };
  }
  const ev = record.evidence;
  if (!isPlainObject(ev)) {
    const reasons = ["unsupported-evidence-version"];
    return {
      present: true,
      supported: false,
      version: null,
      protocol: null,
      envelope: null,
      legacy: false,
      reasons,
      join: { ok: false, reasons },
      eligibility: { eligible: false, reasons },
      caseResults: null,
    };
  }
  if (ev.version !== EVIDENCE_ENVELOPE_VERSION) {
    const reasons = ["unsupported-evidence-version"];
    return {
      present: true,
      supported: false,
      version: ev.version ?? null,
      protocol: typeof ev.protocol === "string" ? ev.protocol : null,
      envelope: ev,
      legacy: false,
      reasons,
      join: { ok: false, reasons },
      eligibility: { eligible: false, reasons },
      caseResults: null,
    };
  }
  if (ev.protocol !== EVIDENCE_ENVELOPE_PROTOCOL) {
    const reasons = ["unsupported-evidence-protocol"];
    return {
      present: true,
      supported: false,
      version: ev.version,
      protocol: typeof ev.protocol === "string" ? ev.protocol : null,
      envelope: ev,
      legacy: false,
      reasons,
      join: { ok: false, reasons },
      eligibility: { eligible: false, reasons },
      caseResults: null,
    };
  }
  const identity = normalizeIdentity(ev.identity);
  const caseResults = normalizeCaseResults(ev.caseResults);
  const join = validateJoin(identity, record);
  const captureProvided =
    Object.hasOwn(ev, "capture") && ev.capture !== undefined && ev.capture !== null;
  const skillsProvided =
    Object.hasOwn(ev, "skillsOnly") && ev.skillsOnly !== undefined && ev.skillsOnly !== null;
  const sanitizedCapture = captureProvided ? sanitizeCaptureSection(ev.capture) : undefined;
  const sanitizedSkills = skillsProvided ? sanitizeSkillsOnlySection(ev.skillsOnly) : undefined;
  const captureOutcome = captureOutcomeFor(captureProvided ? ev.capture : undefined, identity, {
    required: true,
  });
  const skillsOnlyOutcome = skillsOnlyOutcomeFor(sanitizedSkills, identity, {
    sectionPresent: skillsProvided,
  });
  const computed = eligibilityFor({
    identity,
    caseResults,
    record,
    join,
    captureOutcome,
    skillsOnlyOutcome,
  });
  const sanitizedEnvelope = {
    ...ev,
    ...(captureProvided ? { capture: sanitizedCapture } : {}),
    ...(skillsProvided ? { skillsOnly: sanitizedSkills } : {}),
  };
  return {
    present: true,
    supported: true,
    version: ev.version,
    protocol: ev.protocol,
    envelope: sanitizedEnvelope,
    legacy: false,
    reasons: [],
    join,
    capture: captureOutcome,
    skillsOnly: skillsOnlyOutcome,
    outcomes: {
      execution: computed.execution,
      grader: computed.grader,
      accounting: computed.accounting,
      evidence: computed.completeness,
      capture: captureOutcome,
      skillsOnly: skillsOnlyOutcome,
      verifiedWin: computed.verifiedWin,
    },
    eligibility: { eligible: computed.verifiedWin.eligible, reasons: computed.verifiedWin.reasons },
    caseResults,
  };
}

function safeCounts(counts) {
  return normalizeCounts(counts);
}

/**
 * Read-only reporting projection for R4/R6. Returns sanitized case results by
 * stable ID and resolves display names only from a caller-supplied trusted
 * manifest whose version/hash matches the envelope binding.
 */
export function projectCaseResults(record, { manifest } = {}) {
  const read = readEvidenceEnvelope(record);
  const verified = {
    eligibleForVerifiedWin: read.eligibility.eligible,
    verifiedWinReasons: read.eligibility.reasons,
  };
  if (!read.present) {
    return {
      available: false,
      status: "legacy-absent",
      protocol: null,
      manifest: null,
      complete: null,
      allPassed: null,
      counts: null,
      cases: [],
      reasons: ["legacy-evidence-absent"],
      ...verified,
    };
  }
  if (!read.supported) {
    return {
      available: false,
      status: read.version !== EVIDENCE_ENVELOPE_VERSION ? "unsupported-version" : "unsupported-protocol",
      protocol: null,
      manifest: null,
      complete: null,
      allPassed: null,
      counts: null,
      cases: [],
      reasons: read.reasons,
      ...verified,
    };
  }
  const cr = read.caseResults;
  if (!cr || cr.status === "unavailable") {
    return {
      available: false,
      status: "unavailable",
      protocol: cr?.protocol ?? null,
      manifest: cr?.manifest ?? null,
      complete: null,
      allPassed: null,
      counts: null,
      cases: [],
      reasons: cr?.reasons?.length ? cr.reasons : ["case-details-unavailable"],
      ...verified,
    };
  }
  let names = null;
  let orderedIds = null;
  if (manifest !== undefined && manifest !== null) {
    try {
      const frozen = freezeCaseManifest(manifest);
      if (
        cr.manifest &&
        frozen.hash === cr.manifest.hash &&
        frozen.version === cr.manifest.version &&
        frozen.protocol === cr.manifest.protocol
      ) {
        names = new Map(frozen.cases.map((entry) => [entry.id, entry.name]));
        orderedIds = frozen.cases.map((entry) => entry.id);
      }
    } catch {
      names = null;
    }
  }
  const byId = new Map(cr.cases.map((entry) => [entry.id, entry]));
  const orderedCases = orderedIds
    ? orderedIds.map((id) => byId.get(id)).filter(Boolean)
    : cr.cases;
  const cases = orderedCases.map((entry) => {
    const name = names?.get(entry.id);
    return {
      id: entry.id,
      ...(entry.parentId ? { parentId: entry.parentId } : {}),
      outcome: entry.outcome,
      ...(entry.durationMs !== undefined ? { durationMs: entry.durationMs } : {}),
      ...(entry.reason ? { reason: entry.reason } : {}),
      ...(typeof name === "string" && name.length > 0 ? { displayName: name } : {}),
    };
  });
  return {
    available: true,
    status: cr.status,
    protocol: cr.protocol,
    manifest: cr.manifest,
    complete: cr.complete,
    allPassed: cr.allPassed,
    counts: safeCounts(cr.counts),
    cases,
    reasons: cr.reasons,
    ...verified,
  };
}

function protocolDescriptor(record) {
  const read = readEvidenceEnvelope(record);
  if (!read.present || !read.supported) {
    return {
      version: read.version,
      protocol: read.protocol,
      caseProtocol: null,
      manifestVersion: null,
      manifestHash: null,
      manifestProtocol: null,
      captureVersion: null,
      skillsOnlyManifestId: null,
      skillsOnlyManifestDigest: null,
      skillsOnlyManifestVersion: null,
    };
  }
  const envelope = read.envelope;
  const cr = read.caseResults ?? {};
  const skills = isPlainObject(envelope.skillsOnly) && isPlainObject(envelope.skillsOnly.manifest)
    ? envelope.skillsOnly.manifest
    : null;
  return {
    version: envelope.version ?? null,
    protocol: envelope.protocol ?? null,
    caseProtocol: cr.protocol ?? null,
    manifestVersion: cr.manifest?.version ?? null,
    manifestHash: cr.manifest?.hash ?? null,
    manifestProtocol: cr.manifest?.protocol ?? null,
    captureVersion: isPlainObject(envelope.capture) ? (envelope.capture.captureVersion ?? null) : null,
    skillsOnlyManifestId: skills?.id ?? null,
    skillsOnlyManifestDigest: skills?.digest ?? null,
    skillsOnlyManifestVersion: skills?.version ?? null,
  };
}

/**
 * Compare the evidence/case protocols of two cells. Readers use this to avoid
 * silently pooling cells collected under different protocols or manifests.
 */
export function evidenceProtocolCompatibility(a, b) {
  const left = protocolDescriptor(a);
  const right = protocolDescriptor(b);
  const fields = [
    ["version", "version"],
    ["protocol", "protocol"],
    ["caseResults.protocol", "caseProtocol"],
    ["caseResults.manifest.version", "manifestVersion"],
    ["caseResults.manifest.hash", "manifestHash"],
    ["caseResults.manifest.protocol", "manifestProtocol"],
    ["capture.captureVersion", "captureVersion"],
    ["skillsOnly.manifest.id", "skillsOnlyManifestId"],
    ["skillsOnly.manifest.digest", "skillsOnlyManifestDigest"],
    ["skillsOnly.manifest.version", "skillsOnlyManifestVersion"],
  ];
  const mismatches = [];
  for (const [field, key] of fields) {
    if (left[key] !== right[key]) {
      mismatches.push({ field, left: left[key], right: right[key] });
    }
  }
  return { compatible: mismatches.length === 0, mismatches };
}
