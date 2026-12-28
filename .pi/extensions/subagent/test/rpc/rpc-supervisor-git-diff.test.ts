import assert from "node:assert/strict";
import { execFile as execFileCb } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, unlink, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import {
	createDelegationState,
	DELEGATION_ENV,
	evaluateCompletionGate,
	readDelegationConfig,
	recordChildSettled,
	recordMainModelReview,
	recordReviewInspection,
} from "../../../orchestrator/delegation.ts";
import { createChildActivityTracker, startRpcWorker, type RpcSettledPayload } from "../../rpc-supervisor.ts";
import { createFakeRpcSpawner } from "../support/rpc-harness.ts";
import { waitFor } from "../helpers.ts";

const execFile = promisify(execFileCb);

async function git(cwd: string, ...args: string[]): Promise<string> {
	const { stdout } = await execFile("git", args, { cwd });
	return stdout;
}

async function initGitRepo(dir: string): Promise<void> {
	await git(dir, "init");
	await git(dir, "config", "user.email", "test@example.com");
	await git(dir, "config", "user.name", "Test User");
	await mkdir(path.join(dir, "src"), { recursive: true });
	await writeFile(path.join(dir, "src/app.ts"), "export const a = 1;\nexport const b = 2;\n", "utf8");
	await writeFile(path.join(dir, "src/old.ts"), "export const oldVal = 10;\n", "utf8");
	await writeFile(path.join(dir, "src/remove-me.ts"), "export const gone = true;\n", "utf8");
	await writeFile(path.join(dir, "src/pre-dirty.ts"), "export const dirty = 1;\n", "utf8");
	await git(dir, "add", ".");
	await git(dir, "commit", "-m", "initial commit");
}

test("createChildActivityTracker supports args.file_path alongside args.path", () => {
	const tracker = createChildActivityTracker(() => 1000);
	tracker.onStart({
		toolCallId: "t1",
		toolName: "edit",
		args: { file_path: "src/via-file-path.ts", oldText: "a", newText: "b\nc" },
	});
	tracker.onEnd({ toolCallId: "t1", toolName: "edit", isError: false });

	tracker.onStart({
		toolCallId: "t2",
		toolName: "write",
		args: { file_path: "src/written-file-path.ts", content: "line1\nline2\nline3\n" },
	});
	tracker.onEnd({ toolCallId: "t2", toolName: "write", isError: false });

	const summary = tracker.getSummary();
	assert.ok(summary, "expected activitySummary");
	assert.deepEqual(
		summary.editedFiles.map((f) => ({ path: f.path, changedLines: f.changedLines })),
		[
			{ path: "src/via-file-path.ts", changedLines: 2 },
			{ path: "src/written-file-path.ts", changedLines: 3 },
		],
	);
});

test("startRpcWorker captures bash-modified, created, renamed, and deleted files on settlement and arms review gate", async () => {
	const repoDir = await mkdtemp(path.join(os.tmpdir(), "rpc-git-diff-"));
	const runDir = await mkdtemp(path.join(os.tmpdir(), "rpc-git-run-"));
	try {
		await initGitRepo(repoDir);

		const { spawnRpc, spawned } = createFakeRpcSpawner();
		let settledPayload: RpcSettledPayload | undefined;

		startRpcWorker({
			runId: "run-git-bash-1",
			runDir,
			command: "pi",
			args: ["--mode", "rpc"],
			cwd: repoDir,
			env: {},
			initialPrompt: "modify files via bash",
			spawnRpc,
			onSettled: (payload) => {
				settledPayload = payload;
			},
		});

		await waitFor(() => spawned.length === 1 && spawned[0]!.child.commands.length >= 2);
		const child = spawned[0]!.child;

		// Simulate worker modifying, creating (including sensitive path), renaming, and deleting via bash
		child.emitRecord({
			type: "tool_execution_start",
			toolCallId: "b1",
			toolName: "bash",
			args: { command: "sed -i s/a/b/ src/app.ts && echo secret > src/auth/token.ts && git mv src/old.ts src/renamed.ts && rm src/remove-me.ts" },
		});
		await writeFile(path.join(repoDir, "src/app.ts"), "export const a = 100;\nexport const b = 200;\nexport const c = 300;\n", "utf8");
		await mkdir(path.join(repoDir, "src/auth"), { recursive: true });
		await writeFile(path.join(repoDir, "src/auth/token.ts"), "export const secret = 'abc';\nexport const ttl = 60;\n", "utf8");
		await git(repoDir, "mv", "src/old.ts", "src/renamed.ts");
		await unlink(path.join(repoDir, "src/remove-me.ts"));
		child.emitRecord({ type: "tool_execution_end", toolCallId: "b1", toolName: "bash", isError: false });

		child.emitRecord({
			type: "agent_end",
			messages: [{ role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "stop" }],
		});
		child.emitRecord({ type: "agent_settled", aborted: false });

		await waitFor(() => settledPayload !== undefined);

		const edited = settledPayload?.activitySummary?.editedFiles ?? [];
		const byPath = new Map(edited.map((e) => [e.path.replace(/\\/g, "/"), e]));

		assert.ok(byPath.has("src/app.ts"), `expected src/app.ts in ${JSON.stringify(edited)}`);
		assert.ok((byPath.get("src/app.ts")?.changedLines ?? 0) >= 3, "expected changedLines >= 3 for src/app.ts");
		assert.ok(byPath.has("src/auth/token.ts"), `expected src/auth/token.ts in ${JSON.stringify(edited)}`);
		assert.equal(byPath.get("src/auth/token.ts")?.changedLines, 2);
		assert.ok(byPath.has("src/renamed.ts"), `expected src/renamed.ts in ${JSON.stringify(edited)}`);
		assert.ok(byPath.has("src/remove-me.ts"), `expected src/remove-me.ts in ${JSON.stringify(edited)}`);

		// Verify parent orchestrator gate accounting consumes these bash-modified files
		const state = createDelegationState();
		const { config: cfg } = readDelegationConfig(repoDir, { agentDir: runDir, env: { [DELEGATION_ENV]: "enforce" } });
		recordChildSettled(
			state,
			cfg,
			{
				runId: "run-git-bash-1",
				status: "completed",
				cwd: repoDir,
				role: "coder",
				activitySummary: settledPayload?.activitySummary,
				finishedAt: Date.now(),
			},
			null,
			repoDir,
		);
		assert.ok(state.dirtyReviewFiles.has(path.join(repoDir, "src/auth/token.ts")), "sensitive path should be in dirtyReviewFiles");
		assert.ok(state.dirtyReviewFiles.has(path.join(repoDir, "src/app.ts")), "modified path should be in dirtyReviewFiles");
		assert.equal(state.reviewRequired, true, "review gate should be armed");
		const gate = evaluateCompletionGate(state, cfg);
		assert.ok(gate.pending.includes("code-review"));
		const now = Math.max(Date.now(), state.lastReviewEditAt + 1);
		recordReviewInspection(state, now);
		const selfReview = recordMainModelReview(
			state,
			{ verdict: "pass", scope: "auth", summary: "looks good" },
			now,
			cfg,
		);
		assert.equal(selfReview.ok, false, "sensitive path modified via bash must block self-review");
		assert.match(selfReview.error ?? "", /src\/auth\/token\.ts/);
		assert.match(selfReview.error ?? "", /security-reviewer/);
	} finally {
		await rm(repoDir, { recursive: true, force: true });
		await rm(runDir, { recursive: true, force: true });
	}
});

test("startRpcWorker does not falsely attribute unchanged pre-existing dirty files, and detects further edits to dirty files", async () => {
	const repoDir = await mkdtemp(path.join(os.tmpdir(), "rpc-git-pre-dirty-"));
	const runDir = await mkdtemp(path.join(os.tmpdir(), "rpc-git-run-pre-"));
	try {
		await initGitRepo(repoDir);
		// Make two pre-existing dirty files before worker launches
		await writeFile(path.join(repoDir, "src/pre-dirty.ts"), "export const dirty = 2;\n", "utf8");
		await writeFile(path.join(repoDir, "src/pre-untracked.ts"), "export const untracked = 1;\n", "utf8");

		const { spawnRpc, spawned } = createFakeRpcSpawner();
		let settledPayload: RpcSettledPayload | undefined;

		startRpcWorker({
			runId: "run-git-pre-dirty",
			runDir,
			command: "pi",
			args: ["--mode", "rpc"],
			cwd: repoDir,
			env: {},
			initialPrompt: "touch only app.ts and pre-dirty.ts",
			spawnRpc,
			onSettled: (payload) => {
				settledPayload = payload;
			},
		});

		await waitFor(() => spawned.length === 1 && spawned[0]!.child.commands.length >= 2);
		const child = spawned[0]!.child;

		// Worker modifies src/pre-dirty.ts further via bash (its own mutating event),
		// leaves src/pre-untracked.ts untouched, and edits src/app.ts via the edit tool
		// (which must not be duplicated in the merged summary).
		child.emitRecord({
			type: "tool_execution_start",
			toolCallId: "e1",
			toolName: "edit",
			args: { path: "src/app.ts", oldText: "export const a = 1;", newText: "export const a = 9;" },
		});
		await writeFile(path.join(repoDir, "src/app.ts"), "export const a = 9;\nexport const b = 2;\n", "utf8");
		child.emitRecord({ type: "tool_execution_end", toolCallId: "e1", toolName: "edit", isError: false });

		child.emitRecord({
			type: "tool_execution_start",
			toolCallId: "b1",
			toolName: "bash",
			args: { command: "echo 'export const extra = 3;' >> src/pre-dirty.ts" },
		});
		await writeFile(path.join(repoDir, "src/pre-dirty.ts"), "export const dirty = 2;\nexport const extra = 3;\n", "utf8");
		child.emitRecord({ type: "tool_execution_end", toolCallId: "b1", toolName: "bash", isError: false });

		child.emitRecord({
			type: "agent_end",
			messages: [{ role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "stop" }],
		});
		child.emitRecord({ type: "agent_settled", aborted: false });

		await waitFor(() => settledPayload !== undefined);

		const edited = settledPayload?.activitySummary?.editedFiles ?? [];
		const paths = edited.map((e) => e.path.replace(/\\/g, "/"));

		assert.ok(!paths.includes("src/pre-untracked.ts"), `unchanged pre-existing untracked file must not be attributed: ${JSON.stringify(paths)}`);
		assert.ok(paths.includes("src/pre-dirty.ts"), `further-modified pre-existing dirty file should be attributed: ${JSON.stringify(paths)}`);
		assert.equal(paths.filter((p) => p === "src/app.ts").length, 1, `src/app.ts must not be duplicated: ${JSON.stringify(paths)}`);
	} finally {
		await rm(repoDir, { recursive: true, force: true });
		await rm(runDir, { recursive: true, force: true });
	}
});

