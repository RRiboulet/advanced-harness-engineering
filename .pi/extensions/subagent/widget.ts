// The live subagent widget.
//
// The classifier (status.ts) decides what each run is doing; this module decides
// how that looks. Two layers, deliberately:
//
//   - `renderStatusRows` is a pure function from rows to strings. All the wording,
//     column alignment, semantic coloring, and capping lives there, so it can be
//     unit tested without a terminal.
//   - `createStatusWidget` is the pi component. Rendering holds no state: every
//     render asks `getRows()` again, so the extension only has to poke the TUI
//     when something changed. The one state it does keep is the in-flight press
//     of a click, bounded by the next press or click.
//
// The widget is display/input-only. It cannot finish, fail or interrupt a run.
// Left clicks act on a row (`onRowClick`) or the `+N more` overflow line
// (`onOverflowClick`). A handled press is consumed, so pi's text selection does
// not start on the strip.

import type { Theme } from "@earendil-works/pi-coding-agent";
import { MouseRegion, truncateToWidth, visibleWidth, type Component, type TUI, type TuiMouseEvent } from "@earendil-works/pi-tui";

import { humanStatusLabel, isAdaptiveHumanProgressEnabled, type SubagentStatusKind } from "./status.ts";
import { redactDisplayText } from "./presentation/redaction.ts";
import { formatRunLabel, sanitizeAnsiForTui, statusGlyph } from "./tui-format.ts";

/** Most runs shown at once: the widget is a glance, not a listing. */
export const MAX_WIDGET_ROWS = 4;

export interface PlanHeaderSummary {
	planId: string;
	done: number;
	total: number;
	active: number;
	queued: number;
	failed: number;
	cancelled?: number;
}

export interface StatusRow {
	/**
	 * Full run id. The click handler reports this so the caller can open that run;
	 * `id` is only the display form of the same value, so the two must agree.
	 */
	runId: string;
	/** Short run id — the first 8 characters of `runId`. */
	id: string;
	/** Optional role name for `<role>#<4char>` formatting (falls back to `agent#<4char>`). */
	role?: string;
	/** First line of the task, collapsed to single line here. */
	task: string;
	kind: SubagentStatusKind;
	/** Total run time, e.g. "2m". */
	elapsedText: string;
	/** Kind-specific qualifier, e.g. "active (bash 45s)". Empty when there is none. */
	detail: string;
	/** Optional parent plan id when this row belongs to a plan. */
	planId?: string;
	/** True when this row is an indented child step under a plan header. */
	indent?: boolean;
	/** Present when this row renders a grouped plan summary header. */
	planHeader?: PlanHeaderSummary;
}

export interface RenderStatusRowsOptions {
	limit?: number;
	theme?: Theme;
	width?: number;
	spinnerTick?: number;
}

