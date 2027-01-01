import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

import {
	MAX_RECEIPTS,
	RECEIPTS_FILENAME,
	computeTreeHash,
	getReceiptStatus,
	loadQualityConfig,
	parseQualityYaml,
	resolveSteps,
	runQualityGate,
} from "./quality-gate.mjs";

// Wave 4 shadow verification suites, registered statically so the canonical
// quality-gate suite runs them without wildcard discovery.
import "./shadow-closure.test.mjs";
import "./shadow-counts.test.mjs";
import "./shadow-groups.test.mjs";
import "./shadow-impact.test.mjs";
import "./shadow-integrity.test.mjs";
import "./shadow-invariance.test.mjs";
import "./shadow-isolation.test.mjs";
import "./shadow-mutations.test.mjs";
import "./shadow-verification.test.mjs";
import "./verification-view.test.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "..");
const CLI = path.join(HERE, "quality-gate.mjs");

const SCRATCH = [];
after(() => {
	for (const dir of SCRATCH) fs.rmSync(dir, { recursive: true, force: true });
});

function scratchDir(prefix) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), `quality-gate-${prefix}-`));
	SCRATCH.push(dir);
	return dir;
}

function isolatedEnv() {
	const env = {};
	for (const [key, value] of Object.entries(process.env)) {
		if (!key.startsWith("GIT_")) env[key] = value;
	}
	return {
		...env,
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_CONFIG_SYSTEM: "/dev/null",
		GIT_TERMINAL_PROMPT: "0",
		GIT_AUTHOR_NAME: "quality-gate test",
		GIT_AUTHOR_EMAIL: "quality-gate@example.invalid",
		GIT_COMMITTER_NAME: "quality-gate test",
		GIT_COMMITTER_EMAIL: "quality-gate@example.invalid",
	};
}

const ENV = isolatedEnv();

function git(cwd, ...args) {
	const res = spawnSync("git", args, { cwd, encoding: "utf8", env: ENV });
	assert.equal(res.status, 0, `git ${args.join(" ")} failed: ${res.stderr}`);
	return res.stdout.trim();
}

function initRepo(prefix = "repo") {
	const dir = scratchDir(prefix);
	git(dir, "init", "-q");
	fs.writeFileSync(path.join(dir, "README.md"), "# test\n");
	git(dir, "add", "README.md");
	git(dir, "commit", "-q", "-m", "init");
	return dir;
}

const CLI_SPAWN_TIMEOUT_MS = 20000;

function runCli(args, cwd = REPO_ROOT) {
	return spawnSync(process.execPath, [CLI, ...args], {
		cwd,
		encoding: "utf8",
		env: ENV,
		timeout: CLI_SPAWN_TIMEOUT_MS,
	});
}

function runCliWithEnv(args, env, cwd = REPO_ROOT) {
	return spawnSync(process.execPath, [CLI, ...args], {
		cwd,
		encoding: "utf8",
		env,
		timeout: CLI_SPAWN_TIMEOUT_MS,
	});
}

function envWithout(...names) {
	const env = { ...ENV };
	for (const name of names) delete env[name];
	return env;
}

function withProcessEnv(env, fn) {
	const saved = { ...process.env };
	try {
		for (const key of Object.keys(process.env)) delete process.env[key];
		for (const [key, value] of Object.entries(env)) {
			if (value !== undefined) process.env[key] = value;
		}
		return fn();
	} finally {
		for (const key of Object.keys(process.env)) delete process.env[key];
		for (const [key, value] of Object.entries(saved)) {
			if (value !== undefined) process.env[key] = value;
		}
	}
}

function getReceiptStatusAsCli(cwd, configPath) {
	return withProcessEnv(ENV, () => getReceiptStatus(cwd, configPath ? { configPath } : undefined));
}

// ---------------------------------------------------------------------------
// YAML parsing & step resolution
// ---------------------------------------------------------------------------

test("parseQualityYaml parses this repo's .agent/quality.yaml and resolves final_gate", () => {
	const config = loadQualityConfig(REPO_ROOT);
	assert.equal(config.schema, "reusable-coding-quality");
	assert.equal(config.version, 1);

	const lint = resolveSteps(config, { stage: "lint" });
	assert.deepEqual(
		lint.map((s) => s.name),
		["syntax", "validate-skills", "rule-table", "skills-index"],
	);
	assert.ok(lint[0].command.includes('"$f"'), "double-quoted escapes preserved");

	const finalGate = resolveSteps(config, { stage: "final_gate" });
	assert.equal(finalGate.length, 10);
	assert.equal(finalGate[0].stage, "lint");
	assert.equal(finalGate[4].name, "self-test");
	assert.equal(finalGate[4].timeoutSeconds, 240);
	assert.equal(finalGate[6].name, "worker-startup-smoke");
	assert.equal(finalGate[6].timeoutSeconds, 180);
	assert.equal(finalGate[9].name, "bench-run-control-tests");
});

test("repo quality.yaml wires every bench evidence and run-control test added in 6fd17f9 exactly once", () => {
	const expected = [
		"tools/bench/candidate-replay.test.mjs",
		"tools/bench/case-results.test.mjs",
		"tools/bench/evidence-integration.test.mjs",
		"tools/bench/protected-storage.test.mjs",
		"tools/bench/run-control.test.mjs",
		"tools/bench/skills-only.test.mjs",
		"tools/bench/usage-report.test.mjs",
		"tools/bench/worker-lifecycle.test.mjs",
	];
	const config = loadQualityConfig(REPO_ROOT);
	const finalGate = resolveSteps(config, { stage: "final_gate" });
	for (const file of expected) {
		const hits = finalGate.flatMap((step) =>
			step.command
				.split(/\s+/)
				.filter((token) => token === file)
				.map(() => step),
		);
		assert.equal(hits.length, 1, `${file} must be selected exactly once by final_gate`);
		assert.equal(hits[0].requireExecutedTests, true, `${file} must run under require_executed_tests`);
	}
});

test("parseQualityYaml parses multi-stage external-style .agent/quality.yaml with env vars and timeouts", () => {
	const yaml = `
schema: reusable-coding-quality
version: 1
commands:
  lint:
    - name: py-lint
      command: "LINTER=ruff && $LINTER check ."
      timeout_seconds: 120
    - name: shell-syntax
      command: "bash -n scripts/*.sh"
  test:
    - name: unit-tests
      command: "pytest tests/"
      timeout_seconds: 1800
  final_gate:
    - name: all-checks
      steps:
        - py-lint
        - shell-syntax
        - unit-tests
`;
	const config = parseQualityYaml(yaml);
	const gate = resolveSteps(config, { stage: "final_gate" });
	assert.deepEqual(
		gate.map((s) => s.name),
		["py-lint", "shell-syntax", "unit-tests"],
	);
	assert.ok(gate[0].command.includes("LINTER=ruff"));
	assert.equal(gate[2].timeoutSeconds, 1800);
});

test("parseQualityYaml handles quotes, escapes, comments, and all block scalar styles", () => {
	const yaml = `
# Leading comment
schema: "reusable-coding-quality"
version: 1 # inline comment

commands:
  lint:
    - name: "quoted-hashes" # comment after value
      command: "echo '# not a comment' && echo \\"ok\\""
    - name: 'single-quoted'
      command: 'echo ''hello # world'''
    - name: literal-clip
      command: |
        echo one
        # literal hash
        echo two
    - name: literal-strip
      command: |-
        echo a
        echo b
    - name: literal-keep
      command: |+
        echo x

    - name: folded-strip
      command: >-
        bash -c '
        echo line1;
        echo line2;
        '
  final_gate:
    - name: gate
      steps: ["quoted-hashes", "folded-strip"]
`;
	const parsed = parseQualityYaml(yaml);
	const lint = parsed.commands.lint;
	assert.equal(lint[0].command, `echo '# not a comment' && echo "ok"`);
	assert.equal(lint[1].command, `echo 'hello # world'`);
	assert.equal(lint[2].command, `echo one\n# literal hash\necho two\n`);
	assert.equal(lint[3].command, `echo a\necho b`);
	assert.equal(lint[4].command, `echo x\n\n`);
	assert.equal(lint[5].command, `bash -c ' echo line1; echo line2; '`);

	const steps = resolveSteps({ commands: parsed.commands }, { stage: "final_gate" });
	assert.deepEqual(steps.map((s) => s.name), ["quoted-hashes", "folded-strip"]);
});

test("resolveSteps detects cycles and reports unknown stages/checks clearly", () => {
	const config = parseQualityYaml(`
schema: "reusable-coding-quality"
version: 1
commands:
  lint:
    - name: a
      steps: ["b"]
    - name: b
      steps: ["a"]
`);
	assert.throws(() => resolveSteps(config, { stage: "lint" }), /Cycle detected.*a -> b -> a/);
	assert.throws(() => resolveSteps(config, { stage: "nope" }), /Unknown stage "nope".*lint/);
	assert.throws(() => resolveSteps(config, { check: "missing" }), /Unknown check "missing"/);
});

// ---------------------------------------------------------------------------
// computeTreeHash
// ---------------------------------------------------------------------------

test("computeTreeHash is deterministic, sensitive to all tree changes, ignores .gitignore, handles spaces, and returns null outside git", () => {
	const nonGit = scratchDir("non-git");
	assert.equal(computeTreeHash(nonGit), null);

	const repo = initRepo("tree-hash");
	const h0 = computeTreeHash(repo);
	assert.ok(h0);
	assert.equal(h0.shortHash, h0.hash.slice(0, 12));
	assert.equal(computeTreeHash(repo).hash, h0.hash, "stable on unchanged tree");

	// Ignored file does not change hash
	fs.writeFileSync(path.join(repo, ".gitignore"), "*.log\n");
	git(repo, "add", ".gitignore");
	git(repo, "commit", "-q", "-m", "add gitignore");
	const hBase = computeTreeHash(repo).hash;
	fs.writeFileSync(path.join(repo, "debug.log"), "ignored\n");
	assert.equal(computeTreeHash(repo).hash, hBase, ".gitignore'd file must not change hash");

	// Untracked file changes hash
	fs.writeFileSync(path.join(repo, "untracked.txt"), "hello\n");
	const hUntracked = computeTreeHash(repo).hash;
	assert.notEqual(hUntracked, hBase);

	// Space in filename
	fs.writeFileSync(path.join(repo, "with space.txt"), "v1\n");
	const hSpace1 = computeTreeHash(repo).hash;
	assert.notEqual(hSpace1, hUntracked);
	fs.writeFileSync(path.join(repo, "with space.txt"), "v2\n");
	assert.notEqual(computeTreeHash(repo).hash, hSpace1);

	// Clean up untracked, test tracked edit -> staged edit -> rename -> delete
	fs.rmSync(path.join(repo, "untracked.txt"));
	fs.rmSync(path.join(repo, "with space.txt"));
	assert.equal(computeTreeHash(repo).hash, hBase);

	fs.writeFileSync(path.join(repo, "README.md"), "# edited\n");
	const hTrackedEdit = computeTreeHash(repo).hash;
	assert.notEqual(hTrackedEdit, hBase);

	git(repo, "add", "README.md");
	const hStagedEdit = computeTreeHash(repo).hash;
	assert.notEqual(hStagedEdit, hTrackedEdit);

	git(repo, "mv", "README.md", "RENAMED.md");
	const hRenamed = computeTreeHash(repo).hash;
	assert.notEqual(hRenamed, hStagedEdit);

	git(repo, "commit", "-q", "-m", "rename");
	const hCommitted = computeTreeHash(repo).hash;
	fs.rmSync(path.join(repo, "RENAMED.md"));
	const hDeleted = computeTreeHash(repo).hash;
	assert.notEqual(hDeleted, hCommitted);
});

// ---------------------------------------------------------------------------
// Caching & CLI behavior
// ---------------------------------------------------------------------------

test("receipt caching: miss runs, hit skips, edit invalidates, revert hits, non-zero fails without receipt, --no-cache forces run, --status --json reports, cap at 64", async () => {
	const repo = initRepo("cache");
	fs.mkdirSync(path.join(repo, ".agent"), { recursive: true });
	fs.writeFileSync(
		path.join(repo, ".agent", "quality.yaml"),
		`schema: "reusable-coding-quality"
version: 1
commands:
  lint:
    - name: check-a
      command: "echo ran >> .ran-a"
    - name: check-b
      command: "echo ran >> .ran-b"
  full_test:
    - name: failing-check
      command: "exit 2"
  final_gate:
    - name: gate
      steps: ["check-a", "check-b"]
`,
	);
	fs.writeFileSync(path.join(repo, ".gitignore"), ".ran-*\n");
	fs.writeFileSync(path.join(repo, "src.txt"), "v1\n");
	git(repo, "add", ".");
	git(repo, "commit", "-q", "-m", "add quality.yaml");

	// 1. Miss -> runs & writes receipts
	const run1 = runCli(["--stage", "lint", "--cwd", repo]);
	assert.equal(run1.status, 0, run1.stderr);
	assert.equal(fs.readFileSync(path.join(repo, ".ran-a"), "utf8").trim().split("\n").length, 1);
	assert.equal(fs.readFileSync(path.join(repo, ".ran-b"), "utf8").trim().split("\n").length, 1);

	// 2. Hit -> skips commands
	const run2 = runCli(["--stage", "lint", "--cwd", repo]);
	assert.equal(run2.status, 0, run2.stderr);
	assert.match(run2.stdout, /\[receipt HIT\] check-a \(tree [0-9a-f]{12}\) — skipped/);
	assert.match(run2.stdout, /\[receipt HIT\] check-b \(tree [0-9a-f]{12}\) — skipped/);
	assert.equal(fs.readFileSync(path.join(repo, ".ran-a"), "utf8").trim().split("\n").length, 1);

	// 3. --status --json reports passed checks & stages (including final_gate!)
	const statusRes = runCli(["--status", "--json", "--cwd", repo]);
	assert.equal(statusRes.status, 0);
	const statusJson = JSON.parse(statusRes.stdout);
	assert.deepEqual(statusJson.passedChecks.sort(), ["check-a", "check-b"]);
	assert.deepEqual(statusJson.passedStages.sort(), ["final_gate", "lint"]);

	// 4. Edit invalidates receipt
	fs.writeFileSync(path.join(repo, "src.txt"), "v2\n");
	const statusAfterEdit = getReceiptStatusAsCli(repo);
	assert.deepEqual(statusAfterEdit.passedChecks, []);
	assert.deepEqual(statusAfterEdit.passedStages, []);
	const run3 = runCli(["--check", "check-a", "--cwd", repo]);
	assert.equal(run3.status, 0);
	assert.equal(fs.readFileSync(path.join(repo, ".ran-a"), "utf8").trim().split("\n").length, 2);

	// 5. Revert hits original receipt again
	fs.writeFileSync(path.join(repo, "src.txt"), "v1\n");
	const run4 = runCli(["--stage", "lint", "--cwd", repo]);
	assert.equal(run4.status, 0);
	assert.match(run4.stdout, /\[receipt HIT\] check-a/);
	assert.equal(fs.readFileSync(path.join(repo, ".ran-a"), "utf8").trim().split("\n").length, 2);

	// 6. --no-cache forces re-run
	const run5 = runCli(["--check", "check-a", "--no-cache", "--cwd", repo]);
	assert.equal(run5.status, 0);
	assert.doesNotMatch(run5.stdout, /\[receipt HIT\]/);
	assert.equal(fs.readFileSync(path.join(repo, ".ran-a"), "utf8").trim().split("\n").length, 3);

	// 7. Non-zero exit writes no receipt
	const fail1 = runCli(["--stage", "full_test", "--cwd", repo]);
	assert.equal(fail1.status, 1);
	const statusAfterFail = getReceiptStatusAsCli(repo);
	assert.ok(!statusAfterFail.passedChecks.includes("failing-check"));

	// 8. Receipt cap at MAX_RECEIPTS (64)
	// Seed the store to exactly the cap instead of running 74 real checks: one
	// new passing check must push the oldest receipt out while staying at 64.
	const gitDir = git(repo, "rev-parse", "--git-dir");
	const receiptsPath = path.join(repo, gitDir, RECEIPTS_FILENAME);
	const existing = JSON.parse(fs.readFileSync(receiptsPath, "utf8")).receipts;
	const padding = [];
	for (let i = 0; existing.length + padding.length < MAX_RECEIPTS; i++) {
		padding.push({
			treeHash: `padding-tree-${i}`,
			checkName: `padding-check-${i}`,
			commandHash: `padding-command-${i}`,
		});
	}
	fs.writeFileSync(
		receiptsPath,
		`${JSON.stringify({ version: 1, receipts: [...padding, ...existing] }, null, 2)}\n`,
	);
	fs.writeFileSync(path.join(repo, "src.txt"), "cap-new\n");
	const capRes = await runQualityGate({ check: "check-a", cwd: repo, json: true });
	assert.equal(capRes.ok, true);
	const stored = JSON.parse(fs.readFileSync(receiptsPath, "utf8"));
	assert.equal(stored.receipts.length, MAX_RECEIPTS);
	assert.ok(
		!stored.receipts.some((r) => r.treeHash === "padding-tree-0"),
		"oldest receipt must be pruned when the cap is exceeded",
	);
	const capTreeHash = computeTreeHash(repo).hash;
	assert.ok(
		stored.receipts.some((r) => r.treeHash === capTreeHash && r.checkName === "check-a"),
		"new receipt must be kept after applying the cap",
	);
});

