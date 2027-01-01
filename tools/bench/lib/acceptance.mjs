// Shared fail-closed cell acceptance classification. Only a clean runner with an
// assessed passing check (and no failed oracle) is accepted. Runner failures,
// blocked gates, ungraded checks, stale statuses, and malformed metadata never
// win; legacy overallPassed/check.passed records remain compatible where safe.

const RUNNER_STATUSES = new Set(["completed", "timeout", "nonzero-exit", "signal", "spawn-error", "malformed-capture"]);
const UNGRADED_STATUSES = new Set(["not-assessed", "not_assessed", "notassessed", "ungraded"]);
const ACCEPTED_STATUSES = new Set(["accepted", "pass", "passed", "ok", "success"]);
const FAILED_STATUSES = new Set(["failed", "fail", "error", "errored"]);
const TIMEOUT_STATUSES = new Set(["timeout", "timed-out"]);
const KNOWN_STATUSES = new Set([...ACCEPTED_STATUSES, ...FAILED_STATUSES, ...TIMEOUT_STATUSES, ...UNGRADED_STATUSES, "blocked", "unknown", "unrun"]);

const normalized = (value) => (typeof value === "string" ? value.trim().toLowerCase() || null : null);
const isRecord = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const hasOwn = (value, key) => isRecord(value) && Object.prototype.hasOwnProperty.call(value, key);
const wrongType = (value, type) => value !== undefined && value !== null && typeof value !== type;

export function classifyRunnerExecution({ timedOut, exitCode, signal, spawnError, parseError, parseTruncated } = {}) {
  if (timedOut === true) return "timeout";
  if (wrongType(timedOut, "boolean")) return "malformed-capture";
  if (spawnError !== undefined && spawnError !== null && spawnError !== false && spawnError !== "") return "spawn-error";
  if (signal !== undefined && signal !== null && signal !== "") {
    if (typeof signal !== "string") return "malformed-capture";
    if (signal.trim() !== "") return "signal";
  }
  if (exitCode !== undefined && exitCode !== null) {
    if (typeof exitCode !== "number" || !Number.isFinite(exitCode)) return "malformed-capture";
    if (exitCode !== 0) return "nonzero-exit";
  }
  if (parseError || parseTruncated === true || wrongType(parseTruncated, "boolean")) return "malformed-capture";
  return "completed";
}

export function runnerStatusFromRecord(cell) {
  // Actual failure evidence always overrides an explicit "completed" or other status.
  const actual = classifyRunnerExecution(cell ?? {});
  if (actual !== "completed") return actual;
  if (!hasOwn(cell, "runnerStatus") || cell.runnerStatus === undefined || cell.runnerStatus === null) return "completed";
  const explicit = normalized(cell.runnerStatus);
  return explicit && RUNNER_STATUSES.has(explicit) ? explicit : "malformed-capture";
}

// The single outcome builder used by every decision branch.
function makeOutcome({ status, runnerStatus = "completed", checkPassed = null, oraclePassed = null, assessed = false, ungraded = false, reasons = [] } = {}) {
  const accepted = status === "accepted";
  const passed = accepted ? true : status === "unknown" ? null : false;
  const checkStatus = ungraded ? "not-assessed" : checkPassed === null ? "unknown" : checkPassed ? "passed" : "failed";
  return {
    status, accepted, passed, assessed: accepted ? true : Boolean(assessed),
    runnerStatus: RUNNER_STATUSES.has(runnerStatus) ? runnerStatus : "malformed-capture",
    checkPassed, oraclePassed, checkStatus,
    reasons: [...new Set(reasons.filter((reason) => typeof reason === "string" && reason.length > 0))],
  };
}

