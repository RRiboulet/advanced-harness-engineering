/**
 * Ephemeral, lock-free shared worklog for multi-worker Pi sessions.
 *
 * Stored under `<git-common-dir>/pi-agents/worklog/<run-id>/` so sessions
 * across the main checkout and linked `.worktrees/<slug>` directories share
 * discoveries, decisions, dead ends, blockers, interface changes, and
 * checkpoints without mutating tracked repository files.
 *
 * No build step, strict ESM, no factory-time side effects or timers.
 */

import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, rename, rm, unlink, utimes } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { redactSecrets } from "./advisor.ts";
import {
	WORKSPACE_DIRNAME,
	isSafeId,
	resolveWorkspaceScope,
	writeJsonAtomic,
	type GitRun,
	type ScopeResult,
} from "./workspace.ts";

export { WORKSPACE_DIRNAME, isSafeId, resolveWorkspaceScope, writeJsonAtomic };

export const WORKLOG_VERSION = 1;
export const WORKLOG_DIRNAME = "worklog";
export const ENTRIES_DIRNAME = "entries";
export const CURSORS_DIRNAME = "cursors";
export const META_FILENAME = "meta.json";

export const DEFAULT_WORKLOG_TTL_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_WORKLOG_READ_LIMIT = 20;
export const MAX_WORKLOG_READ_LIMIT = 200;
export const MAX_WORKLOG_READ_DIGEST_BYTES = 16384;

const LOCK_RETRY_MS = 15;
const DEFAULT_LOCK_TIMEOUT_MS = 5_000;
const DEFAULT_LOCK_STALE_MS = 15_000;
const SWEEP_LOCK_TIMEOUT_MS = 150;
const O_NOFOLLOW = constants.O_NOFOLLOW ?? 0;

let tmpCounter = 0;

export const MAX_WORKLOG_SUMMARY_BYTES = 512;
export const MAX_WORKLOG_WHY_BYTES = 1024;
export const MAX_WORKLOG_SCOPE_ITEMS = 16;
export const MAX_WORKLOG_SCOPE_ITEM_BYTES = 256;
export const MAX_WORKLOG_EVIDENCE_ITEMS = 16;
export const MAX_WORKLOG_EVIDENCE_ITEM_BYTES = 512;
export const MAX_WORKLOG_ENTRY_BYTES = 4096;
export const MAX_WORKLOG_TODO_TAG_BYTES = 256;
export const MAX_WORKLOG_STREAM_BYTES = 256;
export const MAX_WORKLOG_META_BYTES = 4096;
export const MAX_WORKLOG_CURSOR_BYTES = 65536;
export const MAX_WORKLOG_LOCK_OWNER_BYTES = 1024;
export const MAX_WORKLOG_SCAN_ENTRIES = 1000;

export const WORKLOG_KINDS = [
	"discovery",
	"decision",
	"dead_end",
	"blocker",
	"interface_change",
	"checkpoint",
] as const;

export type WorklogKind = (typeof WORKLOG_KINDS)[number];

const WORKLOG_KIND_SET = new Set<string>(WORKLOG_KINDS);

export interface WorklogActor {
	sessionId: string;
	runId?: string;
	role?: string;
	branch: string;
	cwd: string;
}

export interface WorklogEntry {
	version: 1;
	id: string;
	ts: string;
	runId: string;
	actor: WorklogActor;
	kind: WorklogKind;
	scope: string[];
	summary: string;
	why?: string;
	evidence: string[];
	supersedes?: string;
}

export interface WorklogMeta {
	version: 1;
	runId: string;
	stream?: string;
	todoTag: string;
	seenTaggedTodo: boolean;
	closing: boolean;
	createdAt: number;
	updatedAt: number;
	ttlMs: number;
}

export interface WorklogCursor {
	version: 1;
	sessionId: string;
	lastId: string;
	lastIdBySession?: Record<string, string>;
	updatedAt: number;
}

// --- Path helpers -----------------------------------------------------------

function assertSafeId(value: string, label: string): string {
	if (typeof value !== "string" || !isSafeId(value)) {
		throw new Error(`unsafe worklog ${label}: ${JSON.stringify(value)}`);
	}
	return value;
}

export function worklogRootDir(registryDir: string): string {
	return join(registryDir, WORKLOG_DIRNAME);
}

export function worklogRunDir(registryDir: string, runId: string): string {
	return join(worklogRootDir(registryDir), assertSafeId(runId, "runId"));
}

export function worklogMetaPath(registryDir: string, runId: string): string {
	return join(worklogRunDir(registryDir, runId), META_FILENAME);
}

export function worklogEntriesDir(registryDir: string, runId: string): string {
	return join(worklogRunDir(registryDir, runId), ENTRIES_DIRNAME);
}

export function worklogCursorsDir(registryDir: string, runId: string): string {
	return join(worklogRunDir(registryDir, runId), CURSORS_DIRNAME);
}

export function worklogCursorPath(registryDir: string, runId: string, sessionId: string): string {
	return join(worklogCursorsDir(registryDir, runId), `${assertSafeId(sessionId, "sessionId")}.json`);
}

export async function resolveWorklogRegistryDir(cwd: string, run: GitRun): Promise<ScopeResult> {
	return resolveWorkspaceScope(cwd, run);
}

// --- Validation & JSON helpers ----------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function finiteNumber(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value);
}

function isStringArray(value: unknown): value is string[] {
	return Array.isArray(value) && value.every((item) => typeof item === "string");
}

async function assertNotSymlink(filePath: string, expectKind?: "dir" | "file"): Promise<void> {
	let st;
	try {
		st = await lstat(filePath);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
		throw error;
	}
	if (st.isSymbolicLink()) {
		throw new Error(`unsafe worklog symlink: ${filePath}`);
	}
	if (expectKind === "dir" && !st.isDirectory()) {
		throw new Error(`worklog path is not a directory: ${filePath}`);
	}
	if (expectKind === "file" && !st.isFile()) {
		throw new Error(`worklog path is not a regular file: ${filePath}`);
	}
}

async function assertSafeDirChain(dirs: string[]): Promise<void> {
	for (const dir of dirs) {
		await assertNotSymlink(dir, "dir");
	}
}

async function readJsonSafe(file: string, maxBytes = MAX_WORKLOG_CURSOR_BYTES): Promise<unknown | null> {
	let handle;
	try {
		const lst = await lstat(file);
		if (lst.isSymbolicLink() || !lst.isFile() || lst.size > maxBytes) {
			return null;
		}
		handle = await open(file, constants.O_RDONLY | O_NOFOLLOW);
		const fst = await handle.stat();
		if (!fst.isFile() || fst.size > maxBytes) {
			return null;
		}
		const text = await handle.readFile({ encoding: "utf8" });
		if (Buffer.byteLength(text, "utf8") > maxBytes) {
			return null;
		}
		return JSON.parse(text) as unknown;
	} catch {
		return null;
	} finally {
		if (handle) {
			await handle.close().catch(() => undefined);
		}
	}
}

async function writeJsonAtomicExistingDir(file: string, value: unknown, mode = 0o600): Promise<void> {
	const dir = dirname(file);
	await assertNotSymlink(dir, "dir");
	await assertNotSymlink(file, "file");
	const tmp = join(dir, `.${basename(file)}.${process.pid}.${tmpCounter++}.tmp`);
	const handle = await open(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | O_NOFOLLOW, mode);
	try {
		await handle.writeFile(`${JSON.stringify(value)}\n`, "utf8");
		await handle.sync();
	} catch (error) {
		await handle.close().catch(() => undefined);
		await unlink(tmp).catch(() => undefined);
		throw error;
	}
	await handle.close();
	try {
		await assertNotSymlink(file, "file");
		await rename(tmp, file);
	} catch (error) {
		await unlink(tmp).catch(() => undefined);
		throw error;
	}
}

