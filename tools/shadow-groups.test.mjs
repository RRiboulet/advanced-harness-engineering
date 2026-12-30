import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

import { GROUPS, TEST_DIR } from "./run-subagent-tests.mjs";
import {
	FULL_FALLBACK_TARGET,
	SIMULATED_GROUP_HIT_LABEL,
	computeShadowGroups,
} from "./shadow-groups.mjs";

const SCRATCH = [];
after(() => {
	for (const dir of SCRATCH) fs.rmSync(dir, { recursive: true, force: true });
});

function scratchRepo() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shadow-groups-"));
	SCRATCH.push(dir);
	const testRoot = path.join(dir, TEST_DIR);
	const write = (rel, source = "") => {
		const abs = path.join(dir, rel);
		fs.mkdirSync(path.dirname(abs), { recursive: true });
		fs.writeFileSync(abs, source);
	};
	for (const group of GROUPS) {
		for (const file of group.files) {
			write(
				path.posix.join(TEST_DIR, file),
				[
					'import { enableCompileCache } from "node:module";',
					"enableCompileCache();",
					`await import("./domain/${file}");`,
					"",
				].join("\n"),
			);
			write(path.posix.join(TEST_DIR, "domain", file), "export {};\n");
		}
	}
	const isolated = ["stateful.test.ts", "integration.test.ts"].map((file) =>
		path.posix.join(TEST_DIR, file),
	);
	for (const file of isolated) write(file, "export {};\n");
	const args = [
		...GROUPS.flatMap((group) => group.files.map((file) => path.posix.join(TEST_DIR, file))),
		...isolated,
	];
	return { repoRoot: dir, args, isolated };
}

const REPO = scratchRepo();

function rel(file) {
	return path.relative(REPO.repoRoot, file).replaceAll("\\", "/");
}

function planGraph() {
	const files = [];
	const edges = [];
	const add = (file) => {
		files.push(file);
		return file;
	};
	for (const group of GROUPS) {
		for (const file of group.files) {
			const wrapper = add(path.posix.join(TEST_DIR, file));
			const target = add(path.posix.join(TEST_DIR, "domain", file));
			edges.push({ from: wrapper, to: target, kind: "import" });
			const shared =
				group.name === "compat-0" || group.name === "compat-1"
					? "src/shared.js"
					: "src/other.js";
			edges.push({ from: target, to: shared, kind: "import" });
		}
	}
	for (const file of REPO.isolated) add(file);
	add("src/shared.js");
	add("src/other.js");
	add("src/unrelated.js");
	return {
		complete: true,
		files: [...new Set(files)].sort(),
		edges,
		configs: [".agent/quality.yaml"],
		fixtures: ["test/fixtures/scenario.json"],
		negativeDependencies: [{ id: "plugin-discovery", pattern: "plugins/*.js" }],
	};
}

function baseGraph(overrides = {}) {
	return { ...planGraph(), ...overrides };
}

const ENV_KEY = "wave4-shadow-groups-hmac-fixture-key";

function hmacEnvironment(value) {
	return crypto.createHmac("sha256", ENV_KEY).update(JSON.stringify(value)).digest("hex");
}

function fixtureSecurity(overrides = {}) {
	const { environment = {}, versions, sanitizer, isolation, ...rest } = overrides;
	const declared = environment.declared ?? {
		FIXTURE_MODE: "shadow",
		NODE_TEST_CONTEXT: "fixture",
	};
	const effective = environment.effective ?? {
		PATH: "/usr/bin:/bin",
		FIXTURE_MODE: "shadow",
		HOME: "/tmp/shadow-fixture-home",
	};
	const envDigests = {
		declaredDigest: environment.declaredDigest ?? hmacEnvironment(declared),
		effectiveDigest: environment.effectiveDigest ?? hmacEnvironment(effective),
	};
	if (environment.executionEnvironmentDigest !== undefined) {
		envDigests.executionEnvironmentDigest = environment.executionEnvironmentDigest;
	}
	return {
		environment: envDigests,
		versions: {
			runtime: { node: "v22.12.0" },
			tools: { nodeTest: "v22.12.0" },
			dependencies: { "node:test": "builtin" },
			...versions,
		},
		sanitizer: {
			version: "fixture-sanitizer-v1",
			policyVersion: "fixture-policy-v1",
			...sanitizer,
		},
		isolation: {
			mode: "fixture-isolated",
			plan: {
				groupsShareModuleGraph: true,
				isolatedProcesses: true,
				statefulFiles: [],
			},
			...isolation,
		},
		...rest,
	};
}

