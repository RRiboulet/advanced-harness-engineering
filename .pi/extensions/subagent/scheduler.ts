// Queue/concurrency scheduler for subagent runs.
//
// Owns the `launching` set and in-flight drains for one parent instance, and
// makes only queue/capacity decisions: admit queued runs up to `maxConcurrent`,
// persist the admission, then invoke the injected worker transport while
// respecting shutdown cancellation. It knows nothing about plan dependencies,
// persistence formats, RPC or concrete worker processes.

import type { RunRecord } from "./domain/run.ts";
import type { WorkerTransport } from "./domain/worker-transport.ts";

export interface LaunchSchedulerOptions {
	maxConcurrent: number;
	/** Injected worker transport; the scheduler never imports RPC/process code. */
	transport: WorkerTransport;
	isShuttingDown(): boolean;
	/** Runs in queue/insertion order; the scheduler picks the first `queued` run. */
	listRuns(): Iterable<RunRecord>;
	/** Occupied concurrency slots (running or interrupted workers). */
	activeSlotCount(): number;
	/** Admit one queued run (the runtime marks it running and stamps startedAt). */
	admit(run: RunRecord): void;
	persist(): Promise<void>;
	/** Cancel an admitted run that shutdown prevented from reaching transport. */
	cancelBeforeLaunch(run: RunRecord): Promise<void>;
}

export interface LaunchScheduler {
	/** True between admission and the end of that run's transport submission. */
	isLaunching(runId: string): boolean;
	/** Admit up to capacity and submit launches; concurrent calls share the budget. */
	drainQueue(): Promise<void>;
	/** Wait until every in-flight drain has observed shutdown and released. */
	waitForDrains(): Promise<void>;
}

export function createLaunchScheduler(options: LaunchSchedulerOptions): LaunchScheduler {
	const launching = new Set<string>();
	const inFlightDrains = new Set<Promise<void>>();

	const drainQueue = (): Promise<void> => {
		const drain = (async () => {
			while (!options.isShuttingDown() && options.activeSlotCount() < options.maxConcurrent) {
				const admitted: RunRecord[] = [];
				while (!options.isShuttingDown() && options.activeSlotCount() < options.maxConcurrent) {
					const next = [...options.listRuns()].find((run) => run.status === "queued");
					if (!next) break;
					options.admit(next);
					launching.add(next.id);
					admitted.push(next);
				}
				if (admitted.length === 0) return;
				await options.persist();
				await Promise.allSettled(
					admitted.map(async (run) => {
						try {
							if (options.isShuttingDown()) {
								await options.cancelBeforeLaunch(run);
								return;
							}
							// Cancellation during the admission persist makes this a no-op:
							// its slot was already released and no worker must be spawned.
							if (run.status === "cancelled") return;
							await options.transport.launch(run);
						} finally {
							launching.delete(run.id);
						}
					}),
				);
			}
		})().finally(() => {
			inFlightDrains.delete(drain);
		});
		inFlightDrains.add(drain);
		return drain;
	};

	return {
		isLaunching: (runId) => launching.has(runId),
		drainQueue,
		async waitForDrains() {
			while (inFlightDrains.size > 0) {
				await Promise.allSettled([...inFlightDrains]);
			}
		},
	};
}
