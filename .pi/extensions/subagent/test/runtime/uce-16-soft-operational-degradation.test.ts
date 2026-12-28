// UCE-16 soft operational degradation (Q29).
//
// These regressions drive the public cache/context, usage/cost, worker
// progress, authorization, and recovery seams with fixture failures and
// side-effect spies. No live credentials, external mutation, cache threshold,
// or real service is used.

import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { test } from "node:test";

import {
	createAuthorizationEngine,
	createCapabilityRegistry,
	createPolicySession,
	registerContextDeltaRuntime,
	resolveRepoPolicyContext,
	type AuthorizationContext,
	type ContextDelta,
	type PermissionRule,
	type WorkerLaunchRecord,
} from "../../../orchestrator/events.ts";
import {
	formatSessionCostStatus,
	readSubagentSessionCost,
	summarizeMainSessionUsage,
	type SubagentSessionCostResult,
} from "../../../session-cost/cost.ts";
import sessionCostExtension from "../../../session-cost/index.ts";
import { createSubagentExtension } from "../../index.ts";
import { buildPlan, failPlanStep, markStepLaunched } from "../../plan.ts";
import { classifyWorkerFailure } from "../../recovery.ts";
import { createFakeHost, type FakeHost } from "../fake-pi.ts";
import { withHarness } from "../support/lifecycle-harness.ts";
import { waitFor, withEnv } from "../helpers.ts";
import type { RunRecord } from "../../index.ts";
import type { PlanRecord } from "../../plan.ts";

const SENTINEL = "uce16-synthetic-secret-do-not-leak";
const FIXED_NOW = 1_800_000_000_000;
const RECOVERY_WAIT_MS = 3_000;

function blocked(value: unknown): value is { block: true; reason?: string } {
	return value !== null && typeof value === "object" && (value as { block?: unknown }).block === true;
}

async function fireToolHook(host: FakeHost, payload: Record<string, unknown>): Promise<unknown> {
	const event = { type: "tool_call", ...payload };
	let result: unknown;
	for (const handler of host.handlers.get("tool_call") ?? []) {
		const value = await handler(event, host.ctx);
		if (value !== undefined) result = value;
		if (blocked(value)) return value;
	}
	return result;
}

function fixtureRegistry() {
	const registry = createCapabilityRegistry();
	registry.registerRepo({ id: "repo:uce16", activation: "Select repo:uce16 in /permissions." });
	registry.registerCapability({
		id: "fixture:write",
		defaultClass: "sensitive",
		tools: ["fixture_write"],
		integrations: ["local"],
		activation: "Approve the exact fixture write capability.",
	});
	registry.registerTool({
		id: "fixture_edit",
		integrationId: "local",
		defaultClass: "ordinary",
		activation: "Use the exact local fixture edit.",
	});
	registry.registerClassification({
		operation: "tool:fixture_edit",
		class: "ordinary",
		capabilities: [],
		source: "uce16-fixture",
		toolId: "fixture_edit",
		integrationId: "local",
		readOnlyDeclarationTrusted: false,
		equivalenceKey: "tool:fixture_edit:v1",
	});
	registry.registerTool({
		id: "fixture_write",
		integrationId: "local",
		defaultClass: "sensitive",
		activation: "Approve the exact fixture write operation.",
	});
	registry.registerClassification({
		operation: "tool:fixture_write",
		class: "sensitive",
		capabilities: ["fixture:write"],
		source: "uce16-fixture",
		toolId: "fixture_write",
		integrationId: "local",
		readOnlyDeclarationTrusted: false,
		equivalenceKey: "tool:fixture_write:v1",
	});
	return registry;
}

function authContext(
	registry: ReturnType<typeof fixtureRegistry>,
	overrides: Partial<AuthorizationContext> = {},
): AuthorizationContext {
	return {
		sessionId: "session:uce16",
		executionId: "execution:uce16",
		runId: "run:uce16",
		taskId: "task:uce16",
		repoId: "repo:uce16",
		actor: "parent",
		role: "coder",
		mode: "implement",
		modeSource: "explicit",
		toolId: "fixture_edit",
		integrationId: "local",
		policyVersion: 1,
		catalogVersion: registry.catalogVersion,
		...overrides,
	};
}

function deliveredDeltas(host: FakeHost): ContextDelta[] {
	return host.messages
		.filter((entry) => entry.message.customType === "orchestrator:context-delta")
		.map((entry) => (entry.message.details as { delta?: ContextDelta } | undefined)?.delta)
		.filter((delta): delta is ContextDelta => Boolean(delta));
}

