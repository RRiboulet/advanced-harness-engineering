// Opt-in human progress and expandable technical diagnostics (Wave 2 R8).
//
// The default interface stays unchanged unless PI_HARNESS_ADAPTIVE=1. When
// opted in, runs read as plain-language progress first while worker policy,
// roles, commands, usage and bounded errors remain one step away through native
// Pi detail surfaces (widget row click / inspector `d`). Everything displayed
// here is redacted and bounded; unavailable metrics say `unknown`, never 0.

import type { RunRecord } from "../domain/run.ts";
import {
	formatElapsedDuration,
	humanStatusLabel,
	isAdaptiveHumanProgressEnabled,
	type StatusSnapshot,
	type SubagentStatusKind,
} from "../status.ts";
import { projectProvenance, type Provenance } from "./provenance.ts";
import { boundDisplayText, redactDisplayText } from "./redaction.ts";
import {
	formatRecoveryDetailLines,
	recoveryMessageForRun,
	type RecoveryMessage,
} from "./recovery-message.ts";

export { isAdaptiveHumanProgressEnabled } from "../status.ts";
export { redactDisplayText } from "./redaction.ts";

export const MAX_HUMAN_PROGRESS_DETAIL_LINES = 10;
export const MAX_HUMAN_PROGRESS_DETAIL_CHARS = 240;
export const MAX_HUMAN_PROGRESS_HEADLINE_CHARS = 160;

export interface HumanProgressOptions {
	now?: number;
	kind?: SubagentStatusKind;
	snapshot?: StatusSnapshot;
	maxDetailLines?: number;
	maxDetailChars?: number;
}

export interface HumanProgress {
	kind: SubagentStatusKind;
	label: string;
	headline: string;
	short: boolean;
	delegated: boolean;
	details: string[];
	truncated: boolean;
	provenance: Provenance;
	/** Read-only recovery presentation for failed/cancelled/interrupted/stalled work. */
	recovery?: RecoveryMessage;
}

/** Read-only provenance for a RunRecord without inventing unavailable fields. */
export function runProvenance(run: RunRecord): Provenance {
	const revision = typeof run.report?.revision === "string" ? run.report.revision : undefined;
	return projectProvenance({
		owner: "subagent.run",
		source: run.source ? `run:${run.source}` : run.report ? "RunReport" : "RunRecord",
		scope: run.planId ? "plan-step" : run.role ? `role:${run.role}` : "single-step",
		revision,
		// RunRecord carries no freshness proof; a supplied record is not re-observed.
		freshness: "unknown",
	});
}

function snapshotProvenance(_snapshot: StatusSnapshot): Provenance {
	return projectProvenance({
		owner: "subagent.status",
		source: "StatusSnapshot",
		scope: "status",
		revision: "unknown",
		// Supplied snapshots are not re-observed here; freshness stays unknown.
		freshness: "unknown",
	});
}

function provenanceSummary(provenance: Provenance): string {
	return `owner ${provenance.owner} · source ${provenance.source} · freshness ${provenance.freshness} · revision ${provenance.revision}`;
}

function kindForRun(run: RunRecord): SubagentStatusKind {
	if (run.status === "running") {
		if (run.activity?.phase === "starting") return "starting";
		if (run.activity?.phase === "waiting") return "waiting";
		return "active";
	}
	return run.status as SubagentStatusKind;
}

function elapsedForRun(run: RunRecord, now: number): string {
	const start = run.startedAt ?? run.createdAt;
	if (typeof start !== "number" || !Number.isFinite(start)) return "unknown";
	const end = typeof run.finishedAt === "number" && Number.isFinite(run.finishedAt) ? run.finishedAt : now;
	return formatElapsedDuration(Math.max(0, end - start));
}

function stepForRun(run: RunRecord, snapshot: StatusSnapshot | undefined, kind: SubagentStatusKind): string | undefined {
	if (kind === "active" || kind === "starting") {
		const toolName = snapshot?.toolName ?? run.activity?.toolName;
		const scope = snapshot?.activeScope ?? run.activity?.scope;
		if (toolName) return `running ${toolName}`;
		if (scope) return `${scope}`;
	}
	if (kind === "waiting" && (snapshot?.statusLabel === "done" || run.activity?.phase === "done")) return "finishing";
	if (kind === "stalled" || kind === "question") return undefined;
	return undefined;
}

function capitalize(text: string): string {
	return text.length > 0 ? `${text[0]!.toUpperCase()}${text.slice(1)}` : text;
}

function unknownMetric(value: number | null | undefined): string {
	return value === null || value === undefined || !Number.isFinite(value) ? "unknown" : String(value);
}