test("timeout kills process group so grandchildren like sleep 20 do not orphan or hold --json pipes open", () => {
	const repo = initRepo("timeout");
	fs.mkdirSync(path.join(repo, ".agent"), { recursive: true });
	fs.writeFileSync(
		path.join(repo, ".agent", "quality.yaml"),
		`schema: "reusable-coding-quality"
version: 1
commands:
  lint:
    - name: slow-check
      command: "sleep 20"
      timeout_seconds: 1
`,
	);
	git(repo, "add", ".");
	git(repo, "commit", "-q", "-m", "add slow check");

	const start = Date.now();
	const res = runCli(["--stage", "lint", "--json", "--cwd", repo]);
	const elapsedMs = Date.now() - start;

	assert.equal(res.status, 1);
	assert.ok(elapsedMs < 5000, `expected timeout to finish quickly (<5s), took ${elapsedMs}ms`);
	const parsed = JSON.parse(res.stdout);
	assert.equal(parsed.ok, false);
	assert.equal(parsed.results[0].status, "timeout");
	assert.equal(parsed.results[0].exitCode, 124);
});

test("retro-11: mixed shell/Node/cached results report per-step status, duration, available counts, and separated totals", () => {
	const repo = initRepo("retro11-mixed");
	fs.mkdirSync(path.join(repo, ".agent"), { recursive: true });
	fs.writeFileSync(
		path.join(repo, "fixture.test.mjs"),
		`import test from "node:test";
import assert from "node:assert";

test("fixture one", () => assert.equal(1 + 1, 2));
test("fixture two", () => assert.ok(true));
`,
	);
	fs.writeFileSync(
		path.join(repo, ".agent", "quality.yaml"),
		`schema: "reusable-coding-quality"
version: 1
commands:
  final_gate:
    - name: duplicate-gate
      steps: ["shell-suite", "shell-suite", "node-suite", "plain"]
  lint:
    - name: shell-suite
      command: "printf 'all 3 tests passed\\n'"
    - name: node-suite
      command: "node --test fixture.test.mjs"
    - name: plain
      command: "true"
`,
	);
	git(repo, "add", ".");
	git(repo, "commit", "-q", "-m", "add reporting fixtures");

	const fresh = runCli(["--stage", "final_gate", "--json", "--no-cache", "--cwd", repo]);
	assert.equal(fresh.status, 0, fresh.stderr);
	const parsed = JSON.parse(fresh.stdout);
	assert.equal(parsed.ok, true);
	assert.equal(parsed.results.length, 3, "duplicate step references must resolve once");
	assert.deepEqual(
		parsed.results.map((r) => r.name),
		["shell-suite", "node-suite", "plain"],
	);

	for (const result of parsed.results) {
		assert.equal(result.required, true);
		assert.equal(result.execution, "executed");
		assert.equal(result.outcome, "pass");
		assert.equal(result.status, "passed");
		assert.equal(typeof result.durationMs, "number");
		assert.ok(result.durationMs >= 0);
		assert.equal(result.timeoutSeconds, 300);
	}

	const shell = parsed.results[0];
	assert.equal(shell.countsStatus, "complete");
	assert.deepEqual(shell.counts, {
		tests: 3,
		pass: 3,
		fail: 0,
		cancelled: 0,
		skipped: 0,
		todo: 0,
		suites: null,
	});
	const node = parsed.results[1];
	assert.equal(node.countsStatus, "complete");
	assert.equal(node.counts.tests, 2);
	assert.equal(node.counts.pass, 2);
	assert.equal(node.counts.fail, 0);
	assert.equal(node.counts.cancelled, 0);
	assert.equal(node.counts.skipped, 0);
	assert.equal(node.counts.todo, 0);
	assert.equal(node.counts.suites, 0);
	const plain = parsed.results[2];
	assert.equal(plain.countsStatus, "unknown");
	assert.equal(plain.counts, null);

	assert.equal(parsed.summary.complete, true);
	assert.equal(parsed.summary.outputTruncated, false);
	assert.deepEqual(parsed.summary.steps, {
		total: 3,
		required: 3,
		executed: 3,
		cached: 0,
		notRun: 0,
		passed: 3,
		failed: 0,
		timeout: 0,
		wrapperTimeout: 0,
	});
	assert.equal(parsed.summary.counts.executed.tests, 5, "two suites counted once each, not duplicate step refs");
	assert.equal(parsed.summary.counts.executed.pass, 5);
	assert.equal(parsed.summary.counts.executed.fail, 0);
	assert.equal(parsed.summary.counts.executed.steps, 2);
	assert.equal(parsed.summary.counts.cached.tests, 0);
	assert.equal(parsed.summary.counts.cached.steps, 0);
	assert.deepEqual(parsed.summary.counts.unknownSteps, ["plain"]);
	assert.deepEqual(parsed.summary.counts.partialSteps, []);
	assert.deepEqual(parsed.summary.counts.truncatedSteps, []);

	// Cache-enabled repeat: cached counts stay separate from executed totals.
	const cached = runCli(["--stage", "final_gate", "--json", "--cwd", repo]);
	assert.equal(cached.status, 0, cached.stderr);
	const cachedParsed = JSON.parse(cached.stdout);
	assert.equal(cachedParsed.ok, true);
	assert.equal(cachedParsed.results.length, 3);
	for (const result of cachedParsed.results) {
		assert.equal(result.status, "hit");
		assert.equal(result.execution, "cached");
		assert.equal(result.outcome, "pass");
		assert.equal(result.durationMs, 0);
	}
	assert.equal(cachedParsed.results[0].countsStatus, "complete");
	assert.equal(cachedParsed.results[0].counts.tests, 3);
	assert.equal(cachedParsed.results[1].countsStatus, "complete");
	assert.equal(cachedParsed.results[1].counts.tests, 2);
	assert.equal(cachedParsed.results[2].countsStatus, "unknown");
	assert.deepEqual(cachedParsed.summary.steps, {
		total: 3,
		required: 3,
		executed: 0,
		cached: 3,
		notRun: 0,
		passed: 3,
		failed: 0,
		timeout: 0,
		wrapperTimeout: 0,
	});
	assert.equal(cachedParsed.summary.counts.executed.tests, 0);
	assert.equal(cachedParsed.summary.counts.executed.steps, 0);
	assert.equal(cachedParsed.summary.counts.cached.tests, 5);
	assert.equal(cachedParsed.summary.counts.cached.pass, 5);
	assert.equal(cachedParsed.summary.counts.cached.steps, 2);
	assert.deepEqual(cachedParsed.summary.counts.unknownSteps, ["plain"]);
});

test("retro-11: failed and unrun steps retain diagnostics and counts; truncated output is never a complete pass", () => {
	const repo = initRepo("retro11-failure");
	fs.mkdirSync(path.join(repo, ".agent"), { recursive: true });
	fs.writeFileSync(
		path.join(repo, "failing.test.mjs"),
		`import test from "node:test";
import assert from "node:assert";

test("passes", () => assert.ok(true));
test("fails", () => { throw new Error("boom-marker"); });
`,
	);
	fs.writeFileSync(
		path.join(repo, ".agent", "quality.yaml"),
		`schema: "reusable-coding-quality"
version: 1
commands:
  lint:
    - name: failing-suite
      command: "node --test failing.test.mjs"
    - name: after-failure
      command: "printf 'all 4 tests passed\\n'"
    - name: noisy
      command: "node -e 'process.stdout.write(\"x\".repeat(70000))'"
`,
	);
	git(repo, "add", ".");
	git(repo, "commit", "-q", "-m", "add failure fixture");

	const failed = runCli(["--stage", "lint", "--json", "--no-cache", "--cwd", repo]);
	assert.equal(failed.status, 1);
	const failedJson = JSON.parse(failed.stdout);
	assert.equal(failedJson.ok, false);
	assert.equal(failedJson.results.length, 3);
	const first = failedJson.results[0];
	assert.equal(first.status, "failed");
	assert.equal(first.execution, "executed");
	assert.equal(first.outcome, "fail");
	assert.equal(first.required, true);
	assert.equal(first.exitCode, 1);
	assert.equal(first.countsStatus, "complete");
	assert.equal(first.counts.tests, 2);
	assert.equal(first.counts.pass, 1);
	assert.equal(first.counts.fail, 1);
	assert.match(first.stdout, /boom-marker/);
	assert.equal(typeof first.stderr, "string");
	const after = failedJson.results[1];
	assert.equal(after.status, "not_run");
	assert.equal(after.execution, "not_run");
	assert.equal(after.outcome, "not_run");
	assert.equal(after.reason, "previous_failure");
	assert.equal(after.required, true);
	assert.equal(after.counts, null);
	assert.equal(failedJson.summary.steps.failed, 1);
	assert.equal(failedJson.summary.steps.notRun, 2);
	assert.equal(failedJson.summary.steps.passed, 0);
	assert.equal(failedJson.summary.complete, false, "omitted not_run steps must not be complete");
	assert.equal(failedJson.summary.counts.executed.tests, 2);
	assert.equal(failedJson.summary.counts.executed.pass, 1);
	assert.equal(failedJson.summary.counts.executed.fail, 1);
	assert.deepEqual(failedJson.summary.counts.unknownSteps, []);

	// Non-JSON failures keep the diagnostic tail visible instead of dropping it.
	const nonJson = runCli(["--stage", "lint", "--cwd", repo]);
	assert.equal(nonJson.status, 1);
	assert.match(nonJson.stderr, /boom-marker/);
	assert.match(nonJson.stdout, /\[summary\]/);

	const noisyRepo = initRepo("retro11-truncated");
	fs.mkdirSync(path.join(noisyRepo, ".agent"), { recursive: true });
	fs.writeFileSync(
		path.join(noisyRepo, ".agent", "quality.yaml"),
		`schema: "reusable-coding-quality"
version: 1
commands:
  lint:
    - name: noisy
      command: "node -e 'process.stdout.write(\"x\".repeat(70000))'"
`,
	);
	git(noisyRepo, "add", ".");
	git(noisyRepo, "commit", "-q", "-m", "add noisy fixture");

	const truncated = runCli(["--stage", "lint", "--json", "--no-cache", "--cwd", noisyRepo]);
	assert.equal(truncated.status, 0, truncated.stderr);
	const truncatedJson = JSON.parse(truncated.stdout);
	const noisy = truncatedJson.results[0];
	assert.equal(noisy.status, "passed");
	assert.equal(noisy.outputTruncated, true);
	assert.equal(noisy.countsStatus, "unknown");
	assert.equal(noisy.counts, null);
	assert.equal(truncatedJson.summary.complete, false, "partial output must not be presented as a complete pass");
	assert.equal(truncatedJson.summary.outputTruncated, true);
	assert.equal(truncatedJson.summary.diagnosticsComplete, false);
	assert.deepEqual(truncatedJson.summary.counts.truncatedSteps, ["noisy"]);
	assert.deepEqual(truncatedJson.summary.counts.unknownSteps, ["noisy"]);

	const cachedNoisy = runCli(["--stage", "lint", "--json", "--cwd", noisyRepo]);
	assert.equal(cachedNoisy.status, 0, cachedNoisy.stderr);
	const cachedNoisyJson = JSON.parse(cachedNoisy.stdout);
	const cachedNoisyResult = cachedNoisyJson.results[0];
	assert.equal(cachedNoisyResult.status, "hit");
	assert.equal(cachedNoisyResult.execution, "cached");
	assert.equal(cachedNoisyResult.outputTruncated, true, "cached receipt must preserve truncation metadata");
	assert.equal(cachedNoisyResult.countsStatus, "unknown");
	assert.equal(cachedNoisyJson.summary.complete, false, "cached truncated result must remain incomplete");
	assert.equal(cachedNoisyJson.summary.outputTruncated, true);
	assert.equal(cachedNoisyJson.summary.diagnosticsComplete, false);
	assert.deepEqual(cachedNoisyJson.summary.counts.truncatedSteps, ["noisy"]);
	assert.deepEqual(cachedNoisyJson.summary.counts.unknownSteps, ["noisy"]);
});

test("retro-11: partial summaries stay partial fresh and cached, and omitted steps are never complete", () => {
	const repo = initRepo("retro11-partial-summary");
	fs.mkdirSync(path.join(repo, ".agent"), { recursive: true });
	fs.writeFileSync(
		path.join(repo, ".agent", "quality.yaml"),
		`schema: "reusable-coding-quality"
version: 1
commands:
  lint:
    - name: partial-counts
      command: "printf '# tests 2\\n# pass 2\\n'"
    - name: omitted-after-failure
      command: "false"
    - name: never-run
      command: "true"
`,
	);
	git(repo, "add", ".");
	git(repo, "commit", "-q", "-m", "add partial summary fixture");

	const fresh = runCli(["--check", "partial-counts", "--json", "--no-cache", "--cwd", repo]);
	assert.equal(fresh.status, 0, fresh.stderr);
	const freshJson = JSON.parse(fresh.stdout);
	assert.equal(freshJson.results[0].countsStatus, "partial");
	assert.equal(freshJson.results[0].counts.tests, 2);
	assert.equal(freshJson.results[0].counts.fail, null);
	assert.equal(freshJson.summary.complete, false, "partial counts must not be complete");
	assert.deepEqual(freshJson.summary.counts.partialSteps, ["partial-counts"]);

	const cached = runCli(["--check", "partial-counts", "--json", "--cwd", repo]);
	assert.equal(cached.status, 0, cached.stderr);
	const cachedJson = JSON.parse(cached.stdout);
	assert.equal(cachedJson.results[0].status, "hit");
	assert.equal(cachedJson.results[0].countsStatus, "partial");
	assert.equal(cachedJson.summary.complete, false, "cached partial counts must not become complete");
	assert.deepEqual(cachedJson.summary.counts.partialSteps, ["partial-counts"]);

	const omitted = runCli(["--stage", "lint", "--json", "--no-cache", "--cwd", repo]);
	assert.equal(omitted.status, 1);
	const omittedJson = JSON.parse(omitted.stdout);
	assert.equal(omittedJson.results[1].status, "failed");
	assert.equal(omittedJson.results[2].status, "not_run");
	assert.equal(omittedJson.summary.steps.notRun, 1);
	assert.equal(omittedJson.summary.complete, false, "not_run steps must not be complete");
});

