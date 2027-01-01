// Focused offline tests for exact private candidate capture/replay (benchctl-01).
//
// All fixtures are synthetic disposable Git repositories under os.tmpdir().
// No provider calls, credentials, network, published results or ledgers are used.
// Raw synthetic source exists only in memory and in temporary replay workspaces
// that are removed by the test teardown or explicit cleanup.

import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { after, test } from "node:test";
import { candidateDigest } from "./lib/final-review.mjs";
import { captureWorktreeDiff } from "./lib/worktree.mjs";
import {
  candidateBindingsDigest,
  captureCandidateArtifact,
  finalizeCandidateArtifact,
  readCaptureEvidence,
  replayCandidateArtifact,
} from "./lib/candidate-replay.mjs";

const SCRATCH = [];
const CLEANUPS = [];
const SENTINEL_TRIGGER = "api_key=SYNTHETIC_REDACTION_TRIGGER_91c7";
const SENTINEL_TRIGGER_VALUE = "SYNTHETIC_REDACTION_TRIGGER_91c7";
const SENTINEL_NEW = "SYNTHETIC_NEW_FILE_SENTINEL_44aa";
const SENTINEL_SCRIPT = "SYNTHETIC_SCRIPT_SENTINEL_55bb";
const SENTINEL_SECRET = "SYNTHETIC_SECRET_SENTINEL_66cc";
const SENTINEL_RESULT = "SYNTHETIC_RESULT_LEDGER_SENTINEL_77dd";

after(() => {
  for (const cleanup of CLEANUPS) {
    try {
      cleanup();
    } catch {
      // Best-effort workspace cleanup.
    }
  }
  for (const dir of SCRATCH) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best-effort test cleanup.
    }
  }
});

function scratch(label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `bench-replay-${label}-`));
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
  assert.equal(
    res.status,
    0,
    `git ${args.join(" ")} failed: ${(res.stderr || res.stdout || "").trim()}`,
  );
  return (res.stdout || "").trim();
}

function writeFile(root, rel, content, mode = 0o644) {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
  fs.chmodSync(full, mode);
}

function makeFixture(label) {
  const root = scratch(label);
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  git(repo, ["init", "-q"]);
  git(repo, ["config", "user.email", "synthetic@example.invalid"]);
  git(repo, ["config", "user.name", "Synthetic Fixture"]);
  git(repo, ["config", "commit.gpgsign", "false"]);

  writeFile(repo, "README.md", "# Synthetic fixture\n");
  writeFile(repo, "src/app.mjs", "export const value = 1;\n", 0o644);
  writeFile(repo, "src/old.txt", "delete this tracked file\n", 0o644);
  writeFile(repo, "bin/keep.sh", "#!/bin/sh\necho keep\n", 0o755);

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
  writeFile(candidate, "src/new-file.mjs", `export const added = "${SENTINEL_NEW}";\n`, 0o644);
  writeFile(candidate, "bin/run.sh", `#!/bin/sh\necho "${SENTINEL_SCRIPT}"\n`, 0o755);

  return { root, repo, candidate, baseHead };
}

function redactPublic(text) {
  return text.replaceAll(SENTINEL_TRIGGER_VALUE, "[REDACTED]");
}

function makeFilterFixture(label) {
  const root = scratch(label);
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  git(repo, ["init", "-q"]);
  git(repo, ["config", "user.email", "synthetic@example.invalid"]);
  git(repo, ["config", "user.name", "Synthetic Fixture"]);
  git(repo, ["config", "commit.gpgsign", "false"]);

  writeFile(repo, ".gitattributes", "*.txt filter=sentinel\n");
  writeFile(repo, "note.txt", "base note\n");
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-q", "-m", "base"]);
  const baseHead = git(repo, ["rev-parse", "HEAD"]);

  const candidate = path.join(root, "candidate");
  git(repo, ["worktree", "add", "--detach", candidate, baseHead]);
  writeFile(candidate, "note.txt", "candidate note\n");
  return { root, repo, candidate, baseHead };
}

