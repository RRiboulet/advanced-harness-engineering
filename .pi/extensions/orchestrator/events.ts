/**
 * Typed orchestration events.
 *
 * The settlement gate is the first consumer of this bus, so the bus lives with
 * it (`.pi/extensions/orchestrator/`) rather than in `subagent`: a bus in the
 * delegation extension would invert the dependency, and a shared directory that
 * is not an extension would fail the package-manifest rule that every directory
 * under `.pi/extensions/` has an entry point.
 *
 * Scope: these events are LOCAL to one pi parent session. `pi.events` is an
 * in-process emitter; publication is synchronous but subscriber handlers are
 * async-wrapped, errors are swallowed by the host, and the call does not await
 * them. There is no cross-process, cross-worktree or cross-session delivery —
 * a child Pi process has its own bus, and a linked worktree has its own session.
 * The run lifecycle channels are for one process watching its own delegations:
 * the settlement gate keeps a live-run set from them so it can park instead of
 * spending an attempt, and a reload rebuilds that set from `runs-snapshot`.
 *
 * The wrapper below is deliberately total: a missing bus, a bus whose `emit`
 * throws, or a subscriber that throws synchronously must never change the
 * operation that published. Callers therefore ignore the return value; it
 * exists for tests and diagnostics only.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import type { GateVerdict, LoopVerdict } from "./gate.ts";

/** The documented channels. The `orchestrator:` prefix keeps them out of the
 *  collision set of third-party extension event names. */
export const ORCHESTRATION_EVENTS = {
	runStarted: "orchestrator:run-started",
	runsSnapshot: "orchestrator:runs-snapshot",
	runSettled: "orchestrator:run-settled",
	planSettled: "orchestrator:plan-settled",
	todoChanged: "orchestrator:todo-changed",
	gateDecided: "orchestrator:gate-decided",
	subagentDispatch: "orchestrator:subagent-dispatch",
	checkRoleEnabled: "orchestrator:check-role-enabled",
	parentTakeoverCompleted: "orchestrator:parent-takeover-completed",
} as const;

/** Custom message type sent by subagent when a user approves parent takeover. */
export const PARENT_TAKEOVER_MESSAGE_TYPE = "subagent-parent-takeover";

export type OrchestrationChannel = (typeof ORCHESTRATION_EVENTS)[keyof typeof ORCHESTRATION_EVENTS];

/** Wave 2 opt-in candidate flag (exactly "1"); unset/other keeps defaults. */
export function isAdaptiveContextOptIn(env: NodeJS.ProcessEnv = process.env): boolean {
	return (env.PI_HARNESS_ADAPTIVE ?? "").trim() === "1";
}

/** Candidate on-demand discovery: hide non-essential direct tools only when a
 *  discovery tool is active and the adaptive candidate is explicitly enabled. */
export function hasAdaptiveToolDiscovery(pi: { getActiveTools?: () => string[] }): boolean {
	if (!isAdaptiveContextOptIn()) return false;
	try {
		const active = pi.getActiveTools?.();
		return Array.isArray(active) && (active.includes("codemode") || active.includes("tool_search"));
	} catch {
		return false;
	}
}


/**
 * The session entry types this extension writes besides its `custom` records.
 * `compactSnapshot` is a `custom_message`, the only channel that enters the
 * model's context without replacing the system prompt; see `compact-snapshot.ts`.
 */
export const ORCHESTRATOR_CUSTOM_TYPES = {
	compactSnapshot: "orchestrator:compact-snapshot",
} as const;

/** The status of a run that is still live. `interrupted` is terminal for parking
 *  and is never published as live, so it is not part of this union. */
export type LiveRunStatus = "queued" | "running";

/** Summary of one file modified or written by a child subagent. */
export interface ChildFileEditSummary {
	path: string;
	changedLines: number;
	lastEditAt?: number;
}

/** Summary of one passing shell command executed by a child subagent. */
export interface ChildPassedCommandSummary {
	command: string;
	at: number;
	skippedCount?: number;
}

/** Structured summary of file edits and passing commands reported by a child subagent. */
export interface ChildActivitySummary {
	editedFiles: ChildFileEditSummary[];
	passedCommands: ChildPassedCommandSummary[];
	lastEditAt?: number;
}

