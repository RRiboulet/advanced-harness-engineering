import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import * as path from "node:path";
import { test } from "node:test";

import sessionCostExtension from "../../session-cost/index.ts";
import { ORCHESTRATION_EVENTS } from "../../orchestrator/events.ts";
import { writeJsonAtomic } from "../persistence/coordinator.ts";
import { createHarness, withHarness } from "./lifecycle-harness.ts";
import { waitFor } from "./helpers.ts";

async function writeSessionRuns(agentDir: string, sessionId: string, runs: unknown[]): Promise<string> {
	const dir = path.join(agentDir, "subagents", sessionId);
	await mkdir(dir, { recursive: true });
	// Match production: canonical session index replaced atomically (temp + rename).
	await writeJsonAtomic(path.join(dir, "runs.json"), runs);
	return dir;
}

test("factory starts zero timers and makes zero UI calls before session_start", async () => {
	await withHarness({}, async (h) => {
		let intervalsCreated = 0;
		const origSetInterval = globalThis.setInterval;
		globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => {
			intervalsCreated += 1;
			return origSetInterval(...args);
		}) as typeof setInterval;

		try {
			sessionCostExtension(h.pi as never);
			assert.equal(intervalsCreated, 0, "factory must not start timers before session_start");
			assert.equal(h.statusCalls.length, 0, "factory must not call setStatus before session_start");
			assert.equal(h.footerCalls.length, 0, "factory must not call setFooter before session_start");
		} finally {
			globalThis.setInterval = origSetInterval;
		}
	});
});

test("TUI mode installs setFooter across session_start reasons, renders inline Σ$total, and never calls setStatus", async () => {
	await withHarness(
		{
			cwd: "/tmp/proj",
			gitBranch: "main",
			sessionName: "cost-check",
			model: { provider: "example-anthropic", id: "claude-opus", reasoning: true, contextWindow: 1_000_000 },
			thinkingLevel: "high",
			contextUsage: { tokens: 77_000, contextWindow: 1_000_000, percent: 7.7 },
		},
		async (h, agentDir) => {
			sessionCostExtension(h.pi as never);

			// 1. startup on empty session -> installs footer, 2 lines, no session-cost status
			await h.fire("session_start", { reason: "startup" });
			await waitFor(() => h.footerRenderRequests() >= 1);
			assert.equal(h.footerCalls.length, 1);
			assert.equal(h.footerCalls[0]?.hasFactory, true);
			assert.equal(h.statusCalls.length, 0, "TUI mode must not call setStatus");
			assert.equal(h.statuses.has("session-cost"), false);

			const emptyLines = h.renderFooter(120);
			assert.ok(emptyLines && emptyLines.length === 2);
			assert.ok(emptyLines[0]!.includes("/tmp/proj (main) • cost-check"));
			assert.ok(emptyLines[1]!.includes("7.7%/1.0M"));
			assert.ok(!emptyLines[1]!.includes("Σ$"));

			// 2. reload with main + subagent spend -> inline $main Σ$total
			h.setEntries([
				{
					type: "message",
					message: {
						role: "assistant",
						usage: { input: 158_000, output: 23_000, cacheRead: 970_000, cacheWrite: 0, cost: { total: 0.972 } },
					},
				},
			]);
			await writeSessionRuns(agentDir, (h.ctx.sessionManager as { getSessionId: () => string }).getSessionId(), [
				{ id: "r1", status: "completed", usage: { cost: 3.578 } },
			]);
			await h.fire("session_start", { reason: "reload" });
			await waitFor(() => (h.renderFooter(120)?.[1] ?? "").includes("$0.972 Σ$4.55"));
			assert.equal(h.statusCalls.length, 0);

			// 3. new session switches sessionId and entries
			h.setSessionId("new-session-id");
			h.setEntries([{ type: "message", message: { role: "assistant", usage: { cost: { total: 0.1 } } } }]);
			await h.fire("session_start", { reason: "new" });
			await waitFor(() => (h.renderFooter(120)?.[1] ?? "").includes("$0.100 Σ$0.100"));

			// 4. resume & fork
			await writeSessionRuns(agentDir, "resumed-session", [
				{ id: "r1", status: "completed", usage: { cost: 0.25 } },
				{ id: "r2", status: "completed", usage: { cost: 0.25 } },
			]);
			h.setSessionId("resumed-session");
			h.setEntries([{ type: "usage", usage: { cost: { total: 0.5 } } }]);
			await h.fire("session_start", { reason: "resume" });
			await waitFor(() => (h.renderFooter(120)?.[1] ?? "").includes("$0.500 Σ$1.00"));

			h.setSessionId("forked-session");
			h.setEntries([{ type: "branch_summary", usage: { cost: { total: 0.2 } } }]);
			await h.fire("session_start", { reason: "fork" });
			await waitFor(() => (h.renderFooter(120)?.[1] ?? "").includes("$0.200 Σ$0.200"));
			assert.equal(h.statusCalls.length, 0);
		},
	);
});