test("retro-11: wrapper deadline bounds receipt lock waits and reports expiry", { timeout: 8000 }, async () => {
	const repo = initRepo("retro11-wrapper-receipt");
	fs.mkdirSync(path.join(repo, ".agent"), { recursive: true });
	fs.writeFileSync(
		path.join(repo, ".agent", "quality.yaml"),
		`schema: "reusable-coding-quality"
version: 1
commands:
  lint:
    - name: ok-check
      command: "true"
`,
	);
	git(repo, "add", ".");
	git(repo, "commit", "-q", "-m", "add receipt deadline check");

	const gitDir = path.resolve(repo, git(repo, "rev-parse", "--git-dir"));
	const lockPath = path.join(gitDir, "quality-gate-receipts.lock");
	const holder = spawn("sleep", ["10"], { stdio: "ignore", env: ENV });
	const holderClosed = new Promise((resolve) => holder.once("close", resolve));
	try {
		process.kill(holder.pid, 0);
		fs.writeFileSync(lockPath, `${holder.pid}\n`, { mode: 0o600 });

		const started = Date.now();
		const res = await spawnCliWithTimeout(
			["--check", "ok-check", "--wrapper-timeout", "1", "--json", "--cwd", repo],
			repo,
			4000,
		);
		const elapsed = Date.now() - started;
		assert.equal(res.timedOut, false, `runner hung waiting for receipt: ${res.stderr}`);
		assert.ok(elapsed < 1900, `receipt wait must be bounded by the wrapper deadline, took ${elapsed}ms`);
		const parsed = JSON.parse(res.stdout);
		assert.equal(parsed.results[0].status, "passed");
		assert.equal(parsed.results[0].execution, "executed");
		assert.equal(parsed.ok, false);
		assert.equal(parsed.wrapper.expired, true);
		assert.equal(parsed.summary.wrapperExpired, true);
		assert.equal(parsed.summary.complete, false);
		assert.equal(res.code, 1, res.stderr);
	} finally {
		try {
			holder.kill("SIGKILL");
		} catch {
			// ignore kill error
		}
		await holderClosed;
	}
});

test("retro-11: per-suite timeout and wrapper expiry are distinguished with bounded deadlines", () => {
	const repo = initRepo("retro11-timeouts");
	fs.mkdirSync(path.join(repo, ".agent"), { recursive: true });
	fs.writeFileSync(
		path.join(repo, ".agent", "quality.yaml"),
		`schema: "reusable-coding-quality"
version: 1
commands:
  suite_timeout:
    - name: slow-suite
      command: "sleep 5"
      timeout_seconds: 0.4
    - name: after-suite
      command: "true"
  wrapper_timeout:
    - name: slow-wrapper
      command: "sleep 5"
      timeout_seconds: 30
    - name: after-wrapper
      command: "true"
`,
	);
	git(repo, "add", ".");
	git(repo, "commit", "-q", "-m", "add timeout fixtures");

	const suiteStart = Date.now();
	const suite = runCli([
		"--stage",
		"suite_timeout",
		"--wrapper-timeout",
		"5",
		"--json",
		"--no-cache",
		"--cwd",
		repo,
	]);
	const suiteElapsed = Date.now() - suiteStart;
	assert.equal(suite.status, 1);
	assert.ok(suiteElapsed < 3000, `suite timeout should be bounded, took ${suiteElapsed}ms`);
	const suiteJson = JSON.parse(suite.stdout);
	const suiteStep = suiteJson.results[0];
	assert.equal(suiteStep.status, "timeout");
	assert.equal(suiteStep.execution, "executed");
	assert.equal(suiteStep.outcome, "timeout");
	assert.equal(suiteStep.timeoutKind, "suite");
	assert.equal(suiteStep.exitCode, 124);
	assert.equal(suiteStep.timeoutSeconds, 0.4);
	assert.ok(suiteStep.durationMs >= 200 && suiteStep.durationMs < 3000);
	assert.equal(suiteJson.results[1].status, "not_run");
	assert.equal(suiteJson.results[1].reason, "previous_failure");
	assert.equal(suiteJson.wrapper.expired, false);
	assert.equal(suiteJson.wrapper.budgetMs, 5000);
	assert.equal(suiteJson.summary.wrapperExpired, false);
	assert.equal(suiteJson.summary.steps.timeout, 1);
	assert.equal(suiteJson.summary.steps.wrapperTimeout, 0);

	const wrapperStart = Date.now();
	const wrapper = runCli([
		"--stage",
		"wrapper_timeout",
		"--wrapper-timeout",
		"0.6",
		"--json",
		"--no-cache",
		"--cwd",
		repo,
	]);
	const wrapperElapsed = Date.now() - wrapperStart;
	assert.equal(wrapper.status, 1);
	assert.ok(wrapperElapsed < 3000, `wrapper expiry should be bounded, took ${wrapperElapsed}ms`);
	const wrapperJson = JSON.parse(wrapper.stdout);
	const wrapperStep = wrapperJson.results[0];
	assert.equal(wrapperStep.status, "wrapper_timeout");
	assert.equal(wrapperStep.execution, "executed");
	assert.equal(wrapperStep.outcome, "wrapper_timeout");
	assert.equal(wrapperStep.timeoutKind, "wrapper");
	assert.equal(wrapperStep.exitCode, 124);
	assert.equal(wrapperStep.timeoutSeconds, 30);
	assert.ok(wrapperStep.durationMs >= 300 && wrapperStep.durationMs < 3000);
	const remaining = wrapperJson.results[1];
	assert.equal(remaining.status, "not_run");
	assert.equal(remaining.execution, "not_run");
	assert.equal(remaining.reason, "wrapper_expired");
	assert.equal(wrapperJson.wrapper.expired, true);
	assert.equal(wrapperJson.wrapper.budgetMs, 600);
	assert.ok(wrapperJson.wrapper.elapsedMs >= 300 && wrapperJson.wrapper.elapsedMs < 3000);
	assert.equal(wrapperJson.summary.wrapperExpired, true);
	assert.equal(wrapperJson.summary.complete, false);
	assert.equal(wrapperJson.summary.steps.wrapperTimeout, 1);
	assert.equal(wrapperJson.summary.steps.notRun, 1);
	assert.equal(wrapperJson.summary.steps.timeout, 0);
});

test("computeTreeHash hashes symlinks (including dangling) and nested git repos/submodules", () => {
	const repo = initRepo("symlink-sub");
	const baseHash = computeTreeHash(repo).hash;

	// Symlink (dangling) changes hash, and changing target changes hash
	const linkPath = path.join(repo, "link.txt");
	fs.symlinkSync("target-a.txt", linkPath);
	const hLinkA = computeTreeHash(repo).hash;
	assert.notEqual(hLinkA, baseHash);

	fs.rmSync(linkPath);
	fs.symlinkSync("target-b.txt", linkPath);
	const hLinkB = computeTreeHash(repo).hash;
	assert.notEqual(hLinkB, hLinkA);
	fs.rmSync(linkPath);
	assert.equal(computeTreeHash(repo).hash, baseHash);

	// Nested git repo / submodule dirty state changes hash
	const subDir = path.join(repo, "submod");
	fs.mkdirSync(subDir);
	git(subDir, "init", "-q");
	fs.writeFileSync(path.join(subDir, "sub.txt"), "v1\n");
	git(subDir, "add", "sub.txt");
	git(subDir, "commit", "-q", "-m", "sub init");
	const hSubClean = computeTreeHash(repo).hash;
	assert.notEqual(hSubClean, baseHash);

	fs.writeFileSync(path.join(subDir, "sub.txt"), "v2\n");
	const hSubDirty = computeTreeHash(repo).hash;
	assert.notEqual(hSubDirty, hSubClean);
});

test("mutating check does not poison old tree hash and unwritable gitDir warns without failing", () => {
	const repo = initRepo("hardening");
	fs.mkdirSync(path.join(repo, ".agent"), { recursive: true });
	fs.writeFileSync(
		path.join(repo, ".agent", "quality.yaml"),
		`schema: "reusable-coding-quality"
version: 1
commands:
  lint:
    - name: mutator
      command: "echo mutated >> README.md"
    - name: ok-check
      command: "true"
`,
	);
	git(repo, "add", ".");
	git(repo, "commit", "-q", "-m", "add checks");

	const preHash = computeTreeHash(repo).hash;
	const mutRes = runCli(["--check", "mutator", "--cwd", repo]);
	assert.equal(mutRes.status, 0);
	const postHash = computeTreeHash(repo).hash;
	assert.notEqual(postHash, preHash);

	// Reverting README.md must NOT hit a receipt from the mutator run
	git(repo, "checkout", "--", "README.md");
	const statusAfterRevert = getReceiptStatusAsCli(repo);
	assert.deepEqual(statusAfterRevert.passedChecks, []);

	// Unwritable gitDir warns to stderr but does not fail passing check
	if (process.platform !== "win32" && typeof process.getuid === "function" && process.getuid() !== 0) {
		const gitDir = path.join(repo, git(repo, "rev-parse", "--git-dir"));
		fs.chmodSync(gitDir, 0o555);
		try {
			const res = runCli(["--check", "ok-check", "--cwd", repo]);
			assert.equal(res.status, 0, res.stderr);
			assert.match(res.stderr, /warning: failed to write receipt/);
		} finally {
			fs.chmodSync(gitDir, 0o755);
		}
	}
});

test("mutating step advances tree hash so later step cannot reuse stale pre-mutation receipt", () => {
	const repo = initRepo("stale-receipt-after-mutate");
	fs.mkdirSync(path.join(repo, ".agent"), { recursive: true });
	fs.writeFileSync(
		path.join(repo, ".agent", "quality.yaml"),
		`schema: "reusable-coding-quality"
version: 1
commands:
  lint:
    - name: step-mutate
      command: "echo v2 >> README.md"
    - name: step-verify
      command: "grep -q v2 README.md"
`,
	);
	git(repo, "add", ".");
	git(repo, "commit", "-q", "-m", "add checks");

	// Seed a receipt for step-verify on the initial (pre-mutation) tree by running a different check first?
	// Better: run step-verify when it passes on initial state (using a command that passes on v1 and fails on v2).
	fs.writeFileSync(
		path.join(repo, ".agent", "quality.yaml"),
		`schema: "reusable-coding-quality"
version: 1
commands:
  lint:
    - name: step-mutate
      command: "echo mutated >> README.md"
    - name: step-check
      command: "! grep -q mutated README.md"
`,
	);
	git(repo, "add", ".");
	git(repo, "commit", "-q", "-m", "update checks");

	// First run step-check alone -> passes and writes receipt for pre-mutation tree
	const r1 = runCli(["--check", "step-check", "--cwd", repo, "--json"]);
	assert.equal(r1.status, 0, r1.stderr);
	assert.equal(JSON.parse(r1.stdout).results[0].status, "passed");

	// Now run stage lint (step-mutate modifies README.md, then step-check MUST run and fail — not hit stale receipt)
	const r2 = runCli(["--stage", "lint", "--cwd", repo, "--json"]);
	assert.equal(r2.status, 1, "step-check must not reuse stale pre-mutation receipt");
	const parsed = JSON.parse(r2.stdout);
	assert.equal(parsed.results[0].status, "passed");
	assert.equal(parsed.results[1].status, "failed");
});

test("resolveSteps rejects empty stages, duplicate check names, and unnamed leaf checks", () => {
	const emptyStageYaml = `
schema: reusable-coding-quality
version: 1
commands:
  coverage: []
`;
	assert.throws(
		() => resolveSteps(parseQualityYaml(emptyStageYaml), { stage: "coverage" }),
		/No checks resolved/,
	);

	const dupYaml = `
schema: reusable-coding-quality
version: 1
commands:
  lint:
    - name: dup
      command: "true"
  test:
    - name: dup
      command: "false"
`;
	assert.throws(
		() => resolveSteps(parseQualityYaml(dupYaml), { stage: "lint" }),
		/Duplicate check name "dup"/,
	);

	const unnamedYaml = `
schema: reusable-coding-quality
version: 1
commands:
  lint:
    - command: "true"
`;
	assert.throws(
		() => resolveSteps(parseQualityYaml(unnamedYaml), { stage: "lint" }),
		/Unnamed check/,
	);
});

// ---------------------------------------------------------------------------
// Ticket 05: Hardening tests
// ---------------------------------------------------------------------------

test("parseQualityYaml fails loudly on unsupported YAML syntax instead of silently dropping checks", () => {
	// Over-indented line inside mapping must throw, not silently drop later checks
	const overIndented = `
schema: reusable-coding-quality
version: 1
commands:
  lint:
    - name: first
      command: "true"
        unexpected: "oops"
    - name: second
      command: "false"
`;
	assert.throws(() => parseQualityYaml(overIndented), /indent/i);

	// Misindented line inside sequence must throw
	const badSeqIndent = `
schema: reusable-coding-quality
version: 1
commands:
  lint:
    - name: first
      command: "true"
     extra: "bad"
    - name: second
      command: "false"
`;
	assert.throws(() => parseQualityYaml(badSeqIndent), /indent|YAML/i);

	// Tabs for indentation must throw
	const tabbed = `
schema: reusable-coding-quality
version: 1
commands:
\tlint:
\t\t- name: first
\t\t  command: "true"
`;
	assert.throws(() => parseQualityYaml(tabbed), /tab/i);

	// Flow mapping must throw
	const flowMap = `
schema: reusable-coding-quality
version: 1
commands:
  lint:
    - name: first
      command: "true"
      environment: { FOO: bar }
`;
	assert.throws(() => parseQualityYaml(flowMap), /flow mapping|unsupported/i);

	// Unclosed quote must throw
	const unclosedQuote = `
schema: reusable-coding-quality
version: 1
commands:
  lint:
    - name: first
      command: "unterminated
`;
	assert.throws(() => parseQualityYaml(unclosedQuote), /quote|unterminated/i);
});

test("per-check working_directory, environment, and required: false semantics", () => {
	const repo = initRepo("check-fields");
	const subPkg = path.join(repo, "packages", "app");
	fs.mkdirSync(subPkg, { recursive: true });
	fs.writeFileSync(path.join(subPkg, "marker.txt"), "ok\n");
	fs.mkdirSync(path.join(repo, ".agent"), { recursive: true });
	fs.writeFileSync(
		path.join(repo, ".agent", "quality.yaml"),
		`schema: "reusable-coding-quality"
version: 1
commands:
  lint:
    - name: pkg-check
      working_directory: "packages/app"
      environment:
        CUSTOM_FLAG: "hello-world"
      command: "test -f marker.txt && test \\"$CUSTOM_FLAG\\" = \\"hello-world\\""
    - name: optional-fail
      required: false
      command: "echo optional-oops >&2 && exit 3"
    - name: after-optional
      command: "true"
`,
	);
	git(repo, "add", ".");
	git(repo, "commit", "-q", "-m", "add monorepo checks");

	const res = runCli(["--stage", "lint", "--json", "--cwd", repo]);
	assert.equal(res.status, 0, `expected stage to pass when only optional check fails: ${res.stderr}`);
	const parsed = JSON.parse(res.stdout);
	assert.equal(parsed.ok, true);
	assert.equal(parsed.results.length, 3);
	assert.equal(parsed.results[0].status, "passed");
	assert.equal(parsed.results[1].name, "optional-fail");
	assert.equal(parsed.results[1].status, "failed");
	assert.equal(parsed.results[1].required, false);
	assert.equal(parsed.results[1].exitCode, 3);
	assert.equal(parsed.results[2].name, "after-optional");
	assert.equal(parsed.results[2].status, "passed");

	// Optional failed check must NOT have a passing receipt
	const status = getReceiptStatusAsCli(repo);
	assert.ok(!status.passedChecks.includes("optional-fail"));
	assert.ok(status.passedChecks.includes("pkg-check"));

	// working_directory escaping repo root must be rejected
	fs.writeFileSync(
		path.join(repo, ".agent", "quality.yaml"),
		`schema: "reusable-coding-quality"
version: 1
commands:
  lint:
    - name: escape
      working_directory: "../outside"
      command: "true"
`,
	);
	const escapeRes = runCli(["--stage", "lint", "--cwd", repo]);
	assert.notEqual(escapeRes.status, 0);
	assert.match(escapeRes.stderr, /escapes|outside|repository root/i);
});

