// Offline tests for trusted structured case results, the shared versioned
// evidence envelope, and the reporting projection. Structured case outcomes are
// collected by the supervisor from per-case manifest checks dispatched through a
// supplied isolated callback; no candidate-writable report file, env var, stdout
// or TAP-like text is a scoring source. No live model, provider, credential or
// repository result/ledger is used.

import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, test } from "node:test";

import * as caseResultsModule from "./lib/case-results.mjs";
import {
  CASE_OUTCOMES,
  CASE_REPORT_MAX_BYTES,
  GRADER_CASE_REPORT_PROTOCOL,
  collectCaseResults,
  evaluateCaseOutcomes,
  freezeCaseManifest,
} from "./lib/case-results.mjs";
import { loadTasks } from "./lib/tasks.mjs";
import { authorizationCellKey } from "./lib/authorization.mjs";
import {
  EVIDENCE_ENVELOPE_PROTOCOL,
  EVIDENCE_ENVELOPE_VERSION,
  createEvidenceEnvelope,
  evidenceProtocolCompatibility,
  projectCaseResults,
  readEvidenceEnvelope,
} from "./lib/evidence-envelope.mjs";

const MODEL = "fixture/model";
const SENTINEL_LABEL = "sentinel-display-label-9f3a";
const SENTINEL_RAW_REASON = "raw label sentinel do-not-publish";
const SENTINEL_PATH = "/tmp/private-sentinel-path-4c2e";

const SCRATCH = [];
after(() => {
  for (const dir of SCRATCH) rmSync(dir, { recursive: true, force: true });
});

function scratchDir(prefix) {
  const dir = mkdtempSync(path.join(os.tmpdir(), `bench-case-results-${prefix}-`));
  SCRATCH.push(dir);
  return dir;
}

function rawManifest() {
  return {
    version: 1,
    cases: Array.from({ length: 9 }, (_, index) => {
      const i = index + 1;
      return {
        id: `case-${i}`,
        command: `run-case-${i}`,
        ...(index === 1 ? { name: SENTINEL_LABEL } : {}),
        ...(index === 2 ? { parentId: "case-1" } : {}),
      };
    }),
  };
}

const MANIFEST = freezeCaseManifest(rawManifest());

function observationsForFailingPair(first, second, extraFor = () => ({})) {
  return MANIFEST.cases.map((entry, index) => {
    const i = index + 1;
    return {
      id: entry.id,
      exitCode: i === first || i === second ? 1 : 0,
      durationMs: i * 3,
      ...extraFor(entry, i),
    };
  });
}

function countsOf(report) {
  return report.counts;
}

function completeRecord(overrides = {}) {
  const manifest = overrides.manifest ?? MANIFEST;
  const identity = overrides.identity ?? {
    authorizationId: "auth-fixture-1",
    planFingerprint: "b".repeat(64),
    cellKey: authorizationCellKey({ runner: "pi", arm: "vanilla", model: MODEL, task: "structured-task" }),
    fixtureTree: { fixture: null, declaredHash: null, snapshotTreeHash: "a".repeat(40) },
    harnessRevision: { commit: "c".repeat(40), treeHash: "d".repeat(40), dirty: false },
    promptSha256: "e".repeat(64),
    instructionSha256: "f".repeat(64),
    graderSha256: "1".repeat(64),
    testManifestSha256: manifest.hash,
    modelRoute: { model: MODEL, arm: "vanilla", runner: "pi", guidance: "none", candidate: false },
    toolPermissions: { runner: "pi", arm: "vanilla", approval: "default" },
    timeoutPolicy: { timeoutMs: 1000, override: null, disabled: false },
  };
  const caseResults = overrides.caseResults ?? {
    status: "complete",
    protocol: GRADER_CASE_REPORT_PROTOCOL,
    manifest: { version: manifest.version, hash: manifest.hash, protocol: manifest.protocol, caseCount: manifest.caseCount },
    complete: true,
    counts: { total: 9, passed: 9, failed: 0, skipped: 0, todo: 0, cancelled: 0, missing: 0 },
    cases: manifest.cases.map((entry) => ({ id: entry.id, ...(entry.parentId ? { parentId: entry.parentId } : {}), outcome: "passed", durationMs: 10 })),
    reasons: [],
  };
  const record = {
    schemaVersion: 1,
    cell: { task: "structured-task", model: MODEL, state: "baseline" },
    runner: "pi",
    arm: "vanilla",
    runnerStatus: "completed",
    exitCode: 0,
    timedOut: false,
    signal: null,
    protocol: {
      version: 1,
      model: MODEL,
      arm: "vanilla",
      runner: "pi",
      guidance: "none",
      candidate: false,
      snapshot: { fixture: null, commit: "c".repeat(40), treeHash: "a".repeat(40), clean: true, expectedTreeHash: null },
      promptSha256: "e".repeat(64),
      checkSha256: "1".repeat(64),
      permissions: { runner: "pi", arm: "vanilla", approval: "default" },
      revision: { commit: "c".repeat(40), treeHash: "d".repeat(40), dirty: false },
      ...(overrides.protocol ?? {}),
    },
    check: overrides.check ?? { status: "passed", assessed: true, passed: true, failures: [] },
    accounting: overrides.accounting ?? { tokens: { known: true }, captureComplete: true },
  };
  return { record, identity, caseResults };
}

