import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { test } from "node:test";

import {
	createAgentSession,
	DefaultResourceLoader,
	ModelRuntime,
	SessionManager,
	SettingsManager,
	type AgentSession,
	type ExtensionFactory,
	type ExtensionUIContext,
} from "@earendil-works/pi-coding-agent";
import type { TranscriptContext } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";

import { CONTEXT_DELTA_MESSAGE_TYPE, type ContextDelta } from "../../../orchestrator/context-delta.ts";
import * as orchestrationEvents from "../../../orchestrator/events.ts";
import {
	WORKER_AUTHORIZATION_PREFIX,
	WORKER_LAUNCH_ENV,
	createExactWorkerGrant,
	resolveRepoPolicyContext,
	type WorkerLaunchRecord,
} from "../../../orchestrator/events.ts";
import orchestratorExtension from "../../../orchestrator/index.ts";
import { createSubagentExtension } from "../../index.ts";
import { withEnv } from "../helpers.ts";

interface OfflineSession {
	session: AgentSession;
	errors: unknown[];
	settings: SettingsManager;
	dispose: () => Promise<void>;
}

function stringsOf(value: unknown): string[] {
	if (typeof value === "string") return [value];
	if (Array.isArray(value)) return value.flatMap(stringsOf);
	if (value !== null && typeof value === "object") return Object.values(value).flatMap(stringsOf);
	return [];
}

function requestText(context: TranscriptContext): string {
	return stringsOf(context.messages).join("\n");
}

function deltaIds(text: string): string[] {
	return [...text.matchAll(/delta-id="([^"]+)"/gu)].map((match) => match[1] ?? "");
}

function assertNoDuplicateDeltaInRequest(text: string): void {
	const ids = deltaIds(text);
	assert.equal(new Set(ids).size, ids.length, `one request must not contain a delta twice:\n${text}`);
}

function uiAllowingSessionGrant(workerLaunch?: WorkerLaunchRecord): ExtensionUIContext {
	const base = {
		select: async (title: string) => {
			if (workerLaunch && title.startsWith(WORKER_AUTHORIZATION_PREFIX)) {
				const request = JSON.parse(title.slice(WORKER_AUTHORIZATION_PREFIX.length)) as {
					capabilities: string[];
				} & Parameters<typeof createExactWorkerGrant>[0];
				return JSON.stringify({
					allowed: true,
					duration: "session",
					grant: createExactWorkerGrant(request, workerLaunch, request.capabilities, "session"),
				});
			}
			return "Allow for session";
		},
		confirm: async () => true,
		input: async () => undefined,
		editor: async () => undefined,
		notify: () => undefined,
		getEditorText: () => "",
	};
	return new Proxy(base, {
		get(target, property: keyof typeof base | string) {
			if (property in target) return target[property as keyof typeof base];
			return () => undefined;
		},
	}) as unknown as ExtensionUIContext;
}

async function startOfflineSession(options: {
	cwd: string;
	extensions: ExtensionFactory[];
	responses: Parameters<ReturnType<typeof fauxProvider>["setResponses"]>[0];
	compaction?: { enabled: boolean; reserveTokens: number; keepRecentTokens: number };
	contextWindow?: number;
	uiContext?: ExtensionUIContext;
}): Promise<OfflineSession> {
	const agentDir = path.join(options.cwd, "agent");
	const settings = SettingsManager.inMemory({
		cacheWarming: "off",
		retry: { enabled: false },
		...(options.compaction ? { compaction: options.compaction } : { compaction: { enabled: false } }),
	});
	const modelRuntime = await ModelRuntime.create({
		authPath: path.join(agentDir, "auth.json"),
		modelsPath: null,
		allowModelNetwork: false,
		refreshOnCreate: false,
	});
	const faux = fauxProvider({
		models: [
			{
				id: "offline-delivery",
				contextWindow: options.contextWindow ?? 100_000,
				maxTokens: 4_096,
			},
		],
		tokensPerSecond: 1_000_000,
	});
	modelRuntime.registerNativeProvider(faux.provider);
	faux.setResponses(options.responses);
	const resourceLoader = new DefaultResourceLoader({
		cwd: options.cwd,
		agentDir,
		settingsManager: settings,
		extensionFactories: options.extensions,
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		noContextFiles: true,
		systemPrompt: "OFFLINE STABLE SYSTEM PREFIX",
	});
	await resourceLoader.reload();
	const { session, extensionsResult } = await createAgentSession({
		cwd: options.cwd,
		agentDir,
		model: faux.getModel(),
		thinkingLevel: "off",
		modelRuntime,
		resourceLoader,
		sessionManager: SessionManager.inMemory(options.cwd, { id: "offline-context-delivery" }),
		settingsManager: settings,
		tools: ["bash"],
	});
	assert.deepEqual(extensionsResult.errors, [], "the actual SDK loads the production extension");
	const errors: unknown[] = [];
	await session.bindExtensions({
		uiContext: options.uiContext ?? uiAllowingSessionGrant(),
		mode: "rpc",
		onError: (error) => errors.push(error),
	});
	return {
		session,
		errors,
		settings,
		dispose: async () => {
			session.dispose();
			await modelRuntime.settleCredentialWrites();
		},
	};
}

