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
  collectCaseResults,
  evaluateCaseOutcomes,
  manifestSummary,
  unavailableCaseResults,
} from "./lib/case-results.mjs";
import {
  attachEvidenceEnvelope,
  candidateBindingsFromIdentity,
  readEvidenceEnvelope,
} from "./lib/evidence-envelope.mjs";
import {
  SKILLS_ONLY_ARM,
  SKILLS_ONLY_LIVE_STATUS,
  buildSkillsOnlyEvidence,
  isSkillsOnlyArm,
  loadFrozenSkillsManifest,
  validateSkillsOnlyArmSelection,
} from "./lib/skills-only.mjs";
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
import { assertIsolationAvailable, prepareIsolation } from "./lib/isolation.mjs";
import { candidateDigest } from "./lib/final-review.mjs";
import { isProtectedStore } from "./lib/protected-storage.mjs";
import {
  classifyRunnerExecution,
  evaluateCellAcceptance,
  evaluateCellOutcome,
  runnerStatusFromRecord,
} from "./lib/acceptance.mjs";
import {
  evaluateWorkerRouting,
  formatRouteFailureDetails,
  resolveIsolatedAgentDirReadOnly,
} from "./lib/routing.mjs";
import {
  pauseStubPlan,
  resumeStubPlan,
  startStubPlan,
  StubControlError,
} from "./lib/run-control.mjs";

