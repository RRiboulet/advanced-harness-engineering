import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { test } from "node:test";

import {
	DELEGATION_CONFIG_ENV,
	DELEGATION_ENV,
	DELEGATION_SECTION,
	DEPRECATED_AUTONOMOUS_FRONTIER_WARNING,
	isSubagentArtifactRead,
	RECORD_REVIEW_TOOL,
	REVIEW_EVIDENCE_HEADER,
} from "../../orchestrator/delegation.ts";
import {
	collectGitReviewEvidence,
	DELEGATION_STATUS_MESSAGE_TYPE,
	DELEGATION_TURN_MESSAGE_TYPE,
	DELEGATION_WRITE_ENTRY,
	registerDelegationRuntime,
} from "../../orchestrator/delegation-runtime.ts";
import {
	ORCHESTRATION_EVENTS,
	publishOrchestrationEvent,
	type RoleEnabledCheckPayload,
	type SubagentDispatchResult,
} from "../../orchestrator/events.ts";
import { GATE_ENTRY_TYPE, type GateVerdict } from "../../orchestrator/gate.ts";
import orchestratorExtension from "../../orchestrator/index.ts";
import { CONTEXT_DELTA_MESSAGE_TYPE, type ContextDelta } from "../../orchestrator/context-delta.ts";
import reviewExtension from "../../review.ts";
import {
	REVIEW_FINDINGS_ENTRY_TYPE,
	mergeReviewFindings,
	reviewChangeKey,
	serializeReviewFindings,
} from "../../orchestrator/review-findings.ts";
import { createFakeHost, type FakeHost } from "./fake-pi.ts";
import { waitFor, withEnv } from "./helpers.ts";
import { withHarness } from "./lifecycle-harness.ts";

