// Read-only status/list/wait operations for the management tool adapters.
//
// Owns no state: it coordinates the registry, plan registry, waiter and
// notification owners, and persists consumption changes through the injected
// persistence operation. Timeout and reference parsing stay in their helpers.

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

import type {
	SubagentStatusInspectOutcome,
	SubagentStatusListOutcome,
	SubagentWaitOutcome,
	SubagentWaitParams,
} from "../domain/parent-tool-runtime.ts";
import { resolveSubagentWaitRef } from "../../orchestrator/events.ts";
import type { RunRecord } from "../domain/run.ts";
import type { RunLifecycleService } from "../lifecycle.ts";
import type { NotificationOwner } from "../notifications.ts";
import type { PlanRegistry } from "./plan-registry.ts";
import type { PlanRunViews } from "./plan-run-views.ts";
import type { RunRegistry } from "../registry.ts";
import { resolveWaitTimeout } from "./helpers.ts";
import type { WaiterOwner } from "../waiters.ts";

export interface RunWaitStatusOperationOptions {
	ensureSessionPaths(ctx: ExtensionContext): Promise<void>;
	runs: RunRegistry;
	plans: PlanRegistry;
	lifecycle: RunLifecycleService;
	waiters: WaiterOwner;
	notifications: NotificationOwner;
	planViews: PlanRunViews;
	persist(): Promise<void>;
	refreshStatusWidget(): void;
}

export interface RunWaitStatusOperations {
	wait(
		params: SubagentWaitParams,
		ctx: ExtensionContext,
		signal?: AbortSignal,
	): Promise<SubagentWaitOutcome>;
	inspectStatus(id: string, ctx: ExtensionContext): Promise<SubagentStatusInspectOutcome>;
	listStatus(ctx: ExtensionContext): Promise<SubagentStatusListOutcome>;
}

