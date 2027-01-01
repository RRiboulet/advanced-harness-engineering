// Offline integration tests for benchctl-01 capture/replay wiring and
// benchctl-09 skills-only arm selection/report/eligibility.
//
// All fixtures are disposable temp directories or a temporary checkout copy.
// No provider/network calls, credentials, real results or real ledgers are used.
// Raw synthetic capture bytes stay in memory and temporary replay worktrees are
// removed by the module under test.

import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { after, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { authorizationCellKey, authorizationLedgerPaths, parseAuthorizationRecord, validateAuthorizationPlan } from "./lib/authorization.mjs";
import { candidateBindingsDigest, readCaptureEvidence } from "./lib/candidate-replay.mjs";
import {
  GRADER_CASE_REPORT_PROTOCOL,
  freezeCaseManifest,
} from "./lib/case-results.mjs";
import {
  EVIDENCE_ENVELOPE_VERSION,
  candidateBindingsFromIdentity,
  createEvidenceEnvelope,
  evidenceProtocolCompatibility,
  projectCaseResults,
  readEvidenceEnvelope,
} from "./lib/evidence-envelope.mjs";
import {
  SKILLS_ONLY_ARM,
  SKILLS_ONLY_MANIFEST_FILENAME,
  buildSkillsOnlyEvidence,
  computeSkillContentDigest,
  loadFrozenSkillsManifest,
  readSkillsOnlyEvidence,
  verifyMatchedVanillaSkillsOnlyPair,
} from "./lib/skills-only.mjs";
import { inspectIsolationAvailability } from "./lib/isolation.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "../..");
const MODEL = "fixture/model";
const MODEL_DIR = encodeURIComponent(MODEL);
const SENTINEL_SKILL = "SENTINEL_SKILL_BODY_4e7a9c2d1b8f6035";
const SENTINEL_SOURCE = "SENTINEL_RAW_SOURCE_5f8e2a1c9d704b36";
const SENTINEL_SECTION = "SENTINEL_SECTION_RAW_6a9d3b2e8c1f7045";
const SENTINEL_PATH = `sensitive-path-${crypto.randomUUID()}`;

const SCRATCH = [];
const CLEANUPS = [];
after(() => {
  for (const cleanup of CLEANUPS) {
    try { cleanup(); } catch { /* best effort */ }
  }
  for (const dir of SCRATCH) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
});

function sha256(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function scratch(prefix, base = os.tmpdir()) {
  const dir = fs.mkdtempSync(path.join(base, `bench-evidence-${prefix}-`));
  SCRATCH.push(dir);
  return dir;
}

function isolatedEnv(extra = {}) {
  const blocked = new Set([
    "PI_CODING_AGENT_DIR",
    "PI_ORCHESTRATOR_DELEGATION_CONFIG",
    "PI_ORCHESTRATOR_DELEGATION",
    "PI_SUBAGENT_PROVIDER",
    "PI_SUBAGENT_MODEL",
    "PI_MODEL",
    "PI_HARNESS_ADAPTIVE",
    "PI_AGENT_ROOT",
    "PI_AGENT_BASE",
    "BENCH_CASE_RESULTS_FILE",
  ]);
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith("GIT_") && !blocked.has(key)) env[key] = value;
  }
  return {
    ...env,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_SYSTEM: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
    GIT_AUTHOR_NAME: "evidence integration test",
    GIT_AUTHOR_EMAIL: "bench-evidence@example.invalid",
    GIT_COMMITTER_NAME: "evidence integration test",
    GIT_COMMITTER_EMAIL: "bench-evidence@example.invalid",
    ...extra,
  };
}

const ENV = isolatedEnv();

function git(cwd, ...args) {
  const res = spawnSync("git", args, { cwd, encoding: "utf8", env: ENV });
  assert.equal(res.status, 0, `git ${args.join(" ")} failed: ${res.stderr}`);
  return res.stdout.trim();
}

function cleanRepo(label = "repo") {
  const dir = scratch(label);
  git(dir, "init", "-q");
  fs.writeFileSync(path.join(dir, "README.md"), "# fixture\n");
  fs.writeFileSync(path.join(dir, "src.mjs"), 'export const value = 1;\n');
  git(dir, "add", "README.md", "src.mjs");
  git(dir, "commit", "-q", "-m", "fixture");
  return dir;
}

function writeAuthRecord(root, record) {
  const file = path.join(
    root,
    "docs",
    "specs",
    "tickets",
    "2026-12-28-wave-1-foundations-09-record-authorized-vanilla-bench.md",
  );
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    `# fixture authorization\n\n\`\`\`json bench-authorization\n${JSON.stringify(record, null, 2)}\n\`\`\`\n`,
  );
}

