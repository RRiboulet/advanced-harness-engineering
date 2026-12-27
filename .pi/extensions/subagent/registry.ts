// Run identity registry.
//
// Tracks the id -> RunRecord identity map for one parent extension instance.
// It owns no lifecycle decisions: status transitions belong to the lifecycle
// service and live worker handles/transcript claims belong to the worker owner.

import type { RunRecord } from "./domain/run.ts";

export interface RunRegistry {
	/** Canonical identity records; exposed for compatibility test hooks. */
	readonly records: Map<string, RunRecord>;
	readonly size: number;
	register(run: RunRecord): RunRecord;
	get(id: string): RunRecord | undefined;
	has(id: string): boolean;
	delete(id: string): boolean;
	clear(): void;
	keys(): IterableIterator<string>;
	values(): IterableIterator<RunRecord>;
	entries(): IterableIterator<[string, RunRecord]>;
	all(): RunRecord[];
	[Symbol.iterator](): IterableIterator<[string, RunRecord]>;
}

export function createRunRegistry(): RunRegistry {
	const records = new Map<string, RunRecord>();
	return {
		records,
		get size() {
			return records.size;
		},
		register(run) {
			if (typeof run.id !== "string" || run.id.length === 0) {
				throw new Error("A run record must have a non-empty id.");
			}
			records.set(run.id, run);
			return run;
		},
		get: (id) => records.get(id),
		has: (id) => records.has(id),
		delete: (id) => records.delete(id),
		clear: () => records.clear(),
		keys: () => records.keys(),
		values: () => records.values(),
		entries: () => records.entries(),
		all: () => [...records.values()],
		[Symbol.iterator]: () => records.entries(),
	};
}
