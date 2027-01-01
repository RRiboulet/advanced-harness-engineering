#!/usr/bin/env node
// Offline isolated-review preparation and attestation verification.
//
// This CLI does not sign, does not read private keys, does not run graders or
// providers, and does not modify the saved result or reviewer workspace.
// A trusted external reviewer signs the exact bytes printed by `prepare` with
// an Ed25519 private key kept outside the runner. For example, with OpenSSL:
//
//   openssl pkeyutl -sign -inkey review.key.pem -rawin -in statement.bin -out review.sig
//   openssl pkeyutl -verify -pubin -inkey review.pub.pem -rawin -in statement.bin -sigfile review.sig
//
// Verification uses only a separately supplied, pinned trusted public-key
// file. Cryptographic checking binds the signed bytes to that key; it does not
// alone prove human identity, independence, or review quality, and it never
// automatically approves, promotes, or regrades a result.
//
// Usage:
//   node tools/bench/review.mjs prepare --result <result.json> --workspace <dir>
//       [--role reviewer|security-reviewer] [--decision approve|reject] [--out <statement-file>]
//   node tools/bench/review.mjs verify --result <result.json> --workspace <dir>
//       --public-key <trusted-ed25519-public-key> --signature <detached-signature>
//       [--role reviewer|security-reviewer] [--decision approve|reject]
//
// `prepare` prints deterministic canonical statement bytes to stdout (or
// `--out`, written exclusively without following symlinks). `verify` prints a
// sanitized JSON verdict and exits 0 only when the exact statement signature,
// exact workspace/result binding, eligibility checks, usage completeness, and
// role requirements all pass.

import fs from "node:fs";
import path from "node:path";
import {
  REVIEW_DECISIONS,
  REVIEW_ROLES,
  VERDICT_KIND,
  prepareReviewStatement,
  verifyReviewAttestation,
} from "./lib/final-review.mjs";

const USAGE = `usage:
  node tools/bench/review.mjs prepare --result <result.json> --workspace <dir> [--role <${REVIEW_ROLES.join("|")}>] [--decision <${REVIEW_DECISIONS.join("|")}>] [--out <file>]
  node tools/bench/review.mjs verify --result <result.json> --workspace <dir> --public-key <file> --signature <file> [--role <${REVIEW_ROLES.join("|")}>] [--decision <${REVIEW_DECISIONS.join("|")}>]
`;

const VALUE_FLAGS = new Map([
  ["--result", "result"],
  ["--workspace", "workspace"],
  ["--role", "role"],
  ["--decision", "decision"],
  ["--out", "out"],
  ["--public-key", "publicKey"],
  ["--signature", "signature"],
]);

function safeError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function usageError(message) {
  const err = new Error(message);
  err.code = "invalid-arguments";
  err.usage = true;
  return err;
}

function parseArguments(argv) {
  const command = argv[0];
  if (command === "--help" || command === "-h") return { command: "help", options: {} };
  if (command !== "prepare" && command !== "verify") {
    throw usageError("expected command `prepare` or `verify`");
  }
  const options = {};
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") return { command: "help", options: {} };
    let flag = arg;
    let inlineValue = null;
    if (arg.startsWith("--") && arg.includes("=")) {
      const eq = arg.indexOf("=");
      flag = arg.slice(0, eq);
      inlineValue = arg.slice(eq + 1);
    }
    if (!flag.startsWith("--")) throw usageError("unexpected positional argument");
    const key = VALUE_FLAGS.get(flag);
    if (!key) throw usageError("unknown option");
    if (command === "prepare" && (key === "publicKey" || key === "signature")) {
      throw usageError(`${flag} is only valid for verify`);
    }
    if (command === "verify" && key === "out") {
      throw usageError(`${flag} is only valid for prepare`);
    }
    let value = inlineValue;
    if (value === null) {
      i += 1;
      if (i >= argv.length) throw usageError(`${flag} requires a value`);
      value = argv[i];
    }
    if (!value) throw usageError(`${flag} requires a non-empty value`);
    options[key] = value;
  }
  return { command, options };
}

function requireOption(options, key, message) {
  const value = options[key];
  if (typeof value !== "string" || !value) throw usageError(message);
  return value;
}

function canonicalPathForNonexistent(target) {
  const absolute = path.resolve(target);
  const tail = [path.basename(absolute)];
  let parent = path.dirname(absolute);
  for (;;) {
    try {
      return path.join(fs.realpathSync(parent), ...tail);
    } catch {
      const next = path.dirname(parent);
      if (next === parent) return absolute;
      tail.unshift(path.basename(parent));
      parent = next;
    }
  }
}

