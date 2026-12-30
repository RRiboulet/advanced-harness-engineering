import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

import { runQualityGate } from "./quality-gate.mjs";
import {
	SIMULATED_HIT_LABEL,
	buildExactGroupCounts,
	collectSensitiveValues,
	computeExactCounts,
	reconcileExactCounts,
	redactText,
	sanitizeCommand,
	sanitizeEvidenceValue,
	validateReceiptForReuse,
} from "./shadow-counts.mjs";
import { readHostLoad, runShadowVerification } from "./shadow-verification.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(HERE, "quality-gate.mjs");
const SCRATCH = [];
after(() => {
	for (const dir of SCRATCH) fs.rmSync(dir, { recursive: true, force: true });
});
function scratch(prefix) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), `wave4-r7-${prefix}-`));
	SCRATCH.push(dir);
	return dir;
}
const ENV = (() => {
	const env = { ...process.env };
	for (const key of Object.keys(env)) if (key.startsWith("GIT_")) delete env[key];
	return {
		...env,
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_CONFIG_SYSTEM: "/dev/null",
		GIT_TERMINAL_PROMPT: "0",
		GIT_AUTHOR_NAME: "r7 test",
		GIT_AUTHOR_EMAIL: "r7@example.invalid",
		GIT_COMMITTER_NAME: "r7 test",
		GIT_COMMITTER_EMAIL: "r7@example.invalid",
	};
})();
function git(cwd, ...args) {
	const r = spawnSync("git", args, { cwd, encoding: "utf8", env: ENV });
	assert.equal(r.status, 0, r.stderr);
	return r.stdout.trim();
}
function initRepo(prefix, yaml, files = {}) {
	const repo = scratch(prefix);
	git(repo, "init", "-q");
	fs.mkdirSync(path.join(repo, ".agent"), { recursive: true });
	fs.writeFileSync(path.join(repo, ".agent", "quality.yaml"), yaml);
	for (const [name, content] of Object.entries(files)) {
		const abs = path.join(repo, name);
		fs.mkdirSync(path.dirname(abs), { recursive: true });
		fs.writeFileSync(abs, content);
	}
	fs.writeFileSync(path.join(repo, "README.md"), "# fixture\n");
	git(repo, "add", ".");
	git(repo, "commit", "-q", "-m", "init");
	return repo;
}
const complete = (n = 1, fail = 0) =>
	[
		`console.log("# tests ${n}");`,
		`console.log("# pass ${n - fail}");`,
		`console.log("# fail ${fail}");`,
		'console.log("# cancelled 0");',
		'console.log("# skipped 0");',
		'console.log("# todo 0");',
		'console.log("# suites 0");',
	].join("\n");

