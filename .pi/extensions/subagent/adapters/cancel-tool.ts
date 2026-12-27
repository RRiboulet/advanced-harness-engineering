// Thin adapter for `subagent_cancel`.

import type { ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import { renderLifecycleCall, renderLifecycleResult } from "../cards.ts";
import type { SubagentToolRuntime } from "./tool-runtime.ts";

export function createCancelTool(runtime: SubagentToolRuntime): ToolDefinition {
	return {
		name: "subagent_cancel",
		label: "Subagent Cancel",
		description:
			"Cancel an RPC subagent run or plan by id (`continue` cancels dependents; `stop` halts plan).",
		promptSnippet: "Cancel a running non-blocking subagent or a whole plan",
		parameters: Type.Object({
			id: Type.String({ description: "Run or plan id." }),
		}),

		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const outcome = await runtime.cancel((params as { id: string }).id, ctx as ExtensionContext);
			if (outcome.kind === "plan") {
				const { plan, runs } = outcome;
				if (!outcome.changed) {
					return {
						content: [{ type: "text", text: `Plan ${outcome.resolvedId} is already ${plan.status}.` }],
						details: { plan, runs },
					};
				}
				const lines = [
					plan.status === "cancelled"
						? `Plan ${outcome.resolvedId} cancelled.`
						: `Plan ${outcome.resolvedId} was already ${plan.status}; released the children it still owned.`,
					`  live steps cancelled: ${outcome.liveNotes.join(", ") || "none"}`,
					`  not started, cancelled: ${outcome.dropped.join(", ") || "none"}`,
					`  kept with their records: ${outcome.kept.join(", ") || "none"}`,
				];
				return { content: [{ type: "text", text: lines.join("\n") }], details: { plan, runs } };
			}

			const { run } = outcome;
			if (outcome.already) {
				return { content: [{ type: "text", text: `Subagent ${outcome.id} is already ${run.status}.` }], details: run };
			}
			const lines = [`Subagent ${outcome.id} cancelled.`];
			const parentPlan = outcome.parentPlan;
			if (outcome.advance?.changed && parentPlan) {
				lines.push(`Plan ${parentPlan.id} step "${run.stepId}": cancelled.`);
				if (outcome.advance.cancelled.length > 0) {
					lines.push(`Also cancelled, because they can never run now: ${outcome.advance.cancelled.join(", ")}.`);
				}
				lines.push(`Plan status: ${parentPlan.status}${parentPlan.reason ? ` — ${parentPlan.reason}` : ""}.`);
			}
			return { content: [{ type: "text", text: lines.join("\n") }], details: run };
		},
		renderCall(args, theme) {
			return renderLifecycleCall("subagent_cancel", args as Record<string, unknown>, theme);
		},
		renderResult(result, options, theme) {
			return renderLifecycleResult(result, options, theme);
		},
	};
}
