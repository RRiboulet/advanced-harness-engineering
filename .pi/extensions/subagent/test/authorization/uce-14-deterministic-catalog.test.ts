import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { test } from "node:test";

import {
	CONTEXT_DELTA_MESSAGE_TYPE,
	type ContextDelta,
	type ContextDeltaInput,
} from "../../../orchestrator/context-delta.ts";
import {
	createCapabilityRegistry,
	createPolicySession,
	createStructuralCatalog,
	formatStructuralCatalogPermissions,
	publishTemporaryCatalogRestriction,
	recordStructuralCatalogRebuild,
	refreshStructuralCatalog,
	registerContextDeltaRuntime,
	resolveStructuralRequest,
	structuralCatalogSnapshot,
	WORKER_LAUNCH_ENV,
	resolveRepoPolicyContext,
	type CapabilityCatalogSnapshot,
	type CapabilityRegistry,
	type StructuralCatalog,
	type StructuralCatalogInput,
	type WorkerLaunchRecord,
} from "../../../orchestrator/events.ts";
import orchestratorExtension from "../../../orchestrator/index.ts";
import webSearchExtension from "../../../web-search.ts";
import { createSubagentExtension } from "../../index.ts";
import { createFakeHost, type FakeHost } from "../fake-pi.ts";
import { withEnv } from "../helpers.ts";

const FIXED_AT = 1_800_000_000_000;
const SENTINEL = "uce14-synthetic-secret-do-not-leak";

function fixtureRegistry(): CapabilityRegistry {
	const registry = createCapabilityRegistry();
	registry.registerRepo({ id: "repo:fixture", activation: "Select repo:fixture in /permissions." });
	registry.registerIntegration({
		id: "fixture",
		defaultClass: "unknown",
		tools: ["fixture_read", "fixture_write"],
		activation: "Enable the disposable fixture integration.",
	});
	registry.registerIntegration({
		id: "fixture-disabled",
		defaultClass: "unknown",
		tools: ["fixture_secret_write"],
		activation: "Enable the disabled fixture integration.",
	});
	registry.registerTool({
		id: "fixture_read",
		integrationId: "fixture",
		defaultClass: "ordinary",
		activation: "Use the fixture read tool.",
	});
	registry.registerTool({
		id: "fixture_write",
		integrationId: "fixture",
		defaultClass: "sensitive",
		activation: "Approve the exact fixture write.",
	});
	registry.registerTool({
		id: "fixture_secret_write",
		integrationId: "fixture-disabled",
		defaultClass: "sensitive",
		activation: "Approve the exact disabled fixture write.",
	});
	registry.registerCapability({
		id: "fixture:write",
		defaultClass: "sensitive",
		tools: ["fixture_write", "fixture_secret_write"],
		integrations: ["fixture", "fixture-disabled"],
		activation: "Approve fixture:write.",
	});
	for (const [operation, toolId, integrationId, className, capabilities] of [
		["tool:fixture_read", "fixture_read", "fixture", "ordinary", []],
		["tool:fixture_write", "fixture_write", "fixture", "sensitive", ["fixture:write"]],
		["tool:fixture_secret_write", "fixture_secret_write", "fixture-disabled", "sensitive", ["fixture:write"]],
	] as const) {
		registry.registerClassification({
			operation,
			class: className,
			capabilities: [...capabilities],
			source: "fixture-uce14",
			toolId,
			integrationId,
			readOnlyDeclarationTrusted: className === "ordinary",
			equivalenceKey: `${operation}:v1`,
		});
	}
	return registry;
}

function baseCatalogInput(
	registry: CapabilityRegistry,
	overrides: Partial<StructuralCatalogInput> = {},
): StructuralCatalogInput {
	return {
		actor: "parent",
		role: "parent",
		catalog: registry.snapshot(),
		availableIntegrations: ["local", "fixture"],
		availableTools: ["read", "bash", "edit", "write", "fixture_read", "fixture_write"],
		observedTools: ["read", "bash", "edit", "write", "fixture_read", "fixture_write"],
		toolSchemas: {
			fixture_write: {
				type: "object",
				properties: { path: { type: "string" }, value: { type: "number" } },
				required: ["path"],
			},
			fixture_read: { type: "object", properties: { path: { type: "string" } } },
			bash: { type: "object", properties: { command: { type: "string" } } },
			read: { type: "object", properties: { path: { type: "string" } } },
			edit: { type: "object", properties: { path: { type: "string" } } },
			write: { type: "object", properties: { path: { type: "string" } } },
		},
		...overrides,
	};
}

