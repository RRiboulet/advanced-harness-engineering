// Integration tests for `run.mjs --isolated-review`.
//
// These tests are offline and synthetic: real bubblewrap isolation when the
// host supports it, a local stub `pi` executable (bound into the sandbox in a
// temporary checkout), temporary git fixtures and a temporary authorization
// record. No provider/network call, real model, credential, or secret is used.
// Historical results are never read or modified.

import assert from "node:assert/strict";
import crypto from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { candidateDigest } from "./lib/final-review.mjs";
import { evaluateCellReview } from "./lib/verified-cost.mjs";
import {
  APPROVED_REVIEWER_MODEL,
  authorizationCellKey,
  authorizationLedgerPaths,
} from "./lib/authorization.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "../..");
const DELEGATION_ARG = "tools/bench/fixtures/wave21-typo-delegation.json";
const GUIDE_FIXED = "# Setup Guide\n\nRun `npm install` before starting.\n\nYou will receive a confirmation email after setup.\n";
const MODEL = "fixture/model";
const MODEL_DIR = encodeURIComponent(MODEL);
const TICKET_PATH = "docs/specs/tickets/2026-12-28-wave-1-foundations-09-record-authorized-vanilla-bench.md";

const SCRATCH = [];
const PIDS = [];
after(() => {
  for (const pid of PIDS) {
    try { process.kill(-pid, "SIGKILL"); } catch { /* already gone */ }
  }
  for (const dir of SCRATCH) rmSync(dir, { recursive: true, force: true });
});

function scratchDir(prefix) {
  const dir = mkdtempSync(path.join(os.tmpdir(), `bench-isolated-run-${prefix}-`));
  SCRATCH.push(dir);
  return dir;
}

let REAL_BWRAP = true;
let REAL_BWRAP_REASON = "";
try {
  const isolation = await import("./lib/isolation.mjs");
  isolation.assertIsolationAvailable();
} catch (err) {
  REAL_BWRAP = false;
  REAL_BWRAP_REASON = `bubblewrap isolation unavailable: ${err instanceof Error ? err.message : String(err)}`;
}

function baseEnv(profileDir, extra = {}) {
  const env = {};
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
  ]);
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith("GIT_") && !blocked.has(key)) env[key] = value;
  }
  return {
    ...env,
    PI_CODING_AGENT_DIR: profileDir,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_SYSTEM: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
    GIT_AUTHOR_NAME: "isolated run test",
    GIT_AUTHOR_EMAIL: "isolated-run@example.invalid",
    GIT_COMMITTER_NAME: "isolated run test",
    GIT_COMMITTER_EMAIL: "isolated-run@example.invalid",
    HOME: scratchDir("home"),
    ...extra,
  };
}

function makeTrustedProfile() {
  const profile = scratchDir("profile");
  writeFileSync(path.join(profile, "settings.json"), "{}\n");
  // Ambient-looking fake worker evidence in the trusted host profile must never
  // be used as isolated accounting. No real credential file is created.
  const ambientWorker = path.join(profile, "subagents", "iso-parent-1", "run-ambient", "session");
  mkdirSync(ambientWorker, { recursive: true });
  writeFileSync(
    path.join(ambientWorker, "2026-01-01T00-00-00-000Z_ambient-child.jsonl"),
    [
      JSON.stringify({ type: "session", id: "ambient-child" }),
      JSON.stringify({ type: "model_change", id: "ambient-mc", provider: "fixture", modelId: "model" }),
      JSON.stringify({ type: "message", id: "ambient-msg", message: { role: "assistant", provider: "fixture", model: "model", content: [], usage: { totalTokens: 9999, cost: { total: 9 } } } }),
    ].join("\n") + "\n",
  );
  return profile;
}

function git(cwd, ...args) {
  const res = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_SYSTEM: "/dev/null",
      GIT_TERMINAL_PROMPT: "0",
      GIT_AUTHOR_NAME: "isolated run test",
      GIT_AUTHOR_EMAIL: "isolated-run@example.invalid",
      GIT_COMMITTER_NAME: "isolated run test",
      GIT_COMMITTER_EMAIL: "isolated-run@example.invalid",
    },
  });
  assert.equal(res.status, 0, `git ${args.join(" ")} failed: ${res.stderr}`);
  return res.stdout.trim();
}

function makeStubScript(body) {
  const prelude = `#!/usr/bin/node
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
const sidx = args.indexOf("--session-dir");
const sessionDir = sidx !== -1 ? args[sidx + 1] : null;
const midx = args.indexOf("--model");
const rawModel = midx !== -1 ? args[midx + 1] : "fixture/model";
const slash = rawModel.indexOf("/");
const provider = slash > 0 ? rawModel.slice(0, slash) : "stub";
const modelId = slash > 0 ? rawModel.slice(slash + 1) : rawModel;
const agentDir = process.env.PI_CODING_AGENT_DIR || null;
function writeParentSession(parentId) {
  if (!sessionDir) return;
  fs.mkdirSync(sessionDir, { recursive: true });
  fs.writeFileSync(
    path.join(sessionDir, "2026-01-01T00-00-00-000Z_" + parentId + ".jsonl"),
    [
      JSON.stringify({ type: "session", id: parentId }),
      JSON.stringify({ type: "model_change", id: "mc-" + parentId, provider, modelId }),
    ].join("\\n") + "\\n",
  );
}
function writeWorker(parentId, runId, childId, totalTokens) {
  if (!agentDir) return;
  const dir = path.join(agentDir, "subagents", parentId, runId, "session");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "2026-01-01T00-00-01-000Z_" + childId + ".jsonl"),
    [
      JSON.stringify({ type: "session", id: childId }),
      JSON.stringify({ type: "model_change", id: "mc-" + childId, provider, modelId }),
      JSON.stringify({ type: "message", id: "msg-" + childId, message: { role: "assistant", provider, model: modelId, content: [], usage: { totalTokens, cost: { total: 0.001 } } } }),
    ].join("\\n") + "\\n",
  );
}
function emitSuccess(text) {
  console.log(JSON.stringify({ type: "agent_start" }));
  console.log(JSON.stringify({
    type: "message_end",
    message: {
      role: "assistant",
      provider,
      model: modelId,
      content: [
        { type: "text", text: text || "stub-ok" },
        { type: "toolCall", id: "call-1", name: "subagent", arguments: { role: "coder" } },
      ],
      usage: { input: 32, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 42, cost: { total: 0.001 } },
    },
  }));
  console.log(JSON.stringify({ type: "turn_end", message: { role: "assistant" }, toolResults: [] }));
  console.log(JSON.stringify({ type: "agent_settled", aborted: false }));
}
`;
  return `${prelude}${body}\n`;
}

function writeStub(body) {
  const bin = scratchDir("stub");
  const file = path.join(bin, "stub-pi");
  writeFileSync(file, makeStubScript(body));
  chmodSync(file, 0o755);
  return file;
}

