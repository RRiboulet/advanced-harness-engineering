import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

import { TEST_DIR } from "./run-subagent-tests.mjs";
import { FULL_FALLBACK_TARGET } from "./shadow-closure.mjs";
import { SHADOW_IMPACT_SCHEMA_VERSION, computeShadowImpact } from "./shadow-impact.mjs";

const SCRATCH = [];
after(() => {
	for (const dir of SCRATCH) fs.rmSync(dir, { recursive: true, force: true });
});

const GROUPS = [{ name: "compat-0", files: ["fixture-wrapper.test.ts"] }];
const ARGS = [
	`${TEST_DIR}/fixture-wrapper.test.ts`,
	`${TEST_DIR}/stateful.test.ts`,
];
const CONFIGS = [".agent/quality.yaml"];
const FIXTURES = ["fixtures/scenario.json"];
const NEGATIVES = [{ id: "plugin-discovery", pattern: "plugins/*.js" }];

function git(dir, args) {
	const result = spawnSync("git", args, { cwd: dir, encoding: "utf8" });
	assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`);
	return result.stdout;
}

function write(dir, rel, content) {
	const abs = path.join(dir, rel);
	fs.mkdirSync(path.dirname(abs), { recursive: true });
	fs.writeFileSync(abs, content);
}

function commitAll(dir, message) {
	git(dir, ["add", "-A"]);
	git(dir, ["commit", "-qm", message]);
}

function importPath(fromFile, toFile) {
	const rel = path.posix.relative(path.posix.dirname(fromFile), toFile);
	return rel.startsWith(".") ? rel : `./${rel}`;
}

function wrapperSource() {
	return [
		'import { enableCompileCache } from "node:module";',
		"enableCompileCache();",
		'await import("./presentation/fixture-wrapper.test.ts");',
		"",
	].join("\n");
}

function createFixtureRepo({ gitRepo = true } = {}) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shadow-impact-"));
	SCRATCH.push(dir);
	const wrapper = `${TEST_DIR}/fixture-wrapper.test.ts`;
	const domain = `${TEST_DIR}/presentation/fixture-wrapper.test.ts`;
	const isolated = `${TEST_DIR}/stateful.test.ts`;
	write(dir, wrapper, wrapperSource());
	write(
		dir,
		domain,
		`import { value } from "${importPath(domain, "src/app.ts")}";\nexport const tested = value;\n`,
	);
	write(
		dir,
		isolated,
		`import { value } from "${importPath(isolated, "src/isolated.ts")}";\nexport const isolated = value;\n`,
	);
	write(dir, "src/app.ts", 'import { shared } from "./shared.ts";\nexport const value = shared;\n');
	write(dir, "src/shared.ts", "export const shared = 1;\n");
	write(dir, "src/isolated.ts", "export const value = 2;\n");
	write(dir, "src/unrelated.ts", "export const unrelated = 3;\n");
	write(dir, "fixtures/scenario.json", '{"mode":"fixture"}\n');
	write(dir, ".agent/quality.yaml", "schema: fixture\n");
	write(dir, "README.md", "# fixture\n");
	if (gitRepo) {
		git(dir, ["init", "-q"]);
		git(dir, ["config", "user.email", "fixture@example.invalid"]);
		git(dir, ["config", "user.name", "fixture"]);
		git(dir, ["add", "-A"]);
		git(dir, ["commit", "-qm", "fixture base"]);
	}
	return { dir, wrapper, domain, isolated };
}

const ENV_KEY = "wave4-shadow-impact-hmac-fixture-key";

function hmacEnvironment(value) {
	return crypto.createHmac("sha256", ENV_KEY).update(JSON.stringify(value)).digest("hex");
}

function fixtureEnvironmentDigests() {
	return {
		declaredDigest: hmacEnvironment({ FIXTURE_MODE: "shadow" }),
		effectiveDigest: hmacEnvironment({
			PATH: "/usr/bin:/bin",
			HOME: "/tmp/shadow-impact-fixture-home",
			FIXTURE_MODE: "shadow",
			SECRET_TOKEN: "super-secret-token-value",
		}),
	};
}

function fixtureSecurity() {
	return {
		environment: fixtureEnvironmentDigests(),
		versions: {
			runtime: { node: "v22.12.0" },
			tools: { nodeTest: "v22.12.0" },
			dependencies: { "node:test": "builtin" },
		},
		sanitizer: { version: "fixture-sanitizer-v1", policyVersion: "fixture-policy-v1" },
		isolation: {
			mode: "fixture-isolated",
			plan: {
				groupsShareModuleGraph: true,
				isolatedProcesses: true,
				statefulFiles: [],
			},
		},
	};
}

function fixtureExecution() {
	return {
		command: "node tools/run-subagent-tests.mjs .pi/extensions/subagent/test/*.test.ts",
		timeoutSeconds: 240,
		cwd: ".",
	};
}

function impactInput(repo, overrides = {}) {
	return {
		cwd: repo.dir,
		args: ARGS,
		groups: GROUPS,
		configs: CONFIGS,
		fixtures: FIXTURES,
		negativeDependencies: NEGATIVES,
		security: fixtureSecurity(),
		execution: fixtureExecution(),
		...overrides,
	};
}

function groupEntry(result, id) {
	const found = result.groups.groups.find((group) => group.id === id);
	assert.ok(found, `missing group ${id}`);
	return found;
}

test("wave4 adapter computes real git README change as simulated hits while full execution stays uncached", () => {
	const repo = createFixtureRepo();
	const baseline = computeShadowImpact(impactInput(repo));
	assert.equal(baseline.schemaVersion, SHADOW_IMPACT_SCHEMA_VERSION);
	assert.equal(baseline.input.source, "git-worktree");
	assert.equal(baseline.fallback.required, false);
	assert.equal(baseline.groups.counts.totalEntries, 2);

	fs.appendFileSync(path.join(repo.dir, "README.md"), "unrelated docs edit\n");
	const first = computeShadowImpact(
		impactInput(repo, { baselineFingerprints: baseline.groups.fingerprints }),
	);
	const second = computeShadowImpact(
		impactInput(repo, { baselineFingerprints: baseline.groups.fingerprints }),
	);

	assert.deepEqual(first, second);
	assert.equal(first.mode, "shadow-only");
	assert.equal(first.proposalOnly, true);
	assert.equal(first.executeFullUncached, true);
	assert.equal(first.reuseAuthorized, false);
	assert.equal(first.cacheWrite, false);
	assert.equal(first.skipsExecution, false);
	assert.equal(first.fallback.required, false);
	assert.equal(first.fallback.target, null);
	assert.deepEqual(first.changes.files, ["README.md"]);
	assert.equal(first.changes.tracked[0].status, "M");
	assert.equal(first.groups.counts.simulatedHits, 2);
	assert.equal(first.groups.counts.cached, 0);
	assert.equal(first.groups.counts.fresh, 0);
	for (const group of first.groups.groups) {
		assert.equal(group.status, "simulated-hit");
		assert.equal(group.countedAs, "simulated-hit");
		assert.equal(group.cached, false);
		assert.equal(group.fresh, false);
		assert.equal(group.executeInFullGate, true);
		assert.equal(group.skipsExecution, false);
	}
	assert.equal(JSON.stringify(first).includes("super-secret-token-value"), false);
	assert.ok(first.digests.oldGraph);
	assert.ok(first.digests.newGraph);
});

test("wave4 adapter includes untracked files matching empty negative globs and old removed edges", () => {
	const repo = createFixtureRepo();
	const baseline = computeShadowImpact(impactInput(repo));

	write(repo.dir, "plugins/new.js", "export const plugin = true;\n");
	const negative = computeShadowImpact(
		impactInput(repo, { baselineFingerprints: baseline.groups.fingerprints }),
	);
	assert.equal(negative.fallback.required, false);
	assert.ok(negative.changes.untracked.includes("plugins/new.js"));
	const created = negative.closure.inclusions.find((entry) => entry.path === "plugins/new.js");
	assert.ok(
		created.reasons.some((reason) => reason.kind === "negative-dependency"),
	);
	assert.equal(groupEntry(negative, "group:compat-0").status, "miss");
	assert.equal(negative.groups.counts.simulatedHits, 0);

	fs.rmSync(path.join(repo.dir, "plugins/new.js"));
	write(
		repo.dir,
		"src/app.ts",
		"export const value = 1;\n",
	);
	write(repo.dir, "src/shared.ts", "export const shared = 2;\n");
	const removed = computeShadowImpact(
		impactInput(repo, { baselineFingerprints: baseline.groups.fingerprints }),
	);
	assert.equal(removed.fallback.required, false);
	const app = removed.closure.inclusions.find((entry) => entry.path === "src/app.ts");
	assert.ok(
		app.reasons.some(
			(reason) =>
				reason.kind === "graph-edge" &&
				reason.snapshot === "old" &&
				reason.to === "src/shared.ts",
		),
		"removed old import edge must remain in scope",
	);
	assert.equal(groupEntry(removed, "group:compat-0").status, "miss");
	assert.equal(groupEntry(removed, `isolated:${TEST_DIR}/stateful.test.ts`).status, "simulated-hit");
	assert.equal(removed.groups.counts.simulatedHits, 1);
});

test("wave4 adapter routes unknown, dynamic, incomplete, and missing-security inputs to full fallback", () => {
	const repo = createFixtureRepo();
	const baseline = computeShadowImpact(impactInput(repo));

	write(repo.dir, "scripts/build.sh", "#!/bin/sh\necho build\n");
	const unmodeled = computeShadowImpact(
		impactInput(repo, { baselineFingerprints: baseline.groups.fingerprints }),
	);
	assert.equal(unmodeled.fallback.required, true);
	assert.equal(unmodeled.fallback.target, FULL_FALLBACK_TARGET);
	assert.ok(
		unmodeled.fallback.reasons.some((reason) => reason.kind === "unmodeled-changed-input"),
	);
	assert.equal(unmodeled.groups.counts.simulatedHits, 0);
	assert.ok(unmodeled.groups.groups.every((group) => group.status === "unknown"));
	fs.rmSync(path.join(repo.dir, "scripts/build.sh"));

	write(
		repo.dir,
		"src/app.ts",
		'const name = "shared";\nexport const loaded = await import(`./${name}.ts`);\n',
	);
	const dynamic = computeShadowImpact(impactInput(repo));
	assert.equal(dynamic.fallback.required, true);
	assert.equal(dynamic.fallback.target, FULL_FALLBACK_TARGET);
	assert.ok(
		dynamic.closure.fallback.reasons.some((reason) => reason.kind === "dynamic-import"),
	);
	assert.equal(dynamic.groups.counts.simulatedHits, 0);

	const missingSecurity = computeShadowImpact(
		impactInput(repo, { security: undefined }),
	);
	assert.equal(missingSecurity.fallback.required, true);
	assert.equal(missingSecurity.fallback.target, FULL_FALLBACK_TARGET);
	assert.ok(
		missingSecurity.fallback.reasons.some(
			(reason) => reason.kind === "incomplete-security-input",
		),
	);
	assert.equal(missingSecurity.groups.counts.simulatedHits, 0);

	const noGit = createFixtureRepo({ gitRepo: false });
	const unavailable = computeShadowImpact(impactInput(noGit));
	assert.equal(unavailable.fallback.required, true);
	assert.equal(unavailable.fallback.target, FULL_FALLBACK_TARGET);
	assert.ok(unavailable.fallback.reasons.some((reason) => reason.kind === "git-unavailable"));
	assert.equal(unavailable.groups.counts.simulatedHits, 0);
});

test("wave4 adapter accepts controlled explicit fixture snapshots with sanitized digests", () => {
	const repo = createFixtureRepo({ gitRepo: false });
	const files = [
		`${TEST_DIR}/fixture-wrapper.test.ts`,
		`${TEST_DIR}/presentation/fixture-wrapper.test.ts`,
		`${TEST_DIR}/stateful.test.ts`,
		"src/app.ts",
		"src/isolated.ts",
	];
	const snapshot = () => ({
		complete: true,
		files: [...files],
		edges: [
			{
				from: `${TEST_DIR}/fixture-wrapper.test.ts`,
				to: `${TEST_DIR}/presentation/fixture-wrapper.test.ts`,
				kind: "import",
			},
			{
				from: `${TEST_DIR}/presentation/fixture-wrapper.test.ts`,
				to: "src/app.ts",
				kind: "import",
			},
			{
				from: `${TEST_DIR}/stateful.test.ts`,
				to: "src/isolated.ts",
				kind: "import",
			},
		],
		configs: CONFIGS,
		fixtures: FIXTURES,
		negativeDependencies: NEGATIVES,
	});
	const explicit = (overrides = {}) =>
		computeShadowImpact(
			impactInput(repo, {
				oldGraph: snapshot(),
				newGraph: snapshot(),
				changedFiles: [],
				security: fixtureSecurity(),
				...overrides,
			}),
		);
	const baseline = explicit();
	assert.equal(baseline.input.source, "explicit-snapshots");
	assert.equal(baseline.fallback.required, false);

	const readme = explicit({
		changedFiles: ["README.md"],
		baselineFingerprints: baseline.groups.fingerprints,
	});
	assert.equal(readme.fallback.required, false);
	assert.equal(readme.groups.counts.simulatedHits, 2);
	assert.equal(JSON.stringify(readme).includes("super-secret-token-value"), false);

	const incomplete = explicit({
		newGraph: { ...snapshot(), complete: false },
		changedFiles: ["src/app.ts"],
	});
	assert.equal(incomplete.fallback.required, true);
	assert.equal(incomplete.fallback.target, FULL_FALLBACK_TARGET);
	assert.equal(incomplete.groups.counts.simulatedHits, 0);
});
test("wave4 adapter fails closed for unmodeled new paths, doc fixtures, dynamic fs, and raw environment values", () => {
	const repo = createFixtureRepo();
	const noNegatives = impactInput(repo, { negativeDependencies: [] });
	write(repo.dir, "plugins/new.js", "export const plugin = true;\n");
	const newPath = computeShadowImpact(noNegatives);
	assert.equal(newPath.fallback.required, true);
	assert.equal(newPath.fallback.target, FULL_FALLBACK_TARGET);
	assert.ok(
		newPath.fallback.reasons.some(
			(reason) =>
				(reason.kind === "unmodeled-new-path" || reason.kind === "unmodeled-input") &&
				reason.path === "plugins/new.js",
		),
		"new path without a matching negative glob must fall back",
	);
	assert.equal(newPath.groups.counts.simulatedHits, 0);
	assert.ok(newPath.groups.groups.every((group) => group.status === "unknown"));
	fs.rmSync(path.join(repo.dir, "plugins/new.js"));

	write(repo.dir, "fixtures/data.txt", "doc fixture\n");
	const docFixture = computeShadowImpact(impactInput(repo));
	assert.equal(docFixture.fallback.required, true);
	assert.equal(docFixture.fallback.target, FULL_FALLBACK_TARGET);
	assert.ok(
		docFixture.fallback.reasons.some(
			(reason) => reason.kind === "unmodeled-changed-input" && reason.path === "fixtures/data.txt",
		),
	);
	assert.equal(docFixture.groups.counts.simulatedHits, 0);
	fs.rmSync(path.join(repo.dir, "fixtures/data.txt"));

	write(
		repo.dir,
		"src/app.ts",
		[
			'import fs from "node:fs";',
			'export const value = fs.readFileSync("./fixtures/scenario.json", "utf8");',
			"",
		].join("\n"),
	);
	const dynamicFs = computeShadowImpact(impactInput(repo));
	assert.equal(dynamicFs.fallback.required, true);
	assert.equal(dynamicFs.fallback.target, FULL_FALLBACK_TARGET);
	assert.ok(dynamicFs.fallback.reasons.some((reason) => reason.kind === "dynamic-fs"));
	assert.equal(dynamicFs.groups.counts.simulatedHits, 0);

	const rawSecurity = fixtureSecurity();
	rawSecurity.environment = {
		declared: { FIXTURE_MODE: "shadow" },
		effective: { SECRET_TOKEN: "raw-environment-secret" },
	};
	const rawResult = computeShadowImpact(impactInput(repo, { security: rawSecurity }));
	assert.equal(rawResult.fallback.required, true);
	assert.equal(rawResult.fallback.target, FULL_FALLBACK_TARGET);
	assert.ok(
		rawResult.fallback.reasons.some(
			(reason) => reason.kind === "incomplete-security-input",
		),
	);
	assert.equal(rawResult.groups.counts.simulatedHits, 0);
	assert.equal(JSON.stringify(rawResult).includes("raw-environment-secret"), false);
});

test("wave4-f1 preserves static import, re-export, and literal require edges after comment-like strings", () => {
	const cases = [
		[
			"same-line import after // string",
			'const marker = "a//b"; import { shared } from "./shared.ts";\nexport const value = shared;\n',
		],
		[
			"same-line import after /* string",
			'const marker = "a/*b"; import { shared } from "./shared.ts";\nexport const value = shared;\n',
		],
		[
			"separate-line import after // string",
			'const marker = "a//b";\nimport { shared } from "./shared.ts";\nexport const value = shared;\n',
		],
		[
			"same-line import after template containing //",
			'const marker = `http://example.invalid/a/*b`; import { shared } from "./shared.ts";\nexport const value = shared;\n',
		],
		[
			"same-line named re-export after // string",
			'const marker = "a//b"; export { shared } from "./shared.ts";\nexport const value = 1;\n',
		],
		[
			"same-line star re-export after /* string",
			'const marker = "a/*b"; export * from "./shared.ts";\nexport const value = 1;\n',
		],
		[
			"same-line literal require after // string",
			'const marker = "a//b"; const { shared } = require("./shared.ts");\nexport const value = shared;\n',
		],
		[
			"same-line literal require after /* string",
			'const marker = "a/*b"; const { shared } = require("./shared.ts");\nexport const value = shared;\n',
		],
	];

	for (const [name, source] of cases) {
		const repo = createFixtureRepo();
		write(repo.dir, "src/app.ts", source);
		commitAll(repo.dir, `base variant: ${name}`);
		const baseline = computeShadowImpact(impactInput(repo));
		assert.equal(baseline.fallback.required, false, `${name}: baseline must not fall back`);

		write(repo.dir, "src/shared.ts", "export const shared = 42;\n");
		const changed = computeShadowImpact(
			impactInput(repo, { baselineFingerprints: baseline.groups.fingerprints }),
		);
		assert.equal(changed.fallback.required, false, `${name}: closure should resolve`);
		const group = groupEntry(changed, "group:compat-0");
		assert.equal(group.status, "miss", `${name}: dependency change must not be a simulated hit`);
		assert.equal(changed.groups.counts.simulatedHits, 1, `${name}: only isolated group may hit`);
		const app = changed.closure.inclusions.find((entry) => entry.path === "src/app.ts");
		assert.ok(app, `${name}: app should be included through dependency edge`);
		for (const snapshot of ["old", "new"]) {
			assert.ok(
				app.reasons.some(
					(reason) =>
						reason.kind === "graph-edge" &&
						reason.snapshot === snapshot &&
						reason.from === "src/app.ts" &&
						reason.to === "src/shared.ts",
				),
				`${name}: expected ${snapshot} edge provenance app -> shared`,
			);
		}
	}
});