function snapshotTree(root) {
  const out = {};
  const walk = (dir, relDir) => {
    for (const name of fs.readdirSync(dir).sort()) {
      const full = path.join(dir, name);
      const rel = relDir === "" ? name : `${relDir}/${name}`;
      const stat = fs.lstatSync(full);
      if (stat.isSymbolicLink()) {
        out[rel] = `link:${fs.readlinkSync(full)}`;
      } else if (stat.isDirectory()) {
        out[rel] = `dir:${stat.mode & 0o7777}`;
        walk(full, rel);
      } else if (stat.isFile()) {
        out[rel] = `file:${stat.mode & 0o7777}:${sha256(fs.readFileSync(full))}`;
      } else {
        out[rel] = `other:${stat.mode & 0o7777}`;
      }
    }
  };
  walk(root, "");
  return out;
}

function replayTempDirs() {
  try {
    return fs
      .readdirSync(os.tmpdir())
      .filter((name) => name.startsWith("bench-replay-wt-"));
  } catch {
    return [];
  }
}

function captureSealed(fixture, extra = {}) {
  const captured = captureCandidateArtifact({
    workspace: fixture.candidate,
    baseRepo: fixture.repo,
    baseHead: fixture.baseHead,
    allowRawCapture: true,
    ...extra,
  });
  assert.equal(captured.ok, true, JSON.stringify(captured.evidence));
  const postCheckDigest = candidateDigest(fixture.candidate);
  const sealed = finalizeCandidateArtifact({
    artifact: captured.artifact,
    postCheckDigest,
  });
  assert.equal(sealed.ok, true, JSON.stringify(sealed.evidence));
  return sealed.artifact;
}

function cloneArtifact(artifact) {
  return {
    ...artifact,
    base: { ...artifact.base },
    bindings: artifact.bindings ? structuredClone(artifact.bindings) : artifact.bindings,
    entries: artifact.entries.map((entry) =>
      entry.type === "file"
        ? { ...entry, content: entry.content ? Buffer.from(entry.content) : entry.content }
        : { ...entry },
    ),
    counts: { ...artifact.counts },
  };
}

function assertNotReplayable(result, expectedReasons) {
  assert.equal(result.ok, false);
  assert.equal(result.replayable, false);
  for (const reason of expectedReasons) {
    assert.ok(
      result.reasonCodes.includes(reason),
      `expected reason ${reason}, got ${JSON.stringify(result.reasonCodes)}`,
    );
    assert.ok(
      result.evidence.reasonCodes.includes(reason),
      `evidence missing reason ${reason}`,
    );
  }
  assert.equal(result.evidence.replayable, false);
}

function assertEvidenceSanitized(value, extraForbidden = []) {
  const json = JSON.stringify(value);
  const forbidden = [
    SENTINEL_TRIGGER_VALUE,
    SENTINEL_NEW,
    SENTINEL_SCRIPT,
    SENTINEL_SECRET,
    "src/app.mjs",
    "src/new-file.mjs",
    "bin/run.sh",
    ...extraForbidden,
  ];
  for (const token of forbidden) {
    assert.ok(!json.includes(token), `sanitized evidence leaked ${token}`);
  }
}

