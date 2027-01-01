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
	collectSubagentAccounting,
	mergeSubagentAccounting,
	buildCellAccounting,
	evaluateModelVerification,
	totalUsageSignal,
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


// --- wave21-03: captured actual model/accounting metadata ---

test("wave21-03: collects actual parent/worker provider/model, tokens, tools, errors from session paths", () => {
	const root = makeTempDir("accounting-actual");
	try {
		const agentDir = path.join(root, "agent");
		const sessionDir = path.join(root, "sessions", "typo");
		fs.mkdirSync(sessionDir, { recursive: true });
		const parentId = "parent-acc-1";
		const parentRecords = [
			{ type: "session", id: parentId },
			{ type: "model_change", id: "mc-parent", provider: "parent-provider", modelId: "parent-model" },
			{
				type: "message",
				id: "p-assistant",
				message: {
					role: "assistant",
					provider: "parent-provider",
					model: "parent-model",
					content: [{ type: "toolCall", name: "subagent", arguments: { role: "coder", task: "edit" } }],
					usage: { input: 40, output: 10, cacheRead: 50, cacheWrite: 0, totalTokens: 100, cost: { total: 0.01 } },
				},
			},
			{
				type: "usage",
				id: "u-worker",
				kind: "subagent",
				provider: "worker-provider",
				model: "worker-model",
				usage: { input: 10, output: 5, cacheRead: 15, cacheWrite: 0, totalTokens: 30, cost: { total: 0.003 } },
				note: "coder (worker-1)",
			},
		];
		fs.writeFileSync(
			path.join(sessionDir, `2026-01-01T00-00-00-000Z_${parentId}.jsonl`),
			`${parentRecords.map((record) => JSON.stringify(record)).join("\n")}\n`,
		);

		const runDir = path.join(agentDir, "subagents", parentId, "run-1");
		const workerDir = path.join(runDir, "session");
		fs.mkdirSync(workerDir, { recursive: true });
		fs.writeFileSync(path.join(runDir, "brief.json"), JSON.stringify({ roleId: "coder" }));
		const workerRecords = [
			{ type: "session", id: "worker-1" },
			{ type: "model_change", id: "mc-worker", provider: "worker-provider", modelId: "worker-model" },
			{
				type: "message",
				id: "w-assistant",
				message: {
					role: "assistant",
					provider: "worker-provider",
					model: "worker-model",
					content: [{ type: "toolCall", name: "bash", arguments: { command: "node --test" } }],
					usage: { input: 10, output: 5, cacheRead: 15, cacheWrite: 0, totalTokens: 30, cost: { total: 0.003 } },
				},
			},
			{ type: "message", id: "w-result-1", message: { role: "toolResult", toolName: "bash", durationMs: 2, isError: false, content: [] } },
			{ type: "message", id: "w-result-2", message: { role: "toolResult", toolName: "read", durationMs: 1, isError: true, content: [] } },
		];
		fs.writeFileSync(
			path.join(workerDir, `2026-01-01T00-00-01-000Z_worker-1.jsonl`),
			`${workerRecords.map((record) => JSON.stringify(record)).join("\n")}\n`,
		);

		const subagentAccounting: any = collectSubagentAccounting({
			parentSessionId: parentId,
			agentDir,
			parentSessionDir: sessionDir,
		});
		assert.equal(subagentAccounting.workers.length, 1);
		const worker = subagentAccounting.workers[0];
		assert.equal(worker.id, "worker-1");
		assert.equal(worker.role, "coder");
		assert.equal(worker.provider, "worker-provider");
		assert.equal(worker.model, "worker-model");
		assert.equal(worker.identity, "worker-provider/worker-model");
		assert.equal(worker.tokens.totalTokens, 30);
		assert.equal(worker.tokens.freshTokens, 10);
		assert.equal(worker.tokens.cachedTokens, 15);
		assert.equal(worker.tokens.outputTokens, 5);
		assert.equal(worker.toolCalls, 1);
		assert.equal(worker.errors, 1);
		assert.equal(worker.tokensKnown, true);
		assert.equal(worker.missingSession, false);

		const summary: any = summarizeEvents(parentRecords.filter((record) => record.type === "message"));
		assert.equal(summary.observedModels.identity, "parent-provider/parent-model");
		const accounting: any = buildCellAccounting({
			protocolModel: "parent-provider/parent-model",
			summary,
			subagentAccounting,
			captureComplete: true,
		});
		assert.equal(accounting.parent.identity, "parent-provider/parent-model");
		assert.equal(accounting.workers[0].identity, "worker-provider/worker-model");
		assert.equal(accounting.models.verified, false, "different worker model must not verify as same-model");
		assert.equal(accounting.models.status, "mixed");
		assert.ok(accounting.models.mismatchFlags.includes("worker-vs-parent-mismatch"));
		assert.equal(accounting.captureComplete, true);
		assert.equal(accounting.tokens.known, true);
		assert.equal(accounting.tokens.parent, 100);
		assert.equal(accounting.tokens.workers, 30);
		assert.equal(accounting.tokens.total, 130);
		assert.equal(accounting.tokens.observedParentTokens, 100);
		assert.equal(accounting.tokens.observedWorkerTokens, 30);
		assert.equal(subagentAccounting.captureComplete, true);
		assert.equal(accounting.errors.parent, 0);
		assert.equal(accounting.errors.workers, 1);
		assert.equal(accounting.toolCalls.parent, 1);
		assert.equal(accounting.toolCalls.workers, 1);
		assert.deepEqual(totalUsageSignal({ accounting }), { known: true, totalTokens: 130, unknownReasons: [] });
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test("wave21-03: matching parent/worker models verify while missing, malformed, unknown, and legacy accounting stay excluded", () => {
	const root = makeTempDir("accounting-cases");
	try {
		const agentDir = path.join(root, "agent");
		const sessionDir = path.join(root, "sessions", "task");
		fs.mkdirSync(sessionDir, { recursive: true });
		const parentId = "parent-cases";
		fs.writeFileSync(
			path.join(sessionDir, `2026-01-01T00-00-00-000Z_${parentId}.jsonl`),
			`${JSON.stringify({ type: "session", id: parentId })}\n`,
		);
		const parentSummary: any = summarizeEvents([
			{
				type: "message_end",
				message: {
					role: "assistant",
					provider: "same-provider",
					model: "same-model",
					content: [{ type: "toolCall", name: "subagent", arguments: { role: "coder", task: "edit" } }],
					usage: { input: 30, output: 12, cacheRead: 0, cacheWrite: 0, totalTokens: 42, cost: { total: 0.01 } },
				},
			},
		]);
		const emptySub: any = { workers: [], parentSessionModels: null };
		const missing: any = buildCellAccounting({
			protocolModel: "same-provider/same-model",
			summary: parentSummary,
			subagentAccounting: emptySub,
			captureComplete: true,
		});
		assert.equal(missing.models.verified, false);
		assert.equal(missing.models.status, "missing");
		assert.equal(missing.workers.length, 1);
		assert.equal(missing.workers[0].missingSession, true);
		assert.equal(missing.workers[0].provider, null);
		assert.equal(missing.workers[0].model, null, "protocol model must never stand in for a missing worker");
		assert.equal(missing.tokens.known, false);
		assert.equal(missing.tokens.total, null);
		assert.equal(missing.tokens.observedParentTokens, 42);
		assert.equal(missing.tokens.observedWorkerTokens, null, "unknown worker tokens must be null, never zero");
		assert.equal(missing.workers[0].tokens.observedTotalTokens, null);
		assert.deepEqual(totalUsageSignal({ accounting: missing }), {
			known: false,
			totalTokens: null,
			unknownReasons: missing.tokens.unknownReasons,
		});
		assert.ok(missing.tokens.unknownReasons.length > 0);

		// Matching direct worker verifies, and a direct no-worker capture verifies only with a captured parent.
		const runDir = path.join(agentDir, "subagents", parentId, "run-1");
		const workerDir = path.join(runDir, "session");
		fs.mkdirSync(workerDir, { recursive: true });
		fs.writeFileSync(path.join(runDir, "brief.json"), JSON.stringify({ roleId: "coder" }));
		fs.writeFileSync(
			path.join(workerDir, "2026-01-01T00-00-01-000Z_worker-match.jsonl"),
			[
				{ type: "session", id: "worker-match" },
				{
					type: "message",
					id: "w1",
					message: {
						role: "assistant",
						provider: "same-provider",
						model: "same-model",
						content: [{ type: "toolCall", name: "read", arguments: { path: "x" } }],
						usage: { input: 20, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 25, cost: { total: 0.004 } },
					},
				},
			]
				.map((record) => JSON.stringify(record))
				.join("\n") + "\n",
		);
		const matchedSub: any = collectSubagentAccounting({
			parentSessionId: parentId,
			agentDir,
			parentSessionDir: sessionDir,
		});
		const matched: any = buildCellAccounting({
			protocolModel: "same-provider/same-model",
			summary: parentSummary,
			subagentAccounting: matchedSub,
			captureComplete: true,
		});
		assert.equal(matched.models.verified, true);
		assert.equal(matched.models.status, "verified-match");
		assert.deepEqual(matched.models.identities, ["same-provider/same-model"]);
		assert.equal(matched.tokens.total, 67);
		assert.equal(matched.tokens.known, true);

		const directSummary: any = summarizeEvents([
			{
				type: "message_end",
				message: {
					role: "assistant",
					provider: "same-provider",
					model: "same-model",
					content: [{ type: "text", text: "done" }],
					usage: { totalTokens: 10, input: 5, output: 5, cacheRead: 0, cacheWrite: 0, cost: { total: 0.001 } },
				},
			},
		]);
		const direct: any = buildCellAccounting({
			protocolModel: "same-provider/same-model",
			summary: directSummary,
			subagentAccounting: emptySub,
			captureComplete: true,
		});
		assert.equal(direct.models.verified, true);
		assert.equal(direct.workers.length, 0);
		assert.equal(direct.tokens.known, true);
		assert.equal(direct.tokens.observedWorkerTokens, 0, "a proven zero-worker direct run has observed worker tokens 0");
		assert.deepEqual(totalUsageSignal({ accounting: direct }), { known: true, totalTokens: 10, unknownReasons: [] });

		// Malformed / truncated worker transcript is unknown accounting, not a zero or verified result.
		const malformedDir = path.join(agentDir, "subagents", parentId, "run-2", "session");
		fs.mkdirSync(malformedDir, { recursive: true });
		fs.writeFileSync(
			path.join(malformedDir, "2026-01-01T00-00-02-000Z_worker-bad.jsonl"),
			JSON.stringify({ type: "session", id: "worker-bad" }) +
				"\n" +
				JSON.stringify({
					type: "message",
					id: "bad-assistant",
					message: {
						role: "assistant",
						provider: "same-provider",
						model: "same-model",
						content: [{ type: "toolCall", name: "bash", arguments: { command: "echo hi" } }],
						usage: { totalTokens: 9, input: 4, output: 5, cacheRead: 0, cacheWrite: 0, cost: { total: 0.001 } },
					},
				}) +
				'\n{"type":"message","id":"cut-off"',
		);
		const badSub: any = collectSubagentAccounting({
			parentSessionId: parentId,
			agentDir,
			parentSessionDir: sessionDir,
		});
		const badWorker = badSub.workers.find((entry: any) => entry.id === "worker-bad");
		assert.ok(badWorker.malformed || badWorker.truncated);
		assert.equal(badWorker.tokensKnown, false);
		assert.equal(badWorker.tokens.observedTotalTokens, 9, "partial observed worker tokens stay a number");
		assert.equal(badWorker.toolCalls, null);
		assert.equal(badWorker.errors, null);
		assert.equal(badSub.captureComplete, false);
		const bad: any = buildCellAccounting({
			protocolModel: "same-provider/same-model",
			summary: parentSummary,
			subagentAccounting: { workers: [badWorker] },
			captureComplete: true,
		});
		assert.equal(bad.models.verified, false);
		assert.equal(bad.models.status, "unknown");
		assert.ok(bad.models.mismatchFlags.includes("worker-malformed"));
		assert.equal(bad.captureComplete, false);
		assert.equal(bad.tokens.known, false);
		assert.equal(bad.tokens.total, null);
		assert.equal(bad.tokens.observedWorkerTokens, 9);
		assert.deepEqual(totalUsageSignal({ accounting: bad }), {
			known: false,
			totalTokens: null,
			unknownReasons: bad.tokens.unknownReasons,
		});

		// Unknown parent model (no captured model on either side) cannot verify.
		const noModelSummary: any = summarizeEvents([
			{
				type: "message_end",
				message: { role: "assistant", content: [{ type: "text", text: "ok" }], usage: { totalTokens: 3 } },
			},
		]);
		const unknown: any = buildCellAccounting({
			protocolModel: "same-provider/same-model",
			summary: noModelSummary,
			subagentAccounting: { workers: [] },
			captureComplete: true,
		});
		assert.equal(unknown.models.verified, false);
		assert.equal(unknown.models.status, "unknown");
		assert.equal(unknown.parent.identity, null);
		assert.ok(unknown.models.mismatchFlags.includes("parent-model-missing"));

		// Legacy v1 cells without accounting metadata are readable and explicitly excluded.
		const legacy: any = evaluateModelVerification(undefined, "same-provider/same-model");
		assert.equal(legacy.verified, false);
		assert.equal(legacy.status, "legacy-missing");
		assert.ok(legacy.reasons.includes("legacy-missing-accounting"));
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test("wave21-03: fails closed on unavailable, unreadable, and partial worker traces; distinguishes proven zero-worker direct runs", () => {
	const root = makeTempDir("accounting-capture-proof");
	try {
		const writeParent = (name: string, parentId: string, records: any[]) => {
			const sessionDir = path.join(root, name, "sessions");
			fs.mkdirSync(sessionDir, { recursive: true });
			fs.writeFileSync(
				path.join(sessionDir, `2026-01-01T00-00-00-000Z_${parentId}.jsonl`),
				`${records.map((record) => JSON.stringify(record)).join("\n")}\n`,
			);
			return sessionDir;
		};
		const parentRecords = (parentId: string, extraRecords: any[] = []) => [
			{ type: "session", id: parentId },
			{ type: "model_change", id: "mc-parent", provider: "same-provider", modelId: "same-model" },
			{
				type: "message",
				id: "p-assistant",
				message: {
					role: "assistant",
					provider: "same-provider",
					model: "same-model",
					content: [{ type: "text", text: "done" }],
					usage: { input: 6, output: 4, cacheRead: 0, cacheWrite: 0, totalTokens: 10, cost: { total: 0.001 } },
				},
			},
			...extraRecords,
		];
		const directSummary: any = summarizeEvents([
			{
				type: "message_end",
				message: {
					role: "assistant",
					provider: "same-provider",
					model: "same-model",
					content: [{ type: "text", text: "done" }],
					usage: { input: 6, output: 4, cacheRead: 0, cacheWrite: 0, totalTokens: 10, cost: { total: 0.001 } },
				},
			},
		]);

		// Proven zero-worker direct run: complete parent trace and readable agent dir with no child runs.
		const zeroSessionDir = writeParent("zero", "parent-zero", parentRecords("parent-zero"));
		const zeroAgentDir = path.join(root, "zero", "agent");
		fs.mkdirSync(zeroAgentDir, { recursive: true });
		const zeroSub: any = collectSubagentAccounting({
			parentSessionId: "parent-zero",
			agentDir: zeroAgentDir,
			parentSessionDir: zeroSessionDir,
		});
		assert.equal(zeroSub.captureComplete, true);
		assert.deepEqual(zeroSub.captureIssues, []);
		assert.equal(zeroSub.parentTraceAvailable, true);
		assert.equal(zeroSub.workers.length, 0);
		const zeroAccounting: any = buildCellAccounting({
			protocolModel: "same-provider/same-model",
			summary: directSummary,
			subagentAccounting: zeroSub,
			captureComplete: true,
		});
		assert.equal(zeroAccounting.captureComplete, true);
		assert.equal(zeroAccounting.models.verified, true);
		assert.equal(zeroAccounting.tokens.known, true);
		assert.equal(zeroAccounting.tokens.total, 10);
		assert.equal(zeroAccounting.tokens.observedParentTokens, 10);
		assert.equal(zeroAccounting.tokens.observedWorkerTokens, 0);
		assert.deepEqual(totalUsageSignal({ accounting: zeroAccounting }), { known: true, totalTokens: 10, unknownReasons: [] });

		// Unavailable parent trace (missing directory) must not be mistaken for a proven zero-worker run.
		const unavailableSessionDir = path.join(root, "does-not-exist");
		const unavailableSub: any = collectSubagentAccounting({
			parentSessionId: "parent-unavailable",
			agentDir: zeroAgentDir,
			parentSessionDir: unavailableSessionDir,
		});
		assert.equal(unavailableSub.captureComplete, false);
		assert.ok(unavailableSub.captureIssues.includes("parent-session-unavailable"));
		const unavailable: any = buildCellAccounting({
			protocolModel: "same-provider/same-model",
			summary: directSummary,
			subagentAccounting: unavailableSub,
			captureComplete: true,
		});
		assert.equal(unavailable.captureComplete, false);
		assert.equal(unavailable.models.verified, false);
		assert.equal(unavailable.models.status, "unknown");
		assert.ok(unavailable.models.mismatchFlags.includes("capture-incomplete"));
		assert.ok(unavailable.models.mismatchFlags.includes("usage-unknown"));
		assert.equal(unavailable.tokens.known, false);
		assert.equal(unavailable.tokens.total, null);
		assert.equal(unavailable.tokens.observedParentTokens, 10);
		assert.equal(unavailable.tokens.observedWorkerTokens, null, "unavailable worker capture must not store zero");
		assert.deepEqual(totalUsageSignal({ accounting: unavailable }), {
			known: false,
			totalTokens: null,
			unknownReasons: unavailable.tokens.unknownReasons,
		});

		// Unresolved/absent parent session id or agent dir also fails closed.
		const missingIdSub: any = collectSubagentAccounting({
			parentSessionId: null,
			agentDir: zeroAgentDir,
			parentSessionDir: zeroSessionDir,
		});
		assert.equal(missingIdSub.captureComplete, false);
		assert.ok(missingIdSub.captureIssues.includes("parent-session-id-missing"));
		const missingAgentSub: any = collectSubagentAccounting({
			parentSessionId: "parent-zero",
			agentDir: path.join(root, "missing-agent"),
			parentSessionDir: zeroSessionDir,
		});
		assert.equal(missingAgentSub.captureComplete, false);
		assert.ok(missingAgentSub.captureIssues.includes("agent-dir-unavailable"));
		const mergedIncomplete: any = mergeSubagentAccounting([zeroSub, missingAgentSub]);
		assert.equal(mergedIncomplete.captureComplete, false);
		assert.ok(mergedIncomplete.captureIssues.includes("agent-dir-unavailable"));

		// Parent session directory read error (path is a file) fails closed.
		const badParentPath = path.join(root, "parent-is-file");
		fs.writeFileSync(badParentPath, "not a directory\n");
		const badParentSub: any = collectSubagentAccounting({
			parentSessionId: "parent-zero",
			agentDir: zeroAgentDir,
			parentSessionDir: badParentPath,
		});
		assert.equal(badParentSub.captureComplete, false);
		assert.ok(badParentSub.captureIssues.includes("parent-session-unreadable"));
		const badParent: any = buildCellAccounting({
			protocolModel: "same-provider/same-model",
			summary: directSummary,
			subagentAccounting: badParentSub,
			captureComplete: true,
		});
		assert.equal(badParent.tokens.known, false);
		assert.equal(badParent.tokens.total, null);
		assert.equal(badParent.tokens.observedWorkerTokens, null);

		// Run directory partial/missing session and session-dir read errors become explicit missing placeholders.
		const partialAgentDir = path.join(root, "partial", "agent");
		fs.mkdirSync(path.join(partialAgentDir, "subagents", "parent-zero", "run-no-session"), { recursive: true });
		fs.writeFileSync(
			path.join(partialAgentDir, "subagents", "parent-zero", "run-no-session", "brief.json"),
			JSON.stringify({ roleId: "coder" }),
		);
		const badRunDir = path.join(partialAgentDir, "subagents", "parent-zero", "run-session-file");
		fs.mkdirSync(badRunDir, { recursive: true });
		fs.writeFileSync(path.join(badRunDir, "session"), "not a directory\n");
		const partialSub: any = collectSubagentAccounting({
			parentSessionId: "parent-zero",
			agentDir: partialAgentDir,
			parentSessionDir: zeroSessionDir,
		});
		assert.equal(partialSub.captureComplete, false);
		assert.ok(partialSub.captureIssues.includes("worker-session-unavailable"));
		assert.ok(partialSub.captureIssues.includes("worker-session-unreadable"));
		assert.equal(partialSub.workers.length, 2);
		for (const worker of partialSub.workers) {
			assert.equal(worker.missingSession, true);
			assert.equal(worker.source, "missing");
			assert.equal(worker.tokens.known, false);
			assert.equal(worker.tokens.observedTotalTokens, null);
			assert.equal(worker.provider, null);
			assert.equal(worker.model, null);
		}
		const partial: any = buildCellAccounting({
			protocolModel: "same-provider/same-model",
			summary: { ...directSummary, orchestration: { ...directSummary.orchestration, subagentSpawns: 2 } },
			subagentAccounting: partialSub,
			captureComplete: true,
		});
		assert.equal(partial.captureComplete, false);
		assert.equal(partial.models.verified, false);
		assert.equal(partial.models.status, "missing");
		assert.equal(partial.tokens.known, false);
		assert.equal(partial.tokens.total, null);
		assert.equal(partial.tokens.observedWorkerTokens, null);
		assert.deepEqual(totalUsageSignal({ accounting: partial }), {
			known: false,
			totalTokens: null,
			unknownReasons: partial.tokens.unknownReasons,
		});

		// Child JSONL read errors produce a missing placeholder and unknown usage, not a zero-token worker.
		const unreadableAgentDir = path.join(root, "unreadable", "agent");
		const unreadableSessionDir = path.join(unreadableAgentDir, "subagents", "parent-zero", "run-1", "session");
		fs.mkdirSync(unreadableSessionDir, { recursive: true });
		const unreadableFile = path.join(unreadableSessionDir, "2026-01-01T00-00-01-000Z_worker-unreadable.jsonl");
		fs.writeFileSync(unreadableFile, JSON.stringify({ type: "session", id: "worker-unreadable" }) + "\n");
		fs.chmodSync(unreadableFile, 0o000);
		try {
			const unreadableSub: any = collectSubagentAccounting({
				parentSessionId: "parent-zero",
				agentDir: unreadableAgentDir,
				parentSessionDir: zeroSessionDir,
			});
			assert.equal(unreadableSub.captureComplete, false);
			assert.ok(unreadableSub.captureIssues.includes("worker-session-unreadable"));
			assert.equal(unreadableSub.workers.length, 1);
			assert.equal(unreadableSub.workers[0].id, "worker-unreadable");
			assert.equal(unreadableSub.workers[0].missingSession, true);
			assert.equal(unreadableSub.workers[0].tokens.known, false);
			assert.equal(unreadableSub.workers[0].tokens.observedTotalTokens, null);
			const unreadable: any = buildCellAccounting({
				protocolModel: "same-provider/same-model",
				summary: { ...directSummary, orchestration: { ...directSummary.orchestration, subagentSpawns: 1 } },
				subagentAccounting: unreadableSub,
				captureComplete: true,
			});
			assert.equal(unreadable.captureComplete, false);
			assert.equal(unreadable.models.verified, false);
			assert.equal(unreadable.tokens.known, false);
			assert.equal(unreadable.tokens.total, null);
			assert.equal(unreadable.tokens.observedWorkerTokens, null);
		} finally {
			fs.chmodSync(unreadableFile, 0o644);
		}

		// Unknown parent total usage keeps observed parent tokens nullable rather than zero.
		const missingParentUsageSummary: any = summarizeEvents([
			{
				type: "message_end",
				message: {
					role: "assistant",
					provider: "same-provider",
					model: "same-model",
					content: [{ type: "text", text: "done" }],
					usage: { input: 6, output: 4 },
				},
			},
		]);
		assert.equal(missingParentUsageSummary.usageAccounting.known, false);
		assert.equal(missingParentUsageSummary.usageAccounting.observedTokens, null);
		const missingParentUsage: any = buildCellAccounting({
			protocolModel: "same-provider/same-model",
			summary: missingParentUsageSummary,
			subagentAccounting: zeroSub,
			captureComplete: true,
		});
		assert.equal(missingParentUsage.tokens.known, false);
		assert.equal(missingParentUsage.tokens.parent, null);
		assert.equal(missingParentUsage.tokens.observedParentTokens, null);
		assert.equal(missingParentUsage.tokens.observedWorkerTokens, 0);
		assert.deepEqual(totalUsageSignal({ accounting: missingParentUsage }), {
			known: false,
			totalTokens: null,
			unknownReasons: ["parent-usage-unknown"],
		});
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test("wave21 predispatch: excludes a proven single fork-handoff rejection and its empty run directory without hiding errors", () => {
	const root = makeTempDir("predispatch-real-shape");
	try {
		const agentDir = path.join(root, "agent");
		const sessionDir = path.join(root, "sessions", "feature-cache");
		fs.mkdirSync(sessionDir, { recursive: true });
		const parentId = "parent-predispatch-1";
		const exactError =
			"fork inheritance requires a structured justification recorded by the user through an interactive UI.";
		const workerModel = "opencode-go/deepseek-v4.1-flash";
		const parentModel = "openai-codex/gpt-6.3-astra";
		const parentRecords: any[] = [
			{ type: "session", id: parentId },
			{ type: "model_change", id: "mc-parent", provider: "openai-codex", modelId: "gpt-6.3-astra" },
			{
				type: "message",
				id: "p-assistant",
				message: {
					role: "assistant",
					provider: "openai-codex",
					model: "gpt-6.3-astra",
					content: [
						{ type: "toolCall", id: "call-explore", name: "subagent", arguments: { role: "explore", task: "explore" } },
						{
							type: "toolCall",
							id: "call-rejected",
							name: "subagent",
							arguments: { role: "coder", handoff: "fork", task: "rejected work" },
						},
						{ type: "toolCall", id: "call-coder", name: "subagent", arguments: { role: "coder", task: "edit" } },
						{
							type: "toolCall",
							id: "call-security",
							name: "subagent",
							arguments: { role: "security-reviewer", task: "review" },
						},
						{ type: "toolCall", id: "call-code", name: "codemode", arguments: {} },
						{ type: "text", text: "done" },
					],
					usage: { input: 60, output: 40, cacheRead: 0, cacheWrite: 0, totalTokens: 100, cost: { total: 0.01 } },
				},
			},
			{
				type: "message",
				id: "r-explore",
				message: {
					role: "toolResult",
					toolCallId: "call-explore",
					toolName: "subagent",
					details: { id: "worker-explore", runDir: "/tmp/worker-explore" },
					isError: false,
					content: [{ type: "text", text: "started" }],
				},
			},
			{
				type: "message",
				id: "r-rejected",
				message: {
					role: "toolResult",
					toolCallId: "call-rejected",
					toolName: "subagent",
					details: {},
					isError: true,
					content: [{ type: "text", text: exactError }],
				},
			},
			{
				type: "message",
				id: "r-coder",
				message: {
					role: "toolResult",
					toolCallId: "call-coder",
					toolName: "subagent",
					details: { id: "worker-coder" },
					isError: false,
					content: [{ type: "text", text: "started" }],
				},
			},
			{
				type: "message",
				id: "r-security",
				message: {
					role: "toolResult",
					toolCallId: "call-security",
					toolName: "subagent",
					details: { id: "worker-security" },
					isError: false,
					content: [{ type: "text", text: "started" }],
				},
			},
			{
				type: "message",
				id: "r-code",
				message: {
					role: "toolResult",
					toolCallId: "call-code",
					toolName: "codemode",
					isError: true,
					content: [{ type: "text", text: "workflow denied" }],
				},
			},
		];
		fs.writeFileSync(
			path.join(sessionDir, `2026-01-01T00-00-00-000Z_${parentId}.jsonl`),
			`${parentRecords.map((record) => JSON.stringify(record)).join("\n")}\n`,
		);
		const writeWorker = (runId: string, role: string, totalTokens: number) => {
			const runDir = path.join(agentDir, "subagents", parentId, runId);
			const workerSession = path.join(runDir, "session");
			fs.mkdirSync(workerSession, { recursive: true });
			fs.writeFileSync(path.join(runDir, "brief.json"), JSON.stringify({ roleId: role }));
			const records = [
				{ type: "session", id: runId },
				{ type: "model_change", id: `mc-${runId}`, provider: "opencode-go", modelId: "deepseek-v4.1-flash" },
				{
					type: "message",
					id: `m-${runId}`,
					message: {
						role: "assistant",
						provider: "opencode-go",
						model: "deepseek-v4.1-flash",
						content: [{ type: "text", text: "done" }],
						usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens, cost: { total: 0.001 } },
					},
				},
			];
			fs.writeFileSync(
				path.join(workerSession, `2026-01-01T00-00-00-000Z_${runId}.jsonl`),
				`${records.map((record) => JSON.stringify(record)).join("\n")}\n`,
			);
		};
		writeWorker("worker-explore", "explore", 300);
		writeWorker("worker-coder", "coder", 400);
		writeWorker("worker-security", "security-reviewer", 500);
		// Real-shape rejected pre-dispatch run directory: only an empty session/ directory.
		fs.mkdirSync(path.join(agentDir, "subagents", parentId, "rejected-run", "session"), { recursive: true });

		const summary: any = summarizeEvents(parentRecords);
		assert.equal(summary.orchestration.subagentSpawns, 4, "raw subagent tool-call spawn attempts are preserved");
		assert.equal(summary.orchestration.subagentDispatchedSpawns, 3);
		assert.equal(summary.orchestration.subagentPreDispatchRejections, 1);
		assert.equal(summary.orchestration.subagentErrors, 1, "subagent spawn error count is preserved");
		assert.equal(summary.orchestration.delegationBlocks, 0);
		assert.equal(summary.toolCallsByName.subagent, 4, "tool call count is preserved");
		assert.equal(summary.errors, 2, "parent tool errors are preserved");
		assert.equal(summary.preDispatchRejections.length, 1);
		assert.deepEqual(summary.preDispatchRejections[0], {
			callId: "call-rejected",
			role: "coder",
			evidence: "exact-authoritative-error",
		});

		const subagentAccounting: any = collectSubagentAccounting({
			parentSessionId: parentId,
			agentDir,
			parentSessionDir: sessionDir,
		});
		assert.equal(subagentAccounting.workers.length, 4, "collector still sees the empty directory before proof tie");
		const accounting: any = buildCellAccounting({
			protocolModel: parentModel,
			summary,
			subagentAccounting,
			captureComplete: true,
		});
		assert.equal(accounting.expectedWorkers, 3);
		assert.equal(accounting.workers.length, 3);
		assert.equal(accounting.preDispatchRejections, 1);
		assert.ok(accounting.workers.every((worker: any) => worker.missingSession === false));
		assert.equal(accounting.workerCountMismatch, false);
		assert.equal(accounting.captureComplete, true);
		assert.equal(accounting.tokens.known, true);
		assert.equal(accounting.tokens.parent, 100);
		assert.equal(accounting.tokens.workers, 1200);
		assert.equal(accounting.tokens.total, 1300);
		assert.deepEqual(totalUsageSignal({ accounting }), { known: true, totalTokens: 1300, unknownReasons: [] });
		assert.equal(accounting.errors.parent, 2);
		assert.equal(accounting.errors.subagentSpawnErrors, 1);
		assert.equal(accounting.errors.workers, 0);
		assert.equal(accounting.models.status, "mixed", "authorized parent/worker split is still reported truthfully");
		assert.equal(accounting.models.verified, false);
		assert.equal(accounting.models.sameModelVerified, false);
		assert.ok(accounting.models.mismatchFlags.includes("worker-vs-parent-mismatch"));
		for (const flag of ["worker-session-missing", "worker-model-missing", "capture-incomplete", "usage-unknown"]) {
			assert.equal(accounting.models.mismatchFlags.includes(flag), false, `${flag} must be cleared after proof`);
		}
		assert.equal(accounting.tokens.unknownReasons.length, 0);
		assert.equal(workerModel.endsWith("deepseek-v4.1-flash"), true);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test("wave21 predispatch: excludes exact fork and lineage refusals with known workers and no seed dirs", () => {
	const root = makeTempDir("predispatch-two-denials");
	try {
		const agentDir = path.join(root, "agent");
		const sessionDir = path.join(root, "sessions", "feature-cache");
		fs.mkdirSync(sessionDir, { recursive: true });
		const parentId = "parent-predispatch-2";
		const forkError = "fork inheritance requires a structured justification recorded by the user through an interactive UI.";
		const lineageError =
			"lineage inheritance requires a structured justification recorded by the user through an interactive UI.";
		const parentModel = "openai-codex/gpt-6.3-astra";
		const workerModel = "opencode-go/deepseek-v4.1-flash";
		const workerSpecs = [
			{ callId: "call-coder-1", runId: "worker-coder-1", role: "coder", totalTokens: 300 },
			{ callId: "call-security-1", runId: "worker-security-1", role: "security-reviewer", totalTokens: 500 },
			{ callId: "call-coder-2", runId: "worker-coder-2", role: "coder", totalTokens: 700 },
			{ callId: "call-security-2", runId: "worker-security-2", role: "security-reviewer", totalTokens: 900 },
			{ callId: "call-coder-3", runId: "worker-coder-3", role: "coder", totalTokens: 1100 },
		];
		const parentRecords: any[] = [
			{ type: "session", id: parentId },
			{ type: "model_change", id: "mc-parent", provider: "openai-codex", modelId: "gpt-6.3-astra" },
			{
				type: "message",
				id: "p-assistant",
				message: {
					role: "assistant",
					provider: "openai-codex",
					model: "gpt-6.3-astra",
					content: [
						{ type: "toolCall", id: "call-fork-denied", name: "subagent", arguments: { role: "coder", handoff: "fork", task: "fork denied" } },
						{
							type: "toolCall",
							id: "call-lineage-denied",
							name: "subagent",
							arguments: { role: "coder", handoff: "lineage", task: "lineage denied" },
						},
						...workerSpecs.map((spec) => ({
							type: "toolCall",
							id: spec.callId,
							name: "subagent",
							arguments: { role: spec.role, task: `work ${spec.runId}` },
						})),
						{ type: "text", text: "done" },
					],
					usage: { input: 60, output: 40, cacheRead: 0, cacheWrite: 0, totalTokens: 100, cost: { total: 0.01 } },
				},
			},
			{
				type: "message",
				id: "r-fork-denied",
				message: {
					role: "toolResult",
					toolCallId: "call-fork-denied",
					toolName: "subagent",
					details: {},
					isError: true,
					content: [{ type: "text", text: forkError }],
				},
			},
			{
				type: "message",
				id: "r-lineage-denied",
				message: {
					role: "toolResult",
					toolCallId: "call-lineage-denied",
					toolName: "subagent",
					details: {},
					isError: true,
					content: [{ type: "text", text: lineageError }],
				},
			},
			...workerSpecs.map((spec) => ({
				type: "message",
				id: `r-${spec.runId}`,
				message: {
					role: "toolResult",
					toolCallId: spec.callId,
					toolName: "subagent",
					details: { id: spec.runId },
					isError: false,
					content: [{ type: "text", text: "started" }],
				},
			})),
		];
		fs.writeFileSync(
			path.join(sessionDir, `2026-01-01T00-00-00-000Z_${parentId}.jsonl`),
			`${parentRecords.map((record) => JSON.stringify(record)).join("\n")}\n`,
		);
		for (const spec of workerSpecs) {
			const runDir = path.join(agentDir, "subagents", parentId, spec.runId);
			const workerSession = path.join(runDir, "session");
			fs.mkdirSync(workerSession, { recursive: true });
			fs.writeFileSync(path.join(runDir, "brief.json"), JSON.stringify({ roleId: spec.role }));
			const records = [
				{ type: "session", id: spec.runId },
				{ type: "model_change", id: `mc-${spec.runId}`, provider: "opencode-go", modelId: "deepseek-v4.1-flash" },
				{
					type: "message",
					id: `m-${spec.runId}`,
					message: {
						role: "assistant",
						provider: "opencode-go",
						model: "deepseek-v4.1-flash",
						content: [{ type: "text", text: "done" }],
						usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: spec.totalTokens, cost: { total: 0.001 } },
					},
				},
			];
			fs.writeFileSync(
				path.join(workerSession, `2026-01-01T00-00-00-000Z_${spec.runId}.jsonl`),
				`${records.map((record) => JSON.stringify(record)).join("\n")}\n`,
			);
		}

		const summary: any = summarizeEvents(parentRecords);
		assert.equal(summary.orchestration.subagentSpawns, 7, "all seven tool calls stay counted");
		assert.equal(summary.orchestration.subagentErrors, 2, "both pre-dispatch refusals stay counted as errors");
		assert.equal(summary.orchestration.subagentPreDispatchRejections, 2);
		assert.equal(summary.orchestration.subagentDispatchedSpawns, 5);
		assert.equal(summary.preDispatchRejections.length, 2);
		const rejectionsByCall = new Map(summary.preDispatchRejections.map((entry: any) => [entry.callId, entry]));
		assert.deepEqual(rejectionsByCall.get("call-fork-denied"), {
			callId: "call-fork-denied",
			role: "coder",
			evidence: "exact-authoritative-error",
		});
		assert.deepEqual(rejectionsByCall.get("call-lineage-denied"), {
			callId: "call-lineage-denied",
			role: "coder",
			evidence: "exact-authoritative-error",
		});

		const subagentAccounting: any = collectSubagentAccounting({
			parentSessionId: parentId,
			agentDir,
			parentSessionDir: sessionDir,
		});
		assert.equal(subagentAccounting.workers.length, 5, "denied runs leave no empty seed directories");
		const accounting: any = buildCellAccounting({
			protocolModel: parentModel,
			summary,
			subagentAccounting,
			captureComplete: true,
		});
		assert.equal(accounting.expectedWorkers, 5);
		assert.equal(accounting.workers.length, 5);
		assert.equal(accounting.preDispatchRejections, 2);
		assert.equal(accounting.workerCountMismatch, false);
		assert.equal(accounting.captureComplete, true);
		assert.equal(accounting.tokens.known, true);
		assert.equal(accounting.tokens.parent, 100);
		assert.equal(accounting.tokens.workers, 3500);
		assert.equal(accounting.tokens.total, 3600);
		assert.deepEqual(totalUsageSignal({ accounting }), { known: true, totalTokens: 3600, unknownReasons: [] });
		assert.equal(accounting.errors.parent, 2);
		assert.equal(accounting.errors.subagentSpawnErrors, 2);
		assert.equal(accounting.errors.workers, 0);
		assert.equal(accounting.models.status, "mixed");
		for (const flag of ["worker-session-missing", "worker-model-missing", "capture-incomplete", "usage-unknown", "worker-count-mismatch"]) {
			assert.equal(accounting.models.mismatchFlags.includes(flag), false, `${flag} must stay clear after both refusals are proven`);
		}
		assert.equal(accounting.tokens.unknownReasons.length, 0);
		assert.ok(workerModel.endsWith("deepseek-v4.1-flash"));
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test("wave21 predispatch: near-miss, post-dispatch, ambiguous, malformed, and missing evidence stay unknown", () => {
	const exactError =
		"fork inheritance requires a structured justification recorded by the user through an interactive UI.";
	const baseCall = {
		type: "toolCall",
		id: "call-1",
		name: "subagent",
		arguments: { role: "coder", handoff: "fork", task: "work" },
	};
	const baseResult = {
		role: "toolResult",
		toolCallId: "call-1",
		toolName: "subagent",
		isError: true,
		details: {},
		content: [{ type: "text", text: exactError }],
	};
	const summaryFor = (call: any, results: any[]) =>
		summarizeEvents([
			{ type: "message", id: "assistant", message: { role: "assistant", content: [call] } },
			...results.map((result, index) => ({ type: "message", id: `result-${index}`, message: result })),
		]);
	const cases: Array<{ name: string; call: any; results: any[] }> = [
		{
			name: "near-miss suffix",
			call: baseCall,
			results: [{ ...baseResult, content: [{ type: "text", text: `${exactError} (ignored)` }] }],
		},
		{
			name: "near-miss prefix",
			call: baseCall,
			results: [{ ...baseResult, content: [{ type: "text", text: `Error: ${exactError}` }] }],
		},
		{
			name: "unrelated text",
			call: baseCall,
			results: [{ ...baseResult, content: [{ type: "text", text: "subagent crashed" }] }],
		},
		{
			name: "lineage handoff",
			call: { ...baseCall, arguments: { ...baseCall.arguments, handoff: "lineage" } },
			results: [baseResult],
		},
		{
			name: "fork call with lineage error",
			call: baseCall,
			results: [{ ...baseResult, content: [{ type: "text", text: "lineage inheritance requires a structured justification recorded by the user through an interactive UI." }] }],
		},
		{
			name: "lineage call with fork error",
			call: { ...baseCall, arguments: { ...baseCall.arguments, handoff: "lineage" } },
			results: [baseResult],
		},
		{
			name: "lineage tasks plan shape",
			call: { ...baseCall, arguments: { tasks: [{ role: "coder", task: "work", handoff: "lineage" }] } },
			results: [{ ...baseResult, content: [{ type: "text", text: "lineage inheritance requires a structured justification recorded by the user through an interactive UI." }] }],
		},
		{
			name: "lineage post-dispatch run directory handle",
			call: { ...baseCall, arguments: { ...baseCall.arguments, handoff: "lineage" } },
			results: [{
				...baseResult,
				details: { runDir: "/tmp/run-lineage" },
				content: [{ type: "text", text: "lineage inheritance requires a structured justification recorded by the user through an interactive UI." }],
			}],
		},
		{
			name: "standalone handoff",
			call: { ...baseCall, arguments: { role: "coder", task: "work" } },
			results: [baseResult],
		},
		{
			name: "tasks plan shape",
			call: { ...baseCall, arguments: { tasks: [{ role: "coder", task: "work", handoff: "fork" }] } },
			results: [{ ...baseResult, content: [{ type: "text", text: "fork inheritance requires a structured justification recorded by the user." }] }],
		},
		{
			name: "not an error",
			call: baseCall,
			results: [{ ...baseResult, isError: false }],
		},
		{
			name: "post-dispatch worker handle id",
			call: baseCall,
			results: [{ ...baseResult, details: { id: "run-real" } }],
		},
		{
			name: "post-dispatch run directory handle",
			call: baseCall,
			results: [{ ...baseResult, details: { runDir: "/tmp/run-real" } }],
		},
		{
			name: "post-dispatch recovery handle",
			call: baseCall,
			results: [{ ...baseResult, details: { recovery: { operationId: "run-real" } } }],
		},
		{
			name: "mismatched result toolCallId",
			call: baseCall,
			results: [{ ...baseResult, toolCallId: "call-other" }],
		},
		{
			name: "missing call id",
			call: { ...baseCall, id: undefined },
			results: [{ ...baseResult, toolCallId: undefined }],
		},
		{
			name: "duplicate assistant call id",
			call: baseCall,
			results: [],
		},
		{
			name: "duplicate tool results",
			call: baseCall,
			results: [baseResult, baseResult],
		},
		{
			name: "non-subagent tool result",
			call: baseCall,
			results: [{ ...baseResult, toolName: "bash" }],
		},
	];
	// Duplicate assistant call id needs two assistant blocks with the same id.
	{
		const summary: any = summarizeEvents([
			{
				type: "message",
				id: "assistant-dup",
				message: { role: "assistant", content: [baseCall, { ...baseCall }] },
			},
			{ type: "message", id: "result-dup", message: baseResult },
		]);
		assert.equal(summary.orchestration.subagentPreDispatchRejections ?? 0, 0, "duplicate assistant call id");
		assert.equal(summary.preDispatchRejections?.length ?? 0, 0);
	}
	for (const entry of cases) {
		if (entry.name === "duplicate assistant call id") continue;
		const summary: any = summaryFor(entry.call, entry.results);
		assert.equal(summary.orchestration.subagentPreDispatchRejections ?? 0, 0, entry.name);
		assert.equal(summary.preDispatchRejections?.length ?? 0, 0, entry.name);
	}
	{
		const lineageCall = { ...baseCall, arguments: { ...baseCall.arguments, handoff: "lineage" } };
		const lineageSummary: any = summaryFor(lineageCall, [
			{
				...baseResult,
				content: [{ type: "text", text: "lineage inheritance requires a structured justification recorded by the user." }],
			},
		]);
		assert.equal(lineageSummary.orchestration.subagentPreDispatchRejections, 1, "exact lineage decline is authoritative");
		assert.equal(lineageSummary.preDispatchRejections.length, 1);
	}

	const root = makeTempDir("predispatch-negatives");
	try {
		const agentDir = path.join(root, "agent");
		const sessionDir = path.join(root, "sessions", "worker");
		fs.mkdirSync(sessionDir, { recursive: true });
		const parentId = "parent-negative-1";
		const records: any[] = [
			{ type: "session", id: parentId },
			{
				type: "message",
				id: "assistant",
				message: {
					role: "assistant",
					provider: "parent-co",
					model: "parent-model",
					content: [baseCall],
					usage: { input: 5, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 10, cost: { total: 0.001 } },
				},
			},
			{ type: "message", id: "rejected", message: baseResult },
		];
		fs.writeFileSync(
			path.join(sessionDir, `2026-01-01T00-00-00-000Z_${parentId}.jsonl`),
			`${records.map((record) => JSON.stringify(record)).join("\n")}\n`,
		);
		const summary: any = summarizeEvents(records);
		const subagentDir = path.join(agentDir, "subagents", parentId);
		// Two empty seed directories with one legacy rejection proof are ambiguous: exclude neither.
		fs.mkdirSync(path.join(subagentDir, "empty-a", "session"), { recursive: true });
		fs.mkdirSync(path.join(subagentDir, "empty-b", "session"), { recursive: true });
		const ambiguousSub: any = collectSubagentAccounting({
			parentSessionId: parentId,
			agentDir,
			parentSessionDir: sessionDir,
		});
		const ambiguous: any = buildCellAccounting({
			protocolModel: "parent-co/parent-model",
			summary,
			subagentAccounting: ambiguousSub,
			captureComplete: true,
		});
		assert.equal(ambiguous.expectedWorkers, 0);
		assert.equal(ambiguous.workers.length, 2);
		assert.ok(ambiguous.workers.every((worker: any) => worker.missingSession === true));
		assert.equal(ambiguous.workerCountMismatch, true);
		assert.equal(ambiguous.captureComplete, false);
		assert.equal(ambiguous.tokens.known, false);
		assert.equal(ambiguous.tokens.total, null);
		assert.ok(ambiguous.tokens.unknownReasons.includes("worker-session-empty"));
		assert.ok(ambiguous.tokens.unknownReasons.includes("worker-session-missing"));

		// Two unbound legacy rejection proofs must not be count-matched to two unbound empty dirs.
		const ambiguousTwoSummary: any = {
			...summary,
			orchestration: {
				...summary.orchestration,
				subagentPreDispatchRejections: 2,
				subagentDispatchedSpawns: 0,
			},
			preDispatchRejections: [
				{ callId: "call-1", role: "coder", evidence: "exact-authoritative-error" },
				{ callId: "call-2", role: "coder", evidence: "exact-authoritative-error" },
			],
		};
		const ambiguousTwo: any = buildCellAccounting({
			protocolModel: "parent-co/parent-model",
			summary: ambiguousTwoSummary,
			subagentAccounting: ambiguousSub,
			captureComplete: true,
		});
		assert.equal(ambiguousTwo.workers.length, 2, "count-only matching must never tie two unbound legacy dirs");
		assert.equal(ambiguousTwo.tokens.known, false);
		assert.equal(ambiguousTwo.captureComplete, false);

		// A structured runId can tie exactly one empty dir while the other remains unknown.
		const structuredSub: any = collectSubagentAccounting({
			parentSessionId: parentId,
			agentDir,
			parentSessionDir: sessionDir,
		});
		const structuredSummary: any = {
			...summary,
			preDispatchRejections: [{ callId: "call-1", role: "coder", runId: "empty-a", evidence: "producer-structured" }],
		};
		const structured: any = buildCellAccounting({
			protocolModel: "parent-co/parent-model",
			summary: structuredSummary,
			subagentAccounting: structuredSub,
			captureComplete: true,
		});
		assert.equal(structured.workers.length, 1, "exact structured runId removes only the tied empty dir");
		assert.equal(structured.tokens.known, false);
		assert.equal(structured.captureComplete, false);

		// Structured proof with a mismatched runId must fail closed, not fall back to a riskier guess.
		const mismatchedSummary: any = {
			...summary,
			preDispatchRejections: [{ callId: "call-1", role: "coder", runId: "does-not-exist", evidence: "producer-structured" }],
		};
		const mismatched: any = buildCellAccounting({
			protocolModel: "parent-co/parent-model",
			summary: mismatchedSummary,
			subagentAccounting: structuredSub,
			captureComplete: true,
		});
		assert.equal(mismatched.workers.length, 2);
		assert.equal(mismatched.tokens.known, false);

		// A post-dispatch run with brief.json but no session file must never be excluded.
		const postAgentDir = path.join(root, "post-agent");
		const postRun = path.join(postAgentDir, "subagents", parentId, "post-run");
		fs.mkdirSync(path.join(postRun, "session"), { recursive: true });
		fs.writeFileSync(path.join(postRun, "brief.json"), JSON.stringify({ roleId: "coder" }));
		const postSub: any = collectSubagentAccounting({
			parentSessionId: parentId,
			agentDir: postAgentDir,
			parentSessionDir: sessionDir,
		});
		const post: any = buildCellAccounting({
			protocolModel: "parent-co/parent-model",
			summary,
			subagentAccounting: postSub,
			captureComplete: true,
		});
		assert.equal(post.workers.length, 1);
		assert.equal(post.workers[0].missingSession, true);
		assert.equal(post.tokens.known, false);
		assert.equal(post.captureComplete, false);

		// A malformed session file is not an empty seed placeholder and must remain unknown.
		const malformedAgentDir = path.join(root, "malformed-agent");
		const malformedSessionDir = path.join(malformedAgentDir, "subagents", parentId, "malformed-run", "session");
		fs.mkdirSync(malformedSessionDir, { recursive: true });
		fs.writeFileSync(path.join(malformedSessionDir, "2026-01-01T00-00-00-000Z_bad.jsonl"), '{"type":"session","id":"bad"}\n{"type":"message"');
		const malformedSub: any = collectSubagentAccounting({
			parentSessionId: parentId,
			agentDir: malformedAgentDir,
			parentSessionDir: sessionDir,
		});
		const malformed: any = buildCellAccounting({
			protocolModel: "parent-co/parent-model",
			summary,
			subagentAccounting: malformedSub,
			captureComplete: true,
		});
		assert.equal(malformed.workers.length, 1);
		assert.equal(malformed.tokens.known, false);
		assert.equal(malformed.captureComplete, false);
		assert.ok(malformed.models.mismatchFlags.some((flag: string) => flag === "worker-malformed" || flag === "worker-session-missing"));
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

// --- wave21 resume: same-transcript subagent_resume continuation accounting ---

const RESUME_USAGE = {
	attempt1: { input: 100, output: 50, cacheRead: 1100, cacheWrite: 0, totalTokens: 1250, cost: { total: 0.01 } },
	attempt2: { input: 80, output: 20, cacheRead: 850, cacheWrite: 0, totalTokens: 950, cost: { total: 0.02 } },
	attempt3: { input: 30, output: 30, cacheRead: 640, cacheWrite: 0, totalTokens: 700, cost: { total: 0.03 } },
	direct: { input: 30, output: 10, cacheRead: 260, cacheWrite: 0, totalTokens: 300, cost: { total: 0.003 } },
};

function buildResumeWorld(prefix: string, { mutate, ...options }: any = {}) {
	const root = makeTempDir(prefix);
	const agentDir = path.join(root, "agent");
	const sessionDir = path.join(root, "sessions");
	const parentId = options.parentId ?? "parent-resume-1";
	const baseRunId = options.baseRunId ?? "ancestor-run";
	const resumeRunId = options.resumeRunId ?? "resumed-run";
	const directRunId = options.directRunId ?? "direct-run";
	const parentProvider = "parent-provider";
	const parentModel = "parent-model";
	const workerProvider = "worker-provider";
	const workerModel = "worker-model";
	const baseRunDir = path.join(agentDir, "subagents", parentId, baseRunId);
	const baseSessionDir = path.join(baseRunDir, "session");
	const transcriptPath = path.join(baseSessionDir, `2026-01-01T00-00-00-000Z_${baseRunId}.jsonl`);
	const resumedRunDir = path.join(agentDir, "subagents", parentId, resumeRunId);
	const directRunDir = path.join(agentDir, "subagents", parentId, directRunId);
	const directSessionDir = path.join(directRunDir, "session");
	const directTranscriptPath = path.join(directSessionDir, `2026-01-01T00-00-01-000Z_${directRunId}.jsonl`);

	const parentEntry = options.forkInherited
		? {
				type: "message",
				id: "parent-fork-entry",
				message: {
					role: "assistant",
					provider: parentProvider,
					model: parentModel,
					content: [{ type: "text", text: "parent turn" }],
					usage: { input: 500, output: 500, cacheRead: 4000, cacheWrite: 0, totalTokens: 5000, cost: { total: 0.05 } },
				},
			}
		: null;

	const attempt1Line = {
		type: "message",
		id: `assistant-${baseRunId}`,
		message: {
			role: "assistant",
			provider: workerProvider,
			model: workerModel,
			content: [{ type: "text", text: "attempt one" }],
			usage: RESUME_USAGE.attempt1,
		},
	};
	const transcriptRecords: any[] = [
		{ type: "session", version: 3, id: baseRunId },
		...(parentEntry ? [parentEntry] : []),
		{ type: "model_change", id: `mc-${baseRunId}`, provider: workerProvider, modelId: workerModel },
		attempt1Line,
	];
	const usageFromLine = transcriptRecords.length;
	const attempt2Line = {
		type: "message",
		id: `assistant-${resumeRunId}`,
		message: {
			role: "assistant",
			provider: workerProvider,
			model: workerModel,
			content: [{ type: "text", text: "attempt two" }],
			usage: RESUME_USAGE.attempt2,
		},
	};
	transcriptRecords.push(attempt2Line);

	const baseCall = {
		type: "toolCall",
		id: "call-base",
		name: "subagent",
		arguments: { role: "coder", task: "work" },
	};
	const directCall = {
		type: "toolCall",
		id: "call-direct",
		name: "subagent",
		arguments: { role: "explore", task: "inspect" },
	};
	const resumeCall = {
		type: "toolCall",
		id: "call-resume",
		name: "subagent_resume",
		arguments: { id: baseRunId, message: "continue" },
	};
	const baseResult = {
		role: "toolResult",
		toolCallId: "call-base",
		toolName: "subagent",
		isError: false,
		details: {
			id: baseRunId,
			attempt: 1,
			mode: options.baseMode ?? "standalone",
			role: "coder",
			provider: workerProvider,
			model: workerModel,
			runDir: baseRunDir,
			status: "completed",
		},
		content: [],
	};
	const directResult = {
		role: "toolResult",
		toolCallId: "call-direct",
		toolName: "subagent",
		isError: false,
		details: {
			id: directRunId,
			attempt: 1,
			mode: "standalone",
			role: "explore",
			provider: workerProvider,
			model: workerModel,
			runDir: directRunDir,
			status: "completed",
		},
		content: [],
	};
	const resumeResult = {
		role: "toolResult",
		toolCallId: "call-resume",
		toolName: "subagent_resume",
		isError: false,
		details: {
			id: resumeRunId,
			resumeOf: baseRunId,
			mode: "resume",
			attempt: 2,
			role: "coder",
			provider: workerProvider,
			model: workerModel,
			sessionFile: transcriptPath,
			runDir: resumedRunDir,
			usageFromLine,
			status: "completed",
		},
		content: [{ type: "text", text: "Resumed subagent" }],
	};
	const parentAssistantUsage = {
		input: 40,
		output: 10,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 50,
		cost: { total: 0.001 },
	};
	const parentRecords: any[] = [
		{ type: "session", version: 3, id: parentId },
		{ type: "model_change", id: "mc-parent", provider: parentProvider, modelId: parentModel },
		...(parentEntry ? [parentEntry] : []),
		{
			type: "message",
			id: "parent-assistant-1",
			message: {
				role: "assistant",
				provider: parentProvider,
				model: parentModel,
				content: [baseCall, directCall],
				usage: parentAssistantUsage,
			},
		},
		{ type: "message", id: "parent-result-base", message: baseResult },
		{ type: "message", id: "parent-result-direct", message: directResult },
		{
			type: "message",
			id: "parent-assistant-2",
			message: {
				role: "assistant",
				provider: parentProvider,
				model: parentModel,
				content: [resumeCall],
				usage: parentAssistantUsage,
			},
		},
		{ type: "message", id: "parent-result-resume", message: resumeResult },
		{
			type: "usage",
			id: "usage-base",
			kind: "subagent",
			provider: workerProvider,
			model: workerModel,
			usage: RESUME_USAGE.attempt1,
			note: `coder (${baseRunId})`,
		},
		{
			type: "usage",
			id: "usage-resume",
			kind: "subagent",
			provider: workerProvider,
			model: workerModel,
			usage: RESUME_USAGE.attempt2,
			note: `coder (${resumeRunId})`,
		},
		{
			type: "usage",
			id: "usage-direct",
			kind: "subagent",
			provider: workerProvider,
			model: workerModel,
			usage: RESUME_USAGE.direct,
			note: `explore (${directRunId})`,
		},
	];

	const world: any = {
		root,
		agentDir,
		sessionDir,
		parentId,
		baseRunId,
		resumeRunId,
		directRunId,
		parentProvider,
		parentModel,
		workerProvider,
		workerModel,
		baseRunDir,
		baseSessionDir,
		transcriptPath,
		resumedRunDir,
		directRunDir,
		directSessionDir,
		directTranscriptPath,
		parentEntry,
		baseCall,
		directCall,
		resumeCall,
		baseResult,
		directResult,
		resumeResult,
		parentRecords,
		transcriptRecords,
		attempt1Line,
		attempt2Line,
		usageFromLine,
		forkInherited: Boolean(options.forkInherited),
		extraRunDirs: [],
		resumedSessionEntries: [],
		afterWrite: [],
		skipResumeRunDir: false,
		skipTranscript: false,
		skipDirectRunDir: false,
		transcriptRaw: undefined,
	};
	if (mutate) mutate(world);
	writeResumeWorld(world);
	return world;
}

function writeResumeWorld(world: any) {
	const {
		root,
		agentDir,
		sessionDir,
		parentId,
		baseRunId,
		resumeRunId,
		directRunId,
		baseRunDir,
		baseSessionDir,
		transcriptPath,
		resumedRunDir,
		directRunDir,
		directSessionDir,
		directTranscriptPath,
		parentRecords,
		transcriptRecords,
	} = world;
	fs.mkdirSync(sessionDir, { recursive: true });
	fs.writeFileSync(
		path.join(sessionDir, `2026-01-01T00-00-00-000Z_${parentId}.jsonl`),
		`${parentRecords.map((record: any) => JSON.stringify(record)).join("\n")}\n`,
	);
	fs.mkdirSync(baseSessionDir, { recursive: true });
	if (!world.skipTranscript) {
		if (world.transcriptRaw !== undefined) {
			fs.writeFileSync(transcriptPath, world.transcriptRaw);
		} else {
			fs.writeFileSync(transcriptPath, `${transcriptRecords.map((record: any) => JSON.stringify(record)).join("\n")}\n`);
		}
	}
	fs.writeFileSync(path.join(baseRunDir, "brief.json"), JSON.stringify({ roleId: "coder" }));
	if (!world.skipResumeRunDir) {
		fs.mkdirSync(path.join(resumedRunDir, "session"), { recursive: true });
		fs.writeFileSync(path.join(resumedRunDir, "brief.json"), JSON.stringify({ roleId: "coder" }));
		for (const entry of world.resumedSessionEntries) {
			if (typeof entry === "string") {
				fs.writeFileSync(path.join(resumedRunDir, "session", entry), "{}\n");
			}
		}
	}
	if (!world.skipDirectRunDir) {
		fs.mkdirSync(directSessionDir, { recursive: true });
		fs.writeFileSync(path.join(directRunDir, "brief.json"), JSON.stringify({ roleId: "explore" }));
		fs.writeFileSync(
			directTranscriptPath,
			`${[
				{ type: "session", id: directRunId },
				{
					type: "message",
					id: `assistant-${directRunId}`,
					message: {
						role: "assistant",
						provider: world.workerProvider,
						model: world.workerModel,
						content: [{ type: "text", text: "direct" }],
						usage: RESUME_USAGE.direct,
					},
				},
			]
				.map((record) => JSON.stringify(record))
				.join("\n")}\n`,
		);
	}
	for (const extra of world.extraRunDirs) {
		fs.mkdirSync(path.join(extra.runDir, "session"), { recursive: true });
		fs.writeFileSync(path.join(extra.runDir, "brief.json"), JSON.stringify({ roleId: extra.role ?? "coder" }));
		if (extra.transcriptRecords) {
			fs.writeFileSync(
				path.join(extra.runDir, "session", `2026-01-01T00-00-00-000Z_${extra.runId}.jsonl`),
				`${extra.transcriptRecords.map((record: any) => JSON.stringify(record)).join("\n")}\n`,
			);
		}
	}
	for (const hook of world.afterWrite) hook(world);
	fs.mkdirSync(agentDir, { recursive: true });
}

function runResumeWorld(world: any) {
	const summary: any = summarizeEvents(world.parentRecords);
	const sub: any = collectSubagentAccounting({
		parentSessionId: world.parentId,
		agentDir: world.agentDir,
		parentSessionDir: world.sessionDir,
	});
	const accounting: any = buildCellAccounting({
		protocolModel: `${world.parentProvider}/${world.parentModel}`,
		summary,
		subagentAccounting: sub,
		captureComplete: true,
	});
	return { summary, sub, accounting };
}

test("wave21 resume: collapses a proven same-transcript continuation once without parent-usage double count or empty placeholder", () => {
	const world = buildResumeWorld("resume-valid");
	try {
		const { summary, sub, accounting } = runResumeWorld(world);
		assert.equal(summary.orchestration.subagentSpawns, 2, "resume attempts are not distinct dispatched workers");
		assert.equal(summary.toolCallsByName.subagent_resume, 1);
		assert.equal(sub.workers.length, 2, "ancestor and direct worker only, no resumed placeholder");
		assert.deepEqual(sub.workers.map((worker: any) => worker.id).sort(), [world.baseRunId, world.directRunId].sort());
		assert.equal(sub.workers.some((worker: any) => worker.id === world.resumeRunId), false);
		assert.equal(sub.workers.some((worker: any) => worker.source === "parent-usage"), false);
		assert.equal(sub.workers.every((worker: any) => worker.missingSession === false), true);
		const rootWorker = sub.workers.find((worker: any) => worker.id === world.baseRunId);
		assert.equal(rootWorker.tokens.totalTokens, 2200, "transcript already contains both attempts");
		assert.equal(sub.captureComplete, true);
		assert.equal(sub.subagentTokens, 2500);
		assert.equal(sub.subagentSessionCount, 2);
		assert.equal(sub.resumeContinuations?.length, 1);
		assert.equal(sub.resumeContinuations[0].rootId, world.baseRunId);
		assert.deepEqual(sub.resumeContinuations[0].continuationIds, [world.resumeRunId]);

		assert.equal(accounting.expectedWorkers, 2);
		assert.equal(accounting.workers.length, 2);
		assert.equal(accounting.workerCountMismatch, false);
		assert.equal(accounting.captureComplete, true);
		assert.equal(accounting.tokens.known, true);
		assert.equal(accounting.tokens.workers, 2500);
		assert.equal(accounting.tokens.observedWorkerTokens, 2500, "parent usage for the continuation must not be added again");
		assert.equal(accounting.tokens.total, 2600);
		assert.equal(accounting.tokens.unknownReasons.length, 0);
		assert.equal(accounting.models.verified, false);
		assert.ok(accounting.models.mismatchFlags.includes("worker-vs-parent-mismatch"));
		assert.equal(accounting.models.mismatchFlags.includes("worker-session-missing"), false);
		assert.equal(accounting.models.mismatchFlags.includes("worker-count-mismatch"), false);
	} finally {
		fs.rmSync(world.root, { recursive: true, force: true });
	}
});

test("wave21 resume: chained resumes collapse transitively to one lineage and do not inflate tokens", () => {
	const world = buildResumeWorld("resume-chain", {
		mutate(world: any) {
			const thirdRunId = "resumed-run-3";
			const thirdRunDir = path.join(world.agentDir, "subagents", world.parentId, thirdRunId);
			const thirdUsageFromLine = world.transcriptRecords.length;
			const thirdCall = {
				type: "toolCall",
				id: "call-resume-3",
				name: "subagent_resume",
				arguments: { id: world.resumeRunId, message: "continue again" },
			};
			const thirdResult = {
				role: "toolResult",
				toolCallId: "call-resume-3",
				toolName: "subagent_resume",
				isError: false,
				details: {
					id: thirdRunId,
					resumeOf: world.resumeRunId,
					mode: "resume",
					attempt: 3,
					role: "coder",
					provider: world.workerProvider,
					model: world.workerModel,
					sessionFile: world.transcriptPath,
					runDir: thirdRunDir,
					usageFromLine: thirdUsageFromLine,
					status: "completed",
				},
				content: [{ type: "text", text: "Resumed subagent again" }],
			};
			world.thirdRunId = thirdRunId;
			world.thirdRunDir = thirdRunDir;
			world.thirdUsageFromLine = thirdUsageFromLine;
			world.transcriptRecords.push({
				type: "message",
				id: `assistant-${thirdRunId}`,
				message: {
					role: "assistant",
					provider: world.workerProvider,
					model: world.workerModel,
					content: [{ type: "text", text: "attempt three" }],
					usage: RESUME_USAGE.attempt3,
				},
			});
			world.parentRecords.push(
				{
					type: "message",
					id: "parent-assistant-3",
					message: {
						role: "assistant",
						provider: world.parentProvider,
						model: world.parentModel,
						content: [thirdCall],
						usage: { input: 40, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 50, cost: { total: 0.001 } },
					},
				},
				{ type: "message", id: "parent-result-resume-3", message: thirdResult },
				{
					type: "usage",
					id: "usage-resume-3",
					kind: "subagent",
					provider: world.workerProvider,
					model: world.workerModel,
					usage: RESUME_USAGE.attempt3,
					note: `coder (${thirdRunId})`,
				},
			);
			world.extraRunDirs.push({ runId: thirdRunId, runDir: thirdRunDir, role: "coder" });
		},
	});
	try {
		const { summary, sub, accounting } = runResumeWorld(world);
		assert.equal(summary.orchestration.subagentSpawns, 2);
		assert.equal(sub.workers.length, 2);
		const rootWorker = sub.workers.find((worker: any) => worker.id === world.baseRunId);
		assert.equal(rootWorker.tokens.totalTokens, 2900);
		assert.equal(sub.workers.some((worker: any) => worker.id === world.resumeRunId || worker.id === world.thirdRunId), false);
		assert.equal(sub.captureComplete, true);
		assert.equal(sub.resumeContinuations.length, 1);
		assert.deepEqual(sub.resumeContinuations[0].continuationIds, [world.resumeRunId, world.thirdRunId]);
		assert.equal(accounting.expectedWorkers, 2);
		assert.equal(accounting.workers.length, 2);
		assert.equal(accounting.captureComplete, true);
		assert.equal(accounting.tokens.known, true);
		assert.equal(accounting.tokens.workers, 3200);
		assert.equal(accounting.tokens.observedWorkerTokens, 3200);
		assert.equal(accounting.tokens.total, 3350);
	} finally {
		fs.rmSync(world.root, { recursive: true, force: true });
	}
});

test("wave21 resume: fork-mode ancestor transcript inheritance is deduplicated and still collapses its resume", () => {
	const world = buildResumeWorld("resume-fork", { forkInherited: true, baseMode: "fork" });
	try {
		const { sub, accounting } = runResumeWorld(world);
		assert.equal(sub.workers.length, 2);
		assert.equal(sub.workers.some((worker: any) => worker.source === "parent-usage"), false);
		const rootWorker = sub.workers.find((worker: any) => worker.id === world.baseRunId);
		assert.equal(rootWorker.tokens.totalTokens, 2200, "inherited parent entry must not be charged to the worker");
		assert.equal(sub.captureComplete, true);
		assert.equal(sub.resumeContinuations.length, 1);
		assert.equal(accounting.tokens.known, true);
		assert.equal(accounting.tokens.workers, 2500);
	} finally {
		fs.rmSync(world.root, { recursive: true, force: true });
	}
});

test("wave21 resume: invalid, ambiguous, and inconsistent continuation evidence fails closed", () => {
	const cases: Array<{ name: string; mutate: (world: any) => void; expectUnknown?: boolean }> = [
		{
			name: "live follow_up details are not a new attempt",
			mutate(world) {
				world.resumeCall.arguments.mode = "follow_up";
				world.resumeResult.details.mode = "follow_up";
				world.resumeResult.details.id = world.baseRunId;
				world.resumeResult.details.resumeOf = undefined;
				world.resumeResult.details.attempt = 1;
			},
		},
		{
			name: "live steer call is not a continuation",
			mutate(world) {
				world.resumeCall.arguments.mode = "steer";
			},
		},
		{
			name: "live refusal details reuse the ancestor run",
			mutate(world) {
				world.resumeResult.details = {
					id: world.baseRunId,
					attempt: 1,
					mode: "standalone",
					runDir: world.baseRunDir,
				};
			},
		},
		{
			name: "details mode is not resume",
			mutate(world) {
				world.resumeResult.details.mode = "standalone";
			},
		},
		{
			name: "mismatched resumeOf",
			mutate(world) {
				world.resumeResult.details.resumeOf = "other-run";
			},
		},
		{
			name: "new id equals ancestor id",
			mutate(world) {
				world.resumeResult.details.id = world.baseRunId;
			},
		},
		{
			name: "attempt not incremented",
			mutate(world) {
				world.resumeResult.details.attempt = 1;
			},
		},
		{
			name: "attempt skips a generation",
			mutate(world) {
				world.resumeResult.details.attempt = 3;
			},
		},
		{
			name: "attempt missing",
			mutate(world) {
				delete world.resumeResult.details.attempt;
			},
		},
		{
			name: "result is error",
			mutate(world) {
				world.resumeResult.isError = true;
			},
		},
		{
			name: "missing result toolCallId",
			mutate(world) {
				delete world.resumeResult.toolCallId;
			},
		},
		{
			name: "non-resume result toolName",
			mutate(world) {
				world.resumeResult.toolName = "subagent";
			},
		},
		{
			name: "missing structured details",
			mutate(world) {
				world.resumeResult.details = undefined;
				world.resumeResult.content = [
					{ type: "text", text: "Resumed subagent ancestor-run as resumed-run (attempt 2)." },
				];
			},
		},
		{
			name: "duplicate tool result for one call",
			mutate(world) {
				world.parentRecords.push({
					type: "message",
					id: "parent-result-resume-duplicate",
					message: { ...world.resumeResult },
				});
			},
		},
		{
			name: "duplicate assistant call id",
			mutate(world) {
				world.parentRecords.push({
					type: "message",
					id: "parent-assistant-resume-duplicate",
					message: {
						role: "assistant",
						provider: world.parentProvider,
						model: world.parentModel,
						content: [{ ...world.resumeCall }],
						usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { total: 0.0001 } },
					},
				});
			},
		},
		{
			name: "missing sessionFile",
			mutate(world) {
				delete world.resumeResult.details.sessionFile;
			},
		},
		{
			name: "sessionFile points to a different worker transcript",
			mutate(world) {
				world.resumeResult.details.sessionFile = world.directTranscriptPath;
			},
		},
		{
			name: "ancestor transcript missing",
			mutate(world) {
				world.afterWrite.push((w: any) => fs.rmSync(w.transcriptPath, { force: true }));
			},
		},
		{
			name: "ancestor transcript malformed",
			mutate(world) {
				world.transcriptRaw = `${world.transcriptRecords.map((r: any) => JSON.stringify(r)).join("\n")}\n{"type":"message"`;
			},
		},
		{
			name: "ancestor transcript empty",
			mutate(world) {
				world.transcriptRaw = "";
			},
		},
		{
			name: "ancestor transcript header id mismatch",
			mutate(world) {
				world.transcriptRecords[0].id = "different-session";
			},
		},
		{
			name: "resumed run dir has its own transcript",
			mutate(world) {
				world.resumedSessionEntries = [`2026-01-01T00-00-02-000Z_${world.resumeRunId}.jsonl`];
			},
		},
		{
			name: "resumed run dir session directory non-empty",
			mutate(world) {
				world.resumedSessionEntries = ["unexpected"];
			},
		},
		{
			name: "resumed run dir missing",
			mutate(world) {
				world.skipResumeRunDir = true;
			},
			expectUnknown: true,
		},
		{
			name: "base run attempt missing",
			mutate(world) {
				delete world.baseResult.details.attempt;
			},
		},
		{
			name: "base run initial result missing",
			mutate(world) {
				world.parentRecords = world.parentRecords.filter(
					(record: any) => record.message?.toolCallId !== "call-base",
				);
			},
		},
		{
			name: "model mismatch in continuation details",
			mutate(world) {
				world.resumeResult.details.model = "different-worker-model";
			},
		},
		{
			name: "usage record model mismatch",
			mutate(world) {
				const usage = world.parentRecords.find((record: any) => record.id === "usage-resume");
				usage.model = "different-worker-model";
			},
		},
		{
			name: "usage record disagrees with continuation transcript segment",
			mutate(world) {
				const usage = world.parentRecords.find((record: any) => record.id === "usage-resume");
				usage.usage = { ...usage.usage, totalTokens: 951 };
			},
		},
		{
			name: "duplicate ambiguous usage record",
			mutate(world) {
				const usage = world.parentRecords.find((record: any) => record.id === "usage-resume");
				world.parentRecords.push({ ...usage, id: "usage-resume-duplicate" });
			},
		},
		{
			name: "usageFromLine beyond transcript",
			mutate(world) {
				world.resumeResult.details.usageFromLine = 999;
			},
		},
		{
			name: "usageFromLine not an integer",
			mutate(world) {
				world.resumeResult.details.usageFromLine = 3.5;
			},
		},
		{
			name: "usageFromLine zero",
			mutate(world) {
				world.resumeResult.details.usageFromLine = 0;
			},
		},
		{
			name: "duplicate run id across proofs",
			mutate(world) {
				world.parentRecords.push(
					{
						type: "message",
						id: "parent-assistant-resume-dup",
						message: {
							role: "assistant",
							provider: world.parentProvider,
							model: world.parentModel,
							content: [
								{
									type: "toolCall",
									id: "call-resume-dup",
									name: "subagent_resume",
									arguments: { id: world.baseRunId, message: "duplicate" },
								},
							],
							usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { total: 0.0001 } },
						},
					},
					{
						type: "message",
						id: "parent-result-resume-dup",
						message: {
							role: "toolResult",
							toolCallId: "call-resume-dup",
							toolName: "subagent_resume",
							isError: false,
							details: {
								...world.resumeResult.details,
							},
							content: [],
						},
					},
				);
			},
		},
		{
			name: "ambiguous branch from the same ancestor",
			mutate(world) {
				const branchRunId = "branch-run";
				const branchRunDir = path.join(world.agentDir, "subagents", world.parentId, branchRunId);
				world.parentRecords.push(
					{
						type: "message",
						id: "parent-assistant-branch",
						message: {
							role: "assistant",
							provider: world.parentProvider,
							model: world.parentModel,
							content: [
								{
									type: "toolCall",
									id: "call-branch",
									name: "subagent_resume",
									arguments: { id: world.baseRunId, message: "branch" },
								},
							],
							usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { total: 0.0001 } },
						},
					},
					{
						type: "message",
						id: "parent-result-branch",
						message: {
							role: "toolResult",
							toolCallId: "call-branch",
							toolName: "subagent_resume",
							isError: false,
							details: {
								...world.resumeResult.details,
								id: branchRunId,
								runDir: branchRunDir,
							},
							content: [],
						},
					},
				);
				world.extraRunDirs.push({ runId: branchRunId, runDir: branchRunDir, role: "coder" });
			},
		},
		{
			name: "symlinked transcript escapes the ancestor run directory",
			mutate(world) {
				world.afterWrite.push((w: any) => {
					const outside = path.join(w.root, "outside.jsonl");
					fs.writeFileSync(
						outside,
						`${w.transcriptRecords.map((record: any) => JSON.stringify(record)).join("\n")}\n`,
					);
					fs.rmSync(w.transcriptPath, { force: true });
					fs.symlinkSync(outside, w.transcriptPath);
					const link = path.join(w.baseSessionDir, "escaped.jsonl");
					fs.symlinkSync(outside, link);
					w.resumeResult.details.sessionFile = link;
				});
			},
		},
	];

	for (const entry of cases) {
		const world = buildResumeWorld("resume-negative", { mutate: entry.mutate });
		try {
			const { sub, accounting } = runResumeWorld(world);
			assert.equal(
				sub.resumeContinuations?.length ?? 0,
				0,
				`${entry.name}: no continuation may be collapsed`,
			);
			assert.equal(accounting.models.verified, false, `${entry.name}: must not verify`);
			if (entry.expectUnknown ?? true) {
				assert.equal(accounting.tokens.known, false, `${entry.name}: usage must stay unknown`);
				assert.equal(accounting.captureComplete, false, `${entry.name}: capture must be incomplete`);
				assert.equal(accounting.tokens.total, null, `${entry.name}: unknown total must stay null`);
			} else {
				assert.ok(
					accounting.captureComplete === false || accounting.tokens.known === false,
					`${entry.name}: must fail closed`,
				);
			}
		} finally {
			fs.rmSync(world.root, { recursive: true, force: true });
		}
	}
});

test("wave21 resume: absent usageFromLine fails closed without discarding continuation spend", () => {
	const cases = [
		{
			name: "transcript lacks the continuation turn",
			mutate(world: any) {
				delete world.resumeResult.details.usageFromLine;
				world.transcriptRecords.pop();
			},
			expectedRootTokens: 1250,
			expectedObservedWorkerTokens: 1250 + 950 + 300,
		},
		{
			name: "transcript contains the continuation turn but no baseline",
			mutate(world: any) {
				delete world.resumeResult.details.usageFromLine;
			},
			expectedRootTokens: 2200,
			expectedObservedWorkerTokens: 2200 + 950 + 300,
		},
	];
	for (const entry of cases) {
		const world = buildResumeWorld("resume-absent-baseline", { mutate: entry.mutate });
		try {
			const { sub, accounting } = runResumeWorld(world);
			assert.equal(sub.resumeContinuations?.length ?? 0, 0, `${entry.name}: no continuation may collapse`);
			assert.ok(sub.captureIssues.includes("worker-resume-unproven"), `${entry.name}: resume must be marked unproven`);
			assert.equal(accounting.tokens.known, false, `${entry.name}: usage must stay unknown`);
			assert.equal(accounting.tokens.workers, null, `${entry.name}: worker total must stay null`);
			assert.equal(accounting.tokens.total, null, `${entry.name}: total must stay null`);
			assert.equal(accounting.captureComplete, false, `${entry.name}: capture must be incomplete`);
			const rootWorker = accounting.workers.find((worker: any) => worker.id === world.baseRunId);
			assert.equal(rootWorker.tokens.totalTokens, entry.expectedRootTokens);
			const continuationUsage = accounting.workers.find((worker: any) => worker.id === world.resumeRunId);
			assert.ok(continuationUsage, `${entry.name}: continuation parent usage must stay accounted`);
			assert.equal(continuationUsage.source, "parent-usage");
			assert.equal(continuationUsage.tokens.observedTotalTokens, 950);
			assert.equal(accounting.tokens.observedWorkerTokens, entry.expectedObservedWorkerTokens);
		} finally {
			fs.rmSync(world.root, { recursive: true, force: true });
		}
	}
});

test("wave21 resume: malformed usageFromLine fails closed and cannot double-count with a missing continuation run dir", () => {
	const cases = [
		{
			name: "non-integer baseline plus missing continuation run dir",
			mutate(world: any) {
				world.resumeResult.details.usageFromLine = 3.5;
				world.skipResumeRunDir = true;
			},
		},
		{
			name: "string baseline",
			mutate(world: any) {
				world.resumeResult.details.usageFromLine = "3";
			},
		},
		{
			name: "null baseline",
			mutate(world: any) {
				world.resumeResult.details.usageFromLine = null;
			},
		},
	];
	for (const entry of cases) {
		const world = buildResumeWorld("resume-malformed-baseline", { mutate: entry.mutate });
		try {
			const { sub, accounting } = runResumeWorld(world);
			assert.equal(sub.resumeContinuations?.length ?? 0, 0, `${entry.name}: no continuation may collapse`);
			assert.ok(sub.captureIssues.includes("worker-resume-unproven"), `${entry.name}: malformed baseline must be rejected`);
			assert.equal(accounting.tokens.known, false, `${entry.name}: usage must stay unknown`);
			assert.equal(accounting.tokens.workers, null, `${entry.name}: worker total must stay null`);
			assert.equal(accounting.tokens.total, null, `${entry.name}: total must stay null`);
			assert.equal(accounting.captureComplete, false, `${entry.name}: capture must be incomplete`);
			const continuationUsage = accounting.workers.find(
				(worker: any) => worker.id === world.resumeRunId && worker.source === "parent-usage",
			);
			assert.ok(continuationUsage, `${entry.name}: continuation spend must stay observed`);
			assert.equal(continuationUsage.tokens.observedTotalTokens, 950);
		} finally {
			fs.rmSync(world.root, { recursive: true, force: true });
		}
	}
});

test("wave21 resume: chained absent or inconsistent baselines fail closed without dropping known spend", () => {
	function buildChainWorld(prefix: string, setup: (world: any, third: any) => void) {
		return buildResumeWorld(prefix, {
			mutate(world: any) {
				const thirdRunId = "resumed-run-3";
				const thirdRunDir = path.join(world.agentDir, "subagents", world.parentId, thirdRunId);
				const thirdUsageFromLine = world.transcriptRecords.length;
				const thirdCall = {
					type: "toolCall",
					id: "call-resume-3",
					name: "subagent_resume",
					arguments: { id: world.resumeRunId, message: "continue again" },
				};
				const thirdResult = {
					role: "toolResult",
					toolCallId: "call-resume-3",
					toolName: "subagent_resume",
					isError: false,
					details: {
						id: thirdRunId,
						resumeOf: world.resumeRunId,
						mode: "resume",
						attempt: 3,
						role: "coder",
						provider: world.workerProvider,
						model: world.workerModel,
						sessionFile: world.transcriptPath,
						runDir: thirdRunDir,
						usageFromLine: thirdUsageFromLine,
						status: "completed",
					},
					content: [{ type: "text", text: "Resumed subagent again" }],
				};
				const thirdUsageRecord = {
					type: "usage",
					id: "usage-resume-3",
					kind: "subagent",
					provider: world.workerProvider,
					model: world.workerModel,
					usage: RESUME_USAGE.attempt3,
					note: `coder (${thirdRunId})`,
				};
				world.thirdRunId = thirdRunId;
				world.thirdRunDir = thirdRunDir;
				world.thirdUsageFromLine = thirdUsageFromLine;
				world.thirdResult = thirdResult;
				world.thirdUsageRecord = thirdUsageRecord;
				world.transcriptRecords.push({
					type: "message",
					id: `assistant-${thirdRunId}`,
					message: {
						role: "assistant",
						provider: world.workerProvider,
						model: world.workerModel,
						content: [{ type: "text", text: "attempt three" }],
						usage: RESUME_USAGE.attempt3,
					},
				});
				world.parentRecords.push(
					{
						type: "message",
						id: "parent-assistant-3",
						message: {
							role: "assistant",
							provider: world.parentProvider,
							model: world.parentModel,
							content: [thirdCall],
							usage: { input: 40, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 50, cost: { total: 0.001 } },
						},
					},
					{ type: "message", id: "parent-result-resume-3", message: thirdResult },
					thirdUsageRecord,
				);
				world.extraRunDirs.push({ runId: thirdRunId, runDir: thirdRunDir, role: "coder" });
				setup(world, { thirdRunId, thirdRunDir, thirdUsageFromLine, thirdResult, thirdUsageRecord });
			},
		});
	}

	// Last link omits the baseline and its transcript turn; the parent usage record still bills 700 tokens.
	{
		const world = buildChainWorld("resume-chain-absent-last", (w, third) => {
			delete third.thirdResult.details.usageFromLine;
			w.transcriptRecords.pop();
		});
		try {
			const { sub, accounting } = runResumeWorld(world);
			assert.equal(sub.resumeContinuations?.length ?? 0, 0, "no chained continuation may collapse");
			assert.ok(sub.captureIssues.includes("worker-resume-unproven"));
			assert.equal(accounting.tokens.known, false);
			assert.equal(accounting.tokens.workers, null);
			assert.equal(accounting.tokens.total, null);
			assert.equal(accounting.captureComplete, false);
			const thirdUsage = accounting.workers.find((worker: any) => worker.id === world.thirdRunId);
			assert.ok(thirdUsage, "last continuation spend must stay accounted");
			assert.equal(thirdUsage.source, "parent-usage");
			assert.equal(thirdUsage.tokens.observedTotalTokens, 700);
			assert.ok(accounting.tokens.observedWorkerTokens >= 2200 + 300 + 700);
		} finally {
			fs.rmSync(world.root, { recursive: true, force: true });
		}
	}

	// Middle link omits the baseline while the full transcript and usage records exist.
	{
		const world = buildChainWorld("resume-chain-absent-middle", (w) => {
			delete w.resumeResult.details.usageFromLine;
		});
		try {
			const { sub, accounting } = runResumeWorld(world);
			assert.equal(sub.resumeContinuations?.length ?? 0, 0, "no chained continuation may collapse");
			assert.ok(sub.captureIssues.includes("worker-resume-unproven"));
			assert.equal(accounting.tokens.known, false);
			assert.equal(accounting.tokens.workers, null);
			assert.equal(accounting.tokens.total, null);
			assert.equal(accounting.captureComplete, false);
			const middleUsage = accounting.workers.find((worker: any) => worker.id === world.resumeRunId);
			const thirdUsage = accounting.workers.find((worker: any) => worker.id === world.thirdRunId);
			assert.equal(middleUsage?.tokens.observedTotalTokens, 950);
			assert.equal(thirdUsage?.tokens.observedTotalTokens, 700);
		} finally {
			fs.rmSync(world.root, { recursive: true, force: true });
		}
	}

	// Chained segment totals disagree with the billed usage record.
	{
		const world = buildChainWorld("resume-chain-mismatch", (w, third) => {
			third.thirdUsageRecord.usage = { ...third.thirdUsageRecord.usage, totalTokens: 701 };
		});
		try {
			const { sub, accounting } = runResumeWorld(world);
			assert.equal(sub.resumeContinuations?.length ?? 0, 0, "no chained continuation may collapse");
			assert.ok(sub.captureIssues.includes("worker-resume-unproven"));
			assert.equal(accounting.tokens.known, false);
			assert.equal(accounting.tokens.workers, null);
			assert.equal(accounting.tokens.total, null);
			assert.equal(accounting.captureComplete, false);
			const thirdUsage = accounting.workers.find((worker: any) => worker.id === world.thirdRunId);
			assert.ok(thirdUsage, "mismatched continuation usage must stay observed, not discarded");
			assert.equal(thirdUsage.tokens.observedTotalTokens, 701);
		} finally {
			fs.rmSync(world.root, { recursive: true, force: true });
		}
	}
});

test("wave21 accounting: aborted assistant turns with no usage stay incomplete and are not masked by parent usage", () => {
	const root = makeTempDir("aborted-reviewer");
	try {
		const agentDir = path.join(root, "agent");
		const sessionDir = path.join(root, "sessions");
		fs.mkdirSync(sessionDir, { recursive: true });
		const parentId = "parent-aborted-1";
		const workerId = "reviewer-aborted";
		const runDir = path.join(agentDir, "subagents", parentId, workerId);
		const workerSessionDir = path.join(runDir, "session");
		fs.mkdirSync(workerSessionDir, { recursive: true });
		fs.writeFileSync(path.join(runDir, "brief.json"), JSON.stringify({ roleId: "security-reviewer" }));
		const workerRecords = [
			{ type: "session", id: workerId },
			{
				type: "message",
				id: "reviewer-turn-1",
				message: {
					role: "assistant",
					provider: "worker-provider",
					model: "worker-model",
					content: [{ type: "text", text: "first turn" }],
					usage: { input: 1000, output: 500, cacheRead: 200, cacheWrite: 0, totalTokens: 1700, cost: { total: 0.01 } },
					stopReason: "stop",
				},
			},
			{
				type: "message",
				id: "reviewer-turn-2",
				message: {
					role: "assistant",
					provider: "worker-provider",
					model: "worker-model",
					content: [{ type: "thinking", thinking: "cut off" }],
					usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { total: 0 } },
					stopReason: "aborted",
					errorMessage: "Request was aborted",
				},
			},
		];
		fs.writeFileSync(
			path.join(workerSessionDir, `2026-01-01T00-00-01-000Z_${workerId}.jsonl`),
			`${workerRecords.map((record) => JSON.stringify(record)).join("\n")}\n`,
		);
		const parentRecords = [
			{ type: "session", id: parentId },
			{
				type: "message",
				id: "parent-assistant",
				message: {
					role: "assistant",
					provider: "parent-provider",
					model: "parent-model",
					content: [{ type: "toolCall", id: "call-reviewer", name: "subagent", arguments: { role: "security-reviewer", task: "review" } }],
					usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: { total: 0.001 } },
				},
			},
			{
				type: "message",
				id: "parent-result",
				message: {
					role: "toolResult",
					toolCallId: "call-reviewer",
					toolName: "subagent",
					isError: false,
					details: { id: workerId, attempt: 1, mode: "standalone", role: "security-reviewer", provider: "worker-provider", model: "worker-model", runDir },
					content: [],
				},
			},
			// Deliberately present complete parent usage record must not mask the aborted turn.
			{
				type: "usage",
				id: "usage-reviewer",
				kind: "subagent",
				provider: "worker-provider",
				model: "worker-model",
				usage: { input: 1000, output: 500, cacheRead: 200, cacheWrite: 0, totalTokens: 1700, cost: { total: 0.01 } },
				note: `security-reviewer (${workerId})`,
			},
		];
		fs.writeFileSync(
			path.join(sessionDir, `2026-01-01T00-00-00-000Z_${parentId}.jsonl`),
			`${parentRecords.map((record) => JSON.stringify(record)).join("\n")}\n`,
		);
		const summary: any = summarizeEvents(parentRecords);
		const sub: any = collectSubagentAccounting({
			parentSessionId: parentId,
			agentDir,
			parentSessionDir: sessionDir,
		});
		const worker = sub.workers[0];
		assert.equal(worker.id, workerId);
		assert.equal(worker.missingSession, false);
		assert.equal(worker.incomplete, true);
		assert.equal(worker.tokensKnown, false);
		assert.equal(worker.tokens.totalTokens, null);
		assert.equal(worker.tokens.observedTotalTokens, 1700);
		assert.equal(worker.tokensFromUsageRecord, undefined, "parent usage must not fill an incomplete child transcript");
		assert.equal(sub.captureComplete, false);
		assert.ok(sub.captureIssues.includes("worker-session-incomplete"));
		const accounting: any = buildCellAccounting({
			protocolModel: "parent-provider/parent-model",
			summary,
			subagentAccounting: sub,
			captureComplete: true,
		});
		assert.equal(accounting.captureComplete, false);
		assert.equal(accounting.tokens.known, false);
		assert.equal(accounting.tokens.total, null);
		assert.ok(accounting.tokens.unknownReasons.includes("worker-session-incomplete"));
		assert.equal(accounting.models.verified, false);
		assert.ok(accounting.models.mismatchFlags.includes("usage-unknown"));
		assert.ok(accounting.models.mismatchFlags.includes("capture-incomplete"));
		assert.deepEqual(totalUsageSignal({ accounting }), {
			known: false,
			totalTokens: null,
			unknownReasons: accounting.tokens.unknownReasons,
		});
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test("wave21 accounting: missing assistant usage in a worker transcript is incomplete even with a complete usage record", () => {
	const root = makeTempDir("missing-usage-turn");
	try {
		const agentDir = path.join(root, "agent");
		const sessionDir = path.join(root, "sessions");
		fs.mkdirSync(sessionDir, { recursive: true });
		const parentId = "parent-missing-usage";
		const workerId = "worker-missing-usage";
		const runDir = path.join(agentDir, "subagents", parentId, workerId);
		const workerSessionDir = path.join(runDir, "session");
		fs.mkdirSync(workerSessionDir, { recursive: true });
		const workerRecords = [
			{ type: "session", id: workerId },
			{
				type: "message",
				id: "worker-turn-1",
				message: {
					role: "assistant",
					provider: "worker-provider",
					model: "worker-model",
					content: [{ type: "text", text: "no usage" }],
				},
			},
		];
		fs.writeFileSync(
			path.join(workerSessionDir, `2026-01-01T00-00-01-000Z_${workerId}.jsonl`),
			`${workerRecords.map((record) => JSON.stringify(record)).join("\n")}\n`,
		);
		const parentRecords = [
			{ type: "session", id: parentId },
			{
				type: "message",
				id: "parent-result",
				message: {
					role: "toolResult",
					toolCallId: "call-worker",
					toolName: "subagent",
					isError: false,
					details: { id: workerId, attempt: 1, mode: "standalone", role: "coder", provider: "worker-provider", model: "worker-model", runDir },
					content: [],
				},
			},
			{
				type: "usage",
				id: "usage-worker",
				kind: "subagent",
				provider: "worker-provider",
				model: "worker-model",
				usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { total: 0.001 } },
				note: `coder (${workerId})`,
			},
		];
		fs.writeFileSync(
			path.join(sessionDir, `2026-01-01T00-00-00-000Z_${parentId}.jsonl`),
			`${parentRecords.map((record) => JSON.stringify(record)).join("\n")}\n`,
		);
		const sub: any = collectSubagentAccounting({
			parentSessionId: parentId,
			agentDir,
			parentSessionDir: sessionDir,
		});
		const worker = sub.workers[0];
		assert.equal(worker.incomplete, true);
		assert.equal(worker.tokensKnown, false);
		assert.equal(worker.tokens.totalTokens, null);
		assert.equal(worker.tokensFromUsageRecord, undefined);
		assert.equal(sub.captureComplete, false);
		assert.ok(sub.captureIssues.includes("worker-session-incomplete"));
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test("wave21 resume: a proven continuation with an aborted attempt collapses but stays incomplete", () => {
	const world = buildResumeWorld("resume-aborted", {
		mutate(world: any) {
			world.transcriptRecords[world.transcriptRecords.length - 1] = {
				type: "message",
				id: `assistant-${world.resumeRunId}`,
				message: {
					role: "assistant",
					provider: world.workerProvider,
					model: world.workerModel,
					content: [{ type: "thinking", thinking: "cut off" }],
					usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { total: 0 } },
					stopReason: "aborted",
					errorMessage: "Request was aborted",
				},
			};
			world.parentRecords = world.parentRecords.filter((record: any) => record.id !== "usage-resume");
		},
	});
	try {
		const { sub, accounting } = runResumeWorld(world);
		assert.equal(sub.resumeContinuations?.length, 1, "the continuation itself is still proven");
		assert.equal(sub.workers.length, 2, "no empty placeholder for the proven continuation");
		assert.equal(sub.workers.some((worker: any) => worker.id === world.resumeRunId), false);
		const rootWorker = sub.workers.find((worker: any) => worker.id === world.baseRunId);
		assert.equal(rootWorker.incomplete, true);
		assert.equal(rootWorker.tokensKnown, false);
		assert.equal(rootWorker.tokens.totalTokens, null);
		assert.equal(sub.captureComplete, false);
		assert.equal(accounting.tokens.known, false);
		assert.equal(accounting.tokens.total, null);
		assert.equal(accounting.models.verified, false);
	} finally {
		fs.rmSync(world.root, { recursive: true, force: true });
	}
});

test("wave21 resume: nested resumed grandchild continuations collapse in the ancestor worker context", () => {
	const root = makeTempDir("nested-resume");
	try {
		const agentDir = path.join(root, "agent");
		const sessionDir = path.join(root, "sessions");
		fs.mkdirSync(sessionDir, { recursive: true });
		const parentId = "parent-nested";
		const workerId = "worker-parent";
		const grandchildId = "grandchild-base";
		const continuationId = "grandchild-resumed";
		const provider = "worker-provider";
		const model = "worker-model";
		const parentProvider = "parent-provider";
		const parentModel = "parent-model";
		const workerRunDir = path.join(agentDir, "subagents", parentId, workerId);
		const workerSessionDir = path.join(workerRunDir, "session");
		const workerTranscript = path.join(workerSessionDir, `2026-01-01T00-00-00-000Z_${workerId}.jsonl`);
		const grandchildRunDir = path.join(agentDir, "subagents", workerId, grandchildId);
		const grandchildSessionDir = path.join(grandchildRunDir, "session");
		const grandchildTranscript = path.join(
			grandchildSessionDir,
			`2026-01-01T00-00-01-000Z_${grandchildId}.jsonl`,
		);
		const continuationRunDir = path.join(agentDir, "subagents", workerId, continuationId);
		const grandchildUsage1 = { input: 30, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 400, cost: { total: 0.004 } };
		const grandchildUsage2 = { input: 10, output: 10, cacheRead: 180, cacheWrite: 0, totalTokens: 200, cost: { total: 0.002 } };
		const grandchildLines = [
			{ type: "session", id: grandchildId },
			{ type: "model_change", id: `mc-${grandchildId}`, provider, modelId: model },
			{
				type: "message",
				id: `assistant-${grandchildId}`,
				message: {
					role: "assistant",
					provider,
					model,
					content: [{ type: "text", text: "grandchild one" }],
					usage: grandchildUsage1,
				},
			},
		];
		const grandchildUsageFromLine = grandchildLines.length;
		grandchildLines.push({
			type: "message",
			id: `assistant-${continuationId}`,
			message: {
				role: "assistant",
				provider,
				model,
				content: [{ type: "text", text: "grandchild two" }],
				usage: grandchildUsage2,
			},
		});
		fs.mkdirSync(grandchildSessionDir, { recursive: true });
		fs.writeFileSync(grandchildTranscript, `${grandchildLines.map((record) => JSON.stringify(record)).join("\n")}\n`);
		fs.writeFileSync(path.join(grandchildRunDir, "brief.json"), JSON.stringify({ roleId: "coder" }));
		fs.mkdirSync(path.join(continuationRunDir, "session"), { recursive: true });
		fs.writeFileSync(path.join(continuationRunDir, "brief.json"), JSON.stringify({ roleId: "coder" }));

		const workerUsage1 = { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 50, cost: { total: 0.001 } };
		const workerUsage2 = { input: 5, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 25, cost: { total: 0.0005 } };
		const workerRecords = [
			{ type: "session", id: workerId },
			{ type: "model_change", id: `mc-${workerId}`, provider, modelId: model },
			{
				type: "message",
				id: "worker-assistant-1",
				message: {
					role: "assistant",
					provider,
					model,
					content: [
						{
							type: "toolCall",
							id: "call-grandchild",
							name: "subagent",
							arguments: { role: "coder", task: "grandchild work" },
						},
					],
					usage: workerUsage1,
				},
			},
			{
				type: "message",
				id: "worker-result-grandchild",
				message: {
					role: "toolResult",
					toolCallId: "call-grandchild",
					toolName: "subagent",
					isError: false,
					details: {
						id: grandchildId,
						attempt: 1,
						mode: "standalone",
						role: "coder",
						provider,
						model,
						runDir: grandchildRunDir,
					},
					content: [],
				},
			},
			{
				type: "message",
				id: "worker-assistant-2",
				message: {
					role: "assistant",
					provider,
					model,
					content: [
						{
							type: "toolCall",
							id: "call-grandchild-resume",
							name: "subagent_resume",
							arguments: { id: grandchildId, message: "continue grandchild" },
						},
					],
					usage: workerUsage2,
				},
			},
			{
				type: "message",
				id: "worker-result-grandchild-resume",
				message: {
					role: "toolResult",
					toolCallId: "call-grandchild-resume",
					toolName: "subagent_resume",
					isError: false,
					details: {
						id: continuationId,
						resumeOf: grandchildId,
						mode: "resume",
						attempt: 2,
						role: "coder",
						provider,
						model,
						sessionFile: grandchildTranscript,
						runDir: continuationRunDir,
						usageFromLine: grandchildUsageFromLine,
					},
					content: [],
				},
			},
			{
				type: "usage",
				id: "usage-grandchild",
				kind: "subagent",
				provider,
				model,
				usage: grandchildUsage1,
				note: `coder (${grandchildId})`,
			},
			{
				type: "usage",
				id: "usage-grandchild-resume",
				kind: "subagent",
				provider,
				model,
				usage: grandchildUsage2,
				note: `coder (${continuationId})`,
			},
		];
		fs.mkdirSync(workerSessionDir, { recursive: true });
		fs.writeFileSync(workerTranscript, `${workerRecords.map((record) => JSON.stringify(record)).join("\n")}\n`);
		fs.writeFileSync(path.join(workerRunDir, "brief.json"), JSON.stringify({ roleId: "coder" }));

		const parentAssistantUsage = { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: { total: 0.001 } };
		const parentRecords = [
			{ type: "session", id: parentId },
			{ type: "model_change", id: "mc-parent", provider: parentProvider, modelId: parentModel },
			{
				type: "message",
				id: "parent-assistant",
				message: {
					role: "assistant",
					provider: parentProvider,
					model: parentModel,
					content: [
						{
							type: "toolCall",
							id: "call-worker",
							name: "subagent",
							arguments: { role: "coder", task: "manage grandchild" },
						},
					],
					usage: parentAssistantUsage,
				},
			},
			{
				type: "message",
				id: "parent-result",
				message: {
					role: "toolResult",
					toolCallId: "call-worker",
					toolName: "subagent",
					isError: false,
					details: {
						id: workerId,
						attempt: 1,
						mode: "standalone",
						role: "coder",
						provider,
						model,
						runDir: workerRunDir,
					},
					content: [],
				},
			},
			{
				type: "usage",
				id: "usage-worker",
				kind: "subagent",
				provider,
				model,
				usage: { input: 15, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 75, cost: { total: 0.0015 } },
				note: `coder (${workerId})`,
			},
		];
		fs.writeFileSync(
			path.join(sessionDir, `2026-01-01T00-00-00-000Z_${parentId}.jsonl`),
			`${parentRecords.map((record) => JSON.stringify(record)).join("\n")}\n`,
		);
		const summary: any = summarizeEvents(parentRecords);
		const sub: any = collectSubagentAccounting({
			parentSessionId: parentId,
			agentDir,
			parentSessionDir: sessionDir,
		});
		assert.equal(sub.resumeContinuations.length, 1);
		assert.equal(sub.resumeContinuations[0].rootId, grandchildId);
		assert.equal(sub.resumeContinuations[0].contextId, workerId);
		assert.deepEqual(sub.resumeContinuations[0].continuationIds, [continuationId]);
		assert.equal(sub.workers.some((worker: any) => worker.id === continuationId), false);
		assert.equal(sub.workers.some((worker: any) => worker.source === "parent-usage" && worker.id === continuationId), false);
		const nestedRoot = sub.workers.find((worker: any) => worker.id === grandchildId);
		assert.equal(nestedRoot.tokens.totalTokens, 600);
		assert.equal(nestedRoot.parentWorkerId, workerId);
		assert.equal(sub.captureComplete, true);
		assert.equal(sub.subagentTokens, 675);
		const accounting: any = buildCellAccounting({
			protocolModel: `${parentProvider}/${parentModel}`,
			summary,
			subagentAccounting: sub,
			captureComplete: true,
		});
		assert.equal(accounting.expectedWorkers, 1);
		assert.equal(accounting.workers.length, 2);
		assert.equal(accounting.workerCountMismatch, false);
		assert.equal(accounting.captureComplete, true);
		assert.equal(accounting.tokens.known, true);
		assert.equal(accounting.tokens.workers, 675);
		assert.equal(accounting.tokens.observedWorkerTokens, 675);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test("wave21 resume: a continuation killed before writing any turn collapses but stays unknown", () => {
	const world = buildResumeWorld("resume-killed-before-turn", {
		mutate(world: any) {
			world.transcriptRecords.pop();
			world.parentRecords = world.parentRecords.filter((record: any) => record.id !== "usage-resume");
		},
	});
	try {
		const { sub, accounting } = runResumeWorld(world);
		assert.equal(sub.resumeContinuations?.length, 1);
		assert.equal(sub.workers.length, 2, "proven continuation still has no empty placeholder");
		const rootWorker = sub.workers.find((worker: any) => worker.id === world.baseRunId);
		assert.equal(rootWorker.incomplete, true);
		assert.equal(rootWorker.tokensKnown, false);
		assert.equal(rootWorker.tokens.totalTokens, null);
		assert.equal(sub.captureComplete, false);
		assert.ok(sub.captureIssues.includes("worker-session-incomplete"));
		assert.equal(accounting.tokens.known, false);
		assert.equal(accounting.tokens.total, null);
		assert.equal(accounting.models.verified, false);
	} finally {
		fs.rmSync(world.root, { recursive: true, force: true });
	}
});
