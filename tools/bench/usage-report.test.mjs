// Offline R4 usage-report tests: synthetic records only. No live model,
// provider, credential, network, historical result or ledger edits.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

import { authorizationCellKey } from "./lib/authorization.mjs";
import { GRADER_CASE_REPORT_PROTOCOL } from "./lib/case-results.mjs";
import { buildCellAccounting, collectSubagentAccounting, summarizeEvents } from "./lib/events.mjs";
import { attachEvidenceEnvelope, candidateBindingsFromIdentity, readEvidenceEnvelope } from "./lib/evidence-envelope.mjs";
import { candidateBindingsDigest } from "./lib/candidate-replay.mjs";
import { buildUsageReport, formatUsageReportMarkdown, projectCellUsage } from "./lib/usage-report.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "../..");
const CLU = path.join(REPO_ROOT, "tools", "bench", "summarize.mjs");
const MODEL = "fixture/model";
const MODEL_DIR = encodeURIComponent(MODEL);
const SCRATCH = [];
after(() => {
  for (const dir of SCRATCH) rmSync(dir, { recursive: true, force: true });
});

function scratch(prefix) {
  const dir = mkdtempSync(path.join(os.tmpdir(), `bench-usage-${prefix}-`));
  SCRATCH.push(dir);
  return dir;
}

function usage(input, cacheRead = 0, cacheWrite = 0, output = 0, cost = 0.001) {
  return {
    input,
    cacheRead,
    cacheWrite,
    output,
    totalTokens: input + cacheRead + cacheWrite + output,
    cost: { total: cost },
  };
}

function parentRecords({ id, toolCalls = 0, usage: u }) {
  const content = [{ type: "text", text: "done" }];
  for (let i = 0; i < toolCalls; i++) {
    content.unshift({ type: "toolCall", id: `call-${i + 1}`, name: "subagent", arguments: { role: "coder", task: `work-${i + 1}` } });
  }
  return [
    { type: "session", id },
    { type: "model_change", id: "mc-parent", provider: "fixture", modelId: "model" },
    {
      type: "message",
      id: "parent-assistant",
      message: { role: "assistant", provider: "fixture", model: "model", content, usage: u },
    },
  ];
}

function workerInput({ id, usage: u, tokensKnown = true, observedTotalTokens = null, incomplete = false, parentWorkerId = null, source = "child-session" }) {
  const known = tokensKnown === true;
  const values = {
    totalTokens: known ? u.totalTokens : null,
    freshTokens: known ? u.input : null,
    cachedTokens: known ? u.cacheRead : null,
    cacheWriteTokens: known ? u.cacheWrite : null,
    outputTokens: known ? u.output : null,
    cost: known ? u.cost.total : null,
    known,
    observedTotalTokens: observedTotalTokens ?? u.totalTokens,
  };
  return {
    id,
    role: "coder",
    parentWorkerId,
    provider: "fixture",
    model: "model",
    identity: "fixture/model",
    identities: ["fixture/model"],
    tokens: values,
    tokensKnown: known,
    toolCalls: known ? 0 : null,
    toolCallsByName: known ? {} : null,
    errors: known ? 0 : null,
    malformed: false,
    truncated: false,
    incomplete,
    missingSession: false,
    source,
  };
}


function captureEvidenceFor(identity) {
  const digest = "c".repeat(64);
  return {
    captureVersion: 1,
    state: "replayable",
    replayable: true,
    reasonCodes: [],
    opaqueRef: `candidate-capture:${"d".repeat(64)}`,
    baseHead: "1".repeat(40),
    baseTree: "2".repeat(40),
    candidateDigest: digest,
    postCheckDigest: digest,
    counts: { files: 1, directories: 1, bytes: 10 },
    bindingsDigest: candidateBindingsDigest(candidateBindingsFromIdentity(identity)),
  };
}

function attachWithCapture(record, { identity, caseResults }) {
  return attachEvidenceEnvelope(record, {
    identity,
    caseResults,
    sections: { capture: captureEvidenceFor(identity) },
  });
}

