import assert from "node:assert/strict";
import { test } from "node:test";

import {
	FULL_FALLBACK_TARGET,
	SHADOW_PROPOSAL_LABEL,
	computeShadowClosure,
	matchGlob,
} from "./shadow-closure.mjs";

function graph(overrides = {}) {
	return {
		complete: true,
		files: [],
		edges: [],
		configs: [],
		fixtures: [],
		generated: [],
		unmodeled: [],
		dynamicImports: [],
		childProcesses: [],
		negativeDependencies: [],
		...overrides,
	};
}

function inclusion(result, file) {
	const entry = result.inclusions.find((item) => item.path === file);
	assert.ok(entry, `expected ${file} to be included`);
	return entry;
}

function reasonKinds(entry) {
	return entry.reasons.map((reason) => reason.kind);
}

test("wave4-r3 old and new graphs include reverted lines and removed old imports", () => {
	const oldGraph = graph({
		files: [
			"src/reverted.js",
			"src/reverted-consumer.js",
			"src/legacy.js",
			"src/app.js",
		],
		edges: [
			{ from: "src/reverted-consumer.js", to: "src/reverted.js" },
			{ from: "src/app.js", to: "src/legacy.js" },
		],
	});
	const newGraph = graph({
		files: ["src/reverted.js", "src/reverted-consumer.js", "src/app.js"],
		edges: [{ from: "src/reverted-consumer.js", to: "src/reverted.js" }],
	});

	const result = computeShadowClosure({
		oldGraph,
		newGraph,
		changedFiles: ["src/legacy.js", "src/reverted.js"],
	});

	assert.equal(result.fallback.required, false);
	assert.deepEqual(result.impactedFiles, [
		"src/app.js",
		"src/legacy.js",
		"src/reverted-consumer.js",
		"src/reverted.js",
	]);

	assert.ok(reasonKinds(inclusion(result, "src/reverted.js")).includes("changed-file"));
	assert.ok(
		reasonKinds(inclusion(result, "src/reverted-consumer.js")).includes("graph-edge"),
	);
	assert.ok(reasonKinds(inclusion(result, "src/app.js")).includes("graph-edge"));

	const consumerEdge = inclusion(result, "src/app.js").reasons.find(
		(reason) => reason.kind === "graph-edge",
	);
	assert.equal(consumerEdge.snapshot, "old");
	assert.equal(consumerEdge.from, "src/app.js");
	assert.equal(consumerEdge.to, "src/legacy.js");

	// Repeating with a different changed-file order is deterministic.
	const repeated = computeShadowClosure({
		oldGraph,
		newGraph,
		changedFiles: ["src/reverted.js", "src/legacy.js"],
	});
	assert.deepEqual(repeated, result);
});

test("wave4-r3 modified config and fixture are conservatively included", () => {
	const snapshot = graph({
		files: ["src/config-loader.js", "test/fixtures/scenario.json"],
		edges: [{ from: "src/config-loader.js", to: "config/quality.json" }],
		configs: ["config/quality.json"],
		fixtures: ["test/fixtures/scenario.json"],
	});

	const result = computeShadowClosure({
		oldGraph: snapshot,
		newGraph: snapshot,
		changedFiles: ["config/quality.json", "test/fixtures/scenario.json"],
	});

	assert.equal(result.fallback.required, false);
	assert.ok(
		reasonKinds(inclusion(result, "config/quality.json")).includes("changed-config"),
	);
	assert.ok(
		reasonKinds(inclusion(result, "test/fixtures/scenario.json")).includes(
			"changed-fixture",
		),
	);
	assert.ok(
		reasonKinds(inclusion(result, "src/config-loader.js")).includes("graph-edge"),
	);
});

