import assert from "node:assert/strict";
import { execFile as execFileCb } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import { createChildActivityTracker, startRpcWorker, type RpcSettledPayload } from "../../rpc-supervisor.ts";
import { createFakeRpcSpawner } from "../support/rpc-harness.ts";
import { waitFor, withTempAgentDir } from "../helpers.ts";
import { createHarness, type RunRecord } from "../support/lifecycle-harness.ts";

const execFile = promisify(execFileCb);

async function git(cwd: string, ...args: string[]): Promise<string> {
	const { stdout } = await execFile("git", args, { cwd });
	return stdout;
}

async function runFakeWorker(input: {
	role?: string;
	cwd: string;
	onReady: (child: ReturnType<typeof createFakeRpcSpawner>["spawned"][number]["child"]) => Promise<void> | void;
}): Promise<RpcSettledPayload | undefined> {
	const runDir = await mkdtemp(path.join(os.tmpdir(), "activity-attribution-run-"));
	try {
		const { spawnRpc, spawned } = createFakeRpcSpawner();
		let settled: RpcSettledPayload | undefined;
		startRpcWorker({
			runId: "run-activity-attribution",
			runDir,
			command: "pi",
			args: ["--mode", "rpc"],
			cwd: input.cwd,
			env: input.role ? { PI_SUBAGENT_ROLE: input.role } : {},
			...(input.role ? { role: input.role } : {}),
			initialPrompt: "work",
			spawnRpc,
			onSettled: (payload) => {
				settled = payload;
			},
		});
		await waitFor(() => spawned.length === 1 && spawned[0]!.child.commands.length >= 2);
		const child = spawned[0]!.child;
		await input.onReady(child);
		child.emitRecord({
			type: "agent_end",
			messages: [{ role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "stop" }],
		});
		child.emitRecord({ type: "agent_settled", aborted: false });
		await waitFor(() => settled !== undefined);
		return settled;
	} finally {
		await rm(runDir, { recursive: true, force: true });
	}
}

function toolPair(child: ReturnType<typeof createFakeRpcSpawner>["spawned"][number]["child"], id: string, name: string, args: Record<string, unknown>, result?: Record<string, unknown>) {
	child.emitRecord({ type: "tool_execution_start", toolCallId: id, toolName: name, args });
	child.emitRecord({ type: "tool_execution_end", toolCallId: id, toolName: name, isError: false, ...(result ?? {}) });
}

test("activity tracker ignores edit text read from a transcript or another session", () => {
	const tracker = createChildActivityTracker(() => 1000);
	// Only the worker's own edit/write events count; result text is never parsed
	// as an edit tool invocation.
	tracker.onStart({
		toolCallId: "read-1",
		toolName: "read",
		args: { path: "/tmp/other-worker-session.jsonl" },
	});
	tracker.onEnd({
		toolCallId: "read-1",
		toolName: "read",
		isError: false,
		result: {
			content: [
				{
					type: "text",
					text: '{"toolName":"edit","args":{"path":"docs/specs/tickets/ticket.md","oldText":"a","newText":"b"}}',
				},
			],
		},
	});
	assert.equal(tracker.getSummary(), undefined, "reading historical tool records must not create edits");

	tracker.onStart({ toolCallId: "edit-1", toolName: "edit", args: { path: "own.ts", oldText: "a", newText: "b\nc" } });
	tracker.onEnd({ toolCallId: "edit-1", toolName: "edit", isError: false });
	assert.deepEqual(tracker.getSummary()?.editedFiles.map((file) => file.path), ["own.ts"]);
});

test("read-only worker summary does not claim a concurrent ticket edit or transcript edit text", async () => {
	const repo = await mkdtemp(path.join(os.tmpdir(), "activity-attribution-readonly-"));
	try {
		const ticket = path.join(repo, "ticket.md");
		await writeFile(ticket, "status: ready\n", "utf8");
		const payload = await runFakeWorker({
			role: "explore",
			cwd: repo,
			onReady: async (child) => {
				toolPair(child, "read-1", "read", { path: ticket }, {
					content: [{ type: "text", text: "toolName: edit\npath: ticket.md\nnewText: status: done" }],
				});
				// Another session edits the shared ticket while this read-only worker runs.
				await writeFile(ticket, "status: done\n", "utf8");
			},
		});
		assert.deepEqual(
			payload?.activitySummary?.editedFiles ?? [],
			[],
			"concurrent shared change must stay unattributed",
		);
	} finally {
		await rm(repo, { recursive: true, force: true });
	}
});

