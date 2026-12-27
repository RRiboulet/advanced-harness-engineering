// Parent extension registration and composition wiring.
//
// Vendored from https://github.com/mitsuhiko/agent-stuff (extensions/subagent.ts)
// Upstream: mitsupi v1.6.0, commit 0865c84.
// Local patch invariants and the decomposition ownership inventory live in
// docs/harness/subagent-architecture.md; this file only reads construction-time
// configuration, composes the per-instance owners and registers the adapter
// surfaces.

import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";

import type { CapabilityRegistry, SkillRegistry, WorkerPolicySyncHandler } from "../../orchestrator/events.ts";
import type { SubagentCommandRuntime } from "../adapters/command-runtime.ts";
import { createSubagentTool } from "../adapters/subagent-tool.ts";
import { createInspectorCoordinator } from "../composition/inspector-coordinator.ts";
import { registerParentCommands } from "../composition/parent-commands.ts";
import { registerParentRenderers } from "../composition/parent-renderers.ts";
import { createParentToolRuntime } from "../composition/parent-tool-runtime.ts";
import { readParentConfiguration } from "../configuration.ts";
import { sanitizeRunText } from "../domain/run-text.ts";
import type { ChildResult, DeliveryState, RunRecord, RunStatus } from "../domain/run.ts";
import { createRunLifecycleService } from "../lifecycle.ts";
import { createNotificationOwner } from "../notifications.ts";
import { createPersistenceCoordinator } from "../persistence/coordinator.ts";
import { createPlanExecution } from "../planning-execution.ts";
import type { PlanRecord } from "../plan.ts";
import { createStatusWidgetController } from "../presentation/status-widget-controller.ts";
import { REPORT_SUMMARY_DIGEST_CHARS } from "../presentation/run-view.ts";
import { createWaitAbortMessages } from "../presentation/wait-abort-messages.ts";
import { createRunRegistry } from "../registry.ts";
import type { ParentTakeoverHandler } from "../recovery.ts";
import type { RpcSupervisorOptions, RpcWorkerUiHooks, SpawnRpcFn } from "../rpc-supervisor.ts";
import { createRunCancellation } from "../runtime/run-cancellation.ts";
import { createCleanOperations } from "../runtime/clean-operations.ts";
import { registerDispatchEvents } from "../runtime/dispatch-events.ts";
import { createFailureRecovery } from "../runtime/failure-recovery.ts";
import { startRepeatingRefresh } from "../runtime/helpers.ts";
import { createToolExposureController } from "../runtime/management-tool-exposure.ts";
import { createParentTakeoverOwner } from "../runtime/parent-takeover.ts";
import { createParentLaunchOperation } from "../runtime/parent-launch-operation.ts";
import { createPlanRegistry } from "../runtime/plan-registry.ts";
import { createPlanRunBuilder } from "../runtime/plan-run-builder.ts";
import { createPlanRunViews } from "../runtime/plan-run-views.ts";
import { createResumeOperations } from "../runtime/resume-operations.ts";
import { createRoleCheck } from "../runtime/role-check.ts";
import { createRunControlOperations } from "../runtime/run-control-operations.ts";
import { createRunLaunchExecutor } from "../runtime/run-launch-executor.ts";
import { createRunLaunchService } from "../runtime/run-launch-service.ts";
import { createRunPreparation } from "../runtime/run-preparation.ts";
import { createRpcRunEventHandlers } from "../runtime/run-rpc-event-handlers.ts";
import { createRunSettlement } from "../runtime/run-settlement.ts";
import { createRunUsageCapture } from "../runtime/run-usage-capture.ts";
import { createRunWaitStatusOperations } from "../runtime/run-wait-status-operations.ts";
import { createLaunchScheduler } from "../scheduler.ts";
import { registerParentSessionEvents } from "../runtime/session-events.ts";
import { createParentSessionCoordinator } from "../runtime/session-coordinator.ts";
import { createRunStreamSubscriptions } from "../runtime/stream-subscriptions.ts";
import { createWaiterOwner } from "../waiters.ts";
import { createWorkerOwner } from "../worker-owner.ts";
import type { WorkerAuthorizationHandler } from "../worker-authorization.ts";

const SUBAGENT_DESCRIPTION =
	"Start a non-blocking delegated RPC subagent (max 8, parent model by default). Pass task or tasks[] plan (dependsOn, failurePolicy: continue/stop, retryLimit), handoff (standalone|lineage|fork), role (explore|research|oracle|coder|reviewer|security-reviewer). Wait once via subagent_wait.";

