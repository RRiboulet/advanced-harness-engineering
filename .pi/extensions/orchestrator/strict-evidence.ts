/**
 * Wave 3 R3 — immutable, reproducible local evidence and separate sanitized
 * diagnostics (strict opt-in only).
 *
 * The authoritative artifact is a write-once JSON envelope stored below a
 * caller-supplied private local store directory (0700 directories, 0600
 * files). It contains the full candidate snapshot produced by `candidate.ts`
 * (changed tracked/untracked bytes, modes, symlinks, deletions), base/HEAD and
 * policy digests, a derived file-hash manifest, declared command specs,
 * runtime/tool/policy versions, an environment digest (never raw environment
 * values), load observations, and candidate-bound verdicts.
 *
 * Replay validates the controller-pinned digest and full schema before use,
 * materializes the snapshot in a fresh disposable checkout through
 * `materializeCandidate`, verifies the reproduced candidate identity, and can
 * run the declared command specs through a caller-supplied controlled executor
 * to compare focused verification verdicts. Invalid, truncated, mismatched or
 * stale artifacts are never repaired or rewritten: a quarantine report is
 * written separately and recorded in the result.
 *
 * A diagnostic artifact is built separately, is bounded and redacted with the
 * existing worker/secret redaction helpers, contains no snapshot/patch bytes,
 * and is explicitly marked non-authoritative and non-replayable. It is never
 * accepted as an artifact/patch source.
 *
 * Limitations:
 * - Storage trust is delegated to the caller: the store path must be private
 *   (owned by the current user, no group/other permissions) and not a symlink.
 *   This module does not claim an OS sandbox or control an untrusted worker
 *   that shares the same filesystem identity.
 * - Replay needs the recorded base and HEAD commits to exist in the source
 *   repository, matching `candidate.ts`'s documented limitations (submodules,
 *   ignored files, unmerged indexes, non-UTF-8 paths, etc. are unsupported).
 * - Command execution is intentionally not implemented here; callers pass a
 *   controlled verifier executor (W3-R2) so this module never becomes a shell
 *   or weakens reviewer ceilings.
 * - Redaction covers structured credentials recognized by the shared helpers;
 *   arbitrary unlabelled secrets inside patch bytes remain in the private
 *   authoritative artifact by design and are omitted/redacted from diagnostics.
 */

import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import * as path from "node:path";

import {
	materializeCandidate,
	type CandidateRecord,
	type CandidateSnapshot,
} from "./candidate.ts";
import { sanitizeWorkerText } from "./worker-redaction.ts";

export const STRICT_EVIDENCE_ARTIFACT_SCHEMA = "wave3-r3-strict-evidence-artifact/v1";
export const STRICT_EVIDENCE_PAYLOAD_SCHEMA = "wave3-r3-strict-evidence-payload/v1";
export const STRICT_DIAGNOSTIC_SCHEMA = "wave3-r3-strict-diagnostic/v1";
export const STRICT_QUARANTINE_SCHEMA = "wave3-r3-strict-quarantine/v1";

export const MAX_ARTIFACT_BYTES = 768 * 1024 * 1024;
export const MAX_DIAGNOSTIC_BYTES = 64 * 1024;
export const MAX_SNAPSHOT_RECORD_BYTES = 64 * 1024 * 1024;
export const MAX_SNAPSHOT_TOTAL_BYTES = 512 * 1024 * 1024;

const MAX_SUMMARY_CHARS = 2_000;
const MAX_DIAGNOSTIC_DIFF_CHARS = 12 * 1024;
const MAX_DIAGNOSTIC_INLINE_FILE_BYTES = 16 * 1024;
const MAX_DIAGNOSTIC_FILES = 64;
const MAX_DIAGNOSTIC_COMMANDS = 32;
const MAX_DIAGNOSTIC_VERDICTS = 32;
const MAX_DIAGNOSTIC_OBSERVATIONS = 64;
const SHA256_RE = /^[0-9a-f]{64}$/u;
const COMMIT_RE = /^[0-9a-f]{40,64}$/u;
const BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u;

export type EvidenceErrorCode =
	| "EVIDENCE_IO"
	| "EVIDENCE_SCHEMA"
	| "EVIDENCE_DIGEST"
	| "EVIDENCE_CANDIDATE"
	| "EVIDENCE_STALE"
	| "EVIDENCE_CORRUPT"
	| "EVIDENCE_TRUNCATED"
	| "EVIDENCE_OVERSIZED"
	| "EVIDENCE_EXISTS"
	| "EVIDENCE_REPLAY";

export class EvidenceError extends Error {
	code: EvidenceErrorCode;

	constructor(message: string, code: EvidenceErrorCode = "EVIDENCE_SCHEMA") {
		super(`strict-evidence: ${message}`);
		this.name = "EvidenceError";
		this.code = code;
	}
}

