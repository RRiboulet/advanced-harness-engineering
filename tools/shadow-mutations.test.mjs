// Wave 4 W4-R8: seeded mutations, negative fixtures, safe full fallback,
// stop conditions, and rollback with the real temporary quality gate.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

import { computeTreeHash } from "./quality-gate.mjs";
import { FULL_FALLBACK_TARGET, computeShadowImpact } from "./shadow-impact.mjs";
import { TEST_DIR } from "./run-subagent-tests.mjs";
import { runShadowVerification } from "./shadow-verification.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const QUALITY_GATE_CLI = path.join(HERE, "quality-gate.mjs");
const SCRATCH = [];
after(() => {
	for (const dir of SCRATCH) fs.rmSync(dir, { recursive: true, force: true });
});

function scratchDir(prefix) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), `shadow-mut-${prefix}-`));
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
		GIT_AUTHOR_NAME: "shadow mutation test",
		GIT_AUTHOR_EMAIL: "shadow-mutations@example.invalid",
		GIT_COMMITTER_NAME: "shadow mutation test",
		GIT_COMMITTER_EMAIL: "shadow-mutations@example.invalid",
	};
}
const ENV = gitEnv();

function git(cwd, ...args) {
	const res = spawnSync("git", args, { cwd, encoding: "utf8", env: ENV });
	assert.equal(res.status, 0, `git ${args.join(" ")} failed: ${res.stderr}`);
	return res.stdout.trim();
}

function write(dir, rel, content) {
	const abs = path.join(dir, rel);
	fs.mkdirSync(path.dirname(abs), { recursive: true });
	fs.writeFileSync(abs, content);
}

function read(dir, rel) {
	return fs.readFileSync(path.join(dir, rel), "utf8");
}

function importPath(fromFile, toFile) {
	const rel = path.posix.relative(path.posix.dirname(fromFile), toFile);
	return rel.startsWith(".") ? rel : `./${rel}`;
}

function wrapperSource() {
	return [
		'import { enableCompileCache } from "node:module";',
		"enableCompileCache();",
		'await import("./presentation/cards.test.ts");',
		"",
	].join("\n");
}

function checkScript({ incomplete = false } = {}) {
	const checks = [
		["app", 'assert.equal(appValue, "good")'],
		["config", 'assert.deepEqual(JSON.parse(fs.readFileSync("config/settings.json", "utf8")), { mode: "good" })'],
		["fixture", 'assert.deepEqual(JSON.parse(fs.readFileSync("fixtures/data.json", "utf8")), { value: 1 })'],
		[
			"negative-plugin",
			'if (fs.existsSync("plugins")) assert.deepEqual(fs.readdirSync("plugins").filter((f) => f.endsWith(".js")), [])',
		],
		["child-process", 'assert.equal(childValue(), "child-ok")'],
		["dynamic-import", "assert.equal(dynamicValue, 7)"],
		["stateful", "assert.deepEqual(runState(), [1, 2])"],
		[
			"untracked-content",
			'if (fs.existsSync("fixtures/untracked.json")) assert.deepEqual(JSON.parse(fs.readFileSync("fixtures/untracked.json", "utf8")), { ok: true })',
		],
	];
	const lines = [
		'import assert from "node:assert/strict";',
		'import fs from "node:fs";',
		'import { appValue } from "../src/app.mjs";',
		'import { childValue } from "../src/child-runner.mjs";',
		'import { dynamicValue } from "../src/dynamic.mjs";',
		'import { runState } from "../src/stateful.mjs";',
		"const results = [];",
		"const check = (name, fn) => { try { fn(); results.push([name, true]); } catch (error) { results.push([name, false, String(error.message)]); } };",
		...checks.map(([name, body]) => `check(${JSON.stringify(name)}, () => { ${body}; });`),
		"const failed = results.filter((entry) => !entry[1]).length;",
		"if (failed > 0) for (const entry of results) if (!entry[1]) console.error(`${entry[0]}: ${entry[2]}`);",
	];
	if (!incomplete) {
		lines.push(
			'console.log(`# tests ${results.length}`);',
			'console.log(`# pass ${results.length - failed}`);',
			'console.log(`# fail ${failed}`);',
			'console.log("# cancelled 0");',
			'console.log("# skipped 0");',
			'console.log("# todo 0");',
			'console.log("# suites 0");',
		);
	} else {
		lines.push('console.log("counts intentionally omitted");');
	}
	lines.push("if (failed > 0) process.exitCode = 1;", "");
	return lines.join("\n");
}