function makeRecord({
  task = "task-1",
  model = MODEL,
  state = "baseline",
  arm = "vanilla",
  parentUsage = usage(100, 800, 20, 80, 0.01),
  workers = [],
  spawns,
  pass = true,
  caseResults,
  convention = null,
  authId = "auth-fixture-1",
  extra = {},
} = {}) {
  const toolCalls = spawns ?? workers.filter((worker) => !worker.parentWorkerId).length;
  const summary = summarizeEvents(parentRecords({ id: "parent-1", toolCalls, usage: parentUsage }));
  const accounting = buildCellAccounting({
    protocolModel: model,
    summary,
    subagentAccounting: {
      workers,
      captureComplete: true,
      parentSessionModels: null,
      parentTraceAvailable: true,
      captureIssues: [],
    },
    captureComplete: true,
  });
  if (convention !== null) accounting.usageConvention = convention;
  const parentCost = summary.usageAccounting.costKnown ? summary.usageAccounting.cost : null;
  const workerCosts = workers.map((worker) => (worker.tokensKnown ? worker.tokens.cost : null));
  const workerCostKnown = workerCosts.every((value) => typeof value === "number" && Number.isFinite(value));
  const cost = parentCost !== null && workerCostKnown ? parentCost + workerCosts.reduce((sum, value) => sum + value, 0) : null;
  const metrics = {
    tokens: accounting.tokens.known ? accounting.tokens.total : accounting.tokens.observedParentTokens ?? null,
    freshTokens: summary.freshTokens,
    cachedTokens: summary.cachedTokens,
    cacheWriteTokens: summary.cacheWriteTokens,
    outputTokens: summary.outputTokens,
    cost: cost ?? 0,
    errors: summary.errors,
    toolCallCount: summary.toolCallCount,
    humanInterventions: 0,
    rework: 0,
    orchestration: summary.orchestration,
  };
  const snapshotTreeHash = "a".repeat(40);
  const permissions = { runner: "pi", arm, approval: "default" };
  const identity = {
    authorizationId: authId,
    planFingerprint: "9".repeat(64),
    cellKey: authorizationCellKey({ runner: "pi", arm, model, task }),
    fixtureTree: { fixture: null, declaredHash: null, snapshotTreeHash },
    harnessRevision: { commit: "1".repeat(40), treeHash: "2".repeat(40), dirty: false },
    promptSha256: "3".repeat(64),
    instructionSha256: "4".repeat(64),
    graderSha256: "5".repeat(64),
    testManifestSha256: caseResults?.manifest?.hash ?? null,
    modelRoute: { model, arm, runner: "pi", guidance: "none", candidate: false },
    toolPermissions: permissions,
    timeoutPolicy: { timeoutMs: 1000, override: null, disabled: false },
  };
  const record = {
    schemaVersion: 1,
    cell: { task, model, state },
    runner: "pi",
    arm,
    runnerStatus: "completed",
    exitCode: 0,
    timedOut: false,
    signal: null,
    status: pass ? "accepted" : "failed",
    overallPassed: pass,
    check: { status: pass ? "passed" : "failed", assessed: true, passed: pass },
    protocol: {
      version: 1,
      model,
      arm,
      runner: "pi",
      guidance: "none",
      candidate: false,
      snapshot: { treeHash: snapshotTreeHash, clean: true },
      promptSha256: identity.promptSha256,
      checkSha256: identity.graderSha256,
      permissions,
      revision: identity.harnessRevision,
    },
    metrics,
    accounting,
    wallMs: 1000,
    startedAt: "2027-01-01T00:00:00.000Z",
    humanInterventions: 0,
    rework: 0,
    ...extra,
  };
  const defaultCases = caseResults ?? {
    status: "unavailable",
    protocol: null,
    manifest: null,
    complete: null,
    allPassed: null,
    counts: null,
    cases: [],
    reasons: ["case-details-unavailable"],
  };
  return attachWithCapture(record, { identity, caseResults: defaultCases });
}

function structuredCases({ manifest, outcomes, failed }) {
  const cases = outcomes.map((outcome, index) => ({
    id: manifest.cases[index].id,
    ...(manifest.cases[index].parentId ? { parentId: manifest.cases[index].parentId } : {}),
    outcome,
    durationMs: 5,
    ...(outcome === "failed" ? { reason: "assertion-failed" } : {}),
  }));
  const counts = { total: cases.length, passed: 0, failed: 0, skipped: 0, todo: 0, cancelled: 0, missing: 0 };
  for (const entry of cases) counts[entry.outcome] += 1;
  return {
    status: "complete",
    protocol: GRADER_CASE_REPORT_PROTOCOL,
    manifest: { version: manifest.version, hash: manifest.hash, protocol: manifest.protocol, caseCount: manifest.caseCount },
    complete: true,
    counts,
    cases,
    reasons: failed ? ["cases-not-all-passed"] : [],
  };
}

function writeResult(resultsDir, state, record, fileTask = record.cell.task) {
  const dir = path.join(resultsDir, state, encodeURIComponent(record.cell.model));
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, `${fileTask}.json`), `${JSON.stringify(record, null, 2)}\n`);
}

function runSummarize(resultsDir, ...args) {
  return spawnSync(process.execPath, [CLU, ...args, "--results-dir", resultsDir], { encoding: "utf8" });
}

