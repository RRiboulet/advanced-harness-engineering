// The `pi` manifest in package.json is the only thing that makes this repo
// installable somewhere else, and it fails silently: with no manifest pi looks
// for conventional `extensions/` and `skills/` directories at the package root,
// finds none, and `pi install` reports success while loading nothing.
//
// So this asserts the manifest against the filesystem in both directions — every
// listed path exists, and every extension/skill in the tree is listed. Adding an
// extension and forgetting the manifest is the failure that actually happens.

import { DefaultResourceLoader } from "@earendil-works/pi-coding-agent";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { test } from "node:test";

const REPO_ROOT = path.resolve(new URL("../../../..", import.meta.url).pathname);
const manifest = JSON.parse(readFileSync(path.join(REPO_ROOT, "package.json"), "utf8")) as {
	name?: string;
	version?: string;
	private?: boolean;
	pi?: { extensions?: string[]; skills?: string[] };
};

test("package.json declares a pi manifest for this repo", () => {
	assert.equal(manifest.name, "advanced-harness-engineering");
	assert.equal(manifest.private, true, "this repo is not published to npm");
	assert.ok(manifest.pi, "without a pi key the repo installs nothing");
	assert.ok((manifest.pi?.extensions?.length ?? 0) > 0);
	assert.ok((manifest.pi?.skills?.length ?? 0) > 0);
});

test("every path in the pi manifest exists", () => {
	for (const rel of [...(manifest.pi?.extensions ?? []), ...(manifest.pi?.skills ?? [])]) {
		assert.ok(existsSync(path.join(REPO_ROOT, rel)), `package.json lists a missing path: ${rel}`);
	}
});

test("every extension in .pi/extensions is listed in the manifest", () => {
	// Entry points only: a directory contributes its index.ts, and the rest of a
	// multi-file extension's directory is its internals. subagent/test/ is a test
	// suite that installs nothing.
	const entry = path.join(REPO_ROOT, ".pi/extensions");
	const expected: string[] = [];
	for (const name of readdirSync(entry)) {
		const full = path.join(entry, name);
		if (statSync(full).isDirectory()) {
			assert.ok(existsSync(path.join(full, "index.ts")), `${name}/ has no index.ts to install`);
			expected.push(`.pi/extensions/${name}/index.ts`);
		} else if (name.endsWith(".ts")) {
			expected.push(`.pi/extensions/${name}`);
		}
	}
	const listed = [...(manifest.pi?.extensions ?? [])].sort();
	assert.deepEqual(listed, expected.sort());
});

test("every skill in skills/ is listed in the manifest", () => {
	const skillsRoot = path.join(REPO_ROOT, "skills");
	const expected = readdirSync(skillsRoot)
		.filter((name) => statSync(path.join(skillsRoot, name)).isDirectory())
		.map((name) => `skills/${name}`)
		.sort();
	assert.deepEqual([...(manifest.pi?.skills ?? [])].sort(), expected);
});

test("DefaultResourceLoader discovers all 31 skills in package-free mode with no collisions", async (t) => {
	const tmpRoot = mkdtempSync(path.join(tmpdir(), "pi-package-free-skills-"));
	const agentDir = path.join(tmpRoot, "agent");
	const homeDir = path.join(tmpRoot, "home");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(homeDir, { recursive: true });

	const prevHome = process.env.HOME;
	const prevUserProfile = process.env.USERPROFILE;
	const restoreEnv = () => {
		if (prevHome === undefined) {
			delete process.env.HOME;
		} else {
			process.env.HOME = prevHome;
		}
		if (prevUserProfile === undefined) {
			delete process.env.USERPROFILE;
		} else {
			process.env.USERPROFILE = prevUserProfile;
		}
	};
	t.after(() => {
		restoreEnv();
		rmSync(tmpRoot, { recursive: true, force: true });
	});

	process.env.HOME = homeDir;
	process.env.USERPROFILE = homeDir;

	try {
		const loader = new DefaultResourceLoader({
			cwd: REPO_ROOT,
			agentDir,
			noExtensions: true,
			noPromptTemplates: true,
			noThemes: true,
			noContextFiles: true,
		});
		await loader.reload();

		const { skills, diagnostics } = loader.getSkills();
		const collisions = diagnostics.filter((d) => d.type === "collision");
		assert.deepEqual(collisions, []);

		const expectedNames = (manifest.pi?.skills ?? []).map((rel) => path.basename(rel)).sort();
		assert.equal(expectedNames.length, 31);
		assert.equal(skills.length, 31);
		assert.deepEqual(
			skills.map((skill) => skill.name).sort(),
			expectedNames,
		);
	} finally {
		restoreEnv();
	}
});

test("package.json version matches top numbered release heading in CHANGELOG.md", () => {
	const changelog = readFileSync(path.join(REPO_ROOT, "CHANGELOG.md"), "utf8");
	const releaseLine = changelog
		.split("\n")
		.find((line) => /^##\s+\[?v?\d+\.\d+\.\d+\]?(?:\s|$|—|-)/.test(line));
	assert.ok(releaseLine, "CHANGELOG.md must contain a numbered ## vX.Y.Z release heading");
	const match = /^##\s+\[?v?(\d+\.\d+\.\d+)\]?/.exec(releaseLine);
	assert.ok(match);
	assert.equal(manifest.version, match[1], "package.json version must match top numbered release in CHANGELOG.md");
});

test("scripts/validate.py enforces package.json version parity with CHANGELOG.md", (t) => {
	const tmpRoot = mkdtempSync(path.join(tmpdir(), "validate-version-parity-"));
	t.after(() => rmSync(tmpRoot, { recursive: true, force: true }));
	mkdirSync(path.join(tmpRoot, "skills"), { recursive: true });

	const runCheck = (pkgVersion: string, changelogText: string): string[] => {
		writeFileSync(
			path.join(tmpRoot, "package.json"),
			JSON.stringify({ name: "test", version: pkgVersion, pi: { skills: [], extensions: [] } }),
		);
		writeFileSync(path.join(tmpRoot, "CHANGELOG.md"), changelogText);
		const pyScript = `
import importlib.util, json, pathlib, sys
spec = importlib.util.spec_from_file_location("validate", sys.argv[1])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
tmp = pathlib.Path(sys.argv[2])
mod.REPO = tmp
mod.PACKAGE_JSON = tmp / "package.json"
mod.CHANGELOG = tmp / "CHANGELOG.md"
mod.SKILLS = tmp / "skills"
errors = []
mod.check_package_manifest({}, errors)
print(json.dumps(errors))
`;
		const out = execFileSync(
			"python3",
			["-c", pyScript, path.join(REPO_ROOT, "scripts/validate.py"), tmpRoot],
			{ encoding: "utf8" },
		);
		return JSON.parse(out) as string[];
	};

	assert.deepEqual(
		runCheck("3.1.0", "# Changelog\n\n## Unreleased\n\n## v3.1.0 — 2026-12-01\n"),
		[],
		"aligned ## v3.1.0 should pass",
	);
	assert.deepEqual(
		runCheck("3.1.0", "# Changelog\n\n## Unreleased\n\n## [3.1.0] - 2026-12-01\n"),
		[],
		"aligned ## [3.1.0] should pass",
	);
	const mismatch = runCheck("0.0.0", "# Changelog\n\n## Unreleased\n\n## v3.1.0 — 2026-12-01\n");
	assert.ok(
		mismatch.some((err) => err.includes("version") && err.includes("0.0.0") && err.includes("3.1.0")),
		`expected version parity error, got: ${JSON.stringify(mismatch)}`,
	);
});