test("coder summary keeps worker-specific edits and leaves concurrent working-tree changes unattributed", async () => {
	const repo = await mkdtemp(path.join(os.tmpdir(), "activity-attribution-coder-"));
	try {
		const own = path.join(repo, "own.ts");
		const other = path.join(repo, "ticket.md");
		await writeFile(own, "a\n", "utf8");
		await writeFile(other, "ready\n", "utf8");
		const payload = await runFakeWorker({
			role: "coder",
			cwd: repo,
			onReady: async (child) => {
				await writeFile(own, "b\nc\n", "utf8");
				toolPair(child, "edit-1", "edit", { path: own, oldText: "a", newText: "b\nc" });
				// Concurrent change by another worker; this coder only read afterward.
				await writeFile(other, "done\n", "utf8");
				toolPair(child, "read-1", "read", { path: other }, {
					content: [{ type: "text", text: "edit text from another session: ticket.md" }],
				});
			},
		});
		const edited = payload?.activitySummary?.editedFiles ?? [];
		assert.deepEqual(edited.map((entry) => entry.path), [own]);
	} finally {
		await rm(repo, { recursive: true, force: true });
	}
});

test("interleaved workers attribute live snapshots and final summaries only to their own events", async () => {
	const repo = await mkdtemp(path.join(os.tmpdir(), "activity-attribution-interleaved-"));
	const runDirs: string[] = [];
	try {
		const ticket = path.join(repo, "ticket.md");
		await writeFile(ticket, "status: ready\n", "utf8");

		const startWorker = async (role: string) => {
			const runDir = await mkdtemp(path.join(os.tmpdir(), `activity-attribution-${role}-`));
			runDirs.push(runDir);
			const { spawnRpc, spawned } = createFakeRpcSpawner();
			let settled: RpcSettledPayload | undefined;
			let latestSummary = "unset";
			startRpcWorker({
				runId: `run-${role}`,
				runDir,
				command: "pi",
				args: ["--mode", "rpc"],
				cwd: repo,
				env: { PI_SUBAGENT_ROLE: role },
				role,
				initialPrompt: "work",
				spawnRpc,
				onSnapshot: (snap) => {
					latestSummary = JSON.stringify(
						(snap.activitySummary?.editedFiles ?? []).map((entry) => entry.path),
					);
				},
				onSettled: (payload) => {
					settled = payload;
				},
			});
			await waitFor(() => spawned.length === 1 && spawned[0]!.child.commands.length >= 2);
			return {
				child: spawned[0]!.child,
				getSettled: () => settled,
				getLatestSummary: () => latestSummary,
			};
		};

		const reader = await startWorker("explore");
		const editor = await startWorker("coder");

		// Reader reads the ticket and sees edit-shaped transcript text; the shared
		// file then changes because the other worker edits it.
		toolPair(reader.child, "read-1", "read", { path: ticket }, {
			content: [{ type: "text", text: "toolName: edit\npath: ticket.md" }],
		});
		await writeFile(ticket, "status: done\n", "utf8");
		await waitFor(() => reader.getLatestSummary() === "[]");

		// Editor records its own edit event for the ticket.
		toolPair(editor.child, "edit-1", "edit", { path: "ticket.md", oldText: "status: ready", newText: "status: done" });
		await waitFor(() => editor.getLatestSummary().includes("ticket.md"));
		// The reader's live activity stays empty after the editor's mutation.
		await new Promise((resolve) => setTimeout(resolve, 30));
		assert.equal(reader.getLatestSummary(), "[]", "reader live activity must not adopt another worker's edit");

		for (const worker of [reader, editor]) {
			worker.child.emitRecord({
				type: "agent_end",
				messages: [{ role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "stop" }],
			});
			worker.child.emitRecord({ type: "agent_settled", aborted: false });
		}
		await waitFor(() => reader.getSettled() !== undefined && editor.getSettled() !== undefined);

		assert.deepEqual(
			(reader.getSettled()?.activitySummary?.editedFiles ?? []).map((entry) => entry.path),
			[],
			"reader final summary must not claim the shared ticket edit",
		);
		assert.deepEqual(
			(editor.getSettled()?.activitySummary?.editedFiles ?? []).map((entry) => entry.path),
			["ticket.md"],
			"editor final summary keeps its own edit event",
		);
		reader.child.exitWith(0);
		editor.child.exitWith(0);
	} finally {
		for (const dir of runDirs) await rm(dir, { recursive: true, force: true });
		await rm(repo, { recursive: true, force: true });
	}
});