/** A run was admitted, before its child is necessarily alive. Published once per
 *  run id: a plan retry creates a new id and therefore publishes its own. */
export interface RunStartedPayload {
	runId: string;
	status: LiveRunStatus;
	cwd?: string;
	resumeOf?: string;
	planId?: string;
	stepId?: string;
	role?: string;
	provider?: string;
	model?: string;
	/** Change identity captured at dispatch for review-command runs. */
	reviewChangeKey?: string;
	startedAt?: number;
	at: number;
}

/** Authoritative role and lineage metadata for a run in a snapshot. */
export interface SnapshotRunMetadata {
	runId: string;
	role?: string;
	resumeOf?: string;
}

/** The live runs a reload rebuilt from disk, so a parent that starts after a
 *  restart knows what is in flight before its first settlement. `interrupted`
 *  is not live: it is terminal for parking in-process, and listing it after a
 *  reload would park a parent whose interrupt event can no longer fire.
 *  `knownRuns` carries all known runs (including terminal/settled runs) with
 *  their role and `resumeOf` lineage for post-reset `subagent_resume` checks. */
export interface RunsSnapshotPayload {
	runs: { runId: string; status: LiveRunStatus; cwd?: string; role?: string; resumeOf?: string }[];
	knownRuns?: SnapshotRunMetadata[];
	at: number;
}

/** A subagent run reached a final state. `settled` means terminal, and every
 *  terminal status is reported, because a parked parent must be released by a
 *  cancellation or an interrupt as well as by a completed or failed run. */
export interface RunSettledPayload {
	runId: string;
	status: "completed" | "failed" | "cancelled" | "interrupted";
	cwd?: string;
	planId?: string;
	stepId?: string;
	role?: string;
	provider?: string;
	model?: string;
	startedAt?: number;
	activitySummary?: ChildActivitySummary;
	error?: string;
	report?: {
		status: "ok" | "blocked" | "failed";
		summary?: string;
		unresolved?: string[];
		findings?: unknown[];
		revision?: string;
	};
	finishedAt: number;
	claimWake?: () => void;
}

/** A dependency plan became terminal: completed, failed or cancelled. */
export interface PlanSettledPayload {
	planId: string;
	status: "completed" | "failed" | "cancelled";
	reason?: string;
	finishedAt: number;
}

/** A successful mutation of the todo store, from the tool or the `/todos` UI. */
export interface TodoChangedPayload {
	action: "create" | "update" | "append" | "delete" | "claim" | "release";
	id: string;
	title?: string;
	status?: string;
	sessionId?: string;
}

/**
 * The settlement gate acted: it recorded a settlement verdict, or the loop
 * breaker blocked (or overrode) a repeated tool call. A discriminated union, so
 * a subscriber that reacts to loops (the advisor in ticket 10) cannot mistake a
 * loop record for a verdict.
 */
export type GateDecidedPayload =
	| { action: "settle"; verdict: GateVerdict }
	| { action: "loop-block"; loop: LoopVerdict };

/** Result handed back asynchronously (or synchronously) to a `subagent-dispatch` caller. */
export interface SubagentDispatchResult {
	ok: boolean;
	runId?: string;
	provider?: string;
	model?: string;
	thinking?: string;
	error?: string;
}

/**
 * Cross-extension request to start an isolated single-run subagent via `subagent/index.ts`.
 * `provider` and `model` should be omitted when inheriting the active parent model.
 */
export interface SubagentDispatchPayload {
	task: string;
	cwd?: string;
	role?: string;
	tools?: string[];
	provider?: string;
	model?: string;
	thinking?: string;
	handoff?: boolean | "standalone" | "lineage" | "fork";
	source?: string;
	onAccepted?: () => void;
	onDispatched?: (result: SubagentDispatchResult) => void;
}

export interface RoleEnabledCheckResult {
	handled: boolean;
	allowed: boolean;
	mode: "enforce" | "warn" | "off";
	directBypass: boolean;
	canonicalRole?: string;
	enabled: boolean;
	reason?: string;
}

export interface RoleEnabledCheckPayload {
	role: string;
	cwd?: string;
	ignoreDirectBypass?: boolean;
	result?: RoleEnabledCheckResult;
}