test("wave4-r3 generated input is included and unmodeled input forces full fallback", () => {
	const generatedGraph = graph({
		files: ["src/generated/client.js", "src/app.js"],
		edges: [{ from: "src/app.js", to: "src/generated/client.js" }],
		generated: ["src/generated/client.js"],
	});
	const generatedResult = computeShadowClosure({
		oldGraph: generatedGraph,
		newGraph: generatedGraph,
		changedFiles: ["src/generated/client.js"],
	});
	assert.equal(generatedResult.fallback.required, false);
	assert.ok(
		reasonKinds(inclusion(generatedResult, "src/generated/client.js")).includes(
			"changed-generated",
		),
	);
	assert.ok(reasonKinds(inclusion(generatedResult, "src/app.js")).includes("graph-edge"));

	const unmodeledGraph = graph({
		files: ["src/app.js"],
		unmodeled: ["src/generated/schema.js"],
	});
	const unmodeledResult = computeShadowClosure({
		oldGraph: unmodeledGraph,
		newGraph: unmodeledGraph,
		changedFiles: ["src/app.js"],
	});
	assert.equal(unmodeledResult.fallback.required, true);
	assert.equal(unmodeledResult.fallback.target, FULL_FALLBACK_TARGET);
	assert.ok(
		unmodeledResult.fallback.reasons.some(
			(reason) => reason.kind === "unmodeled-input",
		),
	);
	assert.deepEqual(unmodeledResult.exclusions, []);
	assert.equal(unmodeledResult.executeFullUncached, true);
});

test("wave4-r3 new file matching previously empty negative glob is included", () => {
	const oldGraph = graph({
		files: ["src/app.js", "test/plugins.test.js"],
		negativeDependencies: [{ id: "plugin-discovery", pattern: "plugins/*.js" }],
	});
	const newGraph = graph({
		files: ["src/app.js", "test/plugins.test.js", "plugins/new.js"],
		negativeDependencies: [{ id: "plugin-discovery", pattern: "plugins/*.js" }],
	});

	const result = computeShadowClosure({
		oldGraph,
		newGraph,
		changedFiles: ["plugins/new.js"],
		targets: [
			{
				id: "plugin-tests",
				files: ["test/plugins.test.js"],
				negativeDependencies: [{ id: "plugin-discovery", pattern: "plugins/*.js" }],
			},
			{ id: "unrelated", files: ["test/unrelated.test.js"] },
		],
	});

	assert.equal(result.fallback.required, false);
	const created = inclusion(result, "plugins/new.js");
	const negative = created.reasons.find((reason) => reason.kind === "negative-dependency");
	assert.ok(negative, "new file should record its negative-dependency reason");
	assert.equal(negative.pattern, "plugins/*.js");

	const pluginTarget = result.targets.find((target) => target.id === "plugin-tests");
	assert.equal(pluginTarget.decision, "include");
	assert.ok(
		pluginTarget.reasons.some((reason) => reason.kind === "negative-dependency"),
	);
	const unrelatedTarget = result.targets.find((target) => target.id === "unrelated");
	assert.equal(unrelatedTarget.decision, "exclude");
	assert.ok(unrelatedTarget.reasons.length > 0);
	assert.ok(!result.exclusions.some((entry) => entry.path === "plugins/new.js"));
});

test("wave4-r3 negative globs match nested paths and empty glob has no old match", () => {
	assert.equal(matchGlob("fixtures/**/*.json", "fixtures/a.json"), true);
	assert.equal(matchGlob("fixtures/**/*.json", "fixtures/nested/a.json"), true);
	assert.equal(matchGlob("fixtures/**/*.json", "fixtures/nested/a.txt"), false);
	assert.equal(matchGlob("plugins/*.js", "plugins/new.js"), true);
	assert.equal(matchGlob("plugins/*.js", "plugins/nested/new.js"), false);

	const oldGraph = graph({
		files: ["src/app.js"],
		negativeDependencies: [{ id: "fixtures", pattern: "fixtures/**/*.json" }],
	});
	const newGraph = graph({
		files: ["src/app.js", "fixtures/nested/new.json"],
		negativeDependencies: [{ id: "fixtures", pattern: "fixtures/**/*.json" }],
	});
	const result = computeShadowClosure({
		oldGraph,
		newGraph,
		changedFiles: ["fixtures/nested/new.json"],
	});
	assert.equal(result.fallback.required, false);
	assert.ok(
		reasonKinds(inclusion(result, "fixtures/nested/new.json")).includes(
			"negative-dependency",
		),
	);
});

