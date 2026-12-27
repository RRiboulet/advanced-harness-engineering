// Read-only formatting for aborted subagent_wait errors.
//
// The waiter owner supplies current run/plan records and calls these formatters
// only when a wait is aborted; formatting never mutates a run or plan.

import type { RunRecord } from "../domain/run.ts";
import { holdsChild } from "../domain/run.ts";
import type { PlanRecord } from "../plan.ts";
import { formatActivity, formatDuration } from "./run-view.ts";

export interface WaitAbortMessageOptions {
	isWaitComplete(run: RunRecord): boolean;
	getRun(id: string): RunRecord | undefined;
	listRuns(): Iterable<RunRecord>;
}

export interface WaitAbortMessages {
	formatRunsAbortMessage(targets: RunRecord[]): string;
	formatPlanAbortMessage(plan: PlanRecord): string;
}

export function createWaitAbortMessages(options: WaitAbortMessageOptions): WaitAbortMessages {
	const formatActiveRunAbortLine = (run: RunRecord, stepId?: string): string => {
		const elapsedText = formatDuration(run.startedAt ?? run.createdAt) ?? "0s";
		const activityText = holdsChild(run.status) ? formatActivity(run.activity) : undefined;
		const turnCount = run.activity?.turns ?? run.usage?.turns ?? 0;
		const stepPrefix = stepId ? `[${stepId}] ` : "";
		return `- ${stepPrefix}${run.id} (status: ${run.status}${activityText ? `, phase: ${activityText}` : ""}, turn ${turnCount}, elapsed ${elapsedText})`;
	};

	const formatRunsAbortMessage = (targets: RunRecord[]): string => {
		const activeRuns = targets.filter((run) => !options.isWaitComplete(run));
		if (activeRuns.length === 0) return "Subagent wait aborted.";
		return [
			"Subagent wait aborted.",
			"Still-running worker(s):",
			...activeRuns.map((run) => formatActiveRunAbortLine(run)),
			"Those worker(s) are still running. Inspect with subagent_status or stop with subagent_cancel.",
		].join("\n");
	};

	const formatPlanAbortMessage = (plan: PlanRecord): string => {
		const activeRuns: Array<{ run: RunRecord; stepId?: string }> = [];
		const seen = new Set<string>();
		for (const step of plan.steps) {
			for (const runId of step.runIds) {
				if (seen.has(runId)) continue;
				const run = options.getRun(runId);
				if (run && !options.isWaitComplete(run)) {
					seen.add(runId);
					activeRuns.push({ run, stepId: step.id });
				}
			}
		}
		for (const run of options.listRuns()) {
			if (run.planId === plan.id && !seen.has(run.id) && !options.isWaitComplete(run)) {
				seen.add(run.id);
				activeRuns.push({ run });
			}
		}
		if (activeRuns.length === 0) return "Subagent wait aborted.";
		return [
			"Subagent wait aborted.",
			`Plan ${plan.id} still has running worker(s):`,
			...activeRuns.map(({ run, stepId }) => formatActiveRunAbortLine(run, stepId)),
			`Those worker(s) are still running. Inspect with subagent_status (e.g. id: "${plan.id}") or stop with subagent_cancel.`,
		].join("\n");
	};

	return { formatRunsAbortMessage, formatPlanAbortMessage };
}
