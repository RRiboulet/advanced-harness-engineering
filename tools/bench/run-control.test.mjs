// Offline, synthetic-only tests for benchctl-07/08 run control.
//
// These tests drive the real tools/bench/run.mjs CLI in explicit stub-plan
// mode with disposable temp state. No provider/model call, credential, network
// access, real result, live ledger or historical record is touched.

import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

import { readStubPlanState } from "./lib/run-control.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "../..");
const RUN_MJS = path.join(HERE, "run.mjs");
const PLAN_ID = "stub-three-by-three";
const ARMS = ["vanilla", "current-warn", "candidate"];
const TASKS = ["task-1", "task-2", "task-3"];
const SENTINEL_PROMPT = "SENTINEL_RAW_PROMPT_7c1a9e5b";
const SENTINEL_SOURCE = "SENTINEL_RAW_SOURCE_2f8d4a6c";
const SENTINEL_PATH = "sensitive-path-sentinel-9b3e7d1a";
const TMP_ROOTS = [];

after(() => {
  for (const root of TMP_ROOTS) {
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ }
  }
});

function scratch(label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `bench-run-control-${label}-`));
  TMP_ROOTS.push(dir);
  return dir;
}

function sha256(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function makePlan({ planId = PLAN_ID, cellStubs = {}, grant = {}, extra = {} } = {}) {
  const tasks = TASKS.map((id) => ({ id, arms: [...ARMS] }));
  const cells = [];
  for (const task of tasks) {
    for (const arm of task.arms) {
      const index = cells.length;
      cells.push({
        task: task.id,
        arm,
        model: "fixture/model",
        stub: { outcome: "passed", tokens: 100, ...(cellStubs[index] ?? {}) },
      });
    }
  }
  return {
    version: 1,
    synthetic: true,
    planId,
    runner: "stub-runner",
    route: { runner: "stub-runner", model: "fixture/model" },
    arms: [...ARMS],
    tasks,
    grant: {
      id: "stub-grant-1",
      authorizationId: "stub-auth-1",
      status: "active",
      expiresAt: "2099-01-01T00:00:00.000Z",
      runner: "stub-runner",
      arms: [...ARMS],
      tasks: [...TASKS],
      models: ["fixture/model"],
      maxCells: 9,
      budget: {
        unit: "tokens",
        softTargetTokens: 100000,
        perCellReservationTokens: 1000,
      },
      ...grant,
    },
    bindings: {
      fixtureTree: {
        fixture: "stub-fixture",
        declaredHash: "a".repeat(64),
        snapshotTreeHash: "b".repeat(40),
      },
      harnessRevision: {
        commit: "c".repeat(40),
        treeHash: "d".repeat(40),
        dirty: false,
      },
      promptSha256: "e".repeat(64),
      instructionSha256: "f".repeat(64),
      graderSha256: "1".repeat(64),
      testManifestSha256: "2".repeat(64),
      toolPermissions: { excludedTools: ["subagent_resume"] },
      timeoutPolicy: { timeoutMs: 1000, override: null, disabled: false },
    },
    cells,
    ...extra,
  };
}

function writePlan(dir, plan) {
  const file = path.join(dir, `${plan.planId}.plan.json`);
  fs.writeFileSync(file, `${JSON.stringify(plan, null, 2)}\n`);
  return file;
}

function pathsFor(stateDir, planId = PLAN_ID) {
  return {
    stateDir,
    planPath: path.join(stateDir, "plans", `${planId}.json`),
    ledgerPath: path.join(stateDir, "ledger", `${planId}.json`),
    lockPath: path.join(stateDir, "ledger", `${planId}.lock`),
    profilesDir: path.join(stateDir, "profiles"),
    credentialsDir: path.join(stateDir, "credentials"),
  };
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function cliEnv() {
  return { ...process.env, PI_OFFLINE: "1" };
}

function runCli(args) {
  return spawnSync(process.execPath, [RUN_MJS, ...args], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    env: cliEnv(),
    timeout: 20_000,
  });
}

function spawnCli(args) {
  const child = spawn(process.execPath, [RUN_MJS, ...args], {
    cwd: REPO_ROOT,
    env: cliEnv(),
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => { stdout += chunk.toString("utf8"); });
  child.stderr.on("data", (chunk) => { stderr += chunk.toString("utf8"); });
  const done = new Promise((resolve) => {
    child.on("close", (code, signal) => resolve({ status: code, signal, stdout, stderr }));
  });
  return { child, done, output: () => ({ stdout, stderr }) };
}

async function waitFor(predicate, { timeout = 8000, interval = 10 } = {}) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, interval));
  }
  throw new Error("timed out waiting for stub control state");
}

function startArgs(planFile, stateDir, extra = []) {
  return ["--stub-plan", planFile, "--stub-state-dir", stateDir, "--plan-id", PLAN_ID, ...extra];
}

function listFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((name) => fs.statSync(path.join(dir, name)).isFile());
}

function scanForSentinels(files, outputs = []) {
  const needles = [SENTINEL_PROMPT, SENTINEL_SOURCE, SENTINEL_PATH];
  for (const file of files) {
    const text = fs.readFileSync(file, "utf8");
    for (const needle of needles) assert.equal(text.includes(needle), false, `sentinel leaked in ${path.basename(file)}`);
  }
  for (const output of outputs) {
    for (const needle of needles) assert.equal(String(output).includes(needle), false, "sentinel leaked in CLI output");
  }
}

