import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import * as path from "node:path";
import test from "node:test";

import { buildChildRpcPiArgs } from "../../handoff.ts";
import { createSubagentExtension, type RunRecord } from "../../index.ts";
import { startRpcWorker, type RpcLiveSnapshot } from "../../rpc-supervisor.ts";
import { readSubagentSessionCost } from "../../../session-cost/cost.ts";
import { createFakeRpcSpawner } from "../support/rpc-harness.ts";
import { waitFor, withEnv, withTempAgentDir } from "../helpers.ts";

const SESSION_ID = "11111111-2222-4333-8444-555555555555";

type TerminationObservation =
	| { kind: "absent"; detail: string }
	| { kind: "zombie"; detail: string }
	| { kind: "present"; detail: string; state?: string }
	| { kind: "unknown"; detail: string };

interface TerminationProbeIo {
	platform: NodeJS.Platform;
	signalZero(pid: number): { ok: true } | { ok: false; code: string };
	readProcStat(pid: number): { ok: true; content: string } | { ok: false; code: string };
}

const defaultTerminationProbeIo: TerminationProbeIo = {
	platform: process.platform,
	signalZero(pid) {
		try {
			process.kill(pid, 0);
			return { ok: true };
		} catch (error) {
			return { ok: false, code: (error as NodeJS.ErrnoException).code ?? "UNKNOWN" };
		}
	},
	readProcStat(pid) {
		try {
			return { ok: true, content: readFileSync(`/proc/${pid}/stat`, "utf8") };
		} catch (error) {
			return { ok: false, code: (error as NodeJS.ErrnoException).code ?? "UNKNOWN" };
		}
	},
};

function isValidFixturePid(pid: number): boolean {
	return Number.isInteger(pid) && pid > 1 && pid <= 2_147_483_647;
}

const knownProcStates = new Set("RSDTtZXxKWP".split(""));
const signedInt = /^[+-]?\d+$/;

function parseLinuxProcStat(pid: number, raw: string): { state: string } | { error: string } {
	const open = raw.indexOf("(");
	const close = raw.lastIndexOf(")");
	if (open <= 0 || close <= open) return { error: "missing command delimiters" };
	if (raw.slice(0, open) !== `${pid} `) return { error: "pid prefix mismatch" };
	const tail = raw.slice(close + 1);
	if (!/^\s/.test(tail)) return { error: "missing whitespace after command delimiter" };
	const fields = tail.trim().split(/\s+/);
	if (fields.length !== 50) return { error: `expected 50 fields after command, got ${fields.length}` };
	const state = fields[0]!;
	if (!knownProcStates.has(state)) return { error: "invalid state" };
	if (!fields.slice(1).every((field) => signedInt.test(field))) return { error: "non-numeric tail field" };
	return { state };
}

function observeTermination(pid: number, io: TerminationProbeIo = defaultTerminationProbeIo): TerminationObservation {
	if (!isValidFixturePid(pid)) return { kind: "unknown", detail: `invalid pid ${String(pid)}` };
	if (io.platform === "win32") return { kind: "unknown", detail: "POSIX termination probe unavailable on win32" };
	const signal = io.signalZero(pid);
	if (!signal.ok) {
		if (signal.code === "ESRCH") return { kind: "absent", detail: "signal 0 returned ESRCH" };
		return { kind: "unknown", detail: `signal 0 failed: ${signal.code}` };
	}
	if (io.platform !== "linux") {
		return { kind: "present", detail: "signal 0 succeeded on non-Linux POSIX" };
	}
	const stat = io.readProcStat(pid);
	if (!stat.ok) {
		if (stat.code === "ENOENT") {
			const confirm = io.signalZero(pid);
			if (!confirm.ok && confirm.code === "ESRCH") {
				return { kind: "absent", detail: "proc stat disappeared and signal 0 returned ESRCH" };
			}
			return {
				kind: "unknown",
				detail: `proc stat disappeared (ENOENT); confirmation signal 0 ${
					confirm.ok ? "succeeded" : `failed: ${confirm.code}`
				}`,
			};
		}
		return { kind: "unknown", detail: `proc stat unreadable: ${stat.code}` };
	}
	const parsed = parseLinuxProcStat(pid, stat.content);
	if ("error" in parsed) return { kind: "unknown", detail: `malformed proc stat: ${parsed.error}` };
	if (parsed.state === "Z") return { kind: "zombie", detail: "proc stat state Z" };
	return { kind: "present", state: parsed.state, detail: `proc stat state ${parsed.state}` };
}

function isTerminationProven(observation: TerminationObservation): boolean {
	return observation.kind === "absent" || observation.kind === "zombie";
}

function linuxProcStat(pid: number, state: string, comm = "fixture"): string {
	const fields = [state, "1", String(pid), ...Array(47).fill("0")];
	return `${pid} (${comm}) ${fields.join(" ")}\n`;
}

async function waitForTermination(
	pid: number,
	timeoutMs: number,
	io: TerminationProbeIo = defaultTerminationProbeIo,
): Promise<TerminationObservation> {
	const deadline = Date.now() + timeoutMs;
	let last = observeTermination(pid, io);
	while (!isTerminationProven(last) && Date.now() < deadline) {
		await new Promise((resolve) => setTimeout(resolve, 25));
		last = observeTermination(pid, io);
	}
	if (isTerminationProven(last)) return last;
	throw new Error(
		`process ${pid} was not proven terminated within ${timeoutMs}ms; last observation: ${last.kind} (${last.detail})`,
	);
}

async function killSpawnedSleeper(child: ChildProcess): Promise<void> {
	if (child.exitCode !== null || child.signalCode !== null) return;
	const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
	try {
		child.kill("SIGKILL");
	} catch {
		// already gone
	}
	await exited;
}

