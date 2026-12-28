import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { test } from "node:test";

import { createPolicySession } from "../../orchestrator/policy.ts";
import {
	resolveRepoPolicyContext,
	type WorkerAuthorizationRequest,
	type WorkerLaunchRecord,
} from "../../orchestrator/events.ts";
import { withEnv } from "./helpers.ts";

function blocked(value: unknown): value is { block: true; reason?: string } {
	return value !== null && typeof value === "object" && (value as { block?: unknown }).block === true;
}

function sessionContext(cwd: string, sessionId: string, sessionFile: string) {
	return {
		cwd,
		sessionManager: {
			getSessionId: () => sessionId,
			getSessionFile: () => sessionFile,
			getBranch: () => [],
		},
	} as never;
}

function selectionCtx(answer: string, titles: string[] = []) {
	return {
		hasUI: true,
		ui: {
			select: async (title: string) => {
				titles.push(title);
				return answer;
			},
		},
	} as never;
}

function workerLaunch(cwd: string, parentSessionId: string, overrides: Partial<WorkerLaunchRecord> = {}): WorkerLaunchRecord {
	const repo = resolveRepoPolicyContext(cwd);
	return {
		parentSessionId,
		workerId: "worker:sec-regression",
		runId: "run:sec-regression",
		taskId: "task:sec-regression",
		repoId: repo.id,
		repoPolicyFile: repo.filePath,
		role: "coder",
		mode: "implement",
		modeSource: "none",
		tools: ["read", "bash", "subagent"],
		integrations: ["local", "git"],
		capabilityCeiling: ["git:push"],
		policyVersion: 1,
		...overrides,
	};
}

function grantRequest(launch: WorkerLaunchRecord, role: string): WorkerAuthorizationRequest {
	return {
		operation: "shell:git:push",
		toolId: "bash",
		integrationId: "git",
		approvalScopeKey: "approval:sec-grant",
		grantScopeKey: "grant:sec-grant",
		invocationScopeKey: "invocation:sec-grant",
		policyFingerprint: launch.policyFingerprint ?? `policy:${launch.policyVersion ?? 1}`,
		policyVersion: launch.policyVersion ?? 1,
		context: {
			sessionId: launch.runId,
			parentSessionId: launch.parentSessionId,
			workerId: launch.workerId,
			runId: launch.runId,
			taskId: launch.taskId,
			repoId: launch.repoId,
			actor: "worker",
			role,
			mode: launch.mode,
			modeSource: launch.modeSource ?? "none",
			toolId: "bash",
			integrationId: "git",
			policyVersion: launch.policyVersion ?? 1,
		},
		capabilities: ["git:push"],
	};
}

