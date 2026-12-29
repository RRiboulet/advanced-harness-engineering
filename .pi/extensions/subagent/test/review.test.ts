// Load guard + behavior tests for review.ts.
//
// Part 1 is a load guard: review.ts must load under a strict ESM linker. pi
// loads extensions through jiti, whose CJS interop resolves missing named
// exports lazily — a module importing a symbol that pi 1.0 removed still
// "loads" through jiti and only fails when the code path runs. Importing the
// module here with `node --test` uses the real ESM linker, so a removed import
// fails at load time and this test goes red.
//
// Part 2 exercises the helpers the local testability refactor moved out of the
// factory and exposed via the `__test__` export: the arg parsers, PR-ref
// parsing, and the rubric/verdict logic the review loop relies on. These are
// the parts of the vendored file we changed, and upstream ships them with no
// tests at all.
//
// Importing the module has no side effects: the factory is only called when
// pi actually loads the extension.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { test } from "node:test";

import { DELEGATION_CONFIG_ENV, DELEGATION_ENV } from "../../orchestrator/delegation.ts";
import {
	ORCHESTRATION_EVENTS,
	publishOrchestrationEvent,
	subscribeOrchestrationEvent,
	type SubagentDispatchPayload,
	type SubagentDispatchResult,
} from "../../orchestrator/events.ts";
import orchestratorExtension from "../../orchestrator/index.ts";
import { createFakeHost } from "./fake-pi.ts";
import { waitFor, withEnv } from "./helpers.ts";
import { waitForRunStatus, withHarness } from "./lifecycle-harness.ts";

const SPECIFIER = new URL("../../review.ts", import.meta.url).href;

type ReviewTargetShape = {
	type: string;
	branch?: string;
	sha?: string;
	title?: string;
	paths?: string[];
	ref?: string;
	prNumber?: number;
	baseBranch?: string;
};

type ParsedArgs = {
	target: ReviewTargetShape | null;
	extraInstruction?: string;
	error?: string;
};

type ReviewHelpers = {
	parseReviewPaths: (value: string) => string[];
	tokenizeArgs: (value: string) => string[];
	parseArgs: (args: string | undefined) => ParsedArgs;
	parsePrReference: (ref: string) => number | null;
	parseMarkdownHeading: (line: string) => { level: number; title: string } | null;
	getFindingsSectionBounds: (lines: string[]) => { start: number; end: number } | null;
	isLikelyFindingLine: (line: string) => boolean;
	normalizeVerdictValue: (value: string) => string;
	isNeedsAttentionVerdictValue: (value: string) => boolean;
	hasNeedsAttentionVerdict: (messageText: string) => boolean;
	hasBlockingReviewFindings: (messageText: string) => boolean;
	getUserFacingHint: (target: ReviewTargetShape) => string;
	extractAssistantTextContent: (content: unknown) => string;
};

async function loadHelpers(): Promise<ReviewHelpers> {
	const module = (await import(SPECIFIER)) as { default?: unknown; __test__?: ReviewHelpers };
	assert.ok(typeof module.default === "function", "review.ts must export a default extension factory");
	assert.ok(module.__test__ !== undefined, "review.ts must export __test__ (see the file header)");
	return module.__test__ as ReviewHelpers;
}

test("review.ts loads under strict ESM with a __test__ export", async () => {
	// The load guard itself: fail at import time on a removed pi symbol, and
	// keep the __test__ tail load-bearing for the behavior tests below.
	await loadHelpers();
});

test("tokenizeArgs splits on whitespace and honours quoted spans", async () => {
	const { tokenizeArgs } = await loadHelpers();
	assert.deepEqual(tokenizeArgs("branch main"), ["branch", "main"]);
	assert.deepEqual(tokenizeArgs('--extra "focus on perf"'), ["--extra", "focus on perf"]);
	assert.deepEqual(tokenizeArgs("--extra 'focus on perf'"), ["--extra", "focus on perf"]);
	assert.deepEqual(tokenizeArgs('say "hello\\" world"'), ["say", 'hello" world']);
	assert.deepEqual(tokenizeArgs(""), []);
});

test("parseArgs resolves every review mode", async () => {
	const { parseArgs } = await loadHelpers();
	assert.deepEqual(parseArgs(undefined), { target: null });
	assert.deepEqual(parseArgs("   "), { target: null });
	assert.deepEqual(parseArgs("uncommitted"), { target: { type: "uncommitted" }, extraInstruction: undefined });
	assert.deepEqual(parseArgs("branch main"), { target: { type: "baseBranch", branch: "main" }, extraInstruction: undefined });
	assert.deepEqual(parseArgs("branch"), { target: null, extraInstruction: undefined });
	assert.deepEqual(parseArgs("commit abc123"), { target: { type: "commit", sha: "abc123", title: undefined }, extraInstruction: undefined });
	assert.deepEqual(parseArgs("commit abc123 add docs"), { target: { type: "commit", sha: "abc123", title: "add docs" }, extraInstruction: undefined });
	assert.deepEqual(parseArgs("folder src docs"), { target: { type: "folder", paths: ["src", "docs"] }, extraInstruction: undefined });
	assert.deepEqual(parseArgs("pr 123"), { target: { type: "pr", ref: "123" }, extraInstruction: undefined });
	assert.deepEqual(parseArgs("bogus"), { target: null, extraInstruction: undefined });
});

test("parseArgs handles --extra and reports a missing value", async () => {
	const { parseArgs } = await loadHelpers();
	assert.deepEqual(parseArgs("--extra focus uncommitted"), { target: { type: "uncommitted" }, extraInstruction: "focus" });
	assert.deepEqual(parseArgs('--extra "focus on perf" uncommitted'), { target: { type: "uncommitted" }, extraInstruction: "focus on perf" });
	assert.deepEqual(parseArgs("--extra=perf uncommitted"), { target: { type: "uncommitted" }, extraInstruction: "perf" });
	assert.deepEqual(parseArgs("--extra"), { target: null, error: "Missing value for --extra" });
});

test("parseReviewPaths splits paths and drops empty entries", async () => {
	const { parseReviewPaths } = await loadHelpers();
	assert.deepEqual(parseReviewPaths("src docs"), ["src", "docs"]);
	assert.deepEqual(parseReviewPaths("  a   b\tc "), ["a", "b", "c"]);
	assert.deepEqual(parseReviewPaths(""), []);
});