interface RpcHostOptions {
	hasUI?: boolean;
	mode?: string;
	uiHandlers?: {
		confirm?: (title: string, message: string, opts?: Record<string, unknown>) => Promise<boolean>;
		select?: (title: string, options: string[], opts?: Record<string, unknown>) => Promise<string | undefined>;
		input?: (title: string, placeholder?: string, opts?: Record<string, unknown>) => Promise<string | undefined>;
		editor?: (title: string, prefill?: string) => Promise<string | undefined>;
	};
}

async function createRpcHost(
	agentDir: string,
	spawnRpc: ReturnType<typeof createFakeRpcSpawner>["spawnRpc"],
	opts: RpcHostOptions = {},
) {
	const tools = new Map<string, Record<string, unknown>>();
	const handlers = new Map<string, ((...args: unknown[]) => unknown)[]>();
	const notifications: { message: string; type: string | undefined }[] = [];
	const confirmCalls: { title: string; message: string }[] = [];
	const messages: { message: Record<string, unknown>; options?: Record<string, unknown> }[] = [];
	const events: { channel: string; data: unknown }[] = [];
	const eventHandlers = new Map<string, ((data: unknown) => void)[]>();

	const pi = {
		registerFlag: () => undefined,
		registerCommand: () => undefined,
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
		sendMessage: (message: Record<string, unknown>, options?: Record<string, unknown>) => {
			messages.push({ message, options });
		},
		events: {
			emit: (channel: string, data: unknown) => {
				events.push({ channel, data });
				for (const h of eventHandlers.get(channel) ?? []) h(data);
			},
			on: (channel: string, handler: (data: unknown) => void) => {
				const list = eventHandlers.get(channel) ?? [];
				list.push(handler);
				eventHandlers.set(channel, list);
				return () => undefined;
			},
		},
		exec: async () => {
			throw new Error("tmux exec must not be called in RPC mode");
		},
	};

	const ctx = {
		cwd: process.cwd(),
		mode: opts.mode ?? "tui",
		hasUI: opts.hasUI ?? true,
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
			confirm: async (title: string, message: string, options?: Record<string, unknown>) => {
				confirmCalls.push({ title, message });
				if (opts.uiHandlers?.confirm) return opts.uiHandlers.confirm(title, message, options);
				return true;
			},
			select: async (title: string, options: string[], dialogOpts?: Record<string, unknown>) => {
				if (opts.uiHandlers?.select) return opts.uiHandlers.select(title, options, dialogOpts);
				return options[0];
			},
			input: async (title: string, placeholder?: string, dialogOpts?: Record<string, unknown>) => {
				if (opts.uiHandlers?.input) return opts.uiHandlers.input(title, placeholder, dialogOpts);
				return "default-input";
			},
			editor: async (title: string, prefill?: string) => {
				if (opts.uiHandlers?.editor) return opts.uiHandlers.editor(title, prefill);
				return prefill ?? "edited";
			},
			setWidget: () => undefined,
			setStatus: () => undefined,
			setFooter: () => undefined,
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

	const readRuns = async (): Promise<RunRecord[]> => {
		const raw = await readFile(path.join(agentDir, "subagents", SESSION_ID, "runs.json"), "utf8");
		return JSON.parse(raw) as RunRecord[];
	};

	return {
		pi,
		ctx,
		fire,
		call,
		readRuns,
		notifications,
		confirmCalls,
		messages,
		events,
		shutdown: () => fire("session_shutdown"),
	};
}

test("termination probe classifies POSIX termination and fails closed on uncertain observations", () => {
	const baseIo = (overrides: Partial<TerminationProbeIo>): TerminationProbeIo => ({
		platform: "linux",
		signalZero: () => ({ ok: true }),
		readProcStat: () => ({ ok: true, content: linuxProcStat(4242, "S") }),
		...overrides,
	});

	for (const invalidPid of [0, 1, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
		let probed = false;
		const observation = observeTermination(
			invalidPid,
			baseIo({
				signalZero: () => {
					probed = true;
					return { ok: true };
				},
			}),
		);
		assert.equal(observation.kind, "unknown", `invalid pid ${String(invalidPid)} must not be proven terminated`);
		assert.equal(isTerminationProven(observation), false);
		assert.equal(probed, false, `invalid pid ${String(invalidPid)} must not be signaled`);
	}

	const absent = observeTermination(4242, baseIo({ signalZero: () => ({ ok: false, code: "ESRCH" }) }));
	assert.equal(absent.kind, "absent");
	assert.equal(isTerminationProven(absent), true);

	const deniedSignal = observeTermination(4242, baseIo({ signalZero: () => ({ ok: false, code: "EPERM" }) }));
	assert.equal(deniedSignal.kind, "unknown");
	assert.equal(isTerminationProven(deniedSignal), false);

	const deniedStat = observeTermination(
		4242,
		baseIo({ readProcStat: () => ({ ok: false, code: "EACCES" }) }),
	);
	assert.equal(deniedStat.kind, "unknown");
	assert.equal(isTerminationProven(deniedStat), false);

	let signalCalls = 0;
	const disappearedThenGone = observeTermination(
		4242,
		baseIo({
			signalZero: () => {
				signalCalls += 1;
				return signalCalls === 1 ? { ok: true } : { ok: false, code: "ESRCH" };
			},
			readProcStat: () => ({ ok: false, code: "ENOENT" }),
		}),
	);
	assert.equal(signalCalls, 2);
	assert.equal(disappearedThenGone.kind, "absent");
	assert.equal(isTerminationProven(disappearedThenGone), true);

	const disappearedButStillPresent = observeTermination(
		4242,
		baseIo({ readProcStat: () => ({ ok: false, code: "ENOENT" }) }),
	);
	assert.equal(disappearedButStillPresent.kind, "unknown");
	assert.equal(isTerminationProven(disappearedButStillPresent), false);

	let darwinStatReads = 0;
	const darwinLive = observeTermination(
		4242,
		baseIo({
			platform: "darwin",
			readProcStat: () => {
				darwinStatReads += 1;
				return { ok: true, content: linuxProcStat(4242, "Z") };
			},
		}),
	);
	assert.equal(darwinStatReads, 0, "non-Linux POSIX must not rely on synthetic Linux proc data");
	assert.equal(darwinLive.kind, "present");
	assert.equal(isTerminationProven(darwinLive), false);

	const windows = observeTermination(4242, baseIo({ platform: "win32" }));
	assert.equal(windows.kind, "unknown");
	assert.equal(isTerminationProven(windows), false);
});

test("termination probe accepts only a matching Linux zombie record after a successful signal 0", () => {
	const statIo = (content: string, platform: NodeJS.Platform = "linux"): TerminationProbeIo => ({
		platform,
		signalZero: () => ({ ok: true }),
		readProcStat: () => ({ ok: true, content }),
	});

	for (const state of ["R", "S", "T"]) {
		const observation = observeTermination(4242, statIo(linuxProcStat(4242, state)));
		assert.equal(observation.kind, "present", `state ${state} must not be proven terminated`);
		assert.equal(isTerminationProven(observation), false);
	}

	for (const comm of ["worker with spaces", "worker) with (parens)"]) {
		const zombie = observeTermination(4242, statIo(linuxProcStat(4242, "Z", comm)));
		assert.equal(zombie.kind, "zombie", `comm ${comm} must parse after the final command delimiter`);
		assert.equal(isTerminationProven(zombie), true);
	}

	const signedZombie = observeTermination(
		4242,
		statIo(linuxProcStat(4242, "Z").replace(/ 0 0\n$/, " -1 +42\n")),
	);
	assert.equal(signedZombie.kind, "zombie", "signed numeric tail fields must be accepted");
	assert.equal(isTerminationProven(signedZombie), true);

	const mismatchedPid = observeTermination(4242, statIo(linuxProcStat(9999, "Z")));
	assert.equal(mismatchedPid.kind, "unknown");
	assert.equal(isTerminationProven(mismatchedPid), false);

	for (const malformed of [
		"",
		"not a proc stat record",
		"4242 fixture Z 1 4242",
		"4242 (unclosed Z 1 4242",
		"4242 (fixture)Z 1 4242",
		"4242 (fixture) Z",
		"4242 (fixture) Z 1 4242",
		"4242 (fixture) Z not-a-number 4242",
		"4242 (fixture) ? 1 4242",
		"4242 (fixture) Z 1 4242 garbage",
		`${linuxProcStat(4242, "Z").trim()} 0`,
		linuxProcStat(4242, "Z").replace(/ 0\n$/, "\n"),
		linuxProcStat(4242, "Z").replace(/ 0\n$/, " garbage\n"),
	]) {
		const observation = observeTermination(4242, statIo(malformed));
		assert.equal(observation.kind, "unknown", `malformed stat ${JSON.stringify(malformed)} must not be proof`);
		assert.equal(isTerminationProven(observation), false);
	}
});

test("termination probe rejects a real live sleeper and reports its last observation at deadline", async (t) => {
	if (process.platform === "win32") {
		t.skip("POSIX process-group termination probe test");
		return;
	}
	const sleeper = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000);"], { stdio: "ignore" });
	try {
		const pid = sleeper.pid;
		assert.ok(pid && pid > 1, "expected live sleeper PID");
		let observation = observeTermination(pid);
		await waitFor(() => {
			observation = observeTermination(pid);
			return observation.kind === "present";
		}, 1_000);
		assert.equal(isTerminationProven(observation), false, "a live sleeper must not satisfy termination");

		await assert.rejects(
			() => waitForTermination(pid, 50),
			(error: unknown) => {
				const message = error instanceof Error ? error.message : String(error);
				assert.match(message, new RegExp(String(pid)));
				assert.match(message, /last observation: (present|unknown)/);
				return true;
			},
		);
	} finally {
		await killSpawnedSleeper(sleeper);
	}
});

test("buildChildRpcPiArgs builds --mode rpc args without positional @promptPath", () => {
	const standaloneArgs = buildChildRpcPiArgs({
		mode: "standalone",
		invocation: ["node", "/usr/local/bin/pi"],
		provider: "example",
		model: "sonnet",
		thinking: "medium",
		sessionDir: "/tmp/run/session",
		sessionId: "run-123",
		name: "sub-run-123",
		trusted: true,
		extensionPath: "/ext/subagent/index.ts",
		tools: ["read", "bash"],
	});
	assert.equal(standaloneArgs[0], "node");
	assert.ok(standaloneArgs.includes("--mode"));
	assert.equal(standaloneArgs[standaloneArgs.indexOf("--mode") + 1], "rpc");
	assert.ok(standaloneArgs.includes("--no-context-files"));
	assert.ok(standaloneArgs.includes("--system-prompt"));
	assert.ok(standaloneArgs.includes("--session-dir"));
	assert.ok(standaloneArgs.includes("--session-id"));
	assert.ok(!standaloneArgs.includes("--session"));
	assert.ok(!standaloneArgs.some((a) => a.startsWith("@")));

	const resumeArgs = buildChildRpcPiArgs({
		mode: "resume",
		invocation: ["pi"],
		provider: "example",
		model: "sonnet",
		thinking: "medium",
		sessionFile: "/tmp/run/session/abc.jsonl",
		trusted: false,
		extensionPath: "/ext/subagent/index.ts",
	});
	assert.ok(resumeArgs.includes("--session"));
	assert.ok(!resumeArgs.includes("--session-id"));
	assert.ok(resumeArgs.includes("--no-approve"));
});

test("RPC worker lifecycle: get_state, prompt, live events, stream.jsonl, and agent_settled", async () => {
	await withTempAgentDir(async (agentDir) => {
		await withEnv({ PI_CODING_AGENT_DIR: agentDir }, async () => {
			const { spawnRpc, spawned } = createFakeRpcSpawner();
			const host = await createRpcHost(agentDir, spawnRpc);
			try {
				const launch = await host.call("subagent", { task: "Implement feature X" });
				const runId = launch.details.id as string;
				assert.ok(runId);

				await waitFor(() => spawned.length === 1 && spawned[0]!.child.commands.length >= 2);
				const child = spawned[0]!.child;
				assert.ok(spawned[0]!.options.args.includes("--mode"));
				assert.ok(spawned[0]!.options.args.includes("rpc"));
				assert.equal(child.commands[0]!.type, "get_state");
				assert.equal(child.commands[1]!.type, "prompt");
				assert.match(String(child.commands[1]!.message), /Implement feature X/);

				// Session file from get_state should be populated on RunRecord
				await waitFor(async () => {
					const runs = await host.readRuns();
					return runs[0]?.sessionFile === "/tmp/fake-session.jsonl";
				});

				// Emit turn, tool, message_update with U+2028 in JSON string, and agent_settled
				child.emitRecord({ type: "agent_start" });
				child.emitRecord({ type: "turn_start" });
				child.emitRecord({
					type: "tool_execution_start",
					toolCallId: "tc-1",
					toolName: "edit",
					args: { path: "src/app.ts" },
				});
				child.emitRecord({
					type: "tool_execution_end",
					toolCallId: "tc-1",
					toolName: "edit",
					result: { content: [{ type: "text", text: "ok" }] },
					isError: false,
				});
				child.emitRecord({
					type: "tool_execution_start",
					toolCallId: "tc-2",
					toolName: "bash",
					args: { command: "npm test" },
				});
				child.emitRecord({
					type: "tool_execution_end",
					toolCallId: "tc-2",
					toolName: "bash",
					result: { content: [{ type: "text", text: "pass" }] },
					isError: false,
				});
				const finalText =
					"Done\u2028line2\n\n```subagent-report\n" +
					JSON.stringify({
						version: 1,
						status: "ok",
						summary: "Implemented X",
						files: ["src/app.ts"],
						commands: ["npm test"],
					}) +
					"\n```";
				child.emitRecord({
					type: "message_update",
					usage: { input: 100, output: 50, cacheRead: 20, cacheWrite: 0, totalTokens: 170, cost: { total: 0.012 } },
					assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "Done" },
				});
				child.emitRecord({
					type: "message_end",
					message: {
						role: "assistant",
						stopReason: "stop",
						content: [{ type: "text", text: finalText }],
						usage: { input: 100, output: 50, cacheRead: 20, cacheWrite: 0, totalTokens: 170, cost: { total: 0.012 } },
					},
				});
				child.emitRecord({ type: "agent_end", messages: [], willRetry: false });
				child.emitRecord({ type: "agent_settled", aborted: false });

				const waited = await host.call("subagent_wait", { id: runId, timeoutMs: 5_000 });
				assert.equal((waited.details.runs as RunRecord[])[0]!.status, "completed");

				const runs = await host.readRuns();
				const run = runs[0]!;
				assert.equal(run.status, "completed");
				assert.equal(run.report?.summary, "Implemented X");
				assert.deepEqual(
					run.activitySummary?.editedFiles.map((f) => f.path),
					["src/app.ts"],
				);
				assert.deepEqual(
					run.activitySummary?.passedCommands.map((c) => c.command),
					["npm test"],
				);
				assert.equal(run.usage?.turns, 1);
				assert.equal(run.usage?.cost, 0.012);

				// Verify stream.jsonl was written
				const streamRaw = await readFile(path.join(run.runDir, "stream.jsonl"), "utf8");
				assert.ok(streamRaw.includes("agent_settled"));

				// Verify session-cost compatibility
				const costResult = await readSubagentSessionCost(agentDir, SESSION_ID);
				assert.equal(costResult.runCount, 1);
				assert.equal(costResult.hasLiveRuns, false);
				assert.ok(Math.abs(costResult.cost - 0.012) < 1e-6);
			} finally {
				await host.shutdown();
			}
		});
	});
});

