#!/usr/bin/env node
/**
 * Reproducible local profiling harness for #25 (Git work per complete turn).
 *
 * Drives the real git-checkpoint extension (`turn_start`) and the real
 * orchestrator delegation runtime (`tool_call`/`tool_result` for a mutating
 * bash command and a reviewer `subagent` call) against disposable repositories
 * with 100 and 10,000 tracked files. A PATH shim around the real `git` binary
 * records every invocation at the Git boundary with owner and command, while
 * wall time is recorded around each hook.
 *
 * Usage:
 *   node tools/profile-git-turn-overhead.mjs --module .pi/extensions/git-checkpoint.ts \
 *     --state baseline --samples 20 --out /tmp/git-profile.json
 *   node tools/profile-git-turn-overhead.mjs \
 *     --baseline-module HEAD:.pi/extensions/git-checkpoint.ts \
 *     --candidate-module .pi/extensions/git-checkpoint.ts \
 *     --samples 20 --out /tmp/git-profile-paired.json
 *
 * The baseline module can be any file path or a `git-rev:path` spec resolved
 * with `git show`. Per-sample fixtures are reset before every sample; warm-up
 * runs are excluded; paired samples alternate baseline/candidate order.
 * Timings are host-dependent and must not gate CI.
 */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { chmod, cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { createFakeHost } from "../.pi/extensions/subagent/test/fake-pi.ts";
import orchestratorExtension from "../.pi/extensions/orchestrator/index.ts";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_SIZES = [100, 10000];
const DEFAULT_CASES = ["clean", "duplicate", "dirty"];
const FIXED_GIT_DATE = "2026-01-01T00:00:00 +0000";

function parseArgs(argv) {
	const options = {
		samples: 20,
		warmup: 1,
		sizes: DEFAULT_SIZES,
		cases: DEFAULT_CASES,
		module: null,
		state: "candidate",
		baselineModule: null,
		candidateModule: null,
		out: null,
		keepFixtures: false,
		verbose: false,
		verify: true,
	};
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		const next = () => {
			const value = argv[++i];
			if (value === undefined) throw new Error(`Missing value for ${arg}`);
			return value;
		};
		switch (arg) {
			case "--help":
			case "-h":
				options.help = true;
				break;
			case "--samples":
				options.samples = Number.parseInt(next(), 10);
				break;
			case "--warmup":
				options.warmup = Number.parseInt(next(), 10);
				break;
			case "--sizes":
				options.sizes = next().split(",").map((s) => Number.parseInt(s, 10));
				break;
			case "--cases":
				options.cases = next().split(",").map((s) => s.trim()).filter(Boolean);
				break;
			case "--module":
				options.module = next();
				break;
			case "--state":
				options.state = next();
				break;
			case "--baseline-module":
				options.baselineModule = next();
				break;
			case "--candidate-module":
				options.candidateModule = next();
				break;
			case "--out":
				options.out = next();
				break;
			case "--keep-fixtures":
				options.keepFixtures = true;
				break;
			case "--verbose":
				options.verbose = true;
				break;
			case "--no-verify":
				options.verify = false;
				break;
			default:
				throw new Error(`Unknown argument: ${arg}`);
		}
	}
	for (const [name, value] of [
		["--samples", options.samples],
		["--warmup", options.warmup],
	]) {
		if (!Number.isInteger(value) || value < 0) throw new Error(`${name} must be a non-negative integer`);
	}
	if (options.samples < 1) throw new Error("--samples must be at least 1");
	for (const size of options.sizes) {
		if (!Number.isInteger(size) || size < 4) throw new Error(`Invalid fixture size: ${size}`);
	}
	for (const caseName of options.cases) {
		if (!["clean", "duplicate", "dirty"].includes(caseName)) throw new Error(`Invalid case: ${caseName}`);
	}
	const paired = Boolean(options.baselineModule && options.candidateModule);
	if ((options.baselineModule && !options.candidateModule) || (!options.baselineModule && options.candidateModule)) {
		throw new Error("Provide both --baseline-module and --candidate-module, or only --module");
	}
	if (!paired && !options.module) options.module = ".pi/extensions/git-checkpoint.ts";
	return options;
}

function printHelp() {
	console.log(`Usage:
  node tools/profile-git-turn-overhead.mjs --module <file|rev:path> [options]
  node tools/profile-git-turn-overhead.mjs --baseline-module <file|rev:path> --candidate-module <file|rev:path> [options]

Options:
  --samples <n>        Paired or single samples per size/case (default 20)
  --warmup <n>         Excluded warm-up samples per state/size/case (default 1)
  --sizes <list>       Comma-separated tracked-file counts (default 100,10000)
  --cases <list>       clean,duplicate,dirty (default all three)
  --module <spec>      Single git-checkpoint module to profile
  --state <label>      State label for single mode (default candidate)
  --baseline-module <spec>   Baseline module for paired mode (file or git rev:path)
  --candidate-module <spec>  Candidate module for paired mode
  --out <file>         Write full JSON evidence (samples, traces, summary)
  --verbose            Print per-command timing tables too
  --no-verify          Skip paired semantic parity checks
  --keep-fixtures      Keep disposable repos (printed in JSON metadata)`);
}

function sha256Text(text) {
	return createHash("sha256").update(text).digest("hex");
}

function gitRealPath() {
	try {
		return execFileSync("which", ["git"], { encoding: "utf8" }).trim();
	} catch {
		return "/usr/bin/git";
	}
}

const REAL_GIT = gitRealPath();

function gitSync(cwd, args, options = {}) {
	return execFileSync(REAL_GIT, args, {
		cwd,
		encoding: "utf8",
		maxBuffer: 64 * 1024 * 1024,
		...options,
	});
}

async function resolveModuleSpec(spec, tempDir, index) {
	if (!spec.includes(":") || existsSync(path.resolve(spec))) {
		const abs = path.resolve(REPO_ROOT, spec);
		const text = await readFile(abs, "utf8");
		return {
			path: abs,
			identity: spec,
			revision: null,
			sha256: sha256Text(text),
		};
	}
	const sep = spec.indexOf(":");
	const rev = spec.slice(0, sep);
	const rel = spec.slice(sep + 1);
	const text = gitSync(REPO_ROOT, ["show", `${rev}:${rel}`]);
	const filePath = path.join(tempDir, `checkpoint-module-${index}-${path.basename(rel)}`);
	await writeFile(filePath, text);
	return {
		path: filePath,
		identity: spec,
		revision: rev,
		sha256: sha256Text(text),
	};
}

