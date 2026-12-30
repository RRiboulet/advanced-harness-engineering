// Read-only presentation views for runs, plans and list rows.
//
// Everything here transforms immutable snapshots into display strings or list
// projections. It performs no I/O, reads no configuration and mutates nothing:
// plan usage is synchronized by the runtime before these views are called.

import {
	DEFAULT_MAX_BYTES,
	DEFAULT_MAX_LINES,
	truncateTail,
} from "@earendil-works/pi-coding-agent";

import type { RunActivity, RunRecord } from "../domain/run.ts";
import type { ListRow } from "../listview.ts";
import { runHeadline } from "../listview.ts";
import type { PlanRecord } from "../plan.ts";
import { holdsChild, isAdaptiveHumanProgressEnabled, showsPane } from "../status.ts";
import { formatUsage } from "../usage.ts";
import { humanProgressForRun } from "./human-progress.ts";
import { redactDisplayText } from "./redaction.ts";
import { formatRecoveryDetailLines } from "./recovery-message.ts";

const FALLBACK_TAIL_LINES = 12;
const FALLBACK_TAIL_BYTES = 1_200;
export const REPORT_SUMMARY_DIGEST_CHARS = 500;
const DIGEST_LIST_MAX_ITEMS = 8;

function safeText(text: string): string {
	return isAdaptiveHumanProgressEnabled() ? redactDisplayText(text) : text;
}

export function formatDuration(startedAt: number | undefined, finishedAt = Date.now()): string | undefined {
	if (startedAt === undefined) return undefined;
	const seconds = Math.max(0, Math.round((finishedAt - startedAt) / 1000));
	if (seconds < 60) return `${seconds}s`;
	const minutes = Math.floor(seconds / 60);
	return `${minutes}m ${seconds % 60}s`;
}

export function formatActivity(activity: RunActivity | undefined): string | undefined {
	if (!activity) return undefined;
	const parts = [safeText(activity.phase)];
	if (activity.scope) parts.push(safeText(activity.scope));
	if (activity.toolName) parts.push(`(${safeText(activity.toolName)})`);
	return parts.join(" ");
}

/**
 * The list view's projection of a run: id, status, elapsed, usage.
 *
 * Durations and usage are formatted HERE rather than in listview.ts, which stays
 * structural so the budget policy can be tested without a run record.
 */
export function listRow(run: RunRecord): ListRow {
	const durationText = formatDuration(run.startedAt, run.finishedAt);
	const usageText = formatUsage(run.usage);
	const note = interruptedAttachNote(run) ?? errorNote(run);
	return {
		id: run.id,
		status: run.status,
		...(durationText === undefined ? {} : { durationText }),
		...(usageText === undefined ? {} : { usageText }),
		createdAt: run.createdAt,
		...(run.finishedAt === undefined ? {} : { finishedAt: run.finishedAt }),
		detailWorthy: showsPane(run.status),
		...(note === undefined ? {} : { note }),
	};
}

/** An interrupted run's route to the child that is still alive, or nothing. */
function interruptedAttachNote(run: RunRecord): string | undefined {
	// Its pane is still the only view of that child, so the block would say the
	// same thing; this is only here for when an interrupted run loses the budget.
	return run.status === "interrupted" ? `attach: ${run.attachCommand}` : undefined;
}

/** A message's first line, clipped to `max` characters, or nothing. */
function oneLineNote(text: string | undefined, max = 60): string | undefined {
	const source = text === undefined ? undefined : safeText(text);
	const detail = source?.split("\n", 1)[0]?.trim();
	if (!detail) return undefined;
	return detail.length <= max ? detail : `${detail.slice(0, max - 1)}…`;
}

/** A failure reason, clipped to the first line, or nothing. */
function errorNote(run: RunRecord): string | undefined {
	const detail = oneLineNote(run.error);
	return detail === undefined ? undefined : `! ${detail}`;
}

/** How many steps a plan has in each of a few coarse buckets. */
function planProgress(plan: PlanRecord): string {
	const total = plan.steps.length;
	const done = plan.steps.filter((step) => step.status === "completed").length;
	const failed = plan.steps.filter((step) => step.status === "failed").length;
	const cancelled = plan.steps.filter((step) => step.status === "cancelled").length;
	const running = plan.steps.filter((step) => step.status === "running").length;
	const parts = [`${done}/${total} step(s) done`];
	if (running > 0) parts.push(`${running} running`);
	if (failed > 0) parts.push(`${failed} failed`);
	if (cancelled > 0) parts.push(`${cancelled} cancelled`);
	return parts.join(" · ");
}