function fixtureExecution(overrides = {}) {
	return {
		command: "node tools/run-subagent-tests.mjs .pi/extensions/subagent/test/*.test.ts",
		timeoutSeconds: 240,
		cwd: ".",
		...overrides,
	};
}

function evaluate(overrides = {}) {
	return computeShadowGroups({
		args: REPO.args,
		repoRoot: REPO.repoRoot,
		oldGraph: baseGraph(),
		newGraph: baseGraph(),
		changedFiles: [],
		security: fixtureSecurity(),
		execution: fixtureExecution(),
		...overrides,
	});
}

function entry(result, id) {
	const found = result.groups.find((group) => group.id === id);
	assert.ok(found, `missing group ${id}`);
	return found;
}

test("wave4-r4 derives deterministic identities from actual launcher plan with 8 groups and isolated stateful files", () => {
	const first = evaluate();
	const second = evaluate({ args: [...REPO.args].reverse() });

	assert.equal(first.groups.filter((group) => group.kind === "group").length, 8);
	assert.deepEqual(
		first.groups.filter((group) => group.kind === "group").map((group) => group.name),
		GROUPS.map((group) => group.name),
	);
	const isolated = first.groups.filter((group) => group.kind === "isolated");
	assert.equal(isolated.length, REPO.isolated.length);
	for (const group of isolated) {
		assert.equal(group.stateful, true);
		assert.equal(group.isolation.process, "isolated-process");
		assert.equal(group.isolation.batched, false);
	}
	for (const group of first.groups.filter((item) => item.kind === "group")) {
		assert.equal(group.stateful, false);
		assert.equal(group.isolation.batched, true);
		assert.ok(group.files.every((file) => file.endsWith(".test.ts")));
	}
	assert.equal(first.executionPolicy.executeFullUncached, true);
	assert.equal(first.executionPolicy.skipsExecution, false);
	assert.equal(first.executionPolicy.reuseAuthorized, false);
	assert.deepEqual(first.groups, second.groups);
	assert.deepEqual(first.fingerprints, second.fingerprints);
	assert.deepEqual(first.counts, second.counts);
	// Every launcher input appears exactly once across derived identities.
	const files = first.groups.flatMap((group) => group.files);
	assert.equal(files.length, REPO.args.length);
	assert.equal(new Set(files).size, files.length);
});

test("wave4-r4 simulated shadow hit appears across README and unrelated-module edits, and misses on shared-module or old/new edge changes", () => {
	const baseline = evaluate();
	assert.equal(baseline.counts.simulatedHits, 0);
	const baselineFingerprints = baseline.fingerprints;

	const readme = evaluate({
		newGraph: baseGraph({ files: [...baseGraph().files, "README.md"].sort() }),
		changedFiles: ["README.md"],
		baselineFingerprints,
	});
	assert.equal(readme.counts.simulatedHits, readme.groups.length);
	assert.equal(readme.fallback.required, false);
	for (const group of readme.groups) {
		assert.equal(group.status, "simulated-hit");
		assert.equal(group.hitLabel, SIMULATED_GROUP_HIT_LABEL);
		assert.equal(group.proposedHit, true);
		assert.equal(group.cached, false);
		assert.equal(group.fresh, false);
		assert.equal(group.reuseAuthorized, false);
		assert.equal(group.skipsExecution, false);
		assert.equal(group.executeInFullGate, true);
		assert.equal(group.countedAs, "simulated-hit");
	}

	const unrelated = evaluate({
		changedFiles: ["src/unrelated.js"],
		baselineFingerprints,
	});
	assert.equal(unrelated.counts.simulatedHits, unrelated.groups.length);

	const shared = evaluate({
		changedFiles: ["src/shared.js"],
		baselineFingerprints,
	});
	const sharedGroup = entry(shared, "group:compat-0");
	assert.equal(sharedGroup.status, "miss");
	assert.equal(sharedGroup.proposedHit, false);
	assert.ok(sharedGroup.reasons.some((reason) => reason.kind === "graph-edge"));
	assert.equal(entry(shared, "group:compat-0").cached, false);
	assert.equal(entry(shared, "group:compat-2").status, "simulated-hit");

	const removedImport = evaluate({
		oldGraph: baseGraph(),
		newGraph: baseGraph({
			edges: baseGraph().edges.filter((edge) => edge.to !== "src/shared.js"),
		}),
		changedFiles: [],
		baselineFingerprints,
	});
	assert.equal(entry(removedImport, "group:compat-0").status, "miss");
});

