import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import * as path from "node:path";
import test from "node:test";

import {
	applyMaxTurnsMargin,
	createSubagentExtension,
	SUBAGENT_MAX_TURNS_MARGIN,
	type RunRecord,
} from "../../index.ts";
import {
	WORKER_AUTHORIZATION_PREFIX,
	WORKER_LAUNCH_ENV,
	createExactWorkerGrant,
	resolveRepoPolicyContext,
	type WorkerLaunchRecord,
} from "../../../orchestrator/events.ts";
import {
	createTurnBudgetGuard,
	MAX_TURNS_ENV,
	parseChildMaxTurnsEnv,
} from "../../turn-budget.ts";
import { startRpcWorker } from "../../rpc-supervisor.ts";
import { createFakeRpcSpawner } from "../support/rpc-harness.ts";
import { waitFor, withEnv, withTempAgentDir } from "../helpers.ts";
import { completeRun, withHarness } from "../support/lifecycle-harness.ts";

const SESSION_ID = "11111111-2222-4333-8444-555555555555";

function createTestHost(opts: {
	cwd?: string;
	hasUI?: boolean;
	selectHandler?: (title: string, options: string[]) => Promise<string | undefined>;
	spawnRpc?: ReturnType<typeof createFakeRpcSpawner>["spawnRpc"];
}) {
	const tools = new Map<string, Record<string, unknown>>();
	const handlers = new Map<string, ((...args: unknown[]) => unknown)[]>();
	const selectCalls: { title: string; options: string[] }[] = [];

	const pi = {
		registerFlag: () => undefined,
		registerCommand: () => undefined,
		getFlag: () => undefined,
		registerTool: (tool: Record<string, unknown>) => {
			tools.set(tool.name as string, tool);
		},
		registerMessageRenderer: () => undefined,
		registerEntryRenderer: () => undefined,
		on: (event: string, handler: (...args: unknown[]) => unknown) => {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
			return () => undefined;
		},
		getThinkingLevel: () => "medium",
		getActiveTools: () => ["read", "bash", "edit", "write"],
		sendMessage: () => undefined,
		appendEntry: () => undefined,
		events: {
			emit: () => undefined,
			on: () => () => undefined,
		},
		exec: async () => ({ code: 0, stdout: "", stderr: "" }),
	};

	const ctx = {
		cwd: opts.cwd ?? process.cwd(),
		mode: "tui",
		hasUI: opts.hasUI ?? true,
		isProjectTrusted: () => true,
		sessionManager: {
			getSessionId: () => SESSION_ID,
			getSessionFile: () => undefined,
			getEntries: () => [],
			getBranch: () => [],
			getLeafId: () => null,
		},
		model: { provider: "example", id: "parent/model" },
		ui: {
			notify: () => undefined,
			confirm: async () => true,
			select: async (title: string, options: string[]) => {
				selectCalls.push({ title, options });
				if (opts.selectHandler) return opts.selectHandler(title, options);
				return options[0];
			},
			input: async () => undefined,
			editor: async () => undefined,
			setWidget: () => undefined,
			setStatus: () => undefined,
			setFooter: () => undefined,
		},
	};

	const ext = createSubagentExtension(opts.spawnRpc ? { spawnRpc: opts.spawnRpc } : {});
	ext(pi as never);

	const fire = async (event: string, payload: Record<string, unknown> = {}) => {
		let lastResult: unknown;
		for (const h of handlers.get(event) ?? []) {
			const res = await h(payload, ctx);
			if (res !== undefined) lastResult = res;
		}
		return lastResult;
	};

	const call = async (name: string, params: Record<string, unknown>) => {
		const tool = tools.get(name);
		assert.ok(tool, `tool ${name} registered`);
		return (tool.execute as (...args: unknown[]) => Promise<Record<string, unknown>>)(
			"call-1",
			params,
			undefined,
			undefined,
			ctx,
		);
	};

	return { fire, call, selectCalls, ctx };
}

test("subagent propagates role-default maxTurns without legacy capability env and scrubs legacy env in child mode", async () => {
	await withTempAgentDir(async () => {
		const spawner = createFakeRpcSpawner();
		const host = createTestHost({ spawnRpc: spawner.spawnRpc });
		await host.fire("session_start");

		const coderRes = await host.call("subagent", {
			task: "implement feature",
			role: "coder",
			capabilities: ["git:push", "env:deploy"],
		});
		const coderRun = coderRes.details as RunRecord & { capabilities?: string[]; maxTurns?: number };
		assert.deepEqual(coderRun.capabilities, ["git:push", "env:deploy"]);
		assert.equal(coderRun.maxTurns, 35);

		const reviewRes = await host.call("subagent", {
			task: "review diff",
			role: "reviewer",
			maxTurns: 12,
		});
		const reviewRun = reviewRes.details as RunRecord & { capabilities?: string[]; maxTurns?: number };
		assert.equal(reviewRun.capabilities, undefined);
		assert.equal(reviewRun.maxTurns, 14);

		await waitFor(() => spawner.spawned.length === 2);
		assert.equal(spawner.spawned[0]!.options.env.PI_SUBAGENT_CAPABILITIES, undefined, "legacy worker env must not be propagated");
		assert.equal(spawner.spawned[1]!.options.env.PI_SUBAGENT_CAPABILITIES, undefined);

		await host.fire("session_shutdown");
	});

	// Child mode env scrubbing
	await withEnv(
		{
			PI_TMUX_SUBAGENT_CHILD: "1",
			PI_SUBAGENT_RPC: "1",
			PI_SUBAGENT_ROLE: "coder",
			PI_ORCHESTRATOR_ROLE: "worker",
			PI_SUBAGENT_CAPABILITIES: "git:push",
		},
		async () => {
			const childHost = createTestHost({});
			assert.equal(process.env.PI_SUBAGENT_CAPABILITIES, undefined, "PI_SUBAGENT_CAPABILITIES scrubbed at init");
			assert.equal(process.env.PI_TMUX_SUBAGENT_CHILD, undefined, "PI_TMUX_SUBAGENT_CHILD scrubbed at init");
			await childHost.fire("session_start");
			assert.equal(process.env.PI_SUBAGENT_ROLE, undefined, "PI_SUBAGENT_ROLE scrubbed at session_start");
			assert.equal(process.env.PI_ORCHESTRATOR_ROLE, undefined, "PI_ORCHESTRATOR_ROLE scrubbed at session_start");
		},
	);
});

