// Planning record registry for one parent extension instance.
//
// Tracks the id -> PlanRecord identity map. Plan status and step transitions
// remain owned by plan.ts; this registry only stores the coordination handle.

import type { PlanRecord } from "../plan.ts";

export interface PlanRegistry {
	/** Canonical records; exposed for compatibility test hooks. */
	readonly records: Map<string, PlanRecord>;
	get(id: string): PlanRecord | undefined;
	has(id: string): boolean;
	set(plan: PlanRecord): void;
	delete(id: string): boolean;
	values(): IterableIterator<PlanRecord>;
	entries(): IterableIterator<[string, PlanRecord]>;
	all(): PlanRecord[];
}

export function createPlanRegistry(): PlanRegistry {
	const records = new Map<string, PlanRecord>();
	return {
		records,
		get: (id) => records.get(id),
		has: (id) => records.has(id),
		set(plan) {
			records.set(plan.id, plan);
		},
		delete: (id) => records.delete(id),
		values: () => records.values(),
		entries: () => records.entries(),
		all: () => [...records.values()],
	};
}