export interface SubagentTestHooks {
	finalizeRun: (run: RunRecord, result: ChildResult) => Promise<void>;
	notifyCompletion: (run: RunRecord, options?: { wakeClaimed?: boolean }) => Promise<void>;
	runs: Map<string, RunRecord>;
	plans: Map<string, PlanRecord>;
	ensureSessionPaths: (ctx: ExtensionContext) => Promise<void>;
}

export interface SubagentExtensionDeps {
	/** Authoritative typed skill catalog; production defaults to discovered exact files. */
	skillRegistry?: SkillRegistry;
	/** Shared typed capability registry; extensions may supply distributed fixture descriptors/classifiers. */
	capabilityRegistry?: CapabilityRegistry;
	spawnRpc?: SpawnRpcFn;
	/** Test seam forwarded to the RPC supervisor for detached process ownership. */
	processHost?: RpcSupervisorOptions["processHost"];
	/** Test seam forwarded to the RPC supervisor to force detached process ownership. */
	detachedProcessGroup?: RpcSupervisorOptions["detachedProcessGroup"];
	uiHooks?: RpcWorkerUiHooks;
	/**
	 * Connected parent policy/UI handler for protected worker grants. Without
	 * this, worker authorization fails closed instead of using a generic prompt;
	 * orchestrator parent integration must supply the handler.
	 */
	authorizeWorker?: WorkerAuthorizationHandler;
	/** Optional injected parent live policy channel handler; production uses the shared event bus. */
	syncWorkerPolicy?: WorkerPolicySyncHandler;
	/** Deterministic fault-injection seam for usage capture failures. */
	captureRunUsage?: (run: RunRecord) => Promise<void>;
	/**
	 * Trusted parent takeover executor, invoked exactly once only after explicit
	 * user consent when bounded launch/unavailability recovery is exhausted.
	 */
	parentTakeover?: ParentTakeoverHandler;
	/** Standalone-run automatic recovery retry bound (default 0; plans use retries/retryLimit). */
	workerRecoveryRetryLimit?: number;
	attachAndExit?: (target: string) => never;
	onTestHooks?: (hooks: SubagentTestHooks) => void;
}