test("child worker enforces host-integrity invariants, locked skills, and central approval for legacy capabilities[]", async () => {
	const repo = resolveRepoPolicyContext(process.cwd());
	const launch: WorkerLaunchRecord = {
		parentSessionId: "session:parent-guardrails",
		workerId: "worker:guardrails",
		runId: "run:guardrails",
		taskId: "task:guardrails",
		repoId: repo.id,
		repoPolicyFile: repo.filePath,
		role: "coder",
		mode: "implement",
		tools: ["bash"],
		integrations: ["git", "local"],
		capabilityCeiling: ["env:deploy", "git:push"],
		policyVersion: 1,
	};
	await withEnv(
		{
			PI_TMUX_SUBAGENT_CHILD: "1",
			PI_SUBAGENT_RPC: "1",
			PI_SUBAGENT_ROLE: "coder",
			PI_SUBAGENT_CAPABILITIES: "env:deploy",
			[WORKER_LAUNCH_ENV]: JSON.stringify(launch),
		},
		async () => {
			const host = createTestHost({
				hasUI: true,
				selectHandler: async (title) => {
					if (title.startsWith(WORKER_AUTHORIZATION_PREFIX)) {
						const request = JSON.parse(title.slice(WORKER_AUTHORIZATION_PREFIX.length)) as {
							capabilities: string[];
						} & Parameters<typeof createExactWorkerGrant>[0];
						if (request.capabilities.includes("git:push")) {
							return JSON.stringify({ allowed: false, reason: "explicitly denied by user" });
						}
						return JSON.stringify({
							allowed: true,
							duration: "once",
							grant: createExactWorkerGrant(request, launch, request.capabilities, "once"),
						});
					}
					return "Deny";
				},
			});
			await host.fire("session_start");

			// 1. Hard-block socket chmod (including nested codemode call)
			const chmodBlock = (await host.fire("tool_call", {
				toolName: "bash",
				parentToolCallId: "codemode-1",
				input: { command: "sudo -n chmod 666 /var/run/docker.sock" },
			})) as { block?: boolean; reason?: string } | undefined;
			assert.equal(chmodBlock?.block, true);
			assert.match(chmodBlock?.reason ?? "", /sg docker -c/);

			// 2. Hard-block user-only skill read
			const skillBlock = (await host.fire("tool_call", {
				toolName: "read",
				input: { path: "skills/to-spec/SKILL.md" },
			})) as { block?: boolean; reason?: string } | undefined;
			assert.equal(skillBlock?.block, true);
			assert.match(skillBlock?.reason ?? "", /to-spec/);

			// 3. A capability absent from legacy capabilities[] still requires central
			// authorization; explicit user denial blocks before execution.
			const pushBlock = (await host.fire("tool_call", {
				toolName: "bash",
				input: { command: "git push origin main" },
			})) as { block?: boolean; reason?: string } | undefined;
			assert.equal(pushBlock?.block, true);
			assert.match(pushBlock?.reason ?? "", /git:push/);
			assert.match(pushBlock?.reason ?? "", /approval-denied/);
			assert.equal(host.selectCalls.length, 1, "worker capability requests must not suppress central approval");
			assert.match(host.selectCalls[0]!.title, /git:push/);

			// 4. Legacy delegated capabilities are requests, not grants. Env:deploy
			// proceeds only after the explicit central UI approval and shows its checklist.
			const deployRes = await host.fire("tool_call", {
				toolName: "bash",
				input: { command: "terraform apply -auto-approve" },
			});
			assert.equal(deployRes, undefined, "allowed only when user selects Allow once");
			assert.equal(host.selectCalls.length, 2);
			assert.match(host.selectCalls[1]!.title, /env:deploy/);
			assert.match(host.selectCalls[1]!.title, /WORKER_AUTHORIZATION|shell:env:deploy/);
			assert.deepEqual(host.selectCalls[1]!.options, ["Allow once", "Allow for session", "Deny"]);
		},
	);

	// Headless child fails closed; legacy worker requests and wildcard parent
	// environment entries cannot authorize a push.

	await withEnv(
		{
			PI_TMUX_SUBAGENT_CHILD: "1",
			PI_SUBAGENT_RPC: "1",
			PI_SUBAGENT_ROLE: "coder",
			PI_SUBAGENT_CAPABILITIES: "git:push",
			PI_ALLOW_CAPABILITIES: "*",
		},
		async () => {
			const headless = createTestHost({ hasUI: false });
			await headless.fire("session_start");
			const blocked = (await headless.fire("tool_call", {
				toolName: "bash",
				input: { command: "git push" },
			})) as { block?: boolean; reason?: string } | undefined;
			assert.equal(blocked?.block, true);
			assert.match(blocked?.reason ?? "", /trusted launch identity is missing|non-interactive|PI_ALLOW_CAPABILITIES/i);
		},
	);
});

