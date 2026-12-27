import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";

import { clampUiPromptText, startRpcWorker, type RpcSettledPayload } from "../../rpc-supervisor.ts";
import { createFakeRpcSpawner } from "../support/rpc-harness.ts";
import { waitFor } from "../helpers.ts";

test("rpc-supervisor checks maxTurns ceiling on turn_end when tool calls remain", async () => {
	const dir = await mkdtemp(path.join(os.tmpdir(), "rpc-max-turns-"));
	try {
		const { spawnRpc, spawned } = createFakeRpcSpawner();
		let settledPayload: RpcSettledPayload | undefined;
		startRpcWorker({
			runId: "run-maxturns",
			runDir: dir,
			command: "pi",
			args: ["--mode", "rpc"],
			cwd: dir,
			env: {},
			initialPrompt: "go",
			maxTurns: 2,
			spawnRpc,
			onSettled: (payload) => {
				settledPayload = payload;
			},
		});
		await waitFor(() => spawned.length === 1 && spawned[0]!.child.commands.length >= 2);
		const child = spawned[0]!.child;

		child.emitRecord({ type: "turn_start" });
		child.emitRecord({ type: "turn_end", toolResults: [] });
		child.emitRecord({ type: "turn_start" });
		child.emitRecord({
			type: "turn_end",
			message: { role: "assistant", stopReason: "toolUse", content: [] },
			toolResults: [{ toolCallId: "t1" }],
		});

		await waitFor(() => child.commands.some((c) => c.type === "abort"));
		child.emitRecord({ type: "agent_settled", aborted: true });
		await waitFor(() => settledPayload !== undefined);
		assert.equal(settledPayload?.status, "failed");
		assert.match(settledPayload?.error ?? "", /maxTurns ceiling \(2 turns\)/);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("rpc-supervisor accumulates usage across turns and counts edits[] / oldText / powershell with caps", async () => {
	const dir = await mkdtemp(path.join(os.tmpdir(), "rpc-usage-activity-"));
	try {
		const { spawnRpc, spawned } = createFakeRpcSpawner();
		let settledPayload: RpcSettledPayload | undefined;
		const snapshots: number[] = [];
		startRpcWorker({
			runId: "run-usage",
			runDir: dir,
			command: "pi",
			args: ["--mode", "rpc"],
			cwd: dir,
			env: {},
			initialPrompt: "go",
			spawnRpc,
			onSnapshot: (snap) => {
				if (snap.usage) snapshots.push(snap.usage.totalTokens);
			},
			onSettled: (payload) => {
				settledPayload = payload;
			},
		});
		await waitFor(() => spawned.length === 1 && spawned[0]!.child.commands.length >= 2);
		const child = spawned[0]!.child;

		// Turn 1
		child.emitRecord({ type: "turn_start" });
		child.emitRecord({
			type: "message_end",
			message: {
				role: "assistant",
				content: [{ type: "text", text: "step 1" }],
				usage: { input: 100, output: 20, totalTokens: 120, cost: { total: 0.01 } },
			},
		});

		// Turn 2: message_update delta preview should add on top of turn 1
		child.emitRecord({ type: "turn_start" });
		child.emitRecord({
			type: "message_update",
			usage: { input: 50, output: 10, totalTokens: 60, cost: { total: 0.005 } },
		});
		child.emitRecord({
			type: "message_end",
			message: {
				role: "assistant",
				content: [{ type: "text", text: "step 2" }],
				usage: { input: 80, output: 30, totalTokens: 110, cost: { total: 0.02 } },
			},
		});

		// Edit with edits[] and oldText deletion
		child.emitRecord({
			type: "tool_execution_start",
			toolCallId: "e1",
			toolName: "edit",
			args: {
				path: "foo.ts",
				edits: [
					{ oldText: "a\nb\nc", newText: "x" },
					{ oldText: "d", newText: "y\nz" },
				],
			},
		});
		child.emitRecord({ type: "tool_execution_end", toolCallId: "e1", toolName: "edit", isError: false });

		// Powershell commands > 50 and > 200 chars
		for (let i = 0; i < 55; i++) {
			const cmd = `Write-Output ${i} ` + "x".repeat(220);
			child.emitRecord({ type: "tool_execution_start", toolCallId: `ps-${i}`, toolName: "powershell", args: { command: cmd } });
			child.emitRecord({ type: "tool_execution_end", toolCallId: `ps-${i}`, toolName: "powershell", isError: false });
		}

		child.emitRecord({ type: "agent_settled", aborted: false });
		await waitFor(() => settledPayload !== undefined);

		assert.ok(snapshots.includes(180), `expected message_update preview 120+60=180, got ${snapshots.join(",")}`);
		assert.equal(settledPayload?.usage?.totalTokens, 230, "usage accumulated across turns (120 + 110)");
		assert.equal(settledPayload?.usage?.input, 180);
		assert.equal(settledPayload?.usage?.output, 50);
		assert.ok(Math.abs((settledPayload?.usage?.cost ?? 0) - 0.03) < 1e-9);
		assert.equal(settledPayload?.activitySummary?.editedFiles[0]?.changedLines, 5, "3 + 2 lines across edits[]");
		assert.equal(settledPayload?.activitySummary?.passedCommands.length, 50, "passedCommands capped at 50");
		assert.equal(settledPayload?.activitySummary?.passedCommands[0]?.command.length, 200, "command capped at 200 chars");

		const streamRaw = await readFile(path.join(dir, "stream.jsonl"), "utf8");
		const seqs = streamRaw
			.trim()
			.split("\n")
			.map((l) => (JSON.parse(l) as { seq?: number }).seq);
		assert.ok(seqs.every((s, idx) => s === idx + 1), "stream.jsonl carries monotonic seq numbers");
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("rpc-supervisor guards duplicate agent_settled so onSettled is invoked only once", async () => {
	const dir = await mkdtemp(path.join(os.tmpdir(), "rpc-dup-settled-"));
	try {
		const { spawnRpc, spawned } = createFakeRpcSpawner();
		let settledCount = 0;
		let lastPayload: RpcSettledPayload | undefined;
		startRpcWorker({
			runId: "run-dup-settled",
			runDir: dir,
			command: "pi",
			args: ["--mode", "rpc"],
			cwd: dir,
			env: {},
			initialPrompt: "go",
			spawnRpc,
			onSettled: (payload) => {
				settledCount += 1;
				lastPayload = payload;
			},
		});
		await waitFor(() => spawned.length === 1 && spawned[0]!.child.commands.length >= 2);
		const child = spawned[0]!.child;

		child.emitRecord({
			type: "agent_end",
			messages: [{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "done" }] }],
		});
		child.emitRecord({ type: "agent_settled", aborted: false });
		child.emitRecord({ type: "agent_settled", aborted: false });

		await waitFor(() => settledCount >= 1);
		await new Promise((r) => setTimeout(r, 30));
		assert.equal(settledCount, 1);
		assert.equal(lastPayload?.status, "completed");
		assert.equal(lastPayload?.output, "done");
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("rpc-supervisor clears stale lastAssistant and lastAgentError across interrupt and resume", async () => {
	const dir = await mkdtemp(path.join(os.tmpdir(), "rpc-stale-assistant-"));
	try {
		const { spawnRpc, spawned } = createFakeRpcSpawner();
		let interruptedCount = 0;
		let settledPayload: RpcSettledPayload | undefined;
		const handle = startRpcWorker({
			runId: "run-stale-assistant",
			runDir: dir,
			command: "pi",
			args: ["--mode", "rpc"],
			cwd: dir,
			env: {},
			initialPrompt: "first",
			spawnRpc,
			onInterrupted: () => {
				interruptedCount += 1;
			},
			onSettled: (payload) => {
				settledPayload = payload;
			},
		});
		await waitFor(() => spawned.length === 1 && spawned[0]!.child.commands.length >= 2);
		const child = spawned[0]!.child;

		// Pre-interrupt assistant error/output
		child.emitRecord({
			type: "agent_end",
			messages: [
				{
					role: "assistant",
					stopReason: "error",
					errorMessage: "pre-interrupt failure",
					content: [{ type: "text", text: "stale pre-interrupt text" }],
				},
			],
		});

		const interruptPromise = handle.interrupt();
		await waitFor(() => child.commands.some((c) => c.type === "abort"));
		child.emitRecord({ type: "agent_settled", aborted: true });
		await interruptPromise;
		await waitFor(() => interruptedCount === 1);

		// Resume with a new prompt, then settle without emitting a new assistant message
		await handle.prompt("resumed");
		child.emitRecord({ type: "agent_settled", aborted: false });

		await waitFor(() => settledPayload !== undefined);
		assert.equal(settledPayload?.status, "failed");
		assert.equal(settledPayload?.output, "");
		assert.equal(settledPayload?.error, "Subagent exited without an assistant response.");
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("clampUiPromptText bounds lines and chars cleanly without exceeding maxLines", () => {
	const short = "Line 1\nLine 2";
	assert.equal(clampUiPromptText(short), short);

	const manyLines = Array.from({ length: 15 }, (_, i) => `Line ${i + 1}`).join("\n");
	const clampedLines = clampUiPromptText(manyLines, { maxLines: 6, maxChars: 400 });
	assert.ok(clampedLines.split("\n").length <= 6, `got ${clampedLines.split("\n").length} lines`);
	assert.ok(clampedLines.endsWith("… (truncated)"));

	const hugeSingleLine = "x".repeat(600);
	const clampedChars = clampUiPromptText(hugeSingleLine, { maxLines: 6, maxChars: 400 });
	assert.ok(clampedChars.length <= 400, `got ${clampedChars.length} chars`);
	assert.ok(clampedChars.split("\n").length <= 6);
	assert.ok(clampedChars.endsWith("… (truncated)"));
});

test("rpc-supervisor clamps oversized multi-line select and confirm prompts before reaching ctx.ui", async () => {
	const dir = await mkdtemp(path.join(os.tmpdir(), "rpc-ui-clamp-"));
	try {
		const { spawnRpc, spawned } = createFakeRpcSpawner();
		const seenSelectTitles: string[] = [];
		const seenConfirmCalls: Array<{ title: string; message: string }> = [];

		startRpcWorker({
			runId: "run-ui-clamp",
			runDir: dir,
			command: "pi",
			args: ["--mode", "rpc"],
			cwd: dir,
			env: {},
			initialPrompt: "go",
			spawnRpc,
			getCtx: () =>
				({
					hasUI: true,
					ui: {
						select: async (title: string) => {
							seenSelectTitles.push(title);
							return "Allow once";
						},
						confirm: async (title: string, message: string) => {
							seenConfirmCalls.push({ title, message });
							return true;
						},
					},
				}) as never,
		});

		await waitFor(() => spawned.length === 1 && spawned[0]!.child.commands.length >= 2);
		const child = spawned[0]!.child;

		const hugeTitle = Array.from({ length: 20 }, (_, i) => `Title line ${i + 1} ${"a".repeat(30)}`).join("\n");
		const hugeMessage = Array.from({ length: 12 }, (_, i) => `Msg line ${i + 1} ${"b".repeat(30)}`).join("\n");

		child.emitRecord({
			type: "extension_ui_request",
			id: "ui-select-1",
			method: "select",
			title: hugeTitle,
			options: ["Allow once", "Deny"],
		});
		await waitFor(() => seenSelectTitles.length === 1);
		assert.ok(seenSelectTitles[0]!.split("\n").length <= 6);
		assert.ok(seenSelectTitles[0]!.length <= 400);
		assert.ok(seenSelectTitles[0]!.endsWith("… (truncated)"));

		child.emitRecord({
			type: "extension_ui_request",
			id: "ui-confirm-1",
			method: "confirm",
			title: hugeTitle,
			message: hugeMessage,
		});
		await waitFor(() => seenConfirmCalls.length === 1);
		assert.ok(seenConfirmCalls[0]!.title.split("\n").length <= 6);
		assert.ok(seenConfirmCalls[0]!.title.length <= 400);
		assert.ok(seenConfirmCalls[0]!.title.endsWith("… (truncated)"));
		assert.ok(seenConfirmCalls[0]!.message.split("\n").length <= 4);
		assert.ok(seenConfirmCalls[0]!.message.length <= 240);
		assert.ok(seenConfirmCalls[0]!.message.endsWith("… (truncated)"));

		child.emitRecord({ type: "agent_settled", aborted: false });
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("rpc-supervisor sends zero steer commands up to maxTurns and settles cleanly on tool-free final turn", async () => {
	const dir = await mkdtemp(path.join(os.tmpdir(), "rpc-no-steer-"));
	try {
		const { spawnRpc, spawned } = createFakeRpcSpawner();
		let settledPayload: RpcSettledPayload | undefined;
		startRpcWorker({
			runId: "run-no-steer",
			runDir: dir,
			command: "pi",
			args: ["--mode", "rpc"],
			cwd: dir,
			env: {},
			initialPrompt: "go",
			maxTurns: 4,
			spawnRpc,
			onSettled: (payload) => {
				settledPayload = payload;
			},
		});

		await waitFor(() => spawned.length === 1 && spawned[0]!.child.commands.length >= 2);
		const child = spawned[0]!.child;

		// Turn 1 (maxTurns - 3): tool results continue naturally without steer
		child.emitRecord({ type: "turn_start" });
		child.emitRecord({
			type: "turn_end",
			message: { role: "assistant", stopReason: "toolUse", content: [] },
			toolResults: [{ toolCallId: "t1" }],
		});

		// Turn 2
		child.emitRecord({ type: "turn_start" });
		child.emitRecord({
			type: "turn_end",
			message: { role: "assistant", stopReason: "toolUse", content: [] },
			toolResults: [{ toolCallId: "t2" }],
		});

		// Turn 3 (maxTurns - 1): no steer sent
		child.emitRecord({ type: "turn_start" });
		child.emitRecord({
			type: "turn_end",
			message: { role: "assistant", stopReason: "toolUse", content: [] },
			toolResults: [{ toolCallId: "t3" }],
		});

		// Turn 4 (maxTurns): clean tool-free final turn -> no steer, no abort
		child.emitRecord({ type: "turn_start" });
		child.emitRecord({
			type: "message_end",
			message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "final report" }] },
		});
		child.emitRecord({
			type: "turn_end",
			message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "final report" }] },
			toolResults: [],
		});
		child.emitRecord({ type: "agent_settled", aborted: false });
		await waitFor(() => settledPayload !== undefined);

		assert.equal(child.commands.filter((c) => c.type === "steer").length, 0);
		assert.equal(child.commands.filter((c) => c.type === "abort").length, 0);
		assert.equal(settledPayload?.status, "completed");
		assert.equal(settledPayload?.output, "final report");
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("rpc-supervisor aborts on hard ceiling turns > maxTurns and on turn_end with stopReason toolUse at maxTurns", async () => {
	const dir1 = await mkdtemp(path.join(os.tmpdir(), "rpc-hard-ceiling-1-"));
	const dir2 = await mkdtemp(path.join(os.tmpdir(), "rpc-hard-ceiling-2-"));
	try {
		// Case 1: turns > maxTurns on turn_start triggers abort
		{
			const { spawnRpc, spawned } = createFakeRpcSpawner();
			let settledPayload: RpcSettledPayload | undefined;
			startRpcWorker({
				runId: "run-hard-1",
				runDir: dir1,
				command: "pi",
				args: ["--mode", "rpc"],
				cwd: dir1,
				env: {},
				initialPrompt: "go",
				maxTurns: 2,
				spawnRpc,
				onSettled: (payload) => {
					settledPayload = payload;
				},
			});
			await waitFor(() => spawned.length === 1 && spawned[0]!.child.commands.length >= 2);
			const child = spawned[0]!.child;

			child.emitRecord({ type: "turn_start" });
			child.emitRecord({ type: "turn_end", toolResults: [] });
			child.emitRecord({ type: "turn_start" });
			child.emitRecord({ type: "turn_end", toolResults: [] });
			assert.equal(child.commands.filter((c) => c.type === "abort").length, 0);

			child.emitRecord({ type: "turn_start" }); // turn 3 > maxTurns 2
			await waitFor(() => child.commands.filter((c) => c.type === "abort").length === 1);
			child.emitRecord({ type: "agent_settled", aborted: true });
			await waitFor(() => settledPayload !== undefined);
			assert.equal(child.commands.filter((c) => c.type === "steer").length, 0);
			assert.equal(settledPayload?.status, "failed");
			assert.match(settledPayload?.error ?? "", /maxTurns ceiling \(2 turns\)/);
		}

		// Case 2: turn_end at maxTurns with stopReason === "toolUse" (even with empty toolResults) triggers abort
		{
			const { spawnRpc, spawned } = createFakeRpcSpawner();
			let settledPayload: RpcSettledPayload | undefined;
			startRpcWorker({
				runId: "run-hard-2",
				runDir: dir2,
				command: "pi",
				args: ["--mode", "rpc"],
				cwd: dir2,
				env: {},
				initialPrompt: "go",
				maxTurns: 2,
				spawnRpc,
				onSettled: (payload) => {
					settledPayload = payload;
				},
			});
			await waitFor(() => spawned.length === 1 && spawned[0]!.child.commands.length >= 2);
			const child = spawned[0]!.child;

			child.emitRecord({ type: "turn_start" });
			child.emitRecord({ type: "turn_end", toolResults: [] });
			child.emitRecord({ type: "turn_start" });
			child.emitRecord({
				type: "turn_end",
				message: { role: "assistant", stopReason: "toolUse", content: [] },
				toolResults: [],
			});

			await waitFor(() => child.commands.filter((c) => c.type === "abort").length === 1);
			child.emitRecord({ type: "agent_settled", aborted: true });
			await waitFor(() => settledPayload !== undefined);
			assert.equal(child.commands.filter((c) => c.type === "steer").length, 0);
			assert.equal(settledPayload?.status, "failed");
			assert.match(settledPayload?.error ?? "", /maxTurns ceiling \(2 turns\)/);
		}
	} finally {
		await rm(dir1, { recursive: true, force: true });
		await rm(dir2, { recursive: true, force: true });
	}
});

const DETACHED_FIXTURE = `
const fs = require("node:fs");
const { spawn } = require("node:child_process");

const mode = process.env.FIXTURE_MODE || "stay";
const grandchildPidFile = process.env.GRANDCHILD_PID_FILE;
const workerPidFile = process.env.WORKER_PID_FILE;

fs.writeFileSync(workerPidFile, String(process.pid));

const grandchild = spawn(
  process.execPath,
  ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);"],
  { stdio: "ignore" },
);
grandchild.unref();
fs.writeFileSync(grandchildPidFile, String(grandchild.pid));

function emit(record) {
  process.stdout.write(JSON.stringify(record) + "\\n");
}
function respond(id, command, success) {
  const data = command === "prompt" ? { disposition: "started" } : {};
  emit({ id, type: "response", command, success, data });
}

if (mode === "abort-ignore" || mode === "max-turns-ignore") {
  process.on("SIGTERM", () => {});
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
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      continue;
    }
    const id = typeof msg.id === "string" ? msg.id : "";
    if (msg.type === "abort" && (mode === "abort-ignore" || mode === "max-turns-ignore")) {
      continue;
    }
    if (
      msg.type === "get_state" ||
      msg.type === "prompt" ||
      msg.type === "clear_queue" ||
      msg.type === "abort"
    ) {
      respond(id, msg.type, !(msg.type === "abort" && mode === "abort-reject"));
      if (msg.type === "abort" && mode === "abort-ok") {
        emit({ type: "agent_settled", aborted: true });
      }
    }
  }
});
process.stdin.resume();

if (mode === "max-turns-ignore") {
  emit({ type: "turn_start" });
  emit({
    type: "turn_end",
    toolResults: [{ toolCallId: "t1" }],
    message: { role: "assistant", stopReason: "toolUse", content: [] },
  });
  emit({ type: "turn_start" });
}

if (mode === "exit") {
  setTimeout(() => process.exit(0), 250);
}
`;

type DetachedMode = "stay" | "abort-ok" | "abort-ignore" | "abort-reject" | "max-turns-ignore" | "exit";

function isPidAlive(pid: number | undefined): boolean {
	if (pid === undefined || !Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		return (err as NodeJS.ErrnoException).code !== "ESRCH";
	}
}

function pgrpOf(pid: number): number | undefined {
	try {
		const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
		const end = stat.lastIndexOf(")");
		if (end < 0) return undefined;
		const pgrp = Number(stat.slice(end + 2).trim().split(/\s+/)[2]);
		return Number.isInteger(pgrp) && pgrp > 0 ? pgrp : undefined;
	} catch {
		return undefined;
	}
}

async function readPidFile(file: string): Promise<number | undefined> {
	try {
		const parsed = Number.parseInt((await readFile(file, "utf8")).trim(), 10);
		return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
	} catch {
		return undefined;
	}
}

function killPid(pid: number | undefined, group = false): void {
	if (pid === undefined || !Number.isInteger(pid) || pid <= 1) return;
	try {
		process.kill(group ? -pid : pid, "SIGKILL");
	} catch {
		// already gone, or not a group we still own
	}
}

/**
 * Real non-Windows defaultSpawnRpc fixture. The worker is the process-group
 * leader and forks a sleeper grandchild that stays in that group. An unrelated
 * sleeper is spawned by the test, outside that group. A fake spawnRpc does not
 * cover these cases.
 */
async function withDetachedDescendants(
	mode: DetachedMode,
	fn: (ctx: {
		dir: string;
		workerPid: number;
		grandchildPid: number;
		unrelatedPid: number;
		handle: ReturnType<typeof startRpcWorker>;
	}) => Promise<void>,
): Promise<void> {
	if (process.platform === "win32") return;
	const dir = await mkdtemp(path.join(os.tmpdir(), "rpc-descendants-"));
	const fixturePath = path.join(dir, "fixture.cjs");
	const grandchildPidFile = path.join(dir, "grandchild.pid");
	const workerPidFile = path.join(dir, "worker.pid");
	let unrelated: ChildProcess | undefined;
	let workerPid: number | undefined;
	let grandchildPid: number | undefined;
	try {
		await writeFile(fixturePath, DETACHED_FIXTURE, "utf8");
		unrelated = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);"], {
			stdio: "ignore",
		});
		const unrelatedPid = unrelated.pid;
		assert.ok(unrelatedPid && unrelatedPid > 1, "expected the test-spawned unrelated sleeper pid");
		const handle = startRpcWorker({
			runId: `run-descendants-${mode}`,
			runDir: dir,
			command: process.execPath,
			args: [fixturePath],
			cwd: dir,
			env: {
				...process.env,
				FIXTURE_MODE: mode,
				GRANDCHILD_PID_FILE: grandchildPidFile,
				WORKER_PID_FILE: workerPidFile,
			},
			initialPrompt: "go",
			maxTurns: mode === "max-turns-ignore" ? 1 : undefined,
			terminateGraceMs: 100,
			onSettled: (payload) => {
				settled = payload;
			},
			onUnexpectedExit: () => {
				unexpectedExit = true;
			},
		});
		let settled: RpcSettledPayload | undefined;
		let unexpectedExit = false;
		void settled;
		void unexpectedExit;
		await waitFor(async () => {
			workerPid = await readPidFile(workerPidFile);
			grandchildPid = await readPidFile(grandchildPidFile);
			if (!workerPid || !grandchildPid) return false;
			return (
				isPidAlive(workerPid) &&
				isPidAlive(grandchildPid) &&
				isPidAlive(unrelatedPid) &&
				pgrpOf(grandchildPid) === workerPid &&
				pgrpOf(unrelatedPid) !== workerPid
			);
		}, 5_000);
		assert.equal(pgrpOf(grandchildPid!), workerPid, "grandchild must remain in the worker process group");
		assert.notEqual(pgrpOf(unrelatedPid), workerPid, "unrelated sleeper must be outside the worker process group");
		await fn({ dir, workerPid: workerPid!, grandchildPid: grandchildPid!, unrelatedPid, handle });
	} finally {
		workerPid ??= await readPidFile(workerPidFile);
		grandchildPid ??= await readPidFile(grandchildPidFile);
		killPid(grandchildPid);
		killPid(workerPid);
		killPid(workerPid, true);
		killPid(unrelated?.pid);
		unrelated?.unref();
		await rm(dir, { recursive: true, force: true });
	}
}

test("owned descendants: cancel reaps the grandchild and leaves an unrelated sleeper", async (t) => {
	if (process.platform === "win32") {
		t.skip("POSIX process group termination test");
		return;
	}
	await withDetachedDescendants("stay", async ({ workerPid, grandchildPid, unrelatedPid, handle }) => {
		await handle.cancel();
		await waitFor(() => !isPidAlive(workerPid) && !isPidAlive(grandchildPid), 5_000);
		assert.equal(isPidAlive(grandchildPid), false, "cancel() left the owned grandchild alive");
		assert.equal(isPidAlive(unrelatedPid), true, "cancel() signaled an unrelated sleeper this test spawned");
	});
});

test("owned descendants: interrupt after a successful abort reaps the grandchild and leaves the worker", async (t) => {
	if (process.platform === "win32") {
		t.skip("POSIX process group termination test");
		return;
	}
	await withDetachedDescendants("abort-ok", async ({ workerPid, grandchildPid, unrelatedPid, handle }) => {
		await handle.interrupt();
		await waitFor(() => !isPidAlive(grandchildPid), 5_000);
		assert.equal(
			isPidAlive(workerPid),
			true,
			"interrupt() killed the worker after abort succeeded; the worker must stay alive",
		);
		assert.equal(
			isPidAlive(grandchildPid),
			false,
			"interrupt() only sent abort, so the owned grandchild is still alive after the grace",
		);
		assert.equal(isPidAlive(unrelatedPid), true, "interrupt() signaled an unrelated sleeper this test spawned");
	});
});

test("owned descendants: interrupt whose abort is rejected reaps the grandchild and leaves the worker", async (t) => {
	if (process.platform === "win32") {
		t.skip("POSIX process group termination test");
		return;
	}
	await withDetachedDescendants("abort-reject", async ({ workerPid, grandchildPid, unrelatedPid, handle }) => {
		await handle.interrupt();
		await waitFor(() => !isPidAlive(grandchildPid), 5_000);
		assert.equal(
			isPidAlive(workerPid),
			true,
			"interrupt() killed the worker after a rejected abort; the worker must stay alive",
		);
		assert.equal(isPidAlive(grandchildPid), false, "rejected abort left the owned grandchild alive");
		assert.equal(isPidAlive(unrelatedPid), true, "rejected-abort interrupt signaled an unrelated sleeper");
	});
});

test("owned descendants: interrupt whose abort does not settle terminates the worker", async (t) => {
	if (process.platform === "win32") {
		t.skip("POSIX process group termination test");
		return;
	}
	await withDetachedDescendants("abort-ignore", async ({ workerPid, grandchildPid, unrelatedPid, handle }) => {
		const pending = handle.interrupt().catch(() => undefined);
		const deadline = Date.now() + 4_000;
		while (Date.now() < deadline && isPidAlive(workerPid)) {
			await new Promise((resolve) => setTimeout(resolve, 25));
		}
		assert.equal(
			isPidAlive(workerPid),
			false,
			"interrupt() whose abort did not settle within the grace left the worker alive",
		);
		await waitFor(() => !isPidAlive(grandchildPid), 5_000);
		assert.equal(isPidAlive(grandchildPid), false, "escalated interrupt left the owned grandchild alive");
		assert.equal(isPidAlive(unrelatedPid), true, "escalated interrupt signaled an unrelated sleeper");
		await pending;
	});
});

test("owned descendants: max-turns abort ignore reaps worker and grandchild and settles maxTurnsExceeded", async (t) => {
	if (process.platform === "win32") {
		t.skip("POSIX process group termination test");
		return;
	}
	const dir = await mkdtemp(path.join(os.tmpdir(), "rpc-max-turns-descendants-"));
	const fixturePath = path.join(dir, "fixture.cjs");
	const grandchildPidFile = path.join(dir, "grandchild.pid");
	const workerPidFile = path.join(dir, "worker.pid");
	let unrelated: ChildProcess | undefined;
	let workerPid: number | undefined;
	let grandchildPid: number | undefined;
	let settled: RpcSettledPayload | undefined;
	try {
		await writeFile(fixturePath, DETACHED_FIXTURE, "utf8");
		unrelated = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);"], {
			stdio: "ignore",
		});
		const unrelatedPid = unrelated.pid;
		assert.ok(unrelatedPid && unrelatedPid > 1, "expected the test-spawned unrelated sleeper pid");
		startRpcWorker({
			runId: "run-max-turns-descendants",
			runDir: dir,
			command: process.execPath,
			args: [fixturePath],
			cwd: dir,
			env: {
				...process.env,
				FIXTURE_MODE: "max-turns-ignore",
				GRANDCHILD_PID_FILE: grandchildPidFile,
				WORKER_PID_FILE: workerPidFile,
			},
			initialPrompt: "go",
			maxTurns: 1,
			terminateGraceMs: 100,
			onSettled: (payload) => {
				settled = payload;
			},
		});
		await waitFor(async () => {
			workerPid = await readPidFile(workerPidFile);
			grandchildPid = await readPidFile(grandchildPidFile);
			if (!workerPid || !grandchildPid) return false;
			return isPidAlive(workerPid) && isPidAlive(grandchildPid) && pgrpOf(grandchildPid) === workerPid;
		}, 5_000);
		assert.notEqual(pgrpOf(unrelatedPid), workerPid, "unrelated sleeper must be outside the worker process group");
		await waitFor(
			() => settled !== undefined && !isPidAlive(workerPid) && !isPidAlive(grandchildPid),
			5_000,
		);
		assert.equal(settled?.status, "failed");
		assert.equal(
			settled?.failure?.maxTurnsExceeded,
			true,
			"max-turns path only sent abort and did not settle with maxTurnsExceeded",
		);
		assert.match(settled?.error ?? "", /maxTurns ceiling/);
		assert.equal(isPidAlive(workerPid), false, "max-turns child that ignored abort is still alive after the grace");
		assert.equal(
			isPidAlive(grandchildPid),
			false,
			"max-turns path only sent abort, so the owned grandchild is still alive after the grace",
		);
		assert.equal(isPidAlive(unrelatedPid), true, "max-turns escalation signaled an unrelated sleeper");
	} finally {
		workerPid ??= await readPidFile(workerPidFile);
		grandchildPid ??= await readPidFile(grandchildPidFile);
		killPid(grandchildPid);
		killPid(workerPid);
		killPid(workerPid, true);
		killPid(unrelated?.pid);
		unrelated?.unref();
		await rm(dir, { recursive: true, force: true });
	}
});

test("owned descendants: child exit reaps the grandchild and leaves an unrelated sleeper", async (t) => {
	if (process.platform === "win32") {
		t.skip("POSIX process group termination test");
		return;
	}
	await withDetachedDescendants("exit", async ({ workerPid, grandchildPid, unrelatedPid, handle }) => {
		await waitFor(() => !handle.alive && !isPidAlive(workerPid) && !isPidAlive(grandchildPid), 5_000);
		assert.equal(isPidAlive(grandchildPid), false, "child exit left the owned grandchild alive");
		assert.equal(isPidAlive(unrelatedPid), true, "child-exit cleanup signaled an unrelated sleeper");
	});
});
