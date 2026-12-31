// Focused tests for isolated-review scoring in summarize.mjs and
// lib/verified-cost.mjs.
//
// An opt-in `--isolated-review` cell records protocol.isolation="bwrap-v1"
// and finalReview={required:true,candidateDigest,postCheckDigest,status:"pending"}
// for stable exact content. Without externally verified detached review
// evidence (owned by tools/bench/review.mjs), it must never be treated as
// independently verified, cost-per-verified-change evidence, efficiency
// eligible, or rankable; spoofed approval and unstable/missing digest metadata
// fail closed. Normal non-isolated behavior stays unchanged.
//
// Workflow-native sandbox cells (`protocol.isolation="bwrap-workflow-v1"`)
// carry candidateIntegrity={candidateDigest,postCheckDigest} with matching
// valid SHA-256 digests and no finalReview. They are scored by the normal
// automated outcome path without inventing independent review approval; any
// missing/malformed/mismatched integrity, conflicting finalReview, or unknown
// isolation mode fails closed.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

import { evaluateCellReview, summarizeVerifiedCost } from "./lib/verified-cost.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "../..");
const SUMMARIZE = path.join(HERE, "summarize.mjs");
const SCRATCH = [];

after(() => {
  for (const dir of SCRATCH) rmSync(dir, { recursive: true, force: true });
});

function scratchDir(prefix) {
  const dir = mkdtempSync(path.join(os.tmpdir(), `bench-review-${prefix}-`));
  SCRATCH.push(dir);
  return dir;
}

function hostLoad() {
  return {
    before: { cpuCount: 2, loadavg1: 0.5, procLoadavg: "0.50 0.50 0.50 1/100 1" },
    after: { cpuCount: 2, loadavg1: 0.5, procLoadavg: "0.50 0.50 0.50 1/100 1" },
  };
}

function makeCell({
  state = "baseline",
  task = "task-1",
  model = "fast-model",
  arm = "harness",
  passed = true,
  cost = 0.01,
  isolation = undefined,
  finalReview = undefined,
  candidateIntegrity = undefined,
  extra = {},
} = {}) {
  const identity = model.includes("/") ? model : `fixture/${model}`;
  const [provider, ...rest] = identity.split("/");
  const actualModel = rest.join("/");
  const tokens = 100;
  const protocol = {
    version: 1,
    category: "typo",
    model,
    arm,
    runner: "pi",
    snapshot: { treeHash: "a".repeat(40), clean: true },
    promptSha256: "b".repeat(64),
    checkSha256: "c".repeat(64),
    permissions: {
      runner: "pi",
      arm,
      isolatedWorktree: true,
      worktree: true,
      approval: "--approve",
      allowDirty: false,
      envOverrideKeys: [],
    },
    hostLoad: hostLoad(),
    ...(isolation !== undefined ? { isolation } : {}),
  };
  const accounting = {
    version: 1,
    protocolModel: model,
    captureComplete: true,
    expectedWorkers: 0,
    missingWorkers: 0,
    workerCountMismatch: false,
    parent: {
      provider,
      model: actualModel,
      identity,
      identities: [identity],
      mixed: false,
      tokens: {
        totalTokens: tokens,
        freshTokens: 60,
        cachedTokens: 20,
        outputTokens: 20,
        cacheWriteTokens: 0,
        cost,
        known: true,
      },
      tokensKnown: true,
      toolCalls: 2,
      toolCallsByName: {},
      errors: 0,
    },
    workers: [],
    tokens: {
      parent: tokens,
      workers: 0,
      total: tokens,
      known: true,
      parentKnown: true,
      workersKnown: true,
      unknownReasons: [],
    },
    toolCalls: { parent: 2, workers: 0, total: 2, known: true },
    errors: { parent: 0, workers: 0, total: 0, known: true },
  };
  const effectivePassed = passed;
  const cell = {
    schemaVersion: 1,
    cell: { task, model, state },
    arm,
    runner: "pi",
    category: "typo",
    startedAt: "2026-12-31T00:00:00Z",
    wallMs: 1000,
    timedOut: false,
    blocked: false,
    host: hostLoad(),
    protocol,
    repoState: { head: "a".repeat(40), dirty: false },
    metrics: {
      toolCallCount: 2,
      longestToolMs: 10,
      tokens,
      freshTokens: 60,
      cachedTokens: 20,
      outputTokens: 20,
      cost,
      errors: 0,
      humanInterventions: 0,
      rework: 0,
      orchestration: { subagentSpawns: 0, subagentErrors: 0, delegationBlocks: 0 },
    },
    humanInterventions: 0,
    rework: 0,
    accounting,
    check: { passed: effectivePassed, assessed: true, status: effectivePassed ? "passed" : "failed" },
    overallPassed: effectivePassed,
    ...(finalReview !== undefined ? { finalReview } : {}),
    ...(candidateIntegrity !== undefined ? { candidateIntegrity } : {}),
    ...extra,
  };
  return cell;
}