function authRecord({ tasksDir, resultsRoot, arms = ["vanilla"], tasks, models = [MODEL] }) {
  return {
    version: 1,
    id: `evidence-auth-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
    status: "active",
    scope: { runner: "pi", tasksDir, resultsRoot },
    recordedAt: new Date(Date.now() - 60_000).toISOString(),
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    arms,
    models,
    tasks,
    maxCells: 100,
    conditions: {
      acceptanceFirst: true,
      allArmsPerTaskBeforeNext: true,
      noDefaultPromotion: true,
      noRetries: true,
      noSubstitutions: true,
      oneRunPerCell: true,
      stopOnUnknownUsage: true,
      stopOnWrongModel: true,
    },
    budget: { unit: "tokens", softTargetTokens: 1_000_000_000, perCellReservationTokens: 1 },
  };
}

function createCheckout() {
  const root = scratch("checkout");
  const clone = spawnSync("git", ["clone", "-q", "--no-checkout", "--shared", REPO_ROOT, root], {
    encoding: "utf8",
    env: ENV,
  });
  assert.equal(clone.status, 0, `clone failed: ${clone.stderr}`);
  const resultsSource = path.join(REPO_ROOT, "tools", "bench", "results");
  fs.cpSync(path.join(REPO_ROOT, "tools", "bench"), path.join(root, "tools", "bench"), {
    recursive: true,
    filter: (src) => src !== resultsSource && !src.startsWith(`${resultsSource}${path.sep}`),
  });
  fs.mkdirSync(path.join(root, "tools", "bench", "results"), { recursive: true });
  fs.mkdirSync(path.join(root, "bin"), { recursive: true });
  fs.cpSync(path.join(REPO_ROOT, "bin", "pi-agent-dir"), path.join(root, "bin", "pi-agent-dir"));
  fs.mkdirSync(path.join(root, ".pi"), { recursive: true });
  fs.cpSync(path.join(REPO_ROOT, ".pi", "extensions"), path.join(root, ".pi", "extensions"), { recursive: true });
  return { root, cli: path.join(root, "tools", "bench", "run.mjs") };
}

function stubPiEnv(handlerBody = "") {
  const binDir = scratch("stub-bin");
  const agentDir = scratch("stub-agent");
  fs.writeFileSync(path.join(binDir, "package.json"), '{"type":"commonjs"}\n');
  const piPath = path.join(binDir, "pi");
  const script = `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
${handlerBody}
const sIdx = process.argv.indexOf("--session-dir");
const sessionDir = sIdx !== -1 ? process.argv[sIdx + 1] : null;
const mIdx = process.argv.indexOf("--model");
const rawModel = mIdx !== -1 ? process.argv[mIdx + 1] : "fast-model";
const slash = rawModel.indexOf("/");
const provider = slash > 0 ? rawModel.slice(0, slash) : "stub";
const modelId = slash > 0 ? rawModel.slice(slash + 1) : rawModel;
if (sessionDir) {
  fs.mkdirSync(sessionDir, { recursive: true });
  const parentId = "evidence-parent-1";
  fs.writeFileSync(
    path.join(sessionDir, "2026-01-01T00-00-00-000Z_" + parentId + ".jsonl"),
    [
      JSON.stringify({ type: "session", id: parentId }),
      JSON.stringify({ type: "model_change", id: "evidence-mc-1", provider, modelId }),
      JSON.stringify({ type: "message", id: "evidence-w-1", message: { role: "assistant", provider, model: modelId, content: [], usage: { input: 40, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 42, cost: { total: 0.001 } } } }),
    ].join("\\n") + "\\n",
  );
}
console.log(JSON.stringify({ type: "agent_start" }));
console.log(JSON.stringify({
  type: "message_end",
  message: {
    role: "assistant",
    provider,
    model: modelId,
    content: [{ type: "text", text: "stub-ok" }],
    usage: { totalTokens: 42, cost: { total: 0.001 } },
  },
}));
console.log(JSON.stringify({ type: "turn_end", message: { role: "assistant" }, toolResults: [] }));
console.log(JSON.stringify({ type: "agent_settled", aborted: false }));
`;
  fs.writeFileSync(piPath, script);
  fs.chmodSync(piPath, 0o755);
  return { ...ENV, PI_CODING_AGENT_DIR: agentDir, PATH: `${binDir}${path.delimiter}${ENV.PATH}` };
}

function writeTask(tasksDir, task) {
  fs.mkdirSync(tasksDir, { recursive: true });
  fs.writeFileSync(path.join(tasksDir, `${task.id}.json`), `${JSON.stringify(task, null, 2)}\n`);
}

function programmaticCaptureLauncher(checkout, args) {
  const launcherDir = scratch("capture-launcher");
  const launcher = path.join(launcherDir, "run-with-trusted-offline-capture.mjs");
  const runUrl = pathToFileURL(checkout.cli).href;
  const replayUrl = pathToFileURL(
    path.join(checkout.root, "tools", "bench", "lib", "candidate-replay.mjs"),
  ).href;
  fs.writeFileSync(
    launcher,
    `import { runBenchmark } from ${JSON.stringify(runUrl)};
import * as capture from ${JSON.stringify(replayUrl)};
const args = ${JSON.stringify(args)};
const captureDependency = {
  captureCandidateArtifact: (options) => capture.captureCandidateArtifact({ ...options, allowRawCapture: true }),
  finalizeCandidateArtifact: capture.finalizeCandidateArtifact,
  replayCandidateArtifact: capture.replayCandidateArtifact,
};
try {
  await runBenchmark(args, { captureDependency });
} catch (err) {
  console.error(\`bench: \${err instanceof Error ? err.message : String(err)}\`);
  process.exitCode = 1;
}
`,
  );
  return launcher;
}

function spawnProgrammaticCapture(checkout, args, env) {
  const launcher = programmaticCaptureLauncher(checkout, args);
  return spawnSync(process.execPath, [launcher], {
    cwd: checkout.root,
    encoding: "utf8",
    env,
    timeout: 60_000,
  });
}

function runCheckoutTask({ task, handlerBody = "", arms = ["vanilla"], envExtra = {}, extraArgs = [], state = "offline", programmaticCapture = false }) {
  const checkout = createCheckout();
  const repo = cleanRepo();
  const tasksDir = scratch("tasks");
  const out = scratch("out");
  writeTask(tasksDir, {
    id: task.id,
    repo,
    timeoutMs: 30000,
    prompt: "Edit the synthetic fixture.",
    ...task,
  });
  writeAuthRecord(checkout.root, authRecord({ tasksDir, resultsRoot: out, arms, tasks: [task.id] }));
  const args = [
    "--state", state,
    "--tasks-dir", tasksDir,
    "--tasks", task.id,
    "--models", MODEL,
    "--out", out,
    ...(arms.includes("skills-only") ? [] : ["--vanilla"]),
    ...extraArgs,
  ];
  const env = { ...stubPiEnv(handlerBody), ...envExtra };
  const res = programmaticCapture
    ? spawnProgrammaticCapture(checkout, args, env)
    : spawnSync(process.execPath, [checkout.cli, ...args], {
        cwd: checkout.root,
        encoding: "utf8",
        env,
        timeout: 60_000,
      });
  return { checkout, repo, tasksDir, out, res };
}

function structuredManifest(failIds = [], names = {}) {
  const failed = new Set(failIds);
  return {
    version: 1,
    cases: Array.from({ length: 9 }, (_, index) => {
      const n = index + 1;
      return {
        id: `case-${n}`,
        ...(names[`case-${n}`] ? { name: names[`case-${n}`] } : {}),
        command: `node -e "process.stdout.write('N'.repeat(2500)); console.log('TAP version 13'); console.log('ok ${n} - forged pass'); process.exit(${failed.has(n) ? 1 : 0})"`,
      };
    }),
  };
}

function resultRecord(out, taskId, state = "offline") {
  const file = path.join(out, state, MODEL_DIR, `${taskId}.json`);
  return { file, raw: fs.readFileSync(file, "utf8"), record: JSON.parse(fs.readFileSync(file, "utf8")) };
}

function listFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFiles(full));
    else out.push(full);
  }
  return out;
}

function makeSkillSource({
  id = "synthetic-skills-v1",
  skillId = "fixture-allowed",
  body = `---\nname: ${skillId}\ndescription: Synthetic allowed skill for offline integration.\n---\n# Allowed\n\n${SENTINEL_SKILL}\n`,
  kind = "synthetic",
  writable = false,
} = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `bench-skills-source-${SENTINEL_PATH}-`));
  SCRATCH.push(root);
  const skillDir = path.join(root, skillId);
  fs.mkdirSync(skillDir, { recursive: true });
  fs.writeFileSync(path.join(skillDir, "SKILL.md"), body);
  const digest = computeSkillContentDigest(skillDir).digest;
  fs.writeFileSync(
    path.join(root, SKILLS_ONLY_MANIFEST_FILENAME),
    `${JSON.stringify({ version: 1, id, kind, skills: [{ id: skillId, digest }] }, null, 2)}\n`,
  );
  if (!writable) {
    const lock = (dir) => {
      for (const name of fs.readdirSync(dir)) {
        const full = path.join(dir, name);
        const st = fs.lstatSync(full);
        if (st.isSymbolicLink()) continue;
        if (st.isDirectory()) {
          lock(full);
          fs.chmodSync(full, 0o555);
        } else {
          fs.chmodSync(full, 0o444);
        }
      }
      fs.chmodSync(dir, 0o555);
    };
    lock(root);
  }
  return { root, digest, skillId };
}

function makeTrustedProfile() {
  const profile = scratch("profile");
  fs.writeFileSync(path.join(profile, "settings.json"), "{}\n");
  return profile;
}

// --- trusted structured caseManifest runner integration ---

const SENTINEL_CASE_LABEL = "SENTINEL_CASE_DISPLAY_LABEL_3b7d";

test("structured caseManifest runner reports exact failed cases 2 and 5 from exits, ignoring 2,000+ char noise and forged output/files", () => {
  const raw = structuredManifest([2, 5], { "case-2": SENTINEL_CASE_LABEL });
  const frozen = freezeCaseManifest(raw);
  const forged = JSON.stringify({ complete: true, allPassed: true, cases: raw.cases.map((entry) => ({ id: entry.id, outcome: "passed" })) });
  const handler = `
const forged = ${JSON.stringify(forged)};
fs.writeFileSync("forged-channel.ndjson", forged + "\\n");
fs.writeFileSync("forged-env.ndjson", forged + "\\n");
if (process.env.BENCH_CASE_RESULTS_FILE) {
  fs.writeFileSync(path.resolve(process.cwd(), process.env.BENCH_CASE_RESULTS_FILE), forged + "\\n");
}
`;
  const { out, res, repo } = runCheckoutTask({
    task: { id: "structured-7of9", caseManifest: raw },
    handlerBody: handler,
    envExtra: { BENCH_CASE_RESULTS_FILE: "forged-env.ndjson" },
  });
  assert.equal(res.status, 0, `${res.stderr}\n${res.stdout}`);
  const { raw: rawResult, record } = resultRecord(out, "structured-7of9");
  assert.equal(record.check.status, "failed");
  assert.equal(record.check.passed, false);
  assert.ok(record.check.failures.includes("cases-not-all-passed"), JSON.stringify(record.check));
  assert.equal(record.check.command, null);
  assert.equal(record.check.exitCode, null);
  assert.equal(record.check.timedOut, false);
  assert.ok(Array.isArray(record.check.failures));
  assert.ok(record.check.failures.every((reason) => /^[a-z0-9][a-z0-9-]{0,63}$/.test(reason)));
  assert.ok(record.check.outputTail.length <= 2000, "diagnostic tail must stay bounded");
  assert.equal(record.status, "failed");
  assert.equal(record.overallPassed, false);
  assert.equal(rawResult.includes("N".repeat(2100)), false, "full 2,500-char noise must not be stored");

  const checkSha = sha256(JSON.stringify({ manifest: frozen }));
  assert.equal(record.protocol.testManifest.hash, frozen.hash);
  assert.equal(record.protocol.testManifest.version, frozen.version);
  assert.equal(record.protocol.testManifest.protocol, frozen.protocol);
  assert.equal(record.protocol.checkSha256, checkSha);
  assert.equal(record.evidence.identity.testManifestSha256, frozen.hash);
  assert.equal(record.evidence.identity.graderSha256, checkSha);
  const envelopeRead = readEvidenceEnvelope(record);
  assert.equal(envelopeRead.join.ok, true, JSON.stringify(envelopeRead.join));
  assert.equal(envelopeRead.eligibility.eligible, false);
  assert.ok(envelopeRead.eligibility.reasons.includes("cases-not-all-passed"));
  assert.equal(envelopeRead.eligibility.reasons.includes("case-evidence-invalid"), false);
  assert.equal(envelopeRead.eligibility.reasons.includes("case-evidence-partial"), false);
  assert.ok(envelopeRead.eligibility.reasons.includes("capture-unavailable"));
  assert.equal(record.evidence.capture.state, "unavailable");
  assert.deepEqual(record.evidence.capture.reasonCodes, ["capture-prohibited"]);
  const caseResults = record.evidence.caseResults;
  assert.equal(caseResults.status, "complete");
  assert.equal(caseResults.protocol, GRADER_CASE_REPORT_PROTOCOL);
  assert.equal(caseResults.manifest.hash, frozen.hash);
  assert.equal(caseResults.complete, true);
  assert.equal(caseResults.allPassed, false);
  assert.deepEqual(caseResults.counts, { total: 9, passed: 7, failed: 2, skipped: 0, todo: 0, cancelled: 0, missing: 0 });
  assert.deepEqual(caseResults.cases.map((entry) => entry.id), frozen.cases.map((entry) => entry.id));
  assert.deepEqual(caseResults.cases.filter((entry) => entry.outcome === "failed").map((entry) => entry.id), ["case-2", "case-5"]);
  const projected = projectCaseResults(record, { manifest: frozen });
  assert.deepEqual(projected.cases.filter((entry) => entry.outcome === "failed").map((entry) => entry.id), ["case-2", "case-5"]);
  assert.equal(projected.cases.find((entry) => entry.id === "case-2").displayName, SENTINEL_CASE_LABEL);
  const evidenceJson = JSON.stringify(record.evidence);
  for (const forbidden of [SENTINEL_CASE_LABEL, "node -e", "forged-channel", "TAP version", repo, out]) {
    assert.equal(evidenceJson.includes(forbidden), false, `evidence leaked ${forbidden}`);
  }
  assert.equal(fs.readFileSync(path.join(repo, "forged-channel.ndjson"), "utf8"), `${forged}\n`);
  assert.equal(fs.readFileSync(path.join(repo, "forged-env.ndjson"), "utf8"), `${forged}\n`);
  assert.deepEqual(fs.readdirSync(repo).filter((name) => name.startsWith(".bench-grader")), []);
});

