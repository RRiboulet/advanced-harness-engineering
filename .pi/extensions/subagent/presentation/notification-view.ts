// Read-only completion/review notification content builder.
//
// The runtime notification owner owns delivery claims, dedup and side effects;
// this presentation module owns the rendered text and stored entry data. It
// preserves legacy content when adaptive progress is off and adds bounded,
// redacted progress/recovery context only under exact PI_HARNESS_ADAPTIVE=1.

import { reviewChangeKey, wrapDisplayLines } from "../../orchestrator/events.ts";
import type { RunRecord } from "../domain/run.ts";
import { formatUsage } from "../usage.ts";
import { humanProgressForRun, isAdaptiveHumanProgressEnabled, redactDisplayText } from "./human-progress.ts";
import { boundDisplayText } from "./redaction.ts";
import { formatRecoveryNotificationLines, recoveryMessageForRun } from "./recovery-message.ts";

export interface NotificationViewOptions {
	reportSummaryDigestChars: number;
	/** Optional terminal width; rendered notification lines are wrapped to fit. */
	width?: number;
}

export interface ReviewNotificationView {
	text: string;
	data: Record<string, unknown>;
}

export interface ResultNotificationView {
	content: string;
	details: Record<string, unknown>;
}

export interface NotificationView {
	formatReviewNotification(run: RunRecord): ReviewNotificationView;
	formatResultNotification(run: RunRecord): ResultNotificationView;
}

