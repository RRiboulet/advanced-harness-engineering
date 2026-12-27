// Targeted public regressions for security-review findings:
// - Finding 10: extension-originated `/gate override` must not activate a
//   user override (actual installed SDK sendUserMessage + fake extension host).
// - Generated review prompt context is bounded to <= 4000 characters when the
//   orchestrator adds many pending file paths / prior findings, without
//   truncating the original user task.

import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { test } from "node:test";

import {
	createAgentSession,
	DefaultResourceLoader,
	ModelRuntime,
	SessionManager,
	SettingsManager,
	type AgentSession,
	type ExtensionUIContext,
} from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";

import orchestratorExtension from "../../orchestrator/index.ts";
import {
	classifyTurn,
	createDelegationState,
	DEFAULT_DELEGATION_CONFIG,
	DELEGATION_ENV,
	evaluateCompletionGate,
	formatReviewEvidenceBundle,
	REVIEW_EVIDENCE_HEADER,
	recordChildSettled,
	recordFileMutation,
	recordPassedCommand,
	resetTurnState,
} from "../../orchestrator/delegation.ts";
import { GATE_OVERRIDE_ENTRY_TYPE, GATE_VERSION } from "../../orchestrator/gate.ts";
import { createFakeHost, type FakeHost } from "./fake-pi.ts";
import { withEnv } from "./helpers.ts";

const MAX_GENERATED_TASK = 4_000;
const SENTINEL = "uce-remediation-synthetic-secret-9c62";

function overrideAudits(host: FakeHost): Record<string, unknown>[] {
	return host.appended
		.filter((entry) => entry.customType === GATE_OVERRIDE_ENTRY_TYPE)
		.map((entry) => entry.data as Record<string, unknown>);
}