test("child worker enforces shared loop-breaker on repeated identical failed tool calls", async () => {
	await withEnv(
		{
			PI_TMUX_SUBAGENT_CHILD: "1",
			PI_SUBAGENT_RPC: "1",
			PI_SUBAGENT_ROLE: "coder",
		},
		async () => {
			const host = createTestHost({});
			await host.fire("session_start");
			await host.fire("turn_start");

			for (let i = 1; i <= 2; i += 1) {
				const callId = `tc-${i}`;
				const before = await host.fire("tool_call", {
					toolName: "bash",
					toolCallId: callId,
					input: { command: "npm test" },
				});
				assert.equal(before, undefined);
				await host.fire("tool_result", {
					toolName: "bash",
					toolCallId: callId,
					input: { command: "npm test" },
					isError: true,
					content: [{ type: "text", text: "Error: test failed at line 42" }],
				});
			}

			// 3rd identical call should trip the loop-breaker
			const third = (await host.fire("tool_call", {
				toolName: "bash",
				toolCallId: "tc-3",
				input: { command: "npm test" },
			})) as { block?: boolean; reason?: string } | undefined;
			assert.equal(third?.block, true);
			assert.match(third?.reason ?? "", /loop breaker/i);
		},
	);
});

test("subagent auto-mounts cache-stable role baseline skills and rejects disable-model-invocation skills", async () => {
	await withTempAgentDir(async (dir) => {
		const spawner = createFakeRpcSpawner();
		const host = createTestHost({ spawnRpc: spawner.spawnRpc });
		await host.fire("session_start");

		// Reject user-only skills
		await assert.rejects(
			() => host.call("subagent", { task: "bad", role: "coder", skills: ["to-spec"] }),
			/user-only|disable-model-invocation/i,
		);
		await assert.rejects(
			() => host.call("subagent", { task: "bad path", role: "coder", skills: ["skills/implement/SKILL.md"] }),
			/user-only|disable-model-invocation/i,
		);
		await assert.rejects(
			() => host.call("subagent", { task: "traversal", role: "coder", skills: ["skills/commit/../to-spec/SKILL.md"] }),
			/user-only|disable-model-invocation/i,
		);
		await assert.rejects(
			() => host.call("subagent", { task: "bare skills dir", role: "coder", skills: ["skills"] }),
			/user-only|disable-model-invocation/i,
		);
		await assert.rejects(
			() => host.call("subagent", { task: "dot skills dir", role: "coder", skills: ["./skills/"] }),
			/user-only|disable-model-invocation/i,
		);

		// Custom skill in temp dir
		const customSkill = path.join(dir, "custom-skill", "SKILL.md");
		await mkdir(path.dirname(customSkill), { recursive: true });
		await writeFile(customSkill, "---\nname: custom-skill\ndescription: test\n---\n", "utf8");

		// Coder mounts baseline skills, auto-selects the eligible implementation skill, and deduplicates explicit skills
		const res = await host.call("subagent", {
			task: "build feature",
			role: "coder",
			skills: ["skills/commit/SKILL.md", customSkill],
		});
		const run = res.details as RunRecord & { skills?: string[] };
		const skillNames = (run.skills ?? []).map((s) => path.basename(path.dirname(s)));
		assert.deepEqual(skillNames, ["tdd", "commit", "prove-it-works", "diagnosing-bugs", "custom-skill"]);

		// Reviewer mounts review-change; security-reviewer mounts interrogate only (excludes review-change)
		const rev = (await host.call("subagent", { task: "rev", role: "reviewer" })).details as RunRecord;
		assert.deepEqual(
			(rev.skills ?? []).map((s) => path.basename(path.dirname(s))),
			["review-change"],
		);
		const sec = (await host.call("subagent", { task: "sec", role: "security-reviewer" })).details as RunRecord;
		const secSkills = (sec.skills ?? []).map((s) => path.basename(path.dirname(s)));
		assert.deepEqual(secSkills, ["interrogate"]);
		assert.equal(secSkills.includes("review-change"), false);

		await host.fire("session_shutdown");
	});
});