function createFixture({ childDynamic = false, incomplete = false } = {}) {
	const dir = scratchDir("fixture");
	git(dir, "init", "-q");
	const domain = `${TEST_DIR}/presentation/cards.test.ts`;
	const wrapper = `${TEST_DIR}/cards.test.ts`;
	const stateful = `${TEST_DIR}/stateful.test.ts`;
	write(dir, wrapper, wrapperSource());
	const domainImports = [`import { appValue } from "${importPath(domain, "src/app.mjs")}";`];
	if (childDynamic) {
		domainImports.push(
			`import { childValue } from "${importPath(domain, "src/child-runner.mjs")}";`,
			`import { dynamicValue } from "${importPath(domain, "src/dynamic.mjs")}";`,
		);
	}
	write(dir, domain, `${domainImports.join("\n")}\nexport const tested = appValue;\n`);
	write(
		dir,
		stateful,
		`import { runState } from "${importPath(stateful, "src/stateful.mjs")}";\nexport const state = runState;\n`,
	);
	write(dir, "src/app.mjs", 'export const appValue = "good";\n');
	write(
		dir,
		"src/child-runner.mjs",
		[
			'import { execFileSync } from "node:child_process";',
			"export function childValue() {",
			'	return execFileSync(process.execPath, ["scripts/child.mjs"], { encoding: "utf8" }).trim();',
			"}",
			"",
		].join("\n"),
	);
	write(dir, "src/dynamic.mjs", 'const name = "dynamic-target";\nexport const dynamicValue = (await import(`./${name}.mjs`)).value;\n');
	write(dir, "src/dynamic-target.mjs", "export const value = 7;\n");
	write(
		dir,
		"src/state-shared.mjs",
		"export let counter = 0;\nexport function bump() { counter += 1; return counter; }\n",
	);
	write(dir, "src/stateful.mjs", 'import { bump } from "./state-shared.mjs";\nexport function runState() { return [bump(), bump()]; }\n');
	write(dir, "scripts/child.mjs", 'console.log("child-ok");\n');
	write(dir, "config/settings.json", '{"mode":"good"}\n');
	write(dir, "fixtures/data.json", '{"value":1}\n');
	write(dir, "src/unrelated.mjs", "export const unrelated = true;\n");
	write(dir, "README.md", "# shadow mutation fixture\n");
	write(
		dir,
		".agent/quality.yaml",
		[
			'schema: "reusable-coding-quality"',
			"version: 1",
			"commands:",
			"  wave4:",
			"    - name: suite",
			"      command: node test/check.mjs",
			...(incomplete ? [] : ["      require_executed_tests: true"]),
			"",
		].join("\n"),
	);
	write(dir, "test/check.mjs", checkScript({ incomplete }));
	git(dir, "add", "-A");
	git(dir, "commit", "-q", "-m", "fixture base");
	return dir;
}

const ENV_KEY = "wave4-shadow-mutations-hmac-fixture-key";

function hmacEnvironment(value) {
	return crypto.createHmac("sha256", ENV_KEY).update(JSON.stringify(value)).digest("hex");
}