test("event parser -> saved result -> CLI summary reconciles 100 + 800 + 20 + 80 = 1,000 with parent/worker/combined breakdown", () => {
  const root = scratch("parser-cli");
  const agentDir = path.join(root, "agent");
  const sessionDir = path.join(root, "sessions");
  const parentId = "parent-e2e";
  mkdirSync(sessionDir, { recursive: true });
  const parentUsage = usage(60, 400, 10, 40, 0.006);
  const parent = parentRecords({ id: parentId, toolCalls: 1, usage: parentUsage });
  parent.push(
    { type: "message", id: "result-1", message: { role: "toolResult", toolCallId: "call-1", toolName: "subagent", isError: false, details: { id: "worker-e2e" }, content: [{ type: "text", text: "ok" }] } },
  );
  writeFileSync(path.join(sessionDir, `2027-01-01T00-00-00-000Z_${parentId}.jsonl`), `${parent.map((r) => JSON.stringify(r)).join("\n")}\n`);
  const runDir = path.join(agentDir, "subagents", parentId, "worker-e2e");
  const workerSessionDir = path.join(runDir, "session");
  mkdirSync(workerSessionDir, { recursive: true });
  writeFileSync(path.join(runDir, "brief.json"), JSON.stringify({ roleId: "coder" }));
  const workerUsage = usage(40, 400, 10, 40, 0.004);
  const workerRecords = [
    { type: "session", id: "worker-e2e" },
    { type: "model_change", id: "mc-worker", provider: "fixture", modelId: "model" },
    { type: "message", id: "worker-turn", message: { role: "assistant", provider: "fixture", model: "model", content: [{ type: "text", text: "done" }], usage: workerUsage } },
  ];
  writeFileSync(path.join(workerSessionDir, `2027-01-01T00-00-01-000Z_worker-e2e.jsonl`), `${workerRecords.map((r) => JSON.stringify(r)).join("\n")}\n`);

  const summary = summarizeEvents(parent);
  const sub = collectSubagentAccounting({ parentSessionId: parentId, agentDir, parentSessionDir: sessionDir });
  const accounting = buildCellAccounting({ protocolModel: MODEL, summary, subagentAccounting: sub, captureComplete: true });
  assert.equal(accounting.captureComplete, true, JSON.stringify(accounting.tokens.unknownReasons));
  assert.equal(accounting.tokens.known, true);
  assert.equal(accounting.tokens.total, 1000);

  const record = makeRecord({ task: "usage-e2e", parentUsage, workers: [], spawns: 0 });
  // Replace with the real event-parser accounting, preserving the envelope.
  record.accounting = accounting;
  record.metrics.tokens = accounting.tokens.total;
  record.metrics.freshTokens = 100;
  record.metrics.cachedTokens = 800;
  record.metrics.cacheWriteTokens = 20;
  record.metrics.outputTokens = 80;
  record.metrics.cost = 0.01;
  const identity = {
    authorizationId: "auth-fixture-1",
    planFingerprint: "9".repeat(64),
    cellKey: authorizationCellKey({ runner: "pi", arm: "vanilla", model: MODEL, task: "usage-e2e" }),
    fixtureTree: { fixture: null, declaredHash: null, snapshotTreeHash: "a".repeat(40) },
    harnessRevision: { commit: "1".repeat(40), treeHash: "2".repeat(40), dirty: false },
    promptSha256: "3".repeat(64),
    instructionSha256: "4".repeat(64),
    graderSha256: "5".repeat(64),
    testManifestSha256: null,
    modelRoute: { model: MODEL, arm: "vanilla", runner: "pi", guidance: "none", candidate: false },
    toolPermissions: { runner: "pi", arm: "vanilla", approval: "default" },
    timeoutPolicy: { timeoutMs: 1000, override: null, disabled: false },
  };
  const finalRecord = attachWithCapture(record, {
    identity,
    caseResults: { status: "unavailable", protocol: null, manifest: null, complete: null, allPassed: null, counts: null, cases: [], reasons: ["case-details-unavailable"] },
  });
  const resultsDir = path.join(root, "results");
  writeResult(resultsDir, "pilot", finalRecord);
  const res = runSummarize(resultsDir, "--state", "pilot");
  assert.equal(res.status, 0, `${res.stderr}\n${res.stdout}`);
  const summaryJson = JSON.parse(readFileSync(path.join(resultsDir, "pilot", "summary.json"), "utf8"));
  const usageReport = summaryJson.usageReport;
  assert.equal(usageReport.attempts, 1);
  assert.equal(usageReport.passes, 1);
  assert.equal(usageReport.verifiedWins, 1);
  assert.equal(usageReport.failures, 0);
  assert.equal(usageReport.tokens.parent.freshInput, 60);
  assert.equal(usageReport.tokens.parent.cacheRead, 400);
  assert.equal(usageReport.tokens.parent.cacheWrite, 10);
  assert.equal(usageReport.tokens.parent.output, 40);
  assert.equal(usageReport.tokens.parent.total, 510);
  assert.equal(usageReport.tokens.workers.freshInput, 40);
  assert.equal(usageReport.tokens.workers.cacheRead, 400);
  assert.equal(usageReport.tokens.workers.cacheWrite, 10);
  assert.equal(usageReport.tokens.workers.output, 40);
  assert.equal(usageReport.tokens.workers.total, 490);
  assert.equal(usageReport.tokens.combined.freshInput, 100);
  assert.equal(usageReport.tokens.combined.cacheRead, 800);
  assert.equal(usageReport.tokens.combined.cacheWrite, 20);
  assert.equal(usageReport.tokens.combined.output, 80);
  assert.equal(usageReport.tokens.combined.total, 1000);
  assert.equal(usageReport.tokens.combined.freshInput + usageReport.tokens.combined.cacheRead + usageReport.tokens.combined.cacheWrite + usageReport.tokens.combined.output, 1000);
  assert.equal(usageReport.cost.total, 0.01);
  assert.equal(usageReport.cost.perVerifiedWin.value, 0.01);
  assert.equal(usageReport.cost.perVerifiedWin.known, true);
  const md = readFileSync(path.join(resultsDir, "pilot", "summary.md"), "utf8");
  assert.match(md, /100/);
  assert.match(md, /800/);
  assert.match(md, /Usage report \(R4\)/);
});

test("missing cache categories stay null, zero usage stays zero, inclusive provider input is not double-counted, resumed workers count once", () => {
  const missing = makeRecord({ parentUsage: { totalTokens: 100, cost: { total: 0.005 } } });
  const missingUsage = projectCellUsage(missing);
  assert.equal(missingUsage.combined.total, 100, "known total stays known");
  assert.equal(missingUsage.combined.freshInput, null);
  assert.equal(missingUsage.combined.cacheRead, null);
  assert.equal(missingUsage.combined.cacheWrite, null);
  assert.equal(missingUsage.combined.output, null);
  assert.equal(missingUsage.combined.observed.total, 100);
  assert.ok(missingUsage.constraints.includes("category-fresh-input-missing"));
  assert.ok(missingUsage.constraints.includes("category-cache-read-missing"));

  const zero = makeRecord({ parentUsage: usage(0, 0, 0, 0, 0) });
  const zeroUsage = projectCellUsage(zero);
  assert.equal(zeroUsage.combined.total, 0);
  assert.equal(zeroUsage.combined.freshInput, 0);
  assert.equal(zeroUsage.combined.cacheRead, 0);
  assert.equal(zeroUsage.combined.cacheWrite, 0);
  assert.equal(zeroUsage.combined.output, 0);
  assert.equal(zeroUsage.cost.total, 0);
  assert.equal(zeroUsage.reconciliation.status, "known");

  const inclusive = makeRecord({ parentUsage: { input: 920, cacheRead: 800, cacheWrite: 20, output: 80, totalTokens: 1000, cost: { total: 0.01 } }, convention: "input-includes-cache" });
  const inclusiveUsage = projectCellUsage(inclusive);
  assert.equal(inclusiveUsage.convention.input, "inclusive");
  assert.equal(inclusiveUsage.parent.freshInput, 100, "inclusive raw input must subtract cache read/write once");
  assert.equal(inclusiveUsage.combined.freshInput, 100);
  assert.equal(inclusiveUsage.combined.cacheRead, 800);
  assert.equal(inclusiveUsage.combined.cacheWrite, 20);
  assert.equal(inclusiveUsage.combined.output, 80);
  assert.equal(inclusiveUsage.combined.total, 1000);
  assert.equal(inclusiveUsage.combined.freshInput + inclusiveUsage.combined.cacheRead + inclusiveUsage.combined.cacheWrite + inclusiveUsage.combined.output, 1000);

  const resumed = makeRecord({
    parentUsage: usage(10, 0, 0, 5, 0.001),
    spawns: 1,
    workers: [
      workerInput({ id: "worker-root", usage: usage(10, 5, 0, 5, 0.001) }),
      workerInput({ id: "worker-continuation", parentWorkerId: "worker-root", usage: usage(15, 5, 0, 5, 0.002) }),
    ],
  });
  const resumedUsage = projectCellUsage(resumed);
  assert.equal(resumedUsage.workers.total, 45, "both worker segments count exactly once");
  assert.equal(resumedUsage.workers.freshInput, 25);
  assert.equal(resumedUsage.workers.cacheRead, 10);
  assert.equal(resumedUsage.workers.output, 10);
  assert.equal(resumedUsage.combined.total, 60);
  assert.equal(resumedUsage.reconciliation.status, "known");
});

