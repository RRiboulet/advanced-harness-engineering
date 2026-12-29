#!/usr/bin/env node
// Harness A/B runner.
//
//   node tools/bench/run.mjs --state baseline --tasks all --models fast-model
//   node tools/bench/run.mjs --state changed  --tasks head-hash,full-suite --models provider/model
//
// One cell is (task, model, state). Each cell runs `pi --mode json` in the
// task's repo with its own session directory, then runs the task's check. The
// result is one JSON file per cell under tools/bench/results/<state>/<model>/.
//
// Deliberate choices:
//   - The runner refuses a dirty repo unless --allow-dirty, because a harness
//     state has to be identifiable. A task may set "allowDirty": true for a
//     workspace another session legitimately has open; the field is recorded.
//   - Read-only tasks run directly in `repo`; mutating tasks set
//     `"isolatedWorktree": true` so each cell runs in a temporary detached Git
//     worktree with diff capture and signal-safe cleanup.
//   - Check failures are data, not harness errors: the runner exits 0 when
//     every cell executed, and the result file says whether the check passed.
//   - The workspace is resolved, never assumed: a task's `repo` may be relative
//     to the repository root, and `--repo <path>` overrides it for one run. The
//     recorded tasks use the relative form so the set runs on any checkout; the
//     flag exists so one recorded set can be compared against two checkouts, and
//     it wins whenever both are present (see lib/tasks.mjs). Every cell records
//     the resolved path, plus `repoConfigured` and `repoOverride`, so a result
//     file says where it ran and whether a flag put it there.
//   - A workspace that cannot be run is an error, not a skipped cell: before the
//     first token is spent, every selected task that still has a cell to run is
//     resolved and checked (exists, inside a git work tree, clean unless
//     allowed). One bad repo fails the invocation and names each offending task
//     and its fix. A task whose every cell is already covered by a stored result
//     is out of scope -- the cells would be skipped, so its repo is never used --
//     which is what lets a resumed grid succeed after its fixture worktrees are
//     gone. A cell that will be written is never preflighted late: the check
//     runs before any cell starts.

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import {
  parseJsonlTolerant,
  aggregateSubagentUsage,
  applySubagentUsage,
  extractSessionIdFromDir,
  extractRecordIdsFromDir,
  collectSubagentAccounting,
  mergeSubagentAccounting,
  buildCellAccounting,
  totalUsageSignal,
} from "./lib/events.mjs";
import {
  WAVE1_09_RELATIVE_PATH,
  parseAuthorizationRecord,
  validateAuthorizationPlan,
  authorizationLedgerPaths,
  acquireAuthorizationLock,
  readAuthorizationLedger,
  writeAuthorizationLedger,
  authorizationCellKey,
  canonicalPath,
  resolveAuthorizationSharedState,
  scanAuthorizationResultCells,
  resolvePriorExperimentCells,
  isFullModelIdentity,
} from "./lib/authorization.mjs";
import { VALID_RUNNERS, getRunner } from "./lib/runners.mjs";
import { loadTasks, selectTasks, renderPrompt, resolveTaskRepos, REPO_ROOT } from "./lib/tasks.mjs";
import {
  captureWorktreeDiff,
  createIsolatedWorktree,
  overlayPathsFromRef,
  registerActiveChildPid,
  resolveBaseRef,
  unregisterActiveChildPid,
} from "./lib/worktree.mjs";
import { suiteFromAnswer } from "./lib/suite.mjs";
import { ensureTaskFixtures } from "./lib/fixtures.mjs";
import {
  evaluateWorkerRouting,
  formatRouteFailureDetails,
  resolveIsolatedAgentDirReadOnly,
} from "./lib/routing.mjs";

const BENCH_DIR = import.meta.dirname;
const DEFAULT_TASKS_DIR = path.join(BENCH_DIR, "tasks");
const DEFAULT_OUT = path.join(BENCH_DIR, "results");
const STDOUT_CAP = 40 * 1024 * 1024;
const SECRET_KEY_RE = /KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|AUTH/i;
const STATE_LABEL_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const CANDIDATE_ENV = "PI_HARNESS_ADAPTIVE";
const BENCH_ARMS = ["vanilla", "current-warn", "candidate"];
const ARM_DEFINITIONS = Object.freeze({
  vanilla: Object.freeze({ recordArm: "vanilla", runnerArm: "vanilla", guidance: "none", candidate: false }),
  harness: Object.freeze({ recordArm: "harness", runnerArm: "harness", guidance: "warn", candidate: false }),
  "current-warn": Object.freeze({ recordArm: "current-warn", runnerArm: "harness", guidance: "warn", candidate: false }),
  warn: Object.freeze({ recordArm: "current-warn", runnerArm: "harness", guidance: "warn", candidate: false }),
  candidate: Object.freeze({ recordArm: "candidate", runnerArm: "harness", guidance: "adaptive", candidate: true }),
});
let cachedHarnessRevision = null;
const ALLOWLISTED_ENV_KEYS = new Set([
  "PATH", "HOME", "USER", "LOGNAME", "SHELL", "TERM",
  "LANG", "LC_ALL", "LC_CTYPE", "TMPDIR", "TMP", "TEMP", "TZ", "PWD",
  "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME",
  "NODE_ENV", "NODE_OPTIONS", "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "SSL_CERT_DIR",
  "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy",
  "PI_CODING_AGENT_DIR", "PI_SKIP_VERSION_CHECK", "PI_OFFLINE",
  "CLAUDE_CONFIG_DIR",
  "GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM", "GIT_TERMINAL_PROMPT",
  "GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL",
]);
// Isolated task checks run agent-authored code, so they get an even smaller
// environment than the runner cell: only locale/temp/PATH plus safe fixed git
// settings. No HOME, proxy, token, --env override, or other ambient host value.
const CHECK_ENV_KEYS = new Set([
  "PATH", "TMPDIR", "TMP", "TEMP", "LANG", "LC_ALL", "LC_CTYPE", "TZ",
]);

