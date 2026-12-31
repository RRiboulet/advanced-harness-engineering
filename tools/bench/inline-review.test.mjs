// Offline tests for trusted-host inline Grok review accounting.
// Disposable synthetic fixtures only; child_process.spawn is mocked, so no
// live provider, model, credential, or network call occurs.

import assert from "node:assert/strict";
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import {
  authorizationCellKey,
  readAuthorizationLedger,
  writeAuthorizationLedger,
} from "./lib/authorization.mjs";
import { CONTROLLER_REVIEW_MODEL } from "./lib/controller-review.mjs";
import { candidateDigest } from "./lib/final-review.mjs";
import { runInlineReview } from "./lib/inline-review.mjs";

const require = createRequire(import.meta.url);
const SCRATCH = [];
after(() => {
  for (const dir of SCRATCH) fs.rmSync(dir, { recursive: true, force: true });
});

function scratch(label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `bench-inline-review-${label}-`));
  SCRATCH.push(dir);
  return dir;
}

function sha256(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function baseRecord(workspace, { task = "typo", tokens = 100 } = {}) {
  const digest = candidateDigest(workspace);
  const prompt = "fix the typo without changing other text";
  const checkMaterial = {
    expectAnswerContains: [],
    command: "node --test test/typo.test.mjs",
    expectContains: [],
    expectExit: 0,
  };
  const config = { PI_ORCHESTRATOR_DELEGATION_CONFIG: "/tmp/isolated-review-delegation.json" };
  return {
    schemaVersion: 1,
    cell: { task, model: "fixture/model", state: "inline-review-test" },
    runner: "pi",
    arm: "current-warn",
    repo: workspace,
    repoConfigured: task,
    repoOverride: null,
    repoState: { isGit: true, head: "1".repeat(40), dirty: false, dirtyAllowed: false },
    isolatedWorktree: true,
    worktreeBaseRef: "HEAD",
    worktreeHead: "c".repeat(40),
    prompt,
    protocol: {
      version: 1,
      isolation: "bwrap-v1",
      category: task === "supplemental-audit-redaction" ? null : task,
      model: "fixture/model",
      arm: "current-warn",
      runner: "pi",
      guidance: "warn",
      candidate: false,
      revision: { commit: "a".repeat(40), treeHash: "b".repeat(40), dirty: true },
      snapshot: {
        fixture: task,
        commit: "c".repeat(40),
        treeHash: "d".repeat(40),
        clean: true,
        expectedTreeHash: "d".repeat(40),
      },
      promptSha256: sha256(prompt),
      checkSha256: sha256(JSON.stringify(checkMaterial)),
      permissions: {
        runner: "pi",
        arm: "harness",
        isolatedWorktree: true,
        worktree: true,
        approval: "--approve",
        allowDirty: false,
        envOverrideKeys: ["PI_ORCHESTRATOR_DELEGATION_CONFIG"],
      },
      config,
    },
    status: "accepted",
    runnerStatus: "completed",
    exitCode: 0,
    signal: null,
    timedOut: false,
    spawnError: null,
    parseError: null,
    parseTruncated: false,
    overallPassed: true,
    answer: "the typo is fixed",
    stderrTail: "",
    sessionDir: "/tmp/inline-review-test/session",
    agentDir: "/tmp/inline-review-test/agent",
    metrics: { tokens, cost: 0.01, errors: 0, toolCallCount: 2 },
    check: {
      status: "passed",
      assessed: true,
      passed: true,
      failures: [],
      command: checkMaterial.command,
      exitCode: 0,
      timedOut: false,
      outputTail: "ok\n",
    },
    oracleCheck: null,
    accounting: {
      version: 1,
      protocolModel: "fixture/model",
      captureComplete: true,
      expectedWorkers: 0,
      missingWorkers: 0,
      workerCountMismatch: false,
      parent: { tokens: { totalTokens: tokens, known: true }, tokensKnown: true },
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
    },
    finalReview: {
      required: true,
      candidateDigest: digest,
      postCheckDigest: digest,
      status: "pending",
    },
  };
}

function makeBudget(record, {
  tokens,
  cumulativeBeforeTokens = 200_000,
  softTargetTokens = 3_000_000,
  reservationTokens = 350_000,
} = {}) {
  const cumulativeAfterTokens = cumulativeBeforeTokens + tokens;
  const over = cumulativeAfterTokens > softTargetTokens;
  return {
    authorizationId: "auth-inline-1",
    reservationTokens,
    softTargetTokens,
    usageKnown: true,
    tokens,
    unknownReasons: [],
    cumulativeBeforeTokens,
    cumulativeAfterTokens,
    overrun: {
      flag: over,
      value: over ? cumulativeAfterTokens - softTargetTokens : 0,
      cumulativeTokens: cumulativeAfterTokens,
      softTargetTokens,
      reason: over ? "in-flight-soft-target-overrun" : null,
    },
  };
}

function makeFixture(label, options = {}) {
  const root = scratch(label);
  const workspace = path.join(root, "workspace");
  const resultsDir = path.join(root, "results");
  const stateDir = path.join(root, "state", "review-keys");
  const ledgerDir = path.join(root, "state", "authorization");
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(resultsDir, { recursive: true });
  fs.writeFileSync(path.join(workspace, "README.md"), "# Candidate\n");
  fs.mkdirSync(path.join(workspace, ".git"), { recursive: true });
  fs.writeFileSync(path.join(workspace, ".git", "HEAD"), "secret\n");
  const tokens = options.tokens ?? 100;
  const record = baseRecord(workspace, { task: options.task, tokens });
  record.budget = makeBudget(record, { tokens, ...(options.budget ?? {}) });
  if (options.mutate) options.mutate(record, workspace);
  const resultPath = path.join(resultsDir, "result.json");
  fs.writeFileSync(resultPath, `${JSON.stringify(record, null, 2)}\n`);

  const cellKey = authorizationCellKey({
    runner: record.runner,
    arm: record.arm,
    model: record.cell.model,
    task: record.cell.task,
  });
  const session = {
    authorization: {
      version: 1,
      id: "auth-inline-1",
      status: "active",
      scope: { runner: "pi", tasksDir: "tools/bench/supplemental/tasks", resultsRoot: "tools/bench/results" },
      recordedAt: new Date(Date.now() - 60_000).toISOString(),
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      arms: [record.arm],
      models: [record.cell.model],
      tasks: [record.cell.task],
      maxCells: 9,
      conditions: {
        acceptanceFirst: true,
        allArmsPerTaskBeforeNext: true,
        noDefaultPromotion: true,
        noRetries: true,
        noSubstitutions: true,
        oneRunPerCell: true,
        stopOnUnknownUsage: true,
        stopOnWrongModel: true,
      },
      reviewerModel: CONTROLLER_REVIEW_MODEL,
      budget: {
        unit: "tokens",
        softTargetTokens: record.budget.softTargetTokens,
        perCellReservationTokens: record.budget.reservationTokens,
      },
    },
    ledger: {
      version: 1,
      authorizationId: "auth-inline-1",
      recordHash: sha256("authorization-record"),
      pending: {
        cellKey,
        state: record.cell.state,
        model: record.cell.model,
        task: record.cell.task,
        arm: record.arm,
        reservationTokens: record.budget.reservationTokens,
        startedAt: new Date().toISOString(),
        pid: process.pid,
      },
      committed: [],
      usedCells: [],
      lastStop: null,
    },
    recordHash: sha256("authorization-record"),
    paths: {
      dir: ledgerDir,
      ledgerPath: path.join(ledgerDir, "auth-inline-1.json"),
      lockPath: path.join(ledgerDir, "auth-inline-1.lock"),
    },
  };
  writeAuthorizationLedger(session.paths, session.ledger);
  const usage = { known: true, totalTokens: tokens, unknownReasons: [] };
  return { root, workspace, resultsDir, stateDir, resultPath, record, session, usage };
}

function setupHost(t) {
  const host = scratch("host");
  fs.writeFileSync(path.join(host, "auth.json"), JSON.stringify({ xai: { type: "api_key", key: "synthetic-fake" } }), { mode: 0o600 });
  const previous = process.env.PI_CODING_AGENT_DIR;
  const previousKey = process.env.XAI_API_KEY;
  process.env.PI_CODING_AGENT_DIR = host;
  delete process.env.XAI_API_KEY;
  t.after(() => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    if (previousKey === undefined) delete process.env.XAI_API_KEY;
    else process.env.XAI_API_KEY = previousKey;
  });
}

