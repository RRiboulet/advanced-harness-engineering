// UCE-08 bounded worker recovery and takeover consent.
//
// These regressions drive the public subagent plan/run seam over the fixture
// RPC worker harness. Failure classes are produced by the fixture worker and
// its RPC supervisor; no real process, credential, Jira or external mutation
// is used. A spy parent-takeover executor records every parent call.

import assert from "node:assert/strict";
import { test } from "node:test";

import {
	buildWorkerAuthorizationRequest,
	buildWorkerPolicySyncRequest,
	createCapabilityRegistry,
	createAuthorizationEngine,
	PARENT_TAKEOVER_MESSAGE_TYPE,
	parseWorkerLaunchRecordEnv,
	resolveRepoPolicyContext,
	ORCHESTRATION_EVENTS,
	subscribeOrchestrationEvent,
	WORKER_AUTHORIZATION_PREFIX,
	WORKER_LAUNCH_ENV,
	WORKER_POLICY_SYNC_PREFIX,
	type AuthorizationContext,
	type PermissionRule,
} from "../../../orchestrator/events.ts";
import orchestratorExtension from "../../../orchestrator/index.ts";
import type { RunRecord, SubagentTestHooks } from "../../index.ts";
import { workerRecoveryIdempotencyKey } from "../../recovery.ts";
import type { PlanRecord } from "../../plan.ts";
import { createFakeHost } from "../fake-pi.ts";
import { withHarness, type Harness } from "../support/lifecycle-harness.ts";
import { waitFor } from "../helpers.ts";

const TAKE_OVER = "Allow parent takeover";
const DENY = "Deny";

interface TakeoverRequestLike {
	idempotencyKey: string;
	parentSessionId: string;
	planId?: string;
	stepId?: string;
	runId: string;
	operationId: string;
	taskId: string;
	repoId: string;
	role?: string;
	mode: string;
	task: string;
	cwd: string;
	provider: string;
	model: string;
	thinking: string;
	tools: string[];
	skills?: string[];
	eligibleSkills?: string[];
	capabilities: string[];
	maxTurns?: number;
	failure: {
		kind: string;
		equivalenceKey: string;
		attempts: number;
		maxAttempts: number;
	};
}

async function callPlan(
	h: Harness,
	tasks: Record<string, unknown>[],
	options: Record<string, unknown> = {},
): Promise<{ plan: PlanRecord; runs: RunRecord[] }> {
	const result = await h.call("subagent", { tasks, ...options });
	return {
		plan: result.details.plan as unknown as PlanRecord,
		runs: (result.details.runs ?? []) as unknown as RunRecord[],
	};
}

async function readPlan(h: Harness): Promise<PlanRecord | undefined> {
	return (await h.readPlans())[0];
}

async function stepRuns(h: Harness, stepId: string): Promise<RunRecord[]> {
	return (await h.readRuns()).filter((run) => run.stepId === stepId);
}

async function driveLaunchUnavailableAttempts(
	h: Harness,
	stepId: string,
	expectedAttempt: number,
): Promise<RunRecord> {
	let run: RunRecord | undefined;
	await waitFor(async () => {
		const runs = await stepRuns(h, stepId);
		run = runs.at(-1);
		return runs.length === expectedAttempt && run?.status === "running";
	});
	assert.ok(run, `attempt ${expectedAttempt} never started`);
	const child = await h.waitForChild(run.id);
	child.emit("error", new Error("spawn EAGAIN: worker unavailable"));
	return run;
}

function scopeOf(run: RunRecord) {
	return {
		task: run.task,
		cwd: run.cwd,
		role: run.role,
		tools: run.tools,
		skills: run.skills,
		eligibleSkills: run.eligibleSkills,
		executionMode: run.executionMode,
		capabilities: run.capabilities,
		maxTurns: run.maxTurns,
	};
}

function launchRecord(h: Harness, runId: string) {
	const entry = h.spawnedRpc.find((candidate) => candidate.runId === runId);
	assert.ok(entry, `no spawn recorded for ${runId}`);
	const launch = parseWorkerLaunchRecordEnv(entry.options.env[WORKER_LAUNCH_ENV]);
	assert.ok(launch, `no trusted launch record for ${runId}`);
	return { entry, launch };
}