test("TUI footer refreshes on turn_end, tool_execution_end, agent_settled, session_compact, model_select, thinking_level_select, branch change, and bus events", async () => {
	await withHarness(
		{
			model: { provider: "example-anthropic", id: "claude-sonnet", reasoning: true, contextWindow: 1_000_000 },
			thinkingLevel: "medium",
		},
		async (h, agentDir) => {
			const sessionId = (h.ctx.sessionManager as { getSessionId: () => string }).getSessionId();
			sessionCostExtension(h.pi as never);
			await h.fire("session_start", { reason: "startup" });
			await waitFor(() => h.footerRenderRequests() >= 1);

			// turn_end
			h.setEntries([{ type: "message", message: { role: "assistant", usage: { cost: { total: 0.15 } } } }]);
			await h.fire("turn_end");
			await waitFor(() => (h.renderFooter(120)?.[1] ?? "").includes("$0.150 Σ$0.150"));

			// tool_execution_end
			h.setEntries([
				{ type: "message", message: { role: "assistant", usage: { cost: { total: 0.15 } } } },
				{ type: "message", message: { role: "toolResult", usage: { cost: { total: 0.05 } } } },
			]);
			await h.fire("tool_execution_end");
			await waitFor(() => (h.renderFooter(120)?.[1] ?? "").includes("$0.200 Σ$0.200"));

			// session_compact
			h.setEntries([
				{ type: "message", message: { role: "assistant", usage: { cost: { total: 0.15 } } } },
				{ type: "message", message: { role: "toolResult", usage: { cost: { total: 0.05 } } } },
				{ type: "compaction", usage: { cost: { total: 0.1 } } },
			]);
			await h.fire("session_compact");
			await waitFor(() => (h.renderFooter(120)?.[1] ?? "").includes("$0.300 Σ$0.300"));

			// orchestration bus events: run-started, runs-snapshot, run-settled
			const events = h.pi.events as { emit: (channel: string, data: unknown) => void };
			const runDir = await writeSessionRuns(agentDir, sessionId, [{ id: "r1", status: "running", usage: null }]);
			events.emit(ORCHESTRATION_EVENTS.runStarted, { runId: "r1", status: "running", at: Date.now() });
			await waitFor(() => (h.renderFooter(120)?.[1] ?? "").includes("$0.300 Σ$0.300"));

			const childFile = path.join(runDir, "child.jsonl");
			await writeFile(
				childFile,
				`${JSON.stringify({ type: "message", message: { role: "assistant", usage: { cost: { total: 0.4 } } } })}\n`,
				"utf8",
			);
			await writeSessionRuns(agentDir, sessionId, [
				{ id: "r1", status: "running", sessionFile: childFile, usageFromLine: 0, usage: null },
			]);
			events.emit(ORCHESTRATION_EVENTS.runsSnapshot, { runs: [{ runId: "r1", status: "running" }], at: Date.now() });
			await waitFor(() => (h.renderFooter(120)?.[1] ?? "").includes("$0.300 Σ$0.700"));

			await writeSessionRuns(agentDir, sessionId, [
				{ id: "r1", status: "completed", sessionFile: childFile, usage: { cost: 0.7 } },
			]);
			events.emit(ORCHESTRATION_EVENTS.runSettled, { runId: "r1", status: "completed", finishedAt: Date.now() });
			await waitFor(() => (h.renderFooter(120)?.[1] ?? "").includes("$0.300 Σ$1.00"));

			// agent_settled
			h.setEntries([{ type: "message", message: { role: "assistant", usage: { cost: { total: 0.5 } } } }]);
			await h.fire("agent_settled");
			await waitFor(() => (h.renderFooter(120)?.[1] ?? "").includes("$0.500 Σ$1.20"));

			// model_select and thinking_level_select trigger requestRender immediately
			const reqBeforeModel = h.footerRenderRequests();
			h.setModel({ provider: "example-anthropic", id: "claude-opus", reasoning: true, contextWindow: 1_000_000 });
			await h.fire("model_select");
			assert.equal(h.footerRenderRequests(), reqBeforeModel + 1);
			assert.ok((h.renderFooter(120)?.[1] ?? "").includes("claude-opus • medium"));

			const reqBeforeThinking = h.footerRenderRequests();
			h.setThinkingLevel("high");
			await h.fire("thinking_level_select");
			assert.equal(h.footerRenderRequests(), reqBeforeThinking + 1);
			assert.ok((h.renderFooter(120)?.[1] ?? "").includes("claude-opus • high"));

			// branch change triggers requestRender
			const reqBeforeBranch = h.footerRenderRequests();
			h.setGitBranch("feat/footer");
			assert.equal(h.footerRenderRequests(), reqBeforeBranch + 1);
			assert.ok((h.renderFooter(120)?.[0] ?? "").includes("(feat/footer)"));

			// Other extension statuses still render on line 3
			(h.ctx.ui as { setStatus: (k: string, t: string) => void }).setStatus("other-ext", "ok");
			const linesWithOther = h.renderFooter(120);
			assert.equal(linesWithOther?.length, 3);
			assert.equal(linesWithOther?.[2], "ok");
		},
	);
});

