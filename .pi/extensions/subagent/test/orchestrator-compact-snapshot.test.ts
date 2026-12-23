// The post-compaction snapshot: what the model is told again after pi has
// replaced the conversation with a summary.
//
// The gate's and the advisor's state is branch-derived, so compaction cannot
// lose it — the tests at the end pin that this change leaves reconstruction
// alone. What the model loses is its own context, and the snapshot is the only
// repair: one bounded progress context delta after a successful compaction,
// no message when there is nothing to report, none after a failure,
// and no custom compaction without an explicit pair — compaction itself stays
// Pi's by default.
//
// The bound is tested twice on purpose: the pure builder's, so a huge input is
// still bounded, and the wiring's, so the handler actually goes through it.

import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { test } from "node:test";

import { ADVISOR_ENTRY_TYPE, readAdvisorState } from "../../orchestrator/advisor.ts";
import { gateConfigPath } from "../../orchestrator/config.ts";
import {
	buildCompactSnapshot,
	MAX_COMPACT_SNAPSHOT_BYTES,
} from "../../orchestrator/compact-snapshot.ts";
import {
	CONTEXT_DELTA_ENTRY_TYPE,
	CONTEXT_DELTA_MESSAGE_TYPE,
	type ContextDelta,
} from "../../orchestrator/context-delta.ts";
import { ORCHESTRATION_EVENTS, ORCHESTRATOR_CUSTOM_TYPES } from "../../orchestrator/events.ts";
import { GATE_ENTRY_TYPE, reconstructGateState } from "../../orchestrator/gate.ts";
import { todoDirectory } from "../../orchestrator/todo-state.ts";
import orchestratorExtension from "../../orchestrator/index.ts";
import { WORKLOG_TOOL } from "../../orchestrator/worklog-runtime.ts";
import { createFakeHost } from "./fake-pi.ts";
import { withEnv, withTempAgentDir } from "./helpers.ts";

type Entry = Record<string, unknown>;

function compactionDeliveries(host: ReturnType<typeof createFakeHost>) {
	return host.messages.flatMap((entry) => {
		if (entry.message.customType !== CONTEXT_DELTA_MESSAGE_TYPE) return [];
		const delta = (entry.message.details as { delta?: ContextDelta } | undefined)?.delta;
		if (delta?.kind !== "progress") return [];
		const payload = delta.payload as { source?: unknown; text?: unknown };
		if (payload.source !== "compaction") return [];
		return [{ entry, delta, text: String(payload.text ?? "") }];
	});
}

function custom(customType: string, data: unknown): Entry {
	return { type: "custom", id: `entry-${Math.random()}`, customType, data };
}

function goalEntry(objective = "ship the gate"): Entry {
	return custom("goal", {
		version: 2,
		action: "set",
		goal: {
			id: "goal-under-test",
			objective,
			status: "active",
			tokensUsed: 0,
			timeUsedSeconds: 0,
			createdAt: 1,
			updatedAt: 2,
		},
	});
}

function gateEntry(extra: Record<string, unknown> = {}): Entry {
	return custom(GATE_ENTRY_TYPE, {
		version: 2,
		kind: "attention",
		decision: "continue",
		outcome: "completed",
		at: 1,
		scope: "parent",
		attempts: 2,
		attemptCap: 3,
		remainingAttempts: 1,
		blockedBy: ["todos"],
		blockedConditions: ["todos", "verification"],
		blockedEvidence: { todos: "aaaaaaaa", verification: "src/a.ts#1" },
		verification: null,
		override: null,
		reason: "an open todo and unverified edits remain",
		reasons: [],
		conditions: [],
		...extra,
	});
}

function advisorEntry(triggerKey = "loop:bash|npm test|repeated-failure"): Entry {
	return custom(ADVISOR_ENTRY_TYPE, {
		version: 1,
		at: 10,
		trigger: { kind: "loop-block", key: triggerKey, summary: "a loop" },
		model: { provider: "example", model: "coding-model" },
		fallbackFrom: null,
		status: "ok",
		called: true,
		reason: "answered",
		verdict: "the test is wrong",
		usage: null,
		digest: { text: "digest", bytes: 6, truncated: false },
		latencyMs: 5,
	});
}