test("RPC worker unexpected OS exit before agent_settled fails with exitCode and stderr tail", async () => {
	await withTempAgentDir(async (agentDir) => {
		await withEnv({ PI_CODING_AGENT_DIR: agentDir }, async () => {
			const { spawnRpc, spawned } = createFakeRpcSpawner();
			const host = await createRpcHost(agentDir, spawnRpc);
			try {
				const launch = await host.call("subagent", { task: "Crash early" });
				const runId = launch.details.id as string;
				await waitFor(() => spawned.length === 1 && spawned[0]!.child.commands.length >= 2);

				const child = spawned[0]!.child;
				child.emitStderr("Fatal: OOM killed\n");
				child.exitWith(137, null);

				const waited = await host.call("subagent_wait", { id: runId, timeoutMs: 5_000 });
				const failedRun = (waited.details.runs as RunRecord[])[0]!;
				assert.equal(failedRun.status, "failed");
				assert.match(String(failedRun.error), /137/);
				assert.match(String(failedRun.error), /OOM killed/);
			} finally {
				await host.shutdown();
			}
		});
	});
});

test("RPC worker interrupt, steer, follow_up, cancel, and resume", async () => {
	await withTempAgentDir(async (agentDir) => {
		await withEnv({ PI_CODING_AGENT_DIR: agentDir }, async () => {
			const sessionFile = path.join(agentDir, "worker-session.jsonl");
			await writeFile(sessionFile, JSON.stringify({ type: "session", version: 3, id: "s1", timestamp: new Date().toISOString(), cwd: process.cwd() }) + "\n");

			const { spawnRpc, spawned } = createFakeRpcSpawner((child) => {
				// Override sessionFile to our real temp file so resume works
				child.on("command", (cmd) => {
					if (cmd.type === "get_state") {
						child.emitRecord({
							id: cmd.id,
							type: "response",
							command: "get_state",
							success: true,
							data: { sessionFile, sessionId: "s1" },
						});
					}
				});
			});
			const host = await createRpcHost(agentDir, spawnRpc);
			try {
				const launch = await host.call("subagent", { task: "Long task" });
				const runId = launch.details.id as string;
				await waitFor(() => spawned.length === 1 && spawned[0]!.child.commands.length >= 2);
				const child1 = spawned[0]!.child;

				// Interrupt sends clear_queue + abort and settles as interrupted on agent_settled(aborted: true)
				const interruptPromise = host.call("subagent_interrupt", { id: runId });
				await waitFor(() => child1.commands.some((c) => c.type === "abort"));
				assert.ok(child1.commands.some((c) => c.type === "clear_queue"));
				child1.emitRecord({ type: "agent_settled", aborted: true });

				const interruptRes = await interruptPromise;
				assert.match(interruptRes.text, /interrupted/i);
				assert.equal(child1.killed, false);

				// Cancel sends abort + terminates subprocess
				const cancelRes = await host.call("subagent_cancel", { id: runId });
				assert.match(cancelRes.text, /cancelled/i);
				assert.ok(child1.commands.filter((c) => c.type === "abort").length >= 2);
				assert.ok(child1.killed);
				child1.exitWith(0, "SIGTERM");

				// Resume launches a new RPC subprocess with --session <sessionFile>
				const resumeRes = await host.call("subagent_resume", { id: runId, message: "Continue now" });
				const resumedId = resumeRes.details.id as string;
				await waitFor(() => spawned.length === 2 && spawned[1]!.child.commands.length >= 2);
				const child2Args = spawned[1]!.options.args;
				assert.ok(child2Args.includes("--session"));
				assert.equal(child2Args[child2Args.indexOf("--session") + 1], sessionFile);
				assert.equal(spawned[1]!.child.commands[1]!.type, "prompt");
				assert.match(String(spawned[1]!.child.commands[1]!.message), /Continue now/);

				spawned[1]!.child.emitRecord({
					type: "message_end",
					message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Resumed ok" }] },
				});
				spawned[1]!.child.emitRecord({ type: "agent_settled", aborted: false });

				const waited = await host.call("subagent_wait", { id: resumedId, timeoutMs: 5_000 });
				assert.equal((waited.details.runs as RunRecord[])[0]!.status, "completed");
			} finally {
				await host.shutdown();
			}
		});
	});
});

