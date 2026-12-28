/**
 * Git Checkpoint Extension
 *
 * Captures shadow-index snapshot commits (tracked + untracked non-ignored files)
 * before mutating turns without touching `.git/index`, `HEAD`, branches, or
 * `git stash list`.
 *
 * Provides:
 * - Automatic checkpoints on `turn_start` (retained in a bounded ring of 20 across turns)
 * - `/checkpoint [list | save <label> | <label>]`
 * - `/undo [n]` (UI-confirmed `git checkout <sha> -- :/` via temporary index; post-checkpoint untracked files are left untouched)
 * - `session_before_fork` prompt to restore code state on `/fork`
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

export const MAX_CHECKPOINTS = 20;

export interface CheckpointEntry {
	id: string;
	sha: string;
	treeSha: string;
	entryId: string | undefined;
	label: string;
	createdAt: string;
}

export interface GitExecResult {
	stdout: string;
	stderr: string;
	code: number;
}

export type CaptureResult =
	| { status: "created"; checkpoint: CheckpointEntry }
	| { status: "clean" }
	| { status: "duplicate"; checkpoint: CheckpointEntry }
	| { status: "not-git" }
	| { status: "no-head" }
	| { status: "error"; message: string };

export interface RestoreResult {
	ok: boolean;
	error?: string;
}

export function runGit(
	cwd: string,
	args: string[],
	envOverrides?: Record<string, string | undefined>,
): Promise<GitExecResult> {
	return new Promise((resolve) => {
		const env = envOverrides ? { ...process.env, ...envOverrides } : process.env;
		execFile(
			"git",
			args,
			{
				cwd,
				env,
				maxBuffer: 16 * 1024 * 1024,
			},
			(error, stdout, stderr) => {
				if (!error) {
					resolve({ stdout: stdout ?? "", stderr: stderr ?? "", code: 0 });
					return;
				}
				const errWithCode = error as NodeJS.ErrnoException & { code?: number | string };
				const code = typeof errWithCode.code === "number" ? errWithCode.code : 1;
				resolve({
					stdout: stdout ?? "",
					stderr: stderr || error.message || "git command failed",
					code,
				});
			},
		);
	});
}

export async function captureShadowSnapshot(options: {
	cwd: string;
	label: string;
	entryId?: string;
	lastTreeSha?: string;
	lastCheckpoint?: CheckpointEntry;
	nextId: () => string;
}): Promise<CaptureResult> {
	const { cwd, label, entryId, lastTreeSha, lastCheckpoint, nextId } = options;

	const inside = await runGit(cwd, ["rev-parse", "--is-inside-work-tree"]);
	if (inside.code !== 0 || inside.stdout.trim() !== "true") {
		return { status: "not-git" };
	}

	// One rev-parse observes HEAD and its tree together. --revs-only exits 0
	// with a short or empty output when a revision cannot resolve (unborn HEAD,
	// missing tree object, non-tree HEAD), so validate the exact two-line result.
	const headRes = await runGit(cwd, ["rev-parse", "--revs-only", "HEAD", "HEAD^{tree}"]);
	const revisionLines =
		headRes.code === 0 && headRes.stdout.trim() ? headRes.stdout.trim().split(/\r?\n/) : [];
	const objectIdPattern = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
	if (
		headRes.code !== 0 ||
		revisionLines.length !== 2 ||
		!revisionLines.every((line) => objectIdPattern.test(line)) ||
		revisionLines[0].length !== revisionLines[1].length
	) {
		return { status: "no-head" };
	}
	const headSha = revisionLines[0];

	const gitIndexRes = await runGit(cwd, ["rev-parse", "--git-path", "index"]);
	if (gitIndexRes.code !== 0) {
		return { status: "error", message: gitIndexRes.stderr.trim() || "Failed to resolve git index path" };
	}
	const indexRaw = gitIndexRes.stdout.trim();
	const indexPath = path.isAbsolute(indexRaw) ? indexRaw : path.resolve(cwd, indexRaw);

	const tmpIndexPath = path.join(
		os.tmpdir(),
		`pi-git-checkpoint-${process.pid}-${Date.now()}-${randomBytes(4).toString("hex")}`,
	);

	try {
		if (existsSync(indexPath)) {
			const indexStat = await fs.stat(indexPath);
			await fs.copyFile(indexPath, tmpIndexPath);
			// A fresh copy mtime can hide same-size edits from Git's racy-index check.
			await fs.utimes(tmpIndexPath, indexStat.atime, indexStat.mtime);
		}

		const shadowEnv = { GIT_INDEX_FILE: tmpIndexPath };

		const addRes = await runGit(cwd, ["add", "-A"], shadowEnv);
		if (addRes.code !== 0) {
			return { status: "error", message: addRes.stderr.trim() || "git add -A failed" };
		}

		const writeTreeRes = await runGit(cwd, ["write-tree"], shadowEnv);
		if (writeTreeRes.code !== 0) {
			return { status: "error", message: writeTreeRes.stderr.trim() || "git write-tree failed" };
		}
		const treeSha = writeTreeRes.stdout.trim();

		// A clean tree is a real commit-tree baseline unless the latest checkpoint already records it.
		if (lastTreeSha && treeSha === lastTreeSha && lastCheckpoint) {
			return { status: "duplicate", checkpoint: lastCheckpoint };
		}

		const commitRes = await runGit(cwd, [
			"commit-tree",
			treeSha,
			"-p",
			headSha,
			"-m",
			`pi-checkpoint: ${label}`,
		]);
		if (commitRes.code !== 0) {
			return { status: "error", message: commitRes.stderr.trim() || "git commit-tree failed" };
		}

		const checkpoint: CheckpointEntry = {
			id: nextId(),
			sha: commitRes.stdout.trim(),
			treeSha,
			entryId,
			label,
			createdAt: new Date().toISOString(),
		};

		return { status: "created", checkpoint };
	} finally {
		await fs.rm(tmpIndexPath, { force: true }).catch(() => {});
	}
}

function parseNullDelimitedPaths(stdout: string): string[] {
	return stdout.split("\0").filter((entry) => entry.length > 0);
}

function isPathInsideRoot(root: string, target: string): boolean {
	const relative = path.relative(root, target);
	return (
		relative.length > 0 &&
		relative !== ".." &&
		!relative.startsWith(`..${path.sep}`) &&
		!path.isAbsolute(relative)
	);
}

/**
 * Restores the working tree to the given checkpoint commit using `git checkout <sha> -- :/`
 * against a temporary `GIT_INDEX_FILE` so the user's real `.git/index` is never overwritten and
 * restore works from any repo subdirectory. Only after checkout succeeds are tracked paths that
 * the checkpoint omitted deleted from the working tree; an empty checkpoint tree skips checkout,
 * so deletions are the whole restore. If checkout fails, nothing is deleted. Unrelated untracked
 * files created after the checkpoint are intentionally left untouched. A plain `mv` of an
 * untracked file is also left in place, because its destination is indistinguishable from a new
 * untracked file.
 */