function collapseWhitespace(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

function padRight(text: string, targetWidth: number): string {
	const w = visibleWidth(text);
	return w < targetWidth ? text + " ".repeat(targetWidth - w) : text;
}

/**
 * The rows that survive the cap. `slice` truncates a fractional cap, so this is
 * the single place that decides how many rows are visible — the renderer and the
 * click handler both use it, and a cap of 1.9 must not make `y=1` (the overflow
 * line) clickable.
 */
function cappedRows(rows: StatusRow[], limit: number): StatusRow[] {
	return rows.slice(0, Math.max(0, Math.trunc(limit)));
}

function renderPlanHeaderLine(header: PlanHeaderSummary, theme?: Theme, width?: number): string {
	const title = `Plan #${header.planId.slice(0, 4)}`;
	const stats = [
		`${header.done}/${header.total} done`,
		header.active > 0 ? `${header.active} active` : null,
		header.queued > 0 ? `${header.queued} queued` : null,
		header.failed > 0 ? `${header.failed} failed` : null,
		(header.cancelled ?? 0) > 0 ? `${header.cancelled} cancelled` : null,
	]
		.filter((part): part is string => part !== null)
		.join(" · ");
	const line = theme ? `${theme.fg("accent", title)}  ${theme.fg("muted", stats)}` : `${title}  ${stats}`;
	if (width !== undefined && visibleWidth(line) > width) {
		return truncateToWidth(line, width, "…");
	}
	return line;
}

/**
 * Render the rows in borderless aligned columns, capped with an overflow count.
 */
export function renderStatusRows(
	rows: StatusRow[],
	limitOrOptions: number | RenderStatusRowsOptions = MAX_WIDGET_ROWS,
	themeArg?: Theme,
	widthArg?: number,
	spinnerTickArg = 0,
): string[] {
	const opts: RenderStatusRowsOptions =
		typeof limitOrOptions === "number"
			? { limit: limitOrOptions, theme: themeArg, width: widthArg, spinnerTick: spinnerTickArg }
			: limitOrOptions;
	const limit = opts.limit ?? MAX_WIDGET_ROWS;
	const theme = opts.theme;
	const width = opts.width;
	const spinnerTick = opts.spinnerTick ?? 0;

	const visible = cappedRows(rows, limit);
	const adaptive = isAdaptiveHumanProgressEnabled();

	// Precompute column widths across visible run rows for clean vertical alignment.
	let maxGlyphWidth = 1;
	let maxLabelWidth = 0;
	let maxActivityWidth = 0;
	let maxElapsedWidth = 0;

	const prepared = visible.map((row) => {
		if (row.planHeader) {
			return { row, header: row.planHeader };
		}
		const glyph = statusGlyph(row.kind, spinnerTick);
		const safeRole = adaptive && row.role ? redactDisplayText(row.role) : row.role;
		const label = formatRunLabel(
			sanitizeAnsiForTui(row.runId || row.id),
			safeRole === undefined ? undefined : sanitizeAnsiForTui(safeRole),
		);
		const rawActivity = row.detail || (adaptive ? humanStatusLabel(row.kind) : row.kind);
		const safeActivity = sanitizeAnsiForTui(adaptive ? redactDisplayText(rawActivity) : rawActivity);
		let activity = safeActivity;
		if (adaptive) {
			const safeDetail = collapseWhitespace(safeActivity);
			const humanLabel = humanStatusLabel(row.kind);
			const lowerDetail = safeDetail.toLowerCase();
			activity =
				lowerDetail.startsWith(humanLabel.toLowerCase()) || lowerDetail.startsWith("finishing")
					? safeDetail
					: collapseWhitespace(`${humanLabel} · ${safeDetail}`);
		}
		const elapsed = row.elapsedText;
		const safeTask = adaptive ? redactDisplayText(row.task) : row.task;
		const task = collapseWhitespace(sanitizeAnsiForTui(safeTask));

		maxGlyphWidth = Math.max(maxGlyphWidth, visibleWidth(glyph.icon));
		maxLabelWidth = Math.max(maxLabelWidth, visibleWidth(label));
		maxActivityWidth = Math.max(maxActivityWidth, visibleWidth(activity));
		maxElapsedWidth = Math.max(maxElapsedWidth, visibleWidth(elapsed));

		return { row, glyph, label, activity, elapsed, task };
	});

	const lines = prepared.map((entry) => {
		if ("header" in entry && entry.header) {
			return renderPlanHeaderLine(entry.header, theme, width);
		}
		const { row, glyph, label, activity, elapsed, task } = entry;
		const indent = row.indent ? "  " : "";
		const glyphPad = " ".repeat(Math.max(0, maxGlyphWidth - visibleWidth(glyph.icon)));
		const glyphCol = (theme ? theme.fg(glyph.color, glyph.icon) : glyph.icon) + glyphPad;
		const labelPadded = padRight(label, maxLabelWidth);
		const labelCol = theme ? theme.fg("accent", labelPadded) : labelPadded;
		const activityPadded = padRight(activity, maxActivityWidth);
		const activityCol = theme ? theme.fg("muted", activityPadded) : activityPadded;
		const elapsedPadded = task ? padRight(elapsed, maxElapsedWidth) : elapsed;
		const elapsedCol = theme ? theme.fg("muted", elapsedPadded) : elapsedPadded;

		const prefix = `${indent}${glyphCol} ${labelCol}  ${activityCol}  ${elapsedCol}`;
		if (!task) {
			if (width !== undefined && visibleWidth(prefix) > width) {
				return truncateToWidth(prefix, width, "…");
			}
			return prefix;
		}
		if (width === undefined) {
			return `${prefix}  ${task}`;
		}
		const avail = width - visibleWidth(prefix) - 2;
		if (avail <= 0) {
			return truncateToWidth(`${prefix}  ${task}`, width, "…");
		}
		const fittedTask = visibleWidth(task) > avail ? truncateToWidth(task, avail, "…") : task;
		const full = `${prefix}  ${fittedTask}`;
		return visibleWidth(full) > width ? truncateToWidth(full, width, "…") : full;
	});

	if (rows.length > visible.length) {
		const overflowText = `  +${rows.length - visible.length} more`;
		const overflowLine = theme ? theme.fg("muted", overflowText) : overflowText;
		lines.push(width !== undefined && visibleWidth(overflowLine) > width ? truncateToWidth(overflowLine, width, "…") : overflowLine);
	}
	return lines;
}

export interface StatusWidgetOptions {
	/** Called on every render. Must be cheap and must not mutate anything. */
	getRows: () => StatusRow[];
	/** Optional spinner tick provider for active/starting animations. */
	getSpinnerTick?: () => number;
	maxRows?: number;
	/** Called once, when the widget is installed, with the TUI that drives it. */
	onCreate?: (tui: TUI) => void;
	/**
	 * Called with the row under a left click. When omitted (along with
	 * `onOverflowClick`) the widget is not wrapped in a MouseRegion at all.
	 */
	onRowClick?: (row: StatusRow) => void;
	/** Called when the user left-clicks the `+N more` overflow line. */
	onOverflowClick?: () => void;
}

/**
 * Build the component factory to hand to `ctx.ui.setWidget`.
 */
export function createStatusWidget(options: StatusWidgetOptions): (tui: TUI, theme: Theme) => Component {
	const maxRows = options.maxRows ?? MAX_WIDGET_ROWS;
	return (tui: TUI, theme: Theme): Component => {
		options.onCreate?.(tui);
		const inner: Component = {
			render: (width: number): string[] =>
				renderStatusRows(options.getRows(), {
					limit: maxRows,
					theme,
					width,
					spinnerTick: options.getSpinnerTick?.() ?? 0,
				}),
			// Rendering caches nothing, so there is nothing to invalidate.
			invalidate: () => undefined,
		};
		const onRowClick = options.onRowClick;
		const onOverflowClick = options.onOverflowClick;
		if (!onRowClick && !onOverflowClick) return inner;

		type PressedTarget = { kind: "row"; row: StatusRow; y: number } | { kind: "overflow"; y: number };
		let pressed: PressedTarget | undefined;
		return new MouseRegion(inner, (event: TuiMouseEvent) => {
			if (event.type === "press") {
				pressed = undefined;
				if (event.button !== "left") return undefined;
				const allRows = options.getRows();
				const visible = cappedRows(allRows, maxRows);
				if (event.y >= 0 && event.y < visible.length) {
					const row = visible[event.y];
					if (row && onRowClick && row.runId) {
						pressed = { kind: "row", row, y: event.y };
						return { handled: true };
					}
					return undefined;
				}
				if (onOverflowClick && allRows.length > visible.length && event.y === visible.length) {
					pressed = { kind: "overflow", y: event.y };
					return { handled: true };
				}
				return undefined;
			}
			if (event.type === "click" && event.button === "left") {
				const press = pressed;
				pressed = undefined;
				if (press && event.y === press.y) {
					if (press.kind === "row") onRowClick?.(press.row);
					else onOverflowClick?.();
					return { handled: true };
				}
			}
			return undefined;
		});
	};
}