test("captures exact candidate input, changes public diff, replays byte-for-byte offline, and leaves result/ledger untouched", () => {
  const fixture = makeFixture("exact");
  const { root, repo, candidate, baseHead } = fixture;

  const diffPath = path.join(root, "public.diff");
  captureWorktreeDiff(candidate, diffPath, { baseHead, redact: redactPublic });
  const publicDiff = fs.readFileSync(diffPath, "utf8");
  assert.ok(publicDiff.includes("[REDACTED]"), "public diff must apply redaction");
  assert.ok(!publicDiff.includes(SENTINEL_TRIGGER_VALUE), "public diff must not contain trigger");
  const publicDiffHash = sha256(publicDiff);

  const resultPath = path.join(root, "result.json");
  const ledgerPath = path.join(root, "ledger.json");
  fs.writeFileSync(resultPath, `{"sentinel":"${SENTINEL_RESULT}","status":"original"}\n`);
  fs.writeFileSync(ledgerPath, `{"sentinel":"${SENTINEL_RESULT}","spent":0}\n`);
  const resultBefore = sha256(fs.readFileSync(resultPath));
  const ledgerBefore = sha256(fs.readFileSync(ledgerPath));

  const captured = captureCandidateArtifact({
    workspace: candidate,
    baseRepo: repo,
    baseHead,
    allowRawCapture: true,
  });
  assert.equal(captured.ok, true);
  assert.equal(captured.artifact.preCheckDigest, candidateDigest(candidate));
  assert.deepEqual(captured.artifact.counts, { files: 5, directories: 2, bytes: captured.artifact.counts.bytes });
  assertEvidenceSanitized(captured.evidence, [root, repo, candidate]);

  const appEntry = captured.artifact.entries.find((entry) => entry.path === "src/app.mjs");
  assert.ok(appEntry, "capture must include modified tracked file");
  assert.equal(appEntry.mode, "0755", "capture must preserve executable mode");
  assert.ok(appEntry.content.toString("utf8").includes(SENTINEL_TRIGGER_VALUE));
  assert.ok(
    !captured.artifact.entries.some((entry) => entry.path === "src/old.txt"),
    "capture must represent deleted tracked file by absence",
  );
  const newEntry = captured.artifact.entries.find((entry) => entry.path === "src/new-file.mjs");
  assert.ok(newEntry, "capture must include allowed new file");
  assert.ok(newEntry.content.toString("utf8").includes(SENTINEL_NEW));
  const scriptEntry = captured.artifact.entries.find((entry) => entry.path === "bin/run.sh");
  assert.ok(scriptEntry);
  assert.equal(scriptEntry.mode, "0755");

  const sealed = finalizeCandidateArtifact({
    artifact: captured.artifact,
    postCheckDigest: candidateDigest(candidate),
  });
  assert.equal(sealed.ok, true);
  assert.equal(sealed.artifact.publicationState, "ready");
  assert.equal(sealed.evidence.replayable, false, "sealed is not replayable until replay verification");

  const tempBefore = new Set(replayTempDirs());
  const replay = replayCandidateArtifact({
    artifact: sealed.artifact,
    baseRepo: repo,
  });
  assert.equal(replay.ok, true, JSON.stringify(replay.evidence));
  assert.equal(replay.replayable, true);
  assert.equal(replay.candidateDigest, sealed.artifact.preCheckDigest);
  assert.equal(replay.candidateDigest, candidateDigest(candidate));
  assert.equal(replay.workspacePath, null, "replay must not retain a raw workspace");
  assert.deepEqual(
    replayTempDirs().filter((name) => !tempBefore.has(name)),
    [],
    "replay must clean its disposable directory",
  );
  assertEvidenceSanitized(replay.evidence, [root, repo, candidate]);

  assert.equal(sha256(fs.readFileSync(diffPath, "utf8")), publicDiffHash, "replay must not rewrite public diff");
  assert.equal(sha256(fs.readFileSync(resultPath)), resultBefore, "replay must not write original result");
  assert.equal(sha256(fs.readFileSync(ledgerPath)), ledgerBefore, "replay must not write ledger");

  replay.cleanup();

  const second = replayCandidateArtifact({ artifact: sealed.artifact, baseRepo: repo });
  assert.equal(second.ok, true);
  assert.equal(second.replayable, true);
  assert.equal(second.candidateDigest, replay.candidateDigest);
  assert.equal(second.workspacePath, null, "default replay must clean disposable workspace");
  assert.equal(sha256(fs.readFileSync(resultPath)), resultBefore, "second replay must not write result");
  assert.equal(sha256(fs.readFileSync(ledgerPath)), ledgerBefore, "second replay must not write ledger");
  assert.equal(sha256(fs.readFileSync(diffPath, "utf8")), publicDiffHash);

  const worktrees = git(repo, ["worktree", "list", "--porcelain"]);
  assert.ok(
    worktrees.split("\n").filter((line) => line.startsWith("worktree ")).length <= 2,
    "replay worktrees must be cleaned up",
  );
});

test("rejects grading mutation and captured-but-unfinalized artifacts", () => {
  const fixture = makeFixture("mutation");
  const captured = captureCandidateArtifact({
    workspace: fixture.candidate,
    baseRepo: fixture.repo,
    baseHead: fixture.baseHead,
    allowRawCapture: true,
  });
  assert.equal(captured.ok, true);

  const pending = replayCandidateArtifact({
    artifact: captured.artifact,
    baseRepo: fixture.repo,
  });
  assertNotReplayable(pending, ["publication-interrupted"]);

  const mutated = finalizeCandidateArtifact({
    artifact: captured.artifact,
    postCheckDigest: "f".repeat(64),
  });
  assert.equal(mutated.ok, false);
  assert.equal(mutated.artifact, null);
  assert.ok(mutated.reasonCodes.includes("grading-mutation"));
  assert.equal(mutated.evidence.replayable, false);
  assertEvidenceSanitized(mutated.evidence, [fixture.root, fixture.repo, fixture.candidate]);
});

