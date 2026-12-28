// The fake-RPC harness the lifecycle tests drive: a fake ExtensionAPI whose
// `spawnRpc` creates deterministic `FakeRpcChild` subprocesses, plus the waits
// and fixtures every lifecycle file needs.
//
// Cross-test state is kept out of here. Everything mutable lives inside one
// `createHarness` call, `PI_CODING_AGENT_DIR` is redirected to a fresh temp
// directory by `withTempAgentDir`, and the factory is invoked per test, so no
// two tests share a session id or run index.

import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import * as path from "node:path";

import { createSubagentExtension, type RunRecord, type SubagentExtensionDeps } from "../../index.ts";
import type { PlanRecord } from "../../plan.ts";
import type { RpcChildProcess, SpawnRpcOptions } from "../../rpc-supervisor.ts";
import { waitFor, withEnv, withTempAgentDir } from "../helpers.ts";
import { FakeRpcChild } from "./rpc-harness.ts";

export const SESSION_ID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";

export interface CompletionMessage {
	message: Record<string, unknown>;
	options: Record<string, unknown> | undefined;
}

export type FooterFactory = (
	tui: { requestRender: () => void },
	theme: { fg: (color: string, text: string) => string },
	footerData: {
		getGitBranch: () => string | null;
		getExtensionStatuses: () => ReadonlyMap<string, string>;
		getAvailableProviderCount: () => number;
		onBranchChange: (cb: () => void) => () => void;
	},
) => { render: (width: number) => string[]; invalidate?: () => void; dispose?: () => void };

export interface CompleteRunOptions {
	status?: "completed" | "failed";
	output?: string;
	error?: string;
	stopReason?: string;
	usage?: Record<string, unknown>;
	provider?: string;
	model?: string;
}

export interface Harness {
	pi: Record<string, unknown>;
	ctx: Record<string, unknown>;
	/** Dispatch an event to every handler registered for it, as pi does. */
	fire: (event: string, payload?: Record<string, unknown>) => Promise<unknown>;
	tools: Map<string, Record<string, unknown>>;
	execCalls: { command: string; args: string[]; options?: Record<string, unknown> }[];
	messages: CompletionMessage[];
	/** Every `pi.events.emit` call, in order. */
	events: { channel: string; data: unknown }[];
	/** Every ctx.ui.notify call. */
	notifications: { message: string; type: string | undefined }[];
	/** Every ctx.ui.confirm call. */
	confirmCalls: { title: string; message: string }[];
	/** Active status texts keyed by status key. */
	statuses: Map<string, string>;
	/** Every ctx.ui.setStatus call, in order. */
	statusCalls: { key: string; text: string | undefined }[];
	/** Registered commands. */
	commands: Map<string, { description?: string; handler: (args: string, ctx: unknown) => Promise<void> | void }>;
	/** Registered keyboard shortcuts. */
	shortcuts: Map<string, { description?: string; handler: (ctx: unknown) => Promise<void> | void }>;
	/** Invoke a registered shortcut with the harness ctx. */
	triggerShortcut: (key: string) => Promise<void>;
	/** Every ctx.ui.select call. */
	selectCalls: { title: string; options: string[] }[];
	/** Configure what ctx.ui.select returns on the next call. */
	setSelectAnswer: (answer: string | ((options: string[]) => string | undefined) | undefined) => void;
	/** Every ctx.ui.custom overlay opened. */
	customOverlays: {
		component: { render: (width: number) => string[]; handleInput?: (key: string) => void };
		done: () => void;
		closed: boolean;
	}[];
	/** Every ctx.ui.setFooter call, in order. */
	footerCalls: { hasFactory: boolean; factory: FooterFactory | undefined }[];
	readonly footerFactory: FooterFactory | undefined;
	renderFooter: (width?: number) => string[] | undefined;
	footerRenderRequests: () => number;
	setEntries: (entries: Record<string, unknown>[]) => void;
	setSessionId: (sessionId: string) => void;
	setModel: (model: Record<string, unknown> | undefined) => void;
	setThinkingLevel: (level: string) => void;
	setContextUsage: (usage: { tokens: number | null; contextWindow: number; percent: number | null } | undefined) => void;
	setSessionName: (name: string | undefined) => void;
	setGitBranch: (branch: string | null) => void;
	setAvailableProviderCount: (count: number) => void;
	widgetCalls: { key: string; hasContent: boolean; placement: string | undefined }[];
	toolRegistrations: { name: string; exposure: string | undefined }[];
	toolExposure: (name: string) => string | undefined;
	declared: (name: string) => boolean;
	setActiveTools: (names: string[]) => void;
	fireBeforeAgentStart: () => Promise<void>;
	renderWidget: (width?: number) => string[] | undefined;
	renderRequests: () => number;
	clickWidgetRow: (y: number) => void;
	shutdown: () => Promise<void>;
	call: (
		tool: string,
		params: Record<string, unknown>,
		signal?: AbortSignal,
	) => Promise<{ text: string; details: Record<string, unknown> }>;
	readRuns: () => Promise<RunRecord[]>;
	readPlans: () => Promise<PlanRecord[]>;
	/** Spawned RPC children keyed by run id. */
	rpcChildren: Map<string, FakeRpcChild>;
	/** Ordered list of all spawnRpc calls. */
	spawnedRpc: { options: SpawnRpcOptions; child: FakeRpcChild; runId?: string }[];
	/** Wait for a run's FakeRpcChild to be spawned. */
	waitForChild: (runId: string) => Promise<FakeRpcChild>;
	/** Settle a run via RPC agent_end + agent_settled and wait for runs.json update. */
	completeRun: (run: RunRecord, opts?: CompleteRunOptions) => Promise<void>;
	/** Fail a run via RPC exit or error. */
	failRun: (run: RunRecord, opts?: { error?: string; exitCode?: number; stopReason?: string }) => Promise<void>;
	/** Emit an RPC stream record on a run's FakeRpcChild. */
	emitRpcEvent: (run: RunRecord, record: Record<string, unknown>) => Promise<void>;
}