async function assertWorklogRunExists(registryDir: string, runId: string): Promise<void> {
	await assertSafeDirChain([worklogRootDir(registryDir), worklogRunDir(registryDir, runId)]);
	const metaFile = worklogMetaPath(registryDir, runId);
	try {
		const st = await lstat(metaFile);
		if (st.isSymbolicLink()) {
			throw new Error(`unsafe worklog symlink: ${metaFile}`);
		}
		if (!st.isFile()) {
			throw new Error(`worklog run "${runId}" does not exist`);
		}
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT" || code === "ENOTDIR") {
			throw new Error(`worklog run "${runId}" does not exist`);
		}
		throw error;
	}
}

function runLockDir(registryDir: string, runId: string): string {
	return join(worklogRootDir(registryDir), `.lock-${assertSafeId(runId, "runId")}`);
}

function lockOwnerPath(dir: string): string {
	return join(dir, "owner.json");
}

async function breakStaleLock(dir: string, now: () => number, staleMs: number): Promise<void> {
	let info;
	try {
		info = await lstat(dir);
	} catch {
		return;
	}
	if (info.isSymbolicLink() || !info.isDirectory()) return;
	if (now() - info.mtimeMs <= staleMs) return;

	const owner = (await readJsonSafe(lockOwnerPath(dir), MAX_WORKLOG_LOCK_OWNER_BYTES)) as {
		token?: unknown;
		at?: unknown;
	} | null;
	if (owner && finiteNumber(owner.at) && now() - owner.at <= staleMs) return;

	// Re-verify inode, mtime, and owner token immediately before renaming to avoid
	// breaking a newly-acquired live lock if another process replaced it.
	try {
		const recheck = await lstat(dir);
		if (recheck.isSymbolicLink() || !recheck.isDirectory()) return;
		if (recheck.ino !== info.ino || recheck.dev !== info.dev || recheck.mtimeMs !== info.mtimeMs) return;
	} catch {
		return;
	}
	const recheckOwner = (await readJsonSafe(lockOwnerPath(dir), MAX_WORKLOG_LOCK_OWNER_BYTES)) as {
		token?: unknown;
	} | null;
	if ((recheckOwner?.token ?? undefined) !== (owner?.token ?? undefined)) return;

	const aside = `${dir}.stale.${process.pid}.${tmpCounter++}`;
	try {
		await rename(dir, aside);
	} catch {
		return;
	}
	await rm(aside, { recursive: true, force: true }).catch(() => undefined);
}

async function releaseRunLock(dir: string, token: string, expectedIno: number, expectedDev: number): Promise<void> {
	let info;
	try {
		info = await lstat(dir);
	} catch {
		return;
	}
	if (info.isSymbolicLink() || !info.isDirectory()) return;
	if (info.ino !== expectedIno || info.dev !== expectedDev) return;

	const owner = (await readJsonSafe(lockOwnerPath(dir), MAX_WORKLOG_LOCK_OWNER_BYTES)) as { token?: unknown } | null;
	if (!owner || owner.token !== token) return;

	try {
		const recheck = await lstat(dir);
		if (recheck.isSymbolicLink() || !recheck.isDirectory()) return;
		if (recheck.ino !== expectedIno || recheck.dev !== expectedDev) return;
	} catch {
		return;
	}

	const aside = `${dir}.release.${process.pid}.${tmpCounter++}`;
	try {
		await rename(dir, aside);
	} catch {
		return;
	}
	await rm(aside, { recursive: true, force: true }).catch(() => undefined);
}

async function withWorklogRunLock<T>(
	registryDir: string,
	runId: string,
	fn: () => Promise<T>,
	options: { timeoutMs?: number; staleMs?: number } = {},
): Promise<T> {
	const timeoutMs = options.timeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
	const staleMs = options.staleMs ?? DEFAULT_LOCK_STALE_MS;
	const root = worklogRootDir(registryDir);
	const dir = runLockDir(registryDir, runId);
	const deadline = Date.now() + timeoutMs;
	const token = `${process.pid}-${randomUUID()}`;

	await assertNotSymlink(root, "dir");
	await mkdir(root, { recursive: true, mode: 0o700 });
	await assertNotSymlink(dir, "dir");
	for (;;) {
		try {
			await mkdir(dir, { recursive: false, mode: 0o700 });
			break;
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code !== "EEXIST") throw error;
			await assertNotSymlink(dir, "dir");
			await breakStaleLock(dir, Date.now, staleMs);
			if (Date.now() >= deadline) {
				throw new Error(`timed out waiting for worklog lock: ${dir}`);
			}
			await delay(LOCK_RETRY_MS);
		}
	}

	const lockStat = await lstat(dir);
	const expectedIno = lockStat.ino;
	const expectedDev = lockStat.dev;

	try {
		await writeJsonAtomicExistingDir(lockOwnerPath(dir), { token, pid: process.pid, at: Date.now() }, 0o600);
	} catch (error) {
		const cur = await lstat(dir).catch(() => null);
		if (cur && !cur.isSymbolicLink() && cur.ino === expectedIno && cur.dev === expectedDev) {
			await rm(dir, { recursive: true, force: true }).catch(() => undefined);
		}
		throw error;
	}

	const refresh = setInterval(() => {
		const at = new Date();
		void utimes(dir, at, at).catch(() => undefined);
	}, Math.max(10, Math.round(staleMs / 3)));
	refresh.unref?.();

	try {
		return await fn();
	} finally {
		clearInterval(refresh);
		await releaseRunLock(dir, token, expectedIno, expectedDev).catch(() => undefined);
	}
}

export function validateWorklogMeta(value: unknown): WorklogMeta | null {
	if (!isRecord(value)) return null;
	if (value.version !== WORKLOG_VERSION) return null;
	if (typeof value.runId !== "string" || !isSafeId(value.runId)) return null;
	if (value.stream !== undefined) {
		if (typeof value.stream !== "string") return null;
		if (Buffer.byteLength(value.stream, "utf8") > MAX_WORKLOG_STREAM_BYTES) return null;
	}
	if (typeof value.todoTag !== "string" || !value.todoTag) return null;
	if (Buffer.byteLength(value.todoTag, "utf8") > MAX_WORKLOG_TODO_TAG_BYTES) return null;
	if (typeof value.seenTaggedTodo !== "boolean") return null;
	if (typeof value.closing !== "boolean") return null;
	if (!finiteNumber(value.createdAt) || !finiteNumber(value.updatedAt)) return null;
	if (!finiteNumber(value.ttlMs) || value.ttlMs < 1) return null;
	return {
		version: WORKLOG_VERSION,
		runId: value.runId,
		...(value.stream !== undefined ? { stream: value.stream } : {}),
		todoTag: value.todoTag,
		seenTaggedTodo: value.seenTaggedTodo,
		closing: value.closing,
		createdAt: value.createdAt,
		updatedAt: value.updatedAt,
		ttlMs: value.ttlMs,
	};
}

