import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { TUI } from "@earendil-works/pi-tui";

import { ORCHESTRATION_EVENTS, redactSecrets, subscribeOrchestrationEvent } from "../orchestrator/events.ts";
import {
	createTranscriptCostCache,
	createUnknownUsage,
	formatSessionCostDetails,
	formatSessionCostStatus,
	readSubagentSessionCost,
	renderSessionCostFooterLines,
	summarizeMainSessionUsage,
	type MainSessionUsageSummary,
	type SubagentSessionCostResult,
	type TranscriptCostCache,
} from "./cost.ts";
import {
	createUnavailableConfiguredLimits,
	readConfiguredLimits,
	type ConfiguredLimits,
} from "./limits.ts";

const STATUS_KEY = "session-cost";
const DEFAULT_POLL_INTERVAL_MS = 2_000;
const BUS_START_GRACE_POLLS = 2;
const MAX_DEGRADED_MESSAGE_CHARS = 240;

function degradedMessage(error: unknown, fallback: string): string {
	const raw = error instanceof Error ? error.message : typeof error === "string" ? error : "";
	const safe = redactSecrets(raw).replace(/\s+/g, " ").trim();
	const message = safe ? `${fallback}: ${safe}` : fallback;
	return message.length <= MAX_DEGRADED_MESSAGE_CHARS
		? message
		: `${message.slice(0, MAX_DEGRADED_MESSAGE_CHARS - 1)}…`;
}

export interface SessionCostDeps {
	pollIntervalMs?: number;
	now?: () => number;
	readSubagentCost?: (
		agentDir: string,
		sessionId: string,
		cache?: TranscriptCostCache,
	) => Promise<SubagentSessionCostResult>;
}

