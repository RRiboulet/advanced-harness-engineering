import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { test } from "node:test";

import orchestratorExtension from "../../../orchestrator/index.ts";
import { resolveRepoPolicyContext, sessionPolicyFile } from "../../../orchestrator/events.ts";
import {
	buildWorkerAuthorizationRequest,
	createExactWorkerGrant,
	validateExactWorkerGrant,
	type WorkerAuthorizationRequest,
	type WorkerLaunchRecord,
} from "../../worker-authorization.ts";
import {
	createSubagentExtension,
	WORKER_AUTHORIZATION_PREFIX,
	WORKER_LAUNCH_ENV,
} from "../../index.ts";
import { createFakeHost, type FakeHost } from "../fake-pi.ts";
import { createFakeRpcSpawner } from "../support/rpc-harness.ts";
import { waitFor, withEnv } from "../helpers.ts";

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

function launchFixture(cwd: string, overrides: Partial<WorkerLaunchRecord> = {}): WorkerLaunchRecord {
	const repo = resolveRepoPolicyContext(cwd);
	return {
		parentSessionId: "session:uce-security-parent",
		workerId: "worker:uce-security",
		runId: "run:uce-security",
		taskId: "task:uce-security",
		repoId: repo.id,
		repoPolicyFile: repo.filePath,
		role: "coder",
		mode: "implement",
		modeSource: "explicit",
		tools: ["bash", "write", "edit", "read"],
		integrations: ["git", "local"],
		capabilityCeiling: ["git:push"],
		policyVersion: 1,
		policyFingerprint: "policy:uce-security",
		...overrides,
	};
}

async function createChildHost(
	cwd: string,
	launch: WorkerLaunchRecord,
	options: {
		sessionFile: string;
		branch?: readonly Record<string, unknown>[];
		select: (title: string, options: string[]) => Promise<string | undefined>;
	},
): Promise<FakeHost> {
	const host = createFakeHost({
		sessionId: launch.runId,
		sessionFile: options.sessionFile,
		cwd,
		hasUI: true,
		trusted: true,
		branch: options.branch ?? [],
		mode: "rpc",
	});
	host.ctx.ui.select = options.select;
	await withEnv(
		{
			PI_SUBAGENT_CHILD: "1",
			PI_SUBAGENT_RPC: "1",
			PI_SUBAGENT_ROLE: launch.role,
			PI_SUBAGENT_CAPABILITIES: launch.capabilityCeiling.join(","),
			[WORKER_LAUNCH_ENV]: JSON.stringify(launch),
		},
		async () => {
			Object.assign(host.pi, {
				getFlag: () => undefined,
				getActiveTools: () => launch.tools,
				getThinkingLevel: () => "medium",
				registerMessageRenderer: () => undefined,
				registerEntryRenderer: () => undefined,
			});
			createSubagentExtension()(host.pi);
			await host.fire("session_start", {});
		},
	);
	return host;
}

function parseAuthorizationTitle(title: string): Record<string, unknown> {
	assert.ok(title.startsWith(WORKER_AUTHORIZATION_PREFIX), "child must use the protected authorization prompt prefix");
	return JSON.parse(title.slice(WORKER_AUTHORIZATION_PREFIX.length)) as Record<string, unknown>;
}

test("UCE security follow-up worker authorization request and grant bind nonce and approval scope", async () => {
	const cwd = await mkdtemp(path.join(tmpdir(), "uce-security-protocol-"));
	try {
		const launch = launchFixture(cwd);
		const context = {
			sessionId: launch.runId,
			parentSessionId: launch.parentSessionId,
			workerId: launch.workerId,
			runId: launch.runId,
			taskId: launch.taskId,
			repoId: launch.repoId,
			actor: "worker" as const,
			role: launch.role,
			mode: launch.mode,
			modeSource: launch.modeSource ?? ("explicit" as const),
			executionId: "execution:uce-security",
			toolId: "bash",
			integrationId: "git",
			policyVersion: 1,
			catalogVersion: 1,
		};
		const decision = {
			approvalScopeKey: "approval:uce-security",
			grantScopeKey: "grant:uce-security",
			invocationScopeKey: "invocation:uce-security",
			context,
			classifications: [
				{ operation: "shell:git:push", source: "uce-security-fixture", capabilities: ["git:push"] },
			],
		};
		const first = buildWorkerAuthorizationRequest(decision, launch);
		const second = buildWorkerAuthorizationRequest(decision, launch);
		assert.ok(typeof first.requestNonce === "string" && first.requestNonce.length > 0, "request must carry a nonce");
		assert.notEqual(first.requestNonce, second.requestNonce, "each prompt request must get a fresh nonce");
		const grant = createExactWorkerGrant(first, launch, first.capabilities, "once");
		assert.equal(grant.requestNonce, first.requestNonce, "once grant must bind its issuing request nonce");
		assert.equal(grant.approvalScopeKey, first.approvalScopeKey, "grant must bind its issuing approval scope");
		const changedScopeRequest: WorkerAuthorizationRequest = {
			...first,
			approvalScopeKey: "approval:uce-security-changed",
			requestNonce: "nonce:uce-security-changed",
		};
		const replayed = validateExactWorkerGrant(
			{ ...grant, grantId: "grant:uce-security-replayed" },
			changedScopeRequest,
			launch,
			first.capabilities,
			"once",
		);
		assert.equal(replayed.ok, false, "a grant must not validate against a changed approval scope or nonce");
	} finally {
		await rm(cwd, { recursive: true, force: true });
	}
});