test("wave4-r7 exact counts separate fresh/cached/unknown/cancelled/simulated and never zero-fill", () => {
	const results = [
		{ name: "fresh-ok", status: "passed", execution: "executed", outcome: "pass", countsStatus: "complete", counts: { tests: 3, pass: 3, fail: 0, cancelled: 0, skipped: 0, todo: 0, suites: 1 } },
		{ name: "fresh-unknown", status: "passed", execution: "executed", outcome: "pass", countsStatus: "unknown", counts: null },
		{ name: "fresh-partial", status: "passed", execution: "executed", outcome: "pass", countsStatus: "partial", counts: { tests: 2, pass: null, fail: null, cancelled: null, skipped: null, todo: null, suites: null } },
		{ name: "fresh-truncated", status: "passed", execution: "executed", outcome: "pass", countsStatus: "complete", counts: { tests: 2, pass: 2, fail: 0, cancelled: 0, skipped: 0, todo: 0, suites: 0 }, outputTruncated: true },
		{ name: "cached-ok", status: "hit", execution: "cached", outcome: "pass", countsStatus: "complete", counts: { tests: 5, pass: 5, fail: 0, cancelled: 0, skipped: 0, todo: 0, suites: 0 } },
		{ name: "cached-truncated", status: "hit", execution: "cached", outcome: "pass", countsStatus: "unknown", counts: null, outputTruncated: true },
		{ name: "cancelled-step", status: "cancelled", execution: "cancelled", outcome: "cancelled", cancelled: true, cancelSignal: "SIGINT", countsStatus: "partial", counts: { tests: 1, pass: null, fail: null, cancelled: null, skipped: null, todo: null, suites: null } },
		{ name: "timeout-step", status: "timeout", execution: "executed", outcome: "timeout", countsStatus: "unknown", counts: null },
		{ name: "wrapped", status: "wrapper_timeout", execution: "executed", outcome: "wrapper_timeout", countsStatus: "unknown", counts: null },
		{ name: "omitted", status: "not_run", execution: "not_run", outcome: "not_run", reason: "previous_failure", countsStatus: "unknown", counts: null },
	];
	const counts = computeExactCounts({
		results,
		simulatedHits: [{ name: "fresh-ok" }, { name: "cached-ok2" }],
	});
	assert.equal(counts.fresh.steps, 6);
	assert.equal(counts.cached.steps, 2);
	assert.equal(counts.cancelled.steps, 1);
	assert.equal(counts.notRun.steps, 1);
	assert.equal(counts.timeouts.suite.length, 1);
	assert.equal(counts.timeouts.wrapper.length, 1);
	assert.equal(counts.fresh.totals.tests, null, "unknown fresh steps must not zero-fill aggregate");
	assert.equal(counts.cached.totals.tests, null, "truncated cached step makes totals unknown");
	assert.equal(counts.unknown.steps, 4, "unknown counts listed separately");
	assert.deepEqual(counts.unknown.partialSteps, ["fresh-partial"]);
	assert.equal(counts.fresh.statusCounts.pass, 1, "truncated/unknown never honest pass");
	assert.equal(counts.fresh.statusCounts.incomplete, 3);
	assert.equal(counts.cancelled.pass, false);
	assert.equal(counts.simulated.label, SIMULATED_HIT_LABEL);
	assert.equal(counts.simulated.countsAsFresh, false);
	assert.equal(counts.simulated.countsAsCached, false);
	assert.equal(counts.complete, false);
	assert.equal(counts.perStep.some((s) => Object.hasOwn(s, "stdout") || Object.hasOwn(s, "stderr")), false);
	const recon = reconcileExactCounts({ results, counts });
	assert.equal(recon.ok, true, recon.mismatches.join(","));
});

test("wave4-r7 group counts reconcile with launcher plan and report unobservable as unknown", () => {
	const plan = {
		grouped: [{ name: "compat-0", files: ["/r/a.test.ts", "/r/b.test.ts"] }],
		isolated: ["/r/c.test.ts"],
		inputCount: 3,
	};
	const unknown = buildExactGroupCounts({ plan });
	assert.equal(unknown.status, "unknown");
	assert.equal(unknown.actual.observable, false);
	assert.equal(unknown.actual.groups, null, "unobserved group count is unknown, not zero");
	assert.equal(unknown.actual.tests, null);
	assert.equal(unknown.expected.groups, 1);
	assert.equal(unknown.expected.isolated, 1);
	assert.equal(unknown.complete, false);

	const actual = buildExactGroupCounts({
		plan,
		results: [
			{ kind: "group", name: "compat-0", status: "passed", execution: "executed", outcome: "pass", countsStatus: "complete", counts: { tests: 4, pass: 4, fail: 0, cancelled: 0, skipped: 0, todo: 0, suites: 0 } },
			{ kind: "isolated", file: "/r/c.test.ts", status: "passed", execution: "executed", outcome: "pass", countsStatus: "complete", counts: { tests: 2, pass: 2, fail: 0, cancelled: 0, skipped: 0, todo: 0, suites: 0 } },
		],
		simulatedHits: [{ name: "compat-0" }],
	});
	assert.equal(actual.complete, true, JSON.stringify(actual.reconciliation));
	assert.equal(actual.actual.groups, 1);
	assert.equal(actual.actual.isolated, 1);
	assert.equal(actual.actual.executions, 2);
	assert.equal(actual.actual.tests.tests, 6);
	assert.equal(actual.simulated.proposedHitGroups, 1);
	assert.equal(actual.simulated.countsAsFresh, false);
	assert.equal(actual.simulated.countsAsCached, false);

	const missing = buildExactGroupCounts({ plan, results: [{ kind: "group", name: "compat-0", status: "passed", outcome: "pass", countsStatus: "complete", counts: { tests: 4, pass: 4, fail: 0, cancelled: 0, skipped: 0, todo: 0, suites: 0 } }] });
	assert.equal(missing.complete, false);
	assert.ok(missing.reconciliation.mismatches.includes("missing-group-result"));
	assert.equal(missing.actual.tests.tests, null);
});

