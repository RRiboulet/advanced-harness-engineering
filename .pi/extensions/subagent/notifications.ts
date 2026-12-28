// Completion-delivery and announcement owner.
//
// Owns the persisted delivery claim (`RunRecord.deliveryState`), pending
// completion notifications, operational-warning dedup, and the once-per-run /
// once-per-plan orchestration announcements. It observes run/plan lifecycle
// state but never mutates `RunRecord.status` or `PlanRecord.status`; callers
// perform transitions through the lifecycle/planning owners and then notify
// this owner.

import {
	ORCHESTRATION_EVENTS,
	publishOrchestrationEvent,
	reviewChangeKey,
	type PlanSettledPayload,
	type RunSettledPayload,
} from "../orchestrator/events.ts";
import type { RunRecord } from "./domain/run.ts";
import type { PlanRecord } from "./plan.ts";
import { formatUsage } from "./usage.ts";

export const RESULT_MESSAGE_TYPE = "subagent-result";
export const REVIEW_RESULT_ENTRY_TYPE = "subagent-review-result";

type EventHost = Parameters<typeof publishOrchestrationEvent>[0];

export interface NotificationRunLookup {
	get(id: string): RunRecord | undefined;
	values(): IterableIterator<RunRecord>;
}

export interface NotificationSessionContext {
	ui?: {
		notify?: (message: string, type?: string) => void;
	};
}

export interface NotificationOwnerOptions {
	pi: EventHost;
	notifyOnCompletion: boolean;
	getRuns(): NotificationRunLookup;
	persist(): Promise<void>;
	refreshStatusWidget(): void;
	isShuttingDown(): boolean;
	isWaitComplete(run: RunRecord): boolean;
	getSessionContext(): NotificationSessionContext | undefined;
	sanitizeText(value: string): string;
	reportSummaryDigestChars: number;
	sendMessage(message: Record<string, unknown>, options?: Record<string, unknown>): unknown;
	appendEntry(customType: string, data: unknown): void;
}

export interface NotificationOwner {
	claimRunForWait(run: RunRecord): void;
	claimPlanForWait(plan: PlanRecord): void;
	releaseUnsettledClaim(run: RunRecord, stillHeldByWaiter: boolean): void;
	releaseSettledClaimOnAbort(run: RunRecord, stillHeldByWaiter: boolean): void;
	consumeSettledRun(run: RunRecord): boolean;
	resetWaitClaim(run: RunRecord): void;
	notifyCompletion(run: RunRecord, options?: { wakeClaimed?: boolean }): Promise<void>;
	notifyOperationalWarning(message: string): void;
	clearOperationalWarnings(): void;
	setAgentBusy(busy: boolean): void;
	flushPendingNotifications(): Promise<void>;
	clearPendingNotifications(): void;
	publishRunStarted(run: RunRecord): void;
	publishRunsSnapshot(): void;
	publishRunSettled(run: RunRecord): boolean;
	publishPlanSettled(plan: PlanRecord): void;
	resetRunAnnouncement(runId: string): void;
}