export function createRunWaitStatusOperations(
	options: RunWaitStatusOperationOptions,
): RunWaitStatusOperations {
	const { runs, plans, lifecycle, waiters, notifications, planViews, persist, refreshStatusWidget } = options;

	const wait = async (
		params: SubagentWaitParams,
		ctx: ExtensionContext,
		signal?: AbortSignal,
	): Promise<SubagentWaitOutcome> => {
		await options.ensureSessionPaths(ctx);
		const given = [params.id, params.plan, params.ids].filter((value) => value !== undefined).length;
		if (given > 1) {
			throw new Error("subagent_wait takes either id or ids, not both — or plan on its own.");
		}
		const timeoutMs = resolveWaitTimeout(params.timeoutMs);
		const nextTimeoutMs = timeoutMs < 1_800_000 ? 1_800_000 : Math.min(timeoutMs * 2, 2_147_483_647);
		const planRefFromId =
			params.id !== undefined &&
			params.plan === undefined &&
			/\s/.test(params.id.trim()) &&
			(/\bPlan\s+[^\s:]+\s+started\b/.test(params.id) ||
				/subagent_wait\(\{\s*plan:\s*["'][^"'\s]+["']/.test(params.id))
				? resolveSubagentWaitRef(params.id, "plan")
				: undefined;
		const barePlanIdFromId = (() => {
			if (params.id === undefined || params.plan !== undefined || planRefFromId !== undefined) return undefined;
			const resolved = resolveSubagentWaitRef(params.id, "run");
			return !runs.has(resolved) && plans.has(resolved) ? resolved : undefined;
		})();
		const effectivePlanRaw = params.plan ?? planRefFromId ?? barePlanIdFromId;
		if (effectivePlanRaw !== undefined) {
			const id = resolveSubagentWaitRef(effectivePlanRaw, "plan");
			const plan = plans.get(id);
			if (!plan) throw new Error(`Unknown subagent plan: ${id}`);
			const { timedOut, ended } = await waiters.waitForPlanSettled(plan, timeoutMs, signal);
			let consumedAny = false;
			for (const run of runs.values()) {
				if (run.planId === plan.id && notifications.consumeSettledRun(run)) consumedAny = true;
			}
			if (consumedAny) {
				await persist();
				refreshStatusWidget();
			}
			planViews.syncPlanUsageFromRuns(plan);
			const planRuns = planViews.collectPlanRuns(plan);
			const runsById = new Map(runs);
			return {
				kind: "plan",
				resolvedId: id,
				plan,
				runs: planRuns,
				runsById,
				timedOut,
				ended,
				timeoutMs,
				nextTimeoutMs,
			};
		}
		if (params.id !== undefined) {
			const id = resolveSubagentWaitRef(params.id, "run");
			const run = runs.get(id);
			if (!run) throw new Error(`Unknown subagent run: ${id}`);
			const { timedOut, ended } = await waiters.waitForRunsSettled([run], timeoutMs, signal);
			if (notifications.consumeSettledRun(run)) {
				await persist();
				refreshStatusWidget();
			}
			return { kind: "run", resolvedId: id, run, timedOut, ended, timeoutMs, nextTimeoutMs };
		}
		if (params.ids !== undefined) {
			const ids = params.ids.map((value) => resolveSubagentWaitRef(value, "run"));
			if (ids.length === 0) throw new Error("subagent_wait needs at least one id in ids.");
			const targets: RunRecord[] = [];
			for (const id of ids) {
				const run = runs.get(id);
				if (!run) {
					throw new Error(
						`Unknown subagent run: ${id}` +
							(plans.has(id) ? ". That is a plan id: pass it as plan to wait for the whole plan." : ""),
					);
				}
				targets.push(run);
			}
			const { timedOut, ended } = await waiters.waitForRunsSettled(targets, timeoutMs, signal);
			let consumedAny = false;
			for (const run of targets) {
				if (notifications.consumeSettledRun(run)) consumedAny = true;
			}
			if (consumedAny) {
				await persist();
				refreshStatusWidget();
			}
			const pendingRuns = targets.filter((run) => !lifecycle.isWaitComplete(run));
			return { kind: "runs", runs: targets, pendingRuns, timedOut, ended, timeoutMs, nextTimeoutMs };
		}
		throw new Error("subagent_wait needs an id or a list of ids, or plan.");
	};

	const inspectStatus = async (rawId: string, ctx: ExtensionContext): Promise<SubagentStatusInspectOutcome> => {
		await options.ensureSessionPaths(ctx);
		const run = runs.get(resolveSubagentWaitRef(rawId, "run"));
		if (run) {
			if (notifications.consumeSettledRun(run)) {
				await persist();
				refreshStatusWidget();
			}
			return { kind: "run", run };
		}
		const plan = plans.get(resolveSubagentWaitRef(rawId, "plan"));
		if (plan) {
			let consumedAny = false;
			for (const step of plan.steps) {
				const runId = step.runIds.at(-1);
				const stepRun = runId ? runs.get(runId) : undefined;
				if (stepRun && notifications.consumeSettledRun(stepRun)) consumedAny = true;
			}
			if (consumedAny) {
				await persist();
				refreshStatusWidget();
			}
			planViews.syncPlanUsageFromRuns(plan);
			return {
				kind: "plan",
				plan,
				runs: planViews.collectPlanRuns(plan),
				runsById: new Map(runs),
			};
		}
		throw new Error(`Unknown subagent run or plan: ${rawId}`);
	};

	const listStatus = async (ctx: ExtensionContext): Promise<SubagentStatusListOutcome> => {
		await options.ensureSessionPaths(ctx);
		const runsArray = [...runs.values()].sort((a, b) => a.createdAt - b.createdAt);
		const plansArray = [...plans.values()].sort((a, b) => a.createdAt - b.createdAt);
		if (runsArray.length === 0 && plansArray.length === 0) {
			return { kind: "empty" };
		}
		for (const plan of plansArray) planViews.syncPlanUsageFromRuns(plan);
		return { kind: "list", runs: runsArray, plans: plansArray, runsById: new Map(runs) };
	};

	return { wait, inspectStatus, listStatus };
}