function sha256(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function roundLoad(value, digits = 2) {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function harnessRevision() {
  if (cachedHarnessRevision) return cachedHarnessRevision;
  const commitRes = spawnSync("git", ["-C", REPO_ROOT, "rev-parse", "HEAD"], { encoding: "utf8" });
  const commit = commitRes.status === 0 ? commitRes.stdout.trim() : null;
  let treeHash = null;
  let dirty = null;
  if (commit) {
    const treeRes = spawnSync("git", ["-C", REPO_ROOT, "rev-parse", `${commit}^{tree}`], { encoding: "utf8" });
    treeHash = treeRes.status === 0 ? treeRes.stdout.trim() : null;
    const statusRes = spawnSync("git", ["-C", REPO_ROOT, "status", "--porcelain"], { encoding: "utf8" });
    dirty = statusRes.status === 0 ? statusRes.stdout.split("\n").some((line) => line.trim().length > 0) : null;
  }
  cachedHarnessRevision = { commit, treeHash, dirty };
  return cachedHarnessRevision;
}

function readHostLoad() {
  let procLoadavg = null;
  try {
    procLoadavg = fs.readFileSync("/proc/loadavg", "utf8").trim();
  } catch {
    procLoadavg = null;
  }
  const [one, five, fifteen] = os.loadavg();
  return {
    cpuCount: os.cpus().length,
    loadavg1: roundLoad(one),
    loadavg5: roundLoad(five),
    loadavg15: roundLoad(fifteen),
    procLoadavg,
  };
}

function gitTreeHash(cwd, commit) {
  if (!commit) return null;
  const res = spawnSync("git", ["-C", cwd, "rev-parse", `${commit}^{tree}`], { encoding: "utf8" });
  return res.status === 0 ? res.stdout.trim() : null;
}

function checkMaterial(check) {
  if (!check) return null;
  return {
    expectAnswerContains: [...(check.expectAnswerContains ?? [])],
    command: check.command ?? null,
    expectContains: [...(check.expectContains ?? [])],
    expectExit: check.expectExit ?? null,
  };
}

function usage() {
  return `usage: node tools/bench/run.mjs --state <label> [options]

  --tasks <all|id,id>     task ids, default all
  --tasks-dir <dir>       task directory, default tools/bench/tasks
  --models <ids>          required for model runs; comma-separated model IDs
                          (use provider/model to disambiguate)
  --state <label>         required; names the harness state (e.g. baseline, changed,
                          smoke, ablation-off; must match /^[A-Za-z0-9][A-Za-z0-9._-]*$/)
  --arm <vanilla|harness|current-warn|candidate>
                          benchmark arm, default harness (current warn). "vanilla" applies
                          runner-specific isolation flags: pi: --no-extensions --no-skills
                          --no-mcp; claude: --disable-slash-commands --strict-mcp-config;
                          copilot: --disable-builtin-mcps. "candidate" is the opt-in
                          adaptive harness arm (PI_HARNESS_ADAPTIVE=1, reversible config);
                          harness/current-warn keep the default warn guidance.
  --vanilla               shorthand for --arm vanilla
  --candidate             shorthand for --arm candidate (harness + PI_HARNESS_ADAPTIVE=1 only)
  --runner <pi|claude|copilot>
                          CLI runner to invoke, default pi
  --repo <path>           run every task in this workspace instead of each task's
                          own "repo" (resolved against your cwd); --repo wins
  --out <dir>             result root, default tools/bench/results
  --timeout <ms>          override every task's timeout (0 disables per-task timeout)
  --env <KEY=VAL>         set env var on spawned pi process (repeatable; prefer --env-file for secrets)
  --env-file <path>       load KEY=VAL env overrides from file (avoids process-list secret exposure)
  --symlink-venv          opt-in to symlinking source .venv into isolated worktrees
  --force                 overwrite an existing cell
  --recheck               re-evaluate check/suite from stored answers, no model run
  --validate-oracles      verify selected oracleCheck tasks fail on baseRef and pass on targetRef
  --allow-dirty           allow a dirty task repo (recorded in the result)
  --dry-run               print the cells without running them
  --worker-model <provider/model>
                          dry-run only: expected full worker identity for the route
                          check; live runs read workerModel from the recorded
                          authorization and a CLI value never authorizes spend
  --list                  list the tasks and models and exit
`;
}

function parseEnvEntry(raw) {
  const eq = raw.indexOf("=");
  if (eq <= 0 || !raw.slice(0, eq).trim()) {
    throw new Error(`invalid --env "${raw}": expected KEY=VAL with a non-empty key`);
  }
  return [raw.slice(0, eq), raw.slice(eq + 1)];
}

function loadEnvFile(filePath) {
  const resolved = path.resolve(filePath);
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
    throw new Error(`--env-file does not exist or is not a file: ${resolved}`);
  }
  const entries = {};
  const lines = fs.readFileSync(resolved, "utf8").split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const raw = trimmed.startsWith("export ") ? trimmed.slice(7).trimStart() : trimmed;
    const [key, rawVal] = parseEnvEntry(raw);
    let val = rawVal;
    if (
      (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
      (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
    ) {
      val = val.slice(1, -1);
    }
    entries[key.trim()] = val;
  }
  return entries;
}

function buildCellEnv(hostEnv, { agentDir, envOverrides, isolated, cellLabel }) {
  const base = {};
  if (isolated) {
    for (const key of ALLOWLISTED_ENV_KEYS) {
      if (Object.hasOwn(hostEnv, key) && hostEnv[key] !== undefined) {
        base[key] = hostEnv[key];
      }
    }
  } else {
    Object.assign(base, hostEnv);
  }
  // Candidate guidance is opt-in per cell: never inherit an ambient flag from
  // the host environment into default/vanilla arms. Explicit --env overrides
  // and the candidate arm below opt in deliberately.
  delete base[CANDIDATE_ENV];
  if (agentDir) {
    base.PI_CODING_AGENT_DIR = agentDir;
  }
  Object.assign(base, envOverrides);
  base.PI_BENCH_CELL = cellLabel;
  return base;
}

function buildCheckEnv(hostEnv, { isolated = false } = {}) {
  if (!isolated) return { ...hostEnv };
  const env = {};
  for (const key of CHECK_ENV_KEYS) {
    if (Object.hasOwn(hostEnv, key) && hostEnv[key] !== undefined) {
      env[key] = hostEnv[key];
    }
  }
  env.GIT_CONFIG_GLOBAL = "/dev/null";
  env.GIT_CONFIG_SYSTEM = "/dev/null";
  env.GIT_TERMINAL_PROMPT = "0";
  return env;
}

function checkShellInvocation(command, isolated) {
  return isolated ? ["--noprofile", "--norc", "-c", command] : ["-lc", command];
}

function maskEnvOverrides(envOverrides) {
  const masked = {};
  for (const [key, value] of Object.entries(envOverrides ?? {})) {
    masked[key] = SECRET_KEY_RE.test(key) ? "[REDACTED]" : value;
  }
  return masked;
}

function redactSecretValues(text, envOverrides) {
  if (typeof text !== "string" || !text) return text;
  const secrets = Object.entries(envOverrides ?? {})
    .filter(([key, val]) => SECRET_KEY_RE.test(key) && typeof val === "string" && val.length > 0)
    .map(([, val]) => val)
    .sort((a, b) => b.length - a.length);
  let out = text;
  for (const secret of secrets) {
    out = out.split(secret).join("[REDACTED]");
  }
  return out;
}

const SECRET_LIKE_PATTERNS = [
  /\bsk-[A-Za-z0-9_-]{8,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{8,}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{8,}\b/g,
  /\b(Bearer\s+)[A-Za-z0-9._~+\/-]{8,}=*/gi,
  /\b((?:api[_-]?key|access[_-]?token|secret|password|credential|authorization)\s*[=:]\s*)([^\s"',;]+)/gi,
];

function redactSecretLike(text) {
  let out = text;
  for (const pattern of SECRET_LIKE_PATTERNS) {
    out = out.replace(pattern, (...args) => {
      const groups = args.slice(1, -2);
      const prefix = typeof groups[0] === "string" && groups.length > 0 ? groups[0] : "";
      return `${prefix}[REDACTED]`;
    });
  }
  return out;
}

function sanitizeRecordStrings(value, redact) {
  const redactText = (text) => redact(redactSecretLike(text));
  const visit = (entry) => {
    if (typeof entry === "string") return redactText(entry);
    if (Array.isArray(entry)) return entry.map(visit);
    if (entry && typeof entry === "object") {
      const out = {};
      for (const [key, nested] of Object.entries(entry)) {
        out[redactText(key)] = visit(nested);
      }
      return out;
    }
    return entry;
  };
  return visit(value);
}

function parseArgs(argv) {
  const args = {
    tasks: "all",
    tasksDir: DEFAULT_TASKS_DIR,
    models: "",
    state: "",
    arm: "harness",
    runner: "pi",
    out: DEFAULT_OUT,
    env: {},
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => {
      const value = argv[++i];
      if (value === undefined) throw new Error(`${arg} needs a value`);
      return value;
    };
    switch (arg) {
      case "--tasks": args.tasks = next(); break;
      case "--tasks-dir": args.tasksDir = path.resolve(next()); break;
      case "--models": args.models = next(); break;
      case "--state": args.state = next(); break;
      case "--arm": {
        const value = next();
        if (!Object.hasOwn(ARM_DEFINITIONS, value)) {
          throw new Error(`invalid --arm "${value}": expected "vanilla", "harness", "current-warn", or "candidate"`);
        }
        args.arm = value;
        args.armExplicit = true;
        break;
      }
      case "--vanilla":
        args.arm = "vanilla";
        args.vanillaFlag = true;
        break;
      case "--candidate":
        args.candidate = true;
        break;
      case "--runner": {
        const value = next();
        if (!VALID_RUNNERS.includes(value)) {
          throw new Error(`invalid --runner "${value}": expected one of ${VALID_RUNNERS.join(", ")}`);
        }
        args.runner = value;
        break;
      }
      case "--repo": args.repo = next(); break;
      case "--out": args.out = path.resolve(next()); break;
      case "--timeout": {
        const raw = next();
        if (!raw.trim()) {
          throw new Error("--timeout must be a non-negative number of milliseconds (0 disables timeout)");
        }
        args.timeout = Number(raw);
        break;
      }
      case "--env": {
        const [key, val] = parseEnvEntry(next());
        if (SECRET_KEY_RE.test(key)) {
          console.error(`bench: warning: passing secret ${key} via --env exposes it in process listings; prefer --env-file <path>`);
        }
        args.env[key] = val;
        break;
      }
      case "--env-file": {
        Object.assign(args.env, loadEnvFile(next()));
        break;
      }
      case "--symlink-venv": args.symlinkVenv = true; break;
      case "--force": args.force = true; break;
      case "--recheck": args.recheck = true; break;
      case "--validate-oracles": args.validateOracles = true; break;
      case "--allow-dirty": args.allowDirty = true; break;
      case "--dry-run": args.dryRun = true; break;
      case "--worker-model": args.workerModel = next(); break;
      case "--list": args.list = true; break;
      case "-h":
      case "--help": args.help = true; break;
      default: throw new Error(`unknown argument: ${arg}`);
    }
  }
  if (args.candidate) {
    if (args.armExplicit && args.arm !== "candidate") {
      throw new Error(`--candidate conflicts with --arm ${args.arm}; the candidate arm is harness-only`);
    }
    if (args.vanillaFlag) {
      throw new Error("--candidate conflicts with --vanilla; candidate never applies to the vanilla arm");
    }
    args.arm = "candidate";
  } else if (args.vanillaFlag && args.armExplicit && args.arm !== "vanilla") {
    throw new Error(`--vanilla conflicts with --arm ${args.arm}`);
  }
  if (args.arm === "candidate") {
    const adaptive = args.env[CANDIDATE_ENV];
    if (adaptive !== undefined && adaptive !== "1") {
      throw new Error(
        `--arm candidate requires ${CANDIDATE_ENV}=1 (got ${CANDIDATE_ENV}=${JSON.stringify(adaptive)}); unset it to use the reversible candidate default`,
      );
    }
  }
  return args;
}

function resolveArmRuntime(args) {
  const definition = ARM_DEFINITIONS[args.arm] ?? ARM_DEFINITIONS.harness;
  const envOverrides = { ...args.env };
  if (definition.candidate) {
    if (envOverrides[CANDIDATE_ENV] !== undefined && envOverrides[CANDIDATE_ENV] !== "1") {
      throw new Error(`--arm candidate requires ${CANDIDATE_ENV}=1`);
    }
    envOverrides[CANDIDATE_ENV] = "1";
  }
  const adaptive = definition.runnerArm !== "vanilla" && envOverrides[CANDIDATE_ENV] === "1";
  return {
    recordArm: definition.recordArm,
    runnerArm: definition.runnerArm,
    guidance: adaptive ? "adaptive" : definition.guidance,
    candidate: definition.candidate,
    envOverrides,
    config: maskEnvOverrides(envOverrides),
  };
}

function cliConfigSummary(maskedConfig) {
  const entries = Object.entries(maskedConfig ?? {}).sort(([a], [b]) => a.localeCompare(b));
  return entries.length === 0 ? "none" : entries.map(([key, value]) => `${key}=${value}`).join(",");
}

function validateModelId(id) {
  if (
    !id ||
    id === "." ||
    id === ".." ||
    id.startsWith("/") ||
    id.includes("\\") ||
    id.includes("\0") ||
    /\s/.test(id)
  ) {
    throw new Error(`invalid --models entry "${id}": must not contain path traversal or control characters`);
  }
  const segments = id.split("/");
  if (segments.some((seg) => !seg || seg === "." || seg === "..")) {
    throw new Error(`invalid --models entry "${id}": must not contain empty, ".", or ".." path segments`);
  }
  const slug = encodeURIComponent(id);
  if (!slug || slug === "." || slug === "..") {
    throw new Error(`invalid --models entry "${id}": unsafe directory slug`);
  }
}

function modelSlug(model) {
  // Reversible and collision-free: `a:b` and `a_b` used to land in one directory.
  return encodeURIComponent(model);
}

function safeModelStateDir(outRoot, state, model) {
  const stateRoot = path.resolve(outRoot, state);
  const stateDir = path.resolve(stateRoot, modelSlug(model));
  const rel = path.relative(stateRoot, stateDir);
  if (!rel || rel === "." || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`invalid --models entry "${model}": escapes state output directory`);
  }
  return stateDir;
}

function normalizeModels(spec, runnerName = "pi") {
  const runner = getRunner(runnerName);
  const raw = String(spec)
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean);
  for (const id of raw) {
    validateModelId(id);
  }
  return raw.map((id) => {
    const normalized = runner.normalizeModel(id);
    validateModelId(normalized);
    return normalized;
  });
}

function repoState(repo) {
  const isGit = (() => {
    try {
      return spawnSync("git", ["-C", repo, "rev-parse", "--is-inside-work-tree"], { encoding: "utf8" }).stdout.trim() === "true";
    } catch {
      return false;
    }
  })();
  if (!isGit) return { isGit: false, head: "", dirty: false, changes: [] };
  const head = spawnSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim();
  const changes = spawnSync("git", ["-C", repo, "status", "--porcelain"], { encoding: "utf8" })
    .stdout.split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  return { isGit: true, head, dirty: changes.length > 0, changes };
}

/**
 * Why a task's workspace cannot be run, or null when it can. The fix is named
 * with the problem: a task file exists to be edited, so "repo is wrong" alone
 * would leave the reader guessing between the flag, the field and a fixture that
 * was never created.
 */
function repoProblem(task, { allowDirty, recheck }) {
  const repo = task.repo;
  const taskPath = path.relative(REPO_ROOT, task.file) || task.id;
  const fix = `pass --repo <path> for a checkout that has it, or fix "repo" in ${taskPath}`;

  if (recheck && task.isolatedWorktree) {
    return `isolatedWorktree tasks cannot be rechecked with --recheck after worktree teardown`;
  }
  if (!fs.existsSync(repo)) {
    return `${repo} does not exist. Fix: create it (\`git worktree add --detach ${repo} <ref>\`), ${fix}`;
  }
  if (!fs.statSync(repo).isDirectory()) {
    return `${repo} is not a directory. Fix: ${fix}`;
  }
  const state = repoState(repo);
  if (!state.isGit) {
    return `${repo} is not inside a git work tree. Fix: ${fix}, or create the fixture with \`git worktree add --detach ${repo} <ref>\``;
  }
  if (task.isolatedWorktree) {
    try {
      resolveBaseRef(repo, task.baseRef ?? "HEAD");
    } catch (err) {
      return `${err instanceof Error ? err.message : String(err)}. Fix: set a valid "baseRef" in ${taskPath}, or ${fix}`;
    }
    if (task.oracleCheck) {
      try {
        resolveBaseRef(repo, task.oracleCheck.targetRef);
      } catch (err) {
        return `${err instanceof Error ? err.message : String(err)}. Fix: set a valid "oracleCheck.targetRef" in ${taskPath}, or ${fix}`;
      }
    }
    return null;
  }
  if (state.dirty && !allowDirty && !task.allowDirty) {
    const shown = state.changes.slice(0, 3).join(", ");
    const more = state.changes.length > 3 ? `, +${state.changes.length - 3} more` : "";
    return `${repo} is dirty (${shown}${more}). Fix: commit or stash those changes, ${fix}, or pass --allow-dirty`;
  }
  return null;
}

/**
 * Resolve the workspace of every selected task that still has a cell to run
 * before the first token is spent, and refuse the whole invocation if any of
 * them cannot run. Per-cell skipping would silently drop a task from the
 * comparison, so this fails loudly and lists every offending task at once rather
 * than one per run. A task whose every cell is covered by a stored result is
 * left out: its cells are skipped and its repo is never touched, so a resumed
 * grid does not fail on fixtures that no longer exist.
 */
function preflightRepos(tasks, { allowDirty, recheck }) {
  const problems = [];
  for (const task of tasks) {
    const problem = repoProblem(task, { allowDirty, recheck });
    if (problem) problems.push(`${task.id}: ${problem}`);
  }
  if (problems.length === 0) return;
  throw new Error(
    `${problems.length} task repo(s) cannot run, so no cell was started:\n  ${problems.join("\n  ")}`,
  );
}

/**
 * Whether a cell will actually run, or a stored result already covers it.
 *
 * `--force` rewrites the cell and `--recheck` re-evaluates it in the task's
 * repo, so both put the cell back in preflight scope. `--dry-run` follows the
 * same rule because it is the same code path: it prints the cells it would run,
 * and preflighting a cell that would only be skipped would fail a grid that is
 * not going to touch that repo.
 */
function cellWillRun(task, model, { out, state, force, recheck }) {
  if (force || recheck) return true;
  const outFile = path.join(out, state, modelSlug(model), `${task.id}.json`);
  return !fs.existsSync(outFile);
}

function taskVars(task, repoPath = task.repo) {
  const vars = { repo: repoPath, date: new Date().toISOString().slice(0, 10) };
  const state = repoState(repoPath);
  vars.gitHead = state.head;
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(repoPath, "package.json"), "utf8"));
    vars.extensionsCount = Array.isArray(pkg?.pi?.extensions) ? pkg.pi.extensions.length : "";
  } catch {
    vars.extensionsCount = "";
  }
  vars.docsCount = "";
  if (state.isGit) {
    try {
      vars.docsCount = String(
        spawnSync("git", ["-C", repoPath, "ls-files", "docs"], { encoding: "utf8" })
          .stdout.split("\n").filter(Boolean).length,
      );
    } catch {
      vars.docsCount = "";
    }
  }
  return vars;
}

