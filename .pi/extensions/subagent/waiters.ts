// Waiter registration and resolution owner for `subagent_wait`.
//
// Owns the pending run/plan/end waiter maps for one extension instance. It
// resolves waiters only from observed transitions and never mutates
// `RunRecord.status`; delivery claims (`deliveryState`) and completion
// notifications belong to the notification owner, with this owner reporting
// whether another waiter still holds a run before a claim is released.

import type { RunRecord } from "./domain/run.ts";
import type { PlanRecord } from "./plan.ts";

export interface WaitCompletion {
	timedOut: boolean;
	ended: boolean;
}

export interface WaiterDelivery {
	claimRunForWait(run: RunRecord): void;
	claimPlanForWait(plan: PlanRecord): void;
	releaseUnsettledClaim(run: RunRecord, stillHeldByWaiter: boolean): void;
	releaseSettledClaimOnAbort(run: RunRecord, stillHeldByWaiter: boolean): void;
}

export interface WaiterOwnerOptions {
	delivery: WaiterDelivery;
	isWaitComplete(run: RunRecord): boolean;
	getRun(id: string): RunRecord | undefined;
	getRuns(): Iterable<RunRecord>;
	formatRunsAbortMessage(targets: RunRecord[]): string;
	formatPlanAbortMessage(plan: PlanRecord): string;
}

export interface WaiterOwner {
	notifyRunWaiters(run: RunRecord): void;
	notifyPlanWaiters(plan: PlanRecord): void;
	endAllWaiters(): void;
	hasRunWaiter(runId: string): boolean;
	hasPlanWaiter(planId: string): boolean;
	waitForRunsSettled(
		targets: RunRecord[],
		timeoutMs: number,
		signal: AbortSignal | undefined,
	): Promise<WaitCompletion>;
	waitForPlanSettled(
		plan: PlanRecord,
		timeoutMs: number,
		signal: AbortSignal | undefined,
	): Promise<WaitCompletion>;
}