function providerUsage(input: number, output: number, cacheRead: number, cost: number) {
	return {
		input,
		output,
		cacheRead,
		cacheWrite: 0,
		totalTokens: input + output + cacheRead,
		cost: { total: cost },
	};
}

function launchRecord(): WorkerLaunchRecord {
	const repo = resolveRepoPolicyContext(process.cwd());
	return {
		parentSessionId: "session:parent-uce16",
		workerId: "worker:uce16",
		runId: "run:uce16",
		taskId: "task:uce16",
		repoId: repo.id,
		repoPolicyFile: repo.filePath,
		role: "coder",
		mode: "implement",
		tools: ["read", "bash"],
		integrations: ["local"],
		capabilityCeiling: [],
		policyVersion: 1,
	};
}

async function callPlan(h: Parameters<typeof waitForStepFailure>[0], tasks: Record<string, unknown>[]) {
	const result = await h.call("subagent", { tasks });
	return {
		plan: result.details.plan as unknown as PlanRecord,
		runs: (result.details.runs ?? []) as unknown as RunRecord[],
	};
}

async function stepRuns(h: Parameters<typeof waitForStepFailure>[0], stepId: string): Promise<RunRecord[]> {
	return (await h.readRuns()).filter((run) => run.stepId === stepId);
}

async function waitForStepFailure(h: Parameters<typeof waitForStepFailure>[0], stepId: string): Promise<PlanRecord> {
	let found: PlanRecord | undefined;
	await waitFor(async () => {
		const plan = (await h.readPlans())[0];
		if (!plan) return false;
		found = plan;
		const step = plan.steps.find((candidate) => candidate.id === stepId);
		return step?.status === "failed" && plan.status !== "running";
	}, RECOVERY_WAIT_MS);
	assert.ok(found);
	return found;
}

test("Q29 cache degradation keeps authorized ordinary work running, warns visibly, and reports unknown cache metrics", async () => {
	const registry = fixtureRegistry();
	const engine = createAuthorizationEngine(registry);
	const host = createFakeHost({ sessionId: "uce16-cache", hasUI: false });
	const runtime = registerContextDeltaRuntime(host.pi, {
		contextId: "uce16-cache",
		idSeed: "uce16-fixed",
		now: () => FIXED_NOW,
	});
	runtime.build({ prefix: "STABLE PREFIX", structureVersion: 1 });

	runtime.recordUsage(null, { reason: `prompt cache disabled; password="${SENTINEL}"` });
	const degraded = runtime.getState() as unknown as {
		cache: Record<string, unknown>;
		degradations?: Record<string, unknown>[];
		rebuilds: unknown[];
	};
	assert.equal(degraded.cache.source, "unknown");
	for (const metric of ["uncachedInput", "cacheRead", "cacheWrite", "output", "cost", "promptTokens", "cacheHitRate"]) {
		assert.equal(degraded.cache[metric], "unknown", `${metric} must be unknown, not zero`);
	}
	assert.ok(Array.isArray(degraded.degradations) && degraded.degradations.length >= 1, "degradation is recorded");
	assert.equal(degraded.degradations[0]?.status, "degraded");
	assert.equal(degraded.degradations[0]?.source, "cache");
	assert.match(String(degraded.degradations[0]?.message ?? ""), /cache/i);
	assert.equal(JSON.stringify(runtime.getState()).includes(SENTINEL), false, "degradation warning is redacted");

	// Partial telemetry keeps known metrics while missing buckets stay unknown.
	runtime.recordUsage({ uncachedInput: 12, output: null, cacheRead: null, cacheWrite: null, cost: null });
	const partial = runtime.getState() as unknown as {
		cache: Record<string, unknown>;
		degradations: Record<string, unknown>[];
		rebuilds: unknown[];
	};
	assert.equal(partial.cache.source, "measured");
	assert.equal(partial.cache.uncachedInput, 12);
	assert.equal(partial.cache.cacheRead, "unknown");
	assert.equal(partial.cache.cacheHitRate, "unknown");
	assert.equal(partial.cache.output, "unknown");
	assert.equal(partial.cache.cost, "unknown");

	// Repeated distinct degradation probes stay bounded.
	for (let index = 0; index < 12; index += 1) {
		runtime.recordUsage(null, { reason: `cache probe ${index}; password="${SENTINEL}"` });
	}
	const bounded = runtime.getState() as unknown as { degradations: Record<string, unknown>[] };
	assert.ok(bounded.degradations.length >= 1 && bounded.degradations.length <= 8, "degradation warnings are bounded");
	runtime.flush();
	const progress = deliveredDeltas(host).filter((delta) => delta.kind === "progress");
	assert.ok(progress.length >= 1 && progress.length <= 8, "visible progress warnings stay bounded");
	assert.match(JSON.stringify(progress), /cache/i);
	assert.equal(JSON.stringify(host.messages).includes(SENTINEL), false);
	assert.equal(JSON.stringify(host.appended).includes(SENTINEL), false);

	// The ordinary authorized task continues; no approval prompt or rebuild occurs.
	const rebuilt = runtime.build({ prefix: "STABLE PREFIX", structureVersion: 1 });
	assert.equal(rebuilt.rebuilt, false);
	assert.equal(partial.rebuilds.length, 0);
	let sideEffects = 0;
	const ordinary = await engine.dispatch({
		context: authContext(registry),
		operation: "tool:fixture_edit",
		execute: () => {
			sideEffects += 1;
		},
	});
	assert.equal(ordinary.executed, true, "ordinary authorized work continues during cache degradation");
	assert.equal(sideEffects, 1);
	assert.equal(ordinary.decision.rejection, undefined);
});