test("parsePrReference accepts a number or a GitHub pull URL", async () => {
	const { parsePrReference } = await loadHelpers();
	assert.equal(parsePrReference("123"), 123);
	assert.equal(parsePrReference(" 789 "), 789);
	assert.equal(parsePrReference("https://github.com/owner/repo/pull/123"), 123);
	assert.equal(parsePrReference("github.com/owner/repo/pull/456"), 456);
	assert.equal(parsePrReference("0"), null);
	assert.equal(parsePrReference("not a pr"), null);
});

test("parseMarkdownHeading reads level and title", async () => {
	const { parseMarkdownHeading } = await loadHelpers();
	assert.deepEqual(parseMarkdownHeading("## Verdict"), { level: 2, title: "Verdict" });
	assert.deepEqual(parseMarkdownHeading("###### Deep ##"), { level: 6, title: "Deep" });
	assert.deepEqual(parseMarkdownHeading("not a heading"), null);
});

test("getFindingsSectionBounds spans only the findings section", async () => {
	const { getFindingsSectionBounds } = await loadHelpers();
	const lines = ["## Findings", "- [P1] auth bypass", "## Verdict", "needs attention"];
	assert.deepEqual(getFindingsSectionBounds(lines), { start: 1, end: 2 });
	assert.equal(getFindingsSectionBounds(["nothing about findings"]), null);
});

test("verdict values normalize and classify", async () => {
	const { normalizeVerdictValue, isNeedsAttentionVerdictValue } = await loadHelpers();
	assert.equal(normalizeVerdictValue("  - needs attention "), "needs attention");
	assert.equal(normalizeVerdictValue("`needs attention`"), "needs attention");
	assert.equal(isNeedsAttentionVerdictValue("needs attention"), true);
	assert.equal(isNeedsAttentionVerdictValue("correct"), false);
	assert.equal(isNeedsAttentionVerdictValue("not needs attention"), false);
	assert.equal(isNeedsAttentionVerdictValue("correct or needs attention"), false);
});

test("hasNeedsAttentionVerdict reads verdict lines and headings", async () => {
	const { hasNeedsAttentionVerdict } = await loadHelpers();
	assert.equal(hasNeedsAttentionVerdict("## Verdict\nneeds attention"), true);
	assert.equal(hasNeedsAttentionVerdict("Verdict: needs attention"), true);
	assert.equal(hasNeedsAttentionVerdict("- Verdict: correct"), false);
	assert.equal(hasNeedsAttentionVerdict("nothing to see"), false);
});

test("hasBlockingReviewFindings requires a tagged P0-P2 finding", async () => {
	const { hasBlockingReviewFindings } = await loadHelpers();
	const blocking = ["## Findings", "- [P1] auth bypass in login", "## Verdict", "needs attention"].join("\n");
	assert.equal(hasBlockingReviewFindings(blocking), true);
	const p3Only = ["## Findings", "- [P3] cosmetic nit"].join("\n");
	assert.equal(hasBlockingReviewFindings(p3Only), false);
	assert.equal(hasBlockingReviewFindings(""), false);
});

test("hasBlockingReviewFindings skips [P] tags inside code fences", async () => {
	const { hasBlockingReviewFindings } = await loadHelpers();
	const fenced = ["## Findings", "```", "- [P1] auth bypass, shown as example code", "```"].join("\n");
	assert.equal(hasBlockingReviewFindings(fenced), false);
	const unfenced = ["## Findings", "- [P1] auth bypass"].join("\n");
	assert.equal(hasBlockingReviewFindings(unfenced), true);
});

test("hasBlockingReviewFindings falls back to the verdict without tagged findings", async () => {
	const { hasBlockingReviewFindings } = await loadHelpers();
	const untagged = ["## Findings", "- login flow looks suspicious, but untagged", "## Verdict", "needs attention"].join("\n");
	assert.equal(hasBlockingReviewFindings(untagged), true);
	const untaggedCorrect = ["## Findings", "- login flow looks suspicious, but untagged", "## Verdict", "correct"].join("\n");
	assert.equal(hasBlockingReviewFindings(untaggedCorrect), false);
});

test("getUserFacingHint summarises a target", async () => {
	const { getUserFacingHint } = await loadHelpers();
	assert.equal(getUserFacingHint({ type: "uncommitted" }), "current changes");
	assert.equal(getUserFacingHint({ type: "baseBranch", branch: "main" }), "changes against 'main'");
	assert.equal(getUserFacingHint({ type: "commit", sha: "abcdef0123", title: "fix bug" }), "commit abcdef0: fix bug");
	assert.equal(
		getUserFacingHint({ type: "folder", paths: ["src", "docs", "tests", "scripts", "config"] }),
		"folders: src, docs, tests, scripts, config",
	);
	// Titles over 30 chars are trimmed to 27 plus an ellipsis.
	const prHint = getUserFacingHint({ type: "pullRequest", prNumber: 9, baseBranch: "dev", title: "a deliberately long pull request title" });
	assert.equal(prHint.length, 37); // "PR #9: " + 27 chars + "..."
	assert.ok(prHint.startsWith("PR #9: ") && prHint.endsWith("..."));
});

