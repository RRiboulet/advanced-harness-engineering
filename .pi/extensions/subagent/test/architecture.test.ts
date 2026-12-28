import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
	checkSubagentArchitecture,
	DEFAULT_BASELINE_PATH,
	RULES,
} from "../../../../tools/subagent-architecture.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "../../../..");
const CHECKER_PATH = path.join(REPO_ROOT, "tools/subagent-architecture.mjs");

function withFixture(files: Record<string, string>, run: (dir: string) => void) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "subagent-architecture-"));
	try {
		for (const [relPath, content] of Object.entries(files)) {
			const target = path.join(dir, relPath);
			fs.mkdirSync(path.dirname(target), { recursive: true });
			fs.writeFileSync(target, content);
		}
		run(dir);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
}

function checkFixture(files: Record<string, string>, baseline: unknown[] = []) {
	let result: ReturnType<typeof checkSubagentArchitecture> | undefined;
	withFixture(files, (extensionDir) => {
		result = checkSubagentArchitecture({ extensionDir, baseline });
	});
	assert.ok(result);
	return result;
}

test("accepts a valid fixture graph with type-only imports and re-exports", () => {
	const result = checkFixture({
		"contracts.ts": `export interface RunView { status: string }\n`,
		"usage.ts": `export function formatUsage(): string { return ""; }\n`,
		"worker-brief.ts": `export { formatUsage } from "./usage.ts";\n`,
		"plan.ts": `import type { RunView } from "./contracts.ts";\nexport type PlanView = RunView;\n`,
		"cards.ts": [
			`import type { RunView } from "./contracts.ts";`,
			`export { formatUsage } from "./usage.ts";`,
			`export type { PlanView } from "./plan.ts";`,
			`export function render(view: RunView): string { return view.status; }`,
			``,
		].join("\n"),
		"rpc-supervisor.ts": `export interface RpcEvent { type: string }\n`,
		"lifecycle.ts": [
			`import type { RunView } from "./contracts.ts";`,
			`export function start(run: { status: string }): RunView { run.status = "running"; return { status: run.status }; }`,
			``,
		].join("\n"),
		"index.ts": `import { render } from "./cards.ts";\nimport type { RpcEvent } from "./rpc-supervisor.ts";\nexport { render };\n`,
	});
	assert.equal(result.ok, true);
	assert.deepEqual(result.violations, []);
	const edgesByKey = new Map(result.edges.map((edge: any) => [`${edge.from}->${edge.to}`, edge]));
	assert.equal(edgesByKey.get("cards.ts->contracts.ts")?.typeOnly, true);
	assert.ok(edgesByKey.get("cards.ts->usage.ts")?.kinds.includes("re-export"));
	assert.ok(edgesByKey.get("worker-brief.ts->usage.ts")?.kinds.includes("re-export"));
});

test("rejects a type-only import cycle", () => {
	const result = checkFixture({
		"worker-brief.ts": `import type { Usage } from "./usage.ts";\nexport interface Brief { usage?: Usage }\n`,
		"usage.ts": `import type { Brief } from "./worker-brief.ts";\nexport interface Usage { brief?: Brief }\n`,
	});
	assert.equal(result.ok, false);
	const cycles = result.violations.filter((violation: any) => violation.rule === RULES.CYCLE);
	assert.equal(cycles.length, 2);
	assert.ok(cycles.every((violation: any) => violation.typeOnly === true));
	assert.ok(cycles.some((violation: any) => violation.detail.includes("type-only")));
	assert.deepEqual(result.newViolations.map((violation: any) => violation.rule), [RULES.CYCLE, RULES.CYCLE]);
});

test("rejects a re-export cycle", () => {
	const result = checkFixture({
		"handoff.ts": `export { usage } from "./usage.ts";\n`,
		"usage.ts": `export { handoff } from "./handoff.ts";\nexport const usage = 1;\nexport const handoff = 2;\n`,
	});
	assert.equal(result.ok, false);
	const cycles = result.violations.filter((violation: any) => violation.rule === RULES.CYCLE);
	assert.equal(cycles.length, 2);
	assert.ok(cycles.some((violation: any) => violation.detail.includes("re-export")));
});

test("rejects internal imports of the extension entry point, including type-only and re-export", () => {
	const result = checkFixture({
		"index.ts": `export interface RunRecord { id: string }\n`,
		"cards.ts": `import type { RunRecord } from "./index.ts";\nexport function render(run: RunRecord): string { return run.id; }\n`,
		"worker-brief.ts": `export type { RunRecord } from "./index.ts";\n`,
	});
	assert.equal(result.ok, false);
	const entryImports = result.violations.filter((violation: any) => violation.rule === RULES.ENTRY_IMPORT);
	assert.deepEqual(
		entryImports.map((violation: any) => violation.file).sort(),
		["cards.ts", "worker-brief.ts"],
	);
	assert.ok(entryImports.every((violation: any) => violation.target === "index.ts"));
	assert.ok(entryImports.some((violation: any) => violation.detail.includes("type-only")));
	assert.ok(entryImports.some((violation: any) => violation.detail.includes("re-export")));
});

