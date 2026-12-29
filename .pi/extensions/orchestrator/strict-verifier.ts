/**
 * W3-R2: opt-in controlled verifier for declared named checks.
 *
 * The trusted controller accepts only a check name from a validated config. It
 * materializes the pinned candidate into a fresh disposable directory, runs the
 * fixed executable/argv through bubblewrap (minimal read-only system mounts, a
 * private writable disposable workspace, tmpfs home/tmp, cleared environment,
 * unshared namespaces), bounds timeout/output, and returns a fail-closed
 * attestation bound to config/env/candidate/result digests.
 *
 * Limits: bubblewrap is required; if it is missing or refuses to set up its
 * namespaces, the result is `unverified`/`isolation-unavailable` and nothing is
 * claimed. Namespace/mount isolation is not presented as a complete OS sandbox
 * against kernel vulnerabilities. The trusted workspace/store must not live
 * under the read-only system trees (`/usr`, `/bin`, `/lib`, `/lib64`, `/sbin`);
 * a source repository under them is refused. `verifyStrictAttestation` checks
 * the digest binding only (not an unforgeable signature): integration must only
 * accept attestations produced by the trusted controller, never reviewer text.
 * The reviewer never supplies argv, env or cwd.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";

import { captureCandidate, materializeCandidate, type CandidateSnapshot } from "./candidate.ts";
import { boundVerificationOutput, detectWeakCommand, detectZeroTests } from "./verify.ts";
import { sanitizeWorkerText } from "./worker-redaction.ts";

export const STRICT_VERIFIER_ID = "strict-verifier";
export const STRICT_VERIFIER_VERSION = 1 as const;
export const STRICT_MAX_TIMEOUT_MS = 10 * 60 * 1000;
export const STRICT_MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
export const STRICT_MAX_EXCERPT_BYTES = 2_048;

const MAX_CHECKS = 32;
const MAX_ARGS = 64;
const MAX_ARG_CHARS = 4_096;
const MAX_ARG_TOTAL_CHARS = 16_384;
const MAX_EXPECTED_TESTS = 100_000;
const CHECK_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const BARE_EXECUTABLE = /^[A-Za-z0-9][A-Za-z0-9._+-]*$/;
const HOST_BWRAP_ENV = Object.freeze({
	PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
	LANG: "C.UTF-8",
});

export const STRICT_MINIMAL_ENV: Readonly<Record<string, string>> = Object.freeze({
	PATH: "/usr/local/bin:/usr/bin:/bin",
	HOME: "/home",
	TMPDIR: "/tmp",
	LANG: "C.UTF-8",
	LC_ALL: "C.UTF-8",
	PWD: "/workspace",
});

function sha256(value: string | Buffer): string {
	return createHash("sha256").update(value).digest("hex");
}

function canonicalJson(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
	if (value && typeof value === "object") {
		const record = value as Record<string, unknown>;
		const fields = Object.keys(record)
			.filter((key) => record[key] !== undefined)
			.sort()
			.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`);
		return `{${fields.join(",")}}`;
	}
	return JSON.stringify(value);
}

export const STRICT_ENV_DIGEST = sha256(canonicalJson(STRICT_MINIMAL_ENV));

export interface StrictCheckDefinition {
	executable: string;
	args?: string[];
	/** Safe relative working directory inside the disposable workspace. */
	cwd?: string;
	timeoutMs: number;
	maxOutputBytes: number;
	expectedTests: number;
	testCountPattern?: string | null;
	successPattern?: string | null;
}

export interface StrictVerifierConfig {
	version: 1;
	checks: Record<string, StrictCheckDefinition>;
}

export interface NormalizedStrictCheck {
	executable: string;
	args: readonly string[];
	cwd: string;
	timeoutMs: number;
	maxOutputBytes: number;
	expectedTests: number;
	testCountPattern: string | null;
	successPattern: string | null;
}

export interface ValidatedStrictVerifierConfig {
	config: { version: 1; checks: Record<string, NormalizedStrictCheck> };
	digest: string;
	checks: readonly string[];
}

export type StrictVerificationReason =
	| "ok"
	| "timed-out"
	| "truncated"
	| "unavailable"
	| "isolation-unavailable"
	| "materialization-failed"
	| "candidate-changed"
	| "weak-command"
	| "inconclusive"
	| "non-zero-exit"
	| "missing-expected-tests"
	| "expected-tests-mismatch"
	| "success-pattern-mismatch";