function fail(message: string, code: EvidenceErrorCode = "EVIDENCE_SCHEMA"): never {
	throw new EvidenceError(message, code);
}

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

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === "object" && !Array.isArray(value)
		&& (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

function assertPlainObject(value: unknown, label: string): asserts value is Record<string, unknown> {
	if (!isPlainObject(value)) fail(`invalid ${label}`);
}

function assertExactKeys(
	record: Record<string, unknown>,
	required: readonly string[],
	optional: readonly string[],
	label: string,
): void {
	for (const key of required) {
		if (!(key in record)) fail(`invalid ${label}: missing field`);
	}
	const allowed = new Set([...required, ...optional]);
	for (const key of Object.keys(record)) {
		if (!allowed.has(key)) fail(`invalid ${label}: unexpected field`);
	}
}

function containsCredential(value: string): boolean {
	return sanitizeWorkerText(value) !== value;
}

function boundText(value: string, maxChars: number): string {
	if (value.length <= maxChars) return value;
	const marker = "...[truncated]";
	if (maxChars <= marker.length) return value.slice(0, maxChars);
	return `${value.slice(0, maxChars - marker.length)}${marker}`;
}

function sanitizeBounded(value: string, maxChars: number): string {
	return boundText(sanitizeWorkerText(value), maxChars);
}

function assertNoCredential(value: string, label: string): string {
	if (containsCredential(value)) fail(`${label} must not contain credentials`);
	return value;
}

// ---------------------------------------------------------------------------
// Candidate snapshot validation (mirrors candidate.ts invariants)
// ---------------------------------------------------------------------------

function assertSafePath(rel: unknown, label = "path"): asserts rel is string {
	if (typeof rel !== "string" || !rel || rel.length > 4096 || rel.includes("\0") || rel.includes("\\") || rel.startsWith("/")) {
		fail(`invalid snapshot ${label}`);
	}
	if (/^[A-Za-z]:/u.test(rel)) fail(`invalid snapshot ${label}`);
	for (const segment of rel.split("/")) {
		if (!segment || segment === "." || segment === ".." || segment.toLowerCase() === ".git") {
			fail(`invalid snapshot ${label}`);
		}
	}
}

function decodeBase64(value: unknown, label: string): Buffer {
	if (typeof value !== "string" || !BASE64_RE.test(value)) fail(`invalid ${label}`);
	const bytes = Buffer.from(value, "base64");
	if (bytes.toString("base64") !== value) fail(`invalid ${label}`);
	return bytes;
}

function base64ByteLength(value: string): number {
	if (!value) return 0;
	let padding = 0;
	if (value.endsWith("==")) padding = 2;
	else if (value.endsWith("=")) padding = 1;
	return (value.length / 4) * 3 - padding;
}

function snapshotIdentity(snapshot: Omit<CandidateSnapshot, "id">): string {
	return sha256(canonicalJson({
		version: snapshot.version,
		base: snapshot.base,
		head: snapshot.head,
		policyDigest: snapshot.policyDigest,
		index: snapshot.index,
		worktree: snapshot.worktree,
	}));
}

function validateSnapshotList(
	rawList: unknown,
	layer: "index" | "worktree",
	state: { total: number },
	writePaths: string[],
): CandidateRecord[] {
	if (!Array.isArray(rawList)) fail("invalid snapshot records");
	const output: CandidateRecord[] = [];
	let previous = "";
	for (const raw of rawList) {
		assertPlainObject(raw, "snapshot record");
		if (raw.layer !== layer) fail("snapshot record layer mismatch");
		assertSafePath(raw.path);
		const rel = raw.path;
		if (previous && rel <= previous) fail("snapshot records are not canonical");
		previous = rel;
		if (raw.kind === "deleted") {
			assertExactKeys(raw, ["layer", "path", "kind"], [], "snapshot deleted record");
			output.push({ layer, path: rel, kind: "deleted" });
			continue;
		}
		if (raw.kind !== "file" && raw.kind !== "symlink") fail("invalid snapshot record kind");
		assertExactKeys(
			raw,
			["layer", "path", "kind", "mode", "data", "sha256"],
			["untracked"],
			"snapshot file record",
		);
		if (raw.kind === "symlink" && raw.mode !== "120000") fail("invalid snapshot symlink mode");
		if (raw.kind === "file" && raw.mode !== "100644" && raw.mode !== "100755") {
			fail("invalid snapshot file mode");
		}
		if (layer === "index" && raw.untracked !== undefined) fail("untracked index record");
		if (raw.untracked !== undefined && raw.untracked !== true) fail("invalid untracked record");
		const bytes = decodeBase64(raw.data, "snapshot record data");
		if (bytes.length > MAX_SNAPSHOT_RECORD_BYTES) fail("snapshot record exceeds size limit");
		state.total += bytes.length;
		if (state.total > MAX_SNAPSHOT_TOTAL_BYTES) fail("snapshot exceeds size limit");
		if (typeof raw.sha256 !== "string" || !SHA256_RE.test(raw.sha256) || raw.sha256 !== sha256(bytes)) {
			fail("snapshot record digest mismatch", "EVIDENCE_DIGEST");
		}
		const record: CandidateRecord = {
			layer,
			path: rel,
			kind: raw.kind,
			mode: raw.mode as "100644" | "100755" | "120000",
			data: raw.data as string,
			sha256: raw.sha256,
			...(raw.untracked === true ? { untracked: true as const } : {}),
		};
		writePaths.push(rel);
		output.push(record);
	}
	return output;
}

function validateSnapshot(input: unknown): CandidateSnapshot {
	assertPlainObject(input, "snapshot");
	assertExactKeys(
		input,
		["version", "id", "base", "head", "policyDigest", "index", "worktree"],
		[],
		"snapshot",
	);
	if (input.version !== 1) fail("unsupported snapshot version");
	if (typeof input.id !== "string" || !SHA256_RE.test(input.id)) fail("snapshot identity missing");
	if (typeof input.base !== "string" || !COMMIT_RE.test(input.base)) fail("invalid snapshot base");
	if (typeof input.head !== "string" || !COMMIT_RE.test(input.head)) fail("invalid snapshot head");
	if (
		typeof input.policyDigest !== "string" ||
		!input.policyDigest.trim() ||
		input.policyDigest.length > 512 ||
		input.policyDigest.includes("\0")
	) {
		fail("invalid snapshot policy digest");
	}
	const state = { total: 0 };
	const writePaths: string[] = [];
	const index = validateSnapshotList(input.index, "index", state, writePaths);
	const worktree = validateSnapshotList(input.worktree, "worktree", state, writePaths);
	const writeSet = new Set(writePaths);
	for (const rel of writePaths) {
		const parts = rel.split("/");
		for (let i = 1; i < parts.length; i += 1) {
			if (writeSet.has(parts.slice(0, i).join("/"))) fail("conflicting snapshot write paths");
		}
	}
	const payload: Omit<CandidateSnapshot, "id"> = {
		version: 1,
		base: input.base,
		head: input.head,
		policyDigest: input.policyDigest,
		index,
		worktree,
	};
	if (snapshotIdentity(payload) !== input.id) {
		fail("snapshot identity mismatch", "EVIDENCE_DIGEST");
	}
	return { ...payload, id: input.id };
}

// ---------------------------------------------------------------------------
// Artifact metadata validation
// ---------------------------------------------------------------------------

export type EvidenceVerdictStatus =
	| "passed"
	| "failed"
	| "unverified"
	| "blocked"
	| "deferred"
	| "unknown"
	| "timed-out"
	| "truncated"
	| "unavailable"
	| "weak-command"
	| "inconclusive";

const VERDICT_STATUSES: ReadonlySet<string> = new Set<EvidenceVerdictStatus>([
	"passed",
	"failed",
	"unverified",
	"blocked",
	"deferred",
	"unknown",
	"timed-out",
	"truncated",
	"unavailable",
	"weak-command",
	"inconclusive",
]);

export interface EvidenceCommandSpec {
	id: string;
	executable: string;
	args: string[];
	cwd: string;
	timeoutMs: number;
	maxOutputBytes: number;
	expectedTests: string | null;
	successPattern: string | null;
}

export type EvidenceCommandInput = Omit<EvidenceCommandSpec, "expectedTests" | "successPattern"> & {
	expectedTests?: string | null;
	successPattern?: string | null;
};

function validateCommandSpec(raw: unknown, stored: boolean): EvidenceCommandSpec {
	assertPlainObject(raw, "command spec");
	assertExactKeys(
		raw,
		stored
			? ["id", "executable", "args", "cwd", "timeoutMs", "maxOutputBytes", "expectedTests", "successPattern"]
			: ["id", "executable", "args", "cwd", "timeoutMs", "maxOutputBytes"],
		stored ? [] : ["expectedTests", "successPattern"],
		"command spec",
	);
	if (typeof raw.id !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(raw.id)) {
		fail("invalid command id");
	}
	if (
		typeof raw.executable !== "string" ||
		!raw.executable ||
		raw.executable.length > 256 ||
		/[\0\r\n]/u.test(raw.executable)
	) {
		fail("invalid command executable");
	}
	assertNoCredential(raw.executable, "command executable");
	if (!Array.isArray(raw.args) || raw.args.length > 64) fail("invalid command args");
	const args: string[] = [];
	for (const arg of raw.args) {
		if (typeof arg !== "string" || arg.length > 2048 || arg.includes("\0") || arg.includes("\r") || arg.includes("\n")) {
			fail("invalid command arg");
		}
		assertNoCredential(arg, "command arg");
		args.push(arg);
	}
	if (typeof raw.cwd !== "string" || !raw.cwd || raw.cwd.length > 512) fail("invalid command cwd");
	if (raw.cwd !== ".") {
		assertSafePath(raw.cwd, "command cwd");
		if (raw.cwd.includes("//")) fail("invalid command cwd");
	}
	assertNoCredential(raw.cwd, "command cwd");
	if (
		typeof raw.timeoutMs !== "number" ||
		!Number.isInteger(raw.timeoutMs) ||
		raw.timeoutMs < 1 ||
		raw.timeoutMs > 3_600_000
	) {
		fail("invalid command timeout");
	}
	if (
		typeof raw.maxOutputBytes !== "number" ||
		!Number.isInteger(raw.maxOutputBytes) ||
		raw.maxOutputBytes < 1 ||
		raw.maxOutputBytes > 16 * 1024 * 1024
	) {
		fail("invalid command output bound");
	}
	let expectedTests: string | null = null;
	if (raw.expectedTests !== undefined && raw.expectedTests !== null) {
		if (typeof raw.expectedTests !== "string" || raw.expectedTests.length > 512) {
			fail("invalid expected tests");
		}
		if (/[\0\r\n]/u.test(raw.expectedTests)) fail("invalid expected tests");
		assertNoCredential(raw.expectedTests, "expected tests");
		expectedTests = raw.expectedTests;
	}
	let successPattern: string | null = null;
	if (raw.successPattern !== undefined && raw.successPattern !== null) {
		if (typeof raw.successPattern !== "string" || raw.successPattern.length > 1024 || raw.successPattern.includes("\0")) {
			fail("invalid success pattern");
		}
		assertNoCredential(raw.successPattern, "success pattern");
		try {
			new RegExp(raw.successPattern);
		} catch {
			fail("success pattern does not compile");
		}
		successPattern = raw.successPattern;
	}
	return {
		id: raw.id,
		executable: raw.executable,
		args,
		cwd: raw.cwd,
		timeoutMs: raw.timeoutMs,
		maxOutputBytes: raw.maxOutputBytes,
		expectedTests,
		successPattern,
	};
}

export interface EvidenceVersions {
	node: string;
	platform: string;
	arch: string;
	toolVersion: string;
	policyVersion: string;
}

function validateVersions(raw: unknown): EvidenceVersions {
	assertPlainObject(raw, "versions");
	assertExactKeys(raw, ["node", "platform", "arch", "toolVersion", "policyVersion"], [], "versions");
	const fields = ["node", "platform", "arch", "toolVersion", "policyVersion"] as const;
	for (const field of fields) {
		const value = raw[field];
		if (typeof value !== "string" || !value || value.length > 128 || /[\0\r\n]/u.test(value)) {
			fail(`invalid version field ${field}`);
		}
		assertNoCredential(value, `version field ${field}`);
	}
	return {
		node: raw.node as string,
		platform: raw.platform as string,
		arch: raw.arch as string,
		toolVersion: raw.toolVersion as string,
		policyVersion: raw.policyVersion as string,
	};
}

export interface LoadObservation {
	phase: string;
	metric: string;
	value: number | null;
	unit: string;
}

function validateLoadObservations(raw: unknown): LoadObservation[] {
	if (!Array.isArray(raw) || raw.length > 256) fail("invalid load observations");
	const output: LoadObservation[] = [];
	for (const item of raw) {
		assertPlainObject(item, "load observation");
		assertExactKeys(item, ["phase", "metric", "value", "unit"], [], "load observation");
		for (const field of ["phase", "metric"] as const) {
			const value = item[field];
			if (
				typeof value !== "string" ||
				!/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/u.test(value)
			) {
				fail("invalid load observation identifier");
			}
			assertNoCredential(value, "load observation identifier");
		}
		if (item.value !== null && (typeof item.value !== "number" || !Number.isFinite(item.value))) {
			fail("invalid load observation value");
		}
		if (
			typeof item.unit !== "string" ||
			!item.unit ||
			item.unit.length > 32 ||
			/[\0\r\n]/u.test(item.unit)
		) {
			fail("invalid load observation unit");
		}
		assertNoCredential(item.unit, "load observation unit");
		output.push({
			phase: item.phase as string,
			metric: item.metric as string,
			value: item.value as number | null,
			unit: item.unit,
		});
	}
	return output;
}

export interface EvidenceVerdict {
	candidateId: string;
	subject: string;
	commandId: string | null;
	status: EvidenceVerdictStatus;
	exitCode: number | null;
	outputDigest: string | null;
	summary: string | null;
}

export type EvidenceVerdictInput = {
	candidateId: string;
	subject: string;
	commandId?: string | null;
	status: EvidenceVerdictStatus;
	exitCode?: number | null;
	outputDigest?: string | null;
	summary?: string | null;
};

function validateVerdict(
	raw: unknown,
	stored: boolean,
	snapshotId: string,
	commandIds: ReadonlySet<string>,
	seenCommandVerdicts: Set<string>,
): EvidenceVerdict {
	assertPlainObject(raw, "verdict");
	assertExactKeys(
		raw,
		stored
			? ["candidateId", "subject", "commandId", "status", "exitCode", "outputDigest", "summary"]
			: ["candidateId", "subject", "status"],
		stored ? [] : ["commandId", "exitCode", "outputDigest", "summary"],
		"verdict",
	);
	if (raw.candidateId !== snapshotId) fail("verdict candidate mismatch", "EVIDENCE_CANDIDATE");
	if (
		typeof raw.subject !== "string" ||
		!raw.subject ||
		raw.subject.length > 256 ||
		/[\0\r\n]/u.test(raw.subject)
	) {
		fail("invalid verdict subject");
	}
	assertNoCredential(raw.subject, "verdict subject");
	if (typeof raw.status !== "string" || !VERDICT_STATUSES.has(raw.status)) {
		fail("invalid verdict status");
	}
	const status = raw.status as EvidenceVerdictStatus;
	let commandId: string | null = null;
	if (raw.commandId !== undefined && raw.commandId !== null) {
		if (typeof raw.commandId !== "string" || !commandIds.has(raw.commandId)) {
			fail("verdict references unknown command");
		}
		if (seenCommandVerdicts.has(raw.commandId)) fail("duplicate verdict for command");
		seenCommandVerdicts.add(raw.commandId);
		commandId = raw.commandId;
	}
	let exitCode: number | null = null;
	if (raw.exitCode !== undefined && raw.exitCode !== null) {
		if (
			typeof raw.exitCode !== "number" ||
			!Number.isInteger(raw.exitCode) ||
			raw.exitCode < -2_147_483_648 ||
			raw.exitCode > 2_147_483_647
		) {
			fail("invalid verdict exit code");
		}
		exitCode = raw.exitCode;
	}
	let outputDigest: string | null = null;
	if (raw.outputDigest !== undefined && raw.outputDigest !== null) {
		if (typeof raw.outputDigest !== "string" || !SHA256_RE.test(raw.outputDigest)) {
			fail("invalid verdict output digest");
		}
		outputDigest = raw.outputDigest;
	}
	let summary: string | null = null;
	if (raw.summary !== undefined && raw.summary !== null) {
		if (typeof raw.summary !== "string") fail("invalid verdict summary");
		summary = stored
			? raw.summary
			: sanitizeBounded(raw.summary, MAX_SUMMARY_CHARS);
		if (summary.length > MAX_SUMMARY_CHARS) fail("verdict summary exceeds bound");
		if (sanitizeWorkerText(summary) !== summary) fail("verdict summary contains an unredacted credential");
	}
	if (status === "passed" && commandId !== null) {
		if (exitCode !== 0) fail("passed command verdict requires exit code 0", "EVIDENCE_SCHEMA");
		if (!outputDigest) fail("passed command verdict requires an output digest", "EVIDENCE_SCHEMA");
	}
	return {
		candidateId: raw.candidateId,
		subject: raw.subject,
		commandId,
		status,
		exitCode,
		outputDigest,
		summary,
	};
}

export interface EvidenceFileEntry {
	layer: "index" | "worktree";
	path: string;
	kind: "file" | "symlink" | "deleted";
	mode: "100644" | "100755" | "120000" | null;
	sha256: string | null;
	size: number | null;
	untracked: boolean;
}

function manifestForRecord(record: CandidateRecord): EvidenceFileEntry {
	if (record.kind === "deleted") {
		return {
			layer: record.layer,
			path: record.path,
			kind: "deleted",
			mode: null,
			sha256: null,
			size: null,
			untracked: false,
		};
	}
	return {
		layer: record.layer,
		path: record.path,
		kind: record.kind,
		mode: record.mode,
		sha256: record.sha256,
		size: base64ByteLength(record.data),
		untracked: record.untracked === true,
	};
}

function deriveFileManifest(snapshot: CandidateSnapshot): EvidenceFileEntry[] {
	return [
		...snapshot.index.map(manifestForRecord),
		...snapshot.worktree.map(manifestForRecord),
	];
}

function validateFileManifest(raw: unknown, snapshot: CandidateSnapshot): EvidenceFileEntry[] {
	const expected = deriveFileManifest(snapshot);
	if (!Array.isArray(raw) || raw.length !== expected.length) {
		fail("invalid or incomplete file manifest");
	}
	for (const entry of raw) {
		assertPlainObject(entry, "file manifest entry");
		assertExactKeys(
			entry,
			["layer", "path", "kind", "mode", "sha256", "size", "untracked"],
			[],
			"file manifest entry",
		);
	}
	if (canonicalJson(raw) !== canonicalJson(expected)) fail("file manifest does not match snapshot");
	return expected;
}

export interface EvidenceCandidate {
	id: string;
	base: string;
	head: string;
	policyDigest: string;
}

export interface EvidencePayload {
	schema: typeof STRICT_EVIDENCE_PAYLOAD_SCHEMA;
	candidate: EvidenceCandidate;
	snapshot: CandidateSnapshot;
	files: EvidenceFileEntry[];
	commands: EvidenceCommandSpec[];
	versions: EvidenceVersions;
	environmentDigest: string;
	loadObservations: LoadObservation[];
	verdicts: EvidenceVerdict[];
}

export interface EvidenceArtifact {
	schema: typeof STRICT_EVIDENCE_ARTIFACT_SCHEMA;
	digest: string;
	payload: EvidencePayload;
}

export interface CreateEvidenceInput {
	snapshot: CandidateSnapshot;
	commands: readonly EvidenceCommandInput[];
	versions: EvidenceVersions;
	environmentDigest: string;
	loadObservations: readonly LoadObservation[];
	verdicts: readonly EvidenceVerdictInput[];
}

/**
 * Hash an environment without retaining key values. Sorting makes the digest
 * independent of property order; undefined entries are ignored.
 */
export function computeEnvironmentDigest(environment: Record<string, string | undefined>): string {
	if (!isPlainObject(environment)) fail("environment digest input must be an object");
	const entries: [string, string][] = [];
	for (const key of Object.keys(environment).sort()) {
		if (key.includes("\0")) fail("invalid environment key");
		const value = environment[key];
		if (value === undefined) continue;
		if (typeof value !== "string") fail("invalid environment value");
		entries.push([key, value]);
	}
	return sha256(canonicalJson({ environment: entries }));
}

function validateEnvironmentDigest(raw: unknown): string {
	if (typeof raw !== "string" || !SHA256_RE.test(raw)) fail("invalid environment digest");
	return raw;
}

function buildPayload(input: CreateEvidenceInput): EvidencePayload {
	assertPlainObject(input, "evidence input");
	assertExactKeys(
		input,
		["snapshot", "commands", "versions", "environmentDigest", "loadObservations", "verdicts"],
		[],
		"evidence input",
	);
	const snapshot = validateSnapshot(input.snapshot);
	if (!Array.isArray(input.commands) || input.commands.length > 64) fail("invalid command specs");
	const commands: EvidenceCommandSpec[] = [];
	const commandIds = new Set<string>();
	for (const raw of input.commands) {
		const spec = validateCommandSpec(raw, false);
		if (commandIds.has(spec.id)) fail("duplicate command id");
		commandIds.add(spec.id);
		commands.push(spec);
	}
	const versions = validateVersions(input.versions);
	const environmentDigest = validateEnvironmentDigest(input.environmentDigest);
	const loadObservations = validateLoadObservations(input.loadObservations);
	if (!Array.isArray(input.verdicts) || input.verdicts.length > 128) fail("invalid verdicts");
	const seenCommandVerdicts = new Set<string>();
	const verdicts = input.verdicts.map((raw) =>
		validateVerdict(raw, false, snapshot.id, commandIds, seenCommandVerdicts),
	);
	return {
		schema: STRICT_EVIDENCE_PAYLOAD_SCHEMA,
		candidate: {
			id: snapshot.id,
			base: snapshot.base,
			head: snapshot.head,
			policyDigest: snapshot.policyDigest,
		},
		snapshot,
		files: deriveFileManifest(snapshot),
		commands,
		versions,
		environmentDigest,
		loadObservations,
		verdicts,
	};
}

function validatePayload(raw: unknown): EvidencePayload {
	assertPlainObject(raw, "artifact payload");
	assertExactKeys(
		raw,
		[
			"schema",
			"candidate",
			"snapshot",
			"files",
			"commands",
			"versions",
			"environmentDigest",
			"loadObservations",
			"verdicts",
		],
		[],
		"artifact payload",
	);
	if (raw.schema !== STRICT_EVIDENCE_PAYLOAD_SCHEMA) fail("unsupported artifact payload schema");
	const snapshot = validateSnapshot(raw.snapshot);
	assertPlainObject(raw.candidate, "artifact candidate");
	assertExactKeys(raw.candidate, ["id", "base", "head", "policyDigest"], [], "artifact candidate");
	if (
		raw.candidate.id !== snapshot.id ||
		raw.candidate.base !== snapshot.base ||
		raw.candidate.head !== snapshot.head ||
		raw.candidate.policyDigest !== snapshot.policyDigest
	) {
		fail("artifact candidate does not match snapshot", "EVIDENCE_CANDIDATE");
	}
	const files = validateFileManifest(raw.files, snapshot);
	if (!Array.isArray(raw.commands) || raw.commands.length > 64) fail("invalid command specs");
	const commands: EvidenceCommandSpec[] = [];
	const commandIds = new Set<string>();
	for (const item of raw.commands) {
		const spec = validateCommandSpec(item, true);
		if (commandIds.has(spec.id)) fail("duplicate command id");
		commandIds.add(spec.id);
		commands.push(spec);
	}
	const versions = validateVersions(raw.versions);
	const environmentDigest = validateEnvironmentDigest(raw.environmentDigest);
	const loadObservations = validateLoadObservations(raw.loadObservations);
	if (!Array.isArray(raw.verdicts) || raw.verdicts.length > 128) fail("invalid verdicts");
	const seenCommandVerdicts = new Set<string>();
	const verdicts = raw.verdicts.map((item) =>
		validateVerdict(item, true, snapshot.id, commandIds, seenCommandVerdicts),
	);
	const payload: EvidencePayload = {
		schema: STRICT_EVIDENCE_PAYLOAD_SCHEMA,
		candidate: {
			id: snapshot.id,
			base: snapshot.base,
			head: snapshot.head,
			policyDigest: snapshot.policyDigest,
		},
		snapshot,
		files,
		commands,
		versions,
		environmentDigest,
		loadObservations,
		verdicts,
	};
	if (canonicalJson(payload) !== canonicalJson(raw)) fail("artifact payload is not canonical");
	return payload;
}

/** Pure construction of a deterministic evidence artifact envelope. */
export function createEvidenceArtifact(input: CreateEvidenceInput): EvidenceArtifact {
	const payload = buildPayload(input);
	return {
		schema: STRICT_EVIDENCE_ARTIFACT_SCHEMA,
		digest: sha256(canonicalJson(payload)),
		payload,
	};
}

/**
 * Validate an artifact envelope, its internal digest, and every field against
 * the snapshot invariants. Optionally require a controller-pinned digest.
 */
export function validateEvidenceArtifact(input: unknown, pinnedDigest?: string): EvidenceArtifact {
	if (pinnedDigest !== undefined) {
		if (typeof pinnedDigest !== "string" || !SHA256_RE.test(pinnedDigest)) {
			fail("invalid pinned digest");
		}
	}
	assertPlainObject(input, "artifact");
	if (input.schema !== STRICT_EVIDENCE_ARTIFACT_SCHEMA) fail("invalid artifact schema");
	assertExactKeys(input, ["schema", "digest", "payload"], [], "artifact");
	if (typeof input.digest !== "string" || !SHA256_RE.test(input.digest)) {
		fail("artifact digest missing", "EVIDENCE_DIGEST");
	}
	const computed = sha256(canonicalJson(input.payload));
	if (computed !== input.digest) fail("artifact digest mismatch", "EVIDENCE_DIGEST");
	if (pinnedDigest !== undefined && pinnedDigest !== input.digest) {
		fail("artifact digest does not match controller pin", "EVIDENCE_DIGEST");
	}
	const payload = validatePayload(input.payload);
	if (sha256(canonicalJson(payload)) !== input.digest) {
		fail("normalized artifact digest mismatch", "EVIDENCE_DIGEST");
	}
	return {
		schema: STRICT_EVIDENCE_ARTIFACT_SCHEMA,
		digest: input.digest,
		payload,
	};
}

// ---------------------------------------------------------------------------
// Private write-once local store
// ---------------------------------------------------------------------------

function assertPrivateDirectory(abs: string, label: string): void {
	const stat = fs.lstatSync(abs);
	if (stat.isSymbolicLink() || !stat.isDirectory()) fail(`${label} is not a regular directory`);
	if (typeof process.getuid === "function" && stat.uid !== process.getuid()) {
		fail(`${label} is not owned by the current user`);
	}
	if ((stat.mode & 0o077) !== 0) fail(`${label} must be permission-restricted (0700)`);
}

function ensurePrivateRoot(storeDir: unknown, create: boolean): string | null {
	if (typeof storeDir !== "string" || !storeDir.trim() || storeDir.includes("\0")) {
		fail("private store path required");
	}
	const abs = path.resolve(storeDir);
	if (abs === path.parse(abs).root) fail("private store cannot be the filesystem root");
	let stat: fs.Stats;
	try {
		stat = fs.lstatSync(abs);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") {
			if (!create) return null;
			fs.mkdirSync(abs, { recursive: true, mode: 0o700 });
			stat = fs.lstatSync(abs);
		} else {
			fail("unable to inspect private store", "EVIDENCE_IO");
		}
	}
	if (stat.isSymbolicLink() || !stat.isDirectory()) fail("private store is not a regular directory");
	assertPrivateDirectory(abs, "private store");
	return abs;
}