test("structured caseManifest runner distinguishes an alternate 7/9 pair and accepts a valid 9/9 pass", () => {
  const alternate = structuredManifest([1, 9]);
  const alt = runCheckoutTask({ task: { id: "structured-alt", caseManifest: alternate } });
  assert.equal(alt.res.status, 0, `${alt.res.stderr}\n${alt.res.stdout}`);
  const altRecord = resultRecord(alt.out, "structured-alt").record;
  assert.equal(altRecord.check.passed, false);
  assert.equal(altRecord.evidence.caseResults.status, "complete");
  assert.deepEqual(altRecord.evidence.caseResults.cases.filter((entry) => entry.outcome === "failed").map((entry) => entry.id), ["case-1", "case-9"]);
  assert.equal(altRecord.evidence.caseResults.counts.passed, 7);
  assert.equal(altRecord.evidence.caseResults.counts.failed, 2);
  assert.ok(readEvidenceEnvelope(altRecord).eligibility.reasons.includes("cases-not-all-passed"));

  const passing = structuredManifest([]);
  const good = runCheckoutTask({ task: { id: "structured-9of9", caseManifest: passing } });
  assert.equal(good.res.status, 0, `${good.res.stderr}\n${good.res.stdout}`);
  const goodRecord = resultRecord(good.out, "structured-9of9").record;
  assert.equal(goodRecord.check.status, "passed");
  assert.equal(goodRecord.check.passed, true);
  assert.deepEqual(goodRecord.check.failures, []);
  assert.equal(goodRecord.status, "accepted");
  assert.equal(goodRecord.overallPassed, true);
  assert.equal(goodRecord.evidence.caseResults.status, "complete");
  assert.equal(goodRecord.evidence.caseResults.allPassed, true);
  assert.equal(goodRecord.evidence.caseResults.counts.passed, 9);
  assert.equal(goodRecord.evidence.caseResults.counts.failed, 0);
  const goodRead = readEvidenceEnvelope(goodRecord);
  assert.equal(goodRead.eligibility.eligible, false, "live capture is prohibited by default, so verifiedWin is always false");
  assert.ok(goodRead.eligibility.reasons.includes("capture-prohibited"));
  assert.equal(goodRead.outcomes.grader.passed, true);
  assert.equal(goodRead.outcomes.evidence.status, "complete");
});

test("structured recheck preserves trusted evidence and refuses incompatible historical rewrites", () => {
  const markerDir = scratch("recheck-marker");
  const marker = path.join(markerDir, "spawned");
  const raw = structuredManifest([2, 5]);
  const { checkout, tasksDir, out, res } = runCheckoutTask({
    task: { id: "structured-recheck", caseManifest: raw },
    handlerBody: `fs.writeFileSync(${JSON.stringify(marker)}, "spawned");`,
  });
  assert.equal(res.status, 0, `${res.stderr}\n${res.stdout}`);
  assert.equal(fs.existsSync(marker), true);
  fs.rmSync(marker, { force: true });
  const taskFile = path.join(tasksDir, "structured-recheck.json");
  const originalTaskText = fs.readFileSync(taskFile, "utf8");
  const first = resultRecord(out, "structured-recheck");
  const env = stubPiEnv(`fs.writeFileSync(${JSON.stringify(marker)}, "spawned");`);
  const recheckArgs = [
    "--state", "offline",
    "--tasks-dir", tasksDir,
    "--tasks", "structured-recheck",
    "--models", MODEL,
    "--out", out,
    "--vanilla",
    "--recheck",
  ];
  const rechecked = runCheckoutCli(checkout, recheckArgs, env);
  assert.equal(rechecked.status, 0, `${rechecked.stderr}\n${rechecked.stdout}`);
  assert.equal(fs.existsSync(marker), false, "recheck must not spawn the model runner");
  const second = resultRecord(out, "structured-recheck");
  assert.equal(second.record.check.passed, false);
  assert.deepEqual(second.record.evidence.caseResults.cases.filter((entry) => entry.outcome === "failed").map((entry) => entry.id), ["case-2", "case-5"]);
  assert.deepEqual(second.record.evidence.identity, first.record.evidence.identity);
  assert.equal(second.record.protocol.checkSha256, first.record.protocol.checkSha256);
  assert.equal(second.record.protocol.testManifest.hash, freezeCaseManifest(raw).hash);
  assert.equal(readEvidenceEnvelope(second.record).join.ok, true);

  // An incompatible manifest change must fail closed without rewriting the stored result.
  const changedTask = JSON.parse(originalTaskText);
  changedTask.caseManifest.version = 2;
  fs.writeFileSync(taskFile, `${JSON.stringify(changedTask, null, 2)}\n`);
  const beforeIncompatible = fs.readFileSync(second.file, "utf8");
  const incompatible = runCheckoutCli(checkout, recheckArgs, env);
  assert.notEqual(incompatible.status, 0);
  assert.match(incompatible.stderr, /incompatible --recheck/i);
  assert.match(incompatible.stderr, /historical evidence is preserved/i);
  assert.equal(fs.readFileSync(second.file, "utf8"), beforeIncompatible, "incompatible recheck must not rewrite stored evidence");
  assert.equal(fs.existsSync(marker), false);

  // An unsupported evidence version is also preserved fail-closed.
  fs.writeFileSync(taskFile, originalTaskText);
  const unsupportedRecord = JSON.parse(beforeIncompatible);
  unsupportedRecord.evidence.version = 99;
  const unsupportedRaw = `${JSON.stringify(unsupportedRecord, null, 2)}\n`;
  fs.writeFileSync(second.file, unsupportedRaw);
  const unsupported = runCheckoutCli(checkout, recheckArgs, env);
  assert.notEqual(unsupported.status, 0);
  assert.match(unsupported.stderr, /incompatible --recheck/i);
  assert.equal(fs.readFileSync(second.file, "utf8"), unsupportedRaw, "unsupported evidence must not be rewritten");
});