test("RPC worker extension_ui_request forwarding and fail-closed headless mode", async () => {
	await withTempAgentDir(async (agentDir) => {
		await withEnv({ PI_CODING_AGENT_DIR: agentDir }, async () => {
			// 1. Interactive parent forwards confirm, select, input, editor, notify
			const { spawnRpc, spawned } = createFakeRpcSpawner();
			const host = await createRpcHost(agentDir, spawnRpc, {
				hasUI: true,
				uiHandlers: {
					confirm: async () => true,
					select: async (_t, options) => options[1],
					input: async () => "my-token",
					editor: async (_t, prefill) => `${prefill}\nappended`,
				},
			});
			try {
				const launch = await host.call("subagent", { task: "Ask UI" });
				const runId = launch.details.id as string;
				await waitFor(() => spawned.length === 1 && spawned[0]!.child.commands.length >= 2);
				const child = spawned[0]!.child;

				child.emitRecord({
					type: "extension_ui_request",
					id: "ui-1",
					method: "confirm",
					title: "Push?",
					message: "Confirm push",
				});
				child.emitRecord({
					type: "extension_ui_request",
					id: "ui-2",
					method: "select",
					title: "Pick",
					options: ["A", "B"],
				});
				child.emitRecord({
					type: "extension_ui_request",
					id: "ui-3",
					method: "input",
					title: "Token",
				});
				child.emitRecord({
					type: "extension_ui_request",
					id: "ui-4",
					method: "editor",
					title: "Edit",
					prefill: "line1",
				});
				child.emitRecord({
					type: "extension_ui_request",
					id: "ui-5",
					method: "notify",
					message: "Heads up",
					notifyType: "warning",
				});

				await waitFor(() => child.uiResponses.length === 4);
				assert.deepEqual(child.uiResponses[0], { type: "extension_ui_response", id: "ui-1", confirmed: true });
				assert.deepEqual(child.uiResponses[1], { type: "extension_ui_response", id: "ui-2", value: "B" });
				assert.deepEqual(child.uiResponses[2], { type: "extension_ui_response", id: "ui-3", value: "my-token" });
				assert.deepEqual(child.uiResponses[3], {
					type: "extension_ui_response",
					id: "ui-4",
					value: "line1\nappended",
				});
				assert.ok(host.notifications.some((n) => n.message === "Heads up" && n.type === "warning"));

				child.emitRecord({
					type: "message_end",
					message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "UI done" }] },
				});
				child.emitRecord({ type: "agent_settled", aborted: false });
				await host.call("subagent_wait", { id: runId, timeoutMs: 5_000 });
			} finally {
				await host.shutdown();
			}

			// 2. Headless parent (!ctx.hasUI) fails closed immediately
			const { spawnRpc: spawnHeadless, spawned: spawnedHeadless } = createFakeRpcSpawner();
			const headlessHost = await createRpcHost(agentDir, spawnHeadless, { hasUI: false });
			try {
				const launch = await headlessHost.call("subagent", { task: "Ask headless" });
				const runId = launch.details.id as string;
				await waitFor(() => spawnedHeadless.length === 1 && spawnedHeadless[0]!.child.commands.length >= 2);
				const child = spawnedHeadless[0]!.child;

				child.emitRecord({
					type: "extension_ui_request",
					id: "h-1",
					method: "confirm",
					title: "Allow?",
					message: "Sure?",
				});
				child.emitRecord({
					type: "extension_ui_request",
					id: "h-2",
					method: "select",
					title: "Pick",
					options: ["A"],
				});

				await waitFor(() => child.uiResponses.length === 2);
				assert.deepEqual(child.uiResponses[0], { type: "extension_ui_response", id: "h-1", confirmed: false });
				assert.deepEqual(child.uiResponses[1], { type: "extension_ui_response", id: "h-2", cancelled: true });

				child.emitRecord({
					type: "message_end",
					message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Headless done" }] },
				});
				child.emitRecord({ type: "agent_settled", aborted: false });
				await headlessHost.call("subagent_wait", { id: runId, timeoutMs: 5_000 });
			} finally {
				await headlessHost.shutdown();
			}
		});
	});
});

