import assert from "node:assert/strict";
import { appendFile, mkdir, writeFile } from "node:fs/promises";
import * as path from "node:path";
import test from "node:test";
import { Key, visibleWidth } from "@earendil-works/pi-tui";

import { createSubagentExtension, type RunRecord } from "../../index.ts";
import { createInspectorComponent, runAttachSubagentCli, safeDim, TranscriptAccumulator, type InspectorScrollState } from "../../inspector.ts";
import { createFakeRpcSpawner } from "../support/rpc-harness.ts";
import { waitFor, withEnv, withTempAgentDir } from "../helpers.ts";

const SESSION_ID = "11111111-2222-4333-8444-555555555555";

const fakeTheme = {
	fg: (_color: string, text: string) => text,
	bg: (_color: string, text: string) => text,
	bold: (text: string) => text,
	italic: (text: string) => text,
	dim: (text: string) => text,
	style: (text: string) => text,
	colors: {},
	appearance: "dark",
};

const fakeKeybindings = {
	matches: (data: string, action: string) => {
		if (action === "tui.select.cancel") return data === "\x1b";
		if (action === "tui.select.confirm") return data === "\r" || data === "\n";
		if (action === "tui.select.up") return data === "\x1b[A";
		if (action === "tui.select.down") return data === "\x1b[B";
		return false;
	},
};

interface ActiveCustomOverlay {
	component: {
		render: (width: number) => string[];
		handleInput?: (data: string) => void;
		invalidate?: () => void;
	};
	done: (value?: unknown) => void;
	options?: Record<string, unknown>;
	renderRequests: number;
	closed: boolean;
}

async function createInspectorHost(
	agentDir: string,
	spawnRpc: ReturnType<typeof createFakeRpcSpawner>["spawnRpc"],
	opts: {
		selectHandler?: (title: string, options: string[], dialogOpts?: Record<string, unknown>) => Promise<string | undefined>;
	} = {},
) {
	const tools = new Map<string, Record<string, unknown>>();
	const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
	const handlers = new Map<string, ((...args: unknown[]) => unknown)[]>();
	const notifications: { message: string; type: string | undefined }[] = [];
	const widgetComponents = new Map<string, (tui: unknown, theme: unknown) => unknown>();
	const customOverlays: ActiveCustomOverlay[] = [];
	const uiEventLog: string[] = [];

	const pi = {
		registerFlag: () => undefined,
		registerCommand: (name: string, def: { handler: (args: string, ctx: unknown) => Promise<void> }) => {
			commands.set(name, def);
		},
		getFlag: () => undefined,
		registerTool: (tool: Record<string, unknown>) => {
			tools.set(tool.name as string, tool);
		},
		registerMessageRenderer: () => undefined,
		registerEntryRenderer: () => undefined,
		on: (event: string, handler: (...args: unknown[]) => unknown) => {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
			return () => undefined;
		},
		getThinkingLevel: () => "medium",
		getActiveTools: () => ["read", "bash", "edit", "write"],
		sendMessage: () => undefined,
		events: {
			emit: () => undefined,
			on: () => () => undefined,
		},
		exec: async () => {
			throw new Error("tmux exec must not be called in RPC inspector mode");
		},
	};

	const ctx = {
		cwd: process.cwd(),
		mode: "tui",
		hasUI: true,
		isProjectTrusted: () => true,
		sessionManager: {
			getSessionId: () => SESSION_ID,
			getSessionFile: () => undefined,
			getEntries: () => [],
			getBranch: () => [],
			getLeafId: () => null,
		},
		model: { provider: "example", id: "parent/model" },
		ui: {
			notify: (message: string, type?: string) => {
				notifications.push({ message, type });
			},
			confirm: async () => true,
			select: async (title: string, options: string[], dialogOpts?: Record<string, unknown>) => {
				uiEventLog.push(`select:start:${title}`);
				const res = opts.selectHandler ? await opts.selectHandler(title, options, dialogOpts) : options[0];
				uiEventLog.push(`select:end:${String(res)}`);
				return res;
			},
			input: async () => undefined,
			editor: async () => undefined,
			setWidget: (key: string, factory: unknown) => {
				if (typeof factory === "function") {
					widgetComponents.set(key, factory as (tui: unknown, theme: unknown) => unknown);
				} else {
					widgetComponents.delete(key);
				}
			},
			setStatus: () => undefined,
			setFooter: () => undefined,
			custom: async (
				factory: (tui: unknown, theme: unknown, keybindings: unknown, done: (v?: unknown) => void) => ActiveCustomOverlay["component"],
				options?: Record<string, unknown>,
			) => {
				uiEventLog.push("custom:open");
				return await new Promise<unknown>((resolve) => {
					const entry: ActiveCustomOverlay = {
						component: undefined as never,
						done: (value?: unknown) => {
							if (entry.closed) return;
							entry.closed = true;
							uiEventLog.push("custom:close");
							resolve(value);
						},
						options,
						renderRequests: 0,
						closed: false,
					};
					const tui = {
						terminal: { rows: 30, columns: 100 },
						requestRender: () => {
							entry.renderRequests += 1;
						},
					};
					entry.component = factory(tui, fakeTheme, fakeKeybindings, entry.done);
					customOverlays.push(entry);
				});
			},
		},
	};

	const ext = createSubagentExtension({ spawnRpc });
	ext(pi as never);

	const fire = async (event: string, payload: Record<string, unknown> = {}) => {
		for (const h of handlers.get(event) ?? []) {
			await h(payload, ctx);
		}
	};
	await fire("session_start");

	const call = async (toolName: string, params: Record<string, unknown>) => {
		const tool = tools.get(toolName);
		assert.ok(tool, `tool ${toolName} not registered`);
		const execute = tool.execute as (
			id: string,
			params: Record<string, unknown>,
			signal: AbortSignal | undefined,
			onUpdate: undefined,
			ctx: unknown,
		) => Promise<{ content: { text: string }[]; details: Record<string, unknown> }>;
		const res = await execute("tc-1", params, undefined, undefined, ctx);
		return { text: res.content.map((c) => c.text).join("\n"), details: res.details };
	};

	const clickWidgetRow = (y: number) => {
		const factory = widgetComponents.get("subagent-status");
		assert.ok(factory, "widget must be installed");
		const instance = factory({ requestRender: () => undefined }, fakeTheme) as {
			handleMouse?: (event: Record<string, unknown>) => unknown;
		};
		const base = { button: "left", x: 0, y, screenX: 0, screenY: y, width: 80, height: 5, shift: false, alt: false, ctrl: false };
		instance.handleMouse?.({ ...base, type: "press" });
		instance.handleMouse?.({ ...base, type: "release" });
		instance.handleMouse?.({ ...base, type: "click" });
	};

	const runCommand = async (name: string, args = "") => {
		const cmd = commands.get(name);
		assert.ok(cmd, `command /${name} must be registered`);
		await cmd.handler(args, ctx);
	};

	const readRuns = async (): Promise<RunRecord[]> => {
		const raw = await readFileOrNull(path.join(agentDir, "subagents", SESSION_ID, "runs.json"));
		return raw ? (JSON.parse(raw) as RunRecord[]) : [];
	};

	return {
		ctx,
		call,
		clickWidgetRow,
		runCommand,
		customOverlays,
		uiEventLog,
		notifications,
		readRuns,
		shutdown: () => fire("session_shutdown"),
	};
}

async function readFileOrNull(filePath: string): Promise<string | null> {
	try {
		const { readFile } = await import("node:fs/promises");
		return await readFile(filePath, "utf8");
	} catch {
		return null;
	}
}

test("clicking live widget row outside tmux during active subagent_wait opens overlay: true inspector, streams RPC, supports scroll/steer/abort/Esc", async () => {
	await withTempAgentDir(async (agentDir) => {
		await withEnv({ PI_CODING_AGENT_DIR: agentDir, TMUX: undefined, TMUX_PANE: undefined }, async () => {
			const { spawnRpc, spawned } = createFakeRpcSpawner();
			const host = await createInspectorHost(agentDir, spawnRpc);
			try {
				const launch = await host.call("subagent", { task: "Investigate live overlay" });
				const runId = launch.details.id as string;
				await waitFor(() => spawned.length === 1 && spawned[0]!.child.commands.length >= 2);
				const child = spawned[0]!.child;

				// Start an active subagent_wait in parallel
				const waitPromise = host.call("subagent_wait", { id: runId, timeoutMs: 10_000 });

				// Click widget row 0 while subagent_wait is active and TMUX is unset
				host.clickWidgetRow(0);
				await waitFor(() => host.customOverlays.length === 1);
				const overlay = host.customOverlays[0]!;
				assert.equal(overlay.options?.overlay, true, "must open as floating overlay: true");

				// Stream live RPC events (thought, text, tool_execution_start/end)
				const beforeRenders = overlay.renderRequests;
				child.emitRecord({ type: "turn_start" });
				child.emitRecord({
					type: "message_update",
					assistantMessageEvent: { type: "thinking_delta", delta: "Checking files first..." },
				});
				child.emitRecord({
					type: "message_update",
					assistantMessageEvent: { type: "text_delta", delta: "Found the target module." },
				});
				child.emitRecord({
					type: "tool_execution_start",
					toolCallId: "t1",
					toolName: "bash",
					args: { command: "echo hello-inspector" },
				});
				child.emitRecord({
					type: "tool_execution_end",
					toolCallId: "t1",
					toolName: "bash",
					isError: false,
					result: { content: [{ type: "text", text: "hello-inspector" }] },
				});

				await waitFor(() => overlay.renderRequests > beforeRenders);
				const rendered = overlay.component.render(100).join("\n");
				assert.match(rendered, new RegExp(`agent#${runId.slice(0, 4)}`));
				assert.match(rendered, /Checking files first\.\.\./);
				assert.match(rendered, /Found the target module\./);
				assert.match(rendered, /bash/);
				assert.match(rendered, /hello-inspector/);

				// Steer mode: press 's', type steer text, press Enter -> sends RPC steer
				overlay.component.handleInput?.("s");
				for (const ch of "Focus on tests") {
					overlay.component.handleInput?.(ch);
				}
				const steerFrame = overlay.component.render(100).join("\n");
				assert.match(steerFrame, /Focus on tests/);
				overlay.component.handleInput?.("\r");
				await waitFor(() => child.commands.some((c) => c.type === "steer" && c.message === "Focus on tests"));

				// Steer mode Esc cancels steer input without closing overlay
				overlay.component.handleInput?.("s");
				overlay.component.handleInput?.("x");
				overlay.component.handleInput?.("\x1b");
				assert.equal(overlay.closed, false, "Esc in steer mode cancels steer input, not the overlay");

				// Scroll up / down
				overlay.component.handleInput?.(Key.up);
				overlay.component.handleInput?.(Key.down);

				// Esc in view mode closes overlay cleanly WITHOUT aborting the worker
				overlay.component.handleInput?.("\x1b");
				assert.equal(overlay.closed, true);
				assert.equal(
					child.commands.some((c) => c.type === "abort"),
					false,
					"Esc close must not abort the worker",
				);

				// Settle worker so waitPromise finishes cleanly
				child.emitRecord({
					type: "message_end",
					message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "All done" }] },
				});
				child.emitRecord({ type: "agent_settled", aborted: false });
				const waited = await waitPromise;
				assert.equal((waited.details.runs as RunRecord[])[0]!.status, "completed");

				// Re-open inspector on already-settled run via /subagent-inspect <id>
				void host.runCommand("subagent-inspect", runId);
				await waitFor(() => host.customOverlays.length === 2);
				const settledOverlay = host.customOverlays[1]!;
				await waitFor(() => settledOverlay.renderRequests > 0);
				const settledFrame = settledOverlay.component.render(100).join("\n");
				assert.match(settledFrame, /completed/);
				assert.match(settledFrame, /All done/);
				settledOverlay.component.handleInput?.("\x1b");
				assert.equal(settledOverlay.closed, true);
			} finally {
				await host.shutdown();
			}
		});
	});
});