const RECOVERY_WAIT_MS = 3_000;

async function waitForStepFailure(h: Harness, stepId: string): Promise<PlanRecord> {
	let found: PlanRecord | undefined;
	await waitFor(async () => {
		const plan = await readPlan(h);
		if (!plan) return false;
		found = plan;
		const step = plan.steps.find((candidate) => candidate.id === stepId);
		return step?.status === "failed" && plan.status !== "running";
	}, RECOVERY_WAIT_MS);
	assert.ok(found);
	return found;
}

test("a retryable fixture worker stops at the configured non-default bound, then asks consent; denial makes no parent call", async () => {
	const parentCalls: TakeoverRequestLike[] = [];
	await withHarness(
		{
			maxConcurrent: "4",
			extensionDeps: {
				parentTakeover: (request: TakeoverRequestLike) => {
					parentCalls.push(request);
					return { executed: true, output: "should not run on deny" };
				},
			} as never,
		},
		async (h) => {
			h.setSelectAnswer(DENY);
			const { plan, runs } = await callPlan(h, [
				{
					id: "flaky",
					task: "fixture scoped operation",
					role: "coder",
					tools: ["read", "bash"],
					capabilities: ["git:push"],
					maxTurns: 3,
					retries: 2,
				},
			]);
			assert.equal(plan.steps[0]?.retries, 2, "tests must run with an explicitly configured non-default bound");
			assert.equal(runs.length, 1);

			for (const attempt of [1, 2, 3]) {
				await driveLaunchUnavailableAttempts(h, "flaky", attempt);
			}

			await waitFor(() => h.selectCalls.length === 1, RECOVERY_WAIT_MS);
			const prompt = h.selectCalls[0]!;
			assert.match(prompt.title, /recovery|attempt|takeover/i);
			assert.match(prompt.title, /repo/i);
			assert.deepEqual(prompt.options, [TAKE_OVER, DENY]);

			const failed = await waitForStepFailure(h, "flaky");
			const finalRuns = await stepRuns(h, "flaky");
			assert.equal(finalRuns.length, 3, "the configured bound is three total attempts (one + two retries)");
			assert.equal(failed.steps[0]?.attempts, 3);
			assert.equal(failed.steps[0]?.retries, 2);
			assert.equal(finalRuns.filter((run) => run.status === "failed").length, 3);
			assert.equal(h.spawnedRpc.filter((entry) => entry.runId).length, 3, "no attempt exists past the bound");

			const firstScope = scopeOf(finalRuns[0]!);
			for (const run of finalRuns) {
				assert.deepEqual(scopeOf(run), firstScope, "retries preserve the exact original scope");
			}
			assert.equal(parentCalls.length, 0, "denied takeover must cause no parent call");
			assert.ok(h.selectCalls[0]?.title.includes("fixture scoped operation") === false, "prompt does not echo full task text");
		},
	);
});

