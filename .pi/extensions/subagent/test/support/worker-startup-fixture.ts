// Reusable isolated real-Pi worker startup fixture (retro-05 / R5, retro-10 / R10).
//
// The fixture creates a throwaway workspace and agent directory, writes a
// deterministic offline provider extension plus a probe extension, resolves
// worker extension paths through the production resolver, builds the real RPC
// argv with `buildChildRpcPiArgs`, and starts an actual `pi --mode rpc` worker
// through `startRpcWorker`. It never touches host settings, credentials,
// ~/.pi, or paid inference. Every worker PID is treated as test-owned and
// verified gone before teardown completes.

import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";

import {
	resolveWorkerExtensionPlan,
	type WorkerExtensionPlan,
} from "../../configuration.ts";
import { buildChildRpcPiArgs } from "../../handoff.ts";
import { resolveRepoPolicyContext, WORKER_LAUNCH_ENV } from "../../../orchestrator/events.ts";
import {
	defaultSpawnRpc,
	startRpcWorker,
	type CleanupCompleteInfo,
	type RpcChildProcess,
	type RpcSettledPayload,
} from "../../rpc-supervisor.ts";
import { serializeWorkerLaunchRecord, type WorkerLaunchRecord } from "../../worker-authorization.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "../../../../..");
export const SUBAGENT_EXTENSION_PATH = path.join(REPO_ROOT, ".pi/extensions/subagent/index.ts");
export const BUNDLED_RTK_PATH = path.join(REPO_ROOT, ".pi/extensions/rtk.ts");
const EVENT_STREAM_URL = import.meta.resolve("@earendil-works/pi-ai/utils/event-stream");

export const SMOKE_REPLY = "worker-startup-smoke-ok";

export interface WorkerStartupFixture {
	root: string;
	cwd: string;
	agentDir: string;
	home: string;
	binDir: string;
	runDir: string;
	sessionDir: string;
	providerPath: string;
	probePath: string;
	probeMarker: string;
	standaloneRtkPath: string;
	removedStandaloneRtkPath: string;
	cleanup: () => Promise<void>;
}

async function writeExecutable(file: string, content: string): Promise<void> {
	await writeFile(file, content, "utf8");
	await chmod(file, 0o755);
}

function offlineProviderSource(): string {
	return `import { spawn } from "node:child_process";
import { createAssistantMessageEventStream } from ${JSON.stringify(EVENT_STREAM_URL)};
import { mkdirSync, writeFileSync } from "node:fs";
import * as path from "node:path";
const reply = process.env.WORKER_SMOKE_REPLY || ${JSON.stringify(SMOKE_REPLY)};
const artifactDir = process.env.WORKER_SMOKE_ARTIFACT_DIR;
const descendantFile = process.env.WORKER_SMOKE_DESCENDANT_FILE;
let count = 0;
let descendantSpawned = false;
export default function (pi) {
  pi.registerProvider("offline-smoke", {
    name: "Offline startup smoke provider",
    baseUrl: "http://offline.invalid",
    apiKey: "offline",
    api: "smoke-offline",
    models: [{
      id: "smoke-model",
      name: "Offline Smoke Model",
      reasoning: false,
      input: ["text"],
      cost: { input: 1, output: 2, cacheRead: 0.5, cacheWrite: 1.5 },
      contextWindow: 100000,
      maxTokens: 4096,
    }],
    streamSimple(model, context, options) {
      const index = count++;
      const stream = createAssistantMessageEventStream();
      queueMicrotask(async () => {
        if (artifactDir) {
          mkdirSync(artifactDir, { recursive: true });
          writeFileSync(path.join(artifactDir, "request-" + String(index + 1).padStart(2, "0") + ".json"), JSON.stringify({ model: { provider: model.provider, id: model.id }, messages: context.messages }, null, 2));
        }
        if (descendantFile && !descendantSpawned) {
          descendantSpawned = true;
          const descendant = spawn(
            process.execPath,
            ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);"],
            { stdio: "ignore" },
          );
          descendant.unref();
          if (descendant.pid) writeFileSync(descendantFile, String(descendant.pid));
        }
        if (reply === "__HANG__") return;
        const message = {
          role: "assistant",
          content: [{ type: "text", text: reply }],
          api: model.api,
          provider: model.provider,
          model: model.id,
          usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { total: 0 } },
          stopReason: "stop",
          timestamp: Date.now(),
        };
        await options?.onResponse?.({ status: 200, headers: {} }, model);
        const partial = { ...message, content: [], stopReason: "pending" };
        stream.push({ type: "start", partial });
        const started = { ...message, content: [{ type: "text", text: "" }], stopReason: "pending" };
        stream.push({ type: "text_start", contentIndex: 0, partial: started });
        const ended = { ...message, content: message.content, stopReason: "pending" };
        stream.push({ type: "text_delta", contentIndex: 0, delta: reply, partial: ended });
        stream.push({ type: "text_end", contentIndex: 0, content: reply, partial: ended });
        stream.push({ type: "done", reason: "stop", message });
        stream.end(message);
      });
      return stream;
    },
  });
}
`;
}