async function createPausedAfterTask1(dir, { planOptions = {}, pauseViaCli = true } = {}) {
  const stateDir = path.join(dir, "state");
  const plan = makePlan(planOptions);
  const planFile = writePlan(dir, plan);
  if (!pauseViaCli) {
    const res = runCli(startArgs(planFile, stateDir, ["--pause-after-task", "task-1"]));
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stdout.includes("paused"), true, res.stdout);
  } else {
    const child = spawnCli(startArgs(planFile, stateDir, ["--pause-after-task", "task-1"]));
    const res = await child.done;
    assert.equal(res.status, 0, res.stderr);
  }
  return { stateDir, planFile, plan, paths: pathsFor(stateDir) };
}

test("benchctl-07: durable pause during arm two finishes arm three then pauses before the next task group", async (t) => {
  const dir = scratch("07-pause");
  const stateDir = path.join(dir, "state");
  const paths = pathsFor(stateDir);
  const plan = makePlan({
    cellStubs: {
      1: { delayMs: 1000, tokens: 100 },
      2: { outcome: "failed", tokens: 120 },
    },
    extra: { rawPrompt: SENTINEL_PROMPT, rawSource: SENTINEL_SOURCE },
  });
  const planFile = writePlan(dir, plan);

  const child = spawnCli(startArgs(planFile, stateDir));
  await waitFor(() => {
    try {
      const state = readJson(paths.planPath);
      const ledger = readJson(paths.ledgerPath);
      return state.cells[1].status === "running" && ledger.pending?.cellKey === state.cells[1].cellKey;
    } catch {
      return false;
    }
  });

  const pause = runCli(["pause", PLAN_ID, "--stub-state-dir", stateDir, "--pause-after-task", "task-1"]);
  assert.equal(pause.status, 0, pause.stderr);
  const finished = await child.done;
  assert.equal(finished.status, 0, finished.stderr);
  assert.equal(finished.signal, null, "no simulated launcher failure");

  const state = readJson(paths.planPath);
  const ledger = readJson(paths.ledgerPath);
  assert.equal(state.status, "paused");
  assert.equal(state.completedPrefix.length, 3);
  assert.deepEqual(state.completedPrefix, state.cells.slice(0, 3).map((cell) => cell.cellKey));
  assert.equal(state.attempts, 3);
  assert.equal(state.nextCell, state.cells[3].cellKey);
  assert.equal(state.remainingCells.length, 6);
  assert.equal(state.pause.acknowledged, true);
  assert.equal(state.pause.boundary, "task-1");
  assert.equal(state.pause.reason, "pause-after-task");
  assert.equal(state.pause.completedPrefix.length, 3);
  assert.equal(state.pause.nextCell, state.cells[3].cellKey);
  assert.equal(state.pause.remainingCells.length, 6);
  assert.deepEqual(state.pause.counts, {
    planned: 9,
    attempted: 3,
    passed: 2,
    failed: 1,
    unrun: 6,
    knownTokens: 320,
    unknownUsage: 0,
  });
  assert.equal(state.pauseRequest, null);
  assert.equal(ledger.pending, null);
  assert.equal(ledger.committed.length, 3);
  assert.equal(ledger.usedCells.length, 3);
  assert.equal(ledger.committed[2].outcome, "failed");
  assert.equal(ledger.committed[2].usage.known, true);
  assert.equal(ledger.committed[2].usage.totalTokens, 120);
  assert.equal(ledger.committed.some((entry) => entry.cellKey === state.cells[3].cellKey), false);

  // Boundary was checked before reserving/starting/creating a profile for cell four.
  assert.equal(fs.existsSync(paths.lockPath), false, "pause must release the reservation lock");
  assert.deepEqual(listFiles(paths.credentialsDir), [], "temporary credentials must be closed");
  const profiles = listFiles(paths.profilesDir);
  assert.equal(profiles.length, 3, "no profile may be created for the next group");
  for (const name of profiles) {
    const profile = readJson(path.join(paths.profilesDir, name));
    assert.equal(state.completedPrefix.includes(profile.cellKey), true);
    assert.notEqual(profile.cellKey, state.cells[3].cellKey);
  }

  // Repeated pause is harmless and leaves the paused state byte-for-byte unchanged.
  const beforeRepeat = fs.readFileSync(paths.planPath);
  const repeat = runCli(["pause", PLAN_ID, "--stub-state-dir", stateDir, "--pause-after-task", "task-1"]);
  assert.equal(repeat.status, 0, repeat.stderr);
  assert.match(repeat.stdout, /repeated/);
  assert.deepEqual(fs.readFileSync(paths.planPath), beforeRepeat);

  scanForSentinels(
    [paths.planPath, paths.ledgerPath, ...profiles.map((name) => path.join(paths.profilesDir, name))],
    [finished.stdout, finished.stderr, pause.stdout, pause.stderr, repeat.stdout, repeat.stderr],
  );
  const persistedText = fs.readFileSync(paths.planPath, "utf8") + fs.readFileSync(paths.ledgerPath, "utf8");
  assert.equal(persistedText.includes(stateDir), false, "persisted state must not publish absolute state paths");
  assert.equal(persistedText.includes(REPO_ROOT), false, "persisted state must not publish repo paths");
});