export function validateWorklogEntry(value: unknown): WorklogEntry | null {
	if (!isRecord(value)) return null;
	if (value.version !== WORKLOG_VERSION) return null;
	if (typeof value.id !== "string" || !isSafeId(value.id)) return null;
	if (typeof value.ts !== "string" || !value.ts) return null;
	if (typeof value.runId !== "string" || !isSafeId(value.runId)) return null;
	if (typeof value.kind !== "string" || !WORKLOG_KIND_SET.has(value.kind)) return null;
	if (!isStringArray(value.scope) || value.scope.length > MAX_WORKLOG_SCOPE_ITEMS) return null;
	for (const item of value.scope) {
		if (Buffer.byteLength(item, "utf8") > MAX_WORKLOG_SCOPE_ITEM_BYTES) return null;
	}
	if (typeof value.summary !== "string" || !value.summary.trim()) return null;
	if (Buffer.byteLength(value.summary, "utf8") > MAX_WORKLOG_SUMMARY_BYTES) return null;
	if (value.why !== undefined) {
		if (typeof value.why !== "string") return null;
		if (Buffer.byteLength(value.why, "utf8") > MAX_WORKLOG_WHY_BYTES) return null;
	}
	if (!isStringArray(value.evidence) || value.evidence.length > MAX_WORKLOG_EVIDENCE_ITEMS) return null;
	for (const item of value.evidence) {
		if (Buffer.byteLength(item, "utf8") > MAX_WORKLOG_EVIDENCE_ITEM_BYTES) return null;
	}
	if (value.supersedes !== undefined && (typeof value.supersedes !== "string" || !isSafeId(value.supersedes))) {
		return null;
	}
	if (!isRecord(value.actor)) return null;
	if (typeof value.actor.sessionId !== "string" || !isSafeId(value.actor.sessionId)) return null;
	if (value.actor.runId !== undefined && (typeof value.actor.runId !== "string" || !isSafeId(value.actor.runId))) {
		return null;
	}
	if (value.actor.role !== undefined && typeof value.actor.role !== "string") return null;
	if (typeof value.actor.branch !== "string") return null;
	if (typeof value.actor.cwd !== "string" || !value.actor.cwd) return null;

	return {
		version: WORKLOG_VERSION,
		id: value.id,
		ts: value.ts,
		runId: value.runId,
		actor: {
			sessionId: value.actor.sessionId,
			...(value.actor.runId !== undefined ? { runId: value.actor.runId } : {}),
			...(value.actor.role !== undefined ? { role: value.actor.role } : {}),
			branch: value.actor.branch,
			cwd: value.actor.cwd,
		},
		kind: value.kind as WorklogKind,
		scope: value.scope,
		summary: value.summary,
		...(value.why !== undefined ? { why: value.why } : {}),
		evidence: value.evidence,
		...(value.supersedes !== undefined ? { supersedes: value.supersedes } : {}),
	};
}

export function validateWorklogCursor(value: unknown): WorklogCursor | null {
	if (!isRecord(value)) return null;
	if (value.version !== WORKLOG_VERSION) return null;
	if (typeof value.sessionId !== "string" || !isSafeId(value.sessionId)) return null;
	if (typeof value.lastId !== "string" || !isSafeId(value.lastId)) return null;
	if (!finiteNumber(value.updatedAt)) return null;
	let lastIdBySession: Record<string, string> | undefined;
	if (value.lastIdBySession !== undefined) {
		if (!isRecord(value.lastIdBySession)) return null;
		lastIdBySession = Object.create(null) as Record<string, string>;
		for (const [k, v] of Object.entries(value.lastIdBySession)) {
			if (!isSafeId(k) || typeof v !== "string" || !isSafeId(v)) return null;
			lastIdBySession[k] = v;
		}
	}
	return {
		version: WORKLOG_VERSION,
		sessionId: value.sessionId,
		lastId: value.lastId,
		...(lastIdBySession !== undefined ? { lastIdBySession } : {}),
		updatedAt: value.updatedAt,
	};
}

function ownStringValue(map: Record<string, string>, key: string): string | undefined {
	return Object.hasOwn(map, key) ? map[key] : undefined;
}

function toNullProtoStringMap(source?: Record<string, string>): Record<string, string> {
	const out = Object.create(null) as Record<string, string>;
	if (source) {
		for (const [k, v] of Object.entries(source)) {
			out[k] = v;
		}
	}
	return out;
}

// --- Run lifecycle ----------------------------------------------------------

export interface StartWorklogRunOptions {
	runId: string;
	stream?: string;
	todoTag?: string;
	ttlMs?: number;
	now?: number;
}

export interface StartWorklogRunResult {
	meta: WorklogMeta;
	created: boolean;
}

function validateTtlMsOption(ttlMs: number | undefined): number | undefined {
	if (ttlMs === undefined) return undefined;
	if (typeof ttlMs !== "number" || !Number.isFinite(ttlMs) || Math.round(ttlMs) < 1) {
		throw new Error(`invalid worklog ttlMs: ${String(ttlMs)} (must be finite and >= 1 after rounding)`);
	}
	return Math.round(ttlMs);
}

function validateStreamOption(stream: string | undefined): string | undefined {
	if (stream === undefined) return undefined;
	if (typeof stream !== "string") {
		throw new Error("worklog stream must be a string");
	}
	if (Buffer.byteLength(stream, "utf8") > MAX_WORKLOG_STREAM_BYTES) {
		throw new Error(`worklog stream exceeds ${MAX_WORKLOG_STREAM_BYTES} bytes`);
	}
	return stream;
}

function validateTodoTagOption(todoTag: string | undefined): string | undefined {
	if (todoTag === undefined) return undefined;
	if (typeof todoTag !== "string") {
		throw new Error("worklog todoTag must be a string");
	}
	const trimmed = todoTag.trim();
	if (trimmed && Buffer.byteLength(trimmed, "utf8") > MAX_WORKLOG_TODO_TAG_BYTES) {
		throw new Error(`worklog todoTag exceeds ${MAX_WORKLOG_TODO_TAG_BYTES} bytes`);
	}
	return trimmed || undefined;
}

export async function startWorklogRun(
	registryDir: string,
	options: StartWorklogRunOptions,
): Promise<StartWorklogRunResult> {
	const runId = assertSafeId(options.runId, "runId");
	const validatedTtlMs = validateTtlMsOption(options.ttlMs);
	const validatedStream = validateStreamOption(options.stream);
	const validatedTodoTag = validateTodoTagOption(options.todoTag);
	const now = options.now ?? Date.now();
	return withWorklogRunLock(registryDir, runId, async () => {
		const root = worklogRootDir(registryDir);
		const runDir = worklogRunDir(registryDir, runId);
		const entriesDir = worklogEntriesDir(registryDir, runId);
		const cursorsDir = worklogCursorsDir(registryDir, runId);
		const metaFile = worklogMetaPath(registryDir, runId);
		await assertSafeDirChain([root, runDir, entriesDir, cursorsDir]);
		await assertNotSymlink(metaFile, "file");

		await mkdir(runDir, { recursive: true, mode: 0o700 });
		await mkdir(entriesDir, { recursive: true, mode: 0o700 });
		await mkdir(cursorsDir, { recursive: true, mode: 0o700 });

		const existing = await getWorklogMeta(registryDir, runId);
		if (existing) {
			const updated: WorklogMeta = {
				...existing,
				updatedAt: now,
			};
			await writeJsonAtomicExistingDir(metaFile, updated, 0o600);
			return { meta: updated, created: false };
		}

		const ttlMs = validatedTtlMs ?? DEFAULT_WORKLOG_TTL_MS;
		const todoTag = validatedTodoTag ?? `worklog:${runId}`;

		const meta: WorklogMeta = {
			version: WORKLOG_VERSION,
			runId,
			...(validatedStream !== undefined ? { stream: validatedStream } : {}),
			todoTag,
			seenTaggedTodo: false,
			closing: false,
			createdAt: now,
			updatedAt: now,
			ttlMs,
		};
		await writeJsonAtomicExistingDir(metaFile, meta, 0o600);
		return { meta, created: true };
	});
}