test("run.mjs has no candidate-writable grader result channel integration", () => {
  const source = fs.readFileSync(path.join(REPO_ROOT, "tools", "bench", "run.mjs"), "utf8");
  for (const token of [
    "createGraderResultChannel",
    "readGraderResultFile",
    "evaluateCaseReport",
    "BENCH_CASE_RESULTS_FILE",
    "channel.wrap",
    "channel.cleanup",
  ]) {
    assert.equal(source.includes(token), false, `run.mjs still references ${token}`);
  }
});

// --- capture/replay runner lifecycle ---

test("runner wires in-memory capture/replay to result evidence without serializing raw artifacts", () => {
  const trigger = "api_key=SYNTHETIC_CAPTURE_TRIGGER_91c7";
  const handler = `
fs.writeFileSync("src.mjs", ${JSON.stringify(`export const value = 2;\nexport const trigger = "${trigger}";\n${SENTINEL_SOURCE}\n`)});
fs.writeFileSync("new.txt", "created-by-stub");
`;
  const { out, res, repo } = runCheckoutTask({
    task: { id: "capture-ok", check: { command: "test -f new.txt", expectExit: 0 } },
    handlerBody: handler,
    programmaticCapture: true,
  });
  assert.equal(res.status, 0, `${res.stderr}\n${res.stdout}`);
  const resultPath = path.join(out, "offline", MODEL_DIR, "capture-ok.json");
  const rawResult = fs.readFileSync(resultPath, "utf8");
  const record = JSON.parse(rawResult);
  const capture = record.evidence?.capture;
  assert.equal(record.evidence.version, EVIDENCE_ENVELOPE_VERSION);
  assert.equal(capture?.captureVersion, 1);
  assert.equal(capture.state, "replayable");
  assert.equal(capture.replayable, true);
  assert.match(capture.opaqueRef, /^candidate-capture:[0-9a-f]{64}$/);
  assert.match(capture.bindingsDigest, /^[0-9a-f]{64}$/);
  assert.equal(capture.candidateDigest, capture.postCheckDigest);
  assert.equal(typeof capture.counts.files, "number");
  assert.equal(readCaptureEvidence(capture).eligible, true);
  const envelopeRead = readEvidenceEnvelope(record);
  assert.equal(envelopeRead.eligibility.eligible, true, JSON.stringify(envelopeRead.eligibility));
  assert.deepEqual(envelopeRead.capture.reasons, []);
  assert.deepEqual(envelopeRead.outcomes.capture.reasons, []);
  // Sanitized capture fields only: no raw source/sentinel/path/artifact entries.
  for (const forbidden of [trigger, SENTINEL_SOURCE, '"entries"', '"content"']) {
    assert.equal(rawResult.includes(forbidden), false, `result leaked ${forbidden}`);
  }
  const evidenceJson = JSON.stringify(record.evidence);
  for (const forbidden of [repo, out, trigger, SENTINEL_SOURCE]) {
    assert.equal(evidenceJson.includes(forbidden), false, `evidence leaked ${forbidden}`);
  }
  assert.equal(Object.hasOwn(capture, "entries"), false);
  assert.equal(Object.hasOwn(capture, "artifact"), false);
  // No raw artifact file serialized under result/out or left as a temp worktree.
  for (const file of listFiles(out)) {
    if (file === resultPath) continue;
    const text = fs.readFileSync(file, "utf8");
    assert.equal(text.includes(trigger), false, `raw bytes persisted in ${file}`);
    assert.equal(text.includes(SENTINEL_SOURCE), false, `raw sentinel persisted in ${file}`);
  }
  const worktrees = git(repo, "worktree", "list", "--porcelain")
    .split("\n")
    .filter((line) => line.startsWith("worktree "));
  assert.ok(worktrees.length <= 1, "disposable replay worktree must be cleaned");
});

test("live runner capture is explicitly prohibited by default, preserves legacy outcome, and never stops ordinary measured failure", () => {
  const checkout = createCheckout();
  const repo = cleanRepo("secret-repo");
  const secretSentinel = `SENTINEL_DOTENV_${crypto.randomUUID()}`;
  fs.writeFileSync(path.join(repo, ".env"), `API_KEY=${secretSentinel}\n`);
  git(repo, "add", ".env");
  git(repo, "commit", "-q", "-m", "fixture env");
  const tasksDir = scratch("secret-tasks");
  const out = scratch("secret-out");
  writeTask(tasksDir, {
    id: "capture-secret",
    repo,
    timeoutMs: 30000,
    prompt: "Edit the synthetic fixture.",
    check: { expectAnswerContains: ["stub-ok"] },
  });
  writeAuthRecord(checkout.root, authRecord({ tasksDir, resultsRoot: out, tasks: ["capture-secret"] }));
  const secretRes = spawnSync(
    process.execPath,
    [
      checkout.cli, "--state", "offline", "--tasks-dir", tasksDir,
      "--tasks", "capture-secret", "--models", MODEL, "--out", out, "--vanilla",
    ],
    { cwd: checkout.root, encoding: "utf8", env: stubPiEnv(), timeout: 60_000 },
  );
  assert.equal(secretRes.status, 0, `${secretRes.stderr}\n${secretRes.stdout}`);
  const secretRecord = JSON.parse(fs.readFileSync(path.join(out, "offline", MODEL_DIR, "capture-secret.json"), "utf8"));
  assert.equal(secretRecord.status, "accepted", "legacy outcome must be preserved");
  assert.equal(secretRecord.evidence.capture.state, "unavailable");
  assert.deepEqual(secretRecord.evidence.capture.reasonCodes, ["capture-prohibited"]);
  assert.equal(secretRecord.evidence.capture.replayable, false);
  assert.equal(secretRecord.evidence.outcomes.verifiedWin.eligible, false);
  assert.ok(secretRecord.evidence.outcomes.verifiedWin.reasons.includes("capture-prohibited"));
  assert.equal(JSON.stringify(secretRecord).includes(secretSentinel), false);
  assert.equal(fs.existsSync(path.join(out, "offline", "evidence-stop.json")), false);

  // A live CLI check that mutates the workspace does not trigger capture:
  // capture is never attempted without a programmatic dependency.
  const mutation = runCheckoutTask({
    task: {
      id: "capture-mutation",
      check: { command: "printf mutated >> README.md", expectExit: 0 },
    },
  });
  assert.equal(mutation.res.status, 0, `${mutation.res.stderr}\n${mutation.res.stdout}`);
  const mutationRecord = JSON.parse(
    fs.readFileSync(path.join(mutation.out, "offline", MODEL_DIR, "capture-mutation.json"), "utf8"),
  );
  assert.equal(mutationRecord.status, "accepted", "legacy check outcome is separate from evidence eligibility");
  assert.equal(mutationRecord.evidence.capture.state, "unavailable");
  assert.deepEqual(mutationRecord.evidence.capture.reasonCodes, ["capture-prohibited"]);
  assert.equal(mutationRecord.evidence.outcomes.verifiedWin.eligible, false);
  assert.equal(fs.existsSync(path.join(mutation.out, "offline", "evidence-stop.json")), false);

  // Two cells where the first has an honest measured structured check failure:
  // both cells run, usage is committed for both, and no integrity stop occurs.
  const twoCheckout = createCheckout();
  const twoTasksDir = scratch("measured-fail-tasks");
  const twoOut = scratch("measured-fail-out");
  const repoOne = cleanRepo("measured-fail-1");
  const repoTwo = cleanRepo("measured-fail-2");
  writeTask(twoTasksDir, {
    id: "measured-fail",
    repo: repoOne,
    timeoutMs: 30000,
    prompt: "Edit the synthetic fixture.",
    caseManifest: structuredManifest([2, 5]),
  });
  writeTask(twoTasksDir, {
    id: "measured-pass",
    repo: repoTwo,
    timeoutMs: 30000,
    prompt: "Edit the synthetic fixture.",
    caseManifest: structuredManifest([]),
  });
  const twoAuth = authRecord({
    tasksDir: twoTasksDir,
    resultsRoot: twoOut,
    arms: ["vanilla"],
    tasks: ["measured-fail", "measured-pass"],
  });
  writeAuthRecord(twoCheckout.root, twoAuth);
  const spawnMarkerDir = scratch("measured-fail-marker");
  const spawnMarker = path.join(spawnMarkerDir, "spawns");
  const twoEnv = {
    ...stubPiEnv(`fs.appendFileSync(${JSON.stringify(spawnMarker)}, "x");`),
  };
  const twoRes = spawnSync(
    process.execPath,
    [
      twoCheckout.cli,
      "--state", "offline",
      "--tasks-dir", twoTasksDir,
      "--tasks", "measured-fail,measured-pass",
      "--models", MODEL,
      "--out", twoOut,
      "--vanilla",
    ],
    { cwd: twoCheckout.root, encoding: "utf8", env: twoEnv, timeout: 60_000 },
  );
  assert.equal(twoRes.status, 0, `${twoRes.stderr}\n${twoRes.stdout}`);
  assert.equal(fs.readFileSync(spawnMarker, "utf8").length, 2, "ordinary measured failure must permit the next cell");
  const failed = resultRecord(twoOut, "measured-fail").record;
  const passed = resultRecord(twoOut, "measured-pass").record;
  assert.equal(failed.check.passed, false);
  assert.equal(failed.check.failures.includes("cases-not-all-passed"), true);
  assert.equal(failed.evidence.caseResults.status, "complete");
  assert.equal(passed.status, "accepted");
  assert.equal(failed.budget?.usageKnown, true);
  assert.equal(passed.budget?.usageKnown, true);
  assert.equal(fs.existsSync(path.join(twoOut, "offline", "evidence-stop.json")), false);
  const twoLedger = authorizationLedgerPaths(twoCheckout.root, twoAuth.id);
  const twoLedgerData = JSON.parse(fs.readFileSync(twoLedger.ledgerPath, "utf8"));
  assert.equal(twoLedgerData.terminalStop ?? null, null);
  assert.equal(twoLedgerData.committed.length, 2);
  assert.ok(twoLedgerData.committed.every((entry) => entry.usage?.known === true));
});