test("wave4-r4 fingerprint misses on config, fixture, negative dependency, version, environment, policy, isolation, and execution changes", () => {
	const baseline = evaluate();
	const baselineFingerprints = baseline.fingerprints;

	const cases = [
		["config", { changedFiles: [".agent/quality.yaml"] }],
		["fixture", { changedFiles: ["test/fixtures/scenario.json"] }],
		[
			"negative-dependency",
			{
				newGraph: baseGraph({
					files: [...baseGraph().files, "plugins/new.js"].sort(),
				}),
				changedFiles: ["plugins/new.js"],
			},
		],
		[
			"runtime",
			{
				security: fixtureSecurity({
					versions: { runtime: { node: "v22.13.0" } },
				}),
			},
		],
		[
			"tool",
			{
				security: fixtureSecurity({
					versions: { tools: { nodeTest: "v22.13.0" } },
				}),
			},
		],
		[
			"dependency",
			{
				security: fixtureSecurity({
					versions: { dependencies: { "node:test": "builtin", open: "10.0.0" } },
				}),
			},
		],
		[
			"declared-env",
			{
				security: fixtureSecurity({
					environment: { declared: { FIXTURE_MODE: "changed", TOPSECRET_VALUE: "secret-1" } },
				}),
			},
		],
		[
			"sanitized-env",
			{
				security: fixtureSecurity({
					environment: {
						effective: {
							PATH: "/usr/bin:/bin",
							FIXTURE_MODE: "shadow",
							HOME: "/tmp/shadow-fixture-home",
							EXTRA: "changed",
						},
					},
				}),
			},
		],
		[
			"sanitizer-version",
			{
				security: fixtureSecurity({ sanitizer: { version: "fixture-sanitizer-v2" } }),
			},
		],
		[
			"policy-version",
			{
				security: fixtureSecurity({ sanitizer: { policyVersion: "fixture-policy-v2" } }),
			},
		],
		[
			"isolation-plan",
			{
				security: fixtureSecurity({
					isolation: {
						plan: {
							groupsShareModuleGraph: false,
							isolatedProcesses: true,
							statefulFiles: [],
						},
					},
				}),
			},
		],
		["command", { execution: fixtureExecution({ command: "node --test changed" }) }],
		["timeout", { execution: fixtureExecution({ timeoutSeconds: 300 }) }],
		["cwd", { execution: fixtureExecution({ cwd: "subdir" }) }],
	];

	for (const [name, overrides] of cases) {
		const result = evaluate({ baselineFingerprints, ...overrides });
		assert.equal(result.counts.simulatedHits, 0, `${name} must not simulate a hit`);
		assert.ok(
			result.groups.every((group) => group.status === "miss"),
			`${name} must miss for every group`,
		);
		assert.equal(result.groups[0].fingerprint !== baseline.groups[0].fingerprint, true, name);
	}

	const secretResult = evaluate({
		baselineFingerprints,
		security: fixtureSecurity({
			environment: { declared: { TOPSECRET_VALUE: "secret-1" } },
		}),
	});
	assert.equal(JSON.stringify(secretResult).includes("secret-1"), false);
});