test("benchctl-07: --pause-after-task freezes the target, checks boundary before next group, and rejects unknown/already-passed targets", async (t) => {
  const dir = scratch("07-targets");
  const stateDir = path.join(dir, "state");
  const paths = pathsFor(stateDir);
  const plan = makePlan();
  const planFile = writePlan(dir, plan);

  const badStartStateDir = path.join(dir, "bad-state");
  const unknownStart = runCli(startArgs(planFile, badStartStateDir, ["--pause-after-task", "task-unknown"]));
  assert.notEqual(unknownStart.status, 0);
  assert.match(unknownStart.stderr, /pause-target-unknown/);
  assert.equal(fs.existsSync(badStartStateDir), false, "unknown pause target must have zero side effects");

  const started = runCli(startArgs(planFile, stateDir, ["--pause-after-task", "task-1"]));
  assert.equal(started.status, 0, started.stderr);
  const paused = readJson(paths.planPath);
  assert.equal(paused.status, "paused");
  assert.equal(paused.attempts, 3);
  assert.equal(paused.remainingCells.length, 6);
  assert.equal(listFiles(paths.profilesDir).length, 3);
  assert.equal(fs.existsSync(paths.lockPath), false);

  const stateBefore = fs.readFileSync(paths.planPath);
  const alreadyPassed = runCli(["pause", PLAN_ID, "--stub-state-dir", stateDir, "--pause-after-task", "task-1"]);
  assert.equal(alreadyPassed.status, 0, alreadyPassed.stderr);
  assert.match(alreadyPassed.stdout, /repeated/);
  assert.deepEqual(fs.readFileSync(paths.planPath), stateBefore);

  const completed = runCli(startArgs(planFile, path.join(dir, "completed-state"), ["--pause-after-task", "task-3"]));
  assert.equal(completed.status, 0, completed.stderr);
  const completedState = readJson(pathsFor(path.join(dir, "completed-state")).planPath);
  assert.equal(completedState.status, "completed");
  assert.equal(completedState.remainingCells.length, 0);

  // A target whose group is already passed on an active paused plan is rejected without side effects.
  const dir2 = scratch("07-passed");
  const state2 = path.join(dir2, "state");
  const plan2 = makePlan({ planId: "stub-passed" });
  const file2 = writePlan(dir2, plan2);
  const pausedRun = runCli(["--stub-plan", file2, "--stub-state-dir", state2, "--plan-id", "stub-passed", "--pause-after-task", "task-1"]);
  assert.equal(pausedRun.status, 0, pausedRun.stderr);
  const paths2 = pathsFor(state2, "stub-passed");
  // Simulate a task-0 task id would be unknown; add a fourth target that is already committed via completed prefix.
  const stateBytes = fs.readFileSync(paths2.planPath);
  const unknownPause = runCli(["pause", "stub-passed", "--stub-state-dir", state2, "--pause-after-task", "task-unknown"]);
  assert.notEqual(unknownPause.status, 0);
  assert.match(unknownPause.stderr, /pause-target-unknown/);
  assert.deepEqual(fs.readFileSync(paths2.planPath), stateBytes);
  assert.equal(fs.existsSync(paths2.lockPath), false);
});

