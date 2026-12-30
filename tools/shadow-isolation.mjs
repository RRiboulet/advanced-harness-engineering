#!/usr/bin/env node
// Wave 4 R6 fixture boundary: sanitized environments, per-execution
// directories/ports, keyed effective-environment digests, and a fail-closed
// execution seam. This is NOT an OS sandbox and grants no reuse approval.

import crypto from "node:crypto";
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

export const SANITIZER_POLICY_VERSION = "wave4-shadow-isolation-v1";
export const FIXED_SAFE_PATH = "/usr/local/bin:/usr/bin:/bin";
export const DEFAULT_ENV_ALLOWLIST = Object.freeze(["LANG", "LC_ALL", "TZ"]);
export const MANAGED_ISOLATION_ENV_KEYS = Object.freeze([
	"PATH",
	"HOME",
	"TMPDIR",
	"TMP",
	"TEMP",
	"XDG_CACHE_HOME",
	"XDG_CONFIG_HOME",
	"XDG_DATA_HOME",
	"XDG_STATE_HOME",
	"SHADOW_FIXTURE_DIR",
	"SHADOW_SOCKET_DIR",
]);
export const ISOLATION_LIMITATIONS = Object.freeze([
	"Environment sanitization and temporary directory isolation are not an OS sandbox; no filesystem, process, or network isolation is claimed.",
	"Hashing the effective environment binds identity after sanitization; it is not itself a sanitizer or sandbox.",
	"Assigned loopback ports are distinct per allocation, not permanently reserved and not a network boundary.",
	"Cross-group statefulness must be declared in the isolation plan; the shared candidate worktree is watched and mutation invalidates pre-mutation proof.",
]);
export const REUSE_BLOCKED_REASON = "reuse-disabled-no-security-closure-approval";

const FINGERPRINT_VERSION = 1;
const PORT_ENV_PATTERN = /^SHADOW_PORT_\d+$/;
const PATH_KEYS = ["home", "temp", "cache", "config", "data", "state", "fixtures", "sockets"];
const UNSUPPORTED_ISOLATION_CLAIMS = [
	"sandboxed",
	"sandboxAvailable",
	"networkIsolated",
	"filesystemIsolated",
	"processIsolated",
	"osSandbox",
];
const allocatedPorts = new Set();
const MAX_OUTPUT_BYTES = 64 * 1024;
const DEFAULT_TIMEOUT_MS = 30_000;

function isPlainObject(value) {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isManagedIsolationKey(key) {
	return MANAGED_ISOLATION_ENV_KEYS.includes(key) || PORT_ENV_PATTERN.test(key);
}

function normalizeKey(key) {
	if (Buffer.isBuffer(key)) {
		if (key.length === 0) throw new Error("isolation key must be non-empty");
		return key;
	}
	if (typeof key === "string" && key.length > 0) return Buffer.from(key, "utf8");
	throw new Error("isolation key must be a non-empty string or Buffer");
}

function canonicalJson(value) {
	if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
	if (value && typeof value === "object") {
		const keys = Object.keys(value)
			.filter((key) => value[key] !== undefined)
			.sort();
		return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
	}
	return JSON.stringify(value);
}

function validateJsonValue(value, label) {
	if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
		return;
	}
	if (Array.isArray(value)) {
		for (const item of value) validateJsonValue(item, label);
		return;
	}
	if (isPlainObject(value)) {
		for (const [key, item] of Object.entries(value)) {
			if (!key) throw new Error(`${label} contains an empty key`);
			validateJsonValue(item, label);
		}
		return;
	}
	throw new Error(`${label} must contain only JSON-safe values`);
}

function normalizeDeclared(declared) {
	if (declared === undefined) return {};
	if (!isPlainObject(declared)) throw new Error("declared environment must be a plain object");
	const out = {};
	for (const [key, value] of Object.entries(declared)) {
		if (!key || key.includes("=") || key.includes("\0")) {
			throw new Error("declared environment keys must be non-empty names");
		}
		if (isManagedIsolationKey(key)) {
			throw new Error(`declared environment may not override isolation-managed key ${key}`);
		}
		if (value === undefined) continue;
		if (value === null || typeof value === "string") out[key] = value === null ? "" : value;
		else if (typeof value === "number" || typeof value === "boolean") out[key] = String(value);
		else throw new Error(`declared environment value for ${key} must be scalar`);
	}
	return out;
}

