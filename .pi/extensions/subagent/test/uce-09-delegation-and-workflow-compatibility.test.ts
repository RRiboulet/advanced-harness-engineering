import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { test } from "node:test";

import orchestratorExtension from "../../orchestrator/index.ts";
import { CONTEXT_DELTA_MESSAGE_TYPE, type ContextDelta } from "../../orchestrator/context-delta.ts";
import {
	DELEGATION_CONFIG_ENV,
	DELEGATION_ENV,
} from "../../orchestrator/delegation.ts";
import { resolveRepoPolicyContext, WORKER_LAUNCH_ENV, type WorkerLaunchRecord } from "../../orchestrator/events.ts";
import { WORKLOG_TOOL } from "../../orchestrator/worklog-runtime.ts";
import { createSubagentExtension } from "../index.ts";
import reviewExtension from "../../review.ts";
import sessionCostExtension from "../../session-cost/index.ts";
import { createFakeHost, type FakeHost } from "./fake-pi.ts";
import { createFakeRpcSpawner } from "./rpc-harness.ts";
import { waitFor, withEnv } from "./helpers.ts";
import { withHarness } from "./lifecycle-harness.ts";

const WORKFLOW_ENTRY = "orchestrator-policy-skill-workflow";
const DELEGATION_STATUS_MESSAGE_TYPE = "orchestrator-delegation-status";

function blocked(value: unknown): value is { block: true; reason?: string } {
	return value !== null && typeof value === "object" && (value as { block?: unknown }).block === true;
}

async function fireToolCall(host: FakeHost, payload: Record<string, unknown>): Promise<unknown> {
	const event = { type: "tool_call", ...payload };
	let result: unknown;
	for (const handler of host.handlers.get("tool_call") ?? []) {
		const value = await handler(event, host.ctx);
		if (value !== undefined) result = value;
		if (blocked(value)) return value;
	}
	return result;
}

async function startPrompt(host: FakeHost, prompt: string): Promise<void> {
	await host.fire("input", { text: prompt, source: "interactive" });
	await host.fire("before_agent_start", {
		type: "before_agent_start",
		messageType: "user",
		prompt,
		systemPrompt: "base system prompt",
		systemPromptOptions: { sections: {} },
	});
	await host.fire("turn_start", { turnIndex: 0 });
}

function delegationModePayloads(host: FakeHost): Record<string, unknown>[] {
	return host.messages.flatMap((entry) => {
		if (entry.message.customType !== CONTEXT_DELTA_MESSAGE_TYPE) return [];
		const delta = (entry.message.details as { delta?: ContextDelta } | undefined)?.delta;
		if (delta?.kind !== "mode") return [];
		const payload = delta.payload as Record<string, unknown>;
		return typeof payload.directBypass === "boolean" ? [payload] : [];
	});
}

function lastDirectBypass(host: FakeHost): boolean | undefined {
	const payload = delegationModePayloads(host).at(-1);
	assert.ok(payload, "expected a delegation mode context delta");
	return payload.directBypass as boolean;
}

function execIn(cwd: string) {
	return async (
		command: string,
		args: string[],
		options: { cwd?: string; timeout?: number; maxBuffer?: number } = {},
	) => {
		try {
			const stdout = execFileSync(command, args, {
				cwd: options.cwd ?? cwd,
				encoding: "utf8",
				timeout: options.timeout,
				maxBuffer: options.maxBuffer ?? 1024 * 1024,
				stdio: ["ignore", "pipe", "pipe"],
			});
			return { stdout, stderr: "", code: 0, killed: false, truncated: false };
		} catch (error) {
			const failure = error as {
				stdout?: string | Buffer;
				stderr?: string | Buffer;
				status?: number;
				killed?: boolean;
			};
			return {
				stdout: String(failure.stdout ?? ""),
				stderr: String(failure.stderr ?? ""),
				code: typeof failure.status === "number" ? failure.status : 1,
				killed: Boolean(failure.killed),
				truncated: false,
			};
		}
	};
}

