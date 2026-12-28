// Cleanup operation for `subagent_clean`.
//
// Reaps settled run records and optionally removes their run directories while
// consulting the worker-owner transcript occupancy answers. Foreign-session
// indexes are read and rewritten through the injected persistence coordinator.

import { existsSync } from "node:fs";
import { readFile, readdir, rm } from "node:fs/promises";
import type { Dirent } from "node:fs";
import * as path from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

import type { SubagentCleanOutcome, SubagentCleanParams } from "../domain/parent-tool-runtime.ts";
import type { RunRecord } from "../domain/run.ts";
import type { PersistenceCoordinator } from "../persistence/coordinator.ts";
import { LEGACY_RUNS_DIR, RUNS_DIR } from "../persistence/coordinator.ts";
import type { RunRegistry } from "../registry.ts";
import { isSameOrDescendant } from "./helpers.ts";
import type { WorkerOwner } from "../worker-owner.ts";

export interface CleanOperationOptions {
	ensureSessionPaths(ctx: ExtensionContext): Promise<void>;
	runs: RunRegistry;
	workerOwner: WorkerOwner;
	persistence: PersistenceCoordinator;
	persist(): Promise<void>;
	getAgentDir(): string;
}

export interface CleanOperations {
	clean(params: SubagentCleanParams, ctx: ExtensionContext): Promise<SubagentCleanOutcome>;
}

export function createCleanOperations(options: CleanOperationOptions): CleanOperations {
	const { runs, workerOwner, persistence, persist } = options;

	const clean = async (params: SubagentCleanParams, ctx: ExtensionContext): Promise<SubagentCleanOutcome> => {
		await options.ensureSessionPaths(ctx);
		const deleteFiles = params.delete_files ?? false;
		const cutoff = Date.now() - (params.older_than_hours ?? 0) * 3_600_000;

		const targets: RunRecord[] = [...runs.values()];
		const seenIds = new Set<string>(targets.map((r) => r.id));
		const foreignRemovedIds = new Map<string, Set<string>>();
		const runOrigin = new Map<RunRecord, string>();

		if (params.all_sessions) {
			const seenSessions = new Set<string>();
			for (const rootDir of [RUNS_DIR, LEGACY_RUNS_DIR]) {
				const root = path.join(options.getAgentDir(), rootDir);
				let dirs: Dirent[] = [];
				try {
					dirs = await readdir(root, { withFileTypes: true });
				} catch {
					dirs = [];
				}
				for (const entry of dirs) {
					if (!entry.isDirectory() || entry.name === persistence.sessionId) continue;
					if (rootDir === LEGACY_RUNS_DIR && seenSessions.has(entry.name)) continue;
					const indexPath = path.join(root, entry.name, "runs.json");
					if (rootDir === RUNS_DIR && existsSync(indexPath)) {
						seenSessions.add(entry.name);
					}
					try {
						const parsed = JSON.parse(await readFile(indexPath, "utf8")) as unknown;
						if (!Array.isArray(parsed)) continue;
						const foreignRuns = parsed.filter(
							(run): run is RunRecord => Boolean(run && typeof run === "object" && (run as RunRecord).id),
						);
						foreignRemovedIds.set(indexPath, new Set());
						for (const run of foreignRuns) {
							if (seenIds.has(run.id)) continue;
							seenIds.add(run.id);
							targets.push(run);
							runOrigin.set(run, indexPath);
						}
					} catch {
						// No index for this directory.
					}
				}
			}
		}

		let killed = 0;
		let deleted = 0;
		let skipped = 0;
		let deletedTranscripts = 0;
		const retained: string[] = [];
		for (const run of targets) {
			// holdsChild, not !isTerminal: cleaning up must never kill an
			// interrupted run's child, which still holds the resumable session.
			if (workerOwner.holdsWorker(run)) {
				skipped++;
				continue;
			}
			if (run.finishedAt && run.finishedAt > cutoff) {
				skipped++;
				continue;
			}
			// A resumed run keeps its transcript in its ANCESTOR's run dir, so
			// deleting that dir would pull the file out from under a run that
			// may still be running. pi holds the descriptor open, so the child
			// would keep writing to an unlinked inode and lose every entry
			// silently. Leave the dir alone and say so.
			if (deleteFiles && run.runDir && workerOwner.runDirOwnsLiveTranscript(run, targets)) {
				retained.push(run.id);
				skipped++;
				continue;
			}
			killed++;
			if (deleteFiles && run.runDir) {
				// Normally the transcript outlives the run and stays resumable.
				// Deleting the run dir destroys it, so say so rather than losing
				// a conversation the user may still want to resume.
				if (
					run.sessionFile &&
					existsSync(run.sessionFile) &&
					isSameOrDescendant(run.runDir, run.sessionFile)
				) {
					deletedTranscripts++;
				}
				await rm(run.runDir, { recursive: true, force: true }).catch(() => undefined);
				deleted++;
				if (runs.get(run.id) === run) {
					runs.delete(run.id);
				} else {
					const origin = runOrigin.get(run);
					if (origin) foreignRemovedIds.get(origin)?.add(run.id);
				}
			}
		}
		if (deleteFiles) {
			await persist();
			for (const [indexPath, removedIds] of foreignRemovedIds) {
				if (removedIds.size === 0) continue;
				try {
					const parsed = JSON.parse(await readFile(indexPath, "utf8")) as unknown;
					if (!Array.isArray(parsed)) continue;
					const freshRuns = parsed.filter(
						(run): run is RunRecord => Boolean(run && typeof run === "object" && (run as RunRecord).id),
					);
					const remaining = freshRuns.filter((run) => !removedIds.has(run.id));
					await persistence.writeIndex(indexPath, remaining);
				} catch (error) {
					const code = (error as NodeJS.ErrnoException | undefined)?.code;
					if (code === "ENOENT") continue;
					console.error(
						`[subagent] Failed to persist cleaned runs to ${indexPath}: ${error instanceof Error ? error.message : String(error)}`,
					);
				}
			}
		}
		return { deleteFiles, killed, deleted, skipped, deletedTranscripts, retained };
	};

	return { clean };
}