test("wave4-f1 keeps removed old edges, ignores real comments, and permits README simulated hits", () => {
	const removedRepo = createFixtureRepo();
	write(
		removedRepo.dir,
		"src/app.ts",
		'const marker = "a//b"; import { shared } from "./shared.ts";\nexport const value = shared;\n',
	);
	commitAll(removedRepo.dir, "base edge after // string");
	const removedBaseline = computeShadowImpact(impactInput(removedRepo));
	assert.equal(removedBaseline.fallback.required, false);

	write(
		removedRepo.dir,
		"src/app.ts",
		'const marker = "a//b";\nexport const value = 1;\n',
	);
	write(removedRepo.dir, "src/shared.ts", "export const shared = 42;\n");
	const removed = computeShadowImpact(
		impactInput(removedRepo, { baselineFingerprints: removedBaseline.groups.fingerprints }),
	);
	assert.equal(removed.fallback.required, false);
	assert.equal(groupEntry(removed, "group:compat-0").status, "miss");
	const removedApp = removed.closure.inclusions.find((entry) => entry.path === "src/app.ts");
	assert.ok(removedApp, "removed old edge should keep app in old closure");
	assert.ok(
		removedApp.reasons.some(
			(reason) =>
				reason.kind === "graph-edge" &&
				reason.snapshot === "old" &&
				reason.from === "src/app.ts" &&
				reason.to === "src/shared.ts",
		),
		"expected old removed edge provenance",
	);
	assert.equal(
		removedApp.reasons.some(
			(reason) =>
				reason.kind === "graph-edge" &&
				reason.snapshot === "new" &&
				reason.from === "src/app.ts" &&
				reason.to === "src/shared.ts",
		),
		false,
		"removed import must not exist in the new graph",
	);

	const commentRepo = createFixtureRepo();
	write(
		commentRepo.dir,
		"src/app.ts",
		[
			'const marker = "a//b"; // import { shared } from "./shared.ts";',
			'const marker2 = "a/*b"; /* export * from "./shared.ts"; */',
			"export const value = 1;",
			"",
		].join("\n"),
	);
	commitAll(commentRepo.dir, "comments only");
	const commentBaseline = computeShadowImpact(impactInput(commentRepo));
	assert.equal(commentBaseline.fallback.required, false);

	fs.appendFileSync(path.join(commentRepo.dir, "README.md"), "unrelated docs edit\n");
	const readme = computeShadowImpact(
		impactInput(commentRepo, { baselineFingerprints: commentBaseline.groups.fingerprints }),
	);
	assert.equal(readme.fallback.required, false);
	assert.equal(groupEntry(readme, "group:compat-0").status, "simulated-hit");
	assert.equal(readme.groups.counts.simulatedHits, 2);

	write(commentRepo.dir, "src/shared.ts", "export const shared = 42;\n");
	const sharedChange = computeShadowImpact(
		impactInput(commentRepo, { baselineFingerprints: commentBaseline.groups.fingerprints }),
	);
	assert.equal(sharedChange.fallback.required, false);
	assert.equal(groupEntry(sharedChange, "group:compat-0").status, "simulated-hit");
	assert.equal(
		sharedChange.closure.inclusions.some((entry) => entry.path === "src/app.ts"),
		false,
		"real comments containing imports must create no edges",
	);
});

