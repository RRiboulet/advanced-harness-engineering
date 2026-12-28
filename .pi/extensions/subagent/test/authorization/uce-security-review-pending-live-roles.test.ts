import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { test } from "node:test";

import orchestratorExtension from "../../../orchestrator/index.ts";
import {
	REJECTION_LOG_ENTRY_TYPE,
	WORKER_AUTHORIZATION_PREFIX,
	WORKER_LAUNCH_ENV,
	WORKER_POLICY_SYNC_PREFIX,
	createCapabilityRegistry,
	fingerprintWorkerPolicyUpdate,
	getWorkerPolicySyncHandler,
	resolveRepoPolicyContext,
	type WorkerLaunchRecord,
	type WorkerPolicyDecision,
	type WorkerPolicyUpdate,
} from "../../../orchestrator/events.ts";
import { createSubagentExtension } from "../../index.ts";
import { createFakeHost, type FakeHost } from "../fake-pi.ts";
import { createFakeRpcSpawner, type FakeRpcChild } from "../support/rpc-harness.ts";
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

function rejectionEntries(host: FakeHost): Record<string, unknown>[] {
	return host.appended
		.filter((entry) => entry.customType === REJECTION_LOG_ENTRY_TYPE)
		.map((entry) => entry.data as Record<string, unknown>);
}

function bridgeChildSelect(child: FakeRpcChild) {
	let seq = 0;
	return async (title: string, options: string[]): Promise<string | undefined> => {
		const id = `pending-policy-bridge-${++seq}`;
		const response = new Promise<string | undefined>((resolve) => {
			const listener = (record: Record<string, unknown>) => {
				if (record.id !== id) return;
				child.off("ui_response", listener);
				resolve(typeof record.value === "string" ? record.value : undefined);
			};
			child.on("ui_response", listener);
		});
		child.emitRecord({ type: "extension_ui_request", id, method: "select", title, options });
		return response;
	};
}

function launchRecord(cwd: string, overrides: Partial<WorkerLaunchRecord> = {}): WorkerLaunchRecord {
	const repo = resolveRepoPolicyContext(cwd);
	return {
		parentSessionId: "session:parent-pending-live",
		workerId: "worker:pending-live",
		runId: "run:pending-live",
		taskId: "task:pending-live",
		repoId: repo.id,
		repoPolicyFile: repo.filePath,
		role: "coder",
		mode: "implement",
		modeSource: "none",
		tools: ["read", "write", "edit", "bash"],
		integrations: ["local"],
		capabilityCeiling: [],
		policyVersion: 1,
		livePolicyChannel: true,
		...overrides,
	};
}

function workerUpdate(
	launch: WorkerLaunchRecord,
	overrides: Partial<Omit<WorkerPolicyUpdate, "policyFingerprint">> = {},
): WorkerPolicyDecision {
	const base = {
		contractVersion: 1 as const,
		parentSessionId: launch.parentSessionId,
		workerId: launch.workerId,
		runId: launch.runId,
		taskId: launch.taskId,
		repoId: launch.repoId,
		policyVersion: 2,
		restrictions: [],
		mode: launch.mode,
		modeSource: launch.modeSource ?? "none",
		role: launch.role,
		catalogVersion: 1,
		catalogRestrictions: [],
		...overrides,
	};
	return {
		ok: true,
		update: {
			...base,
			policyFingerprint: fingerprintWorkerPolicyUpdate(base),
		},
	};
}

