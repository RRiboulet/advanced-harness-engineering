import { highlightCode, type ExtensionContext, type Theme } from "@earendil-works/pi-coding-agent";
import {
	Key,
	Markdown,
	matchesKey,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
	type Component,
	type KeybindingsManager,
	type MarkdownTheme,
	type TUI,
} from "@earendil-works/pi-tui";

import {
	LIVE_STATUSES,
	loadInitialTranscript,
	runAttachSubagentCli,
	TranscriptAccumulator,
	type AttachCliOptions,
	type InspectorRunView,
	type TranscriptEntry,
} from "./attach-cli.ts";
import type { RpcStreamEvent } from "./contracts/rpc.ts";
import { humanProgressForRun } from "./presentation/human-progress.ts";
import { redactDisplayText } from "./presentation/redaction.ts";
import { humanStatusLabel, isAdaptiveHumanProgressEnabled, type SubagentStatusKind } from "./status.ts";
import { formatRunLabel, sanitizeAnsiForTui, SPINNER_FRAMES, statusGlyph } from "./tui-format.ts";

function inspectorText(text: string): string {
	const redacted = isAdaptiveHumanProgressEnabled() ? redactDisplayText(text) : text;
	return sanitizeAnsiForTui(redacted);
}

export {
	loadInitialTranscript,
	runAttachSubagentCli,
	TranscriptAccumulator,
	type AttachCliOptions,
	type InspectorRunView,
	type TranscriptEntry,
};

export interface InspectorScrollState {
	scrollOffset: number;
	autoFollow: boolean;
}

export interface InspectorOpenOptions {
	ctx: ExtensionContext;
	getRun: (runId: string) => InspectorRunView | undefined;
	runId: string;
	listRunIds?: () => string[];
	subscribeStream: (runId: string, listener: (event: RpcStreamEvent) => void) => () => void;
	onSteer: (runId: string, message: string) => Promise<boolean>;
	onAbort: (runId: string) => Promise<boolean>;
	initialScroll?: InspectorScrollState;
	onMount?: (controls: { close: () => void; getScrollState: () => InspectorScrollState; getRunId: () => string }) => void;
	onClose?: () => void;
}

function safeFg(theme: Theme | undefined, color: string, text: string): string {
	try {
		const fn = (theme as unknown as { fg?: (c: string, t: string) => string } | undefined)?.fg;
		return typeof fn === "function" ? fn.call(theme, color, text) : text;
	} catch {
		return text;
	}
}

function safeBg(theme: Theme | undefined, color: string, text: string): string {
	try {
		const fn = (theme as unknown as { bg?: (c: string, t: string) => string } | undefined)?.bg;
		return typeof fn === "function" ? fn.call(theme, color, text) : text;
	} catch {
		return text;
	}
}

function safeBold(theme: Theme | undefined, text: string): string {
	try {
		const fn = (theme as unknown as { bold?: (t: string) => string } | undefined)?.bold;
		return typeof fn === "function" ? fn.call(theme, text) : text;
	} catch {
		return text;
	}
}

function safeItalic(theme: Theme | undefined, text: string): string {
	try {
		const fn = (theme as unknown as { italic?: (t: string) => string } | undefined)?.italic;
		return typeof fn === "function" ? fn.call(theme, text) : text;
	} catch {
		return text;
	}
}

export function safeDim(theme: Theme | undefined, text: string): string {
	try {
		const fgFn = (theme as unknown as { fg?: (c: string, t: string) => string } | undefined)?.fg;
		if (typeof fgFn === "function") {
			return fgFn.call(theme, "dim", text);
		}
		const dimFn = (theme as unknown as { dim?: (t: string) => string } | undefined)?.dim;
		return typeof dimFn === "function" ? dimFn.call(theme, text) : text;
	} catch {
		return text;
	}
}

function safeUnderline(theme: Theme | undefined, text: string): string {
	try {
		const fn = (theme as unknown as { underline?: (t: string) => string } | undefined)?.underline;
		return typeof fn === "function" ? fn.call(theme, text) : text;
	} catch {
		return text;
	}
}

function safeStrikethrough(theme: Theme | undefined, text: string): string {
	try {
		const fn = (theme as unknown as { strikethrough?: (t: string) => string } | undefined)?.strikethrough;
		return typeof fn === "function" ? fn.call(theme, text) : text;
	} catch {
		return text;
	}
}

