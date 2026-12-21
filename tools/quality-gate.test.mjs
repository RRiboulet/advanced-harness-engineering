import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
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

function runCli(args, cwd = REPO_ROOT) {
	return spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: "utf8", env: ENV });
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
		["ruff", "syntax", "validate-skills", "rule-table", "skills-index"],
	);
	assert.equal(lint[0].cache, false, "base-sensitive Ruff checks must not use tree-only receipts");
	assert.ok(lint[1].command.includes('"$f"'), "double-quoted escapes preserved");

	const finalGate = resolveSteps(config, { stage: "final_gate" });
	assert.equal(finalGate.length, 9);
	assert.equal(finalGate[0].stage, "lint");
	assert.equal(finalGate[0].name, "ruff");
	assert.equal(finalGate[5].name, "self-test");
	assert.equal(finalGate[5].timeoutSeconds, 240);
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
	const statusAfterEdit = getReceiptStatus(repo);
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
	const statusAfterFail = getReceiptStatus(repo);
	assert.ok(!statusAfterFail.passedChecks.includes("failing-check"));

	// 8. Receipt cap at MAX_RECEIPTS (64)
	for (let i = 0; i < MAX_RECEIPTS + 10; i++) {
		fs.writeFileSync(path.join(repo, "src.txt"), `cap-${i}\n`);
		const res = await runQualityGate({ check: "check-a", cwd: repo, json: true });
		assert.equal(res.ok, true);
	}
	const gitDir = git(repo, "rev-parse", "--git-dir");
	const receiptsPath = path.join(repo, gitDir, RECEIPTS_FILENAME);
	const stored = JSON.parse(fs.readFileSync(receiptsPath, "utf8"));
	assert.equal(stored.receipts.length, MAX_RECEIPTS);
});

test("cache false reruns a base-sensitive check when RUFF_BASE_SHA changes, including stage receipts", () => {
	const repo = initRepo("base-sensitive-cache");
	fs.mkdirSync(path.join(repo, ".agent"), { recursive: true });
	fs.writeFileSync(
		path.join(repo, ".agent", "quality.yaml"),
		`schema: "reusable-coding-quality"
version: 1
commands:
  lint:
    - name: base-sensitive
      command: 'test "$RUFF_BASE_SHA" = "pass"'
      cache: false
  final_gate:
    - name: gate
      steps: ["base-sensitive"]
`,
	);
	git(repo, "add", ".");
	git(repo, "commit", "-q", "-m", "add base-sensitive check");

	const runWithBase = (base, selection) =>
		spawnSync(process.execPath, [CLI, ...selection, "--cwd", repo, "--json"], {
			encoding: "utf8",
			env: { ...ENV, RUFF_BASE_SHA: base },
		});

	const first = runWithBase("pass", ["--stage", "final_gate"]);
	assert.equal(first.status, 0, first.stderr);
	assert.equal(JSON.parse(first.stdout).results[0].status, "passed");

	const changedBase = runWithBase("fail", ["--stage", "final_gate"]);
	assert.equal(changedBase.status, 1, changedBase.stdout);
	assert.equal(JSON.parse(changedBase.stdout).results[0].status, "failed");

	const direct = runWithBase("pass", ["--check", "base-sensitive"]);
	assert.equal(direct.status, 0, direct.stderr);
	assert.equal(JSON.parse(direct.stdout).results[0].status, "passed");

	const status = getReceiptStatus(repo);
	assert.deepEqual(status.passedChecks, []);
	assert.deepEqual(status.passedStages, []);
	const gitDir = git(repo, "rev-parse", "--git-dir");
	assert.equal(fs.existsSync(path.join(repo, gitDir, RECEIPTS_FILENAME)), false);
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
	const statusAfterRevert = getReceiptStatus(repo);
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
	const status = getReceiptStatus(repo);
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

	// Wait for grandchild.pid to appear
	const deadline = Date.now() + 5000;
	while (!fs.existsSync(pidFile) && Date.now() < deadline) {
		await new Promise((r) => setTimeout(r, 50));
	}
	assert.ok(fs.existsSync(pidFile), "grandchild process should have started");
	const grandchildPid = Number(fs.readFileSync(pidFile, "utf8").trim());
	assert.ok(grandchildPid > 0);

	child.kill("SIGINT");
	const exit = await new Promise((resolve) => {
		child.on("close", (code, signal) => resolve({ code, signal }));
	});
	assert.notEqual(exit.code, 0);

	// Give kernel a brief moment to reap, then verify grandchild is dead
	await new Promise((r) => setTimeout(r, 150));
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
	assert.deepEqual(getReceiptStatus(repo).passedChecks, ["ok"]);

	// Corrupt config (use --config pointing to a broken file so treeHash stays identical)
	const badConfig = path.join(scratchDir("bad-cfg"), "quality.yaml");
	fs.writeFileSync(badConfig, "not: valid: [yaml\n");
	const statusWithBadConfig = getReceiptStatus(repo, { configPath: badConfig });
	assert.deepEqual(statusWithBadConfig.passedChecks, []);
	assert.deepEqual(statusWithBadConfig.passedStages, []);
});