/**
 * The list view's projection of a PLAN — one row, whatever its step count.
 *
 * A plan is one piece of work, so it is one row: a ten-step plan must not spend
 * the list's detail budget ten times (R25). Its step runs are not listed
 * separately either — the plan block names every step's latest run id, so no run
 * becomes unreachable, and `subagent_status({ id })` still takes any of them.
 *
 * The note is what a one-line row has to carry: progress while the plan runs,
 * and the REASON once it is over (a stop reason otherwise reaches nobody — the
 * error is on a run and the reason on the plan).
 */
export function planListRow(plan: PlanRecord, _runs?: ReadonlyMap<string, RunRecord>): ListRow {
	const durationText = formatDuration(plan.createdAt, plan.finishedAt);
	const usageText = formatUsage(plan.usage);
	const note = plan.status === "running" ? planProgress(plan) : safeText(plan.reason ?? planProgress(plan));
	const firstLine = oneLineNote(note, 100);
	return {
		id: plan.id,
		label: "plan",
		status: plan.status,
		...(durationText === undefined ? {} : { durationText }),
		...(usageText === undefined ? {} : { usageText }),
		createdAt: plan.createdAt,
		...(plan.finishedAt === undefined ? {} : { finishedAt: plan.finishedAt }),
		// A running plan competes with the live runs for the same budget slots;
		// a finished one is a one-liner unless nothing better is on offer.
		detailWorthy: plan.status === "running",
		...(firstLine ? { note: firstLine } : {}),
	};
}

/**
 * The plan in full: every step, its latest run and why it stopped.
 *
 * One block for the whole plan, which is what the detail budget buys: the steps
 * are lines, not rows, so a ten-step plan costs one slot. Each step carries its
 * own error, because a failure reason that lives only on the abandoned run is a
 * reason nobody reads. `runs` is optional and only sharpens a RUNNING step: a
 * queued or interrupted child is a different thing from a working one, and the
 * step's own status cannot say which it is.
 */
export function planSummary(plan: PlanRecord, runs?: ReadonlyMap<string, RunRecord>): string {
	const duration = formatDuration(plan.createdAt, plan.finishedAt);
	const planUsage = formatUsage(plan.usage);
	const lines = [
		`plan ${plan.id}  ${plan.status}${duration ? ` · ${duration}` : ""}`,
		`  policy: ${safeText(plan.policy)} · ${planProgress(plan)}`,
		...(planUsage ? [`  plan usage: ${planUsage}`] : []),
	];
	if (plan.reason) lines.push(`  reason: ${safeText(plan.reason)}`);
	for (const [index, step] of plan.steps.entries()) {
		const runId = step.runIds.at(-1);
		const attempt = step.attempts > 1 ? ` · attempt ${step.attempts}/${step.retries + 1}` : "";
		const waits = step.status === "pending" && step.dependsOn.length > 0 ? ` (waits for ${step.dependsOn.join(", ")})` : "";
		const run = runId ? runs?.get(runId) : undefined;
		const runState = step.status === "running" && run && run.status !== "running" ? ` · run ${run.status}` : "";
		const error = oneLineNote(step.error, 120);
		const taskUsage = formatUsage(step.usage);
		lines.push(
			`  ${index + 1}. ${step.id}  ${step.status}${waits}  ${runId ?? "—"}${attempt}${runState}${taskUsage ? ` · task usage: ${taskUsage}` : ""}${error ? ` — ${error}` : ""}`,
		);
		for (const [attemptIndex, attemptRunId] of step.runIds.entries()) {
			const attemptRun = runs?.get(attemptRunId);
			const attemptNumber = attemptRun?.attempt ?? attemptIndex + 1;
			const attemptUsage = formatUsage(attemptRun?.usage);
			lines.push(
				`    attempt ${attemptNumber} ${attemptRunId} ${attemptRun?.status ?? "unknown"}${attemptUsage ? ` · ${attemptUsage}` : ""}`,
			);
		}
	}
	return lines.join("\n");
}

