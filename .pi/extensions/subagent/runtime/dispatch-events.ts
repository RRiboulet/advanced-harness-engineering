// Orchestrator `subagentDispatch` event handler.
//
// Routes a validated dispatch through the shared single-run launch path, checks
// role enablement first and reports outcomes through the payload callbacks.

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import {
	ORCHESTRATION_EVENTS,
	subscribeOrchestrationEvent,
	type SubagentDispatchPayload,
} from "../../orchestrator/events.ts";
import type { RunRecord } from "../domain/run.ts";
import type { LaunchMode } from "../handoff.ts";
import type { SingleRunParams } from "./run-launch-service.ts";
import type { RoleEnabledCheck } from "./role-check.ts";

export interface DispatchEventOptions {
	pi: ExtensionAPI;
	isShuttingDown(): boolean;
	getSessionContext(): ExtensionContext | undefined;
	checkRoleEnabled: RoleEnabledCheck;
	launchSingleRun(ctx: ExtensionContext, params: SingleRunParams): Promise<RunRecord>;
}

function normalizeDispatchHandoff(handoff: SubagentDispatchPayload["handoff"]): LaunchMode {
	if (handoff === undefined || handoff === false) return "standalone";
	if (handoff === true) return "fork";
	if (handoff === "standalone" || handoff === "lineage" || handoff === "fork") return handoff;
	throw new Error(`Invalid subagent handoff mode: ${String(handoff)}`);
}

export function registerDispatchEvents(options: DispatchEventOptions): void {
	subscribeOrchestrationEvent(options.pi, ORCHESTRATION_EVENTS.subagentDispatch, (payload) => {
		if (!payload || typeof payload !== "object") return;
		try {
			payload.onAccepted?.();
		} catch {
			// Ignore callback errors from external dispatch callers.
		}

		const report = (result: Parameters<NonNullable<SubagentDispatchPayload["onDispatched"]>>[0]) => {
			try {
				payload.onDispatched?.(result);
			} catch {
				// Ignore callback errors from external dispatch callers.
			}
		};

		if (options.isShuttingDown()) {
			report({ ok: false, error: "Subagent runtime is shutting down." });
			return;
		}
		const ctx = options.getSessionContext();
		if (!ctx) {
			report({ ok: false, error: "Subagent runtime is not initialized (no active session context)." });
			return;
		}
		const roleCheck = options.checkRoleEnabled(payload.role, payload.cwd ?? ctx.cwd, {
			ignoreDirectBypass: true,
		});
		if (roleCheck) {
			if (!roleCheck.allowed) {
				report({
					ok: false,
					error: roleCheck.reason ?? `Subagent role "${payload.role}" is disabled.`,
				});
				return;
			}
			if (roleCheck.reason) {
				ctx.ui?.notify?.(roleCheck.reason, "warning");
			}
		}

		void (async () => {
			try {
				const mode = normalizeDispatchHandoff(payload.handoff);
				const run = await options.launchSingleRun(ctx, {
					task: payload.task,
					cwd: payload.cwd,
					provider: payload.provider,
					model: payload.model,
					thinking: payload.thinking,
					handoff: mode,
					role: payload.role,
					tools: payload.tools,
					source: payload.source,
				});
				if (run.status === "failed") {
					report({
						ok: false,
						runId: run.id,
						provider: run.provider,
						model: run.model,
						thinking: run.thinking,
						error: run.error ?? "Subagent run failed during launch.",
					});
					return;
				}
				report({
					ok: true,
					runId: run.id,
					provider: run.provider,
					model: run.model,
					thinking: run.thinking,
				});
			} catch (error) {
				report({
					ok: false,
					error: error instanceof Error ? error.message : String(error),
				});
			}
		})();
	});
}
