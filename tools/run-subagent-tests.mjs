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
import { fileURLToPath, pathToFileURL } from "node:url";

import {
	MAX_SHADOW_CAPTURE_BYTES,
	SHADOW_CAPTURE_FD_ENV,
	SHADOW_CAPTURE_KIND,
	SHADOW_CAPTURE_SCHEMA_VERSION,
} from "./shadow-reporter.mjs";

export const TEST_DIR = ".pi/extensions/subagent/test";
export const CONCURRENCY = 8;
export const SHADOW_REPORTER_PATH = fileURLToPath(new URL("./shadow-reporter.mjs", import.meta.url));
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

export function buildNodeTestArgs({
	groupEntryPaths = [],
	isolatedPaths = [],
	shadowCapture = false,
	shadowReporterPath = SHADOW_REPORTER_PATH,
}) {
	const paths = [...groupEntryPaths, ...isolatedPaths];
	if (paths.length === 0) throw new Error("no test files to execute");
	const reporterArgs = [];
	if (shadowCapture) {
		if (typeof shadowReporterPath !== "string" || shadowReporterPath.length === 0) {
			throw new Error("shadow reporter path must be a non-empty path");
		}
		// Keep the default spec reporter on stdout and add the capture reporter
		// only for opt-in shadow runs. The capture reporter writes directly to
		// the launcher's private inherited pipe, not to a destination file.
		reporterArgs.push(
			"--test-reporter=spec",
			"--test-reporter-destination=stdout",
			`--test-reporter=${shadowReporterPath}`,
			"--test-reporter-destination=stdout",
		);
	}
	return ["--test", `--test-concurrency=${CONCURRENCY}`, ...reporterArgs, ...paths];
}

function writeGroupEntries(plan) {
	if (plan.grouped.length === 0) {
		return { tempDir: null, entryPaths: [] };
	}
	const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "subagent-test-groups-"));
	fs.chmodSync(tempDir, 0o700);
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

// The only opt-in shadow side channel is an inherited socket/pipe descriptor.
// Untrusted environment values can neither name a file to write nor point at
// regular files/stdout/stderr; anything else is ignored and the regular run is
// unchanged.
export function resolveShadowCaptureFd(env = process.env) {
	const raw = env && typeof env === "object" ? env[SHADOW_CAPTURE_FD_ENV] : undefined;
	if (typeof raw !== "string" || !/^(?:[3-9]|[12][0-9]|3[0-2])$/.test(raw)) return null;
	const fd = Number(raw);
	try {
		const stat = fs.fstatSync(fd);
		if (!stat.isSocket() && !stat.isFIFO()) return null;
	} catch {
		return null;
	}
	return fd;
}

function captureRelativePath(absPath, repoRoot) {
	const rel = path.relative(repoRoot, absPath);
	const posix = rel.split(path.sep).join("/");
	if (!posix || posix === "." || posix === ".." || posix.startsWith("../") || path.isAbsolute(rel)) {
		return path.posix.basename(absPath.split(path.sep).join("/"));
	}
	return posix;
}

function summaryCounts(record) {
	const source = record && typeof record.counts === "object" && record.counts ? record.counts : null;
	const required = ["tests", "passed", "failed", "cancelled", "skipped", "todo"];
	if (
		!source ||
		required.some((field) => !Number.isInteger(source[field]) || source[field] < 0)
	) {
		return { counts: null, countsStatus: "unknown", issue: "malformed-summary-counts" };
	}
	const counts = {
		tests: source.tests,
		pass: source.passed,
		fail: source.failed,
		cancelled: source.cancelled,
		skipped: source.skipped,
		todo: source.todo,
		suites: Number.isInteger(source.suites) && source.suites >= 0 ? source.suites : null,
	};
	const categorized = counts.pass + counts.fail + counts.cancelled + counts.skipped + counts.todo;
	if (counts.tests !== categorized) {
		return { counts: null, countsStatus: "unknown", issue: "malformed-summary-counts" };
	}
	// Cross-validate the reporter's success flag against its own counts so a
	// forged or corrupted per-file/group record cannot claim pass with failures
	// (or fail with no failure/cancellation) while aggregate totals still match.
	const expectedSuccess = counts.fail === 0 && counts.cancelled === 0;
	if (record.success !== expectedSuccess) {
		return { counts: null, countsStatus: "unknown", issue: "inconsistent-summary-outcome" };
	}
	return { counts, countsStatus: "complete" };
}