function parentCatalog(registry: CapabilityRegistry): StructuralCatalog {
	return createStructuralCatalog(baseCatalogInput(registry));
}

function reverseSchemaKeys(value: unknown): unknown {
	if (!value || typeof value !== "object" || Array.isArray(value)) return value;
	const entries = Object.entries(value as Record<string, unknown>).reverse();
	return Object.fromEntries(entries.map(([key, item]) => [key, reverseSchemaKeys(item)]));
}

test("UCE-14 identical initializations produce byte-identical ordered catalogs and hide disabled integrations with a user remedy", () => {
	const registry = fixtureRegistry();
	const input = baseCatalogInput(registry);
	const mutated = {
		...input,
		availableTools: [...(input.availableTools ?? [])].reverse(),
		observedTools: [...(input.observedTools ?? [])].reverse(),
		toolSchemas: reverseSchemaKeys(input.toolSchemas) as Record<string, unknown>,
	};
	const first = createStructuralCatalog(input);
	const second = createStructuralCatalog(mutated);
	assert.equal(first.serialized, second.serialized, "identical initialization produces byte-identical model input");
	assert.equal(first.sha256, second.sha256);
	assert.deepEqual(
		first.entries.map((entry) => [entry.integrationId, entry.toolId, entry.capabilityIds]),
		second.entries.map((entry) => [entry.integrationId, entry.toolId, entry.capabilityIds]),
	);
	assert.equal(first.structureVersion, 1);
	assert.equal(
		first.entries.some((entry) => entry.toolId === "fixture_secret_write"),
		false,
		"disabled integration tool is absent from the model catalog",
	);
	assert.equal(first.serialized.includes("fixture_secret_write"), false, "no inaccessible schema leaks into model input");
	const hiddenIntegration = first.hidden.find(
		(entry) => entry.kind === "integration" && entry.id === "fixture-disabled",
	);
	const hiddenTool = first.hidden.find(
		(entry) => entry.kind === "tool" && entry.id === "fixture_secret_write",
	);
	assert.ok(hiddenIntegration);
	assert.equal(hiddenIntegration.reasonCode, "integration-disabled");
	assert.match(hiddenIntegration.remedy, /Enable integration "fixture-disabled".*restart this parent/);
	assert.ok(hiddenTool);
	assert.equal(hiddenTool.reasonCode, "integration-disabled");
	assert.match(hiddenTool.remedy, /Enable the disabled fixture integration.*Enable integration "fixture-disabled"/);
	assert.match(hiddenTool.activation, /Approve the exact disabled fixture write/);

	const list = formatStructuralCatalogPermissions(first).join("\n");
	assert.match(list, /Hidden integration fixture-disabled/);
	assert.match(list, /integration-disabled/);
	assert.match(list, /Remedy:.*fixture-disabled/);
	const explain = formatStructuralCatalogPermissions(first, {
		target: { toolId: "fixture_secret_write", integrationId: "fixture-disabled" },
	}).join("\n");
	assert.match(explain, /Hidden tool fixture_secret_write/);
	assert.match(explain, /Enable integration "fixture-disabled"/);

	const readOnly = createStructuralCatalog({
		...baseCatalogInput(registry),
		actor: "worker",
		role: "reviewer",
		roleOperationCeiling: "read-only",
		availableTools: ["read", "write", "fixture_read"],
	});
	assert.equal(readOnly.entries.some((entry) => entry.toolId === "read"), true);
	assert.equal(readOnly.entries.some((entry) => entry.toolId === "write"), false);
	const roleHidden = readOnly.hidden.find((entry) => entry.kind === "tool" && entry.id === "write");
	assert.ok(roleHidden);
	assert.equal(roleHidden.reasonCode, "role-ceiling");
	assert.match(roleHidden.remedy, /Launch a worker with a role.*permits tool write/);
	assert.match(
		formatStructuralCatalogPermissions(readOnly, { target: { toolId: "write" } }).join("\n"),
		/role-ceiling/,
	);
});