const DIGEST = "d".repeat(64);
const pendingReview = (overrides = {}) => ({
  required: true,
  candidateDigest: DIGEST,
  postCheckDigest: DIGEST,
  status: "pending",
  ...overrides,
});
const isolatedOpts = (overrides = {}) => ({
  isolation: "bwrap-v1",
  finalReview: pendingReview(overrides.finalReview),
  ...overrides,
});
const candidateIntegrity = (overrides = {}) => ({
  candidateDigest: DIGEST,
  postCheckDigest: DIGEST,
  ...overrides,
});
const workflowOpts = (overrides = {}) => ({
  isolation: "bwrap-workflow-v1",
  candidateIntegrity: candidateIntegrity(overrides.candidateIntegrity),
  ...overrides,
});

function writeCell(resultsDir, state, task, cell) {
  const dir = path.join(resultsDir, state, encodeURIComponent(cell.cell.model));
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, `${task}.json`), `${JSON.stringify(cell, null, 2)}\n`);
}

function runSummarize(args) {
  return spawnSync(process.execPath, [SUMMARIZE, ...args], {
    encoding: "utf8",
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_GLOBAL_SYSTEM: "/dev/null" },
  });
}

test("positive: normal non-isolated cells keep existing acceptance-first, verification, efficiency, and ranking behavior", () => {
  assert.equal(evaluateCellReview(makeCell()).status, "not-required");
  const ready = { ready: true, vetoes: [], gates: [{ name: "correctness", passed: true }] };
  const cells = [
    makeCell({ state: "vanilla", task: "task-1", arm: "vanilla", cost: 0.01, extra: { protocol: undefined } }),
    makeCell({ state: "vanilla", task: "task-2", arm: "vanilla", cost: 0.03 }),
    makeCell({ state: "candidate", task: "task-1", arm: "candidate", cost: 0.02 }),
    makeCell({ state: "candidate", task: "task-2", arm: "candidate", cost: 0.04 }),
  ];
  // Use the default harness protocol for the first arm except arm (distinct arms).
  cells[0] = makeCell({ state: "vanilla", task: "task-1", arm: "vanilla", cost: 0.01 });
  cells[0].protocol.arm = "vanilla";
  cells[1].protocol.arm = "vanilla";
  const result = summarizeVerifiedCost(cells, ready);
  assert.equal(result.readiness.passed, true);
  assert.ok(result.ranking, "normal verified same-model arms must still rank");
  assert.equal(result.ranking.performed, true);
  assert.equal(result.acceptance.acceptedCells, 4);
  assert.equal(result.acceptance.acceptedVerifiedCells, 4);
  assert.equal(result.acceptance.pendingReviewCells, 0);
  assert.equal(result.cells[0].acceptedVerified, true);
  assert.equal(result.cells[0].verified, true);
  assert.equal(result.cells[0].review.status, "not-required");
  assert.equal(result.perAcceptedVerifiedChange.cost.count, 4);
  assert.equal(result.protocolMismatches.length, 0);
});

