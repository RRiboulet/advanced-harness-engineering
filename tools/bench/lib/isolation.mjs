// Permanent opt-in bubblewrap isolation for benchmark Pi cells.
//
// The sandbox is a direct Linux bubblewrap invocation (no PATH shims and no
// unsandboxed fallback): model cells get an explicit private worker agent dir,
// read-only trusted Pi config/credential binds, the approved delegation config
// and read-only harness runtime modules, while grader checks run with no
// network and no agent credentials. The worker agent dir is created beside the
// parent session dir at the same absolute host/sandbox path so subagent
// evidence is durable even if the outer process is killed.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  SKILLS_ONLY_SANDBOX_ROOT,
  isSkillsOnlyArm,
  validateSkillsOnlyArmSelection,
  validateSkillsOnlyModelArgs,
} from "./skills-only.mjs";

const BWRAP_BINARY = "/usr/bin/bwrap";
const PI_BINARY = "/usr/bin/pi";
const BASH_BINARY = "/usr/bin/bash";
const SANDBOX_HOME = "/home/ubuntu";
const APPROVED_DELEGATION_BASENAME = "wave21-typo-delegation.json";
const MAX_GIT_FILE_BYTES = 4096;
const TASK_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

const PROFILE_FILES = Object.freeze([
  Object.freeze({ name: "settings.json", required: true, jsonConfig: true }),
  Object.freeze({ name: "auth.json", required: false, jsonConfig: false }),
  Object.freeze({ name: "models.json", required: false, jsonConfig: false }),
  Object.freeze({ name: "models-store.json", required: false, jsonConfig: false }),
  Object.freeze({ name: "trust.json", required: false, jsonConfig: false }),
  Object.freeze({ name: "orchestrator-delegation.json", required: false, jsonConfig: true }),
]);

const REPO_RUNTIME_ENTRIES = Object.freeze([
  "package.json",
  ".pi/settings.json",
  ".pi/extensions",
  ".pi/lib",
  "skills",
  "node_modules",
]);

const TEST_RUNTIME_DIRECTORY_NAMES = Object.freeze(new Set(["test", "tests", "__tests__"]));
const TEST_RUNTIME_FILE_NAME_RE = /\.(?:test|spec)\.[cm]?[jt]sx?$/i;

const DOCKER_BINARY_MASKS = Object.freeze([
  "/usr/bin/docker",
  "/usr/bin/dockerd",
  "/usr/bin/docker-proxy",
  "/usr/bin/docker-init",
  "/usr/bin/containerd",
  "/usr/bin/runc",
]);

function isolationError(message) {
  return new Error(`benchmark isolation: ${message}`);
}

function assertLinuxExecutable(filePath, label) {
  let st;
  try {
    st = fs.statSync(filePath);
  } catch {
    throw isolationError(`${label} is missing at ${filePath}`);
  }
  if (!st.isFile()) throw isolationError(`${label} at ${filePath} is not a regular file`);
  try {
    fs.accessSync(filePath, fs.constants.X_OK);
  } catch {
    throw isolationError(`${label} at ${filePath} is not executable`);
  }
}

function readHostPidNamespace() {
  try {
    return fs.readlinkSync("/proc/self/ns/pid");
  } catch {
    throw isolationError("cannot read /proc/self/ns/pid");
  }
}

function assertNotNul(value, label) {
  if (value.includes("\0")) throw isolationError(`${label} contains NUL`);
}