function normalizeAllowlist(allowlist) {
	if (!Array.isArray(allowlist)) throw new Error("environment allowlist must be an array");
	const keys = new Set();
	for (const key of allowlist) {
		if (typeof key !== "string" || !key || key.includes("=") || key.includes("\0")) {
			throw new Error("environment allowlist entries must be non-empty names");
		}
		if (key !== "NODE_TEST_CONTEXT" && !isManagedIsolationKey(key)) keys.add(key);
	}
	return [...keys].sort();
}

function normalizePaths(paths) {
	if (!isPlainObject(paths)) throw new Error("isolation paths are required");
	const out = {};
	for (const key of PATH_KEYS) {
		const value = paths[key];
		if (typeof value !== "string" || !path.isAbsolute(value)) {
			throw new Error(`isolation path ${key} must be an absolute path`);
		}
		out[key] = value;
	}
	return out;
}

function normalizePorts(ports) {
	if (!Array.isArray(ports)) throw new Error("isolation ports must be an array");
	const seen = new Set();
	const out = [];
	for (const port of ports) {
		if (!Number.isInteger(port) || port <= 0 || port > 65535 || seen.has(port)) {
			throw new Error("isolation ports must be distinct valid TCP port numbers");
		}
		seen.add(port);
		out.push(port);
	}
	return out;
}

function normalizeScalarMap(value, label) {
	if (value === undefined) return {};
	if (!isPlainObject(value)) throw new Error(`${label} must be a plain object`);
	const out = {};
	for (const [key, item] of Object.entries(value)) {
		if (!key) throw new Error(`${label} keys must be non-empty`);
		if (item === undefined) continue;
		if (typeof item !== "string" && typeof item !== "number" && typeof item !== "boolean") {
			throw new Error(`${label} values must be scalar`);
		}
		out[key] = String(item);
	}
	return out;
}

function normalizeIsolationPlan(plan) {
	if (plan === undefined) return { statefulness: "per-execution-isolated", sharedMutableState: [] };
	if (!isPlainObject(plan)) throw new Error("isolation plan must be a plain object");
	for (const key of Object.keys(plan)) {
		if (!["statefulness", "sharedMutableState"].includes(key)) {
			throw new Error(`unsupported isolation plan field: ${key}`);
		}
	}
	const statefulness = plan.statefulness ?? "per-execution-isolated";
	if (typeof statefulness !== "string" || !statefulness.trim()) {
		throw new Error("isolation plan statefulness must be a non-empty string");
	}
	const shared = plan.sharedMutableState ?? [];
	if (!Array.isArray(shared) || shared.some((item) => typeof item !== "string" || !item.trim())) {
		throw new Error("isolation plan sharedMutableState must be an array of non-empty strings");
	}
	return {
		statefulness: statefulness.trim(),
		sharedMutableState: [...new Set(shared.map((item) => item.trim()))].sort(),
	};
}

function validatePlanClaims(plan) {
	if (!isPlainObject(plan)) throw new Error("isolation plan must be a plain object");
	validateJsonValue(plan, "isolation plan");
	for (const key of UNSUPPORTED_ISOLATION_CLAIMS) {
		if (plan[key] !== undefined && plan[key] !== false) {
			throw new Error(`isolation plan may not claim unsupported ${key}`);
		}
	}
}

