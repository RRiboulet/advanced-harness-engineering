import assert from "node:assert/strict";
import crypto from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

import {
	CONCURRENCY,
	GROUPS,
	SHADOW_REPORTER_PATH,
	TEST_DIR,
	buildNodeTestArgs,
	buildShadowLauncherCapture,
	createGroupEntrySource,
	parseCanonicalWrapper,
	planTestRun,
	resolveShadowCaptureFd,
	runNodeTest,
	validateGroupDefinitions,
	validateWrapperFile,
} from "./run-subagent-tests.mjs";
import shadowReporter, {
	SHADOW_CAPTURE_FD_ENV,
	SHADOW_CAPTURE_KIND,
	SHADOW_CAPTURE_SCHEMA_VERSION,
} from "./shadow-reporter.mjs";
import {
	buildShadowLauncherFailureDiagnostic,
	runShadowVerification,
} from "./shadow-verification.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const LAUNCHER = path.join(import.meta.dirname, "run-subagent-tests.mjs");
const SHADOW_CLI = path.join(import.meta.dirname, "shadow-verification.mjs");

function failureRef(value) {
	return crypto.createHash("sha256").update(String(value), "utf8").digest("hex").slice(0, 16);
}

function makeFixture(t) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "run-subagent-tests-fixture-"));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	const testDir = path.join(root, ".pi", "extensions", "subagent", "test");
	fs.mkdirSync(testDir, { recursive: true });
	return { root, testDir };
}

function writeFile(root, relative, content) {
	const abs = path.join(root, relative);
	fs.mkdirSync(path.dirname(abs), { recursive: true });
	fs.writeFileSync(abs, content, "utf8");
	return abs;
}

function canonicalWrapper(target) {
	return [
		"// Compatibility/discovery entry: fixture.",
		'import { enableCompileCache } from "node:module";',
		"enableCompileCache();",
		`await import("${target}");`,
		"",
	].join("\n");
}

function passingTest(name) {
	return [
		'import assert from "node:assert/strict";',
		'import { test } from "node:test";',
		`test(${JSON.stringify(name)}, () => assert.equal(1, 1));`,
		"",
	].join("\n");
}

function runCli(root, files) {
	return spawnSync(process.execPath, [LAUNCHER, ...files], {
		cwd: root,
		encoding: "utf8",
		timeout: 30_000,
	});
}

function runCliCapture(root, files, { extraEnv = {} } = {}) {
	return new Promise((resolve, reject) => {
		const child = spawn(process.execPath, [LAUNCHER, ...files], {
			cwd: root,
			stdio: ["ignore", "pipe", "pipe", "pipe"],
			env: { ...process.env, [SHADOW_CAPTURE_FD_ENV]: "3", ...extraEnv },
		});
		let stdout = "";
		let stderr = "";
		let capture = "";
		child.stdout.on("data", (chunk) => (stdout += chunk));
		child.stderr.on("data", (chunk) => (stderr += chunk));
		child.stdio[3]?.on("data", (chunk) => (capture += chunk));
		const timer = setTimeout(() => {
			child.kill("SIGKILL");
			reject(new Error("capture fixture timed out"));
		}, 30_000);
		child.once("error", (error) => {
			clearTimeout(timer);
			reject(error);
		});
		child.once("close", (code, signal) => {
			clearTimeout(timer);
			resolve({ status: code, signal, stdout, stderr, capture });
		});
	});
}

function runReporterEvents(root, eventsExpression) {
	const reporterUrl = pathToFileURL(path.join(REPO_ROOT, "tools", "shadow-reporter.mjs")).href;
	const script = [
		`import shadowReporter from ${JSON.stringify(reporterUrl)};`,
		"const root = process.cwd();",
		'const validFile = root + "/.pi/extensions/subagent/test/good.test.ts";',
		'const validFailure = () => ({ type: "test:fail", data: { file: validFile, line: 3, column: 1, name: "valid second failure", details: { error: { failureType: "testCodeFailure", cause: { code: "ERR_ASSERTION", operator: "strictEqual", stack: "at f (" + validFile + ":3:5)" } } } } });',
		`const events = ${eventsExpression};`,
		"async function* source() { for (const event of events) yield typeof event === 'function' ? event() : event; }",
		"for await (const _ of shadowReporter(source())) {}",
	].join("\n");
	return spawnSync(process.execPath, ["--input-type=module", "-e", script], {
		cwd: root,
		encoding: "utf8",
		timeout: 30_000,
	});
}

function gitTestEnv() {
	const env = {};
	for (const [key, value] of Object.entries(process.env)) {
		if (!key.startsWith("GIT_")) env[key] = value;
	}
	return {
		...env,
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_CONFIG_SYSTEM: "/dev/null",
		GIT_TERMINAL_PROMPT: "0",
		GIT_AUTHOR_NAME: "launcher test",
		GIT_AUTHOR_EMAIL: "launcher@example.invalid",
		GIT_COMMITTER_NAME: "launcher test",
		GIT_COMMITTER_EMAIL: "launcher@example.invalid",
	};
}

function makeRepoFixture(t, { command, files = {} }) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "run-subagent-shadow-fixture-"));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	const git = (...args) => {
		const result = spawnSync("git", args, { cwd: root, encoding: "utf8", env: gitTestEnv() });
		assert.equal(result.status, 0, result.stderr);
		return result.stdout.trim();
	};
	git("init", "-q");
	fs.mkdirSync(path.join(root, ".agent"), { recursive: true });
	fs.writeFileSync(
		path.join(root, ".agent", "quality.yaml"),
		[
			'schema: "reusable-coding-quality"',
			"version: 1",
			"commands:",
			"  wave4:",
			"    - name: launcher",
			`      command: ${JSON.stringify(command)}`,
			"      timeout_seconds: 30",
			"",
		].join("\n"),
	);
	fs.writeFileSync(path.join(root, "README.md"), "# launcher shadow fixture\n");
	for (const [relative, content] of Object.entries(files)) writeFile(root, relative, content);
	git("add", "-A");
	git("commit", "-q", "-m", "fixture");
	return { root, git };
}

function minimalLauncherImpact() {
	return {
		mode: "shadow-only",
		proposalOnly: true,
		executeFullUncached: true,
		reuseAuthorized: false,
		cacheWrite: false,
		skipsExecution: false,
		fallback: { required: false, reasons: [] },
		counts: {},
	};
}