test("wave4-r7 cache validation rejects failing, flaky, cancelled, missing-proof, and legacy receipts", () => {
	const good = { treeHash: "t", checkName: "c", commandHash: "h", countsStatus: "complete", counts: { tests: 2, pass: 2, fail: 0, cancelled: 0, skipped: 0, todo: 0, suites: 0 } };
	const ctx = { treeHash: "t", checkName: "c", commandHash: "h", requireExecutedTests: true };
	assert.equal(validateReceiptForReuse(good, ctx).reusable, true);
	assert.equal(validateReceiptForReuse({ ...good, counts: { ...good.counts, fail: 1 } }, ctx).reason, "failed-test-count");
	assert.equal(validateReceiptForReuse({ ...good, counts: { ...good.counts, fail: -1 } }, ctx).reason, "failed-test-count");
	assert.equal(validateReceiptForReuse({ ...good, counts: { ...good.counts, cancelled: 1 } }, ctx).reason, "cancelled-test-count");
	assert.equal(validateReceiptForReuse({ ...good, counts: { ...good.counts, cancelled: -1 } }, ctx).reason, "cancelled-test-count");
	assert.equal(validateReceiptForReuse({ ...good, flaky: true }, ctx).reason, "flaky-receipt");
	assert.equal(validateReceiptForReuse({ ...good, missingProof: true }, ctx).reason, "missing-proof");
	assert.equal(validateReceiptForReuse({ treeHash: "t", checkName: "c", commandHash: "h", counts: { tests: 2, pass: 2 } }, ctx).reason, "incomplete-proof");
});

test("wave4-r7 redaction strips URL userinfo, arbitrary declared secret values, and raw command output", () => {
	const declaredSecret = "declared-plain-secret-7f3c";
	const extraSecret = "extra-benign-secret-4b";
	const databaseUrl = "postgres://dbuser:dbpass@db.example.invalid/app";
	const sensitive = collectSensitiveValues(
		{ DATABASE_URL: databaseUrl, PLAIN_AMBIENT: "ambient-plain-secret-9a" },
		[declaredSecret, extraSecret],
	);
	assert.ok(sensitive.includes(databaseUrl), "URL with userinfo is collected by value");
	const redacted = redactText(
		`dsn=${databaseUrl} url=https://urluser:urlpass@example.invalid/path declared=${declaredSecret} extra=${extraSecret}`,
		{ redactValues: sensitive },
	);
	for (const leaked of ["dbuser", "dbpass", "urluser", "urlpass", declaredSecret, extraSecret]) {
		assert.equal(redacted.includes(leaked), false, `redaction leaked ${leaked}`);
	}
	assert.match(redacted, /https:\/\/\[REDACTED\]@example\.invalid\/path/);
	assert.match(redacted, /dsn=\[REDACTED\]/);
	const urlOnly = redactText("dsn=postgres://dbuser:dbpass@db.example.invalid/app");
	assert.match(urlOnly, /postgres:\/\/\[REDACTED\]@db\.example\.invalid\/app/);

	const command = sanitizeCommand("node tool.mjs --dsn postgres://u:commandpass@db/app", {
		redactValues: sensitive,
	});
	assert.equal(command.includes("commandpass"), false);
	assert.equal(command.includes("u:"), false);
	assert.match(command, /postgres:\/\/\[REDACTED\]@db\/app/);

	const evidence = sanitizeEvidenceValue(
		{
			stdout: "RAW_STDOUT_SENTINEL",
			stderr: "RAW_STDERR_SENTINEL",
			commandOutput: "RAW_COMMAND_SENTINEL",
			rawOutput: "RAW_RAW_SENTINEL",
			note: declaredSecret,
			url: "https://evidenceuser:evidencepass@example.invalid/x",
			nested: { output: "RAW_NESTED_SENTINEL", detail: extraSecret },
		},
		{ redactValues: sensitive },
	);
	const serialized = JSON.stringify(evidence);
	for (const leaked of [
		"RAW_STDOUT_SENTINEL",
		"RAW_STDERR_SENTINEL",
		"RAW_COMMAND_SENTINEL",
		"RAW_RAW_SENTINEL",
		"RAW_NESTED_SENTINEL",
		declaredSecret,
		extraSecret,
		"evidenceuser",
		"evidencepass",
	]) {
		assert.equal(serialized.includes(leaked), false, `evidence leaked ${leaked}`);
	}
	assert.equal(Object.hasOwn(evidence, "stdout"), false);
	assert.equal(Object.hasOwn(evidence, "stderr"), false);
	assert.equal(Object.hasOwn(evidence, "commandOutput"), false);
});