function validLines(call, { decision = "approve" } = {}) {
  const stdin = call.stdin;
  const pick = (key) => stdin.match(new RegExp(`"${key}":("[^"]*"|[^,}]+)`))[1].replace(/^"|"$/g, "");
  const role = pick("role");
  const nonce = pick("nonce");
  const resultSha256 = pick("resultSha256");
  const workspaceDigest = pick("workspaceDigest");
  const verdict = { nonce, resultSha256, workspaceDigest, role, decision };
  const finalMessage = {
    role: "assistant",
    provider: "xai",
    model: "grok-4.7",
    thinkingLevel: "high",
    stopReason: "stop",
    content: [
      { type: "thinking", thinking: "private reasoning" },
      { type: "text", text: JSON.stringify(verdict) },
    ],
    usage: {
      input: 30,
      output: 12,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 42,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    timestamp: 1767225600000,
  };
  return [
    { type: "session", version: 3, id: "11111111-2222-3333-4444-555555555555", timestamp: "2026-01-01T00:00:00.000Z", cwd: call.options.cwd },
    { type: "agent_start" },
    { type: "turn_start" },
    { type: "message_start", message: { role: "system", content: "", sections: { preamble: "test" } } },
    { type: "message_end", message: { role: "system", content: "", sections: { preamble: "test" } } },
    { type: "message_start", message: { role: "user", content: stdin } },
    { type: "message_end", message: { role: "user", content: stdin } },
    { type: "message_start", message: { ...finalMessage, content: [], stopReason: "pending" } },
    { type: "message_end", message: finalMessage },
    { type: "turn_end", message: finalMessage, toolResults: [] },
    { type: "agent_end", messages: [finalMessage], willRetry: false },
    { type: "agent_settled", aborted: false },
  ];
}

function mockSpawn(t, { decision = "approve", spawnError = null, lines = null, beforeLines = null } = {}) {
  const cp = require("node:child_process");
  const original = cp.spawn;
  const calls = [];
  cp.spawn = (command, args, options) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    const call = {
      command,
      args,
      options,
      cwdFiles: fs.readdirSync(options.cwd),
      profileFiles: fs.readdirSync(options.env.PI_CODING_AGENT_DIR),
      stdin: "",
    };
    calls.push(call);
    child.stdin = {
      end(chunk) {
        call.stdin = chunk == null ? "" : String(chunk);
        queueMicrotask(() => {
          if (spawnError) {
            child.emit("error", spawnError);
            return;
          }
          if (beforeLines) beforeLines(call);
          const records = typeof lines === "function" ? lines(call) : (lines ?? validLines(call, { decision }));
          for (const record of records) {
            const text = typeof record === "string" ? record : JSON.stringify(record);
            child.stdout.emit("data", Buffer.from(`${text}\n`, "utf8"));
          }
          child.emit("exit", 0, null);
          child.emit("close", 0, null);
        });
      },
      write() {},
      on() {},
      once() {},
    };
    return child;
  };
  t.after(() => {
    cp.spawn = original;
  });
  return calls;
}