test("rpc-supervisor sends zero budget steers up to maxTurns and aborts when maxTurns is exceeded", async () => {
	await withTempAgentDir(async (runDir) => {
		const spawner = createFakeRpcSpawner();
		let settledPayload: Record<string, unknown> | undefined;

		const handle = startRpcWorker({
			runId: "run-max-turns",
			runDir,
			command: "pi",
			args: ["--mode", "rpc"],
			cwd: process.cwd(),
			env: {},
			initialPrompt: "work",
			maxTurns: 5,
			spawnRpc: spawner.spawnRpc,
			onSettled: (payload) => {
				settledPayload = payload as unknown as Record<string, unknown>;
			},
		});

		await waitFor(() => spawner.spawned.length === 1);
		const child = spawner.spawned[0]!.child;
		await waitFor(() => child.commands.some((c) => c.type === "prompt"));

		// Turns 1..5 (including maxTurns - 3 = 2 and maxTurns - 1 = 4) -> zero budget steers, no abort
		for (let t = 1; t <= 5; t++) {
			child.emitRecord({ type: "turn_start" });
		}
		child.emitRecord({
			type: "message_end",
			message: { role: "assistant", content: [{ type: "text", text: "partial progress here" }] },
		});
		assert.equal(child.commands.filter((c) => c.type === "steer").length, 0);
		assert.equal(child.commands.filter((c) => c.type === "abort").length, 0);

		// Turn 6 (maxTurns + 1) -> triggers abort
		child.emitRecord({ type: "turn_start" });
		await waitFor(() => child.commands.filter((c) => c.type === "abort").length === 1);
		child.emitRecord({ type: "agent_settled", aborted: true });

		await waitFor(() => settledPayload !== undefined);
		assert.equal(child.commands.filter((c) => c.type === "steer").length, 0);
		assert.equal(settledPayload?.status, "failed");
		assert.equal(settledPayload?.output, "partial progress here");
		assert.match(String(settledPayload?.error ?? ""), /maxTurns/i);
		assert.equal(handle.alive, true);
		child.exitWith(0);
	});
});

test("launchRun scrubs inherited PI_SUBAGENT_CAPABILITIES and PI_SUBAGENT_ROLE when run omits them", async () => {
	await withEnv(
		{
			PI_SUBAGENT_CAPABILITIES: "git:push,system:sudo",
			PI_SUBAGENT_ROLE: "coder",
		},
		async () => {
			await withTempAgentDir(async () => {
				const spawner = createFakeRpcSpawner();
				const host = createTestHost({ spawnRpc: spawner.spawnRpc });
				await host.fire("session_start");

				await host.call("subagent", { task: "unprivileged child" });
				await waitFor(() => spawner.spawned.length === 1);
				const childEnv = spawner.spawned[0]!.options.env;
				assert.equal(childEnv.PI_SUBAGENT_CAPABILITIES, undefined);
				assert.equal(childEnv.PI_SUBAGENT_ROLE, undefined);

				await host.fire("session_shutdown");
			});
		},
	);
});

test("applyMaxTurnsMargin applies a 15% buffer (at least +1 turn) to explicit and role-default budgets", () => {
	assert.equal(SUBAGENT_MAX_TURNS_MARGIN, 0.15);
	assert.equal(applyMaxTurnsMargin(1), 2);
	assert.equal(applyMaxTurnsMargin(10), 12);
	assert.equal(applyMaxTurnsMargin(12), 14);
	assert.equal(applyMaxTurnsMargin(20), 23);
	assert.equal(applyMaxTurnsMargin(30), 35);
	assert.equal(applyMaxTurnsMargin(50), 58);
	assert.equal(applyMaxTurnsMargin(Number.MAX_SAFE_INTEGER - 1), Number.MAX_SAFE_INTEGER);
	assert.equal(applyMaxTurnsMargin(Number.MAX_SAFE_INTEGER), Number.MAX_SAFE_INTEGER);
});

test("resolveMaxTurns rejects unsafe integers and applies 15% margin strictly once for single and plan runs", async () => {
	await withTempAgentDir(async () => {
		const spawner = createFakeRpcSpawner();
		const host = createTestHost({ spawnRpc: spawner.spawnRpc });
		await host.fire("session_start");

		await assert.rejects(
			() => host.call("subagent", { task: "overflow", maxTurns: Number.MAX_SAFE_INTEGER + 1 }),
			/safe integer >= 1/i,
		);

		const singleRes = await host.call("subagent", { task: "single run", maxTurns: 20 });
		const singleRun = singleRes.details as RunRecord;
		assert.equal(singleRun.maxTurns, 23);

		const planRes = await host.call("subagent", {
			tasks: [{ id: "step-a", task: "plan step", maxTurns: 20 }],
		});
		const planDetails = planRes.details as { runs: RunRecord[] };
		assert.equal(planDetails.runs[0]?.maxTurns, 23);

		await host.fire("session_shutdown");
	});
});