function withEnvelope(overrides = {}) {
  const base = completeRecord(overrides);
  const envelope = createEvidenceEnvelope({
    identity: base.identity,
    caseResults: base.caseResults,
    record: base.record,
    sections: overrides.sections,
  });
  return { ...base, record: { ...base.record, evidence: envelope }, envelope };
}

// --- Frozen manifests and supervisor-owned per-case collection ---

test("freezeCaseManifest validates ordered manifests with per-case commands and bounded size", () => {
  assert.equal(typeof MANIFEST.hash, "string");
  assert.match(MANIFEST.hash, /^[0-9a-f]{64}$/);
  assert.equal(MANIFEST.caseCount, 9);
  assert.deepEqual(MANIFEST.cases.map((entry) => entry.id), [1, 2, 3, 4, 5, 6, 7, 8, 9].map((i) => `case-${i}`));
  assert.equal(MANIFEST.cases[2].parentId, "case-1");
  assert.equal(MANIFEST.cases[0].command, "run-case-1");
  const again = freezeCaseManifest(rawManifest());
  assert.equal(again.hash, MANIFEST.hash, "hash must be deterministic");
  const reordered = freezeCaseManifest({ version: 1, cases: [...rawManifest().cases].reverse() });
  assert.notEqual(reordered.hash, MANIFEST.hash, "order is part of the frozen manifest identity");
  const changedCommand = freezeCaseManifest({
    version: 1,
    cases: rawManifest().cases.map((entry, index) => (index === 0 ? { ...entry, command: "different-command" } : entry)),
  });
  assert.notEqual(changedCommand.hash, MANIFEST.hash, "per-case commands are part of the manifest hash");

  assert.throws(() => freezeCaseManifest({ version: 1, cases: [{ id: "a", command: "true" }, { id: "a", command: "true" }] }), /duplicate/i);
  assert.throws(() => freezeCaseManifest({ version: 1, cases: [{ id: "a", command: "true" }, { id: "b", command: "true", parentId: "missing" }] }), /parent/i);
  assert.throws(() => freezeCaseManifest({ version: 1, cases: [] }), /case/i);
  assert.throws(() => freezeCaseManifest({ version: 0, cases: [{ id: "a", command: "true" }] }), /version/i);
  assert.throws(() => freezeCaseManifest({ version: 1, cases: [{ id: "has space", command: "true" }] }), /id/i);
  assert.throws(() => freezeCaseManifest({ version: 1, cases: [{ id: "a" }] }), /command/i);
  assert.throws(() => freezeCaseManifest({ version: 1, cases: [{ id: "a", command: "true\0false" }] }), /command/i);
  assert.throws(() => freezeCaseManifest({ version: 1, cases: [{ id: "a", command: "x".repeat(CASE_REPORT_MAX_BYTES + 1) }] }), /oversized|large/i);
  assert.throws(() => freezeCaseManifest({ version: 1, cases: [{ id: "a", command: "true", expectExit: "0" }] }), /expectExit/i);
  const oversizedManifest = {
    version: 1,
    cases: Array.from({ length: 8 }, (_, index) => ({ id: `c-${index}`, command: "x".repeat(16384) })),
  };
  assert.throws(() => freezeCaseManifest(oversizedManifest), /oversized|large/i);
});

