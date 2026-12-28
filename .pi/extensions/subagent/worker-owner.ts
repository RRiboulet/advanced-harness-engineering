// Worker handle and transcript occupancy owner.
//
// Owns the live RPC worker handles and transcript reservations for one parent
// extension instance. It exposes worker occupancy separately from lifecycle
// wait completion: an interrupted run is wait-complete but still occupies its
// worker slot and transcript until cancelled or reaped.

import * as path from "node:path";

import type { RunRecord } from "./domain/run.ts";
import { holdsChild } from "./domain/run.ts";
import type { RpcWorkerHandle } from "./rpc-supervisor.ts";
import type { RunRegistry } from "./registry.ts";

export interface WorkerOccupancy {
	/** A concurrency slot is held while running or interrupted. */
	slotOccupied: boolean;
	/** A live RPC worker handle is attached. */
	liveHandle: boolean;
	/** The worker still owns/reserves its transcript (includes queued launch). */
	transcriptOccupied: boolean;
}

export interface WorkerOwner {
	attach(runId: string, handle: RpcWorkerHandle): void;
	getHandle(runId: string): RpcWorkerHandle | undefined;
	detach(runId: string): RpcWorkerHandle | undefined;
	handleEntries(): IterableIterator<[string, RpcWorkerHandle]>;
	hasLiveHandle(runId: string): boolean;
	claimTranscript(sessionFile: string): boolean;
	releaseTranscript(sessionFile: string): void;
	clearTranscriptClaims(): void;
	isTranscriptClaimed(sessionFile: string): boolean;
	findTranscriptUser(sessionFile: string, exceptRunId?: string): RunRecord | undefined;
	runDirOwnsLiveTranscript(
		run: RunRecord,
		candidates?: Iterable<RunRecord> | ReadonlyMap<string, RunRecord>,
	): boolean;
	holdsWorker(run: RunRecord): boolean;
	occupiesSlot(run: RunRecord): boolean;
	activeSlotCount(): number;
	occupancy(run: RunRecord): WorkerOccupancy;
}

function isSameOrDescendant(base: string, candidate: string): boolean {
	const relative = path.relative(base, candidate);
	return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

/**
 * True when deleting `run.runDir` would remove a transcript still held by a
 * live run. `subagent_resume` allocates a fresh run dir but keeps the
 * ancestor's transcript, so the file outliving its own directory is normal.
 */
export function runDirOwnsLiveTranscript(
	run: RunRecord,
	runs: ReadonlyMap<string, RunRecord> | Iterable<RunRecord>,
): boolean {
	if (!run.runDir) return false;
	const candidates = runs instanceof Map ? runs.values() : runs;
	for (const other of candidates) {
		if (other.id === run.id) continue;
		// holdsChild, not !isTerminal: an interrupted run's child is still alive
		// and still holds its transcript open, so its run dir is just as load
		// bearing as a running one's.
		if (!holdsChild(other.status)) continue;
		if (!other.sessionFile) continue;
		if (isSameOrDescendant(run.runDir, other.sessionFile)) return true;
	}
	return false;
}

export function createWorkerOwner(registry: RunRegistry): WorkerOwner {
	const handles = new Map<string, RpcWorkerHandle>();
	const transcriptClaims = new Set<string>();
	const owner: WorkerOwner = {
		attach(runId, handle) {
			handles.set(runId, handle);
		},
		getHandle: (runId) => handles.get(runId),
		detach(runId) {
			const handle = handles.get(runId);
			handles.delete(runId);
			return handle;
		},
		handleEntries: () => handles.entries(),
		hasLiveHandle: (runId) => Boolean(handles.get(runId)?.alive),
		claimTranscript(sessionFile) {
			if (!sessionFile || transcriptClaims.has(sessionFile)) return false;
			transcriptClaims.add(sessionFile);
			return true;
		},
		releaseTranscript(sessionFile) {
			transcriptClaims.delete(sessionFile);
		},
		clearTranscriptClaims() {
			transcriptClaims.clear();
		},
		isTranscriptClaimed: (sessionFile) => transcriptClaims.has(sessionFile),
		findTranscriptUser(sessionFile, exceptRunId) {
			for (const candidate of registry.values()) {
				if (candidate.id === exceptRunId) continue;
				if (!holdsChild(candidate.status)) continue;
				if (candidate.sessionFile === sessionFile) return candidate;
			}
			return undefined;
		},
		runDirOwnsLiveTranscript(run, candidates) {
			return runDirOwnsLiveTranscript(run, candidates ?? registry.values());
		},
		holdsWorker: (run) => holdsChild(run.status),
		occupiesSlot: (run) => run.status === "running" || run.status === "interrupted",
		activeSlotCount() {
			let count = 0;
			for (const run of registry.values()) {
				if (run.status === "running" || run.status === "interrupted") count += 1;
			}
			return count;
		},
		occupancy(run) {
			return {
				slotOccupied: run.status === "running" || run.status === "interrupted",
				liveHandle: Boolean(handles.get(run.id)?.alive),
				transcriptOccupied: holdsChild(run.status) || Boolean(run.sessionFile && transcriptClaims.has(run.sessionFile)),
			};
		},
	};
	return owner;
}