function createCheckout({ stubPath = null, mockUnavailable = false, reviewPiPath = null } = {}) {
  const root = scratchDir("checkout");
  const clone = spawnSync("git", ["clone", "-q", "--no-checkout", "--shared", REPO_ROOT, root], {
    encoding: "utf8",
    env: baseEnv(scratchDir("clone-profile")),
  });
  assert.equal(clone.status, 0, `temp checkout clone failed: ${clone.stderr}`);
  const benchResults = path.join(REPO_ROOT, "tools", "bench", "results");
  cpSync(path.join(REPO_ROOT, "tools", "bench"), path.join(root, "tools", "bench"), {
    recursive: true,
    filter: (src) => src !== benchResults && !src.startsWith(`${benchResults}${path.sep}`),
  });
  mkdirSync(path.join(root, "tools", "bench", "results"), { recursive: true });
  mkdirSync(path.join(root, "bin"), { recursive: true });
  cpSync(path.join(REPO_ROOT, "bin", "pi-agent-dir"), path.join(root, "bin", "pi-agent-dir"));
  cpSync(path.join(REPO_ROOT, "package.json"), path.join(root, "package.json"));
  mkdirSync(path.join(root, ".pi", "extensions"), { recursive: true });
  writeFileSync(path.join(root, ".pi", "extensions", "dummy.ts"), "// synthetic extension placeholder\n");

  const isoPath = path.join(root, "tools", "bench", "lib", "isolation.mjs");
  const realIsoPath = path.join(root, "tools", "bench", "lib", "isolation.real.mjs");
  cpSync(isoPath, realIsoPath);
  if (mockUnavailable) {
    writeFileSync(
      isoPath,
      `export const BWRAP_BINARY = "/usr/bin/bwrap";
export function assertIsolationAvailable() { throw new Error("benchmark isolation: mocked unavailable"); }
export function prepareIsolation() { throw new Error("benchmark isolation: mocked unavailable"); }
`,
    );
  } else {
    const stubJson = JSON.stringify(stubPath ?? writeStub("emitSuccess('stub-ok');"));
    writeFileSync(
      isoPath,
      `import * as real from "./isolation.real.mjs";
export const BWRAP_BINARY = real.BWRAP_BINARY;
export const assertIsolationAvailable = (...args) => real.assertIsolationAvailable(...args);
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
      argv.splice(idx, 0, "--ro-bind", ${stubJson}, "/usr/bin/true");
      argv[idx + 4] = "/usr/bin/true";
      return { ...spec, argv };
    },
  };
}
`,
    );
  }
  if (reviewPiPath) {
    const dispatchPath = path.join(root, "tools", "bench", "lib", "grok-dispatch.mjs");
    const source = readFileSync(dispatchPath, "utf8");
    const marker = 'export const PI_BINARY = "/usr/bin/pi";';
    assert.ok(source.includes(marker), "disposable grok-dispatch must expose PI_BINARY");
    writeFileSync(dispatchPath, source.replace(marker, `export const PI_BINARY = ${JSON.stringify(reviewPiPath)};`));
  }
  return {
    root,
    cli: path.join(root, "tools", "bench", "run.mjs"),
    resultsRoot: path.join(root, "tools", "bench", "results"),
    tasksDir: path.join(root, "tools", "bench", "tasks"),
  };
}

function writeReviewStub(decision) {
  assert.ok(decision === "approve" || decision === "reject", "review stub decision must be approve or reject");
  const dir = scratchDir("review-stub");
  const marker = path.join(dir, "calls.jsonl");
  const file = path.join(dir, "review-pi");
  const script = `#!/usr/bin/node
const fs = require("node:fs");
const input = fs.readFileSync(0, "utf8");
function header(label) {
  const match = input.match(new RegExp("^" + label + ": (.+)$", "m"));
  if (!match) throw new Error("missing prompt header " + label);
  return match[1].trim();
}
const role = header("Role");
const task = header("Task");
const nonce = header("Nonce");
const resultSha256 = header("Result-SHA256");
const workspaceDigest = header("Workspace-Digest");
const decision = ${JSON.stringify(decision)};
fs.appendFileSync(${JSON.stringify(marker)}, JSON.stringify({ role, task, nonce, resultSha256, workspaceDigest, decision }) + "\\n");
const sessionId = "review-stub-session-1";
const text = JSON.stringify({ nonce, resultSha256, workspaceDigest, role, decision });
const records = [
  { type: "session", version: 3, id: sessionId, cwd: process.cwd() },
  { type: "agent_start" },
  { type: "turn_start" },
  { type: "message_start", message: { role: "system", content: "review" } },
  { type: "message_end", message: { role: "system", content: "review" } },
  { type: "message_start", message: { role: "user", content: "review" } },
  { type: "message_end", message: { role: "user", content: "review" } },
  { type: "message_start", message: { role: "assistant", provider: "xai", model: "grok-4.7", content: [] } },
  {
    type: "message_end",
    message: {
      role: "assistant",
      provider: "xai",
      model: "grok-4.7",
      thinkingLevel: "high",
      stopReason: "stop",
      content: [{ type: "text", text }],
      usage: { input: 30, output: 12, cacheRead: 0, cacheWrite: 0, totalTokens: 42 },
    },
  },
  { type: "turn_end", message: { role: "assistant" }, toolResults: [] },
  { type: "agent_end", willRetry: false },
  { type: "agent_settled", aborted: false },
];
for (const record of records) console.log(JSON.stringify(record));
`;
  writeFileSync(file, script);
  chmodSync(file, 0o755);
  return { path: file, marker };
}

