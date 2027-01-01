// Exact private candidate capture and offline replay (benchctl-01 / R1).
//
// This module is deliberately in-memory and opt-in. It never writes the
// candidate artifact to disk or into a published result root, never invokes a
// provider or network command, and never reads or writes an authorization
// ledger or result file. `replayCandidateArtifact` validates the pinned base
// with read-only local Git queries after rejecting unsafe repository config or
// active hooks, then materializes the captured tree only in a fresh disposable
// directory under os.tmpdir() and always removes it.
//
// Runner integration sequence (no parallel evidence envelope):
//   1. Before checks, convert the isolated worktree to a private artifact:
//        const capture = captureCandidateArtifact({
//          workspace: runCwd,
//          baseRepo: sourceRepo,
//          baseHead: worktree.head,
//          allowRawCapture: policyAllowsRawCaptureForThisCell,
//          bindings: { authorizationId, cellKey, planFingerprint, fixtureTree,
//            harnessRevision, promptDigest, instructionDigest, graderDigest,
//            testManifestDigest, modelRoute, toolPermissionsDigest,
//            timeoutPolicy },
//        });
//      If capture.ok is false, publish only capture.evidence (reasonCodes such
//      as capture-prohibited or capture-suspected-secret) and mark replay
//      unavailable. Never substitute a sanitized diff.
//   2. After checks, compare the pre/post candidateDigest values:
//        const sealed = finalizeCandidateArtifact({ artifact: capture.artifact,
//          postCheckDigest: postCandidateDigest });
//      Publish sealed.evidence under the runner-owned capture field of the
//      shared versioned evidence envelope. Unsupported artifact versions and
//      captured-but-unfinalized artifacts remain ineligible.
//   3. To claim replayability offline, reconstruct in a fresh disposable
//      workspace against the pinned base:
//        const replay = replayCandidateArtifact({ artifact: sealed.artifact,
//          baseRepo: sourceRepo, expectedBindings: cellBindings });
//      Publish replay.evidence only after replay.ok === true. A second replay
//      is harmless and writes neither the original result nor the ledger.
//
// Exact protected-storage publication, owner permissions, expiry and purge
// belong to benchctl-02 and require external owner approval; this module does
// not retain raw bytes outside the caller's in-memory artifact and a
// short-lived disposable replay directory. `keepWorkspace` is deliberately not
// honored until protected storage is approved.

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { candidateDigest, REVIEW_DOMAIN } from "./final-review.mjs";

export const REPLAY_ARTIFACT_KIND = "candidate-replay-artifact";
export const REPLAY_ARTIFACT_VERSION = 1;
export const CAPTURE_FIELDS_VERSION = 1;

const SHA256_RE = /^[0-9a-f]{64}$/;
const GIT_HASH_RE = /^[0-9a-f]{40}$/;
const MODE_RE = /^[0-7]{4}$/;
const OPAQUE_REF_RE = /^candidate-capture:[0-9a-f]{64}$/;
const PRIVATE_KEY_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/;

const DEFAULT_LIMITS = Object.freeze({
  maxEntries: 200000,
  maxFileBytes: 128 * 1024 * 1024,
  maxTotalBytes: 512 * 1024 * 1024,
});

const KNOWN_REASON_CODES = new Set([
  "capture-prohibited",
  "capture-suspected-secret",
  "capture-unstable",
  "unsafe-git-config",
  "unsafe-git-hooks",
  "capture-failed",
  "workspace-unavailable",
  "unsafe-symlink",
  "unsafe-special",
  "unsafe-path",
  "unsupported-change",
  "base-unavailable",
  "base-drift",
  "base-tree-mismatch",
  "invalid-bindings",
  "binding-mismatch",
  "artifact-invalid",
  "artifact-incomplete",
  "artifact-tampered",
  "artifact-too-large",
  "unsupported-artifact-version",
  "publication-interrupted",
  "post-check-missing",
  "grading-mutation",
  "replay-mismatch",
  "replay-workspace-failed",
  "replay-failed",
  "legacy-capture-absent",
  "unsupported-capture-version",
  "capture-evidence-invalid",
  "capture-expired",
]);

