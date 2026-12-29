// Reproducible benchmark fixtures.
//
// A fixture is either a committed source directory under
// tools/bench/fixtures/<name>/ or a clean archive of a pinned repository commit.
// The first time a task referencing it runs (including --dry-run), it is
// materialized as a standalone clean Git repository at the manifest path under
// .worktrees/. The manifest records the expected Git tree hash; an existing
// fixture is refused when dirty or when its tree hash does not match. Nothing
// here calls a model or touches the network.

import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

const DEFAULT_REPO_ROOT = path.resolve(import.meta.dirname, "../../..");
const FIXTURE_ROOT = path.join(DEFAULT_REPO_ROOT, "tools", "bench", "fixtures");
const MANIFEST_PATH = path.join(FIXTURE_ROOT, "manifest.json");
const FIXED_DATE = "2026-12-28T00:00:00Z";
const FIXED_NAME = "Bench Fixture";
const FIXED_EMAIL = "bench@example.invalid";

function isolatedGitEnv(extra = {}) {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith("GIT_")) env[key] = value;
  }
  return {
    ...env,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_SYSTEM: "/dev/null",
    GIT_AUTHOR_NAME: FIXED_NAME,
    GIT_AUTHOR_EMAIL: FIXED_EMAIL,
    GIT_COMMITTER_NAME: FIXED_NAME,
    GIT_COMMITTER_EMAIL: FIXED_EMAIL,
    GIT_AUTHOR_DATE: FIXED_DATE,
    GIT_COMMITTER_DATE: FIXED_DATE,
    ...extra,
  };
}

function git(args, cwd) {
  return spawnSync("git", args, { cwd, encoding: "utf8", env: isolatedGitEnv() });
}

export function loadFixtureManifest() {
  if (!fs.existsSync(MANIFEST_PATH)) {
    throw new Error(`fixture manifest does not exist: ${MANIFEST_PATH}`);
  }
  const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, "utf8"));
  if (!manifest || typeof manifest !== "object" || !manifest.fixtures || typeof manifest.fixtures !== "object") {
    throw new Error(`fixture manifest is invalid: ${MANIFEST_PATH}`);
  }
  return manifest;
}

function fixtureTarget(spec, repoRoot) {
  if (!spec || typeof spec.path !== "string" || !spec.path.trim()) {
    throw new Error("fixture manifest entry has no path");
  }
  return path.resolve(repoRoot, spec.path);
}

function treeHashOf(repo) {
  const res = git(["rev-parse", "HEAD^{tree}"], repo);
  return res.status === 0 ? res.stdout.trim() : null;
}

function fixtureDirtyEntries(repo) {
  const res = git(["status", "--porcelain"], repo);
  if (res.status !== 0) {
    throw new Error(`${repo} is not a Git repository: ${(res.stderr || res.stdout || "").trim()}`);
  }
  return res.stdout
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
}

function materializeFixture(name, spec, target, repoRoot) {
  if (fs.existsSync(target)) {
    throw new Error(`fixture "${name}" target path already exists and is not usable: ${target}`);
  }
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.mkdirSync(target, { recursive: true });
  try {
    if (spec.source === "files") {
      const source = path.join(FIXTURE_ROOT, spec.dir ?? name);
      if (!fs.existsSync(source) || !fs.statSync(source).isDirectory()) {
        throw new Error(`fixture "${name}" source directory does not exist: ${source}`);
      }
      fs.cpSync(source, target, { recursive: true });
    } else if (spec.source === "repo-archive") {
      if (typeof spec.ref !== "string" || !spec.ref.trim() || spec.ref.trim().startsWith("-")) {
        throw new Error(`fixture "${name}" has an invalid repo-archive ref`);
      }
      const archive = spawnSync("git", ["-C", repoRoot, "archive", "--format=tar", spec.ref], {
        maxBuffer: 512 * 1024 * 1024,
        env: isolatedGitEnv(),
      });
      if (archive.status !== 0) {
        throw new Error(
          `fixture "${name}": git archive ${spec.ref} failed: ${archive.stderr?.toString("utf8").trim() || archive.status}`,
        );
      }
      const extract = spawnSync("tar", ["-x", "-C", target], { input: archive.stdout });
      if (extract.status !== 0) {
        throw new Error(
          `fixture "${name}": tar extraction failed: ${extract.stderr?.toString("utf8").trim() || extract.status}`,
        );
      }
    } else {
      throw new Error(`fixture "${name}" has unsupported source "${spec.source}"`);
    }

    const init = git(["init", "-q"], target);
    if (init.status !== 0) throw new Error(`fixture "${name}": git init failed: ${(init.stderr || "").trim()}`);
    const add = git(["add", "-A"], target);
    if (add.status !== 0) throw new Error(`fixture "${name}": git add failed: ${(add.stderr || "").trim()}`);
    const commit = git(["commit", "-q", "-m", `fixture: ${name}`], target);
    if (commit.status !== 0) throw new Error(`fixture "${name}": git commit failed: ${(commit.stderr || "").trim()}`);
  } catch (err) {
    fs.rmSync(target, { recursive: true, force: true });
    throw err;
  }
}

