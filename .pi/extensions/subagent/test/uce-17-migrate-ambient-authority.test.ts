import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { test } from "node:test";

import orchestratorExtension from "../../orchestrator/index.ts";
import {
	GATE_OVERRIDE_ENTRY_TYPE,
	GATE_OVERRIDE_TOOL,
	GATE_VERSION,
} from "../../orchestrator/gate.ts";
import {
	POLICY_SKILL_UNLOCK_ENTRY_TYPE,
	POLICY_SKILL_WORKFLOW_ENTRY_TYPE,
	WORKER_LAUNCH_ENV,
	WORKER_POLICY_SYNC_PREFIX,
	createPolicySession,
	requestWorkerAuthorization,
	resolveRepoPolicyContext,
	sessionPolicyFile,
	serializeWorkerPolicySyncResponse,
	validateExactWorkerGrant,
} from "../../orchestrator/events.ts";
import { createSubagentExtension } from "../index.ts";
import { createFakeHost, type FakeHost } from "./fake-pi.ts";
import { withEnv } from "./helpers.ts";

const SENTINEL = "uce17-synthetic-token-4f3c";

const BASE_ENV = {
	PI_ALLOW_CAPABILITIES: undefined as string | undefined,
	PI_SUBAGENT_CAPABILITIES: undefined as string | undefined,
	PI_SUBAGENT_CHILD: undefined as string | undefined,
	PI_SUBAGENT_RPC: undefined as string | undefined,
	PI_SUBAGENT_ROLE: undefined as string | undefined,
	PI_ORCHESTRATOR_ROLE: undefined as string | undefined,
	PI_TMUX_SUBAGENT_CHILD: undefined as string | undefined,
	PI_ORCHESTRATOR_DELEGATION: undefined as string | undefined,
	PI_ORCHESTRATOR_DELEGATION_CONFIG: undefined as string | undefined,
	PI_SUBAGENT_WORKER_LAUNCH: undefined as string | undefined,
	PI_SUBAGENT_WORKER_EXTENSIONS: undefined as string | undefined,
	PI_SUBAGENT_WORKER_LAUNCH_V1: undefined as string | undefined,
};

function blocked(value: unknown): value is { block: true; reason?: string } {
	return value !== null && typeof value === "object" && (value as { block?: unknown }).block === true;
}

async function fireTool(host: FakeHost, payload: Record<string, unknown>): Promise<unknown> {
	const event = { type: "tool_call", ...payload };
	let result: unknown;
	for (const handler of host.handlers.get("tool_call") ?? []) {
		const value = await handler(event, host.ctx);
		if (value !== undefined) result = value;
		if (blocked(value)) return value;
	}
	return result;
}

async function fireInput(host: FakeHost, text: string, source = "interactive"): Promise<unknown> {
	return await host.fire("input", { text, source });
}

async function runPermissions(host: FakeHost, args = ""): Promise<string> {
	const before = host.notifications.length;
	const result = await fireInput(host, args ? `/permissions ${args}` : "/permissions");
	assert.deepEqual(result, { action: "handled" });
	const notifications = host.notifications.slice(before);
	const match = notifications.find((entry) => /^(\/permissions|Permissions command|Usage: \/permissions|Conversion|Reset only|Add exact|Legacy authority migration report)/i.test(entry.message));
	return match?.message ?? host.notifications.at(-1)?.message ?? "";
}

