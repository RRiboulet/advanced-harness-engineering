// SUB-12 pre-extraction characterization for the RPC supervisor.
//
// Drives test-owned child processes and controlled fake peers through the
// public startRpcWorker boundary. These cases pin the protocol behavior the
// decomposition must preserve: a successful exchange, split/combined JSONL
// framing, early exit, a final-result/exit race, and shutdown while an async
// callback is pending.

import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";

import { startRpcWorker, type RpcSettledPayload } from "../../rpc-supervisor.ts";
import { waitFor } from "../helpers.ts";
import { createFakeRpcSpawner } from "../support/rpc-harness.ts";

const FIXTURE = `
const fs = require("node:fs");
const path = require("node:path");
const mode = process.env.RPC_FIXTURE_MODE || "success";
const sessionFile = process.env.RPC_FIXTURE_SESSION || path.join(process.cwd(), "worker-session.jsonl");
const pidFile = process.env.RPC_FIXTURE_PID_FILE;
if (pidFile) fs.writeFileSync(pidFile, String(process.pid));

function record(value) {
	return JSON.stringify(value) + "\\n";
}
function emit(value) {
	process.stdout.write(record(value));
}
function respond(id, command, success, data) {
	emit({
		...(id ? { id } : {}),
		type: "response",
		command,
		success,
		...(data !== undefined ? { data } : {}),
	});
}
function assistantMessage(text) {
	return {
		type: "message_end",
		message: {
			role: "assistant",
			stopReason: "stop",
			content: [{ type: "text", text }],
			usage: { input: 12, output: 8, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: { total: 0.002 } },
		},
	};
}

if (mode === "early-exit") {
	process.stderr.write("fixture fatal before prompt\\n");
	setTimeout(() => process.exit(7), 40);
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
	buffer += chunk;
	while (true) {
		const nl = buffer.indexOf("\\n");
		if (nl === -1) break;
		const line = buffer.slice(0, nl);
		buffer = buffer.slice(nl + 1);
		if (!line.trim()) continue;
		let message;
		try {
			message = JSON.parse(line);
		} catch {
			continue;
		}
		const id = typeof message.id === "string" ? message.id : undefined;
		if (mode === "early-exit") continue;
		if (message.type === "get_state") {
			respond(id, "get_state", true, { sessionFile, sessionId: "fixture-session" });
			continue;
		}
		if (message.type === "prompt") {
			if (mode === "race") {
				const combined = record({
					...(id ? { id } : {}),
					type: "response",
					command: "prompt",
					success: true,
					data: { disposition: "started" },
				}) + record(assistantMessage("race final")) + record({ type: "agent_settled", aborted: false });
				process.stdout.write(combined, () => process.exit(0));
				continue;
			}
			if (mode === "frames") {
				emit({
					...(id ? { id } : {}),
					type: "response",
					command: "prompt",
					success: true,
					data: { disposition: "started" },
				});
				const text = "split-😀-frame\\u2028line";
				const payload = Buffer.from(
					record(assistantMessage(text)) + record({ type: "agent_settled", aborted: false }),
					"utf8",
				);
				const cuts = [7, 23, 41, payload.length - 9];
				let previous = 0;
				const chunks = [];
				for (const cut of cuts) {
					if (cut > previous && cut < payload.length) {
						chunks.push(payload.subarray(previous, cut));
						previous = cut;
					}
				}
				chunks.push(payload.subarray(previous));
				let index = 0;
				const writeNext = () => {
					if (index >= chunks.length) return;
					process.stdout.write(chunks[index++]);
					setImmediate(writeNext);
				};
				writeNext();
				continue;
			}
			respond(id, "prompt", true, { disposition: "started" });
			emit({ type: "agent_start" });
			emit({ type: "turn_start" });
			emit(assistantMessage("RPC success final"));
			emit({ type: "agent_settled", aborted: false });
			continue;
		}
		if (message.type === "clear_queue" || message.type === "abort") {
			respond(id, message.type, true, {});
		}
	}
});
process.stdin.resume();
`;

interface FixtureRun {
	dir: string;
	pidFile: string;
	sessionFile: string;
	worker: ReturnType<typeof startRpcWorker> | undefined;
	settled: RpcSettledPayload[];
	unexpected: Array<{ code: number | null; signal: NodeJS.Signals | null; stderrTail: string }>;
	cleanup: () => Promise<void>;
}