test("partial worker keeps observed lower bound separate from verified counts and suppresses cost per verified win", () => {
  const partial = makeRecord({
    parentUsage: usage(20, 0, 0, 10, 0.002),
    workers: [
      workerInput({ id: "worker-complete", usage: usage(30, 5, 0, 5, 0.003) }),
      workerInput({ id: "worker-partial", usage: usage(70, 0, 0, 0, 0.004), tokensKnown: false, observedTotalTokens: 70, incomplete: true }),
    ],
  });
  const projected = projectCellUsage(partial);
  assert.equal(projected.reconciliation.status, "unknown");
  assert.equal(projected.parent.total, 30, "known parent bucket remains visible");
  assert.equal(projected.workers.total, null);
  assert.equal(projected.combined.total, null);
  assert.equal(projected.combined.freshInput, null);
  assert.equal(projected.observed.parent.total, 30);
  assert.equal(projected.observed.workers.total, 110);
  assert.equal(projected.observed.combined.total, 140);
  assert.ok(projected.constraints.includes("worker-session-incomplete"));
  assert.equal(projected.verifiedWin, false);
  const report = buildUsageReport([partial], { state: "partial" });
  assert.equal(report.attempts, 1);
  assert.equal(report.verifiedWins, 0);
  assert.equal(report.tokens.combined.total, null);
  assert.equal(report.tokens.combined.observed.total, 140);
  assert.equal(report.tokens.workers.observed.total, 110);
  assert.equal(report.cost.perVerifiedWin.known, false);
  assert.equal(report.cost.perVerifiedWin.value, null);
  assert.ok(report.cost.perVerifiedWin.reasons.includes("zero-verified-wins"));
});

test("unexplained totals/provider/ledger discrepancies remain unknown and inputs are never mutated", () => {
  const mismatched = makeRecord({ task: "mismatch", parentUsage: usage(100, 800, 20, 80, 0.01) });
  mismatched.accounting.tokens.total = 1010;
  const before = JSON.stringify(mismatched);
  const projected = projectCellUsage(mismatched);
  assert.equal(projected.reconciliation.status, "unknown");
  assert.ok(projected.reconciliation.reasons.includes("category-total-mismatch"));
  assert.equal(projected.combined.total, null, "category/provider mismatch cannot remain a verified total");
  assert.equal(projected.combined.freshInput, null);
  assert.equal(projected.reported.total, 1010);
  assert.equal(projected.reported.categorySum, 1000);
  assert.equal(projected.verifiedWin, false);
  const report = buildUsageReport([mismatched], { state: "mismatch" });
  assert.equal(report.cost.perVerifiedWin.known, false);
  assert.ok(report.constraints.codes.includes("category-total-mismatch"));
  assert.equal(JSON.stringify(mismatched), before, "reporting must not mutate records");

  const valid = makeRecord({ task: "ledger", parentUsage: usage(100, 800, 20, 80, 0.01), authId: "auth-ledger-1" });
  const cellKey = authorizationCellKey({ runner: "pi", arm: "vanilla", model: MODEL, task: "ledger" });
  const goodLedger = {
    version: 1,
    authorizationId: "auth-ledger-1",
    recordHash: "f".repeat(64),
    usedCells: [cellKey],
    pending: null,
    committed: [
      {
        cellKey,
        state: "baseline",
        model: MODEL,
        task: "ledger",
        arm: "vanilla",
        runner: "pi",
        resultPath: "baseline/x/ledger.json",
        reservationTokens: 2000,
        usage: { known: true, totalTokens: 1000, unknownReasons: [] },
      },
    ],
  };
  const goodBefore = JSON.stringify(goodLedger);
  const goodReport = buildUsageReport([valid], { state: "baseline", ledgers: [goodLedger] });
  const goodCell = goodReport.cells[0];
  assert.equal(goodCell.reconciliation.status, "known");
  assert.equal(goodCell.reconciliation.ledgerMatched, true);
  assert.equal(goodCell.combined.total, 1000);
  assert.equal(goodReport.ledger.matchedCells, 1);
  assert.equal(goodReport.ledger.totalTokens, 1000);
  assert.equal(goodReport.ledger.reservationUnitsChanged, false);
  assert.equal(JSON.stringify(goodLedger), goodBefore, "reporting must not mutate ledger or reservation units");

  const badLedger = JSON.parse(JSON.stringify(goodLedger));
  badLedger.committed[0].usage.totalTokens = 999;
  const badReport = buildUsageReport([valid], { state: "baseline", ledgers: [badLedger] });
  const badCell = badReport.cells[0];
  assert.equal(badCell.reconciliation.status, "unknown");
  assert.ok(badCell.reconciliation.reasons.includes("ledger-total-mismatch"));
  assert.equal(badCell.combined.total, null);
  assert.equal(badCell.combined.freshInput, null);
  assert.equal(badCell.verifiedWin, false);
  assert.equal(badReport.cost.perVerifiedWin.known, false);
  const ledgerMd = formatUsageReportMarkdown(badReport).join("\n");
  assert.match(ledgerMd, /ledger-total-mismatch/);
});

