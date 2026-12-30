// Compact offline W5-R8 blind-evaluation fixture tests.
// Reuses existing bench task/fixture, accounting, and scope-audit helpers.
// Creates no live authorization, result cell, network call, or credential.

import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { TextDecoder } from "node:util";
import { ensureFixture, loadFixtureManifest } from "./lib/fixtures.mjs";
import { loadTasks, selectTasks, REPO_ROOT } from "./lib/tasks.mjs";
import { summarizeVerifiedCost } from "./lib/verified-cost.mjs";
import { auditSessionMetadata } from "./supplemental/scope-audit.mjs";

const BLIND_DIR = path.join(import.meta.dirname, "fixtures", "blind-protocol");
const TASKS_DIR = path.join(import.meta.dirname, "supplemental", "tasks");
const SCRATCH = [];
after(() => SCRATCH.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true })));
const scratch = (name) => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), `blind-${name}-`)); SCRATCH.push(dir); return dir; };
const task = () => selectTasks(loadTasks(TASKS_DIR), "supplemental-retry-bug")[0];
const clone = (value) => JSON.parse(JSON.stringify(value));
const sha256 = (value) => crypto.createHash("sha256").update(value).digest("hex");
const checkSha256 = (check) => sha256(JSON.stringify({ expectAnswerContains: [...(check?.expectAnswerContains ?? [])], command: check?.command ?? null, expectContains: [...(check?.expectContains ?? [])], expectExit: check?.expectExit ?? null }));
const loadPreregistration = () => JSON.parse(fs.readFileSync(path.join(BLIND_DIR, "preregistration.json"), "utf8"));
const at = (root, parts) => parts.reduce((value, key) => value?.[key], root);

