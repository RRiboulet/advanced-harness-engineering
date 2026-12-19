// Isolated detached Git worktree lifecycle for mutating benchmark cells.
//
// Shared by `tools/bench/run.mjs` (cell execution) and Ticket 04's
// `--validate-oracles` / `oracleCheck` overlay flow.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const activeWorktrees = new Map();
const activeChildPids = new Set();
let signalHandlersInstalled = false;

function sleepSyncMs(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    // SharedArrayBuffer unavailable; fall back to immediate escalation check.
  }
}

function isProcessGroupAlive(pid) {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

function handleTerminationSignal(signal) {
  const pids = [...activeChildPids];
  activeChildPids.clear();
  for (const pid of pids) {
    try {
      process.kill(-pid, "SIGTERM");
    } catch (err) {
      if (err?.code !== "ESRCH") {
        // Best-effort cleanup during signal teardown.
      }
    }
  }
  // Give process groups a brief grace period to exit cleanly, then escalate to SIGKILL.
  const deadline = Date.now() + 200;
  let alive = pids.filter(isProcessGroupAlive);
  while (alive.length > 0 && Date.now() < deadline) {
    sleepSyncMs(20);
    alive = alive.filter(isProcessGroupAlive);
  }
  for (const pid of alive) {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      // Already exited or inaccessible.
    }
  }
  for (const { sourceRepo, worktreePath } of [...activeWorktrees.values()]) {
    try {
      removeIsolatedWorktree(sourceRepo, worktreePath);
    } catch {
      // Best-effort cleanup during signal teardown.
    }
  }
  uninstallSignalHandlers();
  process.kill(process.pid, signal);
}

export function registerActiveChildPid(pid) {
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return;
  activeChildPids.add(pid);
  installSignalHandlers();
}

export function unregisterActiveChildPid(pid) {
  activeChildPids.delete(pid);
  if (activeChildPids.size === 0 && activeWorktrees.size === 0) {
    uninstallSignalHandlers();
  }
}

function installSignalHandlers() {
  if (signalHandlersInstalled) return;
  signalHandlersInstalled = true;
  process.on("SIGINT", handleTerminationSignal);
  process.on("SIGTERM", handleTerminationSignal);
}

function uninstallSignalHandlers() {
  if (!signalHandlersInstalled) return;
  signalHandlersInstalled = false;
  process.off("SIGINT", handleTerminationSignal);
  process.off("SIGTERM", handleTerminationSignal);
}

/**
 * Validate that a git ref is non-empty and does not start with a leading hyphen
 * (which git would interpret as a CLI option).
 */
export function validateGitRef(ref, label = "ref") {
  const trimmed = String(ref ?? "").trim();
  if (!trimmed) {
    throw new Error(`${label} must be a non-empty string`);
  }
  if (trimmed.startsWith("-")) {
    throw new Error(`${label} must not start with "-": ${trimmed}`);
  }
  return trimmed;
}

/**
 * Verify that `baseRef` resolves to a commit in `sourceRepo` and return its SHA.
 */
export function resolveBaseRef(sourceRepo, baseRef = "HEAD") {
  const ref = validateGitRef(baseRef ?? "HEAD", "baseRef");
  const res = spawnSync("git", ["-C", sourceRepo, "rev-parse", "--verify", `${ref}^{commit}`], {
    encoding: "utf8",
  });
  if (res.status !== 0) {
    const detail = (res.stderr || res.stdout || "").trim();
    throw new Error(`cannot resolve baseRef "${ref}" in ${sourceRepo}${detail ? `: ${detail}` : ""}`);
  }
  return res.stdout.trim();
}

/**
 * Create a temporary detached Git worktree at `baseRef` (default `HEAD`),
 * optionally symlink `.venv` from `sourceRepo` when `symlinkVenv: true`,
 * and register it for signal-safe cleanup.
 */
export function createIsolatedWorktree(sourceRepo, { baseRef = "HEAD", symlinkVenv = false } = {}) {
  const ref = validateGitRef(baseRef ?? "HEAD", "baseRef");
  const head = resolveBaseRef(sourceRepo, ref);
  const worktreePath = fs.mkdtempSync(path.join(os.tmpdir(), "bench-wt-"));

  activeWorktrees.set(worktreePath, { sourceRepo, worktreePath });
  installSignalHandlers();

  try {
    const add = spawnSync("git", ["-C", sourceRepo, "worktree", "add", "--detach", worktreePath, head], {
      encoding: "utf8",
    });
    if (add.status !== 0) {
      const detail = (add.stderr || add.stdout || "").trim();
      throw new Error(`git worktree add failed for ${sourceRepo} at ${ref}: ${detail}`);
    }

    if (symlinkVenv) {
      const sourceVenv = path.join(sourceRepo, ".venv");
      const targetVenv = path.join(worktreePath, ".venv");
      const targetExists = (() => {
        try {
          fs.lstatSync(targetVenv);
          return true;
        } catch {
          return false;
        }
      })();
      if (fs.existsSync(sourceVenv) && !targetExists) {
        fs.symlinkSync(sourceVenv, targetVenv, "dir");
      }
    }
  } catch (err) {
    removeIsolatedWorktree(sourceRepo, worktreePath);
    throw err;
  }

  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    removeIsolatedWorktree(sourceRepo, worktreePath);
  };

  return { path: worktreePath, ref, head, cleanup };
}