export interface ParentTakeoverCompletionPayload {
	parentSessionId: string;
	idempotencyKey: string;
	executed: boolean;
	error?: string;
}

export interface OrchestrationEventMap {
	"orchestrator:run-started": RunStartedPayload;
	"orchestrator:runs-snapshot": RunsSnapshotPayload;
	"orchestrator:run-settled": RunSettledPayload;
	"orchestrator:plan-settled": PlanSettledPayload;
	"orchestrator:todo-changed": TodoChangedPayload;
	"orchestrator:gate-decided": GateDecidedPayload;
	"orchestrator:subagent-dispatch": SubagentDispatchPayload;
	"orchestrator:check-role-enabled": RoleEnabledCheckPayload;
	"orchestrator:parent-takeover-completed": ParentTakeoverCompletionPayload;
}

export interface PublishResult {
	published: boolean;
	error?: string;
}

type EventHost = Pick<ExtensionAPI, "events"> | undefined;

/**
 * Publish one typed payload. Never throws and never awaits subscribers.
 *
 * A subscriber that throws cannot affect the caller: pi wraps handlers in an
 * async try/catch itself, and the synchronous throw a test bus can produce is
 * caught here. The result is diagnostic; no caller may branch on it.
 */
export function publishOrchestrationEvent<K extends OrchestrationChannel>(
	pi: EventHost,
	channel: K,
	payload: OrchestrationEventMap[K],
): PublishResult {
	try {
		const events = pi?.events;
		if (!events || typeof events.emit !== "function") {
			return { published: false, error: "the extension host has no event bus" };
		}
		// `emit` is typed void; deliberately not relying on a return value.
		events.emit(channel, payload);
		return { published: true };
	} catch (error) {
		return { published: false, error: error instanceof Error ? error.message : String(error) };
	}
}

/**
 * Subscribe with a typed payload. Returns a no-op unsubscribe when the host has
 * no bus or `on` throws, so a caller never has to guard the wiring.
 */
export function subscribeOrchestrationEvent<K extends OrchestrationChannel>(
	pi: EventHost,
	channel: K,
	handler: (payload: OrchestrationEventMap[K]) => void,
): () => void {
	try {
		const events = pi?.events;
		if (!events || typeof events.on !== "function") return () => {};
		const unsubscribe = events.on(channel, (data: unknown) => handler(data as OrchestrationEventMap[K]));
		if (typeof unsubscribe !== "function") return () => {};
		return () => {
			try {
				unsubscribe();
			} catch {
				// An unsubscribe failure must not escape a shutdown path.
			}
		};
	} catch {
		return () => {};
	}
}

