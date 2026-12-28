import assert from "node:assert/strict";
import test from "node:test";
import path from "node:path";
import {
	summarizeEvents,
	parseJsonl,
	parseJsonlTolerant,
	aggregateSubagentUsage,
	applySubagentUsage,
	extractSessionIdFromDir,
	extractRecordIdsFromDir,
} from "../../../../tools/bench/lib/events.mjs";
import { loadTasks, selectTasks, renderPrompt } from "../../../../tools/bench/lib/tasks.mjs";
import {
	createIsolatedWorktree,
	captureWorktreeDiff,
	overlayPathsFromRef,
	removeIsolatedWorktree,
} from "../../../../tools/bench/lib/worktree.mjs";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";

const REPO_ROOT = path.resolve(import.meta.dirname, "../../../..");

test("summarizeEvents counts tool calls, durations, usage and the final answer", () => {
	const records = [
		{
			type: "message_end",
			message: {
				role: "assistant",
				content: [{ type: "toolCall", name: "bash", arguments: { command: "echo hi" } }],
				usage: { totalTokens: 100, cost: { total: 0.001 } },
			},
		},
		{
			type: "message_end",
			message: { role: "toolResult", toolName: "bash", durationMs: 25, isError: false, content: [] },
		},
		{
			type: "message_end",
			message: {
				role: "assistant",
				content: [{ type: "text", text: "hi" }],
				usage: { totalTokens: 10, cost: { total: 0.0001 } },
			},
		},
		{ type: "turn_end", message: { role: "assistant", usage: { totalTokens: 999 } }, toolResults: [] },
		{ type: "agent_settled", aborted: false },
	];

	const summary = summarizeEvents(records);
	assert.equal(summary.toolCallCount, 1);
	assert.equal(summary.toolCallsByName.bash, 1);
	assert.equal(summary.toolResultCount, 1);
	assert.equal(summary.toolTimeMs, 25);
	assert.equal(summary.longestToolMs, 25);
	assert.equal(summary.tokens, 110);
	assert.ok(Math.abs(summary.cost - 0.0011) < 1e-9);
	assert.equal(summary.turns, 1);
	assert.equal(summary.errors, 0);
	assert.equal(summary.aborted, false);
	assert.equal(summary.finalAnswer, "hi");
	assert.deepEqual(summary.orchestration, {
		subagentSpawns: 0,
		subagentSpawnsByRole: {},
		subagentErrors: 0,
		delegationBlocks: 0,
	});
});

test("summarizeEvents counts an errored tool result and ignores deltas", () => {
	const summary = summarizeEvents([
		{ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "ignored" } },
		{ type: "message_end", message: { role: "toolResult", toolName: "read", durationMs: 3, isError: true } },
		{ type: "agent_settled", aborted: true },
	]);
	assert.equal(summary.toolResultCount, 1);
	assert.equal(summary.errors, 1);
	assert.equal(summary.toolDurations.read, 3);
	assert.equal(summary.aborted, true);
	assert.equal(summary.finalAnswer, "");
});

test("parseJsonl names the line it cannot parse", () => {
	assert.deepEqual(parseJsonl('{"type":"agent_start"}\n\n'), [{ type: "agent_start" }]);
	assert.throws(() => parseJsonl('{"type":"ok"}\nnot json\n'), /line 2/);
});

test("parseJsonlTolerant keeps the complete records before a truncated tail", () => {
	const good = '{"type":"agent_start"}\n{"type":"agent_end"}';
	const cut = `${good}\n{"type":"agent_sett`;
	const parsed = parseJsonlTolerant(cut);
	assert.deepEqual(parsed.records, [{ type: "agent_start" }, { type: "agent_end" }]);
	assert.equal(parsed.truncated, true);
	assert.match(parsed.error ?? "", /line 3/);
	assert.equal(parseJsonlTolerant(good).truncated, false);
});

test("parseJsonlTolerant skips stray non-JSON lines mid-stream with a warning while preserving telemetry", () => {
	const stream = [
		'{"type":"agent_start"}',
		"WARNING: stray non-json log line",
		'{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"ok"}],"usage":{"totalTokens":55,"cost":{"total":0.002}}}}',
		'{"type":"agent_settled","aborted":false}',
	].join("\n");
	const warnings: string[] = [];
	const origWarn = console.warn;
	console.warn = (...args: unknown[]) => warnings.push(args.map(String).join(" "));
	try {
		const parsed = parseJsonlTolerant(stream);
		assert.equal(parsed.truncated, false);
		assert.equal(parsed.records.length, 3);
		const summary = summarizeEvents(parsed.records);
		assert.equal(summary.tokens, 55);
		assert.equal(summary.finalAnswer, "ok");
		assert.ok(warnings.some((w) => w.includes("line 2")), `expected warning mentioning line 2, got: ${warnings.join("; ")}`);
	} finally {
		console.warn = origWarn;
	}
});

test("every task definition loads and the ids are selectable", () => {
	const tasks = loadTasks(path.join(REPO_ROOT, "tools/bench/tasks"));
	// 14 legacy tasks plus the 12 BENCH-02 category fixture tasks. The count is
	// asserted exactly so a task cannot appear or vanish without this line
	// changing with it.
	assert.equal(tasks.length, 26);
	const ids = new Set(tasks.map((task) => task.id));
	assert.equal(ids.size, tasks.length);
	for (const task of tasks) {
		assert.ok(task.repo.length > 0, `${task.id} has no repo`);
		assert.ok(task.timeoutMs > 0, `${task.id} has no timeout`);
		assert.ok(task.prompt.length > 0, `${task.id} has no prompt`);
	}
	assert.deepEqual(selectTasks(tasks, "head-hash").map((task) => task.id), ["head-hash"]);
	assert.throws(() => selectTasks(tasks, "nope"), /unknown task id/);
});

test("renderPrompt substitutes known variables and leaves unknown ones alone", () => {
	assert.equal(renderPrompt("{{gitHead}} {{nope}}", { gitHead: "abc" }), "abc {{nope}}");
});

import { skillsInToolCall } from "../../../../tools/bench/skills.mjs";

test("skillsInToolCall reads a path and a bash command, and deduplicates", () => {
	assert.deepEqual(skillsInToolCall({ name: "read", arguments: { path: "/repo/skills/worktree/SKILL.md" } }), ["worktree"]);
	assert.deepEqual(
		skillsInToolCall({ name: "bash", arguments: { command: "cat skills/commit/SKILL.md skills/commit/references/x.md" } }),
		["commit"],
	);
	assert.deepEqual(skillsInToolCall({ name: "read", arguments: { path: "/repo/README.md" } }), []);
	assert.deepEqual(skillsInToolCall({ name: "bash", arguments: { command: "ls skills" } }), []);
});

import { suiteFromAnswer } from "../../../../tools/bench/lib/suite.mjs";