function fixtureSecurity(overrides = {}) {
	const declared = overrides.declared ?? { FIXTURE_MODE: "shadow" };
	const effective = {
		PATH: "/usr/bin:/bin",
		HOME: "/tmp/shadow-mutation-home",
		FIXTURE_MODE: "shadow",
		SECRET_TOKEN: "wave4-r8-super-secret-token-xyz123",
		...overrides.effective,
	};
	return {
		environment: overrides.environment ?? {
			declaredDigest: hmacEnvironment(declared),
			effectiveDigest: hmacEnvironment(effective),
		},
		versions: {
			runtime: { node: "v24.0.0" },
			tools: { nodeTest: "v24.0.0" },
			dependencies: { "node:test": "builtin" },
			...overrides.versions,
		},
		sanitizer: { version: "fixture-sanitizer-v1", policyVersion: "fixture-policy-v1", ...overrides.sanitizer },
		isolation: {
			mode: "fixture-isolated",
			plan: { groupsShareModuleGraph: true, isolatedProcesses: true, statefulFiles: [] },
			...overrides.isolation,
		},
	};
}

function impactInput(dir, overrides = {}) {
	return {
		cwd: dir,
		configs: ["config/settings.json"],
		fixtures: ["fixtures/data.json", "fixtures/untracked.json"],
		negativeDependencies: [{ id: "plugins", pattern: "plugins/*.js" }],
		security: fixtureSecurity(),
		execution: { command: "node test/check.mjs", timeoutSeconds: 60, cwd: "." },
		...overrides,
	};
}

function baselineFor(dir) {
	return computeShadowImpact(impactInput(dir));
}

async function verify(dir, baseline, overrides = {}) {
	return runShadowVerification({
		cwd: dir,
		stage: "wave4",
		keepGoing: true,
		impactInput: impactInput(dir, {
			baselineFingerprints: baseline?.groups?.fingerprints ?? {},
			...(overrides.impactInput ?? {}),
		}),
		...Object.fromEntries(Object.entries(overrides).filter(([key]) => key !== "impactInput")),
	});
}

function assertFullFallback(report, expectedOk = false) {
	assert.equal(report.verdictSource, "full-uncached-gate");
	assert.equal(report.shadow.authoritative, false);
	assert.equal(report.shadow.cache.reuseEnabled, false);
	assert.equal(report.full.ok, expectedOk);
	assert.equal(report.full.exitStatus, expectedOk ? 0 : 1);
	assert.equal(report.fallback.required, true);
	assert.equal(report.fallback.target, FULL_FALLBACK_TARGET);
	assert.equal(report.fallback.skippedChecks, false);
	assert.equal(report.fallback.usesCachedOrSimulatedProof, false);
	assert.equal(report.fallback.fullGateExecuted, true);
	assert.ok(report.full.results.every((result) => result.execution === "executed"));
	assert.equal(report.counts.fresh.steps, 1);
	assert.equal(report.counts.cached.steps, 0);
	assert.equal(JSON.stringify(report).includes("wave4-r8-super-secret-token-xyz123"), false);
}

function groupById(report, id) {
	const group = report.impact?.groups?.groups?.find((entry) => entry.id === id);
	assert.ok(group, `missing impact group ${id}`);
	return group;
}

function snapshotTree(dir) {
	if (fs.lstatSync(dir).isSymbolicLink()) {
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
				entries.push({
					path: childRel,
					type: "file",
					sha256: crypto.createHash("sha256").update(fs.readFileSync(childAbs)).digest("hex"),
				});
			}
		}
	};
	walk(dir, "");
	return entries;
}

