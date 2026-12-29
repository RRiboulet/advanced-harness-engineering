/**
 * W3-R1 candidate identity (strict opt-in only).
 *
 * A candidate binds base/HEAD commits, policy digest, staged index changes and
 * unstaged/untracked worktree state (actual bytes, modes, symlinks, deletions)
 * into one deterministic digest. Records hold actual bytes only for changed
 * paths; unchanged HEAD content is replayed from the trusted local repository.
 *
 * Limitations: ignored/empty-untracked-directory content, submodules/nested
 * repositories, unmerged/conflicted indexes, intent-to-add, skip-worktree or
 * assume-unchanged flags, non-UTF-8 paths, and non-regular worktree nodes are
 * unsupported and rejected. Tracked unstaged detection relies on Git status
 * (with stat checks); a stat-preserving edit that Git itself considers clean
 * is outside this helper. Committed base..HEAD deltas stay in the repository;
 * only index/worktree changes are serialized here.
 */

import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import * as path from "node:path";

export const CANDIDATE_SNAPSHOT_VERSION = 1;
const MAX_RECORD_BYTES = 64 * 1024 * 1024;
const MAX_TOTAL_BYTES = 512 * 1024 * 1024;
const MAX_GIT_OUTPUT = 512 * 1024 * 1024;
const SAFE_GIT = [
	"-c", "core.fsmonitor=false",
	"-c", "core.hooksPath=/dev/null",
	"-c", "diff.external=",
	"-c", "status.renames=false",
	"--no-optional-locks",
];

export interface CandidateFileRecord {
	layer: "index" | "worktree";
	path: string;
	kind: "file" | "symlink";
	mode: "100644" | "100755" | "120000";
	data: string;
	sha256: string;
	untracked?: true;
}

export interface CandidateDeleteRecord {
	layer: "index" | "worktree";
	path: string;
	kind: "deleted";
}

export type CandidateRecord = CandidateFileRecord | CandidateDeleteRecord;

export interface CandidateSnapshot {
	version: 1;
	id: string;
	base: string;
	head: string;
	policyDigest: string;
	index: CandidateRecord[];
	worktree: CandidateRecord[];
}

interface IndexEntry {
	mode: "100644" | "100755" | "120000";
	oid: string;
}