export function evaluateCellOutcome({
  runnerStatus = "completed", check = null, oracleCheck = null, blocked = false, blockedMalformed = false,
  explicitStatus = null, hasOverallPassed = false, overallPassed, recordUngraded = false, recordMalformed = false,
} = {}) {
  const explicit = normalized(explicitStatus);
  const explicitBad = wrongType(explicitStatus, "string") || Boolean(explicit && !KNOWN_STATUSES.has(explicit));
  const explicitFailed = Boolean(explicit && FAILED_STATUSES.has(explicit));
  const explicitAccepted = Boolean(explicit && ACCEPTED_STATUSES.has(explicit));
  const explicitUngraded = Boolean(explicit && UNGRADED_STATUSES.has(explicit));
  let runner = RUNNER_STATUSES.has(runnerStatus) ? runnerStatus : "malformed-capture";
  if (runner === "completed" && TIMEOUT_STATUSES.has(explicit)) runner = "timeout";
  const c = isRecord(check) ? check : null;
  const checkStatus = c ? normalized(c.status) : null;
  const checkBad =
    (check !== null && check !== undefined && !c) ||
    Boolean(c && (
      wrongType(c.passed, "boolean") || wrongType(c.assessed, "boolean") || wrongType(c.graded, "boolean") ||
      wrongType(c.blocked, "boolean") || wrongType(c.status, "string") || (checkStatus && !KNOWN_STATUSES.has(checkStatus)) ||
      (hasOwn(c, "passed") && c.passed === null && c.assessed !== false && !(checkStatus && UNGRADED_STATUSES.has(checkStatus)))
    ));
  const oraclePresent = oracleCheck !== null && oracleCheck !== undefined;
  const o = isRecord(oracleCheck) ? oracleCheck : null;
  const nestedOracleBad = (value) => {
    if (value === null || value === undefined) return false;
    if (!isRecord(value)) return true;
    return hasOwn(value, "passed") && typeof value.passed !== "boolean";
  };
  const oracleBad = oraclePresent && (
    !o ||
    typeof o.passed !== "boolean" ||
    nestedOracleBad(o.command) ||
    nestedOracleBad(o.quality)
  );
  const oraclePassed = o && typeof o.passed === "boolean" ? o.passed : null;
  const nestedOraclePassed = (value) => (isRecord(value) && typeof value.passed === "boolean" ? value.passed : null);
  const oracleCommandFailed = o ? nestedOraclePassed(o.command) === false : false;
  const oracleQualityFailed = o ? nestedOraclePassed(o.quality) === false : false;
  const oracleFailed = oraclePassed === false || oracleCommandFailed || oracleQualityFailed;
  const overallBad = hasOverallPassed && overallPassed !== undefined && overallPassed !== null && typeof overallPassed !== "boolean";
  const ungraded =
    recordUngraded || explicitUngraded ||
    Boolean(c && (c.assessed === false || c.graded === false)) ||
    Boolean(checkStatus && UNGRADED_STATUSES.has(checkStatus));
  const checkPassed = ungraded ? null : c && typeof c.passed === "boolean" ? c.passed : null;
  const assessed = Boolean(
    (c && c.assessed === true) || checkPassed !== null || oraclePassed !== null ||
    (hasOverallPassed && !overallBad) || explicitAccepted || explicitFailed,
  );
  const checkFailed = Boolean(c && (checkPassed === false || (checkStatus && FAILED_STATUSES.has(checkStatus))));
  const checkBlocked = Boolean(c && checkStatus === "blocked");
  const checkTimeout = Boolean(c && checkStatus && TIMEOUT_STATUSES.has(checkStatus));
  const checkUnknown = Boolean(c && checkStatus === "unknown");
  const checkUnrun = Boolean(c && checkStatus === "unrun");
  const malformed = [];
  if (recordMalformed) malformed.push("malformed-cell");
  if (blockedMalformed) malformed.push("malformed-blocked");
  if (explicitBad) malformed.push("malformed-explicit-status");
  if (checkBad) malformed.push("malformed-check");
  if (oracleBad) malformed.push("malformed-oracle-check");
  if (overallBad) malformed.push("malformed-overall-passed");
  const base = { runnerStatus: runner, checkPassed, oraclePassed, assessed, ungraded };
  if (explicit === "unrun" || checkUnrun) return makeOutcome({ ...base, status: "unrun", assessed: false, reasons: ["unrun"] });
  if (blocked === true || explicit === "blocked" || (c && c.blocked === true) || checkBlocked) return makeOutcome({ ...base, status: "blocked", reasons: ["blocked"] });
  if (runner !== "completed") return makeOutcome({ ...base, status: runner === "timeout" ? "timeout" : "failed", reasons: [`runner-${runner}`] });
  if (checkTimeout) return makeOutcome({ ...base, status: "timeout", reasons: ["check-timeout"] });
  if (malformed.length > 0) return makeOutcome({ ...base, status: "unknown", assessed: false, reasons: malformed });
  if (oracleFailed) {
    const reasons = ["oracle-failed"];
    if (oracleCommandFailed) reasons.push("oracle-command-failed");
    if (oracleQualityFailed) reasons.push("oracle-quality-failed");
    if (checkPassed === false) reasons.push("check-failed");
    if (ungraded) reasons.push("check-not-assessed");
    return makeOutcome({ ...base, status: "failed", reasons });
  }
  if (ungraded) return makeOutcome({ ...base, status: "unknown", assessed: false, reasons: ["check-not-assessed"] });
  if (checkFailed || explicitFailed) {
    const reasons = [];
    if (checkFailed) reasons.push("check-failed");
    if (explicitFailed) reasons.push("explicit-failed");
    return makeOutcome({ ...base, status: "failed", reasons });
  }
  if (checkUnknown || explicit === "unknown") {
    return makeOutcome({ ...base, status: "unknown", assessed: false, reasons: [explicit === "unknown" ? "explicit-unknown" : "check-status-unknown"] });
  }
  if (hasOverallPassed) {
    if (overallPassed === true) return makeOutcome({ ...base, status: "accepted", assessed: true });
    if (overallPassed === false) return makeOutcome({ ...base, status: "failed", reasons: ["overall-failed"] });
    return makeOutcome({ ...base, status: "unknown", reasons: ["overall-unknown"] });
  }
  if (explicitAccepted) return makeOutcome({ ...base, status: "accepted", assessed: true });
  if (checkPassed === true) return makeOutcome({ ...base, status: "accepted", assessed: true });
  return makeOutcome({ ...base, status: "unknown", reasons: ["not-assessed"] });
}

export function evaluateCellAcceptance(cell) {
  if (!isRecord(cell)) return makeOutcome({ status: "unknown", reasons: ["missing-cell"] });
  const explicit = [cell.status, cell.outcome, cell.check?.status].find((value) => value !== undefined && value !== null);
  const badRecordField = (key) => hasOwn(cell, key) && wrongType(cell[key], "boolean");
  return evaluateCellOutcome({
    runnerStatus: runnerStatusFromRecord(cell), check: cell.check, oracleCheck: cell.oracleCheck,
    blocked: cell.blocked === true, blockedMalformed: badRecordField("blocked"), explicitStatus: explicit,
    hasOverallPassed: hasOwn(cell, "overallPassed"), overallPassed: cell.overallPassed,
    recordUngraded: cell.assessed === false || cell.graded === false || cell.ungraded === true,
    recordMalformed: badRecordField("assessed") || badRecordField("graded") || badRecordField("ungraded"),
  });
}