function ledgerOnDisk(fixture) {
  const read = readAuthorizationLedger(fixture.session.paths);
  assert.equal(read.error, undefined);
  assert.equal(read.exists, true);
  return read.ledger;
}

test("inline approve persists pending.review settlement, returns exact controller/run schema, and creates no extra cell", async (t) => {
  setupHost(t);
  const fixture = makeFixture("approve");
  const calls = mockSpawn(t, { decision: "approve" });
  const beforeBytes = fs.readFileSync(fixture.resultPath);
  const beforeWorkspace = candidateDigest(fixture.workspace);
  const beforePending = structuredClone(fixture.session.ledger.pending);
  const result = await runInlineReview({
    session: fixture.session,
    resultPath: fixture.resultPath,
    workspace: fixture.workspace,
    record: fixture.record,
    usage: fixture.usage,
    stateDir: fixture.stateDir,
  });
  assert.equal(calls.length, 1);
  assert.deepEqual(Object.keys(result).sort(), ["overrun", "receipt", "reviewTokens", "usage", "verification"]);
  assert.equal(result.receipt.role, "reviewer");
  assert.equal(result.receipt.model, CONTROLLER_REVIEW_MODEL);
  assert.equal(result.receipt.decision, "approve");
  assert.equal(result.verification.approved, true);
  assert.equal(result.verification.verified, true);
  assert.equal(result.verification.authentic, true);
  assert.equal(result.verification.status, "approved");
  assert.deepEqual(result.verification.reasons, []);
  assert.equal(result.reviewTokens, 42);
  assert.deepEqual(result.usage, { known: true, totalTokens: 142, unknownReasons: [] });
  assert.deepEqual(result.overrun, {
    flag: false,
    value: 0,
    cumulativeTokens: 200_142,
    softTargetTokens: 3_000_000,
    reason: null,
  });
  assert.deepEqual(fs.readFileSync(fixture.resultPath), beforeBytes);
  assert.equal(candidateDigest(fixture.workspace), beforeWorkspace);

  // The same pending cell reservation is retained and only gains pending.review.
  assert.equal(fixture.session.ledger.pending.cellKey, beforePending.cellKey);
  assert.equal(fixture.session.ledger.pending.reservationTokens, beforePending.reservationTokens);
  assert.equal(fixture.session.ledger.committed.length, 0);
  assert.equal(fixture.session.ledger.usedCells.length, 0);
  const review = fixture.session.ledger.pending.review;
  assert.equal(review.reservation, `inline-review:auth-inline-1:${result.receipt.nonce}`);
  assert.equal(review.role, "reviewer");
  assert.equal(review.model, CONTROLLER_REVIEW_MODEL);
  assert.equal(review.nonce, result.receipt.nonce);
  assert.equal(review.status, "settled");
  assert.equal(review.state, "settled");
  assert.equal(review.ok, true);
  assert.equal(review.tokens, 42);
  assert.equal(review.usageKnown, true);
  assert.equal(review.sessionId, result.receipt.sessionId);
  assert.deepEqual(review.unknownReasons, []);

  const disk = ledgerOnDisk(fixture);
  assert.deepEqual(disk.pending.review, review);
  assert.equal(disk.committed.length, 0);
  assert.deepEqual(disk.usedCells, []);
  assert.equal(fs.existsSync(path.join(fixture.stateDir, "keys", "reviewer.key.pem")), true);
});