export async function getWorklogMeta(registryDir: string, runId: string): Promise<WorklogMeta | null> {
	const safeRunId = assertSafeId(runId, "runId");
	await assertSafeDirChain([worklogRootDir(registryDir), worklogRunDir(registryDir, safeRunId)]);
	const raw = await readJsonSafe(worklogMetaPath(registryDir, safeRunId), MAX_WORKLOG_META_BYTES);
	if (!raw) return null;
	const meta = validateWorklogMeta(raw);
	if (!meta || meta.runId !== safeRunId) return null;
	return meta;
}

export interface UpdateWorklogMetaPatch {
	seenTaggedTodo?: boolean;
	closing?: boolean;
	stream?: string;
	todoTag?: string;
	ttlMs?: number;
}

export async function updateWorklogMeta(
	registryDir: string,
	runId: string,
	patch: UpdateWorklogMetaPatch,
	now = Date.now(),
): Promise<WorklogMeta | null> {
	const safeRunId = assertSafeId(runId, "runId");
	const validatedTtlMs = validateTtlMsOption(patch.ttlMs);
	const validatedStream = validateStreamOption(patch.stream);
	const validatedTodoTag = validateTodoTagOption(patch.todoTag);
	return withWorklogRunLock(registryDir, safeRunId, async () => {
		const metaFile = worklogMetaPath(registryDir, safeRunId);
		await assertSafeDirChain([worklogRootDir(registryDir), worklogRunDir(registryDir, safeRunId)]);
		await assertNotSymlink(metaFile, "file");
		const existing = await getWorklogMeta(registryDir, safeRunId);
		if (!existing) return null;

		const next: WorklogMeta = {
			...existing,
			...(patch.seenTaggedTodo !== undefined ? { seenTaggedTodo: patch.seenTaggedTodo } : {}),
			...(patch.closing !== undefined ? { closing: patch.closing } : {}),
			...(validatedStream !== undefined ? { stream: validatedStream } : {}),
			...(validatedTodoTag !== undefined ? { todoTag: validatedTodoTag } : {}),
			...(validatedTtlMs !== undefined ? { ttlMs: validatedTtlMs } : {}),
			updatedAt: now,
		};
		await writeJsonAtomicExistingDir(metaFile, next, 0o600);
		return next;
	});
}