test("benchctl-07: terminal integrity, budget and authorization stops take precedence mid-group", async (t) => {
  // Terminal integrity failure on arm two stops before arm three.
  const dir = scratch("07-terminal");
  const stateDir = path.join(dir, "state");
  const paths = pathsFor(stateDir);
  const plan = makePlan({ cellStubs: { 1: { outcome: "failed", evidenceValid: false } } });
  const planFile = writePlan(dir, plan);
  const res = runCli(startArgs(planFile, stateDir, ["--pause-after-task", "task-1"]));
  assert.notEqual(res.status, 0);
  assert.match(res.stderr, /evidence-integrity/);
  const state = readJson(paths.planPath);
  const ledger = readJson(paths.ledgerPath);
  assert.equal(state.status, "stopped");
  assert.equal(state.attempts, 2);
  assert.equal(state.completedPrefix.length, 2);
  assert.equal(state.remainingCells.length, 7);
  assert.equal(state.terminalStop.reason, "evidence-integrity");
  assert.equal(ledger.pending, null);
  assert.equal(ledger.committed.length, 2);
  assert.equal(ledger.usedCells.length, 2);
  assert.equal(ledger.terminalStop.reason, "evidence-integrity");
  assert.equal(fs.existsSync(paths.lockPath), false);
  assert.equal(listFiles(paths.profilesDir).length, 2, "arm three profile must not be created");
  assert.equal(fs.existsSync(path.join(paths.profilesDir, `${encodeURIComponent(state.cells[2].cellKey)}.json`)), false);

  // Budget stop takes precedence even while the task group is unfinished.
  const dirBudget = scratch("07-budget");
  const budgetState = path.join(dirBudget, "state");
  const budgetPaths = pathsFor(budgetState);
  const budgetPlan = makePlan({
    grant: {
      budget: { unit: "tokens", softTargetTokens: 250, perCellReservationTokens: 100 },
    },
  });
  const budgetFile = writePlan(dirBudget, budgetPlan);
  const budgetRes = runCli(startArgs(budgetFile, budgetState, ["--pause-after-task", "task-1"]));
  assert.notEqual(budgetRes.status, 0);
  assert.match(budgetRes.stderr, /reservation-exceeds-soft-target/);
  const budgetStateJson = readJson(budgetPaths.planPath);
  const budgetLedger = readJson(budgetPaths.ledgerPath);
  assert.equal(budgetStateJson.status, "stopped");
  assert.equal(budgetStateJson.attempts, 2);
  assert.equal(budgetStateJson.lastStop.reason, "reservation-exceeds-soft-target");
  assert.equal(budgetLedger.pending, null);
  assert.equal(budgetLedger.committed.length, 2);
  assert.equal(fs.existsSync(pathsFor(budgetState).lockPath), false);
  assert.equal(listFiles(budgetPaths.profilesDir).length, 2);

  // Authorization expiry mid-group also stops before the next reservation/start/profile.
  const dirExpired = scratch("07-expired");
  const expiredState = path.join(dirExpired, "state");
  const expiredPaths = pathsFor(expiredState);
  const expiredPlan = makePlan({
    grant: { expiresAt: new Date(Date.now() + 2000).toISOString() },
    cellStubs: { 0: { delayMs: 2500 } },
  });
  const expiredFile = writePlan(dirExpired, expiredPlan);
  const expiredRes = runCli(startArgs(expiredFile, expiredState, ["--pause-after-task", "task-1"]));
  assert.notEqual(expiredRes.status, 0);
  assert.match(expiredRes.stderr, /authorization-expired/);
  const expiredStateJson = readJson(expiredPaths.planPath);
  assert.equal(expiredStateJson.status, "stopped");
  assert.equal(expiredStateJson.attempts, 1);
  assert.equal(expiredStateJson.lastStop.reason, "authorization-expired");
  assert.equal(listFiles(expiredPaths.profilesDir).length, 1);
});

test("benchctl-07: an already-passed pause target on an active plan is rejected without side effects", async () => {
  const dir = scratch("07-active-passed");
  const stateDir = path.join(dir, "state");
  const paths = pathsFor(stateDir, "stub-active-passed");
  const plan = makePlan({ planId: "stub-active-passed", cellStubs: { 3: { delayMs: 1200 } } });
  const planFile = writePlan(dir, plan);
  const child = spawnCli(["--stub-plan", planFile, "--stub-state-dir", stateDir, "--plan-id", "stub-active-passed"]);
  await waitFor(() => {
    try {
      const state = readJson(paths.planPath);
      const ledger = readJson(paths.ledgerPath);
      return state.cells[3].status === "running" && ledger.pending?.cellKey === state.cells[3].cellKey;
    } catch {
      return false;
    }
  });
  const before = fs.readFileSync(paths.planPath);
  const alreadyPassed = runCli(["pause", "stub-active-passed", "--stub-state-dir", stateDir, "--pause-after-task", "task-1"]);
  assert.notEqual(alreadyPassed.status, 0);
  assert.match(alreadyPassed.stderr, /pause-target-already-passed/);
  assert.deepEqual(fs.readFileSync(paths.planPath), before);
  const finished = await child.done;
  assert.equal(finished.status, 0, finished.stderr);
  assert.equal(readJson(paths.planPath).status, "completed");
  assert.equal(fs.existsSync(paths.lockPath), false);
});

test("benchctl-07: unavailable evidence, missing state, lock contention and unsupported envelopes fail closed with zero side effects", async () => {
  const dir = scratch("07-unavailable");
  const stateDir = path.join(dir, "state");
  const paths = pathsFor(stateDir);

  const plan = makePlan();
  delete plan.bindings;
  const badPlanFile = writePlan(dir, plan);
  const bad = runCli(startArgs(badPlanFile, stateDir));
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /plan-evidence-unavailable/);
  assert.equal(fs.existsSync(stateDir), false, "unavailable plan policy must not create state or reservations");
  assert.equal(fs.existsSync(paths.planPath), false);

  const missingPause = runCli(["pause", PLAN_ID, "--stub-state-dir", path.join(dir, "missing-state"), "--pause-after-task", "task-1"]);
  assert.notEqual(missingPause.status, 0);
  assert.match(missingPause.stderr, /control-state-unavailable/);

  // Lock contention fixture: hold the reservation lock and confirm reject/no writes.
  const dirLock = scratch("07-lock");
  const lockState = path.join(dirLock, "state");
  const lockPaths = pathsFor(lockState);
  const goodPlan = makePlan({ planId: "stub-lock" });
  const goodFile = writePlan(dirLock, goodPlan);
  const started = runCli(["--stub-plan", goodFile, "--stub-state-dir", lockState, "--plan-id", "stub-lock", "--pause-after-task", "task-1"]);
  assert.equal(started.status, 0, started.stderr);
  const lockStatePaths = pathsFor(lockState, "stub-lock");
  const beforeLock = fs.readFileSync(lockStatePaths.planPath);
  fs.writeFileSync(lockStatePaths.lockPath, `${JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() })}\n`);
  const blocked = runCli(["pause", "stub-lock", "--stub-state-dir", lockState, "--pause-after-task", "task-2"]);
  assert.notEqual(blocked.status, 0);
  assert.match(blocked.stderr, /authorization-busy/);
  assert.deepEqual(fs.readFileSync(lockStatePaths.planPath), beforeLock);
  assert.equal(fs.existsSync(lockStatePaths.lockPath), true, "existing lock must not be weakened or deleted");

  // Unsupported control envelope version fails closed without rewriting state.
  const dirVersion = scratch("07-version");
  const versionState = path.join(dirVersion, "state");
  const versionPlan = makePlan({ planId: "stub-version" });
  const versionFile = writePlan(dirVersion, versionPlan);
  const versionStart = runCli(["--stub-plan", versionFile, "--stub-state-dir", versionState, "--plan-id", "stub-version", "--pause-after-task", "task-1"]);
  assert.equal(versionStart.status, 0, versionStart.stderr);
  const versionPaths = pathsFor(versionState, "stub-version");
  const state = readJson(versionPaths.planPath);
  state.envelope = { version: 2, protocol: "bench-run-control-v1" };
  fs.writeFileSync(versionPaths.planPath, `${JSON.stringify(state, null, 2)}\n`);
  const versionBytes = fs.readFileSync(versionPaths.planPath);
  const versionPause = runCli(["pause", "stub-version", "--stub-state-dir", versionState, "--pause-after-task", "task-2"]);
  assert.notEqual(versionPause.status, 0);
  assert.match(versionPause.stderr, /control-state-unsupported-version/);
  assert.deepEqual(fs.readFileSync(versionPaths.planPath), versionBytes);
  assert.equal(fs.existsSync(versionPaths.lockPath), false);
});