test("inspector abort key (K) interrupts active RPC worker cleanly", async () => {
	await withTempAgentDir(async (agentDir) => {
		await withEnv({ PI_CODING_AGENT_DIR: agentDir }, async () => {
			const { spawnRpc, spawned } = createFakeRpcSpawner();
			const host = await createInspectorHost(agentDir, spawnRpc);
			try {
				const launch = await host.call("subagent", { task: "Abortable run" });
				const runId = launch.details.id as string;
				await waitFor(() => spawned.length === 1 && spawned[0]!.child.commands.length >= 2);
				const child = spawned[0]!.child;

				void host.runCommand("subagent-inspect", runId);
				await waitFor(() => host.customOverlays.length === 1);
				const overlay = host.customOverlays[0]!;

				overlay.component.handleInput?.("K");
				await waitFor(() => child.commands.some((c) => c.type === "abort"));
				child.emitRecord({ type: "agent_settled", aborted: true });
				overlay.component.handleInput?.("\x1b");
			} finally {
				await host.shutdown();
			}
		});
	});
});

test("forwarded worker extension_ui_request suspends open inspector overlay and restores it after prompt resolves", async () => {
	await withTempAgentDir(async (agentDir) => {
		await withEnv({ PI_CODING_AGENT_DIR: agentDir }, async () => {
			const { spawnRpc, spawned } = createFakeRpcSpawner();
			let resolvePrompt!: (choice: string | undefined) => void;
			const host = await createInspectorHost(agentDir, spawnRpc, {
				selectHandler: () =>
					new Promise<string | undefined>((resolve) => {
						resolvePrompt = resolve;
					}),
			});
			try {
				const launch = await host.call("subagent", { task: "UI focus test" });
				const runId = launch.details.id as string;
				await waitFor(() => spawned.length === 1 && spawned[0]!.child.commands.length >= 2);
				const child = spawned[0]!.child;

				// 1. Open inspector overlay on active RPC run
				void host.runCommand("subagent-inspect", runId);
				await waitFor(() => host.customOverlays.length === 1);
				assert.equal(host.customOverlays[0]!.closed, false);

				// 2. Worker emits extension_ui_request (select)
				child.emitRecord({
					type: "extension_ui_request",
					id: "ui-perm-1",
					method: "select",
					title: "Allow git:push?",
					options: ["Allow once", "Allow for session", "Deny"],
				});

				// Inspector must suspend (close) BEFORE select starts
				await waitFor(() => host.uiEventLog.includes("select:start:Allow git:push?"));
				const closeIdx = host.uiEventLog.indexOf("custom:close");
				const selectIdx = host.uiEventLog.indexOf("select:start:Allow git:push?");
				assert.ok(closeIdx !== -1 && closeIdx < selectIdx, `expected custom:close before select:start, got ${host.uiEventLog.join(" -> ")}`);
				assert.equal(host.customOverlays[0]!.closed, true);

				// 3. Parent UI resolves 'Allow once'
				resolvePrompt("Allow once");
				await waitFor(() =>
					child.uiResponses.some((r) => r.id === "ui-perm-1" && r.value === "Allow once"),
				);

				// 4. Inspector overlay automatically restores cleanly
				await waitFor(() => host.customOverlays.length === 2);
				assert.equal(host.customOverlays[1]!.closed, false);
				host.customOverlays[1]!.component.handleInput?.("\x1b");
			} finally {
				await host.shutdown();
			}
		});
	});
});

test("runAttachSubagentCli renders settled transcript and tails live stream.jsonl", async () => {
	await withTempAgentDir(async (agentDir) => {
		await withEnv({ PI_CODING_AGENT_DIR: agentDir }, async () => {
			const settledId = "aaaaaaaa-1111-4111-8111-111111111111";
			const liveId = "bbbbbbbb-2222-4222-8222-222222222222";
			const sessionDir = path.join(agentDir, "subagents", SESSION_ID);
			const settledDir = path.join(sessionDir, settledId);
			const liveDir = path.join(sessionDir, liveId);
			await mkdir(settledDir, { recursive: true });
			await mkdir(liveDir, { recursive: true });

			const childSessionFile = path.join(settledDir, "session.jsonl");
			await writeFile(childSessionFile, '{"type":"session","id":"s1"}\n', "utf8");
			await writeFile(
				path.join(settledDir, "stream.jsonl"),
				[
					JSON.stringify({ ts: 1, type: "turn_start" }),
					JSON.stringify({ ts: 2, type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "Settled summary output" }] } }),
					JSON.stringify({ ts: 3, type: "agent_settled", aborted: false }),
				].join("\n") + "\n",
				"utf8",
			);
			await writeFile(
				path.join(liveDir, "stream.jsonl"),
				JSON.stringify({ ts: 1, type: "turn_start" }) + "\n",
				"utf8",
			);
			await writeFile(
				path.join(sessionDir, "runs.json"),
				JSON.stringify([
					{
						id: settledId,
						status: "completed",
						role: "coder",
						task: "Settled task",
						runDir: settledDir,
						sessionFile: childSessionFile,
						createdAt: 1000,
						startedAt: 1000,
						finishedAt: 2000,
					},
					{
						id: liveId,
						status: "running",
						role: "coder",
						task: "Live task",
						runDir: liveDir,
						createdAt: 1000,
						startedAt: 1000,
					},
				]),
				"utf8",
			);

			// 1. Settled run
			const settledOut: string[] = [];
			const settledCode = await runAttachSubagentCli(settledId, {
				agentDir,
				stdout: (chunk) => settledOut.push(chunk),
				stderr: () => undefined,
			});
			assert.equal(settledCode, 0);
			const settledText = settledOut.join("");
			assert.match(settledText, /Settled summary output/);
			assert.match(settledText, new RegExp(`pi --session '${childSessionFile}'`));

			// 2. Live run tails until agent_settled
			const liveOut: string[] = [];
			setTimeout(() => {
				void appendFile(
					path.join(liveDir, "stream.jsonl"),
					[
						JSON.stringify({ ts: 2, type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "Live " } }),
						JSON.stringify({ ts: 3, type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "streamed line" } }),
						JSON.stringify({ ts: 4, type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "Live streamed line" }] } }),
						JSON.stringify({ ts: 5, type: "agent_settled", aborted: false }),
					].join("\n") + "\n",
					"utf8",
				);
			}, 100);

			const liveCode = await runAttachSubagentCli(liveId, {
				agentDir,
				stdout: (chunk) => liveOut.push(chunk),
				stderr: () => undefined,
			});
			assert.equal(liveCode, 0);
			const joined = liveOut.join("");
			assert.match(joined, /Live streamed line\n/, "text_delta tokens are written inline without extra newlines per token");
		});
	});
});

test("runAttachSubagentCli finds runs in legacy tmux-subagents/ alongside subagents/", async () => {
	await withTempAgentDir(async (agentDir) => {
		await withEnv({ PI_CODING_AGENT_DIR: agentDir }, async () => {
			const legacyId = "dddddddd-4444-4444-8444-444444444444";
			const canonicalSessionDir = path.join(agentDir, "subagents", SESSION_ID);
			const legacySessionDir = path.join(agentDir, "tmux-subagents", SESSION_ID);
			const legacyRunDir = path.join(legacySessionDir, legacyId);
			await mkdir(canonicalSessionDir, { recursive: true });
			await mkdir(legacyRunDir, { recursive: true });

			await writeFile(path.join(canonicalSessionDir, "runs.json"), "[]", "utf8");
			await writeFile(
				path.join(legacyRunDir, "stream.jsonl"),
				[
					JSON.stringify({ ts: 1, type: "turn_start" }),
					JSON.stringify({ ts: 2, type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "Legacy attach output" }] } }),
					JSON.stringify({ ts: 3, type: "agent_settled", aborted: false }),
				].join("\n") + "\n",
				"utf8",
			);
			await writeFile(
				path.join(legacySessionDir, "runs.json"),
				JSON.stringify([
					{
						id: legacyId,
						status: "completed",
						role: "explore",
						task: "Legacy attach task",
						runDir: legacyRunDir,
						createdAt: 1000,
						startedAt: 1000,
						finishedAt: 2000,
					},
				]),
				"utf8",
			);

			const out: string[] = [];
			const code = await runAttachSubagentCli(legacyId, {
				agentDir,
				stdout: (chunk) => out.push(chunk),
				stderr: () => undefined,
			});
			assert.equal(code, 0);
			assert.match(out.join(""), /Legacy attach output/);
		});
	});
});