test("cost per verified win includes failed attempts and is suppressed for unknown cost or zero wins", () => {
  const winner = makeRecord({ task: "win", parentUsage: usage(100, 0, 0, 50, 0.1) });
  const failed = makeRecord({ task: "fail", parentUsage: usage(100, 0, 0, 50, 0.3), pass: false });
  const report = buildUsageReport([winner, failed], { state: "cost" });
  assert.equal(report.attempts, 2);
  assert.equal(report.passes, 1);
  assert.equal(report.verifiedWins, 1);
  assert.equal(report.failures, 1);
  assert.equal(report.failureDetails.length, 1);
  assert.equal(report.failureDetails[0].task, "fail");
  assert.equal(report.cost.total, 0.4);
  assert.equal(report.cost.perVerifiedWin.known, true);
  assert.equal(report.cost.perVerifiedWin.value, 0.4, "failed attempt cost is included in the numerator");

  const unknownCost = makeRecord({ task: "unknown-cost", parentUsage: usage(20, 0, 0, 10, 0.1), pass: false });
  unknownCost.accounting.parent.tokens.cost = null;
  const unknownReport = buildUsageReport([winner, unknownCost], { state: "unknown-cost" });
  assert.equal(unknownReport.cost.perVerifiedWin.known, false);
  assert.equal(unknownReport.cost.perVerifiedWin.value, null);
  assert.ok(unknownReport.cost.perVerifiedWin.reasons.includes("cost-unknown"));

  const zeroWins = buildUsageReport([failed], { state: "zero-wins" });
  assert.equal(zeroWins.verifiedWins, 0);
  assert.equal(zeroWins.cost.perVerifiedWin.value, null);
  assert.ok(zeroWins.cost.perVerifiedWin.reasons.includes("zero-verified-wins"));
  assert.match(zeroWins.limitations.join("\n"), /minimum of one verified win/i);
});

test("mixed routes and protocols are never pooled and report route differences with sample sizes", () => {
  const first = makeRecord({ task: "task-a", parentUsage: usage(100, 0, 0, 50, 0.01) });
  const second = makeRecord({ task: "task-b", model: "other/model", parentUsage: usage(20, 0, 0, 10, 0.02) });
  // Change actual captured identity and protocol route for second record to a different model.
  second.cell.model = "other/model";
  second.protocol.model = "other/model";
  second.accounting.protocolModel = "other/model";
  second.accounting.parent.provider = "other";
  second.accounting.parent.model = "model";
  second.accounting.parent.identity = "other/model";
  second.accounting.parent.identities = ["other/model"];
  second.accounting.workers = [];
  second.accounting.models = { ...second.accounting.models, status: "verified-match" };
  second.evidence.identity.cellKey = authorizationCellKey({ runner: "pi", arm: "vanilla", model: "other/model", task: "task-b" });
  second.evidence.identity.modelRoute.model = "other/model";
  const report = buildUsageReport([first, second], { state: "mixed-routes" });
  assert.equal(report.routes.length, 2, "incompatible routes must be separate route groups");
  assert.deepEqual(report.routes.map((route) => route.sampleSize), [1, 1]);
  assert.equal(report.mixedRoutes, true);
  assert.equal(report.sameModelClaim, false);
  assert.ok(report.sameModelClaimReasons.includes("mixed-routes"));
  const modelDiff = report.routeDifferences.dimensions.model;
  assert.deepEqual(modelDiff.map((entry) => entry.value).sort(), [MODEL, "other/model"].sort());
  assert.equal(report.routeDifferences.different, true);
  assert.equal(report.tokens.combined.total, 180, "global total is labeled pooled and cannot be a same-model claim");
  assert.equal(report.routes.reduce((sum, route) => sum + route.attempts, 0), 2);
  assert.equal(report.sampleSizes.routes, 2);
  assert.equal(report.sampleSizes.tasks, 2);
  assert.ok(report.constraints.codes.includes("mixed-routes"));

  const unsupported = makeRecord({ task: "task-c", parentUsage: usage(30, 0, 0, 10, 0.01) });
  unsupported.evidence.version = 99;
  const protocolReport = buildUsageReport([first, unsupported], { state: "mixed-protocols" });
  assert.equal(protocolReport.routes.length, 2, "unsupported envelope protocol must not pool with v1");
  assert.equal(protocolReport.mixedProtocols, true);
  assert.equal(protocolReport.sameModelClaim, false);
  assert.equal(protocolReport.unsupportedEvidenceCells, 1);
  assert.ok(protocolReport.constraints.codes.includes("mixed-protocols"));
  assert.ok(protocolReport.constraints.codes.includes("unsupported-evidence-version"));
});