function continuationScope(state, overrides = {}) {
  return {
    version: 1,
    kind: "bench-continuation-scope-v1",
    planId: state.planId,
    planFingerprint: state.planFingerprint,
    authorizationId: state.spec.grant.authorizationId,
    route: { ...state.spec.route },
    cells: [...state.remainingCells],
    ...overrides,
  };
}

function writeScope(dir, name, scope) {
  const file = path.join(dir, `${name}.scope.json`);
  fs.writeFileSync(file, `${JSON.stringify(scope, null, 2)}\n`);
  return file;
}

function resumeArgs(planId, stateDir, scopeFile) {
  const args = ["resume", planId, "--stub-state-dir", stateDir];
  if (scopeFile !== undefined) args.push("--continuation-scope", scopeFile);
  return args;
}

function pausedFixture(label, options = {}) {
  const dir = scratch(label);
  const stateDir = path.join(dir, "state");
  const planId = options.planId ?? `stub-${label}`;
  const plan = makePlan({ planId, ...(options.planOptions ?? {}) });
  const planFile = writePlan(dir, plan);
  const res = runCli([
    "--stub-plan", planFile, "--stub-state-dir", stateDir, "--plan-id", planId,
    "--pause-after-task", "task-1",
  ]);
  assert.equal(res.status, 0, res.stderr);
  const paths = pathsFor(stateDir, planId);
  const state = readJson(paths.planPath);
  return { dir, stateDir, planId, planFile, paths, state };
}

test("benchctl-08: explicit resume completes only remaining ordered cells once and preserves prefix/prior spend", async () => {
  const fixture = pausedFixture("08-resume", {
    planId: "stub-08-resume",
    planOptions: { cellStubs: { 1: { outcome: "failed", tokens: 120 } } },
  });
  const { dir, stateDir, planId, paths, state } = fixture;
  const priorLedger = readJson(paths.ledgerPath);
  assert.equal(priorLedger.committed.length, 3);
  assert.equal(priorLedger.usedCells.length, 3);
  const priorTokens = priorLedger.committed.reduce((sum, entry) => sum + entry.usage.totalTokens, 0);
  assert.equal(priorTokens, 320);
  assert.equal(priorLedger.committed[1].outcome, "failed");
  const scopeFile = writeScope(dir, "valid", continuationScope(state));

  const resumed = runCli(resumeArgs(planId, stateDir, scopeFile));
  assert.equal(resumed.status, 0, resumed.stderr);
  assert.match(resumed.stdout, /"status":"completed"/);

  const afterState = readJson(paths.planPath);
  const afterLedger = readJson(paths.ledgerPath);
  assert.equal(afterState.status, "completed");
  assert.equal(afterState.attempts, 9);
  assert.equal(afterState.completedPrefix.length, 9);
  assert.equal(afterState.nextCell, null);
  assert.deepEqual(afterState.remainingCells, []);
  assert.equal(afterState.continuation.priorSpend.attempts, 3);
  assert.equal(afterState.continuation.priorSpend.knownTokens, 320);
  assert.equal(afterState.counts.passed, 8);
  assert.equal(afterState.counts.failed, 1);
  assert.equal(afterState.cells[1].outcome, "failed");
  assert.equal(afterState.continuation.scopeDigest, sha256(canonicalScope(continuationScope(state))));
  assert.equal(afterLedger.pending, null);
  assert.equal(afterLedger.committed.length, 9);
  assert.equal(afterLedger.usedCells.length, 9);
  assert.equal(new Set(afterLedger.usedCells).size, 9);
  assert.deepEqual(afterLedger.committed.slice(0, 3), priorLedger.committed, "completed prefix and prior spend must be preserved");
  assert.equal(afterLedger.committed.reduce((sum, entry) => sum + entry.usage.totalTokens, 0), 920);
  assert.equal(afterLedger.committed[1].outcome, "failed", "ordinary failed check remains measured without retry");
  assert.equal(fs.existsSync(paths.lockPath), false);
  assert.equal(listFiles(paths.credentialsDir).length, 0);
  assert.equal(listFiles(paths.profilesDir).length, 9);

  // Repeating resume after completion is harmless and dispatches nothing.
  const stateBytes = fs.readFileSync(paths.planPath);
  const repeated = runCli(resumeArgs(planId, stateDir, scopeFile));
  assert.equal(repeated.status, 0, repeated.stderr);
  assert.match(repeated.stdout, /"repeated":true/);
  assert.deepEqual(fs.readFileSync(paths.planPath), stateBytes);

  scanForSentinels([paths.planPath, paths.ledgerPath], [resumed.stdout, resumed.stderr, repeated.stdout, repeated.stderr]);
});

