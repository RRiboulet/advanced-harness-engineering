// Unified main-chat tool card renderer for all six subagent lifecycle tools.
//
// Pure `string[]` formatting functions live here so every collapsed/expanded
// state can be unit tested without a terminal, alongside thin `Text` helpers
// used by `renderCall` and `renderResult` in `index.ts`.

import type { Theme, ThemeColor } from "@earendil-works/pi-coding-agent";
import { Text, truncateToWidth } from "@earendil-works/pi-tui";

import type { RunRecord } from "./domain/run.ts";
import type { PlanRecord } from "./plan.ts";
import { humanProgressForRun, MAX_HUMAN_PROGRESS_DETAIL_CHARS } from "./presentation/human-progress.ts";
import { redactDisplayText } from "./presentation/redaction.ts";
import { formatElapsedDuration, humanStatusLabel, isAdaptiveHumanProgressEnabled, type SubagentStatusKind } from "./status.ts";
import { computePlanWaves, formatRunLabel, sanitizeAnsiForTui, statusGlyph } from "./tui-format.ts";
import { formatUsage, type RunUsage } from "./usage.ts";

function cardText(text: string): string {
	const redacted = isAdaptiveHumanProgressEnabled() ? redactDisplayText(text) : text;
	return sanitizeAnsiForTui(redacted);
}

export type LifecycleToolName =
	| "subagent"
	| "subagent_wait"
	| "subagent_status"
	| "subagent_resume"
	| "subagent_cancel"
	| "subagent_interrupt";

export interface CardRenderOptions {
	expanded?: boolean;
	isPartial?: boolean;
	spinnerTick?: number;
	now?: number;
}

const MAX_TASK_PREVIEW_CHARS = 100;
const MAX_SUMMARY_CHARS = 140;
const MAX_COLLAPSED_ERROR_LINES = 3;

function fg(theme: Theme | undefined, color: ThemeColor, text: string): string {
	return theme ? theme.fg(color, text) : text;
}

function bold(theme: Theme | undefined, text: string): string {
	return theme ? theme.bold(text) : text;
}