async function withFixture(
	mode: string,
	fn: (run: FixtureRun) => Promise<void>,
): Promise<void> {
	const dir = await mkdtemp(path.join(os.tmpdir(), `rpc-characterization-${mode}-`));
	const fixturePath = path.join(dir, "fixture.cjs");
	await writeFile(fixturePath, FIXTURE, "utf8");
	const pidFile = path.join(dir, "worker.pid");
	const sessionFile = path.join(dir, "worker-session.jsonl");
	const settled: RpcSettledPayload[] = [];
	const unexpected: FixtureRun["unexpected"] = [];
	const run: FixtureRun = {
		dir,
		pidFile,
		sessionFile,
		worker: undefined,
		settled,
		unexpected,
		cleanup: async () => {
			try {
				await run.worker?.cancel();
			} catch {
				// already stopped
			}
			const raw = await readFile(pidFile, "utf8").catch(() => "");
			const pid = Number.parseInt(raw.trim(), 10);
			if (Number.isInteger(pid) && pid > 1) {
				try {
					process.kill(pid, "SIGKILL");
				} catch {
					// already gone
				}
			}
			await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
		},
	};
	try {
		run.worker = startRpcWorker({
			runId: `run-characterization-${mode}`,
			runDir: dir,
			command: process.execPath,
			args: [fixturePath],
			cwd: dir,
			env: {
				...process.env,
				RPC_FIXTURE_MODE: mode,
				RPC_FIXTURE_PID_FILE: pidFile,
				RPC_FIXTURE_SESSION: sessionFile,
			},
			initialPrompt: "characterize",
			terminateGraceMs: 200,
			onSettled: (payload) => {
				settled.push(payload);
			},
			onUnexpectedExit: (info) => {
				unexpected.push({ code: info.code, signal: info.signal, stderrTail: info.stderrTail });
			},
		});
		await fn(run);
	} finally {
		await run.cleanup();
	}
}

function isPidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code !== "ESRCH";
	}
}

test("RPC controlled child: successful exchange settles once and terminates cleanly", async () => {
	await withFixture("success", async ({ dir, pidFile, sessionFile, worker, settled, unexpected }) => {
		await waitFor(() => settled.length === 1);
		assert.equal(settled[0]!.status, "completed");
		assert.equal(settled[0]!.output, "RPC success final");
		assert.equal(settled[0]!.sessionFile, sessionFile);
		assert.equal(settled[0]!.usage?.totalTokens, 20);
		await waitFor(() => !worker!.alive);
		const pid = Number.parseInt((await readFile(pidFile, "utf8")).trim(), 10);
		await waitFor(() => !isPidAlive(pid), 5_000);
		assert.equal(unexpected.length, 0);
		const streamRaw = await readFile(path.join(dir, "stream.jsonl"), "utf8");
		const records = streamRaw
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as { type?: string; seq?: number });
		assert.deepEqual(
			records.map((entry) => entry.seq),
			records.map((_, index) => index + 1),
		);
		assert.ok(records.some((entry) => entry.type === "agent_settled"));
	});
});

test("RPC controlled child: split and combined JSONL frames preserve records and UTF-8", async () => {
	await withFixture("frames", async ({ dir, worker, settled }) => {
		await waitFor(() => settled.length === 1);
		assert.equal(settled[0]!.status, "completed");
		assert.equal(settled[0]!.output, "split-😀-frame\u2028line");
		await waitFor(() => !worker!.alive);
		const streamRaw = await readFile(path.join(dir, "stream.jsonl"), "utf8");
		const records = streamRaw
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as { type?: string; seq?: number });
		const types = records.map((entry) => entry.type);
		assert.ok(types.includes("message_end"));
		assert.ok(types.includes("agent_settled"));
		assert.deepEqual(
			records.map((entry) => entry.seq),
			records.map((_, index) => index + 1),
		);
	});
});

test("RPC controlled child: early exit reports one unexpected-exit outcome with stderr tail", async () => {
	await withFixture("early-exit", async ({ pidFile, worker, settled, unexpected }) => {
		await waitFor(() => unexpected.length === 1 && !worker!.alive);
		assert.equal(settled.length, 0);
		assert.equal(unexpected[0]!.code, 7);
		assert.match(unexpected[0]!.stderrTail, /fixture fatal before prompt/);
		const pid = Number.parseInt((await readFile(pidFile, "utf8")).trim(), 10);
		await waitFor(() => !isPidAlive(pid), 5_000);
	});
});

