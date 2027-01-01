// Focused offline tests for benchctl-02 protected storage, expiry and purge.
//
// All fixtures are disposable synthetic temp directories. No provider/network
// calls, credentials, real artifacts, real results or real ledgers are used.
// Keys are generated in memory per test and never written to disk or child env.

import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { after, test } from "node:test";
import {
  candidateBindingsDigest,
  captureCandidateArtifact,
  finalizeCandidateArtifact,
  replayCandidateArtifact,
} from "./lib/candidate-replay.mjs";
import { inspectIsolationAvailability } from "./lib/isolation.mjs";
import {
  PROTECTED_STORAGE_BACKEND,
  PROTECTED_STORAGE_ISOLATION_PROTOCOL,
  PROTECTED_STORAGE_MAX_RETENTION_MS,
  ProtectedStorageError,
  createProtectedStore,
  isProtectedStore,
} from "./lib/protected-storage.mjs";

const SCRATCH = [];
const CLEANUPS = [];
const SENTINEL_TRIGGER = "api_key=SYNTHETIC_PROTECTED_TRIGGER_21b7";
const SENTINEL_SOURCE = "SYNTHETIC_PROTECTED_SOURCE_32c8";
const SENTINEL_SCRIPT = "SYNTHETIC_PROTECTED_SCRIPT_43d9";
const SENTINEL_RESULT = "SYNTHETIC_PROTECTED_RESULT_LEDGER_54ea";
const SENTINEL_CREDENTIAL = "AKIAIOSFODNN7EXAMPLE";
const SENTINEL_FILE = "credential-sentinel-65fb";

after(() => {
  for (const cleanup of CLEANUPS) {
    try {
      cleanup();
    } catch {
      // Best-effort cleanup.
    }
  }
  for (const dir of SCRATCH) {
    try {
      cleanupDir(dir);
    } catch {
      // Best-effort cleanup.
    }
  }
});

function cleanupDir(dir) {
  if (!fs.existsSync(dir)) return;
  try {
    fs.chmodSync(dir, 0o700);
  } catch {
    // Best effort.
  }
  const walk = (current) => {
    let stat;
    try {
      stat = fs.lstatSync(current);
    } catch {
      return;
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) return;
    let names = [];
    try {
      names = fs.readdirSync(current);
    } catch {
      return;
    }
    for (const name of names) {
      const full = path.join(current, name);
      let child;
      try {
        child = fs.lstatSync(full);
      } catch {
        continue;
      }
      if (child.isDirectory() && !child.isSymbolicLink()) walk(full);
    }
  };
  walk(dir);
  fs.rmSync(dir, { recursive: true, force: true });
}

function scratch(label, base = os.tmpdir()) {
  const dir = fs.mkdtempSync(path.join(base, `bench-protected-${label}-`));
  SCRATCH.push(dir);
  return dir;
}

function sha256(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function gitEnv() {
  return {
    PATH: process.env.PATH || "/usr/local/bin:/usr/bin:/bin",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
    LC_ALL: "C",
    LANG: "C",
  };
}

function git(cwd, args) {
  const res = spawnSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    env: gitEnv(),
  });
  assert.equal(res.status, 0, `git ${args.join(" ")} failed: ${res.stderr}`);
  return (res.stdout || "").trim();
}

function writeFile(root, rel, content, mode = 0o644) {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
  fs.chmodSync(full, mode);
}

function makeFixture(label, extraFiles = {}) {
  const root = scratch(label);
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  git(repo, ["init", "-q"]);
  git(repo, ["config", "user.email", "synthetic@example.invalid"]);
  git(repo, ["config", "user.name", "Synthetic Fixture"]);
  git(repo, ["config", "commit.gpgsign", "false"]);

  writeFile(repo, "README.md", "# Synthetic fixture\n");
  writeFile(repo, "src/app.mjs", "export const value = 1;\n");
  writeFile(repo, "src/old.txt", "delete this tracked file\n");
  writeFile(repo, "bin/keep.sh", "#!/bin/sh\necho keep\n", 0o755);
  for (const [rel, content] of Object.entries(extraFiles)) {
    writeFile(repo, rel, content);
  }
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-q", "-m", "base"]);
  const baseHead = git(repo, ["rev-parse", "HEAD"]);

  const candidate = path.join(root, "candidate");
  git(repo, ["worktree", "add", "--detach", candidate, baseHead]);
  writeFile(
    candidate,
    "src/app.mjs",
    `export const API_KEY = "${SENTINEL_TRIGGER}";\nexport const value = 2;\n`,
    0o755,
  );
  fs.rmSync(path.join(candidate, "src/old.txt"));
  writeFile(candidate, "src/new-file.mjs", `export const added = "${SENTINEL_SOURCE}";\n`);
  writeFile(candidate, "bin/run.sh", `#!/bin/sh\necho "${SENTINEL_SCRIPT}"\n`, 0o755);
  return { root, repo, candidate, baseHead };
}

function defaultBindings(label = "bindings-1") {
  return {
    authorizationId: `synth-auth-${label}`,
    cellKey: `synth-cell-${label}`,
    planFingerprint: `synth-plan-${label}`,
    fixtureTree: "synth-tree",
    harnessRevision: "0".repeat(40),
    promptDigest: sha256(`prompt-${label}`),
    instructionDigest: sha256(`instruction-${label}`),
    graderDigest: sha256(`grader-${label}`),
    testManifestDigest: null,
    modelRoute: { model: "fixture/model", arm: "vanilla", runner: "pi" },
    toolPermissionsDigest: sha256("permissions"),
    timeoutPolicy: { timeoutMs: 30000, disabled: false },
  };
}

function sealedAndVerified(fixture, bindings = defaultBindings()) {
  const captured = captureCandidateArtifact({
    workspace: fixture.candidate,
    baseRepo: fixture.repo,
    baseHead: fixture.baseHead,
    allowRawCapture: true,
    bindings,
  });
  assert.equal(captured.ok, true, JSON.stringify(captured.evidence));
  const sealed = finalizeCandidateArtifact({
    artifact: captured.artifact,
    postCheckDigest: captured.artifact.preCheckDigest,
  });
  assert.equal(sealed.ok, true, JSON.stringify(sealed.evidence));
  const replay = replayCandidateArtifact({
    artifact: sealed.artifact,
    baseRepo: fixture.repo,
    expectedBindings: bindings,
  });
  assert.equal(replay.ok, true, JSON.stringify(replay.evidence));
  const opaqueRef = `candidate-capture:${sealed.artifact.integrityDigest}`;
  return { artifact: sealed.artifact, replay, bindings, opaqueRef };
}

