// Task definitions for the harness A/B. One JSON file per task so a diff to a
// task is a diff to one small file, and no YAML dependency is needed.
//
// Required: id, repo, prompt, timeoutMs.
// The check is optional and may use:
//   expectAnswerContains: string[]  - every string must appear in the final answer
//   command: string                 - bash -lc, run in `repo` after the run
//   expectContains: string[]        - every string must appear in the command output
//   expectExit: number              - the command's exit code must match
//
// Read-only tasks run directly in `repo` (the runner refuses a dirty repo
// unless --allow-dirty). Tasks that mutate the repository must set
// `"isolatedWorktree": true` so each cell runs in its own detached worktree.
//
// `repo` is recorded either relative to the repository root or as an absolute
// path, and `--repo` overrides both for one invocation. Relative is the form the
// recorded tasks use, and that is a deliberate choice rather than a convenience:
// a flag alone would leave the recorded set unrunnable by default, because an
// absolute path under one machine's agent directory names a checkout that exists
// nowhere else — not in another clone, not in this repository's own container.
// Fixture-backed paths under `.worktrees/` are materialized from the committed
// fixture manifest, and `--repo <path>` still wins over them, so the same
// recorded set can be pointed at any clean checkout without editing every task.
// Absolute paths are still accepted for a workspace genuinely outside this
// repository, and `.` means the repository root.
//
// Optional metadata: `category` (one of the 12 BENCH-02 categories), `fixture`
// (a manifest fixture name), and `snapshotTreeHash` (the expected clean Git tree
// hash for that fixture).

import fs from "node:fs";
import path from "node:path";
import { freezeCaseManifest } from "./case-results.mjs";

const REQUIRED = ["id", "repo", "prompt", "timeoutMs"];

/** The 12 BENCH-02 coverage categories, one or more committed tasks each. */
export const REQUIRED_CATEGORIES = [
  "explanation",
  "typo",
  "single-file-bug",
  "regression-test",
  "cross-file-change",
  "refactor",
  "diagnosis",
  "multi-ticket-feature",
  "review",
  "resume",
  "onboarding",
  "large-repository-work",
];

/** The directory holding `tools/` — what a relative `repo` resolves against. */
export const REPO_ROOT = path.resolve(import.meta.dirname, "../../..");

/**
 * Where a task runs: `--repo` when given, else the task's own `repo` — absolute
 * as written, relative against the repository root. One function for both so the
 * precedence is stated once and cannot drift between `--list`, `--dry-run` and a
 * real run.
 */
export function resolveRepo(repo, { repoOverride, repoRoot = REPO_ROOT } = {}) {
  if (repoOverride) return path.resolve(repoOverride);
  if (path.isAbsolute(repo)) return path.resolve(repo);
  return path.resolve(repoRoot, repo);
}

/**
 * Resolve every task's repo once, keeping what the file said (`repoConfigured`)
 * and which flag chose it (`repoOverride`) so a result file says where it ran
 * and why.
 */
export function resolveTaskRepos(tasks, { repoOverride, repoRoot = REPO_ROOT } = {}) {
  const override = repoOverride ? path.resolve(repoOverride) : null;
  return tasks.map((task) => ({
    ...task,
    repo: resolveRepo(task.repo, { repoOverride: override, repoRoot }),
    repoConfigured: task.repo,
    repoOverride: override,
  }));
}