test("explore/research/oracle child workers enforce the read-only shell ceiling while keeping write/edit, capability policy, and loop-breaker enforced", async () => {
	for (const role of ["explore", "research", "oracle"] as const) {
		await withEnv(
			{
				PI_TMUX_SUBAGENT_CHILD: "1",
				PI_SUBAGENT_RPC: "1",
				PI_SUBAGENT_ROLE: role,
			},
			async () => {
				const host = createTestHost({ hasUI: false });
				await host.fire("session_start");

				// Simple read-only inspection bash commands are allowed
				for (const cmd of [
					"rg -n foo .pi/",
					"git ls-files",
					"git status --short",
					"ls",
					"echo ok",
				]) {
					const res = await host.fire("tool_call", {
						toolName: "bash",
						toolCallId: `bash-${cmd}`,
						input: { command: cmd },
					});
					assert.equal(res, undefined, `expected ${role} bash allowed: ${cmd}`);
				}

				// Mutating or arbitrary shell commands are denied by the read-only ceiling
				for (const cmd of ["touch legacy-write.txt", "rm -rf /tmp/x", "jq '.name' package.json", "node -e 'console.log(1)'"]) {
					const mutation = (await host.fire("tool_call", {
						toolName: "bash",
						toolCallId: `mut-shell-${cmd}`,
						input: { command: cmd },
					})) as { block?: boolean; reason?: string } | undefined;
					assert.equal(mutation?.block, true, `expected ${role} shell denied: ${cmd}`);
					assert.match(mutation?.reason ?? "", /role-denied|read-only ceiling/i);
				}

				// edit and write remain blocked
				for (const toolName of ["edit", "write"] as const) {
					const mutRes = (await host.fire("tool_call", {
						toolName,
						toolCallId: `mut-${toolName}`,
						input: { path: "src/app.ts" },
					})) as { block?: boolean; reason?: string } | undefined;
					assert.equal(mutRes?.block, true, `expected ${role} ${toolName} blocked`);
				}

				// Capability policy remains enforced
				for (const cmd of ["git push origin main", "gh pr create --fill", "sudo ls", "kubectl apply -f x.yaml"]) {
					const capRes = (await host.fire("tool_call", {
						toolName: "bash",
						toolCallId: `cap-${cmd}`,
						input: { command: cmd },
					})) as { block?: boolean; reason?: string } | undefined;
					assert.equal(capRes?.block, true, `expected ${role} capability blocked: ${cmd}`);
				}

				// Loop-breaker remains enforced
				await host.fire("turn_start");
				for (let i = 0; i < 2; i += 1) {
					await host.fire("tool_call", {
						toolName: "bash",
						toolCallId: `loop-${i}`,
						input: { command: "rg -n missing_symbol src/" },
					});
					await host.fire("tool_result", {
						toolName: "bash",
						toolCallId: `loop-${i}`,
						input: { command: "rg -n missing_symbol src/" },
						isError: true,
						content: [{ type: "text", text: "exit code 2: No such file or directory" }],
					});
				}
				const loopBlock = (await host.fire("tool_call", {
					toolName: "bash",
					toolCallId: "loop-3",
					input: { command: "rg -n missing_symbol src/" },
				})) as { block?: boolean; reason?: string } | undefined;
				assert.equal(loopBlock?.block, true, `expected ${role} loop breaker to trigger`);
				assert.match(loopBlock?.reason ?? "", /loop breaker/i);
			},
		);
	}
});

test("legacy env-only worker fallback enforces read-only ceilings and grants no implicit coder role", async () => {
	for (const role of ["explore", "research", "oracle", "reviewer", "security-reviewer", " Research "]) {
		await withEnv(
			{
				PI_SUBAGENT_CHILD: "1",
				PI_SUBAGENT_RPC: "1",
				PI_SUBAGENT_ROLE: role,
				PI_TMUX_SUBAGENT_CHILD: undefined,
				PI_ORCHESTRATOR_ROLE: undefined,
				[WORKER_LAUNCH_ENV]: undefined,
			},
			async () => {
				const host = createTestHost({ hasUI: false });
				await host.fire("session_start");
				assert.equal(
					await host.fire("tool_call", {
						toolName: "bash",
						toolCallId: `ro-safe-${role}`,
						input: { command: "ls" },
					}),
					undefined,
					`${role.trim()} must keep read-only shell inspection`,
				);
				assert.equal(
					await host.fire("tool_call", {
						toolName: "bash",
						toolCallId: `ro-safe-git-${role}`,
						input: { command: "git status --short" },
					}),
					undefined,
					`${role.trim()} must keep read-only git inspection`,
				);
				const shellDenied = (await host.fire("tool_call", {
					toolName: "bash",
					toolCallId: `ro-mut-${role}`,
					input: { command: "touch legacy-write.txt" },
				})) as { block?: boolean; reason?: string } | undefined;
				assert.equal(shellDenied?.block, true, `${role.trim()} env-only shell mutation must be blocked`);
				assert.match(shellDenied?.reason ?? "", /role-denied|read-only ceiling/i);
				for (const toolName of ["write", "edit"] as const) {
					const blockedTool = (await host.fire("tool_call", {
						toolName,
						toolCallId: `ro-${toolName}-${role}`,
						input: { path: "src/app.ts" },
					})) as { block?: boolean; reason?: string } | undefined;
					assert.equal(blockedTool?.block, true, `${role.trim()} env-only ${toolName} must be blocked`);
				}
			},
		);
	}

	for (const role of [undefined, "unknown-legacy-role"] as const) {
		await withEnv(
			{
				PI_SUBAGENT_CHILD: "1",
				PI_SUBAGENT_RPC: "1",
				PI_SUBAGENT_ROLE: role,
				PI_TMUX_SUBAGENT_CHILD: undefined,
				PI_ORCHESTRATOR_ROLE: undefined,
				[WORKER_LAUNCH_ENV]: undefined,
			},
			async () => {
				const host = createTestHost({ hasUI: false });
				await host.fire("session_start");
				const push = (await host.fire("tool_call", {
					toolName: "bash",
					toolCallId: `no-coder-${String(role)}`,
					input: { command: "git push origin main" },
				})) as { block?: boolean; reason?: string } | undefined;
				assert.equal(push?.block, true, `${String(role)} must not gain coder-sensitive authority`);
				assert.match(push?.reason ?? "", /role-denied|ordinary ceiling|worker-capability/i);
				assert.doesNotMatch(
					push?.reason ?? "",
					/approval-required/,
					`${String(role)} must not be treated as coder-sensitive approval path`,
				);
			},
		);
	}

	// Explicit supported legacy coder remains safe: ordinary work is allowed while
	// sensitive work still fails closed on the missing trusted launch identity.
	await withEnv(
		{
			PI_SUBAGENT_CHILD: "1",
			PI_SUBAGENT_RPC: "1",
			PI_SUBAGENT_ROLE: " Coder ",
			PI_TMUX_SUBAGENT_CHILD: undefined,
			PI_ORCHESTRATOR_ROLE: undefined,
			[WORKER_LAUNCH_ENV]: undefined,
		},
		async () => {
			const host = createTestHost({ hasUI: false });
			await host.fire("session_start");
			assert.equal(
				await host.fire("tool_call", {
					toolName: "bash",
					toolCallId: "legacy-coder-bash",
					input: { command: "npm test" },
				}),
				undefined,
			);
			assert.equal(
				await host.fire("tool_call", {
					toolName: "write",
					toolCallId: "legacy-coder-write",
					input: { path: "src/app.ts", content: "ok" },
				}),
				undefined,
			);
			const push = (await host.fire("tool_call", {
				toolName: "bash",
				toolCallId: "legacy-coder-push",
				input: { command: "git push origin main" },
			})) as { block?: boolean; reason?: string } | undefined;
			assert.equal(push?.block, true);
			assert.match(push?.reason ?? "", /approval-required|trusted launch identity is missing/i);
		},
	);

	// A malformed trusted launch record denies even with a valid role and an
	// unrelated opt-in, never falling back to legacy env-only authority.
	await withEnv(
		{
			PI_SUBAGENT_CHILD: "1",
			PI_SUBAGENT_RPC: "1",
			PI_SUBAGENT_ROLE: "coder",
			PI_HARNESS_ADAPTIVE: "1",
			[WORKER_LAUNCH_ENV]: "{not-json",
		},
		async () => {
			const host = createTestHost({ hasUI: false });
			await host.fire("session_start");
			const read = (await host.fire("tool_call", {
				toolName: "read",
				toolCallId: "malformed-launch-read",
				input: { path: "README.md" },
			})) as { block?: boolean; reason?: string } | undefined;
			assert.equal(read?.block, true);
			assert.match(read?.reason ?? "", /invalid-launch-record/i);
		},
	);
});