export type StrictIsolationInfo =
	| {
			available: true;
			mechanism: "bwrap";
			hostWorkspaceAccess: "none";
			hostStoreAccess: "none";
			network: "unshared";
	  }
	| { available: false; mechanism: "unavailable"; detail: string };

export interface StrictVerificationAttestation {
	version: 1;
	kind: "strict-verification-attestation";
	verifier: "strict-verifier";
	verifierVersion: 1;
	check: string;
	candidateId: string;
	candidateBase: string;
	candidateHead: string;
	policyDigest: string;
	configDigest: string;
	commandDigest: string;
	envDigest: string;
	status: "passed" | "unverified";
	reason: StrictVerificationReason;
	evidence: string | null;
	executed: boolean;
	exitCode: number | null;
	timedOut: boolean;
	truncated: boolean;
	durationMs: number;
	expectedTests: number;
	observedTests: number | null;
	outputDigest: string;
	outputExcerpt: string;
	isolation: StrictIsolationInfo | null;
	resultDigest: string;
}

export interface StrictCheckRequest {
	check: string;
	candidateId?: string;
}

export interface StrictVerifierOptions {
	sourceRepo: string;
	snapshot: CandidateSnapshot;
	config: StrictVerifierConfig;
	/** Trusted caller seam for disposable materializations (defaults to tmpdir). */
	workRoot?: string;
	/** Trusted caller seam for tests; production uses bubblewrap from PATH. */
	isolationBinary?: string;
}

export interface StrictVerifierController {
	readonly candidateId: string;
	readonly configDigest: string;
	readonly checks: readonly string[];
	runCheck(request: StrictCheckRequest | string): Promise<StrictVerificationAttestation>;
}