test("interleaved coder workers in a real git repo do not attribute a bash read, and restoration stays worker-specific", async () => {
	const repo = await mkdtemp(path.join(os.tmpdir(), "activity-attribution-git-interleaved-"));
	const runDirs: string[] = [];
	try {
		await git(repo, "init");
		await git(repo, "config", "user.email", "test@example.com");
		await git(repo, "config", "user.name", "Test User");
		const ticket = path.join(repo, "ticket.md");
		await writeFile(ticket, "status: ready\n", "utf8");
		await git(repo, "add", "ticket.md");
		await git(repo, "commit", "-m", "add ticket");

		const startWorker = async (role: string) => {
			const runDir = await mkdtemp(path.join(os.tmpdir(), `activity-attribution-git-${role}-`));
			runDirs.push(runDir);
			const { spawnRpc, spawned } = createFakeRpcSpawner();
			let settled: RpcSettledPayload | undefined;
			let latestSummary = "unset";
			startRpcWorker({
				runId: `run-git-${role}`,
				runDir,
				command: "pi",
				args: ["--mode", "rpc"],
				cwd: repo,
				env: { PI_SUBAGENT_ROLE: role },
				role,
				initialPrompt: "work",
				spawnRpc,
				onSnapshot: (snap) => {
					latestSummary = JSON.stringify(
						(snap.activitySummary?.editedFiles ?? []).map((entry) => entry.path),
					);
				},
				onSettled: (payload) => {
					settled = payload;
				},
			});
			await waitFor(() => spawned.length === 1 && spawned[0]!.child.commands.length >= 2);
			return {
				child: spawned[0]!.child,
				getSettled: () => settled,
				getLatestSummary: () => latestSummary,
			};
		};

		const reader = await startWorker("coder");
		const editor = await startWorker("coder");

		// The coder reader inspects the ticket through bash and a transcript that
		// contains edit-shaped text. Neither is a worker-owned mutation.
		toolPair(reader.child, "bash-read", "bash", { command: "cat ticket.md" }, {
			content: [{ type: "text", text: "status: ready" }],
		});
		toolPair(reader.child, "read-transcript", "read", { path: "ticket.md" }, {
			content: [{ type: "text", text: '{"toolName":"edit","args":{"path":"ticket.md","newText":"status: done"}}' }],
		});

		// The other coder edits the shared ticket while the reader is running.
		editor.child.emitRecord({
			type: "tool_execution_start",
			toolCallId: "edit-ticket",
			toolName: "edit",
			args: { path: "ticket.md", oldText: "status: ready", newText: "status: done" },
		});
		await writeFile(ticket, "status: done\n", "utf8");
		editor.child.emitRecord({
			type: "tool_execution_end",
			toolCallId: "edit-ticket",
			toolName: "edit",
			isError: false,
		});
		await waitFor(() => editor.getLatestSummary().includes("ticket.md"));
		assert.equal(reader.getLatestSummary(), "[]", "reader live activity must not adopt another worker's edit");
		assert.notEqual((await git(repo, "status", "--porcelain")).trim(), "", "ticket is dirty before restoration");

		// Settle the reader while the shared git tree still shows the other worker's edit.
		reader.child.emitRecord({
			type: "agent_end",
			messages: [{ role: "assistant", content: [{ type: "text", text: "read complete" }], stopReason: "stop" }],
		});
		reader.child.emitRecord({ type: "agent_settled", aborted: false });
		await waitFor(() => reader.getSettled() !== undefined);
		assert.deepEqual(
			(reader.getSettled()?.activitySummary?.editedFiles ?? []).map((entry) => entry.path),
			[],
			"a coder that only read through bash must not be credited with another worker's git edit",
		);

		// The editor restores the ticket through git and still owns its own edit event.
		editor.child.emitRecord({
			type: "tool_execution_start",
			toolCallId: "restore-ticket",
			toolName: "bash",
			args: { command: "git checkout -- ticket.md" },
		});
		await git(repo, "checkout", "--", "ticket.md");
		editor.child.emitRecord({
			type: "tool_execution_end",
			toolCallId: "restore-ticket",
			toolName: "bash",
			isError: false,
		});
		assert.equal(await readFile(ticket, "utf8"), "status: ready\n");
		assert.equal((await git(repo, "status", "--porcelain")).trim(), "", "restoration returns the repo to HEAD");

		editor.child.emitRecord({
			type: "agent_end",
			messages: [{ role: "assistant", content: [{ type: "text", text: "edit restored" }], stopReason: "stop" }],
		});
		editor.child.emitRecord({ type: "agent_settled", aborted: false });
		await waitFor(() => editor.getSettled() !== undefined);
		assert.deepEqual(
			(editor.getSettled()?.activitySummary?.editedFiles ?? []).map((entry) => entry.path),
			["ticket.md"],
			"the editing worker keeps its own worker-specific event across restoration",
		);
		reader.child.exitWith(0);
		editor.child.exitWith(0);
	} finally {
		for (const dir of runDirs) await rm(dir, { recursive: true, force: true });
		await rm(repo, { recursive: true, force: true });
	}
});