export function registerParentExtension(
	pi: ExtensionAPI,
	deps: SubagentExtensionDeps,
	spawnRpc: SpawnRpcFn,
): void {
	const {
		maxConcurrent,
		notifyOnCompletion,
		killOnShutdown,
		gcDays,
		interruptConfirmMs,
		stallAfterMs,
		toolStallAfterMs,
	} = readParentConfiguration();

	const registry = createRunRegistry();
	const lifecycle = createRunLifecycleService();
	const workerOwner = createWorkerOwner(registry);
	const plans = createPlanRegistry();
	const streamSubscriptions = createRunStreamSubscriptions();
	const persistence = createPersistenceCoordinator({
		getAgentDir,
		getRuns: () => registry.values(),
		getPlans: () => plans.values(),
	});
	const persist = (): Promise<void> => persistence.persist();

	const notifications = createNotificationOwner({
		pi,
		notifyOnCompletion,
		getRuns: () => registry,
		persist,
		refreshStatusWidget: () => statusWidget.refreshStatusWidget(),
		isShuttingDown: () => session.isShuttingDown(),
		isWaitComplete: (run) => lifecycle.isWaitComplete(run),
		getSessionContext: () => session.getContext(),
		sanitizeText: sanitizeRunText,
		reportSummaryDigestChars: REPORT_SUMMARY_DIGEST_CHARS,
		sendMessage: (message, messageOptions) => pi.sendMessage(message as never, messageOptions as never),
		appendEntry: (customType, data) => pi.appendEntry(customType, data),
	});
	const waitAbortMessages = createWaitAbortMessages({
		isWaitComplete: (run) => lifecycle.isWaitComplete(run),
		getRun: (id) => registry.get(id),
		listRuns: () => registry.values(),
	});
	const waiters = createWaiterOwner({
		delivery: notifications,
		isWaitComplete: (run) => lifecycle.isWaitComplete(run),
		getRun: (id) => registry.get(id),
		getRuns: () => registry.values(),
		formatRunsAbortMessage: waitAbortMessages.formatRunsAbortMessage,
		formatPlanAbortMessage: waitAbortMessages.formatPlanAbortMessage,
	});
	const planViews = createPlanRunViews({
		getRun: (id) => registry.get(id),
		listRuns: () => registry.values(),
	});
	const runPreparation = createRunPreparation({ capabilityRegistry: deps.capabilityRegistry });
	const captureRunUsage = createRunUsageCapture({ captureRunUsage: deps.captureRunUsage });
	const toolExposure = createToolExposureController(pi, () => managementToolDefinitions);
	const statusWidget = createStatusWidgetController({
		stallAfterMs,
		toolStallAfterMs,
		getRuns: () => registry,
		getPlan: (id) => plans.get(id),
		hasPlan: (id) => plans.has(id),
		hasCurrentSessionRun: (id) => session.hasCurrentSessionRun(id),
		getSessionContext: () => session.getContext(),
		isShuttingDown: () => session.isShuttingDown(),
		openInspector: (runId) => inspector.openInspector(runId),
		startRefresh: startRepeatingRefresh,
	});
	const inspector = createInspectorCoordinator({
		getRun: (id) => registry.get(id),
		getUiContext: () => session.getContext() ?? statusWidget.getStatusUi(),
		isShuttingDown: () => session.isShuttingDown(),
		subscribeStream: (runId, listener) => streamSubscriptions.subscribe(runId, listener),
		listRunIds: () => statusWidget.listRunIdOrder(),
		steer: (runId, message) => resumeOperations.steerRun(runId, message),
		abort: async (runId) => {
			const handle = workerOwner.getHandle(runId);
			if (!handle || !handle.alive) return false;
			await handle.interrupt();
			return true;
		},
		uiHooks: deps.uiHooks,
	});
	const commandRuntime: SubagentCommandRuntime = {
		runs: () => registry.all(),
		openInspector: (runId) => inspector.openInspector(runId),
		highestPriorityRun: () => statusWidget.highestPriorityRun(),
		isShuttingDown: () => session.isShuttingDown(),
	};
	registerParentCommands(pi, commandRuntime);

	const session = createParentSessionCoordinator({
		pi,
		persistence,
		plans,
		registry,
		lifecycle,
		notifications,
		gcDays,
		reconcilePlans: () => planExecution.reconcileLoadedPlans(),
		drainQueue: () => scheduler.drainQueue(),
	});
	const planRunBuilder = createPlanRunBuilder({
		getRun: (id) => registry.get(id),
		getSessionContext: () => session.getContext(),
		getPersistenceSessionId: () => persistence.sessionId,
		getSessionRunsDir: () => persistence.sessionRunsDir,
	});
	const planExecution = createPlanExecution({
		isShuttingDown: () => session.isShuttingDown(),
		getPlan: (id) => plans.get(id),
		listPlans: () => plans.values(),
		runs: {
			get: (id) => registry.get(id),
			values: () => registry.values(),
			build: (plan, step) => planRunBuilder.build(plan, step),
			prepare: async (run) => {
				await runPreparation.ensureRunDirectories(run);
				const ctx = session.getContext();
				if (!ctx) throw new Error("No parent session context is available for a worker brief.");
				const activeTools = toolExposure.getActiveToolsForWorkerBrief();
				await runPreparation.prepareHandoffAndBrief(run, ctx, activeTools);
			},
			start: (run) => launchService.startRun(run),
			isLaunching: (runId) => scheduler.isLaunching(runId),
			cancelQueued: (run, reason) => {
				lifecycle.cancel(run);
				run.finishedAt = Date.now();
				run.error = run.error ?? reason;
				// A queued run is live to a parked parent too: abandoning it is terminal.
				notifications.publishRunSettled(run);
				waiters.notifyRunWaiters(run);
			},
			cancelPrepared: (run, fallbackReason) => {
				lifecycle.cancel(run);
				run.finishedAt = Date.now();
				run.error = run.error ?? fallbackReason;
				registry.register(run);
				notifications.publishRunSettled(run);
				waiters.notifyRunWaiters(run);
			},
		},
		notifications: {
			hasPlanWaiter: (planId) => waiters.hasPlanWaiter(planId),
			claimRunForWait: (run) => notifications.claimRunForWait(run),
			publishRunSettled: (run) => notifications.publishRunSettled(run),
			notifyRunWaiters: (run) => waiters.notifyRunWaiters(run),
			publishPlanSettled: (plan) => notifications.publishPlanSettled(plan),
			notifyPlanWaiters: (plan) => waiters.notifyPlanWaiters(plan),
			notifyOperationalWarning: (message) => notifications.notifyOperationalWarning(message),
			notifyWarning: (message) => {
				session.getContext()?.ui?.notify?.(message, "warning");
			},
			persist: () => persist(),
			refreshStatusWidget: () => statusWidget.refreshStatusWidget(),
		},
		checkRoleEnabled: (role, cwd) => roleCheck(role, cwd),
		offerParentTakeover: (target) => takeover.offerParentTakeover(target),
	});
	const roleCheck = createRoleCheck(pi);
	const takeover = createParentTakeoverOwner({
		pi,
		handler: deps.parentTakeover,
		getRuns: () => registry.values(),
		getPlan: (id) => plans.get(id),
		getSessionContext: () => session.getContext(),
		getPersistenceSessionId: () => persistence.sessionId,
		isShuttingDown: () => session.isShuttingDown(),
		persist,
		refreshStatusWidget: () => statusWidget.refreshStatusWidget(),
	});
	const cancellation = createRunCancellation({
		lifecycle,
		workerOwner,
		notifications,
		waiters,
		persist,
		captureRunUsage,
	});
	const failureRecovery = createFailureRecovery({
		lifecycle,
		registry,
		notifications,
		waiters,
		persist,
		getSessionContext: () => session.getContext(),
		getSessionRunsDir: () => persistence.sessionRunsDir,
		getActiveTools: () => toolExposure.getActiveToolsForWorkerBrief(),
		isShuttingDown: () => session.isShuttingDown(),
		preparation: runPreparation,
		advancePlanForRun: (run, failure) => planExecution.advanceForRun(run, failure),
		offerParentTakeover: (target) => takeover.offerParentTakeover(target),
		startRun: (run) => launchService.startRun(run),
	});
	const settlement = createRunSettlement({
		pi,
		lifecycle,
		notifications,
		waiters,
		persist,
		refreshStatusWidget: () => statusWidget.refreshStatusWidget(),
		captureRunUsage,
		advancePlanForRun: (run) => planExecution.advanceForRun(run),
		handleRunFailureRecovery: (run, failure) => failureRecovery.handleRunFailureRecovery(run, failure),
		drainQueue: () => scheduler.drainQueue(),
	});
	const runEventOptions = {
		workerOwner,
		lifecycle,
		notifications,
		waiters,
		persist,
		isShuttingDown: () => session.isShuttingDown(),
		streamSubscriptions,
		observeRunStatus: (run: RunRecord, observation: import("../runtime/run-rpc-event-handlers.ts").RunActivityObservation) =>
			statusWidget.observeRunStatus(run, observation),
		forgetRunStatus: (runId: string) => statusWidget.forgetRunStatus(runId),
		refreshStatusWidget: () => statusWidget.refreshStatusWidget(),
		captureRunUsage,
		finalizeRun: settlement.finalizeRun,
		markRunFailed: settlement.markRunFailed,
		drainQueue: () => scheduler.drainQueue(),
	};
	const launchExecutor = createRunLaunchExecutor({
		pi,
		spawnRpc,
		processHost: deps.processHost,
		detachedProcessGroup: deps.detachedProcessGroup,
		authorizeWorker: deps.authorizeWorker,
		syncWorkerPolicy: deps.syncWorkerPolicy,
		uiHooks: inspector.uiHooks,
		getSessionContext: () => session.getContext(),
		isShuttingDown: () => session.isShuttingDown(),
		getActiveTools: () => toolExposure.getActiveToolsForWorkerBrief(),
		preparation: runPreparation,
		workerOwner,
		lifecycle,
		notifications,
		persist,
		cancelBeforeLaunch: (run) => cancellation.cancelBeforeLaunch(run),
		markRunFailed: settlement.markRunFailed,
		getHandlers: (run) => createRpcRunEventHandlers(run, runEventOptions),
	});
	const scheduler = createLaunchScheduler({
		maxConcurrent,
		transport: { launch: (run) => launchExecutor.launchRun(run) },
		isShuttingDown: () => session.isShuttingDown(),
		listRuns: () => registry.values(),
		activeSlotCount: () => workerOwner.activeSlotCount(),
		admit: (run) => {
			lifecycle.start(run);
			run.startedAt = Date.now();
		},
		persist: () => persist(),
		cancelBeforeLaunch: (run) => cancellation.cancelBeforeLaunch(run),
	});
	const launchService = createRunLaunchService({
		ensureSessionPaths: (ctx) => session.ensureSessionPaths(ctx),
		getSessionRunsDir: () => persistence.sessionRunsDir,
		getActiveTools: () => toolExposure.getActiveToolsForWorkerBrief(),
		getThinkingLevel: () => pi.getThinkingLevel(),
		skillRegistry: deps.skillRegistry,
		workerRecoveryRetryLimit: deps.workerRecoveryRetryLimit,
		preparation: runPreparation,
		registry,
		notifications,
		isShuttingDown: () => session.isShuttingDown(),
		cancelBeforeLaunch: (run) => cancellation.cancelBeforeLaunch(run),
		persist,
		drainQueue: () => scheduler.drainQueue(),
		refreshStatusWidget: () => statusWidget.refreshStatusWidget(),
		addCurrentSessionRun: (runId) => session.addCurrentSessionRun(runId),
		refreshParentExecutionMode: (ctx) => session.refreshParentExecutionMode(ctx),
	});
	const launchOperation = createParentLaunchOperation({
		ensureSessionPaths: (ctx) => session.ensureSessionPaths(ctx),
		refreshParentExecutionMode: (ctx) => session.refreshParentExecutionMode(ctx),
		getThinkingLevel: () => pi.getThinkingLevel(),
		getActiveTools: () => toolExposure.getActiveToolsForWorkerBrief(),
		skillRegistry: deps.skillRegistry,
		plans,
		persist,
		planExecution,
		getRun: (id) => registry.get(id),
		launchSingleRun: (ctx, params) => launchService.launchSingleRun(ctx, params),
		activeCount: () => workerOwner.activeSlotCount(),
		maxConcurrent,
	});
	const waitStatusOperations = createRunWaitStatusOperations({
		ensureSessionPaths: (ctx) => session.ensureSessionPaths(ctx),
		runs: registry,
		plans,
		lifecycle,
		waiters,
		notifications,
		planViews,
		persist,
		refreshStatusWidget: () => statusWidget.refreshStatusWidget(),
	});
	const controlOperations = createRunControlOperations({
		ensureSessionPaths: (ctx) => session.ensureSessionPaths(ctx),
		runs: registry,
		plans,
		lifecycle,
		workerOwner,
		notifications,
		waiters,
		planViews,
		planExecution,
		cancellation,
		persist,
		refreshStatusWidget: () => statusWidget.refreshStatusWidget(),
		drainQueue: () => scheduler.drainQueue(),
		interruptConfirmMs,
	});
	const resumeOperations = createResumeOperations({
		ensureSessionPaths: (ctx) => session.ensureSessionPaths(ctx),
		runs: registry,
		plans,
		workerOwner,
		lifecycle,
		notifications,
		preparation: runPreparation,
		persist,
		refreshStatusWidget: () => statusWidget.refreshStatusWidget(),
		getSessionRunsDir: () => persistence.sessionRunsDir,
		getActiveTools: () => toolExposure.getActiveToolsForWorkerBrief(),
		skillRegistry: deps.skillRegistry,
		refreshParentExecutionMode: (ctx) => session.refreshParentExecutionMode(ctx),
		startRun: (run) => launchService.startRun(run),
	});
	const cleanOperations = createCleanOperations({
		ensureSessionPaths: (ctx) => session.ensureSessionPaths(ctx),
		runs: registry,
		workerOwner,
		persistence,
		persist,
		getAgentDir: () => getAgentDir(),
	});

	registerParentSessionEvents({
		pi,
		session,
		toolExposure,
		notifications,
		waiters,
		takeover,
		workerOwner,
		lifecycle,
		registry,
		scheduler,
		widget: statusWidget,
		inspector,
		cancellation,
		captureRunUsage,
		killOnShutdown,
		persist,
	});
	registerDispatchEvents({
		pi,
		isShuttingDown: () => session.isShuttingDown(),
		getSessionContext: () => session.getContext(),
		checkRoleEnabled: roleCheck,
		launchSingleRun: (ctx, params) => launchService.launchSingleRun(ctx, params),
	});

	registerParentRenderers(pi);

	deps.onTestHooks?.({
		finalizeRun: settlement.finalizeRun,
		notifyCompletion: notifications.notifyCompletion,
		runs: registry.records,
		plans: plans.records,
		ensureSessionPaths: session.ensureSessionPaths,
	});

	const { runtime: toolRuntime, managementTools: managementToolDefinitions } = createParentToolRuntime({
		launch: (params, ctx) => launchOperation.launch(params, ctx),
		wait: (params, ctx, signal) => waitStatusOperations.wait(params, ctx, signal),
		inspectStatus: (id, ctx) => waitStatusOperations.inspectStatus(id, ctx),
		listStatus: (ctx) => waitStatusOperations.listStatus(ctx),
		cancel: (id, ctx) => controlOperations.cancel(id, ctx),
		interrupt: (id, ctx, signal) => controlOperations.interrupt(id, ctx, signal),
		resume: (params, ctx) => resumeOperations.resume(params, ctx),
		clean: (params, ctx) => cleanOperations.clean(params, ctx),
	});
	pi.registerTool(createSubagentTool(toolRuntime, SUBAGENT_DESCRIPTION));
	// The management tools, registered by `registerManagementTools` once the
	// runtime is bound and their exposure is known. `subagent` above is not: it is
	// the entry point, and it stays declared.
}
