// SUB-07 / R5: one immutable per-launch authorization decision drives both the
// launch record and the worker brief, while the child independently enforces
// the trusted launch record it receives over the launch environment.

import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { test } from "node:test";

import {
	createCapabilityRegistry,
	resolveRepoPolicyContext,
	type CapabilityRegistry,
} from "../../../orchestrator/events.ts";
import { createSubagentExtension, type RunRecord, type SubagentTestHooks } from "../../index.ts";
import type { PlanRecord } from "../../plan.ts";
import { classifyWorkerFailure } from "../../recovery.ts";
import {
	WORKER_AUTHORIZATION_PREFIX,
	WORKER_LAUNCH_ENV,
	bindRequestToLaunch,
	buildWorkerBriefFromDecision,
	buildWorkerLaunchRecordFromDecision,
	createExactWorkerGrant,
	resolveWorkerLaunchDecision,
	validateExactWorkerGrant,
	validateWorkerAuthorizationRequest,
	workerPolicyFingerprint,
	workerRepoId,
	type WorkerAuthorizationRequest,
	type WorkerLaunchDecisionInput,
	type WorkerLaunchRecord,
} from "../../worker-authorization.ts";
import { sanitizeCapabilities } from "../../worker-options.ts";
import { createFakeHost, type FakeHost } from "../fake-pi.ts";
import { withEnv, waitFor, withTempAgentDir } from "../helpers.ts";
import { SESSION_ID, createHarness, withHarness, type Harness } from "../support/lifecycle-harness.ts";

const SENTINEL = "SUB07-WORKER-AUTHORIZATION-SECRET";

function decisionInput(overrides: Partial<WorkerLaunchDecisionInput> = {}): WorkerLaunchDecisionInput {
	return {
		parentSessionId: "session:sub07-parent",
		workerId: "worker:sub07",
		runId: "run:sub07",
		taskId: "task:sub07",
		repoId: "repo:policy",
		briefRepoId: "repo:brief",
		requestedTools: ["read", "bash"],
		capabilityCeiling: [],
		briefInputs: {
			task: "Complete the bounded SUB-07 fixture.",
			artifactScope: ["."],
			eligibleSkills: [],
			inputs: {},
			completionCriteria: ["The fixture is complete."],
			verificationCriteria: ["Run the focused fixture check."],
			handoff: { mode: "standalone" },
		},
		...overrides,
	};
}

function authRequest(
	launch: WorkerLaunchRecord,
	overrides: Partial<WorkerAuthorizationRequest> = {},
): WorkerAuthorizationRequest {
	const toolId = overrides.toolId ?? "bash";
	const integrationId = overrides.integrationId ?? "local";
	return {
		operation: "shell:git:push",
		toolId,
		integrationId,
		approvalScopeKey: "approval:sub07",
		grantScopeKey: "grant:sub07",
		invocationScopeKey: "invocation:sub07",
		policyFingerprint: launch.policyFingerprint ?? workerPolicyFingerprint(launch),
		policyVersion: launch.policyVersion ?? 1,
		context: {
			runId: launch.runId,
			taskId: launch.taskId,
			repoId: launch.repoId,
			parentSessionId: launch.parentSessionId,
			workerId: launch.workerId,
			role: launch.role,
			mode: launch.mode,
			actor: "worker",
			toolId,
			integrationId,
		},
		capabilities: ["git:push"],
		...overrides,
	};
}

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