test("restored run state keeps worker-specific activity attribution after reload", async () => {
	const repo = await mkdtemp(path.join(os.tmpdir(), "activity-attribution-restored-"));
	try {
		await git(repo, "init");
		await git(repo, "config", "user.email", "test@example.com");
		await git(repo, "config", "user.name", "Test User");
		const ticket = path.join(repo, "ticket.md");
		await writeFile(ticket, "status: ready\n", "utf8");
		await git(repo, "add", "ticket.md");
		await git(repo, "commit", "-m", "add ticket");

		await withTempAgentDir(async () => {
			const h = await createHarness({ cwd: repo });
			let readerId: string;
			let editorId: string;
			try {
				const reader = (await h.call("subagent", { task: "read ticket", role: "coder" }))
					.details as unknown as RunRecord;
				const editor = (await h.call("subagent", { task: "edit ticket", role: "coder" }))
					.details as unknown as RunRecord;
				readerId = reader.id;
				editorId = editor.id;
				const readerChild = await h.waitForChild(reader.id);
				const editorChild = await h.waitForChild(editor.id);

				readerChild.emitRecord({
					type: "tool_execution_start",
					toolCallId: "bash-read",
					toolName: "bash",
					args: { command: "cat ticket.md" },
				});
				readerChild.emitRecord({
					type: "tool_execution_end",
					toolCallId: "bash-read",
					toolName: "bash",
					isError: false,
				});
				readerChild.emitRecord({
					type: "tool_execution_start",
					toolCallId: "read-transcript",
					toolName: "read",
					args: { path: "ticket.md" },
				});
				readerChild.emitRecord({
					type: "tool_execution_end",
					toolCallId: "read-transcript",
					toolName: "read",
					isError: false,
					result: {
						content: [{ type: "text", text: '{"toolName":"edit","args":{"path":"ticket.md"}}' }],
					},
				});

				editorChild.emitRecord({
					type: "tool_execution_start",
					toolCallId: "edit-ticket",
					toolName: "edit",
					args: { path: "ticket.md", oldText: "status: ready", newText: "status: done" },
				});
				await writeFile(ticket, "status: done\n", "utf8");
				editorChild.emitRecord({
					type: "tool_execution_end",
					toolCallId: "edit-ticket",
					toolName: "edit",
					isError: false,
				});

				// Settle the reader while the shared tree still contains the editor's
				// change, then restore and settle the editor.
				await h.completeRun(reader, { output: "read done" });
				await git(repo, "checkout", "--", "ticket.md");
				await h.completeRun(editor, { output: "edit done" });
				const stored = await h.readRuns();
				const storedReader = stored.find((run) => run.id === readerId);
				const storedEditor = stored.find((run) => run.id === editorId);
				assert.deepEqual(
					(storedReader?.activitySummary?.editedFiles ?? []).map((entry) => entry.path),
					[],
				);
				assert.deepEqual(
					(storedEditor?.activitySummary?.editedFiles ?? []).map((entry) => entry.path),
					["ticket.md"],
				);
			} finally {
				await h.shutdown();
			}

			const restored = await createHarness({ cwd: repo });
			try {
				const runs = await restored.readRuns();
				assert.deepEqual(
					(runs.find((run) => run.id === readerId)?.activitySummary?.editedFiles ?? []).map(
						(entry) => entry.path,
					),
					[],
					"restored reader run must stay unattributed",
				);
				assert.deepEqual(
					(runs.find((run) => run.id === editorId)?.activitySummary?.editedFiles ?? []).map(
						(entry) => entry.path,
					),
					["ticket.md"],
					"restored editor run keeps its worker-specific edit",
				);
			} finally {
				await restored.shutdown();
			}
		});
	} finally {
		await rm(repo, { recursive: true, force: true });
	}
});

