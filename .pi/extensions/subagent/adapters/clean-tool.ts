// Thin adapter for `subagent_clean`.

import type { ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import type { SubagentCleanParams, SubagentToolRuntime } from "./tool-runtime.ts";

export function createCleanTool(runtime: SubagentToolRuntime): ToolDefinition {
	return {
		name: "subagent_clean",
		label: "Subagent Clean",
		description: "Clean up settled subagent runs and optionally delete run dirs.",
		promptSnippet: "Clean up settled subagent runs and run directories",
		parameters: Type.Object({
			all_sessions: Type.Optional(Type.Boolean()),
			delete_files: Type.Optional(Type.Boolean()),
			older_than_hours: Type.Optional(Type.Number()),
		}),

		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const outcome = await runtime.clean(params as SubagentCleanParams, ctx as ExtensionContext);
			const { killed, deleted, skipped, deletedTranscripts, retained, deleteFiles } = outcome;
			const summary = [`Cleaned ${killed} settled run(s), deleted ${deleted} run dir(s), skipped ${skipped}.`];
			if (deleteFiles && deletedTranscripts > 0) {
				summary.push(
					`Also deleted ${deletedTranscripts} child session transcript(s); those runs can no longer be resumed.`,
				);
			}
			if (retained.length > 0) {
				summary.push(
					`Kept ${retained.length} run dir(s) that still hold the session file of a live run: ${retained.join(", ")}.`,
				);
			}
			return {
				content: [{ type: "text", text: summary.join("\n") }],
				details: { killed, deleted, skipped, deletedTranscripts },
			};
		},
	};
}