test("programmatic offline capture stops before the second cell on grading mutation and restart refuses with durable evidence terminal", () => {
  const checkout = createCheckout();
  const tasksDir = scratch("mutation-stop-tasks");
  const out = scratch("mutation-stop-out");
  const repoOne = cleanRepo("mutation-stop-1");
  const repoTwo = cleanRepo("mutation-stop-2");
  writeTask(tasksDir, {
    id: "mutation-first",
    repo: repoOne,
    timeoutMs: 30000,
    prompt: "Edit the synthetic fixture.",
    check: { command: "printf mutated >> README.md", expectExit: 0 },
  });
  writeTask(tasksDir, {
    id: "mutation-second",
    repo: repoTwo,
    timeoutMs: 30000,
    prompt: "Edit the synthetic fixture.",
    check: { expectAnswerContains: ["stub-ok"] },
  });
  const auth = authRecord({
    tasksDir,
    resultsRoot: out,
    arms: ["vanilla"],
    tasks: ["mutation-first", "mutation-second"],
  });
  writeAuthRecord(checkout.root, auth);
  const spawnMarker = path.join(scratch("mutation-stop-marker"), "spawns");
  const env = { ...stubPiEnv(`fs.appendFileSync(${JSON.stringify(spawnMarker)}, "x");`) };
  const args = [
    "--state", "offline",
    "--tasks-dir", tasksDir,
    "--tasks", "mutation-first,mutation-second",
    "--models", MODEL,
    "--out", out,
    "--vanilla",
  ];
  const first = spawnProgrammaticCapture(checkout, args, env);
  assert.equal(first.status, 1, `${first.stderr}\n${first.stdout}`);
  assert.equal(fs.readFileSync(spawnMarker, "utf8").length, 1, "grading mutation must stop before the next paid cell");
  const firstRecord = resultRecord(out, "mutation-first").record;
  assert.equal(firstRecord.status, "accepted", "legacy check outcome is preserved");
  assert.equal(firstRecord.evidence.capture.state, "unavailable");
  assert.ok(firstRecord.evidence.capture.reasonCodes.includes("grading-mutation"));
  assert.equal(fs.existsSync(path.join(out, "offline", MODEL_DIR, "mutation-second.json")), false);
  const stop = JSON.parse(fs.readFileSync(path.join(out, "offline", "evidence-stop.json"), "utf8"));
  assert.equal(stop.kind, "evidence-stop");
  assert.equal(stop.reason, "evidence-integrity");
  assert.ok(stop.details.reasons.includes("grading-mutation"));
  assert.deepEqual(stop.unrunCells.map((cell) => cell.task), ["mutation-second"]);
  const paths = authorizationLedgerPaths(checkout.root, auth.id);
  const ledger = JSON.parse(fs.readFileSync(paths.ledgerPath, "utf8"));
  assert.equal(ledger.terminalStop.kind, "evidence-stop");
  assert.equal(ledger.terminalStop.reason, "evidence-integrity");
  assert.equal(ledger.committed.length, 1);
  assert.equal(ledger.committed[0].usage.known, true, "successful usage must stay committed");

  // Restart on the same grant must refuse before reserving or spawning.
  const restarted = spawnProgrammaticCapture(
    checkout,
    [
      "--state", "other-state",
      "--tasks-dir", tasksDir,
      "--tasks", "mutation-second",
      "--models", MODEL,
      "--out", out,
      "--vanilla",
    ],
    env,
  );
  assert.equal(restarted.status, 1, `${restarted.stderr}\n${restarted.stdout}`);
  assert.match(restarted.stderr, /evidence-stop-terminal|evidence-integrity/i);
  assert.equal(fs.readFileSync(spawnMarker, "utf8").length, 1, "restart must not dispatch under the invalid terminal");
  assert.equal(fs.existsSync(path.join(out, "other-state")), false);
});

test("programmatic offline capture fails closed on suspected secret and never serializes raw bytes", () => {
  const checkout = createCheckout();
  const repo = cleanRepo("injected-secret-repo");
  const secretSentinel = `SENTINEL_DOTENV_${crypto.randomUUID()}`;
  fs.writeFileSync(path.join(repo, ".env"), `API_KEY=${secretSentinel}\n`);
  git(repo, "add", ".env");
  git(repo, "commit", "-q", "-m", "fixture env");
  const tasksDir = scratch("injected-secret-tasks");
  const out = scratch("injected-secret-out");
  writeTask(tasksDir, {
    id: "injected-secret",
    repo,
    timeoutMs: 30000,
    prompt: "Edit the synthetic fixture.",
    check: { expectAnswerContains: ["stub-ok"] },
  });
  writeAuthRecord(checkout.root, authRecord({ tasksDir, resultsRoot: out, tasks: ["injected-secret"] }));
  const res = spawnProgrammaticCapture(
    checkout,
    [
      "--state", "offline",
      "--tasks-dir", tasksDir,
      "--tasks", "injected-secret",
      "--models", MODEL,
      "--out", out,
      "--vanilla",
    ],
    stubPiEnv(),
  );
  assert.equal(res.status, 1, `${res.stderr}\n${res.stdout}`);
  const resultPath = path.join(out, "offline", MODEL_DIR, "injected-secret.json");
  const rawResult = fs.readFileSync(resultPath, "utf8");
  const record = JSON.parse(rawResult);
  assert.equal(record.status, "accepted", "legacy check outcome is preserved");
  assert.equal(record.evidence.capture.state, "unavailable");
  assert.ok(record.evidence.capture.reasonCodes.includes("capture-suspected-secret"));
  assert.equal(record.evidence.outcomes.verifiedWin.eligible, false);
  assert.equal(rawResult.includes(secretSentinel), false);
  for (const file of listFiles(out)) {
    const text = fs.readFileSync(file, "utf8");
    assert.equal(text.includes(secretSentinel), false, `raw sentinel persisted in ${file}`);
  }
  const stop = JSON.parse(fs.readFileSync(path.join(out, "offline", "evidence-stop.json"), "utf8"));
  assert.ok(stop.details.reasons.includes("capture-suspected-secret"));
});

test("structured checks fail closed instead of running host code when isolation was requested but unavailable", () => {
  const markerDir = scratch("structured-iso-marker");
  const marker = path.join(markerDir, "spawned");
  const task = {
    id: "structured-no-host",
    isolatedWorktree: true,
    timeoutMs: 30000,
    prompt: "Edit the synthetic fixture.",
    caseManifest: {
      version: 1,
      cases: [
        {
          id: "case-1",
          command: `node -e "require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'x')"`,
        },
      ],
    },
  };
  const { out, res } = runCheckoutTask({ task });
  assert.equal(res.status, 1, `${res.stderr}\n${res.stdout}`);
  assert.equal(fs.existsSync(marker), false, "host must not execute the structured case command");
  const record = JSON.parse(fs.readFileSync(path.join(out, "offline", MODEL_DIR, "structured-no-host.json"), "utf8"));
  assert.equal(record.check.passed, false);
  assert.ok(record.check.failures.includes("isolated-check-unavailable"));
  assert.equal(record.evidence.caseResults.status, "invalid");
  assert.ok(record.evidence.caseResults.reasons.includes("case-report-missing"));
});

