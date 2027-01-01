// Child (worker) extension bootstrap.
//
// Owns the worker-only registration path: config latch, capability and loop
// enforcement, context-delta runtime and launch-environment cleanup. The
// parent composition selects this path when the child markers are present.

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import {
	clearChildLaunchEnvironment,
	clearWorkerRoleEnvironment,
	readChildLaunchEnvironment,
} from "../configuration.ts";
import {
	CONTEXT_DELTA_KINDS,
	LOOP_BLOCKS_PER_TURN,
	REJECTION_LOG_ENTRY_TYPE,
	WORKER_POLICY_SYNC_OPTIONS,
	WORKER_POLICY_SYNC_PREFIX,
	buildInvalidWorkerPolicyRejection,
	buildUnavailableWorkerPolicyRejection,
	buildWorkerPolicySyncRequest,
	createCapabilityRegistry,
	createLoopState,
	createPolicySession,
	createStructuralCatalog,
	evaluateLoop,
	explainWorkerReadOnlyToolBlock,
	invocationLabel,
	isCanonicalExactId,
	isReadOnlyWorkerToolAllowed,
	isReadOnlyWorkerToolRole,
	loopSignature,
	parseWorkerPolicySyncResponse,
	recordCall,
	recordResult,
	recordStructuralCatalogRebuild,
	redactSecrets,
	refreshStructuralCatalog,
	registerContextDeltaRuntime,
	resetLoopTurn,
	type AuthorizationDecision,
	type CapabilityRegistry,
	type ContextDeltaEmitter,
	type ContextDeltaInput,
	type PermissionRule,
	type StructuralCatalog,
	type StructuralCatalogInput,
} from "../../orchestrator/events.ts";
import { createTurnBudgetGuard, parseChildMaxTurnsEnv } from "../turn-budget.ts";
import {
	WORKER_GRANT_CONSUMED_CONTRACT_VERSION,
	WORKER_GRANT_CONSUMED_ENTRY_TYPE,
	WORKER_AUTHORIZATION_OPTIONS,
	WORKER_AUTHORIZATION_PREFIX,
	authorizationContextMatchesLaunch,
	authorizedChoiceForDuration,
	buildWorkerAuthorizationRequest,
	parseWorkerAuthorizationResponse,
	parseWorkerLaunchRecordEnv,
	validateExactWorkerGrant,
	validateWorkerAuthorizationRequest,
	workerDefaultModeSource,
	workerRoleOperationCeiling,
	type WorkerLaunchRecord,
} from "../worker-authorization.ts";
import { sanitizeRole } from "../worker-options.ts";

export interface ChildBootstrapDeps {
	capabilityRegistry?: CapabilityRegistry;
}