function existingPrivateSubdir(storeAbs: string, name: string): string | null {
	const abs = path.join(storeAbs, name);
	let stat: fs.Stats;
	try {
		stat = fs.lstatSync(abs);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		fail("unable to inspect private store", "EVIDENCE_IO");
	}
	if (stat.isSymbolicLink() || !stat.isDirectory()) fail(`store ${name} path is not a regular directory`);
	assertPrivateDirectory(abs, `store ${name}`);
	return abs;
}

function ensurePrivateSubdir(storeAbs: string, name: string): string {
	const existing = existingPrivateSubdir(storeAbs, name);
	if (existing) return existing;
	const abs = path.join(storeAbs, name);
	try {
		fs.mkdirSync(abs, { mode: 0o700 });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
			fail(`unable to create store ${name} directory`, "EVIDENCE_IO");
		}
	}
	const stat = fs.lstatSync(abs);
	if (stat.isSymbolicLink() || !stat.isDirectory()) fail(`store ${name} path is not a regular directory`);
	assertPrivateDirectory(abs, `store ${name}`);
	return abs;
}

function assertSafeFilename(filename: string): void {
	if (!/^[A-Za-z0-9._-]{1,240}$/u.test(filename)) fail("invalid store filename");
}

function writeOnceFile(dirAbs: string, filename: string, bytes: Buffer): string {
	assertSafeFilename(filename);
	const finalPath = path.join(dirAbs, filename);
	let existing: fs.Stats | null = null;
	try {
		existing = fs.lstatSync(finalPath);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") fail("unable to inspect store entry", "EVIDENCE_IO");
	}
	if (existing) {
		if (existing.isSymbolicLink() || !existing.isFile()) fail("store entry is not a regular file");
		fail(`write-once store refuses overwrite: ${filename}`, "EVIDENCE_EXISTS");
	}
	const tempName = `.tmp-${process.pid}-${randomBytes(8).toString("hex")}`;
	const tempPath = path.join(dirAbs, tempName);
	const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL
		| (fs.constants.O_NOFOLLOW ?? 0);
	let fd: number | null = null;
	try {
		fd = fs.openSync(tempPath, flags, 0o600);
		fs.writeFileSync(fd, bytes);
		fs.fsyncSync(fd);
		fs.fchmodSync(fd, 0o600);
		fs.closeSync(fd);
		fd = null;
		try {
			fs.linkSync(tempPath, finalPath);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "EEXIST") {
				fail(`write-once store refuses overwrite: ${filename}`, "EVIDENCE_EXISTS");
			}
			fail("unable to publish immutable store file", "EVIDENCE_IO");
		}
	} finally {
		if (fd !== null) {
			try {
				fs.closeSync(fd);
			} catch {
				// Best-effort close before cleanup.
			}
		}
		try {
			fs.unlinkSync(tempPath);
		} catch {
			// Temp file may already be renamed/linked or absent.
		}
	}
	const finalStat = fs.lstatSync(finalPath);
	if (finalStat.isSymbolicLink() || !finalStat.isFile()) fail("published store entry is not a regular file");
	if ((finalStat.mode & 0o077) !== 0) fail("published store entry is not private");
	return finalPath;
}