/** Build a sanitized environment from an explicit allowlist plus declared values. */
export function buildSanitizedEnvironment({
	ambientEnv = process.env,
	allowlist = DEFAULT_ENV_ALLOWLIST,
	declared = {},
	paths,
	ports = [],
} = {}) {
	const normalizedPaths = normalizePaths(paths);
	const declaredValues = normalizeDeclared(declared);
	const normalizedAllowlist = normalizeAllowlist(allowlist);
	const normalizedPorts = normalizePorts(ports);
	if (!isPlainObject(ambientEnv)) throw new Error("ambient environment must be a plain object");

	const env = {};
	for (const key of normalizedAllowlist) {
		const value = ambientEnv[key];
		if (value === undefined || value === null) continue;
		if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") {
			throw new Error(`ambient environment value for ${key} must be scalar`);
		}
		env[key] = String(value);
	}
	Object.assign(env, declaredValues);
	delete env.NODE_TEST_CONTEXT;

	// Isolation-owned keys always win over ambient and declared values.
	env.PATH = FIXED_SAFE_PATH;
	env.HOME = normalizedPaths.home;
	env.TMPDIR = normalizedPaths.temp;
	env.TMP = normalizedPaths.temp;
	env.TEMP = normalizedPaths.temp;
	env.XDG_CACHE_HOME = normalizedPaths.cache;
	env.XDG_CONFIG_HOME = normalizedPaths.config;
	env.XDG_DATA_HOME = normalizedPaths.data;
	env.XDG_STATE_HOME = normalizedPaths.state;
	env.SHADOW_FIXTURE_DIR = normalizedPaths.fixtures;
	env.SHADOW_SOCKET_DIR = normalizedPaths.sockets;
	for (const [index, port] of normalizedPorts.entries()) env[`SHADOW_PORT_${index}`] = String(port);
	delete env.NODE_TEST_CONTEXT;
	return Object.freeze(env);
}

/** Keyed HMAC-SHA256 digest of a canonicalized environment; never returns values. */
export function digestEffectiveEnvironment(environment, key, { excludeKeys = [] } = {}) {
	if (!isPlainObject(environment)) throw new Error("environment must be a plain object");
	const keyBytes = normalizeKey(key);
	const excluded = new Set(excludeKeys instanceof Set ? excludeKeys : excludeKeys ?? []);
	const entries = Object.keys(environment)
		.filter((name) => !excluded.has(name) && environment[name] !== undefined)
		.sort()
		.map((name) => [name, String(environment[name])]);
	return crypto.createHmac("sha256", keyBytes).update(JSON.stringify(entries)).digest("hex");
}

function identityExcludeKeys(environment) {
	const keys = new Set(MANAGED_ISOLATION_ENV_KEYS);
	for (const name of Object.keys(environment)) {
		if (PORT_ENV_PATTERN.test(name)) keys.add(name);
	}
	return keys;
}

/** Keyed digest binding sanitized environment, policy version, plan, and versions. */
export function computeIsolationFingerprint({
	environment,
	key,
	policyVersion = SANITIZER_POLICY_VERSION,
	isolationPlan = {},
	runtimeVersions = {},
} = {}) {
	if (typeof policyVersion !== "string" || !policyVersion.trim()) {
		throw new Error("policyVersion must be a non-empty string");
	}
	validatePlanClaims(isolationPlan);
	const versions = normalizeScalarMap(runtimeVersions, "runtimeVersions");
	const envDigest = digestEffectiveEnvironment(environment, key, {
		excludeKeys: identityExcludeKeys(environment),
	});
	const payload = {
		version: FINGERPRINT_VERSION,
		policyVersion: policyVersion.trim(),
		environmentDigest: envDigest,
		isolationPlan,
		runtimeVersions: versions,
	};
	return crypto.createHmac("sha256", normalizeKey(key)).update(canonicalJson(payload)).digest("hex");
}

async function allocateOnePort() {
	const server = net.createServer();
	await new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen({ port: 0, host: "127.0.0.1", exclusive: true }, resolve);
	});
	const address = server.address();
	const port = typeof address === "object" && address ? address.port : null;
	await new Promise((resolve) => server.close(resolve));
	if (!Number.isInteger(port)) throw new Error("failed to allocate loopback port");
	return port;
}