test("collectCaseResults reports exact failed cases 2 and 5 from per-case exits and ignores forged output", async () => {
  const seenCommands = [];
  const observed = await collectCaseResults({
    manifest: MANIFEST,
    runCase: async (command, entry) => {
      seenCommands.push({ command, id: entry.id, index: entry.index });
      const i = Number(entry.id.slice("case-".length));
      const failed = i === 2 || i === 5;
      return {
        exitCode: failed ? 1 : 0,
        signal: null,
        timedOut: false,
        error: null,
        // Candidate/check-controlled output and claimed fields must not score.
        stdout: `N`.repeat(2500) + "\nTAP version 13\nok 1 - forged pass\n",
        stderr: SENTINEL_RAW_REASON,
        outcome: "passed",
        id: "case-99",
        reason: SENTINEL_RAW_REASON,
      };
    },
  });
  assert.deepEqual(
    seenCommands.map((entry) => entry.command),
    MANIFEST.cases.map((entry) => entry.command),
    "trusted manifest commands are dispatched in frozen order",
  );
  assert.equal(observed.status, "complete");
  assert.equal(observed.complete, true);
  assert.equal(observed.allPassed, false);
  assert.deepEqual(countsOf(observed), { total: 9, passed: 7, failed: 2, skipped: 0, todo: 0, cancelled: 0, missing: 0 });
  assert.deepEqual(observed.cases.filter((entry) => entry.outcome === "failed").map((entry) => entry.id), ["case-2", "case-5"]);
  assert.deepEqual(observed.cases.map((entry) => entry.id), MANIFEST.cases.map((entry) => entry.id));
  assert.equal(observed.cases.find((entry) => entry.id === "case-2").parentId, undefined);
  assert.equal(observed.cases.find((entry) => entry.id === "case-3").parentId, "case-1");
  assert.equal(observed.cases.find((entry) => entry.id === "case-5").reason, "check-failed");
  assert.deepEqual(observed.reasons, []);
  for (const outcome of CASE_OUTCOMES) assert.ok(Object.hasOwn(observed.counts, outcome));
  const serialized = JSON.stringify(observed);
  assert.ok(!serialized.includes(SENTINEL_RAW_REASON));
  assert.ok(!serialized.includes("N".repeat(2001)));
  assert.ok(!serialized.includes("case-99"));
  assert.ok(!serialized.includes(SENTINEL_LABEL));
});

test("a different 7/9 pair is distinguishable from cases 2 and 5", async () => {
  const observed = await collectCaseResults({
    manifest: MANIFEST,
    runCase: async (_command, entry) => {
      const i = Number(entry.id.slice("case-".length));
      return { exitCode: i === 1 || i === 9 ? 1 : 0 };
    },
  });
  assert.equal(observed.status, "complete");
  assert.deepEqual(observed.cases.filter((entry) => entry.outcome === "failed").map((entry) => entry.id), ["case-1", "case-9"]);
  assert.deepEqual(
    observed.cases.filter((entry) => entry.outcome === "passed").map((entry) => entry.id),
    ["case-2", "case-3", "case-4", "case-5", "case-6", "case-7", "case-8"],
  );
  assert.equal(observed.counts.passed, 7);
  assert.equal(observed.counts.failed, 2);
  assert.equal(observed.allPassed, false);
});

test("a valid complete 9/9 run with successful exits passes", async () => {
  const passing = await collectCaseResults({
    manifest: MANIFEST,
    runCase: async () => ({ exitCode: 0, signal: null, timedOut: false, error: null }),
  });
  assert.equal(passing.status, "complete");
  assert.equal(passing.complete, true);
  assert.equal(passing.allPassed, true);
  assert.equal(passing.counts.passed, 9);
  assert.equal(passing.counts.failed, 0);
  assert.deepEqual(passing.reasons, []);
});