export interface StoredEvidenceArtifact {
	artifact: EvidenceArtifact;
	candidateId: string;
	digest: string;
	path: string;
	byteLength: number;
}

/** Create and retain one write-once authoritative artifact for a candidate. */
export function storeEvidenceArtifact(storeDir: string, input: CreateEvidenceInput): StoredEvidenceArtifact {
	const artifact = createEvidenceArtifact(input);
	const bytes = Buffer.from(`${canonicalJson(artifact)}\n`, "utf8");
	if (bytes.length > MAX_ARTIFACT_BYTES) fail("artifact exceeds supported size limit", "EVIDENCE_OVERSIZED");
	const storeAbs = ensurePrivateRoot(storeDir, true);
	if (!storeAbs) fail("private store unavailable", "EVIDENCE_IO");
	const artifactsDir = ensurePrivateSubdir(storeAbs, "artifacts");
	const candidateId = artifact.payload.candidate.id;
	const finalPath = writeOnceFile(artifactsDir, `${candidateId}.json`, bytes);
	return {
		artifact,
		candidateId,
		digest: artifact.digest,
		path: finalPath,
		byteLength: bytes.length,
	};
}

// ---------------------------------------------------------------------------
// Quarantine reports
// ---------------------------------------------------------------------------

export type QuarantineReason =
	| "corrupted"
	| "truncated"
	| "oversized"
	| "digest-mismatch"
	| "candidate-mismatch"
	| "stale"
	| "invalid-schema";