async function withTempDir<T>(fn: (cwd: string) => Promise<T>): Promise<T> {
	const cwd = await mkdtemp(path.join(tmpdir(), "context-delta-actual-sdk-"));
	try {
		return await fn(cwd);
	} finally {
		await rm(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
}

const WORKER_ENV = {
	PI_SUBAGENT_CHILD: "1",
	PI_TMUX_SUBAGENT_CHILD: undefined,
	PI_SUBAGENT_RPC: "1",
	PI_ORCHESTRATOR_ROLE: "worker",
	PI_SUBAGENT_ROLE: "coder",
	PI_SUBAGENT_CAPABILITIES: "git:push",
	PI_ALLOW_CAPABILITIES: "",
	PI_SUBAGENT_MAX_TURNS: "6",
};

test("review 2: one actual SDK worker prompt delivers permission and budget deltas on the immediately following requests", async () => {
	await withTempDir(async (cwd) => {
		const repo = resolveRepoPolicyContext(cwd);
		const launch: WorkerLaunchRecord = {
			parentSessionId: "session:parent-offline",
			workerId: "worker:offline",
			runId: "run:offline",
			taskId: "task:offline",
			repoId: repo.id,
			repoPolicyFile: repo.filePath,
			role: "coder",
			mode: "implement",
			tools: ["bash"],
			integrations: ["git", "local"],
			capabilityCeiling: ["git:push"],
			policyVersion: 1,
		};
		await withEnv({ ...WORKER_ENV, [WORKER_LAUNCH_ENV]: JSON.stringify(launch) }, async () => {
			const requests: string[] = [];
			const record = (context: TranscriptContext): void => {
				requests.push(requestText(context));
			};
			const toolResponse = (turn: number) => (context: TranscriptContext) => {
				record(context);
				return fauxAssistantMessage(
					fauxToolCall(
						"bash",
						{ command: `git push origin refs/heads/offline-${turn}` },
						{ id: `offline-push-${turn}` },
					),
					{ stopReason: "toolUse" },
				);
			};
			const offline = await startOfflineSession({
				cwd,
				extensions: [createSubagentExtension()],
				uiContext: uiAllowingSessionGrant(launch),
				responses: [
					...Array.from({ length: 6 }, (_, index) => toolResponse(index + 1)),
					(context) => {
						record(context);
						return fauxAssistantMessage("worker complete");
					},
				],
			});
			const turnProjections: string[] = [];
			const unsubscribe = offline.session.subscribe((event) => {
				if (event.type !== "turn_end" || event.toolResults.length === 0) return;
				turnProjections.push(stringsOf(offline.session.sessionManager.buildSessionProjection().messages).join("\n"));
			});
			try {
				await offline.session.prompt("Complete the delegated task");
				assert.deepEqual(offline.errors, [], "the actual worker run has no extension errors");
				assert.equal(requests.length, 7, "six tool-result turns need no additional user prompt");
				assert.equal(turnProjections.length, 6, "each tool-result turn reached its active boundary");
				assert.match(turnProjections[0] ?? "", /kind="permission"/, "the grant is delivered at turn_end");
				assert.match(turnProjections[2] ?? "", /3 turns remain/, "the turn-3 warning is delivered at turn_end");
				assert.match(turnProjections[4] ?? "", /Final turn warning/, "the turn-5 warning is delivered at turn_end");
				assert.match(requests[1] ?? "", /kind="permission"/, "the grant reaches the next assistant request");
				assert.match(requests[3] ?? "", /3 turns remain/, "the turn-3 warning reaches request four");
				assert.match(requests[5] ?? "", /Final turn warning/, "the turn-5 warning reaches request six");
				for (const projection of [...requests, ...turnProjections]) assertNoDuplicateDeltaInRequest(projection);

				const persisted = offline.session.sessionManager
					.getBranch()
					.filter((entry) => entry.type === "custom_message" && entry.customType === CONTEXT_DELTA_MESSAGE_TYPE)
					.map((entry) => (entry.details as { delta?: ContextDelta } | undefined)?.delta)
					.filter((delta): delta is ContextDelta => Boolean(delta));
				assert.equal(persisted.filter((delta) => delta.kind === "permission").length, 1);
				assert.equal(persisted.filter((delta) => delta.kind === "progress").length, 2);
			} finally {
				unsubscribe();
				await offline.dispose();
			}
		});
	});
});

test("review 6: automatic compaction restores pending permission and current mode in the immediate SDK request", async () => {
	await withTempDir(async (cwd) => {
		await withEnv(
			{
				PI_SUBAGENT_CHILD: undefined,
				PI_TMUX_SUBAGENT_CHILD: undefined,
				PI_SUBAGENT_RPC: undefined,
				PI_ORCHESTRATOR_ROLE: undefined,
				PI_SUBAGENT_ROLE: undefined,
				PI_SUBAGENT_CAPABILITIES: undefined,
				PI_SUBAGENT_MAX_TURNS: undefined,
				PI_ALLOW_CAPABILITIES: "",
				PI_TODO_PATH: path.join(cwd, "todos"),
			},
			async () => {
				const requests: string[] = [];
				const record = (context: TranscriptContext): void => {
					requests.push(requestText(context));
				};
				let offline: OfflineSession | undefined;
				const offlineCompaction: ExtensionFactory = (pi) => {
					pi.on("session_before_compact", (event) => ({
						compaction: {
							summary: "OFFLINE COMPACTION SUMMARY",
							firstKeptEntryId: event.preparation.firstKeptEntryId,
							tokensBefore: event.preparation.tokensBefore,
						},
					}));
				};
				offline = await startOfflineSession({
					cwd,
					extensions: [offlineCompaction, orchestratorExtension],
					contextWindow: 2_000,
					compaction: { enabled: true, reserveTokens: 1_999, keepRecentTokens: 0 },
					responses: [
						(context) => {
							record(context);
							return fauxAssistantMessage(
								fauxToolCall("bash", { command: "git push origin offline-before" }, { id: "offline-before" }),
								{ stopReason: "toolUse" },
							);
						},
						(context) => {
							record(context);
							offline?.settings.setCompactionEnabled(false);
							return fauxAssistantMessage(
								fauxToolCall("bash", { command: "git push origin offline-after" }, { id: "offline-after" }),
								{ stopReason: "toolUse" },
							);
						},
						(context) => {
							record(context);
							return fauxAssistantMessage("parent complete");
						},
					],
				});
				let compactedProjection = "";
				const unsubscribe = offline.session.subscribe((event) => {
					if (event.type !== "compaction_end" || !event.result) return;
					compactedProjection = stringsOf(offline?.session.sessionManager.buildSessionProjection().messages).join("\n");
				});
				try {
					await offline.session.prompt("Exercise automatic compaction");
					assert.deepEqual(offline.errors, [], "the actual parent run has no extension errors");
					assert.equal(requests.length, 3, "the scripted run makes three assistant requests");
					assert.equal(
						offline.session.sessionManager.getBranch().some((entry) => entry.type === "compaction"),
						true,
						"the actual SDK automatic compaction fired",
					);
					assert.match(compactedProjection, /OFFLINE COMPACTION SUMMARY/);
					assert.match(compactedProjection, /kind="permission"/, "the canonical post-compaction projection retains the grant");
					assert.match(compactedProjection, /kind="mode"/, "the canonical post-compaction projection retains the mode");
					const compactionRequest = requests.find((request) => request.includes("OFFLINE COMPACTION SUMMARY")) ?? "";
					assert.ok(compactionRequest, "the immediate continuation contains the compaction summary");
					assert.match(compactionRequest, /kind="permission"/, "the pending grant is in the immediate request");
					assert.match(compactionRequest, /kind="mode"/, "the current mode is in the immediate request");
					for (const request of requests) assertNoDuplicateDeltaInRequest(request);

					const persisted = offline.session.sessionManager
						.getBranch()
						.filter((entry) => entry.type === "custom_message" && entry.customType === CONTEXT_DELTA_MESSAGE_TYPE)
						.map((entry) => (entry.details as { delta?: ContextDelta } | undefined)?.delta)
						.filter((delta): delta is ContextDelta => Boolean(delta));
					for (const id of deltaIds(compactionRequest)) {
						assert.equal(
							persisted.filter((delta) => delta.deltaId === id).length,
							1,
							`projected delta ${id} is persisted exactly once`,
						);
					}
				} finally {
					unsubscribe();
					await offline.dispose();
				}
			},
		);
	});
});

test("review 9: the worker runtime contract crosses only the documented events boundary", async () => {
	assert.equal(typeof orchestrationEvents.registerContextDeltaRuntime, "function");
	assert.equal(orchestrationEvents.CONTEXT_DELTA_KINDS.includes("permission"), true);
	const workerSource = await readFile(new URL("../../index.ts", import.meta.url), "utf8");
	assert.doesNotMatch(workerSource, /from ["']\.\.\/orchestrator\/context-delta\.ts["']/u);
});