test("Q29 transcript cache failure and disabled cost reader degrade visibly with unknown metrics, not zeroes", async () => {
	const root = await mkdtemp(path.join(tmpdir(), "uce16-usage-"));
	try {
		const agentDir = path.join(root, "agent");
		await mkdir(path.join(agentDir, "subagents", "cache-session"), { recursive: true });
		const transcript = path.join(root, "child.jsonl");
		await writeFile(
			transcript,
			`${JSON.stringify({
				type: "message",
				message: {
					role: "assistant",
					usage: providerUsage(10, 5, 2, 0.03),
				},
			})}\n`,
			"utf8",
		);
		await writeFile(
			path.join(agentDir, "subagents", "cache-session", "runs.json"),
			JSON.stringify([{ id: "r1", status: "completed", sessionFile: transcript, usageFromLine: 0 }]),
			"utf8",
		);
		const brokenCache = {
			get size(): number {
				throw new Error(`transcript cache unavailable; password="${SENTINEL}"`);
			},
			get(): never {
				throw new Error(`transcript cache unavailable; password="${SENTINEL}"`);
			},
			set(): never {
				throw new Error(`transcript cache unavailable; password="${SENTINEL}"`);
			},
			clear(): never {
				throw new Error(`transcript cache unavailable; password="${SENTINEL}"`);
			},
		};
		const cached = await readSubagentSessionCost(agentDir, "cache-session", brokenCache);
		assert.equal(cached.input, 10, "cache failure continues uncached and keeps measured usage");
		assert.equal(cached.output, 5);
		assert.equal(cached.cost, 0.03);
		assert.equal(cached.cacheHitRate, 2 / 12);
		assert.ok(cached.degraded?.some((warning) => /cache/i.test(warning)), "cache degradation is visible");
		assert.equal(JSON.stringify(cached).includes(SENTINEL), false, "cache warning is redacted");

		// Missing transcript plus unavailable cache stays unknown rather than zero.
		await writeFile(
			path.join(agentDir, "subagents", "cache-session", "runs.json"),
			JSON.stringify([{ id: "r1", status: "completed", sessionFile: path.join(root, "missing.jsonl"), usageFromLine: 0 }]),
			"utf8",
		);
		const missing = await readSubagentSessionCost(agentDir, "cache-session", brokenCache);
		assert.equal(missing.input, null);
		assert.equal(missing.output, null);
		assert.equal(missing.cacheRead, null);
		assert.equal(missing.cost, null);
		assert.equal(missing.cacheHitRate, null);
		assert.equal(missing.incomplete, true);
		assert.notEqual(missing.input, 0);
		assert.notEqual(missing.cost, 0);
	} finally {
		await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}

	await withHarness({ mode: "tui", model: { provider: "fixture", id: "fixture-model" } }, async (h) => {
		let failReader = true;
		const complete: SubagentSessionCostResult = {
			input: 4,
			output: 2,
			cacheRead: 1,
			cacheWrite: 0,
			totalTokens: 7,
			cost: 0.25,
			turns: 1,
			promptTokens: 5,
			cacheHitRate: 1 / 5,
			incomplete: false,
			warnings: [],
			runCount: 1,
			hasLiveRuns: false,
		};
		sessionCostExtension(h.pi as never, {
			readSubagentCost: async () => {
				if (failReader) throw new Error(`cost reader disabled; password="${SENTINEL}"`);
				return complete;
			},
		});
		h.setEntries([
			{ type: "message", message: { role: "assistant", usage: providerUsage(10, 5, 2, 0.1) } },
		]);
		await h.fire("session_start", { reason: "startup" });
		await waitFor(() => (h.renderFooter(500)?.[1] ?? "").includes("degraded"));

		const degradedFooter = h.renderFooter(500)?.join("\n") ?? "";
		assert.match(degradedFooter, /\$0\.100/, "known main-session cost remains visible");
		assert.match(degradedFooter, /Σunknown/, "unknown subagent cost makes the total unknown, not zero");
		assert.match(degradedFooter, /degraded/i);
		assert.match(degradedFooter, /cost reader disabled/i);
		assert.match(degradedFooter, /sub .*unknown/i, "affected subagent metrics stay unknown");
		assert.equal(degradedFooter.includes("$0.000"), false, "no fabricated zero cost");
		assert.equal(degradedFooter.includes(SENTINEL), false, "cost-reader error is redacted");
		const warningNotices = () =>
			h.notifications.filter((entry) => entry.type === "warning" && /degraded/i.test(entry.message));
		assert.equal(warningNotices().length, 1, "degraded warning is visible and bounded");
		assert.equal(JSON.stringify(h.notifications).includes(SENTINEL), false);

		await h.fire("turn_end");
		await waitFor(() => (h.renderFooter(500)?.[1] ?? "").includes("degraded"));
		assert.equal(warningNotices().length, 1, "repeated degraded polls do not spam warnings");

		failReader = false;
		await h.fire("turn_end");
		await waitFor(() => (h.renderFooter(500)?.[1] ?? "").includes("Σ$0.350"));
		const recovered = h.renderFooter(500)?.join("\n") ?? "";
		assert.doesNotMatch(recovered, /degraded/i, "recovery clears the degraded status");
		assert.match(recovered, /\$0\.100/);
		assert.match(recovered, /sub .*\$0\.250/);
	});

	const degradedUsage: SubagentSessionCostResult = {
		input: null,
		output: null,
		cacheRead: null,
		cacheWrite: null,
		totalTokens: null,
		cost: null,
		turns: 0,
		promptTokens: null,
		cacheHitRate: null,
		incomplete: true,
		warnings: ["cost reader unavailable; affected metrics unknown"],
		degraded: ["cost reader unavailable; affected metrics unknown"],
		runCount: 0,
		hasLiveRuns: false,
	};
	const status = formatSessionCostStatus({
		mainCost: 0.1,
		mainUsage: summarizeMainSessionUsage([
			{ type: "message", message: { role: "assistant", usage: providerUsage(10, 5, 2, 0.1) } },
		]),
		subagentCost: degradedUsage.cost,
		subagentUsage: degradedUsage,
		runCount: 0,
	});
	assert.match(status, /Total cost unknown/);
	assert.match(status, /degraded/i);
	assert.match(status, /cost reader unavailable/i);
	assert.doesNotMatch(status, /\$0\.000/);
});