function sanitizeAdaptiveValue(value: unknown): unknown {
	if (typeof value === "string") return redactDisplayText(value).replace(/\x1b\[[0-9;]*m/g, "");
	if (Array.isArray(value)) return value.map(sanitizeAdaptiveValue);
	if (value && typeof value === "object") {
		const out: Record<string, unknown> = {};
		for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
			out[redactDisplayText(key).replace(/\x1b\[[0-9;]*m/g, "")] = sanitizeAdaptiveValue(entry);
		}
		return out;
	}
	return value;
}

export function createNotificationView(options: NotificationViewOptions): NotificationView {
	const reportSummaryDigestChars = Math.max(1, Math.trunc(options.reportSummaryDigestChars));
	const viewWidth =
		typeof options.width === "number" && Number.isFinite(options.width) ? Math.max(8, Math.trunc(options.width)) : undefined;
	const fit = (text: string): string => (viewWidth ? wrapDisplayLines(text.split("\n"), viewWidth).join("\n") : text);

	const formatCompactReportDigest = (run: RunRecord, adaptive = false): string[] => {
		const lines: string[] = [];
		if (run.report?.status) {
			const summary = run.report.summary?.trim();
			const normalized = (adaptive && summary ? redactDisplayText(summary) : summary)?.replace(/\s+/g, " ");
			const digest =
				normalized && normalized.length > reportSummaryDigestChars
					? `${normalized.slice(0, reportSummaryDigestChars - 1)}…`
					: normalized;
			lines.push(`Report: ${run.report.status}${digest ? ` — ${digest}` : ""}`);
		}
		if (run.report?.artifactPath) {
			lines.push(`Report file: ${adaptive ? redactDisplayText(run.report.artifactPath) : run.report.artifactPath}`);
		}
		return lines;
	};

	const adaptiveSettlementLabel = (run: RunRecord): string =>
		humanProgressForRun(run, { now: run.finishedAt ?? Date.now() }).label;

	const adaptiveContextLine = (run: RunRecord): string | undefined => {
		const parts: string[] = [];
		if (run.planId) parts.push(`plan ${run.planId}${run.stepId ? ` step ${run.stepId}` : ""}`);
		if (run.resumeOf) parts.push(`resumed from ${run.resumeOf}`);
		if (run.attempt && run.attempt > 1) parts.push(`attempt ${run.attempt}`);
		if (parts.length === 0) return undefined;
		return `Context: ${boundDisplayText(redactDisplayText(parts.join(" · ")), 240)}`;
	};

	const adaptiveRecoveryLines = (run: RunRecord): string[] => {
		const recovery = recoveryMessageForRun(run);
		return recovery ? formatRecoveryNotificationLines(recovery, { width: viewWidth }) : [];
	};

	const reviewLabels = (run: RunRecord, adaptive: boolean): {
		label: string;
		taskLine: string;
		errorText: string | undefined;
		summaryText: string | undefined;
		usage: string | undefined;
	} => {
		const label = adaptive ? adaptiveSettlementLabel(run) : run.status === "completed" ? "finished" : run.status;
		const usage = formatUsage(run.usage);
		const rawTaskLine = run.task.split("\n", 1)[0]?.slice(0, 140) ?? run.task;
		const taskLine = adaptive ? boundDisplayText(rawTaskLine, 140) : rawTaskLine;
		const errorText = adaptive && run.error ? boundDisplayText(run.error, 240) : run.error;
		const summaryText = adaptive && run.report?.summary ? redactDisplayText(run.report.summary) : run.report?.summary;
		return { label, taskLine, errorText, summaryText, usage };
	};

	return {
		formatReviewNotification(run: RunRecord): ReviewNotificationView {
			const adaptive = isAdaptiveHumanProgressEnabled();
			const { label, taskLine, errorText, summaryText, usage } = reviewLabels(run, adaptive);
			const text = [
				`Review ${run.id} ${label}.`,
				`Task: ${taskLine}`,
				...(adaptive ? (adaptiveContextLine(run) ? [adaptiveContextLine(run)!] : []) : []),
				`Status: ${adaptive ? label : run.status}${usage ? ` · ${usage}` : ""}${errorText ? ` — ${errorText}` : ""}`,
				...(adaptive ? adaptiveRecoveryLines(run) : []),
				...formatCompactReportDigest(run, adaptive),
			].join("\n");
			const fittedText = fit(text);
			const data: Record<string, unknown> = {
				id: run.id,
				status: run.status,
				task: taskLine,
				...(usage ? { usage } : {}),
				...(errorText ? { error: errorText } : {}),
				...(run.report?.status ? { reportStatus: run.report.status } : {}),
				...(summaryText ? { summary: summaryText } : {}),
				...(run.report?.artifactPath
					? { reportPath: adaptive ? redactDisplayText(run.report.artifactPath) : run.report.artifactPath }
					: {}),
				...(run.report
					? {
							findings: Array.isArray(run.report.findings)
								? adaptive
									? sanitizeAdaptiveValue(run.report.findings)
									: run.report.findings
								: [],
						}
					: {}),
				...(typeof run.report?.revision === "string"
					? { revision: adaptive ? redactDisplayText(run.report.revision) : run.report.revision }
					: {}),
				...(run.report?.unresolved
					? { unresolved: adaptive ? sanitizeAdaptiveValue(run.report.unresolved) : run.report.unresolved }
					: {}),
				...(run.reviewChangeKey
					? { changeKey: run.reviewChangeKey }
					: run.cwd
						? { changeKey: reviewChangeKey(run.cwd) }
						: {}),
				content: fittedText,
			};
			return { text: fittedText, data };
		},

		formatResultNotification(run: RunRecord): ResultNotificationView {
			const adaptive = isAdaptiveHumanProgressEnabled();
			const { label, taskLine, errorText, usage } = reviewLabels(run, adaptive);
			const content = [
				`Subagent ${run.id} ${label}.`,
				`Task: ${taskLine}`,
				...(adaptive ? (adaptiveContextLine(run) ? [adaptiveContextLine(run)!] : []) : []),
				`Status: ${adaptive ? label : run.status}${usage ? ` · ${usage}` : ""}${errorText ? ` — ${errorText}` : ""}`,
				...(adaptive ? adaptiveRecoveryLines(run) : []),
				...formatCompactReportDigest(run, adaptive),
				`Collect the result with subagent_status({ id: "${run.id}" }).`,
			].join("\n");
			const fittedContent = fit(content);
			return {
				content: fittedContent,
				details: { id: run.id, status: run.status, error: errorText },
			};
		},
	};
}