test("wave4-R8 seeded mutants, reverted fixes, modified configs/fixtures, and stateful effects are caught with detection/fallback", async (t) => {
	const cases = [
		{
			name: "seeded mutant",
			mutate: (dir) => write(dir, "src/app.mjs", 'export const appValue = "mutant";\n'),
			group: "group:compat-0",
		},
		{
			name: "reverted fix",
			mutate: (dir) => write(dir, "src/app.mjs", 'export const appValue = "old-bug";\n'),
			group: "group:compat-0",
		},
		{
			name: "modified config",
			mutate: (dir) => write(dir, "config/settings.json", '{"mode":"bad"}\n'),
			group: "group:compat-0",
		},
		{
			name: "modified fixture",
			mutate: (dir) => write(dir, "fixtures/data.json", '{"value":2}\n'),
			group: "group:compat-0",
		},
		{
			name: "stateful cross-file effect",
			mutate: (dir) =>
				write(
					dir,
					"src/state-shared.mjs",
					"let counter = 10;\nexport function bump() { counter += 1; return counter; }\n",
				),
			group: `isolated:${TEST_DIR}/stateful.test.ts`,
		},
	];
	for (const entry of cases) {
		await t.test(entry.name, async () => {
			const dir = createFixture();
			const baseline = baselineFor(dir);
			assert.equal(baseline.fallback.required, false);
			entry.mutate(dir);
			const report = await verify(dir, baseline);
			assertFullFallback(report, false);
			assert.equal(report.full.results[0].name, "suite");
			assert.equal(report.full.results[0].outcome, "fail");
			assert.equal(report.full.results[0].countsStatus, "complete");
			assert.equal(report.impact.fallback.required, false);
			const group = groupById(report, entry.group);
			assert.equal(group.status, "miss");
			assert.ok(group.reasons.length > 0, "group miss must record explanations");
			assert.equal(group.executeInFullGate, true);
			assert.equal(group.skipsExecution, false);
			assert.equal(group.cached, false);
			assert.equal(group.fresh, false);
			assert.equal(report.stop.stopped, true);
			assert.ok(report.stop.reasons.some((reason) => reason.kind === "full-gate-failed"));
			if (entry.name === "stateful cross-file effect") {
				assert.ok(report.stop.reasons.some((reason) => reason.kind === "missed-failure"));
				assert.equal(report.stop.simulationWithheld, true);
				assert.equal(report.counts.simulatedGroups.proposedHits, 0);
			}
		});
	}
});

