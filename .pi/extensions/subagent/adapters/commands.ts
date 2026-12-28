// Command and shortcut adapters: validate TUI/selection input and route the
// user action through the runtime inspector operation.

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

import { holdsChild } from "../domain/run.ts";
import { MAX_RECENT_SETTLED } from "../listview.ts";
import type { SubagentCommandRuntime } from "./command-runtime.ts";

export function createSubagentCommandAdapters(runtime: SubagentCommandRuntime) {
	const inspectCommand = {
		name: "subagent-inspect",
		definition: {
			description: "Open the live in-process inspector overlay for a subagent run",
			handler: async (args: string | undefined, ctx: ExtensionContext) => {
				if (ctx.mode !== "tui" || !ctx.hasUI) {
					ctx.ui.notify("subagent-inspect requires interactive TUI mode.", "error");
					return;
				}
				const query = (args ?? "").trim();
				const allRuns = [...runtime.runs()].sort((a, b) => b.createdAt - a.createdAt);
				if (allRuns.length === 0) {
					ctx.ui.notify("No subagent runs found.", "info");
					return;
				}
				let targetId: string | undefined;
				if (query) {
					const q = query.toLowerCase();
					const exact = allRuns.find((run) => run.id.toLowerCase() === q);
					if (exact) {
						targetId = exact.id;
					} else {
						const prefixMatches = allRuns.filter((run) => run.id.toLowerCase().startsWith(q));
						if (prefixMatches.length === 1) {
							targetId = prefixMatches[0]!.id;
						} else if (prefixMatches.length > 1) {
							ctx.ui.notify(`Ambiguous run id prefix '${query}'.`, "warning");
							return;
						} else {
							ctx.ui.notify(`Subagent run '${query}' not found.`, "warning");
							return;
						}
					}
				} else if (allRuns.length === 1) {
					targetId = allRuns[0]!.id;
				} else {
					const liveRuns = allRuns.filter((run) => holdsChild(run.status));
					const recentSettledRuns = allRuns
						.filter((run) => !holdsChild(run.status))
						.sort((a, b) => (b.finishedAt ?? b.createdAt) - (a.finishedAt ?? a.createdAt))
						.slice(0, MAX_RECENT_SETTLED);
					const pickerRuns = [...liveRuns, ...recentSettledRuns];
					const labels = pickerRuns.map(
						(run) =>
							`${run.id.slice(0, 8)} [${run.status}] ${run.role ?? "worker"} — ${run.task.replace(/\s+/g, " ").trim().slice(0, 60)}`,
					);
					const chosen = await ctx.ui.select("Inspect subagent run", labels);
					if (!chosen) return;
					const idx = labels.indexOf(chosen);
					if (idx >= 0) targetId = pickerRuns[idx]!.id;
				}
				if (targetId) {
					await runtime.openInspector(targetId);
				}
			},
		},
	};

	const shortcut = {
		key: "alt+s",
		definition: {
			description: "Open the subagent inspector on the highest-priority run",
			handler: async (ctx: ExtensionContext) => {
				if (ctx.mode !== "tui" || !ctx.hasUI || runtime.isShuttingDown()) return;
				const target = runtime.highestPriorityRun();
				if (!target) {
					ctx.ui.notify("No subagent runs found.", "info");
					return;
				}
				void runtime.openInspector(target.id).catch((error) => {
					ctx.ui.notify(
						`Could not open inspector: ${error instanceof Error ? error.message : String(error)}`,
						"error",
					);
				});
			},
		},
	};

	return { command: inspectCommand, shortcut };
}