export function createNotificationOwner(options: NotificationOwnerOptions): NotificationOwner {
	const {
		pi,
		notifyOnCompletion,
		getRuns,
		persist,
		refreshStatusWidget,
		isShuttingDown,
		isWaitComplete,
		getSessionContext,
		sanitizeText,
		reportSummaryDigestChars,
		sendMessage,
		appendEntry,
	} = options;

	const announcedRuns = new Set<string>();
	const announcedPlans = new Set<string>();
	const pendingNotificationIds = new Set<string>();
	const operationalWarningKeys = new Set<string>();
	let agentBusy = false;

	const formatCompactReportDigest = (run: RunRecord): string[] => {
		const lines: string[] = [];
		if (run.report?.status) {
			const normalized = run.report.summary?.trim().replace(/\s+/g, " ");
			const digest =
				normalized && normalized.length > reportSummaryDigestChars
					? `${normalized.slice(0, reportSummaryDigestChars - 1)}…`
					: normalized;
			lines.push(`Report: ${run.report.status}${digest ? ` — ${digest}` : ""}`);
		}
		if (run.report?.artifactPath) {
			lines.push(`Report file: ${run.report.artifactPath}`);
		}
		return lines;
	};

	const claimRunForWait = (run: RunRecord): void => {
		if ((run.deliveryState ?? "unconsumed") === "unconsumed") {
			run.deliveryState = "wait_claimed";
		}
	};

	const notifyCompletion = async (
		run: RunRecord,
		notifyOptions?: { wakeClaimed?: boolean },
	): Promise<void> => {
		if (!notifyOnCompletion || isShuttingDown()) return;
		if ((run.deliveryState ?? "unconsumed") !== "unconsumed") return;
		if (notifyOptions?.wakeClaimed) {
			run.deliveryState = "consumed";
			await persist();
			refreshStatusWidget();
			return;
		}
		if (run.source === "review-command") {
			run.deliveryState = "consumed";
			await persist();
			if (isShuttingDown()) return;
			refreshStatusWidget();
			const label = run.status === "completed" ? "finished" : run.status;
			const usage = formatUsage(run.usage);
			const taskLine = run.task.split("\n", 1)[0]?.slice(0, 140) ?? run.task;
			const text = [
				`Review ${run.id} ${label}.`,
				`Task: ${taskLine}`,
				`Status: ${run.status}${usage ? ` · ${usage}` : ""}${run.error ? ` — ${run.error}` : ""}`,
				...formatCompactReportDigest(run),
			].join("\n");
			try {
				appendEntry(REVIEW_RESULT_ENTRY_TYPE, {
					id: run.id,
					status: run.status,
					task: taskLine,
					...(usage ? { usage } : {}),
					...(run.error ? { error: run.error } : {}),
					...(run.report?.status ? { reportStatus: run.report.status } : {}),
					...(run.report?.summary ? { summary: run.report.summary } : {}),
					...(run.report?.artifactPath ? { reportPath: run.report.artifactPath } : {}),
					...(run.report
						? { findings: Array.isArray(run.report.findings) ? run.report.findings : [] }
						: {}),
					...(typeof run.report?.revision === "string" ? { revision: run.report.revision } : {}),
					...(run.report?.unresolved ? { unresolved: run.report.unresolved } : {}),
					...(run.reviewChangeKey
						? { changeKey: run.reviewChangeKey }
						: run.cwd
							? { changeKey: reviewChangeKey(run.cwd) }
							: {}),
					content: text,
				});
			} catch (error) {
				console.error(
					`[subagent] Failed to append review entry for ${run.id}: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
			return;
		}
		if (agentBusy) {
			pendingNotificationIds.add(run.id);
			return;
		}
		run.deliveryState = "consumed";
		await persist();
		if (isShuttingDown()) return;
		refreshStatusWidget();
		const label = run.status === "completed" ? "finished" : run.status;
		const usage = formatUsage(run.usage);
		const text = [
			`Subagent ${run.id} ${label}.`,
			`Task: ${run.task.split("\n", 1)[0]?.slice(0, 140) ?? run.task}`,
			`Status: ${run.status}${usage ? ` · ${usage}` : ""}${run.error ? ` — ${run.error}` : ""}`,
			...formatCompactReportDigest(run),
			`Collect the result with subagent_status({ id: "${run.id}" }).`,
		].join("\n");
		try {
			await sendMessage(
				{
					customType: RESULT_MESSAGE_TYPE,
					content: text,
					display: true,
					details: { id: run.id, status: run.status, error: run.error },
				},
				{ deliverAs: "nextTurn", triggerTurn: false },
			);
		} catch (error) {
			// The session may be shutting down; state is still on disk.
			console.error(
				`[subagent] Failed to notify about ${run.id}: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	};

	const toSnapshotMetadata = (run: RunRecord): { role?: string; resumeOf?: string } => {
		const role = typeof run.role === "string" && run.role.trim() ? run.role.trim().toLowerCase() : undefined;
		const resumeOf = typeof run.resumeOf === "string" && run.resumeOf.trim() ? run.resumeOf.trim() : undefined;
		return {
			...(role ? { role } : {}),
			...(resumeOf ? { resumeOf } : {}),
		};
	};

	const owner: NotificationOwner = {
		claimRunForWait,
		claimPlanForWait(plan) {
			const runs = getRuns();
			for (const step of plan.steps) {
				for (const runId of step.runIds) {
					const run = runs.get(runId);
					if (run) claimRunForWait(run);
				}
			}
			for (const run of runs.values()) {
				if (run.planId === plan.id) claimRunForWait(run);
			}
		},
		releaseUnsettledClaim(run, stillHeldByWaiter) {
			if (isWaitComplete(run) || run.deliveryState !== "wait_claimed") return;
			if (!stillHeldByWaiter) run.deliveryState = "unconsumed";
		},
		releaseSettledClaimOnAbort(run, stillHeldByWaiter) {
			if (!isWaitComplete(run) || run.deliveryState !== "wait_claimed") return;
			if (!stillHeldByWaiter) {
				run.deliveryState = "unconsumed";
				void notifyCompletion(run);
			}
		},
		consumeSettledRun(run) {
			if (!isWaitComplete(run) || run.deliveryState === "consumed") return false;
			run.deliveryState = "consumed";
			return true;
		},
		resetWaitClaim(run) {
			if (run.deliveryState === "wait_claimed") run.deliveryState = "unconsumed";
		},
		notifyCompletion,
		notifyOperationalWarning(message) {
			const safe = sanitizeText(message).replace(/\s+/g, " ").trim().slice(0, 240);
			if (!safe || operationalWarningKeys.has(safe) || operationalWarningKeys.size >= 16) return;
			operationalWarningKeys.add(safe);
			try {
				getSessionContext()?.ui?.notify?.(safe, "warning");
			} catch {
				// A soft warning must never stop otherwise authorized work.
			}
		},
		clearOperationalWarnings() {
			operationalWarningKeys.clear();
		},
		setAgentBusy(busy) {
			agentBusy = busy;
		},
		async flushPendingNotifications() {
			if (isShuttingDown() || pendingNotificationIds.size === 0) return;
			const ids = [...pendingNotificationIds];
			for (const id of ids) {
				if (isShuttingDown() || agentBusy) break;
				pendingNotificationIds.delete(id);
				const run = getRuns().get(id);
				if (!run || (run.deliveryState ?? "unconsumed") !== "unconsumed") continue;
				await notifyCompletion(run);
			}
		},
		clearPendingNotifications() {
			pendingNotificationIds.clear();
		},
		publishRunStarted(run) {
			const startedAt = run.startedAt ?? run.createdAt;
			publishOrchestrationEvent(pi, ORCHESTRATION_EVENTS.runStarted, {
				runId: run.id,
				status: run.status === "running" ? "running" : "queued",
				...(run.cwd ? { cwd: run.cwd } : {}),
				...(run.resumeOf ? { resumeOf: run.resumeOf } : {}),
				...(run.planId ? { planId: run.planId } : {}),
				...(run.stepId ? { stepId: run.stepId } : {}),
				...(run.role ? { role: run.role } : {}),
				...(run.provider ? { provider: run.provider } : {}),
				...(run.model ? { model: run.model } : {}),
				...(run.reviewChangeKey ? { reviewChangeKey: run.reviewChangeKey } : {}),
				...(startedAt !== undefined ? { startedAt } : {}),
				at: run.createdAt ?? Date.now(),
			});
		},
		publishRunsSnapshot() {
			// `interrupted` is deliberately NOT live here. In-process its settlement
			// event already released the park, and a reloaded parent that treated it
			// as live would park with no wake left: the interrupt marker does not
			// publish again. The run keeps its watcher and can still finalize later;
			// that is a normal `run-settled`, not a reason to wait for this one.
			const allRuns = [...getRuns().values()];
			const live = allRuns
				.filter((run) => run.status === "queued" || run.status === "running")
				.map((run) => ({
					runId: run.id,
					status: run.status as "queued" | "running",
					...(run.cwd ? { cwd: run.cwd } : {}),
					...toSnapshotMetadata(run),
				}));
			const knownRuns = allRuns.map((run) => ({
				runId: run.id,
				...toSnapshotMetadata(run),
			}));
			publishOrchestrationEvent(pi, ORCHESTRATION_EVENTS.runsSnapshot, {
				runs: live,
				...(knownRuns.length > 0 ? { knownRuns } : {}),
				at: Date.now(),
			});
		},
		publishRunSettled(run) {
			if (announcedRuns.has(run.id)) return false;
			const status =
				run.status === "completed" || run.status === "failed" || run.status === "cancelled" || run.status === "interrupted"
					? run.status
					: null;
			if (!status) return false;
			announcedRuns.add(run.id);
			let wakeClaimed = false;
			const startedAt = run.startedAt ?? run.createdAt;
			const normalizedStatus: "ok" | "blocked" | "failed" | undefined =
				run.report?.status === "ok" || run.report?.status === "blocked" || run.report?.status === "failed"
					? run.report.status
					: undefined;
			const parsedReport = normalizedStatus
				? {
						status: normalizedStatus,
						...(run.report?.summary ? { summary: run.report.summary } : {}),
						...(run.report?.unresolved ? { unresolved: run.report.unresolved } : {}),
						...(Array.isArray(run.report?.findings) ? { findings: run.report.findings } : {}),
						...(typeof run.report?.revision === "string" ? { revision: run.report.revision } : {}),
					}
				: undefined;
			publishOrchestrationEvent(pi, ORCHESTRATION_EVENTS.runSettled, {
				runId: run.id,
				status,
				...(run.cwd ? { cwd: run.cwd } : {}),
				...(run.planId ? { planId: run.planId } : {}),
				...(run.stepId ? { stepId: run.stepId } : {}),
				...(run.role ? { role: run.role } : {}),
				...(run.provider ? { provider: run.provider } : {}),
				...(run.model ? { model: run.model } : {}),
				...(startedAt !== undefined ? { startedAt } : {}),
				...(run.activitySummary ? { activitySummary: run.activitySummary } : {}),
				...(run.error ? { error: run.error } : {}),
				...(parsedReport ? { report: parsedReport } : {}),
				finishedAt: run.finishedAt ?? Date.now(),
				claimWake: () => {
					wakeClaimed = true;
				},
			} satisfies RunSettledPayload);
			return wakeClaimed;
		},
		publishPlanSettled(plan) {
			if (plan.status === "running" || announcedPlans.has(plan.id)) return;
			announcedPlans.add(plan.id);
			publishOrchestrationEvent(pi, ORCHESTRATION_EVENTS.planSettled, {
				planId: plan.id,
				status: plan.status === "completed" || plan.status === "failed" ? plan.status : "cancelled",
				...(plan.reason ? { reason: plan.reason } : {}),
				finishedAt: plan.finishedAt ?? Date.now(),
			} satisfies PlanSettledPayload);
		},
		resetRunAnnouncement(runId) {
			announcedRuns.delete(runId);
		},
	};
	return owner;
}