test("Q29 advisory budget/progress warnings stay bounded and do not stop authorized work or soften denies", async () => {
	const launch = launchRecord();
	await withEnv(
		{
			PI_CODING_AGENT_DIR: path.join(tmpdir(), `uce16-worker-${process.pid}-${Date.now()}`),
			PI_SUBAGENT_CHILD: "1",
			PI_SUBAGENT_RPC: "1",
			PI_ORCHESTRATOR_ROLE: "worker",
			PI_SUBAGENT_ROLE: launch.role,
			PI_SUBAGENT_MAX_TURNS: "6",
			PI_ALLOW_CAPABILITIES: "",
			PI_SUBAGENT_CAPABILITIES: "",
			PI_SUBAGENT_WORKER_LAUNCH: JSON.stringify(launch),
		},
		async () => {
			const host = createFakeHost({
				sessionId: "uce16-worker-progress",
				sessionFile: path.join(tmpdir(), "uce16-worker-progress.jsonl"),
				cwd: process.cwd(),
				hasUI: true,
				trusted: true,
				mode: "rpc",
			});
			host.ctx.ui.select = async () => undefined;
			Object.assign(host.pi, {
				getFlag: () => undefined,
				getActiveTools: () => ["read", "bash", "edit", "write"],
				getThinkingLevel: () => "off",
				registerMessageRenderer: () => undefined,
				registerEntryRenderer: () => undefined,
			});
			createSubagentExtension({} as never)(host.pi);
			await host.fire("session_start", { reason: "startup" });
			await host.fire("before_agent_start", {
				prompt: "Complete the delegated task",
				systemPrompt: "WORKER PREFIX",
				systemPromptOptions: { sections: { base: "stable" } },
			});

			for (let turn = 1; turn <= 6; turn += 1) {
				await host.fire("turn_end", {
					outcome: "completed",
					toolResults: [{ id: `turn-${turn}` }],
					entries: [],
				});
			}
			const progress = deliveredDeltas(host).filter((delta) => delta.kind === "progress");
			assert.equal(progress.length, 2, "turn-budget advisories are bounded to the two configured warnings");
			for (const delta of progress) {
				const payload = delta.payload as { source?: string; text?: string };
				assert.equal(payload.source, "subagent-turn-budget");
				assert.ok((payload.text ?? "").length > 0 && (payload.text ?? "").length <= 600);
			}

			// Authorized ordinary work continues after advisories.
			assert.equal(
				await fireToolHook(host, {
					toolName: "read",
					toolCallId: "call:uce16-read",
					input: { path: "README.md" },
				}),
				undefined,
				"ordinary worker read remains allowed after advisory warnings",
			);
			// Sensitive work is still denied without an explicit user grant.
			const denied = await fireToolHook(host, {
				toolName: "bash",
				toolCallId: "call:uce16-push",
				input: { command: "git push origin main" },
			});
			assert.ok(blocked(denied), "sensitive operation must still deny after advisory warnings");
			assert.match(denied.reason ?? "", /denied|approval|permission/);
		},
	);
});