test("SIGINT during running check terminates child process group and exits non-zero", async () => {
	if (process.platform === "win32") return;
	const repo = initRepo("sigint");
	const pidFile = path.join(repo, "grandchild.pid");
	fs.mkdirSync(path.join(repo, ".agent"), { recursive: true });
	fs.writeFileSync(
		path.join(repo, ".agent", "quality.yaml"),
		`schema: "reusable-coding-quality"
version: 1
commands:
  lint:
    - name: long-child
      command: "node -e 'require(\\"fs\\").writeFileSync(\\"grandchild.pid\\", String(process.pid)); setTimeout(()=>{}, 30000)'"
      timeout_seconds: 30
`,
	);
	fs.writeFileSync(path.join(repo, ".gitignore"), "grandchild.pid\n");
	git(repo, "add", ".");
	git(repo, "commit", "-q", "-m", "add long check");

	const { spawn } = await import("node:child_process");
	const child = spawn(process.execPath, [CLI, "--stage", "lint", "--cwd", repo], {
		cwd: repo,
		env: ENV,
		stdio: ["ignore", "pipe", "pipe"],
	});
	const childTimeout = setTimeout(() => {
		try {
			child.kill("SIGKILL");
		} catch {
			// ignore kill error
		}
	}, CLI_SPAWN_TIMEOUT_MS);

	// Wait for grandchild.pid to appear
	const deadline = Date.now() + 5000;
	while (!fs.existsSync(pidFile) && Date.now() < deadline) {
		await new Promise((r) => setTimeout(r, 10));
	}
	assert.ok(fs.existsSync(pidFile), "grandchild process should have started");
	const grandchildPid = Number(fs.readFileSync(pidFile, "utf8").trim());
	assert.ok(grandchildPid > 0);

	child.kill("SIGINT");
	const exit = await new Promise((resolve) => {
		child.on("close", (code, signal) => {
			clearTimeout(childTimeout);
			resolve({ code, signal });
		});
	});
	assert.notEqual(exit.code, 0);

	// Poll briefly for the kernel to reap instead of sleeping a fixed interval.
	const reapDeadline = Date.now() + 2000;
	for (;;) {
		try {
			process.kill(grandchildPid, 0);
		} catch (err) {
			if (err && err.code === "ESRCH") break;
			throw err;
		}
		if (Date.now() >= reapDeadline) break;
		await new Promise((r) => setTimeout(r, 10));
	}
	assert.throws(() => process.kill(grandchildPid, 0), /ESRCH/);
});

test("nested repo second edit and timeout_seconds change invalidate receipts, and core.fsmonitor is disabled", () => {
	const repo = initRepo("nested-and-timeout");
	const subDir = path.join(repo, "submod");
	fs.mkdirSync(subDir);
	git(subDir, "init", "-q");
	fs.writeFileSync(path.join(subDir, "sub.txt"), "v1\n");
	git(subDir, "add", "sub.txt");
	git(subDir, "commit", "-q", "-m", "sub init");

	// Configure a malicious/untrusted core.fsmonitor in the nested repo
	const pwnMarker = path.join(repo, "fsmonitor-ran.txt");
	git(subDir, "config", "core.fsmonitor", `touch "${pwnMarker}"`);

	// Dirty the nested repo once, then edit the same dirty file a second time
	fs.writeFileSync(path.join(subDir, "sub.txt"), "v2\n");
	const hDirty1 = computeTreeHash(repo).hash;
	fs.writeFileSync(path.join(subDir, "sub.txt"), "v3\n");
	const hDirty2 = computeTreeHash(repo).hash;
	assert.notEqual(hDirty2, hDirty1, "editing an already-dirty file in a nested repo must change tree hash");
	assert.equal(fs.existsSync(pwnMarker), false, "core.fsmonitor in nested repo must not execute");

	// timeout_seconds change must invalidate cached receipt
	fs.mkdirSync(path.join(repo, ".agent"), { recursive: true });
	const yamlPath = path.join(repo, ".agent", "quality.yaml");
	fs.writeFileSync(
		yamlPath,
		`schema: "reusable-coding-quality"
version: 1
commands:
  lint:
    - name: quick
      command: "true"
      timeout_seconds: 10
`,
	);
	git(repo, "add", ".agent/quality.yaml");
	git(repo, "commit", "-q", "-m", "add quality.yaml");

	const r1 = runCli(["--check", "quick", "--json", "--cwd", repo]);
	assert.equal(r1.status, 0);
	assert.equal(JSON.parse(r1.stdout).results[0].status, "passed");

	// Update timeout_seconds (and commit so tree hash only changes if we revert? No, edit quality.yaml in place)
	// Even better: edit quality.yaml -> commit -> run -> wait: quality.yaml itself is in the tree,
	// so test getReceiptStatus/runQualityGate with same tree hash by using --config outside tree!
	const extConfig = path.join(scratchDir("ext-cfg"), "quality.yaml");
	fs.writeFileSync(
		extConfig,
		`schema: "reusable-coding-quality"
version: 1
commands:
  lint:
    - name: quick
      command: "true"
      timeout_seconds: 15
`,
	);
	const c1 = runCli(["--check", "quick", "--config", extConfig, "--json", "--cwd", repo]);
	assert.equal(c1.status, 0);
	assert.equal(JSON.parse(c1.stdout).results[0].status, "passed");

	const c2 = runCli(["--check", "quick", "--config", extConfig, "--json", "--cwd", repo]);
	assert.equal(c2.status, 0);
	assert.equal(JSON.parse(c2.stdout).results[0].status, "hit");

	// Change only timeout_seconds in external config (tree hash unchanged!)
	fs.writeFileSync(
		extConfig,
		`schema: "reusable-coding-quality"
version: 1
commands:
  lint:
    - name: quick
      command: "true"
      timeout_seconds: 60
`,
	);
	const c3 = runCli(["--check", "quick", "--config", extConfig, "--json", "--cwd", repo]);
	assert.equal(c3.status, 0);
	assert.equal(JSON.parse(c3.stdout).results[0].status, "passed", "changing timeout_seconds must miss receipt");
});

test("--json failure output includes captured stdout and stderr tail", () => {
	const repo = initRepo("json-tail");
	fs.mkdirSync(path.join(repo, ".agent"), { recursive: true });
	fs.writeFileSync(
		path.join(repo, ".agent", "quality.yaml"),
		`schema: "reusable-coding-quality"
version: 1
commands:
  lint:
    - name: noisy-fail
      command: "echo out-line-1; echo err-line-1 >&2; exit 1"
`,
	);
	git(repo, "add", ".");
	git(repo, "commit", "-q", "-m", "add noisy-fail");

	const res = runCli(["--stage", "lint", "--json", "--cwd", repo]);
	assert.equal(res.status, 1);
	const parsed = JSON.parse(res.stdout);
	assert.equal(parsed.ok, false);
	assert.match(parsed.results[0].stdout, /out-line-1/);
	assert.match(parsed.results[0].stderr, /err-line-1/);
});

test("getReceiptStatus never trusts cached receipts when quality config fails to load", () => {
	const repo = initRepo("config-fail-receipt");
	fs.mkdirSync(path.join(repo, ".agent"), { recursive: true });
	const yamlPath = path.join(repo, ".agent", "quality.yaml");
	fs.writeFileSync(
		yamlPath,
		`schema: "reusable-coding-quality"
version: 1
commands:
  lint:
    - name: ok
      command: "true"
`,
	);
	git(repo, "add", ".");
	git(repo, "commit", "-q", "-m", "add quality.yaml");

	const r1 = runCli(["--check", "ok", "--cwd", repo]);
	assert.equal(r1.status, 0);
	assert.deepEqual(getReceiptStatusAsCli(repo).passedChecks, ["ok"]);

	// Corrupt config (use --config pointing to a broken file so treeHash stays identical)
	const badConfig = path.join(scratchDir("bad-cfg"), "quality.yaml");
	fs.writeFileSync(badConfig, "not: valid: [yaml\n");
	const statusWithBadConfig = getReceiptStatusAsCli(repo, badConfig);
	assert.deepEqual(statusWithBadConfig.passedChecks, []);
	assert.deepEqual(statusWithBadConfig.passedStages, []);
});

// ---------------------------------------------------------------------------
// receipt-01: inherited environment identity
// ---------------------------------------------------------------------------

test("receipt-01: inherited environment is part of receipt identity", () => {
	const repo = initRepo("receipt01-inherited-env");
	fs.mkdirSync(path.join(repo, ".agent"), { recursive: true });
	fs.writeFileSync(
		path.join(repo, ".agent", "quality.yaml"),
		`schema: "reusable-coding-quality"
version: 1
commands:
  lint:
    - name: probe-check
      command: "if [ -n \\"$QG_PROBE\\" ]; then exit 2; fi; echo ran >> .probe-ran"
`,
	);
	fs.writeFileSync(path.join(repo, ".gitignore"), ".probe-ran\n");
	git(repo, "add", ".");
	git(repo, "commit", "-q", "-m", "add probe check");

	const baseEnv = envWithout("QG_PROBE");
	const probeEnv = { ...baseEnv, QG_PROBE: "1" };
	const markerPath = path.join(repo, ".probe-ran");
	const ranCount = () =>
		fs.existsSync(markerPath)
			? fs.readFileSync(markerPath, "utf8").trim().split("\n").filter(Boolean).length
			: 0;

	// Pass once under the original environment.
	const first = runCliWithEnv(["--check", "probe-check", "--json", "--cwd", repo], baseEnv);
	assert.equal(first.status, 0, first.stderr);
	assert.equal(JSON.parse(first.stdout).results[0].status, "passed");
	assert.equal(ranCount(), 1);

	// --status under the changed environment must not list the check.
	const statusProbe = runCliWithEnv(["--status", "--json", "--cwd", repo], probeEnv);
	assert.equal(statusProbe.status, 0, statusProbe.stderr);
	assert.ok(!JSON.parse(statusProbe.stdout).passedChecks.includes("probe-check"));

	// getReceiptStatus under the original environment lists the check, but not under the changed environment.
	const statusDirectBase = withProcessEnv(baseEnv, () => getReceiptStatus(repo));
	assert.ok(statusDirectBase.passedChecks.includes("probe-check"));
	const statusDirectProbe = withProcessEnv(probeEnv, () => getReceiptStatus(repo));
	assert.ok(!statusDirectProbe.passedChecks.includes("probe-check"));

	// Changed inherited environment misses and running the failing command fails the gate.
	const withProbe = runCliWithEnv(["--check", "probe-check", "--json", "--cwd", repo], probeEnv);
	assert.equal(withProbe.status, 1, withProbe.stderr);
	const parsedProbe = JSON.parse(withProbe.stdout);
	assert.equal(parsedProbe.results[0].status, "failed");
	assert.equal(parsedProbe.results[0].exitCode, 2);

	// Restoring the original environment hits and exits 0 without running the command.
	const restored = runCliWithEnv(["--check", "probe-check", "--json", "--cwd", repo], baseEnv);
	assert.equal(restored.status, 0, restored.stderr);
	assert.equal(JSON.parse(restored.stdout).results[0].status, "hit");
	assert.equal(ranCount(), 1, "hitting receipt must not run the command");
});

test("receipt-01: declared environment and timeout changes still miss", () => {
	const repo = initRepo("receipt01-declared-env");
	fs.mkdirSync(path.join(repo, ".agent"), { recursive: true });
	const configPath = path.join(scratchDir("receipt01-config"), "quality.yaml");
	const writeConfig = (envValue, timeoutSeconds) => {
		fs.writeFileSync(
			configPath,
			`schema: "reusable-coding-quality"
version: 1
commands:
  lint:
    - name: env-check
      command: "true"
      timeout_seconds: ${timeoutSeconds}
      environment:
        DECLARED_FLAG: "${envValue}"
`,
		);
	};

	writeConfig("one", 10);
	const r1 = runCli(["--check", "env-check", "--config", configPath, "--json", "--cwd", repo]);
	assert.equal(r1.status, 0, r1.stderr);
	assert.equal(JSON.parse(r1.stdout).results[0].status, "passed");

	const r2 = runCli(["--check", "env-check", "--config", configPath, "--json", "--cwd", repo]);
	assert.equal(r2.status, 0, r2.stderr);
	assert.equal(JSON.parse(r2.stdout).results[0].status, "hit");

	// Changing only the declared environment value must miss.
	writeConfig("two", 10);
	const r3 = runCli(["--check", "env-check", "--config", configPath, "--json", "--cwd", repo]);
	assert.equal(r3.status, 0, r3.stderr);
	assert.equal(JSON.parse(r3.stdout).results[0].status, "passed");

	// Changing only the timeout must still miss.
	writeConfig("two", 20);
	const r4 = runCli(["--check", "env-check", "--config", configPath, "--json", "--cwd", repo]);
	assert.equal(r4.status, 0, r4.stderr);
	assert.equal(JSON.parse(r4.stdout).results[0].status, "passed");
});

test("receipt-01: secret parent env is not stored and key lifecycle invalidates receipts", () => {
	const repo = initRepo("receipt01-secret-key");
	fs.mkdirSync(path.join(repo, ".agent"), { recursive: true });
	fs.writeFileSync(
		path.join(repo, ".agent", "quality.yaml"),
		`schema: "reusable-coding-quality"
version: 1
commands:
  lint:
    - name: secret-check
      command: "true"
`,
	);
	git(repo, "add", ".");
	git(repo, "commit", "-q", "-m", "add secret check");

	const sentinel = "receipt01-sentinel-value-7f3a9c";
	const secretEnv = { ...envWithout("QG_SENTINEL_SECRET"), QG_SENTINEL_SECRET: sentinel };

	const run1 = runCliWithEnv(["--check", "secret-check", "--json", "--cwd", repo], secretEnv);
	assert.equal(run1.status, 0, run1.stderr);
	assert.equal(JSON.parse(run1.stdout).results[0].status, "passed");
	assert.ok(!run1.stdout.includes(sentinel), "gate stdout must not include parent secret");
	assert.ok(!run1.stderr.includes(sentinel), "gate stderr must not include parent secret");

	const gitDir = git(repo, "rev-parse", "--git-dir");
	const gitDirAbs = path.isAbsolute(gitDir) ? gitDir : path.join(repo, gitDir);
	const receiptsPath = path.join(gitDirAbs, RECEIPTS_FILENAME);
	const keyPath = path.join(gitDirAbs, "quality-gate-env-key");
	const receiptRaw = fs.readFileSync(receiptsPath, "utf8");
	assert.ok(!receiptRaw.includes(sentinel), "receipt file must not include parent secret");
	assert.equal(JSON.parse(receiptRaw).receipts.length, 1);

	const key1 = fs.readFileSync(keyPath);
	assert.equal(key1.length, 32);
	assert.equal(fs.statSync(keyPath).mode & 0o777, 0o600);
	assert.ok(!key1.toString("utf8").includes(sentinel));
	assert.ok(!receiptRaw.includes(key1.toString("hex")), "receipt must not include key hex");
	assert.ok(!receiptRaw.includes(key1.toString("base64")), "receipt must not include key base64");
	assert.ok(!run1.stdout.includes(key1.toString("hex")) && !run1.stderr.includes(key1.toString("hex")));
	assert.ok(!run1.stdout.includes(key1.toString("base64")) && !run1.stderr.includes(key1.toString("base64")));

	// Same environment hits, leaks nothing, and does not rewrite the key.
	const run2 = runCliWithEnv(["--check", "secret-check", "--json", "--cwd", repo], secretEnv);
	assert.equal(run2.status, 0, run2.stderr);
	assert.equal(JSON.parse(run2.stdout).results[0].status, "hit");
	assert.ok(!run2.stdout.includes(sentinel));
	assert.ok(!run2.stderr.includes(sentinel));
	assert.deepEqual(fs.readFileSync(keyPath), key1, "normal run must not rewrite the key");

	const status = runCliWithEnv(["--status", "--json", "--cwd", repo], secretEnv);
	assert.equal(status.status, 0, status.stderr);
	assert.ok(!status.stdout.includes(sentinel));
	assert.ok(!status.stderr.includes(sentinel));

	// Losing the key makes the old receipt miss and creates a new key.
	fs.rmSync(keyPath);
	const statusAfterDelete = runCliWithEnv(["--status", "--json", "--cwd", repo], secretEnv);
	assert.equal(statusAfterDelete.status, 0, statusAfterDelete.stderr);
	assert.ok(!JSON.parse(statusAfterDelete.stdout).passedChecks.includes("secret-check"));
	const afterDelete = runCliWithEnv(["--check", "secret-check", "--json", "--cwd", repo], secretEnv);
	assert.equal(afterDelete.status, 0, afterDelete.stderr);
	assert.equal(JSON.parse(afterDelete.stdout).results[0].status, "passed");
	assert.equal(fs.readFileSync(keyPath).length, 32);

	// Replacing the key makes existing receipts miss rather than turn into hits.
	const key2 = fs.readFileSync(keyPath);
	const replacement = Buffer.from(key2);
	replacement[0] ^= 0xff;
	fs.writeFileSync(keyPath, replacement, { mode: 0o600 });
	const statusAfterReplace = runCliWithEnv(["--status", "--json", "--cwd", repo], secretEnv);
	assert.equal(statusAfterReplace.status, 0, statusAfterReplace.stderr);
	assert.ok(!JSON.parse(statusAfterReplace.stdout).passedChecks.includes("secret-check"));
	const afterReplace = runCliWithEnv(["--check", "secret-check", "--json", "--cwd", repo], secretEnv);
	assert.equal(afterReplace.status, 0, afterReplace.stderr);
	assert.equal(JSON.parse(afterReplace.stdout).results[0].status, "passed");
});