function isInside(parent, child) {
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function isStrictInside(parent, child) {
  const rel = path.relative(parent, child);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function canonicalExistingPath(input, label, expectedType) {
  if (typeof input !== "string" || !input.trim()) {
    throw isolationError(`${label} must be a non-empty absolute path`);
  }
  assertNotNul(input, label);
  if (!path.isAbsolute(input)) throw isolationError(`${label} must be an absolute path`);
  const resolved = path.resolve(input);
  let real;
  try {
    real = fs.realpathSync(resolved);
  } catch {
    throw isolationError(`${label} does not exist: ${resolved}`);
  }
  if (real !== resolved) {
    throw isolationError(`${label} must not traverse a symlink: ${resolved}`);
  }
  let st;
  try {
    st = fs.lstatSync(real);
  } catch {
    throw isolationError(`${label} cannot be inspected: ${real}`);
  }
  if (expectedType === "dir" && !st.isDirectory()) {
    throw isolationError(`${label} must be a directory: ${real}`);
  }
  if (expectedType === "file" && !st.isFile()) {
    throw isolationError(`${label} must be a regular file: ${real}`);
  }
  if (expectedType === "dir" && st.isSymbolicLink()) {
    throw isolationError(`${label} must not be a symlink: ${real}`);
  }
  if (expectedType === "file" && st.isSymbolicLink()) {
    throw isolationError(`${label} must not be a symlink: ${real}`);
  }
  return real;
}

function readSmallRegularText(filePath, label) {
  let st;
  try {
    st = fs.lstatSync(filePath);
  } catch {
    throw isolationError(`${label} is missing: ${filePath}`);
  }
  if (!st.isFile() || st.isSymbolicLink()) {
    throw isolationError(`${label} must be a regular file: ${filePath}`);
  }
  if (st.size > MAX_GIT_FILE_BYTES) {
    throw isolationError(`${label} is too large: ${filePath}`);
  }
  let text;
  try {
    text = fs.readFileSync(filePath, "utf8");
  } catch {
    throw isolationError(`${label} cannot be read: ${filePath}`);
  }
  return text;
}

function validateTaskId(taskId) {
  if (typeof taskId !== "string" || !TASK_ID_RE.test(taskId)) {
    throw isolationError("taskId must match /^[A-Za-z0-9][A-Za-z0-9._-]*$/");
  }
  return taskId;
}

function validateLinkedWorktree({ cwd, repoRoot, taskId }) {
  const repoRootReal = canonicalExistingPath(repoRoot, "repoRoot", "dir");
  const cwdReal = canonicalExistingPath(cwd, "cwd", "dir");

  if (isInside(repoRootReal, cwdReal)) {
    throw isolationError("cwd must be a linked worktree outside the benchmark repository root");
  }
  if (!path.basename(cwdReal).startsWith("bench-wt-")) {
    throw isolationError("cwd must be a temporary bench-wt-* linked worktree");
  }
  let tmpReal = "/tmp";
  try {
    tmpReal = fs.realpathSync(os.tmpdir());
  } catch {
    tmpReal = path.resolve(os.tmpdir());
  }
  const cwdParent = path.dirname(cwdReal);
  if (cwdParent !== tmpReal && cwdParent !== "/tmp") {
    throw isolationError("cwd must live directly under the temporary worktree directory");
  }

  const gitFilePath = path.join(cwdReal, ".git");
  let gitFileLstat;
  try {
    gitFileLstat = fs.lstatSync(gitFilePath);
  } catch {
    throw isolationError(`linked worktree is missing .git file: ${cwdReal}`);
  }
  if (gitFileLstat.isSymbolicLink() || !gitFileLstat.isFile()) {
    throw isolationError(`linked worktree .git must be a regular protected file: ${cwdReal}`);
  }
  const gitFileText = readSmallRegularText(gitFilePath, "linked worktree .git file");
  const match = /^gitdir:\s*(\/[^\r\n]+)\r?\n?$/.exec(gitFileText);
  if (!match) {
    throw isolationError("linked worktree .git file has an invalid gitdir line");
  }
  const declaredGitDir = match[1].trim();
  if (!path.isAbsolute(declaredGitDir)) {
    throw isolationError("linked worktree gitdir must be absolute");
  }
  assertNotNul(declaredGitDir, "linked worktree gitdir");
  const declaredResolved = path.resolve(declaredGitDir);
  let gitDirReal;
  try {
    gitDirReal = fs.realpathSync(declaredResolved);
  } catch {
    throw isolationError(`linked worktree gitdir does not exist: ${declaredResolved}`);
  }
  if (gitDirReal !== declaredResolved) {
    throw isolationError("linked worktree gitdir must not traverse a symlink");
  }
  let gitDirLstat;
  try {
    gitDirLstat = fs.lstatSync(gitDirReal);
  } catch {
    throw isolationError(`linked worktree gitdir cannot be inspected: ${gitDirReal}`);
  }
  if (!gitDirLstat.isDirectory() || gitDirLstat.isSymbolicLink()) {
    throw isolationError("linked worktree gitdir must be a directory");
  }
  if (!fs.existsSync(path.join(gitDirReal, "HEAD"))) {
    throw isolationError("linked worktree gitdir is missing HEAD");
  }

  const fixtureDir = path.join(repoRootReal, ".worktrees", "bench-fixtures", taskId);
  const fixtureDirReal = canonicalExistingPath(fixtureDir, "fixture repository", "dir");
  const fixtureGitDir = path.join(fixtureDirReal, ".git");
  const fixtureGitReal = canonicalExistingPath(fixtureGitDir, "fixture git metadata", "dir");
  const worktreesRoot = path.join(fixtureGitReal, "worktrees");
  const relGit = path.relative(worktreesRoot, gitDirReal);
  if (
    !relGit ||
    relGit.startsWith("..") ||
    path.isAbsolute(relGit) ||
    relGit.includes(path.sep)
  ) {
    throw isolationError("linked worktree gitdir is not under the matching fixture git metadata");
  }

  return { repoRootReal, cwdReal, gitFilePath, fixtureGitReal, gitDirReal };
}

function validateSessionDir({ sessionDir, repoRootReal, taskId }) {
  const sessionReal = canonicalExistingPath(sessionDir, "sessionDir", "dir");
  const resultsRoot = path.join(repoRootReal, "tools", "bench", "results");
  let resultsReal;
  try {
    resultsReal = fs.realpathSync(resultsRoot);
  } catch {
    throw isolationError(`benchmark results root does not exist: ${resultsRoot}`);
  }
  if (resultsReal !== resultsRoot) {
    throw isolationError("benchmark results root must not traverse a symlink");
  }
  if (!isStrictInside(resultsReal, sessionReal)) {
    throw isolationError("sessionDir must be inside tools/bench/results");
  }
  const relParts = path.relative(resultsReal, sessionReal).split(path.sep);
  if (relParts[0] === ".authorization") {
    throw isolationError("sessionDir must not be inside .authorization");
  }
  const sessionsParent = path.dirname(sessionReal);
  if (path.basename(sessionsParent) !== "sessions") {
    throw isolationError("sessionDir must be under a sessions/ directory");
  }
  const sessionBase = path.basename(sessionReal);
  if (!sessionBase || sessionBase.startsWith(".") || !TASK_ID_RE.test(sessionBase)) {
    throw isolationError("sessionDir must be named after a valid task id");
  }
  // The parent chain is already symlink-free because realpath(sessionDir) matched
  // its resolved lexical path above.
  return { sessionReal, sessionsParent, resultsReal };
}

function readJsonConfigObject(filePath, label) {
  let text;
  try {
    text = fs.readFileSync(filePath, "utf8");
  } catch {
    throw isolationError(`${label} cannot be read`);
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw isolationError(`${label} is not valid JSON`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw isolationError(`${label} must contain a JSON object`);
  }
  return parsed;
}

function resolveApprovedDelegationConfig(env, repoRootReal, untrustedRoots) {
  const raw = env?.PI_ORCHESTRATOR_DELEGATION_CONFIG;
  if (typeof raw !== "string" || !raw.trim()) {
    throw isolationError("env.PI_ORCHESTRATOR_DELEGATION_CONFIG is required");
  }
  assertNotNul(raw, "PI_ORCHESTRATOR_DELEGATION_CONFIG");
  const candidate = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(repoRootReal, raw);
  let real;
  try {
    real = fs.realpathSync(candidate);
  } catch {
    throw isolationError("approved delegation config does not exist");
  }
  const fixturesDir = path.join(repoRootReal, "tools", "bench", "fixtures");
  let fixturesReal;
  try {
    fixturesReal = fs.realpathSync(fixturesDir);
  } catch {
    throw isolationError("benchmark fixtures directory does not exist");
  }
  if (fixturesReal !== fixturesDir) {
    throw isolationError("benchmark fixtures directory must not traverse a symlink");
  }
  if (path.dirname(real) !== fixturesReal) {
    throw isolationError("PI_ORCHESTRATOR_DELEGATION_CONFIG must point directly inside tools/bench/fixtures");
  }
  if (path.basename(real) !== APPROVED_DELEGATION_BASENAME) {
    throw isolationError(`PI_ORCHESTRATOR_DELEGATION_CONFIG must point to the approved ${APPROVED_DELEGATION_BASENAME}`);
  }
  let st;
  try {
    st = fs.statSync(real);
  } catch {
    throw isolationError("approved delegation config cannot be inspected");
  }
  if (!st.isFile()) throw isolationError("approved delegation config must be a regular file");
  for (const root of untrustedRoots) {
    if (root && isInside(root, real)) {
      throw isolationError("approved delegation config must not resolve into a writable benchmark area");
    }
  }
  readJsonConfigObject(real, "approved delegation config");
  return real;
}

function resolveTrustedProfileFile(profileDir, spec, untrustedRoots) {
  const entry = path.join(profileDir, spec.name);
  let lstat;
  try {
    lstat = fs.lstatSync(entry);
  } catch (err) {
    if (err?.code === "ENOENT") {
      if (spec.required) {
        throw isolationError(`trusted Pi profile is missing required ${spec.name}`);
      }
      return null;
    }
    throw isolationError(`trusted Pi profile ${spec.name} cannot be inspected`);
  }
  let st;
  try {
    st = fs.statSync(entry);
  } catch {
    throw isolationError(`trusted Pi profile ${spec.name} is a broken symlink or unreadable`);
  }
  if (!st.isFile()) {
    throw isolationError(`trusted Pi profile ${spec.name} must resolve to a regular file`);
  }
  let target;
  try {
    target = fs.realpathSync(entry);
  } catch {
    throw isolationError(`trusted Pi profile ${spec.name} cannot be resolved`);
  }
  let targetStat;
  try {
    targetStat = fs.statSync(target);
  } catch {
    throw isolationError(`trusted Pi profile ${spec.name} target cannot be inspected`);
  }
  if (!targetStat.isFile()) {
    throw isolationError(`trusted Pi profile ${spec.name} target must be a regular file`);
  }
  for (const root of untrustedRoots) {
    if (root && isInside(root, target)) {
      throw isolationError(`trusted Pi profile ${spec.name} must not resolve into a writable benchmark area`);
    }
  }
  if (spec.jsonConfig) {
    readJsonConfigObject(target, `trusted Pi profile ${spec.name}`);
  }
  return { name: spec.name, source: target, isSymlink: lstat.isSymbolicLink() };
}

function resolveTrustedProfile({ env, untrustedRoots, restricted = false }) {
  const raw = env?.PI_CODING_AGENT_DIR;
  if (typeof raw !== "string" || !raw.trim()) {
    throw isolationError("env.PI_CODING_AGENT_DIR must identify the trusted host Pi profile");
  }
  assertNotNul(raw, "PI_CODING_AGENT_DIR");
  if (!path.isAbsolute(raw)) {
    throw isolationError("env.PI_CODING_AGENT_DIR must be an absolute path");
  }
  const resolved = path.resolve(raw);
  let profileReal;
  try {
    profileReal = fs.realpathSync(resolved);
  } catch {
    throw isolationError(`trusted Pi profile does not exist: ${resolved}`);
  }
  let st;
  try {
    st = fs.lstatSync(profileReal);
  } catch {
    throw isolationError("trusted Pi profile cannot be inspected");
  }
  if (!st.isDirectory() || st.isSymbolicLink()) {
    throw isolationError("trusted Pi profile must be a real directory");
  }
  for (const root of untrustedRoots) {
    if (root && isInside(root, profileReal)) {
      throw isolationError("trusted Pi profile must not live inside a writable benchmark area");
    }
  }
  const files = [];
  for (const spec of PROFILE_FILES) {
    // Minimal vanilla/skills-only cells never expose orchestration config.
    if (restricted && spec.name === "orchestrator-delegation.json") continue;
    const resolvedFile = resolveTrustedProfileFile(profileReal, spec, untrustedRoots);
    if (resolvedFile) files.push(resolvedFile);
  }
  return { profileReal, files };
}

function resolveRepoRuntimeEntry(repoRootReal, relEntry, untrustedRoots) {
  const full = path.join(repoRootReal, relEntry);
  try {
    fs.lstatSync(full);
  } catch (err) {
    if (err?.code === "ENOENT") return null;
    throw isolationError(`cannot inspect harness runtime path ${relEntry}`);
  }
  let target;
  try {
    target = fs.realpathSync(full);
  } catch {
    throw isolationError(`harness runtime path ${relEntry} cannot be resolved`);
  }
  if (!isStrictInside(repoRootReal, target)) {
    throw isolationError(`harness runtime path ${relEntry} escapes the repository root`);
  }
  for (const root of untrustedRoots) {
    if (root && isInside(root, target)) {
      throw isolationError(`harness runtime path ${relEntry} resolves into a writable benchmark area`);
    }
  }
  let st;
  try {
    st = fs.statSync(full);
  } catch {
    throw isolationError(`harness runtime path ${relEntry} is broken`);
  }
  if (!st.isFile() && !st.isDirectory()) {
    throw isolationError(`harness runtime path ${relEntry} must be a file or directory`);
  }
  return { relEntry, target, isDirectory: st.isDirectory() };
}

function resolveFilteredRuntimeDirectory(repoRootReal, logicalRel, absoluteDir, untrustedRoots, seen) {
  let dirReal;
  try {
    dirReal = fs.realpathSync(absoluteDir);
  } catch {
    throw isolationError(`harness runtime path ${logicalRel} cannot be resolved`);
  }
  if (seen.has(dirReal)) {
    throw isolationError(`harness runtime path ${logicalRel} contains a symlink cycle`);
  }
  seen.add(dirReal);
  const names = fs.readdirSync(dirReal).sort();
  let hasExcluded = false;
  const entries = [];
  for (const name of names) {
    const childAbs = path.join(dirReal, name);
    let st;
    try {
      st = fs.statSync(childAbs);
    } catch {
      throw isolationError(`harness runtime path ${path.join(logicalRel, name)} is broken`);
    }
    let childReal;
    try {
      childReal = fs.realpathSync(childAbs);
    } catch {
      throw isolationError(`harness runtime path ${path.join(logicalRel, name)} cannot be resolved`);
    }
    if (!isStrictInside(repoRootReal, childReal)) {
      throw isolationError(`harness runtime path ${path.join(logicalRel, name)} escapes the repository root`);
    }
    for (const root of untrustedRoots) {
      if (root && isInside(root, childReal)) {
        throw isolationError(`harness runtime path ${path.join(logicalRel, name)} resolves into a writable benchmark area`);
      }
    }
    if (!st.isFile() && !st.isDirectory()) {
      throw isolationError(`harness runtime path ${path.join(logicalRel, name)} must be a file or directory`);
    }
    const childRel = path.join(logicalRel, name);
    if (st.isDirectory()) {
      if (TEST_RUNTIME_DIRECTORY_NAMES.has(name.toLowerCase())) {
        hasExcluded = true;
        continue;
      }
      const nested = resolveFilteredRuntimeDirectory(repoRootReal, childRel, childReal, untrustedRoots, seen);
      if (nested.hasExcluded) hasExcluded = true;
      entries.push(...nested.entries);
    } else {
      if (TEST_RUNTIME_FILE_NAME_RE.test(name)) {
        hasExcluded = true;
        continue;
      }
      entries.push({ relEntry: childRel, target: childReal, isDirectory: false });
    }
  }
  seen.delete(dirReal);
  if (hasExcluded) return { hasExcluded: true, entries };
  return {
    hasExcluded: false,
    entries: [{ relEntry: logicalRel, target: dirReal, isDirectory: true }],
  };
}

function resolveRepoRuntimeEntries(repoRootReal, relEntry, untrustedRoots) {
  const base = resolveRepoRuntimeEntry(repoRootReal, relEntry, untrustedRoots);
  if (!base) return [];
  if (relEntry !== ".pi/extensions" || !base.isDirectory) return [base];
  const filtered = resolveFilteredRuntimeDirectory(
    repoRootReal,
    relEntry,
    base.target,
    untrustedRoots,
    new Set(),
  );
  return filtered.entries;
}

function ensureLib64AndSbinSymlinks(args) {
  if (fs.existsSync("/usr/lib64")) args.push("--symlink", "usr/lib64", "/lib64");
  if (fs.existsSync("/usr/sbin")) args.push("--symlink", "usr/sbin", "/sbin");
}

function pushSystemBaseArgs(args) {
  args.push(
    "--unshare-all",
    "--die-with-parent",
    "--new-session",
    "--ro-bind",
    "/usr",
    "/usr",
    "--symlink",
    "usr/bin",
    "/bin",
    "--symlink",
    "usr/lib",
    "/lib",
  );
  ensureLib64AndSbinSymlinks(args);
  args.push(
    "--proc",
    "/proc",
    "--dev",
    "/dev",
    "--tmpfs",
    "/dev/shm",
    "--tmpfs",
    "/tmp",
    "--tmpfs",
    "/home",
    "--tmpfs",
    SANDBOX_HOME,
  );
}

function pushResolvedRoBind(args, source, dest, { alsoBindSourcePath = false } = {}) {
  let st;
  try {
    st = fs.statSync(source);
  } catch {
    return false;
  }
  if (!st.isFile() && !st.isDirectory()) return false;
  let real;
  try {
    real = fs.realpathSync(source);
  } catch {
    return false;
  }
  args.push("--ro-bind", real, dest ?? source);
  if (
    alsoBindSourcePath &&
    real !== source &&
    !isInside("/usr", real) &&
    real !== dest
  ) {
    args.push("--ro-bind", real, real);
  }
  return true;
}

function pushFileMaskIfPresent(args, target) {
  try {
    const st = fs.statSync(target);
    if (st.isFile()) args.push("--ro-bind", "/dev/null", target);
  } catch {
    // Not present on this host; nothing to mask.
  }
}

function pushEtcArgs(args, { forModel }) {
  const common = [
    "/etc/ld.so.cache",
    "/etc/alternatives",
    "/etc/passwd",
    "/etc/group",
    "/etc/nsswitch.conf",
    "/etc/hosts",
    "/etc/localtime",
  ];
  for (const file of common) pushResolvedRoBind(args, file);
  if (forModel) {
    pushResolvedRoBind(args, "/etc/resolv.conf", undefined, { alsoBindSourcePath: true });
    pushResolvedRoBind(args, "/etc/host.conf");
    pushResolvedRoBind(args, "/etc/ssl/certs");
    pushResolvedRoBind(args, "/etc/ssl/openssl.cnf");
    pushResolvedRoBind(args, "/etc/ca-certificates");
  }
}

function pushDockerMasks(args) {
  for (const binary of DOCKER_BINARY_MASKS) pushFileMaskIfPresent(args, binary);
  try {
    const st = fs.statSync("/usr/libexec/docker");
    if (st.isDirectory()) args.push("--tmpfs", "/usr/libexec/docker");
  } catch {
    // No docker libexec directory on this host.
  }
}

function appendSetenvArgs(args, envObject) {
  args.push("--clearenv");
  for (const [key, value] of Object.entries(envObject)) {
    args.push("--setenv", key, value);
  }
}

function appendMountsForCheck(args, { cwdReal, gitFilePath, fixtureGitReal }) {
  args.push(
    "--ro-bind",
    fixtureGitReal,
    fixtureGitReal,
    "--bind",
    cwdReal,
    cwdReal,
    // Re-mount the worktree pointer read-only after the writable workspace bind
    // so untrusted code cannot redirect or overwrite `.git`.
    "--ro-bind",
    gitFilePath,
    gitFilePath,
    "--chdir",
    cwdReal,
  );
}

function appendModelMounts(
  args,
  {
    repoRootReal,
    cwdReal,
    gitFilePath,
    fixtureGitReal,
    sessionDir,
    agentDir,
    delegationConfig,
    profileFiles,
    runtimeEntries,
    skillsSourceRoot = null,
  },
) {
  args.push(
    "--ro-bind",
    fixtureGitReal,
    fixtureGitReal,
    "--bind",
    cwdReal,
    cwdReal,
    "--ro-bind",
    gitFilePath,
    gitFilePath,
    "--bind",
    sessionDir,
    sessionDir,
    "--bind",
    agentDir,
    agentDir,
  );
  for (const entry of runtimeEntries) {
    args.push("--ro-bind", entry.target, path.join(repoRootReal, entry.relEntry));
  }
  if (delegationConfig) {
    args.push("--ro-bind", delegationConfig, delegationConfig);
  }
  if (skillsSourceRoot) {
    args.push("--dir", SKILLS_ONLY_SANDBOX_ROOT);
    args.push("--ro-bind", skillsSourceRoot, SKILLS_ONLY_SANDBOX_ROOT);
  }
  for (const file of profileFiles) {
    args.push("--ro-bind", file.source, path.join(agentDir, file.name));
  }
  args.push("--chdir", cwdReal);
}

function buildCheckEnv() {
  return {
    PATH: "/usr/bin:/bin",
    HOME: SANDBOX_HOME,
    TMPDIR: "/tmp",
    TMP: "/tmp",
    TEMP: "/tmp",
    LANG: "C.UTF-8",
    LC_ALL: "C.UTF-8",
    LC_CTYPE: "C.UTF-8",
    TZ: "UTC",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_SYSTEM: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
    GIT_OPTIONAL_LOCKS: "0",
  };
}

function safeScalarEnvValue(value) {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 2048 &&
    !value.includes("\0") &&
    !value.includes("\n") &&
    !value.includes("\r")
  );
}

function buildModelEnv(env, { agentDir, delegationConfig, restricted = false }) {
  const out = {
    PATH: "/usr/bin:/bin",
    HOME: SANDBOX_HOME,
    TMPDIR: "/tmp",
    TMP: "/tmp",
    TEMP: "/tmp",
    LANG: "C.UTF-8",
    LC_ALL: "C.UTF-8",
    LC_CTYPE: "C.UTF-8",
    TZ: "UTC",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_SYSTEM: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
    GIT_OPTIONAL_LOCKS: "0",
    PI_CODING_AGENT_DIR: agentDir,
  };
  if (!restricted && delegationConfig) {
    out.PI_ORCHESTRATOR_DELEGATION_CONFIG = delegationConfig;
  }
  if (safeScalarEnvValue(env?.PI_BENCH_CELL)) {
    out.PI_BENCH_CELL = env.PI_BENCH_CELL;
  }
  if (!restricted && (env?.PI_HARNESS_ADAPTIVE === "1" || env?.PI_HARNESS_ADAPTIVE === "0")) {
    out.PI_HARNESS_ADAPTIVE = env.PI_HARNESS_ADAPTIVE;
  }
  if (env?.PI_SKIP_VERSION_CHECK === "1" || env?.PI_SKIP_VERSION_CHECK === "0") {
    out.PI_SKIP_VERSION_CHECK = env.PI_SKIP_VERSION_CHECK;
  }
  if (env?.PI_OFFLINE === "1" || env?.PI_OFFLINE === "0") {
    out.PI_OFFLINE = env.PI_OFFLINE;
  }
  return out;
}

function validateArgs(args) {
  if (!Array.isArray(args)) throw isolationError("model args must be an array of strings");
  const cloned = [];
  for (const arg of args) {
    if (typeof arg !== "string") throw isolationError("model args must contain only strings");
    if (arg.includes("\0")) throw isolationError("model arg contains NUL");
    cloned.push(arg);
  }
  return cloned;
}

const NAMESPACE_DENIAL_RE = /(?:new|user)\s+namespace|uid\s*map|unshare|operation not permitted/i;

function runIsolationCapabilityProbe() {
  let hostPidNs;
  try {
    hostPidNs = readHostPidNamespace();
  } catch (err) {
    return { ok: false, reason: "probe-failed", detail: err instanceof Error ? err.message : String(err) };
  }

  const args = [];
  pushSystemBaseArgs(args);
  args.push(
    "--clearenv",
    "--setenv",
    "PATH",
    "/usr/bin:/bin",
    "--setenv",
    "HOME",
    SANDBOX_HOME,
    "--setenv",
    "BENCH_PROBE_TOKEN",
    "isolated",
    "--",
    BASH_BINARY,
    "--noprofile",
    "--norc",
    "-c",
    [
      "set -eu",
      "test -w /tmp",
      "test -d /home",
      "test -c /dev/null",
      "test -r /proc/self/status",
      "[ ! -e /home/ubuntu/.ssh ]",
      "printf 'BENCH_ISOLATION_PROBE|%s|%s|%s' \"$(readlink /proc/self/ns/pid)\" \"$BENCH_PROBE_TOKEN\" \"${AMBIENT_PROBE_TOKEN:-unset}\"",
    ].join("; "),
  );

  const result = spawnSync(BWRAP_BINARY, args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 15000,
    env: { PATH: "/usr/bin:/bin", AMBIENT_PROBE_TOKEN: "leaked" },
  });
  if (result.error) {
    return {
      ok: false,
      reason: "probe-failed",
      detail: `real isolation probe failed to start: ${result.error.message}`,
    };
  }
  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout || "").trim().slice(0, 300);
    const reason = NAMESPACE_DENIAL_RE.test(detail) ? "namespace-denied" : "probe-failed";
    return {
      ok: false,
      reason,
      detail: `real isolation probe failed (exit ${result.status}${result.signal ? `, ${result.signal}` : ""})${detail ? `: ${detail}` : ""}`,
    };
  }
  const out = (result.stdout || "").trim();
  const prefix = "BENCH_ISOLATION_PROBE|";
  if (!out.startsWith(prefix)) {
    return { ok: false, reason: "probe-failed", detail: "real isolation probe produced unexpected output" };
  }
  const [childPidNs, token, ambient] = out.slice(prefix.length).split("|");
  if (!childPidNs || childPidNs === hostPidNs) {
    return { ok: false, reason: "probe-failed", detail: "real isolation probe did not enter a new PID namespace" };
  }
  if (token !== "isolated") {
    return {
      ok: false,
      reason: "probe-failed",
      detail: "real isolation probe did not receive its explicit environment",
    };
  }
  if (ambient !== "unset") {
    return {
      ok: false,
      reason: "probe-failed",
      detail: "real isolation probe did not clear the ambient environment",
    };
  }
  return { ok: true };
}