async function withTempWorkspace<T>(fn: (workspace: { root: string; cwd: string; sessionFile: string }) => Promise<T>): Promise<T> {
	const root = await mkdtemp(path.join(tmpdir(), "uce-gate-review-remediation-"));
	const cwd = path.join(root, "repo");
	const agentDir = path.join(root, "agent");
	const sessionFile = path.join(agentDir, "parent.jsonl");
	try {
		await mkdir(cwd, { recursive: true });
		await mkdir(agentDir, { recursive: true });
		return await withEnv(
			{
				PI_CODING_AGENT_DIR: agentDir,
				PI_TODO_PATH: path.join(root, "todos"),
				PI_ALLOW_CAPABILITIES: undefined,
				PI_SUBAGENT_CAPABILITIES: undefined,
				PI_ORCHESTRATOR_ROLE: undefined,
				PI_SUBAGENT_CHILD: undefined,
				PI_SUBAGENT_RPC: undefined,
				PI_ORCHESTRATOR_DELEGATION: undefined,
				PI_ORCHESTRATOR_DELEGATION_CONFIG: undefined,
			},
			() => fn({ root, cwd, sessionFile }),
		);
	} finally {
		await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
}

async function writeOpenTodoGate(cwd: string, todosDir: string): Promise<void> {
	await mkdir(path.join(cwd, ".pi"), { recursive: true });
	await writeFile(
		path.join(cwd, ".pi", "orchestrator.json"),
		JSON.stringify({ version: 1, block: { openTodos: true } }),
		"utf8",
	);
	await mkdir(todosDir, { recursive: true });
	await writeFile(
		path.join(todosDir, "todo-1.md"),
		`${JSON.stringify({ id: "todo-1", title: "pending work", status: "open" })}\n`,
		"utf8",
	);
}

function minimalUi(): ExtensionUIContext {
	const base = {
		select: async () => undefined,
		confirm: async () => false,
		input: async () => undefined,
		editor: async () => undefined,
		notify: () => undefined,
		getEditorText: () => "",
	};
	return new Proxy(base, {
		get(target, property: keyof typeof base | string) {
			if (property in target) return target[property as keyof typeof base];
			return () => undefined;
		},
	}) as unknown as ExtensionUIContext;
}

async function startActualSdkSession(cwd: string, agentDir: string): Promise<{
	session: AgentSession;
	errors: unknown[];
	dispose: () => Promise<void>;
}> {
	const settings = SettingsManager.inMemory({
		cacheWarming: "off",
		retry: { enabled: false },
		compaction: { enabled: false },
	});
	const modelRuntime = await ModelRuntime.create({
		authPath: path.join(agentDir, "auth.json"),
		modelsPath: null,
		allowModelNetwork: false,
		refreshOnCreate: false,
	});
	const faux = fauxProvider({
		models: [{ id: "offline-remediation", contextWindow: 100_000, maxTokens: 4_096 }],
		tokensPerSecond: 1_000_000,
	});
	modelRuntime.registerNativeProvider(faux.provider);
	faux.setResponses([() => fauxAssistantMessage("ok")]);
	const resourceLoader = new DefaultResourceLoader({
		cwd,
		agentDir,
		settingsManager: settings,
		extensionFactories: [orchestratorExtension as never],
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		noContextFiles: true,
		systemPrompt: "OFFLINE STABLE SYSTEM PREFIX",
	});
	await resourceLoader.reload();
	const { session, extensionsResult } = await createAgentSession({
		cwd,
		agentDir,
		model: faux.getModel(),
		thinkingLevel: "off",
		modelRuntime,
		resourceLoader,
		sessionManager: SessionManager.inMemory(cwd, { id: "uce-gate-sdk" }),
		settingsManager: settings,
		tools: ["bash"],
	});
	assert.deepEqual(extensionsResult.errors, [], "the actual SDK loads the production extension");
	const errors: unknown[] = [];
	await session.bindExtensions({
		uiContext: minimalUi(),
		mode: "rpc",
		onError: (error) => errors.push(error),
	});
	return {
		session,
		errors,
		dispose: async () => {
			session.dispose();
			await modelRuntime.settleCredentialWrites();
		},
	};
}

test("Finding 10: actual SDK extension sendUserMessage cannot activate /gate override or audit it as user activation", async () => {
	await withTempWorkspace(async ({ cwd, sessionFile }) => {
		const agentDir = path.dirname(sessionFile);
		await writeOpenTodoGate(cwd, process.env.PI_TODO_PATH!);
		const { session, errors, dispose } = await startActualSdkSession(cwd, agentDir);
		try {
			// The installed SDK routes `sendUserMessage(..., expandPromptTemplates: true)`
			// through extension-command dispatch. `/gate` must remain user-input-only
			// so extension input is rejected before any command handler can arm an override.
			await session.sendUserMessage("/gate override extension-sdk bypass", { expandPromptTemplates: true });
			await new Promise((resolve) => setTimeout(resolve, 25));

			const afterExtension = session.sessionManager
				.getBranch()
				.filter((entry) => entry.type === "custom" && entry.customType === GATE_OVERRIDE_ENTRY_TYPE);
			assert.equal(afterExtension.length, 0, "extension input must not create a user override audit entry");

			// Explicit interactive/RPC user input still activates the one-shot soft override.
			await session.prompt("/gate override genuine user activation");
			const audits = session.sessionManager
				.getBranch()
				.filter((entry) => entry.type === "custom" && entry.customType === GATE_OVERRIDE_ENTRY_TYPE);
			assert.equal(audits.length, 1);
			const data = audits[0]!.data as Record<string, unknown>;
			assert.equal(data.activatedBy, "user");
			assert.equal(data.scope, "soft-workflow");
			assert.match(String(data.reason), /genuine user activation/);
			assert.deepEqual(errors, [], "no extension errors");
		} finally {
			await dispose();
		}
	});
});

test("Finding 10: extension-sourced /gate override is handled without arming; interactive and rpc sources still activate once", async () => {
	await withTempWorkspace(async ({ cwd, sessionFile }) => {
		const branch: Record<string, unknown>[] = [];
		const host = createFakeHost({
			sessionId: "session:uce-gate-remediation",
			sessionFile,
			cwd,
			hasUI: true,
			trusted: true,
			mode: "rpc",
			branch,
		});
		const append = host.pi.appendEntry.bind(host.pi);
		host.pi.appendEntry = (customType: string, data?: unknown) => {
			append(customType, data);
			branch.push({ type: "custom", id: `entry-${branch.length}`, customType, data: structuredClone(data) });
		};
		orchestratorExtension(host.pi, { role: "parent" } as never);
		await host.fire("session_start", {});
		await writeOpenTodoGate(cwd, process.env.PI_TODO_PATH!);

		assert.equal(host.commands.has("gate"), false, "/gate is dispatched through the source-aware input hook");

		const extensionResult = await host.fire("input", {
			text: "/gate override extension source bypass",
			source: "extension",
		});
		assert.deepEqual(extensionResult, { action: "handled" });
		assert.equal(overrideAudits(host).length, 0, "extension input must not arm or audit a grant");
		const firstBlock = (await host.fire("agent_before_settle", {
			outcome: "completed",
			entries: [],
		})) as { continue?: boolean };
		assert.equal(firstBlock?.continue, true, "the soft gate still blocks after extension input");

		const rpcResult = await host.fire("input", {
			text: "/gate override explicit rpc activation",
			source: "rpc",
		});
		assert.deepEqual(rpcResult, { action: "handled" });
		const audits = overrideAudits(host);
		assert.equal(audits.length, 1);
		assert.equal(audits[0]!.activatedBy, "user");
		assert.equal(audits[0]!.version, GATE_VERSION);
		assert.equal(audits[0]!.scope, "soft-workflow");
		assert.match(String(audits[0]!.reason), /explicit rpc activation/);
		const settled = (await host.fire("agent_before_settle", {
			outcome: "completed",
			entries: [],
		})) as { continue?: boolean };
		assert.notEqual(settled?.continue, true, "one explicit user override settles the soft gate once");

		const statusResult = await host.fire("input", { text: "/gate --json", source: "interactive" });
		assert.deepEqual(statusResult, { action: "handled" });
		const report = String(host.messages.at(-1)?.message.content ?? "");
		const parsed = JSON.parse(report) as { verdict?: { override?: { reason?: string } } };
		assert.equal(parsed.verdict?.override?.reason, "explicit rpc activation");
	});
});

test("generated review evidence bundle is bounded to 4000 chars for many long pending files and commands", () => {
	const longPath = (index: number) => `src/${"very-long-directory-name/".repeat(12)}file-${index}-${"x".repeat(120)}.ts`;
	const files = Array.from({ length: 80 }, (_, index) => longPath(index));
	const commands = Array.from({ length: 40 }, (_, index) => `node --test ${"path/".repeat(30)}test-${index}.test.ts`);
	const diffStat = Array.from({ length: 200 }, (_, index) => ` src/file-${index}.ts | 123 ${"+++---".repeat(5)}`).join("\n");

	const bundle = formatReviewEvidenceBundle({
		changedFiles: files,
		changedLines: 9_999,
		verifiedCommands: commands,
		skippedTestWarnings: Array.from({ length: 30 }, (_, index) => `warning-${index}-${"w".repeat(80)}`),
		diffStat,
	});

	assert.ok(bundle.startsWith(REVIEW_EVIDENCE_HEADER));
	assert.ok(bundle.length <= MAX_GENERATED_TASK, `bundle length ${bundle.length} must be bounded`);
	assert.match(bundle, /truncated|more file|more command/i, "bounded bundle states what was omitted");
	assert.equal(bundle.includes(SENTINEL), false);

	const small = formatReviewEvidenceBundle({
		changedFiles: ["src/a.ts"],
		changedLines: 3,
		verifiedCommands: ["node --test a.test.ts"],
		diffStat: " src/a.ts | 3 ++-",
	});
	assert.ok(small.length <= MAX_GENERATED_TASK);
	assert.match(small, /### Session-edited files \(1, ~3 changed lines\)/);
});

test("completion gate generated security-reviewer task with many pending paths and prior findings stays bounded", () => {
	const cfg = { ...DEFAULT_DELEGATION_CONFIG, mode: "enforce" as const };
	const state = createDelegationState();
	resetTurnState(state, classifyTurn("Implement security-sensitive change", cfg));

	const longPath = (index: number) => `src/${"nested-directory/".repeat(40)}pending-${index}-${"a".repeat(120)}.ts`;
	for (let index = 0; index < 60; index += 1) {
		recordFileMutation(state, cfg, longPath(index), 40, 100 + index);
	}
	recordPassedCommand(state, cfg, "npm test", 500);
	recordChildSettled(state, cfg, {
		runId: "review-1",
		status: "completed",
		role: "security-reviewer",
		startedAt: 510,
		finishedAt: 520,
		report: {
			status: "blocked",
			summary: "prior blocking findings",
			unresolved: Array.from({ length: 12 }, (_, index) => `Finding-${index} ${"f".repeat(80)}`),
		},
	});
	for (let index = 0; index < 60; index += 1) {
		recordFileMutation(state, cfg, longPath(index), 5, 600 + index);
	}
	recordPassedCommand(state, cfg, "npm test", 900);

	const gate = evaluateCompletionGate(state, cfg);
	assert.deepEqual(gate.pending, ["code-review"]);
	assert.match(gate.reason, /security-reviewer/i);
	const taskMatch = gate.reason.match(/security-reviewer", task: "([\s\S]*)"/);
	assert.ok(taskMatch, "gate reason contains the generated security-reviewer task");
	const generatedTask = taskMatch[1]!;
	assert.ok(
		generatedTask.length <= MAX_GENERATED_TASK,
		`generated security-reviewer task length ${generatedTask.length} must be bounded`,
	);
	assert.ok(gate.reason.length <= MAX_GENERATED_TASK, `gate reason length ${gate.reason.length} must be bounded`);
	assert.match(generatedTask, /Verify prior blocking review findings|security review/i);
	assert.match(generatedTask, /\.\.\.|more|truncated/i);

	// Small pending context keeps existing usable wording intact.
	const smallState = createDelegationState();
	resetTurnState(smallState, classifyTurn("Audit security auth feature", cfg));
	recordFileMutation(smallState, cfg, "src/handler.ts", 10, 10);
	recordPassedCommand(smallState, cfg, "npm test", 20);
	recordChildSettled(smallState, cfg, {
		runId: "review-small",
		status: "completed",
		role: "security-reviewer",
		startedAt: 30,
		finishedAt: 40,
		report: { status: "blocked", summary: "bug", unresolved: ["Validate empty payload"] },
	});
	recordFileMutation(smallState, cfg, "src/handler.ts", 3, 50);
	recordPassedCommand(smallState, cfg, "npm test", 60);
	const smallGate = evaluateCompletionGate(smallState, cfg);
	assert.match(
		smallGate.reason,
		/security-reviewer", task: "Verify prior blocking review findings \(F-[0-9a-f]{12} \[P[0-3]\] Validate empty payload\) are resolved in the delta files: src\/handler\.ts"/,
	);
});

test("runtime review handoff bounds generated context and preserves the original user task", async () => {
	await withTempWorkspace(async ({ cwd, sessionFile }) => {
		const branch: Record<string, unknown>[] = [];
		const host = createFakeHost({
			sessionId: "session:uce-review-bound",
			sessionFile,
			cwd,
			hasUI: true,
			trusted: true,
			mode: "rpc",
			branch,
		});
		let activeTools = ["read", "edit", "write", "bash", "subagent"];
		Object.assign(host.pi, {
			getActiveTools: () => [...activeTools],
			setActiveTools: (names: string[]) => {
				activeTools = [...names];
			},
			getAllTools: () =>
				activeTools.map((name) => ({ name, description: `${name} tool`, parameters: { type: "object", properties: {} } })),
			getThinkingLevel: () => "medium",
			registerMessageRenderer: () => undefined,
			registerEntryRenderer: () => undefined,
		});
		const append = host.pi.appendEntry.bind(host.pi);
		host.pi.appendEntry = (customType: string, data?: unknown) => {
			append(customType, data);
			branch.push({ type: "custom", id: `entry-${branch.length}`, customType, data: structuredClone(data) });
		};
		await withEnv({ [DELEGATION_ENV]: "enforce" }, async () => {
			orchestratorExtension(host.pi, { role: "parent" } as never);
			await host.fire("session_start", {});
			await host.fire("before_agent_start", {
				messageType: "user",
				prompt: "Implement feature",
				systemPrompt: "base",
				systemPromptOptions: { sections: {} },
			});

			const longPath = (index: number) => `src/${"nested-segment/".repeat(16)}file-${index}-${"z".repeat(100)}.ts`;
			for (let index = 0; index < 40; index += 1) {
				await host.fire("tool_result", {
					toolName: "write",
					toolCallId: `write-${index}`,
					input: { path: longPath(index), content: "const x = 1;\n".repeat(20) },
					isError: false,
				});
			}

			const originalTask = `Audit the pending security-sensitive change ${SENTINEL}`;
			const input = { role: "security-reviewer", task: originalTask };
			const result = await host.fire("tool_call", {
				toolName: "subagent",
				toolCallId: "tc-review-bound",
				input,
			});
			assert.equal(result, undefined);
			assert.ok(input.task.startsWith(originalTask), "the original user task is preserved intact");
			assert.ok(input.task.includes(REVIEW_EVIDENCE_HEADER), "bounded generated context is still attached");
			assert.ok(input.task.length <= MAX_GENERATED_TASK, `runtime review task length ${input.task.length} must be bounded`);
			assert.equal(input.task.includes(SENTINEL), true, "the original task sentinel is preserved");

			const longOriginalTask = `Audit ${SENTINEL} ${"q".repeat(4_200)}`;
			const longInput = { role: "security-reviewer", task: longOriginalTask };
			await host.fire("tool_call", {
				toolName: "subagent",
				toolCallId: "tc-review-long-original",
				input: longInput,
			});
			assert.equal(longInput.task, longOriginalTask, "generated context yields to the original user task");
		});
	});
});