test("wave4-f1-followup division after keyword-named property preserves same-line imports", () => {
	const cases = [
		[
			"property division on one line",
			'const ratio = obj.return / 2; import { shared } from "./shared.ts";\nexport const value = shared;\n',
		],
		[
			"property division with quoted comment tail",
			'const ratio = obj.return / 2; import { shared } from "./shared.ts"; // "\nexport const value = shared;\n',
		],
		[
			"optional-chain property division",
			'const ratio = obj?.return / 2; import { shared } from "./shared.ts";\nexport const value = shared;\n',
		],
	];

	for (const [name, source] of cases) {
		const repo = createFixtureRepo();
		write(repo.dir, "src/app.ts", source);
		commitAll(repo.dir, `base variant: ${name}`);
		const baseline = computeShadowImpact(impactInput(repo));
		assert.equal(baseline.fallback.required, false, `${name}: baseline must not fall back`);

		write(repo.dir, "src/shared.ts", "export const shared = 42;\n");
		const changed = computeShadowImpact(
			impactInput(repo, { baselineFingerprints: baseline.groups.fingerprints }),
		);
		assert.equal(changed.fallback.required, false, `${name}: closure should resolve`);
		assert.equal(
			groupEntry(changed, "group:compat-0").status,
			"miss",
			`${name}: dependency change must not be a simulated hit`,
		);
		assert.equal(changed.groups.counts.simulatedHits, 1, `${name}: only isolated group may hit`);
		const app = changed.closure.inclusions.find((entry) => entry.path === "src/app.ts");
		assert.ok(app, `${name}: app should be included through dependency edge`);
		for (const snapshot of ["old", "new"]) {
			assert.ok(
				app.reasons.some(
					(reason) =>
						reason.kind === "graph-edge" &&
						reason.snapshot === snapshot &&
						reason.from === "src/app.ts" &&
						reason.to === "src/shared.ts",
				),
				`${name}: expected ${snapshot} edge provenance app -> shared`,
			);
		}
	}
});