test("RPC controlled child: final result and exit race has one terminal outcome", async () => {
	await withFixture("race", async ({ pidFile, worker, settled, unexpected }) => {
		await waitFor(() => settled.length + unexpected.length >= 1);
		await waitFor(() => !worker!.alive);
		// Characterized behavior: the final result is handled before the close
		// event, so it wins once and no unexpected-exit follows.
		assert.equal(settled.length, 1);
		assert.equal(unexpected.length, 0);
		assert.equal(settled[0]!.status, "completed");
		assert.equal(settled[0]!.output, "race final");
		const pid = Number.parseInt((await readFile(pidFile, "utf8")).trim(), 10);
		await waitFor(() => !isPidAlive(pid), 5_000);
	});
});

test("RPC shutdown with a pending settlement callback does not re-arm timers or settle twice", async () => {
	const dir = await mkdtemp(path.join(os.tmpdir(), "rpc-characterization-pending-"));
	const graceMs = 80;
	let releaseSettlement: (() => void) | undefined;
	const settlementPending = new Promise<void>((resolve) => {
		releaseSettlement = resolve;
	});
	const realSetTimeout = globalThis.setTimeout;
	const realClearTimeout = globalThis.clearTimeout;
	const delayed: Array<{ timer: ReturnType<typeof setTimeout>; delay: number }> = [];
	globalThis.setTimeout = ((handler: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
		const timer = realSetTimeout(handler, delay, ...args);
		delayed.push({ timer, delay: Number(delay ?? 0) });
		return timer;
	}) as typeof setTimeout;
	globalThis.clearTimeout = ((timer?: ReturnType<typeof setTimeout>) => {
		return realClearTimeout(timer);
	}) as typeof clearTimeout;
	try {
		const { spawnRpc, spawned } = createFakeRpcSpawner();
		let onSettledCount = 0;
		let onUnexpectedCount = 0;
		let cleanupCompleteCount = 0;
		const worker = startRpcWorker({
			runId: "run-characterization-pending",
			runDir: dir,
			command: "fixture",
			args: ["--mode", "rpc"],
			cwd: dir,
			env: {},
			initialPrompt: "pending shutdown",
			terminateGraceMs: graceMs,
			spawnRpc,
			onSettled: async () => {
				onSettledCount += 1;
				await settlementPending;
			},
			onUnexpectedExit: () => {
				onUnexpectedCount += 1;
			},
			onCleanupComplete: () => {
				cleanupCompleteCount += 1;
			},
		});
		await waitFor(() => spawned.length === 1 && spawned[0]!.child.commands.length >= 2);
		const child = spawned[0]!.child;

		child.emitRecord({
			type: "message_end",
			message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "done" }] },
		});
		child.emitRecord({ type: "agent_settled", aborted: false });
		await waitFor(() => onSettledCount === 1);
		// A duplicate completion arrives while settlement callback is still pending.
		child.emitRecord({ type: "agent_settled", aborted: false });

		await worker.cancel();
		child.exitWith(0, "SIGTERM");
		await waitFor(() => cleanupCompleteCount === 1);
		const afterShutdown = delayed.length;
		assert.equal(
			delayed.filter((entry) => entry.delay === graceMs).length >= 1,
			true,
			"expected the shutdown grace timer to be armed",
		);
		// Give any stale timer/grace window time to re-arm.
		await new Promise((resolve) => realSetTimeout(resolve, graceMs + 60));
		assert.equal(delayed.length, afterShutdown, "no timer may re-arm after shutdown cleanup completed");
		assert.equal(onSettledCount, 1);
		assert.equal(onUnexpectedCount, 0);
		assert.equal(cleanupCompleteCount, 1);
		releaseSettlement?.();
		await new Promise((resolve) => realSetTimeout(resolve, 20));
		assert.equal(onSettledCount, 1);
	} finally {
		globalThis.setTimeout = realSetTimeout;
		globalThis.clearTimeout = realClearTimeout;
		releaseSettlement?.();
		await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
});