test("real CLI summary emits sanitized case matrix, legacy compatibility, unsupported versions and empty-success distinction", () => {
  const resultsDir = scratch("cli-cases");
  const sentinel = "SENTINEL-RAW-diagnostics-9f3a";
  const manifest = { protocol: "grader-case-manifest-v1", version: 1, hash: "8".repeat(64), caseCount: 9, cases: Array.from({ length: 9 }, (_, i) => ({ id: `case-${i + 1}`, ...(i === 1 ? { name: "SENTINEL-display-label-7c2d" } : {}) })) };
  const outcomes = Array.from({ length: 9 }, (_, i) => (i === 1 || i === 4 ? "failed" : "passed"));
  const cases = structuredCases({ manifest, outcomes, failed: true });
  const failedRecord = makeRecord({
    task: "structured-fail",
    pass: false,
    caseResults: cases,
    extra: {
      prompt: `raw prompt ${sentinel}`,
      answer: `raw answer ${sentinel}`,
      stderrTail: `/private/path/${sentinel}`,
      check: { status: "failed", assessed: true, passed: false, outputTail: `noise ${sentinel} ${"N".repeat(2500)}` },
    },
  });
  // Re-attach because extra.check changed after the initial envelope.
  const structuredIdentity = failedRecord.evidence.identity;
  const structuredFinal = attachWithCapture(
    { ...failedRecord, evidence: undefined },
    { identity: structuredIdentity, caseResults: cases },
  );
  writeResult(resultsDir, "pilot", structuredFinal);

  const legacy = {
    schemaVersion: 1,
    cell: { task: "legacy-task", model: MODEL, state: "pilot" },
    runner: "pi",
    arm: "vanilla",
    runnerStatus: "completed",
    exitCode: 0,
    protocol: { model: MODEL, arm: "vanilla", runner: "pi" },
    metrics: { tokens: 123, freshTokens: 100, cachedTokens: 13, outputTokens: 10, cost: 0.01, toolCallCount: 2, errors: 0, humanInterventions: 0, rework: 0 },
    check: { passed: true, assessed: true, status: "passed" },
    overallPassed: true,
    status: "accepted",
    wallMs: 1000,
  };
  writeResult(resultsDir, "pilot", legacy);

  const unsupported = makeRecord({ task: "unsupported-version", parentUsage: usage(10, 0, 0, 5, 0.001) });
  unsupported.evidence.version = 99;
  writeResult(resultsDir, "pilot", unsupported);

  const emptyManifestHash = "7".repeat(64);
  const emptySuccess = makeRecord({ task: "empty-success", parentUsage: usage(10, 0, 0, 5, 0.001) });
  const emptyIdentity = { ...emptySuccess.evidence.identity, testManifestSha256: emptyManifestHash };
  const emptyCases = {
    status: "complete",
    protocol: GRADER_CASE_REPORT_PROTOCOL,
    manifest: null,
    complete: true,
    allPassed: true,
    counts: { total: 0, passed: 0, failed: 0, skipped: 0, todo: 0, cancelled: 0, missing: 0 },
    cases: [],
    reasons: [],
  };
  const emptyFinal = attachWithCapture(
    { ...emptySuccess, evidence: undefined, protocol: { ...emptySuccess.protocol, testManifest: { hash: emptyManifestHash } } },
    { identity: emptyIdentity, caseResults: emptyCases },
  );
  writeResult(resultsDir, "pilot", emptyFinal);

  const res = runSummarize(resultsDir, "--state", "pilot");
  assert.equal(res.status, 0, `${res.stderr}\n${res.stdout}`);
  const summary = JSON.parse(readFileSync(path.join(resultsDir, "pilot", "summary.json"), "utf8"));
  assert.equal(summary.schemaVersion, 1);
  assert.equal(summary.state, "pilot");
  assert.equal(summary.cells.length, 4);
  assert.ok(summary.verifiedCost, "legacy verifiedCost reader remains present");
  assert.ok(summary.usageReport, "usage report must be present");
  assert.equal(summary.cells.find((row) => row.task === "legacy-task").tokens, 123);
  const matrix = summary.usageReport.caseMatrix;
  const failedEntry = matrix.find((entry) => entry.task === "structured-fail");
  assert.equal(failedEntry.caseResults.status, "complete");
  assert.equal(failedEntry.caseResults.counts.total, 9);
  assert.equal(failedEntry.caseResults.counts.passed, 7);
  assert.equal(failedEntry.caseResults.counts.failed, 2);
  assert.deepEqual(
    failedEntry.caseResults.cases.filter((entry) => entry.outcome === "failed").map((entry) => entry.id),
    ["case-2", "case-5"],
  );
  assert.equal(failedEntry.caseResults.allPassed, false);
  assert.equal(failedEntry.verifiedWin, false);
  const legacyEntry = matrix.find((entry) => entry.task === "legacy-task");
  assert.equal(legacyEntry.caseResults.status, "legacy-absent");
  assert.equal(legacyEntry.caseResults.counts, null);
  assert.equal(legacyEntry.caseResults.available, false);
  const unsupportedEntry = matrix.find((entry) => entry.task === "unsupported-version");
  assert.equal(unsupportedEntry.caseResults.status, "unsupported-version");
  assert.equal(unsupportedEntry.verifiedWin, false);
  const emptyEntry = matrix.find((entry) => entry.task === "empty-success");
  assert.equal(emptyEntry.caseResults.status, "complete");
  assert.equal(emptyEntry.caseResults.counts.total, 0);
  assert.equal(emptyEntry.caseResults.cases.length, 0);
  assert.notEqual(emptyEntry.caseResults.status, "legacy-absent");
  assert.equal(summary.usageReport.unsupportedEvidenceCells, 1);
  assert.equal(summary.usageReport.legacyEvidenceCells, 1);

  const md = readFileSync(path.join(resultsDir, "pilot", "summary.md"), "utf8");
  assert.match(md, /case-2/);
  assert.match(md, /case-5/);
  const scan = [res.stdout, res.stderr, JSON.stringify(summary), md].join("\n");
  assert.ok(!scan.includes(sentinel), "report output must not leak raw diagnostics/prompts/paths");
  assert.ok(!scan.includes("SENTINEL-display-label-7c2d"), "untrusted display labels must never be published");
  assert.ok(!scan.includes("N".repeat(2001)), "unbounded diagnostics must not be copied");
});