export async function listWorklogRuns(registryDir: string): Promise<WorklogMeta[]> {
	const root = worklogRootDir(registryDir);
	await assertNotSymlink(root, "dir");
	let names: string[];
	try {
		names = await readdir(root);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
	const runs: WorklogMeta[] = [];
	for (const name of names) {
		if (!isSafeId(name)) continue;
		const runDir = worklogRunDir(registryDir, name);
		const st = await lstat(runDir).catch(() => null);
		if (!st || st.isSymbolicLink() || !st.isDirectory()) continue;
		const meta = await getWorklogMeta(registryDir, name);
		if (meta) {
			const latest = await latestRunActivityMs(runDir, meta);
			runs.push(latest > meta.updatedAt ? { ...meta, updatedAt: latest } : meta);
		}
	}
	runs.sort((a, b) => b.updatedAt - a.updatedAt || (a.runId < b.runId ? -1 : a.runId > b.runId ? 1 : 0));
	return runs;
}

export async function deleteWorklogRun(registryDir: string, runId: string): Promise<void> {
	const safeRunId = assertSafeId(runId, "runId");
	const root = worklogRootDir(registryDir);
	const runDir = worklogRunDir(registryDir, safeRunId);
	await assertSafeDirChain([root, runDir]);
	await withWorklogRunLock(registryDir, safeRunId, async () => {
		await assertSafeDirChain([root, runDir]);
		try {
			await lstat(runDir);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
			throw error;
		}
		const stagingDir = join(root, `.delete-${safeRunId}-${process.pid}-${tmpCounter++}`);
		try {
			await rename(runDir, stagingDir);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
			throw error;
		}
		await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
	});
}

// --- Entries ----------------------------------------------------------------

let entrySeq = 0;

const CANONICAL_ENTRY_ID_RE = /^\d{13}-\d{6}-(.+)-[0-9a-f]{8}$/;
// Ensure total id length fits isSafeId's 128-char cap even with long sessionIds:
// 13 (ts) + 1 (-) + 6 (seq) + 1 (-) + sessionPart + 1 (-) + 8 (shortUuid) <= 128 -> 98 chars max.
const MAX_ENTRY_SESSION_PART_LEN = Math.max(1, 128 - 13 - 1 - 6 - 1 - 8 - 1);

function nextEntryId(tsMs: number, sessionId: string): string {
	const seq = String(entrySeq++ % 1_000_000).padStart(6, "0");
	const tsPart = String(Math.max(0, Math.trunc(tsMs))).padStart(13, "0");
	const shortUuid = randomUUID().slice(0, 8);
	const sessionPart = sessionId.slice(0, MAX_ENTRY_SESSION_PART_LEN);
	return `${tsPart}-${seq}-${sessionPart}-${shortUuid}`;
}

export interface PostWorklogEntryInput {
	runId: string;
	actor: WorklogActor;
	kind: WorklogKind;
	scope?: string[];
	summary: string;
	why?: string;
	evidence?: string[];
	supersedes?: string;
	id?: string;
	now?: number;
}

export async function postWorklogEntry(
	registryDir: string,
	input: PostWorklogEntryInput,
): Promise<WorklogEntry> {
	const runId = assertSafeId(input.runId, "runId");
	if (!input.actor || typeof input.actor !== "object") {
		throw new Error("worklog entry requires an actor");
	}
	const sessionId = assertSafeId(input.actor.sessionId, "actor.sessionId");
	if (input.actor.runId !== undefined) {
		assertSafeId(input.actor.runId, "actor.runId");
	}
	if (typeof input.actor.branch !== "string") {
		throw new Error("worklog actor.branch must be a string");
	}
	if (typeof input.actor.cwd !== "string" || input.actor.cwd.length === 0) {
		throw new Error("worklog actor.cwd must be a non-empty string");
	}
	if (!WORKLOG_KIND_SET.has(input.kind)) {
		throw new Error(`invalid worklog kind: ${String(input.kind)}`);
	}
	if (typeof input.summary !== "string" || !input.summary.trim()) {
		throw new Error("worklog summary must be a non-empty string");
	}
	if (Buffer.byteLength(input.summary, "utf8") > MAX_WORKLOG_SUMMARY_BYTES) {
		throw new Error(`worklog summary exceeds ${MAX_WORKLOG_SUMMARY_BYTES} bytes`);
	}
	if (input.why !== undefined) {
		if (typeof input.why !== "string") {
			throw new Error("worklog why must be a string");
		}
		if (Buffer.byteLength(input.why, "utf8") > MAX_WORKLOG_WHY_BYTES) {
			throw new Error(`worklog why exceeds ${MAX_WORKLOG_WHY_BYTES} bytes`);
		}
	}

	const scope = input.scope ?? [];
	if (!Array.isArray(scope) || scope.length > MAX_WORKLOG_SCOPE_ITEMS) {
		throw new Error(`worklog scope may contain at most ${MAX_WORKLOG_SCOPE_ITEMS} items`);
	}
	for (const item of scope) {
		if (typeof item !== "string") {
			throw new Error("worklog scope items must be strings");
		}
		if (Buffer.byteLength(item, "utf8") > MAX_WORKLOG_SCOPE_ITEM_BYTES) {
			throw new Error(`worklog scope item exceeds ${MAX_WORKLOG_SCOPE_ITEM_BYTES} bytes`);
		}
	}

	const evidence = input.evidence ?? [];
	if (!Array.isArray(evidence) || evidence.length > MAX_WORKLOG_EVIDENCE_ITEMS) {
		throw new Error(`worklog evidence may contain at most ${MAX_WORKLOG_EVIDENCE_ITEMS} items`);
	}
	for (const item of evidence) {
		if (typeof item !== "string") {
			throw new Error("worklog evidence items must be strings");
		}
		if (Buffer.byteLength(item, "utf8") > MAX_WORKLOG_EVIDENCE_ITEM_BYTES) {
			throw new Error(`worklog evidence item exceeds ${MAX_WORKLOG_EVIDENCE_ITEM_BYTES} bytes`);
		}
	}

	if (input.supersedes !== undefined) {
		assertSafeId(input.supersedes, "supersedes");
	}

	const now = input.now ?? Date.now();
	const id = input.id !== undefined ? assertSafeId(input.id, "id") : nextEntryId(now, sessionId);
	const rawFields = [
		input.actor.role ?? "",
		input.actor.branch,
		input.actor.cwd,
		input.summary,
		input.why ?? "",
		...scope,
		...evidence,
	];
	const secrets = collectWorklogSecrets(rawFields);
	const clean = (text: string): string => sanitizeWorklogText(scrubWorklogSecrets(text, secrets));

	const entry: WorklogEntry = {
		version: WORKLOG_VERSION,
		id,
		ts: new Date(now).toISOString(),
		runId,
		actor: {
			sessionId,
			...(input.actor.runId !== undefined ? { runId: input.actor.runId } : {}),
			...(input.actor.role !== undefined ? { role: clean(input.actor.role) } : {}),
			branch: clean(input.actor.branch),
			cwd: clean(input.actor.cwd),
		},
		kind: input.kind,
		scope: scope.map(clean),
		summary: clean(input.summary),
		...(input.why !== undefined ? { why: clean(input.why) } : {}),
		evidence: evidence.map(clean),
		...(input.supersedes !== undefined ? { supersedes: input.supersedes } : {}),
	};

	const serializedBytes = Buffer.byteLength(`${JSON.stringify(entry)}\n`, "utf8");
	if (serializedBytes > MAX_WORKLOG_ENTRY_BYTES) {
		throw new Error(`serialized worklog entry (${serializedBytes} bytes) exceeds ${MAX_WORKLOG_ENTRY_BYTES} bytes`);
	}

	await assertWorklogRunExists(registryDir, runId);
	const entriesDir = worklogEntriesDir(registryDir, runId);
	await assertNotSymlink(entriesDir, "dir");
	if (input.supersedes !== undefined && input.actor.role !== "parent") {
		const target = await readValidatedEntryFile(entriesDir, `${input.supersedes}.json`, runId);
		if (!target || target.actor.sessionId !== sessionId) {
			throw new Error(
				`cannot supersede worklog entry "${input.supersedes}" not authored by session "${sessionId}"`,
			);
		}
	}
	const entryFile = join(entriesDir, `${id}.json`);
	await writeJsonAtomicExistingDir(entryFile, entry, 0o600);

	return entry;
}

// --- Reading & digest -------------------------------------------------------

export interface ReadWorklogOptions {
	runId: string;
	sessionId?: string;
	since?: string | number;
	scope?: string | string[];
	kinds?: WorklogKind[];
	limit?: number;
	peek?: boolean;
	format?: "entries" | "digest";
	excludeSessionId?: string;
	excludeSuperseded?: boolean;
	now?: number;
}

export interface ReadWorklogResult {
	entries: WorklogEntry[];
	digest: string;
	cursor: WorklogCursor | null;
	skippedInvalid: number;
	suppressed?: Array<{ id: string; sessionId: string }>;
}

async function seedLegacyWatermarks(
	entriesDir: string,
	runId: string,
	legacyLastId: string,
	targetBySession: Record<string, string>,
	sortedNames?: string[] | null,
): Promise<void> {
	const names = sortedNames ?? (await listSortedEntryFilenames(entriesDir));
	if (!names) return;
	let legacyScanned = 0;
	for (const name of names) {
		if (legacyScanned >= MAX_WORKLOG_SCAN_ENTRIES) break;
		const candidateId = name.slice(0, -5);
		if (candidateId > legacyLastId) break;
		legacyScanned += 1;
		const entry = await readValidatedEntryFile(entriesDir, name, runId);
		if (!entry) continue;
		const author = entry.actor.sessionId;
		const prev = ownStringValue(targetBySession, author);
		if (prev === undefined || entry.id > prev) {
			targetBySession[author] = entry.id;
		}
	}
}

export async function advanceWorklogCursor(
	registryDir: string,
	runId: string,
	sessionId: string,
	lastId: string,
	now = Date.now(),
	lastIdBySession?: Record<string, string>,
): Promise<WorklogCursor> {
	const safeRunId = assertSafeId(runId, "runId");
	const safeSessionId = assertSafeId(sessionId, "sessionId");
	const safeLastId = assertSafeId(lastId, "lastId");
	const validatedBySession: Record<string, string> | undefined =
		lastIdBySession !== undefined ? (Object.create(null) as Record<string, string>) : undefined;
	if (lastIdBySession !== undefined && validatedBySession !== undefined) {
		for (const [k, v] of Object.entries(lastIdBySession)) {
			const safeKey = assertSafeId(k, "lastIdBySession key");
			const safeVal = assertSafeId(v, "lastIdBySession value");
			validatedBySession[safeKey] = safeVal;
		}
	}

	return withWorklogRunLock(registryDir, safeRunId, async () => {
		await assertWorklogRunExists(registryDir, safeRunId);
		const cursorsDir = worklogCursorsDir(registryDir, safeRunId);
		const cursorFile = worklogCursorPath(registryDir, safeRunId, safeSessionId);
		await assertNotSymlink(cursorsDir, "dir");
		await assertNotSymlink(cursorFile, "file");

		const existing = await readCursor(registryDir, safeRunId, safeSessionId);
		const nextLastId = existing && existing.lastId > safeLastId ? existing.lastId : safeLastId;

		let mergedBySession: Record<string, string> | undefined;
		if (existing?.lastIdBySession !== undefined || validatedBySession !== undefined) {
			mergedBySession = toNullProtoStringMap(existing?.lastIdBySession);
			if (existing !== null && existing.lastIdBySession === undefined) {
				await seedLegacyWatermarks(
					worklogEntriesDir(registryDir, safeRunId),
					safeRunId,
					existing.lastId,
					mergedBySession,
				);
			}
			if (validatedBySession !== undefined) {
				for (const [safeKey, safeVal] of Object.entries(validatedBySession)) {
					const prev = ownStringValue(mergedBySession, safeKey);
					mergedBySession[safeKey] = prev !== undefined && prev > safeVal ? prev : safeVal;
				}
			}
		}

		const cursor: WorklogCursor = {
			version: WORKLOG_VERSION,
			sessionId: safeSessionId,
			lastId: nextLastId,
			...(mergedBySession !== undefined ? { lastIdBySession: mergedBySession } : {}),
			updatedAt: now,
		};
		await writeJsonAtomicExistingDir(cursorFile, cursor, 0o600);
		return cursor;
	});
}

async function readCursor(
	registryDir: string,
	runId: string,
	sessionId: string,
): Promise<WorklogCursor | null> {
	const raw = await readJsonSafe(worklogCursorPath(registryDir, runId, sessionId), MAX_WORKLOG_CURSOR_BYTES);
	if (!raw) return null;
	const cursor = validateWorklogCursor(raw);
	if (!cursor || cursor.sessionId !== sessionId) return null;
	return cursor;
}

async function listSortedEntryFilenames(entriesDir: string): Promise<string[] | null> {
	await assertNotSymlink(entriesDir, "dir");
	let names: string[];
	try {
		names = await readdir(entriesDir);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") {
			return null;
		}
		throw error;
	}
	return names
		.filter((n) => n.endsWith(".json") && !n.startsWith("."))
		.sort((a, b) => {
			const idA = a.slice(0, -5);
			const idB = b.slice(0, -5);
			return idA < idB ? -1 : idA > idB ? 1 : 0;
		});
}

