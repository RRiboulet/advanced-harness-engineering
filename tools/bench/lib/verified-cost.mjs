// Offline BENCH-03 cost per accepted, verified change.
//
// Public API:
//
//   summarizeVerifiedCost(cells, ready)
//
// `cells` is an array of existing bench cell result records (the JSON files
// under tools/bench/results/<state>/<encoded-model>/<task>.json). It may also
// include stop records (`kind: "model-stop" | "budget-stop"`) with `unrunCells`,
// or synthetic entries marked `unrun: true` / `status: "unrun"`. To stop entries
// are read-only inputs: every failure, timeout, blocked, unknown, and unrun cell
// is retained in the report.
//
// `ready` is the veto-first readiness verdict from Wave 3 R5. Only an
// affirmative, unambiguous pass enables ranking:
//   - boolean `true`
//   - `{ ready: true }`, `{ passed: true }`, etc. with no failing gate and no
//     non-empty `vetoes`/`veto` array
//   - an affirmative `status`/`verdict` (`ready`, `pass`, `passed`, `ok`)
// Everything else (false, null, undefined, unknown shapes, non-empty vetoes,
// any failing gate, or an explicit not-ready status) fails closed: readiness is
// `passed: false`, `ranking` is `null`, and ranking reasons are recorded.
// Metrics for accepted verified changes are still reported so humans can see
// evidence; nothing is ranked or turned into an efficiency verdict.
//
// Returns `{ schemaVersion, kind, offlineOnly, acceptanceFirst, readiness,
// acceptance, cells, failures, timeouts, blocked, unknownCells, unrunCells,
// stops, perAcceptedVerifiedChange, metrics, protocols, protocol, revisions,
// models, hostLoad, versions, protocolMismatches, limitations, ranking,
// rankingSuppressed, rankingReasons }`. `metrics` aliases
// `perAcceptedVerifiedChange`. Keys are inserted acceptance-first:
//   readiness -> acceptance -> per-cell acceptance/verification status ->
//   perAcceptedVerifiedChange metrics -> metadata (protocol, revisions, models,
//   host load, versions) -> limitations -> ranking.
//
// Per-change metrics include only cells that are:
//   1. accepted (overall/check/oracle acceptance, not timeout/blocked), and
//   2. verified (captured parent/worker model accounting verified matching, plus
//      any explicit verification marker not failed).
// Mixed, missing, unknown, or legacy-missing model cells are flagged and
// excluded from same-model comparisons and per-change metrics. Missing cost or
// token fields stay `unknown` (null with an unknown count), never zero. Cached
// tokens and cache-write tokens are reported separately from fresh tokens.
//
// Ranking is emitted only when readiness passed AND the cells are not a partial
// pilot (no unrun cells, no uneven arm task coverage), have no post-hoc task or
// check protocol mismatches, and form a group of at least two arms with the
// same verified model identity and fully known cost per accepted verified
// change. Models are never ranked against each other. Ranking is informational
// only and conveys no release approval, default promotion, or live-spend
// authority.
//
// The function is pure and offline: it reads no files, spawns no processes, and
// makes no network or provider calls. `summarize.mjs` calls it with
// `ready: null` because the CLI has no readiness input, so CLI reports
// deliberately omit ranking.

import { evaluateModelVerification, totalUsageSignal } from "./events.mjs";
import { evaluateCellAcceptance } from "./acceptance.mjs";

const METRIC_KEYS = [
  "wallS",
  "freshTokens",
  "cachedTokens",
  "cacheWriteTokens",
  "outputTokens",
  "totalTokens",
  "cost",
  "parentTokens",
  "workerTokens",
  "parentCost",
  "workerCost",
  "parentToolCalls",
  "workerToolCalls",
  "workerLaunches",
  "toolCalls",
  "humanInterventions",
  "rework",
];

const READY_STATUSES = new Set(["ready", "pass", "passed", "ok", "approved", "clear"]);
const NOT_READY_STATUSES = new Set(["not-ready", "not_ready", "notready", "fail", "failed", "blocked", "veto", "vetoed", "unknown"]);
const PASS_STATUSES = new Set(["passed", "pass", "verified", "ok"]);