async function createWorkerHost(
	cwd: string,
	launch: WorkerLaunchRecord,
	select: (title: string, options: string[]) => Promise<string | undefined> | string | undefined,
): Promise<FakeHost> {
	const host = createFakeHost({
		sessionId: launch.runId,
		sessionFile: path.join(cwd, `worker-${launch.runId}.jsonl`),
		cwd,
		hasUI: true,
		trusted: true,
		mode: "rpc",
	});
	let approvalSelectCalls = 0;
	host.ctx.ui.select = async (title: string, options: string[]) => {
		if (title.startsWith(WORKER_AUTHORIZATION_PREFIX)) approvalSelectCalls += 1;
		return await select(title, options);
	};
	(host as FakeHost & { approvalSelectCalls: () => number }).approvalSelectCalls = () => approvalSelectCalls;
	await withEnv(
		{
			PI_SUBAGENT_CHILD: "1",
			PI_SUBAGENT_RPC: "1",
			PI_SUBAGENT_ROLE: launch.role,
			PI_SUBAGENT_CAPABILITIES: undefined,
			PI_SUBAGENT_MAX_TURNS: undefined,
			[WORKER_LAUNCH_ENV]: JSON.stringify(launch),
		},
		async () => {
			Object.assign(host.pi, {
				getFlag: () => undefined,
				getActiveTools: () => [...launch.tools],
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

test("R5 decision is immutable and drives matching default, restricted and explicit artifacts", () => {
	const defaultDecision = resolveWorkerLaunchDecision(decisionInput());
	assert.equal(Object.isFrozen(defaultDecision), true);
	assert.equal(Object.isFrozen(defaultDecision.permissions), true);
	assert.equal(Object.isFrozen(defaultDecision.permissions.tools), true);
	assert.equal(Object.isFrozen(defaultDecision.permissions.integrations), true);
	assert.equal(Object.isFrozen(defaultDecision.grant), true);
	assert.equal(Object.isFrozen(defaultDecision.briefInputs), true);

	const defaultLaunch = buildWorkerLaunchRecordFromDecision(defaultDecision);
	const defaultBrief = buildWorkerBriefFromDecision(defaultDecision);
	assert.equal(defaultDecision.role, "coder");
	assert.equal(defaultLaunch.role, defaultDecision.role);
	assert.equal(defaultBrief.roleId, defaultDecision.role);
	assert.equal(defaultBrief.roleOperationCeiling, "sensitive");
	assert.equal(defaultLaunch.mode, defaultDecision.mode);
	assert.equal(defaultBrief.mode, defaultDecision.mode);
	assert.deepEqual(defaultLaunch.tools, [...defaultDecision.permissions.tools].sort());
	assert.deepEqual(defaultBrief.grantedTools, [...defaultDecision.permissions.tools]);
	assert.deepEqual(defaultLaunch.integrations, [...defaultDecision.permissions.integrations].sort());
	assert.deepEqual(defaultBrief.grantedIntegrations, [...defaultDecision.permissions.integrations].sort());
	assert.equal(defaultLaunch.policyFingerprint, defaultDecision.policyFingerprint);
	assert.equal(
		defaultLaunch.policyFingerprint,
		workerPolicyFingerprint({
			repoId: defaultLaunch.repoId,
			role: defaultLaunch.role,
			mode: defaultLaunch.mode,
			tools: defaultLaunch.tools,
			integrations: defaultLaunch.integrations,
			capabilityCeiling: defaultLaunch.capabilityCeiling,
			policyVersion: defaultLaunch.policyVersion,
		}),
	);

	const restrictedDecision = resolveWorkerLaunchDecision(
		decisionInput({
			role: "explore",
			requestedTools: ["read", "write", "edit", "bash", "grep"],
		}),
	);
	const restrictedLaunch = buildWorkerLaunchRecordFromDecision(restrictedDecision);
	const restrictedBrief = buildWorkerBriefFromDecision(restrictedDecision);
	assert.deepEqual(restrictedDecision.permissions.tools, ["read", "bash", "grep"]);
	assert.equal(restrictedDecision.role, "explore");
	assert.equal(restrictedDecision.permissions.roleOperationCeiling, "read-only");
	assert.equal(restrictedBrief.roleId, restrictedLaunch.role);
	assert.equal(restrictedBrief.roleOperationCeiling, restrictedDecision.permissions.roleOperationCeiling);
	assert.deepEqual(restrictedBrief.grantedTools, restrictedDecision.permissions.tools);
	assert.deepEqual(restrictedLaunch.tools, [...restrictedDecision.permissions.tools].sort());
	assert.equal(restrictedBrief.mode, restrictedLaunch.mode);

	// A disallowed request cannot become permitted through either artifact.
	const disallowed = validateWorkerAuthorizationRequest(
		authRequest(restrictedLaunch, { toolId: "write", integrationId: "local", capabilities: [] }),
		restrictedLaunch,
	);
	assert.equal(disallowed.ok, false);
	assert.match(disallowed.reason ?? "", /exceeds the launch loadout/i);

	const registry: CapabilityRegistry = createCapabilityRegistry();
	registry.registerIntegration({
		id: "fixture",
		defaultClass: "unknown",
		tools: ["fixture_write"],
		activation: "Enable the fixture integration.",
	});
	registry.registerTool({
		id: "fixture_write",
		integrationId: "fixture",
		defaultClass: "sensitive",
		activation: "Approve the fixture write.",
	});
	const explicitDecision = resolveWorkerLaunchDecision(
		decisionInput({
			role: "coder",
			requestedTools: ["read", "bash", "fixture_write"],
			capabilityCeiling: ["git:push"],
			capabilityRegistry: registry,
			briefInputs: {
				...decisionInput().briefInputs,
				task: `Explicit task password: ${SENTINEL}`,
				inputs: {
					callback: `https://fixture.invalid/cb?access=${SENTINEL}`,
					session: { cookie: SENTINEL },
				},
			},
		}),
	);
	const explicitLaunch = buildWorkerLaunchRecordFromDecision(explicitDecision);
	const explicitBrief = buildWorkerBriefFromDecision(explicitDecision);
	const explicitAgain = resolveWorkerLaunchDecision(
		decisionInput({
			role: "coder",
			requestedTools: ["read", "bash", "fixture_write"],
			capabilityCeiling: ["git:push"],
			capabilityRegistry: registry,
		}),
	);
	assert.equal(explicitLaunch.role, explicitBrief.roleId);
	assert.equal(explicitBrief.roleOperationCeiling, "sensitive");
	assert.deepEqual(explicitBrief.grantedTools, explicitDecision.permissions.tools);
	assert.deepEqual(explicitLaunch.tools, [...explicitDecision.permissions.tools].sort());
	assert.deepEqual(explicitBrief.grantedIntegrations, explicitDecision.permissions.integrations);
	assert.deepEqual(explicitLaunch.integrations, [...explicitDecision.permissions.integrations].sort());
	assert.ok(explicitDecision.permissions.integrations.includes("git"));
	assert.ok(explicitDecision.permissions.integrations.includes("fixture"));
	assert.ok(explicitDecision.permissions.integrations.includes("local"));
	assert.deepEqual(explicitBrief.grantedCapabilities, []);
	assert.deepEqual(explicitBrief.capabilityCeiling, ["git:push"]);
	assert.deepEqual(explicitLaunch.capabilityCeiling, ["git:push"]);
	assert.equal(explicitBrief.authorizationCeiling.policyVersion, explicitLaunch.policyVersion);
	assert.equal(explicitDecision.policyFingerprint, explicitAgain.policyFingerprint);
	assert.notEqual(explicitDecision.grant.grantId, explicitAgain.grant.grantId, "each launch decision gets a fresh grant ID");
	const briefText = JSON.stringify(explicitBrief);
	assert.equal(briefText.includes(SENTINEL), false, "sensitive brief inputs stayed redacted");
	assert.equal(JSON.stringify(explicitLaunch).includes(SENTINEL), false);
});

test("SEC-04 decision snapshots and freezes nested values even through frozen wrappers", () => {
	const nestedObject = { values: ["original"] };
	const nestedArray = [{ flag: true }];
	const frozenWrapper = Object.freeze({
		nested: nestedObject,
		list: Object.freeze(nestedArray),
	});
	const decision = resolveWorkerLaunchDecision(
		decisionInput({
			briefInputs: {
				...decisionInput().briefInputs,
				inputs: Object.freeze({ wrapper: frozenWrapper, direct: nestedObject }),
			},
		}),
	);

	const wrapper = decision.briefInputs.inputs.wrapper as {
		nested: { values: string[] };
		list: { flag: boolean }[];
	};
	const direct = decision.briefInputs.inputs.direct as { values: string[] };
	assert.equal(Object.isFrozen(decision.briefInputs.inputs), true);
	assert.equal(Object.isFrozen(wrapper), true);
	assert.equal(Object.isFrozen(wrapper.nested), true);
	assert.equal(Object.isFrozen(wrapper.nested.values), true);
	assert.equal(Object.isFrozen(wrapper.list), true);
	assert.equal(Object.isFrozen(wrapper.list[0]), true);
	assert.equal(Object.isFrozen(direct), true);
	assert.equal(Object.isFrozen(direct.values), true);
	assert.equal(Object.isFrozen(frozenWrapper), true, "caller's frozen wrapper is untouched");
	assert.equal(Object.isFrozen(nestedObject), false, "caller's nested object is not mutated");
	assert.equal(Object.isFrozen(nestedObject.values), false, "caller's nested array is not mutated");
	assert.notEqual(wrapper.nested, nestedObject, "frozen wrappers are snapshotted, not shared");
	assert.notEqual(wrapper.list, frozenWrapper.list, "frozen arrays are snapshotted, not shared");

	nestedObject.values.push("caller mutation");
	nestedArray[0]!.flag = false;
	assert.deepEqual(wrapper.nested.values, ["original"], "caller mutation cannot change the frozen decision snapshot");
	assert.equal(wrapper.list[0]!.flag, true, "frozen array descendants stay isolated from caller mutation");
	assert.deepEqual(direct.values, ["original"], "nested caller object is snapshotted");
	assert.throws(() => {
		wrapper.nested.values.push("decision mutation");
	}, TypeError);
	assert.throws(() => {
		wrapper.list[0]!.flag = false;
	}, TypeError);
});

test("R5 stale, mismatched and broadened grants remain rejected", () => {
	const freshDecision = resolveWorkerLaunchDecision(
		decisionInput({
			requestedTools: ["bash"],
			capabilityCeiling: ["git:push"],
			policyVersion: 2,
		}),
	);
	const launch = buildWorkerLaunchRecordFromDecision(freshDecision);
	const request = authRequest(launch, {
		integrationId: "git",
		capabilities: ["git:push"],
	});
	const valid = validateWorkerAuthorizationRequest(request, launch);
	assert.equal(valid.ok, true);
	const exactGrant = createExactWorkerGrant(request, launch, ["git:push"], "session");
	assert.equal(validateExactWorkerGrant(exactGrant, request, launch, ["git:push"], "session").ok, true);

	const stale = validateWorkerAuthorizationRequest(
		authRequest(launch, { integrationId: "git", policyVersion: 1 }),
		launch,
	);
	assert.equal(stale.ok, false);
	assert.match(stale.reason ?? "", /stale worker policy version/i);

	const wrongFingerprint = validateWorkerAuthorizationRequest(
		authRequest(launch, { integrationId: "git", policyFingerprint: "policy:not-the-decision" }),
		launch,
	);
	assert.equal(wrongFingerprint.ok, false);
	assert.match(wrongFingerprint.reason ?? "", /policy fingerprint mismatch/i);

	const broadenedRequest = authRequest(launch, {
		integrationId: "git",
		capabilities: ["git:push", "system:sudo"],
	});
	const broadened = validateWorkerAuthorizationRequest(broadenedRequest, launch);
	assert.equal(broadened.ok, false);
	assert.match(broadened.reason ?? "", /exceeds|exactly match|ceiling/i);

	const staleGrant = { ...exactGrant, policyVersion: 1 };
	assert.equal(validateExactWorkerGrant(staleGrant, request, launch, ["git:push"], "session").ok, false);
	const broadGrant = { ...exactGrant, capabilities: ["git:push", "system:sudo"] };
	const rejectedBroadGrant = validateExactWorkerGrant(
		broadGrant,
		request,
		launch,
		["git:push"],
		"session",
	);
	assert.equal(rejectedBroadGrant.ok, false);
	assert.match(rejectedBroadGrant.reason ?? "", /exceed|narrow|capabilities/i);
});

test("R5 child enforces the launch decision independently of the decision builder", async () => {
	const cwd = await mkdtemp(path.join(tmpdir(), "sub07-child-enforcement-"));
	try {
		const repo = resolveRepoPolicyContext(cwd);
		const launchIdentity = {
			repoId: repo.id,
			briefRepoId: repo.id,
			repoPolicyFile: repo.filePath,
		};
		const restrictedLaunch = buildWorkerLaunchRecordFromDecision(
			resolveWorkerLaunchDecision(
				decisionInput({
					...launchIdentity,
					role: "explore",
					requestedTools: ["read", "write", "edit", "bash"],
				}),
			),
		);
		const restrictedWorker = await createWorkerHost(cwd, restrictedLaunch, async () => "Allow once");
		const writeDecision = await fireToolCall(restrictedWorker, {
			toolName: "write",
			toolCallId: "call:sub07-write",
			input: { path: "README.md", content: "no" },
		});
		assert.ok(blocked(writeDecision), "read-only child blocked a tool excluded by the decision");
		assert.match(writeDecision.reason ?? "", /read-only allowlist|Blocked in explore worker/i);

		// Even a tampered/tools-widened launch record cannot bypass the child's
		// independent read-only role enforcement.
		const widenedLaunch: WorkerLaunchRecord = {
			...restrictedLaunch,
			tools: ["read", "write"],
		};
		const widenedWorker = await createWorkerHost(cwd, widenedLaunch, async () => "Allow once");
		const widenedWrite = await fireToolCall(widenedWorker, {
			toolName: "write",
			toolCallId: "call:sub07-write-widened",
			input: { path: "README.md", content: "still no" },
		});
		assert.ok(blocked(widenedWrite), "child role ceiling is independent of builder tool output");
		assert.match(widenedWrite.reason ?? "", /read-only allowlist|Blocked in explore worker/i);

		const noCapabilityLaunch = buildWorkerLaunchRecordFromDecision(
			resolveWorkerLaunchDecision(
				decisionInput({
					...launchIdentity,
					role: "coder",
					requestedTools: ["bash"],
					capabilityCeiling: [],
				}),
			),
		);
		const capabilityWorker = await createWorkerHost(
			cwd,
			{ ...noCapabilityLaunch, livePolicyChannel: false },
			async () => "Allow once",
		);
		const push = await fireToolCall(capabilityWorker, {
			toolName: "bash",
			toolCallId: "call:sub07-push-without-ceiling",
			input: { command: "git push origin main" },
		});
		assert.ok(blocked(push), "child rejected a capability/external operation outside its launch ceiling");
		assert.match(push.reason ?? "", /ceiling|capability|exceeds|git:push/i);
		assert.equal(
			(capabilityWorker as FakeHost & { approvalSelectCalls: () => number }).approvalSelectCalls(),
			0,
			"outside-ceiling request never reached an approval prompt",
		);

		const staleLaunch: WorkerLaunchRecord = {
			parentSessionId: "session:sub07-parent",
			workerId: "worker:sub07-stale",
			runId: "run:sub07-stale",
			taskId: "task:sub07-stale",
			repoId: repo.id,
			repoPolicyFile: repo.filePath,
			role: "coder",
			mode: "implement",
			modeSource: "explicit",
			tools: ["bash"],
			integrations: ["local", "git"],
			capabilityCeiling: ["git:push"],
			policyVersion: 2,
			policyFingerprint: "policy:fresh-decision",
			livePolicyChannel: false,
		};
		const staleWorker = await createWorkerHost(cwd, staleLaunch, async (title) => {
			if (!title.startsWith(WORKER_AUTHORIZATION_PREFIX)) return "Deny";
			const request = JSON.parse(title.slice(WORKER_AUTHORIZATION_PREFIX.length)) as WorkerAuthorizationRequest;
			const grant = createExactWorkerGrant(request, staleLaunch, request.capabilities, "session");
			return JSON.stringify({
				allowed: true,
				duration: "session",
				grant: { ...grant, policyVersion: 1 },
			});
		});
		const stalePush = await fireToolCall(staleWorker, {
			toolName: "bash",
			toolCallId: "call:sub07-stale-grant",
			input: { command: "git push origin main" },
		});
		assert.ok(blocked(stalePush), "child rejected a stale policy grant response");
		assert.match(stalePush.reason ?? "", /approval|grant|policy|denied|stale/i);
		assert.equal(
			(staleWorker as FakeHost & { approvalSelectCalls: () => number }).approvalSelectCalls(),
			1,
			"stale response was rejected at the child authorization gate",
		);
	} finally {
		await rm(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
});

test("R5 capability input is canonicalized, malformed input rejected, and role ceilings clamp capabilities", () => {
	const canonical = resolveWorkerLaunchDecision(
		decisionInput({
			requestedTools: ["read"],
			capabilityCeiling: [" git:push ", "git:push"],
		}),
	);
	assert.deepEqual(canonical.permissions.capabilityCeiling, ["git:push"]);
	assert.ok(canonical.permissions.integrations.includes("git"));
	assert.ok(canonical.permissions.integrations.includes("local"));

	for (const malformed of [
		"git:push",
		["git:push", 42],
		[""],
	]) {
		assert.throws(
			() =>
				resolveWorkerLaunchDecision(
					decisionInput({ capabilityCeiling: malformed as never }),
				),
			/array|string|Unknown capability/i,
		);
	}
	assert.throws(
		() => resolveWorkerLaunchDecision(decisionInput({ capabilityCeiling: ["not:a:capability"] })),
		/Unknown capability/,
	);
	for (const registeredButUnsupported of ["credential-store:read", "external:mutate"]) {
		assert.throws(
			() =>
				resolveWorkerLaunchDecision(
					decisionInput({ capabilityCeiling: [registeredButUnsupported] }),
				),
			/Unknown capability/,
		);
	}

	assert.equal(sanitizeCapabilities(undefined), undefined);
	assert.deepEqual(sanitizeCapabilities([]), []);
	assert.deepEqual(sanitizeCapabilities([" git:push ", "GIT:PUSH", "git:push"]), ["git:push"]);
	assert.throws(() => sanitizeCapabilities("git:push" as never), /array/i);
	assert.throws(() => sanitizeCapabilities([42 as never]), /string/i);
	assert.throws(() => sanitizeCapabilities([""]), /non-empty|string/i);

	const readOnly = resolveWorkerLaunchDecision(
		decisionInput({
			role: "explore",
			requestedTools: ["read", "bash", "write"],
			capabilityCeiling: ["git:push"],
		}),
	);
	assert.equal(readOnly.permissions.roleOperationCeiling, "read-only");
	assert.deepEqual(readOnly.permissions.tools, ["read", "bash"]);
	assert.deepEqual(readOnly.permissions.capabilityCeiling, []);
	assert.deepEqual(readOnly.permissions.integrations, ["local"]);
	const readOnlyLaunch = buildWorkerLaunchRecordFromDecision(readOnly);
	const readOnlyBrief = buildWorkerBriefFromDecision(readOnly);
	assert.deepEqual(readOnlyLaunch.capabilityCeiling, []);
	assert.deepEqual(readOnlyBrief.capabilityCeiling, []);
	assert.equal(readOnlyLaunch.integrations.includes("git"), false);
	assert.equal(readOnlyBrief.grantedIntegrations.includes("git"), false);

	const ordinary = resolveWorkerLaunchDecision(
		decisionInput({
			role: "tester",
			requestedTools: ["read"],
			capabilityCeiling: ["git:push", "system:sudo"],
		}),
	);
	assert.equal(ordinary.permissions.roleOperationCeiling, "ordinary");
	assert.deepEqual(ordinary.permissions.capabilityCeiling, ["git:push", "system:sudo"]);
});

test("R5 persisted integrations cannot enlarge current launch authorization", () => {
	const clean = resolveWorkerLaunchDecision(
		decisionInput({ requestedTools: ["read"], capabilityCeiling: [] }),
	);
	const stale = resolveWorkerLaunchDecision(
		decisionInput({
			requestedTools: ["read"],
			capabilityCeiling: [],
			existingGrantedIntegrations: ["git", "stale:integration", "mcp:stale"],
		}),
	);
	assert.deepEqual(stale.permissions.integrations, ["local"]);
	assert.deepEqual(stale.grant.integrations, ["local"]);
	assert.equal(stale.policyFingerprint, clean.policyFingerprint);
	assert.equal(stale.catalog.integrations.some((entry) => entry.id === "stale:integration"), false);
	assert.equal(stale.catalog.integrations.some((entry) => entry.id === "mcp:stale"), false);
	const staleLaunch = buildWorkerLaunchRecordFromDecision(stale);
	const staleBrief = buildWorkerBriefFromDecision(stale);
	assert.equal(JSON.stringify(staleLaunch).includes("stale:integration"), false);
	assert.equal(JSON.stringify(staleBrief).includes("mcp:stale"), false);
});

test("R5 unknown tools and MCP ids are excluded without invented approval copy while registered tools remain", () => {
	const registry: CapabilityRegistry = createCapabilityRegistry();
	registry.registerIntegration({
		id: "fixture",
		defaultClass: "unknown",
		tools: ["fixture_write", "mcp__fixture__mutate"],
		activation: "Enable the fixture integration.",
	});
	registry.registerTool({
		id: "fixture_write",
		integrationId: "fixture",
		defaultClass: "sensitive",
		activation: "Approve the exact fixture write.",
	});
	registry.registerTool({
		id: "mcp__fixture__mutate",
		integrationId: "fixture",
		defaultClass: "unknown",
		activation: "Approve the exact fixture MCP mutation.",
	});
	const decision = resolveWorkerLaunchDecision(
		decisionInput({
			requestedTools: [
				"read",
				"fixture_write",
				"mcp__fixture__mutate",
				"unregistered_tool",
				"mcp__evil__mutate",
			],
			capabilityRegistry: registry,
		}),
	);
	assert.deepEqual(decision.permissions.tools, ["read", "fixture_write", "mcp__fixture__mutate"]);
	assert.deepEqual(decision.permissions.integrations, ["fixture", "local"]);
	assert.deepEqual(decision.grant.tools, ["read", "fixture_write", "mcp__fixture__mutate"]);
	assert.deepEqual(decision.grant.integrations, ["fixture", "local"]);
	const catalogToolIds = decision.catalog.tools.map((entry) => entry.id);
	const catalogIntegrationIds = decision.catalog.integrations.map((entry) => entry.id);
	assert.ok(catalogToolIds.includes("fixture_write"));
	assert.ok(catalogToolIds.includes("mcp__fixture__mutate"));
	assert.equal(catalogToolIds.includes("unregistered_tool"), false);
	assert.equal(catalogToolIds.includes("mcp__evil__mutate"), false);
	assert.equal(catalogIntegrationIds.includes("fixture"), true);
	assert.equal(catalogIntegrationIds.includes("mcp:evil"), false);
	assert.equal(
		decision.catalog.tools.some((entry) => /unregistered_tool|mcp__evil/.test(entry.activation)),
		false,
	);
	assert.equal(
		decision.catalog.tools.find((entry) => entry.id === "fixture_write")?.activation,
		"Approve the exact fixture write.",
	);
	const launch = buildWorkerLaunchRecordFromDecision(decision);
	const brief = buildWorkerBriefFromDecision(decision);
	assert.deepEqual(launch.tools, ["fixture_write", "mcp__fixture__mutate", "read"]);
	assert.equal(JSON.stringify(brief).includes("unregistered_tool"), false);
	assert.equal(JSON.stringify(brief).includes("mcp__evil"), false);
});

test("R5 mode provenance distinguishes inferred role review from explicit selection", () => {
	const inferred = resolveWorkerLaunchDecision(decisionInput({ role: "explore" }));
	assert.equal(inferred.mode, "review");
	assert.equal(inferred.modeSource, "inferred");
	assert.equal(buildWorkerLaunchRecordFromDecision(inferred).modeSource, "inferred");

	const defaultCoder = resolveWorkerLaunchDecision(decisionInput({ role: "coder" }));
	assert.equal(defaultCoder.mode, "implement");
	assert.equal(defaultCoder.modeSource, "none");

	const explicitImplement = resolveWorkerLaunchDecision(
		decisionInput({ role: "coder", mode: "implement" }),
	);
	assert.equal(explicitImplement.mode, "implement");
	assert.equal(explicitImplement.modeSource, "explicit");

	const explicitReview = resolveWorkerLaunchDecision(
		decisionInput({ role: "coder", mode: "review", modeSource: "inferred" }),
	);
	assert.equal(explicitReview.mode, "review");
	assert.equal(explicitReview.modeSource, "inferred");
});

test("R5 conflicting request mode provenance is rejected and binding uses trusted launch provenance", () => {
	const launch = buildWorkerLaunchRecordFromDecision(
		resolveWorkerLaunchDecision(
			decisionInput({
				role: "coder",
				mode: "review",
				modeSource: "explicit",
				requestedTools: ["bash"],
				capabilityCeiling: ["git:push"],
			}),
		),
	);
	const request = authRequest(launch);
	const conflicting = {
		...request,
		context: { ...request.context, modeSource: "inferred" as const },
	};
	const validation = validateWorkerAuthorizationRequest(conflicting, launch);
	assert.equal(validation.ok, false);
	assert.match(validation.reason ?? "", /provenance/i);
	const bound = bindRequestToLaunch(conflicting, launch);
	assert.equal(bound.context.modeSource, "explicit");

	const inferredLaunch = buildWorkerLaunchRecordFromDecision(
		resolveWorkerLaunchDecision(decisionInput({ role: "explore", requestedTools: ["bash"] })),
	);
	const inferredRequest = authRequest(inferredLaunch);
	const forgedExplicit = {
		...inferredRequest,
		context: { ...inferredRequest.context, modeSource: "explicit" as const },
	};
	const inferredValidation = validateWorkerAuthorizationRequest(forgedExplicit, inferredLaunch);
	assert.equal(inferredValidation.ok, false);
	assert.match(inferredValidation.reason ?? "", /provenance/i);
});

test("R5 production launch carries clamped capabilities and inferred review provenance", async () => {
	await withHarness(
		{ maxConcurrent: "8", activeTools: ["read", "write", "edit", "bash", "grep"] },
		async (harness) => {
			const explore = await harness.call("subagent", {
				task: "production explore provenance",
				role: "explore",
				tools: ["read", "write", "bash"],
				capabilities: ["git:push"],
			});
			const exploreRun = explore.details as RunRecord;
			await harness.waitForChild(exploreRun.id);
			const exploreLaunch = JSON.parse(
				String(harness.spawnedRpc.at(-1)!.options.env[WORKER_LAUNCH_ENV]),
			) as WorkerLaunchRecord;
			assert.equal(exploreLaunch.mode, "review");
			assert.equal(exploreLaunch.modeSource, "inferred");
			assert.deepEqual(exploreLaunch.capabilityCeiling, []);
			assert.deepEqual(exploreLaunch.tools, ["bash", "read"]);
			assert.equal(exploreLaunch.integrations.includes("git"), false);
			await harness.completeRun(exploreRun, { output: "explore done" });

			const explicitEmpty = await harness.call("subagent", {
				task: "production explicit empty capabilities",
				role: "coder",
				tools: ["read"],
				capabilities: [],
			});
			const emptyRun = explicitEmpty.details as (RunRecord & { capabilities?: string[] });
			assert.deepEqual(emptyRun.capabilities, [], "explicit empty capability list stays distinct from omission");
			await harness.waitForChild(emptyRun.id);
			const emptyLaunch = JSON.parse(
				String(harness.spawnedRpc.at(-1)!.options.env[WORKER_LAUNCH_ENV]),
			) as WorkerLaunchRecord;
			assert.deepEqual(emptyLaunch.capabilityCeiling, []);
			await harness.completeRun(emptyRun, { output: "empty done" });

			const omitted = await harness.call("subagent", {
				task: "production omitted capabilities",
				role: "coder",
				tools: ["read"],
			});
			const omittedRun = omitted.details as (RunRecord & { capabilities?: string[] });
			assert.equal(omittedRun.capabilities, undefined);
			await harness.waitForChild(omittedRun.id);
			const omittedLaunch = JSON.parse(
				String(harness.spawnedRpc.at(-1)!.options.env[WORKER_LAUNCH_ENV]),
			) as WorkerLaunchRecord;
			assert.deepEqual(omittedLaunch.capabilityCeiling, []);
			assert.equal(omittedLaunch.modeSource, "none");
			await harness.completeRun(omittedRun, { output: "omitted done" });
		},
	);
});

test("R5 production launch record and brief consume the same frozen decision", async () => {
	await withHarness({ maxConcurrent: "8", activeTools: ["read", "write", "edit", "bash", "grep"] }, async (harness) => {
		const started = await harness.call("subagent", {
			task: "production SUB-07 agreement",
			role: "coder",
			tools: ["read", "bash", "fixture_write"],
			capabilities: ["git:push"],
		});
		const run = started.details as RunRecord;
		await harness.waitForChild(run.id);
		const spawned = harness.spawnedRpc.at(-1)!;
		const launch = JSON.parse(String(spawned.options.env[WORKER_LAUNCH_ENV])) as WorkerLaunchRecord;
		assert.ok(run.workerBrief, "brief recorded");
		assert.equal(launch.role, run.workerBrief.roleId);
		assert.equal(launch.mode, run.workerBrief.mode);
		assert.deepEqual(launch.tools, [...run.workerBrief.grantedTools].sort());
		assert.deepEqual(launch.integrations, [...run.workerBrief.grantedIntegrations].sort());
		assert.deepEqual(launch.capabilityCeiling, run.workerBrief.capabilityCeiling);
		assert.equal(run.workerBrief.authorizationCeiling.policyVersion, launch.policyVersion);
		assert.equal(launch.policyFingerprint, workerPolicyFingerprint(launch));
		assert.equal(run.workerBrief.roleOperationCeiling, "sensitive");
		const args = spawned.options.args;
		const toolsIndex = args.indexOf("--tools");
		assert.ok(toolsIndex >= 0, "child argv carries the effective tool loadout");
		assert.equal(args[toolsIndex + 1], "read,bash");
		assert.equal(args[toolsIndex + 1]!.includes("fixture_write"), false);
		assert.equal(run.workerBrief.grantedTools.includes("fixture_write"), false);
		await harness.completeRun(run, { output: "agreement done" });
	});
});

test("R5 recovery and takeover consume effective permissions including empty tools", async () => {
	const parentCalls: { tools: string[]; capabilities: string[] }[] = [];
	await withHarness(
		{
			maxConcurrent: "8",
			activeTools: ["read", "write", "edit", "bash", "grep"],
			extensionDeps: {
				workerRecoveryRetryLimit: 1,
				parentTakeover: (request: { tools: string[]; capabilities: string[] }) => {
					parentCalls.push({ tools: request.tools, capabilities: request.capabilities });
					return { executed: true };
				},
			} as never,
		},
		async (harness) => {
			harness.setSelectAnswer("Allow parent takeover");
			const started = await harness.call("subagent", {
				task: "effective recovery and takeover permissions",
				role: "coder",
				tools: ["read", "unregistered_tool"],
				capabilities: ["git:push"],
				maxTurns: 2,
			});
			const first = started.details as RunRecord;
			const firstChild = await harness.waitForChild(first.id);
			const firstArgs = harness.spawnedRpc.find((entry) => entry.runId === first.id)!.options.args;
			const firstToolsIndex = firstArgs.indexOf("--tools");
			assert.ok(firstToolsIndex >= 0);
			assert.equal(firstArgs[firstToolsIndex + 1], "read");
			assert.equal(first.tools?.includes("unregistered_tool"), true, "requested selection is recorded before filtering");
			firstChild.emit("error", new Error("spawn EAGAIN: worker unavailable"));

			let second: RunRecord | undefined;
			await waitFor(async () => {
				second = (await harness.readRuns()).find(
					(run) => run.id !== first.id && run.task === first.task,
				);
				return Boolean(second);
			});
			assert.ok(second);
			assert.deepEqual(second.tools, ["read"]);
			const secondChild = await harness.waitForChild(second.id);
			const secondArgs = harness.spawnedRpc.find((entry) => entry.runId === second.id)!.options.args;
			const secondToolsIndex = secondArgs.indexOf("--tools");
			assert.ok(secondToolsIndex >= 0);
			assert.equal(secondArgs[secondToolsIndex + 1], "read");
			secondChild.emit("error", new Error("spawn EAGAIN: worker unavailable"));
			await waitFor(() => parentCalls.length === 1);
			assert.deepEqual(parentCalls[0]!.tools, ["read"]);
			assert.deepEqual(parentCalls[0]!.capabilities, ["git:push"]);
		},
	);
});

test("R5 empty effective tool and capability scopes reach child argv and takeover as empty", async () => {
	const parentCalls: { tools: string[]; capabilities: string[] }[] = [];
	await withHarness(
		{
			maxConcurrent: "8",
			activeTools: ["read", "write", "edit", "bash", "grep"],
			extensionDeps: {
				workerRecoveryRetryLimit: 0,
				parentTakeover: (request: { tools: string[]; capabilities: string[] }) => {
					parentCalls.push({ tools: request.tools, capabilities: request.capabilities });
					return { executed: true };
				},
			} as never,
		},
		async (harness) => {
			harness.setSelectAnswer("Allow parent takeover");
			const started = await harness.call("subagent", {
				task: "empty effective scope fixture",
				role: "coder",
				tools: ["unregistered_tool"],
				capabilities: [],
			});
			const run = started.details as RunRecord;
			const child = await harness.waitForChild(run.id);
			const args = harness.spawnedRpc.find((entry) => entry.runId === run.id)!.options.args;
			assert.equal(args.includes("--tools"), false);
			assert.equal(args.includes("--no-tools"), true);
			child.emit("error", new Error("spawn EAGAIN: worker unavailable"));
			await waitFor(() => parentCalls.length === 1);
			assert.deepEqual(parentCalls[0]!.tools, []);
			assert.deepEqual(parentCalls[0]!.capabilities, []);
		},
	);
});

function registerFixtureWrite(registry: CapabilityRegistry): void {
	registry.registerIntegration({
		id: "fixture",
		defaultClass: "unknown",
		tools: ["fixture_write"],
		activation: "Enable the fixture integration.",
	});
	registry.registerTool({
		id: "fixture_write",
		integrationId: "fixture",
		defaultClass: "sensitive",
		activation: "Approve the exact fixture write.",
	});
}

function launchRecordForRun(harness: Harness, runId: string): WorkerLaunchRecord {
	const entry = harness.spawnedRpc.find((candidate) => candidate.runId === runId);
	assert.ok(entry, `no spawned RPC entry for run ${runId}`);
	return JSON.parse(String(entry.options.env[WORKER_LAUNCH_ENV])) as WorkerLaunchRecord;
}

test("R5 plan retries preserve a mixed effective grant when a previously excluded tool registers", async () => {
	const registry = createCapabilityRegistry();
	await withHarness(
		{
			maxConcurrent: "4",
			activeTools: ["read", "write", "edit", "bash"],
			extensionDeps: { capabilityRegistry: registry } as never,
		},
		async (harness) => {
			const started = await harness.call("subagent", {
				tasks: [
					{
						id: "mixed",
						task: "plan retry mixed scope",
						role: "coder",
						tools: ["read", "fixture_write"],
						capabilities: ["git:push"],
						retries: 1,
					},
				],
			});
			assert.equal((started.details.plan as { status: string }).status, "running");
			let first: RunRecord | undefined;
			await waitFor(async () => {
				first = (await harness.readRuns()).find((run) => run.stepId === "mixed");
				return Boolean(first);
			});
			assert.ok(first);
			await harness.waitForChild(first.id);
			assert.deepEqual(first.workerBrief?.grantedTools, ["read"]);
			assert.deepEqual(first.workerBrief?.capabilityCeiling, ["git:push"]);

			// The tool is registered after attempt one has already launched and
			// before its retry is authorized.
			registerFixtureWrite(registry);
			await harness.failRun(first);

			let second: RunRecord | undefined;
			await waitFor(async () => {
				second = (await harness.readRuns()).find(
					(run) => run.stepId === "mixed" && run.id !== first!.id,
				);
				return Boolean(second);
			});
			assert.ok(second);
			await harness.waitForChild(second.id);
			assert.deepEqual(second.tools, ["read"]);
			assert.deepEqual(second.workerBrief?.grantedTools, ["read"]);
			assert.deepEqual(second.workerBrief?.capabilityCeiling, ["git:push"]);
			const briefFile = JSON.parse(
				await readFile(path.join(second.runDir, "brief.json"), "utf8"),
			) as { grantedTools: string[]; capabilityCeiling: string[] };
			assert.deepEqual(briefFile.grantedTools, ["read"]);
			assert.deepEqual(briefFile.capabilityCeiling, ["git:push"]);
			const launch = launchRecordForRun(harness, second.id);
			assert.deepEqual(launch.tools, ["read"]);
			assert.deepEqual(launch.capabilityCeiling, ["git:push"]);
			const entry = harness.spawnedRpc.find((candidate) => candidate.runId === second!.id)!;
			const toolsIndex = entry.options.args.indexOf("--tools");
			assert.ok(toolsIndex >= 0);
			assert.equal(entry.options.args[toolsIndex + 1], "read");
		},
	);
});

test("R5 plan retries preserve an empty effective grant and --no-tools after registration", async () => {
	const registry = createCapabilityRegistry();
	await withHarness(
		{
			maxConcurrent: "4",
			activeTools: ["read", "write", "edit", "bash"],
			extensionDeps: { capabilityRegistry: registry } as never,
		},
		async (harness) => {
			const started = await harness.call("subagent", {
				tasks: [
					{
						id: "empty",
						task: "plan retry empty scope",
						role: "coder",
						tools: ["fixture_write"],
						capabilities: [],
						retries: 1,
					},
				],
			});
			assert.equal((started.details.plan as { status: string }).status, "running");
			let first: RunRecord | undefined;
			await waitFor(async () => {
				first = (await harness.readRuns()).find((run) => run.stepId === "empty");
				return Boolean(first);
			});
			assert.ok(first);
			await harness.waitForChild(first.id);
			assert.deepEqual(first.workerBrief?.grantedTools, []);
			assert.deepEqual(first.workerBrief?.capabilityCeiling, []);

			registerFixtureWrite(registry);
			await harness.failRun(first);

			let second: RunRecord | undefined;
			await waitFor(async () => {
				second = (await harness.readRuns()).find(
					(run) => run.stepId === "empty" && run.id !== first!.id,
				);
				return Boolean(second);
			});
			assert.ok(second);
			await harness.waitForChild(second.id);
			assert.deepEqual(second.tools, []);
			assert.deepEqual(second.workerBrief?.grantedTools, []);
			assert.deepEqual(second.workerBrief?.capabilityCeiling, []);
			const briefFile = JSON.parse(
				await readFile(path.join(second.runDir, "brief.json"), "utf8"),
			) as { grantedTools: string[]; capabilityCeiling: string[] };
			assert.deepEqual(briefFile.grantedTools, []);
			assert.deepEqual(briefFile.capabilityCeiling, []);
			const launch = launchRecordForRun(harness, second.id);
			assert.deepEqual(launch.tools, []);
			assert.deepEqual(launch.capabilityCeiling, []);
			const entry = harness.spawnedRpc.find((candidate) => candidate.runId === second!.id)!;
			assert.equal(entry.options.args.includes("--tools"), false);
			assert.equal(entry.options.args.includes("--no-tools"), true);
		},
	);
});

test("R5 plan retries intersect a stale wide brief with recorded run scope", async () => {
	let hooks: SubagentTestHooks | undefined;
	await withHarness(
		{
			maxConcurrent: "4",
			activeTools: ["read", "write", "edit", "bash"],
			extensionDeps: {
				onTestHooks: (value: SubagentTestHooks) => {
					hooks = value;
				},
			} as never,
		},
		async (harness) => {
			const started = await harness.call("subagent", {
				tasks: [
					{
						id: "conflict",
						task: "plan retry stale brief conflict",
						role: "coder",
						tools: ["read", "write"],
						capabilities: ["git:push"],
						retries: 1,
					},
				],
			});
			assert.equal((started.details.plan as { status: string }).status, "running");
			let first: RunRecord | undefined;
			await waitFor(async () => {
				first = (await harness.readRuns()).find((run) => run.stepId === "conflict");
				return Boolean(first);
			});
			assert.ok(first);
			await harness.waitForChild(first.id);
			assert.deepEqual(first.workerBrief?.grantedTools, ["read", "write"]);
			assert.deepEqual(first.workerBrief?.capabilityCeiling, ["git:push"]);

			assert.ok(hooks);
			const liveFirst = hooks.runs.get(first.id);
			assert.ok(liveFirst);
			// The recorded run scope is narrowed while its persisted brief stays wide.
			liveFirst.tools = ["read"];
			liveFirst.capabilities = [];
			await harness.failRun(first);

			let second: RunRecord | undefined;
			await waitFor(async () => {
				second = (await harness.readRuns()).find(
					(run) => run.stepId === "conflict" && run.id !== first!.id,
				);
				return Boolean(second);
			});
			assert.ok(second);
			await harness.waitForChild(second.id);
			assert.deepEqual(second.tools, ["read"], "retry records the recorded run tools, not the stale brief");
			assert.deepEqual(second.capabilities, [], "retry preserves explicit empty recorded capabilities");
			assert.deepEqual(second.workerBrief?.grantedTools, ["read"]);
			assert.deepEqual(second.workerBrief?.capabilityCeiling, []);
			const launch = launchRecordForRun(harness, second.id);
			assert.deepEqual(launch.tools, ["read"]);
			assert.deepEqual(launch.capabilityCeiling, []);
			const entry = harness.spawnedRpc.find((candidate) => candidate.runId === second!.id)!;
			const toolsIndex = entry.options.args.indexOf("--tools");
			assert.ok(toolsIndex >= 0);
			assert.equal(entry.options.args[toolsIndex + 1], "read");
		},
	);
});

test("R5 plan retries preserve explicitly empty recorded tools over a stale brief", async () => {
	let hooks: SubagentTestHooks | undefined;
	await withHarness(
		{
			maxConcurrent: "4",
			activeTools: ["read", "write", "edit", "bash"],
			extensionDeps: {
				onTestHooks: (value: SubagentTestHooks) => {
					hooks = value;
				},
			} as never,
		},
		async (harness) => {
			const started = await harness.call("subagent", {
				tasks: [
					{
						id: "empty-conflict",
						task: "plan retry empty tool conflict",
						role: "coder",
						tools: ["read", "write"],
						capabilities: [],
						retries: 1,
					},
				],
			});
			assert.equal((started.details.plan as { status: string }).status, "running");
			let first: RunRecord | undefined;
			await waitFor(async () => {
				first = (await harness.readRuns()).find((run) => run.stepId === "empty-conflict");
				return Boolean(first);
			});
			assert.ok(first);
			await harness.waitForChild(first.id);
			assert.ok(first.workerBrief?.grantedTools.includes("write"));

			assert.ok(hooks);
			const liveFirst = hooks.runs.get(first.id);
			assert.ok(liveFirst);
			liveFirst.tools = [];
			liveFirst.capabilities = [];
			await harness.failRun(first);

			let second: RunRecord | undefined;
			await waitFor(async () => {
				second = (await harness.readRuns()).find(
					(run) => run.stepId === "empty-conflict" && run.id !== first!.id,
				);
				return Boolean(second);
			});
			assert.ok(second);
			await harness.waitForChild(second.id);
			assert.deepEqual(second.tools, [], "explicit empty recorded tools stay empty");
			assert.deepEqual(second.capabilities, []);
			assert.deepEqual(second.workerBrief?.grantedTools, []);
			assert.deepEqual(second.workerBrief?.capabilityCeiling, []);
			const launch = launchRecordForRun(harness, second.id);
			assert.deepEqual(launch.tools, []);
			assert.deepEqual(launch.capabilityCeiling, []);
			const entry = harness.spawnedRpc.find((candidate) => candidate.runId === second!.id)!;
			assert.equal(entry.options.args.includes("--tools"), false);
			assert.equal(entry.options.args.includes("--no-tools"), true);
		},
	);
});

test("R5 reloaded plan retries intersect stale briefs with recorded run and step scopes", async () => {
	await withTempAgentDir(async (agentDir) => {
		const cwd = process.cwd();
		const sessionDir = path.join(agentDir, "subagents", SESSION_ID);
		await mkdir(sessionDir, { recursive: true, mode: 0o700 });
		const planId = "plan-retry-intersection";
		const classification = classifyWorkerFailure({
			status: "failed",
			error: "spawn EAGAIN: worker unavailable",
			failure: { phase: "launch", launchError: true, spawnError: true },
		});
		assert.equal(classification.retryable, true);
		const step = (
			id: string,
			tools: string[],
			capabilities: string[],
		) => ({
			id,
			task: `task ${id}`,
			cwd,
			provider: "example",
			model: "parent/model",
			thinking: "medium",
			handoff: "standalone",
			trusted: false,
			role: "coder",
			tools: [...tools],
			capabilities: [...capabilities],
			dependsOn: [],
			retries: 1,
			attempts: 0,
			status: "pending" as const,
			runIds: [],
		});
		const plan: PlanRecord = {
			id: planId,
			policy: "continue",
			status: "running",
			createdAt: Date.now() - 60_000,
			steps: [
				step("run-limited", ["read", "write"], ["git:push"]),
				step("step-limited", ["read"], []),
			],
		};
		const failedRun = (
			runId: string,
			stepId: string,
			tools: string[],
			capabilities: string[],
			createdAt: number,
		): RunRecord => {
			const runDir = path.join(sessionDir, runId);
			const run: RunRecord = {
				id: runId,
				task: `task ${stepId}`,
				cwd,
				provider: "example",
				model: "parent/model",
				thinking: "medium",
				tmuxSession: `pi-agent-${runId}`,
				tmuxTarget: `pi-agent-${runId}:0.0`,
				attachCommand: "",
				runDir,
				resultPath: path.join(runDir, "result.json"),
				trusted: false,
				status: "failed",
				createdAt,
				mode: "standalone",
				attempt: 1,
				planId,
				stepId,
				role: "coder",
				tools: [...tools],
				capabilities: [...capabilities] as never,
				eligibleSkills: [],
				error: "spawn EAGAIN: worker unavailable",
				recovery: {
					operationId: stepId,
					taskId: stepId,
					attempt: 1,
					retryLimit: 1,
					classification,
				},
			};
			run.workerBrief = buildWorkerBriefFromDecision(
				resolveWorkerLaunchDecision({
					parentSessionId: SESSION_ID,
					workerId: runId,
					runId,
					taskId: stepId,
					repoId: workerRepoId(cwd),
					briefRepoId: workerRepoId(cwd),
					role: "coder",
					mode: "implement",
					modeSource: "none",
					requestedTools: ["read", "write"],
					capabilityCeiling: ["git:push"],
					briefInputs: {
						task: run.task,
						artifactScope: ["."],
						eligibleSkills: [],
						inputs: {},
						completionCriteria: ["Complete the bounded task."],
						verificationCriteria: ["Run focused verification."],
						handoff: { mode: "standalone" },
					},
				}),
			);
			return run;
		};
		await writeFile(
			path.join(sessionDir, "plans.json"),
			JSON.stringify([plan]),
			"utf8",
		);
		await writeFile(
			path.join(sessionDir, "runs.json"),
			JSON.stringify([
				// Both runs record narrower scope than their stale briefs; the second
				// also conflicts with the explicit empty ceiling on its plan step.
				failedRun("run-prior-limited", "run-limited", ["read"], [], Date.now() - 20_000),
				failedRun(
					"run-prior-step-limited",
					"step-limited",
					["read", "write"],
					["git:push"],
					Date.now() - 10_000,
				),
			]),
			"utf8",
		);

		const h = await createHarness({
			maxConcurrent: "4",
			activeTools: ["read", "write", "edit", "bash"],
		});
		try {
			let retried: RunRecord[] = [];
			await waitFor(async () => {
				retried = (await h.readRuns()).filter(
					(run) =>
						(run.stepId === "run-limited" || run.stepId === "step-limited") &&
						run.id !== "run-prior-limited" &&
						run.id !== "run-prior-step-limited",
				);
				return (
					retried.some((run) => run.stepId === "run-limited") &&
					retried.some((run) => run.stepId === "step-limited")
				);
			});
			const runLimited = retried.find((run) => run.stepId === "run-limited")!;
			const stepLimited = retried.find((run) => run.stepId === "step-limited")!;
			await h.waitForChild(runLimited.id);
			await h.waitForChild(stepLimited.id);

			assert.deepEqual(runLimited.tools, ["read"]);
			assert.deepEqual(runLimited.capabilities, []);
			assert.deepEqual(runLimited.workerBrief?.grantedTools, ["read"]);
			assert.deepEqual(runLimited.workerBrief?.capabilityCeiling, []);
			const runLimitedLaunch = launchRecordForRun(h, runLimited.id);
			assert.deepEqual(runLimitedLaunch.tools, ["read"]);
			assert.deepEqual(runLimitedLaunch.capabilityCeiling, []);

			assert.deepEqual(stepLimited.tools, ["read"], "step scope intersects a wider recorded run");
			assert.deepEqual(stepLimited.capabilities, [], "explicit empty step capabilities stay empty");
			assert.deepEqual(stepLimited.workerBrief?.grantedTools, ["read"]);
			assert.deepEqual(stepLimited.workerBrief?.capabilityCeiling, []);
			const stepLimitedLaunch = launchRecordForRun(h, stepLimited.id);
			assert.deepEqual(stepLimitedLaunch.tools, ["read"]);
			assert.deepEqual(stepLimitedLaunch.capabilityCeiling, []);
		} finally {
			await h.shutdown();
		}
	});
});