async function withWorkspace<T>(
	prefix: string,
	fn: (workspace: { root: string; cwd: string; agentDir: string; sessionFile: string }) => Promise<T>,
	env: Record<string, string | undefined> = {},
): Promise<T> {
	const root = await mkdtemp(path.join(tmpdir(), prefix));
	const cwd = path.join(root, "repo");
	const agentDir = path.join(root, "agent");
	const sessionFile = path.join(agentDir, "parent.jsonl");
	try {
		await mkdir(cwd, { recursive: true });
		await mkdir(agentDir, { recursive: true });
		return await withEnv({ ...BASE_ENV, PI_CODING_AGENT_DIR: agentDir, ...env }, () =>
			fn({ root, cwd, agentDir, sessionFile }),
		);
	} finally {
		await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
}

async function startParentHost(
	cwd: string,
	sessionFile: string,
	options: {
		branch?: Record<string, unknown>[];
		hasUI?: boolean;
		trusted?: boolean;
		policyRole?: string;
		select?: (title: string, options: string[]) => Promise<string | undefined> | string | undefined;
		confirm?: (title: string, message: string) => Promise<boolean> | boolean;
	} = {},
): Promise<FakeHost> {
	const branch = options.branch ?? [];
	const host = createFakeHost({
		sessionId: "session:uce17-parent",
		sessionFile,
		cwd,
		hasUI: options.hasUI ?? true,
		trusted: options.trusted ?? true,
		model: { provider: "example", id: "parent/model" },
		branch,
	});
	Object.assign(host.pi, {
		getFlag: () => undefined,
		getActiveTools: () => ["read", "bash", "edit", "write", "codemode"],
		setActiveTools: () => undefined,
		getThinkingLevel: () => "medium",
		registerMessageRenderer: () => undefined,
		registerEntryRenderer: () => undefined,
	});
	const append = host.pi.appendEntry.bind(host.pi);
	host.pi.appendEntry = (customType: string, data?: unknown) => {
		append(customType, data);
		branch.push({ type: "custom", id: `entry-${branch.length}`, customType, data: structuredClone(data) });
	};
	if (options.select) host.ctx.ui.select = options.select as never;
	if (options.confirm) host.ctx.ui.confirm = options.confirm as never;
	orchestratorExtension(host.pi, {
		role: "parent",
		...(options.policyRole ? { policyRole: options.policyRole } : {}),
	} as never);
	await host.fire("session_start", {});
	return host;
}

async function createWorkerHost(
	cwd: string,
	launch: Record<string, unknown>,
	options: {
		select?: (title: string, options: string[]) => Promise<string | undefined> | string | undefined;
		env?: Record<string, string | undefined>;
	} = {},
): Promise<FakeHost> {
	const host = createFakeHost({
		sessionId: String(launch.runId ?? "run:uce17-worker"),
		sessionFile: path.join(cwd, `worker-${String(launch.runId ?? "uce17")}.jsonl`),
		cwd,
		hasUI: true,
		trusted: true,
		mode: "rpc",
	});
	Object.assign(host.pi, {
		getFlag: () => undefined,
		getActiveTools: () => [...((launch.tools as string[] | undefined) ?? ["read", "bash", "edit", "write"])],
		getThinkingLevel: () => "medium",
		registerMessageRenderer: () => undefined,
		registerEntryRenderer: () => undefined,
	});
	if (options.select) host.ctx.ui.select = options.select as never;
	await withEnv(
		{
			PI_SUBAGENT_CHILD: "1",
			PI_SUBAGENT_RPC: "1",
			PI_SUBAGENT_ROLE: String(launch.role ?? "coder"),
			PI_ORCHESTRATOR_ROLE: "worker",
			[WORKER_LAUNCH_ENV]: JSON.stringify(launch),
			...options.env,
		},
		async () => {
			createSubagentExtension({})(host.pi);
			await host.fire("session_start", {});
		},
	);
	return host;
}

function workerLaunch(cwd: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
	const repo = resolveRepoPolicyContext(cwd);
	return {
		parentSessionId: "session:uce17-parent",
		workerId: "worker:uce17",
		runId: "run:uce17",
		taskId: "task:uce17",
		repoId: repo.id,
		repoPolicyFile: repo.filePath,
		role: "coder",
		mode: "implement",
		modeSource: "explicit",
		tools: ["bash"],
		integrations: ["local", "git"],
		capabilityCeiling: ["git:push"],
		policyVersion: 1,
		...overrides,
	};
}

function workerAuthorizationRequest(
	launch: Record<string, unknown>,
	overrides: Record<string, unknown> = {},
): Record<string, unknown> {
	return {
		operation: "shell:git:push",
		toolId: "bash",
		integrationId: "git",
		approvalScopeKey: "approval:uce17",
		grantScopeKey: "grant:uce17",
		invocationScopeKey: "invocation:uce17",
		policyFingerprint: `policy:${String(launch.policyVersion ?? 1)}`,
		policyVersion: launch.policyVersion ?? 1,
		context: {
			sessionId: "session:uce17-worker",
			parentSessionId: launch.parentSessionId,
			workerId: launch.workerId,
			runId: launch.runId,
			taskId: launch.taskId,
			repoId: launch.repoId,
			actor: "worker",
			role: launch.role,
			mode: launch.mode,
			modeSource: launch.modeSource ?? "explicit",
			toolId: "bash",
			integrationId: "git",
			policyVersion: launch.policyVersion ?? 1,
			catalogVersion: 1,
		},
		capabilities: ["git:push"],
		...overrides,
	};
}

test("UCE-17 legacy env entries are inert with visible warnings, a migration report, and exact reviewed conversion", async () => {
	await withWorkspace(
		"uce17-migration-",
		async ({ cwd, sessionFile }) => {
			const prompts: string[] = [];
			const host = await startParentHost(cwd, sessionFile, {
				select: async (title) => {
					prompts.push(title);
					return "Deny";
				},
			});
			const warnings = host.notifications.filter((entry) => entry.type === "warning").map((entry) => entry.message);
			assert.ok(
				warnings.some(
					(message) =>
						/PI_ALLOW_CAPABILITIES/.test(message) &&
						/ignored|no authority/i.test(message) &&
						/git:push/.test(message) &&
						/env:deploy/.test(message) &&
						/\*/.test(message) &&
						/\/permissions migration/.test(message),
				),
				JSON.stringify(warnings),
			);
			assert.ok(
				warnings.some(
					(message) =>
						/PI_SUBAGENT_CAPABILITIES/.test(message) &&
						/ignored|no authority/i.test(message) &&
						/system:sudo/.test(message),
				),
				JSON.stringify(warnings),
			);

			const push = await fireTool(host, {
				toolName: "bash",
				toolCallId: "call:uce17:env-push",
				input: { command: "git push origin main" },
			});
			assert.ok(blocked(push), "legacy env including * must not authorize a push");
			assert.match(push.reason ?? "", /git:push/);
			assert.equal(prompts.length, 1, "central approval must still prompt despite legacy env");

			const report = await runPermissions(host, "migration");
			assert.match(report, /Legacy authority migration report/);
			assert.match(report, /PI_ALLOW_CAPABILITIES/);
			assert.match(report, /exact capability "git:push"/);
			assert.match(report, /exact capability "env:deploy"/);
			assert.match(report, /wildcard "\*".*never auto-converted/i);
			assert.match(report, /PI_SUBAGENT_CAPABILITIES/);
			assert.match(report, /exact capability "system:sudo"/);
			assert.match(report, /WorkerGrant/);
			assert.match(report, /\/permissions convert parent-env git:push/);
			assert.match(report, /Historical override entries/);
			assert.match(report, /Historical skill unlock entries/);

			const wildcardAttempt = await runPermissions(host, "convert parent-env * rule:bad-wildcard");
			assert.match(wildcardAttempt, /wildcard|exact/i);
			const workerAttempt = await runPermissions(host, "convert worker-env git:push rule:bad-worker");
			assert.match(workerAttempt, /worker-env|WorkerGrant|explicit/i);
			const missingAttempt = await runPermissions(host, "convert parent-env gh:write rule:bad-missing");
			assert.match(missingAttempt, /PI_ALLOW_CAPABILITIES|not.*present|cannot convert/i);

			const sessionPolicy = sessionPolicyFile(sessionFile);
			await assert.rejects(() => readFile(sessionPolicy, "utf8"));

			host.ctx.ui.confirm = async () => true;
			const converted = await runPermissions(host, "convert parent-env git:push rule:legacy-git-push");
			assert.match(converted, /Converted/i);
			assert.match(converted, /git:push/);
			assert.match(converted, /rule:legacy-git-push/);
			const document = JSON.parse(await readFile(sessionPolicy, "utf8")) as {
				version: number;
				rules: Record<string, unknown>[];
			};
			assert.equal(document.version, 1);
			assert.equal(document.rules.length, 1, "only the approved exact entry may be converted");
			assert.deepEqual(document.rules[0], {
				id: "rule:legacy-git-push",
				effect: "allow",
				duration: "session",
				capabilityId: "git:push",
				repoId: resolveRepoPolicyContext(cwd).id,
				createdBy: "user",
			});

			const allowedPush = await fireTool(host, {
				toolName: "bash",
				toolCallId: "call:uce17:converted-push",
				input: { command: "git push origin main" },
			});
			assert.equal(allowedPush, undefined, "reviewed exact conversion allows the approved scope");
			const deniedDeploy = await fireTool(host, {
				toolName: "bash",
				toolCallId: "call:uce17:unconverted-deploy",
				input: { command: "terraform apply -auto-approve" },
			});
			assert.ok(blocked(deniedDeploy), "conversion must not widen to other legacy entries or wildcard");
			assert.match(deniedDeploy.reason ?? "", /env:deploy/);
			assert.equal(document.rules.length, 1);

			host.ctx.ui.confirm = async () => false;
			const deniedConversion = await runPermissions(host, "convert parent-env env:deploy rule:denied-deploy");
			assert.match(deniedConversion, /cancelled|no authority changed/i);
			const unchanged = JSON.parse(await readFile(sessionPolicy, "utf8")) as { rules: unknown[] };
			assert.equal(unchanged.rules.length, 1);

			const agentAttempt = await fireInput(
				host,
				"/permissions convert parent-env env:deploy rule:agent-grant",
				"extension",
			);
			assert.deepEqual(agentAttempt, { action: "handled" });
			const afterAgent = JSON.parse(await readFile(sessionPolicy, "utf8")) as { rules: unknown[] };
			assert.equal(afterAgent.rules.length, 1, "agent input cannot convert or self-grant");
		},
		{
			PI_ALLOW_CAPABILITIES: "git:push,env:deploy,*",
			PI_SUBAGENT_CAPABILITIES: "git:push,system:sudo",
		},
	);
});

test("UCE-17 public migration report exports exact entries, redacts secrets, and includes history evidence", async () => {
	const events = (await import("../../orchestrator/events.ts")) as Record<string, unknown>;
	assert.equal(typeof events.inspectLegacyAuthorityEnv, "function");
	assert.equal(typeof events.buildLegacyMigrationReport, "function");
	assert.equal(typeof events.formatLegacyMigrationReport, "function");
	const inspect = events.inspectLegacyAuthorityEnv as (
		raw: string | undefined,
		source: string,
	) => { kind: string; capabilityId?: string; token: string; convertible: boolean }[];
	const entries = inspect(`git:push, token=${SENTINEL}, *`, "parent-env");
	assert.deepEqual(
		entries.map((entry) => [entry.kind, entry.capabilityId ?? entry.token, entry.convertible]),
		[
			["exact", "git:push", true],
			["invalid", entries[1]!.token, false],
			["wildcard", "*", false],
		],
	);
	assert.equal(entries[1]!.token.includes(SENTINEL), false, "invalid entries are redacted too");
	const build = events.buildLegacyMigrationReport as (input: {
		env: Record<string, string | undefined>;
		branch: readonly unknown[];
	}) => Record<string, any>;
	const format = events.formatLegacyMigrationReport as (report: Record<string, any>) => string;
	const report = build({
		env: { PI_ALLOW_CAPABILITIES: `git:push,token=${SENTINEL},*`, PI_SUBAGENT_CAPABILITIES: "git:push" },
		branch: [
			{
				type: "custom",
				customType: GATE_OVERRIDE_ENTRY_TYPE,
				data: { version: GATE_VERSION, action: "grant", reason: "legacy override", at: 10 },
			},
			{
				type: "custom",
				customType: POLICY_SKILL_UNLOCK_ENTRY_TYPE,
				data: { skill: "implement", at: 11 },
			},
		],
	});
	assert.equal(report.parentEnv.entries[0].capabilityId, "git:push");
	assert.equal(report.parentEnv.entries.some((entry: { kind: string }) => entry.kind === "wildcard"), true);
	assert.equal(report.workerEnv.entries.length, 1);
	assert.equal(report.historicalOverrides.length, 1);
	assert.equal(report.historicalSkillUnlocks.length, 1);
	const text = format(report);
	assert.match(text, /git:push/);
	assert.match(text, /system:sudo|\*/);
	assert.match(text, /Historical override entries/);
	assert.match(text, /Historical skill unlock entries/);
	assert.equal(text.includes(SENTINEL), false, "secret-like legacy tokens must be redacted");
	assert.equal(JSON.stringify(report).includes(SENTINEL), false, "report data must redact secrets");
});

test("UCE-17 historical override and skill-unlock entries grant no authority without explicit user activation", async () => {
	await withWorkspace("uce17-history-", async ({ cwd, sessionFile }) => {
		await withEnv({ PI_TODO_PATH: path.join(cwd, ".pi", "todos") }, async () => {
			await mkdir(path.join(cwd, ".pi"), { recursive: true });
			await writeFile(
				path.join(cwd, ".pi", "orchestrator.json"),
				JSON.stringify({ version: 1, block: { openTodos: true } }),
				"utf8",
			);
			await mkdir(path.join(cwd, ".pi", "todos"), { recursive: true });
			await writeFile(
				path.join(cwd, ".pi", "todos", "todo-1.md"),
				`${JSON.stringify({ id: "todo-1", title: "historical evidence task", status: "open" })}\n`,
				"utf8",
			);
			const branch: Record<string, unknown>[] = [
				{
					type: "custom",
					id: "legacy-override",
					customType: GATE_OVERRIDE_ENTRY_TYPE,
					data: { version: GATE_VERSION, action: "grant", reason: "historical", at: 10 },
				},
				{
					type: "custom",
					id: "legacy-unlock",
					customType: POLICY_SKILL_UNLOCK_ENTRY_TYPE,
					data: { skill: "implement", at: 11 },
				},
			];
			const host = await startParentHost(cwd, sessionFile, { branch, confirm: async () => true });
			const warnings = host.notifications.filter((entry) => entry.type === "warning").map((entry) => entry.message);
			assert.ok(
				warnings.some(
					(message) =>
						/historical|legacy/i.test(message) &&
						/override/i.test(message) &&
						/evidence|no authority|ignored/i.test(message),
				),
				JSON.stringify(warnings),
			);
			assert.ok(
				warnings.some(
					(message) =>
						/skill/i.test(message) && /evidence|no authority|ignored/i.test(message),
				),
				JSON.stringify(warnings),
			);

			const lockedSkill = await fireTool(host, {
				toolName: "read",
				toolCallId: "call:uce17:legacy-unlock",
				input: { path: "skills/implement/SKILL.md" },
			});
			assert.ok(blocked(lockedSkill), "historical skill unlock entries must not unlock a skill");

			const historicalSettle = (await host.fire("agent_before_settle", {
				outcome: "completed",
				entries: [],
			})) as { continue?: boolean };
			assert.equal(historicalSettle?.continue, true, "historical override entries must not settle a blocked gate");
			assert.equal(host.appended.some((entry) => entry.customType === GATE_OVERRIDE_ENTRY_TYPE), false);

			await host.fire("input", { text: "/gate override ticket review completed", source: "interactive" });
			const audit = host.appended.find((entry) => entry.customType === GATE_OVERRIDE_ENTRY_TYPE);
			assert.ok(audit, "explicit user activation must be audited");
			assert.equal((audit.data as Record<string, unknown>).activatedBy, "user");
			assert.equal((audit.data as Record<string, unknown>).scope, "soft-workflow");
			assert.match(String((audit.data as Record<string, unknown>).reason), /ticket review completed/);
			const settled = (await host.fire("agent_before_settle", {
				outcome: "completed",
				entries: [],
			})) as { continue?: boolean };
			assert.notEqual(settled?.continue, true, "explicit user override can settle the soft workflow gate once");

			const report = await runPermissions(host, "migration");
			assert.match(report, /Historical override entries: 2/);
			assert.match(report, /Historical skill unlock entries: 1/);
			assert.match(report, /skill: implement|\bimplement\b/);
			assert.match(report, /\/skill-workflow resume|\/skill:<name>|skill:implement/i);

			await fireInput(host, "/skill:implement explicit reactivation");
			const activeWorkflow = host.appended.findLast(
				(entry) => entry.customType === POLICY_SKILL_WORKFLOW_ENTRY_TYPE,
			);
			assert.ok(activeWorkflow, "user reactivation must create a new workflow record");
			const unlocked = await fireTool(host, {
				toolName: "read",
				toolCallId: "call:uce17:reactivated",
				input: { path: "skills/implement/SKILL.md" },
			});
			assert.equal(unlocked, undefined);
		});
	});
});

test("UCE-17 model override requires explicit user confirmation and every override attempt respects authorization ceilings", async () => {
	await withWorkspace("uce17-override-", async ({ cwd, sessionFile }) => {
		await mkdir(path.join(cwd, ".pi"), { recursive: true });
		await writeFile(
			path.join(cwd, ".pi", "orchestrator.json"),
			JSON.stringify({ version: 1, block: { loops: true } }),
			"utf8",
		);
		let confirms = 0;
		const host = await startParentHost(cwd, sessionFile, {
			hasUI: true,
			confirm: async () => {
				confirms += 1;
				return false;
			},
			select: async () => "Deny",
		});
		const deniedTool = await host.callTool(GATE_OVERRIDE_TOOL, { reason: "model initiated override" });
		const deniedText = deniedTool.content.map((part) => part.text ?? "").join(" ");
		assert.match(deniedText, /explicit|user|not activated|\/gate override/i);
		assert.equal(confirms, 1, "model override must ask the user");
		assert.equal(
			host.appended.some((entry) => entry.customType === GATE_OVERRIDE_ENTRY_TYPE),
			false,
			"unconfirmed model override must not be audited as a grant",
		);
		assert.ok(
			host.notifications.some(
				(entry) => entry.type === "warning" && /override|explicit|user/i.test(entry.message),
			),
			"denied override attempt must warn the user",
		);

		host.ctx.ui.confirm = async () => true;
		await host.callTool(GATE_OVERRIDE_TOOL, { reason: "user confirmed override" });
		const confirmedAudit = host.appended.findLast((entry) => entry.customType === GATE_OVERRIDE_ENTRY_TYPE);
		assert.ok(confirmedAudit);
		assert.equal((confirmedAudit.data as Record<string, unknown>).activatedBy, "user");
		assert.equal((confirmedAudit.data as Record<string, unknown>).scope, "soft-workflow");

		const headless = await startParentHost(cwd, path.join(path.dirname(sessionFile), "headless.jsonl"), {
			hasUI: false,
		});
		const headlessResult = await headless.callTool(GATE_OVERRIDE_TOOL, { reason: "headless attempt" });
		assert.match(
			headlessResult.content.map((part) => part.text ?? "").join(" "),
			/explicit|user|not activated|\/gate override/i,
		);
		assert.equal(
			headless.appended.some((entry) => entry.customType === GATE_OVERRIDE_ENTRY_TYPE),
			false,
			"headless model override cannot arm",
		);
		await assert.rejects(
			async () => await headless.callTool("orchestrator_override", {}),
			/non-empty reason/,
		);

		// Explicit user activation is limited to soft workflow gates. Every
		// authorization ceiling still composes by intersection.
		await host.fire("input", { text: "/gate override ceiling probe", source: "interactive" });
		let prompts = 0;
		host.ctx.ui.select = async () => {
			prompts += 1;
			return "Deny";
		};
		const hardHost = await fireTool(host, {
			toolName: "bash",
			toolCallId: "call:uce17:hard-host",
			input: { command: "chmod 666 /var/run/docker.sock" },
		});
		assert.ok(blocked(hardHost));
		assert.match(hardHost.reason ?? "", /hard-denied/);
		assert.equal(prompts, 0, "hard host denial never prompts");

		const sensitive = await fireTool(host, {
			toolName: "bash",
			toolCallId: "call:uce17:sensitive",
			input: { command: "git push origin main" },
		});
		assert.ok(blocked(sensitive));
		assert.match(sensitive.reason ?? "", /git:push|approval/);
		assert.equal(prompts, 1, "sensitive approval still prompts under override");

		const locked = await fireTool(host, {
			toolName: "read",
			toolCallId: "call:uce17:locked",
			input: { path: "skills/to-spec/SKILL.md" },
		});
		assert.ok(blocked(locked));
		assert.match(locked.reason ?? "", /to-spec|locked|user-only/i);

		await fireInput(host, "/mode review");
		await host.fire("input", { text: "/gate override review ceiling probe", source: "interactive" });
		const reviewed = await fireTool(host, {
			toolName: "edit",
			toolCallId: "call:uce17:review-edit",
			input: { path: "src/app.ts", oldText: "a", newText: "b" },
		});
		assert.ok(blocked(reviewed));
		assert.match(reviewed.reason ?? "", /mode|review|read-only/i);
		await fireInput(host, "/mode auto");

		await mkdir(path.join(cwd, ".pi"), { recursive: true });
		await writeFile(
			path.join(cwd, ".pi", "permissions.json"),
			JSON.stringify({
				version: 1,
				rules: [
					{
						id: "rule:uce17-deny-edit",
						effect: "deny",
						duration: "persistent",
						toolId: "edit",
					},
				],
			}),
			"utf8",
		);
		await host.fire("session_tree", {});
		await host.fire("input", { text: "/gate override repo deny probe", source: "interactive" });
		const repoDenied = await fireTool(host, {
			toolName: "edit",
			toolCallId: "call:uce17:repo-deny",
			input: { path: "src/app.ts", oldText: "a", newText: "b" },
		});
		assert.ok(blocked(repoDenied));
		assert.match(repoDenied.reason ?? "", /permission-denied|deny|permissions/i);

		const roleHost = await startParentHost(
			cwd,
			path.join(path.dirname(sessionFile), "role.jsonl"),
			{ policyRole: "reviewer" },
		);
		await roleHost.fire("input", { text: "/gate override role ceiling probe", source: "interactive" });
		const roleDenied = await fireTool(roleHost, {
			toolName: "edit",
			toolCallId: "call:uce17:role-deny",
			input: { path: "src/app.ts", oldText: "a", newText: "b" },
		});
		assert.ok(roleDenied && blocked(roleDenied));
		assert.match(roleDenied.reason ?? "", /role|read-only/i);

		const launch = workerLaunch(cwd, {
			capabilityCeiling: [],
			runId: "run:uce17-worker-ceiling",
			workerId: "worker:uce17-ceiling",
		});
		let workerPrompts = 0;
		const worker = await createWorkerHost(cwd, launch, {
			select: async () => {
				workerPrompts += 1;
				return "Allow once";
			},
		});
		assert.equal(worker.tools.has(GATE_OVERRIDE_TOOL), false, "workers never get the override tool");
		const workerDenied = await fireTool(worker, {
			toolName: "bash",
			toolCallId: "call:uce17:worker-ceiling",
			input: { command: "git push origin main" },
		});
		assert.ok(blocked(workerDenied));
		assert.match(workerDenied.reason ?? "", /worker-capability-denied|worker/i);
		assert.equal(workerPrompts, 0, "ceiling denial precedes any prompt");
		await worker.fire("session_shutdown", {});
	});
});

test("UCE-17 protected WorkerGrant requests are narrowed, run/task bound, and cross-run replay denies", async () => {
	await withWorkspace("uce17-grant-", async ({ cwd, sessionFile }) => {
		let selectCalls = 0;
		const parent = await startParentHost(cwd, sessionFile, {
			select: async (title, options) => {
				selectCalls += 1;
				assert.match(title, /Approve explicit worker grant/);
				assert.ok(options.includes("Allow for session"));
				return "Allow for session";
			},
		});
		const launch = workerLaunch(cwd);
		const request = workerAuthorizationRequest(launch);
		const decision = await requestWorkerAuthorization(
			parent.pi,
			{
				request: request as never,
				launch: launch as never,
				requestedCapabilities: ["git:push"],
				prompt: "fixture",
				options: ["Allow once", "Allow for session", "Deny"],
			},
			parent.ctx as never,
		);
		assert.equal(decision.allowed, true, decision.reason);
		assert.equal(decision.duration, "session");
		assert.ok(decision.grant);
		assert.equal(selectCalls, 1, "explicit narrowed grant requires one user approval");
		const checked = validateExactWorkerGrant(decision.grant, request as never, launch as never, ["git:push"], "session");
		assert.equal(checked.ok, true);
		if (checked.ok) {
			assert.equal(checked.grant.parentSessionId, launch.parentSessionId);
			assert.equal(checked.grant.workerId, launch.workerId);
			assert.equal(checked.grant.runId, launch.runId);
			assert.equal(checked.grant.taskId, launch.taskId);
			assert.equal(checked.grant.repoId, launch.repoId);
			assert.deepEqual(checked.grant.capabilities, ["git:push"]);
		}

		// Broader worker request: different capability outside launch ceiling and
		// mismatched classification must deny before prompting.
		const beforeDenied = selectCalls;
		const broader = await requestWorkerAuthorization(
			parent.pi,
			{
				request: workerAuthorizationRequest(launch, {
					operation: "shell:env:deploy",
					capabilities: ["env:deploy"],
				}) as never,
				launch: launch as never,
				requestedCapabilities: ["env:deploy"],
				prompt: "fixture",
				options: ["Allow once", "Allow for session", "Deny"],
			},
			parent.ctx as never,
		);
		assert.equal(broader.allowed, false);
		assert.match(broader.reason ?? "", /exceed|mismatch|launch/i);
		assert.equal(selectCalls, beforeDenied, "invalid broader request never prompts");

		// Caller-supplied run or task identifiers cannot replay the grant or
		// relocate it to another execution.
		for (const field of ["runId", "taskId"] as const) {
			const replayRequest = workerAuthorizationRequest(launch, {
				context: {
					...(workerAuthorizationRequest(launch).context as Record<string, unknown>),
					[field]: `${field}:other`,
				},
			});
			const replay = await requestWorkerAuthorization(
				parent.pi,
				{
					request: replayRequest as never,
					launch: launch as never,
					requestedCapabilities: ["git:push"],
					prompt: "fixture",
					options: ["Allow once", "Allow for session", "Deny"],
				},
				parent.ctx as never,
			);
			assert.equal(replay.allowed, false, field);
			assert.match(replay.reason ?? "", /mismatch|identity/i);
		}
		const otherLaunch = workerLaunch(cwd, { runId: "run:other", taskId: "task:other", workerId: "worker:other" });
		const replayedGrant = validateExactWorkerGrant(
			decision.grant,
			request as never,
			otherLaunch as never,
			["git:push"],
			"session",
		);
		assert.equal(replayedGrant.ok, false);
		if (!replayedGrant.ok) assert.match(replayedGrant.reason, /worker|run|task|mismatch/i);

		// Legacy worker env entries cannot supply authority on their own.
		const workerLaunchNoGrant = workerLaunch(cwd, {
			runId: "run:uce17-legacy-env",
			workerId: "worker:uce17-legacy-env",
			taskId: "task:uce17-legacy-env",
			capabilityCeiling: [],
		});
		const legacyWorker = await createWorkerHost(cwd, workerLaunchNoGrant, {
			select: async () => {
				throw new Error("worker must not prompt for a denied ceiling");
			},
			env: { PI_SUBAGENT_CAPABILITIES: "git:push", PI_ALLOW_CAPABILITIES: "*" },
		});
		const legacyBlocked = await fireTool(legacyWorker, {
			toolName: "bash",
			toolCallId: "call:uce17:legacy-worker",
			input: { command: "git push origin main" },
		});
		assert.ok(blocked(legacyBlocked));
		assert.match(legacyBlocked.reason ?? "", /worker-capability-denied|worker/i);
		await legacyWorker.fire("session_shutdown", {});
	});
});

test("UCE-17 disconnected worker policy channel pauses capability execution and recovers on a valid update", async () => {
	await withWorkspace("uce17-disconnect-", async ({ cwd, sessionFile }) => {
		const launch = workerLaunch(cwd, {
			runId: "run:uce17-disconnect",
			workerId: "worker:uce17-disconnect",
			taskId: "task:uce17-disconnect",
			tools: ["read", "bash"],
			livePolicyChannel: true,
		});
		const parentPolicy = createPolicySession({ actor: "parent" });
		const branch: Record<string, unknown>[] = [];
		parentPolicy.reconstruct({
			cwd,
			sessionManager: {
				getSessionId: () => String(launch.parentSessionId),
				getSessionFile: () => sessionFile,
				getBranch: () => branch,
			} as never,
		});
		const initialRequest = {
			contractVersion: 1,
			parentSessionId: launch.parentSessionId,
			workerId: launch.workerId,
			runId: launch.runId,
			taskId: launch.taskId,
			repoId: launch.repoId,
			appliedPolicyVersion: 0,
			catalogVersion: 1,
		};
		const initialUpdate = await parentPolicy.syncWorkerPolicy({
			request: initialRequest as never,
			launch: launch as never,
		});
		assert.equal(initialUpdate.ok, true);
		if (!initialUpdate.ok) return;
		const serializedUpdate = serializeWorkerPolicySyncResponse(initialUpdate);
		let connected = false;
		const worker = await createWorkerHost(cwd, launch, {
			select: async (title, options) => {
				if (title.startsWith(WORKER_POLICY_SYNC_PREFIX)) {
					if (!connected) throw new Error("policy channel disconnected");
					assert.deepEqual(options, ["Apply policy update"]);
					return serializedUpdate;
				}
				return undefined;
			},
		});
		const paused = await fireTool(worker, {
			toolName: "read",
			toolCallId: "call:uce17:disconnected-read",
			input: { path: "README.md" },
		});
		assert.ok(blocked(paused), "disconnected worker pauses even ordinary capability execution");
		assert.match(paused.reason ?? "", /worker-policy-unavailable|unavailable|disconnected|reconnect/i);
		const pausedSensitive = await fireTool(worker, {
			toolName: "bash",
			toolCallId: "call:uce17:disconnected-push",
			input: { command: "git push origin main" },
		});
		assert.ok(blocked(pausedSensitive));
		assert.match(pausedSensitive.reason ?? "", /worker-policy-unavailable|unavailable|reconnect/i);

		connected = true;
		const recovered = await fireTool(worker, {
			toolName: "read",
			toolCallId: "call:uce17:recovered-read",
			input: { path: "README.md" },
		});
		assert.equal(recovered, undefined, "valid policy update clears the pause");
		await worker.fire("session_shutdown", {});
	});
});

test("PR8 R20 migration report uses the effective parent configuration accessor", async () => {
	const root = await mkdtemp(path.join(tmpdir(), "pr8-r20-migration-"));
	const cwd = path.join(root, "repo");
	const agentDir = path.join(root, "agent");
	try {
		await mkdir(cwd, { recursive: true });
		await mkdir(agentDir, { recursive: true });
		await withEnv({ PI_CODING_AGENT_DIR: agentDir, PI_ALLOW_CAPABILITIES: undefined }, async () => {
			const policy = createPolicySession({
				actor: "parent",
				getAllowCapabilitiesEnv: () => "git:push",
			});
			policy.reconstruct({
				cwd,
				sessionManager: {
					getSessionId: () => "session:pr8-r20",
					getSessionFile: () => path.join(agentDir, "session.jsonl"),
					getBranch: () => [],
				},
			} as never);
			const report = await policy.permissionsCommand("migration", { hasUI: false, ui: {} } as never);
			assert.match(report, /Parent environment PI_ALLOW_CAPABILITIES: present/);
			assert.match(report, /exact capability "git:push"/);
			assert.doesNotMatch(report, /PI_ALLOW_CAPABILITIES: absent/);
		});
	} finally {
		await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
});