test("parseChildMaxTurnsEnv accepts only positive integer strings", () => {
	assert.equal(MAX_TURNS_ENV, "PI_SUBAGENT_MAX_TURNS");
	assert.equal(parseChildMaxTurnsEnv("1"), 1);
	assert.equal(parseChildMaxTurnsEnv("20"), 20);
	assert.equal(parseChildMaxTurnsEnv(" 7 "), 7);
	for (const bad of [undefined, "", "   ", "0", "-5", "3.5", "abc", "10ms", "Infinity"]) {
		assert.equal(parseChildMaxTurnsEnv(bad), undefined, `expected ${String(bad)} to be rejected`);
	}
});

test("createTurnBudgetGuard emits one-time advisories only on completed continuing turns", () => {
	// maxTurns = 6: wrap-up at turn 3 (6 - 3), final-turn at turn 5 (6 - 1)
	const guard = createTurnBudgetGuard(6);
	assert.equal(guard.onTurnEnd({ outcome: "completed", hasToolResults: true }), undefined); // turn 1
	assert.equal(guard.onTurnEnd({ outcome: "completed", hasToolResults: true }), undefined); // turn 2

	const wrapUp = guard.onTurnEnd({ outcome: "completed", hasToolResults: true }); // turn 3
	assert.equal(wrapUp?.customType, "subagent-turn-budget");
	assert.match(wrapUp?.content ?? "", /3 turns remain/i);
	assert.match(wrapUp?.content ?? "", /subagent-report/);

	assert.equal(guard.onTurnEnd({ outcome: "completed", hasToolResults: true }), undefined); // turn 4

	const finalWarn = guard.onTurnEnd({ outcome: "completed", hasToolResults: true }); // turn 5
	assert.equal(finalWarn?.customType, "subagent-turn-budget");
	assert.match(finalWarn?.content ?? "", /last turn/i);
	assert.match(finalWarn?.content ?? "", /Do NOT call any more tools/i);
	assert.match(finalWarn?.content ?? "", /```subagent-report```/);

	assert.equal(guard.onTurnEnd({ outcome: "completed", hasToolResults: true }), undefined); // turn 6

	// Clean final turns (hasToolResults: false) never emit
	const cleanGuard = createTurnBudgetGuard(6);
	cleanGuard.onTurnEnd({ outcome: "completed", hasToolResults: true }); // 1
	cleanGuard.onTurnEnd({ outcome: "completed", hasToolResults: true }); // 2
	assert.equal(cleanGuard.onTurnEnd({ outcome: "completed", hasToolResults: false }), undefined); // 3
	cleanGuard.onTurnEnd({ outcome: "completed", hasToolResults: true }); // 4
	assert.equal(cleanGuard.onTurnEnd({ outcome: "completed", hasToolResults: false }), undefined); // 5

	// Error and aborted turns never emit
	const errGuard = createTurnBudgetGuard(6);
	errGuard.onTurnEnd({ outcome: "completed", hasToolResults: true }); // 1
	errGuard.onTurnEnd({ outcome: "completed", hasToolResults: true }); // 2
	assert.equal(errGuard.onTurnEnd({ outcome: "error", hasToolResults: true }), undefined); // 3
	errGuard.onTurnEnd({ outcome: "completed", hasToolResults: true }); // 4
	assert.equal(errGuard.onTurnEnd({ outcome: "aborted", hasToolResults: true }), undefined); // 5

	// Small budgets: 1 (none), 2 (final at 1), 3 (final at 2)
	assert.equal(createTurnBudgetGuard(1).onTurnEnd({ outcome: "completed", hasToolResults: true }), undefined);

	const g2 = createTurnBudgetGuard(2);
	const g2t1 = g2.onTurnEnd({ outcome: "completed", hasToolResults: true });
	assert.equal(g2t1?.customType, "subagent-turn-budget");
	assert.match(g2t1?.content ?? "", /last turn/i);

	const g3 = createTurnBudgetGuard(3);
	assert.equal(g3.onTurnEnd({ outcome: "completed", hasToolResults: true }), undefined);
	const g3t2 = g3.onTurnEnd({ outcome: "completed", hasToolResults: true });
	assert.equal(g3t2?.customType, "subagent-turn-budget");
	assert.match(g3t2?.content ?? "", /last turn/i);

	// Unset / invalid budgets never emit
	for (const invalid of [undefined, 0, -2, 2.5, Number.NaN]) {
		const g = createTurnBudgetGuard(invalid);
		for (let i = 0; i < 5; i += 1) {
			assert.equal(g.onTurnEnd({ outcome: "completed", hasToolResults: true }), undefined);
		}
	}
});