/**
 * Inspect host prerequisites without throwing: platform support, required
 * executables, and a separate real bubblewrap namespace/env capability probe.
 * Callers decide whether an unavailable host is skippable; isolation itself
 * still fails closed through assertIsolationAvailable().
 */
export function inspectIsolationAvailability() {
  if (process.platform !== "linux") {
    return Object.freeze({
      available: false,
      reason: "unsupported-platform",
      detail: `Linux bubblewrap isolation is unavailable on this platform (${process.platform})`,
    });
  }
  try {
    assertLinuxExecutable(BWRAP_BINARY, "bubblewrap");
    assertLinuxExecutable(PI_BINARY, "pi");
    assertLinuxExecutable(BASH_BINARY, "bash");
  } catch (err) {
    return Object.freeze({
      available: false,
      reason: "missing-prerequisite",
      detail:
        err instanceof Error ? err.message.replace(/^benchmark isolation: /, "") : String(err),
    });
  }
  const probe = runIsolationCapabilityProbe();
  if (!probe.ok) {
    return Object.freeze({ available: false, reason: probe.reason, detail: probe.detail });
  }
  return Object.freeze({
    available: true,
    reason: null,
    detail: "bubblewrap isolation probe succeeded",
  });
}

/**
 * Verify that real Linux bubblewrap isolation can run on this host.
 * Uses an actual sandboxed process (new PID namespace, empty env, fixed binds)
 * and throws when the required facilities are unavailable.
 */
