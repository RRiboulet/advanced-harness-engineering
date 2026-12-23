/**
 * Orchestrator extension: the settlement gate, the loop breaker, the override,
 * the advisor, and the typed event bus.
 *
 * Loaded in every session, so load does nothing but register handlers. It
 * starts no timer. The project config and the todo directory are
 * read only when something actually needs them: at `session_start` (once, for
 * the loop breaker and to decide whether the override tool is worth
 * registering), at the settlement boundary (once per run), and cached in
 * between — a `tool_call` handler that read a file on every call would put a
 * syscall in the hot path of every tool the model uses. The override tool is
 * registered only for a project that opted into a check, because a tool's
 * declaration rides on every request.
 *
 * What the gate does at `agent_before_settle`:
 *
 *   1. Recomputes its state from the active branch — attempts, the last
 *      verdicts, and the condition kinds that already blocked. Nothing is
 *      carried optimistically across a dropped proposal: the branch is the
 *      authority, and a boundary proposal that a later handler invalidates is
 *      simply not there next time.
 *   2. Evaluates the conditions: open todos, edits with no
 *      verification, a repeated failure signature, and the remaining block budget.
 *   3. Runs the project's verification command when — and only when — it could
 *      change the decision.
 *   4. Records one `custom` entry with the verdict and, if it decided to block,
 *      one `custom_message` carrying the reason and the verification output,
 *      then returns `continue: true`. It never returns `continue: false`, and it
 *      always carries forward the entries an earlier handler proposed: `entries`
 *      compose and `continue` is last-writer-wins.
 *
 * `orchestrator:gate-decided` is published from the boundary, before the entry
 * is committed — pi offers no post-commit hook there. It is therefore an
 * announcement, not the record: the advisor (ticket 10) reads the committed
 * verdicts and loop decisions from the branch instead of subscribing, because a
 * subscriber may see a proposal that a later handler dropped.
 *
 * **The advisor.** When a project configures `advisor`, a run that starts while
 * the branch holds an unanswered trigger — a repeated settlement failure, or a
 * broken loop — asks one configured stronger model for a second opinion and
 * injects its verdict as an extra prompt section at `before_agent_start`. It
 * never replaces the system prompt and never changes the session model, so the
 * main loop's cached prefix survives; see `advisor.ts` for the trigger, the
 * budget, the digest and the credential rule. The advisor runs in the same
 * trusted project the gate acts in, and only there.
 *
 * **Delegated workers report and never act.** The process role comes from
 * `role.ts`, resolved once at module load: a process launched with
 * `PI_ORCHESTRATOR_ROLE=worker` (or `PI_SUBAGENT_CHILD=1`, or from an older
 * launcher, the legacy `PI_TMUX_SUBAGENT_CHILD=1`) is a worker whose project config is the same file
 * as the parent's. A worker that blocked itself would stall the delegation its
 * parent is waiting on, and a parent's policy applied to a worker's own work is
 * a decision made with less context than the parent has. So the gate records a
 * verdict with `scope: child`, runs no command, blocks nothing, registers no
 * override tool; the same guard stops the loop breaker from blocking a worker's
 * tool call, and the advisor from consulting. Resolving the role at load time is
 * the fix for a real bug: the old guard re-read `PI_TMUX_SUBAGENT_CHILD` at every
 * boundary, and the subagent factory had already deleted it.
 */

import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { convertToLlm, serializeConversation, type ExtensionAPI, type ExtensionContext, type ToolExposure } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import {
	ADVISOR_ENTRY_TYPE,
	ADVISOR_VERSION,
	advisorSkipReason,
	buildAdvisorDigest,
	consultAdvisor,
	detectAdvisorTrigger,
	formatAdvisorRecord,
	formatAdvisorSection,
	readAdvisorState,
	redactSecrets,
	sanitizeStructuredValue,
	toPiUsage,
	type AdvisorRecord,
} from "./advisor.ts";
import { DEFAULT_GATE_CONFIG, GATE_CONFIG_BASENAME, gateConfigCanAct, gateConfigPath, readGateConfig, type GateConfig, type GateConfigRead } from "./config.ts";
import {
	evaluateGate,
	formatLoopVerdict,
	formatVerdict,
	GATE_ENTRY_TYPE,
	GATE_LOOP_ENTRY_TYPE,
	GATE_OVERRIDE_ENTRY_TYPE,
	GATE_OVERRIDE_TOOL,
	GATE_VERSION,
	hasEditsInWorkspace,
	reconstructGateState,
	scanEditVerification,
	scanFailures,
	type GateBlockPolicy,
	type GateOverrideUse,
	type GateVerdict,
	type LoopVerdict,
} from "./gate.ts";
import { ORCHESTRATION_EVENTS, ORCHESTRATOR_CUSTOM_TYPES, PARENT_TAKEOVER_MESSAGE_TYPE, publishOrchestrationEvent, subscribeOrchestrationEvent, type LiveRunStatus } from "./events.ts";
import { buildCompactSnapshot } from "./compact-snapshot.ts";
import { createCapabilityRegistry, type CapabilityRegistry } from "./capability-registry.ts";
import {
	registerContextDeltaRuntime,
	type ContextDeltaEmitter,
	type ContextDeltaRuntime,
	type ContextDeltaRuntimeOptions,
} from "./context-delta.ts";
import { createPolicySession, type ParentTakeoverScope } from "./policy.ts";
import { registerExecutionModeProvider } from "./execution-mode.ts";
import {
	createStructuralCatalog,
	recordStructuralCatalogRebuild,
	refreshStructuralCatalog,
	type StructuralCatalog,
	type StructuralCatalogInput,
} from "./structural-catalog.ts";
import { REJECTION_LOG_ENTRY_TYPE } from "./rejection-suppression.ts";
import { registerWorkerAuthorizationHandler } from "./worker-authorization.ts";
import { registerWorkerPolicySyncHandler } from "./worker-policy-sync.ts";
import { isWorkerRole, ORCHESTRATOR_ROLE, type OrchestratorRole } from "./role.ts";
import { isExplicitSkillUserSource } from "./skill-workflow.ts";
import { registerWorkspace, resolveWorkspaceToolExposure } from "./workspace-runtime.ts";
import { registerDelegationRuntime } from "./delegation-runtime.ts";
import { isReadOnlyWorkerToolRole } from "./delegation.ts";
import { registerWorklogRuntime } from "./worklog-runtime.ts";
import { readOpenTodos } from "./todo-state.ts";
import { runVerification, type VerificationExec, type VerificationOutcome } from "./verify.ts";
import {
	createLoopState,
	evaluateLoop,
	invocationLabel,
	loopBlockReason,
	loopSignature,
	recordCall,
	recordResult,
	resetLoopState,
	resetLoopTurn,
	LOOP_BLOCKS_PER_TURN,
} from "./loop.ts";

const GATE_REPORT_TYPE = "orchestrator-gate-report";
const GATE_CONTINUATION_TYPE = "orchestrator-gate-continuation";
const ADVISOR_NOTICE_TYPE = "orchestrator-advisor-notice";

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function toolResultText(content: unknown): string {
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		if (isRecord(block) && block.type === "text" && typeof block.text === "string") parts.push(block.text);
	}
	return parts.join(" ");
}

/** The text the model receives when the gate blocks a settlement. */
function continuationText(verdict: GateVerdict): string {
	const lines = ["The orchestration gate did not settle this run.", "", verdict.reason, ""];
	if (verdict.verification) {
		lines.push(`Verification (\`${verdict.verification.command}\`, ${verdict.verification.status}):`, "```");
		lines.push(verdict.verification.output || verdict.verification.summary);
		lines.push("```", "");
	}
	lines.push(
		"If you need the user's input to proceed, call `orchestrator_override` with reason `awaiting user: <question>`.",
		`Gate blocks used on this branch: ${verdict.attempts} of ${verdict.attemptCap}.`,
	);
	return lines.join("\n");
}

