import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import {
	CONCURRENCY,
	GROUPS,
	TEST_DIR,
	buildNodeTestArgs,
	createGroupEntrySource,
	parseCanonicalWrapper,
	planTestRun,
	validateGroupDefinitions,
	validateWrapperFile,
} from "./run-subagent-tests.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const LAUNCHER = path.join(import.meta.dirname, "run-subagent-tests.mjs");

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

test("parseCanonicalWrapper rejects alternate wrapper shapes", () => {
	assert.equal(parseCanonicalWrapper("console.log('x');"), null);
	assert.equal(parseCanonicalWrapper("enableCompileCache();"), null);
	assert.deepEqual(parseCanonicalWrapper(canonicalWrapper("./domain/plan.test.ts")), {
		specifier: "./domain/plan.test.ts",
		domain: "domain",
		target: "plan.test.ts",
	});
});