function resolveWorktreeAgentDir(worktreePath) {
  const extDir = path.join(worktreePath, ".pi", "extensions");
  if (!fs.existsSync(extDir)) return null;

  const localScript = path.join(worktreePath, "bin", "pi-agent-dir");
  const script = fs.existsSync(localScript) ? localScript : path.join(REPO_ROOT, "bin", "pi-agent-dir");

  const printRes = spawnSync(script, ["--project", worktreePath, "--print"], {
    cwd: worktreePath,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (printRes.status !== 0) {
    throw new Error(`bin/pi-agent-dir --print failed for ${worktreePath}: ${(printRes.stderr || printRes.stdout || "").trim()}`);
  }
  const agentDir = printRes.stdout.trim();
  if (!fs.existsSync(path.join(agentDir, "settings.json")) || !fs.existsSync(path.join(agentDir, "trust.json"))) {
    const seedRes = spawnSync(script, ["--project", worktreePath], {
      cwd: worktreePath,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    if (seedRes.status !== 0) {
      throw new Error(`bin/pi-agent-dir seeding failed for ${worktreePath}: ${(seedRes.stderr || seedRes.stdout || "").trim()}`);
    }
  }
  return agentDir;
}

function canonicalDir(dir) {
  try {
    return fs.realpathSync(dir);
  } catch {
    return path.resolve(dir);
  }
}

function checkCellRouting({ task, model, state, args, runtime, hostEnv = process.env, expectedWorkerModel = null }) {
  if (args.runner !== "pi" || runtime.recordArm === "vanilla") {
    return evaluateWorkerRouting({
      projectCwd: task.repo,
      parentModel: model,
      env: hostEnv,
      agentDir: null,
      repoRoot: REPO_ROOT,
      arm: runtime.recordArm,
      runner: args.runner,
      expectedWorkerModel,
    });
  }
  const isolated = Boolean(task.isolatedWorktree);
  let worktree = null;
  try {
    if (isolated) {
      // Evaluate the same baseRef worktree the runner will spawn into, not the
      // request's source checkout (which may be dirty or at a different ref).
      worktree = createIsolatedWorktree(task.repo, {
        baseRef: task.baseRef ?? "HEAD",
      });
    }
    const projectCwd = worktree ? worktree.path : task.repo;
    let agentDir = null;
    if (worktree) {
      const resolved = resolveIsolatedAgentDirReadOnly(projectCwd, { repoRoot: REPO_ROOT });
      if (!resolved.ok) {
        return {
          ok: false,
          status: "unknown",
          reason: resolved.reason,
          runner: args.runner,
          arm: runtime.recordArm,
          parent: null,
          roles: [],
          mismatchedRoles: [],
          unknownRoles: [],
          warnings: [],
          details: resolved.details,
        };
      }
      agentDir = resolved.agentDir;
    }
    const spawnEnv = buildCellEnv(hostEnv, {
      agentDir,
      envOverrides: runtime.envOverrides,
      isolated,
      cellLabel: `${state}/${model}/${task.id}`,
    });
    return evaluateWorkerRouting({
      projectCwd,
      parentModel: model,
      env: spawnEnv,
      agentDir,
      repoRoot: REPO_ROOT,
      // The Pi runner passes --approve for isolated worktrees; non-isolated
      // cells resolve trust from the effective agent dir/trust store.
      projectTrustOverride: isolated ? true : undefined,
      projectTrustOverrideSet: isolated,
      arm: runtime.recordArm,
      runner: args.runner,
      expectedWorkerModel,
    });
  } catch (err) {
    return {
      ok: false,
      status: "unknown",
      reason: "model-parity-unknown",
      runner: args.runner,
      arm: runtime.recordArm,
      parent: null,
      roles: [],
      mismatchedRoles: [],
      unknownRoles: [],
      warnings: [err instanceof Error ? err.message : String(err)],
      details: { error: err instanceof Error ? err.message : String(err) },
    };
  } finally {
    worktree?.cleanup();
  }
}

function candidateAgentDirs(agentDir, envOverrides) {
  const raw = [
    agentDir,
    envOverrides?.PI_CODING_AGENT_DIR,
    process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent"),
  ].filter((d) => typeof d === "string" && d.trim().length > 0);
  const seen = new Set();
  const unique = [];
  for (const dir of raw) {
    const canon = canonicalDir(dir);
    if (seen.has(canon)) continue;
    seen.add(canon);
    unique.push(dir);
  }
  return unique;
}

function aggregateSubagentUsageAcrossDirs(parentSessionId, agentDirs, parentSessionDir) {
  const total = { subagentTokens: 0, subagentCost: 0, subagentSessionCount: 0 };
  if (!parentSessionId) return total;
  const parentEntryIds = parentSessionDir ? extractRecordIdsFromDir(parentSessionDir) : undefined;
  for (const agentDir of agentDirs) {
    const usage = aggregateSubagentUsage({ parentSessionId, agentDir, parentEntryIds });
    total.subagentTokens += usage.subagentTokens;
    total.subagentCost += usage.subagentCost;
    total.subagentSessionCount += usage.subagentSessionCount;
  }
  return total;
}

function collectAccountingAcrossDirs(parentSessionId, agentDirs, parentSessionDir) {
  const parentEntryIds = parentSessionDir ? extractRecordIdsFromDir(parentSessionDir) : undefined;
  const dirs = Array.isArray(agentDirs) && agentDirs.length > 0 ? agentDirs : [null];
  const parts = dirs.map((agentDir, index) =>
    collectSubagentAccounting({
      parentSessionId,
      agentDir,
      parentEntryIds,
      parentSessionDir: index === 0 ? parentSessionDir : undefined,
    }),
  );
  return parts.length === 1 ? parts[0] : mergeSubagentAccounting(parts);
}

function runProcess(command, argv, { cwd, timeoutMs, env }) {
  return new Promise((resolve) => {
    const started = process.hrtime.bigint();
    const child = spawn(command, argv, { cwd, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    registerActiveChildPid(child.pid);
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    const cap = (target, chunk) => (target.length >= STDOUT_CAP ? target : target + chunk);

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { stdout = cap(stdout, chunk); });
    child.stderr.on("data", (chunk) => { stderr = cap(stderr, chunk); });

    const finish = (extra) => {
      if (settled) return;
      settled = true;
      unregisterActiveChildPid(child.pid);
      if (timer) clearTimeout(timer);
      if (hardKill) clearTimeout(hardKill);
      resolve({
        stdout,
        stderr,
        timedOut,
        wallMs: Number(process.hrtime.bigint() - started) / 1e6,
        ...extra,
      });
    };

    const hasTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0;
    const timer = hasTimeout
      ? setTimeout(() => {
          timedOut = true;
          try { process.kill(-child.pid, "SIGKILL"); } catch { /* already gone */ }
        }, timeoutMs)
      : null;
    const hardKill = hasTimeout
      ? setTimeout(() => finish({ code: null, signal: "SIGKILL" }), timeoutMs + 5000)
      : null;

    child.on("error", (error) => finish({ code: null, signal: null, error: error.message }));
    child.on("close", (code, signal) => finish({ code, signal }));
  });
}

function verifyCmdTimeout(timeoutMs) {
  return timeoutMs > 0 ? Math.min(timeoutMs, 300_000) : 300_000;
}

async function runCheck(check, { repo, timeoutMs, redact = (text) => text, isolated = false }) {
  if (!check) return { passed: true, failures: [], command: null };
  const failures = [];

  if (Array.isArray(check.expectAnswerContains)) {
    const answer = String(check.answer ?? "").toLowerCase();
    for (const needle of check.expectAnswerContains) {
      if (!answer.includes(needle.toLowerCase())) failures.push(redact(`answer does not contain ${JSON.stringify(needle)}`));
    }
  }

  if (!check.command) {
    return { passed: failures.length === 0, failures, command: null };
  }

  const result = await runProcess("bash", checkShellInvocation(check.command, isolated), {
    cwd: repo,
    timeoutMs: verifyCmdTimeout(timeoutMs),
    env: buildCheckEnv(process.env, { isolated }),
  });
  const output = redact(`${result.stdout}\n${result.stderr}`);
  for (const needle of check.expectContains ?? []) {
    if (!output.includes(needle)) failures.push(redact(`check output does not contain ${JSON.stringify(needle)}`));
  }
  if (typeof check.expectExit === "number" && result.code !== check.expectExit) {
    failures.push(`check exited ${result.code}, expected ${check.expectExit}`);
  }
  if (result.timedOut) failures.push("check timed out");
  return {
    passed: failures.length === 0,
    failures,
    command: check.command,
    exitCode: result.code,
    outputTail: output.slice(-2000),
  };
}

async function runOracleCheck(oracleCheck, { repo, timeoutMs, overlay = true, runQuality = true, redact = (text) => text, isolated = false }) {
  if (overlay) {
    try {
      overlayPathsFromRef(repo, oracleCheck.targetRef, oracleCheck.overlayPaths);
    } catch (err) {
      const message = redact(err instanceof Error ? err.message : String(err));
      return {
        passed: false,
        overlayError: message,
        command: {
          exitCode: null,
          timedOut: false,
          output: message.slice(-4000),
          passed: false,
        },
        quality: null,
      };
    }
  }
  const cmdTimeout = verifyCmdTimeout(timeoutMs);
  const cmdRes = await runProcess("bash", checkShellInvocation(oracleCheck.command, isolated), {
    cwd: repo,
    timeoutMs: cmdTimeout,
    env: buildCheckEnv(process.env, { isolated }),
  });
  const rawCmdOutput = `${cmdRes.stdout}\n${cmdRes.stderr}`;
  const expectExit = oracleCheck.expectExit ?? 0;
  const cmdPassed =
    !cmdRes.timedOut &&
    cmdRes.code === expectExit &&
    (oracleCheck.expectContains === undefined || rawCmdOutput.includes(oracleCheck.expectContains));

  const command = {
    exitCode: cmdRes.code,
    timedOut: cmdRes.timedOut,
    output: redact(rawCmdOutput).slice(-4000),
    passed: cmdPassed,
  };

  let quality = null;
  if (runQuality && oracleCheck.qualityCommand) {
    const qRes = await runProcess("bash", checkShellInvocation(oracleCheck.qualityCommand, isolated), {
      cwd: repo,
      timeoutMs: cmdTimeout,
      env: buildCheckEnv(process.env, { isolated }),
    });
    const qOutput = redact(`${qRes.stdout}\n${qRes.stderr}`);
    quality = {
      exitCode: qRes.code,
      timedOut: qRes.timedOut,
      output: qOutput.slice(-4000),
      passed: !qRes.timedOut && qRes.code === 0,
    };
  }

  return {
    passed: command.passed && (quality ? quality.passed : true),
    command,
    quality,
  };
}

async function runCell({ task, model, state, arm = "harness", runnerArm = "harness", guidance = "warn", candidate = false, runner = "pi", outRoot, force, allowDirty, timeoutOverride, recheck, envOverrides, symlinkVenv, budgetContext = null }) {
  const runnerObj = getRunner(runner);
  const redact = (text) => redactSecretValues(redactSecretLike(text), envOverrides);
  const stateDir = safeModelStateDir(outRoot, state, model);
  const outFile = path.join(stateDir, `${task.id}.json`);
  if (recheck) {
    // --recheck is strictly offline: it never reaches the model runner. Reject
    // ambiguous/missing inputs here as well as in main so there is no fallthrough
    // path that can spawn a paid binary.
    if (force) {
      throw new Error(`${task.id}: --recheck is offline-only and cannot be combined with --force`);
    }
    if (!fs.existsSync(outFile)) {
      throw new Error(`${task.id}: --recheck requires an existing result file (missing: ${outFile}); offline recheck cannot run a model cell`);
    }
  }
  if (fs.existsSync(outFile) && !force) {
    if (!recheck) return { skipped: true, outFile };
    if (task.isolatedWorktree) {
      throw new Error(`${task.id}: isolatedWorktree tasks cannot be rechecked with --recheck after worktree teardown`);
    }
    const existing = JSON.parse(fs.readFileSync(outFile, "utf8"));
    const vars = taskVars(task);
    const resolvedCheck = task.check
      ? {
          ...task.check,
          expectAnswerContains: (task.check.expectAnswerContains ?? []).map((needle) => renderPrompt(needle, vars)),
          command: task.check.command ? renderPrompt(task.check.command, vars) : undefined,
          expectContains: (task.check.expectContains ?? []).map((needle) => renderPrompt(needle, vars)),
        }
      : undefined;
    existing.check = await runCheck({ ...(resolvedCheck ?? {}), answer: existing.answer }, { repo: task.repo, timeoutMs: task.timeoutMs, redact });
    existing.overallPassed = existing.check.passed;
    if (existing.protocol) existing.protocol.checkSha256 = sha256(JSON.stringify(checkMaterial(resolvedCheck)));
    if (task.parseSuite) existing.suite = suiteFromAnswer(existing.answer);
    const recheckSessionDir = existing.sessionDir || path.join(stateDir, "sessions", task.id);
    const parentSessionId = (existing.runner ?? "pi") === "pi" ? extractSessionIdFromDir(recheckSessionDir) : null;
    if (parentSessionId && existing.metrics) {
      const subagentUsage = aggregateSubagentUsageAcrossDirs(
        parentSessionId,
        candidateAgentDirs(null, envOverrides),
        recheckSessionDir,
      );
      const hasStoredSubagentUsage =
        (existing.metrics.subagentTokens ?? 0) > 0 || (existing.metrics.subagentCost ?? 0) > 0;
      if (subagentUsage.subagentSessionCount > 0 || !hasStoredSubagentUsage) {
        applySubagentUsage(existing.metrics, subagentUsage);
      }
    }
    const storedExisting = sanitizeRecordStrings(existing, redact);
    const tmp = `${outFile}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, `${JSON.stringify(storedExisting, null, 2)}\n`);
    fs.renameSync(tmp, outFile);
    return { rechecked: true, outFile, record: storedExisting };
  }

  const repo = repoState(task.repo);
  if (!task.isolatedWorktree && repo.dirty && !allowDirty && !task.allowDirty) {
    throw new Error(
      `${task.id}: ${task.repo} is dirty; commit/stash it, pass --allow-dirty, or set allowDirty in the task\n${repo.changes.join("\n")}`,
    );
  }

  const worktree = task.isolatedWorktree
    ? createIsolatedWorktree(task.repo, {
        baseRef: task.baseRef ?? "HEAD",
        symlinkVenv: Boolean(symlinkVenv || task.symlinkVenv),
      })
    : null;

  try {
    const runCwd = worktree ? worktree.path : task.repo;
    const vars = taskVars(task, runCwd);
    const prompt = renderPrompt(task.prompt, vars);
    const resolvedCheck = task.check
      ? {
          ...task.check,
          expectAnswerContains: (task.check.expectAnswerContains ?? []).map((needle) => renderPrompt(needle, vars)),
          command: task.check.command ? renderPrompt(task.check.command, vars) : undefined,
          expectContains: (task.check.expectContains ?? []).map((needle) => renderPrompt(needle, vars)),
        }
      : undefined;
    const timeoutMs = timeoutOverride ?? task.timeoutMs;
    const promptSha256 = sha256(prompt);
    const checkSha256 = sha256(JSON.stringify(checkMaterial(resolvedCheck)));
    const sessionDir = path.join(stateDir, "sessions", task.id);
    fs.rmSync(sessionDir, { recursive: true, force: true });
    fs.mkdirSync(sessionDir, { recursive: true });

    const agentDir = worktree ? resolveWorktreeAgentDir(worktree.path) : null;
    const spawnEnv = buildCellEnv(process.env, {
      agentDir,
      envOverrides,
      isolated: Boolean(worktree),
      cellLabel: `${state}/${model}/${task.id}`,
    });

    const startedAt = new Date().toISOString();
    const hostBefore = readHostLoad();
    const runnerArgs = runnerObj.buildArgs({
      model,
      prompt,
      worktree: Boolean(worktree),
      arm: runnerArm,
      sessionDir,
    });
    const run = await runProcess(
      runnerObj.binary,
      runnerArgs,
      {
        cwd: runCwd,
        timeoutMs,
        env: spawnEnv,
      },
    );

    // A timeout kills the runner mid-line; the tolerant parse keeps every complete
    // record before the cut instead of zeroing a cell that ran for twenty minutes.
    const parsed = parseJsonlTolerant(run.stdout);
    const summary = runnerObj.summarize(parsed.records, { homeDir: spawnEnv.HOME || os.homedir() });
    const parseError = parsed.error;
    const parseTruncated = parsed.truncated;

    const skillLoads = summary.skillLoads ?? {};

    const diffResult = worktree
      ? captureWorktreeDiff(worktree.path, path.join(stateDir, `${task.id}.diff`), { baseHead: worktree.head, redact })
      : null;

    const check = await runCheck(
      { ...(resolvedCheck ?? {}), answer: summary.finalAnswer },
      { repo: runCwd, timeoutMs, redact, isolated: Boolean(worktree) },
    );
    const oracleCheck =
      worktree && task.oracleCheck
        ? await runOracleCheck(
            {
              ...task.oracleCheck,
              command: renderPrompt(task.oracleCheck.command, vars),
              qualityCommand: task.oracleCheck.qualityCommand
                ? renderPrompt(task.oracleCheck.qualityCommand, vars)
                : undefined,
            },
            { repo: runCwd, timeoutMs, overlay: true, runQuality: true, redact, isolated: Boolean(worktree) },
          )
        : null;
    const overallPassed = check.passed && (oracleCheck ? oracleCheck.passed : true);
    const hostAfter = readHostLoad();
    const snapshotCommit = worktree ? worktree.head : (repo.head || null);
    const snapshotTreeHash = gitTreeHash(runCwd, snapshotCommit);
    const snapshotClean = worktree ? true : !repo.dirty;
    const permissions = {
      runner,
      arm: runnerArm,
      isolatedWorktree: Boolean(task.isolatedWorktree),
      worktree: Boolean(worktree),
      approval: worktree
        ? runner === "pi"
          ? "--approve"
          : runner === "claude"
            ? "--dangerously-skip-permissions"
            : "--allow-all"
        : "default",
      allowDirty: Boolean(allowDirty || task.allowDirty),
      envOverrideKeys: Object.keys(envOverrides ?? {}).sort(),
    };
    const protocol = {
      version: 1,
      category: task.category ?? null,
      model,
      arm,
      runner,
      guidance,
      candidate: Boolean(candidate),
      revision: harnessRevision(),
      snapshot: {
        fixture: task.fixture ?? null,
        commit: snapshotCommit,
        treeHash: snapshotTreeHash,
        clean: snapshotClean,
        expectedTreeHash: task.snapshotTreeHash ?? null,
      },
      promptSha256,
      checkSha256,
      permissions,
      config: maskEnvOverrides(envOverrides),
      hostLoad: { before: hostBefore, after: hostAfter },
    };
    const suite = task.parseSuite ? suiteFromAnswer(summary.finalAnswer) : null;
    const metrics = {
      toolCallCount: summary.toolCallCount,
      toolCallsByName: summary.toolCallsByName,
      toolResultCount: summary.toolResultCount,
      toolTimeMs: summary.toolTimeMs,
      longestToolMs: summary.longestToolMs,
      toolDurations: summary.toolDurations,
      tokens: summary.tokens,
      freshTokens: summary.freshTokens ?? null,
      cachedTokens: summary.cachedTokens ?? null,
      outputTokens: summary.outputTokens ?? null,
      cacheWriteTokens: summary.cacheWriteTokens ?? null,
      humanInterventions: 0,
      rework: 0,
      cost: summary.cost,
      assistantMessages: summary.assistantMessages,
      turns: summary.turns,
      errors: summary.errors,
      aborted: summary.aborted,
      skillLoads,
      orchestration: summary.orchestration,
    };
    let subagentAccounting = {};
    if (runner === "pi") {
      const parentSessionId = extractSessionIdFromDir(sessionDir);
      const agentDirs = candidateAgentDirs(agentDir, envOverrides);
      const subagentUsage = aggregateSubagentUsageAcrossDirs(
        parentSessionId,
        agentDirs,
        sessionDir,
      );
      applySubagentUsage(metrics, subagentUsage);
      subagentAccounting = collectAccountingAcrossDirs(parentSessionId, agentDirs, sessionDir);
    } else {
      metrics.parentTokens = summary.tokens;
      metrics.subagentTokens = 0;
      metrics.parentCost = summary.cost;
      metrics.subagentCost = 0;
      metrics.subagentSessionCount = 0;
      subagentAccounting = { workers: [], parentSessionModels: null };
    }
    const accounting = sanitizeRecordStrings(
      buildCellAccounting({
        protocolModel: model,
        summary,
        subagentAccounting,
        captureComplete: !parseError && !parseTruncated,
      }),
      redact,
    );
    let budget = null;
    if (budgetContext) {
      const usageSignal = totalUsageSignal(accounting);
      const softTargetTokens = budgetContext.softTargetTokens;
      const cumulativeBefore = Number.isFinite(budgetContext.cumulativeBeforeTokens)
        ? budgetContext.cumulativeBeforeTokens
        : null;
      const knownTokens = usageSignal.known ? usageSignal.totalTokens : null;
      const cumulativeAfter = usageSignal.known && cumulativeBefore !== null ? cumulativeBefore + knownTokens : null;
      const overrun =
        cumulativeAfter !== null
          ? {
              flag: cumulativeAfter > softTargetTokens,
              value: cumulativeAfter > softTargetTokens ? cumulativeAfter - softTargetTokens : 0,
              cumulativeTokens: cumulativeAfter,
              softTargetTokens,
              reason: cumulativeAfter > softTargetTokens ? "in-flight-soft-target-overrun" : null,
            }
          : {
              flag: null,
              value: null,
              cumulativeTokens: null,
              softTargetTokens,
              reason: "usage-unknown",
              unknownReasons: usageSignal.unknownReasons,
            };
      budget = {
        authorizationId: budgetContext.authorizationId,
        reservationTokens: budgetContext.reservationTokens,
        softTargetTokens,
        usageKnown: usageSignal.known,
        tokens: knownTokens,
        unknownReasons: usageSignal.unknownReasons ?? [],
        cumulativeBeforeTokens: cumulativeBefore,
        cumulativeAfterTokens: cumulativeAfter,
        overrun,
      };
    }
    const record = {
      schemaVersion: 1,
      cell: { task: task.id, model, state },
      runner,
      arm,
      // The resolved workspace this cell actually ran in, and how it was chosen:
      // `repoConfigured` is the task file's own value, `repoOverride` the flag
      // when one was given. A result file therefore says where it ran.
      repo: task.repo,
      repoConfigured: task.repoConfigured,
      repoOverride: task.repoOverride ?? null,
      repoState: {
        isGit: repo.isGit,
        head: repo.head,
        dirty: repo.dirty,
        dirtyAllowed: repo.dirty && Boolean(allowDirty || task.allowDirty),
      },
      ...(worktree
        ? {
            isolatedWorktree: true,
            worktreeBaseRef: worktree.ref,
            worktreeHead: worktree.head,
            diff: {
              path: path.relative(stateDir, diffResult.diffPath),
              changedFiles: diffResult.changedFiles,
              untrackedFiles: diffResult.untrackedFiles,
              changedFileCount: diffResult.changedFiles.length + diffResult.untrackedFiles.length,
            },
          }
        : {}),
      startedAt,
      host: { before: hostBefore, after: hostAfter },
      protocol,
      humanInterventions: 0,
      rework: 0,
      wallMs: run.wallMs,
      exitCode: run.code,
      signal: run.signal,
      timedOut: run.timedOut,
      spawnError: run.error ?? null,
      envOverrides: maskEnvOverrides(envOverrides),
      prompt,
      metrics,
      accounting,
      ...(budget ? { budget } : {}),
      answer: redact(summary.finalAnswer),
      check,
      oracleCheck,
      overallPassed,
      suite,
      parseError,
      parseTruncated,
      sessionDir,
      stderrTail: redact(run.stderr).slice(-2000),
    };

    // Every string stored in the cell record gets both exact --env secret
    // replacement and secret-like pattern redaction, not only `accounting`.
    const storedRecord = sanitizeRecordStrings(record, redact);
    fs.mkdirSync(stateDir, { recursive: true });
    const tmpFile = `${outFile}.tmp-${process.pid}`;
    fs.writeFileSync(tmpFile, `${JSON.stringify(storedRecord, null, 2)}\n`);
    fs.renameSync(tmpFile, outFile);
    return { skipped: false, outFile, record: storedRecord };
  } finally {
    worktree?.cleanup();
  }
}

function printTable(rows) {
  if (rows.length === 0) return;
  const columns = ["task", "model", "wall s", "calls", "longest ms", "tokens", "errors", "check"];
  const data = rows.map((row) => [
    row.task,
    row.model,
    (row.wallMs / 1000).toFixed(1),
    String(row.metrics.toolCallCount),
    String(Math.round(row.metrics.longestToolMs)),
    String(row.metrics.tokens),
    String(row.metrics.errors),
    (row.overallPassed ?? row.check.passed) ? "pass" : "FAIL",
  ]);
  const widths = columns.map((col, i) => Math.max(col.length, ...data.map((line) => line[i].length)));
  const line = (cells) => cells.map((cell, i) => cell.padEnd(widths[i])).join("  ");
  console.log(line(columns));
  console.log(line(widths.map((width) => "-".repeat(width))));
  for (const row of data) console.log(line(row));
}

async function validateOracles(tasks, { timeoutOverride }) {
  const oracleTasks = tasks.filter((task) => Boolean(task.oracleCheck));
  if (oracleTasks.length === 0) {
    throw new Error("no selected tasks declare oracleCheck");
  }
  preflightRepos(oracleTasks, { allowDirty: true, recheck: false });

  const results = [];
  for (const task of oracleTasks) {
    const timeoutMs = timeoutOverride ?? task.timeoutMs;
    const baseRef = task.baseRef ?? "HEAD";
    const targetRef = task.oracleCheck.targetRef;

    let baseFailed = false;
    let targetPassed = false;
    let errorMessage = null;

    try {
      const baseWt = createIsolatedWorktree(task.repo, { baseRef });
      try {
        const vars = taskVars(task, baseWt.path);
        const baseRes = await runOracleCheck(
          {
            ...task.oracleCheck,
            command: renderPrompt(task.oracleCheck.command, vars),
          },
          { repo: baseWt.path, timeoutMs, overlay: true, runQuality: false, isolated: true },
        );
        if (baseRes.overlayError) {
          errorMessage = baseRes.overlayError;
        } else if (baseRes.command?.timedOut) {
          errorMessage = `baseRef oracleCheck command timed out after ${timeoutMs}ms`;
        } else {
          baseFailed = !baseRes.command.passed;
        }
      } finally {
        baseWt.cleanup();
      }

      if (!errorMessage) {
        const targetWt = createIsolatedWorktree(task.repo, { baseRef: targetRef });
        try {
          const vars = taskVars(task, targetWt.path);
          const targetRes = await runOracleCheck(
            {
              ...task.oracleCheck,
              command: renderPrompt(task.oracleCheck.command, vars),
              qualityCommand: task.oracleCheck.qualityCommand
                ? renderPrompt(task.oracleCheck.qualityCommand, vars)
                : undefined,
            },
            { repo: targetWt.path, timeoutMs, overlay: false, runQuality: true, isolated: true },
          );
          targetPassed = targetRes.passed;
        } finally {
          targetWt.cleanup();
        }
      }
    } catch (err) {
      errorMessage = err instanceof Error ? err.message : String(err);
    }

    results.push({
      id: task.id,
      baseRef,
      targetRef,
      baseFailed,
      targetPassed,
      error: errorMessage,
      valid: !errorMessage && baseFailed && targetPassed,
    });
  }

  const columns = ["task", "baseRef", "targetRef", "baseFail", "targetPass", "status"];
  const data = results.map((r) => [
    r.id,
    r.baseRef.slice(0, 12),
    r.targetRef.slice(0, 12),
    String(r.baseFailed),
    String(r.targetPassed),
    r.valid ? "PASS" : "FAIL",
  ]);
  const widths = columns.map((col, i) => Math.max(col.length, ...data.map((line) => line[i].length)));
  const fmt = (cells) => cells.map((cell, i) => cell.padEnd(widths[i])).join("  ");
  console.log(fmt(columns));
  console.log(fmt(widths.map((w) => "-".repeat(w))));
  for (const row of data) console.log(fmt(row));

  const bad = results.filter((r) => !r.valid);
  if (bad.length > 0) {
    const details = bad
      .map((r) => {
        if (r.error) return `${r.id}: ${r.error}`;
        const reasons = [];
        if (!r.baseFailed) reasons.push("passed on baseRef (vacuous)");
        if (!r.targetPassed) reasons.push("failed on targetRef (broken)");
        return `${r.id}: ${reasons.join(", ")}`;
      })
      .join("; ");
    throw new Error(`oracle validation failed (${bad.length}/${results.length}): ${details}`);
  }
}

function formatUnrunCells(cells, state, arm) {
  return cells
    .map(({ task, model }) => `${state}/${model}/${task.id}(arm=${arm})`)
    .join(", ");
}

function authorizationFailure(reason, details, unrunCells, state, arm) {
  const detailBits = [];
  if (details && typeof details === "object") {
    if (details.field) detailBits.push(`field=${details.field}`);
    if (details.authorized !== undefined) detailBits.push(`authorized=${JSON.stringify(details.authorized)}`);
    if (details.requested !== undefined) detailBits.push(`requested=${JSON.stringify(details.requested)}`);
    if (details.missing !== undefined && Array.isArray(details.missing) && details.missing.length > 0) {
      detailBits.push(`missing=${details.missing.join(",")}`);
    }
    if (details.unknown !== undefined && Array.isArray(details.unknown) && details.unknown.length > 0) {
      detailBits.push(`unknown=${details.unknown.join(",")}`);
    }
    if (details.expiresAt) detailBits.push(`expiresAt=${details.expiresAt}`);
    if (details.originalReason) detailBits.push(`originalReason=${details.originalReason}`);
    if (details.status) detailBits.push(`status=${details.status}`);
    if (details.task) detailBits.push(`task=${details.task}`);
  }
  const err = new Error(
    `authorization preflight rejected: ${reason}${detailBits.length > 0 ? ` (${detailBits.join("; ")})` : ""}; unrun cells: ${formatUnrunCells(unrunCells, state, arm)}`,
  );
  err.reason = reason;
  err.details = details;
  err.unrunCells = unrunCells;
  return err;
}

function resolveCommittedResult(entry, resultRoots) {
  if (!entry || typeof entry !== "object" || typeof entry.resultPath !== "string") {
    return { invalid: true };
  }
  let validRoot = false;
  for (const root of resultRoots) {
    const absRoot = path.resolve(root);
    const absResult = path.resolve(absRoot, entry.resultPath);
    const rel = path.relative(absRoot, absResult);
    if (!rel || rel === "." || rel.startsWith("..") || path.isAbsolute(rel)) continue;
    validRoot = true;
    if (fs.existsSync(absResult)) return { absPath: canonicalPath(absResult) };
  }
  return validRoot ? { missing: true } : { invalid: true };
}

function openAuthorizationSession({ args, runtime, paidCells }) {
  const unrunCells = paidCells;
  const now = Date.now();
  const recordPath = path.join(REPO_ROOT, WAVE1_09_RELATIVE_PATH);
  if (!fs.existsSync(recordPath) || !fs.statSync(recordPath).isFile()) {
    throw authorizationFailure("authorization-record-missing", { recordPath }, unrunCells, args.state, runtime.recordArm);
  }
  const markdown = fs.readFileSync(recordPath, "utf8");
  const parsed = parseAuthorizationRecord(markdown, { now });
  if (!parsed.ok) {
    throw authorizationFailure(parsed.reason, parsed.details, unrunCells, args.state, runtime.recordArm);
  }
  const authorization = parsed.authorization;
  const planCells = paidCells.map(({ task, model }) => ({ task: task.id, model }));
  const planResult = validateAuthorizationPlan(
    authorization,
    {
      repoRoot: REPO_ROOT,
      runner: args.runner,
      tasksDir: args.tasksDir,
      outRoot: args.out,
      arm: runtime.recordArm,
      cells: planCells,
    },
    { now },
  );
  if (!planResult.ok) {
    throw authorizationFailure(planResult.reason, planResult.details, unrunCells, args.state, runtime.recordArm);
  }

  const sharedState = resolveAuthorizationSharedState(REPO_ROOT);
  if (!sharedState) {
    throw authorizationFailure(
      "authorization-shared-state-unavailable",
      { repoRoot: REPO_ROOT },
      unrunCells,
      args.state,
      runtime.recordArm,
    );
  }
  const paths = authorizationLedgerPaths(REPO_ROOT, authorization.id);
  const resultRoots = [...new Set([canonicalPath(args.out), canonicalPath(sharedState.resultsRoot)])];
  let release;
  try {
    release = acquireAuthorizationLock(paths);
  } catch (err) {
    if (err && err.reason) {
      throw authorizationFailure(err.reason, err.details, unrunCells, args.state, runtime.recordArm);
    }
    throw err;
  }

  try {
    const ledgerRead = readAuthorizationLedger(paths);
    if (ledgerRead.error) {
      throw authorizationFailure(ledgerRead.error, ledgerRead.details, unrunCells, args.state, runtime.recordArm);
    }
    const scan = scanAuthorizationResultCells({
      resultsRoot: args.out,
      resultsRoots: [sharedState.resultsRoot],
      authorization,
    });
    if (Array.isArray(scan.errors) && scan.errors.length > 0) {
      const first = scan.errors[0];
      throw authorizationFailure(
        "authorization-evidence-unreadable",
        { field: first?.filePath ?? null, error: first?.error ?? null },
        unrunCells,
        args.state,
        runtime.recordArm,
      );
    }
    const prior = resolvePriorExperimentCells({
      authorization,
      resultsRoot: canonicalPath(args.out),
      attributedPaths: scan.attributed.map((entry) => entry.filePath),
      ledger: ledgerRead.exists ? ledgerRead.ledger : null,
    });
    if (!prior.ok) {
      throw authorizationFailure(prior.reason, prior.details, unrunCells, args.state, runtime.recordArm);
    }
    let ledger;
    if (!ledgerRead.exists) {
      if (scan.attributed.length > 0) {
        throw authorizationFailure(
          "ledger-missing-with-results",
          { attributedResults: scan.attributed.length },
          unrunCells,
          args.state,
          runtime.recordArm,
        );
      }
      ledger = {
        version: 1,
        authorizationId: authorization.id,
        recordHash: parsed.recordHash,
        pending: null,
        committed: [],
        usedCells: [],
        lastStop: null,
        ...(prior.usage ? { priorUsage: prior.usage } : {}),
      };
    } else {
      ledger = ledgerRead.ledger;
      if (ledger.authorizationId !== authorization.id || ledger.recordHash !== parsed.recordHash) {
        throw authorizationFailure(
          "authorization-record-changed",
          { authorizationId: authorization.id },
          unrunCells,
          args.state,
          runtime.recordArm,
        );
      }
      if (prior.usage) {
        if (ledger.priorUsage !== undefined && JSON.stringify(ledger.priorUsage) !== JSON.stringify(prior.usage)) {
          throw authorizationFailure(
            "authorization-ledger-invalid",
            { field: "priorUsage" },
            unrunCells,
            args.state,
            runtime.recordArm,
          );
        }
        ledger.priorUsage = prior.usage;
      } else if (ledger.priorUsage !== undefined && ledger.priorUsage !== null) {
        throw authorizationFailure(
          "authorization-ledger-invalid",
          { field: "priorUsage" },
          unrunCells,
          args.state,
          runtime.recordArm,
        );
      }
      const terminal = ledger.terminalStop ?? (ledger.lastStop?.kind === "model-stop" ? ledger.lastStop : null);
      if (terminal) {
        throw authorizationFailure(
          "model-stop-terminal",
          {
            originalReason: terminal.reason ?? null,
            status: terminal.details?.status ?? null,
            task: terminal.cell?.task ?? null,
          },
          unrunCells,
          args.state,
          runtime.recordArm,
        );
      }
      const committedPaths = new Set();
      for (const entry of ledger.committed) {
        const resolved = resolveCommittedResult(entry, resultRoots);
        if (resolved.invalid) {
          throw authorizationFailure(
            "authorization-ledger-invalid",
            { resultPath: entry && typeof entry === "object" ? entry.resultPath : null },
            unrunCells,
            args.state,
            runtime.recordArm,
          );
        }
        if (resolved.missing) {
          throw authorizationFailure(
            "lost-result",
            { resultPath: entry.resultPath, cellKey: entry.cellKey ?? null },
            unrunCells,
            args.state,
            runtime.recordArm,
          );
        }
        committedPaths.add(resolved.absPath);
      }
      for (const cellEntry of scan.attributed) {
        const absFile = canonicalPath(cellEntry.filePath);
        if (!committedPaths.has(absFile)) {
          throw authorizationFailure(
            "result-not-in-ledger",
            { resultPath: path.relative(path.resolve(args.out), absFile) },
            unrunCells,
            args.state,
            runtime.recordArm,
          );
        }
      }
    }

    const priorPathSet = new Set(prior.cells.map((cell) => cell.absPath));
    const remainingLegacy = scan.unattributed.filter(
      (legacy) => !priorPathSet.has(canonicalPath(legacy.filePath)),
    );
    const usedSet = new Set(Array.isArray(ledger.usedCells) ? ledger.usedCells : []);
    for (const entry of ledger.committed) {
      if (entry && typeof entry.cellKey === "string") usedSet.add(entry.cellKey);
    }
    for (const legacy of remainingLegacy) {
      usedSet.add(
        authorizationCellKey({
          runner: legacy.record.protocol.runner,
          arm: legacy.record.protocol.arm,
          model: legacy.record.protocol.model,
          task: legacy.record.cell.task,
        }),
      );
    }
    for (const { task, model } of paidCells) {
      const cellKey = authorizationCellKey({
        runner: args.runner,
        arm: runtime.recordArm,
        model,
        task: task.id,
      });
      if (usedSet.has(cellKey)) {
        throw authorizationFailure(
          "authorization-replay-not-authorized",
          { task: task.id, model, arm: runtime.recordArm },
          unrunCells,
          args.state,
          runtime.recordArm,
        );
      }
      const outFile = path.join(args.out, args.state, modelSlug(model), `${task.id}.json`);
      if (fs.existsSync(outFile)) {
        throw authorizationFailure(
          "authorization-result-overwrite-not-authorized",
          { task: task.id, model, state: args.state },
          unrunCells,
          args.state,
          runtime.recordArm,
        );
      }
    }
    if (usedSet.size + paidCells.length > authorization.maxCells) {
      throw authorizationFailure(
        "authorization-cell-limit-exceeded",
        {
          usedCells: usedSet.size,
          requestedCells: paidCells.length,
          maxCells: authorization.maxCells,
        },
        unrunCells,
        args.state,
        runtime.recordArm,
      );
    }
    return {
      authorization,
      recordHash: parsed.recordHash,
      paths,
      ledger,
      release,
      legacyCells: remainingLegacy,
      priorCells: prior.cells,
      priorUsage: prior.usage,
      resultRoots,
    };
  } catch (err) {
    release();
    throw err;
  }
}

function checkAuthorizationBudget(session, { state, runtime, task, model, now = Date.now() }) {
  const { authorization, ledger, resultRoots, legacyCells, priorUsage } = session;
  const terminal = ledger.terminalStop ?? (ledger.lastStop?.kind === "model-stop" ? ledger.lastStop : null);
  if (terminal) {
    return {
      ok: false,
      reason: "model-stop-terminal",
      details: { originalReason: terminal.reason ?? null, status: terminal.details?.status ?? null },
    };
  }
  const expiresAtMs = Date.parse(authorization.expiresAt);
  if (!Number.isFinite(expiresAtMs) || expiresAtMs <= now) {
    return { ok: false, reason: "authorization-expired", details: { expiresAt: authorization.expiresAt } };
  }
  for (const entry of ledger.committed) {
    const resolved = resolveCommittedResult(entry, resultRoots);
    if (resolved.invalid) {
      return { ok: false, reason: "authorization-ledger-invalid", details: {} };
    }
    if (resolved.missing) {
      return { ok: false, reason: "lost-result", details: { resultPath: entry.resultPath } };
    }
  }
  let knownTokens = 0;
  const unknownReasons = [];
  for (const entry of ledger.committed) {
    const usage = entry.usage && typeof entry.usage === "object" ? entry.usage : null;
    if (!usage || usage.known !== true || typeof usage.totalTokens !== "number" || !Number.isFinite(usage.totalTokens) || usage.totalTokens < 0) {
      const reasons = Array.isArray(usage?.unknownReasons) && usage.unknownReasons.length > 0 ? usage.unknownReasons : ["usage-unknown"];
      for (const reason of reasons) unknownReasons.push(String(reason));
    } else {
      knownTokens += usage.totalTokens;
    }
  }
  let observedLegacyTokens = 0;
  for (const legacy of legacyCells) {
    const signal = totalUsageSignal(legacy.record);
    const observed = legacy.record?.metrics?.tokens;
    if (typeof observed === "number" && Number.isFinite(observed) && observed >= 0) {
      observedLegacyTokens += observed;
    }
    if (!signal.known) {
      const reasons = Array.isArray(signal.unknownReasons) && signal.unknownReasons.length > 0 ? signal.unknownReasons : ["usage-unknown"];
      for (const reason of reasons) unknownReasons.push(String(reason));
    } else {
      knownTokens += signal.totalTokens;
    }
  }
  const reservationTokens = authorization.budget.perCellReservationTokens;
  const softTargetTokens = authorization.budget.softTargetTokens;
  const uniqueUnknown = [...new Set(unknownReasons)];
  const pendingTokens = ledger.pending
    ? typeof ledger.pending.reservationTokens === "number" && Number.isFinite(ledger.pending.reservationTokens)
      ? ledger.pending.reservationTokens
      : null
    : 0;
  if (ledger.pending) {
    return {
      ok: false,
      reason: "pending-reservation-unresolved",
      details: {
        knownTokens,
        observedLegacyTokens,
        priorUsage: priorUsage ?? null,
        unknownReasons: uniqueUnknown,
        pendingReservationTokens: pendingTokens,
        pendingCell: ledger.pending.cellKey ?? null,
        reservationTokens,
        softTargetTokens,
      },
    };
  }
  if (uniqueUnknown.length > 0) {
    return {
      ok: false,
      reason: "usage-unknown",
      details: {
        knownTokens,
        observedLegacyTokens,
        priorUsage: priorUsage ?? null,
        unknownReasons: uniqueUnknown,
        pendingReservationTokens: pendingTokens,
        reservationTokens,
        softTargetTokens,
      },
    };
  }
  if (knownTokens >= softTargetTokens) {
    return {
      ok: false,
      reason: "budget-exhausted",
      details: {
        knownTokens,
        priorUsage: priorUsage ?? null,
        pendingReservationTokens: 0,
        reservationTokens,
        softTargetTokens,
        remainingTokens: softTargetTokens - knownTokens,
      },
    };
  }
  if (knownTokens + reservationTokens > softTargetTokens) {
    return {
      ok: false,
      reason: "reservation-exceeds-soft-target",
      details: {
        knownTokens,
        priorUsage: priorUsage ?? null,
        pendingReservationTokens: 0,
        reservationTokens,
        softTargetTokens,
        remainingTokens: softTargetTokens - knownTokens,
      },
    };
  }
  const cellKey = authorizationCellKey({
    runner: authorization.scope.runner,
    arm: runtime.recordArm,
    model,
    task: task.id,
  });
  return {
    ok: true,
    cellKey,
    reservationTokens,
    cumulativeBeforeTokens: knownTokens,
    knownTokens,
  };
}

function buildStopCells(unrunCells, { state, runtime, runner }) {
  return unrunCells.map(({ task, model }) => ({
    state,
    model,
    task: task.id,
    arm: runtime.recordArm,
    cellKey: authorizationCellKey({ runner, arm: runtime.recordArm, model, task: task.id }),
  }));
}

function writeModelStop(session, stop, { outRoot, state }) {
  session.ledger.lastStop = stop;
  session.ledger.terminalStop = stop;
  writeAuthorizationLedger(session.paths, session.ledger);
  const stateDir = path.join(outRoot, state);
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(path.join(stateDir, "model-stop.json"), `${JSON.stringify(stop, null, 2)}\n`);
}

function recordModelStop(session, { outRoot, state, reason, details, unrunCells, runtime, cell = null }) {
  const auth = session.authorization;
  const runner = auth.scope.runner;
  const cells = buildStopCells(unrunCells, { state, runtime, runner });
  const stop = {
    schemaVersion: 1,
    kind: "model-stop",
    authorizationId: auth.id,
    state,
    stoppedAt: new Date().toISOString(),
    reason,
    details: details ?? {},
    unrunCells: cells,
    cell: cell
      ? {
          state,
          model: cell.model,
          task: cell.task.id,
          arm: runtime.recordArm,
          cellKey: authorizationCellKey({ runner, arm: runtime.recordArm, model: cell.model, task: cell.task.id }),
        }
      : null,
  };
  writeModelStop(session, stop, { outRoot, state });
  return stop;
}

function modelIdentityMatchesAuthorizedParent(expectedModel, identity) {
  if (typeof expectedModel !== "string" || !expectedModel.trim()) return false;
  if (typeof identity !== "string" || !identity.trim()) return false;
  const expected = expectedModel.trim();
  const actual = identity.trim();
  if (expected.includes("/")) return actual === expected;
  const slash = actual.indexOf("/");
  return expected === (slash === -1 ? actual : actual.slice(slash + 1));
}

function wrongModelStopForRecord(record, authorization = null) {
  if (!record || record.runner !== "pi") return null;
  const expectedParentModel =
    typeof record.cell?.model === "string" ? record.cell.model : record.protocol?.model ?? null;
  const expectedWorkerModel =
    authorization && typeof authorization.workerModel === "string" ? authorization.workerModel : null;
  const models = record.accounting && typeof record.accounting === "object" ? record.accounting.models : null;
  const detailDefaults = { expectedParentModel, expectedWorkerModel };
  if (!models || typeof models !== "object") {
    return {
      reason: "model-parity-unknown",
      details: {
        ...detailDefaults,
        status: "missing-accounting",
        verified: false,
        mismatchFlags: ["legacy-missing-accounting"],
        protocolModel: record.protocol?.model ?? null,
      },
    };
  }
  const flags = Array.isArray(models.mismatchFlags) ? models.mismatchFlags.map(String) : [];
  const flagSet = new Set(flags);
  const accounting = record.accounting;
  const workers = Array.isArray(accounting.workers)
    ? accounting.workers.filter((entry) => entry && typeof entry === "object")
    : [];
  const listedWorkerIdentities = Array.isArray(models.workerIdentities) ? models.workerIdentities : [];
  let unknown = false;
  let mismatch = false;

  const missingFlags = [
    "parent-model-missing",
    "parent-model-mixed",
    "worker-session-missing",
    "worker-malformed",
    "worker-model-missing",
    "capture-incomplete",
    "worker-count-mismatch",
  ];
  for (const flag of missingFlags) {
    if (flagSet.has(flag)) unknown = true;
  }
  for (const flag of ["worker-model-mixed", "mixed-worker-models", "protocol-vs-parent-mismatch"]) {
    if (flagSet.has(flag)) mismatch = true;
  }
  const recognizedFlags = new Set([
    ...missingFlags,
    "worker-model-mixed",
    "mixed-worker-models",
    "protocol-vs-parent-mismatch",
    "worker-vs-parent-mismatch",
    "protocol-vs-worker-mismatch",
    "usage-unknown",
  ]);
  if (flags.some((flag) => !recognizedFlags.has(flag))) unknown = true;
  if (accounting.captureComplete === false) unknown = true;

  const parentIdentity =
    typeof models.parentIdentity === "string" && models.parentIdentity.length > 0
      ? models.parentIdentity
      : null;
  if (!parentIdentity) {
    unknown = true;
  } else if (!modelIdentityMatchesAuthorizedParent(expectedParentModel, parentIdentity)) {
    mismatch = true;
  }
  if (models.protocolMatch === false) mismatch = true;

  if (workers.length !== listedWorkerIdentities.length) unknown = true;
  for (let index = 0; index < workers.length; index++) {
    const worker = workers[index];
    const identity = listedWorkerIdentities[index];
    const workerIdentities = Array.isArray(worker.identities)
      ? worker.identities.filter((value) => typeof value === "string" && value.trim())
      : [];
    if (
      worker.missingSession === true ||
      worker.source === "missing" ||
      worker.malformed === true ||
      worker.truncated === true ||
      worker.unreadable === true ||
      typeof identity !== "string" ||
      identity.length === 0
    ) {
      unknown = true;
      continue;
    }
    if (worker.mixed === true || worker.mixedModel === true || workerIdentities.length > 1) {
      mismatch = true;
      continue;
    }
    const expectedIdentity = expectedWorkerModel ?? parentIdentity;
    if (expectedIdentity && identity !== expectedIdentity) mismatch = true;
  }

  if (!unknown && !mismatch) return null;
  return {
    reason: mismatch ? "worker-model-mismatch" : "model-parity-unknown",
    details: {
      ...detailDefaults,
      status: models.status ?? "unknown",
      verified: models.verified === true,
      parentIdentity,
      workerIdentities: listedWorkerIdentities,
      protocolModel: models.protocolModel ?? record.protocol?.model ?? null,
      protocolMatch: models.protocolMatch ?? null,
      mismatchFlags: flags,
      reasons: Array.isArray(models.reasons) ? models.reasons : flags,
    },
  };
}

function recordBudgetStop(session, { outRoot, state, reason, details, unrunCells, runtime }) {
  const auth = session.authorization;
  const runner = auth.scope.runner;
  const cells = buildStopCells(unrunCells, { state, runtime, runner });
  const stop = {
    schemaVersion: 1,
    kind: "budget-stop",
    authorizationId: auth.id,
    state,
    stoppedAt: new Date().toISOString(),
    reason,
    details: details ?? {},
    unrunCells: cells,
  };
  session.ledger.lastStop = stop;
  writeAuthorizationLedger(session.paths, session.ledger);
  const stateDir = path.join(outRoot, state);
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(path.join(stateDir, "budget-stop.json"), `${JSON.stringify(stop, null, 2)}\n`);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(usage());
    return;
  }
  if (args.list) {
    // The catalogue view: the effective repo (so `--repo` shows up here), and
    // nothing touched on disk, so this prints before any fixture exists.
    for (const task of resolveTaskRepos(loadTasks(args.tasksDir), { repoOverride: args.repo })) {
      console.log(`${task.id}\t${task.repo}\t${task.timeoutMs} ms\t${task.category ?? "-"}\t${task.snapshotTreeHash ?? "-"}`);
    }
    console.log(`arms\t${BENCH_ARMS.join(", ")}`);
    console.log(`candidate\t${CANDIDATE_ENV}=1 (opt-in, reversible; harness arm only)`);
    console.log(`models\t${normalizeModels(args.models, args.runner).join(", ")}`);
    return;
  }
  if (args.validateOracles) {
    if (args.timeout !== undefined && (!Number.isFinite(args.timeout) || args.timeout < 0)) {
      throw new Error("--timeout must be a non-negative number of milliseconds (0 disables timeout)");
    }
    const tasks = resolveTaskRepos(selectTasks(loadTasks(args.tasksDir), args.tasks), {
      repoOverride: args.repo,
    });
    ensureTaskFixtures(tasks, { repoOverride: args.repo });
    await validateOracles(tasks, { timeoutOverride: args.timeout });
    return;
  }
  if (!args.state) throw new Error("--state <label> is required (e.g. baseline, changed, smoke, ablation-off)");
  if (!STATE_LABEL_RE.test(args.state)) {
    throw new Error(`--state must match ${STATE_LABEL_RE} (e.g. baseline, changed, smoke, ablation-off), got "${args.state}"`);
  }
  if (args.recheck && args.force) {
    throw new Error("--recheck is offline-only and cannot be combined with --force (no model run)");
  }
  if (args.workerModel !== undefined && !isFullModelIdentity(args.workerModel)) {
    throw new Error(
      `invalid --worker-model ${JSON.stringify(args.workerModel)}: expected a full provider/model identity`,
    );
  }

  if (args.timeout !== undefined && (!Number.isFinite(args.timeout) || args.timeout < 0)) {
    throw new Error("--timeout must be a non-negative number of milliseconds (0 disables timeout)");
  }
  const models = normalizeModels(args.models, args.runner);
  if (models.length === 0) {
    throw new Error("--models is required for model runs; pass comma-separated model IDs (for example, provider/model)");
  }
  for (const model of models) {
    safeModelStateDir(args.out, args.state, model);
  }
  const tasks = resolveTaskRepos(selectTasks(loadTasks(args.tasksDir), args.tasks), {
    repoOverride: args.repo,
  });
  ensureTaskFixtures(tasks, { repoOverride: args.repo });
  // Cells first, preflight second: the skip decision needs no repo access, and
  // it decides which repos are even in scope. A cell whose result already
  // exists (and is not forced or rechecked) is skipped, so its task's repo is
  // never used and must not refuse the invocation. A cell that will run keeps
  // its repo in scope, and the whole preflight still happens before any cell
  // starts, so a bad workspace is never discovered mid-grid.
  const scope = { out: args.out, state: args.state, force: Boolean(args.force), recheck: Boolean(args.recheck) };
  preflightRepos(
    tasks.filter((task) => models.some((model) => cellWillRun(task, model, scope))),
    { allowDirty: Boolean(args.allowDirty), recheck: Boolean(args.recheck) },
  );
  const runtime = resolveArmRuntime(args);
  const cells = tasks.flatMap((task) => models.map((model) => ({ task, model })));

  if (args.dryRun) {
    let skipped = 0;
    const revision = harnessRevision();
    const configLabel = cliConfigSummary(runtime.config);
    const routeFailures = [];
    for (const { task, model } of cells) {
      const willRun = cellWillRun(task, model, scope);
      if (!willRun) skipped += 1;
      const route = checkCellRouting({
        task,
        model,
        state: args.state,
        args,
        runtime,
        expectedWorkerModel: args.workerModel ?? null,
      });
      const routeBits = [`route=${route.status}`];
      if (route.expectedWorkerModel) routeBits.push(`workerModel=${route.expectedWorkerModel}`);
      if (route.status === "mismatch") routeBits.push(`routeRoles=${route.mismatchedRoles.map((role) => role.role).join(",")}`);
      if (route.status === "unknown" && route.reason) routeBits.push(`routeReason=${route.reason}`);
      if (willRun && !route.ok) routeFailures.push({ task, model, route });
      console.log(
        `${args.state}\t${modelSlug(model)}\t${task.id}\t${task.repo}\tarm=${runtime.recordArm}\tconfig=${configLabel}\tsnapshot=${task.snapshotTreeHash ?? "-"}\trevision=${revision.commit ?? "-"}\t${routeBits.join("\t")}${willRun ? "" : "\tskip (exists; --force to rerun)"}`,
      );
    }
    console.log(`${cells.length} cell(s)${skipped > 0 ? `, ${skipped} skipped (stored results; --force to rerun)` : ""}`);
    if (routeFailures.length > 0) {
      const rendered = routeFailures
        .map(({ task, model, route }) => `${task.id}(${model}): ${route.reason}${formatRouteFailureDetails(route) ? ` [${formatRouteFailureDetails(route)}]` : ""}`)
        .join(", ");
      throw new Error(
        `worker route preflight rejected: ${rendered}; unrun cells: ${formatUnrunCells(routeFailures, args.state, runtime.recordArm)}`,
      );
    }
    return;
  }

  if (args.recheck) {
    const missingResults = [];
    for (const { task, model } of cells) {
      const outFile = path.join(safeModelStateDir(args.out, args.state, model), `${task.id}.json`);
      if (!fs.existsSync(outFile)) missingResults.push({ task: task.id, model, outFile });
    }
    if (missingResults.length > 0) {
      const rendered = missingResults
        .map(({ task, model, outFile }) => `${args.state}/${model}/${task} (${outFile})`)
        .join(", ");
      throw new Error(
        `--recheck is offline-only and requires an existing result file for every cell; missing: ${rendered}`,
      );
    }
  }
  const isPaidCell = ({ task, model }) => !args.recheck && cellWillRun(task, model, scope);
  const paidCells = cells.filter(isPaidCell);
  const authSession = paidCells.length > 0 ? openAuthorizationSession({ args, runtime, paidCells }) : null;
  let stopped = false;
  const rows = [];
  try {
    if (args.workerModel !== undefined && !args.dryRun) {
      throw new Error(
        "--worker-model is dry-run only and cannot authorize a live run; set workerModel in the structured authorization record",
      );
    }
    if (authSession) {
      const routeFailures = [];
      for (const cell of paidCells) {
        const route = checkCellRouting({
          task: cell.task,
          model: cell.model,
          state: args.state,
          args,
          runtime,
          expectedWorkerModel: authSession.authorization.workerModel ?? null,
        });
        if (!route.ok) routeFailures.push({ ...cell, route });
      }
      if (routeFailures.length > 0) {
        const first = routeFailures[0];
        const details = {
          reason: first.route.reason,
          status: first.route.status,
          task: first.task.id,
          model: first.model,
          expectedWorkerModel: authSession.authorization.workerModel ?? null,
          failures: routeFailures.map(({ task, model, route }) => ({
            task: task.id,
            model,
            reason: route.reason,
            status: route.status,
            mismatchedRoles: (route.mismatchedRoles ?? []).map((role) => role.role),
            unknownRoles: (route.unknownRoles ?? []).map((role) => role.role),
          })),
        };
        recordModelStop(authSession, {
          outRoot: args.out,
          state: args.state,
          reason: first.route.reason,
          details,
          unrunCells: paidCells,
          runtime,
          cell: { task: first.task, model: first.model },
        });
        const rendered = routeFailures
          .map(({ task, model, route }) => `${task.id}(${model}): ${route.reason}${formatRouteFailureDetails(route) ? ` [${formatRouteFailureDetails(route)}]` : ""}`)
          .join(", ");
        console.error(
          `bench: worker route preflight rejected: ${rendered}; unrun cells: ${formatUnrunCells(paidCells, args.state, runtime.recordArm)}`,
        );
        process.exitCode = 1;
        stopped = true;
      }
    }
    for (let index = 0; index < cells.length && !stopped; index++) {
      const { task, model } = cells[index];
      const willRun = cellWillRun(task, model, scope);
      const paid = !args.recheck && willRun;
      let budgetContext = null;
      if (paid && authSession) {
        const remaining = cells.slice(index).filter(isPaidCell);
        const check = checkAuthorizationBudget(authSession, { state: args.state, runtime, task, model });
        if (!check.ok) {
          recordBudgetStop(authSession, {
            outRoot: args.out,
            state: args.state,
            reason: check.reason,
            details: check.details,
            unrunCells: remaining,
            runtime,
          });
          console.error(
            `bench: budget stop: ${check.reason}; unrun cells: ${formatUnrunCells(remaining, args.state, runtime.recordArm)}`,
          );
          process.exitCode = 1;
          stopped = true;
          break;
        }
        authSession.ledger.pending = {
          cellKey: check.cellKey,
          state: args.state,
          model,
          task: task.id,
          arm: runtime.recordArm,
          reservationTokens: check.reservationTokens,
          startedAt: new Date().toISOString(),
          pid: process.pid,
        };
        writeAuthorizationLedger(authSession.paths, authSession.ledger);
        budgetContext = {
          authorizationId: authSession.authorization.id,
          reservationTokens: check.reservationTokens,
          cumulativeBeforeTokens: check.cumulativeBeforeTokens,
          softTargetTokens: authSession.authorization.budget.softTargetTokens,
        };
      }
      process.stdout.write(`${args.state} ${modelSlug(model)} ${task.id} ... `);
      try {
        const result = await runCell({
          task,
          model,
          state: args.state,
          arm: runtime.recordArm,
          runnerArm: runtime.runnerArm,
          guidance: runtime.guidance,
          candidate: runtime.candidate,
          runner: args.runner,
          outRoot: args.out,
          force: Boolean(args.force),
          allowDirty: Boolean(args.allowDirty),
          timeoutOverride: args.timeout,
          recheck: Boolean(args.recheck),
          envOverrides: runtime.envOverrides,
          symlinkVenv: Boolean(args.symlinkVenv),
          budgetContext,
        });
        if (paid && authSession) {
          if (result.skipped) {
            authSession.ledger.pending = null;
            writeAuthorizationLedger(authSession.paths, authSession.ledger);
          } else if (!result.rechecked) {
            const { record } = result;
            const usage = totalUsageSignal(record);
            const cellKey = authorizationCellKey({
              runner: record.runner,
              arm: record.arm,
              model: record.cell.model,
              task: record.cell.task,
            });
            authSession.ledger.pending = null;
            authSession.ledger.committed.push({
              cellKey,
              state: record.cell.state,
              model: record.cell.model,
              task: record.cell.task,
              arm: record.arm,
              runner: record.runner,
              resultPath: path.relative(args.out, result.outFile),
              usage,
              overrun: record.budget?.overrun ?? null,
              startedAt: record.startedAt,
              completedAt: new Date().toISOString(),
            });
            if (!authSession.ledger.usedCells.includes(cellKey)) {
              authSession.ledger.usedCells.push(cellKey);
            }
            writeAuthorizationLedger(authSession.paths, authSession.ledger);
          }
        }
        if (result.rechecked) {
          console.log(`recheck (${result.record.check.passed ? "pass" : "FAIL"}${result.record.suite ? `, suite ${result.record.suite.passed}/${result.record.suite.failed}` : ""})`);
          rows.push({ task: task.id, model, ...result.record });
          continue;
        }
        if (result.skipped) {
          console.log(`skip (exists; --force to rerun)`);
          continue;
        }
        const { record } = result;
        rows.push({ task: task.id, model, ...record });
        console.log(
          `${(record.wallMs / 1000).toFixed(1)} s, ${record.metrics.toolCallCount} calls, ${record.metrics.tokens} tok, ${record.overallPassed ? "pass" : "CHECK FAILED"}`,
        );
        if (paid && authSession) {
          const wrongModel = wrongModelStopForRecord(record, authSession.authorization);
          if (wrongModel) {
            const unrun = cells.slice(index + 1).filter(isPaidCell);
            recordModelStop(authSession, {
              outRoot: args.out,
              state: args.state,
              reason: wrongModel.reason,
              details: wrongModel.details,
              unrunCells: unrun,
              runtime,
              cell: { task, model },
            });
            console.error(
              `bench: model stop: ${wrongModel.reason} (${task.id}, ${model}); unrun cells: ${unrun.length > 0 ? formatUnrunCells(unrun, args.state, runtime.recordArm) : "none"}`,
            );
            process.exitCode = 1;
            stopped = true;
            break;
          }
        }
      } catch (err) {
        console.log("ERROR");
        throw err;
      }
    }
    if (!stopped) {
      console.log("");
      printTable(rows);
    }
  } finally {
    if (authSession && typeof authSession.release === "function") authSession.release();
  }
}

main().catch((err) => {
  console.error(`bench: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
});
