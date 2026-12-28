// Thin adapter for `subagent_resume`.

import type { ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";

import { renderLifecycleCall, renderLifecycleResult } from "../cards.ts";
import type { SubagentResumeParams, SubagentToolRuntime } from "./tool-runtime.ts";

export function createResumeTool(runtime: SubagentToolRuntime): ToolDefinition {
	return {
		name: "subagent_resume",
		label: "Subagent Resume",
		description:
			'Continue a finished/cancelled subagent transcript, or deliver a follow-up/steer to a live RPC worker when mode is set. Pass id (run id, not a plan id) and message (follow-up prompt — parameter name is message, not "prompt").',
		promptSnippet: "Continue a finished subagent conversation or message a live RPC worker",
		parameters: Type.Object({
			id: Type.String({ description: "Run id (individual step run id, not a plan id)." }),
			message: Type.String({ description: 'Follow-up prompt (parameter name is message, not "prompt").' }),
			mode: Type.Optional(StringEnum(["follow_up", "steer"] as const)),
		}),

		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const raw = params as SubagentResumeParams;
			const message = raw.message.trim();
			if (!message) throw new Error("Resume message must not be empty.");
			const outcome = await runtime.resume(
				{ id: raw.id, message, ...(raw.mode !== undefined ? { mode: raw.mode } : {}) },
				ctx as ExtensionContext,
			);
			if (outcome.kind === "live_follow_up") {
				return {
					content: [
						{
							type: "text",
							text: `Sent follow-up message to live subagent ${outcome.run.id} (${outcome.run.status}).`,
						},
					],
					details: outcome.run,
				};
			}
			if (outcome.kind === "live_steer") {
				return {
					content: [
						{
							type: "text",
							text: `Sent steer message to live subagent ${outcome.run.id} (${outcome.run.status}).`,
						},
					],
					details: outcome.run,
				};
			}
			if (outcome.kind === "live_refusal") {
				const run = outcome.run;
				return {
					content: [
						{
							type: "text",
							text:
								`Subagent ${run.id} still has a live child (${run.status}); a second pi process would append to the same transcript. ` +
								`Attach (${run.attachCommand}) and type the follow-up there, or pass mode: "follow_up" | "steer", or subagent_cancel the run first and then resume it.`,
						},
					],
					details: run,
				};
			}
			const { previous, run, sanitizedMessage } = outcome;
			const lines = [
				`Resumed subagent ${previous.id} as ${run.id} (attempt ${run.attempt}).`,
				`Follow-up: ${sanitizedMessage.split("\n", 1)[0] ?? sanitizedMessage}`,
				`Session: ${run.sessionFile}`,
				`Attach: ${run.attachCommand}`,
			];
			return { content: [{ type: "text", text: lines.join("\n") }], details: run };
		},
		renderCall(args, theme) {
			return renderLifecycleCall("subagent_resume", args as Record<string, unknown>, theme);
		},
		renderResult(result, options, theme) {
			return renderLifecycleResult(result, options, theme);
		},
	};
}
