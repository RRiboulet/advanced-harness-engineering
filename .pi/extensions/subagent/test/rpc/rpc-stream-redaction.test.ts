import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";

import { TranscriptAccumulator, runAttachSubagentCli } from "../../attach-cli.ts";
import { startRpcWorker, type RpcSettledPayload, type RpcStreamEvent } from "../../rpc-supervisor.ts";
import { waitFor } from "../helpers.ts";
import { createFakeRpcSpawner } from "../support/rpc-harness.ts";

const SESSION_ID = "11111111-2222-4333-8444-555555555555";

test("rpc-supervisor keeps fragmented streaming secrets out of stream.jsonl, callbacks, and settled output", async () => {
	const dir = await mkdtemp(path.join(os.tmpdir(), "rpc-stream-redaction-"));
	try {
		const { spawnRpc, spawned } = createFakeRpcSpawner();
		const events: RpcStreamEvent[] = [];
		let settled: RpcSettledPayload | undefined;
		startRpcWorker({
			runId: "run-stream-redaction",
			runDir: dir,
			command: "pi",
			args: ["--mode", "rpc"],
			cwd: dir,
			env: {},
			initialPrompt: "go",
			spawnRpc,
			onStreamEvent: (event) => events.push(event),
			onSettled: (payload) => {
				settled = payload;
			},
		});
		await waitFor(() => spawned.length === 1 && spawned[0]!.child.commands.length >= 2);
		const child = spawned[0]!.child;

		// Typeless records are invalid envelopes and must not advance the sequence.
		child.emitRecord({ seq: 99, ts: 1 });
		child.emitRecord({ seq: 10, ts: 2, type: "agent_start" });
		child.emitRecord({ seq: 11, ts: 3, type: "turn_start" });
		child.emitRecord({
			seq: 12,
			ts: 4,
			type: "message_update",
			assistantMessageEvent: { type: "text_delta", delta: "password: hun" },
		});
		child.emitRecord({
			seq: 13,
			ts: 5,
			type: "message_update",
			assistantMessageEvent: { type: "text_delta", delta: "ter2" },
		});
		child.emitRecord({
			seq: 14,
			ts: 6,
			type: "message_update",
			assistantMessageEvent: { type: "thinking_delta", delta: "api_key: super" },
		});
		child.emitRecord({
			seq: 15,
			ts: 7,
			type: "message_update",
			assistantMessageEvent: { type: "thinking_delta", delta: "secret" },
		});
		child.emitRecord({
			seq: 16,
			ts: 8,
			type: "message_end",
			message: {
				role: "assistant",
				content: [
					{ type: "thinking", thinking: "api_key: supersecret" },
					{ type: "text", text: "password: hunter2" },
				],
			},
		});
		child.emitRecord({ seq: 17, ts: 9, type: "agent_settled", aborted: false });

		await waitFor(() => settled !== undefined);

		const streamRaw = await readFile(path.join(dir, "stream.jsonl"), "utf8");
		for (const secret of ["hunter2", "supersecret", "password: hun", "api_key: super"]) {
			assert.ok(!streamRaw.includes(secret), `stream.jsonl leaked ${secret}`);
		}
		assert.match(streamRaw, /\[redacted\]/);

		const records = streamRaw
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as Record<string, unknown>);
		assert.ok(records.every((record) => typeof record.type === "string" && record.type.length > 0));
		assert.deepEqual(
			records.map((record) => record.seq),
			records.map((_, index) => index + 1),
			"supervisor owns a contiguous sequence for valid envelopes only",
		);
		assert.ok(records.every((record) => typeof record.ts === "number" && record.ts > 1000), "supervisor owns ts");
		assert.ok(!records.some((record) => record.seq === 99 || record.seq === 11));

		const callbackJson = JSON.stringify(events);
		for (const secret of ["hunter2", "supersecret", "password: hun", "api_key: super"]) {
			assert.ok(!callbackJson.includes(secret), `onStreamEvent leaked ${secret}`);
		}
		for (const event of events) {
			assert.equal(event.ts, event.record.ts);
			assert.equal(event.seq, event.record.seq);
		}

		assert.equal(settled?.status, "completed");
		assert.ok(!settled?.output.includes("hunter2"), "settled output must be redacted");
		assert.match(settled?.output ?? "", /password: \[redacted\]/);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("rpc-supervisor redacts settled error and output fallbacks", async () => {
	const dir = await mkdtemp(path.join(os.tmpdir(), "rpc-stream-error-redaction-"));
	try {
		const { spawnRpc, spawned } = createFakeRpcSpawner();
		let settled: RpcSettledPayload | undefined;
		startRpcWorker({
			runId: "run-stream-error-redaction",
			runDir: dir,
			command: "pi",
			args: ["--mode", "rpc"],
			cwd: dir,
			env: {},
			initialPrompt: "go",
			spawnRpc,
			onSettled: (payload) => {
				settled = payload;
			},
		});
		await waitFor(() => spawned.length === 1 && spawned[0]!.child.commands.length >= 2);
		const child = spawned[0]!.child;
		child.emitRecord({
			type: "message_end",
			message: {
				role: "assistant",
				stopReason: "error",
				errorMessage: "secret: errsecret",
				content: [{ type: "text", text: "api_key: outersecret" }],
			},
		});
		child.emitRecord({ type: "agent_settled", aborted: false });
		await waitFor(() => settled !== undefined);
		assert.equal(settled?.status, "failed");
		assert.ok(!settled?.output.includes("outersecret"));
		assert.ok(!String(settled?.error ?? "").includes("errsecret"));
		assert.match(settled?.output ?? "", /\[redacted\]/);
		assert.match(String(settled?.error ?? ""), /\[redacted\]/);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("TranscriptAccumulator rejects typeless envelopes before advancing seq and redacts fragmented deltas", () => {
	const acc = new TranscriptAccumulator();
	assert.equal(acc.applyRecord({ seq: 1 }), false);
	assert.equal(acc.applyRecord({ seq: 1, type: "agent_start" }), true);
	assert.equal(acc.applyRecord({ seq: 1, type: "agent_start" }), false);

	assert.equal(
		acc.applyRecord({
			seq: 2,
			type: "message_update",
			assistantMessageEvent: { type: "text_delta", delta: "password: hun" },
		}),
		true,
	);
	assert.equal(
		acc.applyRecord({
			seq: 3,
			type: "message_update",
			assistantMessageEvent: { type: "text_delta", delta: "ter2" },
		}),
		true,
	);
	assert.equal(
		acc.applyRecord({
			seq: 4,
			type: "message_update",
			assistantMessageEvent: { type: "thinking_delta", delta: "api_key: super" },
		}),
		true,
	);
	assert.equal(
		acc.applyRecord({
			seq: 5,
			type: "message_update",
			assistantMessageEvent: { type: "thinking_delta", delta: "secret" },
		}),
		true,
	);

	const flat = acc.getFlatLines().join("\n");
	assert.ok(!flat.includes("hunter2"), "replayed text deltas must not reconstruct the secret");
	assert.ok(!flat.includes("supersecret"), "replayed thinking deltas must not reconstruct the secret");
	assert.match(flat, /password: \[redacted\]/);
	assert.match(flat, /\[thought\] api_key: \[redacted\]/);

	const tokenAcc = new TranscriptAccumulator();
	tokenAcc.applyRecord({
		type: "message_update",
		assistantMessageEvent: { type: "text_delta", delta: "token sk-proj-AbCdEf" },
	});
	tokenAcc.applyRecord({
		type: "message_update",
		assistantMessageEvent: { type: "text_delta", delta: "GhIjKlMnOpQrStUvWx" },
	});
	assert.ok(!tokenAcc.getFlatLines().join("\n").includes("sk-proj-"));
});

test("attach CLI legacy replay and session/output/error fallbacks are sanitized", async () => {
	const agentDir = await mkdtemp(path.join(os.tmpdir(), "attach-redaction-"));
	try {
		const sessionDir = path.join(agentDir, "subagents", SESSION_ID);
		await mkdir(sessionDir, { recursive: true });

		// Legacy stream with fragmented deltas plus a complete message.
		const legacyId = "aaaaaaaa-1111-4111-8111-111111111111";
		const legacyDir = path.join(sessionDir, legacyId);
		await mkdir(legacyDir, { recursive: true });
		await writeFile(
			path.join(legacyDir, "stream.jsonl"),
			[
				{ seq: 1, type: "turn_start" },
				{
					seq: 2,
					type: "message_update",
					assistantMessageEvent: { type: "text_delta", delta: "password: hun" },
				},
				{
					seq: 3,
					type: "message_update",
					assistantMessageEvent: { type: "text_delta", delta: "ter2" },
				},
				{
					seq: 4,
					type: "message_update",
					assistantMessageEvent: { type: "thinking_delta", delta: "api_key: super" },
				},
				{
					seq: 5,
					type: "message_update",
					assistantMessageEvent: { type: "thinking_delta", delta: "secret" },
				},
				{
					seq: 6,
					type: "message_end",
					message: {
						role: "assistant",
						content: [
							{ type: "thinking", thinking: "api_key: supersecret" },
							{ type: "text", text: "password: hunter2" },
						],
					},
				},
				{ seq: 7, type: "agent_settled", aborted: false },
			]
				.map((record) => JSON.stringify(record))
				.join("\n") + "\n",
			"utf8",
		);

		// Session fallback without stream.jsonl.
		const sessionFallbackId = "bbbbbbbb-2222-4222-8222-222222222222";
		const sessionFallbackDir = path.join(sessionDir, sessionFallbackId);
		await mkdir(sessionFallbackDir, { recursive: true });
		const childSessionFile = path.join(sessionFallbackDir, "child-session.jsonl");
		await writeFile(
			childSessionFile,
			JSON.stringify({
				type: "message",
				message: { role: "assistant", content: [{ type: "text", text: "password: sessionsecret" }] },
			}) + "\n",
			"utf8",
		);

		// Output/error fallback without stream.jsonl or session file.
		const outputFallbackId = "cccccccc-3333-4333-8333-333333333333";
		const outputFallbackDir = path.join(sessionDir, outputFallbackId);
		await mkdir(outputFallbackDir, { recursive: true });

		await writeFile(
			path.join(sessionDir, "runs.json"),
			JSON.stringify([
				{
					id: legacyId,
					status: "completed",
					role: "coder",
					task: "Legacy stream task",
					runDir: legacyDir,
					createdAt: 1000,
					startedAt: 1000,
					finishedAt: 2000,
				},
				{
					id: sessionFallbackId,
					status: "completed",
					role: "coder",
					task: "Session fallback task",
					runDir: sessionFallbackDir,
					sessionFile: childSessionFile,
					createdAt: 1000,
					startedAt: 1000,
					finishedAt: 2000,
				},
				{
					id: outputFallbackId,
					status: "failed",
					role: "coder",
					task: "Output fallback task",
					runDir: outputFallbackDir,
					output: "api_key: fallbacksecret",
					error: "secret: errorsecret",
					createdAt: 1000,
					startedAt: 1000,
					finishedAt: 2000,
				},
			]),
			"utf8",
		);

		const attach = async (runId: string) => {
			const out: string[] = [];
			const code = await runAttachSubagentCli(runId, {
				agentDir,
				stdout: (chunk) => out.push(chunk),
				stderr: () => undefined,
			});
			assert.equal(code, 0);
			return out.join("");
		};

		const legacyOut = await attach(legacyId);
		assert.ok(!legacyOut.includes("hunter2"));
		assert.ok(!legacyOut.includes("supersecret"));
		assert.match(legacyOut, /password: \[redacted\]/);
		assert.match(legacyOut, /api_key: \[redacted\]/);

		const sessionOut = await attach(sessionFallbackId);
		assert.ok(!sessionOut.includes("sessionsecret"));
		assert.match(sessionOut, /password: \[redacted\]/);

		const fallbackOut = await attach(outputFallbackId);
		assert.ok(!fallbackOut.includes("fallbacksecret"));
		assert.ok(!fallbackOut.includes("errorsecret"));
		assert.match(fallbackOut, /api_key: \[redacted\]/);
		assert.match(fallbackOut, /secret: \[redacted\]/);
	} finally {
		await rm(agentDir, { recursive: true, force: true });
	}
});