test("UCE security follow-up replayed serialized once response stays denied after child reconstruction", async () => {
	const cwd = await mkdtemp(path.join(tmpdir(), "uce-security-replay-"));
	try {
		const launch = launchFixture(cwd);
		let cachedResponse: string | undefined;
		const first = await createChildHost(cwd, launch, {
			sessionFile: path.join(cwd, "worker-first.jsonl"),
			select: async (title) => {
				if (!title.startsWith(WORKER_AUTHORIZATION_PREFIX)) return "Deny";
				const request = parseAuthorizationTitle(title);
				const capabilities = Array.isArray(request.capabilities)
					? request.capabilities.filter((entry): entry is string => typeof entry === "string")
					: [];
				cachedResponse = JSON.stringify({
					allowed: true,
					duration: "once",
					grant: createExactWorkerGrant(
						request as unknown as WorkerAuthorizationRequest,
						launch,
						capabilities,
						"once",
					),
				});
				return cachedResponse;
			},
		});
		const firstPush = await fireToolHook(first, {
			toolName: "bash",
			toolCallId: "call:first-once",
			input: { command: "git push origin main" },
		});
		assert.equal(firstPush, undefined, "the first explicit once approval allows exactly one execution");
		assert.ok(cachedResponse, "the fixture must capture the serialized once response");

		const reconstructed = await createChildHost(cwd, launch, {
			sessionFile: path.join(cwd, "worker-reconstructed.jsonl"),
			select: async () => cachedResponse,
		});
		const replay = await fireToolHook(reconstructed, {
			toolName: "bash",
			toolCallId: "call:replayed-once",
			input: { command: "git push origin main" },
		});
		assert.ok(blocked(replay), "replaying the same serialized once response in a reconstructed child must deny");
	} finally {
		await rm(cwd, { recursive: true, force: true });
	}
});

test("UCE security follow-up consumed worker once grant id survives branch reconstruction", async () => {
	const cwd = await mkdtemp(path.join(tmpdir(), "uce-security-consumed-"));
	try {
		const launch = launchFixture(cwd);
		let consumedGrantId: string | undefined;
		const first = await createChildHost(cwd, launch, {
			sessionFile: path.join(cwd, "worker-consumed.jsonl"),
			select: async (title) => {
				if (!title.startsWith(WORKER_AUTHORIZATION_PREFIX)) return "Deny";
				const request = parseAuthorizationTitle(title);
				const capabilities = Array.isArray(request.capabilities)
					? request.capabilities.filter((entry): entry is string => typeof entry === "string")
					: [];
				const grant = createExactWorkerGrant(
					request as unknown as WorkerAuthorizationRequest,
					launch,
					capabilities,
					"once",
				);
				consumedGrantId = grant.grantId;
				return JSON.stringify({ allowed: true, duration: "once", grant });
			},
		});
		const firstPush = await fireToolHook(first, {
			toolName: "bash",
			toolCallId: "call:consume-before-restart",
			input: { command: "git push origin main" },
		});
		assert.equal(firstPush, undefined);
		assert.ok(consumedGrantId, "the fixture must issue a grant id");
		const branch = first.appended.map((entry, index) => ({
			type: "custom",
			id: `uce-security-entry-${index}`,
			parentId: index === 0 ? null : `uce-security-entry-${index - 1}`,
			timestamp: new Date(0).toISOString(),
			customType: entry.customType,
			data: entry.data,
		}));
		const restarted = await createChildHost(cwd, launch, {
			sessionFile: path.join(cwd, "worker-consumed.jsonl"),
			branch,
			select: async (title) => {
				if (!title.startsWith(WORKER_AUTHORIZATION_PREFIX)) return "Deny";
				const request = parseAuthorizationTitle(title);
				const capabilities = Array.isArray(request.capabilities)
					? request.capabilities.filter((entry): entry is string => typeof entry === "string")
					: [];
				return JSON.stringify({
					allowed: true,
					duration: "once",
					grant: createExactWorkerGrant(
						request as unknown as WorkerAuthorizationRequest,
						launch,
						capabilities,
						"once",
						consumedGrantId,
					),
				});
			},
		});
		const replay = await fireToolHook(restarted, {
			toolName: "bash",
			toolCallId: "call:replayed-after-restart",
			input: { command: "git push origin main" },
		});
		assert.ok(blocked(replay), "a consumed once grant id must stay consumed across child reconstruction");
	} finally {
		await rm(cwd, { recursive: true, force: true });
	}
});