test("activity tracker treats quoted and escaped redirection characters as literal search arguments", () => {
	let nowMs = 1000;
	const tracker = createChildActivityTracker(() => (nowMs += 10));
	for (const command of [
		'grep ">" ticket.md',
		"grep '>' ticket.md",
		"grep \\> ticket.md",
		'grep ">>" ticket.md',
		"rg 'a > b' ticket.md",
	]) {
		const id = `quoted-${nowMs}`;
		tracker.onStart({ toolCallId: id, toolName: "bash", args: { command } });
		tracker.onEnd({ toolCallId: id, toolName: "bash", isError: false });
	}
	assert.deepEqual(
		tracker.getMutatingBashPathEvidence(),
		[],
		"quoted/escaped redirection text must not identify a mutation target",
	);

	tracker.onStart({ toolCallId: "real-redirect", toolName: "bash", args: { command: "echo done > ticket.md" } });
	tracker.onEnd({ toolCallId: "real-redirect", toolName: "bash", isError: false });
	assert.deepEqual(
		tracker.getMutatingBashPathEvidence().map((entry) => entry.path),
		["ticket.md"],
		"a real unquoted redirection still targets its destination",
	);
});

test("a coder reader searching for quoted redirection text does not claim another worker's shared git edit", async () => {
	const repo = await mkdtemp(path.join(os.tmpdir(), "activity-attribution-quoted-redirect-"));
	try {
		await git(repo, "init");
		await git(repo, "config", "user.email", "test@example.com");
		await git(repo, "config", "user.name", "Test User");
		const ticket = path.join(repo, "ticket.md");
		await writeFile(ticket, "status: ready\n", "utf8");
		await git(repo, "add", "ticket.md");
		await git(repo, "commit", "-m", "add ticket");

		const payload = await runFakeWorker({
			role: "coder",
			cwd: repo,
			onReady: async (child) => {
				toolPair(child, "grep-quoted", "bash", { command: 'grep ">" ticket.md' }, {
					content: [{ type: "text", text: "" }],
				});
				toolPair(child, "grep-escaped", "bash", { command: "grep \\> ticket.md" }, {
					content: [{ type: "text", text: "" }],
				});
				toolPair(child, "grep-double", "bash", { command: "grep '>>' ticket.md" }, {
					content: [{ type: "text", text: "" }],
				});
				await writeFile(ticket, "status: done\n", "utf8");
			},
		});
		assert.deepEqual(
			(payload?.activitySummary?.editedFiles ?? []).map((entry) => entry.path),
			[],
			"quoted/escaped redirection search text must not attribute another worker's edit",
		);
	} finally {
		await rm(repo, { recursive: true, force: true });
	}
});