test("known authentic security-reviewer reject counts review usage and flags combined in-flight overrun", async (t) => {
  setupHost(t);
  const fixture = makeFixture("reject", {
    task: "supplemental-audit-redaction",
    tokens: 349_980,
    budget: { cumulativeBeforeTokens: 2_650_000 },
  });
  const calls = mockSpawn(t, { decision: "reject" });
  const result = await runInlineReview({
    session: fixture.session,
    resultPath: fixture.resultPath,
    workspace: fixture.workspace,
    record: fixture.record,
    usage: fixture.usage,
    stateDir: fixture.stateDir,
  });
  assert.equal(calls.length, 1);
  assert.equal(result.receipt.role, "security-reviewer");
  assert.equal(result.receipt.decision, "reject");
  assert.equal(result.verification.approved, false);
  assert.equal(result.verification.verified, false);
  assert.equal(result.verification.authentic, true);
  assert.equal(result.verification.status, "rejected");
  assert.equal(result.verification.decision, "reject");
  assert.deepEqual(result.verification.reasons, ["decision-reject"]);
  assert.equal(result.reviewTokens, 42);
  assert.equal(result.usage.totalTokens, 350_022);
  assert.equal(result.overrun.flag, true);
  assert.equal(result.overrun.value, 22);
  assert.equal(result.overrun.cumulativeTokens, 3_000_022);
  assert.equal(result.overrun.softTargetTokens, 3_000_000);
  assert.equal(result.overrun.reason, "in-flight-soft-target-overrun");
  const review = ledgerOnDisk(fixture).pending.review;
  assert.equal(review.ok, true);
  assert.equal(review.tokens, 42);
  assert.equal(review.role, "security-reviewer");
  assert.equal(review.status, "settled");
});

