// Tests for tools/bench/run.mjs's workspace resolution, through the CLI.
//
// Risk covered: every task file hardcoded one machine's agent directory as its
// `repo`, so the recorded set ran nowhere else — not in this repository's own
// container, not on CI — while the README promised a `--repo` override the
// runner did not have. So the contract asserted here is the CLI's: what the
// effective repo is, which of `--repo` / the task's own field wins, and which
// broken workspace the runner refuses to run rather than quietly skipping.
//
// Resolution is asserted on `--list` because that is the catalogue view: it
// prints and exits without touching the filesystem, which is why it works before
// the fixture worktrees exist (they do not exist in a fresh checkout). The
// failure cases are asserted on `--dry-run`, which resolves *and* validates —
// the same preflight a real run uses, so the assertion covers what a real run
// would do without spending a token. Nothing here starts a cell.
//
// Fixtures are real `git init` repositories in the OS temp dir, under the same
// isolated git environment `tools/branch-base.test.mjs` uses, so a developer's
// own git config cannot change the answer.

import assert from "node:assert/strict";
import crypto from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

import { loadTasks, resolveRepo, REQUIRED_CATEGORIES } from "./lib/tasks.mjs";
import { authorizationLedgerPaths, parseAuthorizationRecord, authorizationCellKey, APPROVED_REVIEWER_MODEL } from "./lib/authorization.mjs";
import { summarizeVerifiedCost } from "./lib/verified-cost.mjs";
import { candidateDigest } from "./lib/final-review.mjs";
import { createReviewController } from "./lib/controller-review.mjs";
import { classifyRunnerExecution, evaluateCellAcceptance, evaluateCellOutcome, runnerStatusFromRecord } from "./lib/acceptance.mjs";
import "./baseline.test.mjs";
import "./acceptance-controls.test.mjs";
import "./behavior-controls.test.mjs";
import "./isolated-run.test.mjs";
import "./isolation.test.mjs";
import "./final-review.test.mjs";
import "./review-scoring.test.mjs";
import "./grok-dispatch.test.mjs";
import "./controller-review.test.mjs";
import "./inline-review.test.mjs";

let GROK_ISOLATION_AVAILABLE = true;
try {
	const isolation = await import("./lib/isolation.mjs");
	await isolation.assertIsolationAvailable();
} catch {
	GROK_ISOLATION_AVAILABLE = false;
}

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "../..");
const CLI = path.join(HERE, "run.mjs");

const SCRATCH = [];
after(() => {
	for (const dir of SCRATCH) rmSync(dir, { recursive: true, force: true });
});

function scratchDir(prefix) {
	const dir = mkdtempSync(path.join(os.tmpdir(), `bench-run-${prefix}-`));
	SCRATCH.push(dir);
	return dir;
}

// Deterministic, isolated git: no user config, no credential prompts, fixed
// identity, and no inherited GIT_* variable pointing at the wrong repository.
function isolatedEnv() {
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
		PI_CODING_AGENT_DIR: scratchDir("default-agent"),
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_CONFIG_SYSTEM: "/dev/null",
		GIT_TERMINAL_PROMPT: "0",
		GIT_AUTHOR_NAME: "bench run test",
		GIT_AUTHOR_EMAIL: "bench-run@example.invalid",
		GIT_COMMITTER_NAME: "bench run test",
		GIT_COMMITTER_EMAIL: "bench-run@example.invalid",
	};
}

const ENV = isolatedEnv();

function git(cwd, ...args) {
	const result = spawnSync("git", args, { cwd, encoding: "utf8", env: ENV });
	assert.equal(result.status, 0, `git ${args.join(" ")} failed: ${result.stderr}`);
	return result.stdout.trim();
}

/** A clean git work tree with one commit — the shape `--repo` must accept. */
function cleanRepo() {
	const dir = scratchDir("clean");
	git(dir, "init", "-q");
	writeFileSync(path.join(dir, "README.md"), "# fixture\n");
	git(dir, "add", "README.md");
	git(dir, "commit", "-q", "-m", "fixture");
	return dir;
}

let checkoutCounter = 0;

function argValue(args, flag) {
	const idx = args.indexOf(flag);
	return idx !== -1 && idx + 1 < args.length ? args[idx + 1] : undefined;
}

function armFromArgs(args) {
	let arm = "harness";
	if (args.includes("--vanilla")) arm = "vanilla";
	if (args.includes("--candidate")) arm = "candidate";
	const explicit = argValue(args, "--arm");
	if (explicit !== undefined) arm = explicit;
	return arm === "warn" ? "current-warn" : arm;
}

function authMarkdown(record) {
	return `# wave1-09 fixture authorization\n\n## Evidence\n\n\`\`\`json bench-authorization\n${JSON.stringify(record, null, 2)}\n\`\`\`\n`;
}

function baseAuthRecord(overrides = {}) {
	return {
		version: 1,
		id: overrides.id ?? `fixture-auth-${Date.now()}-${++checkoutCounter}`,
		status: "active",
		scope: overrides.scope ?? {
			runner: overrides.runner ?? "pi",
			tasksDir: overrides.tasksDir,
			resultsRoot: overrides.resultsRoot,
		},
		recordedAt: overrides.recordedAt ?? new Date(Date.now() - 60_000).toISOString(),
		expiresAt: overrides.expiresAt ?? new Date(Date.now() + 3_600_000).toISOString(),
		arms: overrides.arms ?? ["harness"],
		models: overrides.models ?? ["fast-model"],
		tasks: overrides.tasks ?? ["auth-probe"],
		maxCells: overrides.maxCells ?? 100,
		conditions: {
			acceptanceFirst: true,
			allArmsPerTaskBeforeNext: true,
			noDefaultPromotion: true,
			noRetries: true,
			noSubstitutions: true,
			oneRunPerCell: true,
			stopOnUnknownUsage: true,
			stopOnWrongModel: true,
			...(overrides.conditions ?? {}),
		},
		...(overrides.workerModel !== undefined ? { workerModel: overrides.workerModel } : {}),
		...(overrides.reviewerModel !== undefined ? { reviewerModel: overrides.reviewerModel } : {}),
		...(overrides.priorExperiment !== undefined ? { priorExperiment: overrides.priorExperiment } : {}),
		budget: {
			unit: "tokens",
			softTargetTokens: overrides.softTargetTokens ?? 1_000_000_000,
			perCellReservationTokens: overrides.perCellReservationTokens ?? 1,
		},
	};
}

function createTempCheckout({ markdown, keepResults = false } = {}) {
	const root = scratchDir("checkout");
	const clone = spawnSync("git", ["clone", "-q", "--no-checkout", "--shared", REPO_ROOT, root], { encoding: "utf8", env: ENV });
	assert.equal(clone.status, 0, `temp checkout clone failed: ${clone.stderr}`);
	cpSync(path.join(REPO_ROOT, "tools", "bench"), path.join(root, "tools", "bench"), { recursive: true });
	mkdirSync(path.join(root, "bin"), { recursive: true });
	cpSync(path.join(REPO_ROOT, "bin", "pi-agent-dir"), path.join(root, "bin", "pi-agent-dir"));
	mkdirSync(path.join(root, ".pi"), { recursive: true });
	cpSync(path.join(REPO_ROOT, ".pi", "extensions"), path.join(root, ".pi", "extensions"), { recursive: true });
	if (!keepResults) rmSync(path.join(root, "tools", "bench", "results"), { recursive: true, force: true });
	if (markdown !== undefined) writeAuthRecord(root, markdown);
	return { root, cli: path.join(root, "tools", "bench", "run.mjs") };
}

function seedHistoricalPilotResults(root) {
	const cells = [
		["pilot-vanilla", "typo", 3692],
		["pilot-current-warn", "typo", 35319],
		["pilot-candidate", "typo", 36332],
		["pilot-vanilla", "single-file-bug", 5723],
		["pilot-current-warn", "single-file-bug", 85090],
	];
	const model = "openai-codex/gpt-6.3-astra";
	for (const [state, task, tokens] of cells) {
		const dir = path.join(root, "tools", "bench", "results", state, encodeURIComponent(model));
		mkdirSync(dir, { recursive: true });
		writeFileSync(
			path.join(dir, `${task}.json`),
			`${JSON.stringify({
				schemaVersion: 1,
				cell: { task, model, state },
				protocol: { version: 1, model, arm: state.replace(/^pilot-/, ""), runner: "pi" },
				answer: "stub-ok",
				metrics: { tokens, toolCallCount: 0, errors: 0 },
				check: { passed: true },
			}, null, 2)}\n`,
		);
	}
}

function priorHistoricalEntries(root, cells = null) {
	const listed = cells ?? [
		["pilot-vanilla", "typo", 3692],
		["pilot-current-warn", "typo", 35319],
		["pilot-candidate", "typo", 36332],
		["pilot-vanilla", "single-file-bug", 5723],
		["pilot-current-warn", "single-file-bug", 85090],
	];
	const model = "openai-codex/gpt-6.3-astra";
	const resultsRoot = path.join(root, "tools", "bench", "results");
	return listed.map(([state, task]) => {
		const rel = path.posix.join(state, encodeURIComponent(model), `${task}.json`);
		const abs = path.join(resultsRoot, ...rel.split("/"));
		const sha256 = crypto.createHash("sha256").update(readFileSync(abs)).digest("hex");
		const totalTokens = JSON.parse(readFileSync(abs, "utf8")).metrics.tokens;
		return { path: rel, sha256, totalTokens };
	});
}

function copyCurrentBenchInto(root) {
	rmSync(path.join(root, "tools", "bench"), { recursive: true, force: true });
	mkdirSync(path.join(root, "tools"), { recursive: true });
	cpSync(path.join(REPO_ROOT, "tools", "bench"), path.join(root, "tools", "bench"), { recursive: true });
	mkdirSync(path.join(root, "bin"), { recursive: true });
	cpSync(path.join(REPO_ROOT, "bin", "pi-agent-dir"), path.join(root, "bin", "pi-agent-dir"));
	mkdirSync(path.join(root, ".pi"), { recursive: true });
	cpSync(path.join(REPO_ROOT, ".pi", "extensions"), path.join(root, ".pi", "extensions"), { recursive: true });
}

function createLinkedWorktreeCheckout(parentCheckout, { markdown } = {}) {
	const parentDir = scratchDir("worktree-parent");
	const root = path.join(parentDir, "linked");
	git(parentCheckout.root, "worktree", "add", "--detach", root, "HEAD");
	copyCurrentBenchInto(root);
	rmSync(path.join(root, "tools", "bench", "results"), { recursive: true, force: true });
	if (markdown !== undefined) writeAuthRecord(root, markdown);
	return { root, cli: path.join(root, "tools", "bench", "run.mjs") };
}

function writeAuthRecord(root, markdown) {
	const ticketPath = path.join(root, "docs", "specs", "tickets", "2026-12-28-wave-1-foundations-09-record-authorized-vanilla-bench.md");
	mkdirSync(path.dirname(ticketPath), { recursive: true });
	writeFileSync(ticketPath, markdown);
}

function runInCheckout(checkout, args, env = ENV) {
	const result = spawnSync(process.execPath, [checkout.cli, ...args], { cwd: checkout.root, encoding: "utf8", env });
	return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

function tasksIdsIn(dir) {
	return readdirSync(dir)
		.filter((name) => name.endsWith(".json"))
		.map((name) => JSON.parse(readFileSync(path.join(dir, name), "utf8")).id);
}

function authorizedCheckoutForArgs(args) {
	const checkout = createTempCheckout();
	const tasksDirArg = argValue(args, "--tasks-dir");
	const outArg = argValue(args, "--out");
	const tasksDir = tasksDirArg ? path.resolve(checkout.root, tasksDirArg) : path.join(checkout.root, "tools", "bench", "tasks");
	const outRoot = outArg ? path.resolve(checkout.root, outArg) : path.join(checkout.root, "tools", "bench", "results");
	const tasksSpec = argValue(args, "--tasks") ?? "all";
	const tasks = tasksSpec === "all" ? tasksIdsIn(tasksDir) : tasksSpec.split(",").map((id) => id.trim()).filter(Boolean);
	const models = (argValue(args, "--models") ?? "fast-model").split(",").map((id) => id.trim()).filter(Boolean);
	const record = baseAuthRecord({
		scope: { runner: argValue(args, "--runner") ?? "pi", tasksDir, resultsRoot: outRoot },
		arms: [armFromArgs(args)],
		models,
		tasks,
		maxCells: Math.max(100, tasks.length * models.length + 10),
	});
	writeAuthRecord(checkout.root, authMarkdown(record));
	return checkout;
}

function run(args, env = ENV) {
	const offlineOnly =
		args.includes("--list") ||
		args.includes("--dry-run") ||
		args.includes("--validate-oracles");
	if (offlineOnly) {
		const result = spawnSync(process.execPath, [CLI, ...args], { cwd: REPO_ROOT, encoding: "utf8", env });
		return { status: result.status, stdout: result.stdout, stderr: result.stderr };
	}
	const checkout = authorizedCheckoutForArgs(args);
	try {
		return runInCheckout(checkout, args, env);
	} finally {
		rmSync(checkout.root, { recursive: true, force: true });
	}
}

/**
 * Create an isolated env with a zero-token stub `pi` executable on PATH.
 * `handlerBody` is JS executed inside the stub with `process.cwd()`, `process.env`,
 * and `process.argv` available; by default it emits valid `pi --mode json` JSONL.
 */
function stubPiEnv(handlerBody = "") {
	const binDir = scratchDir("stub-pi-bin");
	const agentDir = scratchDir("stub-pi-agent");
	writeFileSync(path.join(binDir, "package.json"), '{"type":"commonjs"}\n');
	const piPath = path.join(binDir, "pi");
	const script = `#!/usr/bin/env node
const __fs = require("node:fs");
const __path = require("node:path");
${handlerBody}
const __sidx = process.argv.indexOf("--session-dir");
const __sessionDir = __sidx !== -1 ? process.argv[__sidx + 1] : null;
const __midx = process.argv.indexOf("--model");
const __rawModel = __midx !== -1 ? process.argv[__midx + 1] : "fast-model";
const __slash = __rawModel.indexOf("/");
const __provider = __slash > 0 ? __rawModel.slice(0, __slash) : "stub";
const __modelId = __slash > 0 ? __rawModel.slice(__slash + 1) : __rawModel;
if (__sessionDir) {
  __fs.mkdirSync(__sessionDir, { recursive: true });
  const __existing = __fs.readdirSync(__sessionDir).filter((name) => name.endsWith(".jsonl") && name !== "stream.jsonl");
  if (__existing.length === 0) {
    const __parentId = "stub-parent-1";
    __fs.writeFileSync(
      __path.join(__sessionDir, "2026-01-01T00-00-00-000Z_" + __parentId + ".jsonl"),
      [
        JSON.stringify({ type: "session", id: __parentId }),
        JSON.stringify({ type: "model_change", id: "stub-mc-1", provider: __provider, modelId: __modelId }),
        JSON.stringify({ type: "message", id: "stub-assistant-1", message: { role: "assistant", provider: __provider, model: __modelId, content: [], usage: { input: 40, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 42, cost: { total: 0.001 } } } })
      ].join("\\n") + "\\n"
    );
  }
}
console.log(JSON.stringify({ type: "agent_start" }));
console.log(JSON.stringify({
  type: "message_end",
  message: {
    role: "assistant",
    provider: __provider,
    model: __modelId,
    content: [{ type: "text", text: "stub-ok" }],
    usage: { totalTokens: 42, cost: { total: 0.001 } },
  },
}));
console.log(JSON.stringify({ type: "turn_end", message: { role: "assistant" }, toolResults: [] }));
console.log(JSON.stringify({ type: "agent_settled", aborted: false }));
`;
	writeFileSync(piPath, script);
	chmodSync(piPath, 0o755);
	return { ...ENV, PI_CODING_AGENT_DIR: agentDir, PATH: `${binDir}${path.delimiter}${ENV.PATH}` };
}

/** `--list` prints `id\trepo\ttimeout ms` per task, then one `models\t...` line. */
function listRows(stdout) {
	const rows = new Map();
	for (const line of stdout.split("\n")) {
		const cells = line.split("\t");
		if (cells.length >= 3 && cells[0] !== "models") rows.set(cells[0], { repo: cells[1], timeoutMs: cells[2] });
	}
	return rows;
}

// A fresh --out per run: without one, a stored result under the default
// tools/bench/results would put the head-hash cell in skip scope, and the
// preflight refusals below assert on cells that will actually run.
function dryRunArgs() {
	return ["--state", "baseline", "--tasks", "head-hash", "--models", "fast-model", "--dry-run", "--out", scratchDir("dry-run-out")];
}

test("every recorded task repo resolves inside this repository, not one machine's agent directory", () => {
	const { status, stdout, stderr } = run(["--list"]);
	assert.equal(status, 0, stderr);
	const rows = listRows(stdout);
	assert.equal(rows.size, 26, "expected all 26 task definitions (14 legacy + 12 BENCH-02 category tasks)");

	for (const [id, row] of rows) {
		assert.ok(path.isAbsolute(row.repo), `${id}: ${row.repo} is not absolute`);
		assert.ok(
			row.repo === REPO_ROOT || row.repo.startsWith(`${REPO_ROOT}${path.sep}`),
			`${id} resolves outside the repository (${row.repo}), so the recorded set is not portable`,
		);
	}

	// The relative form, resolved: the same two fixture worktrees the tasks mean.
	assert.equal(rows.get("head-hash").repo, path.join(REPO_ROOT, ".worktrees", "bench-fixture"));
	assert.equal(rows.get("count-extensions").repo, path.join(REPO_ROOT, ".worktrees", "bench-fixture"));
	assert.equal(rows.get("tdd-cli-flag").repo, path.join(REPO_ROOT, ".worktrees", "bench-tdd-baseline"));
});

test("--list shows the effective repo, and --repo wins over every task's own field", () => {
	const override = cleanRepo();
	const { status, stdout, stderr } = run(["--list", "--repo", override]);
	assert.equal(status, 0, stderr);
	const rows = listRows(stdout);
	assert.equal(rows.size, 26);
	for (const [id, row] of rows) assert.equal(row.repo, override, `${id} did not take the --repo override`);
});

test("resolveRepo: --repo wins, an absolute field is kept, a relative one resolves against the repo root", () => {
	assert.equal(
		resolveRepo(".worktrees/bench-fixture", { repoOverride: "/tmp/override", repoRoot: "/repo" }),
		path.resolve("/tmp/override"),
		"--repo did not win over a relative task repo",
	);
	assert.equal(
		resolveRepo("/elsewhere/bench-fixture", { repoOverride: "/tmp/override", repoRoot: "/repo" }),
		path.resolve("/tmp/override"),
		"--repo did not win over an absolute task repo",
	);
	assert.equal(resolveRepo(".worktrees/bench-fixture", { repoRoot: "/repo" }), path.resolve("/repo/.worktrees/bench-fixture"));
	assert.equal(resolveRepo("/elsewhere/bench-fixture", { repoRoot: "/repo" }), path.resolve("/elsewhere/bench-fixture"));
});

test("a model run requires an explicit --models selection", () => {
	const result = run(["--state", "baseline", "--tasks", "head-hash", "--dry-run", "--out", scratchDir("missing-models")]);
	assert.notEqual(result.status, 0);
	assert.match(result.stderr, /--models.*required/);
});

test("--dry-run prints the resolved repo for every cell", () => {
	const override = cleanRepo();
	const { status, stdout, stderr } = run([...dryRunArgs(), "--repo", override]);
	assert.equal(status, 0, stderr);
	assert.ok(stdout.includes(`\thead-hash\t${override}`), `dry-run did not print the resolved repo:\n${stdout}`);
	assert.match(stdout, /1 cell\(s\)/);
});

test("a --repo that does not exist exits non-zero, naming the task and the fix", () => {
	const missing = path.join(scratchDir("missing"), "not-there");
	const { status, stderr } = run([...dryRunArgs(), "--repo", missing]);
	assert.equal(status, 1, "a missing repo must fail the run, not skip the cell");
	assert.ok(stderr.includes("head-hash"), `stderr does not name the task:\n${stderr}`);
	assert.ok(stderr.includes(missing), `stderr does not name the path:\n${stderr}`);
	assert.match(stderr, /does not exist/);
	assert.ok(stderr.includes("--repo"), `stderr does not name the --repo fix:\n${stderr}`);
});

test("a --repo that is not inside a git work tree exits non-zero, naming the task and the fix", () => {
	const plain = scratchDir("plain");
	const { status, stderr } = run([...dryRunArgs(), "--repo", plain]);
	assert.equal(status, 1, "a non-git repo must fail the run, not skip the cell");
	assert.ok(stderr.includes("head-hash"), `stderr does not name the task:\n${stderr}`);
	assert.ok(stderr.includes(plain), `stderr does not name the path:\n${stderr}`);
	assert.match(stderr, /not inside a git work tree/);
	assert.match(stderr, /--repo/);
});

test("a dirty --repo exits non-zero unless --allow-dirty, naming the task and the fix", () => {
	const dirty = cleanRepo();
	writeFileSync(path.join(dirty, "scratch.txt"), "uncommitted\n");

	const refused = run([...dryRunArgs(), "--repo", dirty]);
	assert.equal(refused.status, 1, "a dirty repo must fail the run, not skip the cell");
	assert.ok(refused.stderr.includes("head-hash"), `stderr does not name the task:\n${refused.stderr}`);
	assert.match(refused.stderr, /dirty/);
	assert.ok(refused.stderr.includes("--allow-dirty"), `stderr does not name the --allow-dirty fix:\n${refused.stderr}`);

	const allowed = run([...dryRunArgs(), "--repo", dirty, "--allow-dirty"]);
	assert.equal(allowed.status, 0, allowed.stderr);
});

test("--repo requires a value", () => {
	const { status, stderr } = run(["--state", "baseline", "--repo"]);
	assert.equal(status, 1);
	assert.match(stderr, /--repo needs a value/);
});

// --- allowDirty: the devc tasks run in the checkout being edited ---

const DRY_RUN_DEVC = ["--state", "baseline", "--tasks", "devc-doctor", "--models", "fast-model", "--dry-run"];

test("a task with allowDirty runs --dry-run in a dirty repo without --allow-dirty", () => {
	// The devc tasks read nothing from their workspace, but their preflight
	// checked the checkout the operator is editing, so --tasks all refused
	// while that checkout was dirty. The field is what exempts them; the
	// --out keeps stored results from skipping the cell, and --repo points the
	// recorded task at a disposable dirty fixture instead of this checkout.
	const dirty = cleanRepo();
	writeFileSync(path.join(dirty, "scratch.txt"), "uncommitted\n");
	const out = scratchDir("allow-dirty-out");

	const { status, stderr } = run([...DRY_RUN_DEVC, "--out", out, "--repo", dirty]);
	assert.equal(status, 0, `a task that opted into a dirty repo must not be refused:\n${stderr}`);
	assert.ok(stderr === "", stderr);
});

test("the two devc tasks record allowDirty: true because their repo is the checkout being edited", () => {
	for (const id of ["devc-doctor", "devc-ls"]) {
		const task = JSON.parse(readFileSync(path.join(HERE, "tasks", `${id}.json`), "utf8"));
		assert.equal(task.repo, ".", `${id} is expected to run against the repository root`);
		assert.equal(task.allowDirty, true, `${id} must set "allowDirty": true, or --tasks all refuses while the checkout is dirty`);
	}
});

// --- preflight scope: only cells that will actually run (v1.15.1 finding F3) ---

const MODEL_DIR = encodeURIComponent("fast-model");

function storeResult(out, task, modelDir, value = {}) {
	mkdirSync(path.join(out, "baseline", modelDir), { recursive: true });
	writeFileSync(path.join(out, "baseline", modelDir, `${task}.json`), `${JSON.stringify(value)}\n`);
}

test("a cell whose result already exists is skipped without preflighting its repo", () => {
	// A resumed grid holds stored results for tasks whose repo has since gone
	// missing or dirty; re-running the invocation with the default --tasks all
	// must skip those cells, not fail on repos the cells will never use. The
	// stored result is faked with --out rather than by editing tools/bench/results,
	// and --repo points at a path that does not exist, so a preflight would
	// refuse and the skip is provable only if the refusal is gone.
	const out = scratchDir("preflight-out");
	storeResult(out, "head-hash", MODEL_DIR);
	const missing = path.join(scratchDir("missing-repo"), "not-there");

	const skipped = run([...dryRunArgs(), "--out", out, "--repo", missing]);
	assert.equal(skipped.status, 0, `a stored result must cover the cell without preflighting its repo:\n${skipped.stderr}`);
	assert.ok(skipped.stdout.includes("skip"), `the skipped cell must be reported as skipped:\n${skipped.stdout}`);

	// --force rewrites the cell, so its repo is back in scope and the refusal
	// must return: preflighting late would mean discovering the bad workspace
	// only when the cell starts.
	const forced = run([...dryRunArgs(), "--out", out, "--repo", missing, "--force"]);
	assert.equal(forced.status, 1, "--force puts the cell back in preflight scope");
	assert.ok(forced.stderr.includes("head-hash"), forced.stderr);
});

test("a task that will run still fails the invocation on a bad repo before any cell starts", () => {
	// No --dry-run here: the refusal is the same preflight, and it must fire
	// before the first cell rather than when the cell comes up. Nothing spawns:
	// the bad repo is caught before a token is spent.
	const missing = path.join(scratchDir("bad-repo"), "not-there");
	const out = scratchDir("bad-repo-out");
	const { status, stderr } = run([
		"--state", "baseline", "--tasks", "head-hash", "--models", "fast-model", "--out", out, "--repo", missing,
	]);
	assert.equal(status, 1, "a cell that will run must still be preflighted");
	assert.ok(stderr.includes("head-hash"), `stderr does not name the task:\n${stderr}`);
	assert.match(stderr, /does not exist/);
});

// --- --tasks-dir: external task suites ---

function writeExternalTask(dir, id, repo) {
	const task = {
		id,
		repo,
		timeoutMs: 10000,
		prompt: "Say stub-ok.",
		check: { expectAnswerContains: ["stub-ok"] },
	};
	writeFileSync(path.join(dir, `${id}.json`), `${JSON.stringify(task, null, 2)}\n`);
}

test("--tasks-dir loads external tasks for --list and --dry-run without altering built-in tasks", () => {
	const extDir = scratchDir("ext-tasks");
	const repo = cleanRepo();
	writeExternalTask(extDir, "ext-alpha", repo);
	writeExternalTask(extDir, "ext-beta", repo);

	const listed = run(["--tasks-dir", extDir, "--list"]);
	assert.equal(listed.status, 0, listed.stderr);
	const rows = listRows(listed.stdout);
	assert.deepEqual([...rows.keys()], ["ext-alpha", "ext-beta"]);
	assert.equal(rows.get("ext-alpha").repo, repo);

	const out = scratchDir("ext-dry-out");
	const dry = run([
		"--tasks-dir", extDir,
		"--state", "baseline",
		"--tasks", "ext-alpha",
		"--models", "fast-model",
		"--dry-run",
		"--out", out,
	]);
	assert.equal(dry.status, 0, dry.stderr);
	assert.ok(dry.stdout.includes(`\text-alpha\t${repo}`), dry.stdout);
	assert.match(dry.stdout, /1 cell\(s\)/);
});

test("--tasks-dir fails preflight with a clear non-zero error when missing, not a directory, or empty", () => {
	const missing = path.join(scratchDir("missing-tasks"), "nope");
	const missingRes = run(["--tasks-dir", missing, "--list"]);
	assert.equal(missingRes.status, 1);
	assert.match(missingRes.stderr, /does not exist/i);
	assert.ok(missingRes.stderr.includes(missing), missingRes.stderr);

	const filePath = path.join(scratchDir("file-tasks"), "not-a-dir.json");
	writeFileSync(filePath, "{}");
	const fileRes = run(["--tasks-dir", filePath, "--list"]);
	assert.equal(fileRes.status, 1);
	assert.match(fileRes.stderr, /not a directory/i);

	const emptyDir = scratchDir("empty-tasks");
	const emptyRes = run(["--tasks-dir", emptyDir, "--list"]);
	assert.equal(emptyRes.status, 1);
	assert.match(emptyRes.stderr, /no task definitions/i);
});

test("--tasks-dir requires a value", () => {
	const { status, stderr } = run(["--tasks-dir"]);
	assert.equal(status, 1);
	assert.match(stderr, /--tasks-dir needs a value/);
});

// --- --env KEY=VAL: repeatable overrides, propagation, and secret masking ---

test("--env rejects malformed entries without '=' or with an empty key, and requires a value", () => {
	const noEq = run(["--state", "baseline", "--env", "NO_EQUALS", "--dry-run"]);
	assert.equal(noEq.status, 1);
	assert.match(noEq.stderr, /--env/);

	const emptyKey = run(["--state", "baseline", "--env", "=value", "--dry-run"]);
	assert.equal(emptyKey.status, 1);
	assert.match(emptyKey.stderr, /--env/);

	const missingVal = run(["--state", "baseline", "--env"]);
	assert.equal(missingVal.status, 1);
	assert.match(missingVal.stderr, /--env needs a value/);
});

test("repeatable --env KEY=VAL propagates to spawned pi and masks secret-like keys in result JSON", () => {
	const extDir = scratchDir("env-tasks");
	const repo = cleanRepo();
	writeExternalTask(extDir, "env-probe", repo);
	const out = scratchDir("env-out");
	const captureFile = path.join(scratchDir("env-capture"), "env.json");

	const env = stubPiEnv(`
const fs = require("node:fs");
fs.writeFileSync(${JSON.stringify(captureFile)}, JSON.stringify({
  PI_ORCHESTRATOR_DELEGATION: process.env.PI_ORCHESTRATOR_DELEGATION,
  EQUALS_VAL: process.env.EQUALS_VAL,
  MY_API_KEY: process.env.MY_API_KEY,
  GH_TOKEN: process.env.GH_TOKEN,
  APP_SECRET: process.env.APP_SECRET,
  DB_PASSWORD: process.env.DB_PASSWORD,
  AWS_CREDENTIAL: process.env.AWS_CREDENTIAL,
  custom_auth_header: process.env.custom_auth_header,
}));
`);

	const { status, stderr } = run(
		[
			"--tasks-dir", extDir,
			"--state", "changed",
			"--tasks", "env-probe",
			"--models", "fast-model",
			"--out", out,
			"--env", "PI_ORCHESTRATOR_DELEGATION=warn",
			"--env", "PI_ORCHESTRATOR_DELEGATION=off",
			"--env", "EQUALS_VAL=a=b=c",
			"--env", "MY_API_KEY=sk-123",
			"--env", "GH_TOKEN=ghp_456",
			"--env", "APP_SECRET=s3cr3t",
			"--env", "DB_PASSWORD=pw",
			"--env", "AWS_CREDENTIAL=cred",
			"--env", "custom_auth_header=bearer-xyz",
		],
		env,
	);
	assert.equal(status, 0, stderr);

	const captured = JSON.parse(readFileSync(captureFile, "utf8"));
	assert.equal(captured.PI_ORCHESTRATOR_DELEGATION, "off");
	assert.equal(captured.EQUALS_VAL, "a=b=c");
	assert.equal(captured.MY_API_KEY, "sk-123");
	assert.equal(captured.GH_TOKEN, "ghp_456");
	assert.equal(captured.APP_SECRET, "s3cr3t");
	assert.equal(captured.DB_PASSWORD, "pw");
	assert.equal(captured.AWS_CREDENTIAL, "cred");
	assert.equal(captured.custom_auth_header, "bearer-xyz");

	const resultFile = path.join(out, "changed", MODEL_DIR, "env-probe.json");
	const record = JSON.parse(readFileSync(resultFile, "utf8"));
	assert.equal(record.check.passed, true);
	assert.deepEqual(record.envOverrides, {
		PI_ORCHESTRATOR_DELEGATION: "off",
		EQUALS_VAL: "a=b=c",
		MY_API_KEY: "[REDACTED]",
		GH_TOKEN: "[REDACTED]",
		APP_SECRET: "[REDACTED]",
		DB_PASSWORD: "[REDACTED]",
		AWS_CREDENTIAL: "[REDACTED]",
		custom_auth_header: "[REDACTED]",
	});
});

// --- isolatedWorktree: per-cell worktree isolation, .venv symlink, diff capture, conditional pi-agent-dir ---

function writeIsolatedTask(dir, id, repo, extra = {}) {
	const task = {
		id,
		repo,
		isolatedWorktree: true,
		timeoutMs: 10000,
		prompt: "Edit README.md.",
		...extra,
	};
	writeFileSync(path.join(dir, `${id}.json`), `${JSON.stringify(task, null, 2)}\n`);
}

test("isolatedWorktree runs in a detached worktree, leaves dirty source repo untouched, isolates .venv by default (opt-in via --symlink-venv), and captures diff", () => {
	const extDir = scratchDir("wt-tasks");
	const repo = cleanRepo();
	const headSha = git(repo, "rev-parse", "HEAD");
	const branchBefore = git(repo, "branch", "--show-current");
	// Unrelated dirty file in source repo must not block isolatedWorktree preflight or be touched
	writeFileSync(path.join(repo, "dirty-source.txt"), "keep-me\n");
	// .venv in source repo should NOT be symlinked by default
	mkdirSync(path.join(repo, ".venv"));
	writeFileSync(path.join(repo, ".venv", "pyvenv.cfg"), "home = /usr/bin\n");

	writeIsolatedTask(extDir, "wt-edit", repo, {
		check: { command: "grep -q mutated README.md && test ! -e .venv", expectExit: 0 },
	});
	const out = scratchDir("wt-out");
	const probeFile = path.join(scratchDir("wt-probe"), "probe.json");

	const env = stubPiEnv(`
const fs = require("node:fs");
const path = require("node:path");
fs.writeFileSync("README.md", "# mutated\\n");
fs.writeFileSync("new-file.txt", "created\\n");
fs.writeFileSync(${JSON.stringify(probeFile)}, JSON.stringify({
  cwd: process.cwd(),
  venvExists: fs.existsSync(".venv"),
}));
`);

	const { status, stderr } = run(
		[
			"--tasks-dir", extDir,
			"--state", "baseline",
			"--tasks", "wt-edit",
			"--models", "fast-model",
			"--out", out,
		],
		env,
	);
	assert.equal(status, 0, stderr);

	// Source repo untouched
	assert.equal(git(repo, "rev-parse", "HEAD"), headSha);
	assert.equal(git(repo, "branch", "--show-current"), branchBefore);
	assert.equal(readFileSync(path.join(repo, "README.md"), "utf8"), "# fixture\n");
	assert.equal(readFileSync(path.join(repo, "dirty-source.txt"), "utf8"), "keep-me\n");
	assert.equal(git(repo, "worktree", "list", "--porcelain").split("\n").filter((l) => l.startsWith("worktree ")).length, 1);

	const probe = JSON.parse(readFileSync(probeFile, "utf8"));
	assert.notEqual(probe.cwd, repo);
	assert.equal(probe.venvExists, false);

	// Opt-in via --symlink-venv
	writeIsolatedTask(extDir, "wt-edit-venv", repo, {
		check: { command: "test -L .venv", expectExit: 0 },
	});
	const optInRes = run(
		[
			"--tasks-dir", extDir,
			"--state", "changed",
			"--tasks", "wt-edit-venv",
			"--models", "fast-model",
			"--symlink-venv",
			"--out", out,
		],
		env,
	);
	assert.equal(optInRes.status, 0, optInRes.stderr);

	const resultFile = path.join(out, "baseline", MODEL_DIR, "wt-edit.json");
	const record = JSON.parse(readFileSync(resultFile, "utf8"));
	assert.equal(record.check.passed, true);
	assert.equal(record.worktreeBaseRef, "HEAD");
	assert.equal(record.worktreeHead, headSha);
	assert.equal(record.diff.path, "wt-edit.diff");
	assert.deepEqual(record.diff.changedFiles, ["README.md"]);
	assert.deepEqual(record.diff.untrackedFiles, ["new-file.txt"]);
	const diffContent = readFileSync(path.join(out, "baseline", MODEL_DIR, "wt-edit.diff"), "utf8");
	assert.match(diffContent, /\+# mutated/);
});

test("isolatedWorktree cleans up temporary worktree on check failure and cell timeout", () => {
	const extDir = scratchDir("wt-cleanup-tasks");
	const repo = cleanRepo();
	writeIsolatedTask(extDir, "wt-fail-check", repo, {
		check: { command: "exit 1", expectExit: 0 },
	});
	writeIsolatedTask(extDir, "wt-timeout", repo, {
		timeoutMs: 250,
	});
	const out = scratchDir("wt-cleanup-out");

	const failEnv = stubPiEnv(`require("node:fs").writeFileSync("README.md", "# fail\\n");`);
	const failRes = run(
		["--tasks-dir", extDir, "--state", "baseline", "--tasks", "wt-fail-check", "--models", "fast-model", "--out", out],
		failEnv,
	);
	assert.equal(failRes.status, 0, failRes.stderr);
	assert.equal(git(repo, "worktree", "list", "--porcelain").split("\n").filter((l) => l.startsWith("worktree ")).length, 1);

	const timeoutEnv = stubPiEnv(`setTimeout(() => {}, 10000);`);
	const timeoutRes = run(
		["--tasks-dir", extDir, "--state", "baseline", "--tasks", "wt-timeout", "--models", "fast-model", "--out", out],
		timeoutEnv,
	);
	assert.equal(timeoutRes.status, 0, timeoutRes.stderr);
	const timeoutRecord = JSON.parse(readFileSync(path.join(out, "baseline", MODEL_DIR, "wt-timeout.json"), "utf8"));
	assert.equal(timeoutRecord.timedOut, true);
	assert.equal(git(repo, "worktree", "list", "--porcelain").split("\n").filter((l) => l.startsWith("worktree ")).length, 1);
});

test("isolatedWorktree sets PI_CODING_AGENT_DIR via bin/pi-agent-dir only when .pi/extensions exists", () => {
	const extDir = scratchDir("wt-agentdir-tasks");
	const repoNoExt = cleanRepo();
	const repoWithExt = cleanRepo();
	mkdirSync(path.join(repoWithExt, ".pi", "extensions"), { recursive: true });
	writeFileSync(path.join(repoWithExt, ".pi", "extensions", "dummy.ts"), "export default function() {}\n");
	git(repoWithExt, "add", ".pi/extensions/dummy.ts");
	git(repoWithExt, "commit", "-q", "-m", "add extension");

	writeIsolatedTask(extDir, "no-ext", repoNoExt);
	writeIsolatedTask(extDir, "with-ext", repoWithExt);

	const out = scratchDir("wt-agentdir-out");
	const captureNoExt = path.join(scratchDir("wt-agentdir-cap1"), "env.json");
	const captureWithExt = path.join(scratchDir("wt-agentdir-cap2"), "env.json");
	const fakeAgentRoot = scratchDir("wt-agent-root");
	const inheritedDir = scratchDir("inherited-agent-dir");

	const env1 = {
		...stubPiEnv(`require("node:fs").writeFileSync(${JSON.stringify(captureNoExt)}, JSON.stringify({ dir: process.env.PI_CODING_AGENT_DIR }));`),
		PI_CODING_AGENT_DIR: inheritedDir,
		PI_AGENT_ROOT: fakeAgentRoot,
	};
	const res1 = run(["--tasks-dir", extDir, "--state", "baseline", "--tasks", "no-ext", "--models", "fast-model", "--out", out], env1);
	assert.equal(res1.status, 0, res1.stderr);
	assert.equal(JSON.parse(readFileSync(captureNoExt, "utf8")).dir, inheritedDir);

	const env2 = {
		...stubPiEnv(`require("node:fs").writeFileSync(${JSON.stringify(captureWithExt)}, JSON.stringify({ dir: process.env.PI_CODING_AGENT_DIR }));`),
		PI_CODING_AGENT_DIR: inheritedDir,
		PI_AGENT_ROOT: fakeAgentRoot,
	};
	const res2 = run(["--tasks-dir", extDir, "--state", "baseline", "--tasks", "with-ext", "--models", "fast-model", "--out", out], env2);
	assert.equal(res2.status, 0, res2.stderr);
	const expectedDir = path.join(fakeAgentRoot, `agent-${path.basename(repoWithExt)}`);
	assert.equal(JSON.parse(readFileSync(captureWithExt, "utf8")).dir, expectedDir);
});

test("isolatedWorktree preflight validates baseRef and --recheck refuses isolatedWorktree tasks", () => {
	const extDir = scratchDir("wt-preflight-tasks");
	const repo = cleanRepo();
	writeIsolatedTask(extDir, "bad-ref", repo, { baseRef: "refs/heads/does-not-exist" });
	writeIsolatedTask(extDir, "good-wt", repo);
	const out = scratchDir("wt-preflight-out");

	const badRefRes = run([
		"--tasks-dir", extDir,
		"--state", "baseline",
		"--tasks", "bad-ref",
		"--models", "fast-model",
		"--dry-run",
		"--out", out,
	]);
	assert.equal(badRefRes.status, 1);
	assert.ok(badRefRes.stderr.includes("bad-ref"), badRefRes.stderr);
	assert.match(badRefRes.stderr, /baseRef|does-not-exist/);

	const recheckRes = run([
		"--tasks-dir", extDir,
		"--state", "baseline",
		"--tasks", "good-wt",
		"--models", "fast-model",
		"--recheck",
		"--out", out,
	]);
	assert.equal(recheckRes.status, 1);
	assert.match(recheckRes.stderr, /recheck/i);
	assert.match(recheckRes.stderr, /isolated/i);
});

// --- two-stage oracleCheck grading & --validate-oracles ---

function makeOracleRepo() {
	const repo = scratchDir("oracle-repo");
	git(repo, "init", "-q");
	writeFileSync(path.join(repo, "package.json"), '{"type":"commonjs"}\n');
	writeFileSync(path.join(repo, "app.js"), "module.exports = () => 1;\n");
	writeFileSync(path.join(repo, "smoke.test.js"), "const fn = require('./app'); if (fn() !== 1) process.exit(1);\n");
	git(repo, "add", "package.json", "app.js", "smoke.test.js");
	git(repo, "commit", "-q", "-m", "base");
	const baseSha = git(repo, "rev-parse", "HEAD");

	writeFileSync(path.join(repo, "app.js"), "module.exports = () => 2;\n");
	mkdirSync(path.join(repo, "oracle"), { recursive: true });
	writeFileSync(
		path.join(repo, "oracle", "hidden.test.js"),
		"const fn = require('../app'); if (fn() !== 2) { console.error('expected 2'); process.exit(1); } console.log('ORACLE_OK');\n",
	);
	git(repo, "add", "app.js", "oracle/hidden.test.js");
	git(repo, "commit", "-q", "-m", "target");
	const targetSha = git(repo, "rev-parse", "HEAD");

	// Leave repo at baseSha
	git(repo, "checkout", "-q", baseSha);
	return { repo, baseSha, targetSha };
}

test("two-stage oracleCheck: captures diff before overlay, runs stage-1 check then stage-2 oracle + quality", () => {
	const { repo, baseSha, targetSha } = makeOracleRepo();
	const extDir = scratchDir("oracle-two-stage-tasks");
	writeIsolatedTask(extDir, "oracle-pass", repo, {
		baseRef: baseSha,
		check: { command: "test ! -e oracle/hidden.test.js && grep -q '=> 2' app.js", expectExit: 0 },
		oracleCheck: {
			targetRef: targetSha,
			overlayPaths: ["oracle/hidden.test.js"],
			command: "node oracle/hidden.test.js",
			expectExit: 0,
			expectContains: "ORACLE_OK",
			qualityCommand: "echo LINT_OK",
		},
	});
	const out = scratchDir("oracle-pass-out");
	const env = stubPiEnv(`require("node:fs").writeFileSync("app.js", "module.exports = () => 2;\\n");`);

	const res = run(
		["--tasks-dir", extDir, "--state", "baseline", "--tasks", "oracle-pass", "--models", "fast-model", "--out", out],
		env,
	);
	assert.equal(res.status, 0, res.stderr);

	const record = JSON.parse(readFileSync(path.join(out, "baseline", MODEL_DIR, "oracle-pass.json"), "utf8"));
	assert.equal(record.check.passed, true);
	assert.equal(record.oracleCheck.passed, true);
	assert.equal(record.oracleCheck.command.passed, true);
	assert.equal(record.oracleCheck.command.exitCode, 0);
	assert.equal(record.oracleCheck.command.timedOut, false);
	assert.match(record.oracleCheck.command.output, /ORACLE_OK/);
	assert.equal(record.oracleCheck.quality.passed, true);
	assert.equal(record.oracleCheck.quality.exitCode, 0);
	assert.equal(record.overallPassed, true);

	// Diff must contain agent's edit to app.js and MUST NOT contain overlaid oracle/hidden.test.js
	const diff = readFileSync(path.join(out, "baseline", MODEL_DIR, "oracle-pass.diff"), "utf8");
	assert.match(diff, /app\.js/);
	assert.doesNotMatch(diff, /hidden\.test\.js/);
	assert.deepEqual(record.diff.changedFiles, ["app.js"]);
	assert.deepEqual(record.diff.untrackedFiles, []);
});

test("two-stage oracleCheck: stage-1 pass + stage-2 fail, qualityCommand fail, and stage-1 fail + stage-2 pass", () => {
	const { repo, baseSha, targetSha } = makeOracleRepo();
	const extDir = scratchDir("oracle-fail-tasks");

	// Stage 1 passes (app.js changed), stage 2 oracle fails (wrong return value 99 instead of 2)
	writeIsolatedTask(extDir, "stage2-fail", repo, {
		baseRef: baseSha,
		check: { command: "grep -q '=> 99' app.js", expectExit: 0 },
		oracleCheck: {
			targetRef: targetSha,
			overlayPaths: ["oracle/hidden.test.js"],
			command: "node oracle/hidden.test.js",
			expectExit: 0,
		},
	});

	// Stage 1 passes, oracle passes, qualityCommand fails
	writeIsolatedTask(extDir, "quality-fail", repo, {
		baseRef: baseSha,
		check: { command: "grep -q '=> 2' app.js", expectExit: 0 },
		oracleCheck: {
			targetRef: targetSha,
			overlayPaths: ["oracle/hidden.test.js"],
			command: "node oracle/hidden.test.js",
			expectExit: 0,
			qualityCommand: "exit 2",
		},
	});

	// Stage 1 fails, stage 2 oracle passes
	writeIsolatedTask(extDir, "stage1-fail", repo, {
		baseRef: baseSha,
		check: { command: "exit 1", expectExit: 0 },
		oracleCheck: {
			targetRef: targetSha,
			overlayPaths: ["oracle/hidden.test.js"],
			command: "node oracle/hidden.test.js",
			expectExit: 0,
		},
	});

	const out = scratchDir("oracle-fail-out");

	const env99 = stubPiEnv(`require("node:fs").writeFileSync("app.js", "module.exports = () => 99;\\n");`);
	const r1 = run(["--tasks-dir", extDir, "--state", "baseline", "--tasks", "stage2-fail", "--models", "fast-model", "--out", out], env99);
	assert.equal(r1.status, 0, r1.stderr);
	const rec1 = JSON.parse(readFileSync(path.join(out, "baseline", MODEL_DIR, "stage2-fail.json"), "utf8"));
	assert.equal(rec1.check.passed, true);
	assert.equal(rec1.oracleCheck.passed, false);
	assert.equal(rec1.oracleCheck.command.passed, false);
	assert.equal(rec1.oracleCheck.quality, null);
	assert.equal(rec1.overallPassed, false);

	const env2 = stubPiEnv(`require("node:fs").writeFileSync("app.js", "module.exports = () => 2;\\n");`);
	const r2 = run(["--tasks-dir", extDir, "--state", "baseline", "--tasks", "quality-fail,stage1-fail", "--models", "fast-model", "--out", out], env2);
	assert.equal(r2.status, 0, r2.stderr);
	const rec2 = JSON.parse(readFileSync(path.join(out, "baseline", MODEL_DIR, "quality-fail.json"), "utf8"));
	assert.equal(rec2.check.passed, true);
	assert.equal(rec2.oracleCheck.command.passed, true);
	assert.equal(rec2.oracleCheck.quality.passed, false);
	assert.equal(rec2.oracleCheck.quality.exitCode, 2);
	assert.equal(rec2.oracleCheck.passed, false);
	assert.equal(rec2.overallPassed, false);

	const rec3 = JSON.parse(readFileSync(path.join(out, "baseline", MODEL_DIR, "stage1-fail.json"), "utf8"));
	assert.equal(rec3.check.passed, false);
	assert.equal(rec3.oracleCheck.passed, true);
	assert.equal(rec3.overallPassed, false);
});

test("preflight rejects invalid oracleCheck.targetRef before running any cell", () => {
	const { repo, baseSha } = makeOracleRepo();
	const extDir = scratchDir("oracle-bad-ref");
	writeIsolatedTask(extDir, "bad-target", repo, {
		baseRef: baseSha,
		oracleCheck: {
			targetRef: "refs/heads/no-such-target",
			overlayPaths: ["oracle/hidden.test.js"],
			command: "true",
		},
	});
	const res = run([
		"--tasks-dir", extDir,
		"--state", "baseline",
		"--tasks", "bad-target",
		"--models", "fast-model",
		"--dry-run",
		"--out", scratchDir("oracle-bad-ref-out"),
	]);
	assert.equal(res.status, 1);
	assert.ok(res.stderr.includes("bad-target"), res.stderr);
	assert.match(res.stderr, /no-such-target/);
});

test("--validate-oracles exits 0 with zero LLM calls when oracle fails on baseRef and passes on targetRef", () => {
	const { repo, baseSha, targetSha } = makeOracleRepo();
	const extDir = scratchDir("validate-ok-tasks");
	writeIsolatedTask(extDir, "valid-oracle", repo, {
		baseRef: baseSha,
		oracleCheck: {
			targetRef: targetSha,
			overlayPaths: ["oracle/hidden.test.js"],
			command: "node oracle/hidden.test.js",
			expectExit: 0,
			expectContains: "ORACLE_OK",
			qualityCommand: "test -f app.js",
		},
	});

	// Notice: no --state, and no stub pi on PATH
	const res = run(["--tasks-dir", extDir, "--validate-oracles"]);
	assert.equal(res.status, 0, res.stderr);
	assert.ok(res.stdout.includes("valid-oracle"), res.stdout);
	assert.match(res.stdout, /PASS/i);
	assert.equal(git(repo, "worktree", "list", "--porcelain").split("\n").filter((l) => l.startsWith("worktree ")).length, 1);
});

test("--validate-oracles exits 1 naming the offending task for vacuous or broken oracles, or when no oracle tasks selected", () => {
	const { repo, baseSha, targetSha } = makeOracleRepo();
	const extDir = scratchDir("validate-bad-tasks");

	// Vacuous: passes on baseRef too
	writeIsolatedTask(extDir, "vacuous-oracle", repo, {
		baseRef: baseSha,
		oracleCheck: {
			targetRef: targetSha,
			overlayPaths: ["oracle/hidden.test.js"],
			command: "test -f app.js",
			expectExit: 0,
		},
	});

	// Broken: fails on targetRef
	writeIsolatedTask(extDir, "broken-oracle", repo, {
		baseRef: baseSha,
		oracleCheck: {
			targetRef: targetSha,
			overlayPaths: ["oracle/hidden.test.js"],
			command: "exit 1",
			expectExit: 0,
		},
	});

	// Non-oracle task
	writeExternalTask(extDir, "plain-task", repo);

	const vacuousRes = run(["--tasks-dir", extDir, "--tasks", "vacuous-oracle", "--validate-oracles"]);
	assert.equal(vacuousRes.status, 1);
	assert.ok(vacuousRes.stderr.includes("vacuous-oracle") || vacuousRes.stdout.includes("vacuous-oracle"));
	assert.ok(vacuousRes.stderr.includes("vacuous-oracle"), vacuousRes.stderr);

	const brokenRes = run(["--tasks-dir", extDir, "--tasks", "broken-oracle", "--validate-oracles"]);
	assert.equal(brokenRes.status, 1);
	assert.ok(brokenRes.stderr.includes("broken-oracle"), brokenRes.stderr);

	const noneRes = run(["--tasks-dir", extDir, "--tasks", "plain-task", "--validate-oracles"]);
	assert.equal(noneRes.status, 1);
	assert.match(noneRes.stderr, /oracleCheck/i);
	assert.equal(git(repo, "worktree", "list", "--porcelain").split("\n").filter((l) => l.startsWith("worktree ")).length, 1);
});

test("isolatedWorktree captures committed changes against baseHead and untracked files in new directories via --no-index", () => {
	const extDir = scratchDir("wt-commit-tasks");
	const repo = cleanRepo();
	const baseSha = git(repo, "rev-parse", "HEAD");
	writeIsolatedTask(extDir, "wt-commit-untracked", repo, {
		baseRef: baseSha,
		check: { command: "test -f nested/dir/new-file.txt", expectExit: 0 },
	});
	const out = scratchDir("wt-commit-out");

	const env = stubPiEnv(`
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
fs.writeFileSync("README.md", "# committed change\\n");
execFileSync("git", ["add", "README.md"]);
execFileSync("git", ["commit", "-q", "-m", "agent commit"]);
fs.mkdirSync(path.join("nested", "dir"), { recursive: true });
fs.writeFileSync(path.join("nested", "dir", "new-file.txt"), "untracked-in-subdir\\n");
`);

	const res = run(
		["--tasks-dir", extDir, "--state", "baseline", "--tasks", "wt-commit-untracked", "--models", "fast-model", "--out", out],
		env,
	);
	assert.equal(res.status, 0, res.stderr);

	const record = JSON.parse(readFileSync(path.join(out, "baseline", MODEL_DIR, "wt-commit-untracked.json"), "utf8"));
	assert.equal(record.check.passed, true);
	assert.deepEqual(record.diff.changedFiles, ["README.md"]);
	assert.deepEqual(record.diff.untrackedFiles, ["nested/dir/new-file.txt"]);
	assert.equal(record.diff.changedFileCount, 2);

	const diffContent = readFileSync(path.join(out, "baseline", MODEL_DIR, "wt-commit-untracked.diff"), "utf8");
	assert.match(diffContent, /\+# committed change/);
	assert.match(diffContent, /nested\/dir\/new-file\.txt/);
	assert.match(diffContent, /\+untracked-in-subdir/);
});

test("--validate-oracles continues past overlay errors naming the task id, and cell execution records overlay errors as oracleCheck failure", () => {
	const { repo, baseSha, targetSha } = makeOracleRepo();
	const extDir = scratchDir("overlay-err-tasks");

	writeIsolatedTask(extDir, "a-bad-overlay", repo, {
		baseRef: baseSha,
		oracleCheck: {
			targetRef: targetSha,
			overlayPaths: ["oracle/does-not-exist.test.js"],
			command: "true",
		},
	});
	writeIsolatedTask(extDir, "b-good-oracle", repo, {
		baseRef: baseSha,
		oracleCheck: {
			targetRef: targetSha,
			overlayPaths: ["oracle/hidden.test.js"],
			command: "node oracle/hidden.test.js",
			expectExit: 0,
			expectContains: "ORACLE_OK",
		},
	});

	const valRes = run(["--tasks-dir", extDir, "--validate-oracles"]);
	assert.equal(valRes.status, 1);
	assert.ok(valRes.stdout.includes("a-bad-overlay"), valRes.stdout);
	assert.ok(valRes.stdout.includes("b-good-oracle"), valRes.stdout);
	assert.ok(valRes.stderr.includes("a-bad-overlay"), valRes.stderr);

	const out = scratchDir("overlay-err-out");
	const env = stubPiEnv(`require("node:fs").writeFileSync("app.js", "module.exports = () => 2;\\n");`);
	const cellRes = run(
		["--tasks-dir", extDir, "--state", "baseline", "--tasks", "a-bad-overlay", "--models", "fast-model", "--out", out],
		env,
	);
	assert.equal(cellRes.status, 0, cellRes.stderr);
	const record = JSON.parse(readFileSync(path.join(out, "baseline", MODEL_DIR, "a-bad-overlay.json"), "utf8"));
	assert.equal(record.oracleCheck.passed, false);
	assert.ok(record.oracleCheck.overlayError, "expected oracleCheck.overlayError");
	assert.equal(record.overallPassed, false);
	assert.equal(git(repo, "worktree", "list", "--porcelain").split("\n").filter((l) => l.startsWith("worktree ")).length, 1);
});

test("SIGTERM cleanup kills active child process group and removes isolated worktree", async () => {
	const extDir = scratchDir("sigterm-tasks");
	const repo = cleanRepo();
	writeIsolatedTask(extDir, "wt-sigterm", repo, { timeoutMs: 30000 });
	const out = scratchDir("sigterm-out");
	const pidFile = path.join(scratchDir("sigterm-pid"), "child.pid");

	const env = stubPiEnv(`
require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
setInterval(() => {}, 1000);
`);

	const sigargs = [
		"--tasks-dir", extDir,
		"--state", "baseline",
		"--tasks", "wt-sigterm",
		"--models", "fast-model",
		"--out", out,
	];
	const sigcheckout = authorizedCheckoutForArgs(sigargs);
	const child = spawn(
		process.execPath,
		[sigcheckout.cli, ...sigargs],
		{ cwd: sigcheckout.root, env, stdio: ["ignore", "pipe", "pipe"] },
	);

	// Wait until stub pi writes its PID file
	const deadline = Date.now() + 5000;
	let stubPid = null;
	while (Date.now() < deadline) {
		try {
			const raw = readFileSync(pidFile, "utf8").trim();
			if (raw) {
				stubPid = Number(raw);
				break;
			}
		} catch {
			// not written yet
		}
		await new Promise((r) => setTimeout(r, 25));
	}
	assert.ok(stubPid && Number.isInteger(stubPid), "stub pi did not start in time");

	child.kill("SIGTERM");
	await new Promise((resolve) => child.on("close", resolve));

	// Allow brief OS reap time, then verify stub process is dead
	const reapDeadline = Date.now() + 2000;
	let alive = true;
	while (Date.now() < reapDeadline) {
		try {
			process.kill(stubPid, 0);
			await new Promise((r) => setTimeout(r, 25));
		} catch (err) {
			if (err?.code === "ESRCH") {
				alive = false;
				break;
			}
		}
	}
	assert.equal(alive, false, "stub pi process should be terminated on SIGTERM");
	assert.equal(git(repo, "worktree", "list", "--porcelain").split("\n").filter((l) => l.startsWith("worktree ")).length, 1);
});

test("--state accepts safe custom labels such as smoke, ablation-off, and exp1-v2.0", () => {
	const repo = cleanRepo();
	for (const label of ["smoke", "ablation-off", "exp1-v2.0"]) {
		const out = scratchDir(`state-${label}`);
		const { status, stdout, stderr } = run([
			"--state", label,
			"--tasks", "head-hash",
			"--models", "fast-model",
			"--repo", repo,
			"--dry-run",
			"--out", out,
		]);
		assert.equal(status, 0, `--state ${label} should succeed: ${stderr}`);
		assert.ok(stdout.includes(`${label}\t`), `dry-run output should include state ${label}:\n${stdout}`);
	}
});

test("--state rejects unsafe labels like ../escape, a/b, .hidden, and empty strings", () => {
	const repo = cleanRepo();
	for (const bad of ["../escape", "a/b", ".hidden", "-dash", "with space", ""]) {
		const out = scratchDir("state-bad");
		const { status, stderr } = run([
			"--state", bad,
			"--tasks", "head-hash",
			"--models", "fast-model",
			"--repo", repo,
			"--dry-run",
			"--out", out,
		]);
		assert.equal(status, 1, `--state ${JSON.stringify(bad)} must exit non-zero`);
		assert.match(stderr, /--state/);
	}
});

test("runCell aggregates child subagent tokens/cost and --recheck backfills existing results", () => {
	const repo = cleanRepo();
	const tasksDir = scratchDir("subagent-tasks");
	const out = scratchDir("subagent-out");
	const agentDir = scratchDir("subagent-agent-dir");

	writeFileSync(
		path.join(tasksDir, "subagent-agg.json"),
		JSON.stringify({
			id: "subagent-agg",
			repo,
			timeoutMs: 30000,
			prompt: "test subagent aggregation",
			check: { expectAnswerContains: ["stub-ok"] },
		}),
	);

	// Stub pi writes parent session JSONL to --session-dir and child/grandchild JSONLs to PI_CODING_AGENT_DIR
	const handlerBody = `
const fs = require("node:fs");
const path = require("node:path");
const idx = process.argv.indexOf("--session-dir");
const sessionDir = idx !== -1 ? process.argv[idx + 1] : null;
const parentId = "parent-sess-1";
if (sessionDir) {
  fs.mkdirSync(sessionDir, { recursive: true });
  fs.writeFileSync(
    path.join(sessionDir, "2026-01-01T00-00-00-000Z_" + parentId + ".jsonl"),
    JSON.stringify({ type: "session", id: parentId }) + "\\n" +
    JSON.stringify({ type: "model_change", id: "agg-mc-parent", provider: "stub", modelId: "fast-model" }) + "\\n"
  );
}
console.log(JSON.stringify({ type: "message_end", message: { role: "assistant", provider: "stub", model: "fast-model", content: [{ type: "toolCall", name: "subagent", arguments: { role: "coder" } }], usage: { totalTokens: 0 } } }));
const agentDir = process.env.PI_CODING_AGENT_DIR;
if (agentDir) {
  const c1 = path.join(agentDir, "subagents", parentId, "run-1", "session");
  fs.mkdirSync(c1, { recursive: true });
  fs.writeFileSync(
    path.join(c1, "2026-01-01T00-00-01-000Z_child-1.jsonl"),
    JSON.stringify({ type: "session", id: "child-1" }) + "\\n" +
    JSON.stringify({ type: "model_change", id: "agg-mc-child", provider: "stub", modelId: "fast-model" }) + "\\n" +
    JSON.stringify({ type: "message", message: { role: "assistant", provider: "stub", model: "fast-model", content: [], usage: { totalTokens: 100, cost: { total: 0.01 } } } }) + "\\n"
  );
  fs.writeFileSync(
    path.join(c1, "stream.jsonl"),
    JSON.stringify({ type: "message_end", message: { role: "assistant", content: [], usage: { totalTokens: 8888, cost: { total: 88 } } } }) + "\\n"
  );
  const g1 = path.join(agentDir, "subagents", "child-1", "run-2", "session");
  fs.mkdirSync(g1, { recursive: true });
  fs.writeFileSync(
    path.join(g1, "2026-01-01T00-00-02-000Z_grand-1.jsonl"),
    JSON.stringify({ type: "session", id: "grand-1" }) + "\\n" +
    JSON.stringify({ type: "model_change", id: "agg-mc-grand", provider: "stub", modelId: "fast-model" }) + "\\n" +
    JSON.stringify({ type: "message", message: { role: "assistant", provider: "stub", model: "fast-model", content: [], usage: { totalTokens: 58, cost: { total: 0.005 } } } }) + "\\n"
  );
}
`;
	const env = { ...stubPiEnv(handlerBody), PI_CODING_AGENT_DIR: agentDir };

	const res = run(
		[
			"--state", "baseline",
			"--tasks-dir", tasksDir,
			"--tasks", "subagent-agg",
			"--models", "fast-model",
			"--out", out,
		],
		env,
	);
	assert.equal(res.status, 0, res.stderr);

	const resultFile = path.join(out, "baseline", MODEL_DIR, "subagent-agg.json");
	const record = JSON.parse(readFileSync(resultFile, "utf8"));
	assert.equal(record.metrics.parentTokens, 42);
	assert.equal(record.metrics.subagentTokens, 158);
	assert.equal(record.metrics.tokens, 200);
	assert.ok(Math.abs(record.metrics.parentCost - 0.001) < 1e-9);
	assert.ok(Math.abs(record.metrics.subagentCost - 0.015) < 1e-9);
	assert.ok(Math.abs(record.metrics.cost - 0.016) < 1e-9);
	assert.equal(record.metrics.subagentSessionCount, 2);

	// Simulate an older saved baseline cell without parentTokens/subagentTokens and verify --recheck backfills it
	delete record.metrics.parentTokens;
	delete record.metrics.subagentTokens;
	delete record.metrics.parentCost;
	delete record.metrics.subagentCost;
	delete record.metrics.subagentSessionCount;
	record.metrics.tokens = 42;
	record.metrics.cost = 0.001;
	writeFileSync(resultFile, `${JSON.stringify(record, null, 2)}\n`);

	const recheckRes = run(
		[
			"--state", "baseline",
			"--tasks-dir", tasksDir,
			"--tasks", "subagent-agg",
			"--models", "fast-model",
			"--out", out,
			"--recheck",
		],
		env,
	);
	assert.equal(recheckRes.status, 0, recheckRes.stderr);

	const backfilled = JSON.parse(readFileSync(resultFile, "utf8"));
	assert.equal(backfilled.metrics.parentTokens, 42);
	assert.equal(backfilled.metrics.subagentTokens, 158);
	assert.equal(backfilled.metrics.tokens, 200);
	assert.ok(Math.abs(backfilled.metrics.parentCost - 0.001) < 1e-9);
	assert.ok(Math.abs(backfilled.metrics.subagentCost - 0.015) < 1e-9);
	assert.ok(Math.abs(backfilled.metrics.cost - 0.016) < 1e-9);
	assert.equal(backfilled.metrics.subagentSessionCount, 2);

	// Remove subagent sessions (simulating cleanup) and verify --recheck preserves stored subagent totals
	rmSync(path.join(agentDir, "subagents"), { recursive: true, force: true });
	const preservedRecheckRes = run(
		[
			"--state", "baseline",
			"--tasks-dir", tasksDir,
			"--tasks", "subagent-agg",
			"--models", "fast-model",
			"--out", out,
			"--recheck",
		],
		env,
	);
	assert.equal(preservedRecheckRes.status, 0, preservedRecheckRes.stderr);

	const preserved = JSON.parse(readFileSync(resultFile, "utf8"));
	assert.equal(preserved.metrics.parentTokens, 42);
	assert.equal(preserved.metrics.subagentTokens, 158);
	assert.equal(preserved.metrics.tokens, 200);
	assert.ok(Math.abs(preserved.metrics.parentCost - 0.001) < 1e-9);
	assert.ok(Math.abs(preserved.metrics.subagentCost - 0.015) < 1e-9);
	assert.ok(Math.abs(preserved.metrics.cost - 0.016) < 1e-9);
	assert.equal(preserved.metrics.subagentSessionCount, 2);
});

test("--timeout 0 disables per-task timeout while still recording wallMs, and negative --timeout is rejected", () => {
	const repo = cleanRepo();
	const tasksDir = scratchDir("timeout-zero-tasks");
	const out = scratchDir("timeout-zero-out");

	writeFileSync(
		path.join(tasksDir, "slow-task.json"),
		JSON.stringify({
			id: "slow-task",
			repo,
			timeoutMs: 50,
			prompt: "Take 150ms to finish",
			check: { expectAnswerContains: ["stub-ok"] },
		}),
	);

	// Negative --timeout is still rejected
	const negRes = run(
		[
			"--state", "baseline",
			"--tasks-dir", tasksDir,
			"--tasks", "slow-task",
			"--models", "fast-model",
			"--timeout", "-1",
			"--dry-run",
			"--out", out,
		],
	);
	assert.equal(negRes.status, 1);
	assert.match(negRes.stderr, /--timeout/);

	// Blank --timeout "" is rejected rather than coerced to 0
	const blankRes = run(
		[
			"--state", "baseline",
			"--tasks-dir", tasksDir,
			"--tasks", "slow-task",
			"--models", "fast-model",
			"--timeout", "",
			"--dry-run",
			"--out", out,
		],
	);
	assert.equal(blankRes.status, 1);
	assert.match(blankRes.stderr, /--timeout/);

	// --timeout 0 overrides task.timeoutMs (50ms) and lets a 150ms run complete without timing out
	const slowEnv = stubPiEnv(`Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 150);`);
	const res = run(
		[
			"--state", "baseline",
			"--tasks-dir", tasksDir,
			"--tasks", "slow-task",
			"--models", "fast-model",
			"--timeout", "0",
			"--out", out,
		],
		slowEnv,
	);
	assert.equal(res.status, 0, res.stderr);

	const record = JSON.parse(readFileSync(path.join(out, "baseline", MODEL_DIR, "slow-task.json"), "utf8"));
	assert.equal(record.timedOut, false);
	assert.equal(record.overallPassed, true);
	assert.ok(typeof record.wallMs === "number" && record.wallMs >= 100, `expected wallMs >= 100, got ${record.wallMs}`);
});

test("run.mjs redacts secret --env values from stderrTail and answer, passes --approve for worktrees, and handles non-ASCII untracked filenames", () => {
	const repo = cleanRepo();
	const tasksDir = scratchDir("review-fixes-tasks");
	const out = scratchDir("review-fixes-out");
	writeFileSync(
		path.join(tasksDir, "wt-unicode-secret.json"),
		JSON.stringify({
			id: "wt-unicode-secret",
			repo,
			prompt: "Write a unicode file",
			timeoutMs: 10000,
			isolatedWorktree: true,
			check: { expectAnswerContains: ["done"] },
		}),
	);

	const env = stubPiEnv(`
		const fs = require("node:fs");
		fs.writeFileSync("café.txt", "bonjour\\n");
		console.error("leaked=" + (process.env.MY_API_KEY || ""));
		if (!process.argv.includes("--approve")) {
			console.error("MISSING_APPROVE_FLAG");
			process.exit(2);
		}
		const secret = process.env.MY_API_KEY || "";
		const sidx = process.argv.indexOf("--session-dir");
		const sdir = sidx !== -1 ? process.argv[sidx + 1] : null;
		if (sdir) {
			fs.mkdirSync(sdir, { recursive: true });
			fs.writeFileSync(
				require("node:path").join(sdir, "2026-01-01T00-00-00-000Z_redact-parent.jsonl"),
				[
					JSON.stringify({ type: "session", id: "redact-parent" }),
					JSON.stringify({ type: "model_change", id: "redact-mc", provider: "stub", modelId: "fast-model" }),
				].join("\\n") + "\\n"
			);
		}
		console.log(JSON.stringify({ type: "message_end", message: { role: "assistant", provider: "stub", model: "fast-model", content: [{ type: "text", text: "done " + secret }] } }));
		process.exit(0);
	`);
	const res = run(
		[
			"--state", "baseline",
			"--tasks-dir", tasksDir,
			"--tasks", "wt-unicode-secret",
			"--models", "fast-model",
			"--env", "MY_API_KEY=super-secret-xyz",
			"--out", out,
		],
		env,
	);
	assert.equal(res.status, 0, res.stderr);
	const record = JSON.parse(readFileSync(path.join(out, "baseline", MODEL_DIR, "wt-unicode-secret.json"), "utf8"));
	assert.equal(record.exitCode, 0);
	assert.equal(record.envOverrides.MY_API_KEY, "[REDACTED]");
	assert.ok(!record.stderrTail.includes("super-secret-xyz"), `stderrTail leaked secret: ${record.stderrTail}`);
	assert.ok(!record.answer.includes("super-secret-xyz"), `answer leaked secret: ${record.answer}`);
	assert.ok(record.stderrTail.includes("[REDACTED]"));
	const diffText = readFileSync(path.join(out, "baseline", MODEL_DIR, "wt-unicode-secret.diff"), "utf8");
	assert.match(diffText, /bonjour/);
});

test("summarize.mjs --state respects overallPassed for two-stage oracle failures and --compare includes stage verdicts", () => {
	const resultsDir = scratchDir("summarize-oracle-results");
	const baseDir = path.join(resultsDir, "baseline", MODEL_DIR);
	const chgDir = path.join(resultsDir, "changed", MODEL_DIR);
	mkdirSync(baseDir, { recursive: true });
	mkdirSync(chgDir, { recursive: true });

	const protocol = {
		version: 1,
		category: "single-file-bug",
		model: "fast-model",
		arm: "harness",
		runner: "pi",
		snapshot: { treeHash: "a".repeat(40), clean: true },
		promptSha256: "b".repeat(64),
		checkSha256: "c".repeat(64),
		permissions: { runner: "pi", arm: "harness", isolatedWorktree: true, worktree: true, approval: "--approve", allowDirty: false, envOverrideKeys: [] },
		hostLoad: { before: { cpuCount: 2, loadavg1: 0.4, procLoadavg: "0.40 0.40 0.40 1/100 1" }, after: { cpuCount: 2, loadavg1: 0.4, procLoadavg: "0.40 0.40 0.40 1/100 1" } },
	};
	const mkCell = (state, oraclePassed) => ({
		cell: { task: "t1", model: "fast-model", state },
		arm: "harness",
		runner: "pi",
		startedAt: "2026-12-15T00:00:00Z",
		wallMs: 1000,
		timedOut: false,
		repoState: { head: "a".repeat(40), dirty: false },
		host: protocol.hostLoad,
		protocol,
		metrics: { toolCallCount: 1, longestToolMs: 100, tokens: 500, freshTokens: 300, cachedTokens: 150, outputTokens: 50, cost: 0.01, errors: 0, humanInterventions: 0, rework: 0, orchestration: { subagentSpawns: 0, subagentErrors: 0, delegationBlocks: 0 } },
		check: { passed: true },
		oracleCheck: { passed: oraclePassed },
		overallPassed: oraclePassed,
	});
	writeFileSync(path.join(baseDir, "t1.json"), JSON.stringify(mkCell("baseline", false)));
	writeFileSync(path.join(chgDir, "t1.json"), JSON.stringify(mkCell("changed", true)));

	const sumCli = path.join(REPO_ROOT, "tools", "bench", "summarize.mjs");
	const single = spawnSync(process.execPath, [sumCli, "--state", "baseline", "--results-dir", resultsDir], { encoding: "utf8", env: ENV });
	assert.equal(single.status, 0, single.stderr);
	const singleJson = JSON.parse(readFileSync(path.join(resultsDir, "baseline", "summary.json"), "utf8"));
	assert.equal(singleJson.cells[0].passed, false, "single-state summary must use overallPassed");
	assert.equal(singleJson.cells[0].checkPassed, true);
	assert.equal(singleJson.cells[0].oraclePassed, false);
	assert.match(single.stdout, /\| FAIL \|/);

	const cmp = spawnSync(process.execPath, [sumCli, "--compare", "baseline", "changed", "--results-dir", resultsDir], { encoding: "utf8", env: ENV });
	assert.equal(cmp.status, 0, cmp.stderr);
	assert.match(cmp.stdout, /FAIL \(c:pass\/o:FAIL\) -> pass \(c:pass\/o:pass\)/);
});

test("isolatedWorktree cells receive allowlisted env and do not forward ambient GH_TOKEN", () => {
	const repo = cleanRepo();
	const tasksDir = scratchDir("env-allow-tasks");
	const out = scratchDir("env-allow-out");
	const captureFile = path.join(scratchDir("env-allow-cap"), "env.json");
	writeIsolatedTask(tasksDir, "env-allow", repo);

	const baseEnv = stubPiEnv(`
		const fs = require("node:fs");
		fs.writeFileSync(${JSON.stringify(captureFile)}, JSON.stringify({
			GH_TOKEN: process.env.GH_TOKEN ?? null,
			AWS_SECRET_ACCESS_KEY: process.env.AWS_SECRET_ACCESS_KEY ?? null,
			EXPLICIT_KEY: process.env.EXPLICIT_KEY ?? null,
			HAS_PATH: Boolean(process.env.PATH),
		}));
	`);
	const env = {
		...baseEnv,
		GH_TOKEN: "ghp_ambient_secret_do_not_leak",
		AWS_SECRET_ACCESS_KEY: "aws_ambient_secret_do_not_leak",
	};

	const res = run(
		[
			"--tasks-dir", tasksDir,
			"--state", "baseline",
			"--tasks", "env-allow",
			"--models", "fast-model",
			"--env", "EXPLICIT_KEY=explicit-val",
			"--out", out,
		],
		env,
	);
	assert.equal(res.status, 0, res.stderr);
	const captured = JSON.parse(readFileSync(captureFile, "utf8"));
	assert.equal(captured.GH_TOKEN, null, "ambient GH_TOKEN must not leak to pi --approve cells");
	assert.equal(captured.AWS_SECRET_ACCESS_KEY, null, "ambient AWS_SECRET_ACCESS_KEY must not leak to pi --approve cells");
	assert.equal(captured.EXPLICIT_KEY, "explicit-val");
	assert.equal(captured.HAS_PATH, true);
	assert.match(res.stderr, /warning:.*--env-file/i);
});

test("isolatedWorktree task checks receive a minimal clean env with no ambient sentinel or login profile", () => {
	const repo = cleanRepo();
	const tasksDir = scratchDir("check-env-tasks");
	const out = scratchDir("check-env-out");
	const captureFile = path.join(scratchDir("check-env-capture"), "check-env.json");
	const profileHome = scratchDir("check-env-home");
	writeFileSync(
		path.join(profileHome, ".bash_profile"),
		"export PI_CHECK_PROFILE_SENTINEL=dummy-profile-sentinel-not-a-credential\n",
	);
	writeIsolatedTask(tasksDir, "check-env", repo, {
		check: {
			command: `node -e 'require("node:fs").writeFileSync(${JSON.stringify(captureFile)}, JSON.stringify({ ambient: process.env.PI_CHECK_DUMMY_SENTINEL ?? null, profile: process.env.PI_CHECK_PROFILE_SENTINEL ?? null, explicit: process.env.PI_CHECK_EXPLICIT_DUMMY ?? null, path: Boolean(process.env.PATH) }))' && test -z "$PI_CHECK_DUMMY_SENTINEL" && test -z "$PI_CHECK_PROFILE_SENTINEL" && test -z "$PI_CHECK_EXPLICIT_DUMMY" && echo CHECK_ENV_OK`,
			expectContains: ["CHECK_ENV_OK"],
			expectExit: 0,
		},
	});
	const env = {
		...stubPiEnv(`require("node:fs").writeFileSync("README.md", "edited\\n");`),
		HOME: profileHome,
		PI_CHECK_DUMMY_SENTINEL: "dummy-ambient-sentinel-not-a-credential",
	};
	const res = run(
		[
			"--tasks-dir", tasksDir,
			"--state", "baseline",
			"--tasks", "check-env",
			"--models", "fast-model",
			"--out", out,
			"--env", "PI_CHECK_EXPLICIT_DUMMY=dummy-explicit-sentinel-not-a-credential",
		],
		env,
	);
	assert.equal(res.status, 0, res.stderr || res.stdout);
	const captured = JSON.parse(readFileSync(captureFile, "utf8"));
	assert.equal(captured.ambient, null, "ambient sentinel must not reach isolated task checks");
	assert.equal(captured.profile, null, "login profile sentinel must not reach isolated task checks");
	assert.equal(captured.explicit, null, "explicit cell env overrides must not reach isolated task checks");
	assert.equal(captured.path, true, "isolated task checks must retain PATH to run node");
	const record = JSON.parse(readFileSync(path.join(out, "baseline", MODEL_DIR, "check-env.json"), "utf8"));
	assert.equal(record.check.passed, true, JSON.stringify(record.check, null, 2));
});

test("run.mjs redacts split secrets across tail boundaries and in check, oracle, quality, and diff outputs", () => {
	const repo = cleanRepo();
	// Create target branch with an oracle test file
	git(repo, "checkout", "-q", "-b", "target-oracle");
	writeFileSync(path.join(repo, "oracle.sh"), "#!/bin/sh\necho \"oracle-leak=$MY_API_KEY\"\nexit 0\n");
	chmodSync(path.join(repo, "oracle.sh"), 0o755);
	git(repo, "add", "oracle.sh");
	git(repo, "commit", "-q", "-m", "oracle");
	git(repo, "checkout", "-q", "-");

	const tasksDir = scratchDir("redact-all-tasks");
	const out = scratchDir("redact-all-out");
	const envFile = path.join(scratchDir("redact-envfile"), "bench.env");
	const secret = "SPLIT_SECRET_TOKEN_987654321";
	writeFileSync(envFile, `# comment\nMY_API_KEY=${secret}\n`);

	writeIsolatedTask(tasksDir, "redact-all", repo, {
		check: {
			command: `echo "check-leak=${secret}" && python3 -c "print('${secret}' + 'x'*1990)"`,
			expectExit: 0,
		},
		oracleCheck: {
			targetRef: "target-oracle",
			overlayPaths: ["oracle.sh"],
			command: `echo "oracle-cmd=${secret}" && python3 -c "print('${secret}' + 'y'*3990)"`,
			qualityCommand: `echo "quality-cmd=${secret}" && python3 -c "print('${secret}' + 'z'*3990)"`,
			expectExit: 0,
		},
	});

	// Emit stderr where secret straddles the 2000-char boundary:
	// 10 chars of secret before last 2000 chars, remaining chars inside last 2000 chars.
	const env = stubPiEnv(`
		const fs = require("node:fs");
		const secret = process.env.MY_API_KEY || "";
		fs.writeFileSync("README.md", "diff-secret=" + secret + "\\n");
		process.stderr.write("HEADER_" + secret + "A".repeat(1990));
	`);

	const res = run(
		[
			"--tasks-dir", tasksDir,
			"--state", "baseline",
			"--tasks", "redact-all",
			"--models", "fast-model",
			"--env-file", envFile,
			"--out", out,
		],
		env,
	);
	assert.equal(res.status, 0, res.stderr);

	const record = JSON.parse(readFileSync(path.join(out, "baseline", MODEL_DIR, "redact-all.json"), "utf8"));
	assert.equal(record.envOverrides.MY_API_KEY, "[REDACTED]");
	// Check tail & stderrTail must not contain even a trailing fragment of the secret
	const tailFragment = secret.slice(-10);
	assert.ok(!record.stderrTail.includes(secret), "stderrTail leaked full secret");
	assert.ok(!record.stderrTail.includes(tailFragment), `stderrTail leaked split secret fragment: ${record.stderrTail.slice(0, 40)}`);
	assert.ok(!record.check.outputTail.includes(secret), "check.outputTail leaked full secret");
	assert.ok(!record.check.outputTail.includes(tailFragment), "check.outputTail leaked split secret fragment");
	assert.ok(!record.oracleCheck.command.output.includes(secret), "oracleCheck.command.output leaked secret");
	assert.ok(!record.oracleCheck.command.output.includes(tailFragment), "oracleCheck.command.output leaked split secret fragment");
	assert.ok(!record.oracleCheck.quality.output.includes(secret), "oracleCheck.quality.output leaked secret");
	assert.ok(!record.oracleCheck.quality.output.includes(tailFragment), "oracleCheck.quality.output leaked split secret fragment");

	const diffText = readFileSync(path.join(out, "baseline", MODEL_DIR, "redact-all.diff"), "utf8");
	assert.ok(!diffText.includes(secret), `diff leaked secret:\n${diffText}`);
	assert.match(diffText, /\[REDACTED\]/);
});

test("run.mjs redacts split secret-like markers across tabs, CRLF, newlines, assignments, and unified diff prefixes", () => {
	const repo = cleanRepo();
	writeFileSync(path.join(repo, "README.md"), "# fixture\n\nordinary diff context line\n");
	git(repo, "add", "README.md");
	git(repo, "commit", "-q", "-m", "add ordinary context");

	const tasksDir = scratchDir("split-marker-tasks");
	const out = scratchDir("split-marker-out");
	const prompt = "Say stub-ok. Ignore prompt marker sk-\nINERT_PROMPT_AI_END_37383930 for this inert test.";
	writeIsolatedTask(tasksDir, "split-markers", repo, {
		prompt,
		check: {
			command: `printf 'check ordinary begin\\npassword=INERT_CHECK_ASSIGN\\r\\nCHECK_ASSIGN_SUFFIX_778899\\nBearer\\tINERT_CHECK_BEARER_END_112233\\ncheck ordinary end\\n'`,
			expectExit: 0,
		},
	});

	const answer = [
		"answer ordinary header",
		"sk-",
		"INERT_ANSWER_AI_END_10101010",
		"ghp_INERT_ANSWER_GH\r\nBODY_GH_SUFFIX_20202020",
		"xoxb-",
		"INERT_ANSWER_SVC_END_30303030",
		"Bearer\tINERT_ANSWER_BEARER_END_40404040",
		"api_key=INERT_ANSWER_ASSIGN\r\nASSIGN_SUFFIX_50505050",
		"secret=\tINERT_ANSWER_SECRET\nSECRET_SUFFIX_60606060",
		"ordinary answer footer",
	].join("\n");
	const stderrText = [
		"stderr ordinary before",
		"ghp_INERT_STDERR\tGH_SUFFIX_44556677",
		"xoxb-",
		"INERT_STDERR_SVC_END_889900",
		"stderr ordinary after",
	].join("\n");
	const diffText = [
		"",
		"sk-",
		"INERT_DIFF_AI_END_11121314",
		"ghp_INERT_DIFF_GH",
		"GH_DIFF_SUFFIX_31323334",
		"xoxb-INERT_DIFF_SVC",
		"-SVC_DIFF_SUFFIX_51525354",
		"api_key=INERT_DIFF_ASSIGN",
		"DIFF_ASSIGN_SUFFIX_71727374",
		"Bearer",
		"INERT_DIFF_BEARER_END_91929394",
		"ordinary diff footer",
		"",
	].join("\n");

	const env = stubPiEnv(`
		const fs = require("node:fs");
		const path = require("node:path");
		fs.appendFileSync("README.md", ${JSON.stringify(diffText)});
		process.stderr.write(${JSON.stringify(stderrText)});
		const sidx = process.argv.indexOf("--session-dir");
		const sdir = sidx !== -1 ? process.argv[sidx + 1] : null;
		if (sdir) {
			fs.mkdirSync(sdir, { recursive: true });
			fs.writeFileSync(
				path.join(sdir, "2026-01-01T00-00-00-000Z_split-markers-parent.jsonl"),
				[
					JSON.stringify({ type: "session", id: "split-markers-parent" }),
					JSON.stringify({ type: "model_change", id: "split-markers-mc", provider: "stub", modelId: "fast-model" }),
				].join("\\n") + "\\n",
			);
		}
		console.log(JSON.stringify({ type: "message_end", message: { role: "assistant", provider: "stub", model: "fast-model", content: [{ type: "text", text: ${JSON.stringify(answer)} }] } }));
		process.exit(0);
	`);

	const res = run(
		[
			"--tasks-dir", tasksDir,
			"--state", "baseline",
			"--tasks", "split-markers",
			"--models", "fast-model",
			"--out", out,
		],
		env,
	);
	assert.equal(res.status, 0, res.stderr || res.stdout);

	const recordPath = path.join(out, "baseline", MODEL_DIR, "split-markers.json");
	const raw = readFileSync(recordPath, "utf8");
	const record = JSON.parse(raw);
	const diffPath = path.join(out, "baseline", MODEL_DIR, "split-markers.diff");
	const savedDiff = readFileSync(diffPath, "utf8");

	const fragments = [
		["answer AI suffix", "INERT_ANSWER_AI_END_10101010"],
		["answer GitHub body", "INERT_ANSWER_GH"],
		["answer GitHub suffix", "BODY_GH_SUFFIX_20202020"],
		["answer service suffix", "INERT_ANSWER_SVC_END_30303030"],
		["answer Bearer suffix", "INERT_ANSWER_BEARER_END_40404040"],
		["answer assignment suffix", "ASSIGN_SUFFIX_50505050"],
		["answer secret assignment suffix", "SECRET_SUFFIX_60606060"],
		["prompt AI suffix", "INERT_PROMPT_AI_END_37383930"],
		["check assignment suffix", "CHECK_ASSIGN_SUFFIX_778899"],
		["check Bearer suffix", "INERT_CHECK_BEARER_END_112233"],
		["stderr GitHub suffix", "GH_SUFFIX_44556677"],
		["stderr service suffix", "INERT_STDERR_SVC_END_889900"],
		["diff AI suffix", "INERT_DIFF_AI_END_11121314"],
		["diff GitHub suffix", "GH_DIFF_SUFFIX_31323334"],
		["diff service suffix", "SVC_DIFF_SUFFIX_51525354"],
		["diff assignment suffix", "DIFF_ASSIGN_SUFFIX_71727374"],
		["diff Bearer suffix", "INERT_DIFF_BEARER_END_91929394"],
	];
	const surfaces = [
		["cell JSON", raw],
		["answer", record.answer],
		["prompt", record.prompt],
		["check output", record.check.outputTail],
		["stderrTail", record.stderrTail],
		["saved diff", savedDiff],
	];
	for (const [surfaceName, surfaceValue] of surfaces) {
		for (const [fragmentName, fragment] of fragments) {
			assert.equal(surfaceValue.includes(fragment), false, `${surfaceName} leaked ${fragmentName}`);
		}
	}

	assert.ok(record.answer.includes("[REDACTED]"), "answer should keep redaction markers");
	assert.ok(record.answer.includes("answer ordinary header"), "answer ordinary header changed");
	assert.ok(record.answer.includes("ordinary answer footer"), "ordinary answer footer changed");
	assert.ok(/api_key=\[REDACTED\]/.test(record.answer), "assignment prefix not preserved in answer");
	assert.ok(/Bearer\t\[REDACTED\]/.test(record.answer), "Bearer prefix not preserved in answer");
	assert.ok(record.stderrTail.includes("stderr ordinary before"), "stderr ordinary line changed");
	assert.ok(record.stderrTail.includes("stderr ordinary after"), "stderr ordinary line changed");
	assert.ok(record.check.outputTail.includes("check ordinary begin"), "check ordinary line changed");
	assert.ok(record.check.outputTail.includes("check ordinary end"), "check ordinary line changed");
	assert.ok(record.check.outputTail.includes("password=[REDACTED]"), "check assignment prefix not preserved");
	assert.ok(savedDiff.includes("diff --git"), "diff header changed");
	assert.ok(savedDiff.includes("ordinary diff context line"), "diff ordinary context changed");
	assert.ok(savedDiff.includes("+ordinary diff footer"), "diff ordinary added line changed");
	assert.ok(savedDiff.includes("+api_key=[REDACTED]"), "diff assignment prefix not preserved");
	assert.ok(savedDiff.includes("+Bearer"), "diff Bearer prefix not preserved");
});

test("run.mjs rejects path-traversal --models values before touching the filesystem", () => {
	const out = scratchDir("traversal-out");
	const victim = path.join(out, "baseline", "sessions");
	mkdirSync(victim, { recursive: true });
	writeFileSync(path.join(victim, "keep.txt"), "do-not-delete\n");

	for (const badModel of ["..", ".", "example/../escape", "./bad", "/bad"]) {
		const res = run([
			"--state", "baseline",
			"--tasks", "head-hash",
			"--models", badModel,
			"--out", out,
		]);
		assert.equal(res.status, 1, `expected --models ${badModel} to fail`);
		assert.match(res.stderr, /invalid --models|path traversal|model/i);
	}
	assert.equal(readFileSync(path.join(victim, "keep.txt"), "utf8"), "do-not-delete\n");
});

test("loadTasks and run.mjs preflight reject leading-hyphen baseRef and targetRef", () => {
	const repo = cleanRepo();
	const tasksDir = scratchDir("hyphen-ref-tasks");
	writeIsolatedTask(tasksDir, "bad-base-ref", repo, {
		baseRef: "--upload-pack=evil",
	});
	const out = scratchDir("hyphen-ref-out");
	const res1 = run([
		"--tasks-dir", tasksDir,
		"--state", "baseline",
		"--models", "fast-model",
		"--dry-run",
		"--out", out,
	]);
	assert.equal(res1.status, 1);
	assert.match(res1.stderr, /baseRef must not start with "-"/);

	const tasksDir2 = scratchDir("hyphen-target-tasks");
	writeIsolatedTask(tasksDir2, "bad-target-ref", repo, {
		oracleCheck: {
			targetRef: "-HEAD",
			overlayPaths: ["README.md"],
			command: "true",
		},
	});
	const res2 = run([
		"--tasks-dir", tasksDir2,
		"--state", "baseline",
		"--models", "fast-model",
		"--dry-run",
		"--out", out,
	]);
	assert.equal(res2.status, 1);
	assert.match(res2.stderr, /targetRef must not start with "-"/);
});

test("run.mjs preserves telemetry when pi emits a stray non-JSON line mid-stream", () => {
	const repo = cleanRepo();
	const tasksDir = scratchDir("midstream-tasks");
	const out = scratchDir("midstream-out");
	writeIsolatedTask(tasksDir, "midstream-jsonl", repo);

	const env = stubPiEnv(`
		console.log(JSON.stringify({ type: "agent_start" }));
		console.log("STRAY NON-JSON LOG LINE MID-STREAM");
	`);
	const res = run(
		[
			"--tasks-dir", tasksDir,
			"--state", "baseline",
			"--tasks", "midstream-jsonl",
			"--models", "fast-model",
			"--out", out,
		],
		env,
	);
	// A stray non-JSON line marks capture incomplete, so stopOnWrongModel refuses
	// after the cell while keeping its parsed telemetry.
	assert.equal(res.status, 1, res.stderr);
	assert.match(res.stderr, /model-parity-unknown/);
	const record = JSON.parse(readFileSync(path.join(out, "baseline", MODEL_DIR, "midstream-jsonl.json"), "utf8"));
	assert.equal(record.metrics.tokens, 42);
	assert.equal(record.answer, "stub-ok");
	assert.equal(record.parseTruncated, false);
	assert.equal(record.arm, "harness");
});

test("--vanilla and --arm vanilla pass --no-extensions --no-skills --no-mcp without --no-context-files and record arm + usage", () => {
	const repo = cleanRepo();
	const tasksDir = scratchDir("vanilla-tasks");
	const taskFile = path.join(tasksDir, "vanilla-check.json");
	writeFileSync(
		taskFile,
		JSON.stringify({
			id: "vanilla-check",
			repo,
			timeoutMs: 30000,
			prompt: "test vanilla arm",
			check: { expectAnswerContains: ["stub-ok"] },
		}),
	);

	for (const [label, extraFlags] of [
		["flag-vanilla", ["--vanilla"]],
		["flag-arm-vanilla", ["--arm", "vanilla"]],
	]) {
		const out = scratchDir(`vanilla-out-${label}`);
		const agentDir = scratchDir(`vanilla-agent-${label}`);
		const argvFile = path.join(out, "captured-argv.json");
		const handlerBody = `
const fs = require("node:fs");
const path = require("node:path");
fs.writeFileSync(${JSON.stringify(argvFile)}, JSON.stringify(process.argv.slice(2)));
const idx = process.argv.indexOf("--session-dir");
const sessionDir = idx !== -1 ? process.argv[idx + 1] : null;
const parentId = "vanilla-parent-1";
if (sessionDir) {
  fs.mkdirSync(sessionDir, { recursive: true });
  fs.writeFileSync(
    path.join(sessionDir, "2026-01-01T00-00-00-000Z_" + parentId + ".jsonl"),
    JSON.stringify({ type: "session", id: parentId }) + "\\n" +
    JSON.stringify({ type: "model_change", id: "vanilla-mc-parent", provider: "stub", modelId: "fast-model" }) + "\\n"
  );
}
console.log(JSON.stringify({ type: "message_end", message: { role: "assistant", provider: "stub", model: "fast-model", content: [{ type: "toolCall", name: "subagent", arguments: { role: "coder" } }], usage: { totalTokens: 0 } } }));
const agentDir = process.env.PI_CODING_AGENT_DIR;
if (agentDir) {
  const c1 = path.join(agentDir, "subagents", parentId, "run-1", "session");
  fs.mkdirSync(c1, { recursive: true });
  fs.writeFileSync(
    path.join(c1, "2026-01-01T00-00-01-000Z_child-1.jsonl"),
    JSON.stringify({ type: "session", id: "child-1" }) + "\\n" +
    JSON.stringify({ type: "model_change", id: "vanilla-mc-child", provider: "stub", modelId: "fast-model" }) + "\\n" +
    JSON.stringify({ type: "message", message: { role: "assistant", provider: "stub", model: "fast-model", content: [], usage: { totalTokens: 100, cost: { total: 0.01 } } } }) + "\\n"
  );
}
`;
		const env = { ...stubPiEnv(handlerBody), PI_CODING_AGENT_DIR: agentDir };
		const res = run(
			[
				"--tasks-dir", tasksDir,
				"--state", "baseline",
				"--tasks", "vanilla-check",
				"--models", "fast-model",
				"--out", out,
				...extraFlags,
			],
			env,
		);
		assert.equal(res.status, 0, `${label} failed: ${res.stderr}`);

		const argv = JSON.parse(readFileSync(argvFile, "utf8"));
		assert.ok(argv.includes("--no-extensions"), `${label}: missing --no-extensions in ${JSON.stringify(argv)}`);
		assert.ok(argv.includes("--no-skills"), `${label}: missing --no-skills in ${JSON.stringify(argv)}`);
		assert.ok(argv.includes("--no-mcp"), `${label}: missing --no-mcp in ${JSON.stringify(argv)}`);
		assert.ok(!argv.includes("--no-context-files"), `${label}: must NOT pass --no-context-files in ${JSON.stringify(argv)}`);

		const record = JSON.parse(readFileSync(path.join(out, "baseline", MODEL_DIR, "vanilla-check.json"), "utf8"));
		assert.equal(record.arm, "vanilla");
		assert.equal(record.metrics.parentTokens, 42);
		assert.equal(record.metrics.subagentTokens, 100);
		assert.equal(record.metrics.tokens, 142);
		assert.ok(Math.abs(record.metrics.parentCost - 0.001) < 1e-9);
		assert.ok(Math.abs(record.metrics.subagentCost - 0.01) < 1e-9);
		assert.ok(Math.abs(record.metrics.cost - 0.011) < 1e-9);
		assert.equal(record.metrics.subagentSessionCount, 1);
	}
});

test("default harness arm does not pass --no-extensions --no-skills --no-mcp", () => {
	const repo = cleanRepo();
	const tasksDir = scratchDir("harness-tasks");
	const out = scratchDir("harness-out");
	writeFileSync(
		path.join(tasksDir, "harness-check.json"),
		JSON.stringify({
			id: "harness-check",
			repo,
			timeoutMs: 30000,
			prompt: "test harness arm",
			check: { expectAnswerContains: ["stub-ok"] },
		}),
	);
	const argvFile = path.join(out, "captured-argv.json");
	const env = stubPiEnv(`require("node:fs").writeFileSync(${JSON.stringify(argvFile)}, JSON.stringify(process.argv.slice(2)));`);
	const res = run(
		[
			"--tasks-dir", tasksDir,
			"--state", "baseline",
			"--tasks", "harness-check",
			"--models", "fast-model",
			"--arm", "harness",
			"--out", out,
		],
		env,
	);
	assert.equal(res.status, 0, res.stderr);
	const argv = JSON.parse(readFileSync(argvFile, "utf8"));
	assert.ok(!argv.includes("--no-extensions"));
	assert.ok(!argv.includes("--no-skills"));
	assert.ok(!argv.includes("--no-mcp"));
	const record = JSON.parse(readFileSync(path.join(out, "baseline", MODEL_DIR, "harness-check.json"), "utf8"));
	assert.equal(record.arm, "harness");
});

test("invalid --arm values and missing --arm value fail cleanly", () => {
	for (const badArgs of [
		["--state", "baseline", "--arm", "bogus", "--list"],
		["--state", "baseline", "--arm", "stock", "--dry-run"],
		["--state", "baseline", "--arm"],
	]) {
		const res = run(badArgs);
		assert.equal(res.status, 1, `expected failure for ${JSON.stringify(badArgs)}`);
		assert.match(res.stderr, /--arm/);
	}
});

function stubBinaryEnv(binName, scriptBody) {
	const binDir = scratchDir(`stub-${binName}-bin`);
	writeFileSync(path.join(binDir, "package.json"), '{"type":"commonjs"}\n');
	const binPath = path.join(binDir, binName);
	const script = `#!/usr/bin/env node
${scriptBody}
`;
	writeFileSync(binPath, script);
	chmodSync(binPath, 0o755);
	return { ...ENV, PATH: `${binDir}${path.delimiter}${ENV.PATH}` };
}

test("--runner claude spawns claude with expected argv, parses stream-json, and records runner: claude", () => {
	const repo = cleanRepo();
	const tasksDir = scratchDir("claude-tasks");
	const out = scratchDir("claude-out");
	writeIsolatedTask(tasksDir, "claude-probe", repo, {
		prompt: "Inspect repo",
		check: { expectAnswerContains: ["CLAUDE_OK"] },
	});

	const argvFile = path.join(out, "claude-argv.json");
	const env = stubBinaryEnv(
		"claude",
		`
const fs = require("node:fs");
fs.writeFileSync(${JSON.stringify(argvFile)}, JSON.stringify(process.argv.slice(2)));
console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "s1" }));
console.log(JSON.stringify({
  type: "assistant",
  timestamp: "2026-12-16T10:00:00.000Z",
  message: {
    role: "assistant",
    content: [
      { type: "tool_use", id: "tu-1", name: "Bash", input: { command: "ls" } },
      { type: "tool_use", id: "tu-2", name: "Read", input: { file_path: "README.md" } }
    ]
  }
}));
console.log(JSON.stringify({
  type: "user",
  timestamp: "2026-12-16T10:00:00.250Z",
  message: {
    role: "user",
    content: [
      { type: "tool_result", tool_use_id: "tu-1", content: "ok", is_error: false },
      { type: "tool_result", tool_use_id: "tu-2", content: "err", is_error: true }
    ]
  }
}));
console.log(JSON.stringify({
  type: "assistant",
  timestamp: "2026-12-16T10:00:01.000Z",
  message: {
    role: "assistant",
    content: [{ type: "text", text: "fallback-text" }]
  }
}));
console.log(JSON.stringify({
  type: "result",
  subtype: "success",
  is_error: false,
  num_turns: 2,
  result: "CLAUDE_OK",
  total_cost_usd: 0.0125,
  usage: {
    input_tokens: 100,
    output_tokens: 50,
    cache_read_input_tokens: 20,
    cache_creation_input_tokens: 10
  },
  subagent_stats: {
    spawned: 2,
    failed: 1,
    by_type: { Explore: 2 }
  }
}));
`,
	);

	const res = run(
		[
			"--tasks-dir", tasksDir,
			"--state", "claude-run",
			"--runner", "claude",
			"--vanilla",
			"--tasks", "claude-probe",
			"--models", "example-anthropic/frontier-model",
			"--out", out,
		],
		env,
	);
	assert.equal(res.status, 0, res.stderr);

	const argv = JSON.parse(readFileSync(argvFile, "utf8"));
	assert.ok(argv.includes("-p"));
	assert.ok(argv.includes("Inspect repo"));
	assert.ok(argv.includes("--output-format"));
	assert.ok(argv.includes("stream-json"));
	assert.ok(argv.includes("--verbose"));
	assert.ok(argv.includes("--dangerously-skip-permissions"));
	assert.ok(argv.includes("--disable-slash-commands"));
	assert.ok(argv.includes("--strict-mcp-config"));
	assert.ok(!argv.includes("--bare"));
	const modelIdx = argv.indexOf("--model");
	assert.notEqual(modelIdx, -1);
	assert.equal(argv[modelIdx + 1], "example-anthropic/frontier-model");

	const modelDir = encodeURIComponent("example-anthropic/frontier-model");
	const record = JSON.parse(readFileSync(path.join(out, "claude-run", modelDir, "claude-probe.json"), "utf8"));
	assert.equal(record.runner, "claude");
	assert.equal(record.arm, "vanilla");
	assert.equal(record.answer, "CLAUDE_OK");
	assert.equal(record.check.passed, true);
	assert.equal(record.metrics.turns, 2);
	assert.equal(record.metrics.assistantMessages, 2);
	assert.equal(record.metrics.toolCallCount, 2);
	assert.deepEqual(record.metrics.toolCallsByName, { Bash: 1, Read: 1 });
	assert.equal(record.metrics.toolResultCount, 2);
	assert.equal(record.metrics.errors, 1);
	assert.equal(record.metrics.toolTimeMs, 500);
	assert.equal(record.metrics.longestToolMs, 250);
	assert.deepEqual(record.metrics.toolDurations, { Bash: 250, Read: 250 });
	assert.equal(record.metrics.tokens, 180);
	assert.equal(record.metrics.parentTokens, 180);
	assert.equal(record.metrics.subagentTokens, 0);
	assert.ok(Math.abs(record.metrics.cost - 0.0125) < 1e-9);
	assert.ok(Math.abs(record.metrics.parentCost - 0.0125) < 1e-9);
	assert.equal(record.metrics.subagentCost, 0);
	assert.equal(record.metrics.subagentSessionCount, 0);
	assert.equal(record.metrics.aborted, false);
	assert.deepEqual(record.metrics.skillLoads, {});
	assert.deepEqual(record.metrics.orchestration, {
		subagentSpawns: 2,
		subagentSpawnsByRole: { Explore: 2 },
		subagentErrors: 1,
		delegationBlocks: 0,
	});
});

test("--runner copilot spawns copilot with expected argv, parses JSONL, and records runner: copilot", () => {
	const repo = cleanRepo();
	const tasksDir = scratchDir("copilot-tasks");
	const out = scratchDir("copilot-out");
	writeIsolatedTask(tasksDir, "copilot-probe", repo, {
		prompt: "Check files",
		check: { expectAnswerContains: ["COPILOT_OK"] },
	});

	const argvFile = path.join(out, "copilot-argv.json");
	const env = stubBinaryEnv(
		"copilot",
		`
const fs = require("node:fs");
fs.writeFileSync(${JSON.stringify(argvFile)}, JSON.stringify(process.argv.slice(2)));
console.log(JSON.stringify({ type: "assistant.turn_start", timestamp: "2026-12-16T10:00:00.000Z" }));
console.log(JSON.stringify({
  type: "assistant.message",
  timestamp: "2026-12-16T10:00:00.100Z",
  data: {
    content: "",
    outputTokens: 30,
    toolRequests: [{ toolCallId: "c1", name: "bash" }]
  }
}));
console.log(JSON.stringify({
  type: "tool.execution_start",
  timestamp: "2026-12-16T10:00:00.200Z",
  data: { toolCallId: "c1", toolName: "bash" }
}));
console.log(JSON.stringify({
  type: "tool.execution_complete",
  timestamp: "2026-12-16T10:00:00.550Z",
  data: { toolCallId: "c1", toolName: "bash", success: false }
}));
console.log(JSON.stringify({ type: "assistant.turn_end", timestamp: "2026-12-16T10:00:00.600Z" }));
console.log(JSON.stringify({ type: "assistant.turn_start", timestamp: "2026-12-16T10:00:00.700Z" }));
console.log(JSON.stringify({
  type: "assistant.message",
  timestamp: "2026-12-16T10:00:00.800Z",
  data: { content: "COPILOT_OK", outputTokens: 15 }
}));
console.log(JSON.stringify({ type: "assistant.turn_end", timestamp: "2026-12-16T10:00:00.900Z" }));
console.log(JSON.stringify({ type: "result", exitCode: 0 }));
`,
	);

	const res = run(
		[
			"--tasks-dir", tasksDir,
			"--state", "copilot-run",
			"--runner", "copilot",
			"--vanilla",
			"--tasks", "copilot-probe",
			"--models", "alternate-model",
			"--out", out,
		],
		env,
	);
	assert.equal(res.status, 0, res.stderr);

	const argv = JSON.parse(readFileSync(argvFile, "utf8"));
	assert.ok(argv.includes("-p"));
	assert.ok(argv.includes("Check files"));
	assert.ok(argv.includes("--output-format"));
	assert.ok(argv.includes("json"));
	assert.ok(argv.includes("--allow-all"));
	assert.ok(argv.includes("--disable-builtin-mcps"));
	assert.ok(!argv.includes("--no-custom-instructions"));
	const modelIdx = argv.indexOf("--model");
	assert.notEqual(modelIdx, -1);
	assert.equal(argv[modelIdx + 1], "alternate-model");

	const modelDir = encodeURIComponent("alternate-model");
	const record = JSON.parse(readFileSync(path.join(out, "copilot-run", modelDir, "copilot-probe.json"), "utf8"));
	assert.equal(record.runner, "copilot");
	assert.equal(record.arm, "vanilla");
	assert.equal(record.answer, "COPILOT_OK");
	assert.equal(record.check.passed, true);
	assert.equal(record.metrics.turns, 2);
	assert.equal(record.metrics.assistantMessages, 2);
	assert.equal(record.metrics.toolCallCount, 1);
	assert.deepEqual(record.metrics.toolCallsByName, { bash: 1 });
	assert.equal(record.metrics.toolResultCount, 1);
	assert.equal(record.metrics.errors, 1);
	assert.equal(record.metrics.toolTimeMs, 350);
	assert.equal(record.metrics.longestToolMs, 350);
	assert.deepEqual(record.metrics.toolDurations, { bash: 350 });
	assert.equal(record.metrics.tokens, 0);
	assert.equal(record.metrics.cost, 0);
	assert.equal(record.metrics.aborted, false);
	assert.deepEqual(record.metrics.skillLoads, {});
	assert.deepEqual(record.metrics.orchestration, {
		subagentSpawns: 0,
		subagentSpawnsByRole: {},
		subagentErrors: 0,
		delegationBlocks: 0,
	});
});

test("--runner copilot reads full token usage from HOME/.copilot/session-state/<sessionId>/events.jsonl (session.shutdown and session.usage_record)", () => {
	const repo = cleanRepo();
	const tasksDir = scratchDir("copilot-usage-tasks");
	const out = scratchDir("copilot-usage-out");
	const fakeHome = scratchDir("copilot-fake-home");

	const shutdownSessionId = "sess-shutdown-123";
	const shutdownDir = path.join(fakeHome, ".copilot", "session-state", shutdownSessionId);
	mkdirSync(shutdownDir, { recursive: true });
	writeFileSync(
		path.join(shutdownDir, "events.jsonl"),
		[
			JSON.stringify({ type: "session.start", data: { sessionId: shutdownSessionId } }),
			JSON.stringify({
				type: "session.usage_record",
				data: { usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 1, cacheWriteTokens: 1 } },
			}),
			JSON.stringify({
				type: "session.shutdown",
				data: {
					modelMetrics: {
						"alternate-model": {
							usage: {
								inputTokens: 1000,
								outputTokens: 200,
								cacheReadTokens: 300,
								cacheWriteTokens: 50,
								reasoningTokens: 99,
							},
						},
					},
				},
			}),
		].join("\n") + "\n",
	);

	const usageOnlySessionId = "sess-usage-only-456";
	const usageOnlyDir = path.join(fakeHome, ".copilot", "session-state", usageOnlySessionId);
	mkdirSync(usageOnlyDir, { recursive: true });
	writeFileSync(
		path.join(usageOnlyDir, "events.jsonl"),
		[
			JSON.stringify({
				type: "session.usage_record",
				data: { usage: { inputTokens: 400, outputTokens: 20, cacheReadTokens: 30, cacheWriteTokens: 5 } },
			}),
			JSON.stringify({
				type: "session.usage_record",
				data: { usage: { inputTokens: 500, outputTokens: 25, cacheWriteTokens: 10 } },
			}),
		].join("\n") + "\n",
	);

	writeIsolatedTask(tasksDir, "copilot-shutdown", repo, {
		prompt: "Shutdown usage",
		check: { expectAnswerContains: ["SHUTDOWN_OK"] },
	});
	writeIsolatedTask(tasksDir, "copilot-usage-only", repo, {
		prompt: "Usage record fallback",
		check: { expectAnswerContains: ["USAGE_ONLY_OK"] },
	});

	const env1 = {
		...stubBinaryEnv(
			"copilot",
			`
console.log(JSON.stringify({ type: "session.start", data: { sessionId: ${JSON.stringify(shutdownSessionId)} } }));
console.log(JSON.stringify({ type: "assistant.message", data: { content: "SHUTDOWN_OK", outputTokens: 7 } }));
console.log(JSON.stringify({ type: "result", exitCode: 0 }));
`,
		),
		HOME: fakeHome,
	};
	const res1 = run(
		[
			"--tasks-dir", tasksDir,
			"--state", "copilot-usage",
			"--runner", "copilot",
			"--tasks", "copilot-shutdown",
			"--models", "alternate-model",
			"--out", out,
		],
		env1,
	);
	assert.equal(res1.status, 0, res1.stderr);
	const modelDir = encodeURIComponent("alternate-model");
	const rec1 = JSON.parse(readFileSync(path.join(out, "copilot-usage", modelDir, "copilot-shutdown.json"), "utf8"));
	assert.equal(rec1.metrics.tokens, 1550);
	assert.equal(rec1.metrics.parentTokens, 1550);
	assert.deepEqual(rec1.metrics.skillLoads, {});

	const env2 = {
		...stubBinaryEnv(
			"copilot",
			`
console.log(JSON.stringify({ type: "assistant.message", data: { content: "USAGE_ONLY_OK", outputTokens: 9 } }));
console.log(JSON.stringify({ type: "result", exitCode: 0, sessionId: ${JSON.stringify(usageOnlySessionId)} }));
`,
		),
		HOME: fakeHome,
	};
	const res2 = run(
		[
			"--tasks-dir", tasksDir,
			"--state", "copilot-usage",
			"--runner", "copilot",
			"--tasks", "copilot-usage-only",
			"--models", "alternate-model",
			"--out", out,
		],
		env2,
	);
	assert.equal(res2.status, 0, res2.stderr);
	const rec2 = JSON.parse(readFileSync(path.join(out, "copilot-usage", modelDir, "copilot-usage-only.json"), "utf8"));
	assert.equal(rec2.metrics.tokens, 990);
	assert.equal(rec2.metrics.parentTokens, 990);
	assert.deepEqual(rec2.metrics.skillLoads, {});
});

test("--runner claude deduplicates assistant message.id, handles is_error, modelUsage fallback, missing timestamps, and skillLoads: {}", () => {
	const repo = cleanRepo();
	const tasksDir = scratchDir("claude-edge-tasks");
	const out = scratchDir("claude-edge-out");
	writeIsolatedTask(tasksDir, "claude-edge", repo, {
		prompt: "Edge cases",
		check: { expectAnswerContains: ["EDGE_OK"] },
	});

	const env = stubBinaryEnv(
		"claude",
		`
// Two streaming chunks sharing the same message.id => 1 assistantMessage
console.log(JSON.stringify({
  type: "assistant",
  message: {
    id: "msg-dup-1",
    role: "assistant",
    content: [{ type: "thinking", thinking: "hmm" }]
  }
}));
console.log(JSON.stringify({
  type: "assistant",
  message: {
    id: "msg-dup-1",
    role: "assistant",
    content: [{ type: "tool_use", id: "tu-notime", name: "Bash", input: { command: "pwd" } }]
  }
}));
// Missing timestamp on tool_result => duration 0
console.log(JSON.stringify({
  type: "user",
  message: {
    role: "user",
    content: [{ type: "tool_result", tool_use_id: "tu-notime", content: "ok" }]
  }
}));
// Assistant message without id => still increments assistantMessages
console.log(JSON.stringify({
  type: "assistant",
  message: {
    role: "assistant",
    content: [{ type: "text", text: "EDGE_OK" }]
  }
}));
// Result with is_error: true and modelUsage fallback (no top-level usage)
console.log(JSON.stringify({
  type: "result",
  subtype: "error_during_execution",
  is_error: true,
  num_turns: 2,
  total_cost_usd: 0.02,
  modelUsage: {
    "frontier-model": {
      inputTokens: 1000,
      outputTokens: 100,
      cacheReadInputTokens: 200,
      cacheCreationInputTokens: 50
    }
  }
}));
`,
	);

	const res = run(
		[
			"--tasks-dir", tasksDir,
			"--state", "claude-edge",
			"--runner", "claude",
			"--tasks", "claude-edge",
			"--models", "example-anthropic/frontier-model",
			"--out", out,
		],
		env,
	);
	assert.equal(res.status, 0, res.stderr);

	const modelDir = encodeURIComponent("example-anthropic/frontier-model");
	const record = JSON.parse(readFileSync(path.join(out, "claude-edge", modelDir, "claude-edge.json"), "utf8"));
	assert.equal(record.metrics.assistantMessages, 2);
	assert.equal(record.metrics.turns, 2);
	assert.equal(record.metrics.aborted, true);
	assert.equal(record.metrics.tokens, 1350);
	assert.equal(record.metrics.toolTimeMs, 0);
	assert.equal(record.metrics.longestToolMs, 0);
	assert.deepEqual(record.metrics.toolDurations, { Bash: 0 });
	assert.deepEqual(record.metrics.skillLoads, {});
	assert.equal(record.answer, "EDGE_OK");
});

test("invalid --runner values and missing --runner value fail cleanly", () => {
	for (const badArgs of [
		["--state", "baseline", "--runner", "foo", "--list"],
		["--state", "baseline", "--runner", "codex", "--dry-run"],
		["--state", "baseline", "--runner"],
	]) {
		const res = run(badArgs);
		assert.equal(res.status, 1, `expected failure for ${JSON.stringify(badArgs)}`);
		assert.match(res.stderr, /--runner/);
	}
});

// --- wave2-03: 12-category benchmark catalog and reproducible fixtures ---

test("BENCH-02 catalog maps all 12 categories to committed tasks, checks, fixtures, and tree hashes", () => {
	const catalogPath = path.join(HERE, "catalog.json");
	const manifestPath = path.join(HERE, "fixtures", "manifest.json");
	const catalog = JSON.parse(readFileSync(catalogPath, "utf8"));
	const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
	const tasks = loadTasks(path.join(HERE, "tasks"));
	const byId = new Map(tasks.map((task) => [task.id, task]));

	assert.deepEqual(Object.keys(catalog.categories).sort(), [...REQUIRED_CATEGORIES].sort());
	const prompts = new Set();
	for (const category of REQUIRED_CATEGORIES) {
		const mapping = catalog.categories[category];
		assert.ok(mapping, `catalog missing category ${category}`);
		const task = byId.get(mapping.task);
		assert.ok(task, `${category} maps to missing task ${mapping.task}`);
		assert.equal(task.category, category);
		assert.ok(task.prompt && task.prompt.length > 0, `${task.id} has no prompt`);
		assert.ok(task.check && (typeof task.check.command === "string" || (task.check.expectAnswerContains ?? []).length > 0), `${task.id} has no acceptance check`);
		assert.equal(task.fixture, mapping.fixture);
		assert.match(task.snapshotTreeHash ?? "", /^[0-9a-f]{40}$/);
		const fixture = manifest.fixtures[task.fixture];
		assert.ok(fixture, `${task.id} references unknown fixture ${task.fixture}`);
		assert.equal(task.snapshotTreeHash, fixture.treeHash, `${task.id} snapshotTreeHash must match manifest`);
		assert.equal(task.repo, fixture.path, `${task.id} repo must match manifest path`);
		prompts.add(task.prompt);
	}
	assert.equal(prompts.size, 12, "each category task must have its own task-specific prompt");
	assert.equal(catalog.protocol.offlineOnly, true);
	assert.equal(catalog.protocol.acceptanceFirst, true);
	assert.match(catalog.protocol.liveSpendGate, /blocked/i);
	assert.ok(catalog.limitations.length >= 2);
});

test("repo-archive fixture refs are ancestors of HEAD", () => {
	const manifest = JSON.parse(readFileSync(path.join(HERE, "fixtures", "manifest.json"), "utf8"));
	const refs = [
		...new Set(
			Object.values(manifest.fixtures)
				.filter((fixture) => fixture.source === "repo-archive")
				.map((fixture) => fixture.ref),
		),
	];
	assert.ok(refs.length > 0, "manifest must include repo-archive fixtures");
	for (const ref of refs) {
		assert.match(ref, /^[0-9a-f]{40}$/, `repo-archive ref must be a full commit SHA: ${ref}`);
		const ancestor = spawnSync("git", ["merge-base", "--is-ancestor", ref, "HEAD"], {
			cwd: REPO_ROOT,
			encoding: "utf8",
			env: ENV,
		});
		assert.equal(
			ancestor.status,
			0,
			`repo-archive ref ${ref} must be an ancestor of HEAD, not merely reachable from another local ref: ${ancestor.stderr}`,
		);
	}
});

test("--list shows category and snapshot metadata for every task", () => {
	const { status, stdout, stderr } = run(["--list"]);
	assert.equal(status, 0, stderr);
	for (const category of REQUIRED_CATEGORIES) {
		assert.match(stdout, new RegExp(`\\t${category}\\t[0-9a-f]{40}\\b`), `--list did not expose ${category} metadata`);
	}
});

test("fixture-backed dry-run materializes committed fixtures, resolves every task, and refuses dirty fixtures without spend", () => {
	const typoFixture = path.join(REPO_ROOT, ".worktrees", "bench-fixtures", "typo");
	rmSync(typoFixture, { recursive: true, force: true });
	const out = scratchDir("fixture-dry-run");
	const first = run(["--state", "offline", "--tasks", "typo", "--models", "fast-model", "--dry-run", "--out", out]);
	assert.equal(first.status, 0, first.stderr);
	assert.ok(readFileSync(path.join(typoFixture, "docs", "guide.md"), "utf8").includes("recieve"));

	const dirtyFile = path.join(typoFixture, "dirty.tmp");
	writeFileSync(dirtyFile, "uncommitted\n");
	try {
		const refused = run(["--state", "offline", "--tasks", "typo", "--models", "fast-model", "--dry-run", "--out", out]);
		assert.equal(refused.status, 1, "a dirty fixture must be refused");
		assert.match(refused.stderr, /dirty/i);
		assert.ok(refused.stderr.includes("typo"), refused.stderr);
	} finally {
		rmSync(dirtyFile, { force: true });
	}

	const all = run(["--state", "offline", "--tasks", "all", "--models", "fast-model", "--dry-run", "--out", out]);
	assert.equal(all.status, 0, all.stderr);
	assert.match(all.stdout, /26 cell\(s\)/);
});

test("run.mjs records paired-protocol metadata, host load, and token breakdown in each cell", () => {
	const repo = cleanRepo();
	const tasksDir = scratchDir("protocol-tasks");
	const out = scratchDir("protocol-out");
	writeExternalTask(tasksDir, "protocol-probe", repo);
	const env = stubBinaryEnv(
		"pi",
		`
const fs = require("node:fs");
const path = require("node:path");
const sidx = process.argv.indexOf("--session-dir");
const sdir = sidx !== -1 ? process.argv[sidx + 1] : null;
if (sdir) {
  fs.mkdirSync(sdir, { recursive: true });
  fs.writeFileSync(
    path.join(sdir, "2026-01-01T00-00-00-000Z_protocol-parent.jsonl"),
    [
      JSON.stringify({ type: "session", id: "protocol-parent" }),
      JSON.stringify({ type: "model_change", id: "protocol-mc", provider: "stub", modelId: "fast-model" }),
    ].join("\\n") + "\\n"
  );
}
console.log(JSON.stringify({ type: "agent_start" }));
console.log(JSON.stringify({
  type: "message_end",
  message: {
    role: "assistant",
    provider: "stub",
    model: "fast-model",
    content: [{ type: "text", text: "stub-ok" }],
    usage: { input: 10, output: 4, cacheRead: 5, cacheWrite: 1, totalTokens: 20, cost: { total: 0.002 } },
  },
}));
console.log(JSON.stringify({ type: "agent_settled", aborted: false }));
`,
	);
	const res = run(
		["--tasks-dir", tasksDir, "--state", "baseline", "--tasks", "protocol-probe", "--models", "fast-model", "--out", out],
		env,
	);
	assert.equal(res.status, 0, res.stderr);
	const record = JSON.parse(readFileSync(path.join(out, "baseline", MODEL_DIR, "protocol-probe.json"), "utf8"));
	assert.equal(record.protocol.model, "fast-model");
	assert.equal(record.protocol.arm, "harness");
	assert.equal(record.protocol.runner, "pi");
	assert.equal(record.protocol.snapshot.clean, true);
	assert.equal(record.protocol.snapshot.treeHash, git(repo, "rev-parse", "HEAD^{tree}"));
	assert.match(record.protocol.promptSha256, /^[0-9a-f]{64}$/);
	assert.match(record.protocol.checkSha256, /^[0-9a-f]{64}$/);
	assert.equal(record.protocol.permissions.runner, "pi");
	assert.equal(record.protocol.permissions.arm, "harness");
	assert.equal(record.host.before.cpuCount, os.cpus().length);
	assert.equal(record.protocol.hostLoad.before.cpuCount, os.cpus().length);
	assert.equal(record.metrics.freshTokens, 10);
	assert.equal(record.metrics.cachedTokens, 5);
	assert.equal(record.metrics.outputTokens, 4);
	assert.equal(record.metrics.humanInterventions, 0);
	assert.equal(record.metrics.rework, 0);
});

// --- wave2-04: paired acceptance-first scoring, retained failed cells, mismatch flags ---

function compareHost(load = 0.5) {
	return {
		before: { cpuCount: 2, loadavg1: load, loadavg5: load, loadavg15: load, procLoadavg: `${load} ${load} ${load} 1/100 1` },
		after: { cpuCount: 2, loadavg1: load, loadavg5: load, loadavg15: load, procLoadavg: `${load} ${load} ${load} 1/100 1` },
	};
}

function compareCell({
	state,
	task,
	model = "fast-model",
	category = "typo",
	passed = true,
	timedOut = false,
	blocked = false,
	wallMs = 1000,
	freshTokens = 60,
	cachedTokens = 20,
	outputTokens = 20,
	cost = 0.01,
	workers = 0,
	tools = 2,
	humanInterventions = 0,
	rework = 0,
	protocolOverrides = {},
	host = compareHost(),
	accounting = "verified",
}) {
	const totalTokens = freshTokens + cachedTokens + outputTokens;
	const actualIdentity = model.includes("/") ? model : `fixture/${model}`;
	const actualParts = actualIdentity.split("/");
	const actualProvider = actualParts[0];
	const actualModel = actualParts.slice(1).join("/");
	const generatedAccounting = {
		version: 1,
		protocolModel: model,
		captureComplete: true,
		expectedWorkers: workers,
		missingWorkers: 0,
		workerCountMismatch: false,
		parent: {
			provider: actualProvider,
			model: actualModel,
			identity: actualIdentity,
			identities: [actualIdentity],
			mixed: false,
			tokens: { totalTokens, freshTokens, cachedTokens, outputTokens, cacheWriteTokens: 0, cost, known: true },
			tokensKnown: true,
			toolCalls: tools,
			toolCallsByName: {},
			errors: 0,
		},
		workers: Array.from({ length: workers }, (_, index) => ({
			id: `fixture-worker-${index + 1}`,
			role: "coder",
			parentWorkerId: null,
			provider: actualProvider,
			model: actualModel,
			identity: actualIdentity,
			identities: [actualIdentity],
			mixed: false,
			tokens: { totalTokens: 0, freshTokens: 0, cachedTokens: 0, outputTokens: 0, cacheWriteTokens: 0, cost: 0, known: true },
			tokensKnown: true,
			toolCalls: 0,
			toolCallsByName: {},
			errors: 0,
			malformed: false,
			truncated: false,
			missingSession: false,
			source: "child-session",
		})),
		tokens: { parent: totalTokens, workers: 0, total: totalTokens, known: true, parentKnown: true, workersKnown: true, unknownReasons: [] },
		toolCalls: { parent: tools, workers: workers, total: tools + workers, known: true },
		errors: { parent: 0, workers: 0, total: 0, known: true },
	};
	const resolvedAccounting = accounting === "verified" ? generatedAccounting : accounting === false ? null : accounting;
	const protocol = {
		version: 1,
		category,
		model,
		arm: "harness",
		runner: "pi",
		snapshot: { treeHash: "a".repeat(40), clean: true },
		promptSha256: "b".repeat(64),
		checkSha256: "c".repeat(64),
		permissions: { runner: "pi", arm: "harness", isolatedWorktree: true, worktree: true, approval: "--approve", allowDirty: false, envOverrideKeys: [] },
		hostLoad: host,
		...protocolOverrides,
	};
	const effectivePassed = passed && !timedOut && !blocked;
	return {
		schemaVersion: 1,
		cell: { task, model, state },
		arm: protocol.arm,
		runner: protocol.runner,
		category,
		startedAt: "2026-12-28T00:00:00Z",
		wallMs,
		timedOut,
		blocked,
		host,
		protocol,
		repoState: { head: protocol.snapshot?.treeHash ?? "a".repeat(40), dirty: false },
		metrics: {
			toolCallCount: tools,
			longestToolMs: 10,
			tokens: totalTokens,
			freshTokens,
			cachedTokens,
			outputTokens,
			cost,
			errors: 0,
			humanInterventions,
			rework,
			orchestration: { subagentSpawns: workers, subagentErrors: 0, delegationBlocks: 0 },
		},
		humanInterventions,
		rework,
		...(resolvedAccounting ? { accounting: resolvedAccounting } : {}),
		check: { passed: effectivePassed },
		overallPassed: effectivePassed,
	};
}

function writeCompareCell(resultsDir, state, task, cell) {
	const dir = path.join(resultsDir, state, encodeURIComponent(cell.cell.model));
	mkdirSync(dir, { recursive: true });
	writeFileSync(path.join(dir, `${task}.json`), JSON.stringify(cell));
}

function compareCli(resultsDir) {
	const cli = path.join(REPO_ROOT, "tools", "bench", "summarize.mjs");
	return spawnSync(process.execPath, [cli, "--compare", "baseline", "changed", "--results-dir", resultsDir], {
		encoding: "utf8",
		env: ENV,
	});
}

test("summarize --compare reports acceptance first, retains pass/fail/timeout/blocked cells, and limits efficiency to accepted outcomes", () => {
	const resultsDir = scratchDir("compare-acceptance");
	writeCompareCell(resultsDir, "baseline", "task-pass", compareCell({ state: "baseline", task: "task-pass", wallMs: 1000, freshTokens: 60, cachedTokens: 20, outputTokens: 20, cost: 0.01, workers: 0, tools: 2, humanInterventions: 0, rework: 0 }));
	writeCompareCell(resultsDir, "changed", "task-pass", compareCell({ state: "changed", task: "task-pass", wallMs: 2000, freshTokens: 80, cachedTokens: 30, outputTokens: 25, cost: 0.02, workers: 2, tools: 5, humanInterventions: 1, rework: 1 }));
	for (const [task, extra] of [
		["task-fail", { passed: false }],
		["task-timeout", { timedOut: true, passed: false }],
		["task-blocked", { blocked: true, passed: false }],
	]) {
		writeCompareCell(resultsDir, "baseline", task, compareCell({ state: "baseline", task, ...extra }));
		writeCompareCell(resultsDir, "changed", task, compareCell({ state: "changed", task, ...extra }));
	}

	const res = compareCli(resultsDir);
	assert.equal(res.status, 0, res.stderr || res.stdout);
	const report = JSON.parse(readFileSync(path.join(resultsDir, "compare-baseline-vs-changed.json"), "utf8"));
	assert.equal(report.zeroRegressionGate, true);
	assert.equal(report.summary.totalCells, 4);
	assert.equal(report.summary.matchedCells, 4);
	assert.equal(report.acceptance.baseline.acceptedCells, 1);
	assert.equal(report.acceptance.baseline.totalCells, 4);
	assert.equal(report.acceptance.baseline.passRate, 0.25);
	assert.equal(report.acceptance.changed.acceptedCells, 1);
	assert.equal(report.acceptance.changed.totalCells, 4);
	assert.equal(report.efficiency.scope, "accepted cells only");
	assert.equal(report.efficiency.matchedAcceptedCells, 1);
	assert.equal(report.efficiency.excludedNotAcceptedCells, 3);
	assert.equal(report.efficiency.baseline.metrics.wallS.median, 1);
	assert.equal(report.efficiency.baseline.metrics.wallS.p95, 1);
	assert.equal(report.efficiency.changed.metrics.wallS.median, 2);
	assert.equal(report.efficiency.matchedAcceptedDeltas.wallS.median, 1);
	assert.equal(report.efficiency.baseline.metrics.freshTokens.median, 60);
	assert.equal(report.efficiency.baseline.metrics.cachedTokens.median, 20);
	assert.equal(report.efficiency.baseline.metrics.outputTokens.median, 20);
	assert.equal(report.efficiency.baseline.metrics.cost.median, 0.01);
	assert.equal(report.efficiency.baseline.metrics.workerLaunches.median, 0);
	assert.equal(report.efficiency.baseline.metrics.toolCalls.median, 2);
	assert.equal(report.efficiency.baseline.metrics.humanInterventions.median, 0);
	assert.equal(report.efficiency.baseline.metrics.rework.median, 0);

	const byTask = new Map(report.cells.map((row) => [row.task, row]));
	assert.equal(byTask.get("task-pass").efficiencyComparable, true);
	assert.equal(byTask.get("task-pass").delta.wallS, 1);
	assert.equal(byTask.get("task-pass").delta.freshTokens, 20);
	assert.equal(byTask.get("task-pass").delta.cachedTokens, 10);
	assert.equal(byTask.get("task-pass").delta.outputTokens, 5);
	assert.equal(byTask.get("task-pass").delta.workerLaunches, 2);
	assert.equal(byTask.get("task-fail").acceptance.changedStatus, "failed");
	assert.equal(byTask.get("task-timeout").acceptance.changedStatus, "timeout");
	assert.equal(byTask.get("task-blocked").acceptance.changedStatus, "blocked");
	for (const task of ["task-fail", "task-timeout", "task-blocked"]) {
		assert.equal(byTask.get(task).efficiencyComparable, false);
		assert.equal(byTask.get(task).delta, null);
		assert.ok(byTask.get(task).baseline.hostLoad);
	}
	assert.ok(byTask.get("task-pass").baseline.freshTokens === 60);
	assert.ok(res.stdout.indexOf("## Acceptance") < res.stdout.indexOf("## Efficiency"));
	assert.match(res.stdout, /Acceptance pass rate/);
	assert.match(res.stdout, /task-blocked/);
	assert.match(res.stdout, /task-timeout/);
	const md = readFileSync(path.join(resultsDir, "compare-baseline-vs-changed.md"), "utf8");
	assert.ok(md.indexOf("## Acceptance") < md.indexOf("## Efficiency"));
});

test("summarize --compare fails on missing cells, regressions, and paired-protocol mismatches while retaining every cell", () => {
	const resultsDir = scratchDir("compare-failures");
	writeCompareCell(resultsDir, "baseline", "task-ok", compareCell({ state: "baseline", task: "task-ok" }));
	writeCompareCell(resultsDir, "changed", "task-ok", compareCell({ state: "changed", task: "task-ok" }));

	writeCompareCell(resultsDir, "baseline", "task-missing", compareCell({ state: "baseline", task: "task-missing" }));
	writeCompareCell(resultsDir, "baseline", "task-missing-failed", compareCell({ state: "baseline", task: "task-missing-failed", passed: false }));
	writeCompareCell(resultsDir, "changed", "task-extra", compareCell({ state: "changed", task: "task-extra" }));

	writeCompareCell(resultsDir, "baseline", "task-regression", compareCell({ state: "baseline", task: "task-regression", passed: true }));
	writeCompareCell(resultsDir, "changed", "task-regression", compareCell({ state: "changed", task: "task-regression", passed: false }));

	const mismatchBaseline = compareCell({ state: "baseline", task: "task-mismatch" });
	const mismatchChanged = compareCell({
		state: "changed",
		task: "task-mismatch",
		host: null,
		protocolOverrides: {
			arm: "vanilla",
			runner: "claude",
			snapshot: { treeHash: "d".repeat(40), clean: true },
			promptSha256: "e".repeat(64),
			checkSha256: "f".repeat(64),
			permissions: { runner: "claude", arm: "vanilla", isolatedWorktree: false },
			hostLoad: null,
		},
	});
	writeCompareCell(resultsDir, "baseline", "task-mismatch", mismatchBaseline);
	writeCompareCell(resultsDir, "changed", "task-mismatch", mismatchChanged);

	const res = compareCli(resultsDir);
	assert.equal(res.status, 1, "missing cells, regressions, or protocol mismatches must fail the comparison");
	const report = JSON.parse(readFileSync(path.join(resultsDir, "compare-baseline-vs-changed.json"), "utf8"));
	assert.equal(report.zeroRegressionGate, false);
	assert.equal(report.summary.baselineOnlyCells, 2);
	assert.equal(report.summary.changedOnlyCells, 1);
	assert.equal(report.summary.regressions, 1);
	assert.ok(report.regressions.some((entry) => entry.task === "task-regression"));
	assert.ok(report.missingChanged.some((entry) => entry.task === "task-missing"));
	assert.ok(report.missingBaseline.some((entry) => entry.task === "task-extra"));
	assert.ok(report.missingCells.some((entry) => entry.task === "task-missing-failed" && entry.direction === "changed"));
	const mismatch = report.protocolMismatches.find((entry) => entry.task === "task-mismatch");
	assert.ok(mismatch, "protocol mismatch entry missing");
	const fields = new Set(mismatch.fields.map((field) => `${field.field}:${field.kind}`));
	for (const expected of ["arm:mismatch", "runner:mismatch", "snapshot.treeHash:mismatch", "promptSha256:mismatch", "checkSha256:mismatch", "permissions:mismatch", "hostLoad:missing"]) {
		assert.ok(fields.has(expected), `expected protocol mismatch ${expected}, got ${[...fields].join(", ")}`);
	}
	assert.equal(report.cells.length, 6);
	assert.ok(report.cells.some((row) => row.task === "task-missing-failed" && row.presence === "baseline-only"));
	const md = readFileSync(path.join(resultsDir, "compare-baseline-vs-changed.md"), "utf8");
	assert.match(md, /Protocol mismatches/);
	assert.match(md, /Missing cells \(all directions\)/);
});

// --- wave2-14: three-arm benchmark wiring (vanilla / current warn / candidate) ---

function repairHead() {
	return spawnSync("git", ["-C", REPO_ROOT, "rev-parse", "HEAD"], { encoding: "utf8", env: ENV }).stdout.trim();
}

test("wave2-14: candidate arm is opt-in, delivered only to candidate, and records arm/config/revision", () => {
	const repo = cleanRepo();
	const tasksDir = scratchDir("three-arm-tasks");
	writeExternalTask(tasksDir, "three-arm-probe", repo);

	const plans = [
		{ label: "vanilla", flags: ["--vanilla"], arm: "vanilla", guidance: "none", adaptive: undefined, runnerArm: "vanilla" },
		{ label: "current", flags: ["--arm", "harness"], arm: "harness", guidance: "warn", adaptive: undefined, runnerArm: "harness" },
		{ label: "current-warn", flags: ["--arm", "current-warn"], arm: "current-warn", guidance: "warn", adaptive: undefined, runnerArm: "harness" },
		{ label: "candidate", flags: ["--arm", "candidate"], arm: "candidate", guidance: "adaptive", adaptive: "1", runnerArm: "harness" },
		{ label: "candidate-flag", flags: ["--candidate"], arm: "candidate", guidance: "adaptive", adaptive: "1", runnerArm: "harness" },
	];

	for (const plan of plans) {
		const out = scratchDir(`three-arm-out-${plan.label}`);
		const capture = path.join(out, "env.json");
		const argvFile = path.join(out, "argv.json");
		const env = stubPiEnv(`
const fs = require("node:fs");
fs.writeFileSync(${JSON.stringify(capture)}, JSON.stringify({ adaptive: process.env.PI_HARNESS_ADAPTIVE ?? null }));
fs.writeFileSync(${JSON.stringify(argvFile)}, JSON.stringify(process.argv.slice(2)));
`);
		env.PI_HARNESS_ADAPTIVE = "1";
		const res = run(
			[
				...plan.flags,
				"--tasks-dir", tasksDir,
				"--state", plan.label,
				"--tasks", "three-arm-probe",
				"--models", "fast-model",
				"--out", out,
			],
			env,
		);
		assert.equal(res.status, 0, `${plan.label} failed: ${res.stderr}`);

		const captured = JSON.parse(readFileSync(capture, "utf8"));
		assert.equal(captured.adaptive, plan.adaptive ?? null, `${plan.label}: spawned env PI_HARNESS_ADAPTIVE`);
		const argv = JSON.parse(readFileSync(argvFile, "utf8"));
		if (plan.runnerArm === "vanilla") {
			assert.ok(argv.includes("--no-extensions") && argv.includes("--no-skills") && argv.includes("--no-mcp"));
		} else {
			assert.ok(!argv.includes("--no-extensions") && !argv.includes("--no-skills") && !argv.includes("--no-mcp"));
		}

		const record = JSON.parse(readFileSync(path.join(out, plan.label, MODEL_DIR, "three-arm-probe.json"), "utf8"));
		assert.equal(record.arm, plan.arm, `${plan.label}: record.arm`);
		assert.equal(record.protocol.arm, plan.arm, `${plan.label}: protocol.arm`);
		assert.equal(record.protocol.guidance, plan.guidance, `${plan.label}: protocol.guidance`);
		assert.equal(record.protocol.permissions.arm, plan.runnerArm, `${plan.label}: permissions.arm`);
		assert.equal(record.protocol.config.PI_HARNESS_ADAPTIVE, plan.adaptive, `${plan.label}: protocol.config`);
		assert.equal(record.protocol.candidate, plan.arm === "candidate", `${plan.label}: protocol.candidate`);
		assert.equal(record.protocol.revision.commit, repairHead(), `${plan.label}: protocol.revision.commit`);
		if (plan.adaptive) {
			assert.equal(record.envOverrides.PI_HARNESS_ADAPTIVE, "1");
		} else {
			assert.equal(Object.hasOwn(record.envOverrides, "PI_HARNESS_ADAPTIVE"), false);
		}
	}
});

test("wave2-14: conflicting or contradictory candidate configuration fails cleanly", () => {
	for (const badArgs of [
		["--state", "candidate", "--arm", "candidate", "--env", "PI_HARNESS_ADAPTIVE=0", "--list"],
		["--state", "candidate", "--arm", "candidate", "--env", "PI_HARNESS_ADAPTIVE=yes", "--list"],
		["--state", "candidate", "--vanilla", "--candidate", "--list"],
		["--state", "candidate", "--arm", "vanilla", "--candidate", "--list"],
	]) {
		const res = run(badArgs);
		assert.equal(res.status, 1, `expected failure for ${JSON.stringify(badArgs)}`);
		assert.match(res.stderr, /candidate|PI_HARNESS_ADAPTIVE/);
	}
});

test("wave2-14: --list exposes all three arms and the reversible candidate config", () => {
	const { status, stdout, stderr } = run(["--list"]);
	assert.equal(status, 0, stderr);
	assert.match(stdout, /^arms\t.*vanilla.*current-warn.*candidate/m);
	assert.match(stdout, /^candidate\tPI_HARNESS_ADAPTIVE=1/m);
});

test("wave2-14: dry-run covers all 12 categories for all three arms with arm/config recorded", () => {
	const repo = cleanRepo();
	const taskIds = [...REQUIRED_CATEGORIES].join(",");
	for (const plan of [
		{ state: "vanilla", flags: ["--vanilla"], arm: "vanilla", adaptive: false },
		{ state: "current-warn", flags: ["--arm", "harness"], arm: "harness", adaptive: false },
		{ state: "candidate", flags: ["--arm", "candidate"], arm: "candidate", adaptive: true },
	]) {
		const out = scratchDir(`three-arm-dry-${plan.state}`);
		const res = run([
			...plan.flags,
			"--state", plan.state,
			"--tasks", taskIds,
			"--models", "offline-model",
			"--dry-run",
			"--out", out,
			"--repo", repo,
		]);
		assert.equal(res.status, 0, `${plan.state}: ${res.stderr}`);
		assert.match(res.stdout, new RegExp(`${REQUIRED_CATEGORIES.length} cell\\(s\\)`), res.stdout);
		for (const id of REQUIRED_CATEGORIES) {
			assert.ok(res.stdout.includes(`\t${id}\t${repo}`), `${plan.state}: dry-run missing ${id}:\n${res.stdout}`);
		}
		assert.ok(res.stdout.includes(`arm=${plan.arm}`), `${plan.state}: dry-run missing arm metadata:\n${res.stdout}`);
		if (plan.adaptive) {
			assert.ok(res.stdout.includes("PI_HARNESS_ADAPTIVE=1"), `${plan.state}: missing candidate config:\n${res.stdout}`);
		} else {
			assert.ok(!res.stdout.includes("PI_HARNESS_ADAPTIVE=1"), `${plan.state}: candidate config leaked:\n${res.stdout}`);
		}
	}
});

test("wave2-14: summarize compares current-warn and candidate matched cells and still fails missing cells", () => {
	const resultsDir = scratchDir("compare-three-arm");
	const warnCell = (task, extra = {}) =>
		compareCell({ state: "current-warn", task, category: "typo", ...extra });
	const candidateCell = (task, extra = {}) =>
		compareCell({
			state: "candidate",
			task,
			category: "typo",
			protocolOverrides: {
				arm: "candidate",
				config: { PI_HARNESS_ADAPTIVE: "1" },
				permissions: {
					runner: "pi",
					arm: "harness",
					isolatedWorktree: true,
					worktree: true,
					approval: "--approve",
					allowDirty: false,
					envOverrideKeys: ["PI_HARNESS_ADAPTIVE"],
				},
			},
			...extra,
		});

	writeCompareCell(resultsDir, "current-warn", "task-ok", warnCell("task-ok"));
	writeCompareCell(resultsDir, "candidate", "task-ok", candidateCell("task-ok"));
	writeCompareCell(resultsDir, "current-warn", "task-fail", warnCell("task-fail", { passed: false }));
	writeCompareCell(resultsDir, "candidate", "task-fail", candidateCell("task-fail", { passed: false }));

	const ok = spawnSync(
		process.execPath,
		[path.join(REPO_ROOT, "tools", "bench", "summarize.mjs"), "--compare", "current-warn", "candidate", "--results-dir", resultsDir],
		{ encoding: "utf8", env: ENV },
	);
	assert.equal(ok.status, 0, ok.stderr || ok.stdout);
	const report = JSON.parse(readFileSync(path.join(resultsDir, "compare-current-warn-vs-candidate.json"), "utf8"));
	assert.equal(report.zeroRegressionGate, true);
	assert.equal(report.summary.matchedCells, 2);
	assert.equal(report.summary.missingCells, 0);
	assert.equal(report.protocolMismatches.length, 0);
	assert.equal(report.acceptance.changed.totalCells, 2);
	assert.equal(report.acceptance.changed.acceptedCells, 1);
	assert.equal(report.cells.find((cell) => cell.task === "task-fail").changed.status, "failed");

	rmSync(path.join(resultsDir, "candidate", MODEL_DIR, "task-ok.json"));
	const missing = spawnSync(
		process.execPath,
		[path.join(REPO_ROOT, "tools", "bench", "summarize.mjs"), "--compare", "current-warn", "candidate", "--results-dir", resultsDir],
		{ encoding: "utf8", env: ENV },
	);
	assert.equal(missing.status, 1, "a missing changed cell must fail the comparison");
	const missingReport = JSON.parse(readFileSync(path.join(resultsDir, "compare-current-warn-vs-candidate.json"), "utf8"));
	assert.equal(missingReport.zeroRegressionGate, false);
	assert.ok(missingReport.summary.missingCells >= 1);
});


// --- wave21-03/04: actual model/accounting metadata and same-model comparison gating ---

function accountingStubBody({ parentProvider, parentModel, workerProvider, workerModel, writeWorker = true, truncate = false, secretRole = false }) {
	return `
const fs = require("node:fs");
const path = require("node:path");
const idx = process.argv.indexOf("--session-dir");
const sessionDir = idx !== -1 ? process.argv[idx + 1] : null;
const parentId = "acct-parent-1";
if (sessionDir) {
  fs.mkdirSync(sessionDir, { recursive: true });
  fs.writeFileSync(
    path.join(sessionDir, "2026-01-01T00-00-00-000Z_" + parentId + ".jsonl"),
    [
      JSON.stringify({ type: "session", id: parentId }),
      JSON.stringify({ type: "model_change", id: "mc-parent", provider: ${JSON.stringify(parentProvider)}, modelId: ${JSON.stringify(parentModel)} }),
      JSON.stringify({ type: "message", id: "p-assistant", message: { role: "assistant", provider: ${JSON.stringify(parentProvider)}, model: ${JSON.stringify(parentModel)}, content: [], usage: { input: 40, output: 10, cacheRead: 50, cacheWrite: 0, totalTokens: 100, cost: { total: 0.01 } } } })
    ].join("\\n") + "\\n"
  );
}
const agentDir = process.env.PI_CODING_AGENT_DIR;
${writeWorker ? `
if (agentDir) {
  const runDir = path.join(agentDir, "subagents", parentId, "run-1");
  const workerDir = path.join(runDir, "session");
  fs.mkdirSync(workerDir, { recursive: true });
  fs.writeFileSync(
    path.join(runDir, "brief.json"),
    JSON.stringify({ roleId: ${secretRole ? '("coder-" + (process.env.METADATA_SECRET || ""))' : '"coder"'} })
  );
  const lines = [
    JSON.stringify({ type: "session", id: "worker-1" }),
    JSON.stringify({ type: "model_change", id: "mc-worker", provider: ${JSON.stringify(workerProvider)}, modelId: ${JSON.stringify(workerModel)} }),
    JSON.stringify({
      type: "message",
      id: "w-assistant",
      message: {
        role: "assistant",
        provider: ${JSON.stringify(workerProvider)},
        model: ${JSON.stringify(workerModel)},
        content: [{ type: "toolCall", name: "read", arguments: { path: "x" } }],
        usage: { input: 10, output: 5, cacheRead: 10, cacheWrite: 0, totalTokens: 25, cost: { total: 0.003 } }
      }
    }),
    JSON.stringify({ type: "message", id: "w-result-1", message: { role: "toolResult", toolName: "read", durationMs: 2, isError: true, content: [] } })
  ];
  ${truncate ? 'lines.push(\'{"type":"message","id":"cut-off"\');' : ''}
  fs.writeFileSync(path.join(workerDir, "2026-01-01T00-00-01-000Z_worker-1.jsonl"), lines.join("\\n") + "\\n");
}
` : ""}
console.log(JSON.stringify({ type: "agent_start" }));
console.log(JSON.stringify({
  type: "message_end",
  message: {
    role: "assistant",
    provider: ${JSON.stringify(parentProvider)},
    model: ${JSON.stringify(parentModel)},
    content: [
      { type: "toolCall", name: "subagent", arguments: { role: "coder", task: "edit" } },
      { type: "text", text: "done stub-ok" }
    ],
    usage: { input: 40, output: 10, cacheRead: 50, cacheWrite: 0, totalTokens: 100, cost: { total: 0.01 } }
  }
}));
console.log(JSON.stringify({ type: "agent_settled", aborted: false }));
`;
}

test("wave21-03: run.mjs records captured parent/worker accounting for matched, mixed, missing, and malformed workers", () => {
	const repo = cleanRepo();
	const tasksDir = scratchDir("accounting-tasks");
	writeExternalTask(tasksDir, "accounting-probe", repo);
	const scenarios = [
		{ name: "match", workerProvider: "parent-co", workerModel: "parent-model", writeWorker: true, status: "verified-match", verified: true, exitStatus: 0, stopReason: null },
		{ name: "mixed", workerProvider: "other-co", workerModel: "other-model", writeWorker: true, status: "mixed", verified: false, exitStatus: 1, stopReason: "worker-model-mismatch" },
		{ name: "missing", writeWorker: false, status: "missing", verified: false, exitStatus: 1, stopReason: "model-parity-unknown" },
		{ name: "malformed", workerProvider: "parent-co", workerModel: "parent-model", writeWorker: true, truncate: true, status: "unknown", verified: false, exitStatus: 1, stopReason: "model-parity-unknown" },
	];
	for (const scenario of scenarios) {
		const out = scratchDir(`accounting-out-${scenario.name}`);
		const agentDir = scratchDir(`accounting-agent-${scenario.name}`);
		const env = {
			...stubBinaryEnv("pi", accountingStubBody({
				parentProvider: "parent-co",
				parentModel: "parent-model",
				workerProvider: scenario.workerProvider,
				workerModel: scenario.workerModel,
				writeWorker: scenario.writeWorker,
				truncate: scenario.truncate,
			})),
			PI_CODING_AGENT_DIR: agentDir,
		};
		const res = run(
			[
				"--tasks-dir", tasksDir,
				"--state", "baseline",
				"--tasks", "accounting-probe",
				"--models", "parent-co/parent-model",
				"--out", out,
			],
			env,
		);
		assert.equal(res.status, scenario.exitStatus, `${scenario.name}: ${res.stderr}`);
		if (scenario.stopReason) {
			const stop = JSON.parse(readFileSync(path.join(out, "baseline", "model-stop.json"), "utf8"));
			assert.equal(stop.reason, scenario.stopReason, `${scenario.name}: model stop reason`);
		}
		const record = JSON.parse(readFileSync(path.join(out, "baseline", encodeURIComponent("parent-co/parent-model"), "accounting-probe.json"), "utf8"));
		assert.ok(record.accounting, `${scenario.name}: missing accounting metadata`);
		assert.equal(record.accounting.version, 1);
		assert.equal(record.accounting.parent.provider, "parent-co");
		assert.equal(record.accounting.parent.model, "parent-model");
		assert.equal(record.accounting.protocolModel, "parent-co/parent-model");
		assert.equal(record.accounting.models.verified, scenario.verified, scenario.name);
		assert.equal(record.accounting.models.status, scenario.status, scenario.name);
		assert.equal(record.metrics.parentTokens, 100);
		if (scenario.writeWorker && scenario.name !== "malformed") {
			assert.equal(record.metrics.subagentTokens, 25);
			assert.equal(record.accounting.workers.length, 1);
			assert.equal(record.accounting.workers[0].provider, scenario.workerProvider);
			assert.equal(record.accounting.workers[0].model, scenario.workerModel);
			assert.equal(record.accounting.workers[0].toolCalls, 1);
			assert.equal(record.accounting.workers[0].errors, 1);
			assert.equal(record.accounting.tokens.known, true);
			assert.equal(record.accounting.tokens.total, 125);
			assert.equal(record.accounting.errors.workers, 1);
			if (scenario.name === "mixed") {
				assert.ok(record.accounting.models.mismatchFlags.includes("worker-vs-parent-mismatch"));
				assert.notEqual(record.accounting.workers[0].model, record.accounting.protocolModel);
			}
		} else if (scenario.name === "missing") {
			assert.equal(record.accounting.workers.length, 1);
			assert.equal(record.accounting.workers[0].missingSession, true);
			assert.equal(record.accounting.workers[0].provider, null);
			assert.equal(record.accounting.workers[0].model, null, "missing worker must not inherit the protocol model");
			assert.equal(record.accounting.tokens.known, false);
			assert.equal(record.accounting.tokens.total, null);
			assert.ok(record.accounting.models.mismatchFlags.includes("worker-session-missing"));
		} else if (scenario.name === "malformed") {
			assert.equal(record.accounting.tokens.known, false);
			assert.equal(record.accounting.tokens.total, null);
			assert.ok(record.accounting.models.mismatchFlags.includes("worker-malformed"));
			assert.equal(record.accounting.workers[0].toolCalls, null);
			assert.equal(record.accounting.workers[0].errors, null);
		}
	}
});

test("wave21-03: accounting metadata redacts env secrets and secret-like captured strings", () => {
	const repo = cleanRepo();
	const tasksDir = scratchDir("accounting-redact-tasks");
	writeExternalTask(tasksDir, "accounting-redact", repo);
	const out = scratchDir("accounting-redact-out");
	const agentDir = scratchDir("accounting-redact-agent");
	const env = {
		...stubBinaryEnv("pi", accountingStubBody({
			parentProvider: "parent-co",
			parentModel: "parent-model",
			workerProvider: "example",
			workerModel: "sk-live-abcdefghijklmnop",
			writeWorker: true,
			secretRole: true,
		})),
		PI_CODING_AGENT_DIR: agentDir,
	};
	const res = run(
		[
			"--tasks-dir", tasksDir,
			"--state", "baseline",
			"--tasks", "accounting-redact",
			"--models", "parent-co/parent-model",
			"--env", "METADATA_SECRET=super-secret-meta-value",
			"--out", out,
		],
		env,
	);
	assert.equal(res.status, 1, res.stderr);
	assert.match(res.stderr, /worker-model-mismatch/);
	const record = JSON.parse(readFileSync(path.join(out, "baseline", encodeURIComponent("parent-co/parent-model"), "accounting-redact.json"), "utf8"));
	const serialized = JSON.stringify(record.accounting);
	assert.ok(!serialized.includes("super-secret-meta-value"), `accounting leaked env secret: ${serialized}`);
	assert.ok(!serialized.includes("sk-live-abcdefghijklmnop"), `accounting leaked secret-like string: ${serialized}`);
	assert.ok(serialized.includes("[REDACTED]"), `accounting did not show redaction marker: ${serialized}`);
});

test("wave21-04: summarize loads legacy v1 cells and compares only verified captured identities across arms", () => {
	const fixtureResults = path.join(REPO_ROOT, "tools", "bench", "fixtures", "accounting", "results");
	const outDir = scratchDir("accounting-summary");
	const summarizeCli = path.join(REPO_ROOT, "tools", "bench", "summarize.mjs");
	const runSummarize = (...args) => spawnSync(process.execPath, [summarizeCli, ...args], { encoding: "utf8", env: ENV });

	const legacySingle = runSummarize("--state", "legacy-current-warn", "--results-dir", fixtureResults, "--out", path.join(outDir, "legacy-state.json"));
	assert.equal(legacySingle.status, 0, legacySingle.stderr);
	const legacySummary = JSON.parse(readFileSync(path.join(outDir, "legacy-state.json"), "utf8"));
	assert.equal(legacySummary.cells.length, 1);
	assert.equal(legacySummary.cells[0].modelVerification.status, "legacy-missing");
	assert.equal(legacySummary.cells[0].passed, true);

	const verified = runSummarize("--compare", "verified-current-warn", "verified-candidate", "--results-dir", fixtureResults, "--out", path.join(outDir, "verified.json"));
	assert.equal(verified.status, 0, verified.stderr || verified.stdout);
	const verifiedReport = JSON.parse(readFileSync(path.join(outDir, "verified.json"), "utf8"));
	assert.equal(verifiedReport.zeroRegressionGate, true);
	assert.equal(verifiedReport.cells[0].sameModelVerified, true);
	assert.equal(verifiedReport.cells[0].efficiencyComparable, true);
	assert.ok(verifiedReport.cells[0].delta.tokens > 0);
	assert.equal(verifiedReport.summary.modelExcludedCells, 0);
	assert.ok(verified.stdout.indexOf("## Acceptance") < verified.stdout.indexOf("## Efficiency"));

	for (const [stateBase, stateChg, expectedStatus] of [
		["mixed-current-warn", "mixed-candidate", "mixed"],
		["missing-current-warn", "missing-candidate", "missing"],
		["legacy-current-warn", "legacy-candidate", "legacy-missing"],
	]) {
		const outPath = path.join(outDir, `${expectedStatus}.json`);
		const res = runSummarize("--compare", stateBase, stateChg, "--results-dir", fixtureResults, "--out", outPath);
		assert.equal(res.status, 0, `${expectedStatus}: ${res.stderr || res.stdout}`);
		const report = JSON.parse(readFileSync(outPath, "utf8"));
		assert.equal(report.cells[0].sameModelVerified, false, expectedStatus);
		assert.equal(report.cells[0].modelComparison.status, expectedStatus, expectedStatus);
		assert.equal(report.cells[0].efficiencyComparable, false, expectedStatus);
		assert.equal(report.cells[0].delta, null, expectedStatus);
		assert.equal(report.efficiency.matchedAcceptedCells, 0, expectedStatus);
		assert.equal(report.summary.modelExcludedCells, 1, expectedStatus);
		assert.equal(report.cells[0].acceptance.changed, true, `${expectedStatus}: failed/accepted cells retained`);
		assert.ok(res.stdout.indexOf("## Acceptance") < res.stdout.indexOf("## Efficiency"), expectedStatus);
		assert.match(res.stdout, new RegExp(expectedStatus), expectedStatus);
	}

	const cross = runSummarize("--compare", "crossmismatch-current-warn", "crossmismatch-candidate", "--results-dir", fixtureResults, "--out", path.join(outDir, "cross.json"));
	assert.equal(cross.status, 1, "verified captured identities differing across arms must fail the paired comparison");
	const crossReport = JSON.parse(readFileSync(path.join(outDir, "cross.json"), "utf8"));
	assert.equal(crossReport.zeroRegressionGate, false);
	assert.equal(crossReport.cells[0].sameModelVerified, false);
	assert.equal(crossReport.cells[0].efficiencyComparable, false);
	assert.equal(crossReport.cells[0].delta, null);
	const crossMismatch = crossReport.protocolMismatches.find((entry) => entry.task === "typo");
	assert.ok(crossMismatch, "expected captured-model mismatch in protocolMismatches");
	assert.ok(crossMismatch.fields.some((field) => field.field === "capturedModel" && field.kind === "mismatch"));
});

test("wave3 R6: summarizeVerifiedCost is acceptance-first, preserves unknowns, and limits per-change metrics to accepted verified cells", () => {
	const candidate = (task, extra = {}) =>
		compareCell({ state: "candidate", task, protocolOverrides: { arm: "candidate", ...(extra.protocolOverrides ?? {}) }, ...extra });

	const a1 = candidate("task-a", { wallMs: 1000, freshTokens: 100, cachedTokens: 50, outputTokens: 10, cost: 0.02, workers: 1, tools: 3 });
	a1.metrics.parentTokens = 120;
	a1.metrics.subagentTokens = 40;
	a1.metrics.parentCost = 0.015;
	a1.metrics.subagentCost = 0.005;
	a1.metrics.cacheWriteTokens = 5;
	a1.accounting.toolCalls = { parent: 3, workers: 1, total: 4, known: true };

	const a2 = candidate("task-b", { wallMs: 3000, freshTokens: 200, cachedTokens: 100, outputTokens: 30, cost: 0.06, workers: 0, tools: 1 });
	a2.metrics.cacheWriteTokens = 7;

	const failed = candidate("task-fail", { passed: false });
	const timeout = candidate("task-timeout", { timedOut: true, passed: false });

	const mixed = candidate("task-mixed", { workers: 1 });
	mixed.accounting.workers[0].provider = "other-provider";
	mixed.accounting.workers[0].model = "other-model";
	mixed.accounting.workers[0].identity = "other-provider/other-model";
	mixed.accounting.workers[0].identities = ["other-provider/other-model"];
	mixed.accounting.tokens.known = false;
	mixed.accounting.tokens.workersKnown = false;

	const legacy = candidate("task-legacy", { accounting: false });

	const unknownCost = candidate("task-unknown-cost", { wallMs: 2000, freshTokens: 100, cachedTokens: 0, outputTokens: 10, cost: 0.03, workers: 0, tools: 0 });
	delete unknownCost.metrics.cost;
	delete unknownCost.metrics.parentCost;
	delete unknownCost.accounting.parent.tokens.cost;
	delete unknownCost.metrics.cacheWriteTokens;
	delete unknownCost.accounting.parent.tokens.cacheWriteTokens;
	delete unknownCost.accounting.toolCalls;

	const cells = [a1, a2, unknownCost, failed, timeout, mixed, legacy];
	const result = summarizeVerifiedCost(cells, { ready: false, vetoes: [{ id: "VETO-1", gate: "correctness" }] });

	assert.equal(result.acceptanceFirst, true);
	const keys = Object.keys(result);
	assert.ok(keys.indexOf("acceptance") < keys.indexOf("perAcceptedVerifiedChange"), "acceptance must precede per-change metrics");
	assert.ok(keys.indexOf("readiness") < keys.indexOf("perAcceptedVerifiedChange"), "readiness/veto status must precede metrics");
	assert.equal(result.readiness.passed, false);
	assert.ok(result.readiness.reasons.length > 0);

	assert.equal(result.acceptance.totalCells, 7);
	assert.equal(result.acceptance.acceptedCells, 5);
	assert.equal(result.acceptance.acceptedVerifiedCells, 3);
	assert.equal(result.acceptance.statusCounts.failed, 1);
	assert.equal(result.acceptance.statusCounts.timeout, 1);
	assert.equal(result.failures.length, 1);
	assert.equal(result.failures[0].task, "task-fail");
	assert.equal(result.timeouts.length, 1);
	assert.equal(result.timeouts[0].task, "task-timeout");
	assert.equal(result.unrunCells.length, 0);

	const mixedRow = result.cells.find((entry) => entry.task === "task-mixed");
	assert.equal(mixedRow.accepted, true);
	assert.equal(mixedRow.modelVerification.status, "mixed");
	assert.equal(mixedRow.acceptedVerified, false);
	assert.ok(result.models.mixedCells.some((entry) => entry.task === "task-mixed"));
	assert.ok(result.models.excludedCells.some((entry) => entry.task === "task-mixed"));
	const legacyRow = result.cells.find((entry) => entry.task === "task-legacy");
	assert.equal(legacyRow.modelVerification.status, "legacy-missing");
	assert.equal(legacyRow.acceptedVerified, false);

	const stats = result.perAcceptedVerifiedChange;
	assert.equal(stats.wallS.count, 3);
	assert.equal(stats.wallS.median, 2);
	assert.equal(stats.wallS.p95, 3);
	assert.equal(stats.freshTokens.count, 3);
	assert.equal(stats.freshTokens.median, 100);
	assert.equal(stats.cachedTokens.median, 50);
	assert.equal(stats.cacheWriteTokens.count, 2);
	assert.equal(stats.cacheWriteTokens.unknown, 1);
	assert.equal(stats.cacheWriteTokens.median, 6);
	assert.equal(stats.parentTokens.count, 3);
	assert.equal(stats.workerTokens.count, 3);
	assert.equal(stats.parentToolCalls.count, 2, "parent tool split stays unknown where not recorded");
	assert.equal(stats.parentToolCalls.unknown, 1);
	assert.equal(stats.workerToolCalls.count, 2);
	assert.equal(stats.workerToolCalls.unknown, 1);
	assert.equal(stats.cost.count, 2, "unknown cost must stay unknown, not zero");
	assert.equal(stats.cost.unknown, 1);
	assert.ok(Math.abs(stats.cost.median - 0.04) < 1e-9);
	assert.equal(cells.find((c) => c.cell.task === "task-a").metrics.freshTokens, 100, "fresh tokens are not combined with cached tokens");
	assert.equal(result.metrics.cost.median, stats.cost.median);
	assert.ok(result.perAcceptedVerifiedChange.freshTokens.median !== result.perAcceptedVerifiedChange.cachedTokens.median);

	assert.equal(result.ranking, null, "failed readiness must suppress ranking");
	assert.equal(result.rankingSuppressed, true);
	assert.ok(result.rankingReasons.length > 0);
	assert.ok(result.limitations.some((line) => /mixed|unknown model/i.test(line)));
});

test("wave3 R6: summarizeVerifiedCost ranks only same-model verified arms after readiness passes and never compares mixed models", () => {
	const armCell = (arm, task, cost, model = "fast-model", extra = {}) =>
		compareCell({
			state: arm,
			task,
			model,
			cost,
			wallMs: 1000,
			protocolOverrides: { arm },
			...extra,
		});

	const sameModel = [
		armCell("vanilla", "task-1", 0.01),
		armCell("vanilla", "task-2", 0.03),
		armCell("candidate", "task-1", 0.02),
		armCell("candidate", "task-2", 0.04),
	];
	const ready = { ready: true, vetoes: [], gates: [{ name: "correctness", passed: true }, { name: "safety", passed: true }] };
	const ranked = summarizeVerifiedCost(sameModel, ready);
	assert.equal(ranked.readiness.passed, true);
	assert.ok(ranked.ranking, "readiness pass should permit same-model ranking");
	assert.equal(ranked.ranking.performed, true);
	assert.equal(ranked.ranking.groups.length, 1);
	const group = ranked.ranking.groups[0];
	assert.equal(group.model, "fixture/fast-model");
	assert.deepEqual(group.order, ["vanilla", "candidate"]);
	assert.equal(group.ranked[0].arm, "vanilla");
	assert.equal(group.ranked[0].rank, 1);
	assert.equal(group.ranked[1].arm, "candidate");
	assert.equal(group.ranked[1].rank, 2);

	const vetoed = summarizeVerifiedCost(sameModel, { ready: true, vetoes: [{ id: "P2-1", gate: "review" }] });
	assert.equal(vetoed.readiness.passed, false, "non-empty vetoes must win over a ready flag");
	assert.equal(vetoed.ranking, null);
	assert.ok(vetoed.rankingReasons.some((reason) => /veto/i.test(reason)));

	const crossModel = [
		armCell("vanilla", "task-1", 0.01, "model-a"),
		armCell("vanilla", "task-2", 0.03, "model-a"),
		armCell("candidate", "task-1", 0.02, "model-b"),
		armCell("candidate", "task-2", 0.04, "model-b"),
	];
	const noCross = summarizeVerifiedCost(crossModel, ready);
	assert.equal(noCross.ranking, null, "different models must not be ranked against each other");
	assert.ok(noCross.rankingReasons.some((reason) => /same-model|model/i.test(reason)));
	assert.deepEqual([...new Set(noCross.models.protocolIdentities)].sort(), ["model-a", "model-b"]);
});

test("wave3 R6: summarizeVerifiedCost retains unrun cells and suppresses rankings for partial pilots or changed tasks/checks", () => {
	const armCell = (arm, task, extra = {}) =>
		compareCell({
			state: arm,
			task,
			wallMs: 1000,
			protocolOverrides: { arm, ...(extra.protocolOverrides ?? {}) },
			...extra,
		});
	const ready = { ready: true, vetoes: [] };

	const complete = [
		armCell("vanilla", "task-1"),
		armCell("vanilla", "task-2"),
		armCell("candidate", "task-1"),
		armCell("candidate", "task-2"),
	];
	assert.ok(summarizeVerifiedCost(complete, ready).ranking);

	const stop = {
		schemaVersion: 1,
		kind: "model-stop",
		state: "candidate",
		reason: "model-parity-unknown",
		unrunCells: [{ task: "task-2", model: "fast-model", state: "candidate", arm: "candidate" }],
	};
	const withUnrun = summarizeVerifiedCost([
		armCell("vanilla", "task-1"),
		armCell("candidate", "task-1"),
		stop,
	], ready);
	assert.equal(withUnrun.unrunCells.length, 1);
	assert.equal(withUnrun.unrunCells[0].task, "task-2");
	assert.equal(withUnrun.acceptance.statusCounts.unrun, 1);
	assert.equal(withUnrun.acceptance.plannedCells, 3);
	assert.equal(withUnrun.acceptance.passRate, 2 / 3, "unrun cells must remain in the acceptance denominator");
	assert.equal(withUnrun.ranking, null, "partial pilots with unrun cells cannot produce a ranking");
	assert.ok(withUnrun.rankingReasons.some((reason) => /unrun|partial/i.test(reason)));
	assert.ok(withUnrun.limitations.some((line) => /unrun|partial/i.test(line)));

	const uneven = summarizeVerifiedCost([
		armCell("vanilla", "task-1"),
		armCell("vanilla", "task-2"),
		armCell("candidate", "task-1"),
	], ready);
	assert.equal(uneven.ranking, null, "partial arm coverage cannot produce a ranking");
	assert.ok(uneven.rankingReasons.some((reason) => /partial|coverage|missing/i.test(reason)));

	const changedCheck = summarizeVerifiedCost([
		armCell("vanilla", "task-1"),
		armCell("vanilla", "task-2"),
		armCell("candidate", "task-1"),
		armCell("candidate", "task-2", { protocolOverrides: { checkSha256: "d".repeat(64) } }),
	], ready);
	assert.equal(changedCheck.ranking, null, "post-hoc task/check changes cannot become an efficiency verdict");
	assert.ok(changedCheck.protocolMismatches.some((entry) => entry.task === "task-2" && entry.field === "checkSha256"));
	assert.ok(changedCheck.rankingReasons.some((reason) => /protocol|check|task/i.test(reason)));

	assert.equal(summarizeVerifiedCost(complete, null).ranking, null, "missing readiness must fail closed");
	assert.equal(summarizeVerifiedCost(complete, undefined).ranking, null);
});

test("wave3 R6: summarize CLI emits acceptance-first verified cost data without inventing readiness or ranking", () => {
	const resultsDir = scratchDir("verified-cost-cli");
	writeCompareCell(resultsDir, "baseline", "task-1", compareCell({ state: "baseline", task: "task-1", cost: 0.01 }));
	writeCompareCell(resultsDir, "changed", "task-1", compareCell({ state: "changed", task: "task-1", cost: 0.02 }));
	const cli = path.join(REPO_ROOT, "tools", "bench", "summarize.mjs");
	const out = path.join(resultsDir, "compare.json");
	const res = spawnSync(process.execPath, [cli, "--compare", "baseline", "changed", "--results-dir", resultsDir, "--out", out], { encoding: "utf8", env: ENV });
	assert.equal(res.status, 0, res.stderr || res.stdout);
	const report = JSON.parse(readFileSync(out, "utf8"));
	assert.ok(report.verifiedCost, "compare report must include verifiedCost");
	assert.equal(report.verifiedCost.acceptanceFirst, true);
	assert.equal(report.verifiedCost.readiness.passed, false, "CLI has no readiness input and must fail closed");
	assert.equal(report.verifiedCost.ranking, null);
	const keys = Object.keys(report.verifiedCost);
	assert.ok(keys.indexOf("acceptance") < keys.indexOf("perAcceptedVerifiedChange"));
	assert.match(res.stdout, /Verified cost \(BENCH-03/i);
});


// --- wave21 route/stop guardrails: pre-spawn matched worker routing and terminal wrong-model stops ---

function writeAgentDelegationConfig(agentDir, config) {
	mkdirSync(agentDir, { recursive: true });
	writeFileSync(path.join(agentDir, "orchestrator-delegation.json"), `${JSON.stringify(config, null, 2)}\n`);
}

test("wave21 route: paid Pi harness refuses mismatched enabled worker roles before spawn without config writes", () => {
	const repo = cleanRepo();
	const tasksDir = scratchDir("route-mismatch-tasks");
	const out = scratchDir("route-mismatch-out");
	const agentDir = scratchDir("route-mismatch-agent");
	writeAgentDelegationConfig(agentDir, {
		roles: { coder: { provider: "other-co", model: "other-model" } },
	});
	writeExternalTask(tasksDir, "route-probe", repo);
	const marker = path.join(scratchDir("route-mismatch-marker"), "spawned");
	const env = {
		...stubPiEnv(`require("node:fs").writeFileSync(${JSON.stringify(marker)}, "spawned");`),
		PI_CODING_AGENT_DIR: agentDir,
	};
	const res = run(
		[
			"--tasks-dir", tasksDir,
			"--state", "baseline",
			"--tasks", "route-probe",
			"--models", "parent-co/parent-model",
			"--out", out,
		],
		env,
	);
	assert.equal(res.status, 1, `mismatched worker route must fail closed:\n${res.stderr}`);
	assert.match(res.stderr, /worker-model-mismatch|model-parity|route/i);
	assert.ok(res.stderr.includes("route-probe"), `stderr must name unrun cell:\n${res.stderr}`);
	assert.ok(res.stderr.includes("coder"), `stderr must name mismatched role:\n${res.stderr}`);
	assert.equal(existsSync(marker), false, "mismatched route must not spawn pi");
	assert.equal(
		existsSync(path.join(out, "baseline", encodeURIComponent("parent-co/parent-model"), "route-probe.json")),
		false,
		"mismatched route must not write a result cell",
	);
	assert.deepEqual(readdirSync(agentDir).sort(), ["orchestrator-delegation.json"], "route preflight must not write config");
});

test("wave21 route: inherit/matched/disabled roles and trusted project resets are allowed; subagent env overrides fail closed", () => {
	const repo = cleanRepo();
	mkdirSync(path.join(repo, ".pi"), { recursive: true });
	writeFileSync(
		path.join(repo, ".pi", "orchestrator.json"),
		`${JSON.stringify({ delegation: { roles: { coder: { inheritModel: true } } } }, null, 2)}\n`,
	);
	git(repo, "add", ".pi/orchestrator.json");
	git(repo, "commit", "-q", "-m", "project role reset");
	const tasksDir = scratchDir("route-allowed-tasks");
	writeExternalTask(tasksDir, "route-allowed", repo);
	const agentDir = scratchDir("route-allowed-agent");
	writeAgentDelegationConfig(agentDir, {
		roles: {
			explore: { inheritModel: true },
			coder: { provider: "other-co", model: "other-model" },
			reviewer: { enabled: false, provider: "other-co", model: "other-model" },
			"security-reviewer": { provider: "parent-co", model: "parent-model" },
		},
	});
	const marker = path.join(scratchDir("route-allowed-marker"), "spawned");
	const baseEnv = stubPiEnv(`require("node:fs").writeFileSync(${JSON.stringify(marker)}, "spawned");`);
	const allowedEnv = { ...baseEnv, PI_CODING_AGENT_DIR: agentDir };
	const args = [
		"--tasks-dir", tasksDir,
		"--state", "baseline",
		"--tasks", "route-allowed",
		"--models", "parent-co/parent-model",
		"--out", scratchDir("route-allowed-out"),
	];
	const allowed = run(args, allowedEnv);
	assert.equal(allowed.status, 0, `trusted project inheritModel reset and disabled/matched roles must pass:\n${allowed.stderr}`);
	assert.equal(existsSync(marker), true, "matched/inherit route must spawn pi");

	rmSync(marker, { force: true });
	const explicitMismatch = run(
		[
			"--tasks-dir", tasksDir,
			"--state", "baseline",
			"--tasks", "route-allowed",
			"--models", "parent-co/parent-model",
			"--out", scratchDir("route-env-out"),
			"--env", "PI_SUBAGENT_MODEL=other-model",
		],
		allowedEnv,
	);
	assert.equal(explicitMismatch.status, 1, explicitMismatch.stderr);
	assert.match(explicitMismatch.stderr, /worker-model-mismatch|model-parity/i);
	assert.equal(existsSync(marker), false, "PI_SUBAGENT_MODEL override mismatch must not spawn pi");
});

test("wave21 route: isolated cells use the effective read-only agent dir/env and malformed config fails closed", () => {
	const repo = cleanRepo();
	mkdirSync(path.join(repo, ".pi", "extensions"), { recursive: true });
	writeFileSync(path.join(repo, ".pi", "extensions", "dummy.ts"), "export default function() {}\n");
	git(repo, "add", ".pi/extensions/dummy.ts");
	git(repo, "commit", "-q", "-m", "add extension");
	const tasksDir = scratchDir("route-isolated-tasks");
	writeIsolatedTask(tasksDir, "route-isolated", repo);
	const out = scratchDir("route-isolated-out");
	const fakeAgentRoot = scratchDir("route-isolated-agent-root");
	const isolatedAgentDir = path.join(fakeAgentRoot, `agent-${path.basename(repo)}`);
	writeAgentDelegationConfig(isolatedAgentDir, {
		roles: { coder: { provider: "other-co", model: "other-model" } },
	});
	const marker = path.join(scratchDir("route-isolated-marker"), "spawned");
	const env = {
		...stubPiEnv(`require("node:fs").writeFileSync(${JSON.stringify(marker)}, "spawned");`),
		PI_CODING_AGENT_DIR: scratchDir("route-isolated-host-agent"),
		PI_AGENT_ROOT: fakeAgentRoot,
	};
	const res = run(
		[
			"--tasks-dir", tasksDir,
			"--state", "baseline",
			"--tasks", "route-isolated",
			"--models", "parent-co/parent-model",
			"--out", out,
		],
		env,
	);
	assert.equal(res.status, 1, `isolated effective agent dir mismatch must fail closed:\n${res.stderr}`);
	assert.match(res.stderr, /worker-model-mismatch/i);
	assert.equal(existsSync(marker), false);
	assert.deepEqual(
		readdirSync(isolatedAgentDir).sort(),
		["orchestrator-delegation.json"],
		"route preflight must not seed settings/trust into the isolated agent dir",
	);

	writeFileSync(path.join(isolatedAgentDir, "orchestrator-delegation.json"), "{not json\n");
	const malformed = run(
		[
			"--tasks-dir", tasksDir,
			"--state", "baseline",
			"--tasks", "route-isolated",
			"--models", "parent-co/parent-model",
			"--out", scratchDir("route-malformed-out"),
		],
		env,
	);
	assert.equal(malformed.status, 1, malformed.stderr);
	assert.match(malformed.stderr, /model-parity-unknown|delegation-config-invalid|route/i);
	assert.equal(existsSync(marker), false);
	assert.deepEqual(
		readdirSync(isolatedAgentDir).sort(),
		["orchestrator-delegation.json"],
		"malformed isolated config must fail closed without seeding settings/trust",
	);
});

test("wave21 route: isolated preflight evaluates the baseRef worktree config, not the dirty source or HEAD", () => {
	const mismatchConfig = { delegation: { roles: { coder: { provider: "other-co", model: "other-model" } } } };
	const matchConfig = { delegation: { roles: { coder: { provider: "parent-co", model: "parent-model" } } } };

	// Scenario 1: dirty source has a matching project pin while the committed HEAD/baseRef pin mismatches.
	const dirtyRepo = cleanRepo();
	mkdirSync(path.join(dirtyRepo, ".pi", "extensions"), { recursive: true });
	writeFileSync(path.join(dirtyRepo, ".pi", "extensions", "dummy.ts"), "export default function() {}\n");
	writeFileSync(path.join(dirtyRepo, ".pi", "orchestrator.json"), `${JSON.stringify(mismatchConfig, null, 2)}\n`);
	git(dirtyRepo, "add", ".pi/extensions/dummy.ts", ".pi/orchestrator.json");
	git(dirtyRepo, "commit", "-q", "-m", "committed mismatch config");
	writeFileSync(path.join(dirtyRepo, ".pi", "orchestrator.json"), `${JSON.stringify(matchConfig, null, 2)}\n`);
	const matchText = readFileSync(path.join(dirtyRepo, ".pi", "orchestrator.json"), "utf8");

	// Scenario 2: clean source at HEAD matches, while the task's baseRef commit mismatches.
	const refRepo = cleanRepo();
	mkdirSync(path.join(refRepo, ".pi", "extensions"), { recursive: true });
	writeFileSync(path.join(refRepo, ".pi", "extensions", "dummy.ts"), "export default function() {}\n");
	writeFileSync(path.join(refRepo, ".pi", "orchestrator.json"), `${JSON.stringify(mismatchConfig, null, 2)}\n`);
	git(refRepo, "add", ".pi/extensions/dummy.ts", ".pi/orchestrator.json");
	git(refRepo, "commit", "-q", "-m", "base mismatch config");
	const baseSha = git(refRepo, "rev-parse", "HEAD");
	writeFileSync(path.join(refRepo, ".pi", "orchestrator.json"), `${JSON.stringify(matchConfig, null, 2)}\n`);
	git(refRepo, "add", ".pi/orchestrator.json");
	git(refRepo, "commit", "-q", "-m", "head matching config");

	const tasksDir = scratchDir("route-wt-config-tasks");
	writeIsolatedTask(tasksDir, "route-wt-dirty", dirtyRepo);
	writeIsolatedTask(tasksDir, "route-wt-base", refRepo, { baseRef: baseSha });
	const marker = path.join(scratchDir("route-wt-config-marker"), "spawned");
	const hostAgentDir = scratchDir("route-wt-config-host-agent");
	const fakeAgentRoot = scratchDir("route-wt-config-agent-root");
	const env = {
		...stubPiEnv(`require("node:fs").writeFileSync(${JSON.stringify(marker)}, "spawned");`),
		PI_CODING_AGENT_DIR: hostAgentDir,
		PI_AGENT_ROOT: fakeAgentRoot,
	};

	for (const [taskId, repo] of [["route-wt-dirty", dirtyRepo], ["route-wt-base", refRepo]]) {
		const out = scratchDir(`route-wt-config-out-${taskId}`);
		const args = [
			"--tasks-dir", tasksDir,
			"--state", "baseline",
			"--tasks", taskId,
			"--models", "parent-co/parent-model",
			"--out", out,
		];
		const dry = run([...args, "--dry-run"], env);
		assert.equal(dry.status, 1, `${taskId}: isolated baseRef worktree mismatch must reject dry-run:\n${dry.stdout}\n${dry.stderr}`);
		assert.match(dry.stdout, /route=mismatch/);
		assert.match(dry.stderr, /worker-model-mismatch|route/i);

		const paid = run(args, env);
		assert.equal(paid.status, 1, `${taskId}: isolated baseRef worktree mismatch must reject paid preflight:\n${paid.stderr}`);
		assert.match(paid.stderr, /worker-model-mismatch|route/i);
		assert.ok(paid.stderr.includes("coder"), paid.stderr);
		assert.equal(existsSync(marker), false, `${taskId}: mismatched baseRef worktree must not spawn pi`);
		assert.equal(
			existsSync(path.join(out, "baseline", MODEL_DIR, `${taskId}.json`)),
			false,
			`${taskId}: rejected cell must not write a result`,
		);
		const worktrees = git(repo, "worktree", "list", "--porcelain").split("\n").filter((line) => line.startsWith("worktree "));
		assert.equal(worktrees.length, 1, `${taskId}: route preflight must clean up its probe worktree`);
	}

	assert.equal(
		readFileSync(path.join(dirtyRepo, ".pi", "orchestrator.json"), "utf8"),
		matchText,
		"dirty source config must remain untouched",
	);
	assert.ok(
		git(dirtyRepo, "status", "--porcelain").split("\n").some((line) => line.includes(".pi/orchestrator.json")),
		"dirty source change must remain preserved",
	);
});

test("wave21 route: isolated preflight resolves the effective agent dir from the baseRef worktree extensions", () => {
	const repo = cleanRepo();
	mkdirSync(path.join(repo, ".pi", "extensions"), { recursive: true });
	writeFileSync(path.join(repo, ".pi", "extensions", "dummy.ts"), "export default function() {}\n");
	git(repo, "add", ".pi/extensions/dummy.ts");
	git(repo, "commit", "-q", "-m", "add extension");
	// Dirty source removes extensions; the baseRef worktree still has them.
	rmSync(path.join(repo, ".pi", "extensions"), { recursive: true, force: true });
	const tasksDir = scratchDir("route-wt-agent-tasks");
	writeIsolatedTask(tasksDir, "route-wt-agent", repo);
	const out = scratchDir("route-wt-agent-out");
	const fakeAgentRoot = scratchDir("route-wt-agent-root");
	const isolatedAgentDir = path.join(fakeAgentRoot, `agent-${path.basename(repo)}`);
	writeAgentDelegationConfig(isolatedAgentDir, {
		roles: { coder: { provider: "other-co", model: "other-model" } },
	});
	const hostAgentDir = scratchDir("route-wt-agent-host");
	const marker = path.join(scratchDir("route-wt-agent-marker"), "spawned");
	const env = {
		...stubPiEnv(`require("node:fs").writeFileSync(${JSON.stringify(marker)}, "spawned");`),
		PI_CODING_AGENT_DIR: hostAgentDir,
		PI_AGENT_ROOT: fakeAgentRoot,
	};
	const args = [
		"--tasks-dir", tasksDir,
		"--state", "baseline",
		"--tasks", "route-wt-agent",
		"--models", "parent-co/parent-model",
		"--out", out,
	];
	const dry = run([...args, "--dry-run"], env);
	assert.equal(dry.status, 1, `worktree extension agent-dir mismatch must reject dry-run:\n${dry.stdout}\n${dry.stderr}`);
	assert.match(dry.stdout, /route=mismatch/);

	const paid = run(args, env);
	assert.equal(paid.status, 1, `worktree extension agent-dir mismatch must reject paid preflight:\n${paid.stderr}`);
	assert.match(paid.stderr, /worker-model-mismatch/i);
	assert.equal(existsSync(marker), false, "mismatched worktree agent dir must not spawn pi");
	assert.equal(existsSync(path.join(repo, ".pi", "extensions")), false, "dirty source deletion must remain untouched");
	assert.deepEqual(
		readdirSync(isolatedAgentDir).sort(),
		["orchestrator-delegation.json"],
		"route preflight must not seed settings/trust into the isolated agent dir",
	);
	const worktrees = git(repo, "worktree", "list", "--porcelain").split("\n").filter((line) => line.startsWith("worktree "));
	assert.equal(worktrees.length, 1, "route preflight must clean up its probe worktree");
});

test("wave21 route: ambiguous registry-dependent slash model pins fail closed before spawn", () => {
	const repo = cleanRepo();
	const tasksDir = scratchDir("route-slash-tasks");
	writeExternalTask(tasksDir, "route-slash", repo);
	const agentDir = scratchDir("route-slash-agent");
	writeAgentDelegationConfig(agentDir, {
		roles: { coder: { model: "anthropic/claude-sonnet" } },
	});
	const marker = path.join(scratchDir("route-slash-marker"), "spawned");
	const env = {
		...stubPiEnv(`require("node:fs").writeFileSync(${JSON.stringify(marker)}, "spawned");`),
		PI_CODING_AGENT_DIR: agentDir,
	};
	const baseArgs = [
		"--tasks-dir", tasksDir,
		"--state", "baseline",
		"--tasks", "route-slash",
		"--models", "openrouter/anthropic/claude-sonnet",
	];
	const dry = run([...baseArgs, "--dry-run", "--out", scratchDir("route-slash-dry-out")], env);
	assert.equal(dry.status, 1, `ambiguous slash pin dry-run must fail closed:\n${dry.stdout}\n${dry.stderr}`);
	assert.match(dry.stdout, /route=unknown/);
	assert.match(dry.stderr, /model-parity-unknown|registry|route/i);

	const out = scratchDir("route-slash-out");
	const paid = run([...baseArgs, "--out", out], env);
	assert.equal(paid.status, 1, `ambiguous slash pin must fail closed before spawn:\n${paid.stderr}`);
	assert.match(paid.stderr, /model-parity-unknown|registry|route/i);
	assert.ok(paid.stderr.includes("coder"), paid.stderr);
	assert.equal(existsSync(marker), false, "ambiguous slash pin must not spawn pi");
	assert.equal(
		existsSync(path.join(out, "baseline", encodeURIComponent("openrouter/anthropic/claude-sonnet"), "route-slash.json")),
		false,
		"ambiguous slash pin must not write a result",
	);

	// An explicit provider disambiguates a slash model id that is not prefixed with it.
	writeAgentDelegationConfig(agentDir, {
		roles: { coder: { provider: "openrouter", model: "anthropic/claude-sonnet" } },
	});
	const explicit = run([...baseArgs, "--dry-run", "--out", scratchDir("route-slash-explicit-out")], env);
	assert.equal(explicit.status, 0, `explicit provider pin must stay deterministic:\n${explicit.stdout}\n${explicit.stderr}`);
	assert.match(explicit.stdout, /route=matched/);

	// A provider-prefixed model pin also depends on registry exact-id lookup, so it fails closed too.
	writeAgentDelegationConfig(agentDir, {
		roles: { coder: { provider: "openrouter", model: "openrouter/anthropic/claude-sonnet" } },
	});
	const prefixed = run([...baseArgs, "--dry-run", "--out", scratchDir("route-slash-prefixed-out")], env);
	assert.equal(prefixed.status, 1, `provider-prefixed slash pin must fail closed:\n${prefixed.stdout}\n${prefixed.stderr}`);
	assert.match(prefixed.stdout, /route=unknown/);
});

test("wave21 route: vanilla is unaffected and --dry-run exposes the safe offline route check", () => {
	const repo = cleanRepo();
	const tasksDir = scratchDir("route-dry-tasks");
	writeExternalTask(tasksDir, "route-dry", repo);
	const agentDir = scratchDir("route-dry-agent");
	writeAgentDelegationConfig(agentDir, {
		roles: { coder: { provider: "other-co", model: "other-model" } },
	});
	const env = { ...stubPiEnv(), PI_CODING_AGENT_DIR: agentDir };
	const before = readdirSync(agentDir).sort();
	const dryMismatch = run(
		[
			"--tasks-dir", tasksDir,
			"--state", "baseline",
			"--tasks", "route-dry",
			"--models", "parent-co/parent-model",
			"--dry-run",
			"--out", scratchDir("route-dry-out"),
		],
		env,
	);
	assert.equal(dryMismatch.status, 1, `mismatched dry-run route must fail closed:\n${dryMismatch.stdout}\n${dryMismatch.stderr}`);
	assert.match(dryMismatch.stdout, /route=mismatch/);
	assert.match(dryMismatch.stderr, /route-dry/);
	assert.match(dryMismatch.stderr, /worker-model-mismatch/);
	assert.deepEqual(readdirSync(agentDir).sort(), before, "dry-run route check must not write config");

	const dryVanilla = run(
		[
			"--tasks-dir", tasksDir,
			"--state", "baseline",
			"--tasks", "route-dry",
			"--models", "parent-co/parent-model",
			"--vanilla",
			"--dry-run",
			"--out", scratchDir("route-dry-vanilla-out"),
		],
		env,
	);
	assert.equal(dryVanilla.status, 0, dryVanilla.stderr);
	assert.match(dryVanilla.stdout, /route=unaffected/);

	const dryMatched = run(
		[
			"--tasks-dir", tasksDir,
			"--state", "baseline",
			"--tasks", "route-dry",
			"--models", "parent-co/parent-model",
			"--dry-run",
			"--out", scratchDir("route-dry-matched-out"),
		],
		{ ...env, PI_CODING_AGENT_DIR: scratchDir("route-dry-empty-agent") },
	);
	assert.equal(dryMatched.status, 0, dryMatched.stderr);
	assert.match(dryMatched.stdout, /route=matched/);
});

test("wave21 stop: wrong model on first/last cell retains result, usage/overrun and unrun cells, and persists terminal refusal across arms", () => {
	const repo = cleanRepo();
	const tasksDir = scratchDir("model-stop-tasks");
	const out = scratchDir("model-stop-out");
	writeExternalTask(tasksDir, "stop-1", repo);
	writeExternalTask(tasksDir, "stop-2", repo);
	const countFile = path.join(scratchDir("model-stop-count"), "count");
	const env = {
		...stubBinaryEnv(
			"pi",
			accountingStubBody({
				parentProvider: "parent-co",
				parentModel: "parent-model",
				workerProvider: "other-co",
				workerModel: "other-model",
				writeWorker: true,
			}).replace(
				'console.log(JSON.stringify({ type: "agent_start" }));',
				`require("node:fs").appendFileSync(${JSON.stringify(countFile)}, "x");\nconsole.log(JSON.stringify({ type: "agent_start" }));`,
			),
		),
		PI_CODING_AGENT_DIR: scratchDir("model-stop-agent"),
	};
	const spawnCount = () => (existsSync(countFile) ? readFileSync(countFile, "utf8").length : 0);
	const checkout = createTempCheckout();
	const record = baseAuthRecord({
		id: "model-stop-auth",
		tasksDir,
		resultsRoot: out,
		arms: ["current-warn", "candidate"],
		models: ["parent-co/parent-model"],
		tasks: ["stop-1", "stop-2"],
		maxCells: 4,
		softTargetTokens: 10000,
		perCellReservationTokens: 100,
	});
	writeAuthRecord(checkout.root, authMarkdown(record));
	const args = ["--tasks-dir", tasksDir, "--state", "baseline", "--models", "parent-co/parent-model", "--out", out];
	const first = runInCheckout(checkout, [...args, "--tasks", "stop-1,stop-2", "--arm", "current-warn"], env);
	assert.equal(first.status, 1, first.stderr || first.stdout);
	assert.equal(spawnCount(), 1, "wrong model on first cell must prevent the next cell");
	const firstPath = path.join(out, "baseline", encodeURIComponent("parent-co/parent-model"), "stop-1.json");
	const secondPath = path.join(out, "baseline", encodeURIComponent("parent-co/parent-model"), "stop-2.json");
	assert.equal(existsSync(firstPath), true, "mismatched cell result must be retained");
	assert.equal(existsSync(secondPath), false, "next cell must stay unrun");
	const firstRecord = JSON.parse(readFileSync(firstPath, "utf8"));
	assert.equal(firstRecord.budget.usageKnown, true);
	assert.equal(firstRecord.budget.tokens, 125);
	assert.equal(firstRecord.budget.cumulativeAfterTokens, 125);
	assert.equal(firstRecord.budget.overrun.flag, false);
	assert.equal(firstRecord.accounting.models.status, "mixed");
	const stop = JSON.parse(readFileSync(path.join(out, "baseline", "model-stop.json"), "utf8"));
	assert.equal(stop.kind, "model-stop");
	assert.equal(stop.reason, "worker-model-mismatch");
	assert.deepEqual(stop.unrunCells.map((cell) => cell.task), ["stop-2"]);
	assert.equal(stop.cell.task, "stop-1");
	const paths = authorizationLedgerPaths(checkout.root, "model-stop-auth");
	const ledger = JSON.parse(readFileSync(paths.ledgerPath, "utf8"));
	assert.equal(ledger.lastStop.kind, "model-stop");
	assert.ok(ledger.terminalStop && ledger.terminalStop.kind === "model-stop", "terminal model stop must be persisted");
	ledger.lastStop = { schemaVersion: 1, kind: "budget-stop", reason: "manual-overwrite" };
	writeFileSync(paths.ledgerPath, `${JSON.stringify(ledger, null, 2)}\n`);

	const second = runInCheckout(
		checkout,
		[
			"--tasks-dir", tasksDir,
			"--state", "other-state",
			"--models", "parent-co/parent-model",
			"--out", out,
			"--tasks", "stop-2",
			"--arm", "candidate",
		],
		env,
	);
	assert.equal(second.status, 1, second.stderr || second.stdout);
	assert.match(second.stderr, /model-stop-terminal|model-stop/i);
	assert.match(second.stderr, /worker-model-mismatch/);
	assert.ok(second.stderr.includes("stop-2"), second.stderr);
	assert.equal(spawnCount(), 1, "terminal model stop must persist across arm invocations even if lastStop was overwritten");
	assert.equal(existsSync(path.join(out, "other-state")), false, "terminal refusal must not write a new state");

	// A mismatch on the last/only cell still records the terminal stop with no unrun cells.
	const lastName = "model-stop-last";
	const lastOut = scratchDir("model-stop-last-out");
	const lastCheckout = createTempCheckout();
	writeAuthRecord(
		lastCheckout.root,
		authMarkdown(
			baseAuthRecord({
				id: lastName,
				tasksDir,
				resultsRoot: lastOut,
				arms: ["harness"],
				models: ["parent-co/parent-model"],
				tasks: ["stop-1"],
				maxCells: 1,
				softTargetTokens: 10000,
				perCellReservationTokens: 100,
			}),
		),
	);
	const last = runInCheckout(
		lastCheckout,
		["--tasks-dir", tasksDir, "--state", "last", "--models", "parent-co/parent-model", "--out", lastOut, "--tasks", "stop-1", "--arm", "harness"],
		env,
	);
	assert.equal(last.status, 1, last.stderr || last.stdout);
	assert.equal(existsSync(path.join(lastOut, "last", encodeURIComponent("parent-co/parent-model"), "stop-1.json")), true);
	const lastStop = JSON.parse(readFileSync(path.join(lastOut, "last", "model-stop.json"), "utf8"));
	assert.equal(lastStop.reason, "worker-model-mismatch");
	assert.deepEqual(lastStop.unrunCells, []);
	const lastLedger = JSON.parse(readFileSync(authorizationLedgerPaths(lastCheckout.root, lastName).ledgerPath, "utf8"));
	assert.ok(lastLedger.terminalStop && lastLedger.lastStop.kind === "model-stop");
});

test("wave21 stop: unverifiable captured identity stops without hiding the result", () => {
	const repo = cleanRepo();
	const tasksDir = scratchDir("model-unknown-tasks");
	const out = scratchDir("model-unknown-out");
	writeExternalTask(tasksDir, "unknown-1", repo);
	writeExternalTask(tasksDir, "unknown-2", repo);
	const countFile = path.join(scratchDir("model-unknown-count"), "count");
	const env = {
		...stubBinaryEnv(
			"pi",
			`const fs = require("node:fs");
const path = require("node:path");
const idx = process.argv.indexOf("--session-dir");
const sessionDir = idx !== -1 ? process.argv[idx + 1] : null;
if (sessionDir) {
  fs.mkdirSync(sessionDir, { recursive: true });
  fs.writeFileSync(path.join(sessionDir, "2026-01-01T00-00-00-000Z_unknown-parent.jsonl"), JSON.stringify({ type: "session", id: "unknown-parent" }) + "\\n");
}
fs.appendFileSync(${JSON.stringify(countFile)}, "x");
console.log(JSON.stringify({ type: "agent_start" }));
console.log(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "stub-ok" }], usage: { totalTokens: 42, cost: { total: 0.001 } } } }));
console.log(JSON.stringify({ type: "agent_settled", aborted: false }));`,
		),
		PI_CODING_AGENT_DIR: scratchDir("model-unknown-agent"),
	};
	// Custom stub emits no provider/model, so captured parent identity is unverifiable.
	const spawnCount = () => (existsSync(countFile) ? readFileSync(countFile, "utf8").length : 0);
	const checkout = createTempCheckout();
	writeAuthRecord(
		checkout.root,
		authMarkdown(
			baseAuthRecord({
				id: "model-unknown-auth",
				tasksDir,
				resultsRoot: out,
				arms: ["harness"],
				models: ["parent-co/parent-model"],
				tasks: ["unknown-1", "unknown-2"],
				maxCells: 2,
				softTargetTokens: 10000,
				perCellReservationTokens: 100,
			}),
		),
	);
	const res = runInCheckout(
		checkout,
		["--tasks-dir", tasksDir, "--state", "baseline", "--models", "parent-co/parent-model", "--out", out, "--tasks", "unknown-1,unknown-2", "--arm", "harness"],
		env,
	);
	assert.equal(res.status, 1, res.stderr || res.stdout);
	assert.equal(spawnCount(), 1, "unverifiable identity must stop before the next cell");
	assert.equal(existsSync(path.join(out, "baseline", encodeURIComponent("parent-co/parent-model"), "unknown-1.json")), true);
	assert.equal(existsSync(path.join(out, "baseline", encodeURIComponent("parent-co/parent-model"), "unknown-2.json")), false);
	const stop = JSON.parse(readFileSync(path.join(out, "baseline", "model-stop.json"), "utf8"));
	assert.equal(stop.reason, "model-parity-unknown");
	assert.ok(stop.details.mismatchFlags.includes("parent-model-missing"), JSON.stringify(stop.details));
	assert.deepEqual(stop.unrunCells.map((cell) => cell.task), ["unknown-2"]);
});

// --- wave21-05/wave21-06: recorded authorization preflight and truthful budget stops ---

test("wave21-05: paid runs fail closed without structured authorization and env/CLI stub claims do not bypass it", () => {
	const repo = cleanRepo();
	const tasksDir = scratchDir("auth-absent-tasks");
	const out = scratchDir("auth-absent-out");
	writeExternalTask(tasksDir, "auth-probe", repo);
	const marker = path.join(scratchDir("auth-absent-marker"), "spawned");
	const env = {
		...stubPiEnv(`require("node:fs").writeFileSync(${JSON.stringify(marker)}, "spawned");`),
		PI_OFFLINE: "1",
		PI_BENCH_STUB: "1",
		PI_BENCH_AUTHORIZATION: "approved",
	};
	const args = ["--tasks-dir", tasksDir, "--state", "baseline", "--tasks", "auth-probe", "--models", "model-a", "--out", out];

	// The checked-in wave1-09 ticket only has prose/old evidence, no structured block. Fresh checkout has no ticket.
	const actual = runInCheckout({ root: REPO_ROOT, cli: CLI }, args, env);
	assert.equal(actual.status, 1, "paid run without structured authorization must fail");
	assert.match(actual.stderr, /authorization-structured-evidence-missing/);
	assert.ok(actual.stderr.includes("auth-probe"), `stderr must name unrun cell:\n${actual.stderr}`);
	assert.equal(existsSync(marker), false, "stub runner must not be spawned");
	assert.equal(existsSync(path.join(out, "baseline", encodeURIComponent("model-a"), "auth-probe.json")), false);

	const missingCheckout = createTempCheckout();
	const missing = runInCheckout(missingCheckout, args, env);
	assert.equal(missing.status, 1);
	assert.match(missing.stderr, /authorization-record-missing/);
	assert.ok(missing.stderr.includes("auth-probe"), missing.stderr);
	assert.equal(existsSync(marker), false);

	// --list and --dry-run remain token-free and authorization-free.
	const listed = run(["--list"]);
	assert.equal(listed.status, 0, listed.stderr);
	const dry = run([...args, "--dry-run", "--repo", repo]);
	assert.equal(dry.status, 0, dry.stderr);
	assert.equal(existsSync(marker), false);
});

test("wave21-05: preflight rejects expired, incomplete, wrong-scope/arm/model/task, invalid-condition, and malformed records before any cell", () => {
	const repo = cleanRepo();
	const tasksDir = scratchDir("auth-reject-tasks");
	const out = scratchDir("auth-reject-out");
	writeExternalTask(tasksDir, "auth-task", repo);
	const marker = path.join(scratchDir("auth-reject-marker"), "spawned");
	const env = stubPiEnv(`require("node:fs").writeFileSync(${JSON.stringify(marker)}, "spawned");`);
	const checkout = createTempCheckout();
	const args = ["--tasks-dir", tasksDir, "--state", "baseline", "--tasks", "auth-task", "--models", "model-a", "--out", out];
	const makeRecord = (extra = {}) =>
		baseAuthRecord({
			id: "reject-auth",
			tasksDir,
			resultsRoot: out,
			arms: ["harness"],
			models: ["model-a"],
			tasks: ["auth-task"],
			maxCells: 1,
			softTargetTokens: 1000,
			perCellReservationTokens: 100,
			...extra,
		});

	const cases = [
		["expired", makeRecord({ expiresAt: new Date(Date.now() - 60_000).toISOString() }), /authorization-expired/],
		["incomplete", (() => { const r = makeRecord(); delete r.budget; return r; })(), /authorization-incomplete/],
		["wrong-scope", makeRecord({ resultsRoot: scratchDir("other-results") }), /authorization-scope-mismatch/],
		["wrong-arm", makeRecord({ arms: ["vanilla"] }), /authorization-arm-not-authorized/],
		["wrong-model", makeRecord({ models: ["model-b"] }), /authorization-model-not-authorized/],
		["wrong-task", makeRecord({ tasks: ["other-task"] }), /authorization-task-not-authorized/],
		["bad-condition", makeRecord({ conditions: { stopOnUnknownUsage: false } }), /authorization-conditions-invalid/],
	];

	for (const [label, record, reason] of cases) {
		rmSync(marker, { force: true });
		writeAuthRecord(checkout.root, authMarkdown(record));
		const res = runInCheckout(checkout, args, env);
		assert.equal(res.status, 1, `${label}: expected rejection\n${res.stderr}`);
		assert.match(res.stderr, reason, `${label}: ${res.stderr}`);
		assert.ok(res.stderr.includes("auth-task"), `${label}: stderr must include unrun cell: ${res.stderr}`);
		assert.equal(existsSync(marker), false, `${label}: runner must not be spawned`);
		assert.equal(existsSync(path.join(out, "baseline", encodeURIComponent("model-a"), "auth-task.json")), false, label);
	}

	for (const [label, markdown, reason] of [
		["no-block", "# wave1-09\n\nOnly prose, no structured block.\n", /authorization-structured-evidence-missing/],
		["invalid-json", "# wave1-09\n\n```json bench-authorization\n{not json\n```\n", /authorization-structured-evidence-invalid/],
		["multi-block", `${authMarkdown(makeRecord())}\n${authMarkdown(makeRecord({ id: "second-auth" }))}`, /authorization-structured-evidence-ambiguous/],
	]) {
		rmSync(marker, { force: true });
		writeAuthRecord(checkout.root, markdown);
		const res = runInCheckout(checkout, args, env);
		assert.equal(res.status, 1, `${label}: expected rejection\n${res.stderr}`);
		assert.match(res.stderr, reason, `${label}: ${res.stderr}`);
		assert.equal(existsSync(marker), false, `${label}: runner must not be spawned`);
	}
});

test("wave21-05: exhausted historical 150,000 pilot authorization refuses before starting any cell", () => {
	const repo = cleanRepo();
	const checkout = createTempCheckout();
	seedHistoricalPilotResults(checkout.root);
	const resultsRoot = path.join(checkout.root, "tools", "bench", "results");
	const tasksDir = path.join(checkout.root, "tools", "bench", "tasks");
	const record = baseAuthRecord({
		id: "pilot-exhausted-auth",
		recordedAt: "2026-12-28T19:44:57.000Z",
		expiresAt: "2099-01-01T00:00:00.000Z",
		tasksDir,
		resultsRoot,
		arms: ["vanilla", "current-warn", "candidate"],
		models: ["openai-codex/gpt-6.3-astra"],
		tasks: ["typo", "single-file-bug", "cross-file-change"],
		maxCells: 9,
		softTargetTokens: 150000,
		perCellReservationTokens: 1000,
	});
	writeAuthRecord(checkout.root, authMarkdown(record));
	const marker = path.join(scratchDir("pilot-exhausted-marker"), "spawned");
	const env = stubPiEnv(`require("node:fs").writeFileSync(${JSON.stringify(marker)}, "spawned");`);
	const res = runInCheckout(
		checkout,
		[
			"--state", "pilot-cross",
			"--tasks", "cross-file-change",
			"--models", "openai-codex/gpt-6.3-astra",
			"--arm", "current-warn",
			"--out", resultsRoot,
			"--repo", repo,
		],
		env,
	);
	assert.equal(res.status, 1, res.stderr || res.stdout);
	assert.match(res.stderr, /usage-unknown|budget-exhausted/);
	assert.ok(res.stderr.includes("cross-file-change"), res.stderr);
	assert.equal(existsSync(marker), false, "exhausted authorization must not start a cell");
	assert.equal(
		existsSync(path.join(resultsRoot, "pilot-cross", encodeURIComponent("openai-codex/gpt-6.3-astra"), "cross-file-change.json")),
		false,
		"no new result cell under exhausted authorization",
	);
	const stop = JSON.parse(readFileSync(path.join(resultsRoot, "pilot-cross", "budget-stop.json"), "utf8"));
	assert.equal(stop.reason, "usage-unknown");
	assert.ok(stop.details.observedLegacyTokens > 150000, `expected historical observed tokens in stop details: ${JSON.stringify(stop.details)}`);
	assert.deepEqual(stop.unrunCells.map((cell) => cell.task), ["cross-file-change"]);
});

test("wave21-05/wave21-06: cumulative usage persists across invocations; replay, --force, alternate state/out and maxCells cannot reset it", () => {
	const repo = cleanRepo();
	const tasksDir = scratchDir("cum-auth-tasks");
	const outA = scratchDir("cum-auth-out-a");
	const outB = scratchDir("cum-auth-out-b");
	writeExternalTask(tasksDir, "auth-1", repo);
	writeExternalTask(tasksDir, "auth-2", repo);
	const countFile = path.join(scratchDir("cum-auth-count"), "count");
	const env = stubPiEnv(`require("node:fs").appendFileSync(${JSON.stringify(countFile)}, "x");`);
	const spawnCount = () => (existsSync(countFile) ? readFileSync(countFile, "utf8").length : 0);
	const checkout = createTempCheckout();
	const baseRecord = baseAuthRecord({
		id: "cum-auth",
		tasksDir,
		resultsRoot: outA,
		arms: ["harness"],
		models: ["model-a"],
		tasks: ["auth-1", "auth-2"],
		maxCells: 2,
		softTargetTokens: 1000,
		perCellReservationTokens: 100,
	});
	writeAuthRecord(checkout.root, authMarkdown(baseRecord));
	const baseArgs = ["--tasks-dir", tasksDir, "--state", "baseline", "--models", "model-a", "--out", outA];

	const first = runInCheckout(checkout, [...baseArgs, "--tasks", "auth-1"], env);
	assert.equal(first.status, 0, first.stderr);
	const rec1 = JSON.parse(readFileSync(path.join(outA, "baseline", encodeURIComponent("model-a"), "auth-1.json"), "utf8"));
	assert.equal(rec1.budget.authorizationId, "cum-auth");
	assert.equal(rec1.budget.usageKnown, true);
	assert.equal(rec1.budget.tokens, 42);
	assert.equal(rec1.budget.cumulativeBeforeTokens, 0);
	assert.equal(rec1.budget.cumulativeAfterTokens, 42);
	assert.equal(rec1.budget.overrun.flag, false);
	assert.equal(rec1.budget.overrun.value, 0);

	const second = runInCheckout(checkout, [...baseArgs, "--tasks", "auth-2"], env);
	assert.equal(second.status, 0, second.stderr);
	const rec2 = JSON.parse(readFileSync(path.join(outA, "baseline", encodeURIComponent("model-a"), "auth-2.json"), "utf8"));
	assert.equal(rec2.budget.cumulativeBeforeTokens, 42);
	assert.equal(rec2.budget.cumulativeAfterTokens, 84);
	assert.equal(spawnCount(), 2);

	const replayForce = runInCheckout(checkout, [...baseArgs, "--tasks", "auth-1", "--force"], env);
	assert.equal(replayForce.status, 1, replayForce.stderr);
	assert.match(replayForce.stderr, /authorization-replay-not-authorized/);
	assert.equal(spawnCount(), 2, "--force must not replay a consumed cell");

	const replayState = runInCheckout(checkout, [...baseArgs, "--state", "other-state", "--tasks", "auth-1"], env);
	assert.equal(replayState.status, 1, replayState.stderr);
	assert.match(replayState.stderr, /authorization-replay-not-authorized/);
	assert.equal(spawnCount(), 2, "alternate state must not reset the ledger");

	const alternateOut = runInCheckout(checkout, ["--tasks-dir", tasksDir, "--state", "other-out", "--models", "model-a", "--out", outB, "--tasks", "auth-1"], env);
	assert.equal(alternateOut.status, 1, alternateOut.stderr);
	assert.match(alternateOut.stderr, /authorization-scope-mismatch/);
	assert.equal(spawnCount(), 2, "alternate out must not reset the budget");
	assert.equal(existsSync(path.join(outB, "other-out")), false);

	const outC = scratchDir("cum-auth-out-c");
	const limitedRecord = baseAuthRecord({
		id: "max-cells-auth",
		tasksDir,
		resultsRoot: outC,
		arms: ["harness"],
		models: ["model-a"],
		tasks: ["auth-1", "auth-2"],
		maxCells: 1,
		softTargetTokens: 1000,
		perCellReservationTokens: 100,
	});
	writeAuthRecord(checkout.root, authMarkdown(limitedRecord));
	const limited = runInCheckout(checkout, ["--tasks-dir", tasksDir, "--state", "baseline", "--models", "model-a", "--out", outC, "--tasks", "auth-1,auth-2"], env);
	assert.equal(limited.status, 1, limited.stderr);
	assert.match(limited.stderr, /authorization-cell-limit-exceeded/);
	assert.ok(limited.stderr.includes("auth-1") && limited.stderr.includes("auth-2"), limited.stderr);
	assert.equal(spawnCount(), 2, "over-limit plan must not start any cell");
});

test("wave21-06: reservation overflow refuses before start with recorded reason and unrun cells", () => {
	const repo = cleanRepo();
	const tasksDir = scratchDir("resv-auth-tasks");
	const out = scratchDir("resv-auth-out");
	writeExternalTask(tasksDir, "auth-1", repo);
	writeExternalTask(tasksDir, "auth-2", repo);
	const countFile = path.join(scratchDir("resv-auth-count"), "count");
	const env = stubPiEnv(`require("node:fs").appendFileSync(${JSON.stringify(countFile)}, "x");`);
	const checkout = createTempCheckout();
	writeAuthRecord(
		checkout.root,
		authMarkdown(
			baseAuthRecord({
				id: "resv-auth",
				tasksDir,
				resultsRoot: out,
				arms: ["harness"],
				models: ["model-a"],
				tasks: ["auth-1", "auth-2"],
				maxCells: 2,
				softTargetTokens: 20,
				perCellReservationTokens: 25,
			}),
		),
	);
	const res = runInCheckout(checkout, ["--tasks-dir", tasksDir, "--state", "baseline", "--models", "model-a", "--out", out, "--tasks", "auth-1,auth-2"], env);
	assert.equal(res.status, 1, res.stderr);
	assert.match(res.stderr, /reservation-exceeds-soft-target/);
	assert.ok(res.stderr.includes("auth-1") && res.stderr.includes("auth-2"), res.stderr);
	assert.equal(existsSync(countFile), false, "runner must not start when reservation cannot fit");
	const stopPath = path.join(out, "baseline", "budget-stop.json");
	assert.equal(existsSync(stopPath), true, "budget stop reason and unrun cells must be recorded");
	const stop = JSON.parse(readFileSync(stopPath, "utf8"));
	assert.equal(stop.reason, "reservation-exceeds-soft-target");
	assert.deepEqual(stop.unrunCells.map((cell) => cell.task).sort(), ["auth-1", "auth-2"]);
	assert.equal(stop.details.softTargetTokens, 20);
	assert.equal(stop.details.reservationTokens, 25);
});

test("wave21-06: in-flight soft-target overrun is recorded truthfully while additional cells are not started", () => {
	const repo = cleanRepo();
	const tasksDir = scratchDir("over-auth-tasks");
	const out = scratchDir("over-auth-out");
	writeExternalTask(tasksDir, "auth-1", repo);
	writeExternalTask(tasksDir, "auth-2", repo);
	const countFile = path.join(scratchDir("over-auth-count"), "count");
	const env = stubPiEnv(`require("node:fs").appendFileSync(${JSON.stringify(countFile)}, "x");`);
	const spawnCount = () => (existsSync(countFile) ? readFileSync(countFile, "utf8").length : 0);
	const checkout = createTempCheckout();
	const record = baseAuthRecord({
		id: "over-auth",
		tasksDir,
		resultsRoot: out,
		arms: ["harness"],
		models: ["model-a"],
		tasks: ["auth-1", "auth-2"],
		maxCells: 2,
		softTargetTokens: 20,
		perCellReservationTokens: 10,
	});
	writeAuthRecord(checkout.root, authMarkdown(record));
	const args = ["--tasks-dir", tasksDir, "--state", "baseline", "--models", "model-a", "--out", out, "--tasks", "auth-1,auth-2"];

	const res = runInCheckout(checkout, args, env);
	assert.equal(res.status, 1, res.stderr);
	assert.equal(spawnCount(), 1, "only the in-flight cell may start; no additional cell after the soft stop");
	const firstPath = path.join(out, "baseline", encodeURIComponent("model-a"), "auth-1.json");
	const secondPath = path.join(out, "baseline", encodeURIComponent("model-a"), "auth-2.json");
	assert.equal(existsSync(firstPath), true, "in-flight cell result must be recorded");
	assert.equal(existsSync(secondPath), false, "additional cell must stay unrun");
	const first = JSON.parse(readFileSync(firstPath, "utf8"));
	assert.equal(first.budget.usageKnown, true);
	assert.equal(first.budget.tokens, 42);
	assert.equal(first.budget.cumulativeAfterTokens, 42);
	assert.equal(first.budget.overrun.flag, true);
	assert.equal(first.budget.overrun.value, 22);
	assert.equal(first.budget.overrun.reason, "in-flight-soft-target-overrun");

	const stop = JSON.parse(readFileSync(path.join(out, "baseline", "budget-stop.json"), "utf8"));
	assert.match(stop.reason, /budget-exhausted|soft-target/);
	assert.deepEqual(stop.unrunCells.map((cell) => cell.task), ["auth-2"]);
	assert.equal(stop.details.knownTokens, 42);

	const postStop = runInCheckout(checkout, ["--tasks-dir", tasksDir, "--state", "baseline", "--models", "model-a", "--out", out, "--tasks", "auth-2"], env);
	assert.equal(postStop.status, 1, postStop.stderr);
	assert.match(postStop.stderr, /budget-exhausted|soft-target/);
	assert.equal(spawnCount(), 1, "post-stop invocation must not start another cell");
});

test("wave21-06: unknown usage is not zero and stops further starts; pending reservations and lost results fail closed", () => {
	const repo = cleanRepo();
	const tasksDir = scratchDir("unknown-auth-tasks");
	const out = scratchDir("unknown-auth-out");
	writeExternalTask(tasksDir, "auth-1", repo);
	writeExternalTask(tasksDir, "auth-2", repo);
	const agentDir = scratchDir("unknown-auth-agent");
	const env = {
		...stubBinaryEnv(
			"pi",
			accountingStubBody({
				parentProvider: "parent-co",
				parentModel: "parent-model",
				workerProvider: "parent-co",
				workerModel: "parent-model",
				writeWorker: true,
			}).replace("totalTokens: 25, ", ""),
		),
		PI_CODING_AGENT_DIR: agentDir,
	};
	const checkout = createTempCheckout();
	const record = baseAuthRecord({
		id: "unknown-auth",
		tasksDir,
		resultsRoot: out,
		arms: ["harness"],
		models: ["parent-co/parent-model"],
		tasks: ["auth-1", "auth-2"],
		maxCells: 2,
		softTargetTokens: 10000,
		perCellReservationTokens: 100,
	});
	writeAuthRecord(checkout.root, authMarkdown(record));
	const args = ["--tasks-dir", tasksDir, "--state", "baseline", "--models", "parent-co/parent-model", "--out", out];

	const res = runInCheckout(checkout, [...args, "--tasks", "auth-1,auth-2"], env);
	assert.equal(res.status, 1, res.stderr || res.stdout);
	const firstPath = path.join(out, "baseline", encodeURIComponent("parent-co/parent-model"), "auth-1.json");
	const secondPath = path.join(out, "baseline", encodeURIComponent("parent-co/parent-model"), "auth-2.json");
	assert.equal(existsSync(firstPath), true);
	assert.equal(existsSync(secondPath), false);
	const first = JSON.parse(readFileSync(firstPath, "utf8"));
	assert.equal(first.budget.usageKnown, false);
	assert.equal(first.budget.tokens, null, "unknown usage must not be reported as zero");
	assert.equal(first.budget.cumulativeAfterTokens, null);
	assert.equal(first.budget.overrun.flag, null);
	assert.equal(first.budget.overrun.value, null);
	assert.ok(first.budget.unknownReasons.length > 0);
	const stop = JSON.parse(readFileSync(path.join(out, "baseline", "budget-stop.json"), "utf8"));
	assert.equal(stop.reason, "usage-unknown");
	assert.deepEqual(stop.unrunCells.map((cell) => cell.task), ["auth-2"]);

	const retryUnknown = runInCheckout(checkout, [...args, "--tasks", "auth-2"], env);
	assert.equal(retryUnknown.status, 1, retryUnknown.stderr);
	assert.match(retryUnknown.stderr, /usage-unknown/);
	assert.equal(existsSync(secondPath), false, "unknown prior usage must refuse later starts");

	// Pending reservation and a concurrency lock both fail closed before spawning.
	const paths = authorizationLedgerPaths(checkout.root, "unknown-auth");
	const ledger = JSON.parse(readFileSync(paths.ledgerPath, "utf8"));
	ledger.pending = {
		cellKey: "pending-cell",
		state: "baseline",
		model: "parent-co/parent-model",
		task: "auth-2",
		arm: "harness",
		reservationTokens: 99950,
		startedAt: new Date().toISOString(),
		pid: 999999,
	};
	writeFileSync(paths.ledgerPath, `${JSON.stringify(ledger, null, 2)}\n`);
	const pendingRes = runInCheckout(checkout, [...args, "--tasks", "auth-2"], env);
	assert.equal(pendingRes.status, 1, pendingRes.stderr);
	assert.match(pendingRes.stderr, /pending-reservation-unresolved/);
	assert.equal(existsSync(secondPath), false);

	rmSync(paths.ledgerPath, { force: true });
	rmSync(paths.lockPath, { force: true });
	const lockFd = (() => {
		mkdirSync(paths.dir, { recursive: true });
		// Node's fs import lacks openSync; create the lock atomically via writeFileSync with wx flag.
		writeFileSync(paths.lockPath, "other-process", { flag: "wx" });
		return null;
	})();
	assert.equal(lockFd, null);
	const busy = runInCheckout(checkout, [...args, "--tasks", "auth-2"], env);
	assert.equal(busy.status, 1, busy.stderr);
	assert.match(busy.stderr, /authorization-busy/);
	assert.equal(existsSync(secondPath), false);
	rmSync(paths.lockPath, { force: true });
});

test("wave21-06: missing ledger with existing authorized results fails closed as lost accounting", () => {
	const repo = cleanRepo();
	const tasksDir = scratchDir("lost-ledger-tasks");
	const out = scratchDir("lost-ledger-out");
	writeExternalTask(tasksDir, "auth-1", repo);
	writeExternalTask(tasksDir, "auth-2", repo);
	const checkout = createTempCheckout();
	writeAuthRecord(
		checkout.root,
		authMarkdown(
			baseAuthRecord({
				id: "lost-ledger-auth",
				tasksDir,
				resultsRoot: out,
				arms: ["harness"],
				models: ["model-a"],
				tasks: ["auth-1", "auth-2"],
				maxCells: 2,
				softTargetTokens: 1000,
				perCellReservationTokens: 100,
			}),
		),
	);
	const env = stubPiEnv();
	const args = ["--tasks-dir", tasksDir, "--state", "baseline", "--models", "model-a", "--out", out];
	const first = runInCheckout(checkout, [...args, "--tasks", "auth-1"], env);
	assert.equal(first.status, 0, first.stderr);
	const paths = authorizationLedgerPaths(checkout.root, "lost-ledger-auth");
	rmSync(paths.ledgerPath, { force: true });
	const second = runInCheckout(checkout, [...args, "--tasks", "auth-2"], env);
	assert.equal(second.status, 1, second.stderr);
	assert.match(second.stderr, /ledger-missing-with-results/);
	assert.equal(existsSync(path.join(out, "baseline", encodeURIComponent("model-a"), "auth-2.json")), false);
});

test("wave21 review: --recheck is strictly offline, rejects missing results and --force with no spawn", () => {
	const repo = cleanRepo();
	const tasksDir = scratchDir("recheck-offline-tasks");
	const out = scratchDir("recheck-offline-out");
	writeExternalTask(tasksDir, "recheck-probe", repo);
	writeExternalTask(tasksDir, "recheck-missing", repo);
	const marker = path.join(scratchDir("recheck-offline-marker"), "spawned");
	const env = stubPiEnv(`require("node:fs").writeFileSync(${JSON.stringify(marker)}, "spawned");`);
	const checkout = createTempCheckout();
	const record = baseAuthRecord({
		id: "recheck-offline-auth",
		tasksDir,
		resultsRoot: out,
		arms: ["harness"],
		models: ["model-a"],
		tasks: ["recheck-probe", "recheck-missing"],
		maxCells: 10,
		softTargetTokens: 100000,
		perCellReservationTokens: 10,
	});
	writeAuthRecord(checkout.root, authMarkdown(record));
	const baseArgs = ["--tasks-dir", tasksDir, "--state", "baseline", "--models", "model-a", "--out", out];

	// Seed one real stored result (one spawn), then remove the marker.
	const seeded = runInCheckout(checkout, [...baseArgs, "--tasks", "recheck-probe"], env);
	assert.equal(seeded.status, 0, seeded.stderr);
	assert.equal(existsSync(marker), true, "seed run should have spawned once");
	rmSync(marker, { force: true });
	const storedPath = path.join(out, "baseline", encodeURIComponent("model-a"), "recheck-probe.json");
	const storedBefore = readFileSync(storedPath, "utf8");

	const forced = runInCheckout(checkout, [...baseArgs, "--tasks", "recheck-probe", "--recheck", "--force"], env);
	assert.equal(forced.status, 1, forced.stderr || forced.stdout);
	assert.match(forced.stderr, /recheck.*offline|recheck.*--force/i);
	assert.equal(existsSync(marker), false, "--recheck --force must not spawn the model runner");
	assert.equal(readFileSync(storedPath, "utf8"), storedBefore, "--recheck --force must not overwrite the stored cell");

	const missing = runInCheckout(checkout, [...baseArgs, "--tasks", "recheck-missing", "--recheck"], env);
	assert.equal(missing.status, 1, missing.stderr || missing.stdout);
	assert.match(missing.stderr, /recheck.*missing|no stored result|existing result/i);
	assert.ok(missing.stderr.includes("recheck-missing"), missing.stderr);
	assert.equal(existsSync(marker), false, "missing-file --recheck must fail closed without spawning");
	assert.equal(
		existsSync(path.join(out, "baseline", encodeURIComponent("model-a"), "recheck-missing.json")),
		false,
		"missing-file --recheck must not create a result cell",
	);

	// Existing-result recheck remains usable without any authorization record.
	const offlineCheckout = createTempCheckout({ keepResults: false });
	writeExternalTask(tasksDir, "recheck-probe", repo);
	const offlineOut = scratchDir("recheck-offline-unauth-out");
	const offlineTaskDir = scratchDir("recheck-offline-unauth-tasks");
	writeExternalTask(offlineTaskDir, "recheck-probe", repo);
	mkdirSync(path.join(offlineOut, "baseline", encodeURIComponent("model-a")), { recursive: true });
	writeFileSync(path.join(offlineOut, "baseline", encodeURIComponent("model-a"), "recheck-probe.json"), JSON.stringify({
		schemaVersion: 1,
		cell: { task: "recheck-probe", model: "model-a", state: "baseline" },
		runner: "pi",
		arm: "harness",
		answer: "stub-ok",
		metrics: {},
		check: { passed: false },
	}, null, 2));
	const offlineRecheck = runInCheckout(offlineCheckout, [
		"--tasks-dir", offlineTaskDir,
		"--state", "baseline",
		"--tasks", "recheck-probe",
		"--models", "model-a",
		"--out", offlineOut,
		"--recheck",
	], env);
	assert.equal(offlineRecheck.status, 0, offlineRecheck.stderr || offlineRecheck.stdout);
	assert.equal(existsSync(marker), false, "offline existing-result recheck must not spawn");
	const rechecked = JSON.parse(readFileSync(path.join(offlineOut, "baseline", encodeURIComponent("model-a"), "recheck-probe.json"), "utf8"));
	assert.equal(rechecked.check.passed, true);
});

test("wave21 review: freshly typed recordedAt after the exhausted pilot still counts historical pilot cells", () => {
	const repo = cleanRepo();
	const checkout = createTempCheckout();
	seedHistoricalPilotResults(checkout.root);
	const resultsRoot = path.join(checkout.root, "tools", "bench", "results");
	const tasksDir = path.join(checkout.root, "tools", "bench", "tasks");
	const record = baseAuthRecord({
		id: "pilot-fresh-recorded-at",
		recordedAt: "2026-12-29T00:00:00.000Z",
		expiresAt: "2099-01-01T00:00:00.000Z",
		tasksDir,
		resultsRoot,
		arms: ["vanilla", "current-warn", "candidate"],
		models: ["openai-codex/gpt-6.3-astra"],
		tasks: ["typo", "single-file-bug", "cross-file-change"],
		maxCells: 9,
		softTargetTokens: 150000,
		perCellReservationTokens: 1000,
	});
	writeAuthRecord(checkout.root, authMarkdown(record));
	const marker = path.join(scratchDir("pilot-fresh-marker"), "spawned");
	const env = stubPiEnv(`require("node:fs").writeFileSync(${JSON.stringify(marker)}, "spawned");`);
	const res = runInCheckout(
		checkout,
		[
			"--state", "pilot-cross",
			"--tasks", "cross-file-change",
			"--models", "openai-codex/gpt-6.3-astra",
			"--arm", "current-warn",
			"--out", resultsRoot,
			"--repo", repo,
		],
		env,
	);
	assert.equal(res.status, 1, res.stderr || res.stdout);
	assert.match(res.stderr, /usage-unknown|budget-exhausted/);
	assert.equal(existsSync(marker), false, "post-pilot recordedAt must not reset exhausted pilot history");
	const stop = JSON.parse(readFileSync(path.join(resultsRoot, "pilot-cross", "budget-stop.json"), "utf8"));
	assert.equal(stop.reason, "usage-unknown");
	assert.ok(stop.details.observedLegacyTokens > 150000, JSON.stringify(stop.details));
});

test("wave21 review: linked worktree shares authorization ledger/lock and sees root historical evidence", () => {
	// The main checkout has the exhausted pilot results; the linked worktree does not.
	const main = createTempCheckout();
	seedHistoricalPilotResults(main.root);
	const tasksDir = scratchDir("worktree-root-evidence-tasks");
	const repo = cleanRepo();
	writeExternalTask(tasksDir, "cross-file-change", repo);
	const record = baseAuthRecord({
		id: "worktree-root-evidence-auth",
		recordedAt: "2026-12-29T00:00:00.000Z",
		expiresAt: "2099-01-01T00:00:00.000Z",
		scope: { runner: "pi", tasksDir, resultsRoot: "tools/bench/results" },
		arms: ["vanilla", "current-warn", "candidate"],
		models: ["openai-codex/gpt-6.3-astra"],
		tasks: ["typo", "single-file-bug", "cross-file-change"],
		maxCells: 9,
		softTargetTokens: 150000,
		perCellReservationTokens: 1000,
	});
	const markdown = authMarkdown(record);
	writeAuthRecord(main.root, markdown);
	const wt = createLinkedWorktreeCheckout(main, { markdown });
	assert.equal(existsSync(path.join(wt.root, "tools", "bench", "results")), false, "worktree starts without copied pilot results");
	const marker = path.join(scratchDir("worktree-root-evidence-marker"), "spawned");
	const env = stubPiEnv(`require("node:fs").writeFileSync(${JSON.stringify(marker)}, "spawned");`);
	const res = runInCheckout(
		wt,
		[
			"--tasks-dir", tasksDir,
			"--state", "pilot-wt",
			"--tasks", "cross-file-change",
			"--models", "openai-codex/gpt-6.3-astra",
			"--arm", "current-warn",
			"--repo", repo,
		],
		env,
	);
	assert.equal(res.status, 1, res.stderr || res.stdout);
	assert.match(res.stderr, /usage-unknown|budget-exhausted/);
	assert.equal(existsSync(marker), false, "worktree must not replay an exhausted root pilot");
	const stop = JSON.parse(readFileSync(path.join(wt.root, "tools", "bench", "results", "pilot-wt", "budget-stop.json"), "utf8"));
	assert.equal(stop.reason, "usage-unknown");
	assert.ok(stop.details.observedLegacyTokens > 150000, JSON.stringify(stop.details));
});

test("wave21 review: linked worktree shares the authorization ledger/lock and cannot replay a consumed cell", () => {
	const main = createTempCheckout({ keepResults: false });
	const wt = createLinkedWorktreeCheckout(main);
	const repo = cleanRepo();
	const tasksDir = scratchDir("shared-ledger-tasks");
	writeExternalTask(tasksDir, "auth-probe", repo);
	writeExternalTask(tasksDir, "auth-probe-2", repo);
	const countFile = path.join(scratchDir("shared-ledger-count"), "count");
	const env = stubPiEnv(`require("node:fs").appendFileSync(${JSON.stringify(countFile)}, "x");`);
	const spawnCount = () => (existsSync(countFile) ? readFileSync(countFile, "utf8").length : 0);
	const record = baseAuthRecord({
		id: "shared-ledger-auth",
		scope: { runner: "pi", tasksDir, resultsRoot: "tools/bench/results" },
		arms: ["harness"],
		models: ["model-a"],
		tasks: ["auth-probe", "auth-probe-2"],
		maxCells: 2,
		softTargetTokens: 100000,
		perCellReservationTokens: 10,
	});
	const markdown = authMarkdown(record);
	writeAuthRecord(main.root, markdown);
	writeAuthRecord(wt.root, markdown);
	const args = ["--tasks-dir", tasksDir, "--state", "baseline", "--models", "model-a"];

	const first = runInCheckout(main, [...args, "--tasks", "auth-probe"], env);
	assert.equal(first.status, 0, first.stderr || first.stdout);
	assert.equal(spawnCount(), 1);
	const mainPaths = authorizationLedgerPaths(main.root, "shared-ledger-auth");
	const wtPaths = authorizationLedgerPaths(wt.root, "shared-ledger-auth");
	assert.equal(wtPaths.ledgerPath, mainPaths.ledgerPath, "worktrees must resolve the same shared ledger path");
	assert.equal(wtPaths.lockPath, mainPaths.lockPath, "worktrees must resolve the same shared lock path");
	assert.equal(existsSync(mainPaths.ledgerPath), true);

	const replay = runInCheckout(wt, [...args, "--tasks", "auth-probe"], env);
	assert.equal(replay.status, 1, replay.stderr || replay.stdout);
	assert.match(replay.stderr, /authorization-replay-not-authorized|lost-result/);
	assert.equal(spawnCount(), 1, "shared ledger must prevent replay from a linked worktree");
	assert.equal(
		existsSync(path.join(wt.root, "tools", "bench", "results", "baseline", encodeURIComponent("model-a"), "auth-probe.json")),
		false,
		"replayed worktree cell must not be written",
	);

	// A pending reservation written through the shared ledger blocks a worktree start.
	const ledger = JSON.parse(readFileSync(mainPaths.ledgerPath, "utf8"));
	ledger.pending = {
		cellKey: "pending-shared-cell",
		state: "baseline",
		model: "model-a",
		task: "auth-probe-2",
		arm: "harness",
		reservationTokens: 10,
		startedAt: new Date().toISOString(),
		pid: 999999,
	};
	writeFileSync(mainPaths.ledgerPath, `${JSON.stringify(ledger, null, 2)}\n`);
	const pending = runInCheckout(wt, [...args, "--tasks", "auth-probe-2"], env);
	assert.equal(pending.status, 1, pending.stderr || pending.stdout);
	assert.match(pending.stderr, /pending-reservation-unresolved/);
	assert.equal(spawnCount(), 1, "pending shared reservation must block worktree spawn");
});

test("wave21 review: secret-like tokens are redacted from every stored cell string, not only accounting", () => {
	const repo = cleanRepo();
	const tasksDir = scratchDir("secret-like-tasks");
	const out = scratchDir("secret-like-out");
	const answerSecret = "sk-answerSecret1234567890";
	const promptSecret = "sk-promptSecret1234567890";
	const stderrSecret = "Bearer stderrSecretToken123456";
	const checkSecret = "ghp_checkSecret1234567890";
	writeFileSync(
		path.join(tasksDir, "secret-like-probe.json"),
		JSON.stringify({
			id: "secret-like-probe",
			repo,
			timeoutMs: 10000,
			prompt: `Say stub-ok, echoing ${promptSecret}`,
			check: {
				command: `echo "check-token=${checkSecret}"`,
				expectExit: 0,
				expectAnswerContains: ["stub-ok"],
			},
		}, null, 2),
	);
	const env = stubPiEnv(`
		console.error(${JSON.stringify(stderrSecret)});
		console.log(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "stub-ok ${answerSecret}" }] } }));
	`);
	const res = run(
		[
			"--tasks-dir", tasksDir,
			"--state", "baseline",
			"--tasks", "secret-like-probe",
			"--models", "fast-model",
			"--out", out,
		],
		env,
	);
	assert.equal(res.status, 0, res.stderr || res.stdout);
	const serialized = readFileSync(path.join(out, "baseline", MODEL_DIR, "secret-like-probe.json"), "utf8");
	for (const secret of [answerSecret, promptSecret, "stderrSecretToken123456", checkSecret]) {
		assert.ok(!serialized.includes(secret), `cell record leaked secret-like string ${secret}:\n${serialized}`);
	}
	assert.ok(serialized.includes("[REDACTED]"), `cell record did not include redaction markers:\n${serialized}`);
	const record = JSON.parse(serialized);
	assert.ok(!record.answer.includes(answerSecret));
	assert.ok(!record.prompt.includes(promptSecret));
	assert.ok(!record.stderrTail.includes("stderrSecretToken123456"));
	assert.ok(!record.check.outputTail.includes(checkSecret));
});

// --- wave21 split-pilot workerModel and priorExperiment attribution ---

test("wave21 split: dry-run checks specified workerModel without auth; CLI workerModel never authorizes live", () => {
	const repo = cleanRepo();
	const tasksDir = scratchDir("split-dry-tasks");
	const out = scratchDir("split-dry-out");
	writeExternalTask(tasksDir, "split-dry", repo);
	const split = "opencode-go/deepseek-v4.1-flash";
	const agentDir = scratchDir("split-dry-agent");
	writeAgentDelegationConfig(agentDir, {
		roles: { coder: { provider: "opencode-go", model: "deepseek-v4.1-flash" } },
	});
	const env = {
		...stubPiEnv(),
		PI_CODING_AGENT_DIR: agentDir,
		PI_SUBAGENT_PROVIDER: "opencode-go",
		PI_SUBAGENT_MODEL: "deepseek-v4.1-flash",
	};
	const checkoutNoAuth = createTempCheckout();
	const dryArgs = [
		"--tasks-dir", tasksDir,
		"--state", "baseline",
		"--tasks", "split-dry",
		"--models", "openai-codex/gpt-6.3-astra",
		"--out", out,
		"--dry-run",
	];
	const matched = runInCheckout(checkoutNoAuth, [...dryArgs, "--worker-model", split], env);
	assert.equal(matched.status, 0, `dry-run split route must be checkable without auth:\n${matched.stdout}\n${matched.stderr}`);
	assert.match(matched.stdout, /route=matched/);
	assert.ok(matched.stdout.includes(`workerModel=${split}`), matched.stdout);

	const mismatched = runInCheckout(
		checkoutNoAuth,
		[...dryArgs, "--worker-model", "other-co/other-model"],
		env,
	);
	assert.equal(mismatched.status, 1, mismatched.stdout);
	assert.match(mismatched.stdout, /route=mismatch/);
	assert.match(mismatched.stderr, /worker-model-mismatch|route/i);

	const invalid = runInCheckout(
		checkoutNoAuth,
		["--state", "baseline", "--models", "openai-codex/gpt-6.3-astra", "--worker-model", "not-a-full-identity", "--dry-run"],
		env,
	);
	assert.equal(invalid.status, 1, invalid.stderr);
	assert.match(invalid.stderr, /invalid --worker-model/);

	const marker = path.join(scratchDir("split-dry-marker"), "spawned");
	const liveEnv = {
		...stubPiEnv(`require("node:fs").writeFileSync(${JSON.stringify(marker)}, "spawned");`),
		PI_CODING_AGENT_DIR: agentDir,
		PI_SUBAGENT_PROVIDER: "opencode-go",
		PI_SUBAGENT_MODEL: "deepseek-v4.1-flash",
	};
	const liveNoAuth = runInCheckout(
		checkoutNoAuth,
		[
			"--tasks-dir", tasksDir,
			"--state", "baseline",
			"--tasks", "split-dry",
			"--models", "openai-codex/gpt-6.3-astra",
			"--out", out,
			"--worker-model", split,
		],
		liveEnv,
	);
	assert.equal(liveNoAuth.status, 1, liveNoAuth.stderr);
	assert.match(liveNoAuth.stderr, /authorization-record-missing/);
	assert.equal(existsSync(marker), false);

	const checkoutAuth = createTempCheckout();
	writeAuthRecord(
		checkoutAuth.root,
		authMarkdown(
			baseAuthRecord({
				id: "split-cli-deny-auth",
				tasksDir,
				resultsRoot: out,
				arms: ["harness"],
				models: ["openai-codex/gpt-6.3-astra"],
				workerModel: split,
				tasks: ["split-dry"],
				maxCells: 1,
				softTargetTokens: 1000,
				perCellReservationTokens: 10,
			}),
		),
	);
	const liveWithFlag = runInCheckout(
		checkoutAuth,
		[
			"--tasks-dir", tasksDir,
			"--state", "baseline",
			"--tasks", "split-dry",
			"--models", "openai-codex/gpt-6.3-astra",
			"--out", out,
			"--worker-model", split,
		],
		liveEnv,
	);
	assert.equal(liveWithFlag.status, 1, liveWithFlag.stderr);
	assert.match(liveWithFlag.stderr, /worker-model.*dry-run|cannot authorize/i);
	assert.equal(existsSync(marker), false, "CLI --worker-model must never authorize or spawn live");

	rmSync(marker, { force: true });
	writeAuthRecord(
		checkoutAuth.root,
		authMarkdown(
			baseAuthRecord({
				id: "split-bad-record-auth",
				tasksDir,
				resultsRoot: out,
				arms: ["harness"],
				models: ["openai-codex/gpt-6.3-astra"],
				workerModel: "not-a-full-identity",
				tasks: ["split-dry"],
				maxCells: 1,
				softTargetTokens: 1000,
				perCellReservationTokens: 10,
			}),
		),
	);
	const badRecord = runInCheckout(
		checkoutAuth,
		[
			"--tasks-dir", tasksDir,
			"--state", "baseline",
			"--tasks", "split-dry",
			"--models", "openai-codex/gpt-6.3-astra",
			"--out", out,
		],
		liveEnv,
	);
	assert.equal(badRecord.status, 1, badRecord.stderr);
	assert.match(badRecord.stderr, /authorization-worker-model-invalid/);
	assert.equal(existsSync(marker), false, "invalid workerModel must not spawn live");
});

test("wave21 split: matched workerModel route passes, metadata stays truthful mixed, and same-model summary filters still exclude it", () => {
	const repo = cleanRepo();
	const tasksDir = scratchDir("split-run-tasks");
	const out = scratchDir("split-run-out");
	writeExternalTask(tasksDir, "split-probe", repo);
	const agentDir = scratchDir("split-run-agent");
	writeAgentDelegationConfig(agentDir, {
		roles: { coder: { provider: "opencode-go", model: "deepseek-v4.1-flash" } },
	});
	const model = "openai-codex/gpt-6.3-astra";
	const split = "opencode-go/deepseek-v4.1-flash";
	const env = {
		...stubBinaryEnv(
			"pi",
			accountingStubBody({
				parentProvider: "openai-codex",
				parentModel: "gpt-6.3-astra",
				workerProvider: "opencode-go",
				workerModel: "deepseek-v4.1-flash",
				writeWorker: true,
			}),
		),
		PI_CODING_AGENT_DIR: agentDir,
		PI_SUBAGENT_PROVIDER: "opencode-go",
		PI_SUBAGENT_MODEL: "deepseek-v4.1-flash",
	};
	const checkout = createTempCheckout();
	writeAuthRecord(
		checkout.root,
		authMarkdown(
			baseAuthRecord({
				id: "split-run-auth",
				tasksDir,
				resultsRoot: out,
				arms: ["harness"],
				models: [model],
				workerModel: split,
				tasks: ["split-probe"],
				maxCells: 1,
				softTargetTokens: 10000,
				perCellReservationTokens: 100,
			}),
		),
	);
	const res = runInCheckout(
		checkout,
		["--tasks-dir", tasksDir, "--state", "baseline", "--models", model, "--out", out, "--tasks", "split-probe", "--arm", "harness"],
		env,
	);
	assert.equal(res.status, 0, `${res.stderr}\n${res.stdout}`);
	const resultPath = path.join(out, "baseline", encodeURIComponent(model), "split-probe.json");
	assert.equal(existsSync(resultPath), true);
	assert.equal(existsSync(path.join(out, "baseline", "model-stop.json")), false);
	const record = JSON.parse(readFileSync(resultPath, "utf8"));
	assert.equal(record.accounting.models.status, "mixed");
	assert.equal(record.accounting.models.verified, false);
	assert.equal(record.accounting.models.sameModelVerified, false);
	assert.equal(record.accounting.models.parentIdentity, model);
	assert.deepEqual(record.accounting.models.workerIdentities, [split]);
	assert.ok(record.accounting.models.mismatchFlags.includes("worker-vs-parent-mismatch"));
	assert.ok(record.accounting.models.mismatchFlags.includes("protocol-vs-worker-mismatch"));

	// Same-model summary filters must keep excluding a legitimate split cell.
	const changedDir = path.join(out, "changed", encodeURIComponent(model));
	mkdirSync(changedDir, { recursive: true });
	cpSync(resultPath, path.join(changedDir, "split-probe.json"));
	const summaryOut = path.join(scratchDir("split-summary"), "compare.json");
	const summarizeCli = path.join(REPO_ROOT, "tools", "bench", "summarize.mjs");
	const summarized = spawnSync(
		process.execPath,
		[summarizeCli, "--compare", "baseline", "changed", "--results-dir", out, "--out", summaryOut],
		{ encoding: "utf8", env: ENV },
	);
	assert.equal(summarized.status, 0, `${summarized.stderr}\n${summarized.stdout}`);
	const report = JSON.parse(readFileSync(summaryOut, "utf8"));
	assert.equal(report.cells[0].sameModelVerified, false);
	assert.equal(report.cells[0].modelComparison.status, "mixed");
	assert.equal(report.cells[0].efficiencyComparable, false);
	assert.equal(report.cells[0].delta, null);
	assert.equal(report.summary.modelExcludedCells, 1);
});

test("wave21 split: pre-spawn route rejects parent/inherit pins when workerModel differs; post-cell verifies parent/each worker, allows zero workers and vanilla", () => {
	const repo = cleanRepo();
	const tasksDir = scratchDir("split-stop-tasks");
	writeExternalTask(tasksDir, "split-stop", repo);
	const model = "openai-codex/gpt-6.3-astra";
	const split = "opencode-go/deepseek-v4.1-flash";
	const checkout = createTempCheckout();
	const makeRecord = (id, out, { arms = ["harness"], workerModel = split } = {}) =>
		baseAuthRecord({
			id,
			tasksDir,
			resultsRoot: out,
			arms,
			models: [model],
			...(workerModel ? { workerModel } : {}),
			tasks: ["split-stop"],
			maxCells: 1,
			softTargetTokens: 10000,
			perCellReservationTokens: 100,
		});

	// Route preflight: inherit fails when expected worker differs from parent.
	const routeOut = scratchDir("split-route-out");
	const routeAgent = scratchDir("split-route-agent");
	writeAgentDelegationConfig(routeAgent, { roles: { coder: { inheritModel: true } } });
	const routeMarker = path.join(scratchDir("split-route-marker"), "spawned");
	writeAuthRecord(checkout.root, authMarkdown(makeRecord("split-route-auth", routeOut)));
	const routeRes = runInCheckout(
		checkout,
		["--tasks-dir", tasksDir, "--state", "baseline", "--models", model, "--out", routeOut, "--tasks", "split-stop"],
		{
			...stubPiEnv(`require("node:fs").writeFileSync(${JSON.stringify(routeMarker)}, "spawned");`),
			PI_CODING_AGENT_DIR: routeAgent,
		},
	);
	assert.equal(routeRes.status, 1, routeRes.stderr);
	assert.match(routeRes.stderr, /worker-model-mismatch/i);
	assert.equal(existsSync(routeMarker), false);

	const scenarios = [
		{
			name: "wrong-parent",
			parentProvider: "other-co",
			parentModel: "other-model",
			workerProvider: "opencode-go",
			workerModel: "deepseek-v4.1-flash",
			writeWorker: true,
			reason: /worker-model-mismatch/,
			stopReason: "worker-model-mismatch",
		},
		{
			name: "wrong-worker",
			parentProvider: "openai-codex",
			parentModel: "gpt-6.3-astra",
			workerProvider: "parent-co",
			workerModel: "parent-model",
			writeWorker: true,
			reason: /worker-model-mismatch/,
			stopReason: "worker-model-mismatch",
		},
		{
			name: "missing-worker",
			parentProvider: "openai-codex",
			parentModel: "gpt-6.3-astra",
			workerProvider: "opencode-go",
			workerModel: "deepseek-v4.1-flash",
			writeWorker: false,
			reason: /model-parity-unknown/,
			stopReason: "model-parity-unknown",
		},
	];
	for (const scenario of scenarios) {
		const out = scratchDir(`split-stop-${scenario.name}-out`);
		const agentDir = scratchDir(`split-stop-${scenario.name}-agent`);
		writeAuthRecord(checkout.root, authMarkdown(makeRecord(`split-stop-${scenario.name}`, out)));
		const env = {
			...stubBinaryEnv(
				"pi",
				accountingStubBody({
					parentProvider: scenario.parentProvider,
					parentModel: scenario.parentModel,
					workerProvider: scenario.workerProvider,
					workerModel: scenario.workerModel,
					writeWorker: scenario.writeWorker,
				}),
			),
			PI_CODING_AGENT_DIR: agentDir,
			PI_SUBAGENT_PROVIDER: "opencode-go",
			PI_SUBAGENT_MODEL: "deepseek-v4.1-flash",
		};
		const res = runInCheckout(
			checkout,
			["--tasks-dir", tasksDir, "--state", "baseline", "--models", model, "--out", out, "--tasks", "split-stop", "--arm", "harness"],
			env,
		);
		assert.equal(res.status, 1, `${scenario.name}: ${res.stderr || res.stdout}`);
		assert.match(res.stderr, scenario.reason, `${scenario.name}: ${res.stderr}`);
		const stop = JSON.parse(readFileSync(path.join(out, "baseline", "model-stop.json"), "utf8"));
		assert.equal(stop.reason, scenario.stopReason, scenario.name);
		assert.equal(stop.details.expectedParentModel, model, scenario.name);
		assert.equal(stop.details.expectedWorkerModel, split, scenario.name);
	}

	// Zero-worker harness cell is allowed even with a split workerModel configured.
	const zeroOut = scratchDir("split-zero-out");
	writeAuthRecord(checkout.root, authMarkdown(makeRecord("split-zero-auth", zeroOut)));
	const zeroRes = runInCheckout(
		checkout,
		["--tasks-dir", tasksDir, "--state", "baseline", "--models", model, "--out", zeroOut, "--tasks", "split-stop", "--arm", "harness"],
		{
			...stubPiEnv(),
			PI_CODING_AGENT_DIR: scratchDir("split-zero-agent"),
			PI_SUBAGENT_PROVIDER: "opencode-go",
			PI_SUBAGENT_MODEL: "deepseek-v4.1-flash",
		},
	);
	assert.equal(zeroRes.status, 0, `${zeroRes.stderr}\n${zeroRes.stdout}`);
	assert.equal(existsSync(path.join(zeroOut, "baseline", encodeURIComponent(model), "split-stop.json")), true);

	// Vanilla has no workers and is route-unaffected/post-cell-allowed even with split workerModel.
	const vanillaOut = scratchDir("split-vanilla-out");
	writeAuthRecord(checkout.root, authMarkdown(makeRecord("split-vanilla-auth", vanillaOut, { arms: ["vanilla"] })));
	const vanillaRes = runInCheckout(
		checkout,
		["--tasks-dir", tasksDir, "--state", "vanilla", "--models", model, "--out", vanillaOut, "--tasks", "split-stop", "--arm", "vanilla"],
		{ ...stubPiEnv(), PI_CODING_AGENT_DIR: scratchDir("split-vanilla-agent") },
	);
	assert.equal(vanillaRes.status, 0, `${vanillaRes.stderr}\n${vanillaRes.stdout}`);
	const vanillaRecord = JSON.parse(
		readFileSync(path.join(vanillaOut, "vanilla", encodeURIComponent(model), "split-stop.json"), "utf8"),
	);
	assert.equal(vanillaRecord.accounting.workers.length, 0);
	assert.equal(vanillaRecord.arm, "vanilla");
});

test("wave21 prior: exact priorExperiment cells are exempt from current replay/spend, recorded separately, and current replay still stops", () => {
	const repo = cleanRepo();
	const tasksDir = scratchDir("prior-attr-tasks");
	writeExternalTask(tasksDir, "typo", repo);
	const checkout = createTempCheckout();
	seedHistoricalPilotResults(checkout.root);
	const resultsRoot = path.join(checkout.root, "tools", "bench", "results");
	const model = "openai-codex/gpt-6.3-astra";
	const priorCells = priorHistoricalEntries(checkout.root);
	const record = baseAuthRecord({
		id: "prior-attr-auth",
		tasksDir,
		resultsRoot,
		arms: ["vanilla", "current-warn", "candidate"],
		models: [model],
		tasks: ["typo", "single-file-bug", "cross-file-change"],
		maxCells: 1,
		softTargetTokens: 1000,
		perCellReservationTokens: 10,
		priorExperiment: { id: "pilot-2026-12-28", cells: priorCells },
	});
	writeAuthRecord(checkout.root, authMarkdown(record));
	const marker = path.join(scratchDir("prior-attr-marker"), "spawned");
	const env = stubPiEnv(`require("node:fs").writeFileSync(${JSON.stringify(marker)}, "spawned");`);
	const args = ["--tasks-dir", tasksDir, "--state", "new-pilot", "--models", model, "--out", resultsRoot];
	const first = runInCheckout(checkout, [...args, "--tasks", "typo", "--arm", "current-warn"], env);
	assert.equal(first.status, 0, `${first.stderr}\n${first.stdout}`);
	assert.equal(existsSync(marker), true, "exact attributed prior cell must not block replay and current spend must fit soft target");
	const resultPath = path.join(resultsRoot, "new-pilot", encodeURIComponent(model), "typo.json");
	const result = JSON.parse(readFileSync(resultPath, "utf8"));
	assert.equal(result.budget.cumulativeBeforeTokens, 0, "prior experiment usage must not count as current spend");
	assert.ok(result.budget.tokens > 0);
	assert.equal(result.budget.authorizationId, "prior-attr-auth");

	const ledgerPath = authorizationLedgerPaths(checkout.root, "prior-attr-auth").ledgerPath;
	const ledger = JSON.parse(readFileSync(ledgerPath, "utf8"));
	assert.equal(ledger.priorUsage.id, "pilot-2026-12-28");
	assert.equal(ledger.priorUsage.totalTokens, 166156);
	assert.equal(ledger.priorUsage.cells.length, 5);
	assert.deepEqual(ledger.priorUsage.cells, priorCells);
	assert.equal(ledger.committed.length, 1);
	assert.equal(ledger.usedCells.length, 1);
	assert.deepEqual(priorHistoricalEntries(checkout.root), priorCells, "prior historical files must remain unchanged");

	const replay = runInCheckout(checkout, [...args, "--state", "new-pilot-2", "--tasks", "typo", "--arm", "current-warn"], env);
	assert.equal(replay.status, 1, replay.stderr);
	assert.match(replay.stderr, /authorization-replay-not-authorized/);
	assert.equal(existsSync(path.join(resultsRoot, "new-pilot-2")), false, "current committed cell replay must still stop");
});

test("wave21 prior: priorExperiment fails closed on digest/total/missing/path/duplicate/scope/attribution negatives", () => {
	const repo = cleanRepo();
	const tasksDir = scratchDir("prior-neg-tasks");
	writeExternalTask(tasksDir, "typo", repo);
	const checkout = createTempCheckout();
	seedHistoricalPilotResults(checkout.root);
	const resultsRoot = path.join(checkout.root, "tools", "bench", "results");
	const model = "openai-codex/gpt-6.3-astra";
	const entries = priorHistoricalEntries(checkout.root);
	const makeRecord = (id, cells) =>
		baseAuthRecord({
			id,
			tasksDir,
			resultsRoot,
			arms: ["vanilla", "current-warn", "candidate"],
			models: [model],
			tasks: ["typo", "single-file-bug", "cross-file-change"],
			maxCells: 1,
			softTargetTokens: 10000,
			perCellReservationTokens: 10,
			priorExperiment: { id: "prior-neg", cells },
		});
	const marker = path.join(scratchDir("prior-neg-marker"), "spawned");
	const env = stubPiEnv(`require("node:fs").writeFileSync(${JSON.stringify(marker)}, "spawned");`);
	const writeExtraCell = (rel, payload) => {
		const abs = path.join(resultsRoot, ...rel.split("/"));
		mkdirSync(path.dirname(abs), { recursive: true });
		writeFileSync(abs, `${JSON.stringify(payload, null, 2)}\n`);
		return {
			path: rel,
			sha256: crypto.createHash("sha256").update(readFileSync(abs)).digest("hex"),
			totalTokens: payload.metrics.tokens,
		};
	};
	const baseCell = (overrides = {}) => ({
		schemaVersion: 1,
		cell: { task: "typo", model, state: "extra" },
		protocol: { version: 1, model, arm: "current-warn", runner: "pi" },
		answer: "stub-ok",
		metrics: { tokens: 3692, toolCallCount: 0, errors: 0 },
		check: { passed: true },
		...overrides,
	});
	const modelDir = encodeURIComponent(model);

	const digestBad = structuredClone(entries);
	digestBad[0].sha256 = "0".repeat(64);
	const totalBad = structuredClone(entries);
	totalBad[0].totalTokens += 1;
	const duplicatePath = [...entries, entries[0]];
	const traversalCell = { path: "../outside.json", sha256: "0".repeat(64), totalTokens: 1 };
	const duplicateLogicalPath = `pilot-extra/${modelDir}/typo.json`;
	const duplicateLogical = writeExtraCell(duplicateLogicalPath, baseCell());
	const attributedCurrentPath = `neg-current-auth/${modelDir}/typo.json`;
	const attributedCurrent = writeExtraCell(
		attributedCurrentPath,
		baseCell({ budget: { authorizationId: "prior-neg-attributed-current" } }),
	);
	const attributedOtherPath = `neg-other-auth/${modelDir}/typo.json`;
	const attributedOther = writeExtraCell(
		attributedOtherPath,
		baseCell({ budget: { authorizationId: "some-other-auth" } }),
	);
	const scopePath = `neg-scope/${modelDir}/typo.json`;
	const scopeBad = writeExtraCell(
		scopePath,
		baseCell({ protocol: { version: 1, model, arm: "other-arm", runner: "pi" }, metrics: { tokens: 10 } }),
	);
	const zeroPath = `neg-zero/${modelDir}/single-file-bug.json`;
	const zeroBad = {
		...writeExtraCell(
			zeroPath,
			baseCell({
				cell: { task: "single-file-bug", model, state: "extra" },
				protocol: { version: 1, model, arm: "candidate", runner: "pi" },
				metrics: { tokens: 0 },
			}),
		),
		totalTokens: 1,
	};

	const cases = [
		["digest-mismatch", "prior-neg-digest", digestBad, /prior-experiment-digest-mismatch/],
		["total-mismatch", "prior-neg-total", totalBad, /prior-experiment-total-mismatch/],
		[
			"missing-file",
			"prior-neg-missing",
			[
				...entries,
				{ path: `pilot-vanilla/${modelDir}/missing.json`, sha256: "0".repeat(64), totalTokens: 1 },
			],
			/prior-experiment-cell-missing/,
		],
		["path-traversal", "prior-neg-path", [traversalCell], /authorization-prior-experiment-invalid/],
		["duplicate-path", "prior-neg-dup-path", duplicatePath, /authorization-prior-experiment-duplicate/],
		[
			"duplicate-logical-cell",
			"prior-neg-dup-cell",
			[entries.find((entry) => entry.path.includes("pilot-current-warn") && entry.path.endsWith("/typo.json")), duplicateLogical],
			/authorization-prior-experiment-duplicate/,
		],
		["current-auth-attributed", "prior-neg-attributed-current", [attributedCurrent], /prior-experiment-cell-attributed/],
		["other-auth-attributed", "prior-neg-attributed-other", [attributedOther], /prior-experiment-cell-attributed/],
		["out-of-scope", "prior-neg-scope", [scopeBad], /prior-experiment-scope-mismatch/],
		["nonpositive-total", "prior-neg-zero", [zeroBad], /prior-experiment-total-mismatch/],
	];
	for (const [label, id, cells, reason] of cases) {
		rmSync(marker, { force: true });
		writeAuthRecord(checkout.root, authMarkdown(makeRecord(id, cells)));
		const res = runInCheckout(
			checkout,
			["--tasks-dir", tasksDir, "--state", "neg", "--models", model, "--out", resultsRoot, "--tasks", "typo", "--arm", "current-warn"],
			env,
		);
		assert.equal(res.status, 1, `${label}: expected rejection\n${res.stderr}`);
		assert.match(res.stderr, reason, `${label}: ${res.stderr}`);
		assert.equal(existsSync(marker), false, `${label}: must not spawn`);
	}
});

test("wave21 prior: only exact attributed cells are exempt; other unattributed cells keep replay and budget stops", () => {
	const repo = cleanRepo();
	const tasksDir = scratchDir("prior-partial-tasks");
	writeExternalTask(tasksDir, "typo", repo);
	writeExternalTask(tasksDir, "cross-file-change", repo);
	const checkout = createTempCheckout();
	seedHistoricalPilotResults(checkout.root);
	const resultsRoot = path.join(checkout.root, "tools", "bench", "results");
	const model = "openai-codex/gpt-6.3-astra";
	const listed = priorHistoricalEntries(checkout.root).filter(
		(entry) => entry.path.includes("pilot-current-warn") && entry.path.endsWith("/typo.json"),
	);
	assert.equal(listed.length, 1);
	const makeRecord = (id) =>
		baseAuthRecord({
			id,
			tasksDir,
			resultsRoot,
			arms: ["vanilla", "current-warn", "candidate"],
			models: [model],
			tasks: ["typo", "single-file-bug", "cross-file-change"],
			maxCells: 10,
			softTargetTokens: 10000,
			perCellReservationTokens: 10,
			priorExperiment: { id: "prior-partial", cells: listed },
		});
	const marker = path.join(scratchDir("prior-partial-marker"), "spawned");
	const env = stubPiEnv(`require("node:fs").writeFileSync(${JSON.stringify(marker)}, "spawned");`);

	// Unlisted typo/vanilla historical cell still blocks replay of that logical cell.
	writeAuthRecord(checkout.root, authMarkdown(makeRecord("prior-partial-replay")));
	const replay = runInCheckout(
		checkout,
		["--tasks-dir", tasksDir, "--state", "partial-replay", "--models", model, "--out", resultsRoot, "--tasks", "typo", "--arm", "vanilla"],
		env,
	);
	assert.equal(replay.status, 1, replay.stderr);
	assert.match(replay.stderr, /authorization-replay-not-authorized/);
	assert.equal(existsSync(marker), false);

	// Unlisted historical cells still produce a budget/unknown-usage stop for a different cell.
	writeAuthRecord(checkout.root, authMarkdown(makeRecord("prior-partial-budget")));
	const budgetStop = runInCheckout(
		checkout,
		["--tasks-dir", tasksDir, "--state", "partial-budget", "--models", model, "--out", resultsRoot, "--tasks", "cross-file-change", "--arm", "current-warn"],
		env,
	);
	assert.equal(budgetStop.status, 1, budgetStop.stderr);
	assert.match(budgetStop.stderr, /usage-unknown/);
	assert.equal(existsSync(marker), false);
	const stop = JSON.parse(readFileSync(path.join(resultsRoot, "partial-budget", "budget-stop.json"), "utf8"));
	assert.equal(stop.reason, "usage-unknown");
	assert.equal(stop.details.priorUsage.id, "prior-partial");
	assert.equal(stop.details.priorUsage.totalTokens, 35319);
	assert.ok(stop.details.observedLegacyTokens > 0, "other unattributed cells must still be observed");
});


// --- fail-closed scoring: ungraded cells and runner failures are never wins ---

function writeRawTask(dir, id, value) {
	writeFileSync(path.join(dir, `${id}.json`), `${JSON.stringify({ id, ...value }, null, 2)}\n`);
}

function summarizeCli(resultsDir, ...args) {
	return spawnSync(
		process.execPath,
		[path.join(REPO_ROOT, "tools", "bench", "summarize.mjs"), ...args, "--results-dir", resultsDir],
		{ encoding: "utf8", env: ENV },
	);
}

test("fail-closed scoring: no-check cells are explicit unknown/not assessed in run, summarize, compare, and verified cost", () => {
	const repo = cleanRepo();
	const tasksDir = scratchDir("ungraded-tasks");
	const out = scratchDir("ungraded-out");
	writeRawTask(tasksDir, "ungraded-probe", {
		repo,
		timeoutMs: 10000,
		prompt: "Say stub-ok.",
	});

	const res = run(
		["--tasks-dir", tasksDir, "--state", "baseline", "--tasks", "ungraded-probe", "--models", "fast-model", "--out", out],
		stubPiEnv(),
	);
	assert.equal(res.status, 0, res.stderr || res.stdout);

	const recordPath = path.join(out, "baseline", MODEL_DIR, "ungraded-probe.json");
	const record = JSON.parse(readFileSync(recordPath, "utf8"));
	assert.equal(record.check.passed, null, "unassessed check must not claim pass");
	assert.equal(record.check.assessed, false);
	assert.equal(record.check.status, "not-assessed");
	assert.equal(record.overallPassed, null, "ungraded cell must not be accepted through a fallback");
	assert.equal(record.status, "unknown");
	assert.equal(record.runnerStatus, "completed");
	assert.ok(record.acceptanceReasons.includes("check-not-assessed"), JSON.stringify(record.acceptanceReasons));
	assert.match(res.stdout, /NOT ASSESSED/i);
	assert.doesNotMatch(res.stdout, /tok, pass\b/);

	const single = summarizeCli(out, "--state", "baseline");
	assert.equal(single.status, 0, single.stderr || single.stdout);
	const summary = JSON.parse(readFileSync(path.join(out, "baseline", "summary.json"), "utf8"));
	assert.equal(summary.cells[0].passed, null);
	assert.equal(summary.cells[0].status, "unknown");
	assert.equal(summary.cells[0].assessed, false);
	assert.match(single.stdout, /unknown \(not assessed\)/);
	assert.equal(summary.verifiedCost.acceptance.acceptedCells, 0);
	assert.equal(summary.verifiedCost.acceptance.notAssessedCells, 1);
	assert.ok(
		summary.verifiedCost.unknownCells.some((row) => row.task === "ungraded-probe" && row.assessed === false),
		JSON.stringify(summary.verifiedCost.unknownCells),
	);
	assert.equal(summary.verifiedCost.perAcceptedVerifiedChange.wallS.count, 0);
	assert.equal(summary.verifiedCost.perAcceptedVerifiedChange.wallS.median, null);

	const changedDir = path.join(out, "changed", MODEL_DIR);
	mkdirSync(changedDir, { recursive: true });
	const changedRecord = { ...record, cell: { ...record.cell, state: "changed" } };
	writeFileSync(path.join(changedDir, "ungraded-probe.json"), `${JSON.stringify(changedRecord, null, 2)}\n`);
	const compare = summarizeCli(out, "--compare", "baseline", "changed", "--out", path.join(out, "compare.json"));
	assert.equal(compare.status, 0, compare.stderr || compare.stdout);
	const report = JSON.parse(readFileSync(path.join(out, "compare.json"), "utf8"));
	assert.equal(report.cells[0].acceptance.baseline, null);
	assert.equal(report.cells[0].acceptance.changed, null);
	assert.equal(report.cells[0].efficiencyComparable, false);
	assert.equal(report.cells[0].delta, null);
	assert.equal(report.acceptance.baseline.acceptedCells, 0);
	assert.equal(report.acceptance.changed.acceptedCells, 0);
	assert.equal(report.verifiedCost.acceptance.acceptedCells, 0);
	assert.equal(report.verifiedCost.acceptance.notAssessedCells, 2);
});

test("fail-closed scoring: timeout, nonzero, signal, spawn error, and malformed capture cannot pass with a passing grader", () => {
	const repo = cleanRepo();
	const tasksDir = scratchDir("runner-failure-tasks");
	const out = scratchDir("runner-failure-out");
	const scenarios = [
		{ name: "runner-timeout", timeoutMs: 250, expectedStatus: "timeout", expectedRunner: "timeout", expectedExit: 0 },
		{ name: "runner-nonzero", timeoutMs: 10000, expectedStatus: "failed", expectedRunner: "nonzero-exit", expectedExit: 0 },
		{ name: "runner-signal", timeoutMs: 10000, expectedStatus: "failed", expectedRunner: "signal", expectedExit: 0 },
		{ name: "runner-malformed", timeoutMs: 10000, expectedStatus: "failed", expectedRunner: "malformed-capture", expectedExit: 1 },
		{ name: "runner-spawn", timeoutMs: 10000, expectedStatus: "failed", expectedRunner: "spawn-error", expectedExit: 1 },
	];
	for (const scenario of scenarios) {
		writeRawTask(tasksDir, scenario.name, {
			repo,
			timeoutMs: scenario.timeoutMs,
			prompt: "Say stub-ok.",
			check: { command: "true", expectExit: 0 },
		});
	}

	const envFor = (name) => {
		if (name === "runner-timeout") return stubPiEnv(`setInterval(() => {}, 1000);`);
		if (name === "runner-nonzero") return stubPiEnv(`process.exitCode = 1;`);
		if (name === "runner-signal") return stubPiEnv(`setTimeout(() => process.kill(process.pid, "SIGTERM"), 50);`);
		if (name === "runner-malformed") return stubPiEnv(`process.stdout.write("not-json-line\\n");`);
		if (name === "runner-spawn") {
			// A PATH with the utilities the runner/check needs but no `pi` at all:
			// spawning the runner fails with a real spawn error instead of falling
			// through to another host binary.
			const env = stubPiEnv();
			const minimal = scratchDir("spawn-minimal-bin");
			symlinkSync("/usr/bin/git", path.join(minimal, "git"));
			symlinkSync("/usr/bin/bash", path.join(minimal, "bash"));
			symlinkSync("/usr/bin/sh", path.join(minimal, "sh"));
			return { ...env, PATH: minimal };
		}
		throw new Error(`unknown scenario ${name}`);
	};

	for (const scenario of scenarios) {
		const res = run(
			[
				"--tasks-dir", tasksDir,
				"--state", "baseline",
				"--tasks", scenario.name,
				"--models", "fast-model",
				"--out", out,
			],
			envFor(scenario.name),
		);
		assert.equal(res.status, scenario.expectedExit, `${scenario.name}: ${res.stderr || res.stdout}`);
		if (scenario.expectedExit !== 0) {
			assert.match(res.stderr, /model-parity-unknown|model stop/i, "spawn failure still preserves the model stop guardrail");
		}
		const record = JSON.parse(readFileSync(path.join(out, "baseline", MODEL_DIR, `${scenario.name}.json`), "utf8"));
		assert.equal(record.check.passed, true, `${scenario.name}: raw independent grader outcome must be preserved`);
		assert.equal(record.check.assessed, true);
		assert.equal(record.overallPassed, false, `${scenario.name}: runner failure must not be accepted`);
		assert.equal(record.status, scenario.expectedStatus, `${scenario.name}`);
		assert.equal(record.runnerStatus, scenario.expectedRunner, `${scenario.name}: ${JSON.stringify({ runnerStatus: record.runnerStatus, spawnError: record.spawnError, exitCode: record.exitCode, signal: record.signal })}`);
		assert.ok(
			record.acceptanceReasons.includes(`runner-${scenario.expectedRunner}`),
			`${scenario.name}: ${JSON.stringify(record.acceptanceReasons)}`,
		);
		assert.doesNotMatch(res.stdout, /tok, pass\b/, `${scenario.name}: CLI must not report a win`);
	}
	const malformedRecord = JSON.parse(
		readFileSync(path.join(out, "baseline", MODEL_DIR, "runner-malformed.json"), "utf8"),
	);
	assert.ok(malformedRecord.parseError, "malformed capture must record its parse error");
	const timeoutRecord = JSON.parse(
		readFileSync(path.join(out, "baseline", MODEL_DIR, "runner-timeout.json"), "utf8"),
	);
	assert.equal(timeoutRecord.timedOut, true);

	const single = summarizeCli(out, "--state", "baseline");
	assert.equal(single.status, 0, single.stderr || single.stdout);
	const summary = JSON.parse(readFileSync(path.join(out, "baseline", "summary.json"), "utf8"));
	for (const scenario of scenarios) {
		const row = summary.cells.find((cell) => cell.task === scenario.name);
		assert.ok(row, `summary missing ${scenario.name}`);
		assert.equal(row.passed, false, `${scenario.name}: summary must not treat runner failure as pass`);
		assert.equal(row.checkPassed, true, `${scenario.name}: summary must keep raw check verdict`);
		assert.equal(row.status, scenario.expectedStatus);
		assert.equal(row.runnerStatus, scenario.expectedRunner);
	}
	const verified = summary.verifiedCost;
	assert.equal(verified.acceptance.acceptedCells, 0);
	assert.equal(verified.timeouts.length, 1);
	assert.equal(verified.timeouts[0].task, "runner-timeout");
	assert.equal(verified.failures.length, 4);
	assert.deepEqual(
		verified.failures.map((row) => row.runnerStatus).sort(),
		["malformed-capture", "nonzero-exit", "signal", "spawn-error"],
	);
	assert.equal(verified.perAcceptedVerifiedChange.wallS.count, 0);
});

test("fail-closed scoring: --recheck converts a legacy ungraded win into explicit not-assessed", () => {
	const repo = cleanRepo();
	const tasksDir = scratchDir("ungraded-recheck-tasks");
	const out = scratchDir("ungraded-recheck-out");
	writeRawTask(tasksDir, "ungraded-recheck", {
		repo,
		timeoutMs: 10000,
		prompt: "Say stub-ok.",
	});
	const resultDir = path.join(out, "baseline", MODEL_DIR);
	mkdirSync(resultDir, { recursive: true });
	writeFileSync(
		path.join(resultDir, "ungraded-recheck.json"),
		`${JSON.stringify({
			schemaVersion: 1,
			cell: { task: "ungraded-recheck", model: "fast-model", state: "baseline" },
			runner: "pi",
			arm: "harness",
			answer: "stub-ok",
			metrics: {},
			check: { passed: true, failures: [], command: null },
			overallPassed: true,
		}, null, 2)}\n`,
	);

	const res = run(
		[
			"--tasks-dir", tasksDir,
			"--state", "baseline",
			"--tasks", "ungraded-recheck",
			"--models", "fast-model",
			"--out", out,
			"--recheck",
		],
		stubPiEnv(),
	);
	assert.equal(res.status, 0, res.stderr || res.stdout);
	const record = JSON.parse(readFileSync(path.join(resultDir, "ungraded-recheck.json"), "utf8"));
	assert.equal(record.check.passed, null);
	assert.equal(record.check.assessed, false);
	assert.equal(record.check.status, "not-assessed");
	assert.equal(record.overallPassed, null);
	assert.equal(record.status, "unknown");
	assert.equal(record.runnerStatus, "completed");
	assert.ok(record.acceptanceReasons.includes("check-not-assessed"));
	assert.match(res.stdout, /recheck \(NOT ASSESSED/);
});

test("fail-closed scoring: failed runner/check metadata and recheck do not echo secrets", () => {
	const repo = cleanRepo();
	const tasksDir = scratchDir("score-secret-tasks");
	const out = scratchDir("score-secret-out");
	const secret = "score_secret_value_987654321";
	writeRawTask(tasksDir, "score-secret", {
		repo,
		timeoutMs: 10000,
		prompt: "Say stub-ok.",
		check: { command: `echo "check leak=${secret}" && exit 1`, expectExit: 0 },
	});
	const env = stubPiEnv(`
process.stderr.write("stderr leak=" + (process.env.MY_API_KEY || "") + "\\n");
process.exitCode = 1;
`);
	const args = [
		"--tasks-dir", tasksDir,
		"--state", "baseline",
		"--tasks", "score-secret",
		"--models", "fast-model",
		"--out", out,
		"--env", `MY_API_KEY=${secret}`,
	];
	const res = run(args, env);
	assert.equal(res.status, 0, res.stderr || res.stdout);
	const resultPath = path.join(out, "baseline", MODEL_DIR, "score-secret.json");
	const raw = readFileSync(resultPath, "utf8");
	assert.ok(!raw.includes(secret), `result echoed secret:\n${raw}`);
	assert.ok(!res.stdout.includes(secret), "CLI stdout echoed secret");
	assert.ok(!res.stderr.includes(secret), "CLI stderr echoed secret");
	const record = JSON.parse(raw);
	assert.equal(record.runnerStatus, "nonzero-exit");
	assert.equal(record.check.passed, false);
	assert.equal(record.overallPassed, false);
	assert.ok(record.check.outputTail.includes("[REDACTED]"));
	assert.ok(record.stderrTail.includes("[REDACTED]"));

	const recheck = run([...args, "--recheck"], env);
	assert.equal(recheck.status, 0, recheck.stderr || recheck.stdout);
	const recheckedRaw = readFileSync(resultPath, "utf8");
	assert.ok(!recheckedRaw.includes(secret), `recheck echoed secret:\n${recheckedRaw}`);
	assert.ok(!recheck.stdout.includes(secret), "recheck CLI stdout echoed secret");
	assert.ok(!recheck.stderr.includes(secret), "recheck CLI stderr echoed secret");
	const rechecked = JSON.parse(recheckedRaw);
	assert.equal(rechecked.runnerStatus, "nonzero-exit");
	assert.equal(rechecked.check.passed, false);
	assert.equal(rechecked.overallPassed, false);
});


// --- fail-closed scoring: explicit metadata cannot hide failure evidence ---

test("fail-closed scoring: explicit completed runnerStatus cannot hide timeout, signal, nonzero, spawn, or malformed capture", () => {
	for (const [fields, expected] of [
		[{ timedOut: true }, "timeout"],
		[{ signal: "SIGTERM" }, "signal"],
		[{ exitCode: 1 }, "nonzero-exit"],
		[{ spawnError: "ENOENT" }, "spawn-error"],
		[{ parseError: "invalid JSON" }, "malformed-capture"],
		[{ parseTruncated: true }, "malformed-capture"],
	]) {
		const record = { runnerStatus: "completed", overallPassed: true, check: { passed: true, assessed: true, status: "passed" }, ...fields };
		assert.equal(
			runnerStatusFromRecord(record),
			expected,
			`explicit completed must not hide ${JSON.stringify(fields)}`,
		);
		const acceptance = evaluateCellAcceptance(record);
		assert.equal(acceptance.accepted, false, JSON.stringify(fields));
		assert.notEqual(acceptance.passed, true, JSON.stringify(fields));
		assert.equal(acceptance.runnerStatus, expected);
	}
	assert.equal(classifyRunnerExecution({ exitCode: 0, signal: null, timedOut: false }), "completed");
});

test("fail-closed scoring: stale overallPassed true cannot override failed, unknown, or malformed status", () => {
	const baseCheck = { passed: true, assessed: true, status: "passed" };
	for (const [patch, expectedStatus] of [
		[{ status: "failed" }, "failed"],
		[{ status: "fail" }, "failed"],
		[{ status: "unknown" }, "unknown"],
		[{ check: { passed: true, assessed: true, status: "failed" } }, "failed"],
		[{ check: { passed: true, assessed: true, status: "unknown" } }, "unknown"],
		[{ status: "bogus" }, "unknown"],
		[{ overallPassed: "true" }, "unknown"],
		[{ check: { passed: "true" } }, "unknown"],
		[{ check: "passed" }, "unknown"],
		[{ blocked: "true" }, "unknown"],
		[{ runnerStatus: "bogus" }, "failed"],
	]) {
		const acceptance = evaluateCellAcceptance({ overallPassed: true, check: baseCheck, ...patch });
		assert.equal(acceptance.accepted, false, JSON.stringify(patch));
		assert.notEqual(acceptance.passed, true, JSON.stringify(patch));
		assert.equal(acceptance.status, expectedStatus, JSON.stringify(patch));
	}
	const accepted = evaluateCellAcceptance({ overallPassed: true, check: baseCheck });
	assert.equal(accepted.accepted, true);
	assert.equal(accepted.status, "accepted");
});

test("fail-closed scoring: stale overallPassed or accepted status cannot hide malformed or nested failed oracle metadata", () => {
	const baseCheck = { passed: true, assessed: true, status: "passed" };
	const malformedCases = [
		["overallPassed missing passed", { overallPassed: true, check: baseCheck, oracleCheck: { command: { passed: false } } }],
		["accepted status missing passed", { status: "accepted", check: baseCheck, oracleCheck: { command: { passed: true } } }],
		["accepted status empty oracle", { status: "accepted", overallPassed: true, check: baseCheck, oracleCheck: {} }],
		["non-boolean oracle passed", { status: "accepted", check: baseCheck, oracleCheck: { passed: "true", command: { passed: true } } }],
	];
	for (const [label, record] of malformedCases) {
		const acceptance = evaluateCellAcceptance(record);
		assert.equal(acceptance.accepted, false, label);
		assert.notEqual(acceptance.passed, true, label);
		assert.equal(acceptance.status, "unknown", label);
		assert.ok(acceptance.reasons.includes("malformed-oracle-check"), `${label}: ${JSON.stringify(acceptance.reasons)}`);
		assert.ok(acceptance.reasons.every((reason) => typeof reason === "string" && reason.length > 0), `${label}: ${JSON.stringify(acceptance.reasons)}`);
	}

	const nestedCases = [
		["overallPassed hides failed command", { overallPassed: true, check: baseCheck, oracleCheck: { passed: true, command: { passed: false }, quality: { passed: true } } }, "oracle-command-failed"],
		["accepted hides failed quality", { status: "accepted", overallPassed: true, check: baseCheck, oracleCheck: { passed: true, command: { passed: true }, quality: { passed: false } } }, "oracle-quality-failed"],
		["accepted hides failed aggregate and command", { status: "accepted", check: baseCheck, oracleCheck: { passed: false, command: { passed: false }, quality: null } }, "oracle-command-failed"],
	];
	for (const [label, record, expectedReason] of nestedCases) {
		const acceptance = evaluateCellAcceptance(record);
		assert.equal(acceptance.accepted, false, label);
		assert.notEqual(acceptance.passed, true, label);
		assert.equal(acceptance.status, "failed", label);
		assert.ok(acceptance.reasons.includes("oracle-failed"), `${label}: ${JSON.stringify(acceptance.reasons)}`);
		assert.ok(acceptance.reasons.includes(expectedReason), `${label}: ${JSON.stringify(acceptance.reasons)}`);
		assert.ok(acceptance.reasons.every((reason) => typeof reason === "string" && reason.length > 0), `${label}: ${JSON.stringify(acceptance.reasons)}`);
	}

	// Legacy healthy records, including explicit wins without per-field status, stay accepted.
	for (const [label, record] of [
		["legacy overallPassed", { overallPassed: true, check: { passed: true } }],
		["legacy accepted status", { status: "accepted", check: { passed: true } }],
		["healthy oracle", { overallPassed: true, check: baseCheck, oracleCheck: { passed: true, command: { passed: true }, quality: { passed: true } } }],
	]) {
		const acceptance = evaluateCellAcceptance(record);
		assert.equal(acceptance.accepted, true, label);
		assert.equal(acceptance.passed, true, label);
		assert.equal(acceptance.status, "accepted", label);
		assert.ok(acceptance.reasons.every((reason) => typeof reason === "string" && reason.length > 0), `${label}: ${JSON.stringify(acceptance.reasons)}`);
	}
});

test("fail-closed scoring: accepted cell status cannot hide contrary check status or conflicting outcomes", () => {
	for (const [checkStatus, expectedStatus] of [
		["failed", "failed"],
		["fail", "failed"],
		["blocked", "blocked"],
		["timeout", "timeout"],
		["timed-out", "timeout"],
		["unknown", "unknown"],
	]) {
		for (const passed of [true, undefined]) {
			const check = passed === undefined ? { status: checkStatus } : { passed, status: checkStatus };
			const label = `accepted hides check.status ${checkStatus} passed=${String(passed)}`;
			const acceptance = evaluateCellAcceptance({ status: "accepted", overallPassed: true, check });
			assert.equal(acceptance.accepted, false, label);
			assert.notEqual(acceptance.passed, true, label);
			assert.equal(acceptance.status, expectedStatus, label);
			assert.ok(acceptance.reasons.every((reason) => typeof reason === "string" && reason.length > 0), `${label}: ${JSON.stringify(acceptance.reasons)}`);
		}
	}

	for (const [label, record] of [
		["passed status conflicts with passed false", { status: "accepted", overallPassed: true, check: { passed: false, status: "passed" } }],
		["accepted check status conflicts with passed false", { status: "accepted", check: { passed: false, status: "accepted" } }],
		["overallPassed false conflicts with accepted status", { status: "accepted", overallPassed: false, check: { passed: true, status: "passed" } }],
		["oracle failure conflicts with accepted status", { status: "accepted", check: { passed: true, status: "passed" }, oracleCheck: { passed: false } }],
	]) {
		const acceptance = evaluateCellAcceptance(record);
		assert.equal(acceptance.accepted, false, label);
		assert.notEqual(acceptance.passed, true, label);
		assert.equal(acceptance.status, "failed", label);
		assert.ok(acceptance.reasons.every((reason) => typeof reason === "string" && reason.length > 0), `${label}: ${JSON.stringify(acceptance.reasons)}`);
	}

	const healthy = evaluateCellAcceptance({ status: "accepted", overallPassed: true, check: { passed: true, status: "passed" } });
	assert.equal(healthy.accepted, true);
	assert.equal(healthy.passed, true);
	assert.equal(healthy.status, "accepted");
});

test("fail-closed scoring: stale/malformed statuses stay non-wins in summarize and verified cost", () => {
	const resultsDir = scratchDir("stale-status-results");
	const dir = path.join(resultsDir, "baseline", MODEL_DIR);
	mkdirSync(dir, { recursive: true });
	const hostLoad = { before: { cpuCount: 2, loadavg1: 0.4, procLoadavg: "0.40 0.40 0.40 1/100 1" }, after: { cpuCount: 2, loadavg1: 0.4, procLoadavg: "0.40 0.40 0.40 1/100 1" } };
	const protocol = {
		version: 1,
		category: "single-file-bug",
		model: "fast-model",
		arm: "harness",
		runner: "pi",
		snapshot: { treeHash: "a".repeat(40), clean: true },
		promptSha256: "b".repeat(64),
		checkSha256: "c".repeat(64),
		permissions: { runner: "pi", arm: "harness", isolatedWorktree: true, worktree: true, approval: "--approve", allowDirty: false, envOverrideKeys: [] },
		hostLoad,
	};
	const mk = (task, patch) => ({
		schemaVersion: 1,
		cell: { task, model: "fast-model", state: "baseline" },
		arm: "harness",
		runner: "pi",
		startedAt: "2026-12-30T00:00:00Z",
		wallMs: 1000,
		repoState: { head: "a".repeat(40), dirty: false },
		host: hostLoad,
		protocol,
		metrics: { toolCallCount: 1, longestToolMs: 10, tokens: 100, cost: 0.01, errors: 0, humanInterventions: 0, rework: 0, orchestration: { subagentSpawns: 0 } },
		overallPassed: true,
		check: { passed: true, assessed: true, status: "passed" },
		...patch,
	});
	const cells = [
		["stale-failed", { status: "failed" }],
		["stale-unknown", { status: "unknown" }],
		["stale-check-unknown", { check: { passed: true, assessed: true, status: "unknown" } }],
		["malformed-overall", { overallPassed: "true" }],
		["malformed-check", { check: { passed: "true" } }],
		["malformed-runner", { runnerStatus: "bogus" }],
		["hidden-nonzero", { runnerStatus: "completed", exitCode: 1 }],
	];
	for (const [task, patch] of cells) {
		writeFileSync(path.join(dir, `${task}.json`), `${JSON.stringify(mk(task, patch), null, 2)}\n`);
	}
	const single = summarizeCli(resultsDir, "--state", "baseline");
	assert.equal(single.status, 0, single.stderr || single.stdout);
	const summary = JSON.parse(readFileSync(path.join(resultsDir, "baseline", "summary.json"), "utf8"));
	for (const [task] of cells) {
		const row = summary.cells.find((cell) => cell.task === task);
		assert.ok(row, `summary missing ${task}`);
		assert.notEqual(row.passed, true, `${task} must not be a win`);
	}
	const verified = summary.verifiedCost;
	assert.equal(verified.acceptance.acceptedCells, 0);
	assert.equal(verified.acceptance.acceptedVerifiedCells, 0);
	assert.equal(verified.perAcceptedVerifiedChange.wallS.count, 0);
	assert.equal(verified.efficiency ?? null, null);
	const statuses = Object.fromEntries(verified.cells.map((cell) => [cell.task, cell.status]));
	assert.equal(statuses["stale-failed"], "failed");
	assert.equal(statuses["stale-unknown"], "unknown");
	assert.equal(statuses["stale-check-unknown"], "unknown");
	assert.equal(statuses["malformed-overall"], "unknown");
	assert.equal(statuses["malformed-check"], "unknown");
	assert.equal(statuses["malformed-runner"], "failed");
	assert.equal(statuses["hidden-nonzero"], "failed");
	assert.ok(verified.failures.some((row) => row.task === "hidden-nonzero" && row.runnerStatus === "nonzero-exit"));
	assert.ok(verified.unknownCells.some((row) => row.task === "stale-unknown"));

	const changedDir = path.join(resultsDir, "changed", MODEL_DIR);
	mkdirSync(changedDir, { recursive: true });
	for (const [task, patch] of cells) {
		const record = mk(task, patch);
		record.cell = { ...record.cell, state: "changed" };
		writeFileSync(path.join(changedDir, `${task}.json`), `${JSON.stringify(record, null, 2)}\n`);
	}
	const compare = summarizeCli(resultsDir, "--compare", "baseline", "changed", "--out", path.join(resultsDir, "compare.json"));
	assert.equal(compare.status, 0, compare.stderr || compare.stdout);
	const report = JSON.parse(readFileSync(path.join(resultsDir, "compare.json"), "utf8"));
	assert.equal(report.acceptance.baseline.acceptedCells, 0);
	assert.equal(report.acceptance.changed.acceptedCells, 0);
	assert.equal(report.verifiedCost.acceptance.acceptedCells, 0);
	assert.ok(report.cells.every((row) => row.efficiencyComparable === false && row.delta === null));
});

test("fail-closed scoring: --recheck preserves stale failed/unknown status over passing metadata", () => {
	const repo = cleanRepo();
	const tasksDir = scratchDir("stale-recheck-tasks");
	const out = scratchDir("stale-recheck-out");
	writeRawTask(tasksDir, "stale-recheck-failed", {
		repo,
		timeoutMs: 10000,
		prompt: "Say stub-ok.",
		check: { command: "true", expectExit: 0 },
	});
	writeRawTask(tasksDir, "stale-recheck-unknown", {
		repo,
		timeoutMs: 10000,
		prompt: "Say stub-ok.",
		check: { command: "true", expectExit: 0 },
	});
	const dir = path.join(out, "baseline", MODEL_DIR);
	mkdirSync(dir, { recursive: true });
	const base = (task, status) => ({
		schemaVersion: 1,
		cell: { task, model: "fast-model", state: "baseline" },
		runner: "pi",
		arm: "harness",
		answer: "stub-ok",
		runnerStatus: "completed",
		status,
		overallPassed: true,
		metrics: {},
		check: { passed: true, assessed: true, status: "passed", failures: [], command: null },
	});
	writeFileSync(path.join(dir, "stale-recheck-failed.json"), `${JSON.stringify(base("stale-recheck-failed", "failed"))}\n`);
	writeFileSync(path.join(dir, "stale-recheck-unknown.json"), `${JSON.stringify(base("stale-recheck-unknown", "unknown"))}\n`);

	const res = run(
		["--tasks-dir", tasksDir, "--state", "baseline", "--tasks", "stale-recheck-failed,stale-recheck-unknown", "--models", "fast-model", "--out", out, "--recheck"],
		stubPiEnv(),
	);
	assert.equal(res.status, 0, res.stderr || res.stdout);
	const failed = JSON.parse(readFileSync(path.join(dir, "stale-recheck-failed.json"), "utf8"));
	assert.equal(failed.status, "failed");
	assert.equal(failed.overallPassed, false);
	const unknown = JSON.parse(readFileSync(path.join(dir, "stale-recheck-unknown.json"), "utf8"));
	assert.equal(unknown.status, "unknown");
	assert.equal(unknown.overallPassed, null);
	assert.doesNotMatch(res.stdout, /recheck \(pass\b/);
});


// --- Grok inline review integration: flag/auth boundaries, restart reconciliation, fail-closed stops ---

function sha256Text(value) {
	return crypto.createHash("sha256").update(value).digest("hex");
}

function installFakeIsolation(checkout, { modelScriptPath = null } = {}) {
	const code = modelScriptPath
		? `import fs from "node:fs";
import path from "node:path";
export async function assertIsolationAvailable() { return true; }
export function prepareIsolation({ cwd, sessionDir, env }) {
  const parent = path.dirname(sessionDir);
  fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
  const agentDir = fs.mkdtempSync(path.join(parent, ".fake-workers-"));
  fs.chmodSync(agentDir, 0o700);
  return {
    agentDir,
    model(rawArgs) {
      return { command: process.execPath, argv: [${JSON.stringify(modelScriptPath)}, ...rawArgs], env: { ...env, PI_FAKE_CWD: cwd } };
    },
    check(command) {
      return { command: "/usr/bin/bash", argv: ["--noprofile", "--norc", "-c", command], env: { PATH: process.env.PATH ?? "/usr/bin:/bin", TMPDIR: process.env.TMPDIR ?? "/tmp", LANG: "C.UTF-8" } };
    },
    cleanup() {},
  };
}
`
		: `export async function assertIsolationAvailable() { return true; }
export function prepareIsolation() { throw new Error("unexpected isolation call in test"); }
`;
	writeFileSync(path.join(checkout.root, "tools", "bench", "lib", "isolation.mjs"), code);
}

function writeFakeModelScript(dir, markerFile) {
	const scriptPath = path.join(dir, "fake-pi.mjs");
	writeFileSync(
		scriptPath,
		`import fs from "node:fs";
import path from "node:path";
const args = process.argv.slice(2);
const sidx = args.indexOf("--session-dir");
const sessionDir = sidx !== -1 ? args[sidx + 1] : null;
const midx = args.indexOf("--model");
const rawModel = midx !== -1 ? args[midx + 1] : "fast-model";
const slash = rawModel.indexOf("/");
const provider = slash > 0 ? rawModel.slice(0, slash) : "stub";
const modelId = slash > 0 ? rawModel.slice(slash + 1) : rawModel;
fs.appendFileSync(${JSON.stringify(markerFile)}, "x");
if (sessionDir) {
  fs.mkdirSync(sessionDir, { recursive: true });
  const existing = fs.readdirSync(sessionDir).filter((name) => name.endsWith(".jsonl") && name !== "stream.jsonl");
  if (existing.length === 0) {
    const parentId = "stub-parent-1";
    fs.writeFileSync(
      path.join(sessionDir, "2026-01-01T00-00-00-000Z_" + parentId + ".jsonl"),
      [
        JSON.stringify({ type: "session", id: parentId }),
        JSON.stringify({ type: "model_change", id: "stub-mc-1", provider, modelId }),
        JSON.stringify({ type: "message", id: "stub-assistant-1", message: { role: "assistant", provider, model: modelId, content: [], usage: { input: 40, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 42, cost: { total: 0.001 } } } }),
      ].join("\\n") + "\\n",
    );
  }
}
console.log(JSON.stringify({ type: "agent_start" }));
console.log(JSON.stringify({ type: "message_end", message: { role: "assistant", provider, model: modelId, content: [{ type: "text", text: "stub-ok" }], usage: { totalTokens: 42, cost: { total: 0.001 } } } }));
console.log(JSON.stringify({ type: "turn_end", message: { role: "assistant" }, toolResults: [] }));
console.log(JSON.stringify({ type: "agent_settled", aborted: false }));
`,
	);
	return scriptPath;
}

function simplifySupplementalTask(checkout, id) {
	const file = path.join(checkout.root, "tools", "bench", "supplemental", "tasks", `${id}.json`);
	const task = JSON.parse(readFileSync(file, "utf8"));
	task.prompt = "Say stub-ok.";
	task.check = { command: "true", expectExit: 0 };
	writeFileSync(file, `${JSON.stringify(task, null, 2)}\n`);
}

function writeStubInlineReview(checkout, body) {
	writeFileSync(path.join(checkout.root, "tools", "bench", "lib", "inline-review.mjs"), body);
}

function makeReviewableCellRecord(workspace, { task, model = "fast-model", state = "grok-resume", arm = "vanilla", authorizationId = "grok-resume-auth" }) {
	const digest = candidateDigest(workspace);
	const prompt = "Say stub-ok.";
	const checkMaterial = { expectAnswerContains: [], command: "true", expectContains: [], expectExit: 0 };
	return {
		schemaVersion: 1,
		cell: { task, model, state },
		runner: "pi",
		arm,
		repo: workspace,
		repoConfigured: task,
		repoOverride: null,
		repoState: { isGit: true, head: "1".repeat(40), dirty: false, dirtyAllowed: false },
		isolatedWorktree: true,
		worktreeBaseRef: "HEAD",
		worktreeHead: "c".repeat(40),
		prompt,
		protocol: {
			version: 1,
			isolation: "bwrap-v1",
			category: null,
			model,
			arm,
			runner: "pi",
			guidance: arm === "vanilla" ? "none" : "warn",
			candidate: false,
			revision: { commit: "a".repeat(40), treeHash: "b".repeat(40), dirty: true },
			snapshot: {
				fixture: task,
				commit: "c".repeat(40),
				treeHash: "d".repeat(40),
				clean: true,
				expectedTreeHash: "d".repeat(40),
			},
			promptSha256: sha256Text(prompt),
			checkSha256: sha256Text(JSON.stringify(checkMaterial)),
			permissions: {
				runner: "pi",
				arm: arm === "vanilla" ? "vanilla" : "harness",
				isolatedWorktree: true,
				worktree: true,
				approval: "--approve",
				allowDirty: false,
				envOverrideKeys: ["PI_ORCHESTRATOR_DELEGATION_CONFIG"],
			},
			config: { PI_ORCHESTRATOR_DELEGATION_CONFIG: "/tmp/isolated-review-delegation.json" },
		},
		status: "accepted",
		runnerStatus: "completed",
		exitCode: 0,
		signal: null,
		timedOut: false,
		spawnError: null,
		parseError: null,
		parseTruncated: false,
		overallPassed: true,
		answer: "stub-ok",
		stderrTail: "",
		sessionDir: "/tmp/grok-session",
		agentDir: "/tmp/grok-agent",
		metrics: { tokens: 100, cost: 0.01, errors: 0, toolCallCount: 1 },
		check: {
			status: "passed",
			assessed: true,
			passed: true,
			failures: [],
			command: "true",
			exitCode: 0,
			timedOut: false,
			outputTail: "ok\n",
		},
		oracleCheck: null,
		accounting: {
			version: 1,
			protocolModel: model,
			captureComplete: true,
			expectedWorkers: 0,
			missingWorkers: 0,
			workerCountMismatch: false,
			parent: { tokens: { totalTokens: 100, known: true }, tokensKnown: true },
			workers: [],
			tokens: {
				parent: 100,
				workers: 0,
				total: 100,
				known: true,
				parentKnown: true,
				workersKnown: true,
				unknownReasons: [],
			},
		},
		finalReview: {
			required: true,
			candidateDigest: digest,
			postCheckDigest: digest,
			status: "pending",
		},
		budget: {
			authorizationId,
			reservationTokens: 100,
			softTargetTokens: 100000,
			usageKnown: true,
			tokens: 100,
			unknownReasons: [],
			cumulativeBeforeTokens: 0,
			cumulativeAfterTokens: 100,
			overrun: { flag: false, value: 0, cumulativeTokens: 100, softTargetTokens: 100000, reason: null },
		},
	};
}

async function signedReviewForResult({ resultPath, workspace, homeDir, tokens = 42, decision = "approve" }) {
	const stateDir = path.join(homeDir, ".local", "state", "advanced-harness-engineering", "review-keys");
	const controller = createReviewController({
		stateDir,
		dispatch: async (request) => ({
			role: request.role,
			model: request.model,
			nonce: request.nonce,
			resultSha256: request.resultSha256,
			workspaceDigest: request.workspaceDigest,
			sessionId: "session-controller-test-1",
			decision,
			tokens,
		}),
	});
	const receipt = await controller.review({ resultPath, workspace });
	const verification = controller.verify({ resultPath, workspace, receipt });
	return { receipt, verification, reviewTokens: receipt.tokens };
}

function writeGrokResumeLedger(checkout, { authorizationId, recordHash, entry }) {
	const paths = authorizationLedgerPaths(checkout.root, authorizationId);
	const ledger = {
		version: 1,
		authorizationId,
		recordHash,
		pending: null,
		committed: entry ? [entry] : [],
		usedCells: entry ? [entry.cellKey] : [],
		lastStop: null,
	};
	mkdirSync(paths.dir, { recursive: true });
	writeFileSync(paths.ledgerPath, `${JSON.stringify(ledger, null, 2)}\n`);
	return { paths, ledger };
}

function grokResumeArgs({ state = "grok-resume", tasks = "supplemental-retry-bug,supplemental-feature-cache" } = {}) {
	return [
		"--grok-review",
		"--isolated-review",
		"--tasks-dir", "tools/bench/supplemental/tasks",
		"--tasks", tasks,
		"--models", "fast-model",
		"--state", state,
		"--arm", "vanilla",
		"--env", "PI_ORCHESTRATOR_DELEGATION_CONFIG=tools/bench/fixtures/wave21-typo-delegation.json",
	];
}

test("wave7 grok-review: --dry-run flag boundaries reject wrong roots and keep reviewer opt-in", () => {
	const checkout = createTempCheckout();
	installFakeIsolation(checkout);

	const missingIsolated = runInCheckout(
		checkout,
		["--grok-review", "--state", "grok-dry", "--tasks", "supplemental-retry-bug", "--models", "fast-model", "--dry-run"],
	);
	assert.equal(missingIsolated.status, 1, missingIsolated.stderr);
	assert.match(missingIsolated.stderr, /--grok-review requires --isolated-review/);

	const nonSupplementalRoot = runInCheckout(
		checkout,
		[
			"--grok-review",
			"--isolated-review",
			"--tasks-dir", "tools/bench/tasks",
			"--tasks", "devc-doctor",
			"--models", "fast-model",
			"--state", "grok-dry",
			"--dry-run",
			"--env", "PI_ORCHESTRATOR_DELEGATION_CONFIG=tools/bench/fixtures/wave21-typo-delegation.json",
		],
	);
	assert.equal(nonSupplementalRoot.status, 1, nonSupplementalRoot.stderr);
	assert.match(nonSupplementalRoot.stderr, /--grok-review requires built-in supplemental tasks/);

	const externalRoot = scratchDir("grok-external");
	writeExternalTask(externalRoot, "grok-external-task", cleanRepo());
	const customRoot = runInCheckout(
		checkout,
		[
			"--grok-review",
			"--isolated-review",
			"--tasks-dir", externalRoot,
			"--tasks", "grok-external-task",
			"--models", "fast-model",
			"--state", "grok-dry",
			"--dry-run",
			"--env", "PI_ORCHESTRATOR_DELEGATION_CONFIG=tools/bench/fixtures/wave21-typo-delegation.json",
		],
	);
	assert.equal(customRoot.status, 1, customRoot.stderr);
	assert.match(customRoot.stderr, /--isolated-review allows only built-in benchmark task directories/);

	const grokDry = runInCheckout(checkout, [...grokResumeArgs({ state: "grok-dry", tasks: "supplemental-retry-bug" }), "--dry-run"]);
	assert.equal(grokDry.status, 0, `${grokDry.stderr}\n${grokDry.stdout}`);
	assert.ok(grokDry.stdout.includes(`reviewerModel=${APPROVED_REVIEWER_MODEL}`), grokDry.stdout);
	assert.equal(existsSync(path.join(checkout.root, "tools", "bench", "results", "grok-dry")), false, "dry-run must not write results");

	const isolatedOnly = runInCheckout(
		checkout,
		grokResumeArgs({ state: "grok-dry", tasks: "supplemental-retry-bug" }).filter((arg) => arg !== "--grok-review").concat("--dry-run"),
	);
	assert.equal(isolatedOnly.status, 0, `${isolatedOnly.stderr}\n${isolatedOnly.stdout}`);
	assert.ok(!isolatedOnly.stdout.includes("reviewerModel="), "reviewer must stay opt-in when --grok-review is absent");
});

test("wave7 grok-review: reviewerModel grant mismatches fail closed before reservation in both directions", () => {
	const model = "fast-model";
	const taskId = "supplemental-retry-bug";
	const checkout = createTempCheckout();
	installFakeIsolation(checkout);
	const marker = path.join(scratchDir("grok-auth-marker"), "spawned");
	const env = stubPiEnv(`require("node:fs").writeFileSync(${JSON.stringify(marker)}, "spawned");`);
	const tasksDir = path.join(checkout.root, "tools", "bench", "supplemental", "tasks");
	const resultsRoot = path.join(checkout.root, "tools", "bench", "results");

	const baseRecord = (id, extra = {}) =>
		baseAuthRecord({
			id,
			tasksDir,
			resultsRoot,
			arms: ["vanilla"],
			models: [model],
			tasks: [taskId],
			maxCells: 1,
			softTargetTokens: 10000,
			perCellReservationTokens: 100,
			...extra,
		});

	// --grok-review requested but the grant lacks reviewerModel.
	writeAuthRecord(checkout.root, authMarkdown(baseRecord("grok-auth-missing")));
	const missing = runInCheckout(
		checkout,
		[
			"--grok-review",
			"--isolated-review",
			"--tasks-dir", "tools/bench/supplemental/tasks",
			"--tasks", taskId,
			"--models", model,
			"--state", "baseline",
			"--arm", "vanilla",
			"--env", "PI_ORCHESTRATOR_DELEGATION_CONFIG=tools/bench/fixtures/wave21-typo-delegation.json",
		],
		{ ...env, HOME: scratchDir("grok-auth-home") },
	);
	assert.equal(missing.status, 1, missing.stderr);
	assert.match(missing.stderr, /authorization-reviewer-model-not-authorized/);
	assert.match(missing.stderr, /field=reviewerModel/);
	assert.equal(existsSync(marker), false, "grant mismatch must not spawn");
	assert.equal(existsSync(authorizationLedgerPaths(checkout.root, "grok-auth-missing").ledgerPath), false, "must reject before reservation/ledger");

	// Grant pins a wrong reviewer model; parse rejects it before reservation.
	writeAuthRecord(checkout.root, authMarkdown(baseRecord("grok-auth-wrong", { reviewerModel: "xai/other" })));
	const wrong = runInCheckout(
		checkout,
		[
			"--grok-review",
			"--isolated-review",
			"--tasks-dir", "tools/bench/supplemental/tasks",
			"--tasks", taskId,
			"--models", model,
			"--state", "baseline",
			"--arm", "vanilla",
			"--env", "PI_ORCHESTRATOR_DELEGATION_CONFIG=tools/bench/fixtures/wave21-typo-delegation.json",
		],
		{ ...env, HOME: scratchDir("grok-auth-home") },
	);
	assert.equal(wrong.status, 1, wrong.stderr);
	assert.match(wrong.stderr, /authorization-reviewer-model-invalid/);
	assert.equal(existsSync(marker), false);
	assert.equal(existsSync(authorizationLedgerPaths(checkout.root, "grok-auth-wrong").ledgerPath), false);

	// Inverse: grant authorizes the reviewer but invocation did not request --grok-review.
	const inverse = createTempCheckout();
	const externalTasks = scratchDir("grok-auth-inverse-tasks");
	const out = scratchDir("grok-auth-inverse-out");
	const repo = cleanRepo();
	writeExternalTask(externalTasks, "grok-inverse", repo);
	writeAuthRecord(
		inverse.root,
		authMarkdown(
			baseAuthRecord({
				id: "grok-auth-not-requested",
				tasksDir: externalTasks,
				resultsRoot: out,
				arms: ["harness"],
				models: [model],
				tasks: ["grok-inverse"],
				maxCells: 1,
				softTargetTokens: 10000,
				perCellReservationTokens: 100,
				reviewerModel: APPROVED_REVIEWER_MODEL,
			}),
		),
	);
	const notRequested = runInCheckout(
		inverse,
		[
			"--tasks-dir", externalTasks,
			"--tasks", "grok-inverse",
			"--models", model,
			"--state", "baseline",
			"--out", out,
		],
		env,
	);
	assert.equal(notRequested.status, 1, notRequested.stderr);
	assert.match(notRequested.stderr, /authorization-reviewer-model-not-requested/);
	assert.match(notRequested.stderr, /field=reviewerModel/);
	assert.equal(existsSync(marker), false);
	assert.equal(existsSync(authorizationLedgerPaths(inverse.root, "grok-auth-not-requested").ledgerPath), false);
});

test("wave7 grok-review: restart reconciliation verifies signed receipts, saved result hash, and combined totals", async () => {
	const model = "fast-model";
	const taskA = "supplemental-retry-bug";
	const taskB = "supplemental-feature-cache";
	const state = "grok-resume";
	const authId = "grok-resume-auth";
	const checkout = createTempCheckout();
	installFakeIsolation(checkout);
	const marker = path.join(scratchDir("grok-resume-marker"), "spawned");
	const env = stubPiEnv(`require("node:fs").writeFileSync(${JSON.stringify(marker)}, "spawned");`);
	const tasksDir = path.join(checkout.root, "tools", "bench", "supplemental", "tasks");
	const resultsRoot = path.join(checkout.root, "tools", "bench", "results");
	const homeDir = scratchDir("grok-resume-home");

	const authRecord = baseAuthRecord({
		id: authId,
		tasksDir,
		resultsRoot,
		arms: ["vanilla"],
		models: [model],
		tasks: [taskA, taskB],
		maxCells: 2,
		softTargetTokens: 142,
		perCellReservationTokens: 100,
		reviewerModel: APPROVED_REVIEWER_MODEL,
	});
	const markdown = authMarkdown(authRecord);
	const parsedAuth = parseAuthorizationRecord(markdown);
	assert.equal(parsedAuth.ok, true, parsedAuth.reason);
	writeAuthRecord(checkout.root, markdown);

	const workspace = path.join(scratchDir("grok-resume-workspace"), "workspace");
	mkdirSync(workspace, { recursive: true });
	writeFileSync(path.join(workspace, "README.md"), "# Candidate\n");
	const resultPath = path.join(resultsRoot, state, encodeURIComponent(model), `${taskA}.json`);
	mkdirSync(path.dirname(resultPath), { recursive: true });
	const recordA = makeReviewableCellRecord(workspace, { task: taskA, model, state, authorizationId: authId });
	const resultBytes = `${JSON.stringify(recordA, null, 2)}\n`;
	writeFileSync(resultPath, resultBytes);
	const signed = await signedReviewForResult({ resultPath, workspace, homeDir });
	assert.equal(signed.reviewTokens, 42);
	const cellKey = authorizationCellKey({ runner: "pi", arm: "vanilla", model, task: taskA });
	const baseEntry = {
		cellKey,
		state,
		model,
		task: taskA,
		arm: "vanilla",
		runner: "pi",
		resultPath: path.relative(resultsRoot, resultPath),
		usage: { known: true, totalTokens: 142, unknownReasons: [] },
		overrun: null,
		review: { ...signed },
		startedAt: "2026-01-01T00:00:00.000Z",
		completedAt: "2026-01-01T00:01:00.000Z",
	};
	const runResume = () => runInCheckout(checkout, grokResumeArgs({ state }), { ...env, HOME: homeDir });
	const expectRejected = (label, pattern) => {
		const res = runResume();
		assert.equal(res.status, 1, `${label}: expected rejection\n${res.stderr}\n${res.stdout}`);
		assert.match(res.stderr, /authorization-ledger-invalid/, `${label}: ${res.stderr}`);
		assert.match(res.stderr, pattern, `${label}: ${res.stderr}`);
		assert.equal(existsSync(marker), false, `${label}: must not spawn`);
		return res;
	};
	const entryWith = (mutate) => {
		const entry = structuredClone(baseEntry);
		mutate(entry);
		return entry;
	};

	// Bogus non-empty empty-ish receipt/verification previously slipped past shape checks.
	writeGrokResumeLedger(checkout, {
		authorizationId: authId,
		recordHash: parsedAuth.recordHash,
		entry: entryWith((entry) => {
			entry.review = { receipt: { foo: "bar" }, verification: { baz: "qux" }, reviewTokens: 1 };
			entry.usage = { known: true, totalTokens: 1, unknownReasons: [] };
		}),
	});
	expectRejected("bogus receipt", /review\.receipt/);

	writeGrokResumeLedger(checkout, {
		authorizationId: authId,
		recordHash: parsedAuth.recordHash,
		entry: entryWith((entry) => {
			entry.review = { receipt: {}, verification: {}, reviewTokens: 1 };
			entry.usage = { known: true, totalTokens: 1, unknownReasons: [] };
		}),
	});
	expectRejected("empty receipt", /review\.receipt/);

	// Signature must verify against the pinned role key.
	writeGrokResumeLedger(checkout, {
		authorizationId: authId,
		recordHash: parsedAuth.recordHash,
		entry: entryWith((entry) => {
			const sig = entry.review.receipt.signature;
			entry.review.receipt.signature = `${sig[0] === "A" ? "B" : "A"}${sig.slice(1)}`;
		}),
	});
	expectRejected("tampered signature", /review\.receipt/);

	// A valid receipt signed under a different role key is rejected.
	const otherHome = scratchDir("grok-resume-other-home");
	const otherSigned = await signedReviewForResult({ resultPath, workspace, homeDir: otherHome });
	writeGrokResumeLedger(checkout, {
		authorizationId: authId,
		recordHash: parsedAuth.recordHash,
		entry: entryWith((entry) => {
			entry.review = { ...otherSigned };
		}),
	});
	expectRejected("wrong role key", /review\.receipt/);

	// Receipt result hash must match exact saved result bytes.
	writeFileSync(resultPath, `${resultBytes}\n`);
	writeGrokResumeLedger(checkout, {
		authorizationId: authId,
		recordHash: parsedAuth.recordHash,
		entry: baseEntry,
	});
	expectRejected("saved result drift", /review\.receipt/);
	writeFileSync(resultPath, resultBytes);

	// Missing review on an eligible accepted record is not silently accepted.
	writeGrokResumeLedger(checkout, {
		authorizationId: authId,
		recordHash: parsedAuth.recordHash,
		entry: entryWith((entry) => {
			delete entry.review;
			entry.usage = { known: true, totalTokens: 100, unknownReasons: [] };
		}),
	});
	expectRejected("missing review", /review\.receipt/);

	// Ledger combined total must be cell usage plus review tokens (100 + 42 = 142).
	writeGrokResumeLedger(checkout, {
		authorizationId: authId,
		recordHash: parsedAuth.recordHash,
		entry: entryWith((entry) => {
			entry.usage = { known: true, totalTokens: 100, unknownReasons: [] };
		}),
	});
	expectRejected("combined total mismatch", /reviewUsage/);

	writeGrokResumeLedger(checkout, {
		authorizationId: authId,
		recordHash: parsedAuth.recordHash,
		entry: entryWith((entry) => {
			entry.usage = { known: true, totalTokens: 143, unknownReasons: [] };
		}),
	});
	expectRejected("combined total overcount", /reviewUsage/);

	// Ledger entry identity must match the actual saved record, not merely its usage.
	writeGrokResumeLedger(checkout, {
		authorizationId: authId,
		recordHash: parsedAuth.recordHash,
		entry: entryWith((entry) => {
			entry.model = "other-model";
		}),
	});
	expectRejected("entry model mismatch", /committedRecord/);

	writeGrokResumeLedger(checkout, {
		authorizationId: authId,
		recordHash: parsedAuth.recordHash,
		entry: entryWith((entry) => {
			entry.task = taskB;
		}),
	});
	expectRejected("entry task mismatch", /committedRecord/);

	writeGrokResumeLedger(checkout, {
		authorizationId: authId,
		recordHash: parsedAuth.recordHash,
		entry: entryWith((entry) => {
			entry.cellKey = authorizationCellKey({ runner: "pi", arm: "vanilla", model, task: taskB });
		}),
	});
	expectRejected("entry cellKey mismatch", /committedRecord/);

	// A signed authentic reject is valid negative evidence, not malformed approval.
	const signedReject = await signedReviewForResult({ resultPath, workspace, homeDir, decision: "reject" });
	assert.equal(signedReject.receipt.decision, "reject");
	assert.equal(signedReject.verification.approved, false);
	assert.equal(signedReject.verification.verified, false);
	assert.equal(signedReject.verification.authentic, true);
	assert.equal(signedReject.verification.status, "rejected");
	assert.deepEqual(signedReject.verification.reasons, ["decision-reject"]);

	// A valid reject cannot be rewritten as an approval without a matching signature.
	writeGrokResumeLedger(checkout, {
		authorizationId: authId,
		recordHash: parsedAuth.recordHash,
		entry: entryWith((entry) => {
			entry.review = {
				...signedReject,
				verification: {
					...signedReject.verification,
					approved: true,
					verified: true,
					status: "approved",
					reasons: [],
				},
			};
		}),
	});
	expectRejected("forged rejected verification", /review\.verification/);

	// Valid signed review with the exact combined total passes reconciliation and reaches the budget stop.
	writeGrokResumeLedger(checkout, {
		authorizationId: authId,
		recordHash: parsedAuth.recordHash,
		entry: baseEntry,
	});
	const valid = runResume();
	assert.equal(valid.status, 1, valid.stderr || valid.stdout);
	assert.doesNotMatch(valid.stderr, /authorization-ledger-invalid/, valid.stderr);
	assert.match(valid.stderr, /budget-exhausted/, valid.stderr);
	assert.equal(existsSync(marker), false, "valid resume must stop on budget before spawning");
	const ledgerAfter = JSON.parse(readFileSync(authorizationLedgerPaths(checkout.root, authId).ledgerPath, "utf8"));
	assert.equal(ledgerAfter.pending, null);
	assert.equal(existsSync(path.join(resultsRoot, state, encodeURIComponent(model), `${taskB}.json`)), false);

	// An authentic signed reject also passes restart reconciliation as verified negative evidence.
	writeGrokResumeLedger(checkout, {
		authorizationId: authId,
		recordHash: parsedAuth.recordHash,
		entry: entryWith((entry) => {
			entry.review = { ...signedReject };
		}),
	});
	const validReject = runResume();
	assert.equal(validReject.status, 1, validReject.stderr || validReject.stdout);
	assert.doesNotMatch(validReject.stderr, /authorization-ledger-invalid/, validReject.stderr);
	assert.match(validReject.stderr, /budget-exhausted/, validReject.stderr);
	assert.equal(existsSync(marker), false, "valid rejected review must reconcile without spawning");
});

test("wave7 grok-review: malformed or failed review stops immediately, retains pending, and starts no later cell", async () => {
	const model = "fast-model";
	const taskA = "supplemental-retry-bug";
	const taskB = "supplemental-feature-cache";
	const state = "grok-live";
	const authId = "grok-live-auth";
	const scenarioBodies = [
		[
			"malformed rejection",
			`export async function runInlineReview({ record }) {
  return {
    receipt: { decision: "reject", tokens: 42 },
    verification: { approved: false, authentic: true, status: "rejected", decision: "reject", reasons: ["decision-reject"], tokens: 42, role: "reviewer", model: "xai/grok-4.7", nonce: "n", task: record.cell.task, resultSha256: "a".repeat(64), workspaceDigest: "b".repeat(64) },
    reviewTokens: 42,
    usage: { known: true, totalTokens: 142, unknownReasons: [] },
    overrun: null,
  };
}
`,
			/inline review returned malformed review\.receipt/,
		],
		[
			"unverified rejection",
			`export async function runInlineReview({ record }) {
  const digest = (hex) => hex.repeat(64);
  const receipt = {
    decision: "reject",
    tokens: 42,
    role: "reviewer",
    model: "xai/grok-4.7",
    nonce: "n".repeat(48),
    sessionId: "session-stub",
    task: record.cell.task,
    resultSha256: digest("a"),
    workspaceDigest: digest("b"),
    snapshotSha256: digest("c"),
    promptSha256: digest("d"),
    keyFingerprint: digest("e"),
  };
  return {
    receipt,
    verification: {
      approved: false,
      verified: false,
      authentic: false,
      status: "rejected",
      decision: "reject",
      reasons: ["decision-reject"],
      tokens: 42,
      role: receipt.role,
      model: receipt.model,
      nonce: receipt.nonce,
      sessionId: receipt.sessionId,
      task: receipt.task,
      resultSha256: receipt.resultSha256,
      workspaceDigest: receipt.workspaceDigest,
      snapshotSha256: receipt.snapshotSha256,
      promptSha256: receipt.promptSha256,
      keyFingerprint: receipt.keyFingerprint,
    },
    reviewTokens: 42,
    usage: { known: true, totalTokens: 142, unknownReasons: [] },
    overrun: null,
  };
}
`,
			/inline review returned malformed review\.verification\.authentic/,
		],
		[
			"review dispatch error",
			`export async function runInlineReview() { throw new Error("simulated review failure"); }
`,
			/simulated review failure/,
		],
	];

	for (const [label, inlineBody, errorPattern] of scenarioBodies) {
		const checkout = createTempCheckout();
		const marker = path.join(scratchDir(`grok-live-marker-${label.replace(/\W+/g, "-")}`), "spawned");
		const scriptDir = scratchDir(`grok-live-script-${label.replace(/\W+/g, "-")}`);
		const modelScriptPath = writeFakeModelScript(scriptDir, marker);
		installFakeIsolation(checkout, { modelScriptPath });
		simplifySupplementalTask(checkout, taskA);
		simplifySupplementalTask(checkout, taskB);
		writeStubInlineReview(checkout, inlineBody);
		const tasksDir = path.join(checkout.root, "tools", "bench", "supplemental", "tasks");
		const resultsRoot = path.join(checkout.root, "tools", "bench", "results");
		writeAuthRecord(
			checkout.root,
			authMarkdown(
				baseAuthRecord({
					id: authId,
					tasksDir,
					resultsRoot,
					arms: ["vanilla"],
					models: [model],
					tasks: [taskA, taskB],
					maxCells: 2,
					softTargetTokens: 10000,
					perCellReservationTokens: 100,
					reviewerModel: APPROVED_REVIEWER_MODEL,
				}),
			),
		);
		const res = runInCheckout(checkout, grokResumeArgs({ state }), {
			...ENV,
			HOME: scratchDir(`grok-live-home-${label.replace(/\W+/g, "-")}`),
		});
		assert.equal(res.status, 1, `${label}: expected stop\n${res.stderr}\n${res.stdout}`);
		assert.match(`${res.stderr}\n${res.stdout}`, errorPattern, label);
		assert.equal(existsSync(marker), true, `${label}: first cell must run`);
		assert.equal(readFileSync(marker, "utf8").length, 1, `${label}: no subsequent cell may start`);
		const resultDir = path.join(resultsRoot, state, encodeURIComponent(model));
		assert.equal(existsSync(path.join(resultDir, `${taskA}.json`)), true, `${label}: in-flight result must be preserved`);
		assert.equal(existsSync(path.join(resultDir, `${taskB}.json`)), false, `${label}: later cell must remain unrun`);
		const ledger = JSON.parse(readFileSync(authorizationLedgerPaths(checkout.root, authId).ledgerPath, "utf8"));
		assert.ok(ledger.pending, `${label}: pending reservation must be retained`);
		assert.equal(ledger.pending.task, taskA, label);
		assert.equal(ledger.committed.length, 0, `${label}: failed review must not commit`);
	}
});
