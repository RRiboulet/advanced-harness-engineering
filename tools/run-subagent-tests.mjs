#!/usr/bin/env node
// Run the subagent test suite with Node's built-in test runner.
//
// The default suite has ~160 top-level test files and every file runs in its
// own Node process. Most compatibility-wrapper files import the same expensive
// module graph (`index.ts` and the linked pi packages), so process startup and
// module loading dominate wall/CPU time on the 2-vCPU devcontainer.
//
// This launcher keeps `node --test --test-concurrency=8` and per-file process
// isolation for unlisted files. Only an explicit allowlist of verified
// compatibility wrappers is batched: each group becomes one temporary test entry
// that statically imports its allowlisted wrappers, so the group shares one
// process/module graph while tests still run sequentially under `node:test`.
// Every unlisted/new file, and every stateful suite outside the allowlist, runs
// in its own process exactly as before. The allowlist is fail-closed: an allowlisted file that no longer
// has the exact compatibility-wrapper shape aborts the run instead of being
// batched.

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const TEST_DIR = ".pi/extensions/subagent/test";
export const CONCURRENCY = 8;
export const DOMAIN_DIRS = [
	"adapters",
	"authorization",
	"composition",
	"domain",
	"persistence",
	"presentation",
	"rpc",
	"runtime",
	"support",
];

// Explicit allowlist of side-effect-isolated compatibility wrappers whose
// cases live under a domain directory. Groups are balanced by observed wall
// time (~35s per group alone under the historical profile) so they stay below
// the long isolated suites. Stateful/integration suites that register
// orchestrator global handlers or own real child-process/RPC state stay out of
// this list and run individually.
export const GROUPS = [
	{
		name: "compat-0",
		files: [
			"cards.test.ts",
			"lifecycle-shutdown.test.ts",
			"live-inspector.test.ts",
			"parent-composition.test.ts",
			"runtime-usage-rpc.test.ts",
			"tool-adapters.test.ts",
			"uce-11-skill-mounting.test.ts",
			"worker-extension-paths.test.ts",
		],
	},
	{
		name: "compat-1",
		files: [
			"classifier.test.ts",
			"entrypoint-composition.test.ts",
			"lifecycle-waiter-notification-owners.test.ts",
			"persistence-coordinator.test.ts",
			"subagent-clean-cross-session.test.ts",
			"subagent-role-tools.test.ts",
			"subagent-wait.test.ts",
			"tool-adapters-characterization.test.ts",
			"uce-11-skill-selection.test.ts",
			"uce-16-soft-operational-degradation.test.ts",
			"usage.test.ts",
			"worker-context-bootstrap.test.ts",
		],
	},
	{
		name: "compat-2",
		files: [
			"configuration-isolation.test.ts",
			"lifecycle-plan-reload.test.ts",
			"lifecycle-service.test.ts",
			"lifecycle-widget.test.ts",
			"plan.test.ts",
			"report-findings-hardening.test.ts",
			"retro-04-owned-termination.test.ts",
			"retro-06-role-skill-validation.test.ts",
			"runtime-usage-review-regressions.test.ts",
			"tui-format.test.ts",
			"uce-10-worker-briefs.test.ts",
			"widget.test.ts",
		],
	},
	{
		name: "compat-3",
		files: [
			"finalize-notify.test.ts",
			"lifecycle-failures.test.ts",
			"lifecycle-launch.test.ts",
			"lifecycle-plan-cancel.test.ts",
			"listview.test.ts",
			"parent-runtime-owners.test.ts",
			"subagent-model-validation.test.ts",
			"worker-brief-ceiling.test.ts",
		],
	},
	{
		name: "compat-4",
		files: [
			"activity-attribution.test.ts",
			"handoff.test.ts",
			"lifecycle-plan-status.test.ts",
			"lifecycle-result.test.ts",
			"presentation-views.test.ts",
			"pure.test.ts",
			"scheduling-plan-execution-owners.test.ts",
			"worker-scope-recovery.test.ts",
		],
	},
	{
		name: "compat-5",
		files: [
			"export.test.ts",
			"human-progress.test.ts",
			"lifecycle-characterization.test.ts",
			"lifecycle-handoff.test.ts",
			"parent-runtime-characterization.test.ts",
			"scheduling-plan-characterization.test.ts",
			"uce-10-worker-regressions.test.ts",
			"worker-launch-authorization.test.ts",
		],
	},
	{
		name: "compat-6",
		files: [
			"composition-characterization.test.ts",
			"lifecycle-exposure.test.ts",
			"lifecycle-ownership.test.ts",
			"lifecycle-plan.test.ts",
			"persistence-recovery.test.ts",
			"report.test.ts",
			"runtime-usage-accounting.test.ts",
			"worker-launch-characterization.test.ts",
		],
	},
	{
		name: "compat-7",
		files: [
			"lifecycle-report.test.ts",
			"lifecycle-waiters-notifications.test.ts",
			"rpc-owners.test.ts",
			"runtime-usage-reporting.test.ts",
			"status.test.ts",
			"uce-02-sensitive-classification.test.ts",
			"uce-04-worker-authorization.test.ts",
			"worker-guardrails.test.ts",
		],
	},
];