test("inline review fails closed before spawn on session, grant, identity, cellKey, expiry, usage, and budget problems", async (t) => {
  setupHost(t);
  const calls = mockSpawn(t);
  const cases = [
    {
      label: "wrong reviewer pin",
      mutate: (f) => { f.session.authorization.reviewerModel = "xai/other"; },
      pattern: /reviewer-model-not-authorized/,
    },
    {
      label: "missing pending",
      mutate: (f) => { f.session.ledger.pending = null; },
      pattern: /pending-reservation-required/,
    },
    {
      label: "pending task mismatch",
      mutate: (f) => { f.session.ledger.pending.task = "other"; },
      pattern: /pending-cell-mismatch/,
    },
    {
      label: "pending cellKey mismatch",
      mutate: (f) => { f.session.ledger.pending.cellKey = "forged-cell-key"; },
      pattern: /pending-cell-mismatch/,
    },
    {
      label: "ledger grant identity mismatch",
      mutate: (f) => { f.session.ledger.authorizationId = "other-auth"; },
      pattern: /ledger-identity-mismatch/,
    },
    {
      label: "record budget grant identity mismatch",
      mutateRecord: (r) => { r.budget.authorizationId = "other-auth"; },
      pattern: /record-budget-mismatch/,
    },
    {
      label: "grant arm scope mismatch",
      mutate: (f) => { f.session.authorization.arms = ["vanilla"]; },
      pattern: /grant-record-mismatch/,
    },
    {
      label: "expired grant",
      mutate: (f) => { f.session.authorization.expiresAt = new Date(Date.now() - 1000).toISOString(); },
      pattern: /authorization-expired/,
    },
    {
      label: "terminal stop",
      mutate: (f) => { f.session.ledger.terminalStop = { kind: "model-stop" }; },
      pattern: /authorization-terminal-stop/,
    },
    {
      label: "unknown passed usage",
      mutate: (f) => { f.usage = { known: false, totalTokens: null, unknownReasons: ["worker-session-missing"] }; },
      pattern: /usage-unknown/,
    },
    {
      label: "unknown recorded budget usage",
      mutate: (f) => {
        f.record.budget.usageKnown = false;
        f.record.budget.unknownReasons = ["worker-session-missing"];
        f.record.budget.tokens = null;
        fs.writeFileSync(f.resultPath, `${JSON.stringify(f.record, null, 2)}\n`);
      },
      pattern: /usage-unknown/,
    },
    {
      label: "usage drift",
      mutate: (f) => { f.usage.totalTokens = 101; },
      pattern: /usage-mismatch/,
    },
    {
      label: "budget exhausted before cell",
      budget: { cumulativeBeforeTokens: 3_000_000 },
      pattern: /budget-exhausted/,
    },
    {
      label: "budget exhausted by actual cell usage",
      tokens: 350_000,
      budget: { cumulativeBeforeTokens: 2_650_000 },
      pattern: /budget-exhausted/,
    },
    {
      label: "reservation exceeds remaining target",
      budget: { cumulativeBeforeTokens: 2_900_000 },
      pattern: /reservation-exceeds-soft-target|insufficient-reservation/,
    },
    {
      label: "zero reservation",
      mutate: (f) => { f.session.authorization.budget.perCellReservationTokens = 0; },
      pattern: /invalid-reservation/,
    },
    {
      label: "ineligible record",
      mutate: (f) => {
        f.record.status = "failed";
        fs.writeFileSync(f.resultPath, `${JSON.stringify(f.record, null, 2)}\n`);
      },
      pattern: /review-ineligible|cell-not-accepted/,
    },
    {
      label: "record mismatch",
      mutate: (f) => { f.record.answer = "different"; },
      pattern: /record-result-mismatch/,
    },
    {
      label: "state inside workspace",
      mutate: (f) => { f.stateDir = path.join(f.workspace, "state"); },
      pattern: /unsafe-state-location/,
    },
    {
      label: "missing session paths",
      mutate: (f) => { f.session.paths = {}; },
      pattern: /invalid-session-paths/,
      noLedger: true,
    },
    {
      label: "existing review reservation",
      mutate: (f) => { f.session.ledger.pending.review = { reservation: "existing" }; },
      pattern: /pending-review-unresolved/,
    },
    {
      label: "cell already used",
      mutate: (f) => { f.session.ledger.usedCells.push(f.session.ledger.pending.cellKey); },
      pattern: /cell-already-used/,
    },
  ];
  for (const spec of cases) {
    const fixture = makeFixture(`fail-${spec.label.replace(/\W+/g, "-")}`, {
      ...(spec.tokens !== undefined ? { tokens: spec.tokens } : {}),
      ...(spec.budget ? { budget: spec.budget } : {}),
      ...(spec.mutateRecord ? { mutate: spec.mutateRecord } : {}),
    });
    if (spec.mutate) {
      spec.mutate(fixture);
      if (fixture.session.paths?.ledgerPath && fixture.session.paths?.dir) {
        writeAuthorizationLedger(fixture.session.paths, fixture.session.ledger);
      }
    }
    const beforePending = fixture.session.ledger.pending ? structuredClone(fixture.session.ledger.pending) : null;
    await assert.rejects(
      () => runInlineReview({
        session: fixture.session,
        resultPath: fixture.resultPath,
        workspace: fixture.workspace,
        record: fixture.record,
        usage: fixture.usage,
        stateDir: fixture.stateDir,
      }),
      (err) => {
        assert.match(`${err.code ?? ""} ${err.message}`, spec.pattern, spec.label);
        return true;
      },
      spec.label,
    );
    if (beforePending) {
      assert.deepEqual(fixture.session.ledger.pending, beforePending, `${spec.label}: pending must be retained intact`);
    }
    if (!spec.noLedger) {
      const disk = ledgerOnDisk(fixture);
      if (beforePending) {
        assert.deepEqual(disk.pending, beforePending, `${spec.label}: disk pending must be retained intact`);
      } else {
        assert.equal(disk.pending, null, `${spec.label}: disk pending must remain null`);
      }
    }
  }
  assert.equal(calls.length, 0, "precondition failures must not spawn a reviewer");
});

