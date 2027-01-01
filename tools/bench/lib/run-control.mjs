// Offline, synthetic stub-plan run control (benchctl-07 / R5 pause boundary).
//
// This module owns only pause request/boundary scheduling state. It reuses the
// existing authorization lock/ledger helpers with a dedicated synthetic state
// directory so synthetic plans can never touch live ledgers, results, profile
// credentials or historical records. No arbitrary code is executed: stub plan
// cells are data-only simulated outcomes.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  acquireAuthorizationLock,
  authorizationCellKey,
  parseFullModelIdentity,
  readAuthorizationLedger,
  writeAuthorizationLedger,
} from "./authorization.mjs";
import { canonicalJson, unavailableCaseResults } from "./case-results.mjs";
import { attachEvidenceEnvelope } from "./evidence-envelope.mjs";

export const RUN_CONTROL_ENVELOPE_VERSION = 1;
export const RUN_CONTROL_ENVELOPE_PROTOCOL = "bench-run-control-v1";
export const STUB_PLAN_PROTOCOL = "bench-stub-plan-v1";
export const CONTINUATION_SCOPE_PROTOCOL = "bench-continuation-scope-v1";

const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const HEX_RE = /^[0-9a-f]{7,64}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const MODEL_HASH_RE = /^[0-9a-f]{40}$/;
const STUB_OUTCOMES = new Set(["passed", "failed"]);
const STUB_TERMINALS = new Set(["evidence-integrity", "authorization", "budget"]);
const LOCK_RETRY_MS = 200;
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

export class StubControlError extends Error {
  constructor(reason, details = {}) {
    super(reason);
    this.name = "StubControlError";
    this.reason = reason;
    this.details = details;
  }
}