test("isolated pending review: raw automated acceptance is separate, but never independently verified, cost-per-verified, efficiency, or rankable", () => {
  const ready = { ready: true, vetoes: [], gates: [{ name: "correctness", passed: true }] };
  const pending = makeCell(isolatedOpts());
  const single = summarizeVerifiedCost([pending], ready);
  const row = single.cells[0];
  assert.equal(row.accepted, true, "raw automated acceptance stays visible separately");
  assert.equal(row.automatedAccepted, true);
  assert.equal(row.assessed, true);
  assert.equal(row.passed, true);
  assert.equal(row.review.required, true);
  assert.equal(row.review.status, "pending");
  assert.equal(row.review.pending, true);
  assert.equal(row.review.gatePassed, false);
  assert.equal(row.review.independentlyVerified, false);
  assert.equal(row.modelVerified, true, "model accounting can still be independently checked");
  assert.equal(row.verified, false, "pending isolated review is not independently verified");
  assert.equal(row.acceptedVerified, false);
  assert.equal(row.independentlyVerified, false);
  assert.equal(row.efficiencyEligible, false);
  assert.equal(single.acceptance.acceptedCells, 1);
  assert.equal(single.acceptance.automatedAcceptedCells, 1);
  assert.equal(single.acceptance.acceptedVerifiedCells, 0);
  assert.equal(single.acceptance.independentlyVerifiedCells, 0);
  assert.equal(single.acceptance.pendingReviewCells, 1);
  assert.equal(single.perAcceptedVerifiedChange.cost.count, 0);
  assert.equal(single.perAcceptedVerifiedChange.wallS.count, 0);
  assert.equal(single.perAcceptedVerifiedChange.cost.median, null);
  assert.equal(single.ranking, null);
  assert.ok(single.rankingReasons.some((reason) => /review|verified/i.test(reason)));
  assert.ok(single.limitations.some((line) => /pending independent detached review/i.test(line)));

  const bothArms = [
    makeCell({ ...isolatedOpts(), state: "vanilla", task: "task-1", arm: "vanilla" }),
    makeCell({ ...isolatedOpts(), state: "vanilla", task: "task-2", arm: "vanilla" }),
    makeCell({ ...isolatedOpts(), state: "candidate", task: "task-1", arm: "candidate" }),
    makeCell({ ...isolatedOpts(), state: "candidate", task: "task-2", arm: "candidate" }),
  ];
  bothArms[0].protocol.arm = "vanilla";
  bothArms[1].protocol.arm = "vanilla";
  const twoArm = summarizeVerifiedCost(bothArms, ready);
  assert.equal(twoArm.protocolMismatches.length, 0, "same isolation protocol matches");
  assert.equal(twoArm.ranking, null, "pending isolated-review arms can never be ranked");
  assert.ok(twoArm.rankingReasons.some((reason) => /review-pending/i.test(reason)));
  assert.equal(twoArm.perAcceptedVerifiedChange.cost.count, 0);
});

test("spoofed approval or embedded review claims fail closed and are never independently verified", () => {
  const ready = { ready: true, vetoes: [] };
  const spoofed = makeCell({
    isolation: "bwrap-v1",
    finalReview: pendingReview({ status: "approved", approved: true, reviewer: "self", attestation: "looks good" }),
    extra: { verification: { passed: true, status: "verified" } },
  });
  const review = evaluateCellReview(spoofed);
  assert.equal(review.required, true);
  assert.equal(review.status, "invalid");
  assert.equal(review.pending, false);
  assert.equal(review.independentlyVerified, false);
  assert.ok(review.reasons.includes("final-review-status-approved"));
  const result = summarizeVerifiedCost([spoofed], ready);
  const row = result.cells[0];
  assert.equal(row.automatedAccepted, true, "raw check result remains visible separately");
  assert.equal(row.accepted, false, "spoofed non-pending approval status is not accepted");
  assert.equal(row.verified, false);
  assert.equal(row.acceptedVerified, false);
  assert.equal(result.acceptance.acceptedCells, 0);
  assert.equal(result.acceptance.automatedAcceptedCells, 1);
  assert.equal(result.acceptance.acceptedVerifiedCells, 0);
  assert.equal(result.acceptance.invalidReviewCells, 1);
  assert.equal(result.perAcceptedVerifiedChange.cost.count, 0);
  assert.equal(result.ranking, null);
});