export async function allocateLoopbackPorts(count) {
	if (!Number.isInteger(count) || count < 0 || count > 64) {
		throw new Error("portCount must be an integer between 0 and 64");
	}
	const ports = [];
	for (let index = 0; index < count; index++) {
		let port = null;
		for (let attempt = 0; attempt < 20; attempt++) {
			const candidate = await allocateOnePort();
			if (!allocatedPorts.has(candidate)) {
				port = candidate;
				break;
			}
		}
		if (port === null) throw new Error("unable to allocate a distinct loopback port");
		allocatedPorts.add(port);
		ports.push(port);
	}
	return ports;
}

/** Create an isolated per-execution environment, directory tree, and port set. */
export async function createIsolationFixture({
	key,
	envKey,
	ambientEnv = process.env,
	allowlist = DEFAULT_ENV_ALLOWLIST,
	declared = {},
	policyVersion = SANITIZER_POLICY_VERSION,
	portCount = 0,
	runtimeVersions = {},
	isolationPlan = {},
	fixtureRoot = os.tmpdir(),
} = {}) {
	const keyBytes = normalizeKey(key ?? envKey);
	if (typeof policyVersion !== "string" || !policyVersion.trim()) {
		throw new Error("policyVersion must be a non-empty string");
	}
	const declaredValues = normalizeDeclared(declared);
	const normalizedAllowlist = normalizeAllowlist(allowlist);
	const normalizedPlan = normalizeIsolationPlan(isolationPlan);
	const versions = normalizeScalarMap(runtimeVersions, "runtimeVersions");
	if (!Number.isInteger(portCount) || portCount < 0 || portCount > 64) {
		throw new Error("portCount must be an integer between 0 and 64");
	}
	if (typeof fixtureRoot !== "string" || !fixtureRoot) throw new Error("fixtureRoot must be a path");
	fs.mkdirSync(fixtureRoot, { recursive: true });
	const root = fs.mkdtempSync(path.join(fixtureRoot, "shadow-isolation-"));
	const paths = {
		root,
		home: path.join(root, "home"),
		temp: path.join(root, "tmp"),
		cache: path.join(root, "cache"),
		config: path.join(root, "config"),
		data: path.join(root, "data"),
		state: path.join(root, "state"),
		fixtures: path.join(root, "fixtures"),
		sockets: path.join(root, "sockets"),
		workdir: path.join(root, "work"),
	};
	try {
		for (const dir of [
			paths.home,
			paths.temp,
			paths.cache,
			paths.config,
			paths.data,
			paths.state,
			paths.fixtures,
			paths.sockets,
			paths.workdir,
		]) {
			fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
		}
		const ports = await allocateLoopbackPorts(portCount);
		const env = buildSanitizedEnvironment({
			ambientEnv,
			allowlist: normalizedAllowlist,
			declared: declaredValues,
			paths,
			ports,
		});
		const declaredKeys = Object.keys(declaredValues)
			.filter((name) => name !== "NODE_TEST_CONTEXT")
			.sort();
		const stablePlan = {
			statefulness: normalizedPlan.statefulness,
			sharedMutableState: normalizedPlan.sharedMutableState,
			environment: { allowlist: normalizedAllowlist, declaredKeys },
			directories: {
				home: "per-execution",
				temp: "per-execution",
				fixtures: "per-execution",
				sockets: "per-execution",
			},
			ports: { allocation: "distinct-loopback-ephemeral", count: portCount },
			sandboxed: false,
			sandboxAvailable: false,
			candidateWorktree: "shared-declared; mutation invalidates pre-mutation proof",
		};
		const environmentDigest = digestEffectiveEnvironment(env, keyBytes, {
			excludeKeys: identityExcludeKeys(env),
		});
		const executionEnvironmentDigest = digestEffectiveEnvironment(env, keyBytes);
		const fingerprint = computeIsolationFingerprint({
			environment: env,
			key: keyBytes,
			policyVersion,
			isolationPlan: stablePlan,
			runtimeVersions: versions,
		});
		let cleaned = false;
		const cleanup = () => {
			if (cleaned) return;
			cleaned = true;
			fs.rmSync(root, { recursive: true, force: true });
		};
		return {
			root,
			home: paths.home,
			temp: paths.temp,
			fixtures: paths.fixtures,
			sockets: paths.sockets,
			workdir: paths.workdir,
			paths,
			ports,
			env,
			environmentDigest,
			executionEnvironmentDigest,
			fingerprint,
			isolation: {
				...stablePlan,
				policyVersion: policyVersion.trim(),
				available: false,
				mechanism: "environment-filtering+per-execution-directories+distinct-loopback-ports",
				environmentSanitized: true,
				reuseAllowed: false,
				limitations: [...ISOLATION_LIMITATIONS],
			},
			cleanup,
		};
	} catch (error) {
		fs.rmSync(root, { recursive: true, force: true });
		throw error;
	}
}