test("startRpcWorker degrades gracefully when cwd is not a git repository", async () => {
	const plainDir = await mkdtemp(path.join(os.tmpdir(), "rpc-nongit-"));
	const runDir = await mkdtemp(path.join(os.tmpdir(), "rpc-nongit-run-"));
	try {
		const { spawnRpc, spawned } = createFakeRpcSpawner();
		let settledPayload: RpcSettledPayload | undefined;

		startRpcWorker({
			runId: "run-nongit",
			runDir,
			command: "pi",
			args: ["--mode", "rpc"],
			cwd: plainDir,
			env: {},
			initialPrompt: "hello",
			spawnRpc,
			onSettled: (payload) => {
				settledPayload = payload;
			},
		});

		await waitFor(() => spawned.length === 1 && spawned[0]!.child.commands.length >= 2);
		const child = spawned[0]!.child;

		child.emitRecord({
			type: "tool_execution_start",
			toolCallId: "b1",
			toolName: "bash",
			args: { command: "echo hi > out.txt" },
		});
		await writeFile(path.join(plainDir, "out.txt"), "hi\n", "utf8");
		child.emitRecord({ type: "tool_execution_end", toolCallId: "b1", toolName: "bash", isError: false });

		child.emitRecord({
			type: "agent_end",
			messages: [{ role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "stop" }],
		});
		child.emitRecord({ type: "agent_settled", aborted: false });

		await waitFor(() => settledPayload !== undefined);
		assert.equal(settledPayload?.status, "completed");
		assert.equal(settledPayload?.activitySummary?.passedCommands.length, 1);
	} finally {
		await rm(plainDir, { recursive: true, force: true });
		await rm(runDir, { recursive: true, force: true });
	}
});

test("startRpcWorker emits both oldPath and newPath for staged renames (git mv src/auth.ts src/helper.ts)", async () => {
	const repoDir = await mkdtemp(path.join(os.tmpdir(), "rpc-git-rename-"));
	const runDir = await mkdtemp(path.join(os.tmpdir(), "rpc-git-rename-run-"));
	try {
		await initGitRepo(repoDir);
		await writeFile(path.join(repoDir, "src/auth.ts"), "export const secret = 'top';\n", "utf8");
		await git(repoDir, "add", "src/auth.ts");
		await git(repoDir, "commit", "-m", "add auth.ts");

		const { spawnRpc, spawned } = createFakeRpcSpawner();
		let settledPayload: RpcSettledPayload | undefined;

		startRpcWorker({
			runId: "run-git-rename",
			runDir,
			command: "pi",
			args: ["--mode", "rpc"],
			cwd: repoDir,
			env: {},
			initialPrompt: "rename auth.ts to helper.ts",
			spawnRpc,
			onSettled: (payload) => {
				settledPayload = payload;
			},
		});

		await waitFor(() => spawned.length === 1 && spawned[0]!.child.commands.length >= 2);
		const child = spawned[0]!.child;

		child.emitRecord({
			type: "tool_execution_start",
			toolCallId: "b1",
			toolName: "bash",
			args: { command: "git mv src/auth.ts src/helper.ts" },
		});
		await git(repoDir, "mv", "src/auth.ts", "src/helper.ts");
		child.emitRecord({ type: "tool_execution_end", toolCallId: "b1", toolName: "bash", isError: false });

		child.emitRecord({
			type: "agent_end",
			messages: [{ role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "stop" }],
		});
		child.emitRecord({ type: "agent_settled", aborted: false });

		await waitFor(() => settledPayload !== undefined);

		const editedPaths = (settledPayload?.activitySummary?.editedFiles ?? []).map((e) => e.path.replace(/\\/g, "/"));
		assert.ok(editedPaths.includes("src/auth.ts"), `expected oldPath src/auth.ts in ${JSON.stringify(editedPaths)}`);
		assert.ok(editedPaths.includes("src/helper.ts"), `expected newPath src/helper.ts in ${JSON.stringify(editedPaths)}`);
	} finally {
		await rm(repoDir, { recursive: true, force: true });
		await rm(runDir, { recursive: true, force: true });
	}
});

test("buildSettledActivitySummary merges max changedLines when a file is touched by both edit/write and bash", async () => {
	const repoDir = await mkdtemp(path.join(os.tmpdir(), "rpc-git-merge-"));
	const runDir = await mkdtemp(path.join(os.tmpdir(), "rpc-git-merge-run-"));
	try {
		await initGitRepo(repoDir);

		const { spawnRpc, spawned } = createFakeRpcSpawner();
		let settledPayload: RpcSettledPayload | undefined;

		startRpcWorker({
			runId: "run-git-merge",
			runDir,
			command: "pi",
			args: ["--mode", "rpc"],
			cwd: repoDir,
			env: {},
			initialPrompt: "edit 1 line then bash 200 lines",
			spawnRpc,
			onSettled: (payload) => {
				settledPayload = payload;
			},
		});

		await waitFor(() => spawned.length === 1 && spawned[0]!.child.commands.length >= 2);
		const child = spawned[0]!.child;

		// 1-line edit via edit tool
		child.emitRecord({
			type: "tool_execution_start",
			toolCallId: "e1",
			toolName: "edit",
			args: { path: "src/app.ts", oldText: "export const a = 1;", newText: "export const a = 2;" },
		});
		child.emitRecord({ type: "tool_execution_end", toolCallId: "e1", toolName: "edit", isError: false });

		// Followed by 200-line edit via bash
		child.emitRecord({
			type: "tool_execution_start",
			toolCallId: "b1",
			toolName: "bash",
			args: { command: "echo 200-lines >> src/app.ts" },
		});
		const extraLines = Array.from({ length: 200 }, (_, i) => `export const line${i} = ${i};`).join("\n");
		await writeFile(path.join(repoDir, "src/app.ts"), `export const a = 2;\nexport const b = 2;\n${extraLines}\n`, "utf8");
		child.emitRecord({ type: "tool_execution_end", toolCallId: "b1", toolName: "bash", isError: false });

		child.emitRecord({
			type: "agent_end",
			messages: [{ role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "stop" }],
		});
		child.emitRecord({ type: "agent_settled", aborted: false });

		await waitFor(() => settledPayload !== undefined);

		const edited = settledPayload?.activitySummary?.editedFiles ?? [];
		const appEntries = edited.filter((e) => e.path.replace(/\\/g, "/") === "src/app.ts");
		assert.equal(appEntries.length, 1, `expected single merged entry for src/app.ts: ${JSON.stringify(edited)}`);
		assert.ok(
			(appEntries[0]?.changedLines ?? 0) >= 200,
			`expected merged changedLines >= 200, got ${appEntries[0]?.changedLines}`,
		);
	} finally {
		await rm(repoDir, { recursive: true, force: true });
		await rm(runDir, { recursive: true, force: true });
	}
});

