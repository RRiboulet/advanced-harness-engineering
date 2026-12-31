// Offline, read-only final review binding for `run.mjs --isolated-review`.
//
// This module never signs, never reads a private key, never runs a grader or
// provider command, and never writes the candidate workspace or result file.
// It provides:
//   - candidateDigest(cwd): a stable SHA-256 tree digest of the exact files,
//     modes, and directory entries (including ignored/untracked files), with
//     the root `.git` entry excluded. Symlinks and special files fail closed.
//   - deterministic statement construction for a human reviewer to inspect and
//     sign externally as a detached Ed25519 attestation.
//   - fail-closed verification against a separately pinned trusted public key.
//
// Cryptographic verification binds the exact statement bytes to knowledge of
// the private key matching the pinned public key. It does not, by itself,
// establish the reviewer's human identity, independence, trustworthiness, or
// review quality; those remain process and key-pinning controls. Verification
// never approves, promotes, or regrades a result.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { evaluateCellAcceptance } from "./acceptance.mjs";
import { totalUsageSignal } from "./events.mjs";

export const REVIEW_DOMAIN = "advanced-harness-engineering/tools/bench/isolated-final-review/v1";
export const REVIEW_KIND = "isolated-final-review-attestation";
export const VERDICT_KIND = "isolated-final-review-verdict";
export const REVIEW_ROLES = Object.freeze(["reviewer", "security-reviewer"]);
export const REVIEW_DECISIONS = Object.freeze(["approve", "reject"]);

const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
const SHA256_RE = /^[0-9a-f]{64}$/;
const GIT_HASH_RE = /^[0-9a-f]{40}$/;
const TASK_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@%+-]*$/;
const REVIEWED_ISOLATION = "bwrap-v1";
const ARM_GUIDANCE = Object.freeze({
  vanilla: "none",
  harness: "warn",
  "current-warn": "warn",
  candidate: "adaptive",
});
const SENSITIVE_TASK_RE = /(?:^|[^a-z0-9])audit[-_]?redaction(?:$|[^a-z0-9])/i;