function fail(message: string): never {
	throw new Error(message);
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

function snapshotId(snapshot: Omit<CandidateSnapshot, "id">): string {
	return sha256(canonicalJson({
		version: snapshot.version,
		base: snapshot.base,
		head: snapshot.head,
		policyDigest: snapshot.policyDigest,
		index: snapshot.index,
		worktree: snapshot.worktree,
	}));
}

function gitRun(
	cwd: string,
	args: string[],
	options: { input?: string | Buffer; buffer?: boolean; allowFailure?: boolean } = {},
) {
	const result = spawnSync("git", [...SAFE_GIT, ...args], {
		cwd,
		input: options.input,
		encoding: options.buffer ? "buffer" : "utf8",
		maxBuffer: MAX_GIT_OUTPUT,
		stdio: ["pipe", "pipe", "pipe"],
	});
	if (result.error) fail(`candidate: git unavailable (${result.error.message})`);
	if (result.status !== 0 && !options.allowFailure) {
		const stderr = options.buffer
			? Buffer.from(result.stderr as Buffer).toString("utf8")
			: String(result.stderr ?? "");
		fail(`candidate: git ${args[0]} failed (${result.status}): ${stderr.trim().slice(0, 300)}`);
	}
	return result;
}

function gitText(cwd: string, args: string[]): string;
function gitText(cwd: string, args: string[], allowFailure: true): string;
function gitText(cwd: string, args: string[], allowFailure = false): string {
	const result = gitRun(cwd, args, { allowFailure });
	return result.status === 0 ? String(result.stdout ?? "") : "";
}

function gitBuffer(cwd: string, args: string[]): Buffer {
	return Buffer.from(gitRun(cwd, args, { buffer: true }).stdout as Buffer);
}

/** True when the path is a supported Git path relative to the worktree root. */
function assertSafePath(rel: unknown): asserts rel is string {
	if (typeof rel !== "string" || !rel || rel.includes("\0") || rel.includes("\\") || rel.startsWith("/")) {
		fail("candidate: unsafe path in snapshot");
	}
	if (/^[A-Za-z]:/.test(rel)) fail("candidate: unsafe path in snapshot");
	for (const segment of rel.split("/")) {
		if (!segment || segment === "." || segment === ".." || segment.toLowerCase() === ".git") {
			fail("candidate: unsafe path in snapshot");
		}
	}
}

function decodeUtf8(buffer: Buffer, label: string): string {
	try {
		return new TextDecoder("utf-8", { fatal: true }).decode(buffer);
	} catch {
		fail(`candidate: unsupported non-UTF-8 ${label}`);
	}
}

function splitNul(text: string): string[] {
	const records = text.split("\0");
	if (records.length > 0 && records[records.length - 1] === "") records.pop();
	return records;
}

function parseMode(mode: string): IndexEntry["mode"] {
	if (mode === "100644" || mode === "100755" || mode === "120000") return mode;
	if (mode === "160000") fail("candidate: unsupported submodule/gitlink entry");
	fail(`candidate: unsupported file mode ${mode}`);
}

function assertOid(oid: string): string {
	if (!/^[0-9a-f]{40,64}$/.test(oid)) fail("candidate: invalid object id");
	return oid;
}

function resolveRepo(cwd: string): string {
	if (typeof cwd !== "string" || !cwd.trim()) fail("candidate: worktree path required");
	let abs: string;
	try {
		abs = fs.realpathSync(path.resolve(cwd));
	} catch {
		fail("candidate: worktree path does not exist");
	}
	if (gitText(abs, ["rev-parse", "--is-inside-work-tree"], true).trim() !== "true") {
		fail("candidate: not inside a git worktree");
	}
	const rootRaw = gitText(abs, ["rev-parse", "--show-toplevel"]).trim();
	if (!rootRaw) fail("candidate: unable to resolve repository root");
	const root = fs.realpathSync(rootRaw);
	for (const name of ["index.lock", "MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "BISECT_LOG", "rebase-merge", "rebase-apply"]) {
		const statePath = path.resolve(root, gitText(root, ["rev-parse", "--git-path", name]).trim());
		if (fs.existsSync(statePath)) fail(`candidate: unsupported repository state (${name})`);
	}
	return root;
}

function resolveCommit(root: string, ref: string, label: string): string {
	if (typeof ref !== "string") fail(`candidate: invalid ${label}`);
	const clean = ref.trim();
	if (!clean || clean.includes("\0") || clean.startsWith("-")) fail(`candidate: invalid ${label}`);
	const result = gitRun(root, ["rev-parse", "--verify", `${clean}^{commit}`], { allowFailure: true });
	const oid = result.status === 0 ? String(result.stdout ?? "").trim() : "";
	if (!/^[0-9a-f]{40,64}$/.test(oid)) fail(`candidate: invalid ${label}`);
	return oid;
}

function hasCommit(root: string, oid: string): boolean {
	assertOid(oid);
	return gitRun(root, ["cat-file", "-e", `${oid}^{commit}`], { allowFailure: true }).status === 0;
}

function parseIndex(raw: Buffer): Map<string, IndexEntry> {
	const entries = new Map<string, IndexEntry>();
	const records = splitNul(decodeUtf8(raw, "index paths"));
	for (const record of records) {
		const tab = record.indexOf("\t");
		if (tab < 0) fail("candidate: malformed index entries");
		const [mode, oid, stage] = record.slice(0, tab).split(" ");
		const rel = record.slice(tab + 1);
		if (stage !== "0") fail("candidate: unsupported unmerged index");
		assertSafePath(rel);
		if (entries.has(rel)) fail("candidate: duplicate index entry");
		entries.set(rel, { mode: parseMode(mode ?? ""), oid: assertOid(oid ?? "") });
	}
	return entries;
}

function parseIndexFlags(raw: Buffer): Set<string> {
	const flags = new Set<string>();
	for (const record of splitNul(decodeUtf8(raw, "index flags"))) {
		if (record.length < 3 || record[1] !== " ") fail("candidate: malformed index flags");
		const tag = record[0];
		const rel = record.slice(2);
		assertSafePath(rel);
		if (tag !== "H") fail("candidate: unsupported index flags (skip-worktree/assume-unchanged)");
		flags.add(rel);
	}
	return flags;
}

function parseTree(raw: Buffer): Map<string, IndexEntry> {
	const entries = new Map<string, IndexEntry>();
	for (const record of splitNul(decodeUtf8(raw, "tree paths"))) {
		const tab = record.indexOf("\t");
		if (tab < 0) fail("candidate: malformed tree entries");
		const [mode, type, oid] = record.slice(0, tab).split(" ");
		const rel = record.slice(tab + 1);
		if (type !== "blob") fail("candidate: unsupported submodule/non-blob tree entry");
		assertSafePath(rel);
		if (entries.has(rel)) fail("candidate: duplicate tree entry");
		entries.set(rel, { mode: parseMode(mode ?? ""), oid: assertOid(oid ?? "") });
	}
	return entries;
}

function parseStatus(raw: Buffer): { xy: string; path: string }[] {
	const entries: { xy: string; path: string }[] = [];
	for (const record of splitNul(decodeUtf8(raw, "status paths"))) {
		if (record.length < 4 || record[2] !== " ") fail("candidate: malformed status entry");
		const xy = record.slice(0, 2);
		const rel = record.slice(3);
		if (xy === "!!") continue;
		if (xy.includes("U") || xy === "AA" || xy === "DD") fail("candidate: unsupported unmerged index state");
		if (xy[0] === "R" || xy[0] === "C" || xy[1] === "R" || xy[1] === "C") {
			fail("candidate: unsupported rename/copy status");
		}
		if (rel.endsWith("/")) fail("candidate: unsupported untracked directory or nested repository");
		assertSafePath(rel);
		entries.push({ xy, path: rel });
	}
	return entries;
}

function catBlob(root: string, oid: string): Buffer {
	assertOid(oid);
	const bytes = gitBuffer(root, ["cat-file", "blob", oid]);
	if (bytes.length > MAX_RECORD_BYTES) fail("candidate: file exceeds supported size limit");
	return bytes;
}

type WorktreeState =
	| { kind: "missing" }
	| { kind: "file"; mode: "100644" | "100755"; bytes: Buffer; fingerprint: string }
	| { kind: "symlink"; mode: "120000"; bytes: Buffer; fingerprint: string };

function statFingerprint(stat: fs.BigIntStats): string {
	return `${stat.dev}:${stat.ino}:${stat.mode}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

function lstatPath(abs: string): fs.BigIntStats | null {
	try {
		return fs.lstatSync(abs, { bigint: true });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		fail(`candidate: unable to inspect worktree path (${(error as Error).message})`);
	}
}

function readWorktreeState(root: string, rel: string): WorktreeState {
	const abs = path.resolve(root, rel);
	const before = lstatPath(abs);
	if (!before) return { kind: "missing" };
	const beforeFingerprint = statFingerprint(before);
	if (before.isSymbolicLink()) {
		const bytes = fs.readlinkSync(abs, { encoding: "buffer" });
		const after = lstatPath(abs);
		if (!after || statFingerprint(after) !== beforeFingerprint) fail("candidate: racy worktree mutation");
		return { kind: "symlink", mode: "120000", bytes, fingerprint: beforeFingerprint };
	}
	if (!before.isFile()) fail("candidate: unsupported non-regular worktree node");
	if (before.size > BigInt(MAX_RECORD_BYTES)) fail("candidate: file exceeds supported size limit");
	let fd: number | null = null;
	let bytes: Buffer;
	try {
		fd = fs.openSync(abs, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
		bytes = fs.readFileSync(fd);
	} catch {
		fail("candidate: racy worktree mutation");
	} finally {
		if (fd !== null) fs.closeSync(fd);
	}
	const after = lstatPath(abs);
	if (!after || statFingerprint(after) !== beforeFingerprint) fail("candidate: racy worktree mutation");
	const mode = (before.mode & 0o111n) !== 0n ? "100755" : "100644";
	return { kind: "file", mode, bytes, fingerprint: beforeFingerprint };
}

function fingerprintPath(root: string, rel: string): string {
	const stat = lstatPath(path.resolve(root, rel));
	return stat ? statFingerprint(stat) : "missing";
}

function bytesFromBase64(value: unknown): Buffer {
	if (typeof value !== "string") fail("candidate: invalid snapshot record data");
	if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) {
		fail("candidate: invalid snapshot record data");
	}
	const bytes = Buffer.from(value, "base64");
	if (bytes.toString("base64") !== value) fail("candidate: invalid snapshot record data");
	return bytes;
}

function buildRecord(
	layer: "index" | "worktree",
	rel: string,
	kind: "file" | "symlink",
	mode: CandidateFileRecord["mode"],
	bytes: Buffer,
	untracked: boolean,
	state: { total: number },
): CandidateFileRecord {
	if (bytes.length > MAX_RECORD_BYTES) fail("candidate: file exceeds supported size limit");
	state.total += bytes.length;
	if (state.total > MAX_TOTAL_BYTES) fail("candidate: candidate exceeds supported size limit");
	return {
		layer,
		path: rel,
		kind,
		mode,
		data: bytes.toString("base64"),
		sha256: sha256(bytes),
		...(untracked ? { untracked: true as const } : {}),
	};
}

function indexKind(entry: IndexEntry): { kind: "file" | "symlink"; mode: CandidateFileRecord["mode"] } {
	if (entry.mode === "120000") return { kind: "symlink", mode: "120000" };
	return { kind: "file", mode: entry.mode };
}

export function captureCandidate(cwd: string, base: string, policyDigest: string): CandidateSnapshot {
	if (typeof policyDigest !== "string" || !policyDigest.trim()) fail("candidate: policy digest required");
	const policy = policyDigest.trim();
	const root = resolveRepo(cwd);
	const head = resolveCommit(root, "HEAD", "HEAD");
	const resolvedBase = resolveCommit(root, base, "base revision");
	const statusRaw = gitBuffer(root, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames"]);
	const indexRaw = gitBuffer(root, ["ls-files", "--stage", "-z"]);
	const flagsRaw = gitBuffer(root, ["ls-files", "-v", "-z"]);
	const treeRaw = gitBuffer(root, ["ls-tree", "-r", "-z", "--full-tree", head]);
	const indexEntries = parseIndex(indexRaw);
	const flagPaths = parseIndexFlags(flagsRaw);
	if (flagPaths.size !== indexEntries.size || [...flagPaths].some((rel) => !indexEntries.has(rel))) {
		fail("candidate: unsupported index flags");
	}
	const headEntries = parseTree(treeRaw);
	const statusEntries = parseStatus(statusRaw);
	const state = { total: 0 };
	const blobCache = new Map<string, Buffer>();
	const getBlob = (oid: string) => {
		const cached = blobCache.get(oid);
		if (cached) return cached;
		const bytes = catBlob(root, oid);
		blobCache.set(oid, bytes);
		return bytes;
	};

	const index: CandidateRecord[] = [];
	const allPaths = [...new Set([...headEntries.keys(), ...indexEntries.keys()])].sort();
	for (const rel of allPaths) {
		const headEntry = headEntries.get(rel);
		const indexEntry = indexEntries.get(rel);
		if (!indexEntry) {
			index.push({ layer: "index", path: rel, kind: "deleted" });
			continue;
		}
		if (headEntry && headEntry.mode === indexEntry.mode && headEntry.oid === indexEntry.oid) continue;
		const bytes = getBlob(indexEntry.oid);
		const { kind, mode } = indexKind(indexEntry);
		index.push(buildRecord("index", rel, kind, mode, bytes, false, state));
	}

	const worktreeMap = new Map<string, CandidateRecord>();
	const fingerprints = new Map<string, string>();
	const processWorktreePath = (rel: string, untracked: boolean) => {
		const indexEntry = indexEntries.get(rel);
		const readState = readWorktreeState(root, rel);
		fingerprints.set(rel, readState.kind === "missing" ? "missing" : readState.fingerprint);
		if (readState.kind === "missing") {
			if (untracked) fail("candidate: racy untracked file disappeared during capture");
			if (indexEntry) worktreeMap.set(rel, { layer: "worktree", path: rel, kind: "deleted" });
			return;
		}
		if (untracked && indexEntry) fail("candidate: untracked path is present in the index");
		if (indexEntry) {
			const entry = indexKind(indexEntry);
			const indexBytes = getBlob(indexEntry.oid);
			if (entry.kind === readState.kind && entry.mode === readState.mode && indexBytes.equals(readState.bytes)) {
				return;
			}
			worktreeMap.set(rel, buildRecord(
				"worktree", rel, readState.kind, readState.mode, readState.bytes, false, state,
			));
			return;
		}
		worktreeMap.set(rel, buildRecord(
			"worktree", rel, readState.kind, readState.mode, readState.bytes, true, state,
		));
	};

	for (const { xy, path: rel } of statusEntries) {
		if (xy === "??") {
			processWorktreePath(rel, true);
			continue;
		}
		if (xy[1] === "A") fail("candidate: unsupported intent-to-add entry");
		if (xy[1] === " ") continue;
		if (xy[1] === "D") {
			const indexEntry = indexEntries.get(rel);
			if (indexEntry) worktreeMap.set(rel, { layer: "worktree", path: rel, kind: "deleted" });
			fingerprints.set(rel, "missing");
			continue;
		}
		processWorktreePath(rel, false);
	}

	// Reject concurrent mutation of HEAD/index/status or observed worktree paths.
	if (gitBuffer(root, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames"]).compare(statusRaw) !== 0) {
		fail("candidate: racy repository status change during capture");
	}
	if (gitBuffer(root, ["ls-files", "--stage", "-z"]).compare(indexRaw) !== 0) {
		fail("candidate: racy index change during capture");
	}
	if (gitBuffer(root, ["ls-files", "-v", "-z"]).compare(flagsRaw) !== 0) {
		fail("candidate: racy index flags change during capture");
	}
	if (resolveCommit(root, "HEAD", "HEAD") !== head) fail("candidate: racy HEAD change during capture");
	for (const [rel, fingerprint] of fingerprints) {
		if (fingerprintPath(root, rel) !== fingerprint) fail("candidate: racy worktree mutation during capture");
	}

	const worktree = [...worktreeMap.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
	const payload: Omit<CandidateSnapshot, "id"> = {
		version: CANDIDATE_SNAPSHOT_VERSION,
		base: resolvedBase,
		head,
		policyDigest: policy,
		index,
		worktree,
	};
	return { ...payload, id: snapshotId(payload) };
}

function validateSnapshot(input: unknown): CandidateSnapshot {
	if (!input || typeof input !== "object" || Array.isArray(input)) fail("candidate: invalid snapshot");
	const snapshot = input as Partial<CandidateSnapshot>;
	if (snapshot.version !== CANDIDATE_SNAPSHOT_VERSION) fail("candidate: unsupported snapshot version");
	if (typeof snapshot.id !== "string" || !/^[0-9a-f]{64}$/.test(snapshot.id)) {
		fail("candidate: snapshot identity missing");
	}
	if (typeof snapshot.base !== "string" || !/^[0-9a-f]{40,64}$/.test(snapshot.base)) {
		fail("candidate: invalid snapshot base");
	}
	if (typeof snapshot.head !== "string" || !/^[0-9a-f]{40,64}$/.test(snapshot.head)) {
		fail("candidate: invalid snapshot head");
	}
	if (typeof snapshot.policyDigest !== "string" || !snapshot.policyDigest.trim()) {
		fail("candidate: invalid snapshot policy digest");
	}
	if (!Array.isArray(snapshot.index) || !Array.isArray(snapshot.worktree)) {
		fail("candidate: invalid snapshot records");
	}
	let total = 0;
	const writePaths: string[] = [];
	const validateList = (list: unknown[], layer: "index" | "worktree") => {
		let previous = "";
		for (const item of list) {
			if (!item || typeof item !== "object" || Array.isArray(item)) fail("candidate: invalid snapshot record");
			const record = item as Record<string, unknown>;
			if (record.layer !== layer) fail("candidate: snapshot record layer mismatch");
			assertSafePath(record.path);
			if (previous && record.path <= previous) fail("candidate: snapshot records are not canonical");
			previous = record.path;
			if (record.kind === "deleted") continue;
			if (record.kind !== "file" && record.kind !== "symlink") fail("candidate: invalid snapshot record kind");
			const mode = record.mode;
			if (record.kind === "symlink" && mode !== "120000") fail("candidate: invalid snapshot symlink mode");
			if (record.kind === "file" && mode !== "100644" && mode !== "100755") {
				fail("candidate: invalid snapshot file mode");
			}
			if (layer === "index" && record.untracked !== undefined) fail("candidate: untracked index record");
			if (record.untracked !== undefined && record.untracked !== true) fail("candidate: invalid untracked record");
			const bytes = bytesFromBase64(record.data);
			if (bytes.length > MAX_RECORD_BYTES) fail("candidate: snapshot record exceeds size limit");
			total += bytes.length;
			if (total > MAX_TOTAL_BYTES) fail("candidate: snapshot exceeds size limit");
			if (typeof record.sha256 !== "string" || record.sha256 !== sha256(bytes)) {
				fail("candidate: snapshot record digest mismatch");
			}
			writePaths.push(record.path);
		}
	};
	validateList(snapshot.index, "index");
	validateList(snapshot.worktree, "worktree");
	const writeSet = new Set(writePaths);
	for (const rel of writePaths) {
		const parts = rel.split("/");
		for (let i = 1; i < parts.length; i += 1) {
			if (writeSet.has(parts.slice(0, i).join("/"))) fail("candidate: conflicting snapshot write paths");
		}
	}
	const normalized: CandidateSnapshot = {
		version: CANDIDATE_SNAPSHOT_VERSION,
		id: snapshot.id,
		base: snapshot.base,
		head: snapshot.head,
		policyDigest: snapshot.policyDigest,
		index: snapshot.index as CandidateRecord[],
		worktree: snapshot.worktree as CandidateRecord[],
	};
	const expected = snapshotId({
		version: normalized.version,
		base: normalized.base,
		head: normalized.head,
		policyDigest: normalized.policyDigest,
		index: normalized.index,
		worktree: normalized.worktree,
	});
	if (expected !== normalized.id) fail("candidate: snapshot identity mismatch");
	return normalized;
}

function pruneEmptyParents(root: string, absPath: string): void {
	let current = path.dirname(absPath);
	while (current !== root && current.startsWith(root + path.sep)) {
		try {
			if (fs.readdirSync(current).length > 0) break;
			fs.rmdirSync(current);
		} catch {
			break;
		}
		current = path.dirname(current);
	}
}

function removeDestinationNode(root: string, rel: string): void {
	assertSafePath(rel);
	const parts = rel.split("/");
	let current = root;
	for (let i = 0; i < parts.length - 1; i += 1) {
		current = path.join(current, parts[i]);
		const stat = lstatPath(current);
		if (!stat) return;
		if (stat.isSymbolicLink() || !stat.isDirectory()) fail("candidate: destination path collision");
	}
	const abs = path.join(current, parts[parts.length - 1]);
	const stat = lstatPath(abs);
	if (!stat) return;
	if (stat.isDirectory()) fail("candidate: destination directory collision");
	fs.unlinkSync(abs);
	pruneEmptyParents(root, abs);
}

function writeDestinationNode(
	root: string,
	rel: string,
	kind: "file" | "symlink",
	mode: CandidateFileRecord["mode"],
	bytes: Buffer,
): void {
	assertSafePath(rel);
	const parts = rel.split("/");
	let current = root;
	for (let i = 0; i < parts.length - 1; i += 1) {
		const next = path.join(current, parts[i]);
		let stat = lstatPath(next);
		if (!stat) {
			try {
				fs.mkdirSync(next);
			} catch {
				fail("candidate: destination parent cannot be created");
			}
			stat = lstatPath(next);
		}
		if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) {
			fail("candidate: destination path collision");
		}
		current = next;
	}
	const abs = path.join(current, parts[parts.length - 1]);
	const existing = lstatPath(abs);
	if (existing) {
		if (existing.isDirectory()) fail("candidate: destination path collision");
		fs.unlinkSync(abs);
	}
	if (kind === "symlink") {
		fs.symlinkSync(bytes, abs);
		return;
	}
	const permissions = mode === "100755" ? 0o755 : 0o644;
	fs.writeFileSync(abs, bytes, { mode: permissions });
	fs.chmodSync(abs, permissions);
}

export function materializeCandidate(
	snapshotInput: CandidateSnapshot,
	destination: string,
	sourceRepo: string,
): CandidateSnapshot {
	const snapshot = validateSnapshot(snapshotInput);
	if (typeof destination !== "string" || !destination.trim()) fail("candidate: destination required");
	const sourceRoot = resolveRepo(sourceRepo);
	if (!hasCommit(sourceRoot, snapshot.head)) fail("candidate: snapshot head not found in source repository");
	if (!hasCommit(sourceRoot, snapshot.base)) fail("candidate: snapshot base not found in source repository");

	const destinationAbs = path.resolve(destination);
	let parentReal: string;
	try {
		parentReal = fs.realpathSync(path.dirname(destinationAbs));
	} catch {
		fail("candidate: destination parent does not exist");
	}
	const target = path.join(parentReal, path.basename(destinationAbs));
	if (!path.basename(destinationAbs)) fail("candidate: invalid destination");
	let destinationExists = false;
	try {
		fs.lstatSync(destinationAbs);
		destinationExists = true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") fail("candidate: invalid destination");
	}
	if (destinationExists) fail("candidate: destination already exists");
	if (target === sourceRoot || target.startsWith(sourceRoot + path.sep)) {
		fail("candidate: destination is inside the source repository");
	}
	if (sourceRoot === target || sourceRoot.startsWith(target + path.sep)) {
		fail("candidate: destination contains the source repository");
	}

	let created = false;
	try {
		fs.mkdirSync(target);
		created = true;
		gitRun(target, ["init", "-q", "--template="]);
		gitRun(target, ["config", "core.autocrlf", "false"]);
		gitRun(target, ["config", "core.filemode", "true"]);
		gitRun(target, ["config", "core.symlinks", "true"]);
		gitRun(target, ["fetch", "--no-tags", "--no-write-fetch-head", sourceRoot, snapshot.head]);
		if (!hasCommit(target, snapshot.base)) {
			const fetched = gitRun(
				target,
				["fetch", "--no-tags", "--no-write-fetch-head", sourceRoot, snapshot.base],
				{ allowFailure: true },
			);
			if (fetched.status !== 0 || !hasCommit(target, snapshot.base)) {
				fail("candidate: snapshot base unavailable for replay");
			}
		}
		if (!hasCommit(target, snapshot.head)) fail("candidate: snapshot head unavailable for replay");
		gitRun(target, ["update-ref", "--no-deref", "HEAD", snapshot.head]);

		const headTreeRaw = gitBuffer(sourceRoot, ["ls-tree", "-r", "-z", "--full-tree", snapshot.head]);
		const headEntries = parseTree(headTreeRaw);
		let materializedBytes = 0;
		for (const rel of [...headEntries.keys()].sort()) {
			const entry = headEntries.get(rel)!;
			const bytes = catBlob(sourceRoot, entry.oid);
			materializedBytes += bytes.length;
			if (materializedBytes > MAX_TOTAL_BYTES) fail("candidate: replay exceeds supported size limit");
			const { kind, mode } = indexKind(entry);
			writeDestinationNode(target, rel, kind, mode, bytes);
		}
		gitRun(target, ["read-tree", snapshot.head]);

		for (const record of snapshot.index) {
			if (record.kind === "deleted") {
				gitRun(target, ["update-index", "--force-remove", "--", record.path]);
				continue;
			}
			const bytes = bytesFromBase64(record.data);
			const hashed = gitRun(target, ["hash-object", "-w", "-t", "blob", "--stdin"], { input: bytes });
			const oid = String(hashed.stdout ?? "").trim();
			if (!/^[0-9a-f]{40,64}$/.test(oid)) fail("candidate: failed to write replayed index blob");
			gitRun(target, ["update-index", "--add", "--cacheinfo", record.mode, oid, record.path]);
		}

		const overrides = new Map(snapshot.worktree.map((record) => [record.path, record]));
		const desired = new Map<string, CandidateRecord>();
		for (const record of snapshot.index) {
			if (!overrides.has(record.path)) desired.set(record.path, record);
		}
		for (const record of snapshot.worktree) desired.set(record.path, record);
		const ordered = [...desired.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
		for (const record of ordered) {
			if (record.kind === "deleted") removeDestinationNode(target, record.path);
		}
		for (const record of ordered) {
			if (record.kind === "deleted") continue;
			writeDestinationNode(target, record.path, record.kind, record.mode, bytesFromBase64(record.data));
		}

		const replayed = captureCandidate(target, snapshot.base, snapshot.policyDigest);
		if (replayed.id !== snapshot.id) fail("candidate: materialized identity mismatch");
		return replayed;
	} catch (error) {
		if (created) {
			try {
				fs.rmSync(target, { recursive: true, force: true });
			} catch {
				// Best-effort cleanup of the disposable destination.
			}
		}
		throw error;
	}
}