test("UCE-14 temporary deny then grant preserves schema bytes/order, emits deltas, and grants cannot reveal a filtered entry", async () => {
	const cwd = await mkdtemp(path.join(tmpdir(), "uce14-policy-"));
	const agentDir = path.join(cwd, "agent");
	await mkdir(agentDir, { recursive: true });
	try {
		await withEnv({ PI_CODING_AGENT_DIR: agentDir }, async () => {
			const registry = fixtureRegistry();
			const catalog = parentCatalog(registry);
			const before = {
				serialized: catalog.serialized,
				sha256: catalog.sha256,
				version: catalog.structureVersion,
				entries: catalog.entries.map((entry) => [entry.integrationId, entry.toolId, entry.capabilityIds]),
			};
			const deltaInputs: ContextDeltaInput[] = [];
			const policy = createPolicySession({
				actor: "parent",
				policyVersion: 1,
				registry,
				getStructuralCatalog: () => catalog,
				emitDelta: (input) => {
					deltaInputs.push(input);
					return null;
				},
			});
			policy.reconstruct({
				cwd,
				sessionManager: {
					getSessionId: () => "session:uce14",
					getSessionFile: () => path.join(agentDir, "parent.jsonl"),
					getBranch: () => [],
				},
			} as never);
			const confirmCtx = {
				hasUI: true,
				ui: { confirm: async () => true, select: async () => "Deny", notify: () => undefined },
			} as never;
			const denyCtx = { hasUI: true, ui: { select: async () => "Deny" } } as never;

			const restricted = await policy.permissionsCommand(
				"restrict repo rule:uce14-deny tool fixture_read",
				confirmCtx,
			);
			assert.match(restricted, /Added exact repo deny rule:uce14-deny/);
			assert.ok(
				deltaInputs.some(
					(input) =>
						input.kind === "permission" &&
						(input.payload as { state?: string } | undefined)?.state === "denied",
				),
			);
			const directDenied = await policy.evaluateToolCall(
				{ toolName: "fixture_read", toolCallId: "call:uce14-direct", input: { path: "a" } },
				denyCtx,
			);
			const nestedDenied = await policy.evaluateToolCall(
				{
					toolName: "fixture_read",
					toolCallId: "call:uce14-nested",
					parentToolCallId: "call:uce14-codemode",
					input: { path: "a" },
				},
				denyCtx,
			);
			for (const denied of [directDenied, nestedDenied]) {
				assert.equal(denied?.block, true);
				assert.match(denied?.reason ?? "", /permission-denied/);
			}
			assert.deepEqual(
				{
					serialized: catalog.serialized,
					sha256: catalog.sha256,
					version: catalog.structureVersion,
					entries: catalog.entries.map((entry) => [entry.integrationId, entry.toolId, entry.capabilityIds]),
				},
				before,
				"temporary deny preserved schema bytes, order, and structure version",
			);

			const reset = await policy.permissionsCommand("reset repo rule:uce14-deny", confirmCtx);
			assert.match(reset, /Reset only repo rule/);
			let prompts = 0;
			const grantCtx = {
				hasUI: true,
				ui: {
					select: async () => {
						prompts += 1;
						return "Allow for session";
					},
				},
			} as never;
			const granted = await policy.evaluateToolCall(
				{ toolName: "fixture_write", toolCallId: "call:uce14-write", input: { path: "a" } },
				grantCtx,
			);
			assert.equal(granted, undefined, "temporary grant allows the eligible operation at runtime");
			assert.equal(prompts, 1);
			assert.ok(
				deltaInputs.some(
					(input) =>
						input.kind === "permission" &&
						(input.payload as { state?: string } | undefined)?.state === "granted",
				),
			);
			assert.deepEqual(
				{
					serialized: catalog.serialized,
					sha256: catalog.sha256,
					version: catalog.structureVersion,
					entries: catalog.entries.map((entry) => [entry.integrationId, entry.toolId, entry.capabilityIds]),
				},
				before,
				"temporary grant preserved schema bytes, order, and structure version",
			);

			const host = createFakeHost({ sessionId: "uce14-delta-context", cwd });
			const runtime = registerContextDeltaRuntime(host.pi, {
				contextId: "uce14-delta-context",
				idSeed: "uce14-fixed-seed",
				now: () => FIXED_AT,
			});
			const temporary = publishTemporaryCatalogRestriction(
				catalog,
				{
					effect: "deny",
					scope: "session",
					toolId: "fixture_read",
					ruleId: "rule:uce14-temp",
					deltaId: "delta:uce14:fixture-read:deny",
				},
				(input) => runtime.publish(input),
			);
			assert.equal(temporary.catalogUnchanged, true);
			assert.equal(temporary.published, true);
			assert.equal(temporary.visible, true);
			assert.equal(temporary.delta.kind, "catalog-restriction");
			assert.equal(
				publishTemporaryCatalogRestriction(
					catalog,
					{
						effect: "deny",
						scope: "session",
						toolId: "fixture_read",
						ruleId: "rule:uce14-temp",
						deltaId: "delta:uce14:fixture-read:deny",
					},
					(input) => runtime.publish(input),
				).published,
				false,
				"duplicate temporary restriction delta is suppressed",
			);
			const filteredGrant = publishTemporaryCatalogRestriction(
				catalog,
				{
					effect: "grant",
					scope: "session",
					toolId: "fixture_secret_write",
					integrationId: "fixture-disabled",
					ruleId: "rule:uce14-filtered-grant",
					deltaId: "delta:uce14:filtered-grant",
				},
				(input) => runtime.publish(input),
			);
			assert.equal(filteredGrant.visible, false, "a grant cannot make a filtered entry visible");
			assert.equal(filteredGrant.structural?.allowed, false);
			assert.equal(
				catalog.entries.some((entry) => entry.toolId === "fixture_secret_write"),
				false,
			);

			const hiddenPrompts: string[] = [];
			const hiddenCtx = {
				hasUI: true,
				ui: {
					select: async (title: string) => {
						hiddenPrompts.push(title);
						return "Allow for session";
					},
				},
			} as never;
			const hiddenPolicy = createPolicySession({
				actor: "parent",
				policyVersion: 1,
				registry,
				getStructuralCatalog: () => catalog,
			});
			hiddenPolicy.reconstruct({
				cwd,
				sessionManager: {
					getSessionId: () => "session:uce14-hidden",
					getSessionFile: () => path.join(agentDir, "hidden.jsonl"),
					getBranch: () => [],
				},
			} as never);
			const hiddenDirect = await hiddenPolicy.evaluateToolCall(
				{ toolName: "fixture_secret_write", toolCallId: "call:hidden-direct", input: {} },
				hiddenCtx,
			);
			const hiddenNested = await hiddenPolicy.evaluateToolCall(
				{
					toolName: "fixture_secret_write",
					toolCallId: "call:hidden-nested",
					parentToolCallId: "call:hidden-codemode",
					input: {},
				},
				hiddenCtx,
			);
			for (const blocked of [hiddenDirect, hiddenNested]) {
				assert.equal(blocked?.block, true);
				assert.match(blocked?.reason ?? "", /integration-unavailable|integration-disabled/);
			}
			assert.equal(hiddenPrompts.length, 0, "structural filtering denies before any approval prompt");
			assert.deepEqual(
				{
					serialized: catalog.serialized,
					sha256: catalog.sha256,
					version: catalog.structureVersion,
					entries: catalog.entries.map((entry) => [entry.integrationId, entry.toolId, entry.capabilityIds]),
				},
				before,
				"temporary grants and structural denials never rewrite catalog schemas or order",
			);
			assert.equal(resolveStructuralRequest(catalog, { toolId: "fixture_secret_write" }).known, true);
			assert.equal(
				resolveStructuralRequest(catalog, { toolId: "fixture_secret_write", integrationId: "fixture-disabled" }).allowed,
				false,
			);
		});
	} finally {
		await rm(cwd, { recursive: true, force: true });
	}
});