function readReviewCalls(marker) {
  if (!existsSync(marker)) return [];
  return readFileSync(marker, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function simplifySupplementalTask(checkout, id) {
  const file = path.join(checkout.root, "tools", "bench", "supplemental", "tasks", `${id}.json`);
  const task = JSON.parse(readFileSync(file, "utf8"));
  task.prompt = "Say stub-ok.";
  task.check = { command: "true", expectExit: 0 };
  writeFileSync(file, `${JSON.stringify(task, null, 2)}\n`);
}

function authRecord(root, {
  arms = ["vanilla"],
  tasks = ["typo"],
  models = [MODEL],
  reviewerModel = null,
  maxCells = 100,
  softTargetTokens = 1_000_000_000,
  perCellReservationTokens = 1,
  tasksDir = path.join(root, "tools", "bench", "tasks"),
} = {}) {
  return {
    version: 1,
    id: `iso-review-auth-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
    status: "active",
    scope: {
      runner: "pi",
      tasksDir,
      resultsRoot: path.join(root, "tools", "bench", "results"),
    },
    recordedAt: new Date(Date.now() - 60_000).toISOString(),
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    arms,
    models,
    tasks,
    maxCells,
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
    budget: { unit: "tokens", softTargetTokens, perCellReservationTokens },
    ...(reviewerModel ? { reviewerModel } : {}),
  };
}

function writeAuthRecord(root, record) {
  const file = path.join(root, TICKET_PATH);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `# fixture\n\n\`\`\`json bench-authorization\n${JSON.stringify(record, null, 2)}\n\`\`\`\n`);
}

function runInCheckout(checkout, args, env, { timeout = 30_000, asynchronously = false } = {}) {
  if (asynchronously) {
    return spawn(process.execPath, [checkout.cli, ...args], {
      cwd: checkout.root,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    });
  }
  const res = spawnSync(process.execPath, [checkout.cli, ...args], {
    cwd: checkout.root,
    env,
    encoding: "utf8",
    timeout,
  });
  return { status: res.status, stdout: res.stdout ?? "", stderr: res.stderr ?? "", signal: res.signal, error: res.error };
}

function isolatedArgs(state, extra = []) {
  return [
    "--state", state,
    "--tasks", "typo",
    "--models", MODEL,
    "--vanilla",
    "--isolated-review",
    "--env", `PI_ORCHESTRATOR_DELEGATION_CONFIG=${DELEGATION_ARG}`,
    ...extra,
  ];
}

function readRecord(checkout, state, task = "typo") {
  const file = path.join(checkout.resultsRoot, state, MODEL_DIR, `${task}.json`);
  assert.equal(existsSync(file), true, `expected result file ${file}`);
  return JSON.parse(readFileSync(file, "utf8"));
}

// Inside the bubblewrap PID namespace process.pid is the namespace PID, not
// the host PID. Locate every host process carrying this cell's unique env
// prefix (bwrap monitor/init and the sandboxed runner) via /proc instead.
function hostPidsWithEnvPrefix(prefix) {
  const pids = [];
  for (const entry of readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) continue;
    let environ;
    try {
      environ = readFileSync(`/proc/${entry}/environ`, "utf8");
    } catch {
      continue;
    }
    if (environ.split("\0").some((item) => item.startsWith(prefix))) pids.push(Number(entry));
  }
  return pids;
}

// --- eligibility and preflight (no model spawn) ---

test("--isolated-review rejects disallowed flags, env injection, user tasks, and dirty/oracle setups before isolate", () => {
  const stub = writeStub("fs.writeFileSync('spawn-marker', 'spawned');\\nemitSuccess();");
  const checkout = createCheckout({ stubPath: stub });
  const profile = makeTrustedProfile();
  const env = baseEnv(profile);
  const common = ["--state", "reject", "--tasks", "typo", "--models", MODEL, "--dry-run"];

  const externalTasks = scratchDir("external-tasks");
  const typoTask = JSON.parse(readFileSync(path.join(checkout.tasksDir, "typo.json"), "utf8"));
  writeFileSync(path.join(externalTasks, "typo.json"), JSON.stringify({ ...typoTask, id: "typo" }));
  const cases = [
    { label: "runner", args: [...common, "--isolated-review", "--runner", "claude"], match: /runner pi/i },
    { label: "repo", args: [...common, "--isolated-review", "--repo", checkout.root, "--env", `PI_ORCHESTRATOR_DELEGATION_CONFIG=${DELEGATION_ARG}`], match: /--repo/ },
    { label: "recheck", args: [...common, "--isolated-review", "--recheck", "--env", `PI_ORCHESTRATOR_DELEGATION_CONFIG=${DELEGATION_ARG}`], match: /--recheck/ },
    { label: "symlink-venv", args: [...common, "--isolated-review", "--symlink-venv", "--env", `PI_ORCHESTRATOR_DELEGATION_CONFIG=${DELEGATION_ARG}`], match: /--symlink-venv/ },
    { label: "allow-dirty", args: [...common, "--isolated-review", "--allow-dirty", "--env", `PI_ORCHESTRATOR_DELEGATION_CONFIG=${DELEGATION_ARG}`], match: /--allow-dirty|dirty/i },
    { label: "env PATH", args: [...common, "--isolated-review", "--env", "PATH=/tmp/evil", "--env", `PI_ORCHESTRATOR_DELEGATION_CONFIG=${DELEGATION_ARG}`], match: /arbitrary env|PATH/i },
    { label: "env agent dir", args: [...common, "--isolated-review", "--env", "PI_CODING_AGENT_DIR=/tmp/evil", "--env", `PI_ORCHESTRATOR_DELEGATION_CONFIG=${DELEGATION_ARG}`], match: /arbitrary env|PI_CODING_AGENT_DIR/i },
    { label: "missing delegation config", args: [...common, "--isolated-review"], match: /delegation config|PI_ORCHESTRATOR_DELEGATION_CONFIG/i },
    { label: "bad delegation path", args: [...common, "--isolated-review", "--env", `PI_ORCHESTRATOR_DELEGATION_CONFIG=${path.join(checkout.root, "outside.json")}`], match: /approved|wave21-typo-delegation/i },
    { label: "external tasks dir", args: [...common, "--isolated-review", "--tasks-dir", externalTasks, "--env", `PI_ORCHESTRATOR_DELEGATION_CONFIG=${DELEGATION_ARG}`], match: /built-in|user-defined|tasks-dir/i },
    { label: "non-isolated task", args: ["--state", "reject", "--tasks", "head-hash", "--models", MODEL, "--dry-run", "--isolated-review", "--env", `PI_ORCHESTRATOR_DELEGATION_CONFIG=${DELEGATION_ARG}`], match: /eligibility|isolatedWorktree/i },
  ];
  for (const entry of cases) {
    const res = runInCheckout(checkout, entry.args, env);
    assert.equal(res.status, 1, `${entry.label}: expected failure, got stdout=${res.stdout} stderr=${res.stderr}`);
    assert.match(res.stderr, entry.match, `${entry.label}: ${res.stderr}`);
  }

  // Oracle overlays are refused on an otherwise built-in task.
  const oracleTaskFile = path.join(checkout.tasksDir, "typo.json");
  const original = readFileSync(oracleTaskFile, "utf8");
  const parsed = JSON.parse(original);
  parsed.oracleCheck = { targetRef: "HEAD", overlayPaths: ["README.md"], command: "true" };
  writeFileSync(oracleTaskFile, `${JSON.stringify(parsed, null, 2)}\n`);
  const oracleRes = runInCheckout(checkout, [...common, "--isolated-review", "--env", `PI_ORCHESTRATOR_DELEGATION_CONFIG=${DELEGATION_ARG}`], env);
  assert.equal(oracleRes.status, 1, oracleRes.stderr);
  assert.match(oracleRes.stderr, /oracle/i);
  writeFileSync(oracleTaskFile, original);

  // Unsafe session symlink is rejected before any reservation/spawn.
  const stateSymlink = "reject-symlink";
  const modelRoot = path.join(checkout.resultsRoot, stateSymlink, MODEL_DIR);
  mkdirSync(modelRoot, { recursive: true });
  const outside = scratchDir("outside-session");
  symlinkSync(outside, path.join(modelRoot, "sessions"));
  const symlinkRes = runInCheckout(
    checkout,
    [...common.filter((arg) => !(arg === "reject" || arg === "--state")), "--state", stateSymlink, "--isolated-review", "--env", `PI_ORCHESTRATOR_DELEGATION_CONFIG=${DELEGATION_ARG}`],
    env,
  );
  assert.equal(symlinkRes.status, 1, `unsafe session symlink must fail: ${symlinkRes.stderr}`);
  assert.match(symlinkRes.stderr, /unsafe session link/i);
  assert.equal(existsSync(path.join(outside, "typo")), false, "unsafe session link target must not be touched");
});

function assertNoResultDir(checkout, state) {
  const dir = path.join(checkout.resultsRoot, state, MODEL_DIR);
  assert.equal(existsSync(path.join(dir, "typo.json")), false, "rejected cell must not write a result");
}

test("--isolated-review validates availability before reservation and preserves the authorization gate", () => {
  const stub = writeStub(`fs.writeFileSync(${JSON.stringify(path.join(scratchDir("unused"), "marker"))}, "spawned");`);
  const mock = createCheckout({ mockUnavailable: true });
  const profile = makeTrustedProfile();
  const env = baseEnv(profile);
  writeAuthRecord(mock.root, authRecord(mock.root));
  const mockDry = runInCheckout(mock, [...isolatedArgs("mock-dry"), "--dry-run"], env);
  assert.equal(mockDry.status, 1);
  assert.match(mockDry.stderr, /mocked unavailable|isolation/i);
  const mockLive = runInCheckout(mock, isolatedArgs("mock-live"), env);
  assert.equal(mockLive.status, 1);
  assert.match(mockLive.stderr, /mocked unavailable|isolation/i);
  assertNoResultDir(mock, "mock-live");
  const ledgerDir = path.join(mock.resultsRoot, ".authorization");
  assert.equal(existsSync(ledgerDir) ? readdirSync(ledgerDir).length : 0, 0, "validation failure must happen before reservation/ledger write");

  const checkout = createCheckout({ stubPath: stub });
  const noAuth = runInCheckout(checkout, isolatedArgs("no-auth"), env);
  assert.equal(noAuth.status, 1);
  assert.match(noAuth.stderr, /authorization-record-missing|authorization/i);
  assertNoResultDir(checkout, "no-auth");
  const ledgerDir2 = path.join(checkout.resultsRoot, ".authorization");
  assert.equal(existsSync(ledgerDir2) ? readdirSync(ledgerDir2).length : 0, 0, "auth refusal must not reserve or spawn");
});

test("--isolated-review dry-run prints only eligible built-in cells and stays token-free", { skip: REAL_BWRAP ? false : REAL_BWRAP_REASON }, () => {
  const checkout = createCheckout({ mockUnavailable: false });
  const profile = makeTrustedProfile();
  const env = baseEnv(profile);
  const res = runInCheckout(checkout, [...isolatedArgs("dry-state"), "--dry-run"], env);
  assert.equal(res.status, 0, res.stderr || res.stdout);
  assert.match(res.stdout, /\ttypo\t/);
  assert.match(res.stdout, /1 cell\(s\)/);
  assert.equal(existsSync(path.join(checkout.resultsRoot, "dry-state")), false, "dry-run must not create result state");
});

// --- live isolated cells with real bubblewrap + synthetic offline stub ---

test("--isolated-review runs a live built-in task with real bwrap, stub pi, durable evidence, stable finalReview, and sole agentDir accounting", { skip: REAL_BWRAP ? false : REAL_BWRAP_REASON }, () => {
  const stub = writeStub(`
writeParentSession("iso-parent-1");
writeWorker("iso-parent-1", "run-1", "child-1", 10);
fs.writeFileSync("docs/guide.md", ${JSON.stringify(GUIDE_FIXED)});
fs.writeFileSync(path.join(sessionDir, "probe.json"), JSON.stringify({
  cwd: process.cwd(),
  pid: process.pid,
  piAgentDir: process.env.PI_CODING_AGENT_DIR,
  delegation: process.env.PI_ORCHESTRATOR_DELEGATION_CONFIG,
  ambient: process.env.PI_BENCH_TEST_AMBIENT_SECRET ?? null,
  path: process.env.PATH,
  outsidePrior: (() => {
    try { return fs.readFileSync(path.join(sessionDir, "..", "prior-evidence.jsonl"), "utf8"); }
    catch { return null; }
  })(),
}));
emitSuccess("stub-ok");
`);
  const checkout = createCheckout({ stubPath: stub });
  const profile = makeTrustedProfile();
  const env = baseEnv(profile, { PI_BENCH_TEST_AMBIENT_SECRET: "ambient-sentinel-not-a-credential" });
  writeAuthRecord(checkout.root, authRecord(checkout.root));

  // Grading runs inside the check sandbox with no agent/ambient environment.
  const taskFile = path.join(checkout.tasksDir, "typo.json");
  const task = JSON.parse(readFileSync(taskFile, "utf8"));
  task.check.command = `test -z "\${PI_CODING_AGENT_DIR:-}" && test -z "\${PI_BENCH_TEST_AMBIENT_SECRET:-}" && ${task.check.command}`;
  writeFileSync(taskFile, `${JSON.stringify(task, null, 2)}\n`);

  // Prior same-task evidence beside the fresh parent session directory must
  // stay outside the sandbox and remain byte-for-byte untouched.
  const stateDir = path.join(checkout.resultsRoot, "live-iso", MODEL_DIR);
  const sessionDir = path.join(stateDir, "sessions", "typo");
  const priorFile = path.join(stateDir, "sessions", "prior-evidence.jsonl");
  const priorBytes = '{"type":"session","id":"prior-outside"}\n';
  mkdirSync(path.dirname(priorFile), { recursive: true });
  writeFileSync(priorFile, priorBytes);

  const res = runInCheckout(checkout, isolatedArgs("live-iso"), env);
  assert.equal(res.status, 0, `stderr:\n${res.stderr}\nstdout:\n${res.stdout}`);
  const record = readRecord(checkout, "live-iso");
  assert.equal(record.protocol.isolation, "bwrap-v1");
  assert.equal(record.status, "accepted", JSON.stringify(record.acceptanceReasons));
  assert.equal(record.overallPassed, true);
  assert.equal(record.check.passed, true);
  assert.equal(record.answer, "stub-ok");
  assert.match(record.finalReview.candidateDigest, /^[0-9a-f]{64}$/);
  assert.equal(record.finalReview.postCheckDigest, record.finalReview.candidateDigest);
  assert.deepEqual(record.finalReview, {
    required: true,
    candidateDigest: record.finalReview.candidateDigest,
    postCheckDigest: record.finalReview.candidateDigest,
    status: "pending",
  });
  assert.equal(record.metrics.tokens, 52, "parent 42 + isolated worker 10");
  assert.equal(record.metrics.subagentTokens, 10, "ambient profile worker tokens must not be counted");
  assert.equal(record.metrics.subagentSessionCount, 1);
  assert.equal(record.accounting.tokens.known, true);
  assert.equal(record.accounting.tokens.total, 52);
  assert.equal(record.accounting.parent.identity, "fixture/model");
  assert.equal(typeof record.agentDir, "string");
  assert.equal(existsSync(record.agentDir), true, "durable worker agent dir must remain");
  assert.equal(existsSync(path.join(record.agentDir, "subagents", "iso-parent-1", "run-1", "session", "2026-01-01T00-00-01-000Z_child-1.jsonl")), true);
  assert.equal(readFileSync(priorFile, "utf8"), priorBytes, "outside prior evidence must remain untouched");
  assert.equal(lstatSync(record.agentDir).isDirectory(), true);
  assert.equal(lstatSync(sessionDir).isDirectory(), true);

  const probe = JSON.parse(readFileSync(path.join(sessionDir, "probe.json"), "utf8"));
  assert.notEqual(probe.cwd, checkout.root);
  assert.match(probe.cwd, /bench-wt-/);
  assert.equal(probe.piAgentDir, record.agentDir);
  assert.equal(probe.delegation, path.join(checkout.root, "tools", "bench", "fixtures", "wave21-typo-delegation.json"));
  assert.equal(probe.ambient, null, "ambient sentinel must not enter sandbox");
  assert.equal(probe.path, "/usr/bin:/bin");
  assert.equal(probe.outsidePrior, null, "prior same-task evidence outside the session mount must stay inaccessible");

  // A completed cell is still resumable/skipped even though its durable
  // session directory is now occupied; no old evidence is remounted.
  const resultPath = path.join(checkout.resultsRoot, "live-iso", MODEL_DIR, "typo.json");
  const savedBytes = readFileSync(resultPath);
  const resumed = runInCheckout(checkout, isolatedArgs("live-iso"), env);
  assert.equal(resumed.status, 0, resumed.stderr || resumed.stdout);
  assert.deepEqual(readFileSync(resultPath), savedBytes, "resume skip must not rewrite the saved result");

  // End-to-end real seam: saved bwrap cell -> fresh fixture copy with matching
  // modes -> review prepare -> detached Ed25519 sign in test -> review verify.
  const reviewWorkspace = path.join(scratchDir("review-workspace"), "typo");
  cpSync(path.join(checkout.root, "tools", "bench", "fixtures", "typo"), reviewWorkspace, { recursive: true });
  writeFileSync(path.join(reviewWorkspace, "docs", "guide.md"), GUIDE_FIXED);
  assert.equal(
    candidateDigest(reviewWorkspace),
    record.finalReview.candidateDigest,
    "fresh fixture copy must match the saved candidate tree digest and exact modes",
  );
  const reviewScratch = scratchDir("review");
  const reviewEnv = baseEnv(profile);
  const reviewCli = path.join(checkout.root, "tools", "bench", "review.mjs");
  const prepared = spawnSync(
    process.execPath,
    [reviewCli, "prepare", "--result", resultPath, "--workspace", reviewWorkspace, "--role", "reviewer", "--decision", "approve"],
    { cwd: checkout.root, env: reviewEnv, timeout: 30_000 },
  );
  assert.equal(prepared.status, 0, `review prepare failed: ${prepared.stderr?.toString("utf8") ?? ""}`);
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  const publicKeyPath = path.join(reviewScratch, "reviewer.pub.pem");
  writeFileSync(publicKeyPath, publicKey.export({ type: "spki", format: "pem" }));
  const signaturePath = path.join(reviewScratch, "statement.sig");
  writeFileSync(signaturePath, crypto.sign(null, prepared.stdout, privateKey));
  const verified = spawnSync(
    process.execPath,
    [
      reviewCli,
      "verify",
      "--result", resultPath,
      "--workspace", reviewWorkspace,
      "--public-key", publicKeyPath,
      "--signature", signaturePath,
      "--role", "reviewer",
      "--decision", "approve",
    ],
    { cwd: checkout.root, env: reviewEnv, timeout: 30_000 },
  );
  assert.equal(verified.status, 0, verified.stdout?.toString("utf8") ?? verified.stderr?.toString("utf8"));
  const verdict = JSON.parse(verified.stdout.toString("utf8"));
  assert.equal(verdict.verified, true);
  assert.equal(verdict.attestationAuthentic, true);
  assert.equal(verdict.status, "passed");
  assert.equal(verdict.task, "typo");
  assert.equal(verdict.role, "reviewer");
  assert.equal(verdict.decision, "approve");
  assert.equal(verdict.candidateDigest, record.finalReview.candidateDigest);
  assert.equal(verdict.postCheckDigest, record.finalReview.postCheckDigest);
  assert.deepEqual(readFileSync(resultPath), savedBytes, "review seam must not modify saved result");
});

test("--isolated-review fails closed before reservation on occupied sessionDir and preserves prior bytes", () => {
  const marker = path.join(scratchDir("occupied-marker"), "spawned");
  const stub = writeStub(`fs.writeFileSync(${JSON.stringify(marker)}, "spawned");\nemitSuccess();`);
  const checkout = createCheckout({ stubPath: stub });
  const profile = makeTrustedProfile();
  const env = baseEnv(profile);
  writeAuthRecord(checkout.root, authRecord(checkout.root));
  const stateDir = path.join(checkout.resultsRoot, "occupied-iso", MODEL_DIR);
  const sessionDir = path.join(stateDir, "sessions", "typo");
  mkdirSync(sessionDir, { recursive: true });
  const priorPath = path.join(sessionDir, "prior-evidence.jsonl");
  const prior = '{"type":"session","id":"prior-occupied"}\n';
  writeFileSync(priorPath, prior);

  const res = runInCheckout(checkout, isolatedArgs("occupied-iso"), env);
  assert.equal(res.status, 1, `occupied sessionDir must fail: stdout=${res.stdout} stderr=${res.stderr}`);
  assert.match(res.stderr, /occupied session/i);
  assert.equal(existsSync(path.join(stateDir, "typo.json")), false, "occupied rejection must not write a result");
  assert.equal(existsSync(marker), false, "occupied rejection must not spawn the model");
  assert.equal(readFileSync(priorPath, "utf8"), prior, "older session bytes must be preserved");
  const ledgerDir = path.join(checkout.resultsRoot, ".authorization");
  assert.equal(existsSync(ledgerDir) ? readdirSync(ledgerDir).length : 0, 0, "occupied rejection must happen before reservation/ledger");
});

test("--isolated-review fails closed on timeout but still writes the cell with unknown usage and durable evidence", { skip: REAL_BWRAP ? false : REAL_BWRAP_REASON }, () => {
  const stub = writeStub(`
writeParentSession("iso-parent-timeout");
writeWorker("iso-parent-timeout", "run-1", "child-t", 7);
fs.writeFileSync("docs/guide.md", ${JSON.stringify(GUIDE_FIXED)});
fs.writeFileSync(path.join(sessionDir, "stub.pid"), String(process.pid));
console.log(JSON.stringify({ type: "agent_start" }));
console.log(JSON.stringify({ type: "message_end", message: { role: "assistant", provider, model: modelId, content: [{ type: "text", text: "partial-ok" }, { type: "toolCall", id: "call-t", name: "subagent", arguments: { role: "coder" } }], usage: { input: 30, output: 12, cacheRead: 0, cacheWrite: 0, totalTokens: 42, cost: { total: 0.001 } } } }));
setInterval(() => {}, 1000);
`);
  const timeoutCheckout = createCheckout({ stubPath: stub });
  const pidFile = path.join(timeoutCheckout.resultsRoot, "timeout-iso", MODEL_DIR, "sessions", "typo", "stub.pid");
  const timeoutProfile = makeTrustedProfile();
  const timeoutEnv = baseEnv(timeoutProfile);
  writeAuthRecord(timeoutCheckout.root, authRecord(timeoutCheckout.root));

  const res = runInCheckout(timeoutCheckout, isolatedArgs("timeout-iso", ["--timeout", "400"]), timeoutEnv);
  assert.equal(res.status, 0, `a timeout is cell data, not a harness crash: ${res.stderr}`);
  const record = readRecord(timeoutCheckout, "timeout-iso");
  assert.equal(record.timedOut, true);
  assert.equal(record.status, "timeout");
  assert.equal(record.overallPassed, false);
  assert.equal(record.accounting.tokens.known, false);
  assert.equal(record.accounting.tokens.total, null);
  assert.equal(record.accounting.tokens.observedParentTokens, 42);
  assert.ok(record.accounting.tokens.unknownReasons.includes("parent-usage-unknown"));
  assert.equal(record.metrics.tokens, 49, "observed partial parent 42 + durable worker 7 may remain visible, never as proven usage");
  assert.equal(record.finalReview.required, true);
  assert.equal(record.finalReview.status, "failed");
  assert.equal(record.finalReview.ineligible, true);
  assert.equal(record.finalReview.candidateDigest, record.finalReview.postCheckDigest);
  assert.equal(record.check.passed, true, "grading still evaluated the candidate");
  assert.ok(record.acceptanceReasons.includes("final-review-failed"));
  assert.equal(existsSync(record.agentDir), true, "durable agent dir retained after timeout");
  assert.equal(existsSync(path.join(record.agentDir, "subagents", "iso-parent-timeout", "run-1", "session", "2026-01-01T00-00-01-000Z_child-t.jsonl")), true);
  const pid = Number(readFileSync(pidFile, "utf8").trim());
  assert.ok(Number.isInteger(pid) && pid > 0, "timeout stub must have started");
  const workerEnvPrefix = `PI_CODING_AGENT_DIR=${path.join(timeoutCheckout.resultsRoot, "timeout-iso", MODEL_DIR, "sessions", ".workers-typo-")}`;
  assert.deepEqual(hostPidsWithEnvPrefix(workerEnvPrefix), [], "timed-out sandbox process must be terminated");
  const worktrees = git(path.join(timeoutCheckout.root, ".worktrees", "bench-fixtures", "typo"), "worktree", "list", "--porcelain")
    .split("\n").filter((line) => line.startsWith("worktree "));
  assert.equal(worktrees.length, 1, "temporary worktree must be cleaned up");
});

test("--isolated-review marks candidate changes during grading as visibly ineligible and not accepted", { skip: REAL_BWRAP ? false : REAL_BWRAP_REASON }, () => {
  const stub = writeStub(`
writeParentSession("iso-parent-changed");
writeWorker("iso-parent-changed", "run-1", "child-c", 5);
fs.writeFileSync("docs/guide.md", ${JSON.stringify(GUIDE_FIXED)});
emitSuccess("stub-ok");
`);
  const checkout = createCheckout({ stubPath: stub });
  const profile = makeTrustedProfile();
  const env = baseEnv(profile);
  const taskFile = path.join(checkout.tasksDir, "typo.json");
  const task = JSON.parse(readFileSync(taskFile, "utf8"));
  task.check.command = `${task.check.command} && printf 'mutated-after-check\\n' >> docs/guide.md`;
  writeFileSync(taskFile, `${JSON.stringify(task, null, 2)}\n`);
  writeAuthRecord(checkout.root, authRecord(checkout.root));

  const res = runInCheckout(checkout, isolatedArgs("changed-iso"), env);
  assert.equal(res.status, 0, res.stderr || res.stdout);
  const record = readRecord(checkout, "changed-iso");
  assert.equal(record.finalReview.status, "changed");
  assert.equal(record.finalReview.ineligible, true);
  assert.notEqual(record.finalReview.candidateDigest, record.finalReview.postCheckDigest);
  assert.equal(record.overallPassed, false);
  assert.notEqual(record.status, "accepted");
  assert.ok(record.acceptanceReasons.includes("final-review-changed"));
  assert.equal(record.check.passed, true, "even a passing check cannot accept a changed candidate");
});

test("--isolated-review marks an unsafe/symlink candidate as unavailable, writes the cell, and never accepts it", { skip: REAL_BWRAP ? false : REAL_BWRAP_REASON }, () => {
  const stub = writeStub(`
writeParentSession("iso-parent-symlink");
writeWorker("iso-parent-symlink", "run-1", "child-l", 5);
fs.writeFileSync("docs/guide.md", ${JSON.stringify(GUIDE_FIXED)});
fs.symlinkSync("docs/guide.md", "candidate-link.md");
emitSuccess("stub-ok");
`);
  const checkout = createCheckout({ stubPath: stub });
  const profile = makeTrustedProfile();
  const env = baseEnv(profile);
  writeAuthRecord(checkout.root, authRecord(checkout.root));

  const res = runInCheckout(checkout, isolatedArgs("symlink-iso"), env);
  assert.equal(res.status, 0, res.stderr || res.stdout);
  const record = readRecord(checkout, "symlink-iso");
  assert.equal(record.finalReview.status, "unavailable");
  assert.equal(record.finalReview.ineligible, true);
  assert.equal(record.finalReview.candidateDigest, null);
  assert.equal(record.finalReview.postCheckDigest, null);
  assert.equal(record.overallPassed, false);
  assert.notEqual(record.status, "accepted");
  assert.ok(record.acceptanceReasons.includes("final-review-unavailable"));
  assert.equal(record.check.passed, true);
});

test("--isolated-review SIGTERM kills the sandbox process group and preserves durable worker evidence", { skip: REAL_BWRAP ? false : REAL_BWRAP_REASON }, async () => {
  const stub = writeStub(`
writeParentSession("iso-parent-sigterm");
writeWorker("iso-parent-sigterm", "run-1", "child-s", 5);
fs.writeFileSync(path.join(sessionDir, "stub.pid"), String(process.pid));
setInterval(() => {}, 1000);
`);
  const checkout = createCheckout({ stubPath: stub });
  const pidFile = path.join(checkout.resultsRoot, "sigterm-iso", MODEL_DIR, "sessions", "typo", "stub.pid");
  const workerEnvPrefix = `PI_CODING_AGENT_DIR=${path.join(checkout.resultsRoot, "sigterm-iso", MODEL_DIR, "sessions", ".workers-typo-")}`;
  const profile = makeTrustedProfile();
  const env = baseEnv(profile);
  writeAuthRecord(checkout.root, authRecord(checkout.root));
  const args = isolatedArgs("sigterm-iso");

  const child = runInCheckout(checkout, args, env, { asynchronously: true });
  if (child.pid) PIDS.push(child.pid);
  let childOutput = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => { childOutput += chunk; });
  child.stderr.on("data", (chunk) => { childOutput += chunk; });

  const deadline = Date.now() + 15_000;
  let stubPid = null;
  while (Date.now() < deadline) {
    try {
      const raw = readFileSync(pidFile, "utf8").trim();
      if (raw && hostPidsWithEnvPrefix(workerEnvPrefix).length > 0) { stubPid = Number(raw); break; }
    } catch { /* not ready */ }
    await new Promise((r) => setTimeout(r, 30));
  }
  assert.ok(stubPid && Number.isInteger(stubPid), `stub did not start:\n${childOutput}`);
  assert.ok(hostPidsWithEnvPrefix(workerEnvPrefix).length > 0, `sandbox host processes missing:\n${childOutput}`);

  child.kill("SIGTERM");
  await new Promise((resolve) => child.once("close", resolve));

  const reapDeadline = Date.now() + 3000;
  let alive = hostPidsWithEnvPrefix(workerEnvPrefix).length > 0;
  while (alive && Date.now() < reapDeadline) {
    await new Promise((r) => setTimeout(r, 25));
    alive = hostPidsWithEnvPrefix(workerEnvPrefix).length > 0;
  }
  assert.equal(alive, false, "sandbox stub process must be terminated on SIGTERM");

  // Durable worker evidence and parent session evidence survive termination.
  const sessionParent = path.join(checkout.resultsRoot, "sigterm-iso", MODEL_DIR, "sessions");
  const taskDirs = readdirSync(sessionParent, { withFileTypes: true }).filter((e) => e.isDirectory() && e.name.startsWith(".workers-typo-"));
  assert.equal(taskDirs.length, 1, "durable worker agent dir should remain in sessions parent");
  const workerFile = path.join(
    sessionParent,
    taskDirs[0].name,
    "subagents",
    "iso-parent-sigterm",
    "run-1",
    "session",
    "2026-01-01T00-00-01-000Z_child-s.jsonl",
  );
  assert.equal(existsSync(workerFile), true, "worker evidence must be durable across forced termination");
  const sessionFile = path.join(sessionParent, "typo", "2026-01-01T00-00-00-000Z_iso-parent-sigterm.jsonl");
  assert.equal(existsSync(sessionFile), true, "parent session evidence must be durable across forced termination");
  const worktrees = git(path.join(checkout.root, ".worktrees", "bench-fixtures", "typo"), "worktree", "list", "--porcelain")
    .split("\n").filter((line) => line.startsWith("worktree "));
  assert.equal(worktrees.length, 1, "signal cleanup must remove the temporary worktree");
});

// --- inline Grok review integration with real bubblewrap, real inline-review, synthetic pi ---

function grokIsolatedArgs(state, tasks, extra = []) {
  return [
    "--state", state,
    "--tasks", tasks,
    "--models", MODEL,
    "--vanilla",
    "--isolated-review",
    "--grok-review",
    "--tasks-dir", "tools/bench/supplemental/tasks",
    "--env", `PI_ORCHESTRATOR_DELEGATION_CONFIG=${DELEGATION_ARG}`,
    ...extra,
  ];
}

function writeReviewedModelStub() {
  return writeStub(`
writeParentSession("iso-review-parent");
writeWorker("iso-review-parent", "run-1", "child-review", 10);
emitSuccess("stub-ok");
`);
}

test("--isolated-review --grok-review commits one-cell combined usage and restart-validates both approve and authentic reject", { skip: REAL_BWRAP ? false : REAL_BWRAP_REASON }, () => {
  const taskA = "supplemental-retry-bug";
  const taskB = "supplemental-feature-cache";
  const CELL_TOKENS = 52;
  const REVIEW_TOKENS = 42;
  const COMBINED_TOKENS = CELL_TOKENS + REVIEW_TOKENS;
  for (const decision of ["approve", "reject"]) {
    const state = `grok-one-${decision}`;
    const reviewStub = writeReviewStub(decision);
    const checkout = createCheckout({
      stubPath: writeReviewedModelStub(),
      reviewPiPath: reviewStub.path,
    });
    const profile = makeTrustedProfile();
    const home = scratchDir(`grok-one-home-${decision}`);
    const env = baseEnv(profile, { HOME: home });
    simplifySupplementalTask(checkout, taskA);
    simplifySupplementalTask(checkout, taskB);
    const auth = authRecord(checkout.root, {
      tasks: [taskA, taskB],
      models: [MODEL],
      arms: ["vanilla"],
      tasksDir: path.join(checkout.root, "tools", "bench", "supplemental", "tasks"),
      reviewerModel: APPROVED_REVIEWER_MODEL,
      maxCells: 2,
      softTargetTokens: COMBINED_TOKENS,
      perCellReservationTokens: 10,
    });
    writeAuthRecord(checkout.root, auth);

    const first = runInCheckout(checkout, grokIsolatedArgs(state, taskA), env);
    assert.equal(first.status, 0, `${decision}: ${first.stderr}\n${first.stdout}`);

    const calls = readReviewCalls(reviewStub.marker);
    assert.equal(calls.length, 1, `${decision}: one review dispatch`);
    assert.equal(calls[0].task, taskA, decision);
    assert.equal(calls[0].role, "reviewer", decision);
    assert.equal(calls[0].decision, decision, decision);
    assert.match(calls[0].nonce, /^[0-9a-f]{48}$/);

    const record = readRecord(checkout, state, taskA);
    assert.equal(record.status, "accepted", decision);
    assert.equal(record.runnerStatus, "completed", decision);
    assert.equal(record.exitCode, 0, decision);
    assert.equal(record.overallPassed, true, decision);
    assert.equal(typeof record.wallMs, "number", decision);
    assert.ok(record.wallMs >= 0, `${decision}: wallMs must be recorded`);
    assert.ok(Number.isFinite(Date.parse(record.startedAt)), `${decision}: startedAt must be valid`);
    assert.equal(record.accounting.tokens.known, true, decision);
    assert.equal(record.accounting.tokens.total, CELL_TOKENS, decision);
    assert.equal(record.finalReview.required, true, decision);
    assert.equal(record.finalReview.status, "pending", decision);
    const reviewState = evaluateCellReview(record);
    assert.equal(reviewState.pending, true, decision);
    assert.equal(reviewState.gatePassed, false, `${decision}: pending saved result is not a verified win`);
    assert.equal(reviewState.independentlyVerified, false, decision);

    const paths = authorizationLedgerPaths(checkout.root, auth.id);
    const ledger = JSON.parse(readFileSync(paths.ledgerPath, "utf8"));
    assert.equal(ledger.pending, null, `${decision}: committed cell clears pending`);
    assert.equal(ledger.committed.length, 1, `${decision}: one committed cell`);
    assert.equal(ledger.usedCells.length, 1, decision);
    const entry = ledger.committed[0];
    assert.equal(entry.cellKey, authorizationCellKey({ runner: "pi", arm: "vanilla", model: MODEL, task: taskA }));
    assert.equal(entry.task, taskA, decision);
    assert.equal(entry.resultPath, path.relative(checkout.resultsRoot, path.join(checkout.resultsRoot, state, MODEL_DIR, `${taskA}.json`)), decision);
    assert.equal(entry.usage.known, true, decision);
    assert.equal(entry.usage.totalTokens, COMBINED_TOKENS, `${decision}: combined cell plus review usage`);
    assert.equal(entry.review.reviewTokens, REVIEW_TOKENS, decision);
    assert.equal(entry.review.receipt.decision, decision, decision);
    const expectedApproved = decision === "approve";
    assert.equal(entry.review.verification.approved, expectedApproved, decision);
    assert.equal(entry.review.verification.verified, expectedApproved, decision);
    assert.equal(entry.review.verification.authentic, true, decision);
    assert.equal(entry.review.verification.status, expectedApproved ? "approved" : "rejected", decision);
    assert.deepEqual(
      entry.review.verification.reasons,
      expectedApproved ? [] : ["decision-reject"],
      decision,
    );
    assert.equal(typeof entry.overrun?.flag, "boolean", decision);

    // Restart: the committed approve or authentic rejection reconciles
    // successfully, then stops on the exact combined budget before the next spawn.
    const second = runInCheckout(checkout, grokIsolatedArgs(state, `${taskA},${taskB}`), env);
    assert.equal(second.status, 1, `${decision}: restart must stop on budget\n${second.stderr}\n${second.stdout}`);
    assert.doesNotMatch(second.stderr, /authorization-ledger-invalid/, `${decision}: ${second.stderr}`);
    assert.match(second.stderr, /budget-exhausted/, `${decision}: ${second.stderr}`);
    assert.equal(readReviewCalls(reviewStub.marker).length, 1, `${decision}: restart must not dispatch review`);
    assert.equal(
      existsSync(path.join(checkout.resultsRoot, state, MODEL_DIR, `${taskB}.json`)),
      false,
      `${decision}: later cell must remain unrun after budget stop`,
    );
    const ledgerAfter = JSON.parse(readFileSync(paths.ledgerPath, "utf8"));
    assert.equal(ledgerAfter.pending, null, decision);
    assert.equal(ledgerAfter.committed.length, 1, decision);
  }
});

test("--isolated-review --grok-review authentic reject commits verified negative evidence and allows the next cell", { skip: REAL_BWRAP ? false : REAL_BWRAP_REASON }, () => {
  const taskA = "supplemental-retry-bug";
  const taskB = "supplemental-feature-cache";
  const state = "grok-reject-next";
  const reviewStub = writeReviewStub("reject");
  const checkout = createCheckout({
    stubPath: writeReviewedModelStub(),
    reviewPiPath: reviewStub.path,
  });
  const profile = makeTrustedProfile();
  const env = baseEnv(profile, { HOME: scratchDir("grok-reject-next-home") });
  simplifySupplementalTask(checkout, taskA);
  simplifySupplementalTask(checkout, taskB);
  const auth = authRecord(checkout.root, {
    tasks: [taskA, taskB],
    models: [MODEL],
    arms: ["vanilla"],
    tasksDir: path.join(checkout.root, "tools", "bench", "supplemental", "tasks"),
    reviewerModel: APPROVED_REVIEWER_MODEL,
    maxCells: 2,
    softTargetTokens: 10_000,
    perCellReservationTokens: 100,
  });
  writeAuthRecord(checkout.root, auth);

  const res = runInCheckout(checkout, grokIsolatedArgs(state, `${taskA},${taskB}`), env);
  assert.equal(res.status, 0, `authentic reject must not stop the run\n${res.stderr}\n${res.stdout}`);
  const calls = readReviewCalls(reviewStub.marker);
  assert.deepEqual(calls.map((call) => call.task), [taskA, taskB], "both cells must be dispatched in order");
  for (const task of [taskA, taskB]) {
    const record = readRecord(checkout, state, task);
    assert.equal(record.status, "accepted", task);
    assert.equal(record.finalReview.status, "pending", task);
    const reviewState = evaluateCellReview(record);
    assert.equal(reviewState.gatePassed, false, `${task}: rejected review is not a verified win`);
    assert.equal(reviewState.independentlyVerified, false, task);
  }
  const ledger = JSON.parse(
    readFileSync(authorizationLedgerPaths(checkout.root, auth.id).ledgerPath, "utf8"),
  );
  assert.equal(ledger.pending, null, "both promised cells commit and clear pending");
  assert.equal(ledger.committed.length, 2, "authentic reject commits like a grader failure");
  assert.equal(ledger.usedCells.length, 2, "both cells are consumed exactly once");
  for (const entry of ledger.committed) {
    const record = readRecord(checkout, state, entry.task);
    assert.equal(entry.usage.known, true, entry.task);
    assert.equal(entry.usage.totalTokens, record.accounting.tokens.total + 42, entry.task);
    assert.equal(entry.review.reviewTokens, 42, entry.task);
    assert.equal(entry.review.receipt.decision, "reject", entry.task);
    assert.equal(entry.review.verification.approved, false, entry.task);
    assert.equal(entry.review.verification.verified, false, entry.task);
    assert.equal(entry.review.verification.authentic, true, entry.task);
    assert.equal(entry.review.verification.status, "rejected", entry.task);
    assert.deepEqual(entry.review.verification.reasons, ["decision-reject"], entry.task);
  }
});