test("suiteFromAnswer separates a completed task from a green suite", () => {
	assert.deepEqual(suiteFromAnswer("Pass: 1133\nFail: 1"), { passed: 1133, failed: 1, green: false });
	assert.deepEqual(suiteFromAnswer("**Passed:** 1132\n**Failed:** 2"), { passed: 1132, failed: 2, green: false });
	assert.deepEqual(suiteFromAnswer("1134 pass, 0 fail"), { passed: 1134, failed: 0, green: true });
	assert.equal(suiteFromAnswer("0 passed, 1134 failed").green, false);
	assert.equal(suiteFromAnswer("I ran the suite."), null);
});

test("summarizeEvents counts subagent spawns by role including tasks arrays and unspecified", () => {
	const summary = summarizeEvents([
		{
			type: "message_end",
			message: {
				role: "assistant",
				content: [
					{ type: "toolCall", name: "subagent", arguments: { role: "explore", task: "find files" } },
					{ type: "toolCall", name: "subagent", arguments: { task: "no role given" } },
					{
						type: "toolCall",
						name: "subagent",
						arguments: {
							tasks: [
								{ role: "coder", task: "edit a" },
								{ role: "coder", task: "edit b" },
								{ task: "missing role" },
							],
						},
					},
					{ type: "toolCall", name: "bash", arguments: { command: "ls" } },
				],
			},
		},
	]);

	assert.deepEqual(summary.orchestration, {
		subagentSpawns: 5,
		subagentSpawnsByRole: {
			explore: 1,
			unspecified: 2,
			coder: 2,
		},
		subagentErrors: 0,
		delegationBlocks: 0,
	});
});

test("summarizeEvents counts subagentErrors and delegationBlocks without double-counting", () => {
	const summary = summarizeEvents([
		{
			type: "message_end",
			message: {
				role: "toolResult",
				toolName: "subagent",
				durationMs: 50,
				isError: true,
				content: [{ type: "text", text: "subagent crashed" }],
			},
		},
		{
			type: "message_end",
			message: {
				role: "toolResult",
				toolName: "subagent",
				durationMs: 20,
				isError: false,
				content: [{ type: "text", text: "ok" }],
			},
		},
		{
			type: "message_end",
			message: {
				role: "toolResult",
				toolName: "edit",
				durationMs: 1,
				isError: true,
				content: [{ type: "text", text: "Delegation policy: edit blocked in enforce mode" }],
			},
		},
		{
			type: "message_end",
			message: {
				role: "toolResult",
				toolName: "write",
				durationMs: 1,
				isError: true,
				content: [{ type: "text", text: "Tool denied by delegation guardrail" }],
			},
		},
		{
			type: "message_end",
			message: {
				role: "toolResult",
				toolName: "write",
				durationMs: 1,
				isError: false,
				content: [{ type: "text", text: "Delegation policy note (not an error)" }],
			},
		},
		{
			type: "custom_message",
			customType: "orchestrator-delegation-gate",
			content: "Delegation gate blocked settle",
		},
		{
			type: "custom",
			customType: "orchestrator-delegation-gate",
			data: { reason: "missing review" },
		},
		{
			type: "custom",
			customType: "orchestrator-gate",
			data: { action: "block", reason: "unverified" },
		},
		{
			type: "custom_message",
			customType: "orchestrator-gate",
			data: { verdict: "denied" },
		},
		{
			type: "custom",
			customType: "orchestrator-gate",
			data: { action: "settle" },
		},
		// Real gate.ts decision: "continue" (blocked) vs "report" (not blocked)
		{
			type: "custom",
			customType: "orchestrator-gate",
			data: { version: 1, decision: "continue", kind: "verify" },
		},
		{
			type: "custom",
			customType: "orchestrator-gate",
			data: { version: 1, decision: "report", kind: "verify" },
		},
		// pi --mode json wire-format: entry_appended
		{
			type: "entry_appended",
			entry: {
				type: "custom",
				customType: "orchestrator-gate",
				data: { version: 1, decision: "continue" },
			},
		},
		{
			type: "entry_appended",
			entry: {
				type: "custom_message",
				customType: "orchestrator-delegation-gate",
				content: "Blocked by delegation gate",
			},
		},
		{
			type: "entry_appended",
			entry: {
				type: "custom",
				customType: "orchestrator-gate",
				data: { version: 1, decision: "report" },
			},
		},
		// pi --mode json wire-format: message_end with role: "custom"
		{
			type: "message_end",
			message: {
				role: "custom",
				customType: "orchestrator-delegation-gate",
				content: [{ type: "text", text: "Delegation gate" }],
			},
		},
		{
			type: "message_end",
			message: {
				role: "custom",
				customType: "orchestrator-gate",
				data: { decision: "continue" },
			},
		},
		{
			type: "message_end",
			message: {
				role: "custom",
				customType: "orchestrator-gate",
				data: { decision: "report" },
			},
		},
	]);

	assert.equal(summary.orchestration.subagentErrors, 1);
	assert.equal(summary.orchestration.delegationBlocks, 11);
});

test("summarizeEvents counts codemode nestedCalls for single subagent, tasks[], errors, and delegation blocks", () => {
	const summary = summarizeEvents([
		// 1. Single subagent via message.nestedCalls.calls (pi --mode json format)
		{
			type: "message_end",
			message: {
				role: "toolResult",
				toolName: "codemode",
				durationMs: 120,
				isError: false,
				nestedCalls: {
					calls: [
						{ id: "c1", name: "subagent", arguments: { role: "explore", task: "find" }, status: "ok" },
						{ id: "c2", name: "read", arguments: { path: "a.ts" }, status: "ok" },
					],
					complete: true,
				},
			},
		},
		// 2. Batch tasks[] subagent via details.calls with JSON string args
		{
			type: "message_end",
			message: {
				role: "toolResult",
				toolName: "codemode",
				durationMs: 250,
				isError: false,
				details: {
					calls: [
						{
							id: "c3",
							name: "subagent",
							args: JSON.stringify({
								tasks: [
									{ role: "coder", task: "edit a" },
									{ role: "reviewer", task: "review a" },
								],
							}),
							status: "ok",
						},
					],
				},
			},
		},
		// 3. Errored nested subagent call (subagentErrors incremented)
		{
			type: "message_end",
			message: {
				role: "toolResult",
				toolName: "codemode",
				durationMs: 40,
				isError: false,
				nestedCalls: {
					calls: [
						{
							id: "c4",
							name: "subagent",
							arguments: { role: "coder", task: "broken" },
							status: "error",
							error: "Validation failed",
						},
					],
					complete: true,
				},
			},
		},
		// 4. Nested call errored with delegation block text (delegationBlocks incremented, no double-count)
		{
			type: "message_end",
			message: {
				role: "toolResult",
				toolName: "codemode",
				durationMs: 5,
				isError: true,
				content: [{ type: "text", text: "Script error: Delegation policy: edit blocked in enforce mode" }],
				nestedCalls: {
					calls: [
						{
							id: "c5",
							name: "edit",
							arguments: { path: "x.ts" },
							status: "error",
							error: "Delegation policy: edit blocked in enforce mode",
						},
					],
					complete: true,
				},
			},
		},
	]);

	assert.deepEqual(summary.orchestration, {
		subagentSpawns: 4,
		subagentSpawnsByRole: {
			explore: 1,
			coder: 2,
			reviewer: 1,
		},
		subagentErrors: 1,
		delegationBlocks: 1,
	});
});