test("rejects base drift and tree mismatch while keeping pinned-base replay explicit", () => {
  const fixture = makeFixture("drift");
  const artifact = captureSealed(fixture);

  writeFile(fixture.repo, "README.md", "# moved base\n");
  git(fixture.repo, ["add", "-A"]);
  git(fixture.repo, ["commit", "-q", "-m", "drift"]);

  const drifted = replayCandidateArtifact({ artifact, baseRepo: fixture.repo });
  assertNotReplayable(drifted, ["base-drift"]);
  assertEvidenceSanitized(drifted.evidence, [fixture.root, fixture.repo]);

  const pinned = replayCandidateArtifact({
    artifact,
    baseRepo: fixture.repo,
    baseRef: fixture.baseHead,
  });
  assert.equal(pinned.ok, true);
  assert.equal(pinned.replayable, true);

  const treeTamper = cloneArtifact(artifact);
  treeTamper.base.tree = "0".repeat(40);
  const treeTamperResult = replayCandidateArtifact({
    artifact: treeTamper,
    baseRepo: fixture.repo,
    baseRef: fixture.baseHead,
  });
  assertNotReplayable(treeTamperResult, ["artifact-tampered"]);
});

test("rejects tampered, incomplete, changed-byte, missing-content, and unsafe artifact variants", () => {
  const fixture = makeFixture("artifact-failures");
  const artifact = captureSealed(fixture);

  const changedBytes = cloneArtifact(artifact);
  const changedFile = changedBytes.entries.find(
    (entry) => entry.type === "file" && entry.path === "README.md",
  );
  changedFile.content = Buffer.from("# changed private bytes\n");
  const changedResult = replayCandidateArtifact({ artifact: changedBytes, baseRepo: fixture.repo });
  assertNotReplayable(changedResult, ["artifact-tampered"]);

  const tamperedMeta = cloneArtifact(artifact);
  tamperedMeta.base.head = "1".repeat(40);
  const tamperedResult = replayCandidateArtifact({ artifact: tamperedMeta, baseRepo: fixture.repo });
  assertNotReplayable(tamperedResult, ["artifact-tampered"]);

  const missingContent = cloneArtifact(artifact);
  delete missingContent.entries.find(
    (entry) => entry.type === "file" && entry.path === "src/new-file.mjs",
  ).content;
  const missingResult = replayCandidateArtifact({ artifact: missingContent, baseRepo: fixture.repo });
  assertNotReplayable(missingResult, ["artifact-incomplete"]);

  const missingEntries = cloneArtifact(artifact);
  delete missingEntries.entries;
  const missingEntriesResult = replayCandidateArtifact({
    artifact: missingEntries,
    baseRepo: fixture.repo,
  });
  assertNotReplayable(missingEntriesResult, ["artifact-incomplete"]);

  const interrupted = cloneArtifact(artifact);
  interrupted.publicationState = "publishing";
  const interruptedResult = replayCandidateArtifact({
    artifact: interrupted,
    baseRepo: fixture.repo,
  });
  assertNotReplayable(interruptedResult, ["publication-interrupted"]);

  const traversal = cloneArtifact(artifact);
  traversal.entries.find((entry) => entry.type === "file" && entry.path === "README.md").path =
    "../escape.txt";
  const traversalResult = replayCandidateArtifact({ artifact: traversal, baseRepo: fixture.repo });
  assertNotReplayable(traversalResult, ["unsafe-path"]);
  assert.ok(!fs.existsSync(path.join(fixture.root, "escape.txt")));

  const absolute = cloneArtifact(artifact);
  absolute.entries.find((entry) => entry.type === "file" && entry.path === "README.md").path =
    path.join(fixture.root, "absolute-escape.txt");
  const absoluteResult = replayCandidateArtifact({ artifact: absolute, baseRepo: fixture.repo });
  assertNotReplayable(absoluteResult, ["unsafe-path"]);
  assert.ok(!fs.existsSync(path.join(fixture.root, "absolute-escape.txt")));

  const symlinkEntry = cloneArtifact(artifact);
  symlinkEntry.entries.push({
    type: "symlink",
    path: "link.md",
    mode: "0777",
    target: "../outside",
  });
  const symlinkResult = replayCandidateArtifact({ artifact: symlinkEntry, baseRepo: fixture.repo });
  assertNotReplayable(symlinkResult, ["unsafe-symlink"]);

  const specialEntry = cloneArtifact(artifact);
  specialEntry.entries.push({ type: "fifo", path: "pipe", mode: "0600" });
  const specialResult = replayCandidateArtifact({ artifact: specialEntry, baseRepo: fixture.repo });
  assertNotReplayable(specialResult, ["unsafe-special"]);

  const unsupportedEntry = cloneArtifact(artifact);
  unsupportedEntry.entries.push({ type: "hardlink", path: "nested/.git", mode: "0600" });
  const unsupportedResult = replayCandidateArtifact({
    artifact: unsupportedEntry,
    baseRepo: fixture.repo,
  });
  assertNotReplayable(unsupportedResult, ["unsupported-change"]);

  const missingPost = cloneArtifact(artifact);
  missingPost.postCheckDigest = null;
  const missingPostResult = replayCandidateArtifact({
    artifact: missingPost,
    baseRepo: fixture.repo,
  });
  assertNotReplayable(missingPostResult, ["post-check-missing"]);

  const unsupportedVersion = cloneArtifact(artifact);
  unsupportedVersion.schemaVersion = 2;
  const unsupportedVersionResult = replayCandidateArtifact({
    artifact: unsupportedVersion,
    baseRepo: fixture.repo,
  });
  assertNotReplayable(unsupportedVersionResult, ["unsupported-artifact-version"]);

  for (const result of [
    changedResult,
    tamperedResult,
    missingResult,
    missingEntriesResult,
    interruptedResult,
    traversalResult,
    absoluteResult,
    symlinkResult,
    specialResult,
    unsupportedResult,
    missingPostResult,
    unsupportedVersionResult,
  ]) {
    assertEvidenceSanitized(result.evidence, [fixture.root, fixture.repo, fixture.candidate]);
  }
});

