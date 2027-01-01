// Focused W4-R10 invariance guards for the shadow/incremental-verification work.
// Read-only defaults/config audit: these tests assert that existing gates,
// timeouts, require_executed_tests opt-ins, and warn/opt-in defaults stay intact.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

import {
	ADAPTIVE_GUIDANCE_ENV,
	DEFAULT_DELEGATION_CONFIG,
	readDelegationConfig,
} from "../.pi/extensions/orchestrator/delegation.ts";
import {
	ENV_KEY_FILENAME,
	RECEIPTS_FILENAME,
	loadQualityConfig,
	resolveSteps,
	runQualityGate,
} from "./quality-gate.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCRATCH = [];
after(() => {
	for (const dir of SCRATCH) fs.rmSync(dir, { recursive: true, force: true });
});

function scratchDir(prefix) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), `shadow-invariance-${prefix}-`));
	SCRATCH.push(dir);
	return dir;
}

function gitEnv() {
	const env = {};
	for (const [key, value] of Object.entries(process.env)) {
		if (!key.startsWith("GIT_")) env[key] = value;
	}
	return {
		...env,
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_CONFIG_SYSTEM: "/dev/null",
		GIT_TERMINAL_PROMPT: "0",
		GIT_AUTHOR_NAME: "shadow invariance test",
		GIT_AUTHOR_EMAIL: "shadow-invariance@example.invalid",
		GIT_COMMITTER_NAME: "shadow invariance test",
		GIT_COMMITTER_EMAIL: "shadow-invariance@example.invalid",
	};
}

function git(cwd, ...args) {
	const res = spawnSync("git", args, { cwd, encoding: "utf8", env: gitEnv() });
	assert.equal(res.status, 0, `git ${args.join(" ")} failed: ${res.stderr}`);
	return res.stdout.trim();
}

function initRepo(prefix) {
	const dir = scratchDir(prefix);
	git(dir, "init", "-q");
	fs.mkdirSync(path.join(dir, ".agent"), { recursive: true });
	fs.writeFileSync(
		path.join(dir, ".agent", "quality.yaml"),
		`schema: "reusable-coding-quality"
version: 1
commands:
  lint:
    - name: invariant-check
      command: "true"
  final_gate:
    - name: gate
      steps: ["invariant-check"]
`,
	);
	fs.writeFileSync(path.join(dir, "README.md"), "# test\n");
	git(dir, "add", ".");
	git(dir, "commit", "-q", "-m", "init");
	return dir;
}

test("W4-R10: repo quality.yaml preserves final_gate, timeouts, executed-test opt-ins, and supplemental separation", () => {
	const config = loadQualityConfig(REPO_ROOT);
	const finalGate = resolveSteps(config, { stage: "final_gate" });
	assert.deepEqual(
		finalGate.map((step) => step.name),
		[
			"syntax",
			"validate-skills",
			"rule-table",
			"skills-index",
			"self-test",
			"pi-subagent-tests",
			"worker-startup-smoke",
			"rule-table-tests",
			"tools-tests",
			"bench-run-control-tests",
		],
	);

	const byName = Object.fromEntries(finalGate.map((step) => [step.name, step]));
	assert.equal(byName["self-test"].timeoutSeconds, 240);
	assert.equal(byName["pi-subagent-tests"].timeoutSeconds, 240);
	assert.equal(byName["pi-subagent-tests"].command, "node tools/run-subagent-tests.mjs .pi/extensions/subagent/test/*.test.ts");
	assert.equal(byName["worker-startup-smoke"].timeoutSeconds, 180);

	for (const name of ["pi-subagent-tests", "worker-startup-smoke", "rule-table-tests", "tools-tests", "bench-run-control-tests"]) {
		assert.equal(byName[name].requireExecutedTests, true, `${name} must keep require_executed_tests`);
	}
	for (const name of ["syntax", "validate-skills", "rule-table", "skills-index", "self-test"]) {
		assert.equal(byName[name].requireExecutedTests, false, `${name} must remain outside require_executed_tests`);
	}

	assert.ok(
		!finalGate.some((step) => /supplemental/i.test(step.command)),
		"supplemental tests stay outside final_gate",
	);
	assert.deepEqual(
		byName["tools-tests"].command,
		"node --test tools/bench/skills.test.mjs tools/bench/run.test.mjs tools/branch-base.test.mjs tools/quality-gate.test.mjs tools/run-subagent-tests.test.mjs",
	);
});

test("W4-R10: default delegation mode and adaptive guidance stay opt-in only", () => {
	assert.equal(DEFAULT_DELEGATION_CONFIG.mode, "warn");
	assert.equal(DEFAULT_DELEGATION_CONFIG.adaptiveGuidance, false);

	const agentDir = scratchDir("agent-dir");
	const baseline = readDelegationConfig(agentDir, { env: { PI_CODING_AGENT_DIR: agentDir } });
	assert.equal(baseline.config.mode, "warn");
	assert.equal(baseline.config.adaptiveGuidance, false);

	for (const value of ["", "0", "true", "yes", "on", "01"]) {
		const res = readDelegationConfig(agentDir, {
			env: { PI_CODING_AGENT_DIR: agentDir, [ADAPTIVE_GUIDANCE_ENV]: value },
		});
		assert.equal(res.config.adaptiveGuidance, false, `${ADAPTIVE_GUIDANCE_ENV}=${JSON.stringify(value)} must not opt in`);
	}
	const optedIn = readDelegationConfig(agentDir, {
		env: { PI_CODING_AGENT_DIR: agentDir, [ADAPTIVE_GUIDANCE_ENV]: "1" },
	});
	assert.equal(optedIn.config.adaptiveGuidance, true);
	assert.equal(optedIn.config.mode, "warn", "adaptive opt-in must not change default mode");
});

test("W4-R10: default gate run writes only whole-tree receipt/env-key files and no shadow/reuse cache", async () => {
	const repo = initRepo("gate-files");
	const gitDir = git(repo, "rev-parse", "--git-dir");
	const resolvedGitDir = path.isAbsolute(gitDir) ? gitDir : path.join(repo, gitDir);
	const before = new Set(fs.readdirSync(resolvedGitDir, { recursive: true }).map(String));

	const result = await runQualityGate({ cwd: repo, stage: "final_gate", json: true });
	assert.equal(result.ok, true);
	const afterRun = fs.readdirSync(resolvedGitDir, { recursive: true }).map(String);
	const added = afterRun.filter((entry) => !before.has(entry)).sort();
	assert.deepEqual(added, [ENV_KEY_FILENAME, RECEIPTS_FILENAME].sort());
	assert.ok(
		!afterRun.some((entry) => /shadow|increment|group|reuse/i.test(entry)),
		"default gate must not create shadow/group/reuse artifacts in gitDir",
	);

	const receiptStore = JSON.parse(fs.readFileSync(path.join(resolvedGitDir, RECEIPTS_FILENAME), "utf8"));
	assert.equal(receiptStore.receipts.length, 1);
	assert.ok(
		!Object.keys(receiptStore.receipts[0]).some((key) => /shadow|simulated|reuse|group/i.test(key)),
		"receipts must not gain shadow/reuse fields by default",
	);
});