test("wave4-r7 gate/cache fixture reports exact totals and re-runs tampered receipts in isolated repo", async () => {
	const repo = initRepo(
		"gate",
		`schema: "reusable-coding-quality"
version: 1
commands:
  check:
    - name: node-suite
      command: "node suite.mjs"
      require_executed_tests: true
    - name: shell-suite
      command: "printf '# tests 2\\\\n# suites 1\\\\n# pass 2\\\\n# fail 0\\\\n# cancelled 0\\\\n# skipped 0\\\\n# todo 0\\\\n'"
    - name: no-counts
      command: "true"
`,
		{ "suite.mjs": `${complete(3)}\n` },
	);
	const first = await runQualityGate({ cwd: repo, stage: "check", json: true, keepGoing: true });
	assert.equal(first.ok, true);
	assert.equal(first.summary.exact.fresh.steps, 3);
	assert.equal(first.summary.exact.fresh.totals.tests, null, "no-counts step leaves fresh tests unobservable, not zero-filled");
	assert.equal(first.summary.exact.fresh.observedSubtotal.tests, 5);
	assert.equal(first.summary.exact.unknown.names.includes("no-counts"), true);
	assert.equal(first.summary.exact.reconciliation.ok, true, first.summary.exact.reconciliation.mismatches.join(","));
	const cached = await runQualityGate({ cwd: repo, stage: "check", json: true, keepGoing: true });
	assert.equal(cached.ok, true);
	assert.equal(cached.summary.exact.fresh.steps, 0);
	assert.equal(cached.summary.exact.cached.steps, 3);
	assert.equal(cached.summary.exact.cached.totals.tests, null);
	const gitDir = path.resolve(repo, git(repo, "rev-parse", "--git-dir"));
	const receiptsPath = path.join(gitDir, "quality-gate-receipts.json");
	const store = JSON.parse(fs.readFileSync(receiptsPath, "utf8"));
	const target = store.receipts.find((r) => r.checkName === "node-suite");
	target.flaky = true;
	fs.writeFileSync(receiptsPath, `${JSON.stringify(store, null, 2)}\n`);
	const after = await runQualityGate({ cwd: repo, stage: "check", json: true, keepGoing: true, noCache: false });
	const targetResult = after.results.find((r) => r.name === "node-suite");
	assert.equal(targetResult.execution, "executed", "flaky cached receipt must rerun");
	assert.equal(targetResult.status, "passed");
});