function isRecord(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isSha256(value) {
  return typeof value === "string" && SHA256_RE.test(value);
}

function isGitHash(value) {
  return typeof value === "string" && GIT_HASH_RE.test(value);
}

function compareNames(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function sha256(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function uniqueKnownReasons(reasons) {
  const out = [];
  for (const reason of Array.isArray(reasons) ? reasons : [reasons]) {
    if (typeof reason !== "string" || !KNOWN_REASON_CODES.has(reason)) continue;
    if (!out.includes(reason)) out.push(reason);
  }
  return out;
}

function sanitizeCounts(counts) {
  if (!isRecord(counts)) return null;
  const { files, directories, bytes } = counts;
  const validPart = (value) => Number.isInteger(value) && value >= 0 && Number.isSafeInteger(value);
  if (!validPart(files) || !validPart(directories) || !validPart(bytes)) return null;
  return { files, directories, bytes };
}

function sanitizeOpaqueRef(value) {
  return typeof value === "string" && OPAQUE_REF_RE.test(value) ? value : null;
}

function buildEvidence({
  state,
  replayable,
  reasonCodes = [],
  opaqueRef = null,
  baseHead = null,
  baseTree = null,
  candidateDigest: candidateDigestValue = null,
  postCheckDigest = null,
  counts = null,
  bindingsDigest = null,
}) {
  return {
    captureVersion: CAPTURE_FIELDS_VERSION,
    state: typeof state === "string" ? state : "unavailable",
    replayable: replayable === true,
    reasonCodes: uniqueKnownReasons(reasonCodes),
    opaqueRef: sanitizeOpaqueRef(opaqueRef),
    baseHead: isGitHash(baseHead) ? baseHead : null,
    baseTree: isGitHash(baseTree) ? baseTree : null,
    candidateDigest: isSha256(candidateDigestValue) ? candidateDigestValue : null,
    postCheckDigest: isSha256(postCheckDigest) ? postCheckDigest : null,
    counts: sanitizeCounts(counts),
    bindingsDigest: isSha256(bindingsDigest) ? bindingsDigest : null,
  };
}

function evidenceFromArtifact(artifact, { state, replayable, reasonCodes = [] }) {
  if (!isRecord(artifact)) {
    return buildEvidence({ state, replayable, reasonCodes });
  }
  return buildEvidence({
    state,
    replayable,
    reasonCodes,
    opaqueRef: isSha256(artifact.integrityDigest)
      ? `candidate-capture:${artifact.integrityDigest}`
      : null,
    baseHead: artifact.base?.head,
    baseTree: artifact.base?.tree,
    candidateDigest: artifact.preCheckDigest,
    postCheckDigest: artifact.postCheckDigest,
    counts: artifact.counts,
    bindingsDigest: artifact.bindingsDigest,
  });
}

function unsafeError(code) {
  const err = new Error(code);
  err.code = code;
  return err;
}

function normalizeBindings(value) {
  const visit = (current) => {
    if (current === null) return null;
    if (typeof current === "string" || typeof current === "boolean") return current;
    if (typeof current === "number") {
      if (!Number.isFinite(current)) throw unsafeError("invalid-bindings");
      return current;
    }
    if (Array.isArray(current)) return current.map(visit);
    if (isRecord(current)) {
      const out = {};
      for (const key of Object.keys(current).sort(compareNames)) {
        if (current[key] === undefined) throw unsafeError("invalid-bindings");
        out[key] = visit(current[key]);
      }
      return out;
    }
    throw unsafeError("invalid-bindings");
  };
  if (!isRecord(value)) throw unsafeError("invalid-bindings");
  return visit(value);
}

function computeBindingsDigest(bindings) {
  const normalized = normalizeBindings(bindings);
  return sha256(JSON.stringify(normalized));
}

/** Public helper so envelope validation can bind a capture to the same identity. */
export function candidateBindingsDigest(bindings) {
  return computeBindingsDigest(bindings);
}

function computeArtifactIntegrity(artifact) {
  const hash = crypto.createHash("sha256");
  hash.update(`${REPLAY_ARTIFACT_KIND}\n${artifact.schemaVersion}\n${artifact.publicationState}\n`);
  hash.update(
    `${JSON.stringify([
      artifact.base?.head ?? null,
      artifact.base?.tree ?? null,
      artifact.preCheckDigest ?? null,
      artifact.postCheckDigest ?? null,
      artifact.bindingsDigest ?? null,
    ])}\n`,
  );
  const entries = Array.isArray(artifact.entries) ? artifact.entries : [];
  for (const entry of entries) {
    hash.update(
      `${JSON.stringify([
        entry?.type ?? null,
        entry?.path ?? null,
        entry?.mode ?? null,
        entry?.size ?? null,
        entry?.sha256 ?? null,
      ])}\n`,
    );
    if (
      entry?.type === "file" &&
      (Buffer.isBuffer(entry.content) || entry.content instanceof Uint8Array)
    ) {
      const content = Buffer.isBuffer(entry.content) ? entry.content : Buffer.from(entry.content);
      hash.update(`${content.length}:`);
      hash.update(content);
      hash.update("\n");
    } else {
      hash.update("null\n");
    }
  }
  hash.update(
    `${JSON.stringify([
      artifact.counts?.files ?? null,
      artifact.counts?.directories ?? null,
      artifact.counts?.bytes ?? null,
    ])}\n`,
  );
  return hash.digest("hex");
}

function validateRelativePath(rel) {
  if (typeof rel !== "string" || rel.length === 0 || rel.length > 2048) return "unsafe-path";
  if (rel.includes("\0") || rel.includes("\\")) return "unsafe-path";
  if (rel.startsWith("/")) return "unsafe-path";
  const parts = rel.split("/");
  for (const part of parts) {
    if (!part || part === "." || part === "..") return "unsafe-path";
    if (part === ".git") return "unsupported-change";
  }
  return null;
}

function isSensitiveRelativePath(rel) {
  const parts = rel.split("/");
  const base = parts[parts.length - 1].toLowerCase();
  const lowerParts = parts.map((part) => part.toLowerCase());
  if (
    lowerParts.some((part) => [".ssh", ".aws", ".gnupg", ".kube"].includes(part)) ||
    (lowerParts.includes(".docker") && base === "config.json")
  ) {
    return true;
  }
  if (base === ".env" || base.startsWith(".env.")) return true;
  if (
    base === ".netrc" ||
    base === ".npmrc" ||
    base === ".pypirc" ||
    base === ".git-credentials"
  ) {
    return true;
  }
  if (/^id_(rsa|dsa|ecdsa|ed25519)(\..+)?$/.test(base)) return true;
  if (/\.(pem|key|p12|pfx)$/.test(base)) return true;
  const relLower = rel.toLowerCase();
  if (
    relLower === ".pi/agent" ||
    relLower.startsWith(".pi/agent/") ||
    relLower === ".pi/sessions" ||
    relLower.startsWith(".pi/sessions/") ||
    relLower === ".pi/session" ||
    relLower.startsWith(".pi/session/") ||
    relLower === ".pi/state" ||
    relLower.startsWith(".pi/state/")
  ) {
    return true;
  }
  return false;
}

function containsSuspectedSecretContent(content) {
  return PRIVATE_KEY_RE.test(content.toString("latin1"));
}

function readRegularFileNoFollow(fullPath, maxBytes) {
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
  let fd;
  try {
    fd = fs.openSync(fullPath, flags);
  } catch {
    throw unsafeError("capture-failed");
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) throw unsafeError("unsafe-special");
    if (stat.size > maxBytes) throw unsafeError("artifact-too-large");
    const chunks = [];
    const buffer = Buffer.allocUnsafe(64 * 1024);
    let total = 0;
    for (;;) {
      const read = fs.readSync(fd, buffer, 0, buffer.length, null);
      if (read <= 0) break;
      total += read;
      if (total > maxBytes) throw unsafeError("artifact-too-large");
      chunks.push(Buffer.from(buffer.subarray(0, read)));
    }
    return Buffer.concat(chunks, total);
  } finally {
    fs.closeSync(fd);
  }
}

function treeDigestFromEntries(entries) {
  const hash = crypto.createHash("sha256");
  hash.update(`${JSON.stringify(["isolated-final-review-tree", 1, REVIEW_DOMAIN])}\n`);
  let entryCount = 0;
  for (const entry of entries) {
    entryCount += 1;
    if (entry.type === "dir") {
      hash.update(`${JSON.stringify(["dir", entry.path, entry.mode])}\n`);
    } else {
      hash.update(
        `${JSON.stringify(["file", entry.path, entry.mode, entry.size, entry.sha256])}\n`,
      );
    }
  }
  hash.update(`${JSON.stringify(["end", entryCount])}\n`);
  return hash.digest("hex");
}

function safeGitEnv() {
  return {
    PATH: process.env.PATH || "/usr/local/bin:/usr/bin:/bin",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_SYSTEM: "/dev/null",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_TERMINAL_PROMPT: "0",
    GIT_ASKPASS: "/bin/false",
    GIT_SSH_COMMAND: "/bin/false",
    LC_ALL: "C",
    LANG: "C",
  };
}

const SAFE_GIT_CONFIG_ARGS = [
  "--no-optional-locks",
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "credential.helper=",
  "-c",
  "core.sshCommand=/bin/false",
];

function runGit(cwd, args) {
  const res = spawnSync("git", [...SAFE_GIT_CONFIG_ARGS, "-C", cwd, ...args], {
    encoding: "utf8",
    env: safeGitEnv(),
    maxBuffer: 16 * 1024 * 1024,
  });
  if (res.status !== 0) return null;
  return (res.stdout || "").trim();
}

function resolveRepositoryLayout(repoPath) {
  let repoStat;
  try {
    repoStat = fs.lstatSync(repoPath);
  } catch {
    return { ok: false, reason: "base-unavailable" };
  }
  if (repoStat.isSymbolicLink() || !repoStat.isDirectory()) {
    return { ok: false, reason: "base-unavailable" };
  }

  let gitDir = null;
  const dotGit = path.join(repoPath, ".git");
  let dotGitStat = null;
  try {
    dotGitStat = fs.lstatSync(dotGit);
  } catch {
    dotGitStat = null;
  }
  if (dotGitStat && dotGitStat.isSymbolicLink()) {
    return { ok: false, reason: "unsafe-git-config" };
  }
  if (dotGitStat && dotGitStat.isDirectory()) {
    gitDir = dotGit;
  } else if (dotGitStat && dotGitStat.isFile()) {
    let content;
    try {
      content = readRegularFileNoFollow(dotGit, 4096).toString("utf8");
    } catch {
      return { ok: false, reason: "unsafe-git-config" };
    }
    const match = /^gitdir:\s*(.+?)\s*$/m.exec(content);
    if (!match) return { ok: false, reason: "unsafe-git-config" };
    gitDir = path.resolve(repoPath, match[1]);
    let gitDirStat;
    try {
      gitDirStat = fs.lstatSync(gitDir);
    } catch {
      return { ok: false, reason: "unsafe-git-config" };
    }
    if (gitDirStat.isSymbolicLink() || !gitDirStat.isDirectory()) {
      return { ok: false, reason: "unsafe-git-config" };
    }
  } else {
    // Bare repository layout (no working tree .git entry).
    try {
      const headStat = fs.lstatSync(path.join(repoPath, "HEAD"));
      const configStat = fs.lstatSync(path.join(repoPath, "config"));
      if (headStat.isSymbolicLink() || configStat.isSymbolicLink() || !configStat.isFile()) {
        return { ok: false, reason: "unsafe-git-config" };
      }
      gitDir = repoPath;
    } catch {
      return { ok: false, reason: "base-unavailable" };
    }
  }

  let commonDir = gitDir;
  const commonDirFile = path.join(gitDir, "commondir");
  try {
    const commonStat = fs.lstatSync(commonDirFile);
    if (commonStat.isSymbolicLink()) return { ok: false, reason: "unsafe-git-config" };
    if (commonStat.isFile()) {
      const rel = readRegularFileNoFollow(commonDirFile, 4096).toString("utf8").trim();
      if (rel.length > 0) {
        const resolved = path.resolve(gitDir, rel);
        const resolvedStat = fs.lstatSync(resolved);
        if (resolvedStat.isSymbolicLink() || !resolvedStat.isDirectory()) {
          return { ok: false, reason: "unsafe-git-config" };
        }
        commonDir = resolved;
      }
    }
  } catch {
    // No commondir file is expected for a normal repository.
  }
  return { ok: true, gitDir, commonDir };
}

function isUnsafeConfigKey(name) {
  const key = name.toLowerCase();
  if (
    key.startsWith("filter.") ||
    key.startsWith("credential.") ||
    key.startsWith("include.") ||
    key.startsWith("includeif.") ||
    key.startsWith("uploadpack.") ||
    key.startsWith("http.")
  ) {
    return true;
  }
  if (key.startsWith("core.")) {
    const rest = key.slice(5);
    if (
      [
        "hookspath",
        "fsmonitor",
        "sshcommand",
        "askpass",
        "attributesfile",
        "gitproxy",
        "alternaterefscommand",
        "worktree",
        "editor",
        "pager",
      ].includes(rest)
    ) {
      return true;
    }
  }
  if (
    key === "diff.external" ||
    key.endsWith(".command") ||
    key.endsWith(".textconv") ||
    key.startsWith("merge.") && key.endsWith(".driver")
  ) {
    return true;
  }
  if (
    key.startsWith("remote.") &&
    (key.endsWith(".uploadpack") ||
      key.endsWith(".receivepack") ||
      key.endsWith(".proxy") ||
      key.endsWith(".promisor"))
  ) {
    return true;
  }
  return false;
}

function listLocalConfigKeys(configPath) {
  let stat;
  try {
    stat = fs.lstatSync(configPath);
  } catch (err) {
    if (err && err.code === "ENOENT") return { ok: true, keys: [] };
    return { ok: false };
  }
  if (stat.isSymbolicLink() || !stat.isFile()) return { ok: false };
  const res = spawnSync(
    "git",
    [
      ...SAFE_GIT_CONFIG_ARGS,
      "config",
      "--file",
      configPath,
      "--no-includes",
      "--list",
      "--name-only",
    ],
    { encoding: "utf8", env: safeGitEnv(), maxBuffer: 16 * 1024 * 1024 },
  );
  if (res.status !== 0) return { ok: false };
  const keys = (res.stdout || "")
    .split("\n")
    .map((line) => line.trim().toLowerCase())
    .filter((line) => line.length > 0);
  return { ok: true, keys };
}

function inspectRepositorySafety(repoPath) {
  const layout = resolveRepositoryLayout(repoPath);
  if (!layout.ok) return layout;
  const configPaths = new Set([
    path.join(layout.commonDir, "config"),
    path.join(layout.gitDir, "config.worktree"),
  ]);
  if (layout.gitDir !== layout.commonDir) {
    configPaths.add(path.join(layout.gitDir, "config"));
  }
  for (const configPath of configPaths) {
    const listed = listLocalConfigKeys(configPath);
    if (!listed.ok) return { ok: false, reason: "unsafe-git-config" };
    for (const key of listed.keys) {
      if (isUnsafeConfigKey(key)) return { ok: false, reason: "unsafe-git-config" };
    }
  }

  const hooksDir = path.join(layout.commonDir, "hooks");
  let hookEntries;
  try {
    hookEntries = fs.readdirSync(hooksDir);
  } catch (err) {
    if (!(err && err.code === "ENOENT")) {
      return { ok: false, reason: "unsafe-git-hooks" };
    }
    hookEntries = [];
  }
  for (const name of hookEntries) {
    if (name.endsWith(".sample")) continue;
    return { ok: false, reason: "unsafe-git-hooks" };
  }
  return { ok: true, layout };
}

function resolveGitCommit(repo, rev) {
  if (typeof rev !== "string" || rev.length === 0 || rev.startsWith("-")) return null;
  const out = runGit(repo, ["rev-parse", "--verify", `${rev}^{commit}`]);
  return isGitHash(out) ? out : null;
}

function resolveCommitTree(repo, commit) {
  if (!isGitHash(commit)) return null;
  const out = runGit(repo, ["rev-parse", "--verify", `${commit}^{tree}`]);
  return isGitHash(out) ? out : null;
}

function resolveBaseBinding(repo, baseHead) {
  if (typeof repo !== "string" || repo.length === 0) return { ok: false };
  if (!isGitHash(baseHead)) return { ok: false };
  const repoPath = path.resolve(repo);
  let stat;
  try {
    stat = fs.lstatSync(repoPath);
  } catch {
    return { ok: false };
  }
  if (!stat.isDirectory()) return { ok: false };
  const commit = resolveGitCommit(repoPath, baseHead);
  if (commit !== baseHead) return { ok: false };
  const tree = resolveCommitTree(repoPath, baseHead);
  if (!tree) return { ok: false };
  return { ok: true, head: commit, tree };
}

function readWorkspaceHead(workspace) {
  let gitEntry;
  try {
    gitEntry = fs.lstatSync(path.join(workspace, ".git"));
  } catch {
    return { present: false, ok: false, head: null };
  }
  if (!gitEntry) return { present: false, ok: false, head: null };
  const head = resolveGitCommit(workspace, "HEAD");
  return { present: true, ok: Boolean(head), head };
}

function snapshotWorkspace(root, { limits, suspectedSecret }) {
  const entries = [];
  let files = 0;
  let directories = 0;
  let bytes = 0;
  let failure = null;

  const fail = (code) => {
    if (!failure) failure = code;
  };

  const walk = (dir, relDir) => {
    if (failure) return;
    let names;
    try {
      names = fs.readdirSync(dir);
    } catch {
      fail("capture-failed");
      return;
    }
    names.sort(compareNames);
    for (const name of names) {
      if (failure) return;
      if (relDir === "" && name === ".git") continue;
      const rel = relDir === "" ? name : `${relDir}/${name}`;
      const full = path.join(dir, name);
      const pathReason = validateRelativePath(rel);
      if (pathReason) {
        fail(pathReason);
        return;
      }
      let stat;
      try {
        stat = fs.lstatSync(full);
      } catch {
        fail("capture-failed");
        return;
      }
      if (stat.isSymbolicLink()) {
        fail("unsafe-symlink");
        return;
      }
      const mode = (stat.mode & 0o7777).toString(8).padStart(4, "0");
      if (stat.isDirectory()) {
        if (isSensitiveRelativePath(rel)) {
          fail("capture-suspected-secret");
          return;
        }
        entries.push({ type: "dir", path: rel, mode });
        directories += 1;
        if (entries.length > limits.maxEntries) {
          fail("artifact-too-large");
          return;
        }
        walk(full, rel);
        continue;
      }
      if (!stat.isFile()) {
        fail("unsafe-special");
        return;
      }
      if (entries.length + 1 > limits.maxEntries) {
        fail("artifact-too-large");
        return;
      }
      if (isSensitiveRelativePath(rel)) {
        fail("capture-suspected-secret");
        return;
      }
      if (
        stat.size > limits.maxFileBytes ||
        bytes + stat.size > limits.maxTotalBytes
      ) {
        fail("artifact-too-large");
        return;
      }
      let content;
      try {
        content = readRegularFileNoFollow(full, limits.maxFileBytes);
      } catch (err) {
        fail(
          err && typeof err.code === "string" && KNOWN_REASON_CODES.has(err.code)
            ? err.code
            : "capture-failed",
        );
        return;
      }
      if (bytes + content.length > limits.maxTotalBytes) {
        fail("artifact-too-large");
        return;
      }
      let afterStat;
      try {
        afterStat = fs.lstatSync(full);
      } catch {
        fail("capture-unstable");
        return;
      }
      if (
        !afterStat.isFile() ||
        afterStat.size !== content.length ||
        afterStat.mtimeMs !== stat.mtimeMs
      ) {
        fail("capture-unstable");
        return;
      }
      if (containsSuspectedSecretContent(content)) {
        fail("capture-suspected-secret");
        return;
      }
      if (typeof suspectedSecret === "function") {
        let suspected = false;
        try {
          suspected = Boolean(suspectedSecret({ path: rel, content, mode }));
        } catch {
          suspected = true;
        }
        if (suspected) {
          fail("capture-suspected-secret");
          return;
        }
      }
      entries.push({
        type: "file",
        path: rel,
        mode,
        size: content.length,
        sha256: sha256(content),
        content,
      });
      files += 1;
      bytes += content.length;
    }
  };

  walk(root, "");
  if (failure) return { ok: false, reasonCodes: [failure] };
  return {
    ok: true,
    entries,
    counts: { files, directories, bytes },
  };
}

function inspectArtifact(artifact, { allowCaptured = false } = {}) {
  const reasons = [];
  const add = (code) => {
    if (code && !reasons.includes(code)) reasons.push(code);
  };

  if (!isRecord(artifact)) {
    return { ok: false, reasonCodes: ["artifact-incomplete"] };
  }
  if (artifact.kind !== REPLAY_ARTIFACT_KIND) add("artifact-invalid");
  if (!Object.hasOwn(artifact, "schemaVersion")) add("artifact-incomplete");
  else if (artifact.schemaVersion !== REPLAY_ARTIFACT_VERSION) add("unsupported-artifact-version");

  const state = artifact.publicationState;
  const isCaptured = allowCaptured && state === "captured";
  if (state === undefined || state === null) add("artifact-incomplete");
  else if (state === "ready" || isCaptured) {
    // acceptable states
  } else add("publication-interrupted");

  if (!isRecord(artifact.base)) add("artifact-incomplete");
  else {
    if (!isGitHash(artifact.base.head)) {
      add(artifact.base.head === undefined || artifact.base.head === null ? "artifact-incomplete" : "artifact-tampered");
    }
    if (!isGitHash(artifact.base.tree)) {
      add(artifact.base.tree === undefined || artifact.base.tree === null ? "artifact-incomplete" : "artifact-tampered");
    }
  }
  if (!isSha256(artifact.preCheckDigest)) {
    add(
      artifact.preCheckDigest === undefined || artifact.preCheckDigest === null
        ? "artifact-incomplete"
        : "artifact-tampered",
    );
  }
  if (isCaptured) {
    if (artifact.postCheckDigest !== null && artifact.postCheckDigest !== undefined) {
      add("artifact-tampered");
    }
  } else if (artifact.postCheckDigest === null || artifact.postCheckDigest === undefined) {
    add("post-check-missing");
  } else if (!isSha256(artifact.postCheckDigest)) {
    add("artifact-tampered");
  } else if (
    isSha256(artifact.preCheckDigest) &&
    artifact.postCheckDigest !== artifact.preCheckDigest
  ) {
    add("grading-mutation");
  }

  if (artifact.bindings !== null && artifact.bindings !== undefined) {
    let computed = null;
    try {
      computed = computeBindingsDigest(artifact.bindings);
    } catch {
      add("invalid-bindings");
    }
    if (computed && artifact.bindingsDigest !== computed) add("artifact-tampered");
  } else if (artifact.bindingsDigest !== null && artifact.bindingsDigest !== undefined) {
    add("artifact-tampered");
  }

  if (!Array.isArray(artifact.entries)) {
    add("artifact-incomplete");
  } else {
    if (artifact.entries.length > DEFAULT_LIMITS.maxEntries) add("artifact-too-large");
    const dirs = new Set();
    const seen = new Set();
    let fileCount = 0;
    let dirCount = 0;
    let totalBytes = 0;
    for (const entry of artifact.entries) {
      if (!isRecord(entry)) {
        add("artifact-incomplete");
        continue;
      }
      if (typeof entry.type !== "string") {
        add("artifact-incomplete");
        continue;
      }
      if (typeof entry.path !== "string" || entry.path.length === 0) {
        add("artifact-incomplete");
        continue;
      }
      const pathReason = validateRelativePath(entry.path);
      if (pathReason) add(pathReason);
      if (seen.has(entry.path)) add("artifact-tampered");
      seen.add(entry.path);

      if (entry.type === "symlink") {
        add("unsafe-symlink");
        continue;
      }
      if (["fifo", "socket", "device", "block", "char", "special"].includes(entry.type)) {
        add("unsafe-special");
        continue;
      }
      if (entry.type !== "dir" && entry.type !== "file") {
        add("unsupported-change");
        continue;
      }
      if (typeof entry.mode !== "string" || !MODE_RE.test(entry.mode)) {
        add(
          entry.mode === undefined || entry.mode === null
            ? "artifact-incomplete"
            : "artifact-tampered",
        );
      }
      if (entry.type === "dir") {
        dirCount += 1;
        dirs.add(entry.path);
        if (
          entry.content !== undefined ||
          entry.size !== undefined ||
          entry.sha256 !== undefined
        ) {
          add("artifact-tampered");
        }
        continue;
      }
      fileCount += 1;
      if (entry.content === undefined || entry.content === null) {
        add("artifact-incomplete");
      } else if (!(Buffer.isBuffer(entry.content) || entry.content instanceof Uint8Array)) {
        add("artifact-tampered");
      } else {
        const content = Buffer.isBuffer(entry.content)
          ? entry.content
          : Buffer.from(entry.content);
        if (typeof entry.size !== "number" || !Number.isInteger(entry.size) || entry.size < 0) {
          add(
            entry.size === undefined || entry.size === null
              ? "artifact-incomplete"
              : "artifact-tampered",
          );
        } else if (entry.size !== content.length) {
          add("artifact-tampered");
        }
        if (typeof entry.sha256 !== "string" || !SHA256_RE.test(entry.sha256)) {
          add(
            entry.sha256 === undefined || entry.sha256 === null
              ? "artifact-incomplete"
              : "artifact-tampered",
          );
        } else if (sha256(content) !== entry.sha256) {
          add("artifact-tampered");
        }
        totalBytes += content.length;
      }
    }
    for (const entry of artifact.entries) {
      if (!isRecord(entry) || entry.type !== "file" || typeof entry.path !== "string") continue;
      const index = entry.path.lastIndexOf("/");
      if (index > 0) {
        const parent = entry.path.slice(0, index);
        if (!dirs.has(parent)) add("artifact-incomplete");
      }
    }
    if (totalBytes > DEFAULT_LIMITS.maxTotalBytes) add("artifact-too-large");
    if (!isRecord(artifact.counts)) {
      add("artifact-incomplete");
    } else if (
      artifact.counts.files !== fileCount ||
      artifact.counts.directories !== dirCount ||
      artifact.counts.bytes !== totalBytes
    ) {
      add("artifact-tampered");
    }
  }

  if (!isSha256(artifact.integrityDigest)) {
    add(
      artifact.integrityDigest === undefined || artifact.integrityDigest === null
        ? "artifact-incomplete"
        : "artifact-tampered",
    );
  } else if (reasons.length === 0) {
    if (computeArtifactIntegrity(artifact) !== artifact.integrityDigest) {
      add("artifact-tampered");
    }
  }
  return { ok: reasons.length === 0, reasonCodes: reasons };
}

function captureFailure(reasonCodes) {
  const codes = uniqueKnownReasons(reasonCodes);
  return {
    ok: false,
    artifact: null,
    reasonCodes: codes,
    evidence: buildEvidence({ state: "unavailable", replayable: false, reasonCodes: codes }),
  };
}

function finalizeFailure(reasonCodes, artifact = null) {
  const codes = uniqueKnownReasons(reasonCodes);
  return {
    ok: false,
    artifact: null,
    reasonCodes: codes,
    evidence: evidenceFromArtifact(artifact, {
      state: "unavailable",
      replayable: false,
      reasonCodes: codes,
    }),
  };
}

function replayFailure(reasonCodes, artifact = null) {
  const codes = uniqueKnownReasons(reasonCodes);
  return {
    ok: false,
    replayable: false,
    reasonCodes: codes,
    candidateDigest: null,
    workspacePath: null,
    cleanup: () => {},
    evidence: evidenceFromArtifact(artifact, {
      state: "unavailable",
      replayable: false,
      reasonCodes: codes,
    }),
  };
}

/**
 * Capture the exact candidate workspace tree into a private in-memory artifact.
 *
 * Requires explicit `allowRawCapture: true`. If capture is prohibited or a
 * suspected secret is found, returns `ok:false`, `artifact:null`, and only
 * sanitized bounded reason codes (never a sanitized patch substitute).
 */
export function captureCandidateArtifact(options = {}) {
  try {
    if (!isRecord(options)) return captureFailure(["capture-failed"]);
    const {
      workspace,
      baseRepo,
      baseHead,
      allowRawCapture = false,
      prohibitCapture = false,
      suspectedSecret = null,
      bindings = null,
      limits = {},
    } = options;

    if (allowRawCapture !== true) return captureFailure(["capture-prohibited"]);
    if (prohibitCapture === true) return captureFailure(["capture-prohibited"]);
    if (typeof prohibitCapture === "function") {
      let prohibited = false;
      try {
        prohibited = Boolean(prohibitCapture());
      } catch {
        prohibited = true;
      }
      if (prohibited) return captureFailure(["capture-prohibited"]);
    }
    if (suspectedSecret === true) return captureFailure(["capture-suspected-secret"]);

    if (!isRecord(limits)) return captureFailure(["capture-failed"]);
    const effectiveLimits = { ...DEFAULT_LIMITS };
    for (const key of Object.keys(DEFAULT_LIMITS)) {
      if (limits[key] !== undefined) {
        if (!Number.isInteger(limits[key]) || limits[key] <= 0) {
          return captureFailure(["capture-failed"]);
        }
        effectiveLimits[key] = limits[key];
      }
    }

    if (typeof workspace !== "string" || workspace.length === 0) {
      return captureFailure(["workspace-unavailable"]);
    }
    if (!isGitHash(baseHead)) return captureFailure(["base-unavailable"]);

    const root = path.resolve(workspace);
    let rootStat;
    try {
      rootStat = fs.lstatSync(root);
    } catch {
      return captureFailure(["workspace-unavailable"]);
    }
    if (rootStat.isSymbolicLink()) return captureFailure(["unsafe-symlink"]);
    if (!rootStat.isDirectory()) return captureFailure(["workspace-unavailable"]);

    const repoForGit =
      typeof baseRepo === "string" && baseRepo.length > 0 ? path.resolve(baseRepo) : root;
    const baseSafety = inspectRepositorySafety(repoForGit);
    if (!baseSafety.ok) return captureFailure([baseSafety.reason]);
    if (repoForGit !== root) {
      let rootGitStat = null;
      try {
        rootGitStat = fs.lstatSync(path.join(root, ".git"));
      } catch {
        rootGitStat = null;
      }
      if (rootGitStat) {
        const workspaceSafety = inspectRepositorySafety(root);
        if (!workspaceSafety.ok) return captureFailure([workspaceSafety.reason]);
      }
    }
    const baseBinding = resolveBaseBinding(repoForGit, baseHead);
    if (!baseBinding.ok) return captureFailure(["base-unavailable"]);

    const workspaceHead = readWorkspaceHead(root);
    if (workspaceHead.present) {
      if (!workspaceHead.ok) return captureFailure(["base-unavailable"]);
      if (workspaceHead.head !== baseHead) return captureFailure(["base-drift"]);
    }

    let digestBefore;
    let digestAfter;
    try {
      digestBefore = candidateDigest(root);
      const snapshot = snapshotWorkspace(root, {
        limits: effectiveLimits,
        suspectedSecret,
      });
      if (!snapshot.ok) return captureFailure(snapshot.reasonCodes);
      digestAfter = candidateDigest(root);
      if (digestBefore !== digestAfter) return captureFailure(["capture-unstable"]);
      if (treeDigestFromEntries(snapshot.entries) !== digestBefore) {
        return captureFailure(["capture-unstable"]);
      }

      let normalizedBindings = null;
      let bindingsDigest = null;
      if (bindings !== null && bindings !== undefined) {
        try {
          normalizedBindings = normalizeBindings(bindings);
          bindingsDigest = sha256(JSON.stringify(normalizedBindings));
        } catch {
          return captureFailure(["invalid-bindings"]);
        }
      }

      const artifact = {
        kind: REPLAY_ARTIFACT_KIND,
        schemaVersion: REPLAY_ARTIFACT_VERSION,
        publicationState: "captured",
        base: { head: baseBinding.head, tree: baseBinding.tree },
        preCheckDigest: digestBefore,
        postCheckDigest: null,
        bindings: normalizedBindings,
        bindingsDigest,
        entries: snapshot.entries,
        counts: snapshot.counts,
        integrityDigest: null,
      };
      artifact.integrityDigest = computeArtifactIntegrity(artifact);
      return {
        ok: true,
        artifact,
        reasonCodes: [],
        evidence: evidenceFromArtifact(artifact, {
          state: "captured",
          replayable: false,
        }),
      };
    } catch (err) {
      const code = err && typeof err.code === "string" ? err.code : "";
      if (code === "unsafe-symlink" || code === "unsafe-root-symlink") {
        return captureFailure(["unsafe-symlink"]);
      }
      if (code === "unsafe-special") return captureFailure(["unsafe-special"]);
      if (code === "missing-root" || code === "unsafe-root-not-directory") {
        return captureFailure(["workspace-unavailable"]);
      }
      return captureFailure(["capture-failed"]);
    }
  } catch {
    return captureFailure(["capture-failed"]);
  }
}

/**
 * Verify the post-check candidate digest equals the pre-check digest and seal
 * the captured artifact for replay verification. A mismatch is a grading
 * mutation and leaves no replayable artifact.
 */
export function finalizeCandidateArtifact(options = {}) {
  try {
    if (!isRecord(options)) return finalizeFailure(["artifact-incomplete"]);
    const { artifact, postCheckDigest } = options;
    const inspected = inspectArtifact(artifact, { allowCaptured: true });
    if (!inspected.ok) return finalizeFailure(inspected.reasonCodes, artifact);

    if (artifact.publicationState === "ready") {
      if (postCheckDigest !== undefined && postCheckDigest !== null) {
        if (!isSha256(postCheckDigest)) return finalizeFailure(["post-check-missing"], artifact);
        if (postCheckDigest !== artifact.preCheckDigest) {
          return finalizeFailure(["grading-mutation"], artifact);
        }
      }
      return {
        ok: true,
        artifact,
        reasonCodes: [],
        evidence: evidenceFromArtifact(artifact, {
          state: "sealed",
          replayable: false,
        }),
      };
    }

    if (!isSha256(postCheckDigest)) return finalizeFailure(["post-check-missing"], artifact);
    if (postCheckDigest !== artifact.preCheckDigest) {
      return finalizeFailure(["grading-mutation"], artifact);
    }
    const sealed = {
      ...artifact,
      base: { ...artifact.base },
      postCheckDigest,
      publicationState: "ready",
      integrityDigest: null,
    };
    sealed.integrityDigest = computeArtifactIntegrity(sealed);
    const verified = inspectArtifact(sealed);
    if (!verified.ok) return finalizeFailure(verified.reasonCodes, sealed);
    return {
      ok: true,
      artifact: sealed,
      reasonCodes: [],
      evidence: evidenceFromArtifact(sealed, {
        state: "sealed",
        replayable: false,
      }),
    };
  } catch {
    return finalizeFailure(["artifact-incomplete"]);
  }
}

function cleanupTempDir(dir) {
  if (typeof dir !== "string" || dir.length === 0) return;
  const makeRemovable = (current) => {
    let stat;
    try {
      stat = fs.lstatSync(current);
    } catch {
      return;
    }
    if (!stat.isDirectory() || stat.isSymbolicLink()) return;
    try {
      fs.chmodSync(current, 0o700);
    } catch {
      // Continue best-effort traversal.
    }
    let names = [];
    try {
      names = fs.readdirSync(current);
    } catch {
      return;
    }
    for (const name of names) makeRemovable(path.join(current, name));
  };
  try {
    makeRemovable(dir);
  } catch {
    // Best-effort cleanup.
  }
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // Best-effort cleanup.
  }
}

function reconstructWorkspace(root, entries) {
  let children;
  try {
    children = fs.readdirSync(root);
  } catch {
    throw unsafeError("replay-failed");
  }
  for (const name of children) {
    if (name === ".git") continue;
    const full = path.join(root, name);
    let stat;
    try {
      stat = fs.lstatSync(full);
    } catch {
      continue;
    }
    if (stat.isDirectory() && !stat.isSymbolicLink()) {
      fs.rmSync(full, { recursive: true, force: true });
    } else {
      fs.rmSync(full, { force: true });
    }
  }

  const depth = (rel) => rel.split("/").length;
  const dirEntries = entries
    .filter((entry) => entry.type === "dir")
    .slice()
    .sort((left, right) => depth(left.path) - depth(right.path) || compareNames(left.path, right.path));
  for (const entry of dirEntries) {
    const full = path.join(root, entry.path);
    fs.mkdirSync(full, { recursive: true, mode: 0o700 });
  }

  const fileEntries = entries
    .filter((entry) => entry.type === "file")
    .slice()
    .sort((left, right) => compareNames(left.path, right.path));
  for (const entry of fileEntries) {
    const full = path.join(root, entry.path);
    fs.mkdirSync(path.dirname(full), { recursive: true, mode: 0o700 });
    const flags =
      fs.constants.O_WRONLY |
      fs.constants.O_CREAT |
      fs.constants.O_TRUNC |
      (fs.constants.O_NOFOLLOW ?? 0);
    const fd = fs.openSync(full, flags, 0o600);
    try {
      const content = Buffer.isBuffer(entry.content)
        ? entry.content
        : Buffer.from(entry.content);
      let offset = 0;
      while (offset < content.length) {
        offset += fs.writeSync(fd, content, offset, content.length - offset);
      }
    } finally {
      fs.closeSync(fd);
    }
    fs.chmodSync(full, parseInt(entry.mode, 8));
  }

  const dirsForModes = dirEntries
    .slice()
    .sort((left, right) => depth(right.path) - depth(left.path) || compareNames(left.path, right.path));
  for (const entry of dirsForModes) {
    fs.chmodSync(path.join(root, entry.path), parseInt(entry.mode, 8));
  }
}

/**
 * Offline replay of a sealed artifact in a fresh disposable directory.
 * Validates the pinned base with read-only local Git queries after rejecting
 * unsafe repository config or active hooks. It never fetches, runs checkout or
 * clean filters, uses credentials, writes source repository metadata, writes
 * the original result or ledger, or retains a raw replay workspace (the
 * `keepWorkspace` option is ignored until benchctl-02 protected storage).
 */
export function replayCandidateArtifact(options = {}) {
  let tempRoot = null;
  try {
    if (!isRecord(options)) return replayFailure(["artifact-incomplete"]);
    const {
      artifact,
      baseRepo,
      baseRef = "HEAD",
      expectedBindings = null,
    } = options;

    const inspected = inspectArtifact(artifact);
    if (!inspected.ok) return replayFailure(inspected.reasonCodes, artifact);

    if (expectedBindings !== null && expectedBindings !== undefined) {
      let expectedDigest = null;
      try {
        expectedDigest = computeBindingsDigest(expectedBindings);
      } catch {
        return replayFailure(["binding-mismatch"], artifact);
      }
      if (!isSha256(artifact.bindingsDigest) || artifact.bindingsDigest !== expectedDigest) {
        return replayFailure(["binding-mismatch"], artifact);
      }
    }

    if (typeof baseRepo !== "string" || baseRepo.length === 0) {
      return replayFailure(["base-unavailable"], artifact);
    }
    const repoPath = path.resolve(baseRepo);
    const safety = inspectRepositorySafety(repoPath);
    if (!safety.ok) return replayFailure([safety.reason], artifact);
    if (typeof baseRef !== "string" || baseRef.trim().length === 0 || baseRef.trim().startsWith("-")) {
      return replayFailure(["base-unavailable"], artifact);
    }
    const resolvedBase = resolveGitCommit(repoPath, baseRef.trim());
    if (!resolvedBase) return replayFailure(["base-unavailable"], artifact);
    if (resolvedBase !== artifact.base.head) return replayFailure(["base-drift"], artifact);
    const baseTree = resolveCommitTree(repoPath, resolvedBase);
    if (!baseTree || baseTree !== artifact.base.tree) {
      return replayFailure(["base-tree-mismatch"], artifact);
    }

    try {
      tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "bench-replay-wt-"));
      fs.chmodSync(tempRoot, 0o700);
    } catch {
      if (tempRoot) cleanupTempDir(tempRoot);
      tempRoot = null;
      return replayFailure(["replay-workspace-failed"], artifact);
    }

    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      cleanupTempDir(tempRoot);
    };

    try {
      reconstructWorkspace(tempRoot, artifact.entries);
      const replayDigest = candidateDigest(tempRoot);
      if (replayDigest !== artifact.preCheckDigest) {
        cleanup();
        return replayFailure(["replay-mismatch"], artifact);
      }

      cleanup();
      return {
        ok: true,
        replayable: true,
        reasonCodes: [],
        candidateDigest: replayDigest,
        workspacePath: null,
        cleanup,
        evidence: evidenceFromArtifact(artifact, {
          state: "replayable",
          replayable: true,
        }),
      };
    } catch (err) {
      cleanup();
      const code = err && typeof err.code === "string" ? err.code : "";
      if (code === "unsafe-symlink") return replayFailure(["unsafe-symlink"], artifact);
      if (code === "unsafe-special") return replayFailure(["unsafe-special"], artifact);
      if (code === "unsafe-path") return replayFailure(["unsafe-path"], artifact);
      return replayFailure(["replay-failed"], artifact);
    }
  } catch {
    if (tempRoot) cleanupTempDir(tempRoot);
    return replayFailure(["replay-failed"], isRecord(options) ? options.artifact : null);
  }
}