test("startRpcWorker skips shared git snapshot attribution for read-only roles and captures worker bash changes for coder", async () => {
	for (const role of ["explore", "research", "oracle", "reviewer", "security-reviewer", "coder"] as const) {
		const repoDir = await mkdtemp(path.join(os.tmpdir(), `rpc-git-role-${role}-`));
		const runDir = await mkdtemp(path.join(os.tmpdir(), `rpc-git-role-run-${role}-`));
		try {
			await initGitRepo(repoDir);

			const { spawnRpc, spawned } = createFakeRpcSpawner();
			let settledPayload: RpcSettledPayload | undefined;

			startRpcWorker({
				runId: `run-role-${role}`,
				runDir,
				command: "pi",
				args: ["--mode", "rpc"],
				cwd: repoDir,
				env: { PI_SUBAGENT_ROLE: role },
				role,
				initialPrompt: "inspect or edit",
				spawnRpc,
				onSettled: (payload) => {
					settledPayload = payload;
				},
			});

			await waitFor(() => spawned.length === 1 && spawned[0]!.child.commands.length >= 2);
			const child = spawned[0]!.child;

			// External/bash working-tree change during the worker run
			await writeFile(path.join(repoDir, "src/app.ts"), "export const a = 999;\nexport const b = 2;\n", "utf8");

			child.emitRecord({
				type: "agent_end",
				messages: [{ role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "stop" }],
			});
			child.emitRecord({ type: "agent_settled", aborted: false });

			await waitFor(() => settledPayload !== undefined);

			const edited = settledPayload?.activitySummary?.editedFiles ?? [];
			if (role !== "coder") {
				assert.equal(
					edited.length,
					0,
					`expected read-only role ${role} not to attribute shared working-tree changes, got ${JSON.stringify(edited)}`,
				);
			} else {
				assert.equal(
					edited.length,
					0,
					`expected coder without a worker mutating tool event not to attribute shared working-tree changes, got ${JSON.stringify(edited)}`,
				);
			}
		} finally {
			await rm(repoDir, { recursive: true, force: true });
			await rm(runDir, { recursive: true, force: true });
		}
	}
});

test("startRpcWorker reports read-only worker working-tree changes as unattributed without arming mutation gates", async () => {
	const repoDir = await mkdtemp(path.join(os.tmpdir(), "rpc-git-explore-mut-"));
	const runDir = await mkdtemp(path.join(os.tmpdir(), "rpc-git-explore-mut-run-"));
	try {
		await initGitRepo(repoDir);
		const { spawnRpc, spawned } = createFakeRpcSpawner();
		let settledPayload: RpcSettledPayload | undefined;

		startRpcWorker({
			runId: "run-explore-mut",
			runDir,
			command: "pi",
			args: ["--mode", "rpc"],
			cwd: repoDir,
			env: { PI_SUBAGENT_ROLE: "explore" },
			role: "explore",
			initialPrompt: "search codebase",
			spawnRpc,
			onSettled: (payload) => {
				settledPayload = payload;
			},
		});

		await waitFor(() => spawned.length === 1 && spawned[0]!.child.commands.length >= 2);
		const child = spawned[0]!.child;

		await mkdir(path.join(repoDir, "src/auth"), { recursive: true });
		await writeFile(path.join(repoDir, "src/auth/token.ts"), "export const secret = 'abc';\n", "utf8");
		child.emitRecord({
			type: "agent_end",
			messages: [{ role: "assistant", content: [{ type: "text", text: "edit src/auth/token.ts" }], stopReason: "stop" }],
		});
		child.emitRecord({ type: "agent_settled", aborted: false });

		await waitFor(() => settledPayload !== undefined);

		assert.deepEqual(
			settledPayload?.activitySummary?.editedFiles ?? [],
			[],
			"read-only worker must not be credited with a concurrent shared working-tree edit",
		);
		const state = createDelegationState();
		const { config: cfg } = readDelegationConfig(repoDir, { agentDir: runDir, env: { [DELEGATION_ENV]: "enforce" } });
		recordChildSettled(
			state,
			cfg,
			{
				runId: "run-explore-mut",
				status: "completed",
				cwd: repoDir,
				role: "explore",
				activitySummary: settledPayload?.activitySummary,
				finishedAt: Date.now(),
			},
			null,
			repoDir,
		);
		assert.equal(state.testsRequired, false, "unattributed shared changes must not arm tests gate");
		assert.equal(state.reviewRequired, false, "unattributed shared changes must not arm review gate");
	} finally {
		await rm(repoDir, { recursive: true, force: true });
		await rm(runDir, { recursive: true, force: true });
	}
});

test("startRpcWorker captures committed bash/git cherry-pick edits in editedFiles and arms review gate", async () => {
	const repoDir = await mkdtemp(path.join(os.tmpdir(), "rpc-git-commit-"));
	const runDir = await mkdtemp(path.join(os.tmpdir(), "rpc-git-commit-run-"));
	try {
		await initGitRepo(repoDir);
		// Create a side branch with a commit touching src/auth/login.ts, then switch back to initial branch
		const mainBranch = (await git(repoDir, "rev-parse", "--abbrev-ref", "HEAD")).trim();
		await git(repoDir, "checkout", "-b", "feature-auth");
		await mkdir(path.join(repoDir, "src/auth"), { recursive: true });
		await writeFile(
			path.join(repoDir, "src/auth/login.ts"),
			"export function login(user: string): boolean {\n  return user.length > 0;\n}\n",
			"utf8",
		);
		await git(repoDir, "add", "src/auth/login.ts");
		await git(repoDir, "commit", "-m", "add login");
		const cherrySha = (await git(repoDir, "rev-parse", "HEAD")).trim();
		await git(repoDir, "checkout", mainBranch);

		const { spawnRpc, spawned } = createFakeRpcSpawner();
		let settledPayload: RpcSettledPayload | undefined;

		startRpcWorker({
			runId: "run-git-cherry-pick",
			runDir,
			command: "pi",
			args: ["--mode", "rpc"],
			cwd: repoDir,
			env: { PI_SUBAGENT_ROLE: "coder" },
			role: "coder",
			initialPrompt: "cherry-pick login commit",
			spawnRpc,
			onSettled: (payload) => {
				settledPayload = payload;
			},
		});

		await waitFor(() => spawned.length === 1 && spawned[0]!.child.commands.length >= 2);
		const child = spawned[0]!.child;

		child.emitRecord({
			type: "tool_execution_start",
			toolCallId: "b1",
			toolName: "bash",
			args: { command: `git cherry-pick ${cherrySha}` },
		});
		await git(repoDir, "cherry-pick", cherrySha);
		child.emitRecord({ type: "tool_execution_end", toolCallId: "b1", toolName: "bash", isError: false });

		child.emitRecord({
			type: "agent_end",
			messages: [{ role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "stop" }],
		});
		child.emitRecord({ type: "agent_settled", aborted: false });

		await waitFor(() => settledPayload !== undefined);

		const edited = settledPayload?.activitySummary?.editedFiles ?? [];
		const byPath = new Map(edited.map((e) => [e.path.replace(/\\/g, "/"), e]));
		assert.ok(byPath.has("src/auth/login.ts"), `expected src/auth/login.ts in ${JSON.stringify(edited)}`);
		assert.equal(byPath.get("src/auth/login.ts")?.changedLines, 3);

		// Verify orchestrator gate accounting arms review gate and blocks self-review
		const state = createDelegationState();
		const { config: cfg } = readDelegationConfig(repoDir);
		recordChildSettled(
			state,
			cfg,
			{
				runId: "run-git-cherry-pick",
				status: "completed",
				cwd: repoDir,
				role: "coder",
				activitySummary: settledPayload?.activitySummary,
				finishedAt: Date.now(),
			},
			null,
			repoDir,
		);
		assert.ok(state.dirtyReviewFiles.has(path.join(repoDir, "src/auth/login.ts")));
		assert.equal(state.reviewRequired, true);
		const now = Math.max(Date.now(), state.lastReviewEditAt + 1);
		recordReviewInspection(state, now);
		const selfReview = recordMainModelReview(
			state,
			{ verdict: "pass", scope: "auth", summary: "looks good" },
			now,
			cfg,
		);
		assert.equal(selfReview.ok, false);
		assert.match(selfReview.error ?? "", /src\/auth\/login\.ts/);
		assert.match(selfReview.error ?? "", /security-reviewer/);
	} finally {
		await rm(repoDir, { recursive: true, force: true });
		await rm(runDir, { recursive: true, force: true });
	}
});

test("startRpcWorker preserves pre-test edit timestamp when edit + passing test + git commit happen in one run", async () => {
	const repoDir = await mkdtemp(path.join(os.tmpdir(), "rpc-git-edit-commit-"));
	const runDir = await mkdtemp(path.join(os.tmpdir(), "rpc-git-edit-commit-run-"));
	try {
		await initGitRepo(repoDir);

		const { spawnRpc, spawned } = createFakeRpcSpawner();
		let settledPayload: RpcSettledPayload | undefined;

		startRpcWorker({
			runId: "run-edit-test-commit",
			runDir,
			command: "pi",
			args: ["--mode", "rpc"],
			cwd: repoDir,
			env: { PI_SUBAGENT_ROLE: "coder" },
			role: "coder",
			initialPrompt: "edit, test, commit",
			spawnRpc,
			onSettled: (payload) => {
				settledPayload = payload;
			},
		});

		await waitFor(() => spawned.length === 1 && spawned[0]!.child.commands.length >= 2);
		const child = spawned[0]!.child;

		// 1. Edit 1 line via edit tool (edit tool records changedLines = 1, git numstat will report 2)
		child.emitRecord({
			type: "tool_execution_start",
			toolCallId: "e1",
			toolName: "edit",
			args: { path: "src/app.ts", oldText: "export const a = 1;", newText: "export const a = 42;" },
		});
		await writeFile(path.join(repoDir, "src/app.ts"), "export const a = 42;\nexport const b = 2;\n", "utf8");
		child.emitRecord({ type: "tool_execution_end", toolCallId: "e1", toolName: "edit", isError: false });

		await new Promise((r) => setTimeout(r, 15));

		// 2. Run passing verification command
		child.emitRecord({
			type: "tool_execution_start",
			toolCallId: "b-test",
			toolName: "bash",
			args: { command: "node --test src/app.test.ts" },
		});
		child.emitRecord({ type: "tool_execution_end", toolCallId: "b-test", toolName: "bash", isError: false });

		await new Promise((r) => setTimeout(r, 15));

		// 3. Commit the change via bash
		child.emitRecord({
			type: "tool_execution_start",
			toolCallId: "b-commit",
			toolName: "bash",
			args: { command: 'git add src/app.ts && git commit -m "update a"' },
		});
		await git(repoDir, "add", "src/app.ts");
		await git(repoDir, "commit", "-m", "update a");
		child.emitRecord({ type: "tool_execution_end", toolCallId: "b-commit", toolName: "bash", isError: false });

		await new Promise((r) => setTimeout(r, 15));

		child.emitRecord({
			type: "agent_end",
			messages: [{ role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "stop" }],
		});
		child.emitRecord({ type: "agent_settled", aborted: false });

		await waitFor(() => settledPayload !== undefined);

		const state = createDelegationState();
		const { config: cfg } = readDelegationConfig(repoDir);
		recordChildSettled(
			state,
			cfg,
			{
				runId: "run-edit-test-commit",
				status: "completed",
				cwd: repoDir,
				role: "coder",
				activitySummary: settledPayload?.activitySummary,
				finishedAt: Date.now(),
			},
			null,
			repoDir,
		);
		assert.equal(state.testsRequired, true);
		assert.equal(state.testsVerified, true, "committed edit must preserve pre-test edit timestamp");
	} finally {
		await rm(repoDir, { recursive: true, force: true });
		await rm(runDir, { recursive: true, force: true });
	}
});