function formatDigestList(items: readonly string[] | undefined, maxItems = DIGEST_LIST_MAX_ITEMS): string | undefined {
	if (!items || items.length === 0) return undefined;
	const shown = items
		.slice(0, maxItems)
		.map((item) => safeText(item).replace(/\s+/g, " ").trim())
		.filter((item) => item.length > 0)
		.map((item) => (item.length <= 120 ? item : `${item.slice(0, 119)}…`));
	if (shown.length === 0) return undefined;
	const extra = items.length > maxItems ? ` (+${items.length - maxItems} more)` : "";
	return `${shown.join(", ")}${extra}`;
}

function formatActivitySummaryLine(summary: NonNullable<RunRecord["activitySummary"]> | undefined): string | undefined {
	if (!summary) return undefined;
	const parts: string[] = [];
	if (summary.editedFiles.length > 0) {
		const maxFiles = 5;
		const files = summary.editedFiles
			.slice(0, maxFiles)
			.map((entry) => `${safeText(entry.path)} (${entry.changedLines}L)`);
		const extra = summary.editedFiles.length > maxFiles ? ` (+${summary.editedFiles.length - maxFiles} more)` : "";
		parts.push(`edited ${files.join(", ")}${extra}`);
	}
	if (summary.passedCommands.length > 0) {
		const maxCommands = 3;
		const commands = summary.passedCommands
			.slice(-maxCommands)
			.map((entry) => oneLineNote(entry.command, 60) ?? entry.command);
		const extra =
			summary.passedCommands.length > maxCommands
				? ` (+${summary.passedCommands.length - maxCommands} earlier)`
				: "";
		parts.push(`passed ${commands.join("; ")}${extra}`);
	}
	return parts.length > 0 ? parts.join(" · ") : undefined;
}

function formatFallbackOutputTail(raw: string): {
	content: string;
	truncated: boolean;
	outputLines: number;
	totalLines: number;
} {
	const trimmed = safeText(raw).trim();
	if (!trimmed) return { content: "", truncated: false, outputLines: 0, totalLines: 0 };
	const tail = truncateTail(trimmed, { maxLines: FALLBACK_TAIL_LINES, maxBytes: FALLBACK_TAIL_BYTES });
	return {
		content: tail.content,
		truncated: tail.truncated,
		outputLines: tail.outputLines,
		totalLines: tail.totalLines,
	};
}