function compactionEvent(): Record<string, unknown> {
	return {
		compactionEntry: { type: "compaction", id: "compaction-1", summary: "a summary of the earlier turns" },
		fromExtension: false,
		reason: "manual",
		willRetry: false,
	};
}

function emitOrchestration(host: Awaited<ReturnType<typeof startHost>>, channel: string, data: unknown): void {
	(host.pi.events as unknown as { emit: (name: string, payload: unknown) => void }).emit(channel, data);
}

async function startHost(
	options: {
		branch?: Entry[];
		cwd?: string;
		modelRegistry?: Record<string, unknown>;
	} = {},
) {
	const host = createFakeHost({
		sessionId: "orchestrator-compact-snapshot-test",
		branch: options.branch ?? [],
		cwd: options.cwd,
		modelRegistry: options.modelRegistry,
	});
	orchestratorExtension(host.pi);
	return host;
}

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
	const dir = await mkdtemp(path.join(tmpdir(), "orchestrator-compact-snapshot-test-"));
	try {
		return await fn(dir);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

async function writeTodo(directory: string, id: string, title: string): Promise<void> {
	await writeFile(path.join(directory, `${id}.md`), `${JSON.stringify({ id, title, status: "open" })}\n`);
}

/** A project that opted into the advisor, so its budget belongs in the snapshot. */
async function writeAdvisorConfig(cwd: string, budget = 2): Promise<void> {
	await mkdir(path.join(cwd, ".pi"), { recursive: true });
	await writeFile(
		gateConfigPath(cwd),
		JSON.stringify({
			version: 1,
			attemptCap: 3,
			advisor: { provider: "example", model: "coding-model", budget },
			compaction: { provider: "example", model: "fast-model" },
		}),
	);
}

test("a successful compaction emits exactly one snapshot naming todos, gate, live runs and advisor", async () => {
	await withTempDir(async (cwd) => {
		const todosDir = path.join(cwd, "todos");
		await mkdir(todosDir, { recursive: true });
		await writeTodo(todosDir, "aaaaaaaa", "finish the gate");
		await writeAdvisorConfig(cwd);

		await withEnv({ PI_TODO_PATH: todosDir }, async () => {
			const host = await startHost({ cwd, branch: [goalEntry(), gateEntry(), advisorEntry()] });
			await host.fire("session_start", {});
			emitOrchestration(host, ORCHESTRATION_EVENTS.runStarted, { runId: "run-live", status: "running", at: 1 });

			await host.fire("session_compact", compactionEvent());

			assert.equal(host.messages.length, 1, "exactly one message per successful compaction");
			const deliveries = compactionDeliveries(host);
			assert.equal(deliveries.length, 1);
			const sent = deliveries[0]!.entry;
			assert.equal(sent.message.customType, CONTEXT_DELTA_MESSAGE_TYPE);
			assert.equal(deliveries[0]!.delta.kind, "progress");
			assert.equal(sent.message.display, false, "bookkeeping, not a transcript message");
			assert.equal(sent.options?.triggerTurn, false, "the snapshot never starts a turn");
			const rebuilds = host.appended.filter(
				(entry) => entry.customType === CONTEXT_DELTA_ENTRY_TYPE && (entry.data as { action?: string }).action === "rebuild",
			);
			assert.deepEqual(rebuilds.map((entry) => (entry.data as { reason?: string }).reason), ["sdk-compaction"]);

			const content = deliveries[0]!.text;
			assert.doesNotMatch(content, /Active goal:/);
			assert.match(content, /aaaaaaaa/);
			assert.match(content, /finish the gate/);
			assert.match(content, /2 of 3/, "the attempt budget is carried");
			assert.match(content, /blocked on todos: aaaaaaaa/);
			assert.match(content, /blocked on verification: src\/a\.ts#1/);
			assert.match(content, /Last verdict: an open todo and unverified edits remain/);
			assert.match(content, /run-live \(running\)/, "the live run keeps its status");
			assert.match(content, /Advisor: 1 of 2 attempts recorded/);
			assert.match(content, /consumed triggers: loop:bash\|npm test\|repeated-failure/);
			assert.ok(
				Buffer.byteLength(content, "utf8") <= MAX_COMPACT_SNAPSHOT_BYTES,
				"the emitted content respects the bound",
			);
		});
	});
});

test("an empty session gets no snapshot: there is nothing to report", async () => {
	await withTempDir(async (cwd) => {
		await withEnv({ PI_TODO_PATH: path.join(cwd, "todos") }, async () => {
			const host = await startHost({ cwd, branch: [] });
			await host.fire("session_start", {});
			await host.fire("session_compact", compactionEvent());
			assert.equal(host.messages.length, 0);
		});
	});
});

test("a failed or cancelled compaction emits no snapshot", async () => {
	await withTempDir(async (cwd) => {
		const todosDir = path.join(cwd, "todos");
		await mkdir(todosDir, { recursive: true });
		await writeTodo(todosDir, "aaaaaaaa", "finish the gate");
		await withEnv({ PI_TODO_PATH: todosDir }, async () => {
			const host = await startHost({ cwd, branch: [goalEntry(), gateEntry()] });
			await host.fire("session_start", {});
			await host.fire("session_compact_failed", {
				reason: "manual",
				errorMessage: "compaction failed",
				aborted: false,
				willRetry: false,
				fromExtension: false,
			});
			assert.equal(host.messages.length, 0);
		});
	});
});

test("session_before_compact and session_compact handlers are registered", async () => {
	await withTempDir(async (cwd) => {
		const host = await startHost({ cwd });
		assert.equal(host.handlers.has("session_before_compact"), true, "cheap-model compaction hook is registered");
		assert.equal(host.handlers.has("session_compact"), true, "the observer is registered");
		assert.equal(host.handlers.has("session_compact_failed"), false, "a failure has no handler to send from");
	});
});

test("session_before_compact invokes only the explicit compaction model with compact-snapshot state and records usage", async () => {
	await withTempAgentDir(() => withTempDir(async (cwd) => {
		const todosDir = path.join(cwd, "todos");
		await mkdir(todosDir, { recursive: true });
		await writeTodo(todosDir, "bbbbbbbb", "wire cheap compaction");
		await writeAdvisorConfig(cwd);

		const findCalls: Array<{ provider: string; id: string }> = [];
		const completeCalls: Array<{ model: unknown; context: unknown; options: unknown }> = [];
		const fakeModel = { provider: "example", id: "fast-model" };
		const fakeUsage = {
			input: 120,
			output: 45,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 165,
			cost: { input: 0.001, output: 0.002, cacheRead: 0, cacheWrite: 0, total: 0.003 },
		};

		await withEnv({ PI_TODO_PATH: todosDir }, async () => {
			const host = await startHost({
				cwd,
				branch: [goalEntry(), gateEntry(), advisorEntry()],
				modelRegistry: {
					find(provider: string, id: string) {
						findCalls.push({ provider, id });
						return provider === "example" && id === "fast-model" ? fakeModel : undefined;
					},
					async complete(model: unknown, context: unknown, options: unknown) {
						completeCalls.push({ model, context, options });
						return {
							role: "assistant",
							stopReason: "stop",
							content: [{ type: "text", text: "## Summary\nCompacted summary with state." }],
							usage: fakeUsage,
						};
					},
				},
			});
			await host.fire("session_start", {});

			const controller = new AbortController();
			const result = (await host.fire("session_before_compact", {
				type: "session_before_compact",
				preparation: {
					firstKeptEntryId: "entry-kept-1",
					messagesToSummarize: [
						{ role: "user", content: [{ type: "text", text: "Please implement RB-6." }], timestamp: 1 },
					],
					turnPrefixMessages: [],
					isSplitTurn: false,
					tokensBefore: 42000,
					previousSummary: "Earlier summary",
				},
				branchEntries: [],
				reason: "threshold",
				willRetry: false,
				signal: controller.signal,
			})) as { compaction?: { summary: string; firstKeptEntryId: string; tokensBefore: number } } | undefined;

			assert.deepEqual(findCalls, [{ provider: "example", id: "fast-model" }]);
			assert.equal(completeCalls.length, 1);
			assert.equal(completeCalls[0]!.model, fakeModel, "only the configured compaction model is completed");
			const promptText = String(
				(completeCalls[0]!.context as { messages: Array<{ content: Array<{ text: string }> }> }).messages[0]!.content[0]!.text,
			);
			assert.match(promptText, /bbbbbbbb/);
			assert.match(promptText, /wire cheap compaction/);
			assert.match(promptText, /2 of 3/);
			assert.match(promptText, /Earlier summary/);
			assert.match(promptText, /Please implement RB-6\./);

			assert.deepEqual(result, {
				compaction: {
					summary: "## Summary\nCompacted summary with state.",
					firstKeptEntryId: "entry-kept-1",
					tokensBefore: 42000,
				},
			});
			assert.equal(host.usageEntries.length, 1);
			assert.equal(host.usageEntries[0]!.kind, "compaction");
			assert.equal(host.usageEntries[0]!.provider, "example");
			assert.equal(host.usageEntries[0]!.model, "fast-model");
			assert.deepEqual(host.usageEntries[0]!.usage, fakeUsage);
		});
	}));
});

test("review 2: session_before_compact redacts every credential source in the request and returned summary", async () => {
	await withTempAgentDir(() => withTempDir(async (cwd) => {
		await writeAdvisorConfig(cwd);
		const credentialExamples = [
			'password="SYNTHETIC_COMPACTION_PASSWORD"',
			"export GH_TOKEN=SYNTHETIC_COMPACTION_TOKEN",
			String.raw`{"password":"SYNTHETIC_COMPACTION_JSON","safe":"keep"}`,
			"Authorization: token SYNTHETIC_COMPACTION_AUTH",
		];
		const credentialText = credentialExamples.join("\n");
		const completeCalls: Array<{ context: unknown }> = [];
		const host = await startHost({
			cwd,
			modelRegistry: {
				find: () => ({ provider: "example", id: "fast-model" }),
				async complete(_model: unknown, context: unknown) {
					completeCalls.push({ context });
					return {
						role: "assistant",
						stopReason: "stop",
						content: [{ type: "text", text: credentialText }],
						usage: {
							input: 1,
							output: 1,
							cacheRead: 0,
							cacheWrite: 0,
							totalTokens: 2,
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
						},
					};
				},
			},
		});
		await host.fire("session_start", {});

		const result = (await host.fire("session_before_compact", {
			type: "session_before_compact",
			preparation: {
				firstKeptEntryId: "entry-redaction-review",
				messagesToSummarize: [
					{ role: "user", content: [{ type: "text", text: credentialText }], timestamp: 1 },
				],
				turnPrefixMessages: [
					{ role: "user", content: [{ type: "text", text: credentialText }], timestamp: 2 },
				],
				isSplitTurn: false,
				tokensBefore: 1000,
				previousSummary: credentialText,
			},
			branchEntries: [],
			reason: "threshold",
			willRetry: false,
			customInstructions: credentialText,
			signal: new AbortController().signal,
		})) as { compaction?: { summary?: string } } | undefined;

		assert.equal(completeCalls.length, 1);
		const promptText = String(
			(completeCalls[0]!.context as { messages: Array<{ content: Array<{ text: string }> }> }).messages[0]!.content[0]!.text,
		);
		assert.doesNotMatch(promptText, /SYNTHETIC_COMPACTION_/u);
		assert.match(promptText, /\[redacted\]/u);
		assert.match(promptText, /safe/u, "non-sensitive sibling evidence survives");
		assert.doesNotMatch(JSON.stringify(result), /SYNTHETIC_COMPACTION_/u, "the persisted compaction summary is redacted too");
	}));
});

test("review 3: structured tool results are sanitized before compaction serialization", async () => {
	await withTempAgentDir(() => withTempDir(async (cwd) => {
		await writeAdvisorConfig(cwd);
		const original = String.raw`curl --data "{\"pass\\u0077ord\":\"SYNTHETIC_UNICODE\",\"safe\":\"keep\"}"`;
		const credentialText = JSON.stringify({ command: original });
		const completeCalls: Array<{ context: unknown }> = [];
		const host = await startHost({
			cwd,
			modelRegistry: {
				find: () => ({ provider: "example", id: "fast-model" }),
				async complete(_model: unknown, context: unknown) {
					completeCalls.push({ context });
					return {
						role: "assistant",
						stopReason: "stop",
						content: [{ type: "text", text: credentialText }],
						usage: {
							input: 1,
							output: 1,
							cacheRead: 0,
							cacheWrite: 0,
							totalTokens: 2,
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
						},
					};
				},
			},
		});
		await host.fire("session_start", {});

		const result = (await host.fire("session_before_compact", {
			type: "session_before_compact",
			preparation: {
				firstKeptEntryId: "entry-structured-redaction-review",
				messagesToSummarize: [
					{
						role: "toolResult",
						toolCallId: "call-1",
						toolName: "bash",
						content: [{ type: "text", text: credentialText }],
						isError: false,
						timestamp: 1,
					},
				],
				turnPrefixMessages: [],
				isSplitTurn: false,
				tokensBefore: 1000,
				previousSummary: credentialText,
			},
			branchEntries: [],
			reason: "threshold",
			willRetry: false,
			customInstructions: credentialText,
			signal: new AbortController().signal,
		})) as { compaction?: { summary?: string } } | undefined;

		assert.equal(completeCalls.length, 1);
		const promptText = String(
			(completeCalls[0]!.context as { messages: Array<{ content: Array<{ text: string }> }> }).messages[0]!.content[0]!.text,
		);
		assert.doesNotMatch(promptText, /SYNTHETIC_UNICODE/u);
		assert.match(promptText, /\[redacted\]/u);
		assert.doesNotMatch(JSON.stringify(result), /SYNTHETIC_UNICODE/u);
	}));
});

test("session_before_compact leaves compaction to pi when no model is configured", async () => {
	await withTempAgentDir(() => withTempDir(async (cwd) => {
		let findCalled = false;
		const host = await startHost({
			cwd,
			modelRegistry: {
				find: () => {
					findCalled = true;
					return { provider: "example", id: "fast-model" };
				},
				complete: async () => {
					throw new Error("should not be called");
				},
			},
		});
		await host.fire("session_start", {});
		const result = await host.fire("session_before_compact", {
			type: "session_before_compact",
			preparation: {
				firstKeptEntryId: "entry-unconfigured",
				messagesToSummarize: [{ role: "user", content: [{ type: "text", text: "hi" }], timestamp: 1 }],
				turnPrefixMessages: [],
				isSplitTurn: false,
				tokensBefore: 10000,
			},
			branchEntries: [],
			reason: "manual",
			willRetry: false,
			signal: new AbortController().signal,
		});
		assert.equal(result, undefined);
		assert.equal(findCalled, false, "no provider-specific fallback may be selected implicitly");
	}));
});

test("session_before_compact ignores an explicit explore role when no compaction pair is configured", async () => {
	await withTempAgentDir(() => withTempDir(async (cwd) => {
		await mkdir(path.join(cwd, ".pi"), { recursive: true });
		await writeFile(
			gateConfigPath(cwd),
			JSON.stringify({
				version: 1,
				delegation: {
					roles: { explore: { provider: "explore-provider", model: "explore-model" } },
				},
			}),
		);
		const findCalls: Array<{ provider: string; id: string }> = [];
		let completeCalls = 0;
		const host = await startHost({
			cwd,
			modelRegistry: {
				find(provider: string, id: string) {
					findCalls.push({ provider, id });
					return { provider, id };
				},
				complete: async () => {
					completeCalls += 1;
					throw new Error("explore must not be used for compaction");
				},
			},
		});
		await host.fire("session_start", {});
		const result = await host.fire("session_before_compact", {
			type: "session_before_compact",
			preparation: {
				firstKeptEntryId: "entry-explore-role",
				messagesToSummarize: [{ role: "user", content: [{ type: "text", text: "hi" }], timestamp: 1 }],
				turnPrefixMessages: [],
				isSplitTurn: false,
				tokensBefore: 10000,
			},
			branchEntries: [],
			reason: "manual",
			willRetry: false,
			signal: new AbortController().signal,
		});
		assert.equal(result, undefined, "Pi built-in compaction proceeds without a custom target");
		assert.deepEqual(findCalls, [], "the explicit explore role is not selected implicitly");
		assert.equal(completeCalls, 0);
	}));
});

test("session_before_compact leaves compaction to pi when no model is configured", async () => {
	await withTempAgentDir(() => withTempDir(async (cwd) => {
		let findCalled = false;
		const host = await startHost({
			cwd,
			modelRegistry: {
				find: () => {
					findCalled = true;
					return { provider: "example", id: "fast-model" };
				},
				complete: async () => {
					throw new Error("should not be called");
				},
			},
		});
		await host.fire("session_start", {});
		const result = await host.fire("session_before_compact", {
			type: "session_before_compact",
			preparation: {
				firstKeptEntryId: "entry-unconfigured",
				messagesToSummarize: [{ role: "user", content: [{ type: "text", text: "hi" }], timestamp: 1 }],
				turnPrefixMessages: [],
				isSplitTurn: false,
				tokensBefore: 10000,
			},
			branchEntries: [],
			reason: "manual",
			willRetry: false,
			signal: new AbortController().signal,
		});
		assert.equal(result, undefined);
		assert.equal(findCalled, false, "no provider-specific fallback may be selected implicitly");
	}));
});

test("session_before_compact returns undefined when the cheap model is missing or completion throws", async () => {
	await withTempDir(async (cwd) => {
		await writeAdvisorConfig(cwd);
		const baseEvent = {
			type: "session_before_compact",
			preparation: {
				firstKeptEntryId: "entry-kept-2",
				messagesToSummarize: [{ role: "user", content: [{ type: "text", text: "hi" }], timestamp: 1 }],
				turnPrefixMessages: [],
				isSplitTurn: false,
				tokensBefore: 10000,
			},
			branchEntries: [],
			reason: "manual",
			willRetry: false,
			signal: new AbortController().signal,
		};

		// Missing model in registry -> undefined
		const missingModelHost = await startHost({
			cwd,
			modelRegistry: {
				find: () => undefined,
				complete: async () => {
					throw new Error("should not be called");
				},
			},
		});
		await missingModelHost.fire("session_start", {});
		assert.equal(await missingModelHost.fire("session_before_compact", baseEvent), undefined);
		assert.equal(missingModelHost.usageEntries.length, 0);

		// Completion throws -> undefined
		const throwingHost = await startHost({
			cwd,
			modelRegistry: {
				find: () => ({ provider: "example", id: "fast-model" }),
				complete: async () => {
					throw new Error("provider 503");
				},
			},
		});
		await throwingHost.fire("session_start", {});
		assert.equal(await throwingHost.fire("session_before_compact", baseEvent), undefined);
		assert.equal(throwingHost.usageEntries.length, 0);
	});
});

test("a compaction changes neither the attempt count nor the blocked evidence", async () => {
	await withTempDir(async (cwd) => {
		const todosDir = path.join(cwd, "todos");
		await mkdir(todosDir, { recursive: true });
		await writeTodo(todosDir, "aaaaaaaa", "finish the gate");
		await withEnv({ PI_TODO_PATH: todosDir }, async () => {
			const host = await startHost({ cwd, branch: [gateEntry(), advisorEntry()] });
			await host.fire("session_start", {});

			const before = reconstructGateState(host.ctx.sessionManager.getBranch());
			const advisorBefore = readAdvisorState(host.ctx.sessionManager.getBranch());
			const appendedBefore = host.appended.length;

			await host.fire("session_compact", compactionEvent());

			const after = reconstructGateState(host.ctx.sessionManager.getBranch());
			const advisorAfter = readAdvisorState(host.ctx.sessionManager.getBranch());
			assert.equal(after.attempts, before.attempts);
			assert.deepEqual(after.blockedConditions, before.blockedConditions);
			assert.deepEqual(after.blockedEvidence, before.blockedEvidence);
			assert.equal(after.lastVerdict?.reason, before.lastVerdict?.reason);
			assert.deepEqual(advisorAfter, advisorBefore);
			const nonContextEntries = host.appended.filter((entry) => entry.customType !== CONTEXT_DELTA_ENTRY_TYPE);
			assert.equal(nonContextEntries.length, appendedBefore, "snapshot delivery adds only context audit entries, never gate/advisor state");
		});
	});
});

test("review 3: snapshot fields are redacted before per-item and whole-snapshot truncation", () => {
	const original = String.raw`curl --data "{\"pass\\u0077ord\":\"SYNTHETIC_UNICODE\",\"safe\":\"keep\"}"`;
	const snapshot = buildCompactSnapshot({
		goal: null,
		openTodos: [{ id: "aaaaaaaa", title: original.replace("keep", `keep${"x".repeat(180)}`) }],
		gate: { attempts: 0, attemptCap: 3, blocked: [], lastReason: null },
		liveRuns: [],
		advisor: null,
		maxBytes: 512,
	});
	assert.doesNotMatch(snapshot.text, /SYNTHETIC_UNICODE/u);
	assert.match(snapshot.text, /\[redacted\]/u);
	assert.ok(snapshot.bytes <= 512);
});

test("the snapshot is bounded, with a truncation note", () => {
	const todos = Array.from({ length: 300 }, (_, index) => ({
		id: `todo-${index}`,
		title: `a very long todo title that would blow the bound on its own ${"x".repeat(180)}`,
	}));
	const blocked = Array.from({ length: 40 }, (_, index) => ({
		kind: `condition-${index}`,
		evidence: `${"y".repeat(300)}`,
	}));
	const snapshot = buildCompactSnapshot({
		goal: { objective: "ship it" },
		openTodos: todos,
		gate: { attempts: 3, attemptCap: 3, blocked, lastReason: "blocked" },
		liveRuns: Array.from({ length: 20 }, (_, index) => ({
			runId: `run-${index}`,
			status: index % 2 === 0 ? ("running" as const) : ("queued" as const),
		})),
		advisor: { budget: 2, attempts: 2, consumedKeys: ["gate:todos", "loop:bash|a|b"] },
	});
	assert.equal(snapshot.empty, false);
	assert.equal(snapshot.truncated, true);
	assert.ok(snapshot.bytes <= MAX_COMPACT_SNAPSHOT_BYTES, `bytes ${snapshot.bytes} must stay within the bound`);
	assert.ok(Buffer.byteLength(snapshot.text, "utf8") <= MAX_COMPACT_SNAPSHOT_BYTES);
	assert.match(snapshot.text, /\[compact snapshot truncated\]/);
	assert.match(snapshot.text, /^Orchestrator state after compaction/, "the truncation keeps the header");
});

test("a project whose state overflows the bound still sends one bounded message", async () => {
	await withTempDir(async (cwd) => {
		const todosDir = path.join(cwd, "todos");
		await mkdir(todosDir, { recursive: true });
		for (let index = 0; index < 40; index += 1) {
			await writeTodo(todosDir, `todo-${String(index).padStart(4, "0")}`, `open item ${"z".repeat(180)}`);
		}
		assert.equal(todoDirectory(cwd).endsWith("todos"), true);
		await withEnv({ PI_TODO_PATH: todosDir }, async () => {
			const host = await startHost({ cwd, branch: [goalEntry()] });
			await host.fire("session_start", {});
			await host.fire("session_compact", compactionEvent());
			assert.equal(host.messages.length, 1);
			const content = compactionDeliveries(host)[0]?.text ?? "";
			assert.ok(Buffer.byteLength(content, "utf8") <= MAX_COMPACT_SNAPSHOT_BYTES);
			assert.match(content, /\[compact snapshot truncated\]/);
		});
	});
});

test("a second successful compaction emits its own single message", async () => {
	await withTempDir(async (cwd) => {
		await withEnv({ PI_TODO_PATH: path.join(cwd, "todos") }, async () => {
			const host = await startHost({ cwd, branch: [gateEntry({ reason: "ship the snapshot" })] });
			await host.fire("session_start", {});

			await host.fire("session_compact", compactionEvent());
			await host.fire("session_compact", { ...compactionEvent(), reason: "threshold" });

			assert.equal(host.messages.length, 2, "one message per successful compaction");
			const deliveries = compactionDeliveries(host);
			assert.equal(deliveries.length, 2);
			for (const sent of deliveries) {
				assert.equal(sent.entry.message.customType, CONTEXT_DELTA_MESSAGE_TYPE);
				assert.match(sent.text, /ship the snapshot/);
			}
		});
	});
});

test("buildCompactSnapshot preserves active worklog runId and todoTag within 4096 bytes", () => {
	const snapshot = buildCompactSnapshot({
		goal: null,
		openTodos: [],
		gate: { attempts: 0, attemptCap: 3, blocked: [], lastReason: null },
		liveRuns: [],
		advisor: null,
		worklog: { runId: "run-compact-1", todoTag: "worklog:run-compact-1" },
	});
	assert.equal(snapshot.empty, false);
	assert.ok(snapshot.bytes <= MAX_COMPACT_SNAPSHOT_BYTES);
	assert.match(snapshot.text, /run-compact-1/);
	assert.match(snapshot.text, /worklog:run-compact-1/);
});

test("session_compact includes active worklog runId and todoTag when a worklog run is attached", async () => {
	await withTempDir(async (cwd) => {
		const { execFileSync } = await import("node:child_process");
		execFileSync("git", ["init", "-b", "main", "-q"], { cwd });
		await withEnv({ PI_TODO_PATH: path.join(cwd, "todos") }, async () => {
			const host = createFakeHost({
				sessionId: "orchestrator-compact-worklog-test",
				branch: [],
				cwd,
				exec: async (command, args, execOpts) => {
					const stdout = execFileSync(command, args, {
						cwd: execOpts.cwd ?? cwd,
						encoding: "utf8",
					});
					return { stdout, stderr: "", code: 0, killed: false };
				},
			});
			orchestratorExtension(host.pi);
			await host.fire("session_start", {});
			await host.callTool(WORKLOG_TOOL, {
				action: "start",
				runId: "run-wl-compact",
				todoTag: "worklog:wl-compact",
			});

			await host.fire("session_compact", compactionEvent());

			assert.equal(host.messages.length, 1);
			const content = compactionDeliveries(host)[0]?.text ?? "";
			assert.match(content, /run-wl-compact/);
			assert.match(content, /worklog:wl-compact/);
			assert.ok(Buffer.byteLength(content, "utf8") <= MAX_COMPACT_SNAPSHOT_BYTES);
		});
	});
});

test("buildCompactSnapshot strips ANSI escapes, C0/C1 controls, and bidi overrides from todoTag and collapsed fields", () => {
	const snapshot = buildCompactSnapshot({
		goal: { objective: "ship\x1b[31m\u009b32m\u202e goal\u200b" },
		openTodos: [{ id: "t1", title: "todo\x1b(B\u0085title\u202c" }],
		gate: { attempts: 0, attemptCap: 3, blocked: [], lastReason: null },
		liveRuns: [],
		advisor: null,
		worklog: {
			runId: "run-1",
			todoTag: "worklog:\x1b[31m\u009b31m\u202etag\u200b\ninjected",
		},
	});
	assert.equal(snapshot.empty, false);
	assert.doesNotMatch(snapshot.text, /\x1b|\u009b|\u0085|\u202e|\u202c|\u200b/);
	assert.match(snapshot.text, /Active goal: ship goal/);
	assert.match(snapshot.text, /- t1: todotitle/);
	assert.match(snapshot.text, /Active worklog: run-1 \(todoTag: worklog:tag injected\)/);
});