export interface QuarantineReport {
	schema: typeof STRICT_QUARANTINE_SCHEMA;
	candidateId: string;
	expectedDigest: string;
	observedDigest: string | null;
	declaredDigest: string | null;
	reason: QuarantineReason;
	message: string;
	repaired: false;
	originalPreserved: true;
}

const QUARANTINE_MESSAGES: Record<QuarantineReason, string> = {
	corrupted: "artifact bytes are corrupted or not canonical; original left unchanged",
	truncated: "artifact bytes are truncated; original left unchanged",
	oversized: "artifact exceeds the supported size bound; original left unchanged",
	"digest-mismatch": "artifact digest does not match the controller-pinned digest; original left unchanged",
	"candidate-mismatch": "artifact candidate identity does not match the pinned candidate; original left unchanged",
	stale: "artifact is stale for the pinned base/head/policy or source repository; original left unchanged",
	"invalid-schema": "artifact schema or fields are invalid; original left unchanged",
};

interface QuarantineInput {
	candidateId: string;
	expectedDigest: string;
	observedDigest: string | null;
	declaredDigest: string | null;
	reason: QuarantineReason;
}

function recordQuarantine(storeAbs: string, input: QuarantineInput): { report: QuarantineReport; reportPath: string } {
	const quarantineDir = ensurePrivateSubdir(storeAbs, "quarantine");
	const report: QuarantineReport = {
		schema: STRICT_QUARANTINE_SCHEMA,
		candidateId: input.candidateId,
		expectedDigest: input.expectedDigest,
		observedDigest: input.observedDigest,
		declaredDigest: input.declaredDigest,
		reason: input.reason,
		message: QUARANTINE_MESSAGES[input.reason],
		repaired: false,
		originalPreserved: true,
	};
	const filename = `${input.candidateId}-${input.expectedDigest}-${input.observedDigest ?? "none"}-${input.reason}.json`;
	const bytes = Buffer.from(`${canonicalJson(report)}\n`, "utf8");
	try {
		const reportPath = writeOnceFile(quarantineDir, filename, bytes);
		return { report, reportPath };
	} catch (error) {
		if (error instanceof EvidenceError && error.code === "EVIDENCE_EXISTS") {
			const reportPath = path.join(quarantineDir, filename);
			try {
				const existing = JSON.parse(fs.readFileSync(reportPath, "utf8")) as QuarantineReport;
				if (isPlainObject(existing) && existing.schema === STRICT_QUARANTINE_SCHEMA) {
					return { report: existing, reportPath };
				}
			} catch {
				// Fall through to the freshly constructed report for the same path.
			}
			return { report, reportPath };
		}
		throw error;
	}
}

function looksTruncatedParseError(error: unknown, text: string): boolean {
	const message = error instanceof Error ? error.message : "";
	return /unexpected end|unterminated|end of json input/iu.test(message) || (text.length > 0 && !text.endsWith("\n"));
}

// ---------------------------------------------------------------------------
// Reading and validating stored artifacts
// ---------------------------------------------------------------------------

export interface EvidencePin {
	candidateId: string;
	digest: string;
	base?: string;
	head?: string;
	policyDigest?: string;
}

function validatePin(pin: unknown): EvidencePin {
	assertPlainObject(pin, "evidence pin");
	assertExactKeys(pin, ["candidateId", "digest"], ["base", "head", "policyDigest"], "evidence pin");
	if (typeof pin.candidateId !== "string" || !SHA256_RE.test(pin.candidateId)) {
		fail("invalid pinned candidate id");
	}
	if (typeof pin.digest !== "string" || !SHA256_RE.test(pin.digest)) {
		fail("invalid pinned digest");
	}
	if (pin.base !== undefined && (typeof pin.base !== "string" || !COMMIT_RE.test(pin.base))) {
		fail("invalid pinned base");
	}
	if (pin.head !== undefined && (typeof pin.head !== "string" || !COMMIT_RE.test(pin.head))) {
		fail("invalid pinned head");
	}
	if (pin.policyDigest !== undefined && (typeof pin.policyDigest !== "string" || !pin.policyDigest.trim())) {
		fail("invalid pinned policy digest");
	}
	return pin as EvidencePin;
}