export function digestTree(root) {
	if (typeof root !== "string" || !path.isAbsolute(root)) {
		throw new Error("digestTree root must be an absolute path");
	}
	const hash = crypto.createHash("sha256");
	const visit = (absolute, relative) => {
		let stat;
		try {
			stat = fs.lstatSync(absolute);
		} catch {
			hash.update(`missing\0${relative}\0`);
			return;
		}
		const mode = stat.mode & 0o777;
		if (stat.isSymbolicLink()) {
			hash.update(`l\0${relative}\0${mode}\0${fs.readlinkSync(absolute)}\0`);
			return;
		}
		if (stat.isDirectory()) {
			hash.update(`d\0${relative}\0${mode}\0`);
			for (const name of fs.readdirSync(absolute).sort()) {
				visit(path.join(absolute, name), relative ? `${relative}/${name}` : name);
			}
			return;
		}
		if (stat.isFile()) {
			hash.update(`f\0${relative}\0${mode}\0`);
			hash.update(fs.readFileSync(absolute));
			hash.update("\0");
			return;
		}
		hash.update(`o\0${relative}\0${mode}\0`);
	};
	visit(root, "");
	return hash.digest("hex");
}

function boundedAppend(target, chunk, remaining) {
	if (remaining <= 0) return { added: 0, truncated: chunk.length > 0 };
	const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
	target.push(Buffer.from(slice));
	return { added: slice.length, truncated: chunk.length > slice.length };
}