function canonicalScope(scope) {
  // Mirrors the module canonical digest for exact scope evidence without exporting internals.
  const order = (value) => {
    if (value === undefined) return "null";
    if (value === null || typeof value !== "object") return JSON.stringify(value);
    if (Array.isArray(value)) return `[${value.map(order).join(",")}]`;
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${order(value[key])}`).join(",")}}`;
  };
  return order(scope);
}

test("benchctl-08: continuation rejection matrix fails closed with bounded reasons and zero side effects", async () => {
  const cases = [
    {
      name: "missing-scope",
      expected: /continuation-scope-required/,
      async setup(fixture) { return undefined; },
    },
    {
      name: "stale-fingerprint",
      expected: /plan-fingerprint-mismatch/,
      async setup(fixture) {
        return writeScope(fixture.dir, "stale", continuationScope(fixture.state, { planFingerprint: "0".repeat(64) }));
      },
    },
    {
      name: "route-drift",
      expected: /route-drift/,
      async setup(fixture) {
        return writeScope(fixture.dir, "route", continuationScope(fixture.state, { route: { runner: "stub-runner", model: "other/model" } }));
      },
    },
    {
      name: "covers-attempted",
      expected: /scope-covers-attempted-cell/,
      async setup(fixture) {
        return writeScope(fixture.dir, "attempted", continuationScope(fixture.state, {
          cells: [fixture.state.cells[0].cellKey, ...fixture.state.remainingCells],
        }));
      },
    },
    {
      name: "partial-scope",
      expected: /scope-cells-invalid/,
      async setup(fixture) {
        return writeScope(fixture.dir, "partial", continuationScope(fixture.state, {
          cells: fixture.state.remainingCells.slice(1),
        }));
      },
    },
    {
      name: "new-grant",
      expected: /scope-authorization-mismatch/,
      async setup(fixture) {
        return writeScope(fixture.dir, "grant", continuationScope(fixture.state, { authorizationId: "new-grant" }));
      },
    },
    {
      name: "terminal-stop",
      expected: /terminal-stop-precedence/,
      async setup(fixture) {
        const ledger = readJson(fixture.paths.ledgerPath);
        ledger.terminalStop = { schemaVersion: 1, kind: "terminal-stop", reason: "evidence-integrity" };
        fs.writeFileSync(fixture.paths.ledgerPath, `${JSON.stringify(ledger, null, 2)}\n`);
        return writeScope(fixture.dir, "terminal", continuationScope(fixture.state));
      },
    },
    {
      name: "spent-grant",
      expected: /budget-exhausted/,
      async setup(fixture) {
        const scopeFile = writeScope(fixture.dir, "spent", continuationScope(fixture.state));
        return scopeFile;
      },
      planOptions: {
        grant: { budget: { unit: "tokens", softTargetTokens: 300, perCellReservationTokens: 100 } },
      },
    },
    {
      name: "lock-contention",
      expected: /authorization-busy/,
      async setup(fixture) {
        const scopeFile = writeScope(fixture.dir, "lock", continuationScope(fixture.state));
        fs.writeFileSync(fixture.paths.lockPath, `${JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() })}\n`);
        return scopeFile;
      },
    },
  ];

  for (const scenario of cases) {
    const fixture = pausedFixture(`08-reject-${scenario.name}`, {
      planId: `stub-reject-${scenario.name}`,
      planOptions: scenario.planOptions,
    });
    const stateBefore = fs.readFileSync(fixture.paths.planPath);
    const ledgerBefore = fs.readFileSync(fixture.paths.ledgerPath);
    const profilesBefore = listFiles(fixture.paths.profilesDir).length;
    const scopeFile = await scenario.setup(fixture);
    if (scenario.name === "terminal-stop" || scenario.name === "lock-contention") {
      // Read state bytes after the fixture scenario setup writes its crash/stop marker.
      var stateAfterSetup = fs.readFileSync(fixture.paths.planPath);
      var ledgerAfterSetup = fs.readFileSync(fixture.paths.ledgerPath);
      var profilesAfterSetup = listFiles(fixture.paths.profilesDir).length;
      const result = runCli(resumeArgs(fixture.planId, fixture.stateDir, scopeFile));
      assert.notEqual(result.status, 0, `${scenario.name} must be rejected`);
      assert.match(result.stderr, scenario.expected, `${scenario.name}: ${result.stderr}`);
      assert.deepEqual(fs.readFileSync(fixture.paths.planPath), stateAfterSetup, `${scenario.name}: plan unchanged`);
      assert.deepEqual(fs.readFileSync(fixture.paths.ledgerPath), ledgerAfterSetup, `${scenario.name}: ledger unchanged`);
      assert.equal(listFiles(fixture.paths.profilesDir).length, profilesAfterSetup, `${scenario.name}: no profile`);
      if (scenario.name === "lock-contention") {
        assert.equal(fs.existsSync(fixture.paths.lockPath), true, "existing lock must remain untouched");
      }
      continue;
    }
    const result = runCli(resumeArgs(fixture.planId, fixture.stateDir, scopeFile));
    assert.notEqual(result.status, 0, `${scenario.name} must be rejected`);
    assert.match(result.stderr, scenario.expected, `${scenario.name}: ${result.stderr}`);
    assert.deepEqual(fs.readFileSync(fixture.paths.planPath), stateBefore, `${scenario.name}: plan unchanged`);
    assert.deepEqual(fs.readFileSync(fixture.paths.ledgerPath), ledgerBefore, `${scenario.name}: ledger unchanged`);
    assert.equal(listFiles(fixture.paths.profilesDir).length, profilesBefore, `${scenario.name}: no profile`);
    assert.equal(fs.existsSync(fixture.paths.lockPath), false, `${scenario.name}: lock released`);
  }

  const missing = runCli(resumeArgs("missing-plan", path.join(scratch("08-missing"), "state"), path.join(scratch("08-missing-scope"), "scope.json")));
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /control-state-unavailable/);
});

