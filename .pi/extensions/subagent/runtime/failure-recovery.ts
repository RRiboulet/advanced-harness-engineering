// Failure classification, standalone retry attempts and bounded recovery.
//
// Owns the per-instance standalone retry claim map and recovery record updates.
// Plan failures are delegated to the planning execution owner; exhausted
// standalone failures are handed to the parent-takeover owner.

import { randomUUID } from "node:crypto";
import * as path from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

import type { Capability } from "../../orchestrator/events.ts";
import type { RunRecord } from "../domain/run.ts";
import { sanitizeRunText } from "../domain/run-text.ts";
import {
	resolveRecordedRunCapabilities,
	resolveRecordedRunTools,
	resolveRecordedWorkerProfile,
	runOperationId,
	runTaskId,
} from "../domain/worker-launch.ts";
import type { RunLifecycleService } from "../lifecycle.ts";
import type { NotificationOwner } from "../notifications.ts";
import type { RunRegistry } from "../registry.ts";
import {
	classifyWorkerFailure,
	type RunFailureMetadata,
	type WorkerFailureClassification,
} from "../recovery.ts";
import { tmuxSessionName, updateAttachCommand } from "./helpers.ts";
import type { ParentTakeoverTarget } from "./parent-takeover.ts";
import type { RunPreparer } from "./run-preparation.ts";
import type { WaiterOwner } from "../waiters.ts";

export interface FailureRecoveryOptions {
	lifecycle: RunLifecycleService;
	registry: RunRegistry;
	notifications: NotificationOwner;
	waiters: WaiterOwner;
	persist(): Promise<void>;
	getSessionContext(): ExtensionContext | undefined;
	getSessionRunsDir(): string;
	getActiveTools(): readonly string[];
	isShuttingDown(): boolean;
	preparation: RunPreparer;
	advancePlanForRun(
		run: RunRecord,
		failure?: WorkerFailureClassification,
	): Promise<unknown>;
	offerParentTakeover(target: ParentTakeoverTarget): Promise<unknown>;
	startRun(run: RunRecord): Promise<void>;
}

export interface FailureRecovery {
	applyFailureClassification(
		run: RunRecord,
		failure?: RunFailureMetadata,
	): WorkerFailureClassification;
	handleRunFailureRecovery(
		run: RunRecord,
		failure?: RunFailureMetadata,
	): Promise<WorkerFailureClassification | undefined>;
}