test("rejects forbidden domain edges and allows documented lower-layer dependencies", () => {
	const result = checkFixture({
		"contracts.ts": `import { plan } from "./plan.ts";\nexport const shared = plan;\n`,
		"plan.ts": `export function plan(): number { return 1; }\n`,
		"rpc-supervisor.ts": `export function start(): number { return 1; }\n`,
		"cards.ts": `import { start } from "./rpc-supervisor.ts";\nexport { start };\n`,
		"lifecycle.ts": `import { plan } from "./plan.ts";\nexport { plan };\n`,
		"index.ts": `import { start } from "./rpc-supervisor.ts";\nexport { start };\n`,
	});
	assert.equal(result.ok, false);
	const forbidden = result.violations.filter((violation: any) => violation.rule === RULES.FORBIDDEN_EDGE);
	assert.deepEqual(
		forbidden.map((violation: any) => `${violation.fromDomain}->${violation.toDomain}:${violation.file}->${violation.target}`).sort(),
		["contracts->domain:contracts.ts->plan.ts", "presentation->infrastructure:cards.ts->rpc-supervisor.ts"],
	);
	// lifecycle -> plan (runtime -> domain) and index -> infrastructure (composition) are allowed.
	assert.equal(result.violations.some((violation: any) => violation.file === "lifecycle.ts"), false);
});

test("rejects reliably detectable lifecycle writes outside the owners", () => {
	const result = checkFixture({
		"lifecycle.ts": `export function start(run: { status: string }): void { run.status = "running"; }\n`,
		"plan.ts": `export function advance(plan: any, step: any): void { step.status = "running"; plan.status = "running"; }\n`,
		"index.ts": `export function fail(run: { status: string }): void { run.status = "failed"; }\n`,
		"scheduler.ts": `export function cancel(next: { status: string }): void { next.status = "cancelled"; }\n`,
	});
	assert.equal(result.ok, false);
	const writes = result.violations.filter((violation: any) => violation.rule === RULES.LIFECYCLE_WRITE);
	assert.deepEqual(writes.map((violation: any) => violation.file).sort(), ["index.ts", "scheduler.ts"]);
	assert.ok(writes.some((violation: any) => violation.detail.includes("run.status")));
	assert.ok(writes.some((violation: any) => violation.detail.includes("next.status")));
});

test("baseline accepts an existing violation but rejects a substituted violation with an unchanged count", () => {
	const initial = checkFixture({
		"rpc-supervisor.ts": `export function start(): number { return 1; }\n`,
		"lifecycle.ts": `export function start(): number { return 1; }\n`,
		"cards.ts": `import { start } from "./rpc-supervisor.ts";\nexport { start };\n`,
	});
	assert.equal(initial.violations.length, 1);
	const existingKey = initial.violations[0].key;

	const accepted = checkFixture(
		{
			"rpc-supervisor.ts": `export function start(): number { return 1; }\n`,
			"lifecycle.ts": `export function start(): number { return 1; }\n`,
			"cards.ts": `import { start } from "./rpc-supervisor.ts";\nexport { start };\n`,
		},
		[existingKey],
	);
	assert.equal(accepted.ok, true);
	assert.equal(accepted.newViolations.length, 0);

	const substituted = checkFixture(
		{
			"rpc-supervisor.ts": `export function start(): number { return 1; }\n`,
			"lifecycle.ts": `export function start(): number { return 1; }\n`,
			"cards.ts": `import { start } from "./lifecycle.ts";\nexport { start };\n`,
		},
		[existingKey],
	);
	assert.equal(substituted.violations.length, 1, "substituted fixture must keep the same violation count");
	assert.equal(substituted.ok, false);
	assert.equal(substituted.newViolations.length, 1);
	assert.equal(substituted.staleBaselineEntries.length, 1);
	assert.notEqual(substituted.newViolations[0].key, existingKey);

	const stale = checkFixture(
		{
			"rpc-supervisor.ts": `export function start(): number { return 1; }\n`,
			"lifecycle.ts": `export function start(): number { return 1; }\n`,
			"cards.ts": `import { start } from "./rpc-supervisor.ts";\nexport { start };\n`,
		},
		[existingKey, "forbidden-domain-edge|gone.ts|also-gone.ts|presentation->infrastructure"],
	);
	assert.equal(stale.ok, false);
	assert.equal(stale.newViolations.length, 0);
	assert.equal(stale.staleBaselineEntries.length, 1);
});

test("repository production graph matches the per-violation shrinking baseline", () => {
	const result = checkSubagentArchitecture();
	assert.equal(result.ok, true, result.report);
	assert.equal(result.newViolations.length, 0);
	assert.equal(result.staleBaselineEntries.length, 0);
	assert.equal(result.duplicateBaselineKeys.length, 0);
	assert.equal(result.baselineErrors.length, 0);
	assert.ok(fs.existsSync(DEFAULT_BASELINE_PATH));
	for (const violation of result.violations) {
		assert.ok(result.baselineKeys.has(violation.key), `missing baseline entry for ${violation.key}`);
	}
	for (const entry of result.baselineEntries) {
		assert.equal(typeof entry.rule, "string");
		assert.equal(typeof entry.file, "string");
		assert.equal(typeof entry.location, "string");
		assert.ok(entry.location.length > 0);
		assert.equal(typeof entry.key, "string");
	}
	assert.match(result.report, /Production files: \d+/);
	assert.match(result.report, /Current violations: \d+/);
	assert.match(result.report, /Baseline entries: \d+/);
	assert.match(result.report, /Result: PASS/);
});

test("CLI emits a passing JSON report on the repository graph", () => {
	const output = execFileSync(process.execPath, [CHECKER_PATH, "--json"], {
		cwd: REPO_ROOT,
		encoding: "utf8",
	});
	const parsed = JSON.parse(output);
	assert.equal(parsed.ok, true);
	assert.ok(Array.isArray(parsed.edges));
	assert.ok(Array.isArray(parsed.violations));
	assert.ok(Array.isArray(parsed.baselineEntries));
	assert.equal(parsed.newViolations.length, 0);
	assert.equal(parsed.staleBaselineEntries.length, 0);
});