function probeExtensionSource(): string {
	return `import { appendFileSync } from "node:fs";
const marker = process.env.WORKER_SMOKE_MARKER;
const record = (event, extra = {}) => {
  if (!marker) return;
  appendFileSync(marker, JSON.stringify({ event, pid: process.pid, ts: Date.now(), ...extra }) + "\\n", "utf8");
};
export default function (pi) {
  record("registered");
  pi.registerTool({
    name: "smoke_probe",
    label: "Smoke probe",
    description: "Deterministic startup smoke probe tool.",
    parameters: { type: "object", properties: {} },
    async execute() {
      record("tool_executed");
      return { content: [{ type: "text", text: "smoke-probe-ok" }], details: {} };
    },
  });
  pi.on("session_start", (_event, ctx) => record("session_start", { sessionId: ctx?.sessionManager?.getSessionId?.() }));
  pi.on("agent_settled", () => record("agent_settled"));
}
`;
}

export async function createWorkerStartupFixture(options: {
	withStandaloneRtk?: boolean;
	withRemovedStandaloneRtk?: boolean;
} = {}): Promise<WorkerStartupFixture> {
	const root = await mkdtemp(path.join(tmpdir(), "pi-worker-smoke-"));
	const cwd = path.join(root, "repo");
	const agentDir = path.join(root, "agent");
	const home = path.join(root, "home");
	const binDir = path.join(root, "bin");
	const runDir = path.join(root, "run");
	const sessionDir = path.join(runDir, "session");
	const fixturesDir = path.join(root, "fixtures");
	const standaloneRtkPath = path.join(root, "legacy-profile", "extensions", "rtk.ts");
	const removedStandaloneRtkPath = path.join(root, "removed-profile", "extensions", "rtk.ts");
	await Promise.all([
		mkdir(cwd, { recursive: true }),
		mkdir(agentDir, { recursive: true }),
		mkdir(home, { recursive: true }),
		mkdir(binDir, { recursive: true }),
		mkdir(sessionDir, { recursive: true }),
		mkdir(fixturesDir, { recursive: true }),
	]);
	await writeFile(path.join(cwd, "README.md"), "# worker startup smoke fixture\n", "utf8");
	await writeExecutable(
		path.join(binDir, "rtk"),
		[
			"#!/bin/sh",
			'if [ "$1" = "--version" ]; then printf "rtk 0.25.0\\n"; exit 0; fi',
			'if [ "$1" = "rewrite" ]; then printf "rtk %s\\n" "$3"; exit 0; fi',
			"exit 1",
			"",
		].join("\n"),
	);
	const providerPath = path.join(fixturesDir, "offline-provider.mjs");
	const probePath = path.join(fixturesDir, "probe.mjs");
	await writeFile(providerPath, offlineProviderSource(), "utf8");
	await writeFile(probePath, probeExtensionSource(), "utf8");
	if (options.withStandaloneRtk) {
		await mkdir(path.dirname(standaloneRtkPath), { recursive: true });
		await copyFile(BUNDLED_RTK_PATH, standaloneRtkPath);
	}
	return {
		root,
		cwd,
		agentDir,
		home,
		binDir,
		runDir,
		sessionDir,
		providerPath,
		probePath,
		probeMarker: path.join(root, "probe.jsonl"),
		standaloneRtkPath,
		removedStandaloneRtkPath,
		cleanup: async () => {
			await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
		},
	};
}

export interface WorkerStartupRunOptions {
	/** Additional extension specifiers placed after the provider and probe. */
	optionalExtensions?: string[];
	/** Replace the offline provider extension with this (possibly missing) path. */
	overrideRequiredExtensions?: string[];
	reply?: string;
	timeoutMs?: number;
	cleanupWaitMs?: number;
	/** Spawn a process in the worker's process group that ignores SIGTERM. */
	spawnDescendant?: boolean;
	withStandaloneRtk?: boolean;
	withRemovedStandaloneRtk?: boolean;
}

