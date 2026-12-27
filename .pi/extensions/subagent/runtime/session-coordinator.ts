// Parent session lifetime, context and execution-mode state owner.
//
// Owns the per-extension-instance session context, shutdown latch, parent
// execution mode and current-session run ids. Also coordinates one-shot index
// reload, restoration normalization and the initial queue drain through its
// injected collaborators; run and plan records stay owned by their registries
// and lifecycle/planning owners.

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import { defaultExecutionModeInfo, requestExecutionMode, type ExecutionModeInfo } from "../../orchestrator/events.ts";
import { updateAttachCommand } from "./helpers.ts";
import type { RunLifecycleService } from "../lifecycle.ts";
import type { NotificationOwner } from "../notifications.ts";
import type { PersistenceCoordinator } from "../persistence/coordinator.ts";
import type { PlanRegistry } from "./plan-registry.ts";
import type { RunRegistry } from "../registry.ts";

export interface ParentSessionCoordinatorOptions {
	pi: ExtensionAPI;
	persistence: PersistenceCoordinator;
	plans: PlanRegistry;
	registry: RunRegistry;
	lifecycle: RunLifecycleService;
	notifications: NotificationOwner;
	gcDays: number;
	reconcilePlans(): Promise<void>;
	drainQueue(): Promise<void>;
}

export interface ParentSessionCoordinator {
	getContext(): ExtensionContext | undefined;
	setContext(ctx: ExtensionContext | undefined): void;
	isShuttingDown(): boolean;
	beginShutdown(): void;
	getParentExecutionMode(): ExecutionModeInfo;
	refreshParentExecutionMode(ctx?: ExtensionContext): Promise<ExecutionModeInfo>;
	addCurrentSessionRun(runId: string): void;
	hasCurrentSessionRun(runId: string): boolean;
	clearCurrentSessionRuns(): void;
	ensureSessionPaths(ctx: ExtensionContext): Promise<void>;
}

export function createParentSessionCoordinator(
	options: ParentSessionCoordinatorOptions,
): ParentSessionCoordinator {
	const {
		pi,
		persistence,
		plans,
		registry,
		lifecycle,
		notifications,
		gcDays,
		reconcilePlans,
		drainQueue,
	} = options;
	let sessionContext: ExtensionContext | undefined;
	let shuttingDown = false;
	let parentExecutionMode: ExecutionModeInfo = defaultExecutionModeInfo();
	const currentSessionRunIds = new Set<string>();

	const refreshParentExecutionMode = async (
		ctx: ExtensionContext | undefined = sessionContext,
	): Promise<ExecutionModeInfo> => {
		const info = await requestExecutionMode(pi, ctx);
		parentExecutionMode = info ?? defaultExecutionModeInfo();
		return parentExecutionMode;
	};

	const ensureSessionPaths = async (ctx: ExtensionContext): Promise<void> => {
		sessionContext = ctx;
		if (persistence.hasSession) return;
		await persistence.openSession(ctx.sessionManager.getSessionId());
		await persistence.reload({
			restorePlan: (plan) => {
				plans.set(plan);
			},
			restoreRun: (run) => {
				let mutated = false;
				notifications.resetWaitClaim(run);
				if (run.rpcTerminatedOnShutdown) {
					delete run.rpcTerminatedOnShutdown;
					if (run.status === "running") {
						lifecycle.fail(run);
						run.error ??= "Parent session ended while child was running.";
						run.finishedAt ??= Date.now();
						mutated = true;
					} else if (run.status === "interrupted") {
						lifecycle.cancel(run);
						run.finishedAt ??= Date.now();
						mutated = true;
					}
				}
				updateAttachCommand(run);
				registry.register(run);
				return mutated;
			},
			reconcile: () => reconcilePlans(),
		});
		// Only now may queued runs be admitted: a queued plan step whose failure is
		// still only in `runs.json` must be abandoned by the policy first.
		await drainQueue();
		// The reload rebuild: whatever is still queued, running or interrupted after
		// reconciliation and the drain is the live set a parent needs before its
		// first settlement in this session.
		notifications.publishRunsSnapshot();
		void persistence.gcRunDirectories(gcDays);
	};

	return {
		getContext: () => sessionContext,
		setContext(ctx) {
			sessionContext = ctx;
		},
		isShuttingDown: () => shuttingDown,
		beginShutdown() {
			shuttingDown = true;
		},
		getParentExecutionMode: () => parentExecutionMode,
		refreshParentExecutionMode,
		addCurrentSessionRun(runId) {
			currentSessionRunIds.add(runId);
		},
		hasCurrentSessionRun: (runId) => currentSessionRunIds.has(runId),
		clearCurrentSessionRuns() {
			currentSessionRunIds.clear();
		},
		ensureSessionPaths,
	};
}