test("allowed takeover executes only the original scoped operation once recovery is exhausted", async () => {
	const parentCalls: TakeoverRequestLike[] = [];
	await withHarness(
		{
			maxConcurrent: "4",
			extensionDeps: {
				parentTakeover: (request: TakeoverRequestLike) => {
					parentCalls.push(request);
					return { executed: true, output: "parent completed the original operation" };
				},
			} as never,
		},
		async (h) => {
			h.setSelectAnswer(TAKE_OVER);
			await callPlan(h, [
				{
					id: "flaky",
					task: "fixture scoped operation",
					role: "coder",
					tools: ["read", "bash"],
					capabilities: ["git:push"],
					maxTurns: 3,
					retries: 2,
				},
			]);
			for (const attempt of [1, 2, 3]) {
				await driveLaunchUnavailableAttempts(h, "flaky", attempt);
			}
			await waitFor(() => parentCalls.length === 1, RECOVERY_WAIT_MS);
			const failed = await waitForStepFailure(h, "flaky");
			const runs = await stepRuns(h, "flaky");
			assert.equal(runs.length, 3);
			assert.equal(failed.status, "failed");

			const request = parentCalls[0]!;
			const original = runs.at(-1)!;
			assert.equal(request.planId, failed.id);
			assert.equal(request.stepId, "flaky");
			assert.equal(request.runId, original.id);
			assert.equal(request.operationId, original.stepId);
			assert.equal(request.task, original.task);
			assert.equal(request.cwd, original.cwd);
			assert.equal(request.provider, original.provider);
			assert.equal(request.model, original.model);
			assert.equal(request.thinking, original.thinking);
			assert.equal(request.role, original.role);
			assert.equal(request.mode, original.executionMode);
			assert.deepEqual(request.tools, original.tools);
			assert.deepEqual(request.skills ?? [], original.skills ?? []);
			assert.deepEqual(request.eligibleSkills ?? [], original.eligibleSkills ?? []);
			assert.deepEqual(request.capabilities, original.capabilities);
			assert.equal(request.maxTurns, original.maxTurns);
			assert.equal(request.failure.kind, "launch-unavailable");
			assert.equal(request.failure.attempts, 3);
			assert.equal(request.failure.maxAttempts, 3);
			assert.match(request.idempotencyKey, /flaky/);
			assert.equal(h.spawnedRpc.filter((entry) => entry.runId).length, 3, "takeover never launches another worker");
			assert.equal(parentCalls.length, 1);
		},
	);
});