function fail(message: string): never {
	throw new Error(`strict-verifier: ${message}`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function assertKnownKeys(record: Record<string, unknown>, allowed: readonly string[], label: string): void {
	const allowedSet = new Set(allowed);
	for (const key of Object.keys(record)) {
		if (!allowedSet.has(key)) fail(`unknown ${label} field: ${JSON.stringify(key).slice(0, 80)}`);
	}
}

function assertInteger(value: unknown, label: string, min: number, max: number): number {
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
		fail(`${label} must be an integer between ${min} and ${max}`);
	}
	return value;
}

function validateExecutable(value: unknown): string {
	if (typeof value !== "string" || !value || value.length > 512) {
		fail("executable must be a bounded non-empty string");
	}
	if (/[\0\r\n\t\\]/.test(value) || value.startsWith("-")) fail("unsafe executable");
	let normalized = value;
	while (normalized.startsWith("./")) normalized = normalized.slice(2);
	if (!normalized) fail("unsafe executable");
	if (normalized.startsWith("/")) {
		const parts = normalized.slice(1).split("/");
		if (parts.some((part) => !part || part === "." || part === ".." || part.toLowerCase() === ".git")) {
			fail("unsafe executable path");
		}
		if (!["usr", "bin", "sbin", "workspace"].includes(parts[0]!)) {
			fail("executable absolute path must be under /usr, /bin, /sbin or /workspace");
		}
		return normalized;
	}
	if (normalized.includes("/")) {
		const parts = normalized.split("/");
		if (parts.some((part) => !part || part === "." || part === ".." || part.toLowerCase() === ".git")) {
			fail("unsafe executable path");
		}
		return normalized;
	}
	if (!BARE_EXECUTABLE.test(normalized)) fail("invalid executable name");
	return normalized;
}

function validateArgs(value: unknown): readonly string[] {
	if (value === undefined) return Object.freeze([]);
	if (!Array.isArray(value) || value.length > MAX_ARGS) fail("args must be a bounded string array");
	let total = 0;
	const args: string[] = [];
	for (const arg of value) {
		if (typeof arg !== "string" || arg.length > MAX_ARG_CHARS || arg.includes("\0")) {
			fail("args must be bounded NUL-free strings");
		}
		total += arg.length;
		if (total > MAX_ARG_TOTAL_CHARS) fail("args exceed total size limit");
		args.push(arg);
	}
	return Object.freeze(args);
}

function validateCwd(value: unknown): string {
	if (value === undefined || value === null) return ".";
	if (typeof value !== "string" || !value || value.length > 512) fail("cwd must be a bounded relative path");
	if (/[\0\r\n\t\\]/.test(value) || value.startsWith("/")) fail("unsafe cwd");
	let normalized = value;
	while (normalized.startsWith("./")) normalized = normalized.slice(2);
	if (!normalized || normalized === ".") return ".";
	const parts = normalized.split("/");
	if (parts.some((part) => !part || part === "." || part === ".." || part.toLowerCase() === ".git")) {
		fail("unsafe cwd");
	}
	return normalized;
}

function validatePattern(value: unknown, label: string): string | null {
	if (value === undefined || value === null || value === "") return null;
	if (typeof value !== "string" || value.length > 512) fail(`${label} must be a bounded string`);
	try {
		new RegExp(value);
	} catch {
		fail(`${label} is not a valid regular expression`);
	}
	return value;
}

export function validateStrictVerifierConfig(input: unknown): ValidatedStrictVerifierConfig {
	if (!isRecord(input)) fail("config must be an object");
	assertKnownKeys(input, ["version", "checks"], "config");
	if (input.version !== 1) fail("unsupported config version");
	if (!isRecord(input.checks)) fail("checks must be an object");
	const names = Object.keys(input.checks).sort();
	if (names.length === 0) fail("at least one declared check is required");
	if (names.length > MAX_CHECKS) fail("too many declared checks");
	const checks: Record<string, NormalizedStrictCheck> = Object.create(null);
	for (const name of names) {
		if (!CHECK_NAME.test(name)) fail(`invalid check name: ${JSON.stringify(name).slice(0, 80)}`);
		const raw = input.checks[name];
		if (!isRecord(raw)) fail(`check ${name} must be an object`);
		assertKnownKeys(
			raw,
			["executable", "args", "cwd", "timeoutMs", "maxOutputBytes", "expectedTests", "testCountPattern", "successPattern"],
			`check ${name}`,
		);
		const normalized: NormalizedStrictCheck = Object.freeze({
			executable: validateExecutable(raw.executable),
			args: validateArgs(raw.args),
			cwd: validateCwd(raw.cwd),
			timeoutMs: assertInteger(raw.timeoutMs, "timeoutMs", 1, STRICT_MAX_TIMEOUT_MS),
			maxOutputBytes: assertInteger(raw.maxOutputBytes, "maxOutputBytes", 1, STRICT_MAX_OUTPUT_BYTES),
			expectedTests: assertInteger(raw.expectedTests, "expectedTests", 1, MAX_EXPECTED_TESTS),
			testCountPattern: validatePattern(raw.testCountPattern, "testCountPattern"),
			successPattern: validatePattern(raw.successPattern, "successPattern"),
		});
		checks[name] = normalized;
	}
	const config = Object.freeze({ version: 1 as const, checks: Object.freeze(checks) });
	const digest = sha256(canonicalJson(config));
	return { config, digest, checks: Object.freeze(names) };
}

export function strictAttestationDigest(
	attestation: Omit<StrictVerificationAttestation, "resultDigest"> | StrictVerificationAttestation,
): string {
	const payload: Record<string, unknown> = { ...(attestation as Record<string, unknown>) };
	delete payload.resultDigest;
	return sha256(canonicalJson(payload));
}

/** Verify an attestation's self-binding digest before using it as evidence. */
export function verifyStrictAttestation(value: unknown): value is StrictVerificationAttestation {
	if (!isRecord(value)) return false;
	if (value.version !== STRICT_VERIFIER_VERSION
		|| value.kind !== "strict-verification-attestation"
		|| value.verifier !== STRICT_VERIFIER_ID
		|| typeof value.resultDigest !== "string"
		|| !/^[0-9a-f]{64}$/.test(value.resultDigest)) {
		return false;
	}
	if (value.status !== "passed" && value.status !== "unverified") return false;
	return strictAttestationDigest(value as unknown as StrictVerificationAttestation) === value.resultDigest;
}

function finalizeAttestation(
	payload: Omit<StrictVerificationAttestation, "resultDigest">,
): StrictVerificationAttestation {
	return { ...payload, resultDigest: strictAttestationDigest(payload) };
}

function outputDigestFor(stdout: Buffer, stderr: Buffer): string {
	return sha256(Buffer.concat([
		Buffer.from("stdout\0", "utf8"),
		stdout,
		Buffer.from("\0stderr\0", "utf8"),
		stderr,
	]));
}

function boundRedacted(text: string, maxBytes: number): string {
	return boundVerificationOutput(sanitizeWorkerText(String(text ?? "")), "", maxBytes);
}

function redactedExcerpt(stdout: string, stderr: string, outputLimit: number): string {
	const excerptLimit = Math.min(STRICT_MAX_EXCERPT_BYTES, Math.max(1, outputLimit));
	const bounded = boundVerificationOutput(stdout, stderr, outputLimit);
	return boundVerificationOutput(sanitizeWorkerText(bounded), "", excerptLimit);
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function firstNumber(text: string, patterns: readonly RegExp[]): number | null {
	for (const pattern of patterns) {
		const match = pattern.exec(text);
		const raw = match?.[1];
		if (raw !== undefined) {
			const value = Number(raw);
			if (Number.isSafeInteger(value) && value >= 0) return value;
		}
	}
	return null;
}

const TOTAL_PATTERNS: readonly RegExp[] = [
	/(?:^|\n)[ \t]*(?:ℹ|#)[ \t]*tests[ \t]+(\d+)\b/i,
	/(?:^|\n)[ \t]*1\.\.(\d+)[ \t]*(?=\n|$)/,
];
const PASS_PATTERNS: readonly RegExp[] = [
	/(?:^|\n)[ \t]*(?:ℹ|#)[ \t]*(?:pass|passed)[ \t]+(\d+)\b/i,
	/(?:^|\n)[ \t]*pass[ \t]+(\d+)\b/i,
	/(\d+)[ \t]+passing\b/i,
];
const FAIL_PATTERNS: readonly RegExp[] = [
	/(?:^|\n)[ \t]*(?:ℹ|#)[ \t]*fail(?:ed|ures?)?[ \t]+(\d+)\b/i,
	/(\d+)[ \t]+failing\b/i,
];

function parseObservedCounts(
	output: string,
	customPattern: string | null,
): { passed: number | null; total: number | null; failed: number | null } {
	if (customPattern) {
		const match = new RegExp(customPattern).exec(output);
		if (!match) return { passed: null, total: null, failed: null };
		const segment = match[1] ?? match[0];
		const digits = segment.match(/\d+/)?.[0];
		let passed: number | null = null;
		if (digits !== undefined) {
			const value = Number(digits);
			if (Number.isSafeInteger(value) && value >= 0) passed = value;
		}
		return { passed, total: null, failed: null };
	}
	return {
		passed: firstNumber(output, PASS_PATTERNS),
		total: firstNumber(output, TOTAL_PATTERNS),
		failed: firstNumber(output, FAIL_PATTERNS),
	};
}

function exposedBySystemBind(target: string): boolean {
	let real: string;
	try {
		real = fs.realpathSync(target);
	} catch {
		return false;
	}
	return ["/usr", "/bin", "/lib", "/lib64", "/sbin"].some(
		(root) => real === root || real.startsWith(`${root}${path.sep}`),
	);
}

function buildBwrapArgs(workspace: string, check: NormalizedStrictCheck): string[] {
	const args = [
		"--unshare-all",
		"--die-with-parent",
		"--new-session",
		"--ro-bind", "/usr", "/usr",
		"--symlink", "usr/bin", "/bin",
		"--symlink", "usr/lib", "/lib",
	];
	if (fs.existsSync("/usr/lib64")) args.push("--symlink", "usr/lib64", "/lib64");
	if (fs.existsSync("/usr/sbin")) args.push("--symlink", "usr/sbin", "/sbin");
	args.push(
		"--ro-bind-try", "/etc/ld.so.cache", "/etc/ld.so.cache",
		"--ro-bind-try", "/etc/alternatives", "/etc/alternatives",
		"--dev", "/dev",
		"--tmpfs", "/dev/shm",
		"--proc", "/proc",
		"--tmpfs", "/tmp",
		"--tmpfs", "/home",
		"--bind", workspace, "/workspace",
		"--chdir", check.cwd === "." ? "/workspace" : `/workspace/${check.cwd}`,
		"--clearenv",
	);
	for (const key of Object.keys(STRICT_MINIMAL_ENV).sort()) {
		args.push("--setenv", key, STRICT_MINIMAL_ENV[key]!);
	}
	args.push("--", check.executable, ...check.args);
	return args;
}

interface SandboxRunOutcome {
	exitCode: number | null;
	signal: string | null;
	timedOut: boolean;
	truncated: boolean;
	spawnError: string | null;
	stdout: Buffer;
	stderr: Buffer;
	durationMs: number;
}

function runSandbox(
	binary: string,
	args: string[],
	limits: { timeoutMs: number; maxOutputBytes: number },
): Promise<SandboxRunOutcome> {
	return new Promise((resolve) => {
		const started = Date.now();
		const stdoutChunks: Buffer[] = [];
		const stderrChunks: Buffer[] = [];
		let remaining = limits.maxOutputBytes;
		let truncated = false;
		let timedOut = false;
		let spawnError: string | null = null;
		let settled = false;
		let child: ChildProcess;

		const kill = () => {
			if (!child) return;
			try {
				if (child.pid) process.kill(-child.pid, "SIGKILL");
			} catch {
				// Group may already be gone.
			}
			try {
				child.kill("SIGKILL");
			} catch {
				// Process may already have exited.
			}
		};

		const append = (target: Buffer[], chunk: Buffer) => {
			if (settled || truncated) return;
			if (chunk.length > remaining) {
				if (remaining > 0) target.push(Buffer.from(chunk.subarray(0, remaining)));
				remaining = 0;
				truncated = true;
				kill();
				return;
			}
			target.push(Buffer.from(chunk));
			remaining -= chunk.length;
		};

		try {
			child = spawn(binary, args, {
				cwd: process.platform === "win32" ? process.cwd() : "/",
				env: { ...HOST_BWRAP_ENV },
				stdio: ["ignore", "pipe", "pipe"],
				detached: true,
				shell: false,
			});
		} catch (error) {
			resolve({
				exitCode: null,
				signal: null,
				timedOut: false,
				truncated: false,
				spawnError: errorText(error),
				stdout: Buffer.alloc(0),
				stderr: Buffer.alloc(0),
				durationMs: Date.now() - started,
			});
			return;
		}

		const timer = setTimeout(() => {
			if (settled) return;
			timedOut = true;
			kill();
		}, limits.timeoutMs);

		child.stdout?.on("data", (chunk: Buffer) => append(stdoutChunks, chunk));
		child.stderr?.on("data", (chunk: Buffer) => append(stderrChunks, chunk));
		child.on("error", (error) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			spawnError = errorText(error);
			resolve({
				exitCode: null,
				signal: null,
				timedOut,
				truncated,
				spawnError,
				stdout: Buffer.concat(stdoutChunks),
				stderr: Buffer.concat(stderrChunks),
				durationMs: Date.now() - started,
			});
		});
		child.on("close", (code, signal) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			resolve({
				exitCode: typeof code === "number" ? code : null,
				signal: signal ? String(signal) : null,
				timedOut,
				truncated,
				spawnError,
				stdout: Buffer.concat(stdoutChunks),
				stderr: Buffer.concat(stderrChunks),
				durationMs: Date.now() - started,
			});
		});
	});
}

function normalizeRequest(request: unknown): { name: string; candidateId?: string } {
	let check: unknown;
	let candidateId: unknown;
	if (typeof request === "string") {
		check = request;
	} else if (isRecord(request)) {
		for (const key of Object.keys(request)) {
			if (key !== "check" && key !== "candidateId") {
				fail("only declared named checks may be requested");
			}
		}
		check = request.check;
		candidateId = request.candidateId;
	} else {
		fail("invalid check request");
	}
	if (typeof check !== "string" || !CHECK_NAME.test(check)) fail("invalid check name");
	if (candidateId !== undefined && (typeof candidateId !== "string" || !/^[0-9a-f]{64}$/.test(candidateId))) {
		fail("invalid candidateId");
	}
	return candidateId === undefined ? { name: check } : { name: check, candidateId };
}

export function createStrictVerifier(options: StrictVerifierOptions): StrictVerifierController {
	if (!isRecord(options)) fail("controller options required");
	if (typeof options.sourceRepo !== "string" || !options.sourceRepo.trim()) fail("sourceRepo required");
	if (options.workRoot !== undefined && (typeof options.workRoot !== "string" || !options.workRoot.trim())) {
		fail("workRoot must be a non-empty path");
	}
	if (options.isolationBinary !== undefined
		&& (typeof options.isolationBinary !== "string" || !options.isolationBinary.trim())) {
		fail("isolationBinary must be a non-empty path");
	}
	const snapshot = options.snapshot;
	if (!isRecord(snapshot)
		|| typeof snapshot.id !== "string" || !/^[0-9a-f]{64}$/.test(snapshot.id)
		|| typeof snapshot.base !== "string" || typeof snapshot.head !== "string"
		|| typeof snapshot.policyDigest !== "string") {
		fail("valid candidate snapshot required");
	}
	const validated = validateStrictVerifierConfig(options.config);
	const checkMap = new Map<string, NormalizedStrictCheck>(
		Object.entries(validated.config.checks),
	);
	const sourceRepo = options.sourceRepo;
	const workRoot = options.workRoot;
	const isolationBinary = options.isolationBinary ?? "bwrap";

	const runCheck = async (request: StrictCheckRequest | string): Promise<StrictVerificationAttestation> => {
		const normalized = normalizeRequest(request);
		const check = checkMap.get(normalized.name);
		if (!check) fail(`undeclared named check: ${JSON.stringify(normalized.name).slice(0, 80)}`);
		if (normalized.candidateId !== undefined && normalized.candidateId !== snapshot.id) {
			fail("candidateId does not match the pinned candidate");
		}
		const base: Omit<StrictVerificationAttestation, "resultDigest"> = {
			version: 1,
			kind: "strict-verification-attestation",
			verifier: STRICT_VERIFIER_ID,
			verifierVersion: STRICT_VERIFIER_VERSION,
			check: normalized.name,
			candidateId: snapshot.id,
			candidateBase: snapshot.base,
			candidateHead: snapshot.head,
			policyDigest: snapshot.policyDigest,
			configDigest: validated.digest,
			commandDigest: sha256(canonicalJson({ executable: check.executable, args: [...check.args], cwd: check.cwd })),
			envDigest: STRICT_ENV_DIGEST,
			status: "unverified",
			reason: "unavailable",
			evidence: null,
			executed: false,
			exitCode: null,
			timedOut: false,
			truncated: false,
			durationMs: 0,
			expectedTests: check.expectedTests,
			observedTests: null,
			outputDigest: outputDigestFor(Buffer.alloc(0), Buffer.alloc(0)),
			outputExcerpt: "",
			isolation: null,
		};

		let tempRoot: string | null = null;
		try {
			if (exposedBySystemBind(sourceRepo)) {
				const detail = "source repository is under a read-only system mount exposed by isolation";
				return finalizeAttestation({
					...base,
					reason: "isolation-unavailable",
					evidence: detail,
					isolation: { available: false, mechanism: "unavailable", detail },
				});
			}
			// Re-capture before replay so a stale snapshot is refused without running.
			try {
				const current = captureCandidate(sourceRepo, snapshot.base, snapshot.policyDigest);
				if (current.id !== snapshot.id) {
					return finalizeAttestation({
						...base,
						reason: "candidate-changed",
						evidence: "source candidate no longer matches the pinned identity",
					});
				}
			} catch (error) {
				return finalizeAttestation({
					...base,
					reason: "candidate-changed",
					evidence: boundRedacted(errorText(error), 256),
				});
			}

			try {
				tempRoot = fs.mkdtempSync(path.join(workRoot ?? tmpdir(), "strict-verifier-"));
			} catch (error) {
				return finalizeAttestation({
					...base,
					reason: "materialization-failed",
					evidence: boundRedacted(errorText(error), 256),
				});
			}
			const workspace = path.join(tempRoot, "workspace");
			try {
				const replayed = materializeCandidate(snapshot, workspace, sourceRepo);
				if (replayed.id !== snapshot.id) fail("replayed candidate identity mismatch");
			} catch (error) {
				return finalizeAttestation({
					...base,
					reason: "materialization-failed",
					evidence: boundRedacted(errorText(error), 256),
				});
			}

			if (exposedBySystemBind(workspace)) {
				const detail = "disposable workspace is under a read-only system mount exposed by isolation";
				return finalizeAttestation({
					...base,
					reason: "isolation-unavailable",
					evidence: detail,
					isolation: { available: false, mechanism: "unavailable", detail },
				});
			}
			const outcome = await runSandbox(
				isolationBinary,
				buildBwrapArgs(workspace, check),
				{ timeoutMs: check.timeoutMs, maxOutputBytes: check.maxOutputBytes },
			);
			const stdoutText = outcome.stdout.toString("utf8");
			const stderrText = outcome.stderr.toString("utf8");
			const combinedOutput = [stdoutText, stderrText].filter(Boolean).join("\n");
			const outputDigest = outputDigestFor(outcome.stdout, outcome.stderr);
			const outputExcerpt = redactedExcerpt(stdoutText, stderrText, check.maxOutputBytes);
			const counts = parseObservedCounts(combinedOutput, check.testCountPattern);

			if (outcome.spawnError) {
				const detail = boundRedacted(`bubblewrap unavailable: ${outcome.spawnError}`, 256);
				return finalizeAttestation({
					...base,
					reason: "isolation-unavailable",
					evidence: detail,
					durationMs: outcome.durationMs,
					observedTests: counts.passed,
					outputDigest,
					outputExcerpt,
					isolation: { available: false, mechanism: "unavailable", detail },
				});
			}
			if (outcome.exitCode !== 0 && /^\s*bwrap:/.test(stderrText)) {
				const detail = boundRedacted(stderrText.split("\n", 1)[0] ?? "bubblewrap setup failed", 256);
				return finalizeAttestation({
					...base,
					reason: "isolation-unavailable",
					evidence: detail,
					durationMs: outcome.durationMs,
					observedTests: counts.passed,
					outputDigest,
					outputExcerpt,
					isolation: { available: false, mechanism: "unavailable", detail },
				});
			}
			const isolation: StrictIsolationInfo = {
				available: true,
				mechanism: "bwrap",
				hostWorkspaceAccess: "none",
				hostStoreAccess: "none",
				network: "unshared",
			};

			let sourceChanged = false;
			let sourceChangedEvidence = "source candidate changed during verification";
			try {
				const after = captureCandidate(sourceRepo, snapshot.base, snapshot.policyDigest);
				if (after.id !== snapshot.id) sourceChanged = true;
			} catch (error) {
				sourceChanged = true;
				sourceChangedEvidence = boundRedacted(errorText(error), 256);
			}

			let reason: StrictVerificationReason = "ok";
			let evidence: string | null = null;
			const displayCommand = [check.executable, ...check.args].join(" ");
			const weakConstruct = detectWeakCommand(displayCommand);
			if (outcome.timedOut) {
				reason = "timed-out";
			} else if (outcome.truncated) {
				reason = "truncated";
			} else if (sourceChanged) {
				reason = "candidate-changed";
				evidence = sourceChangedEvidence;
			} else if (weakConstruct) {
				reason = "weak-command";
				evidence = weakConstruct;
			} else if (outcome.exitCode === null) {
				reason = "unavailable";
			} else if (outcome.exitCode !== 0) {
				reason = "non-zero-exit";
			} else {
				const zeroTestIndicator = detectZeroTests(combinedOutput);
				if (zeroTestIndicator) {
					reason = "inconclusive";
					evidence = zeroTestIndicator;
				} else if (counts.passed === null) {
					reason = "missing-expected-tests";
				} else if (
					counts.passed !== check.expectedTests
					|| (counts.total !== null && counts.total !== check.expectedTests)
					|| (counts.failed !== null && counts.failed !== 0)
				) {
					reason = "expected-tests-mismatch";
					evidence = `expected ${check.expectedTests}, observed pass=${counts.passed}, total=${counts.total ?? "?"}, fail=${counts.failed ?? "?"}`;
				} else if (check.successPattern) {
					let matches = false;
					try {
						matches = new RegExp(check.successPattern).test(combinedOutput);
					} catch {
						matches = false;
					}
					if (!matches) {
						reason = "success-pattern-mismatch";
						evidence = check.successPattern;
					}
				}
			}

			return finalizeAttestation({
				...base,
				status: reason === "ok" ? "passed" : "unverified",
				reason,
				evidence: evidence === null ? null : boundRedacted(evidence, 256),
				executed: true,
				exitCode: outcome.exitCode,
				timedOut: outcome.timedOut,
				truncated: outcome.truncated,
				durationMs: outcome.durationMs,
				observedTests: counts.passed,
				outputDigest,
				outputExcerpt,
				isolation,
			});
		} finally {
			if (tempRoot) {
				try {
					fs.rmSync(tempRoot, { recursive: true, force: true });
				} catch {
					// Best-effort cleanup of the disposable materialization.
				}
			}
		}
	};

	return Object.freeze({
		candidateId: snapshot.id,
		configDigest: validated.digest,
		checks: validated.checks,
		runCheck,
	});
}