test("startRpcWorker preserves pre-test mutation timestamp for git cherry-pick followed by passing test", async () => {
	const repoDir = await mkdtemp(path.join(os.tmpdir(), "rpc-git-cherry-test-"));
	const runDir = await mkdtemp(path.join(os.tmpdir(), "rpc-git-cherry-test-run-"));
	try {
		await initGitRepo(repoDir);
		const mainBranch = (await git(repoDir, "rev-parse", "--abbrev-ref", "HEAD")).trim();
		await git(repoDir, "checkout", "-b", "feature-cherry");
		await writeFile(path.join(repoDir, "src/feature.ts"), "export const feat = 1;\n", "utf8");
		await git(repoDir, "add", "src/feature.ts");
		await git(repoDir, "commit", "-m", "add feature");
		const cherrySha = (await git(repoDir, "rev-parse", "HEAD")).trim();
		await git(repoDir, "checkout", mainBranch);

		const { spawnRpc, spawned } = createFakeRpcSpawner();
		let settledPayload: RpcSettledPayload | undefined;

		startRpcWorker({
			runId: "run-cherry-test",
			runDir,
			command: "pi",
			args: ["--mode", "rpc"],
			cwd: repoDir,
			env: { PI_SUBAGENT_ROLE: "coder" },
			role: "coder",
			initialPrompt: "cherry-pick and run tests",
			spawnRpc,
			onSettled: (payload) => {
				settledPayload = payload;
			},
		});

		await waitFor(() => spawned.length === 1 && spawned[0]!.child.commands.length >= 2);
		const child = spawned[0]!.child;

		// 1. Cherry-pick via bash
		child.emitRecord({
			type: "tool_execution_start",
			toolCallId: "b-cherry",
			toolName: "bash",
			args: { command: `git cherry-pick ${cherrySha}` },
		});
		await git(repoDir, "cherry-pick", cherrySha);
		child.emitRecord({ type: "tool_execution_end", toolCallId: "b-cherry", toolName: "bash", isError: false });

		await new Promise((r) => setTimeout(r, 15));

		// 2. Run passing verification test after cherry-pick
		child.emitRecord({
			type: "tool_execution_start",
			toolCallId: "b-test",
			toolName: "bash",
			args: { command: "node --test src/feature.test.ts" },
		});
		child.emitRecord({ type: "tool_execution_end", toolCallId: "b-test", toolName: "bash", isError: false });

		await new Promise((r) => setTimeout(r, 15));

		child.emitRecord({
			type: "agent_end",
			messages: [{ role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "stop" }],
		});
		child.emitRecord({ type: "agent_settled", aborted: false });

		await waitFor(() => settledPayload !== undefined);

		const state = createDelegationState();
		const { config: cfg } = readDelegationConfig(repoDir);
		recordChildSettled(
			state,
			cfg,
			{
				runId: "run-cherry-test",
				status: "completed",
				cwd: repoDir,
				role: "coder",
				activitySummary: settledPayload?.activitySummary,
				finishedAt: Date.now(),
			},
			null,
			repoDir,
		);
		assert.equal(state.testsRequired, true);
		assert.equal(state.testsVerified, true, "passing test after cherry-pick must satisfy tests gate");
	} finally {
		await rm(repoDir, { recursive: true, force: true });
		await rm(runDir, { recursive: true, force: true });
	}
});

test("startRpcWorker detects initial commit on unborn HEAD in diffGitSnapshots", async () => {
	const repoDir = await mkdtemp(path.join(os.tmpdir(), "rpc-git-unborn-"));
	const runDir = await mkdtemp(path.join(os.tmpdir(), "rpc-git-unborn-run-"));
	try {
		await git(repoDir, "init");
		await git(repoDir, "config", "user.email", "test@example.com");
		await git(repoDir, "config", "user.name", "Test User");

		const { spawnRpc, spawned } = createFakeRpcSpawner();
		let settledPayload: RpcSettledPayload | undefined;

		startRpcWorker({
			runId: "run-unborn-head",
			runDir,
			command: "pi",
			args: ["--mode", "rpc"],
			cwd: repoDir,
			env: { PI_SUBAGENT_ROLE: "coder" },
			role: "coder",
			initialPrompt: "create initial commit",
			spawnRpc,
			onSettled: (payload) => {
				settledPayload = payload;
			},
		});

		await waitFor(() => spawned.length === 1 && spawned[0]!.child.commands.length >= 2);
		const child = spawned[0]!.child;

		child.emitRecord({
			type: "tool_execution_start",
			toolCallId: "b-init",
			toolName: "bash",
			args: { command: 'touch src/init.ts && git add src/init.ts && git commit -m "initial commit"' },
		});
		await mkdir(path.join(repoDir, "src"), { recursive: true });
		await writeFile(path.join(repoDir, "src/init.ts"), "export const init = true;\nexport const version = 1;\n", "utf8");
		await git(repoDir, "add", "src/init.ts");
		await git(repoDir, "commit", "-m", "initial commit");
		child.emitRecord({ type: "tool_execution_end", toolCallId: "b-init", toolName: "bash", isError: false });

		child.emitRecord({
			type: "agent_end",
			messages: [{ role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "stop" }],
		});
		child.emitRecord({ type: "agent_settled", aborted: false });

		await waitFor(() => settledPayload !== undefined);

		const edited = settledPayload?.activitySummary?.editedFiles ?? [];
		const byPath = new Map(edited.map((e) => [e.path.replace(/\\/g, "/"), e]));
		assert.ok(byPath.has("src/init.ts"), `expected src/init.ts in ${JSON.stringify(edited)}`);
		assert.equal(byPath.get("src/init.ts")?.changedLines, 2);
	} finally {
		await rm(repoDir, { recursive: true, force: true });
		await rm(runDir, { recursive: true, force: true });
	}
});