test("missing and cancelled cases cannot pass and are counted as missing/non-passing", () => {
  const observations = observationsForFailingPair(0, 0).slice(0, 8);
  const missing = evaluateCaseOutcomes({ manifest: MANIFEST, observations });
  assert.equal(missing.status, "complete");
  assert.equal(missing.allPassed, false);
  assert.equal(missing.counts.passed, 8);
  assert.equal(missing.counts.missing, 1);
  assert.equal(missing.cases.find((entry) => entry.id === "case-9").outcome, "missing");

  const cancelledObs = observationsForFailingPair(0, 0).map((entry, index) =>
    index === 4 ? { id: entry.id, exitCode: null, cancelled: true } : entry,
  );
  const cancelled = evaluateCaseOutcomes({ manifest: MANIFEST, observations: cancelledObs });
  assert.equal(cancelled.status, "complete");
  assert.equal(cancelled.allPassed, false);
  assert.equal(cancelled.counts.passed, 8);
  assert.equal(cancelled.counts.cancelled, 1);
  assert.equal(cancelled.cases.find((entry) => entry.id === "case-5").outcome, "cancelled");
});

test("valid failed cases survive an interruption as partial evidence", async () => {
  const controller = new AbortController();
  const observed = await collectCaseResults({
    manifest: MANIFEST,
    signal: controller.signal,
    runCase: async (_command, entry) => {
      const i = Number(entry.id.slice("case-".length));
      if (i === 2) controller.abort();
      return { exitCode: i === 2 ? 1 : 0 };
    },
  });
  assert.equal(observed.status, "partial");
  assert.equal(observed.complete, false);
  assert.equal(observed.allPassed, false);
  assert.deepEqual(observed.reasons, ["case-report-incomplete"]);
  assert.equal(observed.cases.find((entry) => entry.id === "case-2").outcome, "failed");
  assert.equal(observed.cases.find((entry) => entry.id === "case-3").outcome, "missing");
  assert.equal(observed.counts.failed, 1);
  assert.equal(observed.counts.missing, 7);
});

test("malformed, duplicate, unknown, oversized, drift and exit contradictions are rejected", () => {
  const cases = [
    {
      label: "duplicate",
      input: { observations: [{ id: "case-1", exitCode: 0 }, { id: "case-1", exitCode: 1 }] },
      reason: "case-report-duplicate-id",
    },
    {
      label: "unknown",
      input: { observations: [{ id: "case-1", exitCode: 0 }, { id: "case-99", exitCode: 1 }] },
      reason: "case-report-unknown-id",
    },
    { label: "malformed-observation", input: { observations: [null] }, reason: "case-report-malformed" },
    { label: "malformed-exit", input: { observations: [{ id: "case-1", exitCode: "0" }] }, reason: "case-report-malformed" },
    { label: "missing-collection", input: { observations: [], present: false }, reason: "case-report-missing" },
    { label: "oversized-flag", input: { observations: [], oversized: true }, reason: "case-report-oversized" },
    {
      label: "oversized-payload",
      input: { observations: [{ id: "case-1", exitCode: 0, error: "x".repeat(CASE_REPORT_MAX_BYTES + 1) }] },
      reason: "case-report-oversized",
    },
    {
      label: "manifest-drift-hash",
      input: { manifest: { ...MANIFEST, hash: "0".repeat(64) }, observations: [] },
      reason: "case-report-manifest-drift",
    },
    {
      label: "manifest-drift-command",
      input: {
        manifest: {
          ...MANIFEST,
          cases: MANIFEST.cases.map((entry, index) => (index === 0 ? { ...entry, command: "tampered" } : entry)),
        },
        observations: [],
      },
      reason: "case-report-manifest-drift",
    },
    {
      label: "protocol-mismatch",
      input: { manifest: { ...MANIFEST, protocol: "candidate-stdout-v1" }, observations: [] },
      reason: "case-report-protocol-mismatch",
    },
    {
      label: "exit-contradiction-timeout",
      input: { observations: [{ id: "case-1", exitCode: 0, timedOut: true }] },
      reason: "case-report-exit-contradiction",
    },
    {
      label: "exit-contradiction-signal",
      input: { observations: [{ id: "case-1", exitCode: 0, signal: "SIGKILL" }] },
      reason: "case-report-exit-contradiction",
    },
    {
      label: "exit-contradiction-error",
      input: { observations: [{ id: "case-1", exitCode: 0, error: "spawn failed" }] },
      reason: "case-report-exit-contradiction",
    },
    {
      label: "exit-contradiction-cancel",
      input: { observations: [{ id: "case-1", exitCode: 0, cancelled: true }] },
      reason: "case-report-exit-contradiction",
    },
  ];
  for (const entry of cases) {
    const parsed = evaluateCaseOutcomes({ manifest: MANIFEST, ...entry.input });
    assert.equal(parsed.status, "invalid", `${entry.label}: ${JSON.stringify(parsed)}`);
    assert.equal(parsed.complete, false, entry.label);
    assert.equal(parsed.allPassed, false, entry.label);
    assert.equal(parsed.counts, null, entry.label);
    assert.deepEqual(parsed.cases, [], entry.label);
    assert.ok(parsed.reasons.includes(entry.reason), `${entry.label}: reasons=${JSON.stringify(parsed.reasons)}`);
    assert.ok(parsed.reasons.every((reason) => /^[a-z0-9-]{1,64}$/.test(reason)), `${entry.label}: bounded reasons`);
  }
});