/**
 * Capture `git diff <baseHead>` and untracked files (`git status --porcelain -uall`)
 * from `worktreePath`, writing the unified diff (including `--no-index` diffs
 * for untracked files) to `diffOutPath`.
 */
export function captureWorktreeDiff(worktreePath, diffOutPath, { baseHead = "HEAD", redact } = {}) {
  const base = String(baseHead || "HEAD").trim() || "HEAD";
  fs.mkdirSync(path.dirname(diffOutPath), { recursive: true });

  const diffRes = spawnSync("git", ["-C", worktreePath, "diff", base], {
    encoding: "utf8",
    maxBuffer: 40 * 1024 * 1024,
  });
  if (diffRes.status !== 0) {
    const detail = (diffRes.stderr || diffRes.stdout || "").trim();
    throw new Error(`git diff ${base} failed in ${worktreePath}: ${detail}`);
  }
  let diffText = diffRes.stdout ?? "";

  const namesRes = spawnSync("git", ["-C", worktreePath, "diff", "--name-only", base], {
    encoding: "utf8",
  });
  const changedFiles = (namesRes.stdout ?? "")
    .split("\n")
    .map((line) => line.replace(/\r$/, ""))
    .filter(Boolean);

  const statusRes = spawnSync("git", ["-C", worktreePath, "status", "--porcelain", "-z", "-uall"], {
    encoding: "utf8",
  });
  const rawEntries = (statusRes.stdout ?? "").split("\0");
  const rawUntracked = [];
  for (let i = 0; i < rawEntries.length; i++) {
    const entry = rawEntries[i];
    if (!entry) continue;
    if (entry.startsWith("?? ")) {
      rawUntracked.push(entry.slice(3));
    } else if (entry.length >= 2 && (entry[0] === "R" || entry[0] === "C" || entry[1] === "R" || entry[1] === "C")) {
      // Porcelain -z emits an extra NUL-terminated original path for renames/copies.
      i++;
    }
  }
  const untrackedFiles = rawUntracked.filter((file) => {
      if (file === ".venv") {
        try {
          return !fs.lstatSync(path.join(worktreePath, ".venv")).isSymbolicLink();
        } catch {
          return true;
        }
      }
      return true;
    });

  for (const file of untrackedFiles) {
    const untrackedDiff = spawnSync("git", ["-C", worktreePath, "diff", "--no-index", "--", "/dev/null", file], {
      encoding: "utf8",
      maxBuffer: 40 * 1024 * 1024,
    });
    if (untrackedDiff.status !== 0 && untrackedDiff.status !== 1) {
      const detail = (untrackedDiff.stderr || untrackedDiff.stdout || "").trim();
      throw new Error(`git diff --no-index /dev/null ${file} failed in ${worktreePath}: ${detail}`);
    }
    const patch = untrackedDiff.stdout ?? "";
    if (patch) {
      if (diffText && !diffText.endsWith("\n")) diffText += "\n";
      diffText += patch;
    }
  }

  if (typeof redact === "function") {
    diffText = redact(diffText);
  }
  fs.writeFileSync(diffOutPath, diffText);

  return { diffPath: diffOutPath, changedFiles, untrackedFiles };
}

/**
 * Check out `overlayPaths` from `targetRef` into `worktreePath`.
 * Used for stage-2 `oracleCheck` grading and `--validate-oracles`.
 */
export function overlayPathsFromRef(worktreePath, targetRef, overlayPaths) {
  const ref = validateGitRef(targetRef, "targetRef");
  if (!Array.isArray(overlayPaths) || overlayPaths.length === 0) {
    throw new Error("overlayPathsFromRef requires a non-empty overlayPaths array");
  }
  const res = spawnSync("git", ["-C", worktreePath, "checkout", ref, "--", ...overlayPaths], {
    encoding: "utf8",
  });
  if (res.status !== 0) {
    const detail = (res.stderr || res.stdout || "").trim();
    throw new Error(`git checkout ${ref} -- ${overlayPaths.join(" ")} failed in ${worktreePath}: ${detail}`);
  }
}

/**
 * Remove a temporary worktree forcefully, falling back to `rmSync` +
 * `git worktree prune` so zero leftover worktrees remain.
 */
export function removeIsolatedWorktree(sourceRepo, worktreePath) {
  activeWorktrees.delete(worktreePath);
  if (activeWorktrees.size === 0 && activeChildPids.size === 0) {
    uninstallSignalHandlers();
  }

  spawnSync("git", ["-C", sourceRepo, "worktree", "remove", "--force", worktreePath], {
    encoding: "utf8",
  });
  if (fs.existsSync(worktreePath)) {
    fs.rmSync(worktreePath, { recursive: true, force: true });
  }
  spawnSync("git", ["-C", sourceRepo, "worktree", "prune"], {
    encoding: "utf8",
  });
}