test("capture rejects symlinks, special files, unsupported changes, prohibited capture, and suspected secrets", () => {
  const symlinkFixture = makeFixture("symlink");
  fs.symlinkSync("README.md", path.join(symlinkFixture.candidate, "link.md"));
  const symlinkCapture = captureCandidateArtifact({
    workspace: symlinkFixture.candidate,
    baseRepo: symlinkFixture.repo,
    baseHead: symlinkFixture.baseHead,
    allowRawCapture: true,
  });
  assert.equal(symlinkCapture.ok, false);
  assert.equal(symlinkCapture.artifact, null);
  assert.ok(symlinkCapture.reasonCodes.includes("unsafe-symlink"));
  assertEvidenceSanitized(symlinkCapture.evidence, [symlinkFixture.root, symlinkFixture.repo]);

  const specialFixture = makeFixture("special");
  const fifoPath = path.join(specialFixture.candidate, "pipe.fifo");
  const fifo = spawnSync("mkfifo", [fifoPath], { encoding: "utf8" });
  assert.equal(fifo.status, 0, "mkfifo must be available for this test");
  const specialCapture = captureCandidateArtifact({
    workspace: specialFixture.candidate,
    baseRepo: specialFixture.repo,
    baseHead: specialFixture.baseHead,
    allowRawCapture: true,
  });
  assert.equal(specialCapture.ok, false);
  assert.equal(specialCapture.artifact, null);
  assert.ok(specialCapture.reasonCodes.includes("unsafe-special"));

  const nestedFixture = makeFixture("unsupported");
  writeFile(nestedFixture.candidate, "nested/.git/config", "[core]\n");
  const unsupportedCapture = captureCandidateArtifact({
    workspace: nestedFixture.candidate,
    baseRepo: nestedFixture.repo,
    baseHead: nestedFixture.baseHead,
    allowRawCapture: true,
  });
  assert.equal(unsupportedCapture.ok, false);
  assert.equal(unsupportedCapture.artifact, null);
  assert.ok(unsupportedCapture.reasonCodes.includes("unsupported-change"));

  const prohibitedFixture = makeFixture("prohibited");
  const notAllowed = captureCandidateArtifact({
    workspace: prohibitedFixture.candidate,
    baseRepo: prohibitedFixture.repo,
    baseHead: prohibitedFixture.baseHead,
  });
  assert.equal(notAllowed.ok, false);
  assert.equal(notAllowed.artifact, null);
  assert.ok(notAllowed.reasonCodes.includes("capture-prohibited"));
  assertEvidenceSanitized(notAllowed.evidence, [
    prohibitedFixture.root,
    prohibitedFixture.repo,
    prohibitedFixture.candidate,
  ]);

  const prohibitedFlag = captureCandidateArtifact({
    workspace: prohibitedFixture.candidate,
    baseRepo: prohibitedFixture.repo,
    baseHead: prohibitedFixture.baseHead,
    allowRawCapture: true,
    prohibitCapture: true,
  });
  assert.equal(prohibitedFlag.ok, false);
  assert.ok(prohibitedFlag.reasonCodes.includes("capture-prohibited"));

  const secretFixture = makeFixture("secret");
  writeFile(
    secretFixture.candidate,
    ".env",
    `API_TOKEN=${SENTINEL_SECRET}\n`,
    0o600,
  );
  const secretCapture = captureCandidateArtifact({
    workspace: secretFixture.candidate,
    baseRepo: secretFixture.repo,
    baseHead: secretFixture.baseHead,
    allowRawCapture: true,
  });
  assert.equal(secretCapture.ok, false);
  assert.equal(secretCapture.artifact, null);
  assert.ok(secretCapture.reasonCodes.includes("capture-suspected-secret"));
  assertEvidenceSanitized(secretCapture.evidence, [
    secretFixture.root,
    secretFixture.repo,
    secretFixture.candidate,
    ".env",
  ]);

  const callbackFixture = makeFixture("secret-callback");
  const callbackCapture = captureCandidateArtifact({
    workspace: callbackFixture.candidate,
    baseRepo: callbackFixture.repo,
    baseHead: callbackFixture.baseHead,
    allowRawCapture: true,
    suspectedSecret: ({ path: relPath }) => relPath === "README.md",
  });
  assert.equal(callbackCapture.ok, false);
  assert.equal(callbackCapture.artifact, null);
  assert.ok(callbackCapture.reasonCodes.includes("capture-suspected-secret"));
});