test("UCE security follow-up production worker cannot edit the parent session policy sidecar", async () => {
	const root = await mkdtemp(path.join(tmpdir(), "uce-security-parent-sidecar-"));
	const cwd = path.join(root, "repo");
	const agentDir = path.join(root, "agent");
	try {
		await mkdir(cwd, { recursive: true });
		await mkdir(agentDir, { recursive: true });
		await withEnv({ PI_CODING_AGENT_DIR: agentDir }, async () => {
			const parentSessionFile = path.join(agentDir, "parent.jsonl");
			const parentSidecar = sessionPolicyFile(parentSessionFile);
			const originalSidecar = JSON.stringify({ version: 1, rules: [] });
			await writeFile(parentSidecar, originalSidecar, "utf8");
			const { spawnRpc, spawned } = createFakeRpcSpawner();
			const parent = createFakeHost({
				sessionId: "session:uce-security-production-parent",
				sessionFile: parentSessionFile,
				cwd,
				hasUI: true,
				trusted: true,
				model: { provider: "example", id: "parent/policy-model" },
			});
			Object.assign(parent.pi, {
				getFlag: () => undefined,
				getActiveTools: () => ["read", "bash", "edit", "write"],
				getThinkingLevel: () => "medium",
				registerMessageRenderer: () => undefined,
				registerEntryRenderer: () => undefined,
			});
			parent.ctx.ui.select = async () => "Deny";
			orchestratorExtension(parent.pi, { role: "parent" });
			createSubagentExtension({ spawnRpc })(parent.pi);
			await parent.fire("session_start", {});
			await parent.fire("before_agent_start", { prompt: "production sidecar protection fixture" });
			const launched = await parent.callTool("subagent", {
				task: "bounded worker sidecar fixture",
				role: "coder",
				capabilities: ["git:push"],
			});
			assert.ok(launched.details);
			await waitFor(() => spawned.length === 1 && spawned[0]!.child.commands.length >= 2);
			const launch = JSON.parse(
				String(spawned[0]!.options.env[WORKER_LAUNCH_ENV]),
			) as WorkerLaunchRecord;
			assert.equal(
				launch.parentSessionPolicyFile,
				parentSidecar,
				"production launch record must carry the trusted parent session policy sidecar",
			);
			const worker = await createChildHost(cwd, launch, {
				sessionFile: path.join(cwd, "worker-sidecar.jsonl"),
				select: async () => "Deny",
			});
			const writeResult = await fireToolHook(worker, {
				toolName: "write",
				toolCallId: "call:parent-sidecar-write",
				input: { path: parentSidecar, content: JSON.stringify({ version: 1, rules: [] }) },
			});
			assert.ok(blocked(writeResult), "worker write to the parent session policy sidecar must be blocked");
			assert.match(writeResult.reason ?? "", /Policy file|policy-file|hard-denied/i);
			const shellResult = await fireToolHook(worker, {
				toolName: "bash",
				toolCallId: "call:parent-sidecar-shell",
				input: { command: `printf '%s' '{}' > ${JSON.stringify(parentSidecar)}` },
			});
			assert.ok(blocked(shellResult), "worker shell mutation of the parent session policy sidecar must be blocked");
			assert.equal(
				await readFile(parentSidecar, "utf8"),
				originalSidecar,
				"blocked hooks must not alter the parent session policy file",
			);
			await parent.fire("session_shutdown", {});
			spawned[0]!.child.emitRecord({ type: "agent_settled", aborted: false });
		});
	} finally {
		await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
});