export interface HarnessOptions {
	maxConcurrent?: string;
	cwd?: string;
	interruptConfirmMs?: string;
	stallSeconds?: string;
	activeTools?: string[];
	requestedTools?: string[];
	unbound?: boolean;
	toolStallSeconds?: string;
	mode?: string;
	sessionId?: string;
	entries?: Record<string, unknown>[];
	model?: Record<string, unknown>;
	thinkingLevel?: string;
	contextUsage?: { tokens: number | null; contextWindow: number; percent: number | null };
	sessionName?: string;
	gitBranch?: string | null;
	availableProviderCount?: number;
	hasUI?: boolean;
	confirmAnswer?: boolean;
	sessionManager?: "liveBranch";
	/** Optional custom spawnRpc hook; if it returns a child, that child is used. */
	onSpawnRpc?: (options: SpawnRpcOptions, defaultChild: FakeRpcChild, runId?: string) => RpcChildProcess | void;
	/** Optional production collaborators, such as a fixture skill registry. */
	extensionDeps?: SubagentExtensionDeps;
}

function extractRunIdFromArgs(args: string[]): string | undefined {
	const nameIdx = args.indexOf("--name");
	if (nameIdx !== -1) {
		const name = args[nameIdx + 1];
		if (name?.startsWith("pi-agent-")) return name.slice("pi-agent-".length);
	}
	const sidIdx = args.indexOf("--session-id");
	if (sidIdx !== -1 && args[sidIdx + 1]) return args[sidIdx + 1];
	return undefined;
}