test("replay rejects unsafe local Git config and active hooks without executing benign sentinels or writing source metadata", () => {
  const filterFixture = makeFilterFixture("filter-safety");
  const filterArtifact = captureSealed(filterFixture);
  const filterSentinel = path.join(filterFixture.root, "filter-sentinel-ran");
  git(filterFixture.repo, [
    "config",
    "filter.sentinel.smudge",
    `sh -c 'printf ran > "${filterSentinel}"; cat'`,
  ]);
  const filterBefore = snapshotTree(path.join(filterFixture.repo, ".git"));
  const filterReplay = replayCandidateArtifact({
    artifact: filterArtifact,
    baseRepo: filterFixture.repo,
  });
  assertNotReplayable(filterReplay, ["unsafe-git-config"]);
  assert.ok(!fs.existsSync(filterSentinel), "repository smudge filter must not execute");
  assert.deepEqual(
    snapshotTree(path.join(filterFixture.repo, ".git")),
    filterBefore,
    "replay must not write source repository metadata",
  );
  assertEvidenceSanitized(filterReplay.evidence, [
    filterFixture.root,
    filterFixture.repo,
    filterFixture.candidate,
    "filter.sentinel.smudge",
  ]);

  const fixture = makeFixture("unsafe-git");
  const artifact = captureSealed(fixture);
  const sentinelPath = path.join(fixture.root, "hook-sentinel-ran");
  const hookPath = path.join(fixture.repo, ".git/hooks/post-checkout");
  fs.writeFileSync(hookPath, `#!/bin/sh\nprintf ran > '${sentinelPath}'\n`, { mode: 0o755 });
  fs.chmodSync(hookPath, 0o755);
  const hookBefore = snapshotTree(path.join(fixture.repo, ".git"));
  const hookReplay = replayCandidateArtifact({ artifact, baseRepo: fixture.repo });
  assertNotReplayable(hookReplay, ["unsafe-git-hooks"]);
  assert.ok(!fs.existsSync(sentinelPath), "repository hook must not execute");
  assert.deepEqual(
    snapshotTree(path.join(fixture.repo, ".git")),
    hookBefore,
    "hook rejection must leave source repository metadata untouched",
  );
  fs.rmSync(hookPath, { force: true });

  git(fixture.repo, ["config", "core.hooksPath", path.join(fixture.root, "evil-hooks")]);
  git(fixture.repo, ["config", "credential.helper", `!sh -c 'printf ran > "${sentinelPath}"'`]);
  git(fixture.repo, ["config", "include.path", path.join(fixture.root, "extra.gitconfig")]);
  const configReplay = replayCandidateArtifact({ artifact, baseRepo: fixture.repo });
  assertNotReplayable(configReplay, ["unsafe-git-config"]);
  assert.ok(!fs.existsSync(sentinelPath), "unsafe local config must not execute");
  assertEvidenceSanitized(configReplay.evidence, [
    fixture.root,
    fixture.repo,
    fixture.candidate,
    "hook-sentinel-ran",
    "evil-hooks",
  ]);
  git(fixture.repo, ["config", "--unset", "core.hooksPath"]);
  git(fixture.repo, ["config", "--unset", "credential.helper"]);
  git(fixture.repo, ["config", "--unset", "include.path"]);

  const benignBefore = snapshotTree(path.join(fixture.repo, ".git"));
  const tempBefore = new Set(replayTempDirs());
  const benign = replayCandidateArtifact({ artifact, baseRepo: fixture.repo });
  assert.equal(benign.ok, true, JSON.stringify(benign.evidence));
  assert.equal(benign.replayable, true);
  assert.equal(benign.candidateDigest, artifact.preCheckDigest);
  assert.equal(benign.workspacePath, null);
  assert.deepEqual(replayTempDirs().filter((name) => !tempBefore.has(name)), []);
  assert.deepEqual(
    snapshotTree(path.join(fixture.repo, ".git")),
    benignBefore,
    "benign replay must leave source repository metadata untouched",
  );
});