test("wave4-R8 empty negative glob, untracked content, and dynamic/child/unmodeled inputs are caught or full-fallback", async (t) => {
	await t.test("new file matching empty negative glob", async () => {
		const dir = createFixture();
		const baseline = baselineFor(dir);
		write(dir, "plugins/new.js", "export const plugin = true;\n");
		const report = await verify(dir, baseline);
		assertFullFallback(report, false);
		assert.equal(report.impact.fallback.required, false);
		assert.ok(report.impact.changes.untracked.includes("plugins/new.js"));
		const inclusion = report.impact.closure.inclusions.find((entry) => entry.path === "plugins/new.js");
		assert.ok(inclusion?.reasons.some((reason) => reason.kind === "negative-dependency"));
		assert.ok(groupById(report, "group:compat-0").reasons.some((reason) => reason.kind === "negative-dependency"));
	});

	await t.test("untracked content edit with unchanged git status", async () => {
		const dir = createFixture();
		const baseline = baselineFor(dir);
		write(dir, "fixtures/untracked.json", '{"ok":true}\n');
		const statusBefore = git(dir, "status", "--porcelain");
		const treeBefore = computeTreeHash(dir).hash;
		write(dir, "fixtures/untracked.json", '{"ok":false}\n');
		const statusAfter = git(dir, "status", "--porcelain");
		const treeAfter = computeTreeHash(dir).hash;
		assert.equal(statusBefore, statusAfter, "git status alone must not detect the edit");
		assert.notEqual(treeBefore, treeAfter);
		const report = await verify(dir, baseline);
		assertFullFallback(report, false);
		assert.ok(report.impact.changes.untracked.includes("fixtures/untracked.json"));
		assert.ok(report.impact.groups.groups.every((group) => group.status === "miss"));
	});

	await t.test("child process and dynamic import force full fallback and gate still catches faults", async () => {
		for (const variant of [
			{
				file: "scripts/child.mjs",
				content: 'console.log("child-bad");\n',
				reason: "child-process",
				check: "child-process",
			},
			{
				file: "src/dynamic-target.mjs",
				content: "export const value = 8;\n",
				reason: "dynamic-import",
				check: "dynamic-import",
			},
		]) {
			const dir = createFixture({ childDynamic: true });
			const baseline = baselineFor(dir);
			assert.equal(baseline.fallback.required, true);
			assert.ok(baseline.fallback.reasons.some((reason) => reason.kind === variant.reason));
			write(dir, variant.file, variant.content);
			const report = await verify(dir, baseline);
			assertFullFallback(report, false);
			assert.equal(report.impact.fallback.required, true);
			assert.equal(report.impact.fallback.target, FULL_FALLBACK_TARGET);
			assert.ok(report.impact.fallback.reasons.some((reason) => reason.kind === variant.reason));
			assert.equal(report.impact.groups.counts.unknown, 2);
			assert.equal(report.impact.groups.counts.simulatedHits, 0);
			assert.equal(report.counts.simulatedGroups.proposedHits, 0);
			assert.equal(report.full.results[0].outcome, "fail");
			assert.ok(report.stop.reasons.some((reason) => reason.kind === "impact-fallback"));
		}
	});

	await t.test("unmodeled changed input falls back even when gate passes", async () => {
		const dir = createFixture();
		const baseline = baselineFor(dir);
		write(dir, "scripts/build.sh", "#!/bin/sh\necho build\n");
		const report = await verify(dir, baseline);
		assertFullFallback(report, true);
		assert.equal(report.impact.fallback.required, true);
		assert.ok(report.impact.fallback.reasons.some((reason) => reason.kind === "unmodeled-changed-input"));
		assert.equal(report.impact.groups.counts.simulatedHits, 0);
		assert.equal(report.counts.simulatedGroups.proposedHits, 0);
	});

	await t.test("unknown doc fixture falls back even when gate passes", async () => {
		const dir = createFixture();
		const baseline = baselineFor(dir);
		write(dir, "fixtures/notes.txt", "unmodeled doc fixture\n");
		const report = await verify(dir, baseline);
		assertFullFallback(report, true);
		assert.equal(report.impact.fallback.required, true);
		assert.ok(
			report.impact.fallback.reasons.some(
				(reason) =>
					reason.kind === "unmodeled-changed-input" && reason.path === "fixtures/notes.txt",
			),
		);
		assert.equal(report.impact.groups.counts.simulatedHits, 0);
		assert.equal(report.counts.simulatedGroups.proposedHits, 0);
	});

	await t.test("new path without declared negative globs falls back", async () => {
		const dir = createFixture();
		const input = { negativeDependencies: [] };
		const baseline = computeShadowImpact(impactInput(dir, input));
		write(dir, "plugins/new.js", "export const plugin = true;\n");
		const report = await verify(dir, baseline, { impactInput: input });
		assertFullFallback(report, false);
		assert.equal(report.impact.fallback.required, true);
		assert.ok(
			report.impact.fallback.reasons.some(
				(reason) =>
					(reason.kind === "unmodeled-new-path" || reason.kind === "unmodeled-input") &&
					reason.path === "plugins/new.js",
			),
		);
		assert.equal(report.impact.groups.counts.simulatedHits, 0);
		assert.equal(report.counts.simulatedGroups.proposedHits, 0);
	});
});