export function assertIsolationAvailable() {
  const status = inspectIsolationAvailability();
  if (!status.available) throw isolationError(status.detail);
  return true;
}

/**
 * Prepare a permanent opt-in isolated Pi cell.
 *
 * @param {{cwd:string, sessionDir:string, env:Record<string,string|undefined>, repoRoot:string, taskId:string}} options
 * @returns {{agentDir:string, model:(args:string[])=>{command:string,argv:string[],env:Record<string,string>}, check:(command:string)=>{command:string,argv:string[],env:Record<string,string>}, cleanup:()=>void}}
 */
export function prepareIsolation(options) {
  if (!options || typeof options !== "object" || Array.isArray(options)) {
    throw isolationError("prepareIsolation requires an options object");
  }
  const { cwd, sessionDir, env, repoRoot } = options;
  const taskId = validateTaskId(options.taskId);
  if (!env || typeof env !== "object" || Array.isArray(env)) {
    throw isolationError("prepareIsolation requires the cell env object from buildCellEnv");
  }
  const arm = options.arm === undefined ? null : options.arm;
  if (arm !== null && (typeof arm !== "string" || !arm)) {
    throw isolationError("arm must be a non-empty string when provided");
  }
  const restricted = arm === "vanilla" || isSkillsOnlyArm(arm);

  const { repoRootReal, cwdReal, gitFilePath, fixtureGitReal } = validateLinkedWorktree({
    cwd,
    repoRoot,
    taskId,
  });
  const { sessionReal, sessionsParent, resultsReal } = validateSessionDir({
    sessionDir,
    repoRootReal,
    taskId,
  });
  if (path.basename(sessionReal) !== taskId) {
    // run.mjs names the parent session directory after the task id. Keeping
    // that invariant prevents pointing at another task's session evidence.
    throw isolationError("sessionDir basename must match taskId");
  }

  const untrustedRoots = [cwdReal, sessionReal, path.dirname(sessionReal), resultsReal];
  let skillsOnlySelection = null;
  if (isSkillsOnlyArm(arm)) {
    skillsOnlySelection = validateSkillsOnlyArmSelection({
      arm,
      runner: "pi",
      isolated: true,
      skillsOnly: options.skillsOnly,
    });
    if (!skillsOnlySelection.ok) {
      throw isolationError(skillsOnlySelection.reason);
    }
    for (const root of untrustedRoots) {
      if (root && isInside(root, skillsOnlySelection.sourceRoot)) {
        throw isolationError("skills-only frozen manifest must live outside writable benchmark areas");
      }
    }
  }
  if (restricted) {
    for (const rel of [".pi", ".agents/skills"]) {
      const overridePath = path.join(cwdReal, rel);
      if (fs.existsSync(overridePath)) {
        throw isolationError(`project override surface present for restricted arm: ${rel}`);
      }
    }
  }
  const delegationConfig = restricted
    ? null
    : resolveApprovedDelegationConfig(env, repoRootReal, untrustedRoots);
  const profile = resolveTrustedProfile({ env, untrustedRoots, restricted });
  const runtimeEntries = [];
  if (!restricted) {
    for (const relEntry of REPO_RUNTIME_ENTRIES) {
      runtimeEntries.push(...resolveRepoRuntimeEntries(repoRootReal, relEntry, untrustedRoots));
    }
  }

  // Validate every input and manifest before probing host capabilities so bad
  // input still fails closed with its specific error on any host. Valid input
  // refuses to continue (and creates nothing) when real isolation is unavailable.
  assertIsolationAvailable();

  // Durable private worker agent dir: a fresh sibling of the parent session
  // directory, chmod 700, directly bound at the same host/sandbox path.
  let agentDir;
  try {
    agentDir = fs.mkdtempSync(path.join(sessionsParent, `.workers-${taskId}-`));
    fs.chmodSync(agentDir, 0o700);
    fs.mkdirSync(path.join(agentDir, "subagents"), { mode: 0o700 });
    fs.mkdirSync(path.join(agentDir, "sessions"), { mode: 0o700 });
    fs.chmodSync(path.join(agentDir, "subagents"), 0o700);
    fs.chmodSync(path.join(agentDir, "sessions"), 0o700);
  } catch (err) {
    throw isolationError(`cannot create durable worker agent dir: ${err instanceof Error ? err.message : String(err)}`);
  }

  const modelEnv = buildModelEnv(env, { agentDir, delegationConfig, restricted });
  const checkEnv = buildCheckEnv();

  const model = (rawArgs) => {
    const args = validateArgs(rawArgs);
    if (skillsOnlySelection) {
      const exposure = validateSkillsOnlyModelArgs(args, skillsOnlySelection.manifest);
      if (!exposure.ok) {
        throw isolationError(`skills-only exposure rejected: ${exposure.reason}`);
      }
    }
    const bwrapArgs = [];
    pushSystemBaseArgs(bwrapArgs);
    // Only the model sandbox shares the host/provider network namespace.
    bwrapArgs.push("--share-net");
    pushEtcArgs(bwrapArgs, { forModel: true });
    pushDockerMasks(bwrapArgs);
    appendModelMounts(bwrapArgs, {
      repoRootReal,
      cwdReal,
      gitFilePath,
      fixtureGitReal,
      sessionDir: sessionReal,
      agentDir,
      delegationConfig,
      profileFiles: profile.files,
      runtimeEntries,
      skillsSourceRoot: skillsOnlySelection ? skillsOnlySelection.sourceRoot : null,
    });
    appendSetenvArgs(bwrapArgs, modelEnv);
    bwrapArgs.push("--", PI_BINARY, ...args);
    return { command: BWRAP_BINARY, argv: bwrapArgs, env: { ...modelEnv } };
  };

  const check = (command) => {
    if (typeof command !== "string" || command.length === 0) {
      throw isolationError("check command must be a non-empty string");
    }
    if (command.includes("\0")) throw isolationError("check command contains NUL");
    const bwrapArgs = [];
    pushSystemBaseArgs(bwrapArgs);
    // Deliberately no --share-net: grader checks get an isolated network namespace.
    pushEtcArgs(bwrapArgs, { forModel: false });
    pushDockerMasks(bwrapArgs);
    appendMountsForCheck(bwrapArgs, { cwdReal, gitFilePath, fixtureGitReal });
    appendSetenvArgs(bwrapArgs, checkEnv);
    bwrapArgs.push("--", BASH_BINARY, "--noprofile", "--norc", "-c", command);
    return { command: BWRAP_BINARY, argv: bwrapArgs, env: { ...checkEnv } };
  };

  const cleanup = () => {
    // Intentionally do not remove agentDir, subagents/sessions evidence, or any
    // credential/config source: the worker dir is durable and direct-bound, and
    // credentials are read-only host binds never copied into it.
  };

  const inventory = Object.freeze({
    arm: arm ?? null,
    manifest: skillsOnlySelection
      ? Object.freeze({
          version: skillsOnlySelection.manifest.version,
          id: skillsOnlySelection.manifest.id,
          digest: skillsOnlySelection.manifest.digest,
          available: Object.freeze(
            skillsOnlySelection.manifest.availableSkills.map((skill) =>
              Object.freeze({ id: skill.id, digest: skill.digest }),
            ),
          ),
        })
      : null,
    exposedSkills: Object.freeze(
      skillsOnlySelection
        ? skillsOnlySelection.manifest.availableSkills.map((skill) => skill.id)
        : [],
    ),
    runtimeEntries: runtimeEntries.length,
    delegation: Boolean(delegationConfig),
    userDiscovery: false,
    projectOverrides: restricted ? false : null,
    skillsSource: skillsOnlySelection ? "frozen-read-only-manifest" : null,
  });

  return { agentDir, model, check, cleanup, inventory };
}
