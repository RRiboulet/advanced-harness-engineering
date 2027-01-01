// Run terminal settlement, report publication and failure settlement.
//
// Owns the finalisation sequence around the lifecycle service: capture usage,
// stamp terminal fields, publish the report artifact, settle through the
// lifecycle owner, persist, announce, notify waiters, refresh the widget and
// hand failures to the recovery owner. It never writes run status directly.

import * as path from "node:path";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, truncateHead, type ExtensionAPI } from "@earendil-works/pi-coding-agent";

import type { RunRecord, ChildResult } from "../domain/run.ts";
import { sanitizeRunText, truncateToolText } from "../domain/run-text.ts";
import type { RunLifecycleService } from "../lifecycle.ts";
import type { NotificationOwner } from "../notifications.ts";
import type { ChildReportValidation, ReportHead, RunReport } from "../report.ts";
import {
	REPORT_FILE_NAME,
	buildRunReport,
	readReportHead,
	resolveChildReport,
	writeReportArtifact,
} from "../report.ts";
import type { RunFailureMetadata } from "../recovery.ts";
import { isCompleteUsage } from "../usage.ts";
import type { WaiterOwner } from "../waiters.ts";

export interface RunSettlementOptions {
	pi: ExtensionAPI;
	lifecycle: RunLifecycleService;
	notifications: NotificationOwner;
	waiters: WaiterOwner;
	persist(): Promise<void>;
	refreshStatusWidget(): void;
	captureRunUsage(run: RunRecord): Promise<void>;
	advancePlanForRun(run: RunRecord): Promise<unknown>;
	handleRunFailureRecovery(run: RunRecord, failure?: RunFailureMetadata): Promise<unknown>;
	drainQueue(): Promise<void>;
}

export interface RunSettlement {
	publishRunReport(run: RunRecord, text: string, parsed: ChildReportValidation): Promise<RunReport>;
	finalizeRun(run: RunRecord, result: ChildResult): Promise<void>;
	markRunFailed(run: RunRecord, message: string, failure?: RunFailureMetadata): Promise<void>;
	unusableResultMessage(run: RunRecord, detail: string | undefined, options?: { pane?: boolean }): string;
}