test("TranscriptAccumulator deduplicates by seq and caps lines at 5000", () => {
	const acc = new TranscriptAccumulator();
	assert.equal(acc.applyRecord({ seq: 1, type: "agent_start" }), true);
	assert.equal(acc.applyRecord({ seq: 1, type: "agent_start" }), false, "duplicate seq ignored");
	for (let i = 2; i <= 5050; i++) {
		acc.applyRecord({ seq: i, type: "tool_execution_start", toolName: "read", args: { path: `f-${i}.ts` } });
	}
	assert.equal(acc.lines.length, 5000);
});

test("steering an interrupted worker via inspector sends RPC prompt and flips status back to running", async () => {
	await withTempAgentDir(async (agentDir) => {
		await withEnv({ PI_CODING_AGENT_DIR: agentDir }, async () => {
			const { spawnRpc, spawned } = createFakeRpcSpawner();
			const host = await createInspectorHost(agentDir, spawnRpc);
			try {
				const launch = await host.call("subagent", { task: "Interrupt and steer" });
				const runId = launch.details.id as string;
				await waitFor(() => spawned.length === 1 && spawned[0]!.child.commands.length >= 2);
				const child = spawned[0]!.child;
				child.on("command", (cmd: Record<string, unknown>) => {
					if (cmd.type === "abort") child.emitRecord({ type: "agent_settled", aborted: true });
				});

				await host.call("subagent_interrupt", { id: runId });
				await waitFor(async () => (await host.readRuns()).find((r) => r.id === runId)?.status === "interrupted");

				void host.runCommand("subagent-inspect", runId);
				await waitFor(() => host.customOverlays.length === 1);
				const overlay = host.customOverlays[0]!;
				overlay.component.handleInput?.("s");
				for (const ch of "Continue with fix") overlay.component.handleInput?.(ch);
				overlay.component.handleInput?.("\r");

				await waitFor(() => child.commands.some((c) => c.type === "prompt" && c.message === "Continue with fix"));
				await waitFor(async () => (await host.readRuns()).find((r) => r.id === runId)?.status === "running");
				const runs = await host.readRuns();
				assert.equal(runs.find((r) => r.id === runId)?.status, "running");
				overlay.component.handleInput?.("\x1b");
			} finally {
				await host.shutdown();
			}
		});
	});
});

test("runAttachSubagentCli emits non-streaming output past 5000 transcript lines", async () => {
	await withTempAgentDir(async (agentDir) => {
		await withEnv({ PI_CODING_AGENT_DIR: agentDir }, async () => {
			const liveId = "cccccccc-3333-4333-8333-333333333333";
			const sessionDir = path.join(agentDir, "subagents", SESSION_ID);
			const liveDir = path.join(sessionDir, liveId);
			await mkdir(liveDir, { recursive: true });

			const initialLines: string[] = [];
			for (let i = 1; i <= 5000; i++) {
				initialLines.push(
					JSON.stringify({
						ts: i,
						seq: i,
						type: "tool_execution_start",
						toolName: "read",
						args: { path: `step-${i}` },
					}),
				);
			}
			await writeFile(path.join(liveDir, "stream.jsonl"), initialLines.join("\n") + "\n", "utf8");
			await writeFile(
				path.join(sessionDir, "runs.json"),
				JSON.stringify([
					{
						id: liveId,
						status: "running",
						role: "coder",
						task: "Long live run",
						runDir: liveDir,
						createdAt: 1000,
						startedAt: 1000,
					},
				]),
				"utf8",
			);

			const liveOut: string[] = [];
			setTimeout(() => {
				const tailLines: string[] = [];
				for (let i = 5001; i <= 5005; i++) {
					tailLines.push(
						JSON.stringify({
							ts: i,
							seq: i,
							type: "tool_execution_start",
							toolName: "read",
							args: { path: `step-${i}` },
						}),
					);
				}
				tailLines.push(JSON.stringify({ ts: 5006, seq: 5006, type: "agent_settled", aborted: false }));
				void appendFile(path.join(liveDir, "stream.jsonl"), tailLines.join("\n") + "\n", "utf8");
			}, 50);

			const code = await runAttachSubagentCli(liveId, {
				agentDir,
				pollIntervalMs: 20,
				stdout: (chunk) => liveOut.push(chunk),
				stderr: () => undefined,
			});
			assert.equal(code, 0);
			const output = liveOut.join("");
			assert.match(output, /step-5001/);
			assert.match(output, /step-5005/);
			assert.match(output, /\[settled\] done/);
		});
	});
});

test("inspector handleInput uses overlay render width instead of terminal.columns for scroll bounds", async () => {
	await withTempAgentDir(async (agentDir) => {
		const runId = "dddddddd-4444-4444-8444-444444444444";
		const runDir = path.join(agentDir, runId);
		await mkdir(runDir, { recursive: true });
		const longLine = "w".repeat(105);
		const streamLines = Array.from({ length: 10 }, (_, idx) =>
			JSON.stringify({
				ts: idx + 1,
				seq: idx + 1,
				type: "message_end",
				message: { role: "assistant", content: [{ type: "text", text: longLine }] },
			}),
		);
		await writeFile(path.join(runDir, "stream.jsonl"), streamLines.join("\n") + "\n", "utf8");

		let getScroll: () => InspectorScrollState = () => ({ scrollOffset: 0, autoFollow: true });
		let renderRequests = 0;
		const component = createInspectorComponent({
			tui: {
				terminal: { rows: 30, columns: 120 },
				requestRender: () => {
					renderRequests += 1;
				},
			} as never,
			theme: fakeTheme as never,
			keybindings: fakeKeybindings as never,
			done: () => undefined,
			getRun: () => ({
				id: runId,
				role: "coder",
				status: "running",
				task: "Wrap scroll test",
				createdAt: 1000,
				startedAt: 1000,
				runDir,
			}),
			runId,
			subscribeStream: () => () => undefined,
			onSteer: async () => true,
			onAbort: async () => true,
			onMount: (controls) => {
				getScroll = controls.getScrollState;
			},
		});

		await waitFor(() => renderRequests > 0);
		component.render(102);
		const bottomOffset = getScroll().scrollOffset;
		assert.ok(bottomOffset >= 2, `expected wrapped lines to require scrolling at width 102, got offset=${bottomOffset}`);

		component.handleInput?.("k");
		component.handleInput?.("k");
		const afterUp = getScroll();
		assert.equal(afterUp.autoFollow, false);
		assert.equal(afterUp.scrollOffset, bottomOffset - 2);

		component.handleInput?.("j");
		const afterDown = getScroll();
		assert.equal(afterDown.autoFollow, false);
		assert.equal(afterDown.scrollOffset, afterUp.scrollOffset + 1);
	});
});

test("inspector renders nullable cost as unknown instead of free or omitted", async () => {
	await withTempAgentDir(async (agentDir) => {
		const runId = "eeeeeeee-4444-4444-8444-444444444444";
		const runDir = path.join(agentDir, runId);
		await mkdir(runDir, { recursive: true });
		let renderRequests = 0;
		let controls: { close: () => void } | undefined;
		const component = createInspectorComponent({
			tui: { terminal: { rows: 30, columns: 120 }, requestRender: () => { renderRequests += 1; } } as never,
			theme: fakeTheme as never,
			keybindings: fakeKeybindings as never,
			done: () => undefined,
			getRun: () => ({
				id: runId,
				status: "completed",
				task: "Nullable usage fixture",
				createdAt: 1000,
				startedAt: 1000,
				finishedAt: 2000,
				runDir,
				usage: {
					input: 10,
					output: null,
					cacheRead: 2,
					cacheWrite: 0,
					totalTokens: 12,
					cost: null,
					turns: 1,
					promptTokens: 12,
					cacheHitRate: 2 / 12,
					incomplete: true,
					warnings: ["missing cost"],
				},
			}),
			runId,
			subscribeStream: () => () => undefined,
			onSteer: async () => true,
			onAbort: async () => true,
			onMount: (mounted) => { controls = mounted; },
		});
		await waitFor(() => renderRequests > 0);
		const header = component.render(240).slice(0, 3).join("\n");
		assert.match(header, /cost unknown/);
		assert.doesNotMatch(header, /\$0\.0000/);
		controls?.close();
	});
});

test("--attach-subagent returns early without registering tools, commands, or event handlers", () => {
	const originalArgv = process.argv;
	const attachTargets: string[] = [];
	const registeredTools: string[] = [];
	const registeredCommands: string[] = [];
	const registeredEvents: string[] = [];
	const registeredFlags: string[] = [];

	const pi = {
		registerFlag: (name: string) => {
			registeredFlags.push(name);
		},
		registerCommand: (name: string) => {
			registeredCommands.push(name);
		},
		registerTool: (tool: { name: string }) => {
			registeredTools.push(tool.name);
		},
		registerMessageRenderer: () => undefined,
		registerEntryRenderer: () => undefined,
		on: (event: string) => {
			registeredEvents.push(event);
			return () => undefined;
		},
	};

	process.argv = ["node", "pi", "--attach-subagent", SESSION_ID];
	try {
		const ext = createSubagentExtension({
			attachAndExit: ((target: string) => {
				attachTargets.push(target);
				return undefined as never;
			}) as (target: string) => never,
		});
		ext(pi as never);
	} finally {
		process.argv = originalArgv;
	}

	assert.deepEqual(registeredFlags, ["attach-subagent"]);
	assert.deepEqual(attachTargets, [SESSION_ID]);
	assert.deepEqual(registeredTools, []);
	assert.deepEqual(registeredCommands, []);
	assert.deepEqual(registeredEvents, []);
});