export default function sessionCostExtension(pi: ExtensionAPI, deps: SessionCostDeps = {}): void {
	const pollIntervalMs = Math.max(10, deps.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS);
	const readSubagentCost = deps.readSubagentCost ?? readSubagentSessionCost;
	const now = deps.now ?? Date.now;

	let active = false;
	let generation = 0;
	let refreshSeq = 0;
	let refreshing = false;
	let latestCtx: ExtensionContext | undefined;
	let pollTimer: ReturnType<typeof setInterval> | undefined;
	let pendingBusGraceTicks = 0;
	const busActiveRuns = new Set<string>();
	let cache: TranscriptCostCache | undefined;
	let unsubscribers: (() => void)[] = [];
	let footerInstalled = false;
	let footerTui: Pick<TUI, "requestRender"> | undefined;
	let statusInstalled = false;
	let lastDegradedKey = "";
	let limitsState: ConfiguredLimits | undefined;
	let subagentState: {
		cost: number | null;
		runCount: number;
		usage?: SubagentSessionCostResult;
	} = { cost: 0, runCount: 0 };

	const stopPollTimer = (): void => {
		if (pollTimer !== undefined) {
			clearInterval(pollTimer);
			pollTimer = undefined;
		}
	};

	const clearBusSubscriptions = (): void => {
		for (const unsubscribe of unsubscribers) {
			unsubscribe();
		}
		unsubscribers = [];
	};

	const ensurePollTimer = (): void => {
		if (pollTimer !== undefined || !active || !latestCtx?.hasUI) return;
		const timer = setInterval(() => {
			if (!active || !latestCtx || !latestCtx.hasUI || refreshing) return;
			void refresh(latestCtx, true);
		}, pollIntervalMs);
		timer.unref?.();
		pollTimer = timer;
	};

	const mainUsageFor = (
		ctx: ExtensionContext,
	): { usage: MainSessionUsageSummary; degradation?: string } => {
		try {
			return { usage: summarizeMainSessionUsage(ctx.sessionManager?.getEntries?.() ?? []) };
		} catch (error) {
			const message = degradedMessage(error, "main session usage unavailable; metrics unknown");
			return {
				usage: {
					...createUnknownUsage(message),
					latestCacheHitRate: undefined,
					hasUsage: true,
					degraded: [message],
				},
				degradation: message,
			};
		}
	};

	const readLimitsFor = (ctx: ExtensionContext): ConfiguredLimits => {
		try {
			const trusted = typeof ctx.isProjectTrusted === "function" ? ctx.isProjectTrusted() : false;
			let branch: readonly unknown[] | undefined;
			try {
				const sessionManager = ctx.sessionManager as { getBranch?: () => unknown[] } | undefined;
				if (typeof sessionManager?.getBranch === "function") branch = sessionManager.getBranch();
			} catch {
				branch = undefined;
			}
			return readConfiguredLimits({
				cwd: ctx.cwd || process.cwd(),
				trusted,
				branch,
				now: now(),
			});
		} catch (error) {
			return createUnavailableConfiguredLimits(degradedMessage(error, "configured limits read failed"));
		}
	};

	const announceDegradation = (ctx: ExtensionContext, warnings: readonly string[]): void => {
		const key = warnings.join("\0");
		if (!key) {
			lastDegradedKey = "";
			return;
		}
		if (key === lastDegradedKey) return;
		lastDegradedKey = key;
		try {
			const safe = warnings
				.map((warning) => degradedMessage(warning, "degradation").slice(0, MAX_DEGRADED_MESSAGE_CHARS))
				.join("; ")
				.slice(0, 480);
			ctx.ui?.notify?.(`session-cost degraded: ${redactSecrets(safe)}`, "warning");
		} catch {
			// Visibility is best-effort and never becomes a hard stop.
		}
	};

	const refresh = async (ctx: ExtensionContext, fromPoll = false): Promise<void> => {
		if (!active || !ctx.hasUI) return;
		latestCtx = ctx;

		const myGeneration = generation;
		const mySeq = ++refreshSeq;
		refreshing = true;

		try {
			const degradedNotices: string[] = [];
			const main = mainUsageFor(ctx);
			const mainUsage = main.usage;
			if (main.degradation) degradedNotices.push(main.degradation);
			const limits = readLimitsFor(ctx);
			if (limits.degraded.length > 0) degradedNotices.push(...limits.degraded);
			const mainCost = mainUsage.cost;
			let subagent: SubagentSessionCostResult;
			try {
				const sessionId = ctx.sessionManager?.getSessionId?.() ?? "";
				subagent = await readSubagentCost(getAgentDir(), sessionId, cache);
				if (subagent.degraded?.length) degradedNotices.push(...subagent.degraded);
			} catch (error) {
				const message = degradedMessage(error, "subagent cost reader unavailable; metrics unknown");
				subagent = {
					...createUnknownUsage(message),
					runCount: 0,
					hasLiveRuns: false,
					degraded: [message],
				};
				degradedNotices.push(message);
			}

			if (!active || myGeneration !== generation || mySeq !== refreshSeq || !ctx.hasUI) {
				return;
			}

			announceDegradation(ctx, [...new Set(degradedNotices)]);
			limitsState = limits;
			subagentState = { cost: subagent.cost, runCount: subagent.runCount, usage: subagent };

			if (footerInstalled) {
				footerTui?.requestRender();
			} else {
				const text = formatSessionCostStatus({
					mainCost,
					mainUsage,
					subagentCost: subagent.cost,
					subagentUsage: subagent,
					runCount: subagent.runCount,
					limits,
				});
				ctx.ui.setStatus(STATUS_KEY, text);
				statusInstalled = true;
			}

			if (subagent.hasLiveRuns) {
				pendingBusGraceTicks = 0;
				ensurePollTimer();
			} else {
				if (fromPoll && pendingBusGraceTicks > 0) {
					pendingBusGraceTicks -= 1;
				}
				if (pendingBusGraceTicks > 0) {
					ensurePollTimer();
				} else {
					stopPollTimer();
				}
			}
		} catch {
			// Status updates are best-effort and must never surface errors into chat.
		} finally {
			if (mySeq === refreshSeq) {
				refreshing = false;
			}
		}
	};

	const teardown = (ctx?: ExtensionContext): void => {
		const wasFooterInstalled = footerInstalled;
		const wasStatusInstalled = statusInstalled;
		active = false;
		generation += 1;
		refreshSeq += 1;
		refreshing = false;
		pendingBusGraceTicks = 0;
		busActiveRuns.clear();
		subagentState = { cost: 0, runCount: 0 };
		footerInstalled = false;
		footerTui = undefined;
		statusInstalled = false;
		lastDegradedKey = "";
		limitsState = undefined;
		stopPollTimer();
		clearBusSubscriptions();
		cache?.clear();
		cache = undefined;
		latestCtx = undefined;
		if (ctx?.hasUI) {
			if (wasFooterInstalled && typeof ctx.ui.setFooter === "function") {
				ctx.ui.setFooter(undefined);
			}
			if (wasStatusInstalled) {
				ctx.ui.setStatus(STATUS_KEY, undefined);
			}
		}
	};

	if (typeof pi.registerCommand === "function") {
		pi.registerCommand("session-cost", {
			description: "Show read-only session cost usage and configured limits",
			handler: async (_args, commandCtx) => {
				const ctx = commandCtx as unknown as ExtensionContext;
				if (!active || !ctx.hasUI) return;
				await refresh(ctx);
				const displayCtx = latestCtx ?? ctx;
				const main = mainUsageFor(displayCtx);
				const sub = subagentState.usage ?? {
					...createUnknownUsage("subagent usage not observed"),
					runCount: 0,
					hasLiveRuns: false,
				};
				const limits = limitsState ?? readLimitsFor(displayCtx);
				const lines = formatSessionCostDetails({
					mainCost: main.usage.cost,
					mainUsage: main.usage,
					subagentCost: sub.cost,
					subagentUsage: sub,
					runCount: sub.runCount,
					limits,
				});
				const degraded = Boolean(
					main.usage.degraded?.length || sub.degraded?.length || limits.degraded.length,
				);
				try {
					ctx.ui?.notify?.(lines.join("\n"), degraded ? "warning" : "info");
				} catch {
					// Details are informational and never become a hard stop.
				}
			},
		});
	}

	pi.on("session_start", async (_event, ctx) => {
		stopPollTimer();
		clearBusSubscriptions();
		active = true;
		generation += 1;
		refreshSeq += 1;
		refreshing = false;
		pendingBusGraceTicks = 0;
		busActiveRuns.clear();
		subagentState = { cost: 0, runCount: 0 };
		lastDegradedKey = "";
		limitsState = undefined;
		latestCtx = ctx;
		cache = createTranscriptCostCache();

		if (ctx.hasUI) {
			const useFooter = ctx.mode === "tui" && typeof ctx.ui.setFooter === "function";
			if (useFooter) {
				if (statusInstalled) {
					ctx.ui.setStatus(STATUS_KEY, undefined);
					statusInstalled = false;
				}
				footerInstalled = true;
				ctx.ui.setFooter((tui, theme, footerData) => {
					footerTui = tui;
					const unsubBranch = footerData.onBranchChange(() => tui.requestRender());
					return {
						dispose() {
							unsubBranch();
							if (footerTui === tui) {
								footerTui = undefined;
							}
						},
						invalidate() {},
						render(width: number): string[] {
							const currentCtx = latestCtx ?? ctx;
							const usage = mainUsageFor(currentCtx).usage;
							const cwd = currentCtx.sessionManager?.getCwd?.() ?? currentCtx.cwd ?? "";
							const sessionName = currentCtx.sessionManager?.getSessionName?.();
							const thinkingLevel =
								currentCtx.thinkingLevel ??
								(typeof pi.getThinkingLevel === "function" ? pi.getThinkingLevel() : undefined);
							return renderSessionCostFooterLines(
								{
									cwd,
									branch: footerData.getGitBranch(),
									sessionName,
									usage,
									subagentCost: subagentState.cost,
									subagentUsage: subagentState.usage,
									runCount: subagentState.runCount,
									limits: limitsState,
									contextUsage: currentCtx.getContextUsage?.(),
									model: currentCtx.model,
									thinkingLevel,
									availableProviderCount: footerData.getAvailableProviderCount?.() ?? 0,
									extensionStatuses: footerData.getExtensionStatuses?.(),
									theme,
								},
								width,
							);
						},
					};
				});
			} else {
				if (footerInstalled && typeof ctx.ui.setFooter === "function") {
					ctx.ui.setFooter(undefined);
				}
				footerInstalled = false;
				footerTui = undefined;
			}

			const onRunStarted = (data: unknown): void => {
				if (!active || !latestCtx || !latestCtx.hasUI) return;
				const runId = (data as { runId?: unknown } | undefined)?.runId;
				if (typeof runId === "string" && runId.length > 0) {
					busActiveRuns.add(runId);
				}
				pendingBusGraceTicks = BUS_START_GRACE_POLLS;
				ensurePollTimer();
				void refresh(latestCtx);
			};
			const onRunsSnapshot = (data: unknown): void => {
				if (!active || !latestCtx || !latestCtx.hasUI) return;
				const runs = (data as { runs?: unknown } | undefined)?.runs;
				if (Array.isArray(runs) && runs.length > 0) {
					for (const item of runs) {
						const runId = (item as { runId?: unknown } | undefined)?.runId;
						if (typeof runId === "string" && runId.length > 0) {
							busActiveRuns.add(runId);
						}
					}
					pendingBusGraceTicks = BUS_START_GRACE_POLLS;
					ensurePollTimer();
				} else if (Array.isArray(runs) && runs.length === 0) {
					busActiveRuns.clear();
					pendingBusGraceTicks = 0;
				}
				void refresh(latestCtx);
			};
			const onRunSettled = (data: unknown): void => {
				if (!active || !latestCtx || !latestCtx.hasUI) return;
				const runId = (data as { runId?: unknown } | undefined)?.runId;
				if (typeof runId === "string" && runId.length > 0) {
					busActiveRuns.delete(runId);
				}
				if (busActiveRuns.size === 0) {
					pendingBusGraceTicks = 0;
				}
				void refresh(latestCtx);
			};
			unsubscribers = [
				subscribeOrchestrationEvent(pi, ORCHESTRATION_EVENTS.runStarted, onRunStarted),
				subscribeOrchestrationEvent(pi, ORCHESTRATION_EVENTS.runsSnapshot, onRunsSnapshot),
				subscribeOrchestrationEvent(pi, ORCHESTRATION_EVENTS.runSettled, onRunSettled),
			];
			await refresh(ctx);
		}
	});

	pi.on("turn_end", async (_event, ctx) => {
		await refresh(ctx);
	});

	pi.on("tool_execution_end", async (_event, ctx) => {
		await refresh(ctx);
	});

	pi.on("agent_settled", async (_event, ctx) => {
		await refresh(ctx);
	});

	pi.on("session_compact", async (_event, ctx) => {
		await refresh(ctx);
	});

	pi.on("model_select", (_event, ctx) => {
		if (!active || !ctx.hasUI) return;
		latestCtx = ctx;
		if (footerInstalled) {
			footerTui?.requestRender();
		}
	});

	pi.on("thinking_level_select", (_event, ctx) => {
		if (!active || !ctx.hasUI) return;
		latestCtx = ctx;
		if (footerInstalled) {
			footerTui?.requestRender();
		}
	});

	pi.on("session_shutdown", (_event, ctx) => {
		teardown(ctx);
	});
}