test("RPC supervisor emits waiting snapshot with cleared tool details on agent_settled after interrupt", async () => {
	await withTempAgentDir(async (dir) => {
		const { spawnRpc, spawned } = createFakeRpcSpawner();
		const snapshots: RpcLiveSnapshot[] = [];
		let interrupted = false;
		const worker = startRpcWorker({
			runId: "run-interrupt-snapshot",
			runDir: dir,
			command: "pi",
			args: ["--mode", "rpc"],
			cwd: dir,
			env: {},
			initialPrompt: "go",
			spawnRpc,
			onSnapshot: (snap) => {
				snapshots.push(snap);
			},
			onInterrupted: () => {
				interrupted = true;
			},
		});
		await waitFor(() => spawned.length === 1 && spawned[0]!.child.commands.length >= 2);
		const child = spawned[0]!.child;

		child.emitRecord({ type: "turn_start" });
		child.emitRecord({
			type: "tool_execution_start",
			toolCallId: "tc-1",
			toolName: "bash",
			args: { command: "sleep 10" },
		});
		await waitFor(() => snapshots.some((s) => s.phase === "active" && s.toolName === "bash"));

		const interruptPromise = worker.interrupt();
		await waitFor(() => child.commands.some((c) => c.type === "abort"));
		await interruptPromise;

		const countBeforeSettled = snapshots.length;
		child.emitRecord({ type: "agent_settled", aborted: true });
		await waitFor(() => interrupted);

		const afterSettled = snapshots.slice(countBeforeSettled);
		assert.ok(afterSettled.length >= 1, "agent_settled after interrupt should emit a snapshot");
		const last = afterSettled[afterSettled.length - 1]!;
		assert.equal(last.phase, "waiting");
		assert.equal(last.toolName, undefined);
		assert.equal(last.scope, undefined);
	});
});