export async function restoreSnapshot(cwd: string, sha: string): Promise<RestoreResult> {
	const tmpIndexPath = path.join(
		os.tmpdir(),
		`pi-git-checkpoint-restore-${process.pid}-${Date.now()}-${randomBytes(4).toString("hex")}`,
	);
	try {
		const rootRes = await runGit(cwd, ["rev-parse", "--show-toplevel"]);
		if (rootRes.code !== 0) {
			return { ok: false, error: rootRes.stderr.trim() || "Failed to resolve git repository root" };
		}
		let repoRoot: string;
		try {
			repoRoot = await fs.realpath(path.resolve(rootRes.stdout.trim()));
		} catch (error) {
			return {
				ok: false,
				error: error instanceof Error ? error.message : "Failed to resolve git repository root",
			};
		}

		// Validate the checkpoint first so an invalid sha never deletes working-tree files.
		const checkpointRes = await runGit(repoRoot, ["ls-tree", "--full-tree", "-r", "-z", "--name-only", sha]);
		if (checkpointRes.code !== 0) {
			return {
				ok: false,
				error: checkpointRes.stderr.trim() || `git ls-tree exited with code ${checkpointRes.code}`,
			};
		}
		const checkpointPaths = parseNullDelimitedPaths(checkpointRes.stdout);
		const checkpointSet = new Set(checkpointPaths);

		const headRes = await runGit(repoRoot, ["ls-tree", "--full-tree", "-r", "-z", "--name-only", "HEAD"]);
		if (headRes.code !== 0) {
			return { ok: false, error: headRes.stderr.trim() || "Failed to list tracked paths from HEAD" };
		}
		// Run from the repo root so paths outside a nested cwd are included.
		const indexRes = await runGit(repoRoot, ["ls-files", "-z"]);
		if (indexRes.code !== 0) {
			return { ok: false, error: indexRes.stderr.trim() || "Failed to list tracked paths from index" };
		}
		const trackedPaths = new Set([
			...parseNullDelimitedPaths(headRes.stdout),
			...parseNullDelimitedPaths(indexRes.stdout),
		]);

		if (checkpointPaths.length > 0) {
			const res = await runGit(repoRoot, ["checkout", sha, "--", ":/"], { GIT_INDEX_FILE: tmpIndexPath });
			if (res.code !== 0) {
				return { ok: false, error: res.stderr.trim() || `git checkout exited with code ${res.code}` };
			}
		}

		for (const relPath of trackedPaths) {
			if (checkpointSet.has(relPath)) continue;

			const candidate = path.resolve(repoRoot, relPath);
			if (!isPathInsideRoot(repoRoot, candidate)) {
				return { ok: false, error: `Refusing to delete path outside repository: ${relPath}` };
			}

			let stat;
			try {
				stat = await fs.lstat(candidate);
			} catch (error) {
				// ENOTDIR is absence, not a failed restore.
				const code = (error as NodeJS.ErrnoException).code;
				if (code === "ENOENT" || code === "ENOTDIR") continue;
				return {
					ok: false,
					error: error instanceof Error ? error.message : `Failed to inspect ${relPath}`,
				};
			}

			// Never remove directories: they may contain files the checkpoint or untracked set keeps.
			if (stat.isDirectory()) continue;

			const parentReal = await fs.realpath(path.dirname(candidate)).catch(() => null);
			if (!parentReal || !isPathInsideRoot(repoRoot, path.join(parentReal, path.basename(candidate)))) {
				return { ok: false, error: `Refusing to delete path outside repository: ${relPath}` };
			}

			try {
				if (stat.isSymbolicLink()) {
					// Remove the symlink itself without following its target.
					await fs.unlink(candidate);
				} else if (stat.isFile()) {
					await fs.rm(candidate, { force: true });
				}
			} catch (error) {
				return {
					ok: false,
					error: error instanceof Error ? error.message : `Failed to delete ${relPath}`,
				};
			}
		}

		return { ok: true };
	} finally {
		await fs.rm(tmpIndexPath, { force: true }).catch(() => {});
	}
}