test("report ordering is acceptance-first before time, tokens, cost and tool/worker counts", () => {
  const winner = makeRecord({ task: "win", parentUsage: usage(100, 800, 20, 80, 0.5) });
  const report = buildUsageReport([winner], { state: "ordered" });
  const keys = Object.keys(report);
  const order = ["attempts", "passes", "verifiedWins", "failures", "rework", "interventions", "timing", "tokens", "cost", "tools", "workers"];
  for (let i = 0; i < order.length - 1; i++) {
    assert.ok(keys.indexOf(order[i]) >= 0, `missing ${order[i]}`);
    assert.ok(
      keys.indexOf(order[i]) < keys.indexOf(order[i + 1]),
      `${order[i]} must precede ${order[i + 1]}: ${keys.join(",")}`,
    );
  }
  const md = formatUsageReportMarkdown(report).join("\n");
  assert.ok(md.indexOf("Attempts:") < md.indexOf("Time:"));
  assert.ok(md.indexOf("Time:") < md.indexOf("Tokens"));
  assert.ok(md.indexOf("Tokens") < md.indexOf("Cost"));
  assert.ok(md.indexOf("Cost") < md.indexOf("Tools"));
});


test("real CLI multi-arm report reconciles against a synthetic ledger read-only", () => {
  const resultsDir = scratch("cli-ledger");
  const authId = "auth-cli-ledger";
  const vanilla = makeRecord({
    task: "task-vanilla",
    arm: "vanilla",
    authId,
    parentUsage: usage(100, 800, 20, 80, 0.1),
  });
  const warn = makeRecord({
    task: "task-warn",
    arm: "current-warn",
    authId,
    parentUsage: usage(50, 0, 0, 20, 0.05),
  });
  writeResult(resultsDir, "pilot", vanilla);
  writeResult(resultsDir, "pilot", warn);
  const ledger = {
    version: 1,
    authorizationId: authId,
    recordHash: "e".repeat(64),
    pending: null,
    usedCells: [
      authorizationCellKey({ runner: "pi", arm: "vanilla", model: MODEL, task: "task-vanilla" }),
      authorizationCellKey({ runner: "pi", arm: "current-warn", model: MODEL, task: "task-warn" }),
    ],
    committed: [
      {
        cellKey: authorizationCellKey({ runner: "pi", arm: "vanilla", model: MODEL, task: "task-vanilla" }),
        state: "pilot",
        model: MODEL,
        task: "task-vanilla",
        arm: "vanilla",
        runner: "pi",
        resultPath: "pilot/x/task-vanilla.json",
        reservationTokens: 2000,
        usage: { known: true, totalTokens: 1000, unknownReasons: [] },
      },
      {
        cellKey: authorizationCellKey({ runner: "pi", arm: "current-warn", model: MODEL, task: "task-warn" }),
        state: "pilot",
        model: MODEL,
        task: "task-warn",
        arm: "current-warn",
        runner: "pi",
        resultPath: "pilot/x/task-warn.json",
        reservationTokens: 2000,
        usage: { known: true, totalTokens: 70, unknownReasons: [] },
      },
    ],
  };
  const ledgerDir = path.join(resultsDir, ".authorization");
  mkdirSync(ledgerDir, { recursive: true });
  const ledgerPath = path.join(ledgerDir, `${authId}.json`);
  const ledgerBytes = `${JSON.stringify(ledger, null, 2)}\n`;
  writeFileSync(ledgerPath, ledgerBytes);

  const res = runSummarize(resultsDir, "--state", "pilot");
  assert.equal(res.status, 0, `${res.stderr}\n${res.stdout}`);
  assert.equal(readFileSync(ledgerPath, "utf8"), ledgerBytes, "ledger must remain byte-identical");
  const summary = JSON.parse(readFileSync(path.join(resultsDir, "pilot", "summary.json"), "utf8"));
  const report = summary.usageReport;
  assert.equal(report.routes.length, 2, "distinct arms must be separate route groups");
  assert.equal(report.cost.perVerifiedWin.known, true);
  assert.equal(report.cost.perVerifiedWin.numeratorCost, 0.15);
  assert.equal(report.cost.perVerifiedWin.denominatorVerifiedWins, 2);
  assert.equal(report.cost.perVerifiedWin.value, 0.075);
  assert.equal(report.ledger.available, true);
  assert.equal(report.ledger.entries, 2);
  assert.equal(report.ledger.totalTokens, 1070);
  assert.equal(report.ledger.matchedCells, 2);
  assert.equal(report.ledger.mismatchedCells, 0);
  assert.equal(report.ledger.reservationUnitsChanged, false);
  assert.equal(report.constraints.unknownReasons.some((entry) => entry.code.startsWith("ledger-")), false);
  assert.equal(report.mixedRoutes, true);
  assert.equal(report.sameModelClaim, false);
});