test("live run polling in TUI mode updates footer, stops on settle, and restores built-in footer on shutdown", async () => {
	await withHarness({}, async (h, agentDir) => {
		const sessionId = (h.ctx.sessionManager as { getSessionId: () => string }).getSessionId();
		const runDir = path.join(agentDir, "subagents", sessionId);
		await mkdir(runDir, { recursive: true });
		const childFile = path.join(runDir, "live.jsonl");
		await writeFile(
			childFile,
			`${JSON.stringify({ type: "message", message: { role: "assistant", usage: { cost: { total: 0.2 } } } })}\n`,
			"utf8",
		);
		await writeSessionRuns(agentDir, sessionId, [
			{ id: "live-1", status: "running", sessionFile: childFile, usageFromLine: 0, usage: null },
		]);

		let activeIntervals = 0;
		const origSetInterval = globalThis.setInterval;
		const origClearInterval = globalThis.clearInterval;
		globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => {
			activeIntervals += 1;
			return origSetInterval(...args);
		}) as typeof setInterval;
		globalThis.clearInterval = ((id: ReturnType<typeof setInterval>) => {
			if (id !== undefined) activeIntervals = Math.max(0, activeIntervals - 1);
			return origClearInterval(id);
		}) as typeof clearInterval;

		try {
			sessionCostExtension(h.pi as never, { pollIntervalMs: 30 });
			await h.fire("session_start", { reason: "startup" });
			await waitFor(() => (h.renderFooter(120)?.[1] ?? "").includes("$0.000 Σ$0.200"));
			assert.equal(activeIntervals, 1, "live run should arm one polling interval");

			// Child transcript grows without any lifecycle event firing -> poll picks it up and requests render
			const reqsBeforeGrowth = h.footerRenderRequests();
			await writeFile(
				childFile,
				[
					JSON.stringify({ type: "message", message: { role: "assistant", usage: { cost: { total: 0.2 } } } }),
					JSON.stringify({ type: "message", message: { role: "assistant", usage: { cost: { total: 0.3 } } } }),
				].join("\n") + "\n",
				"utf8",
			);
			await waitFor(() => (h.renderFooter(120)?.[1] ?? "").includes("$0.000 Σ$0.500"));
			assert.ok(h.footerRenderRequests() > reqsBeforeGrowth);

			// Settling the run stops the polling interval automatically
			await writeSessionRuns(agentDir, sessionId, [
				{ id: "live-1", status: "completed", sessionFile: childFile, usage: { cost: 0.6 } },
			]);
			await waitFor(() => (h.renderFooter(120)?.[1] ?? "").includes("$0.000 Σ$0.600"));
			await waitFor(() => activeIntervals === 0);

			// Re-arm a live run then verify session_shutdown clears interval, bus listeners, branch listener, and restores footer
			await writeSessionRuns(agentDir, sessionId, [{ id: "live-2", status: "queued", usage: null }]);
			await h.fire("turn_end");
			await waitFor(() => activeIntervals === 1);

			await h.fire("session_shutdown");
			assert.equal(activeIntervals, 0, "session_shutdown must clear active poll interval");
			assert.equal(h.footerFactory, undefined, "session_shutdown must call setFooter(undefined)");
			assert.equal(h.footerCalls.at(-1)?.hasFactory, false);
			assert.equal(h.statusCalls.length, 0, "TUI mode must never call setStatus even on shutdown");

			const reqsAfterShutdown = h.footerRenderRequests();
			h.setGitBranch("after-shutdown");
			assert.equal(h.footerRenderRequests(), reqsAfterShutdown, "dispose() must unsubscribe onBranchChange");

			const callsBeforeEmit = h.footerRenderRequests();
			(h.pi.events as { emit: (channel: string, data: unknown) => void }).emit(ORCHESTRATION_EVENTS.runStarted, {
				runId: "live-3",
				status: "running",
				at: Date.now(),
			});
			await new Promise((resolve) => setTimeout(resolve, 40));
			assert.equal(h.footerRenderRequests(), callsBeforeEmit, "bus listeners must be unsubscribed after shutdown");
		} finally {
			globalThis.setInterval = origSetInterval;
			globalThis.clearInterval = origClearInterval;
		}
	});
});