test("summarizeEvents recovers role from truncated details.calls args JSON string preview", () => {
	const summary = summarizeEvents([
		{
			type: "message_end",
			message: {
				role: "toolResult",
				toolName: "codemode",
				durationMs: 100,
				isError: false,
				details: {
					calls: [
						{
							id: "t1",
							name: "subagent",
							args: '{"role":"coder","task":"very long prompt that gets truncated around 200 chars...',
							status: "ok",
						},
						{
							id: "t2",
							name: "subagent",
							args: '{"tasks":[{"role":"explore","task":"a"},{"role":"reviewer","task":"cut off...',
							status: "ok",
						},
					],
				},
			},
		},
	]);

	assert.deepEqual(summary.orchestration, {
		subagentSpawns: 3,
		subagentSpawnsByRole: {
			coder: 1,
			explore: 1,
			reviewer: 1,
		},
		subagentErrors: 0,
		delegationBlocks: 0,
	});
});

test("summarizeEvents supports session JSONL type: 'message' record format", () => {
	const summary = summarizeEvents([
		{
			type: "message",
			message: {
				role: "assistant",
				content: [
					{ type: "toolCall", name: "subagent", arguments: { role: "oracle", task: "advise" } },
				],
				usage: { totalTokens: 50, cost: { total: 0.002 } },
			},
		},
		{
			type: "message",
			message: {
				role: "toolResult",
				toolName: "subagent",
				durationMs: 30,
				isError: false,
				content: [{ type: "text", text: "done" }],
			},
		},
	]);

	assert.equal(summary.toolCallCount, 1);
	assert.equal(summary.toolResultCount, 1);
	assert.equal(summary.tokens, 50);
	assert.deepEqual(summary.orchestration, {
		subagentSpawns: 1,
		subagentSpawnsByRole: { oracle: 1 },
		subagentErrors: 0,
		delegationBlocks: 0,
	});
});

test("summarizeEvents does not double-count when toolResult carries both nestedCalls and details.calls", () => {
	const summary = summarizeEvents([
		{
			type: "message_end",
			message: {
				role: "toolResult",
				toolName: "codemode",
				durationMs: 80,
				isError: false,
				nestedCalls: {
					calls: [
						{ id: "c1", name: "subagent", arguments: { role: "coder", task: "work" }, status: "ok" },
					],
					complete: true,
				},
				details: {
					calls: [
						{ id: "c1", name: "subagent", args: '{"role":"coder","task":"work"}', status: "ok" },
					],
				},
			},
		},
	]);

	assert.deepEqual(summary.orchestration, {
		subagentSpawns: 1,
		subagentSpawnsByRole: { coder: 1 },
		subagentErrors: 0,
		delegationBlocks: 0,
	});
});

test("summarizeEvents falls back to details.calls args preview when nestedCalls entry has argumentsBytes only", () => {
	const summary = summarizeEvents([
		{
			type: "message_end",
			message: {
				role: "toolResult",
				toolName: "codemode",
				durationMs: 150,
				isError: false,
				nestedCalls: {
					calls: [
						// Matched by id
						{ id: "c1", name: "subagent", argumentsBytes: 4096, status: "ok" },
						// No id: matched by index i when name matches
						{ name: "subagent", argumentsBytes: 2048, status: "ok" },
					],
					complete: true,
				},
				details: {
					calls: [
						{ id: "other", name: "read", args: '{"path":"a.ts"}', status: "ok" },
						{
							name: "subagent",
							args: '{"tasks":[{"role":"reviewer","task":"check..."}]}',
							status: "ok",
						},
						{
							id: "c1",
							name: "subagent",
							args: '{"role":"coder","task":"huge prompt truncated...',
							status: "ok",
						},
					],
				},
			},
		},
	]);

	assert.deepEqual(summary.orchestration, {
		subagentSpawns: 2,
		subagentSpawnsByRole: {
			coder: 1,
			reviewer: 1,
		},
		subagentErrors: 0,
		delegationBlocks: 0,
	});
});

function makeTempDir(prefix: string) {
	return fs.mkdtempSync(path.join(os.tmpdir(), `bench-unit-${prefix}-`));
}