test("wave4-r7 cancelled execution is reported explicitly with incomplete counts", { timeout: 15000 }, async () => {
	const repo = initRepo(
		"cancel",
		`schema: "reusable-coding-quality"
version: 1
commands:
  check:
    - name: slow
      command: "node slow.mjs"
      timeout_seconds: 30
    - name: never
      command: "true"
`,
		{ "slow.mjs": 'import fs from "node:fs";\nconsole.log("# tests 5");\nconsole.log("# pass 2");\nfs.writeFileSync("started.marker", "1");\nsetTimeout(() => {}, 30000);\n' },
	);
	const child = spawn(process.execPath, [CLI, "--stage", "check", "--json", "--keep-going", "--cwd", repo], {
		cwd: repo,
		env: ENV,
		stdio: ["ignore", "pipe", "pipe"],
	});
	let stdout = "";
	child.stdout.on("data", (chunk) => (stdout += chunk));
	const marker = path.join(repo, "started.marker");
	const deadline = Date.now() + 5000;
	while (!fs.existsSync(marker) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
	assert.ok(fs.existsSync(marker), "slow step should start");
	child.kill("SIGINT");
	const exit = await new Promise((resolve) => child.on("close", (code, signal) => resolve({ code, signal })));
	assert.equal(exit.code, 130);
	const report = JSON.parse(stdout);
	assert.equal(report.cancellation.signal, "SIGINT");
	assert.equal(report.results[0].status, "cancelled");
	assert.equal(report.results[1].status, "not_run");
	assert.equal(report.summary.steps.cancelled, 1);
	assert.equal(report.summary.steps.notRun, 1);
	assert.equal(report.summary.exact.cancelled.steps, 1);
	assert.equal(report.summary.exact.cancelled.pass, false);
	assert.equal(report.summary.exact.notRun.steps, 1);
	assert.equal(report.summary.exact.complete, false);
	assert.equal(report.summary.complete, false);
	assert.equal(report.summary.exact.fresh.steps, 0);
	assert.equal(report.summary.exact.cancelled.totals.pass, null, "cancelled incomplete counts are not zero-filled");
});

test("wave4-r7 shadow report reconciles exact counts/groups, sanitizes evidence, and reports unknown host load without fake zero", async () => {
	const repo = initRepo(
		"shadow",
		`schema: "reusable-coding-quality"
version: 1
commands:
  check:
    - name: alpha
      command: "node alpha.mjs"
    - name: beta
      command: "node beta.mjs"
`,
		{ "alpha.mjs": `${complete(2)}\n`, "beta.mjs": `${complete(1)}\n` },
	);
	const secret = "wave4-r7-super-secret-token-abc123";
	process.env.WAVE4_R7_SECRET = secret;
	try {
		const report = await runShadowVerification({
			cwd: repo,
			stage: "check",
			keepGoing: true,
			simulatedHits: [{ name: "alpha", reason: `token=${secret}` }],
			groupPlan: { grouped: [{ name: "g0", files: ["/r/a.test.ts"] }], isolated: [], inputCount: 1 },
			groupResults: [{ kind: "group", name: "g0", status: "passed", execution: "executed", outcome: "pass", countsStatus: "complete", counts: { tests: 2, pass: 2, fail: 0, cancelled: 0, skipped: 0, todo: 0, suites: 0 } }],
			groupEvidence: { stdout: secret, reason: `token=${secret}`, groups: 1 },
			closureEvidence: { secrets: secret, files: ["a.mjs"] },
			hostLoadReader: () => ({ recorded: false, source: null, loadavg: null, running: null, total: null }),
		});
		const serialized = JSON.stringify(report);
		assert.equal(serialized.includes(secret), false, "report must not leak secret/raw text");
		assert.equal(serialized.includes("stdout"), false);
		assert.equal(report.counts.fresh.steps, 2);
		assert.equal(report.counts.simulated.label, SIMULATED_HIT_LABEL);
		assert.equal(report.counts.simulated.countsAsFresh, false);
		assert.equal(report.counts.simulated.countsAsCached, false);
		assert.equal(report.counts.reconciliation.ok, true, report.counts.reconciliation.mismatches.join(","));
		assert.equal(report.groups.complete, true);
		assert.equal(report.groups.actual.tests.tests, 2);
		assert.equal(report.timing.hostLoadBefore.recorded, false);
		assert.equal(report.timing.hostLoadBefore.loadavg, null);
		assert.ok(Array.isArray(report.evidence.commands));
		assert.equal(report.evidence.revision.head.length > 0, true);
		assert.ok(report.evidence.limitations.length > 0);
	} finally {
		delete process.env.WAVE4_R7_SECRET;
	}
	const unknownLoad = readHostLoad({ procPath: "/nonexistent/loadavg", loadavg: () => [] });
	assert.deepEqual(unknownLoad, { recorded: false, source: null, loadavg: null, running: null, total: null });
});
