import assert from "node:assert/strict";
import { execFileSync, spawnSync, type SpawnSyncReturns } from "node:child_process";
import {
	chmodSync,
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { test, type TestContext } from "node:test";

const REPO_ROOT = path.resolve(fileURLToPath(new URL("../../../..", import.meta.url)));
const SCRIPT = path.join(REPO_ROOT, "scripts", "check-ruff.sh");
const CI_SCRIPT = path.join(REPO_ROOT, "scripts", "check-ruff-ci.sh");
const CONFIG = path.join(REPO_ROOT, "pyproject.toml");
const QUALITY_GATE = path.join(REPO_ROOT, "tools", "quality-gate.mjs");

function runRuffGate(
	args: string[],
	cwd = REPO_ROOT,
	script = SCRIPT,
	env: NodeJS.ProcessEnv = process.env,
) {
	return spawnSync("/bin/bash", [script, ...args], {
		cwd,
		encoding: "utf8",
		env,
	});
}

function output(result: SpawnSyncReturns<string>): string {
	return `${result.stdout}\n${result.stderr}`;
}

function assertFailed(result: SpawnSyncReturns<string>, expected: RegExp): void {
	assert.equal(result.error, undefined);
	assert.notEqual(result.status, 0, output(result));
	assert.match(output(result), expected);
}

function makeFixture(
	t: TestContext,
	source: string,
	config: string | null = readFileSync(CONFIG, "utf8"),
) {
	const root = mkdtempSync(path.join(tmpdir(), "ahe-ruff-gate-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	mkdirSync(path.join(root, "scripts"));
	const script = path.join(root, "scripts", "check-ruff.sh");
	cpSync(SCRIPT, script);
	if (config !== null) writeFileSync(path.join(root, "pyproject.toml"), config);
	writeFileSync(path.join(root, "fixture.py"), source);
	return { root, script };
}

function git(root: string, args: string[]): string {
	return execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
}

function makeGitFixture(t: TestContext) {
	const root = mkdtempSync(path.join(tmpdir(), "ahe-ruff-gate-git-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	mkdirSync(path.join(root, "scripts"));
	const script = path.join(root, "scripts", "check-ruff.sh");
	cpSync(SCRIPT, script);
	const ciScript = path.join(root, "scripts", "check-ruff-ci.sh");
	cpSync(CI_SCRIPT, ciScript);
	writeFileSync(path.join(root, "pyproject.toml"), readFileSync(CONFIG, "utf8"));
	writeFileSync(path.join(root, "README.md"), "base\n");
	writeFileSync(path.join(root, "obsolete.py"), "print('delete me')\n");
	git(root, ["init", "--quiet"]);
	git(root, ["config", "user.email", "ruff@example.invalid"]);
	git(root, ["config", "user.name", "Ruff Gate Test"]);
	git(root, ["add", "."]);
	git(root, ["commit", "--quiet", "-m", "base"]);
	const base = git(root, ["rev-parse", "HEAD"]);

	const bin = path.join(root, "bin");
	mkdirSync(bin);
	const callLog = path.join(root, "uvx-called");
	const fakeUvx = path.join(bin, "uvx");
	writeFileSync(
		fakeUvx,
		'#!/bin/bash\nprintf "uvx called\\n" >> "$RUFF_TEST_CALL_LOG"\nexit 99\n',
	);
	chmodSync(fakeUvx, 0o755);
	return { root, script, ciScript, base, bin, callLog };
}

function commitFixture(root: string, message: string): void {
	git(root, ["add", "-A"]);
	git(root, ["commit", "--quiet", "-m", message]);
}

function runGitFixture(
	fixture: ReturnType<typeof makeGitFixture>,
	args: string[],
	env: NodeJS.ProcessEnv = {},
) {
	return runRuffGate(args, fixture.root, fixture.script, {
		...process.env,
		PATH: `${fixture.bin}:/usr/bin:/bin`,
		RUFF_TEST_CALL_LOG: fixture.callLog,
		...env,
	});
}

test("the pinned Ruff gate checks and formats an explicit Python file", () => {
	const result = runRuffGate(["scripts/validate.py"]);
	assert.equal(result.status, 0, output(result));
	assert.match(result.stdout, /ruff 0\.16\.4/);
	assert.match(result.stdout, /scripts\/validate\.py/);
});

test("the workflow and checked-in config select the same exact Ruff version", () => {
	const workflow = readFileSync(path.join(REPO_ROOT, ".github", "workflows", "checks.yml"), "utf8");
	const config = readFileSync(CONFIG, "utf8");
	assert.match(workflow, /astral-sh\/setup-uv@/);
	assert.match(workflow, /version: 0\.13\.10/);
	assert.match(workflow, /bash scripts\/check-ruff-ci\.sh/);
	assert.match(config, /required-version\s*=\s*"==0\.16\.4"/);
	assert.match(config, /select = \["E4", "E7", "E9", "F", "FURB167"\]/);
	assert.doesNotMatch(config, /^\s*(ignore|extend-ignore|exclude|extend-exclude)\s*=/m);
	assert.match(readFileSync(SCRIPT, "utf8"), /RUFF_VERSION="0\.16\.4"/);
});

test("CI fetches a nonempty event base before the shared Ruff command", () => {
	const workflow = readFileSync(path.join(REPO_ROOT, ".github", "workflows", "checks.yml"), "utf8");
	assert.ok(
		workflow.includes("RUFF_BASE_SHA: ${{ github.event.pull_request.base.sha || github.event.before }}"),
		"CI must supply the pull request base or push before SHA",
	);
	assert.ok(
		workflow.includes('run: test -n "$RUFF_BASE_SHA" && git fetch origin "$RUFF_BASE_SHA"'),
		"CI must reject a missing base and fetch the exact SHA",
	);
	assert.ok(
		workflow.includes('run: bash scripts/check-ruff-ci.sh "${RUFF_BASE_SHA-$(git rev-parse HEAD^)}"'),
		"CI must use the SIGPIPE-safe CI wrapper",
	);
});

test("quality-gate Ruff receipts cannot reuse a pass across effective base SHAs", (t) => {
	const fixture = makeGitFixture(t);
	rmSync(fixture.bin, { recursive: true, force: true });
	mkdirSync(path.join(fixture.root, ".agent"));
	cpSync(
		path.join(REPO_ROOT, ".agent", "quality.yaml"),
		path.join(fixture.root, ".agent", "quality.yaml"),
	);
	writeFileSync(path.join(fixture.root, "fixture.py"), "import os\n");
	commitFixture(fixture.root, "add invalid Python and quality config");
	const head = git(fixture.root, ["rev-parse", "HEAD"]);

	const runAtBase = (base: string) =>
		spawnSync(
			process.execPath,
			[QUALITY_GATE, "--check", "ruff", "--cwd", fixture.root, "--json"],
			{
				encoding: "utf8",
				env: { ...process.env, RUFF_BASE_SHA: base, UV_OFFLINE: "1", RUFF_NO_CACHE: "true" },
			},
		);

	const documentationOnly = runAtBase(head);
	assert.equal(documentationOnly.status, 0, output(documentationOnly));
	assert.equal(JSON.parse(documentationOnly.stdout).results[0].status, "passed");

	const invalidPython = runAtBase(fixture.base);
	assert.equal(invalidPython.status, 1, output(invalidPython));
	const result = JSON.parse(invalidPython.stdout).results[0];
	assert.equal(result.status, "failed");
	assert.match(`${result.stdout}\n${result.stderr}`, /F401/);
});

test("an empty explicit file set fails before Ruff can execute", () => {
	assertFailed(runRuffGate([]), /at least one changed Python file/);
});

test("CI wrapper: non-Python-only change succeeds without executing Ruff", (t) => {
	const fixture = makeGitFixture(t);
	writeFileSync(path.join(fixture.root, "README.md"), "changed\n");
	commitFixture(fixture.root, "documentation only");

	const result = runRuffGate([fixture.base], fixture.root, fixture.ciScript, {
		...process.env,
		PATH: `${fixture.bin}:/usr/bin:/bin`,
		RUFF_TEST_CALL_LOG: fixture.callLog,
	});
	assert.equal(result.status, 0, output(result));
	assert.match(result.stdout, /No Python files changed; explicitly skipping Ruff gate/);
	assert.equal(existsSync(fixture.callLog), false, "Ruff must not receive an empty input set");
});

test("CI wrapper: deletion-only Python change succeeds without executing Ruff", (t) => {
	const fixture = makeGitFixture(t);
	rmSync(path.join(fixture.root, "obsolete.py"));
	commitFixture(fixture.root, "delete Python source");

	const result = runRuffGate([fixture.base], fixture.root, fixture.ciScript, {
		...process.env,
		PATH: `${fixture.bin}:/usr/bin:/bin`,
		RUFF_TEST_CALL_LOG: fixture.callLog,
	});
	assert.equal(result.status, 0, output(result));
	assert.match(result.stdout, /No Python files changed; explicitly skipping Ruff gate/);
	assert.equal(existsSync(fixture.callLog), false, "Ruff must not receive an empty input set");
});

test("check-ruff.sh --changed: empty Python set fails closed (ticket 29)", (t) => {
	const fixture = makeGitFixture(t);
	writeFileSync(path.join(fixture.root, "README.md"), "changed\n");
	commitFixture(fixture.root, "documentation only");

	const result = runGitFixture(fixture, ["--changed", fixture.base]);
	assert.equal(result.status, 2, output(result));
	assert.match(result.stderr, /nonempty changed-Python-file set/);
	assert.equal(existsSync(fixture.callLog), false, "Ruff must not execute");
});

test("changed mode checks tracked and untracked working-tree Python files", (t) => {
	const fixture = makeGitFixture(t);
	writeFileSync(path.join(fixture.root, "obsolete.py"), 'print("tracked")\n');
	writeFileSync(path.join(fixture.root, "fixture.py"), 'print("untracked")\n');

	const result = runRuffGate(["--changed", fixture.base], fixture.root, fixture.script);
	assert.equal(result.status, 0, output(result));
	assert.match(result.stdout, /Ruff input: fixture\.py/);
	assert.match(result.stdout, /Ruff input: obsolete\.py/);
});

test("explicit Ruff inputs do not expand @-prefixed argument files", (t) => {
	const fixture = makeFixture(t, 'print("ok")\n');
	writeFileSync(
		path.join(fixture.root, "payload.py"),
		"def broken(  # EXPLICIT-ARGUMENT-FILE-MARKER\n",
	);
	writeFileSync(path.join(fixture.root, "args.py"), "payload.py\n");
	writeFileSync(path.join(fixture.root, "@args.py"), "payload.py\n");

	const result = runRuffGate(["@args.py"], fixture.root, fixture.script, {
		...process.env,
		UV_OFFLINE: "1",
		RUFF_NO_CACHE: "true",
	});
	assert.doesNotMatch(output(result), /EXPLICIT-ARGUMENT-FILE-MARKER/);
	assertFailed(result, /@args\.py:\d+:/);
});

test("changed Ruff inputs do not expand @-prefixed argument files", (t) => {
	const fixture = makeGitFixture(t);
	rmSync(fixture.bin, { recursive: true, force: true });
	writeFileSync(
		path.join(fixture.root, "payload.py"),
		"def broken(  # CHANGED-ARGUMENT-FILE-MARKER\n",
	);
	writeFileSync(path.join(fixture.root, "args.py"), "payload.py\n");
	commitFixture(fixture.root, "add argument file and payload");
	const base = git(fixture.root, ["rev-parse", "HEAD"]);
	writeFileSync(path.join(fixture.root, "@args.py"), "payload.py\n");
	commitFixture(fixture.root, "add @-prefixed Python path");

	const result = runRuffGate(["--changed", base], fixture.root, fixture.script, {
		...process.env,
		UV_OFFLINE: "1",
		RUFF_NO_CACHE: "true",
	});
	assert.doesNotMatch(output(result), /CHANGED-ARGUMENT-FILE-MARKER/);
	assertFailed(result, /@args\.py:\d+:/);
});

test("Ruff accepts leading-hyphen paths in explicit and changed modes", (t) => {
	const explicit = makeFixture(t, 'print("ok")\n');
	writeFileSync(path.join(explicit.root, "-dash.py"), 'print("ok")\n');
	const explicitResult = runRuffGate(["-dash.py"], explicit.root, explicit.script, {
		...process.env,
		UV_OFFLINE: "1",
		RUFF_NO_CACHE: "true",
	});
	assert.equal(explicitResult.status, 0, output(explicitResult));

	const changed = makeGitFixture(t);
	rmSync(changed.bin, { recursive: true, force: true });
	writeFileSync(path.join(changed.root, "-dash.py"), 'print("ok")\n');
	commitFixture(changed.root, "add leading-hyphen Python path");
	const changedResult = runRuffGate(
		["--changed", changed.base],
		changed.root,
		changed.script,
		{ ...process.env, UV_OFFLINE: "1", RUFF_NO_CACHE: "true" },
	);
	assert.equal(changedResult.status, 0, output(changedResult));
});

test("explicit Ruff inputs reject symlinks resolving outside the repository", (t) => {
	const fixture = makeGitFixture(t);
	const outside = mkdtempSync(path.join(tmpdir(), "ahe-ruff-outside-"));
	t.after(() => rmSync(outside, { recursive: true, force: true }));
	const externalSource = path.join(outside, "external.py");
	writeFileSync(externalSource, "import os  # EXTERNAL-SOURCE-MARKER\n");
	symlinkSync(externalSource, path.join(fixture.root, "escape.py"));

	const result = runGitFixture(fixture, ["escape.py"]);
	assertFailed(result, /outside the repository/);
	assert.doesNotMatch(output(result), /EXTERNAL-SOURCE-MARKER/);
	assert.equal(existsSync(fixture.callLog), false, "Ruff must not receive an escaping input");
});

test("changed Ruff inputs reject symlinks resolving outside the repository", (t) => {
	const fixture = makeGitFixture(t);
	const outside = mkdtempSync(path.join(tmpdir(), "ahe-ruff-outside-"));
	t.after(() => rmSync(outside, { recursive: true, force: true }));
	const externalSource = path.join(outside, "external.py");
	writeFileSync(externalSource, "import os  # EXTERNAL-SOURCE-MARKER\n");
	symlinkSync(externalSource, path.join(fixture.root, "escape.py"));
	commitFixture(fixture.root, "add escaping Python symlink");

	const result = runGitFixture(fixture, ["--changed", fixture.base]);
	assertFailed(result, /outside the repository/);
	assert.doesNotMatch(output(result), /EXTERNAL-SOURCE-MARKER/);
	assert.equal(existsSync(fixture.callLog), false, "Ruff must not receive an escaping input");
});

test("changed mode checks regular Python introduced by a Git type change", (t) => {
	const fixture = makeGitFixture(t);
	const changing = path.join(fixture.root, "changing.py");
	symlinkSync("README.md", changing);
	commitFixture(fixture.root, "add Python symlink");
	const base = git(fixture.root, ["rev-parse", "HEAD"]);
	rmSync(changing);
	writeFileSync(changing, "import os\n");
	commitFixture(fixture.root, "replace symlink with Python source");

	const result = runRuffGate(["--changed", base], fixture.root, fixture.script);
	assertFailed(result, /F401/);
});

test("changed mode handles NUL-delimited tracked and untracked Unicode and newline paths", (t) => {
	const fixture = makeGitFixture(t);
	const trackedName = "tracked\ncafé.py";
	const untrackedName = "café.py";
	writeFileSync(path.join(fixture.root, trackedName), 'print("tracked")\n');
	commitFixture(fixture.root, "add tracked Unicode newline path");
	writeFileSync(path.join(fixture.root, untrackedName), 'print("untracked")\n');

	const result = runRuffGate(["--changed", fixture.base], fixture.root, fixture.script);
	assert.equal(result.status, 0, output(result));
	assert.ok(result.stdout.includes(trackedName), output(result));
	assert.ok(result.stdout.includes(untrackedName), output(result));
});

test("changed mode propagates tracked and untracked Git enumeration failures", (t) => {
	const fixture = makeGitFixture(t);
	const fakeGit = path.join(fixture.bin, "git");
	writeFileSync(
		fakeGit,
		'#!/bin/bash\nif [ "${1:-}" = "$RUFF_TEST_GIT_FAIL" ]; then\n  echo "synthetic git failure" >&2\n  exit 42\nfi\nexec /usr/bin/git "$@"\n',
	);
	chmodSync(fakeGit, 0o755);

	for (const [command, message] of [
		["diff", /could not enumerate changed Python files/],
		["ls-files", /could not enumerate untracked Python files/],
	] as const) {
		const result = runGitFixture(fixture, ["--changed", fixture.base], {
			RUFF_TEST_GIT_FAIL: command,
		});
		assertFailed(result, message);
		assert.match(output(result), /synthetic git failure/);
	}
	assert.equal(existsSync(fixture.callLog), false, "enumeration failures must precede Ruff");
});

test("invalid and unavailable changed bases fail before Ruff", (t) => {
	const fixture = makeGitFixture(t);
	for (const base of ["not-a-sha", "0".repeat(40), "1".repeat(40)]) {
		assertFailed(runGitFixture(fixture, ["--changed", base]), /base commit|full, nonzero/);
	}
	assertFailed(runGitFixture(fixture, ["--changed"]), /exactly one base commit/);
	assert.equal(existsSync(fixture.callLog), false, "invalid bases must fail before Ruff executes");
});

test("a synthetic lint error in a temporary copy fails", (t) => {
	const fixture = makeFixture(t, 'import os\n\nprint("lint")\n');
	const result = runRuffGate(["fixture.py"], fixture.root, fixture.script);
	assertFailed(result, /F401/);
});

test("a synthetic format difference in a temporary copy fails", (t) => {
	const fixture = makeFixture(t, "def answer( value ):\n    return value\n");
	const result = runRuffGate(["fixture.py"], fixture.root, fixture.script);
	assertFailed(result, /1 file would be reformatted/);
	assert.match(result.stdout, /All checks passed!/);
});

test("a config symlink outside the repository is rejected before Ruff invocation", (t) => {
	const fixture = makeGitFixture(t);
	const outside = mkdtempSync(path.join(tmpdir(), "ahe-ruff-outside-config-"));
	t.after(() => rmSync(outside, { recursive: true, force: true }));
	const externalConfig = path.join(outside, "pyproject.toml");
	writeFileSync(externalConfig, "invalid = [ # EXTERNAL-CONFIG-MARKER\n");
	rmSync(path.join(fixture.root, "pyproject.toml"));
	symlinkSync(externalConfig, path.join(fixture.root, "pyproject.toml"));

	const realUvx = execFileSync("/bin/sh", ["-c", "command -v uvx"], {
		encoding: "utf8",
	}).trim();
	const fakeUvx = path.join(fixture.bin, "uvx");
	writeFileSync(
		fakeUvx,
		'#!/bin/bash\nprintf "uvx called\\n" >> "$RUFF_TEST_CALL_LOG"\nexec "$REAL_UVX" "$@"\n',
	);
	chmodSync(fakeUvx, 0o755);
	const result = runGitFixture(fixture, ["obsolete.py"], {
		REAL_UVX: realUvx,
		UV_OFFLINE: "1",
		RUFF_NO_CACHE: "true",
	});
	assert.doesNotMatch(output(result), /EXTERNAL-CONFIG-MARKER/);
	assertFailed(result, /Ruff config resolves outside the repository/);
	assert.equal(existsSync(fixture.callLog), false, "Ruff must not receive an escaping config");
});

test("a missing explicit config fails", (t) => {
	const fixture = makeFixture(t, 'print("ok")\n', null);
	const result = runRuffGate(["fixture.py"], fixture.root, fixture.script);
	assertFailed(result, /pyproject\.toml is missing/);
});

test("an explicitly wrong config fails", (t) => {
	const fixture = makeFixture(
		t,
		'print("ok")\n',
		'[tool.ruff]\nrequired-version = "==0.0.0"\n',
	);
	const result = runRuffGate(["fixture.py"], fixture.root, fixture.script);
	assertFailed(result, /Required version `==0\.0\.0` does not match the running version `0\.16\.4`/);
});

test("a Ruff version mismatch fails before lint or format", (t) => {
	const fixture = makeFixture(t, 'print("ok")\n');
	const bin = path.join(fixture.root, "bin");
	mkdirSync(bin);
	const fakeUvx = path.join(bin, "uvx");
	writeFileSync(fakeUvx, '#!/bin/bash\nprintf "ruff 0.0.0\\n"\n');
	chmodSync(fakeUvx, 0o755);
	const result = runRuffGate(["fixture.py"], fixture.root, fixture.script, {
		...process.env,
		PATH: `${bin}:/usr/bin:/bin`,
	});
	assertFailed(result, /expected ruff 0\.16\.4, got: ruff 0\.0\.0/);
});

test("a missing uvx tool fails", (t) => {
	const fixture = makeFixture(t, 'print("ok")\n');
	const emptyBin = path.join(fixture.root, "empty-bin");
	mkdirSync(emptyBin);
	const result = runRuffGate(["fixture.py"], fixture.root, fixture.script, {
		...process.env,
		PATH: emptyBin,
	});
	assertFailed(result, /uvx is required/);
});