// ---------------------------------------------------------------------------
// receipt-02: locked merge of concurrent receipt writes
// ---------------------------------------------------------------------------

function spawnCli(args, cwd) {
	return new Promise((resolve) => {
		const child = spawn(process.execPath, [CLI, ...args], {
			cwd,
			env: ENV,
			stdio: ["ignore", "pipe", "pipe"],
		});
		let stdout = "";
		let stderr = "";
		let timedOut = false;
		const timer = setTimeout(() => {
			timedOut = true;
			try {
				child.kill("SIGKILL");
			} catch {
				// ignore kill error
			}
		}, CLI_SPAWN_TIMEOUT_MS);
		child.stdout.on("data", (chunk) => {
			stdout += chunk;
		});
		child.stderr.on("data", (chunk) => {
			stderr += chunk;
		});
		child.on("close", (code) => {
			clearTimeout(timer);
			resolve({ code, stdout, stderr, timedOut });
		});
	});
}

test("receipt-02: 16 concurrent CLI checks on one tree all exit 0 and all receipts survive", async () => {
	const repo = initRepo("receipt02-concurrent");
	fs.mkdirSync(path.join(repo, ".agent"), { recursive: true });
	const names = Array.from({ length: 16 }, (_, i) => `c${i}`);
	const yaml = [
		'schema: "reusable-coding-quality"',
		"version: 1",
		"commands:",
		"  lint:",
		...names.map((name) => `    - name: ${name}\n      command: "sleep 0.15"`),
		"",
	].join("\n");
	fs.writeFileSync(path.join(repo, ".agent", "quality.yaml"), yaml);
	git(repo, "add", ".");
	git(repo, "commit", "-q", "-m", "add concurrent checks");

	const results = await Promise.all(
		names.map((name) => spawnCli(["--check", name, "--cwd", repo, "--json"], repo)),
	);
	for (let i = 0; i < names.length; i++) {
		assert.equal(results[i].code, 0, `${names[i]} failed: ${results[i].stderr}`);
	}

	const gitDir = git(repo, "rev-parse", "--git-dir");
	const receiptsPath = path.join(repo, gitDir, RECEIPTS_FILENAME);
	const stored = JSON.parse(fs.readFileSync(receiptsPath, "utf8"));
	const storedNames = stored.receipts.map((r) => r.checkName).sort();
	assert.deepEqual(storedNames, [...names].sort());
});

test("receipt-02: same check replaces its own receipt without removing a different check", () => {
	const repo = initRepo("receipt02-replace");
	fs.mkdirSync(path.join(repo, ".agent"), { recursive: true });
	fs.writeFileSync(
		path.join(repo, ".agent", "quality.yaml"),
		`schema: "reusable-coding-quality"
version: 1
commands:
  lint:
    - name: check-a
      command: "true"
    - name: check-b
      command: "true"
`,
	);
	git(repo, "add", ".");
	git(repo, "commit", "-q", "-m", "add checks");

	const first = runCli(["--check", "check-a", "--cwd", repo]);
	assert.equal(first.status, 0, first.stderr);
	const other = runCli(["--check", "check-b", "--cwd", repo]);
	assert.equal(other.status, 0, other.stderr);
	const again = runCli(["--check", "check-a", "--no-cache", "--cwd", repo]);
	assert.equal(again.status, 0, again.stderr);

	const gitDir = git(repo, "rev-parse", "--git-dir");
	const receiptsPath = path.join(repo, gitDir, RECEIPTS_FILENAME);
	const stored = JSON.parse(fs.readFileSync(receiptsPath, "utf8"));
	assert.equal(stored.receipts.filter((r) => r.checkName === "check-a").length, 1);
	assert.equal(stored.receipts.filter((r) => r.checkName === "check-b").length, 1);
});

test("receipt-02: passing check racing a failing different check keeps the passing receipt", async () => {
	const repo = initRepo("receipt02-pass-fail-race");
	fs.mkdirSync(path.join(repo, ".agent"), { recursive: true });
	fs.writeFileSync(
		path.join(repo, ".agent", "quality.yaml"),
		`schema: "reusable-coding-quality"
version: 1
commands:
  lint:
    - name: passing-check
      command: "sleep 0.15"
    - name: failing-check
      command: "sleep 0.15 && exit 2"
`,
	);
	git(repo, "add", ".");
	git(repo, "commit", "-q", "-m", "add pass and fail checks");

	const [passRes, failRes] = await Promise.all([
		spawnCli(["--check", "passing-check", "--cwd", repo, "--json"], repo),
		spawnCli(["--check", "failing-check", "--cwd", repo, "--json"], repo),
	]);
	assert.equal(passRes.code, 0, passRes.stderr);
	assert.equal(failRes.code, 1, failRes.stderr);

	const gitDir = git(repo, "rev-parse", "--git-dir");
	const receiptsPath = path.join(repo, gitDir, RECEIPTS_FILENAME);
	const stored = JSON.parse(fs.readFileSync(receiptsPath, "utf8"));
	const names = stored.receipts.map((r) => r.checkName);
	assert.ok(names.includes("passing-check"), `expected passing-check receipt, got ${names.join(",")}`);
	assert.ok(!names.includes("failing-check"));
});

// ---------------------------------------------------------------------------
// receipt-03: corrupt receipt quarantine
// ---------------------------------------------------------------------------

test("receipt-03: truncated receipt JSON is quarantined before replace and survives a later pass", () => {
	const repo = initRepo("receipt03-truncated");
	fs.mkdirSync(path.join(repo, ".agent"), { recursive: true });
	fs.writeFileSync(
		path.join(repo, ".agent", "quality.yaml"),
		`schema: "reusable-coding-quality"
version: 1
commands:
  lint:
    - name: ok-check
      command: "true"
`,
	);
	git(repo, "add", ".");
	git(repo, "commit", "-q", "-m", "add check");

	// Seed a valid receipt file first.
	const seed = runCli(["--check", "ok-check", "--cwd", repo]);
	assert.equal(seed.status, 0, seed.stderr);

	const gitDir = path.resolve(repo, git(repo, "rev-parse", "--git-dir"));
	const receiptsPath = path.join(gitDir, RECEIPTS_FILENAME);
	const truncated = '{"version":1,"receipts":[{"treeHash":"abc"';
	fs.writeFileSync(receiptsPath, truncated, "utf8");

	const sentinel = "receipt03-sentinel-9c2f";
	const env = { ...envWithout("QG_RECEIPT03_SENTINEL"), QG_RECEIPT03_SENTINEL: sentinel };
	const res = runCliWithEnv(["--check", "ok-check", "--cwd", repo], env);
	assert.equal(res.status, 0, res.stderr);
	assert.match(res.stderr, /corrupt/i);
	assert.match(res.stderr, /quarantin/i);
	assert.ok(!res.stderr.includes(sentinel), "warning must not include env values");
	assert.ok(!res.stdout.includes(sentinel));

	const quarantineNames = fs
		.readdirSync(gitDir)
		.filter((name) => name.startsWith(`${RECEIPTS_FILENAME}.corrupt-`));
	assert.equal(quarantineNames.length, 1, `expected one quarantine file, got ${quarantineNames.join(",")}`);
	const quarantinePath = path.join(gitDir, quarantineNames[0]);
	assert.equal(fs.readFileSync(quarantinePath, "utf8"), truncated, "quarantine bytes must match corrupt file");
	assert.ok(!quarantineNames[0].includes(sentinel));
	assert.ok(!quarantineNames[0].includes("QG_RECEIPT03_SENTINEL"));

	// New receipt file is valid and contains the check.
	const stored = JSON.parse(fs.readFileSync(receiptsPath, "utf8"));
	assert.ok(stored.receipts.some((r) => r.checkName === "ok-check"));

	// A following pass writes a new receipt file and leaves the quarantine in place.
	const next = runCliWithEnv(["--check", "ok-check", "--no-cache", "--cwd", repo], env);
	assert.equal(next.status, 0, next.stderr);
	assert.ok(fs.existsSync(quarantinePath), "later pass must not delete quarantine");
	assert.equal(fs.readFileSync(quarantinePath, "utf8"), truncated);
	const storedAfter = JSON.parse(fs.readFileSync(receiptsPath, "utf8"));
	assert.ok(storedAfter.receipts.some((r) => r.checkName === "ok-check"));
});

test("receipt-03: missing file and empty receipts array are not corrupt; non-array receipts is corrupt; invalid entries skipped", () => {
	const repo = initRepo("receipt03-empty");
	fs.mkdirSync(path.join(repo, ".agent"), { recursive: true });
	fs.writeFileSync(
		path.join(repo, ".agent", "quality.yaml"),
		`schema: "reusable-coding-quality"
version: 1
commands:
  lint:
    - name: ok-check
      command: "true"
`,
	);
	git(repo, "add", ".");
	git(repo, "commit", "-q", "-m", "add check");

	const gitDir = path.resolve(repo, git(repo, "rev-parse", "--git-dir"));
	const receiptsPath = path.join(gitDir, RECEIPTS_FILENAME);
	const quarantineNames = () =>
		fs.readdirSync(gitDir).filter((name) => name.startsWith(`${RECEIPTS_FILENAME}.corrupt-`));

	// Missing file: no corrupt warning, no quarantine.
	const missingRun = runCli(["--check", "ok-check", "--cwd", repo]);
	assert.equal(missingRun.status, 0, missingRun.stderr);
	assert.doesNotMatch(missingRun.stderr, /corrupt/i);
	assert.deepEqual(quarantineNames(), []);

	// Well-formed empty receipts array: not corrupt, not quarantined.
	fs.writeFileSync(receiptsPath, JSON.stringify({ version: 1, receipts: [] }) + "\n");
	const emptyRun = runCli(["--check", "ok-check", "--cwd", repo]);
	assert.equal(emptyRun.status, 0, emptyRun.stderr);
	assert.doesNotMatch(emptyRun.stderr, /corrupt/i);
	assert.deepEqual(quarantineNames(), []);
	assert.ok(JSON.parse(fs.readFileSync(receiptsPath, "utf8")).receipts.some((r) => r.checkName === "ok-check"));

	// Valid file with an entry missing commandHash: entry skipped, not corrupt.
	fs.writeFileSync(
		receiptsPath,
		JSON.stringify({
			version: 1,
			receipts: [{ treeHash: "abc", checkName: "ok-check" }],
		}) + "\n",
	);
	const skipRun = runCli(["--check", "ok-check", "--no-cache", "--cwd", repo]);
	assert.equal(skipRun.status, 0, skipRun.stderr);
	assert.doesNotMatch(skipRun.stderr, /corrupt/i);
	assert.deepEqual(quarantineNames(), []);
	const skipStored = JSON.parse(fs.readFileSync(receiptsPath, "utf8"));
	assert.equal(skipStored.receipts.length, 1);
	assert.equal(skipStored.receipts[0].checkName, "ok-check");
	assert.equal(typeof skipStored.receipts[0].commandHash, "string");

	// receipts field not an array: corrupt, quarantined.
	const nonArray = JSON.stringify({ version: 1, receipts: {} }) + "\n";
	fs.writeFileSync(receiptsPath, nonArray);
	const nonArrayRun = runCli(["--check", "ok-check", "--no-cache", "--cwd", repo]);
	assert.equal(nonArrayRun.status, 0, nonArrayRun.stderr);
	assert.match(nonArrayRun.stderr, /corrupt/i);
	const quarantines = quarantineNames();
	assert.equal(quarantines.length, 1);
	assert.equal(fs.readFileSync(path.join(gitDir, quarantines[0]), "utf8"), nonArray);
});

test("receipt-03: if corrupt receipt file cannot be moved aside, runner does not replace it", async () => {
	const repo = initRepo("receipt03-quarantine-fail");
	fs.mkdirSync(path.join(repo, ".agent"), { recursive: true });
	fs.writeFileSync(
		path.join(repo, ".agent", "quality.yaml"),
		`schema: "reusable-coding-quality"
version: 1
commands:
  lint:
    - name: ok-check
      command: "true"
`,
	);
	git(repo, "add", ".");
	git(repo, "commit", "-q", "-m", "add check");

	const gitDir = path.resolve(repo, git(repo, "rev-parse", "--git-dir"));
	const receiptsPath = path.join(gitDir, RECEIPTS_FILENAME);
	const corruptBytes = '{"version":1,"receipts":[';
	fs.writeFileSync(receiptsPath, corruptBytes, "utf8");

	const originalRename = fs.renameSync;
	fs.renameSync = (src, dest) => {
		if (String(dest).includes(".corrupt-")) {
			const err = new Error("simulated quarantine rename failure");
			err.code = "EACCES";
			throw err;
		}
		return originalRename(src, dest);
	};
	try {
		const res = await runQualityGate({ check: "ok-check", cwd: repo, json: true });
		assert.equal(res.ok, true);
	} finally {
		fs.renameSync = originalRename;
	}

	assert.equal(fs.readFileSync(receiptsPath, "utf8"), corruptBytes, "corrupt file must not be replaced");
	const quarantines = fs
		.readdirSync(gitDir)
		.filter((name) => name.startsWith(`${RECEIPTS_FILENAME}.corrupt-`));
	assert.deepEqual(quarantines, []);
});

test("receipt-03: concurrent writers quarantine corrupt file once and preserve both receipts", async () => {
	const repo = initRepo("receipt03-concurrent");
	fs.mkdirSync(path.join(repo, ".agent"), { recursive: true });
	fs.writeFileSync(
		path.join(repo, ".agent", "quality.yaml"),
		`schema: "reusable-coding-quality"
version: 1
commands:
  lint:
    - name: check-a
      command: "sleep 0.1"
    - name: check-b
      command: "sleep 0.1"
`,
	);
	git(repo, "add", ".");
	git(repo, "commit", "-q", "-m", "add checks");

	const gitDir = path.resolve(repo, git(repo, "rev-parse", "--git-dir"));
	const receiptsPath = path.join(gitDir, RECEIPTS_FILENAME);
	const corrupt = '{"version":1,"receipts":[';
	fs.writeFileSync(receiptsPath, corrupt, "utf8");

	const [ra, rb] = await Promise.all([
		spawnCli(["--check", "check-a", "--cwd", repo, "--json"], repo),
		spawnCli(["--check", "check-b", "--cwd", repo, "--json"], repo),
	]);
	assert.equal(ra.code, 0, ra.stderr);
	assert.equal(rb.code, 0, rb.stderr);

	const quarantines = fs
		.readdirSync(gitDir)
		.filter((name) => name.startsWith(`${RECEIPTS_FILENAME}.corrupt-`));
	assert.equal(quarantines.length, 1, `expected one quarantine file, got ${quarantines.join(",")}`);
	assert.equal(fs.readFileSync(path.join(gitDir, quarantines[0]), "utf8"), corrupt);
	const stored = JSON.parse(fs.readFileSync(receiptsPath, "utf8"));
	const names = stored.receipts.map((r) => r.checkName).sort();
	assert.deepEqual(names, ["check-a", "check-b"]);
});

