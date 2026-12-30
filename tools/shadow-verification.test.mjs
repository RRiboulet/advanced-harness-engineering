import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

import { computeTreeHash, runQualityGate } from "./quality-gate.mjs";
import {
	buildShadowPlan,
	runShadowVerification,
} from "./shadow-verification.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(HERE, "shadow-verification.mjs");
const QUALITY_GATE_CLI = path.join(HERE, "quality-gate.mjs");

const SCRATCH = [];
after(() => {
	for (const dir of SCRATCH) fs.rmSync(dir, { recursive: true, force: true });
});

function scratchDir(prefix) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), `shadow-verify-${prefix}-`));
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
		GIT_AUTHOR_NAME: "shadow test",
		GIT_AUTHOR_EMAIL: "shadow@example.invalid",
		GIT_COMMITTER_NAME: "shadow test",
		GIT_COMMITTER_EMAIL: "shadow@example.invalid",
	};
}

const ENV = isolatedEnv();

function git(cwd, ...args) {
	const res = spawnSync("git", args, { cwd, encoding: "utf8", env: ENV });
	assert.equal(res.status, 0, `git ${args.join(" ")} failed: ${res.stderr}`);
	return res.stdout.trim();
}

function snapshotTree(dir) {
	let rootStat;
	try {
		rootStat = fs.lstatSync(dir);
	} catch (err) {
		if (err && err.code === "ENOENT") return { exists: false, entries: [] };
		throw err;
	}
	if (rootStat.isSymbolicLink()) {
		throw new Error(`snapshotTree refuses unexpected symlink root: ${dir}`);
	}
	const entries = [];
	const walk = (abs, rel) => {
		for (const name of fs.readdirSync(abs).sort()) {
			const childAbs = path.join(abs, name);
			const childRel = rel ? `${rel}/${name}` : name;
			const stat = fs.lstatSync(childAbs);
			if (stat.isSymbolicLink()) {
				throw new Error(`snapshotTree refuses unexpected symlink: ${childRel}`);
			}
			if (stat.isDirectory()) {
				entries.push({ path: childRel, type: "dir" });
				walk(childAbs, childRel);
			} else {
				const bytes = fs.readFileSync(childAbs);
				entries.push({
					path: childRel,
					type: "file",
					mode: stat.mode & 0o777,
					sha256: crypto.createHash("sha256").update(bytes).digest("hex"),
				});
			}
		}
	};
	walk(dir, "");
	return { exists: true, entries };
}

function writeExecutable(repo, name, content) {
	const file = path.join(repo, name);
	fs.writeFileSync(file, content);
	return file;
}

function completeCounts({ pass = 1, fail = 0 } = {}) {
	return [
		`console.log("# tests ${pass + fail}");`,
		`console.log("# pass ${pass}");`,
		`console.log("# fail ${fail}");`,
		"console.log(\"# cancelled 0\");",
		"console.log(\"# skipped 0\");",
		"console.log(\"# todo 0\");",
		"console.log(\"# suites 0\");",
	].join("\n");
}

function createFixture(prefix, caseName) {
	const repo = scratchDir(prefix);
	git(repo, "init", "-q");
	fs.mkdirSync(path.join(repo, ".agent"), { recursive: true });
	fs.writeFileSync(path.join(repo, "README.md"), "# shadow fixture\n");
	fs.writeFileSync(
		path.join(repo, ".agent", "quality.yaml"),
		[
			"schema: \"reusable-coding-quality\"",
			"version: 1",
			"commands:",
			"  wave4:",
			"    - name: alpha",
			"      command: node alpha.mjs",
			"      require_executed_tests: true",
			"    - name: beta",
			"      command: node beta.mjs",
			"    - name: gamma",
			"      command: node gamma.mjs",
			"      required: false",
			"",
		].join("\n"),
	);
	const passScript = `${completeCounts()}\n`;
	writeExecutable(repo, "alpha.mjs", passScript);
	writeExecutable(repo, "gamma.mjs", passScript);
	switch (caseName) {
		case "pass":
			writeExecutable(repo, "beta.mjs", passScript);
			break;
		case "fail":
			writeExecutable(
				repo,
				"beta.mjs",
				`${completeCounts({ pass: 0, fail: 1 })}\nprocess.exitCode = 1;\n`,
			);
			break;
		case "throw":
			writeExecutable(repo, "beta.mjs", `throw new Error("wave4 fixture throw");\n`);
			break;
		case "unknown":
			writeExecutable(repo, "beta.mjs", `console.log("no structured summary here");\n`);
			break;
		case "drift": {
			writeExecutable(
				repo,
				"beta.mjs",
				[
					'import fs from "node:fs";',
					'fs.appendFileSync("README.md", "drift during execution\\n");',
					completeCounts(),
					"",
				].join("\n"),
			);
			break;
		}
		default:
			throw new Error(`unknown fixture case ${caseName}`);
	}
	if (caseName === "drift") {
		writeExecutable(repo, "alpha.mjs", passScript);
	}
	git(repo, "add", ".");
	git(repo, "commit", "-q", "-m", `wave4 ${caseName} fixture`);
	return repo;
}

