// Thin adapter for `subagent_interrupt`.

import type { ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import { renderLifecycleCall, renderLifecycleResult } from "../cards.ts";
import type { SubagentToolRuntime } from "./tool-runtime.ts";

export function createInterruptTool(runtime: SubagentToolRuntime): ToolDefinition {
	return {
		name: "subagent_interrupt",
		label: "Subagent Interrupt",
		description:
			"Send an RPC abort to stop the current turn while keeping the child/transcript alive (holds slot until subagent_cancel).",
		promptSnippet: "Abort a running subagent's turn while keeping the child alive",
		parameters: Type.Object({
			id: Type.String({ description: "Run id." }),
		}),

		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const outcome = await runtime.interrupt((params as { id: string }).id, ctx as ExtensionContext, signal);
			if (outcome.kind === "already") {
				return {
					content: [{ type: "text", text: `Subagent ${outcome.id} is already ${outcome.run.status}.` }],
					details: outcome.run,
				};
			}
			if (outcome.kind === "no-rpc") {
				return {
					content: [{ type: "text", text: `Subagent ${outcome.id} has no live RPC process.` }],
					details: outcome.run,
				};
			}
			const { id, run, confirmed } = outcome;
			const lines =
				run.status === "interrupted" && confirmed
					? [
							`Subagent ${id} interrupted.`,
							"The child aborted its current turn and is idle; its session file is intact.",
							`Next: subagent_cancel to stop it, or steer it via RPC. It still holds its concurrency slot until then.`,
						]
					: [`Interrupt requested for subagent ${id} (current status: ${run.status}).`];
			return { content: [{ type: "text", text: lines.join("\n") }], details: run };
		},
		renderCall(args, theme) {
			return renderLifecycleCall("subagent_interrupt", args as Record<string, unknown>, theme);
		},
		renderResult(result, options, theme) {
			return renderLifecycleResult(result, options, theme);
		},
	};
}
