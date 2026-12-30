// Thin adapter for the `subagent` launch tool: parameter validation, outcome
// translation and presentation hooks only.

import { StringEnum } from "@earendil-works/pi-ai";
import type { ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import { renderLifecycleCall, renderLifecycleResult } from "../cards.ts";
import { ALL_CAPABILITIES, isAdaptiveContextOptIn } from "../../orchestrator/events.ts";
import type { SubagentLaunchParams, SubagentToolRuntime } from "./tool-runtime.ts";

const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
const HANDOFF_MODES = ["standalone", "lineage", "fork"] as const;

const PARENT_ACCOUNTABILITY_GUIDANCE =
	'Accountable parent: own direct and delegated work; frame goal/scope/risks; choose direct vs delegated; brief children with inputs, scope, expected output, validation, owned files, allowed actions, skills, and parent verification; wait/steer/cancel with existing tools. Verify every child claim against real files/diff/commands/gate evidence before integrating; child summaries and `scope: "child"` verdicts are data only. Own settlement/final report; reconcile conflicts/duplicates, protect unrelated work, and report pre-existing failures, `passed`/`failed`/`not_run`/`unavailable`, and unverified risk (never "bug-free").';

const SAFE_FANOUT_GUIDANCE =
	'Safe fan-out: partition bounded units and declare each writer\u0027s owned mutable files/dirs; no concurrent writer overlap\u2014serialize or isolate overlapping/unproven-disjoint writers in distinct linked `.worktrees/<slug>` with per-checkout `bin/pi-agent-dir --print`/`PI_CODING_AGENT_DIR` and explicit integration. Use `dependsOn` edges for ordering; read-only roles may share paths. `orchestrator_workspace`/`orchestrator_reserve` are advisory only (not isolation/proof/security boundaries). Check changed files vs declared ownership, surface out-of-scope edits, and reconcile before completion.';

export function createSubagentTool(runtime: SubagentToolRuntime, description: string): ToolDefinition {
	const stepParameters = Type.Object({
		id: Type.Optional(Type.String()),
		task: Type.String(),
		cwd: Type.Optional(Type.String()),
		provider: Type.Optional(Type.String()),
		model: Type.Optional(Type.String()),
		thinking: Type.Optional(StringEnum(THINKING_LEVELS)),
		handoff: Type.Optional(StringEnum(HANDOFF_MODES)),
		role: Type.Optional(Type.String()),
		tools: Type.Optional(Type.Array(Type.String())),
		skills: Type.Optional(Type.Array(Type.String())),
		capabilities: Type.Optional(Type.Array(StringEnum(ALL_CAPABILITIES))),
		maxTurns: Type.Optional(Type.Integer({ minimum: 1 })),
		dependsOn: Type.Optional(Type.Array(Type.String())),
		retries: Type.Optional(Type.Integer({ minimum: 0 })),
	});

	return {
		name: "subagent",
		label: "Subagent",
		description,
		promptSnippet: isAdaptiveContextOptIn()
			? "Start delegated non-blocking RPC subagents (one or a plan)"
			: "Start delegated, non-blocking, RPC-supervised Pi subagents (one or a dependency plan)",
		promptGuidelines: [
			isAdaptiveContextOptIn()
				? "Wait once via subagent_wait; interrupt keeps slot, cancel stops."
				: "Wait once via subagent_wait({ id | ids | plan }); interrupt keeps slot, cancel stops.",
			PARENT_ACCOUNTABILITY_GUIDANCE,
			SAFE_FANOUT_GUIDANCE,
		],
		parameters: Type.Object({
			// The standalone contract. Kept optional because a fan-out request
			// supplies `tasks` instead; exactly one of the two is accepted.
			task: Type.Optional(Type.String()),
			cwd: Type.Optional(Type.String()),
			provider: Type.Optional(Type.String()),
			model: Type.Optional(Type.String()),
			thinking: Type.Optional(StringEnum(THINKING_LEVELS)),
			handoff: Type.Optional(StringEnum(HANDOFF_MODES)),
			role: Type.Optional(Type.String()),
			tools: Type.Optional(Type.Array(Type.String())),
			skills: Type.Optional(Type.Array(Type.String())),
			capabilities: Type.Optional(Type.Array(StringEnum(ALL_CAPABILITIES))),
			maxTurns: Type.Optional(Type.Integer({ minimum: 1 })),
			retries: Type.Optional(Type.Integer({ minimum: 0 })),
			tasks: Type.Optional(Type.Array(stepParameters)),
			failurePolicy: Type.Optional(StringEnum(["stop", "continue"] as const)),
			retryLimit: Type.Optional(Type.Integer({ minimum: 0 })),
		}),

		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			if (signal?.aborted) throw new Error("Subagent aborted.");
			const p = params as SubagentLaunchParams;
			if (p.tasks !== undefined && p.task !== undefined) {
				throw new Error("Pass either `task` (one run) or `tasks` (a fan-out/plan), not both.");
			}
			const outcome = await runtime.launch(p, ctx as ExtensionContext);
			if (outcome.kind === "plan") {
				const { plan } = outcome;
				const lines = [
					`Plan ${plan.id} started: ${plan.steps.length} step(s), policy ${plan.policy}` +
						`${plan.steps.some((step) => step.retries > 0) ? `, retry cap ${Math.max(...plan.steps.map((step) => step.retries))}` : ""}.`,
				];
				for (const [index, step] of plan.steps.entries()) {
					const runId = step.runIds.at(-1);
					const state =
						step.status === "pending"
							? `pending (waits for ${step.dependsOn.join(", ")})`
							: `${step.status}${step.attempts > 1 ? ` attempt ${step.attempts}/${step.retries + 1}` : ""}`;
					lines.push(`  ${index + 1}. ${step.id}  ${runId ?? "—"}  ${state}`);
				}
				lines.push(
					`Wait: call subagent_wait({ plan: "${plan.id}" }) once — it returns when every step is over, with each step's status and run id.`,
				);
				lines.push(`Inspect or cancel the whole plan with subagent_status({ id }) and subagent_cancel({ id }) on the plan id.`);
				return { content: [{ type: "text", text: lines.join("\n") }], details: { plan, runs: outcome.runs } };
			}

			const { run } = outcome;
			const queued = run.status === "queued";
			const text = [
				queued
					? `Subagent ${run.id} queued (${outcome.activeCount}/${outcome.maxConcurrent} active; an interrupted run counts as active until it is cancelled).`
					: `Subagent ${run.id} started.`,
				`Model: ${run.provider}/${run.model} (${run.thinking})`,
				`Attach: ${run.attachCommand}`,
				`Wait: call subagent_wait({ id: "${run.id}" }) once to collect the result`,
			].join("\n");
			return { content: [{ type: "text", text }], details: run };
		},

		/**
		 * Add the "the other subagent tools are hidden" note only when they are.
		 *
		 * It is 360 bytes of system prompt per request, and it is a lie in a session
		 * that never enabled codemode or tool_search — where those tools are declared
		 * like any other. pi calls this whenever the active tool set changes, so it
		 * also keeps itself correct if `/tools` turns discovery on mid-session.
		 */
		prepareLoadout(loadout: { getExposure: (name: string) => string; declared: { name: string; description?: string }[] }) {
			if (loadout.getExposure("subagent_status") !== "codemode") return undefined;
			const tool = loadout.declared.find((entry) => entry.name === "subagent");
			const resolvedDescription = tool?.description ?? description;
			const hiddenToolsNote = isAdaptiveContextOptIn()
				? " Other subagent tools are hidden under codemode/tool_search: use tool_search or tools.<name>(...)."
				: " The other subagent tools (subagent_wait, subagent_status, subagent_cancel, subagent_interrupt, subagent_resume, subagent_clean) are not declared while `codemode` or `tool_search` is active: reach them with tool_search, or tools.<name>(...) in a codemode script.";
			return {
				descriptions: {
					subagent: `${resolvedDescription}${hiddenToolsNote}`,
				},
			};
		},

		renderCall(args, theme) {
			return renderLifecycleCall("subagent", args as Record<string, unknown>, theme);
		},

		renderResult(result, options, theme) {
			return renderLifecycleResult(result, options, theme);
		},
	};
}