export function createFailureRecovery(options: FailureRecoveryOptions): FailureRecovery {
	const { lifecycle, registry, notifications, waiters, persist } = options;
	const standaloneRetryClaims = new Map<string, Promise<void>>();

	const applyFailureClassification = (
		run: RunRecord,
		failure?: RunFailureMetadata,
	): WorkerFailureClassification => {
		if (failure) run.failure = failure;
		const metadata = failure ?? run.failure ?? { phase: "settled" };
		const classification = classifyWorkerFailure({
			status: run.status,
			...(run.error ? { error: run.error } : {}),
			...(run.output ? { output: run.output } : {}),
			...(metadata.stopReason ? { stopReason: metadata.stopReason } : {}),
			failure: metadata,
			...(metadata.rejection ? { rejection: metadata.rejection } : {}),
		});
		const previous = run.recovery;
		const operationId = previous?.operationId ?? runOperationId(run);
		const taskId = previous?.taskId ?? runTaskId(run);
		run.recovery = {
			...(previous ?? {}),
			operationId,
			taskId,
			attempt: previous?.attempt ?? 1,
			retryLimit: previous?.retryLimit ?? 0,
			classification,
		};
		return classification;
	};

	const markRunFailedOnRecoverySetup = (run: RunRecord, message: string): void => {
		if (!lifecycle.fail(run)) return;
		run.error = sanitizeRunText(message);
		run.finishedAt = Date.now();
		registry.register(run);
		notifications.publishRunSettled(run);
		waiters.notifyRunWaiters(run);
		void persist();
	};

	const launchStandaloneRecoveryAttempt = async (
		previous: RunRecord,
		classification: WorkerFailureClassification,
	): Promise<void> => {
		const recoveryState = previous.recovery;
		if (!recoveryState || options.isShuttingDown()) return;
		const nextAttempt = recoveryState.attempt + 1;
		if (nextAttempt > recoveryState.retryLimit + 1) return;
		const key = `retry:${recoveryState.operationId}:${nextAttempt}`;
		const inFlight = standaloneRetryClaims.get(key);
		if (inFlight) return inFlight;
		const claim = (async () => {
			const ctx = options.getSessionContext();
			if (!ctx || options.isShuttingDown()) return;
			const activeTools = options.getActiveTools();
			const previousProfile = resolveRecordedWorkerProfile(previous, ctx.sessionManager.getSessionId());
			const previousTools = resolveRecordedRunTools(previous, previousProfile.trustedBrief, activeTools);
			const previousCapabilities = resolveRecordedRunCapabilities(previous, previousProfile.trustedBrief);
			const id = randomUUID();
			const runDir = path.join(options.getSessionRunsDir(), id);
			const tmuxSession = tmuxSessionName(id);
			const run: RunRecord = {
				id,
				task: previous.task,
				cwd: previous.cwd,
				provider: previous.provider,
				model: previous.model,
				thinking: previous.thinking,
				tmuxSession,
				tmuxTarget: `${tmuxSession}:0.0`,
				attachCommand: "",
				runDir,
				resultPath: path.join(runDir, "result.json"),
				trusted: previous.trusted,
				status: "queued",
				deliveryState: "unconsumed",
				createdAt: Date.now(),
				mode: previous.mode,
				attempt: previous.attempt ?? 1,
				...(previous.role ? { role: previous.role } : {}),
				...(previous.tools !== undefined || previous.workerBrief !== undefined
					? { tools: previousTools }
					: {}),
				...(previous.skills ? { skills: [...previous.skills] } : {}),
				eligibleSkills: [...(previous.eligibleSkills ?? [])],
				executionMode: previous.executionMode,
				executionModeSource: previous.executionModeSource,
				...(previous.capabilities !== undefined
					? { capabilities: previousCapabilities as Capability[] }
					: {}),
				...(previous.maxTurns !== undefined ? { maxTurns: previous.maxTurns } : {}),
				...(previous.source ? { source: previous.source } : {}),
				...(previous.reviewChangeKey ? { reviewChangeKey: previous.reviewChangeKey } : {}),
				recovery: {
					operationId: recoveryState.operationId,
					taskId: recoveryState.taskId,
					attempt: nextAttempt,
					retryLimit: recoveryState.retryLimit,
					parentRunId: previous.id,
					classification,
				},
			};
			updateAttachCommand(run);
			try {
				await options.preparation.ensureRunDirectories(run);
				await options.preparation.prepareHandoffAndBrief(run, ctx, activeTools);
				if (options.isShuttingDown()) return;
				await options.startRun(run);
			} catch (error) {
				const message = sanitizeRunText(error instanceof Error ? error.message : String(error));
				markRunFailedOnRecoverySetup(run, `Failed to launch recovery attempt: ${message}`);
			}
		})();
		standaloneRetryClaims.set(key, claim.finally(() => standaloneRetryClaims.delete(key)));
		await claim;
	};

	const handleRunFailureRecovery = async (
		run: RunRecord,
		failure?: RunFailureMetadata,
	): Promise<WorkerFailureClassification | undefined> => {
		if (run.status !== "failed") return undefined;
		const classification = applyFailureClassification(run, failure);
		if (run.planId && run.stepId) {
			await options.advancePlanForRun(run, classification);
			return classification;
		}
		const state = run.recovery;
		if (
			classification.retryable &&
			state &&
			state.attempt <= state.retryLimit &&
			!options.isShuttingDown()
		) {
			notifications.notifyOperationalWarning(
				`Worker retry scheduled for try ${state.attempt + 1}/${state.retryLimit + 1} after ${classification.kind}; original scope preserved. ${classification.remedy}`,
			);
			await persist();
			await launchStandaloneRecoveryAttempt(run, classification);
			return classification;
		}
		await persist();
		if (classification.retryable && classification.takeoverAllowed && !options.isShuttingDown()) {
			await options.offerParentTakeover({
				run,
				classification,
				operationId: runOperationId(run),
				attempts: state?.attempt ?? 1,
				maxAttempts: (state?.retryLimit ?? 0) + 1,
			});
		}
		return classification;
	};

	return { applyFailureClassification, handleRunFailureRecovery };
}