export function formatCheckpointList(checkpoints: readonly CheckpointEntry[]): string {
	if (checkpoints.length === 0) {
		return "No checkpoints recorded in this session.";
	}
	const lines = ["Recorded checkpoints (oldest to newest):"];
	for (let i = 0; i < checkpoints.length; i++) {
		const cp = checkpoints[i];
		lines.push(`${i + 1}. [${cp.id}] ${cp.label} (${cp.sha.slice(0, 7)}) @ ${cp.createdAt}`);
	}
	return lines.join("\n");
}

export function parseCheckpointCommandArgs(args: string): { mode: "list" } | { mode: "save"; label: string } {
	const trimmed = args.trim();
	if (!trimmed || trimmed === "list") {
		return { mode: "list" };
	}
	if (trimmed === "save") {
		return { mode: "save", label: "manual" };
	}
	if (trimmed.startsWith("save ")) {
		const label = trimmed.slice(5).trim();
		return { mode: "save", label: label || "manual" };
	}
	return { mode: "save", label: trimmed };
}

export function resolveUndoTarget(
	checkpoints: readonly CheckpointEntry[],
	args: string,
): { index: number; checkpoint: CheckpointEntry } | { error: string } {
	if (checkpoints.length === 0) {
		return { error: "No checkpoints available to restore." };
	}
	const trimmed = args.trim();
	if (!trimmed) {
		const index = checkpoints.length;
		return { index, checkpoint: checkpoints[index - 1] };
	}
	const parsed = Number.parseInt(trimmed, 10);
	if (!Number.isInteger(parsed) || String(parsed) !== trimmed || parsed < 1 || parsed > checkpoints.length) {
		return { error: `Invalid checkpoint index "${trimmed}". Expected 1..${checkpoints.length}.` };
	}
	return { index: parsed, checkpoint: checkpoints[parsed - 1] };
}