/** Parse a raw run or plan reference (plain ID or formatted `subagent` / `subagent_wait` prose). */
export function resolveSubagentWaitRef(raw: string, kind: "run" | "plan"): string {
	const trimmed = raw.trim();
	if (!trimmed) return "";
	if (!/\s/.test(trimmed)) return trimmed;

	if (kind === "plan") {
		const callMatch = trimmed.match(/subagent_wait\(\{\s*plan:\s*["']([^"'\s]+)["']/);
		if (callMatch?.[1]) return callMatch[1];
		const headerMatch = trimmed.match(/\bPlan\s+([^\s:]+)\s+started\b/);
		if (headerMatch?.[1]) return headerMatch[1];
		return trimmed;
	}

	const callMatch = trimmed.match(/subagent_wait\(\{\s*id:\s*["']([^"'\s]+)["']/);
	if (callMatch?.[1]) return callMatch[1];
	const headerMatch = trimmed.match(/\bSubagent\s+([^\s]+)\s+(?:started|queued)\b/);
	if (headerMatch?.[1]) return headerMatch[1];
	return trimmed;
}

/** Cross-extension imports from `orchestrator` go through `events.ts`. */
export {
	createUsageAccumulator,
	normalizeRunUsage,
	readSessionUsage,
	reconcileUsageSnapshots,
	sumUsage,
	sumUsageAttributions,
	usageFromProvider,
	type RunUsage,
	type UsageAccumulator,
} from "../subagent/usage.ts";
export {
	DEFAULT_DELEGATION_CONFIG,
	DELEGATION_CONFIG_BASENAME,
	DELEGATION_SECTION,
	READ_ONLY_WORKER_BASH_ROLES,
	READ_ONLY_WORKER_TOOLS,
	READ_ONLY_WORKER_TOOL_ROLES,
	READ_ONLY_WORKER_TOOL_SET,
	explainWorkerReadOnlyBashBlock,
	explainWorkerReadOnlyToolBlock,
	isReadOnlyBashAllowed,
	isReadOnlyWorkerBashRole,
	isReadOnlyWorkerToolAllowed,
	isReadOnlyWorkerToolRole,
	readDelegationConfig,
	type DelegationConfig,
} from "./delegation.ts";
export * from "./worker-authorization.ts";
export {
	ALL_CAPABILITIES,
	DEFAULT_USER_ONLY_SKILLS,
	buildCapabilityPromptTitle,
	createPolicySession,
	detectHostIntegrityViolation,
	detectLockedSkillAccess,
	detectRequiredCapabilities,
	discoverUserOnlySkills,
	parseUserSkillSlashCommand,
	type Capability,
	type HostIntegrityViolation,
	type PolicySession,
	type PolicySessionOptions,
	type PolicyToolCallResult,
} from "./policy.ts";
export { ADVISOR_ENTRY_TYPE, readAdvisorState, redactSecrets, sanitizeStructuredValue } from "./advisor.ts";
export { DEFAULT_GATE_CONFIG, GATE_CONFIG_BASENAME, readGateConfig } from "./config.ts";
export { reconstructGateState } from "./gate.ts";
export {
	STRICT_PROGRESS_CONTRACT_VERSION,
	STRICT_PROGRESS_LEDGER_KIND,
	validateStrictBudget,
} from "./strict-progress.ts";
export {
	COMPLETENESS_STATES,
	ENFORCEMENT_MODES,
	GUIDANCE_CLASSIFICATIONS,
	PROVENANCE_FRESHNESS,
	READINESS_NON_VERDICTS,
	READINESS_VERDICTS,
	STRICT_READINESS_KIND,
	STRICT_READINESS_OWNER,
	STRICT_READINESS_SOURCE,
	STRICT_READINESS_VERSION,
	VERIFICATION_FRESHNESS,
	boundDisplayText,
	formatProvenance,
	projectBoundedLines,
	projectEnforcementMode,
	projectGuidance,
	projectHints,
	projectMetric,
	projectProvenance,
	projectReadiness,
	projectRolloutState,
	projectVerification,
	wrapDisplayLines,
	type CompletenessState,
	type EnforcementMode,
	type EnforcementProjection,
	type GuidanceClassification,
	type GuidanceProjection,
	type Provenance,
	type ProvenanceFreshness,
	type ProvenanceInput,
	type ReadinessCandidate,
	type ReadinessNonVerdict,
	type ReadinessOptions,
	type ReadinessProjection,
	type ReadinessStatus,
	type ReadinessVerdict,
	type RolloutState,
	type VerificationFreshness,
	type VerificationProjection,
	type VerificationProjectionFreshness,
} from "./provenance.ts";
export {
	READINESS_PRESENTATION_CONTRACT,
	formatReviewFindingsPresentation,
	formatStrictReadinessPresentation,
	presentReviewFinding,
	presentReviewFindings,
	presentStrictReadiness,
	readinessRemediationHints,
	type PresentedReviewFinding,
	type ReadinessArtifactPresentation,
	type ReadinessAttestationPresentation,
	type ReadinessCommandPresentation,
	type ReadinessCoveragePresentation,
	type ReadinessGatePresentation,
	type ReadinessPresentationOptions,
	type ReadinessProfilePresentation,
	type ReadinessProgressPresentation,
	type ReadinessScopePresentation,
	type ReadinessVetoPresentation,
	type ReviewFindingPresentationOptions,
	type ReviewFindingsPresentation,
	type StrictReadinessPresentation,
} from "./readiness-presentation.ts";
export { isWorkerSecretKey, redactWorkerText, sanitizeWorkerText } from "./worker-redaction.ts";
export { CapabilityRegistry, createCapabilityRegistry, isCanonicalExactId } from "./capability-registry.ts";
export {
	POLICY_FILE_BASENAME,
	POLICY_FILE_VERSION,
	createPolicyFileLoader,
	defaultGlobalPolicyFile,
	resolveRepoPolicyContext,
	sessionPolicyFile,
	type PolicyFileDocument,
	type PolicyFileLoader,
	type PolicyFileLoaderOptions,
	type PolicyFileRule,
	type PolicyFileScope,
	type PolicySnapshot,
	type RepoPolicyContext,
} from "./policy-files.ts";
export { createSkillRegistry } from "./skill-registry.ts";
export {
	POLICY_SKILL_WORKFLOW_ENTRY_TYPE,
	SKILL_WORKFLOW_CONTRACT_VERSION,
	SkillWorkflowStore,
	isExplicitSkillUserSource,
	parseSkillWorkflowCommand,
	reconstructSkillWorkflows,
	type SkillActivation,
	type SkillWorkflowAction,
	type SkillWorkflowCommand,
	type SkillWorkflowCommit,
	type SkillWorkflowRecord,
	type SkillWorkflowRejection,
	type SkillWorkflowState,
	type SkillWorkflowStoreOptions,
	type SkillWorkflowTransition,
} from "./skill-workflow.ts";
export type {
	SkillDescriptor,
	SkillEligibility,
	SkillReferenceRejection,
	SkillRegistry,
	SkillSelectionContext,
	SkillSelectionOptions,
	SkillSelectionResult,
	SkillTrigger,
} from "./skill-registry.ts";
export {
	AUTHORIZATION_CONTRACT_VERSION,
	createAuthorizationEngine,
	type AuthorizationApproval,
	type AuthorizationCeiling,
	type AuthorizationCeilingDetails,
	type AuthorizationContext,
	type AuthorizationDecision,
	type AuthorizationEngine,
	type AuthorizationEngineOptions,
	type AuthorizeOptions,
	type CapabilityCatalogSnapshot,
	type CapabilityDescriptor,
	type DispatchRequest,
	type DispatchResult,
	type ExactId,
	type IntegrationDescriptor,
	type OperationClass,
	type OperationClassification,
	type PermissionRule,
	type PolicyFileFailure,
	type RepoDescriptor,
	type StructuredRejection,
	type ToolDescriptor,
	type WorkerGrant,
} from "./authorization.ts";
export {
	DEFAULT_EXECUTION_MODE,
	DEFAULT_PLAN_ARTIFACT_ROOT,
	EXECUTION_MODES,
	EXECUTION_MODE_CONTRACT_VERSION,
	EXECUTION_MODE_ENTRY_TYPE,
	EXECUTION_MODE_REQUEST_CHANNEL,
	defaultExecutionModeInfo,
	evaluateExplicitModeCeiling,
	formatExecutionModeExplain,
	formatExecutionModeStatus,
	isExecutionMode,
	modeInfoFromState,
	normalizeExecutionModeRecord,
	normalizePlanArtifactRoot,
	parseModeCommand,
	registerExecutionModeProvider,
	requestExecutionMode,
	resolvePlanArtifactRequest,
	type ExecutionMode,
	type ExecutionModeInfo,
	type ExecutionModeProvider,
	type ExecutionModeState,
	type ParsedModeCommand,
	type ResolvedPlanArtifact,
} from "./execution-mode.ts";
export {
	CONTEXT_DELTA_KINDS,
	MAX_OPERATIONAL_DEGRADATIONS,
	registerContextDeltaRuntime,
	type ContextDeltaEmitter,
	type ContextDeltaInput,
	type OperationalDegradation,
	type OperationalDegradationSource,
} from "./context-delta.ts";
export {
	STRUCTURAL_CATALOG_CONTRACT_VERSION,
	STRUCTURAL_CATALOG_REBUILD_REASON,
	STRUCTURAL_READ_ONLY_TOOLS,
	canonicalStructuralJson,
	createStructuralCatalog,
	formatStructuralCatalogPermissions,
	publishTemporaryCatalogRestriction,
	recordStructuralCatalogRebuild,
	refreshStructuralCatalog,
	resolveStructuralRequest,
	structuralCatalogSnapshot,
	type RoleOperationCeiling,
	type StructuralCatalog,
	type StructuralCatalogEntry,
	type StructuralCatalogHiddenEntry,
	type StructuralCatalogInput,
	type StructuralCatalogRefresh,
	type StructuralCatalogRefreshPatch,
	type StructuralDecision,
	type StructuralHiddenReason,
	type StructuralPermissionsFormatOptions,
	type StructuralRejection,
	type StructuralRequest,
	type TemporaryCatalogRestrictionInput,
	type TemporaryCatalogRestrictionResult,
} from "./structural-catalog.ts";
export {
	REJECTION_LOG_ENTRY_TYPE,
	REJECTION_PRESENTATION_VERSION,
	createRejectionSuppressor,
	normalizeStructuredRejection,
	type RejectionPresentation,
	type RejectionRecord,
	type RejectionSuppressor,
	type RejectionSuppressorOptions,
} from "./rejection-suppression.ts";
export {
	WORKER_POLICY_SYNC_CONTRACT_VERSION,
	WORKER_POLICY_SYNC_INVALID_REMEDY,
	WORKER_POLICY_SYNC_OPTIONS,
	WORKER_POLICY_SYNC_PREFIX,
	WORKER_POLICY_SYNC_REQUEST_CHANNEL,
	WORKER_POLICY_SYNC_STALE_REMEDY,
	WORKER_POLICY_SYNC_UPDATE_REMEDY,
	buildInvalidWorkerPolicyRejection,
	buildStaleWorkerPolicyRejection,
	buildUnavailableWorkerPolicyRejection,
	buildWorkerPolicySyncRequest,
	defaultWorkerPolicyModeSource,
	fingerprintWorkerPolicyUpdate,
	getWorkerPolicySyncHandler,
	normalizeWorkerPolicyModeUpdate,
	parseWorkerPolicySyncRequest,
	parseWorkerPolicySyncResponse,
	parseWorkerPolicySyncTitle,
	registerWorkerPolicySyncHandler,
	requestWorkerPolicySync,
	serializeWorkerPolicySyncRequest,
	serializeWorkerPolicySyncResponse,
	validateWorkerPolicySyncRequest,
	validateWorkerPolicyUpdate,
	workerPolicyRejection,
	type ParsedWorkerPolicySyncRequest,
	type ParsedWorkerPolicySyncResponse,
	type WorkerPolicyDecision,
	type WorkerPolicySkillState,
	type WorkerPolicySyncDecision,
	type WorkerPolicySyncHandler,
	type WorkerPolicySyncInfo,
	type WorkerPolicySyncRequest,
	type WorkerPolicySyncResponse,
	type WorkerPolicyUpdate,
	type WorkerPolicyUpdateValidation,
} from "./worker-policy-sync.ts";
export {
	runVerification,
	type VerificationOutcome,
	type VerificationSpec,
	type VerificationStatus,
} from "./verify.ts";
export {
	LOOP_BLOCKS_PER_TURN,
	createLoopState,
	evaluateLoop,
	invocationLabel,
	loopBlockReason,
	loopSignature,
	recordCall,
	recordResult,
	resetLoopTurn,
	type LoopCall,
	type LoopEvidence,
	type LoopState,
} from "./loop.ts";

/** Review finding continuity contract and persistence shared across extensions
 *  (review + subagent use the documented events.ts boundary). */
export {
	REVIEW_FINDINGS_CONTRACT,
	REVIEW_FINDINGS_CONTRACT_HEADER,
	REVIEW_FINDINGS_ENTRY_TYPE,
	REVIEW_FINDINGS_VERSION,
	acceptReviewFindingsByUser,
	findingIsBlocking,
	formatPriorReviewFindingsSection,
	formatReviewContinuityPrompt,
	hasUnaccountedBlockingFindings,
	mergeReviewFindings,
	normalizeReviewFindingId,
	openBlockingFindings,
	restoreReviewFindings,
	reviewChangeKey,
	reviewRevision,
	serializeReviewFindings,
	summarizeOpenFindings,
	type PriorReviewFinding,
	type ReviewFindingDisposition,
	type ReviewFindingRecord,
	type ReviewFindingSeverity,
	type ReviewReportLike,
} from "./review-findings.ts";