async function readValidatedEntryFile(
	entriesDir: string,
	name: string,
	runId: string,
): Promise<WorklogEntry | null> {
	const filePath = join(entriesDir, name);
	let fileStat;
	try {
		fileStat = await lstat(filePath);
	} catch {
		return null;
	}
	if (fileStat.isSymbolicLink() || !fileStat.isFile() || fileStat.size > MAX_WORKLOG_ENTRY_BYTES) {
		return null;
	}
	const raw = await readJsonSafe(filePath, MAX_WORKLOG_ENTRY_BYTES);
	if (!raw) {
		return null;
	}
	const entry = validateWorklogEntry(raw);
	if (!entry || `${entry.id}.json` !== name || entry.runId !== runId) {
		return null;
	}
	return entry;
}

export async function readAllWorklogEntriesUnbounded(
	registryDir: string,
	runId: string,
): Promise<{ entries: WorklogEntry[]; skippedInvalid: number }> {
	const safeRunId = assertSafeId(runId, "runId");
	await assertSafeDirChain([worklogRootDir(registryDir), worklogRunDir(registryDir, safeRunId)]);
	const entriesDir = worklogEntriesDir(registryDir, safeRunId);
	const sortedNames = await listSortedEntryFilenames(entriesDir);
	if (!sortedNames) {
		return { entries: [], skippedInvalid: 0 };
	}
	const boundedNames =
		sortedNames.length > MAX_WORKLOG_SCAN_ENTRIES ? sortedNames.slice(-MAX_WORKLOG_SCAN_ENTRIES) : sortedNames;
	const entries: WorklogEntry[] = [];
	let skippedInvalid = 0;
	for (const name of boundedNames) {
		const entry = await readValidatedEntryFile(entriesDir, name, safeRunId);
		if (!entry) {
			skippedInvalid += 1;
			continue;
		}
		entries.push(entry);
	}
	return { entries, skippedInvalid };
}