test("wave4-f1-followup regex after block brace fails closed instead of guessing division", () => {
	const cases = [
		[
			"regex after block brace before shared import",
			'export function ready() {} /http:\\/\\//g; import { shared } from "./shared.ts";\nexport const value = shared;\n',
		],
		[
			"review execa source after block brace",
			'export function ready() {} /http:\\/\\//g; import { execa } from "execa";\nexport const run = () => execa("echo", ["hi"]);\n',
		],
	];

	for (const [name, source] of cases) {
		const repo = createFixtureRepo();
		write(repo.dir, "src/app.ts", source);
		commitAll(repo.dir, `base variant: ${name}`);
		const baseline = computeShadowImpact(impactInput(repo));
		assert.equal(baseline.fallback.required, true, `${name}: must require full fallback`);
		assert.equal(baseline.fallback.target, FULL_FALLBACK_TARGET, `${name}: fallback target`);
		assert.ok(
			baseline.fallback.reasons.some((reason) => reason.kind === "unparseable-source"),
			`${name}: ambiguous slash must report unparseable-source`,
		);
		assert.equal(baseline.groups.counts.simulatedHits, 0, `${name}: baseline hits`);
		assert.ok(
			baseline.groups.groups.every((group) => group.status === "unknown"),
			`${name}: baseline groups must be unknown`,
		);

		fs.appendFileSync(path.join(repo.dir, "README.md"), "unrelated docs edit\n");
		const readme = computeShadowImpact(
			impactInput(repo, { baselineFingerprints: baseline.groups.fingerprints }),
		);
		assert.equal(readme.fallback.required, true, `${name}: README edit must still fall back`);
		assert.equal(readme.fallback.target, FULL_FALLBACK_TARGET, `${name}: README fallback target`);
		assert.ok(
			readme.fallback.reasons.some((reason) => reason.kind === "unparseable-source"),
			`${name}: README edit must keep unparseable-source`,
		);
		assert.equal(readme.groups.counts.simulatedHits, 0, `${name}: README edit zero hits`);
		assert.ok(
			readme.groups.groups.every((group) => group.status === "unknown"),
			`${name}: README edit groups must be unknown`,
		);
	}
});

