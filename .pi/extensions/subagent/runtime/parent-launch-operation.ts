// Parent `subagent` launch operation: single-run launch or fan-out plan build.
//
// Validates every plan step before recording anything, shares the single-run
// launch service, and delegates plan advancement to the planning execution
// owner. It is a runtime operation consumed by the thin tool adapter.

import * as path from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

import {
	type ExecutionModeInfo,
	type SkillRegistry,
} from "../../orchestrator/events.ts";
import type {
	SubagentLaunchOutcome,
	SubagentLaunchParams,
	SubagentPlanStepParams,
} from "../domain/parent-tool-runtime.ts";
import { randomUUID } from "node:crypto";
import {
	hasExplicitModelOverride,
	resolveModel,
	validateModelSelection,
} from "../configuration.ts";
import { resolveWorkerTools, workerModeSelection } from "../domain/worker-launch.ts";
import {
	buildPlan,
	type FailurePolicy,
	type PlanRecord,
	type PlanStepSpec,
} from "../plan.ts";
import type { PlanExecution } from "../planning-execution.ts";
import type { RunRecord } from "../domain/run.ts";
import { isSameOrDescendant, validateCwd } from "./helpers.ts";
import { resolveMaxTurns } from "../turn-budget.ts";
import { capWorkerToolsForRole } from "../worker-authorization.ts";
import { sanitizeCapabilities, sanitizeRole, sanitizeTools } from "../worker-options.ts";
import { resolveWorkerSkills } from "../worker-skills.ts";
import type { PlanRegistry } from "./plan-registry.ts";
import type { SingleRunParams } from "./run-launch-service.ts";

export interface ParentLaunchOperationOptions {
	ensureSessionPaths(ctx: ExtensionContext): Promise<void>;
	refreshParentExecutionMode(ctx: ExtensionContext): Promise<ExecutionModeInfo>;
	getThinkingLevel(): string;
	getActiveTools(): readonly string[];
	skillRegistry?: SkillRegistry;
	plans: PlanRegistry;
	persist(): Promise<void>;
	planExecution: PlanExecution;
	getRun(id: string): RunRecord | undefined;
	launchSingleRun(ctx: ExtensionContext, params: SingleRunParams): Promise<RunRecord>;
	activeCount(): number;
	maxConcurrent: number;
}

export interface ParentLaunchOperation {
	launch(params: SubagentLaunchParams, ctx: ExtensionContext): Promise<SubagentLaunchOutcome>;
}

export function createParentLaunchOperation(options: ParentLaunchOperationOptions): ParentLaunchOperation {
	const launchPlan = async (
		params: SubagentLaunchParams,
		ctx: ExtensionContext,
	): Promise<SubagentLaunchOutcome> => {
		if (params.task !== undefined) {
			throw new Error("Pass either `task` (one run) or `tasks` (a fan-out/plan), not both.");
		}
		// Everything is resolved and validated BEFORE the plan is recorded or
		// any run exists: a rejected cwd, model or dependency graph must leave
		// nothing launched and nothing half-written.
		const specs: PlanStepSpec[] = [];
		const parentMode = await options.refreshParentExecutionMode(ctx);
		for (const item of params.tasks ?? []) {
			const spec = await resolvePlanStepSpec(item, ctx, parentMode);
			specs.push(spec);
		}
		const built = buildPlan(randomUUID(), specs, {
			policy: params.failurePolicy as FailurePolicy | undefined,
			retryLimit: params.retryLimit,
		});
		if (!built.ok) throw new Error(`Plan rejected: ${built.error}`);
		const plan: PlanRecord = built.plan;
		options.plans.set(plan);
		await options.persist();

		await options.planExecution.launchReadySteps(plan);
		await options.persist();

		const ordered = plan.steps
			.map((step) => step.runIds.at(-1))
			.filter((id): id is string => Boolean(id))
			.map((id) => options.getRun(id))
			.filter((run): run is RunRecord => Boolean(run));
		return { kind: "plan", plan, runs: ordered };
	};

	const resolvePlanStepSpec = async (
		item: SubagentPlanStepParams,
		ctx: ExtensionContext,
		parentMode: ExecutionModeInfo,
	): Promise<PlanStepSpec> => {
		const cwd = path.resolve(ctx.cwd, item.cwd?.trim() || ".");
		await validateCwd(cwd);
		const selectedModel = resolveModel(ctx, item.provider, item.model);
		await validateModelSelection(ctx, selectedModel, hasExplicitModelOverride(item.provider, item.model));
		const role = sanitizeRole(item.role);
		const requestedTools = sanitizeTools(item.tools);
		const selectedMode = workerModeSelection(role, parentMode);
		const executionMode = selectedMode.mode;
		const skillSelection = resolveWorkerSkills(role, item.skills, cwd, {
			registry: options.skillRegistry,
			mode: executionMode,
		});
		const skills = skillSelection.paths;
		const eligibleSkills = skillSelection.eligibleSkillIds;
		const capabilities = sanitizeCapabilities(item.capabilities);
		const maxTurns = resolveMaxTurns(item.maxTurns, role);
		const trusted = isSameOrDescendant(path.resolve(ctx.cwd), cwd) && ctx.isProjectTrusted();
		const activeTools = options.getActiveTools();
		const tools = capWorkerToolsForRole(
			resolveWorkerTools(requestedTools, { activeTools, cwd, trusted }),
			role,
		);
		return {
			id: item.id,
			task: item.task as string,
			cwd,
			provider: selectedModel.provider,
			model: selectedModel.model,
			thinking: item.thinking ?? options.getThinkingLevel(),
			handoff: item.handoff ?? "standalone",
			trusted,
			...(role ? { role } : {}),
			tools,
			...(skills ? { skills } : {}),
			eligibleSkills,
			executionMode,
			executionModeSource: selectedMode.modeSource,
			...(capabilities ? { capabilities } : {}),
			maxTurns,
			dependsOn: item.dependsOn,
			retries: item.retries,
		};
	};

	return {
		async launch(params, ctx) {
			await options.ensureSessionPaths(ctx);
			if (params.tasks !== undefined) {
				return launchPlan(params, ctx);
			}
			const run = await options.launchSingleRun(ctx, {
				task: params.task ?? "",
				cwd: params.cwd,
				provider: params.provider,
				model: params.model,
				thinking: params.thinking,
				handoff: (params.handoff ?? "standalone") as SingleRunParams["handoff"],
				role: params.role,
				tools: params.tools,
				skills: params.skills,
				capabilities: params.capabilities,
				maxTurns: params.maxTurns,
				retries: params.retries,
			});
			return { kind: "run", run, activeCount: options.activeCount(), maxConcurrent: options.maxConcurrent };
		},
	};
}