test("wave4-r4 incomplete closure, incomplete fixture security input, and stateful grouping fall back as unknown without reuse", () => {
	const baseline = evaluate();
	const baselineFingerprints = baseline.fingerprints;

	const incompleteGraph = evaluate({
		newGraph: baseGraph({ complete: false }),
		baselineFingerprints,
	});
	assert.equal(incompleteGraph.fallback.required, true);
	assert.equal(incompleteGraph.fallback.target, FULL_FALLBACK_TARGET);
	assert.equal(incompleteGraph.counts.simulatedHits, 0);
	assert.equal(incompleteGraph.counts.unknown, incompleteGraph.groups.length);
	assert.ok(incompleteGraph.groups.every((group) => group.status === "unknown"));

	const dynamicGraph = evaluate({
		newGraph: baseGraph({
			dynamicImports: [{ from: "src/other.js", specifier: "./dynamic.js" }],
		}),
		baselineFingerprints,
	});
	assert.equal(dynamicGraph.fallback.required, true);
	assert.equal(dynamicGraph.counts.simulatedHits, 0);
	assert.ok(dynamicGraph.groups.every((group) => group.status === "unknown"));

	const missingSecurity = evaluate({ baselineFingerprints, security: {} });
	assert.equal(missingSecurity.fallback.required, true);
	assert.equal(missingSecurity.counts.simulatedHits, 0);
	assert.ok(missingSecurity.groups.every((group) => group.status === "unknown"));

	const missingExecution = evaluate({ baselineFingerprints, execution: {} });
	assert.equal(missingExecution.fallback.required, true);
	assert.equal(missingExecution.counts.simulatedHits, 0);
	assert.ok(missingExecution.groups.every((group) => group.status === "unknown"));

	const groupedStateful = evaluate({
		baselineFingerprints,
		security: fixtureSecurity({
			isolation: {
				plan: {
					groupsShareModuleGraph: true,
					isolatedProcesses: true,
					statefulFiles: [`${TEST_DIR}/cards.test.ts`],
				},
			},
		}),
	});
	assert.equal(groupedStateful.fallback.required, true);
	assert.equal(groupedStateful.counts.simulatedHits, 0);
	assert.ok(groupedStateful.groups.every((group) => group.status === "unknown"));
});
test("wave4-r4 rejects raw environment values, accepts keyed digest aliases, and falls back on doc fixtures or unknown new paths", () => {
	const baseline = evaluate();
	const baselineFingerprints = baseline.fingerprints;

	const rawSecurity = fixtureSecurity();
	rawSecurity.environment = {
		declared: { FIXTURE_MODE: "shadow" },
		effective: { SECRET_TOKEN: "raw-secret-environment-value" },
	};
	const rawResult = evaluate({ baselineFingerprints, security: rawSecurity });
	assert.equal(rawResult.fallback.required, true);
	assert.equal(rawResult.fallback.target, FULL_FALLBACK_TARGET);
	assert.equal(rawResult.counts.simulatedHits, 0);
	assert.ok(rawResult.groups.every((group) => group.status === "unknown"));
	assert.ok(
		rawResult.fallback.reasons.some((reason) => reason.kind === "incomplete-security-input"),
	);
	const rawUnkeyedGuess = crypto
		.createHash("sha256")
		.update(JSON.stringify(rawSecurity.environment))
		.digest("hex");
	assert.notEqual(rawResult.securityDigests.environmentDigest, rawUnkeyedGuess);
	assert.equal(JSON.stringify(rawResult).includes("raw-secret-environment-value"), false);

	const aliasSecurity = fixtureSecurity();
	const envDigest = hmacEnvironment({ FIXTURE_MODE: "shadow" });
	const executionDigest = hmacEnvironment({ PATH: "/usr/bin:/bin", FIXTURE_MODE: "shadow" });
	aliasSecurity.environment = {
		environmentDigest: envDigest,
		executionEnvironmentDigest: executionDigest,
	};
	const aliasBaseline = evaluate({ security: aliasSecurity });
	assert.equal(aliasBaseline.fallback.required, false);
	const aliasReadme = evaluate({
		security: aliasSecurity,
		newGraph: baseGraph({ files: [...baseGraph().files, "README.md"].sort() }),
		changedFiles: ["README.md"],
		baselineFingerprints: aliasBaseline.fingerprints,
	});
	assert.equal(aliasReadme.fallback.required, false);
	assert.equal(aliasReadme.counts.simulatedHits, aliasReadme.groups.length);

	const docFixture = evaluate({
		changedFiles: ["fixtures/data.txt"],
		baselineFingerprints,
	});
	assert.equal(docFixture.fallback.required, true);
	assert.equal(docFixture.counts.simulatedHits, 0);
	assert.ok(docFixture.groups.every((group) => group.status === "unknown"));
	assert.ok(
		docFixture.fallback.reasons.some(
			(reason) => reason.kind === "unmodeled-changed-input" && reason.path === "fixtures/data.txt",
		),
	);

	const noNegatives = baseGraph({ negativeDependencies: [] });
	const newPath = evaluate({
		oldGraph: noNegatives,
		newGraph: {
			...noNegatives,
			files: [...noNegatives.files, "plugins/new.js"].sort(),
		},
		changedFiles: ["plugins/new.js"],
		baselineFingerprints,
	});
	assert.equal(newPath.fallback.required, true);
	assert.equal(newPath.counts.simulatedHits, 0);
	assert.ok(
		newPath.fallback.reasons.some(
			(reason) => reason.kind === "unmodeled-new-path" && reason.path === "plugins/new.js",
		),
	);
});
