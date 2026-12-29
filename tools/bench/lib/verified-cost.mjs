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

function acceptanceStatus(cell) {
  if (cell?.unrun === true || cell?.status === "unrun" || cell?.outcome === "unrun") {
    return { status: "unrun", accepted: false };
  }
  const explicit = cell?.status ?? cell?.outcome ?? cell?.check?.status;
  if (cell?.blocked === true || cell?.check?.blocked === true || explicit === "blocked") {
    return { status: "blocked", accepted: false };
  }
  if (cell?.timedOut === true || explicit === "timeout" || explicit === "timed-out") {
    return { status: "timeout", accepted: false };
  }
  if (cell?.spawnError !== undefined && cell?.spawnError !== null) {
    return { status: "failed", accepted: false };
  }
  let passed = null;
  if (typeof cell?.overallPassed === "boolean") {
    passed = cell.overallPassed;
  } else if (cell?.oracleCheck && typeof cell.oracleCheck.passed === "boolean") {
    passed = cell.check?.passed === true && cell.oracleCheck.passed === true;
  } else if (typeof cell?.check?.passed === "boolean") {
    passed = cell.check.passed;
  } else if (explicit === "accepted" || explicit === "pass" || explicit === "passed") {
    passed = true;
  } else if (explicit === "failed" || explicit === "fail" || explicit === "error") {
    passed = false;
  }
  if (passed === true) return { status: "accepted", accepted: true };
  if (passed === false) return { status: "failed", accepted: false };
  return { status: "unknown", accepted: false };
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
    const verified = modelVerification.verified === true && explicit.ok;
    const acceptedVerified = acceptance.accepted && verified;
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
      modelVerification: {
        status: modelVerification.status,
        verified: modelVerification.verified,
        reasons: modelVerification.reasons,
        identities: modelVerification.identities,
        parentIdentity: modelVerification.parentIdentity,
        mismatchFlags: modelVerification.mismatchFlags,
      },
      explicitVerification: explicit,
      modelVerified: modelVerification.verified === true,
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
  const acceptedVerifiedRows = rows.filter((row) => row.acceptedVerified);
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
      acceptedVerifiedCells: acceptedVerifiedRows.length,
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
      modelVerification: row.modelVerification,
      explicitVerification: row.explicitVerification,
      modelVerified: row.modelVerified,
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