test("startRpcWorker ignores EPIPE on fast-exiting child stdin without crashing parent", async () => {
	await withTempAgentDir(async (dir) => {
		let exitInfo: { code: number | null; signal: NodeJS.Signals | null } | undefined;
		const worker = startRpcWorker({
			runId: "run-epipe",
			runDir: dir,
			command: process.execPath,
			args: ["-e", "require('node:fs').closeSync(0); setTimeout(() => process.exit(1), 150);"],
			cwd: dir,
			env: process.env,
			initialPrompt: "hello",
			onUnexpectedExit: (info) => {
				exitInfo = { code: info.code, signal: info.signal };
			},
		});

		await new Promise((r) => setTimeout(r, 60));
		await worker.steer("trigger-epipe").catch(() => undefined);

		await waitFor(() => exitInfo !== undefined && !worker.alive, 5_000);
		assert.equal(exitInfo?.code, 1);
	});
});

test("handle.cancel() terminates grandchild subprocesses on POSIX", async (t) => {
	if (process.platform === "win32") {
		t.skip("POSIX process group termination test");
		return;
	}
	await withTempAgentDir(async (dir) => {
		const pidFile = path.join(dir, "grandchild.pid");
		const childScript = `
			const { spawn } = require("node:child_process");
			const fs = require("node:fs");
			const gc = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
			fs.writeFileSync(${JSON.stringify(pidFile)}, String(gc.pid), "utf8");
			process.stdin.resume();
		`;
		const worker = startRpcWorker({
			runId: "run-cancel-grandchild",
			runDir: dir,
			command: process.execPath,
			args: ["-e", childScript],
			cwd: dir,
			env: process.env,
			initialPrompt: "hello",
			terminateGraceMs: 200,
		});

		let grandchildPid: number | undefined;
		await waitFor(async () => {
			try {
				const raw = await readFile(pidFile, "utf8");
				const parsed = Number.parseInt(raw.trim(), 10);
				if (Number.isInteger(parsed) && parsed > 0) {
					grandchildPid = parsed;
					return true;
				}
			} catch {
				// not written yet
			}
			return false;
		}, 5_000);

		assert.ok(grandchildPid, "expected grandchild PID to be recorded");
		// Confirm grandchild is alive before cancel
		process.kill(grandchildPid, 0);

		await worker.cancel();
		await waitFor(() => !worker.alive, 5_000);

		await waitFor(() => {
			try {
				process.kill(grandchildPid!, 0);
				return false;
			} catch (err) {
				return (err as NodeJS.ErrnoException).code === "ESRCH";
			}
		}, 3_000);
		let grandchildAlive = true;
		try {
			process.kill(grandchildPid, 0);
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code === "ESRCH") grandchildAlive = false;
		}
		if (grandchildAlive) {
			try {
				process.kill(grandchildPid, "SIGKILL");
			} catch {
				// ignore
			}
		}
		assert.equal(grandchildAlive, false, `expected grandchild ${grandchildPid} to be terminated after cancel()`);
	});
});

