import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	copyFileSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readlinkSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { test, type TestContext } from "node:test";

const REPO_ROOT = path.resolve(new URL("../../../..", import.meta.url).pathname);
const SCRIPT = path.join(REPO_ROOT, ".pi/extensions/subagent/test/setup-deps.sh");
const PI = "@earendil-works/pi-coding-agent";
const DEPENDENCIES = ["@earendil-works/pi-ai", "@earendil-works/pi-tui", "typebox"] as const;

type Sandbox = { root: string; repo: string; globalRoot: string; script: string };

// Copy the script into a throwaway repository: its repository-root derivation
// must remain under test, and no invocation may touch the real node_modules.
function sandbox(t: TestContext): Sandbox {
	const root = mkdtempSync(path.join(tmpdir(), "setup-deps-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const repo = path.join(root, "repo");
	const script = path.join(repo, ".pi/extensions/subagent/test/setup-deps.sh");
	mkdirSync(path.dirname(script), { recursive: true });
	copyFileSync(SCRIPT, script);
	const globalRoot = path.join(root, "global");
	mkdirSync(globalRoot, { recursive: true });
	return { root, repo, globalRoot, script };
}

function packageDir(root: string, name: string): string {
	const dir = path.join(root, name);
	mkdirSync(dir, { recursive: true });
	writeFileSync(path.join(dir, "package.json"), "{}\n");
	return dir;
}

function seedNested(box: Sandbox): void {
	const piRoot = packageDir(box.globalRoot, PI);
	for (const dependency of DEPENDENCIES) packageDir(path.join(piRoot, "node_modules"), dependency);
}

function seedFlat(box: Sandbox): void {
	packageDir(box.globalRoot, PI);
	for (const dependency of DEPENDENCIES) packageDir(box.globalRoot, dependency);
}

function runSetup(box: Sandbox) {
	return spawnSync("bash", [box.script], {
		cwd: box.root,
		env: { ...process.env, PI_GLOBAL_ROOT: box.globalRoot },
		encoding: "utf8",
	});
}

function assertLinks(box: Sandbox, dependencyRoot: (dependency: string) => string): void {
	const expected = new Map([
		[PI, path.join(box.globalRoot, PI)],
		...DEPENDENCIES.map((dependency) => [dependency, dependencyRoot(dependency)] as const),
	]);
	for (const [name, target] of expected) {
		const link = path.join(box.repo, "node_modules", name);
		assert.equal(lstatSync(link).isSymbolicLink(), true, `${name} should be a symlink`);
		assert.equal(readlinkSync(link), target, `${name} should resolve to the fixture package`);
	}
}

test("links dependencies nested inside pi-coding-agent", (t) => {
	const box = sandbox(t);
	seedNested(box);
	const result = runSetup(box);

	assert.equal(result.status, 0, result.stderr);
	assertLinks(box, (dependency) => path.join(box.globalRoot, PI, "node_modules", dependency));
});

test("links dependencies flat beside pi-coding-agent", (t) => {
	const box = sandbox(t);
	seedFlat(box);
	const result = runSetup(box);

	assert.equal(result.status, 0, result.stderr);
	assertLinks(box, (dependency) => path.join(box.globalRoot, dependency));
});

for (const missing of [PI, ...DEPENDENCIES]) {
	test(`fails before creating links when ${missing} is missing`, (t) => {
		const box = sandbox(t);
		seedFlat(box);
		rmSync(path.join(box.globalRoot, missing), { recursive: true });
		const result = runSetup(box);

		assert.notEqual(result.status, 0, "an incomplete global install must fail");
		assert.ok(result.stderr.includes(missing), `stderr should name ${missing}: ${result.stderr}`);
		assert.equal(existsSync(path.join(box.repo, "node_modules")), false, "preflight must finish before mkdir or ln");
	});
}