async function createWorkerHost(
	cwd: string,
	launch: WorkerLaunchRecord,
	child: FakeRpcChild,
	options: { syncResponse?: (info: unknown) => WorkerPolicyDecision | undefined; bridgeAuthorization?: boolean } = {},
): Promise<FakeHost> {
	const host = createFakeHost({
		sessionId: launch.runId,
		sessionFile: path.join(cwd, `worker-${launch.runId}.jsonl`),
		cwd,
		hasUI: true,
		trusted: true,
		mode: "rpc",
	});
	host.ctx.ui.select = async (title: string, selectOptions: string[]) => {
		if (title.startsWith(WORKER_POLICY_SYNC_PREFIX)) {
			const decision = options.syncResponse?.(title) ?? workerUpdate(launch);
			if (!decision.ok) return "Deny";
			return JSON.stringify(decision);
		}
		if (options.bridgeAuthorization === false && title.startsWith(WORKER_AUTHORIZATION_PREFIX)) return "Deny";
		if (/^Revalidate worker ceiling/i.test(title)) return "Deny";
		return bridgeChildSelect(child)(title, selectOptions);
	};
	await withEnv(
		{
			PI_SUBAGENT_CHILD: "1",
			PI_SUBAGENT_RPC: "1",
			PI_SUBAGENT_ROLE: launch.role,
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

async function createParentHost(
	cwd: string,
	agentDir: string,
	answers: (title: string, options: string[], host: FakeHost) => Promise<string | undefined> | string | undefined,
	options: { role?: string; activeTools?: string[] } = {},
) {
	const { spawnRpc, spawned } = createFakeRpcSpawner();
	const selectTitles: string[] = [];
	const host = createFakeHost({
		sessionId: "session:parent-pending-live",
		sessionFile: path.join(agentDir, "parent.jsonl"),
		cwd,
		hasUI: true,
		trusted: true,
		model: { provider: "example", id: "parent/model" },
	});
	const activeTools = options.activeTools ?? ["read", "write", "edit", "bash"];
	Object.assign(host.pi, {
		getAllTools: () =>
			activeTools.map((name) => ({
				name,
				description: `fixture ${name}`,
				parameters: { type: "object", properties: {} },
			})),
		getActiveTools: () => [...activeTools],
		getFlag: () => undefined,
		getThinkingLevel: () => "medium",
		registerMessageRenderer: () => undefined,
		registerEntryRenderer: () => undefined,
	});
	host.ctx.ui.select = async (title: string, selectOptions: string[]) => {
		selectTitles.push(title);
		return await answers(title, selectOptions, host);
	};
	host.ctx.ui.confirm = async () => true;
	orchestratorExtension(host.pi, { role: options.role ?? "parent" });
	createSubagentExtension({ spawnRpc })(host.pi);
	await host.fire("session_start", {});
	await host.fire("before_agent_start", { prompt: "pending/live regression fixture" });
	return { host, spawned, selectTitles };
}

async function launchProductionWorker(
	parent: Awaited<ReturnType<typeof createParentHost>>,
	params: Record<string, unknown>,
) {
	const before = parent.spawned.length;
	const result = await parent.host.callTool("subagent", {
		task: "bounded pending/live worker task",
		...params,
	});
	const run = result.details as { id: string; cwd: string };
	await waitFor(() => parent.spawned.length === before + 1 && parent.spawned.at(-1)!.child.commands.length >= 2);
	const spawned = parent.spawned.at(-1)!;
	const launch = JSON.parse(String(spawned.options.env[WORKER_LAUNCH_ENV])) as WorkerLaunchRecord;
	return { run, child: spawned.child, launch };
}

test("pending parent capability approval rechecks a restrictive mode change before allowing", async () => {
	const root = await mkdtemp(path.join(tmpdir(), "uce-pending-mode-parent-"));
	const cwd = path.join(root, "repo");
	const agentDir = path.join(root, "agent");
	try {
		await mkdir(cwd, { recursive: true });
		await mkdir(agentDir, { recursive: true });
		await withEnv({ PI_CODING_AGENT_DIR: agentDir }, async () => {
			const parent = await createParentHost(cwd, agentDir, async (title, _options, host) => {
				if (!/Authorize operation|Authorize capability/.test(title)) return "Deny";
				const switched = await host.fire("input", { text: "/mode review", source: "interactive" });
				assert.deepEqual(switched, { action: "handled" });
				return "Allow once";
			});
			const denied = await fireToolHook(parent.host, {
				toolName: "bash",
				toolCallId: "call:pending-parent-push",
				input: { command: "git push origin main" },
			});
			assert.ok(blocked(denied), "pending approval must not outlive an explicit review-mode switch");
			assert.match(denied.reason ?? "", /mode-denied/);
			assert.match(denied.reason ?? "", /source=mode/);
			const record = rejectionEntries(parent.host).findLast((entry) => entry.action === "visible");
			assert.equal(record?.source, "mode");
			await parent.host.fire("session_shutdown", {});
		});
	} finally {
		await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
});

test("pending worker grant approval denies and installs no grant after a restrictive parent mode change", async () => {
	const root = await mkdtemp(path.join(tmpdir(), "uce-pending-mode-worker-"));
	const cwd = path.join(root, "repo");
	const agentDir = path.join(root, "agent");
	try {
		await mkdir(cwd, { recursive: true });
		await mkdir(agentDir, { recursive: true });
		await withEnv({ PI_CODING_AGENT_DIR: agentDir }, async () => {
			const parent = await createParentHost(cwd, agentDir, async (title, _options, host) => {
				if (!title.includes("Approve explicit worker grant")) return "Deny";
				const switched = await host.fire("input", { text: "/mode review", source: "interactive" });
				assert.deepEqual(switched, { action: "handled" });
				return "Allow once";
			});
			const { launch, child } = await launchProductionWorker(parent, {
				role: "coder",
				capabilities: ["git:push"],
			});
			assert.equal(launch.mode, "implement");
			const worker = await createWorkerHost(cwd, launch, child, {
				syncResponse: () => workerUpdate(launch, { role: "coder", mode: "implement", modeSource: "none" }),
			});
			const denied = await fireToolHook(worker, {
				toolName: "bash",
				toolCallId: "call:pending-worker-push",
				input: { command: "git push origin main" },
			});
			assert.ok(blocked(denied), "pending worker grant must not survive the parent review-mode switch");
			const response = JSON.parse(String(child.uiResponses.at(-1)!.value)) as {
				allowed?: boolean;
				reason?: string;
			};
			assert.equal(response.allowed, false);
			assert.match(response.reason ?? "", /mode-denied|mode.*ceiling/i);
			await parent.host.fire("session_shutdown", {});
			child.emitRecord({ type: "agent_settled", aborted: false });
		});
	} finally {
		await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
});

test("live worker role and catalog restriction updates are enforced on the next call", async () => {
	const root = await mkdtemp(path.join(tmpdir(), "uce-live-role-catalog-"));
	const cwd = path.join(root, "repo");
	const agentDir = path.join(root, "agent");
	try {
		await mkdir(cwd, { recursive: true });
		await mkdir(agentDir, { recursive: true });
		const { spawnRpc, spawned } = createFakeRpcSpawner();
		const launch = launchRecord(cwd, {
			role: "coder",
			mode: "implement",
			modeSource: "none",
		});
		spawnRpc({ command: "pi", args: ["--mode", "rpc"], cwd, env: {} });
		await waitFor(() => spawned.length === 1);
		const child = spawned[0]!.child;
		let response = workerUpdate(launch, {
			policyVersion: 2,
			role: "security-reviewer",
			catalogRestrictions: [],
		});
		const worker = await createWorkerHost(cwd, launch, child, {
			syncResponse: () => response,
			bridgeAuthorization: false,
		});
		void agentDir;
		const roleDenied = await fireToolHook(worker, {
			toolName: "bash",
			toolCallId: "call:live-role-shell",
			input: { command: "touch role-mutation.txt" },
		});
		assert.ok(blocked(roleDenied), "live security-reviewer role must deny mutating shell");
		assert.match(roleDenied.reason ?? "", /role-denied/);
		assert.match(roleDenied.reason ?? "", /source=role/);
		const writeRoleDenied = await fireToolHook(worker, {
			toolName: "write",
			toolCallId: "call:live-role-write",
			input: { path: "role-write.txt", content: "x" },
		});
		assert.ok(blocked(writeRoleDenied));
		assert.match(writeRoleDenied.reason ?? "", /role-denied/);
		assert.equal(
			await fireToolHook(worker, {
				toolName: "read",
				toolCallId: "call:live-role-read",
				input: { path: "README.md" },
			}),
			undefined,
			"read stays permitted under the updated read-only role",
		);

		response = workerUpdate(launch, {
			policyVersion: 3,
			role: "coder",
			catalogRestrictions: ["write"],
		});
		const catalogDenied = await fireToolHook(worker, {
			toolName: "write",
			toolCallId: "call:live-catalog-write",
			input: { path: "catalog-write.txt", content: "x" },
		});
		assert.ok(blocked(catalogDenied), "live catalog restriction must deny write on the next call");
		assert.match(catalogDenied.reason ?? "", /catalog-restriction|catalog/i);

		response = workerUpdate(launch, {
			policyVersion: 4,
			role: "coder",
			catalogRestrictions: [],
		});
		assert.equal(
			await fireToolHook(worker, {
				toolName: "write",
				toolCallId: "call:live-catalog-cleared",
				input: { path: "catalog-cleared.txt", content: "x" },
			}),
			undefined,
			"a valid update removing the catalog restriction recovers the next call",
		);
		await worker.fire("session_shutdown", {});
	} finally {
		await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
});

test("production parent policy sync publishes the worker role and real catalog restrictions", async () => {
	const root = await mkdtemp(path.join(tmpdir(), "uce-production-policy-shape-"));
	const cwd = path.join(root, "repo");
	const agentDir = path.join(root, "agent");
	try {
		await mkdir(cwd, { recursive: true });
		await mkdir(agentDir, { recursive: true });
		await withEnv({ PI_CODING_AGENT_DIR: agentDir }, async () => {
			const parent = await createParentHost(cwd, agentDir, () => "Deny");
			const launch = launchRecord(cwd, {
				parentSessionId: "session:parent-pending-live",
				role: "security-reviewer",
				mode: "review",
				modeSource: "explicit",
				tools: ["read", "bash"],
				integrations: ["local"],
			});
			const handler = getWorkerPolicySyncHandler();
			assert.ok(handler, "production parent registers the protected worker policy sync handler");
			const decision = await handler!(
				{
					request: {
						contractVersion: 1,
						parentSessionId: launch.parentSessionId,
						workerId: launch.workerId,
						runId: launch.runId,
						taskId: launch.taskId,
						repoId: launch.repoId,
						appliedPolicyVersion: 0,
						catalogVersion: 1,
					},
					launch,
				},
				parent.host.ctx,
			);
			assert.equal(decision.ok, true);
			if (!decision.ok) return;
			assert.equal(decision.update.role, "security-reviewer", "sync must publish the worker role, not the parent role");
			assert.equal(decision.update.role === "parent", false);
			assert.ok(
				Array.isArray(decision.update.catalogRestrictions) && decision.update.catalogRestrictions.length > 0,
				"production sync must publish the current structural catalog restrictions instead of an empty list",
			);
			assert.ok(
				decision.update.catalogRestrictions?.includes("jira") ||
					decision.update.catalogRestrictions?.includes("jira_add_comment"),
				`disabled integration/tool restrictions should be present: ${JSON.stringify(decision.update.catalogRestrictions)}`,
			);
			await parent.host.fire("session_shutdown", {});
		});
	} finally {
		await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
});

test("explicit implement mode does not weaken a read-only worker role shell ceiling", async () => {
	const root = await mkdtemp(path.join(tmpdir(), "uce-role-ceiling-implement-"));
	const cwd = path.join(root, "repo");
	const agentDir = path.join(root, "agent");
	try {
		await mkdir(cwd, { recursive: true });
		await mkdir(agentDir, { recursive: true });
		await withEnv({ PI_CODING_AGENT_DIR: agentDir }, async () => {
			const { spawnRpc, spawned } = createFakeRpcSpawner();
			const launch = launchRecord(cwd, {
				role: "security-reviewer",
				mode: "implement",
				modeSource: "explicit",
				tools: ["read", "write", "edit", "bash"],
				integrations: ["local"],
			});
			spawnRpc({ command: "pi", args: ["--mode", "rpc"], cwd, env: {} });
			await waitFor(() => spawned.length === 1);
			const child = spawned[0]!.child;
			const worker = await createWorkerHost(cwd, launch, child, {
				syncResponse: () =>
					workerUpdate(launch, {
						role: "security-reviewer",
						mode: "implement",
						modeSource: "explicit",
					}),
				bridgeAuthorization: false,
			});
			const shellDenied = await fireToolHook(worker, {
				toolName: "bash",
				toolCallId: "call:implement-role-shell",
				input: { command: "touch weakened.txt" },
			});
			assert.ok(blocked(shellDenied), "explicit implement mode must not let a read-only role mutate via shell");
			assert.match(shellDenied.reason ?? "", /role-denied/);
			assert.match(shellDenied.reason ?? "", /source=role/);
			const outputDenied = await fireToolHook(worker, {
				toolName: "bash",
				toolCallId: "call:implement-role-git-output",
				input: { command: "git diff --output=fixture.txt" },
			});
			assert.ok(blocked(outputDenied), "read-only role must reject write-capable Git options");
			assert.match(outputDenied.reason ?? "", /role-denied/);
			for (const command of [
				"git -c core.fsmonitor=/tmp/hook.sh status",
				"git --config-env core.pager=sh log",
				"find README.md -fprint0 /tmp/out",
				"rg --pre /tmp/rg-hook hi README.md",
				"tree -o /tmp/tree.out .",
				"file -C -m /tmp/magic",
				"fd -x touch /tmp/fd-exec README.md",
				"fd --exec touch /tmp/fd-exec README.md",
				"GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.fsmonitor git status",
				"env GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.fsmonitor git status",
				"command git status",
				"git branch --unset-upstream",
				"git branch --edit-description",
				"git --paginate log -1",
				"git grep -Ofoo needle README.md",
				"file -bC -m /tmp/magic",
				"tree -aofile .",
				"sort --temporary-directory=/tmp/sort-tmp README.md",
				"date 010100002025.00",
				"gh secret set FOO --body bar",
				"gh variable set FOO --body bar",
				"gh cache delete --all",
				"gh pr checkout 5",
				"gh release download v1.0.0",
				"gh api repos/o/r -XPOST",
			]) {
				const denied = await fireToolHook(worker, {
					toolName: "bash",
					toolCallId: `call:implement-role-${command}`,
					input: { command },
				});
				assert.ok(blocked(denied), `read-only role must reject executable or write option: ${command}`);
				assert.match(denied.reason ?? "", /role-denied/);
			}
			for (const command of [
				"git diff --stat",
				"git branch --show-current",
				"git tag -l",
				"git worktree list",
				"git --no-pager log -1",
				"tree -L 1 .",
				"file README.md",
				"gh pr view 1",
				"gh api repos/o/r/pulls",
				"date -I",
			]) {
				assert.equal(
					await fireToolHook(worker, {
						toolName: "bash",
						toolCallId: `call:implement-role-allowed-${command}`,
						input: { command },
					}),
					undefined,
					`read-only inspection remains allowed: ${command}`,
				);
			}
			const writeDenied = await fireToolHook(worker, {
				toolName: "write",
				toolCallId: "call:implement-role-write",
				input: { path: "weakened.txt", content: "x" },
			});
			assert.ok(blocked(writeDenied));
			assert.match(writeDenied.reason ?? "", /read-only|role|blocked/i);
			assert.equal(
				await fireToolHook(worker, {
					toolName: "read",
					toolCallId: "call:implement-role-read",
					input: { path: "README.md" },
				}),
				undefined,
				"read remains allowed for the read-only worker role",
			);
			await worker.fire("session_shutdown", {});
		});
	} finally {
		await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
});

test("mode-only policy updates keep inferred provenance consistent between policy enforcement and child trust state", async () => {
	const root = await mkdtemp(path.join(tmpdir(), "uce-mode-provenance-update-"));
	const cwd = path.join(root, "repo");
	const agentDir = path.join(root, "agent");
	try {
		await mkdir(cwd, { recursive: true });
		await mkdir(agentDir, { recursive: true });
		const { spawnRpc, spawned } = createFakeRpcSpawner();
		const launch = launchRecord(cwd, {
			role: "coder",
			mode: "review",
			modeSource: "inferred",
			tools: ["read", "bash"],
			integrations: ["local"],
		});
		spawnRpc({ command: "pi", args: ["--mode", "rpc"], cwd, env: {} });
		await waitFor(() => spawned.length === 1);
		const child = spawned[0]!.child;
		const response = workerUpdate(launch, { mode: "review", modeSource: undefined });
		const worker = await createWorkerHost(cwd, launch, child, {
			syncResponse: () => response,
			bridgeAuthorization: false,
		});
		const allowed = await fireToolHook(worker, {
			toolName: "bash",
			toolCallId: "call:mode-provenance-shell",
			input: { command: "echo still-inferred" },
		});
		assert.equal(
			allowed,
			undefined,
			"an update naming review without a new source must not turn inferred review into an explicit shell ceiling",
		);
		await worker.fire("session_shutdown", {});
	} finally {
		await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
});

test("sequential explicit review and mode-less restrictions updates keep shell mode-denied and read allowed", async () => {
	const root = await mkdtemp(path.join(tmpdir(), "uce-modelless-review-update-"));
	const cwd = path.join(root, "repo");
	const agentDir = path.join(root, "agent");
	try {
		await mkdir(cwd, { recursive: true });
		await mkdir(agentDir, { recursive: true });
		const { spawnRpc, spawned } = createFakeRpcSpawner();
		const launch = launchRecord(cwd, {
			role: "coder",
			mode: "implement",
			modeSource: "none",
			tools: ["read", "write", "bash"],
			integrations: ["local"],
		});
		spawnRpc({ command: "pi", args: ["--mode", "rpc"], cwd, env: {} });
		await waitFor(() => spawned.length === 1);
		const child = spawned[0]!.child;
		const updates = [
			workerUpdate(launch, { policyVersion: 1, mode: "implement", modeSource: "none" }),
			workerUpdate(launch, { policyVersion: 2, mode: "review", modeSource: "explicit" }),
			workerUpdate(launch, {
				policyVersion: 3,
				mode: undefined,
				modeSource: undefined,
				restrictions: [
					{
						id: "restriction:write-deny",
						scope: "repo",
						effect: "deny",
						duration: "persistent",
						repoId: launch.repoId,
						createdBy: "user",
						toolId: "write",
					},
				],
			}),
		];
		let syncIndex = 0;
		const worker = await createWorkerHost(cwd, launch, child, {
			syncResponse: () => updates[Math.min(syncIndex++, updates.length - 1)]!,
			bridgeAuthorization: false,
		});

		assert.equal(
			await fireToolHook(worker, {
				toolName: "bash",
				toolCallId: "call:implement-before-review",
				input: { command: "echo implement" },
			}),
			undefined,
			"implement mode permits ordinary shell before the explicit review update",
		);

		const reviewShell = await fireToolHook(worker, {
			toolName: "bash",
			toolCallId: "call:explicit-review-shell",
			input: { command: "echo review" },
		});
		assert.ok(blocked(reviewShell));
		assert.match(reviewShell.reason ?? "", /mode-denied/);
		assert.match(reviewShell.reason ?? "", /source=mode/);

		const modeLessShell = await fireToolHook(worker, {
			toolName: "bash",
			toolCallId: "call:modelless-restrictions-shell",
			input: { command: "echo still-review" },
		});
		assert.ok(blocked(modeLessShell), "a restrictions-only update must not drop the explicit review mode ceiling");
		assert.match(modeLessShell.reason ?? "", /mode-denied/);
		assert.match(modeLessShell.reason ?? "", /source=mode/);
		const rejection = rejectionEntries(worker).findLast((entry) => entry.action === "visible");
		assert.equal(rejection?.source, "mode");
		assert.equal(rejection?.code, "mode-denied");

		assert.equal(
			await fireToolHook(worker, {
				toolName: "read",
				toolCallId: "call:modelless-restrictions-read",
				input: { path: "README.md" },
			}),
			undefined,
			"read remains allowed after the mode-less restrictions update",
		);
		await worker.fire("session_shutdown", {});
	} finally {
		await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
});