test("Q29/Q5 retryable worker failure warns softly, retries within bound, and asks consent at exhaustion", async () => {
	const parentCalls: unknown[] = [];
	await withHarness(
		{
			maxConcurrent: "4",
			extensionDeps: {
				parentTakeover: (request: unknown) => {
					parentCalls.push(request);
					return { executed: true, output: "must not run on deny" };
				},
			} as never,
		},
		async (h) => {
			h.setSelectAnswer("Deny");
			await callPlan(h, [
				{
					id: "flaky",
					task: `fixture scoped task; password="${SENTINEL}"`,
					role: "coder",
					tools: ["read", "bash"],
					maxTurns: 3,
					retries: 1,
				},
			]);
			const drive = async (expected: number) => {
				let run: RunRecord | undefined;
				await waitFor(async () => {
					const runs = await stepRuns(h, "flaky");
					run = runs.at(-1);
					return runs.length === expected && run?.status === "running";
				}, RECOVERY_WAIT_MS);
				assert.ok(run);
				const child = await h.waitForChild(run.id);
				child.emit("error", new Error(`spawn EAGAIN: worker unavailable; password="${SENTINEL}"`));
			};
			await drive(1);
			await waitFor(async () => (await stepRuns(h, "flaky")).length === 2, RECOVERY_WAIT_MS);
			const retryNotices = h.notifications.filter(
				(entry) => entry.type === "warning" && /retry|attempt/i.test(entry.message),
			);
			assert.ok(retryNotices.length >= 1, "recoverable retry produces a visible soft warning");
			assert.ok(retryNotices.length <= 3, "recoverable warnings stay bounded");
			assert.equal(JSON.stringify(h.notifications).includes(SENTINEL), false, "warning text is redacted");
			await drive(2);

			await waitFor(() => h.selectCalls.length === 1, RECOVERY_WAIT_MS);
			assert.match(h.selectCalls[0]!.title, /recovery|attempt|takeover/i);
			assert.equal(JSON.stringify(h.selectCalls).includes(SENTINEL), false);
			await waitForStepFailure(h, "flaky");
			assert.equal((await stepRuns(h, "flaky")).length, 2, "configured non-default bound is honored");
			assert.equal(parentCalls.length, 0, "denied takeover causes no parent execution");
		},
	);
});

