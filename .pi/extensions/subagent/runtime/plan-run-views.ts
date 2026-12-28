// Plan-to-run lookup and derived-usage synchronization for read-only views.
//
// Runtime views synchronize plan usage before rendering; the projection never
// mutates run status or plan steps beyond the planned usage sync.

import type { RunRecord } from "../domain/run.ts";
import { syncPlanUsage, type PlanRecord } from "../plan.ts";

export interface PlanRunViewsOptions {
	getRun(id: string): RunRecord | undefined;
	listRuns(): Iterable<RunRecord>;
}

export interface PlanRunViews {
	/** Latest RunRecord for each plan step, in step then creation order. */
	collectPlanRuns(plan: PlanRecord): RunRecord[];
	/** Refresh a plan's derived usage from its runs before rendering a view. */
	syncPlanUsageFromRuns(plan: PlanRecord): void;
}

export function createPlanRunViews(options: PlanRunViewsOptions): PlanRunViews {
	const collectPlanRuns = (plan: PlanRecord): RunRecord[] => {
		const collected: RunRecord[] = [];
		const seen = new Set<string>();
		for (const step of plan.steps) {
			for (const runId of step.runIds) {
				if (seen.has(runId)) continue;
				const stepRun = options.getRun(runId);
				if (stepRun) {
					seen.add(runId);
					collected.push(stepRun);
				}
			}
		}
		// Reconciliation can adopt a run before the plan index records its id.
		for (const run of [...options.listRuns()].sort((a, b) => a.createdAt - b.createdAt)) {
			if (run.planId !== plan.id || seen.has(run.id)) continue;
			seen.add(run.id);
			collected.push(run);
		}
		syncPlanUsage(
			plan,
			collected.map((run) => ({
				runId: run.id,
				stepId: run.stepId,
				sessionFile: run.sessionFile,
				usage: run.usage,
			})),
		);
		return collected;
	};

	const syncPlanUsageFromRuns = (plan: PlanRecord): void => {
		syncPlanUsage(
			plan,
			[...options.listRuns()]
				.filter((run) => run.planId === plan.id)
				.map((run) => ({
					runId: run.id,
					stepId: run.stepId,
					sessionFile: run.sessionFile,
					usage: run.usage,
				})),
		);
	};

	return { collectPlanRuns, syncPlanUsageFromRuns };
}