export type EvidenceReadResult =
	| {
		status: "ok";
		artifact: EvidenceArtifact;
		candidateId: string;
		digest: string;
		path: string;
	}
	| {
		status: "missing";
		candidateId: string;
		path: string;
	}
	| {
		status: "quarantined";
		candidateId: string;
		report: QuarantineReport;
		reportPath: string;
	};

/**
 * Read and validate the retained artifact against the controller pin. Never
 * rewrites or repairs the artifact; invalid artifacts yield a quarantine report.
 */
export function readEvidenceArtifact(storeDir: string, pinInput: EvidencePin): EvidenceReadResult {
	const pin = validatePin(pinInput);
	const storeAbs = ensurePrivateRoot(storeDir, false);
	const artifactPath = path.join(path.resolve(storeDir), "artifacts", `${pin.candidateId}.json`);
	if (!storeAbs) return { status: "missing", candidateId: pin.candidateId, path: artifactPath };
	const artifactsDir = existingPrivateSubdir(storeAbs, "artifacts");
	if (!artifactsDir) return { status: "missing", candidateId: pin.candidateId, path: artifactPath };
	const finalPath = path.join(artifactsDir, `${pin.candidateId}.json`);

	const quarantine = (
		reason: QuarantineReason,
		observedDigest: string | null,
		declaredDigest: string | null,
	): EvidenceReadResult => {
		const recorded = recordQuarantine(storeAbs, {
			candidateId: pin.candidateId,
			expectedDigest: pin.digest,
			observedDigest,
			declaredDigest,
			reason,
		});
		return {
			status: "quarantined",
			candidateId: pin.candidateId,
			report: recorded.report,
			reportPath: recorded.reportPath,
		};
	};

	let entryStat: fs.Stats;
	try {
		entryStat = fs.lstatSync(finalPath);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") {
			return { status: "missing", candidateId: pin.candidateId, path: finalPath };
		}
		fail("unable to inspect stored artifact", "EVIDENCE_IO");
	}
	if (entryStat.isSymbolicLink() || !entryStat.isFile()) {
		return quarantine("corrupted", null, null);
	}
	if (entryStat.size > MAX_ARTIFACT_BYTES) {
		return quarantine("oversized", null, null);
	}
	let raw: Buffer;
	try {
		const fd = fs.openSync(
			finalPath,
			fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0),
		);
		try {
			const opened = fs.fstatSync(fd);
			if (!opened.isFile()) return quarantine("corrupted", null, null);
			raw = fs.readFileSync(fd);
		} finally {
			fs.closeSync(fd);
		}
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ELOOP") {
			return quarantine("corrupted", null, null);
		}
		if ((error as NodeJS.ErrnoException).code === "ENOENT") {
			return { status: "missing", candidateId: pin.candidateId, path: finalPath };
		}
		fail("unable to read stored artifact", "EVIDENCE_IO");
	}
	const observedDigest = sha256(raw);
	if (raw.length > MAX_ARTIFACT_BYTES) return quarantine("oversized", observedDigest, null);
	let text: string;
	try {
		text = new TextDecoder("utf-8", { fatal: true }).decode(raw);
	} catch {
		return quarantine("corrupted", observedDigest, null);
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch (error) {
		return quarantine(looksTruncatedParseError(error, text) ? "truncated" : "corrupted", observedDigest, null);
	}
	const declaredDigest = isPlainObject(parsed) && typeof parsed.digest === "string" && SHA256_RE.test(parsed.digest)
		? parsed.digest
		: null;
	let artifact: EvidenceArtifact;
	try {
		artifact = validateEvidenceArtifact(parsed);
	} catch (error) {
		if (error instanceof EvidenceError) {
			if (error.code === "EVIDENCE_DIGEST") return quarantine("digest-mismatch", observedDigest, declaredDigest);
			if (error.code === "EVIDENCE_CANDIDATE") return quarantine("candidate-mismatch", observedDigest, declaredDigest);
			if (error.message.includes("unsupported")) {
				return quarantine("stale", observedDigest, declaredDigest);
			}
			return quarantine("invalid-schema", observedDigest, declaredDigest);
		}
		throw error;
	}
	const canonicalBytes = Buffer.from(`${canonicalJson(artifact)}\n`, "utf8");
	if (!raw.equals(canonicalBytes)) {
		return quarantine(
			!text.endsWith("\n") ? "truncated" : "corrupted",
			observedDigest,
			artifact.digest,
		);
	}
	if (artifact.digest !== pin.digest) {
		return quarantine("digest-mismatch", observedDigest, artifact.digest);
	}
	if (
		artifact.payload.candidate.id !== pin.candidateId ||
		artifact.payload.snapshot.id !== pin.candidateId
	) {
		return quarantine("candidate-mismatch", observedDigest, artifact.digest);
	}
	if (
		(pin.base !== undefined && pin.base !== artifact.payload.candidate.base) ||
		(pin.head !== undefined && pin.head !== artifact.payload.candidate.head) ||
		(pin.policyDigest !== undefined && pin.policyDigest !== artifact.payload.candidate.policyDigest)
	) {
		return quarantine("stale", observedDigest, artifact.digest);
	}
	return {
		status: "ok",
		artifact,
		candidateId: pin.candidateId,
		digest: artifact.digest,
		path: finalPath,
	};
}

// ---------------------------------------------------------------------------
// Bounded sanitized diagnostics (never a replay source)
// ---------------------------------------------------------------------------

export interface DiagnosticArtifact {
	schema: typeof STRICT_DIAGNOSTIC_SCHEMA;
	authoritative: false;
	replayable: false;
	purpose: "diagnostic-only-not-a-replay-source";
	sourceArtifactDigest: string;
	candidate: EvidenceCandidate;
	versions: EvidenceVersions;
	environmentDigest: string;
	files: EvidenceFileEntry[];
	commands: Array<{
		id: string;
		executable: string;
		args: string[];
		cwd: string;
		timeoutMs: number;
		maxOutputBytes: number;
		expectedTests: string | null;
		successPattern: string | null;
	}>;
	loadObservations: LoadObservation[];
	verdicts: Array<{
		subject: string;
		commandId: string | null;
		status: EvidenceVerdictStatus;
		exitCode: number | null;
		outputDigest: string | null;
		summary: string | null;
	}>;
	diffPreview: string;
	redaction: {
		applied: "redactSecrets+worker-redaction";
		rawPatchIncluded: false;
	};
	bounds: {
		maxBytes: number;
		maxDiffChars: number;
		truncated: boolean;
	};
}

function isProbablyBinary(bytes: Buffer): boolean {
	if (bytes.includes(0)) return true;
	try {
		new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, Math.min(bytes.length, 4096)));
		return false;
	} catch {
		return true;
	}
}

function buildDiagnosticDiff(payload: EvidencePayload): { text: string; truncated: boolean } {
	let truncated = false;
	let used = 0;
	const pieces: string[] = [];
	const push = (chunk: string): boolean => {
		if (used + chunk.length > MAX_DIAGNOSTIC_DIFF_CHARS) {
			const remaining = MAX_DIAGNOSTIC_DIFF_CHARS - used;
			if (remaining > 0) pieces.push(chunk.slice(0, remaining));
			truncated = true;
			used = MAX_DIAGNOSTIC_DIFF_CHARS;
			return false;
		}
		pieces.push(chunk);
		used += chunk.length;
		return true;
	};
	for (const record of [...payload.snapshot.index, ...payload.snapshot.worktree]) {
		if (truncated) break;
		const meta = [
			record.layer,
			record.kind,
			record.kind === "deleted" ? "" : record.mode,
			record.untracked ? "untracked" : "",
		].filter(Boolean).join(" ");
		if (!push(`### ${meta} ${sanitizeBounded(record.path, 512)}\n`)) break;
		if (record.kind === "deleted") {
			if (!push("- (deleted)\n")) break;
			continue;
		}
		const bytes = Buffer.from(record.data, "base64");
		if (record.kind === "symlink") {
			if (!push(`+ symlink -> ${sanitizeBounded(bytes.toString("utf8"), 512)}\n`)) break;
			continue;
		}
		if (bytes.length > MAX_DIAGNOSTIC_INLINE_FILE_BYTES || isProbablyBinary(bytes)) {
			truncated = true;
			push(`[content omitted: ${bytes.length} bytes, sha256 ${record.sha256}]\n`);
			continue;
		}
		const redactedContent = sanitizeWorkerText(bytes.toString("utf8"));
		const lines = redactedContent.split(/\r?\n/u);
		for (const line of lines) {
			if (line.length > 1024) truncated = true;
			if (!push(`+${sanitizeBounded(line, 1024)}\n`)) break;
		}
	}
	let text = sanitizeWorkerText(pieces.join(""));
	if (text.length > MAX_DIAGNOSTIC_DIFF_CHARS) {
		text = text.slice(0, MAX_DIAGNOSTIC_DIFF_CHARS);
		truncated = true;
	}
	return { text, truncated };
}