// Duplicate clean turns share their existing baseline checkpoint object. The
// associations live on that object and are dropped when it leaves the ring.
const checkpointEntryAliases = new WeakMap<CheckpointEntry, Set<string>>();

function associateCheckpointEntryId(checkpoint: CheckpointEntry, entryId: string | undefined): void {
	if (!entryId) return;
	const aliases = checkpointEntryAliases.get(checkpoint);
	if (aliases) {
		aliases.add(entryId);
		return;
	}
	checkpointEntryAliases.set(checkpoint, new Set([entryId]));
}

export function createCheckpointRing(maxSize = MAX_CHECKPOINTS) {
	const items: CheckpointEntry[] = [];
	let seq = 0;

	return {
		list(): CheckpointEntry[] {
			return [...items];
		},
		latest(): CheckpointEntry | undefined {
			return items[items.length - 1];
		},
		nextId(): string {
			seq += 1;
			return `cp-${seq}`;
		},
		push(entry: CheckpointEntry): void {
			if (items.length >= maxSize) {
				const evicted = items.shift();
				if (evicted) checkpointEntryAliases.delete(evicted);
			}
			items.push(entry);
		},
		findByEntryId(entryId: string): CheckpointEntry | undefined {
			for (let i = items.length - 1; i >= 0; i--) {
				const item = items[i];
				if (item.entryId === entryId || checkpointEntryAliases.get(item)?.has(entryId)) {
					return item;
				}
			}
			return undefined;
		},
		clear(): void {
			for (const item of items) checkpointEntryAliases.delete(item);
			items.length = 0;
			seq = 0;
		},
	};
}

function getLeafEntryId(ctx: ExtensionContext): string | undefined {
	return ctx.sessionManager?.getLeafEntry?.()?.id;
}

const CHECKPOINT_CAPTURE_FAILED_PREFIX = "Checkpoint capture failed: ";

function formatCheckpointCaptureFailure(errorOrMessage: unknown): string {
	const message =
		typeof errorOrMessage === "string"
			? errorOrMessage
			: errorOrMessage instanceof Error
				? errorOrMessage.message
				: String(errorOrMessage);
	return `${CHECKPOINT_CAPTURE_FAILED_PREFIX}${message}`;
}