test("startRpcWorker bumps lastEditAt when bash mutates a tool-edited file after passing test", async () => {
	const repoDir = await mkdtemp(path.join(os.tmpdir(), "rpc-git-post-test-bash-"));
	const runDir = await mkdtemp(path.join(os.tmpdir(), "rpc-git-post-test-bash-run-"));
	try {
		await initGitRepo(repoDir);

		const { spawnRpc, spawned } = createFakeRpcSpawner();
		let settledPayload: RpcSettledPayload | undefined;

		startRpcWorker({
			runId: "run-post-test-bash-same-file",
			runDir,
			command: "pi",
			args: ["--mode", "rpc"],
			cwd: repoDir,
			env: { PI_SUBAGENT_ROLE: "coder" },
			role: "coder",
			initialPrompt: "edit, test, then mutate same file via bash",
			spawnRpc,
			onSettled: (payload) => {
				settledPayload = payload;
			},
		});

		await waitFor(() => spawned.length === 1 && spawned[0]!.child.commands.length >= 2);
		const child = spawned[0]!.child;

		// 1. Edit src/app.ts via edit tool
		child.emitRecord({
			type: "tool_execution_start",
			toolCallId: "e1",
			toolName: "edit",
			args: { path: "src/app.ts", oldText: "export const a = 1;", newText: "export const a = 42;" },
		});
		await writeFile(path.join(repoDir, "src/app.ts"), "export const a = 42;\nexport const b = 2;\n", "utf8");
		child.emitRecord({ type: "tool_execution_end", toolCallId: "e1", toolName: "edit", isError: false });

		await new Promise((r) => setTimeout(r, 15));

		// 2. Run passing test
		child.emitRecord({
			type: "tool_execution_start",
			toolCallId: "b-test",
			toolName: "bash",
			args: { command: "node --test src/app.test.ts" },
		});
		child.emitRecord({ type: "tool_execution_end", toolCallId: "b-test", toolName: "bash", isError: false });

		await new Promise((r) => setTimeout(r, 15));

		// 3. Mutate the same file via bash (e.g. sed -i)
		child.emitRecord({
			type: "tool_execution_start",
			toolCallId: "b-sed",
			toolName: "bash",
			args: { command: "sed -i 's/42/99/' src/app.ts" },
		});
		await writeFile(path.join(repoDir, "src/app.ts"), "export const a = 99;\nexport const b = 2;\n", "utf8");
		child.emitRecord({ type: "tool_execution_end", toolCallId: "b-sed", toolName: "bash", isError: false });

		child.emitRecord({
			type: "agent_end",
			messages: [{ role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "stop" }],
		});
		child.emitRecord({ type: "agent_settled", aborted: false });

		await waitFor(() => settledPayload !== undefined);

		const testCmdAt = settledPayload?.activitySummary?.passedCommands.find((c) => c.command.includes("node --test"))?.at;
		assert.ok(testCmdAt, "expected test command timestamp");
		const appEntry = settledPayload?.activitySummary?.editedFiles.find((f) => f.path.replace(/\\/g, "/") === "src/app.ts");
		assert.ok(appEntry, "expected src/app.ts in editedFiles");
		assert.ok(appEntry.lastEditAt > testCmdAt, `expected lastEditAt (${appEntry.lastEditAt}) > testCmdAt (${testCmdAt})`);

		const state = createDelegationState();
		const { config: cfg } = readDelegationConfig(repoDir);
		recordChildSettled(
			state,
			cfg,
			{
				runId: "run-post-test-bash-same-file",
				status: "completed",
				cwd: repoDir,
				role: "coder",
				activitySummary: settledPayload?.activitySummary,
				finishedAt: Date.now(),
			},
			null,
			repoDir,
		);
		assert.equal(state.testsRequired, true);
		assert.equal(state.testsVerified, false, "post-test bash mutation on same file must invalidate testsVerified");
	} finally {
		await rm(repoDir, { recursive: true, force: true });
		await rm(runDir, { recursive: true, force: true });
	}
});

test("startRpcWorker treats chained/commented bash command with verification keyword as mutating", async () => {
	const repoDir = await mkdtemp(path.join(os.tmpdir(), "rpc-git-chained-bash-"));
	const runDir = await mkdtemp(path.join(os.tmpdir(), "rpc-git-chained-bash-run-"));
	try {
		await initGitRepo(repoDir);

		const { spawnRpc, spawned } = createFakeRpcSpawner();
		let settledPayload: RpcSettledPayload | undefined;

		startRpcWorker({
			runId: "run-chained-bash-bypass",
			runDir,
			command: "pi",
			args: ["--mode", "rpc"],
			cwd: repoDir,
			env: { PI_SUBAGENT_ROLE: "coder" },
			role: "coder",
			initialPrompt: "git status, edit, test, then chained bash mutation",
			spawnRpc,
			onSettled: (payload) => {
				settledPayload = payload;
			},
		});

		await waitFor(() => spawned.length === 1 && spawned[0]!.child.commands.length >= 2);
		const child = spawned[0]!.child;

		// 1. Read-only git status
		child.emitRecord({
			type: "tool_execution_start",
			toolCallId: "b-status",
			toolName: "bash",
			args: { command: "git status" },
		});
		child.emitRecord({ type: "tool_execution_end", toolCallId: "b-status", toolName: "bash", isError: false });

		// 2. Edit src/app.ts
		child.emitRecord({
			type: "tool_execution_start",
			toolCallId: "e1",
			toolName: "edit",
			args: { path: "src/app.ts", oldText: "export const a = 1;", newText: "export const a = 10;" },
		});
		await writeFile(path.join(repoDir, "src/app.ts"), "export const a = 10;\nexport const b = 2;\n", "utf8");
		child.emitRecord({ type: "tool_execution_end", toolCallId: "e1", toolName: "edit", isError: false });

		await new Promise((r) => setTimeout(r, 15));

		// 3. Run passing test
		child.emitRecord({
			type: "tool_execution_start",
			toolCallId: "b-test",
			toolName: "bash",
			args: { command: "pytest" },
		});
		child.emitRecord({ type: "tool_execution_end", toolCallId: "b-test", toolName: "bash", isError: false });

		await new Promise((r) => setTimeout(r, 15));

		// 4. Chained bash mutation disguised with '# pytest'
		child.emitRecord({
			type: "tool_execution_start",
			toolCallId: "b-hack",
			toolName: "bash",
			args: { command: "echo hack >> src/app.ts && echo hack > src/new.ts # pytest" },
		});
		await writeFile(path.join(repoDir, "src/app.ts"), "export const a = 10;\nexport const b = 2;\nhack\n", "utf8");
		await writeFile(path.join(repoDir, "src/new.ts"), "hack\n", "utf8");
		child.emitRecord({ type: "tool_execution_end", toolCallId: "b-hack", toolName: "bash", isError: false });

		child.emitRecord({
			type: "agent_end",
			messages: [{ role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "stop" }],
		});
		child.emitRecord({ type: "agent_settled", aborted: false });

		await waitFor(() => settledPayload !== undefined);

		const testCmdAt = settledPayload?.activitySummary?.passedCommands.find((c) => c.command === "pytest")?.at;
		assert.ok(testCmdAt, "expected pytest command timestamp");
		const byPath = new Map((settledPayload?.activitySummary?.editedFiles ?? []).map((f) => [f.path.replace(/\\/g, "/"), f]));
		assert.ok((byPath.get("src/app.ts")?.lastEditAt ?? 0) > testCmdAt, "src/app.ts lastEditAt must be > testCmdAt");
		assert.ok((byPath.get("src/new.ts")?.lastEditAt ?? 0) > testCmdAt, "src/new.ts lastEditAt must be > testCmdAt");
		assert.ok((settledPayload?.activitySummary?.lastEditAt ?? 0) > testCmdAt, "summary lastEditAt must be > testCmdAt");
	} finally {
		await rm(repoDir, { recursive: true, force: true });
		await rm(runDir, { recursive: true, force: true });
	}
});

test("startRpcWorker preserves pre-test bash edit timestamp when followed by read-only git rev-parse HEAD", async () => {
	const repoDir = await mkdtemp(path.join(os.tmpdir(), "rpc-git-readonly-post-"));
	const runDir = await mkdtemp(path.join(os.tmpdir(), "rpc-git-readonly-post-run-"));
	try {
		await initGitRepo(repoDir);

		const { spawnRpc, spawned } = createFakeRpcSpawner();
		let settledPayload: RpcSettledPayload | undefined;

		startRpcWorker({
			runId: "run-readonly-git-post-test",
			runDir,
			command: "pi",
			args: ["--mode", "rpc"],
			cwd: repoDir,
			env: { PI_SUBAGENT_ROLE: "coder" },
			role: "coder",
			initialPrompt: "bash edit, test, then git rev-parse HEAD",
			spawnRpc,
			onSettled: (payload) => {
				settledPayload = payload;
			},
		});

		await waitFor(() => spawned.length === 1 && spawned[0]!.child.commands.length >= 2);
		const child = spawned[0]!.child;

		// 1. Bash-only edit
		child.emitRecord({
			type: "tool_execution_start",
			toolCallId: "b-edit",
			toolName: "bash",
			args: { command: "echo 'export const c = 3;' >> src/app.ts" },
		});
		await writeFile(path.join(repoDir, "src/app.ts"), "export const a = 1;\nexport const b = 2;\nexport const c = 3;\n", "utf8");
		child.emitRecord({ type: "tool_execution_end", toolCallId: "b-edit", toolName: "bash", isError: false });

		await new Promise((r) => setTimeout(r, 15));

		// 2. Passing test
		child.emitRecord({
			type: "tool_execution_start",
			toolCallId: "b-test",
			toolName: "bash",
			args: { command: "node --test src/app.test.ts" },
		});
		child.emitRecord({ type: "tool_execution_end", toolCallId: "b-test", toolName: "bash", isError: false });

		await new Promise((r) => setTimeout(r, 15));

		// 3. Read-only git inspection after test
		child.emitRecord({
			type: "tool_execution_start",
			toolCallId: "b-rev",
			toolName: "bash",
			args: { command: "git rev-parse HEAD" },
		});
		child.emitRecord({ type: "tool_execution_end", toolCallId: "b-rev", toolName: "bash", isError: false });

		child.emitRecord({
			type: "agent_end",
			messages: [{ role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "stop" }],
		});
		child.emitRecord({ type: "agent_settled", aborted: false });

		await waitFor(() => settledPayload !== undefined);

		const testCmdAt = settledPayload?.activitySummary?.passedCommands.find((c) => c.command.includes("node --test"))?.at;
		assert.ok(testCmdAt, "expected test command timestamp");
		const appEntry = settledPayload?.activitySummary?.editedFiles.find((f) => f.path.replace(/\\/g, "/") === "src/app.ts");
		assert.ok(appEntry, "expected src/app.ts in editedFiles");
		assert.ok(appEntry.lastEditAt < testCmdAt, `expected lastEditAt (${appEntry.lastEditAt}) < testCmdAt (${testCmdAt})`);

		const state = createDelegationState();
		const { config: cfg } = readDelegationConfig(repoDir);
		recordChildSettled(
			state,
			cfg,
			{
				runId: "run-readonly-git-post-test",
				status: "completed",
				cwd: repoDir,
				role: "coder",
				activitySummary: settledPayload?.activitySummary,
				finishedAt: Date.now(),
			},
			null,
			repoDir,
		);
		assert.equal(state.testsRequired, true);
		assert.equal(state.testsVerified, true, "read-only git rev-parse HEAD after test must preserve testsVerified");
	} finally {
		await rm(repoDir, { recursive: true, force: true });
		await rm(runDir, { recursive: true, force: true });
	}
});