test("benchctl-08: expired grant and interrupted process pending reservation both fail closed", async () => {
  const dir = scratch("08-expired");
  const stateDir = path.join(dir, "state");
  const planId = "stub-08-expired";
  const plan = makePlan({ planId, grant: { expiresAt: new Date(Date.now() + 1600).toISOString() } });
  const planFile = writePlan(dir, plan);
  const started = runCli(["--stub-plan", planFile, "--stub-state-dir", stateDir, "--plan-id", planId, "--pause-after-task", "task-1"]);
  assert.equal(started.status, 0, started.stderr);
  const paths = pathsFor(stateDir, planId);
  const pausedState = readJson(paths.planPath);
  const scopeFile = writeScope(dir, "expired", continuationScope(pausedState));
  await new Promise((resolve) => setTimeout(resolve, 1900));
  const stateBytes = fs.readFileSync(paths.planPath);
  const ledgerBytes = fs.readFileSync(paths.ledgerPath);
  const expired = runCli(resumeArgs(planId, stateDir, scopeFile));
  assert.notEqual(expired.status, 0);
  assert.match(expired.stderr, /authorization-expired/);
  assert.deepEqual(fs.readFileSync(paths.planPath), stateBytes);
  assert.deepEqual(fs.readFileSync(paths.ledgerPath), ledgerBytes);
  assert.equal(listFiles(paths.profilesDir).length, 3);

  // Real interrupted process: kill while cell two is reserved/running.
  const dirCrash = scratch("08-crash");
  const crashState = path.join(dirCrash, "state");
  const crashPlanId = "stub-08-crash";
  const crashPlan = makePlan({ planId: crashPlanId, cellStubs: { 1: { delayMs: 1500 } } });
  const crashFile = writePlan(dirCrash, crashPlan);
  const crashPaths = pathsFor(crashState, crashPlanId);
  const crashed = spawnCli(["--stub-plan", crashFile, "--stub-state-dir", crashState, "--plan-id", crashPlanId]);
  await waitFor(() => {
    try {
      const state = readJson(crashPaths.planPath);
      const ledger = readJson(crashPaths.ledgerPath);
      return state.cells[1].status === "running" && ledger.pending?.cellKey === state.cells[1].cellKey;
    } catch {
      return false;
    }
  });
  crashed.child.kill("SIGKILL");
  const crashResult = await crashed.done;
  assert.equal(crashResult.signal, "SIGKILL");
  const crashedState = readJson(crashPaths.planPath);
  const crashedLedger = readJson(crashPaths.ledgerPath);
  assert.equal(crashedState.status, "running");
  assert.equal(crashedLedger.pending.cellKey, crashedState.cells[1].cellKey);
  const profilesBefore = listFiles(crashPaths.profilesDir).length;
  const stateBefore = fs.readFileSync(crashPaths.planPath);
  const ledgerBefore = fs.readFileSync(crashPaths.ledgerPath);
  const crashScope = writeScope(dirCrash, "crash", continuationScope(crashedState));
  const rejected = runCli(resumeArgs(crashPlanId, crashState, crashScope));
  assert.notEqual(rejected.status, 0);
  assert.match(rejected.stderr, /pending-reservation-unresolved/);
  assert.equal(listFiles(crashPaths.profilesDir).length, profilesBefore, "no new profile or start after pending ambiguity");
  assert.deepEqual(fs.readFileSync(crashPaths.planPath), stateBefore);
  assert.deepEqual(fs.readFileSync(crashPaths.ledgerPath), ledgerBefore);
});