function costMetric(value: number | null | undefined): string {
	return value === null || value === undefined || !Number.isFinite(value) ? "unknown" : `$${value.toFixed(6)}`;
}

function boundedDetail(prefix: string, value: string, maxChars: number): string {
	return boundDisplayText(`${prefix}${value}`, maxChars);
}

function buildDetails(
	run: RunRecord,
	options: HumanProgressOptions,
	kind: SubagentStatusKind,
	elapsed: string,
	recovery: RecoveryMessage | null,
	maxLines: number,
): string[] {
	const maxChars = Math.min(
		MAX_HUMAN_PROGRESS_DETAIL_CHARS,
		Math.max(40, Math.trunc(options.maxDetailChars ?? MAX_HUMAN_PROGRESS_DETAIL_CHARS)),
	);
	const snapshot = options.snapshot;
	const phase = snapshot?.snapshotState === "present" || run.activity?.phase ? run.activity?.phase ?? "unknown" : "unknown";
	const toolName = snapshot?.toolName ?? run.activity?.toolName;
	const scope = snapshot?.activeScope ?? run.activity?.scope;
	const phasePart = phase === "unknown" ? "phase unknown" : `phase ${phase}${toolName ? ` (${toolName})` : scope ? ` (${scope})` : ""}`;
	const provider = run.provider || "unknown";
	const model = run.model || "unknown";
	const thinking = run.thinking || "unknown";
	const usage = run.usage;
	const turns = usage && Number.isFinite(usage.turns) ? String(usage.turns) : "unknown";
	const tokens = usage ? unknownMetric(usage.totalTokens) : "unknown";
	const cost = usage ? costMetric(usage.cost) : "unknown";
	const resume = run.resumeOf
		? `resumed from ${run.resumeOf}${run.attempt && run.attempt > 1 ? ` (attempt ${run.attempt})` : ""}`
		: run.attempt && run.attempt > 1
			? `attempt ${run.attempt}`
			: undefined;
	const mode = run.mode && run.mode !== "standalone" ? `mode ${run.mode}` : undefined;
	const runParts = [
		run.id || "unknown",
		...(resume ? [resume] : []),
		...(mode ? [mode] : []),
		provenanceSummary(runProvenance(run)),
	];

	const lines: string[] = [
		boundedDetail("status: ", `${humanStatusLabel(kind)} · ${phasePart} · elapsed ${elapsed}`, maxChars),
		boundedDetail("run: ", runParts.join(" · "), maxChars),
		boundedDetail("role: ", run.role?.trim() || "default", maxChars),
		boundedDetail("worker: ", `${provider}/${model} (${thinking})`, maxChars),
		boundedDetail(
			"policy: ",
			run.executionMode
				? `${run.executionMode}${run.executionModeSource ? ` (${run.executionModeSource})` : ""}`
				: "unknown",
			maxChars,
		),
		boundedDetail("usage: ", `turns ${turns} · tokens ${tokens} · cost ${cost}`, maxChars),
	];
	const attachLine = boundedDetail("attach: ", run.attachCommand || "unknown", maxChars);
	if (recovery) {
		// Recovery details and the attach route are prioritized inside the 10-line
		// panel budget; optional report/activity lines return when they fit.
		const panel = [...lines, ...formatRecoveryDetailLines(recovery, { maxChars }), attachLine];
		if (panel.length < maxLines) {
			const report = run.report as { status?: unknown; summary?: unknown } | undefined;
			if (report && typeof report === "object") {
				const summary = typeof report.summary === "string" ? report.summary.trim() : undefined;
				const status = typeof report.status === "string" ? report.status : "unknown";
				panel.splice(
					panel.length - 1,
					0,
					boundedDetail("report: ", `${status}${summary ? ` — ${redactDisplayText(summary)}` : ""}`, maxChars),
				);
			}
		}
		return panel;
	}
	const report = run.report as { status?: unknown; summary?: unknown } | undefined;
	if (report && typeof report === "object") {
		const summary = typeof report.summary === "string" ? report.summary.trim() : undefined;
		const status = typeof report.status === "string" ? report.status : "unknown";
		lines.push(
			boundedDetail("report: ", `${status}${summary ? ` — ${redactDisplayText(summary)}` : ""}`, maxChars),
		);
	}
	if (run.activitySummary) {
		const parts: string[] = [];
		if (run.activitySummary.editedFiles.length > 0) {
			const files = run.activitySummary.editedFiles
				.slice(0, 5)
				.map((entry) => `${redactDisplayText(entry.path)} (${entry.changedLines}L)`);
			const extra = run.activitySummary.editedFiles.length > 5 ? ` (+${run.activitySummary.editedFiles.length - 5} more)` : "";
			parts.push(`edited ${files.join(", ")}${extra}`);
		}
		if (run.activitySummary.passedCommands.length > 0) {
			const commands = run.activitySummary.passedCommands
				.slice(-3)
				.map((entry) => redactDisplayText(entry.command));
			const extra =
				run.activitySummary.passedCommands.length > 3
					? ` (+${run.activitySummary.passedCommands.length - 3} earlier)`
					: "";
			parts.push(`passed ${commands.join("; ")}${extra}`);
		}
		if (parts.length > 0) lines.push(boundedDetail("activity: ", parts.join(" · "), maxChars));
	}
	if (run.error?.trim()) lines.push(boundedDetail("error: ", run.error, maxChars));
	lines.push(attachLine);
	return lines;
}