const BENCH_DIR = import.meta.dirname;
const DEFAULT_TASKS_DIR = path.join(BENCH_DIR, "tasks");
const DEFAULT_OUT = path.join(BENCH_DIR, "results");
const STDOUT_CAP = 40 * 1024 * 1024;
const SECRET_KEY_RE = /KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|AUTH/i;
const STATE_LABEL_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const CANDIDATE_ENV = "PI_HARNESS_ADAPTIVE";
const ISOLATED_REVIEW_ISOLATION = "bwrap-v1";
const ISOLATED_WORKFLOW_PROTOCOL = "bwrap-workflow-v1";
const FRESH_ONLY_EXCLUDED_TOOLS = Object.freeze(["subagent_resume"]);
const DELEGATION_CONFIG_ENV = "PI_ORCHESTRATOR_DELEGATION_CONFIG";
const ISOLATED_REVIEW_ENV_KEYS = new Set([DELEGATION_CONFIG_ENV]);
const BENCH_ARMS = ["vanilla", "current-warn", "candidate"];
const ARM_DEFINITIONS = Object.freeze({
  vanilla: Object.freeze({ recordArm: "vanilla", runnerArm: "vanilla", guidance: "none", candidate: false }),
  harness: Object.freeze({ recordArm: "harness", runnerArm: "harness", guidance: "warn", candidate: false }),
  "current-warn": Object.freeze({ recordArm: "current-warn", runnerArm: "harness", guidance: "warn", candidate: false }),
  warn: Object.freeze({ recordArm: "current-warn", runnerArm: "harness", guidance: "warn", candidate: false }),
  candidate: Object.freeze({ recordArm: "candidate", runnerArm: "harness", guidance: "adaptive", candidate: true }),
  "skills-only": Object.freeze({ recordArm: SKILLS_ONLY_ARM, runnerArm: SKILLS_ONLY_ARM, guidance: "none", candidate: false }),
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

function graderCheckSha256(task, resolvedCheck) {
  return task.caseManifest
    ? sha256(JSON.stringify({ manifest: task.caseManifest }))
    : sha256(JSON.stringify(checkMaterial(resolvedCheck)));
}

function usage() {
  return `usage: node tools/bench/run.mjs --state <label> [options]

  --tasks <all|id,id>     task ids, default all
  --tasks-dir <dir>       task directory, default tools/bench/tasks
  --models <ids>          required for model runs; comma-separated model IDs
                          (use provider/model to disambiguate)
  --state <label>         required; names the harness state (e.g. baseline, changed,
                          smoke, ablation-off; must match /^[A-Za-z0-9][A-Za-z0-9._-]*$/)
  --arm <vanilla|harness|current-warn|candidate|skills-only>
                          benchmark arm, default harness (current warn). "vanilla" applies
                          runner-specific isolation flags: pi: --no-extensions --no-skills
                          --no-mcp; claude: --disable-slash-commands --strict-mcp-config;
                          copilot: --disable-builtin-mcps. "candidate" is the opt-in
                          adaptive harness arm (PI_HARNESS_ADAPTIVE=1, reversible config);
                          harness/current-warn keep the default warn guidance. "skills-only"
                          is an explicit opt-in restricted arm requiring --isolated, runner pi
                          and a read-only frozen synthetic manifest (--skills-manifest); live
                          activation stays disabled until owner approval.
  --skills-manifest <dir> read-only frozen synthetic skills manifest source for --arm skills-only
  --vanilla               shorthand for --arm vanilla
  --candidate             shorthand for --arm candidate (harness + PI_HARNESS_ADAPTIVE=1 only)
  --runner <pi|claude|copilot>
                          CLI runner to invoke, default pi
  --repo <path>           run every task in this workspace instead of each task's
                          own "repo" (resolved against your cwd); --repo wins
  --out <dir>             result root, default tools/bench/results
  --timeout <ms>          override every task's timeout (0 disables model and
                          check/oracle execution deadlines)
  --env <KEY=VAL>         set env var on spawned pi process (repeatable; prefer --env-file for secrets)
  --env-file <path>       load KEY=VAL env overrides from file (avoids process-list secret exposure)
  --symlink-venv          opt-in to symlinking source .venv into isolated worktrees
  --isolated              opt-in pi-only bubblewrap sandbox for built-in isolatedWorktree command tasks;
                          records bwrap-workflow-v1 and candidate integrity digests without finalReview
  --fresh-only            requires --isolated; excludes Pi tool subagent_resume, records
                          protocol.permissions.excludedTools, and refuses --force or existing
                          result/session/worker state (no worker resume or retry)
  --isolated-review       compatibility only for offline/manual dry-run; never spawns cells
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

Offline synthetic run control (benchctl-07/08; temp state only, no live calls):
  --stub-plan <file>      run an explicit frozen synthetic stub plan (data-only outcomes)
  --stub-state-dir <dir>  dedicated temporary synthetic state directory (never live results/ledgers)
  --plan-id <id>          stub plan id (must match the plan file when supplied)
  --pause-after-task <id> freeze a pause request after completing that task group
  --continuation-scope <file> explicit scope for resume (only unrun cells)
  pause <plan-id> [--pause-after-task <task-id>] --stub-state-dir <dir>
  resume <plan-id> --continuation-scope <file> --stub-state-dir <dir>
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

const SECRET_LIKE_MARKER_RE = /(?:(?<![A-Za-z0-9_])|(?<=\\[nrt]))(?:(sk-)|(gh[pousr]_)|(xox[baprs]-)|(Bearer)((?:[ \t\r\n]|\\[nrt])+)|((?:api[_-]?key|access[_-]?token|secret|password|credential|authorization)(?:[ \t\r\n]|\\[nrt])*[=:](?:[ \t\r\n]|\\[nrt])*["']?))/gi;
const SECRET_LIKE_MARKER_AT_RE = new RegExp(SECRET_LIKE_MARKER_RE.source, "iy");
const SECRET_TOKEN_CHAR_RE = /[A-Za-z0-9._~+\/=-]/;

function isSecretMarkerAt(text, pos) {
  SECRET_LIKE_MARKER_AT_RE.lastIndex = pos;
  const match = SECRET_LIKE_MARKER_AT_RE.exec(text);
  return Boolean(match && match.index === pos);
}

function isPlainProseLineAt(text, pos) {
  let k = pos;
  while (k < text.length && /[A-Za-z]/.test(text[k])) k++;
  if (k === pos || k >= text.length || !/[ \t]/.test(text[k])) return false;
  while (k < text.length && /[ \t]/.test(text[k])) k++;
  return k < text.length && text[k] !== "\n" && text[k] !== "\r";
}

function scanSecretContinuationBreak(text, pos) {
  // Returns the end of a run of tab/CR/LF or escaped \t/\r/\n breaks.
  let j = pos;
  let hasNewline = false;
  while (j < text.length) {
    const ch = text[j];
    if (ch === "\t" || ch === "\r" || ch === "\n") {
      hasNewline = hasNewline || ch !== "\t";
      j++;
      continue;
    }
    if (ch === "\\" && j + 1 < text.length && (text[j + 1] === "r" || text[j + 1] === "n" || text[j + 1] === "t")) {
      hasNewline = hasNewline || text[j + 1] !== "t";
      j += 2;
      continue;
    }
    break;
  }
  return { end: j, hasNewline };
}

function redactSecretLike(text) {
  if (typeof text !== "string" || !text) return text;
  let out = "";
  let pos = 0;
  let changed = false;

  while (pos < text.length) {
    SECRET_LIKE_MARKER_RE.lastIndex = pos;
    const marker = SECRET_LIKE_MARKER_RE.exec(text);
    if (!marker) {
      out += text.slice(pos);
      break;
    }
    const markerStart = marker.index;
    let markerEnd = SECRET_LIKE_MARKER_RE.lastIndex;
    const markerText = marker[0];
    const isAssignment = marker[6] !== undefined;
    const isBearer = marker[4] !== undefined;
    const isSplitSecret = Boolean(marker[1] || marker[2] || marker[3]);
    const minTokenChars = isAssignment ? 1 : 8;

    // Preserve the marker prefix for Bearer/assignment. For sk-/gh_/xox- the
    // marker itself is part of the secret and is masked with the body.
    let firstTokenStart = isSplitSecret ? markerStart : markerEnd;
    if (!isSplitSecret && markerEnd > 0 && (text[markerEnd - 1] === "\n" || text[markerEnd - 1] === "\r")) {
      // The marker's whitespace crossed a line; preserve a unified-diff prefix.
      if ((text[markerEnd] === "+" || text[markerEnd] === "-") && markerEnd + 1 < text.length && SECRET_TOKEN_CHAR_RE.test(text[markerEnd + 1])) {
        firstTokenStart = markerEnd + 1;
      }
    }
    if (isSplitSecret && markerStart > 0 && /[A-Za-z0-9_]/.test(text[markerStart - 1])) {
      out += text.slice(pos, markerEnd);
      pos = markerEnd;
      continue;
    }
    if (text.startsWith("[REDACTED]", firstTokenStart)) {
      out += text.slice(pos, firstTokenStart + "[REDACTED]".length);
      pos = firstTokenStart + "[REDACTED]".length;
      continue;
    }

    const segments = [];
    const gaps = [];
    let tokenCount = 0;
    let cursor = firstTokenStart;
    let segStart = cursor;
    let scan = cursor;
    while (scan < text.length && SECRET_TOKEN_CHAR_RE.test(text[scan])) {
      scan++;
      tokenCount++;
    }
    if (scan > segStart) {
      segments.push([segStart, scan]);
    }
    let lastEnd = scan;
    while (segments.length > 0) {
      const breakStart = lastEnd;
      if (breakStart >= text.length) break;
      const ch = text[breakStart];
      let breakEnd;
      let hasNewline = false;
      if (ch === "\t" || ch === "\r" || ch === "\n" || (ch === "\\" && breakStart + 1 < text.length && (text[breakStart + 1] === "r" || text[breakStart + 1] === "n" || text[breakStart + 1] === "t"))) {
        const run = scanSecretContinuationBreak(text, breakStart);
        breakEnd = run.end;
        hasNewline = run.hasNewline;
      } else {
        break;
      }
      let next = breakEnd;
      let diffPrefix = "";
      if (hasNewline && (text[next] === "+" || text[next] === "-") && next + 1 < text.length && (SECRET_TOKEN_CHAR_RE.test(text[next + 1]) || isSecretMarkerAt(text, next + 1))) {
        diffPrefix = text[next];
        next++;
      }
      if (next >= text.length) break;
      if (text.startsWith("[REDACTED]", next)) break;
      if (isSecretMarkerAt(text, next)) break;
      if (hasNewline && isPlainProseLineAt(text, next)) break;
      if (!SECRET_TOKEN_CHAR_RE.test(text[next])) break;
      gaps.push([breakStart, next]);
      segStart = next;
      scan = next;
      while (scan < text.length && SECRET_TOKEN_CHAR_RE.test(text[scan])) {
        scan++;
        tokenCount++;
      }
      if (scan === segStart) break;
      segments.push([segStart, scan]);
      lastEnd = scan;
    }

    if (!segments.length || tokenCount < minTokenChars) {
      out += text.slice(pos, markerEnd);
      pos = markerEnd;
      continue;
    }

    out += text.slice(pos, firstTokenStart);
    for (let idx = 0; idx < segments.length; idx++) {
      if (idx > 0) out += text.slice(gaps[idx - 1][0], gaps[idx - 1][1]);
      out += "[REDACTED]";
    }
    changed = true;
    pos = segments[segments.length - 1][1];
  }
  return changed ? out : text;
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
          throw new Error(`invalid --arm "${value}": expected "vanilla", "harness", "current-warn", "candidate", or "skills-only"`);
        }
        args.arm = value;
        args.armExplicit = true;
        break;
      }
      case "--skills-manifest":
      case "--skills-only-manifest": {
        args.skillsManifest = next();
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
        const timeout = Number(raw);
        if (!Number.isFinite(timeout) || timeout < 0) {
          throw new Error("--timeout must be a non-negative number of milliseconds (0 disables timeout)");
        }
        args.timeout = timeout;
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
      case "--isolated": args.isolated = true; break;
      case "--fresh-only": args.freshOnly = true; break;
      case "--isolated-review": args.isolatedReview = true; break;
      case "--force": args.force = true; break;
      case "--recheck": args.recheck = true; break;
      case "--validate-oracles": args.validateOracles = true; break;
      case "--allow-dirty": args.allowDirty = true; break;
      case "--dry-run": args.dryRun = true; break;
      case "--worker-model": args.workerModel = next(); break;
      case "--list": args.list = true; break;
      case "--stub-plan": args.stubPlan = next(); break;
      case "--stub-state-dir":
      case "--state-dir": args.stubStateDir = path.resolve(next()); break;
      case "--plan-id": args.planId = next(); break;
      case "--pause-after-task":
      case "--after-task": args.pauseAfterTask = next(); break;
      case "--continuation-scope": args.continuationScope = path.resolve(next()); break;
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
  const adaptive = definition.runnerArm === "harness" && envOverrides[CANDIDATE_ENV] === "1";
  return {
    recordArm: definition.recordArm,
    runnerArm: definition.runnerArm,
    guidance: adaptive ? "adaptive" : definition.guidance,
    candidate: definition.candidate,
    envOverrides,
    config: maskEnvOverrides(envOverrides),
  };
}

function resolveSkillsOnlyRuntime(args) {
  if (!isSkillsOnlyArm(args.arm)) {
    if (args.skillsManifest !== undefined) {
      throw new Error("--skills-manifest requires --arm skills-only");
    }
    return null;
  }
  if (args.runner !== "pi") {
    throw new Error("skills-only-unsupported-runner: --arm skills-only requires --runner pi");
  }
  if (!args.isolated) {
    throw new Error("skills-only-isolation-required: --arm skills-only requires --isolated");
  }
  if (typeof args.skillsManifest !== "string" || !args.skillsManifest.trim()) {
    throw new Error("skills-only-manifest-required: --arm skills-only requires --skills-manifest <dir>");
  }
  const loaded = loadFrozenSkillsManifest({ sourceRoot: path.resolve(args.skillsManifest) });
  if (!loaded.ok) {
    throw new Error(`skills-only arm refused (${loaded.reason})`);
  }
  const selection = validateSkillsOnlyArmSelection({
    arm: args.arm,
    runner: args.runner,
    isolated: args.isolated === true,
    skillsOnly: loaded,
  });
  if (!selection.ok) {
    throw new Error(`skills-only arm refused (${selection.reason})`);
  }
  return loaded;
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

function lstatOrNull(target) {
  try {
    return fs.lstatSync(target);
  } catch (err) {
    if (err && err.code === "ENOENT") return null;
    throw err;
  }
}

function assertNoSymlinkEntries(dir) {
  const stat = lstatOrNull(dir);
  if (!stat) return;
  if (stat.isSymbolicLink()) {
    throw new Error(`unsafe session link: ${dir} is a symbolic link`);
  }
  if (!stat.isDirectory()) {
    throw new Error(`unsafe session path: ${dir} is not a directory`);
  }
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) {
      throw new Error(`unsafe session link: ${full} is a symbolic link`);
    }
    if (entry.isDirectory()) assertNoSymlinkEntries(full);
  }
}

function assertSessionDirSymlinkSafe(sessionDir, stateDir) {
  const base = path.resolve(stateDir);
  const abs = path.resolve(sessionDir);
  const rel = path.relative(base, abs);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`unsafe session path: ${sessionDir} escapes ${stateDir}`);
  }
  const baseStat = lstatOrNull(base);
  if (baseStat && baseStat.isSymbolicLink()) {
    throw new Error(`unsafe session link: ${base} is a symbolic link`);
  }
  let current = base;
  for (const segment of rel.split(path.sep).filter(Boolean)) {
    current = path.join(current, segment);
    const stat = lstatOrNull(current);
    if (!stat) break;
    if (stat.isSymbolicLink()) {
      throw new Error(`unsafe session link: ${current} is a symbolic link`);
    }
    if (!stat.isDirectory()) {
      throw new Error(`unsafe session path: ${current} is not a directory`);
    }
  }
  if (lstatOrNull(abs)) assertNoSymlinkEntries(abs);
}

function assertFreshSessionDir(sessionDir, stateDir) {
  assertSessionDirSymlinkSafe(sessionDir, stateDir);
  if (lstatOrNull(sessionDir)) {
    // Never mount or reuse a parent session directory that may already hold
    // prior same-task evidence. Keep the old bytes untouched and fail closed
    // before any authorization reservation or model spawn.
    throw new Error(`occupied session directory must not be reused: ${sessionDir}`);
  }
}

function freshOnlyStateProblems({ task, stateDir, sessionDir }) {
  const problems = [];
  for (const name of [`${task.id}.json`, `${task.id}.diff`]) {
    const target = path.join(stateDir, name);
    if (lstatOrNull(target)) {
      problems.push(`--fresh-only refuses existing ${name}: ${target}`);
    }
  }
  const sessionsParent = path.dirname(sessionDir);
  const parentStat = lstatOrNull(sessionsParent);
  if (parentStat && parentStat.isDirectory() && !parentStat.isSymbolicLink()) {
    for (const entry of fs.readdirSync(sessionsParent)) {
      if (entry.startsWith(`.workers-${task.id}-`)) {
        problems.push(`--fresh-only refuses existing worker state: ${path.join(sessionsParent, entry)}`);
      }
    }
  }
  return problems;
}

function excludeToolsBeforePrompt(argv, prompt, excludedTools) {
  if (!Array.isArray(argv) || argv.length === 0 || argv[argv.length - 1] !== prompt) {
    throw new Error("fresh-only requires the model prompt to be the final runner argument");
  }
  return [
    ...argv.slice(0, -1),
    "--exclude-tools",
    excludedTools.join(","),
    argv[argv.length - 1],
  ];
}

function createFreshPrivateSessionDir(sessionDir, stateDir) {
  assertFreshSessionDir(sessionDir, stateDir);
  fs.mkdirSync(path.dirname(sessionDir), { recursive: true, mode: 0o700 });
  assertFreshSessionDir(sessionDir, stateDir);
  try {
    fs.mkdirSync(sessionDir, { mode: 0o700 });
  } catch (err) {
    if (err && err.code === "EEXIST") {
      throw new Error(`occupied session directory must not be reused: ${sessionDir}`);
    }
    throw err;
  }
  const stat = fs.lstatSync(sessionDir);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`unsafe session path: ${sessionDir} is not a private directory`);
  }
  fs.chmodSync(sessionDir, 0o700);
}

function validateApprovedDelegationConfigPath(raw, flag = "--isolated-review") {
  if (typeof raw !== "string" || !raw.trim() || /[\0\r\n]/.test(raw)) {
    throw new Error(`${flag} ${DELEGATION_CONFIG_ENV} must be a non-empty path`);
  }
  const trimmed = raw.trim();
  const resolved = path.isAbsolute(trimmed) ? path.resolve(trimmed) : path.resolve(REPO_ROOT, trimmed);
  let real;
  try {
    real = fs.realpathSync(resolved);
  } catch {
    throw new Error(`${flag} ${DELEGATION_CONFIG_ENV} must point to an existing approved delegation config`);
  }
  const fixturesRoot = (() => {
    try {
      return fs.realpathSync(path.join(REPO_ROOT, "tools", "bench", "fixtures"));
    } catch {
      return path.join(REPO_ROOT, "tools", "bench", "fixtures");
    }
  })();
  if (path.dirname(real) !== fixturesRoot || path.basename(real) !== "wave21-typo-delegation.json") {
    throw new Error(
      `${flag} ${DELEGATION_CONFIG_ENV} must point to the approved tools/bench/fixtures/wave21-typo-delegation.json`,
    );
  }
  let stat;
  try {
    stat = fs.lstatSync(real);
  } catch {
    throw new Error(`${flag} ${DELEGATION_CONFIG_ENV} config cannot be inspected`);
  }
  if (!stat.isFile()) {
    throw new Error(`${flag} ${DELEGATION_CONFIG_ENV} config must be a regular file`);
  }
  return real;
}

function validateIsolatedReviewFlags(args) {
  if (args.freshOnly && !args.isolated) {
    throw new Error("--fresh-only requires --isolated");
  }
  if (args.isolated && args.isolatedReview) {
    throw new Error("--isolated and --isolated-review cannot be combined");
  }
  if (args.isolatedReview && !args.dryRun && !args.list) {
    throw new Error(
      "--isolated-review is retained only for offline/manual compatibility and does not spawn cells; use --isolated for sandboxed runs",
    );
  }
  if (!args.isolated && !args.isolatedReview) return;
  const flag = args.isolated ? "--isolated" : "--isolated-review";
  if (args.freshOnly && args.force) {
    throw new Error("--fresh-only cannot be combined with --force; existing attempts must not be retried or overwritten");
  }
  if (args.runner !== "pi") {
    throw new Error(`${flag} supports --runner pi only (got ${args.runner})`);
  }
  if (args.repo !== undefined) {
    throw new Error(`${flag} cannot be combined with --repo`);
  }
  if (args.recheck) {
    throw new Error(`${flag} cannot be combined with --recheck`);
  }
  if (args.symlinkVenv) {
    throw new Error(`${flag} cannot be combined with --symlink-venv`);
  }
  if (args.allowDirty) {
    throw new Error(`${flag} cannot be combined with --allow-dirty; the workspace must be clean`);
  }
  if (args.validateOracles) {
    throw new Error(`${flag} cannot be combined with --validate-oracles or oracle overlays`);
  }
  for (const key of Object.keys(args.env)) {
    if (!ISOLATED_REVIEW_ENV_KEYS.has(key)) {
      throw new Error(
        `${flag} refuses arbitrary env/path override ${key}; only approved ${DELEGATION_CONFIG_ENV} is allowed`,
      );
    }
  }
  if (Object.hasOwn(args.env, DELEGATION_CONFIG_ENV)) {
    args.env[DELEGATION_CONFIG_ENV] = validateApprovedDelegationConfigPath(args.env[DELEGATION_CONFIG_ENV], flag);
  }
}

function validateIsolatedReviewEligibility({ args, tasks, models, scope }) {
  const flag = args.isolated ? "--isolated" : "--isolated-review";
  const allowedTaskDirs = new Set([
    canonicalPath(path.join(REPO_ROOT, "tools", "bench", "tasks")),
    canonicalPath(path.join(REPO_ROOT, "tools", "bench", "supplemental", "tasks")),
  ]);
  const tasksDirCanonical = canonicalPath(args.tasksDir);
  if (!allowedTaskDirs.has(tasksDirCanonical)) {
    throw new Error(
      `${flag} allows only built-in benchmark task directories (tools/bench/tasks or tools/bench/supplemental/tasks); user-defined --tasks-dir is not allowed: ${args.tasksDir}`,
    );
  }
  if (!isSkillsOnlyArm(args.arm) && !Object.hasOwn(args.env, DELEGATION_CONFIG_ENV)) {
    throw new Error(
      `${flag} requires the approved delegation config: pass --env ${DELEGATION_CONFIG_ENV}=tools/bench/fixtures/wave21-typo-delegation.json`,
    );
  }
  const resultsRootAbs = path.resolve(REPO_ROOT, "tools", "bench", "results");
  const problems = [];
  for (const task of tasks) {
    const add = (message) => problems.push(`${task.id}: ${message}`);
    let realTaskFile = null;
    try {
      realTaskFile = fs.realpathSync(task.file);
    } catch {
      add("task definition cannot be resolved");
      continue;
    }
    const inBuiltin = [...allowedTaskDirs].some((dir) => {
      const rel = path.relative(dir, realTaskFile);
      return rel && !rel.startsWith("..") && !path.isAbsolute(rel);
    });
    if (!inBuiltin) add("task definition is not a built-in benchmark task");
    if (task.isolatedWorktree !== true) add("requires isolatedWorktree: true");
    if (
      !(task.check && typeof task.check.command === "string" && task.check.command.trim()) &&
      !(task.caseManifest && Array.isArray(task.caseManifest.cases) && task.caseManifest.cases.length > 0)
    ) {
      add("requires a command check");
    }
    if (task.oracleCheck) add("oracleCheck/oracle overlays are not allowed");
    if (task.symlinkVenv) add("symlinkVenv is not allowed");
    if (task.allowDirty) add("allowDirty is not allowed");
    if (task.repoOverride || args.repo !== undefined) add("--repo override is not allowed");
    const state = repoState(task.repo);
    if (!state.isGit) {
      add(`repo ${task.repo} is not inside a git work tree`);
    } else if (state.dirty) {
      const shown = state.changes.slice(0, 3).join(", ");
      add(`repo ${task.repo} is dirty (${shown}); ${flag} requires a clean repo`);
    }
  }
  for (const model of models) {
    const stateDir = safeModelStateDir(args.out, args.state, model);
    const relToResults = path.relative(resultsRootAbs, path.resolve(stateDir));
    if (!relToResults || relToResults.startsWith("..") || path.isAbsolute(relToResults)) {
      problems.push(
        `${flag} requires --out under tools/bench/results so session evidence stays inside the benchmark results root`,
      );
      continue;
    }
    for (const task of tasks) {
      const sessionDir = path.join(stateDir, "sessions", task.id);
      try {
        assertSessionDirSymlinkSafe(sessionDir, stateDir);
        if (args.freshOnly) {
          for (const problem of freshOnlyStateProblems({ task, stateDir, sessionDir })) {
            problems.push(`${task.id}: ${problem}`);
          }
        }
        if (args.freshOnly || (scope && cellWillRun(task, model, scope))) {
          assertFreshSessionDir(sessionDir, stateDir);
        }
      } catch (err) {
        problems.push(`${task.id}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }
  if (problems.length > 0) {
    throw new Error(
      `${problems.length} ${flag} eligibility problem(s):\n  ${problems.join("\n  ")}`,
    );
  }
}

function inspectSkillsOnlyDryRunSandbox({ task, model, state, args, runtime, skillsOnly }) {
  const runnerObj = getRunner(args.runner);
  const stateDir = safeModelStateDir(args.out, state, model);
  const sessionsParent = path.join(stateDir, "sessions");
  const sessionDir = path.join(sessionsParent, task.id);
  const createdDirs = [];
  for (const dir of [stateDir, sessionsParent, sessionDir]) {
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      createdDirs.push(dir);
    }
  }
  const worktree = createIsolatedWorktree(task.repo, {
    baseRef: task.baseRef ?? "HEAD",
    symlinkVenv: false,
  });
  let isolation = null;
  try {
    const prompt = renderPrompt(task.prompt, taskVars(task, worktree.path));
    const baseEnv = buildCellEnv(process.env, {
      agentDir: null,
      envOverrides: {},
      isolated: true,
      cellLabel: `${state}/${model}/${task.id}`,
    });
    isolation = prepareIsolation({
      cwd: worktree.path,
      sessionDir,
      env: baseEnv,
      repoRoot: REPO_ROOT,
      taskId: task.id,
      arm: runtime.runnerArm,
      skillsOnly,
    });
    const runnerArgs = runnerObj.buildArgs({
      model,
      prompt,
      worktree: true,
      arm: runtime.runnerArm,
      sessionDir,
      skillsOnly,
    });
    isolation.model(runnerArgs);
    const inventory = isolation.inventory;
    const manifestIds = skillsOnly.manifest.availableSkills.map((skill) => skill.id).sort();
    const exposed = Array.isArray(inventory?.exposedSkills)
      ? [...inventory.exposedSkills].sort()
      : [];
    const manifestOk =
      inventory &&
      typeof inventory === "object" &&
      inventory.manifest &&
      inventory.manifest.id === skillsOnly.manifest.id &&
      inventory.manifest.digest === skillsOnly.manifest.digest &&
      inventory.manifest.version === skillsOnly.manifest.version;
    if (
      !manifestOk ||
      JSON.stringify(exposed) !== JSON.stringify(manifestIds) ||
      inventory.runtimeEntries !== 0 ||
      inventory.delegation !== false ||
      inventory.userDiscovery !== false ||
      inventory.projectOverrides !== false ||
      inventory.skillsSource !== "frozen-read-only-manifest" ||
      inventory.arm !== SKILLS_ONLY_ARM
    ) {
      throw new Error("skills-only sandbox inventory verification failed");
    }
    return {
      arm: inventory.arm,
      manifest: {
        version: inventory.manifest.version,
        id: inventory.manifest.id,
        digest: inventory.manifest.digest,
        available: inventory.manifest.available.map((skill) => ({
          id: skill.id,
          digest: skill.digest,
        })),
      },
      exposedSkills: [...inventory.exposedSkills],
      runtimeEntries: inventory.runtimeEntries,
      delegation: inventory.delegation,
      userDiscovery: inventory.userDiscovery,
      projectOverrides: inventory.projectOverrides,
      skillsSource: inventory.skillsSource,
    };
  } finally {
    if (isolation && typeof isolation.agentDir === "string") {
      try {
        fs.rmSync(isolation.agentDir, { recursive: true, force: true });
      } catch {
        // Best-effort dry-run cleanup; no durable worker state is retained.
      }
    }
    worktree.cleanup();
    for (const dir of createdDirs.reverse()) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // Best-effort dry-run cleanup.
      }
    }
  }
}