test("missing, stale, mismatched, and structurally invalid review metadata are not counted accepted", () => {
  const ready = { ready: true, vetoes: [] };
  const cases = [
    ["missing finalReview", { isolation: "bwrap-v1" }, "final-review-missing"],
    [
      "missing digests",
      { isolation: "bwrap-v1", finalReview: { required: true, status: "pending" } },
      "candidate-digest-missing",
    ],
    [
      "whitespace post-check digest",
      { isolation: "bwrap-v1", finalReview: pendingReview({ postCheckDigest: "   " }) },
      "post-check-digest-missing",
    ],
    [
      "stale/mismatched digests",
      { isolation: "bwrap-v1", finalReview: pendingReview({ postCheckDigest: "e".repeat(64) }) },
      "review-digest-mismatch",
    ],
    [
      "required flag missing",
      { isolation: "bwrap-v1", finalReview: pendingReview({ required: false }) },
      "final-review-not-required",
    ],
    [
      "isolation missing",
      { finalReview: pendingReview() },
      "isolation-missing",
    ],
    [
      "unsupported isolation",
      { isolation: "bwrap-v0", finalReview: pendingReview() },
      "isolation-unsupported:bwrap-v0",
    ],
  ];
  for (const [label, opts, expectedReason] of cases) {
    const cell = makeCell(opts);
    const review = evaluateCellReview(cell);
    assert.equal(review.status, "invalid", label);
    assert.equal(review.metadataValid, false, label);
    assert.equal(review.pending, false, label);
    assert.ok(review.reasons.includes(expectedReason), `${label}: ${JSON.stringify(review.reasons)}`);
    const result = summarizeVerifiedCost([cell], ready);
    const row = result.cells[0];
    assert.equal(row.automatedAccepted, true, `${label}: automated raw acceptance separate`);
    assert.equal(row.accepted, false, `${label}: invalid review metadata cannot count accepted`);
    assert.equal(row.acceptedVerified, false, label);
    assert.equal(row.verified, false, label);
    assert.equal(result.acceptance.acceptedCells, 0, label);
    assert.equal(result.acceptance.acceptedVerifiedCells, 0, label);
    assert.equal(result.acceptance.invalidReviewCells, 1, label);
    assert.equal(result.perAcceptedVerifiedChange.cost.count, 0, label);
    assert.equal(result.ranking, null, label);
  }
});

test("cross-mode comparison fails protocol matching on isolation and excludes review cells from efficiency", () => {
  const resultsDir = scratchDir("cross-mode");
  writeCell(resultsDir, "baseline", "task-1", makeCell({ state: "baseline", task: "task-1", cost: 0.01 }));
  writeCell(
    resultsDir,
    "changed",
    "task-1",
    makeCell({ state: "changed", task: "task-1", cost: 0.02, ...isolatedOpts() }),
  );
  const out = path.join(resultsDir, "compare.json");
  const res = runSummarize(["--compare", "baseline", "changed", "--results-dir", resultsDir, "--out", out]);
  assert.equal(res.status, 1, `cross-mode isolation mismatch must fail closed: ${res.stderr || res.stdout}`);
  assert.match(res.stdout, /pending review/i, "CLI must visibly label pending review");
  const report = JSON.parse(readFileSync(out, "utf8"));
  const mismatch = report.protocolMismatches.find((entry) => entry.task === "task-1");
  assert.ok(mismatch, "cross-mode isolation mismatch must be reported");
  assert.ok(mismatch.fields.some((field) => field.field === "isolation"));
  const verifiedMismatch = report.verifiedCost.protocolMismatches.find((entry) => entry.task === "task-1");
  assert.ok(verifiedMismatch && verifiedMismatch.field === "isolation");
  assert.equal(report.cells[0].efficiencyComparable, false);
  assert.equal(report.cells[0].delta, null);
  assert.equal(report.efficiency.matchedAcceptedCells, 0);
  assert.equal(report.efficiency.excludedReviewCells, 1);
  const baselineVerified = report.verifiedCost.cells.find((row) => row.state === "baseline");
  const changedVerified = report.verifiedCost.cells.find((row) => row.state === "changed");
  assert.equal(baselineVerified.acceptedVerified, true, "normal baseline cell keeps its verified status");
  assert.equal(changedVerified.acceptedVerified, false, "isolated pending review cell is never accepted-verified");
  assert.equal(report.verifiedCost.acceptance.acceptedVerifiedCells, 1);
  assert.equal(report.verifiedCost.perAcceptedVerifiedChange.cost.count, 1);
  assert.equal(report.verifiedCost.ranking, null);
  assert.ok(report.verifiedCost.rankingReasons.some((reason) => /readiness/i.test(reason)));
  assert.ok(report.verifiedCost.limitations.some((line) => /protocol mismatches/i.test(line)));
  assert.ok(report.verifiedCost.limitations.some((line) => /pending independent detached review/i.test(line)));
});