/** Execute a fixture command only after sanitization; sandbox-required calls veto. */
export async function runInIsolation(fixture, options = {}) {
	if (!fixture || typeof fixture !== "object" || !fixture.isolation || !fixture.env) {
		throw new Error("a created isolation fixture is required");
	}
	const isolation = options.isolation ?? "required";
	if (isolation !== "required" && isolation !== "environment-only") {
		throw new Error(`unsupported isolation mode: ${isolation}`);
	}
	const base = {
		isolationRequested: isolation,
		claimsIsolated: false,
		sandboxed: false,
		reused: false,
		reuseAllowed: false,
		proofReusable: false,
		environmentDigest: fixture.environmentDigest,
		executionEnvironmentDigest: fixture.executionEnvironmentDigest,
		fingerprint: fixture.fingerprint,
		isolation: fixture.isolation,
	};
	const sandboxAvailable =
		fixture.isolation.sandboxAvailable === true && fixture.isolation.sandboxed === true;
	if (isolation === "required" && !sandboxAvailable) {
		return {
			...base,
			status: "vetoed",
			executed: false,
			reason: "isolation-unavailable",
			reuseBlockedReason: "isolation-unavailable",
			exitCode: null,
			signal: null,
			timedOut: false,
			truncated: false,
			spawnError: null,
			stdout: "",
			stderr: "",
			durationMs: 0,
			watchPaths: [],
			treeMutated: false,
		};
	}

	const command = options.command;
	if (typeof command !== "string" || !command) throw new Error("command must be a non-empty string");
	const args = options.args ?? [];
	if (!Array.isArray(args) || args.some((arg) => typeof arg !== "string")) {
		throw new Error("args must be an array of strings");
	}
	const cwd = options.cwd ?? fixture.workdir;
	if (typeof cwd !== "string" || !cwd) throw new Error("cwd must be a path");
	const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) throw new Error("timeoutMs must be a positive integer");
	const maxOutputBytes = options.maxOutputBytes ?? MAX_OUTPUT_BYTES;
	if (!Number.isInteger(maxOutputBytes) || maxOutputBytes < 0) {
		throw new Error("maxOutputBytes must be a non-negative integer");
	}
	const watchPaths = options.watchPaths ?? [];
	if (!Array.isArray(watchPaths) || watchPaths.some((item) => typeof item !== "string" || !path.isAbsolute(item))) {
		throw new Error("watchPaths must be an array of absolute paths");
	}
	const before = watchPaths.map((watched) => ({ path: watched, before: digestTree(watched) }));

	const started = Date.now();
	const outcome = await new Promise((resolve) => {
		const stdoutChunks = [];
		const stderrChunks = [];
		let stdoutBytes = 0;
		let stderrBytes = 0;
		let truncated = false;
		let timedOut = false;
		let spawnError = null;
		let settled = false;
		let child = null;
		let timer = null;

		const finish = (exitCode, signal) => {
			if (settled) return;
			settled = true;
			if (timer) clearTimeout(timer);
			resolve({
				exitCode: typeof exitCode === "number" ? exitCode : null,
				signal: signal ?? null,
				timedOut,
				truncated,
				spawnError,
				stdout: Buffer.concat(stdoutChunks).toString("utf8"),
				stderr: Buffer.concat(stderrChunks).toString("utf8"),
			});
		};
		const killChild = () => {
			if (!child) return;
			try {
				if (child.pid && process.platform !== "win32") process.kill(-child.pid, "SIGKILL");
			} catch {
				// Process group may already be gone.
			}
			try {
				child.kill("SIGKILL");
			} catch {
				// Process may already have exited.
			}
		};

		try {
			child = spawn(command, args, {
				cwd,
				env: { ...fixture.env, PATH: FIXED_SAFE_PATH },
				shell: false,
				detached: process.platform !== "win32",
				stdio: ["ignore", "pipe", "pipe"],
			});
		} catch (error) {
			spawnError = error instanceof Error ? error.message : String(error);
			finish(null, null);
			return;
		}
		timer = setTimeout(() => {
			timedOut = true;
			killChild();
		}, timeoutMs);
		child.on("error", (error) => {
			spawnError = error instanceof Error ? error.message : String(error);
			finish(null, null);
		});
		child.stdout.on("data", (chunk) => {
			const appended = boundedAppend(stdoutChunks, chunk, maxOutputBytes - stdoutBytes);
			stdoutBytes += appended.added;
			if (appended.truncated) {
				truncated = true;
				killChild();
			}
		});
		child.stderr.on("data", (chunk) => {
			const appended = boundedAppend(stderrChunks, chunk, maxOutputBytes - stderrBytes);
			stderrBytes += appended.added;
			if (appended.truncated) {
				truncated = true;
				killChild();
			}
		});
		child.on("close", (code, signal) => finish(code, signal));
	});

	const watchResults = before.map((entry) => {
		const after = digestTree(entry.path);
		return { path: entry.path, before: entry.before, after, mutated: entry.before !== after };
	});
	const treeMutated = watchResults.some((entry) => entry.mutated);
	let status;
	if (outcome.timedOut) status = "timed-out";
	else if (outcome.spawnError) status = "error";
	else if (outcome.truncated) status = "truncated";
	else if (outcome.exitCode === 0) status = "passed";
	else status = "failed";
	return {
		...base,
		status,
		executed: true,
		reason: outcome.spawnError ?? null,
		exitCode: outcome.exitCode,
		signal: outcome.signal,
		timedOut: outcome.timedOut,
		truncated: outcome.truncated,
		spawnError: outcome.spawnError,
		stdout: outcome.stdout,
		stderr: outcome.stderr,
		durationMs: Date.now() - started,
		watchPaths: watchResults,
		treeMutated,
		proofReusable: false,
		reuseAllowed: false,
		reuseBlockedReason: treeMutated ? "mid-run-tree-mutation" : REUSE_BLOCKED_REASON,
	};
}