export async function readWorklogEntries(
	registryDir: string,
	options: ReadWorklogOptions,
): Promise<ReadWorklogResult> {
	const runId = assertSafeId(options.runId, "runId");
	const sessionId = options.sessionId !== undefined ? assertSafeId(options.sessionId, "sessionId") : undefined;
	const excludeSessionId =
		options.excludeSessionId !== undefined ? assertSafeId(options.excludeSessionId, "excludeSessionId") : undefined;

	await assertSafeDirChain([worklogRootDir(registryDir), worklogRunDir(registryDir, runId)]);
	if (sessionId) {
		await assertNotSymlink(worklogCursorsDir(registryDir, runId), "dir");
		await assertNotSymlink(worklogCursorPath(registryDir, runId, sessionId), "file");
	}

	const scopeFilters =
		options.scope !== undefined
			? (Array.isArray(options.scope) ? options.scope : [options.scope]).filter(Boolean)
			: [];
	const hasScopeFilter = scopeFilters.length > 0;
	const scopeSet = hasScopeFilter ? new Set(scopeFilters) : null;
	const hasKindsFilter = options.kinds !== undefined && options.kinds.length > 0;
	const kindSet = hasKindsFilter ? new Set<WorklogKind>(options.kinds) : null;
	const hasSince = options.since !== undefined;

	const rawLimit =
		options.limit !== undefined && Number.isFinite(options.limit) && options.limit > 0
			? Math.floor(options.limit)
			: DEFAULT_WORKLOG_READ_LIMIT;
	const limit = Math.min(Math.max(1, rawLimit), MAX_WORKLOG_READ_LIMIT);

	let sinceTimestampMs: number | null = null;
	let sinceEntryId: string | null = null;
	let existingCursor: WorklogCursor | null = null;

	if (options.since !== undefined) {
		if (typeof options.since === "number") {
			if (!Number.isFinite(options.since)) {
				throw new Error("invalid numeric since timestamp");
			}
			sinceTimestampMs = options.since;
		} else if (typeof options.since === "string" && options.since.length > 0) {
			if ((options.since.includes(":") || options.since.includes("T")) && !Number.isNaN(Date.parse(options.since))) {
				sinceTimestampMs = Date.parse(options.since);
			} else {
				sinceEntryId = assertSafeId(options.since, "since");
			}
		}
	} else if (sessionId) {
		existingCursor = await readCursor(registryDir, runId, sessionId);
	}

	const entriesDir = worklogEntriesDir(registryDir, runId);
	const sortedNames = await listSortedEntryFilenames(entriesDir);
	if (!sortedNames) {
		return { entries: [], digest: "", cursor: null, skippedInvalid: 0 };
	}

	const resolveSuperseded = options.format === "digest" || options.excludeSuperseded === true;
	let sliced: WorklogEntry[] = [];
	let matched: WorklogEntry[] = [];
	let suppressed: Array<{ id: string; sessionId: string }> = [];
	let safeSuppressed: Array<{ id: string; sessionId: string }> = [];
	let skippedInvalid = 0;

	if (resolveSuperseded) {
		const allValidEntries: WorklogEntry[] = [];
		const scanNames =
			sortedNames.length > MAX_WORKLOG_SCAN_ENTRIES
				? sortedNames.slice(-MAX_WORKLOG_SCAN_ENTRIES)
				: sortedNames;
		let scannedCount = 0;

		for (const name of scanNames) {
			if (scannedCount >= MAX_WORKLOG_SCAN_ENTRIES) break;
			scannedCount += 1;
			const entry = await readValidatedEntryFile(entriesDir, name, runId);
			if (!entry) {
				skippedInvalid += 1;
				continue;
			}
			allValidEntries.push(entry);
		}
		const supersededIds = collectAuthorizedSupersededIds(allValidEntries);

		for (const entry of allValidEntries) {
			if (sinceEntryId !== null && entry.id <= sinceEntryId) {
				continue;
			}
			if (sinceTimestampMs !== null && !(Date.parse(entry.ts) > sinceTimestampMs)) {
				continue;
			}
			if (existingCursor !== null) {
				if (existingCursor.lastIdBySession !== undefined) {
					const watermark = ownStringValue(existingCursor.lastIdBySession, entry.actor.sessionId);
					if (watermark !== undefined && !(entry.id > watermark)) {
						continue;
					}
				} else if (!(entry.id > existingCursor.lastId)) {
					continue;
				}
			}
			if (excludeSessionId !== undefined && entry.actor.sessionId === excludeSessionId) {
				continue;
			}
			if (scopeSet !== null && !entry.scope.some((item) => scopeSet.has(item))) {
				continue;
			}
			if (kindSet !== null && !kindSet.has(entry.kind)) {
				continue;
			}
			if (supersededIds.has(entry.id)) {
				suppressed.push({ id: entry.id, sessionId: entry.actor.sessionId });
				continue;
			}
			matched.push(entry);
		}

		if (options.format === "digest") {
			sliced = matched.length > limit ? matched.slice(-limit) : matched;
		} else {
			sliced = matched.length > limit ? matched.slice(0, limit) : matched;
		}
	} else {
		let scannedCount = 0;
		for (const name of sortedNames) {
			const candidateId = name.slice(0, -5);
			if (sinceEntryId !== null && candidateId <= sinceEntryId) {
				continue;
			}
			if (existingCursor !== null) {
				if (existingCursor.lastIdBySession === undefined) {
					if (candidateId <= existingCursor.lastId) {
						continue;
					}
				} else if (!hasSince) {
					const match = CANONICAL_ENTRY_ID_RE.exec(candidateId);
					if (match && match[1]!.length < MAX_ENTRY_SESSION_PART_LEN) {
						const watermark = ownStringValue(existingCursor.lastIdBySession, match[1]!);
						if (watermark !== undefined && candidateId <= watermark) {
							continue;
						}
					}
				}
			}

			if (scannedCount >= MAX_WORKLOG_SCAN_ENTRIES) {
				break;
			}
			scannedCount += 1;
			const entry = await readValidatedEntryFile(entriesDir, name, runId);
			if (!entry) {
				skippedInvalid += 1;
				continue;
			}

			if (sinceTimestampMs !== null && !(Date.parse(entry.ts) > sinceTimestampMs)) {
				continue;
			}
			if (existingCursor !== null) {
				if (existingCursor.lastIdBySession !== undefined) {
					const watermark = ownStringValue(existingCursor.lastIdBySession, entry.actor.sessionId);
					if (watermark !== undefined && !(entry.id > watermark)) {
						continue;
					}
				} else if (!(entry.id > existingCursor.lastId)) {
					continue;
				}
			}
			if (excludeSessionId !== undefined && entry.actor.sessionId === excludeSessionId) {
				continue;
			}
			if (scopeSet !== null && !entry.scope.some((item) => scopeSet.has(item))) {
				continue;
			}
			if (kindSet !== null && !kindSet.has(entry.kind)) {
				continue;
			}

			sliced.push(entry);
			if (sliced.length >= limit) {
				break;
			}
		}
	}

	const digestResult =
		options.format === "digest"
			? formatWorklogDigestWithCursor(sliced, { maxBytes: MAX_WORKLOG_READ_DIGEST_BYTES })
			: null;
	const deliveredEntries =
		digestResult !== null
			? (digestResult.lastIncludedId !== null
				? sliced.filter((e) => e.id <= digestResult.lastIncludedId!)
				: [])
			: sliced;

	if (resolveSuperseded) {
		const deliveredSet = new Set(deliveredEntries);
		const firstOmittedBySession = new Map<string, string>();
		for (const entry of matched) {
			if (deliveredSet.has(entry)) continue;
			const author = entry.actor.sessionId;
			const prev = firstOmittedBySession.get(author);
			if (prev === undefined || entry.id < prev) {
				firstOmittedBySession.set(author, entry.id);
			}
		}
		safeSuppressed = suppressed.filter((s) => {
			const firstOmitted = firstOmittedBySession.get(s.sessionId);
			return firstOmitted === undefined || s.id < firstOmitted;
		});
	}

	const shouldAdvanceCursor =
		!options.peek &&
		Boolean(sessionId) &&
		(deliveredEntries.length > 0 || safeSuppressed.length > 0) &&
		!hasSince &&
		!hasKindsFilter &&
		!hasScopeFilter;

	let cursor: WorklogCursor | null = null;
	if (shouldAdvanceCursor && sessionId) {
		const newestSlicedId = deliveredEntries.length > 0 ? deliveredEntries[deliveredEntries.length - 1]!.id : "";
		const newestSuppressedId = safeSuppressed.length > 0 ? safeSuppressed[safeSuppressed.length - 1]!.id : "";
		const newestId = newestSlicedId >= newestSuppressedId ? newestSlicedId : newestSuppressedId;
		cursor = await withWorklogRunLock(registryDir, runId, async () => {
			await assertNotSymlink(worklogCursorsDir(registryDir, runId), "dir");
			const cursorFile = worklogCursorPath(registryDir, runId, sessionId);
			await assertNotSymlink(cursorFile, "file");
			const latestCursor = await readCursor(registryDir, runId, sessionId);
			const nextLastId = latestCursor && latestCursor.lastId > newestId ? latestCursor.lastId : newestId;
			const nextBySession = toNullProtoStringMap(latestCursor?.lastIdBySession);

			// One-time upgrade of a legacy cursor without lastIdBySession: seed watermarks
			// for entries already covered by legacy lastId so they are not re-delivered.
			if (latestCursor && latestCursor.lastIdBySession === undefined) {
				await seedLegacyWatermarks(entriesDir, runId, latestCursor.lastId, nextBySession, sortedNames);
			}

			for (const entry of deliveredEntries) {
				const author = entry.actor.sessionId;
				const prev = ownStringValue(nextBySession, author);
				if (prev === undefined || entry.id > prev) {
					nextBySession[author] = entry.id;
				}
			}
			for (const s of safeSuppressed) {
				const prev = ownStringValue(nextBySession, s.sessionId);
				if (prev === undefined || s.id > prev) {
					nextBySession[s.sessionId] = s.id;
				}
			}
			const nextCursor: WorklogCursor = {
				version: WORKLOG_VERSION,
				sessionId,
				lastId: nextLastId,
				lastIdBySession: nextBySession,
				updatedAt: options.now ?? Date.now(),
			};
			await writeJsonAtomicExistingDir(cursorFile, nextCursor, 0o600);
			return nextCursor;
		});
	}

	const digest = digestResult !== null ? digestResult.digest : "";
	return {
		entries: sliced,
		digest,
		cursor,
		skippedInvalid,
		...(resolveSuperseded ? { suppressed: safeSuppressed } : {}),
	};
}

export interface FormatWorklogDigestOptions {
	maxEntries?: number;
	maxBytes?: number;
}

export interface FormatWorklogDigestResult {
	digest: string;
	lastIncludedId: string | null;
}

function truncateDigestLineToBytes(line: string, maxBytes: number): string {
	const ellipsis = "...";
	const suffixReserve = Buffer.byteLength(`${ellipsis}\n`, "utf8");
	if (maxBytes <= suffixReserve) {
		let end = line.length;
		while (end > 0 && Buffer.byteLength(`${line.slice(0, end)}\n`, "utf8") > maxBytes) {
			end -= 1;
		}
		return line.slice(0, end);
	}
	const target = maxBytes - suffixReserve;
	let lo = 0;
	let hi = line.length;
	while (lo < hi) {
		const mid = Math.ceil((lo + hi) / 2);
		if (Buffer.byteLength(line.slice(0, mid), "utf8") <= target) {
			lo = mid;
		} else {
			hi = mid - 1;
		}
	}
	// Avoid splitting a UTF-16 surrogate pair at the slice boundary.
	if (lo > 0) {
		const code = line.charCodeAt(lo - 1);
		if (code >= 0xd800 && code <= 0xdbff) lo -= 1;
	}
	return `${line.slice(0, lo)}${ellipsis}`;
}

export function collectAuthorizedSupersededIds(entries: readonly WorklogEntry[]): Set<string> {
	const entryById = new Map<string, WorklogEntry>();
	for (const entry of entries) {
		entryById.set(entry.id, entry);
	}
	const supersededIds = new Set<string>();
	for (const entry of entries) {
		if (!entry.supersedes) continue;
		if (entry.actor.role === "parent") {
			supersededIds.add(entry.supersedes);
			continue;
		}
		const target = entryById.get(entry.supersedes);
		if (target && target.actor.sessionId === entry.actor.sessionId) {
			supersededIds.add(entry.supersedes);
		}
	}
	return supersededIds;
}

