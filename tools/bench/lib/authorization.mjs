// Recorded live-spend authorization preflight and cumulative budget ledger.
//
// The single authorization source is the existing wave1-09 ticket Evidence.
// Prose is never interpreted as approval: the ticket must contain exactly one
// explicitly marked ```json bench-authorization``` block with every required
// field and condition. Missing/malformed/multiple blocks fail closed. The
// ledger records reservations and committed usage independently of --out,
// --state, and --force so those flags cannot reset the authorized budget.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

export const WAVE1_09_RELATIVE_PATH =
  "docs/specs/tickets/2026-12-28-wave-1-foundations-09-record-authorized-vanilla-bench.md";
export const AUTHORIZATION_BLOCK_TAG = "bench-authorization";
export const AUTHORIZATION_RECORD_VERSION = 1;

export const REQUIRED_AUTHORIZATION_CONDITIONS = Object.freeze({
  acceptanceFirst: true,
  allArmsPerTaskBeforeNext: true,
  noDefaultPromotion: true,
  noRetries: true,
  noSubstitutions: true,
  oneRunPerCell: true,
  stopOnUnknownUsage: true,
  stopOnWrongModel: true,
});

const REQUIRED_CONDITION_KEYS = Object.keys(REQUIRED_AUTHORIZATION_CONDITIONS).sort();
const TOP_LEVEL_KEYS = new Set([
  "version",
  "id",
  "status",
  "scope",
  "recordedAt",
  "expiresAt",
  "arms",
  "models",
  "tasks",
  "maxCells",
  "conditions",
  "budget",
]);
const SCOPE_KEYS = new Set(["runner", "tasksDir", "resultsRoot"]);
const BUDGET_KEYS = new Set(["unit", "softTargetTokens", "perCellReservationTokens"]);
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function sha256(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function fail(reason, details = {}) {
  return { ok: false, reason, errors: [reason], details };
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isNonEmptyString(value) {
  return typeof value === "string" && value.length > 0 && value.trim() === value;
}

function isPositiveFinite(value) {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function hasExactKeys(value, allowed, required = []) {
  const keys = Object.keys(value);
  const missing = required.filter((key) => !Object.hasOwn(value, key));
  const unknown = keys.filter((key) => !allowed.has(key));
  return { missing, unknown };
}

function extractAuthorizationBlocks(markdown) {
  if (typeof markdown !== "string" || markdown.length === 0) return [];
  const blocks = [];
  const fenceRe = /^(`{3,}|~{3,})[ \t]*([^\r\n]*)\r?\n([\s\S]*?)^\1[ \t]*\r?$/gm;
  for (const match of markdown.matchAll(fenceRe)) {
    const info = String(match[2] ?? "").trim();
    const tokens = info.split(/\s+/).filter(Boolean);
    if (!tokens.includes(AUTHORIZATION_BLOCK_TAG)) continue;
    blocks.push({
      info,
      raw: String(match[3] ?? ""),
      text: String(match[3] ?? "").trim(),
    });
  }
  return blocks;
}

/**
 * Parse the structured authorization block from wave1-09 markdown.
 * Fails closed on absent, ambiguous, malformed, incomplete, inactive, expired,
 * or condition-invalid records.
 */
export function parseAuthorizationRecord(markdown, { now = Date.now() } = {}) {
  const blocks = extractAuthorizationBlocks(markdown);
  if (blocks.length === 0) return fail("authorization-structured-evidence-missing");
  if (blocks.length > 1) return fail("authorization-structured-evidence-ambiguous", { blockCount: blocks.length });

  let parsed;
  try {
    parsed = JSON.parse(blocks[0].text);
  } catch (err) {
    return fail("authorization-structured-evidence-invalid", {
      error: err instanceof Error ? err.message : String(err),
    });
  }
  if (!isPlainObject(parsed)) return fail("authorization-structured-evidence-invalid");

  const requiredTop = [
    "version",
    "id",
    "status",
    "scope",
    "recordedAt",
    "expiresAt",
    "arms",
    "models",
    "tasks",
    "maxCells",
    "conditions",
    "budget",
  ];
  const topKeys = hasExactKeys(parsed, TOP_LEVEL_KEYS, requiredTop);
  if (topKeys.missing.length > 0 || topKeys.unknown.length > 0) {
    return fail("authorization-incomplete", { missing: topKeys.missing, unknown: topKeys.unknown });
  }
  if (parsed.version !== AUTHORIZATION_RECORD_VERSION) {
    return fail("authorization-version-unsupported", { version: parsed.version });
  }
  if (!isNonEmptyString(parsed.id) || !ID_RE.test(parsed.id)) {
    return fail("authorization-incomplete", { field: "id" });
  }
  if (parsed.status !== "active") {
    return fail("authorization-not-active", { status: parsed.status });
  }
  const recordedAtMs = Date.parse(parsed.recordedAt);
  const expiresAtMs = Date.parse(parsed.expiresAt);
  if (typeof parsed.recordedAt !== "string" || !Number.isFinite(recordedAtMs)) {
    return fail("authorization-incomplete", { field: "recordedAt" });
  }
  if (typeof parsed.expiresAt !== "string" || !Number.isFinite(expiresAtMs)) {
    return fail("authorization-expiry-invalid", { expiresAt: parsed.expiresAt });
  }
  if (expiresAtMs <= now) {
    return fail("authorization-expired", {
      expiresAt: parsed.expiresAt,
      now: new Date(now).toISOString(),
    });
  }

  if (!isPlainObject(parsed.scope)) return fail("authorization-incomplete", { field: "scope" });
  const scopeKeys = hasExactKeys(parsed.scope, SCOPE_KEYS, ["runner", "tasksDir", "resultsRoot"]);
  if (
    scopeKeys.missing.length > 0 ||
    scopeKeys.unknown.length > 0 ||
    !isNonEmptyString(parsed.scope.runner) ||
    !isNonEmptyString(parsed.scope.tasksDir) ||
    !isNonEmptyString(parsed.scope.resultsRoot)
  ) {
    return fail("authorization-scope-invalid", { missing: scopeKeys.missing, unknown: scopeKeys.unknown });
  }

  for (const field of ["arms", "models", "tasks"]) {
    const value = parsed[field];
    if (
      !Array.isArray(value) ||
      value.length === 0 ||
      !value.every(isNonEmptyString) ||
      new Set(value).size !== value.length
    ) {
      return fail("authorization-scope-invalid", { field });
    }
  }
  if (!Number.isInteger(parsed.maxCells) || parsed.maxCells <= 0) {
    return fail("authorization-scope-invalid", { field: "maxCells" });
  }

  if (!isPlainObject(parsed.conditions)) return fail("authorization-conditions-invalid");
  const conditionKeys = Object.keys(parsed.conditions).sort();
  if (
    conditionKeys.length !== REQUIRED_CONDITION_KEYS.length ||
    conditionKeys.some((key, index) => key !== REQUIRED_CONDITION_KEYS[index]) ||
    REQUIRED_CONDITION_KEYS.some((key) => parsed.conditions[key] !== true)
  ) {
    return fail("authorization-conditions-invalid", { required: REQUIRED_CONDITION_KEYS });
  }

  if (!isPlainObject(parsed.budget)) return fail("authorization-incomplete", { field: "budget" });
  const budgetKeys = hasExactKeys(parsed.budget, BUDGET_KEYS, [
    "unit",
    "softTargetTokens",
    "perCellReservationTokens",
  ]);
  if (
    budgetKeys.missing.length > 0 ||
    budgetKeys.unknown.length > 0 ||
    parsed.budget.unit !== "tokens" ||
    !isPositiveFinite(parsed.budget.softTargetTokens) ||
    !isPositiveFinite(parsed.budget.perCellReservationTokens)
  ) {
    return fail("authorization-budget-invalid", {
      missing: budgetKeys.missing,
      unknown: budgetKeys.unknown,
    });
  }

  return {
    ok: true,
    reason: "authorized",
    errors: [],
    details: {},
    recordHash: sha256(blocks[0].text),
    authorization: parsed,
  };
}

/** Resolve an existing path's real location without requiring the leaf to exist. */
export function canonicalPath(target) {
  const abs = path.resolve(target);
  try {
    return fs.realpathSync(abs);
  } catch {
    let current = abs;
    const tail = [];
    while (!fs.existsSync(current)) {
      const parent = path.dirname(current);
      if (parent === current) break;
      tail.unshift(path.basename(current));
      current = parent;
    }
    try {
      return path.join(fs.realpathSync(current), ...tail);
    } catch {
      return abs;
    }
  }
}

function resolveScopePath(repoRoot, value) {
  return path.isAbsolute(value) ? path.resolve(value) : path.resolve(repoRoot, value);
}

/** Validate the invocation plan against the parsed authorization record. */
export function validateAuthorizationPlan(authorization, plan, { now = Date.now() } = {}) {
  const expiresAtMs = Date.parse(authorization.expiresAt);
  if (!Number.isFinite(expiresAtMs) || expiresAtMs <= now) {
    return fail("authorization-expired", { expiresAt: authorization.expiresAt });
  }
  if (authorization.scope.runner !== plan.runner) {
    return fail("authorization-scope-mismatch", {
      field: "runner",
      authorized: authorization.scope.runner,
      requested: plan.runner,
    });
  }
  const authorizedTasksDir = canonicalPath(resolveScopePath(plan.repoRoot, authorization.scope.tasksDir));
  const requestedTasksDir = canonicalPath(plan.tasksDir);
  if (authorizedTasksDir !== requestedTasksDir) {
    return fail("authorization-scope-mismatch", {
      field: "tasksDir",
      authorized: authorizedTasksDir,
      requested: requestedTasksDir,
    });
  }
  const authorizedResultsRoot = canonicalPath(resolveScopePath(plan.repoRoot, authorization.scope.resultsRoot));
  const requestedResultsRoot = canonicalPath(plan.outRoot);
  if (authorizedResultsRoot !== requestedResultsRoot) {
    return fail("authorization-scope-mismatch", {
      field: "resultsRoot",
      authorized: authorizedResultsRoot,
      requested: requestedResultsRoot,
    });
  }
  if (!authorization.arms.includes(plan.arm)) {
    return fail("authorization-arm-not-authorized", { arm: plan.arm, authorized: authorization.arms });
  }
  const cells = Array.isArray(plan.cells) ? plan.cells : [];
  if (cells.length > authorization.maxCells) {
    return fail("authorization-cell-limit-exceeded", {
      requestedCells: cells.length,
      maxCells: authorization.maxCells,
    });
  }
  const seen = new Set();
  for (const cell of cells) {
    if (!authorization.models.includes(cell.model)) {
      return fail("authorization-model-not-authorized", { model: cell.model, authorized: authorization.models });
    }
    if (!authorization.tasks.includes(cell.task)) {
      return fail("authorization-task-not-authorized", { task: cell.task, authorized: authorization.tasks });
    }
    const key = authorizationCellKey({ runner: plan.runner, arm: plan.arm, model: cell.model, task: cell.task });
    if (seen.has(key)) {
      return fail("authorization-replay-not-authorized", { cellKey: key, duplicate: true });
    }
    seen.add(key);
  }
  return { ok: true, reason: "authorized", errors: [], details: {} };
}

export function authorizationCellKey({ runner, model, task, arm }) {
  return [runner, arm, model, task].map((part) => encodeURIComponent(String(part))).join("|");
}

function gitOutput(repoRoot, args) {
  const res = spawnSync("git", ["-C", repoRoot, ...args], { encoding: "utf8" });
  return res.status === 0 && typeof res.stdout === "string" ? res.stdout.trim() : null;
}

/**
 * Shared state/evidence anchor for every worktree of the same Git repository.
 * `git rev-parse --git-common-dir` points linked worktrees at the main repository;
 * the authorization record, ledger, lock, and historical results must resolve to
 * that common main root rather than whichever worktree is running the script.
 */
export function resolveAuthorizationSharedState(repoRoot) {
  const base = canonicalPath(repoRoot);
  const commonRaw =
    gitOutput(base, ["rev-parse", "--path-format=absolute", "--git-common-dir"]) ??
    gitOutput(base, ["rev-parse", "--git-common-dir"]);
  if (!commonRaw) return null;
  const gitCommonDir = canonicalPath(path.isAbsolute(commonRaw) ? commonRaw : path.resolve(base, commonRaw));
  if (!fs.existsSync(gitCommonDir)) return null;
  let mainRoot = null;
  const list = gitOutput(base, ["worktree", "list", "--porcelain"]);
  if (list) {
    const first = list.split(/\r?\n/).find((line) => line.startsWith("worktree "));
    if (first) mainRoot = canonicalPath(first.slice("worktree ".length).trim());
  }
  if (!mainRoot && path.basename(gitCommonDir) === ".git") mainRoot = path.dirname(gitCommonDir);
  if (!mainRoot) return null;
  return {
    gitCommonDir,
    repoRoot: mainRoot,
    resultsRoot: path.join(mainRoot, "tools", "bench", "results"),
  };
}

export function authorizationLedgerPaths(repoRoot, authorizationId) {
  if (!isNonEmptyString(authorizationId) || !ID_RE.test(authorizationId)) {
    throw new Error(`invalid authorization id "${authorizationId}"`);
  }
  const shared = resolveAuthorizationSharedState(repoRoot);
  const baseRoot = shared ? shared.repoRoot : repoRoot;
  const dir = path.join(baseRoot, "tools", "bench", "results", ".authorization");
  return {
    dir,
    ledgerPath: path.join(dir, `${authorizationId}.json`),
    lockPath: path.join(dir, `${authorizationId}.lock`),
  };
}

export function acquireAuthorizationLock(paths, { pid = process.pid } = {}) {
  fs.mkdirSync(paths.dir, { recursive: true });
  let fd;
  try {
    fd = fs.openSync(paths.lockPath, "wx");
  } catch (err) {
    if (err && err.code === "EEXIST") {
      const busy = new Error("authorization-busy");
      busy.reason = "authorization-busy";
      busy.details = { lockPath: paths.lockPath };
      throw busy;
    }
    throw err;
  }
  try {
    fs.writeFileSync(fd, `${JSON.stringify({ pid, startedAt: new Date().toISOString() })}\n`);
  } finally {
    fs.closeSync(fd);
  }
  return function releaseAuthorizationLock() {
    try {
      fs.unlinkSync(paths.lockPath);
    } catch (err) {
      if (!err || err.code !== "ENOENT") throw err;
    }
  };
}

export function readAuthorizationLedger(paths) {
  if (!fs.existsSync(paths.ledgerPath)) return { exists: false, ledger: null };
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(paths.ledgerPath, "utf8"));
  } catch (err) {
    return {
      exists: true,
      error: "authorization-ledger-invalid",
      details: { error: err instanceof Error ? err.message : String(err) },
    };
  }
  if (
    !isPlainObject(parsed) ||
    parsed.version !== 1 ||
    typeof parsed.authorizationId !== "string" ||
    typeof parsed.recordHash !== "string" ||
    !Array.isArray(parsed.committed) ||
    !Array.isArray(parsed.usedCells)
  ) {
    return { exists: true, error: "authorization-ledger-invalid" };
  }
  if (parsed.pending !== null && parsed.pending !== undefined && !isPlainObject(parsed.pending)) {
    return { exists: true, error: "authorization-ledger-invalid" };
  }
  return { exists: true, ledger: parsed };
}

export function writeAuthorizationLedger(paths, ledger) {
  fs.mkdirSync(paths.dir, { recursive: true });
  const tmp = `${paths.ledgerPath}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(ledger, null, 2)}\n`);
  fs.renameSync(tmp, paths.ledgerPath);
}

function walkJsonFiles(root, visit, onError = () => {}) {
  if (!fs.existsSync(root)) return;
  let entries;
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch (err) {
    onError(err, root);
    return;
  }
  for (const entry of entries) {
    const full = path.join(root, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === ".authorization" || entry.name === "sessions") continue;
      walkJsonFiles(full, visit, onError);
      continue;
    }
    if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
    visit(full);
  }
}

function isCellRecord(record) {
  return (
    isPlainObject(record) &&
    isPlainObject(record.cell) &&
    typeof record.cell.task === "string" &&
    isPlainObject(record.protocol) &&
    typeof record.protocol.model === "string" &&
    typeof record.protocol.arm === "string" &&
    typeof record.protocol.runner === "string"
  );
}

/**
 * Scan result JSON under the invocation's results root and any shared root
 * (the main checkout's results tree when running from a worktree). Returns
 * cells attributed to this authorization id and every in-scope unattributed
 * historical cell regardless of its timestamp: `recordedAt` is not a reset
 * boundary, so a freshly typed record cannot hide an exhausted old pilot.
 */
export function scanAuthorizationResultCells({ resultsRoot, resultsRoots = [], authorization }) {
  const attributed = [];
  const unattributed = [];
  const errors = [];
  const seen = new Set();
  const roots = [resultsRoot, ...(Array.isArray(resultsRoots) ? resultsRoots : [resultsRoots])].filter(
    (root) => typeof root === "string" && root.length > 0,
  );
  for (const root of roots) {
    walkJsonFiles(
      canonicalPath(root),
      (filePath) => {
        const resolved = path.resolve(filePath);
        if (seen.has(resolved)) return;
        seen.add(resolved);
        let record;
        try {
          record = JSON.parse(fs.readFileSync(resolved, "utf8"));
        } catch (err) {
          errors.push({
            filePath: resolved,
            error: err instanceof Error ? err.message : String(err),
          });
          return;
        }
        if (!isCellRecord(record)) return;
        const authId = record.budget && typeof record.budget === "object" ? record.budget.authorizationId : null;
        if (authId === authorization.id) {
          attributed.push({ filePath: resolved, record });
          return;
        }
        if (authId) return;
        if (record.protocol.runner !== authorization.scope.runner) return;
        if (!authorization.tasks.includes(record.cell.task)) return;
        if (!authorization.models.includes(record.protocol.model)) return;
        if (!authorization.arms.includes(record.protocol.arm)) return;
        unattributed.push({ filePath: resolved, record });
      },
      (err, where) => {
        errors.push({ filePath: where, error: err instanceof Error ? err.message : String(err) });
      },
    );
  }
  return { attributed, unattributed, errors };
}