async function withIsolatedRuntimeEnv<T>(
	fn: (cwd: string) => Promise<T>,
	options: { delegationEnv?: string | undefined } = { delegationEnv: "enforce" },
): Promise<T> {
	const root = await mkdtemp(path.join(tmpdir(), "orchestrator-delegation-runtime-"));
	try {
		return await withEnv(
			{
				PI_CODING_AGENT_DIR: path.join(root, ".test-agent-dir"),
				[DELEGATION_CONFIG_ENV]: undefined,
				[DELEGATION_ENV]: options.delegationEnv,
			},
			() => fn(root),
		);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
}

/** Pin the pre-R1 hard-deny-on-first-offense behavior for tests whose subject
 *  is not the soft-first path (steer counting, write-tool hiding, parking): they
 *  keep exercising the deny branch exactly as before. */
async function pinHardFirstOffense(cwd: string): Promise<void> {
	await mkdir(path.join(cwd, ".pi"), { recursive: true });
	await writeFile(
		path.join(cwd, ".pi", "orchestrator.json"),
		JSON.stringify({ version: 1, delegation: { softFirstOffense: false } }),
	);
}

async function startRuntimeHost(
	cwd: string,
	options: {
		role?: "parent" | "worker";
		trusted?: boolean;
		activeTools?: string[];
		branch?: Record<string, unknown>[];
		modelRegistry?: Record<string, unknown>;
	} = {},
): Promise<FakeHost> {
	const branch = options.branch ?? [];
	const host = createFakeHost({
		sessionId: "delegation-runtime-test",
		cwd,
		trusted: options.trusted ?? true,
		model: { provider: "example-anthropic", id: "frontier-model" },
		modelRegistry: options.modelRegistry,
		branch,
	});
	if (options.activeTools) {
		let currentActive = [...options.activeTools];
		const api = host.pi as unknown as {
			getActiveTools: () => string[];
			setActiveTools: (names: string[]) => void;
		};
		api.getActiveTools = () => [...currentActive];
		api.setActiveTools = (names: string[]) => {
			currentActive = [...names];
		};
	}
	const origAppend = host.pi.appendEntry.bind(host.pi);
	host.pi.appendEntry = (customType: string, data?: unknown) => {
		origAppend(customType, data);
		branch.push({ type: "custom", id: `e-${branch.length}`, customType, data });
	};
	orchestratorExtension(host.pi, { role: options.role ?? "parent" });
	await host.fire("session_start", {});
	return host;
}

type BeforeAgentStartReturn =
	| {
			message?: { customType?: string; content?: string; display?: boolean };
			systemPrompt?: string;
	  }
	| undefined;

interface ModeDeltaPayload {
	section: string | null;
	directive: string | null;
	discovery?: { count: number; budget: number };
}

function modeDeliveries(host: FakeHost) {
	return host.messages.flatMap((entry) => {
		if (entry.message.customType !== CONTEXT_DELTA_MESSAGE_TYPE) return [];
		const delta = (entry.message.details as { delta?: ContextDelta } | undefined)?.delta;
		if (delta?.kind !== "mode") return [];
		return [{ entry, delta, payload: delta.payload as ModeDeltaPayload }];
	});
}

function lastModeDelivery(host: FakeHost) {
	const delivery = modeDeliveries(host).at(-1);
	assert.ok(delivery, "expected a mode context delta");
	return delivery;
}

async function startPrompt(
	host: FakeHost,
	prompt: string,
	sections: Record<string, string> = {},
): Promise<BeforeAgentStartReturn> {
	await host.fire("input", { text: prompt, source: "interactive" });
	const res = (await host.fire("before_agent_start", {
		type: "before_agent_start",
		messageType: "user",
		prompt,
		systemPrompt: "base system prompt",
		systemPromptOptions: { sections },
	})) as BeforeAgentStartReturn;
	await host.fire("turn_start", { turnIndex: 0 });
	return res;
}

async function fireBoundary(
	host: FakeHost,
	baseEvent: Record<string, unknown> = { entries: [], continue: false, outcome: "completed" },
): Promise<{ entries: unknown[]; continue: boolean }> {
	const handlers = host.handlers.get("agent_before_settle") ?? [];
	let entries: unknown[] = Array.isArray(baseEvent.entries) ? [...baseEvent.entries] : [];
	let shouldContinue = Boolean(baseEvent.continue);
	for (const handler of handlers) {
		const res = (await handler({ ...baseEvent, entries, continue: shouldContinue }, host.ctx)) as
			| { entries?: unknown[]; continue?: boolean }
			| undefined;
		if (res?.entries !== undefined) entries = res.entries;
		if (res?.continue !== undefined) shouldContinue = res.continue;
	}
	return { entries, continue: shouldContinue };
}

function nestedCall(
	parentToolCallId: string,
	index: number,
	toolName: string,
	input: Record<string, unknown>,
	extra: Record<string, unknown> = {},
): Record<string, unknown> {
	return {
		toolName,
		toolCallId: `${parentToolCallId}/${index}`,
		parentToolCallId,
		input,
		...extra,
	};
}

// --- RB-7: Nested codemode hook parity -------------------------------------

test("RB-7: nested codemode read records viewedFiles for subsequent nested and direct edits, and failed nested read does not", async () => {
	await withIsolatedRuntimeEnv(async (cwd) => {
		const host = await startRuntimeHost(cwd, { activeTools: ["codemode"] });
		await startPrompt(host, "Fix one bug in src/app.ts");

		// Failed nested read must NOT mark file as viewed
		assert.equal(
			await host.fire("tool_call", nestedCall("cm-1", 1, "read", { path: "src/missing.ts" })),
			undefined,
		);
		await host.fire(
			"tool_result",
			nestedCall("cm-1", 1, "read", { path: "src/missing.ts" }, { isError: true, content: [] }),
		);
		const unreadNestedEdit = await host.fire(
			"tool_call",
			nestedCall("cm-1", 2, "edit", { path: "src/missing.ts", oldText: "a", newText: "b" }),
		);
		assert.equal(unreadNestedEdit, undefined, "first unread edit is soft-allowed with a warning (R1)");
		assert.ok(host.notifications.some((n) => n.type === "warning" && /unread/i.test(n.message)));
		const unreadNestedEdit2 = (await host.fire(
			"tool_call",
			nestedCall("cm-1", 3, "edit", { path: "src/missing2.ts", oldText: "a", newText: "b" }),
		)) as { block?: boolean; reason?: string } | undefined;
		assert.equal(unreadNestedEdit2?.block, true, "second unread edit in the turn hard-denies");
		assert.match(unreadNestedEdit2?.reason ?? "", /unread/i);

		// Successful nested read records viewedFiles -> subsequent nested edit succeeds
		assert.equal(
			await host.fire("tool_call", nestedCall("cm-2", 1, "read", { path: "src/app.ts" })),
			undefined,
		);
		await host.fire(
			"tool_result",
			nestedCall("cm-2", 1, "read", { path: "src/app.ts" }, { isError: false, content: [] }),
		);
		assert.equal(
			await host.fire("tool_call", nestedCall("cm-2", 2, "edit", { path: "src/app.ts", oldText: "a", newText: "b" })),
			undefined,
		);
		await host.fire(
			"tool_result",
			nestedCall("cm-2", 2, "edit", { path: "src/app.ts", oldText: "a", newText: "b" }, { isError: false, content: [] }),
		);

		// Direct edit on the same nested-read file also sees viewedFiles and edits the same 1 file
		assert.equal(
			await host.fire("tool_call", {
				toolName: "edit",
				toolCallId: "direct-1",
				input: { path: path.join(cwd, "src/app.ts"), oldText: "b", newText: "c" },
			}),
			undefined,
		);
	});
});

test("RB-7: nested codemode discovery tools decrement shared per-turn discovery budget and deny once exhausted", async () => {
	await withIsolatedRuntimeEnv(async (cwd) => {
		const host = await startRuntimeHost(cwd, { activeTools: ["codemode"] });
		// Security turn mode -> discovery budget = 4
		await startPrompt(host, "Audit auth for security vulnerabilities");

		assert.equal(await host.fire("tool_call", nestedCall("cm-d1", 1, "read", { path: "a.ts" })), undefined);
		assert.equal(await host.fire("tool_call", nestedCall("cm-d1", 2, "grep", { pattern: "secret" })), undefined);
		assert.equal(await host.fire("tool_call", nestedCall("cm-d1", 3, "read", { path: "c.ts" })), undefined);
		assert.equal(await host.fire("tool_call", nestedCall("cm-d1", 4, "grep", { pattern: "token2" })), undefined);

		// First overflow in the turn is soft-allowed with a warning (R1); every
		// further overflow hard-denies — nested calls share the top-level state.
		const firstOverflow = await host.fire("tool_call", nestedCall("cm-d1", 5, "find", { pattern: "*.ts" }));
		assert.equal(firstOverflow, undefined, "first over-budget nested call warns + proceeds (R1)");
		assert.ok(
			host.notifications.some((n) => n.type === "warning" && /Discovery budget exceeded/i.test(n.message)),
		);
		for (const [idx, [toolName, input]] of (
			[
				["ls", { path: "." }],
				["read", { path: "b.ts" }],
			] as const
		).entries()) {
			const denied = (await host.fire(
				"tool_call",
				nestedCall("cm-d1", idx + 6, toolName, input),
			)) as { block?: boolean; reason?: string } | undefined;
			assert.equal(denied?.block, true, `expected nested ${toolName} to be blocked after budget exhausted`);
			assert.match(denied?.reason ?? "", /Discovery budget exceeded/i);
		}

		// Direct discovery call in the same turn is also blocked
		const directDenied = (await host.fire("tool_call", {
			toolName: "grep",
			input: { pattern: "token" },
		})) as { block?: boolean } | undefined;
		assert.equal(directDenied?.block, true);
	});
});

test("RB-7: nested codemode write, over-cap edit, second-file edit, bash allowlist, and commit/PR gates match top-level guards", async () => {
	await withIsolatedRuntimeEnv(async (cwd) => {
		const host = await startRuntimeHost(cwd, { activeTools: ["codemode"] });
		await startPrompt(host, "Implement a fix");

		// Read two files via nested calls
		assert.equal(await host.fire("tool_call", nestedCall("cm-w", 1, "read", { path: "src/one.ts" })), undefined);
		await host.fire("tool_result", nestedCall("cm-w", 1, "read", { path: "src/one.ts" }, { isError: false, content: [] }));
		assert.equal(await host.fire("tool_call", nestedCall("cm-w", 2, "read", { path: "src/two.ts" })), undefined);
		await host.fire("tool_result", nestedCall("cm-w", 2, "read", { path: "src/two.ts" }, { isError: false, content: [] }));

		// Nested write on new file within cap (1 file, 1 line) is allowed
		const nestedWrite = await host.fire(
			"tool_call",
			nestedCall("cm-w", 3, "write", { path: "src/new.ts", content: "export const x = 1;\n" }),
		);
		assert.equal(nestedWrite, undefined);

		// Surgical nested edit on src/one.ts (2nd file) and src/two.ts (3rd file) allowed within 3-file cap
		assert.equal(
			await host.fire("tool_call", nestedCall("cm-w", 4, "edit", { path: "src/one.ts", oldText: "a", newText: "b" })),
			undefined,
		);
		await host.fire(
			"tool_result",
			nestedCall("cm-w", 4, "edit", { path: "src/one.ts", oldText: "a", newText: "b" }, { isError: false, content: [] }),
		);
		assert.equal(
			await host.fire("tool_call", nestedCall("cm-w", 5, "edit", { path: "src/two.ts", oldText: "x", newText: "y" })),
			undefined,
		);

		// 4th file nested edit: file-cap first offense soft-warns + proceeds, 5th file hard-denies
		assert.equal(await host.fire("tool_call", nestedCall("cm-w", 6, "read", { path: "src/three.ts" })), undefined);
		await host.fire(
			"tool_result",
			nestedCall("cm-w", 6, "read", { path: "src/three.ts" }, { isError: false, content: [] }),
		);
		const fourthNestedEdit = await host.fire(
			"tool_call",
			nestedCall("cm-w", 7, "edit", { path: "src/three.ts", oldText: "x", newText: "y" }),
		);
		assert.equal(fourthNestedEdit, undefined);
		assert.ok(host.notifications.some((n) => n.type === "warning" && /at most 3 file/i.test(n.message)));
		assert.equal(await host.fire("tool_call", nestedCall("cm-w", 8, "read", { path: "src/four.ts" })), undefined);
		await host.fire(
			"tool_result",
			nestedCall("cm-w", 8, "read", { path: "src/four.ts" }, { isError: false, content: [] }),
		);
		const fifthNestedEdit = (await host.fire(
			"tool_call",
			nestedCall("cm-w", 9, "edit", { path: "src/four.ts", oldText: "x", newText: "y" }),
		)) as { block?: boolean; reason?: string } | undefined;
		assert.equal(fifthNestedEdit?.block, true);
		assert.match(fifthNestedEdit?.reason ?? "", /at most 3 file/i);

		// Nested over-cap edit (>60 lines): first soft-warns + proceeds, second hard-denies
		const bigOld = Array.from({ length: 61 }, (_, i) => `old ${i}`).join("\n");
		const bigNew = Array.from({ length: 61 }, (_, i) => `new ${i}`).join("\n");
		const bigNestedEdit = await host.fire(
			"tool_call",
			nestedCall("cm-w", 10, "edit", { path: "src/one.ts", oldText: bigOld, newText: bigNew }),
		);
		assert.equal(bigNestedEdit, undefined);
		assert.ok(host.notifications.some((n) => n.type === "warning" && /cap: 60/.test(n.message)));
		const bigNestedEdit2 = (await host.fire(
			"tool_call",
			nestedCall("cm-w", 10.5, "edit", { path: "src/two.ts", oldText: bigOld, newText: bigNew }),
		)) as { block?: boolean; reason?: string } | undefined;
		assert.equal(bigNestedEdit2?.block, true);
		assert.match(bigNestedEdit2?.reason ?? "", /cap: 60/);

		// Nested read-only and mutating/test bash both allowed in enforce mode (commit/PR stay gated)
		assert.equal(
			await host.fire("tool_call", nestedCall("cm-w", 11, "bash", { command: "git status --porcelain" })),
			undefined,
		);
		assert.equal(
			await host.fire("tool_call", nestedCall("cm-w", 12, "bash", { command: "npm test" })),
			undefined,
		);

		// Nested git commit / push / gh pr create / gh pr merge all blocked while tests gate pending
		for (const [idx, cmd] of [
			"git commit -m 'fix'",
			"git push origin feat",
			"gh pr create --fill",
			"gh pr merge 12 --squash",
		].entries()) {
			const gated = (await host.fire(
				"tool_call",
				nestedCall("cm-w", 13 + idx, "bash", { command: cmd }),
			)) as { block?: boolean; reason?: string } | undefined;
			assert.equal(gated?.block, true, `expected nested "${cmd}" to be gated`);
			assert.match(gated?.reason ?? "", /tests/i);
		}
	});
});

test("RB-7: nested codemode subagent enforces mandatory role/fork gating and applies role routing patches in-place", async () => {
	await withIsolatedRuntimeEnv(async (cwd) => {
		const host = await startRuntimeHost(cwd, {
			activeTools: ["codemode"],
			modelRegistry: {
				getProviderAuthStatus: () => ({ configured: true }),
			},
		});
		await startPrompt(host, "Investigate and implement fix");

		// Nested subagent missing role is blocked
		const missingRole = (await host.fire(
			"tool_call",
			nestedCall("cm-s", 1, "subagent", { task: "find files" }),
		)) as { block?: boolean; reason?: string } | undefined;
		assert.equal(missingRole?.block, true);
		assert.match(missingRole?.reason ?? "", /role/i);

		// Nested subagent with handoff: "fork" is blocked
		const forkBlocked = (await host.fire(
			"tool_call",
			nestedCall("cm-s", 2, "subagent", { role: "explore", task: "search", handoff: "fork" }),
		)) as { block?: boolean; reason?: string } | undefined;
		assert.equal(forkBlocked?.block, true);
		assert.match(forkBlocked?.reason ?? "", /fork/i);

		// Nested subagent with role: "explore" inherits the model and patches thinking/tools in-place
		const exploreInput: Record<string, unknown> = { role: "explore", task: "search routes" };
		assert.equal(await host.fire("tool_call", nestedCall("cm-s", 3, "subagent", exploreInput)), undefined);
		assert.equal(exploreInput.provider, undefined);
		assert.equal(exploreInput.model, undefined);
		assert.equal(exploreInput.thinking, "medium");
		assert.deepEqual(exploreInput.tools, ["read", "grep", "find", "ls", "bash"]);

		// Nested fan-out tasks[] patches each step in-place
		const fanoutInput: Record<string, unknown> = {
			tasks: [
				{ id: "r1", role: "research", task: "read docs" },
				{ id: "c1", role: "coder", task: "implement", dependsOn: ["r1"] },
			],
		};
		assert.equal(await host.fire("tool_call", nestedCall("cm-s", 4, "subagent", fanoutInput)), undefined);
		const steps = fanoutInput.tasks as Record<string, unknown>[];
		assert.equal(steps[0]?.provider, undefined);
		assert.equal(steps[0]?.model, undefined);
		assert.equal(steps[0]?.thinking, "low");
		assert.equal(steps[1]?.provider, undefined);
		assert.equal(steps[1]?.model, undefined);
		assert.equal(steps[1]?.thinking, "high");
	});
});

test("RB-7: retired orchestrator_override stays unregistered under codemode.mode='only' while explicit /gate override bypasses nested commit gate", async () => {
	await withIsolatedRuntimeEnv(async (cwd) => {
		// codemode.mode = "only" keeps only codemode (or codemode + tool_search) in activeTools
		const host = await startRuntimeHost(cwd, { activeTools: ["codemode"] });
		assert.equal(host.tools.has("orchestrator_override"), false);

		// Also verify tool_search + codemode active set does not register the retired tool
		const hostWithSearch = await startRuntimeHost(cwd, { activeTools: ["codemode", "tool_search"] });
		assert.equal(hostWithSearch.tools.has("orchestrator_override"), false);

		await startPrompt(host, "Fix one line");
		await host.fire("tool_call", nestedCall("cm-o", 1, "read", { path: "src/a.ts" }));
		await host.fire("tool_result", nestedCall("cm-o", 1, "read", { path: "src/a.ts" }, { isError: false, content: [] }));
		await host.fire("tool_call", nestedCall("cm-o", 2, "edit", { path: "src/a.ts", oldText: "a", newText: "b" }));
		await host.fire(
			"tool_result",
			nestedCall("cm-o", 2, "edit", { path: "src/a.ts", oldText: "a", newText: "b" }, { isError: false, content: [] }),
		);

		// Calling orchestrator_override (as codemode script would) allows one nested git commit
		await host.fire("input", { text: "/gate override override nested commit gate", source: "interactive" });
		assert.equal(
			await host.fire("tool_call", nestedCall("cm-o", 3, "bash", { command: "git commit -m 'wip'" })),
			undefined,
		);
	});
});

// --- RB-8: Validated steer-unlock parity -----------------------------------

test("RB-8: bogus or unknown run IDs never increment steer-unlock across interrupt, resume, or answer", async () => {
	await withIsolatedRuntimeEnv(async (cwd) => {
		await pinHardFirstOffense(cwd);
		const host = await startRuntimeHost(cwd);
		await startPrompt(host, "Implement feature");

		// Steering unknown/bogus run IDs multiple times must NOT unlock parent writes
		await host.fire("tool_call", { toolName: "subagent_interrupt", toolCallId: "t1", input: { id: "bogus-1" } });
		await host.fire("tool_call", {
			toolName: "subagent_resume",
			toolCallId: "t2",
			input: { id: "bogus-1", message: "try again" },
		});
		await host.fire("tool_call", {
			toolName: "subagent_answer",
			toolCallId: "t3",
			input: { id: "bogus-req", answer: "yes" },
		});
		await host.fire("tool_result", {
			toolName: "subagent_answer",
			toolCallId: "t3",
			input: { id: "bogus-req", answer: "yes" },
			isError: true,
			content: [{ type: "text", text: "No subagent question with id bogus-req" }],
		});
		await host.fire("tool_call", {
			toolName: "subagent_answer",
			toolCallId: "t4",
			input: { id: "bogus-1", answer: "again" },
		});
		await host.fire("tool_result", {
			toolName: "subagent_answer",
			toolCallId: "t4",
			input: { id: "bogus-1", answer: "again" },
			isError: true,
			content: [{ type: "text", text: "No subagent question with id bogus-1" }],
		});

		const writeStillBlocked = (await host.fire("tool_call", {
			toolName: "edit",
			input: { path: "src/new.ts", oldText: "a", newText: "b" },
		})) as { block?: boolean } | undefined;
		assert.equal(writeStillBlocked?.block, true);
		assert.equal(host.notifications.some((n) => /unlocked/i.test(n.message)), false);
	});
});

test("RB-8: subagent_resume counts alongside interrupt for known runs, respects lineage, and resets next prompt", async () => {
	await withIsolatedRuntimeEnv(async (cwd) => {
		await pinHardFirstOffense(cwd);
		const host = await startRuntimeHost(cwd, { activeTools: ["codemode"] });
		await startPrompt(host, "Implement feature");

		// Register known root run via runStarted
		host.pi.events.emit(ORCHESTRATION_EVENTS.runStarted, {
			runId: "run-root",
			status: "running",
			at: Date.now(),
		});

		// 1st steer: nested subagent_resume on root run
		await host.fire(
			"tool_call",
			nestedCall("cm-st", 2, "subagent_resume", { id: "run-root", task: "Continue" }),
		);

		// Still locked after 1 valid steer (unread edit is still blocked)
		const blockedAfterOne = (await host.fire("tool_call", {
			toolName: "edit",
			input: { path: "src/new.ts", oldText: "a", newText: "b" },
		})) as { block?: boolean } | undefined;
		assert.equal(blockedAfterOne?.block, true);

		// Child resumed run shares root lineage
		host.pi.events.emit(ORCHESTRATION_EVENTS.runStarted, {
			runId: "run-child",
			status: "running",
			resumeOf: "run-root",
			at: Date.now(),
		});

		// 2nd steer on resumed child (nested subagent_interrupt) unlocks parent edits!
		await host.fire("tool_call", nestedCall("cm-st", 3, "subagent_interrupt", { id: "run-child" }));
		assert.ok(host.notifications.some((n) => /unlocked/i.test(n.message)));

		// Persists across assistant turn_start roundtrips
		await host.fire("turn_start", { turnIndex: 1 });
		assert.equal(
			await host.fire("tool_call", {
				toolName: "write",
				input: { path: "src/new.ts", content: "export const x = 1;\n" },
			}),
			undefined,
		);

		// Resets on next user prompt
		await startPrompt(host, "Next task");
		const relocked = (await host.fire("tool_call", {
			toolName: "edit",
			input: { path: "src/another.ts", oldText: "a", newText: "b" },
		})) as { block?: boolean } | undefined;
		assert.equal(relocked?.block, true);
	});
});

test("RB-8: runsSnapshot seeds known runs for steer-unlock with two steers", async () => {
	await withIsolatedRuntimeEnv(async (cwd) => {
		const host = await startRuntimeHost(cwd);
		// Simulate reload snapshot before prompt
		host.pi.events.emit(ORCHESTRATION_EVENTS.runsSnapshot, {
			runs: [{ runId: "reloaded-run", status: "running" }],
			at: Date.now(),
		});
		await startPrompt(host, "Continue task");

		await host.fire("tool_call", {
			toolName: "subagent_resume",
			toolCallId: "a1",
			input: { id: "reloaded-run", task: "Proceed" },
		});
		await host.fire("tool_call", {
			toolName: "subagent_interrupt",
			toolCallId: "a2",
			input: { id: "reloaded-run" },
		});

		assert.equal(
			await host.fire("tool_call", {
				toolName: "write",
				input: { path: "src/unlocked.ts", content: "export const ok = true;\n" },
			}),
			undefined,
		);
	});
});

// --- RB-8: Live-subagent settlement coordination ---------------------------

test("RB-8: explicit waitForSubagents: false settlement with live workers blocks with subagent_wait guidance in enforce mode and notifies in warn/!direct", async () => {
	await withIsolatedRuntimeEnv(async (cwd) => {
		// Ticket 05 (R4) made parking the default, so this test pins the OLD
		// behavior by spelling `waitForSubagents: false` out explicitly.
		await mkdir(path.join(cwd, ".pi"), { recursive: true });
		await writeFile(
			path.join(cwd, ".pi", "orchestrator.json"),
			JSON.stringify({ version: 1, block: { waitForSubagents: false } }),
		);
		const host = await startRuntimeHost(cwd);
		await startPrompt(host, "Delegate implementation");

		host.pi.events.emit(ORCHESTRATION_EVENTS.runStarted, {
			runId: "live-worker-1",
			status: "running",
			at: Date.now(),
		});

		// Enforce mode must NOT silently drop live worker on settlement
		const blocked = await fireBoundary(host);
		assert.equal(blocked.continue, true);
		const gateMsg = blocked.entries.find(
			(e) => (e as { customType?: string }).customType === "orchestrator-delegation-gate",
		) as { content?: string } | undefined;
		assert.ok(gateMsg, "expected continuation guidance entry when live worker is active");
		assert.match(gateMsg.content ?? "", /live-worker-1/);
		assert.match(gateMsg.content ?? "", /subagent_wait|subagent_status/);

		// Override skips the live-run block once
		await host.fire("input", { text: "/gate override intentionally leave background worker running", source: "interactive" });
		const overridden = await fireBoundary(host);
		assert.notEqual(overridden.continue, true);

		// Once live worker settles (with no pending edits), settlement succeeds cleanly
		host.pi.events.emit(ORCHESTRATION_EVENTS.runSettled, {
			runId: "live-worker-1",
			status: "completed",
			role: "explore",
			finishedAt: Date.now(),
		});
		const settledClean = await fireBoundary(host);
		assert.notEqual(settledClean.continue, true);

		// Warn mode and !direct notify instead of blocking when workers are live
		await host.runCommand("delegation", "warn");
		await startPrompt(host, "Another task");
		host.notifications.length = 0;
		host.pi.events.emit(ORCHESTRATION_EVENTS.runStarted, {
			runId: "live-worker-2",
			status: "running",
			at: Date.now(),
		});
		const warnedSettle = await fireBoundary(host);
		assert.notEqual(warnedSettle.continue, true);
		assert.ok(
			host.notifications.some((n) => n.type === "warning" && /live-worker-2/.test(n.message)),
			"warn mode must notify about live workers rather than dropping silently",
		);

		await host.runCommand("delegation", "enforce");
		await startPrompt(host, "!direct work with background run");
		host.notifications.length = 0;
		const directSettle = await fireBoundary(host);
		assert.notEqual(directSettle.continue, true);
		assert.ok(
			host.notifications.some((n) => n.type === "warning" && /live-worker-2/.test(n.message)),
			"!direct must still notify about live workers rather than dropping silently",
		);

		// Aborted outcome does not block or notify
		host.notifications.length = 0;
		const abortedSettle = await fireBoundary(host, { entries: [], continue: false, outcome: "aborted" });
		assert.notEqual(abortedSettle.continue, true);
		assert.equal(host.notifications.length, 0);
	});
});

test("R4 default: with no .pi/orchestrator.json at all, a live worker parks the settlement without spending an attempt and wakes on settle", async () => {
	await withIsolatedRuntimeEnv(async (cwd) => {
		// No .pi/orchestrator.json: block.waitForSubagents falls back to the
		// ticket 05 (R4) default true, so the live worker parks instead of blocking.
		const host = await startRuntimeHost(cwd);
		await startPrompt(host, "Delegate implementation");

		host.pi.events.emit(ORCHESTRATION_EVENTS.runStarted, {
			runId: "live-default-1",
			status: "running",
			at: Date.now(),
		});

		const boundary = await fireBoundary(host);
		assert.notEqual(boundary.continue, true, "the default park must not block the settlement");
		assert.equal(
			boundary.entries.some((e) => (e as { customType?: string }).customType === "orchestrator-delegation-gate"),
			false,
			"no delegation-gate continuation is emitted when parking",
		);
		const gateVerdict = boundary.entries.find(
			(e) => (e as { customType?: string }).customType === GATE_ENTRY_TYPE,
		) as { data?: GateVerdict } | undefined;
		assert.ok(gateVerdict?.data, "the orchestrator gate still records its verdict");
		assert.equal(gateVerdict.data.attempts, 0, "no gate attempt is spent");

		// The delegation settle budget (settleAttemptCap) is untouched by the park.
		await host.runCommand("delegation", "--json");
		const statusMessage = host.messages.filter((m) => m.message.customType === DELEGATION_STATUS_MESSAGE_TYPE).at(-1);
		const snapshot = JSON.parse(String(statusMessage?.message.content ?? "{}")) as {
			state?: { settleBlocksThisTurn?: number };
		};
		assert.equal(snapshot.state?.settleBlocksThisTurn, 0, "parking spends no settleAttemptCap attempt");

		host.pi.events.emit(ORCHESTRATION_EVENTS.runSettled, {
			runId: "live-default-1",
			status: "completed",
			role: "explore",
			finishedAt: Date.now(),
		});
		const wake = host.messages.find((m) => m.message.customType === "orchestrator-resume");
		assert.ok(wake, "the last live run settling must wake the parked parent");
		assert.equal(wake.options?.triggerTurn, true);
		assert.match(String(wake.message.content), /live-default-1/);
	});
});

test("RB-8: waitForSubagents parks cleanly when only delegation gates are pending and wakes when live worker settles", async () => {
	await withIsolatedRuntimeEnv(async (cwd) => {
		await mkdir(path.join(cwd, ".pi"), { recursive: true });
		await writeFile(
			path.join(cwd, ".pi", "orchestrator.json"),
			JSON.stringify({
				version: 1,
				block: { waitForSubagents: true, openTodos: false, repeatedFailure: false, loops: false },
			}),
		);
		const branch: Record<string, unknown>[] = [];
		const host = await startRuntimeHost(cwd, { branch });
		await startPrompt(host, "Implement change");

		// Parent edits file -> delegation tests gate is pending
		await host.fire("tool_call", { toolName: "read", input: { path: "src/app.ts" } });
		await host.fire("tool_result", { toolName: "read", input: { path: "src/app.ts" }, isError: false, content: [] });
		await host.fire("tool_call", { toolName: "edit", input: { path: "src/app.ts", oldText: "a", newText: "b" } });
		await host.fire("tool_result", {
			toolName: "edit",
			input: { path: "src/app.ts", oldText: "a", newText: "b" },
			isError: false,
			content: [],
		});

		// Live worker starts
		host.pi.events.emit(ORCHESTRATION_EVENTS.runStarted, {
			runId: "live-park-1",
			status: "running",
			at: Date.now(),
		});

		// Settlement parks cleanly without spending delegation settle attempts
		const boundary = await fireBoundary(host);
		assert.notEqual(boundary.continue, true);
		assert.equal(
			boundary.entries.some((e) => (e as { customType?: string }).customType === "orchestrator-delegation-gate"),
			false,
		);
		const gateVerdict = boundary.entries.find(
			(e) => (e as { customType?: string }).customType === GATE_ENTRY_TYPE,
		) as { data?: GateVerdict } | undefined;
		assert.ok(gateVerdict?.data);

		// When live worker settles, the parked parent wakes to complete verification
		host.pi.events.emit(ORCHESTRATION_EVENTS.runSettled, {
			runId: "live-park-1",
			status: "completed",
			role: "explore",
			finishedAt: Date.now(),
		});
		const wake = host.messages.find((m) => m.message.customType === "orchestrator-resume");
		assert.ok(wake, "parked parent must wake once live worker settles");
		assert.equal(wake.options?.triggerTurn, true);
		assert.match(String(wake.message.content), /live-park-1/);
	});
});

// --- Ticket #05 code-review regression tests -------------------------------

test("Ticket #05: failed (isError) or declined ('Not sent:') subagent_answer calls carrying a known run ID do NOT unlock parent write", async () => {
	await withIsolatedRuntimeEnv(async (cwd) => {
		await pinHardFirstOffense(cwd);
		const host = await startRuntimeHost(cwd);
		await startPrompt(host, "Implement feature");

		host.pi.events.emit(ORCHESTRATION_EVENTS.runStarted, {
			runId: "known-run-1",
			status: "running",
			at: Date.now(),
		});

		// Two erroring subagent_answer calls carrying known-run-1 in both input and details
		for (const idx of [1, 2]) {
			await host.fire("tool_call", {
				toolName: "subagent_answer",
				toolCallId: `err-${idx}`,
				input: { id: "known-run-1", runId: "known-run-1", answer: "proceed" },
			});
			await host.fire("tool_result", {
				toolName: "subagent_answer",
				toolCallId: `err-${idx}`,
				input: { id: "known-run-1", runId: "known-run-1", answer: "proceed" },
				isError: true,
				content: [{ type: "text", text: "The question passed its deadline." }],
				details: { id: "known-run-1", runId: "known-run-1" },
			});
		}

		// Two declined subagent_answer calls carrying known-run-1
		for (const idx of [1, 2]) {
			await host.fire("tool_call", {
				toolName: "subagent_answer",
				toolCallId: `declined-${idx}`,
				input: { id: "known-run-1", runId: "known-run-1", answer: "proceed" },
			});
			await host.fire("tool_result", {
				toolName: "subagent_answer",
				toolCallId: `declined-${idx}`,
				input: { id: "known-run-1", runId: "known-run-1", answer: "proceed" },
				isError: false,
				content: [{ type: "text", text: "Not sent: the human declined to confirm this answer." }],
				details: { id: "known-run-1", runId: "known-run-1" },
			});
		}

		const overCapContent = Array.from({ length: 65 }, (_, i) => `export const x${i} = ${i};`).join("\n") + "\n";
		const writeBlocked = (await host.fire("tool_call", {
			toolName: "write",
			input: { path: "src/still-blocked.ts", content: overCapContent },
		})) as { block?: boolean } | undefined;
		assert.equal(writeBlocked?.block, true);
		assert.equal(host.notifications.some((n) => /unlocked/i.test(n.message)), false);
	});
});

test("Ticket #05: waitForSubagents: true with live coder run and NO parent edits parks and wakes on settle", async () => {
	await withIsolatedRuntimeEnv(async (cwd) => {
		await mkdir(path.join(cwd, ".pi"), { recursive: true });
		await writeFile(
			path.join(cwd, ".pi", "orchestrator.json"),
			JSON.stringify({
				version: 1,
				block: { waitForSubagents: true, openTodos: false, repeatedFailure: false, loops: false },
			}),
		);
		const branch: Record<string, unknown>[] = [];
		const host = await startRuntimeHost(cwd, { branch });
		await startPrompt(host, "Delegate implementation to coder");

		// Live coder run with zero parent edits (gate.pending.length === 0)
		host.pi.events.emit(ORCHESTRATION_EVENTS.runStarted, {
			runId: "coder-live-1",
			status: "running",
			at: Date.now(),
		});

		const boundary = await fireBoundary(host);
		assert.notEqual(boundary.continue, true);
		assert.equal(
			boundary.entries.some((e) => (e as { customType?: string }).customType === "orchestrator-delegation-gate"),
			false,
		);

		host.pi.events.emit(ORCHESTRATION_EVENTS.runSettled, {
			runId: "coder-live-1",
			status: "completed",
			role: "coder",
			finishedAt: Date.now(),
		});

		const wake = host.messages.find((m) => m.message.customType === "orchestrator-resume");
		assert.ok(wake, "parent must park and wake when live coder settles, never dropping it silently");
		assert.equal(wake.options?.triggerTurn, true);
		assert.match(String(wake.message.content), /coder-live-1/);
	});
});

test("Ticket #05: !direct and orchestrator_override suppress parking/wake when waitForSubagents: true", async () => {
	await withIsolatedRuntimeEnv(async (cwd) => {
		await mkdir(path.join(cwd, ".pi"), { recursive: true });
		await writeFile(
			path.join(cwd, ".pi", "orchestrator.json"),
			JSON.stringify({
				version: 1,
				block: { waitForSubagents: true, openTodos: false, repeatedFailure: false, loops: false },
			}),
		);
		const branch: Record<string, unknown>[] = [];
		const host = await startRuntimeHost(cwd, { branch });

		// 1. !direct suppresses parking and wake, emitting a warning instead
		await startPrompt(host, "!direct leave background worker running");
		await host.fire("tool_call", { toolName: "read", input: { path: "src/app.ts" } });
		await host.fire("tool_result", { toolName: "read", input: { path: "src/app.ts" }, isError: false, content: [] });
		await host.fire("tool_call", { toolName: "edit", input: { path: "src/app.ts", oldText: "a", newText: "b" } });
		await host.fire("tool_result", {
			toolName: "edit",
			input: { path: "src/app.ts", oldText: "a", newText: "b" },
			isError: false,
			content: [],
		});

		host.pi.events.emit(ORCHESTRATION_EVENTS.runStarted, {
			runId: "live-direct-1",
			status: "running",
			at: Date.now(),
		});

		const directBoundary = await fireBoundary(host);
		assert.notEqual(directBoundary.continue, true);
		assert.ok(
			host.notifications.some((n) => n.type === "warning" && /live-direct-1/.test(n.message)),
			"!direct must warn about live runs instead of parking silently",
		);
		host.pi.events.emit(ORCHESTRATION_EVENTS.runSettled, {
			runId: "live-direct-1",
			status: "completed",
			role: "explore",
			finishedAt: Date.now(),
		});
		assert.equal(
			host.messages.some((m) => m.message.customType === "orchestrator-resume"),
			false,
			"!direct must not park or wake on runSettled",
		);

		// 2. orchestrator_override suppresses parking and wake in enforce mode
		await startPrompt(host, "Normal prompt with override");
		host.notifications.length = 0;
		host.pi.events.emit(ORCHESTRATION_EVENTS.runStarted, {
			runId: "live-override-1",
			status: "running",
			at: Date.now(),
		});
		await host.fire("input", { text: "/gate override intentionally settle without waiting", source: "interactive" });

		const overrideBoundary = await fireBoundary(host);
		assert.notEqual(overrideBoundary.continue, true);
		host.pi.events.emit(ORCHESTRATION_EVENTS.runSettled, {
			runId: "live-override-1",
			status: "completed",
			role: "explore",
			finishedAt: Date.now(),
		});
		assert.equal(
			host.messages.some((m) => m.message.customType === "orchestrator-resume"),
			false,
			"orchestrator_override must suppress parking and wake",
		);
	});
});

test("orchestrator_override is not double-consumed between openTodos settle gate and delegation live-run settle handler", async () => {
	for (const waitForSubagents of [true, false]) {
		await withIsolatedRuntimeEnv(async (cwd) => {
			await withEnv({ PI_TODO_PATH: undefined }, async () => {
				await mkdir(path.join(cwd, ".pi", "todos"), { recursive: true });
				await writeFile(
					path.join(cwd, ".pi", "orchestrator.json"),
					JSON.stringify({
						version: 1,
						block: { waitForSubagents, openTodos: true, repeatedFailure: false, loops: false },
					}),
				);
				await writeFile(
					path.join(cwd, ".pi", "todos", "todo-1.md"),
					`${JSON.stringify({ id: "todo-1", title: "Finish remaining task", status: "open" })}\n`,
				);

				const branch: Record<string, unknown>[] = [];
				const host = await startRuntimeHost(cwd, { branch });
				await startPrompt(host, "Settle with override despite open todo and live run");

				const runId = `live-override-todos-${waitForSubagents}`;
				host.pi.events.emit(ORCHESTRATION_EVENTS.runStarted, {
					runId,
					status: "running",
					at: Date.now(),
				});

				await host.fire("input", { text: "/gate override intentionally settle despite open todo and live run", source: "interactive" });

				const boundary = await fireBoundary(host);
				assert.notEqual(
					boundary.continue,
					true,
					`expected agent_before_settle to settle without continue: true (waitForSubagents=${waitForSubagents})`,
				);
				assert.equal(
					boundary.entries.some((e) => (e as { customType?: string }).customType === "orchestrator-delegation-gate"),
					false,
					`expected delegation settle gate to honor consumed override (waitForSubagents=${waitForSubagents})`,
				);
				const gateVerdict = boundary.entries.find(
					(e) => (e as { customType?: string }).customType === GATE_ENTRY_TYPE,
				) as { data?: GateVerdict } | undefined;
				assert.ok(gateVerdict?.data, "expected orchestrator gate verdict");
				assert.ok(gateVerdict.data.override, "expected gate verdict to record consumed override");
				assert.equal(gateVerdict.data.decision, "report");
				assert.equal(gateVerdict.data.parked, false, "override must keep parked false");

				await host.fire("agent_settled", { aborted: false });

				// Without a second override, the next boundary must enforce again (override did not leak)
				if (!waitForSubagents) {
					const nextBoundary = await fireBoundary(host);
					assert.equal(nextBoundary.continue, true);
				}

				host.pi.events.emit(ORCHESTRATION_EVENTS.runSettled, {
					runId,
					status: "completed",
					role: "explore",
					finishedAt: Date.now(),
				});
				assert.equal(
					host.messages.some((m) => m.message.customType === "orchestrator-resume"),
					false,
					`settling live run must emit zero orchestrator-resume wake (waitForSubagents=${waitForSubagents})`,
				);
			});
		});
	}
});


test("wave2-06 runtime: PI_HARNESS_ADAPTIVE=1 delivers model-judged guidance in the cache-stable section; default stays unchanged and off still suppresses", async () => {
	await withIsolatedRuntimeEnv(
		async (cwd) => {
			await withEnv({ PI_HARNESS_ADAPTIVE: undefined }, async () => {
				const host = await startRuntimeHost(cwd);
				await startPrompt(host, "Implement feature");
				const baseline = lastModeDelivery(host);
				assert.match(baseline.payload.section ?? "", /Delegate by default/i);
				assert.doesNotMatch(baseline.payload.section ?? "", /Model-judged guidance/i);
			});
			await withEnv({ PI_HARNESS_ADAPTIVE: "1" }, async () => {
				const host = await startRuntimeHost(cwd);
				await startPrompt(host, "Implement feature");
				const candidate = lastModeDelivery(host);
				assert.match(candidate.payload.section ?? "", /Model-judged guidance/);
				assert.doesNotMatch(candidate.payload.section ?? "", /Delegate by default/i);
				assert.match(candidate.payload.directive ?? "", /advisory only — model judgment decides/);
				assert.match(candidate.payload.directive ?? "", /^Mode: implement \(direct discovery budget: 6;/);

				await startPrompt(host, "Audit auth flow for XSS vulnerabilities");
				const flipped = lastModeDelivery(host);
				assert.equal(flipped.payload.section, candidate.payload.section, "section stays byte-identical per config");
				assert.match(flipped.payload.directive ?? "", /advisory only — model judgment decides/);

				await host.runCommand("delegation", "off");
				await host.fire("before_agent_start", {
					type: "before_agent_start",
					messageType: "user",
					prompt: "Implement feature",
				});
				assert.equal(lastModeDelivery(host).payload.section, null);
			});
		},
		{ delegationEnv: "warn" },
	);
});

test("wave21-01 runtime: full rendered adaptive prompts across six modes, roles, bypass and late appended sections stay stable and advisory", async () => {
	const modePrompts: Record<string, string> = {
		qa: "How does the delegation runtime work?",
		debug: "Debug why the checkout test fails with a stack trace",
		review: "Review the PR diff on this branch",
		implement: "Implement role-based routing in the orchestrator",
		"quick-fix": "Quick fix: fix typo in the header comment",
		security: "Audit auth flow for XSS and SQL injection vulnerabilities",
	};
	const lateAppended = [
		"## Late appended section\nlate runtime marker: appended after the delegation section",
		'<context-delta delta-id="late-runtime" sequence="4" base-structure-version="1" kind="progress">\n{"source":"late","text":"late runtime delta marker"}\n</context-delta>',
	];
	const stalePhrasePattern =
		/Delegate by default|always delegate|Override: route edit\/build|direct parent editing unlocks|\bunlock(?:s|ed|ing)?\b/i;

	const runMatrix = async (cwd: string, roleState: "enabled" | "disabled"): Promise<void> => {
		const host = await startRuntimeHost(cwd);
		const staticSections = new Set<string>();
		const fullPrompts = new Set<string>();
		for (const [mode, basePrompt] of Object.entries(modePrompts)) {
			for (const bypass of [false, true]) {
				const sections: Record<string, string> = {};
				await startPrompt(host, bypass ? `!direct ${basePrompt}` : basePrompt, sections);
				assert.deepEqual(sections, {}, "adaptive delegation remains a late delta, not a static prefix rewrite");
				const delivery = lastModeDelivery(host);
				const payload = delivery.payload;
				const fullPrompt = ["base system prompt", payload.section ?? "", payload.directive ?? "", ...lateAppended].join("\n\n");
				staticSections.add(payload.section ?? "");
				fullPrompts.add(fullPrompt);

				assert.match(fullPrompt, /Direct-first preference \(advisory\):\*\* Prefer working directly when capable; delegate only for concrete benefit/);
				assert.doesNotMatch(fullPrompt, /may go direct/i);
				assert.match(fullPrompt, /Model-judged guidance \(advisory only; you decide strategy\)/);
				assert.match(fullPrompt, /Simple, known-file, typo, or QA work can be direct with proportional verification/i);
				assert.match(fullPrompt, /Complex, multi-file, ambiguous, or high-risk work: consider planning, delegation, and independent review\/security/i);
				assert.doesNotMatch(fullPrompt, stalePhrasePattern, `stale guidance phrase in ${roleState}/${mode}/${bypass}`);
				assert.match(fullPrompt, /\/skill:<name>/);
				assert.match(fullPrompt, /read-only roles[^\n]*no shell test\/build\/mutation/i);
				assert.match(fullPrompt, /late runtime marker/);
				assert.match(fullPrompt, /late runtime delta marker/);
				assert.match(fullPrompt, /Verify \(`prove-it-works`\)/);
				assert.match(fullPrompt, /security-reviewer/);
				const budget = (delivery.payload as { discovery?: { budget?: number } }).discovery?.budget;
				assert.match(
					payload.directive ?? "",
					new RegExp(`^Mode: ${mode} \\(direct discovery budget: ${budget}; advisory only — model judgment decides\\)\\.`),
				);
				if (bypass) assert.match(payload.directive ?? "", /!direct active for this turn\./);
				else assert.doesNotMatch(payload.directive ?? "", /!direct active for this turn\./);
				if (roleState === "disabled") {
					assert.match(payload.section ?? "", /Disabled roles: coder, explore, oracle, research, reviewer, security-reviewer/);
					assert.match(payload.section ?? "", /tests\/lint\/build directly via `bash`/);
					assert.doesNotMatch(payload.section ?? "", /tests\/lint\/build need `coder`/);
					if (mode === "security") assert.match(payload.directive ?? "", /role "security-reviewer" is disabled/);
					if (mode === "review") assert.match(payload.directive ?? "", /role "reviewer" is disabled/);
					if (mode === "debug" || mode === "implement" || mode === "quick-fix") {
						assert.match(payload.directive ?? "", /role "coder" is disabled/);
					}
				} else {
					assert.doesNotMatch(payload.section ?? "", /Disabled roles:/);
				}
			}
		}
		assert.equal(staticSections.size, 1, `${roleState} adaptive section must be byte-identical across modes and bypass`);
		assert.equal(fullPrompts.size, 12, `${roleState} must render 6 modes x 2 bypass full prompts`);
	};

	await withIsolatedRuntimeEnv(
		async (cwd) => {
			await withEnv({ PI_HARNESS_ADAPTIVE: "1" }, async () => {
				const enabledCwd = path.join(cwd, "enabled");
				const disabledCwd = path.join(cwd, "disabled");
				await mkdir(enabledCwd, { recursive: true });
				await mkdir(path.join(disabledCwd, ".pi"), { recursive: true });
				await writeFile(
					path.join(disabledCwd, ".pi", "orchestrator.json"),
					JSON.stringify({
						version: 1,
						delegation: {
							roles: {
								explore: { enabled: false },
								research: { enabled: false },
								oracle: { enabled: false },
								coder: { enabled: false },
								reviewer: { enabled: false },
								"security-reviewer": { enabled: false },
							},
						},
					}),
				);
				await runMatrix(enabledCwd, "enabled");
				await runMatrix(disabledCwd, "disabled");
			});
		},
		{ delegationEnv: "warn" },
	);
});

test("wave21-01 runtime enforce: full rendered adaptive enforce prompts keep enforcement authority across six modes, roles, bypass and late sections", async () => {
	const modePrompts: Record<string, string> = {
		qa: "How does the delegation runtime work?",
		debug: "Debug why the checkout test fails with a stack trace",
		review: "Review the PR diff on this branch",
		implement: "Implement role-based routing in the orchestrator",
		"quick-fix": "Quick fix: fix typo in the header comment",
		security: "Audit auth flow for XSS and SQL injection vulnerabilities",
	};
	const lateAppended = [
		"## Late appended enforce runtime section\nlate runtime enforce marker: appended after the delegation section",
		'<context-delta delta-id="late-runtime-enforce" sequence="6" base-structure-version="1" kind="progress">\n{"source":"late","text":"late runtime enforce delta marker"}\n</context-delta>',
	];
	const stalePhrasePattern =
		/Delegate by default|always delegate|Override: route edit\/build|direct parent editing unlocks|\bunlock(?:s|ed|ing)?\b/i;
	const advisoryPattern =
		/advisory only; you decide strategy|Not a router or authority|advisory only — model judgment decides|model judgment decides/i;

	const runMatrix = async (cwd: string, roleState: "enabled" | "disabled"): Promise<void> => {
		const host = await startRuntimeHost(cwd);
		const staticSections = new Set<string>();
		const fullPrompts = new Set<string>();
		for (const [mode, basePrompt] of Object.entries(modePrompts)) {
			for (const bypass of [false, true]) {
				const sections: Record<string, string> = {};
				await startPrompt(host, bypass ? `!direct ${basePrompt}` : basePrompt, sections);
				assert.deepEqual(sections, {}, "adaptive enforce delegation remains a late delta, not a static prefix rewrite");
				const delivery = lastModeDelivery(host);
				const payload = delivery.payload;
				const fullPrompt = ["base system prompt", payload.section ?? "", payload.directive ?? "", ...lateAppended].join("\n\n");
				staticSections.add(payload.section ?? "");
				fullPrompts.add(fullPrompt);

				assert.match(fullPrompt, /Enforcement active/);
				assert.match(fullPrompt, /Enforced guidance \(not optional strategy\)/);
				assert.match(fullPrompt, /caps, discovery budgets, disabled roles, and review\/security gates stay enforced/i);
				assert.doesNotMatch(fullPrompt, advisoryPattern, `advisory language remained in enforce runtime render ${roleState}/${mode}/${bypass}`);
				assert.doesNotMatch(fullPrompt, /Direct-first preference|Prefer working directly|Escape: `!direct`|`\/delegation direct`/);
				assert.doesNotMatch(fullPrompt, stalePhrasePattern, `stale guidance phrase in ${roleState}/${mode}/${bypass}`);
				assert.doesNotMatch(fullPrompt, /may go direct/i);
				assert.match(fullPrompt, /\/skill:<name>/);
				assert.match(fullPrompt, /read-only roles[^\n]*no shell test\/build\/mutation/i);
				assert.match(fullPrompt, /late runtime enforce marker/);
				assert.match(fullPrompt, /late runtime enforce delta marker/);
				assert.match(fullPrompt, /Verify \(`prove-it-works`\)/);
				assert.match(fullPrompt, /orchestrator_record_review/);
				assert.match(fullPrompt, /security-reviewer/);
				const budget = (delivery.payload as { discovery?: { budget?: number } }).discovery?.budget;
				assert.match(
					payload.directive ?? "",
					new RegExp(`^Mode: ${mode} \\(direct discovery budget: ${budget}; adaptive enforce — caps, gates, and role rules apply\\)\\.`),
				);
				if (bypass) assert.match(payload.directive ?? "", /!direct active for this turn\./);
				else assert.doesNotMatch(payload.directive ?? "", /!direct active for this turn\./);
				if (roleState === "disabled") {
					assert.match(payload.section ?? "", /Disabled roles: coder, explore, oracle, research, reviewer, security-reviewer/);
					assert.match(payload.section ?? "", /Disabled gate-critical roles in enforce mode \(coder, reviewer, security-reviewer\)/);
					assert.match(payload.section ?? "", /tests\/lint\/build directly via `bash`/);
					if (mode === "security") assert.match(payload.directive ?? "", /role "security-reviewer" is disabled/);
					if (mode === "review") assert.match(payload.directive ?? "", /role "reviewer" is disabled/);
					if (mode === "debug" || mode === "implement" || mode === "quick-fix") {
						assert.match(payload.directive ?? "", /role "coder" is disabled/);
					}
				} else {
					assert.doesNotMatch(payload.section ?? "", /Disabled roles:/);
					assert.doesNotMatch(payload.section ?? "", /Disabled gate-critical roles/);
				}
			}
		}
		assert.equal(staticSections.size, 1, `${roleState} enforce adaptive section must be byte-identical across modes and bypass`);
		assert.equal(fullPrompts.size, 12, `${roleState} must render 6 modes x 2 bypass enforce full prompts`);
	};

	await withIsolatedRuntimeEnv(
		async (cwd) => {
			await withEnv({ PI_HARNESS_ADAPTIVE: "1" }, async () => {
				const enabledCwd = path.join(cwd, "enabled");
				const disabledCwd = path.join(cwd, "disabled");
				await mkdir(enabledCwd, { recursive: true });
				await mkdir(path.join(disabledCwd, ".pi"), { recursive: true });
				await writeFile(
					path.join(disabledCwd, ".pi", "orchestrator.json"),
					JSON.stringify({
						version: 1,
						delegation: {
							roles: {
								explore: { enabled: false },
								research: { enabled: false },
								oracle: { enabled: false },
								coder: { enabled: false },
								reviewer: { enabled: false },
								"security-reviewer": { enabled: false },
							},
						},
					}),
				);
				await runMatrix(enabledCwd, "enabled");
				await runMatrix(disabledCwd, "disabled");
			});
		},
		{ delegationEnv: "enforce" },
	);
});

test("wave2-08 runtime: candidate compacts skills in the static prompt sections opt-in only, keeps locked skills hidden, and stays byte-identical per config", async () => {
	await withIsolatedRuntimeEnv(
		async (cwd) => {
			const skills = [
				{
					name: "alpha",
					description: "Alpha does A. Use when A.",
					filePath: path.join(cwd, "skills", "alpha", "SKILL.md"),
					disableModelInvocation: false,
				},
				{
					name: "locked",
					description: "Locked skill.",
					filePath: path.join(cwd, "skills", "locked", "SKILL.md"),
					disableModelInvocation: true,
				},
			];
			await withEnv({ PI_HARNESS_ADAPTIVE: undefined }, async () => {
				const host = await startRuntimeHost(cwd);
				const sections: Record<string, string> = {};
				await host.fire("before_agent_start", {
					messageType: "user",
					prompt: "Implement feature",
					systemPrompt: "base system prompt",
					systemPromptOptions: { sections, skills },
				});
				assert.deepEqual(sections, {}, "default guidance leaves static sections untouched");
			});
			await withEnv({ PI_HARNESS_ADAPTIVE: "1" }, async () => {
				const host = await startRuntimeHost(cwd);
				const sections: Record<string, string> = {};
				const event = {
					messageType: "user",
					prompt: "Implement feature",
					systemPrompt: "base system prompt",
					systemPromptOptions: { sections, skills },
				};
				await host.fire("before_agent_start", event);
				assert.equal(event.systemPrompt, "base system prompt", "the system prompt is never replaced");
				assert.match(sections.skills ?? "", /alpha/);
				assert.match(sections.skills ?? "", /Root: .*skills\/alpha/);
				assert.match(sections.skills ?? "", /\[SKILL\.md\]/);
				assert.match(sections.skills ?? "", /Alpha does A\. Use when A\./);
				assert.doesNotMatch(sections.skills ?? "", /locked/);
				const first = sections.skills;
				const sections2: Record<string, string> = {};
				await host.fire("before_agent_start", {
					messageType: "user",
					prompt: "Review the PR diff",
					systemPrompt: "base system prompt",
					systemPromptOptions: { sections: sections2, skills },
				});
				assert.equal(sections2.skills, first, "compact static section stays byte-identical per config");
			});
		},
		{ delegationEnv: "warn" },
	);
});

// --- Ticket #06: Full persona, missing-sections warning, hide/restore write ---

test("Ticket 06 (RB-4): before_agent_start appends the full persona and per-turn directive as mode deltas without rewriting prompt sections", async () => {
	await withIsolatedRuntimeEnv(async (cwd) => {
		const host = await startRuntimeHost(cwd);

		const sections: Record<string, string> = {};
		const secRes = await startPrompt(host, "Audit auth flow for XSS vulnerabilities", sections);
		const security = lastModeDelivery(host);
		assert.equal(secRes, undefined);
		assert.deepEqual(sections, {}, "the original prompt prefix is not mutated");
		assert.equal(security.entry.message.customType, CONTEXT_DELTA_MESSAGE_TYPE);
		assert.equal(security.entry.message.display, false);
		assert.match(security.payload.section ?? "", /Pragmatic Orchestrator/);
		assert.match(security.payload.section ?? "", /Override: route edit\/build/);
		assert.match(security.payload.section ?? "", /Escape: `!direct`/);
		assert.doesNotMatch(security.payload.section ?? "", /^Mode:/m);
		assert.match(security.payload.directive ?? "", /Mode: security \(direct discovery budget: 4\)\./);

		// A mode flip and !direct bypass append one changed delta; the stable section
		// remains byte-identical while the directive carries the new turn state.
		const directSections: Record<string, string> = {};
		await startPrompt(host, "!direct Implement a new helper", directSections);
		const direct = lastModeDelivery(host);
		assert.deepEqual(directSections, {});
		assert.equal(direct.payload.section, security.payload.section);
		assert.match(direct.payload.directive ?? "", /Mode: implement \(direct discovery budget: 6\)\./);
		assert.match(direct.payload.directive ?? "", /!direct active for this turn/);

		// Delta delivery needs no mutable prompt sections, including in off mode.
		await host.runCommand("delegation", "off");
		const offRes = await host.fire("before_agent_start", {
			type: "before_agent_start",
			messageType: "user",
			prompt: "Implement feature",
		});
		assert.equal(offRes, undefined);
		assert.equal(lastModeDelivery(host).payload.section, null);
		assert.equal(host.notifications.length, 0);

		await host.runCommand("delegation", "enforce");
		await host.fire("before_agent_start", {
			type: "before_agent_start",
			messageType: "user",
			prompt: "Implement feature",
		});
		await host.fire("before_agent_start", {
			type: "before_agent_start",
			messageType: "user",
			prompt: "Debug why tests fail",
			systemPromptOptions: { sections: null },
		});
		await host.fire("before_agent_start", {
			type: "before_agent_start",
			messageType: "user",
			prompt: "Review the PR diff",
			systemPromptOptions: { sections: ["not-a-record"] },
		});
		await host.fire("session_start", {});
		await host.fire("before_agent_start", {
			type: "before_agent_start",
			messageType: "user",
			prompt: "Implement feature",
		});
		await host.fire("session_tree", {});
		await host.fire("before_agent_start", {
			type: "before_agent_start",
			messageType: "user",
			prompt: "Implement feature",
		});
		assert.equal(
			host.notifications.filter((n) => n.type === "warning" && /sections/i.test(n.message)).length,
			0,
			"missing legacy sections no longer suppresses or warns about delta delivery",
		);
		assert.match(lastModeDelivery(host).payload.section ?? "", /Pragmatic Orchestrator/);
	});
});

test("Ticket 06 (RB-4): enforce mode keeps parent write visible in activeTools and never adds write if absent", async () => {
	await withIsolatedRuntimeEnv(async (cwd) => {
		await pinHardFirstOffense(cwd);
		const host = await startRuntimeHost(cwd, {
			activeTools: ["read", "bash", "edit", "write"],
		});
		const api = host.pi as unknown as {
			getActiveTools: () => string[];
			setActiveTools: (names: string[]) => void;
		};

		// enforce on session_start keeps write visible
		assert.deepEqual(api.getActiveTools(), ["read", "bash", "edit", "write"]);

		// Small non-doc write within cap is allowed in enforce mode
		const smallWrite = await host.fire("tool_call", {
			toolName: "write",
			input: { path: "src/new.ts", content: "export const a = 1;\n" },
		});
		assert.equal(smallWrite, undefined);

		// Over-cap non-doc write (>60 lines) is blocked in enforce mode
		const overCapContent = Array.from({ length: 65 }, (_, i) => `export const a${i} = ${i};`).join("\n") + "\n";
		const overCapBlocked = (await host.fire("tool_call", {
			toolName: "write",
			input: { path: "src/big.ts", content: overCapContent },
		})) as { block?: boolean } | undefined;
		assert.equal(overCapBlocked?.block, true);

		// 2-steer escalation unlock lifts caps mid-turn
		host.pi.events.emit(ORCHESTRATION_EVENTS.runStarted, {
			runId: "steer-run-1",
			status: "running",
			at: Date.now(),
		});
		await host.fire("tool_call", { toolName: "subagent_interrupt", input: { id: "steer-run-1" } });
		await host.fire("tool_call", { toolName: "subagent_resume", input: { id: "steer-run-1", task: "retry" } });
		assert.equal(
			await host.fire("tool_call", {
				toolName: "write",
				input: { path: "src/unlocked.ts", content: overCapContent },
			}),
			undefined,
		);
	});

	// Never inject write into a session launched without write (e.g. --tools read,grep)
	await withIsolatedRuntimeEnv(async (cwd) => {
		const setActiveCalls: string[][] = [];
		const branch: Record<string, unknown>[] = [];
		const host = createFakeHost({
			sessionId: "no-write-session",
			cwd,
			trusted: true,
			branch,
		});
		let currentActive = ["read", "grep"];
		const api = host.pi as unknown as {
			getActiveTools: () => string[];
			setActiveTools: (names: string[]) => void;
		};
		api.getActiveTools = () => [...currentActive];
		api.setActiveTools = (names: string[]) => {
			setActiveCalls.push([...names]);
			currentActive = [...names];
		};
		orchestratorExtension(host.pi, { role: "parent" });
		await host.fire("session_start", {});

		await startPrompt(host, "!direct inspect files");
		await host.runCommand("delegation", "off");
		await host.runCommand("delegation", "warn");
		await host.runCommand("delegation", "enforce");

		assert.deepEqual(currentActive, ["read", "grep"]);
		assert.equal(setActiveCalls.length, 0);
	});
});

test("Ticket 06 (RB-4 & RB-7): parent write hiding/restoration coordinates cleanly with codemode (+tool_search/+codemode and codemode.mode='only')", async () => {
	await withIsolatedRuntimeEnv(async (cwd) => {
		await pinHardFirstOffense(cwd);
		const host = await startRuntimeHost(cwd, {
			activeTools: ["read", "bash", "edit", "write", "codemode", "tool_search"],
		});
		const api = host.pi as unknown as {
			getActiveTools: () => string[];
			setActiveTools: (names: string[]) => void;
		};

		// In enforce mode, write stays in activeTools alongside codemode and tool_search
		assert.deepEqual(api.getActiveTools(), ["read", "bash", "edit", "write", "codemode", "tool_search"]);
		assert.equal(host.tools.has("orchestrator_override"), false);

		// Over-cap nested codemode write (>60 lines) is blocked in enforce mode
		const bigContent = Array.from({ length: 65 }, (_, i) => `export const x${i} = ${i};`).join("\n") + "\n";
		const nestedBlocked = (await host.fire(
			"tool_call",
			nestedCall("cm-hide", 1, "write", { path: "src/new.ts", content: bigContent }),
		)) as { block?: boolean } | undefined;
		assert.equal(nestedBlocked?.block, true);

		// !direct allows over-cap write via codemode
		await startPrompt(host, "!direct write src/new.ts via codemode");
		assert.equal(api.getActiveTools().includes("write"), true);
		assert.equal(
			await host.fire(
				"tool_call",
				nestedCall("cm-hide", 2, "write", { path: "src/new.ts", content: bigContent }),
			),
			undefined,
		);

		// Next normal prompt enforces caps again while keeping write visible
		await startPrompt(host, "Implement next change");
		assert.equal(api.getActiveTools().includes("write"), true);

		// /delegation off and session_tree keep write visible
		await host.runCommand("delegation", "off");
		assert.equal(api.getActiveTools().includes("write"), true);
		await host.fire("session_tree", {});
		assert.equal(api.getActiveTools().includes("write"), true);
	});
});

test("Ticket 06 (RB-4): custom wake turns preserve the stable prefix and turn state while progress arrives by delta", async () => {
	await withIsolatedRuntimeEnv(async (cwd) => {
		await pinHardFirstOffense(cwd);
		const setActiveCalls: string[][] = [];
		let currentActive = ["read", "bash", "edit", "write"];
		const host = createFakeHost({
			sessionId: "custom-turn-and-no-churn",
			cwd,
			trusted: true,
			branch: [],
		});
		const api = host.pi as unknown as {
			getActiveTools: () => string[];
			setActiveTools: (names: string[]) => void;
		};
		api.getActiveTools = () => [...currentActive];
		api.setActiveTools = (names: string[]) => {
			setActiveCalls.push([...names]);
			currentActive = [...names];
		};
		orchestratorExtension(host.pi, { role: "parent" });
		await host.fire("session_start", {});
		assert.equal(setActiveCalls.length, 0);

		// Security turn consumes 1 of 4 discovery calls; repeated normal prompts make 0 redundant setActiveTools calls
		const secSections: Record<string, string> = {};
		await startPrompt(host, "Audit auth for security vulnerabilities", secSections);
		const securitySection = lastModeDelivery(host).payload.section;
		assert.equal(setActiveCalls.length, 0);
		assert.equal(await host.fire("tool_call", { toolName: "read", input: { path: "src/a.ts" } }), undefined);

		// Custom wake keeps security mode & discoveryCount=1. The changed progress
		// arrives as a delta; neither prompt sections nor tool registration churn.
		const customSections: Record<string, string> = {};
		const customRes = await host.fire("before_agent_start", {
			type: "before_agent_start",
			messageType: "custom",
			message: { role: "custom", customType: "orchestrator-resume", content: "wake" },
			systemPrompt: "base system prompt",
			systemPromptOptions: { sections: customSections },
		});
		assert.deepEqual(customSections, secSections);
		assert.equal(customRes, undefined);
		const wake = lastModeDelivery(host);
		assert.equal(wake.payload.section, securitySection);
		assert.match(wake.payload.directive ?? "", /Mode: security \(direct discovery budget: 4\)\./);
		assert.deepEqual(wake.payload.discovery, { count: 1, budget: 4 });
		assert.equal(setActiveCalls.length, 0);

		// Remaining 3 discovery calls succeed (total 4/4), 5th is blocked (discoveryCount was NOT reset on custom wake turn)
		assert.equal(await host.fire("tool_call", { toolName: "read", input: { path: "src/b.ts" } }), undefined);
		assert.equal(await host.fire("tool_call", { toolName: "read", input: { path: "src/c.ts" } }), undefined);
		assert.equal(await host.fire("tool_call", { toolName: "read", input: { path: "src/d.ts" } }), undefined);
		const fifth = (await host.fire("tool_call", { toolName: "read", input: { path: "src/e.ts" } })) as
			| { block?: boolean }
			| undefined;
		assert.equal(fifth?.block, true);

		// !direct and subsequent prompts make 0 redundant setActiveTools calls
		await startPrompt(host, "!direct write a file");
		assert.equal(setActiveCalls.length, 0);
		await startPrompt(host, "!direct write another file");
		assert.equal(setActiveCalls.length, 0);
	});
});

test("hidParentWrite persistence (a): resume/reload with branch { hidden: true } immediately restores write and appends { hidden: false }", async () => {
	await withIsolatedRuntimeEnv(async (cwd) => {
		const branch: Record<string, unknown>[] = [
			{ type: "custom", id: "e-0", customType: DELEGATION_WRITE_ENTRY, data: { hidden: true } },
		];
		// Simulates Pi's _restoreToolsFromTranscript() restoring active tools without "write"
		const host = await startRuntimeHost(cwd, {
			activeTools: ["read", "bash", "edit"],
			branch,
		});
		const api = host.pi as unknown as { getActiveTools: () => string[] };

		assert.equal(api.getActiveTools().includes("write"), true);
		assert.deepEqual(
			host.appended.filter((e) => e.customType === DELEGATION_WRITE_ENTRY).map((e) => e.data),
			[{ hidden: false }],
		);
	});
});

test("hidParentWrite persistence (b): session_tree to a branch without write resets hidParentWrite and does not inject write", async () => {
	await withIsolatedRuntimeEnv(async (cwd) => {
		const branch: Record<string, unknown>[] = [
			{ type: "custom", id: "e-0", customType: DELEGATION_WRITE_ENTRY, data: { hidden: true } },
		];
		const host = await startRuntimeHost(cwd, {
			activeTools: ["read", "bash", "edit"],
			branch,
		});
		const api = host.pi as unknown as {
			getActiveTools: () => string[];
			setActiveTools: (names: string[]) => void;
		};

		// Resuming branch A restored write
		assert.equal(api.getActiveTools().includes("write"), true);

		// Navigate via session_tree to Branch B (no delegation-write entry, active tools lack write)
		branch.length = 0;
		api.setActiveTools(["read", "grep"]);
		await host.fire("session_tree", {});
		assert.deepEqual(api.getActiveTools(), ["read", "grep"]);

		await host.runCommand("delegation", "off");
		assert.deepEqual(api.getActiveTools(), ["read", "grep"]);

		await host.runCommand("delegation", "enforce");
		await startPrompt(host, "!direct inspect files");
		assert.deepEqual(api.getActiveTools(), ["read", "grep"]);
	});
});

test("hidParentWrite persistence (c): session_tree back to an older { hidden: true } turn restores write", async () => {
	await withIsolatedRuntimeEnv(async (cwd) => {
		const branch: Record<string, unknown>[] = [
			{ type: "custom", id: "e-0", customType: DELEGATION_WRITE_ENTRY, data: { hidden: true } },
			{ type: "custom", id: "e-1", customType: DELEGATION_WRITE_ENTRY, data: { hidden: false } },
		];
		const host = await startRuntimeHost(cwd, {
			activeTools: ["read", "bash", "edit", "write"],
			branch,
		});
		const api = host.pi as unknown as {
			getActiveTools: () => string[];
			setActiveTools: (names: string[]) => void;
		};

		// Navigate back to Turn 1: branch ends at { hidden: true }, _restoreToolsFromTranscript() omits write
		branch.splice(1);
		assert.deepEqual(branch.at(-1)?.data, { hidden: true });
		api.setActiveTools(["read", "bash", "edit"]);
		await host.fire("session_tree", {});
		assert.equal(api.getActiveTools().includes("write"), true);
		assert.deepEqual(branch.at(-1)?.data, { hidden: false });
	});
});

test("hidParentWrite persistence (d): { hidden: false } without system toolsAdded:['write'] still restores write on resume, while confirmed restore + manual removal does not", async () => {
	// Case 1: /delegation off appended { hidden: false }, but Turn 1 system message only had [read, bash, edit]
	// and no Turn 2 system message persisted toolsAdded: [{ name: "write", ... }] before exiting/reloading.
	await withIsolatedRuntimeEnv(async (cwd) => {
		const branch: Record<string, unknown>[] = [
			{ type: "custom", id: "e-0", customType: DELEGATION_WRITE_ENTRY, data: { hidden: true } },
			{
				type: "message",
				id: "m-1",
				message: {
					role: "system",
					toolsAdded: [
						{ name: "read", description: "Read file", parameters: {} },
						{ name: "bash", description: "Run shell command", parameters: {} },
						{ name: "edit", description: "Edit file", parameters: {} },
					],
				},
			},
			{ type: "custom", id: "e-1", customType: DELEGATION_WRITE_ENTRY, data: { hidden: false } },
		];
		const host = await startRuntimeHost(cwd, {
			activeTools: ["read", "bash", "edit"],
			branch,
		});
		const api = host.pi as unknown as { getActiveTools: () => string[] };

		assert.equal(api.getActiveTools().includes("write"), true);
		assert.deepEqual(
			host.appended.filter((e) => e.customType === DELEGATION_WRITE_ENTRY).map((e) => e.data),
			[{ hidden: false }],
		);
	});

	// Contrast case 1: { hidden: true } -> { hidden: false } -> Turn 2 system message with toolsAdded: [{ name: "write", ... }]
	// -> Turn 3 manual removal (toolsRemoved: [{ name: "write" }]). Resuming with ["read", "bash", "edit"] keeps
	// hidParentWrite = false and does NOT re-inject "write".
	await withIsolatedRuntimeEnv(async (cwd) => {
		const branch: Record<string, unknown>[] = [
			{ type: "custom", id: "e-0", customType: DELEGATION_WRITE_ENTRY, data: { hidden: true } },
			{
				type: "message",
				id: "m-1",
				message: {
					role: "system",
					toolsAdded: [
						{ name: "read", description: "Read file", parameters: {} },
						{ name: "bash", description: "Run shell command", parameters: {} },
						{ name: "edit", description: "Edit file", parameters: {} },
					],
				},
			},
			{ type: "custom", id: "e-1", customType: DELEGATION_WRITE_ENTRY, data: { hidden: false } },
			{
				type: "message",
				id: "m-2",
				message: {
					role: "system",
					toolsAdded: [{ name: "write", description: "Write file", parameters: {} }],
				},
			},
			{
				type: "message",
				id: "m-3",
				message: {
					role: "system",
					toolsRemoved: [{ name: "write" }],
				},
			},
		];
		const host = await startRuntimeHost(cwd, {
			activeTools: ["read", "bash", "edit"],
			branch,
		});
		const api = host.pi as unknown as { getActiveTools: () => string[] };

		assert.deepEqual(api.getActiveTools(), ["read", "bash", "edit"]);
		await startPrompt(host, "!direct inspect files");
		assert.deepEqual(api.getActiveTools(), ["read", "bash", "edit"]);
		await host.runCommand("delegation", "off");
		assert.deepEqual(api.getActiveTools(), ["read", "bash", "edit"]);
		assert.equal(
			host.appended.filter((e) => e.customType === DELEGATION_WRITE_ENTRY).length,
			0,
		);
	});

	// Contrast case 2: { m-1 with write } -> { hidden: true } -> { hidden: false } -> { m-3 toolsRemoved: write }.
	// Transcript already had "write" when { hidden: false } was recorded, so hidParentWrite clears immediately
	// and m-3 manual removal stays honored (hidParentWrite stays false on resume).
	await withIsolatedRuntimeEnv(async (cwd) => {
		const branch: Record<string, unknown>[] = [
			{
				type: "message",
				id: "m-1",
				message: {
					role: "system",
					toolsAdded: [
						{ name: "read", description: "Read file", parameters: {} },
						{ name: "bash", description: "Run shell command", parameters: {} },
						{ name: "edit", description: "Edit file", parameters: {} },
						{ name: "write", description: "Write file", parameters: {} },
					],
				},
			},
			{ type: "custom", id: "e-0", customType: DELEGATION_WRITE_ENTRY, data: { hidden: true } },
			{ type: "custom", id: "e-1", customType: DELEGATION_WRITE_ENTRY, data: { hidden: false } },
			{
				type: "message",
				id: "m-3",
				message: {
					role: "system",
					toolsRemoved: [{ name: "write" }],
				},
			},
		];
		const host = await startRuntimeHost(cwd, {
			activeTools: ["read", "bash", "edit"],
			branch,
		});
		const api = host.pi as unknown as { getActiveTools: () => string[] };

		assert.deepEqual(api.getActiveTools(), ["read", "bash", "edit"]);
		await startPrompt(host, "!direct inspect files");
		assert.deepEqual(api.getActiveTools(), ["read", "bash", "edit"]);
		await host.runCommand("delegation", "off");
		assert.deepEqual(api.getActiveTools(), ["read", "bash", "edit"]);
		assert.equal(
			host.appended.filter((e) => e.customType === DELEGATION_WRITE_ENTRY).length,
			0,
		);
	});
});

// --- Ticket #07: orchestrator_record_review & unconditional post-review dirty reset ---

test("Ticket 07 (RB-6 & RB-7): orchestrator_record_review enforces inspection precondition, verdict rules, and unconditional post-review dirty reset", async () => {
	await withIsolatedRuntimeEnv(async (cwd) => {
		const host = await startRuntimeHost(cwd, {
			activeTools: ["read", "bash", "edit", "write", "codemode", "tool_search"],
		});
		await startPrompt(host, "Implement multi-file feature");

		// Pre-edit read does NOT count as post-edit inspection
		await host.fire("tool_call", { toolName: "read", input: { path: "src/a.ts" } });
		await host.fire("tool_result", { toolName: "read", input: { path: "src/a.ts" }, isError: false, content: [] });

		const t0 = Date.now();
		host.pi.events.emit(ORCHESTRATION_EVENTS.runSettled, {
			runId: "coder-1",
			status: "completed",
			role: "coder",
			startedAt: t0,
			finishedAt: t0,
			activitySummary: {
				editedFiles: [
					{ path: "src/a.ts", changedLines: 15, lastEditAt: t0 },
					{ path: "src/b.ts", changedLines: 15, lastEditAt: t0 },
					{ path: "src/c.ts", changedLines: 15, lastEditAt: t0 },
				],
				passedCommands: [{ command: "node --test", at: t0 }],
				lastEditAt: t0,
			},
		});

		// Gate is armed for code-review
		const blockedBefore = (await host.fire("tool_call", {
			toolName: "bash",
			input: { command: "git commit -m 'wip'" },
		})) as { block?: boolean; reason?: string } | undefined;
		assert.equal(blockedBefore?.block, true);
		assert.match(blockedBefore?.reason ?? "", /code-review/);

		// Calling orchestrator_record_review before post-edit inspection is rejected
		const missingInspect = (await host.callTool(RECORD_REVIEW_TOOL, {
			verdict: "pass",
			scope: "src/a.ts, src/b.ts",
			summary: "Looks clean",
		})) as { isError?: boolean; content: Array<{ text?: string }> };
		assert.equal(missingInspect.isError, true);
		assert.match(missingInspect.content[0]?.text ?? "", /inspect|git diff|read/i);

		// Non-inspection bash commands (ls, git branch -a) and failed git diff do NOT satisfy inspection
		await host.fire("tool_result", nestedCall("cm-rev", 1, "bash", { command: "ls -la" }, { isError: false, content: [] }));
		await host.fire("tool_result", nestedCall("cm-rev", 2, "bash", { command: "git branch -a" }, { isError: false, content: [] }));
		await host.fire("tool_result", nestedCall("cm-rev", 3, "bash", { command: "git diff" }, { isError: true, content: [] }));

		const stillMissingInspect = (await host.callTool(RECORD_REVIEW_TOOL, {
			verdict: "pass",
			scope: "src/a.ts, src/b.ts",
			summary: "Still uninspected",
		})) as { isError?: boolean };
		assert.equal(stillMissingInspect.isError, true);

		// Nested codemode git diff inspection satisfies inspection precondition
		await host.fire("tool_result", nestedCall("cm-rev", 4, "bash", { command: "git diff --stat" }, { isError: false, content: [] }));

		// verdict: "fail" records review metadata but leaves reviewVerified = false (gates stay blocked)
		const failReview = (await host.callTool(RECORD_REVIEW_TOOL, {
			verdict: "fail",
			scope: "src/a.ts, src/b.ts",
			summary: "Missing null check in src/b.ts",
			inspectedPaths: ["src/a.ts", "src/b.ts"],
		})) as { isError?: boolean; details?: { review?: { verdict?: string }; reviewVerified?: boolean } };
		assert.notEqual(failReview.isError, true);
		assert.equal(failReview.details?.reviewVerified, false);

		const blockedAfterFail = (await host.fire("tool_call", {
			toolName: "bash",
			input: { command: "git commit -m 'wip'" },
		})) as { block?: boolean } | undefined;
		assert.equal(blockedAfterFail?.block, true);
		const settleAfterFail = await fireBoundary(host);
		assert.equal(settleAfterFail.continue, true);

		// verdict: "pass" clears commit and settle gates
		const passReview = (await host.callTool(RECORD_REVIEW_TOOL, {
			verdict: "pass",
			scope: "src/a.ts, src/b.ts",
			summary: "Null check verified; clean diff",
			inspectedPaths: ["src/a.ts", "src/b.ts"],
		})) as { isError?: boolean; details?: { reviewVerified?: boolean } };
		assert.notEqual(passReview.isError, true);
		assert.equal(passReview.details?.reviewVerified, true);

		assert.equal(
			await host.fire("tool_call", { toolName: "bash", input: { command: "git commit -m 'feat'" } }),
			undefined,
		);
		const cleanSettle = await fireBoundary(host);
		assert.notEqual(cleanSettle.continue, true);

		// /delegation --json surfaces lastMainReview and lastReviewInspectionAt
		await host.runCommand("delegation", "--json");
		const snapshot = JSON.parse(String(host.messages.at(-1)?.message.content ?? "{}")) as {
			state: {
				lastReviewInspectionAt?: number;
				lastMainReview?: { verdict?: string; scope?: string; summary?: string; inspectedPaths?: string[] };
			};
		};
		assert.ok((snapshot.state.lastReviewInspectionAt ?? 0) > 0);
		assert.equal(snapshot.state.lastMainReview?.verdict, "pass");
		assert.equal(snapshot.state.lastMainReview?.scope, "src/a.ts, src/b.ts");
		assert.deepEqual(snapshot.state.lastMainReview?.inspectedPaths, ["src/a.ts", "src/b.ts"]);

		// Small coder follow-up edit (1 file, 1 line) unconditionally clears reviewVerified and re-arms code-review gate
		await startPrompt(host, "Fix one tiny line");
		const t1 = Date.now();
		host.pi.events.emit(ORCHESTRATION_EVENTS.runSettled, {
			runId: "coder-2",
			status: "completed",
			role: "coder",
			startedAt: t1,
			finishedAt: t1,
			activitySummary: {
				editedFiles: [{ path: "src/a.ts", changedLines: 1, lastEditAt: t1 }],
				passedCommands: [{ command: "node --test", at: t1 + 1 }],
				lastEditAt: t1,
			},
		});

		const rearmedCommit = (await host.fire("tool_call", {
			toolName: "bash",
			input: { command: "git commit -m 'follow-up'" },
		})) as { block?: boolean; reason?: string } | undefined;
		assert.equal(rearmedCommit?.block, true);
		assert.match(rearmedCommit?.reason ?? "", /code-review/);

		// Calling orchestrator_record_review before re-inspecting after the follow-up edit is rejected
		const staleInspect = (await host.callTool(RECORD_REVIEW_TOOL, {
			verdict: "accepted_with_notes",
			scope: "src/a.ts",
			summary: "Should fail without post-follow-up read",
		})) as { isError?: boolean };
		assert.equal(staleInspect.isError, true);

		// Post-follow-up nested read satisfies inspection, and accepted_with_notes clears the gate
		await host.fire("tool_result", nestedCall("cm-rev", 5, "read", { path: "src/a.ts" }, { isError: false, content: [] }));
		const acceptedNotes = (await host.callTool(RECORD_REVIEW_TOOL, {
			verdict: "accepted_with_notes",
			scope: "src/a.ts follow-up",
			summary: "Minor follow-up verified; style nit deferred",
		})) as { isError?: boolean; details?: { reviewVerified?: boolean } };
		assert.notEqual(acceptedNotes.isError, true);
		assert.equal(acceptedNotes.details?.reviewVerified, true);
		assert.equal(
			await host.fire("tool_call", { toolName: "bash", input: { command: "git commit -m 'follow-up'" } }),
			undefined,
		);
	});
});

test("RTK: rewritten git diff inspection through tool_result satisfies post-edit review evidence on a normal turn", async () => {
	await withIsolatedRuntimeEnv(async (cwd) => {
		const host = await startRuntimeHost(cwd, {
			activeTools: ["read", "bash", "edit", "codemode", "tool_search"],
		});
		await startPrompt(host, "Implement multi-file feature");
		const t0 = Date.now();
		host.pi.events.emit(ORCHESTRATION_EVENTS.runSettled, {
			runId: "coder-rtk",
			status: "completed",
			role: "coder",
			startedAt: t0,
			finishedAt: t0,
			activitySummary: {
				editedFiles: [
					{ path: "src/a.ts", changedLines: 15, lastEditAt: t0 },
					{ path: "src/b.ts", changedLines: 15, lastEditAt: t0 },
					{ path: "src/c.ts", changedLines: 15, lastEditAt: t0 },
				],
				passedCommands: [{ command: "node --test", at: t0 }],
				lastEditAt: t0,
			},
		});

		const before = (await host.callTool(RECORD_REVIEW_TOOL, {
			verdict: "pass",
			scope: "src/a.ts, src/b.ts",
			summary: "Before inspection",
		})) as { isError?: boolean };
		assert.equal(before.isError, true);

		await host.fire(
			"tool_result",
			nestedCall("cm-rtk", 1, "bash", { command: "rtk git diff --stat" }, { isError: false, content: [] }),
		);

		const reviewed = (await host.callTool(RECORD_REVIEW_TOOL, {
			verdict: "pass",
			scope: "src/a.ts, src/b.ts",
			summary: "RTK inspection recorded",
			inspectedPaths: ["src/a.ts", "src/b.ts"],
		})) as { isError?: boolean; details?: { reviewVerified?: boolean } };
		assert.notEqual(reviewed.isError, true);
		assert.equal(reviewed.details?.reviewVerified, true);
	});
});

test("Ticket 07 (RB-7): orchestrator_record_review uses codemode exposure under codemode/tool_search, transitions cleanly, and is absent on worker", async () => {
	for (const activeTool of ["codemode", "tool_search"]) {
		await withIsolatedRuntimeEnv(async (cwd) => {
			let activeTools = ["read", "bash", "edit", RECORD_REVIEW_TOOL];
			const host = createFakeHost({ sessionId: `record-review-${activeTool}`, cwd, trusted: true });
			const api = host.pi as unknown as {
				getActiveTools: () => string[];
				setActiveTools: (names: string[]) => void;
			};
			api.getActiveTools = () => [...activeTools];
			api.setActiveTools = (names: string[]) => {
				activeTools = [...names];
			};
			orchestratorExtension(host.pi, { role: "parent" });

			await host.fire("session_start", {});
			assert.equal(host.tools.get(RECORD_REVIEW_TOOL)?.exposure, undefined);
			assert.equal(activeTools.includes(RECORD_REVIEW_TOOL), true);

			activeTools = [...activeTools, activeTool];
			await host.fire("before_agent_start", { systemPromptOptions: { sections: {} } });
			assert.equal(host.tools.get(RECORD_REVIEW_TOOL)?.exposure, "codemode");
			assert.equal(
				activeTools.includes(RECORD_REVIEW_TOOL),
				false,
				`orchestrator_record_review must be removed from activeTools when transitioning to ${activeTool}`,
			);
		});
	}

	// Worker never registers orchestrator_record_review
	await withIsolatedRuntimeEnv(async (cwd) => {
		const worker = await startRuntimeHost(cwd, {
			role: "worker",
			activeTools: ["read", "bash", "edit", "write", "codemode"],
		});
		assert.equal(worker.tools.has(RECORD_REVIEW_TOOL), false);
	});
});

test("parent bash is allowed in enforce mode (top-level and nested codemode) while warn mode still emits role-accurate read-only warnings", async () => {
	await withIsolatedRuntimeEnv(async (cwd) => {
		const host = await startRuntimeHost(cwd, { activeTools: ["read", "bash", "edit", "codemode"] });
		await startPrompt(host, "Investigate repository files");

		// 1. Enforce mode allows top-level and nested parent bash calls freely
		for (const [idx, call] of [
			{ toolName: "bash", input: { command: "pwd" } },
			nestedCall("cm-bash", 1, "bash", { command: "git ls-files" }),
			{ toolName: "bash", input: { command: "git log -n 10" } },
			{ toolName: "bash", input: { command: "npm test" } },
			{ toolName: "bash", input: { command: "pytest" } },
			{ toolName: "bash", input: { command: "git checkout -b feat" } },
			{ toolName: "bash", input: { command: "rm -rf /tmp/scratch" } },
		].entries()) {
			const res = await host.fire("tool_call", call);
			assert.equal(res, undefined, `expected enforce mode to allow parent bash call #${idx}`);
		}
		const blockedSkillsRead = (await host.fire("tool_call", {
			toolName: "bash",
			input: { command: "grep -r secret skills" },
		})) as { block?: boolean; reason?: string } | undefined;
		assert.equal(blockedSkillsRead?.block, true, "grep -r secret skills");
		assert.match(blockedSkillsRead?.reason ?? "", /workflow-denied|locked/);
		for (const command of ["rg foo", "find . -name '*.ts'", "ls -la", "git log --oneline | head -20"]) {
			assert.equal(await host.fire("tool_call", { toolName: "bash", input: { command } }), undefined, command);
		}

		// 2. Warn mode still emits the role-accurate reason without blocking
		await host.runCommand("delegation", "warn");
		host.notifications.length = 0;
		const warnAllowed = await host.fire("tool_call", {
			toolName: "bash",
			input: { command: "git log -n 10 | awk '{print}'" },
		});
		assert.equal(warnAllowed, undefined);
		assert.ok(
			host.notifications.some((n) => n.type === "warning" && /\| awk/.test(n.message) && /explore/.test(n.message)),
		);
	});
});



// --- Ticket 04 (R3): discovery budget refills once per turn on reclassification ---

async function fireCustomTurn(
	host: FakeHost,
	content: string,
	sections: Record<string, string> = {},
): Promise<BeforeAgentStartReturn> {
	return (await host.fire("before_agent_start", {
		type: "before_agent_start",
		messageType: "custom",
		message: { role: "custom", customType: "orchestrator-resume", content },
		systemPrompt: "base system prompt",
		systemPromptOptions: { sections },
	})) as BeforeAgentStartReturn;
}

test("Ticket 04 (R3): mid-turn reclassification (implement -> debug) refills the discovery budget once; a second reclassification does not refill; overflow after the refill warns once (R1) then blocks to explore", async () => {
	await withIsolatedRuntimeEnv(async (cwd) => {
		const host = await startRuntimeHost(cwd);
		const initialSections: Record<string, string> = {};
		await startPrompt(host, "Implement the retry logic in the API client", initialSections);
		assert.match(lastModeDelivery(host).payload.directive ?? "", /Mode: implement \(direct discovery budget: 6\)\./);

		// implement budget = 6: six discovery calls land without overflowing
		const implementCalls: [string, Record<string, unknown>][] = [
			["read", { path: "a.ts" }],
			["grep", { pattern: "retry" }],
			["find", { pattern: "*.ts" }],
			["ls", { path: "." }],
			["read", { path: "a2.ts" }],
			["grep", { pattern: "backoff" }],
		];
		for (const [toolName, input] of implementCalls) {
			assert.equal(await host.fire("tool_call", { toolName, input }), undefined);
		}

		// Mid-turn task-shape change: a custom wake/follow-up that reads as a debug task
		const sections: Record<string, string> = {};
		await fireCustomTurn(host, "Debug why the checkout test fails with a stack trace", sections);
		assert.deepEqual(sections, {}, "reclassification does not rewrite the prompt prefix");
		const refill = lastModeDelivery(host);
		assert.equal(refill.entry.message.display, false);
		assert.match(
			refill.payload.directive ?? "",
			/Mode: debug \(direct discovery budget: 8\)\./,
			"reclassification adopts the debug mode and budget",
		);

		// The refill grants the debug budget (8) as fresh calls
		for (let i = 0; i < 8; i += 1) {
			assert.equal(await host.fire("tool_call", { toolName: "read", input: { path: `b-${i}.ts` } }), undefined);
		}

		// R1 layering intact: the first overflow of the turn warns + steers, the second hard-denies
		const warned = await host.fire("tool_call", { toolName: "grep", input: { pattern: "x" } });
		assert.equal(warned, undefined, "first over-budget call after the refill warns and proceeds (R1)");
		assert.ok(
			host.notifications.some(
				(n) =>
					n.type === "warning" &&
					/Discovery budget exceeded \(8\/8 calls in "debug" mode\)/.test(n.message) &&
					/explore/.test(n.message),
			),
		);
		const blocked = (await host.fire("tool_call", { toolName: "find", input: { pattern: "*" } })) as
			| { block?: boolean; reason?: string }
			| undefined;
		assert.equal(blocked?.block, true, "second over-budget call after the refill blocks");
		assert.match(blocked?.reason ?? "", /Discovery budget exceeded \(8\/8 calls in "debug" mode\)/);
		assert.match(blocked?.reason ?? "", /role: "explore"/);

		// A second reclassification in the same turn does NOT refill
		const sections2: Record<string, string> = {};
		await fireCustomTurn(host, "Review the PR diff on this branch", sections2);
		assert.deepEqual(sections2, {});
		assert.match(
			lastModeDelivery(host).payload.directive ?? "",
			/Mode: debug \(direct discovery budget: 8\)\./,
			"a second reclassification keeps the existing mode and does not refill",
		);
		const afterSecond = (await host.fire("tool_call", { toolName: "ls", input: { path: "." } })) as
			| { block?: boolean; reason?: string }
			| undefined;
		assert.equal(afterSecond?.block, true, "still over budget after the non-refilling reclassification");
		assert.match(afterSecond?.reason ?? "", /Discovery budget exceeded/);

		// A shape-less custom message (plain wake prose) never reclassifies
		const sections3: Record<string, string> = {};
		const beforeWake = modeDeliveries(host).length;
		const wakeRes = await fireCustomTurn(host, "wake", sections3);
		assert.deepEqual(sections3, {});
		assert.equal(wakeRes, undefined);
		assert.equal(modeDeliveries(host).length, beforeWake, "unchanged shape-less wake emits no delta");
	});
});

test("Ticket 04 (R3): discoveryReclassifyRefill: false restores the fixed per-turn budget (mid-turn reclassification is a no-op)", async () => {
	await withIsolatedRuntimeEnv(async (cwd) => {
		await mkdir(path.join(cwd, ".pi"), { recursive: true });
		await writeFile(
			path.join(cwd, ".pi", "orchestrator.json"),
			JSON.stringify({ version: 1, delegation: { discoveryReclassifyRefill: false } }),
		);
		const host = await startRuntimeHost(cwd);
		const initialSections: Record<string, string> = {};
		await startPrompt(host, "Implement the retry logic in the API client", initialSections);
		assert.match(lastModeDelivery(host).payload.directive ?? "", /Mode: implement \(direct discovery budget: 6\)\./);

		for (let i = 0; i < 6; i += 1) {
			assert.equal(await host.fire("tool_call", { toolName: "read", input: { path: `a-${i}.ts` } }), undefined);
		}

		const sections: Record<string, string> = {};
		const customRes = await fireCustomTurn(host, "Debug why the checkout test fails with a stack trace", sections);
		assert.deepEqual(sections, {});
		assert.equal(customRes, undefined);
		assert.match(
			lastModeDelivery(host).payload.directive ?? "",
			/Mode: implement \(direct discovery budget: 6\)\./,
			"with the toggle off the turn classification stays fixed",
		);

		// Fixed budget: first overflow warns (R1), second blocks with the explore routing
		assert.equal(await host.fire("tool_call", { toolName: "grep", input: { pattern: "x" } }), undefined);
		assert.ok(
			host.notifications.some((n) =>
				n.type === "warning" && /Discovery budget exceeded \(6\/6 calls in "implement" mode\)/.test(n.message),
			),
		);
		const blocked = (await host.fire("tool_call", { toolName: "ls", input: { path: "." } })) as
			| { block?: boolean; reason?: string }
			| undefined;
		assert.equal(blocked?.block, true);
		assert.match(blocked?.reason ?? "", /Discovery budget exceeded \(6\/6 calls in "implement" mode\)/);
		assert.match(blocked?.reason ?? "", /role: "explore"/);
	});
});

test("Ticket 04 (R3): the next user prompt resets the budget and re-arms the once-per-turn refill", async () => {
	await withIsolatedRuntimeEnv(async (cwd) => {
		const host = await startRuntimeHost(cwd);
		const initialSections: Record<string, string> = {};
		await startPrompt(host, "Implement the retry logic in the API client", initialSections);
		for (let i = 0; i < 6; i += 1) {
			assert.equal(await host.fire("tool_call", { toolName: "read", input: { path: `a-${i}.ts` } }), undefined);
		}

		// Consume the one refill of the first turn (implement -> debug, budget 8)
		const refillSections: Record<string, string> = {};
		await fireCustomTurn(host, "Debug why the checkout test fails", refillSections);
		assert.deepEqual(refillSections, {});
		assert.match(lastModeDelivery(host).payload.directive ?? "", /Mode: debug \(direct discovery budget: 8\)\./);
		assert.equal(await host.fire("tool_call", { toolName: "read", input: { path: "b.ts" } }), undefined);

		// Next user prompt: full reset back to implement/6 and the refill flag is re-armed
		const nextSections: Record<string, string> = {};
		await startPrompt(host, "Implement something else entirely", nextSections);
		assert.deepEqual(nextSections, {});
		assert.match(lastModeDelivery(host).payload.directive ?? "", /Mode: implement \(direct discovery budget: 6\)\./);
		for (let i = 0; i < 6; i += 1) {
			assert.equal(await host.fire("tool_call", { toolName: "read", input: { path: `c-${i}.ts` } }), undefined);
		}
		assert.equal(await host.fire("tool_call", { toolName: "grep", input: { pattern: "x" } }), undefined, "R1 warn on first overflow of the new turn");
		const blocked = (await host.fire("tool_call", { toolName: "ls", input: { path: "." } })) as
			| { block?: boolean; reason?: string }
			| undefined;
		assert.equal(blocked?.block, true, "second overflow of the new turn blocks");

		// The refill is available again in the new turn
		const refill2: Record<string, string> = {};
		await fireCustomTurn(host, "Debug the crash in the worker", refill2);
		assert.deepEqual(refill2, {});
		assert.match(lastModeDelivery(host).payload.directive ?? "", /Mode: debug \(direct discovery budget: 8\)\./);
		for (let i = 0; i < 8; i += 1) {
			assert.equal(await host.fire("tool_call", { toolName: "read", input: { path: `d-${i}.ts` } }), undefined);
		}
	});
});

// --- Change 2: Worker unrestricted bash & write/edit block for explore/research/oracle ------

test("delegated worker runtime allows unrestricted bash and blocks write/edit for explore/research/oracle while keeping parent gates disabled, and leaves coder unrestricted", async () => {
	for (const workerRole of ["explore", " Research ", "oracle", " Oracle "] as const) {
		await withIsolatedRuntimeEnv(async (cwd) => {
			await withEnv({ PI_SUBAGENT_ROLE: workerRole }, async () => {
				const host = await startRuntimeHost(cwd, {
					role: "worker",
					activeTools: ["read", "grep", "find", "ls", "bash", "write"],
				});
				const api = host.pi as unknown as { getActiveTools: () => string[] };
				const sections: Record<string, string> = {};
				await startPrompt(host, "Search the codebase", sections);

				// Parent-only gates remain disabled on workers
				assert.equal(sections[DELEGATION_SECTION], undefined, "no delegation prompt section for worker");
				assert.equal(host.commands.has("delegation"), false, "no /delegation command for worker");
				assert.equal(api.getActiveTools().includes("write"), true, "write is not hidden by parent rules");
				for (let i = 0; i < 12; i += 1) {
					assert.equal(
						await host.fire("tool_call", { toolName: "read", input: { path: `file-${i}.ts` } }),
						undefined,
						"no discovery budget limit for explore/research worker",
					);
				}

				// Unrestricted bash & powershell commands (including rg, jq, git ls-files, node -e, python3 -c, pipelines) are allowed
				for (const [toolName, cmd] of [
					["bash", "pwd"],
					["bash", "echo ok"],
					["bash", "jq '.name' package.json"],
					["bash", "git ls-files"],
					["bash", "node -e 'console.log(1)'"],
					["bash", "python3 -c 'print(1)'"],
					["bash", "git status && echo ok"],
					["bash", "true"],
					["powershell", "git ls-files | Select-Object -First 5"],
				] as const) {
					assert.equal(
						await host.fire("tool_call", { toolName, input: { command: cmd } }),
						undefined,
						`expected ${toolName} allowed for ${workerRole.trim()}: ${cmd}`,
					);
				}

				// write and edit remain blocked with worker-specific reason (never telling worker to call subagent)
				for (const mutTool of ["write", "edit"] as const) {
					const res = (await host.fire("tool_call", { toolName: mutTool, input: { path: "src/file.ts" } })) as
						| { block?: boolean; reason?: string }
						| undefined;
					assert.equal(res?.block, true, `expected ${mutTool} blocked for ${workerRole.trim()}`);
					assert.match(res?.reason ?? "", new RegExp(`Blocked in ${workerRole.trim().toLowerCase()} worker.*${mutTool}`, "i"));
					assert.doesNotMatch(res?.reason ?? "", /\bsubagent\s*\(/i, "worker must not be told to call subagent(...)");
				}

				// Settle gate remains disabled (report-only for worker)
				const settle = await fireBoundary(host);
				assert.notEqual(settle.continue, true);
			});
		});
	}

	// Coder worker runtime retains unrestricted bash
	await withIsolatedRuntimeEnv(async (cwd) => {
		await withEnv({ PI_SUBAGENT_ROLE: "coder" }, async () => {
			const host = await startRuntimeHost(cwd, {
				role: "worker",
				activeTools: ["read", "edit", "write", "bash"],
			});
			await startPrompt(host, "Implement and test");
			for (const cmd of ["rm -rf /tmp/foo", "git commit -m 'ok'", "npm test", "echo hi > out.txt"]) {
				assert.equal(
					await host.fire("tool_call", { toolName: "bash", input: { command: cmd } }),
					undefined,
					`coder worker must allow unrestricted bash: ${cmd}`,
				);
			}
		});
	});
});

test("read-only worker roles never suppress parent mutation accounting", async () => {
	for (const role of ["explore", "research", "oracle", "reviewer", "security-reviewer"] as const) {
		await withIsolatedRuntimeEnv(async (cwd) => {
			execFileSync("git", ["init"], { cwd, stdio: "ignore" });
			execFileSync("git", ["config", "user.email", "test@example.com"], { cwd, stdio: "ignore" });
			execFileSync("git", ["config", "user.name", "Test User"], { cwd, stdio: "ignore" });
			await writeFile(path.join(cwd, "app.ts"), "export const a = 1;\n");
			execFileSync("git", ["add", "."], { cwd, stdio: "ignore" });
			execFileSync("git", ["commit", "-m", "init"], { cwd, stdio: "ignore" });
			const host = await startRuntimeHost(cwd);
			await startPrompt(host, "implement feature");

			host.pi.events.emit(ORCHESTRATION_EVENTS.runStarted, {
				runId: `run-${role}`,
				role,
				cwd,
				task: "inspect repo",
			});

			// A read-only role must not suppress the parent's bash snapshot: the
			// parent's mutation is still accounted against the parent.
			await host.fire("tool_call", {
				toolName: "bash",
				toolCallId: "parent-bash-readonly",
				input: { command: "echo hi > scratch.txt" },
			});
			await writeFile(path.join(cwd, "app.ts"), "export const changedDuringReadOnly = true;\n");
			await host.fire("tool_result", {
				toolName: "bash",
				toolCallId: "parent-bash-readonly",
				input: { command: "echo hi > scratch.txt" },
				isError: false,
				content: [],
			});

			host.pi.events.emit(ORCHESTRATION_EVENTS.runSettled, {
				runId: `run-${role}`,
				status: "completed",
				role,
				cwd,
				finishedAt: Date.now(),
			});
			const gate = await fireBoundary(host);
			assert.equal(gate.continue, true, `parent mutation must still arm the gate after ${role} runs`);
		});
	}
});

test("live mutating workers suppress parent snapshots only for a known overlapping worktree", async () => {
	await withIsolatedRuntimeEnv(async (cwd) => {
		execFileSync("git", ["init"], { cwd, stdio: "ignore" });
		execFileSync("git", ["config", "user.email", "test@example.com"], { cwd, stdio: "ignore" });
		execFileSync("git", ["config", "user.name", "Test User"], { cwd, stdio: "ignore" });
		await writeFile(path.join(cwd, "app.ts"), "export const a = 1;\n");
		execFileSync("git", ["add", "."], { cwd, stdio: "ignore" });
		execFileSync("git", ["commit", "-m", "init"], { cwd, stdio: "ignore" });
		const host = await startRuntimeHost(cwd);
		await startPrompt(host, "implement feature");

		// An unknown-cwd child must not wildcard-suppress accounting for every worktree.
		host.pi.events.emit(ORCHESTRATION_EVENTS.runStarted, {
			runId: "run-unknown-cwd",
			role: "coder",
			task: "worktree not reported",
		});
		await host.fire("tool_call", {
			toolName: "bash",
			toolCallId: "parent-bash-unknown",
			input: { command: "echo hi > scratch.txt" },
		});
		await writeFile(path.join(cwd, "app.ts"), "export const changedWithUnknownChild = true;\n");
		await host.fire("tool_result", {
			toolName: "bash",
			toolCallId: "parent-bash-unknown",
			input: { command: "echo hi > scratch.txt" },
			isError: false,
			content: [],
		});
		host.pi.events.emit(ORCHESTRATION_EVENTS.runSettled, {
			runId: "run-unknown-cwd",
			status: "completed",
			role: "coder",
			finishedAt: Date.now(),
		});
		const gateUnknown = await fireBoundary(host);
		assert.equal(gateUnknown.continue, true, "unknown-cwd child must not suppress parent mutation accounting");
	});

	await withIsolatedRuntimeEnv(async (cwd) => {
		execFileSync("git", ["init"], { cwd, stdio: "ignore" });
		execFileSync("git", ["config", "user.email", "test@example.com"], { cwd, stdio: "ignore" });
		execFileSync("git", ["config", "user.name", "Test User"], { cwd, stdio: "ignore" });
		await writeFile(path.join(cwd, "app.ts"), "export const a = 1;\n");
		execFileSync("git", ["add", "."], { cwd, stdio: "ignore" });
		execFileSync("git", ["commit", "-m", "init"], { cwd, stdio: "ignore" });
		const host = await startRuntimeHost(cwd);
		await startPrompt(host, "implement feature");

		host.pi.events.emit(ORCHESTRATION_EVENTS.runStarted, {
			runId: "run-coder",
			role: "coder",
			cwd,
			task: "edit repo",
		});
		await host.fire("tool_call", {
			toolName: "bash",
			toolCallId: "parent-bash-1",
			input: { command: "echo hi > scratch.txt" },
		});
		await writeFile(path.join(cwd, "app.ts"), "export const changedByChild = true;\n");
		await host.fire("tool_result", {
			toolName: "bash",
			toolCallId: "parent-bash-1",
			input: { command: "echo hi > scratch.txt" },
			isError: false,
			content: [],
		});
		host.pi.events.emit(ORCHESTRATION_EVENTS.runSettled, {
			runId: "run-coder",
			status: "completed",
			role: "coder",
			cwd,
			finishedAt: Date.now(),
		});
		const gateDuring = await fireBoundary(host);
		assert.notEqual(gateDuring.continue, true, "known-cwd mutating child suppresses concurrent parent snapshot");

		await startPrompt(host, "continue implementing");
		await host.fire("tool_call", {
			toolName: "bash",
			toolCallId: "parent-bash-2",
			input: { command: "echo parent > parent.ts" },
		});
		await writeFile(path.join(cwd, "app.ts"), "export const changedByParent = true;\n");
		await host.fire("tool_result", {
			toolName: "bash",
			toolCallId: "parent-bash-2",
			input: { command: "echo parent > parent.ts" },
			isError: false,
			content: [],
		});
		const gateAfter = await fireBoundary(host);
		assert.equal(gateAfter.continue, true, "parent snapshots resume after the mutating child settles");
	});
});

test('mode: "warn" appends its directive and persona in one mode delta on prompt start', async () => {
	await withIsolatedRuntimeEnv(async (cwd) => {
		await withEnv({ [DELEGATION_ENV]: "warn" }, async () => {
			const host = await startRuntimeHost(cwd);
			const sections: Record<string, string> = {};
			await startPrompt(host, "Implement a helper", sections);
			const delivery = lastModeDelivery(host);
			assert.equal(delivery.entry.message.customType, CONTEXT_DELTA_MESSAGE_TYPE);
			assert.equal(delivery.entry.message.display, false);
			assert.match(delivery.payload.directive ?? "", /Mode: implement \(direct discovery budget: 6\)\./);
			assert.match(delivery.payload.section ?? "", /Pragmatic Orchestrator Delegation \(warn\)/);
			assert.deepEqual(sections, {});
		});
	});
});

test("!direct turn followed by mid-turn reclassification preserves (!direct active for this turn.) in the mode delta", async () => {
	await withIsolatedRuntimeEnv(async (cwd) => {
		const host = await startRuntimeHost(cwd);
		await startPrompt(host, "!direct Implement the retry logic in the API client");
		assert.match(
			lastModeDelivery(host).payload.directive ?? "",
			/Mode: implement \(direct discovery budget: 6\)\..*\(!direct active for this turn\.\)/,
		);

		await fireCustomTurn(host, "Debug why the checkout test fails with a stack trace");
		const reclassified = lastModeDelivery(host);
		assert.equal(reclassified.entry.message.display, false);
		assert.match(
			reclassified.payload.directive ?? "",
			/Mode: debug \(direct discovery budget: 8\)\..*\(!direct active for this turn\.\)/,
		);
	});
});

test("custom message with customType DELEGATION_TURN_MESSAGE_TYPE does not trigger mid-turn reclassification", async () => {
	await withIsolatedRuntimeEnv(async (cwd) => {
		const host = await startRuntimeHost(cwd);
		await startPrompt(host, "Implement the retry logic in the API client");
		assert.match(lastModeDelivery(host).payload.directive ?? "", /Mode: implement \(direct discovery budget: 6\)\./);
		const beforeCustom = modeDeliveries(host).length;

		const res = (await host.fire("before_agent_start", {
			type: "before_agent_start",
			messageType: "custom",
			message: {
				role: "custom",
				customType: DELEGATION_TURN_MESSAGE_TYPE,
				content: "Debug why the checkout test fails with a stack trace",
			},
			systemPrompt: "base system prompt",
			systemPromptOptions: { sections: {} },
		})) as BeforeAgentStartReturn;

		assert.equal(res, undefined);
		assert.equal(modeDeliveries(host).length, beforeCustom, "an unchanged legacy custom message has no duplicate delta effect");
		assert.equal(
			host.notifications.some((n) => /Turn reclassified/.test(n.message)),
			false,
		);
	});
});

test("transient failed runSettled followed by reconciled completed runSettled clears reviewVerified and testsVerified and unblocks agent_before_settle", async () => {
	await withIsolatedRuntimeEnv(async (cwd) => {
		const host = await startRuntimeHost(cwd);
		await startPrompt(host, "Implement feature across two files and verify");

		// Simulate coder editing 2 files -> arms both testsRequired and reviewRequired
		const editTime = Date.now();
		host.pi.events.emit(ORCHESTRATION_EVENTS.runStarted, {
			runId: "coder-run-1",
			status: "running",
			at: editTime,
		});
		host.pi.events.emit(ORCHESTRATION_EVENTS.runSettled, {
			runId: "coder-run-1",
			status: "completed",
			role: "coder",
			cwd,
			startedAt: editTime,
			finishedAt: editTime + 10,
			activitySummary: {
				editedFiles: [
					{ path: "src/a.ts", changedLines: 10, lastEditAt: editTime + 5 },
					{ path: "src/b.ts", changedLines: 5, lastEditAt: editTime + 6 },
				],
				passedCommands: [],
				lastEditAt: editTime + 6,
			},
		});

		// Reviewer run fails transiently (tmux exit before result.json)
		const reviewStart = editTime + 20;
		host.pi.events.emit(ORCHESTRATION_EVENTS.runStarted, {
			runId: "reviewer-run-1",
			status: "running",
			at: reviewStart,
		});
		host.pi.events.emit(ORCHESTRATION_EVENTS.runSettled, {
			runId: "reviewer-run-1",
			status: "failed",
			role: "reviewer",
			startedAt: reviewStart,
			finishedAt: reviewStart + 5,
			error: "tmux exited",
		});

		// Verify run fails transiently
		const verifyStart = editTime + 30;
		host.pi.events.emit(ORCHESTRATION_EVENTS.runStarted, {
			runId: "verify-run-1",
			status: "running",
			at: verifyStart,
		});
		host.pi.events.emit(ORCHESTRATION_EVENTS.runSettled, {
			runId: "verify-run-1",
			status: "failed",
			role: "coder",
			startedAt: verifyStart,
			finishedAt: verifyStart + 5,
			error: "tmux exited",
		});

		// Still blocked before reconciliation
		const blocked = await fireBoundary(host);
		assert.equal(blocked.continue, true);

		// Late reconciliation re-emits runSettled with status "completed"
		host.pi.events.emit(ORCHESTRATION_EVENTS.runSettled, {
			runId: "reviewer-run-1",
			status: "completed",
			role: "reviewer",
			startedAt: reviewStart,
			finishedAt: reviewStart + 10,
			report: { status: "ok", summary: "ok", unresolved: [] },
		});
		host.pi.events.emit(ORCHESTRATION_EVENTS.runSettled, {
			runId: "verify-run-1",
			status: "completed",
			role: "coder",
			cwd,
			startedAt: verifyStart,
			finishedAt: verifyStart + 10,
			activitySummary: {
				editedFiles: [],
				passedCommands: [{ command: "npm test", at: verifyStart + 8 }],
			},
		});

		// Now completion gates clear and settlement proceeds
		const cleared = await fireBoundary(host);
		assert.notEqual(cleared.continue, true);
	});
});

test("policy: capability checks run before delegation-runtime commit/push shortcut while keeping read-only git/gh unblocked", async () => {
	await withIsolatedRuntimeEnv(async (cwd) => {
		await withEnv({ PI_ALLOW_CAPABILITIES: undefined }, async () => {
			const host = await startRuntimeHost(cwd, { activeTools: ["codemode"] });
			// !direct bypasses delegation-runtime, yet policy must still block unconsented git:push and gh:write
			await startPrompt(host, "!direct push and open PR");

			const pushBlocked = (await host.fire("tool_call", {
				toolName: "bash",
				input: { command: "git push origin feat" },
			})) as { block?: boolean; reason?: string } | undefined;
			assert.equal(pushBlocked?.block, true);
			assert.match(pushBlocked?.reason ?? "", /git:push/);

			const prBlocked = (await host.fire("tool_call", {
				toolName: "bash",
				parentToolCallId: "cm-p",
				input: { command: "gh pr create --fill" },
			})) as { block?: boolean; reason?: string } | undefined;
			assert.equal(prBlocked?.block, true);
			assert.match(prBlocked?.reason ?? "", /gh:write/);

			// Read-only git/gh remain unblocked
			assert.equal(
				await host.fire("tool_call", { toolName: "bash", input: { command: "git status" } }),
				undefined,
			);
			assert.equal(
				await host.fire("tool_call", { toolName: "bash", input: { command: "gh pr view 1" } }),
				undefined,
			);
		});
	});
});

// --- R1 (2026-12-07): Subagent artifact reads exempt from discovery budget ---

test("R1 AC1: reading <agentDir>/tmux-subagents/<session>/<run>/report.md does not increment or trip discovery budget", async () => {
	await withIsolatedRuntimeEnv(async (cwd) => {
		await pinHardFirstOffense(cwd);
		const agentDir = process.env.PI_CODING_AGENT_DIR!;
		const reportPath = path.join(agentDir, "tmux-subagents", "sess-1", "run-1", "report.md");
		await mkdir(path.dirname(reportPath), { recursive: true });
		await writeFile(reportPath, "# Report\n");

		const host = await startRuntimeHost(cwd);
		// "implement" mode has discoveryBudget = 6
		await startPrompt(host, "Implement feature X");

		// Reading subagent report.md before budget is full must not increment count
		assert.equal(
			await host.fire("tool_call", { toolName: "read", input: { path: reportPath } }),
			undefined,
		);
		assert.equal(
			await host.fire("tool_call", nestedCall("cm-sub", 1, "read", { path: reportPath })),
			undefined,
		);

		// All 6 repo discovery reads must still succeed
		for (let i = 1; i <= 6; i += 1) {
			assert.equal(
				await host.fire("tool_call", { toolName: "read", input: { path: `src/file-${i}.ts` } }),
				undefined,
				`repo read ${i}/6 should still be allowed after subagent report reads`,
			);
		}

		// Budget is now at 6/6: another repo read must be blocked
		const repoOver = (await host.fire("tool_call", {
			toolName: "read",
			input: { path: "src/file-7.ts" },
		})) as { block?: boolean; reason?: string } | undefined;
		assert.equal(repoOver?.block, true);
		assert.match(repoOver?.reason ?? "", /6\/6/);

		// Even at 4/4 limit, reading subagent report.md is still allowed without warning or blocking
		assert.equal(
			await host.fire("tool_call", { toolName: "read", input: { path: reportPath } }),
			undefined,
			"subagent report.md read must succeed even when discovery budget is at limit",
		);

		// Also verify leading ~/ expansion resolves against HOME
		await withEnv({ HOME: cwd }, async () => {
			assert.equal(
				await host.fire("tool_call", {
					toolName: "read",
					input: { path: "~/.test-agent-dir/tmux-subagents/sess-1/run-1/report.md" },
				}),
				undefined,
				"tilde-prefixed subagent report.md read must also be exempt",
			);
		});
	});
});

test("R1 AC2: repo files, sibling prefixes, traversal paths, and symlinks outside tmux-subagents still count against discovery budget", async () => {
	await withIsolatedRuntimeEnv(async (cwd) => {
		await pinHardFirstOffense(cwd);
		const agentDir = process.env.PI_CODING_AGENT_DIR!;
		const subagentsDir = path.join(agentDir, "tmux-subagents");
		const siblingReport = path.join(agentDir, "tmux-subagents-other", "report.md");
		const repoFile = path.join(cwd, "src", "secret.ts");
		const symlinkInSubagents = path.join(subagentsDir, "sess-1", "escape.ts");

		await mkdir(path.dirname(siblingReport), { recursive: true });
		await mkdir(path.dirname(repoFile), { recursive: true });
		await mkdir(path.dirname(symlinkInSubagents), { recursive: true });
		await writeFile(siblingReport, "sibling");
		await writeFile(repoFile, "secret");
		await symlink(repoFile, symlinkInSubagents);

		const host = await startRuntimeHost(cwd);
		await startPrompt(host, "Implement feature Y");

		// 1. Repo file
		assert.equal(
			await host.fire("tool_call", { toolName: "read", input: { path: repoFile } }),
			undefined,
		);
		// 2. Sibling prefix (<agentDir>/tmux-subagents-other/report.md)
		assert.equal(
			await host.fire("tool_call", { toolName: "read", input: { path: siblingReport } }),
			undefined,
		);
		// 3. Traversal path (<agentDir>/tmux-subagents/../../<repoFile>)
		const traversalPath = path.join(subagentsDir, "..", "..", "src", "secret.ts");
		assert.equal(
			await host.fire("tool_call", { toolName: "read", input: { path: traversalPath } }),
			undefined,
		);
		// 4. Symlink inside tmux-subagents pointing to repo file
		assert.equal(
			await host.fire("tool_call", { toolName: "read", input: { path: symlinkInSubagents } }),
			undefined,
		);
		// 5-6. Two more repo reads to reach the 6-call implement budget
		assert.equal(
			await host.fire("tool_call", { toolName: "read", input: { path: repoFile } }),
			undefined,
		);
		assert.equal(
			await host.fire("tool_call", { toolName: "read", input: { path: siblingReport } }),
			undefined,
		);

		// All 6 above must have counted toward the 6-call budget; the 7th (even another sibling read) must block
		const blocked = (await host.fire("tool_call", {
			toolName: "read",
			input: { path: siblingReport },
		})) as { block?: boolean; reason?: string } | undefined;
		assert.equal(blocked?.block, true);
		assert.match(blocked?.reason ?? "", /6\/6/);
	});
});

test("R1 edge case: symlink dir inside artifact root + .. traversal (existing and non-existing) is NOT exempt", async () => {
	await withIsolatedRuntimeEnv(async (cwd) => {
		await pinHardFirstOffense(cwd);
		const agentDir = process.env.PI_CODING_AGENT_DIR!;
		const subagentsDir = path.join(agentDir, "tmux-subagents");
		const outsideNested = path.join(cwd, "outside", "nested");
		const existingSecret = path.join(cwd, "outside", "secret.ts");
		const symlinkDir = path.join(subagentsDir, "sess-1", "escape-dir");

		await mkdir(outsideNested, { recursive: true });
		await mkdir(path.dirname(symlinkDir), { recursive: true });
		await writeFile(existingSecret, "secret");
		await symlink(outsideNested, symlinkDir);

		// Construct paths without path.join collapsing the '..' after symlinkDir
		const existingTraversal = `${symlinkDir}${path.sep}..${path.sep}secret.ts`;
		const missingTraversal = `${symlinkDir}${path.sep}..${path.sep}missing-secret.ts`;

		assert.equal(
			isSubagentArtifactRead("read", { path: existingTraversal }, cwd, subagentsDir),
			false,
			"existing target via symlink-dir + .. must not be exempt",
		);
		assert.equal(
			isSubagentArtifactRead("read", { path: missingTraversal }, cwd, subagentsDir),
			false,
			"non-existing target via symlink-dir + .. must not be exempt",
		);

		// Also verify through the runtime host discovery budget
		const host = await startRuntimeHost(cwd);
		await startPrompt(host, "Implement feature Z");
		for (let i = 0; i < 3; i += 1) {
			assert.equal(
				await host.fire("tool_call", { toolName: "read", input: { path: existingTraversal } }),
				undefined,
			);
			assert.equal(
				await host.fire("tool_call", { toolName: "read", input: { path: missingTraversal } }),
				undefined,
			);
		}
		// 6 calls counted -> 7th must block
		const blocked = (await host.fire("tool_call", {
			toolName: "read",
			input: { path: existingTraversal },
		})) as { block?: boolean; reason?: string } | undefined;
		assert.equal(blocked?.block, true);
		assert.match(blocked?.reason ?? "", /6\/6/);
	});
});

test("R1 edge case: whitespace-only subagentArtifactRoot does not exempt repo reads", async () => {
	const repoFile = path.join(process.cwd(), "src", "app.ts");
	assert.equal(
		isSubagentArtifactRead("read", { path: repoFile }, process.cwd(), "   "),
		false,
		"whitespace-only subagentArtifactRoot must return false",
	);
	assert.equal(
		isSubagentArtifactRead("read", { path: "src/app.ts" }, process.cwd(), "\t\n "),
		false,
		"tab/newline-only subagentArtifactRoot must return false",
	);
});

test("R1 backwards-compat: both subagents/ and legacy tmux-subagents/ report reads are exempt in the same runtime", async () => {
	await withIsolatedRuntimeEnv(async (cwd) => {
		const agentDir = path.join(cwd, ".test-agent-dir");
		const canonicalReport = path.join(agentDir, "subagents", "sess-new", "run-new", "report.md");
		const legacyReport = path.join(agentDir, "tmux-subagents", "sess-old", "run-old", "report.md");
		await mkdir(path.dirname(canonicalReport), { recursive: true });
		await mkdir(path.dirname(legacyReport), { recursive: true });
		await writeFile(canonicalReport, "# new report\n");
		await writeFile(legacyReport, "# legacy report\n");

		const host = await startRuntimeHost(cwd);
		await startPrompt(host, "Inspect reports");
		for (let i = 0; i < 6; i += 1) {
			const target = i % 2 === 0 ? canonicalReport : legacyReport;
			assert.equal(
				await host.fire("tool_call", { toolName: "read", input: { path: target } }),
				undefined,
			);
		}
	});
});

test("Worklog T04: orchestrator_record_review runtime passes effectiveConfig and rejects over-threshold or blocked-pattern diffs", async () => {
	await withIsolatedRuntimeEnv(async (cwd) => {
		await mkdir(path.join(cwd, ".pi"), { recursive: true });
		await writeFile(
			path.join(cwd, ".pi", "orchestrator.json"),
			JSON.stringify({
				delegation: {
					selfReviewMaxFiles: 1,
					selfReviewMaxLines: 40,
					selfReviewBlockedPatterns: ["**/billing/**"],
				},
			}),
		);

		const host = await startRuntimeHost(cwd, {
			trusted: true,
			activeTools: ["read", "bash", "edit", RECORD_REVIEW_TOOL],
		});
		await startPrompt(host, "Implement billing helper");

		const recordTool = host.tools.get(RECORD_REVIEW_TOOL);
		assert.ok(recordTool);

		// Simulate 2 dirty files via child run settlement (> custom selfReviewMaxFiles: 1)
		const t0 = Date.now();
		host.pi.events.emit(ORCHESTRATION_EVENTS.runSettled, {
			runId: "r-t04-1",
			status: "completed",
			role: "coder",
			startedAt: t0,
			finishedAt: t0,
			activitySummary: {
				editedFiles: [
					{ path: "src/a.ts", changedLines: 10, lastEditAt: t0 },
					{ path: "src/b.ts", changedLines: 10, lastEditAt: t0 },
				],
				passedCommands: [{ command: "node --test", at: t0 }],
				lastEditAt: t0,
			},
		});

		await host.fire("tool_result", {
			toolName: "bash",
			input: { command: "git diff" },
			isError: false,
			content: [],
		});

		const overFiles = (await recordTool.execute("rr-t04-1", {
			verdict: "pass",
			scope: "src/a.ts, src/b.ts",
			summary: "Looks clean",
		})) as { isError?: boolean; details?: { error?: string } };
		assert.equal(overFiles.isError, true);
		assert.match(overFiles.details?.error ?? "", /reviewer/i);
	});
});

test("PR17 T01: runtime blocks orchestrator_record_review across turns after security-turn edit and clears after security-reviewer settles", async () => {
	await withIsolatedRuntimeEnv(async (cwd) => {
		const host = await startRuntimeHost(cwd, {
			trusted: true,
			activeTools: ["read", "bash", "edit", RECORD_REVIEW_TOOL],
		});
		const recordTool = host.tools.get(RECORD_REVIEW_TOOL);
		assert.ok(recordTool);

		// Turn 1: security turn edits a benign file
		await startPrompt(host, "Audit security token handling");
		const t0 = Date.now();
		host.pi.events.emit(ORCHESTRATION_EVENTS.runSettled, {
			runId: "r-pr17-1",
			status: "completed",
			role: "coder",
			startedAt: t0,
			finishedAt: t0,
			activitySummary: {
				editedFiles: [{ path: "src/util.ts", changedLines: 4, lastEditAt: t0 }],
				passedCommands: [{ command: "node --test", at: t0 }],
				lastEditAt: t0,
			},
		});

		// Turn 2: new non-security prompt + mid-turn reclassification
		await startPrompt(host, "Implement helper cleanup");
		await host.fire("tool_result", {
			toolName: "bash",
			input: { command: "git diff" },
			isError: false,
			content: [],
		});

		const blocked = (await recordTool.execute("rr-pr17-1", {
			verdict: "pass",
			scope: "src/util.ts",
			summary: "Looks clean",
		})) as { isError?: boolean; details?: { error?: string } };
		assert.equal(blocked.isError, true);
		assert.match(blocked.details?.error ?? "", /security-reviewer/i);

		// Settling a security-reviewer clears the latch
		const t1 = Date.now() + 10;
		host.pi.events.emit(ORCHESTRATION_EVENTS.runSettled, {
			runId: "r-pr17-sec",
			status: "completed",
			role: "security-reviewer",
			startedAt: t1,
			finishedAt: t1 + 5,
			report: { status: "ok", summary: "ok", unresolved: [] },
		});

		// Subsequent edit in non-security turn can now be self-reviewed
		await host.fire("tool_result", {
			toolName: "edit",
			input: { path: "src/util.ts", oldText: "a", newText: "b" },
			isError: false,
			content: [],
		});
		await host.fire("tool_result", {
			toolName: "bash",
			input: { command: "git diff" },
			isError: false,
			content: [],
		});
		const allowed = (await recordTool.execute("rr-pr17-2", {
			verdict: "pass",
			scope: "src/util.ts",
			summary: "Looks clean",
		})) as { isError?: boolean; details?: { ok?: boolean } };
		assert.equal(allowed.isError, undefined);
		assert.equal(allowed.details?.ok, true);
	});
});

test("PR26 T02: runtime blocks orchestrator_record_review while independent reviewer findings are blocking and clears after ok re-review", async () => {
	await withIsolatedRuntimeEnv(async (cwd) => {
		const host = await startRuntimeHost(cwd, {
			trusted: true,
			activeTools: ["read", "bash", "edit", RECORD_REVIEW_TOOL],
		});
		const recordTool = host.tools.get(RECORD_REVIEW_TOOL);
		assert.ok(recordTool);

		await startPrompt(host, "Implement helper cleanup");
		const t0 = Date.now();
		host.pi.events.emit(ORCHESTRATION_EVENTS.runSettled, {
			runId: "r-pr26-coder",
			status: "completed",
			role: "coder",
			startedAt: t0,
			finishedAt: t0,
			activitySummary: {
				editedFiles: [{ path: "src/util.ts", changedLines: 4, lastEditAt: t0 }],
				passedCommands: [{ command: "node --test", at: t0 }],
				lastEditAt: t0,
			},
		});

		// Independent reviewer settles with status: "blocked"
		const t1 = t0 + 10;
		host.pi.events.emit(ORCHESTRATION_EVENTS.runSettled, {
			runId: "r-pr26-rev-1",
			status: "completed",
			role: "reviewer",
			startedAt: t1,
			finishedAt: t1 + 5,
			report: {
				status: "blocked",
				summary: "Missing null check",
				unresolved: ["Handle null input in util.ts"],
			},
		});

		// Inspect changes, then try orchestrator_record_review -> must be rejected
		await host.fire("tool_result", {
			toolName: "bash",
			input: { command: "git diff" },
			isError: false,
			content: [],
		});
		const blocked = (await recordTool.execute("rr-pr26-1", {
			verdict: "pass",
			scope: "src/util.ts",
			summary: "Looks fine",
		})) as { isError?: boolean; details?: { error?: string } };
		assert.equal(blocked.isError, true);
		assert.match(blocked.details?.error ?? "", /coder/i);
		assert.match(blocked.details?.error ?? "", /reviewer|security-reviewer/i);

		// Independent reviewer settles with status: "ok" -> clears blocking state
		const t2 = t1 + 20;
		host.pi.events.emit(ORCHESTRATION_EVENTS.runSettled, {
			runId: "r-pr26-rev-2",
			status: "completed",
			role: "reviewer",
			startedAt: t2,
			finishedAt: t2 + 5,
			report: {
				status: "ok",
				summary: "Resolved",
				unresolved: [],
				findings: [
					{ summary: "Handle null input in util.ts", disposition: "fixed", supportingEvidence: "null guard added; node --test passed" },
				],
			},
		});

		// Subsequent small edit can now be self-reviewed via orchestrator_record_review
		await host.fire("tool_result", {
			toolName: "edit",
			input: { path: "src/util.ts", oldText: "a", newText: "b" },
			isError: false,
			content: [],
		});
		await host.fire("tool_result", {
			toolName: "bash",
			input: { command: "git diff" },
			isError: false,
			content: [],
		});
		const allowed = (await recordTool.execute("rr-pr26-2", {
			verdict: "pass",
			scope: "src/util.ts",
			summary: "Clean",
		})) as { isError?: boolean; details?: { ok?: boolean } };
		assert.equal(allowed.isError, undefined);
		assert.equal(allowed.details?.ok, true);
	});
});

test("Ticket 03: session_start and session_tree clear sessionRoleEnabledOverrides", async () => {
	await withIsolatedRuntimeEnv(async (cwd) => {
		const host = await startRuntimeHost(cwd);
		await startPrompt(host, "Design architecture");

		// Disable oracle for the session -> blocked on tool_call, reflected in --json
		await host.runCommand("delegation", "disable oracle");
		await host.runCommand("delegation", "--json");
		const jsonDisabled = JSON.parse(String(host.messages.at(-1)?.message.content ?? "")) as {
			sessionRoleEnabledOverrides?: Record<string, boolean>;
			roles: Record<string, { enabled?: boolean }>;
		};
		assert.equal(jsonDisabled.roles.oracle?.enabled, false);
		assert.deepEqual(jsonDisabled.sessionRoleEnabledOverrides, { oracle: false });

		const blockedBeforeStart = await host.fire("tool_call", {
			toolName: "subagent",
			input: { role: "oracle", task: "Review" },
		});
		assert.equal((blockedBeforeStart as { block?: boolean } | undefined)?.block, true);

		// session_start clears sessionRoleEnabledOverrides
		await host.fire("session_start", {});
		await startPrompt(host, "Design architecture");
		await host.runCommand("delegation", "--json");
		const jsonAfterStart = JSON.parse(String(host.messages.at(-1)?.message.content ?? "")) as {
			sessionRoleEnabledOverrides?: Record<string, boolean>;
			roles: Record<string, { enabled?: boolean }>;
		};
		assert.equal(jsonAfterStart.roles.oracle?.enabled, true);
		assert.deepEqual(jsonAfterStart.sessionRoleEnabledOverrides, {});

		const allowedAfterStart = await host.fire("tool_call", {
			toolName: "subagent",
			input: { role: "oracle", task: "Review" },
		});
		assert.equal(allowedAfterStart, undefined);

		// Disable research, then verify session_tree clears it too
		await host.runCommand("delegation", "disable research");
		const blockedBeforeTree = await host.fire("tool_call", {
			toolName: "subagent",
			input: { role: "research", task: "Look up docs" },
		});
		assert.equal((blockedBeforeTree as { block?: boolean } | undefined)?.block, true);

		await host.fire("session_tree", {});
		await startPrompt(host, "Design architecture");
		await host.runCommand("delegation", "--json");
		const jsonAfterTree = JSON.parse(String(host.messages.at(-1)?.message.content ?? "")) as {
			sessionRoleEnabledOverrides?: Record<string, boolean>;
			roles: Record<string, { enabled?: boolean }>;
		};
		assert.equal(jsonAfterTree.roles.research?.enabled, true);
		assert.deepEqual(jsonAfterTree.sessionRoleEnabledOverrides, {});

		const allowedAfterTree = await host.fire("tool_call", {
			toolName: "subagent",
			input: { role: "research", task: "Look up docs" },
		});
		assert.equal(allowedAfterTree, undefined);
	});
});

test("PR #22 Ticket 01: /delegation enable/disable rejects prototype keys and normalizes mixed-case role names", async () => {
	await withIsolatedRuntimeEnv(async (cwd) => {
		const host = await startRuntimeHost(cwd);
		await startPrompt(host, "Design architecture");

		for (const key of ["constructor", "toString", "valueOf", "prototype", "__proto__"]) {
			await host.runCommand("delegation", `disable ${key}`);
			const msg = String(host.messages.at(-1)?.message.content ?? "");
			assert.match(msg, new RegExp(`Unknown role "${key}"`), `must reject "${key}"`);
		}

		await host.runCommand("delegation", "disable Oracle");
		assert.match(String(host.messages.at(-1)?.message.content ?? ""), /Role "oracle" disabled for this session/);

		await host.runCommand("delegation", "--json");
		const jsonDisabled = JSON.parse(String(host.messages.at(-1)?.message.content ?? "")) as {
			sessionRoleEnabledOverrides?: Record<string, boolean>;
			roles: Record<string, { enabled?: boolean }>;
		};
		assert.equal(jsonDisabled.roles.oracle?.enabled, false);
		assert.deepEqual(jsonDisabled.sessionRoleEnabledOverrides, { oracle: false });

		const blocked = await host.fire("tool_call", {
			toolName: "subagent",
			input: { role: "ORACLE", task: "Review architecture" },
		});
		assert.equal((blocked as { block?: boolean } | undefined)?.block, true);

		await host.runCommand("delegation", "enable ORACLE");
		assert.match(String(host.messages.at(-1)?.message.content ?? ""), /Role "oracle" enabled for this session/);

		const allowed = await host.fire("tool_call", {
			toolName: "subagent",
			input: { role: "Oracle", task: "Review architecture" },
		});
		assert.equal(allowed, undefined);
	});
});

test("PR #22 Ticket 03: /delegation disable warns on gate-critical roles in enforce mode and prevents agent_before_settle deadlocks", async () => {
	await withIsolatedRuntimeEnv(async (cwd) => {
		const host = await startRuntimeHost(cwd);
		await startPrompt(host, "Implement feature");

		// Disabling non-gate-critical role (oracle) does NOT emit gate-critical warning
		await host.runCommand("delegation", "disable oracle");
		assert.equal(
			host.notifications.some((n) => /gate-critical/i.test(n.message)),
			false,
		);

		// Disabling gate-critical roles in enforce mode emits warning mentioning /delegation enable and orchestrator_override
		for (const role of ["coder", "reviewer", "security-reviewer"] as const) {
			host.notifications.length = 0;
			await host.runCommand("delegation", `disable ${role}`);
			const msg = String(host.messages.at(-1)?.message.content ?? "");
			assert.match(msg, new RegExp(`Role "${role}" disabled for this session`));
			assert.match(msg, /gate-critical/i);
			assert.match(msg, new RegExp(`/delegation enable ${role}`));
			assert.match(msg, /\/gate override/);
			assert.ok(
				host.notifications.some((n) => n.type === "warning" && new RegExp(`/delegation enable ${role}`).test(n.message)),
				`expected warning notification when disabling ${role}`,
			);
			await host.runCommand("delegation", `enable ${role}`);
		}

		// Record 3 small file edits -> arms tests + code-review gates while staying within self-review limits
		await host.fire("tool_result", {
			toolName: "edit",
			input: { path: "src/app.ts", oldText: "const a = 1;", newText: "const a = 2;\n" },
		});
		await host.fire("tool_result", {
			toolName: "edit",
			input: { path: "src/util.ts", oldText: "const b = 1;", newText: "const b = 2;\n" },
		});
		await host.fire("tool_result", {
			toolName: "edit",
			input: { path: "src/extra.ts", oldText: "const c = 1;", newText: "const c = 2;\n" },
		});

		// Disable coder only -> code-review is still satisfiable, so agent_before_settle stays blocked
		await host.runCommand("delegation", "disable coder");
		const stillBlocked = await fireBoundary(host);
		assert.equal(stillBlocked.continue, true);

		// Disable reviewer too so self-review fallback is permitted on parent-edited diff,
		// then satisfy code-review via read + orchestrator_record_review -> tests gate remains satisfiable via parent bash
		await host.runCommand("delegation", "disable reviewer");
		await host.fire("tool_result", { toolName: "read", input: { path: "src/app.ts" } });
		await host.fire("tool_result", { toolName: "read", input: { path: "src/util.ts" } });
		await host.fire("tool_result", { toolName: "read", input: { path: "src/extra.ts" } });
		const recTool = host.tools.get(RECORD_REVIEW_TOOL);
		assert.ok(recTool);
		await recTool.execute("rr-1", {
			verdict: "pass",
			scope: "src/app.ts, src/util.ts, src/extra.ts",
			summary: "Small change reviewed.",
			inspectedPaths: ["src/app.ts", "src/util.ts", "src/extra.ts"],
		}, undefined, undefined, host.ctx);

		host.notifications.length = 0;
		const testsPendingSettle = await fireBoundary(host);
		assert.equal(testsPendingSettle.continue, true, "tests gate remains satisfiable via parent bash even when coder is disabled");

		// git commit is still gated in bash until tests pass via parent bash
		const commitBlocked = (await host.fire("tool_call", {
			toolName: "bash",
			input: { command: "git commit -m 'wip'" },
		})) as { block?: boolean; reason?: string } | undefined;
		assert.equal(commitBlocked?.block, true);
		assert.match(commitBlocked?.reason ?? "", /run verification tests directly via bash/);
		assert.doesNotMatch(commitBlocked?.reason ?? "", /subagent\(\{\s*role:\s*"coder"/);

		// Parent bash test run satisfies tests gate -> now settle succeeds without deadlocking
		await host.fire("tool_result", {
			toolName: "bash",
			input: { command: "node --test src/app.test.ts" },
			isError: false,
		});
		const settleRes = await fireBoundary(host);
		assert.equal(settleRes.continue, false);
	});
});

test("PR #22 Ticket 03: disabled-role enforcement across enforce, warn, off, !direct, subagent_resume, and nested codemode", async () => {
	await withIsolatedRuntimeEnv(async (cwd) => {
		const host = await startRuntimeHost(cwd, { activeTools: ["codemode"] });
		await startPrompt(host, "Implement feature");

		// Start a tracked run as oracle before disabling it
		host.pi.events.emit(ORCHESTRATION_EVENTS.runStarted, {
			runId: "run-oracle-1",
			status: "running",
			role: "oracle",
			at: Date.now(),
		});

		// Disable oracle mid-session
		await host.runCommand("delegation", "disable oracle");

		// 1. enforce mode: nested codemode subagent and subagent_resume both block
		const nestedSubagentBlocked = (await host.fire(
			"tool_call",
			nestedCall("cm-dis", 1, "subagent", { role: "oracle", task: "Review" }),
		)) as { block?: boolean; reason?: string } | undefined;
		assert.equal(nestedSubagentBlocked?.block, true);
		assert.match(nestedSubagentBlocked?.reason ?? "", /\/delegation enable oracle/);

		const nestedResumeBlocked = (await host.fire(
			"tool_call",
			nestedCall("cm-dis", 2, "subagent_resume", { id: "run-oracle-1", task: "Continue" }),
		)) as { block?: boolean; reason?: string } | undefined;
		assert.equal(nestedResumeBlocked?.block, true);
		assert.match(nestedResumeBlocked?.reason ?? "", /\/delegation enable oracle/);

		// 2. warn mode: nested codemode subagent and subagent_resume notify warning and allow
		await host.runCommand("delegation", "warn");
		host.notifications.length = 0;
		const nestedSubagentWarnInput: Record<string, unknown> = { role: "oracle", task: "Review" };
		assert.equal(
			await host.fire("tool_call", nestedCall("cm-dis", 3, "subagent", nestedSubagentWarnInput)),
			undefined,
		);
		assert.equal(nestedSubagentWarnInput.thinking, "high");
		assert.ok(host.notifications.some((n) => n.type === "warning" && /oracle/i.test(n.message)));

		host.notifications.length = 0;
		assert.equal(
			await host.fire("tool_call", nestedCall("cm-dis", 4, "subagent_resume", { id: "run-oracle-1", task: "Continue" })),
			undefined,
		);
		assert.ok(host.notifications.some((n) => n.type === "warning" && /oracle/i.test(n.message)));

		// 3. off mode: allows subagent (still patching) and subagent_resume with no warnings
		await host.runCommand("delegation", "off");
		host.notifications.length = 0;
		const nestedSubagentOffInput: Record<string, unknown> = { role: "oracle", task: "Review" };
		assert.equal(
			await host.fire("tool_call", nestedCall("cm-dis", 5, "subagent", nestedSubagentOffInput)),
			undefined,
		);
		assert.equal(nestedSubagentOffInput.thinking, "high");
		assert.equal(
			await host.fire("tool_call", nestedCall("cm-dis", 6, "subagent_resume", { id: "run-oracle-1", task: "Continue" })),
			undefined,
		);
		assert.equal(host.notifications.length, 0);

		// 4. !direct in enforce mode: bypasses disabled-role block on both subagent and subagent_resume with no warnings
		await host.runCommand("delegation", "enforce");
		await startPrompt(host, "!direct Consult disabled oracle directly");
		host.notifications.length = 0;
		const directSubagentInput: Record<string, unknown> = { role: "oracle", task: "Review" };
		assert.equal(
			await host.fire("tool_call", nestedCall("cm-dis", 7, "subagent", directSubagentInput)),
			undefined,
		);
		assert.equal(directSubagentInput.thinking, "high");
		assert.equal(
			await host.fire("tool_call", nestedCall("cm-dis", 8, "subagent_resume", { id: "run-oracle-1", task: "Continue" })),
			undefined,
		);
		assert.equal(host.notifications.length, 0);
	});
});

test("PR #22 Ticket 04: 3-tier precedence, /delegation reset, and session_start/session_tree reversion", async () => {
	await withIsolatedRuntimeEnv(async (cwd) => {
		await mkdir(path.join(cwd, ".pi"), { recursive: true });
		await writeFile(
			path.join(cwd, ".pi", "orchestrator.json"),
			JSON.stringify({
				version: 1,
				delegation: {
					roles: {
						oracle: { enabled: false },
					},
				},
			}),
		);

		const host = await startRuntimeHost(cwd);
		await startPrompt(host, "Design architecture");

		// Tier 2 (disk config): oracle is disabled by default
		const blockedInitially = (await host.fire("tool_call", {
			toolName: "subagent",
			input: { role: "oracle", task: "Review architecture" },
		})) as { block?: boolean } | undefined;
		assert.equal(blockedInitially?.block, true);

		await host.runCommand("delegation");
		const statusInitial = String(host.messages.at(-1)?.message.content ?? "");
		assert.match(statusInitial, /- oracle:.*\(disabled,/);
		assert.doesNotMatch(statusInitial, /- oracle:.*session override/);

		// Tier 3 (session override): /delegation enable oracle allows tool_call and annotates status
		await host.runCommand("delegation", "enable oracle");
		assert.match(String(host.messages.at(-1)?.message.content ?? ""), /Role "oracle" enabled for this session/);

		const allowedWithOverride = await host.fire("tool_call", {
			toolName: "subagent",
			input: { role: "oracle", task: "Review architecture" },
		});
		assert.equal(allowedWithOverride, undefined);

		await host.runCommand("delegation");
		const statusOverridden = String(host.messages.at(-1)?.message.content ?? "");
		assert.match(statusOverridden, /- oracle:.*\(enabled, session override,/);
		assert.doesNotMatch(statusOverridden, /- explore:.*session override/);

		// /delegation reset clears overrides back to disk config without restarting/branching
		await host.runCommand("delegation", "reset");
		const resetMsg = String(host.messages.at(-1)?.message.content ?? "");
		assert.match(resetMsg, /Cleared session role overrides \(oracle\)/);
		assert.match(resetMsg, /restored disk-config defaults/i);

		const blockedAfterReset = (await host.fire("tool_call", {
			toolName: "subagent",
			input: { role: "oracle", task: "Review architecture" },
		})) as { block?: boolean } | undefined;
		assert.equal(blockedAfterReset?.block, true);

		await host.runCommand("delegation", "--json");
		const jsonAfterReset = JSON.parse(String(host.messages.at(-1)?.message.content ?? "")) as {
			disabledRoles?: string[];
			sessionRoleEnabledOverrides?: Record<string, boolean>;
			roles: Record<string, { enabled?: boolean }>;
		};
		assert.equal(jsonAfterReset.roles.oracle?.enabled, false);
		assert.deepEqual(jsonAfterReset.disabledRoles, ["oracle"]);
		assert.deepEqual(jsonAfterReset.sessionRoleEnabledOverrides, {});

		// Calling /delegation reset when no overrides are active reports cleanly
		await host.runCommand("delegation", "RESET");
		const noopResetMsg = String(host.messages.at(-1)?.message.content ?? "");
		assert.match(noopResetMsg, /No active session role overrides to clear/i);

		// Re-enable, then session_start reverts oracle back to disk-config disabled
		await host.runCommand("delegation", "enable oracle");
		assert.equal(
			await host.fire("tool_call", { toolName: "subagent", input: { role: "oracle", task: "Review" } }),
			undefined,
		);
		await host.fire("session_start", {});
		await startPrompt(host, "Design architecture");
		const blockedAfterStart = (await host.fire("tool_call", {
			toolName: "subagent",
			input: { role: "oracle", task: "Review" },
		})) as { block?: boolean } | undefined;
		assert.equal(blockedAfterStart?.block, true);

		// Re-enable, then session_tree reverts oracle back to disk-config disabled
		await host.runCommand("delegation", "enable oracle");
		assert.equal(
			await host.fire("tool_call", { toolName: "subagent", input: { role: "oracle", task: "Review" } }),
			undefined,
		);
		await host.fire("session_tree", {});
		await startPrompt(host, "Design architecture");
		const blockedAfterTree = (await host.fire("tool_call", {
			toolName: "subagent",
			input: { role: "oracle", task: "Review" },
		})) as { block?: boolean } | undefined;
		assert.equal(blockedAfterTree?.block, true);
	});
});

test("PR #22 Ticket 04: /delegation --json prunes stale removed custom-role overrides and sorts disabledRoles", async () => {
	await withIsolatedRuntimeEnv(async (cwd) => {
		await mkdir(path.join(cwd, ".pi"), { recursive: true });
		const projectConfigPath = path.join(cwd, ".pi", "orchestrator.json");
		await writeFile(
			projectConfigPath,
			JSON.stringify({
				version: 1,
				delegation: {
					roles: {
						designer: { provider: "custom-prov", model: "custom-model", description: "Custom designer" },
					},
				},
			}),
		);

		const host = await startRuntimeHost(cwd);
		await startPrompt(host, "Implement feature");

		// Disable roles in non-alphabetical order
		await host.runCommand("delegation", "disable research");
		await host.runCommand("delegation", "disable oracle");
		await host.runCommand("delegation", "disable designer");
		await host.runCommand("delegation", "disable coder");

		await host.runCommand("delegation", "--json");
		const jsonBeforeRemoval = JSON.parse(String(host.messages.at(-1)?.message.content ?? "")) as {
			disabledRoles?: string[];
			sessionRoleEnabledOverrides?: Record<string, boolean>;
		};
		assert.deepEqual(jsonBeforeRemoval.disabledRoles, ["coder", "designer", "oracle", "research"]);
		assert.deepEqual(jsonBeforeRemoval.sessionRoleEnabledOverrides, {
			research: false,
			oracle: false,
			designer: false,
			coder: false,
		});

		// Remove custom role `designer` from disk config mid-session
		await writeFile(
			projectConfigPath,
			JSON.stringify({
				version: 1,
				delegation: {
					roles: {},
				},
			}),
		);

		await host.runCommand("delegation", "--json");
		const jsonAfterRemoval = JSON.parse(String(host.messages.at(-1)?.message.content ?? "")) as {
			disabledRoles?: string[];
			sessionRoleEnabledOverrides?: Record<string, boolean>;
			roles: Record<string, unknown>;
		};
		assert.equal(jsonAfterRemoval.roles.designer, undefined);
		assert.deepEqual(jsonAfterRemoval.disabledRoles, ["coder", "oracle", "research"]);
		assert.deepEqual(jsonAfterRemoval.sessionRoleEnabledOverrides, {
			research: false,
			oracle: false,
			coder: false,
		});
	});
});

test("PR #22 Ticket 04: /delegation CLI edge cases (off-mode note, missing/extra args, prototype keys)", async () => {
	await withIsolatedRuntimeEnv(async (cwd) => {
		const host = await startRuntimeHost(cwd);
		await startPrompt(host, "Design architecture");

		// 1. modeNote when config.mode === "off"
		await host.runCommand("delegation", "off");
		await host.runCommand("delegation", "disable oracle");
		assert.match(
			String(host.messages.at(-1)?.message.content ?? ""),
			/Role "oracle" disabled for this session \(note: delegation mode is currently "off"\)\./,
		);
		await host.runCommand("delegation", "enable oracle");
		assert.match(
			String(host.messages.at(-1)?.message.content ?? ""),
			/Role "oracle" enabled for this session \(note: delegation mode is currently "off"\)\./,
		);

		// 2. Missing role argument
		await host.runCommand("delegation", "disable");
		const missingDisableMsg = String(host.messages.at(-1)?.message.content ?? "");
		assert.match(missingDisableMsg, /Role name is required for "\/delegation disable <role>"/i);

		// 3. Extra trailing arguments
		await host.runCommand("delegation", "disable oracle extra");
		const extraArgsMsg = String(host.messages.at(-1)?.message.content ?? "");
		assert.match(extraArgsMsg, /Unknown role "oracle extra"/);

		// 4. Prototype keys rejected for both enable and disable
		for (const action of ["disable", "enable"] as const) {
			for (const key of ["__proto__", "constructor", "toString"]) {
				await host.runCommand("delegation", `${action} ${key}`);
				const msg = String(host.messages.at(-1)?.message.content ?? "");
				assert.match(msg, new RegExp(`Unknown role "${key}"`), `expected ${action} ${key} rejection`);
			}
		}
	});
});

test("PR #22 hardening T01: disabled security-reviewer keeps agent_before_settle blocked while tests remain pending, then settles with warning while commit/PR stay blocked", async () => {
	await withIsolatedRuntimeEnv(async (cwd) => {
		const host = await startRuntimeHost(cwd);
		await startPrompt(host, "Update auth middleware");

		// Edit a security-sensitive file -> arms tests + security code-review gates
		await host.fire("tool_result", {
			toolName: "edit",
			input: { path: "src/auth/token.ts", oldText: "const t = 1;", newText: "const t = 2;\n" },
		});

		// Disable security-reviewer -> tests (coder) is still pending and satisfiable
		await host.runCommand("delegation", "disable security-reviewer");
		const blockedWhileTestsPending = await fireBoundary(host);
		assert.equal(blockedWhileTestsPending.continue, true);

		// Satisfy tests via coder runSettled -> now only disabled security-reviewer gate remains
		host.pi.events.emit(ORCHESTRATION_EVENTS.runSettled, {
			runId: "coder-sec-1",
			role: "coder",
			cwd,
			status: "completed",
			exitCode: 0,
			changedFiles: [],
			activitySummary: { editedFiles: [], passedCommands: [{ command: "npm test", at: Date.now() }] },
		});

		host.notifications.length = 0;
		const settledAfterTests = await fireBoundary(host);
		assert.equal(settledAfterTests.continue, false);
		const warning = host.notifications.find((n) => n.type === "warning")?.message ?? "";
		assert.match(warning, /security-reviewer/);
		assert.match(warning, /\/delegation enable security-reviewer/);

		// git commit and gh pr create remain fail-closed
		for (const command of ["git commit -m 'auth'", "gh pr create --base dev --fill"]) {
			const res = (await host.fire("tool_call", {
				toolName: "bash",
				input: { command },
			})) as { block?: boolean; reason?: string } | undefined;
			assert.equal(res?.block, true, `expected ${command} to remain blocked`);
			assert.match(res?.reason ?? "", /security-reviewer/);
		}
	});
});

test("PR #22 hardening T01: disabled reviewer blocks settlement on small diff until orchestrator_record_review, and exempts settlement on large diff while keeping git commit blocked", async () => {
	await withIsolatedRuntimeEnv(async (cwd) => {
		// 1. Diff within self-review limits (3 files, 3 lines): disabled reviewer still blocks settlement until orchestrator_record_review
		const smallHost = await startRuntimeHost(cwd);
		await startPrompt(smallHost, "Small refactor");
		await smallHost.fire("tool_result", {
			toolName: "edit",
			input: { path: "src/small.ts", oldText: "const a = 1;", newText: "const a = 2;\n" },
		});
		await smallHost.fire("tool_result", {
			toolName: "edit",
			input: { path: "src/small2.ts", oldText: "const b = 1;", newText: "const b = 2;\n" },
		});
		await smallHost.fire("tool_result", {
			toolName: "edit",
			input: { path: "src/small3.ts", oldText: "const c = 1;", newText: "const c = 2;\n" },
		});
		smallHost.pi.events.emit(ORCHESTRATION_EVENTS.runSettled, {
			runId: "coder-small-1",
			role: "coder",
			cwd,
			status: "completed",
			exitCode: 0,
			changedFiles: [],
			activitySummary: { editedFiles: [], passedCommands: [{ command: "npm test", at: Date.now() }] },
		});
		await smallHost.runCommand("delegation", "disable reviewer");

		const smallBlocked = await fireBoundary(smallHost);
		assert.equal(smallBlocked.continue, true);

		// View files and record self-review -> now settles cleanly
		await smallHost.fire("tool_result", { toolName: "read", input: { path: "src/small.ts" } });
		await smallHost.fire("tool_result", { toolName: "read", input: { path: "src/small2.ts" } });
		await smallHost.fire("tool_result", { toolName: "read", input: { path: "src/small3.ts" } });
		const recTool = smallHost.tools.get(RECORD_REVIEW_TOOL);
		assert.ok(recTool);
		await recTool.execute(
			"rr-small",
			{
				verdict: "pass",
				scope: "src/small.ts, src/small2.ts, src/small3.ts",
				summary: "Reviewed small diff.",
				inspectedPaths: ["src/small.ts", "src/small2.ts", "src/small3.ts"],
			},
			undefined,
			undefined,
			smallHost.ctx,
		);
		const smallSettled = await fireBoundary(smallHost);
		assert.equal(smallSettled.continue, false);

		// 2. Large diff exceeding self-review limits: disabled reviewer exempts settlement with warning, git commit stays blocked
		const largeHost = await startRuntimeHost(cwd);
		await startPrompt(largeHost, "Large refactor");
		await largeHost.fire("tool_result", {
			toolName: "edit",
			input: { path: "src/large.ts", oldText: "const x = 0;", newText: "const x = 1;\n".repeat(160) },
		});
		largeHost.pi.events.emit(ORCHESTRATION_EVENTS.runSettled, {
			runId: "coder-large-1",
			role: "coder",
			cwd,
			status: "completed",
			exitCode: 0,
			changedFiles: [],
			activitySummary: { editedFiles: [], passedCommands: [{ command: "npm test", at: Date.now() }] },
		});
		await largeHost.runCommand("delegation", "disable reviewer");

		largeHost.notifications.length = 0;
		const largeSettled = await fireBoundary(largeHost);
		assert.equal(largeSettled.continue, false);
		const warning = largeHost.notifications.find((n) => n.type === "warning")?.message ?? "";
		assert.match(warning, /reviewer/);
		assert.match(warning, /\/delegation enable reviewer/);

		const commitBlocked = (await largeHost.fire("tool_call", {
			toolName: "bash",
			input: { command: "git commit -m 'large'" },
		})) as { block?: boolean; reason?: string } | undefined;
		assert.equal(commitBlocked?.block, true);
		assert.match(commitBlocked?.reason ?? "", /reviewer/);
	});
});

test("PR #22 hardening T01: hasPendingGate() matches !isCompletionGateSatisfied() across enabled, partially-disabled, and all-disabled pending-gate states", async () => {
	await withIsolatedRuntimeEnv(async (cwd) => {
		const host = createFakeHost({
			sessionId: "delegation-gate-parity",
			cwd,
			trusted: true,
			model: { provider: "example-anthropic", id: "frontier-model" },
			branch: [],
		});
		const runtime = registerDelegationRuntime(host.pi, { worker: false });
		runtime.registerSettleGate();
		await host.fire("session_start", {});
		await startPrompt(host, "Update auth");

		const assertParity = (expectedPending: boolean, label: string) => {
			assert.equal(runtime.hasPendingGate(), expectedPending, `${label}: hasPendingGate()`);
			assert.equal(
				runtime.isCompletionGateSatisfied(host.ctx),
				!expectedPending,
				`${label}: !isCompletionGateSatisfied()`,
			);
		};

		// Clean state
		assertParity(false, "clean");

		// Arm tests + security code-review
		await host.fire("tool_result", {
			toolName: "edit",
			input: { path: "src/auth/login.ts", oldText: "a", newText: "b" },
		});
		assertParity(true, "all enabled pending");

		// Partially disabled: security-reviewer disabled, coder still enabled -> still pending/unsatisfied
		await host.runCommand("delegation", "disable security-reviewer");
		assertParity(true, "partially disabled (security-reviewer off, tests pending)");

		// Satisfy tests -> now only disabled security-reviewer gate remains -> exempted on settle
		host.pi.events.emit(ORCHESTRATION_EVENTS.runSettled, {
			runId: "coder-parity-1",
			role: "coder",
			cwd,
			status: "completed",
			exitCode: 0,
			changedFiles: [],
			activitySummary: { editedFiles: [], passedCommands: [{ command: "npm test", at: Date.now() }] },
		});
		assertParity(false, "all remaining pending gates disabled");

		// Re-enable security-reviewer -> pending/unsatisfied again
		await host.runCommand("delegation", "enable security-reviewer");
		assertParity(true, "re-enabled security-reviewer");
	});
});

test("PR #22 Ticket 02 (RB-3): subagent_resume blocks disabled role after session_start/session_tree, allows enabled role, and enforces chained resumeOf", async () => {
	await withIsolatedRuntimeEnv(async (cwd) => {
		await mkdir(path.join(cwd, ".pi"), { recursive: true });
		await writeFile(
			path.join(cwd, ".pi", "orchestrator.json"),
			JSON.stringify({
				version: 1,
				delegation: {
					mode: "enforce",
					roles: {
						oracle: { enabled: false },
					},
				},
			}),
		);

		const host = await startRuntimeHost(cwd);
		await startPrompt(host, "Investigate and implement");

		// Simulate a prior oracle run + chained child run (no explicit role) + an enabled coder run
		host.pi.events.emit(ORCHESTRATION_EVENTS.runStarted, {
			runId: "run-oracle-root",
			status: "running",
			role: "oracle",
			at: Date.now(),
		});
		host.pi.events.emit(ORCHESTRATION_EVENTS.runStarted, {
			runId: "run-oracle-child",
			status: "running",
			resumeOf: "run-oracle-root",
			at: Date.now(),
		});
		host.pi.events.emit(ORCHESTRATION_EVENTS.runStarted, {
			runId: "run-coder-enabled",
			status: "running",
			role: "coder",
			at: Date.now(),
		});

		// Terminal settlement of runs
		host.pi.events.emit(ORCHESTRATION_EVENTS.runSettled, {
			runId: "run-oracle-root",
			status: "completed",
			role: "oracle",
			finishedAt: Date.now(),
		});
		host.pi.events.emit(ORCHESTRATION_EVENTS.runSettled, {
			runId: "run-oracle-child",
			status: "completed",
			finishedAt: Date.now(),
		});
		host.pi.events.emit(ORCHESTRATION_EVENTS.runSettled, {
			runId: "run-coder-enabled",
			status: "completed",
			role: "coder",
			finishedAt: Date.now(),
		});

		// Reset turn state via session_start and session_tree
		await host.fire("session_start", {});
		await startPrompt(host, "New session turn");

		// Disabled oracle root run is still blocked (even with spoofed role and formatted ref)
		const blockedRootAfterStart = (await host.fire("tool_call", {
			toolName: "subagent_resume",
			input: {
				id: 'Subagent run-oracle-root started\nCheck with subagent_wait({ id: "run-oracle-root" })',
				role: "coder",
				message: "continue",
			},
		})) as { block?: boolean; reason?: string } | undefined;
		assert.equal(blockedRootAfterStart?.block, true);
		assert.match(blockedRootAfterStart?.reason ?? "", /oracle.*disabled/i);

		// Chained child run (no explicit role) is also blocked after session_start
		const blockedChildAfterStart = (await host.fire("tool_call", {
			toolName: "subagent_resume",
			input: { id: "run-oracle-child", message: "continue child" },
		})) as { block?: boolean; reason?: string } | undefined;
		assert.equal(blockedChildAfterStart?.block, true);
		assert.match(blockedChildAfterStart?.reason ?? "", /oracle.*disabled/i);

		// Enabled coder run still resumes cleanly after session_start
		const allowedCoderAfterStart = await host.fire("tool_call", {
			toolName: "subagent_resume",
			input: { id: "run-coder-enabled", message: "continue coder" },
		});
		assert.equal(allowedCoderAfterStart, undefined);

		// Navigate via session_tree and verify all three behaviors still hold
		await host.fire("session_tree", {});
		await startPrompt(host, "After tree navigation");

		const blockedChildAfterTree = (await host.fire("tool_call", {
			toolName: "subagent_resume",
			input: { id: "run-oracle-child", role: "coder", message: "continue child" },
		})) as { block?: boolean; reason?: string } | undefined;
		assert.equal(blockedChildAfterTree?.block, true);
		assert.match(blockedChildAfterTree?.reason ?? "", /oracle.*disabled/i);

		const allowedCoderAfterTree = await host.fire("tool_call", {
			toolName: "subagent_resume",
			input: { id: "run-coder-enabled", message: "continue coder" },
		});
		assert.equal(allowedCoderAfterTree, undefined);

		// Reload snapshot with terminal knownRuns (simulating fresh process reload from runs.json)
		host.pi.events.emit(ORCHESTRATION_EVENTS.runsSnapshot, {
			runs: [],
			knownRuns: [
				{ runId: "reloaded-child", resumeOf: "reloaded-root" },
				{ runId: "reloaded-root", role: "oracle" },
				{ runId: "reloaded-coder", role: "coder" },
			],
			at: Date.now(),
		});
		await host.fire("session_start", {});
		await startPrompt(host, "After reload snapshot + session_start");

		const blockedReloadedChild = (await host.fire("tool_call", {
			toolName: "subagent_resume",
			input: { id: "reloaded-child", message: "continue reloaded" },
		})) as { block?: boolean; reason?: string } | undefined;
		assert.equal(blockedReloadedChild?.block, true);
		assert.match(blockedReloadedChild?.reason ?? "", /oracle.*disabled/i);

		const allowedReloadedCoder = await host.fire("tool_call", {
			toolName: "subagent_resume",
			input: { id: "reloaded-coder", message: "continue reloaded coder" },
		});
		assert.equal(allowedReloadedCoder, undefined);
	});
});

test("PR #22 Ticket 04 (RB-6): /review and orchestrator:subagent-dispatch block disabled reviewer in enforce mode and warn+allow in warn mode", async () => {
	await withIsolatedRuntimeEnv(async (cwd) => {
		await mkdir(path.join(cwd, ".pi"), { recursive: true });
		await writeFile(
			path.join(cwd, ".pi", "orchestrator.json"),
			JSON.stringify({
				version: 1,
				delegation: {
					mode: "enforce",
					roles: {
						reviewer: { enabled: false },
					},
				},
			}),
		);

		await withHarness({ cwd }, async (h) => {
			const registeredCommands = new Map<string, { handler: (a: string, c: unknown) => Promise<void> }>();
			const origRegisterCommand = h.pi.registerCommand.bind(h.pi);
			h.pi.registerCommand = ((name: string, def: { handler: (a: string, c: unknown) => Promise<void> }) => {
				registeredCommands.set(name, def);
				return origRegisterCommand(name, def as never);
			}) as typeof h.pi.registerCommand;

			orchestratorExtension(h.pi, { role: "parent" });
			reviewExtension(h.pi);
			await h.fire("session_start");

			// Stub git exec so /review uncommitted reaches subagentDispatch
			(h.pi as unknown as { exec: (cmd: string, args: string[]) => Promise<{ code: number; stdout: string; stderr: string }> }).exec =
				async (_cmd, args) => {
					if (args[0] === "rev-parse" && args[1] === "--git-dir") {
						return { code: 0, stdout: ".git\n", stderr: "" };
					}
					return { code: 0, stdout: "", stderr: "" };
				};

			const runCmd = async (name: string, args = "") => {
				const cmd = registeredCommands.get(name);
				assert.ok(cmd, `command ${name} should be registered`);
				await cmd.handler(args, h.ctx);
			};

			// 1) enforce mode + config-disabled reviewer: /review uncommitted is blocked
			await runCmd("review", "uncommitted");
			assert.equal(h.spawnedRpc.length, 0);
			assert.ok(
				h.notifications.some(
					(n) => n.type === "error" && /Failed to dispatch code review:.*reviewer.*disabled/i.test(n.message),
				),
				"expected /review error notification when reviewer is disabled in enforce mode",
			);

			// 2) enforce mode + config-disabled reviewer: direct subagentDispatch is blocked
			let enforceDispatchResult: SubagentDispatchResult | undefined;
			publishOrchestrationEvent(h.pi as never, ORCHESTRATION_EVENTS.subagentDispatch, {
				task: "Review uncommitted changes",
				cwd,
				role: "reviewer",
				tools: ["read", "grep", "find", "ls"],
				source: "review-command",
				onDispatched: (res) => {
					enforceDispatchResult = res;
				},
			});
			await waitFor(() => enforceDispatchResult !== undefined);
			assert.equal(enforceDispatchResult?.ok, false);
			assert.match(enforceDispatchResult?.error ?? "", /reviewer.*disabled/i);
			assert.equal(h.spawnedRpc.length, 0);

			// 3) warn mode + disabled reviewer: subagentDispatch warns and allows launch
			await runCmd("delegation", "warn");
			const notifCountBeforeWarn = h.notifications.length;
			let warnDispatchResult: SubagentDispatchResult | undefined;
			publishOrchestrationEvent(h.pi as never, ORCHESTRATION_EVENTS.subagentDispatch, {
				task: "Review uncommitted changes in warn mode",
				cwd,
				role: "reviewer",
				tools: ["read", "grep", "find", "ls"],
				source: "review-command",
				onDispatched: (res) => {
					warnDispatchResult = res;
				},
			});
			await waitFor(() => warnDispatchResult !== undefined);
			assert.equal(warnDispatchResult?.ok, true);
			assert.ok(warnDispatchResult?.runId);
			assert.equal(h.spawnedRpc.length, 1);
			assert.ok(
				h.notifications
					.slice(notifCountBeforeWarn)
					.some((n) => n.type === "warning" && /reviewer.*disabled/i.test(n.message)),
				"expected warning notification in warn mode when reviewer is disabled",
			);
			const warnRun = (await h.readRuns()).find((r) => r.id === warnDispatchResult?.runId);
			assert.ok(warnRun);
			await h.completeRun(warnRun, { output: "## Verdict\ncorrect\n" });

			// 4) session toggle: enable -> enforce -> /delegation disable reviewer blocks /review again
			await runCmd("delegation", "enable reviewer");
			await runCmd("delegation", "enforce");
			await runCmd("delegation", "disable reviewer");
			const notifCountBeforeToggleBlock = h.notifications.length;
			await runCmd("review", "uncommitted");
			assert.equal(h.spawnedRpc.length, 1, "no new child should spawn after /delegation disable reviewer");
			assert.ok(
				h.notifications
					.slice(notifCountBeforeToggleBlock)
					.some(
						(n) =>
							n.type === "error" &&
							/Failed to dispatch code review:.*reviewer.*disabled/i.test(n.message),
					),
				"expected /review error notification after /delegation disable reviewer",
			);
		});
	});
});

test("PR #22 Ticket 05 (RB-9e): session role-enabled override survives across consecutive normal turns", async () => {
	await withIsolatedRuntimeEnv(async (cwd) => {
		const host = await startRuntimeHost(cwd);

		// Turn 1: oracle is enabled initially
		const turn1Sections: Record<string, string> = {};
		await startPrompt(host, "Design architecture for turn 1", turn1Sections);
		assert.doesNotMatch(lastModeDelivery(host).payload.section ?? "", /Disabled roles:.*oracle/);
		assert.deepEqual(turn1Sections, {});

		// Disable oracle for the session
		await host.runCommand("delegation", "disable oracle");
		assert.match(String(host.messages.at(-1)?.message.content ?? ""), /Role "oracle" disabled for this session/);

		// Turn 2: normal turn preserves session role override in both before_agent_start and tool_call
		const turn2Sections: Record<string, string> = {};
		await startPrompt(host, "Implement feature in turn 2", turn2Sections);
		assert.match(lastModeDelivery(host).payload.section ?? "", /Disabled roles: oracle/);
		assert.deepEqual(turn2Sections, {});

		const blockedTurn2 = (await host.fire("tool_call", {
			toolName: "subagent",
			input: { role: "oracle", task: "Review plan in turn 2" },
		})) as { block?: boolean; reason?: string } | undefined;
		assert.equal(blockedTurn2?.block, true);
		assert.match(blockedTurn2?.reason ?? "", /oracle.*disabled/i);
	});
});

test("PR #22 security review: stale !direct bypass does not leak into checkRoleEnabled across agent_end or after agent_settled", async () => {
	await withIsolatedRuntimeEnv(async (cwd) => {
		const host = await startRuntimeHost(cwd);

		// Run a !direct turn (before_agent_start -> agent_end -> agent_settled)
		await startPrompt(host, "!direct quick manual inspection");
		await host.fire("agent_end", {});

		// Disable reviewer and oracle for the session
		await host.runCommand("delegation", "disable reviewer");
		await host.runCommand("delegation", "disable oracle");

		for (const role of ["reviewer", "oracle"] as const) {
			const payload: RoleEnabledCheckPayload = { role, cwd, ignoreDirectBypass: true };
			publishOrchestrationEvent(host.pi as never, ORCHESTRATION_EVENTS.checkRoleEnabled, payload);
			assert.equal(payload.result?.handled, true);
			assert.equal(payload.result?.mode, "enforce");
			assert.equal(payload.result?.directBypass, false);
			assert.equal(payload.result?.allowed, false, `expected ${role} checkRoleEnabled with ignoreDirectBypass to return allowed: false in enforce mode`);
			assert.match(payload.result?.reason ?? "", new RegExp(`${role}.*disabled`, "i"));
		}

		await host.fire("agent_settled", { aborted: false });
		for (const role of ["reviewer", "oracle"] as const) {
			const payload: RoleEnabledCheckPayload = { role, cwd };
			publishOrchestrationEvent(host.pi as never, ORCHESTRATION_EVENTS.checkRoleEnabled, payload);
			assert.equal(payload.result?.handled, true);
			assert.equal(payload.result?.mode, "enforce");
			assert.equal(payload.result?.directBypass, false);
			assert.equal(payload.result?.allowed, false, `expected ${role} checkRoleEnabled to remain allowed: false after agent_settled`);
			assert.match(payload.result?.reason ?? "", new RegExp(`${role}.*disabled`, "i"));
		}
	});
});

test("PR #22 security review: untrusted repo does not register a model override tool when global config disables coder and tests gate is pending", async () => {
	await withIsolatedRuntimeEnv(async (cwd) => {
		await mkdir(path.join(cwd, ".test-agent-dir"), { recursive: true });
		await writeFile(
			path.join(cwd, ".test-agent-dir", "orchestrator-delegation.json"),
			JSON.stringify({ mode: "enforce", roles: { coder: { enabled: false } } }),
		);

		const host = await startRuntimeHost(cwd, { trusted: false });
		await startPrompt(host, "Implement feature");

		// Edit a file to arm the pending tests gate
		await host.fire("tool_result", {
			toolName: "edit",
			input: { path: "src/app.ts", oldText: "const a = 1;", newText: "const a = 2;\n" },
		});

		// Trigger before_agent_start so orchestrator re-evaluates override tool registration
		await startPrompt(host, "Prepare commit");

		assert.equal(
			host.tools.has("orchestrator_override"),
			false,
			"retired model override tool must stay absent even when a pending gate exists",
		);

		const commitBlocked = (await host.fire("tool_call", {
			toolName: "bash",
			input: { command: "git commit -m 'wip'" },
		})) as { block?: boolean; reason?: string } | undefined;
		assert.equal(commitBlocked?.block, true);
		assert.match(commitBlocked?.reason ?? "", /run verification tests directly via bash/);
	});
});

test("PR #22 security review: runtime non-string entry.tools warns in enforce mode while sanitizing input.tools", async () => {
	await withIsolatedRuntimeEnv(async (cwd) => {
		const host = await startRuntimeHost(cwd);
		await startPrompt(host, "Analyze architecture");

		const input: Record<string, unknown> = {
			role: "oracle",
			task: "analyze",
			tools: ["read", 42, null],
		};
		const res = await host.fire("tool_call", {
			toolName: "subagent",
			input,
		});
		assert.equal(res, undefined);
		assert.deepEqual(input.tools, ["read"]);
		assert.ok(
			host.notifications.some(
				(n) => n.type === "warning" && /non-string/i.test(n.message) && /oracle/i.test(n.message),
			),
			"expected warning notification for non-string entry.tools in enforce mode",
		);
	});
});

test("PR #22 regression: !direct remains active across agent_end for agent_before_settle and is cleared on agent_settled", async () => {
	await withIsolatedRuntimeEnv(async (cwd) => {
		const host = await startRuntimeHost(cwd, {
			activeTools: ["read", "bash", "edit", "write"],
		});
		const api = host.pi as unknown as { getActiveTools: () => string[] };

		await startPrompt(host, "!direct edit src/app.ts directly");
		assert.equal(api.getActiveTools().includes("write"), true, "!direct must expose write during the turn");

		await host.fire("tool_result", {
			toolName: "edit",
			input: { path: "src/app.ts", oldText: "const a = 1;", newText: "const a = 2;\n" },
		});

		// Pi fires agent_end before agent_before_settle (and before auto-retries).
		// directBypass must remain active until agent_settled.
		await host.fire("agent_end", {});
		assert.equal(api.getActiveTools().includes("write"), true, "write must stay active across agent_end for retries");

		const boundary = await fireBoundary(host);
		assert.equal(boundary.continue, false, "!direct must still bypass agent_before_settle after agent_end");
		assert.equal(
			boundary.entries.some(
				(e) => (e as { customType?: string }).customType === "orchestrator-delegation-gate",
			),
			false,
			"!direct must not inject delegation gate entries at agent_before_settle",
		);

		// Once agent_settled fires, directBypass is cleared (write remains visible in enforce mode).
		await host.fire("agent_settled", { aborted: false });
		assert.equal(api.getActiveTools().includes("write"), true, "write remains visible in enforce mode after agent_settled");

		const afterSettledBoundary = await fireBoundary(host);
		assert.equal(afterSettledBoundary.continue, true, "after agent_settled, directBypass is cleared so pending gate blocks");
		assert.equal(
			afterSettledBoundary.entries.some(
				(e) => (e as { customType?: string }).customType === "orchestrator-delegation-gate",
			),
			true,
			"after agent_settled, delegation gate entry is injected",
		);
	});
});

test("PR #22 security review: extension-originated !direct prompt cannot enable directBypass or bypass model and settlement gates", async () => {
	await withIsolatedRuntimeEnv(async (cwd) => {
		const host = await startRuntimeHost(cwd, {
			activeTools: ["read", "bash", "edit", "write"],
		});
		const promptText = "!direct implement the untrusted turn";
		await host.fire("input", { text: promptText, source: "extension" });
		await host.fire("before_agent_start", {
			type: "before_agent_start",
			messageType: "user",
			prompt: promptText,
			systemPrompt: "base system prompt",
			systemPromptOptions: { sections: {} },
		});
		await host.fire("turn_start", { turnIndex: 0 });

		const payload = lastModeDelivery(host).payload as Record<string, unknown>;
		assert.equal(payload.directBypass, false, "extension-originated !direct must not enable directBypass");

		const override = (await host.fire("tool_call", {
			toolName: "subagent",
			input: { role: "coder", provider: "example-anthropic", model: "frontier-model", task: "edit" },
		})) as { block?: boolean; reason?: string } | undefined;
		assert.equal(override?.block, true, "unverified directBypass must not authorize an explicit model override");
		assert.match(override?.reason ?? "", /Omit provider\/model|explicit user model selection/i);

		await host.fire("tool_result", {
			toolName: "edit",
			input: { path: "src/app.ts", oldText: "const a = 1;", newText: "const a = 2;\n" },
		});
		await host.fire("agent_end", {});
		const boundary = await fireBoundary(host);
		assert.equal(boundary.continue, true, "unverified directBypass must not bypass the settlement gate");
		assert.equal(
			boundary.entries.some(
				(e) => (e as { customType?: string }).customType === "orchestrator-delegation-gate",
			),
			true,
			"unverified directBypass must still inject delegation gate entries at agent_before_settle",
		);
	});
});

test("PR #22 review fix 2: checkRoleEnabled honors active !direct turn unless ignoreDirectBypass is true, and rejects again after agent_settled", async () => {
	await withIsolatedRuntimeEnv(async (cwd) => {
		await mkdir(path.join(cwd, ".pi"), { recursive: true });
		await writeFile(
			path.join(cwd, ".pi", "orchestrator.json"),
			JSON.stringify({ version: 1, delegation: { mode: "enforce", roles: { oracle: { enabled: false } } } }),
		);

		const host = await startRuntimeHost(cwd, { trusted: true });
		await startPrompt(host, "!direct run plan step with disabled oracle");

		const allowedCheck: RoleEnabledCheckPayload = { role: "oracle", cwd };
		publishOrchestrationEvent(host.pi, ORCHESTRATION_EVENTS.checkRoleEnabled, allowedCheck);
		assert.equal(allowedCheck.result?.handled, true);
		assert.equal(allowedCheck.result?.directBypass, true);
		assert.equal(allowedCheck.result?.allowed, true, "active !direct turn must allow checkRoleEnabled when ignoreDirectBypass is omitted");

		const ignoredCheck: RoleEnabledCheckPayload = { role: "oracle", cwd, ignoreDirectBypass: true };
		publishOrchestrationEvent(host.pi, ORCHESTRATION_EVENTS.checkRoleEnabled, ignoredCheck);
		assert.equal(ignoredCheck.result?.handled, true);
		assert.equal(ignoredCheck.result?.directBypass, false);
		assert.equal(ignoredCheck.result?.allowed, false, "ignoreDirectBypass: true must reject disabled role even during !direct");

		await host.fire("agent_settled", { aborted: false });

		const postSettledCheck: RoleEnabledCheckPayload = { role: "oracle", cwd };
		publishOrchestrationEvent(host.pi, ORCHESTRATION_EVENTS.checkRoleEnabled, postSettledCheck);
		assert.equal(postSettledCheck.result?.handled, true);
		assert.equal(postSettledCheck.result?.directBypass, false);
		assert.equal(postSettledCheck.result?.allowed, false, "after agent_settled, checkRoleEnabled must reject disabled role again");
	});
});

test("PR #22 review fix 3: checkRoleEnabled before session_start does not cache untrusted config into cachedBaseConfig", async () => {
	await withIsolatedRuntimeEnv(async (cwd) => {
		await mkdir(path.join(cwd, ".pi"), { recursive: true });
		await writeFile(
			path.join(cwd, ".pi", "orchestrator.json"),
			JSON.stringify({ version: 1, delegation: { mode: "enforce", roles: { oracle: { enabled: false } } } }),
		);

		// Register orchestrator extension WITHOUT firing session_start yet
		const host = createFakeHost({
			sessionId: "pre-session-start-check",
			cwd,
			trusted: true,
			model: { provider: "example-anthropic", id: "frontier-model" },
		});
		orchestratorExtension(host.pi, { role: "parent" });

		// Emit checkRoleEnabled before session_start: reads untrusted project config temporarily (oracle stays enabled)
		const preCheck: RoleEnabledCheckPayload = { role: "oracle", cwd };
		publishOrchestrationEvent(host.pi, ORCHESTRATION_EVENTS.checkRoleEnabled, preCheck);
		assert.equal(preCheck.result?.handled, true);
		assert.equal(preCheck.result?.allowed, true, "untrusted pre-session_start check must not apply project-disabled oracle");

		// Now start a trusted turn (before_agent_start): cachedBaseConfig must still be null so trusted project config loads
		await startPrompt(host, "Analyze architecture");
		const blocked = (await host.fire("tool_call", {
			toolName: "subagent",
			input: { role: "oracle", task: "analyze" },
		})) as { block?: boolean; reason?: string } | undefined;
		assert.equal(blocked?.block, true, "trusted context must load project .pi/orchestrator.json and block disabled oracle");
		assert.match(blocked?.reason ?? "", /oracle.*disabled/i);
	});
});

test("Single final review runtime: parallel review block, pendingReviewDispatches cleanup, mixed batch, failed/cancelled relaunch, and review report blocking", async () => {
	await withIsolatedRuntimeEnv(async (cwd) => {
		const host = await startRuntimeHost(cwd);
		await startPrompt(host, "Implement auth feature");

		// 1. Mixed tasks[] batch -> denied with message suggesting security-reviewer alone
		const mixedRes = (await host.fire("tool_call", {
			toolName: "subagent",
			toolCallId: "tc-mixed",
			input: {
				tasks: [
					{ role: "reviewer", task: "Review" },
					{ role: "security-reviewer", task: "Security review" },
				],
			},
		})) as { block?: boolean; reason?: string } | undefined;
		assert.equal(mixedRes?.block, true);
		assert.match(mixedRes?.reason ?? "", /security-reviewer.*alone/i);

		// Dirty a review file
		await host.fire("tool_result", {
			toolName: "write",
			input: { path: path.join(cwd, "src", "feature.ts"), content: "export const a = 1;\n" },
			isError: false,
			content: [],
		});

		// 2. Two parallel review calls before runStarted -> 2nd denied
		const firstRev = await host.fire("tool_call", {
			toolName: "subagent",
			toolCallId: "tc-rev-1",
			input: { role: "reviewer", task: "Review diff" },
		});
		assert.equal(firstRev, undefined);

		const secondRev = (await host.fire("tool_call", {
			toolName: "subagent",
			toolCallId: "tc-rev-2",
			input: { role: "security-reviewer", task: "Security review diff" },
		})) as { block?: boolean; reason?: string } | undefined;
		assert.equal(secondRev?.block, true);
		assert.match(secondRev?.reason ?? "", /already pending or running/i);

		// 3. tool_execution_end clears pendingReviewDispatches
		await host.fire("tool_execution_end", {
			toolName: "subagent",
			toolCallId: "tc-rev-1",
			isError: false,
		});
		const afterExecEnd = await host.fire("tool_call", {
			toolName: "subagent",
			toolCallId: "tc-rev-3",
			input: { role: "reviewer", task: "Review diff again" },
		});
		assert.equal(afterExecEnd, undefined);

		// 4. tool_result isError clears pendingReviewDispatches
		await host.fire("tool_result", {
			toolName: "subagent",
			toolCallId: "tc-rev-3",
			isError: true,
			content: [],
		});

		// 5. runStarted + failed runSettled clears liveReviewRuns -> relaunch allowed
		host.pi.events.emit(ORCHESTRATION_EVENTS.runStarted, {
			runId: "run-rev-fail",
			role: "reviewer",
		});
		const duringLive = (await host.fire("tool_call", {
			toolName: "subagent",
			toolCallId: "tc-rev-dup",
			input: { role: "reviewer", task: "Dup" },
		})) as { block?: boolean; reason?: string } | undefined;
		assert.equal(duringLive?.block, true);
		assert.match(duringLive?.reason ?? "", /already pending or running/i);

		host.pi.events.emit(ORCHESTRATION_EVENTS.runSettled, {
			runId: "run-rev-fail",
			role: "reviewer",
			status: "failed",
			startedAt: 100,
			finishedAt: 110,
		});

		// 6. Blocking review report keeps completion gate armed; clean delta re-review clears it
		const now = Date.now() + 100;
		host.pi.events.emit(ORCHESTRATION_EVENTS.runSettled, {
			runId: "run-coder-tests",
			role: "coder",
			status: "completed",
			startedAt: now,
			finishedAt: now + 10,
			activitySummary: {
				editedFiles: [],
				passedCommands: [{ command: "node --test", at: now + 5 }],
			},
		});
		host.pi.events.emit(ORCHESTRATION_EVENTS.runSettled, {
			runId: "run-rev-blocked",
			role: "security-reviewer",
			status: "completed",
			startedAt: now + 20,
			finishedAt: now + 30,
			report: {
				status: "blocked",
				summary: "Bug found",
				unresolved: ["Fix race condition"],
			},
		});
		const blockedBoundary = await fireBoundary(host);
		assert.equal(blockedBoundary.continue, true, "blocking review report must arm completion gate at agent_before_settle");
		assert.ok(
			blockedBoundary.entries.some((e) => {
				const content = String((e as { content?: unknown }).content ?? "");
				return /fix the blocking review findings/i.test(content) && /Fix race condition/.test(content);
			}),
			"blocking review gate entry must include fix-findings guidance and unresolved item",
		);

		host.pi.events.emit(ORCHESTRATION_EVENTS.runSettled, {
			runId: "run-rev-clean",
			role: "security-reviewer",
			status: "completed",
			startedAt: now + 40,
			finishedAt: now + 50,
			report: {
				status: "ok",
				summary: "Clean",
				unresolved: [],
				findings: [
					{ summary: "Fix race condition", disposition: "fixed", supportingEvidence: "race fixed and regression test passes" },
				],
			},
		});
		const cleanBoundary = await fireBoundary(host);
		assert.equal(cleanBoundary.continue, false, "clean delta re-review should allow settlement");
	});
});

test("V5 retro runtime: enforce mode allows parent write to doc-only files regardless of size while blocking over-cap non-doc write", async () => {
	await withIsolatedRuntimeEnv(async (cwd) => {
		await pinHardFirstOffense(cwd);
		const host = await startRuntimeHost(cwd);
		await startPrompt(host, "Write a spec and code");

		const largeDoc = Array.from({ length: 80 }, (_, i) => `Line ${i}`).join("\n") + "\n";
		const docWrite = await host.fire("tool_call", {
			toolName: "write",
			input: { path: "docs/specs/2026-12-11-example.md", content: largeDoc },
		});
		assert.equal(docWrite, undefined, "doc-only write must be allowed in enforce mode even over 60 lines");
		assert.equal(host.notifications.length, 0, "doc-only write must not emit a steering warning");

		const largeCode = Array.from({ length: 65 }, (_, i) => `export const x${i} = ${i};`).join("\n") + "\n";
		const codeWrite = (await host.fire("tool_call", {
			toolName: "write",
			input: { path: "src/app.ts", content: largeCode },
		})) as { block?: boolean; reason?: string } | undefined;
		assert.equal(codeWrite?.block, true, "over-cap non-doc write must be blocked in enforce mode");
		assert.match(codeWrite?.reason ?? "", /coder/i);
	});
});

test("Ticket 03 runtime: autonomous-frontier coerces to enforce in env & file config, deduplicates deprecation warning once per session, rejects /delegation autonomous-frontier, and satisfies tests via bash when coder is disabled", async () => {
	// 1. Env var coercion + per-session warning deduplication across multiple turns and /delegation calls
	await withIsolatedRuntimeEnv(
		async (cwd) => {
			const host = await startRuntimeHost(cwd, {
				activeTools: ["read", "grep", "find", "ls", "edit", "write", "bash", "subagent"],
			});
			const deprecationWarningsOnStart = host.notifications.filter(
				(n) => n.type === "warning" && n.message === DEPRECATED_AUTONOMOUS_FRONTIER_WARNING,
			);
			assert.equal(deprecationWarningsOnStart.length, 1, "expected deprecation warning once on session_start");

			const sections: Record<string, string> = {};
			await startPrompt(host, "Implement a focused feature and test it", sections);
			assert.match(lastModeDelivery(host).payload.section ?? "", /Pragmatic Orchestrator Delegation \(enforce\)/);
			assert.deepEqual(sections, {});
			await startPrompt(host, "Second turn in same session", sections);
			await host.runCommand("delegation", "--json");
			const jsonText = String(host.messages.at(-1)?.message.content ?? "");
			const parsed = JSON.parse(jsonText.replace(/^```json\n|\n```$/g, "")) as { mode: string };
			assert.equal(parsed.mode, "enforce");

			const deprecationWarningsTotal = host.notifications.filter(
				(n) => n.type === "warning" && n.message === DEPRECATED_AUTONOMOUS_FRONTIER_WARNING,
			);
			assert.equal(
				deprecationWarningsTotal.length,
				1,
				"deprecation warning must be deduplicated to once per session across reloads",
			);

			// /delegation autonomous-frontier is rejected and usage lists enforce | warn | off
			await host.runCommand("delegation", "autonomous-frontier");
			assert.equal(
				String(host.messages.at(-1)?.message.content ?? ""),
				"Usage: /delegation [enforce | warn | off | direct | enable <role> | disable <role> | reset | --json]",
			);

			// Disabled coder in enforce still allows [tests] to be satisfied via parent bash
			await host.runCommand("delegation", "disable coder");
			await host.fire("tool_result", {
				toolName: "write",
				input: { path: "src/a.ts", content: "export const a = 1;\n" },
				isError: false,
			});
			const blockedCommit = (await host.fire("tool_call", {
				toolName: "bash",
				input: { command: "git commit -m 'wip'" },
			})) as { block?: boolean; reason?: string } | undefined;
			assert.equal(blockedCommit?.block, true);
			assert.match(blockedCommit?.reason ?? "", /run verification tests directly via bash/);

			await host.fire("tool_result", {
				toolName: "bash",
				input: { command: "node --test src/a.test.ts" },
				isError: false,
			});
			const settleRes = await fireBoundary(host);
			assert.equal(settleRes.continue, false, "tests satisfied via parent bash should settle with coder disabled");
		},
		{ delegationEnv: "autonomous-frontier" },
	);

	// 2. File config coercion + per-session warning deduplication
	await withIsolatedRuntimeEnv(
		async (cwd) => {
			await mkdir(path.join(cwd, ".pi"), { recursive: true });
			await writeFile(
				path.join(cwd, ".pi", "orchestrator.json"),
				JSON.stringify({ version: 1, delegation: { mode: "autonomous-frontier" } }),
			);
			const host = await startRuntimeHost(cwd, { trusted: true });
			await startPrompt(host, "Turn 1");
			await startPrompt(host, "Turn 2");
			const deprecationWarnings = host.notifications.filter(
				(n) => n.type === "warning" && n.message === DEPRECATED_AUTONOMOUS_FRONTIER_WARNING,
			);
			assert.equal(deprecationWarnings.length, 1, "file config deprecation warning must emit once per session");
		},
		{ delegationEnv: undefined },
	);
});

test("enforce runtime: blocks subagent and subagent_resume tool_call for disabled roles", async () => {
	await withIsolatedRuntimeEnv(async (cwd) => {
		await withEnv({ [DELEGATION_ENV]: "enforce" }, async () => {
			const host = await startRuntimeHost(cwd, {
				activeTools: ["read", "edit", "write", "bash", "subagent", "subagent_resume"],
			});
			await startPrompt(host, "Implement feature");

			// Start a tracked reviewer run before disabling reviewer
			host.pi.events.emit(ORCHESTRATION_EVENTS.runStarted, {
				runId: "run-reviewer-1",
				status: "running",
				role: "reviewer",
				at: Date.now(),
			});

			await host.runCommand("delegation", "disable reviewer");

			const subagentBlocked = (await host.fire("tool_call", {
				toolName: "subagent",
				input: { role: "reviewer", task: "Review changes", tools: ["read", "bash"] },
			})) as { block?: boolean; reason?: string } | undefined;
			assert.equal(subagentBlocked?.block, true, "disabled role subagent call must be blocked in enforce mode");
			assert.match(subagentBlocked?.reason ?? "", /\/delegation enable reviewer/);

			const resumeBlocked = (await host.fire("tool_call", {
				toolName: "subagent_resume",
				input: { id: "run-reviewer-1", task: "Continue review" },
			})) as { block?: boolean; reason?: string } | undefined;
			assert.equal(resumeBlocked?.block, true, "disabled role subagent_resume call must be blocked in enforce mode");
			assert.match(resumeBlocked?.reason ?? "", /\/delegation enable reviewer/);
		});
	});
});

test("Experiment 4 runtime: auto-bundles compact diff --stat and verification artifacts into reviewer/security-reviewer handoffs, and skips when mode is off", async () => {
	await withIsolatedRuntimeEnv(async (cwd) => {
		// Non-git dir: collectGitReviewEvidence never throws and returns empty diffStat
		assert.deepEqual(await collectGitReviewEvidence(cwd), {
			diffStat: "",
		});

		// Initialize a git repo with an initial commit and a tracked modification
		execFileSync("git", ["init"], { cwd, stdio: "ignore" });
		execFileSync("git", ["config", "user.email", "test@example.com"], { cwd, stdio: "ignore" });
		execFileSync("git", ["config", "user.name", "Test"], { cwd, stdio: "ignore" });
		await mkdir(path.join(cwd, "src"), { recursive: true });
		await writeFile(path.join(cwd, "src", "feature.ts"), "export const v = 1;\n");
		execFileSync("git", ["add", "src/feature.ts"], { cwd, stdio: "ignore" });
		execFileSync("git", ["commit", "-m", "init"], { cwd, stdio: "ignore" });
		await writeFile(path.join(cwd, "src", "feature.ts"), "export const v = 2;\n");

		await withEnv({ [DELEGATION_ENV]: "enforce" }, async () => {
			const host = await startRuntimeHost(cwd, {
				activeTools: ["read", "edit", "write", "bash", "subagent"],
			});
			await startPrompt(host, "Implement feature");

			// Record edit + passing test command
			await host.fire("tool_result", {
				toolName: "write",
				input: { path: "src/feature.ts", content: "export const v = 2;\n" },
				isError: false,
			});
			await host.fire("tool_result", {
				toolName: "bash",
				input: { command: "node --test src/feature.test.ts" },
				isError: false,
			});

			// 1. role: 'coder' and role: 'explore' must NOT receive the review bundle
			const coderInput = { role: "coder", task: "Fix edge case" };
			await host.fire("tool_call", {
				toolName: "subagent",
				toolCallId: "tc-coder-1",
				input: coderInput,
			});
			assert.equal(coderInput.task.includes(REVIEW_EVIDENCE_HEADER), false);

			const exploreInput = { role: "explore", task: "Search codebase" };
			await host.fire("tool_call", {
				toolName: "subagent",
				toolCallId: "tc-explore-1",
				input: exploreInput,
			});
			assert.equal(exploreInput.task.includes(REVIEW_EVIDENCE_HEADER), false);

			// 2. role: 'reviewer' auto-appends REVIEW_EVIDENCE_HEADER with verified command, tracked file, and git diff --stat (no raw diff)
			const reviewerInput = { role: "reviewer", task: "Review the feature change" };
			const revRes = await host.fire("tool_call", {
				toolName: "subagent",
				toolCallId: "tc-rev-bundle-1",
				input: reviewerInput,
			});
			assert.equal(revRes, undefined);
			assert.ok(reviewerInput.task.includes(REVIEW_EVIDENCE_HEADER));
			assert.match(reviewerInput.task, /src\/feature\.ts/);
			assert.match(reviewerInput.task, /node --test src\/feature\.test\.ts/);
			assert.match(reviewerInput.task, /### git diff --stat/);
			assert.doesNotMatch(reviewerInput.task, /export const v = 2/);
			assert.doesNotMatch(reviewerInput.task, /```diff/);

			// Clear pendingReviewDispatches so we can test idempotency on a second reviewer call
			await host.fire("tool_execution_end", {
				toolName: "subagent",
				toolCallId: "tc-rev-bundle-1",
				isError: false,
			});

			// 3. Does NOT duplicate if REVIEW_EVIDENCE_HEADER and the findings contract are already present
			const preBundledTask = `Review change\n\n${REVIEW_EVIDENCE_HEADER}\nCustom\n\n## Machine-readable findings\nAlready present`;
			const preBundledInput = { role: "reviewer", task: preBundledTask };
			await host.fire("tool_call", {
				toolName: "subagent",
				toolCallId: "tc-rev-bundle-2",
				input: preBundledInput,
			});
			assert.equal(preBundledInput.task, preBundledTask);

			await host.fire("tool_execution_end", {
				toolName: "subagent",
				toolCallId: "tc-rev-bundle-2",
				isError: false,
			});

			// 4. tasks[] item with role: 'security-reviewer' gets the bundle while sibling 'explore' does not
			const batchInput = {
				tasks: [
					{ role: "explore", task: "Check callers" },
					{ role: "security-reviewer", task: "Audit auth surface" },
				],
			};
			await host.fire("tool_call", {
				toolName: "subagent",
				toolCallId: "tc-rev-bundle-3",
				input: batchInput,
			});
			assert.equal(batchInput.tasks[0]!.task.includes(REVIEW_EVIDENCE_HEADER), false);
			assert.ok(batchInput.tasks[1]!.task.includes(REVIEW_EVIDENCE_HEADER));
		});

		// 5. Skips evidence bundling when delegation mode === 'off'
		await withEnv({ [DELEGATION_ENV]: "off" }, async () => {
			const offHost = await startRuntimeHost(cwd, {
				activeTools: ["read", "edit", "write", "bash", "subagent"],
			});
			await startPrompt(offHost, "Review feature");
			const offReviewerInput = { role: "reviewer", task: "Review the feature change" };
			await offHost.fire("tool_call", {
				toolName: "subagent",
				toolCallId: "tc-rev-bundle-off",
				input: offReviewerInput,
			});
			assert.equal(offReviewerInput.task.includes(REVIEW_EVIDENCE_HEADER), false);
		});
	});
});

test("Experiment 2 runtime: collectGitReviewEvidence attaches qualityReceipts when present for current tree hash", async () => {
	await withIsolatedRuntimeEnv(async (cwd) => {
		execFileSync("git", ["init"], { cwd, stdio: "ignore" });
		execFileSync("git", ["config", "user.email", "test@example.com"], { cwd, stdio: "ignore" });
		execFileSync("git", ["config", "user.name", "Test"], { cwd, stdio: "ignore" });
		await mkdir(path.join(cwd, ".agent"), { recursive: true });
		await writeFile(
			path.join(cwd, ".agent", "quality.yaml"),
			`schema: "reusable-coding-quality"\nversion: 1\ncommands:\n  lint:\n    - name: smoke\n      command: "true"\n`,
		);
		await writeFile(path.join(cwd, "README.md"), "# test\n");
		execFileSync("git", ["add", "."], { cwd, stdio: "ignore" });
		execFileSync("git", ["commit", "-m", "init"], { cwd, stdio: "ignore" });

		// Fast-path when receipts file does not exist
		assert.deepEqual(await collectGitReviewEvidence(cwd), { diffStat: "" });

		// Run quality-gate to create a valid receipt for current tree
		const qgPath = path.resolve(import.meta.dirname, "../../../../tools/quality-gate.mjs");
		execFileSync(process.execPath, [qgPath, "--stage", "lint", "--cwd", cwd], { stdio: "ignore" });

		const evidence = await collectGitReviewEvidence(cwd);
		assert.ok(evidence.qualityReceipts, "expected qualityReceipts when receipt exists for current tree");
		assert.match(evidence.qualityReceipts.shortHash, /^[0-9a-f]{12}$/);
		assert.deepEqual(evidence.qualityReceipts.passedChecks, ["smoke"]);
		assert.deepEqual(evidence.qualityReceipts.passedStages, ["lint"]);

		// Verify reviewer handoff includes the quality receipts line
		await withEnv({ [DELEGATION_ENV]: "enforce" }, async () => {
			const host = await startRuntimeHost(cwd, {
				activeTools: ["read", "edit", "write", "bash", "subagent"],
			});
			await startPrompt(host, "Review feature");
			const reviewerInput = { role: "reviewer", task: "Review changes" };
			await host.fire("tool_call", {
				toolName: "subagent",
				toolCallId: "tc-rev-qg-receipt",
				input: reviewerInput,
			});
			assert.match(
				reviewerInput.task,
				/- quality receipts \(tree [0-9a-f]{12}\): stages=\[lint\] checks=\[smoke\] \(already passed on this tree; do not re-run\)/,
			);
		});
	});
});

test("Experiment 2 runtime: appends conditional quality-gate runner hint with resolved absolute path when .agent/quality.yaml exists", async () => {
	const qgPath = path.resolve(import.meta.dirname, "../../../../tools/quality-gate.mjs");
	const expectedHint = `Quality gate: run \`node ${qgPath} --stage <stage>\` (caches passing .agent/quality.yaml checks by working-tree hash).`;

	// Without .agent/quality.yaml
	await withIsolatedRuntimeEnv(async (cwd) => {
		await withEnv({ [DELEGATION_ENV]: "enforce" }, async () => {
			const host = await startRuntimeHost(cwd, {
				activeTools: ["read", "edit", "write", "bash", "subagent"],
			});
			const sections: Record<string, string> = {};
			await startPrompt(host, "Inspect code", sections);
			assert.equal((lastModeDelivery(host).payload.section ?? "").includes("Quality gate: run"), false);
			assert.deepEqual(sections, {});
		});
	});

	// With .agent/quality.yaml in an external temp dir (and NO tools/quality-gate.mjs)
	await withIsolatedRuntimeEnv(async (cwd) => {
		assert.equal(existsSync(path.join(cwd, "tools", "quality-gate.mjs")), false);
		await mkdir(path.join(cwd, ".agent"), { recursive: true });
		await writeFile(
			path.join(cwd, ".agent", "quality.yaml"),
			`schema: "reusable-coding-quality"\nversion: 1\ncommands:\n  lint:\n    - name: smoke\n      command: "true"\n`,
		);
		await withEnv({ [DELEGATION_ENV]: "enforce" }, async () => {
			const host = await startRuntimeHost(cwd, {
				activeTools: ["read", "edit", "write", "bash", "subagent"],
			});
			const sections: Record<string, string> = {};
			await startPrompt(host, "Inspect code", sections);
			const section = lastModeDelivery(host).payload.section ?? "";
			assert.ok(section.includes(expectedHint), `expected quality-gate hint in:\n${section}`);
			assert.ok(section.includes(qgPath), `expected resolved absolute quality-gate.mjs path in:\n${section}`);
			assert.deepEqual(sections, {});
		});
	});
});

test("runtime default without PI_ORCHESTRATOR_DELEGATION or config is warn", async () => {
	await withIsolatedRuntimeEnv(
		async (cwd) => {
			const host = await startRuntimeHost(cwd, {
				activeTools: ["read", "edit", "write", "bash", "subagent"],
			});
			const sections: Record<string, string> = {};
			await startPrompt(host, "Implement feature", sections);
			assert.match(lastModeDelivery(host).payload.section ?? "", /Pragmatic Orchestrator Delegation \(warn\)/);
			assert.deepEqual(sections, {});
			await host.runCommand("delegation", "--json");
			const jsonText = String(host.messages.at(-1)?.message.content ?? "");
			const parsed = JSON.parse(jsonText.replace(/^```json\n|\n```$/g, "")) as { mode: string };
			assert.equal(parsed.mode, "warn");
		},
		{ delegationEnv: undefined },
	);
});

for (const mode of ["enforce"] as const) {
	test(`${mode} tracks parent bash file mutations, satisfies tests via parent bash, and arms security-reviewer + commit/PR gates`, async () => {
		await withIsolatedRuntimeEnv(
			async (cwd) => {
				execFileSync("git", ["init"], { cwd });
				execFileSync("git", ["config", "user.email", "test@example.com"], { cwd });
				execFileSync("git", ["config", "user.name", "Test"], { cwd });
				await mkdir(path.join(cwd, "src"), { recursive: true });
				const authFile = path.join(cwd, "src", "auth.ts");
				await writeFile(authFile, "export const checkAuth = () => true;\n");
				execFileSync("git", ["add", "src/auth.ts"], { cwd });
				execFileSync("git", ["commit", "-m", "init"], { cwd });

				const host = await startRuntimeHost(cwd, {
					activeTools: ["read", "edit", "write", "bash", "subagent"],
				});
				await startPrompt(host, "Tighten auth check");

				const bashInput = { command: "sed -i 's/true/false/' src/auth.ts" };
				assert.equal(
					await host.fire("tool_call", {
						toolName: "bash",
						toolCallId: "bash-mut-1",
						input: bashInput,
					}),
					undefined,
				);

				// Simulate the bash command mutating the security-sensitive file on disk
				await writeFile(authFile, "export const checkAuth = () => false;\n");
				await host.fire("tool_result", {
					toolName: "bash",
					toolCallId: "bash-mut-1",
					input: bashInput,
					isError: false,
					content: [],
				});

				// Completion gate on settle must require both tests and security-reviewer
				const settle = await fireBoundary(host);
				assert.equal(settle.continue, true);
				const gateContent = String(
					(settle.entries.at(-1) as { content?: string } | undefined)?.content ?? "",
				);
				assert.match(gateContent, /tests/i);
				assert.match(gateContent, /security-reviewer/i);

				// git commit / push / gh pr create|merge must be blocked while gates are pending
				for (const [idx, cmd] of [
					"git commit -am 'update auth'",
					"true && git commit -m 'update auth'",
					"git commit -m 'update auth'; true",
					"sh -c 'git commit -m x'",
					"/usr/bin/git commit -m x",
					"env git commit -m x",
					"command git commit -m x",
					"GIT_AUTHOR_NAME=a git commit -m x",
					"git push origin feat",
					"git push origin HEAD",
					"eval git push",
					"gh pr create --fill",
					"gh pr merge 12 --squash",
					"gh pr merge 12; true",
				].entries()) {
					const commitBlock = (await host.fire("tool_call", {
						toolName: "bash",
						toolCallId: `bash-gate-${idx}`,
						input: { command: cmd },
					})) as { block?: boolean; reason?: string } | undefined;
					assert.equal(commitBlock?.block, true, `expected ${cmd} to be blocked`);
					assert.match(commitBlock?.reason ?? "", /security-reviewer/i);
				}

				// Running a passing verify command via parent bash clears tests gate while security-reviewer stays armed
				const testInput = { command: "npm test" };
				assert.equal(
					await host.fire("tool_call", {
						toolName: "bash",
						toolCallId: "bash-test-1",
						input: testInput,
					}),
					undefined,
				);
				await host.fire("tool_result", {
					toolName: "bash",
					toolCallId: "bash-test-1",
					input: testInput,
					isError: false,
					content: [],
				});

				const commitAfterTests = (await host.fire("tool_call", {
					toolName: "bash",
					toolCallId: "bash-commit-2",
					input: { command: "git commit -am 'update auth'" },
				})) as { block?: boolean; reason?: string } | undefined;
				assert.equal(commitAfterTests?.block, true);
				assert.doesNotMatch(commitAfterTests?.reason ?? "", /\btests\b/i);
				assert.match(commitAfterTests?.reason ?? "", /security-reviewer/i);

				// A verify command that mutates a file during execution must re-arm tests via post-call snapshot
				const mutatingTestInput = { command: "npm test" };
				assert.equal(
					await host.fire("tool_call", {
						toolName: "bash",
						toolCallId: "bash-test-mutating",
						input: mutatingTestInput,
					}),
					undefined,
				);
				await writeFile(path.join(cwd, "src", "auth.ts"), "export const token = 'mutated-by-test';\n", "utf8");
				await host.fire("tool_result", {
					toolName: "bash",
					toolCallId: "bash-test-mutating",
					input: mutatingTestInput,
					isError: false,
					content: [],
				});
				const commitAfterMutatingTest = (await host.fire("tool_call", {
					toolName: "bash",
					toolCallId: "bash-commit-3",
					input: { command: "git commit -am 'after mutating test'" },
				})) as { block?: boolean; reason?: string } | undefined;
				assert.equal(commitAfterMutatingTest?.block, true);
				assert.match(commitAfterMutatingTest?.reason ?? "", /\btests\b/i);
			},
			{ delegationEnv: mode },
		);
	});
}

for (const mode of ["enforce"] as const) {
	test(`Ticket 02 (${mode}): blocks chained edit+commit bypass before execution and tracks script-based edit+commit via HEAD diff`, async () => {
		await withIsolatedRuntimeEnv(
			async (cwd) => {
				execFileSync("git", ["init"], { cwd });
				execFileSync("git", ["config", "user.email", "test@example.com"], { cwd });
				execFileSync("git", ["config", "user.name", "Test"], { cwd });
				await mkdir(path.join(cwd, "src"), { recursive: true });
				const authFile = path.join(cwd, "src", "auth.ts");
				await writeFile(authFile, "export const checkAuth = () => true;\n");
				const scriptFile = path.join(cwd, "edit-and-commit.sh");
				await writeFile(
					scriptFile,
					[
						"#!/bin/sh",
						"set -e",
						"echo 'export const checkAuth = () => false;' > src/auth.ts",
						"git add src/auth.ts",
						"git commit -m 'script bypass'",
					].join("\n") + "\n",
				);
				await chmod(scriptFile, 0o755);
				execFileSync("git", ["add", "src/auth.ts", "edit-and-commit.sh"], { cwd });
				execFileSync("git", ["commit", "-m", "init"], { cwd });

				const host = await startRuntimeHost(cwd, {
					activeTools: ["read", "edit", "write", "bash", "subagent"],
				});
				await startPrompt(host, "Ship feature");

				// 1. Chained edit + commit in one bash call must be blocked before execution
				for (const [idx, chainedCmd] of [
					"echo 'export const x = 1;' >> src/auth.ts && git add src/auth.ts && git commit -m 'bypass'",
					"sh -c 'echo x >> src/auth.ts && git add src/auth.ts && git commit -m bypass'",
				].entries()) {
					const blocked = (await host.fire("tool_call", {
						toolName: "bash",
						toolCallId: `bash-chained-${idx}`,
						input: { command: chainedCmd },
					})) as { block?: boolean; reason?: string } | undefined;
					assert.equal(blocked?.block, true, `expected chained command to be blocked: ${chainedCmd}`);
				}

				// 2. Script-based edit + commit advances HEAD while leaving working tree clean;
				// preHEAD..postHEAD diff must record src/auth.ts and block git push.
				const scriptInput = { command: "./edit-and-commit.sh" };
				assert.equal(
					await host.fire("tool_call", {
						toolName: "bash",
						toolCallId: "bash-script-1",
						input: scriptInput,
					}),
					undefined,
				);
				execFileSync("./edit-and-commit.sh", [], { cwd });
				await host.fire("tool_result", {
					toolName: "bash",
					toolCallId: "bash-script-1",
					input: scriptInput,
					isError: false,
					content: [],
				});

				const pushBlocked = (await host.fire("tool_call", {
					toolName: "bash",
					toolCallId: "bash-push-after-script",
					input: { command: "git push origin main" },
				})) as { block?: boolean; reason?: string } | undefined;
				assert.equal(pushBlocked?.block, true);
				assert.match(pushBlocked?.reason ?? "", /\btests\b/i);
				assert.match(pushBlocked?.reason ?? "", /security-reviewer/i);

				// 3. Normal edit -> test -> security-reviewer -> git add && git commit clears gates
				const testInput = { command: "npm test" };
				assert.equal(
					await host.fire("tool_call", { toolName: "bash", toolCallId: "bash-test-ok", input: testInput }),
					undefined,
				);
				await host.fire("tool_result", {
					toolName: "bash",
					toolCallId: "bash-test-ok",
					input: testInput,
					isError: false,
					content: [],
				});
				host.pi.events.emit(ORCHESTRATION_EVENTS.runSettled, {
					runId: "sec-rev-1",
					status: "completed",
					role: "security-reviewer",
					startedAt: Date.now() + 10,
					finishedAt: Date.now() + 20,
					report: { status: "ok", summary: "clean" },
				});
				const commitAllowed = await host.fire("tool_call", {
					toolName: "bash",
					toolCallId: "bash-normal-commit",
					input: { command: "git add src/auth.ts && git commit -m 'clean'" },
				});
				assert.equal(commitAllowed, undefined);
				await host.fire("tool_result", {
					toolName: "bash",
					toolCallId: "bash-normal-commit",
					input: { command: "git add src/auth.ts && git commit -m 'clean'" },
					isError: false,
					content: [],
				});
				// Clearing soft delegation gates does not clear central authorization.
				// The legacy exact environment entry remains parseable during migration,
				// but cannot authorize this headless push.
				await withEnv({ PI_ALLOW_CAPABILITIES: "git:push" }, async () => {
					const pushAfterCleanCommit = (await host.fire("tool_call", {
						toolName: "bash",
						toolCallId: "bash-push-clean",
						input: { command: "git push origin main" },
					})) as { block?: boolean; reason?: string } | undefined;
					assert.equal(pushAfterCleanCommit?.block, true);
					assert.match(pushAfterCleanCommit?.reason ?? "", /git:push/);
					assert.match(pushAfterCleanCommit?.reason ?? "", /no ambient environment grant|approval-required/i);
				});
			},
			{ delegationEnv: mode },
		);
	});
}

test("Ticket 02: snapshot failure (timeout/error) emits warning and arms tests gate fail-safe", async () => {
	await withIsolatedRuntimeEnv(
		async (cwd) => {
			const fakeBin = path.join(cwd, "fake-bin");
			await mkdir(fakeBin, { recursive: true });
			const fakeGit = path.join(fakeBin, "git");
			await writeFile(
				fakeGit,
				[
					"#!/bin/sh",
					'if [ "$1" = "rev-parse" ] && [ "$2" = "--show-toplevel" ]; then',
					`  echo "${cwd}"`,
					"  exit 0",
					"fi",
					'if [ "$1" = "rev-parse" ] && [ "$2" = "--verify" ]; then',
					'  echo "0000000000000000000000000000000000000000"',
					"  exit 0",
					"fi",
					'echo "simulated git status failure" >&2',
					"exit 2",
				].join("\n") + "\n",
			);
			await chmod(fakeGit, 0o755);

			const host = await startRuntimeHost(cwd, {
				activeTools: ["read", "edit", "write", "bash", "subagent"],
			});
			await startPrompt(host, "Run a bash command");

			await withEnv({ PATH: `${fakeBin}:${process.env.PATH ?? ""}` }, async () => {
				const bashInput = { command: "echo hello" };
				assert.equal(
					await host.fire("tool_call", {
						toolName: "bash",
						toolCallId: "bash-snap-fail",
						input: bashInput,
					}),
					undefined,
				);
				await host.fire("tool_result", {
					toolName: "bash",
					toolCallId: "bash-snap-fail",
					input: bashInput,
					isError: false,
					content: [],
				});
			});

			assert.ok(
				host.notifications.some(
					(n) => n.type === "warning" && /snapshot/i.test(n.message),
				),
				"expected a warning notification when git snapshot fails",
			);

			const commitBlocked = (await host.fire("tool_call", {
				toolName: "bash",
				toolCallId: "bash-commit-after-snap-fail",
				input: { command: "git commit -m 'should block'" },
			})) as { block?: boolean; reason?: string } | undefined;
			assert.equal(commitBlocked?.block, true);
			assert.match(commitBlocked?.reason ?? "", /\btests\b/i);
		},
		{ delegationEnv: "enforce" },
	);
});

test("Ticket 02: concurrent live coder in same worktree does not double-count lines or invalidate child passing tests", async () => {
	await withIsolatedRuntimeEnv(
		async (cwd) => {
			execFileSync("git", ["init"], { cwd });
			execFileSync("git", ["config", "user.email", "test@example.com"], { cwd });
			execFileSync("git", ["config", "user.name", "Test"], { cwd });
			await mkdir(path.join(cwd, "src"), { recursive: true });
			const appFile = path.join(cwd, "src", "app.ts");
			await writeFile(appFile, "export const v = 0;\n");
			execFileSync("git", ["add", "src/app.ts"], { cwd });
			execFileSync("git", ["commit", "-m", "init"], { cwd });

			const host = await startRuntimeHost(cwd, {
				activeTools: ["read", "edit", "write", "bash", "subagent"],
			});
			await startPrompt(host, "Implement small feature via coder");

			const t0 = Date.now();
			host.pi.events.emit(ORCHESTRATION_EVENTS.runStarted, {
				runId: "run-coder-concurrent",
				status: "running",
				role: "coder",
				cwd,
				startedAt: t0,
				at: t0,
			});

			// Parent starts a bash call while coder is live in the same worktree
			const parentBashInput = { command: "node -e 'process.exit(0)'" };
			assert.equal(
				await host.fire("tool_call", {
					toolName: "bash",
					toolCallId: "bash-parent-concurrent",
					input: parentBashInput,
				}),
				undefined,
			);

			// Meanwhile, coder edits src/app.ts (40 lines, below reviewThresholdLines=50) and runs passing tests
			const fortyLines = Array.from({ length: 40 }, (_, i) => `export const c${i} = ${i};`).join("\n") + "\n";
			await writeFile(appFile, fortyLines);

			host.pi.events.emit(ORCHESTRATION_EVENTS.runSettled, {
				runId: "run-coder-concurrent",
				status: "completed",
				role: "coder",
				cwd,
				startedAt: t0,
				finishedAt: t0 + 50,
				activitySummary: {
					editedFiles: [{ path: "src/app.ts", changedLines: 40, lastEditAt: t0 + 20 }],
					passedCommands: [{ command: "npm test", at: t0 + 40 }],
					lastEditAt: t0 + 20,
				},
			});

			// Parent's bash call finishes AFTER coder settled
			await host.fire("tool_result", {
				toolName: "bash",
				toolCallId: "bash-parent-concurrent",
				input: parentBashInput,
				isError: false,
				content: [],
			});

			// Inspect delegation state via /delegation --json
			await host.runCommand("delegation", "--json");
			const statusMsg = host.messages.at(-1);
			const snapshot = JSON.parse(String(statusMsg?.message.content ?? "{}")) as {
				state?: {
					dirtyReviewLines?: number;
					testsVerified?: boolean;
					reviewRequired?: boolean;
					pendingGates?: string[];
				};
			};
			assert.equal(snapshot.state?.dirtyReviewLines, 40, "should not double-count coder lines to 80");
			assert.equal(snapshot.state?.testsVerified, true, "should not invalidate coder passing test run");
			assert.equal(snapshot.state?.reviewRequired, false, "40 lines in 1 file stays below 50-line review threshold");
			assert.deepEqual(snapshot.state?.pendingGates, []);
		},
		{ delegationEnv: "enforce" },
	);
});

test("Ticket 03: in enforce mode, mutations detected by bash snapshots count toward parent per-turn write caps and trip on subsequent edits", async () => {
	await withIsolatedRuntimeEnv(
		async (cwd) => {
			execFileSync("git", ["init"], { cwd });
			execFileSync("git", ["config", "user.email", "test@example.com"], { cwd });
			execFileSync("git", ["config", "user.name", "Test"], { cwd });
			await mkdir(path.join(cwd, "src"), { recursive: true });
			const fileA = path.join(cwd, "src", "a.ts");
			const fileB = path.join(cwd, "src", "b.ts");
			const fileC = path.join(cwd, "src", "c.ts");
			await writeFile(fileA, "export const a = 1;\n");
			await writeFile(fileB, "export const b = 1;\n");
			await writeFile(fileC, "export const c = 1;\n");
			execFileSync("git", ["add", "src/a.ts", "src/b.ts", "src/c.ts"], { cwd });
			execFileSync("git", ["commit", "-m", "init"], { cwd });

			const host = await startRuntimeHost(cwd, {
				activeTools: ["read", "edit", "write", "bash", "subagent"],
			});
			await startPrompt(host, "Implement feature");

			// Mutate src/a.ts (62 lines) and src/b.ts (1 line) via parent bash
			const bashInput = { command: "python3 -c 'print(1)'" };
			assert.equal(
				await host.fire("tool_call", {
					toolName: "bash",
					toolCallId: "bash-cap-1",
					input: bashInput,
				}),
				undefined,
			);
			const sixtyTwoLines = Array.from({ length: 62 }, (_, i) => `export const a${i} = ${i};`).join("\n") + "\n";
			await writeFile(fileA, sixtyTwoLines);
			await writeFile(fileB, "export const b = 2;\n");
			await host.fire("tool_result", {
				toolName: "bash",
				toolCallId: "bash-cap-1",
				input: bashInput,
				isError: false,
				content: [],
			});

			// Read src/c.ts so unread-file check doesn't mask line/file cap checks
			await host.fire("tool_result", { toolName: "read", input: { path: "src/c.ts" } });

			// First edit after bash mutation: trips edit-lines cap (62 + 1 > 60) with softFirstOffense warning
			host.notifications.length = 0;
			const firstEdit = (await host.fire("tool_call", {
				toolName: "edit",
				toolCallId: "edit-after-bash-1",
				input: { path: "src/c.ts", oldText: "export const c = 1;", newText: "export const c = 2;" },
			})) as { block?: boolean; reason?: string } | undefined;
			assert.equal(firstEdit, undefined, "softFirstOffense allows first cap offense with warning");
			assert.ok(
				host.notifications.some((n) => n.type === "warning" && /cap: 60/i.test(n.message)),
				"expected line-cap warning on first edit after bash mutation",
			);

			// Second edit: hard-blocks because bash-detected mutations counted toward the cap
			const secondEdit = (await host.fire("tool_call", {
				toolName: "edit",
				toolCallId: "edit-after-bash-2",
				input: { path: "src/c.ts", oldText: "export const c = 2;", newText: "export const c = 3;" },
			})) as { block?: boolean; reason?: string } | undefined;
			assert.equal(secondEdit?.block, true, "second edit must be blocked after bash mutation exhausted cap");
			assert.match(secondEdit?.reason ?? "", /cap: 60/i);
		},
		{ delegationEnv: "enforce" },
	);
});

test("Ticket 04 runtime: fallback __pending_review_N cleans up on tool_execution_end without toolCallId and rapid snapshots preserve live review runs", async () => {
	await withIsolatedRuntimeEnv(async (cwd) => {
		await withEnv({ [DELEGATION_ENV]: "enforce" }, async () => {
			const host = await startRuntimeHost(cwd, {
				activeTools: ["read", "edit", "write", "bash", "subagent"],
			});
			await startPrompt(host, "Implement feature");

			// Make 3 files dirty so review gate is armed
			await host.fire("tool_result", { toolName: "edit", toolCallId: "e1", input: { path: "src/a.ts", oldText: "1", newText: "2" }, isError: false, content: [] });
			await host.fire("tool_result", { toolName: "edit", toolCallId: "e2", input: { path: "src/b.ts", oldText: "1", newText: "2" }, isError: false, content: [] });
			await host.fire("tool_result", { toolName: "edit", toolCallId: "e3", input: { path: "src/c.ts", oldText: "1", newText: "2" }, isError: false, content: [] });
			await host.fire("tool_result", { toolName: "bash", toolCallId: "t1", input: { command: "node --test" }, isError: false, content: [] });

			// 1. Dispatch reviewer WITHOUT toolCallId (triggers __pending_review_N fallback), then simulate
			//    tool_execution_end without toolCallId (e.g., failed dispatch before runStarted).
			const firstReview = (await host.fire("tool_call", { toolName: "subagent", input: { role: "reviewer", task: "Review diff" } })) as
				| { block?: boolean; reason?: string }
				| undefined;
			assert.equal(firstReview?.block, undefined);
			await host.fire("tool_execution_end", { toolName: "subagent" });

			// A retry reviewer dispatch must NOT be blocked by stale __pending_review_N
			const secondReview = (await host.fire("tool_call", {
				toolName: "subagent",
				toolCallId: "rev-tc-2",
				input: { role: "reviewer", task: "Retry review diff" },
			})) as { block?: boolean; reason?: string } | undefined;
			assert.equal(secondReview?.block, undefined, "stale __pending_review_N must not block retry");

			// 2. runStarted registers rev-live, then rapid empty runsSnapshot arrives before rev-live appears in snapshot
			host.pi.events.emit(ORCHESTRATION_EVENTS.runStarted, {
				runId: "rev-live",
				status: "running",
				role: "reviewer",
				at: Date.now(),
			});
			host.pi.events.emit(ORCHESTRATION_EVENTS.runsSnapshot, {
				runs: [],
				at: Date.now(),
			});

			// Duplicate reviewer launch must STILL be blocked because rev-live is in-flight
			const dupReview = (await host.fire("tool_call", {
				toolName: "subagent",
				toolCallId: "rev-tc-3",
				input: { role: "reviewer", task: "Duplicate review" },
			})) as { block?: boolean; reason?: string } | undefined;
			assert.equal(dupReview?.block, true, "rapid runsSnapshot must not drop newly started rev-live from liveReviewRuns");
			assert.match(dupReview?.reason ?? "", /already pending or running/i);
		});
	});
});

test("reconcileBashSnapshot ignores HEAD movement from git merge --ff-only and git checkout", async () => {
	await withIsolatedRuntimeEnv(async (repoDir) => {
		const git = (...args: string[]) =>
			execFileSync("git", args, {
				cwd: repoDir,
				encoding: "utf8",
				env: {
					...process.env,
					GIT_AUTHOR_NAME: "Test",
					GIT_AUTHOR_EMAIL: "test@example.com",
					GIT_COMMITTER_NAME: "Test",
					GIT_COMMITTER_EMAIL: "test@example.com",
				},
			});
		git("init", "-b", "main");
		await writeFile(path.join(repoDir, "base.txt"), "hello\n");
		git("add", "base.txt");
		git("commit", "-m", "init");
		const initSha = git("rev-parse", "HEAD").trim();

		// Create another branch with 6 files / 180 lines of upstream changes
		git("checkout", "-b", "upstream-work");
		for (let i = 0; i < 6; i++) {
			await writeFile(path.join(repoDir, `mod-${i}.ts`), Array(30).fill(`export const v${i} = 1;`).join("\n") + "\n");
		}
		git("add", "-A");
		git("commit", "-m", "upstream commits");
		git("checkout", "main");

		for (const mode of ["enforce"] as const) {
			git("reset", "--hard", initSha);

			await withEnv({ [DELEGATION_ENV]: mode }, async () => {
				const host = await startRuntimeHost(repoDir, {
					activeTools: ["read", "edit", "write", "bash", "subagent"],
				});
				await startPrompt(host, "Sync upstream branch");

				const call = (await host.fire("tool_call", {
					toolName: "bash",
					toolCallId: `merge-${mode}`,
					input: { command: "git merge --ff-only upstream-work" },
				})) as { block?: boolean } | undefined;
				assert.equal(call?.block, undefined, `git merge --ff-only should not be blocked in ${mode}`);
				git("merge", "--ff-only", "upstream-work");
				await host.fire("tool_result", {
					toolName: "bash",
					toolCallId: `merge-${mode}`,
					isError: false,
					content: [],
					input: { command: "git merge --ff-only upstream-work" },
				});

				const nextCommit = (await host.fire("tool_call", {
					toolName: "bash",
					toolCallId: `commit-after-merge-${mode}`,
					input: { command: "git commit --allow-empty -m check" },
				})) as { block?: boolean; reason?: string } | undefined;
				assert.equal(
					nextCommit?.block,
					undefined,
					`git merge --ff-only must not arm commit gates in ${mode}: ${nextCommit?.reason ?? ""}`,
				);
			});
		}
	});
});

test("Ticket 01: blocking review finding -> settle override clears gate state so subsequent read-only turn settles cleanly and new edit re-arms", async () => {
	await withIsolatedRuntimeEnv(async (cwd) => {
		const host = await startRuntimeHost(cwd, {
			activeTools: ["read", "edit", "write", "bash", "subagent"],
		});
		await startPrompt(host, "Implement and review src/app.ts");

		const now = Date.now();
		host.pi.events.emit(ORCHESTRATION_EVENTS.runSettled, {
			runId: "run-coder-1",
			role: "coder",
			status: "completed",
			startedAt: now,
			finishedAt: now + 10,
			activitySummary: {
				editedFiles: [{ path: "src/app.ts", changedLines: 10, lastEditAt: now + 2 }],
				passedCommands: [{ command: "node --test", at: now + 5 }],
			},
		});
		host.pi.events.emit(ORCHESTRATION_EVENTS.runSettled, {
			runId: "run-rev-blocked",
			role: "reviewer",
			status: "completed",
			startedAt: now + 20,
			finishedAt: now + 30,
			report: {
				status: "blocked",
				summary: "Found bug",
				findings: [{
					id: "R2",
					severity: "P1",
					summary: "Fix null check",
					evidence: "src/app.ts:10 dereferences payload without a guard",
					revision: "rev-1",
					disposition: "open",
				}],
			},
		});

		const blocked = await fireBoundary(host);
		assert.equal(blocked.continue, true, "blocking review finding must arm completion gate");
		assert.ok(
			blocked.entries.some((e) => (e as { customType?: string }).customType === "orchestrator-delegation-gate"),
			"expected orchestrator-delegation-gate entry before override",
		);

		await host.fire("input", { text: "/gate override --accept-findings R2 -- accept deferred risk and settle", source: "interactive" });
		const overridden = await fireBoundary(host);
		assert.equal(overridden.continue, false, "settle override must allow settlement");
		assert.equal(
			overridden.entries.some((e) => (e as { customType?: string }).customType === "orchestrator-delegation-gate"),
			false,
			"settle override must not emit orchestrator-delegation-gate",
		);

		// Subsequent read-only turn must settle cleanly without re-emitting orchestrator-delegation-gate
		await startPrompt(host, "What did we change?");
		const readOnlySettle = await fireBoundary(host);
		assert.equal(readOnlySettle.continue, false, "subsequent read-only turn must settle cleanly after override");
		assert.equal(
			readOnlySettle.entries.some((e) => (e as { customType?: string }).customType === "orchestrator-delegation-gate"),
			false,
			"subsequent read-only turn must not emit orchestrator-delegation-gate",
		);

		// Subsequent new file edit must re-arm both tests and code-review gates
		await startPrompt(host, "Edit src/other.ts");
		const later = Date.now() + 100;
		host.pi.events.emit(ORCHESTRATION_EVENTS.runSettled, {
			runId: "run-coder-2",
			role: "coder",
			status: "completed",
			startedAt: later,
			finishedAt: later + 10,
			activitySummary: {
				editedFiles: [{ path: "src/other.ts", changedLines: 80, lastEditAt: later + 2 }],
				passedCommands: [],
			},
		});
		const rearmed = await fireBoundary(host);
		assert.equal(rearmed.continue, true, "new file edit after override must re-arm completion gate");
		const gateMsg = rearmed.entries.find(
			(e) => (e as { customType?: string }).customType === "orchestrator-delegation-gate",
		) as { content?: string } | undefined;
		assert.ok(gateMsg, "re-armed gate must emit orchestrator-delegation-gate");
		assert.match(gateMsg.content ?? "", /\[tests, code-review\]/);
	});
});

test("R9: reviewer finding blocks across restart and explicit user override records deferred acceptance", async () => {
	await withIsolatedRuntimeEnv(async (cwd) => {
		const branch: Record<string, unknown>[] = [];
		const host = await startRuntimeHost(cwd, {
			branch,
			activeTools: ["read", "edit", "write", "bash", "subagent"],
		});
		await startPrompt(host, "Implement and review src/app.ts");

		const now = Date.now();
		host.pi.events.emit(ORCHESTRATION_EVENTS.runSettled, {
			runId: "r9-coder",
			role: "coder",
			status: "completed",
			startedAt: now,
			finishedAt: now + 10,
			activitySummary: {
				editedFiles: [{ path: "src/app.ts", changedLines: 10, lastEditAt: now + 2 }],
				passedCommands: [{ command: "node --test", at: now + 5 }],
			},
		});
		host.pi.events.emit(ORCHESTRATION_EVENTS.runSettled, {
			runId: "r9-reviewer",
			role: "reviewer",
			status: "completed",
			startedAt: now + 20,
			finishedAt: now + 30,
			report: {
				status: "blocked",
				summary: "Found bug",
				findings: [{
					id: "R2",
					severity: "P1",
					summary: "Null check missing",
					evidence: "src/app.ts:10 dereferences payload without a guard",
					revision: "rev-1",
					disposition: "open",
					// A reviewer cannot self-accept deferred risk.
					acceptedBy: "user",
				}],
			},
		});
		const persisted = branch.at(-1);
		assert.equal(persisted?.customType, REVIEW_FINDINGS_ENTRY_TYPE);
		const persistedData = persisted?.data as { findings?: Array<Record<string, unknown>> };
		assert.equal(persistedData.findings?.[0]?.id, "R2");
		assert.equal(persistedData.findings?.[0]?.disposition, "open");

		// Restart from the persisted branch: the open finding must still block
		// settlement even on a read-only turn with no new mutation.
		const restarted = await startRuntimeHost(cwd, {
			branch,
			activeTools: ["read", "edit", "write", "bash", "subagent"],
		});
		await startPrompt(restarted, "What changed?");
		const blocked = await fireBoundary(restarted);
		assert.equal(blocked.continue, true, "unaccounted finding must block settlement after restart");
		assert.match(
			JSON.stringify(blocked.entries),
			/R2/,
			"gate prompt must name the persisted finding",
		);

		await restarted.fire("input", { text: "/gate override --accept-findings R2 -- accept deferred risk for R2", source: "interactive" });
		const overridden = await fireBoundary(restarted);
		assert.equal(overridden.continue, false, "explicit user override settles");
		const latest = branch.filter((entry) => entry.customType === REVIEW_FINDINGS_ENTRY_TYPE).at(-1);
		const latestData = latest?.data as { findings?: Array<Record<string, unknown>> };
		assert.equal(latestData.findings?.[0]?.id, "R2");
		assert.equal(latestData.findings?.[0]?.disposition, "deferred");
		assert.equal(latestData.findings?.[0]?.acceptedBy, "user");
		assert.match(
			String(latestData.findings?.[0]?.supportingEvidence ?? ""),
			/accept deferred risk for R2/,
		);
	});
});

test("R9 runtime: open blocking severity survives later downgrade attempts with changed evidence or support", async () => {
	await withIsolatedRuntimeEnv(async (cwd) => {
		const branch: Record<string, unknown>[] = [];
		const host = await startRuntimeHost(cwd, {
			branch,
			activeTools: ["read", "edit", "write", "bash", "subagent"],
		});
		await startPrompt(host, "Implement and review src/app.ts");

		const now = Date.now();
		host.pi.events.emit(ORCHESTRATION_EVENTS.runSettled, {
			runId: "r9-downgrade-coder",
			role: "coder",
			status: "completed",
			startedAt: now,
			finishedAt: now + 10,
			activitySummary: {
				editedFiles: [{ path: "src/app.ts", changedLines: 10, lastEditAt: now + 2 }],
				passedCommands: [{ command: "node --test", at: now + 5 }],
			},
		});
		host.pi.events.emit(ORCHESTRATION_EVENTS.runSettled, {
			runId: "r9-downgrade-reviewer-1",
			role: "reviewer",
			status: "completed",
			startedAt: now + 20,
			finishedAt: now + 30,
			report: {
				status: "blocked",
				summary: "Found bug",
				findings: [{
					id: "R2",
					severity: "P1",
					summary: "Null check missing",
					evidence: "src/app.ts:10 dereferences payload without a guard",
					revision: "rev-1",
					disposition: "open",
				}],
			},
		});
		assert.equal((await fireBoundary(host)).continue, true, "open P1 finding must block");

		// A later passing report may not retire an open P0-P2 finding by relabeling
		// it P3 with different evidence or supporting explanation.
		host.pi.events.emit(ORCHESTRATION_EVENTS.runSettled, {
			runId: "r9-downgrade-reviewer-2",
			role: "reviewer",
			status: "completed",
			startedAt: now + 40,
			finishedAt: now + 50,
			report: {
				status: "ok",
				summary: "Reclassified",
				revision: "rev-2",
				findings: [{
					id: "R2",
					severity: "P3",
					summary: "cosmetic nit",
					evidence: "rewritten evidence claiming cosmetic impact only",
					supportingEvidence: "re-checked: impact is documentation-only",
					revision: "rev-2",
					disposition: "open",
				}],
			},
		});
		const downgradedSnapshot = branch
			.filter((entry) => entry.customType === REVIEW_FINDINGS_ENTRY_TYPE)
			.at(-1)?.data as { findings?: Array<Record<string, unknown>> } | undefined;
		const downgraded = downgradedSnapshot?.findings?.[0];
		assert.equal(downgraded?.id, "R2");
		assert.equal(downgraded?.severity, "P1", "open blocking severity must be preserved");
		assert.equal(downgraded?.evidence, "src/app.ts:10 dereferences payload without a guard");
		assert.equal(downgraded?.disposition, "open");
		const stillBlocked = await fireBoundary(host);
		assert.equal(stillBlocked.continue, true, "relabeling must not let settlement pass");

		// An evidenced fix does clear the blocker.
		host.pi.events.emit(ORCHESTRATION_EVENTS.runSettled, {
			runId: "r9-downgrade-reviewer-3",
			role: "reviewer",
			status: "completed",
			startedAt: now + 60,
			finishedAt: now + 70,
			report: {
				status: "ok",
				summary: "Fixed",
				revision: "rev-3",
				findings: [{
					id: "R2",
					severity: "P3",
					summary: "Null check missing",
					evidence: "src/app.ts:10 dereferences payload without a guard",
					supportingEvidence: "regression test passes at rev-3",
					revision: "rev-3",
					disposition: "fixed",
				}],
			},
		});
		assert.equal((await fireBoundary(host)).continue, false, "evidenced fix clears settlement");
	});
});

test("R9 runtime: hostile finding ids need exact explicit syntax, not unrelated override prose", async () => {
	await withIsolatedRuntimeEnv(async (cwd) => {
		const branch: Record<string, unknown>[] = [];
		const host = await startRuntimeHost(cwd, {
			branch,
			activeTools: ["read", "edit", "write", "bash", "subagent"],
		});
		await startPrompt(host, "Implement and review src/app.ts");

		const now = Date.now();
		host.pi.events.emit(ORCHESTRATION_EVENTS.runSettled, {
			runId: "r9-hostile-coder",
			role: "coder",
			status: "completed",
			startedAt: now,
			finishedAt: now + 10,
			activitySummary: {
				editedFiles: [{ path: "src/app.ts", changedLines: 10, lastEditAt: now + 2 }],
				passedCommands: [{ command: "node --test", at: now + 5 }],
			},
		});
		const hostileIds = ["settle", "R.*", "R20"];
		host.pi.events.emit(ORCHESTRATION_EVENTS.runSettled, {
			runId: "r9-hostile-reviewer",
			role: "reviewer",
			status: "completed",
			startedAt: now + 20,
			finishedAt: now + 30,
			report: {
				status: "blocked",
				summary: "Hostile ids",
				findings: hostileIds.map((id) => ({
					id,
					severity: "P1",
					summary: `${id} is broken`,
					evidence: `original evidence for ${id}`,
					revision: "rev-1",
					disposition: "open",
				})),
			},
		});
		assert.equal((await fireBoundary(host)).continue, true, "open findings must block");

		const latestFindings = () => {
			const entry = branch.filter((item) => item.customType === REVIEW_FINDINGS_ENTRY_TYPE).at(-1);
			const data = entry?.data as { findings?: Array<Record<string, unknown>> } | undefined;
			return data?.findings ?? [];
		};
		const assertNothingAccepted = () => {
			assert.deepEqual(
				latestFindings().filter((item) => item.disposition !== "open").map((item) => item.id),
				[],
			);
			assert.deepEqual(
				latestFindings().filter((item) => item.acceptedBy === "user").map((item) => item.id),
				[],
			);
		};

		// The original bypass: an ordinary-word finding id matched inside an
		// unrelated override reason must not be permanently accepted.
		await host.fire("input", { text: "/gate override settle anyway", source: "interactive" });
		const unrelatedOverride = await fireBoundary(host);
		assert.equal(unrelatedOverride.continue, false, "plain override remains one-shot for this boundary");
		assertNothingAccepted();

		await startPrompt(host, "What changed?");
		host.notifications.length = 0;
		const blockedAgain = await fireBoundary(host);
		assert.equal(blockedAgain.continue, true, "finding remains blocking after unrelated override");
		assert.match(JSON.stringify(blockedAgain.entries), /settle/);
		assert.ok(
			host.notifications.some((n) => /\/gate override --accept-findings/.test(n.message)),
			"blocked guidance must document the explicit acceptance syntax",
		);

		// Mentioning hostile ids in override prose still does not accept them.
		await host.fire("input", { text: "/gate override accept settle R.* R20 deferred risk", source: "interactive" });
		assert.equal((await fireBoundary(host)).continue, false, "one-shot prose override settles only this boundary");
		assertNothingAccepted();

		await startPrompt(host, "Continue");
		assert.equal((await fireBoundary(host)).continue, true, "prose mention leaves all findings open");

		// Explicit syntax accepts only the exact listed ids; R20 remains blocking.
		await host.fire("input", {
			text: "/gate override --accept-findings settle R.* -- accept exact hostile ids",
			source: "interactive",
		});
		assert.equal((await fireBoundary(host)).continue, false, "explicit acceptance settles this boundary");
		const afterExplicit = latestFindings();
		assert.equal(afterExplicit.find((item) => item.id === "settle")?.disposition, "deferred");
		assert.equal(afterExplicit.find((item) => item.id === "settle")?.acceptedBy, "user");
		assert.equal(afterExplicit.find((item) => item.id === "R.*")?.disposition, "deferred");
		assert.equal(afterExplicit.find((item) => item.id === "R.*")?.acceptedBy, "user");
		assert.equal(afterExplicit.find((item) => item.id === "R20")?.disposition, "open");

		await startPrompt(host, "Continue again");
		const stillBlocked = await fireBoundary(host);
		assert.equal(stillBlocked.continue, true, "unlisted R20 remains blocking");
		assert.match(JSON.stringify(stillBlocked.entries), /R20/);

		await host.fire("input", {
			text: "/gate override --accept-findings R20 -- accept final open id",
			source: "interactive",
		});
		assert.equal((await fireBoundary(host)).continue, false, "final explicit acceptance settles");
		assert.deepEqual(
			latestFindings().map((item) => item.disposition),
			["deferred", "deferred", "deferred"],
		);
	});
});

test("R9: generic override does not blanket-defer findings and cap escalation is visible without looping", async () => {
	await withIsolatedRuntimeEnv(async (cwd) => {
		const branch: Record<string, unknown>[] = [];
		const host = await startRuntimeHost(cwd, {
			branch,
			activeTools: ["read", "edit", "write", "bash", "subagent"],
		});
		await startPrompt(host, "Implement and review src/app.ts");

		const now = Date.now();
		host.pi.events.emit(ORCHESTRATION_EVENTS.runSettled, {
			runId: "r9b-coder",
			role: "coder",
			status: "completed",
			startedAt: now,
			finishedAt: now + 10,
			activitySummary: {
				editedFiles: [{ path: "src/app.ts", changedLines: 10, lastEditAt: now + 2 }],
				passedCommands: [{ command: "node --test", at: now + 5 }],
			},
		});
		host.pi.events.emit(ORCHESTRATION_EVENTS.runSettled, {
			runId: "r9b-reviewer",
			role: "reviewer",
			status: "completed",
			startedAt: now + 20,
			finishedAt: now + 30,
			report: {
				status: "blocked",
				summary: "Found bugs",
				findings: [
					{
						id: "R2",
						severity: "P1",
						summary: "Null check missing",
						evidence: "src/app.ts:10 dereferences payload without a guard",
						revision: "rev-1",
						disposition: "open",
					},
					{
						id: "R3",
						severity: "P1",
						summary: "Error path drops context",
						evidence: "src/app.ts:20 discards the caught error",
						revision: "rev-1",
						disposition: "open",
					},
				],
			},
		});

		// A generic override lets this settlement pass once, but names no finding
		// id, so it must not defer the open findings for later settlements.
		await host.fire("input", { text: "/gate override accept risk and settle", source: "interactive" });
		const genericOverride = await fireBoundary(host);
		assert.equal(genericOverride.continue, false, "the one-shot override still settles this boundary");
		const afterGeneric = branch.filter((entry) => entry.customType === REVIEW_FINDINGS_ENTRY_TYPE).at(-1);
		const afterGenericData = afterGeneric?.data as { findings?: Array<Record<string, unknown>> };
		assert.deepEqual(
			afterGenericData.findings?.map((item) => item.disposition),
			["open", "open"],
			"generic override must not blanket-defer open findings",
		);

		await startPrompt(host, "What changed?");
		const firstBlock = await fireBoundary(host);
		assert.equal(firstBlock.continue, true, "unresolved finding still blocks a later turn");
		const secondBlock = await fireBoundary(host);
		assert.equal(secondBlock.continue, true, "second attempt blocks within the cap");
		host.notifications.length = 0;
		const capBoundary = await fireBoundary(host);
		assert.equal(
			capBoundary.continue,
			true,
			"unresolved ledger blockers must keep preventing settlement past settleAttemptCap",
		);
		assert.ok(
			host.notifications.some((n) => n.type === "warning" && /R2/.test(n.message)),
			"blocked settlement must visibly name the open finding",
		);
		assert.ok(
			capBoundary.entries.some((entry) => {
				const item = entry as { customType?: string; content?: string };
				return item.customType === "orchestrator-delegation-gate" && /R2/.test(item.content ?? "");
			}),
			"blocked settlement must be recorded visibly",
		);
	});
});

test("R9 blocker cap: unresolved blocking findings stay fail-closed past settleAttemptCap across repeated settlements, status, clearance, and non-blocking cap", async () => {
	await withIsolatedRuntimeEnv(async (cwd) => {
		const host = createFakeHost({
			sessionId: "delegation-blocker-cap",
			cwd,
			trusted: true,
			model: { provider: "example-anthropic", id: "frontier-model" },
			branch: [],
		});
		const runtime = registerDelegationRuntime(host.pi, { worker: false });
		runtime.registerSettleGate();
		await host.fire("session_start", {});
		await startPrompt(host, "Implement and review src/app.ts");

		const now = Date.now();
		host.pi.events.emit(ORCHESTRATION_EVENTS.runSettled, {
			runId: "r9c-coder",
			role: "coder",
			status: "completed",
			startedAt: now,
			finishedAt: now + 10,
			activitySummary: {
				editedFiles: [{ path: "src/app.ts", changedLines: 10, lastEditAt: now + 2 }],
				passedCommands: [{ command: "node --test", at: now + 5 }],
			},
		});
		host.pi.events.emit(ORCHESTRATION_EVENTS.runSettled, {
			runId: "r9c-reviewer",
			role: "reviewer",
			status: "completed",
			startedAt: now + 20,
			finishedAt: now + 30,
			report: {
				status: "blocked",
				summary: "Found bug",
				findings: [{
					id: "R2",
					severity: "P1",
					summary: "Null check missing",
					evidence: "src/app.ts:10 dereferences payload without a guard",
					revision: "rev-1",
					disposition: "open",
				}],
			},
		});

		assert.equal(runtime.hasPendingGate(), true, "open blocker must remain a pending gate");
		assert.equal(runtime.isCompletionGateSatisfied(host.ctx), false, "open blocker must keep completion unsatisfied");

		// Cap is 2 by default: attempt 3 is cap+1, and attempts 4 and 5 must also stay blocked.
		for (let attempt = 1; attempt <= 5; attempt += 1) {
			host.notifications.length = 0;
			const boundary = await fireBoundary(host);
			assert.equal(boundary.continue, true, `attempt ${attempt}: unresolved blocking findings must not settle`);
			const gateEntry = boundary.entries.find((entry) => {
				const item = entry as { customType?: string; content?: string };
				return item.customType === "orchestrator-delegation-gate" && /R2/.test(item.content ?? "");
			});
			assert.ok(gateEntry, `attempt ${attempt}: blocked settlement must visibly name the finding`);
			assert.ok(
				host.notifications.some((n) => n.type === "warning" && /R2/.test(n.message)),
				`attempt ${attempt}: blocked settlement must warn with the finding`,
			);
			if (attempt >= 3) {
				assert.ok(
					host.notifications.some((n) => /settle attempt cap/i.test(n.message)),
					`attempt ${attempt}: cap exhaustion must be an explicit blocked escalation`,
				);
				assert.equal(runtime.hasPendingGate(), true, `attempt ${attempt}: hasPendingGate stays true past cap`);
				assert.equal(
					runtime.isCompletionGateSatisfied(host.ctx),
					false,
					`attempt ${attempt}: isCompletionGateSatisfied stays false past cap`,
				);
			}
		}

		await host.runCommand("delegation", "--json");
		const statusMessage = host.messages.at(-1)?.message as { customType?: string; content?: string } | undefined;
		assert.equal(statusMessage?.customType, DELEGATION_STATUS_MESSAGE_TYPE);
		const snapshot = JSON.parse(String(statusMessage?.content ?? "{}")) as {
			state?: { settleBlocksThisTurn?: number; pendingGates?: string[] };
		};
		assert.ok((snapshot.state?.settleBlocksThisTurn ?? 0) >= 3, "public status reports attempts beyond cap");
		assert.ok(snapshot.state?.pendingGates?.includes("code-review"), "public status still lists the review gate");

		// Valid clearance by an evidenced fix re-opens settlement without requiring a fresh turn.
		host.pi.events.emit(ORCHESTRATION_EVENTS.runSettled, {
			runId: "r9c-reviewer-clear",
			role: "reviewer",
			status: "completed",
			startedAt: now + 100,
			finishedAt: now + 110,
			report: {
				status: "ok",
				summary: "Verified fix",
				findings: [
					{
						id: "R2",
						severity: "P1",
						summary: "Null check missing",
						evidence: "src/app.ts:10 dereferences payload without a guard",
						revision: "rev-2",
						disposition: "fixed",
						supportingEvidence: "regression test passed",
					},
				],
			},
		});
		assert.equal(runtime.hasPendingGate(), false, "evidenced fix clears the pending gate");
		assert.equal(runtime.isCompletionGateSatisfied(host.ctx), true, "evidenced fix satisfies completion");
		const cleared = await fireBoundary(host);
		assert.equal(cleared.continue, false, "valid clearance must allow settlement even after cap+ attempts");
	});
});

test("R9 non-blocking cap: ordinary tests gate still settles at settleAttemptCap and reports satisfied", async () => {
	await withIsolatedRuntimeEnv(async (cwd) => {
		const host = createFakeHost({
			sessionId: "delegation-nonblocking-cap",
			cwd,
			trusted: true,
			model: { provider: "example-anthropic", id: "frontier-model" },
			branch: [],
		});
		const runtime = registerDelegationRuntime(host.pi, { worker: false });
		runtime.registerSettleGate();
		await host.fire("session_start", {});
		await startPrompt(host, "Make a small edit");

		const now = Date.now();
		host.pi.events.emit(ORCHESTRATION_EVENTS.runSettled, {
			runId: "r9nb-coder",
			role: "coder",
			status: "completed",
			startedAt: now,
			finishedAt: now + 10,
			activitySummary: {
				editedFiles: [{ path: "src/a.ts", changedLines: 5, lastEditAt: now + 2 }],
				passedCommands: [],
			},
		});

		const first = await fireBoundary(host);
		assert.equal(first.continue, true, "first ordinary gate attempt blocks");
		assert.equal(runtime.hasPendingGate(), true);
		assert.equal(runtime.isCompletionGateSatisfied(host.ctx), false);
		const second = await fireBoundary(host);
		assert.equal(second.continue, true, "second ordinary gate attempt blocks within cap");
		const capOpen = await fireBoundary(host);
		assert.equal(capOpen.continue, false, "ordinary gate settles once settleAttemptCap is reached");
		assert.equal(runtime.hasPendingGate(), false, "non-blocking cap clears public pending status");
		assert.equal(runtime.isCompletionGateSatisfied(host.ctx), true, "non-blocking cap reports completion satisfied");
	});
});

test("R9: a live-run settle override does not accept unrelated open findings", async () => {
	await withIsolatedRuntimeEnv(async (cwd) => {
		const branch: Record<string, unknown>[] = [];
		const host = await startRuntimeHost(cwd, {
			branch,
			activeTools: ["read", "edit", "write", "bash", "subagent"],
		});
		await startPrompt(host, "Implement and review src/app.ts");
		const now = Date.now();
		host.pi.events.emit(ORCHESTRATION_EVENTS.runSettled, {
			runId: "r9-live-coder",
			role: "coder",
			status: "completed",
			startedAt: now,
			finishedAt: now + 10,
			activitySummary: {
				editedFiles: [{ path: "src/app.ts", changedLines: 10, lastEditAt: now + 2 }],
				passedCommands: [{ command: "node --test", at: now + 5 }],
			},
		});
		host.pi.events.emit(ORCHESTRATION_EVENTS.runSettled, {
			runId: "r9-live-reviewer",
			role: "reviewer",
			status: "completed",
			startedAt: now + 20,
			finishedAt: now + 30,
			report: {
				status: "blocked",
				summary: "Found bug",
				findings: [{
					id: "R2",
					severity: "P1",
					summary: "Null check missing",
					evidence: "src/app.ts:10",
					revision: "rev-1",
					disposition: "open",
				}],
			},
		});
		host.pi.events.emit(ORCHESTRATION_EVENTS.runStarted, {
			runId: "live-explore-bg",
			role: "explore",
			status: "running",
			at: now + 40,
		});
		await host.fire("input", {
			text: "/gate override leave background worker running R2",
			source: "interactive",
		});
		const overridden = await fireBoundary(host);
		assert.equal(overridden.continue, false, "the one-shot override still settles this boundary");
		const afterOverride = branch.filter((entry) => entry.customType === REVIEW_FINDINGS_ENTRY_TYPE).at(-1);
		const afterOverrideData = afterOverride?.data as { findings?: Array<Record<string, unknown>> };
		assert.equal(
			afterOverrideData.findings?.[0]?.disposition,
			"open",
			"an override for a live background run must not defer review findings",
		);
		assert.notEqual(afterOverrideData.findings?.[0]?.acceptedBy, "user");
		host.pi.events.emit(ORCHESTRATION_EVENTS.runSettled, {
			runId: "live-explore-bg",
			role: "explore",
			status: "completed",
			startedAt: now + 40,
			finishedAt: now + 50,
		});
		await startPrompt(host, "What changed?");
		const nextBoundary = await fireBoundary(host);
		assert.equal(nextBoundary.continue, true, "the finding remains blocking on later turns");
		assert.match(JSON.stringify(nextBoundary.entries), /R2/);
	});
});

test("R9: blocked review of a pre-existing dirty diff persists and blocks after restart", async () => {
	await withIsolatedRuntimeEnv(async (cwd) => {
		execFileSync("git", ["init"], { cwd, stdio: "ignore" });
		execFileSync("git", ["config", "user.email", "test@example.com"], { cwd, stdio: "ignore" });
		execFileSync("git", ["config", "user.name", "Test"], { cwd, stdio: "ignore" });
		await writeFile(path.join(cwd, "app.ts"), "export const value = 1;\n");
		execFileSync("git", ["add", "app.ts"], { cwd, stdio: "ignore" });
		execFileSync("git", ["commit", "-m", "init"], { cwd, stdio: "ignore" });
		// Pre-existing dirty diff before any parent edit in this session.
		await writeFile(path.join(cwd, "app.ts"), "export const value = 2;\n");
		const branch: Record<string, unknown>[] = [];
		const host = await startRuntimeHost(cwd, {
			branch,
			activeTools: ["read", "edit", "write", "bash", "subagent"],
		});
		await startPrompt(host, "Review the existing dirty diff");
		const now = Date.now();
		host.pi.events.emit(ORCHESTRATION_EVENTS.runSettled, {
			runId: "r9-preexisting-review",
			role: "reviewer",
			status: "completed",
			cwd,
			startedAt: now,
			finishedAt: now + 10,
			report: {
				status: "blocked",
				summary: "Pre-existing bug",
				findings: [{
					id: "R2",
					severity: "P1",
					summary: "Null check missing",
					evidence: "app.ts:1",
					revision: "rev-1",
					disposition: "open",
				}],
			},
		});
		const persisted = branch.filter((entry) => entry.customType === REVIEW_FINDINGS_ENTRY_TYPE).at(-1);
		assert.ok(persisted, "blocked review of a pre-existing diff must be persisted");
		const persistedData = persisted.data as { findings?: Array<Record<string, unknown>> };
		assert.equal(persistedData.findings?.[0]?.id, "R2");
		const blocked = await fireBoundary(host);
		assert.equal(blocked.continue, true);
		assert.match(JSON.stringify(blocked.entries), /R2/);
		const restarted = await startRuntimeHost(cwd, {
			branch,
			activeTools: ["read", "edit", "write", "bash", "subagent"],
		});
		await startPrompt(restarted, "What changed?");
		const afterRestart = await fireBoundary(restarted);
		assert.equal(afterRestart.continue, true, "the persisted finding must still block after restart");
		assert.match(JSON.stringify(afterRestart.entries), /R2/);
	});
});

test("R9: ordinary reviewer dispatch receives the findings contract and prior open findings", async () => {
	await withIsolatedRuntimeEnv(async (cwd) => {
		const changeKey = reviewChangeKey(cwd);
		const branch: Record<string, unknown>[] = [{
			type: "custom",
			id: "ledger-seed",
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
		const host = await startRuntimeHost(cwd, {
			branch,
			activeTools: ["read", "edit", "write", "bash", "subagent"],
		});
		await startPrompt(host, "Implement feature");
		await host.fire("tool_result", {
			toolName: "write",
			input: { path: "src/app.ts", content: "export const app = 1;\n" },
			isError: false,
		});
		const input = { role: "reviewer", task: "Review the change" };
		await host.fire("tool_call", {
			toolName: "subagent",
			toolCallId: "tc-r9-continuity",
			input,
		});
		assert.match(input.task, /## Machine-readable findings/);
		assert.match(input.task, /supportingEvidence/);
		assert.match(input.task, /Earlier findings for this change/);
		assert.match(input.task, /R2 \[P1\] Null check missing/);
		assert.match(input.task, /revision: rev-1/);
	});
});

test("Ticket 01: commit/PR gate override clears overridden gate state so next read-only settle does not re-block", async () => {
	await withIsolatedRuntimeEnv(async (cwd) => {
		const host = await startRuntimeHost(cwd, {
			activeTools: ["read", "edit", "write", "bash", "subagent"],
		});
		await startPrompt(host, "Implement feature");

		const now = Date.now();
		host.pi.events.emit(ORCHESTRATION_EVENTS.runSettled, {
			runId: "run-coder-commit",
			role: "coder",
			status: "completed",
			startedAt: now,
			finishedAt: now + 10,
			activitySummary: {
				editedFiles: [{ path: "src/feature.ts", changedLines: 10, lastEditAt: now + 2 }],
				passedCommands: [],
			},
		});

		const blockedCommit = (await host.fire("tool_call", {
			toolName: "bash",
			toolCallId: "tc-commit-blocked",
			input: { command: 'git commit -m "wip"' },
		})) as { block?: boolean; reason?: string } | undefined;
		assert.equal(blockedCommit?.block, true, "commit must be blocked while completion gate is pending");

		await host.fire("input", { text: "/gate override allow wip commit", source: "interactive" });
		const allowedCommit = (await host.fire("tool_call", {
			toolName: "bash",
			toolCallId: "tc-commit-allowed",
			input: { command: 'git commit -m "wip"' },
		})) as { block?: boolean } | undefined;
		assert.equal(allowedCommit?.block, undefined, "override must allow commit");

		await startPrompt(host, "Summarize current status");
		const nextSettle = await fireBoundary(host);
		assert.equal(nextSettle.continue, false, "next read-only settle must not re-block after commit gate override");
		assert.equal(
			nextSettle.entries.some((e) => (e as { customType?: string }).customType === "orchestrator-delegation-gate"),
			false,
		);
	});
});

test("Ticket 01: live-runs settle override does NOT clear dirty test/review state", async () => {
	await withIsolatedRuntimeEnv(async (cwd) => {
		const host = await startRuntimeHost(cwd, {
			activeTools: ["read", "edit", "write", "bash", "subagent"],
		});
		await startPrompt(host, "Work with background run");

		const now = Date.now();
		host.pi.events.emit(ORCHESTRATION_EVENTS.runSettled, {
			runId: "run-coder-dirty",
			role: "coder",
			status: "completed",
			startedAt: now,
			finishedAt: now + 10,
			activitySummary: {
				editedFiles: [{ path: "src/dirty.ts", changedLines: 10, lastEditAt: now + 2 }],
				passedCommands: [],
			},
		});

		host.pi.events.emit(ORCHESTRATION_EVENTS.runStarted, {
			runId: "live-worker-bg",
			role: "explore",
			status: "running",
			at: now + 20,
		});

		await host.fire("input", { text: "/gate override settle while background explore runs", source: "interactive" });
		const liveOverridden = await fireBoundary(host);
		assert.equal(liveOverridden.continue, false, "live-runs settle override must allow current settle");

		// Once live worker settles, dirty test/review state must still be armed
		host.pi.events.emit(ORCHESTRATION_EVENTS.runSettled, {
			runId: "live-worker-bg",
			role: "explore",
			status: "completed",
			startedAt: now + 20,
			finishedAt: now + 30,
		});

		const afterLiveSettle = await fireBoundary(host);
		assert.equal(afterLiveSettle.continue, true, "dirty test/review state must remain armed after live-runs override");
		assert.ok(
			afterLiveSettle.entries.some((e) => (e as { customType?: string }).customType === "orchestrator-delegation-gate"),
		);
	});
});

test("Ticket 03 (cross-repo cd): runtime clears dirty state on cd <repoB> && verify and cd <repoB> && git add -A && git commit", async () => {
	await withIsolatedRuntimeEnv(async (root) => {
		const repoA = path.join(root, "repo-a");
		const repoB = path.join(root, "repo b");
		await mkdir(path.join(repoA, ".git"), { recursive: true });
		await mkdir(path.join(repoB, ".git"), { recursive: true });
		await mkdir(path.join(repoB, "src"), { recursive: true });
		await writeFile(path.join(repoB, "src", "app.ts"), "export const x = 1;\n");

		const host = await startRuntimeHost(repoA, { role: "parent" });
		await host.fire("before_agent_start", { prompt: "fix bug in repo b" });

		// Edit a file in repoB while session cwd is repoA
		await host.fire("tool_result", {
			toolName: "edit",
			toolCallId: "edit-b-1",
			input: { path: path.join(repoB, "src", "app.ts"), oldText: "x = 1", newText: "x = 2" },
			isError: false,
		});

		// Commit in repoB before running tests is blocked by tests gate
		const blockedBeforeTest = (await host.fire("tool_call", {
			toolName: "bash",
			toolCallId: "commit-before-test",
			input: { command: `cd "${repoB}" && git add -A && git commit -m "msg"` },
		})) as { block?: boolean } | undefined;
		assert.equal(blockedBeforeTest?.block, true);

		// Run verification in repoB via leading cd
		await host.fire("tool_call", {
			toolName: "bash",
			toolCallId: "verify-b",
			input: { command: `cd "${repoB}" && node --test` },
		});
		await host.fire("tool_result", {
			toolName: "bash",
			toolCallId: "verify-b",
			input: { command: `cd "${repoB}" && node --test` },
			isError: false,
		});

		// Mutating chained commit remains blocked
		const blockedMutateCommit = (await host.fire("tool_call", {
			toolName: "bash",
			toolCallId: "mutate-commit-b",
			input: { command: `cd "${repoB}" && echo x > a && git commit -m "msg"` },
		})) as { block?: boolean } | undefined;
		assert.equal(blockedMutateCommit?.block, true);

		// Clean cd + git add + git commit is allowed and clears dirty state on tool_result
		const allowedCommit = (await host.fire("tool_call", {
			toolName: "bash",
			toolCallId: "commit-b",
			input: { command: `cd "${repoB}" && git add -A && git commit -m "msg"` },
		})) as { block?: boolean } | undefined;
		assert.notEqual(allowedCommit?.block, true);

		await host.fire("tool_result", {
			toolName: "bash",
			toolCallId: "commit-b",
			input: { command: `cd "${repoB}" && git add -A && git commit -m "msg"` },
			isError: false,
		});

		// Settle gate should now pass cleanly
		const settleRes = await host.fire("agent_before_settle", { outcome: "completed" });
		assert.equal((settleRes as { continue?: boolean } | undefined)?.continue, undefined);
	});
});

test("Ticket 02 runtime: overwriting an existing non-doc file via write records pre-write net diff lines in dirtyReviewLines", async () => {
	await withIsolatedRuntimeEnv(async (cwd) => {
		await mkdir(path.join(cwd, "src"), { recursive: true });
		const target = path.join(cwd, "src", "large.ts");
		const baseLines = Array.from({ length: 100 }, (_, i) => `export const x${i} = ${i};`);
		await writeFile(target, baseLines.join("\n") + "\n", "utf8");

		const host = await startRuntimeHost(cwd);
		await startPrompt(host, "Update src/large.ts");

		// Read file first
		await host.fire("tool_call", { toolName: "read", toolCallId: "r-1", input: { path: "src/large.ts" } });
		await host.fire("tool_result", {
			toolName: "read",
			toolCallId: "r-1",
			input: { path: "src/large.ts" },
			isError: false,
			content: [],
		});

		const updated = [...baseLines, "export const x100 = 100;", "export const x101 = 101;"].join("\n") + "\n";
		const callRes = await host.fire("tool_call", {
			toolName: "write",
			toolCallId: "w-1",
			input: { path: "src/large.ts", content: updated },
		});
		assert.equal(callRes, undefined);

		// Simulate disk overwrite before tool_result fires
		await writeFile(target, updated, "utf8");
		await host.fire("tool_result", {
			toolName: "write",
			toolCallId: "w-1",
			input: { path: "src/large.ts", content: updated },
			isError: false,
			content: [],
		});

		await host.runCommand("delegation", "--json");
		const snapshot = JSON.parse(String(host.messages.at(-1)?.message.content ?? "{}")) as {
			state: { dirtyReviewLines: number; reviewRequired: boolean; editedLinesThisTurn: number };
		};
		assert.equal(snapshot.state.editedLinesThisTurn, 2);
		assert.equal(snapshot.state.dirtyReviewLines, 2);
		assert.equal(snapshot.state.reviewRequired, false);
	});
});

test("security-reviewer regression: parent write during !direct turn records pre-write changed lines in dirtyReviewLines", async () => {
	await withIsolatedRuntimeEnv(async (cwd) => {
		await mkdir(path.join(cwd, "src"), { recursive: true });
		const target = path.join(cwd, "src", "feature.ts");
		const initial = ["export const a = 1;", "export const b = 2;"].join("\n") + "\n";
		await writeFile(target, initial, "utf8");

		const host = await startRuntimeHost(cwd);
		await startPrompt(host, "!direct Update src/feature.ts");

		const updated = [
			"export const a = 1;",
			"export const b = 2;",
			"export const c = 3;",
			"export const d = 4;",
			"export const e = 5;",
		].join("\n") + "\n";

		const callRes = await host.fire("tool_call", {
			toolName: "write",
			toolCallId: "w-direct-1",
			input: { path: "src/feature.ts", content: updated },
		});
		assert.equal(callRes, undefined);

		// Simulate disk overwrite before tool_result fires
		await writeFile(target, updated, "utf8");
		await host.fire("tool_result", {
			toolName: "write",
			toolCallId: "w-direct-1",
			input: { path: "src/feature.ts", content: updated },
			isError: false,
			content: [],
		});

		await host.runCommand("delegation", "--json");
		const snapshot = JSON.parse(String(host.messages.at(-1)?.message.content ?? "{}")) as {
			state: { dirtyReviewLines: number };
		};
		assert.equal(snapshot.state.dirtyReviewLines, 3);
	});
});

test("RB-3 / AC-3: warn mode emits no automatic review nudges on settle or commit", async () => {
	await withIsolatedRuntimeEnv(
		async (cwd) => {
			await mkdir(path.join(cwd, "src"), { recursive: true });
			const host = await startRuntimeHost(cwd);
			await host.fire("session_start", {});

			await host.fire("before_agent_start", { prompt: "Edit three files" });
			for (const name of ["a.ts", "b.ts", "c.ts"]) {
				const target = path.join(cwd, "src", name);
				await writeFile(target, "export const x = 1;\n", "utf8");
				await host.fire("tool_result", {
					toolName: "write",
					toolCallId: `w-${name}`,
					input: { path: `src/${name}`, content: "export const x = 1;\n" },
					isError: false,
					content: [],
				});
			}

			// Mark tests verified so only reviewRequired would remain
			await host.fire("tool_result", {
				toolName: "bash",
				toolCallId: "t-1",
				input: { command: "node --test" },
				isError: false,
				content: [{ type: "text", text: "ok" }],
			});

			host.notifications.length = 0;
			const commitResult = await host.fire("tool_call", {
				toolName: "bash",
				toolCallId: "git-commit-1",
				input: { command: "git commit -m 'test'" },
			});
			assert.equal(commitResult, undefined);
			assert.equal(
				host.notifications.some((n) => n.type === "warning" && /review/i.test(n.message)),
				false,
				"warn mode must not emit review nudges on commit",
			);

			const settleResult = (await host.fire("agent_before_settle", { outcome: "completed" })) as
				| { continue?: boolean }
				| undefined;
			assert.equal(settleResult?.continue, undefined);
			assert.equal(
				host.notifications.some((n) => n.type === "warning" && /review/i.test(n.message)),
				false,
				"warn mode must not emit review nudges on settle",
			);
		},
		{ delegationEnv: "warn" },
	);
});

test("RB-3 / AC-3: enforce mode does not re-fire completion blocks on subsequent Q&A prompts without mutations", async () => {
	await withIsolatedRuntimeEnv(
		async (cwd) => {
			await mkdir(path.join(cwd, "src"), { recursive: true });
			const host = await startRuntimeHost(cwd);
			await host.fire("session_start", {});

			// Turn 1: edit a file, arming testsRequired
			await host.fire("before_agent_start", { prompt: "Implement src/a.ts" });
			await writeFile(path.join(cwd, "src", "a.ts"), "export const a = 1;\n", "utf8");
			await host.fire("tool_result", {
				toolName: "write",
				toolCallId: "w-a",
				input: { path: "src/a.ts", content: "export const a = 1;\n" },
				isError: false,
				content: [],
			});

			const editSettle = (await host.fire("agent_before_settle", { outcome: "completed" })) as
				| { continue?: boolean }
				| undefined;
			assert.equal(editSettle?.continue, true, "edit turn should enforce completion gate");

			// Turn 2: Q&A prompt with no file mutations
			await host.fire("before_agent_start", { prompt: "What does src/a.ts export?" });
			await host.fire("tool_result", {
				toolName: "read",
				toolCallId: "r-a",
				input: { path: "src/a.ts" },
				isError: false,
				content: [],
			});

			const qaSettle = (await host.fire("agent_before_settle", { outcome: "completed" })) as
				| { continue?: boolean }
				| undefined;
			assert.equal(
				qaSettle?.continue,
				undefined,
				"Q&A turn without file mutations must not re-fire completion blocks",
			);
		},
		{ delegationEnv: "enforce" },
	);
});

test("RB-3 / RB-4 runtime: tool_result extracts toolResultText(event.content) and child runSettled propagates skippedCount into reviewer evidence bundle", async () => {
	await withIsolatedRuntimeEnv(async (cwd) => {
		const host = await startRuntimeHost(cwd, {
			activeTools: ["read", "edit", "write", "bash", "subagent"],
		});
		await startPrompt(host, "Implement and test feature");

		// 1. Simulate child coder editing 3 files and running a test command with skippedCount
		const now = Date.now() - 1_000;
		host.pi.events.emit(ORCHESTRATION_EVENTS.runSettled, {
			runId: "run-child-skipped",
			role: "coder",
			status: "completed",
			cwd,
			startedAt: now,
			finishedAt: now + 10,
			activitySummary: {
				editedFiles: [
					{ path: "src/a.ts", changedLines: 10, lastEditAt: now + 2 },
					{ path: "src/b.ts", changedLines: 10, lastEditAt: now + 3 },
					{ path: "src/c.ts", changedLines: 10, lastEditAt: now + 4 },
				],
				passedCommands: [{ command: "go test ./...", at: now + 8, skippedCount: 2 }],
			},
		});

		// 2. Also simulate parent bash tool_result with multi-block array content (toolResultText)
		await host.fire("tool_result", {
			toolName: "bash",
			toolCallId: "tc-pytest-skipped",
			input: { command: "pytest tests/" },
			isError: false,
			content: [
				{ type: "text", text: "running..." },
				{ type: "text", text: "5 passed, 3 skipped in 0.4s" },
			],
		});

		// 3. Non-test prose in tool_result must NOT add a skipped-test warning
		await host.fire("tool_result", {
			toolName: "bash",
			toolCallId: "tc-pytest-prose",
			input: { command: "pytest tests/clean.py" },
			isError: false,
			content: [{ type: "text", text: "Skipped 3 files (cached)\n=== 5 passed in 0.1s ===" }],
		});

		// 4. Reviewer dispatch must receive both skipped-test warnings in the injected evidence bundle
		const reviewInput = { role: "reviewer", task: "Review the changes" };
		await host.fire("tool_call", {
			toolName: "subagent",
			toolCallId: "tc-review",
			input: reviewInput,
		});
		assert.match(reviewInput.task, /Skipped-test warnings:/);
		assert.match(reviewInput.task, /go test \.\/\.\.\.: 2 skipped/);
		assert.match(reviewInput.task, /pytest tests\/: 3 skipped/);
		assert.doesNotMatch(reviewInput.task, /clean\.py: 3 skipped/);
	});
});

test("RB-6 runtime: reconcileBashSnapshot batches multiple git mutations and excludes gitignored and untracked .jsonl files", async () => {
	await withIsolatedRuntimeEnv(async (cwd) => {
		await mkdir(path.join(cwd, "src"), { recursive: true });
		await mkdir(path.join(cwd, "logs"), { recursive: true });
		execFileSync("git", ["init", "-q"], { cwd });
		execFileSync("git", ["config", "user.email", "test@example.com"], { cwd });
		execFileSync("git", ["config", "user.name", "Test User"], { cwd });
		await writeFile(path.join(cwd, ".gitignore"), "logs/ignored.ts\n");
		await writeFile(path.join(cwd, "src", "a.ts"), "export const a = 1;\n");
		await writeFile(path.join(cwd, "src", "b.ts"), "export const b = 1;\n");
		execFileSync("git", ["add", ".gitignore", "src/a.ts", "src/b.ts"], { cwd });
		execFileSync("git", ["commit", "-q", "-m", "init"], { cwd });

		const host = await startRuntimeHost(cwd, {
			activeTools: ["read", "edit", "write", "bash", "subagent"],
		});
		await startPrompt(host, "Update multiple files via bash");

		// Pre-bash snapshot
		await host.fire("tool_call", {
			toolName: "bash",
			toolCallId: "tc-bash-batch",
			input: { command: "echo mutate" },
		});

		// Simulate bash modifying 2 tracked .ts files, 1 new .ts file, 1 gitignored .ts file, and 1 untracked .jsonl
		await writeFile(path.join(cwd, "src", "a.ts"), "export const a = 2;\nexport const a2 = 3;\n");
		await writeFile(path.join(cwd, "src", "b.ts"), "export const b = 2;\nexport const b2 = 3;\n");
		await writeFile(path.join(cwd, "src", "c.ts"), "export const c = 1;\n");
		await writeFile(path.join(cwd, "logs", "ignored.ts"), "export const ig = 1;\n");
		await writeFile(path.join(cwd, "logs", "untracked.jsonl"), '{"event":"run"}\n');

		await host.fire("tool_result", {
			toolName: "bash",
			toolCallId: "tc-bash-batch",
			input: { command: "echo mutate" },
			isError: false,
			content: "done",
		});

		// Verify reviewer evidence bundle includes only the 3 .ts files, not ignored.ts or untracked.jsonl
		const reviewInput = { role: "reviewer", task: "Review changes" };
		await host.fire("tool_call", {
			toolName: "subagent",
			toolCallId: "tc-review-batch",
			input: reviewInput,
		});
		assert.match(reviewInput.task, /src\/a\.ts/);
		assert.match(reviewInput.task, /src\/b\.ts/);
		assert.match(reviewInput.task, /src\/c\.ts/);
		assert.doesNotMatch(reviewInput.task, /ignored\.ts/);
		assert.doesNotMatch(reviewInput.task, /untracked\.jsonl/);
	});
});

test("Ticket 01 runtime (RB-1 / AC-1 & AC-2): reconcileBashSnapshot and edit/write exclude build, cache, and lockfile artifacts while tracking package.json and tsconfig.json", async () => {
	await withIsolatedRuntimeEnv(async (cwd) => {
		await mkdir(path.join(cwd, "src"), { recursive: true });
		execFileSync("git", ["init", "-q"], { cwd });
		execFileSync("git", ["config", "user.email", "test@example.com"], { cwd });
		execFileSync("git", ["config", "user.name", "Test User"], { cwd });
		await writeFile(path.join(cwd, "src", "app.ts"), "export const app = 1;\n");
		await writeFile(path.join(cwd, "package.json"), '{"name":"demo","version":"1.0.0"}\n');
		await writeFile(path.join(cwd, "tsconfig.json"), '{"compilerOptions":{"strict":true}}\n');
		execFileSync("git", ["add", "src/app.ts", "package.json", "tsconfig.json"], { cwd });
		execFileSync("git", ["commit", "-q", "-m", "init"], { cwd });

		const host = await startRuntimeHost(cwd, {
			activeTools: ["read", "edit", "write", "bash", "subagent"],
			registerSettleGate: true,
		});
		await startPrompt(host, "Run build and check artifacts");

		// Pre-bash snapshot
		await host.fire("tool_call", {
			toolName: "bash",
			toolCallId: "tc-bash-build",
			input: { command: "npm run build" },
		});

		// Simulate bash writing build, cache, and lockfile artifacts
		for (const rel of [
			"dist/bundle.js",
			"build/out.js",
			".next/server/page.js",
			"out/main.js",
			"coverage/summary.json",
			"node_modules/.vite/vitest/results.json",
			".cache/state.json",
			"tsconfig.tsbuildinfo",
			"package-lock.json",
			"pnpm-lock.yaml",
			"yarn.lock",
		]) {
			const full = path.join(cwd, rel);
			await mkdir(path.dirname(full), { recursive: true });
			await writeFile(full, "// generated\n".repeat(30));
		}

		await host.fire("tool_result", {
			toolName: "bash",
			toolCallId: "tc-bash-build",
			input: { command: "npm run build" },
			isError: false,
			content: "build ok",
		});

		// Also verify direct write/edit to excluded artifacts does not arm gates
		await host.fire("tool_result", {
			toolName: "write",
			toolCallId: "tc-write-dist",
			input: { path: "dist/extra.ts", content: "export const x = 1;\n".repeat(20) },
			isError: false,
			content: "ok",
		});

		// Settle gate must NOT block when only excluded artifacts were touched
		const settleArtifactsOnly = (await host.fire("agent_before_settle", {
			outcome: "completed",
			entries: [],
		})) as { continue?: boolean; entries?: Array<{ customType?: string }> } | undefined;
		assert.notEqual(settleArtifactsOnly?.continue, true);
		assert.equal(
			(settleArtifactsOnly?.entries ?? []).some((e) => e.customType === "orchestrator-delegation-gate"),
			false,
		);

		// Now mutate reviewable config JSON via bash and verify it IS tracked
		await host.fire("tool_call", {
			toolName: "bash",
			toolCallId: "tc-bash-config",
			input: { command: "echo update-config" },
		});
		await writeFile(
			path.join(cwd, "package.json"),
			JSON.stringify({ name: "demo", version: "1.0.1", scripts: { test: "node --test" } }, null, 2) + "\n",
		);
		await writeFile(
			path.join(cwd, "tsconfig.json"),
			JSON.stringify({ compilerOptions: { strict: true, target: "ES2022" } }, null, 2) + "\n",
		);
		await host.fire("tool_result", {
			toolName: "bash",
			toolCallId: "tc-bash-config",
			input: { command: "echo update-config" },
			isError: false,
			content: "updated",
		});

		const reviewInput = { role: "reviewer", task: "Review config changes" };
		await host.fire("tool_call", {
			toolName: "subagent",
			toolCallId: "tc-review-config",
			input: reviewInput,
		});
		assert.match(reviewInput.task, /package\.json/);
		assert.match(reviewInput.task, /tsconfig\.json/);
		assert.doesNotMatch(reviewInput.task, /dist\/bundle\.js/);
		assert.doesNotMatch(reviewInput.task, /package-lock\.json/);
	});
});

test("Ticket 04 runtime (RB-4 / AC-6): compound && verify command clears tests gate when zero source files mutate, rejects ||/;, and re-arms on source mutation via reconcileBashSnapshot", async () => {
	await withIsolatedRuntimeEnv(async (cwd) => {
		await mkdir(path.join(cwd, "src"), { recursive: true });
		execFileSync("git", ["init", "-q"], { cwd });
		execFileSync("git", ["config", "user.email", "test@example.com"], { cwd });
		execFileSync("git", ["config", "user.name", "Test User"], { cwd });
		await writeFile(path.join(cwd, "src", "app.ts"), "export const app = 1;\n");
		execFileSync("git", ["add", "src/app.ts"], { cwd });
		execFileSync("git", ["commit", "-q", "-m", "init"], { cwd });

		const host = await startRuntimeHost(cwd, {
			activeTools: ["read", "edit", "write", "bash", "subagent"],
			registerSettleGate: true,
		});
		await startPrompt(host, "Implement small fix");

		// 1. Mutate 1 source file (under review threshold) so only [tests] gate is armed
		await host.fire("tool_call", { toolName: "read", input: { path: "src/app.ts" } });
		await host.fire("tool_result", {
			toolName: "edit",
			toolCallId: "tc-edit-1",
			input: { path: "src/app.ts", oldText: "app = 1", newText: "app = 2" },
			isError: false,
			content: "ok",
		});

		const settleBeforeVerify = (await host.fire("agent_before_settle", {
			outcome: "completed",
			entries: [],
		})) as { continue?: boolean } | undefined;
		assert.equal(settleBeforeVerify?.continue, true, "tests gate blocks before verification");

		// 2. Compound && verify command with zero source mutations (plus excluded dist/ write) clears [tests]
		await host.fire("tool_call", {
			toolName: "bash",
			toolCallId: "tc-bash-compound-ok",
			input: { command: "npm test && curl -sf http://127.0.0.1:5175/" },
		});
		await mkdir(path.join(cwd, "dist"), { recursive: true });
		await writeFile(path.join(cwd, "dist", "bundle.js"), "// built\n");
		await host.fire("tool_result", {
			toolName: "bash",
			toolCallId: "tc-bash-compound-ok",
			input: { command: "npm test && curl -sf http://127.0.0.1:5175/" },
			isError: false,
			content: "7/7 tests passed",
		});

		const settleAfterCompoundOk = (await host.fire("agent_before_settle", {
			outcome: "completed",
			entries: [],
		})) as { continue?: boolean } | undefined;
		assert.notEqual(settleAfterCompoundOk?.continue, true, "compound && verify with zero source mutations clears tests gate");

		// 3. Re-arm tests gate and verify unsafe || and ; chains remain rejected
		for (const [idx, badCmd] of ["npm test || true", "npm test; echo ok"].entries()) {
			await startPrompt(host, `Edit and try ${badCmd}`);
			await host.fire("tool_result", {
				toolName: "edit",
				toolCallId: `tc-edit-bad-${idx}`,
				input: { path: "src/app.ts", oldText: `app = ${idx + 2}`, newText: `app = ${idx + 3}` },
				isError: false,
				content: "ok",
			});
			await host.fire("tool_call", {
				toolName: "bash",
				toolCallId: `tc-bad-${badCmd}`,
				input: { command: badCmd },
			});
			await host.fire("tool_result", {
				toolName: "bash",
				toolCallId: `tc-bad-${badCmd}`,
				input: { command: badCmd },
				isError: false,
				content: "ok",
			});
			const settleAfterBad = (await host.fire("agent_before_settle", {
				outcome: "completed",
				entries: [],
			})) as { continue?: boolean } | undefined;
			assert.equal(settleAfterBad?.continue, true, `${badCmd} must not clear tests gate`);
		}

		// 4. Compound && command that mutates a testable source file leaves testsVerified = false via reconcileBashSnapshot (now + 1)
		await startPrompt(host, "Try mutating compound command");
		await host.fire("tool_call", {
			toolName: "bash",
			toolCallId: "tc-bash-compound-mutate",
			input: { command: "npm test && echo ok" },
		});
		await writeFile(path.join(cwd, "src", "app.ts"), "export const app = 5;\n// mutated\n");
		await host.fire("tool_result", {
			toolName: "bash",
			toolCallId: "tc-bash-compound-mutate",
			input: { command: "npm test && echo ok" },
			isError: false,
			content: "tests passed then mutated src/app.ts",
		});

		const settleAfterMutate = (await host.fire("agent_before_settle", {
			outcome: "completed",
			entries: [],
		})) as { continue?: boolean } | undefined;
		assert.equal(settleAfterMutate?.continue, true, "reconcileBashSnapshot (now + 1) re-arms tests gate on source mutation");

		// Also verify redirected mutation command leaves testsVerified = false
		await startPrompt(host, "Try redirected compound command");
		await host.fire("tool_call", {
			toolName: "bash",
			toolCallId: "tc-bash-compound-redirect",
			input: { command: 'npm test && echo "// x" >> src/app.ts' },
		});
		await writeFile(path.join(cwd, "src", "app.ts"), "export const app = 5;\n// mutated\n// x\n");
		await host.fire("tool_result", {
			toolName: "bash",
			toolCallId: "tc-bash-compound-redirect",
			input: { command: 'npm test && echo "// x" >> src/app.ts' },
			isError: false,
			content: "ok",
		});
		const settleAfterRedirect = (await host.fire("agent_before_settle", {
			outcome: "completed",
			entries: [],
		})) as { continue?: boolean } | undefined;
		assert.equal(settleAfterRedirect?.continue, true, "redirected compound command leaves tests gate armed");
	});
});

test("Ticket 01 (RB-2 / RB-3): runtime enforces per-cwd review-in-flight across dispatch, run-started, session_switch reset, and run-settled", async () => {
	await withIsolatedRuntimeEnv(async (root) => {
		const repoA = path.join(root, "repo-a");
		const repoB = path.join(root, "repo-b");
		await mkdir(path.join(repoA, "src"), { recursive: true });
		await mkdir(path.join(repoB, "src"), { recursive: true });
		await writeFile(path.join(repoA, "src", "a.ts"), "export const a = 1;\n");
		await writeFile(path.join(repoB, "src", "b.ts"), "export const b = 1;\n");

		const host = await startRuntimeHost(repoA);
		await startPrompt(host, "Implement feature in repo-a and repo-b");

		// 1. Dispatch reviewer for repoA (pending until run-started / tool_execution_end)
		const firstRepoA = (await host.fire("tool_call", {
			toolName: "subagent",
			toolCallId: "tc-rev-a",
			input: { role: "reviewer", cwd: repoA, task: "Review PR #1 in repo A" },
		})) as { block?: boolean; reason?: string } | undefined;
		assert.notEqual(firstRepoA?.block, true);

		// 2. Second reviewer for repoA while first is pending -> blocked with review-in-flight
		const dupRepoAWhilePending = (await host.fire("tool_call", {
			toolName: "subagent",
			toolCallId: "tc-rev-a-dup",
			input: { role: "reviewer", cwd: repoA, task: "Review PR #1 in repo A" },
		})) as { block?: boolean; reason?: string } | undefined;
		assert.equal(dupRepoAWhilePending?.block, true);
		assert.match(dupRepoAWhilePending?.reason ?? "", /already pending or running/i);

		// 3. Reviewer for repoB while repoA is pending -> allowed!
		const firstRepoB = (await host.fire("tool_call", {
			toolName: "subagent",
			toolCallId: "tc-rev-b",
			input: { role: "reviewer", cwd: repoB, task: "Review PR #2 in repo B" },
		})) as { block?: boolean; reason?: string } | undefined;
		assert.notEqual(firstRepoB?.block, true);

		// 4. Transition repoA and repoB to live via run-started
		publishOrchestrationEvent(host.pi, ORCHESTRATION_EVENTS.runStarted, {
			runId: "run-rev-a",
			status: "running",
			role: "reviewer",
			cwd: repoA,
			at: 100,
		});
		publishOrchestrationEvent(host.pi, ORCHESTRATION_EVENTS.runStarted, {
			runId: "run-rev-b",
			status: "running",
			role: "reviewer",
			cwd: repoB,
			at: 101,
		});
		await host.fire("tool_execution_end", { toolName: "subagent", toolCallId: "tc-rev-a" });
		await host.fire("tool_execution_end", { toolName: "subagent", toolCallId: "tc-rev-b" });

		// 5. session_start resets session state while preserving live review cwdKeys
		await host.fire("session_start", {});
		await startPrompt(host, "Implement next feature after switch");

		const dupRepoAAfterReset = (await host.fire("tool_call", {
			toolName: "subagent",
			toolCallId: "tc-rev-a-after-reset",
			input: { role: "reviewer", cwd: repoA, task: "Review PR #1 in repo A" },
		})) as { block?: boolean; reason?: string } | undefined;
		assert.equal(dupRepoAAfterReset?.block, true);

		// Settle repoB, then verify repoB is allowed while repoA is still live-blocked
		publishOrchestrationEvent(host.pi, ORCHESTRATION_EVENTS.runSettled, {
			runId: "run-rev-b",
			status: "failed",
			role: "reviewer",
			cwd: repoB,
			startedAt: 101,
			finishedAt: 110,
		});
		const relaunchRepoB = (await host.fire("tool_call", {
			toolName: "subagent",
			toolCallId: "tc-rev-b-relaunch",
			input: { role: "reviewer", cwd: repoB, task: "Review PR #2 in repo B" },
		})) as { block?: boolean; reason?: string } | undefined;
		assert.notEqual(relaunchRepoB?.block, true);

		// Clean up repoA and repoB
		publishOrchestrationEvent(host.pi, ORCHESTRATION_EVENTS.runSettled, {
			runId: "run-rev-a",
			status: "failed",
			role: "reviewer",
			cwd: repoA,
			startedAt: 100,
			finishedAt: 120,
		});
		await host.fire("tool_execution_end", { toolName: "subagent", toolCallId: "tc-rev-b-relaunch" });
		const relaunchRepoA = (await host.fire("tool_call", {
			toolName: "subagent",
			toolCallId: "tc-rev-a-relaunch",
			input: { role: "reviewer", cwd: repoA, task: "Review PR #1 in repo A" },
		})) as { block?: boolean; reason?: string } | undefined;
		assert.notEqual(relaunchRepoA?.block, true);
	});
});

test("R9 runtime: settling an A reviewer after a switch restores persisted branch B blockers without restart", async () => {
	await withIsolatedRuntimeEnv(async (cwd) => {
		const git = (...args: string[]) => execFileSync("git", args, { cwd, stdio: "ignore" });
		git("init");
		git("config", "user.email", "test@example.com");
		git("config", "user.name", "Test");
		await writeFile(path.join(cwd, "app.ts"), "export const value = 1;\n");
		git("add", "app.ts");
		git("commit", "-m", "init");
		git("checkout", "-b", "branch-a");
		const keyA = reviewChangeKey(cwd);
		git("checkout", "-b", "branch-b");
		const keyB = reviewChangeKey(cwd);
		assert.notEqual(keyA, keyB);
		git("checkout", "branch-a");

		const branch: Record<string, unknown>[] = [{
			type: "custom",
			id: "branch-b-ledger",
			customType: REVIEW_FINDINGS_ENTRY_TYPE,
			data: {
				version: 1,
				changeKey: keyB,
				findings: [{
					id: "B-P1",
					changeKey: keyB,
					severity: "P1",
					summary: "Branch B persisted blocker",
					evidence: "app.ts:1",
					revision: "rev-b",
					disposition: "open",
					firstSeenAt: 1,
					updatedAt: 1,
				}],
			},
		}];
		// Session initializes on branch A, restoring only A's ledger.
		const host = await startRuntimeHost(cwd, {
			branch,
			activeTools: ["read", "edit", "write", "bash", "subagent"],
		});
		await startPrompt(host, "Implement and review src/app.ts");

		const now = Date.now();
		// Dispatch a reviewer while on branch A so its change identity is pinned to A.
		host.pi.events.emit(ORCHESTRATION_EVENTS.runStarted, {
			runId: "rev-on-branch-a",
			status: "running",
			role: "reviewer",
			cwd,
			at: now,
		});
		// The worktree switches to branch B before the reviewer settles.
		git("checkout", "branch-b");
		assert.equal(reviewChangeKey(cwd), keyB);
		host.pi.events.emit(ORCHESTRATION_EVENTS.runSettled, {
			runId: "rev-on-branch-a",
			role: "reviewer",
			status: "completed",
			cwd,
			startedAt: now,
			finishedAt: now + 10,
			report: { status: "ok", summary: "Branch A review is clean", revision: "rev-a" },
		});

		const blocked = await fireBoundary(host);
		assert.equal(blocked.continue, true, "persisted branch B blocker must block without a restart");
		assert.match(JSON.stringify(blocked.entries), /B-P1/);
	});
});

test("R9 runtime: runStarted reviewChangeKey pins settlement to the dispatch branch after a branch switch", async () => {
	await withIsolatedRuntimeEnv(async (cwd) => {
		const git = (...args: string[]) => execFileSync("git", args, { cwd, stdio: "ignore" });
		git("init");
		git("config", "user.email", "test@example.com");
		git("config", "user.name", "Test");
		await writeFile(path.join(cwd, "app.ts"), "export const value = 1;\n");
		git("add", "app.ts");
		git("commit", "-m", "init");
		git("checkout", "-b", "branch-a");
		const keyA = reviewChangeKey(cwd);
		git("checkout", "-b", "branch-b");
		const keyB = reviewChangeKey(cwd);
		assert.notEqual(keyA, keyB);

		const branch: Record<string, unknown>[] = [];
		const host = await startRuntimeHost(cwd, {
			branch,
			activeTools: ["read", "edit", "write", "bash", "subagent"],
		});
		await startPrompt(host, "Implement and review src/app.ts");

		const now = Date.now();
		// The dispatch captured branch A before asynchronous preparation; by the
		// time run-started arrives the worktree is already on branch B.
		host.pi.events.emit(ORCHESTRATION_EVENTS.runStarted, {
			runId: "rev-pinned-branch-a",
			status: "running",
			role: "reviewer",
			cwd,
			reviewChangeKey: keyA,
			at: now,
		});
		assert.equal(reviewChangeKey(cwd), keyB);
		host.pi.events.emit(ORCHESTRATION_EVENTS.runSettled, {
			runId: "rev-pinned-branch-a",
			role: "reviewer",
			status: "completed",
			cwd,
			startedAt: now,
			finishedAt: now + 10,
			report: {
				status: "blocked",
				summary: "Branch A blocker",
				revision: "rev-a",
				findings: [{
					id: "A-PINNED-P1",
					severity: "P1",
					summary: "Branch A pinned blocker",
					evidence: "app.ts:1",
					revision: "rev-a",
					disposition: "open",
				}],
			},
		});

		const ledgerEntries = branch.filter(
			(entry) => entry.customType === REVIEW_FINDINGS_ENTRY_TYPE,
		);
		const entryA = ledgerEntries.find(
			(entry) => (entry.data as { changeKey?: string }).changeKey === keyA,
		);
		assert.ok(entryA, "review ledger must persist the finding against the dispatch branch");
		assert.match(JSON.stringify(entryA.data), /A-PINNED-P1/);
		const entryB = ledgerEntries.find(
			(entry) => (entry.data as { changeKey?: string }).changeKey === keyB,
		);
		assert.equal(
			JSON.stringify(entryB?.data ?? {}).includes("A-PINNED-P1"),
			false,
			"settlement branch must not receive the dispatch branch's finding",
		);
	});
});



test("R9 runtime: replayed reviewer settlement after a branch switch and reload cannot alter the destination branch", async () => {
	await withIsolatedRuntimeEnv(async (cwd) => {
		const git = (...args: string[]) => execFileSync("git", args, { cwd, stdio: "ignore" });
		git("init");
		git("config", "user.email", "test@example.com");
		git("config", "user.name", "Test");
		await writeFile(path.join(cwd, "app.ts"), "export const value = 1;\n");
		git("add", "app.ts");
		git("commit", "-m", "init");
		git("checkout", "-b", "branch-a");
		const keyA = reviewChangeKey(cwd);
		git("checkout", "-b", "branch-b");
		const keyB = reviewChangeKey(cwd);
		assert.notEqual(keyA, keyB);
		const persistedB = mergeReviewFindings([], {
			status: "blocked",
			findings: [{
				id: "R2",
				severity: "P1",
				summary: "Destination B blocker",
				evidence: "branch B evidence",
				revision: "rev-b",
				disposition: "open",
			}],
		}, { changeKey: keyB, revision: "rev-b", now: 1, runId: "run-b-open" });
		const branch: Record<string, unknown>[] = [{
			type: "custom",
			id: "persisted-b",
			customType: REVIEW_FINDINGS_ENTRY_TYPE,
			data: serializeReviewFindings(keyB, persistedB),
		}];
		git("checkout", "branch-a");
		const host = await startRuntimeHost(cwd, {
			branch,
			activeTools: ["read", "edit", "write", "bash", "subagent"],
		});
		await startPrompt(host, "Implement and review src/app.ts");

		const now = Date.now();
		const runId = "rev-fix-branch-a";
		host.pi.events.emit(ORCHESTRATION_EVENTS.runStarted, {
			runId,
			status: "running",
			role: "reviewer",
			cwd,
			at: now,
		});
		// The worktree switches to the destination branch before the reviewer settles.
		git("checkout", "branch-b");
		const settlement = {
			runId,
			role: "reviewer",
			status: "completed" as const,
			cwd,
			startedAt: now + 1,
			finishedAt: now + 2,
			report: {
				status: "ok",
				summary: "fixed branch A",
				revision: "rev-a2",
				findings: [{
					id: "R2",
					severity: "P1",
					summary: "Source A blocker",
					evidence: "branch A evidence",
					supportingEvidence: "regression test passes",
					revision: "rev-a2",
					disposition: "fixed",
				}],
			},
		};
		host.pi.events.emit(ORCHESTRATION_EVENTS.runSettled, settlement);
		const blocked = await fireBoundary(host);
		assert.equal(blocked.continue, true, "destination branch blocker must block after settlement");
		assert.match(JSON.stringify(blocked.entries), /Destination B blocker/);
		const persistedBCount = () =>
			branch.filter(
				(entry) =>
					entry.customType === REVIEW_FINDINGS_ENTRY_TYPE &&
					(entry.data as { changeKey?: string }).changeKey === keyB,
			).length;
		const afterFirst = persistedBCount();

		// Re-delivery of the branch-A settlement must be ignored before branch
		// refresh or persistence can apply its fix to branch B's same-id finding.
		host.pi.events.emit(ORCHESTRATION_EVENTS.runSettled, settlement);
		assert.equal(persistedBCount(), afterFirst, "replayed settlement must not persist branch state");
		const stillBlocked = await fireBoundary(host);
		assert.equal(stillBlocked.continue, true, "replayed settlement must not clear destination blockers");
		assert.match(JSON.stringify(stillBlocked.entries), /Destination B blocker/);

		// Reloading the extension session keeps the settled-run marker so the
		// same replay still cannot alter the destination branch.
		await host.fire("session_start", {});
		await startPrompt(host, "What changed?");
		host.pi.events.emit(ORCHESTRATION_EVENTS.runSettled, settlement);
		assert.equal(persistedBCount(), afterFirst, "replayed settlement after reload must not persist");
		const afterReload = await fireBoundary(host);
		assert.equal(afterReload.continue, true, "destination blockers must survive replay after reload");
		assert.match(JSON.stringify(afterReload.entries), /Destination B blocker/);
	});
});


test("R9 runtime: legacy deferred labels renew through explicit acceptance and survive restart", async () => {
	await withIsolatedRuntimeEnv(async (cwd) => {
		const changeKey = reviewChangeKey(cwd);
		const branch: Record<string, unknown>[] = [{
			type: "custom",
			id: "legacy-deferred",
			customType: REVIEW_FINDINGS_ENTRY_TYPE,
			data: {
				version: 1,
				changeKey,
				findings: [{
					id: "R2",
					changeKey,
					severity: "P1",
					summary: "Legacy prose acceptance",
					evidence: "src/app.ts:10",
					revision: "rev-1",
					disposition: "deferred",
					supportingEvidence: "user mentioned R2 in prose",
					acceptedBy: "user",
					firstSeenAt: 1,
					updatedAt: 2,
				}],
			},
		}];
		const host = await startRuntimeHost(cwd, {
			branch,
			activeTools: ["read", "edit", "write", "bash", "subagent"],
		});
		await startPrompt(host, "What changed?");
		const blocked = await fireBoundary(host);
		assert.equal(blocked.continue, true, "ambiguous legacy deferred label must be renewed, not trusted");
		assert.match(JSON.stringify(blocked.entries), /R2/);
		await host.fire("input", {
			text: "/gate override --accept-findings R2 -- renewed explicit acceptance",
			source: "interactive",
		});
		assert.equal((await fireBoundary(host)).continue, false, "renewed explicit acceptance settles");
		const renewed = branch.filter((entry) => entry.customType === REVIEW_FINDINGS_ENTRY_TYPE).at(-1);
		const renewedData = renewed?.data as {
			version?: number;
			findings?: Array<Record<string, unknown>>;
		};
		assert.equal(renewedData.version, 2);
		assert.equal(renewedData.findings?.[0]?.disposition, "deferred");
		assert.equal(renewedData.findings?.[0]?.acceptanceProvenance, "explicit-user-acceptance");

		const restarted = await startRuntimeHost(cwd, {
			branch,
			activeTools: ["read", "edit", "write", "bash", "subagent"],
		});
		await startPrompt(restarted, "What changed?");
		assert.equal(
			(await fireBoundary(restarted)).continue,
			false,
			"renewed deferred acceptance persists across restart",
		);
	});
});

test("W3-R1 strict delegation settlement: opt-in controller reuses settlement, binds exact candidate and keeps warn defaults", async () => {
	const {
		DEFAULT_DELEGATION_CONFIG,
		createDelegationState,
		evaluateCompletionGate,
	} = await import("../../orchestrator/delegation.ts");
	const { createStrictClosureController } = await import("../../orchestrator/strict-closure.ts");
	assert.equal(DEFAULT_DELEGATION_CONFIG.mode, "warn");
	assert.equal(DEFAULT_DELEGATION_CONFIG.adaptiveGuidance, false);

	const changeKey = "strict-delegation-change";
	const candidateA = "candidate-delegation-A";
	const state = createDelegationState();
	state.reviewChangeKey = changeKey;
	state.reviewRequired = true;
	state.reviewVerified = false;
	state.dirtyReviewFiles.add("src/app.ts");
	const config = { ...DEFAULT_DELEGATION_CONFIG };
	const controller = createStrictClosureController({ changeKey, candidateId: candidateA, now: () => 100 });

	assert.equal(controller.pinReviewer({
		runId: "strict-run-1",
		candidateId: candidateA,
		role: "reviewer",
		reviewer: "independent-security-reviewer",
		independent: true,
	}).ok, true);
	const blocked = controller.settleDelegation({
		state,
		config,
		payload: {
			runId: "strict-run-1",
			status: "completed",
			role: "reviewer",
			cwd: "/tmp/strict-delegation",
			startedAt: 1,
			finishedAt: 2,
			report: {
				status: "blocked",
				summary: "blocking finding",
				revision: candidateA,
				findings: [{
					id: "SD-1",
					severity: "P1",
					summary: "Strict finding",
					evidence: "src/app.ts:1",
					revision: "rev-original",
					disposition: "open",
				}],
			},
		},
	});
	assert.equal(blocked.accepted, true);
	assert.equal(blocked.blocking, true);
	assert.equal(state.strictClosureActive, true);
	assert.equal(state.strictClosureBlocking, true);
	assert.ok(evaluateCompletionGate(state, config).pending.includes("code-review"));

	assert.equal(controller.pinReviewer({
		runId: "strict-run-2",
		candidateId: candidateA,
		role: "reviewer",
		reviewer: "independent-security-reviewer",
		independent: true,
	}).ok, true);
	const closed = controller.settleDelegation({
		state,
		config,
		payload: {
			runId: "strict-run-2",
			status: "completed",
			role: "reviewer",
			cwd: "/tmp/strict-delegation",
			startedAt: 3,
			finishedAt: 4,
			report: {
				status: "ok",
				summary: "fixed",
				revision: candidateA,
				findings: [{
					id: "SD-1",
					severity: "P1",
					summary: "Strict finding",
					evidence: "src/app.ts:1",
					revision: "rev-original",
					disposition: "fixed",
					supportingEvidence: "focused tests pass",
				}],
			},
		},
	});
	assert.equal(closed.accepted, true);
	assert.equal(closed.ready, true);
	assert.equal(state.strictClosureBlocking, false);
	const closedFinding = state.reviewFindings.find((item) => item.id === "SD-1")!;
	assert.equal(closedFinding.disposition, "fixed");
	assert.equal(closedFinding.candidateId, candidateA);
	assert.equal(closedFinding.closureProvenance?.runId, "strict-run-2");
	assert.deepEqual(evaluateCompletionGate(state, config).pending, []);
	assert.equal(controller.isSignedOff(), true);

	// Later mutation invalidates closure; an incomplete settlement on the new candidate fails closed.
	controller.setCandidate("candidate-delegation-B", 50);
	assert.equal(controller.pinReviewer({
		runId: "strict-run-3",
		candidateId: "candidate-delegation-B",
		role: "reviewer",
		reviewer: "independent-security-reviewer",
		independent: true,
	}).ok, true);
	const timedOut = controller.settleDelegation({
		state,
		config,
		payload: {
			runId: "strict-run-3",
			status: "completed",
			role: "reviewer",
			cwd: "/tmp/strict-delegation",
			startedAt: 5,
			finishedAt: 6,
			report: {
				status: "ok",
				summary: "fixed on old candidate",
				revision: "candidate-delegation-B",
				findings: [{
					id: "SD-1",
					severity: "P1",
					summary: "Strict finding",
					evidence: "src/app.ts:1",
					revision: "rev-original",
					disposition: "fixed",
					supportingEvidence: "earlier candidate proof",
				}],
			},
		},
		timedOut: true,
	});
	assert.equal(timedOut.accepted, false);
	assert.equal(timedOut.blocking, true);
	assert.equal(state.strictClosureBlocking, true);
	assert.equal(state.reviewFindings.find((item) => item.id === "SD-1")?.disposition, "open");
	assert.equal(state.reviewVerified, false);
	assert.ok(evaluateCompletionGate(state, config).pending.includes("code-review"));
	assert.equal(controller.isSignedOff(), false);
});
