// Plan-step attempt run record construction and retry scope resolution.
//
// Pure record construction plus recorded-scope intersection; no I/O and no
// launch. The recorded run and step scopes can only narrow retry authority,
// never widen it.

import { randomUUID } from "node:crypto";
import * as path from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

import type { Capability } from "../../orchestrator/events.ts";
import type { RunRecord } from "../domain/run.ts";
import {
	resolveRecordedRunCapabilities,
	resolveRecordedRunTools,
	resolveRecordedWorkerProfile,
	resolveWorkerTools,
} from "../domain/worker-launch.ts";
import type { LaunchMode } from "../handoff.ts";
import type { PlanRecord, PlanStepState } from "../plan.ts";
import { tmuxSessionName, updateAttachCommand } from "./helpers.ts";
import {
	capWorkerToolsForRole,
	sanitizeCapabilities,
	workerDefaultModeSource,
} from "../worker-authorization.ts";

export interface PlanRunBuilderOptions {
	getRun(id: string): RunRecord | undefined;
	getSessionContext(): ExtensionContext | undefined;
	getPersistenceSessionId(): string;
	getSessionRunsDir(): string;
}

export interface PlanRunBuilder {
	resolveRetryScope(
		plan: PlanRecord,
		step: PlanStepState,
	): { tools: string[] | undefined; capabilities: string[] | undefined };
	build(plan: PlanRecord, step: PlanStepState): RunRecord;
}

export function createPlanRunBuilder(options: PlanRunBuilderOptions): PlanRunBuilder {
	const resolveRetryScope = (
		plan: PlanRecord,
		step: PlanStepState,
	): { tools: string[] | undefined; capabilities: string[] | undefined } => {
		const parentSessionId =
			options.getSessionContext()?.sessionManager.getSessionId() ?? options.getPersistenceSessionId();
		for (let index = step.runIds.length - 1; index >= 0; index--) {
			const runId = step.runIds[index];
			const priorRun = runId ? options.getRun(runId) : undefined;
			if (
				!priorRun ||
				priorRun.id !== runId ||
				priorRun.planId !== plan.id ||
				priorRun.stepId !== step.id
			) {
				continue;
			}
			const profile = resolveRecordedWorkerProfile(priorRun, parentSessionId);
			const recordedTools = resolveRecordedRunTools(priorRun, profile.trustedBrief);
			const recordedCapabilities = resolveRecordedRunCapabilities(priorRun, profile.trustedBrief);
			// A retry can never exceed the scope recorded on the plan step, even
			// when the prior run or its brief is stale or widened.
			const stepTools =
				step.tools !== undefined
					? new Set(
							capWorkerToolsForRole(
								resolveWorkerTools(step.tools, {
									activeTools: [],
									cwd: step.cwd,
									trusted: step.trusted,
								}),
								step.role,
							),
						)
					: undefined;
			const stepCapabilities =
				step.capabilities !== undefined
					? new Set(sanitizeCapabilities(step.capabilities) ?? [])
					: undefined;
			return {
				tools: stepTools
					? recordedTools.filter((tool) => stepTools.has(tool))
					: recordedTools,
				capabilities: stepCapabilities
					? recordedCapabilities.filter((capability) => stepCapabilities.has(capability))
					: recordedCapabilities,
			};
		}
		return {
			tools: step.tools !== undefined ? [...step.tools] : undefined,
			capabilities: step.capabilities !== undefined ? [...step.capabilities] : undefined,
		};
	};

	const build = (plan: PlanRecord, step: PlanStepState): RunRecord => {
		const id = randomUUID();
		const runDir = path.join(options.getSessionRunsDir(), id);
		const tmuxSession = tmuxSessionName(id);
		const retryScope = resolveRetryScope(plan, step);
		const run: RunRecord = {
			id,
			task: step.task,
			cwd: step.cwd,
			provider: step.provider,
			model: step.model,
			thinking: step.thinking,
			tmuxSession,
			tmuxTarget: `${tmuxSession}:0.0`,
			attachCommand: "",
			runDir,
			resultPath: path.join(runDir, "result.json"),
			trusted: step.trusted,
			status: "queued",
			deliveryState: "unconsumed",
			createdAt: Date.now(),
			mode: step.handoff as LaunchMode,
			attempt: step.attempts + 1,
			planId: plan.id,
			stepId: step.id,
			...(step.role ? { role: step.role } : {}),
			...(retryScope.tools !== undefined ? { tools: retryScope.tools } : {}),
			...(step.skills && step.skills.length > 0 ? { skills: [...step.skills] } : {}),
			eligibleSkills: [...(step.eligibleSkills ?? [])],
			executionMode: step.executionMode,
			executionModeSource:
				step.executionModeSource === "explicit" ||
				step.executionModeSource === "inferred" ||
				step.executionModeSource === "none"
					? step.executionModeSource
					: workerDefaultModeSource(step.role, step.executionMode),
			...(retryScope.capabilities !== undefined
				? { capabilities: retryScope.capabilities as Capability[] }
				: {}),
			...(step.maxTurns !== undefined ? { maxTurns: step.maxTurns } : {}),
			recovery: {
				operationId: step.id,
				taskId: step.id,
				attempt: step.attempts + 1,
				retryLimit: step.retries,
				...(step.recovery?.classification ? { classification: step.recovery.classification } : {}),
				...(step.recovery?.takeover ? { takeover: step.recovery.takeover } : {}),
			},
		};
		updateAttachCommand(run);
		return run;
	};

	return { resolveRetryScope, build };
}
