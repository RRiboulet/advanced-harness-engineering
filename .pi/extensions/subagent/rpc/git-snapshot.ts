// Git working-tree snapshot capture and diff evidence for worker attribution.

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import * as path from "node:path";
import { promisify } from "node:util";

import type { RpcSupervisorOptions } from "./messages.ts";
import { toDisplayGitPath } from "./paths.ts";
import { sumUsage as addRunUsage, type RunUsage } from "../usage.ts";

const GIT_COMMAND_TIMEOUT_MS = 5_000;
const GIT_MAX_BUFFER_BYTES = 2 * 1024 * 1024;
const GIT_HASH_MAX_FILE_BYTES = 512 * 1024;
const GIT_MAX_DIRTY_FILES = 500;
const GIT_FINGERPRINT_CONCURRENCY = 16;
const GIT_EMPTY_TREE_SHA = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const GIT_EMPTY_TREE_SHA256 = "6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321";
const GIT_SHA_RE = /^[0-9a-f]{40,64}$/i;
const READ_ONLY_GIT_SNAPSHOT_ROLES = new Set(["reviewer", "security-reviewer", "explore", "research", "oracle"]);
export async function runWithConcurrency<T>(
	items: readonly T[],
	concurrency: number,
	worker: (item: T) => Promise<void>,
): Promise<void> {
	if (items.length === 0) return;
	let nextIndex = 0;
	const workerCount = Math.min(Math.max(1, concurrency), items.length);
	await Promise.all(
		Array.from({ length: workerCount }, async () => {
			while (nextIndex < items.length) {
				const idx = nextIndex++;
				await worker(items[idx]!);
			}
		}),
	);
}

export function shouldCaptureGitSnapshot(options: Pick<RpcSupervisorOptions, "role" | "env">): boolean {
	const rawRole = options.role ?? options.env?.PI_SUBAGENT_ROLE;
	if (!rawRole) return true;
	return !READ_ONLY_GIT_SNAPSHOT_ROLES.has(rawRole.trim().toLowerCase());
}

const execFileAsync = promisify(execFile);

export interface GitStatusEntry {
	status: string;
	path: string;
	oldPath?: string;
}

export interface GitSnapshotFile {
	status: string;
	changedLines: number;
	fingerprint: string;
	oldPath?: string;
}

export interface GitSnapshot {
	repoRoot: string;
	headSha: string | null;
	files: Map<string, GitSnapshotFile>;
}

async function runGit(cwd: string, args: string[]): Promise<string | undefined> {
	try {
		const { stdout } = await execFileAsync("git", args, {
			cwd,
			timeout: GIT_COMMAND_TIMEOUT_MS,
			maxBuffer: GIT_MAX_BUFFER_BYTES,
			encoding: "utf8",
		});
		return stdout;
	} catch {
		return undefined;
	}
}

export function parseGitStatusPorcelainZ(output: string): GitStatusEntry[] {
	const tokens = output.split("\0");
	const entries: GitStatusEntry[] = [];
	for (let i = 0; i < tokens.length; i++) {
		const token = tokens[i];
		if (!token || token.length < 4) continue;
		const status = token.slice(0, 2);
		const filePath = token.slice(3);
		if (!filePath) continue;
		const isRenameOrCopy = status[0] === "R" || status[0] === "C" || status[1] === "R" || status[1] === "C";
		let oldPath: string | undefined;
		if (isRenameOrCopy && i + 1 < tokens.length) {
			oldPath = tokens[++i] || undefined;
		}
		entries.push({ status, path: filePath, ...(oldPath ? { oldPath } : {}) });
	}
	return entries;
}

export function parseNumstatCount(raw: string): number {
	if (!raw || raw === "-") return 0;
	const n = Number.parseInt(raw, 10);
	return Number.isFinite(n) && n >= 0 ? n : 0;
}

export function parseGitNumstatZEntries(output: string): { path: string; oldPath?: string; changedLines: number }[] {
	const tokens = output.split("\0");
	const entries: { path: string; oldPath?: string; changedLines: number }[] = [];
	for (let i = 0; i < tokens.length; i++) {
		const token = tokens[i];
		if (!token) continue;
		const firstTab = token.indexOf("\t");
		const secondTab = firstTab === -1 ? -1 : token.indexOf("\t", firstTab + 1);
		if (firstTab === -1 || secondTab === -1) continue;
		const added = parseNumstatCount(token.slice(0, firstTab));
		const deleted = parseNumstatCount(token.slice(firstTab + 1, secondTab));
		const changedLines = added + deleted;
		let filePath = token.slice(secondTab + 1);
		let oldPath: string | undefined;
		if (!filePath && i + 2 < tokens.length) {
			oldPath = tokens[++i] || undefined;
			filePath = tokens[++i] ?? "";
		}
		if (!filePath) continue;
		entries.push({ path: filePath, ...(oldPath ? { oldPath } : {}), changedLines });
	}
	return entries;
}

export function parseGitNumstatZ(output: string, target: Map<string, number>): void {
	for (const entry of parseGitNumstatZEntries(output)) {
		target.set(entry.path, (target.get(entry.path) ?? 0) + entry.changedLines);
	}
}

export function countBufferLines(buf: Buffer): number {
	if (buf.length === 0) return 0;
	let lines = 0;
	for (let i = 0; i < buf.length; i++) {
		if (buf[i] === 0x0a) lines += 1;
	}
	if (buf[buf.length - 1] !== 0x0a) lines += 1;
	return lines;
}