test("wave4-f1 routes unanalyzable source syntax to unknown full fallback", () => {
	const malformedCases = [
		["unterminated string", 'const marker = "unterminated\nexport const value = 1;\n'],
		["unterminated block comment", "export const value = 1;\n/* never closed\n"],
		["invalid statement syntax", "const broken = ;\nexport const value = 1;\n"],
	];

	for (const [name, source] of malformedCases) {
		const repo = createFixtureRepo();
		fs.appendFileSync(path.join(repo.dir, "README.md"), "unrelated docs edit\n");
		write(repo.dir, "src/app.ts", source);
		const result = computeShadowImpact(impactInput(repo));
		assert.equal(result.fallback.required, true, `${name}: must require full fallback`);
		assert.equal(result.fallback.target, FULL_FALLBACK_TARGET, `${name}: fallback target`);
		assert.ok(
			result.fallback.reasons.some((reason) => reason.kind === "unparseable-source"),
			`${name}: expected sanitized unparseable-source reason`,
		);
		assert.equal(result.groups.counts.simulatedHits, 0, `${name}: never an unaffected hit`);
		assert.ok(
			result.groups.groups.every((group) => group.status === "unknown"),
			`${name}: every group must be unknown`,
		);
	}
});

test("wave4-f2 unmodeled execa wrappers force unknown full fallback for direct, aliased, and re-exported calls", () => {
	const allowedReasons = new Set(["child-process", "unmodeled-input"]);
	const cases = [
		{
			name: "direct execa call",
			app: 'import { execa } from "execa";\nexport const run = () => execa("echo", ["hi"]);\n',
		},
		{
			name: "aliased execa call",
			app:
				'import { execa as runProcess } from "execa";\nexport const run = () => runProcess("echo", ["hi"]);\n',
		},
		{
			name: "namespace aliased execa call",
			app:
				'import * as processWrapper from "execa";\nexport const run = () => processWrapper.execa("echo", ["hi"]);\n',
		},
		{
			name: "locally re-exported execa call",
			helper: 'export { execa as runProcess } from "execa";\n',
			app:
				'import { runProcess } from "./process-wrapper.ts";\nexport const run = () => runProcess("echo", ["hi"]);\n',
		},
		{
			name: "literal require execa call",
			app:
				'const { execa: runProcess } = require("execa");\nexport const run = () => runProcess("echo", ["hi"]);\n',
		},
	];

	for (const entry of cases) {
		const repo = createFixtureRepo();
		if (entry.helper) write(repo.dir, "src/process-wrapper.ts", entry.helper);
		write(repo.dir, "src/app.ts", entry.app);
		commitAll(repo.dir, `unmodeled wrapper: ${entry.name}`);

		const baseline = computeShadowImpact(impactInput(repo));
		assert.equal(baseline.fallback.required, true, `${entry.name}: baseline must fall back`);
		assert.equal(baseline.fallback.target, FULL_FALLBACK_TARGET, `${entry.name}: baseline target`);
		assert.equal(baseline.groups.counts.simulatedHits, 0, `${entry.name}: baseline hits`);
		assert.ok(
			baseline.groups.groups.every((group) => group.status === "unknown"),
			`${entry.name}: baseline groups must be unknown`,
		);

		fs.appendFileSync(path.join(repo.dir, "README.md"), "unrelated docs edit\n");
		const result = computeShadowImpact(
			impactInput(repo, { baselineFingerprints: baseline.groups.fingerprints }),
		);
		assert.equal(result.fallback.required, true, `${entry.name}: must require fallback`);
		assert.equal(result.fallback.target, FULL_FALLBACK_TARGET, `${entry.name}: fallback target`);
		assert.ok(
			result.fallback.reasons.some((reason) => allowedReasons.has(reason.kind)),
			`${entry.name}: expected sanitized child-process or unmodeled-input reason`,
		);
		assert.equal(result.groups.counts.simulatedHits, 0, `${entry.name}: zero simulated hits`);
		assert.equal(result.groups.counts.unknown, 2, `${entry.name}: both groups unknown`);
		for (const group of result.groups.groups) {
			assert.equal(group.status, "unknown", `${entry.name}: ${group.id} must be unknown`);
			assert.equal(group.proposedHit, false, `${entry.name}: ${group.id} must not propose a hit`);
			assert.ok(
				group.reasons.some((reason) => allowedReasons.has(reason.kind)),
				`${entry.name}: ${group.id} must carry a sanitized reason`,
			);
			assert.equal(group.executeInFullGate, true);
			assert.equal(group.skipsExecution, false);
		}
		assert.equal(JSON.stringify(result).includes("super-secret-token-value"), false);
	}
});