export function runSummary(run: RunRecord, options: { pane?: boolean; output?: boolean } = {}): string {
	const adaptive = isAdaptiveHumanProgressEnabled();
	const duration = formatDuration(run.startedAt, run.finishedAt);
	const usage = formatUsage(run.usage);
	// Activity describes what the child is doing right now. An interrupted run is
	// terminal for waiting but its child is alive at its prompt, so it still has a
	// live phase worth reporting. A queued run never has one (nothing has started),
	// so this is false for it as well.
	const activity = holdsChild(run.status) ? formatActivity(run.activity) : undefined;
	const progress = adaptive ? humanProgressForRun(run) : undefined;
	const lines = [
		// The same headline the list view uses for a run without a detail block,
		// shared so the two cannot drift apart (see runHeadline).
		runHeadline({ id: run.id, status: run.status, ...(duration === undefined ? {} : { durationText: duration }), ...(usage === undefined ? {} : { usageText: usage }) }),
		...(progress ? [`  progress: ${progress.headline}`] : []),
		...(progress?.recovery ? formatRecoveryDetailLines(progress.recovery).map((line) => `  ${line}`) : []),
		`  task: ${safeText(run.task).split("\n", 1)[0]?.slice(0, 100) ?? safeText(run.task)}`,
		...(run.role ? [`  role: ${safeText(run.role)}`] : []),
		`  model: ${safeText(`${run.provider}/${run.model} (${run.thinking})`)}`,
		...(adaptive && !usage ? ["  usage: unknown"] : []),
	];
	if (activity) lines.push(`  activity: ${activity}`);
	const activitySummaryLine = formatActivitySummaryLine(run.activitySummary);
	if (activitySummaryLine) lines.push(`  activity summary: ${activitySummaryLine}`);
	lines.push(`  attach: ${safeText(run.attachCommand)}`);
	if (run.sessionFile) lines.push(`  child session: ${safeText(run.sessionFile)}`);
	if (run.report) {
		// The pointer first: it is what a consumer follows for the complete text.
		// The bounded head already lives in the record; this line only says where
		// the rest is and whether the reader had to degrade.
		lines.push(
			`  report: ${safeText(run.report.artifactPath)} (${run.report.artifactBytes} bytes${run.report.truncated ? ", bounded copy in this record" : ""})`,
		);
		if (run.report.degradation) lines.push(`  report degraded: ${safeText(run.report.degradation)}`);
		if (run.report.status) {
			const normalizedSummary = run.report.summary ? safeText(run.report.summary).trim().replace(/\s+/g, " ") : undefined;
			const summaryDigest =
				normalizedSummary && normalizedSummary.length > REPORT_SUMMARY_DIGEST_CHARS
					? `${normalizedSummary.slice(0, REPORT_SUMMARY_DIGEST_CHARS - 1)}…`
					: normalizedSummary;
			lines.push(`  reported: ${run.report.status}${summaryDigest ? ` — ${summaryDigest}` : ""}`);
			const filesDigest = formatDigestList(run.report.files);
			if (filesDigest) lines.push(`  report files: ${filesDigest}`);
			const commandsDigest = formatDigestList(run.report.commands);
			if (commandsDigest) lines.push(`  report commands: ${commandsDigest}`);
			const unresolvedDigest = formatDigestList(run.report.unresolved);
			if (unresolvedDigest) lines.push(`  report unresolved: ${unresolvedDigest}`);
		}
		if (run.report.skew) {
			lines.push(`  report protocol: writer ${run.report.skew.writer}, reader ${run.report.skew.reader}`);
		}
	}
	if (run.status === "interrupted") {
		// The child can be driven again after an interrupt, so "idle at its prompt"
		// is a claim about now, not about the run: read it off the live activity
		// phase rather than off the status, which stays interrupted either way.
		const workingAgain = run.activity?.phase === "active";
		lines.push(
			`  interrupt: turn aborted${run.interruptedAt ? ` at ${new Date(run.interruptedAt).toISOString()}` : ""}` +
				`${(run.interrupts ?? 0) > 1 ? ` (${run.interrupts} so far)` : ""}. ` +
				(workingAgain
					? `The child has been driven again and is working; interrupt it again or let it finish.`
					: `The child is idle at its prompt with its transcript intact: attach to steer it, or cancel it to release its slot.`),
		);
	} else if (run.interruptRequestedAt) {
		lines.push(
			`  interrupt: Escape sent at ${new Date(run.interruptRequestedAt).toISOString()}, not confirmed yet. ` +
				`The child may have been idle already; subagent_status will show it once the turn aborts.`,
		);
	}
	if (run.mode && run.mode !== "standalone") lines.push(`  handoff: ${run.mode}`);
	if (run.resumeOf) lines.push(`  resumed from: ${run.resumeOf}`);
	if (run.attempt && run.attempt > 1) lines.push(`  attempt: ${run.attempt}`);
	if (options.pane && run.pane) lines.push("", safeText(run.pane));
	let displayedOutput: string | undefined;
	if (options.output && run.output) {
		const safeOutput = safeText(run.output);
		lines.push("", safeOutput);
		displayedOutput = safeOutput;
	} else if (!holdsChild(run.status) && !run.report?.status) {
		const fallbackSource =
			run.output ?? (run.report?.head && run.report.head !== run.error ? run.report.head : undefined);
		if (fallbackSource) {
			const tail = formatFallbackOutputTail(fallbackSource);
			if (tail.content) {
				if (tail.truncated) {
					const pointer = run.report?.artifactPath ? " or read report.md" : "";
					lines.push(
						"",
						`output tail (${tail.outputLines} line(s) of ${tail.totalLines}; pass includeOutput: true${pointer} for full output):`,
						tail.content,
					);
				} else {
					lines.push("", tail.content);
				}
				displayedOutput = tail.content;
			}
		}
	}
	const safeError = run.error ? safeText(run.error) : undefined;
	if (safeError && !(displayedOutput && displayedOutput.includes(safeError))) lines.push("", `Error: ${safeError}`);
	return lines.join("\n");
}