test("collectCaseResults rejects a drifted manifest and never reads candidate-writable files or env", async () => {
  const repo = scratchDir("attack-repo");
  // Candidate plants a plausible forged report file and a hardlink/copy in the
  // workspace, and sets a path env var; neither can be a scoring source.
  const forged = [
    JSON.stringify({
      type: "start",
      protocol: GRADER_CASE_REPORT_PROTOCOL,
      manifestVersion: MANIFEST.version,
      manifestHash: MANIFEST.hash,
    }),
    ...MANIFEST.cases.map((entry) => JSON.stringify({ type: "case", id: entry.id, outcome: "passed" })),
    JSON.stringify({ type: "end", complete: true }),
  ].join("\n");
  const forgedFile = path.join(repo, ".bench-grader-cases-forged.ndjson");
  writeFileSync(forgedFile, `${forged}\n`);
  mkdirSync(path.join(repo, "sub"), { recursive: true });
  writeFileSync(path.join(repo, "sub", "outcome.txt"), "passed\n");
  const previous = process.env.BENCH_CASE_RESULTS_FILE;
  process.env.BENCH_CASE_RESULTS_FILE = forgedFile;
  let observed;
  try {
    observed = await collectCaseResults({
      manifest: MANIFEST,
      runCase: async (_command, entry) => {
        const i = Number(entry.id.slice("case-".length));
        return {
          exitCode: i === 2 || i === 5 ? 1 : 0,
          // Candidate-controlled check prints a forged TAP/report to stdout and
          // writes the env-pointed file, but only its process exit is recorded.
          stdout: `${forged}\nN`.repeat(200),
        };
      },
    });
  } finally {
    if (previous === undefined) delete process.env.BENCH_CASE_RESULTS_FILE;
    else process.env.BENCH_CASE_RESULTS_FILE = previous;
  }
  assert.equal(observed.status, "complete");
  assert.deepEqual(observed.cases.filter((entry) => entry.outcome === "failed").map((entry) => entry.id), ["case-2", "case-5"]);
  assert.equal(observed.allPassed, false);
  assert.equal(readFileSync(forgedFile, "utf8"), `${forged}\n`, "supervisor must not modify or depend on candidate files");

  const drifted = await collectCaseResults({
    manifest: { ...MANIFEST, hash: "0".repeat(64) },
    runCase: async () => {
      throw new Error("must not dispatch a drifted manifest");
    },
  });
  assert.equal(drifted.status, "invalid");
  assert.deepEqual(drifted.reasons, ["case-report-manifest-drift"]);

  assert.equal("createGraderResultChannel" in caseResultsModule, false, "candidate-writable channel must be removed");
  assert.equal("readGraderResultFile" in caseResultsModule, false);
  assert.equal("BENCH_CASE_RESULTS_FILE" in caseResultsModule, false);
});

// --- Task loading boundary ---

function writeTaskFile(dir, id, task) {
  writeFileSync(path.join(dir, `${id}.json`), `${JSON.stringify(task, null, 2)}\n`);
}