async function importModule(entry, instanceTag) {
	const url = `${pathToFileURL(entry.path).href}?profile=${instanceTag}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
	const mod = await import(url);
	if (typeof mod.default !== "function" || !mod.__test__?.captureShadowSnapshot) {
		throw new Error(`Module ${entry.identity} does not export the git-checkpoint extension surface`);
	}
	return mod;
}

function contentFor(tag, index) {
	return `${tag}-${String(index).padStart(6, "0")}-${"x".repeat(24)}\n`;
}

function fixtureFilePaths(size) {
	const sourceCount = size - 1; // plus .gitignore = exactly `size` tracked files
	const dirCount = Math.max(1, Math.min(100, Math.round(Math.sqrt(sourceCount))));
	const paths = [];
	for (let i = 0; i < sourceCount; i++) {
		const dir = `src/d${String(i % dirCount).padStart(3, "0")}`;
		const file = `f${String(Math.floor(i / dirCount)).padStart(5, "0")}.ts`;
		paths.push(`${dir}/${file}`);
	}
	return paths;
}

function isWithin(parentReal, candidateReal) {
	const relative = path.relative(parentReal, candidateReal);
	return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

/**
 * Verify the repository Git resolves for this fixture is contained inside the
 * disposable fixture directory before any destructive or mutating command.
 * `GIT_*` is sanitized before fixtures exist, and this check is defense in depth
 * against an ambient Git redirect (top-level, gitdir or index outside the fixture).
 */
async function assertFixtureContainment(repo, label, { requireIndex = true } = {}) {
	const repoReal = await realpath(repo);
	let output;
	try {
		output = gitSync(repo, ["rev-parse", "--show-toplevel", "--absolute-git-dir", "--git-path", "index"]);
	} catch (error) {
		throw new Error(`Refusing ${label}: cannot resolve fixture Git paths in ${repoReal}: ${error.message}`);
	}
	const lines = output.trimEnd().split(/\r?\n/);
	if (lines.length !== 3) {
		throw new Error(`Refusing ${label}: expected top-level, gitdir and index from rev-parse in ${repoReal}`);
	}
	const [topLevelRaw, gitDirRaw, indexRaw] = lines;
	const topLevelReal = await realpath(topLevelRaw);
	if (topLevelReal !== repoReal) {
		throw new Error(`Refusing ${label}: fixture top-level ${topLevelReal} is outside disposable fixture ${repoReal}`);
	}
	const gitDirReal = await realpath(gitDirRaw);
	if (!isWithin(repoReal, gitDirReal)) {
		throw new Error(`Refusing ${label}: gitdir ${gitDirReal} is outside disposable fixture ${repoReal}`);
	}
	const indexPath = path.isAbsolute(indexRaw) ? indexRaw : path.resolve(repo, indexRaw);
	let indexReal;
	try {
		indexReal = await realpath(indexPath);
	} catch (error) {
		if (requireIndex) {
			throw new Error(`Refusing ${label}: cannot resolve fixture index ${indexPath}: ${error.message}`);
		}
		const parentReal = await realpath(path.dirname(indexPath));
		indexReal = path.join(parentReal, path.basename(indexPath));
	}
	if (!isWithin(repoReal, indexReal)) {
		throw new Error(`Refusing ${label}: index ${indexReal} is outside disposable fixture ${repoReal}`);
	}
	return { topLevelReal, gitDirReal, indexReal };
}

async function createFixture(root, size) {
	const repo = path.join(root, `fixture-${size}`);
	await mkdir(repo, { recursive: false });
	gitSync(repo, ["init", "-q", "-b", "main"]);
	await assertFixtureContainment(repo, "fixture initialization", { requireIndex: false });
	gitSync(repo, ["config", "user.email", "profile@example.com"]);
	gitSync(repo, ["config", "user.name", "Profile Harness"]);
	await writeFile(path.join(repo, ".gitignore"), "ignored.log\n");
	const paths = fixtureFilePaths(size);
	const dirs = new Set(paths.map((p) => path.dirname(p)));
	for (const dir of dirs) await mkdir(path.join(repo, dir), { recursive: true });
	for (let i = 0; i < paths.length; i++) {
		await writeFile(path.join(repo, paths[i]), contentFor("base", i));
	}
	gitSync(repo, ["add", "-A"]);
	gitSync(repo, ["commit", "-q", "-m", "fixture base"]);
	const baseSha = gitSync(repo, ["rev-parse", "HEAD"]).trim();
	const baseTree = gitSync(repo, ["rev-parse", "HEAD^{tree}"]).trim();
	const trackedCount = gitSync(repo, ["ls-files"]).trim().split("\n").filter(Boolean).length;
	return { size, repo, paths, baseSha, baseTree, trackedCount };
}

async function resetFixture(fixture) {
	await assertFixtureContainment(fixture.repo, "fixture reset --hard/clean");
	gitSync(fixture.repo, ["reset", "--hard", "--quiet", fixture.baseSha]);
	gitSync(fixture.repo, ["clean", "-ffdxq"]);
}

async function applyDirtyFixture(fixture) {
	await assertFixtureContainment(fixture.repo, "dirty fixture mutation");
	const { repo, paths } = fixture;
	// Unstaged same-size edit.
	await writeFile(path.join(repo, paths[0]), contentFor("edit", 0));
	// Staged same-size edit.
	await writeFile(path.join(repo, paths[1]), contentFor("edit", 1));
	gitSync(repo, ["add", "--", paths[1]]);
	// Unstaged deletion.
	await rm(path.join(repo, paths[2]));
	// Staged new file.
	await writeFile(path.join(repo, "staged-new.ts"), contentFor("new", 0));
	gitSync(repo, ["add", "--", "staged-new.ts"]);
	// Untracked non-ignored and ignored files.
	await writeFile(path.join(repo, "untracked.ts"), contentFor("unt", 0));
	await writeFile(path.join(repo, "ignored.log"), "ignored\n");
}

async function createGitShim(root) {
	const shimDir = path.join(root, "bin");
	await mkdir(shimDir, { recursive: true });
	const shimPath = path.join(shimDir, "git");
	const script = `#!/bin/sh
START=$(date +%s%N)
"${REAL_GIT}" "$@"
STATUS=$?
END=$(date +%s%N)
{
	printf '%s\\t%s\\t%s\\t%s\\t' "$START" "$END" "\${PROFILE_OWNER:-unowned}" "$PWD"
	for arg in "$@"; do printf '%s\\037' "$arg"; done
	printf '\\n'
} >> "$PROFILE_TRACE_FILE"
exit $STATUS
`;
	await writeFile(shimPath, script);
	await chmod(shimPath, 0o755);
	return { shimDir, shimPath };
}

function parseTrace(raw) {
	const commands = [];
	for (const line of raw.split("\n")) {
		if (!line) continue;
		const fields = line.split("\t");
		if (fields.length < 5) continue;
		const startNs = Number(fields[0]);
		const endNs = Number(fields[1]);
		const owner = fields[2];
		const cwd = fields[3];
		const argsRaw = fields.slice(4).join("\t");
		const args = argsRaw.split("\x1f").filter((arg, idx, arr) => !(idx === arr.length - 1 && arg === ""));
		commands.push({
			owner,
			cwd,
			args,
			command: args.join(" "),
			startNs,
			endNs,
			durationMs: (endNs - startNs) / 1e6,
		});
	}
	return commands;
}

function readHostLoad() {
	try {
		const raw = readFileSync("/proc/loadavg", "utf8").trim();
		const [one, five, fifteen, procs] = raw.split(/\s+/);
		return { raw, one: Number(one), five: Number(five), fifteen: Number(fifteen), procs };
	} catch {
		const [one, five, fifteen] = os.loadavg();
		return { raw: `${one} ${five} ${fifteen}`, one, five, fifteen, procs: "" };
	}
}

function percentile(sortedValues, p) {
	if (sortedValues.length === 0) return null;
	const index = Math.min(sortedValues.length - 1, Math.max(0, Math.ceil(p * sortedValues.length) - 1));
	return sortedValues[index];
}

function round(value, digits = 2) {
	if (value === null || value === undefined || Number.isNaN(value)) return null;
	const factor = 10 ** digits;
	return Math.round(value * factor) / factor;
}

function describeValues(values) {
	const clean = values.filter((v) => typeof v === "number" && Number.isFinite(v));
	if (clean.length === 0) return { n: 0, min: null, median: null, p95: null, max: null };
	const sorted = [...clean].sort((a, b) => a - b);
	return {
		n: sorted.length,
		min: round(sorted[0]),
		median: round(percentile(sorted, 0.5)),
		p95: round(percentile(sorted, 0.95)),
		max: round(sorted[sorted.length - 1]),
	};
}

function aggregateGroup(samples) {
	const failures = samples.filter((sample) => sample.error);
	const ok = samples.filter((sample) => !sample.error);
	const launches = ok.map((s) => s.commands.length);
	const totalMs = ok.map((s) => s.turnMs);
	const hookMs = ok.map((s) => s.hookMs);
	const captureMs = ok.map((s) => s.phases.checkpoint);
	const byOwner = new Map();
	const byCommand = new Map();
	for (const sample of ok) {
		for (const cmd of sample.commands) {
			const owner = cmd.owner;
			if (!byOwner.has(owner)) byOwner.set(owner, { owner, count: 0, ms: [] });
			const ownerEntry = byOwner.get(owner);
			ownerEntry.count += 1;
			ownerEntry.ms.push(cmd.durationMs);
			const key = `${owner}\t${cmd.command}`;
			if (!byCommand.has(key)) byCommand.set(key, { owner, command: cmd.command, count: 0, ms: [] });
			const commandEntry = byCommand.get(key);
			commandEntry.count += 1;
			commandEntry.ms.push(cmd.durationMs);
		}
	}
	const ownerRows = [...byOwner.values()]
		.map((entry) => ({
			owner: entry.owner,
			count: entry.count / ok.length,
			commandMs: describeValues(entry.ms),
		}))
		.sort((a, b) => b.count - a.count || a.owner.localeCompare(b.owner));
	const commandRows = [...byCommand.values()]
		.map((entry) => ({
			owner: entry.owner,
			command: entry.command,
			count: entry.count / ok.length,
			commandMs: describeValues(entry.ms),
		}))
		.sort((a, b) => b.count - a.count || a.owner.localeCompare(b.owner) || a.command.localeCompare(b.command));
	return {
		sampleCount: samples.length,
		failedCount: failures.length,
		launches: describeValues(launches),
		turnMs: describeValues(totalMs),
		hookMs: describeValues(hookMs),
		captureMs: describeValues(captureMs),
		owners: ownerRows,
		commands: commandRows,
		errors: failures.map((sample) => ({
			index: sample.sampleIndex,
			pairIndex: sample.pairIndex,
			error: sample.error,
		})),
	};
}

function summarize(results, options, metadata) {
	const groups = [];
	const groupKey = (r) => `${r.size}|${r.caseName}|${r.state}`;
	const map = new Map();
	for (const sample of results) {
		const key = groupKey(sample);
		if (!map.has(key)) map.set(key, []);
		map.get(key).push(sample);
	}
	for (const [key, samples] of map) {
		const [size, caseName, state] = key.split("|");
		groups.push({
			size: Number(size),
			case: caseName,
			state,
			...aggregateGroup(samples),
		});
	}
	groups.sort((a, b) => a.size - b.size || options.cases.indexOf(a.case) - options.cases.indexOf(b.case) || a.state.localeCompare(b.state));

	let paired = [];
	if (options.baselineModule && options.candidateModule) {
		const pairKeys = new Map();
		for (const sample of results) {
			const key = `${sample.size}|${sample.caseName}|${sample.pairIndex}`;
			if (!pairKeys.has(key)) pairKeys.set(key, {});
			pairKeys.get(key)[sample.state] = sample;
		}
		const bySizeCase = new Map();
		for (const pair of pairKeys.values()) {
			const base = pair.baseline;
			const cand = pair.candidate;
			if (!base || !cand || base.error || cand.error) continue;
			const key = `${base.size}|${base.caseName}`;
			if (!bySizeCase.has(key)) bySizeCase.set(key, []);
			bySizeCase.get(key).push({
				baseLaunches: base.commands.length,
				candLaunches: cand.commands.length,
				launchDelta: cand.commands.length - base.commands.length,
				baseTurnMs: base.turnMs,
				candTurnMs: cand.turnMs,
				turnDeltaMs: cand.turnMs - base.turnMs,
				baseCaptureMs: base.phases.checkpoint,
				candCaptureMs: cand.phases.checkpoint,
				captureDeltaMs: cand.phases.checkpoint - base.phases.checkpoint,
				baseHookMs: base.hookMs,
				candHookMs: cand.hookMs,
				hookDeltaMs: cand.hookMs - base.hookMs,
			});
		}
		paired = [...bySizeCase.entries()]
			.map(([key, entries]) => {
				const [size, caseName] = key.split("|");
				return {
					size: Number(size),
					case: caseName,
					pairs: entries.length,
					baseLaunches: entries.map((e) => e.baseLaunches),
					candLaunches: entries.map((e) => e.candLaunches),
					launchDelta: entries.map((e) => e.launchDelta),
					turnDeltaMs: describeValues(entries.map((e) => e.turnDeltaMs)),
					captureDeltaMs: describeValues(entries.map((e) => e.captureDeltaMs)),
					hookDeltaMs: describeValues(entries.map((e) => e.hookDeltaMs)),
				};
			})
			.sort((a, b) => a.size - b.size || options.cases.indexOf(a.case) - options.cases.indexOf(b.case));
	}
	return { metadata, groups, paired };
}

function printSummary(summary, options) {
	const { metadata, groups, paired } = summary;
	console.log(
		`revision=${metadata.revision} dirty=${metadata.dirty} git=${metadata.gitVersion} node=${metadata.nodeVersion} ` +
			`hostLoadStart="${metadata.hostLoadStart.raw}" hostLoadEnd="${metadata.hostLoadEnd.raw}"`,
	);
	if (metadata.baselineModule) {
		console.log(`baseline=${metadata.baselineModule.identity} sha256=${metadata.baselineModule.sha256.slice(0, 12)}`);
		console.log(`candidate=${metadata.candidateModule.identity} sha256=${metadata.candidateModule.sha256.slice(0, 12)}`);
	} else {
		console.log(`module=${metadata.module.identity} state=${options.state} sha256=${metadata.module.sha256.slice(0, 12)}`);
	}
	console.log("Per-group (launches=median, turn/hook/capture ms median|p95):");
	for (const group of groups) {
		const ownerCounts = group.owners.map((owner) => `${owner.owner}:${round(owner.count)}`).join(",");
		console.log(
			`  size=${group.size} case=${group.case} state=${group.state} n=${group.sampleCount} fail=${group.failedCount} ` +
				`launches=${group.launches.median} turn=${group.turnMs.median}|${group.turnMs.p95} ` +
				`hook=${group.hookMs.median}|${group.hookMs.p95} capture=${group.captureMs.median}|${group.captureMs.p95} ` +
				`owners=[${ownerCounts}]`,
		);
	}
	if (paired.length > 0) {
		console.log("Paired deltas (candidate - baseline; launches delta per pair):");
		for (const row of paired) {
			const deltas = [...new Set(row.launchDelta)];
			console.log(
				`  size=${row.size} case=${row.case} pairs=${row.pairs} launchDelta=[${deltas.join(",")}] ` +
					`turnDelta=${row.turnDeltaMs.median}|${row.turnDeltaMs.p95} ` +
					`hookDelta=${row.hookDeltaMs.median}|${row.hookDeltaMs.p95} ` +
					`captureDelta=${row.captureDeltaMs.median}|${row.captureDeltaMs.p95}`,
			);
		}
	}
	if (options.verbose) {
		console.log("Per-command (median count/sample, median|p95 ms):");
		for (const group of groups) {
			console.log(`  size=${group.size} case=${group.case} state=${group.state}`);
			for (const row of group.commands) {
				console.log(
					`    ${row.owner} :: ${row.command} :: count=${round(row.count)} ms=${row.commandMs.median}|${row.commandMs.p95}`,
				);
			}
		}
	}
}

async function runOneSample({ fixture, caseName, state, moduleMod, options, root, shim, traceRoot, sampleIndex, pairIndex }) {
	const envSnapshot = { ...process.env };
	const sampleTraceFile = path.join(traceRoot, `${state}-${fixture.size}-${caseName}-${sampleIndex}.tsv`);
	await writeFile(sampleTraceFile, "");
	const sample = {
		size: fixture.size,
		caseName,
		state,
		sampleIndex,
		pairIndex,
		loadavg: readHostLoad(),
		phases: {},
		turnMs: 0,
		hookMs: 0,
		commands: [],
		notifications: [],
		reviewBlocked: false,
		error: null,
	};
	const originalPath = process.env.PATH;
	let turnStart = null;
	let turnEnd = null;
	try {
		await resetFixture(fixture);
		if (caseName === "dirty") await applyDirtyFixture(fixture);

		const host = createFakeHost({
			sessionId: `profile-${state}-${fixture.size}-${caseName}-${sampleIndex}`,
			cwd: fixture.repo,
			trusted: true,
			hasUI: false,
			model: { provider: "profile-example", id: "profile-model" },
			branch: [],
		});
		moduleMod.default(host.pi);
		orchestratorExtension(host.pi, { role: "parent" });

		await host.fire("session_start", {});
		await host.fire("input", { text: "Implement the feature", source: "interactive" });
		await host.fire("before_agent_start", {
			type: "before_agent_start",
			messageType: "user",
			prompt: "Implement the feature",
			systemPrompt: "profile system prompt",
			systemPromptOptions: { sections: {} },
		});

		if (caseName === "duplicate") {
			// Prime the ring with one unmeasured clean baseline so the measured
			// turn traverses the unchanged duplicate path.
			await host.fire("turn_start", { type: "turn_start", turnIndex: 0 });
		}

		process.env.PATH = `${shim.shimDir}:${originalPath}`;
		process.env.PROFILE_TRACE_FILE = sampleTraceFile;
		const phase = async (name, owner, fn) => {
			process.env.PROFILE_OWNER = owner;
			const start = performance.now();
			const value = await fn();
			const ms = performance.now() - start;
			sample.phases[name] = round(ms);
			return value;
		};

		turnStart = performance.now();
		await phase("checkpoint", "git-checkpoint.ts", () =>
			host.fire("turn_start", { type: "turn_start", turnIndex: caseName === "duplicate" ? 1 : 0 }),
		);
		const mutatedPath = fixture.paths[3] ?? fixture.paths[0];
		const bashInput = { command: `printf x >> ${mutatedPath}` };
		await phase("bashPre", "orchestrator/delegation-runtime.ts:bash-pre", () =>
			host.fire("tool_call", {
				toolName: "bash",
				toolCallId: "profile-bash-1",
				input: bashInput,
			}),
		);
		// Simulate the mutating bash command making one same-size tracked edit.
		const mutationStart = performance.now();
		await writeFile(path.join(fixture.repo, mutatedPath), contentFor("edit", 3));
		sample.phases.mutation = round(performance.now() - mutationStart);
		await phase("bashPost", "orchestrator/delegation-runtime.ts:bash-post", () =>
			host.fire("tool_result", {
				toolName: "bash",
				toolCallId: "profile-bash-1",
				input: bashInput,
				isError: false,
				content: [],
			}),
		);
		const reviewInput = { role: "reviewer", task: "review diff" };
		const reviewResult = await phase("review", "orchestrator/delegation-runtime.ts:review", () =>
			host.fire("tool_call", {
				toolName: "subagent",
				toolCallId: "profile-review-1",
				input: reviewInput,
			}),
		);
		sample.reviewBlocked = Boolean(reviewResult?.block);
		await phase("agentEnd", "no-git", () => host.fire("agent_end", {}));
		turnEnd = performance.now();

		process.env.PATH = originalPath;
		process.env.PROFILE_OWNER = "";
		sample.turnMs = round(turnEnd - turnStart);
		sample.hookMs = round(
			(sample.phases.checkpoint ?? 0) +
				(sample.phases.bashPre ?? 0) +
				(sample.phases.bashPost ?? 0) +
				(sample.phases.review ?? 0),
		);
		sample.notifications = host.notifications.map((note) => ({ message: note.message, type: note.type }));
		const traceRaw = await readFile(sampleTraceFile, "utf8");
		sample.commands = parseTrace(traceRaw).map((cmd) => ({
			owner: cmd.owner,
			cwd: path.relative(root, cmd.cwd) || ".",
			args: cmd.args,
			command: cmd.command,
			durationMs: round(cmd.durationMs, 3),
		}));
		for (const [owner, label] of [
			["git-checkpoint.ts", "checkpoint"],
			["orchestrator/delegation-runtime.ts:bash-pre", "bash pre-hook"],
			["orchestrator/delegation-runtime.ts:bash-post", "bash post-hook"],
			["orchestrator/delegation-runtime.ts:review", "review"],
		]) {
			if (!sample.commands.some((cmd) => cmd.owner === owner)) {
				throw new Error(`no Git launches observed for the ${label} hook`);
			}
		}
		const checkpointCommits = sample.commands.some(
			(cmd) => cmd.owner === "git-checkpoint.ts" && cmd.args.includes("commit-tree"),
		);
		if (caseName === "duplicate" && checkpointCommits) {
			throw new Error("duplicate turn created a new snapshot commit; duplicate path was not exercised");
		}
		if (caseName !== "duplicate" && !checkpointCommits) {
			throw new Error("checkpoint hook did not create a snapshot commit");
		}
		await host.fire("session_shutdown", { type: "session_shutdown" }).catch(() => {});
		if (host.notifications.length > 0) {
			throw new Error(`unexpected notifications: ${JSON.stringify(host.notifications)}`);
		}
		if (sample.reviewBlocked) {
			throw new Error("reviewer hook was blocked; review evidence path did not run");
		}
	} catch (error) {
		sample.error = error instanceof Error ? error.stack ?? error.message : String(error);
		if (turnStart !== null) sample.turnMs = round((turnEnd ?? performance.now()) - turnStart);
	} finally {
		process.env.PATH = originalPath;
		process.env.PROFILE_OWNER = "";
		for (const key of ["PROFILE_TRACE_FILE", "PROFILE_OWNER"]) {
			if (envSnapshot[key] === undefined) delete process.env[key];
			else process.env[key] = envSnapshot[key];
		}
		if (sample.error) {
			const raw = await readFile(sampleTraceFile, "utf8").catch(() => "");
			sample.commands = parseTrace(raw).map((cmd) => ({
				owner: cmd.owner,
				cwd: path.relative(root, cmd.cwd) || ".",
				args: cmd.args,
				command: cmd.command,
				durationMs: round(cmd.durationMs, 3),
			}));
		}
	}
	return sample;
}

async function verifySemanticParity({ baselineMod, candidateMod, root }) {
	const parityRoot = path.join(root, "parity");
	await mkdir(parityRoot, { recursive: true });
	await createFixture(parityRoot, 40);
	const template = path.join(parityRoot, "fixture-40");
	const report = { scenarios: [], mismatches: [] };
	const cloneRepo = async (name) => {
		const dir = path.join(parityRoot, `repo-${name}`);
		await cp(template, dir, { recursive: true });
		return dir;
	};
	const captureWith = (mod, cwd, label, options = {}) =>
		mod.__test__.captureShadowSnapshot({
			cwd,
			label,
			nextId: () => `cp-${label}`,
			...options,
		});
	const fileState = async (repoDir, relPaths) => {
		const hashes = {};
		for (const rel of relPaths) {
			try {
				hashes[rel] = sha256Text(await readFile(path.join(repoDir, rel)));
			} catch {
				hashes[rel] = null;
			}
		}
		return hashes;
	};
	const indexHash = async (repoDir) => {
		const raw = gitSync(repoDir, ["rev-parse", "--git-path", "index"]).trim();
		const idx = path.isAbsolute(raw) ? raw : path.resolve(repoDir, raw);
		return existsSync(idx) ? sha256Text(await readFile(idx)) : null;
	};
	const recordScenario = (name, baseline, candidate, extra = {}) => {
		const strip = (value) => {
			const { state: _state, ...rest } = value;
			return rest;
		};
		const normalizedBaseline = JSON.stringify(strip(baseline));
		const normalizedCandidate = JSON.stringify(strip(candidate));
		const match = normalizedBaseline === normalizedCandidate;
		report.scenarios.push({ name, match, baseline: strip(baseline), candidate: strip(candidate), ...extra });
		if (!match) report.mismatches.push({ name, baseline: strip(baseline), candidate: strip(candidate), ...extra });
	};

	// Clean baseline create + duplicate + restore.
	{
		const states = [];
		for (const [state, mod] of [
			["baseline", baselineMod],
			["candidate", candidateMod],
		]) {
			const dir = await cloneRepo(`clean-${state}`);
			const paths = fixtureFilePaths(40);
			const head = gitSync(dir, ["rev-parse", "HEAD"]).trim();
			const headTree = gitSync(dir, ["rev-parse", "HEAD^{tree}"]).trim();
			const idxBefore = await indexHash(dir);
			const filesBefore = await fileState(dir, paths.slice(0, 4));
			const created = await captureWith(mod, dir, "clean");
			const idxAfterCreate = await indexHash(dir);
			const filesAfterCreate = await fileState(dir, paths.slice(0, 4));
			const primed = await captureWith(mod, dir, "clean-dup", {
				lastTreeSha: created.status === "created" ? created.checkpoint.treeSha : undefined,
				lastCheckpoint: created.status === "created" ? created.checkpoint : undefined,
			});
			await writeFile(path.join(dir, paths[0]), contentFor("edit", 0));
			const restored =
				created.status === "created"
					? await mod.__test__.restoreSnapshot(dir, created.checkpoint.sha)
					: { ok: false };
			states.push({
				state,
				createdStatus: created.status,
				treeSha: created.status === "created" ? created.checkpoint.treeSha : null,
				headTree,
				head,
				parent: created.status === "created" ? gitSync(dir, ["rev-parse", `${created.checkpoint.sha}^`]).trim() : null,
				indexUnchanged: idxBefore === idxAfterCreate,
				filesUnchanged: JSON.stringify(filesBefore) === JSON.stringify(filesAfterCreate),
				duplicateStatus: primed.status,
				duplicateSameId: primed.status === "duplicate" && created.status === "created" && primed.checkpoint.id === created.checkpoint.id,
				duplicateSameSha: primed.status === "duplicate" && created.status === "created" && primed.checkpoint.sha === created.checkpoint.sha,
				restoreOk: restored.ok,
				restoreFirstBytes: await readFile(path.join(dir, paths[0]), "utf8"),
				indexUnchangedAfterRestore: idxBefore === (await indexHash(dir)),
			});
		}
		recordScenario("clean-create-duplicate-restore", states[0], states[1]);
	}

	// Mixed dirty (staged, unstaged, deletion, untracked, ignored, same-size).
	{
		const states = [];
		for (const [state, mod] of [
			["baseline", baselineMod],
			["candidate", candidateMod],
		]) {
			const dir = await cloneRepo(`dirty-${state}`);
			const paths = fixtureFilePaths(40);
			await writeFile(path.join(dir, paths[0]), contentFor("edit", 0));
			await writeFile(path.join(dir, paths[1]), contentFor("edit", 1));
			gitSync(dir, ["add", "--", paths[1]]);
			await rm(path.join(dir, paths[2]));
			await writeFile(path.join(dir, "staged-new.ts"), contentFor("new", 0));
			gitSync(dir, ["add", "--", "staged-new.ts"]);
			await writeFile(path.join(dir, "untracked.ts"), contentFor("unt", 0));
			await writeFile(path.join(dir, "ignored.log"), "ignored\n");
			const head = gitSync(dir, ["rev-parse", "HEAD"]).trim();
			const idxBefore = await indexHash(dir);
			const trackedBefore = gitSync(dir, ["ls-tree", "-r", "--name-only", "HEAD"]).trim().split("\n");
			const filesBefore = await fileState(dir, paths.slice(0, 4));
			const captured = await captureWith(mod, dir, "dirty");
			const idxAfterCapture = await indexHash(dir);
			const filesAfterCapture = await fileState(dir, paths.slice(0, 4));
			const treeFiles =
				captured.status === "created"
					? gitSync(dir, ["ls-tree", "-r", "--name-only", captured.checkpoint.sha]).trim().split("\n").sort()
					: [];
			const parent =
				captured.status === "created" ? gitSync(dir, ["rev-parse", `${captured.checkpoint.sha}^`]).trim() : null;
			const restored =
				captured.status === "created" ? await mod.__test__.restoreSnapshot(dir, captured.checkpoint.sha) : { ok: false };
			const restoredState = {
				files: await fileState(dir, [...paths.slice(0, 4), "untracked.ts", "ignored.log", "staged-new.ts"]),
				indexUnchanged: idxBefore === (await indexHash(dir)),
				headUnchanged: head === gitSync(dir, ["rev-parse", "HEAD"]).trim(),
				branch: gitSync(dir, ["branch", "--show-current"]).trim(),
			};
			states.push({
				state,
				capturedStatus: captured.status,
				treeSha: captured.status === "created" ? captured.checkpoint.treeSha : null,
				parent,
				head,
				indexUnchanged: idxBefore === idxAfterCapture,
				filesUnchanged: JSON.stringify(filesBefore) === JSON.stringify(filesAfterCapture),
				headUnchanged: head === gitSync(dir, ["rev-parse", "HEAD"]).trim(),
				trackedBefore,
				treeFiles,
				restoreOk: restored.ok,
				restoredState,
			});
		}
		recordScenario("mixed-dirty-capture-restore", states[0], states[1]);
	}

	// Linked worktree index selection.
	{
		const states = [];
		for (const [state, mod] of [
			["baseline", baselineMod],
			["candidate", candidateMod],
		]) {
			const dir = await cloneRepo(`linked-main-${state}`);
			const linked = path.join(parityRoot, `linked-wt-${state}`);
			gitSync(dir, ["worktree", "add", "-q", "-b", `linked-${state}`, linked]);
			const mainPaths = fixtureFilePaths(40);
			await writeFile(path.join(dir, mainPaths[0]), contentFor("edit", 0));
			await writeFile(path.join(linked, mainPaths[1]), contentFor("edit", 1));
			await writeFile(path.join(linked, "linked-only.ts"), contentFor("new", 1));
			const mainIdxRaw = gitSync(dir, ["rev-parse", "--git-path", "index"]).trim();
			const mainIdx = path.isAbsolute(mainIdxRaw) ? mainIdxRaw : path.resolve(dir, mainIdxRaw);
			const linkedIdxRaw = gitSync(linked, ["rev-parse", "--git-path", "index"]).trim();
			const linkedIdx = path.isAbsolute(linkedIdxRaw) ? linkedIdxRaw : path.resolve(linked, linkedIdxRaw);
			const mainIdxBefore = sha256Text(await readFile(mainIdx));
			const linkedIdxBefore = sha256Text(await readFile(linkedIdx));
			const captured = await captureWith(mod, linked, "linked");
			const treeFiles =
				captured.status === "created"
					? gitSync(linked, ["ls-tree", "-r", "--name-only", captured.checkpoint.sha]).trim().split("\n").sort()
					: [];
			states.push({
				state,
				capturedStatus: captured.status,
				treeSha: captured.status === "created" ? captured.checkpoint.treeSha : null,
				mainIdxUnchanged: mainIdxBefore === sha256Text(await readFile(mainIdx)),
				linkedIdxUnchanged: linkedIdxBefore === sha256Text(await readFile(linkedIdx)),
				linkedContent: captured.status === "created"
					? gitSync(linked, ["show", `${captured.checkpoint.sha}:${mainPaths[1]}`])
					: null,
				hasLinkedOnly: treeFiles.includes("linked-only.ts"),
				hasMainOnlyEdit: treeFiles.includes(mainPaths[0]),
			});
		}
		recordScenario("linked-worktree-index", states[0], states[1]);
	}

	// Branch switch and edits between observations + fresh review evidence.
	{
		const states = [];
		for (const [state, mod] of [
			["baseline", baselineMod],
			["candidate", candidateMod],
		]) {
			const dir = await cloneRepo(`branch-${state}`);
			const { collectGitReviewEvidence } = await import(
				pathToFileURL(path.join(REPO_ROOT, ".pi/extensions/orchestrator/delegation-runtime.ts")).href
			);
			const paths = fixtureFilePaths(40);
			await writeFile(path.join(dir, paths[0]), contentFor("edit", 0));
			const evidenceBefore = await collectGitReviewEvidence(dir);
			const cp1 = await captureWith(mod, dir, "before-switch");
			gitSync(dir, ["checkout", "-q", "-b", "other"]);
			await writeFile(path.join(dir, paths[1]), contentFor("edit", 1));
			gitSync(dir, ["add", "--", paths[1]]);
			gitSync(dir, ["commit", "-q", "-m", "branch edit"]);
			const head2 = gitSync(dir, ["rev-parse", "HEAD"]).trim();
			await writeFile(path.join(dir, paths[2]), contentFor("edit", 2));
			const evidenceAfter = await collectGitReviewEvidence(dir);
			const cp2 = await captureWith(mod, dir, "after-switch");
			states.push({
				state,
				cp1Tree: cp1.status === "created" ? cp1.checkpoint.treeSha : null,
				cp1Parent: cp1.status === "created" ? gitSync(dir, ["rev-parse", `${cp1.checkpoint.sha}^`]).trim() : null,
				head2,
				cp2Tree: cp2.status === "created" ? cp2.checkpoint.treeSha : null,
				cp2Parent: cp2.status === "created" ? gitSync(dir, ["rev-parse", `${cp2.checkpoint.sha}^`]).trim() : null,
				evidenceBefore: evidenceBefore.diffStat,
				evidenceAfter: evidenceAfter.diffStat,
				branch: gitSync(dir, ["branch", "--show-current"]).trim(),
			});
		}
		recordScenario("branch-switch-and-review-evidence", states[0], states[1]);
	}

	// Unborn HEAD and unresolved HEAD tree map to the same statuses.
	{
		const states = [];
		for (const [state, mod] of [
			["baseline", baselineMod],
			["candidate", candidateMod],
		]) {
			const unborn = path.join(parityRoot, `unborn-${state}`);
			await mkdir(unborn);
			gitSync(unborn, ["init", "-q", "-b", "main"]);
			const unbornRes = await captureWith(mod, unborn, "unborn");
			const unresolved = await cloneRepo(`unresolved-${state}`);
			const badTreeCommit = execFileSync(
				REAL_GIT,
				["hash-object", "-t", "commit", "-w", "--stdin"],
				{
					cwd: unresolved,
					encoding: "utf8",
					input: `tree ${"1".repeat(40)}\nauthor T <t@e> 0 +0000\ncommitter T <t@e> 0 +0000\n\nbad tree\n`,
				},
			).trim();
			gitSync(unresolved, ["update-ref", "--no-deref", "HEAD", badTreeCommit]);
			const unresolvedRes = await captureWith(mod, unresolved, "unresolved-tree");
			states.push({
				state,
				unbornStatus: unbornRes.status,
				unresolvedStatus: unresolvedRes.status,
			});
		}
		recordScenario("outside-unborn-unresolved-statuses", states[0], states[1]);
	}
	return report;
}

function metadataFor({ options, entries, loadedModules }) {
	const rev = gitSync(REPO_ROOT, ["rev-parse", "HEAD"]).trim();
	const dirty = gitSync(REPO_ROOT, ["status", "--porcelain"]).trim() !== "";
	return {
		revision: rev,
		dirty,
		gitVersion: gitSync(REPO_ROOT, ["--version"]).trim(),
		nodeVersion: process.version,
		platform: `${os.platform()} ${os.release()} ${os.arch()}`,
		cpuCount: os.availableParallelism?.() ?? os.cpus().length,
		invocation: `node ${path.relative(process.cwd(), fileURLToPath(import.meta.url))} ${process.argv.slice(2).join(" ")}`.trim(),
		hostLoadStart: readHostLoad(),
		hostLoadEnd: null,
		samples: options.samples,
		warmup: options.warmup,
		sizes: options.sizes,
		cases: options.cases,
		fixedGitDate: FIXED_GIT_DATE,
		module: entries.module ?? null,
		baselineModule: entries.baselineModule ?? null,
		candidateModule: entries.candidateModule ?? null,
		fixtureNotes:
			"Each fixture has exactly size tracked files (size-1 generated .ts files + .gitignore). Reset with git reset --hard <base> and git clean -ffdx before every sample. Fixed GIT_AUTHOR_DATE/GIT_COMMITTER_DATE keep unreferenced snapshot objects stable across samples.",
		loadedModules: loadedModules.map((entry) => ({ identity: entry.identity, sha256: entry.sha256 })),
		pathsNotExercised: [
			"restoreSnapshot from nested subdirectories / checkout failure are covered by G-test, not per-sample G-profile",
			"failed shadow writes (injected add/write-tree failure) are covered by G-test, not the successful-turn profile",
			"orchestrator worklog/settlement hooks that do not run in this delegation tool_call sequence are not exercised",
		],
	};
}

async function main() {
	const options = parseArgs(process.argv.slice(2));
	if (options.help) {
		printHelp();
		return;
	}
	// Strip every inherited GIT_* variable (GIT_DIR, GIT_WORK_TREE,
	// GIT_INDEX_FILE, GIT_CONFIG_*, object alternates, tracing, etc.) before
	// any Git command or extension hook. Otherwise a wrapper/hook environment
	// can redirect fixture init/reset/clean and profiled hooks at another repo.
	const inheritedGitEnv = {};
	for (const key of Object.keys(process.env)) {
		if (key.startsWith("GIT_")) {
			inheritedGitEnv[key] = process.env[key];
			delete process.env[key];
		}
	}
	const root = await mkdtemp(path.join(os.tmpdir(), "pi-git-profile-"));
	const traceRoot = path.join(root, "traces");
	await mkdir(traceRoot, { recursive: true });
	const envBackup = {
		PATH: process.env.PATH,
		PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
		PI_ORCHESTRATOR_DELEGATION: process.env.PI_ORCHESTRATOR_DELEGATION,
		PROFILE_TRACE_FILE: process.env.PROFILE_TRACE_FILE,
		PROFILE_OWNER: process.env.PROFILE_OWNER,
		PROFILE_AGENT_DIR: process.env.PROFILE_AGENT_DIR,
	};
	const agentDir = path.join(root, "agent-dir");
	await mkdir(agentDir, { recursive: true });
	process.env.PI_CODING_AGENT_DIR = agentDir;
	process.env.PI_ORCHESTRATOR_DELEGATION = "enforce";
	// Isolated, deterministic Git configuration for fixtures and hooks.
	process.env.GIT_CONFIG_GLOBAL = "/dev/null";
	process.env.GIT_CONFIG_SYSTEM = "/dev/null";
	process.env.GIT_TERMINAL_PROMPT = "0";
	process.env.GIT_AUTHOR_DATE = FIXED_GIT_DATE;
	process.env.GIT_COMMITTER_DATE = FIXED_GIT_DATE;

	const paired = Boolean(options.baselineModule && options.candidateModule);
	const entries = {};
	const loaded = [];
	let baselineMod;
	let candidateMod;
	let singleMod;
	try {
		if (paired) {
			entries.baselineModule = await resolveModuleSpec(options.baselineModule, root, 0);
			entries.candidateModule = await resolveModuleSpec(options.candidateModule, root, 1);
			baselineMod = await importModule(entries.baselineModule, "baseline");
			candidateMod = await importModule(entries.candidateModule, "candidate");
			loaded.push(entries.baselineModule, entries.candidateModule);
		} else {
			entries.module = await resolveModuleSpec(options.module, root, 0);
			singleMod = await importModule(entries.module, "single");
			loaded.push(entries.module);
		}

		const shim = await createGitShim(root);
		const metadata = metadataFor({ options, entries, loadedModules: loaded });
		let parity = null;
		if (paired && options.verify) {
			parity = await verifySemanticParity({ baselineMod, candidateMod, root });
			metadata.semanticParity = parity;
		}

		const states = paired
			? [
					{ label: "baseline", mod: baselineMod },
					{ label: "candidate", mod: candidateMod },
				]
			: [{ label: options.state, mod: singleMod }];

		const results = [];
		const fixtures = [];
		for (const size of options.sizes) {
				const fixture = await createFixture(root, size);
				fixtures.push({
					size,
					trackedCount: fixture.trackedCount,
					baseSha: fixture.baseSha,
					baseTree: fixture.baseTree,
					path: fixture.repo,
				});
				for (const caseName of options.cases) {
					if (options.warmup > 0) {
						for (const stateEntry of states) {
							for (let w = 0; w < options.warmup; w++) {
								await runOneSample({
									fixture,
									caseName,
									state: stateEntry.label,
									moduleMod: stateEntry.mod,
									options,
									root,
									shim,
									traceRoot,
									sampleIndex: -(w + 1),
									pairIndex: -1,
								});
							}
						}
					}
					for (let i = 0; i < options.samples; i++) {
						const order = paired && i % 2 === 1 ? [...states].reverse() : states;
						for (const stateEntry of order) {
							const sample = await runOneSample({
								fixture,
								caseName,
								state: stateEntry.label,
								moduleMod: stateEntry.mod,
								options,
								root,
								shim,
								traceRoot,
								sampleIndex: i,
								pairIndex: paired ? i : null,
							});
							results.push(sample);
						}
					}
				}
				if (!options.keepFixtures) {
					await rm(fixture.repo, { recursive: true, force: true });
				}
			}
		metadata.trackedFixtures = fixtures.map(({ size, trackedCount, baseSha, baseTree }) => ({
			size,
			trackedCount,
			baseSha,
			baseTree,
		}));
		metadata.hostLoadEnd = readHostLoad();
		metadata.fixtureRoot = options.keepFixtures ? root : null;
		const summary = summarize(results, options, metadata);
		const output = {
			metadata,
			summary: { groups: summary.groups, paired: summary.paired },
			samples: results,
		};
		if (options.out) {
			await writeFile(path.resolve(options.out), `${JSON.stringify(output, null, 2)}\n`);
		}
		printSummary(summary, options);
		const failed = results.filter((sample) => sample.error).length;
		if (parity && parity.mismatches.length > 0) {
			console.error(`Semantic parity mismatches: ${parity.mismatches.map((m) => m.name).join(", ")}`);
			process.exitCode = 1;
		}
		if (failed > 0) {
			console.error(`Failed samples: ${failed}`);
			process.exitCode = 1;
		}
		if (options.out) console.log(`Wrote JSON evidence: ${path.resolve(options.out)}`);
	} finally {
		for (const key of ["GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM", "GIT_TERMINAL_PROMPT", "GIT_AUTHOR_DATE", "GIT_COMMITTER_DATE"]) {
			delete process.env[key];
		}
		for (const [key, value] of Object.entries(inheritedGitEnv)) process.env[key] = value;
		for (const [key, value] of Object.entries(envBackup)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		if (!options.keepFixtures) {
			await rm(root, { recursive: true, force: true }).catch(() => {});
		} else {
			console.log(`Kept fixtures under ${root}`);
		}
	}
}

main().catch((error) => {
	console.error(error instanceof Error ? error.stack ?? error.message : String(error));
	process.exitCode = 1;
});