function capturePlanShape(plan, repoRoot) {
	return {
		grouped: plan.grouped.map((group) => ({
			name: group.name,
			files: group.files.map((file) => captureRelativePath(file, repoRoot)),
		})),
		isolated: plan.isolated.map((file) => captureRelativePath(file, repoRoot)),
		inputCount: plan.inputCount,
	};
}

function minimalCapture(status, reason, plan = null) {
	return {
		schemaVersion: SHADOW_CAPTURE_SCHEMA_VERSION,
		kind: SHADOW_CAPTURE_KIND,
		status,
		plan,
		results: null,
		issues: reason ? [{ kind: reason }] : [],
	};
}

// Map node:test test:summary records to the launcher plan's actual grouped and
// isolated files. Unknown/missing/malformed summaries fail closed to
// incomplete/unavailable/malformed instead of guessing or zero-filling.
export function buildShadowLauncherCapture({
	plan,
	entryPaths = [],
	isolatedPaths = [],
	repoRoot = process.cwd(),
	rawText = "",
	readIssue = null,
}) {
	if (!plan || !Array.isArray(plan.grouped) || !Array.isArray(plan.isolated)) {
		return minimalCapture("malformed", "invalid-launcher-plan");
	}
	if (entryPaths.length !== plan.grouped.length) {
		return minimalCapture("malformed", "group-entry-map-mismatch");
	}
	if (isolatedPaths.length !== plan.isolated.length) {
		return minimalCapture("malformed", "isolated-entry-map-mismatch");
	}
	const planShape = capturePlanShape(plan, repoRoot);
	if (readIssue) return minimalCapture("unavailable", readIssue, planShape);
	if (typeof rawText !== "string") return minimalCapture("malformed", "invalid-summary-stream", planShape);
	const lines = rawText.split(/\r?\n/).filter((line) => line.trim().length > 0);
	if (lines.length === 0) return minimalCapture("unavailable", "test-summary-events-unavailable", planShape);
	const issues = [];
	const records = [];
	for (const line of lines) {
		if (Buffer.byteLength(line, "utf8") > MAX_SHADOW_CAPTURE_BYTES) {
			return minimalCapture("malformed", "summary-record-too-large");
		}
		let record;
		try {
			record = JSON.parse(line);
		} catch {
			return minimalCapture("malformed", "malformed-summary-line", planShape);
		}
		if (
			!record ||
			typeof record !== "object" ||
			Array.isArray(record) ||
			!(record.file === null || typeof record.file === "string") ||
			typeof record.success !== "boolean" ||
			!record.counts ||
			typeof record.counts !== "object"
		) {
			return minimalCapture("malformed", "malformed-summary-record", planShape);
		}
		records.push(record);
	}
	if (records.length === 0) return minimalCapture("unavailable", "test-summary-events-unavailable", planShape);

	const expected = new Map();
	const keysFor = (absPath) => {
		const keys = new Set([path.resolve(absPath)]);
		try {
			keys.add(fs.realpathSync(absPath));
		} catch {
			// The entry may have been removed already; resolved path still matches.
		}
		return keys;
	};
	plan.grouped.forEach((group, index) => {
		const descriptor = { kind: "group", name: group.name, key: `group:${group.name}` };
		for (const key of keysFor(entryPaths[index])) expected.set(key, descriptor);
	});
	plan.isolated.forEach((file) => {
		const rel = captureRelativePath(file, repoRoot);
		const descriptor = { kind: "isolated", file: rel, key: `isolated:${rel}` };
		for (const key of keysFor(file)) expected.set(key, descriptor);
	});

	const seen = new Set();
	const results = [];
	let sawFileSummary = false;
	for (const record of records) {
		if (record.file === null) continue;
		if (record.file.length === 0) {
			issues.push({ kind: "empty-summary-file" });
			continue;
		}
		sawFileSummary = true;
		let absFile = path.resolve(record.file);
		let descriptor = expected.get(absFile);
		if (!descriptor) {
			try {
				const real = fs.realpathSync(absFile);
				absFile = real;
				descriptor = expected.get(real);
			} catch {
				descriptor = undefined;
			}
		}
		if (!descriptor) {
			issues.push({ kind: "unmapped-summary-file" });
			continue;
		}
		if (seen.has(descriptor.key)) {
			issues.push({ kind: "duplicate-summary-file" });
			continue;
		}
		seen.add(descriptor.key);
		const normalized = summaryCounts(record);
		if (normalized.countsStatus !== "complete") {
			issues.push({ kind: normalized.issue ?? "malformed-summary-counts" });
		}
		const passed = normalized.countsStatus === "complete" && normalized.counts.fail === 0 && normalized.counts.cancelled === 0;
		const resultBase =
			descriptor.kind === "group"
				? { kind: "group", name: descriptor.name }
				: { kind: "isolated", file: descriptor.file };
		results.push({
			...resultBase,
			status: normalized.countsStatus === "complete" ? (passed ? "passed" : "failed") : "unknown",
			execution: "executed",
			outcome: normalized.countsStatus === "complete" ? (passed ? "pass" : "fail") : "unknown",
			countsStatus: normalized.countsStatus,
			counts: normalized.counts,
			outputTruncated: false,
		});
	}
	if (!sawFileSummary) issues.push({ kind: "missing-file-summary" });
	let missing = 0;
	for (const descriptor of expected.values()) {
		if (!seen.has(descriptor.key)) missing += 1;
	}
	if (missing > 0) issues.push({ kind: "missing-summary-entry", count: missing });
	if (issues.length > 0) {
		const malformed = issues.some(
			(issue) => issue.kind !== "missing-summary-entry" && issue.kind !== "malformed-summary-counts",
		);
		if (malformed) return minimalCapture("malformed", issues[0].kind, planShape);
		if (issues.some((issue) => issue.kind === "malformed-summary-counts")) {
			return {
				schemaVersion: SHADOW_CAPTURE_SCHEMA_VERSION,
				kind: SHADOW_CAPTURE_KIND,
				status: "malformed",
				plan: planShape,
				results: null,
				issues,
			};
		}
		return {
			schemaVersion: SHADOW_CAPTURE_SCHEMA_VERSION,
			kind: SHADOW_CAPTURE_KIND,
			status: "incomplete",
			plan: planShape,
			results,
			issues,
		};
	}
	const payload = {
		schemaVersion: SHADOW_CAPTURE_SCHEMA_VERSION,
		kind: SHADOW_CAPTURE_KIND,
		status: "complete",
		plan: planShape,
		results,
		issues: [],
	};
	if (Buffer.byteLength(JSON.stringify(payload), "utf8") > MAX_SHADOW_CAPTURE_BYTES) {
		return minimalCapture("unavailable", "capture-too-large");
	}
	return payload;
}