test("wave4-f2 old-only execa wrapper and built-in control force fallback while process-free control permits hits", () => {
	const allowedReasons = new Set(["child-process", "unmodeled-input"]);

	const oldRepo = createFixtureRepo();
	write(
		oldRepo.dir,
		"src/app.ts",
		'import { execa } from "execa";\nexport const value = () => execa("echo", ["hi"]);\n',
	);
	commitAll(oldRepo.dir, "old-only execa wrapper");
	write(
		oldRepo.dir,
		"src/app.ts",
		'import { shared } from "./shared.ts";\nexport const value = shared;\n',
	);
	const oldOnly = computeShadowImpact(impactInput(oldRepo));
	assert.equal(oldOnly.fallback.required, true);
	assert.equal(oldOnly.fallback.target, FULL_FALLBACK_TARGET);
	assert.ok(
		oldOnly.fallback.reasons.some(
			(reason) => allowedReasons.has(reason.kind) && reason.snapshot === "old",
		),
		"old-only wrapper must be detected from the old snapshot",
	);
	assert.ok(oldOnly.groups.groups.every((group) => group.status === "unknown"));
	assert.equal(oldOnly.groups.counts.simulatedHits, 0);
	assert.equal(oldOnly.groups.counts.unknown, 2);

	const builtinRepo = createFixtureRepo();
	write(
		builtinRepo.dir,
		"src/app.ts",
		'import { execFileSync } from "node:child_process";\nexport const run = () => execFileSync("echo", ["hi"]);\n',
	);
	commitAll(builtinRepo.dir, "built-in child_process control");
	fs.appendFileSync(path.join(builtinRepo.dir, "README.md"), "unrelated docs edit\n");
	const builtin = computeShadowImpact(impactInput(builtinRepo));
	assert.equal(builtin.fallback.required, true);
	assert.equal(builtin.fallback.target, FULL_FALLBACK_TARGET);
	assert.ok(builtin.fallback.reasons.some((reason) => reason.kind === "child-process"));
	assert.equal(builtin.groups.counts.simulatedHits, 0);
	assert.equal(builtin.groups.counts.unknown, 2);

	const cleanRepo = createFixtureRepo();
	const cleanBaseline = computeShadowImpact(impactInput(cleanRepo));
	fs.appendFileSync(path.join(cleanRepo.dir, "README.md"), "unrelated docs edit\n");
	const clean = computeShadowImpact(
		impactInput(cleanRepo, { baselineFingerprints: cleanBaseline.groups.fingerprints }),
	);
	assert.equal(clean.fallback.required, false);
	assert.equal(clean.fallback.target, null);
	assert.equal(clean.fallback.reasons.length, 0);
	assert.equal(clean.groups.counts.simulatedHits, 2);
	assert.equal(clean.groups.counts.unknown, 0);
	assert.ok(clean.groups.groups.every((group) => group.status === "simulated-hit"));
	assert.ok(clean.groups.groups.every((group) => group.proposedHit === true));
});