test("wave4-r3 spawned child process forces full uncached fallback", () => {
	const oldGraph = graph({ files: ["src/runner.js"], edges: [] });
	const newGraph = graph({
		files: ["src/runner.js"],
		childProcesses: [{ from: "src/runner.js", command: "node scripts/build.js" }],
	});

	const result = computeShadowClosure({
		oldGraph,
		newGraph,
		changedFiles: ["src/runner.js"],
		targets: [{ id: "runner-tests", files: ["test/runner.test.js"] }],
	});

	assert.equal(result.fallback.required, true);
	assert.equal(result.fallback.target, FULL_FALLBACK_TARGET);
	assert.ok(
		result.fallback.reasons.some((reason) => reason.kind === "child-process"),
	);
	assert.equal(result.targets[0].decision, "full-fallback");
	assert.equal(result.executeFullUncached, true);
	assert.deepEqual(result.exclusions, []);
});

test("wave4-r3 dynamic import forces full uncached fallback", () => {
	const oldGraph = graph({ files: ["src/loader.js"], edges: [] });
	const newGraph = graph({
		files: ["src/loader.js", "src/loaded.js"],
		edges: [{ from: "src/loader.js", to: "src/loaded.js", kind: "dynamic-import" }],
	});

	const result = computeShadowClosure({
		oldGraph,
		newGraph,
		changedFiles: ["src/loader.js"],
	});

	assert.equal(result.fallback.required, true);
	assert.equal(result.fallback.target, FULL_FALLBACK_TARGET);
	const reason = result.fallback.reasons.find((item) => item.kind === "dynamic-import");
	assert.ok(reason);
	assert.equal(reason.snapshot, "new");

	const declared = computeShadowClosure({
		oldGraph: graph({ files: ["src/loader.js"] }),
		newGraph: graph({
			files: ["src/loader.js"],
			dynamicImports: [
				{ from: "src/loader.js", specifier: "./plugins/${name}.js" },
			],
		}),
		changedFiles: ["src/loader.js"],
	});
	assert.equal(declared.fallback.required, true);
	assert.ok(
		declared.fallback.reasons.some(
			(item) =>
				item.kind === "dynamic-import" && item.from === "src/loader.js",
		),
	);
	assert.equal(declared.fallback.target, FULL_FALLBACK_TARGET);
});

test("wave4-r3 unmodeled import edge forces full uncached fallback", () => {
	const snapshot = graph({
		files: ["src/loader.js", "src/opaque.js"],
		edges: [{ from: "src/loader.js", to: "src/opaque.js", kind: "unmodeled-import" }],
	});

	const result = computeShadowClosure({
		oldGraph: snapshot,
		newGraph: snapshot,
		changedFiles: ["src/opaque.js"],
	});

	assert.equal(result.fallback.required, true);
	assert.equal(result.fallback.target, FULL_FALLBACK_TARGET);
	assert.ok(
		result.fallback.reasons.some((reason) => reason.kind === "unmodeled-import"),
	);
});

test("wave4-r3 incomplete, unknown, or missing graph triggers full fallback", () => {
	const incomplete = computeShadowClosure({
		oldGraph: graph({ files: ["src/a.js"] }),
		newGraph: graph({ complete: false, files: ["src/a.js"], edges: [] }),
		changedFiles: ["src/a.js"],
	});
	assert.equal(incomplete.fallback.required, true);
	assert.ok(
		incomplete.fallback.reasons.some(
			(reason) => reason.kind === "incomplete-graph" && reason.snapshot === "new",
		),
	);
	assert.equal(incomplete.fallback.target, FULL_FALLBACK_TARGET);

	const missing = computeShadowClosure({
		oldGraph: graph({ files: ["src/a.js"] }),
		changedFiles: ["src/a.js"],
	});
	assert.equal(missing.fallback.required, true);
	assert.ok(
		missing.fallback.reasons.some(
			(reason) => reason.kind === "missing-snapshot" && reason.snapshot === "new",
		),
	);

	const partial = computeShadowClosure({
		oldGraph: graph({ coverage: "partial", files: ["src/a.js"] }),
		newGraph: graph({ files: ["src/a.js"] }),
		changedFiles: ["src/a.js"],
	});
	assert.equal(partial.fallback.required, true);
	assert.ok(
		partial.fallback.reasons.some(
			(reason) => reason.kind === "incomplete-graph" && reason.snapshot === "old",
		),
	);
});