export async function createHarness(options: HarnessOptions = {}): Promise<Harness> {
	const tools = new Map<string, Record<string, unknown>>();
	const commands = new Map<string, { description?: string; handler: (args: string, ctx: unknown) => Promise<void> | void }>();
	const shortcuts = new Map<string, { description?: string; handler: (ctx: unknown) => Promise<void> | void }>();
	const handlers = new Map<string, ((...args: unknown[]) => unknown)[]>();
	const execCalls: { command: string; args: string[]; options?: Record<string, unknown> }[] = [];
	const messages: CompletionMessage[] = [];
	const orchestrationEvents: { channel: string; data: unknown }[] = [];
	const eventHandlers = new Map<string, ((data: unknown) => void)[]>();
	const notifications: { message: string; type: string | undefined }[] = [];
	const confirmCalls: { title: string; message: string }[] = [];
	const selectCalls: { title: string; options: string[] }[] = [];
	let selectAnswer: string | ((options: string[]) => string | undefined) | undefined;
	const customOverlays: {
		component: { render: (width: number) => string[]; handleInput?: (key: string) => void };
		done: () => void;
		closed: boolean;
	}[] = [];
	const statuses = new Map<string, string>();
	const statusCalls: { key: string; text: string | undefined }[] = [];
	const footerCalls: { hasFactory: boolean; factory: FooterFactory | undefined }[] = [];
	const branchListeners = new Set<() => void>();
	const liveSessionManager =
		options.sessionManager === "liveBranch"
			? liveBranchSessionManager(process.env.PI_CODING_AGENT_DIR ?? "/tmp")
			: undefined;
	let currentSessionId = options.sessionId ?? SESSION_ID;
	let currentEntries: Record<string, unknown>[] = [...(options.entries ?? liveSessionManager?.getEntries() ?? [])];
	let currentModel: Record<string, unknown> | undefined = options.model ?? { provider: "example", id: "parent/model" };
	let currentThinkingLevel = options.thinkingLevel ?? "medium";
	let currentContextUsage = options.contextUsage;
	let currentSessionName = options.sessionName;
	let currentGitBranch: string | null = options.gitBranch ?? null;
	let currentAvailableProviderCount = options.availableProviderCount ?? 1;
	let currentFooterFactory: FooterFactory | undefined;
	let currentFooterComponent: { render: (width: number) => string[]; invalidate?: () => void; dispose?: () => void } | undefined;
	let footerRenderRequests = 0;
	const widgetCalls: { key: string; hasContent: boolean; placement: string | undefined }[] = [];
	const toolRegistrations: { name: string; exposure: string | undefined }[] = [];
	const activeToolNames: string[] = [...(options.activeTools ?? ["read", "bash", "edit", "write"])];
	const requestedToolNames: string[] = options.requestedTools ?? [];
	const widgetComponents = new Map<string, (tui: unknown, theme: unknown) => { render: (width: number) => string[] }>();
	let renderRequests = 0;
	const fakeTheme = { fg: (_color: string, text: string) => text };
	const mockFooterData = {
		getGitBranch: () => currentGitBranch,
		getExtensionStatuses: () => statuses,
		getAvailableProviderCount: () => currentAvailableProviderCount,
		onBranchChange: (cb: () => void) => {
			branchListeners.add(cb);
			return () => {
				branchListeners.delete(cb);
			};
		},
	};

	const rpcChildren = new Map<string, FakeRpcChild>();
	const spawnedRpc: { options: SpawnRpcOptions; child: FakeRpcChild; runId?: string }[] = [];

	const spawnRpc = (spawnOpts: SpawnRpcOptions): RpcChildProcess => {
		const runId = extractRunIdFromArgs(spawnOpts.args);
		const sessIdx = spawnOpts.args.indexOf("--session");
		const sessDirIdx = spawnOpts.args.indexOf("--session-dir");
		const sessionFile =
			sessIdx !== -1
				? spawnOpts.args[sessIdx + 1]
				: sessDirIdx !== -1 && runId
					? path.join(spawnOpts.args[sessDirIdx + 1]!, `2026-01-01T00-00-00-000Z_${runId}.jsonl`)
					: undefined;
		const child = new FakeRpcChild({
			sessionId: runId ?? "fake-session-id",
			sessionFile: sessionFile ?? "/tmp/fake-session.jsonl",
		});
		if (runId) rpcChildren.set(runId, child);
		spawnedRpc.push({ options: spawnOpts, child, ...(runId ? { runId } : {}) });
		const override = options.onSpawnRpc?.(spawnOpts, child, runId);
		return override ?? child;
	};

	const pi = {
		registerFlag: () => undefined,
		registerCommand: (name: string, definition: { description?: string; handler: (args: string, ctx: unknown) => Promise<void> | void }) => {
			commands.set(name, definition);
		},
		registerShortcut: (
			key: string,
			definition: { description?: string; handler: (ctx: unknown) => Promise<void> | void },
		) => {
			shortcuts.set(key, definition);
		},
		getFlag: () => undefined,
		registerTool: (tool: Record<string, unknown>) => {
			const name = tool.name as string;
			tools.set(name, tool);
			const exposure = (tool as { exposure?: string }).exposure ?? "direct";
			toolRegistrations.push({ name, exposure });
			if (exposure === "direct" || exposure === "model-only") {
				if (!activeToolNames.includes(name)) activeToolNames.push(name);
			} else if (!activeToolNames.includes(name) && requestedToolNames.includes(name)) {
				activeToolNames.push(name);
			}
		},
		registerMessageRenderer: () => undefined,
		registerEntryRenderer: () => undefined,
		on: (event: string, handler: (...args: unknown[]) => unknown) => {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
			return () => {
				const current = handlers.get(event);
				if (!current) return;
				const index = current.indexOf(handler);
				if (index >= 0) current.splice(index, 1);
			};
		},
		getThinkingLevel: () => currentThinkingLevel,
		getActiveTools: () => {
			if (options.unbound) throw new Error("Extension runtime not initialized.");
			return [...activeToolNames];
		},
		sendMessage: (message: Record<string, unknown>, opts?: Record<string, unknown>) => {
			messages.push({ message, options: opts });
		},
		events: {
			emit: (channel: string, data: unknown) => {
				orchestrationEvents.push({ channel, data });
				for (const handler of [...(eventHandlers.get(channel) ?? [])]) handler(data);
			},
			on: (channel: string, handler: (data: unknown) => void) => {
				const list = eventHandlers.get(channel) ?? [];
				list.push(handler);
				eventHandlers.set(channel, list);
				return () => {
					const current = eventHandlers.get(channel);
					if (!current) return;
					const index = current.indexOf(handler);
					if (index >= 0) current.splice(index, 1);
				};
			},
		},
		exec: async (command: string, args: string[], execOptions?: Record<string, unknown>) => {
			execCalls.push({ command, args, ...(execOptions ? { options: { ...execOptions } } : {}) });
			return { code: 0, stdout: "", stderr: "" };
		},
	};

	const ctx = {
		cwd: options.cwd ?? process.cwd(),
		mode: options.mode ?? "tui",
		hasUI: options.hasUI ?? true,
		isProjectTrusted: () => true,
		sessionManager: liveSessionManager
			? {
					...liveSessionManager,
					getCwd: () => options.cwd ?? process.cwd(),
					getSessionId: () => currentSessionId,
					getSessionName: () => currentSessionName,
					getEntries: () => currentEntries,
				}
			: {
					getCwd: () => options.cwd ?? process.cwd(),
					getSessionId: () => currentSessionId,
					getSessionName: () => currentSessionName,
					getSessionFile: () => path.join(process.env.PI_CODING_AGENT_DIR ?? "/tmp", `${currentSessionId}.jsonl`),
					getBranch: () => [],
					getEntries: () => currentEntries,
				},
		get model() {
			return currentModel;
		},
		set model(value: Record<string, unknown> | undefined) {
			currentModel = value;
		},
		get thinkingLevel() {
			return currentThinkingLevel;
		},
		getContextUsage: () => currentContextUsage,
		ui: {
			notify: (message: string, type?: string) => {
				notifications.push({ message, type });
			},
			setStatus: (key: string, text: string | undefined) => {
				statusCalls.push({ key, text });
				if (text === undefined) statuses.delete(key);
				else statuses.set(key, text);
			},
			setFooter: (factory: FooterFactory | undefined) => {
				footerCalls.push({ hasFactory: factory !== undefined, factory });
				currentFooterComponent?.dispose?.();
				currentFooterFactory = factory;
				if (typeof factory === "function") {
					currentFooterComponent = factory(
						{ requestRender: () => (footerRenderRequests += 1) },
						fakeTheme,
						mockFooterData,
					);
				} else {
					currentFooterComponent = undefined;
				}
			},
			confirm: async (title: string, message: string, _opts?: unknown) => {
				confirmCalls.push({ title, message });
				return options.confirmAnswer ?? true;
			},
			select: async (title: string, opts: string[]) => {
				selectCalls.push({ title, options: [...opts] });
				if (typeof selectAnswer === "function") return selectAnswer(opts);
				return selectAnswer;
			},
			custom: async (
				factory: (
					tui: unknown,
					theme: unknown,
					keybindings: unknown,
					done: (v?: unknown) => void,
				) => { render: (width: number) => string[]; handleInput?: (key: string) => void },
			) => {
				return await new Promise<unknown>((resolve) => {
					const entry = {
						component: undefined as unknown as { render: (width: number) => string[]; handleInput?: (key: string) => void },
						done: () => {
							if (entry.closed) return;
							entry.closed = true;
							resolve(undefined);
						},
						closed: false,
					};
					const tui = { terminal: { rows: 30, columns: 120 }, requestRender: () => undefined };
					const kb = { matches: (_data: string, _action: string) => false };
					entry.component = factory(tui, fakeTheme, kb, entry.done);
					customOverlays.push(entry);
				});
			},
			setWidget: (key: string, content: unknown, opts?: { placement?: string }) => {
				widgetCalls.push({ key, hasContent: content !== undefined, placement: opts?.placement });
				if (typeof content === "function") widgetComponents.set(key, content as never);
				else widgetComponents.delete(key);
			},
		},
		shutdown: () => undefined,
	};

	const fire = async (event: string, payload: Record<string, unknown> = {}): Promise<unknown> => {
		let result: unknown;
		for (const handler of [...(handlers.get(event) ?? [])]) {
			const value = await handler({ type: event, ...payload }, ctx);
			if (value !== undefined) result = value;
		}
		return result;
	};

	await withEnv(
		{
			PI_SUBAGENT_CHILD: undefined,
			PI_TMUX_SUBAGENT_CHILD: undefined,
			PI_TMUX_SUBAGENT_RESULT: undefined,
			PI_TMUX_SUBAGENT_INTERRUPT: undefined,
			PI_SUBAGENT_MAX_CONCURRENT: options.maxConcurrent,
			PI_SUBAGENT_INTERRUPT_CONFIRM_MS: options.interruptConfirmMs,
			PI_SUBAGENT_NOTIFY: "true",
			PI_SUBAGENT_AUTO_REAP: "true",
			PI_SUBAGENT_REAP_DELAY_MS: "0",
			PI_SUBAGENT_GC_DAYS: "7",
			PI_SUBAGENT_STALL_SECONDS: options.stallSeconds,
			PI_SUBAGENT_TOOL_STALL_SECONDS: options.toolStallSeconds,
		},
		async () => {
			createSubagentExtension({ ...options.extensionDeps, spawnRpc })(pi as never);
			await fire("session_start");
		},
	);

	const sessionDir = path.join(process.env.PI_CODING_AGENT_DIR ?? "/tmp", "subagents", SESSION_ID);
	const runsIndex = path.join(sessionDir, "runs.json");
	const plansIndex = path.join(sessionDir, "plans.json");

	const waitForChild = async (runId: string): Promise<FakeRpcChild> => {
		const deadline = Date.now() + 10_000;
		while (Date.now() < deadline) {
			const child = rpcChildren.get(runId);
			if (child) return child;
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
		assert.fail(`FakeRpcChild never spawned for run ${runId}`);
	};

	const readRuns = async () => JSON.parse(await readFile(runsIndex, "utf8")) as RunRecord[];

	const completeRunImpl = async (run: RunRecord, opts: CompleteRunOptions = {}): Promise<void> => {
		const child = await waitForChild(run.id);
		const failed = opts.status === "failed";
		const stopReason = opts.stopReason ?? (failed ? "error" : "stop");
		const assistant: Record<string, unknown> = {
			role: "assistant",
			content: [{ type: "text", text: opts.output ?? (failed ? "" : "ok") }],
			stopReason,
			...(opts.error ? { errorMessage: opts.error } : {}),
			...(opts.usage ? { usage: opts.usage } : {}),
			...(opts.provider ? { provider: opts.provider } : {}),
			...(opts.model ? { model: opts.model } : {}),
		};
		child.emitRecord({ type: "agent_end", willRetry: false, messages: [assistant] });
		child.emitRecord({ type: "agent_settled" });
		child.exitWith(failed ? 1 : 0);
		const expectedStatus = failed ? "failed" : "completed";
		await waitFor(async () => (await readRuns()).find((r) => r.id === run.id)?.status === expectedStatus);
	};

	const failRunImpl = async (
		run: RunRecord,
		opts: { error?: string; exitCode?: number; stopReason?: string } = {},
	): Promise<void> => {
		const child = await waitForChild(run.id);
		if (opts.error || opts.stopReason) {
			await completeRunImpl(run, {
				status: "failed",
				error: opts.error ?? "Subagent failed.",
				stopReason: opts.stopReason ?? "error",
			});
			return;
		}
		child.exitWith(opts.exitCode ?? 1);
		await waitFor(async () => (await readRuns()).find((r) => r.id === run.id)?.status === "failed");
	};

	const emitRpcEventImpl = async (run: RunRecord, record: Record<string, unknown>): Promise<void> => {
		const child = await waitForChild(run.id);
		child.emitRecord(record);
	};

	return {
		pi,
		ctx,
		fire,
		tools,
		execCalls,
		messages,
		notifications,
		confirmCalls,
		statuses,
		statusCalls,
		commands,
		shortcuts,
		triggerShortcut: async (key: string) => {
			const def = shortcuts.get(key);
			assert.ok(def, `shortcut ${key} must be registered`);
			await def.handler(ctx);
		},
		selectCalls,
		setSelectAnswer: (answer: string | ((options: string[]) => string | undefined) | undefined) => {
			selectAnswer = answer;
		},
		customOverlays,
		footerCalls,
		get footerFactory() {
			return currentFooterFactory;
		},
		renderFooter: (width = 120) => currentFooterComponent?.render(width),
		footerRenderRequests: () => footerRenderRequests,
		setEntries: (entries: Record<string, unknown>[]) => {
			currentEntries = [...entries];
		},
		setSessionId: (sessionId: string) => {
			currentSessionId = sessionId;
		},
		setModel: (model: Record<string, unknown> | undefined) => {
			currentModel = model;
		},
		setThinkingLevel: (level: string) => {
			currentThinkingLevel = level;
		},
		setContextUsage: (usage: { tokens: number | null; contextWindow: number; percent: number | null } | undefined) => {
			currentContextUsage = usage;
		},
		setSessionName: (name: string | undefined) => {
			currentSessionName = name;
		},
		setGitBranch: (branch: string | null) => {
			currentGitBranch = branch;
			for (const cb of [...branchListeners]) cb();
		},
		setAvailableProviderCount: (count: number) => {
			currentAvailableProviderCount = count;
		},
		widgetCalls,
		toolRegistrations,
		toolExposure: (name: string) => {
			const definition = tools.get(name) as { exposure?: string } | undefined;
			return definition?.exposure;
		},
		declared: (name: string) => activeToolNames.includes(name) && tools.get(name)?.exposure !== "hidden",
		setActiveTools: (names: string[]) => {
			activeToolNames.length = 0;
			activeToolNames.push(...names);
		},
		fireBeforeAgentStart: async () => {
			await fire("before_agent_start");
		},
		renderWidget: (width = 200) => {
			const component = [...widgetComponents.values()].at(-1);
			if (!component) return undefined;
			return component({ requestRender: () => (renderRequests += 1) }, fakeTheme).render(width);
		},
		renderRequests: () => renderRequests,
		clickWidgetRow: (y: number) => {
			const factory = [...widgetComponents.values()].at(-1);
			assert.ok(factory, "a widget must be installed before it can be clicked");
			const instance = factory({ requestRender: () => (renderRequests += 1) }, fakeTheme) as unknown as {
				handleMouse?: (event: Record<string, unknown>) => unknown;
			};
			const base = { button: "left", x: 0, y, screenX: 0, screenY: y, width: 80, height: 5, shift: false, alt: false, ctrl: false };
			instance.handleMouse?.({ ...base, type: "press" });
			instance.handleMouse?.({ ...base, type: "release" });
			instance.handleMouse?.({ ...base, type: "click" });
		},
		shutdown: async () => {
			for (const overlay of customOverlays) overlay.done();
			await fire("session_shutdown");
		},
		call: async (tool, params, signal) => {
			const definition = tools.get(tool);
			assert.ok(definition, `tool ${tool} must be registered`);
			const execute = definition.execute as (
				id: string,
				params: unknown,
				signal: AbortSignal | undefined,
				onUpdate: undefined,
				ctx: unknown,
			) => Promise<{ content: { type: string; text: string }[]; details: Record<string, unknown> }>;
			const result = await execute(`call-${tool}`, params, signal, undefined, ctx);
			return { text: result.content[0]?.text ?? "", details: result.details ?? {} };
		},
		events: orchestrationEvents,
		readRuns,
		readPlans: async () => {
			try {
				return JSON.parse(await readFile(plansIndex, "utf8")) as PlanRecord[];
			} catch {
				return [];
			}
		},
		rpcChildren,
		spawnedRpc,
		waitForChild,
		completeRun: completeRunImpl,
		failRun: failRunImpl,
		emitRpcEvent: emitRpcEventImpl,
	};
}

export async function waitForRunStatus(h: Harness, status: string, note = ""): Promise<RunRecord> {
	const deadline = Date.now() + 30_000;
	let last: RunRecord | undefined;
	while (Date.now() < deadline) {
		last = (await h.readRuns())[0];
		if (last?.status === status) return last;
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
	assert.fail(`run never reached "${status}"${note ? ` (${note})` : ""}; last record=${JSON.stringify(last)}`);
}

export async function waitForCompletionMessage(h: Harness): Promise<CompletionMessage> {
	const deadline = Date.now() + 30_000;
	while (Date.now() < deadline) {
		const first = h.messages[0];
		if (first) return first;
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
	const record = (await h.readRuns())[0];
	assert.fail(`the run reached "${record?.status}" but reported no completion message; the record=${JSON.stringify(record)}`);
}

export async function writeChildSession(
	run: RunRecord,
	usage: { input: number; output: number; cost?: number }[],
): Promise<string> {
	const file = path.join(run.runDir, "session", `2026-01-01T00-00-00-000Z_${run.id}.jsonl`);
	const lines = [
		JSON.stringify({ type: "session", version: 3, id: run.id, timestamp: "2026-01-01T00:00:00.000Z", cwd: run.cwd }),
		...usage.map((u) =>
			JSON.stringify({
				type: "message",
				message: {
					role: "assistant",
					usage: { input: u.input, output: u.output, totalTokens: u.input + u.output, cost: { total: u.cost ?? 0 } },
				},
			}),
		),
	];
	await writeFile(file, `${lines.join("\n")}\n`, "utf8");
	return file;
}

export async function withHarness<T>(
	options: HarnessOptions | undefined,
	fn: (harness: Harness, agentDir: string) => Promise<T>,
): Promise<T> {
	return withTempAgentDir(async (agentDir) => {
		const harness = await createHarness(options);
		try {
			return await fn(harness, agentDir);
		} finally {
			await harness.shutdown();
		}
	});
}

export function liveBranchSessionManager(agentDir: string) {
	const parentFile = path.join(agentDir, "parent.jsonl");
	const entries = [
		{ type: "message", id: "e1", parentId: null, message: { role: "user", content: [{ type: "text", text: "live question" }] } },
		{ type: "message", id: "e2", parentId: "e1", message: { role: "assistant", content: [{ type: "text", text: "live answer" }] } },
		{ type: "message", id: "e3", parentId: "e1", message: { role: "assistant", content: [{ type: "text", text: "ABANDONED SIBLING" }] } },
	];
	return {
		getSessionId: () => SESSION_ID,
		getSessionFile: () => parentFile,
		getLeafId: () => "e2",
		getBranch: (leafId?: string) => entries.filter((entry) => entry.id === "e1" || entry.id === (leafId ?? "e2")),
		getEntries: () => entries,
	};
}

export async function completeRun(h: Harness, run: RunRecord): Promise<void> {
	await h.completeRun(run);
}
