// Bounded parent-takeover consent, deferred delivery and completion tracking.
//
// Owns takeover claims, approved-but-undelivered deliveries and takeover state
// updates on run/step recovery records. It never changes run status and routes
// delivery through the parent's existing message/event boundary.

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import {
	ORCHESTRATION_EVENTS,
	PARENT_TAKEOVER_MESSAGE_TYPE,
	publishOrchestrationEvent,
	redactSecrets,
	subscribeOrchestrationEvent,
	type ParentTakeoverCompletionPayload,
} from "../../orchestrator/events.ts";
import { sanitizeRunText } from "../domain/run-text.ts";
import {
	resolveRecordedRunCapabilities,
	resolveRecordedRunTools,
	resolveRecordedWorkerProfile,
	runOperationId,
	runTaskId,
	workerPolicyRepoId,
} from "../domain/worker-launch.ts";
import type { RunRecord } from "../domain/run.ts";
import type { PlanRecord, PlanStepState } from "../plan.ts";
import {
	buildParentTakeoverRequest,
	workerRecoveryIdempotencyKey,
	type ParentTakeoverHandler,
	type ParentTakeoverRequest,
	type ParentTakeoverResult,
	type ParentTakeoverState,
	type WorkerFailureClassification,
} from "../recovery.ts";

const PARENT_TAKEOVER_OPTIONS = ["Allow parent takeover", "Deny"] as const;

export interface ParentTakeoverTarget {
	run: RunRecord;
	plan?: PlanRecord;
	step?: PlanStepState;
	classification: WorkerFailureClassification;
	operationId: string;
	attempts: number;
	maxAttempts: number;
}

export interface ParentTakeoverOwnerOptions {
	pi: ExtensionAPI;
	handler?: ParentTakeoverHandler;
	getRuns(): Iterable<RunRecord>;
	getPlan(planId: string): PlanRecord | undefined;
	getSessionContext(): ExtensionContext | undefined;
	getPersistenceSessionId(): string;
	isShuttingDown(): boolean;
	persist(): Promise<void>;
	refreshStatusWidget(): void;
}

export interface ParentTakeoverOwner {
	offerParentTakeover(target: ParentTakeoverTarget): Promise<ParentTakeoverState>;
	failPendingDeliveries(error: string): void;
	flushPendingDeliveries(): void;
}

interface PendingParentTakeoverDelivery {
	parentSessionId: string;
	idempotencyKey: string;
	message: {
		customType: string;
		content: string;
		display: boolean;
		details: { takeover: ParentTakeoverRequest };
	};
}

interface InFlightParentTakeoverApproval {
	invalidationError?: string;
}

