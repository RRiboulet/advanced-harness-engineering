// RPC worker event routing for one run.
//
// Translates supervisor callbacks into runtime-owner operations: worker handle
// attachment, activity observation, stream fan-out, terminal settlement,
// interrupt transitions and unexpected-exit failure. It owns no run status and
// performs no direct lifecycle write; every transition goes through the
// lifecycle service or the injected settlement/recovery owners.

import type { ChildResult, RunRecord } from "../domain/run.ts";
import { sanitizeRunText } from "../domain/run-text.ts";
import type { RunLifecycleService } from "../lifecycle.ts";
import type { NotificationOwner } from "../notifications.ts";
import { parseChildReportText } from "../report.ts";
import type { RunFailureMetadata } from "../recovery.ts";
import type { RpcWorkerTransportHandlers } from "../rpc/worker-transport.ts";
import type { RunStreamSubscriptions } from "./stream-subscriptions.ts";
import type { WaiterOwner } from "../waiters.ts";
import type { WorkerOwner } from "../worker-owner.ts";
import type { SubagentActivityPhase, SubagentActivityScope } from "../contracts/rpc.ts";

export interface RunActivityObservation {
	snapshot: "present";
	updatedAt: number;
	sequence: number;
	phase: SubagentActivityPhase;
	scope?: SubagentActivityScope;
	toolName?: string;
}

export interface RpcRunEventHandlerOptions {
	workerOwner: WorkerOwner;
	lifecycle: RunLifecycleService;
	notifications: NotificationOwner;
	waiters: WaiterOwner;
	persist(): Promise<void>;
	/** Suppresses post-shutdown cleanup writes that could overwrite a reloaded instance. */
	isShuttingDown?: () => boolean;
	streamSubscriptions: RunStreamSubscriptions;
	observeRunStatus(run: RunRecord, observation: RunActivityObservation): void;
	forgetRunStatus(runId: string): void;
	refreshStatusWidget(): void;
	captureRunUsage(run: RunRecord): Promise<void>;
	finalizeRun(run: RunRecord, result: ChildResult): Promise<void>;
	markRunFailed(run: RunRecord, message: string, failure?: RunFailureMetadata): Promise<void>;
	drainQueue(): Promise<void>;
}

export function createRpcRunEventHandlers(
	run: RunRecord,
	options: RpcRunEventHandlerOptions,
): RpcWorkerTransportHandlers {
	return {
		onCleanupIncomplete: (info) => {
			const signal = info.signal ? ` ${info.signal}` : "";
			const pids = info.pids.length > 0 ? ` (pids: ${info.pids.join(", ")})` : "";
			const entry = {
				phase: info.phase,
				...(info.signal ? { signal: info.signal } : {}),
				reason: info.reason,
				pids: [...info.pids],
			};
			const existing = run.cleanupIncomplete ?? [];
			const duplicate = existing.some(
				(item) =>
					item.phase === entry.phase &&
					item.signal === entry.signal &&
					item.reason === entry.reason &&
					item.pids.join(",") === entry.pids.join(","),
			);
			if (!duplicate) {
				run.cleanupIncomplete = [...existing, entry].slice(-8);
				if (!options.isShuttingDown?.()) void options.persist();
			}
			options.notifications.notifyOperationalWarning(
				`Subagent ${info.runId} cleanup incomplete during ${info.phase}${signal}${pids}: ${info.reason}`,
			);
		},
		onState: async (state) => {
			if (state.sessionFile && !run.sessionFile) {
				run.sessionFile = state.sessionFile;
				await options.persist();
			}
		},
		onSnapshot: (snap) => {
			if (snap.usage) run.usage = snap.usage;
			if (snap.activitySummary) run.activitySummary = snap.activitySummary;
			run.activity = {
				phase: snap.phase,
				scope: snap.scope,
				toolName: snap.toolName,
				turns: snap.turns,
				sequence: (run.activity?.sequence ?? 0) + 1,
				updatedAt: Date.now(),
			};
			try {
				options.observeRunStatus(run, {
					snapshot: "present",
					phase: snap.phase,
					updatedAt: run.activity.updatedAt,
					sequence: run.activity.sequence,
					scope: snap.scope as SubagentActivityScope | undefined,
					toolName: snap.toolName,
				});
			} catch {
				// ignore display status error
			}
			options.refreshStatusWidget();
		},
		onStreamEvent: (ev) => {
			options.streamSubscriptions.publish(run.id, ev);
		},
		onSettled: async (payload) => {
			options.workerOwner.detach(run.id);
			if (payload.sessionFile && !run.sessionFile) run.sessionFile = payload.sessionFile;
			if (payload.usage) run.usage = payload.usage;
			if (payload.activitySummary) run.activitySummary = payload.activitySummary;
			const parsedReport = parseChildReportText(payload.output);
			const childResult: ChildResult = {
				version: 1,
				status: payload.status,
				output: payload.output,
				...(payload.error ? { error: payload.error } : {}),
				...(payload.stopReason ? { stopReason: payload.stopReason } : {}),
				sessionFile: payload.sessionFile ?? run.sessionFile,
				provider: payload.provider ?? run.provider,
				model: payload.model ?? run.model,
				thinking: run.thinking,
				finishedAt: Date.now(),
				...(parsedReport.ok ? { report: parsedReport.report } : {}),
				...(payload.activitySummary ? { activitySummary: payload.activitySummary } : {}),
				...(payload.failure ? { failure: payload.failure } : {}),
			};
			await options.finalizeRun(run, childResult);
		},
		onInterrupted: async (info) => {
			if (info.usage) run.usage = info.usage;
			if (info.activitySummary) run.activitySummary = info.activitySummary;
			if (
				run.activity?.phase !== "waiting" ||
				run.activity.toolName !== undefined ||
				run.activity.scope !== undefined
			) {
				const snap = options.workerOwner.getHandle(run.id)?.getSnapshot();
				run.activity = {
					phase: "waiting",
					scope: undefined,
					toolName: undefined,
					turns: snap?.turns ?? run.activity?.turns ?? run.usage?.turns ?? 0,
					sequence: (run.activity?.sequence ?? 0) + 1,
					updatedAt: Date.now(),
				};
			}
			// Enter interrupted synchronously before async usage capture so an
			// interrupt confirmation or resume cannot race a late status write.
			if (!options.lifecycle.interrupt(run)) return;
			run.interruptedAt = Date.now();
			run.interrupts = (run.interrupts ?? 0) + 1;
			run.interruptRequestedAt = undefined;
			options.forgetRunStatus(run.id);
			try {
				await options.captureRunUsage(run);
			} catch (error) {
				options.notifications.notifyOperationalWarning(
					`Subagent usage capture degraded during interrupt: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
			await options.persist();
			options.notifications.publishRunSettled(run);
			options.waiters.notifyRunWaiters(run);
			options.refreshStatusWidget();
		},
		onUnexpectedExit: async ({ code, signal, stderrTail, usage, activitySummary, failure }) => {
			options.workerOwner.detach(run.id);
			if (usage) run.usage = usage;
			if (activitySummary) run.activitySummary = activitySummary;
			const detail = sanitizeRunText(
				`Subagent RPC process exited before settling (code=${code ?? "null"}, signal=${signal ?? "null"})${stderrTail ? `:\n${stderrTail}` : "."}`,
			);
			await options.markRunFailed(
				run,
				detail,
				failure ?? {
					phase: "startup",
					exitCode: code,
					signal,
					launchError: code !== 0 || Boolean(signal),
				},
			);
			void options.drainQueue();
		},
	};
}