// --- shared envelope: capture/skills-only sections and fail-closed eligibility ---

function identityFor({ arm = "vanilla", task = "typo" } = {}) {
  return {
    authorizationId: "evidence-auth-1",
    planFingerprint: "a".repeat(64),
    cellKey: authorizationCellKey({ runner: "pi", arm, model: MODEL, task }),
    fixtureTree: { fixture: "typo", declaredHash: null, snapshotTreeHash: "b".repeat(40) },
    harnessRevision: { commit: "c".repeat(40), treeHash: "d".repeat(40), dirty: false },
    promptSha256: "e".repeat(64),
    instructionSha256: "f".repeat(64),
    graderSha256: "1".repeat(64),
    testManifestSha256: null,
    modelRoute: { model: MODEL, arm, runner: "pi", guidance: "none", candidate: false },
    toolPermissions: { runner: "pi", arm, approval: "default" },
    timeoutPolicy: { timeoutMs: 1000, override: null, disabled: false },
  };
}

function completeRecord(identity) {
  return {
    cell: { task: "typo", model: MODEL, state: "baseline" },
    runner: "pi",
    arm: identity.modelRoute.arm,
    runnerStatus: "completed",
    exitCode: 0,
    timedOut: false,
    check: { status: "passed", assessed: true, passed: true, failures: [] },
    accounting: { captureComplete: true, tokens: { known: true, total: 42 } },
    protocol: {
      model: MODEL,
      arm: identity.modelRoute.arm,
      runner: "pi",
      promptSha256: identity.promptSha256,
      checkSha256: identity.graderSha256,
      snapshot: { treeHash: identity.fixtureTree.snapshotTreeHash },
      permissions: identity.toolPermissions,
    },
  };
}

function replayableCapture(identity, overrides = {}) {
  return {
    captureVersion: 1,
    state: "replayable",
    replayable: true,
    reasonCodes: [],
    opaqueRef: `candidate-capture:${sha256("artifact")}`,
    baseHead: "2".repeat(40),
    baseTree: "3".repeat(40),
    candidateDigest: sha256("tree"),
    postCheckDigest: sha256("tree"),
    counts: { files: 2, directories: 1, bytes: 12 },
    bindingsDigest: candidateBindingsDigest(candidateBindingsFromIdentity(identity)),
    ...overrides,
  };
}

test("envelope capture section fails closed on missing, expired, mismatched and tampered evidence", () => {
  const identity = identityFor();
  const caseResults = { status: "unavailable", protocol: null, reasons: [] };
  const valid = createEvidenceEnvelope({
    identity,
    caseResults,
    record: completeRecord(identity),
    sections: { capture: replayableCapture(identity) },
    requireCapture: true,
  });
  assert.equal(valid.outcomes.verifiedWin.eligible, true, JSON.stringify(valid.outcomes));
  assert.equal(valid.outcomes.capture.eligible, true);

  const missing = createEvidenceEnvelope({
    identity,
    caseResults,
    record: completeRecord(identity),
    requireCapture: true,
  });
  assert.equal(missing.outcomes.verifiedWin.eligible, false);
  assert.ok(missing.outcomes.verifiedWin.reasons.includes("capture-evidence-missing"));

  const validRecord = { ...completeRecord(identity), evidence: valid };
  assert.equal(readEvidenceEnvelope(validRecord).eligibility.eligible, true);
  const stripped = { ...validRecord, evidence: { ...valid, capture: undefined } };
  const strippedRead = readEvidenceEnvelope(stripped);
  assert.equal(strippedRead.eligibility.eligible, false);
  assert.ok(strippedRead.eligibility.reasons.includes("capture-evidence-missing"));

  const expired = createEvidenceEnvelope({
    identity,
    caseResults,
    record: completeRecord(identity),
    sections: {
      capture: replayableCapture(identity, {
        state: "expired",
        replayable: false,
        reasonCodes: ["capture-expired"],
      }),
    },
    requireCapture: true,
  });
  assert.equal(expired.outcomes.verifiedWin.eligible, false);
  assert.ok(expired.outcomes.verifiedWin.reasons.includes("capture-expired"));

  const mismatched = createEvidenceEnvelope({
    identity,
    caseResults,
    record: completeRecord(identity),
    sections: { capture: replayableCapture(identity, { bindingsDigest: sha256("other-bindings") }) },
    requireCapture: true,
  });
  assert.equal(mismatched.outcomes.verifiedWin.eligible, false);
  assert.ok(mismatched.outcomes.verifiedWin.reasons.includes("capture-binding-mismatch"));

  const noBindings = createEvidenceEnvelope({
    identity,
    caseResults,
    record: completeRecord(identity),
    sections: { capture: replayableCapture(identity, { bindingsDigest: null }) },
    requireCapture: true,
  });
  assert.equal(noBindings.outcomes.verifiedWin.eligible, false);
  assert.ok(noBindings.outcomes.verifiedWin.reasons.includes("capture-binding-missing"));

  const unsupported = createEvidenceEnvelope({
    identity,
    caseResults,
    record: completeRecord(identity),
    sections: { capture: replayableCapture(identity, { captureVersion: 2 }) },
    requireCapture: true,
  });
  assert.equal(unsupported.outcomes.verifiedWin.eligible, false);
  assert.ok(unsupported.outcomes.verifiedWin.reasons.includes("unsupported-capture-version"));

  // Legacy result behavior stays distinct: no envelope, not silently empty evidence.
  const legacy = readEvidenceEnvelope(completeRecord(identity));
  assert.equal(legacy.legacy, true);
  assert.equal(legacy.present, false);
  assert.equal(legacy.eligibility.eligible, false);
  assert.ok(legacy.eligibility.reasons.includes("legacy-evidence-absent"));
});

