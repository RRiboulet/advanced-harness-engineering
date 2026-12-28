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
} from "./lib/events.mjs";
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

async function runCheck(check, { repo, timeoutMs, redact = (text) => text }) {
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

  const result = await runProcess("bash", ["-lc", check.command], {
    cwd: repo,
    timeoutMs: verifyCmdTimeout(timeoutMs),
    env: process.env,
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

async function runOracleCheck(oracleCheck, { repo, timeoutMs, overlay = true, runQuality = true, redact = (text) => text }) {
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
  const cmdRes = await runProcess("bash", ["-lc", oracleCheck.command], {
    cwd: repo,
    timeoutMs: cmdTimeout,
    env: process.env,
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
    const qRes = await runProcess("bash", ["-lc", oracleCheck.qualityCommand], {
      cwd: repo,
      timeoutMs: cmdTimeout,
      env: process.env,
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

async function runCell({ task, model, state, arm = "harness", runnerArm = "harness", guidance = "warn", candidate = false, runner = "pi", outRoot, force, allowDirty, timeoutOverride, recheck, envOverrides, symlinkVenv }) {
  const runnerObj = getRunner(runner);
  const redact = (text) => redactSecretValues(text, envOverrides);
  const stateDir = safeModelStateDir(outRoot, state, model);
  const outFile = path.join(stateDir, `${task.id}.json`);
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
    const tmp = `${outFile}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, `${JSON.stringify(existing, null, 2)}\n`);
    fs.renameSync(tmp, outFile);
    return { rechecked: true, outFile, record: existing };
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

    const check = await runCheck({ ...(resolvedCheck ?? {}), answer: summary.finalAnswer }, { repo: runCwd, timeoutMs, redact });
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
            { repo: runCwd, timeoutMs, overlay: true, runQuality: true, redact },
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
    if (runner === "pi") {
      const parentSessionId = extractSessionIdFromDir(sessionDir);
      const subagentUsage = aggregateSubagentUsageAcrossDirs(
        parentSessionId,
        candidateAgentDirs(agentDir, envOverrides),
        sessionDir,
      );
      applySubagentUsage(metrics, subagentUsage);
    } else {
      metrics.parentTokens = summary.tokens;
      metrics.subagentTokens = 0;
      metrics.parentCost = summary.cost;
      metrics.subagentCost = 0;
      metrics.subagentSessionCount = 0;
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

    fs.mkdirSync(stateDir, { recursive: true });
    const tmpFile = `${outFile}.tmp-${process.pid}`;
    fs.writeFileSync(tmpFile, `${JSON.stringify(record, null, 2)}\n`);
    fs.renameSync(tmpFile, outFile);
    return { skipped: false, outFile, record };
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
          { repo: baseWt.path, timeoutMs, overlay: true, runQuality: false },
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
            { repo: targetWt.path, timeoutMs, overlay: false, runQuality: true },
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
    for (const { task, model } of cells) {
      const willRun = cellWillRun(task, model, scope);
      if (!willRun) skipped += 1;
      console.log(
        `${args.state}\t${modelSlug(model)}\t${task.id}\t${task.repo}\tarm=${runtime.recordArm}\tconfig=${configLabel}\tsnapshot=${task.snapshotTreeHash ?? "-"}\trevision=${revision.commit ?? "-"}${willRun ? "" : "\tskip (exists; --force to rerun)"}`,
      );
    }
    console.log(`${cells.length} cell(s)${skipped > 0 ? `, ${skipped} skipped (stored results; --force to rerun)` : ""}`);
    return;
  }

  const rows = [];
  for (const { task, model } of cells) {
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
      });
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
    } catch (err) {
      console.log("ERROR");
      throw err;
    }
  }
  console.log("");
  printTable(rows);
}

main().catch((err) => {
  console.error(`bench: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
});