/** Build a bounded, redacted diagnostic artifact from a validated artifact. */
export function createDiagnosticArtifact(artifactInput: EvidenceArtifact): DiagnosticArtifact {
	const artifact = validateEvidenceArtifact(artifactInput);
	const payload = artifact.payload;
	const diff = buildDiagnosticDiff(payload);
	let truncated = diff.truncated;
	if (payload.files.length > MAX_DIAGNOSTIC_FILES) truncated = true;
	if (payload.commands.length > MAX_DIAGNOSTIC_COMMANDS) truncated = true;
	if (payload.verdicts.length > MAX_DIAGNOSTIC_VERDICTS) truncated = true;
	if (payload.loadObservations.length > MAX_DIAGNOSTIC_OBSERVATIONS) truncated = true;

	let diagnostic: DiagnosticArtifact = {
		schema: STRICT_DIAGNOSTIC_SCHEMA,
		authoritative: false,
		replayable: false,
		purpose: "diagnostic-only-not-a-replay-source",
		sourceArtifactDigest: artifact.digest,
		candidate: {
			id: payload.candidate.id,
			base: payload.candidate.base,
			head: payload.candidate.head,
			policyDigest: sanitizeBounded(payload.candidate.policyDigest, 256),
		},
		versions: {
			node: sanitizeBounded(payload.versions.node, 64),
			platform: sanitizeBounded(payload.versions.platform, 64),
			arch: sanitizeBounded(payload.versions.arch, 64),
			toolVersion: sanitizeBounded(payload.versions.toolVersion, 128),
			policyVersion: sanitizeBounded(payload.versions.policyVersion, 128),
		},
		environmentDigest: payload.environmentDigest,
		files: payload.files.slice(0, MAX_DIAGNOSTIC_FILES).map((entry) => ({
			...entry,
			path: sanitizeBounded(entry.path, 512),
		})),
		commands: payload.commands.slice(0, MAX_DIAGNOSTIC_COMMANDS).map((spec) => {
			let args = spec.args.slice(0, 16).map((arg) => sanitizeBounded(arg, 256));
			if (spec.args.length > 16) {
				args = [
					...spec.args.slice(0, 15).map((arg) => sanitizeBounded(arg, 256)),
					"[args truncated]",
				];
				truncated = true;
			}
			return {
				id: sanitizeBounded(spec.id, 128),
				executable: sanitizeBounded(spec.executable, 256),
				args,
				cwd: sanitizeBounded(spec.cwd, 256),
				timeoutMs: spec.timeoutMs,
				maxOutputBytes: spec.maxOutputBytes,
				expectedTests: spec.expectedTests === null ? null : sanitizeBounded(spec.expectedTests, 256),
				successPattern: spec.successPattern === null ? null : sanitizeBounded(spec.successPattern, 512),
			};
		}),
		loadObservations: payload.loadObservations.slice(0, MAX_DIAGNOSTIC_OBSERVATIONS).map((entry) => ({
			...entry,
			phase: sanitizeBounded(entry.phase, 64),
			metric: sanitizeBounded(entry.metric, 128),
			unit: sanitizeBounded(entry.unit, 32),
		})),
		verdicts: payload.verdicts.slice(0, MAX_DIAGNOSTIC_VERDICTS).map((verdict) => ({
			subject: sanitizeBounded(verdict.subject, 256),
			commandId: verdict.commandId,
			status: verdict.status,
			exitCode: verdict.exitCode,
			outputDigest: verdict.outputDigest,
			summary: verdict.summary === null ? null : sanitizeBounded(verdict.summary, 500),
		})),
		diffPreview: diff.text,
		redaction: {
			applied: "redactSecrets+worker-redaction",
			rawPatchIncluded: false,
		},
		bounds: {
			maxBytes: MAX_DIAGNOSTIC_BYTES,
			maxDiffChars: MAX_DIAGNOSTIC_DIFF_CHARS,
			truncated,
		},
	};

	const byteLength = () => Buffer.byteLength(`${canonicalJson(diagnostic)}\n`, "utf8");
	while (byteLength() > MAX_DIAGNOSTIC_BYTES) {
		if (diagnostic.diffPreview.length > 0) {
			diagnostic = {
				...diagnostic,
				diffPreview: diagnostic.diffPreview.slice(0, Math.floor(diagnostic.diffPreview.length / 2)),
				bounds: { ...diagnostic.bounds, truncated: true },
			};
			continue;
		}
		if (diagnostic.files.length > 1) {
			diagnostic = {
				...diagnostic,
				files: diagnostic.files.slice(0, Math.max(1, Math.floor(diagnostic.files.length / 2))),
				bounds: { ...diagnostic.bounds, truncated: true },
			};
			continue;
		}
		if (diagnostic.commands.length > 0) {
			diagnostic = {
				...diagnostic,
				commands: diagnostic.commands.slice(0, Math.max(0, diagnostic.commands.length - 1)),
				bounds: { ...diagnostic.bounds, truncated: true },
			};
			continue;
		}
		if (diagnostic.verdicts.length > 0) {
			diagnostic = {
				...diagnostic,
				verdicts: diagnostic.verdicts.slice(0, Math.max(0, diagnostic.verdicts.length - 1)),
				bounds: { ...diagnostic.bounds, truncated: true },
			};
			continue;
		}
		if (diagnostic.loadObservations.length > 0) {
			diagnostic = {
				...diagnostic,
				loadObservations: diagnostic.loadObservations.slice(0, Math.max(0, diagnostic.loadObservations.length - 1)),
				bounds: { ...diagnostic.bounds, truncated: true },
			};
			continue;
		}
		if (diagnostic.files.length > 0) {
			diagnostic = {
				...diagnostic,
				files: diagnostic.files.slice(1),
				bounds: { ...diagnostic.bounds, truncated: true },
			};
			continue;
		}
		fail("diagnostic cannot fit within supported bound", "EVIDENCE_OVERSIZED");
	}
	return diagnostic;
}

export interface StoredDiagnosticArtifact {
	diagnostic: DiagnosticArtifact;
	candidateId: string;
	digest: string;
	path: string;
	byteLength: number;
}

/** Store a separate write-once bounded redacted diagnostic artifact. */
export function storeDiagnosticArtifact(
	storeDir: string,
	artifactInput: EvidenceArtifact,
): StoredDiagnosticArtifact {
	const artifact = validateEvidenceArtifact(artifactInput);
	const diagnostic = createDiagnosticArtifact(artifact);
	const bytes = Buffer.from(`${canonicalJson(diagnostic)}\n`, "utf8");
	if (bytes.length > MAX_DIAGNOSTIC_BYTES) {
		fail("diagnostic exceeds supported size bound", "EVIDENCE_OVERSIZED");
	}
	const storeAbs = ensurePrivateRoot(storeDir, true);
	if (!storeAbs) fail("private store unavailable", "EVIDENCE_IO");
	const diagnosticsDir = ensurePrivateSubdir(storeAbs, "diagnostics");
	const finalPath = writeOnceFile(diagnosticsDir, `${artifact.payload.candidate.id}.json`, bytes);
	return {
		diagnostic,
		candidateId: artifact.payload.candidate.id,
		digest: sha256(canonicalJson(diagnostic)),
		path: finalPath,
		byteLength: bytes.length,
	};
}

// ---------------------------------------------------------------------------
// Replay in a clean disposable checkout
// ---------------------------------------------------------------------------

export interface ReplayCommandContext {
	candidateId: string;
	cwd: string;
	destination: string;
	artifactDigest: string;
}

export interface ReplayCommandOutcome {
	status: EvidenceVerdictStatus;
	exitCode: number | null;
	outputDigest?: string | null;
	summary?: string | null;
}

export interface ReplayCommandRecord {
	id: string;
	status: EvidenceVerdictStatus;
	exitCode: number | null;
	outputDigest: string | null;
	matched: boolean | null;
}