function policy(overrides = {}) {
  return {
    approved: true,
    backend: PROTECTED_STORAGE_BACKEND,
    accessOwner: process.getuid(),
    retentionMs: PROTECTED_STORAGE_MAX_RETENTION_MS,
    approvalReference: "benchctl-02 owner approval 2027-01-01",
    ...overrides,
  };
}

function makeScheduler(label = "scheduler") {
  const dir = scratch(label);
  const file = path.join(dir, "schedules.json");
  fs.writeFileSync(file, "[]\n", { mode: 0o600 });
  let mode = "ok";
  const entries = () => JSON.parse(fs.readFileSync(file, "utf8"));
  const scheduler = {
    durable: true,
    file,
    entries,
    setMode(next) {
      mode = next;
    },
    schedule(entry) {
      if (mode === "throw") throw new Error("scheduler unavailable");
      if (mode === "false") return { ok: false };
      if (mode === "promise") return Promise.resolve({ ok: true, scheduleId: "async" });
      const list = entries();
      list.push({
        opaqueRef: entry.opaqueRef,
        createdAt: entry.createdAt,
        expiresAt: entry.expiresAt,
      });
      const fd = fs.openSync(file, "w", 0o600);
      try {
        fs.writeFileSync(fd, `${JSON.stringify(list)}\n`);
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      return { ok: true, scheduleId: `schedule-${list.length}` };
    },
    runDue(purge, nowMs) {
      const due = entries().filter((entry) => entry.expiresAt <= nowMs);
      return due.map((entry) => purge(entry.opaqueRef));
    },
  };
  return scheduler;
}

function createStore({
  root,
  key = crypto.randomBytes(32),
  policyOverrides = {},
  scheduler = makeScheduler("store-scheduler"),
  visibleRoots = [scratch("visible-mount")],
  now = () => Date.now(),
} = {}) {
  const storeRoot =
    root ?? path.join(scratch("store-parent"), "protected-store");
  const store = createProtectedStore({
    root: storeRoot,
    key,
    policy: policy(policyOverrides),
    deletionScheduler: scheduler,
    visibleRoots,
    now,
  });
  return { store, root: storeRoot, key, scheduler };
}

function walkFiles(root) {
  const out = [];
  const walk = (dir, rel) => {
    let names = [];
    try {
      names = fs.readdirSync(dir);
    } catch {
      return;
    }
    for (const name of names.sort()) {
      const full = path.join(dir, name);
      const nextRel = rel ? `${rel}/${name}` : name;
      const stat = fs.lstatSync(full);
      if (stat.isSymbolicLink()) {
        out.push({ rel: nextRel, full, stat, link: true });
      } else if (stat.isDirectory()) {
        out.push({ rel: nextRel, full, stat, dir: true });
        walk(full, nextRel);
      } else {
        out.push({ rel: nextRel, full, stat, dir: false });
      }
    }
  };
  walk(root, "");
  return out;
}

function scanTreeForTokens(root, tokens) {
  for (const entry of walkFiles(root)) {
    if (entry.dir || entry.link) continue;
    const data = fs.readFileSync(entry.full);
    for (const token of tokens) {
      const needle = Buffer.isBuffer(token) ? token : Buffer.from(token);
      assert.equal(
        data.includes(needle),
        false,
        `protected store leaked ${entry.rel} token`,
      );
    }
  }
}

function context(extra = {}) {
  return {
    isolated: true,
    protocol: PROTECTED_STORAGE_ISOLATION_PROTOCOL,
    visibleRoots: [],
    ...extra,
  };
}

function assertSanitized(value, forbidden = []) {
  const text = JSON.stringify(value);
  for (const token of [
    SENTINEL_TRIGGER,
    SENTINEL_SOURCE,
    SENTINEL_SCRIPT,
    SENTINEL_RESULT,
    SENTINEL_CREDENTIAL,
    SENTINEL_FILE,
    "src/app.mjs",
    "src/new-file.mjs",
    "bin/run.sh",
    "protected-store",
    ...forbidden,
  ]) {
    assert.equal(text.includes(token), false, `sanitized output leaked ${token}`);
  }
}

function expectCode(fn, code) {
  let caught = null;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  assert.ok(caught, `expected error ${code}`);
  assert.ok(caught instanceof ProtectedStorageError, `expected ProtectedStorageError, got ${caught?.name}`);
  assert.equal(caught.code, code);
  assert.equal(caught.message, code);
}

test("publishes an encrypted owner-only verified artifact with a sanitized receipt and replays without touching results or ledgers", () => {
  const fixture = makeFixture("publish");
  const verified = sealedAndVerified(fixture);
  const resultPath = path.join(fixture.root, "result.json");
  const ledgerPath = path.join(fixture.root, "ledger.json");
  fs.writeFileSync(resultPath, `{"sentinel":"${SENTINEL_RESULT}","status":"original"}\n`);
  fs.writeFileSync(ledgerPath, `{"sentinel":"${SENTINEL_RESULT}","spent":7}\n`);
  const resultBefore = sha256(fs.readFileSync(resultPath));
  const ledgerBefore = sha256(fs.readFileSync(ledgerPath));

  const { store, root, key, scheduler } = createStore({
    visibleRoots: [fixture.root, fixture.repo, fixture.candidate, path.join(fixture.root, "results")],
  });
  assert.equal(isProtectedStore(store), true);
  assert.equal(isProtectedStore({}), false);

  const published = store.publishSealedArtifact({
    artifact: verified.artifact,
    baseRepo: fixture.repo,
    context: context({ visibleRoots: [fixture.repo, fixture.candidate] }),
    ttlMs: 60_000,
  });
  assert.equal(published.ok, true, JSON.stringify(published));
  assert.equal(published.state, "stored");
  assert.equal(published.opaqueRef, verified.opaqueRef);
  assert.equal(published.receipt.opaqueRef, verified.opaqueRef);
  assert.equal(published.receipt.state, "active");
  assert.equal(published.receipt.deletionScheduled, true);
  assert.deepEqual(Object.keys(published.receipt).sort(), [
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
  assert.equal(published.receipt.bindingsDigest, candidateBindingsDigest(verified.bindings));
  assert.deepEqual(published.receipt.counts, verified.artifact.counts);
  assertSanitized(published, [fixture.root, fixture.repo, fixture.candidate, resultPath, ledgerPath]);

  // Owner-only permissions and layout.
  const rootStat = fs.lstatSync(root);
  assert.equal(rootStat.isDirectory(), true);
  assert.equal(rootStat.isSymbolicLink(), false);
  assert.equal(rootStat.uid, process.getuid());
  assert.equal(rootStat.mode & 0o7777, 0o700);
  const files = walkFiles(root).filter((entry) => !entry.dir);
  assert.equal(files.length, 2, "expected exactly one encrypted object and one receipt");
  for (const entry of files) {
    assert.equal(entry.stat.isFile(), true);
    assert.equal(entry.stat.isSymbolicLink(), false);
    assert.equal(entry.stat.uid, process.getuid());
    assert.equal(entry.stat.nlink, 1);
    assert.equal(entry.stat.mode & 0o7777, 0o600);
  }
  for (const entry of walkFiles(root).filter((item) => item.dir)) {
    assert.equal(entry.stat.uid, process.getuid());
    assert.equal(entry.stat.mode & 0o7777, 0o700);
  }

  // No raw source/credential bytes and no key bytes on disk.
  scanTreeForTokens(root, [
    SENTINEL_TRIGGER,
    SENTINEL_SOURCE,
    SENTINEL_SCRIPT,
    SENTINEL_CREDENTIAL,
    SENTINEL_RESULT,
    key,
    key.toString("hex"),
  ]);
  const objectFiles = walkFiles(path.join(root, "objects")).filter((entry) => !entry.dir);
  const sealedEnvelope = JSON.parse(fs.readFileSync(objectFiles[0].full, "utf8"));
  assert.equal(sealedEnvelope.algorithm, "aes-256-gcm");
  assert.equal(Buffer.from(sealedEnvelope.nonce, "base64").length, 12);
  assert.equal(Buffer.from(sealedEnvelope.tag, "base64").length, 16);
  assert.equal(JSON.stringify(sealedEnvelope).includes("\"content\""), false);

  // Durable deletion scheduling happened before any raw bytes were retained.
  assert.equal(scheduler.entries().length, 1);
  assert.equal(scheduler.entries()[0].opaqueRef, verified.opaqueRef);
  assert.equal(scheduler.entries()[0].expiresAt, published.receipt.expiresAt);
  assertSanitized(scheduler.entries()[0], [fixture.root, fixture.repo, key.toString("hex")]);

  // Read status and decrypt/replay from storage without touching results/ledger.
  const status = store.getStatus(verified.opaqueRef);
  assert.equal(status.ok, true);
  assert.equal(status.state, "stored");
  assert.deepEqual(status.reasonCodes, []);
  assertSanitized(status, [fixture.root, fixture.repo, fixture.candidate]);

  const read = store.readArtifact(verified.opaqueRef);
  assert.equal(read.ok, true, JSON.stringify(read));
  assert.equal(read.state, "stored");
  assert.equal(read.artifact.integrityDigest, verified.artifact.integrityDigest);
  assert.equal(read.artifact.preCheckDigest, verified.artifact.preCheckDigest);
  assertSanitized(read.receipt, [fixture.root, fixture.repo, fixture.candidate]);
  const replayFromStore = replayCandidateArtifact({
    artifact: read.artifact,
    baseRepo: fixture.repo,
    expectedBindings: verified.bindings,
  });
  assert.equal(replayFromStore.ok, true, JSON.stringify(replayFromStore.evidence));
  assert.equal(replayFromStore.replayable, true);
  assert.equal(replayFromStore.candidateDigest, verified.artifact.preCheckDigest);
  const secondReplay = replayCandidateArtifact({
    artifact: read.artifact,
    baseRepo: fixture.repo,
    expectedBindings: verified.bindings,
  });
  assert.equal(secondReplay.ok, true);

  assert.equal(sha256(fs.readFileSync(resultPath)), resultBefore, "storage must not rewrite result");
  assert.equal(sha256(fs.readFileSync(ledgerPath)), ledgerBefore, "storage must not rewrite ledger");
});

test("uses fresh nonces per artifact and never extends an active expiry on repeated publication", () => {
  const fixture = makeFixture("nonce");
  const first = sealedAndVerified(fixture, defaultBindings("one"));
  const second = sealedAndVerified(fixture, defaultBindings("two"));
  assert.notEqual(first.opaqueRef, second.opaqueRef);
  let nowMs = 1_800_000_000_000;
  const { store, root, scheduler } = createStore({
    visibleRoots: [fixture.root],
    now: () => nowMs,
  });

  const pubFirst = store.publishSealedArtifact({
    artifact: first.artifact,
    baseRepo: fixture.repo,
    context: context(),
    ttlMs: 5_000,
  });
  assert.equal(pubFirst.ok, true, JSON.stringify(pubFirst));
  const firstExpiresAt = pubFirst.receipt.expiresAt;
  assert.equal(firstExpiresAt, nowMs + 5_000);
  const firstObjects = walkFiles(path.join(root, "objects"))
    .filter((entry) => !entry.dir)
    .sort((a, b) => a.rel.localeCompare(b.rel));
  const firstBytes = fs.readFileSync(firstObjects[0].full);

  nowMs += 1_000;
  const pubSecond = store.publishSealedArtifact({
    artifact: second.artifact,
    baseRepo: fixture.repo,
    context: context(),
    ttlMs: 5_000,
  });
  assert.equal(pubSecond.ok, true, JSON.stringify(pubSecond));
  assert.equal(pubSecond.receipt.expiresAt, nowMs + 5_000);
  const objects = walkFiles(path.join(root, "objects")).filter((entry) => !entry.dir);
  assert.equal(objects.length, 2);
  const envelopes = objects
    .slice()
    .sort((a, b) => a.rel.localeCompare(b.rel))
    .map((entry) => JSON.parse(fs.readFileSync(entry.full, "utf8")));
  assert.notEqual(envelopes[0].nonce, envelopes[1].nonce, "each artifact must use a fresh nonce");
  assert.notEqual(envelopes[0].ciphertext, envelopes[1].ciphertext);

  nowMs += 1_000;
  const repeated = store.publishSealedArtifact({
    artifact: first.artifact,
    baseRepo: fixture.repo,
    context: context(),
    ttlMs: 7_000,
  });
  assert.equal(repeated.ok, true, JSON.stringify(repeated));
  assert.equal(repeated.existing, true);
  assert.equal(repeated.receipt.expiresAt, firstExpiresAt, "re-publication must not extend expiry");
  assert.equal(
    sha256(fs.readFileSync(firstObjects[0].full)),
    sha256(firstBytes),
    "idempotent publication must not rewrite the object",
  );
  assert.equal(scheduler.entries().length, 2, "idempotent publication must not schedule twice");
});

test("fails closed on missing/unsafe policy, key, scheduler, visible roots and unsafe root paths", () => {
  const fixture = makeFixture("config");
  const verified = sealedAndVerified(fixture);
  const visible = scratch("visible-config");
  const key = crypto.randomBytes(32);

  const base = {
    root: path.join(scratch("config-store-parent"), "store"),
    key,
    policy: policy(),
    deletionScheduler: makeScheduler("config-scheduler"),
    visibleRoots: [visible],
  };
  expectCode(() => createProtectedStore({ ...base, policy: undefined }), "capture-prohibited");
  expectCode(() => createProtectedStore({ ...base, policy: policy({ approved: false }) }), "capture-prohibited");
  expectCode(() => createProtectedStore({ ...base, policy: policy({ backend: "other" }) }), "capture-prohibited");
  expectCode(
    () => createProtectedStore({ ...base, policy: policy({ retentionMs: PROTECTED_STORAGE_MAX_RETENTION_MS + 1 }) }),
    "capture-prohibited",
  );
  expectCode(() => createProtectedStore({ ...base, policy: policy({ approvalReference: "" }) }), "capture-prohibited");
  expectCode(
    () => createProtectedStore({ ...base, policy: policy({ accessOwner: process.getuid() + 1 }) }),
    "capture-prohibited",
  );
  expectCode(() => createProtectedStore({ ...base, key: undefined }), "capture-prohibited");
  expectCode(() => createProtectedStore({ ...base, key: Buffer.alloc(31) }), "capture-prohibited");
  expectCode(() => createProtectedStore({ ...base, key: Buffer.alloc(32) }), "capture-prohibited");
  expectCode(() => createProtectedStore({ ...base, deletionScheduler: undefined }), "capture-prohibited");
  expectCode(
    () => createProtectedStore({ ...base, deletionScheduler: { durable: false, schedule() {} } }),
    "capture-prohibited",
  );
  expectCode(
    () => createProtectedStore({ ...base, deletionScheduler: { durable: true } }),
    "capture-prohibited",
  );
  expectCode(() => createProtectedStore({ ...base, visibleRoots: undefined }), "unsafe-path");

  // No env-based key opt-in: env is ignored and a still-missing key fails closed.
  const envName = "BENCH_PROTECTED_STORAGE_KEY";
  const previous = process.env[envName];
  process.env[envName] = key.toString("hex");
  try {
    expectCode(() => createProtectedStore({ ...base, key: undefined }), "capture-prohibited");
  } finally {
    if (previous === undefined) delete process.env[envName];
    else process.env[envName] = previous;
  }

  // Root inside a visible root is refused.
  expectCode(
    () =>
      createProtectedStore({
        ...base,
        root: path.join(visible, "store"),
        visibleRoots: [visible],
      }),
    "unsafe-path",
  );
});

test("refuses nonisolated publication, visible-root overlap, Git/result roots and symlink/mode escapes", () => {
  const fixture = makeFixture("reject");
  const verified = sealedAndVerified(fixture);
  const visible = scratch("visible-reject");
  const { store, root } = createStore({ visibleRoots: [visible, fixture.root] });

  const nonIsolated = store.publishSealedArtifact({
    artifact: verified.artifact,
    baseRepo: fixture.repo,
    context: context({ isolated: false, protocol: null }),
  });
  assert.equal(nonIsolated.ok, false);
  assert.ok(nonIsolated.reasonCodes.includes("capture-prohibited"));
  assertSanitized(nonIsolated, [root, visible, fixture.root, fixture.repo]);

  const wrongProtocol = store.publishSealedArtifact({
    artifact: verified.artifact,
    baseRepo: fixture.repo,
    context: context({ protocol: "host-fallback" }),
  });
  assert.equal(wrongProtocol.ok, false);
  assert.ok(wrongProtocol.reasonCodes.includes("capture-prohibited"));

  const visibleOverlap = store.publishSealedArtifact({
    artifact: verified.artifact,
    baseRepo: fixture.repo,
    context: context({ visibleRoots: [path.dirname(root)] }),
  });
  assert.equal(visibleOverlap.ok, false);
  assert.ok(visibleOverlap.reasonCodes.includes("unsafe-path"));
  assert.equal(walkFiles(path.join(root, "objects")).filter((entry) => !entry.dir).length, 0);
  assert.equal(walkFiles(path.join(root, "receipts")).filter((entry) => !entry.dir).length, 0);

  // Factory rejects root inside configured visible root, inside a Git worktree, and a symlink root.
  expectCode(
    () =>
      createProtectedStore({
        root: path.join(visible, "store"),
        key: crypto.randomBytes(32),
        policy: policy(),
        deletionScheduler: makeScheduler("reject-scheduler"),
        visibleRoots: [visible],
      }),
    "unsafe-path",
  );
  expectCode(
    () =>
      createProtectedStore({
        root: path.join(fixture.repo, "store"),
        key: crypto.randomBytes(32),
        policy: policy(),
        deletionScheduler: makeScheduler("reject-scheduler2"),
        visibleRoots: [scratch("visible-reject2")],
      }),
    "unsafe-path",
  );
  const symlinkParent = scratch("reject-symlink");
  const realTarget = path.join(symlinkParent, "real");
  fs.mkdirSync(realTarget, { mode: 0o700 });
  const linkRoot = path.join(symlinkParent, "link");
  fs.symlinkSync(realTarget, linkRoot);
  expectCode(
    () =>
      createProtectedStore({
        root: linkRoot,
        key: crypto.randomBytes(32),
        policy: policy(),
        deletionScheduler: makeScheduler("reject-scheduler3"),
        visibleRoots: [scratch("visible-reject3")],
      }),
    "unsafe-symlink",
  );
  const looseRoot = path.join(scratch("reject-mode"), "loose");
  fs.mkdirSync(looseRoot, { mode: 0o755 });
  fs.chmodSync(looseRoot, 0o755);
  expectCode(
    () =>
      createProtectedStore({
        root: looseRoot,
        key: crypto.randomBytes(32),
        policy: policy(),
        deletionScheduler: makeScheduler("reject-scheduler4"),
        visibleRoots: [scratch("visible-reject4")],
      }),
    "unsafe-path",
  );

  // Reject a real result root too.
  const resultsRoot = scratch("results-root");
  expectCode(
    () =>
      createProtectedStore({
        root: path.join(resultsRoot, ".protected"),
        key: crypto.randomBytes(32),
        policy: policy(),
        deletionScheduler: makeScheduler("reject-scheduler5"),
        visibleRoots: [resultsRoot],
      }),
    "unsafe-path",
  );
});

test("screens sensitive files and credential-like content before scheduling or writing", () => {
  const pathFixture = makeFixture("screen-path");
  const pathVerified = sealedAndVerified(pathFixture);
  const visible = scratch("visible-screen");
  const scheduler = makeScheduler("screen-scheduler");
  const { store, root } = createStore({ scheduler, visibleRoots: [visible] });
  // Create a valid artifact containing a sensitive credential filename.
  const credCandidate = pathFixture.root + "/credential-candidate";
  const credRepo = path.join(pathFixture.root, "credential-repo");
  createSensitiveFixture(credRepo, credCandidate, "credentials.json", `{"token":"${SENTINEL_FILE}"}\n`);
  const credBindings = defaultBindings("cred");
  const capturedCred = captureCandidateArtifact({
    workspace: credCandidate,
    baseRepo: credRepo,
    baseHead: git(credRepo, ["rev-parse", "HEAD"]),
    allowRawCapture: true,
    bindings: credBindings,
  });
  assert.equal(capturedCred.ok, true, JSON.stringify(capturedCred.evidence));
  const sealedCred = finalizeCandidateArtifact({
    artifact: capturedCred.artifact,
    postCheckDigest: capturedCred.artifact.preCheckDigest,
  });
  assert.equal(sealedCred.ok, true);

  const credRejected = store.publishSealedArtifact({
    artifact: sealedCred.artifact,
    baseRepo: credRepo,
    context: context(),
  });
  assert.equal(credRejected.ok, false);
  assert.ok(credRejected.reasonCodes.includes("capture-suspected-secret"));
  assert.equal(scheduler.entries().length, 0);
  assert.equal(walkFiles(root).filter((entry) => !entry.dir).length, 0);
  assertSanitized(credRejected, [pathFixture.root, root, credRepo, credCandidate]);

  // Credential-like content in a normal source filename is also refused.
  const contentFixture = makeFixture("screen-content");
  writeFile(contentFixture.candidate, "src/config.mjs", `export const aws = "${SENTINEL_CREDENTIAL}";\n`);
  const contentBindings = defaultBindings("content");
  const captured = captureCandidateArtifact({
    workspace: contentFixture.candidate,
    baseRepo: contentFixture.repo,
    baseHead: contentFixture.baseHead,
    allowRawCapture: true,
    bindings: contentBindings,
  });
  assert.equal(captured.ok, true, JSON.stringify(captured.evidence));
  const sealed = finalizeCandidateArtifact({
    artifact: captured.artifact,
    postCheckDigest: captured.artifact.preCheckDigest,
  });
  assert.equal(sealed.ok, true);
  const contentRejected = store.publishSealedArtifact({
    artifact: sealed.artifact,
    baseRepo: contentFixture.repo,
    context: context(),
  });
  assert.equal(contentRejected.ok, false);
  assert.ok(contentRejected.reasonCodes.includes("capture-suspected-secret"));
  assert.equal(scheduler.entries().length, 0);
  assert.equal(walkFiles(root).filter((entry) => !entry.dir).length, 0);
  assertSanitized(contentRejected, [
    contentFixture.root,
    contentFixture.repo,
    contentFixture.candidate,
    SENTINEL_CREDENTIAL,
    "src/config.mjs",
  ]);

  // Sanity: a normal artifact was not rejected by this test's extra fixtures.
  assert.equal(pathVerified.artifact.kind, "candidate-replay-artifact");
});

function createSensitiveFixture(repo, candidate, rel, content) {
  fs.mkdirSync(repo, { recursive: true });
  git(repo, ["init", "-q"]);
  git(repo, ["config", "user.email", "synthetic@example.invalid"]);
  git(repo, ["config", "user.name", "Synthetic Fixture"]);
  git(repo, ["config", "commit.gpgsign", "false"]);
  writeFile(repo, "README.md", "# sensitive fixture\n");
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-q", "-m", "base"]);
  const baseHead = git(repo, ["rev-parse", "HEAD"]);
  git(repo, ["worktree", "add", "--detach", candidate, baseHead]);
  writeFile(candidate, rel, content);
}

test("fails closed when durable deletion scheduling fails and rolls back interrupted publication", () => {
  const fixture = makeFixture("interrupt");
  const verified = sealedAndVerified(fixture);
  const scheduler = makeScheduler("interrupt-scheduler");
  const { store, root } = createStore({
    scheduler,
    visibleRoots: [scratch("visible-interrupt")],
  });

  // Scheduler failure is detected before any private bytes are written.
  for (const mode of ["false", "throw", "promise"]) {
    scheduler.setMode(mode);
    const res = store.publishSealedArtifact({
      artifact: verified.artifact,
      baseRepo: fixture.repo,
      context: context(),
    });
    assert.equal(res.ok, false, `scheduler mode ${mode} must fail closed`);
    assert.ok(res.reasonCodes.includes("publication-interrupted"));
    assert.equal(walkFiles(root).filter((entry) => !entry.dir).length, 0);
    assertSanitized(res, [root, fixture.root, fixture.repo]);
  }
  scheduler.setMode("ok");

  // Inject a mid-publication failure at the receipt rename; no usable artifact remains.
  const originalRename = fs.renameSync;
  let renameCalls = 0;
  fs.renameSync = (from, to) => {
    renameCalls += 1;
    if (typeof to === "string" && to.endsWith(".json")) {
      throw new Error("injected interrupted rename");
    }
    return originalRename(from, to);
  };
  let interrupted;
  try {
    interrupted = store.publishSealedArtifact({
      artifact: verified.artifact,
      baseRepo: fixture.repo,
      context: context(),
    });
  } finally {
    fs.renameSync = originalRename;
  }
  assert.ok(renameCalls >= 2, "publication should have attempted both atomic renames");
  assert.equal(interrupted.ok, false);
  assert.ok(interrupted.reasonCodes.includes("publication-interrupted"));
  assert.equal(walkFiles(root).filter((entry) => !entry.dir).length, 0, "interrupted publication must leave no usable files");
  assert.equal(walkFiles(path.join(root, "objects")).filter((entry) => !entry.dir).length, 0);
  assert.equal(walkFiles(path.join(root, "receipts")).filter((entry) => !entry.dir).length, 0);
  const status = store.getStatus(verified.opaqueRef);
  assert.equal(status.ok, false);
  assert.equal(status.state, "unavailable");
  assert.ok(status.reasonCodes.includes("artifact-incomplete"));
  assertSanitized(interrupted, [root, fixture.root, fixture.repo]);

  // Successful publication followed by simulated crash leftovers is cleaned on startup.
  const published = store.publishSealedArtifact({
    artifact: verified.artifact,
    baseRepo: fixture.repo,
    context: context(),
  });
  assert.equal(published.ok, true, JSON.stringify(published));
  const tempObject = path.join(root, "objects", `.tmp-crash-${crypto.randomBytes(4).toString("hex")}`);
  const tempReceipt = path.join(root, "receipts", `.tmp-crash-${crypto.randomBytes(4).toString("hex")}`);
  const orphanObject = path.join(root, "objects", `${"a".repeat(64)}.bin`);
  for (const file of [tempObject, tempReceipt, orphanObject]) {
    fs.writeFileSync(file, "partial-ciphertext", { mode: 0o600 });
    fs.chmodSync(file, 0o600);
  }
  const cleaned = store.startupCleanup();
  assert.equal(cleaned.ok, true, JSON.stringify(cleaned));
  assert.equal(fs.existsSync(tempObject), false);
  assert.equal(fs.existsSync(tempReceipt), false);
  assert.equal(fs.existsSync(orphanObject), false);
  const stillStored = store.readArtifact(verified.opaqueRef);
  assert.equal(stillStored.ok, true, JSON.stringify(stillStored));
});

test("expires via scheduled purge, startup cleanup and read cleanup; explicit purge is idempotent and retains only a sanitized receipt", () => {
  const fixture = makeFixture("expiry");
  const artifacts = ["a", "b", "c", "d"].map((label) => sealedAndVerified(fixture, defaultBindings(label)));
  let nowMs = 1_800_100_000_000;
  const scheduler = makeScheduler("expiry-scheduler");
  const { store, root, key } = createStore({
    scheduler,
    visibleRoots: [fixture.root],
    now: () => nowMs,
  });
  const resultPath = path.join(fixture.root, "result.json");
  const ledgerPath = path.join(fixture.root, "ledger.json");
  fs.writeFileSync(resultPath, `{"sentinel":"${SENTINEL_RESULT}","status":"original"}\n`);
  fs.writeFileSync(ledgerPath, `{"sentinel":"${SENTINEL_RESULT}","spent":7}\n`);
  const resultBefore = sha256(fs.readFileSync(resultPath));
  const ledgerBefore = sha256(fs.readFileSync(ledgerPath));

  const published = artifacts.map((item) =>
    store.publishSealedArtifact({
      artifact: item.artifact,
      baseRepo: fixture.repo,
      context: context(),
      ttlMs: 1_000,
    }),
  );
  assert.ok(published.every((item) => item.ok === true));
  assert.equal(scheduler.entries().length, 4);

  nowMs += 1_000;
  // Scheduled purge path.
  const scheduledResults = scheduler.runDue(store.purge, nowMs);
  assert.equal(scheduledResults.length, 4);
  assert.ok(scheduledResults.every((item) => item.ok === true && item.state === "expired"));
  const firstStatus = store.getStatus(artifacts[0].opaqueRef);
  assert.equal(firstStatus.state, "expired");
  assert.equal(firstStatus.ok, true);
  assert.deepEqual(firstStatus.reasonCodes, ["capture-expired"]);
  assert.equal(firstStatus.receipt.state, "expired");
  assert.equal(walkFiles(path.join(root, "objects")).filter((entry) => !entry.dir).length, 0);
  assert.equal(walkFiles(path.join(root, "receipts")).filter((entry) => !entry.dir).length, 4);
  const beforeRead = store.readArtifact(artifacts[0].opaqueRef);
  assert.equal(beforeRead.ok, false);
  assert.equal(beforeRead.state, "expired");
  assert.ok(beforeRead.reasonCodes.includes("capture-expired"));
  assert.equal(Object.hasOwn(beforeRead, "artifact"), false);
  const repeatedPurge = store.purge(artifacts[0].opaqueRef);
  assert.equal(repeatedPurge.ok, true);
  assert.equal(repeatedPurge.changed, false);
  assert.equal(repeatedPurge.state, "expired");
  assertSanitized(firstStatus, [root, fixture.root, fixture.repo, fixture.candidate, resultPath, ledgerPath]);
  assertSanitized(beforeRead, [root, fixture.root, fixture.repo, fixture.candidate, resultPath, ledgerPath]);
  assertSanitized(repeatedPurge, [root, fixture.root, fixture.repo, fixture.candidate, resultPath, ledgerPath]);

  // Receipts remain sanitized only; all raw bytes and key bytes are absent.
  scanTreeForTokens(root, [
    SENTINEL_TRIGGER,
    SENTINEL_SOURCE,
    SENTINEL_SCRIPT,
    SENTINEL_CREDENTIAL,
    key,
  ]);

  // Every receipt is expired and no object remains after upfront purge of due entries.
  // Use explicit read/startup cleanup paths on separate fresh stores for clarity.
  const secondFixture = makeFixture("expiry-startup");
  const second = sealedAndVerified(secondFixture, defaultBindings("startup"));
  let secondNow = 1_800_200_000_000;
  const secondScheduler = makeScheduler("expiry-startup-scheduler");
  const secondStore = createStore({
    scheduler: secondScheduler,
    visibleRoots: [secondFixture.root],
    now: () => secondNow,
  });
  const pubSecond = secondStore.store.publishSealedArtifact({
    artifact: second.artifact,
    baseRepo: secondFixture.repo,
    context: context(),
    ttlMs: 1_000,
  });
  assert.equal(pubSecond.ok, true);
  secondNow += 2_000;
  const startup = secondStore.store.startupCleanup();
  assert.equal(startup.ok, true, JSON.stringify(startup));
  assert.equal(
    walkFiles(path.join(secondStore.root, "objects")).filter((entry) => !entry.dir).length,
    0,
  );
  const startedStatus = secondStore.store.getStatus(second.opaqueRef);
  assert.equal(startedStatus.state, "expired");
  assert.equal(startedStatus.receipt.state, "expired");
  assert.equal(startedStatus.receipt.expiredAt <= secondNow, true);

  // Read cleanup path and early explicit purge.
  const thirdFixture = makeFixture("expiry-read");
  const third = sealedAndVerified(thirdFixture, defaultBindings("read"));
  let thirdNow = 1_800_300_000_000;
  const thirdStore = createStore({
    visibleRoots: [thirdFixture.root],
    now: () => thirdNow,
  });
  const pubThird = thirdStore.store.publishSealedArtifact({
    artifact: third.artifact,
    baseRepo: thirdFixture.repo,
    context: context(),
    ttlMs: 1_000,
  });
  assert.equal(pubThird.ok, true);
  thirdNow += 5_000;
  const expiredRead = thirdStore.store.readArtifact(third.opaqueRef);
  assert.equal(expiredRead.ok, false);
  assert.equal(expiredRead.state, "expired");
  assert.ok(expiredRead.reasonCodes.includes("capture-expired"));
  assert.equal(
    walkFiles(path.join(thirdStore.root, "objects")).filter((entry) => !entry.dir).length,
    0,
  );
  const afterExpiry = thirdStore.store.getStatus(third.opaqueRef);
  assert.equal(afterExpiry.state, "expired");
  assert.equal(afterExpiry.receipt.state, "expired");

  const fourth = sealedAndVerified(thirdFixture, defaultBindings("early"));
  const pubFourth = thirdStore.store.publishSealedArtifact({
    artifact: fourth.artifact,
    baseRepo: thirdFixture.repo,
    context: context(),
    ttlMs: 60_000,
  });
  assert.equal(pubFourth.ok, true);
  const early = thirdStore.store.purge(fourth.opaqueRef);
  assert.equal(early.ok, true);
  assert.equal(early.changed, true);
  assert.equal(early.state, "expired");
  assert.equal(thirdStore.store.getStatus(fourth.opaqueRef).state, "expired");
  assert.equal(
    thirdStore.store.publishSealedArtifact({
      artifact: fourth.artifact,
      baseRepo: thirdFixture.repo,
      context: context(),
    }).reasonCodes.includes("capture-expired"),
    true,
    "a purged opaque reference must not be resurrected",
  );

  assert.equal(sha256(fs.readFileSync(resultPath)), resultBefore, "expiry/purge must not rewrite result");
  assert.equal(sha256(fs.readFileSync(ledgerPath)), ledgerBefore, "expiry/purge must not rewrite ledger");
});

test("detects tampered/incomplete artifacts and denies symlink, hardlink, permission and receipt tamper", () => {
  const fixture = makeFixture("tamper");
  const verified = sealedAndVerified(fixture);
  const { store, root, key } = createStore({
    visibleRoots: [fixture.root],
  });
  const published = store.publishSealedArtifact({
    artifact: verified.artifact,
    baseRepo: fixture.repo,
    context: context(),
    ttlMs: 60_000,
  });
  assert.equal(published.ok, true);
  const objectFiles = walkFiles(path.join(root, "objects")).filter((entry) => !entry.dir);
  const receiptFiles = walkFiles(path.join(root, "receipts")).filter((entry) => !entry.dir);
  assert.equal(objectFiles.length, 1);
  assert.equal(receiptFiles.length, 1);
  const objectPath = objectFiles[0].full;
  const receiptPath = receiptFiles[0].full;
  const originalObject = fs.readFileSync(objectPath);
  const originalReceipt = fs.readFileSync(receiptPath);

  // Ciphertext tamper fails authentication and never returns source.
  const envelope = JSON.parse(originalObject.toString("utf8"));
  const ciphertext = Buffer.from(envelope.ciphertext, "base64");
  ciphertext[0] ^= 0xff;
  envelope.ciphertext = ciphertext.toString("base64");
  fs.writeFileSync(objectPath, JSON.stringify(envelope));
  fs.chmodSync(objectPath, 0o600);
  const tampered = store.readArtifact(verified.opaqueRef);
  assert.equal(tampered.ok, false);
  assert.ok(tampered.reasonCodes.includes("artifact-tampered"));
  assert.equal(Object.hasOwn(tampered, "artifact"), false);
  assertSanitized(tampered, [root, fixture.root, fixture.repo, fixture.candidate]);

  // Receipt metadata tamper changes AAD and fails authentication.
  fs.writeFileSync(objectPath, originalObject);
  fs.chmodSync(objectPath, 0o600);
  const receipt = JSON.parse(originalReceipt.toString("utf8"));
  receipt.baseHead = "1".repeat(40);
  fs.writeFileSync(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`);
  fs.chmodSync(receiptPath, 0o600);
  const receiptTamper = store.readArtifact(verified.opaqueRef);
  assert.equal(receiptTamper.ok, false);
  assert.ok(receiptTamper.reasonCodes.includes("artifact-tampered"));
  fs.writeFileSync(receiptPath, originalReceipt);
  fs.chmodSync(receiptPath, 0o600);

  // Permission mismatch is rejected.
  fs.chmodSync(objectPath, 0o644);
  const loose = store.readArtifact(verified.opaqueRef);
  assert.equal(loose.ok, false);
  assert.ok(loose.reasonCodes.includes("unsafe-path"));
  fs.chmodSync(objectPath, 0o600);

  // Hardlink is rejected.
  const hardlinkPath = path.join(scratch("hardlink"), "object-hardlink.bin");
  fs.linkSync(objectPath, hardlinkPath);
  const hardlinked = store.readArtifact(verified.opaqueRef);
  assert.equal(hardlinked.ok, false);
  assert.ok(hardlinked.reasonCodes.includes("unsafe-path"));
  const hardlinkPurge = store.purge(verified.opaqueRef);
  assert.equal(hardlinkPurge.ok, false);
  assert.ok(hardlinkPurge.reasonCodes.includes("unsafe-path"));
  fs.unlinkSync(hardlinkPath);
  assert.equal(store.readArtifact(verified.opaqueRef).ok, true);

  // Symlink object is rejected without following it.
  const outside = path.join(scratch("symlink-target"), "outside.bin");
  fs.writeFileSync(outside, originalObject, { mode: 0o600 });
  fs.unlinkSync(objectPath);
  fs.symlinkSync(outside, objectPath);
  const symlinked = store.readArtifact(verified.opaqueRef);
  assert.equal(symlinked.ok, false);
  assert.ok(symlinked.reasonCodes.includes("unsafe-symlink"));
  assert.equal(fs.readFileSync(outside).equals(originalObject), true);
  fs.unlinkSync(objectPath);
  fs.writeFileSync(objectPath, originalObject);
  fs.chmodSync(objectPath, 0o600);

  // Missing/incomplete object remains unverifiable and does not resurrect.
  fs.unlinkSync(objectPath);
  const missing = store.readArtifact(verified.opaqueRef);
  assert.equal(missing.ok, false);
  assert.ok(missing.reasonCodes.includes("artifact-incomplete"));
  assert.equal(store.getStatus(verified.opaqueRef).state, "unavailable");
  assert.equal(JSON.stringify(missing).includes(key.toString("hex")), false);

  // Truncated/corrupt envelope is rejected.
  fs.writeFileSync(objectPath, "{not-json", { mode: 0o600 });
  fs.chmodSync(objectPath, 0o600);
  const corrupt = store.readArtifact(verified.opaqueRef);
  assert.equal(corrupt.ok, false);
  assert.ok(
    corrupt.reasonCodes.includes("artifact-tampered") ||
      corrupt.reasonCodes.includes("artifact-incomplete"),
  );
});

const HOST_AVAILABILITY = inspectIsolationAvailability();
const BWRAP_SKIP = HOST_AVAILABILITY.available
  ? false
  : `host isolation unavailable (${HOST_AVAILABILITY.reason}): ${HOST_AVAILABILITY.detail}`;

test("bubblewrap masks the protected store root while host owner-only permissions and artifact remain valid", { skip: BWRAP_SKIP }, () => {
  const fixture = makeFixture("bwrap");
  const verified = sealedAndVerified(fixture);
  const homeParent = scratch("bwrap-home", os.homedir());
  fs.chmodSync(homeParent, 0o700);
  CLEANUPS.push(() => cleanupDir(homeParent));
  const store = createStore({
    root: path.join(homeParent, "protected-store"),
    visibleRoots: [fixture.root, fixture.repo, fixture.candidate, scratch("bwrap-results")],
  });
  const published = store.store.publishSealedArtifact({
    artifact: verified.artifact,
    baseRepo: fixture.repo,
    context: context({ visibleRoots: [fixture.repo, fixture.candidate] }),
    ttlMs: 60_000,
  });
  assert.equal(published.ok, true, JSON.stringify(published));
  assert.equal(store.store.getStatus(verified.opaqueRef).state, "stored");

  const args = [
    "--unshare-all",
    "--die-with-parent",
    "--ro-bind", "/usr", "/usr",
    "--symlink", "usr/bin", "/bin",
    "--symlink", "usr/lib", "/lib",
    ...(fs.existsSync("/usr/lib64") ? ["--symlink", "usr/lib64", "/lib64"] : []),
    "--proc", "/proc",
    "--dev", "/dev",
    "--tmpfs", "/tmp",
    "--tmpfs", "/home",
    "--tmpfs", "/home/ubuntu",
    "--bind", fixture.candidate, fixture.candidate,
    "--chdir", fixture.candidate,
    "--",
    "/usr/bin/bash",
    "--noprofile",
    "--norc",
    "-c",
    `test ! -e ${JSON.stringify(store.root)} && test ! -e ${JSON.stringify(path.join(store.root, "objects"))} && test -f README.md`,
  ];
  const bwrap = spawnSync("/usr/bin/bwrap", args, { encoding: "utf8", timeout: 15_000 });
  assert.equal(bwrap.status, 0, `${bwrap.stderr}\n${bwrap.stdout}`);
  assert.equal(store.store.getStatus(verified.opaqueRef).state, "stored");
  for (const entry of walkFiles(store.root).filter((item) => !item.dir)) {
    assert.equal(entry.stat.mode & 0o7777, 0o600);
  }
  const rootStat = fs.lstatSync(store.root);
  assert.equal(rootStat.mode & 0o7777, 0o700);
});
