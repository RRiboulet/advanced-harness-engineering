// Live status widget controller for one parent runtime instance.
//
// Owns the per-run display classifier state, the TUI widget installation and
// render ticker, and the status row ordering used by the widget, picker and
// highest-priority shortcut. It is presentation-only: rendering cannot settle,
// wake, fail, cancel or interrupt a run, and non-TUI modes retain no display
// state or ticker.

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

import type { RunRecord } from "../domain/run.ts";
import { holdsChild } from "../domain/run.ts";
import type { PlanRecord } from "../plan.ts";
import {
	advanceStatusState,
	classifyStatus,
	createStatusState,
	humanStatusLabel,
	isAdaptiveHumanProgressEnabled,
	observeStatus,
	statusDetail,
	withRunStatus,
	type LiveRunStatus,
	type StatusObservation,
	type SubagentStatusKind,
	type SubagentStatusState,
} from "../status.ts";
import { formatRunLabel } from "../tui-format.ts";
import { createStatusWidget, type PlanHeaderSummary, type StatusRow } from "../widget.ts";
import { redactDisplayText } from "./redaction.ts";
import { formatDuration } from "./run-view.ts";

const WIDGET_ACTIVE_TICK_MS = 200;
const WIDGET_IDLE_TICK_MS = 1_000;
const WIDGET_KEY = "subagent-status";

export interface RunLookup {
	get(id: string): RunRecord | undefined;
	values(): IterableIterator<RunRecord>;
}

export interface StatusWidgetControllerOptions {
	stallAfterMs: number;
	toolStallAfterMs: number;
	getRuns(): RunLookup;
	getPlan(id: string): PlanRecord | undefined;
	hasPlan(id: string): boolean;
	hasCurrentSessionRun(id: string): boolean;
	getSessionContext(): ExtensionContext | undefined;
	isShuttingDown(): boolean;
	openInspector(runId: string): Promise<void>;
	startRefresh(callback: () => void, intervalMs: number): () => void;
}

export interface StatusWidgetController {
	setStatusUi(ctx: ExtensionContext): void;
	getStatusUi(): ExtensionContext | undefined;
	observeRunStatus(run: RunRecord, observation: StatusObservation): void;
	forgetRunStatus(runId: string): void;
	refreshStatusWidget(now?: number): void;
	highestPriorityRun(now?: number): RunRecord | undefined;
	listRunIdOrder(now?: number): string[];
	shutdown(): void;
}