export async function writeShadowCapture(fd, payload) {
	if (!Number.isInteger(fd)) return false;
	let text;
	try {
		text = `${JSON.stringify(payload)}\n`;
	} catch {
		return false;
	}
	const buffer = Buffer.from(text, "utf8");
	if (buffer.length > MAX_SHADOW_CAPTURE_BYTES) return false;
	let offset = 0;
	const deadline = Date.now() + 2000;
	while (offset < buffer.length) {
		if (Date.now() > deadline) return false;
		const written = await new Promise((resolve) => {
			fs.write(fd, buffer, offset, buffer.length - offset, null, (err, count) => {
				if (err) {
					if (err.code === "EAGAIN" || err.code === "EWOULDBLOCK") {
						setTimeout(() => resolve({ retry: true }), 5);
						return;
					}
					resolve({ error: err });
					return;
				}
				resolve({ count });
			});
		});
		if (written.retry) continue;
		if (written.error) return false;
		if (!Number.isFinite(written.count) || written.count <= 0) return false;
		offset += written.count;
	}
	return true;
}

export function runNodeTest(
	args,
	{ cwd = process.cwd(), stdio = "inherit", captureShadow = false, gateCaptureFd = null } = {},
) {
	return new Promise((resolve, reject) => {
		const env = { ...process.env };
		// A launcher invoked from inside another `node --test` child inherits
		// NODE_TEST_CONTEXT, which makes a nested node:test run skip its files.
		delete env.NODE_TEST_CONTEXT;
		// Never forward the gate capture descriptor protocol into the test
		// runner or candidate test child processes. The reporter uses the fixed
		// private fd 3 socketpair mapped by this launcher instead.
		delete env[SHADOW_CAPTURE_FD_ENV];
		// The gate shell may export PI_HARNESS_ADAPTIVE=1, but default test
		// assertions pin legacy behavior. Isolate only the child copy so the
		// launcher's parent env is untouched and tests can still opt in by
		// setting the variable themselves; every other env var is preserved.
		delete env.PI_HARNESS_ADAPTIVE;
		let spawnStdio = stdio;
		if (captureShadow) {
			const stdioConfig = ["inherit", "inherit", "inherit", "pipe"];
			if (Number.isInteger(gateCaptureFd) && gateCaptureFd > 3) {
				while (stdioConfig.length <= gateCaptureFd) stdioConfig.push("ignore");
			}
			spawnStdio = stdioConfig;
		}
		const child = spawn(process.execPath, args, { cwd, env, stdio: spawnStdio });
		let readShadowCapture = null;
		if (captureShadow) {
			let rawText = "";
			let truncated = false;
			const stream = child.stdio[3];
			stream?.on("data", (chunk) => {
				if (truncated) return;
				const text = chunk.toString("utf8");
				if (Buffer.byteLength(rawText, "utf8") + Buffer.byteLength(text, "utf8") > MAX_SHADOW_CAPTURE_BYTES) {
					truncated = true;
					return;
				}
				rawText += text;
			});
			stream?.on("error", () => {});
			readShadowCapture = () => ({ rawText, truncated });
		}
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
			resolve({
				code,
				signal,
				forwardedSignal,
				...(readShadowCapture ? { shadowCapture: readShadowCapture() } : {}),
			});
		});
	});
}

export async function main(argv = process.argv.slice(2)) {
	const repoRoot = process.cwd();
	const plan = planTestRun({ args: argv, repoRoot });
	const captureFd = resolveShadowCaptureFd(process.env);
	let tempDir = null;
	let result;
	let capturePayload = null;
	try {
		const written = writeGroupEntries(plan);
		tempDir = written.tempDir;
		const nodeArgs = buildNodeTestArgs({
			groupEntryPaths: written.entryPaths,
			isolatedPaths: plan.isolated,
			shadowCapture: captureFd !== null,
		});
		result = await runNodeTest(nodeArgs, {
			cwd: repoRoot,
			captureShadow: captureFd !== null,
			gateCaptureFd: captureFd,
		});
		if (captureFd !== null) {
			const captured = result.shadowCapture ?? null;
			const readIssue = !captured
				? "capture-stream-unavailable"
				: captured.truncated
					? "capture-stream-too-large"
					: null;
			capturePayload = buildShadowLauncherCapture({
				plan,
				entryPaths: written.entryPaths,
				isolatedPaths: plan.isolated,
				repoRoot,
				rawText: captured && !readIssue ? captured.rawText : "",
				readIssue,
			});
			await writeShadowCapture(captureFd, capturePayload);
		}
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