/** Load every *.json task in a directory, validating the fields the runner uses. */
export function loadTasks(dir) {
  if (!fs.existsSync(dir)) {
    throw new Error(`tasks directory does not exist: ${dir}`);
  }
  if (!fs.statSync(dir).isDirectory()) {
    throw new Error(`tasks directory is not a directory: ${dir}`);
  }
  const files = fs
    .readdirSync(dir)
    .filter((name) => name.endsWith(".json"))
    .sort();

  if (files.length === 0) throw new Error(`no task definitions in ${dir}`);

  const tasks = [];
  const seen = new Set();
  for (const file of files) {
    const full = path.join(dir, file);
    let task;
    try {
      task = JSON.parse(fs.readFileSync(full, "utf8"));
    } catch (err) {
      throw new Error(`${full}: invalid JSON: ${err instanceof Error ? err.message : String(err)}`);
    }
    for (const key of REQUIRED) {
      if (!(key in task)) throw new Error(`${full}: missing required field "${key}"`);
    }
    if (typeof task.id !== "string" || !/^[a-z0-9][a-z0-9-]*$/.test(task.id)) {
      throw new Error(`${full}: id must be a lowercase slug`);
    }
    if (seen.has(task.id)) throw new Error(`${full}: duplicate id "${task.id}"`);
    seen.add(task.id);
    if (!Number.isFinite(task.timeoutMs) || task.timeoutMs <= 0) {
      throw new Error(`${full}: timeoutMs must be a positive number`);
    }
    if (task.check && typeof task.check !== "object") {
      throw new Error(`${full}: check must be an object`);
    }
    if (task.caseManifest !== undefined) {
      try {
        task.caseManifest = freezeCaseManifest(task.caseManifest);
      } catch (err) {
        throw new Error(`${full}: ${err instanceof Error ? err.message : String(err)}`);
      }
      if (task.check !== undefined) {
        throw new Error(
          `${full}: structured caseManifest uses per-case manifest commands and forbids a task-level check`,
        );
      }
    }
    if (task.isolatedWorktree !== undefined && typeof task.isolatedWorktree !== "boolean") {
      throw new Error(`${full}: isolatedWorktree must be a boolean`);
    }
    if (task.category !== undefined) {
      if (typeof task.category !== "string" || !REQUIRED_CATEGORIES.includes(task.category)) {
        throw new Error(`${full}: category must be one of ${REQUIRED_CATEGORIES.join(", ")}`);
      }
    }
    if (task.fixture !== undefined && (typeof task.fixture !== "string" || !task.fixture.trim())) {
      throw new Error(`${full}: fixture must be a non-empty string`);
    }
    if (task.snapshotTreeHash !== undefined && !/^[0-9a-f]{40}$/.test(String(task.snapshotTreeHash))) {
      throw new Error(`${full}: snapshotTreeHash must be a 40-character lowercase hex Git tree hash`);
    }
    if (task.baseRef !== undefined) {
      if (typeof task.baseRef !== "string" || task.baseRef.trim().length === 0) {
        throw new Error(`${full}: baseRef must be a non-empty string`);
      }
      if (task.baseRef.trim().startsWith("-")) {
        throw new Error(`${full}: baseRef must not start with "-"`);
      }
    }
    if (task.oracleCheck !== undefined) {
      if (typeof task.oracleCheck !== "object" || task.oracleCheck === null || Array.isArray(task.oracleCheck)) {
        throw new Error(`${full}: oracleCheck must be an object`);
      }
      if (task.isolatedWorktree !== true) {
        throw new Error(`${full}: oracleCheck requires isolatedWorktree: true`);
      }
      const oc = task.oracleCheck;
      if (typeof oc.targetRef !== "string" || oc.targetRef.trim().length === 0) {
        throw new Error(`${full}: oracleCheck.targetRef must be a non-empty string`);
      }
      if (oc.targetRef.trim().startsWith("-")) {
        throw new Error(`${full}: oracleCheck.targetRef must not start with "-"`);
      }
      if (!Array.isArray(oc.overlayPaths) || oc.overlayPaths.length === 0) {
        throw new Error(`${full}: oracleCheck.overlayPaths must be a non-empty array of relative path strings`);
      }
      for (const p of oc.overlayPaths) {
        if (typeof p !== "string" || p.trim().length === 0 || path.isAbsolute(p) || p.startsWith("/")) {
          throw new Error(`${full}: oracleCheck.overlayPaths entries must be non-empty relative path strings`);
        }
        if (p.includes("..") || /[*?[]/.test(p) || p.includes(":(")) {
          throw new Error(
            `${full}: oracleCheck.overlayPaths entry "${p}" must not contain "..", glob characters (*, ?, [), or Git pathspec magic (:()`,
          );
        }
      }
      if (typeof oc.command !== "string" || oc.command.trim().length === 0) {
        throw new Error(`${full}: oracleCheck.command must be a non-empty string`);
      }
      if (oc.expectExit !== undefined && !Number.isInteger(oc.expectExit)) {
        throw new Error(`${full}: oracleCheck.expectExit must be an integer`);
      }
      if (oc.expectContains !== undefined && typeof oc.expectContains !== "string") {
        throw new Error(`${full}: oracleCheck.expectContains must be a string`);
      }
      if (oc.qualityCommand !== undefined && (typeof oc.qualityCommand !== "string" || oc.qualityCommand.trim().length === 0)) {
        throw new Error(`${full}: oracleCheck.qualityCommand must be a non-empty string`);
      }
    }
    tasks.push({
      ...task,
      isolatedWorktree: task.isolatedWorktree ?? false,
      file: full,
    });
  }
  return tasks;
}

/** Select tasks by comma-separated id, or all of them. */
export function selectTasks(tasks, spec) {
  if (!spec || spec === "all") return tasks;
  const wanted = String(spec)
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean);
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const missing = wanted.filter((id) => !byId.has(id));
  if (missing.length > 0) throw new Error(`unknown task id(s): ${missing.join(", ")}`);
  return wanted.map((id) => byId.get(id));
}

/** Replace {{name}} placeholders in a prompt. Unknown names are left alone. */
export function renderPrompt(prompt, vars) {
  return prompt.replace(/\{\{([a-zA-Z0-9_-]+)\}\}/g, (whole, name) =>
    Object.hasOwn(vars, name) ? String(vars[name]) : whole,
  );
}