test("handle.cancel() escalates SIGKILL to detached process group even when direct child exits immediately on SIGTERM", async (t) => {
	if (process.platform === "win32") {
		t.skip("POSIX process group termination test");
		return;
	}
	await withTempAgentDir(async (dir) => {
		const pidFile = path.join(dir, "sigterm-resistant-grandchild.pid");
		const childScript = `
			const { spawn } = require("node:child_process");
			const fs = require("node:fs");
			const gc = spawn(
				process.execPath,
				["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);"],
				{ stdio: "ignore" }
			);
			fs.writeFileSync(${JSON.stringify(pidFile)}, String(gc.pid), "utf8");
			process.on("SIGTERM", () => process.exit(0));
			process.stdin.resume();
		`;
		const worker = startRpcWorker({
			runId: "run-cancel-sigkill-escalation",
			runDir: dir,
			command: process.execPath,
			args: ["-e", childScript],
			cwd: dir,
			env: process.env,
			initialPrompt: "hello",
			terminateGraceMs: 150,
		});

		let grandchildPid: number | undefined;
		try {
			await waitFor(async () => {
				try {
					const raw = await readFile(pidFile, "utf8");
					const parsed = Number.parseInt(raw.trim(), 10);
					if (Number.isInteger(parsed) && parsed > 0) {
						grandchildPid = parsed;
						return true;
					}
				} catch {
					// not written yet
				}
				return false;
			}, 5_000);

			assert.ok(grandchildPid, "expected grandchild PID to be recorded");
			process.kill(grandchildPid, 0);

			await worker.cancel();
			await waitFor(() => !worker.alive, 5_000);

			// Direct child exited immediately on SIGTERM, so wait for grace timer SIGKILL escalation
			await waitFor(() => {
				try {
					process.kill(grandchildPid!, 0);
					return false;
				} catch (err) {
					return (err as NodeJS.ErrnoException).code === "ESRCH";
				}
			}, 3_000);
		} finally {
			if (grandchildPid) {
				try {
					process.kill(grandchildPid, "SIGKILL");
				} catch {
					// already dead
				}
			}
		}
	});
});

test("unexpected child exit cleans up detached grandchildren via SIGTERM and SIGKILL escalation", async (t) => {
	if (process.platform === "win32") {
		t.skip("POSIX process group termination test");
		return;
	}
	await withTempAgentDir(async (dir) => {
		const pidFile = path.join(dir, "orphan-grandchild.pid");
		const childScript = `
			const { spawn } = require("node:child_process");
			const fs = require("node:fs");
			const gc = spawn(
				process.execPath,
				["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);"],
				{ stdio: "ignore" }
			);
			fs.writeFileSync(${JSON.stringify(pidFile)}, String(gc.pid), "utf8");
			setTimeout(() => process.exit(1), 80);
		`;
		let unexpectedExitCode: number | null | undefined;
		const worker = startRpcWorker({
			runId: "run-unexpected-exit-grandchild",
			runDir: dir,
			command: process.execPath,
			args: ["-e", childScript],
			cwd: dir,
			env: process.env,
			initialPrompt: "hello",
			terminateGraceMs: 150,
			onUnexpectedExit: (info) => {
				unexpectedExitCode = info.code;
			},
		});

		let grandchildPid: number | undefined;
		try {
			await waitFor(async () => {
				try {
					const raw = await readFile(pidFile, "utf8");
					const parsed = Number.parseInt(raw.trim(), 10);
					if (Number.isInteger(parsed) && parsed > 0) {
						grandchildPid = parsed;
						return true;
					}
				} catch {
					// not written yet
				}
				return false;
			}, 5_000);

			assert.ok(grandchildPid, "expected grandchild PID to be recorded");
			await waitFor(() => !worker.alive && unexpectedExitCode === 1, 5_000);
			await waitForTermination(grandchildPid, 3_000);
		} finally {
			if (grandchildPid) {
				try {
					process.kill(grandchildPid, "SIGKILL");
				} catch {
					// already dead
				}
			}
		}
	});
});

test("custom options.spawnRpc never signals -child.pid process group, only child.kill()", async (t) => {
	await withTempAgentDir(async (dir) => {
		// Earlier detached workers can still probe their groups from grace timers.
		// Leave those calls alone, but never send a real signal for this fake PID.
		const fakePid = 2_147_483_647;
		const { spawnRpc, spawned } = createFakeRpcSpawner((child) => {
			child.pid = fakePid;
		});
		const kill = process.kill;
		const killSpy = t.mock.method(process, "kill", (pid, signal) => Math.abs(pid) === fakePid || kill(pid, signal));
		const worker = startRpcWorker({
			runId: "run-custom-spawner-signal",
			runDir: dir,
			command: "pi",
			args: ["--mode", "rpc"],
			cwd: dir,
			env: {},
			initialPrompt: "go",
			spawnRpc,
			terminateGraceMs: 50,
		});
		await waitFor(() => spawned.length === 1 && spawned[0]!.child.commands.length >= 2);
		const child = spawned[0]!.child;

		await worker.cancel();
		await waitFor(() => child.killSignals.includes("SIGKILL"));

		assert.ok(child.killSignals.includes("SIGTERM"), "expected child.kill('SIGTERM') to be called");
		assert.ok(child.killSignals.includes("SIGKILL"), "expected child.kill('SIGKILL') to be called");
		const workerCalls = killSpy.mock.calls.filter((c) => Math.abs(c.arguments[0]) === fakePid);
		assert.equal(workerCalls.length, 0, "custom spawnRpc must never call process.kill for the child or its group");

		child.emit("close", 0, null);
		await waitFor(() => !worker.alive);
	});
});

test("unexpected child exit kills detached grandchild holding inherited stdio and fires onUnexpectedExit", async (t) => {
	if (process.platform === "win32") {
		t.skip("POSIX process group termination test");
		return;
	}
	await withTempAgentDir(async (dir) => {
		const pidFile = path.join(dir, "inherit-stdio-grandchild.pid");
		const childScript = `
			const { spawn } = require("node:child_process");
			const fs = require("node:fs");
			const gc = spawn(
				process.execPath,
				["-e", "setInterval(() => {}, 1000);"],
				{ stdio: "inherit" }
			);
			fs.writeFileSync(${JSON.stringify(pidFile)}, String(gc.pid), "utf8");
			setTimeout(() => process.exit(1), 50);
		`;
		let unexpectedExitCode: number | null | undefined;
		const worker = startRpcWorker({
			runId: "run-unexpected-exit-inherit-stdio",
			runDir: dir,
			command: process.execPath,
			args: ["-e", childScript],
			cwd: dir,
			env: process.env,
			initialPrompt: "hello",
			terminateGraceMs: 200,
			onUnexpectedExit: (info) => {
				unexpectedExitCode = info.code;
			},
		});

		let grandchildPid: number | undefined;
		try {
			await waitFor(async () => {
				try {
					const raw = await readFile(pidFile, "utf8");
					const parsed = Number.parseInt(raw.trim(), 10);
					if (Number.isInteger(parsed) && parsed > 0) {
						grandchildPid = parsed;
						return true;
					}
				} catch {
					// not written yet
				}
				return false;
			}, 5_000);

			assert.ok(grandchildPid, "expected grandchild PID to be recorded");

			// Wait for child to exit, grandchild to be terminated, stdio to close, and onUnexpectedExit to fire
			const deadline = Date.now() + 2_000;
			await waitFor(() => !worker.alive && unexpectedExitCode === 1, 2_000);
			await waitForTermination(grandchildPid, Math.max(0, deadline - Date.now()));
		} finally {
			if (grandchildPid) {
				try {
					process.kill(grandchildPid, "SIGKILL");
				} catch {
					// already dead
				}
			}
		}
	});
});