test("wave5-05 parent surfaces out-of-scope edits from git status while a shared read-only explorer stays unattributed", async () => {
	const repo = await mkdtemp(path.join(os.tmpdir(), "wave5-05-out-of-scope-"));
	const runDirs: string[] = [];
	try {
		await git(repo, "init");
		await git(repo, "config", "user.email", "test@example.com");
		await git(repo, "config", "user.name", "Test User");
		for (const name of ["owned.ts", "out-of-scope.ts"]) {
			await writeFile(path.join(repo, name), "base\n", "utf8");
		}
		await git(repo, "add", "owned.ts", "out-of-scope.ts");
		await git(repo, "commit", "-m", "base");

		const startWorker = async (role: string) => {
			const runDir = await mkdtemp(path.join(os.tmpdir(), `wave5-05-${role}-`));
			runDirs.push(runDir);
			const { spawnRpc, spawned } = createFakeRpcSpawner();
			let settled: RpcSettledPayload | undefined;
			startRpcWorker({
				runId: `run-wave5-05-${role}`,
				runDir,
				command: "pi",
				args: ["--mode", "rpc"],
				cwd: repo,
				env: { PI_SUBAGENT_ROLE: role },
				role,
				initialPrompt: "work",
				spawnRpc,
				onSettled: (payload) => {
					settled = payload;
				},
			});
			await waitFor(() => spawned.length === 1 && spawned[0]!.child.commands.length >= 2);
			return { child: spawned[0]!.child, getSettled: () => settled };
		};

		const reader = await startWorker("explore");
		const writer = await startWorker("coder");

		toolPair(reader.child, "read-owned", "read", { path: "owned.ts" }, {
			content: [{ type: "text", text: "toolName: edit\npath: owned.ts" }],
		});
		for (const [id, name] of [
			["edit-owned", "owned.ts"],
			["edit-unowned", "out-of-scope.ts"],
		] as const) {
			writer.child.emitRecord({
				type: "tool_execution_start",
				toolCallId: id,
				toolName: "edit",
				args: { path: name, oldText: "base", newText: `${name} edited` },
			});
			await writeFile(path.join(repo, name), `${name} edited\n`, "utf8");
			writer.child.emitRecord({
				type: "tool_execution_end",
				toolCallId: id,
				toolName: "edit",
				isError: false,
			});
		}

		for (const worker of [reader, writer]) {
			worker.child.emitRecord({
				type: "agent_end",
				messages: [{ role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "stop" }],
			});
			worker.child.emitRecord({ type: "agent_settled", aborted: false });
		}
		await waitFor(() => reader.getSettled() !== undefined && writer.getSettled() !== undefined);

		assert.deepEqual(
			(reader.getSettled()?.activitySummary?.editedFiles ?? []).map((entry) => entry.path),
			[],
			"a read-only explorer sharing the path must not claim the writer's edit",
		);
		assert.deepEqual(
			(writer.getSettled()?.activitySummary?.editedFiles ?? []).map((entry) => entry.path).sort(),
			["out-of-scope.ts", "owned.ts"],
		);

		const declaredOwnership = new Set(["owned.ts"]);
		const changed = (await git(repo, "status", "--porcelain"))
			.trimEnd()
			.split("\n")
			.filter(Boolean)
			.map((line) => line.slice(3));
		const outOfScope = changed.filter((file) => !declaredOwnership.has(file)).sort();
		assert.deepEqual(outOfScope, ["out-of-scope.ts"], "parent surfaces out-of-scope edits before completion");
		reader.child.exitWith(0);
		writer.child.exitWith(0);
	} finally {
		for (const dir of runDirs) await rm(dir, { recursive: true, force: true });
		await rm(repo, { recursive: true, force: true });
	}
});