function finalizeDetails(lines: string[], maxLines: number): { details: string[]; truncated: boolean } {
	const cap = Math.max(1, Math.trunc(maxLines));
	if (lines.length <= cap) return { details: lines, truncated: false };
	const details = lines.slice(0, Math.max(0, cap - 1));
	details.push("… details truncated");
	return { details, truncated: true };
}

export function humanProgressForRun(run: RunRecord, options: HumanProgressOptions = {}): HumanProgress {
	const kind = options.kind ?? kindForRun(run);
	const label = humanStatusLabel(kind);
	const elapsed = options.snapshot?.elapsedText ?? elapsedForRun(run, options.now ?? Date.now());
	const taskText = boundDisplayText(run.task, 80) || "untitled task";
	const step = stepForRun(run, options.snapshot, kind);
	const stepSuffix = step ? ` — ${boundDisplayText(step, 60)}` : "";
	const headline = boundDisplayText(
		`${capitalize(label)}: ${taskText} · ${elapsed}${stepSuffix}`,
		MAX_HUMAN_PROGRESS_HEADLINE_CHARS,
	);
	const nonTrivial = Boolean(
		run.planId ||
			run.resumeOf ||
			(run.mode && run.mode !== "standalone") ||
			(run.activitySummary &&
				(run.activitySummary.editedFiles.length > 1 || run.activitySummary.passedCommands.length > 1)),
	);
	const delegated = Boolean(run.role || run.planId || run.resumeOf || (run.mode && run.mode !== "standalone"));
	const maxLines = Math.min(
		MAX_HUMAN_PROGRESS_DETAIL_LINES,
		Math.max(1, Math.trunc(options.maxDetailLines ?? MAX_HUMAN_PROGRESS_DETAIL_LINES)),
	);
	const recovery = recoveryMessageForRun(run, { kind });
	const { details, truncated } = finalizeDetails(
		buildDetails(run, options, kind, elapsed, recovery, maxLines),
		maxLines,
	);
	return {
		kind,
		label,
		headline,
		short: taskText.length <= 60 && !nonTrivial,
		delegated,
		details,
		truncated,
		provenance: runProvenance(run),
		...(recovery ? { recovery } : {}),
	};
}

export function humanProgressForSnapshot(
	snapshot: StatusSnapshot,
	run?: RunRecord,
	options: HumanProgressOptions = {},
): HumanProgress {
	if (run) {
		return humanProgressForRun(run, { ...options, kind: snapshot.kind, snapshot });
	}
	const label = humanStatusLabel(snapshot.kind);
	const step = snapshot.toolName
		? `running ${snapshot.toolName}`
		: snapshot.activeScope
			? snapshot.activeScope
			: snapshot.kind === "waiting" && snapshot.statusLabel === "done"
				? "finishing"
				: undefined;
	const headline = boundDisplayText(
		`${capitalize(label)} · ${snapshot.elapsedText}${step ? ` — ${step}` : ""}`,
		MAX_HUMAN_PROGRESS_HEADLINE_CHARS,
	);
	const provenance = snapshotProvenance(snapshot);
	const details = [
		boundDisplayText(`status: ${label} · elapsed ${snapshot.elapsedText}`, MAX_HUMAN_PROGRESS_DETAIL_CHARS),
		...(step ? [boundDisplayText(`step: ${step}`, MAX_HUMAN_PROGRESS_DETAIL_CHARS)] : []),
		boundDisplayText(`provenance: ${provenanceSummary(provenance)}`, MAX_HUMAN_PROGRESS_DETAIL_CHARS),
	];
	return {
		kind: snapshot.kind,
		label,
		headline,
		short: true,
		delegated: false,
		details,
		truncated: false,
		provenance,
	};
}