test("clean detached child exit with no surviving grandchildren clears killGraceTimer promptly", async (t) => {
	if (process.platform === "win32") {
		t.skip("POSIX process group termination test");
		return;
	}
	await withTempAgentDir(async (dir) => {
		const graceMs = 10_000;
		const scheduledGraceTimers = new Set<ReturnType<typeof setTimeout>>();
		const clearedTimers = new Set<ReturnType<typeof setTimeout>>();

		const origSetTimeout = globalThis.setTimeout;
		const origClearTimeout = globalThis.clearTimeout;
		t.mock.method(globalThis, "setTimeout", (...args: Parameters<typeof setTimeout>) => {
			const timer = origSetTimeout(...args);
			if (args[1] === graceMs) {
				scheduledGraceTimers.add(timer);
			}
			return timer;
		});
		t.mock.method(globalThis, "clearTimeout", (timer: ReturnType<typeof setTimeout> | undefined) => {
			if (timer !== undefined) {
				clearedTimers.add(timer);
			}
			return origClearTimeout(timer);
		});

		const pidFile = path.join(dir, "child.pid");
		const childScript = `
			const fs = require("node:fs");
			fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid), "utf8");
			process.stdin.resume();
		`;
		const worker = startRpcWorker({
			runId: "run-clean-exit-clear-timer",
			runDir: dir,
			command: process.execPath,
			args: ["-e", childScript],
			cwd: dir,
			env: process.env,
			initialPrompt: "hello",
			terminateGraceMs: graceMs,
		});

		let childPid: number | undefined;
		await waitFor(async () => {
			try {
				const raw = await readFile(pidFile, "utf8");
				const parsed = Number.parseInt(raw.trim(), 10);
				if (Number.isInteger(parsed) && parsed > 0) {
					childPid = parsed;
					return true;
				}
			} catch {
				// not written yet
			}
			return false;
		}, 5_000);

		assert.ok(childPid, "expected child PID to be recorded");
		await worker.cancel();
		await waitFor(() => !worker.alive, 2_000);

		// Process group must be dead
		let groupAlive = true;
		try {
			process.kill(-childPid, 0);
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code === "ESRCH") {
				groupAlive = false;
			}
		}
		assert.equal(groupAlive, false, "expected process group to be dead");

		// Grace timer must have been scheduled and then cleared promptly on close
		assert.equal(scheduledGraceTimers.size, 1, "expected exactly one killGraceTimer to be armed");
		const [graceTimer] = [...scheduledGraceTimers];
		assert.ok(clearedTimers.has(graceTimer!), "expected killGraceTimer to be cleared promptly on clean close");
	});
});

test("RB-3: RPC supervisor captures skippedCount on passedCommands when test output has skipped tests and omits it otherwise", async () => {
	await withTempAgentDir(async (agentDir) => {
		await withEnv({ PI_CODING_AGENT_DIR: agentDir }, async () => {
			const { spawnRpc, spawned } = createFakeRpcSpawner();
			const host = await createRpcHost(agentDir, spawnRpc);
			try {
				const launch = await host.call("subagent", { task: "Run tests" });
				const runId = launch.details.id as string;
				await waitFor(() => spawned.length === 1 && spawned[0]!.child.commands.length >= 2);

				const child = spawned[0]!.child;
				// 1. Passing command with skipped tests across multi-block content -> skippedCount populated
				child.emitRecord({
					type: "tool_execution_start",
					toolCallId: "tc-pytest",
					toolName: "bash",
					args: { command: "pytest tests/" },
				});
				child.emitRecord({
					type: "tool_execution_end",
					toolCallId: "tc-pytest",
					toolName: "bash",
					result: {
						content: [
							{ type: "text", text: "running..." },
							{ type: "text", text: "5 passed, 2 skipped in 0.4s" },
						],
					},
					isError: false,
				});

				// 2. Passing command with false-positive prose -> skippedCount omitted
				child.emitRecord({
					type: "tool_execution_start",
					toolCallId: "tc-prose",
					toolName: "bash",
					args: { command: "npm test" },
				});
				child.emitRecord({
					type: "tool_execution_end",
					toolCallId: "tc-prose",
					toolName: "bash",
					result: { content: [{ type: "text", text: "Skipped 3 files (cached)\n" }] },
					isError: false,
				});

				child.emitRecord({ type: "agent_end", messages: [], willRetry: false });
				child.emitRecord({ type: "agent_settled", aborted: false });

				await host.call("subagent_wait", { id: runId, timeoutMs: 5_000 });
				const runs = await host.readRuns();
				const passed = runs[0]!.activitySummary?.passedCommands ?? [];
				assert.equal(passed.length, 2);
				assert.equal(passed[0]!.command, "pytest tests/");
				assert.equal(passed[0]!.skippedCount, 2);
				assert.equal(passed[1]!.command, "npm test");
				assert.equal("skippedCount" in passed[1]!, false);
			} finally {
				await host.shutdown();
			}
		});
	});
});