test("same-protocol isolated pending compare stays visibly pending and excluded from efficiency", () => {
  const resultsDir = scratchDir("same-isolated");
  writeCell(
    resultsDir,
    "baseline",
    "task-1",
    makeCell({ state: "baseline", task: "task-1", cost: 0.01, ...isolatedOpts() }),
  );
  writeCell(
    resultsDir,
    "changed",
    "task-1",
    makeCell({ state: "changed", task: "task-1", cost: 0.02, ...isolatedOpts() }),
  );
  const out = path.join(resultsDir, "compare.json");
  const res = runSummarize(["--compare", "baseline", "changed", "--results-dir", resultsDir, "--out", out]);
  assert.equal(res.status, 0, res.stderr || res.stdout);
  assert.match(res.stdout, /PENDING REVIEW/i);
  assert.match(res.stdout, /pending review/i);
  const report = JSON.parse(readFileSync(out, "utf8"));
  assert.equal(report.protocolMismatches.length, 0);
  assert.equal(report.cells[0].reviewPending, true);
  assert.equal(report.cells[0].reviewComparable, false);
  assert.equal(report.cells[0].efficiencyComparable, false);
  assert.equal(report.cells[0].delta, null);
  assert.equal(report.efficiency.matchedAcceptedCells, 0);
  assert.equal(report.efficiency.excludedReviewCells, 1);
  assert.equal(report.review.pendingCells, 1);
  assert.equal(report.verifiedCost.acceptance.acceptedCells, 2, "raw automated acceptance remains separate");
  assert.equal(report.verifiedCost.acceptance.acceptedVerifiedCells, 0);
  assert.equal(report.verifiedCost.perAcceptedVerifiedChange.cost.count, 0);
  assert.equal(report.verifiedCost.ranking, null);
});

test("CLI --state visibly labels pending and invalid review cells and excludes them from verified cost", () => {
  const resultsDir = scratchDir("state");
  writeCell(
    resultsDir,
    "baseline",
    "task-pending",
    makeCell({ state: "baseline", task: "task-pending", ...isolatedOpts() }),
  );
  writeCell(
    resultsDir,
    "baseline",
    "task-invalid",
    makeCell({
      state: "baseline",
      task: "task-invalid",
      isolation: "bwrap-v1",
      finalReview: pendingReview({ postCheckDigest: "f".repeat(64) }),
    }),
  );
  const out = path.join(resultsDir, "baseline-summary.json");
  const res = runSummarize(["--state", "baseline", "--results-dir", resultsDir, "--out", out]);
  assert.equal(res.status, 0, res.stderr || res.stdout);
  assert.match(res.stdout, /PENDING REVIEW/i);
  assert.match(res.stdout, /pending review/i);
  assert.match(res.stdout, /INVALID REVIEW METADATA/i);
  const summary = JSON.parse(readFileSync(out, "utf8"));
  const pendingRow = summary.cells.find((row) => row.task === "task-pending");
  const invalidRow = summary.cells.find((row) => row.task === "task-invalid");
  assert.equal(pendingRow.reviewPending, true);
  assert.equal(pendingRow.review.status, "pending");
  assert.equal(pendingRow.accepted, true);
  assert.equal(pendingRow.automatedAccepted, true);
  assert.equal(pendingRow.independentlyVerified, false);
  assert.equal(invalidRow.reviewPending, false);
  assert.equal(invalidRow.review.status, "invalid");
  assert.equal(invalidRow.accepted, false);
  assert.equal(invalidRow.independentlyVerified, false);
  const verified = summary.verifiedCost;
  assert.equal(verified.acceptance.acceptedCells, 1);
  assert.equal(verified.acceptance.automatedAcceptedCells, 2);
  assert.equal(verified.acceptance.acceptedVerifiedCells, 0);
  assert.equal(verified.acceptance.pendingReviewCells, 1);
  assert.equal(verified.acceptance.invalidReviewCells, 1);
  assert.equal(verified.perAcceptedVerifiedChange.cost.count, 0);
  assert.equal(verified.ranking, null);
  assert.match(readFileSync(out.replace(/\.json$/, ".md"), "utf8"), /pending review/i);
});