export function createParentTakeoverOwner(options: ParentTakeoverOwnerOptions): ParentTakeoverOwner {
	const { pi, getRuns, getPlan, getSessionContext, getPersistenceSessionId, isShuttingDown, persist } = options;
	const takeoverClaims = new Map<string, Promise<ParentTakeoverState>>();
	const pendingParentTakeoverDeliveries = new Map<string, PendingParentTakeoverDelivery>();
	const inFlightParentTakeoverApprovals = new Map<string, InFlightParentTakeoverApproval>();

	const parentTakeoverDeliveryState = (
		ctx: ExtensionContext,
	): { state: "idle" | "busy" | "unknown"; pending: boolean } => {
		if (typeof ctx.isIdle !== "function") return { state: "unknown", pending: false };
		let idle: boolean;
		try {
			idle = ctx.isIdle() === true;
		} catch {
			return { state: "unknown", pending: false };
		}
		let pending = false;
		if (typeof ctx.hasPendingMessages === "function") {
			try {
				pending = ctx.hasPendingMessages() === true;
			} catch {
				return { state: "unknown", pending: false };
			}
		}
		return { state: idle ? "idle" : "busy", pending };
	};
	const pendingTakeoverKey = (parentSessionId: string, idempotencyKey: string): string =>
		`${parentSessionId}\u0000${idempotencyKey}`;
	const publishPendingTakeoverFailure = (
		delivery: { parentSessionId: string; idempotencyKey: string },
		error: string,
	): void => {
		publishOrchestrationEvent(pi, ORCHESTRATION_EVENTS.parentTakeoverCompleted, {
			parentSessionId: delivery.parentSessionId,
			idempotencyKey: delivery.idempotencyKey,
			executed: false,
			error: sanitizeRunText(error),
		});
	};
	const failPendingParentTakeoverDeliveries = (error: string): void => {
		const pending = [...pendingParentTakeoverDeliveries.values()];
		pendingParentTakeoverDeliveries.clear();
		for (const delivery of pending) publishPendingTakeoverFailure(delivery, error);
		for (const approval of inFlightParentTakeoverApprovals.values()) {
			// Invalidate the in-flight approval while its approved state is being
			// persisted; the offer continuation fails closed and publishes once the
			// persistence await settles instead of broadcasting ahead of the state.
			if (approval.invalidationError === undefined) approval.invalidationError = error;
		}
	};
	const flushPendingParentTakeoverDeliveries = (): void => {
		if (isShuttingDown() || pendingParentTakeoverDeliveries.size === 0) return;
		const ctx = getSessionContext();
		if (!ctx) return;
		for (const [key, delivery] of [...pendingParentTakeoverDeliveries.entries()]) {
			const currentSessionId = ctx.sessionManager.getSessionId();
			if (currentSessionId !== delivery.parentSessionId) {
				pendingParentTakeoverDeliveries.delete(key);
				publishPendingTakeoverFailure(
					delivery,
					"Parent takeover was not delivered because the parent session changed before a distinct scoped run could start.",
				);
				continue;
			}
			const deliveryState = parentTakeoverDeliveryState(ctx);
			if (deliveryState.state === "unknown") {
				pendingParentTakeoverDeliveries.delete(key);
				publishPendingTakeoverFailure(
					delivery,
					"Parent takeover was not delivered because parent idleness could not be confirmed for a distinct scoped run.",
				);
				continue;
			}
			if (deliveryState.state !== "idle" || deliveryState.pending) continue;
			pendingParentTakeoverDeliveries.delete(key);
			try {
				pi.sendMessage(delivery.message, { triggerTurn: true, deliverAs: "followUp" });
			} catch (error) {
				publishPendingTakeoverFailure(
					delivery,
					`Parent takeover could not be delivered as a distinct scoped run: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
		}
	};

	const setTakeoverState = (
		target: { run: RunRecord; plan?: PlanRecord; step?: PlanStepState },
		state: ParentTakeoverState,
	): void => {
		const previous = target.run.recovery;
		target.run.recovery = {
			...(previous ?? {
				operationId: runOperationId(target.run),
				taskId: runTaskId(target.run),
				attempt: 1,
				retryLimit: 0,
			}),
			takeover: state,
		};
		if (target.step) {
			target.step.recovery = {
				...(target.step.recovery ?? {}),
				takeover: state,
			};
		}
	};

	const buildTakeoverRequest = (target: ParentTakeoverTarget): ParentTakeoverRequest => {
		const run = target.run;
		const parentSessionId =
			getSessionContext()?.sessionManager.getSessionId() ?? getPersistenceSessionId() ?? run.id;
		const repoId = workerPolicyRepoId(run.cwd).id;
		const profile = resolveRecordedWorkerProfile(run, parentSessionId);
		const mode = profile.mode;
		const modeSource = profile.modeSource;
		const idempotencyKey = workerRecoveryIdempotencyKey({
			parentSessionId,
			operationId: target.operationId,
			equivalenceKey: target.classification.equivalenceKey,
			...(target.plan ? { planId: target.plan.id } : {}),
		});
		const tools = resolveRecordedRunTools(run, profile.trustedBrief);
		const capabilities = resolveRecordedRunCapabilities(run, profile.trustedBrief);
		return buildParentTakeoverRequest({
			contractVersion: 1,
			idempotencyKey,
			parentSessionId,
			...(target.plan ? { planId: target.plan.id } : {}),
			...(run.stepId ? { stepId: run.stepId } : {}),
			runId: run.id,
			workerId: run.id,
			operationId: target.operationId,
			taskId: runTaskId(run),
			repoId,
			...(run.role ? { role: run.role } : {}),
			mode,
			modeSource,
			task: run.task,
			cwd: run.cwd,
			provider: run.provider,
			model: run.model,
			thinking: run.thinking,
			handoff: run.mode ?? "standalone",
			trusted: run.trusted,
			tools,
			...(run.skills ? { skills: [...run.skills] } : {}),
			...(run.eligibleSkills ? { eligibleSkills: [...run.eligibleSkills] } : {}),
			capabilities,
			...(run.maxTurns !== undefined ? { maxTurns: run.maxTurns } : {}),
			...(run.source ? { source: run.source } : {}),
			failure: {
				kind: target.classification.kind,
				equivalenceKey: target.classification.equivalenceKey,
				attempts: target.attempts,
				maxAttempts: target.maxAttempts,
				reason: target.classification.reason,
				remedy: target.classification.remedy,
			},
		});
	};

	const takeoverPromptTitle = (request: ParentTakeoverRequest): string =>
		redactSecrets(
			[
				`Subagent worker recovery exhausted after ${request.failure.attempts}/${request.failure.maxAttempts} attempt(s).`,
				`Operation: ${request.operationId}`,
				`Repository: ${request.repoId}`,
				`Role: ${request.role ?? "worker"} - Mode: ${request.mode}`,
				`Scope tools: ${request.tools.join(", ") || "(none)"}`,
				`Scope capabilities: ${request.capabilities.join(", ") || "(none)"}`,
				`Failure: ${request.failure.kind} (${request.failure.equivalenceKey})`,
				`Reason: ${request.failure.reason}`,
				`Remedy: ${request.failure.remedy}`,
				`Options: ${PARENT_TAKEOVER_OPTIONS.join(" / ")}`,
			].join("\n"),
		).slice(0, 4000);

	const defaultParentTakeover = async (request: ParentTakeoverRequest): Promise<ParentTakeoverResult> => {
		const sessionContext = getSessionContext();
		if (!sessionContext) {
			return { executed: false, error: "No parent session context is available for takeover." };
		}
		if (typeof pi.sendMessage !== "function") {
			return { executed: false, error: "Parent messaging is unavailable; takeover was not executed." };
		}
		if (sessionContext.sessionManager.getSessionId() !== request.parentSessionId) {
			return {
				executed: false,
				error: "Parent takeover was not delivered because the parent session changed; start a fresh scoped operation.",
			};
		}
		const content = redactSecrets(
			[
				"User approved parent takeover for a failed worker operation.",
				"Execute only the original operation scope below under current parent authorization ceilings and once-grant protection.",
				`Idempotency key: ${request.idempotencyKey}`,
				`Operation: ${request.operationId} - Task: ${request.taskId} - Repo: ${request.repoId}`,
				`Role: ${request.role ?? "worker"} - Mode: ${request.mode}`,
				`Tools: ${request.tools.join(", ") || "(none)"}`,
				`Capabilities: ${request.capabilities.join(", ") || "(none)"}`,
				`Original task:\n${request.task}`,
			].join("\n"),
		);
		const message = {
			customType: PARENT_TAKEOVER_MESSAGE_TYPE,
			content,
			display: true,
			details: { takeover: request },
		};
		const deliveryState = parentTakeoverDeliveryState(sessionContext);
		if (deliveryState.state === "unknown") {
			return {
				executed: false,
				error:
					"Parent takeover was not delivered because parent idleness could not be confirmed for a distinct scoped run.",
			};
		}
		if (deliveryState.state !== "idle" || deliveryState.pending) {
			const key = pendingTakeoverKey(request.parentSessionId, request.idempotencyKey);
			if (!pendingParentTakeoverDeliveries.has(key)) {
				pendingParentTakeoverDeliveries.set(key, {
					parentSessionId: request.parentSessionId,
					idempotencyKey: request.idempotencyKey,
					message,
				});
			}
			return {
				executed: false,
				delivered: true,
				output:
					"Parent takeover deferred until the active parent run settles so it starts a distinct scoped run; execution confirmation is pending.",
			};
		}
		try {
			await pi.sendMessage(message, { triggerTurn: true, deliverAs: "followUp" });
			return {
				executed: false,
				delivered: true,
				output: "Parent takeover delivered with the original operation scope; execution confirmation is pending.",
			};
		} catch (error) {
			return {
				executed: false,
				error: sanitizeRunText(error instanceof Error ? error.message : String(error)),
			};
		}
	};

	const offerParentTakeover = async (target: ParentTakeoverTarget): Promise<ParentTakeoverState> => {
		const key = `takeover:${target.plan?.id ?? "run"}:${target.operationId}:${target.classification.equivalenceKey}`;
		const inFlight = takeoverClaims.get(key);
		if (inFlight) return inFlight;
		const existing = target.run.recovery?.takeover ?? target.step?.recovery?.takeover;
		if (existing) return existing;
		const request = buildTakeoverRequest(target);
		const promise = (async (): Promise<ParentTakeoverState> => {
			const offered: ParentTakeoverState = {
				status: "offered",
				idempotencyKey: request.idempotencyKey,
				at: Date.now(),
			};
			setTakeoverState(target, offered);
			await persist();
			const ctx = getSessionContext();
			let choice: string | undefined;
			if (ctx?.hasUI && typeof ctx.ui?.select === "function") {
				try {
					choice = await ctx.ui.select(takeoverPromptTitle(request), [...PARENT_TAKEOVER_OPTIONS], {
						blockedKind: "permission",
					});
				} catch {
					choice = undefined;
				}
			}
			if (choice !== PARENT_TAKEOVER_OPTIONS[0]) {
				const denied: ParentTakeoverState = {
					status: "denied",
					idempotencyKey: request.idempotencyKey,
					at: Date.now(),
					reason:
						choice === undefined
							? "Parent takeover consent was unavailable or denied; no parent execution occurred."
							: "Parent takeover denied by explicit user choice; no parent execution occurred.",
				};
				setTakeoverState(target, denied);
				await persist();
				options.refreshStatusWidget();
				return denied;
			}
			if (isShuttingDown() || target.run.status === "cancelled") {
				const denied: ParentTakeoverState = {
					status: "denied",
					idempotencyKey: request.idempotencyKey,
					at: Date.now(),
					reason: "Parent takeover cancelled because the session or operation is no longer active.",
				};
				setTakeoverState(target, denied);
				await persist();
				return denied;
			}
			const approved: ParentTakeoverState = {
				status: "approved",
				idempotencyKey: request.idempotencyKey,
				at: Date.now(),
			};
			// Persist the exact approved request before execution so a crash or
			// duplicate settlement never silently replays the operation.
			setTakeoverState(target, approved);
			const approvalKey = pendingTakeoverKey(request.parentSessionId, request.idempotencyKey);
			const approval: InFlightParentTakeoverApproval = {};
			inFlightParentTakeoverApprovals.set(approvalKey, approval);
			try {
				await persist();
				if (approval.invalidationError !== undefined) {
					const failed: ParentTakeoverState = {
						status: "failed",
						idempotencyKey: request.idempotencyKey,
						at: Date.now(),
						reason: sanitizeRunText(approval.invalidationError),
					};
					setTakeoverState(target, failed);
					await persist();
					publishPendingTakeoverFailure(
						{ parentSessionId: request.parentSessionId, idempotencyKey: request.idempotencyKey },
						approval.invalidationError,
					);
					options.refreshStatusWidget();
					return failed;
				}
			} finally {
				inFlightParentTakeoverApprovals.delete(approvalKey);
			}
			let result: ParentTakeoverResult;
			try {
				const handler = options.handler ?? defaultParentTakeover;
				result = await handler(structuredClone(request));
			} catch (error) {
				result = {
					executed: false,
					error: sanitizeRunText(error instanceof Error ? error.message : String(error)),
				};
			}
			const finalState: ParentTakeoverState =
				result && result.executed === true
					? {
							status: "executed",
							idempotencyKey: request.idempotencyKey,
							at: Date.now(),
							...(result.output ? { output: sanitizeRunText(result.output).slice(0, 1024) } : {}),
						}
					: result && result.delivered === true
						? {
								status: "approved",
								idempotencyKey: request.idempotencyKey,
								at: Date.now(),
								...(result.output ? { output: sanitizeRunText(result.output).slice(0, 1024) } : {}),
							}
						: {
								status: "failed",
								idempotencyKey: request.idempotencyKey,
								at: Date.now(),
								reason: sanitizeRunText(result?.error ?? "Parent takeover did not execute."),
							};
			setTakeoverState(target, finalState);
			await persist();
			options.refreshStatusWidget();
			return finalState;
		})().finally(() => {
			takeoverClaims.delete(key);
		});
		takeoverClaims.set(key, promise);
		return promise;
	};

	subscribeOrchestrationEvent(
		pi,
		ORCHESTRATION_EVENTS.parentTakeoverCompleted,
		(payload: ParentTakeoverCompletionPayload) => {
			if (!payload || typeof payload !== "object") return;
			const currentParentSessionId = getSessionContext()?.sessionManager.getSessionId() ?? getPersistenceSessionId();
			if (payload.parentSessionId !== currentParentSessionId) return;
			for (const run of getRuns()) {
				const current = run.recovery?.takeover;
				if (!current || current.idempotencyKey !== payload.idempotencyKey) continue;
				if (current.status === "executed" || current.status === "failed") continue;
				const next: ParentTakeoverState = payload.executed
					? {
							status: "executed",
							idempotencyKey: current.idempotencyKey,
							at: Date.now(),
							...(current.output ? { output: current.output } : {}),
						}
					: {
							status: "failed",
							idempotencyKey: current.idempotencyKey,
							at: Date.now(),
							reason: sanitizeRunText(
								payload.error ?? "Parent takeover did not execute inside the approved scope.",
							),
						};
				const plan = run.planId ? getPlan(run.planId) : undefined;
				const step = run.stepId ? plan?.steps.find((candidate) => candidate.id === run.stepId) : undefined;
				setTakeoverState({ run, ...(plan ? { plan } : {}), ...(step ? { step } : {}) }, next);
				void persist();
				options.refreshStatusWidget();
			}
		},
	);

	return {
		offerParentTakeover,
		failPendingDeliveries: failPendingParentTakeoverDeliveries,
		flushPendingDeliveries: flushPendingParentTakeoverDeliveries,
	};
}