export function validateGroupDefinitions(groups = GROUPS) {
	if (!Array.isArray(groups) || groups.length === 0) {
		throw new Error("allowlist groups must be a non-empty array");
	}
	const names = new Set();
	const files = new Set();
	for (const group of groups) {
		if (!group || typeof group !== "object" || typeof group.name !== "string" || !group.name.trim()) {
			throw new Error("every allowlist group needs a non-empty name");
		}
		if (names.has(group.name)) {
			throw new Error(`duplicate allowlist group name: ${group.name}`);
		}
		names.add(group.name);
		if (!Array.isArray(group.files) || group.files.length === 0) {
			throw new Error(`allowlist group ${group.name} needs at least one file`);
		}
		for (const file of group.files) {
			if (typeof file !== "string" || file.length === 0) {
				throw new Error(`allowlist group ${group.name} has an invalid file entry`);
			}
			const normalized = file.replace(/\\/g, "/");
			if (
				normalized !== file ||
				path.posix.isAbsolute(normalized) ||
				normalized.includes("/") ||
				normalized === "." ||
				normalized === ".."
			) {
				throw new Error(`allowlisted test must be a top-level relative file under ${TEST_DIR}: ${file}`);
			}
			if (!file.endsWith(".test.ts")) {
				throw new Error(`allowlisted test must be a .test.ts file: ${file}`);
			}
			if (files.has(file)) {
				throw new Error(`duplicate allowlisted test file: ${file}`);
			}
			files.add(file);
		}
	}
}

export function parseCanonicalWrapper(source) {
	const lines = source
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter((line) => line.length > 0 && !line.startsWith("//"));
	if (lines.length !== 3) return null;
	if (lines[0] !== 'import { enableCompileCache } from "node:module";') return null;
	if (lines[1] !== "enableCompileCache();") return null;
	const match = /^await import\("(\.\/([^/"]+)\/([^/"]+\.test\.ts))"\);$/.exec(lines[2]);
	if (!match) return null;
	return { specifier: match[1], domain: match[2], target: match[3] };
}

export function validateWrapperFile(absPath, relativeFile, testDirAbs = path.dirname(absPath)) {
	let source;
	try {
		source = fs.readFileSync(absPath, "utf8");
	} catch (error) {
		throw new Error(`cannot read allowlisted test ${relativeFile}: ${error instanceof Error ? error.message : String(error)}`);
	}
	const parsed = parseCanonicalWrapper(source);
	if (!parsed) {
		throw new Error(
			`allowlisted test ${relativeFile} is not a verified compatibility wrapper (expected the exact enableCompileCache + single await import form)`,
		);
	}
	if (!DOMAIN_DIRS.includes(parsed.domain)) {
		throw new Error(`allowlisted test ${relativeFile} imports an unrecognized domain directory: ${parsed.domain}`);
	}
	if (parsed.target !== path.posix.basename(relativeFile)) {
		throw new Error(
			`allowlisted test ${relativeFile} must import the companion file with the same basename (found ${parsed.specifier})`,
		);
	}
	const targetPath = path.join(testDirAbs, parsed.domain, parsed.target);
	let stat;
	try {
		stat = fs.statSync(targetPath);
	} catch {
		throw new Error(`allowlisted test ${relativeFile} imports a missing target: ${parsed.specifier}`);
	}
	if (!stat.isFile()) {
		throw new Error(`allowlisted test ${relativeFile} target is not a regular file: ${parsed.specifier}`);
	}
	return { ...parsed, targetPath };
}

export function planTestRun({ args, repoRoot = process.cwd(), groups = GROUPS }) {
	validateGroupDefinitions(groups);
	if (!Array.isArray(args) || args.length === 0) {
		throw new Error("no test files were provided");
	}

	const testDirAbs = path.resolve(repoRoot, TEST_DIR);
	const groupByFile = new Map();
	for (const group of groups) {
		for (const file of group.files) groupByFile.set(file, group.name);
	}

	const seenPaths = new Set();
	const seenRealPaths = new Set();
	const inputs = [];
	for (const argument of args) {
		if (typeof argument !== "string" || argument.length === 0) {
			throw new Error("test file argument must be a non-empty path");
		}
		const absPath = path.resolve(repoRoot, argument);
		let stat;
		try {
			stat = fs.statSync(absPath);
		} catch {
			throw new Error(`test file not found: ${argument}`);
		}
		if (!stat.isFile()) {
			throw new Error(`test path is not a regular file: ${argument}`);
		}
		if (seenPaths.has(absPath)) {
			throw new Error(`duplicate test file argument: ${argument}`);
		}
		seenPaths.add(absPath);
		const realPath = fs.realpathSync(absPath);
		if (seenRealPaths.has(realPath)) {
			throw new Error(`duplicate test file argument (same real file): ${argument}`);
		}
		seenRealPaths.add(realPath);

		const relative = path.relative(testDirAbs, absPath);
		const isTopLevelUnderTestDir =
			relative.length > 0 && !relative.startsWith("..") && !path.isAbsolute(relative) && !relative.includes(path.sep);
		inputs.push({ argument, absPath, relative: isTopLevelUnderTestDir ? relative : undefined });
	}

	const groupedFiles = new Map();
	for (const group of groups) groupedFiles.set(group.name, []);
	const isolated = [];
	for (const input of inputs) {
		const groupName = input.relative && groupByFile.get(input.relative);
		if (groupName) {
			validateWrapperFile(input.absPath, input.relative, testDirAbs);
			groupedFiles.get(groupName).push(input.absPath);
		} else {
			isolated.push(input.absPath);
		}
	}

	const grouped = [];
	for (const group of groups) {
		const files = groupedFiles.get(group.name);
		if (files.length > 0) grouped.push({ name: group.name, files });
	}

	// Coverage invariant: every input is executed exactly once, either inside
	// one allowlisted group or in its own isolated process.
	const executed = [...grouped.flatMap((group) => group.files), ...isolated];
	if (executed.length !== inputs.length || new Set(executed).size !== inputs.length) {
		throw new Error(
			`internal coverage error: ${inputs.length} inputs produced ${executed.length} executions (${new Set(executed).size} unique)`,
		);
	}
	for (const input of inputs) {
		if (!executed.includes(input.absPath)) {
			throw new Error(`internal coverage error: input ${input.absPath} was not scheduled`);
		}
	}

	return {
		grouped,
		isolated,
		inputCount: inputs.length,
	};
}