test("replay never retains a raw replay workspace when keepWorkspace is requested before benchctl-02", () => {
  const fixture = makeFixture("keep-workspace");
  const artifact = captureSealed(fixture);
  const tempBefore = new Set(replayTempDirs());
  const replay = replayCandidateArtifact({
    artifact,
    baseRepo: fixture.repo,
    keepWorkspace: true,
  });
  try {
    assert.equal(replay.ok, true, JSON.stringify(replay.evidence));
    assert.equal(replay.replayable, true);
    assert.equal(replay.workspacePath, null, "raw workspace must never be persisted");
    assert.deepEqual(
      replayTempDirs().filter((name) => !tempBefore.has(name)),
      [],
      "keepWorkspace must not leave raw candidate bytes in a temporary root",
    );
  } finally {
    replay.cleanup();
  }
});

test("binds and rejects inconsistent cell bindings without leaking identities", () => {
  const fixture = makeFixture("bindings");
  const bindings = {
    authorizationId: "auth-synthetic-001",
    cellKey: "synthetic-task/current-warn/fixture-model",
    planFingerprint: sha256("synthetic-plan"),
    fixtureTree: "a".repeat(40),
    harnessRevision: "b".repeat(40),
    promptDigest: sha256("synthetic-prompt"),
    instructionDigest: sha256("synthetic-instructions"),
    graderDigest: sha256("synthetic-grader"),
    testManifestDigest: sha256("synthetic-manifest"),
    modelRoute: "synthetic/model",
    toolPermissionsDigest: sha256("synthetic-tools"),
    timeoutPolicy: "default",
  };
  const artifact = captureSealed(fixture, { bindings });
  const evidence = finalizeCandidateArtifact({
    artifact,
    postCheckDigest: artifact.preCheckDigest,
  }).evidence;
  assert.match(evidence.bindingsDigest, /^[0-9a-f]{64}$/);
  assert.ok(!JSON.stringify(evidence).includes("auth-synthetic-001"));
  assert.ok(!JSON.stringify(evidence).includes("synthetic/model"));

  const matching = replayCandidateArtifact({
    artifact,
    baseRepo: fixture.repo,
    expectedBindings: bindings,
  });
  assert.equal(matching.ok, true);
  assert.equal(matching.replayable, true);

  const mismatched = replayCandidateArtifact({
    artifact,
    baseRepo: fixture.repo,
    expectedBindings: { ...bindings, modelRoute: "other/model" },
  });
  assertNotReplayable(mismatched, ["binding-mismatch"]);
  assertEvidenceSanitized(mismatched.evidence, [
    fixture.root,
    fixture.repo,
    "auth-synthetic-001",
    "synthetic/model",
  ]);
});

