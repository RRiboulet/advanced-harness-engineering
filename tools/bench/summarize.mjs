#!/usr/bin/env node
// Aggregate one state's cells or compare two states side-by-side.
//
//   node tools/bench/summarize.mjs --state baseline
//   node tools/bench/summarize.mjs --state baseline --out tools/bench/results/baseline/summary.json
//   node tools/bench/summarize.mjs --compare baseline changed
//   node tools/bench/summarize.mjs --compare baseline changed --results-dir /tmp/bench-results
//
// The per-cell files stay authoritative; this is the view a human reads.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { evaluateModelVerification, totalUsageSignal } from "./lib/events.mjs";
import { summarizeVerifiedCost, evaluateCellReview, evaluateReviewedAcceptance } from "./lib/verified-cost.mjs";
import { evidenceProtocolCompatibility } from "./lib/evidence-envelope.mjs";
import { buildUsageReport, usageReportMarkdownLines } from "./lib/usage-report.mjs";

const BENCH_DIR = import.meta.dirname;

function usage() {
  return [
    "usage:",
    "  node tools/bench/summarize.mjs --state <label> [--results-dir <dir>] [--out <file.json>]",
    "  node tools/bench/summarize.mjs --compare <baseline> <changed> [--results-dir <dir>] [--out <file.json>]",
  ].join("\n");
}

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--state") {
      const val = argv[++i];
      if (!val || val.startsWith("--")) throw new Error("--state requires a value");
      args.state = val;
    } else if (arg === "--compare") {
      const baseline = argv[++i];
      const changed = argv[++i];
      if (!baseline || baseline.startsWith("--") || !changed || changed.startsWith("--")) {
        throw new Error("--compare requires two state labels: <baseline> <changed>");
      }
      args.compare = { baseline, changed };
    } else if (arg === "--results-dir") {
      const val = argv[++i];
      if (!val || val.startsWith("--")) throw new Error("--results-dir requires a value");
      args.resultsDir = path.resolve(val);
    } else if (arg === "--out") {
      const val = argv[++i];
      if (!val || val.startsWith("--")) throw new Error("--out requires a value");
      args.out = path.resolve(val);
    } else if (arg === "--help" || arg === "-h") {
      args.help = true;
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return args;
}