export default function (pi: ExtensionAPI, capture: typeof captureShadowSnapshot = captureShadowSnapshot) {
	const ring = createCheckpointRing(MAX_CHECKPOINTS);
	let currentEntryId: string | undefined;

	const findRetainedCheckpoint = (checkpoint: CheckpointEntry): CheckpointEntry | undefined =>
		ring.list().find((item) => item === checkpoint) ??
		ring.list().find((item) => item.id === checkpoint.id && item.sha === checkpoint.sha);

	const associateEntryId = (entryId: string | undefined, checkpoint: CheckpointEntry): boolean => {
		if (!entryId) return false;
		const retained = findRetainedCheckpoint(checkpoint);
		if (!retained) return false;
		associateCheckpointEntryId(retained, entryId);
		return true;
	};

	interface PendingUserAssociation {
		checkpoint: CheckpointEntry;
		preLeafId: string | undefined;
		isDuplicate: boolean;
	}
	const pendingAssociations: PendingUserAssociation[] = [];

	const getLeafEntry = (ctx: ExtensionContext): any => {
		const sessionManager = ctx?.sessionManager as any;
		const entry = sessionManager?.getLeafEntry?.();
		if (entry) return entry;
		const leafId = sessionManager?.getLeafId?.();
		if (leafId && typeof sessionManager?.getEntry === "function") {
			return sessionManager.getEntry(leafId);
		}
		return undefined;
	};

	const isUserMessageEntry = (entry: unknown): boolean => {
		if (!entry || typeof entry !== "object") return false;
		const candidate = entry as { id?: unknown; type?: unknown; role?: unknown; message?: { role?: unknown } };
		if (typeof candidate.id !== "string") return false;
		return candidate.message?.role === "user" || candidate.role === "user";
	};

	const isSystemMessageEntry = (entry: unknown): boolean => {
		if (!entry || typeof entry !== "object") return false;
		const candidate = entry as { id?: unknown; type?: unknown; role?: unknown; message?: { role?: unknown } };
		if (typeof candidate.id !== "string") return false;
		return candidate.message?.role === "system" || candidate.role === "system";
	};

	const getSessionEntry = (ctx: ExtensionContext, entryId: string): any => {
		const sessionManager = ctx?.sessionManager as any;
		return typeof sessionManager?.getEntry === "function" ? sessionManager.getEntry(entryId) : undefined;
	};

	const pendingMatchesUserEntry = (
		pending: PendingUserAssociation,
		entryId: string,
		entry: { parentId?: string | null } | undefined,
		getEntry: (id: string) => any,
	): boolean => {
		if (pending.preLeafId === entryId) return false;
		if (entry && "parentId" in entry) {
			const anchor = pending.preLeafId ?? undefined;
			let parentId = entry.parentId ?? undefined;
			const visited = new Set<string>();
			while (true) {
				if (parentId === anchor) return true;
				if (parentId === undefined) return anchor === undefined;
				if (visited.has(parentId)) return false;
				visited.add(parentId);
				const parentEntry = getEntry(parentId);
				if (!isSystemMessageEntry(parentEntry)) return false;
				parentId = (parentEntry as { parentId?: string | null }).parentId ?? undefined;
			}
		}
		return true;
	};

	const prunePendingAssociations = () => {
		for (let i = pendingAssociations.length - 1; i >= 0; i--) {
			if (!findRetainedCheckpoint(pendingAssociations[i].checkpoint)) {
				pendingAssociations.splice(i, 1);
			}
		}
	};

	const associatePendingUser = (
		entryId: string | undefined,
		entry: { parentId?: string | null; id?: string; role?: unknown; message?: { role?: unknown } } | undefined,
		getEntry: (id: string) => any,
	): boolean => {
		if (!entryId || !isUserMessageEntry(entry)) return false;
		prunePendingAssociations();
		for (let i = pendingAssociations.length - 1; i >= 0; i--) {
			const pending = pendingAssociations[i];
			if (!pendingMatchesUserEntry(pending, entryId, entry, getEntry)) continue;
			const retained = findRetainedCheckpoint(pending.checkpoint);
			if (!retained) continue;
			// Drop this pending association and older unresolved ones: they belong to
			// earlier user events and must not later match a different user message.
			pendingAssociations.splice(0, i + 1);
			associateCheckpointEntryId(retained, entryId);
			if (!pending.isDuplicate || !retained.entryId) retained.entryId = entryId;
			return true;
		}
		return false;
	};

	const syncPendingAssociations = (ctx: ExtensionContext) => {
		if (pendingAssociations.length === 0) return;
		const leafEntry = getLeafEntry(ctx);
		if (isUserMessageEntry(leafEntry)) {
			associatePendingUser(leafEntry.id, leafEntry, (id) => getSessionEntry(ctx, id));
		}
	};

	const resetSessionState = () => {
		ring.clear();
		pendingAssociations.length = 0;
		currentEntryId = undefined;
	};

	pi.on("session_start", async () => {
		resetSessionState();
	});

	pi.on("session_shutdown", async () => {
		resetSessionState();
	});

	const syncPendingEvent = async (_event: unknown, ctx: ExtensionContext) => {
		syncPendingAssociations(ctx);
	};
	pi.on("message_start", syncPendingEvent);
	pi.on("message_update", syncPendingEvent);
	pi.on("message_end", syncPendingEvent);
	pi.on("turn_end", syncPendingEvent);
	pi.on("agent_end", syncPendingEvent);
	pi.on("agent_settled", syncPendingEvent);

	pi.on("tool_result", async (_event, ctx) => {
		syncPendingAssociations(ctx);
		const leafId = getLeafEntry(ctx)?.id;
		if (leafId) currentEntryId = leafId;
	});

	pi.on("turn_start", async (event, ctx) => {
		const leafEntry = getLeafEntry(ctx);
		const leafId = typeof leafEntry?.id === "string" ? leafEntry.id : undefined;
		const leafIsUser = isUserMessageEntry(leafEntry);
		currentEntryId = leafId;

		const latest = ring.latest();
		try {
			const res = await capture({
				cwd: ctx.cwd,
				label: `turn-${event.turnIndex}`,
				entryId: leafIsUser ? undefined : currentEntryId,
				lastTreeSha: latest?.treeSha,
				lastCheckpoint: latest,
				nextId: () => ring.nextId(),
			});
			if (res.status === "created") {
				ring.push(res.checkpoint);
				if (leafId && !leafIsUser) associateEntryId(leafId, res.checkpoint);
				pendingAssociations.push({ checkpoint: res.checkpoint, preLeafId: leafId, isDuplicate: false });
			} else if (res.status === "duplicate") {
				if (leafId && !leafIsUser) associateEntryId(leafId, res.checkpoint);
				pendingAssociations.push({ checkpoint: res.checkpoint, preLeafId: leafId, isDuplicate: true });
			} else if (res.status === "error") {
				ctx.ui.notify(formatCheckpointCaptureFailure(res.message), "error");
			}
		} catch (error) {
			ctx.ui.notify(formatCheckpointCaptureFailure(error), "error");
		}
	});

	pi.on("session_before_fork", async (event, ctx) => {
		let forkEntry: any;
		if (event.position === "before") {
			const sessionManager = ctx.sessionManager as any;
			forkEntry =
				(typeof sessionManager?.getEntry === "function" && sessionManager.getEntry(event.entryId)) ??
				(getLeafEntry(ctx)?.id === event.entryId ? getLeafEntry(ctx) : undefined);
			if (!isUserMessageEntry(forkEntry)) {
				return;
			}
		}
		syncPendingAssociations(ctx);
		let checkpoint = ring.findByEntryId(event.entryId);
		if (!checkpoint && event.position === "before") {
			if (associatePendingUser(event.entryId, forkEntry, (id) => getSessionEntry(ctx, id))) {
				checkpoint = ring.findByEntryId(event.entryId);
			}
		}
		if (!checkpoint || !ctx.hasUI) {
			return;
		}

		const choice = await ctx.ui.select("Restore code state to checkpoint?", [
			"Yes, restore code to that point",
			"No, keep current code",
		]);

		if (choice?.startsWith("Yes")) {
			const res = await restoreSnapshot(ctx.cwd, checkpoint.sha);
			if (!res.ok) {
				ctx.ui.notify(`Failed to restore checkpoint: ${res.error}`, "error");
				return;
			}
			ctx.ui.notify(`Code restored to checkpoint (${checkpoint.label})`, "info");
		}
	});

	pi.registerCommand("checkpoint", {
		description: "List recorded checkpoints or save a manual file-level snapshot",
		handler: async (args, ctx) => {
			const parsed = parseCheckpointCommandArgs(args ?? "");
			if (parsed.mode === "list") {
				ctx.ui.notify(formatCheckpointList(ring.list()), "info");
				return;
			}

			const leafId = getLeafEntryId(ctx);
			if (leafId) currentEntryId = leafId;

			const latest = ring.latest();
			let res: CaptureResult;
			try {
				res = await capture({
					cwd: ctx.cwd,
					label: parsed.label,
					entryId: currentEntryId,
					lastTreeSha: latest?.treeSha,
					lastCheckpoint: latest,
					nextId: () => ring.nextId(),
				});
			} catch (error) {
				ctx.ui.notify(formatCheckpointCaptureFailure(error), "error");
				return;
			}

			switch (res.status) {
				case "created":
					ring.push(res.checkpoint);
					ctx.ui.notify(
						`Checkpoint [${res.checkpoint.id}] saved: ${res.checkpoint.label} (${res.checkpoint.sha.slice(0, 7)})`,
						"info",
					);
					break;
				case "clean":
					ctx.ui.notify("Working tree is clean — no checkpoint created.", "info");
					break;
				case "duplicate":
					associateEntryId(currentEntryId, res.checkpoint);
					ctx.ui.notify(
						`Working tree matches latest checkpoint [${res.checkpoint.id}] — skipped.`,
						"info",
					);
					break;
				case "not-git":
				case "no-head":
					ctx.ui.notify("Not in a git repository with a HEAD commit — no checkpoint created.", "info");
					break;
				case "error":
					ctx.ui.notify(`Failed to create checkpoint: ${res.message}`, "error");
					break;
			}
		},
	});

	pi.registerCommand("undo", {
		description: "Restore working tree to latest checkpoint (or index N); leaves post-checkpoint untracked files untouched",
		handler: async (args, ctx) => {
			const target = resolveUndoTarget(ring.list(), args ?? "");
			if ("error" in target) {
				ctx.ui.notify(target.error, "warning");
				return;
			}

			if (!ctx.hasUI) {
				return;
			}

			const { index, checkpoint } = target;
			const confirmed = await ctx.ui.confirm(
				"Restore checkpoint?",
				`Restore working tree to checkpoint #${index} [${checkpoint.id}] "${checkpoint.label}" (${checkpoint.sha.slice(0, 7)})? Post-checkpoint untracked files are left untouched.`,
			);
			if (!confirmed) {
				ctx.ui.notify("Restore cancelled.", "info");
				return;
			}

			const res = await restoreSnapshot(ctx.cwd, checkpoint.sha);
			if (!res.ok) {
				ctx.ui.notify(`Failed to restore checkpoint: ${res.error}`, "error");
				return;
			}
			ctx.ui.notify(
				`Restored working tree to checkpoint #${index} [${checkpoint.id}] (${checkpoint.label})`,
				"info",
			);
		},
	});
}

export const __test__ = {
	MAX_CHECKPOINTS,
	captureShadowSnapshot,
	createCheckpointRing,
	formatCheckpointList,
	parseCheckpointCommandArgs,
	resolveUndoTarget,
	restoreSnapshot,
	runGit,
};
