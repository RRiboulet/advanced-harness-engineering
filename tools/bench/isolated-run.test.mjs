// Integration tests for `run.mjs --isolated` workflow sandbox cells and the
// offline/manual `--isolated-review` compatibility flag.
//
// These tests are offline and synthetic: real bubblewrap isolation when the
// host supports it, a local stub `pi` executable (bound into the sandbox in a
// temporary checkout), temporary git fixtures and a temporary authorization
// record. No provider/network call, real model, credential, or secret is used.
// Historical results are never read or modified.

import assert from "node:assert/strict";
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

function createCheckout({ stubPath = null, mockUnavailable = false } = {}) {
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
  return {
    root,
    cli: path.join(root, "tools", "bench", "run.mjs"),
    resultsRoot: path.join(root, "tools", "bench", "results"),
    tasksDir: path.join(root, "tools", "bench", "tasks"),
  };
}

function authRecord(root, { arms = ["vanilla"], tasks = ["typo"], models = [MODEL] } = {}) {
  return {
    version: 1,
    id: `iso-review-auth-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
    status: "active",
    scope: {
      runner: "pi",
      tasksDir: path.join(root, "tools", "bench", "tasks"),
      resultsRoot: path.join(root, "tools", "bench", "results"),
    },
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

function isolatedArgs(state, extra = [], flag = "--isolated") {
  return [
    "--state", state,
    "--tasks", "typo",
    "--models", MODEL,
    "--vanilla",
    flag,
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

test("--isolated rejects disallowed flags, env injection, user tasks, and dirty/oracle setups before isolate", () => {
  const stub = writeStub("fs.writeFileSync('spawn-marker', 'spawned');\\nemitSuccess();");
  const checkout = createCheckout({ stubPath: stub });
  const profile = makeTrustedProfile();
  const env = baseEnv(profile);
  const common = ["--state", "reject", "--tasks", "typo", "--models", MODEL, "--dry-run"];

  const externalTasks = scratchDir("external-tasks");
  const typoTask = JSON.parse(readFileSync(path.join(checkout.tasksDir, "typo.json"), "utf8"));
  writeFileSync(path.join(externalTasks, "typo.json"), JSON.stringify({ ...typoTask, id: "typo" }));
  const cases = [
    { label: "runner", args: [...common, "--isolated", "--runner", "claude"], match: /runner pi/i },
    { label: "repo", args: [...common, "--isolated", "--repo", checkout.root, "--env", `PI_ORCHESTRATOR_DELEGATION_CONFIG=${DELEGATION_ARG}`], match: /--repo/ },
    { label: "recheck", args: [...common, "--isolated", "--recheck", "--env", `PI_ORCHESTRATOR_DELEGATION_CONFIG=${DELEGATION_ARG}`], match: /--recheck/ },
    { label: "symlink-venv", args: [...common, "--isolated", "--symlink-venv", "--env", `PI_ORCHESTRATOR_DELEGATION_CONFIG=${DELEGATION_ARG}`], match: /--symlink-venv/ },
    { label: "allow-dirty", args: [...common, "--isolated", "--allow-dirty", "--env", `PI_ORCHESTRATOR_DELEGATION_CONFIG=${DELEGATION_ARG}`], match: /--allow-dirty|dirty/i },
    { label: "env PATH", args: [...common, "--isolated", "--env", "PATH=/tmp/evil", "--env", `PI_ORCHESTRATOR_DELEGATION_CONFIG=${DELEGATION_ARG}`], match: /arbitrary env|PATH/i },
    { label: "env agent dir", args: [...common, "--isolated", "--env", "PI_CODING_AGENT_DIR=/tmp/evil", "--env", `PI_ORCHESTRATOR_DELEGATION_CONFIG=${DELEGATION_ARG}`], match: /arbitrary env|PI_CODING_AGENT_DIR/i },
    { label: "missing delegation config", args: [...common, "--isolated"], match: /delegation config|PI_ORCHESTRATOR_DELEGATION_CONFIG/i },
    { label: "bad delegation path", args: [...common, "--isolated", "--env", `PI_ORCHESTRATOR_DELEGATION_CONFIG=${path.join(checkout.root, "outside.json")}`], match: /approved|wave21-typo-delegation/i },
    { label: "external tasks dir", args: [...common, "--isolated", "--tasks-dir", externalTasks, "--env", `PI_ORCHESTRATOR_DELEGATION_CONFIG=${DELEGATION_ARG}`], match: /built-in|user-defined|tasks-dir/i },
    { label: "non-isolated task", args: ["--state", "reject", "--tasks", "head-hash", "--models", MODEL, "--dry-run", "--isolated", "--env", `PI_ORCHESTRATOR_DELEGATION_CONFIG=${DELEGATION_ARG}`], match: /eligibility|isolatedWorktree/i },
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
  const oracleRes = runInCheckout(checkout, [...common, "--isolated", "--env", `PI_ORCHESTRATOR_DELEGATION_CONFIG=${DELEGATION_ARG}`], env);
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
    [...common.filter((arg) => !(arg === "reject" || arg === "--state")), "--state", stateSymlink, "--isolated", "--env", `PI_ORCHESTRATOR_DELEGATION_CONFIG=${DELEGATION_ARG}`],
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

test("old --isolated-review stays offline/manual without spawn, both flags reject, removed --grok-review rejects, and reviewerModel grants fail closed", () => {
  const marker = path.join(scratchDir("compat-marker"), "spawned");
  const stub = writeStub(`fs.writeFileSync(${JSON.stringify(marker)}, "spawned");\nemitSuccess();`);
  const checkout = createCheckout({ stubPath: stub });
  const profile = makeTrustedProfile();
  const env = baseEnv(profile);
  writeAuthRecord(checkout.root, authRecord(checkout.root));

  const legacyDry = runInCheckout(checkout, isolatedArgs("compat-dry", ["--dry-run"], "--isolated-review"), env);
  assert.equal(legacyDry.status, 0, legacyDry.stderr || legacyDry.stdout);
  assert.match(legacyDry.stdout, /\ttypo\t/);
  assert.equal(existsSync(path.join(checkout.resultsRoot, "compat-dry")), false, "legacy dry-run must not create result state");

  const legacyLive = runInCheckout(checkout, isolatedArgs("compat-live", [], "--isolated-review"), env);
  assert.equal(legacyLive.status, 1, `legacy --isolated-review must not spawn: ${legacyLive.stdout} ${legacyLive.stderr}`);
  assert.match(legacyLive.stderr, /offline|manual|compatibility|--isolated/i);
  assertNoResultDir(checkout, "compat-live");
  assert.equal(existsSync(marker), false, "legacy --isolated-review live invocation must not spawn");

  const both = runInCheckout(checkout, [...isolatedArgs("both-flags"), "--isolated-review"], env);
  assert.equal(both.status, 1, `combining isolation flags must fail: ${both.stdout} ${both.stderr}`);
  assert.match(both.stderr, /combined|both|--isolated/i);
  assertNoResultDir(checkout, "both-flags");
  assert.equal(existsSync(marker), false, "flag conflict must not spawn");

  const grok = runInCheckout(checkout, isolatedArgs("grok-removed", ["--grok-review"]), env);
  assert.equal(grok.status, 1, `removed --grok-review must reject: ${grok.stdout} ${grok.stderr}`);
  assert.match(grok.stderr, /unknown argument: --grok-review/);
  assertNoResultDir(checkout, "grok-removed");
  assert.equal(existsSync(marker), false, "removed flag must not spawn");

  const reviewerCheckout = createCheckout({ stubPath: stub });
  writeAuthRecord(reviewerCheckout.root, {
    ...authRecord(reviewerCheckout.root),
    reviewerModel: "xai/grok-4.7",
  });
  const reviewerGrant = runInCheckout(reviewerCheckout, isolatedArgs("reviewer-grant"), env);
  assert.equal(reviewerGrant.status, 1, `reviewerModel grant must fail closed: ${reviewerGrant.stdout} ${reviewerGrant.stderr}`);
  assert.match(reviewerGrant.stderr, /authorization-incomplete|reviewerModel/i);
  assertNoResultDir(reviewerCheckout, "reviewer-grant");
  assert.equal(existsSync(marker), false, "rejected reviewerModel grant must not spawn");
  const reviewerLedgerDir = path.join(reviewerCheckout.resultsRoot, ".authorization");
  assert.equal(
    existsSync(reviewerLedgerDir) ? readdirSync(reviewerLedgerDir).length : 0,
    0,
    "rejected reviewerModel grant must fail before reservation/ledger",
  );
});

test("--isolated validates availability before reservation and preserves the authorization gate", () => {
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

test("--isolated dry-run prints only eligible built-in cells and stays token-free", { skip: REAL_BWRAP ? false : REAL_BWRAP_REASON }, () => {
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

test("--isolated runs a live built-in task with real bwrap, stub pi, durable evidence, stable candidateIntegrity, and sole agentDir accounting without forced review", { skip: REAL_BWRAP ? false : REAL_BWRAP_REASON }, () => {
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
  assert.equal(record.protocol.isolation, "bwrap-workflow-v1");
  assert.equal(Object.hasOwn(record, "finalReview"), false, "workflow sandbox cells must not require or record finalReview");
  assert.equal(record.status, "accepted", JSON.stringify(record.acceptanceReasons));
  assert.equal(record.overallPassed, true);
  assert.equal(record.check.passed, true);
  assert.equal(record.answer, "stub-ok");
  assert.deepEqual(Object.keys(record.candidateIntegrity).sort(), ["candidateDigest", "postCheckDigest"]);
  assert.match(record.candidateIntegrity.candidateDigest, /^[0-9a-f]{64}$/);
  assert.equal(record.candidateIntegrity.postCheckDigest, record.candidateIntegrity.candidateDigest);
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

  // End-to-end integrity seam: a fresh fixture copy with the same written
  // bytes and modes reproduces the saved candidate digest. No forced review
  // state or approval claim is created or required.
  const candidateCopy = path.join(scratchDir("candidate-copy"), "typo");
  cpSync(path.join(checkout.root, "tools", "bench", "fixtures", "typo"), candidateCopy, { recursive: true });
  writeFileSync(path.join(candidateCopy, "docs", "guide.md"), GUIDE_FIXED);
  assert.equal(
    candidateDigest(candidateCopy),
    record.candidateIntegrity.candidateDigest,
    "fresh fixture copy must match the saved candidate tree digest and exact modes",
  );
  assert.deepEqual(readFileSync(resultPath), savedBytes, "integrity check must not modify saved result");
});

test("--isolated fails closed before reservation on occupied sessionDir and preserves prior bytes", () => {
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

test("--isolated fails closed on timeout but still writes the cell with unknown usage and durable evidence", { skip: REAL_BWRAP ? false : REAL_BWRAP_REASON }, () => {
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
  assert.equal(Object.hasOwn(record, "finalReview"), false);
  assert.equal(record.protocol.isolation, "bwrap-workflow-v1");
  assert.equal(record.candidateIntegrity.candidateDigest, record.candidateIntegrity.postCheckDigest);
  assert.equal(record.check.passed, true, "grading still evaluated the candidate");
  assert.ok(record.acceptanceReasons.includes("candidate-integrity-failed"));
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

test("--isolated fails closed on candidate changes during grading and never accepts the cell", { skip: REAL_BWRAP ? false : REAL_BWRAP_REASON }, () => {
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
  assert.equal(Object.hasOwn(record, "finalReview"), false);
  assert.equal(record.protocol.isolation, "bwrap-workflow-v1");
  assert.match(record.candidateIntegrity.candidateDigest, /^[0-9a-f]{64}$/);
  assert.match(record.candidateIntegrity.postCheckDigest, /^[0-9a-f]{64}$/);
  assert.notEqual(record.candidateIntegrity.candidateDigest, record.candidateIntegrity.postCheckDigest);
  assert.equal(record.overallPassed, false);
  assert.notEqual(record.status, "accepted");
  assert.ok(record.acceptanceReasons.includes("candidate-integrity-changed"));
  assert.equal(record.check.passed, true, "even a passing check cannot accept a changed candidate");
});

test("--isolated fails closed on an unsafe/symlink candidate, writes the cell, and never accepts it", { skip: REAL_BWRAP ? false : REAL_BWRAP_REASON }, () => {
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
  assert.equal(Object.hasOwn(record, "finalReview"), false);
  assert.equal(record.protocol.isolation, "bwrap-workflow-v1");
  assert.equal(record.candidateIntegrity.candidateDigest, null);
  assert.equal(record.candidateIntegrity.postCheckDigest, null);
  assert.equal(record.overallPassed, false);
  assert.notEqual(record.status, "accepted");
  assert.ok(record.acceptanceReasons.includes("candidate-integrity-unavailable"));
  assert.equal(record.check.passed, true);
});

test("--isolated SIGTERM kills the sandbox process group and preserves durable worker evidence", { skip: REAL_BWRAP ? false : REAL_BWRAP_REASON }, async () => {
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