export function createRunSettlement(options: RunSettlementOptions): RunSettlement {
	const { pi, lifecycle, notifications, waiters, persist, refreshStatusWidget, captureRunUsage } = options;

	const recordSubagentUsage = (run: RunRecord): void => {
		const usage = run.usage;
		if (!isCompleteUsage(usage)) return;
		if (typeof pi.appendUsage !== "function") return;
		try {
			pi.appendUsage({
				kind: "subagent",
				provider: run.provider,
				model: run.model,
				usage: {
					input: usage.input,
					output: usage.output,
					cacheRead: usage.cacheRead,
					cacheWrite: usage.cacheWrite,
					totalTokens: usage.totalTokens,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: usage.cost },
				},
				note: run.role ? `${run.role} (${run.id})` : run.id,
			});
		} catch (error) {
			// Usage accounting must never block run settlement, but degradation stays visible.
			notifications.notifyOperationalWarning(
				`Subagent usage accounting degraded: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	};

	const settleRun = async (run: RunRecord): Promise<void> => {
		// Callers capture usage exactly once before the terminal transition so a
		// failed or completed child never reports none, and the snapshots are
		// reconciled once before publication.
		recordSubagentUsage(run);
		await persist();
		const wakeClaimed = notifications.publishRunSettled(run);
		await notifications.notifyCompletion(run, { wakeClaimed });
		refreshStatusWidget();
	};

	const publishRunReport = async (
		run: RunRecord,
		text: string,
		parsed: ChildReportValidation,
	): Promise<RunReport> => {
		const artifactPath = path.join(run.runDir, REPORT_FILE_NAME);
		try {
			await writeReportArtifact(artifactPath, text);
			const head = await readReportHead(artifactPath);
			return buildRunReport({ artifactPath, head, parsed });
		} catch (error) {
			// The in-memory text is the only copy left, so keep a bounded head of it
			// and make the broken pointer visible instead of failing the settlement.
			const bounded = truncateHead(text, { maxBytes: DEFAULT_MAX_BYTES, maxLines: DEFAULT_MAX_LINES });
			const head: ReportHead = { head: bounded.content, bytes: 0, truncated: bounded.truncated };
			return buildRunReport({
				artifactPath,
				head,
				parsed,
				degradation: `the report artifact could not be written: ${error instanceof Error ? error.message : String(error)}`,
			});
		}
	};

	const finalizeRun = async (run: RunRecord, result: ChildResult): Promise<void> => {
		if (lifecycle.isSettled(run)) return;
		run.finishedAt = result.finishedAt || Date.now();
		// The run is over one way or another, so an outstanding Escape is no longer
		// news; leaving it would make subagent_status report a pending interrupt on
		// a finished run.
		run.interruptRequestedAt = undefined;
		// The child reports the path it actually opened. Keep the one we already
		// recorded when it does not: a result without sessionFile must not erase
		// the pointer subagent_resume depends on.
		run.sessionFile = result.sessionFile ?? run.sessionFile;
		run.provider = result.provider ?? run.provider;
		run.model = result.model ?? run.model;
		run.thinking = result.thinking ?? run.thinking;
		if (result.activitySummary) run.activitySummary = result.activitySummary;
		let output = sanitizeRunText(result.output).trim();
		if (result.status === "failed" && result.error?.trim()) {
			const safeError = sanitizeRunText(result.error.trim());
			output += `${output ? "\n\n" : ""}Error: ${safeError}`;
			run.error = safeError;
		}
		const reportText = output || "(no text output)";
		run.output = truncateToolText(reportText);
		await captureRunUsage(run);
		// The artifact holds everything, including what `output` is about to lose to
		// the display cap; the record keeps only a bounded head and the pointer.
		run.report = await publishRunReport(
			run,
			reportText,
			resolveChildReport(result.report, sanitizeRunText(result.output)),
		);
		if (lifecycle.isSettled(run)) return;
		if (!lifecycle.settle(run, result.status === "completed" ? "completed" : "failed")) return;
		await settleRun(run);
		waiters.notifyRunWaiters(run);
		if (run.status === "failed") {
			await options.handleRunFailureRecovery(run, result.failure);
		} else {
			await options.advancePlanForRun(run);
		}
		void options.drainQueue();
	};

	const markRunFailed = async (
		run: RunRecord,
		message: string,
		failure?: RunFailureMetadata,
	): Promise<void> => {
		if (lifecycle.isSettled(run)) return;
		// Capture usage (and discover sessionFile) before flipping to "failed", so a
		// persisted/observable "failed" run never lacks usage or its transcript
		// pointer. persist() runs once, inside settleRun, after capture.
		await captureRunUsage(run);
		const safeMessage = sanitizeRunText(message);
		// Cancellation (or another terminal transition) can win during usage
		// capture; a rejected failure transition must stop all stale settlement.
		if (!lifecycle.fail(run)) return;
		run.interruptRequestedAt = undefined;
		run.error = safeMessage;
		run.finishedAt = Date.now();
		// A run that failed before its child reported still leaves a readable
		// artifact: the failure text is its complete final report, and the plain
		// text is marked as degraded rather than pretending an envelope existed.
		run.report = await publishRunReport(run, safeMessage, resolveChildReport(undefined, ""));
		if (failure) run.failure = failure;
		await settleRun(run);
		waiters.notifyRunWaiters(run);
		await options.handleRunFailureRecovery(run, failure);
	};

	const unusableResultMessage = (
		run: RunRecord,
		detail: string | undefined,
		messageOptions: { pane?: boolean } = {},
	): string => {
		const lines = [`The child's result file at ${run.resultPath} is unusable: ${detail ?? "unknown reason"}.`];
		if (messageOptions.pane && run.pane) lines.push(`Last pane output:\n${run.pane}`);
		lines.push(
			`The run was failed rather than watched forever. Read that file to recover whatever the child wrote` +
				(run.sessionFile ? `, or resume its transcript (${run.sessionFile}) with subagent_resume.` : "."),
		);
		return lines.join("\n\n");
	};

	return { publishRunReport, finalizeRun, markRunFailed, unusableResultMessage };
}
