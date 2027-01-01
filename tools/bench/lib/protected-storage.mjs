// Approved opt-in protected storage for sealed, replayed candidate artifacts
// (benchctl-02 / R1).
//
// This module owns only private encrypted retention, sanitized receipts,
// expiry and purge. It never changes candidate capture/reconstruction semantics,
// never creates another evidence envelope, and never writes result files or the
// authorization ledger. It does not install host services or keys: a caller
// supplies an explicit owner policy, a caller-held 32-byte key, owner-only
// private roots and a trusted durable deletion scheduler.
//
// The encrypted payload is a canonical allowlist of the sealed artifact
// (source bytes, modes and binding metadata). AES-256-GCM binds the sanitized
// receipt metadata as AAD with a fresh nonce per publication. Receipts contain
// no source, paths, prompts, sessions, credentials or environment data.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  finalizeCandidateArtifact,
  replayCandidateArtifact,
} from "./candidate-replay.mjs";

export const PROTECTED_STORAGE_VERSION = 1;
export const PROTECTED_STORAGE_BACKEND = "local-aes-256-gcm";
export const PROTECTED_STORAGE_ALGORITHM = "aes-256-gcm";
export const PROTECTED_STORAGE_ISOLATION_PROTOCOL = "bwrap-workflow-v1";
export const PROTECTED_STORAGE_MAX_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

const BRAND = Symbol.for("bench.protected-storage.v1");
const KEY_BYTES = 32;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const OPAQUE_REF_RE = /^candidate-capture:([0-9a-f]{64})$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const GIT_HASH_RE = /^[0-9a-f]{40}$/;
const NAME_RE = /^[0-9a-f]{64}$/;
const MAX_RECEIPT_BYTES = 8192;
const MAX_SEALED_BYTES = 768 * 1024 * 1024;
const MAX_ARTIFACT_COUNTS_TOTAL = 512 * 1024 * 1024;
const PRIVATE_KEY_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/;
const CREDENTIAL_PATTERNS = [
  /AKIA[0-9A-Z]{16}/,
  /ASIA[0-9A-Z]{16}/,
  /gh[pousr]_[A-Za-z0-9]{20,}/,
  /github_pat_[A-Za-z0-9_]{20,}/,
  /xox[baprs]-[A-Za-z0-9-]{10,}/,
  /sk-ant-[A-Za-z0-9_-]{20,}/,
  /sk-[A-Za-z0-9_-]{20,}/,
  /AIza[0-9A-Za-z_-]{30,}/,
  /aws_secret_access_key\s*[:=]\s*["']?[A-Za-z0-9/+=]{20,}/i,
  /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/,
];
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

export class ProtectedStorageError extends Error {
  constructor(code) {
    const safe = KNOWN_REASON_CODES.has(code) ? code : "capture-failed";
    super(safe);
    this.name = "ProtectedStorageError";
    this.code = safe;
  }
}

function fail(code) {
  throw new ProtectedStorageError(code);
}

function isRecord(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isSha256(value) {
  return typeof value === "string" && SHA256_RE.test(value);
}

function isGitHash(value) {
  return typeof value === "string" && GIT_HASH_RE.test(value);
}

function firstKnown(codes, fallback) {
  for (const code of Array.isArray(codes) ? codes : [codes]) {
    if (typeof code === "string" && KNOWN_REASON_CODES.has(code)) return code;
  }
  return fallback;
}

function sha256(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function safeRef(value) {
  return typeof value === "string" && OPAQUE_REF_RE.test(value) ? value : null;
}

function refFromDigest(digest) {
  return isSha256(digest) ? `candidate-capture:${digest}` : null;
}

function refId(opaqueRef) {
  const match = OPAQUE_REF_RE.exec(opaqueRef);
  return match ? match[1] : null;
}

function currentUid() {
  if (typeof process.getuid !== "function") fail("capture-prohibited");
  return process.getuid();
}

function validatePolicy(value) {
  if (!isRecord(value)) fail("capture-prohibited");
  if (value.approved !== true) fail("capture-prohibited");
  if (value.backend !== PROTECTED_STORAGE_BACKEND) fail("capture-prohibited");
  if (
    typeof value.approvalReference !== "string" ||
    value.approvalReference.length === 0 ||
    value.approvalReference.length > 200 ||
    /[\0\r\n]/.test(value.approvalReference)
  ) {
    fail("capture-prohibited");
  }
  const uid = currentUid();
  if (!Number.isInteger(value.accessOwner) || value.accessOwner !== uid) {
    fail("capture-prohibited");
  }
  if (
    !Number.isInteger(value.retentionMs) ||
    value.retentionMs <= 0 ||
    value.retentionMs > PROTECTED_STORAGE_MAX_RETENTION_MS
  ) {
    fail("capture-prohibited");
  }
  return Object.freeze({
    approved: true,
    backend: PROTECTED_STORAGE_BACKEND,
    accessOwner: uid,
    retentionMs: value.retentionMs,
    approvalReference: value.approvalReference,
  });
}

function validateKey(value) {
  if (!(Buffer.isBuffer(value) || value instanceof Uint8Array)) fail("capture-prohibited");
  if (value.length !== KEY_BYTES) fail("capture-prohibited");
  const copy = Buffer.from(value);
  if (copy.every((byte) => byte === 0)) fail("capture-prohibited");
  return copy;
}

function validateScheduler(value) {
  if (!isRecord(value)) fail("capture-prohibited");
  if (value.durable !== true) fail("capture-prohibited");
  if (typeof value.schedule !== "function") fail("capture-prohibited");
  return value;
}

function validateVisibleRoots(value) {
  if (!Array.isArray(value)) fail("unsafe-path");
  const out = [];
  for (const entry of value) {
    if (typeof entry !== "string" || entry.length === 0 || entry.includes("\0")) {
      fail("unsafe-path");
    }
    out.push(path.resolve(entry));
  }
  return out;
}

function assertNoSymlinkPath(target) {
  let current = path.parse(target).root;
  const relative = path.relative(current, target);
  const parts = relative ? relative.split(path.sep) : [];
  for (const part of parts) {
    current = path.join(current, part);
    let stat;
    try {
      stat = fs.lstatSync(current);
    } catch (err) {
      if (err && err.code === "ENOENT") return;
      fail("unsafe-path");
    }
    if (stat.isSymbolicLink()) fail("unsafe-symlink");
  }
}

function pathContains(parent, child) {
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function pathsOverlap(left, right) {
  return pathContains(left, right) || pathContains(right, left);
}

function canonicalOrResolved(value) {
  try {
    return fs.realpathSync(value);
  } catch {
    return path.resolve(value);
  }
}

function assertNotInsideGit(root) {
  let current = root;
  for (;;) {
    if (path.basename(current) === ".git") fail("unsafe-path");
    try {
      const gitStat = fs.lstatSync(path.join(current, ".git"));
      if (gitStat) fail("unsafe-path");
    } catch (err) {
      if (!err || err.code !== "ENOENT") fail("unsafe-path");
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
}

function assertRootNotVisible(root, visibleRoots) {
  const rootReal = canonicalOrResolved(root);
  for (const visible of visibleRoots) {
    const visibleReal = canonicalOrResolved(visible);
    if (pathsOverlap(root, visible) || pathsOverlap(rootReal, visibleReal)) {
      fail("unsafe-path");
    }
  }
}

function validateRootSecurity(root, uid) {
  let stat;
  try {
    stat = fs.lstatSync(root);
  } catch {
    fail("unsafe-path");
  }
  if (stat.isSymbolicLink()) fail("unsafe-symlink");
  if (!stat.isDirectory()) fail("unsafe-special");
  if (stat.uid !== uid) fail("unsafe-path");
  if ((stat.mode & 0o7777) !== 0o700) fail("unsafe-path");
  let real;
  try {
    real = fs.realpathSync(root);
  } catch {
    fail("unsafe-path");
  }
  if (real !== root) fail("unsafe-symlink");
}

function ensureDir(dir, uid, create) {
  let stat = null;
  try {
    stat = fs.lstatSync(dir);
  } catch (err) {
    if (!err || err.code !== "ENOENT") fail("unsafe-path");
  }
  if (!stat) {
    if (!create) fail("unsafe-path");
    try {
      fs.mkdirSync(dir, { mode: 0o700 });
      fs.chmodSync(dir, 0o700);
    } catch {
      fail("unsafe-path");
    }
    try {
      stat = fs.lstatSync(dir);
    } catch {
      fail("unsafe-path");
    }
  }
  if (stat.isSymbolicLink()) fail("unsafe-symlink");
  if (!stat.isDirectory()) fail("unsafe-special");
  if (stat.uid !== uid) fail("unsafe-path");
  if ((stat.mode & 0o7777) !== 0o700) fail("unsafe-path");
}

function fsyncDir(dir) {
  let fd;
  try {
    const flags = fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY ?? 0);
    fd = fs.openSync(dir, flags);
    fs.fsyncSync(fd);
  } catch (err) {
    if (!err || (err.code !== "EINVAL" && err.code !== "ENOTSUP" && err.code !== "EISDIR")) {
      fail("unsafe-path");
    }
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Best effort.
      }
    }
  }
}

function atomicWriteFile(dir, finalName, data, uid, { overwrite = false } = {}) {
  const finalPath = path.join(dir, finalName);
  if (!overwrite) {
    try {
      fs.lstatSync(finalPath);
      fail("unsafe-path");
    } catch (err) {
      if (err instanceof ProtectedStorageError) throw err;
      if (!err || err.code !== "ENOENT") fail("unsafe-path");
    }
  }
  const tempName = `.tmp-${process.pid}-${crypto.randomBytes(12).toString("hex")}`;
  const tempPath = path.join(dir, tempName);
  const flags =
    fs.constants.O_WRONLY |
    fs.constants.O_CREAT |
    fs.constants.O_EXCL |
    (fs.constants.O_NOFOLLOW ?? 0);
  let fd;
  let renamed = false;
  try {
    fd = fs.openSync(tempPath, flags, 0o600);
    fs.fchmodSync(fd, 0o600);
    let offset = 0;
    while (offset < data.length) {
      offset += fs.writeSync(fd, data, offset, data.length - offset);
    }
    fs.fsyncSync(fd);
    const tempStat = fs.fstatSync(fd);
    if (
      !tempStat.isFile() ||
      tempStat.uid !== uid ||
      tempStat.nlink !== 1 ||
      (tempStat.mode & 0o7777) !== 0o600 ||
      tempStat.size !== data.length
    ) {
      fail("unsafe-path");
    }
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tempPath, finalPath);
    renamed = true;
    const finalStat = fs.lstatSync(finalPath);
    if (
      finalStat.isSymbolicLink() ||
      !finalStat.isFile() ||
      finalStat.uid !== uid ||
      finalStat.nlink !== 1 ||
      (finalStat.mode & 0o7777) !== 0o600 ||
      finalStat.size !== data.length
    ) {
      fail("unsafe-path");
    }
    fsyncDir(dir);
  } catch (err) {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Best effort.
      }
    }
    if (!renamed) {
      try {
        fs.unlinkSync(tempPath);
      } catch {
        // Best effort.
      }
    }
    if (err instanceof ProtectedStorageError) throw err;
    fail("publication-interrupted");
  }
}