function isInside(parent, child) {
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function assertSafeOutputPath(outPath, { resultPath, workspace }) {
  if (typeof outPath !== "string" || !outPath) {
    throw safeError("invalid-output", "--out requires a non-empty path");
  }
  const outAbs = path.resolve(outPath);
  const resultAbs = path.resolve(resultPath);
  const workspaceAbs = path.resolve(workspace);
  const outCanonical = canonicalPathForNonexistent(outAbs);
  const resultCanonical = (() => {
    try {
      return fs.realpathSync(resultAbs);
    } catch {
      return resultAbs;
    }
  })();
  const workspaceCanonical = (() => {
    try {
      return fs.realpathSync(workspaceAbs);
    } catch {
      return workspaceAbs;
    }
  })();
  if (outAbs === resultAbs || outCanonical === resultCanonical) {
    throw safeError("output-clobbers-input", "output path must not overwrite the result input");
  }
  if (isInside(workspaceAbs, outAbs) || isInside(workspaceCanonical, outCanonical)) {
    throw safeError("output-in-workspace", "output path must not be inside the candidate workspace");
  }
  try {
    fs.lstatSync(outAbs);
    throw safeError("output-exists", "output path already exists");
  } catch (err) {
    if (err?.code !== "ENOENT") {
      if (err?.code === "output-exists") throw err;
      throw safeError("unsafe-output", "output path cannot be safely inspected");
    }
  }
}

function writeExclusive(outPath, bytes) {
  const outAbs = path.resolve(outPath);
  const flags =
    fs.constants.O_WRONLY |
    fs.constants.O_CREAT |
    fs.constants.O_EXCL |
    (fs.constants.O_NOFOLLOW ?? 0);
  let fd = null;
  let created = false;
  try {
    fd = fs.openSync(outAbs, flags, 0o600);
    created = true;
    let offset = 0;
    while (offset < bytes.length) {
      const written = fs.writeSync(fd, bytes, offset, bytes.length - offset);
      if (!(written > 0)) throw new Error("short write");
      offset += written;
    }
    fs.closeSync(fd);
    fd = null;
  } catch (err) {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Best-effort close.
      }
    }
    if (created) {
      try {
        fs.unlinkSync(outAbs);
      } catch {
        // Best-effort cleanup of a partially written output.
      }
    }
    if (err?.code === "EEXIST" || err?.code === "ELOOP") {
      throw safeError("output-exists", "output path already exists");
    }
    throw safeError("output-write-failed", "output file cannot be created safely");
  }
}

function runPrepare(parsed) {
  const resultPath = requireOption(parsed.options, "result", "--result <result.json> is required");
  const workspace = requireOption(parsed.options, "workspace", "--workspace <dir> is required");
  if (parsed.options.out) {
    assertSafeOutputPath(parsed.options.out, { resultPath, workspace });
  }
  const { bytes } = prepareReviewStatement({
    resultPath,
    workspace,
    role: parsed.options.role ?? "reviewer",
    decision: parsed.options.decision ?? "approve",
  });
  if (parsed.options.out) {
    writeExclusive(parsed.options.out, bytes);
  } else {
    process.stdout.write(bytes);
  }
}

function runVerify(parsed) {
  const resultPath = requireOption(parsed.options, "result", "--result <result.json> is required");
  const workspace = requireOption(parsed.options, "workspace", "--workspace <dir> is required");
  const publicKeyPath = requireOption(parsed.options, "publicKey", "--public-key <file> is required");
  const signaturePath = requireOption(parsed.options, "signature", "--signature <file> is required");
  const verdict = verifyReviewAttestation({
    resultPath,
    workspace,
    publicKeyPath,
    signaturePath,
    role: parsed.options.role ?? null,
    decision: parsed.options.decision ?? null,
  });
  process.stdout.write(`${JSON.stringify(verdict, null, 2)}\n`);
  process.exitCode = verdict.verified ? 0 : 1;
}

function failureVerdict(reasons) {
  return {
    schemaVersion: 1,
    kind: VERDICT_KIND,
    offlineOnly: true,
    automaticApproval: false,
    releaseApproved: false,
    promotion: false,
    verified: false,
    attestationAuthentic: false,
    status: "rejected",
    verdict: "fail",
    role: null,
    decision: null,
    resultSha256: null,
    workspaceDigest: null,
    task: null,
    arm: null,
    revision: null,
    checkSha256: null,
    candidateDigest: null,
    postCheckDigest: null,
    reasons: [...new Set(reasons)],
  };
}

function sanitizedFailure(err) {
  if (err?.usage) return { reasons: ["invalid-arguments"], message: err.message };
  const code = typeof err?.code === "string" && /^[a-z0-9-]+$/.test(err.code) ? err.code : "failed";
  const reasons = [code];
  if (Array.isArray(err?.reasons)) {
    for (const reason of err.reasons) {
      if (typeof reason === "string" && /^[a-z0-9-]+$/.test(reason) && !reasons.includes(reason)) {
        reasons.push(reason);
      }
    }
  }
  return { reasons, message: code };
}

function main() {
  let parsed;
  try {
    parsed = parseArguments(process.argv.slice(2));
  } catch (err) {
    const failure = sanitizedFailure(err);
    if (process.argv[2] === "verify") {
      process.stdout.write(`${JSON.stringify(failureVerdict(failure.reasons), null, 2)}\n`);
    } else {
      process.stderr.write(`review: ${failure.message}\n${USAGE}`);
    }
    process.exitCode = 2;
    return;
  }
  if (parsed.command === "help") {
    process.stdout.write(USAGE);
    return;
  }
  try {
    if (parsed.command === "prepare") runPrepare(parsed);
    else runVerify(parsed);
  } catch (err) {
    const failure = sanitizedFailure(err);
    if (parsed.command === "verify") {
      process.stdout.write(`${JSON.stringify(failureVerdict(failure.reasons), null, 2)}\n`);
    } else {
      process.stderr.write(`review prepare failed: ${failure.reasons.join(", ")}\n`);
    }
    process.exitCode = 1;
  }
}

main();