function buildMarkdownTheme(theme: Theme): MarkdownTheme {
	return {
		heading: (text) => safeBold(theme, safeFg(theme, "mdHeading", text)),
		link: (text) => safeUnderline(theme, safeFg(theme, "mdLink", text)),
		linkUrl: (text) => safeFg(theme, "mdLinkUrl", text),
		code: (text) => safeFg(theme, "mdCode", text),
		codeBlock: (text) => safeFg(theme, "mdCodeBlock", text),
		codeBlockBorder: (text) => safeFg(theme, "mdCodeBlockBorder", text),
		quote: (text) => safeItalic(theme, safeFg(theme, "mdQuote", text)),
		quoteBorder: (text) => safeFg(theme, "mdQuoteBorder", text),
		hr: (text) => safeFg(theme, "mdHr", text),
		listBullet: (text) => safeFg(theme, "mdListBullet", text),
		bold: (text) => safeBold(theme, text),
		italic: (text) => safeItalic(theme, text),
		strikethrough: (text) => safeStrikethrough(theme, text),
		underline: (text) => safeUnderline(theme, text),
		highlightCode: (code, lang) => {
			try {
				return highlightCode(code, lang);
			} catch {
				return code.split("\n");
			}
		},
	};
}

function formatDurationMs(ms: number): string {
	const totalSec = Math.max(0, Math.floor(ms / 1000));
	if (totalSec < 60) return `${totalSec}s`;
	const mins = Math.floor(totalSec / 60);
	const secs = totalSec % 60;
	if (mins < 60) return secs > 0 ? `${mins}m${secs}s` : `${mins}m`;
	const hrs = Math.floor(mins / 60);
	const remMins = mins % 60;
	return remMins > 0 ? `${hrs}h${remMins}m` : `${hrs}h`;
}

function resolveStatusKind(run: InspectorRunView | undefined): SubagentStatusKind {
	if (!run) return "waiting";
	switch (run.status) {
		case "running":
			if (run.activity?.phase === "starting") return "starting";
			if (run.activity?.phase === "waiting") return "waiting";
			return "active";
		case "starting":
			return "starting";
		case "queued":
			return "queued";
		case "interrupted":
			return "interrupted";
		case "completed":
			return "completed";
		case "failed":
			return "failed";
		case "cancelled":
			return "cancelled";
		case "active":
		case "waiting":
		case "stalled":
		case "question":
			return run.status;
		default:
			return "waiting";
	}
}

function formatStatusBadge(theme: Theme, run: InspectorRunView | undefined, spinnerTick: number): string {
	const kind = resolveStatusKind(run);
	const glyph = statusGlyph(kind, spinnerTick);
	const label = isAdaptiveHumanProgressEnabled() ? humanStatusLabel(kind) : run?.status ?? "unknown";
	return safeFg(theme, glyph.color, `${glyph.icon} ${label}`);
}

function padToWidth(line: string, width: number): string {
	const clipped = truncateToWidth(line, width);
	const pad = Math.max(0, width - visibleWidth(clipped));
	return pad > 0 ? `${clipped}${" ".repeat(pad)}` : clipped;
}

function tintCardLines(lines: string[], contentWidth: number, theme: Theme, bgToken: string): string[] {
	const out: string[] = [];
	for (const line of lines) {
		const wrapped = line ? wrapTextWithAnsi(line, Math.max(10, contentWidth)) : [""];
		const chunks = wrapped.length > 0 ? wrapped : [""];
		for (const chunk of chunks) {
			out.push(safeBg(theme, bgToken, padToWidth(chunk, contentWidth)));
		}
	}
	return out;
}