test("RPC / non-TUI mode falls back to setStatus without calling setFooter", async () => {
	await withHarness({ mode: "rpc" }, async (h, agentDir) => {
		const sessionId = (h.ctx.sessionManager as { getSessionId: () => string }).getSessionId();
		sessionCostExtension(h.pi as never, { pollIntervalMs: 25 });

		await h.fire("session_start", { reason: "startup" });
		await waitFor(() => h.statuses.get("session-cost") === "Total $0.000");
		assert.equal(h.footerCalls.length, 0, "non-TUI mode must not call setFooter");

		h.setEntries([{ type: "message", message: { role: "assistant", usage: { cost: { total: 0.81 } } } }]);
		await writeSessionRuns(agentDir, sessionId, [{ id: "r1", status: "completed", usage: { cost: 3.74 } }]);
		await h.fire("turn_end");
		await waitFor(() => h.statuses.get("session-cost")?.startsWith("Total $4.55 (main $0.810 + sub $3.74 · 1 run)") === true);
		const status = h.statuses.get("session-cost") ?? "";
		assert.match(status, /main .*↑unknown/);
		assert.match(status, /sub .*↑unknown/);
		assert.match(status, /cost \$0\.810000/);
		assert.match(status, /cost \$3\.740000/);

		await h.fire("session_shutdown");
		assert.equal(h.statuses.has("session-cost"), false, "session_shutdown must clear session-cost status in RPC mode");
		assert.equal(h.footerCalls.length, 0);
	});
});

test("setFooter factory can be instantiated manually with custom tui, theme, and footerData", async () => {
	await withHarness({ cwd: "/tmp/proj" }, async (h) => {
		sessionCostExtension(h.pi as never);
		await h.fire("session_start", { reason: "startup" });
		assert.ok(h.footerFactory, "TUI mode must install footerFactory");

		h.setEntries([
			{
				type: "message",
				message: { role: "assistant", usage: { input: 2000, output: 500, cost: { total: 0.25 } } },
			},
		]);

		let customRequests = 0;
		let branchCb: (() => void) | undefined;
		let unsubscribed = false;
		const component = h.footerFactory(
			{ requestRender: () => (customRequests += 1) },
			{ fg: (color, text) => `[${color}:${text}]` },
			{
				getGitBranch: () => "feat/custom",
				getExtensionStatuses: () => new Map([["a", "alpha"]]),
				getAvailableProviderCount: () => 2,
				onBranchChange: (cb) => {
					branchCb = cb;
					return () => {
						unsubscribed = true;
					};
				},
			},
		);

		const lines = component.render(100);
		assert.equal(lines.length, 3);
		assert.ok(lines[0]!.includes("(feat/custom)"));
		assert.ok(lines[1]!.includes("$0.250 Σ$0.250"));
		assert.ok(lines[1]!.includes("[dim:"));
		assert.equal(lines[2], "alpha");

		branchCb?.();
		assert.equal(customRequests, 1);

		component.dispose?.();
		assert.equal(unsubscribed, true);
	});
});