function readOwnerFile(fullPath, maxBytes, uid, { missing = "artifact-incomplete" } = {}) {
  let stat;
  try {
    stat = fs.lstatSync(fullPath);
  } catch (err) {
    if (err && err.code === "ENOENT") return { ok: false, code: missing };
    return { ok: false, code: "unsafe-path" };
  }
  if (stat.isSymbolicLink()) return { ok: false, code: "unsafe-symlink" };
  if (!stat.isFile()) return { ok: false, code: "unsafe-special" };
  if (stat.uid !== uid || stat.nlink !== 1 || (stat.mode & 0o7777) !== 0o600) {
    return { ok: false, code: "unsafe-path" };
  }
  if (stat.size > maxBytes) return { ok: false, code: "artifact-too-large" };
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
  let fd;
  try {
    fd = fs.openSync(fullPath, flags);
  } catch (err) {
    if (err && err.code === "ELOOP") return { ok: false, code: "unsafe-symlink" };
    return { ok: false, code: "unsafe-path" };
  }
  try {
    const opened = fs.fstatSync(fd);
    if (
      !opened.isFile() ||
      opened.dev !== stat.dev ||
      opened.ino !== stat.ino ||
      opened.uid !== uid ||
      opened.nlink !== 1 ||
      (opened.mode & 0o7777) !== 0o600 ||
      opened.size > maxBytes
    ) {
      return {
        ok: false,
        code:
          opened.isFile() && opened.dev === stat.dev && opened.ino === stat.ino
            ? opened.size > maxBytes
              ? "artifact-too-large"
              : "unsafe-path"
            : "unsafe-path",
      };
    }
    const buffer = Buffer.allocUnsafe(opened.size);
    let offset = 0;
    while (offset < opened.size) {
      const read = fs.readSync(fd, buffer, offset, opened.size - offset, offset);
      if (read <= 0) break;
      offset += read;
    }
    if (offset !== opened.size) return { ok: false, code: "artifact-incomplete" };
    return { ok: true, data: buffer, stat: opened };
  } catch {
    return { ok: false, code: "unsafe-path" };
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // Best effort.
    }
  }
}