test("child worker scrubs PI_SUBAGENT_MAX_TURNS and emits synchronous turn_end advisories without continue", async () => {
	// 1. Clean final turns at maxTurns - 3 and maxTurns - 1 return undefined, and env is scrubbed
	await withEnv(
		{
			PI_SUBAGENT_CHILD: "1",
			PI_SUBAGENT_ROLE: "coder",
			PI_SUBAGENT_MAX_TURNS: "6",
		},
		async () => {
			const host = createTestHost({});
			assert.equal(process.env.PI_SUBAGENT_MAX_TURNS, undefined, "PI_SUBAGENT_MAX_TURNS scrubbed at init");
			await host.fire("session_start");

			await host.fire("turn_end", { outcome: "completed", toolResults: [{ id: "1" }], entries: [] }); // turn 1
			await host.fire("turn_end", { outcome: "completed", toolResults: [{ id: "2" }], entries: [] }); // turn 2
			const clean3 = await host.fire("turn_end", { outcome: "completed", toolResults: [], entries: [] }); // turn 3
			assert.equal(clean3, undefined);
			await host.fire("turn_end", { outcome: "completed", toolResults: [{ id: "4" }], entries: [] }); // turn 4
			const clean5 = await host.fire("turn_end", { outcome: "completed", toolResults: [], entries: [] }); // turn 5
			assert.equal(clean5, undefined);
		},
	);

	// 2. Continuing tool turns emit advisories, preserve prior entries, and omit continue
	await withEnv(
		{
			PI_SUBAGENT_CHILD: "1",
			PI_SUBAGENT_ROLE: "coder",
			PI_SUBAGENT_MAX_TURNS: "6",
		},
		async () => {
			const host = createTestHost({});
			await host.fire("session_start");

			await host.fire("turn_end", { outcome: "completed", toolResults: [{ id: "1" }], entries: [] }); // 1
			await host.fire("turn_end", { outcome: "completed", toolResults: [{ id: "2" }], entries: [] }); // 2

			const priorEntry = { type: "custom_message", customType: "other", content: "keep me", display: true };
			const res3 = (await host.fire("turn_end", {
				outcome: "completed",
				toolResults: [{ id: "3" }],
				entries: [priorEntry],
			})) as { entries?: Array<Record<string, unknown>>; continue?: unknown } | undefined;

			assert.ok(res3 && Array.isArray(res3.entries));
			assert.equal("continue" in res3, false, "continue must be omitted");
			assert.equal(res3.entries.length, 2);
			assert.deepEqual(res3.entries[0], priorEntry);
			assert.equal(res3.entries[1]?.type, "custom_message");
			assert.equal(res3.entries[1]?.customType, "subagent-turn-budget");
			assert.equal(res3.entries[1]?.display, false);
			assert.match(String(res3.entries[1]?.content ?? ""), /3 turns remain/i);

			await host.fire("turn_end", { outcome: "completed", toolResults: [{ id: "4" }], entries: [] }); // 4

			const res5 = (await host.fire("turn_end", {
				outcome: "completed",
				toolResults: [{ id: "5" }],
				entries: [],
			})) as { entries?: Array<Record<string, unknown>>; continue?: unknown } | undefined;

			assert.ok(res5 && Array.isArray(res5.entries));
			assert.equal("continue" in res5, false, "continue must be omitted");
			assert.equal(res5.entries.length, 1);
			assert.equal(res5.entries[0]?.type, "custom_message");
			assert.equal(res5.entries[0]?.customType, "subagent-turn-budget");
			assert.equal(res5.entries[0]?.display, false);
			assert.match(String(res5.entries[0]?.content ?? ""), /Do NOT call any more tools/i);
		},
	);

	// 3. Error / aborted outcomes and invalid / unset budgets return undefined
	for (const rawMaxTurns of [undefined, "0", "-5", "abc", "3.5"]) {
		await withEnv(
			{
				PI_SUBAGENT_CHILD: "1",
				PI_SUBAGENT_ROLE: "coder",
				PI_SUBAGENT_MAX_TURNS: rawMaxTurns,
			},
			async () => {
				const host = createTestHost({});
				assert.equal(process.env.PI_SUBAGENT_MAX_TURNS, undefined);
				await host.fire("session_start");
				for (let i = 0; i < 5; i += 1) {
					const res = await host.fire("turn_end", {
						outcome: "completed",
						toolResults: [{ id: String(i) }],
						entries: [],
					});
					assert.equal(res, undefined);
				}
			},
		);
	}

	await withEnv(
		{
			PI_SUBAGENT_CHILD: "1",
			PI_SUBAGENT_ROLE: "coder",
			PI_SUBAGENT_MAX_TURNS: "4",
		},
		async () => {
			const host = createTestHost({});
			await host.fire("session_start");
			const errRes = await host.fire("turn_end", {
				outcome: "error",
				toolResults: [{ id: "1" }],
				entries: [],
			}); // turn 1 = maxTurns - 3
			assert.equal(errRes, undefined);
			await host.fire("turn_end", { outcome: "completed", toolResults: [{ id: "2" }], entries: [] }); // turn 2
			const abortRes = await host.fire("turn_end", {
				outcome: "aborted",
				toolResults: [{ id: "3" }],
				entries: [],
			}); // turn 3 = maxTurns - 1
			assert.equal(abortRes, undefined);
		},
	);
});