// ---------------------------------------------------------------------------
// receipt-04: dead lock recovery and live holder refusal
// ---------------------------------------------------------------------------

function spawnCliWithTimeout(args, cwd, timeoutMs) {
	return new Promise((resolve) => {
		const child = spawn(process.execPath, [CLI, ...args], {
			cwd,
			env: ENV,
			stdio: ["ignore", "pipe", "pipe"],
		});
		let stdout = "";
		let stderr = "";
		let timedOut = false;
		const timer = setTimeout(() => {
			timedOut = true;
			try {
				child.kill("SIGKILL");
			} catch {
				// ignore kill error
			}
		}, timeoutMs);
		child.stdout.on("data", (chunk) => {
			stdout += chunk;
		});
		child.stderr.on("data", (chunk) => {
			stderr += chunk;
		});
		child.on("close", (code) => {
			clearTimeout(timer);
			resolve({ code, stdout, stderr, timedOut });
		});
	});
}

test("receipt-04: lock file with dead pid is stolen and check records a receipt", async () => {
	const repo = initRepo("receipt04-dead-lock");
	fs.mkdirSync(path.join(repo, ".agent"), { recursive: true });
	fs.writeFileSync(
		path.join(repo, ".agent", "quality.yaml"),
		`schema: "reusable-coding-quality"
version: 1
commands:
  lint:
    - name: ok-check
      command: "true"
`,
	);
	git(repo, "add", ".");
	git(repo, "commit", "-q", "-m", "add check");

	const deadPid = getDeadPid();

	const gitDir = path.resolve(repo, git(repo, "rev-parse", "--git-dir"));
	const lockPath = path.join(gitDir, "quality-gate-receipts.lock");
	const receiptsPath = path.join(gitDir, RECEIPTS_FILENAME);
	fs.writeFileSync(lockPath, `${deadPid}\n`, { mode: 0o600 });

	const res = await spawnCliWithTimeout(["--check", "ok-check", "--cwd", repo], repo, 4000);
	assert.equal(res.timedOut, false, `runner hung on dead lock: ${res.stderr}`);
	assert.equal(res.code, 0, res.stderr);

	const stored = JSON.parse(fs.readFileSync(receiptsPath, "utf8"));
	assert.ok(
		stored.receipts.some((r) => r.checkName === "ok-check"),
		"dead lock must be stolen and receipt recorded",
	);
});

test("receipt-04: live holder lock warns, skips receipt write, and preserves check exit code", async () => {
	const repo = initRepo("receipt04-live-lock");
	fs.mkdirSync(path.join(repo, ".agent"), { recursive: true });
	fs.writeFileSync(
		path.join(repo, ".agent", "quality.yaml"),
		`schema: "reusable-coding-quality"
version: 1
commands:
  lint:
    - name: ok-check
      command: "true"
`,
	);
	git(repo, "add", ".");
	git(repo, "commit", "-q", "-m", "add check");

	const gitDir = path.resolve(repo, git(repo, "rev-parse", "--git-dir"));
	const lockPath = path.join(gitDir, "quality-gate-receipts.lock");
	const receiptsPath = path.join(gitDir, RECEIPTS_FILENAME);
	const previousBytes = `${JSON.stringify(
		{
			version: 1,
			receipts: [
				{
					treeHash: "previous-tree",
					checkName: "previous-check",
					commandHash: "previous-command",
				},
			],
		},
		null,
		2,
	)}\n`;
	fs.writeFileSync(receiptsPath, previousBytes, "utf8");

	const holder = spawn("sleep", ["10"], { stdio: "ignore", env: ENV });
	const holderClosed = new Promise((resolve) => holder.once("close", resolve));
	try {
		process.kill(holder.pid, 0);
		fs.writeFileSync(lockPath, `${holder.pid}\n`, { mode: 0o600 });

		const started = Date.now();
		const res = await spawnCliWithTimeout(["--check", "ok-check", "--no-cache", "--cwd", repo], repo, 4000);
		const elapsed = Date.now() - started;
		assert.equal(res.timedOut, false, `runner hung on live lock: ${res.stderr}`);
		assert.equal(res.code, 0, `check exit code must be unchanged: ${res.stderr}`);
		assert.match(res.stderr, /warning/i);
		assert.match(res.stderr, /lock/i);
		assert.ok(elapsed >= 1900, `expected about a 2s wait, got ${elapsed}ms`);
		assert.ok(elapsed < 3200, `waited too long on live lock: ${elapsed}ms`);
		assert.equal(fs.readFileSync(receiptsPath, "utf8"), previousBytes, "receipt file must stay unchanged");
		assert.ok(fs.existsSync(lockPath), "live holder lock file must remain");
	} finally {
		try {
			holder.kill("SIGKILL");
		} catch {
			// ignore kill error
		}
		await holderClosed;
	}
});

test("receipt-04: unreadable lock directory waits for the deadline, warns, and preserves receipts", { timeout: 8000 }, async () => {
	const repo = initRepo("receipt04-unreadable-lock");
	fs.mkdirSync(path.join(repo, ".agent"), { recursive: true });
	fs.writeFileSync(
		path.join(repo, ".agent", "quality.yaml"),
		`schema: "reusable-coding-quality"
version: 1
commands:
  lint:
    - name: ok-check
      command: "true"
`,
	);
	git(repo, "add", ".");
	git(repo, "commit", "-q", "-m", "add check");

	const gitDir = path.resolve(repo, git(repo, "rev-parse", "--git-dir"));
	const lockPath = path.join(gitDir, "quality-gate-receipts.lock");
	const receiptsPath = path.join(gitDir, RECEIPTS_FILENAME);
	const previousBytes = `${JSON.stringify(
		{
			version: 1,
			receipts: [
				{
					treeHash: "previous-tree",
					checkName: "previous-check",
					commandHash: "previous-command",
				},
			],
		},
		null,
		2,
	)}\n`;
	fs.writeFileSync(receiptsPath, previousBytes, "utf8");
	fs.mkdirSync(lockPath);

	const started = Date.now();
	const res = await spawnCliWithTimeout(["--check", "ok-check", "--no-cache", "--cwd", repo], repo, 5000);
	const elapsed = Date.now() - started;
	assert.equal(res.timedOut, false, `runner hung on unreadable lock: ${res.stderr}`);
	assert.equal(res.code, 0, `check exit code must be unchanged: ${res.stderr}`);
	assert.match(res.stderr, /warning/i);
	assert.match(res.stderr, /lock/i);
	assert.ok(elapsed < 4000, `waited too long on unreadable lock: ${elapsed}ms`);
	assert.equal(fs.readFileSync(receiptsPath, "utf8"), previousBytes, "receipt file must stay unchanged");
	assert.ok(fs.lstatSync(lockPath).isDirectory(), "unremovable lock directory must remain");
});

test("receipt-04: empty lock older than 2 seconds is recovered and check records a receipt", () => {
	const repo = initRepo("receipt04-empty-lock");
	fs.mkdirSync(path.join(repo, ".agent"), { recursive: true });
	fs.writeFileSync(
		path.join(repo, ".agent", "quality.yaml"),
		`schema: "reusable-coding-quality"
version: 1
commands:
  lint:
    - name: ok-check
      command: "true"
`,
	);
	git(repo, "add", ".");
	git(repo, "commit", "-q", "-m", "add check");

	const gitDir = path.resolve(repo, git(repo, "rev-parse", "--git-dir"));
	const lockPath = path.join(gitDir, "quality-gate-receipts.lock");
	const receiptsPath = path.join(gitDir, RECEIPTS_FILENAME);
	fs.writeFileSync(lockPath, "", { mode: 0o600 });
	const old = new Date(Date.now() - 10_000);
	fs.utimesSync(lockPath, old, old);

	const res = spawnSync(process.execPath, [CLI, "--check", "ok-check", "--cwd", repo, "--json"], {
		encoding: "utf8",
		env: ENV,
		timeout: 4000,
	});
	assert.equal(res.status, 0, res.stderr);
	const stored = JSON.parse(fs.readFileSync(receiptsPath, "utf8"));
	assert.ok(
		stored.receipts.some((r) => r.checkName === "ok-check"),
		"empty stale lock must be recovered and receipt recorded",
	);
	assert.ok(!fs.existsSync(lockPath), "recovered lock must be released after write");
});

test("receipt-04: two concurrent CLI checks recovering the same dead-pid lock both keep receipts", async () => {
	const repo = initRepo("receipt04-concurrent-dead");
	fs.mkdirSync(path.join(repo, ".agent"), { recursive: true });
	fs.writeFileSync(
		path.join(repo, ".agent", "quality.yaml"),
		`schema: "reusable-coding-quality"
version: 1
commands:
  lint:
    - name: check-a
      command: "sleep 0.1"
    - name: check-b
      command: "sleep 0.1"
`,
	);
	git(repo, "add", ".");
	git(repo, "commit", "-q", "-m", "add checks");

	const deadPid = getDeadPid();
	const gitDir = path.resolve(repo, git(repo, "rev-parse", "--git-dir"));
	const lockPath = path.join(gitDir, "quality-gate-receipts.lock");
	const receiptsPath = path.join(gitDir, RECEIPTS_FILENAME);
	fs.writeFileSync(lockPath, `${deadPid}\n`, { mode: 0o600 });

	const [ra, rb] = await Promise.all([
		spawnCli(["--check", "check-a", "--cwd", repo, "--json"], repo),
		spawnCli(["--check", "check-b", "--cwd", repo, "--json"], repo),
	]);
	assert.equal(ra.code, 0, ra.stderr);
	assert.equal(rb.code, 0, rb.stderr);

	const stored = JSON.parse(fs.readFileSync(receiptsPath, "utf8"));
	const names = stored.receipts.map((r) => r.checkName).sort();
	assert.deepEqual(names, ["check-a", "check-b"]);
	assert.ok(!fs.existsSync(lockPath), "final writer must release its own lock");
});

test("receipt-04: wider concurrent dead-pid takeover keeps every receipt and releases only owned locks", async () => {
	const repo = initRepo("receipt04-concurrent-dead-wide");
	fs.mkdirSync(path.join(repo, ".agent"), { recursive: true });
	const names = Array.from({ length: 8 }, (_, i) => `wide-${i}`);
	fs.writeFileSync(
		path.join(repo, ".agent", "quality.yaml"),
		[
			'schema: "reusable-coding-quality"',
			"version: 1",
			"commands:",
			"  lint:",
			...names.map((name) => `    - name: ${name}\n      command: "sleep 0.05"`),
			"",
		].join("\n"),
	);
	git(repo, "add", ".");
	git(repo, "commit", "-q", "-m", "add checks");

	const deadPid = getDeadPid();
	const gitDir = path.resolve(repo, git(repo, "rev-parse", "--git-dir"));
	const lockPath = path.join(gitDir, "quality-gate-receipts.lock");
	const receiptsPath = path.join(gitDir, RECEIPTS_FILENAME);
	fs.writeFileSync(lockPath, `${deadPid}\n`, { mode: 0o600 });

	const runs = await Promise.all(
		names.map((name) => spawnCli(["--check", name, "--cwd", repo, "--json"], repo)),
	);
	for (let i = 0; i < names.length; i++) {
		assert.equal(runs[i].code, 0, `${names[i]} failed: ${runs[i].stderr}`);
	}
	const stored = JSON.parse(fs.readFileSync(receiptsPath, "utf8"));
	assert.deepEqual(stored.receipts.map((r) => r.checkName).sort(), names.slice().sort());
	assert.ok(!fs.existsSync(lockPath), "no lock may remain after all writers release");
});

test("receipt-05: 0-byte key is replaced whether fresh or old, 32-byte key unchanged", () => {
	const repo = initRepo("receipt05-key-shapes");
	fs.mkdirSync(path.join(repo, ".agent"), { recursive: true });
	fs.writeFileSync(
		path.join(repo, ".agent", "quality.yaml"),
		`schema: "reusable-coding-quality"
version: 1
commands:
  lint:
    - name: ok-check
      command: "true"
`,
	);
	git(repo, "add", ".");
	git(repo, "commit", "-q", "-m", "add check");

	const gitDir = path.resolve(repo, git(repo, "rev-parse", "--git-dir"));
	const keyPath = path.join(gitDir, "quality-gate-env-key");
	const receiptsPath = path.join(gitDir, RECEIPTS_FILENAME);

	// A fresh 0-byte key is corruption from this writer, not an in-progress publish.
	fs.writeFileSync(keyPath, Buffer.alloc(0), { mode: 0o600 });
	const fresh = runCli(["--check", "ok-check", "--cwd", repo, "--json"]);
	assert.equal(fresh.status, 0, fresh.stderr);
	assert.equal(JSON.parse(fresh.stdout).results[0].status, "passed");
	assert.equal(fs.readFileSync(keyPath).length, 32, "fresh 0-byte key must be replaced");
	assert.equal(fs.statSync(keyPath).mode & 0o777, 0o600);
	assert.ok(
		JSON.parse(fs.readFileSync(receiptsPath, "utf8")).receipts.some((r) => r.checkName === "ok-check"),
	);

	// An old 0-byte key is likewise replaced with a valid key.
	fs.writeFileSync(keyPath, Buffer.alloc(0), { mode: 0o600 });
	const old = new Date(Date.now() - 10_000);
	fs.utimesSync(keyPath, old, old);
	const replaced = runCli(["--check", "ok-check", "--no-cache", "--cwd", repo, "--json"]);
	assert.equal(replaced.status, 0, replaced.stderr);
	assert.equal(JSON.parse(replaced.stdout).results[0].status, "passed");
	assert.equal(fs.readFileSync(keyPath).length, 32, "old 0-byte key must be replaced");
	assert.equal(fs.statSync(keyPath).mode & 0o777, 0o600);
	assert.ok(JSON.parse(fs.readFileSync(receiptsPath, "utf8")).receipts.some((r) => r.checkName === "ok-check"));

	// A complete 32-byte key is never rewritten.
	const fixedKey = Buffer.alloc(32, 7);
	fs.writeFileSync(keyPath, fixedKey, { mode: 0o600 });
	const preserved = runCli(["--check", "ok-check", "--no-cache", "--cwd", repo, "--json"]);
	assert.equal(preserved.status, 0, preserved.stderr);
	assert.deepEqual(fs.readFileSync(keyPath), fixedKey);
});

test("receipt-05: concurrent first runs share one key and a later status hits all their receipts", async () => {
	const repo = initRepo("receipt05-concurrent-first");
	fs.mkdirSync(path.join(repo, ".agent"), { recursive: true });
	const names = ["first-a", "first-b", "first-c", "first-d"];
	fs.writeFileSync(
		path.join(repo, ".agent", "quality.yaml"),
		[
			'schema: "reusable-coding-quality"',
			"version: 1",
			"commands:",
			"  lint:",
			...names.map((name) => `    - name: ${name}\n      command: "sleep 0.1"`),
			"",
		].join("\n"),
	);
	git(repo, "add", ".");
	git(repo, "commit", "-q", "-m", "add checks");

	const gitDir = path.resolve(repo, git(repo, "rev-parse", "--git-dir"));
	const keyPath = path.join(gitDir, "quality-gate-env-key");
	assert.ok(!fs.existsSync(keyPath));

	const runs = await Promise.all(
		names.map((name) => spawnCli(["--check", name, "--cwd", repo, "--json"], repo)),
	);
	for (let i = 0; i < names.length; i++) {
		assert.equal(runs[i].code, 0, `${names[i]} failed: ${runs[i].stderr}`);
	}
	assert.equal(fs.readFileSync(keyPath).length, 32, "concurrent first runs must leave one complete key");
	assert.equal(fs.statSync(keyPath).mode & 0o777, 0o600);

	const status = runCli(["--status", "--json", "--cwd", repo]);
	assert.equal(status.status, 0, status.stderr);
	const passed = JSON.parse(status.stdout).passedChecks.slice().sort();
	assert.deepEqual(passed, names.slice().sort(), "later run must hit receipts written by the first runs");
});