export function createWaiterOwner(options: WaiterOwnerOptions): WaiterOwner {
	const { delivery, isWaitComplete, getRun, getRuns } = options;
	/**
	 * Resolvers for pending `subagent_wait` calls (local patch 19), keyed by run id.
	 * A wait adds no poll loop: terminal transitions notify these maps directly.
	 */
	const settleWaiters = new Map<string, Set<(run: RunRecord) => void>>();
	/** Resolvers for pending `subagent_wait({ plan })` calls, keyed by plan id. */
	const planWaiters = new Map<string, Set<() => void>>();
	// Released at session end, before kill-on-shutdown flips any status: a waiter
	// pending when the session ends must say "ended", never "settled".
	const endWaiters = new Set<() => void>();

	const hasRunWaiter = (runId: string): boolean => (settleWaiters.get(runId)?.size ?? 0) > 0;
	const hasPlanWaiter = (planId: string): boolean => (planWaiters.get(planId)?.size ?? 0) > 0;
	const stillHeldByWaiter = (run: RunRecord): boolean =>
		hasRunWaiter(run.id) || (run.planId ? hasPlanWaiter(run.planId) : false);

	const notifyRunWaiters = (run: RunRecord): void => {
		const waiters = settleWaiters.get(run.id);
		if (!waiters) return;
		settleWaiters.delete(run.id);
		for (const waiter of waiters) waiter(run);
	};

	const notifyPlanWaiters = (plan: PlanRecord): void => {
		if (plan.status === "running") return;
		const waiters = planWaiters.get(plan.id);
		if (!waiters) return;
		planWaiters.delete(plan.id);
		for (const waiter of waiters) waiter();
	};

	const endAllWaiters = (): void => {
		for (const end of [...endWaiters]) end();
	};

	const waitForPlanSettled = (
		plan: PlanRecord,
		timeoutMs: number,
		signal: AbortSignal | undefined,
	): Promise<WaitCompletion> =>
		new Promise<WaitCompletion>((resolve, reject) => {
			delivery.claimPlanForWait(plan);
			if (plan.status !== "running") return resolve({ timedOut: false, ended: false });
			let settled = false;
			let sawEnded = false;
			const waiter = (): void => finish(false);
			const cleanup = (): void => {
				const set = planWaiters.get(plan.id);
				if (set) {
					set.delete(waiter);
					if (set.size === 0) planWaiters.delete(plan.id);
				}
				endWaiters.delete(end);
				clearTimeout(timer);
				signal?.removeEventListener("abort", onAbort);
				for (const step of plan.steps) {
					for (const runId of step.runIds) {
						const run = getRun(runId);
						if (run) delivery.releaseUnsettledClaim(run, stillHeldByWaiter(run));
					}
				}
				for (const run of getRuns()) {
					if (run.planId === plan.id) {
						delivery.releaseUnsettledClaim(run, stillHeldByWaiter(run));
					}
				}
			};
			const timer = setTimeout(() => finish(true), Math.max(0, timeoutMs));
			const end = (): void => {
				sawEnded = true;
				finish(false);
			};
			const finish = (timedOut: boolean): void => {
				if (settled) return;
				settled = true;
				cleanup();
				resolve({ timedOut, ended: sawEnded });
			};
			const onAbort = (): void => {
				if (settled) return;
				settled = true;
				cleanup();
				for (const step of plan.steps) {
					for (const runId of step.runIds) {
						const run = getRun(runId);
						if (run) delivery.releaseSettledClaimOnAbort(run, stillHeldByWaiter(run));
					}
				}
				for (const run of getRuns()) {
					if (run.planId === plan.id) {
						delivery.releaseSettledClaimOnAbort(run, stillHeldByWaiter(run));
					}
				}
				reject(new Error(options.formatPlanAbortMessage(plan)));
			};
			if (signal?.aborted) {
				onAbort();
				return;
			}
			endWaiters.add(end);
			let set = planWaiters.get(plan.id);
			if (!set) {
				set = new Set();
				planWaiters.set(plan.id, set);
			}
			set.add(waiter);
			signal?.addEventListener("abort", onAbort, { once: true });
		});

	const waitForRunsSettled = (
		targets: RunRecord[],
		timeoutMs: number,
		signal: AbortSignal | undefined,
	): Promise<WaitCompletion> =>
		new Promise<WaitCompletion>((resolve, reject) => {
			for (const run of targets) delivery.claimRunForWait(run);
			const pending = new Set(targets.filter((run) => !isWaitComplete(run)));
			if (pending.size === 0) return resolve({ timedOut: false, ended: false });
			let settled = false;
			const registered = new Map<string, (run: RunRecord) => void>();
			const cleanup = (): void => {
				for (const [runId, waiter] of registered) {
					const set = settleWaiters.get(runId);
					if (set) {
						set.delete(waiter);
						if (set.size === 0) settleWaiters.delete(runId);
					}
				}
				registered.clear();
				endWaiters.delete(end);
				clearTimeout(timer);
				signal?.removeEventListener("abort", onAbort);
				for (const run of targets) {
					delivery.releaseUnsettledClaim(run, stillHeldByWaiter(run));
				}
			};
			const timer = setTimeout(() => finish(true), Math.max(0, timeoutMs));
			let sawEnded = false;
			const end = (): void => {
				sawEnded = true;
				finish(false);
			};
			const finish = (timedOut: boolean): void => {
				if (settled) return;
				settled = true;
				cleanup();
				resolve({ timedOut, ended: sawEnded });
			};
			const onAbort = (): void => {
				if (settled) return;
				settled = true;
				cleanup();
				for (const run of targets) {
					delivery.releaseSettledClaimOnAbort(run, stillHeldByWaiter(run));
				}
				reject(new Error(options.formatRunsAbortMessage(targets)));
			};
			if (signal?.aborted) {
				onAbort();
				return;
			}
			endWaiters.add(end);
			for (const run of pending) {
				const waiter = (): void => {
					pending.delete(run);
					if (pending.size === 0) finish(false);
				};
				let set = settleWaiters.get(run.id);
				if (!set) {
					set = new Set();
					settleWaiters.set(run.id, set);
				}
				set.add(waiter);
				registered.set(run.id, waiter);
			}
			signal?.addEventListener("abort", onAbort, { once: true });
		});

	return {
		notifyRunWaiters,
		notifyPlanWaiters,
		endAllWaiters,
		hasRunWaiter,
		hasPlanWaiter,
		waitForRunsSettled,
		waitForPlanSettled,
	};
}