test("launchRun propagates PI_SUBAGENT_MAX_TURNS for budgeted runs and omits it for unbudgeted runs", async () => {
	await withEnv(
		{
			[MAX_TURNS_ENV]: "99",
		},
		async () => {
			await withTempAgentDir(async (agentDir) => {
				const sessionDir = path.join(agentDir, "subagents", SESSION_ID);
				const prevRunId = "run-unbudgeted-prev";
				const prevRunDir = path.join(sessionDir, prevRunId);
				const prevSessionFile = path.join(prevRunDir, "session", "session.jsonl");
				await mkdir(path.dirname(prevSessionFile), { recursive: true });
				await writeFile(prevSessionFile, JSON.stringify({ type: "session", id: prevRunId }) + "\n", "utf8");
				await writeFile(
					path.join(sessionDir, "runs.json"),
					JSON.stringify([
						{
							id: prevRunId,
							task: "legacy unbudgeted run",
							cwd: process.cwd(),
							runDir: prevRunDir,
							resultPath: path.join(prevRunDir, "result.json"),
							tmuxSession: "pi-sa-prev",
							tmuxTarget: "pi-sa-prev:0.0",
							attachCommand: "",
							status: "completed",
							deliveryState: "consumed",
							createdAt: Date.now() - 1000,
							sessionFile: prevSessionFile,
						},
					]),
					"utf8",
				);

				const spawner = createFakeRpcSpawner();
				const host = createTestHost({ spawnRpc: spawner.spawnRpc });
				await host.fire("session_start");

				// Budgeted run (maxTurns: 5 -> 6 after 15% margin) overwrites inherited PI_SUBAGENT_MAX_TURNS
				const budgetedRes = await host.call("subagent", { task: "budgeted child", maxTurns: 5 });
				const budgetedRun = budgetedRes.details as RunRecord;
				assert.equal(budgetedRun.maxTurns, 6);
				await waitFor(() => spawner.spawned.length === 1);
				assert.equal(spawner.spawned[0]!.options.env[MAX_TURNS_ENV], "6");

				// Unbudgeted run (resumed legacy run with maxTurns === undefined) must delete inherited PI_SUBAGENT_MAX_TURNS
				const unbudgetedRes = await host.call("subagent_resume", {
					id: prevRunId,
					message: "resume without budget",
				});
				const unbudgetedRun = unbudgetedRes.details as RunRecord;
				assert.equal(unbudgetedRun.maxTurns, undefined);
				await waitFor(() => spawner.spawned.length === 2);
				assert.equal(spawner.spawned[1]!.options.env[MAX_TURNS_ENV], undefined);

				await host.fire("session_shutdown");
			});
		},
	);
});

test("subagent_resume propagates PI_SUBAGENT_MAX_TURNS in the resumed child env", async () => {
	await withHarness({ sessionManager: "liveBranch" }, async (harness) => {
		const first = (
			await harness.call("subagent", { task: "budgeted work", handoff: "fork", maxTurns: 5 })
		).details as unknown as RunRecord;
		assert.equal(first.maxTurns, 6);
		assert.equal(harness.spawnedRpc[0]!.options.env[MAX_TURNS_ENV], "6");

		await completeRun(harness, first);

		const resumed = (
			await harness.call("subagent_resume", {
				id: first.id,
				message: "carry on",
			})
		).details as unknown as RunRecord;

		assert.equal(resumed.maxTurns, 6);
		await waitFor(() => harness.spawnedRpc.length === 2, 3_000);
		assert.equal(harness.spawnedRpc[1]!.options.env[MAX_TURNS_ENV], "6");
	});
});