export function createStatusWidgetController(
	options: StatusWidgetControllerOptions,
): StatusWidgetController {
	const statusStates = new Map<string, SubagentStatusState>();
	// The TUI driving our widget, captured when pi installs it. Only ever set in
	// TUI mode: RPC drops component factories, so there is no TUI to poke there.
	let widgetTui: { requestRender: () => void } | undefined;
	// Stopping the ticker, not the timer handle: see startRepeatingRefresh.
	let widgetTimer: (() => void) | undefined;
	let widgetTimerIntervalMs: number | undefined;
	let spinnerTick = 0;
	// The context that owns the widget. Held so the ticker can clear the widget
	// when the last run finishes; TUI-only, and dropped at shutdown.
	let statusUi: ExtensionContext | undefined;
	let widgetInstalled = false;

	const statusPriority = (kind: SubagentStatusKind): number => {
		switch (kind) {
			case "active":
			case "starting":
			case "waiting":
			case "question":
			case "stalled":
				return 0;
			case "queued":
				return 1;
			case "interrupted":
				return 2;
			case "failed":
				return 3;
			case "completed":
			case "cancelled":
				return 4;
		}
	};

	const statusStateFor = (run: RunRecord): SubagentStatusState => {
		const runStatus = run.status as LiveRunStatus;
		const existing = statusStates.get(run.id);
		if (!existing) {
			// A queued run has no startedAt yet, so its clock starts when it was asked
			// for: the widget then shows how long it has been waiting for a slot.
			return createStatusState({
				runStatus,
				startTimeMs: run.startedAt ?? run.createdAt,
				stallAfterMs: options.stallAfterMs,
				toolStallAfterMs: options.toolStallAfterMs,
			});
		}
		// A run's elapsed time means what subagent_status says it means:
		// time since it STARTED. While it was queued there was nothing to time, so the
		// clock is re-based when it finally starts — otherwise the widget would count
		// the queue wait forever and two surfaces would disagree on one number.
		if (existing.runStatus === "queued" && runStatus !== "queued" && run.startedAt !== undefined) {
			return withRunStatus({ ...existing, startTimeMs: run.startedAt }, runStatus);
		}
		return withRunStatus(existing, runStatus);
	};

	const isPlanChildVisibleKind = (kind: SubagentStatusKind): boolean =>
		kind === "active" ||
		kind === "starting" ||
		kind === "waiting" ||
		kind === "question" ||
		kind === "stalled" ||
		kind === "failed" ||
		kind === "interrupted";

	const toWidgetRunEntry = (run: RunRecord, now: number): { row: StatusRow; priority: number; sortTime: number } => {
		const adaptive = isAdaptiveHumanProgressEnabled();
		if (holdsChild(run.status)) {
			// classifyStatus, not advanceStatusState: the stored state is already
			// advanced by refreshStatusWidget, and rendering must not move it.
			const snapshot = classifyStatus(statusStates.get(run.id) ?? statusStateFor(run), now);
			const priority = statusPriority(snapshot.kind);
			return {
				row: {
					runId: run.id,
					id: run.id.slice(0, 8),
					role: run.role,
					task: run.task,
					kind: snapshot.kind,
					elapsedText: snapshot.elapsedText,
					detail: statusDetail(snapshot),
					planId: run.planId,
				},
				priority,
				sortTime: run.createdAt,
			};
		}
		const kind = run.status as SubagentStatusKind;
		return {
			row: {
				runId: run.id,
				id: run.id.slice(0, 8),
				role: run.role,
				task: run.task,
				kind,
				elapsedText: formatDuration(run.startedAt ?? run.createdAt, run.finishedAt) ?? "0s",
				detail: adaptive ? humanStatusLabel(kind) : run.status,
				planId: run.planId,
			},
			priority: statusPriority(kind),
			sortTime: run.finishedAt ?? run.createdAt,
		};
	};

	const compareWidgetEntries = (
		a: { priority: number; sortTime: number },
		b: { priority: number; sortTime: number },
	): number => {
		if (a.priority !== b.priority) return a.priority - b.priority;
		// Live runs (priority 0-2): oldest first; settled runs (3-4): newest first.
		return a.priority <= 2 ? a.sortTime - b.sortTime : b.sortTime - a.sortTime;
	};

	const liveRuns = (): RunRecord[] =>
		[...options.getRuns().values()]
			.filter((run) => holdsChild(run.status))
			.sort((a, b) => {
				// Interrupted last: a positive value puts `a` after `b`.
				const settled = Number(a.status === "interrupted") - Number(b.status === "interrupted");
				return settled !== 0 ? settled : a.createdAt - b.createdAt;
			});

	const highestPriorityRun = (now = Date.now()): RunRecord | undefined => {
		const entries = [...options.getRuns().values()].map((run) => ({
			run,
			...toWidgetRunEntry(run, now),
		}));
		entries.sort(compareWidgetEntries);
		return entries[0]?.run;
	};

	const listRunIdOrder = (now = Date.now()): string[] => {
		const entries = [...options.getRuns().values()].map((run) => ({
			id: run.id,
			...toWidgetRunEntry(run, now),
		}));
		entries.sort(compareWidgetEntries);
		return entries.map((entry) => entry.id);
	};

	const statusRows = (now: number): StatusRow[] => {
		const candidateRuns = [...options.getRuns().values()].filter(
			(run) =>
				holdsChild(run.status) ||
				(options.hasCurrentSessionRun(run.id) && (run.deliveryState ?? "unconsumed") !== "consumed"),
		);

		const standaloneGroups: Array<{ priority: number; sortTime: number; rows: StatusRow[] }> = [];
		const planRuns = new Map<string, RunRecord[]>();

		for (const run of candidateRuns) {
			if (run.planId && options.hasPlan(run.planId)) {
				const list = planRuns.get(run.planId) ?? [];
				list.push(run);
				planRuns.set(run.planId, list);
			} else {
				const entry = toWidgetRunEntry(run, now);
				standaloneGroups.push({
					priority: entry.priority,
					sortTime: entry.sortTime,
					rows: [entry.row],
				});
			}
		}

		const planGroups: Array<{ priority: number; sortTime: number; rows: StatusRow[] }> = [];
		for (const [planId, groupRuns] of planRuns.entries()) {
			const plan = options.getPlan(planId)!;
			let done = 0;
			let failed = 0;
			let active = 0;
			let queued = 0;
			let cancelled = 0;
			for (const step of plan.steps) {
				if (step.status === "completed") {
					done += 1;
				} else if (step.status === "failed") {
					failed += 1;
				} else if (step.status === "cancelled") {
					cancelled += 1;
				} else if (step.status === "pending") {
					queued += 1;
				} else if (step.status === "running") {
					const latestRunId = step.runIds.at(-1);
					const stepRun = latestRunId ? options.getRuns().get(latestRunId) : undefined;
					if (stepRun?.status === "queued") queued += 1;
					else active += 1;
				}
			}

			const headerKind: SubagentStatusKind =
				plan.status === "cancelled" || (cancelled > 0 && active === 0 && failed === 0 && queued === 0)
					? "cancelled"
					: failed > 0
						? "failed"
						: active > 0
							? "active"
							: done === plan.steps.length
								? "completed"
								: "queued";
			const headerSummary: PlanHeaderSummary = {
				planId,
				done,
				total: plan.steps.length,
				active,
				queued,
				failed,
				cancelled,
			};
			const headerRow: StatusRow = {
				runId: "",
				id: planId.slice(0, 8),
				task: "",
				kind: headerKind,
				elapsedText: "",
				detail: "",
				planId,
				planHeader: headerSummary,
			};

			const childEntries = groupRuns
				.map((run) => toWidgetRunEntry(run, now))
				.filter((entry) => isPlanChildVisibleKind(entry.row.kind))
				.sort(compareWidgetEntries);

			const childRows: StatusRow[] = childEntries.map((entry) => ({
				...entry.row,
				indent: true,
			}));

			const topPriority = childEntries[0]?.priority ?? statusPriority(headerKind);
			const topSortTime = childEntries[0]?.sortTime ?? plan.createdAt;
			planGroups.push({
				priority: topPriority,
				sortTime: topSortTime,
				rows: [headerRow, ...childRows],
			});
		}

		const allGroups = [...standaloneGroups, ...planGroups].sort(compareWidgetEntries);
		return allGroups.flatMap((group) => group.rows);
	};

	const stopWidgetTimer = (): void => {
		widgetTimer?.();
		widgetTimer = undefined;
		widgetTimerIntervalMs = undefined;
	};

	const clearWidget = (): void => {
		stopWidgetTimer();
		widgetTui = undefined;
		if (!widgetInstalled) return;
		widgetInstalled = false;
		statusUi?.ui.setWidget(WIDGET_KEY, undefined);
	};

	/**
	 * Start or adjust the render ticker, once there is something to show.
	 *
	 * Uses 200 ms while any live run is active or starting (driving the Braille
	 * spinner), and 1000 ms otherwise (e.g. queued or interrupted). Stopped as
	 * soon as no run is live, keeping an idle session's event loop empty.
	 */
	const startWidgetTimer = (intervalMs: number): void => {
		// Only TUI can render this, and installWidget is a no-op elsewhere, so a
		// ticker in RPC or print would be a timer that re-renders nothing.
		if (options.isShuttingDown() || statusUi?.mode !== "tui") return;
		if (widgetTimer && widgetTimerIntervalMs === intervalMs) return;
		stopWidgetTimer();
		widgetTimerIntervalMs = intervalMs;
		widgetTimer = options.startRefresh(() => refreshStatusWidget(), intervalMs);
	};

	const openRunPicker = async (): Promise<void> => {
		const uiCtx = options.getSessionContext() ?? statusUi;
		if (!uiCtx || uiCtx.mode !== "tui" || !uiCtx.hasUI || options.isShuttingDown()) return;
		const now = Date.now();
		const pickerEntries = [...options.getRuns().values()]
			.map((run) => ({ run, ...toWidgetRunEntry(run, now) }))
			.sort(compareWidgetEntries);
		if (pickerEntries.length === 0) {
			uiCtx.ui.notify("No subagent runs found.", "info");
			return;
		}
		const adaptive = isAdaptiveHumanProgressEnabled();
		const kindForPicker = (run: RunRecord): SubagentStatusKind => {
			if (run.status !== "running") return run.status as SubagentStatusKind;
			if (run.activity?.phase === "starting") return "starting";
			if (run.activity?.phase === "waiting") return "waiting";
			return "active";
		};
		const labels = pickerEntries.map(({ run }) => {
			const task = run.task.replace(/\s+/g, " ").trim().slice(0, 60);
			const statusLabel = adaptive ? humanStatusLabel(kindForPicker(run)) : run.status;
			const role = adaptive && run.role ? redactDisplayText(run.role) : run.role;
			return `${formatRunLabel(run.id, role)} (${run.id.slice(0, 8)}) [${statusLabel}] — ${adaptive ? redactDisplayText(task) : task}`;
		});
		const chosen = await uiCtx.ui.select("Inspect subagent run", labels);
		if (!chosen) return;
		const idx = labels.indexOf(chosen);
		if (idx >= 0) {
			await options.openInspector(pickerEntries[idx]!.run.id);
		}
	};

	const installWidget = (): void => {
		if (!statusUi || statusUi.mode !== "tui" || widgetInstalled) return;
		statusUi.ui.setWidget(
			WIDGET_KEY,
			createStatusWidget({
				getRows: () => statusRows(Date.now()),
				getSpinnerTick: () => spinnerTick,
				onCreate: (tui) => {
					widgetTui = tui;
				},
				onRowClick: (row) => {
					void options.openInspector(row.runId).catch((error) => {
						statusUi?.ui.notify(
							`Could not open inspector: ${error instanceof Error ? error.message : String(error)}`,
							"error",
						);
					});
				},
				onOverflowClick: () => {
					void openRunPicker().catch((error) => {
						statusUi?.ui.notify(
							`Could not open run picker: ${error instanceof Error ? error.message : String(error)}`,
							"error",
						);
					});
				},
			}),
			{ placement: "aboveEditor" },
		);
		widgetInstalled = true;
	};

	const refreshStatusWidget = (now = Date.now()): void => {
		// Nothing below this line can be seen in RPC, print or json, and the classifier
		// state it maintains would be dead weight there.
		if (options.isShuttingDown() || statusUi?.mode !== "tui") return;

		for (const [runId] of statusStates) {
			const run = options.getRuns().get(runId);
			if (run && holdsChild(run.status)) continue;
			// A finished run has no liveness left to classify, and keeping its state
			// would let a future run inherit its history.
			statusStates.delete(runId);
		}
		const live = liveRuns();
		let hasAnimatedRun = false;
		for (const run of live) {
			const { nextState, snapshot } = advanceStatusState(statusStateFor(run), now);
			statusStates.set(run.id, nextState);
			if (snapshot.kind === "active" || snapshot.kind === "starting") {
				hasAnimatedRun = true;
			}
		}

		// Nothing to show: take the widget down rather than leaving an empty strip
		// above the editor. Installed lazily, so an idle session never calls
		// setWidget at all.
		const rows = statusRows(now);
		if (rows.length === 0) {
			stopWidgetTimer();
			clearWidget();
			return;
		}
		if (!widgetInstalled) installWidget();
		if (live.length === 0) {
			stopWidgetTimer();
		} else {
			if (hasAnimatedRun) {
				spinnerTick = (spinnerTick + 1) % 10_000;
			}
			startWidgetTimer(hasAnimatedRun ? WIDGET_ACTIVE_TICK_MS : WIDGET_IDLE_TICK_MS);
		}
		widgetTui?.requestRender();
	};

	const observeRunStatus = (run: RunRecord, observation: StatusObservation): void => {
		statusStates.set(run.id, observeStatus(statusStateFor(run), observation, Date.now()));
		refreshStatusWidget();
	};

	const shutdown = (): void => {
		stopWidgetTimer();
		clearWidget();
		statusStates.clear();
		statusUi = undefined;
	};

	return {
		setStatusUi(ctx) {
			statusUi = ctx;
		},
		getStatusUi: () => statusUi,
		observeRunStatus,
		forgetRunStatus(runId) {
			statusStates.delete(runId);
		},
		refreshStatusWidget,
		highestPriorityRun,
		listRunIdOrder,
		shutdown,
	};
}