test("benchctl-08: two simultaneous resumes dispatch cell four once with no duplicate start or reservation", async () => {
  const fixture = pausedFixture("08-race", {
    planId: "stub-08-race",
    planOptions: { cellStubs: { 3: { delayMs: 400 } } },
  });
  const { dir, stateDir, planId, paths, state } = fixture;
  const scopeFile = writeScope(dir, "race", continuationScope(state));
  const first = spawnCli(resumeArgs(planId, stateDir, scopeFile));
  const second = spawnCli(resumeArgs(planId, stateDir, scopeFile));
  const [r1, r2] = await Promise.all([first.done, second.done]);
  assert.equal(r1.status, 0, r1.stderr);
  assert.equal(r2.status, 0, r2.stderr);

  const afterState = readJson(paths.planPath);
  const afterLedger = readJson(paths.ledgerPath);
  assert.equal(afterState.status, "completed");
  assert.equal(afterState.attempts, 9);
  assert.equal(afterLedger.committed.length, 9);
  assert.equal(afterLedger.usedCells.length, 9);
  assert.equal(new Set(afterLedger.usedCells).size, 9);
  const cellFourKey = state.cells[3].cellKey;
  assert.equal(afterLedger.committed.filter((entry) => entry.cellKey === cellFourKey).length, 1);
  assert.equal(afterLedger.usedCells.filter((key) => key === cellFourKey).length, 1);
  assert.equal(listFiles(paths.profilesDir).length, 9);
  assert.equal(listFiles(paths.credentialsDir).length, 0);
  assert.equal(fs.existsSync(paths.lockPath), false);
  const combinedOutput = `${r1.stdout}${r1.stderr}${r2.stdout}${r2.stderr}`;
  assert.match(combinedOutput, /already-active|repeated/);
});

test("benchctl-08: terminal/usage stop during resume prevents the next reservation and preserves original outcome", async () => {
  const fixture = pausedFixture("08-stop", {
    planId: "stub-08-stop",
    planOptions: { cellStubs: { 3: { outcome: "failed", evidenceValid: false } } },
  });
  const { dir, stateDir, planId, paths, state } = fixture;
  const scopeFile = writeScope(dir, "stop", continuationScope(state));
  const result = runCli(resumeArgs(planId, stateDir, scopeFile));
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /evidence-integrity/);
  const afterState = readJson(paths.planPath);
  const afterLedger = readJson(paths.ledgerPath);
  assert.equal(afterState.status, "stopped");
  assert.equal(afterState.attempts, 4);
  assert.equal(afterState.completedPrefix.length, 4);
  assert.equal(afterState.terminalStop.reason, "evidence-integrity");
  assert.equal(afterState.cells[3].outcome, "failed");
  assert.equal(afterLedger.pending, null);
  assert.equal(afterLedger.committed.length, 4);
  assert.equal(afterLedger.usedCells.length, 4);
  assert.equal(listFiles(paths.profilesDir).length, 4, "no profile/start/reservation for cell five");
  assert.equal(afterLedger.committed.some((entry) => entry.cellKey === afterState.cells[4].cellKey), false);
  assert.equal(fs.existsSync(paths.lockPath), false);
});

test("benchctl-08: versioned control envelope reader distinguishes absent, legacy, unsupported and supported state", async () => {
  const missingDir = path.join(scratch("08-reader-missing"), "state");
  const absent = readStubPlanState(missingDir, PLAN_ID);
  assert.equal(absent.present, false);
  assert.equal(absent.status, "absent");

  const fixture = pausedFixture("08-reader");
  const { paths, stateDir, planId } = fixture;
  const supported = readStubPlanState(stateDir, planId);
  assert.equal(supported.present, true);
  assert.equal(supported.supported, true);
  assert.equal(supported.legacy, false);
  assert.equal(supported.state.pause.acknowledged, true);
  assert.equal(supported.state.cells[0].evidence.version, 1);
  assert.equal(supported.state.cells[0].evidence.protocol, "bench-evidence-v1");

  const original = readJson(paths.planPath);
  const legacy = { ...original };
  delete legacy.envelope;
  fs.writeFileSync(paths.planPath, `${JSON.stringify(legacy, null, 2)}\n`);
  const legacyRead = readStubPlanState(stateDir, planId);
  assert.equal(legacyRead.present, true);
  assert.equal(legacyRead.legacy, true);
  assert.equal(legacyRead.supported, false);

  const unsupported = { ...original, envelope: { version: 2, protocol: "bench-run-control-v1" } };
  fs.writeFileSync(paths.planPath, `${JSON.stringify(unsupported, null, 2)}\n`);
  const unsupportedRead = readStubPlanState(stateDir, planId);
  assert.equal(unsupportedRead.supported, false);
  assert.equal(unsupportedRead.status, "unsupported-version");
  assert.ok(unsupportedRead.reasons.includes("control-state-unsupported-version"));

  const otherProtocol = { ...original, envelope: { version: 1, protocol: "other-protocol-v1" } };
  fs.writeFileSync(paths.planPath, `${JSON.stringify(otherProtocol, null, 2)}\n`);
  const protocolRead = readStubPlanState(stateDir, planId);
  assert.equal(protocolRead.supported, false);
  assert.equal(protocolRead.status, "unsupported-protocol");
});