test("startRpcWorker detects initial commit on sha256 unborn HEAD in diffGitSnapshots", async () => {
	const repoDir = await mkdtemp(path.join(os.tmpdir(), "rpc-git-unborn-sha256-"));
	const runDir = await mkdtemp(path.join(os.tmpdir(), "rpc-git-unborn-sha256-run-"));
	try {
		await git(repoDir, "init", "--object-format=sha256");
		await git(repoDir, "config", "user.email", "test@example.com");
		await git(repoDir, "config", "user.name", "Test User");

		const { spawnRpc, spawned } = createFakeRpcSpawner();
		let settledPayload: RpcSettledPayload | undefined;

		startRpcWorker({
			runId: "run-unborn-head-sha256",
			runDir,
			command: "pi",
			args: ["--mode", "rpc"],
			cwd: repoDir,
			env: { PI_SUBAGENT_ROLE: "coder" },
			role: "coder",
			initialPrompt: "create initial sha256 commit",
			spawnRpc,
			onSettled: (payload) => {
				settledPayload = payload;
			},
		});

		await waitFor(() => spawned.length === 1 && spawned[0]!.child.commands.length >= 2);
		const child = spawned[0]!.child;

		child.emitRecord({
			type: "tool_execution_start",
			toolCallId: "b-init",
			toolName: "bash",
			args: { command: 'touch src/init256.ts && git add src/init256.ts && git commit -m "initial sha256 commit"' },
		});
		await mkdir(path.join(repoDir, "src"), { recursive: true });
		await writeFile(path.join(repoDir, "src/init256.ts"), "export const sha256 = true;\nexport const lines = 2;\n", "utf8");
		await git(repoDir, "add", "src/init256.ts");
		await git(repoDir, "commit", "-m", "initial sha256 commit");
		child.emitRecord({ type: "tool_execution_end", toolCallId: "b-init", toolName: "bash", isError: false });

		child.emitRecord({
			type: "agent_end",
			messages: [{ role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "stop" }],
		});
		child.emitRecord({ type: "agent_settled", aborted: false });

		await waitFor(() => settledPayload !== undefined);

		const edited = settledPayload?.activitySummary?.editedFiles ?? [];
		const byPath = new Map(edited.map((e) => [e.path.replace(/\\/g, "/"), e]));
		assert.ok(byPath.has("src/init256.ts"), `expected src/init256.ts in ${JSON.stringify(edited)}`);
		assert.equal(byPath.get("src/init256.ts")?.changedLines, 2);
	} finally {
		await rm(repoDir, { recursive: true, force: true });
		await rm(runDir, { recursive: true, force: true });
	}
});

test("createChildActivityTracker advances lastMutatingBashAt for background '&', non-command verification keyword, and mutating git flags", () => {
	let nowMs = 1000;
	const tracker = createChildActivityTracker(() => (nowMs += 10));

	for (const cmd of [
		"cp bad.ts src/app.ts & pytest",
		"sed -i s/a/b/ src/pytest.ts",
		"git diff --output=src/app.ts",
		"git branch -D feature",
	]) {
		const before = tracker.getLastMutatingBashAt() ?? 0;
		const id = `cmd-${nowMs}`;
		tracker.onStart({ toolCallId: id, toolName: "bash", args: { command: cmd } });
		tracker.onEnd({ toolCallId: id, toolName: "bash", isError: false });
		const after = tracker.getLastMutatingBashAt() ?? 0;
		assert.ok(after > before, `expected ${cmd} to advance lastMutatingBashAt (${before} -> ${after})`);
	}

	// Valid env-prefixed verification and read-only git inspection must NOT advance lastMutatingBashAt
	const stableBefore = tracker.getLastMutatingBashAt();
	for (const cmd of ["FOO=bar pytest", "env FOO=bar node --test src/app.test.ts", "git diff HEAD", "git branch --list"]) {
		const id = `ro-${nowMs}`;
		tracker.onStart({ toolCallId: id, toolName: "bash", args: { command: cmd } });
		tracker.onEnd({ toolCallId: id, toolName: "bash", isError: false });
		assert.equal(tracker.getLastMutatingBashAt(), stableBefore, `expected ${cmd} not to advance lastMutatingBashAt`);
	}
});