function collapseWhitespace(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

function truncateText(text: string, maxChars: number): string {
	if (maxChars <= 0) return "";
	if (maxChars === 1) return "…";
	return truncateToWidth(text, maxChars, "…");
}

function boundCardLine(line: string, maxChars: number | undefined): string {
	const trimmed = line.trimEnd();
	if (maxChars === undefined || trimmed.length <= maxChars) return trimmed;
	return maxChars <= 1 ? "…" : `${trimmed.slice(0, maxChars - 1)}…`;
}

function firstLinePreview(text: string | undefined, maxChars = MAX_TASK_PREVIEW_CHARS): string {
	const sanitized = text ? cardText(text) : undefined;
	const trimmed = sanitized?.trim();
	if (!trimmed) return "";
	const firstLine = trimmed.split("\n", 1)[0] ?? trimmed;
	return truncateText(collapseWhitespace(firstLine), maxChars);
}

function formatShortTarget(id: unknown): string {
	if (typeof id !== "string") return "";
	const trimmed = cardText(id).trim();
	if (trimmed.length === 0) return "";
	return `#${trimmed.slice(0, 4)}`;
}

function formatRunMetrics(run: RunRecord, now: number): string {
	const parts: string[] = [];
	const start = run.startedAt ?? run.createdAt;
	if (typeof start === "number" && Number.isFinite(start)) {
		const end = typeof run.finishedAt === "number" && Number.isFinite(run.finishedAt) ? run.finishedAt : now;
		parts.push(formatElapsedDuration(Math.max(0, end - start)));
	}
	const usage: RunUsage | undefined = run.usage;
	if (usage) {
		const formatted = formatUsage(usage);
		if (formatted) parts.push(formatted);
	} else if ((run.activity?.turns ?? 0) > 0) {
		const turns = run.activity!.turns;
		parts.push(`${turns} turn${turns === 1 ? "" : "s"}`);
	}
	return parts.join(" · ");
}

function resolveRunStatusKind(run: RunRecord): SubagentStatusKind {
	const maybeKind = (run as RunRecord & { statusKind?: SubagentStatusKind }).statusKind;
	if (maybeKind) return maybeKind;
	if (run.status === "running") {
		if (run.activity?.phase === "starting") return "starting";
		if (run.activity?.phase === "waiting") return "waiting";
		return "active";
	}
	return run.status as SubagentStatusKind;
}

function oneLineSummary(run: RunRecord): string {
	const reportSummary = run.report?.summary?.trim();
	if (reportSummary) {
		return truncateText(collapseWhitespace(cardText(reportSummary)), MAX_SUMMARY_CHARS);
	}
	const taskSummary = firstLinePreview(cardText(run.task), MAX_SUMMARY_CHARS);
	if (taskSummary) return taskSummary;
	return run.status;
}

function extractErrorLines(
	run: RunRecord,
	kind: SubagentStatusKind,
	maxLines?: number,
	maxLineChars?: number,
): string[] {
	const raw = run.error?.trim();
	const source =
		raw && raw.length > 0
			? raw
			: kind === "stalled"
				? "Run stalled (no recent child activity)"
				: kind === "cancelled"
					? "Run cancelled"
					: "";
	if (!source) return [];
	const sanitized = cardText(source);
	const lines = sanitized
		.split(/\r?\n/)
		.map((line) => boundCardLine(line, maxLineChars))
		.filter((line) => line.trim().length > 0);
	if (maxLines !== undefined && lines.length > maxLines) {
		return lines.slice(0, maxLines);
	}
	return lines;
}

function isRunRecord(value: unknown): value is RunRecord {
	if (!value || typeof value !== "object") return false;
	const candidate = value as Record<string, unknown>;
	return typeof candidate.id === "string" && typeof candidate.status === "string" && typeof candidate.task === "string";
}

function isPlanRecord(value: unknown): value is PlanRecord {
	if (!value || typeof value !== "object") return false;
	const candidate = value as Record<string, unknown>;
	return (
		typeof candidate.id === "string" &&
		typeof candidate.status === "string" &&
		Array.isArray(candidate.steps)
	);
}

/**
 * Pure `renderCall` formatter returning `string[]` for any of the six lifecycle tools.
 */
export function renderLifecycleCallLines(
	toolName: LifecycleToolName,
	args: Record<string, unknown>,
	theme?: Theme,
): string[] {
	const title = (name: string) => fg(theme, "toolTitle", bold(theme, name));

	switch (toolName) {
		case "subagent": {
			if (Array.isArray(args.tasks)) {
				const rawSteps = args.tasks as Array<{
					id?: unknown;
					task?: unknown;
					role?: unknown;
					dependsOn?: unknown;
				}>;
				const normalizedSteps = rawSteps.map((step, index) => ({
					id: typeof step.id === "string" && step.id.trim() ? step.id.trim() : `step-${index + 1}`,
					role: typeof step.role === "string" && step.role.trim() ? step.role.trim() : undefined,
					task: typeof step.task === "string" ? step.task : undefined,
					dependsOn: Array.isArray(step.dependsOn)
						? step.dependsOn.filter((d): d is string => typeof d === "string" && d.trim().length > 0)
						: [],
				}));
				const waves = computePlanWaves(normalizedSteps);
				const edges = normalizedSteps.reduce((count, step) => count + step.dependsOn.length, 0);

				let line = `${title("subagent plan")} ${fg(theme, "dim", `${normalizedSteps.length} step(s)`)}`;
				line += fg(theme, "muted", ` · ${waves.length} wave(s)`);
				if (edges > 0) line += fg(theme, "muted", ` · ${edges} dependency edge(s)`);
				if (typeof args.failurePolicy === "string" && args.failurePolicy) {
					line += fg(theme, "muted", ` · ${cardText(args.failurePolicy)}`);
				}

				const lines = [line];
				for (const { wave, steps: waveSteps } of waves) {
					lines.push(`  ${fg(theme, "dim", bold(theme, `Wave ${wave}`))}`);
					for (let i = 0; i < waveSteps.length; i++) {
						const step = waveSteps[i]!;
						const connector = i === waveSteps.length - 1 ? "└─" : "├─";
						const rolePart = step.role ? ` ${fg(theme, "accent", cardText(step.role))}` : "";
						const depPart =
							step.dependsOn.length > 0
								? ` ${fg(theme, "muted", `← ${step.dependsOn.map((dep) => cardText(dep)).join(", ")}`)}`
								: "";
						const taskPreview = firstLinePreview(step.task, 60);
						const taskPart = taskPreview ? `  ${fg(theme, "dim", taskPreview)}` : "";
						lines.push(`    ${fg(theme, "muted", connector)} ${fg(theme, "accent", cardText(step.id))}${rolePart}${depPart}${taskPart}`);
					}
				}
				return lines;
			}
			const role = typeof args.role === "string" && args.role.trim() ? cardText(args.role.trim()) : undefined;
			const preview = firstLinePreview(typeof args.task === "string" ? args.task : undefined) || "...";
			const roleSegment = role ? `${fg(theme, "accent", role)} ` : "";
			const lines = [`${title("subagent")} ${roleSegment}${fg(theme, "dim", preview)}`];
			const overrides = [args.provider, args.model, args.thinking]
				.filter((v): v is string => typeof v === "string" && v.trim().length > 0)
				.map((v) => cardText(v));
			if (overrides.length > 0) {
				lines.push(`  ${fg(theme, "muted", overrides.join(" · "))}`);
			}
			return lines;
		}

		case "subagent_wait": {
			const parts: string[] = [];
			if (typeof args.plan === "string" && args.plan.trim()) {
				parts.push(fg(theme, "accent", `plan ${formatShortTarget(args.plan)}`));
			} else if (typeof args.id === "string" && args.id.trim()) {
				parts.push(fg(theme, "accent", formatShortTarget(args.id)));
			} else if (Array.isArray(args.ids)) {
				const ids = args.ids.filter((v): v is string => typeof v === "string" && v.trim().length > 0);
				const label =
					ids.length <= 3 ? ids.map((id) => formatShortTarget(id)).join(", ") : `${ids.length} runs`;
				parts.push(fg(theme, "accent", label || "0 runs"));
			}
			if (typeof args.timeoutMs === "number" && Number.isFinite(args.timeoutMs)) {
				parts.push(fg(theme, "muted", `timeout ${formatElapsedDuration(Math.max(0, args.timeoutMs))}`));
			}
			return [`${title("subagent_wait")}${parts.length > 0 ? ` ${parts.join(fg(theme, "muted", " · "))}` : ""}`];
		}

		case "subagent_status": {
			const target = formatShortTarget(args.id);
			const scope = target ? fg(theme, "accent", target) : fg(theme, "dim", "all runs");
			const flags: string[] = [];
			if (args.compact === true) flags.push("compact");
			if (args.includeOutput === true || args.include_output === true) flags.push("output");
			if (args.includePane === true) flags.push("pane");
			const suffix = flags.length > 0 ? fg(theme, "muted", ` · ${flags.join(" · ")}`) : "";
			return [`${title("subagent_status")} ${scope}${suffix}`];
		}

		case "subagent_resume": {
			const target = formatShortTarget(args.id);
			const mode =
				typeof args.mode === "string" && args.mode.trim()
					? fg(theme, "muted", ` (${cardText(args.mode.trim())})`)
					: "";
			const preview = firstLinePreview(typeof args.message === "string" ? args.message : undefined);
			const msgPart = preview ? ` ${fg(theme, "dim", preview)}` : "";
			return [`${title("subagent_resume")} ${fg(theme, "accent", target || "#?")}${mode}${msgPart}`];
		}

		case "subagent_cancel": {
			const target = formatShortTarget(args.id);
			return [`${title("subagent_cancel")} ${fg(theme, "accent", target || "#?")}`];
		}

		case "subagent_interrupt": {
			const target = formatShortTarget(args.id);
			return [`${title("subagent_interrupt")} ${fg(theme, "accent", target || "#?")}`];
		}
	}
}

function renderSingleRunLines(
	run: RunRecord,
	options: { expanded: boolean; spinnerTick: number; now: number },
	theme?: Theme,
): string[] {
	const kind = resolveRunStatusKind(run);
	const glyph = statusGlyph(kind, options.spinnerTick);
	const label = formatRunLabel(cardText(run.id), run.role ? cardText(run.role) : undefined);
	const metrics = formatRunMetrics(run, options.now);
	const summary = oneLineSummary(run);

	const headerParts = [
		fg(theme, glyph.color, glyph.icon),
		fg(theme, "accent", bold(theme, label)),
	];
	if (metrics) headerParts.push(fg(theme, "muted", metrics));

	const adaptive = isAdaptiveHumanProgressEnabled();
	const statusPrefix = adaptive ? `${humanStatusLabel(kind)} · ` : "";
	const lines: string[] = [`${headerParts.join(" ")}  ${statusPrefix}${summary}`];

	const isFailureLike = kind === "failed" || kind === "stalled" || kind === "cancelled";
	if (isFailureLike) {
		const errorLines = extractErrorLines(
			run,
			kind,
			options.expanded ? undefined : MAX_COLLAPSED_ERROR_LINES,
			adaptive ? MAX_HUMAN_PROGRESS_DETAIL_CHARS : undefined,
		);
		for (const errLine of errorLines) {
			lines.push(`  ${fg(theme, "error", errLine)}`);
		}
	}

	if (options.expanded && adaptive) {
		const progress = humanProgressForRun(run, { now: options.now, kind });
		for (const detail of progress.details) {
			lines.push(`  ${fg(theme, "muted", detail)}`);
		}
		return lines;
	}

	if (options.expanded) {
		lines.push(`  ${fg(theme, "dim", `model: ${cardText(`${run.provider}/${run.model} (${run.thinking})`)}`)}`);
		if (run.attachCommand) {
			lines.push(`  ${fg(theme, "muted", `attach: ${cardText(run.attachCommand)}`)}`);
		}
		if (run.sessionFile) {
			lines.push(`  ${fg(theme, "muted", `child session: ${cardText(run.sessionFile)}`)}`);
		}
		if (run.report?.artifactPath) {
			lines.push(`  ${fg(theme, "muted", `report: ${cardText(run.report.artifactPath)}`)}`);
		}
		if (run.pane) {
			lines.push(`  ${fg(theme, "dim", "pane:")}`);
			for (const paneLine of cardText(run.pane).split(/\r?\n/)) {
				lines.push(`    ${paneLine}`);
			}
		}
		if (run.output) {
			lines.push(`  ${fg(theme, "dim", "output:")}`);
			for (const outLine of cardText(run.output).split(/\r?\n/)) {
				lines.push(`    ${outLine}`);
			}
		}
	}

	return lines;
}

function resolvePlanStepStatusKind(step: PlanRecord["steps"][number], stepRun: RunRecord | undefined): SubagentStatusKind {
	if (stepRun && (step.status === "running" || step.status === stepRun.status)) {
		return resolveRunStatusKind(stepRun);
	}
	switch (step.status) {
		case "pending":
			return "queued";
		case "running":
			return "active";
		case "completed":
			return "completed";
		case "failed":
			return "failed";
		case "cancelled":
			return "cancelled";
	}
}

function indexPlanRuns(plan: PlanRecord, runs: RunRecord[]): Map<string, RunRecord> {
	const byId = new Map<string, RunRecord>();
	const byStep = new Map<string, RunRecord>();
	for (const run of runs) {
		byId.set(run.id, run);
		if (run.planId === plan.id && run.stepId) {
			byStep.set(run.stepId, run);
		}
	}
	const resolved = new Map<string, RunRecord>();
	for (const step of plan.steps) {
		const latestRunId = step.runIds.at(-1);
		const matched = (latestRunId ? byId.get(latestRunId) : undefined) ?? byStep.get(step.id);
		if (matched) resolved.set(step.id, matched);
	}
	return resolved;
}

function extractStepErrorLines(
	step: PlanRecord["steps"][number],
	stepRun: RunRecord | undefined,
	kind: SubagentStatusKind,
	maxLines?: number,
	maxLineChars?: number,
): string[] {
	if (stepRun) {
		const runLines = extractErrorLines(stepRun, kind, maxLines, maxLineChars);
		if (runLines.length > 0) return runLines;
	}
	const raw = step.error?.trim();
	if (!raw) return [];
	const lines = cardText(raw)
		.split(/\r?\n/)
		.map((line) => boundCardLine(line, maxLineChars))
		.filter((line) => line.trim().length > 0);
	if (maxLines !== undefined && lines.length > maxLines) {
		return lines.slice(0, maxLines);
	}
	return lines;
}

function renderPlanLines(
	plan: PlanRecord,
	runs: RunRecord[],
	options: { expanded: boolean; spinnerTick: number; now: number },
	theme?: Theme,
): string[] {
	const stepRuns = indexPlanRuns(plan, runs);
	const adaptive = isAdaptiveHumanProgressEnabled();

	let done = 0;
	let active = 0;
	let queued = 0;
	let failed = 0;
	let cancelled = 0;
	for (const step of plan.steps) {
		const stepRun = stepRuns.get(step.id);
		if (step.status === "completed") {
			done += 1;
		} else if (step.status === "failed") {
			failed += 1;
		} else if (step.status === "cancelled") {
			cancelled += 1;
		} else if (step.status === "pending") {
			queued += 1;
		} else if (step.status === "running") {
			if (stepRun?.status === "queued") queued += 1;
			else active += 1;
		}
	}

	const headerKind: SubagentStatusKind =
		plan.status === "completed"
			? "completed"
			: plan.status === "failed"
				? "failed"
				: plan.status === "cancelled"
					? "cancelled"
					: failed > 0
						? "failed"
						: active > 0
							? "active"
							: "queued";
	const headerGlyph = statusGlyph(headerKind, options.spinnerTick);

	const counts = [
		`${done}/${plan.steps.length} done`,
		`${active} active`,
		`${queued} queued`,
		...(failed > 0 ? [`${failed} failed`] : []),
		...(cancelled > 0 ? [`${cancelled} cancelled`] : []),
	];
	const policySuffix =
		plan.policy !== "continue" || options.expanded ? ` · policy ${cardText(plan.policy)}` : "";
	const header = `${fg(theme, headerGlyph.color, headerGlyph.icon)} ${fg(theme, "toolTitle", bold(theme, `Plan #${cardText(plan.id).slice(0, 4)}`))} ${fg(theme, "muted", `· ${counts.join(" · ")}${policySuffix}`)}`;

	const lines: string[] = [header];
	if (plan.reason) {
		const reasonColor: ThemeColor = plan.status === "failed" ? "error" : "muted";
		lines.push(`  ${fg(theme, reasonColor, cardText(plan.reason))}`);
	}

	const waves = computePlanWaves(plan.steps);
	for (const { wave, steps: waveSteps } of waves) {
		lines.push(`  ${fg(theme, "dim", bold(theme, `Wave ${wave}`))}`);
		for (let i = 0; i < waveSteps.length; i++) {
			const step = waveSteps[i]!;
			const stepRun = stepRuns.get(step.id);
			const connector = i === waveSteps.length - 1 ? "└─" : "├─";
			const stepKind = resolvePlanStepStatusKind(step, stepRun);
			const stepGlyph = statusGlyph(stepKind, options.spinnerTick);

			const idPart = fg(theme, "accent", bold(theme, cardText(step.id)));
			const stepRoleSource = stepRun ? (stepRun.role ?? step.role) : step.role;
			const stepRole = stepRoleSource ? cardText(stepRoleSource) : undefined;
			const runLabel = stepRun
				? formatRunLabel(cardText(stepRun.id), stepRole)
				: stepRole;
			const labelPart = runLabel ? ` ${fg(theme, "muted", runLabel)}` : "";
			const depPart =
				step.dependsOn.length > 0
					? ` ${fg(theme, "muted", `← ${step.dependsOn.map((dep) => cardText(dep)).join(", ")}`)}`
					: "";
			const attemptPart =
				step.attempts > 1 ? ` ${fg(theme, "muted", `attempt ${step.attempts}/${step.retries + 1}`)}` : "";

			let metrics = "";
			if (stepRun) {
				metrics = formatRunMetrics(stepRun, options.now);
			} else if (typeof step.startedAt === "number" && Number.isFinite(step.startedAt)) {
				const end = typeof step.finishedAt === "number" && Number.isFinite(step.finishedAt) ? step.finishedAt : options.now;
				metrics = formatElapsedDuration(Math.max(0, end - step.startedAt));
			}
			const metricsPart = metrics ? ` ${fg(theme, "muted", `· ${metrics}`)}` : "";

			lines.push(
				`    ${fg(theme, "muted", connector)} ${fg(theme, stepGlyph.color, stepGlyph.icon)} ${idPart}${labelPart}${depPart}${attemptPart}${metricsPart}`,
			);

			const isFailureLike = stepKind === "failed" || stepKind === "stalled" || stepKind === "cancelled";
			if (isFailureLike) {
				const errLines = extractStepErrorLines(
					step,
					stepRun,
					stepKind,
					options.expanded ? undefined : MAX_COLLAPSED_ERROR_LINES,
					adaptive ? MAX_HUMAN_PROGRESS_DETAIL_CHARS : undefined,
				);
				for (const errLine of errLines) {
					lines.push(`      ${fg(theme, "error", errLine)}`);
				}
			}

			if (options.expanded && adaptive) {
				if (stepRun) {
					const progress = humanProgressForRun(stepRun, { now: options.now, kind: stepKind });
					for (const detail of progress.details) {
						lines.push(`      ${fg(theme, "muted", detail)}`);
					}
				} else {
					lines.push(
						`      ${fg(theme, "dim", `model: ${cardText(`${step.provider}/${step.model} (${step.thinking})`)}`)}`,
					);
				}
			} else if (options.expanded) {
				const provider = stepRun?.provider ?? step.provider;
				const model = stepRun?.model ?? step.model;
				const thinking = stepRun?.thinking ?? step.thinking;
				lines.push(`      ${fg(theme, "dim", `model: ${cardText(`${provider}/${model} (${thinking})`)}`)}`);
				if (stepRun?.attachCommand) {
					lines.push(`      ${fg(theme, "muted", `attach: ${cardText(stepRun.attachCommand)}`)}`);
				}
				if (stepRun?.sessionFile) {
					lines.push(`      ${fg(theme, "muted", `child session: ${cardText(stepRun.sessionFile)}`)}`);
				}
				if (stepRun?.report?.artifactPath) {
					lines.push(`      ${fg(theme, "muted", `report: ${cardText(stepRun.report.artifactPath)}`)}`);
				}
				if (stepRun?.pane) {
					lines.push(`      ${fg(theme, "dim", "pane:")}`);
					for (const paneLine of cardText(stepRun.pane).split(/\r?\n/)) {
						lines.push(`        ${paneLine}`);
					}
				}
				if (stepRun?.output) {
					lines.push(`      ${fg(theme, "dim", "output:")}`);
					for (const outLine of cardText(stepRun.output).split(/\r?\n/)) {
						lines.push(`        ${outLine}`);
					}
				}
			}
		}
	}

	return lines;
}

/**
 * Pure `renderResult` formatter returning `string[]` for all six lifecycle tools.
 */
export function renderLifecycleResultLines(
	result: { content?: Array<{ type: string; text?: string }>; details?: unknown },
	options: CardRenderOptions = {},
	theme?: Theme,
): string[] {
	const expanded = options.expanded === true;
	const spinnerTick = options.spinnerTick ?? 0;
	const now = options.now ?? Date.now();
	const details = result.details;

	if (isRunRecord(details)) {
		return renderSingleRunLines(details, { expanded, spinnerTick, now }, theme);
	}

	if (details && typeof details === "object") {
		const record = details as {
			plan?: unknown;
			runs?: unknown;
			plans?: unknown;
			timedOut?: boolean;
			ended?: boolean;
		};

		const runsList = Array.isArray(record.runs) ? record.runs.filter(isRunRecord) : [];
		const plansList = Array.isArray(record.plans) ? record.plans.filter(isPlanRecord) : [];

		if (isPlanRecord(record.plan)) {
			const lines = renderPlanLines(record.plan, runsList, { expanded, spinnerTick, now }, theme);
			if (record.ended) {
				lines.unshift(fg(theme, "warning", "Session ended before plan settled"));
			} else if (record.timedOut) {
				lines.unshift(fg(theme, "warning", "Timed out — plan is still running"));
			}
			return lines;
		}

		if (Array.isArray(record.runs) || Array.isArray(record.plans)) {
			const lines: string[] = [];
			if (record.ended) {
				lines.push(fg(theme, "warning", "Session ended before all runs settled"));
			} else if (record.timedOut) {
				lines.push(fg(theme, "warning", "Timed out — some runs are still live"));
			}

			const planIds = new Set(plansList.map((p) => p.id));
			const standaloneRuns =
				plansList.length > 0
					? runsList.filter((run) => !(run.planId !== undefined && planIds.has(run.planId)))
					: runsList;

			for (const run of standaloneRuns) {
				lines.push(...renderSingleRunLines(run, { expanded, spinnerTick, now }, theme));
			}
			for (const plan of plansList) {
				lines.push(...renderPlanLines(plan, runsList, { expanded, spinnerTick, now }, theme));
			}

			if (lines.length === 0) {
				return [fg(theme, "muted", "No subagent runs in this session.")];
			}
			return lines;
		}
	}

	const textPart = result.content?.find((part) => part.type === "text" && typeof part.text === "string");
	const fallbackText = textPart?.text ? cardText(textPart.text) : "(no output)";
	return fallbackText.split(/\r?\n/);
}

/** Thin `Text` component wrapper for `renderCall`. */
export function renderLifecycleCall(
	toolName: LifecycleToolName,
	args: Record<string, unknown>,
	theme: Theme,
): Text {
	return new Text(renderLifecycleCallLines(toolName, args, theme).join("\n"), 0, 0);
}

/** Thin `Text` component wrapper for `renderResult`. */
export function renderLifecycleResult(
	result: { content?: Array<{ type: string; text?: string }>; details?: unknown },
	options: CardRenderOptions | undefined,
	theme: Theme,
): Text {
	return new Text(renderLifecycleResultLines(result, options, theme).join("\n"), 0, 0);
}