test("UCE-14 a real availability change increments structure version once and records parent/worker rebuilds with shared nested resolution", async () => {
	const cwd = await mkdtemp(path.join(tmpdir(), "uce14-change-"));
	const agentDir = path.join(cwd, "agent");
	await mkdir(agentDir, { recursive: true });
	try {
		const registry = fixtureRegistry();
		const input = baseCatalogInput(registry);
		const parentCatalog = createStructuralCatalog({ ...input, structureVersion: 1 });
		const workerInput: StructuralCatalogInput = {
			...input,
			actor: "worker",
			role: "coder",
			roleOperationCeiling: "sensitive",
			availableTools: ["read", "bash", "fixture_read"],
			observedTools: ["read", "bash", "fixture_read"],
		};
		const workerCatalog = createStructuralCatalog({ ...workerInput, structureVersion: 1 });
		assert.equal(parentCatalog.structureVersion, 1);
		assert.equal(workerCatalog.structureVersion, 1);

		const same = refreshStructuralCatalog(parentCatalog, input);
		assert.equal(same.changed, false);
		assert.equal(same.structureVersion, 1);
		assert.equal(same.rebuildReason, undefined);

		const parentHost = createFakeHost({ sessionId: "uce14-parent-context" });
		const parentRuntime = registerContextDeltaRuntime(parentHost.pi, {
			actor: "parent",
			contextId: "uce14-parent-context",
			idSeed: "uce14-fixed-seed",
			now: () => FIXED_AT,
		});
		const workerHost = createFakeHost({ sessionId: "uce14-worker-context" });
		const workerRuntime = registerContextDeltaRuntime(workerHost.pi, {
			actor: "worker",
			contextId: "uce14-worker-context",
			idSeed: "uce14-fixed-seed",
			now: () => FIXED_AT,
		});
		parentRuntime.build({ prefix: "PARENT PREFIX", structureVersion: parentCatalog.structureVersion });
		workerRuntime.build({ prefix: "WORKER PREFIX", structureVersion: workerCatalog.structureVersion });

		const enabledParent = baseCatalogInput(registry, {
			availableIntegrations: ["local", "fixture", "fixture-disabled"],
			availableTools: [...(input.availableTools ?? []), "fixture_secret_write"],
			observedTools: [...(input.observedTools ?? []), "fixture_secret_write"],
		});
		const parentRefresh = refreshStructuralCatalog(parentCatalog, enabledParent);
		const workerRefresh = refreshStructuralCatalog(workerCatalog, {
			...enabledParent,
			availableTools: ["read", "bash", "fixture_read", "fixture_secret_write"],
			observedTools: ["read", "bash", "fixture_read", "fixture_secret_write"],
		});
		for (const refresh of [parentRefresh, workerRefresh]) {
			assert.equal(refresh.changed, true, "isolated availability change is structural");
			assert.equal(refresh.structureVersion, 2);
			assert.equal(refresh.previousStructureVersion, 1);
			assert.equal(refresh.rebuildReason, "catalog-structure-version-change");
			assert.equal(
				refresh.catalog.entries.some((entry) => entry.toolId === "fixture_secret_write"),
				true,
			);
		}
		assert.equal(
			refreshStructuralCatalog(parentRefresh.catalog, enabledParent).changed,
			false,
			"replaying the same availability change does not bump the version again",
		);
		const parentRebuild = recordStructuralCatalogRebuild(parentRuntime, parentRefresh, "fixture integration enabled");
		const workerRebuild = recordStructuralCatalogRebuild(workerRuntime, workerRefresh, "fixture integration enabled");
		for (const record of [parentRebuild, workerRebuild]) {
			assert.ok(record);
			assert.equal(record.reason, "catalog-structure-version-change");
			assert.equal(record.structureVersionBefore, 1);
			assert.equal(record.structureVersionAfter, 2);
			assert.equal(record.prefixBeforeSha256, record.prefixAfterSha256, "structural rebuild records without rewriting the prefix");
		}
		assert.equal(parentRuntime.getState().structureVersion, 2);
		assert.equal(workerRuntime.getState().structureVersion, 2);
		assert.equal(parentRuntime.getState().rebuilds.length, 1);
		assert.equal(workerRuntime.getState().rebuilds.length, 1);
		assert.equal(
			recordStructuralCatalogRebuild(parentRuntime, parentRefresh),
			null,
			"duplicate structural rebuild for the same version is not recorded twice",
		);

		await withEnv({ PI_CODING_AGENT_DIR: agentDir }, async () => {
			let current = parentCatalog;
			const policy = createPolicySession({
				actor: "parent",
				policyVersion: 1,
				registry,
				getStructuralCatalog: () => current,
			});
			policy.reconstruct({
				cwd,
				sessionManager: {
					getSessionId: () => "session:uce14-change",
					getSessionFile: () => path.join(agentDir, "change.jsonl"),
					getBranch: () => [],
				},
			} as never);
			const blockedBefore = await policy.evaluateToolCall(
				{ toolName: "fixture_secret_write", toolCallId: "call:before", input: {} },
				{ hasUI: false, ui: {} } as never,
			);
			assert.equal(blockedBefore?.block, true);
			assert.match(blockedBefore?.reason ?? "", /integration-unavailable|integration-disabled/);
			current = parentRefresh.catalog;
			let approvals = 0;
			const approvalCtx = {
				hasUI: true,
				ui: {
					select: async () => {
						approvals += 1;
						return "Deny";
					},
				},
			} as never;
			const directAfter = await policy.evaluateToolCall(
				{ toolName: "fixture_secret_write", toolCallId: "call:after", input: {} },
				approvalCtx,
			);
			const nestedAfter = await policy.evaluateToolCall(
				{
					toolName: "fixture_secret_write",
					toolCallId: "call:after-nested",
					parentToolCallId: "call:after-codemode",
					input: {},
				},
				approvalCtx,
			);
			for (const result of [directAfter, nestedAfter]) {
				assert.equal(result?.block, true);
				assert.match(result?.reason ?? "", /approval-denied|approval-required/);
				assert.doesNotMatch(result?.reason ?? "", /integration-unavailable|catalog:integration/);
			}
			assert.equal(approvals, 2, "after structural enablement, direct and nested calls use the same central approval contract");
		});

		await withEnv({ PI_CODING_AGENT_DIR: agentDir }, async () => {
			const launch: WorkerLaunchRecord = {
				parentSessionId: "session:uce14-parent",
				workerId: "worker:uce14",
				runId: "run:uce14",
				taskId: "task:uce14",
				repoId: resolveRepoPolicyContext(cwd).id,
				repoPolicyFile: resolveRepoPolicyContext(cwd).filePath,
				role: "coder",
				mode: "implement",
				tools: ["read", "bash"],
				integrations: ["local"],
				capabilityCeiling: [],
				policyVersion: 1,
			};
			const host = createFakeHost({
				sessionId: launch.runId,
				sessionFile: path.join(agentDir, "worker.jsonl"),
				cwd,
				hasUI: true,
				trusted: true,
				mode: "rpc",
			});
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
			const blocked = await productToolHook(host, {
				toolName: "write",
				toolCallId: "call:worker-hidden",
				input: { path: "hidden.txt", content: "x" },
			});
			assert.equal((blocked as { block?: boolean } | undefined)?.block, true);
			assert.match(
				(blocked as { reason?: string } | undefined)?.reason ?? "",
				/worker-loadout-denied|actor-loadout|structural catalog/i,
			);
		});
	} finally {
		await rm(cwd, { recursive: true, force: true });
	}
});