test("Q29 ambiguous external mutation never retries, reroutes, or emits a retry warning", async () => {
	const parentCalls: unknown[] = [];
	await withHarness(
		{
			maxConcurrent: "4",
			extensionDeps: {
				parentTakeover: (request: unknown) => {
					parentCalls.push(request);
					return { executed: true };
				},
			} as never,
		},
		async (h) => {
			h.setSelectAnswer("Allow parent takeover");
			await callPlan(h, [{ id: "jira", task: "update the issue", retries: 2 }]);
			const run = (await stepRuns(h, "jira"))[0];
			assert.ok(run);
			const child = await h.waitForChild(run.id);
			child.emitRecord({
				type: "tool_execution_start",
				toolCallId: "call:uce16-jira",
				toolName: "jira_add_comment",
				args: { issueKey: "PROJ-1", body: "mocked fixture comment" },
			});
			child.emitRecord({
				type: "tool_execution_end",
				toolCallId: "call:uce16-jira",
				toolName: "jira_add_comment",
				isError: true,
				result: { content: [{ type: "text", text: "request timed out after send; outcome ambiguous" }] },
			});
			child.emitRecord({
				type: "agent_end",
				willRetry: false,
				messages: [
					{
						role: "assistant",
						content: [{ type: "text", text: "Jira update outcome ambiguous" }],
						stopReason: "error",
						errorMessage: "jira_add_comment request timed out after send; outcome ambiguous",
					},
				],
			});
			child.emitRecord({ type: "agent_settled" });
			child.exitWith(1);
			const failed = await waitForStepFailure(h, "jira");
			await new Promise((resolve) => setTimeout(resolve, 100));
			assert.equal(failed.steps[0]?.attempts, 1, "ambiguous external mutation must not retry");
			assert.equal((await stepRuns(h, "jira")).length, 1);
			assert.equal(h.selectCalls.length, 0);
			assert.equal(parentCalls.length, 0);
			assert.equal(
				h.notifications.some((entry) => entry.type === "warning" && /retry|attempt/i.test(entry.message)),
				false,
				"ambiguous mutation is not presented as a recoverable retry",
			);
		},
	);
});