function renderTranscriptEntry(
	entry: TranscriptEntry,
	contentWidth: number,
	theme: Theme,
	mdTheme: MarkdownTheme,
	opts: { showThinking: boolean; expandTools: boolean; now: number },
): string[] {
	const safeWidth = Math.max(10, contentWidth);

	switch (entry.kind) {
		case "turn":
			return [safeDim(theme, `── turn ${entry.turn} ──`)];

		case "user": {
			const header = entry.isSteer
				? safeFg(theme, "accent", safeBold(theme, "↳ Steer:"))
				: safeFg(theme, "accent", safeBold(theme, "❯ User:"));
			const cleanText = inspectorText(entry.text);
			const bodyWidth = Math.max(10, safeWidth - 2);
			let renderedBody: string[];
			if (!cleanText.trim()) {
				renderedBody = [];
			} else {
				try {
					const md = new Markdown(cleanText, 0, 0, mdTheme);
					renderedBody = md.render(bodyWidth).map((l) => `  ${inspectorText(l)}`);
				} catch {
					renderedBody = wrapTextWithAnsi(cleanText, bodyWidth).map((l) => `  ${l}`);
				}
			}
			return tintCardLines([header, ...renderedBody], safeWidth, theme, "userMessageBg");
		}

		case "thinking": {
			const cleanText = inspectorText(entry.text);
			if (!cleanText.trim()) return [];
			const bodyWidth = Math.max(10, safeWidth - 2);
			if (!opts.showThinking) {
				const wrapped = wrapTextWithAnsi(cleanText, bodyWidth);
				const count = Math.max(1, wrapped.length);
				return [
					`${safeDim(theme, "▸")} ${safeItalic(theme, safeFg(theme, "thinkingText", `thinking (${count} lines — press t to expand)`))}`,
				];
			}
			const rail = safeDim(theme, "│");
			try {
				const md = new Markdown(cleanText, 0, 0, mdTheme, {
					color: (t) => safeFg(theme, "thinkingText", t),
					italic: true,
				});
				const rendered = md.render(bodyWidth);
				if (rendered.length > 0) {
					return rendered.map((line) => `${rail} ${inspectorText(line)}`);
				}
			} catch {
				// Fall back to plain wrapped thinking text below.
			}
			const wrapped = wrapTextWithAnsi(cleanText, bodyWidth);
			return wrapped.map((line) => `${rail} ${safeItalic(theme, safeFg(theme, "thinkingText", line))}`);
		}

		case "assistant": {
			const cleanText = inspectorText(entry.text);
			if (!cleanText.trim()) return [];
			try {
				const md = new Markdown(cleanText, 0, 0, mdTheme);
				return md.render(safeWidth).map((l) => inspectorText(l));
			} catch {
				return wrapTextWithAnsi(cleanText, safeWidth);
			}
		}

		case "tool": {
			const toolName = inspectorText(entry.toolName);
			const cleanArgs = entry.argsSummary ? inspectorText(entry.argsSummary) : "";
			const argsPart = cleanArgs ? ` ${safeFg(theme, "muted", cleanArgs)}` : "";
			if (entry.status === "running") {
				const durPart =
					entry.startedAt !== undefined ? ` ${safeDim(theme, `(${formatDurationMs(opts.now - entry.startedAt)})`)}` : "";
				const header = `${safeFg(theme, "accent", "⟳")} ${safeBold(theme, toolName)}${argsPart}${durPart}`;
				const cardLines: string[] = [header];
				if (entry.partialOutput) {
					const rawLines = inspectorText(entry.partialOutput).split("\n");
					const limit = opts.expandTools ? 500 : 6;
					const shown = rawLines.slice(-limit);
					const totalLines = entry.totalPartialLines ?? rawLines.length;
					if (totalLines > shown.length) {
						const earlier = totalLines - shown.length;
						const hint = opts.expandTools
							? `… +${earlier} earlier lines`
							: `… +${earlier} earlier lines (press o to expand)`;
						cardLines.push(`  ${safeDim(theme, hint)}`);
					}
					for (const raw of shown) {
						const wrapped = wrapTextWithAnsi(raw, Math.max(10, safeWidth - 2));
						for (const w of wrapped.length > 0 ? wrapped : [""]) {
							cardLines.push(`  ${safeFg(theme, "toolOutput", w)}`);
						}
					}
				}
				return tintCardLines(cardLines, safeWidth, theme, "toolPendingBg");
			}

			const isError = entry.status === "error";
			const icon = isError ? safeFg(theme, "error", "✗") : safeFg(theme, "success", "✓");
			const header = `${icon} ${safeBold(theme, toolName)}${argsPart}`;
			const cardLines: string[] = [header];
			if (entry.output) {
				const rawLines = inspectorText(entry.output).split("\n");
				const limit = opts.expandTools ? 500 : 6;
				const shown = rawLines.slice(0, limit);
				for (const raw of shown) {
					const wrapped = wrapTextWithAnsi(raw, Math.max(10, safeWidth - 2));
					for (const w of wrapped.length > 0 ? wrapped : [""]) {
						cardLines.push(`  ${safeFg(theme, isError ? "error" : "toolOutput", w)}`);
					}
				}
				const totalLines = entry.totalOutputLines ?? rawLines.length;
				if (totalLines > shown.length) {
					const remaining = totalLines - shown.length;
					const hint = opts.expandTools
						? `… +${remaining} more lines`
						: `… +${remaining} more lines (press o to expand)`;
					cardLines.push(`  ${safeDim(theme, hint)}`);
				}
			}
			return tintCardLines(cardLines, safeWidth, theme, isError ? "toolErrorBg" : "toolSuccessBg");
		}

		case "ui": {
			const method = inspectorText(entry.method);
			const title = entry.title ? inspectorText(entry.title) : "";
			return [
				`${safeFg(theme, "accent", `[ui:${method}]`)}${title ? ` ${safeFg(theme, "muted", title)}` : ""}`,
			];
		}

		case "system": {
			const color =
				entry.tone === "error"
					? "error"
					: entry.tone === "warning"
						? "warning"
						: entry.tone === "success"
							? "success"
							: "muted";
			return wrapTextWithAnsi(inspectorText(entry.text), safeWidth).map((l) => safeFg(theme, color, l));
		}
	}
}