function isRecord(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isSha256(value) {
  return typeof value === "string" && SHA256_RE.test(value);
}

function isGitHash(value) {
  return typeof value === "string" && GIT_HASH_RE.test(value);
}

function isTaskId(value) {
  return typeof value === "string" && value.length <= 200 && TASK_ID_RE.test(value);
}

function isLabel(value) {
  return isTaskId(value);
}

function isModelId(value) {
  return typeof value === "string" && value.length <= 200 && MODEL_RE.test(value);
}

function unsafeError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function compareNames(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

/**
 * Stable SHA-256 hex digest of the exact tree at `cwd`.
 *
 * Includes regular file contents and permission bits, directory entries and
 * their modes, ignored and untracked files, and excludes only the root `.git`
 * entry. Any symlink, FIFO, socket, device, or other special entry throws.
 * Only the digest is returned; no snapshot or manifest is written or stored.
 * An optional `onEntry` hook observes the same entries/bytes being hashed with
 * `dir`, `file`, `chunk`, and `file-end` events; throwing from it aborts digest
 * computation fail-closed.
 */
export function candidateDigest(cwd, options = {}) {
  const onEntry = typeof options?.onEntry === "function" ? options.onEntry : null;
  if (typeof cwd !== "string" || cwd.length === 0) {
    throw unsafeError("unsafe-root", "candidate workspace path must be a non-empty string");
  }
  const root = path.resolve(cwd);
  let rootStat;
  try {
    rootStat = fs.lstatSync(root);
  } catch {
    throw unsafeError("missing-root", "candidate workspace does not exist or cannot be read");
  }
  if (rootStat.isSymbolicLink()) {
    throw unsafeError("unsafe-root-symlink", "candidate workspace root must not be a symlink");
  }
  if (!rootStat.isDirectory()) {
    throw unsafeError("unsafe-root-not-directory", "candidate workspace root must be a directory");
  }

  const hash = crypto.createHash("sha256");
  hash.update(`${JSON.stringify(["isolated-final-review-tree", 1, REVIEW_DOMAIN])}\n`);
  let entryCount = 0;

  const addEntry = (type, rel, mode, extra = []) => {
    entryCount += 1;
    hash.update(`${JSON.stringify([type, rel, mode, ...extra])}\n`);
  };

  const walk = (dir, relDir) => {
    let names;
    try {
      names = fs.readdirSync(dir);
    } catch {
      throw unsafeError("unsafe-read-dir", "candidate workspace contains an unreadable directory");
    }
    names.sort(compareNames);
    for (const name of names) {
      if (relDir === "" && name === ".git") continue;
      const rel = relDir === "" ? name : `${relDir}/${name}`;
      const full = path.join(dir, name);
      let stat;
      try {
        stat = fs.lstatSync(full);
      } catch {
        throw unsafeError("unsafe-entry", "candidate workspace entry disappeared or cannot be inspected");
      }
      const mode = (stat.mode & 0o7777).toString(8).padStart(4, "0");
      if (stat.isSymbolicLink()) {
        throw unsafeError("unsafe-symlink", "candidate workspace contains a symlink");
      }
      if (stat.isDirectory()) {
        addEntry("dir", rel, mode);
        onEntry?.({ type: "dir", path: rel, mode });
        walk(full, rel);
        continue;
      }
      if (!stat.isFile()) {
        throw unsafeError("unsafe-special", "candidate workspace contains a special file");
      }

      const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
      let fd;
      try {
        fd = fs.openSync(full, flags);
      } catch {
        throw unsafeError("unsafe-open", "candidate workspace file cannot be safely opened");
      }
      try {
        const fstat = fs.fstatSync(fd);
        if (!fstat.isFile()) {
          throw unsafeError("unsafe-special", "candidate workspace entry changed to a special file");
        }
        const fileMode = (fstat.mode & 0o7777).toString(8).padStart(4, "0");
        onEntry?.({ type: "file", path: rel, mode: fileMode, size: fstat.size });
        const fileHash = crypto.createHash("sha256");
        const buffer = Buffer.allocUnsafe(64 * 1024);
        let total = 0;
        for (;;) {
          const read = fs.readSync(fd, buffer, 0, buffer.length, null);
          if (read <= 0) break;
          const chunk = buffer.subarray(0, read);
          total += read;
          fileHash.update(chunk);
          onEntry?.({ type: "chunk", path: rel, bytes: Buffer.from(chunk) });
        }
        const fileDigest = fileHash.digest("hex");
        onEntry?.({ type: "file-end", path: rel, mode: fileMode, size: total, sha256: fileDigest });
        addEntry("file", rel, fileMode, [total, fileDigest]);
      } finally {
        fs.closeSync(fd);
      }
    }
  };

  walk(root, "");
  hash.update(`${JSON.stringify(["end", entryCount])}\n`);
  return hash.digest("hex");
}

function canonicalJson(value) {
  if (value === null || value === undefined) return "null";
  if (typeof value !== "object") {
    if (typeof value === "number" && !Number.isFinite(value)) return "null";
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  const keys = Object.keys(value).sort(compareNames);
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
}

function normalizeRole(value) {
  if (typeof value !== "string") return null;
  const role = value.trim();
  return REVIEW_ROLES.includes(role) ? role : null;
}

function normalizeDecision(value) {
  if (typeof value !== "string") return null;
  const lower = value.trim().toLowerCase();
  if (["approve", "approved", "accept", "accepted", "pass", "passed", "ok"].includes(lower)) return "approve";
  if (["reject", "rejected", "deny", "denied", "fail", "failed"].includes(lower)) return "reject";
  return null;
}

function extractBindings(result) {
  const protocol = isRecord(result?.protocol) ? result.protocol : {};
  const finalReview = isRecord(result?.finalReview) ? result.finalReview : {};
  return {
    task: result?.cell?.task ?? null,
    model: result?.cell?.model ?? null,
    state: result?.cell?.state ?? null,
    arm: result?.arm ?? null,
    runner: result?.runner ?? null,
    isolation: protocol.isolation ?? null,
    category: protocol.category ?? null,
    guidance: protocol.guidance ?? null,
    candidate: protocol.candidate ?? null,
    revision: protocol.revision ?? null,
    snapshot: protocol.snapshot ?? null,
    promptSha256: protocol.promptSha256 ?? null,
    checkSha256: protocol.checkSha256 ?? null,
    permissions: protocol.permissions ?? null,
    config: protocol.config ?? null,
    profile: result?.profile ?? protocol.profile ?? null,
    finalReview: {
      required: finalReview.required ?? null,
      candidateDigest: finalReview.candidateDigest ?? null,
      postCheckDigest: finalReview.postCheckDigest ?? null,
      status: finalReview.status ?? null,
    },
  };
}

function cryptoHash(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

/**
 * Deterministic statement bytes binding the exact raw result file bytes, the
 * exact workspace tree digest, the explicit role and decision, and a domain
 * separation value. The returned bytes are what an external reviewer signs.
 */
export function buildReviewStatement({ result, resultSha256, workspaceDigest, role, decision = "approve" }) {
  const normalizedRole = normalizeRole(role);
  if (!normalizedRole) {
    throw unsafeError("invalid-role", "role must be reviewer or security-reviewer");
  }
  const normalizedDecision = normalizeDecision(decision);
  if (!normalizedDecision) {
    throw unsafeError("invalid-decision", "decision must be approve or reject");
  }
  if (!isSha256(resultSha256)) {
    throw unsafeError("invalid-result-digest", "result digest must be a 64-character lowercase SHA-256 hex string");
  }
  if (!isSha256(workspaceDigest)) {
    throw unsafeError("invalid-workspace-digest", "workspace digest must be a 64-character lowercase SHA-256 hex string");
  }
  const bindings = extractBindings(result);
  const statement = {
    schemaVersion: 1,
    kind: REVIEW_KIND,
    domain: REVIEW_DOMAIN,
    role: normalizedRole,
    decision: normalizedDecision,
    resultSha256,
    resultDigest: resultSha256,
    workspaceDigest,
    finalFileDigest: workspaceDigest,
    candidateDigest: bindings.finalReview.candidateDigest,
    postCheckDigest: bindings.finalReview.postCheckDigest,
    task: bindings.task,
    arm: bindings.arm,
    isolation: bindings.isolation,
    revision: bindings.revision,
    snapshot: bindings.snapshot,
    promptSha256: bindings.promptSha256,
    checkSha256: bindings.checkSha256,
    profile: bindings.profile,
    bindings,
  };
  const bytes = Buffer.from(canonicalJson(statement), "utf8");
  return { statement, bytes };
}

function readRawFile(filePath, label) {
  if (typeof filePath !== "string" || filePath.length === 0) {
    throw unsafeError(`missing-${label}`, `${label} path is required`);
  }
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch {
    throw unsafeError(`missing-${label}`, `${label} file does not exist or cannot be read`);
  }
  if (!stat.isFile()) throw unsafeError(`invalid-${label}`, `${label} must be a regular file`);
  try {
    return fs.readFileSync(filePath);
  } catch {
    throw unsafeError(`invalid-${label}`, `${label} file cannot be read`);
  }
}

function parseResultBytes(raw) {
  let text;
  try {
    text = raw.toString("utf8");
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    const parsed = JSON.parse(text);
    if (!isRecord(parsed)) throw new Error("not an object");
    return parsed;
  } catch {
    throw unsafeError("invalid-result-json", "saved result is not a valid JSON object");
  }
}

function validateFinalReviewShape(result, workspaceDigest) {
  const failures = [];
  const finalReview = result?.finalReview;
  if (!isRecord(finalReview)) return ["final-review-missing"];
  if (finalReview.required !== true) failures.push("final-review-not-required");
  if (finalReview.status !== "pending") failures.push("final-review-not-pending");
  if (
    finalReview.stale === true ||
    finalReview.malformed === true ||
    finalReview.ineligible === true
  ) {
    failures.push("final-review-inconsistent");
  }
  const pre = finalReview.candidateDigest;
  const post = finalReview.postCheckDigest;
  if (!isSha256(pre) || !isSha256(post)) {
    failures.push("final-review-digest-invalid");
  } else if (pre !== post) {
    failures.push("final-review-pre-post-mismatch");
  } else if (workspaceDigest !== pre) {
    failures.push("workspace-digest-mismatch");
  }
  return failures;
}

function validateProtocolAndIdentity(result) {
  const failures = [];
  const add = (code) => {
    if (!failures.includes(code)) failures.push(code);
  };
  const protocol = isRecord(result?.protocol) ? result.protocol : null;
  if (!protocol) add("protocol-missing");

  if (result?.schemaVersion !== 1) add("schema-version-invalid");

  if (protocol) {
    if (protocol.version !== 1) add("protocol-version-invalid");
    if (!Object.prototype.hasOwnProperty.call(protocol, "isolation") || protocol.isolation === null || protocol.isolation === undefined || protocol.isolation === "") {
      add("isolation-missing");
    } else if (protocol.isolation !== REVIEWED_ISOLATION) {
      add("isolation-invalid");
    }
  }

  const cell = isRecord(result?.cell) ? result.cell : null;
  if (!cell) add("cell-missing");
  else {
    if (!isTaskId(cell.task)) add("cell-task-invalid");
    if (!isModelId(cell.model)) add("cell-model-invalid");
    if (!isLabel(cell.state)) add("cell-state-invalid");
  }

  const arm = typeof result?.arm === "string" ? result.arm : null;
  if (!arm || !Object.hasOwn(ARM_GUIDANCE, arm)) add("arm-invalid");
  const runner = typeof result?.runner === "string" ? result.runner : null;
  if (runner !== "pi") add("runner-invalid");

  if (protocol) {
    if (runner === "pi" && protocol.runner !== runner) add("protocol-runner-mismatch");
    if (cell && isModelId(cell.model) && protocol.model !== cell.model) add("protocol-model-mismatch");
    if (arm && Object.hasOwn(ARM_GUIDANCE, arm) && protocol.arm !== arm) add("protocol-arm-mismatch");
    if (arm && Object.hasOwn(ARM_GUIDANCE, arm)) {
      if (protocol.candidate !== (arm === "candidate")) add("protocol-candidate-mismatch");
      if (protocol.guidance !== ARM_GUIDANCE[arm]) add("protocol-guidance-mismatch");
    }

    const permissions = isRecord(protocol.permissions) ? protocol.permissions : null;
    if (!permissions) add("protocol-permissions-missing");
    else {
      const expectedRunnerArm = arm === "vanilla" ? "vanilla" : "harness";
      if (
        (runner === "pi" && permissions.runner !== "pi") ||
        (arm && Object.hasOwn(ARM_GUIDANCE, arm) && permissions.arm !== expectedRunnerArm) ||
        permissions.isolatedWorktree !== true ||
        permissions.worktree !== true ||
        permissions.allowDirty !== false ||
        permissions.approval !== "--approve" ||
        !Array.isArray(permissions.envOverrideKeys) ||
        permissions.envOverrideKeys.some((key) => typeof key !== "string" || key.length === 0)
      ) {
        add("protocol-permissions-mismatch");
      }
    }

    const revision = isRecord(protocol.revision) ? protocol.revision : null;
    if (!revision) add("revision-missing");
    else if (!isGitHash(revision.commit) || !isGitHash(revision.treeHash) || typeof revision.dirty !== "boolean") {
      add("revision-invalid");
    }

    const snapshot = isRecord(protocol.snapshot) ? protocol.snapshot : null;
    if (!snapshot) add("snapshot-missing");
    else {
      if (
        !isLabel(snapshot.fixture) ||
        !isGitHash(snapshot.commit) ||
        !isGitHash(snapshot.treeHash) ||
        !isGitHash(snapshot.expectedTreeHash)
      ) {
        add("snapshot-invalid");
      } else if (snapshot.expectedTreeHash !== snapshot.treeHash) {
        add("snapshot-tree-mismatch");
      }
      if (snapshot.clean !== true) add("snapshot-not-clean");
      if (isGitHash(snapshot.commit) && result?.worktreeHead !== undefined && result.worktreeHead !== snapshot.commit) {
        add("snapshot-commit-mismatch");
      }
    }

    if (!isSha256(protocol.promptSha256)) add("prompt-sha256-invalid");
    if (typeof result?.prompt !== "string") add("prompt-missing");
    else if (isSha256(protocol.promptSha256) && cryptoHash(result.prompt) !== protocol.promptSha256) {
      add("prompt-sha256-mismatch");
    }
    if (!isSha256(protocol.checkSha256)) add("check-sha256-invalid");
    if (protocol.category !== null && protocol.category !== undefined && !isLabel(protocol.category)) {
      add("protocol-category-invalid");
    }
  }

  if (result?.isolatedWorktree !== true) add("isolated-worktree-missing");
  if (result?.repoOverride !== null && result?.repoOverride !== undefined) add("repo-override-not-allowed");
  if (result?.repoState !== undefined && result?.repoState !== null) {
    const repoState = isRecord(result.repoState) ? result.repoState : null;
    if (
      !repoState ||
      repoState.isGit !== true ||
      repoState.dirty !== false ||
      repoState.dirtyAllowed !== false
    ) {
      add("repo-state-mismatch");
    }
  }
  if (!isRecord(result?.check)) add("check-missing");
  return failures;
}

function validateResultShape(result, workspaceDigest) {
  const failures = validateProtocolAndIdentity(result);
  for (const failure of validateFinalReviewShape(result, workspaceDigest)) {
    if (!failures.includes(failure)) failures.push(failure);
  }
  return failures;
}

/**
 * Build the exact statement for a saved isolated result and reviewer workspace.
 * This performs binding/shape validation only; full eligibility is enforced by
 * verifyReviewAttestation.
 */
export function prepareReviewStatement({ resultPath, workspace, role = "reviewer", decision = "approve" } = {}) {
  const raw = readRawFile(resultPath, "result");
  const result = parseResultBytes(raw);
  const resultSha256 = crypto.createHash("sha256").update(raw).digest("hex");
  let workspaceDigest;
  try {
    workspaceDigest = candidateDigest(workspace);
  } catch (err) {
    const code = typeof err?.code === "string" && /^[a-z0-9-]+$/.test(err.code) ? err.code : "unsafe-workspace";
    throw unsafeError(code, `candidate workspace is not safe: ${code}`);
  }
  const failures = validateResultShape(result, workspaceDigest);
  if (failures.length > 0) {
    const err = unsafeError(failures[0], `result/workspace binding rejected: ${failures.join(", ")}`);
    err.reasons = failures;
    throw err;
  }
  const { statement, bytes } = buildReviewStatement({
    result,
    resultSha256,
    workspaceDigest,
    role,
    decision,
  });
  return { statement, bytes, resultSha256, workspaceDigest };
}

function loadTrustedPublicKey(publicKeyPath) {
  const raw = readRawFile(publicKeyPath, "public-key");
  const text = raw.toString("utf8").trim();
  if (!text || /PRIVATE KEY/i.test(text)) {
    throw unsafeError("invalid-public-key", "public key must be a public Ed25519 key, not a private key");
  }
  let keyObject = null;
  try {
    if (text.startsWith("-----BEGIN")) {
      keyObject = crypto.createPublicKey({ key: raw, format: "pem" });
    } else if (/^[0-9a-fA-F]{64}$/.test(text)) {
      const rawKey = Buffer.from(text, "hex");
      keyObject = crypto.createPublicKey({
        key: Buffer.concat([ED25519_SPKI_PREFIX, rawKey]),
        format: "der",
        type: "spki",
      });
    } else if (raw.length === 32) {
      keyObject = crypto.createPublicKey({
        key: Buffer.concat([ED25519_SPKI_PREFIX, raw]),
        format: "der",
        type: "spki",
      });
    } else {
      const compact = text.replace(/\s+/g, "");
      const decoded = Buffer.from(compact, "base64");
      if (decoded.length === 32 && decoded.toString("base64").replace(/=+$/, "") === compact.replace(/=+$/, "")) {
        keyObject = crypto.createPublicKey({
          key: Buffer.concat([ED25519_SPKI_PREFIX, decoded]),
          format: "der",
          type: "spki",
        });
      } else {
        keyObject = crypto.createPublicKey({ key: raw, format: "der", type: "spki" });
      }
    }
  } catch {
    throw unsafeError("invalid-public-key", "trusted public key is malformed or unsupported");
  }
  if (!keyObject || keyObject.type !== "public" || keyObject.asymmetricKeyType !== "ed25519") {
    throw unsafeError("invalid-public-key", "trusted public key must be Ed25519");
  }
  return keyObject;
}

function decodeSignatureBytes(value) {
  if (Buffer.isBuffer(value) && value.length === 64) return value;
  if (typeof value !== "string") return null;
  const text = value.trim();
  if (/^[0-9a-fA-F]{128}$/.test(text)) return Buffer.from(text, "hex");
  const compact = text.replace(/\s+/g, "");
  if (!compact) return null;
  if (/^[A-Za-z0-9+/]+={0,2}$/.test(compact)) {
    const decoded = Buffer.from(compact, "base64");
    if (decoded.length === 64 && decoded.toString("base64").replace(/=+$/, "") === compact.replace(/=+$/, "")) {
      return decoded;
    }
  }
  return null;
}

function readDetachedSignature(signaturePath) {
  const raw = readRawFile(signaturePath, "signature");
  if (raw.length === 64) return raw;
  const text = raw.toString("utf8");
  const direct = decodeSignatureBytes(text);
  if (direct) return direct;
  try {
    const parsed = JSON.parse(text);
    if (isRecord(parsed)) {
      for (const key of ["signature", "sig"]) {
        const decoded = decodeSignatureBytes(parsed[key]);
        if (decoded) return decoded;
      }
    }
  } catch {
    // fall through to structured error below
  }
  throw unsafeError("invalid-signature", "detached signature must be a 64-byte Ed25519 signature");
}

function sanitizeReasons(values) {
  const result = [];
  for (const value of values) {
    if (typeof value !== "string") continue;
    const safe = value.replace(/[^a-zA-Z0-9._:-]/g, "-").slice(0, 120);
    if (safe && !result.includes(safe)) result.push(safe);
  }
  return result;
}

function taskRequiresSecurityReviewer(result) {
  const task = result?.cell?.task;
  return typeof task === "string" && SENSITIVE_TASK_RE.test(task);
}

/** Reuse the exact final-review eligibility reasons for trusted controller gating. */
export function reviewEligibilityReasons(result) {
  return validateCellEligibility(result);
}

/** Derive the pinned review role: sensitive audit-redaction tasks require security-reviewer. */
export function requiredReviewRole(result) {
  return taskRequiresSecurityReviewer(result) ? "security-reviewer" : "reviewer";
}

function validateCheckEligibility(result, reasons) {
  const add = (reason) => {
    if (!reasons.includes(reason)) reasons.push(reason);
  };
  const check = result?.check;
  if (!isRecord(check)) {
    add("check-missing");
    return;
  }
  if (check.passed !== true || check.status !== "passed" || check.assessed !== true) {
    add("check-not-passed");
  }
  if (typeof check.command !== "string" || check.command.trim().length === 0) {
    add("check-command-missing");
  }
  if (check.exitCode === undefined || check.exitCode === null) {
    add("check-exit-missing");
  } else if (check.exitCode !== 0) {
    add("check-exit-not-zero");
  }
  if (check.timedOut === true) add("check-timeout");
  if (check.signal !== undefined && check.signal !== null && check.signal !== "") add("check-signal");
  if (!Array.isArray(check.failures)) add("check-malformed");
  else if (check.failures.length > 0) add("check-failures-nonempty");
}

function validateAccountingEligibility(result, reasons) {
  const add = (reason) => {
    if (!reasons.includes(reason)) reasons.push(reason);
  };
  const accounting = result?.accounting;
  if (!isRecord(accounting)) {
    add("usage-accounting-missing");
    return;
  }
  if (accounting.captureComplete !== true) add("usage-capture-incomplete");
  if (accounting.workerCountMismatch === true) add("usage-worker-count-mismatch");
  else if (accounting.workerCountMismatch !== false) add("usage-accounting-malformed");

  const expectedWorkers = accounting.expectedWorkers;
  const missingWorkers = accounting.missingWorkers;
  let countsValid = true;
  if (!Number.isInteger(expectedWorkers) || expectedWorkers < 0) {
    add("usage-accounting-malformed");
    countsValid = false;
  }
  if (!Number.isInteger(missingWorkers) || missingWorkers < 0) {
    add("usage-accounting-malformed");
    countsValid = false;
  } else if (missingWorkers > 0) {
    add("usage-worker-missing");
  }

  let workersTokensKnown = true;
  let workersTokensSum = null;
  if (!Array.isArray(accounting.workers)) {
    add("usage-accounting-malformed");
    workersTokensKnown = false;
  } else {
    let directWorkers = 0;
    let sum = 0;
    for (const worker of accounting.workers) {
      if (!isRecord(worker)) {
        add("usage-worker-malformed");
        workersTokensKnown = false;
        continue;
      }
      if (worker.parentWorkerId === null || worker.parentWorkerId === undefined) directWorkers += 1;
      else if (typeof worker.parentWorkerId !== "string") {
        add("usage-worker-malformed");
        workersTokensKnown = false;
      }
      const workerTokens = isRecord(worker.tokens) ? worker.tokens : null;
      const total = workerTokens && typeof workerTokens.totalTokens === "number" && Number.isFinite(workerTokens.totalTokens)
        ? workerTokens.totalTokens
        : workerTokens && typeof workerTokens.total === "number" && Number.isFinite(workerTokens.total)
          ? workerTokens.total
          : null;
      const incomplete =
        worker.missingSession === true ||
        worker.source === "missing" ||
        worker.malformed === true ||
        worker.truncated === true ||
        worker.incomplete === true ||
        worker.unreadable === true ||
        worker.tokensKnown !== true ||
        !workerTokens ||
        workerTokens.known !== true ||
        total === null ||
        total < 0;
      if (incomplete) {
        add("usage-worker-incomplete");
        workersTokensKnown = false;
        continue;
      }
      sum += total;
    }
    if (countsValid && Number.isInteger(expectedWorkers) && directWorkers !== expectedWorkers) {
      add("usage-worker-count-mismatch");
    }
    if (workersTokensKnown) workersTokensSum = sum;
  }

  const parent = isRecord(accounting.parent) ? accounting.parent : null;
  let parentTokensTotal = null;
  if (!parent) {
    add("usage-parent-incomplete");
  } else {
    const parentTokens = isRecord(parent.tokens) ? parent.tokens : null;
    parentTokensTotal =
      parentTokens &&
      typeof parentTokens.totalTokens === "number" &&
      Number.isFinite(parentTokens.totalTokens) &&
      parentTokens.totalTokens >= 0
        ? parentTokens.totalTokens
        : null;
    if (parent.tokensKnown !== true || !parentTokens || parentTokens.known !== true || parentTokensTotal === null) {
      add("usage-parent-incomplete");
    }
  }

  const tokens = isRecord(accounting.tokens) ? accounting.tokens : null;
  if (!tokens) {
    add("usage-unknown");
    return;
  }
  if (tokens.known !== true) add("usage-unknown");
  if (tokens.unknownReasons !== undefined) {
    if (!Array.isArray(tokens.unknownReasons)) add("usage-accounting-malformed");
    else if (tokens.unknownReasons.length > 0) add("usage-unknown-reasons");
  }
  if (tokens.parentKnown !== true || tokens.workersKnown !== true) add("usage-accounting-contradictory");

  const parentTotal = tokens.parent;
  const workersTotal = tokens.workers;
  const total = tokens.total;
  const hasValidTotals =
    typeof parentTotal === "number" && Number.isFinite(parentTotal) && parentTotal >= 0 &&
    typeof workersTotal === "number" && Number.isFinite(workersTotal) && workersTotal >= 0 &&
    typeof total === "number" && Number.isFinite(total) && total >= 0;
  if (!hasValidTotals) {
    if (tokens.known === true) add("usage-unknown");
    return;
  }
  if (total !== parentTotal + workersTotal) add("usage-accounting-contradictory");
  if (parentTokensTotal !== null && parentTotal !== parentTokensTotal) add("usage-accounting-contradictory");
  if (workersTokensKnown && workersTokensSum !== null && workersTotal !== workersTokensSum) {
    add("usage-accounting-contradictory");
  }
}

function validateCellEligibility(result) {
  const reasons = [];
  const add = (reason) => {
    if (!reasons.includes(reason)) reasons.push(reason);
  };
  if (result?.stale === true || result?.malformed === true || result?.finalReview?.stale === true || result?.finalReview?.malformed === true) {
    add("stale-or-malformed-cell");
  }

  const acceptance = evaluateCellAcceptance(result);
  if (acceptance.status !== "accepted" || acceptance.accepted !== true) {
    add("cell-not-accepted");
    for (const reason of acceptance.reasons ?? []) add(`acceptance-${reason}`);
  }

  validateCheckEligibility(result, reasons);

  if (result?.exitCode !== 0) add("exit-not-zero");
  if (result?.timedOut === true) add("runner-timeout");
  if (result?.signal !== null && result?.signal !== undefined && result?.signal !== "") add("runner-signal");
  if (
    result?.spawnError !== null &&
    result?.spawnError !== undefined &&
    result?.spawnError !== false &&
    result?.spawnError !== ""
  ) {
    add("runner-spawn-error");
  }
  if (result?.parseError) add("runner-parse-error");
  if (result?.parseTruncated === true) add("runner-parse-truncated");
  if (result?.runnerStatus !== undefined && result?.runnerStatus !== null) {
    const runnerStatus = typeof result.runnerStatus === "string" ? result.runnerStatus.trim().toLowerCase() : null;
    if (runnerStatus !== "completed") add("runner-not-completed");
  }

  const usage = totalUsageSignal(result);
  if (!usage.known) {
    add("usage-unknown");
    for (const reason of usage.unknownReasons ?? []) add(`usage-${reason}`);
  }
  validateAccountingEligibility(result, reasons);
  return sanitizeReasons(reasons);
}

function safeIdentifier(value) {
  return isTaskId(value) ? value : null;
}

function safeArm(value) {
  return typeof value === "string" && Object.hasOwn(ARM_GUIDANCE, value) ? value : null;
}

function safeRevisionView(value) {
  if (!isRecord(value) || !isGitHash(value.commit) || !isGitHash(value.treeHash) || typeof value.dirty !== "boolean") {
    return null;
  }
  return { commit: value.commit, treeHash: value.treeHash, dirty: value.dirty };
}

function makeVerdict({
  verified,
  authentic = false,
  status,
  reasons = [],
  role = null,
  decision = null,
  resultSha256 = null,
  workspaceDigest = null,
  bindings = null,
}) {
  const safeReasons = sanitizeReasons(reasons);
  return {
    schemaVersion: 1,
    kind: VERDICT_KIND,
    offlineOnly: true,
    automaticApproval: false,
    releaseApproved: false,
    promotion: false,
    verified: Boolean(verified),
    attestationAuthentic: Boolean(authentic),
    status,
    verdict: verified ? "pass" : "fail",
    role: role ?? null,
    decision: decision ?? null,
    resultSha256: isSha256(resultSha256) ? resultSha256 : null,
    workspaceDigest: isSha256(workspaceDigest) ? workspaceDigest : null,
    task: safeIdentifier(bindings?.task),
    arm: safeArm(bindings?.arm),
    revision: safeRevisionView(bindings?.revision),
    checkSha256: isSha256(bindings?.checkSha256) ? bindings.checkSha256 : null,
    candidateDigest: isSha256(bindings?.finalReview?.candidateDigest) ? bindings.finalReview.candidateDigest : null,
    postCheckDigest: isSha256(bindings?.finalReview?.postCheckDigest) ? bindings.finalReview.postCheckDigest : null,
    reasons: safeReasons,
  };
}

function rejection(reason, extra = {}) {
  return makeVerdict({
    verified: false,
    authentic: extra.authentic === true,
    status: "rejected",
    reasons: [reason, ...(extra.reasons ?? [])],
    role: extra.role ?? null,
    decision: extra.decision ?? null,
    resultSha256: extra.resultSha256 ?? null,
    workspaceDigest: extra.workspaceDigest ?? null,
    bindings: extra.bindings ?? null,
  });
}

/**
 * Verify a detached Ed25519 attestation against a separately pinned trusted
 * public-key file, the exact saved result bytes, and the exact workspace tree.
 * Returns only a sanitized verdict object; no raw result or file contents are
 * included. Never modifies inputs or automatically approves/promotes anything.
 */
export function verifyReviewAttestation({
  resultPath,
  workspace,
  publicKeyPath,
  signaturePath,
  role = null,
  decision = null,
} = {}) {
  let raw;
  let result;
  let resultSha256;
  try {
    raw = readRawFile(resultPath, "result");
    result = parseResultBytes(raw);
    resultSha256 = crypto.createHash("sha256").update(raw).digest("hex");
  } catch (err) {
    return rejection(err?.code ?? "invalid-result");
  }
  const bindings = extractBindings(result);

  let workspaceDigest;
  try {
    workspaceDigest = candidateDigest(workspace);
  } catch (err) {
    const code = typeof err?.code === "string" && /^[a-z0-9-]+$/.test(err.code) ? err.code : "unsafe-workspace";
    return rejection(`workspace-${code}`, { resultSha256, bindings });
  }

  const shapeFailures = validateResultShape(result, workspaceDigest);
  if (shapeFailures.length > 0) {
    return rejection(shapeFailures[0], {
      reasons: shapeFailures.slice(1),
      resultSha256,
      workspaceDigest,
      bindings,
    });
  }

  let publicKey;
  try {
    publicKey = loadTrustedPublicKey(publicKeyPath);
  } catch (err) {
    return rejection(err?.code ?? "invalid-public-key", { resultSha256, workspaceDigest, bindings });
  }

  let signature;
  try {
    signature = readDetachedSignature(signaturePath);
  } catch (err) {
    return rejection(err?.code ?? "invalid-signature", { resultSha256, workspaceDigest, bindings });
  }

  const requestedRole = role === null || role === undefined || role === "" ? null : normalizeRole(role);
  if (role !== null && role !== undefined && role !== "" && !requestedRole) {
    return rejection("invalid-role", { resultSha256, workspaceDigest, bindings });
  }
  const requestedDecision = decision === null || decision === undefined || decision === "" ? null : normalizeDecision(decision);
  if (decision !== null && decision !== undefined && decision !== "" && !requestedDecision) {
    return rejection("invalid-decision", { resultSha256, workspaceDigest, bindings });
  }

  const rolesToTry = requestedRole ? [requestedRole] : [...REVIEW_ROLES];
  const decisionsToTry = requestedDecision ? [requestedDecision] : [...REVIEW_DECISIONS];
  let matched = null;
  for (const candidateRole of rolesToTry) {
    for (const candidateDecision of decisionsToTry) {
      const { statement, bytes } = buildReviewStatement({
        result,
        resultSha256,
        workspaceDigest,
        role: candidateRole,
        decision: candidateDecision,
      });
      let ok = false;
      try {
        ok = crypto.verify(null, bytes, publicKey, signature);
      } catch {
        ok = false;
      }
      if (ok) {
        matched = { statement, role: candidateRole, decision: candidateDecision };
        break;
      }
    }
    if (matched) break;
  }
  if (!matched) {
    return rejection("invalid-attestation-signature", {
      resultSha256,
      workspaceDigest,
      bindings,
      role: requestedRole,
      decision: requestedDecision,
    });
  }

  const matchedRole = matched.role;
  const matchedDecision = matched.decision;
  if (taskRequiresSecurityReviewer(result) && matchedRole !== "security-reviewer") {
    return rejection("security-reviewer-required", {
      authentic: true,
      resultSha256,
      workspaceDigest,
      bindings,
      role: matchedRole,
      decision: matchedDecision,
    });
  }

  const eligibilityReasons = validateCellEligibility(result);
  if (eligibilityReasons.length > 0) {
    return rejection(eligibilityReasons[0], {
      authentic: true,
      reasons: eligibilityReasons.slice(1),
      resultSha256,
      workspaceDigest,
      bindings,
      role: matchedRole,
      decision: matchedDecision,
    });
  }

  if (matchedDecision !== "approve") {
    return makeVerdict({
      verified: false,
      authentic: true,
      status: "rejected",
      reasons: ["attestation-decision-reject"],
      role: matchedRole,
      decision: matchedDecision,
      resultSha256,
      workspaceDigest,
      bindings,
    });
  }

  return makeVerdict({
    verified: true,
    authentic: true,
    status: "passed",
    reasons: [],
    role: matchedRole,
    decision: matchedDecision,
    resultSha256,
    workspaceDigest,
    bindings,
  });
}