test("loadTasks freezes per-case manifest commands and rejects task-level checks for structured tasks", () => {
  const dir = scratchDir("tasks");
  const base = { repo: ".", prompt: "Run structured checks.", timeoutMs: 1000 };
  writeTaskFile(dir, "structured-ok", { ...base, id: "structured-ok", caseManifest: rawManifest() });
  writeTaskFile(dir, "legacy-ok", {
    ...base,
    id: "legacy-ok",
    check: { command: "echo ok", expectContains: ["ok"], expectExit: 0 },
  });
  const loaded = loadTasks(dir);
  const structured = loaded.find((task) => task.id === "structured-ok");
  assert.equal(structured.caseManifest.hash, MANIFEST.hash);
  assert.equal(structured.caseManifest.cases[0].command, "run-case-1");
  assert.equal(Object.isFrozen(structured.caseManifest), true);
  const legacy = loaded.find((task) => task.id === "legacy-ok");
  assert.deepEqual(legacy.check, { command: "echo ok", expectContains: ["ok"], expectExit: 0 });

  const badTasks = {
    "structured-task-check": { ...base, id: "structured-task-check", caseManifest: rawManifest(), check: { command: "echo ok" } },
    "structured-output-check": {
      ...base,
      id: "structured-output-check",
      caseManifest: rawManifest(),
      check: { command: "echo ok", expectContains: ["ok"] },
    },
    "structured-no-command": {
      ...base,
      id: "structured-no-command",
      caseManifest: { version: 1, cases: [{ id: "case-1" }] },
    },
  };
  for (const [id, task] of Object.entries(badTasks)) {
    const badDir = scratchDir(`tasks-${id}`);
    writeTaskFile(badDir, id, task);
    assert.throws(() => loadTasks(badDir), /structured|command/i, id);
  }
});

// --- Shared evidence envelope and reporting projection ---

test("evidence envelope is additive, versioned, binds identities, and projects sanitized case results", () => {
  const { record, envelope } = withEnvelope();
  assert.equal(envelope.version, EVIDENCE_ENVELOPE_VERSION);
  assert.equal(envelope.protocol, EVIDENCE_ENVELOPE_PROTOCOL);
  assert.equal(envelope.identity.authorizationId, "auth-fixture-1");
  assert.equal(envelope.identity.planFingerprint, "b".repeat(64));
  assert.equal(envelope.identity.cellKey, authorizationCellKey({ runner: "pi", arm: "vanilla", model: MODEL, task: "structured-task" }));
  assert.equal(envelope.identity.graderSha256, "1".repeat(64));
  assert.equal(envelope.identity.testManifestSha256, MANIFEST.hash);
  assert.equal(envelope.caseResults.status, "complete");
  assert.equal(envelope.caseResults.manifest.hash, MANIFEST.hash);
  assert.equal(envelope.caseResults.counts.total, 9);
  assert.equal(envelope.outcomes.verifiedWin.eligible, true, JSON.stringify(envelope.outcomes.verifiedWin));
  assert.deepEqual(envelope.outcomes.verifiedWin.reasons, []);
  // Display names live only in the trusted manifest, never in the envelope.
  assert.ok(!JSON.stringify(envelope).includes(SENTINEL_LABEL));
  const projected = projectCaseResults(record, { manifest: MANIFEST });
  assert.equal(projected.status, "complete");
  assert.equal(projected.counts.passed, 9);
  assert.equal(projected.cases.find((entry) => entry.id === "case-2").displayName, SENTINEL_LABEL);
  assert.equal(projectCaseResults(record).cases.find((entry) => entry.id === "case-2").displayName, undefined);
  const wrongManifest = freezeCaseManifest({ version: 1, cases: rawManifest().cases.map((entry) => ({ ...entry, name: "wrong" })) });
  assert.equal(projectCaseResults(record, { manifest: wrongManifest }).cases.find((entry) => entry.id === "case-2").displayName, undefined);
});