test("expiry is rechecked immediately before spawn and leaves pending intact", async (t) => {
  setupHost(t);
  const fixture = makeFixture("expiry-recheck");
  const start = Date.now();
  fixture.session.authorization.expiresAt = new Date(start + 1_000).toISOString();
  const beforePending = structuredClone(fixture.session.ledger.pending);
  const originalNow = Date.now;
  let calls = 0;
  Date.now = () => {
    calls += 1;
    return calls === 1 ? start : start + 5_000;
  };
  const spawnCalls = mockSpawn(t);
  t.after(() => {
    Date.now = originalNow;
  });
  try {
    await assert.rejects(
      () => runInlineReview({
        session: fixture.session,
        resultPath: fixture.resultPath,
        workspace: fixture.workspace,
        record: fixture.record,
        usage: fixture.usage,
        stateDir: fixture.stateDir,
      }),
      (err) => {
        assert.equal(err.code, "authorization-expired");
        assert.match(err.message, /authorization-expired/);
        return true;
      },
    );
  } finally {
    Date.now = originalNow;
  }
  assert.equal(spawnCalls.length, 0, "expired grant must not spawn a reviewer");
  assert.deepEqual(fixture.session.ledger.pending, beforePending);
  assert.deepEqual(ledgerOnDisk(fixture).pending, beforePending);
});

test("dispatch failure throws, persists pending.review failure/unknown, and retains pending and immutable result", async (t) => {
  setupHost(t);
  const fixture = makeFixture("dispatch-error");
  const beforeBytes = fs.readFileSync(fixture.resultPath);
  const beforePending = structuredClone(fixture.session.ledger.pending);
  const calls = mockSpawn(t, { spawnError: Object.assign(new Error("spawn failed"), { code: "ENOENT" }) });
  await assert.rejects(
    () => runInlineReview({
      session: fixture.session,
      resultPath: fixture.resultPath,
      workspace: fixture.workspace,
      record: fixture.record,
      usage: fixture.usage,
      stateDir: fixture.stateDir,
    }),
    (err) => {
      assert.equal(err.code, "dispatch-failed");
      assert.match(err.message, /inline review failed: dispatch-failed/);
      return true;
    },
  );
  assert.equal(calls.length, 1);
  assert.equal(fixture.session.ledger.pending.cellKey, beforePending.cellKey);
  const review = fixture.session.ledger.pending.review;
  assert.equal(review.status, "failed");
  assert.equal(review.state, "failed");
  assert.equal(review.ok, false);
  assert.equal(review.tokens, null);
  assert.equal(review.usageKnown, false);
  assert.equal(review.sessionId, null);
  assert.deepEqual(review.unknownReasons, ["review-usage-unknown"]);
  assert.equal(fixture.session.ledger.pending.reservationTokens, beforePending.reservationTokens);
  assert.equal(fixture.session.ledger.committed.length, 0);
  assert.deepEqual(ledgerOnDisk(fixture).pending.review, review);
  assert.deepEqual(fs.readFileSync(fixture.resultPath), beforeBytes);
});