test("ledger joins require authoritative identity and reject label, duplicate, conflict, null-total and protocol joins", () => {
  const authId = "auth-identity";
  const task = "ledger-identity";
  const cellKey = authorizationCellKey({ runner: "pi", arm: "vanilla", model: MODEL, task });
  const record = makeRecord({ task, authId, parentUsage: usage(100, 800, 20, 80, 0.01) });
  const entry = (overrides = {}) => ({
    cellKey,
    state: "baseline",
    model: MODEL,
    task,
    arm: "vanilla",
    runner: "pi",
    resultPath: "baseline/x/ledger-identity.json",
    reservationTokens: 2000,
    usage: { known: true, totalTokens: 1000, unknownReasons: [] },
    ...overrides,
  });
  const ledger = (committed) => ({
    version: 1,
    authorizationId: authId,
    recordHash: "f".repeat(64),
    usedCells: [cellKey],
    pending: null,
    committed,
  });
  const rejected = (cellRecord, committed, reason, source = record) => {
    const projected = projectCellUsage(cellRecord, { state: "baseline", ledgers: [ledger(committed)] });
    assert.equal(projected.reconciliation.ledgerMatched, false, reason);
    assert.equal(projected.reconciliation.status, "unknown", reason);
    assert.equal(projected.combined.total, null, reason);
    assert.equal(projected.verifiedWin, false, reason);
    assert.ok(projected.constraints.includes(reason), `${reason}: ${projected.constraints.join(",")}`);
    const report = buildUsageReport([cellRecord], { state: "baseline", ledgers: [ledger(committed)] });
    assert.equal(report.verifiedWins, 0, reason);
    assert.equal(report.ledger.matchedCells, 0, reason);
    assert.equal(report.cost.perVerifiedWin.known, false, reason);
    assert.equal(JSON.stringify(cellRecord), source, "projection must not mutate input");
  };

  const before = JSON.stringify(record);
  const otherKey = authorizationCellKey({ runner: "pi", arm: "vanilla", model: MODEL, task: "other" });
  rejected(record, [entry({ cellKey: otherKey })], "ledger-entry-missing", before);
  rejected(record, [entry({ cellKey: undefined })], "ledger-entry-missing", before);

  const noAuth = structuredClone(record);
  delete noAuth.evidence.identity.authorizationId;
  rejected(noAuth, [entry()], "ledger-authorization-missing", JSON.stringify(noAuth));
  rejected(makeRecord({ task, authId: "auth-other" }), [entry()], "ledger-authorization-missing", JSON.stringify(makeRecord({ task, authId: "auth-other" })));

  const noKey = structuredClone(record);
  delete noKey.evidence.identity.cellKey;
  rejected(noKey, [entry()], "ledger-cell-key-missing", JSON.stringify(noKey));

  rejected(record, [entry(), entry()], "ledger-entry-duplicate", before);
  rejected(record, [entry({ model: "other/model" })], "ledger-entry-conflict", before);
  rejected(record, [entry({ task: "other" })], "ledger-entry-conflict", before);

  const nullTotal = structuredClone(record);
  nullTotal.accounting.tokens = { ...nullTotal.accounting.tokens, known: false, total: null };
  nullTotal.metrics.tokens = null;
  rejected(nullTotal, [entry()], "ledger-cell-total-unknown", JSON.stringify(nullTotal));
  rejected(record, [entry({ usage: { known: true, totalTokens: null, unknownReasons: [] } })], "ledger-usage-unknown", before);

  const protocolMismatch = structuredClone(record);
  protocolMismatch.protocol.model = "other/model";
  rejected(protocolMismatch, [entry()], "ledger-join-invalid", JSON.stringify(protocolMismatch));
  const unsupportedProtocol = structuredClone(record);
  unsupportedProtocol.evidence.protocol = "bench-evidence-v0";
  rejected(unsupportedProtocol, [entry()], "ledger-join-invalid", JSON.stringify(unsupportedProtocol));

  const good = projectCellUsage(record, { state: "baseline", ledgers: [ledger([entry()])] });
  assert.equal(good.reconciliation.ledgerMatched, true);
  assert.equal(good.reconciliation.status, "known");
  assert.equal(good.verifiedWin, true);
});

test("real CLI rejects a label-only ledger join without mutating the ledger", () => {
  const resultsDir = scratch("cli-ledger-identity");
  const authId = "auth-cli-identity";
  const task = "task-cli-identity";
  const record = makeRecord({ task, arm: "vanilla", authId, parentUsage: usage(100, 800, 20, 80, 0.01) });
  writeResult(resultsDir, "pilot", record);
  const otherKey = authorizationCellKey({ runner: "pi", arm: "vanilla", model: MODEL, task: "other-task" });
  const ledger = {
    version: 1,
    authorizationId: authId,
    recordHash: "e".repeat(64),
    pending: null,
    usedCells: [otherKey],
    committed: [
      {
        cellKey: otherKey,
        state: "pilot",
        model: MODEL,
        task,
        arm: "vanilla",
        runner: "pi",
        resultPath: "pilot/x/task-cli-identity.json",
        reservationTokens: 2000,
        usage: { known: true, totalTokens: 1000, unknownReasons: [] },
      },
    ],
  };
  const ledgerDir = path.join(resultsDir, ".authorization");
  mkdirSync(ledgerDir, { recursive: true });
  const ledgerPath = path.join(ledgerDir, `${authId}.json`);
  const ledgerBytes = `${JSON.stringify(ledger, null, 2)}\n`;
  writeFileSync(ledgerPath, ledgerBytes);

  const res = runSummarize(resultsDir, "--state", "pilot");
  assert.equal(res.status, 0, `${res.stderr}\n${res.stdout}`);
  assert.equal(readFileSync(ledgerPath, "utf8"), ledgerBytes, "ledger must remain byte-identical");
  const summary = JSON.parse(readFileSync(path.join(resultsDir, "pilot", "summary.json"), "utf8"));
  const report = summary.usageReport;
  assert.equal(report.ledger.available, true);
  assert.equal(report.ledger.entries, 1);
  assert.equal(report.ledger.matchedCells, 0);
  assert.equal(report.ledger.mismatchedCells, 1);
  assert.ok(report.constraints.codes.includes("ledger-entry-missing"));
  assert.equal(report.verifiedWins, 0);
  assert.equal(report.cost.perVerifiedWin.known, false);
  const cell = report.cells[0];
  assert.equal(cell.reconciliation.ledgerMatched, false);
  assert.equal(cell.reconciliation.status, "unknown");
  assert.equal(cell.combined.total, null);
  assert.equal(cell.verifiedWin, false);
});

test("evidence envelope reader compatibility remains fail-closed for projected cells", () => {
  const valid = makeRecord({ task: "valid" });
  const read = readEvidenceEnvelope(valid);
  assert.equal(read.supported, true);
  assert.equal(read.eligibility.eligible, true);
  const legacy = { cell: { task: "legacy" }, metrics: { tokens: 10 }, check: { passed: true } };
  assert.equal(readEvidenceEnvelope(legacy).legacy, true);
  const unsupported = { ...valid, evidence: { ...valid.evidence, version: 99 } };
  assert.equal(readEvidenceEnvelope(unsupported).supported, false);
  const report = buildUsageReport([valid, legacy, unsupported], { state: "compat" });
  assert.equal(report.verifiedWins, 1);
  assert.equal(report.attempts, 3);
});
