import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
	chmodSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readlinkSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { test, type TestContext } from "node:test";

const REPO_ROOT = path.resolve(new URL("../../../..", import.meta.url).pathname);
const SCRIPT = path.join(REPO_ROOT, ".pi/extensions/subagent/test/setup-deps.sh");
const DEPENDENCIES = {
	"@earendil-works/pi-coding-agent": "1.10.0",
	"@earendil-works/pi-ai": "1.10.0",
	"@earendil-works/pi-tui": "1.10.0",
	typebox: "1.3.27",
} as const;
const MARKER = ".ahe-test-deps";

type Sandbox = { root: string; repo: string; script: string; npmLog: string; env: NodeJS.ProcessEnv };

function sandbox(t: TestContext): Sandbox {
	const root = mkdtempSync(path.join(tmpdir(), "setup-deps-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const repo = path.join(root, "repo");
	const script = path.join(repo, ".pi/extensions/subagent/test/setup-deps.sh");
	mkdirSync(path.dirname(script), { recursive: true });
	copyFileSync(SCRIPT, script);
	writeFileSync(path.join(repo, "package.json"), "{}\n");
	writeFileSync(path.join(repo, "package-lock.json"), '{"lockfileVersion":3}\n');
	const bin = path.join(root, "bin");
	mkdirSync(bin);
	const npm = path.join(bin, "npm");
	writeFileSync(npm, `#!/usr/bin/env bash
printf '%s\\0' "$@" >> "$NPM_LOG"
printf '\\n' >> "$NPM_LOG"
printf '%s\\n' "$PWD" > "$NPM_LOG.cwd"
mkdir -p node_modules
`);
	chmodSync(npm, 0o755);
	const npmLog = path.join(root, "npm.log");
	return {
		root,
		repo,
		script,
		npmLog,
		env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, NPM_LOG: npmLog },
	};
}

function runSetup(box: Sandbox) {
	return spawnSync("bash", [box.script], {
		cwd: box.root,
		env: box.env,
		encoding: "utf8",
	});
}

function npmCalls(box: Sandbox): string[][] {
	if (!existsSync(box.npmLog)) return [];
	return readFileSync(box.npmLog, "utf8").split("\n").filter(Boolean).map((line) => line.split("\0").slice(0, -1));
}

function runSetupAsync(box: Sandbox): Promise<{ status: number | null; stderr: string }> {
	return new Promise((resolve, reject) => {
		const child = spawn("bash", [box.script], {
			cwd: box.root,
			env: box.env,
			stdio: ["ignore", "ignore", "pipe"],
		});
		let stderr = "";
		child.stderr.setEncoding("utf8");
		child.stderr.on("data", (chunk) => { stderr += chunk; });
		child.on("error", reject);
		child.on("close", (status) => resolve({ status, stderr }));
	});
}

test("installs the lockfile project-locally without scripts, audit, or funding network calls", (t) => {
	const box = sandbox(t);
	const result = runSetup(box);

	assert.equal(result.status, 0, result.stderr);
	assert.deepEqual(npmCalls(box), [["ci", "--ignore-scripts", "--no-audit", "--no-fund"]]);
	assert.equal(readFileSync(`${box.npmLog}.cwd`, "utf8").trim(), box.repo);
	assert.equal(existsSync(path.join(box.repo, "node_modules", MARKER)), true);
});

test("a dependency directory previously installed by this script can be reproduced again", (t) => {
	const box = sandbox(t);
	mkdirSync(path.join(box.repo, "node_modules"), { recursive: true });
	writeFileSync(path.join(box.repo, "node_modules", MARKER), "previous lock\n");
	const result = runSetup(box);

	assert.equal(result.status, 0, result.stderr);
	assert.equal(npmCalls(box).length, 1);
});

test("concurrent installers for one checkout never run npm ci at the same time", async (t) => {
	const box = sandbox(t);
	const state = path.join(box.root, "npm-state");
	mkdirSync(state);
	writeFileSync(path.join(state, "active"), "0\n");
	writeFileSync(path.join(state, "max"), "0\n");
	writeFileSync(path.join(state, "calls"), "0\n");
	const npm = path.join(box.root, "bin", "npm");
	writeFileSync(npm, `#!/usr/bin/env bash
set -euo pipefail
mkdir -p node_modules
(
	flock 9
	active=$(cat "$NPM_STATE/active")
	active=$((active + 1))
	printf '%s\\n' "$active" > "$NPM_STATE/active"
	max=$(cat "$NPM_STATE/max")
	if (( active > max )); then printf '%s\\n' "$active" > "$NPM_STATE/max"; fi
	calls=$(cat "$NPM_STATE/calls")
	printf '%s\\n' "$((calls + 1))" > "$NPM_STATE/calls"
) 9> "$NPM_STATE/guard"
sleep 0.4
(
	flock 9
	active=$(cat "$NPM_STATE/active")
	printf '%s\\n' "$((active - 1))" > "$NPM_STATE/active"
) 9> "$NPM_STATE/guard"
`);
	chmodSync(npm, 0o755);
	box.env.NPM_STATE = state;

	const results = await Promise.all([runSetupAsync(box), runSetupAsync(box)]);
	for (const result of results) assert.equal(result.status, 0, result.stderr);
	assert.equal(readFileSync(path.join(state, "calls"), "utf8").trim(), "2");
	assert.equal(readFileSync(path.join(state, "max"), "utf8").trim(), "1", "npm ci calls must be serialized across the whole install");
});

for (const dependency of Object.keys(DEPENDENCIES)) {
	test(`refuses to replace an existing host symlink for ${dependency}`, (t) => {
		const box = sandbox(t);
		const link = path.join(box.repo, "node_modules", dependency);
		const target = path.join(box.root, "host-package");
		mkdirSync(path.dirname(link), { recursive: true });
		mkdirSync(target);
		symlinkSync(target, link);
		const result = runSetup(box);

		assert.notEqual(result.status, 0, "an existing host link must not be replaced");
		assert.match(result.stderr, /symlink|refusing/u);
		assert.equal(readlinkSync(link), target);
		assert.deepEqual(npmCalls(box), [], "npm must not run when host links are present");
	});
}

test("refuses an unmarked non-empty node_modules instead of deleting user work", (t) => {
	const box = sandbox(t);
	const sentinel = path.join(box.repo, "node_modules", "keep-me");
	mkdirSync(path.dirname(sentinel), { recursive: true });
	writeFileSync(sentinel, "user work\n");
	const result = runSetup(box);

	assert.notEqual(result.status, 0);
	assert.match(result.stderr, /refusing|not installed by this script/u);
	assert.equal(readFileSync(sentinel, "utf8"), "user work\n");
	assert.deepEqual(npmCalls(box), []);
});

test("direct test dependencies are exact and covered by the npm lockfile", () => {
	const manifest = JSON.parse(readFileSync(path.join(REPO_ROOT, "package.json"), "utf8")) as {
		devDependencies?: Record<string, string>;
	};
	const lock = JSON.parse(readFileSync(path.join(REPO_ROOT, "package-lock.json"), "utf8")) as {
		lockfileVersion: number;
		packages: Record<string, { version?: string; resolved?: string; integrity?: string; devDependencies?: Record<string, string> }>;
	};

	assert.equal(lock.lockfileVersion, 3);
	assert.deepEqual(lock.packages[""].devDependencies, DEPENDENCIES);
	for (const [name, version] of Object.entries(DEPENDENCIES)) {
		assert.equal(manifest.devDependencies?.[name], version, `${name} must be an exact project-local dev dependency`);
		const locked = lock.packages[`node_modules/${name}`];
		assert.ok(locked, `${name} must have a lock entry`);
		assert.equal(locked.version, version);
		assert.ok(locked.resolved, `${name} must have a resolved artifact`);
		assert.ok(locked.integrity, `${name} must have an integrity hash`);
	}
});

test("dependency setup contains no global-install or symlink fallback", () => {
	const script = readFileSync(SCRIPT, "utf8");
	const workflow = readFileSync(path.join(REPO_ROOT, ".github/workflows/checks.yml"), "utf8");
	for (const text of [script, workflow]) {
		assert.doesNotMatch(text, /npm (?:install -g|root -g)|PI_GLOBAL_ROOT|ln -s/u);
	}
	assert.match(workflow, /bash \.pi\/extensions\/subagent\/test\/setup-deps\.sh/u);
});