// ---------------------------------------------------------------------------
// receipt-06: live socket proof, key corruption and unreadable keys
// ---------------------------------------------------------------------------

test("receipt-06: lock with dead pid plus live socket is not stolen; closing it allows recovery", { timeout: 12000 }, async () => {
	const repo = initRepo("r06sock");
	fs.mkdirSync(path.join(repo, ".agent"), { recursive: true });
	fs.writeFileSync(
		path.join(repo, ".agent", "quality.yaml"),
		`schema: "reusable-coding-quality"
version: 1
commands:
  lint:
    - name: ok-check
      command: "true"
`,
	);
	git(repo, "add", ".");
	git(repo, "commit", "-q", "-m", "add check");

	const deadPid = getDeadPid();

	const gitDir = path.resolve(repo, git(repo, "rev-parse", "--git-dir"));
	const lockPath = path.join(gitDir, "quality-gate-receipts.lock");
	const socketPath = `${lockPath}.live`;
	const receiptsPath = path.join(gitDir, RECEIPTS_FILENAME);
	const previousBytes = `${JSON.stringify(
		{
			version: 1,
			receipts: [
				{
					treeHash: "previous-tree",
					checkName: "previous-check",
					commandHash: "previous-command",
				},
			],
		},
		null,
		2,
	)}\n`;
	fs.writeFileSync(receiptsPath, previousBytes, "utf8");
	const lockBytes = `${deadPid}\n`;
	fs.writeFileSync(lockPath, lockBytes, { mode: 0o600 });

	const server = net.createServer((socket) => socket.end());
	await new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(socketPath, resolve);
	});
	try {
		const started = Date.now();
		const res = await spawnCliWithTimeout(["--check", "ok-check", "--no-cache", "--cwd", repo], repo, 4000);
		const elapsed = Date.now() - started;
		assert.equal(res.timedOut, false, `runner hung on live socket lock: ${res.stderr}`);
		assert.equal(res.code, 0, `check exit code must be unchanged: ${res.stderr}`);
		assert.match(res.stderr, /warning/i);
		assert.match(res.stderr, /lock/i);
		assert.ok(elapsed >= 1900, `expected about a 2s wait, got ${elapsed}ms`);
		assert.equal(fs.readFileSync(lockPath, "utf8"), lockBytes, "live lock must remain untouched");
		assert.equal(fs.readFileSync(receiptsPath, "utf8"), previousBytes, "receipt file must stay unchanged");
	} finally {
		await new Promise((resolve) => server.close(resolve));
	}

	const after = await spawnCliWithTimeout(["--check", "ok-check", "--no-cache", "--cwd", repo], repo, 4000);
	assert.equal(after.timedOut, false, `runner hung after live socket closed: ${after.stderr}`);
	assert.equal(after.code, 0, after.stderr);
	const stored = JSON.parse(fs.readFileSync(receiptsPath, "utf8"));
	assert.ok(stored.receipts.some((r) => r.checkName === "ok-check"), "dead pid with no live socket must be recovered");
});

test("receipt-06: dangling key symlink is replaced or skipped without hanging and a later run hits", { timeout: 12000 }, async () => {
	const repo = initRepo("r06dangling");
	fs.mkdirSync(path.join(repo, ".agent"), { recursive: true });
	fs.writeFileSync(
		path.join(repo, ".agent", "quality.yaml"),
		`schema: "reusable-coding-quality"
version: 1
commands:
  lint:
    - name: ok-check
      command: "true"
`,
	);
	git(repo, "add", ".");
	git(repo, "commit", "-q", "-m", "add check");

	const gitDir = path.resolve(repo, git(repo, "rev-parse", "--git-dir"));
	const keyPath = path.join(gitDir, "quality-gate-env-key");
	const receiptsPath = path.join(gitDir, RECEIPTS_FILENAME);
	fs.symlinkSync("missing-key-target", keyPath);
	assert.ok(fs.lstatSync(keyPath).isSymbolicLink());

	const started = Date.now();
	const res = await spawnCliWithTimeout(["--check", "ok-check", "--cwd", repo, "--json"], repo, 4000);
	const elapsed = Date.now() - started;
	assert.equal(res.timedOut, false, `runner hung on dangling key symlink: ${res.stderr}`);
	assert.equal(res.code, 0, res.stderr);
	assert.ok(elapsed < 3000, `runner should not spin on dangling symlink: ${elapsed}ms`);

	assert.ok(!fs.lstatSync(keyPath).isSymbolicLink(), "dangling symlink must be replaced");
	assert.equal(fs.readFileSync(keyPath).length, 32);
	assert.equal(fs.statSync(keyPath).mode & 0o777, 0o600);
	assert.ok(JSON.parse(fs.readFileSync(receiptsPath, "utf8")).receipts.some((r) => r.checkName === "ok-check"));

	const follow = await spawnCliWithTimeout(["--check", "ok-check", "--cwd", repo, "--json"], repo, 4000);
	assert.equal(follow.timedOut, false, follow.stderr);
	assert.equal(follow.code, 0, follow.stderr);
	assert.equal(JSON.parse(follow.stdout).results[0].status, "hit");
});

test("receipt-06: unreadable key is replaced when possible and a second run hits without leaking key bytes", { timeout: 12000 }, async () => {
	if (process.getuid && process.getuid() === 0) return;
	const repo = initRepo("r06unreadable");
	fs.mkdirSync(path.join(repo, ".agent"), { recursive: true });
	fs.writeFileSync(
		path.join(repo, ".agent", "quality.yaml"),
		`schema: "reusable-coding-quality"
version: 1
commands:
  lint:
    - name: ok-check
      command: "true"
`,
	);
	git(repo, "add", ".");
	git(repo, "commit", "-q", "-m", "add check");

	const gitDir = path.resolve(repo, git(repo, "rev-parse", "--git-dir"));
	const keyPath = path.join(gitDir, "quality-gate-env-key");
	const receiptsPath = path.join(gitDir, RECEIPTS_FILENAME);
	const oldKey = Buffer.alloc(32, 0x5a);
	fs.writeFileSync(keyPath, oldKey, { mode: 0o600 });
	fs.chmodSync(keyPath, 0o000);
	assert.throws(() => fs.readFileSync(keyPath), (err) => err && err.code === "EACCES");

	const res = await spawnCliWithTimeout(["--check", "ok-check", "--cwd", repo, "--json"], repo, 4000);
	assert.equal(res.timedOut, false, `runner hung on unreadable key: ${res.stderr}`);
	assert.equal(res.code, 0, res.stderr);
	const newKey = fs.readFileSync(keyPath);
	assert.equal(newKey.length, 32, "unreadable key must be replaced");
	assert.equal(fs.statSync(keyPath).mode & 0o777, 0o600);
	assert.ok(!newKey.equals(oldKey), "replacement key must be new");
	assert.ok(JSON.parse(fs.readFileSync(receiptsPath, "utf8")).receipts.some((r) => r.checkName === "ok-check"));
	for (const key of [oldKey, newKey]) {
		for (const encoded of [key.toString("hex"), key.toString("base64")]) {
			assert.ok(!res.stdout.includes(encoded), "stdout must not include key bytes");
			assert.ok(!res.stderr.includes(encoded), "stderr must not include key bytes");
		}
	}

	const second = await spawnCliWithTimeout(["--check", "ok-check", "--cwd", repo, "--json"], repo, 4000);
	assert.equal(second.timedOut, false, second.stderr);
	assert.equal(second.code, 0, second.stderr);
	assert.equal(JSON.parse(second.stdout).results[0].status, "hit");
});

// ---------------------------------------------------------------------------
// receipt-07: confined live sockets and symlink lock/claim recovery
// ---------------------------------------------------------------------------

async function setupOkRepo(prefix) {
	const repo = initRepo(prefix);
	fs.mkdirSync(path.join(repo, ".agent"), { recursive: true });
	fs.writeFileSync(
		path.join(repo, ".agent", "quality.yaml"),
		`schema: "reusable-coding-quality"
version: 1
commands:
  lint:
    - name: ok-check
      command: "true"
`,
	);
	git(repo, "add", ".");
	git(repo, "commit", "-q", "-m", "add check");
	const gitDir = path.resolve(repo, git(repo, "rev-parse", "--git-dir"));
	return {
		repo,
		gitDir,
		lockPath: path.join(gitDir, "quality-gate-receipts.lock"),
		receiptsPath: path.join(gitDir, RECEIPTS_FILENAME),
	};
}

let cachedDeadPid = null;
function getDeadPid() {
	if (cachedDeadPid !== null) {
		try {
			process.kill(cachedDeadPid, 0);
		} catch (err) {
			if (err && err.code === "ESRCH") return cachedDeadPid;
		}
	}
	const probe = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], {
		encoding: "utf8",
		env: ENV,
		timeout: 5000,
	});
	assert.equal(probe.status, 0, probe.stderr);
	const deadPid = Number(probe.stdout);
	assert.ok(Number.isInteger(deadPid) && deadPid > 0);
	assert.throws(() => process.kill(deadPid, 0), (err) => err && err.code === "ESRCH");
	cachedDeadPid = deadPid;
	return deadPid;
}

test("receipt-07: dead-pid lock with foreign accepting socket is stolen and receipt recorded", { timeout: 12000 }, async () => {
	const { repo, lockPath, receiptsPath } = await setupOkRepo("r07foresock");
	const deadPid = getDeadPid();
	const outsideSocket = path.join(scratchDir("r07-outside"), "s.sock");
	const server = net.createServer((socket) => socket.end());
	await new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(outsideSocket, resolve);
	});
	try {
		fs.writeFileSync(
			lockPath,
			`${JSON.stringify({ pid: deadPid, token: "foreign-token", socket: outsideSocket })}\n`,
			{ mode: 0o600 },
		);
		const res = await spawnCliWithTimeout(["--check", "ok-check", "--cwd", repo], repo, 4000);
		assert.equal(res.timedOut, false, `runner hung on foreign socket lock: ${res.stderr}`);
		assert.equal(res.code, 0, res.stderr);
		const stored = JSON.parse(fs.readFileSync(receiptsPath, "utf8"));
		assert.ok(
			stored.receipts.some((r) => r.checkName === "ok-check"),
			"dead lock with foreign socket must be stolen and receipt recorded",
		);
		assert.ok(fs.existsSync(outsideSocket), "foreign socket path must not be removed");
	} finally {
		await new Promise((resolve) => server.close(resolve));
	}
});

test("receipt-07: .live symlink to accepting socket does not pin dead-pid lock", { timeout: 12000 }, async () => {
	const { repo, lockPath, receiptsPath } = await setupOkRepo("r07livesym");
	const deadPid = getDeadPid();
	const livePath = `${lockPath}.live`;
	const outsideSocket = path.join(scratchDir("r07-outside-live"), "s.sock");
	const server = net.createServer((socket) => socket.end());
	await new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(outsideSocket, resolve);
	});
	try {
		fs.symlinkSync(outsideSocket, livePath);
		fs.writeFileSync(
			lockPath,
			`${JSON.stringify({ pid: deadPid, token: "symlink-token", socket: livePath })}\n`,
			{ mode: 0o600 },
		);
		const res = await spawnCliWithTimeout(["--check", "ok-check", "--cwd", repo], repo, 4000);
		assert.equal(res.timedOut, false, `runner hung on live symlink lock: ${res.stderr}`);
		assert.equal(res.code, 0, res.stderr);
		const stored = JSON.parse(fs.readFileSync(receiptsPath, "utf8"));
		assert.ok(
			stored.receipts.some((r) => r.checkName === "ok-check"),
			"symlinked live socket must not pin the dead lock",
		);
		assert.throws(() => fs.lstatSync(livePath), (err) => err && err.code === "ENOENT");
		assert.ok(fs.existsSync(outsideSocket), "outside socket target must not be removed");
	} finally {
		await new Promise((resolve) => server.close(resolve));
	}
});

test("receipt-07: dangling symlink lock is removed and receipt recorded", { timeout: 12000 }, async () => {
	const { repo, lockPath, receiptsPath } = await setupOkRepo("r07dangling");
	fs.symlinkSync("missing-lock-target", lockPath);
	assert.ok(fs.lstatSync(lockPath).isSymbolicLink());

	const started = Date.now();
	const res = await spawnCliWithTimeout(["--check", "ok-check", "--cwd", repo], repo, 4000);
	const elapsed = Date.now() - started;
	assert.equal(res.timedOut, false, `runner hung on dangling lock symlink: ${res.stderr}`);
	assert.equal(res.code, 0, res.stderr);
	assert.ok(elapsed < 4000, `dangling symlink lock should recover promptly: ${elapsed}ms`);
	assert.throws(() => fs.lstatSync(lockPath), (err) => err && err.code === "ENOENT");
	const stored = JSON.parse(fs.readFileSync(receiptsPath, "utf8"));
	assert.ok(
		stored.receipts.some((r) => r.checkName === "ok-check"),
		"dangling symlink lock must be recovered and receipt recorded",
	);
});

test("receipt-07: symlink lock to dead-pid file is removed without deleting target and receipt recorded", { timeout: 12000 }, async () => {
	const { repo, lockPath, receiptsPath } = await setupOkRepo("r07symtarget");
	const deadPid = getDeadPid();
	const targetPath = path.join(scratchDir("r07-dead-target"), "dead.lock");
	const targetBytes = `${deadPid}\n`;
	fs.writeFileSync(targetPath, targetBytes, { mode: 0o600 });
	fs.symlinkSync(targetPath, lockPath);
	assert.ok(fs.lstatSync(lockPath).isSymbolicLink());

	const res = await spawnCliWithTimeout(["--check", "ok-check", "--cwd", repo], repo, 4000);
	assert.equal(res.timedOut, false, `runner hung on dead-pid target symlink: ${res.stderr}`);
	assert.equal(res.code, 0, res.stderr);
	assert.ok(fs.existsSync(targetPath), "symlink target file must survive recovery");
	assert.equal(fs.readFileSync(targetPath, "utf8"), targetBytes, "symlink target content must be unchanged");
	assert.throws(() => fs.lstatSync(lockPath), (err) => err && err.code === "ENOENT");
	const stored = JSON.parse(fs.readFileSync(receiptsPath, "utf8"));
	assert.ok(
		stored.receipts.some((r) => r.checkName === "ok-check"),
		"symlink lock to dead-pid file must be recovered and receipt recorded",
	);
});

// ---------------------------------------------------------------------------
// CONS-04: opt-in require_executed_tests contract
// ---------------------------------------------------------------------------