test("TranscriptAccumulator builds structured entries with in-place streaming and tool updates, capped at 2000", () => {
	const acc = new TranscriptAccumulator();
	acc.applyRecord({ seq: 1, type: "agent_start" });
	acc.applyRecord({ seq: 2, type: "turn_start" });
	acc.applyRecord({ seq: 3, type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "First " } });
	acc.applyRecord({ seq: 4, type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "thought" } });
	acc.applyRecord({ seq: 5, type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "Hello " } });
	acc.applyRecord({ seq: 6, type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "world" } });

	let entries = acc.getEntries();
	assert.equal(entries.length, 4);
	assert.deepEqual(entries[0], { kind: "system", text: "Agent started", tone: "muted" });
	assert.deepEqual(entries[1], { kind: "turn", turn: 1 });
	assert.deepEqual(entries[2], { kind: "thinking", text: "First thought", streaming: true });
	assert.deepEqual(entries[3], { kind: "assistant", text: "Hello world", streaming: true });

	acc.applyRecord({
		seq: 7,
		type: "message_end",
		message: {
			role: "assistant",
			content: [
				{ type: "thinking", thinking: "Final thought" },
				{ type: "text", text: "Final answer" },
			],
		},
	});
	entries = acc.getEntries();
	assert.equal(entries.length, 4);
	assert.deepEqual(entries[2], { kind: "thinking", text: "Final thought", streaming: false });
	assert.deepEqual(entries[3], { kind: "assistant", text: "Final answer", streaming: false });

	// Tool start -> update (in-place) -> end (in-place)
	acc.applyRecord({
		seq: 8,
		type: "tool_execution_start",
		toolCallId: "call-1",
		toolName: "bash",
		args: { command: "ls -la" },
	});
	const partialLines = Array.from({ length: 15 }, (_, i) => `part-${i + 1}`).join("\n");
	acc.applyRecord({
		seq: 9,
		type: "tool_execution_update",
		toolCallId: "call-1",
		toolName: "bash",
		partialResult: { content: [{ type: "text", text: partialLines }] },
	});
	entries = acc.getEntries();
	assert.equal(entries.length, 5);
	const runningTool = entries[4]!;
	assert.equal(runningTool.kind, "tool");
	if (runningTool.kind === "tool") {
		assert.equal(runningTool.status, "running");
		assert.equal(runningTool.partialOutput?.split("\n").length, 15);
		assert.match(runningTool.partialOutput ?? "", /part-15/);
	}

	const endLines = Array.from({ length: 70 }, (_, i) => `out-${i + 1}`).join("\n");
	acc.applyRecord({
		seq: 10,
		type: "tool_execution_end",
		toolCallId: "call-1",
		toolName: "bash",
		isError: false,
		result: { content: [{ type: "text", text: endLines }] },
	});
	entries = acc.getEntries();
	assert.equal(entries.length, 5, "tool_execution_end updates running entry in-place");
	const doneTool = entries[4]!;
	if (doneTool.kind === "tool") {
		assert.equal(doneTool.status, "ok");
		assert.equal(doneTool.totalOutputLines, 70);
		assert.equal(doneTool.output?.split("\n").length, 70);
		assert.equal(doneTool.partialOutput, undefined);
	}

	acc.pushNote("[steer] Check edge cases");
	acc.applyRecord({ seq: 11, type: "extension_ui_request", method: "confirm", title: "Proceed?" });
	acc.applyRecord({ seq: 12, type: "agent_settled", aborted: false });
	entries = acc.getEntries();
	assert.deepEqual(entries[5], { kind: "user", text: "Check edge cases", isSteer: true });
	assert.deepEqual(entries[6], { kind: "ui", method: "confirm", title: "Proceed?" });
	assert.deepEqual(entries[7], { kind: "system", text: "Agent settled (done)", tone: "success" });

	// Entry cap at 2000
	for (let i = 13; i <= 2050; i++) {
		acc.applyRecord({ seq: i, type: "tool_execution_start", toolCallId: `c-${i}`, toolName: "read", args: { path: `f${i}.ts` } });
	}
	assert.equal(acc.getEntries().length, 2000);
});