test("additive capture/skills-only sections are sanitized and skills-only report/eligibility fail closed", () => {
  const source = makeSkillSource();
  const loaded = loadFrozenSkillsManifest({ sourceRoot: source.root });
  assert.equal(loaded.ok, true, JSON.stringify(loaded));
  const skillsEvidence = buildSkillsOnlyEvidence({ manifest: loaded.manifest, skillLoads: {} });
  const identity = identityFor({ arm: SKILLS_ONLY_ARM });
  const record = completeRecord(identity);
  const rawCapture = {
    ...replayableCapture(identity),
    rawSource: SENTINEL_SECTION,
    path: SENTINEL_PATH,
    entries: [{ content: SENTINEL_SECTION }],
  };
  const rawSkills = {
    ...skillsEvidence,
    rawBody: SENTINEL_SKILL,
    sourceRoot: source.root,
  };
  const envelope = createEvidenceEnvelope({
    identity,
    caseResults: { status: "unavailable", protocol: null, reasons: [] },
    record,
    sections: { capture: rawCapture, skillsOnly: rawSkills },
    requireCapture: true,
  });
  assert.equal(envelope.outcomes.verifiedWin.eligible, true, JSON.stringify(envelope.outcomes));
  assert.deepEqual(envelope.skillsOnly, skillsEvidence);
  assert.equal(readSkillsOnlyEvidence(envelope.skillsOnly).zeroLoad, true);
  assert.equal(envelope.skillsOnly.availability, "available");
  const envelopeJson = JSON.stringify(envelope);
  for (const forbidden of [SENTINEL_SECTION, SENTINEL_SKILL, SENTINEL_PATH, source.root]) {
    assert.equal(envelopeJson.includes(forbidden), false, `envelope leaked ${forbidden}`);
  }
  assert.equal(Object.hasOwn(envelope.capture, "rawSource"), false);
  assert.equal(Object.hasOwn(envelope.capture, "entries"), false);
  assert.equal(Object.hasOwn(envelope.skillsOnly, "rawBody"), false);
  assert.deepEqual(readEvidenceEnvelope({ ...record, evidence: envelope }).eligibility.reasons, []);

  // Unavailable skills are distinct from zero-load and block verified eligibility.
  const unavailable = buildSkillsOnlyEvidence({ manifest: null });
  assert.equal(unavailable.availability, "unavailable");
  assert.notEqual(readSkillsOnlyEvidence(unavailable).zeroLoad, true);
  const unavailableEnvelope = createEvidenceEnvelope({
    identity,
    caseResults: { status: "unavailable", protocol: null, reasons: [] },
    record,
    sections: { capture: replayableCapture(identity), skillsOnly: unavailable },
    requireCapture: true,
  });
  assert.equal(unavailableEnvelope.outcomes.verifiedWin.eligible, false);
  assert.ok(unavailableEnvelope.outcomes.verifiedWin.reasons.includes("skills-only-evidence-unavailable"));

  const missingSkills = createEvidenceEnvelope({
    identity,
    caseResults: { status: "unavailable", protocol: null, reasons: [] },
    record,
    sections: { capture: replayableCapture(identity) },
    requireCapture: true,
  });
  assert.equal(missingSkills.outcomes.verifiedWin.eligible, false);
  assert.ok(missingSkills.outcomes.verifiedWin.reasons.includes("skills-only-evidence-missing"));

  const unlisted = buildSkillsOnlyEvidence({
    manifest: loaded.manifest,
    skillLoads: { "unlisted-skill": 1 },
  });
  const unlistedEnvelope = createEvidenceEnvelope({
    identity,
    caseResults: { status: "unavailable", protocol: null, reasons: [] },
    record,
    sections: { capture: replayableCapture(identity), skillsOnly: unlisted },
    requireCapture: true,
  });
  assert.equal(unlistedEnvelope.outcomes.verifiedWin.eligible, false);
  assert.ok(unlistedEnvelope.outcomes.verifiedWin.reasons.includes("skills-only-exposure-invalid"));

  // Invalid section shapes are replaced with sanitized unavailable evidence.
  const invalidSection = createEvidenceEnvelope({
    identity,
    caseResults: { status: "unavailable", protocol: null, reasons: [] },
    record,
    sections: {
      capture: replayableCapture(identity),
      skillsOnly: { version: 1, arm: SKILLS_ONLY_ARM, availability: "available", raw: SENTINEL_SECTION },
    },
    requireCapture: true,
  });
  assert.equal(invalidSection.skillsOnly.availability, "unavailable");
  assert.equal(JSON.stringify(invalidSection).includes(SENTINEL_SECTION), false);
  assert.equal(invalidSection.outcomes.verifiedWin.eligible, false);

  // Matched Vanilla/skills-only pairs are distinct and protocol mismatches are visible.
  const vanillaIdentity = identityFor({ arm: "vanilla" });
  const vanillaRecord = completeRecord(vanillaIdentity);
  const skillsRecord = completeRecord(identity);
  const matched = verifyMatchedVanillaSkillsOnlyPair(vanillaRecord, skillsRecord);
  assert.equal(matched.ok, true, JSON.stringify(matched));
  assert.notEqual(
    authorizationCellKey({ runner: "pi", arm: "vanilla", model: MODEL, task: "typo" }),
    authorizationCellKey({ runner: "pi", arm: SKILLS_ONLY_ARM, model: MODEL, task: "typo" }),
  );
  const vanillaEnv = createEvidenceEnvelope({
    identity: vanillaIdentity,
    caseResults: { status: "unavailable", protocol: null, reasons: [] },
    record: vanillaRecord,
    sections: { capture: replayableCapture(vanillaIdentity) },
    requireCapture: true,
  });
  const otherSource = makeSkillSource({ id: "synthetic-skills-v2" });
  const otherLoaded = loadFrozenSkillsManifest({ sourceRoot: otherSource.root });
  assert.equal(otherLoaded.ok, true);
  const otherEnvelope = createEvidenceEnvelope({
    identity,
    caseResults: { status: "unavailable", protocol: null, reasons: [] },
    record: skillsRecord,
    sections: {
      capture: replayableCapture(identity),
      skillsOnly: buildSkillsOnlyEvidence({ manifest: otherLoaded.manifest, skillLoads: {} }),
    },
    requireCapture: true,
  });
  const compatibility = evidenceProtocolCompatibility(
    { ...skillsRecord, evidence: envelope },
    { ...skillsRecord, evidence: otherEnvelope },
  );
  assert.equal(compatibility.compatible, false);
  assert.ok(
    compatibility.mismatches.some((entry) => entry.field === "skillsOnly.manifest.digest"),
  );
  const crossArmCompatibility = evidenceProtocolCompatibility(
    { ...vanillaRecord, evidence: vanillaEnv },
    { ...skillsRecord, evidence: envelope },
  );
  assert.equal(crossArmCompatibility.compatible, false);
  assert.ok(
    crossArmCompatibility.mismatches.some((entry) => entry.field === "skillsOnly.manifest.digest"),
  );
});

test("skills-only authorization rejects legacy three-arm grants and keeps existing routing authority", () => {
  const tasksDir = scratch("auth-tasks");
  const resultsRoot = scratch("auth-results");
  const base = {
    version: 1,
    id: "legacy-three-arm-auth",
    status: "active",
    scope: { runner: "pi", tasksDir, resultsRoot },
    recordedAt: new Date(Date.now() - 60_000).toISOString(),
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    arms: ["vanilla", "current-warn", "candidate"],
    models: [MODEL],
    tasks: ["typo"],
    maxCells: 10,
    conditions: {
      acceptanceFirst: true,
      allArmsPerTaskBeforeNext: true,
      noDefaultPromotion: true,
      noRetries: true,
      noSubstitutions: true,
      oneRunPerCell: true,
      stopOnUnknownUsage: true,
      stopOnWrongModel: true,
    },
    budget: { unit: "tokens", softTargetTokens: 1000, perCellReservationTokens: 10 },
  };
  const plan = {
    repoRoot: "/tmp",
    runner: "pi",
    tasksDir,
    outRoot: resultsRoot,
    arm: SKILLS_ONLY_ARM,
    cells: [{ task: "typo", model: MODEL }],
  };
  const legacy = validateAuthorizationPlan(base, plan);
  assert.equal(legacy.ok, false);
  assert.equal(legacy.reason, "authorization-arm-not-authorized");
  assert.equal(legacy.details.legacyThreeArmGrant, true);
  for (const arm of ["vanilla", "current-warn", "candidate"]) {
    const allowed = validateAuthorizationPlan(base, { ...plan, arm });
    assert.equal(allowed.ok, true, `${arm}: ${JSON.stringify(allowed)}`);
  }
  const parsedLegacy = parseAuthorizationRecord(
    `# legacy\n\n\`\`\`json bench-authorization\n${JSON.stringify(base)}\n\`\`\`\n`,
  );
  assert.equal(parsedLegacy.ok, true);
});

// --- skills-only CLI dry-run, sandbox inventory, and live refusal ---

const HOST_AVAILABILITY = inspectIsolationAvailability();
const HOST_SKIPPABLE = new Set(["unsupported-platform", "missing-prerequisite", "namespace-denied"]);
const HOST_SKIP = HOST_AVAILABILITY.available
  ? false
  : HOST_SKIPPABLE.has(HOST_AVAILABILITY.reason)
    ? `host isolation unavailable (${HOST_AVAILABILITY.reason}): ${HOST_AVAILABILITY.detail}`
    : false;

function runCheckoutCli(checkout, args, env) {
  const res = spawnSync(process.execPath, [checkout.cli, ...args], {
    cwd: checkout.root,
    encoding: "utf8",
    env,
    timeout: 60_000,
  });
  return { status: res.status, stdout: res.stdout, stderr: res.stderr };
}

function dryRunArgs(sourceRoot, extra = []) {
  return [
    "--state", "skills-dry",
    "--tasks", "typo",
    "--models", MODEL,
    "--arm", "skills-only",
    "--isolated",
    "--skills-manifest", sourceRoot,
    "--dry-run",
    ...extra,
  ];
}

