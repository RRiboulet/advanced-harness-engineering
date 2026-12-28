// Cancel and interrupt operations for the management tool adapters.
//
// Shares cancellation semantics with the plan cascade and worker/interrupt
// confirmation polling. Status transitions stay with the lifecycle service,
// plan transitions with plan.ts, and worker handle ownership with worker-owner.

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

import type {
	SubagentCancelOutcome,
	SubagentInterruptOutcome,
} from "../domain/parent-tool-runtime.ts";
import { resolveSubagentWaitRef } from "../../orchestrator/events.ts";
import type { RunRecord } from "../domain/run.ts";
import type { RunLifecycleService } from "../lifecycle.ts";
import type { NotificationOwner } from "../notifications.ts";
import { cancelPlan } from "../plan.ts";
import type { PlanExecution } from "../planning-execution.ts";
import type { PlanRegistry } from "./plan-registry.ts";
import type { PlanRunViews } from "./plan-run-views.ts";
import type { RunRegistry } from "../registry.ts";
import { abortableDelay } from "./helpers.ts";
import type { RunCancellation } from "./run-cancellation.ts";
import type { WaiterOwner } from "../waiters.ts";
import type { WorkerOwner } from "../worker-owner.ts";

export interface RunControlOperationOptions {
	ensureSessionPaths(ctx: ExtensionContext): Promise<void>;
	runs: RunRegistry;
	plans: PlanRegistry;
	lifecycle: RunLifecycleService;
	workerOwner: WorkerOwner;
	notifications: NotificationOwner;
	waiters: WaiterOwner;
	planViews: PlanRunViews;
	planExecution: PlanExecution;
	cancellation: RunCancellation;
	persist(): Promise<void>;
	refreshStatusWidget(): void;
	drainQueue(): Promise<void>;
	interruptConfirmMs: number;
}

export interface RunControlOperations {
	cancel(rawId: string, ctx: ExtensionContext): Promise<SubagentCancelOutcome>;
	interrupt(rawId: string, ctx: ExtensionContext, signal?: AbortSignal): Promise<SubagentInterruptOutcome>;
}

const INTERRUPT_POLL_MS = 100;

export function createRunControlOperations(options: RunControlOperationOptions): RunControlOperations {
	const {
		runs,
		plans,
		lifecycle,
		workerOwner,
		notifications,
		waiters,
		planViews,
		planExecution,
		cancellation,
		persist,
		refreshStatusWidget,
	} = options;

	const cancel = async (rawId: string, ctx: ExtensionContext): Promise<SubagentCancelOutcome> => {
		await options.ensureSessionPaths(ctx);
		const planId = resolveSubagentWaitRef(rawId, "plan");
		const plan = plans.get(planId);
		if (plan) {
			const cancelled = cancelPlan(plan, "Cancelled: the plan was cancelled by subagent_cancel.");
			if (!cancelled.changed) {
				return {
					kind: "plan",
					resolvedId: planId,
					plan,
					runs: planViews.collectPlanRuns(plan),
					changed: false,
					liveNotes: [],
					dropped: [],
					kept: [],
				};
			}
			const dropped = cancelled.cancelled.filter((stepId) => !cancelled.live.includes(stepId));
			const kept = plan.steps
				.filter((step) => step.status === "completed" || step.status === "failed")
				.map((step) => step.id);
			const cancelledRuns: RunRecord[] = [];
			const liveNotes: string[] = [];
			for (const stepId of cancelled.live) {
				const runId = plan.steps.find((step) => step.id === stepId)?.runIds.at(-1);
				const run = runId ? runs.get(runId) : undefined;
				liveNotes.push(`${stepId} (${runId ?? "no run"})`);
				if (run && (await cancellation.cancelRunRecord(run, `Cancelled: plan ${plan.id} was cancelled.`))) {
					cancelledRuns.push(run);
				}
			}
			await persist();
			notifications.publishPlanSettled(plan);
			for (const run of cancelledRuns) waiters.notifyRunWaiters(run);
			waiters.notifyPlanWaiters(plan);
			refreshStatusWidget();
			void options.drainQueue();
			return {
				kind: "plan",
				resolvedId: planId,
				plan,
				runs: planViews.collectPlanRuns(plan),
				changed: true,
				liveNotes,
				dropped,
				kept,
			};
		}

		const id = resolveSubagentWaitRef(rawId, "run");
		const run = runs.get(id);
		if (!run) throw new Error(`Unknown subagent run: ${id}`);
		if (lifecycle.isSettled(run)) {
			return { kind: "run", id, run, already: true };
		}
		await cancellation.cancelRunRecord(run);
		await persist();
		waiters.notifyRunWaiters(run);
		const advance = await planExecution.advanceForRun(run);
		refreshStatusWidget();
		void options.drainQueue();
		const parentPlan = run.planId ? plans.get(run.planId) : undefined;
		return {
			kind: "run",
			id,
			run,
			already: false,
			...(parentPlan ? { parentPlan } : {}),
			...(advance ? { advance: { changed: advance.changed, cancelled: advance.cancelled } } : {}),
		};
	};

	const interrupt = async (
		rawId: string,
		ctx: ExtensionContext,
		signal?: AbortSignal,
	): Promise<SubagentInterruptOutcome> => {
		await options.ensureSessionPaths(ctx);
		const id = resolveSubagentWaitRef(rawId, "run");
		const run = runs.get(id);
		if (!run) throw new Error(`Unknown subagent run: ${id}`);
		if (run.status === "queued") {
			throw new Error(
				`Subagent ${id} has not started yet, so there is no turn to interrupt. ` +
					`Use subagent_cancel to drop it from the queue.`,
			);
		}
		if (lifecycle.isSettled(run)) {
			return { kind: "already", id, run };
		}

		const baseline = { interrupts: run.interrupts ?? 0, at: run.interruptedAt ?? 0 };
		run.interruptRequestedAt = Date.now();
		await persist();

		const rpcHandle = workerOwner.getHandle(run.id);
		if (rpcHandle) {
			await rpcHandle.interrupt();
			const deadline = Date.now() + options.interruptConfirmMs;
			const interruptConfirmed = (): boolean =>
				(run.interrupts ?? 0) > baseline.interrupts || (run.interruptedAt ?? 0) > baseline.at;
			while (Date.now() < deadline) {
				if (interruptConfirmed() || lifecycle.isSettled(run)) break;
				if (signal?.aborted) break;
				await abortableDelay(Math.min(INTERRUPT_POLL_MS, Math.max(10, deadline - Date.now())), signal);
			}
			return {
				kind: "requested",
				id,
				run,
				confirmed: run.status === "interrupted" && interruptConfirmed(),
			};
		}
		return { kind: "no-rpc", id, run };
	};

	return { cancel, interrupt };
}