function sanitizeCounts(counts) {
  if (!isRecord(counts)) return null;
  const { files, directories, bytes } = counts;
  const valid = (value) => Number.isInteger(value) && value >= 0 && value <= MAX_ARTIFACT_COUNTS_TOTAL;
  if (!valid(files) || !valid(directories) || !valid(bytes)) return null;
  return { files, directories, bytes };
}

function sanitizeReceipt(value) {
  return {
    receiptVersion: PROTECTED_STORAGE_VERSION,
    opaqueRef: value.opaqueRef,
    state: value.state,
    algorithm: PROTECTED_STORAGE_ALGORITHM,
    createdAt: value.createdAt,
    expiresAt: value.expiresAt,
    expiredAt: value.expiredAt,
    deletionScheduled: value.deletionScheduled === true,
    integrityDigest: value.integrityDigest,
    baseHead: value.baseHead,
    baseTree: value.baseTree,
    candidateDigest: value.candidateDigest,
    postCheckDigest: value.postCheckDigest,
    bindingsDigest: value.bindingsDigest,
    counts: sanitizeCounts(value.counts),
  };
}

const RECEIPT_KEYS = Object.freeze([
  "algorithm",
  "baseHead",
  "baseTree",
  "bindingsDigest",
  "candidateDigest",
  "counts",
  "createdAt",
  "deletionScheduled",
  "expiredAt",
  "expiresAt",
  "integrityDigest",
  "opaqueRef",
  "postCheckDigest",
  "receiptVersion",
  "state",
]);

function parseReceipt(data, expectedRef) {
  let parsed;
  try {
    parsed = JSON.parse(data.toString("utf8"));
  } catch {
    return { ok: false, code: "artifact-tampered" };
  }
  if (!isRecord(parsed)) return { ok: false, code: "artifact-tampered" };
  const keys = Object.keys(parsed).sort();
  if (keys.length !== RECEIPT_KEYS.length || keys.some((key, index) => key !== RECEIPT_KEYS[index])) {
    return { ok: false, code: "artifact-tampered" };
  }
  const id = refId(expectedRef);
  if (
    parsed.receiptVersion !== PROTECTED_STORAGE_VERSION ||
    parsed.opaqueRef !== expectedRef ||
    (parsed.state !== "active" && parsed.state !== "expired") ||
    parsed.algorithm !== PROTECTED_STORAGE_ALGORITHM ||
    parsed.deletionScheduled !== true ||
    !isSha256(parsed.integrityDigest) ||
    parsed.integrityDigest !== id ||
    !isGitHash(parsed.baseHead) ||
    !isGitHash(parsed.baseTree) ||
    !isSha256(parsed.candidateDigest) ||
    !isSha256(parsed.postCheckDigest) ||
    parsed.candidateDigest !== parsed.postCheckDigest ||
    (parsed.bindingsDigest !== null && !isSha256(parsed.bindingsDigest)) ||
    !Number.isSafeInteger(parsed.createdAt) ||
    parsed.createdAt <= 0 ||
    !Number.isSafeInteger(parsed.expiresAt) ||
    parsed.expiresAt <= parsed.createdAt ||
    parsed.expiresAt > parsed.createdAt + PROTECTED_STORAGE_MAX_RETENTION_MS
  ) {
    return { ok: false, code: "artifact-tampered" };
  }
  if (parsed.state === "active") {
    if (parsed.expiredAt !== null) return { ok: false, code: "artifact-tampered" };
  } else if (
    !Number.isSafeInteger(parsed.expiredAt) ||
    parsed.expiredAt < parsed.createdAt
  ) {
    return { ok: false, code: "artifact-tampered" };
  }
  const counts = sanitizeCounts(parsed.counts);
  if (!counts) return { ok: false, code: "artifact-tampered" };
  return {
    ok: true,
    receipt: sanitizeReceipt({ ...parsed, counts }),
  };
}

function buildAad(receipt) {
  return Buffer.from(
    JSON.stringify([
      "bench-protected-candidate-artifact-v1",
      receipt.receiptVersion,
      receipt.opaqueRef,
      receipt.integrityDigest,
      receipt.baseHead,
      receipt.baseTree,
      receipt.candidateDigest,
      receipt.postCheckDigest,
      receipt.bindingsDigest,
      receipt.counts.files,
      receipt.counts.directories,
      receipt.counts.bytes,
      receipt.createdAt,
      receipt.expiresAt,
    ]),
    "utf8",
  );
}

function buildPayload(artifact) {
  return {
    payloadVersion: PROTECTED_STORAGE_VERSION,
    kind: artifact.kind,
    schemaVersion: artifact.schemaVersion,
    publicationState: artifact.publicationState,
    base: { head: artifact.base.head, tree: artifact.base.tree },
    preCheckDigest: artifact.preCheckDigest,
    postCheckDigest: artifact.postCheckDigest,
    bindings: artifact.bindings,
    bindingsDigest: artifact.bindingsDigest,
    entries: artifact.entries.map((entry) =>
      entry.type === "file"
        ? {
            type: "file",
            path: entry.path,
            mode: entry.mode,
            size: entry.size,
            sha256: entry.sha256,
            contentBase64: Buffer.from(entry.content).toString("base64"),
          }
        : { type: "dir", path: entry.path, mode: entry.mode },
    ),
    counts: {
      files: artifact.counts.files,
      directories: artifact.counts.directories,
      bytes: artifact.counts.bytes,
    },
    integrityDigest: artifact.integrityDigest,
  };
}

function strictBase64(value) {
  if (typeof value !== "string" || value.length % 4 !== 0) return null;
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(value)) return null;
  const buffer = Buffer.from(value, "base64");
  if (buffer.toString("base64") !== value) return null;
  return buffer;
}