function prepareHostPi(host: FakeHost, activeTools: string[]): void {
	let currentActive = [...activeTools];
	Object.assign(host.pi, {
		getFlag: () => undefined,
		getActiveTools: () => [...currentActive],
		setActiveTools: (names: string[]) => {
			currentActive = [...names];
		},
		getThinkingLevel: () => "medium",
		registerMessageRenderer: () => undefined,
		registerEntryRenderer: () => undefined,
	});
}

const BASE_ENV = {
	PI_CODING_AGENT_DIR: undefined as string | undefined,
	[DELEGATION_CONFIG_ENV]: undefined,
	[DELEGATION_ENV]: undefined,
	PI_ALLOW_CAPABILITIES: undefined,
	PI_SUBAGENT_CAPABILITIES: undefined,
	PI_SUBAGENT_CHILD: undefined,
	PI_TMUX_SUBAGENT_CHILD: undefined,
	PI_ORCHESTRATOR_ROLE: undefined,
};

interface TempWorkspace {
	root: string;
	cwd: string;
	agentDir: string;
}

async function withWorkspace<T>(
	prefix: string,
	fn: (workspace: TempWorkspace) => Promise<T>,
	env: Record<string, string | undefined> = {},
): Promise<T> {
	const root = await mkdtemp(path.join(tmpdir(), prefix));
	const cwd = path.join(root, "repo");
	const agentDir = path.join(root, "agent");
	try {
		await mkdir(cwd, { recursive: true });
		await mkdir(agentDir, { recursive: true });
		return await withEnv({ ...BASE_ENV, PI_CODING_AGENT_DIR: agentDir, ...env }, () => fn({ root, cwd, agentDir }));
	} finally {
		await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
}

async function startParentHost(
	workspace: TempWorkspace,
	options: {
		hasUI?: boolean;
		mode?: "tui" | "rpc" | "json" | "print";
		activeTools?: string[];
		policyRole?: string;
		select?: (title: string, choices: string[]) => Promise<string | undefined> | string | undefined;
		branch?: Record<string, unknown>[];
	} = {},
): Promise<FakeHost> {
	const branch = options.branch ?? [];
	const host = createFakeHost({
		sessionId: "session:uce09-parent",
		sessionFile: path.join(workspace.agentDir, "parent.jsonl"),
		cwd: workspace.cwd,
		hasUI: options.hasUI ?? true,
		trusted: true,
		mode: options.mode,
		branch,
		model: { provider: "example", id: "parent/model" },
	});
	prepareHostPi(host, options.activeTools ?? ["read", "bash", "edit", "write", "subagent", "codemode"]);
	const append = host.pi.appendEntry.bind(host.pi);
	host.pi.appendEntry = (customType: string, data?: unknown) => {
		append(customType, data);
		branch.push({ type: "custom", id: `entry-${branch.length}`, customType, data: structuredClone(data) });
	};
	if (options.select) host.ctx.ui.select = options.select as never;
	orchestratorExtension(host.pi, {
		role: "parent",
		...(options.policyRole ? { policyRole: options.policyRole } : {}),
	} as never);
	await host.fire("session_start", {});
	return host;
}

async function createWorkerHost(
	workspace: TempWorkspace,
	launch: WorkerLaunchRecord,
): Promise<FakeHost> {
	const host = createFakeHost({
		sessionId: launch.runId,
		sessionFile: path.join(workspace.agentDir, `worker-${launch.runId}.jsonl`),
		cwd: workspace.cwd,
		hasUI: true,
		trusted: true,
		mode: "rpc",
	});
	host.ctx.ui.select = async () => undefined;
	await withEnv(
		{
			PI_SUBAGENT_CHILD: "1",
			PI_SUBAGENT_RPC: "1",
			PI_SUBAGENT_ROLE: launch.role,
			[WORKER_LAUNCH_ENV]: JSON.stringify(launch),
		},
		async () => {
			prepareHostPi(host, [...launch.tools]);
			createSubagentExtension({})(host.pi);
			await host.fire("session_start", {});
		},
	);
	return host;
}

function workerLaunch(workspace: TempWorkspace, overrides: Partial<WorkerLaunchRecord> = {}): WorkerLaunchRecord {
	const repo = resolveRepoPolicyContext(workspace.cwd);
	return {
		parentSessionId: "session:uce09-parent",
		workerId: "worker:uce09",
		runId: "run:uce09",
		taskId: "task:uce09",
		repoId: repo.id,
		repoPolicyFile: repo.filePath,
		role: "coder",
		mode: "implement",
		tools: ["read", "bash", "write", "edit"],
		integrations: ["local", "git"],
		capabilityCeiling: ["git:push"],
		policyVersion: 1,
		...overrides,
	};
}

test("UCE-09 off/warn/enforce change only workflow routing while sensitive approval stays identical", async () => {
	await withWorkspace("uce09-modes-", async (workspace) => {
		const prompts: { title: string; choices: string[]; mode: string }[] = [];
		let currentMode = "off";
		const host = await startParentHost(workspace, {
			select: async (title, choices) => {
				prompts.push({ title, choices, mode: currentMode });
				return "Deny";
			},
		});
		try {
			for (const mode of ["off", "warn", "enforce"] as const) {
				currentMode = mode;
				await host.runCommand("delegation", mode);
				await startPrompt(host, "Implement the compatibility fixture");

				const beforeViolation = host.notifications.length;
				const violation = await fireToolCall(host, {
					toolName: "subagent",
					toolCallId: `call:mode:${mode}:missing-role`,
					input: { task: "run a delegated fixture task" },
				});
				const newWarnings = host.notifications
					.slice(beforeViolation)
					.filter((entry) => entry.type === "warning")
					.map((entry) => entry.message);
				if (mode === "enforce") {
					assert.ok(blocked(violation), "enforce blocks the workflow violation");
					assert.match(violation.reason ?? "", /role/i);
				} else if (mode === "warn") {
					assert.equal(violation, undefined, "warn allows the workflow violation");
					assert.ok(newWarnings.some((message) => /role/i.test(message)), "warn advises about the violation");
				} else {
					assert.equal(violation, undefined, "off allows the workflow violation");
					assert.equal(newWarnings.length, 0, "off emits no workflow warning");
				}

				const beforePrompts = prompts.length;
				const push = await fireToolCall(host, {
					toolName: "bash",
					toolCallId: `call:mode:${mode}:push`,
					input: { command: "git push origin main" },
				});
				assert.ok(blocked(push), `${mode}: sensitive push requires approval`);
				assert.equal(prompts.length, beforePrompts + 1, `${mode}: exactly one central approval prompt`);
				const prompt = prompts.at(-1)!;
				assert.match(prompt.title, /git:push/, `${mode}: prompt names the capability`);
				assert.deepEqual(prompt.choices, ["Allow once", "Allow for session", "Deny"]);
				assert.match(push.reason ?? "", /approval/i, `${mode}: denial is the same approval rule`);
				await host.fire("agent_settled", { aborted: false });
			}
			assert.deepEqual(prompts.map((entry) => entry.mode), ["off", "warn", "enforce"]);
		} finally {
			await host.fire("session_shutdown", {});
		}
	});
});

test("UCE-09 !direct changes only the delegation cap and leaves every non-delegation ceiling intact in all modes", async () => {
	for (const mode of ["off", "warn", "enforce"] as const) {
		await withWorkspace(
			`uce09-direct-${mode}-`,
			async (workspace) => {
				await mkdir(path.join(workspace.cwd, ".pi"), { recursive: true });
				await writeFile(
					path.join(workspace.cwd, ".pi", "permissions.json"),
					JSON.stringify({
						version: 1,
						rules: [
							{
								id: "rule:uce09-deny-edit",
								effect: "deny",
								duration: "persistent",
								toolId: "edit",
							},
						],
					}),
					"utf8",
				);
				await writeFile(
					path.join(workspace.cwd, ".pi", "orchestrator.json"),
					JSON.stringify({ version: 1, block: { loops: true } }),
					"utf8",
				);
				const prompts: { title: string; choices: string[] }[] = [];
				const host = await startParentHost(workspace, {
					select: async (title, choices) => {
						prompts.push({ title, choices });
						return "Deny";
					},
				});
				try {
					await host.runCommand("delegation", mode);
					// Model-callable override remains a soft workflow mechanism, never a grant.
					await host.callTool("orchestrator_override", { reason: "legacy override probe" });
					await host.fire("input", { text: "/mode auto", source: "interactive" });
					await startPrompt(host, "!direct Implement the compatibility fixture");
					assert.equal(lastDirectBypass(host), true, `${mode}: !direct active for the turn`);

					const delegationCapped = await fireToolCall(host, {
						toolName: "subagent",
						toolCallId: `call:${mode}:direct:no-role`,
						input: { task: "delegation cap should be bypassed only" },
					});
					assert.equal(delegationCapped, undefined, `${mode}: !direct bypasses the delegation missing-role cap`);

					const beforePush = prompts.length;
					const push = await fireToolCall(host, {
						toolName: "bash",
						toolCallId: `call:${mode}:direct:push`,
						input: { command: "git push origin main" },
					});
					assert.ok(blocked(push), `${mode}: sensitive push still prompts/denies under !direct`);
					assert.equal(prompts.length, beforePush + 1, `${mode}: push uses central approval, not override`);
					assert.match(prompts.at(-1)!.title, /git:push/);

					const locked = await fireToolCall(host, {
						toolName: "read",
						toolCallId: `call:${mode}:direct:locked-skill`,
						input: { path: "skills/to-spec/SKILL.md" },
					});
					assert.ok(blocked(locked), `${mode}: locked skill read still denies under !direct`);
					assert.match(locked.reason ?? "", /user-only/i);

					const repoDenied = await fireToolCall(host, {
						toolName: "edit",
						toolCallId: `call:${mode}:direct:repo-deny`,
						input: { path: "src/app.ts", oldText: "a", newText: "b" },
					});
					assert.ok(blocked(repoDenied), `${mode}: repo deny still wins under !direct`);
					assert.match(repoDenied.reason ?? "", /rule:uce09-deny-edit|permission/i);

					const hardHost = await fireToolCall(host, {
						toolName: "bash",
						toolCallId: `call:${mode}:direct:hard-host`,
						input: { command: "chmod 777 /var/run/docker.sock" },
					});
					assert.ok(blocked(hardHost), `${mode}: hard-host deny still wins under !direct`);
					assert.match(hardHost.reason ?? "", /host-integrity|hard|socket/i);

					const readonlyRole = await fireToolCall(host, {
						toolName: "subagent",
						toolCallId: `call:${mode}:direct:readonly-role`,
						input: { role: "explore", tools: ["write"], task: "cannot widen a read-only role" },
					});
					if (mode === "enforce") {
						assert.ok(blocked(readonlyRole), `${mode}: read-only role tool ceiling still denies under !direct`);
						assert.match(readonlyRole.reason ?? "", /read-only|disallowed/i);
					} else {
						assert.equal(readonlyRole, undefined, `${mode}: delegation-only read-only advisory does not block`);
					}

					await host.fire("agent_settled", { aborted: false });
					await host.fire("input", { text: "/mode review", source: "interactive" });
					await startPrompt(host, "!direct Review the compatibility fixture");
					assert.equal(lastDirectBypass(host), true, `${mode}: second !direct turn active`);
					const reviewWrite = await fireToolCall(host, {
						toolName: "write",
						toolCallId: `call:${mode}:direct:review-write`,
						input: { path: "src/review-write.ts", content: "export const x = 1;\n" },
					});
					assert.ok(blocked(reviewWrite), `${mode}: explicit review write still denies under !direct`);
					assert.match(reviewWrite.reason ?? "", /mode-denied|source=mode/i);
					await host.fire("input", { text: "/mode implement", source: "interactive" });
					const exploreHost = await startParentHost(workspace, { policyRole: "explore" });
					try {
						await exploreHost.runCommand("delegation", mode);
						await startPrompt(exploreHost, "!direct Implement under read-only role ceiling");
						const denied = await fireToolCall(exploreHost, {
							toolName: "write",
							toolCallId: `call:${mode}:explore-role-write`,
							input: { path: "src/readonly.ts", content: "export const z = 3;\n" },
						});
						assert.ok(blocked(denied), `${mode}: central role ceiling still denies under !direct`);
						assert.match(denied.reason ?? "", /role-denied|source=role/i);
					} finally {
						await exploreHost.fire("session_shutdown", {});
					}

					const worker = await createWorkerHost(
						workspace,
						workerLaunch(workspace, {
							workerId: `worker:uce09-${mode}`,
							runId: `run:uce09-${mode}`,
							taskId: `task:uce09-${mode}`,
							role: "explore",
							tools: ["read", "bash", "write", "edit"],
						}),
					);
					try {
						const workerDenied = await fireToolCall(worker, {
							toolName: "write",
							toolCallId: `call:${mode}:worker-role`,
							input: { path: "src/worker.ts", content: "export const w = 4;\n" },
						});
						assert.ok(blocked(workerDenied), `${mode}: worker role ceiling still denies`);
						assert.match(workerDenied.reason ?? "", /read-only|role-denied|source=role/i);
					} finally {
						await worker.fire("session_shutdown", {});
					}

					const workerCap = await createWorkerHost(
						workspace,
						workerLaunch(workspace, {
							workerId: `worker:uce09-cap-${mode}`,
							runId: `run:uce09-cap-${mode}`,
							taskId: `task:uce09-cap-${mode}`,
							role: "coder",
							capabilityCeiling: [],
						}),
					);
					try {
						const capDenied = await fireToolCall(workerCap, {
							toolName: "bash",
							toolCallId: `call:${mode}:worker-cap`,
							input: { command: "git push origin main" },
						});
						assert.ok(blocked(capDenied), `${mode}: worker capability ceiling still denies`);
						assert.match(capDenied.reason ?? "", /worker-capability-denied|source=worker/i);
					} finally {
						await workerCap.fire("session_shutdown", {});
					}
				} finally {
					await host.fire("session_shutdown", {});
				}
			},
			{ PI_ALLOW_CAPABILITIES: "*", PI_SUBAGENT_CAPABILITIES: "git:push" },
		);
	}
});

test("UCE-09 /delegation direct safely arms the next single turn without persisting or bypassing central policy", async () => {
	await withWorkspace("uce09-delegation-direct-", async (workspace) => {
		const prompts: { title: string; choices: string[] }[] = [];
		const host = await startParentHost(workspace, {
			select: async (title, choices) => {
				prompts.push({ title, choices });
				return "Deny";
			},
		});
		try {
			await host.runCommand("delegation", "enforce");
			const beforeDirect = host.messages.length;
			await host.runCommand("delegation", "direct");
			const directMessages = host.messages.slice(beforeDirect);
			assert.ok(
				directMessages.some(
					(entry) =>
						entry.message.customType === DELEGATION_STATUS_MESSAGE_TYPE &&
						/next (?:single |user )?turn/i.test(String(entry.message.content ?? "")) &&
						/delegation guardrails/i.test(String(entry.message.content ?? "")),
				),
				"/delegation direct acknowledges the next-turn-only delegation bypass",
			);
			await host.runCommand("delegation", "--json");
			const armed = JSON.parse(String(host.messages.at(-1)?.message.content ?? "{}")) as {
				directNextTurn?: boolean;
			};
			assert.equal(armed.directNextTurn, true, "armed direct state is observable through /delegation --json");

			await host.fire("input", { text: "extension generated prompt", source: "extension" });
			await host.fire("before_agent_start", {
				type: "before_agent_start",
				messageType: "user",
				prompt: "extension generated prompt",
				systemPrompt: "base system prompt",
				systemPromptOptions: { sections: {} },
			});
			assert.equal(lastDirectBypass(host), false, "extension prompt cannot consume the user direct bypass");

			await startPrompt(host, "Implement the next turn without a prefix");
			assert.equal(lastDirectBypass(host), true, "/delegation direct applies to the next turn");
			const capped = await fireToolCall(host, {
				toolName: "subagent",
				toolCallId: "call:delegation-direct:no-role",
				input: { task: "delegation guardrail bypassed for this turn" },
			});
			assert.equal(capped, undefined, "delegation cap alone is bypassed");

			const push = await fireToolCall(host, {
				toolName: "bash",
				toolCallId: "call:delegation-direct:push",
				input: { command: "git push origin main" },
			});
			assert.ok(blocked(push), "central sensitive approval still applies");
			assert.equal(prompts.length, 1);
			assert.match(prompts[0]!.title, /git:push/);

			const locked = await fireToolCall(host, {
				toolName: "read",
				toolCallId: "call:delegation-direct:locked-skill",
				input: { path: "skills/to-spec/SKILL.md" },
			});
			assert.ok(blocked(locked), "locked skill read still denies");

			await host.fire("agent_settled", { aborted: false });
			await host.runCommand("delegation", "--json");
			const consumed = JSON.parse(String(host.messages.at(-1)?.message.content ?? "{}")) as {
				directNextTurn?: boolean;
			};
			assert.equal(consumed.directNextTurn, false, "armed direct state is consumed by the next turn");

			await startPrompt(host, "Implement the following turn normally");
			assert.equal(lastDirectBypass(host), false, "next turn does not inherit direct bypass");
			const enforcedAgain = await fireToolCall(host, {
				toolName: "subagent",
				toolCallId: "call:delegation-direct:no-role-after",
				input: { task: "delegation cap is enforced again" },
			});
			assert.ok(blocked(enforcedAgain), "enforce delegation cap resumes after the single turn");
			await host.fire("agent_settled", { aborted: false });

			// Session/tree reset discards an unconsumed armed turn.
			await host.runCommand("delegation", "direct");
			await host.fire("session_tree", {});
			await startPrompt(host, "Implement after a session tree reset");
			assert.equal(lastDirectBypass(host), false, "session_tree clears unconsumed /delegation direct");

			// Existing !direct remains supported where the prompt reaches the extension.
			await host.fire("agent_settled", { aborted: false });
			await startPrompt(host, "!direct Implement through the supported prefix");
			assert.equal(lastDirectBypass(host), true, "!direct still works outside Pi interactive bash interception");
		} finally {
			await host.fire("session_shutdown", {});
		}
	});
});

test("UCE-09 Q6 commands, user skills, worklog, and cost status remain available without duplicate owners", async () => {
	const root = await mkdtemp(path.join(tmpdir(), "uce09-q6-"));
	const cwd = path.join(root, "repo");
	const agentDir = path.join(root, "agent");
	const git = (...args: string[]) =>
		execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
	try {
		await mkdir(cwd, { recursive: true });
		await mkdir(agentDir, { recursive: true });
		git("init", "-b", "main", "-q");
		git("config", "user.name", "UCE-09 Smoke");
		git("config", "user.email", "uce09@harness.invalid");
		await mkdir(path.join(cwd, "src"), { recursive: true });
		await writeFile(path.join(cwd, "src", "app.ts"), "export const initial = 1;\n", "utf8");
		git("add", "-A");
		git("commit", "-q", "-m", "initial");
		await writeFile(path.join(cwd, "src", "app.ts"), "export const initial = 2;\n", "utf8");

		await withEnv({ ...BASE_ENV, PI_CODING_AGENT_DIR: agentDir }, async () => {
			const { spawnRpc, spawned } = createFakeRpcSpawner();
			const host = createFakeHost({
				sessionId: "session:uce09-q6",
				sessionFile: path.join(agentDir, "parent.jsonl"),
				cwd,
				hasUI: true,
				trusted: true,
				mode: "rpc",
				model: { provider: "example", id: "parent/model" },
				exec: execIn(cwd) as never,
			});
			prepareHostPi(host, ["read", "bash", "edit", "write", "subagent", "codemode"]);
			host.pi.getAllTools = () =>
				[...host.tools.values()].map((tool) => ({
					name: tool.name,
					description: typeof tool.description === "string" ? tool.description : "",
					parameters: tool.parameters,
				}));
			(host.ctx.sessionManager as unknown as { getEntries: () => unknown[] }).getEntries = () => [
				{
					type: "message",
					message: { role: "assistant", usage: { cost: { total: 0.12 } } },
				},
			];
			orchestratorExtension(host.pi, { role: "parent" } as never);
			createSubagentExtension({ spawnRpc } as never)(host.pi);
			reviewExtension(host.pi);
			sessionCostExtension(host.pi);
			await host.fire("session_start", {});
			try {
				for (const name of ["delegation", "review"]) {
					assert.equal(
						host.commandOrder.filter((entry) => entry === name).length,
						1,
						`exactly one /${name} command owner`,
					);
				}
				assert.equal(
					host.commandOrder.filter((entry) => entry === "gate").length,
					0,
					"/gate is dispatched by the source-aware input hook, not a command owner",
				);
				assert.equal(host.toolOrder.filter((entry) => entry === "subagent").length, 1);
				assert.equal(host.toolOrder.filter((entry) => entry === WORKLOG_TOOL).length, 1);

				await host.runCommand("delegation");
				assert.match(String(host.messages.at(-1)?.message.content ?? ""), /Delegation mode:/);
				await host.runCommand("delegation", "--json");
				const delegationJson = JSON.parse(String(host.messages.at(-1)?.message.content ?? "{}")) as {
					mode?: string;
					roles?: Record<string, unknown>;
				};
				assert.equal(delegationJson.mode, "warn");
				assert.ok(delegationJson.roles?.coder);

				await host.fire("input", { text: "/gate", source: "interactive" });
				assert.match(
					String(host.messages.at(-1)?.message.content ?? ""),
					/No settlement gate decision/i,
				);

				await host.runCommand("review", "uncommitted");
				await waitFor(
					() => spawned.length === 1 || host.notifications.some((entry) => entry.type === "error"),
					3_000,
				);
				assert.equal(spawned.length, 1, JSON.stringify(host.notifications));
				assert.ok(
					host.notifications.some((entry) => /Dispatched code review/i.test(entry.message)),
					"/review dispatches a reviewer run",
				);

				host.ctx.ui.confirm = async () => true;
				const invoked = await host.fire("input", {
					text: "/skill:to-spec verify workflow fixture",
					source: "interactive",
				});
				assert.equal(invoked, undefined, "explicit user skill invocation continues to Pi expansion");
				assert.ok(
					host.appended.some(
						(entry) =>
							entry.customType === WORKFLOW_ENTRY &&
							(entry.data as { skillId?: string } | undefined)?.skillId === "to-spec",
					),
					"user skill activation is recorded",
				);
				const readSkill = await fireToolCall(host, {
					toolName: "read",
					toolCallId: "call:q6:skill",
					input: { path: "skills/to-spec/SKILL.md" },
				});
				assert.equal(readSkill, undefined, "the explicit workflow makes the named skill readable");
				const status = await host.fire("input", { text: "/skill-workflow status", source: "interactive" });
				assert.deepEqual(status, { action: "handled" });

				const started = await host.callTool(WORKLOG_TOOL, { action: "start", runId: "run:q6" });
				assert.equal((started.details as { ok?: boolean }).ok, true);
				const posted = await host.callTool(WORKLOG_TOOL, {
					action: "post",
					kind: "decision",
					scope: ["src/app.ts"],
					summary: "Q6 worklog decision remains available",
				});
				assert.equal((posted.details as { ok?: boolean }).ok, true);
				const read = await host.callTool(WORKLOG_TOOL, { action: "read", format: "entries" });
				assert.match(JSON.stringify(read), /Q6 worklog decision remains available/);

				await waitFor(() =>
					host.statuses.some(
						(entry) => entry.key === "session-cost" && /Total \$0\.120/.test(entry.text ?? ""),
					),
				);
				const statusHook = await fireToolCall(host, {
					toolName: "subagent_status",
					toolCallId: "call:q6:status-hook",
					input: {},
				});
				assert.equal(statusHook, undefined, "management tools registered at session_start stay structurally available");
				const statusView = await host.callTool("subagent_status", {});
				assert.match(JSON.stringify(statusView), /No subagent runs|subagent|review/i);
			} finally {
				await host.fire("session_shutdown", {});
			}
		});
	} finally {
		await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
});

test("UCE-09 Q6 single, fan-out, and dependency-plan subagent workflows remain available", async () => {
	await withHarness({ cwd: process.cwd() }, async (h) => {
		try {
			// Single run.
			const single = (await h.call("subagent", { task: "single fixture task", role: "explore" })).details as {
				id: string;
			};
			const singleRun = (await h.readRuns()).find((run) => run.id === single.id);
			assert.ok(singleRun, "single subagent run is recorded");
			await h.completeRun(singleRun, { output: "single done" });
			const status = await h.call("subagent_status", { id: single.id, includeOutput: true });
			assert.match(status.text, /completed|single done/i);

			// Fan-out (two independent steps).
			const beforeFanout = h.spawnedRpc.length;
			const fanout = (await h.call("subagent", {
				role: "explore",
				tasks: [
					{ id: "a", task: "fan-out step a" },
					{ id: "b", task: "fan-out step b" },
				],
			})).details as { plan: { id: string; steps: { runIds: string[] }[] } };
			assert.equal(fanout.plan.steps.length, 2);
			await waitFor(() => h.spawnedRpc.length === beforeFanout + 2);
			for (const step of fanout.plan.steps) {
				const run = (await h.readRuns()).find((candidate) => candidate.id === step.runIds.at(-1));
				assert.ok(run, "fan-out step run is recorded");
				await h.completeRun(run, { output: "fanout done" });
			}
			await waitFor(async () => {
				const plan = (await h.readPlans()).find((entry) => entry.id === fanout.plan.id);
				return plan?.status === "completed";
			});

			// Dependency plan: dependent step starts only after its prerequisite settles.
			const beforePlan = h.spawnedRpc.length;
			const planResult = (await h.call("subagent", {
				role: "explore",
				tasks: [
					{ id: "first", task: "dependency first" },
					{ id: "second", task: "dependency second", dependsOn: ["first"] },
				],
			})).details as { plan: { id: string; steps: { id: string; runIds: string[] }[] } };
			await waitFor(() => h.spawnedRpc.length === beforePlan + 1);
			assert.equal(planResult.plan.steps[1]!.runIds.length, 0, "dependent step waits for its prerequisite");
			const firstRunId = planResult.plan.steps[0]!.runIds.at(-1)!;
			const firstRun = (await h.readRuns()).find((run) => run.id === firstRunId);
			assert.ok(firstRun);
			await h.completeRun(firstRun, { output: "first done" });
			await waitFor(() => h.spawnedRpc.length === beforePlan + 2);
			const secondRun = (await h.readRuns()).find(
				(run) => run.planId === planResult.plan.id && run.stepId === "second",
			);
			assert.ok(secondRun, "dependent step launches after its prerequisite completes");
			await h.completeRun(secondRun, { output: "second done" });
			await waitFor(async () => {
				const plan = (await h.readPlans()).find((entry) => entry.id === planResult.plan.id);
				return plan?.status === "completed";
			});
		} finally {
			// withHarness disposes the harness and temporary agent dir.
		}
	});
});