test("inspector renders Pi-native markdown, tool cards, collapsible thinking, steer cards, scrollbar, and 92%/90% spacious overlay", async () => {
	await withTempAgentDir(async (agentDir) => {
		const runId = "eeeeeeee-5555-4555-8555-555555555555";
		const runDir = path.join(agentDir, runId);
		await mkdir(runDir, { recursive: true });
		const manyToolLines = Array.from({ length: 14 }, (_, i) => `result-line-${i + 1}`).join("\n");
		const streamRecords = [
			{ seq: 1, type: "turn_start" },
			{
				seq: 2,
				type: "message_end",
				message: {
					role: "assistant",
					content: [
						{ type: "thinking", thinking: "Line one of thought\nLine two of thought" },
						{ type: "text", text: "# Summary\n\n- Item **one**\n\n```ts\nconst x = 42;\n```" },
					],
				},
			},
			{
				seq: 3,
				type: "tool_execution_start",
				toolCallId: "t-ok",
				toolName: "bash",
				args: { command: "npm test" },
			},
			{
				seq: 4,
				type: "tool_execution_end",
				toolCallId: "t-ok",
				toolName: "bash",
				isError: false,
				result: { content: [{ type: "text", text: manyToolLines }] },
			},
			{
				seq: 5,
				type: "tool_execution_start",
				toolCallId: "t-err",
				toolName: "read",
				args: { path: "missing.ts" },
			},
			{
				seq: 6,
				type: "tool_execution_end",
				toolCallId: "t-err",
				toolName: "read",
				isError: true,
				result: { content: [{ type: "text", text: "ENOENT: no such file" }] },
			},
			{
				seq: 7,
				type: "message_end",
				message: { role: "user", content: [{ type: "text", text: "Please double check" }] },
			},
		];
		await writeFile(
			path.join(runDir, "stream.jsonl"),
			streamRecords.map((r) => JSON.stringify(r)).join("\n") + "\n",
			"utf8",
		);

		let renderRequests = 0;
		const component = createInspectorComponent({
			tui: {
				terminal: { rows: 50, columns: 140 },
				requestRender: () => {
					renderRequests += 1;
				},
			} as never,
			theme: fakeTheme as never,
			keybindings: fakeKeybindings as never,
			done: () => undefined,
			getRun: () => ({
				id: runId,
				role: "coder",
				model: "claude-sonnet",
				status: "completed",
				task: "Render rich inspector",
				createdAt: 1000,
				startedAt: 1000,
				finishedAt: 4000,
				runDir,
			}),
			runId,
			subscribeStream: () => () => undefined,
			onSteer: async () => true,
			onAbort: async () => true,
		});

		await waitFor(() => renderRequests > 0);
		const lines = component.render(100);
		const frame = lines.join("\n");

		// Tall terminal uses full 90% height (50 * 0.9 - 6 = 39 body rows + 6 chrome = 45 total rows)
		assert.equal(lines.length, 45, "tall terminal should not be capped at 28 body rows");

		// Rounded borders, status badge, [PAUSED] for settled, footer hints
		assert.match(lines[0]!, /^╭─/);
		assert.match(lines[lines.length - 1]!, /^╰─.*╯$/);
		assert.match(frame, /coder#eeee/);
		assert.match(frame, /✓ completed/);
		assert.match(frame, /\[PAUSED\]/);
		assert.match(frame, /t think · o tools/);

		// Turn divider, thinking rail, markdown, tool cards, user header
		assert.match(frame, /── turn 1 ──/);
		assert.match(frame, /│ Line one of thought/);
		assert.match(frame, /Summary/);
		assert.match(frame, /const x = 42;/);
		assert.match(frame, /✓ bash npm test/);
		assert.match(frame, /… \+8 more lines \(press o to expand\)/);
		assert.match(frame, /✗ read missing\.ts/);
		assert.match(frame, /❯ User:/);

		// Toggle 't' collapses thinking
		component.handleInput?.("t");
		const collapsedThoughts = component.render(100).join("\n");
		assert.match(collapsedThoughts, /▸ thinking \(2 lines — press t to expand\)/);
		assert.doesNotMatch(collapsedThoughts, /│ Line one of thought/);

		// Toggle 'o' expands tool output and triggers scrollbar on overflow
		component.handleInput?.("o");
		const expandedTools = component.render(100).join("\n");
		assert.match(expandedTools, /result-line-14/);
		assert.doesNotMatch(expandedTools, /press o to expand/);
	});
});

test("openSubagentInspector uses 92% width and 90% maxHeight overlay options", async () => {
	await withTempAgentDir(async (agentDir) => {
		await withEnv({ PI_CODING_AGENT_DIR: agentDir }, async () => {
			const { spawnRpc, spawned } = createFakeRpcSpawner();
			const host = await createInspectorHost(agentDir, spawnRpc);
			try {
				const launch = await host.call("subagent", { task: "Overlay dimensions test" });
				const runId = launch.details.id as string;
				await waitFor(() => spawned.length === 1 && spawned[0]!.child.commands.length >= 2);
				void host.runCommand("subagent-inspect", runId);
				await waitFor(() => host.customOverlays.length === 1);
				const overlayOpts = host.customOverlays[0]!.options?.overlayOptions as Record<string, unknown>;
				assert.equal(overlayOpts?.width, "92%");
				assert.equal(overlayOpts?.maxHeight, "90%");
				host.customOverlays[0]!.component.handleInput?.("\x1b");
			} finally {
				await host.shutdown();
			}
		});
	});
});

test("subagent renderResult uses RPC-native role and shortId instead of legacy tmuxSession", () => {
	const tools = new Map<string, Record<string, unknown>>();
	const pi = {
		registerFlag: () => undefined,
		registerCommand: () => undefined,
		getFlag: () => undefined,
		registerTool: (tool: Record<string, unknown>) => {
			tools.set(tool.name as string, tool);
		},
		registerMessageRenderer: () => undefined,
		registerEntryRenderer: () => undefined,
		on: () => () => undefined,
		getThinkingLevel: () => "medium",
		getActiveTools: () => ["read"],
		sendMessage: () => undefined,
		events: { emit: () => undefined, on: () => () => undefined },
	};
	const ext = createSubagentExtension();
	ext(pi as never);
	const subagentTool = tools.get("subagent");
	assert.ok(subagentTool);
	const renderResult = subagentTool.renderResult as (
		result: { content: { type: string; text: string }[]; details: unknown },
		options: unknown,
		theme: typeof fakeTheme,
	) => { render: (w: number) => string[] };

	const comp = renderResult(
		{
			content: [],
			details: {
				id: "abcdef12-3456-4789-8abc-def012345678",
				role: "coder",
				status: "running",
				task: "Implement feature X cleanly",
				provider: "example",
				model: "claude-sonnet",
				thinking: "medium",
				tmuxSession: "pi-agent-abcdef12-3456-4789-8abc-def012345678",
				attachCommand: "pi --attach-subagent 'abcdef12-3456-4789-8abc-def012345678'",
			},
		},
		{},
		fakeTheme,
	);
	const rendered = comp.render(100).join("\n");
	assert.match(rendered, /coder#abcd/);
	assert.match(rendered, /Implement feature X cleanly/);
	assert.doesNotMatch(rendered, /pi-agent-/);

	const expanded = renderResult(
		{
			content: [],
			details: {
				id: "abcdef12-3456-4789-8abc-def012345678",
				role: "coder",
				status: "running",
				task: "Implement feature X cleanly",
				provider: "example",
				model: "claude-sonnet",
				thinking: "medium",
				tmuxSession: "pi-agent-abcdef12-3456-4789-8abc-def012345678",
				attachCommand: "pi --attach-subagent 'abcdef12-3456-4789-8abc-def012345678'",
			},
		},
		{ expanded: true },
		fakeTheme,
	)
		.render(100)
		.join("\n");
	assert.match(expanded, /example\/claude-sonnet \(medium\)/);
	assert.doesNotMatch(expanded, /pi-agent-/);
	assert.match(expanded, /attach: pi --attach-subagent/);
});

test("TranscriptAccumulator does not clobber call-A when tool_execution_end or update arrives for call-B with same toolName, and caps partialOutput at 24 lines", () => {
	const acc = new TranscriptAccumulator();
	acc.applyRecord({
		seq: 1,
		type: "tool_execution_start",
		toolCallId: "call-A",
		toolName: "bash",
		args: { command: "sleep 10" },
	});

	// Update for an unknown call-B must NOT clobber call-A's partialOutput
	acc.applyRecord({
		seq: 2,
		type: "tool_execution_update",
		toolCallId: "call-B",
		toolName: "bash",
		partialResult: { content: [{ type: "text", text: "call-B-line" }] },
	});

	// End for call-B must NOT mark call-A as completed; it should append a separate entry for call-B
	acc.applyRecord({
		seq: 3,
		type: "tool_execution_end",
		toolCallId: "call-B",
		toolName: "bash",
		isError: false,
		result: { content: [{ type: "text", text: "call-B-done" }] },
	});

	const entries = acc.getEntries();
	assert.equal(entries.length, 2);
	const entryA = entries[0]!;
	const entryB = entries[1]!;
	assert.equal(entryA.kind, "tool");
	assert.equal(entryB.kind, "tool");
	if (entryA.kind === "tool" && entryB.kind === "tool") {
		assert.equal(entryA.callId, "call-A");
		assert.equal(entryA.status, "running");
		assert.equal(entryA.partialOutput, undefined);
		assert.equal(entryB.callId, "call-B");
		assert.equal(entryB.status, "ok");
		assert.equal(entryB.output, "call-B-done");
	}

	// Update for call-A keeps up to 24 partialOutput lines
	const thirtyLines = Array.from({ length: 30 }, (_, i) => `partial-${i + 1}`).join("\n");
	acc.applyRecord({
		seq: 4,
		type: "tool_execution_update",
		toolCallId: "call-A",
		toolName: "bash",
		partialResult: { content: [{ type: "text", text: thirtyLines }] },
	});
	const updatedA = acc.getEntries()[0]!;
	if (updatedA.kind === "tool") {
		const kept = updatedA.partialOutput?.split("\n") ?? [];
		assert.equal(kept.length, 24);
		assert.equal(kept[0], "partial-7");
		assert.equal(kept[23], "partial-30");
	}
});

test("safeDim applies theme.fg('dim', ...) when theme.dim is undefined (matching real Pi Theme)", async () => {
	const fgCalls: { color: string; text: string }[] = [];
	const realLikeTheme = {
		fg: (color: string, text: string) => {
			fgCalls.push({ color, text });
			return color === "dim" ? `<dim>${text}</dim>` : text;
		},
		bg: (_color: string, text: string) => text,
		bold: (text: string) => text,
		italic: (text: string) => text,
		underline: (text: string) => text,
		strikethrough: (text: string) => text,
	};

	assert.equal(safeDim(realLikeTheme as never, "hello"), "<dim>hello</dim>");
	assert.deepEqual(fgCalls, [{ color: "dim", text: "hello" }]);

	// Also verify createInspectorComponent uses fg('dim', ...) when theme.dim is absent
	fgCalls.length = 0;
	let renderRequests = 0;
	let emitStream: ((ev: { runId: string; record: Record<string, unknown> }) => void) | undefined;
	const comp = createInspectorComponent({
		tui: {
			terminal: { rows: 30, columns: 100 },
			requestRender: () => {
				renderRequests += 1;
			},
		} as never,
		theme: realLikeTheme as never,
		keybindings: fakeKeybindings as never,
		done: () => undefined,
		getRun: () => undefined,
		runId: "ffffffff-6666-4666-8666-666666666666",
		subscribeStream: (_runId, listener) => {
			emitStream = listener as typeof emitStream;
			return () => undefined;
		},
		onSteer: async () => true,
		onAbort: async () => true,
	});
	emitStream?.({
		runId: "ffffffff-6666-4666-8666-666666666666",
		record: { seq: 1, type: "turn_start" },
	});
	const rendered = comp.render(80).join("\n");
	assert.match(rendered, /<dim>── turn 1 ──<\/dim>/);
	assert.ok(fgCalls.some((c) => c.color === "dim" && c.text === "── turn 1 ──"));
	assert.equal(renderRequests, 1);
});

test("/subagent-inspect picker bounds settled runs to 10 most recent while keeping all live runs and direct lookup", async () => {
	await withTempAgentDir(async (agentDir) => {
		await withEnv({ PI_CODING_AGENT_DIR: agentDir, PI_SUBAGENT_CHILD_MODE: "rpc", PI_SUBAGENT_MAX_CONCURRENT: "2" }, async () => {
			const sessionDir = path.join(agentDir, "subagents", SESSION_ID);
			await mkdir(sessionDir, { recursive: true });

			const settledCount = 13;
			const settledRecords: Partial<RunRecord>[] = [];
			for (let i = 0; i < settledCount; i++) {
				const id = `${String(i).padStart(2, "0")}000000-0000-4000-8000-000000000000`;
				const runDir = path.join(sessionDir, id);
				await mkdir(runDir, { recursive: true });
				await writeFile(
					path.join(runDir, "stream.jsonl"),
					[
						JSON.stringify({ ts: 1, type: "turn_start" }),
						JSON.stringify({ ts: 2, type: "message_end", message: { role: "assistant", content: [{ type: "text", text: `Output from settled ${i}` }] } }),
						JSON.stringify({ ts: 3, type: "agent_settled", aborted: false }),
					].join("\n") + "\n",
					"utf8",
				);
				settledRecords.push({
					id,
					task: `Settled task ${i}`,
					cwd: process.cwd(),
					provider: "example",
					model: "parent/model",
					thinking: "medium",
					role: "explore",
					runDir,
					resultPath: path.join(runDir, "result.json"),
					status: i % 2 === 0 ? "completed" : "failed",
					createdAt: 1000 + i,
					startedAt: 1000 + i,
					finishedAt: 2000 + i,
				});
			}
			await writeFile(path.join(sessionDir, "runs.json"), JSON.stringify(settledRecords), "utf8");

			const { spawnRpc, spawned } = createFakeRpcSpawner();
			let capturedTitle = "";
			let capturedOptions: string[] = [];
			const host = await createInspectorHost(agentDir, spawnRpc, {
				selectHandler: async (title, options) => {
					capturedTitle = title;
					capturedOptions = options;
					return undefined;
				},
			});

			let liveId1: string | undefined;
			let liveId2: string | undefined;
			let queuedId: string | undefined;
			try {
				const launch1 = await host.call("subagent", { role: "explore", task: "Live task 1" });
				liveId1 = launch1.details.id as string;
				const launch2 = await host.call("subagent", { role: "coder", task: "Live task 2" });
				liveId2 = launch2.details.id as string;
				const launch3 = await host.call("subagent", { role: "explore", task: "Queued task 3" });
				queuedId = launch3.details.id as string;

				await waitFor(() => spawned.length === 2);

				// 1. Picker mode (no id): all live runs (queued + running, newest first) + 10 most-recent settled runs (newest first)
				await host.runCommand("subagent-inspect", "");
				assert.equal(capturedTitle, "Inspect subagent run");
				assert.equal(capturedOptions.length, 13, "3 live (1 queued + 2 running) + 10 most-recent settled");
				assert.match(capturedOptions[0]!, new RegExp(`^${queuedId.slice(0, 8)} \\[queued\\] explore — Queued task 3$`));
				assert.match(capturedOptions[1]!, new RegExp(`^${liveId2.slice(0, 8)} \\[running\\] coder — Live task 2$`));
				assert.match(capturedOptions[2]!, new RegExp(`^${liveId1.slice(0, 8)} \\[running\\] explore — Live task 1$`));

				for (let offset = 0; offset < 10; offset++) {
					const idx = settledCount - 1 - offset;
					const expectedPrefix = `${String(idx).padStart(2, "0")}000000`;
					const expectedStatus = idx % 2 === 0 ? "completed" : "failed";
					assert.match(
						capturedOptions[3 + offset]!,
						new RegExp(`^${expectedPrefix} \\[${expectedStatus}\\] explore — Settled task ${idx}$`),
					);
				}

				for (let older = 0; older < 3; older++) {
					const olderPrefix = `${String(older).padStart(2, "0")}000000`;
					assert.equal(
						capturedOptions.some((opt) => opt.startsWith(olderPrefix)),
						false,
						`older settled run ${olderPrefix} must not be in picker`,
					);
				}

				// 2. Direct lookup by id for an older (>10th) settled run still opens it
				const oldId = settledRecords[0]!.id!;
				void host.runCommand("subagent-inspect", oldId);
				await waitFor(() => host.customOverlays.length === 1);
				const overlay = host.customOverlays[0]!;
				await waitFor(() => overlay.renderRequests > 0);
				const frame = overlay.component.render(100).join("\n");
				assert.match(frame, new RegExp(`explore#${oldId.slice(0, 4)} \\[16/16\\]`));
				assert.match(frame, /Output from settled 0/);
				overlay.component.handleInput?.("\x1b");

				// 3. subagent_status with no id omits oldest settled runs with a hidden-count footer,
				//    while subagent_status({ id: oldestSettledId }) still resolves the older settled run.
				const statusList = await host.call("subagent_status", {});
				assert.equal(statusList.text.includes(oldId), false, "oldest settled run must be omitted from list view");
				assert.match(statusList.text, /3 older settled entries hidden; any run or plan remains inspectable via subagent_status\(\{ id \}\)\./);
				assert.ok(statusList.text.includes(queuedId), "queued run must appear in status list");
				assert.ok(statusList.text.includes(liveId1), "running run 1 must appear in status list");
				assert.ok(statusList.text.includes(liveId2), "running run 2 must appear in status list");

				const statusOld = await host.call("subagent_status", { id: oldId });
				assert.match(statusOld.text, new RegExp(oldId));
				assert.match(statusOld.text, /completed/);
			} finally {
				if (queuedId) {
					await host.call("subagent_cancel", { id: queuedId }).catch(() => undefined);
				}
				for (const entry of spawned) {
					entry.child.emitRecord({
						type: "message_end",
						message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Done" }] },
					});
					entry.child.emitRecord({ type: "agent_settled", aborted: false });
				}
				if (liveId1 && liveId2) {
					await host.call("subagent_wait", { ids: [liveId1, liveId2], timeoutMs: 5000 }).catch(() => undefined);
				}
				await host.shutdown();
			}
		});
	});
});

test("inspector run switcher supports Tab/Shift+Tab/[/] with [i/N] header, toggle persistence, and scroll reset", async () => {
	await withTempAgentDir(async (agentDir) => {
		const liveId = "aaaa1111-0000-4000-8000-000000000001";
		const failedId = "bbbb2222-0000-4000-8000-000000000002";
		const completedId = "cccc3333-0000-4000-8000-000000000003";

		const mkRunDir = async (id: string, bodyText: string, includeManyLines = false) => {
			const dir = path.join(agentDir, id);
			await mkdir(dir, { recursive: true });
			const lines = [
				{ seq: 1, type: "turn_start" },
				{
					seq: 2,
					type: "message_end",
					message: {
						role: "assistant",
						content: [
							{ type: "thinking", thinking: `Thought for ${id}` },
							{
								type: "text",
								text: includeManyLines
									? Array.from({ length: 40 }, (_, i) => `${bodyText} line ${i + 1}`).join("\n")
									: bodyText,
							},
						],
					},
				},
				{
					seq: 3,
					type: "tool_execution_start",
					toolCallId: `tc-${id}`,
					toolName: "bash",
					args: { command: "echo hi" },
				},
				{
					seq: 4,
					type: "tool_execution_end",
					toolCallId: `tc-${id}`,
					toolName: "bash",
					isError: false,
					result: {
						content: [
							{
								type: "text",
								text: Array.from({ length: 10 }, (_, i) => `tool-${id.slice(0, 4)}-${i + 1}`).join("\n"),
							},
						],
					},
				},
			];
			await writeFile(path.join(dir, "stream.jsonl"), lines.map((l) => JSON.stringify(l)).join("\n") + "\n", "utf8");
			return dir;
		};

		const liveDir = await mkRunDir(liveId, "Live body", true);
		const failedDir = await mkRunDir(failedId, "Failed body", true);
		const completedDir = await mkRunDir(completedId, "Completed body", false);

		const runMap = new Map([
			[
				liveId,
				{
					id: liveId,
					role: "coder",
					model: "sonnet",
					status: "running",
					task: "First line of live task\nSecond line of live task",
					createdAt: 1000,
					startedAt: 1000,
					runDir: liveDir,
				},
			],
			[
				failedId,
				{
					id: failedId,
					role: "explore",
					model: "haiku",
					status: "failed",
					task: "First line of failed task\nSecond line of failed task",
					createdAt: 2000,
					startedAt: 2000,
					finishedAt: 5000,
					runDir: failedDir,
				},
			],
			[
				completedId,
				{
					id: completedId,
					role: "reviewer",
					model: "opus",
					status: "completed",
					task: "Completed task prompt",
					createdAt: 3000,
					startedAt: 3000,
					finishedAt: 6000,
					runDir: completedDir,
				},
			],
		]);

		const subscriptions: string[] = [];
		const unsubscriptions: string[] = [];
		let scrollControls: { close: () => void; getScrollState: () => InspectorScrollState; getRunId: () => string } | undefined;
		let renderRequests = 0;

		const component = createInspectorComponent({
			tui: {
				terminal: { rows: 24, columns: 100 },
				requestRender: () => {
					renderRequests += 1;
				},
			} as never,
			theme: fakeTheme as never,
			keybindings: fakeKeybindings as never,
			done: () => undefined,
			getRun: (id) => runMap.get(id),
			runId: liveId,
			listRunIds: () => [liveId, failedId, completedId],
			subscribeStream: (id) => {
				subscriptions.push(id);
				return () => {
					unsubscriptions.push(id);
				};
			},
			onSteer: async () => true,
			onAbort: async () => true,
			onMount: (controls) => {
				scrollControls = controls;
			},
		});

		try {
			await waitFor(() => renderRequests > 0);
			// Toggle t (hide thoughts), o (expand tools), p (full task)
			component.handleInput?.("t");
			component.handleInput?.("o");
			component.handleInput?.("p");

			const frame1 = component.render(100).join("\n");
			assert.match(frame1, /coder#aaaa \[1\/3\]/);
			assert.match(frame1, /\[FOLLOW\]/);
			assert.match(frame1, /Second line of live task/);
			assert.match(frame1, /tool-aaaa-10/);

			// Switch forward with Tab -> failedId [2/3] (settled -> PAUSED at top, toggles preserved)
			const rendersBeforeTab = renderRequests;
			component.handleInput?.("\t");
			await waitFor(() => renderRequests > rendersBeforeTab + 1 && unsubscriptions.includes(liveId));
			assert.equal(scrollControls?.getRunId(), failedId);
			const frame2 = component.render(100).join("\n");
			assert.match(frame2, /explore#bbbb \[2\/3\]/);
			assert.match(frame2, /\[PAUSED\]/);
			assert.equal(scrollControls?.getScrollState().scrollOffset, 0);
			assert.equal(scrollControls?.getScrollState().autoFollow, false);
			assert.match(frame2, /Second line of failed task/, "p toggle preserved across switch");
			assert.match(frame2, /▸ thinking/, "t toggle preserved across switch");

			// Switch forward with ']' -> completedId [3/3]
			const rendersBeforeBracket = renderRequests;
			component.handleInput?.("]");
			await waitFor(() => renderRequests > rendersBeforeBracket + 1 && unsubscriptions.includes(failedId));
			const frame3 = component.render(100).join("\n");
			assert.match(frame3, /reviewer#cccc \[3\/3\]/);
			assert.match(frame3, /tool-cccc-8/, "o toggle preserved across switch");

			// Wrap forward with Tab -> liveId [1/3] (live -> FOLLOW at bottom)
			const rendersBeforeWrap = renderRequests;
			component.handleInput?.("\t");
			await waitFor(() => renderRequests > rendersBeforeWrap + 1 && unsubscriptions.includes(completedId));
			const frameBackTo1 = component.render(100).join("\n");
			assert.match(frameBackTo1, /coder#aaaa \[1\/3\]/);
			assert.match(frameBackTo1, /\[FOLLOW\]/);
			assert.equal(scrollControls?.getScrollState().autoFollow, true);

			// Switch backward with Shift+Tab -> completedId [3/3], then '[' -> failedId [2/3]
			const rendersBeforeShiftTab = renderRequests;
			component.handleInput?.("\x1b[Z");
			await waitFor(() => renderRequests > rendersBeforeShiftTab);
			assert.equal(scrollControls?.getRunId(), completedId);

			const rendersBeforeLeftBracket = renderRequests;
			component.handleInput?.("[");
			await waitFor(() => renderRequests > rendersBeforeLeftBracket);
			assert.equal(scrollControls?.getRunId(), failedId);
		} finally {
			scrollControls?.close();
		}
	});
});

test("inspector 1s live metadata ticker updates elapsed/spinner and cleans up on close", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval", "Date"], now: 10_000 });
	await withTempAgentDir(async (agentDir) => {
		const runId = "dddd4444-0000-4000-8000-000000000004";
		const runDir = path.join(agentDir, runId);
		await mkdir(runDir, { recursive: true });
		await writeFile(
			path.join(runDir, "stream.jsonl"),
			JSON.stringify({
				seq: 1,
				type: "tool_execution_start",
				toolCallId: "t-live",
				toolName: "bash",
				args: { command: "sleep 10" },
				ts: 9000,
			}) + "\n",
			"utf8",
		);

		let renderRequests = 0;
		let controls: { close: () => void } | undefined;
		const component = createInspectorComponent({
			tui: {
				terminal: { rows: 24, columns: 100 },
				requestRender: () => {
					renderRequests += 1;
				},
			} as never,
			theme: fakeTheme as never,
			keybindings: fakeKeybindings as never,
			done: () => undefined,
			getRun: () => ({
				id: runId,
				role: "coder",
				model: "sonnet",
				status: "running",
				task: "Ticker test",
				createdAt: 8000,
				startedAt: 8000,
				runDir,
			}),
			runId,
			subscribeStream: () => () => undefined,
			onSteer: async () => true,
			onAbort: async () => true,
			onMount: (c) => {
				controls = c;
			},
		});

		// Wait for loadInitialTranscript to finish
		await waitFor(() => renderRequests > 0);
		const frame0 = component.render(100).join("\n");
		assert.match(frame0, /⠋ running/);
		assert.match(frame0, /· 2s ·/);
		assert.match(frame0, /bash sleep 10 \(1s\)/);

		const rendersBeforeTick = renderRequests;
		t.mock.timers.tick(1000);
		assert.ok(renderRequests > rendersBeforeTick, "1s ticker must requestRender");
		const frame1 = component.render(100).join("\n");
		assert.match(frame1, /⠙ running/);
		assert.match(frame1, /· 3s ·/);
		assert.match(frame1, /bash sleep 10 \(2s\)/);

		// Close overlay -> ticker must stop
		controls?.close();
		const rendersAfterClose = renderRequests;
		t.mock.timers.tick(3000);
		assert.equal(renderRequests, rendersAfterClose, "closing overlay must clear 1s ticker");
	});
});

test("inspector supports p full task toggle, e jump-to-error, and n jump-to-next-tool", async () => {
	await withTempAgentDir(async (agentDir) => {
		const runId = "eeee5555-0000-4000-8000-000000000005";
		const runDir = path.join(agentDir, runId);
		await mkdir(runDir, { recursive: true });
		const padText = Array.from({ length: 15 }, (_, i) => `filler-${i + 1}`).join("\n");
		const records = [
			{ seq: 1, type: "turn_start" },
			{ seq: 2, type: "message_end", message: { role: "assistant", content: [{ type: "text", text: padText }] } },
			{ seq: 3, type: "tool_execution_start", toolCallId: "t1", toolName: "read", args: { path: "a.ts" } },
			{ seq: 4, type: "tool_execution_end", toolCallId: "t1", toolName: "read", isError: false, result: { content: [{ type: "text", text: "ok-a" }] } },
			{ seq: 5, type: "message_end", message: { role: "assistant", content: [{ type: "text", text: padText }] } },
			{ seq: 6, type: "tool_execution_start", toolCallId: "t2", toolName: "bash", args: { command: "false" } },
			{ seq: 7, type: "tool_execution_end", toolCallId: "t2", toolName: "bash", isError: true, result: { content: [{ type: "text", text: "boom-err" }] } },
			{ seq: 8, type: "message_end", message: { role: "assistant", content: [{ type: "text", text: padText }] } },
			{ seq: 9, type: "tool_execution_start", toolCallId: "t3", toolName: "write", args: { path: "b.ts" } },
			{ seq: 10, type: "tool_execution_end", toolCallId: "t3", toolName: "write", isError: false, result: { content: [{ type: "text", text: "ok-b" }] } },
		];
		await writeFile(path.join(runDir, "stream.jsonl"), records.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");

		let renderRequests = 0;
		let controls: { getScrollState: () => InspectorScrollState } | undefined;
		const component = createInspectorComponent({
			tui: {
				terminal: { rows: 20, columns: 100 },
				requestRender: () => {
					renderRequests += 1;
				},
			} as never,
			theme: fakeTheme as never,
			keybindings: fakeKeybindings as never,
			done: () => undefined,
			getRun: () => ({
				id: runId,
				role: "coder",
				model: "sonnet",
				status: "failed",
				task: "Task line one\nTask line two\nTask line three",
				createdAt: 1000,
				startedAt: 1000,
				finishedAt: 2000,
				runDir,
			}),
			runId,
			subscribeStream: () => () => undefined,
			onSteer: async () => true,
			onAbort: async () => true,
			onMount: (c) => {
				controls = c;
			},
		});

		await waitFor(() => renderRequests > 0);
		const collapsedTaskFrame = component.render(100).join("\n");
		assert.match(collapsedTaskFrame, /Task line one Task line two Task line three/);

		// Press 'p' -> full wrapped multi-line task prompt
		component.handleInput?.("p");
		const expandedTaskLines = component.render(100);
		assert.ok(expandedTaskLines.some((l) => l.includes("│ Task line one")));
		assert.ok(expandedTaskLines.some((l) => l.includes("│ Task line two")));
		assert.ok(expandedTaskLines.some((l) => l.includes("│ Task line three")));

		// Press 'p' again -> back to single-line subheader
		component.handleInput?.("p");
		const recollapsedTaskFrame = component.render(100).join("\n");
		assert.match(recollapsedTaskFrame, /Task line one Task line two Task line three/);

		// Jump with 'n' through tool entries (t1 -> t2 -> t3 -> wrap to t1)
		assert.equal(controls?.getScrollState().scrollOffset, 0);
		component.handleInput?.("n");
		const offsetT1 = controls!.getScrollState().scrollOffset;
		assert.ok(offsetT1 > 0, "n jumps to first tool");

		component.handleInput?.("n");
		const offsetT2 = controls!.getScrollState().scrollOffset;
		assert.ok(offsetT2 > offsetT1, "n jumps to second tool");

		component.handleInput?.("n");
		const offsetT3 = controls!.getScrollState().scrollOffset;
		assert.ok(offsetT3 > offsetT2, "n jumps to third tool");

		component.handleInput?.("n");
		assert.equal(controls!.getScrollState().scrollOffset, offsetT1, "n wraps back to first tool");

		// Jump with 'e' to error entry (t2)
		component.handleInput?.("e");
		assert.equal(controls!.getScrollState().scrollOffset, offsetT2, "e jumps to error tool entry");
	});
});

test("inspector caps collapsed tool output at 6 lines and expanded (o) at 500 lines with attach-cli retention", async () => {
	await withTempAgentDir(async (agentDir) => {
		const runId = "ffff6666-0000-4000-8000-000000000006";
		const runDir = path.join(agentDir, runId);
		await mkdir(runDir, { recursive: true });
		const bigOutput = Array.from({ length: 550 }, (_, i) => `result-line-${i + 1}`).join("\n");
		const records = [
			{ seq: 1, type: "tool_execution_start", toolCallId: "t-big", toolName: "bash", args: { command: "seq 550" } },
			{ seq: 2, type: "tool_execution_end", toolCallId: "t-big", toolName: "bash", isError: false, result: { content: [{ type: "text", text: bigOutput }] } },
		];
		await writeFile(path.join(runDir, "stream.jsonl"), records.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");

		let renderRequests = 0;
		const component = createInspectorComponent({
			tui: {
				terminal: { rows: 600, columns: 100 },
				requestRender: () => {
					renderRequests += 1;
				},
			} as never,
			theme: fakeTheme as never,
			keybindings: fakeKeybindings as never,
			done: () => undefined,
			getRun: () => ({
				id: runId,
				role: "coder",
				model: "sonnet",
				status: "completed",
				task: "500-line cap test",
				createdAt: 1000,
				startedAt: 1000,
				finishedAt: 2000,
				runDir,
			}),
			runId,
			subscribeStream: () => () => undefined,
			onSteer: async () => true,
			onAbort: async () => true,
		});

		await waitFor(() => renderRequests > 0);
		const collapsed = component.render(100).join("\n");
		assert.match(collapsed, /result-line-6/);
		assert.doesNotMatch(collapsed, /result-line-7/);
		assert.match(collapsed, /… \+544 more lines \(press o to expand\)/);

		component.handleInput?.("o");
		const expanded = component.render(100).join("\n");
		assert.match(expanded, /result-line-500/);
		assert.doesNotMatch(expanded, /result-line-501/);
		assert.match(expanded, /… \+50 more lines/);
	});
});

test("inspector strips non-SGR ANSI control sequences while preserving SGR colors and intact borders", async () => {
	await withTempAgentDir(async (agentDir) => {
		const runId = "99997777-0000-4000-8000-000000000007";
		const runDir = path.join(agentDir, runId);
		await mkdir(runDir, { recursive: true });
		const dirty = "\x1b[2J\x1b[10;5H\x1b]0;evil-title\x07\x1b[31mred-text\x1b[0m\x1b[2K";
		const records = [
			{ seq: 1, type: "tool_execution_start", toolCallId: "t-ansi", toolName: "bash", args: { command: "printf ansi" } },
			{ seq: 2, type: "tool_execution_end", toolCallId: "t-ansi", toolName: "bash", isError: false, result: { content: [{ type: "text", text: dirty }] } },
		];
		await writeFile(path.join(runDir, "stream.jsonl"), records.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");

		let renderRequests = 0;
		const component = createInspectorComponent({
			tui: {
				terminal: { rows: 24, columns: 100 },
				requestRender: () => {
					renderRequests += 1;
				},
			} as never,
			theme: fakeTheme as never,
			keybindings: fakeKeybindings as never,
			done: () => undefined,
			getRun: () => ({
				id: runId,
				role: "coder",
				model: "sonnet",
				status: "completed",
				task: "ANSI safety \x1b[2J\x1b[32mgreen-task\x1b[0m",
				createdAt: 1000,
				startedAt: 1000,
				finishedAt: 2000,
				runDir,
			}),
			runId,
			subscribeStream: () => () => undefined,
			onSteer: async () => true,
			onAbort: async () => true,
		});

		await waitFor(() => renderRequests > 0);
		const lines = component.render(100);
		const joined = lines.join("\n");
		assert.match(joined, /\x1b\[31mred-text\x1b\[0m/, "SGR colors must be preserved");
		assert.match(joined, /\x1b\[32mgreen-task\x1b\[0m/, "SGR colors in task must be preserved");
		assert.equal(joined.includes("\x1b[2J"), false, "screen clear must be stripped");
		assert.equal(joined.includes("\x1b[10;5H"), false, "cursor move must be stripped");
		assert.equal(joined.includes("\x1b[2K"), false, "line erase must be stripped");
		assert.equal(joined.includes("\x1b]0;"), false, "OSC sequence must be stripped");
		for (const line of lines) {
			assert.equal(visibleWidth(line), 100, `every framed line must have visible width 100: ${line}`);
		}
	});
});

test("running tool omits (press o to expand) when expandTools is true", async () => {
	await withTempAgentDir(async (agentDir) => {
		const runId = "99998888-0000-4000-8000-000000000008";
		const runDir = path.join(agentDir, runId);
		await mkdir(runDir, { recursive: true });
		const manyLines = Array.from({ length: 505 }, (_, i) => `line-${i}`).join("\n");
		const records = [
			{ seq: 1, type: "tool_execution_start", toolCallId: "t-run", toolName: "bash", args: { command: "seq 505" } },
			{ seq: 2, type: "tool_execution_update", toolCallId: "t-run", toolName: "bash", partialResult: { content: [{ type: "text", text: manyLines }] } },
		];
		await writeFile(path.join(runDir, "stream.jsonl"), records.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");

		let renderRequests = 0;
		const component = createInspectorComponent({
			tui: {
				terminal: { rows: 24, columns: 100 },
				requestRender: () => {
					renderRequests += 1;
				},
			} as never,
			theme: fakeTheme as never,
			keybindings: fakeKeybindings as never,
			done: () => undefined,
			getRun: () => ({
				id: runId,
				role: "coder",
				model: "sonnet",
				status: "running",
				task: "long running tool",
				createdAt: 1000,
				startedAt: 1000,
				runDir,
			}),
			runId,
			subscribeStream: () => () => undefined,
			onSteer: async () => true,
			onAbort: async () => true,
		});

		await waitFor(() => renderRequests > 0);
		// Collapsed: shows "(press o to expand)"
		const collapsed = component.render(100).join("\n");
		assert.match(collapsed, /\(press o to expand\)/);

		// Press 'o' to expand tools and 'g' to jump to top: must show "+481 earlier lines" WITHOUT "(press o to expand)"
		component.handleInput?.("o");
		component.handleInput?.("g");
		const expanded = component.render(100).join("\n");
		assert.match(expanded, /\+481 earlier lines/);
		assert.equal(expanded.includes("(press o to expand)"), false, "expanded running tool must omit expand hint");
		component.handleInput?.("q");
	});
});

test("onSteer and onAbort banners do not clobber after switching runs", async () => {
	await withTempAgentDir(async (agentDir) => {
		const runA = "aaaa1111-0000-4000-8000-000000000001";
		const runB = "bbbb2222-0000-4000-8000-000000000002";
		await mkdir(path.join(agentDir, runA), { recursive: true });
		await mkdir(path.join(agentDir, runB), { recursive: true });

		let resolveSteer!: (ok: boolean) => void;
		let resolveAbort!: (ok: boolean) => void;
		const runs = new Map([
			[runA, { id: runA, role: "coder", model: "sonnet", status: "running", task: "run A", createdAt: 1000, startedAt: 1000, runDir: path.join(agentDir, runA) }],
			[runB, { id: runB, role: "coder", model: "sonnet", status: "running", task: "run B", createdAt: 2000, startedAt: 2000, runDir: path.join(agentDir, runB) }],
		]);

		let renderRequests = 0;
		const component = createInspectorComponent({
			tui: {
				terminal: { rows: 24, columns: 100 },
				requestRender: () => {
					renderRequests += 1;
				},
			} as never,
			theme: fakeTheme as never,
			keybindings: fakeKeybindings as never,
			done: () => undefined,
			getRun: (id) => runs.get(id),
			runId: runA,
			listRunIds: () => [runA, runB],
			subscribeStream: () => () => undefined,
			onSteer: () => new Promise<boolean>((r) => { resolveSteer = r; }),
			onAbort: () => new Promise<boolean>((r) => { resolveAbort = r; }),
		});

		await waitFor(() => renderRequests > 0);
		// Trigger steer on runA
		component.handleInput?.("s");
		component.handleInput?.("h");
		component.handleInput?.("i");
		component.handleInput?.("\r");
		// Switch to runB before steer resolves
		component.handleInput?.("]");
		resolveSteer(false);
		await new Promise((r) => setTimeout(r, 20));
		const afterSteer = component.render(100).join("\n");
		assert.equal(afterSteer.includes("steer not sent"), false, "stale steer banner must not appear on runB");

		// Trigger abort on runB, switch back to runA before abort resolves
		component.handleInput?.("K");
		component.handleInput?.("]");
		resolveAbort(false);
		await new Promise((r) => setTimeout(r, 20));
		const afterAbort = component.render(100).join("\n");
		assert.equal(afterAbort.includes("abort not sent"), false, "stale abort banner must not appear on runA");
		component.handleInput?.("q");
	});
});

test("session_shutdown closes an open inspector cleanly", async () => {
	await withTempAgentDir(async (agentDir) => {
		const { spawnRpc } = createFakeRpcSpawner();
		const host = await createInspectorHost(agentDir, spawnRpc);
		try {
			const runRes = await host.call("subagent", { task: "inspect during shutdown", role: "explore" });
			const run = runRes.details as unknown as RunRecord;
			await waitFor(async () => (await host.readRuns()).length === 1);

			const inspectPromise = host.runCommand("subagent-inspect", run.id);
			await waitFor(() => host.customOverlays.length === 1);
			assert.equal(host.customOverlays[0]!.closed, false, "inspector overlay should be open");

			await host.shutdown();
			await inspectPromise;
			assert.equal(host.customOverlays[0]!.closed, true, "session_shutdown must close open inspector");
		} finally {
			await host.shutdown();
		}
	});
});

test("inspector renders Markdown for expanded task description, user entries, and expanded thinking blocks", async () => {
	await withTempAgentDir(async (agentDir) => {
		const runId = "aaaa1111-2222-4333-8444-555555555555";
		const runDir = path.join(agentDir, runId);
		await mkdir(runDir, { recursive: true });
		await writeFile(
			path.join(runDir, "stream.jsonl"),
			[
				JSON.stringify({
					seq: 1,
					type: "message_end",
					message: {
						role: "user",
						content: [{ type: "text", text: "# Prompt Heading\n\nPlease fix **critical** bug:\n- check logs" }],
					},
				}),
				JSON.stringify({
					seq: 2,
					type: "message_end",
					message: {
						role: "assistant",
						content: [
							{
								type: "thinking",
								thinking: "# Thought Heading\n\nAnalyzing **root** cause:\n- inspect trace",
							},
							{
								type: "text",
								text: "Done.",
							},
						],
					},
				}),
			].join("\n") + "\n",
		);

		const ansiTheme = {
			fg: (color: string, text: string) => (color === "thinkingText" ? `\x1b[36m${text}\x1b[39m` : text),
			bg: (_color: string, text: string) => text,
			bold: (text: string) => `\x1b[1m${text}\x1b[22m`,
			italic: (text: string) => `\x1b[3m${text}\x1b[23m`,
			dim: (text: string) => text,
			underline: (text: string) => text,
			strikethrough: (text: string) => text,
			colors: {},
			appearance: "dark",
		};

		let renderRequests = 0;
		const component = createInspectorComponent({
			tui: {
				terminal: { rows: 40, columns: 100 },
				requestRender: () => {
					renderRequests += 1;
				},
			} as never,
			theme: ansiTheme as never,
			keybindings: fakeKeybindings as never,
			done: () => undefined,
			getRun: () => ({
				id: runId,
				role: "coder",
				model: "sonnet",
				status: "completed",
				task: "# Task Title\n\nThis is **important** work:\n- bullet item",
				createdAt: 1000,
				startedAt: 1000,
				finishedAt: 2000,
				runDir,
			}),
			runId,
			subscribeStream: () => () => undefined,
			onSteer: async () => true,
			onAbort: async () => true,
		});

		await waitFor(() => renderRequests > 0);
		// Press 'p' to expand the delegated task subheader
		component.handleInput?.("p");
		const lines = component.render(100);
		for (const line of lines) {
			assert.ok(visibleWidth(line) <= 100, `line exceeds width 100: ${visibleWidth(line)}`);
		}
		const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;:]*m/g, "");
		const plain = lines.map(stripAnsi).join("\n");

		// Expanded task description renders Markdown without raw markers
		assert.match(plain, /Task Title/);
		assert.match(plain, /This is important work:/);
		assert.match(plain, /- bullet item/);
		assert.doesNotMatch(plain, /# Task Title/);
		assert.doesNotMatch(plain, /\*\*important\*\*/);

		// User transcript entry renders Markdown inside user card without raw markers
		assert.match(plain, /❯ User:/);
		assert.match(plain, /Prompt Heading/);
		assert.match(plain, /Please fix critical bug:/);
		assert.match(plain, /- check logs/);
		assert.doesNotMatch(plain, /# Prompt Heading/);
		assert.doesNotMatch(plain, /\*\*critical\*\*/);

		// Expanded thinking block renders Markdown with │ rail, italic + thinkingText ANSI, and without raw markers
		assert.match(plain, /│ Thought Heading/);
		assert.match(plain, /│ .*Analyzing root cause:/);
		assert.match(plain, /│ - inspect trace/);
		assert.doesNotMatch(plain, /# Thought Heading/);
		assert.doesNotMatch(plain, /\*\*root\*\*/);

		const thinkingRawLine = lines.find((l) => stripAnsi(l).includes("Analyzing root cause:"));
		assert.ok(thinkingRawLine, "expected thinking line in raw output");
		assert.ok(thinkingRawLine.includes("\x1b[3m"), "thinking line should include italic ANSI");
		assert.ok(thinkingRawLine.includes("\x1b[36m"), "thinking line should include thinkingText fg ANSI");

		// Collapsed thinking preview still works when toggling 't'
		component.handleInput?.("t");
		const collapsedPlain = component.render(100).map(stripAnsi).join("\n");
		assert.match(collapsedPlain, /▸ thinking \(\d+ lines — press t to expand\)/);

		component.handleInput?.("q");
	});
});