function restoreArtifact(payload) {
  if (
    !isRecord(payload) ||
    payload.payloadVersion !== PROTECTED_STORAGE_VERSION ||
    payload.kind !== "candidate-replay-artifact" ||
    payload.schemaVersion !== 1 ||
    payload.publicationState !== "ready" ||
    !isRecord(payload.base) ||
    !isGitHash(payload.base.head) ||
    !isGitHash(payload.base.tree) ||
    !isSha256(payload.preCheckDigest) ||
    !isSha256(payload.postCheckDigest) ||
    payload.preCheckDigest !== payload.postCheckDigest ||
    (payload.bindingsDigest !== null && !isSha256(payload.bindingsDigest)) ||
    !Array.isArray(payload.entries)
  ) {
    return null;
  }
  const entries = [];
  for (const entry of payload.entries) {
    if (!isRecord(entry) || typeof entry.path !== "string" || typeof entry.mode !== "string") {
      return null;
    }
    if (entry.type === "dir") {
      entries.push({ type: "dir", path: entry.path, mode: entry.mode });
      continue;
    }
    if (
      entry.type !== "file" ||
      typeof entry.size !== "number" ||
      !isSha256(entry.sha256)
    ) {
      return null;
    }
    const content = strictBase64(entry.contentBase64);
    if (!content) return null;
    entries.push({
      type: "file",
      path: entry.path,
      mode: entry.mode,
      size: entry.size,
      sha256: entry.sha256,
      content,
    });
  }
  return {
    kind: payload.kind,
    schemaVersion: payload.schemaVersion,
    publicationState: payload.publicationState,
    base: { head: payload.base.head, tree: payload.base.tree },
    preCheckDigest: payload.preCheckDigest,
    postCheckDigest: payload.postCheckDigest,
    bindings: payload.bindings ?? null,
    bindingsDigest: payload.bindingsDigest ?? null,
    entries,
    counts: sanitizeCounts(payload.counts),
    integrityDigest: payload.integrityDigest,
  };
}

function isSensitivePath(rel) {
  if (typeof rel !== "string") return true;
  const parts = rel.split("/");
  const base = parts[parts.length - 1].toLowerCase();
  const lowerParts = parts.map((part) => part.toLowerCase());
  if (
    lowerParts.some((part) =>
      [".ssh", ".aws", ".gnupg", ".kube", ".azure", ".git"].includes(part),
    )
  ) {
    return true;
  }
  if (lowerParts.includes(".docker") && base === "config.json") return true;
  if (lowerParts.includes(".pi") && lowerParts.some((part) => ["agent", "sessions", "session", "state"].includes(part))) {
    return true;
  }
  if (base === ".env" || base.startsWith(".env.")) return true;
  if (
    [
      ".netrc",
      ".npmrc",
      ".pypirc",
      ".git-credentials",
      "credentials.json",
      "secrets.json",
      "authorized_keys",
    ].includes(base)
  ) {
    return true;
  }
  if (/^id_(rsa|dsa|ecdsa|ed25519)(\..+)?$/.test(base)) return true;
  if (/\.(pem|key|p12|pfx)$/.test(base)) return true;
  return false;
}

function containsSensitiveContent(content) {
  const text = Buffer.from(content).toString("latin1");
  if (PRIVATE_KEY_RE.test(text)) return true;
  return CREDENTIAL_PATTERNS.some((pattern) => pattern.test(text));
}

function screenArtifact(artifact) {
  for (const entry of artifact.entries) {
    if (isSensitivePath(entry.path)) return false;
    if (entry.type === "file" && containsSensitiveContent(entry.content)) return false;
  }
  return true;
}

function scheduleDeletion(scheduler, receipt) {
  let result;
  try {
    result = scheduler.schedule(
      Object.freeze({
        version: PROTECTED_STORAGE_VERSION,
        opaqueRef: receipt.opaqueRef,
        createdAt: receipt.createdAt,
        expiresAt: receipt.expiresAt,
      }),
    );
  } catch {
    return false;
  }
  if (result && typeof result.then === "function") return false;
  if (result === false) return false;
  if (isRecord(result) && result.ok === false) return false;
  return true;
}

function validatePublishContext(context, configuredVisibleRoots) {
  if (!isRecord(context)) fail("capture-prohibited");
  if (context.isolated !== true) fail("capture-prohibited");
  if (context.protocol !== PROTECTED_STORAGE_ISOLATION_PROTOCOL) fail("capture-prohibited");
  let extra = [];
  if (context.visibleRoots !== undefined) {
    extra = validateVisibleRoots(context.visibleRoots);
  }
  return [...configuredVisibleRoots, ...extra];
}

function validateTtl(ttlMs, retentionMs) {
  if (ttlMs === undefined) return retentionMs;
  if (
    !Number.isInteger(ttlMs) ||
    ttlMs <= 0 ||
    ttlMs > retentionMs ||
    ttlMs > PROTECTED_STORAGE_MAX_RETENTION_MS
  ) {
    fail("capture-prohibited");
  }
  return ttlMs;
}

/**
 * Create an owner-only encrypted protected store.
 *
 * Required options:
 *   root: absolute owner-only 0700 directory path (created if absent; parent
 *         must already exist)
 *   key: caller-held 32-byte Buffer/Uint8Array; never written to disk or env
 *   policy: { approved: true, backend, accessOwner, retentionMs,
 *             approvalReference }
 *   deletionScheduler: { durable: true, schedule({ opaqueRef, expiresAt,
 *                       createdAt, version }) } (durable, owner-provided)
 *   visibleRoots: array of paths visible inside model/grader mounts or result
 *                 roots; the store root must not overlap any of them
 *   now: optional clock function (milliseconds) for deterministic tests
 */
