// Thin adapter for `subagent_wait`: validate the target shape, delegate the
// wait/claim/persist operation to the runtime, and render read-only views.

import type { ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import { renderLifecycleCall, renderLifecycleResult } from "../cards.ts";
import { holdsChild } from "../domain/run.ts";
import { formatActivity, formatDuration, planSummary, runSummary } from "../presentation/run-view.ts";
import { showsPane } from "../status.ts";
import type { SubagentToolRuntime, SubagentWaitParams } from "./tool-runtime.ts";

export function createWaitTool(runtime: SubagentToolRuntime): ToolDefinition {
	return {
		name: "subagent_wait",
		label: "Subagent Wait",
		description:
			"subagent_wait blocks once for run(s) or a plan to settle (use instead of polling subagent_status). Pass a larger timeoutMs (e.g. 1800000) for long builds or deploys. Returns report-first summary, or state+pane on timeout.",
		promptSnippet: "Wait once for a subagent run or a whole plan to settle and collect its result",
		parameters: Type.Object({
			id: Type.Optional(Type.String({ description: "Run id (or the string returned by subagent())." })),
			plan: Type.Optional(Type.String({ description: "Plan id (all waves; or the string returned by subagent())." })),
			ids: Type.Optional(Type.Array(Type.String(), { description: "Run ids (or strings returned by subagent())." })),
			timeoutMs: Type.Optional(
				Type.Number({ description: "Default 600000; pass a larger timeoutMs (e.g. 1800000) for long builds or deploys." }),
			),
			includeOutput: Type.Optional(Type.Boolean()),
			includePane: Type.Optional(Type.Boolean()),
		}),

		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const p = params as SubagentWaitParams;
			const given = [p.id, p.plan, p.ids].filter((value) => value !== undefined).length;
			if (given > 1) {
				throw new Error("subagent_wait takes either id or ids, not both — or plan on its own.");
			}
			const includeOutput = p.includeOutput ?? false;
			const outcome = await runtime.wait(p, ctx as ExtensionContext, signal);

			if (outcome.kind === "plan") {
				const { plan, runs, runsById, timedOut, ended, timeoutMs, nextTimeoutMs } = outcome;
				const id = outcome.resolvedId;
				const pending = plan.steps.filter((step) => step.status === "running" || step.status === "pending").length;
				const elapsedText = formatDuration(plan.createdAt) ?? "0s";
				const liveStepPhases = plan.steps
					.filter((step) => step.status === "running" || step.status === "pending")
					.map((step) => {
						const runId = step.runIds.at(-1);
						const stepRun = runId ? runsById.get(runId) : undefined;
						const phase =
							(stepRun && holdsChild(stepRun.status) ? formatActivity(stepRun.activity) : undefined) ??
							stepRun?.status ??
							step.status;
						const turnCount = stepRun?.activity?.turns ?? stepRun?.usage?.turns ?? 0;
						return `${step.id}: ${phase} (turn ${turnCount})`;
					})
					.join(", ");
				const lines = [
					ended
						? `Session ended before plan ${id} finished (status: ${plan.status}, ${pending} step(s) still live). The plan is persisted: reload this session and it resumes at the first unfinished step.`
						: timedOut
							? `Plan ${id} did not finish within ${timeoutMs}ms (status: ${plan.status}, elapsed: ${elapsedText}, ${pending} step(s) still live${liveStepPhases ? `: ${liveStepPhases}` : ""}). It keeps running; to keep waiting, call subagent_wait({ plan: "${id}", timeoutMs: ${nextTimeoutMs} }), or inspect it with subagent_status({ id: "${id}" }).`
							: `Plan ${id} finished: ${plan.status}.`,
					"",
					planSummary(plan, runsById),
				];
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
				return {
					content: [{ type: "text", text: lines.join("\n") }],
					details: { plan, runs, timedOut, ended, status: plan.status },
				};
			}

			if (outcome.kind === "run") {
				const { run, timedOut, ended, timeoutMs, nextTimeoutMs } = outcome;
				const id = outcome.resolvedId;
				const summary = runSummary(run, {
					pane: p.includePane ?? showsPane(run.status),
					output: includeOutput,
				});
				const elapsedText = formatDuration(run.startedAt ?? run.createdAt) ?? "0s";
				const livePhase = (holdsChild(run.status) ? formatActivity(run.activity) : undefined) ?? run.status;
				const turnCount = run.activity?.turns ?? run.usage?.turns ?? 0;
				const text = ended
					? `Session ended before subagent ${id.slice(0, 8)} settled (status: ${run.status}). The run was not completed; its transcript is preserved.\n\n${summary}`
					: timedOut
						? `Subagent ${id.slice(0, 8)} did not settle within ${timeoutMs}ms (status: ${run.status}) — elapsed: ${elapsedText}, turn ${turnCount}, phase: ${livePhase}. To keep waiting, call subagent_wait({ id: "${id}", timeoutMs: ${nextTimeoutMs} }).\n\n${summary}`
						: summary;
				return { content: [{ type: "text", text }], details: { runs: [run], timedOut, ended } };
			}

			const { runs: targets, pendingRuns, timedOut, ended, timeoutMs, nextTimeoutMs } = outcome;
			const pendingDetails = pendingRuns
				.map((run) => {
					const elapsedText = formatDuration(run.startedAt ?? run.createdAt) ?? "0s";
					const phase = (holdsChild(run.status) ? formatActivity(run.activity) : undefined) ?? run.status;
					const turnCount = run.activity?.turns ?? run.usage?.turns ?? 0;
					return `${run.id.slice(0, 8)}: ${phase}, turn ${turnCount}, elapsed ${elapsedText}`;
				})
				.join("; ");
			const lines = [
				ended
					? `Session ended before all runs settled: ${targets.length - pendingRuns.length} of ${targets.length} settled, ${pendingRuns.length} still ${pendingRuns.map((run) => run.status).join(", ")}. Not completed; the transcript is preserved.`
					: timedOut
						? `Timed out after ${timeoutMs}ms: ${targets.length - pendingRuns.length} of ${targets.length} run(s) settled, ${pendingRuns.length} still ${pendingRuns.map((run) => run.status).join(", ")} (${pendingDetails}). To keep waiting, call subagent_wait({ ids: ${JSON.stringify(pendingRuns.map((run) => run.id))}, timeoutMs: ${nextTimeoutMs} }).`
						: `All ${targets.length} run(s) settled.`,
			];
			for (const run of targets) {
				lines.push(
					"",
					runSummary(run, {
						pane: p.includePane ?? showsPane(run.status),
						output: includeOutput,
					}),
				);
			}
			return { content: [{ type: "text", text: lines.join("\n") }], details: { runs: targets, timedOut, ended } };
		},
		renderCall(args, theme) {
			return renderLifecycleCall("subagent_wait", args as Record<string, unknown>, theme);
		},
		renderResult(result, options, theme) {
			return renderLifecycleResult(result, options, theme);
		},
	};
}