async function productToolHook(host: FakeHost, payload: Record<string, unknown>): Promise<unknown> {
	const event = { type: "tool_call", ...payload };
	let result: unknown;
	for (const handler of host.handlers.get("tool_call") ?? []) {
		const value = await handler(event, host.ctx);
		if (value !== undefined) result = value;
		if (value !== null && typeof value === "object" && (value as { block?: unknown }).block === true) return value;
	}
	return result;
}

test("UCE-14 parent integration initializes a deterministic catalog without blocking ordinary real Pi tools", async () => {
	const cwd = await mkdtemp(path.join(tmpdir(), "uce14-parent-integration-"));
	const agentDir = path.join(cwd, "agent");
	await mkdir(agentDir, { recursive: true });
	try {
		await withEnv({ PI_CODING_AGENT_DIR: agentDir }, async () => {
			const host = createFakeHost({ sessionId: "uce14-parent-integration", cwd, hasUI: true, trusted: true });
			const piTools = ["read", "bash", "edit", "write", "grep", "find", "ls"].map((name) => ({
				name,
				description: `Pi ${name} tool`,
				parameters: { type: "object", properties: { path: { type: "string" } } },
			}));
			const prompts: string[] = [];
			host.ctx.ui.select = async (title: string) => {
				prompts.push(title);
				return "Deny";
			};
			Object.assign(host.pi, {
				getAllTools: () => piTools,
				getActiveTools: () => piTools.map((tool) => tool.name),
				getMcpServers: () => [],
				getFlag: () => undefined,
				getThinkingLevel: () => "medium",
				registerMessageRenderer: () => undefined,
				registerEntryRenderer: () => undefined,
			});
			orchestratorExtension(host.pi, { role: "parent" });
			await host.fire("session_start", { reason: "startup" });
			for (const [toolName, input] of [
				["read", { path: "README.md" }],
				["edit", { path: "README.md", oldText: "a", newText: "b" }],
				["write", { path: "new.txt", content: "x" }],
				["bash", { command: "git status --porcelain" }],
			] as const) {
				assert.equal(
					await productToolHook(host, { toolName, toolCallId: `call:${toolName}`, input }),
					undefined,
					`ordinary Pi tool ${toolName} remains callable`,
				);
			}
			assert.equal(prompts.length, 0, "ordinary Pi tools need no capability prompt");

			const disabledJira = await productToolHook(host, {
				toolName: "jira_add_comment",
				toolCallId: "call:disabled-jira",
				input: { issueKey: "FIX-1", body: "fixture" },
			});
			assert.equal((disabledJira as { block?: boolean } | undefined)?.block, true);
			assert.match(
				(disabledJira as { reason?: string } | undefined)?.reason ?? "",
				/integration-unavailable|integration-disabled/,
			);
			assert.equal(prompts.length, 0, "a structurally disabled integration denies before prompting");
		});
	} finally {
		await rm(cwd, { recursive: true, force: true });
	}
});