test("unknown reviewer usage fails closed after durable failed settlement and returns no verdict", async (t) => {
  setupHost(t);
  const fixture = makeFixture("unknown-reviewer-usage");
  const beforeBytes = fs.readFileSync(fixture.resultPath);
  const calls = mockSpawn(t, {
    lines: () => [
      { type: "session", version: 3, id: "11111111-2222-3333-4444-555555555555", cwd: null },
      { type: "agent_start" },
    ],
  });
  await assert.rejects(
    () => runInlineReview({
      session: fixture.session,
      resultPath: fixture.resultPath,
      workspace: fixture.workspace,
      record: fixture.record,
      usage: fixture.usage,
      stateDir: fixture.stateDir,
    }),
    (err) => {
      assert.equal(err.code, "dispatch-failed");
      return true;
    },
  );
  assert.equal(calls.length, 1);
  const review = ledgerOnDisk(fixture).pending.review;
  assert.equal(review.status, "failed");
  assert.equal(review.ok, false);
  assert.equal(review.tokens, null);
  assert.equal(review.usageKnown, false);
  assert.deepEqual(review.unknownReasons, ["review-usage-unknown"]);
  assert.deepEqual(fs.readFileSync(fixture.resultPath), beforeBytes);
});

test("workspace or result drift during dispatch yields no verdict and retains settled pending.review accounting", async (t) => {
  for (const [label, drift, pattern] of [
    ["workspace", (fixture) => fs.writeFileSync(path.join(fixture.workspace, "README.md"), "drifted\n"), /workspace-drift/],
    ["result", (fixture) => fs.appendFileSync(fixture.resultPath, " \n"), /result-drift/],
  ]) {
    await t.test(label, async (st) => {
      setupHost(st);
      const fixture = makeFixture(`drift-${label}`);
      const calls = mockSpawn(st, {
        decision: "approve",
        beforeLines: () => drift(fixture),
      });
      await assert.rejects(
        () => runInlineReview({
          session: fixture.session,
          resultPath: fixture.resultPath,
          workspace: fixture.workspace,
          record: fixture.record,
          usage: fixture.usage,
          stateDir: fixture.stateDir,
        }),
        (err) => {
          assert.match(`${err.code ?? ""} ${err.message}`, pattern);
          return true;
        },
      );
      assert.equal(calls.length, 1);
      const review = ledgerOnDisk(fixture).pending.review;
      assert.equal(review.status, "settled");
      assert.equal(review.ok, true);
      assert.equal(review.tokens, 42);
      assert.equal(review.sessionId, "11111111-2222-3333-4444-555555555555");
      assert.equal(fixture.session.ledger.committed.length, 0);
    });
  }
});

test("caller-injected reserve/settle/dispatch hooks are ignored; the production Pi child path is used", async (t) => {
  setupHost(t);
  const fixture = makeFixture("no-injected-hooks");
  const calls = mockSpawn(t, { decision: "approve" });
  let injected = 0;
  const result = await runInlineReview({
    session: fixture.session,
    resultPath: fixture.resultPath,
    workspace: fixture.workspace,
    record: fixture.record,
    usage: fixture.usage,
    stateDir: fixture.stateDir,
    reserve: async () => {
      injected += 1;
      return "injected-reservation";
    },
    settle: async () => {
      injected += 1;
      return true;
    },
    dispatch: async () => {
      injected += 1;
      return { decision: "approve", tokens: 1 };
    },
  });
  assert.equal(injected, 0);
  assert.equal(calls.length, 1);
  assert.equal(result.receipt.model, CONTROLLER_REVIEW_MODEL);
  assert.equal(result.reviewTokens, 42);
  assert.equal(ledgerOnDisk(fixture).pending.review.ok, true);
});