test("parallel duplicate finalization consumes one parent-takeover once grant at most once", async () => {
	const repoId = resolveRepoPolicyContext(process.cwd()).id;
	const registry = createCapabilityRegistry();
	registry.registerRepo({ id: repoId, activation: "Select the UCE-08 fixture repo." });
	registry.registerIntegration({
		id: "fixture-parent",
		defaultClass: "sensitive",
		tools: ["fixture_parent_op"],
		activation: "Approve the fixture parent operation.",
	});
	registry.registerTool({
		id: "fixture_parent_op",
		integrationId: "fixture-parent",
		defaultClass: "sensitive",
		activation: "Approve the fixture parent operation.",
	});
	registry.registerCapability({
		id: "fixture:parent",
		defaultClass: "sensitive",
		tools: ["fixture_parent_op"],
		integrations: ["fixture-parent"],
		activation: "Approve the fixture parent operation.",
	});
	registry.registerClassification({
		operation: "fixture.parent-operation",
		class: "sensitive",
		capabilities: ["fixture:parent"],
		source: "uce-08-fixture",
		toolId: "fixture_parent_op",
		integrationId: "fixture-parent",
		readOnlyDeclarationTrusted: false,
		equivalenceKey: "fixture.parent-operation:v1",
	});
	const trustedRules: PermissionRule[] = [];
	let onceConsumed = false;
	const engine = createAuthorizationEngine(registry, {
		getTrustedRules: () => trustedRules,
		consumeTrustedRule: (rule) => {
			const index = trustedRules.findIndex((candidate) => candidate.id === rule.id && candidate.duration === "once");
			if (index < 0) return false;
			trustedRules.splice(index, 1);
			onceConsumed = true;
			return true;
		},
	});
	const executorCalls: TakeoverRequestLike[] = [];
	const parentSpy = { calls: 0 };
	const rulesByKey = new Map<string, PermissionRule>();
	const executor = async (request: TakeoverRequestLike) => {
		executorCalls.push(request);
		const context: AuthorizationContext = {
			sessionId: request.parentSessionId,
			executionId: `execution:${request.idempotencyKey}`,
			runId: request.runId,
			taskId: request.taskId,
			repoId: request.repoId,
			actor: "parent",
			role: request.role ?? "coder",
			mode: request.mode as AuthorizationContext["mode"],
			modeSource: "explicit",
			toolId: "fixture_parent_op",
			integrationId: "fixture-parent",
			policyVersion: 1,
			catalogVersion: 1,
		};
		const input = { operationId: request.operationId, taskId: request.taskId, idempotencyKey: request.idempotencyKey };
		if (!rulesByKey.has(request.idempotencyKey)) {
			const pre = engine.authorize(context, "fixture.parent-operation", { input, consumeApproval: false });
			const rule: PermissionRule = {
				id: `rule:once:${request.idempotencyKey}`,
				scope: "session",
				effect: "allow",
				duration: "once",
				operation: "fixture.parent-operation",
				capabilityIds: ["fixture:parent"],
				toolId: "fixture_parent_op",
				integrationId: "fixture-parent",
				repoId: request.repoId,
				actor: "parent",
				sessionId: request.parentSessionId,
				runId: request.runId,
				taskId: request.taskId,
				grantScopeKey: pre.grantScopeKey,
				invocationScopeKey: pre.invocationScopeKey,
				createdBy: "user",
			};
			rulesByKey.set(request.idempotencyKey, rule);
			trustedRules.push(rule);
		}
		const result = await engine.dispatch({
			context,
			operation: "fixture.parent-operation",
			input,
			execute: () => {
				parentSpy.calls += 1;
				return { ok: true };
			},
		});
		return result.executed
			? { executed: true, output: "fixture parent executed once" }
			: { executed: false, error: result.decision.rejection?.code ?? "denied" };
	};
	let hooks: SubagentTestHooks | undefined;
	await withHarness(
		{
			maxConcurrent: "4",
			extensionDeps: {
				parentTakeover: executor,
				onTestHooks: (value: SubagentTestHooks) => {
					hooks = value;
				},
			} as never,
		},
		async (h) => {
			h.setSelectAnswer(TAKE_OVER);
			await callPlan(h, [{ id: "flaky", task: "fixture once operation", retries: 0 }]);
			const run = (await stepRuns(h, "flaky"))[0];
			assert.ok(run);
			await h.waitForChild(run.id);
			assert.ok(hooks);
			const liveRun = hooks.runs.get(run.id);
			assert.ok(liveRun, "the live run record must exist for finalizeRun");
			const failedResult = {
				version: 1,
				status: "failed" as const,
				output: "",
				error: "spawn EAGAIN: worker unavailable",
				finishedAt: Date.now(),
				failure: { phase: "startup", launchError: true, sawToolExecution: false },
			};
			await Promise.all([
				hooks.finalizeRun(liveRun, failedResult as never),
				hooks.finalizeRun(liveRun, failedResult as never),
			]);
			await waitFor(() => executorCalls.length >= 1, RECOVERY_WAIT_MS);
			const failed = await waitForStepFailure(h, "flaky");
			await new Promise((resolve) => setTimeout(resolve, 100));
			assert.equal(executorCalls.length, 1, "parallel duplicate settlement cannot execute takeover twice");
			assert.equal(parentSpy.calls, 1, "the once grant permits exactly one parent execution");
			assert.equal(onceConsumed, true);
			assert.equal(h.selectCalls.length, 1, "only one consent prompt is shown");
			assert.equal(failed.steps[0]?.status, "failed");
			assert.equal((await stepRuns(h, "flaky")).length, 1);

			// Replaying the same takeover request through the trusted engine cannot reuse
			// the consumed once grant and fires no side effect.
			const result = await executor(executorCalls[0]!);
			assert.equal(result.executed, false);
			assert.equal(parentSpy.calls, 1, "consumed once grant never replays the spy");
		},
	);
});