test("hasUI: false is a strict no-op (zero setFooter calls, zero setStatus calls, and zero timers)", async () => {
	await withHarness({ hasUI: false }, async (h, agentDir) => {
		const sessionId = (h.ctx.sessionManager as { getSessionId: () => string }).getSessionId();
		await writeSessionRuns(agentDir, sessionId, [{ id: "live-1", status: "running", usage: null }]);

		let intervalsCreated = 0;
		const origSetInterval = globalThis.setInterval;
		globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => {
			intervalsCreated += 1;
			return origSetInterval(...args);
		}) as typeof setInterval;

		try {
			sessionCostExtension(h.pi as never, { pollIntervalMs: 25 });
			await h.fire("session_start", { reason: "startup" });
			await h.fire("turn_end");
			await h.fire("tool_execution_end");
			await h.fire("agent_settled");
			await h.fire("session_compact");
			await h.fire("model_select");
			await h.fire("thinking_level_select");
			(h.pi.events as { emit: (channel: string, data: unknown) => void }).emit(ORCHESTRATION_EVENTS.runStarted, {
				runId: "live-1",
				status: "running",
				at: Date.now(),
			});
			await new Promise((resolve) => setTimeout(resolve, 40));
			await h.fire("session_shutdown");

			assert.equal(h.footerCalls.length, 0);
			assert.equal(h.statusCalls.length, 0);
			assert.equal(h.statuses.size, 0);
			assert.equal(intervalsCreated, 0);
		} finally {
			globalThis.setInterval = origSetInterval;
		}
	});
});

test("session_shutdown prevents an in-flight async refresh from rendering footer, setting status, or starting a timer", async () => {
	const h = await createHarness({ mode: "rpc" });
	try {
		let releaseRefresh!: () => void;
		const refreshGate = new Promise<void>((resolve) => {
			releaseRefresh = resolve;
		});

		sessionCostExtension(h.pi as never, {
			readSubagentCost: async () => {
				await refreshGate;
				return { cost: 1.5, runCount: 1, hasLiveRuns: true };
			},
			pollIntervalMs: 25,
		});

		const startPromise = h.fire("session_start", { reason: "startup" });
		await h.fire("session_shutdown");
		releaseRefresh();
		await startPromise;
		await new Promise((resolve) => setTimeout(resolve, 40));

		assert.equal(h.statuses.has("session-cost"), false, "stale refresh must not set status after shutdown");
	} finally {
		await h.shutdown();
	}

	const hTui = await createHarness({ mode: "tui" });
	try {
		let releaseRefresh!: () => void;
		const refreshGate = new Promise<void>((resolve) => {
			releaseRefresh = resolve;
		});

		sessionCostExtension(hTui.pi as never, {
			readSubagentCost: async () => {
				await refreshGate;
				return { cost: 1.5, runCount: 1, hasLiveRuns: true };
			},
			pollIntervalMs: 25,
		});

		const startPromise = hTui.fire("session_start", { reason: "startup" });
		await hTui.fire("session_shutdown");
		const reqsAfterShutdown = hTui.footerRenderRequests();
		releaseRefresh();
		await startPromise;
		await new Promise((resolve) => setTimeout(resolve, 40));

		assert.equal(hTui.footerFactory, undefined);
		assert.equal(hTui.footerRenderRequests(), reqsAfterShutdown, "stale refresh must not requestRender after shutdown");
	} finally {
		await hTui.shutdown();
	}
});

