// Thin adapter for `subagent_status`: translate inspect/list outcomes from the
// runtime into the existing report/list views without touching run state.

import type { ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import { renderLifecycleCall, renderLifecycleResult } from "../cards.ts";
import type { RunRecord } from "../domain/run.ts";
import { renderRunList } from "../listview.ts";
import type { ListRow } from "../listview.ts";
import type { PlanRecord } from "../plan.ts";
import { listRow, planListRow, planSummary, runSummary } from "../presentation/run-view.ts";
import { showsPane } from "../status.ts";
import type { SubagentToolRuntime } from "./tool-runtime.ts";

interface StatusToolParams {
	id?: string;
	include_output?: boolean;
	includeOutput?: boolean;
	includePane?: boolean;
	compact?: boolean;
}

export function createStatusTool(runtime: SubagentToolRuntime): ToolDefinition {
	return {
		name: "subagent_status",
		label: "Subagent Status",
		description:
			"Inspect live run/plan state or list all (report-first when settled; non-blocking). Use subagent_wait to wait.",
		promptSnippet: "Inspect non-blocking subagent runs, plans and their output",
		parameters: Type.Object({
			id: Type.Optional(Type.String({ description: "Run/plan id (omit to list)." })),
			include_output: Type.Optional(Type.Boolean()),
			includeOutput: Type.Optional(Type.Boolean()),
			includePane: Type.Optional(Type.Boolean()),
			compact: Type.Optional(Type.Boolean({ description: "1-line list rows." })),
		}),

		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const p = params as StatusToolParams;
			const includeOutput = p.includeOutput ?? p.include_output ?? false;
			const extensionCtx = ctx as ExtensionContext;
			if (p.id) {
				const outcome = await runtime.inspectStatus(p.id, extensionCtx);
				if (outcome.kind === "run") {
					const { run } = outcome;
					return {
						content: [
							{
								type: "text",
								text: runSummary(run, {
									pane: p.includePane ?? showsPane(run.status),
									output: includeOutput,
								}),
							},
						],
						details: { runs: [run] },
					};
				}
				const { plan, runs, runsById } = outcome;
				const lines = [planSummary(plan, runsById)];
				if (includeOutput || p.includePane === true) {
					for (const step of plan.steps) {
						const runId = step.runIds.at(-1);
						const stepRun = runId ? runsById.get(runId) : undefined;
						if (stepRun) {
							lines.push(
								"",
								runSummary(stepRun, {
									pane: p.includePane ?? showsPane(stepRun.status),
									output: includeOutput,
								}),
							);
						}
					}
				}
				return { content: [{ type: "text", text: lines.join("\n") }], details: { plan, runs } };
			}

			const outcome = await runtime.listStatus(extensionCtx);
			if (outcome.kind === "empty") {
				return { content: [{ type: "text", text: "No subagent runs in this session." }], details: { runs: [], plans: [] } };
			}
			const { runs: runsArray, plans: plansArray, runsById } = outcome;
			const planIds = new Set(plansArray.map((plan) => plan.id));
			const stepRuns = runsArray.filter((run) => run.planId !== undefined && planIds.has(run.planId));
			const entries: (ListRow & { run?: RunRecord; plan?: PlanRecord })[] = [
				...runsArray
					.filter((run) => !(run.planId !== undefined && planIds.has(run.planId)))
					.map((run) => ({ ...listRow(run), run })),
				...plansArray.map((plan) => ({ ...planListRow(plan, runsById), plan })),
			].sort((a, b) => a.createdAt - b.createdAt);
			const text = renderRunList({
				runs: entries,
				compact: p.compact === true,
				renderDetail: (entry) => {
					if (entry.plan) return planSummary(entry.plan, runsById);
					const run = entry.run as RunRecord;
					const live = showsPane(run.status);
					return runSummary(run, {
						pane: p.includePane ?? live,
						output: includeOutput,
					});
				},
				omittedNote: (omitted) => {
					const withheld = omitted.filter((entry) => entry.run && !showsPane(entry.run.status) && entry.run.output !== undefined);
					const notes: string[] = [];
					if (withheld.length > 0) {
						notes.push(
							`${withheld.length} finished run(s) have output that this list's detail budget left out. ` +
								`Call subagent_status({ id }) for each; omit include_output to see status only.`,
						);
					}
					const folded = includeOutput ? stepRuns.filter((run) => run.output !== undefined) : [];
					if (folded.length > 0) {
						notes.push(
							`${folded.length} plan step run(s) are folded into their plan's row; ` +
								`inspect the plan by id to see each step's run id, then inspect that run by id.`,
						);
					}
					return notes.length > 0 ? notes.join("\n") : undefined;
				},
			});
			return { content: [{ type: "text", text }], details: { runs: runsArray, plans: plansArray } };
		},
		renderCall(args, theme) {
			return renderLifecycleCall("subagent_status", args as Record<string, unknown>, theme);
		},
		renderResult(result, options, theme) {
			return renderLifecycleResult(result, options, theme);
		},
	};
}
