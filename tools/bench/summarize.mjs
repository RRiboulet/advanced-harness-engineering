#!/usr/bin/env node
// Aggregate one state's cells or compare two states side-by-side.
//
//   node tools/bench/summarize.mjs --state baseline
//   node tools/bench/summarize.mjs --state baseline --out tools/bench/results/baseline/summary.json
//   node tools/bench/summarize.mjs --compare baseline changed
//   node tools/bench/summarize.mjs --compare baseline changed --results-dir /tmp/bench-results
//
// The per-cell files stay authoritative; this is the view a human reads.

import fs from "node:fs";
import path from "node:path";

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
  return { root, cells };
}

function summarizeSingleState(state, resultsDir, outArg) {
  const { root, cells } = loadStateCells(resultsDir, state);

  const rows = cells.map((cell) => ({
    task: cell.cell.task,
    model: cell.cell.model,
    wallS: Number((cell.wallMs / 1000).toFixed(1)),
    calls: cell.metrics.toolCallCount,
    longestMs: Math.round(cell.metrics.longestToolMs),
    tokens: cell.metrics.tokens,
    errors: cell.metrics.errors,
    passed: effectivePassed(cell),
    checkPassed: typeof cell.check?.passed === "boolean" ? cell.check.passed : null,
    oraclePassed: cell.oracleCheck ? (typeof cell.oracleCheck.passed === "boolean" ? cell.oracleCheck.passed : null) : null,
    suite: cell.suite ?? null,
    timedOut: cell.timedOut,
    head: cell.repoState?.head?.slice(0, 7) ?? "",
  }));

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
  lines.push("| task | model | wall s | calls | longest ms | tokens | errors | check | suite |");
  lines.push("|---|---|---|---|---|---|---|---|---|");
  for (const row of rows) {
    const suite = row.suite ? `${row.suite.passed}/${row.suite.failed}${row.suite.green ? "" : " red"}` : "-";
    lines.push(
      `| ${row.task} | ${row.model.replace("dbx/", "")} | ${row.wallS} | ${row.calls} | ${row.longestMs} | ${row.tokens} | ${row.errors} | ${row.passed ? "pass" : `FAIL${row.timedOut ? " (timeout)" : ""}`} | ${suite} |`,
    );
  }
  lines.push("");
  lines.push("`check` means the task was completed; `suite` is the runner's own pass/fail count when the task reports one. A red suite with a passing check is a completed task that measured a red suite, not a green one.");
  lines.push("");
  lines.push("Each model contributes **one** run per task, so a median across models is not a distribution. Treat wall-time differences below ~2x as noise until there is a second run.");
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

  const summary = { schemaVersion: 1, state, generatedAt: new Date().toISOString(), cells: rows };
  const out = outArg ?? path.join(root, "summary.json");
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, `${JSON.stringify(summary, null, 2)}\n`);
  const md = out.replace(/\.json$/, ".md");
  fs.writeFileSync(md, `${lines.join("\n")}\n`);
  console.log(lines.join("\n"));
  console.log(`\nwrote ${out}\nwrote ${md}`);
}

function effectivePassed(cell) {
  if (typeof cell.overallPassed === "boolean") return cell.overallPassed;
  if (typeof cell.check?.passed === "boolean") return cell.check.passed;
  return null;
}

function extractCellMetrics(cell) {
  const orch = cell.metrics?.orchestration;
  return {
    passed: effectivePassed(cell),
    checkPassed: typeof cell.check?.passed === "boolean" ? cell.check.passed : null,
    oraclePassed: cell.oracleCheck ? (typeof cell.oracleCheck.passed === "boolean" ? cell.oracleCheck.passed : null) : null,
    wallS: typeof cell.wallMs === "number" ? Number((cell.wallMs / 1000).toFixed(1)) : null,
    tokens: typeof cell.metrics?.tokens === "number" ? cell.metrics.tokens : null,
    cost: typeof cell.metrics?.cost === "number" ? cell.metrics.cost : null,
    orchestration: {
      subagentSpawns: typeof orch?.subagentSpawns === "number" ? orch.subagentSpawns : 0,
      subagentErrors: typeof orch?.subagentErrors === "number" ? orch.subagentErrors : 0,
      delegationBlocks: typeof orch?.delegationBlocks === "number" ? orch.delegationBlocks : 0,
    },
  };
}

