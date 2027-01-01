// Trusted structured case results: frozen required-case manifests with
// per-case check commands and supervisor-owned outcome collection. Outcomes are
// derived independently from each case check's process exit (or timeout/signal/
// cancellation) as reported by the runner-supplied isolated callback. Candidate
// stdout, TAP-like text and any candidate-writable file or environment variable
// are never a scoring source. Display names live only in the trusted manifest
// and are never copied into envelope fields.

import crypto from "node:crypto";

export const CASE_MANIFEST_PROTOCOL = "grader-case-manifest-v1";
export const GRADER_CASE_REPORT_PROTOCOL = "grader-case-report-v1";
export const CASE_REPORT_MAX_BYTES = 64 * 1024;
export const CASE_COMMAND_MAX_BYTES = 16 * 1024;
export const CASE_OUTCOMES = Object.freeze([
  "passed",
  "failed",
  "skipped",
  "todo",
  "cancelled",
  "missing",
]);
const CASE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SAFE_REASON_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const LABEL_CONTROL_RE = /[\u0000-\u001f\u007f]/;

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function sha256(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

export function canonicalJson(value) {
  if (value === undefined) return "null";
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  return `{${Object.keys(value)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
    .join(",")}}`;
}

function freezeDeep(value) {
  if (Array.isArray(value)) {
    value.forEach(freezeDeep);
    return Object.freeze(value);
  }
  if (isPlainObject(value)) {
    Object.values(value).forEach(freezeDeep);
    return Object.freeze(value);
  }
  return value;
}

function normalizeManifestCase(entry) {
  if (!isPlainObject(entry)) throw new Error("caseManifest entries must be objects");
  if (typeof entry.id !== "string" || !CASE_ID_RE.test(entry.id)) {
    throw new Error("caseManifest case id must be a bounded stable id");
  }
  const normalized = { id: entry.id };
  if (entry.parentId !== undefined) {
    if (typeof entry.parentId !== "string" || !CASE_ID_RE.test(entry.parentId)) {
      throw new Error(`caseManifest parentId for "${entry.id}" must be a bounded stable id`);
    }
    normalized.parentId = entry.parentId;
  }
  if (entry.name !== undefined) {
    if (
      typeof entry.name !== "string" ||
      entry.name.trim().length === 0 ||
      entry.name.length > 120 ||
      LABEL_CONTROL_RE.test(entry.name)
    ) {
      throw new Error(`caseManifest name for "${entry.id}" must be a bounded printable string`);
    }
    normalized.name = entry.name;
  }
  if (typeof entry.command !== "string" || entry.command.trim().length === 0 || entry.command.includes("\0")) {
    throw new Error(`caseManifest case "${entry.id}" requires a command string without NUL`);
  }
  if (Buffer.byteLength(entry.command, "utf8") > CASE_COMMAND_MAX_BYTES) {
    throw new Error(`caseManifest command for "${entry.id}" is oversized`);
  }
  normalized.command = entry.command;
  if (entry.expectExit !== undefined) {
    if (!Number.isInteger(entry.expectExit) || entry.expectExit < 0 || entry.expectExit > 255) {
      throw new Error(`caseManifest expectExit for "${entry.id}" must be an integer between 0 and 255`);
    }
    normalized.expectExit = entry.expectExit;
  }
  return normalized;
}

function normalizeManifestCases(rawCases) {
  if (!Array.isArray(rawCases) || rawCases.length === 0) {
    throw new Error("caseManifest requires a non-empty ordered cases array");
  }
  const normalized = [];
  const seen = new Set();
  for (const entry of rawCases) {
    const item = normalizeManifestCase(entry);
    if (seen.has(item.id)) throw new Error(`caseManifest duplicate case id "${item.id}"`);
    seen.add(item.id);
    normalized.push(item);
  }
  for (const entry of normalized) {
    if (entry.parentId === entry.id) {
      throw new Error(`caseManifest case "${entry.id}" cannot parent itself`);
    }
    if (entry.parentId !== undefined && !seen.has(entry.parentId)) {
      throw new Error(`caseManifest case "${entry.id}" references unknown parentId`);
    }
  }
  return normalized;
}

function manifestHash(protocol, version, cases) {
  return sha256(canonicalJson({ protocol, version, cases }));
}

/**
 * Validate and freeze the ordered required-case manifest before dispatch.
 * Each case carries its own trusted check command (and optional expectExit).
 * Returns a deterministic version/hash plus the trusted cases (including
 * display names, which callers must keep out of published envelope fields).
 */
export function freezeCaseManifest(raw) {
  if (!isPlainObject(raw)) throw new Error("caseManifest must be an object");
  if (!Number.isInteger(raw.version) || raw.version < 1) {
    throw new Error("caseManifest version must be a positive integer");
  }
  const normalized = normalizeManifestCases(raw.cases);
  const body = { protocol: CASE_MANIFEST_PROTOCOL, version: raw.version, cases: normalized };
  if (Buffer.byteLength(canonicalJson(body), "utf8") > CASE_REPORT_MAX_BYTES) {
    throw new Error("caseManifest is oversized");
  }
  const hash = manifestHash(CASE_MANIFEST_PROTOCOL, raw.version, normalized);
  return freezeDeep({
    protocol: CASE_MANIFEST_PROTOCOL,
    version: raw.version,
    hash,
    caseCount: normalized.length,
    cases: normalized,
  });
}

export function manifestSummary(manifest) {
  if (!manifest || typeof manifest !== "object") return null;
  return {
    protocol: manifest.protocol,
    version: manifest.version,
    hash: manifest.hash,
    caseCount: manifest.caseCount,
  };
}

export function unavailableCaseResults() {
  return {
    status: "unavailable",
    protocol: null,
    manifest: null,
    complete: null,
    allPassed: null,
    counts: null,
    cases: [],
    reasons: ["case-details-unavailable"],
  };
}

function boundedReason(reason) {
  return typeof reason === "string" && SAFE_REASON_RE.test(reason) ? reason : null;
}

function invalidReport(manifest, reason) {
  return {
    status: "invalid",
    protocol: GRADER_CASE_REPORT_PROTOCOL,
    manifest: manifestSummary(manifest),
    complete: false,
    allPassed: false,
    counts: null,
    cases: [],
    reasons: [boundedReason(reason) ?? "case-report-malformed"],
  };
}

function countsFromMatrix(cases) {
  const counts = { total: cases.length, passed: 0, failed: 0, skipped: 0, todo: 0, cancelled: 0, missing: 0 };
  for (const entry of cases) {
    if (Object.hasOwn(counts, entry.outcome)) counts[entry.outcome] += 1;
  }
  return counts;
}

function verifyFrozenManifest(manifest) {
  if (!isPlainObject(manifest)) return { ok: false, reason: "case-report-malformed" };
  if (manifest.protocol !== CASE_MANIFEST_PROTOCOL) return { ok: false, reason: "case-report-protocol-mismatch" };
  if (!Number.isInteger(manifest.version) || manifest.version < 1) {
    return { ok: false, reason: "case-report-manifest-drift" };
  }
  if (!Array.isArray(manifest.cases) || manifest.cases.length === 0) {
    return { ok: false, reason: "case-report-malformed" };
  }
  let cases;
  try {
    cases = normalizeManifestCases(manifest.cases);
  } catch {
    return { ok: false, reason: "case-report-manifest-drift" };
  }
  if (manifest.caseCount !== cases.length) return { ok: false, reason: "case-report-manifest-drift" };
  if (manifest.hash !== manifestHash(CASE_MANIFEST_PROTOCOL, manifest.version, cases)) {
    return { ok: false, reason: "case-report-manifest-drift" };
  }
  return { ok: true, cases };
}

function observationOutcome(manifestCase, observation) {
  const timedOut = observation.timedOut === true;
  const hasError = typeof observation.error === "string" && observation.error.length > 0;
  const signal = typeof observation.signal === "string" && observation.signal.length > 0;
  const cancelled = observation.cancelled === true;
  if (cancelled) return { outcome: "cancelled", reason: "check-cancelled" };
  if (timedOut) return { outcome: "failed", reason: "check-timed-out" };
  if (hasError) return { outcome: "failed", reason: "check-failed-to-start" };
  if (signal) return { outcome: "failed", reason: "check-signaled" };
  const expectedExit = manifestCase.expectExit ?? 0;
  if (observation.exitCode === expectedExit) return { outcome: "passed" };
  return { outcome: "failed", reason: "check-failed" };
}

/**
 * Validate supervisor-observed per-case process results against a frozen
 * manifest and derive the sanitized case matrix. Duplicate/unknown IDs,
 * malformed/oversized payloads, manifest drift and contradictory process
 * fields fail closed; missing cases cannot pass.
 */
export function evaluateCaseOutcomes({
  manifest,
  observations = [],
  present = true,
  oversized = false,
  complete = true,
} = {}) {
  if (!manifest || typeof manifest !== "object" || !Array.isArray(manifest.cases) || typeof manifest.hash !== "string") {
    throw new Error("evaluateCaseOutcomes requires a frozen case manifest");
  }
  if (oversized) return invalidReport(manifest, "case-report-oversized");
  if (!present) return invalidReport(manifest, "case-report-missing");
  const verified = verifyFrozenManifest(manifest);
  if (!verified.ok) return invalidReport(manifest, verified.reason);
  if (!Array.isArray(observations)) return invalidReport(manifest, "case-report-malformed");
  let payloadBytes;
  try {
    payloadBytes = Buffer.byteLength(JSON.stringify(observations), "utf8");
  } catch {
    return invalidReport(manifest, "case-report-malformed");
  }
  if (payloadBytes > CASE_REPORT_MAX_BYTES) return invalidReport(manifest, "case-report-oversized");

  const manifestById = new Map(verified.cases.map((entry) => [entry.id, entry]));
  const observed = new Map();

  for (const observation of observations) {
    if (!isPlainObject(observation)) return invalidReport(manifest, "case-report-malformed");
    const { id } = observation;
    if (typeof id !== "string" || !CASE_ID_RE.test(id)) return invalidReport(manifest, "case-report-malformed");
    if (observed.has(id)) return invalidReport(manifest, "case-report-duplicate-id");
    const manifestCase = manifestById.get(id);
    if (!manifestCase) return invalidReport(manifest, "case-report-unknown-id");

    const exitCode = observation.exitCode === undefined ? null : observation.exitCode;
    if (exitCode !== null && (!Number.isInteger(exitCode) || exitCode < 0 || exitCode > 255)) {
      return invalidReport(manifest, "case-report-malformed");
    }
    if (
      observation.signal !== undefined &&
      observation.signal !== null &&
      (typeof observation.signal !== "string" || observation.signal.length === 0 || observation.signal.length > 40)
    ) {
      return invalidReport(manifest, "case-report-malformed");
    }
    if (observation.timedOut !== undefined && typeof observation.timedOut !== "boolean") {
      return invalidReport(manifest, "case-report-malformed");
    }
    if (observation.error !== undefined && observation.error !== null && typeof observation.error !== "string") {
      return invalidReport(manifest, "case-report-malformed");
    }
    if (observation.cancelled !== undefined && typeof observation.cancelled !== "boolean") {
      return invalidReport(manifest, "case-report-malformed");
    }
    if (
      observation.durationMs !== undefined &&
      (typeof observation.durationMs !== "number" || !Number.isFinite(observation.durationMs) || observation.durationMs < 0)
    ) {
      return invalidReport(manifest, "case-report-malformed");
    }

    const timedOut = observation.timedOut === true;
    const hasError = typeof observation.error === "string" && observation.error.length > 0;
    const hasSignal = typeof observation.signal === "string" && observation.signal.length > 0;
    const cancelled = observation.cancelled === true;
    if (exitCode === 0 && (timedOut || hasError || hasSignal || cancelled)) {
      return invalidReport(manifest, "case-report-exit-contradiction");
    }
    if (!timedOut && !hasError && !hasSignal && !cancelled && exitCode === null) {
      return invalidReport(manifest, "case-report-malformed");
    }

    const derived = observationOutcome(manifestCase, observation);
    const entry = { id, outcome: derived.outcome };
    if (observation.durationMs !== undefined) entry.durationMs = Math.round(observation.durationMs);
    if (derived.reason !== undefined) entry.reason = derived.reason;
    observed.set(id, entry);
  }

  const cases = verified.cases.map((manifestCase) => {
    const seen = observed.get(manifestCase.id);
    return {
      id: manifestCase.id,
      ...(manifestCase.parentId ? { parentId: manifestCase.parentId } : {}),
      outcome: seen ? seen.outcome : "missing",
      ...(seen && seen.durationMs !== undefined ? { durationMs: seen.durationMs } : {}),
      ...(seen && seen.reason !== undefined ? { reason: seen.reason } : {}),
    };
  });
  const counts = countsFromMatrix(cases);
  const status = complete ? "complete" : "partial";
  const allPassed = status === "complete" && counts.passed === manifest.caseCount;

  return {
    status,
    protocol: GRADER_CASE_REPORT_PROTOCOL,
    manifest: manifestSummary(manifest),
    complete: status === "complete",
    allPassed,
    counts,
    cases,
    reasons: status === "partial" ? ["case-report-incomplete"] : [],
  };
}

/**
 * Run every frozen manifest case command through the supplied isolated
 * runner callback and derive outcomes from process observation only. The
 * callback is expected to execute via the runner's isolation boundary; this
 * module never executes host commands itself and never reads a report file or
 * candidate environment variable.
 */
export async function collectCaseResults({ manifest, runCase, signal = null } = {}) {
  if (!manifest || typeof manifest !== "object" || !Array.isArray(manifest.cases) || typeof manifest.hash !== "string") {
    throw new Error("collectCaseResults requires a frozen case manifest");
  }
  if (typeof runCase !== "function") {
    throw new Error("collectCaseResults requires an isolated runCase callback");
  }
  const verified = verifyFrozenManifest(manifest);
  if (!verified.ok) return invalidReport(manifest, verified.reason);

  const observations = [];
  let complete = true;
  for (let index = 0; index < verified.cases.length; index++) {
    if (signal?.aborted) {
      complete = false;
      break;
    }
    const entry = verified.cases[index];
    const started = process.hrtime.bigint();
    let result;
    try {
      result = await runCase(entry.command, {
        id: entry.id,
        ...(entry.parentId ? { parentId: entry.parentId } : {}),
        ...(entry.expectExit !== undefined ? { expectExit: entry.expectExit } : {}),
        index,
      });
    } catch (err) {
      result = {
        error: err instanceof Error && err.message ? err.message : "check-callback-failed",
        exitCode: null,
      };
    }
    const durationMs = Math.round(Number(process.hrtime.bigint() - started) / 1e6);
    if (!isPlainObject(result)) return invalidReport(manifest, "case-report-malformed");
    observations.push({
      id: entry.id,
      exitCode: result.exitCode === undefined ? null : result.exitCode,
      signal: result.signal ?? null,
      timedOut: result.timedOut === true,
      error: typeof result.error === "string" && result.error.length > 0 ? result.error : null,
      cancelled: result.cancelled === true,
      durationMs,
    });
  }
  return evaluateCaseOutcomes({ manifest, observations, complete });
}