test("workflow-native sandbox mode scores valid candidateIntegrity like non-isolated without requesting final review", () => {
  const ready = { ready: true, vetoes: [], gates: [{ name: "correctness", passed: true }] };
  const cell = makeCell(workflowOpts());
  const review = evaluateCellReview(cell);
  assert.equal(review.required, false, "no extra review is required for workflow-native sandbox records");
  assert.equal(review.status, "not-required");
  assert.equal(review.isolation, "bwrap-workflow-v1");
  assert.equal(review.pending, false);
  assert.equal(review.metadataValid, true);
  assert.equal(review.digestsStable, true);
  assert.equal(review.candidateDigest, DIGEST);
  assert.equal(review.postCheckDigest, DIGEST);
  assert.equal(review.externallyVerified, false, "must not invent external review approval");
  assert.equal(review.independentlyVerified, false, "must not invent independent approval");
  assert.equal(review.gatePassed, true);
  assert.deepEqual(review.reasons, []);

  const single = summarizeVerifiedCost([cell], ready);
  const row = single.cells[0];
  assert.equal(row.accepted, true);
  assert.equal(row.automatedAccepted, true);
  assert.equal(row.assessed, true);
  assert.equal(row.verified, true);
  assert.equal(row.acceptedVerified, true);
  assert.equal(row.efficiencyEligible, true);
  assert.equal(row.review.required, false);
  assert.equal(row.review.gatePassed, true);
  assert.equal(single.acceptance.acceptedCells, 1);
  assert.equal(single.acceptance.acceptedVerifiedCells, 1);
  assert.equal(single.acceptance.pendingReviewCells, 0);
  assert.equal(single.acceptance.invalidReviewCells, 0);
  assert.equal(single.perAcceptedVerifiedChange.cost.count, 1);
  assert.equal(single.perAcceptedVerifiedChange.wallS.count, 1);
  assert.ok(!single.limitations.some((line) => /pending independent detached review/i.test(line)));

  const bothArms = [
    makeCell({ ...workflowOpts(), state: "vanilla", task: "task-1", arm: "vanilla", cost: 0.01 }),
    makeCell({ ...workflowOpts(), state: "vanilla", task: "task-2", arm: "vanilla", cost: 0.03 }),
    makeCell({ ...workflowOpts(), state: "candidate", task: "task-1", arm: "candidate", cost: 0.02 }),
    makeCell({ ...workflowOpts(), state: "candidate", task: "task-2", arm: "candidate", cost: 0.04 }),
  ];
  bothArms[0].protocol.arm = "vanilla";
  bothArms[1].protocol.arm = "vanilla";
  const twoArm = summarizeVerifiedCost(bothArms, ready);
  assert.equal(twoArm.protocolMismatches.length, 0);
  assert.equal(twoArm.acceptance.acceptedVerifiedCells, 4);
  assert.equal(twoArm.perAcceptedVerifiedChange.cost.count, 4);
  assert.ok(twoArm.ranking, "workflow-native verified arms score and rank like non-isolated records");
  assert.equal(twoArm.ranking.performed, true);
  assert.equal(twoArm.ranking.groups[0].order[0], "vanilla");
});