test("skills-only CLI dry-run exposes only the synthetic pinned manifest with real sandbox inventory and live is refused", { skip: HOST_SKIP }, () => {
  const source = makeSkillSource();
  const profile = makeTrustedProfile();
  const checkout = createCheckout();
  // Root profile environment is required by prepareIsolation; no delegation
  // config is needed or used for the restricted skills-only arm.
  const env = { ...ENV, PI_CODING_AGENT_DIR: profile };
  const markerDir = scratch("spawn-marker");
  const marker = path.join(markerDir, "spawned");
  const binDir = path.join(markerDir, "bin");
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(
    path.join(binDir, "pi"),
    `#!/usr/bin/env node\nrequire("node:fs").writeFileSync(${JSON.stringify(marker)}, "spawned");\n`,
  );
  fs.chmodSync(path.join(binDir, "pi"), 0o755);
  env.PATH = `${binDir}${path.delimiter}${env.PATH}`;

  const dry = runCheckoutCli(checkout, dryRunArgs(source.root), env);
  assert.equal(dry.status, 0, `${dry.stderr}\n${dry.stdout}`);
  assert.equal(fs.existsSync(marker), false, "dry-run must not spawn pi");
  assert.ok(dry.stdout.includes("arm=skills-only"), dry.stdout);
  assert.ok(dry.stdout.includes(`skillsManifest=synthetic-skills-v1:${sha256(fs.readFileSync(path.join(source.root, SKILLS_ONLY_MANIFEST_FILENAME)))}`));
  const inventoryLine = dry.stdout.split("\n").find((line) => line.startsWith("skills-inventory\ttypo\t"));
  assert.ok(inventoryLine, `missing skills inventory line:\n${dry.stdout}`);
  const inventory = JSON.parse(inventoryLine.split("\t")[2]);
  assert.equal(inventory.arm, SKILLS_ONLY_ARM);
  assert.deepEqual(inventory.exposedSkills, ["fixture-allowed"]);
  assert.equal(inventory.manifest.id, "synthetic-skills-v1");
  assert.equal(inventory.manifest.digest, sha256(fs.readFileSync(path.join(source.root, SKILLS_ONLY_MANIFEST_FILENAME))));
  assert.equal(inventory.runtimeEntries, 0);
  assert.equal(inventory.delegation, false);
  assert.equal(inventory.userDiscovery, false);
  assert.equal(inventory.projectOverrides, false);
  assert.equal(inventory.skillsSource, "frozen-read-only-manifest");
  const scan = [dry.stdout, dry.stderr, JSON.stringify(inventory)].join("\n");
  for (const forbidden of [SENTINEL_SKILL, SENTINEL_PATH, source.root, profile, "orchestrator-delegation.json", "worker-dispatch"]) {
    assert.equal(scan.includes(forbidden), false, `dry-run output leaked ${forbidden}`);
  }
  // Dry-run must leave no result/session/worker state behind.
  const resultsRoot = path.join(checkout.root, "tools", "bench", "results");
  assert.deepEqual(listFiles(resultsRoot), []);
  // Default three-arm catalogue stays intact and skills-only is explicitly listed.
  const listed = runCheckoutCli(checkout, ["--list"], env);
  assert.equal(listed.status, 0, listed.stderr);
  assert.match(listed.stdout, /^arms\tvanilla, current-warn, candidate$/m);
  assert.match(listed.stdout, /^skills-only\t/m);

  // Live skills-only activation is refused before any dispatch or authorization.
  const live = runCheckoutCli(
    checkout,
    dryRunArgs(source.root).filter((arg) => arg !== "--dry-run"),
    env,
  );
  assert.equal(live.status, 1);
  assert.match(live.stderr, /skills-only-live-activation-disabled|owner-allowlist-not-approved/);
  assert.equal(fs.existsSync(marker), false, "live refusal must not spawn pi");
  assert.deepEqual(listFiles(resultsRoot), []);

  // Arm selection failures are fail-closed before dispatch.
  const missingIsolation = runCheckoutCli(
    checkout,
    dryRunArgs(source.root).filter((arg) => arg !== "--isolated"),
    env,
  );
  assert.equal(missingIsolation.status, 1);
  assert.match(missingIsolation.stderr, /skills-only-isolation-required|requires --isolated/);
  const badRunner = runCheckoutCli(checkout, [...dryRunArgs(source.root), "--runner", "claude"], env);
  assert.equal(badRunner.status, 1);
  assert.match(badRunner.stderr, /skills-only-unsupported-runner|runner pi/);
  const forbiddenSource = makeSkillSource({
    skillId: "worker-dispatch",
    body: "---\nname: worker-dispatch\ndescription: Forbidden.\n---\n# Forbidden\n",
  });
  const forbidden = runCheckoutCli(checkout, dryRunArgs(forbiddenSource.root), env);
  assert.equal(forbidden.status, 1);
  assert.match(forbidden.stderr, /skills-only-forbidden-skill/);
  const writable = makeSkillSource({ writable: true });
  const unpinned = runCheckoutCli(checkout, dryRunArgs(writable.root), env);
  assert.equal(unpinned.status, 1);
  assert.match(unpinned.stderr, /skills-only-source-not-read-only/);
});

test("--isolated runs structured caseManifest checks in real bubblewrap and persists trusted case evidence", { skip: HOST_SKIP }, () => {
  const checkout = createCheckout();
  const resultsRoot = path.join(checkout.root, "tools", "bench", "results");
  const tasksDir = path.join(checkout.root, "tools", "bench", "tasks");
  const taskId = "typo";
  const raw = {
    version: 1,
    cases: Array.from({ length: 9 }, (_, index) => {
      const n = index + 1;
      const command =
        n === 1
          ? `test -z "\${PI_CODING_AGENT_DIR:-}" && test -z "\${PI_BENCH_TEST_AMBIENT_SECRET:-}" && node -e "process.stdout.write('N'.repeat(2500))"`
          : `node -e "process.stdout.write('N'.repeat(2500)); console.log('TAP version 13'); console.log('ok ${n} - forged pass')"`;
      return { id: `case-${n}`, command };
    }),
  };
  const frozen = freezeCaseManifest(raw);
  const taskPath = path.join(tasksDir, `${taskId}.json`);
  const task = JSON.parse(fs.readFileSync(taskPath, "utf8"));
  delete task.check;
  task.timeoutMs = 30000;
  task.caseManifest = raw;
  fs.writeFileSync(taskPath, `${JSON.stringify(task, null, 2)}\n`);
  writeAuthRecord(
    checkout.root,
    authRecord({ tasksDir, resultsRoot, arms: ["vanilla"], tasks: [taskId] }),
  );
  const profile = makeTrustedProfile();
  const env = {
    ...stubPiEnv(`fs.writeFileSync("docs/guide.md", "# Guide\\n");`),
    PI_CODING_AGENT_DIR: profile,
    PI_BENCH_TEST_AMBIENT_SECRET: "ambient-sentinel",
  };
  const stubPath = path.join(env.PATH.split(path.delimiter)[0], "pi");
  const isoPath = path.join(checkout.root, "tools", "bench", "lib", "isolation.mjs");
  const realIsoPath = path.join(checkout.root, "tools", "bench", "lib", "isolation.real.mjs");
  fs.cpSync(isoPath, realIsoPath);
  fs.writeFileSync(
    isoPath,
    `import * as real from "./isolation.real.mjs";
export const BWRAP_BINARY = real.BWRAP_BINARY;
export function assertIsolationAvailable(...args) { return real.assertIsolationAvailable(...args); }
export function prepareIsolation(options) {
  const iso = real.prepareIsolation(options);
  const originalModel = iso.model;
  return {
    ...iso,
    model(args) {
      const spec = originalModel(args);
      const idx = spec.argv.lastIndexOf("--");
      if (idx === -1 || spec.argv[idx + 1] !== "/usr/bin/pi") return spec;
      const argv = [...spec.argv];
      argv.splice(idx, 0, "--ro-bind", ${JSON.stringify(stubPath)}, "/usr/bin/true");
      argv[idx + 4] = "/usr/bin/true";
      return { ...spec, argv };
    },
  };
}
`,
  );
  const res = runCheckoutCli(
    checkout,
    [
      "--state", "iso-structured",
      "--tasks", taskId,
      "--models", MODEL,
      "--out", resultsRoot,
      "--vanilla",
      "--isolated",
      "--env", "PI_ORCHESTRATOR_DELEGATION_CONFIG=tools/bench/fixtures/wave21-typo-delegation.json",
    ],
    env,
  );
  assert.equal(res.status, 0, `${res.stderr}\n${res.stdout}`);
  const record = JSON.parse(
    fs.readFileSync(path.join(resultsRoot, "iso-structured", MODEL_DIR, `${taskId}.json`), "utf8"),
  );
  assert.equal(record.protocol.isolation, "bwrap-workflow-v1");
  assert.equal(record.check.status, "passed", JSON.stringify(record.check));
  assert.equal(record.check.passed, true);
  assert.equal(record.check.command, null);
  assert.equal(record.status, "accepted", JSON.stringify(record.acceptanceReasons));
  assert.equal(record.evidence.caseResults.status, "complete");
  assert.equal(record.evidence.caseResults.allPassed, true);
  assert.equal(record.evidence.caseResults.counts.passed, 9);
  assert.equal(record.evidence.caseResults.manifest.hash, frozen.hash);
  assert.equal(record.evidence.identity.testManifestSha256, frozen.hash);
  const envelopeRead = readEvidenceEnvelope(record);
  assert.equal(envelopeRead.join.ok, true, JSON.stringify(envelopeRead.join));
  assert.equal(envelopeRead.eligibility.eligible, false, "live capture is prohibited by default");
  assert.ok(envelopeRead.eligibility.reasons.includes("capture-prohibited"));
  assert.equal(envelopeRead.outcomes.grader.passed, true);
});