function collectWorklogSecrets(values: readonly string[]): readonly string[] {
	const assignment = /(?:^|[^A-Za-z0-9_-])([A-Za-z0-9_-]*(?:api[_-]?key|access[_-]?key|access[_-]?token|refresh[_-]?token|private[_-]?key|secret(?:[_-]?(?:access[_-]?key|key))?|token|password|passwd|authorization|cookie)[A-Za-z0-9_-]*)\s*[:=]\s*["']?([^\s"',;&]+)/giu;
	const bearer = /\bBearer\s+([A-Za-z0-9._~+/=-]{8,})/giu;
	const tokenShapes = /\b(?:sk-[A-Za-z0-9-]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,})\b/gu;
	const secrets = new Set<string>();
	const add = (candidate: string | undefined): void => {
		const cleaned = (candidate ?? "").trim().replace(/^["']+|["']+$/gu, "");
		if (cleaned.length >= 4 && !cleaned.includes("[redacted]")) secrets.add(cleaned);
	};
	for (const value of values) {
		for (const match of value.matchAll(assignment)) add(match[2]);
		for (const match of value.matchAll(bearer)) add(match[1]);
		for (const match of value.matchAll(tokenShapes)) add(match[0]);
	}
	return [...secrets].sort((left, right) => right.length - left.length || left.localeCompare(right));
}

function scrubWorklogSecrets(text: string, secrets: readonly string[]): string {
	let output = text;
	for (const secret of secrets) output = output.split(secret).join("[redacted]");
	return output;
}

export function sanitizeWorklogText(text: string): string {
	const cleaned = text
		.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
		.replace(/\x9b[0-9;?]*[ -/]*[@-~]/g, "")
		.replace(/\x1b\][^\x07\x1b\x9c]*(?:\x07|\x1b\\|\x9c)/g, "")
		.replace(/\x9d[^\x07\x1b\x9c]*(?:\x07|\x1b\\|\x9c)/g, "")
		.replace(/\x1b[ -/]*[@-~]/g, "")
		.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u0080-\u009f]/g, "")
		.replace(/[\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, "");
	// Redact while shell continuations and structured boundaries are intact;
	// whitespace normalization can otherwise make a credential unrecognizable.
	return redactSecrets(cleaned)
		.replace(/\s+/gu, " ")
		.trim();
}

export function formatWorklogDigestWithCursor(
	entries: WorklogEntry[],
	options: FormatWorklogDigestOptions = {},
): FormatWorklogDigestResult {
	if (entries.length === 0) return { digest: "", lastIncludedId: null };
	const supersededIds = collectAuthorizedSupersededIds(entries);
	let active = entries.filter((entry) => !supersededIds.has(entry.id));
	if (options.maxEntries !== undefined && options.maxEntries > 0 && active.length > options.maxEntries) {
		active = active.slice(-options.maxEntries);
	}
	if (active.length === 0) return { digest: "", lastIncludedId: null };

	const lines: string[] = [];
	let totalBytes = 0;
	let lastIncludedId: string | null = null;
	for (const entry of active) {
		const role = entry.actor.role ? sanitizeWorklogText(entry.actor.role) : "";
		const branch = sanitizeWorklogText(entry.actor.branch);
		const actorLabel = role ? `${role}@${branch}` : branch;
		const cleanScope = entry.scope.map(sanitizeWorklogText).filter(Boolean);
		const scopePart = cleanScope.length > 0 ? ` [${cleanScope.join(", ")}]` : "";
		const cleanSummary = sanitizeWorklogText(entry.summary);
		const cleanWhy = entry.why ? sanitizeWorklogText(entry.why) : "";
		const whyPart = cleanWhy ? ` — why: ${cleanWhy}` : "";
		const cleanEvidence = entry.evidence.map(sanitizeWorklogText).filter(Boolean);
		const evidencePart = cleanEvidence.length > 0 ? ` (evidence: ${cleanEvidence.join(", ")})` : "";
		const line = `- [${entry.kind}] (${actorLabel})${scopePart}: ${cleanSummary}${whyPart}${evidencePart}`;
		const lineBytes = Buffer.byteLength(`${line}\n`, "utf8");
		if (options.maxBytes !== undefined && totalBytes + lineBytes > options.maxBytes) {
			if (lines.length === 0 && options.maxBytes > 0) {
				const truncated = truncateDigestLineToBytes(line, options.maxBytes);
				if (truncated) {
					lines.push(truncated);
					lastIncludedId = entry.id;
				}
			}
			break;
		}
		lines.push(line);
		totalBytes += lineBytes;
		lastIncludedId = entry.id;
	}
	return { digest: lines.join("\n"), lastIncludedId };
}

export function formatWorklogDigest(
	entries: WorklogEntry[],
	options: FormatWorklogDigestOptions = {},
): string {
	return formatWorklogDigestWithCursor(entries, options).digest;
}

// --- TTL Sweep --------------------------------------------------------------

export interface SweepExpiredWorklogsResult {
	removed: string[];
	kept: string[];
}

async function latestDirActivityMs(dir: string): Promise<number> {
	let latest = 0;
	try {
		const dirStat = await lstat(dir);
		if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return 0;
		const names = (await readdir(dir)).filter((n) => n.endsWith(".json") && !n.startsWith(".")).sort();
		const bounded = names.length > MAX_WORKLOG_SCAN_ENTRIES ? names.slice(-MAX_WORKLOG_SCAN_ENTRIES) : names;
		for (const name of bounded) {
			try {
				const st = await lstat(join(dir, name));
				if (st.isSymbolicLink()) continue;
				latest = Math.max(latest, st.mtimeMs);
			} catch {
				// ignore
			}
		}
	} catch {
		// ignore
	}
	return latest;
}

async function latestRunActivityMs(runDir: string, meta: WorklogMeta | null): Promise<number> {
	let latest = meta ? Math.max(meta.updatedAt, meta.createdAt) : 0;
	try {
		const dirStat = await lstat(runDir);
		if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return latest;
		latest = Math.max(latest, dirStat.mtimeMs);
	} catch {
		// ignore
	}
	latest = Math.max(latest, await latestDirActivityMs(join(runDir, ENTRIES_DIRNAME)));
	latest = Math.max(latest, await latestDirActivityMs(join(runDir, CURSORS_DIRNAME)));
	return latest;
}

export async function sweepExpiredWorklogs(
	registryDir: string,
	now = Date.now(),
	options: { lockTimeoutMs?: number } = {},
): Promise<SweepExpiredWorklogsResult> {
	const root = worklogRootDir(registryDir);
	const result: SweepExpiredWorklogsResult = { removed: [], kept: [] };
	await assertNotSymlink(root, "dir");
	let names: string[];
	try {
		names = await readdir(root);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return result;
		throw error;
	}

	const lockTimeoutMs = options.lockTimeoutMs ?? SWEEP_LOCK_TIMEOUT_MS;
	for (const name of names) {
		if (!isSafeId(name)) continue;
		const runDir = join(root, name);
		try {
			await withWorklogRunLock(
				registryDir,
				name,
				async () => {
					const st = await lstat(runDir).catch((error) => {
						if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
						throw error;
					});
					if (!st) return;
					if (st.isSymbolicLink() || !st.isDirectory()) return;
					const meta = await getWorklogMeta(registryDir, name);
					const ttlMs = meta ? meta.ttlMs : DEFAULT_WORKLOG_TTL_MS;
					const latest = await latestRunActivityMs(runDir, meta);
					if (now - latest > ttlMs) {
						const stagingDir = join(root, `.sweep-${name}-${process.pid}-${tmpCounter++}`);
						try {
							await rename(runDir, stagingDir);
						} catch (error) {
							if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
							throw error;
						}
						await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
						result.removed.push(name);
					} else {
						result.kept.push(name);
					}
				},
				{ timeoutMs: lockTimeoutMs },
			);
		} catch {
			result.kept.push(name);
		}
	}
	result.removed.sort();
	result.kept.sort();
	return result;
}