function finiteNumber(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function firstNumber(...values) {
  for (const value of values) {
    const num = finiteNumber(value);
    if (num !== null) return num;
  }
  return null;
}

function stableStringify(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(",")}}`;
}

function uniqueStrings(values) {
  const result = [];
  for (const value of values) {
    if (typeof value === "string" && value && !result.includes(value)) result.push(value);
  }
  return result;
}

function numericStats(values, totalCount) {
  const sorted = values.filter((value) => typeof value === "number" && Number.isFinite(value)).sort((a, b) => a - b);
  const known = sorted.length;
  const unknown = Math.max(0, totalCount - known);
  if (known === 0) return { total: totalCount, count: 0, known: 0, unknown, median: null, p95: null };
  const median =
    sorted.length % 2 ? sorted[(sorted.length - 1) / 2] : (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2;
  const p95Index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(0.95 * sorted.length) - 1));
  return {
    total: totalCount,
    count: known,
    known,
    unknown,
    median,
    p95: sorted[p95Index],
  };
}

function evaluateReadiness(ready) {
  if (ready === true) return { passed: true, status: "ready", reasons: [], source: "boolean" };
  if (ready === false) return { passed: false, status: "not-ready", reasons: ["readiness-false"], source: "boolean" };
  if (ready === null || ready === undefined) {
    return { passed: false, status: "unknown", reasons: ["readiness-missing"], source: "missing" };
  }
  if (typeof ready === "string") {
    const normalized = ready.trim().toLowerCase();
    if (READY_STATUSES.has(normalized)) return { passed: true, status: "ready", reasons: [], source: "string", value: ready };
    return { passed: false, status: "not-ready", reasons: [`readiness-${normalized || "empty"}`], source: "string", value: ready };
  }
  if (typeof ready !== "object" || Array.isArray(ready)) {
    return { passed: false, status: "unknown", reasons: ["unrecognized-readiness-verdict"], source: "unknown" };
  }

  const reasons = [];
  const addReason = (reason) => {
    if (!reasons.includes(reason)) reasons.push(reason);
  };

  const vetoes = Array.isArray(ready.vetoes) ? ready.vetoes : Array.isArray(ready.veto) ? ready.veto : null;
  if (vetoes && vetoes.length > 0) addReason(`readiness-vetoes-nonempty:${vetoes.length}`);
  if (ready.vetoed === true || ready.hasVetoes === true) addReason("readiness-vetoed");

  if (Array.isArray(ready.gates)) {
    ready.gates.forEach((gate, index) => {
      if (!gate || typeof gate !== "object") return;
      const name = typeof gate.name === "string" ? gate.name : `gate-${index + 1}`;
      const gateStatus = typeof gate.status === "string" ? gate.status.trim().toLowerCase() : null;
      const gateVerdict = typeof gate.verdict === "string" ? gate.verdict.trim().toLowerCase() : null;
      if (
        gate.passed === false ||
        gate.ready === false ||
        gate.veto === true ||
        (gateStatus && NOT_READY_STATUSES.has(gateStatus)) ||
        (gateVerdict && NOT_READY_STATUSES.has(gateVerdict))
      ) {
        addReason(`gate-failed:${name}`);
      }
    });
  } else if (ready.gates && typeof ready.gates === "object") {
    for (const [name, gate] of Object.entries(ready.gates)) {
      if (!gate || typeof gate !== "object") continue;
      const gateStatus = typeof gate.status === "string" ? gate.status.trim().toLowerCase() : null;
      const gateVerdict = typeof gate.verdict === "string" ? gate.verdict.trim().toLowerCase() : null;
      if (
        gate.passed === false ||
        gate.ready === false ||
        gate.veto === true ||
        (gateStatus && NOT_READY_STATUSES.has(gateStatus)) ||
        (gateVerdict && NOT_READY_STATUSES.has(gateVerdict))
      ) {
        addReason(`gate-failed:${name}`);
      }
    }
  }

  const booleanSignals = [];
  for (const key of ["ready", "passed", "isReady", "ok", "approved"]) {
    if (typeof ready[key] === "boolean") {
      booleanSignals.push(ready[key]);
      if (ready[key] === false) addReason(`readiness-${key}-false`);
    }
  }

  let statusSignal = null;
  for (const key of ["status", "verdict", "result"]) {
    if (typeof ready[key] === "string") {
      const normalized = ready[key].trim().toLowerCase();
      if (READY_STATUSES.has(normalized)) statusSignal = true;
      else if (NOT_READY_STATUSES.has(normalized)) {
        statusSignal = false;
        addReason(`readiness-status-${normalized}`);
      }
    }
  }

  if (reasons.length > 0) {
    return { passed: false, status: "not-ready", reasons, source: "object" };
  }
  if (booleanSignals.length > 0 && booleanSignals.every((value) => value === true)) {
    return { passed: true, status: "ready", reasons: [], source: "object" };
  }
  if (statusSignal === true && booleanSignals.length === 0) {
    return { passed: true, status: "ready", reasons: [], source: "object" };
  }
  if (statusSignal === true && booleanSignals.includes(true)) {
    return { passed: true, status: "ready", reasons: [], source: "object" };
  }
  return { passed: false, status: "unknown", reasons: ["unrecognized-readiness-verdict"], source: "object" };
}

function armLabel(cell) {
  return (
    cell?.protocol?.arm ??
    cell?.arm ??
    cell?.cell?.arm ??
    cell?.cell?.state ??
    cell?.state ??
    "unknown"
  );
}

function categoryOf(cell) {
  return cell?.protocol?.category ?? cell?.category ?? cell?.cell?.category ?? "uncategorized";
}

function cellModelVerification(cell) {
  const protocolModel = cell?.protocol?.model ?? cell?.cell?.model ?? cell?.accounting?.protocolModel ?? null;
  return evaluateModelVerification(cell?.accounting, typeof protocolModel === "string" ? protocolModel : null);
}

function explicitVerification(cell) {
  if (cell?.verified === false) return { ok: false, reason: "explicit-verified-false" };
  const verification = cell?.verification;
  if (!verification || typeof verification !== "object") return { ok: true, reason: null };
  if (verification.passed === false || verification.verified === false || verification.ok === false) {
    return { ok: false, reason: "verification-failed" };
  }
  if (typeof verification.status === "string") {
    const normalized = verification.status.trim().toLowerCase();
    if (!PASS_STATUSES.has(normalized) && !READY_STATUSES.has(normalized)) {
      return { ok: false, reason: `verification-${normalized}` };
    }
  }
  return { ok: true, reason: null };
}

function isPlainRecord(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

const REVIEWED_ISOLATION = "bwrap-v1";
const WORKFLOW_ISOLATION = "bwrap-workflow-v1";
const SHA256_RE = /^[0-9a-f]{64}$/;

function reviewDigest(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function sha256Digest(value) {
  return typeof value === "string" && SHA256_RE.test(value) ? value : null;
}

// Workflow-native sandbox cells (`protocol.isolation="bwrap-workflow-v1"`)
// carry candidateIntegrity={candidateDigest,postCheckDigest} with matching
// valid SHA-256 digests and no finalReview. They need no separate review and
// are scored by the normal automated outcome path. Missing, malformed, or
// mismatched integrity, a conflicting finalReview, or an unknown isolation
// mode fails closed; raw record fields never invent independent approval.
function evaluateWorkflowIntegrity(cell, rawFinalReview) {
  const reasons = [];
  const addReason = (reason) => {
    if (!reasons.includes(reason)) reasons.push(reason);
  };
  if (rawFinalReview !== undefined && rawFinalReview !== null) addReason("final-review-conflict");

  const rawIntegrity = cell?.candidateIntegrity;
  const integrity = isPlainRecord(rawIntegrity) ? rawIntegrity : null;
  let candidateDigest = null;
  let postCheckDigest = null;
  if (rawIntegrity === undefined || rawIntegrity === null) {
    addReason("candidate-integrity-missing");
  } else if (!integrity) {
    addReason("candidate-integrity-malformed");
  } else {
    const rawCandidate = integrity.candidateDigest;
    const rawPostCheck = integrity.postCheckDigest;
    candidateDigest = sha256Digest(rawCandidate);
    postCheckDigest = sha256Digest(rawPostCheck);
    if (
      rawCandidate === undefined ||
      rawCandidate === null ||
      (typeof rawCandidate === "string" && rawCandidate.trim() === "")
    ) {
      addReason("candidate-digest-missing");
    } else if (candidateDigest === null) {
      addReason("candidate-digest-malformed");
    }
    if (
      rawPostCheck === undefined ||
      rawPostCheck === null ||
      (typeof rawPostCheck === "string" && rawPostCheck.trim() === "")
    ) {
      addReason("post-check-digest-missing");
    } else if (postCheckDigest === null) {
      addReason("post-check-digest-malformed");
    }
    if (candidateDigest !== null && postCheckDigest !== null && candidateDigest !== postCheckDigest) {
      addReason("candidate-integrity-mismatch");
    }
  }

  const metadataValid = reasons.length === 0;
  return {
    required: false,
    isolation: WORKFLOW_ISOLATION,
    workflowNative: true,
    status: metadataValid ? "not-required" : "invalid",
    pending: false,
    metadataValid,
    digestsStable: candidateDigest !== null && postCheckDigest !== null && candidateDigest === postCheckDigest,
    candidateDigest,
    postCheckDigest,
    externallyVerified: false,
    independentlyVerified: false,
    gatePassed: metadataValid,
    reasons: metadataValid ? [] : reasons,
  };
}

// Isolated-review cells (`--isolated-review`, protocol.isolation="bwrap-v1")
// require a final review bound to the exact stable final content. The cell
// record can only report the pre-review `pending` state; it can never prove an
// independent review itself, so cell-embedded status/approval claims are never
// treated as independent verification. Detached evidence from the external
// offline reviewer must be integrated separately.
export function evaluateCellReview(cell) {
  const protocol = isPlainRecord(cell?.protocol) ? cell.protocol : {};
  const rawIsolation = protocol.isolation;
  const isolation =
    typeof rawIsolation === "string" && rawIsolation.trim().length > 0 ? rawIsolation.trim() : null;
  const rawFinalReview = cell?.finalReview;
  const finalReview = isPlainRecord(rawFinalReview) ? rawFinalReview : null;
  if (rawIsolation === WORKFLOW_ISOLATION) return evaluateWorkflowIntegrity(cell, rawFinalReview);
  const reviewRequired = isolation !== null || finalReview?.required === true;

  if (!reviewRequired) {
    return {
      required: false,
      isolation: null,
      status: "not-required",
      pending: false,
      metadataValid: true,
      digestsStable: null,
      candidateDigest: null,
      postCheckDigest: null,
      externallyVerified: false,
      independentlyVerified: false,
      gatePassed: true,
      reasons: [],
    };
  }

  const reasons = [];
  const addReason = (reason) => {
    if (!reasons.includes(reason)) reasons.push(reason);
  };

  if (isolation === null) addReason("isolation-missing");
  else if (isolation !== REVIEWED_ISOLATION) addReason(`isolation-unsupported:${isolation}`);

  let candidateDigest = null;
  let postCheckDigest = null;
  if (!finalReview) {
    addReason("final-review-missing");
  } else {
    if (finalReview.required !== true) addReason("final-review-not-required");
    const rawStatus = typeof finalReview.status === "string" ? finalReview.status.trim().toLowerCase() : null;
    if (rawStatus === null) addReason("final-review-status-missing");
    else if (rawStatus !== "pending") addReason(`final-review-status-${rawStatus}`);
    candidateDigest = reviewDigest(finalReview.candidateDigest);
    postCheckDigest = reviewDigest(finalReview.postCheckDigest);
    if (candidateDigest === null) addReason("candidate-digest-missing");
    if (postCheckDigest === null) addReason("post-check-digest-missing");
    if (candidateDigest !== null && postCheckDigest !== null && candidateDigest !== postCheckDigest) {
      addReason("review-digest-mismatch");
    }
    if (finalReview.stale === true) addReason("final-review-stale");
  }

  const metadataValid = reasons.length === 0;
  const status = metadataValid ? "pending" : "invalid";
  return {
    required: true,
    isolation,
    status,
    pending: metadataValid,
    metadataValid,
    digestsStable:
      candidateDigest !== null && postCheckDigest !== null && candidateDigest === postCheckDigest,
    candidateDigest,
    postCheckDigest,
    externallyVerified: false,
    independentlyVerified: false,
    // Without externally verified detached evidence the review gate is closed.
    gatePassed: false,
    reasons: metadataValid ? ["review-pending"] : reasons,
  };
}

// Automated raw acceptance is preserved separately from the review gate.
// Unstable, stale, spoofed-approval, or missing review metadata fails closed
// and is never counted as accepted.
export function evaluateReviewedAcceptance(cell) {
  const automated = evaluateCellAcceptance(cell);
  const review = evaluateCellReview(cell);
  const automatedAccepted = automated.accepted;
  const reasons = [...automated.reasons];
  const addReason = (reason) => {
    if (!reasons.includes(reason)) reasons.push(reason);
  };
  for (const reason of review.reasons) addReason(reason);

  if (!review.metadataValid) {
    addReason("review-metadata-invalid");
    if (automated.accepted) {
      return {
        ...automated,
        status: "unknown",
        accepted: false,
        passed: null,
        assessed: false,
        reasons,
        automatedAccepted,
        review,
      };
    }
    return { ...automated, accepted: false, reasons, automatedAccepted, review };
  }

  return { ...automated, reasons, automatedAccepted, review };
}

function acceptanceStatus(cell) {
  if (cell?.unrun === true || cell?.status === "unrun" || cell?.outcome === "unrun") {
    return {
      status: "unrun",
      accepted: false,
      automatedAccepted: false,
      assessed: false,
      passed: false,
      runnerStatus: null,
      checkStatus: null,
      reasons: ["unrun"],
      review: evaluateCellReview(cell),
    };
  }
  const outcome = evaluateReviewedAcceptance(cell);
  return {
    status: outcome.status,
    accepted: outcome.accepted,
    automatedAccepted: outcome.automatedAccepted,
    assessed: outcome.assessed,
    passed: outcome.passed,
    runnerStatus: outcome.runnerStatus,
    checkStatus: outcome.checkStatus,
    reasons: outcome.reasons,
    review: outcome.review,
  };
}

function extractCellMetrics(cell) {
  const metrics = cell?.metrics && typeof cell.metrics === "object" ? cell.metrics : {};
  const accounting = cell?.accounting && typeof cell.accounting === "object" ? cell.accounting : null;
  const acctTokens = accounting?.tokens && typeof accounting.tokens === "object" ? accounting.tokens : null;
  const tokenKnown = acctTokens ? acctTokens.known === true : null;

  const direct = (key) => finiteNumber(metrics[key]);
  const accountingToken = (field) => {
    if (!accounting || !acctTokens || tokenKnown !== true) return null;
    const parent = finiteNumber(accounting.parent?.tokens?.[field]);
    if (parent === null) return null;
    const workers = Array.isArray(accounting.workers) ? accounting.workers : [];
    let workerTotal = 0;
    for (const worker of workers) {
      const value = finiteNumber(worker?.tokens?.[field]);
      if (value === null) return null;
      workerTotal += value;
    }
    return parent + workerTotal;
  };
  const aggregateToken = (metricKeys, accountingField) => {
    const directValue = firstNumber(...metricKeys.map((key) => direct(key)));
    if (directValue !== null) {
      if (accounting && tokenKnown !== true) return null;
      return directValue;
    }
    return accountingToken(accountingField);
  };

  const wallS = firstNumber(
    finiteNumber(cell?.wallMs) !== null ? cell.wallMs / 1000 : null,
    finiteNumber(cell?.wallS),
  );

  let cost = firstNumber(direct("cost"), finiteNumber(cell?.cost));
  if (cost !== null) {
    if (accounting && tokenKnown !== true) cost = null;
  } else if (accounting && tokenKnown === true) {
    const parentCost = finiteNumber(accounting.parent?.tokens?.cost);
    const workers = Array.isArray(accounting.workers) ? accounting.workers : [];
    let workerCost = 0;
    let workerKnown = true;
    for (const worker of workers) {
      const value = finiteNumber(worker?.tokens?.cost);
      if (value === null) {
        workerKnown = false;
        break;
      }
      workerCost += value;
    }
    if (parentCost !== null && workerKnown) cost = parentCost + workerCost;
  }

  const parentTokensDirect = direct("parentTokens");
  const parentTokens =
    parentTokensDirect !== null
      ? acctTokens && acctTokens.parentKnown === false
        ? null
        : parentTokensDirect
      : accounting && (acctTokens?.parentKnown === true || acctTokens?.known === true)
        ? finiteNumber(acctTokens.parent)
        : null;

  const workerTokensDirect = direct("subagentTokens");
  const workerTokens =
    workerTokensDirect !== null
      ? acctTokens && acctTokens.workersKnown === false
        ? null
        : workerTokensDirect
      : accounting && (acctTokens?.workersKnown === true || acctTokens?.known === true)
        ? finiteNumber(acctTokens.workers)
        : null;

  const parentCost = firstNumber(
    direct("parentCost"),
    accounting && (acctTokens?.parentKnown === true || acctTokens?.known === true)
      ? finiteNumber(accounting.parent?.tokens?.cost)
      : null,
  );

  let workerCost = direct("subagentCost");
  if (workerCost === null && accounting) {
    if (acctTokens && acctTokens.workersKnown === false) {
      workerCost = null;
    } else {
      const workers = Array.isArray(accounting.workers) ? accounting.workers : [];
      if (acctTokens && (acctTokens.workersKnown === true || acctTokens.known === true)) {
        let total = 0;
        let known = true;
        for (const worker of workers) {
          const value = finiteNumber(worker?.tokens?.cost);
          if (value === null) {
            known = false;
            break;
          }
          total += value;
        }
        workerCost = known ? total : null;
      }
    }
  }

  const toolCallsKnown = accounting?.toolCalls?.known !== false;
  const toolCalls = toolCallsKnown
    ? firstNumber(direct("toolCallCount"), finiteNumber(cell?.toolCalls), finiteNumber(accounting?.toolCalls?.total))
    : null;
  const parentToolCalls = toolCallsKnown
    ? firstNumber(direct("parentToolCalls"), finiteNumber(accounting?.toolCalls?.parent))
    : null;
  const workerToolCalls = toolCallsKnown
    ? firstNumber(direct("workerToolCalls"), finiteNumber(accounting?.toolCalls?.workers))
    : null;

  return {
    wallS,
    freshTokens: aggregateToken(["freshTokens", "inputTokens"], "freshTokens"),
    cachedTokens: aggregateToken(["cachedTokens", "cacheReadTokens"], "cachedTokens"),
    cacheWriteTokens: aggregateToken(["cacheWriteTokens"], "cacheWriteTokens"),
    outputTokens: aggregateToken(["outputTokens"], "outputTokens"),
    totalTokens: aggregateToken(["tokens"], "totalTokens"),
    cost,
    parentTokens,
    workerTokens,
    parentCost,
    workerCost,
    parentToolCalls,
    workerToolCalls,
    workerLaunches: firstNumber(
      finiteNumber(metrics?.orchestration?.subagentSpawns),
      finiteNumber(metrics.workerLaunches),
      finiteNumber(cell?.workerLaunches),
    ),
    toolCalls,
    humanInterventions: firstNumber(
      direct("humanInterventions"),
      finiteNumber(cell?.humanInterventions),
      finiteNumber(cell?.interventions),
    ),
    rework: firstNumber(direct("rework"), finiteNumber(cell?.rework)),
  };
}

function isStopRecord(entry) {
  return Boolean(entry && typeof entry === "object" && (entry.kind === "model-stop" || entry.kind === "budget-stop"));
}

function isUnrunEntry(entry) {
  return Boolean(
    entry &&
      typeof entry === "object" &&
      (entry.unrun === true || entry.status === "unrun" || entry.outcome === "unrun"),
  );
}

function rowReference(row) {
  return {
    task: row.task,
    model: row.model,
    state: row.state,
    arm: row.arm,
    status: row.status,
    accepted: row.accepted,
    automatedAccepted: row.automatedAccepted,
    assessed: row.assessed,
    passed: row.passed,
    runnerStatus: row.runnerStatus,
    checkStatus: row.checkStatus,
    acceptanceReasons: row.acceptanceReasons,
    reviewStatus: row.review.status,
    reviewRequired: row.review.required,
    reviewPending: row.review.pending,
    modelStatus: row.modelVerification.status,
    modelVerified: row.modelVerified,
    acceptedVerified: row.acceptedVerified,
    reasons: row.modelVerification.reasons,
  };
}

function unrunReference(entry, stop = null) {
  const cell = entry?.cell && typeof entry.cell === "object" ? entry.cell : entry ?? {};
  const stopCell = stop?.cell && typeof stop.cell === "object" ? stop.cell : {};
  return {
    task: cell.task ?? entry?.task ?? stopCell.task ?? null,
    model: cell.model ?? entry?.model ?? stopCell.model ?? null,
    state: cell.state ?? entry?.state ?? stop?.state ?? stopCell.state ?? null,
    arm: cell.arm ?? entry?.arm ?? stopCell.arm ?? stop?.arm ?? cell.state ?? stop?.state ?? null,
    reason: stop?.reason ?? entry?.reason ?? "unrun",
    sourceKind: stop?.kind ?? entry?.kind ?? "unrun",
  };
}

function taskProtocolSignature(cell) {
  const protocol = cell?.protocol && typeof cell.protocol === "object" ? cell.protocol : {};
  const snapshot = protocol.snapshot && typeof protocol.snapshot === "object" ? protocol.snapshot : {};
  const snapshotTreeHash =
    snapshot.treeHash ??
    protocol.snapshotTreeHash ??
    cell?.snapshotTreeHash ??
    cell?.worktreeHead ??
    cell?.repoState?.head ??
    null;
  let snapshotClean = null;
  if (typeof snapshot.clean === "boolean") snapshotClean = snapshot.clean;
  else if (typeof protocol.snapshotClean === "boolean") snapshotClean = protocol.snapshotClean;
  else if (typeof cell?.repoState?.dirty === "boolean") snapshotClean = !cell.repoState.dirty;
  return {
    category: protocol.category ?? cell?.category ?? null,
    runner: protocol.runner ?? cell?.runner ?? null,
    isolation: typeof protocol.isolation === "string" ? protocol.isolation : null,
    protocolVersion: protocol.version ?? cell?.schemaVersion ?? null,
    promptSha256: protocol.promptSha256 ?? cell?.promptSha256 ?? null,
    checkSha256: protocol.checkSha256 ?? cell?.checkSha256 ?? null,
    snapshotTreeHash,
    snapshotClean,
    prompt: typeof cell?.prompt === "string" ? cell.prompt : null,
    checkCommand: typeof cell?.check?.command === "string" ? cell.check.command : null,
  };
}

const PROTOCOL_COMPARE_FIELDS = [
  "category",
  "runner",
  "isolation",
  "protocolVersion",
  "promptSha256",
  "checkSha256",
  "snapshotTreeHash",
  "snapshotClean",
  "prompt",
  "checkCommand",
];

function computeProtocolMismatches(rows) {
  const byTask = new Map();
  for (let index = 0; index < rows.length; index++) {
    const row = rows[index];
    if (!row.task) continue;
    if (!byTask.has(row.task)) byTask.set(row.task, []);
    byTask.get(row.task).push({ row, index, signature: row.protocolSignature });
  }
  const mismatches = [];
  for (const [task, entries] of byTask) {
    if (entries.length < 2) continue;
    for (const field of PROTOCOL_COMPARE_FIELDS) {
      const values = entries.map((entry) => entry.signature[field]);
      const unique = [];
      for (const value of values) {
        if (!unique.some((seen) => stableStringify(seen) === stableStringify(value))) unique.push(value);
      }
      if (unique.length > 1) {
        mismatches.push({
          task,
          field,
          values: unique,
          arms: uniqueStrings(entries.map((entry) => String(entry.row.arm ?? ""))),
        });
      }
    }
  }
  return mismatches;
}

function metricsStats(rows) {
  const total = rows.length;
  const stats = {};
  for (const key of METRIC_KEYS) {
    stats[key] = numericStats(
      rows.map((row) => row.metrics[key]),
      total,
    );
  }
  return stats;
}

function armAcceptancePassRate(rows) {
  if (rows.length === 0) return null;
  return rows.filter((row) => row.accepted).length / rows.length;
}

function buildRanking(rows, readiness, partialReasons, protocolMismatches) {
  const reasons = [];
  if (!readiness.passed) {
    for (const reason of readiness.reasons) reasons.push(`readiness:${reason}`);
    return { ranking: null, reasons };
  }
  if (partialReasons.length > 0) {
    for (const reason of partialReasons) reasons.push(`partial-pilot:${reason}`);
    return { ranking: null, reasons };
  }
  if (protocolMismatches.length > 0) {
    reasons.push(`protocol-mismatch:${protocolMismatches.length}`);
    return { ranking: null, reasons };
  }
  if (rows.length === 0) {
    reasons.push("no-result-cells");
    return { ranking: null, reasons };
  }
  const reviewPendingCells = rows.filter((row) => row.review.required && !row.review.gatePassed);
  if (reviewPendingCells.length > 0) {
    reasons.push(`review-pending-or-unverified:${reviewPendingCells.length}`);
    return { ranking: null, reasons };
  }

  const modelGroups = new Map();
  for (const row of rows) {
    if (!row.modelVerified || !row.verified) continue;
    const model = row.modelVerification.parentIdentity ?? row.modelVerification.identities?.[0] ?? null;
    if (!model) continue;
    if (!modelGroups.has(model)) modelGroups.set(model, new Map());
    const arms = modelGroups.get(model);
    if (!arms.has(row.arm)) arms.set(row.arm, []);
    arms.get(row.arm).push(row);
  }

  if (modelGroups.size === 0) {
    reasons.push("no same-model verified cells available for comparison");
    return { ranking: null, reasons };
  }

  const groups = [];
  for (const [model, armMap] of modelGroups) {
    const arms = [...armMap.keys()].sort();
    if (arms.length < 2) {
      reasons.push(`same-model comparison unavailable for ${model}: fewer than two arms with verified model identity`);
      continue;
    }
    const taskSets = arms.map((arm) => [...new Set(armMap.get(arm).map((row) => row.task).filter(Boolean))].sort());
    const canonical = taskSets[0].join("\u0000");
    if (!taskSets.every((set) => set.join("\u0000") === canonical)) {
      reasons.push(`same-model comparison unavailable for ${model}: arms cover different tasks`);
      continue;
    }

    const armEntries = [];
    let allRankable = true;
    for (const arm of arms) {
      const armRows = armMap.get(arm);
      const acceptedRows = armRows.filter((row) => row.acceptedVerified);
      const stats = metricsStats(acceptedRows);
      const costMedian = stats.cost.median;
      if (acceptedRows.length === 0) {
        allRankable = false;
        armEntries.push({
          arm,
          acceptedVerifiedCells: 0,
          totalVerifiedCells: armRows.length,
          acceptancePassRate: armAcceptancePassRate(armRows),
          metrics: stats,
          unrankedReason: "no-accepted-verified-change",
        });
      } else if (costMedian === null) {
        allRankable = false;
        armEntries.push({
          arm,
          acceptedVerifiedCells: acceptedRows.length,
          totalVerifiedCells: armRows.length,
          acceptancePassRate: armAcceptancePassRate(armRows),
          metrics: stats,
          unrankedReason: "unknown-cost",
        });
      } else {
        armEntries.push({
          arm,
          acceptedVerifiedCells: acceptedRows.length,
          totalVerifiedCells: armRows.length,
          acceptancePassRate: armAcceptancePassRate(armRows),
          metrics: stats,
        });
      }
    }
    if (!allRankable) {
      reasons.push(`same-model comparison unavailable for ${model}: unknown or missing cost/no accepted verified changes`);
      continue;
    }

    const ordered = [...armEntries].sort((a, b) => {
      const diff = a.metrics.cost.median - b.metrics.cost.median;
      return diff !== 0 ? diff : a.arm.localeCompare(b.arm);
    });
    const ranked = ordered.map((entry, index) => ({
      arm: entry.arm,
      rank: index + 1,
      acceptedVerifiedCells: entry.acceptedVerifiedCells,
      totalVerifiedCells: entry.totalVerifiedCells,
      acceptancePassRate: entry.acceptancePassRate,
      metrics: entry.metrics,
    }));
    groups.push({
      model,
      arms: armEntries.map((entry) => ({
        arm: entry.arm,
        acceptedVerifiedCells: entry.acceptedVerifiedCells,
        totalVerifiedCells: entry.totalVerifiedCells,
        acceptancePassRate: entry.acceptancePassRate,
        metrics: entry.metrics,
      })),
      order: ranked.map((entry) => entry.arm),
      ranked,
      unranked: [],
      taskCount: taskSets[0].length,
      tasks: taskSets[0],
    });
  }

  if (groups.length === 0) {
    if (reasons.length === 0) reasons.push("no eligible same-model comparison groups");
    return { ranking: null, reasons };
  }

  return {
    ranking: {
      performed: true,
      metric: "costPerAcceptedVerifiedChange",
      direction: "lower-is-better",
      note: "Informational only; no release approval, default promotion, or live-spend authority.",
      groups,
    },
    reasons,
  };
}

export function summarizeVerifiedCost(cells, ready) {
  const input = Array.isArray(cells) ? cells : [];
  const readiness = evaluateReadiness(ready);
  const resultCells = [];
  const stops = [];
  const unrunCells = [];
  const seenUnrun = new Set();

  for (const entry of input) {
    if (isStopRecord(entry)) {
      const stop = {
        kind: entry.kind,
        state: entry.state ?? entry.cell?.state ?? null,
        arm: entry.arm ?? entry.cell?.arm ?? entry.cell?.state ?? entry.state ?? null,
        reason: entry.reason ?? null,
        authorizationId: entry.authorizationId ?? null,
        stoppedAt: entry.stoppedAt ?? null,
        cell: entry.cell ?? null,
        unrunCount: Array.isArray(entry.unrunCells) ? entry.unrunCells.length : 0,
      };
      stops.push(stop);
      const listed = Array.isArray(entry.unrunCells) ? entry.unrunCells : [];
      for (const unrun of listed) {
        const ref = unrunReference(unrun, entry);
        const key = stableStringify([ref.state, ref.arm, ref.model, ref.task]);
        if (seenUnrun.has(key)) continue;
        seenUnrun.add(key);
        unrunCells.push(ref);
      }
      continue;
    }
    if (isUnrunEntry(entry)) {
      const ref = unrunReference(entry);
      const key = stableStringify([ref.state, ref.arm, ref.model, ref.task]);
      if (seenUnrun.has(key)) continue;
      seenUnrun.add(key);
      unrunCells.push(ref);
      continue;
    }
    if (entry && typeof entry === "object") resultCells.push(entry);
  }

  const rows = resultCells.map((cell) => {
    const modelVerification = cellModelVerification(cell);
    const explicit = explicitVerification(cell);
    const acceptance = acceptanceStatus(cell);
    const review = acceptance.review;
    const modelVerified = modelVerification.verified === true;
    const baseVerified = modelVerified && explicit.ok;
    // Isolated review-required cells never pass the verification gate without
    // externally verified detached evidence; spoofed approval cannot satisfy it.
    const verified = baseVerified && review.gatePassed;
    const acceptedVerified = acceptance.accepted && verified;
    const independentlyVerified = acceptedVerified;
    const usageSignal = totalUsageSignal(cell);
    const metrics = extractCellMetrics(cell);
    const unknownFields = [];
    for (const key of METRIC_KEYS) {
      if (metrics[key] === null) unknownFields.push(key);
    }
    const row = {
      task: cell?.cell?.task ?? cell?.task ?? null,
      model: cell?.cell?.model ?? cell?.protocol?.model ?? null,
      state: cell?.cell?.state ?? cell?.state ?? null,
      arm: armLabel(cell),
      category: categoryOf(cell),
      protocolModel: modelVerification.protocolModel,
      status: acceptance.status,
      accepted: acceptance.accepted,
      automatedAccepted: acceptance.automatedAccepted,
      assessed: acceptance.assessed,
      passed: acceptance.passed,
      runnerStatus: acceptance.runnerStatus,
      checkStatus: acceptance.checkStatus,
      acceptanceReasons: acceptance.reasons,
      review,
      reviewStatus: review.status,
      reviewRequired: review.required,
      reviewPending: review.pending,
      reviewVerified: review.gatePassed,
      efficiencyEligible: acceptance.accepted && baseVerified && review.gatePassed,
      modelVerification: {
        status: modelVerification.status,
        verified: modelVerification.verified,
        reasons: modelVerification.reasons,
        identities: modelVerification.identities,
        parentIdentity: modelVerification.parentIdentity,
        mismatchFlags: modelVerification.mismatchFlags,
      },
      explicitVerification: explicit,
      modelVerified,
      reviewVerified: review.gatePassed,
      independentlyVerified,
      verified,
      acceptedVerified,
      usageKnown: usageSignal.known,
      usageUnknownReasons: usageSignal.unknownReasons,
      unknownFields,
      metrics,
      protocolSignature: taskProtocolSignature(cell),
    };
    return row;
  });

  const statusCounts = { accepted: 0, failed: 0, timeout: 0, blocked: 0, unknown: 0, unrun: unrunCells.length };
  for (const row of rows) statusCounts[row.status] = (statusCounts[row.status] ?? 0) + 1;

  const acceptedRows = rows.filter((row) => row.accepted);
  const automatedAcceptedRows = rows.filter((row) => row.automatedAccepted);
  const acceptedVerifiedRows = rows.filter((row) => row.acceptedVerified);
  const pendingReviewRows = rows.filter((row) => row.review.required && row.review.pending);
  const invalidReviewRows = rows.filter((row) => !row.review.metadataValid);
  const notAssessedRows = rows.filter((row) => row.assessed === false);
  const plannedCells = rows.length + unrunCells.length;

  const byCategory = {};
  const ensureCategory = (category) => {
    if (!byCategory[category]) {
      byCategory[category] = { total: 0, accepted: 0, acceptedVerified: 0, passRate: null };
    }
    return byCategory[category];
  };
  for (const row of rows) {
    const entry = ensureCategory(row.category);
    entry.total += 1;
    if (row.accepted) entry.accepted += 1;
    if (row.acceptedVerified) entry.acceptedVerified += 1;
  }
  for (const unrun of unrunCells) {
    const entry = ensureCategory(unrun.category ?? "uncategorized");
    entry.total += 1;
  }
  for (const entry of Object.values(byCategory)) {
    entry.passRate = entry.total > 0 ? entry.accepted / entry.total : null;
  }

  const failures = rows.filter((row) => row.status === "failed");
  const timeouts = rows.filter((row) => row.status === "timeout");
  const blocked = rows.filter((row) => row.status === "blocked");
  const unknownCells = rows.filter((row) => row.status === "unknown");

  const protocolMismatches = computeProtocolMismatches(rows);

  const partialReasons = [];
  if (unrunCells.length > 0) partialReasons.push(`unrun cells (${unrunCells.length})`);
  if (rows.length === 0) partialReasons.push("no result cells");
  const armTaskSets = new Map();
  for (const row of rows) {
    if (!row.task) continue;
    if (!armTaskSets.has(row.arm)) armTaskSets.set(row.arm, new Set());
    armTaskSets.get(row.arm).add(row.task);
  }
  if (armTaskSets.size > 1) {
    const sets = [...armTaskSets.entries()].map(([arm, tasks]) => ({
      arm,
      key: [...tasks].sort().join("\u0000"),
    }));
    const canonical = sets[0].key;
    if (!sets.every((entry) => entry.key === canonical)) {
      const detail = sets.map((entry) => `${entry.arm}:${entry.key.split("\u0000").filter(Boolean).length}`).join(",");
      partialReasons.push(`partial arm task coverage (${detail})`);
    }
  }

  const perAcceptedVerifiedChange = metricsStats(acceptedVerifiedRows);

  const modelStatusCounts = {};
  for (const row of rows) {
    const status = row.modelVerification.status;
    modelStatusCounts[status] = (modelStatusCounts[status] ?? 0) + 1;
  }
  const modelRows = rows.map((row) => ({ ...rowReference(row), identities: row.modelVerification.identities }));
  const protocolIdentities = uniqueStrings(
    rows.map((row) => String(row.model ?? "")).map((value) => value || null),
  );
  const capturedIdentities = uniqueStrings(
    rows.flatMap((row) => row.modelVerification.identities ?? []),
  );
  const models = {
    statusCounts: modelStatusCounts,
    verifiedCells: rows.filter((row) => row.modelVerified).length,
    mixedCells: modelRows.filter((row) => row.modelStatus === "mixed"),
    unknownCells: modelRows.filter((row) => !row.modelVerified && row.modelStatus !== "mixed"),
    excludedCells: modelRows.filter((row) => !row.modelVerified),
    excludedAcceptedCells: rows
      .filter((row) => row.accepted && !row.acceptedVerified)
      .map(rowReference),
    protocolIdentities,
    capturedIdentities,
  };

  const protocolSignatures = [];
  const seenProtocols = new Set();
  for (const row of rows) {
    const signature = {
      task: row.task,
      model: row.model,
      arm: row.arm,
      ...row.protocolSignature,
    };
    const key = stableStringify(signature);
    if (seenProtocols.has(key)) continue;
    seenProtocols.add(key);
    protocolSignatures.push(signature);
  }
  const protocols = {
    versions: uniqueStrings(rows.map((row) => row.protocolSignature.protocolVersion).map((value) => (value === null ? null : String(value)))),
    runners: uniqueStrings(rows.map((row) => row.protocolSignature.runner)),
    categories: uniqueStrings(rows.map((row) => row.protocolSignature.category)),
    arms: uniqueStrings(rows.map((row) => row.arm)),
    signatures: protocolSignatures,
    mismatches: protocolMismatches,
  };

  const revisions = [];
  const seenRevisions = new Set();
  for (let index = 0; index < resultCells.length; index++) {
    const cell = resultCells[index];
    const protocol = cell?.protocol && typeof cell.protocol === "object" ? cell.protocol : {};
    const revision = {
      task: rows[index]?.task ?? null,
      model: rows[index]?.model ?? null,
      arm: rows[index]?.arm ?? null,
      head: cell?.repoState?.head ?? null,
      dirty: typeof cell?.repoState?.dirty === "boolean" ? cell.repoState.dirty : null,
      worktreeHead: cell?.worktreeHead ?? null,
      protocolCommit: protocol.revision?.commit ?? null,
      protocolTreeHash: protocol.revision?.treeHash ?? null,
      protocolDirty: typeof protocol.revision?.dirty === "boolean" ? protocol.revision.dirty : null,
      snapshotCommit: protocol.snapshot?.commit ?? null,
      snapshotTreeHash: protocol.snapshot?.treeHash ?? null,
    };
    const key = stableStringify(revision);
    if (seenRevisions.has(key)) continue;
    seenRevisions.add(key);
    revisions.push(revision);
  }

  const hostLoads = rows.map((row, index) => {
    const cell = resultCells[index];
    return {
      task: row.task,
      model: row.model,
      arm: row.arm,
      state: row.state,
      hostLoad: cell?.protocol?.hostLoad ?? cell?.hostLoad ?? cell?.host ?? null,
    };
  });

  const versions = {
    schemaVersions: [...new Set(resultCells.map((cell) => cell?.schemaVersion).filter((value) => value !== undefined))],
    protocolVersions: protocols.versions,
    runners: protocols.runners,
    harnessRevisions: uniqueStrings(
      resultCells.map((cell) => cell?.protocol?.revision?.commit ?? cell?.repoState?.head ?? null),
    ),
  };

  const rankingResult = buildRanking(rows, readiness, partialReasons, protocolMismatches);
  const rankingReasons = [...new Set(rankingResult.reasons)];

  const limitations = [
    "Offline aggregation of existing bench results only; no live provider calls, release approval, or default promotion.",
    "Cached and cache-write tokens are reported separately from fresh tokens and never counted as fresh work or signoff.",
    "Per-change metrics include only accepted cells with verified captured parent/worker model accounting and non-failed explicit verification.",
  ];
  if (!readiness.passed) {
    limitations.push(`Ranking suppressed: readiness vetoes did not pass (${readiness.reasons.join(", ")}).`);
  }
  if (models.excludedCells.length > 0) {
    limitations.push(
      `Excluded ${models.excludedCells.length} mixed/unknown/legacy-missing model cell(s) from same-model metrics and comparisons.`,
    );
  }
  if (models.excludedAcceptedCells.length > 0) {
    limitations.push(
      `${models.excludedAcceptedCells.length} accepted cell(s) had unverified or mixed model usage and were excluded from per-accepted-verified-change metrics.`,
    );
  }
  for (const reason of partialReasons) limitations.push(`Partial pilot evidence retained: ${reason}.`);
  if (protocolMismatches.length > 0) {
    limitations.push(
      `Post-hoc task/check protocol mismatches across ${uniqueStrings(protocolMismatches.map((entry) => entry.task)).length} task(s) prevented an efficiency verdict.`,
    );
  }
  if (unrunCells.length > 0) {
    limitations.push(`${unrunCells.length} unrun cell(s) are retained in the acceptance denominator and report.`);
  }
  if (stops.length > 0) {
    limitations.push(`${stops.length} stop record(s) retained with failure/unrun evidence.`);
  }
  if (acceptedVerifiedRows.length === 0) {
    limitations.push("No accepted verified changes; per-change medians/p95 remain unknown rather than zero.");
  }
  if (pendingReviewRows.length > 0) {
    limitations.push(
      `${pendingReviewRows.length} isolated-review cell(s) are pending independent detached review and are excluded from independent verification, cost-per-verified-change, efficiency, and ranking.`,
    );
  }
  if (invalidReviewRows.length > 0) {
    limitations.push(
      `${invalidReviewRows.length} isolated/sandbox cell(s) have unstable, stale, spoofed, conflicting, or missing review/integrity metadata and are not counted as accepted.`,
    );
  }
  if (notAssessedRows.length > 0) {
    limitations.push(
      `${notAssessedRows.length} ungraded/not-assessed cell(s) are excluded from acceptance and cost evidence.`,
    );
  }
  if (Object.values(perAcceptedVerifiedChange).some((stats) => stats.unknown > 0)) {
    const metricsWithUnknown = Object.entries(perAcceptedVerifiedChange)
      .filter(([, stats]) => stats.unknown > 0)
      .map(([key, stats]) => `${key}:${stats.unknown}`);
    limitations.push(`Unknown metric values preserved (not coerced to zero): ${metricsWithUnknown.join(", ")}.`);
  }

  const report = {
    schemaVersion: 1,
    kind: "bench-verified-cost",
    offlineOnly: true,
    acceptanceFirst: true,
    readiness,
    acceptance: {
      totalCells: rows.length,
      plannedCells,
      unrunCells: unrunCells.length,
      acceptedCells: acceptedRows.length,
      automatedAcceptedCells: automatedAcceptedRows.length,
      acceptedVerifiedCells: acceptedVerifiedRows.length,
      independentlyVerifiedCells: rows.filter((row) => row.independentlyVerified).length,
      reviewRequiredCells: rows.filter((row) => row.review.required).length,
      pendingReviewCells: pendingReviewRows.length,
      invalidReviewCells: invalidReviewRows.length,
      notAssessedCells: notAssessedRows.length,
      verifiedModelCells: models.verifiedCells,
      passRate: plannedCells > 0 ? acceptedRows.length / plannedCells : null,
      acceptedRate: rows.length > 0 ? acceptedRows.length / rows.length : null,
      statusCounts,
      byCategory,
      cells: rows.map((row) => ({
        task: row.task,
        model: row.model,
        state: row.state,
        arm: row.arm,
        status: row.status,
        accepted: row.accepted,
        automatedAccepted: row.automatedAccepted,
        assessed: row.assessed,
        passed: row.passed,
        runnerStatus: row.runnerStatus,
        checkStatus: row.checkStatus,
        acceptanceReasons: row.acceptanceReasons,
        reviewStatus: row.review.status,
        reviewPending: row.review.pending,
        modelStatus: row.modelVerification.status,
        modelVerified: row.modelVerified,
        verified: row.verified,
        acceptedVerified: row.acceptedVerified,
      })),
    },
    cells: rows.map((row) => ({
      task: row.task,
      model: row.model,
      state: row.state,
      arm: row.arm,
      category: row.category,
      protocolModel: row.protocolModel,
      status: row.status,
      accepted: row.accepted,
      automatedAccepted: row.automatedAccepted,
      assessed: row.assessed,
      passed: row.passed,
      runnerStatus: row.runnerStatus,
      checkStatus: row.checkStatus,
      acceptanceReasons: row.acceptanceReasons,
      review: row.review,
      reviewStatus: row.review.status,
      reviewPending: row.review.pending,
      modelVerification: row.modelVerification,
      explicitVerification: row.explicitVerification,
      modelVerified: row.modelVerified,
      reviewVerified: row.reviewVerified,
      independentlyVerified: row.independentlyVerified,
      efficiencyEligible: row.efficiencyEligible,
      verified: row.verified,
      acceptedVerified: row.acceptedVerified,
      usageKnown: row.usageKnown,
      usageUnknownReasons: row.usageUnknownReasons,
      unknownFields: row.unknownFields,
      metrics: row.metrics,
    })),
    failures: failures.map(rowReference),
    timeouts: timeouts.map(rowReference),
    blocked: blocked.map(rowReference),
    unknownCells: unknownCells.map(rowReference),
    unrunCells,
    stops,
    perAcceptedVerifiedChange,
    metrics: perAcceptedVerifiedChange,
    protocols,
    protocol: protocols,
    revisions,
    models,
    hostLoad: hostLoads,
    versions,
    protocolMismatches,
    limitations,
    ranking: rankingResult.ranking,
    rankingSuppressed: rankingResult.ranking === null,
    rankingReasons,
  };

  return report;
}