test("workflow-native sandbox mode fails closed on missing, malformed, mismatched candidateIntegrity and conflicting finalReview", () => {
  const ready = { ready: true, vetoes: [] };
  const cases = [
    ["missing candidateIntegrity", { isolation: "bwrap-workflow-v1" }, "candidate-integrity-missing"],
    ["non-object candidateIntegrity", { isolation: "bwrap-workflow-v1", candidateIntegrity: "digest" }, "candidate-integrity-malformed"],
    [
      "missing digests",
      { isolation: "bwrap-workflow-v1", candidateIntegrity: {} },
      "candidate-digest-missing",
    ],
    [
      "malformed candidate digest",
      { isolation: "bwrap-workflow-v1", candidateIntegrity: candidateIntegrity({ candidateDigest: "D".repeat(64) }) },
      "candidate-digest-malformed",
    ],
    [
      "short post-check digest",
      { isolation: "bwrap-workflow-v1", candidateIntegrity: candidateIntegrity({ postCheckDigest: "abc123" }) },
      "post-check-digest-malformed",
    ],
    [
      "padded post-check digest",
      { isolation: "bwrap-workflow-v1", candidateIntegrity: candidateIntegrity({ postCheckDigest: ` ${DIGEST} ` }) },
      "post-check-digest-malformed",
    ],
    [
      "mismatched digests",
      {
        isolation: "bwrap-workflow-v1",
        candidateIntegrity: candidateIntegrity({ postCheckDigest: "e".repeat(64) }),
      },
      "candidate-integrity-mismatch",
    ],
    [
      "conflicting pending finalReview",
      {
        ...workflowOpts(),
        finalReview: pendingReview(),
      },
      "final-review-conflict",
    ],
    [
      "conflicting spoofed approval finalReview",
      {
        ...workflowOpts(),
        finalReview: pendingReview({ status: "approved", approved: true }),
      },
      "final-review-conflict",
    ],
  ];
  for (const [label, opts, expectedReason] of cases) {
    const cell = makeCell({ ...opts, extra: { verification: { passed: true, status: "verified" } } });
    const review = evaluateCellReview(cell);
    assert.equal(review.required, false, label);
    assert.equal(review.status, "invalid", label);
    assert.equal(review.metadataValid, false, label);
    assert.equal(review.pending, false, label);
    assert.equal(review.gatePassed, false, label);
    assert.equal(review.externallyVerified, false, label);
    assert.equal(review.independentlyVerified, false, label);
    assert.ok(review.reasons.includes(expectedReason), `${label}: ${JSON.stringify(review.reasons)}`);
    const result = summarizeVerifiedCost([cell], ready);
    const row = result.cells[0];
    assert.equal(row.automatedAccepted, true, `${label}: raw automated acceptance remains visible separately`);
    assert.equal(row.accepted, false, `${label}: invalid integrity metadata cannot count accepted`);
    assert.equal(row.verified, false, label);
    assert.equal(row.acceptedVerified, false, label);
    assert.equal(row.efficiencyEligible, false, label);
    assert.equal(result.acceptance.acceptedCells, 0, label);
    assert.equal(result.acceptance.acceptedVerifiedCells, 0, label);
    assert.equal(result.acceptance.invalidReviewCells, 1, label);
    assert.equal(result.perAcceptedVerifiedChange.cost.count, 0, label);
    assert.equal(result.ranking, null, label);
  }
});

test("workflow-native unknown mode and old bwrap-v1 isolation keep fail-closed protocol behavior", () => {
  const ready = { ready: true, vetoes: [] };
  const unknownMode = makeCell({
    isolation: "bwrap-workflow-v2",
    candidateIntegrity: candidateIntegrity(),
  });
  const unknownReview = evaluateCellReview(unknownMode);
  assert.equal(unknownReview.required, true);
  assert.equal(unknownReview.status, "invalid");
  assert.equal(unknownReview.metadataValid, false);
  assert.equal(unknownReview.gatePassed, false);
  assert.ok(unknownReview.reasons.includes("isolation-unsupported:bwrap-workflow-v2"));
  const unknownResult = summarizeVerifiedCost([unknownMode], ready);
  assert.equal(unknownResult.cells[0].accepted, false);
  assert.equal(unknownResult.cells[0].acceptedVerified, false);
  assert.equal(unknownResult.perAcceptedVerifiedChange.cost.count, 0);

  const oldV1WithIntegrityOnly = makeCell({
    isolation: "bwrap-v1",
    candidateIntegrity: candidateIntegrity(),
  });
  const oldReview = evaluateCellReview(oldV1WithIntegrityOnly);
  assert.equal(oldReview.required, true);
  assert.equal(oldReview.status, "invalid");
  assert.ok(oldReview.reasons.includes("final-review-missing"));
  const oldResult = summarizeVerifiedCost([oldV1WithIntegrityOnly], ready);
  assert.equal(oldResult.cells[0].accepted, false);
  assert.equal(oldResult.cells[0].acceptedVerified, false);
  assert.equal(oldResult.perAcceptedVerifiedChange.cost.count, 0);

  const pendingV1 = makeCell(isolatedOpts());
  const pendingReview = evaluateCellReview(pendingV1);
  assert.equal(pendingReview.status, "pending");
  assert.equal(pendingReview.required, true);
  assert.equal(pendingReview.pending, true);
  assert.equal(pendingReview.gatePassed, false);
});