export function createGroupEntrySource(files, { header = "Generated by tools/run-subagent-tests.mjs. Do not edit." } = {}) {
	if (!Array.isArray(files) || files.length === 0) {
		throw new Error("a grouped entry needs at least one file");
	}
	const importLines = files
		.map((file) => pathToFileURL(path.resolve(file)).href)
		.map((url) => `import ${JSON.stringify(url)};`);
	return [`// ${header}`, ...importLines, ""].join("\n");
}

export function buildNodeTestArgs({ groupEntryPaths = [], isolatedPaths = [] }) {
	const paths = [...groupEntryPaths, ...isolatedPaths];
	if (paths.length === 0) throw new Error("no test files to execute");
	return ["--test", `--test-concurrency=${CONCURRENCY}`, ...paths];
}

function writeGroupEntries(plan) {
	if (plan.grouped.length === 0) return { tempDir: null, entryPaths: [] };
	const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "subagent-test-groups-"));
	// The generated entries live outside the repository; make the module type
	// explicit so native ESM/type-stripping never depends on /tmp defaults.
	fs.writeFileSync(path.join(tempDir, "package.json"), `${JSON.stringify({ type: "module" }, null, 2)}\n`);
	const entryPaths = [];
	plan.grouped.forEach((group, index) => {
		const entryPath = path.join(tempDir, `group-${String(index).padStart(2, "0")}.test.ts`);
		fs.writeFileSync(entryPath, createGroupEntrySource(group.files, { header: `Generated group ${group.name}. Do not edit.` }));
		entryPaths.push(entryPath);
	});
	return { tempDir, entryPaths };
}

export function runNodeTest(args, { cwd = process.cwd(), stdio = "inherit" } = {}) {
	return new Promise((resolve, reject) => {
		const env = { ...process.env };
		// A launcher invoked from inside another `node --test` child inherits
		// NODE_TEST_CONTEXT, which makes a nested node:test run skip its files.
		delete env.NODE_TEST_CONTEXT;
		const child = spawn(process.execPath, args, { cwd, env, stdio });
		let forwardedSignal = null;
		const handlers = new Map();
		for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
			const handler = () => {
				forwardedSignal ??= signal;
				try {
					child.kill(signal);
				} catch {
					// The child may already have exited.
				}
			};
			handlers.set(signal, handler);
			process.on(signal, handler);
		}
		const cleanup = () => {
			for (const [signal, handler] of handlers) process.off(signal, handler);
		};
		child.once("error", (error) => {
			cleanup();
			reject(error);
		});
		child.once("close", (code, signal) => {
			cleanup();
			resolve({ code, signal, forwardedSignal });
		});
	});
}

export async function main(argv = process.argv.slice(2)) {
	const repoRoot = process.cwd();
	const plan = planTestRun({ args: argv, repoRoot });
	let tempDir = null;
	let result;
	try {
		const written = writeGroupEntries(plan);
		tempDir = written.tempDir;
		const nodeArgs = buildNodeTestArgs({ groupEntryPaths: written.entryPaths, isolatedPaths: plan.isolated });
		result = await runNodeTest(nodeArgs, { cwd: repoRoot });
	} finally {
		if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
	}
	if (result.forwardedSignal) {
		// Restore the original signal-termination semantics after cleanup.
		process.kill(process.pid, result.forwardedSignal);
		return;
	}
	if (result.signal) {
		process.kill(process.pid, result.signal);
		return;
	}
	process.exitCode = result.code ?? 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
	main().catch((error) => {
		console.error(`run-subagent-tests: ${error instanceof Error ? error.message : String(error)}`);
		process.exitCode = 1;
	});
}