export async function fingerprintFile(
	absPath: string,
	status: string,
	numstatLines: number,
): Promise<{ fingerprint: string; untrackedLines?: number }> {
	if (status[0] === "D" || status[1] === "D") {
		return { fingerprint: `deleted:${status}:${numstatLines}` };
	}
	try {
		const st = await stat(absPath);
		if (!st.isFile()) {
			return { fingerprint: `nonfile:${status}:${numstatLines}` };
		}
		if (st.size <= GIT_HASH_MAX_FILE_BYTES) {
			const buf = await readFile(absPath);
			const hash = createHash("sha256").update(buf).digest("hex");
			const untrackedLines = status === "??" ? countBufferLines(buf) : undefined;
			return {
				fingerprint: `${status}:${numstatLines}:${st.size}:${hash}`,
				...(untrackedLines !== undefined ? { untrackedLines } : {}),
			};
		}
		return { fingerprint: `${status}:${numstatLines}:${st.size}:${st.mtimeMs}` };
	} catch {
		return { fingerprint: `missing:${status}:${numstatLines}` };
	}
}

export async function captureGitSnapshot(cwd: string): Promise<GitSnapshot | undefined> {
	const topLevelRaw = await runGit(cwd, ["rev-parse", "--show-toplevel"]);
	if (!topLevelRaw) return undefined;
	const repoRoot = topLevelRaw.trim();
	if (!repoRoot) return undefined;

	const [statusRaw, headRaw] = await Promise.all([
		runGit(repoRoot, ["status", "--porcelain=v1", "-z", "-uall"]),
		runGit(repoRoot, ["rev-parse", "HEAD"]),
	]);
	if (statusRaw === undefined) return undefined;
	const headSha = headRaw ? headRaw.trim() || null : null;

	const entries = parseGitStatusPorcelainZ(statusRaw).slice(0, GIT_MAX_DIRTY_FILES);
	const numstatMap = new Map<string, number>();
	if (entries.length > 0) {
		const headNumstat = await runGit(repoRoot, ["diff", "--numstat", "-z", "HEAD"]);
		if (headNumstat !== undefined) {
			parseGitNumstatZ(headNumstat, numstatMap);
		} else {
			const [unstaged, staged] = await Promise.all([
				runGit(repoRoot, ["diff", "--numstat", "-z"]),
				runGit(repoRoot, ["diff", "--numstat", "-z", "--cached"]),
			]);
			if (unstaged !== undefined) parseGitNumstatZ(unstaged, numstatMap);
			if (staged !== undefined) parseGitNumstatZ(staged, numstatMap);
		}
	}

	const files = new Map<string, GitSnapshotFile>();
	await runWithConcurrency(entries, GIT_FINGERPRINT_CONCURRENCY, async (entry) => {
		const numstatLines = numstatMap.get(entry.path) ?? 0;
		const { fingerprint, untrackedLines } = await fingerprintFile(
			path.resolve(repoRoot, entry.path),
			entry.status,
			numstatLines,
		);
		const changedLines = entry.status === "??" ? (untrackedLines ?? 0) : numstatLines;
		files.set(entry.path, {
			status: entry.status,
			changedLines,
			fingerprint,
			...(entry.oldPath ? { oldPath: entry.oldPath } : {}),
		});
	});

	return { repoRoot, headSha, files };
}

export async function diffGitSnapshots(
	pre: GitSnapshot | undefined,
	post: GitSnapshot | undefined,
	cwd: string,
): Promise<{ path: string; changedLines: number }[]> {
	if (!post) return [];
	const sameRepoPre = pre && pre.repoRoot === post.repoRoot ? pre : undefined;
	const merged = new Map<string, number>();
	const addResult = (gitRelPath: string, changedLines: number): void => {
		const displayPath = toDisplayGitPath(post.repoRoot, gitRelPath, cwd);
		merged.set(displayPath, (merged.get(displayPath) ?? 0) + changedLines);
	};

	for (const [gitRelPath, postEntry] of post.files.entries()) {
		const preEntry = sameRepoPre?.files.get(gitRelPath);
		if (preEntry && preEntry.fingerprint === postEntry.fingerprint && preEntry.oldPath === postEntry.oldPath) continue;
		let changedLines: number;
		if (preEntry) {
			const delta = postEntry.changedLines - preEntry.changedLines;
			changedLines = delta > 0 ? delta : Math.max(1, postEntry.changedLines);
		} else {
			changedLines = postEntry.changedLines;
		}
		addResult(gitRelPath, changedLines);
		if ((postEntry.status[0] === "R" || postEntry.status[1] === "R") && postEntry.oldPath) {
			addResult(postEntry.oldPath, changedLines);
		}
	}

	if (sameRepoPre && post.headSha && sameRepoPre.headSha !== post.headSha) {
		const baseSha =
			sameRepoPre.headSha === null
				? post.headSha.length === 64
					? GIT_EMPTY_TREE_SHA256
					: GIT_EMPTY_TREE_SHA
				: sameRepoPre.headSha;
		if (GIT_SHA_RE.test(baseSha) && GIT_SHA_RE.test(post.headSha)) {
			const commitNumstat = await runGit(post.repoRoot, [
				"diff",
				"--numstat",
				"-M",
				"-z",
				`${baseSha}..${post.headSha}`,
				"--",
			]);
			if (commitNumstat) {
				for (const entry of parseGitNumstatZEntries(commitNumstat)) {
					addResult(entry.path, entry.changedLines);
					if (entry.oldPath) {
						addResult(entry.oldPath, entry.changedLines);
					}
				}
			}
		}
	}

	return Array.from(merged, ([filePath, changedLines]) => ({ path: filePath, changedLines }));
}

export function addUsage(base: RunUsage | undefined, delta: RunUsage, totalTurns: number): RunUsage {
	// Both inputs came from usageFromProvider, so the result is defined.
	return addRunUsage(base, delta, totalTurns)!;
}