test("workflow-native isolation still mismatches non-isolated and bwrap-v1 protocols and cannot rank across modes", () => {
  const ready = { ready: true, vetoes: [] };
  const plain = makeCell({ state: "baseline", task: "task-1", arm: "vanilla", cost: 0.01 });
  plain.protocol.arm = "vanilla";
  const workflow = makeCell({
    ...workflowOpts(),
    state: "changed",
    task: "task-1",
    arm: "candidate",
    cost: 0.02,
  });
  const reviewV1 = makeCell({ ...isolatedOpts(), state: "reviewed", task: "task-1", arm: "reviewed", cost: 0.03 });
  const result = summarizeVerifiedCost([plain, workflow, reviewV1], ready);
  const isolationMismatch = result.protocolMismatches.find((entry) => entry.task === "task-1" && entry.field === "isolation");
  assert.ok(isolationMismatch, "cross-mode isolation must be reported as a protocol mismatch");
  assert.equal(isolationMismatch.values.length, 3);
  assert.equal(result.ranking, null);
  assert.ok(result.rankingReasons.some((reason) => /protocol-mismatch/i.test(reason) || /review-pending/i.test(reason)));
  assert.equal(result.cells.find((row) => row.state === "changed").acceptedVerified, true);
  assert.equal(result.cells.find((row) => row.state === "reviewed").acceptedVerified, false);
});

test("CLI --state keeps valid workflow-native cells normal and visibly marks invalid integrity", () => {
  const resultsDir = scratchDir("workflow-state");
  writeCell(
    resultsDir,
    "baseline",
    "task-workflow",
    makeCell({ state: "baseline", task: "task-workflow", ...workflowOpts() }),
  );
  writeCell(
    resultsDir,
    "baseline",
    "task-invalid-workflow",
    makeCell({ state: "baseline", task: "task-invalid-workflow", isolation: "bwrap-workflow-v1" }),
  );
  const out = path.join(resultsDir, "baseline-summary.json");
  const res = runSummarize(["--state", "baseline", "--results-dir", resultsDir, "--out", out]);
  assert.equal(res.status, 0, res.stderr || res.stdout);
  assert.match(res.stdout, /INVALID REVIEW METADATA/i);
  const summary = JSON.parse(readFileSync(out, "utf8"));
  const validRow = summary.cells.find((row) => row.task === "task-workflow");
  const invalidRow = summary.cells.find((row) => row.task === "task-invalid-workflow");
  assert.equal(validRow.accepted, true);
  assert.equal(validRow.reviewRequired, false);
  assert.equal(validRow.reviewPending, false);
  assert.equal(validRow.review.status, "not-required");
  assert.equal(invalidRow.accepted, false);
  assert.equal(invalidRow.reviewPending, false);
  assert.equal(invalidRow.review.status, "invalid");
  const verified = summary.verifiedCost;
  assert.equal(verified.acceptance.acceptedCells, 1);
  assert.equal(verified.acceptance.automatedAcceptedCells, 2);
  assert.equal(verified.acceptance.acceptedVerifiedCells, 1);
  assert.equal(verified.acceptance.invalidReviewCells, 1);
  assert.equal(verified.acceptance.pendingReviewCells, 0);
  assert.equal(verified.perAcceptedVerifiedChange.cost.count, 1);
  assert.match(readFileSync(out.replace(/\.json$/, ".md"), "utf8"), /INVALID REVIEW METADATA/i);
});