function fail(reason, details = {}) {
  throw new StubControlError(reason, details);
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function sha256(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function safeId(value) {
  return typeof value === "string" && SAFE_ID_RE.test(value);
}

function safeString(value, max = 120) {
  return typeof value === "string" && value.length > 0 && value.length <= max && !/[\0\r\n]/.test(value)
    ? value
    : null;
}

function isInside(child, parent) {
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function resolveControlPaths(stateDir, planId, { create = false } = {}) {
  if (!safeId(planId)) fail("plan-id-invalid");
  if (typeof stateDir !== "string" || !stateDir.trim()) fail("synthetic-state-dir-required");
  const abs = path.resolve(stateDir);
  const liveResults = path.join(REPO_ROOT, "tools", "bench", "results");
  if (
    isInside(abs, liveResults) ||
    abs.split(path.sep).includes(".authorization") ||
    abs.split(path.sep).includes("sessions")
  ) {
    fail("synthetic-state-dir-forbidden");
  }
  if (create) {
    fs.mkdirSync(abs, { recursive: true, mode: 0o700 });
  } else if (!fs.existsSync(abs)) {
    fail("control-state-unavailable");
  }
  const stat = fs.lstatSync(abs);
  if (stat.isSymbolicLink() || !stat.isDirectory()) fail("synthetic-state-dir-forbidden");
  if (create) fs.chmodSync(abs, 0o700);
  const ledgerDir = path.join(abs, "ledger");
  return {
    dir: ledgerDir,
    stateRoot: abs,
    plansDir: path.join(abs, "plans"),
    planPath: path.join(abs, "plans", `${planId}.json`),
    ledgerDir,
    ledgerPath: path.join(ledgerDir, `${planId}.json`),
    lockPath: path.join(ledgerDir, `${planId}.lock`),
    profilesDir: path.join(abs, "profiles"),
    credentialsDir: path.join(abs, "credentials"),
  };
}

function readJsonStrict(file, reason) {
  let stat;
  try {
    stat = fs.lstatSync(file);
  } catch {
    fail(reason);
  }
  if (stat.isSymbolicLink() || !stat.isFile()) fail(reason);
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    fail(reason);
  }
}

function writePlanStateAtomic(paths, state) {
  fs.mkdirSync(paths.plansDir, { recursive: true, mode: 0o700 });
  const tmp = `${paths.planPath}.tmp-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
  fs.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, paths.planPath);
  try { fs.chmodSync(paths.planPath, 0o600); } catch { /* best effort */ }
}

function writeSyntheticLedger(paths, ledger) {
  writeAuthorizationLedger(paths, ledger);
  try { fs.chmodSync(paths.ledgerPath, 0o600); } catch { /* best effort */ }
}

async function withControlLock(paths, fn, { retry = false } = {}) {
  const deadline = Date.now() + (retry ? LOCK_RETRY_MS : 0);
  let release;
  while (!release) {
    try {
      release = acquireAuthorizationLock(paths);
    } catch (err) {
      if (err && err.reason === "authorization-busy" && Date.now() < deadline) {
        await sleep(10);
        continue;
      }
      if (err && err.reason === "authorization-busy") fail("authorization-busy");
      throw err;
    }
  }
  try {
    return await fn();
  } finally {
    release();
  }
}

function sanitizeJson(value, depth = 0) {
  if (depth > 4) fail("plan-invalid");
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) fail("plan-invalid");
    return value;
  }
  if (typeof value === "string") {
    if (value.length > 160 || /[\0\r\n]/.test(value)) fail("plan-invalid");
    return value;
  }
  if (Array.isArray(value)) {
    if (value.length > 64) fail("plan-invalid");
    return value.map((entry) => sanitizeJson(entry, depth + 1));
  }
  if (isPlainObject(value)) {
    const out = {};
    for (const [key, nested] of Object.entries(value)) {
      if (!/^[A-Za-z0-9._-]{1,64}$/.test(key)) fail("plan-invalid");
      out[key] = sanitizeJson(nested, depth + 1);
    }
    return out;
  }
  fail("plan-invalid");
}

function validateBindings(raw) {
  if (!isPlainObject(raw)) fail("plan-evidence-unavailable");
  const fixture = raw.fixtureTree;
  const revision = raw.harnessRevision;
  if (!isPlainObject(fixture) || !isPlainObject(revision)) fail("plan-evidence-unavailable");
  if (typeof fixture.snapshotTreeHash !== "string" || !MODEL_HASH_RE.test(fixture.snapshotTreeHash)) {
    fail("plan-evidence-unavailable");
  }
  if (fixture.declaredHash !== undefined && fixture.declaredHash !== null && (typeof fixture.declaredHash !== "string" || !SHA256_RE.test(fixture.declaredHash))) {
    fail("plan-bindings-invalid");
  }
  if (typeof revision.commit !== "string" || !HEX_RE.test(revision.commit)) fail("plan-evidence-unavailable");
  if (typeof revision.treeHash !== "string" || !HEX_RE.test(revision.treeHash)) fail("plan-evidence-unavailable");
  const requiredDigests = ["promptSha256", "instructionSha256", "graderSha256", "testManifestSha256"];
  for (const field of requiredDigests) {
    if (typeof raw[field] !== "string" || !SHA256_RE.test(raw[field])) fail("plan-evidence-unavailable");
  }
  if (!isPlainObject(raw.toolPermissions)) fail("plan-evidence-unavailable");
  if (!isPlainObject(raw.timeoutPolicy)) fail("plan-evidence-unavailable");
  const timeoutMs = raw.timeoutPolicy.timeoutMs;
  if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs < 0) fail("plan-evidence-unavailable");
  return {
    fixtureTree: {
      fixture: safeString(fixture.fixture, 80) ?? "stub-fixture",
      declaredHash: typeof fixture.declaredHash === "string" ? fixture.declaredHash : null,
      snapshotTreeHash: fixture.snapshotTreeHash,
    },
    harnessRevision: {
      commit: revision.commit,
      treeHash: revision.treeHash,
      dirty: revision.dirty === true,
    },
    promptSha256: raw.promptSha256,
    instructionSha256: raw.instructionSha256,
    graderSha256: raw.graderSha256,
    testManifestSha256: raw.testManifestSha256,
    toolPermissions: sanitizeJson(raw.toolPermissions),
    timeoutPolicy: {
      timeoutMs,
      override: typeof raw.timeoutPolicy.override === "number" && Number.isFinite(raw.timeoutPolicy.override)
        ? raw.timeoutPolicy.override
        : null,
      disabled: raw.timeoutPolicy.disabled === true,
    },
  };
}

function validateGrant(raw, { route, arms, tasks }) {
  if (!isPlainObject(raw)) fail("plan-invalid");
  const authorizationId = raw.authorizationId ?? raw.id;
  const id = raw.id ?? authorizationId;
  if (!safeId(authorizationId) || !safeId(id)) fail("authorization-scope-invalid");
  if (!safeString(raw.status, 40)) fail("authorization-scope-invalid");
  if (typeof raw.expiresAt !== "string" || !Number.isFinite(Date.parse(raw.expiresAt))) {
    fail("authorization-expiry-invalid");
  }
  if (!safeId(raw.runner)) fail("authorization-scope-invalid");
  for (const field of ["arms", "tasks", "models"]) {
    const value = raw[field];
    if (
      !Array.isArray(value) ||
      value.length === 0 ||
      !value.every((entry) => safeString(entry, 120)) ||
      new Set(value).size !== value.length
    ) {
      fail("authorization-scope-invalid");
    }
  }
  if (!Number.isInteger(raw.maxCells) || raw.maxCells <= 0) fail("authorization-scope-invalid");
  if (!isPlainObject(raw.budget) || raw.budget.unit !== "tokens") fail("authorization-budget-invalid");
  const { softTargetTokens, perCellReservationTokens } = raw.budget;
  if (
    typeof softTargetTokens !== "number" ||
    !Number.isFinite(softTargetTokens) ||
    softTargetTokens <= 0 ||
    typeof perCellReservationTokens !== "number" ||
    !Number.isFinite(perCellReservationTokens) ||
    perCellReservationTokens <= 0
  ) {
    fail("authorization-budget-invalid");
  }
  const grant = {
    id,
    authorizationId,
    status: raw.status,
    expiresAt: raw.expiresAt,
    runner: raw.runner,
    arms: [...raw.arms],
    tasks: [...raw.tasks],
    models: [...raw.models],
    maxCells: raw.maxCells,
    budget: { unit: "tokens", softTargetTokens, perCellReservationTokens },
  };
  if (grant.runner !== route.runner) fail("authorization-scope-mismatch");
  if (!arms.every((arm) => grant.arms.includes(arm))) fail("authorization-scope-mismatch");
  if (!tasks.every((task) => grant.tasks.includes(task.id))) fail("authorization-scope-mismatch");
  if (!grant.models.includes(route.model)) fail("authorization-scope-mismatch");
  return grant;
}

function validatePlanSpec(raw, { expectedPlanId } = {}) {
  if (!isPlainObject(raw)) fail("plan-invalid");
  if (raw.version !== 1) fail("plan-version-unsupported");
  if (raw.synthetic !== true) fail("plan-not-synthetic");
  if (!safeId(raw.planId)) fail("plan-id-invalid");
  if (expectedPlanId !== undefined && raw.planId !== expectedPlanId) fail("plan-id-mismatch");
  if (!isPlainObject(raw.route) || !safeId(raw.route.runner)) fail("route-invalid");
  const parsedModel = parseFullModelIdentity(raw.route.model);
  if (!parsedModel) fail("route-invalid");
  const route = { runner: raw.route.runner, model: parsedModel.identity };
  if (raw.runner !== undefined && raw.runner !== route.runner) fail("route-invalid");
  if (!Array.isArray(raw.arms) || raw.arms.length === 0 || !raw.arms.every(safeId) || new Set(raw.arms).size !== raw.arms.length) {
    fail("plan-invalid");
  }
  const arms = [...raw.arms];
  if (!Array.isArray(raw.tasks) || raw.tasks.length === 0) fail("plan-invalid");
  const tasks = raw.tasks.map((entry) => {
    if (typeof entry === "string") {
      if (!safeId(entry)) fail("plan-invalid");
      return { id: entry, arms: [...arms] };
    }
    if (!isPlainObject(entry) || !safeId(entry.id)) fail("plan-invalid");
    const taskArms = entry.arms === undefined ? [...arms] : entry.arms;
    if (
      !Array.isArray(taskArms) ||
      taskArms.length === 0 ||
      !taskArms.every((arm) => safeId(arm) && arms.includes(arm)) ||
      new Set(taskArms).size !== taskArms.length
    ) {
      fail("plan-invalid");
    }
    return { id: entry.id, arms: [...taskArms] };
  });
  if (new Set(tasks.map((task) => task.id)).size !== tasks.length) fail("plan-invalid");
  const bindings = validateBindings(raw.bindings);
  const grant = validateGrant(raw.grant, { route, arms, tasks });

  const expected = [];
  for (const task of tasks) for (const arm of task.arms) expected.push({ task: task.id, arm });
  if (!Array.isArray(raw.cells) || raw.cells.length !== expected.length) fail("plan-cells-invalid");
  const cells = expected.map((slot, index) => {
    const rawCell = raw.cells[index];
    if (!isPlainObject(rawCell) || rawCell.task !== slot.task || rawCell.arm !== slot.arm) {
      fail("plan-cells-invalid");
    }
    const model = rawCell.model ?? route.model;
    if (model !== route.model) fail("route-drift");
    const rawStub = rawCell.stub ?? {};
    if (!isPlainObject(rawStub)) fail("plan-cells-invalid");
    const outcome = rawStub.outcome ?? "passed";
    if (!STUB_OUTCOMES.has(outcome)) fail("plan-cell-outcome-invalid");
    const tokens = rawStub.tokens ?? 0;
    if (!Number.isInteger(tokens) || tokens < 0) fail("plan-cell-usage-invalid");
    const delayMs = rawStub.delayMs ?? 0;
    if (!Number.isInteger(delayMs) || delayMs < 0 || delayMs > 60_000) fail("plan-cell-delay-invalid");
    const terminal = rawStub.terminal ?? null;
    if (terminal !== null && !STUB_TERMINALS.has(terminal)) fail("plan-cell-terminal-invalid");
    const cellKey = authorizationCellKey({ runner: route.runner, arm: slot.arm, model: route.model, task: slot.task });
    return {
      index,
      cellKey,
      task: slot.task,
      arm: slot.arm,
      model: route.model,
      runner: route.runner,
      stub: {
        outcome,
        tokens,
        delayMs,
        evidenceValid: rawStub.evidenceValid !== false,
        usageKnown: rawStub.usageKnown !== false,
        terminal,
        interruptAfterReserve: rawStub.interruptAfterReserve === true,
      },
    };
  });
  if (cells.length > grant.maxCells) fail("authorization-cell-limit-exceeded");
  const spec = {
    version: 1,
    synthetic: true,
    planId: raw.planId,
    runner: route.runner,
    route,
    arms,
    tasks,
    grant,
    bindings,
    cells,
  };
  const fingerprint = sha256(canonicalJson(spec));
  return { spec, cells, fingerprint };
}

function validateControlEnvelope(state) {
  if (!isPlainObject(state)) fail("control-state-invalid");
  const envelope = state.envelope;
  if (!isPlainObject(envelope)) fail("control-state-legacy-absent");
  if (envelope.version !== RUN_CONTROL_ENVELOPE_VERSION) fail("control-state-unsupported-version");
  if (envelope.protocol !== RUN_CONTROL_ENVELOPE_PROTOCOL) fail("control-state-unsupported-protocol");
  if (state.synthetic !== true || !safeId(state.planId)) fail("control-state-invalid");
  if (!isPlainObject(state.spec) || typeof state.planFingerprint !== "string") fail("control-state-invalid");
  if (sha256(canonicalJson(state.spec)) !== state.planFingerprint) fail("plan-fingerprint-mismatch");
  if (state.planId !== state.spec.planId) fail("control-state-invalid");
  if (!Array.isArray(state.cells) || state.cells.length !== state.spec.cells.length) fail("control-state-invalid");
  for (let index = 0; index < state.cells.length; index++) {
    const cell = state.cells[index];
    const specCell = state.spec.cells[index];
    if (!isPlainObject(cell) || cell.index !== index || cell.cellKey !== specCell.cellKey) {
      fail("control-state-invalid");
    }
  }
  return state;
}

function loadStateAndLedger(paths) {
  const state = validateControlEnvelope(readJsonStrict(paths.planPath, "control-state-invalid"));
  const read = readAuthorizationLedger(paths);
  if (read.error) fail(read.error);
  if (!read.exists) fail("authorization-ledger-missing");
  const ledger = read.ledger;
  if (
    ledger.authorizationId !== state.spec.grant.authorizationId ||
    ledger.recordHash !== state.planFingerprint
  ) {
    fail("authorization-record-changed");
  }
  return { state, ledger };
}

function reconcileStateLedger(state, ledger) {
  if (!isPlainObject(ledger) || !Array.isArray(ledger.committed) || !Array.isArray(ledger.usedCells)) {
    fail("authorization-ledger-invalid");
  }
  if (ledger.pending !== null && ledger.pending !== undefined) {
    if (!isPlainObject(ledger.pending) || typeof ledger.pending.cellKey !== "string") {
      fail("authorization-ledger-invalid");
    }
  }
  const cellByKey = new Map(state.cells.map((cell) => [cell.cellKey, cell]));
  const seen = new Set();
  for (const entry of ledger.committed) {
    if (!isPlainObject(entry) || typeof entry.cellKey !== "string" || !cellByKey.has(entry.cellKey)) {
      fail("authorization-ledger-invalid");
    }
    if (seen.has(entry.cellKey)) fail("authorization-ledger-invalid");
    if (!isPlainObject(entry.usage)) fail("authorization-ledger-invalid");
    seen.add(entry.cellKey);
  }
  const usedSeen = new Set();
  for (const key of ledger.usedCells) {
    if (typeof key !== "string" || !seen.has(key) || usedSeen.has(key)) fail("authorization-ledger-invalid");
    usedSeen.add(key);
  }
  if (usedSeen.size !== seen.size) fail("authorization-ledger-invalid");
  const committedState = state.cells.filter((cell) => cell.status === "committed").map((cell) => cell.cellKey);
  const committedLedger = ledger.committed.map((entry) => entry.cellKey);
  if (
    committedState.length !== committedLedger.length ||
    committedState.some((key, index) => key !== committedLedger[index])
  ) {
    fail("control-state-inconsistent");
  }
  if (
    !Array.isArray(state.completedPrefix) ||
    state.completedPrefix.length !== committedLedger.length ||
    state.completedPrefix.some((key, index) => key !== committedLedger[index])
  ) {
    fail("control-state-inconsistent");
  }
  const remaining = state.cells.filter((cell) => cell.status !== "committed").map((cell) => cell.cellKey);
  if (
    !Array.isArray(state.remainingCells) ||
    state.remainingCells.length !== remaining.length ||
    state.remainingCells.some((key, index) => key !== remaining[index]) ||
    state.nextCell !== (remaining[0] ?? null)
  ) {
    fail("control-state-inconsistent");
  }
}

function applyDerivedState(state, ledger) {
  const committedKeys = state.cells.filter((cell) => cell.status === "committed").map((cell) => cell.cellKey);
  const remainingCells = state.cells.filter((cell) => cell.status !== "committed").map((cell) => cell.cellKey);
  let passed = 0;
  let failed = 0;
  let knownTokens = 0;
  let unknownUsage = 0;
  for (const entry of ledger.committed) {
    if (entry.outcome === "passed") passed += 1;
    else if (entry.outcome === "failed") failed += 1;
    if (entry.usage?.known === true && typeof entry.usage.totalTokens === "number" && Number.isFinite(entry.usage.totalTokens) && entry.usage.totalTokens >= 0) {
      knownTokens += entry.usage.totalTokens;
    } else {
      unknownUsage += 1;
    }
  }
  const counts = {
    planned: state.cells.length,
    attempted: ledger.committed.length,
    passed,
    failed,
    unrun: remainingCells.length,
    knownTokens,
    unknownUsage,
  };
  state.completedPrefix = committedKeys;
  state.remainingCells = remainingCells;
  state.nextCell = remainingCells[0] ?? null;
  state.attempts = ledger.committed.length;
  state.counts = counts;
  return { completedPrefix: committedKeys, remainingCells, nextCell: remainingCells[0] ?? null, attempts: ledger.committed.length, counts };
}

function taskComplete(state, taskId) {
  const taskCells = state.cells.filter((cell) => cell.task === taskId);
  return taskCells.length > 0 && taskCells.every((cell) => cell.status === "committed");
}

function summaryFromState(state, extra = {}) {
  return {
    ok: state.status !== "stopped",
    planId: state.planId,
    status: state.status,
    attempts: state.attempts,
    planned: state.cells.length,
    passed: state.counts?.passed ?? 0,
    failed: state.counts?.failed ?? 0,
    unrun: state.remainingCells.length,
    nextCell: state.nextCell,
    remainingCells: [...state.remainingCells],
    completedPrefix: [...state.completedPrefix],
    reason:
      state.status === "paused"
        ? state.pause?.reason ?? null
        : state.terminalStop?.reason ?? state.lastStop?.reason ?? null,
    ...extra,
  };
}

function evaluateGrant(state, ledger, now = Date.now()) {
  const grant = state.spec.grant;
  if (grant.status !== "active") return { ok: false, reason: "authorization-not-active" };
  const expiresAtMs = Date.parse(grant.expiresAt);
  if (!Number.isFinite(expiresAtMs) || expiresAtMs <= now) return { ok: false, reason: "authorization-expired" };
  let knownTokens = 0;
  let unknown = false;
  for (const entry of ledger.committed) {
    if (entry.usage?.known === true && typeof entry.usage.totalTokens === "number" && Number.isFinite(entry.usage.totalTokens) && entry.usage.totalTokens >= 0) {
      knownTokens += entry.usage.totalTokens;
    } else {
      unknown = true;
    }
  }
  if (unknown) return { ok: false, reason: "usage-unknown" };
  const softTargetTokens = grant.budget.softTargetTokens;
  const reservationTokens = grant.budget.perCellReservationTokens;
  if (ledger.usedCells.length >= grant.maxCells) return { ok: false, reason: "authorization-cell-limit-exceeded" };
  if (knownTokens >= softTargetTokens) {
    return { ok: false, reason: "budget-exhausted", details: { knownTokens, softTargetTokens } };
  }
  if (knownTokens + reservationTokens > softTargetTokens) {
    return {
      ok: false,
      reason: "reservation-exceeds-soft-target",
      details: { knownTokens, reservationTokens, softTargetTokens, remainingTokens: softTargetTokens - knownTokens },
    };
  }
  return { ok: true, knownTokens, reservationTokens };
}

function buildSyntheticEvidence(state, cell, stub) {
  const spec = state.spec;
  const identity = {
    authorizationId: spec.grant.authorizationId,
    planFingerprint: state.planFingerprint,
    cellKey: cell.cellKey,
    fixtureTree: spec.bindings.fixtureTree,
    harnessRevision: spec.bindings.harnessRevision,
    promptSha256: spec.bindings.promptSha256,
    instructionSha256: spec.bindings.instructionSha256,
    graderSha256: spec.bindings.graderSha256,
    testManifestSha256: spec.bindings.testManifestSha256,
    modelRoute: {
      model: cell.model,
      arm: cell.arm,
      runner: cell.runner,
      guidance: cell.arm === "candidate" ? "adaptive" : "none",
      candidate: cell.arm === "candidate",
    },
    toolPermissions: spec.bindings.toolPermissions,
    timeoutPolicy: spec.bindings.timeoutPolicy,
  };
  const accountingKnown = stub.usageKnown !== false;
  const passed = stub.outcome === "passed" && stub.evidenceValid !== false;
  const record = {
    cell: { task: cell.task, model: cell.model },
    runner: cell.runner,
    arm: cell.arm,
    protocol: {
      model: cell.model,
      arm: cell.arm,
      runner: cell.runner,
      snapshot: { treeHash: spec.bindings.fixtureTree.snapshotTreeHash },
      promptSha256: spec.bindings.promptSha256,
      checkSha256: spec.bindings.graderSha256,
      testManifest: { hash: spec.bindings.testManifestSha256 },
      permissions: spec.bindings.toolPermissions,
      timeoutPolicy: spec.bindings.timeoutPolicy,
    },
    budget: { authorizationId: spec.grant.authorizationId },
    status: passed ? "ok" : "failed",
    runnerStatus: "completed",
    exitCode: stub.outcome === "passed" ? 0 : 1,
    timedOut: false,
    accounting: {
      captureComplete: accountingKnown && stub.evidenceValid !== false,
      tokens: {
        known: accountingKnown,
        total: accountingKnown ? stub.tokens : null,
        unknownReasons: accountingKnown ? [] : ["usage-unknown"],
      },
    },
    check: {
      status: passed ? "passed" : "failed",
      passed,
      assessed: true,
      exitCode: stub.outcome === "passed" ? 0 : 1,
      timedOut: false,
    },
  };
  return attachEvidenceEnvelope(record, {
    identity,
    caseResults: unavailableCaseResults(),
    sections: { control: { version: 1, synthetic: true } },
    requireCapture: false,
  }).evidence;
}

function stopRecord(state, ledger, { kind, reason, details = {}, cell = null }) {
  const derived = applyDerivedState(state, ledger);
  const unrunCells = derived.remainingCells.map((key) => {
    const entry = state.cells.find((cellEntry) => cellEntry.cellKey === key);
    return { cellKey: key, task: entry.task, arm: entry.arm, model: entry.model };
  });
  return {
    schemaVersion: 1,
    envelope: { version: RUN_CONTROL_ENVELOPE_VERSION, protocol: RUN_CONTROL_ENVELOPE_PROTOCOL },
    kind,
    authorizationId: state.spec.grant.authorizationId,
    planId: state.planId,
    at: new Date().toISOString(),
    reason,
    details,
    cell: cell ? { cellKey: cell.cellKey, task: cell.task, arm: cell.arm, model: cell.model } : null,
    unrunCells,
  };
}

function acknowledgePause(state, ledger) {
  const derived = applyDerivedState(state, ledger);
  const request = state.pauseRequest;
  const pause = {
    schemaVersion: 1,
    envelope: { version: RUN_CONTROL_ENVELOPE_VERSION, protocol: RUN_CONTROL_ENVELOPE_PROTOCOL },
    request: { ...request },
    acknowledged: true,
    boundary: request.targetTaskId,
    reason: "pause-after-task",
    acknowledgedAt: new Date().toISOString(),
    completedPrefix: [...derived.completedPrefix],
    nextCell: derived.nextCell,
    remainingCells: [...derived.remainingCells],
    counts: { ...derived.counts },
  };
  state.pause = pause;
  state.pauseRequest = null;
  state.status = derived.remainingCells.length === 0 ? "completed" : "paused";
  state.activeRunner = null;
  return pause;
}

async function transitionPrepare({ paths, mode, resumeId }) {
  const { state, ledger } = loadStateAndLedger(paths);
  reconcileStateLedger(state, ledger);
  applyDerivedState(state, ledger);

  if (state.status === "stopped") {
    return { kind: "stop", reason: state.terminalStop?.reason ?? state.lastStop?.reason ?? "terminal-stop", summary: summaryFromState(state) };
  }
  if (state.status === "paused") {
    return { kind: "pause", summary: summaryFromState(state) };
  }
  const existingStop = state.terminalStop ?? state.lastStop ?? ledger.terminalStop ?? ledger.lastStop ?? null;
  if (existingStop) {
    state.status = "stopped";
    state.lastStop = existingStop;
    if (ledger.terminalStop && !state.terminalStop) state.terminalStop = ledger.terminalStop;
    state.activeRunner = null;
    applyDerivedState(state, ledger);
    writePlanStateAtomic(paths, state);
    return { kind: "stop", reason: existingStop.reason ?? "terminal-stop", summary: summaryFromState(state) };
  }

  const nextCell = state.cells.find((cell) => cell.status !== "committed") ?? null;
  if (!nextCell) {
    state.status = "completed";
    state.activeRunner = null;
    applyDerivedState(state, ledger);
    writePlanStateAtomic(paths, state);
    return { kind: "complete", summary: summaryFromState(state) };
  }

  const grantCheck = evaluateGrant(state, ledger);
  if (!grantCheck.ok) {
    const kind =
      grantCheck.reason.startsWith("budget") || grantCheck.reason.includes("reservation")
        ? "budget-stop"
        : grantCheck.reason.startsWith("authorization")
          ? "authorization-stop"
          : "integrity-stop";
    const stop = stopRecord(state, ledger, {
      kind,
      reason: grantCheck.reason,
      details: grantCheck.details ?? {},
      cell: nextCell,
    });
    ledger.lastStop = stop;
    if (kind !== "budget-stop") ledger.terminalStop = stop;
    state.lastStop = stop;
    if (kind !== "budget-stop") state.terminalStop = stop;
    state.status = "stopped";
    state.activeRunner = null;
    applyDerivedState(state, ledger);
    writeSyntheticLedger(paths, ledger);
    writePlanStateAtomic(paths, state);
    return { kind: "stop", reason: stop.reason, summary: summaryFromState(state) };
  }

  if (state.pauseRequest && taskComplete(state, state.pauseRequest.targetTaskId)) {
    const pause = acknowledgePause(state, ledger);
    writePlanStateAtomic(paths, state);
    return { kind: "pause", reason: pause.reason, summary: summaryFromState(state) };
  }

  if (nextCell.status !== "pending") fail("control-state-inconsistent");
  if (ledger.usedCells.includes(nextCell.cellKey)) fail("authorization-replay-not-authorized");
  const nowIso = new Date().toISOString();
  ledger.pending = {
    cellKey: nextCell.cellKey,
    task: nextCell.task,
    arm: nextCell.arm,
    model: nextCell.model,
    runner: nextCell.runner,
    reservationTokens: grantCheck.reservationTokens,
    startedAt: nowIso,
    pid: process.pid,
    mode,
  };
  nextCell.status = "running";
  nextCell.startedAt = nowIso;
  state.status = "running";
  state.activeRunner = {
    pid: process.pid,
    mode,
    resumeId: resumeId ?? state.activeRunner?.resumeId ?? null,
    startedAt: nowIso,
  };
  applyDerivedState(state, ledger);
  writeSyntheticLedger(paths, ledger);
  writePlanStateAtomic(paths, state);
  const specCell = state.spec.cells[nextCell.index];
  return {
    kind: "cell",
    cell: {
      index: nextCell.index,
      cellKey: nextCell.cellKey,
      task: nextCell.task,
      arm: nextCell.arm,
      model: nextCell.model,
      runner: nextCell.runner,
      stub: { ...specCell.stub },
    },
  };
}

async function transitionComplete({ paths, cellKey }) {
  const { state, ledger } = loadStateAndLedger(paths);
  reconcileStateLedger(state, ledger);
  applyDerivedState(state, ledger);
  if (!isPlainObject(ledger.pending) || ledger.pending.cellKey !== cellKey) {
    fail("pending-reservation-mismatch");
  }
  const cell = state.cells.find((entry) => entry.cellKey === cellKey);
  if (!cell || cell.status !== "running") fail("control-state-inconsistent");
  const stub = state.spec.cells[cell.index].stub;
  const nowIso = new Date().toISOString();
  const usageKnown = stub.usageKnown !== false;
  const usage = usageKnown
    ? { known: true, totalTokens: stub.tokens, unknownReasons: [] }
    : { known: false, totalTokens: null, observedTokens: stub.tokens, unknownReasons: ["usage-unknown"] };
  const evidence = buildSyntheticEvidence(state, cell, stub);
  const opaqueRef = `stub-cell:${sha256(`${state.planFingerprint}|${cellKey}`).slice(0, 24)}`;
  const reservationTokens = ledger.pending.reservationTokens;
  ledger.pending = null;
  ledger.committed.push({
    cellKey,
    task: cell.task,
    arm: cell.arm,
    model: cell.model,
    runner: cell.runner,
    state: "stub",
    outcome: stub.outcome,
    usage,
    reservationTokens,
    opaqueRef,
    startedAt: cell.startedAt,
    completedAt: nowIso,
  });
  if (!ledger.usedCells.includes(cellKey)) ledger.usedCells.push(cellKey);
  cell.status = "committed";
  cell.outcome = stub.outcome;
  cell.completedAt = nowIso;
  cell.usage = { known: usage.known, totalTokens: usage.totalTokens };
  cell.evidence = evidence;
  const derived = applyDerivedState(state, ledger);

  let terminalReason = null;
  if (!usageKnown) terminalReason = "usage-unknown";
  else if (stub.evidenceValid === false || stub.terminal === "evidence-integrity") terminalReason = "evidence-integrity";
  else if (stub.terminal === "authorization") terminalReason = "authorization-stopped";
  else if (stub.terminal === "budget") terminalReason = "budget-stop";

  if (terminalReason) {
    const kind =
      terminalReason === "budget-stop"
        ? "budget-stop"
        : terminalReason === "authorization-stopped"
          ? "authorization-stop"
          : "terminal-stop";
    const stop = stopRecord(state, ledger, {
      kind,
      reason: terminalReason,
      details: usageKnown ? {} : { observedTokens: stub.tokens, unknownReasons: ["usage-unknown"] },
      cell,
    });
    ledger.lastStop = stop;
    ledger.terminalStop = stop;
    state.lastStop = stop;
    state.terminalStop = stop;
    state.status = "stopped";
    state.activeRunner = null;
    applyDerivedState(state, ledger);
    writeSyntheticLedger(paths, ledger);
    writePlanStateAtomic(paths, state);
    return { kind: "stop", reason: terminalReason, summary: summaryFromState(state), outcome: stub.outcome };
  }

  if (state.pauseRequest && taskComplete(state, state.pauseRequest.targetTaskId) && derived.remainingCells.length > 0) {
    const pause = acknowledgePause(state, ledger);
    writeSyntheticLedger(paths, ledger);
    writePlanStateAtomic(paths, state);
    return { kind: "pause", reason: pause.reason, summary: summaryFromState(state), outcome: stub.outcome };
  }
  if (derived.remainingCells.length === 0) {
    state.status = "completed";
    state.activeRunner = null;
    applyDerivedState(state, ledger);
    writeSyntheticLedger(paths, ledger);
    writePlanStateAtomic(paths, state);
    return { kind: "complete", summary: summaryFromState(state), outcome: stub.outcome };
  }
  state.status = "running";
  applyDerivedState(state, ledger);
  writeSyntheticLedger(paths, ledger);
  writePlanStateAtomic(paths, state);
  return { kind: "continue", summary: summaryFromState(state), outcome: stub.outcome };
}

async function runPlanLoop({ stateDir, planId, mode, resumeId = null, onEvent = null }) {
  const paths = resolveControlPaths(stateDir, planId, { create: false });
  while (true) {
    const prepared = await withControlLock(
      paths,
      () => transitionPrepare({ paths, mode, resumeId }),
      { retry: mode === "resume" },
    );
    if (prepared.kind === "pause") return { ...prepared.summary, exitCode: 0 };
    if (prepared.kind === "stop") return { ...prepared.summary, exitCode: 1 };
    if (prepared.kind === "complete") return { ...prepared.summary, exitCode: 0 };
    const cell = prepared.cell;
    onEvent?.({ type: "start", cellKey: cell.cellKey, task: cell.task, arm: cell.arm });
    const profilePath = path.join(paths.profilesDir, `${encodeURIComponent(cell.cellKey)}.json`);
    const credentialPath = path.join(paths.credentialsDir, `${encodeURIComponent(cell.cellKey)}.json`);
    fs.mkdirSync(paths.profilesDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(paths.credentialsDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      profilePath,
      `${JSON.stringify({
        synthetic: true,
        planId,
        cellKey: cell.cellKey,
        task: cell.task,
        arm: cell.arm,
        model: cell.model,
        reserved: true,
      }, null, 2)}\n`,
      { mode: 0o600 },
    );
    const credentialFd = fs.openSync(credentialPath, "wx", 0o600);
    try {
      fs.writeFileSync(
        credentialFd,
        `${JSON.stringify({ synthetic: true, planId, cellKey: cell.cellKey, pid: process.pid })}\n`,
      );
      if (cell.stub.interruptAfterReserve) fail("simulated-interruption");
      if (cell.stub.delayMs > 0) await sleep(cell.stub.delayMs);
    } finally {
      try { fs.closeSync(credentialFd); } catch { /* best effort */ }
      try { fs.rmSync(credentialPath, { force: true }); } catch { /* best effort */ }
    }
    const completed = await withControlLock(paths, () => transitionComplete({ paths, cellKey: cell.cellKey }));
    onEvent?.({ type: "result", cellKey: cell.cellKey, outcome: completed.outcome });
    if (completed.kind === "pause") return { ...completed.summary, exitCode: 0 };
    if (completed.kind === "stop") return { ...completed.summary, exitCode: 1 };
    if (completed.kind === "complete") return { ...completed.summary, exitCode: 0 };
  }
}

export async function startStubPlan({ planFile, stateDir, planId: expectedPlanId, pauseAfterTask, onEvent } = {}) {
  if (typeof planFile !== "string" || !planFile.trim()) fail("stub-plan-required");
  const rawPlan = readJsonStrict(path.resolve(planFile), "plan-invalid");
  const { spec, cells, fingerprint } = validatePlanSpec(rawPlan, { expectedPlanId });
  if (pauseAfterTask !== undefined) {
    if (!safeId(pauseAfterTask) || !spec.tasks.some((task) => task.id === pauseAfterTask)) {
      fail("pause-target-unknown");
    }
  }
  const grant = spec.grant;
  if (grant.status !== "active") fail("authorization-not-active");
  if (Date.parse(grant.expiresAt) <= Date.now()) fail("authorization-expired");
  if (grant.budget.perCellReservationTokens > grant.budget.softTargetTokens) {
    fail("reservation-exceeds-soft-target");
  }
  const paths = resolveControlPaths(stateDir, spec.planId, { create: true });
  await withControlLock(paths, () => {
    if (fs.existsSync(paths.planPath)) fail("plan-already-exists");
    if (fs.existsSync(paths.ledgerPath)) fail("synthetic-ledger-already-exists");
    const state = {
      envelope: { version: RUN_CONTROL_ENVELOPE_VERSION, protocol: RUN_CONTROL_ENVELOPE_PROTOCOL },
      synthetic: true,
      planId: spec.planId,
      planProtocol: STUB_PLAN_PROTOCOL,
      planFingerprint: fingerprint,
      spec,
      cells: cells.map((cell) => ({
        index: cell.index,
        cellKey: cell.cellKey,
        task: cell.task,
        arm: cell.arm,
        model: cell.model,
        runner: cell.runner,
        status: "pending",
      })),
      status: "ready",
      pauseRequest: pauseAfterTask
        ? { targetTaskId: pauseAfterTask, source: "flag", requestedAt: new Date().toISOString() }
        : null,
      pause: null,
      completedPrefix: [],
      nextCell: cells[0]?.cellKey ?? null,
      remainingCells: cells.map((cell) => cell.cellKey),
      attempts: 0,
      counts: { planned: cells.length, attempted: 0, passed: 0, failed: 0, unrun: cells.length, knownTokens: 0, unknownUsage: 0 },
      activeRunner: null,
      lastStop: null,
      terminalStop: null,
      continuation: null,
    };
    const ledger = {
      version: 1,
      authorizationId: grant.authorizationId,
      recordHash: fingerprint,
      pending: null,
      committed: [],
      usedCells: [],
      lastStop: null,
      terminalStop: null,
    };
    writeSyntheticLedger(paths, ledger);
    writePlanStateAtomic(paths, state);
  });
  return runPlanLoop({ stateDir, planId: spec.planId, mode: "run", onEvent });
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err && err.code === "EPERM";
  }
}

function validateContinuationScope(rawScope, state, ledger) {
  if (!isPlainObject(rawScope)) fail("continuation-scope-invalid");
  const allowed = new Set(["version", "kind", "planId", "planFingerprint", "authorizationId", "route", "cells"]);
  if (Object.keys(rawScope).some((key) => !allowed.has(key))) fail("continuation-scope-invalid");
  if (rawScope.version !== 1 || rawScope.kind !== CONTINUATION_SCOPE_PROTOCOL) fail("continuation-scope-invalid");
  if (typeof rawScope.planId !== "string" || !safeId(rawScope.planId)) fail("continuation-scope-invalid");
  if (rawScope.planId !== state.planId) fail("scope-plan-mismatch");
  if (typeof rawScope.planFingerprint !== "string" || !SHA256_RE.test(rawScope.planFingerprint)) {
    fail("continuation-scope-invalid");
  }
  if (rawScope.planFingerprint !== state.planFingerprint) fail("plan-fingerprint-mismatch");
  if (typeof rawScope.authorizationId !== "string" || !safeId(rawScope.authorizationId)) {
    fail("continuation-scope-invalid");
  }
  if (rawScope.authorizationId !== state.spec.grant.authorizationId) fail("scope-authorization-mismatch");
  if (
    !isPlainObject(rawScope.route) ||
    rawScope.route.runner !== state.spec.route.runner ||
    rawScope.route.model !== state.spec.route.model
  ) {
    fail("route-drift");
  }
  if (!Array.isArray(rawScope.cells) || rawScope.cells.length === 0) fail("continuation-scope-invalid");
  if (
    !rawScope.cells.every((key) => typeof key === "string" && key.length > 0 && key.length <= 512) ||
    new Set(rawScope.cells).size !== rawScope.cells.length
  ) {
    fail("continuation-scope-invalid");
  }
  const attempted = new Set([...state.completedPrefix, ...ledger.usedCells, ...ledger.committed.map((entry) => entry.cellKey)]);
  if (rawScope.cells.some((key) => attempted.has(key))) fail("scope-covers-attempted-cell");
  const remaining = state.remainingCells;
  if (
    rawScope.cells.length !== remaining.length ||
    rawScope.cells.some((key, index) => key !== remaining[index])
  ) {
    fail("scope-cells-invalid");
  }
  return rawScope;
}

export async function resumeStubPlan({ planId, stateDir, scopeFile, planFile, onEvent } = {}) {
  if (!safeId(planId)) fail("plan-id-invalid");
  const paths = resolveControlPaths(stateDir, planId, { create: false });
  const outcome = await withControlLock(paths, async () => {
    const { state, ledger } = loadStateAndLedger(paths);
    reconcileStateLedger(state, ledger);
    applyDerivedState(state, ledger);
    if (typeof scopeFile !== "string" || !scopeFile.trim()) fail("continuation-scope-required");
    const rawScope = readJsonStrict(path.resolve(scopeFile), "continuation-scope-invalid");
    if (
      state.status === "running" &&
      isPlainObject(state.activeRunner) &&
      pidAlive(state.activeRunner.pid) &&
      state.activeRunner.pid !== process.pid
    ) {
      return { harmless: true, result: { ...summaryFromState(state, { status: "already-active", repeated: true }), exitCode: 0 } };
    }
    if (state.status === "completed") {
      return { harmless: true, result: { ...summaryFromState(state, { status: "completed", repeated: true }), exitCode: 0 } };
    }
    if (state.status === "stopped" || state.terminalStop || state.lastStop || ledger.terminalStop || ledger.lastStop) {
      fail("terminal-stop-precedence");
    }
    if (ledger.pending !== null && ledger.pending !== undefined) fail("pending-reservation-unresolved");
    if (state.status !== "paused") fail("plan-not-paused");
    validateContinuationScope(rawScope, state, ledger);
    if (planFile !== undefined) {
      const rawPlan = readJsonStrict(path.resolve(planFile), "plan-invalid");
      const validated = validatePlanSpec(rawPlan, { expectedPlanId: planId });
      if (validated.fingerprint !== state.planFingerprint) fail("plan-fingerprint-mismatch");
    }
    const grantCheck = evaluateGrant(state, ledger);
    if (!grantCheck.ok) fail(grantCheck.reason);
    const scopeDigest = sha256(canonicalJson(rawScope));
    const nowIso = new Date().toISOString();
    const resumeId = `resume-${sha256(`${state.planFingerprint}|${scopeDigest}|${nowIso}|${process.pid}`).slice(0, 16)}`;
    state.continuation = {
      scopeDigest,
      authorizationId: state.spec.grant.authorizationId,
      resumeId,
      resumedAt: nowIso,
      priorSpend: {
        attempts: ledger.committed.length,
        knownTokens: state.counts?.knownTokens ?? 0,
      },
      remainingAtResume: [...state.remainingCells],
    };
    state.status = "running";
    state.activeRunner = { pid: process.pid, mode: "resume", resumeId, startedAt: nowIso };
    applyDerivedState(state, ledger);
    writePlanStateAtomic(paths, state);
    return { harmless: false, resumeId };
  }, { retry: true });
  if (outcome.harmless) return outcome.result;
  return runPlanLoop({ stateDir, planId, mode: "resume", resumeId: outcome.resumeId, onEvent });
}

export async function pauseStubPlan({ planId, stateDir, targetTaskId, onEvent } = {}) {
  if (!safeId(planId)) fail("plan-id-invalid");
  const paths = resolveControlPaths(stateDir, planId, { create: false });
  return withControlLock(paths, async () => {
    const { state, ledger } = loadStateAndLedger(paths);
    reconcileStateLedger(state, ledger);
    applyDerivedState(state, ledger);
    const target = targetTaskId ?? state.pauseRequest?.targetTaskId ?? state.cells.find((cell) => cell.status !== "committed")?.task ?? null;
    if (!safeId(target) || !state.spec.tasks.some((task) => task.id === target)) {
      fail("pause-target-unknown");
    }
    if (state.status === "stopped" || state.terminalStop || ledger.terminalStop || ledger.lastStop) {
      fail("terminal-stop-precedence");
    }
    if (state.status === "completed") fail("pause-target-already-passed");
    if (state.status === "paused") {
      if (state.pause?.boundary === target) {
        return { ...summaryFromState(state, { repeated: true, targetTaskId: target }), exitCode: 0 };
      }
      fail("plan-already-paused");
    }
    if (taskComplete(state, target)) fail("pause-target-already-passed");
    if (state.pauseRequest && state.pauseRequest.targetTaskId === target) {
      return { ...summaryFromState(state, { repeated: true, targetTaskId: target }), exitCode: 0 };
    }
    state.pauseRequest = { targetTaskId: target, source: "pause", requestedAt: new Date().toISOString() };
    writePlanStateAtomic(paths, state);
    onEvent?.({ type: "pause-request", targetTaskId: target });
    return { ...summaryFromState(state, { status: "pause-requested", targetTaskId: target, repeated: false }), exitCode: 0 };
  });
}

export function readStubPlanState(stateDir, planId) {
  if (typeof stateDir !== "string" || !stateDir.trim() || !safeId(planId)) {
    return { present: false, supported: false, legacy: false, status: "absent", state: null, reasons: ["control-state-invalid"] };
  }
  const abs = path.resolve(stateDir);
  const planPath = path.join(abs, "plans", `${planId}.json`);
  if (!fs.existsSync(planPath)) {
    return { present: false, supported: false, legacy: false, status: "absent", state: null, reasons: [] };
  }
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(planPath, "utf8"));
  } catch {
    return { present: true, supported: false, legacy: false, status: "invalid", state: null, reasons: ["control-state-invalid"] };
  }
  if (!isPlainObject(parsed)) {
    return { present: true, supported: false, legacy: false, status: "invalid", state: null, reasons: ["control-state-invalid"] };
  }
  const envelope = parsed.envelope;
  if (!isPlainObject(envelope)) {
    return { present: true, supported: false, legacy: true, status: "legacy-absent", state: parsed, reasons: ["legacy-control-envelope-absent"] };
  }
  if (envelope.version !== RUN_CONTROL_ENVELOPE_VERSION) {
    return { present: true, supported: false, legacy: false, status: "unsupported-version", state: parsed, reasons: ["control-state-unsupported-version"] };
  }
  if (envelope.protocol !== RUN_CONTROL_ENVELOPE_PROTOCOL) {
    return { present: true, supported: false, legacy: false, status: "unsupported-protocol", state: parsed, reasons: ["control-state-unsupported-protocol"] };
  }
  if (parsed.synthetic !== true || !isPlainObject(parsed.spec) || sha256(canonicalJson(parsed.spec)) !== parsed.planFingerprint) {
    return { present: true, supported: false, legacy: false, status: "invalid", state: parsed, reasons: ["control-state-invalid"] };
  }
  return { present: true, supported: true, legacy: false, status: "ok", state: parsed, reasons: [] };
}