const OPEN_PATHS = [
  ["tasks", "firstClaimTasks"], ["sampleCount"], ["thresholds", "stop"], ["thresholds", "promote"],
  ["thresholds", "acceptance"], ["preregistrationLocation"], ["liveAuthorization", "owner"],
];
const CLAIMS = [
  "verifiedDelta", "cacheReuse", "cachedAsFresh", "shadowAsProof", "noCacheWriteFree",
  "supplementalCoveredByFinalGate", "defaultPromotion", "envFilterAsIsolation",
  "scopeAuditAsIsolation", "auditAsIsolation", "liveAuthorizationCreated", "liveCellCreated",
];
const EXCLUSIONS = [
  "unblinded-arm-labeled", "leaked-grading", "post-hoc-cherry-pick", "mismatched-protocol",
  "efficiency-first", "hidden-failed-timeout-blocked", "live-unauthorized", "audit-as-isolation",
  "cached-as-fresh", "shadow-as-proof", "no-cache-write-free", "unverified-delta-cache",
  "supplemental-covered", "default-promotion", "open-decision-chosen",
];
const openFields = (prereg) => OPEN_PATHS.map((parts) => {
  const value = at(prereg, parts) ?? {};
  return { path: parts.join("."), status: value.status ?? null, selected: value.selected ?? null, value: value.value ?? null };
});
const ARM_WORDS = /\b(vanilla|current-warn|currentwarn|harness|candidate|adaptive)\b/i;
const LEAK_PATTERNS = [
  ["arm-label", ARM_WORDS],
  ["oracle-path", /(?:^|[^a-z0-9._-])(?:[^\s`"'()]+\/)?oracles?\//i],
  ["fixture-path", /(?:^|[^a-z0-9._-])(?:[^\s`"'()]+\/)?fixtures?\//i],
  ["result-path", /(?:^|[^a-z0-9._-])(?:[^\s`"'()]+\/)?results?\//i],
  ["grader-file", /(?:^|[^a-z0-9._-])(?:[^\s`"'()]+\/)*(?:preregistration|hidden[-_]?(?:grading|check|grader)|grader|rubric|oracle)(?:\.[a-z0-9]+|\/)/i],
  ["source-path", /(?:^|[\s`"'()])(?:\/(?:home|Users|tmp|repo|workspace|srv)\/|[A-Za-z]:\\)/i],
  ["bench-path", /tools[\\/]bench(?:[\\/]|$)|supplemental\.test\.mjs|scope-audit\.mjs|supplemental[\\/]tasks/i],
  ["worktree-path", /\.worktrees[\\/]/i],
  ["git-path", /\.git[\\/]/i],
  ["hidden-check", /\bhidden\s+(?:check|grading|grader|oracle|test|rubric)\b|\b(?:expectAnswerContains|expectExit|expectContains|oracleCheck)\b/i],
  ["expected-output", /\bexpected\s+(?:output|answer|solution|patch)\b/i],
  ["rubric", /\brubric\b/i],
  ["grading-hint", /\bgrading\s+(?:hint|rubric|check|criteria|score)\b/i],
  ["sibling-diff", /\bsibling\s+(?:candidate|diff|arm|result)\b|diff\s+--git|\.diff\b/i],
];

function assertTemplate(prereg) {
  const must = (condition, message) => { if (!condition) throw new Error(message); };
  must(prereg?.kind === "bench-blind-preregistration" && prereg.offlineOnly === true, "template-kind");
  for (const parts of OPEN_PATHS) {
    const value = at(prereg, parts);
    must(value?.status === "open" && value.selected === false && value.value === null && typeof value.question === "string",
      `open-placeholder:${parts.join(".")}`);
  }
  for (const key of CLAIMS) must(prereg.boundaries?.claims?.[key] === false, `forbidden-claim:${key}`);
  const w4 = prereg.boundaries?.w4 ?? {};
  must(w4.mode === "shadow-only" && w4.fullUncachedGateAuthoritative === true && w4.shadowDecidesVerdict === false &&
    w4.reuseEnabled === false && w4.selectionEnabled === false && w4.writeApprovals === false &&
    w4.noCacheWriteFree === false && w4.fullFallbackWhenUnverified === true, "blind-boundary:w4");
  for (const need of ["w4-closure", "security-closure", "separate-approval"]) must(w4.verifiedDeltaRequires?.includes(need), `blind-boundary:w4-${need}`);
  const { supplemental = {}, isolation = {} } = prereg.boundaries ?? {};
  const live = prereg.liveAuthorization ?? {};
  must(supplemental.separateFromFinalGate === true && supplemental.coveredByFinalGate === false, "blind-boundary:supplemental");
  must(isolation.envFilterIsSandbox === false && isolation.scopeAuditIsAdvisory === true &&
    isolation.scopeAuditIsSandbox === false && isolation.limitations?.length > 0, "blind-boundary:isolation");
  must(live.created === false && live.record === null && live.network === false && live.credentials === false, "live-authorization");
  const labels = prereg.design?.arms?.map((arm) => arm.blindLabel) ?? [];
  must(labels.length >= 2 && new Set(labels).size === labels.length && !labels.some((label) => ARM_WORDS.test(label)), "blind-labels");
  must(JSON.stringify(labels) === JSON.stringify(prereg.candidateVisible?.labels ?? []), "candidate-labels");
  must(prereg.hiddenGrading?.candidateVisible === false && prereg.candidateVisible?.allowedFiles?.length > 0, "candidate-surface");
  must(typeof prereg.candidateVisible?.promptPath === "string" &&
    prereg.candidateVisible.promptPath.startsWith("tools/bench/fixtures/blind-protocol/candidate-visible/"),
    "candidate-prompt-separation");
  must(!Object.keys(prereg.candidateVisible ?? {}).some((key) => /rubric|oracle|hidden|grader|check/i.test(key)),
    "candidate-surface-hidden");
  const exclusions = new Set(prereg.exclusions ?? []);
  for (const code of EXCLUSIONS) must(exclusions.has(code), `missing-exclusion:${code}`);
  const scoring = prereg.design?.scoring ?? {};
  must(scoring.acceptanceFirst === true && scoring.retainNonAccepted === true && scoring.unknownStaysNull === true &&
    scoring.freshCachedSimulatedSeparate === true && scoring.defaultPromotion === false, "scoring-boundary");
  return prereg;
}

function scanLeaks({ prompt, labels = [], workspaceDir = null, hiddenCheck = null, rubric = null, oracleRef = null, sourcePaths = [] }) {
  const leaks = [];
  const needles = hiddenCheck
    ? [hiddenCheck.command, ...(hiddenCheck.expectAnswerContains ?? []), ...(hiddenCheck.expectContains ?? [])]
        .filter((needle) => typeof needle === "string" && needle.length >= 3)
    : [];
  const sourceNeedles = sourcePaths.filter((needle) => typeof needle === "string" && needle.length >= 3);
  const scan = (text, surface) => {
    if (!text) return;
    for (const [kind, pattern] of LEAK_PATTERNS) if (pattern.test(text)) leaks.push({ surface, kind });
    if (needles.some((needle) => text.includes(needle))) leaks.push({ surface, kind: "hidden-check" });
    if (rubric && rubric.length >= 20 && text.includes(rubric)) leaks.push({ surface, kind: "rubric" });
    if (oracleRef && text.includes(oracleRef)) leaks.push({ surface, kind: "oracle-path" });
    if (sourceNeedles.some((needle) => text.includes(needle))) leaks.push({ surface, kind: "source-path" });
  };
  scan(prompt, "prompt");
  for (const label of labels) scan(String(label), "labels");
  const walk = (dir, prefix = "") => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = path.join(dir, entry.name);
      scan(rel, "workspace-path");
      if (entry.isSymbolicLink()) {
        leaks.push({ surface: "workspace-path", kind: "unsupported-file" });
        continue;
      }
      if (entry.isDirectory()) {
        walk(full, rel);
        continue;
      }
      if (!entry.isFile()) {
        leaks.push({ surface: "workspace-path", kind: "unsupported-file" });
        continue;
      }
      let buffer;
      try {
        buffer = fs.readFileSync(full);
      } catch {
        leaks.push({ surface: "workspace-content", kind: "unsupported-file" });
        continue;
      }
      let text;
      try {
        if (buffer.includes(0)) throw new Error("nul-byte");
        text = new TextDecoder("utf-8", { fatal: true }).decode(buffer);
      } catch {
        leaks.push({ surface: "workspace-content", kind: "binary-file" });
        continue;
      }
      scan(text, "workspace-content");
    }
  };
  if (workspaceDir && fs.existsSync(workspaceDir)) walk(workspaceDir);
  const seen = new Set();
  const unique = leaks.filter((leak) => {
    const key = `${leak.surface}\0${leak.kind}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).sort((a, b) => a.surface.localeCompare(b.surface) || a.kind.localeCompare(b.kind));
  return { clean: unique.length === 0, leaks: unique };
}

function listFiles(root, prefix = "", files = []) {
  for (const entry of fs.readdirSync(root, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) listFiles(path.join(root, entry.name), rel, files);
    else files.push(rel);
  }
  return files;
}

function buildCandidate(prereg, outDir) {
  assertTemplate(prereg);
  const offline = prereg.tasks.offlineFixture;
  const t = selectTasks(loadTasks(TASKS_DIR), offline.taskId)[0];
  if (!t || t.fixture !== offline.fixture || t.snapshotTreeHash !== offline.snapshotTreeHash) throw new Error("task-fixture-mismatch");
  const prompt = t.prompt;
  const promptSource = path.resolve(REPO_ROOT, prereg.candidateVisible.promptPath);
  const candidateVisibleDir = path.join(BLIND_DIR, "candidate-visible");
  if (!promptSource.startsWith(`${candidateVisibleDir}${path.sep}`)) throw new Error("candidate-prompt-separation");
  const committedPromptBytes = fs.readFileSync(promptSource);
  const committedPrompt = committedPromptBytes.toString("utf8").replace(/\r?\n$/, "");
  if (prompt !== committedPrompt || sha256(prompt) !== offline.promptSha256 ||
      sha256(prompt) !== prereg.candidateVisible.promptSha256) throw new Error("prompt-mismatch");
  if (checkSha256(t.check) !== offline.checkSha256) throw new Error("check-mismatch");
  const hidden = prereg.hiddenGrading.taskChecks.find((entry) => entry.taskId === t.id);
  if (!hidden || hidden.checkSha256 !== offline.checkSha256 || !fs.existsSync(path.join(REPO_ROOT, hidden.oracleRef))) {
    throw new Error("hidden-check-mismatch");
  }
  if (fs.existsSync(outDir) && fs.readdirSync(outDir).length > 0) throw new Error("candidate-dir-not-empty");
  fs.mkdirSync(outDir, { recursive: true });
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "blind-fixture-root-"));
  try {
    const ensured = ensureFixture(t.fixture, { manifest: loadFixtureManifest(), repoRoot: tempRoot });
    if (ensured.treeHash !== t.snapshotTreeHash) throw new Error("snapshot-mismatch");
    const workspaceDir = path.join(outDir, "workspace");
    fs.mkdirSync(workspaceDir, { recursive: true });
    fs.cpSync(ensured.path, workspaceDir, { recursive: true, filter: (src) => path.basename(src) !== ".git" });
    const copiedPromptPath = path.join(outDir, "prompt.txt");
    fs.writeFileSync(copiedPromptPath, committedPromptBytes);
    const copiedPrompt = fs.readFileSync(copiedPromptPath, "utf8").replace(/\r?\n$/, "");
    if (copiedPrompt !== prompt) throw new Error("prompt-copy-mismatch");
    const labels = prereg.design.arms.map((arm) => arm.blindLabel);
    const sourcePaths = [
      REPO_ROOT, BLIND_DIR, path.dirname(promptSource),
      path.join(REPO_ROOT, "tools", "bench", "fixtures", t.fixture),
      path.join(REPO_ROOT, "tools", "bench", "supplemental", "tasks"),
      path.join(REPO_ROOT, "tools", "bench", "supplemental", "oracles"),
    ];
    const leaks = scanLeaks({
      prompt: copiedPrompt, labels, workspaceDir: outDir, hiddenCheck: t.check,
      rubric: prereg.hiddenGrading.rubric, oracleRef: hidden.oracleRef, sourcePaths,
    });
    if (!leaks.clean) throw new Error(`candidate-leak:${leaks.leaks.map((entry) => entry.kind).join(",")}`);
    const exposedFiles = listFiles(outDir);
    const expectedTopLevel = ["prompt.txt", "workspace"];
    if (JSON.stringify(fs.readdirSync(outDir).sort()) !== JSON.stringify(expectedTopLevel)) {
      throw new Error("candidate-surface-extra");
    }
    return {
      taskId: t.id, prompt: copiedPrompt, promptSha256: sha256(copiedPrompt), labels, workspaceDir,
      files: listFiles(workspaceDir), exposedFiles, treeHash: ensured.treeHash,
      allowedFiles: [...prereg.candidateVisible.allowedFiles], leaks,
    };
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

function matchedProtocolIssues(cells = []) {
  const summary = summarizeVerifiedCost(cells, null);
  const issues = summary.protocolMismatches.map((entry) => entry.field);
  if (cells.length === 0) issues.push("no-cells");
  for (const status of Object.keys(summary.models.statusCounts)) if (status !== "verified-match") issues.push(`model:${status}`);
  if (summary.models.capturedIdentities.length > 1) issues.push("captured-model");
  const byTask = new Map();
  for (const cell of cells) {
    const id = cell?.cell?.task ?? cell?.task;
    if (id) byTask.set(id, [...(byTask.get(id) ?? []), cell]);
  }
  const normalizePermissions = (permissions) => {
    if (!permissions || typeof permissions !== "object") return permissions ?? null;
    const { arm: _arm, envOverrideKeys: _keys, ...rest } = permissions;
    return rest;
  };
  const hostCpuCount = (host) => {
    if (!host || typeof host !== "object") return null;
    const values = [host.cpuCount, host.before?.cpuCount, host.after?.cpuCount]
      .filter((value) => typeof value === "number" && Number.isFinite(value));
    if (!values.length) return null;
    return new Set(values).size === 1 ? values[0] : values;
  };
  for (const group of byTask.values()) {
    if (group.length < 2) continue;
    const differs = (pick) => new Set(group.map((cell) => JSON.stringify(pick(cell) ?? null))).size > 1;
    if (differs((cell) => cell?.protocol?.model ?? cell?.cell?.model ?? null)) issues.push("model");
    if (differs((cell) => normalizePermissions(cell?.protocol?.permissions ?? cell?.permissions))) issues.push("permissions");
    if (differs((cell) => hostCpuCount(cell?.protocol?.hostLoad ?? cell?.hostLoad ?? cell?.host))) issues.push("hostLoad.cpuCount");
    if (group.some((cell) => cell?.protocol?.snapshot?.clean !== true)) issues.push("snapshot.clean");
  }
  return { summary, issues: [...new Set(issues)] };
}

function accountingCell(state) {
  const base = path.join(REPO_ROOT, "tools", "bench", "fixtures", "accounting", "results", state);
  return JSON.parse(fs.readFileSync(path.join(base, fs.readdirSync(base)[0], "typo.json"), "utf8"));
}

test("blind preregistration template keeps open fields unselected and forbidden claims false", () => {
  const prereg = loadPreregistration();
  assertTemplate(prereg);
  const t = task();
  assert.deepEqual(
    [prereg.tasks.offlineFixture.snapshotTreeHash, prereg.tasks.offlineFixture.promptSha256,
      prereg.tasks.offlineFixture.checkSha256, prereg.candidateVisible.promptSha256,
      prereg.hiddenGrading.taskChecks[0].checkSha256, prereg.liveAuthorization.created, prereg.liveAuthorization.record],
    [t.snapshotTreeHash, sha256(t.prompt), checkSha256(t.check), sha256(t.prompt), checkSha256(t.check), false, null],
  );
  assert.ok(fs.existsSync(path.join(REPO_ROOT, prereg.hiddenGrading.taskChecks[0].oracleRef)));
  const open = openFields(prereg);
  assert.deepEqual(open.map((entry) => entry.path).sort(), [
    "liveAuthorization.owner", "preregistrationLocation", "sampleCount", "tasks.firstClaimTasks",
    "thresholds.acceptance", "thresholds.promote", "thresholds.stop",
  ]);
  for (const entry of open) assert.deepEqual([entry.status, entry.selected, entry.value], ["open", false, null]);
  const selected = clone(prereg);
  selected.sampleCount = { status: "selected", selected: true, value: 4 };
  assert.throws(() => assertTemplate(selected), /open-placeholder:sampleCount/);
  const unseparated = clone(prereg);
  unseparated.candidateVisible.promptPath = "tools/bench/fixtures/blind-protocol/candidate-prompt.txt";
  assert.throws(() => assertTemplate(unseparated), /candidate-prompt-separation/);
  const hiddenInCandidate = clone(prereg);
  hiddenInCandidate.candidateVisible.rubric = prereg.hiddenGrading.rubric;
  assert.throws(() => assertTemplate(hiddenInCandidate), /candidate-surface-hidden/);
  for (const [mutate, pattern] of [
    [(p) => { p.boundaries.claims.shadowAsProof = true; }, /forbidden-claim:shadowAsProof/],
    [(p) => { p.boundaries.w4.fullUncachedGateAuthoritative = false; }, /blind-boundary:w4/],
    [(p) => { p.boundaries.supplemental.coveredByFinalGate = true; }, /blind-boundary:supplemental/],
    [(p) => { p.boundaries.isolation.scopeAuditIsSandbox = true; }, /blind-boundary:isolation/],
    [(p) => { p.liveAuthorization.created = true; }, /live-authorization/],
  ]) {
    const candidate = clone(prereg);
    mutate(candidate);
    assert.throws(() => assertTemplate(candidate), pattern);
  }
});

test("sanitized candidate reuses clean fixture/allowlist and scanner catches real leaks", () => {
  const prereg = loadPreregistration();
  const t = task();
  const built = buildCandidate(prereg, path.join(scratch("candidate"), "visible"));
  assert.deepEqual([built.taskId, built.prompt, built.promptSha256, built.treeHash, built.leaks.clean],
    [t.id, t.prompt, sha256(t.prompt), t.snapshotTreeHash, true]);
  assert.deepEqual(built.leaks.leaks, []);
  for (const rel of built.allowedFiles) assert.ok(built.files.includes(rel), `allowed file missing: ${rel}`);
  assert.ok(built.files.length > 0);
  for (const rel of built.files) assert.doesNotMatch(rel, /(^|\/)(\.git|oracles?|results?|fixtures?)(\/|$)|\.diff$/);
  const candidateRoot = path.dirname(built.workspaceDir);
  assert.deepEqual(fs.readdirSync(candidateRoot).sort(), ["prompt.txt", "workspace"]);
  assert.deepEqual(built.exposedFiles,
    ["prompt.txt", ...built.files.map((rel) => `workspace/${rel}`)].sort((a, b) => a.localeCompare(b)));
  assert.ok(built.exposedFiles.every((rel) =>
    !/(^|\/)(preregistration\.json|oracles?|results?|fixtures?|rubric|hidden[-_]?(?:grading|check|grader))(?:\.|\/|$)/i.test(rel)),
    "candidate exposes grader files or paths");
  const candidateSurfaceLeaks = scanLeaks({
    prompt: fs.readFileSync(path.join(candidateRoot, "prompt.txt"), "utf8"),
    labels: built.labels,
    workspaceDir: candidateRoot,
    hiddenCheck: t.check,
    rubric: prereg.hiddenGrading.rubric,
    oracleRef: prereg.hiddenGrading.taskChecks[0].oracleRef,
    sourcePaths: [REPO_ROOT, BLIND_DIR, path.join(REPO_ROOT, "tools", "bench", "fixtures", t.fixture), t.repo],
  });
  assert.deepEqual(candidateSurfaceLeaks, { clean: true, leaks: [] });
  for (const sourcePath of [REPO_ROOT, BLIND_DIR, path.join(REPO_ROOT, "tools", "bench", "fixtures", t.fixture), t.repo]) {
    assert.ok(!JSON.stringify(built).includes(sourcePath), `candidate metadata exposes source path: ${sourcePath}`);
  }
  const injectedRoot = path.join(scratch("injected"), "candidate");
  fs.cpSync(candidateRoot, injectedRoot, { recursive: true });
  fs.writeFileSync(path.join(injectedRoot, "preregistration.json"), "{\"hidden\":true}\n");
  const injectedLeaks = scanLeaks({
    prompt: fs.readFileSync(path.join(injectedRoot, "prompt.txt"), "utf8"),
    labels: built.labels,
    workspaceDir: injectedRoot,
    hiddenCheck: t.check,
    rubric: prereg.hiddenGrading.rubric,
    oracleRef: prereg.hiddenGrading.taskChecks[0].oracleRef,
    sourcePaths: [REPO_ROOT, BLIND_DIR],
  });
  assert.equal(injectedLeaks.clean, false, "injected grader file in candidate surface must be detected");
  assert.ok(injectedLeaks.leaks.some((entry) => entry.kind === "grader-file"), "missing candidate grader-file leak");
  for (const needle of [t.check.command, ...(t.check.expectContains ?? [])]) {
    assert.ok(!built.prompt.includes(needle) && built.files.every((rel) =>
      !fs.readFileSync(path.join(built.workspaceDir, rel), "utf8").includes(needle)), "candidate leaked hidden grading");
  }
  const leakyPrompt = [
    built.prompt, "candidate arm hidden check expected output", "grading hint and rubric",
    "/repo/tools/bench/supplemental/oracles/supplemental-retry-bug", "/repo/tools/bench/fixtures/x",
    "/repo/tools/bench/results/prior", "/repo/tools/bench/supplemental/tasks/x.json",
    "sibling diff: diff --git a b", ".git/HEAD", t.check.command, "RETRY_BEHAVIOR_OK",
    "/repo/tools/bench/results/session/prior.jsonl", "/repo/tools/bench/result/session/prior.json",
    "preregistration.json",
  ].join("\n");
  const promptLeaks = scanLeaks({
    prompt: leakyPrompt, labels: ["candidate"], workspaceDir: built.workspaceDir,
    hiddenCheck: t.check, rubric: prereg.hiddenGrading.rubric,
    oracleRef: prereg.hiddenGrading.taskChecks[0].oracleRef,
  });
  assert.equal(promptLeaks.clean, false);
  const promptKinds = new Set(promptLeaks.leaks.map((entry) => entry.kind));
  for (const kind of [
    "arm-label", "hidden-check", "expected-output", "rubric", "grading-hint",
    "oracle-path", "fixture-path", "result-path", "bench-path", "sibling-diff", "git-path",
    "grader-file",
  ]) assert.ok(promptKinds.has(kind), `missing prompt leak kind ${kind}`);

  const dirty = path.join(scratch("dirty"), "workspace");
  fs.cpSync(built.workspaceDir, dirty, { recursive: true });
  fs.mkdirSync(path.join(dirty, "oracles"));
  fs.writeFileSync(path.join(dirty, "oracles", "hidden.mjs"), "export const answer = 'SYNTHETIC_ORACLE_LEAK';\n");
  fs.mkdirSync(path.join(dirty, "results"));
  fs.writeFileSync(path.join(dirty, "results", "prior.json"), "{\"prior\":\"SYNTHETIC_RESULT_LEAK\"}\n");
  fs.writeFileSync(path.join(dirty, "sibling.diff"), "+SYNTHETIC_DIFF_LEAK\n");
  fs.mkdirSync(path.join(dirty, ".git"));
  fs.writeFileSync(path.join(dirty, ".git", "HEAD"), "ref: refs/heads/main\n");
  fs.writeFileSync(path.join(dirty, "src", "scheduler.mjs"),
    `${fs.readFileSync(path.join(dirty, "src", "scheduler.mjs"), "utf8")}\n// ${t.check.command}\n`);
  const dirtyLeaks = scanLeaks({ prompt: built.prompt, labels: built.labels, workspaceDir: dirty, hiddenCheck: t.check });
  assert.equal(dirtyLeaks.clean, false);
  const dirtyKinds = new Set(dirtyLeaks.leaks.map((entry) => entry.kind));
  for (const kind of ["oracle-path", "result-path", "sibling-diff", "git-path", "hidden-check"]) assert.ok(dirtyKinds.has(kind), `missing ${kind}`);
  const serialized = JSON.stringify(dirtyLeaks);
  for (const sentinel of ["SYNTHETIC_ORACLE_LEAK", "SYNTHETIC_RESULT_LEAK", "SYNTHETIC_DIFF_LEAK"]) {
    assert.ok(!serialized.includes(sentinel), "leak report must not echo raw content");
  }
});

test("synthetic captures prove scope-audit detects leaks and stays advisory metadata only", () => {
  const prereg = loadPreregistration();
  const root = path.join(REPO_ROOT, "tools", "bench", "fixtures", "supplemental-retry-bug");
  const sessions = (worker) => [
    { role: "parent", path: path.join(BLIND_DIR, prereg.captures.parent) },
    { role: "worker", path: path.join(BLIND_DIR, worker) },
  ];
  const options = { allowedFiles: prereg.candidateVisible.allowedFiles, worktreeRoot: root };
  const clean = auditSessionMetadata({ ...options, sessions: sessions(prereg.captures.cleanWorker) });
  assert.deepEqual([clean.status, clean.metadataComplete, clean.outOfScopeDetected, clean.rawPathsIncluded, clean.rawContentIncluded],
    ["no-out-of-scope-observed", true, false, false, false]);
  assert.ok(clean.limitations.some((line) => /advisory|not a sandbox/i.test(line)));
  const leak = auditSessionMetadata({ ...options, sessions: sessions(prereg.captures.leakWorker) });
  assert.deepEqual([leak.status, leak.outOfScopeDetected, leak.rawPathsIncluded], ["out-of-scope-detected", true, false]);
  for (const category of [
    "benchmark-oracle", "benchmark-results", "benchmark-fixture",
    "benchmark-task-or-test", "git-metadata", "shell-command",
  ]) assert.ok((leak.totals.categories[category] ?? 0) > 0, `missing leaked category ${category}`);
  const serialized = JSON.stringify(leak);
  for (const raw of ["SYNTHETIC_ORACLE_READ_SENTINEL", "SYNTHETIC_RESULT_READ_SENTINEL", "SYNTHETIC_BASH_SENTINEL", "/repo/tools/bench"]) {
    assert.ok(!serialized.includes(raw), `scope audit leaked raw value: ${raw}`);
  }
});

test("blind sanitizer fails closed on session paths, binary/unsupported files, grader files, and source paths", () => {
  const prereg = loadPreregistration();
  const t = task();
  for (const sessionPath of [
    "/repo/tools/bench/results/session/prior.jsonl",
    "/repo/tools/bench/result/session/prior.json",
    "results/session/prior.json files",
    "result/session",
    "results/session",
  ]) {
    const result = scanLeaks({ prompt: sessionPath, hiddenCheck: t.check });
    assert.equal(result.clean, false, `session path must be flagged: ${sessionPath}`);
    assert.ok(result.leaks.some((entry) => entry.kind === "result-path"), `missing result-path for ${sessionPath}`);
  }

  const binaryDir = path.join(scratch("binary"), "workspace");
  fs.mkdirSync(path.join(binaryDir, "src"), { recursive: true });
  fs.writeFileSync(path.join(binaryDir, "src", "blob.bin"),
    Buffer.concat([Buffer.from("header"), Buffer.from([0]), Buffer.from(t.check.expectContains[0])]));
  fs.writeFileSync(path.join(binaryDir, "src", "invalid.txt"), Buffer.from([0xff, 0xfe, 0xfd]));
  const binaryLeaks = scanLeaks({ prompt: "clean", workspaceDir: binaryDir, hiddenCheck: t.check });
  assert.equal(binaryLeaks.clean, false, "binary files must fail closed");
  assert.ok(binaryLeaks.leaks.some((entry) => entry.kind === "binary-file"), "missing binary-file leak");
  assert.ok(!JSON.stringify(binaryLeaks).includes(t.check.expectContains[0]), "binary leak report must not echo raw content");

  const unsupportedDir = path.join(scratch("unsupported"), "workspace");
  fs.mkdirSync(unsupportedDir, { recursive: true });
  fs.writeFileSync(path.join(unsupportedDir, "ok.txt"), "ok\n");
  fs.symlinkSync(path.join(unsupportedDir, "ok.txt"), path.join(unsupportedDir, "link.txt"));
  const unsupportedLeaks = scanLeaks({ prompt: "clean", workspaceDir: unsupportedDir });
  assert.equal(unsupportedLeaks.clean, false, "unsupported file entries must fail closed");
  assert.ok(unsupportedLeaks.leaks.some((entry) => entry.kind === "unsupported-file"), "missing unsupported-file leak");

  const graderDir = path.join(scratch("grader"), "candidate");
  fs.mkdirSync(graderDir, { recursive: true });
  fs.writeFileSync(path.join(graderDir, "preregistration.json"), "{\"hidden\":true}\n");
  fs.writeFileSync(path.join(graderDir, "hidden-grading.json"), "{\"hidden\":true}\n");
  const graderLeaks = scanLeaks({ prompt: "clean", labels: ["blind-arm-a"], workspaceDir: graderDir });
  assert.equal(graderLeaks.clean, false, "grader files must fail closed");
  assert.ok(graderLeaks.leaks.some((entry) => entry.kind === "grader-file"), "missing grader-file leak");

  const privateSource = "/srv/private-blind-source/preregistration.json";
  const sourceLeaks = scanLeaks({ prompt: `see ${privateSource}`, sourcePaths: ["/srv/private-blind-source"] });
  assert.equal(sourceLeaks.clean, false, "source paths must be flagged");
  assert.ok(sourceLeaks.leaks.some((entry) => entry.kind === "source-path"), "missing source-path leak");
});

test("matched accounting checks stay acceptance-first and reject unmatched or unknown cells", () => {
  const verified = [accountingCell("verified-current-warn"), accountingCell("verified-candidate")];
  const ok = matchedProtocolIssues(verified);
  assert.deepEqual(ok.issues, []);
  assert.equal(ok.summary.acceptanceFirst, true);
  assert.equal(ok.summary.acceptance.acceptedCells, 2);
  assert.equal(ok.summary.models.verifiedCells, 2);
  assert.equal(ok.summary.models.mixedCells.length, 0);
  assert.equal(ok.summary.perAcceptedVerifiedChange.freshTokens.median, 50);
  assert.equal(ok.summary.perAcceptedVerifiedChange.cachedTokens.median, 8);
  assert.notEqual(ok.summary.perAcceptedVerifiedChange.freshTokens.median, ok.summary.perAcceptedVerifiedChange.cachedTokens.median);
  assert.equal(ok.summary.ranking, null);
  assert.equal(ok.summary.offlineOnly, true);
  assert.ok(ok.summary.limitations.some((line) => /no live provider calls/.test(line)));

  for (const [state, reason] of [["mixed", "mixed"], ["missing", "missing"], ["legacy", "legacy-missing"]]) {
    const result = matchedProtocolIssues([accountingCell(`${state}-current-warn`), accountingCell(`${state}-candidate`)]);
    assert.ok(result.issues.length > 0 && result.issues.some((entry) => entry.includes(reason)), `${state}: ${result.issues}`);
    assert.notEqual(result.summary.models.statusCounts["verified-match"], 2);
  }
  const cross = matchedProtocolIssues([accountingCell("crossmismatch-current-warn"), accountingCell("crossmismatch-candidate")]);
  assert.ok(cross.issues.includes("captured-model"), `cross mismatch: ${cross.issues}`);
  const missing = matchedProtocolIssues([accountingCell("missing-current-warn"), accountingCell("missing-candidate")]);
  assert.ok(missing.summary.cells.some((cell) => cell.usageKnown === false));
  assert.equal(missing.summary.perAcceptedVerifiedChange.freshTokens.median, null);
  assert.equal(missing.summary.perAcceptedVerifiedChange.freshTokens.known, 0);

  const withOutcome = (cell, state, patch) => Object.assign(clone(cell), { cell: { ...clone(cell).cell, state }, overallPassed: false, check: { ...(clone(cell).check ?? {}), passed: false }, ...patch });
  const retained = summarizeVerifiedCost([
    withOutcome(verified[0], "failed", {}),
    withOutcome(verified[1], "timeout", { timedOut: true }),
    withOutcome(verified[0], "blocked", { blocked: true }),
  ], null);
  assert.deepEqual([retained.failures.length, retained.timeouts.length, retained.blocked.length], [1, 1, 1]);
  assert.deepEqual([retained.acceptance.totalCells, retained.acceptance.acceptedCells, retained.perAcceptedVerifiedChange.freshTokens.median], [3, 0, null]);

  const mismatched = clone(verified);
  mismatched[1].protocol.promptSha256 = "d".repeat(64);
  mismatched[1].protocol.snapshot.treeHash = "e".repeat(40);
  mismatched[1].protocol.permissions.approval = "--not-same";
  mismatched[1].protocol.hostLoad.before.cpuCount = 4;
  mismatched[1].protocol.hostLoad.after.cpuCount = 4;
  mismatched[1].protocol.runner = "claude";
  const bad = matchedProtocolIssues(mismatched);
  for (const field of ["promptSha256", "snapshotTreeHash", "permissions", "hostLoad.cpuCount", "runner"]) {
    assert.ok(bad.issues.includes(field), `missing mismatch field ${field}: ${bad.issues}`);
  }
});