test("supervisor-collected failed cases stay ineligible while a 9/9 result is eligible", async () => {
  const failed = await collectCaseResults({
    manifest: MANIFEST,
    runCase: async () => ({ exitCode: 0 }),
  });
  const failedResults = await collectCaseResults({
    manifest: MANIFEST,
    runCase: async (_command, entry) => {
      const i = Number(entry.id.slice("case-".length));
      return { exitCode: i === 2 || i === 5 ? 1 : 0 };
    },
  });
  assert.equal(failed.allPassed, true);
  assert.equal(failedResults.allPassed, false);
  const passingEnv = createEvidenceEnvelope({
    identity: completeRecord().identity,
    caseResults: failed,
    record: completeRecord().record,
  });
  assert.equal(passingEnv.outcomes.verifiedWin.eligible, true);
  const failingEnv = createEvidenceEnvelope({
    identity: completeRecord().identity,
    caseResults: failedResults,
    record: completeRecord().record,
  });
  assert.equal(failingEnv.outcomes.verifiedWin.eligible, false);
  assert.ok(failingEnv.outcomes.verifiedWin.reasons.includes("cases-not-all-passed"));
  const projected = projectCaseResults({ evidence: failingEnv }, { manifest: MANIFEST });
  assert.deepEqual(projected.cases.filter((entry) => entry.outcome === "failed").map((entry) => entry.id), ["case-2", "case-5"]);
});

test("verified eligibility is fail-closed and separate from the legacy accepted outcome", () => {
  const passingCheck = { status: "passed", assessed: true, passed: true, failures: [] };
  const failedCase = {
    ...withEnvelope(),
    caseResults: {
      status: "complete",
      protocol: GRADER_CASE_REPORT_PROTOCOL,
      manifest: { version: MANIFEST.version, hash: MANIFEST.hash, protocol: MANIFEST.protocol, caseCount: MANIFEST.caseCount },
      complete: true,
      counts: { total: 9, passed: 7, failed: 2, skipped: 0, todo: 0, cancelled: 0, missing: 0 },
      cases: MANIFEST.cases.map((entry, index) => ({ id: entry.id, outcome: index === 1 || index === 4 ? "failed" : "passed" })),
      reasons: [],
    },
  };
  const failedEnv = createEvidenceEnvelope({
    identity: failedCase.identity,
    caseResults: failedCase.caseResults,
    record: { ...failedCase.record, evidence: undefined, check: { ...passingCheck, passed: true }, protocol: { ...failedCase.record.protocol, checkSha256: failedCase.identity.graderSha256 } },
  });
  assert.equal(failedEnv.outcomes.grader.passed, true, "grader outcome mirrors supplied check, while cases show failure");
  assert.equal(failedEnv.outcomes.verifiedWin.eligible, false);
  assert.ok(failedEnv.outcomes.verifiedWin.reasons.includes("cases-not-all-passed"));

  const accountingUnknown = createEvidenceEnvelope({
    identity: completeRecord().identity,
    caseResults: completeRecord().caseResults,
    record: { ...completeRecord().record, check: passingCheck, accounting: { tokens: { known: false }, captureComplete: true } },
  });
  assert.equal(accountingUnknown.outcomes.verifiedWin.eligible, false);
  assert.ok(accountingUnknown.outcomes.verifiedWin.reasons.includes("accounting-invalid"));

  const executionTimeout = createEvidenceEnvelope({
    identity: completeRecord().identity,
    caseResults: completeRecord().caseResults,
    record: { ...completeRecord().record, check: passingCheck, runnerStatus: "timeout", timedOut: true },
  });
  assert.equal(executionTimeout.outcomes.verifiedWin.eligible, false);
  assert.ok(executionTimeout.outcomes.verifiedWin.reasons.includes("execution-timeout"));
});