test("UCE-14 fixed-clock/seed canonical tool-order output is stable after replacing volatile IDs with stable labels", () => {
	const registry = fixtureRegistry();
	const input = baseCatalogInput(registry);
	const first = createStructuralCatalog({
		...input,
		observedTools: ["write", "fixture_write", "bash", "read"],
	});
	const second = createStructuralCatalog({
		...input,
		observedTools: ["read", "bash", "fixture_write", "write"],
	});
	assert.equal(first.serialized, second.serialized);
	assert.deepEqual(
		first.entries.map((entry) => entry.toolId),
		["fixture_read", "fixture_write", "bash", "edit", "read", "write"],
	);

	const capture = (contextId: string, sessionId: string, runId: string): string => {
		const host = createFakeHost({ sessionId });
		const runtime = registerContextDeltaRuntime(host.pi, {
			contextId,
			actor: "parent",
			idSeed: "uce14-fixed-seed",
			now: () => FIXED_AT,
		});
		runtime.build({ prefix: "FIXED PREFIX", structureVersion: first.structureVersion });
		const delta = runtime.publish({
			kind: "catalog-restriction",
			deltaId: `catalog-restriction:${runId}:fixture_read:deny`,
			payload: {
				state: "temporary-deny",
				toolId: "fixture_read",
				runId,
				workerId: `worker:${sessionId}`,
				sentinel: SENTINEL,
			},
		});
		assert.ok(delta);
		runtime.flush();
		const messages = host.messages
			.filter((entry) => entry.message.customType === CONTEXT_DELTA_MESSAGE_TYPE)
			.map((entry) => entry.message.content)
			.join("\n");
		assert.equal(messages.includes(SENTINEL), false, "catalog restriction delta stays secret-free");
		return runtime.serialize({
			labels: {
				[contextId]: "context:<stable>",
				[sessionId]: "session:<stable>",
				[runId]: "run:<stable>",
				[`worker:${sessionId}`]: "worker:<stable>",
				[delta.deltaId]: "delta:<stable>",
			},
		});
	};
	const runA = capture("volatile-context-alpha", "volatile-session-alpha", "volatile-run-alpha");
	const runB = capture("volatile-context-beta", "volatile-session-beta", "volatile-run-beta");
	assert.equal(runA, runB, "fixed clock/seed canonical output matches after volatile ID labeling");
	assert.match(runA, /context:<stable>/);
	assert.match(runA, /run:<stable>/);
	assert.match(runA, /delta:<stable>/);
	assert.doesNotMatch(runA, /volatile-|ctxdl_/);
});