export interface ReplayVerdictMismatch {
	commandId: string;
	expectedStatus: EvidenceVerdictStatus | null;
	observedStatus: EvidenceVerdictStatus;
	expectedExitCode: number | null;
	observedExitCode: number | null;
}

export interface ReplayVerification {
	commands: ReplayCommandRecord[];
	mismatches: ReplayVerdictMismatch[];
	matched: boolean;
}

export interface ReplayEvidenceOptions {
	sourceRepo: string;
	workRoot: string;
	exec?: (spec: EvidenceCommandSpec, context: ReplayCommandContext) => ReplayCommandOutcome | Promise<ReplayCommandOutcome>;
	keepCheckout?: boolean;
}

export type EvidenceReplayResult =
	| {
		status: "missing";
		candidateId: string;
	}
	| {
		status: "quarantined";
		candidateId: string;
		report: QuarantineReport;
		reportPath: string;
	}
	| {
		status: "failed";
		candidateId: string;
		reason: "replay-failed";
		message: string;
	}
	| {
		status: "identity-only";
		candidateId: string;
		reproducedIdentity: true;
		verification: { status: "not-run"; commands: string[] };
		checkoutPath?: string;
	}
	| {
		status: "ok" | "mismatch";
		candidateId: string;
		reproducedIdentity: true;
		verification: ReplayVerification;
		checkoutPath?: string;
	};

function normalizeReplayOutcome(raw: unknown): {
	status: EvidenceVerdictStatus;
	exitCode: number | null;
	outputDigest: string | null;
} {
	if (!isPlainObject(raw)) {
		return { status: "unverified", exitCode: null, outputDigest: null };
	}
	const status = typeof raw.status === "string" && VERDICT_STATUSES.has(raw.status)
		? raw.status as EvidenceVerdictStatus
		: "unverified";
	const exitCode = typeof raw.exitCode === "number" && Number.isInteger(raw.exitCode)
		? raw.exitCode
		: null;
	const outputDigest = typeof raw.outputDigest === "string" && SHA256_RE.test(raw.outputDigest)
		? raw.outputDigest
		: null;
	if (status === "passed" && (exitCode !== 0 || !outputDigest)) {
		return { status: "unverified", exitCode, outputDigest };
	}
	return { status, exitCode, outputDigest };
}

function cleanupDir(dir: string): void {
	try {
		fs.rmSync(dir, { recursive: true, force: true });
	} catch {
		// Best-effort cleanup of the disposable checkout.
	}
}

/**
 * Validate the pinned artifact, materialize it in a fresh disposable checkout,
 * verify the reproduced identity, and optionally run declared commands through
 * the caller's controlled verifier to compare recorded verdicts. A mismatch,
 * corruption, or stale reference is rejected, never repaired.
 */
export async function replayEvidenceArtifact(
	storeDir: string,
	pinInput: EvidencePin,
	options: ReplayEvidenceOptions,
): Promise<EvidenceReplayResult> {
	const pin = validatePin(pinInput);
	const loaded = readEvidenceArtifact(storeDir, pin);
	if (loaded.status === "missing") {
		return { status: "missing", candidateId: pin.candidateId };
	}
	if (loaded.status === "quarantined") {
		return {
			status: "quarantined",
			candidateId: pin.candidateId,
			report: loaded.report,
			reportPath: loaded.reportPath,
		};
	}
	assertPlainObject(options, "replay options");
	if (typeof options.sourceRepo !== "string" || !options.sourceRepo.trim()) {
		return { status: "failed", candidateId: pin.candidateId, reason: "replay-failed", message: "source repository required" };
	}
	if (typeof options.workRoot !== "string" || !options.workRoot.trim()) {
		return { status: "failed", candidateId: pin.candidateId, reason: "replay-failed", message: "work root required" };
	}
	let workRootAbs: string;
	try {
		workRootAbs = fs.realpathSync(options.workRoot);
		if (!fs.lstatSync(workRootAbs).isDirectory()) throw new Error("not a directory");
	} catch {
		return { status: "failed", candidateId: pin.candidateId, reason: "replay-failed", message: "work root is not an accessible directory" };
	}

	let tempDir: string | null = null;
	let shouldCleanup = true;
	const keepCheckout = options.keepCheckout === true;
	let artifact = loaded.artifact;
	const storeAbs = ensurePrivateRoot(storeDir, false);
	const quarantineArtifact = (reason: QuarantineReason): EvidenceReplayResult => {
		if (!storeAbs) {
			return { status: "failed", candidateId: pin.candidateId, reason: "replay-failed", message: "private store unavailable" };
		}
		let observedDigest: string | null = null;
		try {
			observedDigest = sha256(fs.readFileSync(loaded.path));
		} catch {
			observedDigest = null;
		}
		const recorded = recordQuarantine(storeAbs, {
			candidateId: pin.candidateId,
			expectedDigest: pin.digest,
			observedDigest,
			declaredDigest: artifact.digest,
			reason,
		});
		return {
			status: "quarantined",
			candidateId: pin.candidateId,
			report: recorded.report,
			reportPath: recorded.reportPath,
		};
	};

	try {
		tempDir = fs.mkdtempSync(path.join(workRootAbs, "replay-"));
		const destination = path.join(tempDir, "candidate");
		let replayed: CandidateSnapshot;
		try {
			replayed = materializeCandidate(artifact.payload.snapshot, destination, options.sourceRepo);
		} catch (error) {
			const message = sanitizeBounded(error instanceof Error ? error.message : String(error), 300);
			if (/not found|unavailable|base unavailable/iu.test(message)) {
				return quarantineArtifact("stale");
			}
			if (/not inside a git worktree|does not exist|destination|invalid/iu.test(message)) {
				return { status: "failed", candidateId: pin.candidateId, reason: "replay-failed", message };
			}
			return { status: "failed", candidateId: pin.candidateId, reason: "replay-failed", message };
		}
		if (
			replayed.id !== artifact.payload.candidate.id ||
			canonicalJson(replayed) !== canonicalJson(artifact.payload.snapshot)
		) {
			return quarantineArtifact("candidate-mismatch");
		}
		const commandIds = artifact.payload.commands.map((spec) => spec.id);
		if (commandIds.length === 0 || typeof options.exec !== "function") {
			const keepPath = keepCheckout ? destination : undefined;
			if (keepPath) shouldCleanup = false;
			return {
				status: "identity-only",
				candidateId: pin.candidateId,
				reproducedIdentity: true,
				verification: { status: "not-run", commands: commandIds },
				...(keepPath ? { checkoutPath: keepPath } : {}),
			};
		}
		const records: ReplayCommandRecord[] = [];
		const mismatches: ReplayVerdictMismatch[] = [];
		for (const spec of artifact.payload.commands) {
			let outcome: ReplayCommandOutcome;
			try {
				outcome = await options.exec(spec, {
					candidateId: pin.candidateId,
					cwd: destination,
					destination,
					artifactDigest: artifact.digest,
				});
			} catch {
				outcome = { status: "unverified", exitCode: null, outputDigest: null };
			}
			const normalized = normalizeReplayOutcome(outcome);
			const expected = artifact.payload.verdicts.find((verdict) => verdict.commandId === spec.id) ?? null;
			let matched: boolean | null = null;
			if (expected) {
				matched = normalized.status === expected.status
					&& (expected.exitCode === null ? true : normalized.exitCode === expected.exitCode);
				if (!matched) {
					mismatches.push({
						commandId: spec.id,
						expectedStatus: expected.status,
						observedStatus: normalized.status,
						expectedExitCode: expected.exitCode,
						observedExitCode: normalized.exitCode,
					});
				}
			} else {
				matched = false;
				mismatches.push({
					commandId: spec.id,
					expectedStatus: null,
					observedStatus: normalized.status,
					expectedExitCode: null,
					observedExitCode: normalized.exitCode,
				});
			}
			records.push({
				id: spec.id,
				status: normalized.status,
				exitCode: normalized.exitCode,
				outputDigest: normalized.outputDigest,
				matched,
			});
		}
		const matched = mismatches.length === 0;
		const keepPath = keepCheckout ? destination : undefined;
		if (keepPath) shouldCleanup = false;
		return {
			status: matched ? "ok" : "mismatch",
			candidateId: pin.candidateId,
			reproducedIdentity: true,
			verification: { commands: records, mismatches, matched },
			...(keepPath ? { checkoutPath: keepPath } : {}),
		};
	} finally {
		if (tempDir && shouldCleanup) cleanupDir(tempDir);
	}
}