test("orchestrator:run-started before runs.json persistence keeps poll loop armed and picks up live cost", async () => {
	await withHarness({}, async (h, agentDir) => {
		const sessionId = (h.ctx.sessionManager as { getSessionId: () => string }).getSessionId();

		const intervalCallbacks = new Map<ReturnType<typeof setInterval>, () => void>();
		const origSetInterval = globalThis.setInterval;
		const origClearInterval = globalThis.clearInterval;
		globalThis.setInterval = ((callback: (...callbackArgs: unknown[]) => void, _delay?: number, ...args: unknown[]) => {
			const handle = origSetInterval(() => {}, 60_000);
			handle.unref?.();
			assert.equal(typeof callback, "function", "session-cost poll timer must use a callback");
			intervalCallbacks.set(handle, () => callback(...args));
			return handle;
		}) as typeof setInterval;
		globalThis.clearInterval = ((handle?: ReturnType<typeof setInterval>) => {
			if (handle !== undefined) intervalCallbacks.delete(handle);
			return origClearInterval(handle);
		}) as typeof clearInterval;

		const tickPoll = (message: string): void => {
			assert.equal(intervalCallbacks.size, 1, message);
			intervalCallbacks.values().next().value!();
		};

		try {
			sessionCostExtension(h.pi as never, { pollIntervalMs: 25 });
			await h.fire("session_start", { reason: "startup" });
			await waitFor(() => h.footerRenderRequests() >= 1);
			assert.equal(intervalCallbacks.size, 0);

			// Emit run-started BEFORE runs.json exists on disk (race condition)
			const events = h.pi.events as { emit: (channel: string, data: unknown) => void };
			const renderRequestsBeforeRunStarted = h.footerRenderRequests();
			events.emit(ORCHESTRATION_EVENTS.runStarted, { runId: "r-race", status: "running", at: Date.now() });

			// Wait for the immediate pre-persist refresh to complete while runs.json is absent
			await waitFor(
				() => intervalCallbacks.size === 1 && h.footerRenderRequests() > renderRequestsBeforeRunStarted,
			);
			assert.equal(intervalCallbacks.size, 1, "poll timer must remain armed across pre-persist refresh");

			// Now persist runs.json + child JSONL shortly after, with no turn/tool event
			const runDir = path.join(agentDir, "subagents", sessionId, "r-race");
			const sessionDir = path.join(runDir, "session");
			await mkdir(sessionDir, { recursive: true });
			await writeFile(
				path.join(sessionDir, "2026-01-01T00-00-00-000Z_r-race.jsonl"),
				`${JSON.stringify({ type: "message", message: { role: "assistant", usage: { cost: { total: 0.33 } } } })}\n`,
				"utf8",
			);
			await writeSessionRuns(agentDir, sessionId, [
				{ id: "r-race", status: "running", mode: "standalone", runDir, sessionFile: null, usage: null },
			]);

			tickPoll("poll timer must be armed after persistence to pick up live cost");
			await waitFor(() => (h.renderFooter(120)?.[1] ?? "").includes("$0.000 Σ$0.330"));
			assert.equal(intervalCallbacks.size, 1);

			// Settle run and verify poll timer stops
			await writeSessionRuns(agentDir, sessionId, [
				{ id: "r-race", status: "completed", mode: "standalone", runDir, usage: { cost: 0.33 } },
			]);
			tickPoll("poll timer must be armed to observe settlement");
			await waitFor(() => intervalCallbacks.size === 0);
		} finally {
			for (const handle of intervalCallbacks.keys()) origClearInterval(handle);
			intervalCallbacks.clear();
			globalThis.setInterval = origSetInterval;
			globalThis.clearInterval = origClearInterval;
		}
	});
});

test("orchestrator:run-started grace window stops cleanly if runs.json never appears", async () => {
	await withHarness({}, async (h) => {
		let activeIntervals = 0;
		const origSetInterval = globalThis.setInterval;
		const origClearInterval = globalThis.clearInterval;
		globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => {
			activeIntervals += 1;
			return origSetInterval(...args);
		}) as typeof setInterval;
		globalThis.clearInterval = ((id: ReturnType<typeof setInterval>) => {
			if (id !== undefined) activeIntervals = Math.max(0, activeIntervals - 1);
			return origClearInterval(id);
		}) as typeof clearInterval;

		try {
			sessionCostExtension(h.pi as never, { pollIntervalMs: 20 });
			await h.fire("session_start", { reason: "startup" });
			await waitFor(() => h.footerRenderRequests() >= 1);

			const events = h.pi.events as { emit: (channel: string, data: unknown) => void };
			events.emit(ORCHESTRATION_EVENTS.runStarted, { runId: "r-never", status: "running", at: Date.now() });
			assert.equal(activeIntervals, 1);

			// After grace ticks expire with no runs.json, timer must stop cleanly
			await waitFor(() => activeIntervals === 0);
		} finally {
			globalThis.setInterval = origSetInterval;
			globalThis.clearInterval = origClearInterval;
		}
	});
});