test("extractAssistantTextContent pulls text parts from a message", async () => {
	const { extractAssistantTextContent } = await loadHelpers();
	assert.equal(extractAssistantTextContent("  hello "), "hello");
	assert.equal(
		extractAssistantTextContent([
			{ type: "text", text: "line one" },
			{ type: "tool_use", id: "x", name: "bash" },
			{ type: "text", text: "  line two  " },
		]),
		"line one\n  line two", // parts join verbatim; only the outer edges trim
	);
	assert.equal(extractAssistantTextContent({ not: "content" }), "");
});

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
	const dir = await mkdtemp(path.join(tmpdir(), "review-ext-test-"));
	try {
		return await fn(dir);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

async function loadReviewExtension() {
	const module = (await import(SPECIFIER)) as {
		default: (pi: unknown) => void;
		__test__: ReviewHelpers;
	};
	return module.default;
}

test("ORCHESTRATION_EVENTS exposes subagentDispatch channel", () => {
	assert.equal(
		(ORCHESTRATION_EVENTS as Record<string, string>).subagentDispatch,
		"orchestrator:subagent-dispatch",
	);
});

test("/review dispatches an isolated reviewer subagent with rubric, guidelines, and inherited model", async () => {
	const reviewExtension = await loadReviewExtension();
	await withTempDir(async (cwd) => {
		await mkdir(path.join(cwd, ".pi"), { recursive: true });
		await writeFile(path.join(cwd, "REVIEW_GUIDELINES.md"), "Always check fail-fast error propagation.\n", "utf8");

		const host = createFakeHost({
			cwd,
			hasUI: true,
			model: { provider: "example-anthropic", id: "frontier-model" },
			exec: async (command, args) => {
				if (command === "git" && args[0] === "rev-parse" && args[1] === "--git-dir") {
					return { stdout: ".git\n", stderr: "", code: 0, killed: false, truncated: false };
				}
				return { stdout: "", stderr: "", code: 0, killed: false, truncated: false };
			},
		});

		const sendUserMessageCalls: unknown[] = [];
		(host.pi as unknown as Record<string, unknown>).sendUserMessage = (...args: unknown[]) => {
			sendUserMessageCalls.push(args);
		};

		const dispatched: SubagentDispatchPayload[] = [];
		const channel = (ORCHESTRATION_EVENTS as Record<string, string>).subagentDispatch;
		assert.ok(channel, "subagentDispatch channel must exist");
		subscribeOrchestrationEvent(host.pi, channel as never, (rawPayload) => {
			const payload = rawPayload as unknown as SubagentDispatchPayload;
			dispatched.push(payload);
			payload.onAccepted?.();
			payload.onDispatched?.({
				ok: true,
				runId: "rev-run-1",
				provider: "example-anthropic",
				model: "frontier-model",
				thinking: "high",
			});
		});

		reviewExtension(host.pi);
		await host.fire("session_start", {});
		await host.runCommand("review", 'uncommitted --extra "focus on auth checks"');

		assert.equal(sendUserMessageCalls.length, 0, "review must never call pi.sendUserMessage");
		assert.equal(host.messages.length, 0, "review must never send session messages directly");
		assert.equal(dispatched.length, 1);

		const req = dispatched[0]!;
		assert.equal(req.role, "reviewer");
		assert.deepEqual(req.tools, ["read", "grep", "find", "ls", "bash"]);
		assert.equal(req.thinking, "high");
		assert.equal(req.handoff, false);
		assert.equal(req.provider, undefined, "provider must be omitted for frontier inheritance");
		assert.equal(req.model, undefined, "model must be omitted for frontier inheritance");
		assert.equal(req.cwd, cwd);
		assert.match(req.task, /# Review Guidelines/);
		assert.match(req.task, /Review the current code changes/);
		assert.match(req.task, /focus on auth checks/);
		assert.match(req.task, /Always check fail-fast error propagation\./);
		assert.ok(
			host.notifications.some((n) => n.message.includes("rev-run-1")),
			"user should be notified with the dispatched runId",
		);

		host.pi.events.emit(ORCHESTRATION_EVENTS.runSettled, {
			runId: "rev-run-1",
			status: "completed",
			role: "reviewer",
			finishedAt: Date.now(),
		});
		assert.ok(
			host.notifications.some((n) => n.message.includes("rev-run-1") && /completed/i.test(n.message)),
			"user should be notified when the review run settles",
		);
		assert.equal(sendUserMessageCalls.length, 0);
	});
});

test("/review prompt carries prior open findings for the change and forbids self-accepted deferrals", async () => {
	const reviewExtension = await loadReviewExtension();
	const { reviewChangeKey, REVIEW_FINDINGS_ENTRY_TYPE } = await import("../../orchestrator/review-findings.ts");
	await withTempDir(async (cwd) => {
		const changeKey = reviewChangeKey(cwd);
		const branch = [{
			type: "custom",
			id: "ledger-1",
			customType: REVIEW_FINDINGS_ENTRY_TYPE,
			data: {
				version: 1,
				changeKey,
				findings: [{
					id: "R2",
					changeKey,
					severity: "P1",
					summary: "Null check missing",
					evidence: "src/app.ts:10",
					revision: "rev-1",
					disposition: "open",
					firstSeenAt: 1,
					updatedAt: 1,
				}],
			},
		}];
		const host = createFakeHost({
			cwd,
			hasUI: true,
			model: { provider: "example-anthropic", id: "frontier-model" },
			branch,
			exec: async (command, args) => {
				if (command === "git" && args[0] === "rev-parse" && args[1] === "--git-dir") {
					return { stdout: ".git\n", stderr: "", code: 0, killed: false, truncated: false };
				}
				return { stdout: "", stderr: "", code: 0, killed: false, truncated: false };
			},
		});
		const dispatched: SubagentDispatchPayload[] = [];
		subscribeOrchestrationEvent(host.pi, ORCHESTRATION_EVENTS.subagentDispatch, (raw) => {
			const payload = raw as unknown as SubagentDispatchPayload;
			dispatched.push(payload);
			payload.onAccepted?.();
			payload.onDispatched?.({ ok: true, runId: "rev-run-prior" });
		});
		reviewExtension(host.pi);
		await host.fire("session_start", {});
		await host.runCommand("review", "uncommitted");
		assert.equal(dispatched.length, 1);
		const task = dispatched[0]!.task;
		assert.match(task, /Earlier findings for this change/);
		assert.match(task, /R2 \[P1\] Null check missing \(evidence: src\/app\.ts:10; revision: rev-1\)/);
		assert.match(task, /Do not claim user acceptance for deferred risk yourself/);
	});
});

test("/review drops /end-review, loop-fixing, and parent-session branch prompts", async () => {
	const reviewExtension = await loadReviewExtension();
	await withTempDir(async (cwd) => {
		const selectPrompts: string[] = [];
		const host = createFakeHost({
			cwd,
			hasUI: true,
			branch: [{ type: "message", id: "m1", message: { role: "user", content: "existing turn" } }],
			exec: async (command, args) => {
				if (command === "git" && args[0] === "rev-parse" && args[1] === "--git-dir") {
					return { stdout: ".git\n", stderr: "", code: 0, killed: false, truncated: false };
				}
				return { stdout: "", stderr: "", code: 0, killed: false, truncated: false };
			},
		});
		host.ctx.ui.select = async (title: string) => {
			selectPrompts.push(title);
			return undefined;
		};

		const sendUserMessageCalls: unknown[] = [];
		(host.pi as unknown as Record<string, unknown>).sendUserMessage = (...args: unknown[]) => {
			sendUserMessageCalls.push(args);
		};

		const channel = (ORCHESTRATION_EVENTS as Record<string, string>).subagentDispatch;
		assert.ok(channel, "subagentDispatch channel must exist");
		subscribeOrchestrationEvent(host.pi, channel as never, (rawPayload) => {
			const payload = rawPayload as unknown as SubagentDispatchPayload;
			payload.onAccepted?.();
			payload.onDispatched?.({ ok: true, runId: "rev-run-2" });
		});

		reviewExtension(host.pi);
		await host.fire("session_start", {});
		assert.equal(host.commands.has("end-review"), false, "/end-review command must be removed");

		await host.runCommand("review", "uncommitted");
		assert.deepEqual(selectPrompts, [], "should not prompt for Empty branch vs Current session");
		assert.equal(sendUserMessageCalls.length, 0);
	});
});

test("/review notifies with an error when no subagent dispatcher is registered", async () => {
	const reviewExtension = await loadReviewExtension();
	await withTempDir(async (cwd) => {
		const host = createFakeHost({
			cwd,
			hasUI: true,
			exec: async (command, args) => {
				if (command === "git" && args[0] === "rev-parse" && args[1] === "--git-dir") {
					return { stdout: ".git\n", stderr: "", code: 0, killed: false, truncated: false };
				}
				return { stdout: "", stderr: "", code: 0, killed: false, truncated: false };
			},
		});
		const sendUserMessageCalls: unknown[] = [];
		(host.pi as unknown as Record<string, unknown>).sendUserMessage = (...args: unknown[]) => {
			sendUserMessageCalls.push(args);
		};

		reviewExtension(host.pi);
		await host.fire("session_start", {});
		await host.runCommand("review", "uncommitted");

		assert.equal(sendUserMessageCalls.length, 0);
		assert.ok(
			host.notifications.some((n) => n.type === "error" && /subagent|dispatcher/i.test(n.message)),
			"should notify an error when no subagent dispatcher handles the event",
		);
	});
});

test("reviewExtension + orchestrator delegation marks reviewVerified when dispatched reviewer run settles", async () => {
	const reviewExtension = await loadReviewExtension();
	await withTempDir((cwd) => withEnv({
		PI_CODING_AGENT_DIR: path.join(cwd, ".test-agent-dir"),
		[DELEGATION_CONFIG_ENV]: undefined,
		[DELEGATION_ENV]: "enforce",
	}, async () => {
		await mkdir(path.join(cwd, ".pi"), { recursive: true });
		const host = createFakeHost({
			cwd,
			hasUI: true,
			trusted: true,
			model: { provider: "example-anthropic", id: "frontier-model" },
			exec: async (command, args) => {
				if (command === "git" && args[0] === "rev-parse" && args[1] === "--git-dir") {
					return { stdout: ".git\n", stderr: "", code: 0, killed: false, truncated: false };
				}
				return { stdout: "", stderr: "", code: 0, killed: false, truncated: false };
			},
		});

		orchestratorExtension(host.pi, { role: "parent" });
		reviewExtension(host.pi);

		const channel = (ORCHESTRATION_EVENTS as Record<string, string>).subagentDispatch;
		assert.ok(channel, "subagentDispatch channel must exist");
		let dispatchedRunId = "";
		let dispatchedStartedAt = 0;
		subscribeOrchestrationEvent(host.pi, channel as never, (rawPayload) => {
			const payload = rawPayload as unknown as SubagentDispatchPayload;
			dispatchedRunId = "rev-int-1";
			dispatchedStartedAt = Date.now();
			payload.onAccepted?.();
			publishOrchestrationEvent(host.pi, ORCHESTRATION_EVENTS.runStarted, {
				runId: dispatchedRunId,
				status: "running",
				role: payload.role,
				provider: "example-anthropic",
				model: "frontier-model",
				startedAt: dispatchedStartedAt,
				at: dispatchedStartedAt,
			});
			payload.onDispatched?.({
				ok: true,
				runId: dispatchedRunId,
				provider: "example-anthropic",
				model: "frontier-model",
				thinking: payload.thinking,
			});
		});

		await host.fire("session_start", {});
		await host.fire("before_agent_start", {
			type: "before_agent_start",
			messageType: "user",
			prompt: "Implement multi-file change",
			systemPrompt: "base",
			systemPromptOptions: { sections: {} },
		});

		const editTime = Date.now() - 100;
		host.pi.events.emit(ORCHESTRATION_EVENTS.runSettled, {
			runId: "coder-1",
			status: "completed",
			role: "coder",
			startedAt: editTime,
			finishedAt: editTime + 20,
			activitySummary: {
				editedFiles: [
					{ path: "src/a.ts", changedLines: 10 },
					{ path: "src/b.ts", changedLines: 10 },
					{ path: "src/c.ts", changedLines: 10 },
				],
				passedCommands: [{ command: "node --test", at: editTime + 15 }],
				lastEditAt: editTime + 10,
			},
		});

		const blocked = (await host.fire("tool_call", {
			toolName: "bash",
			input: { command: "git commit -m 'wip'" },
		})) as { block?: boolean; reason?: string } | undefined;
		assert.equal(blocked?.block, true);
		assert.match(blocked?.reason ?? "", /code-review/);

		await host.runCommand("review", "uncommitted");
		assert.equal(dispatchedRunId, "rev-int-1");

		host.pi.events.emit(ORCHESTRATION_EVENTS.runSettled, {
			runId: dispatchedRunId,
			status: "completed",
			role: "reviewer",
			startedAt: dispatchedStartedAt,
			finishedAt: dispatchedStartedAt + 50,
			report: { status: "ok", summary: "LGTM", unresolved: [] },
		});

		const allowed = await host.fire("tool_call", {
			toolName: "bash",
			input: { command: "git commit -m 'feat'" },
		});
		assert.equal(allowed, undefined, "git commit should succeed once reviewer run settles");

		// Small follow-up edit re-arms the review gate and /review satisfies it again
		await host.fire("tool_call", { toolName: "read", input: { path: "src/a.ts" } });
		await host.fire("tool_result", { toolName: "read", input: { path: "src/a.ts" }, isError: false, content: [] });
		await host.fire("tool_call", { toolName: "edit", input: { path: "src/a.ts", oldText: "x", newText: "y" } });
		await host.fire("tool_result", {
			toolName: "edit",
			input: { path: "src/a.ts", oldText: "x", newText: "y" },
			isError: false,
			content: [],
		});
		await host.fire("tool_result", { toolName: "bash", input: { command: "node --test" }, isError: false, content: [] });

		const reblocked = (await host.fire("tool_call", {
			toolName: "bash",
			input: { command: "git commit -m 'follow-up'" },
		})) as { block?: boolean; reason?: string } | undefined;
		assert.equal(reblocked?.block, true);
		assert.match(reblocked?.reason ?? "", /code-review/);

		await host.runCommand("review", "uncommitted --force");
		host.pi.events.emit(ORCHESTRATION_EVENTS.runSettled, {
			runId: dispatchedRunId,
			status: "completed",
			role: "reviewer",
			startedAt: dispatchedStartedAt,
			finishedAt: dispatchedStartedAt + 50,
			report: { status: "ok", summary: "LGTM", unresolved: [] },
		});
		assert.equal(
			await host.fire("tool_call", { toolName: "bash", input: { command: "git commit -m 'follow-up'" } }),
			undefined,
		);
	}));
});

test("subagent extension handles ORCHESTRATION_EVENTS.subagentDispatch and emits runStarted/runSettled", async () => {
	await withHarness({}, async (h) => {
		const channel = (ORCHESTRATION_EVENTS as Record<string, string>).subagentDispatch;
		assert.ok(channel, "subagentDispatch channel must exist");

		let dispatchResult: SubagentDispatchResult | undefined;
		publishOrchestrationEvent(h.pi as never, channel as never, {
			task: "Review uncommitted changes",
			cwd: h.ctx.cwd as string,
			role: "reviewer",
			tools: ["read", "grep", "find", "ls", "bash"],
			thinking: "high",
			handoff: false,
			source: "review-command",
			onDispatched: (res) => {
				dispatchResult = res;
			},
		} as never);

		await waitFor(() => dispatchResult !== undefined);
		assert.equal(dispatchResult?.ok, true);
		assert.ok(dispatchResult?.runId);
		assert.equal(dispatchResult?.provider, "example");
		assert.equal(dispatchResult?.model, "parent/model");
		assert.equal(dispatchResult?.thinking, "high");

		const runs = await h.readRuns();
		const run = runs.find((r) => r.id === dispatchResult?.runId);
		assert.ok(run);
		assert.equal(run.role, "reviewer");
		assert.deepEqual(run.tools, ["read", "grep", "find", "ls", "bash"]);
		assert.equal(run.thinking, "high");
		assert.equal(run.mode, "standalone");

		await h.completeRun(run, { output: "## Verdict\ncorrect\n" });

		await waitFor(() =>
			h.events.some(
				(e) =>
					e.channel === ORCHESTRATION_EVENTS.runSettled &&
					(e.data as { runId?: string }).runId === run.id,
			),
		);
		const settled = h.events.find(
			(e) =>
				e.channel === ORCHESTRATION_EVENTS.runSettled &&
				(e.data as { runId?: string }).runId === run.id,
		);
		assert.equal((settled?.data as { role?: string; status?: string }).role, "reviewer");
		assert.equal((settled?.data as { role?: string; status?: string }).status, "completed");
	});
});

test("review-command notification pins findings to the dispatch branch across a branch switch", async () => {
	const { hasUnaccountedBlockingFindings, restoreReviewFindings, reviewChangeKey } = await import("../../orchestrator/review-findings.ts");
	const { REPORT_FENCE } = await import("../report.ts");
	await withTempDir(async (cwd) => {
		const git = (...args: string[]) => execFileSync("git", args, { cwd, stdio: "ignore" });
		git("init");
		git("config", "user.email", "test@example.com");
		git("config", "user.name", "Test");
		await writeFile(path.join(cwd, "a.ts"), "export const a = 1;\n");
		git("add", "a.ts");
		git("commit", "-m", "init");
		git("checkout", "-b", "branch-a");
		const keyA = reviewChangeKey(cwd);

		await withHarness({ cwd }, async (h) => {
			const appended: Array<{ customType: string; data: unknown }> = [];
			(h.pi as Record<string, unknown>).appendEntry = (customType: string, data: unknown) => {
				appended.push({ customType, data });
			};
			let dispatchedRunId: string | undefined;
			h.pi.events.emit(ORCHESTRATION_EVENTS.subagentDispatch, {
				task: "Review the branch-a change",
				cwd,
				role: "reviewer",
				source: "review-command",
				onDispatched: (res: { ok: boolean; runId?: string }) => {
					if (res.ok) dispatchedRunId = res.runId;
				},
			});
			await waitFor(() => dispatchedRunId !== undefined);
			const run = (await h.readRuns()).find((candidate) => candidate.id === dispatchedRunId);
			assert.ok(run, "review-command dispatch persisted a run");

			// The user switches branches while the review is in flight.
			git("checkout", "-b", "branch-b");
			const keyB = reviewChangeKey(cwd);
			assert.notEqual(keyA, keyB);

			const output = `Review complete.\n\n\`\`\`${REPORT_FENCE}\n${JSON.stringify({
				version: 1,
				status: "blocked",
				summary: "Branch A blocker",
				revision: "rev-a",
				findings: [{
					id: "A-P1",
					severity: "P1",
					summary: "Branch A blocker",
					evidence: "a.ts:1",
					revision: "rev-a",
					disposition: "open",
				}],
			})}\n\`\`\`\n`;
			await h.completeRun(run, { output });
			await waitForRunStatus(h, "completed");
			await waitFor(() => appended.length > 0);

			const reviewEntry = appended.find((entry) => entry.customType === "subagent-review-result");
			assert.ok(reviewEntry, "review-command appended its session entry");
			const entryData = reviewEntry.data as { changeKey?: string };
			assert.equal(entryData.changeKey, keyA, "review result must stay pinned to the dispatch branch");
			assert.notEqual(entryData.changeKey, keyB);

			const restoredA = restoreReviewFindings(
				[{ type: "custom", customType: "subagent-review-result", data: entryData }],
				keyA,
			);
			assert.equal(restoredA.length, 1, "dispatch branch restores its review finding");
			assert.equal(restoredA[0]?.id, "A-P1");
			assert.equal(hasUnaccountedBlockingFindings(restoredA, keyA), true);
			const restoredB = restoreReviewFindings(
				[{ type: "custom", customType: "subagent-review-result", data: entryData }],
				keyB,
			);
			assert.equal(restoredB.length, 0, "settlement branch must not restore another branch's finding");
		});
	});
});

test("subagent extension reports validation errors via onDispatched on invalid subagentDispatch", async () => {
	await withHarness({}, async (h) => {
		let emptyResult: SubagentDispatchResult | undefined;
		publishOrchestrationEvent(h.pi as never, ORCHESTRATION_EVENTS.subagentDispatch, {
			task: "   ",
			role: "reviewer",
			onDispatched: (res) => {
				emptyResult = res;
			},
		});
		await waitFor(() => emptyResult !== undefined);
		assert.equal(emptyResult?.ok, false);
		assert.match(emptyResult?.error ?? "", /empty/i);

		let badHandoffResult: SubagentDispatchResult | undefined;
		publishOrchestrationEvent(h.pi as never, ORCHESTRATION_EVENTS.subagentDispatch, {
			task: "Review changes",
			role: "reviewer",
			handoff: "invalid-mode" as never,
			onDispatched: (res) => {
				badHandoffResult = res;
			},
		});
		await waitFor(() => badHandoffResult !== undefined);
		assert.equal(badHandoffResult?.ok, false);
		assert.match(badHandoffResult?.error ?? "", /handoff/i);
	});
});

test("RB-3 / AC-3: parseArgs recognizes --force", async () => {
	const { parseArgs } = await loadHelpers();
	assert.deepEqual(parseArgs("--force uncommitted"), {
		target: { type: "uncommitted" },
		extraInstruction: undefined,
		force: true,
	});
});

test("RB-3 / AC-3: /review deduplicates by working-tree hash unless --force or tree changes", async () => {
	const mod = (await import(SPECIFIER)) as { default: (pi: unknown) => void };
	const host = createFakeHost({ cwd: "/tmp/review-dedup-repo", hasUI: false });
	let currentDiff = "+const a = 1;";
	let dispatchCount = 0;

	(host.pi as unknown as { exec: (cmd: string, args: string[]) => Promise<{ code: number; stdout: string; stderr: string }> }).exec =
		async (_cmd, args) => {
			if (args[0] === "rev-parse" && args[1] === "--git-dir") {
				return { code: 0, stdout: ".git\n", stderr: "" };
			}
			if (args[0] === "rev-parse" && args[1] === "HEAD") {
				return { code: 0, stdout: "deadbeef1234\n", stderr: "" };
			}
			if (args[0] === "status") {
				return { code: 0, stdout: " M src/a.ts\n", stderr: "" };
			}
			if (args[0] === "diff" && args[1] === "--cached") {
				return { code: 0, stdout: "", stderr: "" };
			}
			if (args[0] === "diff") {
				return { code: 0, stdout: currentDiff, stderr: "" };
			}
			if (args[0] === "ls-files") {
				return { code: 0, stdout: "", stderr: "" };
			}
			return { code: 0, stdout: "", stderr: "" };
		};

	subscribeOrchestrationEvent(host.pi as never, ORCHESTRATION_EVENTS.subagentDispatch, (payload) => {
		dispatchCount += 1;
		payload.onAccepted?.();
		payload.onDispatched?.({ ok: true, runId: `rev-${dispatchCount}` });
	});

	mod.default(host.pi);
	await host.fire("session_start", {});

	// 1. First /review uncommitted dispatches
	await host.runCommand("review", "uncommitted");
	assert.equal(dispatchCount, 1);

	// Failed/cancelled run does NOT mark hash as settled
	publishOrchestrationEvent(host.pi as never, ORCHESTRATION_EVENTS.runSettled, {
		runId: "rev-1",
		status: "failed",
		error: "boom",
	});
	await host.runCommand("review", "uncommitted");
	assert.equal(dispatchCount, 2, "failed review must not deduplicate");

	// Completed run marks hash as settled
	publishOrchestrationEvent(host.pi as never, ORCHESTRATION_EVENTS.runSettled, {
		runId: "rev-2",
		status: "completed",
	});

	// 2. Second /review uncommitted on identical tree short-circuits with warning
	host.notifications.length = 0;
	await host.runCommand("review", "uncommitted");
	assert.equal(dispatchCount, 2, "duplicate review on identical tree must short-circuit");
	assert.ok(
		host.notifications.some((n) => /already reviewed|duplicate/i.test(n.message)),
		"must notify about duplicate working-tree hash",
	);

	// 3. --force bypasses deduplication
	await host.runCommand("review", "--force uncommitted");
	assert.equal(dispatchCount, 3, "--force must bypass deduplication");

	// 4. Changing the diff invalidates the hash and allows a new review
	currentDiff = "+const a = 2;";
	await host.runCommand("review", "uncommitted");
	assert.equal(dispatchCount, 4, "changed working-tree hash must allow a new review");
});

const strictFinding = (id: string, overrides: Record<string, unknown> = {}) => ({
	id,
	severity: "P1",
	summary: `${id} strict finding`,
	evidence: `original strict evidence for ${id}`,
	revision: "rev-original",
	disposition: "open",
	...overrides,
});

test("W3-R1 strict closure: pinned independent reviewer binds closure to exact opaque candidate id", async () => {
	const { createStrictClosureController } = await import("../../orchestrator/strict-closure.ts");
	const {
		REVIEW_FINDINGS_ENTRY_TYPE,
		hasUnaccountedBlockingFindings,
		restoreReviewFindings,
		serializeReviewFindings,
	} = await import("../../orchestrator/review-findings.ts");
	const changeKey = "strict-change-a";
	const candidateA = "candidate:opaque-A";
	const controller = createStrictClosureController({ changeKey, candidateId: candidateA, now: () => 100 });

	assert.equal(
		controller.pinReviewer({
			runId: "run-blocked",
			candidateId: candidateA,
			role: "reviewer",
			reviewer: "independent-reviewer-bot",
			provider: "example",
			model: "review-model",
			independent: true,
		}).ok,
		true,
	);
	const blocked = controller.settleReview({
		runId: "run-blocked",
		status: "completed",
		report: { status: "blocked", revision: candidateA, findings: [strictFinding("F1", { severity: "P2" })] },
	});
	assert.equal(blocked.accepted, true);
	assert.equal(blocked.blocking, true);
	assert.equal(blocked.ready, false);
	assert.equal(hasUnaccountedBlockingFindings(blocked.findings, changeKey), true);

	assert.equal(
		controller.pinReviewer({
			runId: "run-fixed",
			candidateId: candidateA,
			role: "reviewer",
			reviewer: "independent-reviewer-bot",
			independent: true,
		}).ok,
		true,
	);
	const fixed = controller.settleReview({
		runId: "run-fixed",
		status: "completed",
		report: {
			status: "ok",
			revision: "report-revision",
			// Report-supplied provenance is untrusted and ignored.
			reviewer: "self",
			independent: false,
			acceptedBy: "user",
			userAccepted: true,
			closureProvenance: { source: "strict-controller", role: "coder", independent: true },
			findings: [
				strictFinding("F1", {
					severity: "P2",
					disposition: "fixed",
					supportingEvidence: "focused tests pass on the final candidate",
					revision: "rev-report",
					acceptedBy: "user",
				}),
			],
		},
	});
	assert.equal(fixed.accepted, true);
	assert.equal(fixed.ready, true);
	assert.equal(fixed.blocking, false);
	assert.ok(fixed.closedFindingIds.includes("F1"));
	const closed = fixed.findings.find((item: { id: string }) => item.id === "F1")!;
	assert.equal(closed.disposition, "fixed");
	assert.equal(closed.candidateId, candidateA);
	assert.equal(closed.closureProvenance?.source, "strict-controller");
	assert.equal(closed.closureProvenance?.role, "reviewer");
	assert.equal(closed.closureProvenance?.runId, "run-fixed");
	assert.equal(closed.closureProvenance?.reviewer, "independent-reviewer-bot");
	assert.equal(closed.closureProvenance?.independent, true);
	assert.equal(closed.evidence, "original strict evidence for F1");
	assert.equal(closed.revision, "rev-original");
	assert.equal(controller.isSignedOff(), true);

	const restored = restoreReviewFindings([{
		type: "custom",
		customType: REVIEW_FINDINGS_ENTRY_TYPE,
		data: serializeReviewFindings(changeKey, controller.getFindings()),
	}], changeKey);
	assert.equal(restored.find((item) => item.id === "F1")?.candidateId, candidateA);
	assert.equal(restored.find((item) => item.id === "F1")?.closureProvenance?.runId, "run-fixed");

	const mutated = controller.setCandidate("candidate:opaque-B", 200);
	assert.equal(mutated.candidateId, "candidate:opaque-B");
	assert.ok(mutated.invalidatedFindingIds.includes("F1"));
	const reopened = controller.getFindings().find((item: { id: string }) => item.id === "F1")!;
	assert.equal(reopened.disposition, "open");
	assert.equal(reopened.supportingEvidence, undefined);
	assert.equal(reopened.candidateId, undefined);
	assert.equal(reopened.closureProvenance, undefined);
	assert.equal(reopened.evidence, "original strict evidence for F1");
	assert.equal(reopened.revision, "rev-original");
	assert.equal(controller.isBlocked(), true);
	assert.equal(controller.isSignedOff(), false);

	// A reviewer pinned before the mutation cannot close a finding on the new candidate.
	assert.equal(controller.pinReviewer({
		runId: "run-stale",
		candidateId: candidateA,
		role: "reviewer",
		reviewer: "independent-reviewer-bot",
		independent: true,
	}).ok, true);
	const stale = controller.settleReview({
		runId: "run-stale",
		status: "completed",
		report: {
			status: "ok",
			findings: [strictFinding("F1", { disposition: "fixed", supportingEvidence: "earlier candidate tests" })],
		},
	});
	assert.equal(stale.accepted, false);
	assert.equal(stale.blocking, true);
	assert.equal(controller.getFindings().find((item: { id: string }) => item.id === "F1")?.disposition, "open");

	assert.equal(controller.pinReviewer({
		runId: "run-fresh",
		candidateId: "candidate:opaque-B",
		role: "reviewer",
		reviewer: "independent-reviewer-bot",
		independent: true,
	}).ok, true);
	const fresh = controller.settleReview({
		runId: "run-fresh",
		status: "completed",
		report: {
			status: "ok",
			findings: [strictFinding("F1", { disposition: "fixed", supportingEvidence: "final candidate tests pass" })],
		},
	});
	assert.equal(fresh.accepted, true);
	assert.equal(fresh.ready, true);
	assert.equal(fresh.findings.find((item: { id: string }) => item.id === "F1")?.candidateId, "candidate:opaque-B");
	assert.equal(fresh.findings.find((item: { id: string }) => item.id === "F1")?.closureProvenance?.runId, "run-fresh");
});

test("W3-R1 strict closure: unpinned, self, incomplete, timeout, truncation and attempt cap fail closed", async () => {
	const { createStrictClosureController } = await import("../../orchestrator/strict-closure.ts");
	const changeKey = "strict-fail-closed";
	const candidate = "candidate-fail-closed";
	let now = 1;
	const controller = createStrictClosureController({ changeKey, candidateId: candidate, now: () => now++ });
	const seeded = [strictFinding("F1", { severity: "P1" })];

	const unpinned = controller.settleReview({
		runId: "run-unpinned",
		status: "completed",
		report: {
			status: "ok",
			findings: [strictFinding("F1", { disposition: "fixed", supportingEvidence: "self claim" })],
		},
	});
	assert.equal(unpinned.accepted, false);
	assert.equal(unpinned.blocking, true);
	assert.equal(controller.getFindings().length, 0);

	for (const [index, input] of [
		{ runId: "self-coder", candidateId: candidate, role: "coder", reviewer: "parent", independent: true },
		{ runId: "self-false", candidateId: candidate, role: "reviewer", reviewer: "parent", independent: false },
	].entries()) {
		assert.equal(controller.pinReviewer(input as never).ok, false, `self review pin ${index} must be rejected`);
	}

	assert.equal(controller.pinReviewer({
		runId: "seed",
		candidateId: candidate,
		role: "reviewer",
		reviewer: "independent",
		independent: true,
	}).ok, true);
	const seedResult = controller.settleReview({
		runId: "seed",
		status: "completed",
		report: { status: "blocked", findings: seeded },
	});
	assert.equal(seedResult.accepted, true);
	assert.equal(controller.getFindings().find((item: { id: string }) => item.id === "F1")?.disposition, "open");

	const fixedReport = {
		status: "ok",
		findings: [strictFinding("F1", { severity: "P1", disposition: "fixed", supportingEvidence: "tests passed" })],
	};
	const failCases = [
		{ label: "missing report", input: { status: "completed" as const, report: undefined } },
		{ label: "reportComplete=false", input: { status: "completed" as const, report: fixedReport, reportComplete: false } },
		{ label: "timed out", input: { status: "completed" as const, report: fixedReport, timedOut: true } },
		{ label: "truncated", input: { status: "completed" as const, report: fixedReport, truncated: true } },
		{ label: "unavailable", input: { status: "completed" as const, report: fixedReport, unavailable: true } },
		{ label: "failed run", input: { status: "failed" as const, report: fixedReport } },
		{ label: "cancelled run", input: { status: "cancelled" as const, report: fixedReport } },
		{ label: "interrupted run", input: { status: "interrupted" as const, report: fixedReport } },
		{ label: "missing findings array", input: { status: "completed" as const, report: { status: "ok", summary: "LGTM" } } },
		{ label: "missing status", input: { status: "completed" as const, report: { findings: fixedReport.findings } } },
		{ label: "stale report candidate", input: { status: "completed" as const, report: { ...fixedReport, candidateId: "older-candidate" } } },
		{ label: "attempt cap exhausted", input: { status: "completed" as const, report: fixedReport, attemptCapExhausted: true } },
	];
	for (const [index, item] of failCases.entries()) {
		const runId = `fail-${index}`;
		assert.equal(controller.pinReviewer({
			runId,
			candidateId: candidate,
			role: "reviewer",
			reviewer: "independent",
			independent: true,
		}).ok, true);
		const result = controller.settleReview({ runId, ...item.input });
		assert.equal(result.accepted, false, `${item.label} must not be accepted`);
		assert.equal(result.blocking, true, `${item.label} must fail closed`);
		const finding = controller.getFindings().find((entry: { id: string }) => entry.id === "F1")!;
		assert.equal(finding.disposition, "open", `${item.label} must leave the finding open`);
		assert.equal(finding.supportingEvidence, undefined, `${item.label} must not accept fix evidence`);
	}

	// Exhausting the configured attempt cap cannot turn an incomplete review into closure.
	const capped = createStrictClosureController({ changeKey, candidateId: candidate, maxAttempts: 1, now: () => now++ });
	capped.pinReviewer({ runId: "cap-seed", candidateId: candidate, role: "reviewer", reviewer: "independent", independent: true });
	capped.settleReview({ runId: "cap-seed", status: "completed", report: { status: "blocked", findings: seeded } });
	capped.pinReviewer({ runId: "cap-attempt", candidateId: candidate, role: "reviewer", reviewer: "independent", independent: true });
	const overCap = capped.settleReview({ runId: "cap-attempt", status: "completed", report: fixedReport, attempt: 2 });
	assert.equal(overCap.accepted, false);
	assert.equal(overCap.blocking, true);
	assert.equal(capped.getFindings().find((item: { id: string }) => item.id === "F1")?.disposition, "open");
});

test("W3-R1 strict closure preserves P3 non-blocking, no severity downgrade and exact user overrides", async () => {
	const { createStrictClosureController } = await import("../../orchestrator/strict-closure.ts");
	const changeKey = "strict-semantics";
	const candidate = "candidate-semantics";
	const controller = createStrictClosureController({ changeKey, candidateId: candidate, now: () => 10 });
	const pin = (runId: string) =>
		controller.pinReviewer({ runId, candidateId: candidate, role: "reviewer", reviewer: "independent", independent: true });

	assert.equal(pin("r1").ok, true);
	controller.settleReview({
		runId: "r1",
		status: "completed",
		report: {
			status: "blocked",
			findings: [
				strictFinding("F1", { severity: "P2" }),
				strictFinding("F2", { severity: "P3" }),
			],
		},
	});
	assert.equal(pin("r2").ok, true);
	const downgrade = controller.settleReview({
		runId: "r2",
		status: "completed",
		report: {
			status: "ok",
			findings: [
				strictFinding("F1", { severity: "P3", disposition: "open", summary: "cosmetic now" }),
				strictFinding("F2", { severity: "P3", disposition: "open" }),
			],
		},
	});
	assert.equal(downgrade.accepted, true);
	const f1 = downgrade.findings.find((item: { id: string }) => item.id === "F1")!;
	assert.equal(f1.severity, "P2", "severity downgrade must be ignored");
	assert.equal(f1.summary, "F1 strict finding");
	assert.equal(downgrade.blocking, true);
	assert.deepEqual(downgrade.openNonBlocking.map((item: { id: string }) => item.id), ["F2"]);
	assert.equal(controller.getOpenNonBlockingFindings().some((item: { id: string }) => item.id === "F2"), true);

	// Prose mentions and report-supplied acceptance never defer an exact id.
	controller.acceptUserOverride({ reason: "please accept F1 and F2", now: 20 });
	assert.equal(controller.getFindings().find((item: { id: string }) => item.id === "F1")?.disposition, "open");
	controller.settleReview({
		runId: "r2",
		status: "completed",
		report: {
			status: "ok",
			findings: [
				strictFinding("F1", { disposition: "deferred", acceptedBy: "user" }),
				strictFinding("F2", { severity: "P3", disposition: "deferred", acceptedBy: "user" }),
			],
		},
	});
	assert.equal(controller.getFindings().find((item: { id: string }) => item.id === "F1")?.disposition, "open");
	assert.equal(controller.getFindings().find((item: { id: string }) => item.id === "F2")?.disposition, "open");

	controller.acceptUserOverride({ reason: "--accept-findings F1 -- explicit exact-id acceptance", now: 30 });
	const deferred = controller.getFindings().find((item: { id: string }) => item.id === "F1")!;
	assert.equal(deferred.disposition, "deferred");
	assert.equal(deferred.acceptedBy, "user");
	assert.equal(deferred.acceptanceProvenance, "explicit-user-acceptance");
	assert.equal(controller.getFindings().find((item: { id: string }) => item.id === "F2")?.disposition, "open");
	assert.equal(controller.getOpenBlockingFindings().length, 0);
	assert.equal(controller.isBlocked(), false);
	assert.equal(controller.isSignedOff(), true);
	assert.equal(controller.getOpenNonBlockingFindings().some((item: { id: string }) => item.id === "F2"), true);
});

test("W3-R1 strict ledger restore fails closed for tampered strict closures while legacy fixed stays compatible", async () => {
	const {
		REVIEW_FINDINGS_ENTRY_TYPE,
		mergeStrictReviewFindings,
		restoreReviewFindings,
		serializeReviewFindings,
	} = await import("../../orchestrator/review-findings.ts");
	const changeKey = "strict-restore";
	const candidate = "candidate-restore";
	const provenance = {
		source: "strict-controller" as const,
		runId: "run-restore",
		candidateId: candidate,
		role: "reviewer",
		reviewer: "independent",
		independent: true as const,
	};
	const result = mergeStrictReviewFindings([], {
		status: "ok",
		findings: [strictFinding("F1", { disposition: "fixed", supportingEvidence: "tests pass" })],
	}, { changeKey, candidateId: candidate, provenance, now: 1, runId: "run-restore" });
	assert.equal(result.accepted, true);
	assert.equal(result.ready, true);
	const serialized = serializeReviewFindings(changeKey, result.findings);
	const tampered = {
		...serialized,
		findings: serialized.findings.map((item) => {
			const { closureProvenance: _dropped, ...rest } = item;
			return rest;
		}),
	};
	const restoredTampered = restoreReviewFindings([{
		type: "custom",
		customType: REVIEW_FINDINGS_ENTRY_TYPE,
		data: tampered,
	}], changeKey);
	assert.equal(restoredTampered.find((item) => item.id === "F1")?.disposition, "open");

	const legacyFixed = [{
		id: "L1",
		changeKey,
		severity: "P1" as const,
		summary: "legacy fixed",
		evidence: "legacy evidence",
		revision: "rev-legacy",
		disposition: "fixed" as const,
		supportingEvidence: "legacy verification",
		firstSeenAt: 1,
		updatedAt: 1,
	}];
	const restoredLegacy = restoreReviewFindings([{
		type: "custom",
		customType: REVIEW_FINDINGS_ENTRY_TYPE,
		data: serializeReviewFindings(changeKey, legacyFixed),
	}], changeKey);
	assert.equal(restoredLegacy[0]?.disposition, "fixed");
	assert.equal(restoredLegacy[0]?.candidateId, undefined);
});