export interface WorkerStartupRunResult {
	ok: boolean;
	error?: string;
	output?: string;
	settledStatus?: RpcSettledPayload["status"];
	sessionId?: string;
	extensionPlan: WorkerExtensionPlan;
	workerPid?: number;
	workerExited: boolean;
	cleanupComplete: boolean;
	cleanupIncompleteReasons: string[];
	descendantPid?: number;
	probeRecords: Record<string, unknown>[];
	rpcRequests: Record<string, unknown>[];
	rpcResponses: Record<string, unknown>[];
	args: string[];
}

function sleeping(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function processAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException)?.code === "EPERM";
	}
}

async function waitForProcessExit(pid: number, timeoutMs = 5_000): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (!processAlive(pid)) return true;
		await sleeping(25);
	}
	return !processAlive(pid);
}

async function forceKillOwnedGroup(pid: number): Promise<void> {
	try {
		process.kill(-pid, "SIGKILL");
	} catch {
		try {
			process.kill(pid, "SIGKILL");
		} catch {
			// already gone
		}
	}
}

export async function runWorkerStartupSmoke(options: WorkerStartupRunOptions = {}): Promise<WorkerStartupRunResult> {
	const fixture = await createWorkerStartupFixture({
		withStandaloneRtk: options.withStandaloneRtk,
		withRemovedStandaloneRtk: options.withRemovedStandaloneRtk,
	});
	const timeoutMs = options.timeoutMs ?? 30_000;
	let workerPid: number | undefined;
	let descendantPid: number | undefined;
	let handle: ReturnType<typeof startRpcWorker> | undefined;
	try {
		const requiredExtensions = options.overrideRequiredExtensions ?? [fixture.providerPath, fixture.probePath];
		const extraSpecifiers = [...requiredExtensions, ...(options.optionalExtensions ?? [])];
		if (options.withStandaloneRtk) extraSpecifiers.push(fixture.standaloneRtkPath);
		if (options.withRemovedStandaloneRtk) extraSpecifiers.push(fixture.removedStandaloneRtkPath);
		const env: Record<string, string | undefined> = {
			...process.env,
			HOME: fixture.home,
			USERPROFILE: fixture.home,
			PI_CODING_AGENT_DIR: fixture.agentDir,
			PATH: `${fixture.binDir}${path.delimiter}${process.env.PATH ?? ""}`,
			PI_SUBAGENT_CHILD: "1",
			PI_TMUX_SUBAGENT_CHILD: undefined,
			PI_SUBAGENT_RPC: "1",
			PI_ORCHESTRATOR_ROLE: "worker",
			PI_SUBAGENT_ROLE: "coder",
			PI_SUBAGENT_CAPABILITIES: undefined,
			PI_ALLOW_CAPABILITIES: undefined,
			PI_ORCHESTRATOR_DELEGATION: undefined,
			PI_ORCHESTRATOR_DELEGATION_CONFIG: undefined,
			PI_SUBAGENT_WORKER_EXTENSIONS: extraSpecifiers.join(","),
			PI_OFFLINE: "1",
			WORKER_SMOKE_REPLY: options.reply ?? SMOKE_REPLY,
			WORKER_SMOKE_MARKER: fixture.probeMarker,
			WORKER_SMOKE_ARTIFACT_DIR: path.join(fixture.root, "requests"),
			WORKER_SMOKE_DESCENDANT_FILE: options.spawnDescendant
				? path.join(fixture.root, "descendant.pid")
				: undefined,
		};

		const plan = resolveWorkerExtensionPlan(SUBAGENT_EXTENSION_PATH, env, {
			cwd: fixture.cwd,
			bundledRtkPath: BUNDLED_RTK_PATH,
		});
		const repo = resolveRepoPolicyContext(fixture.cwd);
		const runId = "smoke-run";
		const launchRecord: WorkerLaunchRecord = {
			parentSessionId: "smoke-parent-session",
			workerId: "smoke-worker",
			runId,
			taskId: "smoke-task",
			repoId: repo.id,
			repoPolicyFile: repo.filePath,
			role: "coder",
			mode: "implement",
			tools: ["read"],
			integrations: ["local"],
			capabilityCeiling: [],
			policyVersion: 1,
		};
		env[WORKER_LAUNCH_ENV] = serializeWorkerLaunchRecord(launchRecord);
		const args = buildChildRpcPiArgs({
			mode: "standalone",
			invocation: ["pi"],
			provider: "offline-smoke",
			model: "smoke-model",
			thinking: "off",
			sessionDir: fixture.sessionDir,
			sessionId: runId,
			name: `pi-agent-${runId}`,
			role: "coder",
			trusted: true,
			extensionPath: SUBAGENT_EXTENSION_PATH,
			...(plan.extensions.length > 0 ? { extraExtensions: plan.extensions } : {}),
			tools: ["read"],
		});

		let resolveOutcome!: () => void;
		const outcome = new Promise<void>((resolve) => {
			resolveOutcome = resolve;
		});
		let settledPayload: RpcSettledPayload | undefined;
		let unexpectedError: string | undefined;
		let observedSessionId: string | undefined;
		let cleanupIncomplete: string | undefined;
		let resolveCleanupComplete!: (info: CleanupCompleteInfo) => void;
		const cleanupCompletePromise = new Promise<CleanupCompleteInfo>((resolve) => {
			resolveCleanupComplete = resolve;
		});
		const rpcRequests: Record<string, unknown>[] = [];
		const rpcResponses: Record<string, unknown>[] = [];

		const captureRpcLines = (child: RpcChildProcess): void => {
			let buffer = "";
			child.stdout?.on("data", (chunk: Buffer | string) => {
				buffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
				while (true) {
					const newline = buffer.indexOf("\n");
					if (newline === -1) break;
					const line = buffer.slice(0, newline).trim();
					buffer = buffer.slice(newline + 1);
					if (!line) continue;
					try {
						const parsed = JSON.parse(line) as Record<string, unknown>;
						if (parsed.type === "response") rpcResponses.push(parsed);
					} catch {
						// Non-JSON diagnostics do not affect RPC capture.
					}
				}
			});
			const stdin = child.stdin as (NodeJS.WritableStream & { write: (...args: unknown[]) => boolean }) | null;
			if (stdin && typeof stdin.write === "function") {
				const originalWrite = stdin.write.bind(stdin);
				stdin.write = ((chunk: unknown, ...rest: unknown[]) => {
					if (typeof chunk === "string") {
						for (const line of chunk.split("\n")) {
							if (!line.trim()) continue;
							try {
								rpcRequests.push(JSON.parse(line) as Record<string, unknown>);
							} catch {
								// Ignore non-JSON writes.
							}
						}
					}
					return originalWrite(chunk, ...rest);
				}) as typeof stdin.write;
			}
		};

		handle = startRpcWorker({
			runId,
			runDir: fixture.runDir,
			command: args[0]!,
			args: args.slice(1),
			cwd: fixture.cwd,
			env,
			role: "coder",
			initialPrompt: "Return the deterministic startup smoke marker.",
			launchRecord,
			detachedProcessGroup: true,
			terminateGraceMs: 250,
			spawnRpc: (spawnOptions) => {
				const child = defaultSpawnRpc(spawnOptions);
				workerPid = child.pid;
				captureRpcLines(child);
				return child;
			},
			onState: (state) => {
				if (state.sessionId) observedSessionId = state.sessionId;
			},
			onSettled: (payload) => {
				settledPayload = payload;
				resolveOutcome();
			},
			onUnexpectedExit: (info) => {
				unexpectedError = `worker exited before settling (code=${info.code ?? "null"}, signal=${info.signal ?? "null"})${info.stderrTail ? `: ${info.stderrTail}` : ""}`;
				resolveOutcome();
			},
			onCleanupIncomplete: (info) => {
				cleanupIncomplete = `${info.phase}: ${info.reason}`;
			},
			onCleanupComplete: (info) => {
				resolveCleanupComplete(info);
			},
		});

		let timeoutHandle: NodeJS.Timeout | undefined;
		const timedOut = await Promise.race([
			outcome.then(() => false),
			new Promise<boolean>((resolve) => {
				timeoutHandle = setTimeout(() => resolve(true), timeoutMs);
			}),
		]);
		if (timeoutHandle) clearTimeout(timeoutHandle);

		if (timedOut) {
			unexpectedError = `worker startup smoke timed out after ${timeoutMs}ms`;
			await handle.cancel().catch(() => undefined);
		}

		// Never report success before the supervisor has finished delayed cleanup
		// of owned descendants. The completion signal fires after the grace timer
		// and SIGKILL verification, not merely when the leader exits.
		const cleanupWaitMs = options.cleanupWaitMs ?? 5_000;
		const completedCleanup = await Promise.race([
			cleanupCompletePromise,
			new Promise<undefined>((resolve) => {
				const timer = setTimeout(() => resolve(undefined), cleanupWaitMs);
				timer.unref?.();
			}),
		]);
		if (!completedCleanup) {
			unexpectedError ??= `worker cleanup did not complete within ${cleanupWaitMs}ms`;
			if (workerPid && processAlive(workerPid)) {
				await forceKillOwnedGroup(workerPid);
				await waitForProcessExit(workerPid, 2_000);
			}
		} else if (completedCleanup.incomplete) {
			const reason =
				completedCleanup.reasons.join("; ") ||
				cleanupIncomplete ||
				"cleanup ownership could not be established";
			unexpectedError ??= `worker cleanup incomplete: ${reason}`;
		}
		if (workerPid && processAlive(workerPid)) {
			await forceKillOwnedGroup(workerPid);
			unexpectedError ??= `worker pid ${workerPid} leaked after settlement`;
		}
		try {
			const raw = await readFile(path.join(fixture.root, "descendant.pid"), "utf8");
			const parsed = Number(raw.trim());
			if (Number.isInteger(parsed) && parsed > 1) descendantPid = parsed;
		} catch {
			// No descendant was requested/spawned.
		}
		if (options.spawnDescendant && descendantPid && processAlive(descendantPid)) {
			unexpectedError ??= `worker descendant pid ${descendantPid} leaked after cleanup`;
		}
		if (options.spawnDescendant && !descendantPid) {
			unexpectedError ??= "worker descendant fixture did not record a pid";
		}

		let probeRecords: Record<string, unknown>[] = [];
		try {
			const raw = await readFile(fixture.probeMarker, "utf8");
			probeRecords = raw
				.split("\n")
				.map((line) => line.trim())
				.filter(Boolean)
				.map((line) => JSON.parse(line) as Record<string, unknown>);
		} catch {
			probeRecords = [];
		}

		if (cleanupIncomplete && !unexpectedError) {
			unexpectedError = `worker cleanup incomplete: ${cleanupIncomplete}`;
		}
		const cleanupIncompleteReasons = completedCleanup?.reasons?.length
			? [...completedCleanup.reasons]
			: cleanupIncomplete
				? [cleanupIncomplete]
				: [];
		if (settledPayload) {
			if (settledPayload.status !== "completed") {
				unexpectedError ??= settledPayload.error ?? "worker settlement was not completed";
			} else if (settledPayload.output !== (options.reply ?? SMOKE_REPLY)) {
				unexpectedError ??= `unexpected worker output: ${JSON.stringify(settledPayload.output)}`;
			}
		}
		if (!settledPayload && !unexpectedError) unexpectedError = "worker did not settle";
		const probeSessionId = probeRecords.find((record) => record.event === "session_start")?.sessionId;
		if (!observedSessionId && typeof probeSessionId === "string" && probeSessionId) {
			observedSessionId = probeSessionId;
		}
		if (workerPid && processAlive(workerPid)) {
			await forceKillOwnedGroup(workerPid);
			unexpectedError = `worker pid ${workerPid} still alive at teardown`;
		}

		return {
			ok: !unexpectedError,
			...(unexpectedError ? { error: unexpectedError } : {}),
			...(settledPayload?.output !== undefined ? { output: settledPayload.output } : {}),
			...(settledPayload ? { settledStatus: settledPayload.status } : {}),
			...(observedSessionId ? { sessionId: observedSessionId } : {}),
			extensionPlan: plan,
			...(workerPid ? { workerPid } : {}),
			workerExited: workerPid ? !processAlive(workerPid) : true,
			cleanupComplete: completedCleanup !== undefined,
			cleanupIncompleteReasons,
			...(descendantPid ? { descendantPid } : {}),
			probeRecords,
			rpcRequests,
			rpcResponses,
			args,
		};
	} finally {
		if (handle?.alive) {
			await handle.cancel().catch(() => undefined);
		}
		if (workerPid && processAlive(workerPid)) {
			await forceKillOwnedGroup(workerPid);
			await waitForProcessExit(workerPid, 2_000);
		}
		if (descendantPid && processAlive(descendantPid)) {
			try {
				process.kill(descendantPid, "SIGKILL");
			} catch {
				// already gone
			}
		}
		await fixture.cleanup();
	}
}