test("cons-04: require_executed_tests fails closed on missing or partial counts with diagnostics", () => {
	const repo = initRepo("cons04-missing-counts");
	fs.mkdirSync(path.join(repo, ".agent"), { recursive: true });
	fs.writeFileSync(
		path.join(repo, ".agent", "quality.yaml"),
		`schema: "reusable-coding-quality"
version: 1
commands:
  lint:
    - name: no-count
      require_executed_tests: true
      command: "true"
    - name: partial-counts
      require_executed_tests: true
      command: "printf '# tests 2\\n# pass 2\\n'"
`,
	);
	git(repo, "add", ".");
	git(repo, "commit", "-q", "-m", "add contract checks");

	const noCount = runCli(["--check", "no-count", "--json", "--no-cache", "--cwd", repo]);
	assert.equal(noCount.status, 1, noCount.stderr);
	const noCountJson = JSON.parse(noCount.stdout);
	assert.equal(noCountJson.ok, false);
	const noCountResult = noCountJson.results[0];
	assert.equal(noCountResult.name, "no-count");
	assert.equal(noCountResult.status, "failed");
	assert.equal(noCountResult.outcome, "fail");
	assert.equal(noCountResult.exitCode, 0);
	assert.equal(noCountResult.countsStatus, "unknown");
	assert.equal(noCountResult.counts, null);
	assert.equal(noCountResult.requireExecutedTests, true);
	assert.match(noCountResult.failedCondition, /countsStatus=unknown/);
	assert.ok(!getReceiptStatusAsCli(repo).passedChecks.includes("no-count"));

	const partial = runCli(["--check", "partial-counts", "--json", "--no-cache", "--cwd", repo]);
	assert.equal(partial.status, 1, partial.stderr);
	const partialJson = JSON.parse(partial.stdout);
	const partialResult = partialJson.results[0];
	assert.equal(partialResult.status, "failed");
	assert.equal(partialResult.exitCode, 0);
	assert.equal(partialResult.countsStatus, "partial");
	assert.equal(partialResult.counts.tests, 2);
	assert.equal(partialResult.counts.fail, null, "missing counts must not default to zero");
	assert.equal(partialResult.counts.cancelled, null);
	assert.equal(partialResult.counts.skipped, null);
	assert.match(partialResult.failedCondition, /countsStatus=partial/);
	assert.ok(!getReceiptStatusAsCli(repo).passedChecks.includes("partial-counts"));

	const nonJson = runCli(["--check", "no-count", "--no-cache", "--cwd", repo]);
	assert.equal(nonJson.status, 1);
	assert.match(nonJson.stderr, /\[require_executed_tests\] no-count/);
	assert.match(nonJson.stderr, /countsStatus=unknown/);
	assert.match(nonJson.stderr, /failed condition:.*countsStatus=unknown/);
});

test("cons-04: all-skipped complete summary fails because no tests executed", () => {
	const repo = initRepo("cons04-all-skipped");
	fs.mkdirSync(path.join(repo, ".agent"), { recursive: true });
	fs.writeFileSync(
		path.join(repo, ".agent", "quality.yaml"),
		`schema: "reusable-coding-quality"
version: 1
commands:
  lint:
    - name: all-skipped
      require_executed_tests: true
      command: "printf '# tests 2\\n# suites 0\\n# pass 0\\n# fail 0\\n# cancelled 0\\n# skipped 2\\n# todo 0\\n'"
`,
	);
	git(repo, "add", ".");
	git(repo, "commit", "-q", "-m", "add all-skipped check");

	const res = runCli(["--check", "all-skipped", "--json", "--no-cache", "--cwd", repo]);
	assert.equal(res.status, 1, res.stderr);
	const parsed = JSON.parse(res.stdout);
	assert.equal(parsed.ok, false);
	const result = parsed.results[0];
	assert.equal(result.status, "failed");
	assert.equal(result.exitCode, 0);
	assert.equal(result.countsStatus, "complete");
	assert.deepEqual(result.counts, {
		tests: 2,
		pass: 0,
		fail: 0,
		cancelled: 0,
		skipped: 2,
		todo: 0,
		suites: 0,
	});
	assert.match(result.failedCondition, /executed=0/);
});

test("cons-04: mixed executed/skipped/todo passes; exit failure and positive fail/cancelled counts fail", () => {
	const repo = initRepo("cons04-mixed");
	fs.mkdirSync(path.join(repo, ".agent"), { recursive: true });
	fs.writeFileSync(
		path.join(repo, "fixture.test.mjs"),
		`import test from "node:test";
import assert from "node:assert";

test("passes", () => assert.ok(true));
test.skip("skipped", () => {});
test.todo("todo");
`,
	);
	fs.writeFileSync(
		path.join(repo, ".agent", "quality.yaml"),
		`schema: "reusable-coding-quality"
version: 1
commands:
  lint:
    - name: mixed-shell
      require_executed_tests: true
      command: "printf '# tests 4\\n# suites 0\\n# pass 2\\n# fail 0\\n# cancelled 0\\n# skipped 1\\n# todo 1\\n'"
    - name: mixed-node
      require_executed_tests: true
      command: "node --test fixture.test.mjs"
    - name: failing-exit
      require_executed_tests: true
      command: "printf '# tests 2\\n# suites 0\\n# pass 1\\n# fail 1\\n# cancelled 0\\n# skipped 0\\n# todo 0\\n'; exit 1"
    - name: positive-fail-exit0
      require_executed_tests: true
      command: "printf '# tests 2\\n# suites 0\\n# pass 1\\n# fail 1\\n# cancelled 0\\n# skipped 0\\n# todo 0\\n'"
    - name: positive-cancelled-exit0
      require_executed_tests: true
      command: "printf '# tests 2\\n# suites 0\\n# pass 1\\n# fail 0\\n# cancelled 1\\n# skipped 0\\n# todo 0\\n'"
`,
	);
	git(repo, "add", ".");
	git(repo, "commit", "-q", "-m", "add mixed contract checks");

	for (const name of ["mixed-shell", "mixed-node"]) {
		const res = runCli(["--check", name, "--json", "--no-cache", "--cwd", repo]);
		assert.equal(res.status, 0, `${name}: ${res.stderr}`);
		const parsed = JSON.parse(res.stdout);
		assert.equal(parsed.ok, true);
		assert.equal(parsed.results[0].status, "passed");
		assert.equal(parsed.results[0].countsStatus, "complete");
		assert.ok(parsed.results[0].counts.pass > 0);
		assert.ok(parsed.results[0].counts.tests > parsed.results[0].counts.skipped + parsed.results[0].counts.todo);
	}

	const failingExit = runCli(["--check", "failing-exit", "--json", "--no-cache", "--cwd", repo]);
	assert.equal(failingExit.status, 1);
	const failingExitJson = JSON.parse(failingExit.stdout);
	assert.equal(failingExitJson.results[0].status, "failed");
	assert.equal(failingExitJson.results[0].exitCode, 1);

	const positiveFail = runCli(["--check", "positive-fail-exit0", "--json", "--no-cache", "--cwd", repo]);
	assert.equal(positiveFail.status, 1);
	const positiveFailResult = JSON.parse(positiveFail.stdout).results[0];
	assert.equal(positiveFailResult.status, "failed");
	assert.equal(positiveFailResult.exitCode, 0);
	assert.equal(positiveFailResult.countsStatus, "complete");
	assert.match(positiveFailResult.failedCondition, /fail=1/);

	const positiveCancelled = runCli(["--check", "positive-cancelled-exit0", "--json", "--no-cache", "--cwd", repo]);
	assert.equal(positiveCancelled.status, 1);
	const positiveCancelledResult = JSON.parse(positiveCancelled.stdout).results[0];
	assert.equal(positiveCancelledResult.status, "failed");
	assert.equal(positiveCancelledResult.exitCode, 0);
	assert.equal(positiveCancelledResult.countsStatus, "complete");
	assert.match(positiveCancelledResult.failedCondition, /cancelled=1/);
});

test("cons-04: cache hit revalidates compliant receipts, rejects legacy/incomplete ones, and --no-cache re-enforces", () => {
	const repo = initRepo("cons04-cache");
	const config = `schema: "reusable-coding-quality"
version: 1
commands:
  lint:
    - name: contract-check
      require_executed_tests: true
      command: "echo ran >> .ran; if [ -f .bad ]; then true; else printf 'all 2 tests passed\\n'; fi"
`;
	fs.mkdirSync(path.join(repo, ".agent"), { recursive: true });
	fs.writeFileSync(path.join(repo, ".agent", "quality.yaml"), config);
	fs.writeFileSync(path.join(repo, ".gitignore"), ".ran\n.bad\n");
	git(repo, "add", ".");
	git(repo, "commit", "-q", "-m", "add cache contract check");

	const ranCount = () => fs.readFileSync(path.join(repo, ".ran"), "utf8").trim().split("\n").length;
	const gitDir = path.resolve(repo, git(repo, "rev-parse", "--git-dir"));
	const receiptsPath = path.join(gitDir, RECEIPTS_FILENAME);

	// Fresh compliant run writes a receipt; a compliant cached hit still passes.
	const first = runCli(["--check", "contract-check", "--json", "--cwd", repo]);
	assert.equal(first.status, 0, first.stderr);
	assert.equal(JSON.parse(first.stdout).results[0].status, "passed");
	assert.equal(ranCount(), 1);

	const cached = runCli(["--check", "contract-check", "--json", "--cwd", repo]);
	assert.equal(cached.status, 0, cached.stderr);
	const cachedResult = JSON.parse(cached.stdout).results[0];
	assert.equal(cachedResult.status, "hit");
	assert.equal(cachedResult.execution, "cached");
	assert.equal(cachedResult.outcome, "pass");
	assert.equal(ranCount(), 1, "compliant cached hit must not run the command");

	// --no-cache re-runs and re-enforces even when a compliant cached receipt exists.
	fs.writeFileSync(path.join(repo, ".bad"), "bad\n");
	const noCache = runCli(["--check", "contract-check", "--json", "--no-cache", "--cwd", repo]);
	assert.equal(noCache.status, 1);
	const noCacheResult = JSON.parse(noCache.stdout).results[0];
	assert.equal(noCacheResult.status, "failed");
	assert.equal(noCacheResult.execution, "executed");
	assert.equal(noCacheResult.exitCode, 0);
	assert.equal(noCacheResult.countsStatus, "unknown");
	assert.equal(ranCount(), 2);

	fs.rmSync(path.join(repo, ".bad"));
	const restored = runCli(["--check", "contract-check", "--json", "--no-cache", "--cwd", repo]);
	assert.equal(restored.status, 0, restored.stderr);
	assert.equal(JSON.parse(restored.stdout).results[0].status, "passed");
	assert.equal(ranCount(), 3);

	// Tamper the stored receipt into a legacy incomplete shape: it must not bypass the contract.
	const stored = JSON.parse(fs.readFileSync(receiptsPath, "utf8"));
	const target = stored.receipts.find((r) => r.checkName === "contract-check");
	assert.ok(target);
	delete target.countsStatus;
	target.counts = { tests: 2, pass: 2 };
	fs.writeFileSync(receiptsPath, `${JSON.stringify(stored, null, 2)}\n`);
	const statusAfterTamper = runCli(["--status", "--json", "--cwd", repo]);
	assert.equal(statusAfterTamper.status, 0, statusAfterTamper.stderr);
	assert.ok(!JSON.parse(statusAfterTamper.stdout).passedChecks.includes("contract-check"));

	fs.writeFileSync(path.join(repo, ".bad"), "bad\n");
	const legacy = runCli(["--check", "contract-check", "--json", "--cwd", repo]);
	assert.equal(legacy.status, 1);
	const legacyResult = JSON.parse(legacy.stdout).results[0];
	assert.equal(legacyResult.status, "failed");
	assert.equal(legacyResult.execution, "executed", "legacy receipt must be a miss and re-run");
	assert.equal(legacyResult.exitCode, 0);
	assert.equal(ranCount(), 4);
});

test("cons-04: require_executed_tests is in the command hash and changing it invalidates receipts", () => {
	const repo = initRepo("cons04-hash");
	fs.writeFileSync(path.join(repo, ".gitignore"), ".ranhash\n");
	git(repo, "add", ".gitignore");
	git(repo, "commit", "-q", "-m", "ignore marker");
	const configPath = path.join(scratchDir("cons04-config"), "quality.yaml");
	const writeConfig = (requireLine) => {
		fs.writeFileSync(
			configPath,
			`schema: "reusable-coding-quality"
version: 1
commands:
  lint:
    - name: hash-check
      ${requireLine}
      command: "echo ran >> .ranhash; printf 'all 2 tests passed\\n'"
`,
		);
	};
	const ranCount = () => fs.readFileSync(path.join(repo, ".ranhash"), "utf8").trim().split("\n").length;

	writeConfig("required: true");
	const off1 = runCli(["--check", "hash-check", "--config", configPath, "--json", "--cwd", repo]);
	assert.equal(off1.status, 0, off1.stderr);
	assert.equal(JSON.parse(off1.stdout).results[0].status, "passed");
	assert.equal(ranCount(), 1);

	const off2 = runCli(["--check", "hash-check", "--config", configPath, "--json", "--cwd", repo]);
	assert.equal(off2.status, 0, off2.stderr);
	assert.equal(JSON.parse(off2.stdout).results[0].status, "hit");
	assert.equal(ranCount(), 1);

	writeConfig("require_executed_tests: true");
	const on1 = runCli(["--check", "hash-check", "--config", configPath, "--json", "--cwd", repo]);
	assert.equal(on1.status, 0, on1.stderr);
	const on1Result = JSON.parse(on1.stdout).results[0];
	assert.equal(on1Result.status, "passed", "enabling the flag must miss the old receipt");
	assert.equal(on1Result.execution, "executed");
	assert.equal(ranCount(), 2);

	const on2 = runCli(["--check", "hash-check", "--config", configPath, "--json", "--cwd", repo]);
	assert.equal(on2.status, 0, on2.stderr);
	assert.equal(JSON.parse(on2.stdout).results[0].status, "hit");
	assert.equal(ranCount(), 2);
});

test("cons-04: commands without the flag and count-less commands keep existing behavior", () => {
	const repo = initRepo("cons04-backcompat");
	fs.mkdirSync(path.join(repo, ".agent"), { recursive: true });
	fs.writeFileSync(
		path.join(repo, ".agent", "quality.yaml"),
		`schema: "reusable-coding-quality"
version: 1
commands:
  lint:
    - name: plain
      command: "true"
    - name: partial-no-flag
      command: "printf '# tests 2\\n# pass 2\\n'"
    - name: positive-fail-no-flag
      command: "printf '# tests 2\\n# suites 0\\n# pass 1\\n# fail 1\\n# cancelled 0\\n# skipped 0\\n# todo 0\\n'"
`,
	);
	git(repo, "add", ".");
	git(repo, "commit", "-q", "-m", "add unflagged checks");

	const res = runCli(["--stage", "lint", "--json", "--no-cache", "--cwd", repo]);
	assert.equal(res.status, 0, res.stderr);
	const parsed = JSON.parse(res.stdout);
	assert.equal(parsed.ok, true);
	assert.deepEqual(parsed.results.map((r) => r.status), ["passed", "passed", "passed"]);
	assert.equal(parsed.results[0].countsStatus, "unknown");
	assert.equal(parsed.results[1].countsStatus, "partial");
	assert.equal(parsed.results[2].countsStatus, "complete");
	assert.equal(parsed.results[2].counts.fail, 1);

	assert.throws(
		() =>
			resolveSteps(
				parseQualityYaml(`schema: "reusable-coding-quality"
version: 1
commands:
  lint:
    - name: bad-flag
      require_executed_tests: "yes"
      command: "true"
`),
				{ stage: "lint" },
			),
		/Invalid require_executed_tests.*expected boolean/,
	);
});

test("cons-04: repo quality.yaml opts in only verified Node test checks", () => {
	const config = loadQualityConfig(REPO_ROOT);
	const fullTest = resolveSteps(config, { stage: "full_test" });
	const byName = Object.fromEntries(fullTest.map((step) => [step.name, step]));
	for (const name of ["pi-subagent-tests", "worker-startup-smoke", "rule-table-tests", "tools-tests", "bench-run-control-tests"]) {
		assert.equal(byName[name].requireExecutedTests, true, `${name} must require executed tests`);
	}
	assert.equal(byName["self-test"].requireExecutedTests, false, "self-test shell check is not opted in");
	const lint = resolveSteps(config, { stage: "lint" });
	for (const step of lint) {
		assert.equal(step.requireExecutedTests, false, `lint check ${step.name} must remain opt-out`);
	}
});