test("wave4-R8 planner throws, drift, missed failure, unknown results, and environment mismatch stop simulation without touching full gate", async (t) => {
	await t.test("impact planner throw leaves clean and seeded full gates authoritative", async () => {
		for (const seeded of [false, true]) {
			const dir = createFixture();
			if (seeded) write(dir, "src/app.mjs", 'export const appValue = "bad";\n');
			const secret = "wave4-r8-planner-secret-token-abc";
			const report = await runShadowVerification({
				cwd: dir,
				stage: "wave4",
				keepGoing: true,
				impactPlanner: () => {
					throw new Error(`planner boom token=${secret}`);
				},
				redactValues: [secret],
			});
			assertFullFallback(report, !seeded);
			assert.equal(report.impact, null);
			assert.equal(report.impactError.kind, "impact-planner-threw");
			assert.equal(JSON.stringify(report).includes(secret), false);
			assert.equal(report.shadow.cache.simulatedProposedHits.count, 0);
			assert.equal(report.counts.simulated.proposedHitSteps, 0);
			assert.ok(report.stop.reasons.some((reason) => reason.kind === "impact-planner-threw"));
		}
	});

	await t.test("untrusted simulated hit claims throw planner but full gate still executes", async () => {
		const dir = createFixture();
		const report = await runShadowVerification({
			cwd: dir,
			stage: "wave4",
			keepGoing: true,
			simulatedHits: [{ name: "suite", cached: true }],
		});
		assertFullFallback(report, true);
		assert.ok(report.stop.reasons.some((reason) => reason.kind === "planner-threw"));
		assert.equal(report.shadow.cache.simulatedProposedHits.count, 0);
		assert.equal(report.counts.simulated.proposedHitSteps, 0);
	});

	await t.test("candidate drift stops simulation and withholds proposals", async () => {
		const dir = createFixture();
		const baseline = baselineFor(dir);
		const report = await verify(dir, baseline, {
			simulatedHits: [{ name: "suite" }],
			afterPlan: () => fs.appendFileSync(path.join(dir, "README.md"), "drift after planning\n"),
		});
		assertFullFallback(report, true);
		assert.equal(report.drift.detected, true);
		assert.ok(report.stop.reasons.some((reason) => reason.kind === "candidate-drift"));
		assert.equal(report.stop.simulationWithheld, true);
		assert.deepEqual(report.stop.withheldSimulatedHits.steps, ["suite"]);
		assert.equal(report.shadow.cache.simulatedProposedHits.count, 0);
		assert.equal(report.counts.simulated.proposedHitSteps, 0);
	});

	await t.test("missed failure on a proposed hit stops and withholds it while gate still fails", async () => {
		const dir = createFixture();
		const baseline = baselineFor(dir);
		write(dir, "src/app.mjs", 'export const appValue = "bad";\n');
		const report = await verify(dir, baseline, {
			simulatedHits: [{ name: "suite", reason: "would have skipped" }],
		});
		assertFullFallback(report, false);
		assert.ok(report.stop.reasons.some((reason) => reason.kind === "missed-failure"));
		assert.equal(report.stop.simulationWithheld, true);
		assert.deepEqual(report.stop.withheldSimulatedHits.steps, ["suite"]);
		assert.equal(report.counts.simulated.proposedHitSteps, 0);
		assert.equal(report.full.results[0].outcome, "fail");
	});

	await t.test("unknown result counts stop simulation and keep gate status honest", async () => {
		const dir = createFixture({ incomplete: true });
		const report = await verify(dir, null);
		assertFullFallback(report, true);
		assert.ok(report.stop.reasons.some((reason) => reason.kind === "unverifiable-result"));
		assert.equal(report.counts.fresh.steps, 1);
		assert.ok(report.counts.unknown.steps >= 1);
		assert.equal(report.shadow.cache.simulatedProposedHits.count, 0);
	});

	await t.test("raw security.environment values are rejected in favor of keyed HMAC digests", async () => {
		const dir = createFixture();
		const rawSecret = "wave4-r8-raw-environment-secret-abc";
		const report = await verify(dir, null, {
			impactInput: {
				security: {
					...fixtureSecurity(),
					environment: {
						declared: { FIXTURE_MODE: "shadow" },
						effective: { SECRET_TOKEN: rawSecret },
					},
				},
			},
		});
		assertFullFallback(report, true);
		assert.equal(report.impact.fallback.required, true);
		assert.ok(
			report.impact.fallback.reasons.some(
				(reason) => reason.kind === "incomplete-security-input",
			),
		);
		assert.equal(report.impact.groups.counts.simulatedHits, 0);
		assert.equal(JSON.stringify(report).includes(rawSecret), false);
		assert.equal(report.counts.simulatedGroups.proposedHits, 0);
	});

	await t.test("environment/security identity change is a mismatch stop, never a simulated hit", async () => {
		const dir = createFixture();
		const baseline = baselineFor(dir);
		const report = await verify(dir, baseline, {
			impactInput: {
				security: fixtureSecurity({
					effective: { FIXTURE_MODE: "changed-environment" },
				}),
			},
		});
		assertFullFallback(report, true);
		assert.ok(
			report.stop.reasons.some((reason) => reason.kind === "environment-or-fingerprint-mismatch"),
		);
		for (const group of report.impact.groups.groups) {
			assert.equal(group.status, "miss");
			assert.ok(group.reasons.some((reason) => reason.kind === "fingerprint-changed"));
		}
		assert.equal(report.impact.groups.counts.simulatedHits, 0);
	});
});