function readDeltaIds(host: FakeHost): string[] {
	return host.messages
		.filter((entry) => entry.message.customType === CONTEXT_DELTA_MESSAGE_TYPE)
		.map((entry) => {
			const details = entry.message.details as { delta?: ContextDelta } | undefined;
			return details?.delta?.deltaId ?? "";
		});
}

test("UCE-14 public builder is exported through the documented events boundary and fixed catalog snapshot version tracks structure", () => {
	const registry = fixtureRegistry();
	const catalog = parentCatalog(registry);
	const snapshot: CapabilityCatalogSnapshot = structuralCatalogSnapshot(catalog);
	assert.equal(snapshot.catalogVersion, catalog.structureVersion);
	assert.equal(snapshot.tools.some((tool) => tool.id === "fixture_secret_write"), false);
	const host = createFakeHost({ sessionId: "uce14-boundary" });
	const runtime = registerContextDeltaRuntime(host.pi, { contextId: "uce14-boundary", now: () => FIXED_AT });
	runtime.build({ prefix: "PREFIX", structureVersion: catalog.structureVersion });
	const result = publishTemporaryCatalogRestriction(
		catalog,
		{ effect: "grant", scope: "session", toolId: "fixture_read", deltaId: "delta:uce14:grant" },
		(input) => runtime.publish(input),
	);
	assert.equal(result.published, true);
	runtime.flush();
	assert.deepEqual(readDeltaIds(host), ["delta:uce14:grant"]);
});