test("loadTasks validates optional isolatedWorktree and baseRef fields", () => {
	const dir = makeTempDir("tasks");
	try {
		fs.writeFileSync(
			path.join(dir, "valid.json"),
			JSON.stringify({
				id: "valid-task",
				repo: ".",
				timeoutMs: 1000,
				prompt: "hi",
				isolatedWorktree: true,
				baseRef: "HEAD",
			}),
		);
		const loaded = loadTasks(dir);
		assert.equal(loaded[0].isolatedWorktree, true);
		assert.equal(loaded[0].baseRef, "HEAD");

		fs.writeFileSync(
			path.join(dir, "default-wt.json"),
			JSON.stringify({
				id: "default-wt",
				repo: ".",
				timeoutMs: 1000,
				prompt: "hi",
			}),
		);
		const loadedDefault = loadTasks(dir);
		const defTask = loadedDefault.find((t: { id: string }) => t.id === "default-wt");
		assert.equal(defTask.isolatedWorktree, false);

		fs.writeFileSync(
			path.join(dir, "bad-wt.json"),
			JSON.stringify({
				id: "bad-wt",
				repo: ".",
				timeoutMs: 1000,
				prompt: "hi",
				isolatedWorktree: "yes",
			}),
		);
		assert.throws(() => loadTasks(dir), /isolatedWorktree must be a boolean/);
		fs.unlinkSync(path.join(dir, "bad-wt.json"));

		fs.writeFileSync(
			path.join(dir, "bad-ref.json"),
			JSON.stringify({
				id: "bad-ref",
				repo: ".",
				timeoutMs: 1000,
				prompt: "hi",
				isolatedWorktree: true,
				baseRef: "   ",
			}),
		);
		assert.throws(() => loadTasks(dir), /baseRef must be a non-empty string/);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("worktree helper creates detached worktree, isolates .venv by default (opt-in symlink), captures diff, and cleans up", () => {
	const repo = makeTempDir("wt-repo");
	const outDir = makeTempDir("wt-out");
	const gitEnv = {
		...process.env,
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_CONFIG_SYSTEM: "/dev/null",
		GIT_AUTHOR_NAME: "test",
		GIT_AUTHOR_EMAIL: "test@example.invalid",
		GIT_COMMITTER_NAME: "test",
		GIT_COMMITTER_EMAIL: "test@example.invalid",
	};
	const git = (cwd: string, ...args: string[]) => {
		const res = spawnSync("git", args, { cwd, encoding: "utf8", env: gitEnv });
		assert.equal(res.status, 0, `git ${args.join(" ")} failed: ${res.stderr}`);
		return res.stdout.trim();
	};
	try {
		git(repo, "init", "-q");
		fs.writeFileSync(path.join(repo, "tracked.txt"), "initial\n");
		git(repo, "add", "tracked.txt");
		git(repo, "commit", "-q", "-m", "init");
		const headSha = git(repo, "rev-parse", "HEAD");
		fs.mkdirSync(path.join(repo, ".venv"));
		fs.writeFileSync(path.join(repo, ".venv", "marker"), "venv\n");

		// Default: .venv is NOT symlinked
		const wt = createIsolatedWorktree(repo, { baseRef: "HEAD" });
		try {
			assert.equal(wt.ref, "HEAD");
			assert.equal(wt.head, headSha);
			assert.ok(fs.existsSync(path.join(wt.path, "tracked.txt")));
			assert.equal(fs.existsSync(path.join(wt.path, ".venv")), false);

			fs.writeFileSync(path.join(wt.path, "tracked.txt"), "edited\n");
			fs.writeFileSync(path.join(wt.path, "untracked.txt"), "new\n");

			const diffPath = path.join(outDir, "cell.diff");
			const diff = captureWorktreeDiff(wt.path, diffPath);
			assert.equal(diff.diffPath, diffPath);
			assert.deepEqual(diff.changedFiles, ["tracked.txt"]);
			assert.deepEqual(diff.untrackedFiles, ["untracked.txt"]);
			const diffText = fs.readFileSync(diffPath, "utf8");
			assert.match(diffText, /\+edited/);
		} finally {
			removeIsolatedWorktree(repo, wt.path);
		}

		// Opt-in: symlinkVenv: true symlinks .venv
		const wtOptIn = createIsolatedWorktree(repo, { baseRef: "HEAD", symlinkVenv: true });
		try {
			assert.ok(fs.lstatSync(path.join(wtOptIn.path, ".venv")).isSymbolicLink());
			assert.equal(fs.readFileSync(path.join(wtOptIn.path, ".venv", "marker"), "utf8"), "venv\n");
		} finally {
			removeIsolatedWorktree(repo, wtOptIn.path);
		}

		// Leading-hyphen baseRef is rejected before invoking git
		assert.throws(() => createIsolatedWorktree(repo, { baseRef: "--upload-pack=evil" }), /leading hyphen|must not start with "-"/i);
		assert.throws(() => overlayPathsFromRef(repo, "-HEAD", ["tracked.txt"]), /leading hyphen|must not start with "-"/i);

		const wtList = git(repo, "worktree", "list", "--porcelain");
		assert.equal(wtList.split("\n").filter((l) => l.startsWith("worktree ")).length, 1);
	} finally {
		fs.rmSync(repo, { recursive: true, force: true });
		fs.rmSync(outDir, { recursive: true, force: true });
	}
});

test("loadTasks validates optional oracleCheck schema and requires isolatedWorktree: true", () => {
	const dir = makeTempDir("oracle-tasks");
	try {
		const validPath = path.join(dir, "valid-oracle.json");
		fs.writeFileSync(
			validPath,
			JSON.stringify({
				id: "valid-oracle",
				repo: ".",
				timeoutMs: 1000,
				prompt: "fix bug",
				isolatedWorktree: true,
				oracleCheck: {
					targetRef: "HEAD",
					overlayPaths: ["tests/oracle.test.mjs"],
					command: "node --test tests/oracle.test.mjs",
					expectExit: 0,
					expectContains: "pass",
					qualityCommand: "echo lint-ok",
				},
			}),
		);
		const loaded = loadTasks(dir);
		assert.equal(loaded.length, 1);
		assert.equal(loaded[0].oracleCheck.targetRef, "HEAD");
		fs.unlinkSync(validPath);

		const badCases: Array<[string, Record<string, unknown>, RegExp]> = [
			[
				"requires-isolated",
				{
					id: "requires-isolated",
					repo: ".",
					timeoutMs: 1000,
					prompt: "hi",
					oracleCheck: { targetRef: "HEAD", overlayPaths: ["a.js"], command: "true" },
				},
				/isolatedWorktree/,
			],
			[
				"empty-target-ref",
				{
					id: "empty-target-ref",
					repo: ".",
					timeoutMs: 1000,
					prompt: "hi",
					isolatedWorktree: true,
					oracleCheck: { targetRef: " ", overlayPaths: ["a.js"], command: "true" },
				},
				/targetRef/,
			],
			[
				"empty-overlay",
				{
					id: "empty-overlay",
					repo: ".",
					timeoutMs: 1000,
					prompt: "hi",
					isolatedWorktree: true,
					oracleCheck: { targetRef: "HEAD", overlayPaths: [], command: "true" },
				},
				/overlayPaths/,
			],
			[
				"abs-overlay",
				{
					id: "abs-overlay",
					repo: ".",
					timeoutMs: 1000,
					prompt: "hi",
					isolatedWorktree: true,
					oracleCheck: { targetRef: "HEAD", overlayPaths: ["/etc/passwd"], command: "true" },
				},
				/overlayPaths/,
			],
			[
				"traversal-overlay",
				{
					id: "traversal-overlay",
					repo: ".",
					timeoutMs: 1000,
					prompt: "hi",
					isolatedWorktree: true,
					oracleCheck: { targetRef: "HEAD", overlayPaths: ["../secret.txt"], command: "true" },
				},
				/overlayPaths/,
			],
			[
				"glob-overlay",
				{
					id: "glob-overlay",
					repo: ".",
					timeoutMs: 1000,
					prompt: "hi",
					isolatedWorktree: true,
					oracleCheck: { targetRef: "HEAD", overlayPaths: ["tests/*.test.js"], command: "true" },
				},
				/overlayPaths/,
			],
			[
				"pathspec-magic-overlay",
				{
					id: "pathspec-magic-overlay",
					repo: ".",
					timeoutMs: 1000,
					prompt: "hi",
					isolatedWorktree: true,
					oracleCheck: { targetRef: "HEAD", overlayPaths: [":(top)a.js"], command: "true" },
				},
				/overlayPaths/,
			],
			[
				"empty-command",
				{
					id: "empty-command",
					repo: ".",
					timeoutMs: 1000,
					prompt: "hi",
					isolatedWorktree: true,
					oracleCheck: { targetRef: "HEAD", overlayPaths: ["a.js"], command: "" },
				},
				/command/,
			],
			[
				"bad-expect-exit",
				{
					id: "bad-expect-exit",
					repo: ".",
					timeoutMs: 1000,
					prompt: "hi",
					isolatedWorktree: true,
					oracleCheck: { targetRef: "HEAD", overlayPaths: ["a.js"], command: "true", expectExit: 1.5 },
				},
				/expectExit/,
			],
			[
				"bad-expect-contains",
				{
					id: "bad-expect-contains",
					repo: ".",
					timeoutMs: 1000,
					prompt: "hi",
					isolatedWorktree: true,
					oracleCheck: { targetRef: "HEAD", overlayPaths: ["a.js"], command: "true", expectContains: ["not-a-str"] },
				},
				/expectContains/,
			],
			[
				"empty-quality",
				{
					id: "empty-quality",
					repo: ".",
					timeoutMs: 1000,
					prompt: "hi",
					isolatedWorktree: true,
					oracleCheck: { targetRef: "HEAD", overlayPaths: ["a.js"], command: "true", qualityCommand: "  " },
				},
				/qualityCommand/,
			],
		];

		for (const [name, payload, pattern] of badCases) {
			const file = path.join(dir, `${name}.json`);
			fs.writeFileSync(file, JSON.stringify(payload));
			assert.throws(() => loadTasks(dir), pattern, `expected ${name} to fail validation`);
			fs.unlinkSync(file);
		}
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("overlayPathsFromRef checks out only specified paths from targetRef into worktree", () => {
	const repo = makeTempDir("overlay-repo");
	const gitEnv = {
		...process.env,
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_CONFIG_SYSTEM: "/dev/null",
		GIT_AUTHOR_NAME: "test",
		GIT_AUTHOR_EMAIL: "test@example.invalid",
		GIT_COMMITTER_NAME: "test",
		GIT_COMMITTER_EMAIL: "test@example.invalid",
	};
	const git = (cwd: string, ...args: string[]) => {
		const res = spawnSync("git", args, { cwd, encoding: "utf8", env: gitEnv });
		assert.equal(res.status, 0, `git ${args.join(" ")} failed: ${res.stderr}`);
		return res.stdout.trim();
	};
	try {
		git(repo, "init", "-q");
		fs.writeFileSync(path.join(repo, "app.txt"), "base-app\n");
		git(repo, "add", "app.txt");
		git(repo, "commit", "-q", "-m", "base");
		const baseSha = git(repo, "rev-parse", "HEAD");

		fs.writeFileSync(path.join(repo, "app.txt"), "target-app\n");
		fs.mkdirSync(path.join(repo, "tests"), { recursive: true });
		fs.writeFileSync(path.join(repo, "tests", "oracle.txt"), "oracle-v2\n");
		git(repo, "add", "app.txt", "tests/oracle.txt");
		git(repo, "commit", "-q", "-m", "target");
		const targetSha = git(repo, "rev-parse", "HEAD");

		const wt = createIsolatedWorktree(repo, { baseRef: baseSha });
		try {
			overlayPathsFromRef(wt.path, targetSha, ["tests/oracle.txt"]);
			assert.equal(fs.readFileSync(path.join(wt.path, "app.txt"), "utf8"), "base-app\n");
			assert.equal(fs.readFileSync(path.join(wt.path, "tests", "oracle.txt"), "utf8"), "oracle-v2\n");
			assert.throws(() => overlayPathsFromRef(wt.path, targetSha, ["tests/missing.txt"]));
		} finally {
			removeIsolatedWorktree(repo, wt.path);
		}
	} finally {
		fs.rmSync(repo, { recursive: true, force: true });
	}
});

test("summarize.mjs --compare aligns cells, detects regressions, computes deltas, and preserves --state", () => {
	const resultsDir = makeTempDir("summarize-compare");
	const summarizeCli = path.join(REPO_ROOT, "tools/bench/summarize.mjs");
	const model = "example/coding-model";
	const encodedModel = encodeURIComponent(model);

	const host = {
		before: { cpuCount: 2, loadavg1: 0.5, procLoadavg: "0.50 0.50 0.50 1/100 1" },
		after: { cpuCount: 2, loadavg1: 0.5, procLoadavg: "0.50 0.50 0.50 1/100 1" },
	};
	const protocol = {
		version: 1,
		category: "single-file-bug",
		model,
		arm: "harness",
		runner: "pi",
		snapshot: { treeHash: "a".repeat(40), clean: true },
		promptSha256: "b".repeat(64),
		checkSha256: "c".repeat(64),
		permissions: { runner: "pi", arm: "harness", isolatedWorktree: false, worktree: false, approval: "default", allowDirty: false, envOverrideKeys: [] },
		hostLoad: host,
	};
	const writeCell = (state: string, task: string, payload: Record<string, unknown>) => {
		const dir = path.join(resultsDir, state, encodedModel);
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(path.join(dir, `${task}.json`), JSON.stringify({ arm: "harness", runner: "pi", host, protocol, ...payload }, null, 2));
	};

	try {
		// Create sessions dir to ensure it is skipped
		fs.mkdirSync(path.join(resultsDir, "baseline", "sessions"), { recursive: true });
		fs.writeFileSync(path.join(resultsDir, "baseline", "sessions", "ignore.json"), "{bad json");

		// 1. Legacy cell (no overallPassed, no metrics.orchestration, no cost) -> improves in changed
		writeCell("baseline", "task-improve", {
			schemaVersion: 1,
			cell: { task: "task-improve", model, state: "baseline" },
			startedAt: "2026-12-14T00:00:00.000Z",
			wallMs: 10000,
			timedOut: false,
			metrics: {
				toolCallCount: 4,
				longestToolMs: 500,
				tokens: 1000,
				errors: 1,
			},
			check: { passed: false },
		});
		writeCell("changed", "task-improve", {
			schemaVersion: 1,
			cell: { task: "task-improve", model, state: "changed" },
			startedAt: "2026-12-14T01:00:00.000Z",
			wallMs: 8000,
			timedOut: false,
			metrics: {
				toolCallCount: 3,
				longestToolMs: 400,
				tokens: 800,
				cost: 0.004,
				errors: 0,
				orchestration: { subagentSpawns: 2, subagentErrors: 0, delegationBlocks: 1 },
			},
			check: { passed: true },
			overallPassed: true,
		});

		// 2. Two-stage oracleCheck cell: check.passed is true, overallPassed is false in changed -> REGRESSION
		writeCell("baseline", "task-regress", {
			schemaVersion: 1,
			cell: { task: "task-regress", model, state: "baseline" },
			startedAt: "2026-12-14T00:05:00.000Z",
			wallMs: 20000,
			timedOut: false,
			metrics: {
				toolCallCount: 5,
				longestToolMs: 1000,
				tokens: 2000,
				cost: 0.01,
				errors: 0,
				orchestration: { subagentSpawns: 1, subagentErrors: 0, delegationBlocks: 0 },
			},
			check: { passed: true },
			oracleCheck: { passed: true },
			overallPassed: true,
		});
		writeCell("changed", "task-regress", {
			schemaVersion: 1,
			cell: { task: "task-regress", model, state: "changed" },
			startedAt: "2026-12-14T01:05:00.000Z",
			wallMs: 25500,
			timedOut: false,
			metrics: {
				toolCallCount: 7,
				longestToolMs: 1200,
				tokens: 2500,
				cost: 0.015,
				errors: 1,
				orchestration: { subagentSpawns: 3, subagentErrors: 1, delegationBlocks: 2 },
			},
			check: { passed: true },
			oracleCheck: { passed: false },
			overallPassed: false,
		});

		// 3. Baseline-only cell (passed in baseline -> missingChanged)
		writeCell("baseline", "task-base-only", {
			schemaVersion: 1,
			cell: { task: "task-base-only", model, state: "baseline" },
			wallMs: 5000,
			timedOut: false,
			metrics: { toolCallCount: 1, longestToolMs: 100, tokens: 300, cost: 0.001, errors: 0 },
			check: { passed: true },
			overallPassed: true,
		});

		// 3b. Baseline-only cell that failed in baseline -> NOT in missingChanged
		writeCell("baseline", "task-base-only-fail", {
			schemaVersion: 1,
			cell: { task: "task-base-only-fail", model, state: "baseline" },
			wallMs: 5000,
			timedOut: false,
			metrics: { toolCallCount: 1, longestToolMs: 100, tokens: 300, cost: 0.001, errors: 0 },
			check: { passed: false },
			overallPassed: false,
		});

		// 4. Changed-only cell
		writeCell("changed", "task-chg-only", {
			schemaVersion: 1,
			cell: { task: "task-chg-only", model, state: "changed" },
			wallMs: 6000,
			timedOut: false,
			metrics: { toolCallCount: 2, longestToolMs: 150, tokens: 400, cost: 0.002, errors: 0 },
			check: { passed: true },
			overallPassed: true,
		});

		// Mutually exclusive --state and --compare must fail
		const conflict = spawnSync(
			"node",
			[summarizeCli, "--state", "baseline", "--compare", "baseline", "changed", "--results-dir", resultsDir],
			{ encoding: "utf8" },
		);
		assert.notEqual(conflict.status, 0);
		assert.match(conflict.stderr, /mutually exclusive/i);

		// Run --compare with default --out (exits non-zero because zeroRegressionGate is false)
		const cmp = spawnSync(
			"node",
			[summarizeCli, "--compare", "baseline", "changed", "--results-dir", resultsDir],
			{ encoding: "utf8" },
		);
		assert.equal(cmp.status, 1, `expected exit 1 when zeroRegressionGate is false, got ${cmp.status}`);

		const jsonPath = path.join(resultsDir, "compare-baseline-vs-changed.json");
		const mdPath = path.join(resultsDir, "compare-baseline-vs-changed.md");
		assert.ok(fs.existsSync(jsonPath), "expected compare JSON");
		assert.ok(fs.existsSync(mdPath), "expected compare Markdown");

		const report = JSON.parse(fs.readFileSync(jsonPath, "utf8"));
		assert.equal(report.schemaVersion, 1);
		assert.equal(report.mode, "compare");
		assert.equal(report.baseline, "baseline");
		assert.equal(report.changed, "changed");
		assert.equal(report.zeroRegressionGate, false);
		assert.equal(report.regressions.length, 1);
		assert.equal(report.regressions[0].task, "task-regress");
		assert.equal(report.regressions[0].model, model);

		const byTask = new Map(report.cells.map((c: { task: string }) => [c.task, c]));
		assert.equal(byTask.size, 5);
		assert.equal(report.summary.missingChanged, 1);
		assert.deepEqual(report.missingChanged, [
			{ task: "task-base-only", model, baselinePassed: true },
		]);

		const improve: any = byTask.get("task-improve");
		assert.equal(improve.presence, "both");
		assert.equal(improve.regression, false);
		assert.equal(improve.improvement, true);
		assert.equal(improve.baseline.passed, false);
		assert.equal(improve.changed.passed, true);
		// Acceptance comes first: efficiency is compared only when both outcomes are accepted.
		assert.equal(improve.efficiencyComparable, false);
		assert.equal(improve.delta, null);

		const regress: any = byTask.get("task-regress");
		assert.equal(regress.presence, "both");
		assert.equal(regress.regression, true);
		assert.equal(regress.baseline.passed, true);
		assert.equal(regress.changed.passed, false);
		assert.equal(regress.efficiencyComparable, false);
		assert.equal(regress.delta, null);

		const baseOnly: any = byTask.get("task-base-only");
		assert.equal(baseOnly.presence, "baseline-only");
		assert.equal(baseOnly.changed, null);
		assert.equal(baseOnly.delta, null);

		const chgOnly: any = byTask.get("task-chg-only");
		assert.equal(chgOnly.presence, "changed-only");
		assert.equal(chgOnly.baseline, null);
		assert.equal(chgOnly.delta, null);

		const md = fs.readFileSync(mdPath, "utf8");
		assert.match(md, /Zero-regression gate: FAIL/);
		assert.match(md, /## Missing in changed \(passed in baseline\)/);
		assert.match(md, /task-regress/);
		assert.match(md, /task-improve/);
		assert.match(md, /task-base-only/);
		assert.match(md, /task-chg-only/);

		// Custom --out path
		const customOut = path.join(resultsDir, "custom-ab.json");
		const customCmp = spawnSync(
			"node",
			[summarizeCli, "--compare", "baseline", "changed", "--results-dir", resultsDir, "--out", customOut],
			{ encoding: "utf8" },
		);
		assert.equal(customCmp.status, 1, `expected exit 1 when zeroRegressionGate is false, got ${customCmp.status}`);
		assert.ok(fs.existsSync(customOut));
		assert.ok(fs.existsSync(customOut.replace(/\.json$/, ".md")));

		// Existing --state <label> behavior preserved
		const stateRes = spawnSync(
			"node",
			[summarizeCli, "--state", "baseline", "--results-dir", resultsDir],
			{ encoding: "utf8" },
		);
		assert.equal(stateRes.status, 0, stateRes.stderr);
		const stateSummary = JSON.parse(fs.readFileSync(path.join(resultsDir, "baseline", "summary.json"), "utf8"));
		assert.equal(stateSummary.schemaVersion, 1);
		assert.equal(stateSummary.state, "baseline");
		assert.equal(stateSummary.cells.length, 4);
	} finally {
		fs.rmSync(resultsDir, { recursive: true, force: true });
	}
});

test("summarize.mjs --compare reports zeroRegressionGate: false and exits non-zero when baseline cells are missing from changed", () => {
	const resultsDir = makeTempDir("summarize-missing");
	const summarizeCli = path.join(REPO_ROOT, "tools/bench/summarize.mjs");
	const model = "example/coding-model";
	const encodedModel = encodeURIComponent(model);

	try {
		const baseDir = path.join(resultsDir, "baseline", encodedModel);
		const chgDir = path.join(resultsDir, "changed", encodedModel);
		fs.mkdirSync(baseDir, { recursive: true });
		fs.mkdirSync(chgDir, { recursive: true });

		for (const task of ["task-ok", "task-missing-in-changed"]) {
			fs.writeFileSync(
				path.join(baseDir, `${task}.json`),
				JSON.stringify({
					schemaVersion: 1,
					cell: { task, model, state: "baseline" },
					wallMs: 5000,
					timedOut: false,
					metrics: { toolCallCount: 1, longestToolMs: 100, tokens: 100, cost: 0.001, errors: 0 },
					check: { passed: true },
					overallPassed: true,
				}),
			);
		}
		fs.writeFileSync(
			path.join(chgDir, "task-ok.json"),
			JSON.stringify({
				schemaVersion: 1,
				cell: { task: "task-ok", model, state: "changed" },
				wallMs: 5000,
				timedOut: false,
				metrics: { toolCallCount: 1, longestToolMs: 100, tokens: 100, cost: 0.001, errors: 0 },
				check: { passed: true },
				overallPassed: true,
			}),
		);

		const cmp = spawnSync(
			"node",
			[summarizeCli, "--compare", "baseline", "changed", "--results-dir", resultsDir],
			{ encoding: "utf8" },
		);
		assert.equal(cmp.status, 1, `expected exit 1 when baseline cells are missing from changed, got ${cmp.status}`);
		const report = JSON.parse(fs.readFileSync(path.join(resultsDir, "compare-baseline-vs-changed.json"), "utf8"));
		assert.equal(report.zeroRegressionGate, false);
		assert.equal(report.summary.regressions, 0);
		assert.equal(report.summary.baselineOnlyCells, 1);
		const md = fs.readFileSync(path.join(resultsDir, "compare-baseline-vs-changed.md"), "utf8");
		assert.match(md, /Zero-regression gate: FAIL/);
	} finally {
		fs.rmSync(resultsDir, { recursive: true, force: true });
	}
});

test("summarize.mjs --compare reports zeroRegressionGate: true when no regressions exist", () => {
	const resultsDir = makeTempDir("summarize-pass");
	const summarizeCli = path.join(REPO_ROOT, "tools/bench/summarize.mjs");
	const model = "example/coding-model";
	const encodedModel = encodeURIComponent(model);

	try {
		const host = {
			before: { cpuCount: 2, loadavg1: 0.5, procLoadavg: "0.50 0.50 0.50 1/100 1" },
			after: { cpuCount: 2, loadavg1: 0.5, procLoadavg: "0.50 0.50 0.50 1/100 1" },
		};
		const protocol = {
			version: 1,
			category: "single-file-bug",
			model,
			arm: "harness",
			runner: "pi",
			snapshot: { treeHash: "a".repeat(40), clean: true },
			promptSha256: "b".repeat(64),
			checkSha256: "c".repeat(64),
			permissions: { runner: "pi", arm: "harness", isolatedWorktree: false, worktree: false, approval: "default", allowDirty: false, envOverrideKeys: [] },
			hostLoad: host,
		};
		for (const state of ["baseline", "changed"]) {
			const dir = path.join(resultsDir, state, encodedModel);
			fs.mkdirSync(dir, { recursive: true });
			fs.writeFileSync(
				path.join(dir, "task-ok.json"),
				JSON.stringify({
					schemaVersion: 1,
					cell: { task: "task-ok", model, state },
					arm: "harness",
					runner: "pi",
					host,
					protocol,
					startedAt: "2026-12-28T00:00:00Z",
					wallMs: 5000,
					timedOut: false,
					metrics: { toolCallCount: 1, longestToolMs: 100, tokens: 100, freshTokens: 60, cachedTokens: 20, outputTokens: 20, cost: 0.001, errors: 0, humanInterventions: 0, rework: 0 },
					check: { passed: true },
					overallPassed: true,
				}),
			);
		}

		const cmp = spawnSync(
			"node",
			[summarizeCli, "--compare", "baseline", "changed", "--results-dir", resultsDir],
			{ encoding: "utf8" },
		);
		assert.equal(cmp.status, 0, cmp.stderr);
		const report = JSON.parse(fs.readFileSync(path.join(resultsDir, "compare-baseline-vs-changed.json"), "utf8"));
		assert.equal(report.zeroRegressionGate, true);
		assert.deepEqual(report.regressions, []);
		const md = fs.readFileSync(path.join(resultsDir, "compare-baseline-vs-changed.md"), "utf8");
		assert.match(md, /Zero-regression gate: PASS/);
	} finally {
		fs.rmSync(resultsDir, { recursive: true, force: true });
	}
});

test("aggregateSubagentUsage + applySubagentUsage aggregates parent, 2 direct children, 1 nested grandchild, and ignores stream.jsonl", () => {
	const root = makeTempDir("subagent-usage");
	try {
		const agentDir = path.join(root, "agent");
		const sessionDir = path.join(root, "sessions", "my-task");
		fs.mkdirSync(sessionDir, { recursive: true });

		const parentId = "parent-uuid-1";
		fs.writeFileSync(
			path.join(sessionDir, `2026-01-01T00-00-00-000Z_${parentId}.jsonl`),
			[
				JSON.stringify({ type: "session", id: parentId }),
				JSON.stringify({
					type: "message",
					message: { role: "assistant", content: [{ type: "text", text: "parent" }], usage: { totalTokens: 100, cost: { total: 0.01 } } },
				}),
			].join("\n") + "\n",
		);

		assert.equal(extractSessionIdFromDir(sessionDir), parentId);

		// Child 1 (header id)
		const child1Id = "child-uuid-1";
		const child1Dir = path.join(agentDir, "subagents", parentId, "run-1", "session");
		fs.mkdirSync(child1Dir, { recursive: true });
		fs.writeFileSync(
			path.join(child1Dir, `2026-01-01T00-00-01-000Z_${child1Id}.jsonl`),
			[
				JSON.stringify({ type: "session", id: child1Id }),
				JSON.stringify({
					type: "message",
					message: { role: "assistant", content: [], usage: { totalTokens: 200, cost: { total: 0.02 } } },
				}),
			].join("\n") + "\n",
		);
		// stream.jsonl in same dir must be ignored
		fs.writeFileSync(
			path.join(child1Dir, "stream.jsonl"),
			JSON.stringify({
				type: "message_end",
				message: { role: "assistant", content: [], usage: { totalTokens: 99999, cost: { total: 99.99 } } },
			}) + "\n",
		);

		// Child 2 (no session header; falls back to filename suffix _<id>.jsonl)
		const child2Id = "child-uuid-2";
		const child2Dir = path.join(agentDir, "subagents", parentId, "run-2", "session");
		fs.mkdirSync(child2Dir, { recursive: true });
		fs.writeFileSync(
			path.join(child2Dir, `2026-01-01T00-00-02-000Z_${child2Id}.jsonl`),
			[
				JSON.stringify({
					type: "message",
					message: { role: "assistant", content: [], usage: { totalTokens: 300, cost: { total: 0.03 } } },
				}),
			].join("\n") + "\n",
		);

		// Grandchild under child2Id
		const grandchildId = "grandchild-uuid-1";
		const grandchildDir = path.join(agentDir, "subagents", child2Id, "run-3", "session");
		fs.mkdirSync(grandchildDir, { recursive: true });
		fs.writeFileSync(
			path.join(grandchildDir, `2026-01-01T00-00-03-000Z_${grandchildId}.jsonl`),
			[
				JSON.stringify({ type: "session", id: grandchildId }),
				JSON.stringify({
					type: "message",
					message: { role: "assistant", content: [], usage: { totalTokens: 50, cost: { total: 0.005 } } },
				}),
			].join("\n") + "\n",
		);

		const subagentUsage = aggregateSubagentUsage({ parentSessionId: parentId, agentDir });
		assert.deepEqual(subagentUsage.subagentTokens, 550);
		assert.ok(Math.abs(subagentUsage.subagentCost - 0.055) < 1e-9);
		assert.equal(subagentUsage.subagentSessionCount, 3);

		const metrics: any = { tokens: 100, cost: 0.01 };
		applySubagentUsage(metrics, subagentUsage);
		assert.equal(metrics.parentTokens, 100);
		assert.equal(metrics.subagentTokens, 550);
		assert.equal(metrics.tokens, 650);
		assert.ok(Math.abs(metrics.parentCost - 0.01) < 1e-9);
		assert.ok(Math.abs(metrics.subagentCost - 0.055) < 1e-9);
		assert.ok(Math.abs(metrics.cost - 0.065) < 1e-9);
		assert.equal(metrics.subagentSessionCount, 3);

		// Calling applySubagentUsage again (e.g. --recheck) must be idempotent
		applySubagentUsage(metrics, subagentUsage);
		assert.equal(metrics.parentTokens, 100);
		assert.equal(metrics.tokens, 650);
		assert.ok(Math.abs(metrics.cost - 0.065) < 1e-9);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test("aggregateSubagentUsage + applySubagentUsage handles zero child sessions and missing dirs", () => {
	const root = makeTempDir("subagent-zero");
	try {
		const agentDir = path.join(root, "agent");
		const subagentUsage = aggregateSubagentUsage({ parentSessionId: "missing-parent", agentDir });
		assert.deepEqual(subagentUsage, { subagentTokens: 0, subagentCost: 0, subagentSessionCount: 0 });

		const metrics: any = { tokens: 120, cost: 0.012 };
		applySubagentUsage(metrics, subagentUsage);
		assert.equal(metrics.parentTokens, 120);
		assert.equal(metrics.subagentTokens, 0);
		assert.equal(metrics.tokens, 120);
		assert.equal(metrics.parentCost, 0.012);
		assert.equal(metrics.subagentCost, 0);
		assert.equal(metrics.cost, 0.012);
		assert.equal(metrics.subagentSessionCount, 0);
		assert.equal(extractSessionIdFromDir(path.join(root, "nonexistent")), null);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test("aggregateSubagentUsage deduplicates copied fork-mode turns across parent, child, and grandchild", () => {
	const root = makeTempDir("subagent-fork-dedup");
	try {
		const agentDir = path.join(root, "agent");
		const sessionDir = path.join(root, "sessions", "fork-task");
		fs.mkdirSync(sessionDir, { recursive: true });

		const parentId = "parent-fork-1";
		const parentEntry1 = {
			type: "message",
			id: "entry-parent-1",
			message: {
				role: "assistant",
				content: [{ type: "text", text: "parent turn 1" }],
				usage: { totalTokens: 1000, cost: { total: 0.1 } },
			},
		};
		const parentEntry2 = {
			type: "message",
			id: "entry-parent-2",
			message: {
				role: "assistant",
				content: [{ type: "text", text: "parent turn 2" }],
				usage: { totalTokens: 500, cost: { total: 0.05 } },
			},
		};
		fs.writeFileSync(
			path.join(sessionDir, `2026-01-01T00-00-00-000Z_${parentId}.jsonl`),
			[JSON.stringify({ type: "session", id: parentId }), JSON.stringify(parentEntry1), JSON.stringify(parentEntry2)].join("\n") + "\n",
		);

		const parentIds = extractRecordIdsFromDir(sessionDir);
		assert.deepEqual([...parentIds].sort(), ["entry-parent-1", "entry-parent-2"]);

		// Fork child copies parent entries verbatim (matching record.id) + adds its own entry
		const childId = "child-fork-1";
		const childDir = path.join(agentDir, "subagents", parentId, "run-1", "session");
		fs.mkdirSync(childDir, { recursive: true });
		const childOwnEntry = {
			type: "message",
			id: "entry-child-1",
			message: {
				role: "assistant",
				content: [{ type: "text", text: "child turn" }],
				usage: { totalTokens: 250, cost: { total: 0.025 } },
			},
		};
		fs.writeFileSync(
			path.join(childDir, `2026-01-01T00-00-01-000Z_${childId}.jsonl`),
			[
				JSON.stringify({ type: "session", id: childId }),
				JSON.stringify(parentEntry1),
				JSON.stringify(parentEntry2),
				JSON.stringify(childOwnEntry),
			].join("\n") + "\n",
		);

		// Fork grandchild copies both parent & child entries (matching record.id) + adds its own entry
		const grandchildId = "grandchild-fork-1";
		const grandchildDir = path.join(agentDir, "subagents", childId, "run-2", "session");
		fs.mkdirSync(grandchildDir, { recursive: true });
		const grandchildOwnEntry = {
			type: "message",
			id: "entry-grandchild-1",
			message: {
				role: "assistant",
				content: [{ type: "text", text: "grandchild turn" }],
				usage: { totalTokens: 75, cost: { total: 0.0075 } },
			},
		};
		fs.writeFileSync(
			path.join(grandchildDir, `2026-01-01T00-00-02-000Z_${grandchildId}.jsonl`),
			[
				JSON.stringify({ type: "session", id: grandchildId }),
				JSON.stringify(parentEntry1),
				JSON.stringify(parentEntry2),
				JSON.stringify(childOwnEntry),
				JSON.stringify(grandchildOwnEntry),
			].join("\n") + "\n",
		);

		// Passing parentSessionDir automatically extracts parent entry IDs and deduplicates across BFS
		const usageViaDir = aggregateSubagentUsage({
			parentSessionId: parentId,
			agentDir,
			parentSessionDir: sessionDir,
		});
		assert.equal(usageViaDir.subagentTokens, 325);
		assert.ok(Math.abs(usageViaDir.subagentCost - 0.0325) < 1e-9);
		assert.equal(usageViaDir.subagentSessionCount, 2);

		// Passing explicit parentEntryIds produces the same deduplicated result
		const usageViaIds = aggregateSubagentUsage({
			parentSessionId: parentId,
			agentDir,
			parentEntryIds: parentIds,
		});
		assert.equal(usageViaIds.subagentTokens, 325);
		assert.ok(Math.abs(usageViaIds.subagentCost - 0.0325) < 1e-9);
		assert.equal(usageViaIds.subagentSessionCount, 2);

		const metrics: any = { tokens: 1500, cost: 0.15 };
		applySubagentUsage(metrics, usageViaDir);
		assert.equal(metrics.parentTokens, 1500);
		assert.equal(metrics.subagentTokens, 325);
		assert.equal(metrics.tokens, 1825);
		assert.ok(Math.abs(metrics.parentCost - 0.15) < 1e-9);
		assert.ok(Math.abs(metrics.subagentCost - 0.0325) < 1e-9);
		assert.ok(Math.abs(metrics.cost - 0.1825) < 1e-9);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});