function computeDelta(base, chg) {
  return {
    wallS: base.wallS !== null && chg.wallS !== null ? Number((chg.wallS - base.wallS).toFixed(1)) : null,
    tokens: base.tokens !== null && chg.tokens !== null ? chg.tokens - base.tokens : null,
    cost: base.cost !== null && chg.cost !== null ? Number((chg.cost - base.cost).toFixed(6)) : null,
    subagentSpawns: chg.orchestration.subagentSpawns - base.orchestration.subagentSpawns,
    subagentErrors: chg.orchestration.subagentErrors - base.orchestration.subagentErrors,
    delegationBlocks: chg.orchestration.delegationBlocks - base.orchestration.delegationBlocks,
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
  return `${fmtNum(b, digits)} -> ${fmtNum(c, digits)} (${fmtSigned(d, digits)})`;
}

function fmtPass(passed) {
  if (passed === true) return "pass";
  if (passed === false) return "FAIL";
  return "?";
}

function compareStates({ baseline, changed }, resultsDir, outArg) {
  const baseLoaded = loadStateCells(resultsDir, baseline);
  const chgLoaded = loadStateCells(resultsDir, changed);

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
    const delta = baseMetrics && chgMetrics ? computeDelta(baseMetrics, chgMetrics) : null;

    const regression = Boolean(baseMetrics?.passed === true && chgMetrics?.passed === false);
    const improvement = Boolean(baseMetrics?.passed === false && chgMetrics?.passed === true);
    if (improvement) improvements++;

    if (regression) {
      regressions.push({
        task,
        model,
        baselinePassed: baseMetrics.passed,
        changedPassed: chgMetrics.passed,
      });
    }

    if (presence === "baseline-only" && baseMetrics?.passed === true) {
      missingChanged.push({
        task,
        model,
        baselinePassed: baseMetrics.passed,
      });
    }

    rows.push({
      task,
      model,
      presence,
      regression,
      improvement,
      baseline: baseMetrics,
      changed: chgMetrics,
      delta,
    });
  }

  const zeroRegressionGate = regressions.length === 0 && baselineOnlyCells === 0;
  const generatedAt = new Date().toISOString();

  const report = {
    schemaVersion: 1,
    mode: "compare",
    baseline,
    changed,
    generatedAt,
    zeroRegressionGate,
    summary: {
      totalCells: rows.length,
      matchedCells,
      baselineOnlyCells,
      changedOnlyCells,
      regressions: regressions.length,
      missingChanged: missingChanged.length,
      improvements,
    },
    regressions,
    missingChanged,
    cells: rows,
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
  lines.push(
    `Zero-regression gate: ${zeroRegressionGate ? "PASS (0 regressions)" : `FAIL (${gateReasons.join(", ")})`}.`,
  );
  lines.push("");
  lines.push("| task | model | status | pass (base -> chg) | wall s | tokens | cost | spawns | subagent err | del blocks |");
  lines.push("|---|---|---|---|---|---|---|---|---|---|");

  for (const row of rows) {
    const b = row.baseline;
    const c = row.changed;
    const d = row.delta;
    const fmtStagePass = (m) => {
      if (!m) return "-";
      const overall = fmtPass(m.passed);
      if (m.oraclePassed === null || m.oraclePassed === undefined) return overall;
      return `${overall} (c:${fmtPass(m.checkPassed)}/o:${fmtPass(m.oraclePassed)})`;
    };
    let passText;
    if (row.presence === "baseline-only") passText = `${fmtStagePass(b)} -> -`;
    else if (row.presence === "changed-only") passText = `- -> ${fmtStagePass(c)}`;
    else if (row.regression) passText = `${fmtStagePass(b)} -> ${fmtStagePass(c)} (REGRESSION)`;
    else if (row.improvement) passText = `${fmtStagePass(b)} -> ${fmtStagePass(c)} (improved)`;
    else passText = `${fmtStagePass(b)} -> ${fmtStagePass(c)}`;

    lines.push(
      `| ${row.task} | ${row.model.replace("dbx/", "")} | ${row.presence} | ${passText} | ${fmtPair(b?.wallS ?? null, c?.wallS ?? null, d?.wallS ?? null, 1)} | ${fmtPair(b?.tokens ?? null, c?.tokens ?? null, d?.tokens ?? null)} | ${fmtPair(b?.cost ?? null, c?.cost ?? null, d?.cost ?? null, 4)} | ${fmtPair(b?.orchestration.subagentSpawns ?? null, c?.orchestration.subagentSpawns ?? null, d?.subagentSpawns ?? null)} | ${fmtPair(b?.orchestration.subagentErrors ?? null, c?.orchestration.subagentErrors ?? null, d?.subagentErrors ?? null)} | ${fmtPair(b?.orchestration.delegationBlocks ?? null, c?.orchestration.delegationBlocks ?? null, d?.delegationBlocks ?? null)} |`,
    );
  }

  lines.push("");
  lines.push("## Regressions");
  lines.push("");
  if (regressions.length === 0) {
    lines.push("None.");
  } else {
    for (const r of regressions) {
      lines.push(`- \`${r.task}\` (${r.model.replace("dbx/", "")}): baseline=pass, changed=FAIL`);
    }
  }

  lines.push("");
  lines.push("## Missing in changed (passed in baseline)");
  lines.push("");
  if (missingChanged.length === 0) {
    lines.push("None.");
  } else {
    for (const m of missingChanged) {
      lines.push(`- \`${m.task}\` (${m.model.replace("dbx/", "")}): baseline=pass, changed=MISSING`);
    }
  }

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