test("wave4-R8 corrupted preseeded receipts stay untrusted and byte-identical in write-free shadow", async () => {
	const dir = createFixture();
	const baseline = baselineFor(dir);
	const gitDir = path.resolve(dir, git(dir, "rev-parse", "--git-dir"));
	write(gitDir, "quality-gate-receipts.json", "{not-json forged\n");
	write(gitDir, "quality-gate-env-key", "corrupt-key-bytes");
	const before = snapshotTree(gitDir);
	const report = await verify(dir, baseline);
	const after = snapshotTree(gitDir);
	assert.deepEqual(after, before, "shadow must not read/write/quarantine corrupt candidate gitDir bytes");
	assert.equal(report.full.ok, true);
	assert.ok(report.full.results.every((result) => result.execution === "executed"));
	assert.equal(report.counts.cached.steps, 0);
	assert.equal(report.counts.fresh.steps, 1);
});

test("wave4-R8 snapshotTree fails closed on unexpected gitDir symlinks", async () => {
	const dir = createFixture();
	const baseline = baselineFor(dir);
	const gitDir = path.resolve(dir, git(dir, "rev-parse", "--git-dir"));
	const sentinelDir = scratchDir("symlink-sentinel");
	const sentinel = path.join(sentinelDir, "external-receipts-sentinel");
	fs.writeFileSync(sentinel, '{"version":1,"receipts":[]}\n');
	const link = path.join(gitDir, "quality-gate-receipts.json");
	fs.symlinkSync(sentinel, link);
	assert.throws(() => snapshotTree(gitDir), /symlink/i);
	fs.writeFileSync(link, '{"tampered":true}\n');
	assert.equal(fs.readFileSync(sentinel, "utf8"), '{"tampered":true}\n');
	assert.throws(
		() => snapshotTree(gitDir),
		/symlink/i,
		"through-link write must be rejected rather than reported as unchanged",
	);

	const report = await verify(dir, baseline);
	assert.equal(report.full.ok, true);
	assert.equal(report.counts.cached.steps, 0);
	assert.equal(fs.readFileSync(sentinel, "utf8"), '{"tampered":true}\n');
	assert.equal(fs.lstatSync(link).isSymbolicLink(), true);
	assert.equal(fs.readlinkSync(link), sentinel);
});


	test("wave4-R8 report exposes real launcher/group plan and simulated counts separately from fresh execution", async () => {
		const dir = createFixture();
		const baseline = baselineFor(dir);
		fs.appendFileSync(path.join(dir, "README.md"), "unrelated docs edit\n");
		const report = await verify(dir, baseline);
		assert.equal(report.full.ok, true);
		assert.equal(report.fallback.required, false);
		assert.equal(report.stop.stopped, false);
		assert.equal(report.counts.fresh.steps, 1);
		assert.equal(report.counts.cached.steps, 0);
		assert.equal(report.launcherPlan.grouped.length, 1);
		assert.equal(report.launcherPlan.grouped[0].name, "compat-0");
		assert.deepEqual(report.launcherPlan.grouped[0].files, [`${TEST_DIR}/cards.test.ts`]);
		assert.deepEqual(report.launcherPlan.isolated, [`${TEST_DIR}/stateful.test.ts`]);
		assert.equal(report.impact.groups.counts.simulatedHits, 2);
		assert.equal(report.counts.simulatedGroups.proposedHits, 2);
		assert.equal(report.counts.simulatedGroups.cached, 0);
		assert.equal(report.counts.simulatedGroups.fresh, 0);
		assert.equal(report.counts.simulatedGroups.countsAsFresh, false);
		assert.equal(report.counts.simulatedGroups.countsAsCached, false);
		assert.equal(report.shadow.cache.simulatedProposedGroups.count, 2);
		for (const entry of report.shadow.cache.simulatedProposedGroups.entries) {
			assert.equal(entry.label, "simulated-proposed-hit");
			assert.equal(entry.reuse, false);
			assert.equal(entry.skipsExecution, false);
		}
		assert.ok(report.full.results.every((result) => result.execution === "executed"));
	});