export function createProtectedStore(options = {}) {
  if (!isRecord(options)) fail("capture-prohibited");
  const policy = validatePolicy(options.policy);
  const key = validateKey(options.key);
  const scheduler = validateScheduler(options.deletionScheduler);
  const visibleRoots = validateVisibleRoots(options.visibleRoots);
  const now =
    options.now === undefined
      ? () => Date.now()
      : options.now;
  if (typeof now !== "function") fail("capture-prohibited");
  if (typeof options.root !== "string" || options.root.length === 0 || options.root.includes("\0")) {
    fail("unsafe-path");
  }
  if (!path.isAbsolute(options.root)) fail("unsafe-path");
  const root = path.resolve(options.root);
  if (root === path.parse(root).root) fail("unsafe-path");
  const uid = policy.accessOwner;

  assertNoSymlinkPath(root);
  assertNotInsideGit(root);
  assertRootNotVisible(root, visibleRoots);
  let rootExists = false;
  try {
    const stat = fs.lstatSync(root);
    rootExists = true;
    if (stat.isSymbolicLink()) fail("unsafe-symlink");
    if (!stat.isDirectory()) fail("unsafe-special");
  } catch (err) {
    if (err instanceof ProtectedStorageError) throw err;
    if (!err || err.code !== "ENOENT") fail("unsafe-path");
  }
  if (!rootExists) {
    const parent = path.dirname(root);
    let parentStat;
    try {
      parentStat = fs.lstatSync(parent);
    } catch {
      fail("unsafe-path");
    }
    if (parentStat.isSymbolicLink()) fail("unsafe-symlink");
    if (!parentStat.isDirectory()) fail("unsafe-special");
    try {
      fs.mkdirSync(root, { mode: 0o700 });
      fs.chmodSync(root, 0o700);
    } catch {
      fail("unsafe-path");
    }
  }
  validateRootSecurity(root, uid);
  const objectsDir = path.join(root, "objects");
  const receiptsDir = path.join(root, "receipts");
  ensureDir(objectsDir, uid, true);
  ensureDir(receiptsDir, uid, true);

  function ensureLayout() {
    assertNoSymlinkPath(root);
    validateRootSecurity(root, uid);
    ensureDir(objectsDir, uid, false);
    ensureDir(receiptsDir, uid, false);
  }

  function receiptPathFor(opaqueRef) {
    const id = refId(opaqueRef);
    if (!id) fail("unsafe-path");
    return {
      id,
      objectPath: path.join(objectsDir, `${id}.bin`),
      receiptPath: path.join(receiptsDir, `${id}.json`),
    };
  }

  function readReceipt(opaqueRef) {
    const { receiptPath } = receiptPathFor(opaqueRef);
    const read = readOwnerFile(receiptPath, MAX_RECEIPT_BYTES, uid, {
      missing: "artifact-incomplete",
    });
    if (!read.ok) return read;
    const parsed = parseReceipt(read.data, opaqueRef);
    if (!parsed.ok) return parsed;
    return { ok: true, receipt: parsed.receipt };
  }

  function writeReceipt(receipt, { overwrite = false } = {}) {
    const { receiptPath } = receiptPathFor(receipt.opaqueRef);
    const data = Buffer.from(`${JSON.stringify(sanitizeReceipt(receipt), null, 2)}\n`, "utf8");
    if (data.length > MAX_RECEIPT_BYTES) fail("artifact-too-large");
    atomicWriteFile(path.dirname(receiptPath), path.basename(receiptPath), data, uid, {
      overwrite,
    });
  }

  function removePrivateFile(fullPath) {
    let stat;
    try {
      stat = fs.lstatSync(fullPath);
    } catch (err) {
      if (err && err.code === "ENOENT") return { ok: true, missing: true };
      return { ok: false, code: "unsafe-path" };
    }
    if (stat.isSymbolicLink()) return { ok: false, code: "unsafe-symlink" };
    if (!stat.isFile()) return { ok: false, code: "unsafe-special" };
    if (stat.uid !== uid || stat.nlink !== 1 || (stat.mode & 0o7777) !== 0o600) {
      return { ok: false, code: "unsafe-path" };
    }
    try {
      fs.unlinkSync(fullPath);
    } catch {
      return { ok: false, code: "unsafe-path" };
    }
    return { ok: true };
  }

  function purgeInternal(opaqueRef, { requireReceipt = true } = {}) {
    const { objectPath, receiptPath } = receiptPathFor(opaqueRef);
    let read = readReceipt(opaqueRef);
    if (!read.ok) {
      if (read.code === "artifact-incomplete" && !requireReceipt) {
        // Idempotent cleanup may remove an orphan object without a receipt.
        const removed = removePrivateFile(objectPath);
        if (!removed.ok) return { ok: false, code: removed.code };
        return { ok: true, state: "unavailable", changed: !removed.missing, receipt: null };
      }
      return { ok: false, code: read.code };
    }
    let receipt = read.receipt;
    let changed = false;
    if (receipt.state !== "expired") {
      const objectCheck = readOwnerFile(objectPath, MAX_SEALED_BYTES, uid, {
        missing: "artifact-incomplete",
      });
      if (!objectCheck.ok && objectCheck.code !== "artifact-incomplete") {
        return { ok: false, code: objectCheck.code };
      }
      const nowMs = Math.trunc(now());
      if (!Number.isSafeInteger(nowMs) || nowMs <= 0) return { ok: false, code: "capture-failed" };
      receipt = {
        ...receipt,
        state: "expired",
        expiredAt: Math.max(receipt.createdAt, nowMs),
      };
      try {
        writeReceipt(receipt, { overwrite: true });
      } catch (err) {
        return {
          ok: false,
          code: err instanceof ProtectedStorageError ? err.code : "unsafe-path",
        };
      }
      changed = true;
    }
    const removed = removePrivateFile(objectPath);
    if (!removed.ok) {
      return { ok: false, code: removed.code, receipt: sanitizeReceipt(receipt) };
    }
    if (!removed.missing) changed = true;
    // Verify no receipt/object raw leftovers remain beyond the sanitized receipt.
    const finalRead = readOwnerFile(receiptPath, MAX_RECEIPT_BYTES, uid, {
      missing: "artifact-incomplete",
    });
    if (!finalRead.ok) return { ok: false, code: finalRead.code };
    return {
      ok: true,
      state: "expired",
      changed,
      reasonCodes: ["capture-expired"],
      receipt: sanitizeReceipt(receipt),
    };
  }

  function statusInternal(opaqueRef) {
    const { objectPath } = receiptPathFor(opaqueRef);
    const read = readReceipt(opaqueRef);
    if (!read.ok) {
      if (read.code === "artifact-incomplete") {
        const objectStat = readOwnerFile(objectPath, MAX_SEALED_BYTES, uid, {
          missing: "artifact-incomplete",
        });
        if (objectStat.ok) {
          return {
            ok: false,
            state: "unavailable",
            opaqueRef,
            reasonCodes: ["publication-interrupted"],
            receipt: null,
            expiresAt: null,
          };
        }
        if (objectStat.code !== "artifact-incomplete") {
          return {
            ok: false,
            state: "unavailable",
            opaqueRef,
            reasonCodes: [objectStat.code],
            receipt: null,
            expiresAt: null,
          };
        }
      }
      return {
        ok: false,
        state: "unavailable",
        opaqueRef,
        reasonCodes: [firstKnown(read.code, "artifact-tampered")],
        receipt: null,
        expiresAt: null,
      };
    }
    const receipt = read.receipt;
    const nowMs = Math.trunc(now());
    if (!Number.isSafeInteger(nowMs) || nowMs <= 0) {
      return {
        ok: false,
        state: "unavailable",
        opaqueRef,
        reasonCodes: ["capture-failed"],
        receipt: sanitizeReceipt(receipt),
        expiresAt: receipt.expiresAt,
      };
    }
    if (receipt.state === "expired" || nowMs >= receipt.expiresAt) {
      const purged = purgeInternal(opaqueRef, { requireReceipt: true });
      if (!purged.ok) {
        return {
          ok: false,
          state: purged.state === "expired" ? "expired" : "unavailable",
          opaqueRef,
          reasonCodes: ["capture-expired"],
          receipt: purged.receipt ?? sanitizeReceipt({ ...receipt, state: "expired", expiredAt: receipt.expiredAt ?? nowMs }),
          expiresAt: receipt.expiresAt,
        };
      }
      return {
        ok: true,
        state: "expired",
        opaqueRef,
        reasonCodes: ["capture-expired"],
        receipt: purged.receipt,
        expiresAt: receipt.expiresAt,
      };
    }
    const objectRead = readOwnerFile(objectPath, MAX_SEALED_BYTES, uid, {
      missing: "artifact-incomplete",
    });
    if (!objectRead.ok) {
      return {
        ok: false,
        state: "unavailable",
        opaqueRef,
        reasonCodes: [objectRead.code],
        receipt: sanitizeReceipt(receipt),
        expiresAt: receipt.expiresAt,
      };
    }
    return {
      ok: true,
      state: "stored",
      opaqueRef,
      reasonCodes: [],
      receipt: sanitizeReceipt(receipt),
      expiresAt: receipt.expiresAt,
    };
  }

  function cleanupInternal() {
    ensureLayout();
    const nowMs = Math.trunc(now());
    if (!Number.isSafeInteger(nowMs) || nowMs <= 0) fail("capture-failed");
    const purged = [];
    const cleaned = [];
    for (const dir of [objectsDir, receiptsDir]) {
      let names;
      try {
        names = fs.readdirSync(dir);
      } catch {
        fail("unsafe-path");
      }
      for (const name of names) {
        const full = path.join(dir, name);
        if (name.startsWith(".tmp-")) {
          const removed = removePrivateFile(full);
          if (!removed.ok) return { ok: false, reasonCodes: [removed.code] };
          if (!removed.missing) cleaned.push(name);
        }
      }
    }
    let receiptNames;
    try {
      receiptNames = fs.readdirSync(receiptsDir);
    } catch {
      fail("unsafe-path");
    }
    for (const name of receiptNames) {
      if (name.startsWith(".tmp-")) continue;
      if (!/^[0-9a-f]{64}\.json$/.test(name)) {
        return { ok: false, reasonCodes: ["unsafe-path"] };
      }
      const opaqueRef = `candidate-capture:${name.slice(0, 64)}`;
      const status = statusInternal(opaqueRef);
      if (!status.ok && status.state !== "expired") {
        if (status.reasonCodes.includes("artifact-incomplete")) continue;
        return { ok: false, reasonCodes: status.reasonCodes };
      }
      if (status.state === "expired") purged.push(opaqueRef);
    }
    // Remove orphan objects (no receipt or expired receipt) safely.
    let objectNames;
    try {
      objectNames = fs.readdirSync(objectsDir);
    } catch {
      fail("unsafe-path");
    }
    for (const name of objectNames) {
      if (name.startsWith(".tmp-")) continue;
      if (!/^[0-9a-f]{64}\.bin$/.test(name)) {
        return { ok: false, reasonCodes: ["unsafe-path"] };
      }
      const opaqueRef = `candidate-capture:${name.slice(0, 64)}`;
      const read = readReceipt(opaqueRef);
      if (read.ok && read.receipt.state === "active" && nowMs < read.receipt.expiresAt) {
        continue;
      }
      if (!read.ok && read.code === "artifact-incomplete") {
        // Orphan object without a receipt.
      } else if (read.ok && read.receipt.state === "active") {
        // Expired active receipt was handled above; ensure it is purged.
        const purgedOne = purgeInternal(opaqueRef, { requireReceipt: true });
        if (!purgedOne.ok) return { ok: false, reasonCodes: [purgedOne.code] };
        purged.push(opaqueRef);
        continue;
      } else if (!read.ok) {
        return { ok: false, reasonCodes: [read.code] };
      }
      const removed = removePrivateFile(path.join(objectsDir, name));
      if (!removed.ok) return { ok: false, reasonCodes: [removed.code] };
      if (!removed.missing) cleaned.push(name);
    }
    return {
      ok: true,
      reasonCodes: [],
      purged: [...new Set(purged)],
      purgedCount: new Set(purged).size,
      cleanedCount: cleaned.length,
      now: nowMs,
    };
  }

  const store = {
    version: PROTECTED_STORAGE_VERSION,
    backend: PROTECTED_STORAGE_BACKEND,
    publishSealedArtifact({ artifact, baseRepo, context: publishContext, ttlMs } = {}) {
      let opaqueRef = null;
      try {
        // A sealed provisional artifact would produce multiple reason codes;
        // expose only bounded codes and never raw artifact data.
        opaqueRef = isRecord(artifact) ? refFromDigest(artifact.integrityDigest) : null;
        const visible = validatePublishContext(publishContext, visibleRoots);
        assertRootNotVisible(root, visible);
        ensureLayout();
        if (!isRecord(artifact)) fail("artifact-incomplete");
        if (artifact.publicationState !== "ready") fail("publication-interrupted");
        const finalized = finalizeCandidateArtifact({
          artifact,
          postCheckDigest: artifact.postCheckDigest,
        });
        if (!finalized.ok) fail(firstKnown(finalized.reasonCodes, "artifact-invalid"));
        const sealedArtifact = finalized.artifact;
        opaqueRef = refFromDigest(sealedArtifact.integrityDigest);
        if (!opaqueRef) fail("artifact-invalid");
        if (typeof baseRepo !== "string" || baseRepo.length === 0) fail("base-unavailable");
        const replay = replayCandidateArtifact({
          artifact: sealedArtifact,
          baseRepo,
          expectedBindings: sealedArtifact.bindings ?? null,
        });
        if (
          !replay.ok ||
          replay.replayable !== true ||
          replay.workspacePath !== null ||
          replay.candidateDigest !== sealedArtifact.preCheckDigest ||
          !isRecord(replay.evidence) ||
          replay.evidence.replayable !== true ||
          replay.evidence.opaqueRef !== opaqueRef
        ) {
          fail(firstKnown(replay.reasonCodes, "replay-mismatch"));
        }
        if (!screenArtifact(sealedArtifact)) fail("capture-suspected-secret");
        const counts = sanitizeCounts(sealedArtifact.counts);
        if (!counts) fail("artifact-invalid");
        const nowMs = Math.trunc(now());
        if (!Number.isSafeInteger(nowMs) || nowMs <= 0) fail("capture-failed");
        const ttl = validateTtl(ttlMs, policy.retentionMs);
        const expiresAt = nowMs + ttl;
        if (expiresAt > nowMs + PROTECTED_STORAGE_MAX_RETENTION_MS) {
          fail("capture-prohibited");
        }

        // Existing receipt: idempotent while active, never extends expiry.
        const existingRead = readReceipt(opaqueRef);
        if (existingRead.ok) {
          const existing = existingRead.receipt;
          if (existing.state === "expired" || nowMs >= existing.expiresAt) {
            if (existing.state !== "expired") purgeInternal(opaqueRef, { requireReceipt: true });
            return {
              ok: false,
              state: "expired",
              opaqueRef,
              reasonCodes: ["capture-expired"],
              receipt: sanitizeReceipt({ ...existing, state: "expired", expiredAt: existing.expiredAt ?? nowMs }),
            };
          }
          const status = statusInternal(opaqueRef);
          if (!status.ok) {
            return {
              ok: false,
              state: status.state,
              opaqueRef,
              reasonCodes: status.reasonCodes,
              receipt: status.receipt,
            };
          }
          return {
            ok: true,
            state: "stored",
            opaqueRef,
            reasonCodes: [],
            existing: true,
            receipt: status.receipt,
          };
        }
        if (existingRead.code !== "artifact-incomplete") {
          return {
            ok: false,
            state: "unavailable",
            opaqueRef,
            reasonCodes: [firstKnown(existingRead.code, "artifact-incomplete")],
          };
        }
        // Clean a prior orphan object before creating a fresh publication.
        const objectPath = receiptPathFor(opaqueRef).objectPath;
        const orphanRemoved = removePrivateFile(objectPath);
        if (!orphanRemoved.ok) {
          return { ok: false, state: "unavailable", opaqueRef, reasonCodes: [orphanRemoved.code] };
        }

        const receipt = sanitizeReceipt({
          receiptVersion: PROTECTED_STORAGE_VERSION,
          opaqueRef,
          state: "active",
          algorithm: PROTECTED_STORAGE_ALGORITHM,
          createdAt: nowMs,
          expiresAt,
          expiredAt: null,
          deletionScheduled: true,
          integrityDigest: sealedArtifact.integrityDigest,
          baseHead: sealedArtifact.base.head,
          baseTree: sealedArtifact.base.tree,
          candidateDigest: sealedArtifact.preCheckDigest,
          postCheckDigest: sealedArtifact.postCheckDigest,
          bindingsDigest: sealedArtifact.bindingsDigest ?? null,
          counts,
        });
        // Require durable deletion scheduling before any raw bytes touch disk.
        if (!scheduleDeletion(scheduler, receipt)) fail("publication-interrupted");

        const payload = Buffer.from(JSON.stringify(buildPayload(sealedArtifact)), "utf8");
        const aad = buildAad(receipt);
        const nonce = crypto.randomBytes(NONCE_BYTES);
        const cipher = crypto.createCipheriv(PROTECTED_STORAGE_ALGORITHM, key, nonce, {
          authTagLength: TAG_BYTES,
        });
        cipher.setAAD(aad);
        const ciphertext = Buffer.concat([cipher.update(payload), cipher.final()]);
        const tag = cipher.getAuthTag();
        const sealedEnvelope = Buffer.from(
          `${JSON.stringify({
            envelopeVersion: PROTECTED_STORAGE_VERSION,
            algorithm: PROTECTED_STORAGE_ALGORITHM,
            nonce: nonce.toString("base64"),
            tag: tag.toString("base64"),
            ciphertext: ciphertext.toString("base64"),
          })}\n`,
          "utf8",
        );
        if (sealedEnvelope.length > MAX_SEALED_BYTES) fail("artifact-too-large");

        const objectPathFinal = path.join(objectsDir, `${refId(opaqueRef)}.bin`);
        const receiptPathFinal = path.join(receiptsDir, `${refId(opaqueRef)}.json`);
        let objectWritten = false;
        let receiptWritten = false;
        try {
          atomicWriteFile(objectsDir, path.basename(objectPathFinal), sealedEnvelope, uid);
          objectWritten = true;
          const receiptData = Buffer.from(`${JSON.stringify(receipt, null, 2)}\n`, "utf8");
          atomicWriteFile(receiptsDir, path.basename(receiptPathFinal), receiptData, uid);
          receiptWritten = true;
          fsyncDir(root);
        } catch (err) {
          if (!receiptWritten) {
            try {
              fs.unlinkSync(objectPathFinal);
            } catch {
              // Best effort rollback; without a receipt it is not usable.
            }
          }
          if (receiptWritten) {
            try {
              fs.unlinkSync(receiptPathFinal);
            } catch {
              // Best effort.
            }
            try {
              fs.unlinkSync(objectPathFinal);
            } catch {
              // Best effort.
            }
          }
          throw err;
        }
        if (!objectWritten || !receiptWritten) fail("publication-interrupted");
        return {
          ok: true,
          state: "stored",
          opaqueRef,
          reasonCodes: [],
          receipt: sanitizeReceipt(receipt),
        };
      } catch (err) {
        const code =
          err instanceof ProtectedStorageError
            ? err.code
            : "publication-interrupted";
        return {
          ok: false,
          state: code === "capture-expired" ? "expired" : "unavailable",
          opaqueRef: safeRef(opaqueRef),
          reasonCodes: [firstKnown(code, "publication-interrupted")],
        };
      }
    },
    getStatus(opaqueRef) {
      try {
        const ref = safeRef(opaqueRef);
        if (!ref) {
          return {
            ok: false,
            state: "unavailable",
            opaqueRef: null,
            reasonCodes: ["unsafe-path"],
            receipt: null,
            expiresAt: null,
          };
        }
        ensureLayout();
        return statusInternal(ref);
      } catch (err) {
        return {
          ok: false,
          state: "unavailable",
          opaqueRef: safeRef(opaqueRef),
          reasonCodes: [
            firstKnown(err instanceof ProtectedStorageError ? err.code : "capture-failed", "capture-failed"),
          ],
          receipt: null,
          expiresAt: null,
        };
      }
    },
    readArtifact(opaqueRef) {
      try {
        const ref = safeRef(opaqueRef);
        if (!ref) {
          return {
            ok: false,
            state: "unavailable",
            opaqueRef: null,
            reasonCodes: ["unsafe-path"],
          };
        }
        ensureLayout();
        const status = statusInternal(ref);
        if (status.state === "expired") {
          return {
            ok: false,
            state: "expired",
            opaqueRef: ref,
            reasonCodes: ["capture-expired"],
            receipt: status.receipt,
          };
        }
        if (!status.ok) {
          return {
            ok: false,
            state: status.state,
            opaqueRef: ref,
            reasonCodes: status.reasonCodes,
            receipt: status.receipt ?? null,
          };
        }
        const receipt = status.receipt;
        const { objectPath } = receiptPathFor(ref);
        const objectRead = readOwnerFile(objectPath, MAX_SEALED_BYTES, uid, {
          missing: "artifact-incomplete",
        });
        if (!objectRead.ok) {
          return {
            ok: false,
            state: "unavailable",
            opaqueRef: ref,
            reasonCodes: [objectRead.code],
            receipt: sanitizeReceipt(receipt),
          };
        }
        let envelope;
        try {
          envelope = JSON.parse(objectRead.data.toString("utf8"));
        } catch {
          return {
            ok: false,
            state: "unavailable",
            opaqueRef: ref,
            reasonCodes: ["artifact-tampered"],
            receipt: sanitizeReceipt(receipt),
          };
        }
        if (
          !isRecord(envelope) ||
          envelope.envelopeVersion !== PROTECTED_STORAGE_VERSION ||
          envelope.algorithm !== PROTECTED_STORAGE_ALGORITHM ||
          typeof envelope.nonce !== "string" ||
          typeof envelope.tag !== "string" ||
          typeof envelope.ciphertext !== "string"
        ) {
          return {
            ok: false,
            state: "unavailable",
            opaqueRef: ref,
            reasonCodes: ["artifact-tampered"],
            receipt: sanitizeReceipt(receipt),
          };
        }
        const nonce = strictBase64(envelope.nonce);
        const tag = strictBase64(envelope.tag);
        const ciphertext = strictBase64(envelope.ciphertext);
        if (!nonce || !tag || !ciphertext || nonce.length !== NONCE_BYTES || tag.length !== TAG_BYTES) {
          return {
            ok: false,
            state: "unavailable",
            opaqueRef: ref,
            reasonCodes: ["artifact-tampered"],
            receipt: sanitizeReceipt(receipt),
          };
        }
        let plaintext;
        try {
          const decipher = crypto.createDecipheriv(PROTECTED_STORAGE_ALGORITHM, key, nonce, {
            authTagLength: TAG_BYTES,
          });
          decipher.setAAD(buildAad(receipt));
          decipher.setAuthTag(tag);
          plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
        } catch {
          return {
            ok: false,
            state: "unavailable",
            opaqueRef: ref,
            reasonCodes: ["artifact-tampered"],
            receipt: sanitizeReceipt(receipt),
          };
        }
        let payload;
        try {
          payload = JSON.parse(plaintext.toString("utf8"));
        } catch {
          return {
            ok: false,
            state: "unavailable",
            opaqueRef: ref,
            reasonCodes: ["artifact-tampered"],
            receipt: sanitizeReceipt(receipt),
          };
        }
        const artifact = restoreArtifact(payload);
        if (!artifact || !artifact.integrityDigest) {
          return {
            ok: false,
            state: "unavailable",
            opaqueRef: ref,
            reasonCodes: ["artifact-tampered"],
            receipt: sanitizeReceipt(receipt),
          };
        }
        const expectedRef = refFromDigest(artifact.integrityDigest);
        if (
          expectedRef !== ref ||
          artifact.integrityDigest !== receipt.integrityDigest ||
          artifact.base.head !== receipt.baseHead ||
          artifact.base.tree !== receipt.baseTree ||
          artifact.preCheckDigest !== receipt.candidateDigest ||
          artifact.postCheckDigest !== receipt.postCheckDigest ||
          (artifact.bindingsDigest ?? null) !== receipt.bindingsDigest ||
          !artifact.counts ||
          artifact.counts.files !== receipt.counts.files ||
          artifact.counts.directories !== receipt.counts.directories ||
          artifact.counts.bytes !== receipt.counts.bytes
        ) {
          return {
            ok: false,
            state: "unavailable",
            opaqueRef: ref,
            reasonCodes: ["artifact-tampered"],
            receipt: sanitizeReceipt(receipt),
          };
        }
        const verified = finalizeCandidateArtifact({
          artifact,
          postCheckDigest: artifact.postCheckDigest,
        });
        if (!verified.ok) {
          return {
            ok: false,
            state: "unavailable",
            opaqueRef: ref,
            reasonCodes: [firstKnown(verified.reasonCodes, "artifact-tampered")],
            receipt: sanitizeReceipt(receipt),
          };
        }
        return {
          ok: true,
          state: "stored",
          opaqueRef: ref,
          reasonCodes: [],
          artifact: verified.artifact,
          receipt: sanitizeReceipt(receipt),
        };
      } catch (err) {
        return {
          ok: false,
          state: "unavailable",
          opaqueRef: safeRef(opaqueRef),
          reasonCodes: [
            firstKnown(
              err instanceof ProtectedStorageError ? err.code : "artifact-tampered",
              "artifact-tampered",
            ),
          ],
        };
      }
    },
    purge(opaqueRef) {
      try {
        const ref = safeRef(opaqueRef);
        if (!ref) {
          return {
            ok: false,
            state: "unavailable",
            opaqueRef: null,
            changed: false,
            reasonCodes: ["unsafe-path"],
            receipt: null,
          };
        }
        ensureLayout();
        const result = purgeInternal(ref, { requireReceipt: false });
        if (!result.ok) {
          return {
            ok: false,
            state: "unavailable",
            opaqueRef: ref,
            changed: false,
            reasonCodes: [firstKnown(result.code, "artifact-tampered")],
            receipt: result.receipt ?? null,
          };
        }
        return {
          ok: true,
          state: result.state,
          opaqueRef: ref,
          changed: result.changed === true,
          reasonCodes:
            result.state === "expired"
              ? ["capture-expired"]
              : ["artifact-incomplete"],
          receipt: result.receipt ?? null,
        };
      } catch (err) {
        return {
          ok: false,
          state: "unavailable",
          opaqueRef: safeRef(opaqueRef),
          changed: false,
          reasonCodes: [
            firstKnown(err instanceof ProtectedStorageError ? err.code : "unsafe-path", "unsafe-path"),
          ],
          receipt: null,
        };
      }
    },
    purgeExpired() {
      try {
        return cleanupInternal();
      } catch (err) {
        return {
          ok: false,
          reasonCodes: [
            firstKnown(err instanceof ProtectedStorageError ? err.code : "unsafe-path", "unsafe-path"),
          ],
        };
      }
    },
    startupCleanup() {
      try {
        return cleanupInternal();
      } catch (err) {
        return {
          ok: false,
          reasonCodes: [
            firstKnown(err instanceof ProtectedStorageError ? err.code : "unsafe-path", "unsafe-path"),
          ],
        };
      }
    },
    destroy() {
      key.fill(0);
    },
  };
  Object.defineProperty(store, BRAND, { value: true, enumerable: false });
  return Object.freeze(store);
}

export function isProtectedStore(value) {
  return Boolean(
    value &&
      typeof value === "object" &&
      value[BRAND] === true &&
      typeof value.publishSealedArtifact === "function" &&
      typeof value.getStatus === "function" &&
      typeof value.readArtifact === "function" &&
      typeof value.purge === "function" &&
      typeof value.purgeExpired === "function" &&
      typeof value.startupCleanup === "function" &&
      typeof value.destroy === "function",
  );
}