test("reader distinguishes absent legacy evidence, empty success, unsupported versions, and replayable evidence", () => {
  const absent = readCaptureEvidence(null);
  assert.equal(absent.present, false);
  assert.equal(absent.state, "legacy-absent");
  assert.equal(absent.replayable, false);
  assert.equal(absent.eligible, false);
  assert.deepEqual(absent.counts, null);
  assert.ok(absent.reasonCodes.includes("legacy-capture-absent"));

  const emptySuccessFields = {
    captureVersion: 1,
    state: "replayable",
    replayable: true,
    reasonCodes: [],
    opaqueRef: `candidate-capture:${sha256("empty")}`,
    baseHead: "1".repeat(40),
    baseTree: "2".repeat(40),
    candidateDigest: sha256(""),
    postCheckDigest: sha256(""),
    counts: { files: 0, directories: 0, bytes: 0 },
    bindingsDigest: null,
  };
  const empty = readCaptureEvidence(emptySuccessFields);
  assert.equal(empty.present, true);
  assert.equal(empty.state, "replayable");
  assert.equal(empty.replayable, true);
  assert.equal(empty.eligible, true);
  assert.deepEqual(empty.counts, { files: 0, directories: 0, bytes: 0 });
  assert.notEqual(empty.state, absent.state);

  const unsupported = readCaptureEvidence({
    ...emptySuccessFields,
    captureVersion: 2,
  });
  assert.equal(unsupported.present, true);
  assert.equal(unsupported.state, "unsupported-version");
  assert.equal(unsupported.replayable, false);
  assert.equal(unsupported.eligible, false);
  assert.ok(unsupported.reasonCodes.includes("unsupported-capture-version"));

  const fixture = makeFixture("reader");
  const artifact = captureSealed(fixture);
  const replay = replayCandidateArtifact({
    artifact,
    baseRepo: fixture.repo,
  });
  assert.equal(replay.ok, true);
  const readBack = readCaptureEvidence(replay.evidence);
  assert.equal(readBack.present, true);
  assert.equal(readBack.state, "replayable");
  assert.equal(readBack.replayable, true);
  assert.equal(readBack.eligible, true);
  assert.equal(readBack.candidateDigest, artifact.preCheckDigest);
  assert.equal(readBack.opaqueRef, replay.evidence.opaqueRef);
  assert.equal(readBack.bindingsDigest, null);
});

test("reader reports expired captures ineligible and binding digests are stable and public", () => {
  const digest = candidateBindingsDigest({
    authorizationId: "auth-synthetic-002",
    cellKey: "task/a|b/model",
    nested: { z: 1, a: ["x", true, null] },
  });
  assert.match(digest, /^[0-9a-f]{64}$/);
  assert.equal(
    digest,
    candidateBindingsDigest({
      nested: { a: ["x", true, null], z: 1 },
      cellKey: "task/a|b/model",
      authorizationId: "auth-synthetic-002",
    }),
    "binding digest must be key-order independent",
  );

  const expired = readCaptureEvidence({
    captureVersion: 1,
    state: "expired",
    replayable: true,
    reasonCodes: [],
    opaqueRef: `candidate-capture:${sha256("expired")}`,
    baseHead: "1".repeat(40),
    baseTree: "2".repeat(40),
    candidateDigest: sha256("x"),
    postCheckDigest: sha256("x"),
    counts: { files: 0, directories: 0, bytes: 0 },
    bindingsDigest: null,
  });
  assert.equal(expired.present, true);
  assert.equal(expired.state, "expired");
  assert.equal(expired.replayable, false);
  assert.equal(expired.eligible, false);
  assert.ok(expired.reasonCodes.includes("capture-expired"));
});