test("ambiguous mocked Jira write failure never retries or reroutes", async () => {
	const parentCalls: TakeoverRequestLike[] = [];
	await withHarness(
		{
			maxConcurrent: "4",
			extensionDeps: {
				parentTakeover: (request: TakeoverRequestLike) => {
					parentCalls.push(request);
					return { executed: true };
				},
			} as never,
		},
		async (h) => {
			h.setSelectAnswer(TAKE_OVER);
			await callPlan(h, [{ id: "jira", task: "update the issue", retries: 2 }]);
			const run = (await stepRuns(h, "jira"))[0];
			assert.ok(run);
			const child = await h.waitForChild(run.id);
			child.emitRecord({
				type: "tool_execution_start",
				toolCallId: "call:jira-write",
				toolName: "jira_add_comment",
				args: { issueKey: "PROJ-1", body: "mocked fixture comment" },
			});
			child.emitRecord({
				type: "tool_execution_end",
				toolCallId: "call:jira-write",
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
			assert.equal(h.spawnedRpc.filter((entry) => entry.runId).length, 1);
			assert.equal(h.selectCalls.length, 0, "ambiguous mutation never offers parent takeover");
			assert.equal(parentCalls.length, 0);
		},
	);
});

test("nonretryable worker failure never retries or reroutes", async () => {
	const parentCalls: TakeoverRequestLike[] = [];
	await withHarness(
		{
			maxConcurrent: "4",
			extensionDeps: {
				parentTakeover: (request: TakeoverRequestLike) => {
					parentCalls.push(request);
					return { executed: true };
				},
			} as never,
		},
		async (h) => {
			h.setSelectAnswer(TAKE_OVER);
			await callPlan(h, [{ id: "bad", task: "deterministic validation failure", retries: 2 }]);
			const run = (await stepRuns(h, "bad"))[0];
			assert.ok(run);
			await h.failRun(run, { error: "validation failed: deterministic worker error", stopReason: "error" });
			const failed = await waitForStepFailure(h, "bad");
			await new Promise((resolve) => setTimeout(resolve, 100));
			assert.equal(failed.steps[0]?.attempts, 1);
			assert.equal((await stepRuns(h, "bad")).length, 1);
			assert.equal(h.selectCalls.length, 0);
			assert.equal(parentCalls.length, 0);
		},
	);
});

test("authorization denial and hard-host blocks never retry or reroute", async () => {
	for (const error of [
		"permission-denied (permission/default): approval-denied; the exact operation was denied",
		"hard-denied (host/default): host:root-delete blocked; do not retry",
	]) {
		const parentCalls: TakeoverRequestLike[] = [];
		await withHarness(
			{
				maxConcurrent: "4",
				extensionDeps: {
					parentTakeover: (request: TakeoverRequestLike) => {
						parentCalls.push(request);
						return { executed: true };
					},
				} as never,
			},
			async (h) => {
				h.setSelectAnswer(TAKE_OVER);
				await callPlan(h, [{ id: "blocked", task: "denied fixture operation", retries: 2 }]);
				const run = (await stepRuns(h, "blocked"))[0];
				assert.ok(run);
				await h.failRun(run, { error, stopReason: "error" });
				const failed = await waitForStepFailure(h, "blocked");
				await new Promise((resolve) => setTimeout(resolve, 100));
				assert.equal(failed.steps[0]?.attempts, 1, error);
				assert.equal((await stepRuns(h, "blocked")).length, 1);
				assert.equal(h.selectCalls.length, 0, error);
				assert.equal(parentCalls.length, 0, error);
			},
		);
	}
});

test("real worker authorization denial is nonretryable recovery", async () => {
	const parentCalls: TakeoverRequestLike[] = [];
	await withHarness(
		{
			maxConcurrent: "4",
			extensionDeps: {
				parentTakeover: (request: TakeoverRequestLike) => {
					parentCalls.push(request);
					return { executed: true };
				},
				authorizeWorker: () => ({ allowed: false, reason: "denied by user fixture" }),
			} as never,
		},
		async (h) => {
			h.setSelectAnswer(TAKE_OVER);
			await callPlan(h, [{ id: "denied", task: "worker approval denial fixture", retries: 2 }]);
			const run = (await stepRuns(h, "denied"))[0];
			assert.ok(run);
			const { launch } = launchRecord(h, run.id);
			const child = await h.waitForChild(run.id);
			const decisionContext: AuthorizationContext = {
				sessionId: launch.runId,
				parentSessionId: launch.parentSessionId,
				workerId: launch.workerId,
				runId: launch.runId,
				taskId: launch.taskId,
				repoId: launch.repoId,
				actor: "worker",
				role: launch.role,
				mode: launch.mode,
				modeSource: "none",
				executionId: "execution:uce08-denial",
				toolId: "bash",
				integrationId: "local",
				policyVersion: launch.policyVersion ?? 1,
				catalogVersion: 1,
			};
			const request = buildWorkerAuthorizationRequest(
				{
					approvalScopeKey: "approval:uce08-denial",
					grantScopeKey: "grant:uce08-denial",
					invocationScopeKey: "invocation:uce08-denial",
					context: decisionContext,
					classifications: [
						{ operation: "shell:ordinary", source: "uce-08-fixture", capabilities: [] },
					],
				},
				launch,
			);
			child.emitRecord({
				type: "extension_ui_request",
				id: "uce08-denial-1",
				method: "select",
				title: `${WORKER_AUTHORIZATION_PREFIX}${JSON.stringify(request)}`,
				options: ["Allow once", "Allow for session", "Deny"],
			});
			await waitFor(() => child.uiResponses.length >= 1, RECOVERY_WAIT_MS);
			child.emitRecord({
				type: "agent_end",
				willRetry: false,
				messages: [
					{
						role: "assistant",
						content: [{ type: "text", text: "Worker operation denied." }],
						stopReason: "error",
						errorMessage: "permission-denied: worker grant denied by explicit user choice",
					},
				],
			});
			child.emitRecord({ type: "agent_settled" });
			child.exitWith(1);
			const failed = await waitForStepFailure(h, "denied");
			await new Promise((resolve) => setTimeout(resolve, 100));
			assert.equal(failed.steps[0]?.attempts, 1);
			assert.equal((await stepRuns(h, "denied")).length, 1);
			assert.equal(h.selectCalls.length, 0);
			assert.equal(parentCalls.length, 0);
		},
	);
});

test("cancellation never retries or reroutes", async () => {
	const parentCalls: TakeoverRequestLike[] = [];
	await withHarness(
		{
			maxConcurrent: "4",
			extensionDeps: {
				parentTakeover: (request: TakeoverRequestLike) => {
					parentCalls.push(request);
					return { executed: true };
				},
			} as never,
		},
		async (h) => {
			h.setSelectAnswer(TAKE_OVER);
			await callPlan(h, [{ id: "cancelme", task: "cancel fixture worker", retries: 2 }]);
			const run = (await stepRuns(h, "cancelme"))[0];
			assert.ok(run);
			await h.call("subagent_cancel", { id: run.id });
			await waitFor(async () => (await h.readPlans())[0]?.status === "cancelled");
			await new Promise((resolve) => setTimeout(resolve, 100));
			const finalRuns = await stepRuns(h, "cancelme");
			assert.equal(finalRuns.length, 1);
			assert.equal(finalRuns[0]?.status, "cancelled");
			assert.equal(h.selectCalls.length, 0);
			assert.equal(parentCalls.length, 0);
		},
	);
});

test("stale or disconnected worker policy channel fails closed without retry or reroute", async () => {
	const staleRejection = {
		contractVersion: 2,
		code: "worker-policy-stale",
		source: "worker",
		decidedBy: "default",
		retryable: false,
		remedy: "Apply the current trusted parent policy version before retrying capability execution.",
		equivalenceKey: "worker-policy:worker-policy-stale:v1",
	};
	const scenarios = [
		{ label: "stale policy rejection", syncWorkerPolicy: () => ({ ok: false, rejection: staleRejection }) },
		{ label: "disconnected policy channel", syncWorkerPolicy: undefined },
	];
	for (const scenario of scenarios) {
		const parentCalls: TakeoverRequestLike[] = [];
		await withHarness(
			{
				maxConcurrent: "4",
				extensionDeps: {
					parentTakeover: (request: TakeoverRequestLike) => {
						parentCalls.push(request);
						return { executed: true };
					},
					...(scenario.syncWorkerPolicy ? { syncWorkerPolicy: scenario.syncWorkerPolicy } : {}),
				} as never,
			},
			async (h) => {
				h.setSelectAnswer(TAKE_OVER);
				await callPlan(h, [{ id: "policy", task: "policy channel fixture", retries: 2 }]);
				const run = (await stepRuns(h, "policy"))[0];
				assert.ok(run);
				const { launch } = launchRecord(h, run.id);
				const child = await h.waitForChild(run.id);
				const request = buildWorkerPolicySyncRequest(launch, {
					policyVersion: launch.policyVersion ?? 1,
				});
				child.emitRecord({
					type: "extension_ui_request",
					id: "uce08-policy-1",
					method: "select",
					title: `${WORKER_POLICY_SYNC_PREFIX}${JSON.stringify(request)}`,
					options: ["Apply policy update"],
				});
				await waitFor(() => child.uiResponses.length >= 1, RECOVERY_WAIT_MS);
				child.emitRecord({
					type: "agent_end",
					willRetry: false,
					messages: [
						{
							role: "assistant",
							content: [{ type: "text", text: "Worker paused on stale policy." }],
							stopReason: "error",
							errorMessage: "worker-policy-stale: capability execution paused",
						},
					],
				});
				child.emitRecord({ type: "agent_settled" });
				child.exitWith(1);
				const failed = await waitForStepFailure(h, "policy");
				await new Promise((resolve) => setTimeout(resolve, 100));
				assert.equal(failed.steps[0]?.attempts, 1, scenario.label);
				assert.equal((await stepRuns(h, "policy")).length, 1, scenario.label);
				assert.equal(h.selectCalls.length, 0, scenario.label);
				assert.equal(parentCalls.length, 0, scenario.label);
			},
		);
	}
});

test("standalone run recovery uses the configured bound and preserves scope", async () => {
	const parentCalls: TakeoverRequestLike[] = [];
	await withHarness(
		{
			maxConcurrent: "4",
			extensionDeps: {
				parentTakeover: (request: TakeoverRequestLike) => {
					parentCalls.push(request);
					return { executed: true };
				},
				workerRecoveryRetryLimit: 1,
			} as never,
		},
		async (h) => {
			h.setSelectAnswer(TAKE_OVER);
			const result = await h.call("subagent", {
				task: "standalone recovery fixture",
				role: "coder",
				tools: ["read", "bash"],
				capabilities: ["git:push"],
				maxTurns: 2,
			});
			const first = result.details as unknown as RunRecord;
			const firstChild = await h.waitForChild(first.id);
			firstChild.emit("error", new Error("spawn EAGAIN: worker unavailable"));
			let second: RunRecord | undefined;
			await waitFor(async () => {
				const runs = await h.readRuns();
				second = runs.find((run) => run.id !== first.id && run.task === first.task);
				return Boolean(second);
			}, RECOVERY_WAIT_MS);
			assert.ok(second);
			const secondChild = await h.waitForChild(second.id);
			secondChild.emit("error", new Error("spawn EAGAIN: worker unavailable"));
			await waitFor(() => parentCalls.length === 1, RECOVERY_WAIT_MS);
			const runs = await h.readRuns();
			const attempts = runs.filter((run) => run.task === first.task);
			assert.equal(attempts.length, 2, "one configured retry means two total attempts");
			for (const run of attempts) {
				assert.deepEqual(scopeOf(run), scopeOf(first), "standalone retries preserve the exact original scope");
			}
			assert.equal(parentCalls.length, 1);
			assert.equal(h.selectCalls.length, 1);
			const request = parentCalls[0]!;
			assert.equal(request.task, first.task);
			assert.equal(request.cwd, first.cwd);
			assert.equal(request.provider, first.provider);
			assert.equal(request.model, first.model);
			assert.equal(request.thinking, first.thinking);
			assert.equal(request.role, first.role);
			assert.equal(request.mode, first.executionMode);
			assert.deepEqual(request.tools, first.tools);
			assert.deepEqual(request.capabilities, first.capabilities);
			assert.equal(request.maxTurns, first.maxTurns);
			assert.equal(request.taskId, first.id, "retries keep the original task identity");
			assert.equal(parentCalls[0]!.failure.attempts, 2);
			assert.equal(parentCalls[0]!.failure.maxAttempts, 2);
		},
	);
});

test("PR8 R6 default parent takeover binds the approved run scope and blocks outside operations", async () => {
	const repoId = resolveRepoPolicyContext(process.cwd()).id;
	const host = createFakeHost({ sessionId: "parent", hasUI: false, trusted: true, cwd: process.cwd() });
	const tool = (name: string) => ({ name, description: name, parameters: { type: "object", properties: {} } });
	Object.assign(host.pi, {
		getFlag: () => undefined,
		getThinkingLevel: () => "medium",
		getAllTools: () => [tool("read"), tool("write"), tool("bash")],
		getActiveTools: () => ["read", "write", "bash"],
		setActiveTools: () => undefined,
		getMcpServers: () => [],
		registerMessageRenderer: () => undefined,
		registerEntryRenderer: () => undefined,
	});
	const completions: unknown[] = [];
	subscribeOrchestrationEvent(host.pi, ORCHESTRATION_EVENTS.parentTakeoverCompleted, (payload) => completions.push(payload));
	orchestratorExtension(host.pi, { role: "parent" });
	await host.fire("session_start", {});
	const scope = {
		parentSessionId: "parent",
		idempotencyKey: "takeover:pr8-r6",
		operationId: "run:pr8-r6",
		runId: "run:pr8-r6",
		taskId: "task:pr8-r6",
		repoId,
		role: "coder",
		mode: "implement",
		modeSource: "explicit",
		tools: ["read"],
		capabilities: [],
	};
	await host.fire("before_agent_start", {
		type: "before_agent_start",
		messageType: "custom",
		message: { customType: PARENT_TAKEOVER_MESSAGE_TYPE, details: { takeover: scope } },
		systemPromptOptions: { selectedTools: [] },
	});
	const fire = async (toolName: string, input: Record<string, unknown>) => {
		for (const handler of host.handlers.get("tool_call") ?? []) {
			const result = await handler({ type: "tool_call", toolName, toolCallId: `call:${toolName}`, input }, host.ctx);
			if (result) return result as { block?: boolean; reason?: string };
		}
		return undefined;
	};
	assert.equal(await fire("read", { path: "README.md" }), undefined, "approved scoped read is allowed");
	const outside = await fire("write", { path: "outside.txt", content: "x" });
	assert.equal(outside?.block, true);
	assert.match(outside?.reason ?? "", /parent-takeover-scope-denied/);
	await host.fire("agent_settled", { aborted: false });
	assert.deepEqual(completions.at(-1), {
		parentSessionId: "parent",
		idempotencyKey: scope.idempotencyKey,
		executed: true,
	});
});

test("PR8 R8 plan-scoped takeover idempotency keys do not collide", () => {
	const base = { parentSessionId: "parent", operationId: "run:step-1", equivalenceKey: "launch-unavailable:v1" };
	const planA = workerRecoveryIdempotencyKey({ ...base, planId: "plan:a" });
	const planB = workerRecoveryIdempotencyKey({ ...base, planId: "plan:b" });
	const planARetry = workerRecoveryIdempotencyKey({ ...base, planId: "plan:a" });
	assert.notEqual(planA, planB);
	assert.equal(planA, planARetry);
});

test("PR8 R7 declined transcript inheritance is nonretryable and never retried", async () => {
	await withHarness({ confirmAnswer: false }, async (h) => {
		const { plan } = await callPlan(h, [
			{ id: "inherit", task: "declined inheritance", handoff: "lineage", retries: 2 },
		]);
		await waitForStepFailure(h, "inherit");
		const failed = await readPlan(h);
		assert.ok(failed);
		const step = failed.steps[0]!;
		assert.equal(step.status, "failed");
		assert.equal(step.attempts, 1);
		assert.equal(step.retries, 2);
		assert.equal(step.recovery?.classification?.kind, "authorization-denied");
		assert.equal(h.confirmCalls.length, 1);
		assert.equal(h.spawnedRpc.filter((entry) => entry.runId).length, 0, "declined inheritance never launches a worker");
		assert.ok(plan);
	});
});