/**
 * Read and normalize sanitized capture fields without trusting extra data.
 * Absent legacy evidence is explicitly distinct from a present empty-success
 * capture, and unsupported capture field versions are ineligible.
 */
function legacyAbsentEvidence() {
  return {
    present: false,
    captureVersion: null,
    state: "legacy-absent",
    replayable: false,
    eligible: false,
    reasonCodes: ["legacy-capture-absent"],
    opaqueRef: null,
    baseHead: null,
    baseTree: null,
    candidateDigest: null,
    postCheckDigest: null,
    counts: null,
    bindingsDigest: null,
  };
}

export function readCaptureEvidence(value) {
  if (!isRecord(value) || !Object.hasOwn(value, "captureVersion")) {
    return legacyAbsentEvidence();
  }
  if (value.captureVersion !== CAPTURE_FIELDS_VERSION) {
    return {
      present: true,
      captureVersion:
        typeof value.captureVersion === "number" && Number.isFinite(value.captureVersion)
          ? value.captureVersion
          : null,
      state: "unsupported-version",
      replayable: false,
      eligible: false,
      reasonCodes: ["unsupported-capture-version"],
      opaqueRef: null,
      baseHead: null,
      baseTree: null,
      candidateDigest: null,
      postCheckDigest: null,
      counts: null,
      bindingsDigest: null,
    };
  }

  const allowedStates = new Set(["captured", "sealed", "replayable", "unavailable", "expired"]);
  const state = allowedStates.has(value.state) ? value.state : "unavailable";
  const counts = sanitizeCounts(value.counts);
  const reasonCodes = uniqueKnownReasons(
    Array.isArray(value.reasonCodes) ? value.reasonCodes : [],
  );
  const replayable = value.replayable === true && state === "replayable";
  const candidateDigestValue = isSha256(value.candidateDigest) ? value.candidateDigest : null;
  const postCheckDigestValue = isSha256(value.postCheckDigest) ? value.postCheckDigest : null;
  const opaqueRef = sanitizeOpaqueRef(value.opaqueRef);
  const baseHead = isGitHash(value.baseHead) ? value.baseHead : null;
  const baseTree = isGitHash(value.baseTree) ? value.baseTree : null;
  const bindingsDigest = isSha256(value.bindingsDigest) ? value.bindingsDigest : null;

  const validReplayable =
    replayable &&
    candidateDigestValue !== null &&
    postCheckDigestValue !== null &&
    candidateDigestValue === postCheckDigestValue &&
    opaqueRef !== null &&
    counts !== null &&
    baseHead !== null &&
    baseTree !== null;
  if (replayable && !validReplayable) {
    return {
      present: true,
      captureVersion: CAPTURE_FIELDS_VERSION,
      state: "unavailable",
      replayable: false,
      eligible: false,
      reasonCodes: ["capture-evidence-invalid"],
      opaqueRef: null,
      baseHead: null,
      baseTree: null,
      candidateDigest: null,
      postCheckDigest: null,
      counts: null,
      bindingsDigest: null,
    };
  }

  if (state === "expired") {
    return {
      present: true,
      captureVersion: CAPTURE_FIELDS_VERSION,
      state: "expired",
      replayable: false,
      eligible: false,
      reasonCodes: uniqueKnownReasons(["capture-expired", ...reasonCodes]),
      opaqueRef,
      baseHead,
      baseTree,
      candidateDigest: candidateDigestValue,
      postCheckDigest: postCheckDigestValue,
      counts,
      bindingsDigest,
    };
  }

  return {
    present: true,
    captureVersion: CAPTURE_FIELDS_VERSION,
    state,
    replayable,
    eligible: validReplayable,
    reasonCodes,
    opaqueRef,
    baseHead,
    baseTree,
    candidateDigest: candidateDigestValue,
    postCheckDigest: postCheckDigestValue,
    counts,
    bindingsDigest,
  };
}