function loadStateCells(resultsDir, state) {
  const root = path.join(resultsDir, state);
  if (!fs.existsSync(root)) throw new Error(`no results for state ${state} at ${root}`);

  const cells = [];
  for (const modelDir of fs.readdirSync(root, { withFileTypes: true })) {
    if (!modelDir.isDirectory() || modelDir.name === "sessions") continue;
    const dir = path.join(root, modelDir.name);
    for (const file of fs.readdirSync(dir).filter((name) => name.endsWith(".json"))) {
      const fullPath = path.join(dir, file);
      try {
        const cell = JSON.parse(fs.readFileSync(fullPath, "utf8"));
        if (!cell?.cell?.task || !cell?.cell?.model) {
          console.error(`summarize: skipping ${fullPath}: missing cell.task or cell.model`);
          continue;
        }
        cells.push(cell);
      } catch (err) {
        console.error(`summarize: skipping ${fullPath}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }
  cells.sort((a, b) => a.cell.task.localeCompare(b.cell.task) || a.cell.model.localeCompare(b.cell.model));
  const stops = [];
  for (const name of fs.readdirSync(root).filter((entry) => entry.endsWith(".json"))) {
    try {
      const record = JSON.parse(fs.readFileSync(path.join(root, name), "utf8"));
      if (record?.kind === "model-stop" || record?.kind === "budget-stop") stops.push(record);
    } catch {
      // Ignore non-JSON/unreadable siblings here; load errors for cell files are reported above.
    }
  }
  return { root, cells, stops };
}

const REDACTED_REPORT_KEYS = new Set([
  "prompt",
  "checkCommand",
  "command",
  "outputTail",
  "stderrTail",
  "stdoutTail",
  "answer",
  "envOverrides",
]);

function sanitizeReportStrings(value, key = null) {
  if (key && REDACTED_REPORT_KEYS.has(key)) {
    if (typeof value === "string") return `[redacted:${value.length}]`;
    if (Array.isArray(value)) return value.map((entry) => sanitizeReportStrings(entry, null));
    if (value && typeof value === "object") return null;
    return value ?? null;
  }
  if (Array.isArray(value)) return value.map((entry) => sanitizeReportStrings(entry, null));
  if (value && typeof value === "object") {
    const out = {};
    for (const [childKey, childValue] of Object.entries(value)) {
      out[childKey] = sanitizeReportStrings(childValue, childKey);
    }
    return out;
  }
  return value;
}

function sanitizeVerifiedCostReport(report) {
  return report && typeof report === "object" ? sanitizeReportStrings(report) : report;
}

function loadAuthorizationLedgers(resultsDir) {
  const dir = path.join(resultsDir, ".authorization");
  if (!fs.existsSync(dir)) return [];
  const ledgers = [];
  let names;
  try {
    names = fs.readdirSync(dir).filter((name) => name.endsWith(".json"));
  } catch {
    return [];
  }
  for (const name of names) {
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(dir, name), "utf8"));
      if (parsed && typeof parsed === "object" && Array.isArray(parsed.committed)) ledgers.push(parsed);
    } catch {
      // Read-only report: invalid ledgers are skipped, never rewritten.
    }
  }
  return ledgers;
}

function summarizeSingleState(state, resultsDir, outArg) {
  const { root, cells, stops } = loadStateCells(resultsDir, state);
  const verifiedCost = sanitizeVerifiedCostReport(summarizeVerifiedCost([...cells, ...stops], null));
  const ledgers = loadAuthorizationLedgers(resultsDir);
  const usageReport = buildUsageReport(cells, { state, ledgers });

  const rows = cells.map((cell, index) => {
    const verification = cellModelVerification(cell);
    const usageSignal = cellUsageSignal(cell);
    const acceptance = evaluateReviewedAcceptance(cell);
    const review = acceptance.review;
    return {
      task: cell.cell.task,
      model: cell.cell.model,
      wallS: Number((cell.wallMs / 1000).toFixed(1)),
      calls: cell.metrics.toolCallCount,
      longestMs: Math.round(cell.metrics.longestToolMs),
      tokens: cell.metrics.tokens,
      parentTokens: finiteNumber(cell.metrics?.parentTokens) ?? finiteNumber(cell.metrics?.tokens),
      workerTokens: finiteNumber(cell.metrics?.subagentTokens),
      errors: cell.metrics.errors,
      passed: acceptance.passed,
      status: acceptance.status,
      accepted: acceptance.accepted,
      automatedAccepted: acceptance.automatedAccepted,
      assessed: acceptance.assessed,
      runnerStatus: acceptance.runnerStatus,
      acceptanceReasons: acceptance.reasons,
      review,
      reviewStatus: review.status,
      reviewRequired: review.required,
      reviewPending: review.pending,
      reviewVerified: review.gatePassed,
      independentlyVerified: acceptance.accepted && verification.verified === true && review.gatePassed,
      checkPassed: typeof cell.check?.passed === "boolean" ? cell.check.passed : null,
      oraclePassed: cell.oracleCheck ? (typeof cell.oracleCheck.passed === "boolean" ? cell.oracleCheck.passed : null) : null,
      suite: cell.suite ?? null,
      timedOut: cell.timedOut === true || acceptance.status === "timeout",
      head: cell.repoState?.head?.slice(0, 7) ?? "",
      modelVerification: verification,
      usageKnown: usageSignal.known,
      usageUnknownReasons: usageSignal.unknownReasons,
      verifiedWin: usageReport.cells[index]?.verifiedWin === true,
      caseResults: usageReport.cells[index]?.caseResults ?? null,
      usage: usageReport.cells[index] ?? null,
    };
  });

  const byTask = new Map();
  for (const row of rows) {
    if (!byTask.has(row.task)) byTask.set(row.task, []);
    byTask.get(row.task).push(row);
  }

  const lines = [];
  lines.push(`# Benchmark state: ${state}`);
  lines.push("");
  lines.push(`Cells: ${rows.length}. Generated ${new Date().toISOString()}.`);
  const heads = [...new Set(cells.map((cell) => cell.repoState?.head || "(non-git task)"))];
  const starts = cells.map((cell) => cell.startedAt).filter(Boolean).sort();
  lines.push(`Recorded: ${starts[0] ?? "?"} .. ${starts[starts.length - 1] ?? "?"}; harness head: ${heads.join(", ")}.`);
  lines.push("");
  lines.push("| task | model | wall s | calls | longest ms | tokens | parent/worker tok | errors | check | suite | model verification | review |");
  lines.push("|---|---|---|---|---|---|---|---|---|---|---|---|");
  for (const row of rows) {
    const suite = row.suite ? `${row.suite.passed}/${row.suite.failed}${row.suite.green ? "" : " red"}` : "-";
    const breakdown = `${row.parentTokens ?? "?"}/${row.workerTokens ?? "?"}${row.usageKnown ? "" : " (unknown)"}`;
    const verdict =
      row.passed === true
        ? row.reviewPending
          ? "pass (automated; pending review)"
          : "pass"
        : row.passed === false
          ? `FAIL${row.timedOut ? " (timeout)" : ""}`
          : row.assessed === false
            ? "unknown (not assessed)"
            : "unknown";
    lines.push(
      `| ${row.task} | ${row.model} | ${row.wallS} | ${row.calls} | ${row.longestMs} | ${row.tokens} | ${breakdown} | ${row.errors} | ${verdict} | ${suite} | ${row.modelVerification.status}${row.modelVerification.mismatchFlags.length ? ` (${row.modelVerification.mismatchFlags.join(", ")})` : ""} | ${reviewLabel(row.review)} |`,
    );
  }
  lines.push("");
  lines.push("`check` means the task was completed; `suite` is the runner's own pass/fail count when the task reports one. A red suite with a passing check is a completed task that measured a red suite, not a green one.");
  lines.push("");
  lines.push("Each model contributes **one** run per task, so a median across models is not a distribution. Treat wall-time differences below ~2x as noise until there is a second run.");
  lines.push("");
  lines.push(...usageReportMarkdownLines(usageReport));
  lines.push("");
  lines.push(...verifiedCostMarkdownLines(verifiedCost));
  lines.push("");
  lines.push("## Per-task median across models");
  lines.push("");
  lines.push("| task | median wall s | median calls | median tokens |");
  lines.push("|---|---|---|---|");
  const median = (values) => {
    const sorted = [...values].sort((a, b) => a - b);
    return sorted.length % 2 ? sorted[(sorted.length - 1) / 2] : (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2;
  };
  for (const [task, taskRows] of byTask) {
    lines.push(
      `| ${task} | ${median(taskRows.map((row) => row.wallS)).toFixed(1)} | ${median(taskRows.map((row) => row.calls))} | ${Math.round(median(taskRows.map((row) => row.tokens)))} |`,
    );
  }

  const summary = {
    schemaVersion: 1,
    state,
    generatedAt: new Date().toISOString(),
    cells: rows,
    usageReport,
    caseMatrix: usageReport.caseMatrix,
    verifiedCost,
  };
  const out = outArg ?? path.join(root, "summary.json");
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, `${JSON.stringify(summary, null, 2)}\n`);
  const md = out.replace(/\.json$/, ".md");
  fs.writeFileSync(md, `${lines.join("\n")}\n`);
  console.log(lines.join("\n"));
  console.log(`\nwrote ${out}\nwrote ${md}`);
}

function effectivePassed(cell) {
  return evaluateReviewedAcceptance(cell).passed;
}

function reviewLabel(review) {
  if (!review) return "-";
  if (review.metadataValid === false) {
    return `INVALID REVIEW METADATA (${review.reasons.join(", ") || "invalid"})`;
  }
  if (!review.required) return "-";
  if (review.pending) return "PENDING REVIEW (not independently verified)";
  return `INVALID REVIEW METADATA (${review.reasons.join(", ") || "invalid"})`;
}

function reviewGatePassed(cell) {
  return evaluateCellReview(cell).gatePassed;
}

function cellModelVerification(cell) {
  const protocolModel = cell?.protocol?.model ?? cell?.cell?.model ?? cell?.accounting?.protocolModel ?? null;
  return evaluateModelVerification(cell?.accounting, typeof protocolModel === "string" ? protocolModel : null);
}

function cellUsageSignal(cell) {
  return totalUsageSignal(cell);
}

function sha256(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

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

function extractHostLoad(cell) {
  const host = cell?.protocol?.hostLoad ?? cell?.hostLoad ?? cell?.host ?? null;
  if (!host || typeof host !== "object") return null;
  return host;
}

function normalizedArmName(value) {
  if (typeof value !== "string") return null;
  const raw = value.trim().toLowerCase();
  const tokens = raw.split(/[^a-z0-9]+/).filter(Boolean);
  const candidates = [raw, ...tokens];
  for (const token of candidates) {
    if (token === "vanilla") return "vanilla";
    if (token === "harness" || token === "current-warn" || token === "currentwarn" || token === "warn") {
      return "current-warn";
    }
    if (token === "candidate" || token === "adaptive") return "candidate";
  }
  return null;
}

function expectedCrossArms(baseline, changed) {
  const baseArm = normalizedArmName(baseline);
  const chgArm = normalizedArmName(changed);
  if (!baseArm || !chgArm || baseArm === chgArm) return null;
  return { baseline: baseArm, changed: chgArm };
}

function permissionsForComparison(permissions, crossArm) {
  if (!crossArm || !permissions || typeof permissions !== "object") return permissions;
  const copy = { ...permissions };
  delete copy.arm;
  delete copy.envOverrideKeys;
  return copy;
}

function extractProtocol(cell) {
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
  else if (cell?.repoState && typeof cell.repoState.dirty === "boolean") snapshotClean = !cell.repoState.dirty;
  const promptSha256 =
    protocol.promptSha256 ??
    cell?.promptSha256 ??
    (typeof cell?.prompt === "string" ? sha256(cell.prompt) : null);
  const checkSha256 =
    protocol.checkSha256 ??
    cell?.checkSha256 ??
    (typeof cell?.check?.command === "string" ? sha256(cell.check.command) : null);
  const permissions = protocol.permissions ?? cell?.permissions ?? null;
  return {
    model: cell?.cell?.model ?? null,
    category: protocol.category ?? cell?.category ?? null,
    arm: protocol.arm ?? cell?.arm ?? null,
    guidance: protocol.guidance ?? null,
    revision: protocol.revision ?? null,
    runner: protocol.runner ?? cell?.runner ?? null,
    isolation: typeof protocol.isolation === "string" ? protocol.isolation : null,
    snapshotTreeHash,
    snapshotClean,
    promptSha256,
    checkSha256,
    permissions,
    config: protocol.config ?? cell?.envOverrides ?? null,
    hostLoad: extractHostLoad(cell),
  };
}

function hostLoadCpuCount(hostLoad) {
  if (!hostLoad || typeof hostLoad !== "object") return null;
  return (
    finiteNumber(hostLoad.cpuCount) ??
    finiteNumber(hostLoad.before?.cpuCount) ??
    finiteNumber(hostLoad.after?.cpuCount) ??
    null
  );
}

function protocolFieldMismatches(baseCell, chgCell, expectedArms = null) {
  const base = extractProtocol(baseCell);
  const chg = extractProtocol(chgCell);
  const fields = [];
  const compareRequired = (field, baseline, changed, normalize = (value) => value) => {
    if (baseline === null || baseline === undefined || changed === null || changed === undefined) {
      fields.push({ field, kind: "missing", baseline: baseline ?? null, changed: changed ?? null });
      return;
    }
    if (normalize(baseline) !== normalize(changed)) {
      fields.push({ field, kind: "mismatch", baseline, changed });
    }
  };
  compareRequired("model", base.model, chg.model);
  if (expectedArms) {
    const baseArm = normalizedArmName(base.arm);
    const chgArm = normalizedArmName(chg.arm);
    if (baseArm !== expectedArms.baseline || chgArm !== expectedArms.changed) {
      fields.push({
        field: "arm",
        kind: "mismatch",
        baseline: base.arm,
        changed: chg.arm,
        expected: [expectedArms.baseline, expectedArms.changed],
      });
    }
  } else {
    compareRequired("arm", base.arm, chg.arm);
  }
  compareRequired("runner", base.runner, chg.runner);
  if ((base.isolation ?? null) !== (chg.isolation ?? null)) {
    fields.push({
      field: "isolation",
      kind: base.isolation === null || chg.isolation === null ? "missing" : "mismatch",
      baseline: base.isolation,
      changed: chg.isolation,
    });
  }
  compareRequired("snapshot.treeHash", base.snapshotTreeHash, chg.snapshotTreeHash);
  if (base.snapshotClean === false || chg.snapshotClean === false) {
    fields.push({ field: "snapshot.clean", kind: "mismatch", baseline: base.snapshotClean, changed: chg.snapshotClean });
  } else if (base.snapshotClean === null || chg.snapshotClean === null) {
    fields.push({ field: "snapshot.clean", kind: "missing", baseline: base.snapshotClean, changed: chg.snapshotClean });
  }
  compareRequired("promptSha256", base.promptSha256, chg.promptSha256);
  compareRequired("checkSha256", base.checkSha256, chg.checkSha256);
  compareRequired(
    "permissions",
    base.permissions,
    chg.permissions,
    (permissions) => stableStringify(permissionsForComparison(permissions, Boolean(expectedArms))),
  );
  if (!base.hostLoad || !chg.hostLoad) {
    fields.push({ field: "hostLoad", kind: "missing", baseline: base.hostLoad, changed: chg.hostLoad });
  } else {
    const baseCpu = hostLoadCpuCount(base.hostLoad);
    const chgCpu = hostLoadCpuCount(chg.hostLoad);
    if (baseCpu === null || chgCpu === null) {
      fields.push({ field: "hostLoad.cpuCount", kind: "missing", baseline: baseCpu, changed: chgCpu });
    } else if (baseCpu !== chgCpu) {
      fields.push({ field: "hostLoad.cpuCount", kind: "mismatch", baseline: baseCpu, changed: chgCpu });
    }
  }
  if (base.category !== null && chg.category !== null && base.category !== chg.category) {
    fields.push({ field: "category", kind: "mismatch", baseline: base.category, changed: chg.category });
  }
  return { base, chg, fields };
}

function extractCellMetrics(cell) {
  const orch = cell?.metrics?.orchestration;
  const protocol = extractProtocol(cell);
  const acceptance = evaluateReviewedAcceptance(cell);
  const status = acceptance.status;
  const passed = acceptance.passed;
  const review = acceptance.review;
  return {
    status,
    accepted: acceptance.accepted,
    automatedAccepted: acceptance.automatedAccepted,
    passed,
    assessed: acceptance.assessed,
    runnerStatus: acceptance.runnerStatus,
    review,
    reviewStatus: review.status,
    reviewRequired: review.required,
    reviewPending: review.pending,
    reviewVerified: review.gatePassed,
    checkPassed: typeof cell?.check?.passed === "boolean" ? cell.check.passed : null,
    oraclePassed: cell?.oracleCheck ? (typeof cell.oracleCheck.passed === "boolean" ? cell.oracleCheck.passed : null) : null,
    timedOut: cell?.timedOut === true || status === "timeout",
    blocked: status === "blocked",
    wallS: finiteNumber(cell?.wallMs) !== null ? Number((cell.wallMs / 1000).toFixed(3)) : null,
    tokens: finiteNumber(cell?.metrics?.tokens),
    freshTokens: firstNumber(
      cell?.metrics?.freshTokens,
      cell?.metrics?.inputTokens,
      cell?.freshTokens,
      cell?.metrics?.parentFreshTokens,
    ),
    cachedTokens: firstNumber(
      cell?.metrics?.cachedTokens,
      cell?.metrics?.cacheReadTokens,
      cell?.cachedTokens,
      cell?.metrics?.parentCachedTokens,
    ),
    outputTokens: firstNumber(
      cell?.metrics?.outputTokens,
      cell?.outputTokens,
      cell?.metrics?.parentOutputTokens,
    ),
    cost: finiteNumber(cell?.metrics?.cost),
    workerLaunches: firstNumber(
      orch?.subagentSpawns,
      cell?.metrics?.workerLaunches,
      cell?.workerLaunches,
      cell?.metrics?.subagentSpawns,
    ),
    toolCalls: firstNumber(cell?.metrics?.toolCallCount, cell?.toolCalls),
    humanInterventions: firstNumber(cell?.metrics?.humanInterventions, cell?.humanInterventions, cell?.interventions),
    rework: firstNumber(cell?.metrics?.rework, cell?.rework),
    hostLoad: protocol.hostLoad,
    category: protocol.category,
    orchestration: {
      subagentSpawns: finiteNumber(orch?.subagentSpawns) ?? 0,
      subagentErrors: finiteNumber(orch?.subagentErrors) ?? 0,
      delegationBlocks: finiteNumber(orch?.delegationBlocks) ?? 0,
    },
  };
}

function deltaOrNull(base, chg) {
  return base !== null && chg !== null ? Number((chg - base).toFixed(6)) : null;
}

function computeDelta(base, chg) {
  return {
    wallS: deltaOrNull(base.wallS, chg.wallS),
    tokens: deltaOrNull(base.tokens, chg.tokens),
    freshTokens: deltaOrNull(base.freshTokens, chg.freshTokens),
    cachedTokens: deltaOrNull(base.cachedTokens, chg.cachedTokens),
    outputTokens: deltaOrNull(base.outputTokens, chg.outputTokens),
    cost: deltaOrNull(base.cost, chg.cost),
    workerLaunches: deltaOrNull(base.workerLaunches, chg.workerLaunches),
    toolCalls: deltaOrNull(base.toolCalls, chg.toolCalls),
    humanInterventions: deltaOrNull(base.humanInterventions, chg.humanInterventions),
    rework: deltaOrNull(base.rework, chg.rework),
    subagentSpawns: chg.orchestration.subagentSpawns - base.orchestration.subagentSpawns,
    subagentErrors: chg.orchestration.subagentErrors - base.orchestration.subagentErrors,
    delegationBlocks: chg.orchestration.delegationBlocks - base.orchestration.delegationBlocks,
  };
}

function numericStats(values) {
  const sorted = values.filter((value) => typeof value === "number" && Number.isFinite(value)).sort((a, b) => a - b);
  if (sorted.length === 0) return { count: 0, median: null, p95: null };
  const median =
    sorted.length % 2 ? sorted[(sorted.length - 1) / 2] : (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2;
  const p95Index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(0.95 * sorted.length) - 1));
  return { count: sorted.length, median, p95: sorted[p95Index] };
}

const EFFICIENCY_METRICS = [
  "wallS",
  "freshTokens",
  "cachedTokens",
  "outputTokens",
  "tokens",
  "cost",
  "workerLaunches",
  "toolCalls",
  "humanInterventions",
  "rework",
];

function summarizeAcceptedEfficiency(cells) {
  const acceptedAll = cells.filter((cell) => effectivePassed(cell) === true);
  const modelVerified = acceptedAll.filter((cell) => cellModelVerification(cell).verified);
  const accepted = modelVerified.filter((cell) => reviewGatePassed(cell));
  const metrics = accepted.map((cell) => extractCellMetrics(cell));
  const summary = {};
  for (const metric of EFFICIENCY_METRICS) {
    summary[metric] = numericStats(metrics.map((entry) => entry[metric]));
  }
  return {
    acceptedCells: accepted.length,
    acceptedUnverifiedModelCells: acceptedAll.length - modelVerified.length,
    excludedReviewCells: modelVerified.length - accepted.length,
    totalCells: cells.length,
    metrics: summary,
  };
}

function acceptanceSummary(cells) {
  const totalCells = cells.length;
  const acceptedCells = cells.filter((cell) => effectivePassed(cell) === true).length;
  const byCategory = {};
  for (const cell of cells) {
    const category = extractProtocol(cell).category ?? "uncategorized";
    if (!byCategory[category]) byCategory[category] = { accepted: 0, total: 0 };
    byCategory[category].total += 1;
    if (effectivePassed(cell) === true) byCategory[category].accepted += 1;
  }
  for (const entry of Object.values(byCategory)) {
    entry.passRate = entry.total > 0 ? entry.accepted / entry.total : null;
  }
  return {
    totalCells,
    acceptedCells,
    passRate: totalCells > 0 ? acceptedCells / totalCells : null,
    byCategory,
  };
}

function fmtNum(val, digits) {
  if (val === null || val === undefined) return "-";
  return digits !== undefined ? val.toFixed(digits) : String(val);
}

function fmtSigned(val, digits) {
  if (val === null || val === undefined) return "-";
  const str = digits !== undefined ? val.toFixed(digits) : String(val);
  return val > 0 ? `+${str}` : str;
}

function fmtPair(b, c, d, digits) {
  if (b === null && c === null) return "-";
  if (b === null) return `- -> ${fmtNum(c, digits)}`;
  if (c === null) return `${fmtNum(b, digits)} -> -`;
  if (d === null) return `${fmtNum(b, digits)} -> ${fmtNum(c, digits)}`;
  return `${fmtNum(b, digits)} -> ${fmtNum(c, digits)} (${fmtSigned(d, digits)})`;
}

function fmtPass(passed, assessed = true) {
  if (passed === true) return "pass";
  if (passed === false) return "FAIL";
  return assessed === false ? "not assessed" : "unknown";
}

function fmtHostLoad(hostLoad) {
  if (!hostLoad || typeof hostLoad !== "object") return "-";
  const cpu = hostLoadCpuCount(hostLoad);
  const before = hostLoad.before ?? hostLoad;
  const after = hostLoad.after ?? null;
  const load1 = before?.loadavg1 ?? before?.loadavg ?? null;
  const afterLoad1 = after?.loadavg1 ?? null;
  const proc = before?.procLoadavg ?? hostLoad.procLoadavg ?? null;
  if (load1 !== null && afterLoad1 !== null) return `${cpu ?? "?"}cpu ${load1}->${afterLoad1}`;
  if (load1 !== null) return `${cpu ?? "?"}cpu ${load1}`;
  if (proc) return `${cpu ?? "?"}cpu ${proc}`;
  return `${cpu ?? "?"}cpu`;
}

function verifiedCostMarkdownLines(report) {
  const lines = [];
  lines.push("## Verified cost (BENCH-03)");
  lines.push("");
  lines.push(
    `Offline acceptance-first cost per accepted, verified change. Readiness vetoes passed: ${report.readiness.passed ? "yes" : `no (${report.readiness.reasons.join(", ")})`}.`,
  );
  const acceptance = report.acceptance;
  const passRate = acceptance.passRate === null ? "-" : `${(acceptance.passRate * 100).toFixed(1)}%`;
  lines.push(
    `Acceptance: ${acceptance.acceptedCells}/${acceptance.plannedCells} planned cells accepted (${passRate}); accepted verified changes ${acceptance.acceptedVerifiedCells}; failures ${report.failures.length}; timeouts ${report.timeouts.length}; blocked ${report.blocked.length}; unknown ${report.unknownCells.length}; unrun ${report.unrunCells.length}.`,
  );
  if ((acceptance.pendingReviewCells ?? 0) > 0 || (acceptance.invalidReviewCells ?? 0) > 0) {
    lines.push(
      `Review: ${acceptance.pendingReviewCells ?? 0} cell(s) pending review (not independently verified; excluded from verified cost, efficiency, and ranking); ${acceptance.invalidReviewCells ?? 0} cell(s) with invalid/unstable review metadata (not counted accepted).`,
    );
  }
  if (report.failures.length + report.timeouts.length + report.blocked.length + report.unknownCells.length + report.unrunCells.length > 0) {
    const retained = [
      ...report.failures.map((row) => `${row.task} [failed]`),
      ...report.timeouts.map((row) => `${row.task} [timeout]`),
      ...report.blocked.map((row) => `${row.task} [blocked]`),
      ...report.unknownCells.map((row) => `${row.task} [unknown]`),
      ...report.unrunCells.map((row) => `${row.task ?? "?"} [unrun]`),
    ];
    lines.push(`Retained non-accepted/unrun cells: ${retained.join(", ")}.`);
  }
  lines.push("");
  lines.push("### Per accepted verified change");
  lines.push("");
  lines.push("| metric | median | p95 | known | unknown |");
  lines.push("|---|---|---|---|---|");
  for (const [metric, stats] of Object.entries(report.perAcceptedVerifiedChange)) {
    lines.push(
      `| ${metric} | ${fmtNum(stats.median, 6)} | ${fmtNum(stats.p95, 6)} | ${stats.known} | ${stats.unknown} |`,
    );
  }
  lines.push("");
  if (report.ranking) {
    lines.push("Ranking (same verified model identity only, readiness vetoes passed):");
    for (const group of report.ranking.groups) {
      lines.push(`- ${group.model}: ${group.order.join(" < ")} (lower cost per accepted verified change is better)`);
    }
  } else {
    lines.push(`Ranking omitted: ${report.rankingReasons.join(", ") || "not available"}.`);
  }
  lines.push("Limitations:");
  for (const limitation of report.limitations) lines.push(`- ${limitation}`);
  return lines;
}

function compareStates({ baseline, changed }, resultsDir, outArg) {
  const baseLoaded = loadStateCells(resultsDir, baseline);
  const chgLoaded = loadStateCells(resultsDir, changed);
  const expectedArms = expectedCrossArms(baseline, changed);
  const verifiedCost = sanitizeVerifiedCostReport(
    summarizeVerifiedCost(
      [...baseLoaded.cells, ...baseLoaded.stops, ...chgLoaded.cells, ...chgLoaded.stops],
      null,
    ),
  );
  const ledgerRecords = loadAuthorizationLedgers(resultsDir);
  const usageReports = {
    baseline: buildUsageReport(baseLoaded.cells, { state: baseline, ledgers: ledgerRecords }),
    changed: buildUsageReport(chgLoaded.cells, { state: changed, ledgers: ledgerRecords }),
  };
  const usageComparison = {
    sameModelClaim:
      usageReports.baseline.sameModelClaim === true &&
      usageReports.changed.sameModelClaim === true &&
      JSON.stringify(usageReports.baseline.routes.map((route) => route.routeKey).sort()) ===
        JSON.stringify(usageReports.changed.routes.map((route) => route.routeKey).sort()),
    baselineMixedRoutes: usageReports.baseline.mixedRoutes,
    changedMixedRoutes: usageReports.changed.mixedRoutes,
    baselineMixedProtocols: usageReports.baseline.mixedProtocols,
    changedMixedProtocols: usageReports.changed.mixedProtocols,
    reasons: [
      ...(usageReports.baseline.mixedRoutes ? ["baseline-mixed-routes"] : []),
      ...(usageReports.changed.mixedRoutes ? ["changed-mixed-routes"] : []),
      ...(usageReports.baseline.mixedProtocols ? ["baseline-mixed-protocols"] : []),
      ...(usageReports.changed.mixedProtocols ? ["changed-mixed-protocols"] : []),
    ],
  };
  if (!usageComparison.sameModelClaim && usageComparison.reasons.length === 0) {
    usageComparison.reasons.push("route-sets-differ");
  }
  const baseUsageByKey = new Map(
    usageReports.baseline.cells.map((entry) => [`${entry.task}\0${entry.model}`, entry]),
  );
  const chgUsageByKey = new Map(
    usageReports.changed.cells.map((entry) => [`${entry.task}\0${entry.model}`, entry]),
  );

  const cellKey = (cell) => `${cell.cell.task}\0${cell.cell.model}`;
  const baseMap = new Map(baseLoaded.cells.map((c) => [cellKey(c), c]));
  const chgMap = new Map(chgLoaded.cells.map((c) => [cellKey(c), c]));
  const allKeys = [...new Set([...baseMap.keys(), ...chgMap.keys()])].sort((a, b) => {
    const [ta, ma] = a.split("\0");
    const [tb, mb] = b.split("\0");
    return ta.localeCompare(tb) || ma.localeCompare(mb);
  });

  const rows = [];
  const regressions = [];
  const missingChanged = [];
  const missingBaseline = [];
  const missingCells = [];
  const protocolMismatches = [];
  let matchedCells = 0;
  let baselineOnlyCells = 0;
  let changedOnlyCells = 0;
  let improvements = 0;

  for (const key of allKeys) {
    const [task, model] = key.split("\0");
    const baseRaw = baseMap.get(key) ?? null;
    const chgRaw = chgMap.get(key) ?? null;

    const presence = baseRaw && chgRaw ? "both" : baseRaw ? "baseline-only" : "changed-only";
    if (presence === "both") matchedCells++;
    else if (presence === "baseline-only") baselineOnlyCells++;
    else changedOnlyCells++;

    const baseMetrics = baseRaw ? extractCellMetrics(baseRaw) : null;
    const chgMetrics = chgRaw ? extractCellMetrics(chgRaw) : null;
    const baseVerification = baseRaw ? cellModelVerification(baseRaw) : null;
    const chgVerification = chgRaw ? cellModelVerification(chgRaw) : null;
    const protocol = baseRaw && chgRaw ? protocolFieldMismatches(baseRaw, chgRaw, expectedArms) : { base: null, chg: null, fields: [] };
    if (baseRaw && chgRaw) {
      const evidenceCompat = evidenceProtocolCompatibility(baseRaw, chgRaw);
      if (!evidenceCompat.compatible) {
        for (const mismatch of evidenceCompat.mismatches) {
          protocol.fields.push({
            field: `evidence.${mismatch.field}`,
            kind: "mismatch",
            baseline: mismatch.left,
            changed: mismatch.right,
          });
        }
      }
    }
    const modelReasons = [];
    let sameModelVerified = false;
    if (presence === "both") {
      if (!baseVerification?.verified) modelReasons.push(`baseline:${baseVerification?.status ?? "unknown"}`);
      if (!chgVerification?.verified) modelReasons.push(`changed:${chgVerification?.status ?? "unknown"}`);
      if (baseVerification?.verified && chgVerification?.verified) {
        const baseIds = baseVerification.identities;
        const chgIds = chgVerification.identities;
        const identical = baseIds.length === 1 && chgIds.length === 1 && baseIds[0] === chgIds[0];
        if (identical) {
          sameModelVerified = true;
        } else {
          modelReasons.push("captured-identity-mismatch");
          protocol.fields.push({
            field: "capturedModel",
            kind: "mismatch",
            baseline: baseIds,
            changed: chgIds,
          });
        }
      }
    }
    const statuses = [baseVerification?.status, chgVerification?.status].filter(Boolean);
    let modelStatus;
    if (sameModelVerified) modelStatus = "verified-match";
    else if (presence !== "both") modelStatus = "not-paired";
    else if (modelReasons.includes("captured-identity-mismatch")) modelStatus = "mismatch";
    else if (statuses.includes("mixed")) modelStatus = "mixed";
    else if (statuses.includes("missing")) modelStatus = "missing";
    else if (statuses.includes("legacy-missing")) modelStatus = "legacy-missing";
    else if (statuses.includes("mismatch")) modelStatus = "mismatch";
    else modelStatus = "unknown";
    const modelComparison = {
      status: modelStatus,
      sameModelVerified,
      baseline: baseVerification,
      changed: chgVerification,
      reasons: modelReasons,
    };
    if (protocol.fields.length > 0) {
      protocolMismatches.push({ task, model, fields: protocol.fields });
    }
    const category = baseMetrics?.category ?? chgMetrics?.category ?? "uncategorized";
    const regression = Boolean(baseMetrics?.passed === true && chgMetrics?.passed === false);
    const improvement = Boolean(baseMetrics?.passed === false && chgMetrics?.passed === true);
    if (improvement) improvements++;
    if (regression) {
      regressions.push({
        task,
        model,
        baselinePassed: baseMetrics.passed,
        changedPassed: chgMetrics.passed,
        baselineStatus: baseMetrics.status,
        changedStatus: chgMetrics.status,
      });
    }
    if (presence === "baseline-only") {
      if (baseMetrics?.passed === true) {
        missingChanged.push({
          task,
          model,
          baselinePassed: baseMetrics.passed,
        });
      }
      missingCells.push({
        task,
        model,
        direction: "changed",
        baselinePassed: baseMetrics?.passed ?? null,
        baselineStatus: baseMetrics?.status ?? "unknown",
      });
    }
    if (presence === "changed-only") {
      if (chgMetrics?.passed === true) {
        missingBaseline.push({
          task,
          model,
          changedPassed: chgMetrics.passed,
        });
      }
      missingCells.push({
        task,
        model,
        direction: "baseline",
        changedPassed: chgMetrics?.passed ?? null,
        changedStatus: chgMetrics?.status ?? "unknown",
      });
    }

    const baseReviewBlocked = Boolean(
      baseMetrics &&
        (baseMetrics.review.metadataValid === false ||
          (baseMetrics.review.required && baseMetrics.review.gatePassed !== true)),
    );
    const chgReviewBlocked = Boolean(
      chgMetrics &&
        (chgMetrics.review.metadataValid === false ||
          (chgMetrics.review.required && chgMetrics.review.gatePassed !== true)),
    );
    const reviewComparable = !baseReviewBlocked && !chgReviewBlocked;
    const reviewPending = Boolean(baseMetrics?.review?.pending || chgMetrics?.review?.pending);
    const reviewInvalid = Boolean(
      baseMetrics?.review?.metadataValid === false || chgMetrics?.review?.metadataValid === false,
    );
    const efficiencyComparable = Boolean(
      baseRaw &&
        chgRaw &&
        baseMetrics?.passed === true &&
        chgMetrics?.passed === true &&
        sameModelVerified &&
        reviewComparable,
    );
    const delta = efficiencyComparable ? computeDelta(baseMetrics, chgMetrics) : null;

    rows.push({
      task,
      model,
      category,
      presence,
      regression,
      improvement,
      acceptance: {
        baseline: baseMetrics ? baseMetrics.passed : null,
        changed: chgMetrics ? chgMetrics.passed : null,
        baselineStatus: baseMetrics?.status ?? null,
        changedStatus: chgMetrics?.status ?? null,
        baselineAutomatedAccepted: baseMetrics?.automatedAccepted ?? null,
        changedAutomatedAccepted: chgMetrics?.automatedAccepted ?? null,
      },
      efficiencyComparable,
      reviewComparable,
      reviewPending,
      reviewInvalid,
      sameModelVerified,
      modelComparison,
      protocolMismatches: protocol.fields,
      baseline: baseMetrics,
      changed: chgMetrics,
      delta,
      baselineCaseResults: baseUsageByKey.get(key)?.caseResults ?? null,
      changedCaseResults: chgUsageByKey.get(key)?.caseResults ?? null,
      baselineUsage: baseUsageByKey.get(key) ?? null,
      changedUsage: chgUsageByKey.get(key) ?? null,
    });
  }

  const zeroRegressionGate =
    regressions.length === 0 &&
    baselineOnlyCells === 0 &&
    changedOnlyCells === 0 &&
    protocolMismatches.length === 0;
  const generatedAt = new Date().toISOString();
  const baseAcceptance = acceptanceSummary(baseLoaded.cells);
  const chgAcceptance = acceptanceSummary(chgLoaded.cells);
  const baseEfficiency = summarizeAcceptedEfficiency(baseLoaded.cells);
  const chgEfficiency = summarizeAcceptedEfficiency(chgLoaded.cells);
  const matchedAcceptedRows = rows.filter((row) => row.efficiencyComparable);
  const matchedAcceptedDelta = {};
  for (const metric of EFFICIENCY_METRICS) {
    matchedAcceptedDelta[metric] = numericStats(matchedAcceptedRows.map((row) => row.delta?.[metric]));
  }

  const report = {
    schemaVersion: 1,
    mode: "compare",
    baseline,
    changed,
    generatedAt,
    zeroRegressionGate,
    armComparison: {
      crossArm: Boolean(expectedArms),
      baselineLabel: baseline,
      changedLabel: changed,
      expectedBaselineArm: expectedArms?.baseline ?? null,
      expectedChangedArm: expectedArms?.changed ?? null,
      note: expectedArms
        ? "Distinct benchmark arms are compared without flagging the expected arm/config difference; model, snapshot, prompt, check, permissions, and host load still must match."
        : null,
    },
    summary: {
      totalCells: rows.length,
      matchedCells,
      baselineOnlyCells,
      changedOnlyCells,
      regressions: regressions.length,
      missingChanged: missingChanged.length,
      missingBaseline: missingBaseline.length,
      missingCells: missingCells.length,
      protocolMismatches: protocolMismatches.length,
      improvements,
      sameModelVerifiedCells: rows.filter((row) => row.presence === "both" && row.sameModelVerified).length,
      modelExcludedCells: rows.filter(
        (row) =>
          (row.modelComparison.baseline && !row.modelComparison.baseline.verified) ||
          (row.modelComparison.changed && !row.modelComparison.changed.verified) ||
          (row.presence === "both" && !row.sameModelVerified),
      ).length,
    },
    modelVerification: {
      scope: "captured actual parent/worker provider/model values verified equal and identical across compared cells",
      baseline: {
        verifiedCells: baseLoaded.cells.filter((cell) => cellModelVerification(cell).verified).length,
        totalCells: baseLoaded.cells.length,
      },
      changed: {
        verifiedCells: chgLoaded.cells.filter((cell) => cellModelVerification(cell).verified).length,
        totalCells: chgLoaded.cells.length,
      },
      excluded: rows
        .filter(
          (row) =>
            (row.modelComparison.baseline && !row.modelComparison.baseline.verified) ||
            (row.modelComparison.changed && !row.modelComparison.changed.verified) ||
            (row.presence === "both" && !row.sameModelVerified),
        )
        .map((row) => ({
          task: row.task,
          model: row.model,
          presence: row.presence,
          status: row.modelComparison.status,
          reasons: row.modelComparison.reasons,
        })),
    },
    protocolMismatches,
    regressions,
    missingChanged,
    missingBaseline,
    missingCells,
    acceptance: {
      baseline: baseAcceptance,
      changed: chgAcceptance,
    },
    efficiency: {
      scope: "accepted cells only",
      modelScope: "verified captured actual parent/worker identities only",
      baseline: baseEfficiency,
      changed: chgEfficiency,
      matchedAcceptedCells: matchedAcceptedRows.length,
      excludedNotAcceptedCells: rows.filter(
        (row) =>
          row.presence === "both" &&
          !(row.baseline?.passed === true && row.changed?.passed === true),
      ).length,
      excludedUnverifiedModelCells: rows.filter(
        (row) =>
          row.presence === "both" &&
          row.baseline?.passed === true &&
          row.changed?.passed === true &&
          !row.sameModelVerified,
      ).length,
      excludedReviewCells: rows.filter(
        (row) =>
          row.presence === "both" &&
          row.baseline?.passed === true &&
          row.changed?.passed === true &&
          row.sameModelVerified &&
          !row.reviewComparable,
      ).length,
      matchedAcceptedDeltas: matchedAcceptedDelta,
    },
    review: {
      pendingCells: rows.filter((row) => row.reviewPending).length,
      invalidCells: rows.filter((row) => row.reviewInvalid).length,
      independentlyVerified: false,
      note: "Isolated-review cells remain pending until externally verified detached review evidence is integrated; they are excluded from independent verification, efficiency, and verified-cost evidence until then.",
    },
    cells: rows,
    usageReports,
    usageComparison,
    verifiedCost,
  };

  const lines = [];
  lines.push(`# Benchmark comparison: ${baseline} vs ${changed}`);
  lines.push("");
  lines.push(`Generated ${generatedAt}.`);
  lines.push(
    `Cells: ${rows.length} total (${matchedCells} matched, ${baselineOnlyCells} baseline-only, ${changedOnlyCells} changed-only).`,
  );
  const gateReasons = [];
  if (regressions.length > 0) gateReasons.push(`${regressions.length} regression(s)`);
  if (baselineOnlyCells > 0) gateReasons.push(`${baselineOnlyCells} missing cell(s) in changed`);
  if (changedOnlyCells > 0) gateReasons.push(`${changedOnlyCells} missing cell(s) in baseline`);
  if (protocolMismatches.length > 0) gateReasons.push(`${protocolMismatches.length} paired-protocol mismatch(es)`);
  lines.push(
    `Zero-regression gate: ${zeroRegressionGate ? "PASS (0 regressions)" : `FAIL (${gateReasons.join(", ")})`}.`,
  );
  lines.push("");

  lines.push("## Acceptance (reported first)");
  lines.push("");
  lines.push(
    `Acceptance pass rate: baseline ${baseAcceptance.acceptedCells}/${baseAcceptance.totalCells} (${baseAcceptance.passRate === null ? "-" : `${(baseAcceptance.passRate * 100).toFixed(1)}%`}); changed ${chgAcceptance.acceptedCells}/${chgAcceptance.totalCells} (${chgAcceptance.passRate === null ? "-" : `${(chgAcceptance.passRate * 100).toFixed(1)}%`}).`,
  );
  lines.push("");
  lines.push("| task | model | category | presence | acceptance (base -> chg) | status (base -> chg) | model verification (base -> chg) | review (base -> chg) | host load base | host load chg |");
  lines.push("|---|---|---|---|---|---|---|---|---|---|");
  for (const row of rows) {
    const b = row.baseline;
    const c = row.changed;
    const fmtStagePass = (m) => {
      if (!m) return "-";
      const overall = fmtPass(m.passed, m.assessed);
      if (m.oraclePassed === null || m.oraclePassed === undefined) return overall;
      return `${overall} (c:${fmtPass(m.checkPassed)}/o:${fmtPass(m.oraclePassed)})`;
    };
    let passText;
    if (row.presence === "baseline-only") passText = `${fmtStagePass(b)} -> -`;
    else if (row.presence === "changed-only") passText = `- -> ${fmtStagePass(c)}`;
    else if (row.regression) passText = `${fmtStagePass(b)} -> ${fmtStagePass(c)} (REGRESSION)`;
    else if (row.improvement) passText = `${fmtStagePass(b)} -> ${fmtStagePass(c)} (improved)`;
    else passText = `${fmtStagePass(b)} -> ${fmtStagePass(c)}`;
    const statusText = `${b?.status ?? "-"} -> ${c?.status ?? "-"}`;
    const modelText = `${row.modelComparison.baseline?.status ?? "-"} -> ${row.modelComparison.changed?.status ?? "-"} (${row.modelComparison.status}${row.sameModelVerified ? "" : ", excluded"})`;
    const reviewText = `${reviewLabel(b?.review)} -> ${reviewLabel(c?.review)}`;
    lines.push(
      `| ${row.task} | ${row.model} | ${row.category} | ${row.presence} | ${passText} | ${statusText} | ${modelText} | ${reviewText} | ${fmtHostLoad(b?.hostLoad)} | ${fmtHostLoad(c?.hostLoad)} |`,
    );
  }
  const pendingReviewRows = rows.filter((row) => row.reviewPending);
  const invalidReviewRows = rows.filter((row) => row.reviewInvalid);
  if (pendingReviewRows.length > 0 || invalidReviewRows.length > 0) {
    lines.push("");
    lines.push(
      `Review pending: ${pendingReviewRows.length} paired cell(s) pending review (not independently verified; excluded from efficiency and cost-per-verified-change); ${invalidReviewRows.length} cell(s) with invalid/unstable review metadata (not counted accepted).`,
    );
  }
  lines.push("");

  lines.push("## Model verification (captured actual parent/worker)");
  lines.push("");
  const modelExcludedRows = rows.filter(
    (row) =>
      (row.modelComparison.baseline && !row.modelComparison.baseline.verified) ||
      (row.modelComparison.changed && !row.modelComparison.changed.verified) ||
      (row.presence === "both" && !row.sameModelVerified),
  );
  if (modelExcludedRows.length === 0) {
    lines.push("All compared cells have verified matching captured parent/worker identities.");
  } else {
    for (const row of modelExcludedRows) {
      const reasons = row.modelComparison.reasons.length > 0 ? row.modelComparison.reasons.join(", ") : row.modelComparison.status;
      lines.push(`- \`${row.task}\` (${row.model}): ${row.modelComparison.status} — excluded (${reasons})`);
    }
  }
  lines.push("");
  lines.push("## Protocol mismatches");
  lines.push("");
  if (protocolMismatches.length === 0) {
    lines.push("None.");
  } else {
    for (const mismatch of protocolMismatches) {
      const detail = mismatch.fields.map((field) => `${field.field}:${field.kind}`).join(", ");
      lines.push(`- \`${mismatch.task}\` (${mismatch.model}): ${detail}`);
    }
  }
  lines.push("");

  lines.push("## Efficiency (accepted cells only)");
  lines.push("");
  lines.push(
    `Baseline accepted (verified model) ${baseEfficiency.acceptedCells}/${baseEfficiency.totalCells}; changed accepted (verified model) ${chgEfficiency.acceptedCells}/${chgEfficiency.totalCells}; matched accepted verified pairs ${matchedAcceptedRows.length}; excluded non-accepted pairs ${report.efficiency.excludedNotAcceptedCells}; excluded accepted unverified-model pairs ${report.efficiency.excludedUnverifiedModelCells}.`,
  );
  lines.push("");
  lines.push("### Median and p95 over accepted cells");
  lines.push("");
  lines.push("| metric | baseline median | baseline p95 | changed median | changed p95 | matched accepted delta median | matched accepted delta p95 |");
  lines.push("|---|---|---|---|---|---|---|");
  for (const metric of EFFICIENCY_METRICS) {
    const b = baseEfficiency.metrics[metric];
    const c = chgEfficiency.metrics[metric];
    const d = matchedAcceptedDelta[metric];
    lines.push(
      `| ${metric} | ${fmtNum(b.median, 3)} | ${fmtNum(b.p95, 3)} | ${fmtNum(c.median, 3)} | ${fmtNum(c.p95, 3)} | ${fmtNum(d.median, 3)} | ${fmtNum(d.p95, 3)} |`,
    );
  }
  lines.push("");
  lines.push("Per-cell metrics are retained for every cell; deltas and aggregates include accepted outcomes only.");
  lines.push("");
  lines.push("| task | model | comparable | wall s | fresh tok | cached tok | output tok | total tok | cost | workers | tools | human | rework | host load (chg) |");
  lines.push("|---|---|---|---|---|---|---|---|---|---|---|---|---|---|");
  for (const row of rows) {
    const b = row.baseline;
    const c = row.changed;
    const d = row.delta;
    const value = (metric, digits) => {
      if (row.presence === "baseline-only") return `${fmtNum(b?.[metric], digits)} -> -`;
      if (row.presence === "changed-only") return `- -> ${fmtNum(c?.[metric], digits)}`;
      if (!row.efficiencyComparable) {
        return `${fmtNum(b?.[metric], digits)} -> ${fmtNum(c?.[metric], digits)} (not compared)`;
      }
      return fmtPair(b?.[metric] ?? null, c?.[metric] ?? null, d?.[metric] ?? null, digits);
    };
    const reviewExclusion = row.presence === "both" && row.sameModelVerified && !row.reviewComparable
      ? row.reviewPending
        ? ", review pending"
        : ", review invalid"
      : "";
    const comparableText = row.efficiencyComparable
      ? "yes"
      : `no (${row.modelComparison.status}${row.presence === "both" && !row.sameModelVerified ? ", model excluded" : ""}${reviewExclusion})`;
    lines.push(
      `| ${row.task} | ${row.model} | ${comparableText} | ${value("wallS", 3)} | ${value("freshTokens", 0)} | ${value("cachedTokens", 0)} | ${value("outputTokens", 0)} | ${value("tokens", 0)} | ${value("cost", 6)} | ${value("workerLaunches", 0)} | ${value("toolCalls", 0)} | ${value("humanInterventions", 0)} | ${value("rework", 0)} | ${fmtHostLoad(c?.hostLoad ?? b?.hostLoad)} |`,
    );
  }
  lines.push("");

  lines.push("## Regressions");
  lines.push("");
  if (regressions.length === 0) {
    lines.push("None.");
  } else {
    for (const r of regressions) {
      lines.push(`- \`${r.task}\` (${r.model}): baseline=pass, changed=FAIL`);
    }
  }
  lines.push("");
  lines.push("## Missing in changed (passed in baseline)");
  lines.push("");
  if (missingChanged.length === 0) {
    lines.push("None.");
  } else {
    for (const m of missingChanged) {
      lines.push(`- \`${m.task}\` (${m.model}): baseline=pass, changed=MISSING`);
    }
  }
  lines.push("");
  lines.push("## Missing in baseline (passed in changed)");
  lines.push("");
  if (missingBaseline.length === 0) {
    lines.push("None.");
  } else {
    for (const m of missingBaseline) {
      lines.push(`- \`${m.task}\` (${m.model}): baseline=MISSING, changed=pass`);
    }
  }
  lines.push("");
  lines.push("## Missing cells (all directions)");
  lines.push("");
  if (missingCells.length === 0) {
    lines.push("None.");
  } else {
    for (const m of missingCells) {
      lines.push(
        `- \`${m.task}\` (${m.model}): missing in ${m.direction} (baseline=${m.baselineStatus ?? "-"}, changed=${m.changedStatus ?? "-"})`,
      );
    }
  }
  lines.push("");
  lines.push("## Usage reports (R4)");
  lines.push("");
  lines.push(...usageReportMarkdownLines(usageReports.baseline, { heading: `### Usage report: ${baseline}` }));
  lines.push("");
  lines.push(...usageReportMarkdownLines(usageReports.changed, { heading: `### Usage report: ${changed}` }));
  lines.push("");
  lines.push(
    `Same-model claim across states: ${usageComparison.sameModelClaim ? "allowed" : `no (${usageComparison.reasons.join(", ")})`}.`,
  );
  lines.push("");
  lines.push(...verifiedCostMarkdownLines(verifiedCost));

  const out = outArg ?? path.join(resultsDir, `compare-${baseline}-vs-${changed}.json`);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`);
  const md = out.replace(/\.json$/, ".md");
  fs.writeFileSync(md, `${lines.join("\n")}\n`);
  console.log(lines.join("\n"));
  console.log(`\nwrote ${out}\nwrote ${md}`);
  if (!zeroRegressionGate) {
    process.exitCode = 1;
  }
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.out && !args.out.endsWith(".json")) throw new Error("--out must end with .json");
  if (args.state && args.compare) throw new Error("--state and --compare are mutually exclusive");
  if (args.help || (!args.state && !args.compare)) {
    console.log(usage());
    process.exit(args.help ? 0 : 1);
  }

  const resultsDir = args.resultsDir ?? path.join(BENCH_DIR, "results");
  if (args.compare) {
    compareStates(args.compare, resultsDir, args.out);
  } else {
    summarizeSingleState(args.state, resultsDir, args.out);
  }
}

try {
  main();
} catch (err) {
  console.error(`summarize: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
}