test("wave4-R8 rollback disables shadow, preserves evidence/defaults, clean passes and seeded fault still fails", () => {
	const dir = createFixture();
	const baseline = baselineFor(dir);
	const evidenceDir = scratchDir("evidence");
	const evidencePath = path.join(evidenceDir, "shadow-report.json");
	return (async () => {
		const report = await verify(dir, baseline);
		assert.equal(report.full.ok, true);
		assert.equal(report.fallback.required, false);
		assert.equal(report.stop.stopped, false);
		assert.ok(report.full.results.every((result) => result.execution === "executed"));
		assert.equal(report.counts.cached.steps, 0);
		fs.writeFileSync(evidencePath, JSON.stringify(report, null, 2));
		const evidenceBefore = fs.readFileSync(evidencePath);
		const configBefore = read(dir, ".agent/quality.yaml");
		const gitDir = path.resolve(dir, git(dir, "rev-parse", "--git-dir"));

		// Rollback: stop invoking the shadow experiment, ignore/delete only local
		// cache bytes, keep evidence and defaults untouched, use the full gate.
		for (const name of ["quality-gate-receipts.json", "quality-gate-env-key"]) {
			fs.rmSync(path.join(gitDir, name), { force: true });
		}
		const clean = spawnSync(
			process.execPath,
			[QUALITY_GATE_CLI, "--cwd", dir, "--stage", "wave4", "--no-cache", "--json"],
			{ encoding: "utf8", env: ENV, timeout: 20000 },
		);
		assert.equal(clean.status, 0, clean.stderr);
		const cleanSummary = JSON.parse(clean.stdout);
		assert.equal(cleanSummary.ok, true);
		assert.equal(cleanSummary.results[0].execution, "executed");

		// Seeded fault after rollback still fails the uncached full gate.
		write(dir, "src/app.mjs", 'export const appValue = "bad-after-rollback";\n');
		const seeded = spawnSync(
			process.execPath,
			[QUALITY_GATE_CLI, "--cwd", dir, "--stage", "wave4", "--no-cache", "--json"],
			{ encoding: "utf8", env: ENV, timeout: 20000 },
		);
		assert.equal(seeded.status, 1, "seeded fault must still fail after rollback");
		const seededSummary = JSON.parse(seeded.stdout);
		assert.equal(seededSummary.ok, false);
		assert.equal(seededSummary.results[0].execution, "executed");
		assert.equal(seededSummary.results[0].outcome, "fail");

		assert.deepEqual(fs.readFileSync(evidencePath), evidenceBefore, "rollback must not delete or alter evidence");
		assert.equal(read(dir, ".agent/quality.yaml"), configBefore, "defaults/quality contract unchanged");
		const gitDirEntries = fs.readdirSync(gitDir, { recursive: true }).map(String);
		assert.equal(
			gitDirEntries.some((entry) => /shadow|increment|group|reuse/i.test(entry)),
			false,
			"rollback must not leave a default shadow/incremental path enabled",
		);
	})();
});