export function createInspectorComponent(options: {
	tui: TUI;
	theme: Theme;
	keybindings: KeybindingsManager;
	done: () => void;
	getRun: (runId: string) => InspectorRunView | undefined;
	runId: string;
	listRunIds?: () => string[];
	subscribeStream: (runId: string, listener: (event: RpcStreamEvent) => void) => () => void;
	onSteer: (runId: string, message: string) => Promise<boolean>;
	onAbort: (runId: string) => Promise<boolean>;
	initialScroll?: InspectorScrollState;
	onMount?: (controls: { close: () => void; getScrollState: () => InspectorScrollState; getRunId: () => string }) => void;
	onClose?: () => void;
}): Component {
	const { tui, theme, keybindings, done, getRun } = options;
	let currentRunId = options.runId;
	let accumulator = new TranscriptAccumulator();
	const mdTheme = buildMarkdownTheme(theme);
	let scrollOffset = options.initialScroll?.scrollOffset ?? 0;
	let autoFollow = options.initialScroll?.autoFollow ?? true;
	let showThinking = true;
	let expandTools = false;
	let showFullTask = false;
	let showDetails = false;
	let steerMode = false;
	let steerBuffer = "";
	let statusBanner: string | undefined;
	let closed = false;
	let spinnerTick = 0;
	let ticker: ReturnType<typeof setInterval> | undefined;
	let loadGeneration = 0;
	let unsubscribe: (() => void) | undefined;
	let cachedWidth: number | undefined;
	let lastRenderWidth: number | undefined;
	let cachedLines: string[] | undefined;
	let bodyVersion = 0;
	let cachedBody:
		| {
				version: number;
				innerWidth: number;
				showThinking: boolean;
				expandTools: boolean;
				runningSec: number;
				lines: string[];
				entryOffsets: Array<{ entry: TranscriptEntry; lineIndex: number }>;
		  }
		| undefined;

	const invalidate = (): void => {
		cachedWidth = undefined;
		cachedLines = undefined;
	};

	const disarmTicker = (): void => {
		if (ticker !== undefined) {
			clearInterval(ticker);
			ticker = undefined;
		}
	};

	const armTicker = (): void => {
		disarmTicker();
		if (closed) return;
		const run = getRun(currentRunId);
		if (!run || !LIVE_STATUSES.has(run.status)) return;
		ticker = setInterval(() => {
			if (closed) {
				disarmTicker();
				return;
			}
			spinnerTick = (spinnerTick + 1) % SPINNER_FRAMES.length;
			const current = getRun(currentRunId);
			if (!current || !LIVE_STATUSES.has(current.status)) {
				disarmTicker();
			}
			invalidate();
			tui.requestRender();
		}, 1000);
		ticker.unref?.();
	};

	const getOrderedRunIds = (): string[] => {
		const listed = options.listRunIds?.();
		if (!listed || listed.length === 0) return [currentRunId];
		if (listed.includes(currentRunId)) return listed;
		return [currentRunId, ...listed];
	};

	const closeOverlay = (): void => {
		if (closed) return;
		closed = true;
		disarmTicker();
		unsubscribe?.();
		unsubscribe = undefined;
		options.onClose?.();
		done();
	};

	const attachToRun = (targetRunId: string, attachOpts?: { initialScroll?: InspectorScrollState }): void => {
		unsubscribe?.();
		unsubscribe = undefined;
		disarmTicker();
		loadGeneration += 1;
		const myGen = loadGeneration;

		currentRunId = targetRunId;
		accumulator = new TranscriptAccumulator();
		steerMode = false;
		steerBuffer = "";
		statusBanner = undefined;
		bodyVersion += 1;
		cachedBody = undefined;

		const targetRun = getRun(targetRunId);
		const isTargetLive = targetRun ? LIVE_STATUSES.has(targetRun.status) : false;
		if (attachOpts?.initialScroll) {
			scrollOffset = attachOpts.initialScroll.scrollOffset;
			autoFollow = attachOpts.initialScroll.autoFollow;
		} else {
			autoFollow = isTargetLive;
			scrollOffset = 0;
		}

		let initialLoaded = false;
		const bufferedLiveEvents: RpcStreamEvent[] = [];

		unsubscribe = options.subscribeStream(targetRunId, (ev) => {
			if (closed || myGen !== loadGeneration) return;
			if (!initialLoaded) {
				bufferedLiveEvents.push(ev);
				return;
			}
			if (accumulator.applyRecord(ev.record)) {
				bodyVersion += 1;
				invalidate();
				tui.requestRender();
			}
		});

		if (targetRun) {
			const finishInitialLoad = () => {
				if (closed || myGen !== loadGeneration) return;
				initialLoaded = true;
				for (const ev of bufferedLiveEvents.splice(0)) {
					accumulator.applyRecord(ev.record);
				}
				bodyVersion += 1;
				invalidate();
				tui.requestRender();
			};
			void loadInitialTranscript(targetRun, accumulator).then(finishInitialLoad).catch(finishInitialLoad);
		} else {
			initialLoaded = true;
		}

		armTicker();
	};

	attachToRun(currentRunId, { initialScroll: options.initialScroll });

	options.onMount?.({
		close: closeOverlay,
		getScrollState: () => ({ scrollOffset, autoFollow }),
		getRunId: () => currentRunId,
	});

	const detailLinesFor = (run: InspectorRunView | undefined, innerWidth: number): string[] => {
		if (!isAdaptiveHumanProgressEnabled()) return [];
		const width = Math.max(10, innerWidth);
		const progress = run ? humanProgressForRun(run as never) : undefined;
		if (!showDetails) {
			// Short single-step work stays brief: `d details` in the footer still
			// opens the same bounded panel, without spending a subheader row on a
			// hint. Delegated/non-trivial work keeps the one-step drilldown visible.
			if (progress?.short && !progress.delegated) return [];
			return [safeFg(theme, "muted", "▸ details (press d to expand)")];
		}
		const details = progress?.details ?? ["status: unknown"];
		const wrapped: string[] = [];
		for (const line of details) {
			for (const chunk of wrapTextWithAnsi(line, width)) wrapped.push(safeFg(theme, "muted", chunk));
		}
		return [safeFg(theme, "accent", "▾ details (press d to collapse)"), ...wrapped];
	};

	const subHeaderLinesFor = (run: InspectorRunView | undefined, innerWidth: number): string[] => {
		const rawTask = inspectorText(run?.task ?? "");
		const taskLines = (() => {
			if (!showFullTask) {
				return [rawTask.replace(/\s+/g, " ").trim()];
			}
			if (!rawTask.trim()) return [""];
			const width = Math.max(10, innerWidth);
			try {
				const md = new Markdown(rawTask, 0, 0, mdTheme, {
					color: (t) => safeFg(theme, "muted", t),
				});
				const rendered = md.render(width).map((l) => inspectorText(l));
				return rendered.length > 0 ? rendered : [""];
			} catch {
				const wrapped = wrapTextWithAnsi(rawTask, width).map((l) => safeFg(theme, "muted", l));
				return wrapped.length > 0 ? wrapped : [""];
			}
		})();
		return [...taskLines, ...detailLinesFor(run, innerWidth)];
	};

	const terminalTotalInnerRows = (): number => {
		const rows = (tui as unknown as { terminal?: { rows?: number } }).terminal?.rows ?? 30;
		return Math.max(8, Math.floor(rows * 0.9) - 5);
	};

	const maxSubHeaderLinesForTerminal = (): number => {
		return Math.max(1, terminalTotalInnerRows() - 4);
	};

	const bodyHeightForTerminal = (subHeaderCount = 1): number => {
		const totalInner = terminalTotalInnerRows();
		const usedSub = Math.min(subHeaderCount, maxSubHeaderLinesForTerminal());
		return Math.max(4, totalInner - usedSub);
	};

	const buildWrappedBody = (
		contentWidth: number,
		now = Date.now(),
	): { lines: string[]; entryOffsets: Array<{ entry: TranscriptEntry; lineIndex: number }> } => {
		const entries = accumulator.getEntries();
		const hasRunningTool = entries.some((e) => e.kind === "tool" && e.status === "running");
		const runningSec = hasRunningTool ? Math.floor(now / 1000) : 0;

		if (
			cachedBody &&
			cachedBody.version === bodyVersion &&
			cachedBody.innerWidth === contentWidth &&
			cachedBody.showThinking === showThinking &&
			cachedBody.expandTools === expandTools &&
			cachedBody.runningSec === runningSec
		) {
			return { lines: cachedBody.lines, entryOffsets: cachedBody.entryOffsets };
		}

		const entryOffsets: Array<{ entry: TranscriptEntry; lineIndex: number }> = [];
		let lines: string[];
		if (entries.length === 0) {
			const flat = accumulator.getFlatLines();
			const wrapped: string[] = [];
			for (const line of flat) {
				if (!line) {
					wrapped.push("");
					continue;
				}
				const chunks = wrapTextWithAnsi(inspectorText(line), Math.max(10, contentWidth));
				if (chunks.length === 0) wrapped.push("");
				else wrapped.push(...chunks);
			}
			lines = wrapped;
		} else {
			const out: string[] = [];
			for (const entry of entries) {
				const blockLines = renderTranscriptEntry(entry, contentWidth, theme, mdTheme, {
					showThinking,
					expandTools,
					now,
				});
				if (blockLines.length === 0) continue;
				if (out.length > 0 && out[out.length - 1] !== "") {
					out.push("");
				}
				entryOffsets.push({ entry, lineIndex: out.length });
				out.push(...blockLines);
			}
			lines = out;
		}

		cachedBody = {
			version: bodyVersion,
			innerWidth: contentWidth,
			showThinking,
			expandTools,
			runningSec,
			lines,
			entryOffsets,
		};
		return { lines, entryOffsets };
	};

	return {
		invalidate,
		render(width: number): string[] {
			lastRenderWidth = width;
			if (cachedLines && cachedWidth === width) return cachedLines;
			cachedWidth = width;
			const now = Date.now();
			const innerWidth = Math.max(20, width - 4);
			const run = getRun(currentRunId);
			const orderedIds = getOrderedRunIds();
			const runIndex = orderedIds.indexOf(currentRunId);
			const indexBadge = orderedIds.length > 1 ? ` [${(runIndex >= 0 ? runIndex : 0) + 1}/${orderedIds.length}]` : "";
			const adaptive = isAdaptiveHumanProgressEnabled();
			const runLabel = formatRunLabel(
				inspectorText(currentRunId),
				run?.role ? inspectorText(run.role) : undefined,
			);
			const model = inspectorText(run?.model ?? (adaptive ? "unknown" : "default"));
			const turns = adaptive
				? run?.usage && Number.isFinite(run.usage.turns)
					? String(run.usage.turns)
					: "unknown"
				: String(run?.usage?.turns ?? 0);
			const turnsText = adaptive ? `turns ${turns}` : `t${turns}`;
			const startMs = run?.startedAt ?? run?.createdAt ?? now;
			const endMs = run?.finishedAt ?? now;
			const elapsed = formatDurationMs(endMs - startMs);
			const cost = run?.usage?.cost;
			const costText = adaptive
				? ` · cost ${run?.usage && cost !== null && cost !== undefined && Number.isFinite(cost) ? `$${cost.toFixed(4)}` : "unknown"}`
				: run?.usage
					? cost === null || cost === undefined
						? " · cost unknown"
						: ` · $${cost.toFixed(4)}`
					: "";
			const phaseText = run?.activity?.toolName
				? ` · ${inspectorText(run.activity.phase ?? "tool")}(${inspectorText(run.activity.toolName)})`
				: run?.activity?.phase
					? ` · ${inspectorText(run.activity.phase)}`
					: "";
			const followBadge = autoFollow ? safeFg(theme, "success", "[FOLLOW]") : safeFg(theme, "warning", "[PAUSED]");
			const statusBadge = formatStatusBadge(theme, run, spinnerTick);

			const headerText = `${safeBold(theme, runLabel)}${indexBadge} (${model}) · ${statusBadge}${phaseText} · ${turnsText} · ${elapsed}${costText} · ${followBadge}`;
			const subHeaderLines = subHeaderLinesFor(run, innerWidth);

			const { lines: bodyLines } = buildWrappedBody(innerWidth, now);
			const isLive = run ? LIVE_STATUSES.has(run.status) : false;
			const switchHint = orderedIds.length > 1 ? " · Tab/[] run" : "";
			const detailsHint = adaptive ? ` · d ${showDetails ? "hide" : "details"}` : "";
			const footerTextFor = (bodyHeight: number, offset: number): string => {
				const rangeText = `[${bodyLines.length === 0 ? 0 : offset + 1}-${Math.min(bodyLines.length, offset + bodyHeight)}/${bodyLines.length}]`;
				return steerMode
					? `Steer> ${inspectorText(steerBuffer)}█  (Enter send · Esc cancel)`
					: statusBanner
						? inspectorText(statusBanner)
						: isLive
							? `↑/↓${switchHint} · p task · t think · o tools · e err · n tool${detailsHint} · s steer · K abort · Esc  ${rangeText}`
							: `↑/↓${switchHint} · p task · t think · o tools · e err · n tool${detailsHint} · Esc  ${rangeText}`;
			};
			let bodyHeight = bodyHeightForTerminal(subHeaderLines.length);
			let footerLines = wrapTextWithAnsi(footerTextFor(bodyHeight, scrollOffset), innerWidth);
			for (let attempt = 0; attempt < 2; attempt += 1) {
				const extraFooterRows = Math.max(0, footerLines.length - 1);
				bodyHeight = Math.max(4, bodyHeightForTerminal(subHeaderLines.length) - extraFooterRows);
				const maxScroll = Math.max(0, bodyLines.length - bodyHeight);
				if (autoFollow) scrollOffset = maxScroll;
				else scrollOffset = Math.max(0, Math.min(scrollOffset, maxScroll));
				footerLines = wrapTextWithAnsi(footerTextFor(bodyHeight, scrollOffset), innerWidth);
			}
			const maxScroll = Math.max(0, bodyLines.length - bodyHeight);
			if (autoFollow) scrollOffset = maxScroll;
			else scrollOffset = Math.max(0, Math.min(scrollOffset, maxScroll));
			const visible = bodyLines.slice(scrollOffset, scrollOffset + bodyHeight);
			while (visible.length < bodyHeight) visible.push("");

			const borderColor = (text: string): string => safeFg(theme, "borderAccent", text);
			const mutedBorder = (text: string): string => safeFg(theme, "borderMuted", text);

			const truncatedHeader = truncateToWidth(headerText, Math.max(10, width - 6));
			const titlePrefix = `${borderColor("╭─")} ${truncatedHeader} ${borderColor("─")}`;
			const topFillLen = Math.max(0, width - 1 - visibleWidth(titlePrefix));
			const borderTop = `${titlePrefix}${borderColor("─".repeat(topFillLen) + "╮")}`;

			const leftBorder = borderColor("│");
			const rightBorder = borderColor("│");

			const maxSubHeaderLines = maxSubHeaderLinesForTerminal();
			const clippedSubLines = subHeaderLines.slice(0, maxSubHeaderLines);
			const subHeaderRows = clippedSubLines.map(
				(line) => `${leftBorder} ${padToWidth(showFullTask ? line : safeFg(theme, "muted", line), innerWidth)} ${rightBorder}`,
			);
			const divider = mutedBorder(`├${"─".repeat(Math.max(1, width - 2))}┤`);

			const hasScrollbar = bodyLines.length > bodyHeight;
			const thumbSize = hasScrollbar ? Math.max(1, Math.round((bodyHeight / bodyLines.length) * bodyHeight)) : bodyHeight;
			const thumbTop =
				hasScrollbar && maxScroll > 0
					? Math.min(bodyHeight - thumbSize, Math.round((scrollOffset / maxScroll) * (bodyHeight - thumbSize)))
					: 0;

			const bodyFramed = visible.map((line, i) => {
				const padded = padToWidth(line, innerWidth);
				if (!hasScrollbar) {
					return `${leftBorder} ${padded} ${rightBorder}`;
				}
				const isThumb = i >= thumbTop && i < thumbTop + thumbSize;
				const scrollChar = isThumb ? safeFg(theme, "accent", "┃") : safeDim(theme, "│");
				return `${leftBorder} ${padded}${scrollChar}${rightBorder}`;
			});

			const footerRows = footerLines.map(
				(line) => `${leftBorder} ${padToWidth(safeFg(theme, "accent", line), innerWidth)} ${rightBorder}`,
			);
			const borderBottom = borderColor(`╰${"─".repeat(Math.max(1, width - 2))}╯`);

			cachedLines = [
				truncateToWidth(borderTop, width),
				...subHeaderRows.map((l) => truncateToWidth(l, width)),
				truncateToWidth(divider, width),
				...bodyFramed.map((l) => truncateToWidth(l, width)),
				truncateToWidth(divider, width),
				...footerRows.map((l) => truncateToWidth(l, width)),
				truncateToWidth(borderBottom, width),
			];
			return cachedLines;
		},

		handleInput(data: string): void {
			if (closed) return;
			const run = getRun(currentRunId);
			const isLive = run ? LIVE_STATUSES.has(run.status) : false;

			if (steerMode) {
				if (data === "\x1b" || keybindings.matches(data, "tui.select.cancel")) {
					steerMode = false;
					steerBuffer = "";
					invalidate();
					tui.requestRender();
					return;
				}
				if (data === "\r" || data === "\n" || keybindings.matches(data, "tui.select.confirm")) {
					const msg = steerBuffer.trim();
					steerMode = false;
					steerBuffer = "";
					if (msg) {
						accumulator.pushNote(`[steer] ${msg}`);
						bodyVersion += 1;
						autoFollow = true;
						const myGen = loadGeneration;
						void options
							.onSteer(currentRunId, msg)
							.then((ok) => {
								if (!ok && !closed && myGen === loadGeneration) {
									statusBanner = "Run is no longer live; steer not sent.";
									invalidate();
									tui.requestRender();
								}
							})
							.catch((err) => {
								if (!closed && myGen === loadGeneration) {
									statusBanner = `Steer failed: ${err instanceof Error ? err.message : String(err)}`;
									invalidate();
									tui.requestRender();
								}
							});
					}
					invalidate();
					tui.requestRender();
					return;
				}
				if (data === "\x7f" || data === "\b" || matchesKey(data, Key.backspace)) {
					steerBuffer = steerBuffer.slice(0, -1);
					invalidate();
					tui.requestRender();
					return;
				}
				if (data.length >= 1 && !data.startsWith("\x1b") && data.charCodeAt(0) >= 32) {
					steerBuffer += data;
					invalidate();
					tui.requestRender();
				}
				return;
			}

			// View mode
			if (data === "\x1b" || data === "q" || keybindings.matches(data, "tui.select.cancel")) {
				closeOverlay();
				return;
			}

			if (data === "\t" || matchesKey(data, Key.tab) || data === "]") {
				const ids = getOrderedRunIds();
				if (ids.length > 1) {
					const idx = ids.indexOf(currentRunId);
					const nextId = ids[((idx >= 0 ? idx : 0) + 1) % ids.length]!;
					if (nextId !== currentRunId) {
						attachToRun(nextId);
						invalidate();
						tui.requestRender();
					}
				}
				return;
			}

			if (data === "\x1b[Z" || matchesKey(data, Key.shift("tab")) || data === "[") {
				const ids = getOrderedRunIds();
				if (ids.length > 1) {
					const idx = ids.indexOf(currentRunId);
					const prevId = ids[((idx >= 0 ? idx : 0) - 1 + ids.length) % ids.length]!;
					if (prevId !== currentRunId) {
						attachToRun(prevId);
						invalidate();
						tui.requestRender();
					}
				}
				return;
			}

			if (data === "t") {
				showThinking = !showThinking;
				invalidate();
				tui.requestRender();
				return;
			}

			if (data === "o") {
				expandTools = !expandTools;
				invalidate();
				tui.requestRender();
				return;
			}

			if (data === "p") {
				showFullTask = !showFullTask;
				invalidate();
				tui.requestRender();
				return;
			}

			if (isAdaptiveHumanProgressEnabled() && data === "d") {
				showDetails = !showDetails;
				invalidate();
				tui.requestRender();
				return;
			}

			if (isLive && (data === "s" || data === "\r" || data === "\n")) {
				steerMode = true;
				steerBuffer = "";
				statusBanner = undefined;
				invalidate();
				tui.requestRender();
				return;
			}

			if (isLive && (data === "K" || data === "\x03" || matchesKey(data, Key.ctrl("c")))) {
				statusBanner = "Abort requested...";
				invalidate();
				tui.requestRender();
				const myGen = loadGeneration;
				void options
					.onAbort(currentRunId)
					.then((ok) => {
						if (!ok && !closed && myGen === loadGeneration) {
							statusBanner = "Run is no longer live; abort not sent.";
							invalidate();
							tui.requestRender();
						}
					})
					.catch((err) => {
						if (!closed && myGen === loadGeneration) {
							statusBanner = `Abort failed: ${err instanceof Error ? err.message : String(err)}`;
							invalidate();
							tui.requestRender();
						}
					});
				return;
			}

			const subHeaderCount = subHeaderLinesFor(run, Math.max(20, (lastRenderWidth ?? 100) - 4)).length;
			const bodyHeight = bodyHeightForTerminal(subHeaderCount);
			const overlayWidth =
				lastRenderWidth ??
				Math.floor(((tui as unknown as { terminal?: { columns?: number } }).terminal?.columns ?? 100) * 0.92);
			const innerWidth = Math.max(20, overlayWidth - 4);
			const { lines: wrappedBodyLines, entryOffsets } = buildWrappedBody(innerWidth);
			const totalLines = wrappedBodyLines.length;
			const maxScroll = Math.max(0, totalLines - bodyHeight);

			if (data === "e" || data === "n") {
				const isMatch =
					data === "e"
						? (entry: TranscriptEntry) =>
								(entry.kind === "tool" && entry.status === "error") ||
								(entry.kind === "system" && entry.tone === "error")
						: (entry: TranscriptEntry) => entry.kind === "tool";
				const targets = entryOffsets.filter((o) => isMatch(o.entry)).map((o) => o.lineIndex);
				if (targets.length > 0) {
					const next = targets.find((lineIdx) => Math.min(maxScroll, lineIdx) > scrollOffset) ?? targets[0]!;
					autoFollow = false;
					scrollOffset = Math.min(maxScroll, next);
					invalidate();
					tui.requestRender();
				}
				return;
			}

			if (data === "k" || matchesKey(data, Key.up) || keybindings.matches(data, "tui.select.up")) {
				autoFollow = false;
				scrollOffset = Math.max(0, scrollOffset - 1);
				invalidate();
				tui.requestRender();
				return;
			}
			if (data === "j" || matchesKey(data, Key.down) || keybindings.matches(data, "tui.select.down")) {
				scrollOffset = Math.min(maxScroll, scrollOffset + 1);
				if (scrollOffset >= maxScroll) autoFollow = true;
				invalidate();
				tui.requestRender();
				return;
			}
			if (matchesKey(data, Key.pageUp)) {
				autoFollow = false;
				scrollOffset = Math.max(0, scrollOffset - bodyHeight);
				invalidate();
				tui.requestRender();
				return;
			}
			if (matchesKey(data, Key.pageDown)) {
				scrollOffset = Math.min(maxScroll, scrollOffset + bodyHeight);
				if (scrollOffset >= maxScroll) autoFollow = true;
				invalidate();
				tui.requestRender();
				return;
			}
			if (data === "g" || matchesKey(data, Key.home)) {
				autoFollow = false;
				scrollOffset = 0;
				invalidate();
				tui.requestRender();
				return;
			}
			if (data === "G" || matchesKey(data, Key.end)) {
				autoFollow = true;
				scrollOffset = maxScroll;
				invalidate();
				tui.requestRender();
			}
		},
	};
}

export async function openSubagentInspector(options: InspectorOpenOptions): Promise<void> {
	const { ctx } = options;
	if (ctx.mode !== "tui" || !ctx.hasUI) return;
	await ctx.ui.custom<void>(
		(tui, theme, keybindings, done) =>
			createInspectorComponent({
				tui,
				theme,
				keybindings,
				done,
				getRun: options.getRun,
				runId: options.runId,
				listRunIds: options.listRunIds,
				subscribeStream: options.subscribeStream,
				onSteer: options.onSteer,
				onAbort: options.onAbort,
				initialScroll: options.initialScroll,
				onMount: options.onMount,
				onClose: options.onClose,
			}),
		{
			overlay: true,
			overlayOptions: {
				anchor: "center",
				width: "92%",
				maxHeight: "90%",
			},
		},
	);
}