test("PR8 R12 late session_start tool registration is present before the first model start", async () => {
	const host = createFakeHost({ sessionId: "pr8-r12-manifest", cwd: process.cwd(), hasUI: true, trusted: true });
	Object.assign(host.pi, {
		getAllTools: () => [...host.tools.values()].map((tool) => ({ name: tool.name, description: tool.description ?? "", parameters: tool.parameters })),
		getActiveTools: () => [...host.tools.keys()],
		setActiveTools: () => undefined,
		getMcpServers: () => [],
		getFlag: () => undefined,
		getThinkingLevel: () => "medium",
		registerMessageRenderer: () => undefined,
		registerEntryRenderer: () => undefined,
	});
	orchestratorExtension(host.pi, { role: "parent" });
	webSearchExtension(host.pi);
	await host.fire("session_start", {});
	const selected = { selectedTools: [...host.tools.keys()], hiddenTools: [] };
	await host.fire("before_agent_start", {
		type: "before_agent_start",
		messageType: "user",
		prompt: "hello",
		systemPrompt: "",
		systemPromptOptions: selected,
	});
	assert.ok(host.tools.has("web_search"), "web_search registered by the later extension");
	assert.ok(host.tools.has("web_fetch"), "web_fetch registered by the later extension");
	assert.equal(selected.selectedTools.includes("web_search"), true);
	assert.equal(selected.selectedTools.includes("web_fetch"), true);
});

test("PR8 R13 structurally unavailable tools are hidden from the model-facing catalog", async () => {
	const disabledTool = "mcp__playwright__browser_click";
	const all = [
		{ name: "read", description: "read", parameters: { type: "object", properties: {} } },
		{ name: "bash", description: "bash", parameters: { type: "object", properties: {} } },
		{ name: disabledTool, description: "disabled playwright click", parameters: { type: "object", properties: {} } },
	];
	const host = createFakeHost({ sessionId: "pr8-r13-filter", cwd: process.cwd(), hasUI: true, trusted: true });
	Object.assign(host.pi, {
		getAllTools: () => all,
		getActiveTools: () => all.map((tool) => tool.name),
		setActiveTools: () => undefined,
		getMcpServers: () => [{ name: "playwright", config: { enabled: false } }],
		getFlag: () => undefined,
		getThinkingLevel: () => "medium",
		registerMessageRenderer: () => undefined,
		registerEntryRenderer: () => undefined,
	});
	host.ctx.ui.notify = () => undefined;
	orchestratorExtension(host.pi, { role: "parent" });
	await host.fire("session_start", {});
	const selected = { selectedTools: all.map((tool) => tool.name), hiddenTools: [] };
	await host.fire("before_agent_start", {
		type: "before_agent_start",
		messageType: "user",
		prompt: "hello",
		systemPrompt: "",
		systemPromptOptions: selected,
	});
	assert.equal(selected.selectedTools.includes(disabledTool), false, "disabled integration tool is absent from model tools");
	assert.equal(selected.selectedTools.includes("read"), true);
	assert.equal(selected.selectedTools.includes("bash"), true);
	const runtimeBlocked = await productToolHook(host, { toolName: disabledTool, toolCallId: "call:pr8-r13", input: {} });
	assert.equal((runtimeBlocked as { block?: boolean } | undefined)?.block, true);
	assert.match((runtimeBlocked as { reason?: string } | undefined)?.reason ?? "", /integration-unavailable|integration-disabled/);
});