test("Q29 operational degradation never softens denied writes, review/plan ceilings, hard-host, malformed/stale policy, nonretryable, or cancelled work", async () => {
	const registry = fixtureRegistry();
	const engine = createAuthorizationEngine(registry);
	let sideEffects = 0;

	// Denied sensitive write: explicit user denial wins before side effects.
	const denied = await engine.dispatch({
		context: authContext(registry, { toolId: "fixture_write" }),
		operation: "tool:fixture_write",
		input: { path: "src/app.ts", content: "changed" },
		approve: (decision) => ({ allowed: false, ruleId: "approval:uce16-deny", scopeKey: decision.approvalScopeKey }),
		execute: () => {
			sideEffects += 1;
		},
	});
	assert.equal(denied.executed, false);
	assert.equal(sideEffects, 0);
	assert.equal(denied.decision.rejection?.code, "approval-denied");
	assert.equal(denied.decision.rejection?.source, "permission");
	assert.equal(denied.decision.rejection?.retryable, false);

	// Explicit review/plan mutation ceilings still deny before side effects.
	for (const mode of ["review", "plan"] as const) {
		const modeDenied = await engine.dispatch({
			context: authContext(registry, { mode, modeSource: "explicit", toolId: "write", integrationId: "local" }),
			operation: "tool:write",
			input: { path: "src/app.ts", content: "changed" },
			execute: () => {
				sideEffects += 1;
			},
		});
		assert.equal(modeDenied.executed, false, `${mode} mutation`);
		assert.equal(sideEffects, 0, `${mode} side effect`);
		assert.equal(modeDenied.decision.rejection?.code, "mode-denied");
		assert.equal(modeDenied.decision.rejection?.source, "mode");
		assert.equal(modeDenied.decision.rejection?.retryable, false);
	}

	// Hard-host protection remains non-overridable with an allow rule and approval.
	const allowHost: PermissionRule = {
		id: "rule:uce16-allow-host",
		scope: "session",
		effect: "allow",
		duration: "session",
		operation: "host:socket-chmod",
		toolId: "bash",
		integrationId: "local",
		repoId: "repo:uce16",
		createdBy: "user",
	};
	const base = engine.authorize(authContext(registry, { toolId: "bash" }), "host:socket-chmod");
	const hardHost = engine.authorize(authContext(registry, { toolId: "bash" }), "host:socket-chmod", {
		rules: [allowHost],
		approval: { allowed: true, ruleId: "approval:uce16-host", scopeKey: base.approvalScopeKey },
	});
	assert.equal(hardHost.allowed, false);
	assert.equal(hardHost.rejection?.code, "hard-denied");
	assert.equal(hardHost.rejection?.source, "host");
	assert.equal(hardHost.rejection?.retryable, false);

	// Malformed policy file fails closed with structured policy-invalid behavior.
	const root = await mkdtemp(path.join(tmpdir(), "uce16-malformed-"));
	try {
		const cwd = path.join(root, "repo");
		const agentDir = path.join(root, "agent");
		await mkdir(path.join(cwd, ".pi"), { recursive: true });
		await mkdir(agentDir, { recursive: true });
		await writeFile(path.join(cwd, ".pi", "permissions.json"), "{not-json\n", "utf8");
		await withEnv({ PI_CODING_AGENT_DIR: agentDir }, async () => {
			const policy = createPolicySession({ actor: "parent" });
			policy.reconstruct({
				cwd,
				sessionManager: {
					getSessionId: () => "session:uce16-malformed",
					getSessionFile: () => path.join(agentDir, "parent.jsonl"),
					getBranch: () => [],
				},
			} as never);
			const malformed = await policy.evaluateCapabilities(
				{
					toolName: "edit",
					toolCallId: "call:uce16-malformed",
					input: { path: "src/app.ts", oldText: "a", newText: "b" },
				},
				{ hasUI: true, ui: { select: async () => "Allow for session" } } as never,
			);
			assert.ok(blocked(malformed));
			assert.match(malformed.reason ?? "", /policy-invalid/);
			assert.match(malformed.reason ?? "", /permissions\.json/);
		});
	} finally {
		await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}

	// Failure classes that may never retry/reroute remain nonretryable.
	const classifications = [
		classifyWorkerFailure({
			status: "failed",
			error: "permission-denied: approval denied",
			failure: { phase: "settled", authorizationDenied: true },
		}),
		classifyWorkerFailure({
			status: "failed",
			error: "hard-denied: host:root-delete blocked",
			failure: { phase: "settled" },
		}),
		classifyWorkerFailure({
			status: "failed",
			error: "worker-policy-stale: capability execution paused",
			failure: { phase: "settled" },
		}),
		classifyWorkerFailure({
			status: "failed",
			error: "spawn EAGAIN: worker unavailable",
			failure: { phase: "startup", launchError: true, sawToolExecution: false },
		}),
		classifyWorkerFailure({ status: "cancelled", cancelled: true }),
		classifyWorkerFailure({
			status: "failed",
			error: "jira_add_comment timed out after send; outcome ambiguous",
			failure: { phase: "settled", externalMutation: { toolId: "jira_add_comment", failed: true } },
		}),
	];
	assert.deepEqual(
		classifications.map((classification) => [
			classification.kind,
			classification.retryable,
			classification.takeoverAllowed,
		]),
		[
			["authorization-denied", false, false],
			["hard-host-block", false, false],
			["policy-stale", false, false],
			["launch-unavailable", true, true],
			["cancelled", false, false],
			["ambiguous-external-mutation", false, false],
		],
	);

	// Nonretryable, denied, hard-host, stale-policy, cancelled, and ambiguous plan
	// failures never launch another attempt or offer parent takeover.
	for (const [label, classification] of [
		["authorization-denied", classifications[0]!],
		["hard-host", classifications[1]!],
		["policy-stale", classifications[2]!],
		["cancelled", classifications[4]!],
		["ambiguous", classifications[5]!],
	] as const) {
		const built = buildPlan("plan-uce16", [
			{
				id: "step",
				task: "fixture operation",
				cwd: "/tmp",
				provider: "fixture",
				model: "fixture-model",
				thinking: "off",
				handoff: "standalone",
				trusted: true,
				retries: 2,
			},
		], {}, FIXED_NOW);
		assert.equal(built.ok, true);
		const plan = built.plan;
		assert.equal(markStepLaunched(plan, "step", "run-1"), true);
		const advance = failPlanStep(plan, "step", "fixture failure", FIXED_NOW + 1, classification);
		assert.deepEqual(advance.launch, [], `${label} failure must not retry`);
		assert.equal(advance.takeover, undefined, `${label} failure must not offer takeover`);
	}
});