test("wave4-r3 proposals record reasons and never skip, cache, or authorize reuse", () => {
	const snapshot = graph({
		files: ["src/app.js", "src/app.test.js", "src/unrelated.js"],
		edges: [{ from: "src/app.test.js", to: "src/app.js" }],
	});
	const result = computeShadowClosure({
		oldGraph: snapshot,
		newGraph: snapshot,
		changedFiles: ["src/app.js"],
		targets: [
			{ id: "app-tests", files: ["src/app.test.js"] },
			{ id: "unrelated-tests", files: ["src/unrelated.js"] },
		],
	});

	assert.equal(result.mode, "shadow-only");
	assert.equal(result.proposalOnly, true);
	assert.equal(result.executeFullUncached, true);
	assert.equal(result.reuseAuthorized, false);
	assert.equal(result.skipsExecution, false);
	assert.equal(result.cacheWrite, false);
	assert.equal(result.fallback.required, false);
	assert.equal(result.fallback.target, null);

	const entries = [
		...result.inclusions,
		...result.exclusions,
		...result.targets,
	];
	assert.ok(entries.length > 0);
	for (const entry of entries) {
		assert.equal(entry.proposal, SHADOW_PROPOSAL_LABEL);
		assert.ok(entry.reasons.length > 0, "every proposal needs an explicit reason");
		assert.equal(entry.executeInFullGate, true);
		assert.equal(entry.skipsExecution, false);
		assert.equal(entry.reuseAuthorized, false);
		assert.equal(entry.cacheWrite, false);
	}
	assert.ok(result.exclusions.some((entry) => entry.path === "src/unrelated.js"));
	assert.ok(result.targets.find((entry) => entry.id === "app-tests").decision === "include");
	assert.ok(
		result.targets.find((entry) => entry.id === "unrelated-tests").decision === "exclude",
	);
	const hasCachedOrReusedMarker = (value) => {
		if (typeof value === "string") return /^(cached|reused)$/i.test(value);
		if (!value || typeof value !== "object") return false;
		for (const [key, item] of Object.entries(value)) {
			if (/^(cached|reused)$/i.test(key)) return true;
			if (hasCachedOrReusedMarker(item)) return true;
		}
		return false;
	};
	assert.equal(hasCachedOrReusedMarker(result), false);
});
test("wave4-r3 unknown doc fixtures and unmodeled new paths force full fallback", () => {
	const docFixture = computeShadowClosure({
		oldGraph: graph({ files: ["src/app.js"] }),
		newGraph: graph({ files: ["src/app.js"] }),
		changedFiles: ["fixtures/data.txt"],
	});
	assert.equal(docFixture.fallback.required, true);
	assert.equal(docFixture.fallback.target, FULL_FALLBACK_TARGET);
	assert.ok(
		docFixture.fallback.reasons.some(
			(reason) => reason.kind === "unmodeled-changed-input" && reason.path === "fixtures/data.txt",
		),
	);
	assert.deepEqual(docFixture.exclusions, []);

	const unknownNewPath = computeShadowClosure({
		oldGraph: graph({ files: ["src/app.js", "test/app.test.js"], edges: [{ from: "test/app.test.js", to: "src/app.js" }] }),
		newGraph: graph({
			files: ["src/app.js", "plugins/new.js", "test/app.test.js"],
			edges: [{ from: "test/app.test.js", to: "src/app.js" }],
		}),
		changedFiles: ["plugins/new.js"],
		targets: [{ id: "app-tests", files: ["test/app.test.js"] }],
	});
	assert.equal(unknownNewPath.fallback.required, true);
	assert.ok(
		unknownNewPath.fallback.reasons.some(
			(reason) => reason.kind === "unmodeled-new-path" && reason.path === "plugins/new.js",
		),
	);
	assert.equal(unknownNewPath.targets[0].decision, "full-fallback");
});