/**
 * Ensure one fixture exists as a clean Git repository at its manifest path and
 * matches the manifest tree hash. Missing fixtures are materialized; dirty or
 * drifted fixtures are refused with a fix instead of being reset silently.
 */
export function ensureFixture(name, { manifest = loadFixtureManifest(), repoRoot = DEFAULT_REPO_ROOT } = {}) {
  const spec = manifest.fixtures?.[name];
  if (!spec) throw new Error(`unknown fixture "${name}"`);
  const target = fixtureTarget(spec, repoRoot);

  if (fs.existsSync(target)) {
    if (!fs.statSync(target).isDirectory()) {
      throw new Error(`fixture "${name}" at ${target} is not a directory`);
    }
    const entries = fixtureDirtyEntries(target);
    if (entries.length > 0) {
      const shown = entries.slice(0, 3).join(", ");
      const more = entries.length > 3 ? `, +${entries.length - 3} more` : "";
      throw new Error(
        `fixture "${name}" at ${target} is dirty (${shown}${more}). Fix: remove or clean the fixture directory so it can be rematerialized from committed fixtures, or commit/revert those changes`,
      );
    }
    const actual = treeHashOf(target);
    if (spec.treeHash && actual !== spec.treeHash) {
      throw new Error(
        `fixture "${name}" at ${target} tree hash ${actual ?? "(unknown)"} does not match manifest treeHash ${spec.treeHash}. Fix: remove the fixture directory so it is rematerialized from committed fixtures`,
      );
    }
    return { name, path: target, treeHash: actual, created: false };
  }

  materializeFixture(name, spec, target, repoRoot);
  const actual = treeHashOf(target);
  if (!actual || (spec.treeHash && actual !== spec.treeHash)) {
    fs.rmSync(target, { recursive: true, force: true });
    throw new Error(
      `fixture "${name}" materialized tree hash ${actual ?? "(unknown)"} does not match manifest treeHash ${spec.treeHash ?? "(missing)"}`,
    );
  }
  return { name, path: target, treeHash: actual, created: true };
}

/**
 * Ensure the fixtures needed by selected resolved tasks before preflight.
 * A --repo override replaces every task's workspace, so no fixture is needed.
 */
export function ensureTaskFixtures(tasks, { repoOverride, manifest = loadFixtureManifest(), repoRoot = DEFAULT_REPO_ROOT } = {}) {
  if (repoOverride) return [];
  if (!manifest || typeof manifest.fixtures !== "object") {
    throw new Error("fixture manifest is invalid");
  }
  const pathToName = new Map();
  for (const [name, spec] of Object.entries(manifest.fixtures)) {
    pathToName.set(path.resolve(repoRoot, spec.path), name);
  }
  const ensured = [];
  const seen = new Set();
  for (const task of tasks) {
    const resolvedRepo = path.resolve(task.repo);
    const name = task.fixture ?? pathToName.get(resolvedRepo);
    if (!name) continue;
    const spec = manifest.fixtures[name];
    if (!spec) throw new Error(`${task.id}: unknown fixture "${name}"`);
    const expected = path.resolve(repoRoot, spec.path);
    if (resolvedRepo !== expected) {
      throw new Error(
        `${task.id}: repo ${resolvedRepo} does not match fixture "${name}" path ${expected}`,
      );
    }
    if (task.snapshotTreeHash && spec.treeHash && task.snapshotTreeHash !== spec.treeHash) {
      throw new Error(
        `${task.id}: snapshotTreeHash ${task.snapshotTreeHash} does not match fixture "${name}" treeHash ${spec.treeHash}`,
      );
    }
    if (seen.has(resolvedRepo)) continue;
    seen.add(resolvedRepo);
    ensured.push(ensureFixture(name, { manifest, repoRoot }));
  }
  return ensured;
}