test("SEC-02 worker role parent is capped at ordinary on direct, nested, grant, and takeover routes while real parent stays sensitive", async () => {
	const root = await mkdtemp(path.join(tmpdir(), "sec02-policy-"));
	const cwd = path.join(root, "repo");
	const agentDir = path.join(root, "agent");
	try {
		await mkdir(cwd, { recursive: true });
		await mkdir(agentDir, { recursive: true });
		await withEnv({ PI_CODING_AGENT_DIR: agentDir }, async () => {
			const parentSessionId = "session:sec02-parent";
			const repo = resolveRepoPolicyContext(cwd);
			const launch = workerLaunch(cwd, parentSessionId, { role: "parent" });
			const worker = createPolicySession({
				actor: "worker",
				role: launch.role,
				mode: launch.mode,
				modeSource: launch.modeSource,
				workerId: launch.workerId,
				trustedLaunch: launch,
				capabilityCeiling: launch.capabilityCeiling,
				remoteWorkerAuthority: true,
			});
			worker.reconstruct(sessionContext(cwd, launch.runId, path.join(agentDir, "worker.jsonl")));

			const workerPrompts: string[] = [];
			const direct = await worker.evaluateToolCall(
				{ toolName: "bash", toolCallId: "call:sec02-direct", input: { command: "git push origin main" } },
				selectionCtx("Allow once", workerPrompts),
			);
			assert.ok(blocked(direct), "worker role parent cannot run a sensitive operation");
			assert.match(direct.reason ?? "", /role-denied|ordinary ceiling/);
			assert.equal(
				workerPrompts.some((title) => /Approve explicit worker grant|Authorize operation/.test(title)),
				false,
				"ordinary worker ceiling denies before any grant or approval prompt",
			);

			const nested = await worker.evaluateToolCall(
				{
					toolName: "subagent",
					toolCallId: "call:sec02-nested/1",
					parentToolCallId: "call:sec02-codemode",
					input: { task: "nested escalation", role: "coder", tools: ["read"], capabilities: [] },
				},
				selectionCtx("Allow once", workerPrompts),
			);
			assert.ok(blocked(nested), "worker role parent cannot delegate above the ordinary worker ceiling");
			assert.match(nested.reason ?? "", /worker:delegation:role:coder|Nested delegation cannot request role coder/i);
			assert.equal(
				workerPrompts.some((title) => /Approve explicit worker grant|Authorize operation/.test(title)),
				false,
			);

			const parent = createPolicySession({ actor: "parent", role: "parent" });
			parent.reconstruct(sessionContext(cwd, parentSessionId, path.join(agentDir, "parent.jsonl")));
			const parentPrompts: string[] = [];
			const parentPush = await parent.evaluateToolCall(
				{ toolName: "bash", toolCallId: "call:sec02-parent", input: { command: "git push origin main" } },
				selectionCtx("Allow once", parentPrompts),
			);
			assert.equal(parentPush, undefined, "the real parent retains sensitive privileges with explicit consent");
			assert.equal(parentPrompts.length, 1);

			const grantPrompts: string[] = [];
			const deniedGrant = await parent.authorizeWorkerGrant(
				{ launch, request: grantRequest(launch, "parent") },
				selectionCtx("Allow for session", grantPrompts),
			);
			assert.equal(deniedGrant.allowed, false, "worker role parent cannot receive a sensitive grant");
			assert.match(deniedGrant.reason ?? "", /role-denied|ordinary role parent/);
			assert.equal(grantPrompts.length, 0);

			const coderLaunch = workerLaunch(cwd, parentSessionId, { role: "coder" });
			const allowedGrant = await parent.authorizeWorkerGrant(
				{ launch: coderLaunch, request: grantRequest(coderLaunch, "coder") },
				selectionCtx("Allow once", grantPrompts),
			);
			assert.equal(allowedGrant.allowed, true, "a sensitive coder grant still succeeds with explicit consent");
			assert.equal(allowedGrant.duration, "once");
			assert.equal(grantPrompts.length, 1);

			const takeoverPrompts: string[] = [];
			parent.beginParentTakeoverScope({
				parentSessionId,
				idempotencyKey: "takeover:sec02-parent-role",
				operationId: "run:sec02-takeover",
				runId: "run:sec02-takeover",
				taskId: "task:sec02-takeover",
				repoId: repo.id,
				role: "parent",
				mode: "implement",
				modeSource: "none",
				tools: ["bash"],
				capabilities: ["git:push"],
			});
			const takeoverPush = await parent.evaluateToolCall(
				{ toolName: "bash", toolCallId: "call:sec02-takeover", input: { command: "git push origin main" } },
				selectionCtx("Allow once", takeoverPrompts),
			);
			assert.ok(blocked(takeoverPush), "takeover of worker role parent cannot gain a sensitive ceiling");
			assert.match(takeoverPush.reason ?? "", /parent-takeover-scope-denied|ordinary ceiling/);
			assert.equal(takeoverPrompts.length, 0);

			parent.beginParentTakeoverScope({
				parentSessionId,
				idempotencyKey: "takeover:sec02-coder-role",
				operationId: "run:sec02-takeover-coder",
				runId: "run:sec02-takeover-coder",
				taskId: "task:sec02-takeover-coder",
				repoId: repo.id,
				role: "coder",
				mode: "implement",
				modeSource: "none",
				tools: ["bash"],
				capabilities: ["git:push"],
			});
			const takeoverCoderPush = await parent.evaluateToolCall(
				{ toolName: "bash", toolCallId: "call:sec02-takeover-coder", input: { command: "git push origin main" } },
				selectionCtx("Allow once", takeoverPrompts),
			);
			assert.equal(takeoverCoderPush, undefined, "a scoped sensitive coder takeover still succeeds with consent");
			assert.equal(takeoverPrompts.length, 1);
		});
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("SEC-05 read-only takeover keeps the original shell predicate for direct and nested parent invocations", async () => {
	const root = await mkdtemp(path.join(tmpdir(), "sec05-readonly-"));
	const cwd = path.join(root, "repo");
	const agentDir = path.join(root, "agent");
	try {
		await mkdir(cwd, { recursive: true });
		await mkdir(agentDir, { recursive: true });
		await withEnv({ PI_CODING_AGENT_DIR: agentDir }, async () => {
			const parentSessionId = "session:sec05-parent";
			const repo = resolveRepoPolicyContext(cwd);
			const policy = createPolicySession({ actor: "parent", role: "parent" });
			policy.reconstruct(sessionContext(cwd, parentSessionId, path.join(agentDir, "parent.jsonl")));
			const scope = {
				parentSessionId,
				idempotencyKey: "takeover:sec05-readonly",
				operationId: "run:sec05-readonly",
				runId: "run:sec05-readonly",
				taskId: "task:sec05-readonly",
				repoId: repo.id,
				role: "explore",
				mode: "review",
				modeSource: "inferred" as const,
				tools: ["read", "bash"],
				capabilities: [],
			};
			policy.beginParentTakeoverScope(scope);
			const prompts: string[] = [];
			const ctx = selectionCtx("Allow once", prompts);

			for (const [label, parentToolCallId] of [
				["direct", undefined],
				["nested", "call:sec05-codemode"],
			] as const) {
				const denied = await policy.evaluateToolCall(
					{
						toolName: "bash",
						toolCallId: `call:sec05-touch-${label}`,
						...(parentToolCallId ? { parentToolCallId } : {}),
						input: { command: "touch marker.txt" },
					},
					ctx,
				);
				assert.ok(blocked(denied), `${label}: read-only takeover must keep the shell predicate`);
				assert.match(denied.reason ?? "", /parent-takeover-scope-denied|approved role explore is read-only/);

				const allowed = await policy.evaluateToolCall(
					{
						toolName: "bash",
						toolCallId: `call:sec05-status-${label}`,
						...(parentToolCallId ? { parentToolCallId } : {}),
						input: { command: "git status --short" },
					},
					ctx,
				);
				assert.equal(allowed, undefined, `${label}: read-only takeover still permits an allowed read-only shell command`);
			}
			assert.equal(prompts.length, 0, "takeover scope checks do not prompt");
			assert.deepEqual(policy.finishParentTakeoverScope(), {
				parentSessionId,
				idempotencyKey: scope.idempotencyKey,
				executed: true,
			});
		});
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("SEC-05 takeover keeps the scoped explicit mode for direct and nested parent invocations", async () => {
	const root = await mkdtemp(path.join(tmpdir(), "sec05-explicit-mode-"));
	const cwd = path.join(root, "repo");
	const agentDir = path.join(root, "agent");
	try {
		await mkdir(cwd, { recursive: true });
		await mkdir(agentDir, { recursive: true });
		await withEnv({ PI_CODING_AGENT_DIR: agentDir }, async () => {
			const parentSessionId = "session:sec05-mode-parent";
			const repo = resolveRepoPolicyContext(cwd);
			const policy = createPolicySession({ actor: "parent", role: "parent" });
			policy.reconstruct(sessionContext(cwd, parentSessionId, path.join(agentDir, "parent.jsonl")));
			const scope = {
				parentSessionId,
				idempotencyKey: "takeover:sec05-mode",
				operationId: "run:sec05-mode",
				runId: "run:sec05-mode",
				taskId: "task:sec05-mode",
				repoId: repo.id,
				role: "coder",
				mode: "review" as const,
				modeSource: "explicit" as const,
				tools: ["read", "bash"],
				capabilities: [],
			};
			policy.beginParentTakeoverScope(scope);
			const prompts: string[] = [];
			const ctx = selectionCtx("Allow once", prompts);

			for (const [label, parentToolCallId] of [
				["direct", undefined],
				["nested", "call:sec05-mode-codemode"],
			] as const) {
				const denied = await policy.evaluateToolCall(
					{
						toolName: "bash",
						toolCallId: `call:sec05-mode-shell-${label}`,
						...(parentToolCallId ? { parentToolCallId } : {}),
						input: { command: "git status --short" },
					},
					ctx,
				);
				assert.ok(blocked(denied), `${label}: scoped explicit review denies shell on the actual parent`);
				assert.match(denied.reason ?? "", /parent-takeover-scope-denied|approved mode review excludes this operation/);

				const allowed = await policy.evaluateToolCall(
					{
						toolName: "read",
						toolCallId: `call:sec05-mode-read-${label}`,
						...(parentToolCallId ? { parentToolCallId } : {}),
						input: { path: "README.md" },
					},
					ctx,
				);
				assert.equal(allowed, undefined, `${label}: scoped explicit review still permits read`);
			}
			assert.equal(prompts.length, 0, "takeover scope checks do not prompt");
			assert.deepEqual(policy.finishParentTakeoverScope(), {
				parentSessionId,
				idempotencyKey: scope.idempotencyKey,
				executed: true,
			});
		});
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});
