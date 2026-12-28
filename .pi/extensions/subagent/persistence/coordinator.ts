// Persistence coordinator: session index paths, serialization, ordered writes
// and one-shot reload sequencing for runs.json and plans.json.
//
// The runtime owns live run records and plan records; this infrastructure
// module owns only how they reach disk and how persisted indexes are read back.
// Writes stay on one chain and always replace runs.json before plans.json, so a
// crash between the two renames leaves the run index newer than the plan index
// exactly as plan reconciliation expects. Atomic single-file writes keep the
// existing temp-file + rename format and file mode.

import { randomUUID } from "node:crypto";
import type { Dirent } from "node:fs";
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import * as path from "node:path";

import type { RunRecord } from "../domain/run.ts";
import { syncPlanUsage, type PlanRecord } from "../plan.ts";

export const RUNS_DIR = "subagents";
export const LEGACY_RUNS_DIR = "tmux-subagents";

export type WriteIndexAtomic = (filePath: string, value: unknown) => Promise<void>;

/** Write one JSON index atomically with the existing formatting and mode. */
export async function writeJsonAtomic(filePath: string, value: unknown): Promise<void> {
	const temporaryPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
	await writeFile(temporaryPath, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
	await rename(temporaryPath, filePath);
}

/** Read an index from its canonical path, falling back to legacy only on ENOENT. */
export async function readIndexWithLegacyFallback<T>(
	canonicalPath: string,
	legacyPath: string,
): Promise<T | undefined> {
	try {
		return JSON.parse(await readFile(canonicalPath, "utf8")) as T;
	} catch (err) {
		if ((err as NodeJS.ErrnoException)?.code !== "ENOENT" || !legacyPath) return undefined;
		try {
			return JSON.parse(await readFile(legacyPath, "utf8")) as T;
		} catch {
			return undefined;
		}
	}
}

export interface PersistenceCoordinatorOptions {
	/** Read when a session is opened, never at module import time. */
	getAgentDir: () => string;
	/** Read live values at persist-call time; records stay owned by the runtime. */
	getRuns: () => Iterable<RunRecord>;
	getPlans: () => Iterable<PlanRecord>;
	/** Deterministic write seam; production uses the atomic JSON writer. */
	writeIndexAtomic?: WriteIndexAtomic;
	/** Failure reporting; defaults to the existing stderr diagnostic. */
	logError?: (message: string) => void;
}

export interface PersistenceReloadHooks {
	restorePlan: (plan: PlanRecord) => void;
	/** Normalize and register one loaded run; true when the record was mutated. */
	restoreRun: (run: RunRecord) => boolean;
	/** One-shot plan reconciliation, after both indexes are in memory. */
	reconcile: () => Promise<void>;
}

export interface PersistenceCoordinator {
	readonly hasSession: boolean;
	readonly sessionId: string;
	readonly sessionRunsDir: string;
	/** Record session paths synchronously, then create the session run directory. */
	openSession: (sessionId: string) => Promise<void>;
	/** Serialize runs and plans; runs.json is replaced before plans.json. */
	persist: () => Promise<void>;
	/** Load plans, then runs, persist run normalization, then reconcile once. */
	reload: (hooks: PersistenceReloadHooks) => Promise<void>;
	/** Write a JSON index through the configured atomic writer (e.g. cleanup). */
	writeIndex: (filePath: string, value: unknown) => Promise<void>;
	/** Remove run directories older than gcDays except the current session's. */
	gcRunDirectories: (gcDays: number) => Promise<void>;
}

interface SessionPaths {
	sessionId: string;
	sessionRunsDir: string;
	runsIndexPath: string;
	plansIndexPath: string;
	legacyRunsIndexPath: string;
	legacyPlansIndexPath: string;
}

export function createPersistenceCoordinator(
	options: PersistenceCoordinatorOptions,
): PersistenceCoordinator {
	const writeIndexAtomic = options.writeIndexAtomic ?? writeJsonAtomic;
	const logError =
		options.logError ??
		((message: string) => {
			console.error(message);
		});
	let paths: SessionPaths | undefined;
	let persistChain: Promise<void> = Promise.resolve();
	let reconciled = false;

	const writeIndex = (filePath: string, value: unknown): Promise<void> => writeIndexAtomic(filePath, value);
	const persist = (): Promise<void> => {
		if (!paths) return Promise.resolve();
		const activePaths = paths;
		const runSnapshot = [...options.getRuns()];
		for (const plan of options.getPlans()) {
			syncPlanUsage(plan, runSnapshot
				.filter((run) => run.planId === plan.id)
				.map((run) => ({ runId: run.id, stepId: run.stepId, sessionFile: run.sessionFile, usage: run.usage })));
		}
		const planSnapshot = [...options.getPlans()];
		persistChain = persistChain
			.then(async () => {
				await writeIndexAtomic(activePaths.runsIndexPath, runSnapshot);
				if (activePaths.plansIndexPath) await writeIndexAtomic(activePaths.plansIndexPath, planSnapshot);
			})
			.catch((error) => {
				logError(`[subagent] Failed to persist runs: ${error instanceof Error ? error.message : String(error)}`);
			});
		return persistChain;
	};

	return {
		get hasSession(): boolean {
			return paths !== undefined;
		},
		get sessionId(): string {
			return paths?.sessionId ?? "";
		},
		get sessionRunsDir(): string {
			return paths?.sessionRunsDir ?? "";
		},
		async openSession(sessionId: string): Promise<void> {
			if (paths) return;
			const agentDir = options.getAgentDir();
			const sessionRunsDir = path.join(agentDir, RUNS_DIR, sessionId);
			const legacySessionRunsDir = path.join(agentDir, LEGACY_RUNS_DIR, sessionId);
			paths = {
				sessionId,
				sessionRunsDir,
				runsIndexPath: path.join(sessionRunsDir, "runs.json"),
				plansIndexPath: path.join(sessionRunsDir, "plans.json"),
				legacyRunsIndexPath: path.join(legacySessionRunsDir, "runs.json"),
				legacyPlansIndexPath: path.join(legacySessionRunsDir, "plans.json"),
			};
			await mkdir(sessionRunsDir, { recursive: true, mode: 0o700 });
		},
		persist,
		async reload(hooks: PersistenceReloadHooks): Promise<void> {
			if (!paths || reconciled) return;
			reconciled = true;
			const activePaths = paths;
			// Plans FIRST: everything below may persist (reconciliation, then the
			// caller's drain), and persisting with an empty plans map would erase
			// `plans.json` before it was ever read.
			const parsedPlans = await readIndexWithLegacyFallback<PlanRecord[]>(
				activePaths.plansIndexPath,
				activePaths.legacyPlansIndexPath,
			);
			if (parsedPlans) {
				for (const plan of parsedPlans) {
					if (!plan?.id || !Array.isArray(plan.steps)) continue;
					hooks.restorePlan(plan);
				}
			}
			let mutated = false;
			const parsedRuns = await readIndexWithLegacyFallback<RunRecord[]>(
				activePaths.runsIndexPath,
				activePaths.legacyRunsIndexPath,
			);
			if (parsedRuns) {
				for (const run of parsedRuns) {
					if (!run?.id) continue;
					if (hooks.restoreRun(run)) mutated = true;
				}
			}
			if (mutated) await persist();
			// After BOTH indexes are in memory, because reconciliation's job is to
			// make them agree.
			await hooks.reconcile();
		},
		writeIndex,
		async gcRunDirectories(gcDays: number): Promise<void> {
			if (gcDays <= 0 || !paths) return;
			const cutoff = Date.now() - gcDays * 24 * 60 * 60 * 1000;
			const currentSessionId = paths.sessionId;
			for (const rootDir of [RUNS_DIR, LEGACY_RUNS_DIR]) {
				const root = path.join(options.getAgentDir(), rootDir);
				let entries: Dirent[];
				try {
					entries = await readdir(root, { withFileTypes: true });
				} catch {
					continue;
				}
				for (const entry of entries) {
					if (!entry.isDirectory() || entry.name === currentSessionId) continue;
					const dir = path.join(root, entry.name);
					try {
						const info = await stat(dir);
						if (info.mtimeMs < cutoff) await rm(dir, { recursive: true, force: true });
					} catch {
						// Best-effort cleanup.
					}
				}
			}
		},
	};
}