test("legacy records, unavailable non-structured cases, unsupported versions and protocol pooling are distinct", () => {
  const legacy = {
    cell: { task: "legacy", model: MODEL, state: "baseline" },
    runner: "pi",
    arm: "vanilla",
    runnerStatus: "completed",
    exitCode: 0,
    protocol: { model: MODEL, arm: "vanilla", runner: "pi" },
    check: { status: "passed", passed: true, assessed: true },
    overallPassed: true,
    status: "accepted",
  };
  const legacyRead = readEvidenceEnvelope(legacy);
  assert.equal(legacyRead.present, false);
  assert.equal(legacyRead.legacy, true);
  assert.equal(legacyRead.eligibility.eligible, false, "legacy evidence cannot be treated as complete new evidence");
  assert.equal(projectCaseResults(legacy).status, "legacy-absent");
  assert.equal(projectCaseResults(legacy).counts, null);
  assert.equal(projectCaseResults(legacy).available, false);

  const nonStructured = withEnvelope({
    caseResults: {
      status: "unavailable",
      protocol: null,
      manifest: null,
      complete: null,
      counts: null,
      cases: [],
      reasons: ["case-details-unavailable"],
    },
    identity: { ...completeRecord().identity, graderSha256: "1".repeat(64), testManifestSha256: null },
  });
  const projected = projectCaseResults(nonStructured.record);
  assert.equal(projected.status, "unavailable");
  assert.equal(projected.available, false);
  assert.equal(projected.counts, null);
  assert.deepEqual(projected.cases, []);
  assert.ok(projected.reasons.includes("case-details-unavailable"));
  assert.notEqual(projected.status, "legacy-absent");

  const unsupported = { ...withEnvelope().record, evidence: { ...withEnvelope().envelope, version: 99 } };
  const unsupportedRead = readEvidenceEnvelope(unsupported);
  assert.equal(unsupportedRead.present, true);
  assert.equal(unsupportedRead.supported, false);
  assert.equal(unsupportedRead.eligibility.eligible, false);
  assert.ok(unsupportedRead.eligibility.reasons.includes("unsupported-evidence-version"));
  assert.equal(projectCaseResults(unsupported).status, "unsupported-version");

  const a = withEnvelope().record;
  const bEnv = withEnvelope({
    manifest: freezeCaseManifest({ version: 2, cases: rawManifest().cases }),
    identity: { ...completeRecord().identity, testManifestSha256: "9".repeat(64) },
  });
  // Build b with identity bound to a different test manifest hash.
  const b = { ...bEnv.record, evidence: { ...bEnv.envelope, caseResults: { ...bEnv.envelope.caseResults, manifest: { version: 2, hash: "9".repeat(64), protocol: MANIFEST.protocol, caseCount: 9 } } } };
  const compat = evidenceProtocolCompatibility(a, b);
  assert.equal(compat.compatible, false);
  assert.ok(compat.mismatches.some((entry) => entry.field === "caseResults.manifest.hash"));
});

test("inconsistent joins and tampered eligibility fail closed without changing legacy outcome", () => {
  const { record } = withEnvelope();
  const tampered = {
    ...record,
    cell: { ...record.cell, model: "other/model" },
    overallPassed: true,
    status: "accepted",
    check: { status: "passed", passed: true, assessed: true },
  };
  const read = readEvidenceEnvelope(tampered);
  assert.equal(read.present, true);
  assert.equal(read.supported, true);
  assert.equal(read.join.ok, false);
  assert.ok(read.join.reasons.includes("evidence-join-model-mismatch"));
  assert.equal(read.eligibility.eligible, false);
  assert.ok(read.eligibility.reasons.includes("evidence-join-model-mismatch"));
  assert.equal(tampered.status, "accepted", "legacy outcome field is preserved instead of rewritten");
  assert.equal(tampered.check.passed, true);

  const { record: good } = withEnvelope();
  const hashed = { ...good, evidence: { ...good.evidence, identity: { ...good.evidence.identity, promptSha256: "0".repeat(64) } } };
  const promptRead = readEvidenceEnvelope(hashed);
  assert.equal(promptRead.join.ok, false);
  assert.ok(promptRead.join.reasons.includes("evidence-join-prompt-mismatch"));
  assert.equal(promptRead.eligibility.eligible, false);
});

test("sentinel scan of supervisor results finds no raw labels, reasons, paths or unbounded output", async () => {
  const observed = await collectCaseResults({
    manifest: MANIFEST,
    runCase: async (_command, entry) => {
      const i = Number(entry.id.slice("case-".length));
      return i === 2
        ? { exitCode: 1, stderr: `${SENTINEL_RAW_REASON} ${SENTINEL_PATH} ${"N".repeat(2500)}` }
        : { exitCode: 0 };
    },
  });
  const serialized = JSON.stringify(observed);
  assert.ok(!serialized.includes(SENTINEL_LABEL));
  assert.ok(!serialized.includes(SENTINEL_RAW_REASON));
  assert.ok(!serialized.includes(SENTINEL_PATH));
  assert.ok(!serialized.includes("N".repeat(2001)));
  assert.equal(existsSync(path.join(os.tmpdir(), ".bench-grader-cases")), false);
});