export default function orchestratorExtension(
	pi: ExtensionAPI,
	// A test seam, and nothing else: the role is a process-level fact, so the only
	// caller that overrides it is a test that needs the worker path without
	// mutating this process's environment after the module was loaded.
	deps: {
		role?: OrchestratorRole;
		subagentRole?: string;
		contextDeltaOptions?: Omit<ContextDeltaRuntimeOptions, "actor">;
		/** Shared typed capability registry for distributed fixture descriptors/classifiers. */
		capabilityRegistry?: CapabilityRegistry;
		/** Trusted parent role/mode profile used for central ceiling intersection. */
		policyRole?: string;
		policyMode?: "auto" | "plan" | "implement" | "review";
		policyModeSource?: "explicit" | "inferred" | "none";
		/** Trusted-user narrowing of the designated plan artifact root. */
		planArtifactRoot?: string;
	} = {},
) {
	/** A delegated worker reports and never acts; see the header. */
	const worker = isWorkerRole(deps.role ?? ORCHESTRATOR_ROLE);

	/** The loop breaker's config cache. One read per session, not per call. */
	let cachedConfig: { cwd: string; read: GateConfigRead } | null = null;
	const workspaceRootCache = new Map<string, string>();
	const resolveWorkspaceRoot = (cwd: string): string => {
		const cached = workspaceRootCache.get(cwd);
		if (cached !== undefined) return cached;
		let root = cwd;
		try {
			const out = execFileSync("git", ["rev-parse", "--show-toplevel"], {
				cwd,
				encoding: "utf8",
				stdio: ["ignore", "pipe", "ignore"],
				timeout: 2000,
			}).trim();
			if (out) root = out;
		} catch {
			root = cwd;
		}
		workspaceRootCache.set(cwd, root);
		return root;
	};
	/** A granted override, waiting for the next block. In-memory and one-shot: a
	 *  resume deliberately does not inherit it. */
	let pendingOverride: GateOverrideUse | null = null;
	/** True when `settle()` consumed `pendingOverride` during the current
	 *  `agent_before_settle` boundary so the delegation settle handler honors the
	 *  same override without sharing it with mid-run `tool_call` gates. */
	let overrideConsumedInSettle = false;
	let lastVerdict: GateVerdict | null = null;
	let lastLoopVerdict: LoopVerdict | null = null;
	/** The last consultation recorded on this branch, for `/gate`. */
	let lastAdvisor: AdvisorRecord | null = null;
	/**
	 * Settlement gate blocks recorded on this branch. Authoritative at the
	 * settlement boundary, which re-derives it from the branch.
	 */
	let attempts = 0;
	/**
	 * Mid-run loop-breaker blocks recorded on this branch, tracked separately
	 * from settlement gate attempts so loop blocks never exhaust the settlement
	 * gate budget.
	 */
	let loopAttempts = 0;
	const loop = createLoopState();

	/**
	 * The delegated runs this parent believes are live, with the status each
	 * reported. Rebuilt before the first settlement after a reload by
	 * `orchestrator:runs-snapshot`, then maintained from the run lifecycle events.
	 * A non-empty map is what makes an opted-in settlement PARK instead of
	 * spending an attempt on a turn that has nothing new to act on. The status is
	 * carried for the post-compaction snapshot, which names what is in flight;
	 * parking only asks whether the map is empty.
	 */
	const liveRuns = new Map<string, LiveRunStatus>();

	const consumePendingOverride = (): boolean => {
		if (!pendingOverride) return false;
		pendingOverride = null;
		return true;
	};
	const armOverride = (reason: string, source: "gate-command" | "orchestrator_override"): number => {
		const safeReason = redactSecrets(reason.replace(/\s+/g, " ").trim()).slice(0, 512);
		const at = Date.now();
		pendingOverride = { reason: safeReason, at };
		pi.appendEntry(GATE_OVERRIDE_ENTRY_TYPE, {
			version: GATE_VERSION,
			action: "grant",
			reason: safeReason,
			at,
			activatedBy: "user",
			scope: "soft-workflow",
			source,
		});
		return at;
	};

	// Producers close over this slot; delivery is registered last so every
	// before_agent_start producer has emitted before the runtime flushes in order.
	let contextDeltas: ContextDeltaRuntime | null = null;
	const emitDelta: ContextDeltaEmitter = (input) => contextDeltas?.publish(input) ?? null;

	// Parent and worker both reach the same central engine through this adapter.
	// Override consumption remains a soft delegation/gate concern, never authorization.
	const registry = deps.capabilityRegistry ?? createCapabilityRegistry();
	let structuralCatalog: StructuralCatalog | undefined;
	const policy = createPolicySession({
		actor: "parent",
		role: deps.policyRole,
		mode: deps.policyMode,
		modeSource: deps.policyModeSource,
		...(deps.planArtifactRoot !== undefined ? { planArtifactRoot: deps.planArtifactRoot } : {}),
		emitDelta,
		registry,
		getStructuralCatalog: () => structuralCatalog,
		onRejectionRecord: (record) => {
			try {
				pi.appendEntry?.(REJECTION_LOG_ENTRY_TYPE, record);
			} catch {
				// Persistence is diagnostic and never changes an authorization decision.
			}
		},
	});
	if (!worker) {
		const unregisterWorkerAuthorization = registerWorkerAuthorizationHandler(
			(info, ctx) => policy.authorizeWorkerGrant(info, ctx),
			pi,
		);
		const unregisterWorkerPolicySync = registerWorkerPolicySyncHandler(
			(info, ctx) => policy.syncWorkerPolicy(info, ctx),
			pi,
		);
		const unregisterExecutionModeProvider = registerExecutionModeProvider(
			() => policy.getExecutionMode(),
			pi,
		);
		pi.on("session_shutdown", () => {
			unregisterWorkerAuthorization();
			unregisterWorkerPolicySync();
			unregisterExecutionModeProvider();
		});
	}

	const sendGateReport = (content: string): void => {
		pi.sendMessage(
			{ customType: GATE_REPORT_TYPE, content: redactSecrets(content), display: true },
			{ triggerTurn: false },
		);
	};
	/** `/gate` is dispatched through the input hook, not a registered command:
	 *  Pi runs registered commands before input hooks, so a command handler
	 *  cannot distinguish trusted user input from extension `sendUserMessage`. */
	const handleGateInput = (
		event: { text?: unknown; source?: unknown },
		ctx: Pick<ExtensionContext, "isProjectTrusted">,
	): { action: "handled" } | undefined => {
		const text = typeof event.text === "string" ? event.text.trim() : "";
		if (!/^\/gate(?:\s|$)/u.test(text)) return undefined;
		if (!isExplicitSkillUserSource(event.source)) {
			sendGateReport(
				"Gate commands are user-only; extension or agent input cannot display status or activate overrides.",
			);
			return { action: "handled" };
		}
		const trimmedArgs = text.slice("/gate".length).trim();
		if (/^override(?:\s|$)/u.test(trimmedArgs)) {
			if (worker) {
				sendGateReport("Override refused: delegated workers report and never activate overrides.");
				return { action: "handled" };
			}
			const trusted = typeof ctx.isProjectTrusted === "function" ? ctx.isProjectTrusted() : true;
			if (!trusted) {
				sendGateReport("Override refused in an untrusted project; no authority changed.");
				return { action: "handled" };
			}
			const reasonRaw = trimmedArgs.slice("override".length).trim();
			const safeReason = redactSecrets(reasonRaw.replace(/\s+/g, " ").trim()).slice(0, 512);
			if (!safeReason) {
				sendGateReport("Usage: /gate override <reason>. No override recorded.");
				return { action: "handled" };
			}
			armOverride(safeReason, "gate-command");
			sendGateReport(
				`Explicit user activation recorded for one-shot soft workflow override: ${safeReason}. It applies to the next soft workflow/settlement gate only; central authorization, hard-host, mode, repo, role, worker, and locked-skill ceilings still apply.`,
			);
			return { action: "handled" };
		}
		const json = trimmedArgs === "--json";
		if (lastVerdict === null && lastLoopVerdict === null && lastAdvisor === null) {
			sendGateReport("No settlement gate decision has been recorded in this session yet.");
			return { action: "handled" };
		}
		let content: string;
		if (json) {
			content = JSON.stringify({ verdict: lastVerdict, loop: lastLoopVerdict, advisor: lastAdvisor }, null, 2);
		} else {
			const parts: string[] = [];
			if (lastVerdict) parts.push(formatVerdict(lastVerdict));
			if (lastLoopVerdict) parts.push(formatLoopVerdict(lastLoopVerdict));
			if (lastAdvisor) parts.push(formatAdvisorRecord(lastAdvisor));
			content = parts.join("\n\n");
		}
		sendGateReport(content);
		return { action: "handled" };
	};

	// Registered first on purpose: pi stops at the first `tool_call` handler
	// that blocks, so a reserved path or capability/skill policy must refuse the
	// call before delegation-runtime or the loop breaker acts on it.
	registerWorkspace(pi);
	pi.on("input", async (event, ctx) => handleGateInput(event, ctx));
	if (!worker) {
		pi.on("input", async (event, ctx) => {
			initializeParentStructuralCatalog();
			// `/permissions` and `/mode` are dispatched here, not as registered extension
			// commands: Pi executes registered commands before input hooks, so a
			// command handler would not see the trusted user input source.
			const modeResult = await policy.handleModeInput(event, ctx, pi);
			if (modeResult) return modeResult;
			const permissionsResult = await policy.handlePermissionsInput(event, ctx, pi);
			if (permissionsResult) return permissionsResult;
			return await policy.handleInput(event, ctx, pi);
		});
		// R6 skill locks and central R7 hard denies run FIRST so they always block
		// immediately before delegation-runtime or the loop breaker.
		pi.on("tool_call", async (event) => {
			return policy.evaluateInvariants(event);
		});
	}
	const delegation = registerDelegationRuntime(pi, {
		isDelegatedWorker: worker,
		...(deps.subagentRole !== undefined ? { subagentRole: deps.subagentRole } : {}),
		getProjectVerificationCommand: () => cachedConfig?.read.config.verification?.command ?? null,
		hasLiveRuns: () => liveRuns.size > 0,
		getLiveRunIds: () => [...liveRuns.keys()],
		isParked: () => parked,
		shouldParkOnLiveRuns: (ctx) => {
			const trusted = ctx.isProjectTrusted();
			const cfg = trusted ? cachedConfigAt(ctx.cwd) : DEFAULT_GATE_CONFIG;
			return cfg.block.waitForSubagents;
		},
		parkForLiveRuns: () => {
			if (liveRuns.size > 0) parked = true;
		},
		consumeOverride: consumePendingOverride,
		consumeSettleOverride: () => {
			if (overrideConsumedInSettle) return true;
			return consumePendingOverride();
		},
		hasSettleOverride: () => overrideConsumedInSettle || pendingOverride !== null,
		isPolicyBlocked: (event) => policy.wasBlocked(event),
		emitDelta,
	});
	if (!worker) {
		// Central R8 + R10 authorization runs AFTER delegation-runtime's synchronous
		// checks so we never prompt on commands delegation already rejected. Unlike
		// the legacy shell-only hook, this adapter classifies every tool/integration.
		pi.on("tool_call", async (event, ctx) => {
			if (policy.wasBlocked(event) || delegation.wasBlocked(event)) return;
			initializeParentStructuralCatalog();
			const result = await policy.evaluateCapabilities(event, ctx);
			if (!result && !policy.wasBlocked(event)) policy.noteParentTakeoverExecution();
			return result;
		});
	}
	const worklog = registerWorklogRuntime(pi, {
		isDelegatedWorker: worker,
		...(deps.subagentRole !== undefined ? { subagentRole: deps.subagentRole } : {}),
		emitDelta,
	});
	/** True from a parked settlement until the wake it earns. In-memory only: a
	 *  reload rebuilds the live set, not the fact that a particular turn parked, so
	 *  a child that finished during the reload produces no wake. The next
	 *  settlement sees the empty set and blocks normally rather than waking late. */
	let parked = false;
	/** Runs that reached a terminal state after the park, named in the wake. */
	const finishedWhileParked = new Set<string>();

	/**
	 * Wake a parked parent exactly once, after its last live run settles. This is
	 * the only place `triggerTurn` is used by this extension: a normal completion
	 * notice must stay non-waking, but a parent that parked has no turn of its own
	 * left to receive it otherwise.
	 */
	const wakeParkedParent = (finished: string[]): void => {
		parked = false;
		const named = finished.length > 0 ? finished.join(", ") : "the delegated run";
		pi.sendMessage(
			{
				customType: "orchestrator-resume",
				content: `The last live delegated run finished (${named}); no delegated runs remain. You parked this settlement while it was still running, so collect the result with subagent_status and continue the work.`,
				display: true,
			},
			{ triggerTurn: true, deliverAs: "followUp" },
		);
	};

	// Registered at factory load, before any session event: the subagent factory's
	// reload snapshot is published from its `session_start`, and every factory is
	// evaluated before those handlers run. The initial set is therefore rebuilt
	// before this parent's first settlement, whatever the discovery order.
	subscribeOrchestrationEvent(pi, ORCHESTRATION_EVENTS.runStarted, (payload) => {
		liveRuns.set(payload.runId, payload.status);
	});
	subscribeOrchestrationEvent(pi, ORCHESTRATION_EVENTS.runSettled, (payload) => {
		liveRuns.delete(payload.runId);
		if (!parked) return;
		finishedWhileParked.add(payload.runId);
		payload.claimWake?.();
		if (liveRuns.size > 0) return;
		const finished = [...finishedWhileParked];
		finishedWhileParked.clear();
		wakeParkedParent(finished);
	});
	subscribeOrchestrationEvent(pi, ORCHESTRATION_EVENTS.runsSnapshot, (payload) => {
		liveRuns.clear();
		for (const run of payload.runs) liveRuns.set(run.runId, run.status);
	});
	// An aborted run never reaches `agent_before_settle`, so a park from an earlier
	// settlement can outlive the turn it was protecting. Clearing it on abort means
	// a child that finishes later does not pull the user back into a run they chose
	// to stop.
	pi.on("agent_settled", (event) => {
		const takeoverCompletion = !worker ? policy.finishParentTakeoverScope() : undefined;
		if (takeoverCompletion) {
			publishOrchestrationEvent(pi, ORCHESTRATION_EVENTS.parentTakeoverCompleted, takeoverCompletion);
		}
		overrideConsumedInSettle = false;
		if (!event.aborted) return;
		parked = false;
		finishedWhileParked.clear();
	});

	/**
	 * Register the override tool on demand.
	 *
	 * A registered tool's declaration rides on every request, so a report-only
	 * project should not pay for the escape hatch from a block it cannot get. The
	 * registration happens at `session_start` for a config that opts into action,
	 * and again at a settlement boundary — pi allows `registerTool` after startup
	 * and refreshes the tool list immediately, which covers a config added
	 * mid-session. Idempotent, so the second path is free.
	 */
	let overrideToolRegistered = false;
	let appliedOverrideExposure: ToolExposure | undefined;
	const registerOverrideTool = (canAct: boolean): void => {
		// A worker never acts, so it must never get the escape hatch from a block.
		if (worker) return;
		if (!canAct) return; // never offer an escape hatch in a project the gate will not act in
		let exposure: ToolExposure | undefined;
		try {
			if (typeof pi.getActiveTools === "function") {
				exposure = resolveWorkspaceToolExposure(pi.getActiveTools());
			}
		} catch (error) {
			console.error(
				`[orchestrator] could not resolve override tool exposure: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		if (overrideToolRegistered && appliedOverrideExposure === exposure) return;
		const wasDirect = overrideToolRegistered && appliedOverrideExposure === undefined;
		overrideToolRegistered = true;
		appliedOverrideExposure = exposure;
		const definition = {
			name: GATE_OVERRIDE_TOOL,
			label: "Orchestration override",
			description:
				"Request explicit user activation for a one-shot soft workflow override of the next orchestration gate or loop-breaker block (session-only, audited with reason).",
			promptSnippet: "Request user activation for a one-shot soft workflow override",
			promptGuidelines: [
				"Call only when a soft workflow gate block is wrong for deliberate iteration; explicit user confirmation is required and every authorization/hard-host/mode/repo/role/worker/skill ceiling still applies.",
			],
			parameters: Type.Object({
				reason: Type.String({
					description: "Non-empty reason why the soft workflow block is overridden.",
				}),
			}),
			async execute(
				_toolCallId: string,
				params: Record<string, unknown>,
				_signal?: unknown,
				_onUpdate?: unknown,
				ctx?: ExtensionContext,
			) {
				const reason = String(params.reason ?? "").trim();
				if (!reason) {
					throw new Error("orchestrator_override needs a non-empty reason; it is recorded so an override is auditable");
				}
				const safeReason = redactSecrets(reason.replace(/\s+/g, " ").trim()).slice(0, 512);
				const notActivated = (message: string) => {
					try {
						ctx?.ui?.notify?.(message, "warning");
					} catch {
						// User visibility is best-effort and never authority.
					}
					return {
						content: [{ type: "text" as const, text: message }],
						details: { activated: false, reason: safeReason, scope: "soft-workflow", activatedBy: "none" },
					};
				};
				if (typeof ctx?.isProjectTrusted === "function" && !ctx.isProjectTrusted()) {
					return notActivated(
						"Override not activated: untrusted project. No authority changed; authorization ceilings still apply.",
					);
				}
				if (!ctx?.hasUI || typeof ctx.ui?.confirm !== "function") {
					return notActivated(
						"Override not activated: explicit user confirmation is required. Ask the user to run /gate override <reason>; no authority changed and authorization ceilings still apply.",
					);
				}
				let approved = false;
				try {
					approved = await ctx.ui.confirm(
						"Activate one-shot soft workflow override?",
						`Reason: ${safeReason}\n\nThis bypasses only the next soft workflow/settlement gate block. Central authorization, hard-host protections, explicit mode/repo/role/worker ceilings, and locked user-only skills still apply. Activation is audited.`,
					);
				} catch {
					approved = false;
				}
				if (!approved) {
					return notActivated(
						"Override not activated: explicit user confirmation was declined; no authority changed and authorization ceilings still apply.",
					);
				}
				const at = armOverride(safeReason, "orchestrator_override");
				return {
					content: [
						{
							type: "text" as const,
							text: `Override activated by explicit user confirmation for the next soft workflow gate block: ${safeReason}. It is consumed once and applies to this session only; authorization ceilings still apply.`,
						},
					],
					details: { activated: true, reason: safeReason, at, activatedBy: "user", scope: "soft-workflow" },
				};
			},
		};
		pi.registerTool(exposure ? { ...definition, exposure } : definition);
		if (wasDirect && exposure === "codemode" && typeof pi.getActiveTools === "function" && typeof pi.setActiveTools === "function") {
			const retargetedNames = new Set([GATE_OVERRIDE_TOOL]);
			pi.setActiveTools(pi.getActiveTools().filter((name) => !retargetedNames.has(name)));
		}
	};

	const cachedConfigAt = (cwd: string): GateConfig => {
		if (cachedConfig?.cwd !== cwd) cachedConfig = { cwd, read: readGateConfig(cwd) };
		return cachedConfig.read.config;
	};

	const warnedUntrustedConfigKeys = new Set<string>();
	const checkedUntrustedToolCallKeys = new Set<string>();
	const untrustedWarnKey = (ctx: ExtensionContext): string => {
		let sessionId = "";
		try {
			sessionId = ctx.sessionManager?.getSessionId?.() ?? "";
		} catch {
			sessionId = "";
		}
		return `${sessionId}\0${ctx.cwd}`;
	};
	const warnIfUntrustedConfigIgnored = (ctx: ExtensionContext): void => {
		if (worker) return;
		if (ctx.isProjectTrusted()) return;
		const key = untrustedWarnKey(ctx);
		if (warnedUntrustedConfigKeys.has(key)) return;
		if (!existsSync(gateConfigPath(ctx.cwd))) return;
		warnedUntrustedConfigKeys.add(key);
		ctx.ui?.notify?.(
			`.pi/${GATE_CONFIG_BASENAME} is ignored because this project is untrusted.`,
			"warning",
		);
	};

	const reconstructState = (ctx: ExtensionContext): void => {
		warnIfUntrustedConfigIgnored(ctx);
		const branch = ctx.sessionManager.getBranch();
		const state = reconstructGateState(branch);
		lastVerdict = state.lastVerdict;
		lastLoopVerdict = state.lastLoopVerdict;
		// Read from the branch, not remembered: a resume must see the consultations
		// this branch already paid for, and the budget and cooldown are derived
		// from them.
		lastAdvisor = readAdvisorState(branch).last;
		attempts = state.attempts;
		loopAttempts = state.loopAttempts;
		// One config read per session boundary: the loop breaker and the override
		// tool both need to know, before the first tool call, whether this project
		// opted into anything.
		const trusted = ctx.isProjectTrusted();
		cachedConfig = trusted
			? { cwd: ctx.cwd, read: readGateConfig(ctx.cwd) }
			: { cwd: ctx.cwd, read: { config: DEFAULT_GATE_CONFIG, source: "default" } };
		const shouldRegisterOverride =
			(trusted && (gateConfigCanAct(cachedConfig.read.config) || delegation.isEnforcing())) ||
			delegation.hasPendingGate() ||
			delegation.hasAnyPendingGate();
		if (shouldRegisterOverride) {
			registerOverrideTool(true);
		}
		pendingOverride = null;
		overrideConsumedInSettle = false;
		parked = false;
		finishedWhileParked.clear();
		resetLoopState(loop);
		if (!worker) {
			policy.reconstruct(ctx);
		}
	};

	pi.on("session_start", async (_event, ctx) => reconstructState(ctx));
	pi.on("session_tree", async (_event, ctx) => reconstructState(ctx));
	// The per-turn cap is a turn concept; pi fires `turn_start` before any tool
	// call of the turn, and `agent_start` as a second, idempotent reset.
	pi.on("turn_start", async () => resetLoopTurn(loop));
	pi.on("agent_start", async () => resetLoopTurn(loop));

	// --- Optional model compaction & post-compaction snapshot ---------------

	const buildCurrentCompactSnapshot = async (ctx: ExtensionContext) => {
		const branch = ctx.sessionManager.getBranch();
		const gate = reconstructGateState(branch);
		const advisorState = readAdvisorState(branch);
		const todos = await readOpenTodos(ctx.cwd);

		// The config supplies the advisor budget and, when the branch holds no
		// verdict yet, the attempt cap. An unreadable config is not an error here:
		// the snapshot is context repair, so the branch-derived sections are still
		// worth sending without it.
		let config: GateConfig | null = null;
		try {
			config = cachedConfigAt(ctx.cwd);
		} catch {
			config = null;
		}
		// An untrusted project's advisor key is ignored entirely (see `advise`), so
		// reporting a budget the advisor would never spend would be misleading.
		const advisorConfig = ctx.isProjectTrusted() ? config?.advisor ?? null : null;

		const activeWorklog = worklog.getActiveRun();
		return buildCompactSnapshot({
			goal: null,
			openTodos: todos.todos,
			gate: {
				attempts: gate.attempts,
				attemptCap: gate.lastVerdict?.attemptCap ?? config?.attemptCap ?? 0,
				blocked: gate.blockedConditions.map((kind) => ({
					kind,
					evidence: gate.blockedEvidence[kind] ?? null,
				})),
				lastReason: gate.lastVerdict?.reason ?? null,
			},
			liveRuns: [...liveRuns].map(([runId, status]) => ({ runId, status })),
			advisor: advisorConfig
				? {
						budget: advisorConfig.budget,
						attempts: advisorState.attempts,
						consumedKeys: advisorState.consumedKeys,
					}
				: null,
			worklog: activeWorklog ? { runId: activeWorklog.runId, todoTag: activeWorklog.todoTag } : null,
		});
	};

	const resolveCompactionModelTarget = (ctx: ExtensionContext): { provider: string; model: string } | null => {
		if (!ctx.isProjectTrusted()) return null;
		try {
			const override = cachedConfigAt(ctx.cwd).compaction;
			if (override?.provider && override?.model) {
				return { provider: override.provider, model: override.model };
			}
		} catch {
			// Unreadable config must not select an implicit model.
		}
		// Compaction is strictly opt-in: only explicit compaction.provider/model
		// enables it. No explore-role or other implicit fallback.
		return null;
	};

	/**
	 * Offload compaction summarization only to an explicitly configured
	 * `compaction.provider`/`compaction.model` pair, incorporating active orchestrator state.
	 * Without one, or on any failure (missing model, missing complete API, abort,
	 * empty summary, or thrown error), return `undefined` so Pi's built-in
	 * compaction proceeds.
	 */
	pi.on("session_before_compact", async (event, ctx) => {
		try {
			if (event.signal?.aborted) return;
			const registry = ctx.modelRegistry;
			if (!registry || typeof registry.find !== "function" || typeof registry.complete !== "function") {
				return;
			}

			const target = resolveCompactionModelTarget(ctx);
			if (!target) return;
			const { provider, model: modelId } = target;
			const cheapModel = registry.find(provider, modelId);
			if (!cheapModel) return;

			const preparation = event.preparation;
			if (!preparation || typeof preparation.firstKeptEntryId !== "string") return;
			const messagesToSummarize = Array.isArray(preparation.messagesToSummarize)
				? preparation.messagesToSummarize
				: [];
			const turnPrefixMessages = Array.isArray(preparation.turnPrefixMessages)
				? preparation.turnPrefixMessages
				: [];
			const allMessages = [...messagesToSummarize, ...turnPrefixMessages];
			// Sanitize while message content is still structured. Serializing first
			// adds escape layers which can hide credential keys from a text scan.
			const sanitizedMessages = sanitizeStructuredValue(allMessages) as typeof allMessages;
			const conversationText = serializeConversation(convertToLlm(sanitizedMessages));

			let snapshotText = "";
			try {
				const snapshot = await buildCurrentCompactSnapshot(ctx);
				if (!snapshot.empty) snapshotText = snapshot.text;
			} catch {
				// Snapshot is best-effort; continue summarizing the conversation.
			}

			const previousContext = preparation.previousSummary
				? `\n\nPrevious session summary for context:\n${redactSecrets(preparation.previousSummary)}`
				: "";
			const customFocus = event.customInstructions
				? `\n\nAdditional compaction instructions:\n${redactSecrets(event.customInstructions)}`
				: "";
			const orchestratorContext = snapshotText
				? `\n\nActive orchestrator state (preserve key goals, open todos, gate blocks, live runs, and worklog tags):\n${snapshotText}`
				: "";

			const summaryMessages = [
				{
					role: "user" as const,
					content: [
						{
							type: "text" as const,
							// Custom compaction bypasses context-delta delivery. Redact the complete
							// request here so every conversation and instruction source is covered.
							text: redactSecrets(`You are a conversation summarizer. Create a concise, accurate summary of this conversation that captures:${previousContext}${customFocus}${orchestratorContext}

1. The main goals and objectives discussed
2. Key decisions made and their rationale
3. Important code changes, file modifications, or technical details
4. Current state of any ongoing work (including open todos, gate state, and active runs)
5. Any blockers, issues, or open questions
6. Next steps that were planned or suggested

Format the summary as structured markdown with clear sections.

<conversation>
${conversationText}
</conversation>`),
						},
					],
					timestamp: Date.now(),
				},
			];

			const response = await registry.complete(
				cheapModel,
				{ messages: summaryMessages },
				{
					maxTokens: 8192,
					signal: event.signal,
					cacheRetention: "none",
					sessionId: randomUUID(),
				},
			);

			if (event.signal?.aborted) return;
			if (!isRecord(response)) return;
			if (response.stopReason === "aborted" || response.stopReason === "error") return;

			const rawSummary = Array.isArray(response.content)
				? response.content
						.filter(
							(c): c is { type: "text"; text: string } =>
								isRecord(c) && c.type === "text" && typeof c.text === "string",
						)
						.map((c) => c.text)
						.join("\n")
						.trim()
				: "";
			// Pi persists the returned summary as the compaction entry. Do not let a
			// provider echo credentials from the request into that audit record.
			const summary = redactSecrets(rawSummary);
			if (!summary) return;

			if (isRecord(response.usage) && typeof pi.appendUsage === "function") {
				try {
					pi.appendUsage({
						kind: "compaction",
						provider: typeof cheapModel.provider === "string" ? cheapModel.provider : provider,
						model: typeof cheapModel.id === "string" ? cheapModel.id : modelId,
						usage: response.usage as unknown as Parameters<typeof pi.appendUsage>[0]["usage"],
						note: "orchestrator cheap-model compaction",
					});
				} catch {
					// Usage accounting must never block compaction.
				}
			}

			return {
				compaction: {
					summary,
					firstKeptEntryId: preparation.firstKeptEntryId,
					tokensBefore: preparation.tokensBefore,
				},
			};
		} catch {
			return;
		}
	});

	/**
	 * Re-surface the orchestrator's state to the model after a *successful*
	 * compaction.
	 *
	 * The gate's and the advisor's state is branch-derived, and `getBranch()` at
	 * `session_compact` still holds the pre-compaction ancestors, so nothing has
	 * to be stashed: the readers are called exactly as `/gate` and the next
	 * settlement call them. Only the model's context lost the state, and one
	 * `custom_message` repairs it.
	 *
	 * `display: false` is deliberate. A `custom_message` enters the model's context
	 * either way; this is bookkeeping the human did not write, not a transcript
	 * message. `triggerTurn: false` because a compaction must not start a turn of
	 * its own. A failure is a different event (`session_compact_failed`), which
	 * this extension does not handle at all: a failed or cancelled compaction sends
	 * nothing.
	 */
	pi.on("session_compact", async (_event, ctx) => {
		try {
			// Pi replaced the conversation structure. Record that unavoidable rebuild
			// before restoring a bounded snapshot as a new, deduplicated delta.
			contextDeltas?.rebuild({ reason: "sdk-compaction" });
			if (!worker) policy.syncExecutionModeDelta(true);
			const currentSkillWorkflow = policy.getCurrentSkillWorkflow();
			if (currentSkillWorkflow) {
				emitDelta({
					kind: "skill",
					payload: {
						skill: currentSkillWorkflow.skillId,
						skillId: currentSkillWorkflow.skillId,
						workflowId: currentSkillWorkflow.workflowId,
						state: currentSkillWorkflow.state,
						activatedBy: currentSkillWorkflow.activatedBy,
						action: "compaction-restore",
					},
				});
			}
			const snapshot = await buildCurrentCompactSnapshot(ctx);
			if (contextDeltas) {
				if (!snapshot.empty) {
					emitDelta({ kind: "progress", payload: { source: "compaction", text: snapshot.text } });
				}
				// Flush even when the optional snapshot is empty: pending permission and
				// restored mode are required by the next automatic continuation.
				contextDeltas.flush(ctx);
				return;
			}
			if (snapshot.empty) return;
			pi.sendMessage(
				{
					customType: ORCHESTRATOR_CUSTOM_TYPES.compactSnapshot,
					content: snapshot.text,
					display: false,
				},
				{ triggerTurn: false },
			);
		} catch (error) {
			ctx.ui.notify(
				`orchestrator snapshot: ${error instanceof Error ? error.message : String(error)}`,
				"warning",
			);
		}
	});

	// --- The advisor -------------------------------------------------------

	/**
	 * Record the consultation's usage against the session, so `/session` totals
	 * include what the second opinion cost (R37: it is a model call like any
	 * other, not a hidden one). Uses Pi 1.8.0+'s public `pi.appendUsage()`
	 * and skips gracefully when absent on minimal test stubs. The advisor's
	 * own session entry always carries the same numbers.
	 */
	const recordAdvisorUsage = (record: AdvisorRecord): void => {
		if (!record.called || !record.usage) return;
		if (typeof pi.appendUsage !== "function") return;
		try {
			pi.appendUsage({
				kind: "advisor",
				provider: record.model.provider,
				model: record.model.model,
				usage: toPiUsage(record.usage),
				note: "orchestrator advisor consultation",
			});
		} catch {
			// Usage accounting must never be the reason a run fails to start.
		}
	};

	/**
	 * One consultation at run start, when the branch holds an unanswered trigger.
	 *
	 * `before_agent_start` is the only seam at which a prompt section can still
	 * change the request: pi applies prompt options once per prompt, and a
	 * settlement-boundary continuation reuses them. The trigger is read from the
	 * branch because that is what was committed — the `gate-decided` event fires
	 * before commit and may describe a dropped proposal.
	 */
	const advise = async (
		event: { systemPromptOptions?: { sections?: Record<string, string> } },
		ctx: ExtensionContext,
	): Promise<void> => {
		// A delegated worker reports and never acts, exactly like the gate: the
		// parent owns the run's decisions, and its spend.
		if (worker) return;
		// The advisor is a model call configured by a committed file. In a project
		// pi has never trusted that file came from whoever wrote the repository, so
		// its advisor key is ignored entirely: no call, no entry, no section.
		if (!ctx.isProjectTrusted()) {
			warnIfUntrustedConfigIgnored(ctx);
			return;
		}

		let config: GateConfig;
		try {
			// Cached: one config read per session, not per prompt.
			config = cachedConfigAt(ctx.cwd);
		} catch {
			return;
		}
		const advisor = config.advisor;
		if (!advisor) return;

		const branch = ctx.sessionManager.getBranch();
		const state = readAdvisorState(branch);
		const match = detectAdvisorTrigger({ branch, config: advisor, consumedKeys: state.consumedKeys });
		if (!match) return;
		if (advisorSkipReason({ state, config: advisor, now: Date.now() }) !== null) return;

		const todos = await readOpenTodos(ctx.cwd);
		const digest = buildAdvisorDigest({
			trigger: match.trigger,
			gate: match.gate,
			loop: match.loop,
			goal: null,
			openTodos: todos.todos,
			edits: scanEditVerification(branch, {
				verificationCommand: config.verification?.command ?? null,
				successPattern: config.verification?.successPattern ?? null,
			}),
			redact: advisor.redact,
		});
		const call = await consultAdvisor({
			registry: ctx.modelRegistry,
			config: advisor,
			digest,
			signal: ctx.signal,
			sessionId: ctx.sessionManager.getSessionId(),
		});
		const record: AdvisorRecord = {
			version: ADVISOR_VERSION,
			at: Date.now(),
			trigger: match.trigger,
			// The model that answered, and the primary a fallback replaced: one record
			// is one attempt, so the budget counts the consultation, not the calls.
			model: call.model,
			fallbackFrom: call.fallbackFrom,
			called: call.called,
			status: call.status,
			// Provider-controlled text remains untrusted at the persistence and
			// delivery boundary, even if a call path changes its own filtering.
			reason: redactSecrets(call.reason),
			verdict: call.verdict === null ? null : redactSecrets(call.verdict),
			usage: call.usage,
			digest,
			latencyMs: call.latencyMs,
		};
		lastAdvisor = record;
		pi.appendEntry(ADVISOR_ENTRY_TYPE, record);
		recordAdvisorUsage(record);

		if (record.status === "ok" && record.verdict) {
			// The advisor record remains authoritative. Only its bounded model-facing
			// rendering is produced here, as an append-only progress delta.
			emitDelta({
				kind: "progress",
				deltaId: `advisor:${record.trigger.kind}:${record.trigger.key}`,
				payload: {
					source: "advisor",
					trigger: { kind: record.trigger.kind, key: record.trigger.key },
					model: record.model,
					text: formatAdvisorSection(record),
				},
			});
			return;
		}

		// A refusal or a failed call is surfaced, never a silent skip: the reason
		// names the provider or the error, and the entry above keeps it auditable.
		pi.sendMessage(
			{
				customType: ADVISOR_NOTICE_TYPE,
				content: `The orchestration advisor made no consultation: ${record.reason}`,
				display: true,
			},
			{ triggerTurn: false },
		);
	};

	pi.on("before_agent_start", async (event, ctx) => {
		if (!worker) {
			initializeParentStructuralCatalog();
			const custom = event as {
				messageType?: string;
				message?: { customType?: string; details?: { takeover?: ParentTakeoverScope } };
				systemPromptOptions?: { selectedTools?: string[] };
			};
			const takeover =
				custom.messageType === "custom" && custom.message?.customType === PARENT_TAKEOVER_MESSAGE_TYPE
					? custom.message.details?.takeover
					: undefined;
			policy.beginParentTakeoverScope(takeover);
			if (custom.systemPromptOptions && Array.isArray(custom.systemPromptOptions.selectedTools) && structuralCatalog) {
				const hiddenTools = new Set(
					structuralCatalog.hidden
						.filter((entry) => entry.kind === "tool")
						.map((entry) => entry.id),
				);
				if (hiddenTools.size > 0) {
					custom.systemPromptOptions.selectedTools = custom.systemPromptOptions.selectedTools.filter(
						(name) => !hiddenTools.has(name),
					);
				}
			}
			policy.syncExecutionModeDelta();
			const trusted = ctx.isProjectTrusted();
			try {
				const config = trusted ? cachedConfigAt(ctx.cwd) : DEFAULT_GATE_CONFIG;
				const shouldRegisterOverride =
					(trusted && (gateConfigCanAct(config) || delegation.isEnforcing())) ||
					delegation.hasPendingGate() ||
					delegation.hasAnyPendingGate();
				if (
					shouldRegisterOverride ||
					(overrideToolRegistered &&
						(trusted || delegation.hasPendingGate() || delegation.hasAnyPendingGate()))
				) {
					registerOverrideTool(true);
				}
			} catch {
				// An unreadable config is reported at settlement.
			}
		}
		try {
			await advise(event, ctx);
		} catch (error) {
			// A second opinion is a convenience. A failure to prepare one must never
			// stop the run that is about to start.
			ctx.ui.notify(
				`orchestrator advisor: ${error instanceof Error ? error.message : String(error)}`,
				"warning",
			);
		}
	});

	// --- The settlement boundary -------------------------------------------

	const settle = async (
		event: { entries?: unknown[]; outcome?: unknown },
		ctx: ExtensionContext,
	): Promise<{ entries: unknown[]; continue?: boolean }> => {
		overrideConsumedInSettle = false;
		const trusted = ctx.isProjectTrusted();
		const branch = ctx.sessionManager.getBranch();
		// Fresh per boundary, not cached when trusted: a run may last minutes and a
		// project may correct its config mid-session. Untrusted projects ignore
		// repo config entirely and fall back to the defaults.
		const configRead: GateConfigRead = trusted
			? readGateConfig(ctx.cwd)
			: { config: DEFAULT_GATE_CONFIG, source: "default" };
		cachedConfig = { cwd: ctx.cwd, read: configRead };
		const config: GateConfig = configRead.config;
		const shouldRegisterOverride =
			(trusted && (gateConfigCanAct(config) || delegation.isEnforcing())) ||
			delegation.hasPendingGate() ||
			delegation.hasAnyPendingGate();
		if (shouldRegisterOverride) registerOverrideTool(true);
		const state = reconstructGateState(branch);
		attempts = state.attempts;
		lastVerdict = state.lastVerdict ?? lastVerdict;
		lastLoopVerdict = state.lastLoopVerdict ?? lastLoopVerdict;

		const child = worker;
		const outcome = String(event.outcome ?? "unknown");
		const unevaluated: string[] = [];
		if (configRead.warning) unevaluated.push(`config: ${configRead.warning}`);

		const todos = await readOpenTodos(ctx.cwd);
		if (todos.error) unevaluated.push(`todos: ${todos.error}`);

		/**
		 * Why blocking is not even attempted. An unevaluable condition fails open
		 * (reported as unknown); these three are certainties, and each is said out
		 * loud so a reader of the verdict can tell "nothing was open" from "the gate
		 * could not act here".
		 */
		let suppressed: string | null = null;
		if (child) {
			suppressed =
				"this is a delegated worker session (PI_ORCHESTRATOR_ROLE=worker, PI_SUBAGENT_CHILD=1, or the legacy PI_TMUX_SUBAGENT_CHILD=1): the gate reports and never blocks, because the parent owns the decision";
		} else if (!trusted) {
			warnIfUntrustedConfigIgnored(ctx);
			// The verification command comes from a committed project file. This
			// extension ships as a user-level package, so it also loads in a checkout
			// pi has never trusted; running that checkout's command at settlement
			// would be arbitrary code execution from a cloned repository.
			suppressed =
				"this project is not trusted, so the gate neither runs the command in its config nor blocks the run";
		} else if (outcome !== "completed") {
			suppressed = `the run ended as "${outcome}"; pi suppresses continuations after an error or abort, so the gate reports only`;
		}
		// Do NOT consult `event.context.canContinue` here. pi builds that snapshot
		// from the drafts proposed BEFORE this handler runs, and on a normal
		// completed run it is false because the last message is the assistant's.
		// The gate's own `custom_message` draft is what makes the next request
		// continuable; treating the pre-draft snapshot as final suppressed every
		// real block. pi validates the post-commit proposal itself and reports an
		// invalid continuation instead of trapping the run.

		const edits = scanEditVerification(branch, {
			verificationCommand: config.verification?.command ?? null,
			successPattern: config.verification?.successPattern ?? null,
		});
		const workspaceRoot = resolveWorkspaceRoot(ctx.cwd);
		const editsInWorkspace = hasEditsInWorkspace(edits.editedFiles, workspaceRoot);
		const failure = scanFailures(branch);

		const policy: GateBlockPolicy = {
			kinds: [],
			alreadyBlocked: state.blockedConditions,
			alreadyBlockedEvidence: state.blockedEvidence,
		};
		if (!suppressed) {
			if (config.block.openTodos) policy.kinds.push("todos");
			if (config.block.repeatedFailure) policy.kinds.push("failure");
			if (config.verification && (edits.editsThisRun ?? 0) > 0 && editsInWorkspace) policy.kinds.push("verification");
		}

		const spec = config.verification;
		// Re-run when the files under verification changed: the same evidence that
		// already ran does not need a second command, but a new edit does, or the
		// gate would keep blocking on an unverified state it never rechecked.
		const verificationEvidence = `${[...edits.editedFiles].sort().join(",")}#${edits.editResults ?? 0}`;
		const verificationAlreadyBlockedForEvidence =
			state.blockedConditions.includes("verification") && state.blockedEvidence.verification === verificationEvidence;
		// A repeated block on the same evidence did not re-run the command, but the
		// reader still needs its last outcome: "verification failed (exit 1)" is
		// evidence, "edits without verification" is a weaker rewrite of the same
		// state after the second block.
		const carriedVerification = verificationAlreadyBlockedForEvidence ? state.lastVerdict?.verification ?? null : null;
		// A live delegated run means the work is not finished, so a block would ask
		// the model to act on information it does not have yet. Its outcome would be
		// discarded by the park, so the command is not run: the next settlement,
		// after the run settles, runs it once and acts on the result.
		const waitForSubagents = config.block.waitForSubagents;
		const parkingWhileLive = waitForSubagents && liveRuns.size > 0;
		const shouldVerify =
			spec !== null &&
			policy.kinds.includes("verification") &&
			edits.editedFiles.length > 0 &&
			editsInWorkspace &&
			!verificationAlreadyBlockedForEvidence &&
			!parkingWhileLive &&
			pendingOverride === null;
		let verification: VerificationOutcome | null = null;
		if (spec && shouldVerify) {
			const exec: VerificationExec | null =
				typeof pi.exec === "function" ? (command, args, options) => pi.exec(command, args, options) : null;
			verification = await runVerification(
				{ ...spec, successPattern: spec.successPattern ?? null },
				{
					cwd: ctx.cwd,
					signal: ctx.signal,
					exec: exec ?? (async () => Promise.reject(new Error("this host does not provide pi.exec"))),
				},
			);
		}

		// Read immediately BEFORE the evaluation, after the awaits above: a run
		// that settled while verification was running is no longer live, and one
		// admitted during it is.
		const liveRunIds = [...liveRuns.keys()];
		const verdict = evaluateGate({
			outcome,
			attempts: state.attempts,
			attemptCap: config.attemptCap,
			scope: child ? "child" : "parent",
			activeGoal: null,
			openTodos: todos.todos,
			edits,
			failure,
			verification: verification ?? carriedVerification,
			verificationCommand: spec?.command ?? null,
			override: pendingOverride,
			policy,
			suppressed,
			unevaluated,
			liveRuns: liveRunIds,
			waitForSubagents,
		});
		if (verdict.override) pendingOverride = null;
		overrideConsumedInSettle = Boolean(verdict.override);
		// A parked settlement earns one wake, sent when the live set empties. A
		// worker never reaches here with `parked` true: `suppressed` empties its
		// candidate set, so parking needs no special case. Any non-parked
		// settlement clears any earlier park so a late child does not wake a turn
		// that already settled.
		if (verdict.parked) {
			parked = true;
		} else {
			parked = false;
			finishedWhileParked.clear();
		}
		attempts = verdict.attempts;
		lastVerdict = verdict;

		publishOrchestrationEvent(pi, ORCHESTRATION_EVENTS.gateDecided, { action: "settle", verdict });

		if (!worker) {
			try {
				await worklog.settleCleanup({
					cwd: ctx.cwd,
					outcome,
					gateDecision: verdict.decision,
					parked: verdict.parked,
					liveRunsCount: liveRuns.size,
					delegationGateSatisfied: delegation.isCompletionGateSatisfied(ctx),
					todos,
				});
			} catch {
				// Fail-open: worklog teardown must never trap settlement.
			}
		}

		const prior = Array.isArray(event.entries) ? event.entries : [];
		const entries: unknown[] = [
			...prior,
			{ type: "custom" as const, customType: GATE_ENTRY_TYPE, data: verdict },
		];
		if (verdict.decision === "continue") {
			entries.push({
				type: "custom_message" as const,
				customType: GATE_CONTINUATION_TYPE,
				content: continuationText(verdict),
				display: true,
				details: {
					attempts: verdict.attempts,
					attemptCap: verdict.attemptCap,
					blockedBy: verdict.blockedBy,
					overrideTool: GATE_OVERRIDE_TOOL,
				},
			});
		} else if (verdict.decision === "report" && verdict.verification?.status === "passed") {
			entries.push({
				type: "custom_message" as const,
				customType: GATE_REPORT_TYPE,
				content: `Verification passed (\`${verdict.verification.command}\`): ${verdict.verification.summary}`,
				display: true,
			});
		}
		// `continue` is returned only when the gate blocked: yielding means leaving
		// the field alone so any earlier handler's continuation request stands.
		return verdict.decision === "continue" ? { entries, continue: true } : { entries };
	};

	pi.on("agent_before_settle", async (event, ctx) => {
		try {
			return await settle(event, ctx);
		} catch (error) {
			overrideConsumedInSettle = false;
			// A gate that cannot evaluate must not trap the session: record what
			// failed, with every condition reported as unknown rather than guessed,
			// and keep settling (R33).
			const verdict = evaluateGate({
				outcome: String(event.outcome ?? "unknown"),
				attempts,
				attemptCap: 0,
				scope: worker ? "child" : "parent",
				suppressed: "the gate failed before it could act; this settlement is not blocked",
				unevaluated: [`gate: ${error instanceof Error ? error.message : String(error)}`],
			});
			lastVerdict = verdict;
			parked = false;
			finishedWhileParked.clear();
			publishOrchestrationEvent(pi, ORCHESTRATION_EVENTS.gateDecided, { action: "settle", verdict });
			const prior = Array.isArray(event.entries) ? event.entries : [];
			return {
				entries: [...prior, { type: "custom" as const, customType: GATE_ENTRY_TYPE, data: verdict }],
			};
		}
	});

	delegation.registerSettleGate();

	// --- The loop breaker --------------------------------------------------

	const loopCallOf = (tool: string, input: unknown, toolCallId?: string) => ({
		...(toolCallId ? { toolCallId } : {}),
		tool,
		signature: loopSignature(tool, input),
		invocation: invocationLabel(tool, input),
	});

	pi.on("tool_call", async (event, ctx) => {
		if (policy.wasBlocked(event)) return;
		const tool = typeof event.toolName === "string" ? event.toolName : "";
		if (!tool || tool === GATE_OVERRIDE_TOOL) return;
		if (worker) return;
		// Same boundary as the settlement: a project pi does not trust supplies the
		// config, so its policy is not honoured here either.
		if (!ctx.isProjectTrusted()) {
			const key = untrustedWarnKey(ctx);
			if (!checkedUntrustedToolCallKeys.has(key)) {
				checkedUntrustedToolCallKeys.add(key);
				warnIfUntrustedConfigIgnored(ctx);
			}
			return;
		}
		let config: GateConfig;
		try {
			// Cached: one file read for the session, not one per tool call.
			config = cachedConfigAt(ctx.cwd);
		} catch {
			return; // A gate that cannot read its config must never block a tool.
		}
		if (!config.block.loops) return;

		const toolCallId = typeof event.toolCallId === "string" && event.toolCallId ? event.toolCallId : undefined;
		const call = loopCallOf(tool, isRecord(event.input) ? event.input : {}, toolCallId);
		const evidence = evaluateLoop(loop, call);
		if (!evidence) {
			recordCall(loop, call);
			return;
		}

		const at = Date.now();
		const consumeOverride = (): undefined => {
			const reason = `an override (\`${pendingOverride?.reason ?? "granted"}\`) let this repeated call run`;
			pendingOverride = null;
			recordCall(loop, call);
			const record: LoopVerdict = {
				version: GATE_VERSION,
				action: "override",
				at,
				tool,
				invocation: call.invocation,
				kind: evidence.kind,
				count: evidence.count,
				detail: evidence.detail,
				reason,
				attempts: loopAttempts,
				attemptCap: config.loopAttemptCap,
				remainingAttempts: Math.max(0, config.loopAttemptCap - loopAttempts),
				blocksTheTurn: loop.blocksTheTurn,
			};
			lastLoopVerdict = record;
			pi.appendEntry(GATE_LOOP_ENTRY_TYPE, record);
			publishOrchestrationEvent(pi, ORCHESTRATION_EVENTS.gateDecided, { action: "loop-block", loop: record });
			return undefined;
		};

		if (pendingOverride) return consumeOverride();
		// Bounded twice, on purpose: per turn (the cap) and per branch (`loopAttemptCap`,
		// independent of the settlement gate's `attemptCap`). Both failures are silent
		// by design — an exhausted budget must let the call run, never trap it.
		if (loop.blocksTheTurn >= LOOP_BLOCKS_PER_TURN || loopAttempts >= config.loopAttemptCap) {
			recordCall(loop, call);
			return;
		}

		// A blocked call is deliberately NOT recorded: nothing ran, so there is no
		// result, and leaving it out lets the next settlement's evidence stay
		// readable instead of being poisoned by a call that never happened.
		loop.blocksTheTurn += 1;
		loopAttempts += 1;
		const reason = loopBlockReason(evidence, GATE_OVERRIDE_TOOL);
		const record: LoopVerdict = {
			version: GATE_VERSION,
			action: "block",
			at,
			tool,
			invocation: call.invocation,
			kind: evidence.kind,
			count: evidence.count,
			detail: evidence.detail,
			reason,
			attempts: loopAttempts,
			attemptCap: config.loopAttemptCap,
			remainingAttempts: Math.max(0, config.loopAttemptCap - loopAttempts),
			blocksTheTurn: loop.blocksTheTurn,
		};
		lastLoopVerdict = record;
		pi.appendEntry(GATE_LOOP_ENTRY_TYPE, record);
		publishOrchestrationEvent(pi, ORCHESTRATION_EVENTS.gateDecided, { action: "loop-block", loop: record });
		return { block: true, reason };
	});

	pi.on("tool_result", async (event) => {
		// Nothing to record unless the loop breaker is armed, and reading the
		// cache (never the file) keeps that check free.
		if (!cachedConfig?.read.config.block.loops) return;
		if (worker) return;
		const tool = typeof event.toolName === "string" ? event.toolName : "";
		if (!tool) return;
		const toolCallId = typeof event.toolCallId === "string" && event.toolCallId ? event.toolCallId : undefined;
		const call = loopCallOf(tool, isRecord(event.input) ? event.input : {}, toolCallId);
		recordResult(loop, call, { isError: event.isError === true, text: toolResultText(event.content) });
	});

	// --- The override ------------------------------------------------------

	// --- Cache-first context delivery -------------------------------------

	contextDeltas = registerContextDeltaRuntime(pi, {
		...deps.contextDeltaOptions,
		actor: worker ? "worker" : "parent",
	});

	// --- Deterministic structural catalog ----------------------------------

	const captureParentStructuralInput = (): StructuralCatalogInput | undefined => {
		if (worker) return undefined;
		const catalog = registry.snapshot();
		let observed: string[] | undefined;
		let completeToolInventory = false;
		const toolSchemas: Record<string, unknown> = {};
		try {
			if (typeof pi.getAllTools === "function") {
				const all = pi.getAllTools();
				if (Array.isArray(all)) {
					const names: string[] = [];
					for (const tool of all) {
						if (!tool || typeof tool.name !== "string" || !tool.name.trim()) continue;
						const name = tool.name.trim();
						names.push(name);
						toolSchemas[name] = {
							name,
							description: typeof tool.description === "string" ? tool.description : "",
							...(tool.parameters !== undefined ? { parameters: tool.parameters } : {}),
						};
					}
					observed = [...new Set(names)].sort();
					completeToolInventory = true;
				}
			} else if (typeof pi.getActiveTools === "function") {
				const active = pi.getActiveTools();
				if (Array.isArray(active)) {
					observed = [
						...new Set(
							active
								.filter((name): name is string => typeof name === "string" && name.trim().length > 0)
								.map((name) => name.trim()),
						),
					].sort();
				}
			}
		} catch {
			return undefined;
		}
		if (!observed) return undefined;
		const observedSet = new Set(observed);
		const mcpAvailability = new Map<string, boolean>();
		try {
			if (typeof pi.getMcpServers === "function") {
				const servers = pi.getMcpServers();
				if (Array.isArray(servers)) {
					for (const server of servers) {
						if (!server || typeof server.name !== "string") continue;
						const config = server.config as { enabled?: unknown } | undefined;
						mcpAvailability.set(server.name, config?.enabled !== false);
					}
				}
			}
		} catch {
			// Missing MCP metadata is treated as unavailable, never as ambient trust.
		}
		// getActiveTools() is a temporary model-exposure set, not a structural
		// inventory: delegation intentionally hides/shows tools there. Treat
		// parent tools as structurally available unless the host provides the
		// complete getAllTools() inventory, so ordinary Pi tools never fail closed.
		const availableIntegrations = completeToolInventory
			? catalog.integrations
					.map((integration) => integration.id)
					.filter((id) => {
						if (id === "local") return true;
						const descriptor = catalog.integrations.find((candidate) => candidate.id === id);
						if (!descriptor || descriptor.tools.length === 0) return true;
						if (id.startsWith("mcp:")) {
							const server = id.slice("mcp:".length);
							const enabled = mcpAvailability.get(server);
							if (enabled === false) return false;
							if (descriptor.tools.some((tool) => observedSet.has(tool))) return true;
							return enabled === true;
						}
						return descriptor.tools.some((tool) => observedSet.has(tool));
					})
			: catalog.integrations.map((integration) => integration.id);
		// Session-start extension hooks may register local tools after this
		// inventory snapshot (for example the subagent management tools); a parent
		// local built-in stays structurally available even when observed later.
		const availableTools = completeToolInventory
			? [
					...new Set([
						...observed,
						...catalog.tools.filter((tool) => tool.integrationId === "local").map((tool) => tool.id),
					]),
				].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))
			: undefined;
		const parentRole = deps.policyRole ?? "parent";
		return {
			actor: "parent",
			role: parentRole,
			...(isReadOnlyWorkerToolRole(parentRole) ? { roleOperationCeiling: "read-only" as const } : {}),
			catalog,
			availableIntegrations,
			...(availableTools ? { availableTools } : {}),
			observedTools: observed,
			toolSchemas,
		};
	};

	const initializeParentStructuralCatalog = (): void => {
		const input = captureParentStructuralInput();
		if (!input || !contextDeltas) return;
		const runtimeVersion = contextDeltas.getState().structureVersion;
		if (!structuralCatalog) {
			structuralCatalog = createStructuralCatalog({ ...input, structureVersion: runtimeVersion });
			return;
		}
		const refresh = refreshStructuralCatalog(structuralCatalog, input);
		structuralCatalog = refresh.catalog;
		if (refresh.changed) {
			recordStructuralCatalogRebuild(contextDeltas, refresh, "host tool or integration availability changed");
		}
	};

	pi.on("session_tree", async () => {
		initializeParentStructuralCatalog();
	});
	pi.on("mcp_servers_change", async () => {
		initializeParentStructuralCatalog();
	});

}