export function registerChildExtension(pi: ExtensionAPI, deps: ChildBootstrapDeps = {}): void {
	// Latch the child role and delegated capabilities before scrubbing env vars.
	// Because buildChildPiArgs launches workers with --no-extensions and only this
	// extension, orchestrator/index.ts is not loaded in real worker processes; enforce
	// role-specific tool restrictions (`write`/`edit` blocked for read-only roles),
	// shared capability policy, loop-breaker, and context-delta runtime directly here
	// (both top-level and nested codemode tool calls carrying parentToolCallId).
	const childLaunchEnv = readChildLaunchEnvironment();
	const childRole = sanitizeRole(childLaunchEnv.childRole);
	let trustedLaunch: WorkerLaunchRecord | undefined;
	let trustedLaunchError: string | undefined;
	const rawTrustedLaunch = childLaunchEnv.rawTrustedLaunch;
	if (rawTrustedLaunch !== undefined) {
		try {
			trustedLaunch = parseWorkerLaunchRecordEnv(rawTrustedLaunch);
		} catch (error) {
			trustedLaunchError = redactSecrets(error instanceof Error ? error.message : String(error));
		}
	}
	const effectiveChildRole = trustedLaunch?.role ?? childRole;
	const childMaxTurns = parseChildMaxTurnsEnv(childLaunchEnv.rawMaxTurns);
	const childTurnBudget = createTurnBudgetGuard(childMaxTurns);
	const childContextDeltas = registerContextDeltaRuntime(pi, { actor: "worker" });
	const latestChildDeltas = new Map<ContextDeltaInput["kind"], ContextDeltaInput>();
	const emitChildDelta: ContextDeltaEmitter = (input) => {
		const delta = childContextDeltas.publish(input);
		if (delta) latestChildDeltas.set(input.kind, { kind: input.kind, payload: delta.payload });
		return delta;
	};
	let childContextBuilt = false;
	pi.on("before_agent_start", () => {
		childContextBuilt = true;
	});
	pi.on("session_compact", (_event, ctx) => {
		childContextDeltas.rebuild({ reason: "sdk-compaction" });
		// Rebuild clears replay fingerprints but remembers delivered IDs. Re-publish
		// current state without its old ID so compaction cannot strand a grant or
		// the latest progress advisory in the discarded context.
		for (const kind of CONTEXT_DELTA_KINDS) {
			const current = latestChildDeltas.get(kind);
			if (current) childContextDeltas.publish({ kind, payload: current.payload });
		}
		childContextDeltas.flush(ctx);
	});
	const workerRegistry = deps.capabilityRegistry ?? createCapabilityRegistry();
	let childStructuralCatalog: StructuralCatalog | undefined;
	let latestAuthorizationDecision: AuthorizationDecision | undefined;
	const childPolicy = createPolicySession({
		emitDelta: emitChildDelta,
		registry: workerRegistry,
		getStructuralCatalog: () => childStructuralCatalog,
		remoteWorkerAuthority: Boolean(trustedLaunch),
		onRejectionRecord: (record) => {
			try {
				pi.appendEntry?.(REJECTION_LOG_ENTRY_TYPE, record);
			} catch {
				// Persistence is diagnostic and never changes an authorization decision.
			}
		},
		onAuthorizationDecision: (decision) => {
			latestAuthorizationDecision = decision;
		},
		...(trustedLaunch
			? {
					actor: "worker" as const,
					role: trustedLaunch.role,
					mode: trustedLaunch.mode,
					modeSource:
						trustedLaunch.modeSource ??
						workerDefaultModeSource(trustedLaunch.role, trustedLaunch.mode),
					workerId: trustedLaunch.workerId,
					trustedLaunch,
					...(trustedLaunch.policyVersion !== undefined
						? { policyVersion: trustedLaunch.policyVersion }
						: {}),
					trustedIdentity: {
						runId: trustedLaunch.runId,
						taskId: trustedLaunch.taskId,
						parentSessionId: trustedLaunch.parentSessionId,
					},
				}
			: {
					actor: "worker" as const,
					...(childRole ? { role: childRole } : {}),
				}),
	});
	const childLoop = createLoopState();
	const consumedWorkerGrantIds = new Set<string>();
	const restoreConsumedWorkerGrantIds = (ctx: ExtensionContext): void => {
		let branch: readonly unknown[] = [];
		try {
			branch = ctx.sessionManager?.getBranch?.() ?? [];
		} catch {
			branch = [];
		}
		for (const entry of branch) {
			if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
			const record = entry as Record<string, unknown>;
			if (record.type !== "custom" || record.customType !== WORKER_GRANT_CONSUMED_ENTRY_TYPE) continue;
			const data = record.data;
			if (!data || typeof data !== "object" || Array.isArray(data)) continue;
			const consumed = data as Record<string, unknown>;
			if (consumed.contractVersion !== WORKER_GRANT_CONSUMED_CONTRACT_VERSION) continue;
			if (!isCanonicalExactId(consumed.grantId)) continue;
			if (
				trustedLaunch &&
				(consumed.parentSessionId !== trustedLaunch.parentSessionId ||
					consumed.workerId !== trustedLaunch.workerId ||
					consumed.runId !== trustedLaunch.runId ||
					consumed.taskId !== trustedLaunch.taskId)
			) {
				continue;
			}
			consumedWorkerGrantIds.add(consumed.grantId);
		}
	};
	const summarizeWorkerRestrictions = (
		restrictions: readonly PermissionRule[],
	): { signature: string; entries: Record<string, unknown>[] } => {
		const entries = [...restrictions]
			.map((rule) => ({
				ruleId: rule.id,
				scope: rule.scope,
				state: "denied" as const,
				repoId: rule.repoId,
				...(rule.capabilityId ? { capabilityId: rule.capabilityId } : {}),
				...(rule.toolId ? { toolId: rule.toolId } : {}),
				...(rule.integrationId ? { integrationId: rule.integrationId } : {}),
				...(rule.operation ? { operation: rule.operation } : {}),
				...(rule.workerId ? { workerId: rule.workerId } : {}),
				...(rule.actor ? { actor: rule.actor } : {}),
				...(rule.sessionId ? { sessionId: rule.sessionId } : {}),
				...(rule.parentSessionId ? { parentSessionId: rule.parentSessionId } : {}),
				...(rule.runId ? { runId: rule.runId } : {}),
				...(rule.taskId ? { taskId: rule.taskId } : {}),
			}))
			.sort((left, right) => left.ruleId.localeCompare(right.ruleId));
		return { signature: JSON.stringify(entries), entries };
	};
	const syncChildPolicyFromParent = async (baseCtx: ExtensionContext): Promise<void> => {
		if (!trustedLaunch?.livePolicyChannel) return;
		const state = childPolicy.getWorkerPolicyState();
		const request = buildWorkerPolicySyncRequest(trustedLaunch, state);
		const title = `${WORKER_POLICY_SYNC_PREFIX}${JSON.stringify(request)}`;
		let raw: string | undefined;
		try {
			const select = baseCtx.ui?.select;
			if (typeof select !== "function") {
				childPolicy.setWorkerPolicyPause(buildUnavailableWorkerPolicyRejection());
				return;
			}
			raw = await select.call(baseCtx.ui, title, [...WORKER_POLICY_SYNC_OPTIONS]);
		} catch {
			childPolicy.setWorkerPolicyPause(buildUnavailableWorkerPolicyRejection());
			return;
		}
		if (typeof raw !== "string") {
			childPolicy.setWorkerPolicyPause(buildUnavailableWorkerPolicyRejection());
			return;
		}
		const parsed = parseWorkerPolicySyncResponse(raw);
		if (!parsed.ok) {
			childPolicy.setWorkerPolicyPause(buildInvalidWorkerPolicyRejection());
			return;
		}
		if (!parsed.response.ok) {
			childPolicy.setWorkerPolicyPause(parsed.response.rejection);
			return;
		}
		const update = parsed.response.update;
		const previousRestrictions = summarizeWorkerRestrictions(
			childPolicy.getWorkerPolicyStatus().restrictions,
		);
		const previousMode = trustedLaunch.mode;
		const previousModeSource =
			trustedLaunch.modeSource ??
			workerDefaultModeSource(trustedLaunch.role, trustedLaunch.mode);
		const applied = childPolicy.applyWorkerPolicyUpdate(update, trustedLaunch);
		if (!applied.ok) return;
		const nextRestrictions = summarizeWorkerRestrictions(applied.update.restrictions);
		if (nextRestrictions.signature !== previousRestrictions.signature) {
			const previousIds = new Set(previousRestrictions.entries.map((entry) => String(entry.ruleId)));
			const nextIds = new Set(nextRestrictions.entries.map((entry) => String(entry.ruleId)));
			const addedRuleIds = [...nextIds].filter((id) => !previousIds.has(id)).sort();
			const removedRuleIds = [...previousIds].filter((id) => !nextIds.has(id)).sort();
			emitChildDelta({
				kind: "permission",
				deltaId: `permission:worker-policy:${applied.update.policyVersion}:${applied.update.policyFingerprint}`,
				payload: {
					policyVersion: applied.update.policyVersion,
					state: addedRuleIds.length > 0 ? "denied" : "reset",
					restrictions: nextRestrictions.entries,
					...(addedRuleIds.length > 0 ? { addedRuleIds } : {}),
					...(removedRuleIds.length > 0 ? { removedRuleIds } : {}),
				},
			});
		}
		const nextMode = applied.update.mode ?? trustedLaunch.mode;
		const nextModeSource =
			applied.update.modeSource ??
			(nextMode === previousMode
				? previousModeSource
				: workerDefaultModeSource(trustedLaunch.role, nextMode));
		if (nextMode !== previousMode || nextModeSource !== previousModeSource || applied.update.mode !== undefined) {
			trustedLaunch = {
				...trustedLaunch,
				mode: nextMode,
				modeSource: nextModeSource,
			};
			if (nextMode !== previousMode || nextModeSource !== previousModeSource) {
				emitChildDelta({
					kind: "mode",
					deltaId: `execution-mode:worker:${applied.update.policyVersion}:${nextMode}`,
					payload: {
						scope: "execution",
						mode: nextMode,
						modeSource: nextModeSource,
						policyVersion: applied.update.policyVersion,
					},
				});
			}
		}
	};
	const selectForWorkerPolicy = async (
		baseCtx: ExtensionContext,
		_title: string,
		_options: string[],
		dialogOpts?: Record<string, unknown>,
	): Promise<string | undefined> => {
		if (!trustedLaunch) return undefined;
		const baseSelect = baseCtx.ui?.select?.bind(baseCtx.ui);
		const forwardableCodes = new Set([
			"approval-required",
			"role-denied",
			"mode-denied",
		]);
		if (
			!latestAuthorizationDecision ||
			!forwardableCodes.has(latestAuthorizationDecision.rejection?.code ?? "")
		) {
			return "Deny";
		}
		if (!authorizationContextMatchesLaunch(latestAuthorizationDecision.context, trustedLaunch)) {
			return "Deny";
		}
		const baseRequest = buildWorkerAuthorizationRequest(latestAuthorizationDecision, trustedLaunch);
		const request =
			dialogOpts?.revalidationOnly === true
				? { ...baseRequest, revalidationOnly: true as const }
				: baseRequest;
		const validation = validateWorkerAuthorizationRequest(request, trustedLaunch);
		if (!validation.ok || !validation.requestedCapabilities) return "Deny";
		if (typeof baseSelect !== "function") return "Deny";
		let rawResponse: string | undefined;
		try {
			rawResponse = await baseSelect(
				`${WORKER_AUTHORIZATION_PREFIX}${JSON.stringify(request)}`,
				[...WORKER_AUTHORIZATION_OPTIONS],
				dialogOpts,
			);
		} catch {
			return "Deny";
		}
		const parsed = parseWorkerAuthorizationResponse(rawResponse);
		if (!parsed.ok || !parsed.response.allowed) return "Deny";
		const checked = validateExactWorkerGrant(
			parsed.response.grant,
			request,
			trustedLaunch,
			validation.requestedCapabilities,
			parsed.response.duration,
		);
		if (!checked.ok) return "Deny";
		// Bind the response to this exact invocation and consume a once
		// grant ID atomically before the child installs any local authority.
		if (
			checked.grant.grantScopeKey !== request.grantScopeKey ||
			checked.grant.invocationScopeKey !== request.invocationScopeKey
		) {
			return "Deny";
		}
		if (parsed.response.duration === "once") {
			const grantId = checked.grant.grantId;
			if (consumedWorkerGrantIds.has(grantId)) return "Deny";
			consumedWorkerGrantIds.add(grantId);
			try {
				pi.appendEntry?.(WORKER_GRANT_CONSUMED_ENTRY_TYPE, {
					contractVersion: WORKER_GRANT_CONSUMED_CONTRACT_VERSION,
					grantId,
					parentSessionId: trustedLaunch.parentSessionId,
					workerId: trustedLaunch.workerId,
					runId: trustedLaunch.runId,
					taskId: trustedLaunch.taskId,
				});
			} catch {
				consumedWorkerGrantIds.delete(grantId);
				return "Deny";
			}
		}
		return authorizedChoiceForDuration(parsed.response.duration);
	};
	const workerToolResultText = (content: unknown): string => {
		if (typeof content === "string") return content;
		if (!Array.isArray(content)) return "";
		return content
			.filter((b): b is { type: string; text: string } => Boolean(b && typeof b === "object" && (b as { type?: unknown }).type === "text" && typeof (b as { text?: unknown }).text === "string"))
			.map((b) => b.text)
			.join("\n");
	};

	const initializeChildStructuralCatalog = (): void => {
		if (!trustedLaunch) return;
		const role = effectiveChildRole ?? "worker";
		const roleOperationCeiling = workerRoleOperationCeiling(role);
		const input: StructuralCatalogInput = {
			actor: "worker",
			role,
			roleOperationCeiling,
			catalog: workerRegistry.snapshot(),
			availableIntegrations: trustedLaunch.integrations,
			availableTools: trustedLaunch.tools,
			observedTools: trustedLaunch.tools,
		};
		const runtimeVersion = childContextDeltas.getState().structureVersion;
		if (!childStructuralCatalog) {
			childStructuralCatalog = createStructuralCatalog({ ...input, structureVersion: runtimeVersion });
			return;
		}
		const refresh = refreshStructuralCatalog(childStructuralCatalog, input);
		childStructuralCatalog = refresh.catalog;
		if (refresh.changed) {
			recordStructuralCatalogRebuild(
				childContextDeltas,
				refresh,
				"worker launch catalog availability changed",
			);
		}
	};
	pi.on("session_start", (_event, ctx) => {
		childPolicy.reconstruct(ctx);
		restoreConsumedWorkerGrantIds(ctx);
		initializeChildStructuralCatalog();
		clearWorkerRoleEnvironment();
	});
	pi.on("turn_start", () => resetLoopTurn(childLoop));
	pi.on("agent_start", () => resetLoopTurn(childLoop));
	pi.on("cache_warming_decision", () => ({ action: "stop" }));

	pi.on("tool_call", async (event, ctx) => {
		const toolName = typeof event.toolName === "string" ? event.toolName : "";
		if (trustedLaunchError) {
			return {
				block: true,
				reason: `worker:invalid-launch-record: ${trustedLaunchError}. Capability execution is closed; relaunch with a trusted parent launch record.`,
			};
		}
		const input = event.input;
		const cmd =
			input !== null &&
			typeof input === "object" &&
			!Array.isArray(input) &&
			typeof (input as Record<string, unknown>).command === "string"
				? ((input as Record<string, unknown>).command as string)
				: "";

		const normalizedToolName = toolName.trim().toLowerCase();
		if (isReadOnlyWorkerToolRole(effectiveChildRole) && !isReadOnlyWorkerToolAllowed(normalizedToolName)) {
			return {
				block: true,
				reason: explainWorkerReadOnlyToolBlock(normalizedToolName, effectiveChildRole),
			};
		}

		await syncChildPolicyFromParent(ctx);

		const policyCtx = {
			...ctx,
			hasUI: ctx.hasUI,
			ui: {
				...ctx.ui,
				select: (title: string, options: string[], dialogOpts?: Record<string, unknown>) =>
					trustedLaunch
						? selectForWorkerPolicy(ctx, title, options, dialogOpts)
						: Promise.resolve(undefined),
			},
		} as ExtensionContext;
		const policyBlock = await childPolicy.evaluateToolCall(
			event as unknown as Record<string, unknown>,
			policyCtx,
		);
		if (policyBlock) {
			if (!trustedLaunch) {
				const rejectionCode = latestAuthorizationDecision?.rejection?.code;
				if (
					rejectionCode === "approval-required" ||
					rejectionCode === "approval-denied" ||
					rejectionCode === "approval-invalid" ||
					rejectionCode === "approval-stale" ||
					rejectionCode === "grant-consumed"
				) {
					return {
						block: true,
						reason: `worker:approval-required: trusted launch identity is missing; capability approval requires the protected parent channel (${rejectionCode}).`,
					};
				}
			}
			return policyBlock;
		}
		if (!trustedLaunch && latestAuthorizationDecision && latestAuthorizationDecision.operationClass !== "ordinary") {
			return {
				block: true,
				reason:
					"worker:approval-required: trusted launch identity is missing; non-ordinary capability execution is closed.",
			};
		}

		const toolCallId = typeof event.toolCallId === "string" && event.toolCallId ? event.toolCallId : undefined;
		const loopCall = {
			...(toolCallId ? { toolCallId } : {}),
			tool: toolName,
			signature: loopSignature(toolName, input),
			invocation: invocationLabel(toolName, input),
		};
		const evidence = evaluateLoop(childLoop, loopCall);
		if (!evidence) {
			recordCall(childLoop, loopCall);
			return;
		}
		if (childLoop.blocksTheTurn >= LOOP_BLOCKS_PER_TURN) {
			recordCall(childLoop, loopCall);
			return;
		}
		childLoop.blocksTheTurn += 1;
		const seen =
			evidence.kind === "repeated-failure"
				? `the same failure ${evidence.count} times: ${evidence.detail}`
				: `the same result ${evidence.count} times with nothing edited in between`;
		const called = evidence.invocation ? `\`${evidence.tool} ${evidence.invocation}\`` : `\`${evidence.tool}\``;
		return {
			block: true,
			reason:
				`Blocked by the subagent loop breaker: ${called} was called with the same input and ${seen}. ` +
				`Nothing changes by repeating it. Change the input, edit something, or explain the blocker and report back to the parent.`,
		};
	});

	pi.on("tool_result", (event) => {
		const toolName = typeof event.toolName === "string" ? event.toolName : "";
		if (!toolName) return;
		const toolCallId = typeof event.toolCallId === "string" && event.toolCallId ? event.toolCallId : undefined;
		const loopCall = {
			...(toolCallId ? { toolCallId } : {}),
			tool: toolName,
			signature: loopSignature(toolName, event.input),
			invocation: invocationLabel(toolName, event.input),
		};
		recordResult(childLoop, loopCall, {
			isError: event.isError === true,
			text: workerToolResultText(event.content),
		});
	});

	pi.on("turn_end", (event, ctx) => {
		const rawOutcome = (event as { outcome?: unknown }).outcome;
		const outcome =
			rawOutcome === "aborted" || rawOutcome === "error" || rawOutcome === "completed"
				? rawOutcome
				: "completed";
		const hasToolResults = Array.isArray(event.toolResults) && event.toolResults.length > 0;
		const warning = childTurnBudget.onTurnEnd({ outcome, hasToolResults });
		if (childContextBuilt) {
			if (warning) {
				emitChildDelta({
					kind: "progress",
					payload: { source: warning.customType, text: warning.content },
				});
			}
			// Deliver every pending producer delta at this active turn boundary.
			// The canonical SDK append reaches the next assistant projection;
			// embedded hosts retain synchronous delivery through the fake seam.
			childContextDeltas.flush(ctx);
			return undefined;
		}
		if (!warning) return undefined;
		// Embedded hosts that drive turn_end without Pi's context-build seam retain
		// the original synchronous advisory. Real RPC workers always build first.
		const priorEntries = Array.isArray(event.entries) ? event.entries : [];
		return {
			entries: [
				...priorEntries,
				{
					type: "custom_message",
					customType: warning.customType,
					content: warning.content,
					display: false,
				},
			],
		};
	});

	clearChildLaunchEnvironment();
	return;

}