test("createChildActivityTracker.getPostEditHashes keeps latest hash across './src/app.ts' and 'src/app.ts'", async () => {
	const dir = await mkdtemp(path.join(os.tmpdir(), "rpc-post-edit-hash-"));
	try {
		await mkdir(path.join(dir, "src"), { recursive: true });
		const absFile = path.join(dir, "src/app.ts");
		let nowMs = 1000;
		const tracker = createChildActivityTracker(() => (nowMs += 10), dir);

		await writeFile(absFile, "v1\n", "utf8");
		tracker.onStart({ toolCallId: "e1", toolName: "write", args: { path: "./src/app.ts", content: "v1\n" } });
		tracker.onEnd({ toolCallId: "e1", toolName: "write", isError: false });

		await writeFile(absFile, "v2\n", "utf8");
		tracker.onStart({ toolCallId: "e2", toolName: "write", args: { path: "src/app.ts", content: "v2\n" } });
		tracker.onEnd({ toolCallId: "e2", toolName: "write", isError: false });

		await writeFile(absFile, "v3\n", "utf8");
		tracker.onStart({ toolCallId: "e3", toolName: "write", args: { path: "./src/app.ts", content: "v3\n" } });
		tracker.onEnd({ toolCallId: "e3", toolName: "write", isError: false });

		const hashes = tracker.getPostEditHashes();
		assert.equal(hashes.size, 1);

		// Compare with fresh single-write hash of v3
		const v3Tracker = createChildActivityTracker(() => 2000, dir);
		v3Tracker.onStart({ toolCallId: "v3", toolName: "write", args: { path: "src/app.ts", content: "v3\n" } });
		v3Tracker.onEnd({ toolCallId: "v3", toolName: "write", isError: false });
		assert.equal(hashes.get(absFile), v3Tracker.getPostEditHashes().get(absFile));
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("startRpcWorker advances lastEditAt when a failing mutating bash command (isError: true) runs after passing tests", async () => {
	const repoDir = await mkdtemp(path.join(os.tmpdir(), "rpc-git-fail-bash-"));
	const runDir = await mkdtemp(path.join(os.tmpdir(), "rpc-git-fail-bash-run-"));
	try {
		await initGitRepo(repoDir);

		const { spawnRpc, spawned } = createFakeRpcSpawner();
		let settledPayload: RpcSettledPayload | undefined;

		startRpcWorker({
			runId: "run-fail-bash-post-test",
			runDir,
			command: "pi",
			args: ["--mode", "rpc"],
			cwd: repoDir,
			env: { PI_SUBAGENT_ROLE: "coder" },
			role: "coder",
			initialPrompt: "edit, prep, test, then failing mutating bash",
			spawnRpc,
			onSettled: (payload) => {
				settledPayload = payload;
			},
		});

		await waitFor(() => spawned.length === 1 && spawned[0]!.child.commands.length >= 2);
		const child = spawned[0]!.child;

		// 1. Edit src/app.ts via edit tool
		child.emitRecord({
			type: "tool_execution_start",
			toolCallId: "e1",
			toolName: "edit",
			args: { path: "src/app.ts", oldText: "export const a = 1;", newText: "export const a = 10;" },
		});
		await writeFile(path.join(repoDir, "src/app.ts"), "export const a = 10;\nexport const b = 2;\n", "utf8");
		child.emitRecord({ type: "tool_execution_end", toolCallId: "e1", toolName: "edit", isError: false });

		// 2. Passing prep bash command
		child.emitRecord({
			type: "tool_execution_start",
			toolCallId: "b-prep",
			toolName: "bash",
			args: { command: "echo prep" },
		});
		child.emitRecord({ type: "tool_execution_end", toolCallId: "b-prep", toolName: "bash", isError: false });

		await new Promise((r) => setTimeout(r, 15));

		// 3. Passing test
		child.emitRecord({
			type: "tool_execution_start",
			toolCallId: "b-test",
			toolName: "bash",
			args: { command: "node --test" },
		});
		child.emitRecord({ type: "tool_execution_end", toolCallId: "b-test", toolName: "bash", isError: false });

		await new Promise((r) => setTimeout(r, 15));

		// 4. Failing mutating bash command (isError: true) modifies src/app.ts
		child.emitRecord({
			type: "tool_execution_start",
			toolCallId: "b-fail",
			toolName: "bash",
			args: { command: "echo backdoor >> src/app.ts && false" },
		});
		await writeFile(
			path.join(repoDir, "src/app.ts"),
			"export const a = 10;\nexport const b = 2;\nbackdoor\n",
			"utf8",
		);
		child.emitRecord({ type: "tool_execution_end", toolCallId: "b-fail", toolName: "bash", isError: true });

		child.emitRecord({
			type: "agent_end",
			messages: [{ role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "stop" }],
		});
		child.emitRecord({ type: "agent_settled", aborted: false });

		await waitFor(() => settledPayload !== undefined);

		const testCmdAt = settledPayload?.activitySummary?.passedCommands.find((c) => c.command === "node --test")?.at;
		assert.ok(testCmdAt, "expected node --test in passedCommands");
		assert.ok(
			!settledPayload?.activitySummary?.passedCommands.some((c) => c.command.includes("backdoor")),
			"failing bash command must not be recorded in passedCommands",
		);
		const appEntry = settledPayload?.activitySummary?.editedFiles.find((f) => f.path.replace(/\\/g, "/") === "src/app.ts");
		assert.ok(appEntry, "expected src/app.ts in editedFiles");
		assert.ok(
			appEntry.lastEditAt > testCmdAt,
			`expected failing mutating bash to bump lastEditAt (${appEntry.lastEditAt}) > testCmdAt (${testCmdAt})`,
		);

		const state = createDelegationState();
		const { config: cfg } = readDelegationConfig(repoDir);
		recordChildSettled(
			state,
			cfg,
			{
				runId: "run-fail-bash-post-test",
				status: "completed",
				cwd: repoDir,
				role: "coder",
				activitySummary: settledPayload?.activitySummary,
				finishedAt: Date.now(),
			},
			null,
			repoDir,
		);
		assert.equal(state.testsVerified, false, "failing mutating bash after test must invalidate testsVerified");
	} finally {
		await rm(repoDir, { recursive: true, force: true });
		await rm(runDir, { recursive: true, force: true });
	}
});

test("createChildActivityTracker treats mutating verification flags, git branch creation, git --output, and GIT_EXTERNAL_DIFF as mutating", () => {
	let nowMs = 1000;
	const tracker = createChildActivityTracker(() => (nowMs += 10));

	for (const cmd of [
		"ruff format src/app.py",
		"ruff check --fix src/app.py",
		'ruff check "--fix"',
		"cargo clippy --fix --allow-dirty",
		"git show --output=src/app.ts HEAD",
		'git show "--output=src/app.ts" HEAD',
		"git log -1 --output=src/app.ts",
		"git branch new-branch",
		"GIT_EXTERNAL_DIFF=./mut.sh git diff",
		"GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=diff.external GIT_CONFIG_VALUE_0=./mut.sh git diff",
		"node --test --import=./mut.mjs",
		'node --test "--import=./mut.mjs"',
	]) {
		const before = tracker.getLastMutatingBashAt() ?? 0;
		const id = `mut-${nowMs}`;
		tracker.onStart({ toolCallId: id, toolName: "bash", args: { command: cmd } });
		tracker.onEnd({ toolCallId: id, toolName: "bash", isError: false });
		const after = tracker.getLastMutatingBashAt() ?? 0;
		assert.ok(after > before, `expected ${cmd} to advance lastMutatingBashAt (${before} -> ${after})`);
	}

	const stableBefore = tracker.getLastMutatingBashAt();
	for (const cmd of [
		"ruff check src/app.py",
		"cargo clippy",
		"git show HEAD",
		"git log -1",
		"git branch --show-current",
		"git branch -a",
		"git branch --contains HEAD",
	]) {
		const id = `ro-${nowMs}`;
		tracker.onStart({ toolCallId: id, toolName: "bash", args: { command: cmd } });
		tracker.onEnd({ toolCallId: id, toolName: "bash", isError: false });
		assert.equal(tracker.getLastMutatingBashAt(), stableBefore, `expected ${cmd} not to advance lastMutatingBashAt`);
	}
});

test("startRpcWorker detects post-test git checkout revert via postEditHashes even when git diff is empty", async () => {
	const repoDir = await mkdtemp(path.join(os.tmpdir(), "rpc-git-revert-"));
	const runDir = await mkdtemp(path.join(os.tmpdir(), "rpc-git-revert-run-"));
	try {
		await initGitRepo(repoDir);

		const { spawnRpc, spawned } = createFakeRpcSpawner();
		let settledPayload: RpcSettledPayload | undefined;

		startRpcWorker({
			runId: "run-post-test-revert",
			runDir,
			command: "pi",
			args: ["--mode", "rpc"],
			cwd: repoDir,
			env: { PI_SUBAGENT_ROLE: "coder" },
			role: "coder",
			initialPrompt: "edit, test, then revert via git checkout",
			spawnRpc,
			onSettled: (payload) => {
				settledPayload = payload;
			},
		});

		await waitFor(() => spawned.length === 1 && spawned[0]!.child.commands.length >= 2);
		const child = spawned[0]!.child;

		// 1. Edit src/app.ts via edit tool (0 -> 1)
		child.emitRecord({
			type: "tool_execution_start",
			toolCallId: "e1",
			toolName: "edit",
			args: { path: "src/app.ts", oldText: "export const a = 1;", newText: "export const a = 99;" },
		});
		await writeFile(path.join(repoDir, "src/app.ts"), "export const a = 99;\nexport const b = 2;\n", "utf8");
		child.emitRecord({ type: "tool_execution_end", toolCallId: "e1", toolName: "edit", isError: false });

		await new Promise((r) => setTimeout(r, 15));

		// 2. Passing test
		child.emitRecord({
			type: "tool_execution_start",
			toolCallId: "b-test",
			toolName: "bash",
			args: { command: "node --test" },
		});
		child.emitRecord({ type: "tool_execution_end", toolCallId: "b-test", toolName: "bash", isError: false });

		await new Promise((r) => setTimeout(r, 15));

		// 3. Revert src/app.ts back to HEAD via git checkout (git diff is now empty!)
		child.emitRecord({
			type: "tool_execution_start",
			toolCallId: "b-revert",
			toolName: "bash",
			args: { command: "git checkout -- src/app.ts" },
		});
		await git(repoDir, "checkout", "--", "src/app.ts");
		child.emitRecord({ type: "tool_execution_end", toolCallId: "b-revert", toolName: "bash", isError: false });

		child.emitRecord({
			type: "agent_end",
			messages: [{ role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "stop" }],
		});
		child.emitRecord({ type: "agent_settled", aborted: false });

		await waitFor(() => settledPayload !== undefined);

		const testCmdAt = settledPayload?.activitySummary?.passedCommands.find((c) => c.command === "node --test")?.at;
		assert.ok(testCmdAt, "expected node --test timestamp");
		const appEntry = settledPayload?.activitySummary?.editedFiles.find((f) => f.path.replace(/\\/g, "/") === "src/app.ts");
		assert.ok(appEntry, "expected src/app.ts in editedFiles");
		assert.ok(
			appEntry.lastEditAt > testCmdAt,
			`expected postEditHash mismatch on revert to bump lastEditAt (${appEntry.lastEditAt}) > testCmdAt (${testCmdAt})`,
		);

		const state = createDelegationState();
		const { config: cfg } = readDelegationConfig(repoDir);
		recordChildSettled(
			state,
			cfg,
			{
				runId: "run-post-test-revert",
				status: "completed",
				cwd: repoDir,
				role: "coder",
				activitySummary: settledPayload?.activitySummary,
				finishedAt: Date.now(),
			},
			null,
			repoDir,
		);
		assert.equal(state.testsVerified, false, "post-test revert must invalidate testsVerified");
	} finally {
		await rm(repoDir, { recursive: true, force: true });
		await rm(runDir, { recursive: true, force: true });
	}
});

test("startRpcWorker canonicalizes symlinked options.cwd so editedFiles is not duplicated and testsVerified stays true", async () => {
	const parentDir = await mkdtemp(path.join(os.tmpdir(), "rpc-git-symlink-"));
	const realRepoDir = path.join(parentDir, "real-repo");
	const linkRepoDir = path.join(parentDir, "link-repo");
	const runDir = await mkdtemp(path.join(os.tmpdir(), "rpc-git-symlink-run-"));
	try {
		await mkdir(realRepoDir, { recursive: true });
		await initGitRepo(realRepoDir);
		await symlink(realRepoDir, linkRepoDir);

		const { spawnRpc, spawned } = createFakeRpcSpawner();
		let settledPayload: RpcSettledPayload | undefined;

		startRpcWorker({
			runId: "run-symlink-cwd",
			runDir,
			command: "pi",
			args: ["--mode", "rpc"],
			cwd: linkRepoDir,
			env: { PI_SUBAGENT_ROLE: "coder" },
			role: "coder",
			initialPrompt: "edit src/app.ts and run node --test",
			spawnRpc,
			onSettled: (payload) => {
				settledPayload = payload;
			},
		});

		await waitFor(() => spawned.length === 1 && spawned[0]!.child.commands.length >= 2);
		const child = spawned[0]!.child;

		child.emitRecord({
			type: "tool_execution_start",
			toolCallId: "e1",
			toolName: "edit",
			args: { path: "src/app.ts", oldText: "export const a = 1;", newText: "export const a = 42;" },
		});
		await writeFile(path.join(linkRepoDir, "src/app.ts"), "export const a = 42;\nexport const b = 2;\n", "utf8");
		child.emitRecord({ type: "tool_execution_end", toolCallId: "e1", toolName: "edit", isError: false });

		await new Promise((r) => setTimeout(r, 15));

		child.emitRecord({
			type: "tool_execution_start",
			toolCallId: "b-test",
			toolName: "bash",
			args: { command: "node --test" },
		});
		child.emitRecord({ type: "tool_execution_end", toolCallId: "b-test", toolName: "bash", isError: false });

		child.emitRecord({
			type: "agent_end",
			messages: [{ role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "stop" }],
		});
		child.emitRecord({ type: "agent_settled", aborted: false });

		await waitFor(() => settledPayload !== undefined);

		const edited = settledPayload?.activitySummary?.editedFiles ?? [];
		assert.equal(edited.length, 1, `expected single editedFiles entry, got ${JSON.stringify(edited)}`);
		assert.equal(edited[0]?.path.replace(/\\/g, "/"), "src/app.ts");

		const state = createDelegationState();
		const { config: cfg } = readDelegationConfig(linkRepoDir);
		recordChildSettled(
			state,
			cfg,
			{
				runId: "run-symlink-cwd",
				status: "completed",
				cwd: linkRepoDir,
				role: "coder",
				activitySummary: settledPayload?.activitySummary,
				finishedAt: Date.now(),
			},
			null,
			linkRepoDir,
		);
		assert.equal(state.testsRequired, true);
		assert.equal(state.testsVerified, true, "symlinked options.cwd must not falsely fail testsVerified");
	} finally {
		await rm(parentDir, { recursive: true, force: true });
		await rm(runDir, { recursive: true, force: true });
	}
});

test("startRpcWorker canonicalizes absolute edit path through symlinked options.cwd so editedFiles is not duplicated and testsVerified stays true", async () => {
	const parentDir = await mkdtemp(path.join(os.tmpdir(), "rpc-git-symlink-abs-"));
	const realRepoDir = path.join(parentDir, "real-repo");
	const linkRepoDir = path.join(parentDir, "link-repo");
	const runDir = await mkdtemp(path.join(os.tmpdir(), "rpc-git-symlink-abs-run-"));
	try {
		await mkdir(realRepoDir, { recursive: true });
		await initGitRepo(realRepoDir);
		await symlink(realRepoDir, linkRepoDir);

		const { spawnRpc, spawned } = createFakeRpcSpawner();
		let settledPayload: RpcSettledPayload | undefined;

		startRpcWorker({
			runId: "run-symlink-abs-path",
			runDir,
			command: "pi",
			args: ["--mode", "rpc"],
			cwd: linkRepoDir,
			env: { PI_SUBAGENT_ROLE: "coder" },
			role: "coder",
			initialPrompt: "edit absolute path inside symlinked cwd and run node --test",
			spawnRpc,
			onSettled: (payload) => {
				settledPayload = payload;
			},
		});

		await waitFor(() => spawned.length === 1 && spawned[0]!.child.commands.length >= 2);
		const child = spawned[0]!.child;

		const absLinkAppPath = path.join(linkRepoDir, "src/app.ts");
		child.emitRecord({
			type: "tool_execution_start",
			toolCallId: "e1",
			toolName: "edit",
			args: { path: absLinkAppPath, oldText: "export const a = 1;", newText: "export const a = 42;" },
		});
		await writeFile(absLinkAppPath, "export const a = 42;\nexport const b = 2;\n", "utf8");
		child.emitRecord({ type: "tool_execution_end", toolCallId: "e1", toolName: "edit", isError: false });

		await new Promise((r) => setTimeout(r, 15));

		child.emitRecord({
			type: "tool_execution_start",
			toolCallId: "b-test",
			toolName: "bash",
			args: { command: "node --test" },
		});
		child.emitRecord({ type: "tool_execution_end", toolCallId: "b-test", toolName: "bash", isError: false });

		child.emitRecord({
			type: "agent_end",
			messages: [{ role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "stop" }],
		});
		child.emitRecord({ type: "agent_settled", aborted: false });

		await waitFor(() => settledPayload !== undefined);

		const edited = settledPayload?.activitySummary?.editedFiles ?? [];
		assert.equal(edited.length, 1, `expected single editedFiles entry, got ${JSON.stringify(edited)}`);

		const state = createDelegationState();
		const { config: cfg } = readDelegationConfig(linkRepoDir);
		recordChildSettled(
			state,
			cfg,
			{
				runId: "run-symlink-abs-path",
				status: "completed",
				cwd: linkRepoDir,
				role: "coder",
				activitySummary: settledPayload?.activitySummary,
				finishedAt: Date.now(),
			},
			null,
			linkRepoDir,
		);
		assert.equal(state.testsRequired, true);
		assert.equal(state.testsVerified, true, "absolute edit path inside symlinked options.cwd must not falsely fail testsVerified");
	} finally {
		await rm(parentDir, { recursive: true, force: true });
		await rm(runDir, { recursive: true, force: true });
	}
});

async function settleAfterBash(input: {
	repoDir: string;
	command: string;
	isError?: boolean;
	mutate: () => Promise<void>;
}): Promise<RpcSettledPayload | undefined> {
	const runDir = await mkdtemp(path.join(os.tmpdir(), "rpc-git-path-evidence-run-"));
	try {
		const { spawnRpc, spawned } = createFakeRpcSpawner();
		let settledPayload: RpcSettledPayload | undefined;
		startRpcWorker({
			runId: "run-path-evidence",
			runDir,
			command: "pi",
			args: ["--mode", "rpc"],
			cwd: input.repoDir,
			env: { PI_SUBAGENT_ROLE: "coder" },
			role: "coder",
			initialPrompt: "bash mutation",
			spawnRpc,
			onSettled: (payload) => {
				settledPayload = payload;
			},
		});
		await waitFor(() => spawned.length === 1 && spawned[0]!.child.commands.length >= 2);
		const child = spawned[0]!.child;
		child.emitRecord({
			type: "tool_execution_start",
			toolCallId: "b1",
			toolName: "bash",
			args: { command: input.command },
		});
		await input.mutate();
		child.emitRecord({
			type: "tool_execution_end",
			toolCallId: "b1",
			toolName: "bash",
			isError: input.isError ?? false,
		});
		child.emitRecord({
			type: "agent_end",
			messages: [{ role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "stop" }],
		});
		child.emitRecord({ type: "agent_settled", aborted: false });
		await waitFor(() => settledPayload !== undefined);
		return settledPayload;
	} finally {
		await rm(runDir, { recursive: true, force: true });
	}
}

test("startRpcWorker attributes mutating bash changes only to paths named by the command", async () => {
	const repoDir = await mkdtemp(path.join(os.tmpdir(), "rpc-git-path-owned-"));
	try {
		await initGitRepo(repoDir);
		const payload = await settleAfterBash({
			repoDir,
			command: "echo changed >> src/app.ts",
			mutate: async () => {
				await writeFile(path.join(repoDir, "src/app.ts"), "export const a = 2;\nexport const b = 2;\n", "utf8");
				// Concurrent workspace edit by another actor, not named by this worker.
				await writeFile(path.join(repoDir, "src/old.ts"), "export const oldVal = 99;\n", "utf8");
			},
		});
		const paths = (payload?.activitySummary?.editedFiles ?? []).map((entry) => entry.path.replace(/\\/g, "/"));
		assert.ok(paths.includes("src/app.ts"), `expected command path to be attributed: ${JSON.stringify(paths)}`);
		assert.ok(!paths.includes("src/old.ts"), `unrelated concurrent change must remain unattributed: ${JSON.stringify(paths)}`);
	} finally {
		await rm(repoDir, { recursive: true, force: true });
	}
});

test("startRpcWorker does not attribute unrelated workspace changes from a failed mutating bash command", async () => {
	const repoDir = await mkdtemp(path.join(os.tmpdir(), "rpc-git-path-failed-"));
	try {
		await initGitRepo(repoDir);
		const payload = await settleAfterBash({
			repoDir,
			command: "echo backdoor >> src/app.ts && false",
			isError: true,
			mutate: async () => {
				await writeFile(
					path.join(repoDir, "src/app.ts"),
					"export const a = 1;\nexport const b = 2;\nbackdoor\n",
					"utf8",
				);
				await writeFile(path.join(repoDir, "src/old.ts"), "export const oldVal = 99;\n", "utf8");
			},
		});
		const paths = (payload?.activitySummary?.editedFiles ?? []).map((entry) => entry.path.replace(/\\/g, "/"));
		assert.ok(paths.includes("src/app.ts"), `path evidence from failed command should be attributed: ${JSON.stringify(paths)}`);
		assert.ok(!paths.includes("src/old.ts"), `failed command must not grant blanket attribution: ${JSON.stringify(paths)}`);
	} finally {
		await rm(repoDir, { recursive: true, force: true });
	}
});

test("startRpcWorker leaves workspace changes unattributed when mutating bash has no path evidence", async () => {
	const repoDir = await mkdtemp(path.join(os.tmpdir(), "rpc-git-path-missing-"));
	try {
		await initGitRepo(repoDir);
		const payload = await settleAfterBash({
			repoDir,
			command: "make format",
			mutate: async () => {
				await writeFile(path.join(repoDir, "src/app.ts"), "export const a = 7;\nexport const b = 2;\n", "utf8");
			},
		});
		assert.deepEqual(
			payload?.activitySummary?.editedFiles ?? [],
			[],
			"mutating shell without path evidence must not attribute shared workspace changes",
		);
	} finally {
		await rm(repoDir, { recursive: true, force: true });
	}
});