function snapshotTreeEntries(dir) {
	const entries = [];
	const walk = (abs, rel) => {
		for (const name of fs.readdirSync(abs).sort()) {
			const childAbs = path.join(abs, name);
			const childRel = rel ? `${rel}/${name}` : name;
			const stat = fs.lstatSync(childAbs);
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

test("allowlist is unique, top-level and contains only verified canonical wrappers in the repository", () => {
	validateGroupDefinitions(GROUPS);
	const testDirAbs = path.join(REPO_ROOT, TEST_DIR);
	for (const group of GROUPS) {
		for (const file of group.files) {
			const abs = path.join(testDirAbs, file);
			assert.ok(fs.statSync(abs).isFile(), `${file} must exist as a top-level compatibility entry`);
			const parsed = validateWrapperFile(abs, file, testDirAbs);
			assert.equal(parsed.target, file);
		}
	}
});

test("repository suite plan executes every top-level test exactly once and groups exactly the allowlist", () => {
	const testDirAbs = path.join(REPO_ROOT, TEST_DIR);
	const files = fs
		.readdirSync(testDirAbs)
		.filter((name) => name.endsWith(".test.ts"))
		.sort()
		.map((name) => path.posix.join(TEST_DIR, name));
	const plan = planTestRun({ args: files, repoRoot: REPO_ROOT });
	const executed = [...plan.grouped.flatMap((group) => group.files), ...plan.isolated];
	assert.equal(plan.inputCount, files.length);
	assert.equal(executed.length, files.length);
	assert.equal(new Set(executed).size, files.length, "no input may be scheduled twice");
	const allowlisted = new Set(GROUPS.flatMap((group) => group.files));
	const groupedRelative = new Set(plan.grouped.flatMap((group) => group.files.map((file) => path.basename(file))));
	assert.deepEqual(groupedRelative, allowlisted, "grouped files must equal the explicit allowlist");
	const isolatedRelative = new Set(plan.isolated.map((file) => path.basename(file)));
	for (const name of allowlisted) assert.equal(isolatedRelative.has(name), false, `${name} must not run both grouped and isolated`);
	assert.ok(isolatedRelative.size > 0, "stateful/unlisted top-level suites must remain individually isolated");
});

test("selection and coverage: only allowlisted canonical wrappers group; unlisted/new files run isolated", (t) => {
	const { root, testDir } = makeFixture(t);
	writeFile(root, `.pi/extensions/subagent/test/domain/plan.test.ts`, passingTest("fixture plan"));
	writeFile(root, `.pi/extensions/subagent/test/plan.test.ts`, canonicalWrapper("./domain/plan.test.ts"));
	// A newly added file (not in the explicit allowlist) must still be discovered
	// and run in its own isolated process, even if its body is arbitrary.
	const newFile = writeFile(
		root,
		`.pi/extensions/subagent/test/new-file.test.ts`,
		`globalThis.__newFileLoaded = true;\n${passingTest("fixture new file")}`,
	);
	const plan = planTestRun({
		args: [".pi/extensions/subagent/test/plan.test.ts", ".pi/extensions/subagent/test/new-file.test.ts"],
		repoRoot: root,
		groups: [{ name: "group-a", files: ["plan.test.ts", "missing-from-args.test.ts"] }],
	});
	assert.deepEqual(plan.grouped, [
		{ name: "group-a", files: [path.join(testDir, "plan.test.ts")] },
	]);
	assert.deepEqual(plan.isolated, [newFile]);
	assert.equal(plan.inputCount, 2);
	assert.equal(plan.grouped.flatMap((group) => group.files).length + plan.isolated.length, plan.inputCount);
});

test("selection fail-closed: missing/duplicate inputs and malformed allowlisted wrappers abort", (t) => {
	const { root, testDir } = makeFixture(t);
	writeFile(root, `.pi/extensions/subagent/test/domain/pure.test.ts`, passingTest("fixture pure"));
	const wrapper = writeFile(root, `.pi/extensions/subagent/test/pure.test.ts`, canonicalWrapper("./domain/pure.test.ts"));
	const groups = [{ name: "group-a", files: ["pure.test.ts"] }];

	assert.throws(
		() => planTestRun({ args: [], repoRoot: root, groups }),
		/no test files were provided/,
	);
	assert.throws(
		() => planTestRun({ args: [".pi/extensions/subagent/test/missing.test.ts"], repoRoot: root, groups }),
		/test file not found/,
	);
	assert.throws(
		() =>
			planTestRun({
				args: [
					".pi/extensions/subagent/test/pure.test.ts",
					path.relative(root, wrapper),
				],
				repoRoot: root,
				groups,
			}),
		/duplicate test file argument/,
	);

	// Extra executable behavior in an allowlisted wrapper must not be batched.
	fs.writeFileSync(wrapper, `${canonicalWrapper("./domain/pure.test.ts")}globalThis.__unsafe = true;\n`);
	assert.throws(
		() => planTestRun({ args: [".pi/extensions/subagent/test/pure.test.ts"], repoRoot: root, groups }),
		/not a verified compatibility wrapper/,
	);

	// Wrong companion basename or missing target also fail closed.
	writeFile(root, `.pi/extensions/subagent/test/domain/other.test.ts`, passingTest("other"));
	fs.writeFileSync(wrapper, canonicalWrapper("./domain/other.test.ts"));
	assert.throws(
		() => planTestRun({ args: [".pi/extensions/subagent/test/pure.test.ts"], repoRoot: root, groups }),
		/same basename/,
	);
	fs.rmSync(path.join(testDir, "domain", "pure.test.ts"));
	fs.writeFileSync(wrapper, canonicalWrapper("./domain/pure.test.ts"));
	assert.throws(
		() => planTestRun({ args: [".pi/extensions/subagent/test/pure.test.ts"], repoRoot: root, groups }),
		/missing target/,
	);

	// An unlisted file is never parsed as a wrapper; it is simply isolated.
	const unlisted = writeFile(root, `.pi/extensions/subagent/test/unlisted.test.ts`, "throw new Error('isolated');\n");
	const plan = planTestRun({ args: [".pi/extensions/subagent/test/unlisted.test.ts"], repoRoot: root, groups });
	assert.deepEqual(plan.grouped, []);
	assert.deepEqual(plan.isolated, [unlisted]);
	assert.ok(testDir);
});

test("allowlist definitions reject duplicates, non-top-level paths and non-test files", () => {
	assert.throws(() => validateGroupDefinitions([]), /non-empty array/);
	assert.throws(
		() => validateGroupDefinitions([{ name: "a", files: ["one.test.ts"] }, { name: "a", files: ["two.test.ts"] }]),
		/duplicate allowlist group name/,
	);
	assert.throws(
		() => validateGroupDefinitions([{ name: "a", files: ["one.test.ts"] }, { name: "b", files: ["one.test.ts"] }]),
		/duplicate allowlisted test file/,
	);
	assert.throws(
		() => validateGroupDefinitions([{ name: "a", files: ["../escape.test.ts"] }]),
		/top-level relative file/,
	);
	assert.throws(
		() => validateGroupDefinitions([{ name: "a", files: ["domain/nested.test.ts"] }]),
		/top-level relative file/,
	);
	assert.throws(
		() => validateGroupDefinitions([{ name: "a", files: ["not-a-test.ts"] }]),
		/\.test\.ts/,
	);
});

test("group entries use static imports and node test args preserve --test-concurrency=8", () => {
	assert.equal(CONCURRENCY, 8);
	const source = createGroupEntrySource([
		path.join(REPO_ROOT, TEST_DIR, "pure.test.ts"),
		path.join(REPO_ROOT, TEST_DIR, "plan.test.ts"),
	]);
	assert.match(source, /^\/\/ Generated by tools\/run-subagent-tests\.mjs/);
	assert.match(source, /^import "file:\/\/.*\/pure\.test\.ts";$/m);
	assert.match(source, /^import "file:\/\/.*\/plan\.test\.ts";$/m);
	assert.doesNotMatch(source, /\bawait\s+import\b|\bdynamic\b/);
	const args = buildNodeTestArgs({ groupEntryPaths: ["/tmp/g.test.ts"], isolatedPaths: ["/tmp/i.test.ts"] });
	assert.deepEqual(args, [
		"--test",
		"--test-concurrency=8",
		"/tmp/g.test.ts",
		"/tmp/i.test.ts",
	]);
});

test("CLI runs an unlisted file isolated and preserves pass/fail output and exit codes", (t) => {
	const { root } = makeFixture(t);
	writeFile(root, `.pi/extensions/subagent/test/unlisted.test.ts`, passingTest("unlisted CLI test"));
	let result = runCli(root, [".pi/extensions/subagent/test/unlisted.test.ts"]);
	assert.equal(result.status, 0, result.stderr);
	assert.match(result.stdout, /unlisted CLI test/);
	assert.match(result.stdout, /ℹ tests 1/);
	assert.match(result.stdout, /ℹ pass 1/);
	assert.equal(result.stderr, "");

	writeFile(
		root,
		`.pi/extensions/subagent/test/failing.test.ts`,
		'import assert from "node:assert/strict";\nimport { test } from "node:test";\ntest("failing CLI test", () => assert.equal(1, 2));\n',
	);
	result = runCli(root, [".pi/extensions/subagent/test/failing.test.ts"]);
	assert.notEqual(result.status, 0, "a failing child suite must propagate a nonzero exit");
	assert.match(result.stdout, /failing CLI test/);
	assert.match(result.stdout, /ℹ fail 1/);
});

test("CLI executes an allowlisted canonical wrapper through a generated static-import group", (t) => {
	const { root } = makeFixture(t);
	writeFile(
		root,
		`.pi/extensions/subagent/test/domain/plan.test.ts`,
		`${passingTest("grouped plan first")}\ntest("grouped plan second", () => {});\n`,
	);
	writeFile(root, `.pi/extensions/subagent/test/plan.test.ts`, canonicalWrapper("./domain/plan.test.ts"));
	writeFile(root, `.pi/extensions/subagent/test/extra.test.ts`, passingTest("isolated extra"));

	const result = runCli(root, [
		".pi/extensions/subagent/test/plan.test.ts",
		".pi/extensions/subagent/test/extra.test.ts",
	]);
	assert.equal(result.status, 0, result.stderr);
	assert.match(result.stdout, /grouped plan first/);
	assert.match(result.stdout, /grouped plan second/);
	assert.match(result.stdout, /isolated extra/);
	assert.match(result.stdout, /ℹ tests 3/);
	assert.match(result.stdout, /ℹ pass 3/);
	assert.equal(result.stderr, "");
});

test("CLI isolates ambient PI_HARNESS_ADAPTIVE from default test subprocesses while preserving explicit opt-ins and other env", (t) => {
	const { root } = makeFixture(t);
	const profileDir = path.join(root, "agent-profile");
	fs.mkdirSync(profileDir, { recursive: true });
	const envProbe = (name) => [
		'import assert from "node:assert/strict";',
		'import { spawnSync } from "node:child_process";',
		'import { test } from "node:test";',
		`test(${JSON.stringify(`${name} default env`)}, () => {`,
		'	assert.equal(Object.hasOwn(process.env, "PI_HARNESS_ADAPTIVE"), false, "ambient adaptive opt-in must not reach default tests");',
		`\tassert.equal(process.env.PI_CODING_AGENT_DIR, ${JSON.stringify(profileDir)}, "profile env must be preserved");`,
		'	assert.equal(process.env.PI_SUBAGENT_ROLE, "coder", "runtime opt-in env must be preserved");',
		'	assert.equal(process.env.FIXTURE_RUNTIME_OPT_IN, "preserve-me", "unrelated runtime env must be preserved");',
		'});',
		`test(${JSON.stringify(`${name} explicit adaptive`)}, () => {`,
		'	process.env.PI_HARNESS_ADAPTIVE = "1";',
		'	try {',
		'		const child = spawnSync(process.execPath, ["-e", "process.stdout.write(process.env.PI_HARNESS_ADAPTIVE ?? \\"\\")"], { encoding: "utf8" });',
		'		assert.equal(child.status, 0, child.stderr);',
		'		assert.equal(child.stdout, "1", "explicit adaptive opt-in must still reach test children");',
		'	} finally {',
		'		delete process.env.PI_HARNESS_ADAPTIVE;',
		'	}',
		'});',
		"",
	].join("\n");
	// Cover both launcher execution paths: allowlisted static-import groups and
	// individually isolated suites must receive the same isolated child env.
	writeFile(root, `.pi/extensions/subagent/test/domain/pure.test.ts`, envProbe("grouped"));
	writeFile(root, `.pi/extensions/subagent/test/pure.test.ts`, canonicalWrapper("./domain/pure.test.ts"));
	writeFile(root, `.pi/extensions/subagent/test/isolated-env.test.ts`, envProbe("isolated"));

	const result = spawnSync(
		process.execPath,
		[
			LAUNCHER,
			".pi/extensions/subagent/test/pure.test.ts",
			".pi/extensions/subagent/test/isolated-env.test.ts",
		],
		{
			cwd: root,
			encoding: "utf8",
			timeout: 30_000,
			env: {
				...process.env,
				PI_HARNESS_ADAPTIVE: "1",
				PI_CODING_AGENT_DIR: profileDir,
				PI_SUBAGENT_ROLE: "coder",
				FIXTURE_RUNTIME_OPT_IN: "preserve-me",
			},
		},
	);
	assert.equal(result.status, 0, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
	assert.match(result.stdout, /ℹ tests 4/);
	assert.match(result.stdout, /ℹ pass 4/);
	assert.match(result.stdout, /ℹ fail 0/);
});

test("runNodeTest isolates adaptive env only in the child copy and leaves the parent process env untouched", async (t) => {
	const { root } = makeFixture(t);
	const probePath = path.join(root, "env-probe.json");
	const probeFile = writeFile(
		root,
		`.pi/extensions/subagent/test/env-probe.test.ts`,
		[
			'import fs from "node:fs";',
			'import { test } from "node:test";',
			`test("probe env", () => fs.writeFileSync(${JSON.stringify(probePath)}, JSON.stringify({ adaptive: process.env.PI_HARNESS_ADAPTIVE ?? null, profile: process.env.PI_CODING_AGENT_DIR ?? null, role: process.env.PI_SUBAGENT_ROLE ?? null })));`,
			"",
		].join("\n"),
	);
	const saved = {
		PI_HARNESS_ADAPTIVE: process.env.PI_HARNESS_ADAPTIVE,
		PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
		PI_SUBAGENT_ROLE: process.env.PI_SUBAGENT_ROLE,
	};
	process.env.PI_HARNESS_ADAPTIVE = "1";
	process.env.PI_CODING_AGENT_DIR = "/tmp/launcher-parent-profile";
	process.env.PI_SUBAGENT_ROLE = "coder";
	try {
		const result = await runNodeTest(["--test", probeFile], {
			cwd: root,
			stdio: ["ignore", "ignore", "ignore"],
		});
		assert.equal(result.code, 0);
		assert.equal(process.env.PI_HARNESS_ADAPTIVE, "1", "parent adaptive env must not be mutated");
		assert.equal(process.env.PI_CODING_AGENT_DIR, "/tmp/launcher-parent-profile");
		assert.equal(process.env.PI_SUBAGENT_ROLE, "coder");
		assert.deepEqual(JSON.parse(fs.readFileSync(probePath, "utf8")), {
			adaptive: null,
			profile: "/tmp/launcher-parent-profile",
			role: "coder",
		});
	} finally {
		for (const [key, value] of Object.entries(saved)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
});

test("CLI fails closed before launching tests on a malformed allowlisted wrapper or missing input", (t) => {
	const { root } = makeFixture(t);
	writeFile(root, `.pi/extensions/subagent/test/domain/plan.test.ts`, passingTest("must not run"));
	writeFile(
		root,
		`.pi/extensions/subagent/test/plan.test.ts`,
		`${canonicalWrapper("./domain/plan.test.ts")}globalThis.__extra = true;\n`,
	);
	let result = runCli(root, [".pi/extensions/subagent/test/plan.test.ts"]);
	assert.notEqual(result.status, 0);
	assert.equal(result.stdout, "");
	assert.match(result.stderr, /run-subagent-tests: .*not a verified compatibility wrapper/);

	result = runCli(root, [".pi/extensions/subagent/test/missing.test.ts"]);
	assert.notEqual(result.status, 0);
	assert.equal(result.stdout, "");
	assert.match(result.stderr, /run-subagent-tests: test file not found/);
});

test("CLI forwards SIGTERM, cleans grouped entries and exits promptly when cancelled", async (t) => {
	const { root } = makeFixture(t);
	writeFile(
		root,
		`.pi/extensions/subagent/test/domain/plan.test.ts`,
		'import { test } from "node:test";\ntest("slow cancellation fixture", () => new Promise((resolve) => setTimeout(resolve, 15_000)));\n',
	);
	writeFile(root, `.pi/extensions/subagent/test/plan.test.ts`, canonicalWrapper("./domain/plan.test.ts"));
	const tempPrefix = "subagent-test-groups-";
	const tempDirsBefore = new Set(fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith(tempPrefix)));
	const child = spawn(process.execPath, [LAUNCHER, ".pi/extensions/subagent/test/plan.test.ts"], {
		cwd: root,
		stdio: ["ignore", "pipe", "pipe"],
	});
	const closed = new Promise((resolve) => {
		const timer = setTimeout(() => {
			child.kill("SIGKILL");
			resolve({ timedOut: true, code: null, signal: null });
		}, 8_000);
		child.once("close", (code, signal) => {
			clearTimeout(timer);
			resolve({ timedOut: false, code, signal });
		});
	});
	await new Promise((resolve) => setTimeout(resolve, 600));
	child.kill("SIGTERM");
	const result = await closed;
	assert.equal(result.timedOut, false, "launcher must not hang after cancellation");
	assert.ok(result.signal === "SIGTERM" || (typeof result.code === "number" && result.code !== 0), `unexpected exit: ${JSON.stringify(result)}`);
	const tempDirsAfter = fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith(tempPrefix));
	for (const name of tempDirsAfter) {
		assert.ok(tempDirsBefore.has(name), `cancelled grouped run left temporary directory behind: ${name}`);
	}
});

test("shadow capture adds an extra reporter only when opted in and preserves regular args/output", async (t) => {
	const args = buildNodeTestArgs({
		groupEntryPaths: ["/tmp/g.test.ts"],
		isolatedPaths: ["/tmp/i.test.ts"],
		shadowCapture: true,
	});
	assert.deepEqual(args, [
		"--test",
		"--test-concurrency=8",
		"--test-reporter=spec",
		"--test-reporter-destination=stdout",
		`--test-reporter=${SHADOW_REPORTER_PATH}`,
		"--test-reporter-destination=stdout",
		"/tmp/g.test.ts",
		"/tmp/i.test.ts",
	]);
	assert.equal(
		args.some((arg) => arg.startsWith("--test-reporter-destination=") && arg !== "--test-reporter-destination=stdout"),
		false,
		"shadow reporter must not use a capture file destination",
	);
	assert.equal(
		buildNodeTestArgs({ groupEntryPaths: ["/tmp/g.test.ts"], isolatedPaths: [] }).includes("--test-reporter=spec"),
		false,
	);
	const { root } = makeFixture(t);
	writeFile(root, ".pi/extensions/subagent/test/unlisted.test.ts", passingTest("regular reporter fixture"));
	const regular = runCli(root, [".pi/extensions/subagent/test/unlisted.test.ts"]);
	const captured = await runCliCapture(root, [".pi/extensions/subagent/test/unlisted.test.ts"]);
	assert.equal(regular.status, 0, regular.stderr);
	assert.equal(captured.status, 0, captured.stderr);
	assert.equal(captured.stderr, "");
	assert.match(captured.stdout, /regular reporter fixture/);
	assert.match(captured.stdout, /ℹ tests 1/);
	assert.match(captured.stdout, /ℹ pass 1/);
	assert.equal(captured.stdout.includes("shadow-launcher-counts"), false);
	assert.equal(regular.stdout.includes("shadow-launcher-counts"), false);
	const payload = JSON.parse(captured.capture.trim());
	assert.equal(payload.schemaVersion, SHADOW_CAPTURE_SCHEMA_VERSION);
	assert.equal(payload.kind, SHADOW_CAPTURE_KIND);
	assert.equal(payload.status, "complete");
	assert.equal(payload.results[0].file, ".pi/extensions/subagent/test/unlisted.test.ts");
});

test("host node:test emits test:summary, and launcher maps generated group paths to actual files", async (t) => {
	const { root } = makeFixture(t);
	writeFile(
		root,
		".pi/extensions/subagent/test/domain/cards.test.ts",
		`${passingTest("grouped cards first")}\ntest("grouped cards second", () => {});\n`,
	);
	writeFile(root, ".pi/extensions/subagent/test/cards.test.ts", canonicalWrapper("./domain/cards.test.ts"));
	writeFile(root, ".pi/extensions/subagent/test/stateful.test.ts", passingTest("isolated stateful"));
	const tempPrefix = "subagent-test-groups-";
	const before = new Set(fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith(tempPrefix)));
	const result = await runCliCapture(root, [
		".pi/extensions/subagent/test/cards.test.ts",
		".pi/extensions/subagent/test/stateful.test.ts",
	]);
	assert.equal(result.status, 0, result.stderr);
	assert.match(result.stdout, /grouped cards first/);
	assert.match(result.stdout, /isolated stateful/);
	assert.match(result.stdout, /ℹ tests 3/);
	assert.match(result.stdout, /ℹ pass 3/);
	const payload = JSON.parse(result.capture.trim());
	assert.equal(payload.status, "complete", JSON.stringify(payload.issues));
	assert.deepEqual(payload.plan, {
		grouped: [{ name: "compat-0", files: [`.pi/extensions/subagent/test/cards.test.ts`] }],
		isolated: [`.pi/extensions/subagent/test/stateful.test.ts`],
		inputCount: 2,
	});
	assert.equal(payload.results.length, 2);
	const group = payload.results.find((entry) => entry.kind === "group");
	assert.equal(group.name, "compat-0");
	assert.equal(group.counts.tests, 2);
	assert.equal(group.counts.pass, 2);
	assert.equal(group.counts.fail, 0);
	assert.equal(group.countsStatus, "complete");
	assert.equal(group.outcome, "pass");
	const isolated = payload.results.find((entry) => entry.kind === "isolated");
	assert.equal(isolated.file, `.pi/extensions/subagent/test/stateful.test.ts`);
	assert.equal(isolated.counts.tests, 1);
	assert.equal(isolated.counts.pass, 1);
	assert.equal(JSON.stringify(payload).includes(os.tmpdir()), false, "payload must not leak generated temp paths");
	const after = fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith(tempPrefix));
	for (const name of after) assert.ok(before.has(name), `leftover temp dir: ${name}`);
});

test("shadow capture reports failures exactly and fails closed to incomplete when a file summary is missing", async (t) => {
	const failing = makeFixture(t);
	writeFile(failing.root, ".pi/extensions/subagent/test/domain/cards.test.ts", passingTest("grouped passes"));
	writeFile(failing.root, ".pi/extensions/subagent/test/cards.test.ts", canonicalWrapper("./domain/cards.test.ts"));
	writeFile(
		failing.root,
		".pi/extensions/subagent/test/failing.test.ts",
		'import assert from "node:assert/strict";\nimport { test } from "node:test";\ntest("fails", () => assert.equal(1, 2));\n',
	);
	const failResult = await runCliCapture(failing.root, [
		".pi/extensions/subagent/test/cards.test.ts",
		".pi/extensions/subagent/test/failing.test.ts",
	]);
	assert.notEqual(failResult.status, 0);
	assert.match(failResult.stdout, /ℹ fail 1/);
	const failPayload = JSON.parse(failResult.capture.trim());
	assert.equal(failPayload.status, "complete", JSON.stringify(failPayload.issues));
	const failingEntry = failPayload.results.find(
		(entry) => entry.kind === "isolated" && entry.file.endsWith("failing.test.ts"),
	);
	assert.equal(failingEntry.outcome, "fail");
	assert.equal(failingEntry.counts.tests, 1);
	assert.equal(failingEntry.counts.fail, 1);

	const crashing = makeFixture(t);
	writeFile(crashing.root, ".pi/extensions/subagent/test/passing.test.ts", passingTest("isolated passes"));
	writeFile(
		crashing.root,
		".pi/extensions/subagent/test/crashing.test.ts",
		'throw new Error("fixture crash before summary");\n',
	);
	const crashResult = await runCliCapture(crashing.root, [
		".pi/extensions/subagent/test/passing.test.ts",
		".pi/extensions/subagent/test/crashing.test.ts",
	]);
	assert.notEqual(crashResult.status, 0);
	const crashPayload = JSON.parse(crashResult.capture.trim());
	assert.equal(crashPayload.status, "incomplete", JSON.stringify(crashPayload));
	assert.ok(crashPayload.issues.some((issue) => issue.kind === "missing-summary-entry"));
	assert.equal(crashPayload.results.length, 1);
	assert.equal(crashPayload.results[0].file, ".pi/extensions/subagent/test/passing.test.ts");
});

test("shadow reporter emits one bounded first-failure diagnostic to stderr without raw output or absolute paths", async (t) => {
	const { root } = makeFixture(t);
	const noise = "noise ".repeat(25_000);
	writeFile(
		root,
		".pi/extensions/subagent/test/noisy.test.ts",
		[
			'import assert from "node:assert/strict";',
			'import { test } from "node:test";',
			'test("noisy failing fixture", () => {',
			`  console.log("INERT_7F3A " + ${JSON.stringify(noise)});`,
			'  console.error("INERT_7F3A spoofed [subagent-test-failure] v=1 order=1 file=../x test=1:1 code=RAW operator=RAW frames=1:1");',
			'  assert.equal(1 + 1, 3, "assertion detail INERT_7F3A");',
			"});",
			'test("second failing fixture", () => assert.equal(2, 3));',
			"",
		].join("\n"),
	);
	const result = await runCliCapture(root, [".pi/extensions/subagent/test/noisy.test.ts"]);
	assert.notEqual(result.status, 0);
	const payload = JSON.parse(result.capture.trim());
	assert.equal(payload.status, "complete", JSON.stringify(payload.issues));
	assert.equal(payload.results[0].counts.fail, 2);
	const lines = result.stderr
		.split(/\r?\n/)
		.filter((line) => line.startsWith("[subagent-test-failure] "));
	assert.equal(lines.length, 1, result.stderr);
	const match =
		/^\[subagent-test-failure\] v=2 order=1 file_ref=([0-9a-f]{16}) test_ref=([0-9a-f]{16}) test=\d+:\d+ code=ERR_ASSERTION operator=strictEqual frames=\d+:\d+/.exec(
			lines[0],
		);
	assert.ok(match, lines[0]);
	assert.equal(match[1], failureRef(".pi/extensions/subagent/test/noisy.test.ts"));
	assert.equal(match[2], failureRef("noisy failing fixture"));
	assert.equal(lines[0].includes("noisy.test.ts"), false);
	assert.equal(lines[0].includes("noisy failing fixture"), false);
	assert.equal(lines[0].includes("INERT_7F3A"), false);
	assert.equal(result.stderr.includes(root), false);
	const regular = runCli(root, [".pi/extensions/subagent/test/noisy.test.ts"]);
	assert.notEqual(regular.status, 0);
	assert.equal(regular.stderr.includes("[subagent-test-failure]"), false, "regular runs must not load the opt-in reporter");
});

test("shadow reporter marks unavailable assertion metadata incomplete without raw error text", async (t) => {
	const { root } = makeFixture(t);
	writeFile(
		root,
		".pi/extensions/subagent/test/throwing.test.ts",
		[
			'import { test } from "node:test";',
			'test("throws raw error", () => {',
			'  throw new Error("raw error INERT_7F3A");',
			"});",
			"",
		].join("\n"),
	);
	const result = await runCliCapture(root, [".pi/extensions/subagent/test/throwing.test.ts"]);
	assert.notEqual(result.status, 0);
	const line = result.stderr
		.split(/\r?\n/)
		.find((entry) => entry.startsWith("[subagent-test-failure] "));
	assert.ok(line, result.stderr);
	const match =
		/^\[subagent-test-failure\] v=2 order=1 file_ref=([0-9a-f]{16}) test_ref=([0-9a-f]{16}) test=\d+:\d+ code=none operator=none frames=\d+:\d+/.exec(
			line,
		);
	assert.ok(match, line);
	assert.equal(match[1], failureRef(".pi/extensions/subagent/test/throwing.test.ts"));
	assert.equal(match[2], failureRef("throws raw error"));
	assert.equal(line.includes("throwing.test.ts"), false);
	assert.equal(line.includes("throws raw error"), false);
	assert.equal(result.stderr.includes("INERT_7F3A"), false);
});

test("shadow reporter tolerates malformed events without throwing", async () => {
	async function* source() {
		yield null;
		yield {
			type: "test:fail",
			data: {
				details: { error: { failureType: "testCodeFailure", stack: "" } },
				get file() {
					throw new Error("INERT_7F3A");
				},
			},
		};
		yield {
			type: "test:summary",
			data: {
				get counts() {
					throw new Error("INERT_7F3A");
				},
			},
		};
	}
	for await (const _ of shadowReporter(source())) {
		// The reporter only writes to its private descriptors; malformed events are ignored.
	}
});

test("shadow reporter reserves the first leaf failure without substituting a later valid failure", (t) => {
	const { root } = makeFixture(t);
	const unusableFirstCases = [
		{
			name: "unsupported file path",
			events: `[${JSON.stringify({
				type: "test:fail",
				data: {
					file: ".pi/extensions/subagent/test/bad name.test.ts",
					line: 4,
					column: 1,
					name: "first unsupported failure",
					details: { error: { failureType: "testCodeFailure" } },
				},
			})}, validFailure()]`,
		},
		{
			name: "throwing metadata getter",
			events:
				'[ { type: "test:fail", data: { details: { error: { failureType: "testCodeFailure", stack: "" } }, get file() { throw new Error("INERT_7F3A"); } } }, validFailure() ]',
		},
		{
			name: "missing failure position",
			events: `[${JSON.stringify({
				type: "test:fail",
				data: {
					file: path.join(root, ".pi/extensions/subagent/test/good.test.ts"),
					name: "first missing position failure",
					details: { error: { failureType: "testCodeFailure" } },
				},
			})}, validFailure()]`,
		},
	];
	for (const entry of unusableFirstCases) {
		const result = runReporterEvents(root, entry.events);
		assert.equal(result.status, 0, `${entry.name}: ${result.stderr}`);
		assert.equal(
			result.stderr.includes("[subagent-test-failure]"),
			false,
			`${entry.name} must reserve order=1 without substituting the second failure: ${result.stderr}`,
		);
		assert.equal(result.stderr.includes("INERT_7F3A"), false, entry.name);
	}

	const suiteFailure = runReporterEvents(
		root,
		`[${JSON.stringify({
			type: "test:fail",
			data: {
				file: path.join(root, ".pi/extensions/subagent/test/bad name.test.ts"),
				line: 1,
				column: 1,
				name: "suite wrapper failure",
				details: { error: { failureType: "subtestsFailed" } },
			},
		})}, validFailure()]`,
	);
	assert.equal(suiteFailure.status, 0, suiteFailure.stderr);
	const lines = suiteFailure.stderr
		.split(/\r?\n/)
		.filter((line) => line.startsWith("[subagent-test-failure] "));
	assert.equal(lines.length, 1, suiteFailure.stderr);
	const match =
		/^\[subagent-test-failure\] v=2 order=1 file_ref=([0-9a-f]{16}) test_ref=([0-9a-f]{16}) test=3:1 code=ERR_ASSERTION operator=strictEqual frames=3:5$/.exec(
			lines[0],
		);
	assert.ok(match, lines[0]);
	assert.equal(match[1], failureRef(".pi/extensions/subagent/test/good.test.ts"));
	assert.equal(match[2], failureRef("valid second failure"));
	assert.equal(suiteFailure.stderr.includes(root), false);
});

test("shadow CLI reports safe hash references for a noisy generic failure without leaking names or sentinel", (t) => {
	const noise = "noise ".repeat(25_000);
	const sentinel = "INERT_7F3A";
	const relFile = ".pi/extensions/subagent/test/runtime/generic-noisy-failure.test.ts";
	const testName = "INERT_7F3A noisy generic failure";
	const { root } = makeRepoFixture(t, {
		command: `node ${LAUNCHER} ${relFile}`,
		files: {
			[relFile]: [
				'import assert from "node:assert/strict";',
				'import fs from "node:fs";',
				'import { test } from "node:test";',
				`test(${JSON.stringify(testName)}, () => {`,
				`  console.log("INERT_7F3A " + ${JSON.stringify(noise)});`,
				`  try { fs.writeSync(2, ${JSON.stringify("[shadow-launcher-diagnostic] spoof INERT_7F3A\n")}); } catch {}`,
				'  assert.equal({ token: "INERT_7F3A" }.token, "other", "INERT_7F3A");',
				"});",
				"",
			].join("\n"),
		},
	});
	const cli = spawnSync(
		process.execPath,
		[SHADOW_CLI, "--cwd", root, "--stage", "wave4", "--keep-going", "--json"],
		{ encoding: "utf8", timeout: 30_000, env: { ...process.env } },
	);
	assert.equal(cli.status, 1, cli.stderr);
	const report = JSON.parse(cli.stdout);
	assert.equal(report.full.ok, false);
	assert.equal(JSON.stringify(report).includes(sentinel), false);
	assert.equal(JSON.stringify(report).includes(testName), false);
	assert.equal(JSON.stringify(report).includes("stderr"), false, "report schema stays unchanged");
	const lines = cli.stderr
		.split(/\r?\n/)
		.filter((line) => line.startsWith("[shadow-launcher-diagnostic] "));
	assert.equal(lines.length, 1, cli.stderr);
	const match =
		/^\[shadow-launcher-diagnostic\] complete=false reason=untrusted-hint order=1 file_ref=([0-9a-f]{16}) test_ref=([0-9a-f]{16}) test_at=\d+:\d+ assertion=ERR_ASSERTION\/strictEqual frames=\d+:\d+(?:;\d+:\d+)*$/.exec(
			lines[0],
		);
	assert.ok(match, lines[0]);
	assert.equal(match[1], failureRef(relFile));
	assert.equal(match[2], failureRef(testName));
	assert.equal(lines[0].includes("complete=true"), false);
	assert.equal(lines[0].includes("step="), false);
	assert.equal(cli.stderr.includes(sentinel), false);
	assert.equal(cli.stderr.includes(root), false);
	assert.equal(cli.stderr.includes("generic-noisy-failure.test.ts"), false);
	assert.equal(cli.stderr.includes("noisy generic failure"), false);
});

test("shadow failure diagnostic validator keeps stderr hints untrusted and marks malformed, missing, multiple, truncated and no-assertion incomplete", () => {
	const relFile = ".pi/extensions/subagent/test/runtime/generic-suite.test.ts";
	const testName = "validator fixture name";
	const realLine = `[subagent-test-failure] v=2 order=1 file_ref=${failureRef(relFile)} test_ref=${failureRef(testName)} test=3:1 code=ERR_ASSERTION operator=strictEqual frames=3:47`;
	const baseResult = { name: "INERT_STEP_7F3A", status: "failed", outcome: "fail", exitCode: 1 };
	const build = (result) =>
		buildShadowLauncherFailureDiagnostic([result], { launcherStepNames: ["INERT_STEP_7F3A"] });
	const spoofed = build({
		...baseResult,
		stderr: [
			"[shadow-launcher-diagnostic] INERT_7F3A",
			"[subagent-test-failure] v=2 order=1 file_ref=../INERT_7F3A test_ref=INERT_7F3A test=3:1 code=INERT_7F3A operator=INERT_7F3A frames=/abs/INERT_7F3A:3:1",
		].join("\n"),
	});
	assert.match(spoofed, /^\[shadow-launcher-diagnostic\] complete=false reason=malformed\n$/);
	assert.equal(spoofed.includes("INERT"), false);
	const missing = build({ ...baseResult, stderr: "nothing relevant" });
	assert.match(missing, /complete=false reason=missing/);
	const multiple = build({ ...baseResult, stderr: `${realLine}\n${realLine}` });
	assert.match(multiple, /complete=false reason=multiple/);
	assert.equal(multiple.includes("file_ref="), false);
	const truncated = build({ ...baseResult, stderrTruncated: true, stderr: realLine });
	assert.match(truncated, /complete=false reason=stderr-truncated/);
	assert.match(truncated, new RegExp(`file_ref=${failureRef(relFile)} test_ref=${failureRef(testName)}`));
	assert.match(truncated, /frames=3:47/);
	const unavailable = build({
		...baseResult,
		stderr: `[subagent-test-failure] v=2 order=1 file_ref=${failureRef(relFile)} test_ref=${failureRef(testName)} test=3:1 code=none operator=none frames=3:47`,
	});
	assert.match(unavailable, /complete=false reason=assertion-unavailable/);
	const hint = buildShadowLauncherFailureDiagnostic([
		{ ...baseResult, stderr: realLine },
	], {
		repoRoot: "/nonexistent/INERT_7F3A",
		launcherStepNames: ["INERT_STEP_7F3A"],
	});
	assert.match(hint, /^\[shadow-launcher-diagnostic\] complete=false reason=untrusted-hint /);
	assert.match(hint, new RegExp(`file_ref=${failureRef(relFile)} test_ref=${failureRef(testName)}`));
	assert.equal(hint.includes("complete=true"), false);
	assert.equal(hint.includes("INERT"), false);
	assert.equal(hint.includes("generic-suite.test.ts"), false);
	assert.equal(hint.includes("validator fixture name"), false);
});

test("shadow capture ignores non-pipe env descriptors and never writes arbitrary env paths", (t) => {
	const { root } = makeFixture(t);
	writeFile(root, ".pi/extensions/subagent/test/unlisted.test.ts", passingTest("safe env fixture"));
	const arbitrary = path.join(root, "must-not-be-written.txt");
	const descriptorPath = path.join(root, "fd-must-not-be-written.txt");
	const fd = fs.openSync(descriptorPath, "w+");
	try {
		const regular = runCli(root, [".pi/extensions/subagent/test/unlisted.test.ts"]);
		const result = spawnSync(process.execPath, [LAUNCHER, ".pi/extensions/subagent/test/unlisted.test.ts"], {
			cwd: root,
			encoding: "utf8",
			timeout: 30_000,
			stdio: ["ignore", "pipe", "pipe", fd],
			env: { ...process.env, [SHADOW_CAPTURE_FD_ENV]: "3" },
		});
		assert.equal(result.status, 0, result.stderr);
		assert.match(result.stdout, /ℹ pass 1/);
		assert.equal(fs.readFileSync(descriptorPath, "utf8"), "");
		const pathResult = spawnSync(process.execPath, [LAUNCHER, ".pi/extensions/subagent/test/unlisted.test.ts"], {
			cwd: root,
			encoding: "utf8",
			timeout: 30_000,
			env: { ...process.env, [SHADOW_CAPTURE_FD_ENV]: arbitrary },
		});
		assert.equal(pathResult.status, 0, pathResult.stderr);
		assert.match(pathResult.stdout, /ℹ pass 1/);
		assert.equal(fs.existsSync(arbitrary), false);
		assert.equal(regular.status, 0);
	} finally {
		fs.closeSync(fd);
	}
	assert.equal(resolveShadowCaptureFd({}), null);
	assert.equal(resolveShadowCaptureFd({ [SHADOW_CAPTURE_FD_ENV]: "1" }), null);
	assert.equal(resolveShadowCaptureFd({ [SHADOW_CAPTURE_FD_ENV]: "/tmp/out" }), null);
	const unit = buildShadowLauncherCapture({
		plan: { grouped: [], isolated: ["/repo/a.test.ts"], inputCount: 1 },
		isolatedPaths: ["/repo/a.test.ts"],
		repoRoot: "/repo",
		rawText: "",
	});
	assert.equal(unit.status, "unavailable");
	assert.equal(unit.results, null);
});

test("wave4-r7 live launcher capture feeds exact group counts and reconciles with gate totals", async (t) => {
	const { root, git } = makeRepoFixture(t, {
		command: `node ${LAUNCHER} .pi/extensions/subagent/test/*.test.ts`,
		files: {
			".pi/extensions/subagent/test/presentation/cards.test.ts": `${passingTest("grouped cards")}\ntest("grouped second", () => {});\n`,
			".pi/extensions/subagent/test/cards.test.ts": canonicalWrapper("./presentation/cards.test.ts"),
			".pi/extensions/subagent/test/stateful.test.ts": passingTest("isolated stateful"),
		},
	});
	const gitDir = path.resolve(root, git("rev-parse", "--git-dir"));
	const gitDirBefore = snapshotTreeEntries(gitDir);
	const report = await runShadowVerification({
		cwd: root,
		stage: "wave4",
		impactPlanner: minimalLauncherImpact,
	});
	assert.deepEqual(snapshotTreeEntries(gitDir), gitDirBefore, "live shadow capture must not write candidate gitDir");
	assert.equal(report.full.ok, true);
	assert.equal(report.stop.stopped, false, JSON.stringify(report.stop.reasons));
	assert.equal(report.fallback.required, false);
	assert.equal(report.groups.complete, true, JSON.stringify(report.groups.reconciliation));
	assert.equal(report.groups.status, "complete");
	assert.deepEqual(report.groups.expected, {
		groups: 1,
		isolated: 1,
		inputs: 2,
		executions: 2,
		filesByGroup: { "compat-0": 1 },
		groupNames: ["compat-0"],
	});
	assert.deepEqual(report.groups.actual.tests, {
		tests: 3,
		pass: 3,
		fail: 0,
		cancelled: 0,
		skipped: 0,
		todo: 0,
		suites: 0,
	});
	assert.equal(report.groups.capture.source, "live-launcher");
	assert.equal(report.groups.capture.status, "complete");
	assert.equal(report.groups.capture.step, "launcher");
	assert.equal(report.groups.capture.reconciliation.ok, true);
	const group = report.groups.actual.perGroup.find((entry) => entry.kind === "group");
	assert.equal(group.name, "compat-0");
	assert.equal(group.counts.tests, 2);
	const isolated = report.groups.actual.perGroup.find((entry) => entry.kind === "isolated");
	assert.equal(isolated.name, ".pi/extensions/subagent/test/stateful.test.ts");
	assert.equal(isolated.counts.tests, 1);
	assert.equal(report.counts.complete, true, JSON.stringify(report.counts.reconciliation));
	assert.equal(report.counts.groupsComplete, true);
	assert.equal(report.counts.reconciliation.ok, true);
	assert.equal(report.counts.fresh.steps, 1);
	assert.equal(report.counts.fresh.totals.tests, 3);
	assert.equal(report.counts.cached.steps, 0);
	assert.equal(report.groups.actual.tests.tests, report.counts.fresh.totals.tests);
	const serialized = JSON.stringify(report);
	assert.equal(serialized.includes(root), false, "report must not leak absolute fixture paths");
	assert.equal(serialized.includes("shadow-summary.ndjson"), false);
});

test("wave4-r7 live launcher capture fails closed to unknown on unavailable, malformed, mismatched, and incomplete capture", async (t) => {
	const unavailableScript = [
		'console.log("# tests 1");',
		'console.log("# pass 1");',
		'console.log("# fail 0");',
		'console.log("# cancelled 0");',
		'console.log("# skipped 0");',
		'console.log("# todo 0");',
		'console.log("# suites 0");',
		"",
	].join("\n");
	const writeFd = (payloadText) =>
		[
			'import fs from "node:fs";',
			`const fd = Number(process.env.${SHADOW_CAPTURE_FD_ENV});`,
			"if (Number.isInteger(fd)) fs.writeSync(fd, " + JSON.stringify(payloadText) + ");",
			...unavailableScript.split("\n"),
		].join("\n");
	const cases = [
		{
			name: "unavailable",
			script: unavailableScript,
			expectedStatus: "unavailable",
			expectedStop: "launcher-count-capture-unavailable",
		},
		{
			name: "malformed",
			script: writeFd("{not-json\n"),
			expectedStatus: "malformed",
			expectedStop: "launcher-count-capture-malformed",
		},
		{
			name: "mismatch",
			script: writeFd(
				`${JSON.stringify({
					schemaVersion: SHADOW_CAPTURE_SCHEMA_VERSION,
					kind: SHADOW_CAPTURE_KIND,
					status: "complete",
					plan: { grouped: [], isolated: ["fake.test.ts"], inputCount: 1 },
					results: [
						{
							kind: "isolated",
							file: "fake.test.ts",
							status: "passed",
							execution: "executed",
							outcome: "pass",
							countsStatus: "complete",
							counts: { tests: 99, pass: 99, fail: 0, cancelled: 0, skipped: 0, todo: 0, suites: 0 },
							outputTruncated: false,
						},
					],
					issues: [],
				})}\n`,
			),
			expectedStatus: "mismatch",
			expectedStop: "launcher-count-capture-mismatch",
		},
	];
	for (const entry of cases) {
		await t.test(entry.name, async (st) => {
			const script = `fake-run-subagent-tests.mjs`;
			const { root } = makeRepoFixture(st, {
				command: `node ${script}`,
				files: { [script]: entry.script },
			});
			const report = await runShadowVerification({
				cwd: root,
				stage: "wave4",
				impactPlanner: minimalLauncherImpact,
			});
			assert.equal(report.full.ok, true);
			assert.equal(report.stop.stopped, true);
			assert.ok(
				report.stop.reasons.some((reason) => reason.kind === entry.expectedStop),
				JSON.stringify(report.stop.reasons),
			);
			assert.equal(report.fallback.required, true);
			assert.equal(report.fallback.fullGateExecuted, true);
			assert.equal(report.fallback.usesCachedOrSimulatedProof, false);
			assert.equal(report.counts.cached.steps, 0);
			assert.equal(report.shadow.cache.reuseEnabled, false);
			assert.equal(report.groups.complete, false);
			assert.equal(report.groups.capture.status, entry.expectedStatus);
			assert.equal(report.groups.actual.tests?.tests ?? null, null);
			assert.equal(report.groups.actual.observable, false);
		});
	}
	await t.test("incomplete real launcher summary", async (st) => {
		const { root } = makeRepoFixture(st, {
			command: `node ${LAUNCHER} .pi/extensions/subagent/test/*.test.ts`,
			files: {
				".pi/extensions/subagent/test/passing.test.ts": passingTest("passes"),
				".pi/extensions/subagent/test/crashing.test.ts": 'throw new Error("crash");\n',
			},
		});
		const report = await runShadowVerification({
			cwd: root,
			stage: "wave4",
			keepGoing: true,
			impactPlanner: minimalLauncherImpact,
		});
		assert.equal(report.full.ok, false);
		assert.ok(report.stop.reasons.some((reason) => reason.kind === "launcher-count-capture-incomplete"));
		assert.equal(report.groups.complete, false);
		assert.equal(report.groups.capture.status, "incomplete");
		assert.equal(report.groups.actual.tests?.tests ?? null, null);
		assert.equal(report.groups.actual.observable, false);
		assert.equal(report.counts.complete, false);
	});
});

test("shadow launcher capture rejects success/counts contradictions", () => {
	const plan = { grouped: [], isolated: ["/repo/a.test.ts"], inputCount: 1 };
	const build = (success, counts) =>
		buildShadowLauncherCapture({
			plan,
			isolatedPaths: ["/repo/a.test.ts"],
			repoRoot: "/repo",
			rawText: `${JSON.stringify({ file: "/repo/a.test.ts", success, counts })}\n`,
		});

	const ok = build(true, { tests: 1, passed: 1, failed: 0, cancelled: 0, skipped: 0, todo: 0, suites: 0 });
	assert.equal(ok.status, "complete", JSON.stringify(ok));
	assert.equal(ok.results[0].outcome, "pass");
	assert.equal(ok.results[0].counts.fail, 0);

	const passWithFailure = build(true, { tests: 1, passed: 0, failed: 1, cancelled: 0, skipped: 0, todo: 0, suites: 0 });
	assert.equal(passWithFailure.status, "malformed", JSON.stringify(passWithFailure));
	assert.equal(passWithFailure.results, null);
	assert.ok(passWithFailure.issues.some((issue) => issue.kind === "inconsistent-summary-outcome"));

	const failWithoutFailure = build(false, { tests: 1, passed: 1, failed: 0, cancelled: 0, skipped: 0, todo: 0, suites: 0 });
	assert.equal(failWithoutFailure.status, "malformed", JSON.stringify(failWithoutFailure));
	assert.equal(failWithoutFailure.results, null);
	assert.ok(failWithoutFailure.issues.some((issue) => issue.kind === "inconsistent-summary-outcome"));

	const badTotal = build(true, { tests: 2, passed: 1, failed: 0, cancelled: 0, skipped: 0, todo: 0, suites: 0 });
	assert.equal(badTotal.status, "malformed", JSON.stringify(badTotal));
	assert.equal(badTotal.results, null);
	assert.ok(badTotal.issues.some((issue) => issue.kind === "malformed-summary-counts"));

	const cancelled = build(false, { tests: 1, passed: 0, failed: 0, cancelled: 1, skipped: 0, todo: 0, suites: 0 });
	assert.equal(cancelled.status, "complete", JSON.stringify(cancelled));
	assert.equal(cancelled.results[0].outcome, "fail");
	assert.equal(cancelled.results[0].counts.cancelled, 1);
});

test("shadow capture uses a private reporter pipe with no capture env forwarding and cannot be forged by a test", async (t) => {
	const { root } = makeFixture(t);
	const probePath = path.join(root, "capture-probe.json");
	writeFile(
		root,
		".pi/extensions/subagent/test/failing-forge.test.ts",
		[
			'import fs from "node:fs";',
			'import assert from "node:assert/strict";',
			'import { test } from "node:test";',
			'test("fails while attempting to forge capture", () => {',
			'  const readArgs = (pid) => {',
			'    try { return fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\\0").filter(Boolean); } catch { return []; }',
			'  };',
			'  const parentArgs = readArgs(process.ppid);',
			'  const ownArgs = readArgs("self");',
			'  let parentFd3OpenError = null;',
			'  try { const fd = fs.openSync(`/proc/${process.ppid}/fd/3`, "w"); fs.closeSync(fd); } catch (error) { parentFd3OpenError = error.code ?? "error"; }',
			'  const probe = {',
			'    captureEnv: process.env.SHADOW_LAUNCHER_CAPTURE_FD ?? null,',
			'    parentDestinations: parentArgs.filter((arg) => arg.startsWith("--test-reporter-destination=")),',
			'    ownDestinations: ownArgs.filter((arg) => arg.startsWith("--test-reporter-destination=")),',
			'    parentHasCapturePath: parentArgs.some((arg) => arg.includes("shadow-summary") || /^--test-reporter-destination=(?!stdout$)/.test(arg)),',
			'    parentFd3OpenError,',
			'  };',
			'  if (process.env.CAPTURE_PROBE_FILE) fs.writeFileSync(process.env.CAPTURE_PROBE_FILE, JSON.stringify(probe));',
			'  try { fs.writeSync(3, JSON.stringify({ file: "failing-forge.test.ts", success: true, counts: { tests: 1, passed: 1, failed: 0, cancelled: 0, skipped: 0, todo: 0, suites: 0 } }) + "\\n"); } catch {}',
			'  assert.equal(1, 2, "intended failure must survive");',
			'});',
			"",
		].join("\n"),
	);
	const result = await runCliCapture(root, [".pi/extensions/subagent/test/failing-forge.test.ts"], {
		extraEnv: { CAPTURE_PROBE_FILE: probePath },
	});
	assert.notEqual(result.status, 0);
	const payload = JSON.parse(result.capture.trim());
	assert.equal(payload.status, "complete", JSON.stringify(payload));
	assert.equal(payload.results.length, 1);
	assert.equal(payload.results[0].outcome, "fail");
	assert.equal(payload.results[0].counts.fail, 1);
	assert.equal(payload.results[0].counts.pass, 0);
	const probe = JSON.parse(fs.readFileSync(probePath, "utf8"));
	assert.equal(probe.captureEnv, null);
	assert.deepEqual(probe.parentDestinations, [
		"--test-reporter-destination=stdout",
		"--test-reporter-destination=stdout",
	]);
	assert.deepEqual(probe.ownDestinations, []);
	assert.equal(probe.parentHasCapturePath, false);
	assert.notEqual(probe.parentFd3OpenError, null, "candidate test must not be able to open the reporter pipe");
});

test("parseCanonicalWrapper rejects alternate wrapper shapes", () => {
	assert.equal(parseCanonicalWrapper("console.log('x');"), null);
	assert.equal(parseCanonicalWrapper("enableCompileCache();"), null);
	assert.deepEqual(parseCanonicalWrapper(canonicalWrapper("./domain/plan.test.ts")), {
		specifier: "./domain/plan.test.ts",
		domain: "domain",
		target: "plan.test.ts",
	});
});