test("repeated session_start calls do not accumulate duplicate bus listeners", async () => {
	await withHarness({}, async (h) => {
		let readCalls = 0;
		sessionCostExtension(h.pi as never, {
			readSubagentCost: async () => {
				readCalls += 1;
				return { cost: 0, runCount: 0, hasLiveRuns: false };
			},
		});

		await h.fire("session_start", { reason: "startup" });
		await h.fire("session_start", { reason: "reload" });
		await h.fire("session_start", { reason: "new" });
		await h.fire("session_start", { reason: "resume" });

		const callsBeforeBusEmit = readCalls;
		const events = h.pi.events as { emit: (channel: string, data: unknown) => void };
		events.emit(ORCHESTRATION_EVENTS.runSettled, {
			runId: "r1",
			status: "completed",
			finishedAt: Date.now(),
		});
		await new Promise((resolve) => setTimeout(resolve, 25));

		assert.equal(
			readCalls - callsBeforeBusEmit,
			1,
			"one bus event must trigger exactly one refresh even after repeated session_start calls",
		);
	});
});

test("liveBranch harness preserves liveBranchSessionManager entries when options.entries is omitted", async () => {
	await withHarness({ sessionManager: "liveBranch" }, async (h) => {
		const entries = (h.ctx.sessionManager as { getEntries: () => unknown[] }).getEntries();
		assert.equal(entries.length, 3, "liveBranch entries should not be shadowed by empty default");
	});
});

test("orchestrator:runs-snapshot before runs.json persistence keeps poll loop armed and picks up live cost", async () => {
	await withHarness({}, async (h, agentDir) => {
		const sessionId = (h.ctx.sessionManager as { getSessionId: () => string }).getSessionId();

		let activeIntervals = 0;
		const origSetInterval = globalThis.setInterval;
		const origClearInterval = globalThis.clearInterval;
		globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => {
			activeIntervals += 1;
			return origSetInterval(...args);
		}) as typeof setInterval;
		globalThis.clearInterval = ((id: ReturnType<typeof setInterval>) => {
			if (id !== undefined) activeIntervals = Math.max(0, activeIntervals - 1);
			return origClearInterval(id);
		}) as typeof clearInterval;

		try {
			sessionCostExtension(h.pi as never, { pollIntervalMs: 25 });
			await h.fire("session_start", { reason: "startup" });
			await waitFor(() => h.footerRenderRequests() >= 1);

			const events = h.pi.events as { emit: (channel: string, data: unknown) => void };
			events.emit(ORCHESTRATION_EVENTS.runsSnapshot, {
				runs: [{ runId: "r-snap", status: "running" }],
				at: Date.now(),
			});
			await new Promise((resolve) => setTimeout(resolve, 10));
			assert.equal(activeIntervals, 1, "poll timer must stay armed after non-empty runs-snapshot");

			const runDir = path.join(agentDir, "subagents", sessionId, "r-snap");
			await mkdir(path.join(runDir, "session"), { recursive: true });
			await writeFile(
				path.join(runDir, "session", "2026-01-01T00-00-00-000Z_r-snap.jsonl"),
				`${JSON.stringify({ type: "message", message: { role: "assistant", usage: { cost: { total: 0.27 } } } })}\n`,
				"utf8",
			);
			await writeSessionRuns(agentDir, sessionId, [
				{ id: "r-snap", status: "running", mode: "standalone", runDir, sessionFile: null, usage: null },
			]);

			await waitFor(() => (h.renderFooter(120)?.[1] ?? "").includes("$0.000 Σ$0.270"));
		} finally {
			globalThis.setInterval = origSetInterval;
			globalThis.clearInterval = origClearInterval;
		}
	});
});

test("post-teardown turn_end event does not invoke readSubagentCost or restore footer/status", async () => {
	await withHarness({}, async (h) => {
		let readCallsAfterShutdown = 0;
		let isShutdown = false;
		sessionCostExtension(h.pi as never, {
			readSubagentCost: async () => {
				if (isShutdown) readCallsAfterShutdown += 1;
				return { cost: 0, runCount: 0, hasLiveRuns: false };
			},
		});

		await h.fire("session_start", { reason: "startup" });
		await h.fire("session_shutdown");
		isShutdown = true;
		await h.fire("turn_end");
		assert.equal(readCallsAfterShutdown, 0);
		assert.equal(h.footerFactory, undefined);
		assert.equal(h.statuses.has("session-cost"), false);
	});
});