function captureCandidateDigestSafe(cwd) {
  try {
    const digest = candidateDigest(cwd);
    if (typeof digest !== "string" || !/^[0-9a-f]{64}$/.test(digest)) {
      throw new Error("candidateDigest did not return a stable SHA-256 digest");
    }
    return { ok: true, digest };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

function captureUnavailableEvidence(reason) {
  const code =
    typeof reason === "string" && /^[a-z0-9-]{1,64}$/.test(reason)
      ? reason
      : "capture-failed";
  return {
    captureVersion: 1,
    state: "unavailable",
    replayable: false,
    reasonCodes: [code],
    opaqueRef: null,
    baseHead: null,
    baseTree: null,
    candidateDigest: null,
    postCheckDigest: null,
    counts: null,
    bindingsDigest: null,
  };
}

function normalizeCaptureDependency(value) {
  if (value === null || value === undefined) return null;
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new Error("trusted offline capture dependency must be an object");
  }
  const {
    captureCandidateArtifact,
    finalizeCandidateArtifact,
    replayCandidateArtifact,
  } = value;
  if (
    typeof captureCandidateArtifact !== "function" ||
    typeof finalizeCandidateArtifact !== "function" ||
    typeof replayCandidateArtifact !== "function"
  ) {
    throw new Error("trusted offline capture dependency is incomplete");
  }
  return { captureCandidateArtifact, finalizeCandidateArtifact, replayCandidateArtifact };
}

function normalizeProtectedStorage(value) {
  if (value === null || value === undefined) return null;
  if (!isProtectedStore(value)) {
    throw new Error("trusted protected storage dependency is invalid");
  }
  return value;
}

function candidateIntegrityEvidenceReasons(record) {
  if (!record || typeof record !== "object") return [];
  const isolated =
    record.protocol?.isolation === ISOLATED_WORKFLOW_PROTOCOL ||
    Object.hasOwn(record, "candidateIntegrity");
  if (!isolated) return [];
  const integrity = record.candidateIntegrity;
  if (!integrity || typeof integrity !== "object" || Array.isArray(integrity)) {
    return ["candidate-integrity-unavailable"];
  }
  const validDigest = (value) => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
  if (!validDigest(integrity.candidateDigest) || !validDigest(integrity.postCheckDigest)) {
    return ["candidate-integrity-unavailable"];
  }
  if (integrity.candidateDigest !== integrity.postCheckDigest) return ["candidate-integrity-changed"];
  return [];
}

function evidenceIntegrityReasons(record, { captureAttempted = false, structured = false } = {}) {
  const read = readEvidenceEnvelope(record);
  const reasons = [];
  if (!read.present) {
    reasons.push("evidence-envelope-missing");
  } else if (!read.supported) {
    reasons.push(...(read.reasons.length > 0 ? read.reasons : ["evidence-envelope-unsupported"]));
  } else {
    if (!read.join?.ok) {
      reasons.push(...(read.join?.reasons?.length ? read.join.reasons : ["evidence-join-invalid"]));
    }
    const evidence = read.outcomes?.evidence;
    if (evidence && (evidence.status === "invalid" || evidence.status === "partial")) {
      reasons.push(...(evidence.reasons.length > 0 ? evidence.reasons : [`evidence-${evidence.status}`]));
    }
    const caseStatus = read.caseResults?.status;
    if (caseStatus === "invalid" || caseStatus === "partial") {
      reasons.push(
        ...(read.caseResults.reasons?.length
          ? read.caseResults.reasons
          : [`case-evidence-${caseStatus}`]),
      );
    }
    if (structured && caseStatus !== "complete") reasons.push("case-evidence-required");
    const capture = read.capture;
    if (!capture?.present) {
      reasons.push("capture-evidence-missing");
    } else {
      const captureReasons = read.outcomes?.capture?.reasons ?? capture.reasons ?? [];
      if (captureReasons.includes("grading-mutation")) reasons.push("grading-mutation");
      if (captureAttempted && capture.eligible !== true) {
        reasons.push("capture-not-replayable", ...captureReasons);
      }
    }
    reasons.push(...candidateIntegrityEvidenceReasons(record));
  }
  return [...new Set(reasons)].filter(
    (reason) => typeof reason === "string" && /^[a-z0-9][a-z0-9-]{0,63}$/.test(reason),
  );
}

function terminalStopFromLedger(ledger) {
  if (!ledger || typeof ledger !== "object") return null;
  if (ledger.terminalStop) return ledger.terminalStop;
  const last = ledger.lastStop;
  if (last && typeof last === "object" && (last.kind === "model-stop" || last.kind === "evidence-stop")) {
    return last;
  }
  return null;
}

function terminalStopReasonCode(stop) {
  const kind = stop && typeof stop === "object" ? stop.kind : null;
  if (kind === "evidence-stop") return "evidence-stop-terminal";
  if (kind === "model-stop") return "model-stop-terminal";
  return "terminal-stop";
}

function assertProcessSpec(spec, label) {
  if (!spec || typeof spec !== "object" || typeof spec.command !== "string" || !spec.command.trim()) {
    throw new Error(`${label} isolation did not return a command`);
  }
  if (!Array.isArray(spec.argv) || spec.argv.some((arg) => typeof arg !== "string")) {
    throw new Error(`${label} isolation did not return a string argv array`);
  }
  if (!spec.env || typeof spec.env !== "object" || Array.isArray(spec.env)) {
    throw new Error(`${label} isolation did not return an environment object`);
  }
  for (const [key, value] of Object.entries(spec.env)) {
    if (typeof key !== "string" || !key || typeof value !== "string") {
      throw new Error(`${label} isolation returned an invalid environment entry`);
    }
  }
  return { command: spec.command, argv: spec.argv, env: spec.env };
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
  if (isSkillsOnlyArm(runtime.recordArm)) {
    const route = evaluateWorkerRouting({
      projectCwd: task.repo,
      parentModel: model,
      env: hostEnv,
      agentDir: null,
      repoRoot: REPO_ROOT,
      arm: "vanilla",
      runner: args.runner,
      expectedWorkerModel,
    });
    return {
      ...route,
      ok: true,
      status: "unaffected",
      reason: "skills-only-unaffected",
      arm: runtime.recordArm,
      parent: null,
      roles: [],
      mismatchedRoles: [],
      unknownRoles: [],
    };
  }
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
  if (timeoutMs === 0) return 0;
  return Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.min(timeoutMs, 300_000) : 300_000;
}

function unassessedCheck(reason) {
  return {
    status: "not-assessed",
    assessed: false,
    passed: null,
    failures: [],
    command: null,
    reason,
  };
}

function hasCheckCriteria(check) {
  if (!check || typeof check !== "object") return false;
  const hasCommand = typeof check.command === "string" && check.command.trim().length > 0;
  const hasAnswerCriteria =
    Array.isArray(check.expectAnswerContains) && check.expectAnswerContains.length > 0;
  return hasCommand || hasAnswerCriteria;
}

async function runCheck(check, { repo, timeoutMs, redact = (text) => text, isolated = false, isolationCheck = null, caseManifest = null, caseVars = {} }) {
  if (caseManifest) {
    const structuredFailure = (reason, caseResults, outputTail = "") => ({
      check: {
        status: "failed",
        assessed: true,
        passed: false,
        failures: [reason],
        command: null,
        exitCode: null,
        timedOut: false,
        outputTail,
      },
      caseResults,
    });
    const hasIsolationCheck = typeof isolationCheck === "function";
    if (
      (isolated || (isolationCheck !== null && isolationCheck !== undefined)) &&
      !hasIsolationCheck
    ) {
      return structuredFailure(
        "isolated-check-unavailable",
        evaluateCaseOutcomes({ manifest: caseManifest, observations: [], present: false }),
      );
    }
    const diagnostics = [];
    let isolationUnavailable = null;
    const caseResults = await collectCaseResults({
      manifest: caseManifest,
      runCase: async (command) => {
        const renderedCommand = renderPrompt(command, caseVars ?? {});
        let invocation;
        if (hasIsolationCheck) {
          try {
            invocation = assertProcessSpec(isolationCheck(renderedCommand), "check");
          } catch (err) {
            isolationUnavailable = err instanceof Error ? err.message : String(err);
            throw err;
          }
        } else {
          invocation = {
            command: "bash",
            argv: checkShellInvocation(renderedCommand, isolated),
            env: buildCheckEnv(process.env, { isolated }),
          };
        }
        const result = await runProcess(invocation.command, invocation.argv, {
          cwd: repo,
          timeoutMs: verifyCmdTimeout(timeoutMs),
          env: invocation.env,
        });
        const output = redact(`${result.stdout}\n${result.stderr}`);
        diagnostics.push(output.slice(-2000));
        return {
          exitCode: result.code,
          signal: result.signal ?? null,
          timedOut: result.timedOut === true,
          error: result.error ?? null,
        };
      },
    });
    const outputTail = redact(diagnostics.join("\n")).slice(-2000);
    if (isolationUnavailable !== null) {
      return structuredFailure(
        "isolated-check-unavailable",
        evaluateCaseOutcomes({ manifest: caseManifest, observations: [], present: false }),
        outputTail,
      );
    }
    const failures = [];
    if (caseResults.status === "partial") failures.push("case-report-incomplete");
    else if (caseResults.status === "invalid") failures.push(...caseResults.reasons);
    else if (caseResults.status === "complete" && caseResults.allPassed !== true) {
      failures.push("cases-not-all-passed");
    }
    const boundedFailures = [...new Set(failures)].filter((reason) => /^[a-z0-9][a-z0-9-]{0,63}$/.test(reason));
    const passed = caseResults.status === "complete" && caseResults.allPassed === true;
    return {
      check: {
        status: passed ? "passed" : "failed",
        assessed: true,
        passed,
        failures: boundedFailures,
        command: null,
        exitCode: null,
        timedOut: false,
        outputTail,
      },
      caseResults,
    };
  }
  if (!check || !hasCheckCriteria(check)) {
    return {
      check: unassessedCheck(check ? "check-has-no-grading-criteria" : "task-has-no-check"),
      caseResults: unavailableCaseResults(),
    };
  }
  const failures = [];

  if (Array.isArray(check.expectAnswerContains)) {
    const answer = String(check.answer ?? "").toLowerCase();
    for (const needle of check.expectAnswerContains) {
      if (!answer.includes(needle.toLowerCase())) failures.push(redact(`answer does not contain ${JSON.stringify(needle)}`));
    }
  }

  if (!check.command) {
    const passed = failures.length === 0;
    return {
      check: {
        status: passed ? "passed" : "failed",
        assessed: true,
        passed,
        failures,
        command: null,
      },
      caseResults: unavailableCaseResults(),
    };
  }

  const command = check.command;
  let invocation;
  try {
    if (typeof isolationCheck === "function") {
      try {
        invocation = assertProcessSpec(isolationCheck(command), "check");
      } catch (err) {
        return {
          check: {
            status: "failed",
            assessed: true,
            passed: false,
            failures: [redact(`isolated check unavailable: ${err instanceof Error ? err.message : String(err)}`)],
            command: check.command,
            exitCode: null,
            timedOut: false,
            outputTail: "",
          },
          caseResults: unavailableCaseResults(),
        };
      }
    } else {
      invocation = {
        command: "bash",
        argv: checkShellInvocation(command, isolated),
        env: buildCheckEnv(process.env, { isolated }),
      };
    }

    const result = await runProcess(invocation.command, invocation.argv, {
      cwd: repo,
      timeoutMs: verifyCmdTimeout(timeoutMs),
      env: invocation.env,
    });

    const output = redact(`${result.stdout}\n${result.stderr}`);
    for (const needle of check.expectContains ?? []) {
      if (!output.includes(needle)) failures.push(redact(`check output does not contain ${JSON.stringify(needle)}`));
    }
    const expectExit = typeof check.expectExit === "number" ? check.expectExit : 0;
    if (result.error) failures.push("check command failed to start");
    if (result.timedOut) failures.push("check timed out");
    if (result.signal && !result.timedOut) {
      failures.push(`check signaled ${result.signal}, expected exit ${expectExit}`);
    } else if (!result.error && !result.timedOut && result.code !== expectExit) {
      failures.push(`check exited ${result.code}, expected exit ${expectExit}`);
    }
    const passed = failures.length === 0;
    return {
      check: {
        status: passed ? "passed" : "failed",
        assessed: true,
        passed,
        failures,
        command: check.command,
        exitCode: result.code,
        ...(result.signal ? { signal: result.signal } : {}),
        timedOut: result.timedOut,
        outputTail: output.slice(-2000),
      },
      caseResults: unavailableCaseResults(),
    };
  } finally {
    // No candidate-writable result channel or temporary repo file exists.
  }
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

async function runCell({ task, model, state, arm = "harness", runnerArm = "harness", guidance = "warn", candidate = false, runner = "pi", outRoot, force, allowDirty, timeoutOverride, recheck, envOverrides, symlinkVenv, isolated = false, freshOnly = false, budgetContext = null, identityContext = null, skillsOnly = null, captureDependency = null, protectedStorage = null }) {
  const runnerObj = getRunner(runner);
  const redact = (text) => redactSecretValues(redactSecretLike(text), envOverrides);
  const stateDir = safeModelStateDir(outRoot, state, model);
  const outFile = path.join(stateDir, `${task.id}.json`);
  if (freshOnly && force) {
    throw new Error(`${task.id}: --fresh-only cannot be combined with --force`);
  }
  if (freshOnly) {
    const existingProblems = freshOnlyStateProblems({
      task,
      stateDir,
      sessionDir: path.join(stateDir, "sessions", task.id),
    });
    if (existingProblems.length > 0) {
      throw new Error(`${task.id}: ${existingProblems.join("; ")}`);
    }
  }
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
    const expectedGraderSha256 = graderCheckSha256(task, resolvedCheck);
    const priorRead = existing.evidence !== undefined ? readEvidenceEnvelope(existing) : null;
    if (priorRead) {
      const incompatible = (detail) =>
        new Error(`${task.id}: incompatible --recheck: ${detail}; historical evidence is preserved`);
      if (!priorRead.supported) {
        throw incompatible(`existing evidence is unsupported (${priorRead.reasons.join(", ")})`);
      }
      if (!priorRead.join.ok) {
        throw incompatible(`existing evidence join is inconsistent (${priorRead.join.reasons.join(", ")})`);
      }
      const existingIdentity = priorRead.envelope?.identity ?? {};
      if (existingIdentity.graderSha256 !== expectedGraderSha256) {
        throw incompatible("grader digest does not match the existing evidence binding");
      }
      const expectedManifestHash = task.caseManifest?.hash ?? null;
      if ((existingIdentity.testManifestSha256 ?? null) !== expectedManifestHash) {
        throw incompatible("test manifest does not match the existing evidence binding");
      }
      if (task.caseManifest) {
        const expected = manifestSummary(task.caseManifest);
        const recorded = priorRead.caseResults?.manifest ?? null;
        if (
          !recorded ||
          recorded.hash !== expected.hash ||
          recorded.version !== expected.version ||
          recorded.protocol !== expected.protocol
        ) {
          throw incompatible("case manifest does not match the existing evidence");
        }
      } else if (priorRead.caseResults && priorRead.caseResults.status !== "unavailable") {
        throw incompatible("structured case evidence requires a matching case manifest");
      }
    }
    const checkOutcome = await runCheck(
      resolvedCheck ? { ...resolvedCheck, answer: existing.answer } : null,
      {
        repo: task.repo,
        timeoutMs: timeoutOverride ?? task.timeoutMs,
        redact,
        caseManifest: task.caseManifest ?? null,
        caseVars: vars,
      },
    );
    existing.check = checkOutcome.check;
    const recheckedCaseResults = checkOutcome.caseResults;
    const priorExplicitStatus =
      typeof existing.status === "string" ? existing.status.trim().toLowerCase() : null;
    let runnerStatus = runnerStatusFromRecord(existing);
    if (
      runnerStatus === "completed" &&
      (priorExplicitStatus === "timeout" || priorExplicitStatus === "timed-out")
    ) {
      runnerStatus = "timeout";
    }
    const outcome = evaluateCellOutcome({
      runnerStatus,
      check: existing.check,
      oracleCheck: existing.oracleCheck ?? null,
      blocked:
        existing.blocked === true ||
        existing.check?.blocked === true ||
        priorExplicitStatus === "blocked",
      explicitStatus: priorExplicitStatus,
    });
    existing.runnerStatus = runnerStatus;
    existing.status = outcome.status;
    existing.overallPassed = outcome.passed;
    existing.acceptanceReasons = outcome.reasons;
    if (existing.protocol) {
      existing.protocol.checkSha256 = expectedGraderSha256;
      if (task.caseManifest) existing.protocol.testManifest = manifestSummary(task.caseManifest);
    }
    if (task.parseSuite) existing.suite = suiteFromAnswer(existing.answer);
    if (existing.evidence !== undefined || task.caseManifest) {
      const identity = existing.evidence?.identity ?? {
        authorizationId: existing.budget?.authorizationId ?? null,
        planFingerprint: null,
        cellKey: authorizationCellKey({
          runner: existing.protocol?.runner ?? existing.runner ?? "pi",
          arm: existing.protocol?.arm ?? existing.arm ?? "harness",
          model: existing.cell?.model ?? model,
          task: existing.cell?.task ?? task.id,
        }),
        fixtureTree: {
          fixture: task.fixture ?? null,
          declaredHash: task.snapshotTreeHash ?? null,
          snapshotTreeHash: existing.protocol?.snapshot?.treeHash ?? null,
        },
        harnessRevision: existing.protocol?.revision ?? harnessRevision(),
        promptSha256: existing.protocol?.promptSha256 ?? sha256(String(existing.prompt ?? "")),
        instructionSha256: existing.protocol?.instructionSha256 ?? sha256(String(existing.prompt ?? "")),
        graderSha256: expectedGraderSha256,
        testManifestSha256: task.caseManifest?.hash ?? null,
        modelRoute: {
          model: existing.protocol?.model ?? existing.cell?.model ?? model,
          arm: existing.protocol?.arm ?? existing.arm ?? "harness",
          runner: existing.protocol?.runner ?? existing.runner ?? "pi",
          guidance: existing.protocol?.guidance ?? null,
          candidate: existing.protocol?.candidate ?? false,
        },
        toolPermissions: existing.protocol?.permissions ?? null,
        timeoutPolicy: {
          timeoutMs: timeoutOverride ?? task.timeoutMs,
          override: timeoutOverride ?? null,
          disabled: (timeoutOverride ?? task.timeoutMs) === 0,
        },
      };
      delete existing.evidence;
      const updated = attachEvidenceEnvelope(existing, {
        identity,
        caseResults: task.caseManifest ? recheckedCaseResults : priorRead.caseResults ?? recheckedCaseResults,
      });
      existing.evidence = updated.evidence;
    }
    const recheckSessionDir = existing.sessionDir || path.join(stateDir, "sessions", task.id);
    const parentSessionId = (existing.runner ?? "pi") === "pi" ? extractSessionIdFromDir(recheckSessionDir) : null;
    if (parentSessionId && existing.metrics) {
      const existingIsolatedProtocol =
        existing.protocol?.isolation === ISOLATED_REVIEW_ISOLATION ||
        existing.protocol?.isolation === ISOLATED_WORKFLOW_PROTOCOL;
      const existingIsolated =
        existingIsolatedProtocol &&
        typeof existing.agentDir === "string" &&
        existing.agentDir.trim().length > 0;
      const recheckAgentDirs =
        existingIsolatedProtocol
          ? existingIsolated
            ? [existing.agentDir]
            : []
          : candidateAgentDirs(null, envOverrides);
      const subagentUsage = aggregateSubagentUsageAcrossDirs(
        parentSessionId,
        recheckAgentDirs,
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

  let isolation = null;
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
    const checkSha256 = graderCheckSha256(task, resolvedCheck);
    const instructionSha256 = sha256(
      JSON.stringify({ promptSha256, guidance, runner, arm, runnerArm, candidate: Boolean(candidate) }),
    );
    const skillsOnlyArm = isSkillsOnlyArm(runnerArm);
    const sessionDir = path.join(stateDir, "sessions", task.id);
    if (isolated) {
      createFreshPrivateSessionDir(sessionDir, stateDir);
    } else {
      fs.rmSync(sessionDir, { recursive: true, force: true });
      fs.mkdirSync(sessionDir, { recursive: true });
    }

    let agentDir = null;
    let spawnEnv = null;
    if (isolated) {
      const isolationBaseEnv = buildCellEnv(process.env, {
        agentDir: null,
        envOverrides,
        isolated: Boolean(worktree),
        cellLabel: `${state}/${model}/${task.id}`,
      });
      const isolationOptions = {
        cwd: runCwd,
        sessionDir,
        env: isolationBaseEnv,
        repoRoot: REPO_ROOT,
        taskId: task.id,
      };
      if (skillsOnlyArm) {
        isolationOptions.arm = runnerArm;
        isolationOptions.skillsOnly = skillsOnly;
      }
      isolation = prepareIsolation(isolationOptions);
      if (
        !isolation ||
        typeof isolation !== "object" ||
        typeof isolation.agentDir !== "string" ||
        !isolation.agentDir.trim() ||
        typeof isolation.model !== "function" ||
        typeof isolation.check !== "function" ||
        typeof isolation.cleanup !== "function"
      ) {
        throw new Error(`${task.id}: prepareIsolation returned an incomplete isolation handle`);
      }
      const agentStat = lstatOrNull(isolation.agentDir);
      if (agentStat && (agentStat.isSymbolicLink() || !agentStat.isDirectory())) {
        throw new Error(`${task.id}: isolation agentDir is not a private directory`);
      }
      agentDir = isolation.agentDir;
      spawnEnv = isolationBaseEnv;
    } else {
      agentDir = worktree ? resolveWorktreeAgentDir(worktree.path) : null;
      spawnEnv = buildCellEnv(process.env, {
        agentDir,
        envOverrides,
        isolated: Boolean(worktree),
        cellLabel: `${state}/${model}/${task.id}`,
      });
    }

    const startedAt = new Date().toISOString();
    const hostBefore = readHostLoad();
    const runnerArgs = runnerObj.buildArgs({
      model,
      prompt,
      worktree: Boolean(worktree),
      arm: runnerArm,
      sessionDir,
      ...(skillsOnlyArm ? { skillsOnly } : {}),
    });
    const effectiveRunnerArgs = freshOnly
      ? excludeToolsBeforePrompt(runnerArgs, prompt, FRESH_ONLY_EXCLUDED_TOOLS)
      : runnerArgs;
    let modelInvocation;
    if (isolated) {
      modelInvocation = assertProcessSpec(isolation.model(effectiveRunnerArgs), "model");
    } else {
      modelInvocation = { command: runnerObj.binary, argv: effectiveRunnerArgs, env: spawnEnv };
    }
    const run = await runProcess(
      modelInvocation.command,
      modelInvocation.argv,
      {
        cwd: runCwd,
        timeoutMs,
        env: modelInvocation.env,
      },
    );
    const preCandidateDigest = isolated ? captureCandidateDigestSafe(runCwd) : null;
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
      ...(freshOnly ? { excludedTools: [...FRESH_ONLY_EXCLUDED_TOOLS] } : {}),
      ...(timeoutOverride === 0 ? { timeoutMs: 0 } : {}),
    };
    const evidenceIdentity = {
      authorizationId: identityContext?.authorizationId ?? budgetContext?.authorizationId ?? null,
      planFingerprint: identityContext?.planFingerprint ?? budgetContext?.planFingerprint ?? null,
      cellKey: authorizationCellKey({ runner, arm, model, task: task.id }),
      fixtureTree: {
        fixture: task.fixture ?? null,
        declaredHash: task.snapshotTreeHash ?? null,
        snapshotTreeHash,
      },
      harnessRevision: harnessRevision(),
      promptSha256,
      instructionSha256,
      graderSha256: checkSha256,
      testManifestSha256: task.caseManifest?.hash ?? null,
      modelRoute: { model, arm, runner, guidance, candidate: Boolean(candidate) },
      toolPermissions: permissions,
      timeoutPolicy: {
        timeoutMs,
        override: timeoutOverride ?? null,
        disabled: timeoutMs === 0,
      },
    };
    // Raw capture is explicitly prohibited on every live path. Only a
    // programmatically injected trusted offline harness may provide capture
    // callbacks; no env/CLI switch exists. Unavailable optional capture keeps
    // the legacy outcome while verifiedWin remains false.
    let captureArtifact = null;
    let captureEvidence = captureUnavailableEvidence("capture-prohibited");
    let captureBindings = null;
    const captureAttempted = captureDependency !== null;
    if (captureDependency) {
      try {
        captureBindings = candidateBindingsFromIdentity(evidenceIdentity);
        const captured = captureDependency.captureCandidateArtifact({
          workspace: runCwd,
          baseRepo: task.repo,
          baseHead: worktree ? worktree.head : (repo.head || null),
          bindings: captureBindings,
        });
        if (captured?.ok === true && captured.artifact) captureArtifact = captured.artifact;
        captureEvidence = captured?.evidence ?? captureUnavailableEvidence("capture-failed");
      } catch {
        captureEvidence = captureUnavailableEvidence("capture-failed");
      }
    }

    // A timeout kills the runner mid-line; the tolerant parse keeps every complete
    // record before the cut instead of zeroing a cell that ran for twenty minutes.
    const parsed = parseJsonlTolerant(run.stdout);
    const summary = runnerObj.summarize(parsed.records, {
      homeDir: isolated ? (modelInvocation.env.HOME ?? null) : (spawnEnv.HOME || os.homedir()),
    });
    const parseError = parsed.error;
    const parseTruncated = parsed.truncated;

    const skillLoads = summary.skillLoads ?? {};

    let diffResult = null;
    let diffEvidenceError = null;
    if (worktree) {
      try {
        diffResult = captureWorktreeDiff(worktree.path, path.join(stateDir, `${task.id}.diff`), { baseHead: worktree.head, redact });
      } catch (err) {
        if (!isolated) throw err;
        diffEvidenceError = err instanceof Error ? err.message : String(err);
      }
    }

    const checkOutcome = await runCheck(
      resolvedCheck ? { ...resolvedCheck, answer: summary.finalAnswer } : null,
      {
        repo: runCwd,
        timeoutMs,
        redact,
        isolated: Boolean(worktree),
        isolationCheck: isolated ? isolation.check : null,
        caseManifest: task.caseManifest ?? null,
        caseVars: vars,
      },
    );
    const check = checkOutcome.check;
    const caseResults = checkOutcome.caseResults;
    if (isolated && task.oracleCheck) {
      throw new Error(`${task.id}: oracle overlays are not allowed with --isolated`);
    }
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
    const postCandidateDigest = captureCandidateDigestSafe(runCwd);
    if (captureArtifact && captureDependency) {
      const sealed = captureDependency.finalizeCandidateArtifact({
        artifact: captureArtifact,
        postCheckDigest: postCandidateDigest.ok ? postCandidateDigest.digest : null,
      });
      if (sealed?.ok === true && sealed.artifact) {
        const replay = captureDependency.replayCandidateArtifact({
          artifact: sealed.artifact,
          baseRepo: task.repo,
          expectedBindings: captureBindings,
        });
        if (replay?.ok === true && protectedStorage) {
          let publication = null;
          try {
            publication = protectedStorage.publishSealedArtifact({
              artifact: sealed.artifact,
              baseRepo: task.repo,
              context: {
                isolated: Boolean(isolated),
                protocol: isolated ? ISOLATED_WORKFLOW_PROTOCOL : null,
                visibleRoots: [
                  REPO_ROOT,
                  path.resolve(task.repo),
                  path.resolve(runCwd),
                  path.resolve(stateDir),
                  path.resolve(outRoot),
                  path.resolve(sessionDir),
                  path.resolve(REPO_ROOT, "tools", "bench", "results"),
                  ...(typeof agentDir === "string" ? [path.resolve(agentDir)] : []),
                  ...(isolation && typeof isolation.agentDir === "string"
                    ? [path.resolve(isolation.agentDir)]
                    : []),
                ],
              },
            });
          } catch {
            publication = null;
          }
          if (publication?.ok === true) {
            captureEvidence = replay.evidence ?? captureUnavailableEvidence("replay-failed");
          } else {
            const reason =
              Array.isArray(publication?.reasonCodes) &&
              typeof publication.reasonCodes[0] === "string"
                ? publication.reasonCodes[0]
                : "publication-interrupted";
            captureEvidence = captureUnavailableEvidence(reason);
          }
        } else {
          captureEvidence = replay?.evidence ?? captureUnavailableEvidence("replay-failed");
        }
      } else {
        captureEvidence = sealed?.evidence ?? captureUnavailableEvidence("artifact-incomplete");
      }
      captureArtifact = null;
    }
    let sessionEvidenceUnsafe = null;
    if (isolated) {
      try {
        assertNoSymlinkEntries(sessionDir);
        if (lstatOrNull(isolation.agentDir)) assertNoSymlinkEntries(isolation.agentDir);
      } catch (err) {
        sessionEvidenceUnsafe = err instanceof Error ? err.message : String(err);
      }
    }
    const runnerStatus = classifyRunnerExecution({
      timedOut: run.timedOut,
      exitCode: run.code,
      signal: run.signal,
      spawnError: run.error,
      parseError,
      parseTruncated,
    });
    const processCaptureComplete = !parseError && !parseTruncated;
    const isolatedProcessComplete =
      processCaptureComplete && !run.timedOut && runnerStatus === "completed";
    let candidateIntegrity = null;
    let integrityStatus = "pending";
    if (isolated) {
      let status = "pending";
      if (!preCandidateDigest.ok || !postCandidateDigest.ok) {
        status = "unavailable";
      } else if (preCandidateDigest.digest !== postCandidateDigest.digest) {
        status = "changed";
      } else if (sessionEvidenceUnsafe) {
        status = "failed";
      }
      integrityStatus = status;
      candidateIntegrity = {
        candidateDigest: preCandidateDigest.ok ? preCandidateDigest.digest : null,
        postCheckDigest: postCandidateDigest.ok ? postCandidateDigest.digest : null,
      };
    }
    let outcome = evaluateCellOutcome({ runnerStatus, check, oracleCheck });
    if (isolated && integrityStatus !== "pending") {
      const reasons = [...new Set([...outcome.reasons, `candidate-integrity-${integrityStatus}`])];
      outcome = {
        ...outcome,
        status: outcome.status === "accepted" ? "failed" : outcome.status,
        accepted: false,
        passed: outcome.passed === true ? false : outcome.passed,
        reasons,
      };
    }
    if (isolated && sessionEvidenceUnsafe && !outcome.reasons.includes("isolation-unsafe-session-link")) {
      outcome = {
        ...outcome,
        status: outcome.status === "accepted" ? "failed" : outcome.status,
        accepted: false,
        passed: outcome.passed === true ? false : outcome.passed,
        reasons: [...outcome.reasons, "isolation-unsafe-session-link"],
      };
    }
    const overallPassed = outcome.passed;
    const hostAfter = readHostLoad();
    const protocol = {
      version: 1,
      ...(isolated ? { isolation: ISOLATED_WORKFLOW_PROTOCOL } : {}),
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
      instructionSha256,
      checkSha256,
      ...(task.caseManifest ? { testManifest: manifestSummary(task.caseManifest) } : {}),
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
      const parentSessionId = sessionEvidenceUnsafe ? null : extractSessionIdFromDir(sessionDir);
      const agentDirs = isolated ? [isolation.agentDir] : candidateAgentDirs(agentDir, envOverrides);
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
    const accountingCaptureComplete = isolated
      ? processCaptureComplete && !run.timedOut && !run.signal && !run.error && !sessionEvidenceUnsafe
      : processCaptureComplete;
    // An interrupted isolated process keeps its captured model/session evidence,
    // but its usage is not proven: report the observed tokens as unknown rather
    // than treating a timeout/signal as complete accounting.
    if (isolated && !isolatedProcessComplete && summary.usageAccounting && typeof summary.usageAccounting === "object") {
      summary.usageAccounting = { ...summary.usageAccounting, known: false };
    }
    const accounting = sanitizeRecordStrings(
      buildCellAccounting({
        protocolModel: model,
        summary,
        subagentAccounting,
        captureComplete: accountingCaptureComplete,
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
            ...(diffResult
              ? {
                  diff: {
                    path: path.relative(stateDir, diffResult.diffPath),
                    changedFiles: diffResult.changedFiles,
                    untrackedFiles: diffResult.untrackedFiles,
                    changedFileCount: diffResult.changedFiles.length + diffResult.untrackedFiles.length,
                  },
                }
              : diffEvidenceError
                ? { diff: null, diffError: redact(diffEvidenceError).slice(0, 200) }
                : {}),
          }
        : {}),
      startedAt,
      host: { before: hostBefore, after: hostAfter },
      protocol,
      humanInterventions: 0,
      rework: 0,
      wallMs: run.wallMs,
      status: outcome.status,
      runnerStatus,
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
      ...(candidateIntegrity ? { candidateIntegrity } : {}),
      overallPassed,
      acceptanceReasons: outcome.reasons,
      suite,
      parseError,
      parseTruncated,
      sessionDir,
      ...(isolated ? { agentDir: isolation.agentDir } : {}),
      stderrTail: redact(run.stderr).slice(-2000),
    };

    const evidenceSections = { capture: captureEvidence };
    if (isSkillsOnlyArm(arm)) {
      evidenceSections.skillsOnly = buildSkillsOnlyEvidence({
        manifest: skillsOnly?.manifest ?? null,
        skillLoads,
        ...(skillsOnly ? {} : { unavailableReason: "skills-only-manifest-unavailable" }),
      });
    }
    const recordWithEvidence = attachEvidenceEnvelope(record, {
      identity: evidenceIdentity,
      caseResults,
      sections: evidenceSections,
      requireCapture: true,
    });
    // Every string stored in the cell record gets both exact --env secret
    // replacement and secret-like pattern redaction, not only `accounting`.
    const storedRecord = sanitizeRecordStrings(recordWithEvidence, redact);
    fs.mkdirSync(stateDir, { recursive: true });
    const tmpFile = `${outFile}.tmp-${process.pid}`;
    fs.writeFileSync(tmpFile, `${JSON.stringify(storedRecord, null, 2)}\n`);
    fs.renameSync(tmpFile, outFile);
    return { skipped: false, outFile, record: storedRecord, captureAttempted };
  } finally {
    if (isolation && typeof isolation.cleanup === "function") {
      try {
        isolation.cleanup();
      } catch {
        // Best-effort sandbox cleanup; durable evidence lives outside it.
      }
    }
    worktree?.cleanup();
  }
}

function verdictLabel(cell) {
  const acceptance = evaluateCellAcceptance(cell);
  if (acceptance.status === "accepted") return "pass";
  if (acceptance.status === "timeout") return "TIMEOUT";
  if (acceptance.status === "blocked") return "BLOCKED";
  if (acceptance.status === "failed") {
    if (acceptance.runnerStatus && acceptance.runnerStatus !== "completed") {
      return `FAIL (${acceptance.runnerStatus})`;
    }
    return "FAIL";
  }
  if (acceptance.status === "unknown") {
    return acceptance.assessed ? "UNKNOWN" : "NOT ASSESSED";
  }
  return "NOT ASSESSED";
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
    verdictLabel(row),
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
      const terminal = terminalStopFromLedger(ledger);
      if (terminal) {
        throw authorizationFailure(
          terminalStopReasonCode(terminal),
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
  const terminal = terminalStopFromLedger(ledger);
  if (terminal) {
    return {
      ok: false,
      reason: terminalStopReasonCode(terminal),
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

function writeTerminalStop(session, stop, { outRoot, state, file }) {
  session.ledger.lastStop = stop;
  session.ledger.terminalStop = stop;
  writeAuthorizationLedger(session.paths, session.ledger);
  const stateDir = path.join(outRoot, state);
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(path.join(stateDir, file), `${JSON.stringify(stop, null, 2)}\n`);
}

function writeModelStop(session, stop, { outRoot, state }) {
  writeTerminalStop(session, stop, { outRoot, state, file: "model-stop.json" });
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

function recordEvidenceStop(session, { outRoot, state, details, unrunCells, runtime, cell = null }) {
  const auth = session.authorization;
  const runner = auth.scope.runner;
  const cells = buildStopCells(unrunCells, { state, runtime, runner });
  const stop = {
    schemaVersion: 1,
    kind: "evidence-stop",
    authorizationId: auth.id,
    state,
    stoppedAt: new Date().toISOString(),
    reason: "evidence-integrity",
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
  writeTerminalStop(session, stop, { outRoot, state, file: "evidence-stop.json" });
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

async function main(rawArgv, options = {}) {
  const captureDependency = normalizeCaptureDependency(options.captureDependency);
  const protectedStorage = normalizeProtectedStorage(options.protectedStorage);
  if (protectedStorage) {
    const startup = protectedStorage.startupCleanup();
    if (!startup || startup.ok !== true) {
      throw new Error("protected storage startup cleanup failed");
    }
  }
  let controlCommand = null;
  let argv = rawArgv;
  if (rawArgv[0] === "pause" || rawArgv[0] === "resume") {
    controlCommand = rawArgv[0];
    argv = rawArgv.slice(1);
    if (argv[0] !== undefined && !argv[0].startsWith("-")) {
      const planId = argv.shift();
      if (argv[0] !== undefined && !argv[0].startsWith("-") && controlCommand === "pause") {
        argv = ["--pause-after-task", argv.shift(), ...argv];
      }
      argv = ["--plan-id", planId, ...argv];
    }
  }
  const args = parseArgs(argv);
  if (args.help) {
    console.log(usage());
    return;
  }
  const isStubControl =
    controlCommand !== null ||
    args.stubPlan !== undefined ||
    args.stubStateDir !== undefined ||
    args.pauseAfterTask !== undefined ||
    args.continuationScope !== undefined ||
    args.planId !== undefined;
  if (isStubControl) {
    if (!args.stubStateDir) throw new Error("synthetic-state-dir-required");
    const onEvent = (event) => console.log(`stub-control ${JSON.stringify(event)}`);
    let result;
    if (controlCommand === "pause") {
      result = await pauseStubPlan({
        planId: args.planId,
        stateDir: args.stubStateDir,
        targetTaskId: args.pauseAfterTask,
        onEvent,
      });
    } else if (controlCommand === "resume") {
      result = await resumeStubPlan({
        planId: args.planId,
        stateDir: args.stubStateDir,
        scopeFile: args.continuationScope,
        planFile: args.stubPlan,
        onEvent,
      });
    } else if (args.stubPlan !== undefined) {
      result = await startStubPlan({
        planFile: args.stubPlan,
        stateDir: args.stubStateDir,
        planId: args.planId,
        pauseAfterTask: args.pauseAfterTask,
        onEvent,
      });
    } else {
      throw new Error("stub-plan-required");
    }
    console.log(`run-control ${JSON.stringify(result)}`);
    if (result.exitCode) {
      if (result.reason) console.error(`bench: ${result.reason}`);
      process.exitCode = result.exitCode;
    }
    return;
  }
  const skillsOnlyRuntime = resolveSkillsOnlyRuntime(args);
  validateIsolatedReviewFlags(args);
  if (args.list) {
    // The catalogue view: the effective repo (so `--repo` shows up here), and
    // nothing touched on disk, so this prints before any fixture exists.
    for (const task of resolveTaskRepos(loadTasks(args.tasksDir), { repoOverride: args.repo })) {
      console.log(`${task.id}\t${task.repo}\t${task.timeoutMs} ms\t${task.category ?? "-"}\t${task.snapshotTreeHash ?? "-"}`);
    }
    console.log(`arms\t${BENCH_ARMS.join(", ")}`);
    console.log(`candidate\t${CANDIDATE_ENV}=1 (opt-in, reversible; harness arm only)`);
    console.log(`skills-only\t${SKILLS_ONLY_ARM}=explicit opt-in synthetic offline only; live activation disabled (${SKILLS_ONLY_LIVE_STATUS.reason})`);
    console.log(`models\t${normalizeModels(args.models, args.runner).join(", ")}`);
    return;
  }
  if (skillsOnlyRuntime && !args.dryRun) {
    throw new Error(
      `skills-only-live-activation-disabled (${SKILLS_ONLY_LIVE_STATUS.reason})`,
    );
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
  const runtime = resolveArmRuntime(args);
  if (args.isolated || args.isolatedReview) {
    validateIsolatedReviewEligibility({ args, tasks, models, scope });
    const isolationAvailable = await assertIsolationAvailable();
    if (isolationAvailable === false || isolationAvailable?.available === false) {
      throw new Error(`${args.isolated ? "--isolated" : "--isolated-review"} isolation is unavailable`);
    }
  }
  preflightRepos(
    tasks.filter((task) => models.some((model) => cellWillRun(task, model, scope))),
    { allowDirty: Boolean(args.allowDirty), recheck: Boolean(args.recheck) },
  );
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
      const freshOnlyBits = args.freshOnly
        ? `\tfreshOnly=true\texcludedTools=${FRESH_ONLY_EXCLUDED_TOOLS.join(",")}`
        : "";
      const timeoutBits = args.timeout === 0 ? "\ttimeoutMs=0" : "";
      const skillsOnlyBits = skillsOnlyRuntime
        ? `\tskillsManifest=${skillsOnlyRuntime.manifest.id}:${skillsOnlyRuntime.manifest.digest}\tskillsLive=disabled:${SKILLS_ONLY_LIVE_STATUS.reason}`
        : "";
      let skillsInventory = null;
      if (skillsOnlyRuntime) {
        skillsInventory = inspectSkillsOnlyDryRunSandbox({
          task,
          model,
          state: args.state,
          args,
          runtime,
          skillsOnly: skillsOnlyRuntime,
        });
      }
      console.log(
        `${args.state}\t${modelSlug(model)}\t${task.id}\t${task.repo}\tarm=${runtime.recordArm}\tconfig=${configLabel}\tsnapshot=${task.snapshotTreeHash ?? "-"}\trevision=${revision.commit ?? "-"}${freshOnlyBits}${timeoutBits}${skillsOnlyBits}\t${routeBits.join("\t")}${willRun ? "" : "\tskip (exists; --force to rerun)"}`,
      );
      if (skillsInventory) {
        console.log(`skills-inventory\t${task.id}\t${JSON.stringify(skillsInventory)}`);
      }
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
          planFingerprint: authSession.recordHash ?? null,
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
          isolated: Boolean(args.isolated),
          freshOnly: Boolean(args.freshOnly),
          budgetContext,
          skillsOnly: skillsOnlyRuntime,
          captureDependency,
          protectedStorage,
          identityContext: budgetContext
            ? {
                authorizationId: budgetContext.authorizationId,
                planFingerprint: budgetContext.planFingerprint,
              }
            : null,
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
          console.log(`recheck (${verdictLabel(result.record)}${result.record.suite ? `, suite ${result.record.suite.passed}/${result.record.suite.failed}` : ""})`);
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
          `${(record.wallMs / 1000).toFixed(1)} s, ${record.metrics.toolCallCount} calls, ${record.metrics.tokens} tok, ${verdictLabel(record)}`,
        );
        if (paid && authSession) {
          const unrun = cells.slice(index + 1).filter(isPaidCell);
          const wrongModel = wrongModelStopForRecord(record, authSession.authorization);
          if (wrongModel) {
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
          const evidenceReasons = evidenceIntegrityReasons(record, {
            captureAttempted: result.captureAttempted === true,
            structured: Boolean(task.caseManifest),
          });
          if (evidenceReasons.length > 0) {
            const usageSignal = totalUsageSignal(record);
            if (!usageSignal.known) {
              const budget = checkAuthorizationBudget(authSession, { state: args.state, runtime, task, model });
              if (!budget.ok) {
                recordBudgetStop(authSession, {
                  outRoot: args.out,
                  state: args.state,
                  reason: budget.reason,
                  details: budget.details,
                  unrunCells: unrun,
                  runtime,
                });
                console.error(
                  `bench: budget stop: ${budget.reason}; unrun cells: ${unrun.length > 0 ? formatUnrunCells(unrun, args.state, runtime.recordArm) : "none"}`,
                );
                process.exitCode = 1;
                stopped = true;
                break;
              }
            }
            recordEvidenceStop(authSession, {
              outRoot: args.out,
              state: args.state,
              details: { reasons: evidenceReasons },
              unrunCells: unrun,
              runtime,
              cell: { task, model },
            });
            console.error(
              `bench: evidence stop: evidence-integrity (${evidenceReasons.join(",")}) (${task.id}, ${model}); unrun cells: ${unrun.length > 0 ? formatUnrunCells(unrun, args.state, runtime.recordArm) : "none"}`,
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

export async function runBenchmark(rawArgv = process.argv.slice(2), options = {}) {
  return main(rawArgv, options);
}

const invokedDirectly =
  typeof process.argv[1] === "string" &&
  path.resolve(process.argv[1]) === path.resolve(import.meta.filename);

if (invokedDirectly) {
  runBenchmark().catch((err) => {
    const message = err instanceof StubControlError ? err.reason : err instanceof Error ? err.message : String(err);
    console.error(`bench: ${message}`);
    process.exitCode = 1;
  });
}