function actualProjection(results) {
	return results.map((r) => ({
		name: r.name,
		stage: r.stage,
		required: r.required !== false,
		status: r.status,
		execution: r.execution,
		outcome: r.outcome,
		exitCode: r.exitCode,
		countsStatus: r.countsStatus,
		counts: r.counts,
		...(r.requireExecutedTests === true ? { requireExecutedTests: true } : {}),
		outputTruncated: Boolean(r.outputTruncated),
	}));
}

function withEnv(overrides, fn) {
	const saved = {};
	for (const [key, value] of Object.entries(overrides)) {
		saved[key] = process.env[key];
		process.env[key] = value;
	}
	const cleanup = () => {
		for (const [key, value] of Object.entries(saved)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	};
	try {
		const result = fn();
		if (result && typeof result.then === "function") {
			return result.finally(cleanup);
		}
		cleanup();
		return result;
	} catch (err) {
		cleanup();
		throw err;
	}
}

const CASES = ["pass", "fail", "throw", "unknown", "drift"];

for (const caseName of CASES) {
	test(`wave4-r1 ${caseName} fixture keeps full order/set/exit/counts invariant and write-free`, async () => {
		const repo = createFixture(`r1-${caseName}`, caseName);
		const tree = computeTreeHash(repo);
		assert.ok(tree, "fixture must be a git repo");
		const gitDirBeforeShadow = snapshotTree(tree.gitDir);

		const shadowFirst = await runShadowVerification({
			cwd: repo,
			stage: "wave4",
			keepGoing: true,
		});
		const gitDirAfterShadow = snapshotTree(tree.gitDir);
		assert.deepEqual(
			gitDirAfterShadow,
			gitDirBeforeShadow,
			"shadow run must not create or change any gitDir bytes (absent key/receipts)",
		);
		assert.equal(fs.existsSync(path.join(tree.gitDir, "quality-gate-env-key")), false);
		assert.equal(fs.existsSync(path.join(tree.gitDir, "quality-gate-receipts.json")), false);

		// Baseline is the real uncached full gate, run through its normal path.
		const baseline = await runQualityGate({
			cwd: repo,
			stage: "wave4",
			keepGoing: true,
			noCache: true,
			json: true,
		});

		const expectedOk = !["fail", "throw"].includes(caseName);
		assert.equal(baseline.ok, expectedOk, `baseline ok for ${caseName}`);
		assert.equal(shadowFirst.full.ok, baseline.ok, `shadow-invoked full ok for ${caseName}`);
		assert.equal(shadowFirst.full.exitStatus, baseline.ok ? 0 : 1);
		assert.deepEqual(actualProjection(baseline.results), shadowFirst.full.results);
		assert.deepEqual(shadowFirst.execution.order, baseline.results.map((r) => r.name));
		assert.deepEqual(
			shadowFirst.execution.required,
			baseline.results.filter((r) => r.required !== false).map((r) => r.name),
		);
		assert.deepEqual(shadowFirst.execution.order, ["alpha", "beta", "gamma"]);
		assert.ok(
			shadowFirst.full.results.every((r) => r.execution === "executed"),
			"shadow must still execute every step, never substitute explanations",
		);
		assert.equal(shadowFirst.counts.fresh.steps, 3);
		assert.equal(shadowFirst.counts.cached.steps, 0);
		assert.equal(shadowFirst.counts.simulated.proposedHitSteps, 0);
		assert.equal(shadowFirst.shadow.authoritative, false);
		assert.equal(shadowFirst.verdictSource, "full-uncached-gate");

		if (caseName === "unknown") {
			assert.ok(shadowFirst.counts.unknown.steps >= 1);
			assert.ok(shadowFirst.counts.unknown.names.includes("beta"));
			assert.equal(shadowFirst.full.results.find((r) => r.name === "beta").countsStatus, "unknown");
		}
		if (caseName === "pass") {
			assert.equal(shadowFirst.full.results.find((r) => r.name === "alpha").countsStatus, "complete");
		}
		if (caseName === "fail") {
			assert.equal(shadowFirst.full.results.find((r) => r.name === "beta").outcome, "fail");
		}
		if (caseName === "throw") {
			assert.equal(shadowFirst.full.results.find((r) => r.name === "beta").outcome, "fail");
		}
		if (caseName === "drift") {
			assert.equal(shadowFirst.drift.detected, true);
			assert.ok(shadowFirst.drift.stages.some((s) => s.stage === "during_execution"));
		} else {
			assert.equal(shadowFirst.drift.detected, false);
		}

		assert.ok(Number.isFinite(shadowFirst.timing.wallTimeMs));
		assert.ok(shadowFirst.timing.wallTimeMs >= 0);
		assert.ok(Array.isArray(shadowFirst.timing.hostLoadBefore.loadavg));
		assert.equal(shadowFirst.timing.hostLoadBefore.loadavg.length, 3);
		assert.equal(shadowFirst.timing.hostLoadBefore.recorded, true);
		assert.equal(shadowFirst.timing.comparisonPerformed, false);
		assert.ok(Array.isArray(shadowFirst.limitations) && shadowFirst.limitations.length > 0);

		// Preseeded env-key/receipt bytes: baseline above created them for the
		// passing fixture (alpha passes in every case). Shadow must leave them
		// byte-identical and must not read them as a cache hit.
		const gitDirBeforePreseededShadow = snapshotTree(tree.gitDir);
		const shadowPreseeded = await runShadowVerification({
			cwd: repo,
			stage: "wave4",
			keepGoing: true,
		});
		const gitDirAfterPreseededShadow = snapshotTree(tree.gitDir);
		assert.deepEqual(
			gitDirAfterPreseededShadow,
			gitDirBeforePreseededShadow,
			`preseeded gitDir bytes unchanged for ${caseName}`,
		);
		assert.deepEqual(actualProjection(baseline.results), shadowPreseeded.full.results);
		assert.equal(shadowPreseeded.full.results.filter((r) => r.execution === "executed").length, 3);
		assert.equal(shadowPreseeded.counts.cached.steps, 0);
	});
}

test("wave4-r1 report preserves safe require_executed_tests enforcement per result", async () => {
	const repo = createFixture("r1-require-flag", "pass");
	const report = await runShadowVerification({ cwd: repo, stage: "wave4" });
	const alpha = report.full.results.find((result) => result.name === "alpha");
	const beta = report.full.results.find((result) => result.name === "beta");
	assert.equal(alpha.requireExecutedTests, true);
	assert.equal(Object.hasOwn(beta, "requireExecutedTests"), false);
});

test("wave4-r1 report is sanitized and does not leak ambient secrets or command output", async () => {
	const repo = createFixture("r1-secret", "pass");
	const secret = "wave4-super-secret-token-9f8e7d6c";
	writeExecutable(
		repo,
		"beta.mjs",
		`console.log(process.env.WAVE4_SHADOW_SECRET);\n${completeCounts()}\n`,
	);
	git(repo, "add", "beta.mjs");
	git(repo, "commit", "-q", "-m", "print ambient secret in fixture");

	const report = await withEnv({ WAVE4_SHADOW_SECRET: secret }, () =>
		runShadowVerification({ cwd: repo, stage: "wave4", keepGoing: true }),
	);
	const serialized = JSON.stringify(report);
	assert.equal(serialized.includes(secret), false, "report must not leak ambient secret");
	assert.equal(serialized.includes("WAVE4_SHADOW_SECRET"), false);
	assert.equal(serialized.includes("stdout"), false);
	assert.equal(serialized.includes("stderr"), false);
	assert.equal(report.full.ok, true);
});

test("wave4-r1 CLI is explicit, emits sanitized JSON, and full gate decides exit status", async () => {
	const passRepo = createFixture("r1-cli-pass", "pass");
	const passRes = spawnSync(
		process.execPath,
		[CLI, "--cwd", passRepo, "--stage", "wave4", "--keep-going", "--json"],
		{ encoding: "utf8", env: ENV, timeout: 20000 },
	);
	assert.equal(passRes.status, 0, passRes.stderr);
	const report = JSON.parse(passRes.stdout);
	assert.equal(report.full.ok, true);
	assert.equal(report.shadow.authoritative, false);
	assert.equal(report.verdictSource, "full-uncached-gate");
	assert.deepEqual(report.execution.order, ["alpha", "beta", "gamma"]);

	const failRepo = createFixture("r1-cli-fail", "fail");
	const failRes = spawnSync(
		process.execPath,
		[CLI, "--cwd", failRepo, "--stage", "wave4", "--keep-going", "--json"],
		{ encoding: "utf8", env: ENV, timeout: 20000 },
	);
	assert.equal(failRes.status, 1, "full gate failure must set CLI exit status");
	const failReport = JSON.parse(failRes.stdout);
	assert.equal(failReport.full.ok, false);
	assert.equal(failReport.full.exitStatus, 1);
});

test("wave4-r1/r5 shadow CLI leaves symlinked gitDir sentinels untouched and executes uncached", () => {
	const repo = createFixture("r1-cli-symlink", "pass");
	const tree = computeTreeHash(repo);
	assert.ok(tree, "fixture must be a git repo");
	const sentinelDir = scratchDir("r1-symlink-sentinel");
	const envKeySentinel = path.join(sentinelDir, "external-env-key-sentinel");
	const receiptsSentinel = path.join(sentinelDir, "external-receipts-sentinel");
	const envKeyBytes = Buffer.from("external env-key sentinel bytes\n");
	const receiptsBytes = Buffer.from("{not-json external receipts sentinel\n");
	fs.writeFileSync(envKeySentinel, envKeyBytes);
	fs.writeFileSync(receiptsSentinel, receiptsBytes);
	const sentinelEntriesBefore = fs.readdirSync(sentinelDir).sort();

	const envKeyLink = path.join(tree.gitDir, "quality-gate-env-key");
	const receiptsLink = path.join(tree.gitDir, "quality-gate-receipts.json");
	fs.symlinkSync(envKeySentinel, envKeyLink);
	fs.symlinkSync(receiptsSentinel, receiptsLink);
	const gitDirEntriesBefore = fs.readdirSync(tree.gitDir).sort();

	// The helper must fail closed on symlinks instead of recording only the
	// target string, which would hide a write through the link to external bytes.
	assert.throws(() => snapshotTree(tree.gitDir), /symlink/i);
	const helperDir = scratchDir("r1-symlink-helper");
	const helperSentinelDir = scratchDir("r1-symlink-helper-target");
	const helperSentinel = path.join(helperSentinelDir, "sentinel");
	fs.writeFileSync(helperSentinel, "before\n");
	const helperLink = path.join(helperDir, "quality-gate-env-key");
	fs.symlinkSync(helperSentinel, helperLink);
	assert.throws(() => snapshotTree(helperDir), /symlink/i);
	fs.writeFileSync(helperLink, "mutated through link\n");
	assert.equal(fs.readFileSync(helperSentinel, "utf8"), "mutated through link\n");
	assert.throws(() => snapshotTree(helperDir), /symlink/i);

	const res = spawnSync(
		process.execPath,
		[CLI, "--cwd", repo, "--stage", "wave4", "--keep-going", "--json"],
		{ encoding: "utf8", env: ENV, timeout: 20000 },
	);
	assert.equal(res.status, 0, res.stderr);
	const report = JSON.parse(res.stdout);
	assert.equal(report.verdictSource, "full-uncached-gate");
	assert.equal(report.full.ok, true);
	assert.deepEqual(report.execution.order, ["alpha", "beta", "gamma"]);
	assert.ok(report.full.results.every((result) => result.execution === "executed"));
	assert.equal(report.counts.fresh.steps, 3);
	assert.equal(report.counts.cached.steps, 0);

	assert.deepEqual(fs.readFileSync(envKeySentinel), envKeyBytes);
	assert.deepEqual(fs.readFileSync(receiptsSentinel), receiptsBytes);
	assert.equal(fs.lstatSync(envKeyLink).isSymbolicLink(), true);
	assert.equal(fs.lstatSync(receiptsLink).isSymbolicLink(), true);
	assert.equal(fs.readlinkSync(envKeyLink), envKeySentinel);
	assert.equal(fs.readlinkSync(receiptsLink), receiptsSentinel);
	assert.deepEqual(fs.readdirSync(sentinelDir).sort(), sentinelEntriesBefore);
	const gitDirEntriesAfter = fs.readdirSync(tree.gitDir).sort();
	assert.deepEqual(
		gitDirEntriesAfter,
		gitDirEntriesBefore,
		"shadow CLI must not add or remove gitDir entries (no lock/quarantine)",
	);
	for (const entry of gitDirEntriesAfter) {
		assert.doesNotMatch(entry, /quality-gate-receipts\.lock|corrupt|quarantine|\.tmp/i);
	}
});

test("wave4-r1 planning drift hook is detected while full execution remains authoritative", async () => {
	const repo = createFixture("r1-plan-drift", "pass");
	const report = await runShadowVerification({
		cwd: repo,
		stage: "wave4",
		keepGoing: true,
		afterPlan: () => {
			fs.appendFileSync(path.join(repo, "README.md"), "drift after planning\n");
		},
	});
	assert.equal(report.drift.detected, true);
	assert.ok(report.drift.stages.some((s) => s.stage === "between_snapshot_and_execution"));
	assert.deepEqual(report.execution.order, ["alpha", "beta", "gamma"]);
	assert.ok(report.full.results.every((r) => r.execution === "executed"));
});

test("wave4-r2 ranker is deterministic across repeats and shuffled input orders using documented criteria", () => {
	const base = [
		{ name: "z-req", required: true, stage: "wave4", risk: "medium", relevance: 1, failureHistory: 0 },
		{ name: "a-opt", required: false, stage: "wave4", risk: "medium", relevance: 1, failureHistory: 0 },
		{ name: "high", required: true, stage: "wave4", risk: "high", relevance: 0, failureHistory: 0 },
		{ name: "low", required: false, stage: "wave4", risk: "low", relevance: 9, failureHistory: 2 },
		{ name: "hist", required: true, stage: "wave4", risk: "medium", relevance: 1, failureHistory: 2 },
		{ name: "rel", required: true, stage: "wave4", risk: "medium", relevance: 4, failureHistory: 0 },
	];
	const expectedOrder = ["high", "rel", "hist", "a-opt", "z-req", "low"];
	const permutations = [
		base,
		[...base].reverse(),
		[base[2], base[0], base[5], base[1], base[4], base[3]],
		[base[4], base[3], base[2], base[1], base[0], base[5]],
	];
	for (const input of permutations) {
		const plan = buildShadowPlan(input);
		assert.deepEqual(plan.priority.entries.map((e) => e.name), expectedOrder);
		assert.equal(plan.authoritative, false);
		assert.equal(plan.canSkip, false);
		assert.equal(plan.selection.enabled, false);
		assert.deepEqual(plan.selection.decisions, []);
		assert.equal(plan.cache.reuseEnabled, false);
		assert.equal(plan.cache.simulatedProposedHits.count, 0);
		assert.equal(plan.priority.basis.includes("risk"), true);
		assert.equal(plan.priority.basis.includes("relevance"), true);
		assert.equal(plan.priority.basis.includes("failureHistory"), true);
		assert.equal(plan.priority.basis.includes("name"), true);
		for (const entry of plan.priority.entries) {
			assert.equal(typeof entry.proposedRank, "number");
			assert.equal(typeof entry.rationale, "string");
			assert.match(entry.rationale, /risk=/);
			assert.match(entry.rationale, /relevance=/);
			assert.match(entry.rationale, /failureHistory=/);
			assert.match(entry.rationale, /tieBreak=name/);
		}
	}
	const repeat = buildShadowPlan(permutations[2]);
	assert.deepEqual(repeat, buildShadowPlan(permutations[2]));
});

test("wave4-r2 proposed rank and simulated hits never alter actual full order/set/exit/counts", async () => {
	const repo = createFixture("r2-rank", "fail");
	const baseline = await runShadowVerification({
		cwd: repo,
		stage: "wave4",
		keepGoing: true,
		rankMetadata: {
			alpha: { risk: "low", relevance: 0, failureHistory: 0 },
			beta: { risk: "high", relevance: 3, failureHistory: 2 },
			gamma: { risk: "medium", relevance: 1, failureHistory: 0 },
		},
	});
	const ranked = await runShadowVerification({
		cwd: repo,
		stage: "wave4",
		keepGoing: true,
		rankMetadata: {
			alpha: { risk: "high", relevance: 5, failureHistory: 9 },
			beta: { risk: "low", relevance: 0, failureHistory: 0 },
			gamma: { risk: "medium", relevance: 1, failureHistory: 0 },
		},
		simulatedHits: [{ name: "alpha", reason: "simulated proposal only; no reuse" }],
	});
	assert.deepEqual(
		baseline.shadow.priority.entries.map((e) => e.name),
		["beta", "gamma", "alpha"],
	);
	assert.deepEqual(
		ranked.shadow.priority.entries.map((e) => e.name),
		["alpha", "gamma", "beta"],
	);
	assert.equal(baseline.full.ok, ranked.full.ok);
	assert.equal(ranked.full.ok, false);
	assert.deepEqual(baseline.full.results, ranked.full.results);
	assert.deepEqual(baseline.execution, ranked.execution);
	assert.deepEqual(baseline.counts.fresh, ranked.counts.fresh);
	assert.deepEqual(baseline.counts.cached, ranked.counts.cached);
	assert.equal(ranked.counts.cached.steps, 0);
	assert.equal(ranked.counts.simulated.proposedHitSteps, 1);
	assert.deepEqual(ranked.counts.simulated.names, ["alpha"]);
	const sim = ranked.shadow.cache.simulatedProposedHits.entries[0];
	assert.equal(sim.name, "alpha");
	assert.equal(sim.label, "simulated-proposed-hit");
	assert.equal(Object.hasOwn(sim, "cached"), false);
	assert.equal(Object.hasOwn(sim, "fresh"), false);
	assert.ok(ranked.full.results.every((r) => r.execution === "executed"));
	assert.equal(ranked.shadow.selection.enabled, false);
	assert.equal(ranked.shadow.cache.reuseEnabled, false);
});

test("wave4-r7 shadow CLI full counts and exit match the uninstrumented quality-gate CLI", () => {
	for (const caseName of ["pass", "fail", "unknown"]) {
		const repo = createFixture(`r7-parity-${caseName}`, caseName);
		const commonArgs = ["--cwd", repo, "--stage", "wave4", "--keep-going", "--json"];
		const gateRes = spawnSync(process.execPath, [QUALITY_GATE_CLI, ...commonArgs, "--no-cache"], {
			encoding: "utf8",
			env: ENV,
			timeout: 20000,
		});
		const shadowRes = spawnSync(process.execPath, [CLI, ...commonArgs], {
			encoding: "utf8",
			env: ENV,
			timeout: 20000,
		});
		const gateSummary = JSON.parse(gateRes.stdout);
		const report = JSON.parse(shadowRes.stdout);
		assert.equal(shadowRes.status, gateRes.status, `exit parity for ${caseName}: ${shadowRes.stderr}`);
		assert.equal(report.full.exitStatus, gateRes.status, `reported exit parity for ${caseName}`);
		assert.equal(report.full.ok, gateSummary.ok, `verdict parity for ${caseName}`);
		assert.deepEqual(report.full.results, actualProjection(gateSummary.results));
		assert.deepEqual(report.full.summary.steps, gateSummary.summary.steps);
		assert.deepEqual(report.full.summary.counts.executed, gateSummary.summary.counts.executed);
		assert.deepEqual(report.full.summary.counts.cached, gateSummary.summary.counts.cached);
		assert.deepEqual(report.full.summary.counts.unknownSteps, gateSummary.summary.counts.unknownSteps);
		assert.deepEqual(report.full.summary.counts.partialSteps, gateSummary.summary.counts.partialSteps);
		assert.deepEqual(report.full.summary.counts.truncatedSteps, gateSummary.summary.counts.truncatedSteps);
		assert.deepEqual(report.full.summary.counts.cancelledSteps, gateSummary.summary.counts.cancelledSteps);
		const shadowCounts = report.counts;
		const gateCounts = gateSummary.summary.exact;
		assert.equal(shadowCounts.fresh.steps, gateCounts.fresh.steps);
		assert.deepEqual(shadowCounts.fresh.totals, gateCounts.fresh.totals);
		assert.deepEqual(shadowCounts.fresh.observedSubtotal, gateCounts.fresh.observedSubtotal);
		assert.deepEqual(shadowCounts.fresh.statusCounts, gateCounts.fresh.statusCounts);
		assert.equal(shadowCounts.cached.steps, gateCounts.cached.steps);
		assert.equal(shadowCounts.unknown.steps, gateCounts.unknown.steps);
		assert.deepEqual(shadowCounts.unknown.names, gateCounts.unknown.names);
		assert.equal(shadowCounts.cancelled.steps, gateCounts.cancelled.steps);
		assert.equal(shadowCounts.notRun.steps, gateCounts.notRun.steps);
		assert.deepEqual(shadowCounts.timeouts, gateCounts.timeouts);
		assert.deepEqual(shadowCounts.simulated, gateCounts.simulated);
	}
});

function createSlowFixture(prefix, markerPath) {
	const repo = scratchDir(prefix);
	git(repo, "init", "-q");
	fs.mkdirSync(path.join(repo, ".agent"), { recursive: true });
	fs.writeFileSync(path.join(repo, "README.md"), "# slow signal fixture\n");
	fs.writeFileSync(
		path.join(repo, ".agent", "quality.yaml"),
		[
			'schema: "reusable-coding-quality"',
			"version: 1",
			"commands:",
			"  wave4:",
			"    - name: slow",
			`      command: node slow.mjs ${markerPath}`,
			"      timeout_seconds: 30",
			"    - name: never",
			'      command: "true"',
			"",
		].join("\n"),
	);
	fs.writeFileSync(
		path.join(repo, "slow.mjs"),
		[
			'import fs from "node:fs";',
			'console.log("# tests 5");',
			'console.log("# pass 2");',
			'fs.writeFileSync(process.argv[2], "1");',
			"setTimeout(() => {}, 30000);",
			"",
		].join("\n"),
	);
	git(repo, "add", ".");
	git(repo, "commit", "-q", "-m", "wave4 slow signal fixture");
	return repo;
}

async function runSignalCli(cliPath, args, markerPath, signal) {
	fs.rmSync(markerPath, { force: true });
	const child = spawn(process.execPath, [cliPath, ...args], {
		cwd: HERE,
		env: ENV,
		stdio: ["ignore", "pipe", "pipe"],
	});
	let stdout = "";
	let stderr = "";
	child.stdout.on("data", (chunk) => (stdout += chunk));
	child.stderr.on("data", (chunk) => (stderr += chunk));
	const closed = new Promise((resolve, reject) => {
		child.once("error", reject);
		child.once("close", (code, termSignal) => resolve({ code, signal: termSignal }));
	});
	let settled = null;
	closed.then((value) => {
		settled = value;
	});
	const deadline = Date.now() + 8000;
	while (!fs.existsSync(markerPath) && settled === null && Date.now() < deadline) {
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
	const started = fs.existsSync(markerPath);
	if (started) {
		try {
			child.kill(signal);
		} catch {
			// Child may have exited between marker detection and signal.
		}
	} else if (settled === null) {
		try {
			child.kill("SIGKILL");
		} catch {
			// Ignore.
		}
	}
	const exit = await closed;
	return { ...exit, started, stdout, stderr };
}

for (const [signal, expectedCode] of [["SIGINT", 130], ["SIGTERM", 143]]) {
	test(`wave4-r1/r7 shadow CLI and uninstrumented full gate preserve ${signal} exit ${expectedCode} and cancellation counts`, async () => {
		const markerDir = scratchDir(`r7-marker-${signal}`);
		const markerPath = path.join(markerDir, "started.marker");
		const repo = createSlowFixture(`r7-signal-${signal}`, markerPath);
		const commonArgs = ["--cwd", repo, "--stage", "wave4", "--keep-going", "--json"];
		const shadowRun = await runSignalCli(CLI, commonArgs, markerPath, signal);
		const gateRun = await runSignalCli(QUALITY_GATE_CLI, [...commonArgs, "--no-cache"], markerPath, signal);
		assert.ok(shadowRun.started, `shadow CLI started slow step: ${shadowRun.stderr}`);
		assert.ok(gateRun.started, `quality-gate CLI started slow step: ${gateRun.stderr}`);
		assert.equal(shadowRun.code, expectedCode, shadowRun.stderr);
		assert.equal(gateRun.code, expectedCode, gateRun.stderr);
		const report = JSON.parse(shadowRun.stdout);
		const gateSummary = JSON.parse(gateRun.stdout);
		assert.equal(report.full.exitStatus, expectedCode);
		assert.equal(report.full.ok, false);
		assert.equal(report.full.cancellation?.signal, signal);
		assert.equal(report.full.cancellation?.exitCode, expectedCode);
		assert.deepEqual(report.full.results, actualProjection(gateSummary.results));
		assert.equal(report.counts.cancelled.steps, gateSummary.summary.exact.cancelled.steps);
		assert.equal(report.counts.notRun.steps, gateSummary.summary.exact.notRun.steps);
		assert.equal(report.counts.fresh.steps, gateSummary.summary.exact.fresh.steps);
		assert.equal(report.counts.cancelled.steps, 1);
		assert.equal(report.counts.notRun.steps, 1);
		assert.equal(report.counts.fresh.steps, 0);
		assert.equal(report.counts.cancelled.pass, false);
		assert.deepEqual(report.counts.cancelled.totals, gateSummary.summary.exact.cancelled.totals);
		assert.equal(report.counts.cancelled.totals.tests, null, "cancelled counts are not zero-filled");
		assert.equal(report.counts.complete, false);
		assert.deepEqual(report.full.summary.counts.cancelledSteps, gateSummary.summary.counts.cancelledSteps);
	});
}

test("wave4-r1 capture fd/env reaches only the launcher step and normal gate strips inherited capture env", async () => {
	const repo = scratchDir("r1-capture-scope");
	git(repo, "init", "-q");
	fs.mkdirSync(path.join(repo, ".agent"), { recursive: true });
	const outDir = scratchDir("r1-capture-out");
	const plainOut = path.join(outDir, "plain.json");
	const launcherOut = path.join(outDir, "launcher.json");
	fs.writeFileSync(path.join(repo, "README.md"), "# capture scope fixture\n");
	fs.writeFileSync(
		path.join(repo, ".agent", "quality.yaml"),
		[
			'schema: "reusable-coding-quality"',
			"version: 1",
			"commands:",
			"  wave4:",
			"    - name: plain",
			`      command: node probe.mjs ${plainOut}`,
			"    - name: launcher",
			`      command: node run-subagent-tests.mjs ${launcherOut}`,
			"",
		].join("\n"),
	);
	const probeSource = [
		'import fs from "node:fs";',
		"let fd3;",
		"try {",
		"  const st = fs.fstatSync(3);",
		"  fd3 = { open: true, fifo: st.isFIFO(), socket: st.isSocket(), file: st.isFile() };",
		"} catch (error) {",
		'  fd3 = { open: false, error: error.code ?? String(error) };',
		"}",
		"fs.writeFileSync(process.argv[2], JSON.stringify({ env: process.env.SHADOW_LAUNCHER_CAPTURE_FD ?? null, fd3 }));",
		'console.log("# tests 1");',
		'console.log("# pass 1");',
		'console.log("# fail 0");',
		'console.log("# cancelled 0");',
		'console.log("# skipped 0");',
		'console.log("# todo 0");',
		'console.log("# suites 0");',
		"",
	].join("\n");
	fs.writeFileSync(path.join(repo, "probe.mjs"), probeSource);
	fs.writeFileSync(path.join(repo, "run-subagent-tests.mjs"), probeSource);
	git(repo, "add", ".");
	git(repo, "commit", "-q", "-m", "capture scope fixture");

	const readProbe = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
	const captured = await runQualityGate({
		cwd: repo,
		stage: "wave4",
		noCache: true,
		json: true,
		captureLauncher: true,
	});
	assert.equal(captured.ok, true);
	const plainCaptured = readProbe(plainOut);
	const launcherCaptured = readProbe(launcherOut);
	assert.equal(plainCaptured.env, null, "non-launcher step must not inherit capture env");
	assert.equal(plainCaptured.fd3.fifo || plainCaptured.fd3.socket, false, "non-launcher step must not inherit the capture fd");
	assert.equal(launcherCaptured.env, "3", "launcher step receives capture env");
	assert.equal(launcherCaptured.fd3.fifo || launcherCaptured.fd3.socket, true, "launcher step receives a capture pipe");

	const savedCaptureEnv = process.env.SHADOW_LAUNCHER_CAPTURE_FD;
	process.env.SHADOW_LAUNCHER_CAPTURE_FD = "3";
	try {
		fs.rmSync(plainOut, { force: true });
		fs.rmSync(launcherOut, { force: true });
		const normal = await runQualityGate({ cwd: repo, stage: "wave4", noCache: true, json: true });
		assert.equal(normal.ok, true);
		const plainNormal = readProbe(plainOut);
		const launcherNormal = readProbe(launcherOut);
		assert.equal(plainNormal.env, null);
		assert.equal(plainNormal.fd3.fifo || plainNormal.fd3.socket, false);
		assert.equal(launcherNormal.env, null, "normal gate strips inherited capture env even for launcher step");
		assert.equal(launcherNormal.fd3.fifo || launcherNormal.fd3.socket, false, "normal gate has no capture pipe");
	} finally {
		if (savedCaptureEnv === undefined) delete process.env.SHADOW_LAUNCHER_CAPTURE_FD;
		else process.env.SHADOW_LAUNCHER_CAPTURE_FD = savedCaptureEnv;
	}
});

test("wave4-r7 shadow report redacts URL userinfo, declared env secrets, and raw command output", async () => {
	const repo = scratchDir("r7-redact-report");
	git(repo, "init", "-q");
	fs.mkdirSync(path.join(repo, ".agent"), { recursive: true });
	const declaredSecret = "wave4-declared-secret-value-4c7a";
	const urlSecret = "https://urluser:urlpass@example.invalid/path";
	fs.writeFileSync(path.join(repo, "README.md"), "# redaction fixture\n");
	fs.writeFileSync(
		path.join(repo, ".agent", "quality.yaml"),
		[
			'schema: "reusable-coding-quality"',
			"version: 1",
			"commands:",
			"  wave4:",
			"    - name: secret-step",
			`      command: node step.mjs ${urlSecret}`,
			"      environment:",
			`        BENIGN_DECLARED: ${declaredSecret}`,
			"",
		].join("\n"),
	);
	fs.writeFileSync(
		path.join(repo, "step.mjs"),
		[
			'console.log("RAW_STDOUT_MARKER_5e9a");',
			'console.error("RAW_STDERR_MARKER_6f1b " + process.env.BENIGN_DECLARED + " " + (process.env.DATABASE_URL ?? ""));',
			'console.log("# tests 1");',
			'console.log("# pass 0");',
			'console.log("# fail 1");',
			'console.log("# cancelled 0");',
			'console.log("# skipped 0");',
			'console.log("# todo 0");',
			'console.log("# suites 0");',
			"process.exitCode = 1;",
			"",
		].join("\n"),
	);
	git(repo, "add", ".");
	git(repo, "commit", "-q", "-m", "redaction fixture");
	const ambientDatabaseUrl = "postgres://dbuser:dbpass@db.example.invalid/app";
	const report = await withEnv({ DATABASE_URL: ambientDatabaseUrl }, () =>
		runShadowVerification({
			cwd: repo,
			stage: "wave4",
			keepGoing: true,
			simulatedHits: [{ name: "secret-step", reason: `token=x ${urlSecret} ${ambientDatabaseUrl}` }],
			groupEvidence: { note: declaredSecret, url: urlSecret, stdout: "RAW_GROUP_MARKER" },
			closureEvidence: { reason: ambientDatabaseUrl, output: "RAW_CLOSURE_MARKER" },
		}),
	);
	assert.equal(report.full.ok, false);
	const serialized = JSON.stringify(report);
	for (const leaked of [
		declaredSecret,
		"urluser",
		"urlpass",
		"dbuser",
		"dbpass",
		"RAW_STDOUT_MARKER_5e9a",
		"RAW_STDERR_MARKER_6f1b",
		"RAW_GROUP_MARKER",
		"RAW_CLOSURE_MARKER",
		"stdout",
		"stderr",
	]) {
		assert.equal(serialized.includes(leaked), false, `shadow report leaked ${leaked}`);
	}
	assert.match(report.commands[0].command, /https:\/\/\[REDACTED\]@example\.invalid\/path/);
});
