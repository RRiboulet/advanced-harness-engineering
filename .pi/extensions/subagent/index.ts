// The numbered list below records the patches applied on top of the vendored
// upstream. Items marked "Pruned" are HISTORY, not current behaviour: the code
// they describe is gone and nothing below should reintroduce it.
//
// Vendored from https://github.com/mitsuhiko/agent-stuff (extensions/subagent.ts)
// Upstream: mitsupi v1.6.0, commit 0865c84.
//
// Local patches on top of upstream:
//  1. Non-blocking / concurrent: the `subagent` tool launches a child Pi process
//     in its own detached tmux session and returns immediately instead of
//     awaiting completion. Runs are no longer serialized. A bounded number of
//     children run concurrently (PI_SUBAGENT_MAX_CONCURRENT, default 8); excess
//     requests are queued and started automatically as slots free up.
//  2. Background completion watcher: a per-run timer polls the child's atomic
//     `result.json` and pane output, persists run state, and (optionally) pushes
//     a follow-up custom message into the main session so the main agent learns
//     that a subagent finished without ever having been blocked by it.
//  3. Status tooling: `subagent_status` (list/inspect runs) and
//     `subagent_cancel` (kill a run) let the main agent collect results on
//     demand. There is deliberately no blocking `wait`: the widget shows a human
//     the same thing, and a tool the model polls is cheaper than one that blocks
//     a turn open. Pruned for the first iteration.
//  4. Parent model inheritance: the child inherits the parent provider and
//     model by default, with explicit overrides preserved. An explicit
//     `provider/model` override is split only for a known provider prefix.
//  5. Run state is persisted under <agentDir>/subagents/<session-id>/
//     runs.json and incomplete runs are resumed after a reload.
//  6. Lifecycle: finished RPC worker processes exit on settlement, old run
//     directories are garbage-collected (PI_SUBAGENT_GC_DAYS, default 7), and
//     `subagent_clean` deletes finished artifacts on demand.
//  7. Cost/usage: child session JSONL is parsed to report tokens, turns, and
//     cost per run in `subagent_status`, notifications, and the dashboard.
//  8. `/subagents` dashboard: live overlay listing runs with pane/output
//     preview, cancel, and attach-command copy. Pruned for the first iteration:
//     it was never covered by a test (the harness stubs `registerCommand`) and
//     patch 14's widget covers the same ground live.
//  9. Testability: a `__test__` export block at the end of this file exposes
//     the module-private helpers so test/*.test.ts can cover them. It is not
//     used by the extension at runtime, but it IS load-bearing for the test
//     suite -- do not drop it when re-vendoring. test/export.test.ts asserts
//     it is still present.
// 10. Shutdown stops the watcher: a `shuttingDown` flag in the factory closure
//     is set by `session_shutdown` and checked both at `watchTick` entry and
//     just before it re-arms its 500ms timer (plus in `scheduleWatch` and
//     `scheduleReap`). Without it, a tick already in flight when shutdown
//     cleared the timer map re-armed a timer that nothing would ever clear, so
//     the parent kept polling tmux via `pi.exec` after shutdown and kept the
//     event loop alive (which is why the tests used to need
//     `--test-force-exit`). The flag is per factory invocation, so it is false
//     again on the next extension load; session reload still re-arms
//     watchers for `running` runs.
// 11. Liveness: the child writes a throttled activity snapshot to
//     `<runDir>/activity.json` (see activity.ts) and the watcher reads it on
//     every tick, so `subagent_status` can report a live phase
//     (starting/active/waiting/done) with the current scope and tool. The
//     snapshot path is derived from the result path the child already receives,
//     so no extra environment variable is needed. It is diagnostic only:
//     completion, cancellation and failure never depend on it.
// 12. Context handoff (see handoff.ts): the `subagent` tool gains a `handoff`
//     parameter (`standalone` | `lineage` | `fork`) and a `subagent_resume`
//     tool. The child argv is built by `buildChildPiArgs`, which never emits
//     `--session` together with `--session-id` because pi hard-exits on the
//     combination. `fork` writes the parent's LIVE branch rather than using
//     `SessionManager.forkFrom`, which copies every entry and would therefore
//     adopt the source file's last line as the active branch. Runs carry a
//     `usageFromLine` baseline so inherited turns are not billed to the child.
//     Every launch receives a sanitized standalone brief; lineage/fork also
//     requires exact-scope user justification before the session file is written.
//     `subagent_clean` retains a run dir that still owns a live run's session
//     file, because a resumed run keeps its ancestor's transcript.
// 13. Turn-level interrupt (see interrupt.ts): `subagent_interrupt({ id })`
//     sends Escape (`app.interrupt`) to the child's pane, which aborts the
//     in-flight turn but leaves the child alive at its prompt. The child then
//     writes `<runDir>/interrupt.json` on `turn_end`/`agent_settled` instead of
//     a failed `result.json`, and skips `ctx.shutdown()`, so the run can be
//     steered instead of being destroyed. `RunStatus` gains `"interrupted"`,
//     which is terminal for wait/clean/status but NOT for `holdsChild` — the
//     child process, its tmux session and its transcript all survive, so the
//     watcher keeps polling for a later `result.json`. Two rules follow from
//     that and are easy to undo by accident: nothing may spawn a second pi
//     process on a transcript a live child still holds (`subagent_resume`
//     refuses while `holdsChild`), and nothing may leave an idle child
//     unreferenced forever (shutdown reaps it; the transcript survives, so the
//     run stays resumable).
// 14. Status classifier and live widget (see status.ts and widget.ts):
//     `observeStatus`/`classifyStatus`/`advanceStatusState` turn the activity
//     snapshot the parent already reads into a display status — starting,
//     active, waiting, stalled — with the monotonicity guard that makes an
//     out-of-order or clock-skewed snapshot harmless. The widget itself is pi's
//     native `ctx.ui.setWidget(..., { placement: "aboveEditor" })`, installed
//     lazily while a run is live and cleared when the last one finishes, and
//     guarded on `ctx.mode === "tui"` because RPC forwards only string arrays.
//     Two policies are deliberately NOT the reference's: the stall threshold is
//     ours and generous (PI_SUBAGENT_STALL_SECONDS, default 180) because our
//     children shut themselves down at `agent_settled` and a long silent tool is
//     not a hung child; and a stall or recovery never wakes the parent, because
//     that would duplicate notifyCompletion. The classifier is display-only — it
//     cannot finish, fail or interrupt anything — and `interrupted` is
//     authoritative over it.
// 15. Lazy tool exposure (see resolveManagementExposure and
//     registerManagementTools): the six management tools — status, wait, cancel,
//     interrupt, resume, clean — are registered at `session_start` and again at
//     `before_agent_start` with pi's
//     `exposure: "codemode"` when `codemode` or `tool_search` is active, so their
//     descriptions, schemas, snippets and guidelines stop riding along on requests
//     that never use them. `subagent` itself stays declared: it is the entry point,
//     and a model that cannot start a run has no reason to search for the tools
//     that manage one. Registration is deferred because pi's getActiveTools()
//     throws during extension load, so the question cannot be asked earlier — and
//     re-registering later would NOT work, because pi declares the ACTIVE set and a
//     tool activated on registration stays active. Re-checked before every agent
//     turn, because `/tools` can switch discovery off and strand tools that were
//     registered hidden.
// 16. Bounded list output (see listview.ts): status is the live view, and a
//     model that polls it pays for the list on every turn, so the list view is a
//     per-turn cost rather than an occasional one. It used to render
//     PANE_PREVIEW_LINES of raw pane for EVERY live run (~70 lines at the default
//     concurrency, mostly a TUI redrawing itself). Now the budget is on the LIST,
//     not per run: at most LIST_DETAIL_BUDGET runs get the full block and every
//     other run gets one line — id, status, elapsed, usage — which is what a poll
//     needs to decide what to inspect. A `compact` flag drops the detail blocks
//     entirely. Three rules keep it honest: the budget goes to the runs that hold
//     a pane (`showsPane`, newest first — `queued` has no child and is always the
//     newest, so admitting it would spend the budget on nothing); a row carries
//     the one note that cannot be re-fetched (a failure reason, an interrupted
//     run's attach command); and when `include_output` had to leave an answer out,
//     the reply says so. The single-run path is untouched — it is the collection
//     path, and no flag may make it cheaper. With one or two runs in the session
//     the output is unchanged.
//
// 17. Live Inspector (see inspector.ts, attach-cli.ts): a click on a live
//     or settled run's widget row opens the in-process Live Inspector overlay
//     (`ctx.ui.custom`), and `pi --attach-subagent <id>` runs `attach-cli.ts`
//     synchronously to print or tail `stream.jsonl`.
// 18. RPC supervision (see rpc-supervisor.ts): subagents run as `pi --mode rpc`
//     subprocesses; `stream.jsonl` records events, `extension_ui_request`
//     prompts are forwarded to the parent UI, and `deliveryState` ensures
//     single-owner completion delivery.
//     strings, finishedAt) is the gate; `version` is advisory and is quoted when
//     a shape failure is likely skew, so a newer protocol version with a
//     compatible shape still reports instead of being thrown away. An unusable
//     read is not failed on sight either: partial writes and transient errnos
//     are retried up to MAX_TRANSIENT_RESULT_FAILURES consecutive ticks, and a
//     good result at any point still wins.
//
// 19. Wait tool (`subagent_wait`): it blocks once until the named run(s) reach
//     a terminal state. With `id` it returns the same record
//     `subagent_status({ id })` returns; with `ids` too, except that a settled
//     run whose child is gone returns its output and no pane — a dead TUI frame
//     at that point, and one per child would recreate the context cost this
//     tool removes. Only a live child (running or interrupted) carries a pane,
//     as in the status list; the record retains the last snapshot, so
//     `subagent_status({ id })` can still show it. On timeout it returns the
//     current record plus the latest pane, never an error (a run still queued
//     is reported as `queued`). It adds NO second poll loop: waiters are
//     resolved by the
//     terminal transitions the existing settle watcher — and cancel, interrupt
//     and shutdown — already drive (`settleWaiters`/`notifyWaiters`), so the
//     500 ms watcher cadence is the only latency. The tool descriptions that
//     used to teach polling now teach "start, then wait once"; `subagent_status`
//     stays for the live "what is it doing right now" question.
//
// 20. Report artifact (see report.ts): every child is asked to end with a
//     fenced `subagent-report` envelope (status/summary/files/commands/
//     unresolved), and the child adds it to `result.json` as the optional
//     `report` field. When a run reports a final answer (completed or failed) the
//     parent writes the child's complete final text to `<runDir>/report.md` and
//     stores a bounded copy (`head`, the
//     envelope fields) plus the path and full byte count in `RunRecord.report`.
//     `output` keeps its exact previous meaning and truncation, so a reader
//     built before the artifact still works. Missing, malformed and skew-shaped
//     reports degrade to the plain text with `degradation` set; none of them can
//     fail a run. The pointer is what `subagent_status` and `runs.json` expose,
//     so the full report is one file read away without parsing a transcript.
//
// 21. Fan-out and dependency plans (see plan.ts, plus `advancePlanForRun`,
//     `reconcileLoadedPlans` and the cancel path here): one `subagent` call can
//     launch several children as a plan with per-step overrides and
//     `dependsOn` edges, sharing the standalone concurrency queue. Plan records
//     are persisted BESIDE the runs (`plans.json`) because one plan owns several
//     runs and outlives each of them. THREE places settle a step, and a fourth
//     invented in passing is how a plan wedges: the existing settle path, the
//     cancel path (a cancel produces no `result.json`, so the finaliser never
//     sees it), and one-shot load reconciliation. `runs.json` and `plans.json`
//     are two renames under one chain, so a crash between them leaves the plan
//     index OLDER than the run index; reconciliation therefore adopts a run the
//     plan has no record of, folds in a settlement the plan missed, and leaves a
//     step alone only while its run is queued/running/interrupted — the
//     statuses whose child can outlive a parent reload and for which the watcher
//     re-arms. Only a step with no live run is reported interrupted, never
//     complete. A plan id resolves through the management tools as well:
//     `subagent_wait({ plan })` (later waves have no run ids to name),
//     `subagent_status({ id })` and `subagent_cancel({ id })`. The status list
//     shows a plan as ONE row with its step runs folded into it, so a ten-step
//     plan cannot spend the list's detail budget ten times.
//
// 22. Typed orchestration events (see `../orchestrator/events.ts`): a run that
//     reports a final answer publishes `orchestrator:run-settled`, and a plan
//     that becomes terminal publishes `orchestrator:plan-settled` once. The
//     bus lives with the settlement gate, which is its first consumer; the
//     publisher is total, so a subscriber cannot affect a run or a plan. The
//     event is published after the state is persisted, so a subscriber that
//     reads `runs.json`/`plans.json` sees the settlement it was told about.
//
// 23. Escalated questions (see escalation.ts): a child can ask its parent a
//     blocking question and receive the answer as its tool result, or send a
// 19. Worker UI forwarding: RPC `extension_ui_request` prompts from a live
//     child are serialized and forwarded to the parent's `ctx.ui`; when no UI
//     is attached, prompts are declined immediately rather than hanging.

import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, statSync, type Dirent } from "node:fs";
import { mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import {
	openSubagentInspector,
	type InspectorScrollState,
} from "./inspector.ts";
import { StringEnum } from "@earendil-works/pi-ai";
import {
	buildChildRpcPiArgs,
	countSessionLines,
	forkLiveBranch,
	getPiInvocationParts,
	requireExistingSession,
	resolveChildExtensionPath,
	seedLineageSession,
	usesSessionFile,
	type InheritanceJustification,
	type LaunchMode,
	type ParentBranchEntry,
	type WorkerBrief,
	type WorkerLaunchScope,
} from "./handoff.ts";
import { sanitizeWorkerContext } from "./worker-brief.ts";
import type {
	ChildResult,
	DeliveryState,
	RunActivity,
	RunRecord,
	RunStatus,
} from "./domain/run.ts";
import {
	defaultSpawnRpc,
	startRpcWorker,
	type RpcStreamEvent,
	type RpcSupervisorOptions,
	type RpcWorkerHandle,
	type RpcWorkerUiHooks,
	type SpawnRpcFn,
	type SubagentActivityPhase,
	type SubagentActivityScope,
} from "./rpc-supervisor.ts";
import {
	DEFAULT_MAX_BYTES,
	DEFAULT_MAX_LINES,
	getAgentDir,
	loadSkills,
	SettingsManager,
	truncateHead,
	type ExtensionAPI,
	type ExtensionContext,
	type ToolDefinition,
	type ToolExposure,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import {
	advanceStatusState,
	classifyStatus,
	createStatusState,
	formatElapsedDuration,
	holdsChild,
	isTerminal,
	observeStatus,
	showsPane,
	statusDetail,
	withRunStatus,
	type LiveRunStatus,
	type StatusObservation,
	type StatusSnapshot,
	type SubagentStatusState,
} from "./status.ts";
import { createStatusWidget, type PlanHeaderSummary, type StatusRow } from "./widget.ts";
import { renderLifecycleCall, renderLifecycleResult } from "./cards.ts";
import { registerChildExtension } from "./bootstrap/child.ts";
import {
	REPORT_SUMMARY_DIGEST_CHARS,
	formatActivity,
	formatDuration,
	listRow,
	planListRow,
	planSummary,
	runSummary,
	truncateToolText,
} from "./presentation/run-view.ts";
import { formatRunLabel } from "./tui-format.ts";
import { formatUsage, isCompleteUsage, readSessionUsage, reconcileUsageSnapshots, type RunUsage } from "./usage.ts";
import {
	buildChildTaskPrompt,
	buildRunReport,
	parseChildReportText,
	readReportHead,
	REPORT_FILE_NAME,
	resolveChildReport,
	writeReportArtifact,
	type ChildReportValidation,
	type ReportHead,
	type RunReport,
} from "./report.ts";
import { MAX_RECENT_SETTLED, renderRunList, type ListRow } from "./listview.ts";
import {
	buildPlan,
	cancelPlan,
	cancelPlanStep,
	failPlanStep,
	markStepLaunched,
	queuedStopCandidates,
	readyStepIds,
	reconcilePlan,
	rejectPendingPlanStep,
	resolvePlan,
	settlePlanStep,
	syncPlanUsage,
	type FailurePolicy,
	type PlanRecord,
	type PlanStepRun,
	type PlanStepSpec,
	type PlanStepState,
} from "./plan.ts";
import {
	buildParentTakeoverRequest,
	classifyWorkerFailure,
	workerRecoveryIdempotencyKey,
	type ParentTakeoverHandler,
	type ParentTakeoverRequest,
	type ParentTakeoverResult,
	type ParentTakeoverState,
	type RunFailureMetadata,
	type RunRecoveryState,
	type WorkerFailureClassification,
} from "./recovery.ts";
import { shellQuote } from "./shell.ts";
import {
	LEGACY_RUNS_DIR,
	RUNS_DIR,
	createPersistenceCoordinator,
	writeJsonAtomic,
} from "./persistence/coordinator.ts";
import {
	applyMaxTurnsMargin,
	createTurnBudgetGuard,
	MAX_TURNS_ENV,
	parseChildMaxTurnsEnv,
	resolveMaxTurns,
	SUBAGENT_MAX_TURNS_MARGIN,
} from "./turn-budget.ts";
import {
	CHILD_ENV,
	clearChildLaunchEnvironment,
	clearWorkerRoleEnvironment,
	hasExplicitModelOverride,
	isChildLaunchEnvironment,
	readBooleanEnv,
	readChildLaunchEnvironment,
	readIntEnv,
	readNonNegativeIntEnv,
	readParentConfiguration,
	resolveModel,
	resolveWorkerExtensionPlan,
	validateModelSelection,
} from "./configuration.ts";
import {
	sanitizeCapabilities,
	sanitizeRole,
	sanitizeSkills,
	sanitizeTools,
} from "./worker-options.ts";
import {
	WORKER_GRANT_CONSUMED_CONTRACT_VERSION,
	WORKER_GRANT_CONSUMED_ENTRY_TYPE,
	WORKER_AUTHORIZATION_OPTIONS,
	WORKER_AUTHORIZATION_PREFIX,
	WORKER_LAUNCH_ENV,
	authorizationContextMatchesLaunch,
	authorizedChoiceForDuration,
	buildWorkerAuthorizationRequest,
	buildWorkerBriefFromDecision,
	buildWorkerLaunchRecordFromDecision,
	capWorkerToolsForRole,
	cleanWorkerTools,
	requestWorkerAuthorization,
	parseWorkerAuthorizationResponse,
	parseWorkerLaunchRecordEnv,
	resolveWorkerLaunchDecision,
	serializeWorkerLaunchRecord,
	validateExactWorkerGrant,
	validateWorkerAuthorizationRequest,
	workerDefaultModeSource,
	workerExecutionMode,
	workerRepoId,
	workerRoleOperationCeiling,
	type WorkerAuthorizationHandler,
	type WorkerLaunchDecision,
	type WorkerLaunchRecord,
} from "./worker-authorization.ts";
import {
	ALL_CAPABILITIES,
	CONTEXT_DELTA_KINDS,
	LOOP_BLOCKS_PER_TURN,
	REJECTION_LOG_ENTRY_TYPE,
	WORKER_POLICY_SYNC_OPTIONS,
	WORKER_POLICY_SYNC_PREFIX,
	buildInvalidWorkerPolicyRejection,
	buildUnavailableWorkerPolicyRejection,
	buildWorkerPolicySyncRequest,
	createSkillRegistry,
	ORCHESTRATION_EVENTS,
	PARENT_TAKEOVER_MESSAGE_TYPE,
	createLoopState,
	createPolicySession,
	createStructuralCatalog,
	defaultExecutionModeInfo,
	discoverUserOnlySkills,
	isCanonicalExactId,
	redactSecrets,
	resolveRepoPolicyContext,
	sessionPolicyFile,
	evaluateLoop,
	explainWorkerReadOnlyToolBlock,
	invocationLabel,
	isReadOnlyWorkerBashRole,
	isReadOnlyWorkerToolAllowed,
	loopSignature,
	parseWorkerPolicySyncResponse,
	publishOrchestrationEvent,
	recordCall,
	recordResult,
	recordStructuralCatalogRebuild,
	refreshStructuralCatalog,
	registerContextDeltaRuntime,
	requestExecutionMode,
	requestWorkerPolicySync,
	resetLoopTurn,
	resolveSubagentWaitRef,
	reviewChangeKey,
	subscribeOrchestrationEvent,
	type AuthorizationContext,
	type AuthorizationDecision,
	type Capability,
	type CapabilityRegistry,
	type ChildActivitySummary,
	type ParentTakeoverCompletionPayload,
	type ContextDeltaEmitter,
	type ContextDeltaInput,
	type ExecutionModeInfo,
	type PermissionRule,
	type RoleEnabledCheckPayload,
	type RoleEnabledCheckResult,
	type SkillDescriptor,
	type SkillEligibility,
	type SkillRegistry,
	type SkillSelectionContext,
	type SkillSelectionResult,
	type SkillTrigger,
	type StructuralCatalog,
	type StructuralCatalogInput,
	type SubagentDispatchPayload,
	type WorkerPolicySyncHandler,
} from "../orchestrator/events.ts";

const ATTACH_FLAG = "attach-subagent";
const ROLE_BASELINE_SKILLS: Readonly<Record<string, readonly string[]>> = {
	coder: ["tdd", "commit", "prove-it-works"],
	reviewer: ["review-change"],
	"security-reviewer": ["interrogate"],
	explore: [],
	research: [],
	oracle: [],
};
const ROLE_BASELINE_SKILL_MAP: Readonly<Record<string, readonly string[]>> = Object.assign(
	Object.create(null),
	ROLE_BASELINE_SKILLS,
);

export function getRoleBaselineSkills(role: string | undefined): readonly string[] {
	if (typeof role !== "string") return [];
	const normalized = role.trim().toLowerCase();
	if (!normalized || !Object.hasOwn(ROLE_BASELINE_SKILL_MAP, normalized)) return [];
	return ROLE_BASELINE_SKILL_MAP[normalized]!;
}
/** How often the live widget re-renders while any run is active or starting. */
const WIDGET_ACTIVE_TICK_MS = 200;
/** How often the live widget re-renders when no run is active/starting (e.g. queued/interrupted). */
const WIDGET_IDLE_TICK_MS = 1_000;
/**
 * Default bound for one `subagent_wait` call (local patch 19).
 *
 * Long enough that a real delegation rarely times out, short enough that a model
 * that mistyped an id is not blocked for a whole session. A timed-out wait is a
 * normal result, never an error.
 */
const DEFAULT_WAIT_TIMEOUT_MS = 600_000;
/** Widget key, so pi can replace and clear our widget without touching others. */
const WIDGET_KEY = "subagent-status";
/** Poll cadence while waiting for a child to confirm an interrupt. */
const INTERRUPT_POLL_MS = 100;
const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
/** Selectable handoff modes for the `subagent` tool; `resume` is not selectable. */
const HANDOFF_MODES = ["standalone", "lineage", "fork"] as const;
const EXTENSION_PATH = fileURLToPath(import.meta.url);
const RESULT_MESSAGE_TYPE = "subagent-result";
const REVIEW_RESULT_ENTRY_TYPE = "subagent-review-result";
const PARENT_TAKEOVER_OPTIONS = ["Allow parent takeover", "Deny"] as const;

/**
 * The `subagent` tool's description, as a value because `prepareLoadout` appends
 * to it when — and only when — the management tools are hidden from the model.
 */
const SUBAGENT_DESCRIPTION =
	"Start a non-blocking delegated RPC subagent (max 8, parent model by default). Pass task or tasks[] plan (dependsOn, failurePolicy: continue/stop, retryLimit), handoff (standalone|lineage|fork), role (explore|research|oracle|coder|reviewer|security-reviewer). Wait once via subagent_wait.";

function workerModeSelection(
	role: string | undefined,
	parentMode: ExecutionModeInfo | undefined,
): { mode: AuthorizationContext["mode"]; modeSource: AuthorizationContext["modeSource"] } {
	if (parentMode?.modeSource === "explicit") {
		return { mode: parentMode.mode, modeSource: "explicit" };
	}
	const mode = workerExecutionMode(role);
	return {
		mode,
		modeSource: workerDefaultModeSource(role, mode),
	};
}

const FALLBACK_CHILD_DEFAULT_TOOLS = ["read", "bash", "edit", "write"] as const;

interface WorkerToolResolutionContext {
	activeTools: readonly string[];
	cwd: string;
	trusted: boolean;
}

function childDefaultTools(cwd: string, trusted: boolean): string[] {
	const configured = SettingsManager.create(cwd, getAgentDir(), { projectTrusted: trusted }).getDefaultTools();
	return configured ? cleanWorkerTools(configured) : [...FALLBACK_CHILD_DEFAULT_TOOLS];
}

/**
 * Resolve the exact loadout shared by the brief and child argv. Plain lists
 * replace the selection; an omitted list retains the parent's active snapshot.
 * Modifiers alone are applied in order to the CHILD's configured defaults, as
 * Pi does, rather than to the parent's potentially different active tools.
 */
function resolveWorkerTools(
	requested: readonly string[] | undefined,
	context: WorkerToolResolutionContext,
): string[] {
	const requestedTools = cleanWorkerTools(requested ?? context.activeTools);
	const modifiers = requestedTools.filter((tool) => tool.startsWith("+") || tool.startsWith("-"));
	if (modifiers.length > 0 && modifiers.length !== requestedTools.length) {
		throw new Error("Worker tool names cannot be mixed with +name or -name entries");
	}
	const base = modifiers.length > 0 ? childDefaultTools(context.cwd, context.trusted) : requestedTools;
	for (const tool of [...requestedTools, ...base]) {
		if (!/^[+-]?[A-Za-z0-9][A-Za-z0-9_.:-]*$/u.test(tool)) {
			throw new Error(`Invalid exact worker tool ID: ${tool}`);
		}
	}
	if (modifiers.length === 0) return [...new Set(requestedTools)];

	const resolved = [...base];
	for (const entry of requestedTools) {
		const name = entry.slice(1);
		const index = resolved.indexOf(name);
		if (entry.startsWith("+") && index === -1) resolved.push(name);
		else if (entry.startsWith("-") && index !== -1) resolved.splice(index, 1);
	}
	// Deduplicate only AFTER ordered evaluation; the same final list is used in
	// the brief and passed as a plain allowlist so transcript state cannot widen it.
	return [...new Set(resolved)];
}

function runTaskId(run: RunRecord): string {
	return run.recovery?.taskId ?? run.stepId ?? run.id;
}

function runOperationId(run: RunRecord): string {
	return run.recovery?.operationId ?? run.stepId ?? run.id;
}

function workerLaunchScope(run: RunRecord, ctx: ExtensionContext): WorkerLaunchScope {
	return {
		parentSessionId: ctx.sessionManager.getSessionId(),
		workerId: run.id,
		runId: run.id,
		taskId: runTaskId(run),
		repoId: workerRepoId(run.cwd),
	};
}

function workerPolicyRepoId(cwd: string): { id: string; filePath?: string } {
	try {
		const repo = resolveRepoPolicyContext(cwd);
		return { id: repo.id, filePath: repo.filePath };
	} catch {
		return { id: workerRepoId(cwd) };
	}
}

const WORKER_EXECUTION_MODES = new Set<AuthorizationContext["mode"]>([
	"auto",
	"plan",
	"implement",
	"review",
]);

function workerModeValue(value: unknown): AuthorizationContext["mode"] | undefined {
	return typeof value === "string" && WORKER_EXECUTION_MODES.has(value as AuthorizationContext["mode"])
		? (value as AuthorizationContext["mode"])
		: undefined;
}

/**
 * A persisted brief is trusted only for the exact run identity and role it was
 * recorded for. A stale or transplanted brief must never supply permissions or
 * override the recorded execution mode.
 */
function workerBriefMatchesRun(
	run: RunRecord,
	brief: WorkerBrief | undefined,
	expected: {
		role: string;
		parentSessionId?: string;
		mode?: AuthorizationContext["mode"];
	},
): brief is WorkerBrief {
	if (!brief || typeof brief !== "object") return false;
	const ceiling = brief.authorizationCeiling;
	if (!ceiling || typeof ceiling !== "object") return false;
	const repoId = workerRepoId(run.cwd);
	if (ceiling.workerId !== run.id || ceiling.runId !== run.id) return false;
	if (ceiling.taskId !== runTaskId(run)) return false;
	if (ceiling.repoId !== repoId || brief.repoScope?.repoId !== repoId) return false;
	if (expected.parentSessionId !== undefined && ceiling.parentSessionId !== expected.parentSessionId) {
		return false;
	}
	if (sanitizeRole(brief.roleId) !== expected.role || sanitizeRole(ceiling.roleId) !== expected.role) {
		return false;
	}
	const roleCeiling = workerRoleOperationCeiling(expected.role);
	if (brief.roleOperationCeiling !== roleCeiling || ceiling.roleOperationCeiling !== roleCeiling) {
		return false;
	}
	if (!Array.isArray(brief.grantedTools) || !Array.isArray(brief.capabilityCeiling)) return false;
	if (brief.mode !== ceiling.mode) return false;
	const briefMode = workerModeValue(brief.mode);
	if (!briefMode) return false;
	if (expected.mode !== undefined && briefMode !== expected.mode) return false;
	return true;
}

function resolveRecordedWorkerProfile(
	run: RunRecord,
	parentSessionId?: string,
): {
	role: string;
	mode: AuthorizationContext["mode"];
	modeSource: AuthorizationContext["modeSource"];
	trustedBrief: WorkerBrief | undefined;
	policyVersion: number;
} {
	const role = sanitizeRole(run.role) ?? "coder";
	const runMode = workerModeValue(run.executionMode);
	const existingBrief = run.workerBrief;
	const trustedBrief =
		existingBrief &&
		workerBriefMatchesRun(run, existingBrief, {
			role,
			...(parentSessionId !== undefined ? { parentSessionId } : {}),
			...(runMode !== undefined ? { mode: runMode } : {}),
		})
			? existingBrief
			: undefined;
	const mode = runMode ?? trustedBrief?.mode ?? workerExecutionMode(role);
	const modeSource = run.executionModeSource ?? workerDefaultModeSource(role, mode);
	const policyVersion =
		trustedBrief &&
		Number.isSafeInteger(trustedBrief.authorizationCeiling.policyVersion) &&
		trustedBrief.authorizationCeiling.policyVersion >= 1
			? trustedBrief.authorizationCeiling.policyVersion
			: 1;
	return { role, mode, modeSource, trustedBrief, policyVersion };
}

/**
 * Resolve the recorded tool scope. The run's recorded selection is
 * authoritative; a consistent brief can only narrow it. Explicit empty stays
 * empty, while an omitted legacy list may still fall back to a trusted brief
 * or the active parent snapshot.
 */
function resolveRecordedRunTools(
	run: RunRecord,
	trustedBrief: WorkerBrief | undefined,
	activeTools?: readonly string[],
): string[] {
	const context = { activeTools: activeTools ?? [], cwd: run.cwd, trusted: run.trusted };
	let tools: string[];
	if (run.tools !== undefined) {
		if (!Array.isArray(run.tools)) throw new Error("Recorded worker tools must be an array.");
		tools = resolveWorkerTools(run.tools, context);
		if (trustedBrief) {
			const allowed = new Set(cleanWorkerTools(trustedBrief.grantedTools));
			tools = tools.filter((tool) => allowed.has(tool));
		}
	} else if (trustedBrief) {
		tools = cleanWorkerTools(trustedBrief.grantedTools);
	} else if (run.workerBrief !== undefined) {
		// A brief exists but does not belong to this run/role; fail closed.
		tools = [];
	} else if (activeTools !== undefined) {
		tools = resolveWorkerTools(undefined, context);
	} else {
		tools = [];
	}
	return capWorkerToolsForRole(tools, run.role);
}

/**
 * Resolve the recorded capability ceiling. Omitted and explicit empty both
 * mean no requested ceiling; a consistent brief can only narrow recorded
 * capabilities, never introduce a stale capability that the run did not record.
 */
function resolveRecordedRunCapabilities(
	run: RunRecord,
	trustedBrief: WorkerBrief | undefined,
): string[] {
	let capabilities: string[];
	if (run.capabilities !== undefined) {
		if (!Array.isArray(run.capabilities)) throw new Error("Recorded worker capabilities must be an array.");
		capabilities = [...new Set(sanitizeCapabilities(run.capabilities) ?? [])];
	} else {
		capabilities = [];
	}
	if (trustedBrief) {
		const allowed = new Set(cleanWorkerTools(trustedBrief.capabilityCeiling));
		capabilities = capabilities.filter((capability) => allowed.has(capability));
	}
	return capabilities;
}

function sameStringSet(left: readonly unknown[], right: readonly unknown[]): boolean {
	if (!Array.isArray(left) || !Array.isArray(right)) return false;
	const cleanLeft = left.filter((entry): entry is string => typeof entry === "string");
	const cleanRight = right.filter((entry): entry is string => typeof entry === "string");
	if (cleanLeft.length !== left.length || cleanRight.length !== right.length) return false;
	const sortedLeft = [...new Set(cleanLeft)].sort();
	const sortedRight = [...new Set(cleanRight)].sort();
	return sortedLeft.length === sortedRight.length && sortedLeft.every((entry, index) => entry === sortedRight[index]);
}

function workerBriefMatchesDecision(brief: WorkerBrief | undefined, decision: WorkerLaunchDecision): boolean {
	if (!brief || typeof brief !== "object") return false;
	const ceiling = brief.authorizationCeiling;
	if (!ceiling || typeof ceiling !== "object") return false;
	if (brief.contractVersion !== 1) return false;
	if (
		ceiling.parentSessionId !== decision.parentSessionId ||
		ceiling.workerId !== decision.workerId ||
		ceiling.runId !== decision.runId ||
		ceiling.taskId !== decision.taskId ||
		ceiling.repoId !== decision.briefRepoId ||
		brief.repoScope?.repoId !== decision.briefRepoId
	) {
		return false;
	}
	if (
		brief.roleId !== decision.role ||
		ceiling.roleId !== decision.role ||
		brief.roleOperationCeiling !== decision.permissions.roleOperationCeiling ||
		ceiling.roleOperationCeiling !== decision.permissions.roleOperationCeiling
	) {
		return false;
	}
	if (brief.mode !== decision.mode || ceiling.mode !== decision.mode) return false;
	if (ceiling.policyVersion !== decision.policyVersion) return false;
	if (!sameStringSet(brief.grantedTools, decision.permissions.tools)) return false;
	if (!sameStringSet(brief.grantedCapabilities, decision.grant.capabilities)) return false;
	if (!sameStringSet(brief.capabilityCeiling, decision.permissions.capabilityCeiling)) return false;
	if (!sameStringSet(brief.grantedIntegrations, decision.permissions.integrations)) return false;
	return true;
}

function consumeRunWorkerLaunchDecision(
	run: RunRecord,
	ctx: ExtensionContext,
	activeTools: readonly string[],
	capabilityRegistry: CapabilityRegistry | undefined,
	preparedDecisions: Map<string, WorkerLaunchDecision>,
): WorkerLaunchDecision {
	const prepared = preparedDecisions.get(run.id);
	preparedDecisions.delete(run.id);
	return prepared ?? resolveRunWorkerLaunchDecision(run, ctx, activeTools, capabilityRegistry);
}

/** Resolve one immutable launch authorization decision for a prepared run. */
function resolveRunWorkerLaunchDecision(
	run: RunRecord,
	ctx: ExtensionContext,
	activeTools: readonly string[],
	capabilityRegistry?: CapabilityRegistry,
): WorkerLaunchDecision {
	const parentSessionId = ctx.sessionManager.getSessionId();
	const profile = resolveRecordedWorkerProfile(run, parentSessionId);
	const role = profile.role;
	const mode = profile.mode;
	const modeSource = profile.modeSource;
	const requestedTools = resolveRecordedRunTools(run, profile.trustedBrief, activeTools);
	const capabilityCeiling = resolveRecordedRunCapabilities(run, profile.trustedBrief);
	const repo = workerPolicyRepoId(run.cwd);
	let parentSessionPolicyFile: string | undefined;
	try {
		const parentSessionFile = ctx.sessionManager.getSessionFile?.();
		if (parentSessionFile) parentSessionPolicyFile = sessionPolicyFile(parentSessionFile);
	} catch {
		parentSessionPolicyFile = undefined;
	}
	const handoffMode = run.mode === "resume" ? "standalone" : (run.mode ?? "standalone");
	return resolveWorkerLaunchDecision({
		parentSessionId,
		workerId: run.id,
		runId: run.id,
		taskId: runTaskId(run),
		repoId: repo.id,
		briefRepoId: workerRepoId(run.cwd),
		...(repo.filePath ? { repoPolicyFile: repo.filePath } : {}),
		...(parentSessionPolicyFile ? { parentSessionPolicyFile } : {}),
		role,
		mode,
		modeSource,
		requestedTools,
		capabilityCeiling,
		policyVersion: profile.policyVersion,
		...(capabilityRegistry ? { capabilityRegistry } : {}),
		briefInputs: {
			task: run.task,
			artifactScope: ["."],
			eligibleSkills: run.eligibleSkills ?? [],
			inputs: {},
			completionCriteria: [
				"Complete the bounded task without exceeding the recorded repo, role, mode, grant, or skill scope.",
			],
			verificationCriteria: ["Run focused verification and report the actual commands and results."],
			handoff: {
				mode: handoffMode,
				...(run.inheritanceJustification
					? { justification: run.inheritanceJustification }
					: {}),
			},
		},
	});
}

/** Build the brief from one immutable launch decision, never from unverified claims. */
function buildRunWorkerBrief(
	run: RunRecord,
	ctx: ExtensionContext,
	activeTools: readonly string[],
	capabilityRegistry: CapabilityRegistry | undefined,
	preparedDecisions: Map<string, WorkerLaunchDecision>,
): WorkerBrief {
	const decision = resolveRunWorkerLaunchDecision(run, ctx, activeTools, capabilityRegistry);
	preparedDecisions.set(run.id, decision);
	return buildWorkerBriefFromDecision(decision);
}

async function writeRunWorkerBrief(
	run: RunRecord,
	ctx: ExtensionContext,
	activeTools: readonly string[],
	capabilityRegistry: CapabilityRegistry | undefined,
	preparedDecisions: Map<string, WorkerLaunchDecision>,
): Promise<void> {
	if (!run.workerBrief) {
		run.workerBrief = buildRunWorkerBrief(
			run,
			ctx,
			activeTools,
			capabilityRegistry,
			preparedDecisions,
		);
	}
	const initialPrompt = buildChildTaskPrompt(run.workerBrief);
	await writeFile(path.join(run.runDir, "brief.json"), `${JSON.stringify(run.workerBrief, null, 2)}\n`, {
		encoding: "utf8",
		mode: 0o600,
	});
	await writeFile(path.join(run.runDir, "task.md"), initialPrompt, { encoding: "utf8", mode: 0o600 });
}

function tmuxSessionName(sessionId: string): string {
	return `pi-agent-${sessionId}`;
}

function attachFlagValue(argv: string[]): string | undefined {
	const flag = `--${ATTACH_FLAG}`;
	for (let index = 2; index < argv.length; index++) {
		const argument = argv[index];
		if (argument === "--") break;
		if (argument === flag) {
			const value = argv[index + 1];
			return !value || value.startsWith("--") ? "" : value;
		}
		if (argument.startsWith(`${flag}=`)) return argument.slice(flag.length + 1);
	}
	return undefined;
}

function updateAttachCommand(run: RunRecord): void {
	run.attachCommand = `pi --${ATTACH_FLAG} ${shellQuote(run.id)}`;
}

function attachToSubagentAndExit(rawTarget: string): never {
	const target = rawTarget.trim();
	if (!target) {
		console.error(`Error: --${ATTACH_FLAG} requires the session id printed by the subagent tool.`);
		process.exit(2);
	}

	const cliPath = path.join(path.dirname(fileURLToPath(import.meta.url)), "attach-cli.ts");
	const result = spawnSync(process.execPath, [cliPath, target], { stdio: "inherit" });
	if (result.error) {
		console.error(`Error attaching to subagent: ${result.error.message}`);
		process.exit(1);
	}
	process.exit(result.status ?? (result.signal ? 1 : 0));
}

/** Mark inheritance setup/provenance failures as nonretryable, not launch-unavailable. */
function inheritanceError(message: string): Error {
	const error = new Error(message);
	Object.defineProperty(error, "workerNonRetryable", { value: true });
	return error;
}

/** Record explicit user approval for the exact inheritance scope. */
async function requireInheritanceJustification(
	run: RunRecord,
	ctx: ExtensionContext,
): Promise<InheritanceJustification> {
	const mode = run.mode ?? "standalone";
	const launch = workerLaunchScope(run, ctx);
	if (run.inheritanceJustification) {
		const existing = run.inheritanceJustification;
		if (existing.recordedBy !== "user" || !existing.justificationId.trim() || !existing.reason.trim()) {
			throw inheritanceError("Inheritance justification must be non-empty and recorded by the user.");
		}
		for (const field of ["parentSessionId", "workerId", "runId", "taskId", "repoId"] as const) {
			if (existing[field] !== launch[field]) throw inheritanceError(`Inheritance justification scope mismatch: ${field}`);
		}
		return existing;
	}
	if (!ctx.hasUI || typeof ctx.ui?.confirm !== "function") {
		throw inheritanceError(`${mode} inheritance requires a structured justification recorded by the user through an interactive UI.`);
	}
	const approved = await ctx.ui.confirm(
		"Approve worker transcript inheritance",
		`Allow ${mode} inheritance for this exact parent/worker/run/task/repo scope?\n${JSON.stringify(launch)}\n` +
			"The complete standalone brief is still required. Transcript content never supplies grants or widens authority.",
	);
	if (!approved) {
		throw inheritanceError(`${mode} inheritance requires a structured justification recorded by the user.`);
	}
	const justification: InheritanceJustification = {
		justificationId: `justification:${randomUUID()}`,
		recordedBy: "user",
		reason: `User explicitly approved ${mode} inheritance for this exact worker scope; transcript content grants no authority.`,
		...launch,
	};
	run.inheritanceJustification = justification;
	return justification;
}

/**
 * Materialise the child's session file for a handoff mode and record how many
 * leading lines the run inherited.
 *
 * Called at tool-call time rather than at launch: a queued run's parent keeps
 * talking while it waits, so snapshotting on dequeue would hand over a branch
 * that has already moved on. `usageFromLine` becomes the usage baseline, so
 * inherited turns are never charged to the child.
 */
async function prepareHandoffSession(run: RunRecord, ctx: ExtensionContext): Promise<void> {
	// `resume` never reaches here: the `subagent` tool's enum excludes it and
	// `subagent_resume` handles its own baseline. See subagent_resume.
	const mode = run.mode ?? "standalone";
	if (!usesSessionFile(mode) || mode === "resume") return;
	await requireInheritanceJustification(run, ctx);

	const parentFile = ctx.sessionManager.getSessionFile();
	if (!parentFile) throw new Error("The parent session has no session file to hand off from.");
	const target = path.join(run.runDir, "session", `${mode}.jsonl`);

	if (mode === "lineage") {
		await seedLineageSession({ sessionFile: target, id: run.id, cwd: run.cwd, parentSession: parentFile });
		run.sessionFile = target;
		run.usageFromLine = 1; // header only
		return;
	}

	// `fork`: snapshot the parent's live branch. getBranch() returns
	// ancestors-first with the leaf last, which is exactly the order pi adopts
	// as the active branch on load. See handoff.ts for why forkFrom is not
	// used here.
	//
	// The live manager is used rather than re-opening the file: its leaf is the
	// pointer the user is actually on, and pi appends synchronously, so there is
	// nothing on disk that ctx does not already have. Falling back to the
	// reopened manager's leaf would silently reintroduce the wrong-branch trap,
	// because that value is just the file's last line.
	const leafId = ctx.sessionManager.getLeafId();
	if (!leafId) throw new Error("The parent session has no active branch to fork.");
	const branch = ctx.sessionManager.getBranch(leafId) as unknown as ParentBranchEntry[];
	if (branch.length === 0) throw new Error("The parent session has no conversation to fork.");
	const forked = await forkLiveBranch({ sessionFile: target, branch, id: run.id, cwd: run.cwd, parentSession: parentFile });
	run.sessionFile = forked.sessionFile;
	run.usageFromLine = 1 + forked.inheritedEntries; // header + inherited entries
}

/**
 * True when `run`'s run directory still contains the session file of some other
 * run that is still in flight.
 *
 * `subagent_resume` allocates a fresh run dir but keeps the ancestor's
 * transcript, so the file outliving its own directory is normal, and deleting
 * that directory is destructive to whoever still holds it.
 */
function runDirOwnsLiveTranscript(run: RunRecord, runs: ReadonlyMap<string, RunRecord> | Iterable<RunRecord>): boolean {
	if (!run.runDir) return false;
	const candidates = runs instanceof Map ? runs.values() : runs;
	for (const other of candidates) {
		if (other.id === run.id) continue;
		// holdsChild, not !isTerminal: an interrupted run's child is still alive
		// and still holds its transcript open, so its run dir is just as load
		// bearing as a running one's.
		if (!holdsChild(other.status)) continue;
		if (!other.sessionFile) continue;
		if (isSameOrDescendant(run.runDir, other.sessionFile)) return true;
	}
	return false;
}

function textFromAssistant(message: Record<string, unknown>): string {
	const content = message.content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((part): part is { type: "text"; text: string } => {
			return Boolean(part && typeof part === "object" && part.type === "text" && typeof part.text === "string");
		})
		.map((part) => part.text)
		.join("\n");
}

const MAX_PASSED_COMMANDS = 50;
const MAX_COMMAND_LENGTH = 512;

function sanitizeRunText(value: string): string {
	const sanitized = sanitizeWorkerContext(value);
	return typeof sanitized === "string" ? sanitized : redactSecrets(value);
}

function isReadOnlySubagentRole(role?: string): boolean {
	return isReadOnlyWorkerBashRole(role);
}

function extractSkillNameFromEntry(entry: string): string | null {
	const normalized = path.posix.normalize(entry.replace(/\\/g, "/")).replace(/\/+$/, "");
	if (!normalized || normalized === "." || normalized === "..") return null;
	if (!normalized.includes("/")) return normalized.toLowerCase();
	const base = path.posix.basename(normalized);
	if (base.toLowerCase() === "skill.md") {
		const parent = path.posix.basename(path.posix.dirname(normalized));
		return parent && parent !== "." && parent !== "/" ? parent.toLowerCase() : null;
	}
	return base.toLowerCase();
}

function isBareSkillReference(entry: string): boolean {
	const normalized = entry.trim().replace(/\\/g, "/");
	if (!normalized || normalized === "." || normalized === "..") return false;
	return !normalized.includes("/");
}

function isSkillsRootEntry(entry: string): boolean {
	const normalized = path.posix.normalize(entry.replace(/\\/g, "/")).replace(/\/+$/, "");
	return normalized === "skills" || normalized.endsWith("/skills");
}

function resolveSkillFileSync(skillName: string, cwd: string): string | undefined {
	const localSkill = path.join(cwd, "skills", skillName, "SKILL.md");
	if (existsSync(localSkill)) return localSkill;
	const harnessRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
	const harnessSkill = path.join(harnessRoot, "skills", skillName, "SKILL.md");
	if (existsSync(harnessSkill)) return harnessSkill;
	return undefined;
}

interface ResolvedWorkerSkills {
	paths: string[] | undefined;
	eligibleSkillIds: string[];
}

interface ResolveWorkerSkillOptions {
	registry?: SkillRegistry;
	mode: AuthorizationContext["mode"];
}

function harnessSkillsRoot(): string {
	return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
}

function existingSkillFile(candidate: string): string | undefined {
	if (!existsSync(candidate)) return undefined;
	let file = candidate;
	if (statSync(candidate).isDirectory()) file = path.join(candidate, "SKILL.md");
	if (!existsSync(file) || !statSync(file).isFile()) return undefined;
	return file;
}

function resolveExplicitSkillFile(entry: string, cwd: string): string | undefined {
	const direct = existingSkillFile(path.isAbsolute(entry) ? entry : path.resolve(cwd, entry));
	if (direct) return direct;
	// Catalog lookup by name is only for bare skill IDs. A missing explicit
	// path must reject the offending path instead of mounting a same-basename
	// catalog skill.
	if (!isBareSkillReference(entry)) return undefined;
	const name = extractSkillNameFromEntry(entry);
	return name ? resolveSkillFileSync(name, cwd) : undefined;
}

/** Reviewed production trigger/eligibility metadata for canonical agent-loadable skills. */
const PRODUCTION_SKILL_SELECTION: Readonly<
	Record<string, { triggers: readonly SkillTrigger[]; eligibility: SkillEligibility }>
> = {
	tdd: { triggers: [{ on: "implementation", roles: ["coder"] }], eligibility: {} },
	commit: { triggers: [{ on: "implementation", roles: ["coder"] }], eligibility: {} },
	"prove-it-works": { triggers: [{ on: "implementation", roles: ["coder"] }], eligibility: {} },
	"review-change": { triggers: [{ on: "review", roles: ["reviewer"] }], eligibility: {} },
	interrogate: { triggers: [{ on: "review", roles: ["security-reviewer"] }], eligibility: {} },
	"diagnosing-bugs": {
		triggers: [{ on: "implementation", roles: ["coder"], modes: ["auto", "implement"] }],
		eligibility: { modes: ["auto", "implement"], roles: ["coder"] },
	},
};

/** Build descriptors only for actual files; explicit unknown IDs remain unknown to the selector. */
function createDefaultWorkerSkillRegistry(
	role: string | undefined,
	explicitSkills: readonly string[],
	cwd: string,
): SkillRegistry {
	const registry = createSkillRegistry();
	const harnessRoot = harnessSkillsRoot();
	const userOnly = new Set([
		...discoverUserOnlySkills(),
		...discoverUserOnlySkills(cwd),
		...discoverUserOnlySkills(harnessRoot),
	]);
	const baseline = getRoleBaselineSkills(role);
	const normalizedRole = role?.trim().toLowerCase();
	const candidates = new Map<string, { file: string; mountPath: string; source: string }>();
	const add = (id: string, file: string, source: string, mountPath = file): void => {
		const existing = candidates.get(id);
		if (existing && path.resolve(existing.file) !== path.resolve(file)) {
			throw new Error(`Conflicting paths for exact skill ID ${id} (${source}); reference rejected.`);
		}
		candidates.set(id, { file, mountPath, source });
	};
	for (const name of baseline) {
		const file = resolveSkillFileSync(name, cwd);
		if (file) add(name, file, `role default ${name}`);
	}
	for (const [name, metadata] of Object.entries(PRODUCTION_SKILL_SELECTION)) {
		// Register only skills that can actually be selected for this role. A
		// malformed unrelated catalog skill must not reject a valid role request.
		if (!normalizedRole) continue;
		const triggerMatches = metadata.triggers.some(
			(trigger) => trigger.roles === undefined || trigger.roles.some((r) => r.toLowerCase() === normalizedRole),
		);
		const eligibilityMatches =
			metadata.eligibility.roles === undefined ||
			metadata.eligibility.roles.some((r) => r.toLowerCase() === normalizedRole);
		if (!triggerMatches || !eligibilityMatches) continue;
		const file = resolveSkillFileSync(name, cwd);
		if (file) add(name, file, name);
	}
	for (const entry of explicitSkills) {
		if (isSkillsRootEntry(entry)) {
			throw new Error(
				`Skill reference "${entry}" rejected (malformed): cannot mount an entire skills directory; select exact eligible skills so user-only skills remain locked.`,
			);
		}
		const id = extractSkillNameFromEntry(entry);
		const directPath = path.isAbsolute(entry) ? entry : path.resolve(cwd, entry);
		const direct = existingSkillFile(directPath);
		const directIsFile = existsSync(directPath) && statSync(directPath).isFile();
		const file = resolveExplicitSkillFile(entry, cwd);
		if (id && file) {
			// A bare name resolved through the harness catalog must not be forwarded
			// as a child-cwd-relative path. Preserve a relative reference only when
			// that exact file is directly addressable from the child's cwd.
			const mountPath = !path.isAbsolute(entry) && directIsFile && direct && path.resolve(direct) === path.resolve(file)
				? entry
				: file;
			add(id, file, entry, mountPath);
		}
	}

	if (candidates.size === 0) return registry;
	// Validate the exact files with the same loader the child uses. This catches
	// frontmatter name/description errors, actual user-only flags, duplicate files,
	// and cross-reference name collisions before a worker is spawned.
	const loaded = loadSkills({
		cwd,
		skillPaths: [...candidates.values()].map((candidate) => candidate.file),
		includeDefaults: false,
	});
	if (loaded.diagnostics.length > 0) {
		const sourceByFile = new Map<string, string>();
		for (const candidate of candidates.values()) {
			sourceByFile.set(path.resolve(candidate.file), candidate.source);
		}
		const detail = loaded.diagnostics
			.map((diagnostic) => {
				const diagnosticPath = (diagnostic as { path?: unknown }).path;
				const source = typeof diagnosticPath === "string" ? sourceByFile.get(path.resolve(diagnosticPath)) : undefined;
				const where = source ? ` for "${source}"` : typeof diagnosticPath === "string" && diagnosticPath ? ` (${diagnosticPath})` : "";
				return `${diagnostic.type}: ${diagnostic.message}${where}`;
			})
			.join("; ");
		throw new Error(String(sanitizeWorkerContext(`Skill reference rejected (${detail})`)));
	}
	const loadedByFile = new Map(loaded.skills.map((skill) => [path.resolve(skill.filePath), skill]));
	for (const [id, candidate] of candidates) {
		const { file, mountPath, source } = candidate;
		const actual = loadedByFile.get(path.resolve(file));
		if (!actual) throw new Error(`Skill reference "${source}" did not resolve to exactly one loadable file; reference rejected.`);
		if (actual.name !== id) {
			throw new Error(`Skill reference "${source}" resolves to a different skill name ${actual.name}; reference rejected.`);
		}
		const invocation: SkillDescriptor["invocation"] =
			userOnly.has(id.toLowerCase()) || actual.disableModelInvocation ? "user-only" : "agent-loadable";
		const metadata = invocation === "agent-loadable" ? PRODUCTION_SKILL_SELECTION[id.toLowerCase()] : undefined;
		registry.registerSkill({
			id,
			path: mountPath,
			invocation,
			triggers: metadata?.triggers ?? [],
			eligibility: metadata?.eligibility ?? {},
			roleDefaultFor: role && baseline.includes(id) ? [role] : [],
			body: "",
		});
	}
	return registry;
}

function workerSkillReference(registry: SkillRegistry, entry: string, cwd: string): string {
	const directPath = path.isAbsolute(entry) ? entry : path.resolve(cwd, entry);
	const canUseBasename = isBareSkillReference(entry) || Boolean(existingSkillFile(directPath));
	const name = canUseBasename ? extractSkillNameFromEntry(entry) : null;
	const candidates = [...new Set([entry, name, directPath].filter((id): id is string => Boolean(id)))];
	for (const candidate of candidates) {
		if (registry.getSkill(candidate)) return candidate;
	}
	return name ?? entry;
}

function resolveWorkerSkills(
	role: string | undefined,
	explicitSkills: readonly string[] | undefined,
	cwd: string,
	options: ResolveWorkerSkillOptions,
): ResolvedWorkerSkills {
	if (Array.isArray(explicitSkills)) {
		for (const entry of explicitSkills as readonly unknown[]) {
			if (typeof entry !== "string") {
				const offending = entry === undefined ? "undefined" : JSON.stringify(entry);
				throw new Error(
					String(
						sanitizeWorkerContext(
							`Skill reference ${offending} rejected (malformed): expected a skill name or path string.`,
						),
					),
				);
			}
		}
	}
	const cleanedExplicit = sanitizeSkills(explicitSkills) ?? [];
	const registry = options.registry ?? createDefaultWorkerSkillRegistry(role, cleanedExplicit, cwd);
	const normalizedRole = role ?? "worker";
	const intent: SkillSelectionContext["intent"] =
		normalizedRole === "reviewer" || normalizedRole === "security-reviewer"
			? "review"
			: normalizedRole === "explore" || normalizedRole === "research" || normalizedRole === "oracle"
				? "research"
				: "implementation";
	const context: SkillSelectionContext = {
		mode: options.mode,
		role: normalizedRole,
		repoId: workerRepoId(cwd),
		intent,
	};
	const selections: SkillSelectionResult[] = [registry.selectSkills(context)];
	const referenceOrder: string[] = [];
	for (const entry of cleanedExplicit) {
		const reference = workerSkillReference(registry, entry, cwd);
		if (!referenceOrder.includes(reference)) referenceOrder.push(reference);
		const selected = registry.selectSkills(context, {
			includeAutomatic: false,
			includeRoleDefaults: false,
			agentReference: reference,
		});
		selections.push(selected);
		for (const rejection of selected.rejectedReferences) {
			const message = sanitizeWorkerContext(
				`Skill reference "${entry}" rejected (${rejection.code}): ${rejection.remedy}`,
			);
			throw new Error(String(message));
		}
	}
	const loaded = new Map<string, SkillDescriptor>();
	for (const selection of selections) {
		for (const descriptor of selection.loadedSkills) loaded.set(descriptor.id, descriptor);
	}
	const baselineRank = new Map(getRoleBaselineSkills(role).map((id, index) => [id, index]));
	const automaticRank = new Map(selections[0]!.loadedSkills.map((descriptor, index) => [descriptor.id, index]));
	const explicitRank = new Map(referenceOrder.map((id, index) => [id, index]));
	const orderGroup = (id: string): number =>
		baselineRank.has(id) ? 0 : automaticRank.has(id) ? 1 : explicitRank.has(id) ? 2 : 3;
	const orderRank = (id: string): number =>
		baselineRank.get(id) ?? automaticRank.get(id) ?? explicitRank.get(id) ?? Number.MAX_SAFE_INTEGER;
	const ordered = [...loaded.values()].sort((left, right) => {
		return (
			orderGroup(left.id) - orderGroup(right.id) ||
			orderRank(left.id) - orderRank(right.id) ||
			left.id.localeCompare(right.id)
		);
	});
	const paths: string[] = [];
	const seenPaths = new Set<string>();
	for (const descriptor of ordered) {
		if (!descriptor.path) throw new Error(`Selected skill ${descriptor.id} has no exact mount path.`);
		const canonical = path.resolve(cwd, descriptor.path);
		if (seenPaths.has(canonical)) continue;
		seenPaths.add(canonical);
		paths.push(descriptor.path);
	}
	return {
		paths: paths.length > 0 ? paths : undefined,
		eligibleSkillIds: [...loaded.keys()].sort(),
	};
}

/** "3s" for a 3000ms window, "0s" when confirming is disabled, "not waiting" for a negative one. */
function formatConfirmWindow(ms: number): string {
	if (ms <= 0) return "time (confirmation is disabled)";
	return `${Math.round(ms / 1000)}s`;
}

/**
 * The wait bound for one `subagent_wait` call (local patch 19).
 *
 * A zero or negative bound means "check once and return the current state": a
 * timed-out wait is a result rather than an error, so an unusable number
 * degrades to that instead of throwing or silently waiting out the default.
 */
function resolveWaitTimeout(timeoutMs: number | undefined): number {
	if (timeoutMs === undefined) return DEFAULT_WAIT_TIMEOUT_MS;
	if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs <= 0) return 0;
	// setTimeout clamps anything above 2^31-1 to 1 ms, which would report a
	// 24-day wait as an instant timeout.
	return Math.min(timeoutMs, 2_147_483_647);
}

/**
 * The exposure to register the management tools with, or undefined for `direct`.
 *
 * `undefined` means "declare them as usual", which is always correct — a tool the
 * model cannot find is worse than one it pays for — so this can only ever lose the
 * saving, never a capability.
 */
function resolveManagementExposure(activeTools: readonly string[]): ToolExposure | undefined {
	// `getActiveTools()` is the RESOLVED set: settings layers, `--tools` and
	// `/tools` have all been applied by the time this runs, and only a genuinely
	// active tool can reach the model on demand. Reading the settings layer as well
	// would hide the tools in exactly the case where `--tools` switched codemode off.
	return activeTools.some((name) => name === "codemode" || name === "tool_search") ? "codemode" : undefined;
}

/**
 * Run `callback` every `intervalMs`, returning the function that stops it.
 *
 * `unref` matters: a widget ticker must never be the reason a session's event loop
 * stays alive (local patch 10). Module level and dependency-free so the mechanism
 * can be tested without a terminal, a tmux server or a run.
 */
function startRepeatingRefresh(callback: () => void, intervalMs: number): () => void {
	const timer = setInterval(callback, intervalMs);
	timer.unref?.();
	return () => clearInterval(timer);
}

// A module-level binding rather than a direct call so the tests never start a
/**
 * A delay that gives up when its tool call is cancelled.
 *
 * The only cancellable caller left is the interrupt confirmation poll; the
 * removed blocking wait was the other one. Callers that do not care pass no
 * signal and simply get a sleep.
 */
async function abortableDelay(ms: number, signal: AbortSignal | undefined): Promise<void> {
	if (signal?.aborted) throw new Error("Subagent polling aborted.");
	await new Promise<void>((resolve, reject) => {
		const cleanup = () => signal?.removeEventListener("abort", onAbort);
		const timer = setTimeout(() => {
			cleanup();
			resolve();
		}, ms);
		const onAbort = () => {
			clearTimeout(timer);
			cleanup();
			reject(new Error("Subagent polling aborted."));
		};
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

async function validateCwd(cwd: string): Promise<void> {
	let info;
	try {
		info = await stat(cwd);
	} catch {
		throw new Error(`Subagent working directory does not exist: ${cwd}`);
	}
	if (!info.isDirectory()) throw new Error(`Subagent working directory is not a directory: ${cwd}`);
}

function isSameOrDescendant(base: string, candidate: string): boolean {
	const relative = path.relative(base, candidate);
	return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

/**
 * The child's session file, discovering it for a standalone run that never
 * reported one.
 *
 * A standalone child is launched with `--session-dir <runDir>/session
 * --session-id <run id>`, and pi names the file `<timestamp>_<session id>.jsonl`
 * there. The parent does not learn the exact path until the child reports it in
 * `result.json`, so a run stopped before that — cancel, tmux failure — has to
 * find it to report the tokens it burned. The id suffix is tried first so a
 * leftover file from an earlier attempt in the same dir cannot be picked up;
 * the directory otherwise holds exactly one session for a standalone run.
 *
 * Uses the recorded `sessionFile` when there is one, which is also what every
 * non-standalone mode gets: lineage and fork write to a known path, and resume
 * appends to its ancestor's file (whose own session dir is empty).
 */
async function findChildSessionFile(run: RunRecord): Promise<string | undefined> {
	if (run.sessionFile && existsSync(run.sessionFile)) return run.sessionFile;
	if (run.mode && run.mode !== "standalone") return run.sessionFile;
	const dir = path.join(run.runDir, "session");
	let entries: string[];
	try {
		entries = await readdir(dir);
	} catch {
		return run.sessionFile;
	}
	const jsonl = entries.filter((name) => name.endsWith(".jsonl"));
	const match = jsonl.find((name) => name.endsWith(`_${run.id}.jsonl`)) ?? (jsonl.length === 1 ? jsonl[0] : undefined);
	return match ? path.join(dir, match) : run.sessionFile;
}

export { resolveSubagentWaitRef };
export {
	WORKER_AUTHORIZATION_OPTIONS,
	WORKER_AUTHORIZATION_PREFIX,
	WORKER_LAUNCH_ENV,
	formatWorkerAuthorizationPrompt,
	normalizeWorkerLaunchRecord,
	parseWorkerAuthorizationRequest,
	parseWorkerAuthorizationResponse,
	parseWorkerLaunchRecordEnv,
	serializeWorkerLaunchRecord,
	validateExactWorkerGrant,
	validateWorkerAuthorizationRequest,
	type WorkerAuthorizationChannelInfo,
	type WorkerAuthorizationDecision,
	type WorkerAuthorizationHandler,
	type WorkerAuthorizationRequest,
	type WorkerAuthorizationResponse,
	type WorkerLaunchRecord,
} from "./worker-authorization.ts";

export {
	WORKER_RECOVERY_CONTRACT_VERSION,
	buildParentTakeoverRequest,
	classifyWorkerFailure,
	workerRecoveryIdempotencyKey,
	type ParentTakeoverHandler,
	type ParentTakeoverRequest,
	type ParentTakeoverResult,
	type ParentTakeoverState,
	type RecoveryRecord,
	type RunFailureMetadata,
	type RunRecoveryState,
	type WorkerFailureClassification,
	type WorkerFailureKind,
} from "./recovery.ts";

export interface SubagentTestHooks {
	finalizeRun: (run: RunRecord, result: ChildResult) => Promise<void>;
	notifyCompletion: (run: RunRecord, options?: { wakeClaimed?: boolean }) => Promise<void>;
	runs: Map<string, RunRecord>;
	plans: Map<string, PlanRecord>;
	ensureSessionPaths: (ctx: ExtensionContext) => Promise<void>;
}

export interface SubagentExtensionDeps {
	/** Authoritative typed skill catalog; production defaults to discovered exact files. */
	skillRegistry?: SkillRegistry;
	/** Shared typed capability registry; extensions may supply distributed fixture descriptors/classifiers. */
	capabilityRegistry?: CapabilityRegistry;
	spawnRpc?: SpawnRpcFn;
	/** Test seam forwarded to the RPC supervisor for detached process ownership. */
	processHost?: RpcSupervisorOptions["processHost"];
	/** Test seam forwarded to the RPC supervisor to force detached process ownership. */
	detachedProcessGroup?: RpcSupervisorOptions["detachedProcessGroup"];
	uiHooks?: RpcWorkerUiHooks;
	/**
	 * Connected parent policy/UI handler for protected worker grants. Without
	 * this, worker authorization fails closed instead of using a generic prompt;
	 * orchestrator parent integration must supply the handler.
	 */
	authorizeWorker?: WorkerAuthorizationHandler;
	/** Optional injected parent live policy channel handler; production uses the shared event bus. */
	syncWorkerPolicy?: WorkerPolicySyncHandler;
	/** Deterministic fault-injection seam for usage capture failures. */
	captureRunUsage?: (run: RunRecord) => Promise<void>;
	/**
	 * Trusted parent takeover executor, invoked exactly once only after explicit
	 * user consent when bounded launch/unavailability recovery is exhausted.
	 */
	parentTakeover?: ParentTakeoverHandler;
	/** Standalone-run automatic recovery retry bound (default 0; plans use retries/retryLimit). */
	workerRecoveryRetryLimit?: number;
	attachAndExit?: (target: string) => never;
	onTestHooks?: (hooks: SubagentTestHooks) => void;
}

export default function subagentExtension(pi: ExtensionAPI): void {
	createSubagentExtension()(pi);
}

export function createSubagentExtension(deps: SubagentExtensionDeps = {}): (pi: ExtensionAPI) => void {
	return (pi: ExtensionAPI): void => {
		const spawnRpc = deps.spawnRpc ?? defaultSpawnRpc;
		pi.registerFlag(ATTACH_FLAG, {
			description: "Attach using the child session id printed by the subagent tool",
			type: "string",
		});
		const attachTarget = attachFlagValue(process.argv);
		if (attachTarget !== undefined) {
			(deps.attachAndExit ?? attachToSubagentAndExit)(attachTarget);
			return;
		}

		if (isChildLaunchEnvironment()) {
			registerChildExtension(pi, { capabilityRegistry: deps.capabilityRegistry });
			return;
		}

		registerParentExtension(pi, deps, spawnRpc);
	};
}

function registerParentExtension(
	pi: ExtensionAPI,
	deps: SubagentExtensionDeps,
	spawnRpc: SpawnRpcFn,
): void {
	const {
		maxConcurrent,
		notifyOnCompletion,
		killOnShutdown,
		gcDays,
		interruptConfirmMs,
		stallAfterMs,
		toolStallAfterMs,
	} = readParentConfiguration();

	const runs = new Map<string, RunRecord>();
	/** Immutable launch decisions prepared with each brief; consumed once at launch. */
	const preparedWorkerLaunchDecisions = new Map<string, WorkerLaunchDecision>();
	const rpcHandles = new Map<string, RpcWorkerHandle>();
	const streamSubscribers = new Map<string, Set<(event: RpcStreamEvent) => void>>();
	const subscribeRunStream = (runId: string, listener: (event: RpcStreamEvent) => void): (() => void) => {
		let set = streamSubscribers.get(runId);
		if (!set) {
			set = new Set();
			streamSubscribers.set(runId, set);
		}
		set.add(listener);
		return () => {
			set?.delete(listener);
			if (set?.size === 0) streamSubscribers.delete(runId);
		};
	};
	const promptInterruptedRun = async (run: RunRecord, handle: RpcWorkerHandle, message: string): Promise<void> => {
		const res = await handle.prompt(message);
		if (res && res.success === false) {
			throw new Error(res.error ?? "RPC prompt failed");
		}
		run.status = "running";
		announcedRuns.delete(run.id);
		await persist();
		// The interrupt's settlement removed this run from the parent's live set.
		// Re-publish the snapshot after a successful in-place re-prompt so the
		// parent parks again while the resumed worker is still executing.
		publishRunsSnapshot();
		refreshStatusWidget();
	};
	const steerRun = async (runId: string, message: string): Promise<boolean> => {
		const handle = rpcHandles.get(runId);
		if (!handle || !handle.alive) return false;
		const run = runs.get(runId);
		if (run?.status === "interrupted") {
			await promptInterruptedRun(run, handle, message);
		} else {
			await handle.steer(message);
		}
		return true;
	};
	const followUpRun = async (runId: string, message: string): Promise<boolean> => {
		const handle = rpcHandles.get(runId);
		if (!handle || !handle.alive) return false;
		const run = runs.get(runId);
		if (run?.status === "interrupted") {
			await promptInterruptedRun(run, handle, message);
		} else {
			await handle.followUp(message);
		}
		return true;
	};

	let activeInspector: {
		runId: string;
		close: () => void;
		getScrollState: () => InspectorScrollState;
		getRunId?: () => string;
	} | null = null;
	let suspendedInspector: { runId: string; scroll: InspectorScrollState } | null = null;
	let pendingWorkerUiPrompts = 0;
	let uiPromptLock: Promise<void> = Promise.resolve();
	const uiPromptReleases = new Map<string, () => void>();

	const openInspectorForRun = async (runId: string, initialScroll?: InspectorScrollState): Promise<void> => {
		const uiCtx = sessionContext ?? statusUi;
		if (!uiCtx || uiCtx.mode !== "tui" || !uiCtx.hasUI || shuttingDown) return;
		const run = runs.get(runId);
		if (!run) {
			uiCtx.ui.notify(`Subagent ${runId.slice(0, 8)} not found.`, "warning");
			return;
		}
		if (pendingWorkerUiPrompts > 0) {
			suspendedInspector = {
				runId,
				scroll: initialScroll ?? { scrollOffset: 0, autoFollow: true },
			};
			return;
		}
		if (activeInspector) {
			activeInspector.close();
			activeInspector = null;
		}
		await openSubagentInspector({
			ctx: uiCtx,
			getRun: (id) => runs.get(id),
			runId,
			listRunIds: () => {
				const now = Date.now();
				const entries = [...runs.values()].map((r) => ({
					id: r.id,
					...toWidgetRunEntry(r, now),
				}));
				entries.sort(compareWidgetEntries);
				return entries.map((e) => e.id);
			},
			subscribeStream: subscribeRunStream,
			onSteer: steerRun,
			onAbort: async (id) => {
				const handle = rpcHandles.get(id);
				if (!handle || !handle.alive) return false;
				await handle.interrupt();
				return true;
			},
			initialScroll,
			onMount: (controls) => {
				activeInspector = { runId, ...controls };
			},
			onClose: () => {
				if (activeInspector?.runId === runId) {
					activeInspector = null;
				}
			},
		});
	};

	const coordinatedUiHooks: RpcWorkerUiHooks = {
		onWorkerUiPromptStart: async (info) => {
			const prev = uiPromptLock;
			let release!: () => void;
			uiPromptLock = new Promise<void>((resolve) => {
				release = resolve;
			});
			await prev;
			uiPromptReleases.set(`${info.runId}:${info.requestId}`, release);
			pendingWorkerUiPrompts += 1;
			if (activeInspector) {
				suspendedInspector = {
					runId: activeInspector.getRunId?.() ?? activeInspector.runId,
					scroll: activeInspector.getScrollState(),
				};
				const toClose = activeInspector;
				activeInspector = null;
				toClose.close();
			}
			await deps.uiHooks?.onWorkerUiPromptStart?.(info);
		},
		onWorkerUiPromptEnd: async (info) => {
			pendingWorkerUiPrompts = Math.max(0, pendingWorkerUiPrompts - 1);
			try {
				await deps.uiHooks?.onWorkerUiPromptEnd?.(info);
				if (pendingWorkerUiPrompts === 0 && suspendedInspector && !shuttingDown) {
					const restore = suspendedInspector;
					suspendedInspector = null;
					void openInspectorForRun(restore.runId, restore.scroll);
				}
			} finally {
				const key = `${info.runId}:${info.requestId}`;
				const release = uiPromptReleases.get(key);
				if (release) {
					uiPromptReleases.delete(key);
					release();
				}
			}
		},
	};

	pi.registerCommand("subagent-inspect", {
		description: "Open the live in-process inspector overlay for a subagent run",
		handler: async (args, ctx) => {
			if (ctx.mode !== "tui" || !ctx.hasUI) {
				ctx.ui.notify("subagent-inspect requires interactive TUI mode.", "error");
				return;
			}
			const query = (args ?? "").trim();
			const allRuns = [...runs.values()].sort((a, b) => b.createdAt - a.createdAt);
			if (allRuns.length === 0) {
				ctx.ui.notify("No subagent runs found.", "info");
				return;
			}
			let targetId: string | undefined;
			if (query) {
				const q = query.toLowerCase();
				const exact = allRuns.find((r) => r.id.toLowerCase() === q);
				if (exact) {
					targetId = exact.id;
				} else {
					const prefixMatches = allRuns.filter((r) => r.id.toLowerCase().startsWith(q));
					if (prefixMatches.length === 1) {
						targetId = prefixMatches[0]!.id;
					} else if (prefixMatches.length > 1) {
						ctx.ui.notify(`Ambiguous run id prefix '${query}'.`, "warning");
						return;
					} else {
						ctx.ui.notify(`Subagent run '${query}' not found.`, "warning");
						return;
					}
				}
			} else if (allRuns.length === 1) {
				targetId = allRuns[0]!.id;
			} else {
				const liveRuns = allRuns.filter((r) => holdsChild(r.status));
				const recentSettledRuns = allRuns
					.filter((r) => !holdsChild(r.status))
					.sort((a, b) => (b.finishedAt ?? b.createdAt) - (a.finishedAt ?? a.createdAt))
					.slice(0, MAX_RECENT_SETTLED);
				const pickerRuns = [...liveRuns, ...recentSettledRuns];
				const labels = pickerRuns.map(
					(r) => `${r.id.slice(0, 8)} [${r.status}] ${r.role ?? "worker"} — ${r.task.replace(/\s+/g, " ").trim().slice(0, 60)}`,
				);
				const chosen = await ctx.ui.select("Inspect subagent run", labels);
				if (!chosen) return;
				const idx = labels.indexOf(chosen);
				if (idx >= 0) targetId = pickerRuns[idx]!.id;
			}
			if (targetId) {
				await openInspectorForRun(targetId);
			}
		},
	});

	pi.registerShortcut?.("alt+s", {
		description: "Open the subagent inspector on the highest-priority run",
		handler: async (ctx) => {
			if (ctx.mode !== "tui" || !ctx.hasUI || shuttingDown) return;
			const target = highestPriorityRun(Date.now());
			if (!target) {
				ctx.ui.notify("No subagent runs found.", "info");
				return;
			}
			void openInspectorForRun(target.id).catch((error) => {
				ctx.ui.notify(
					`Could not open inspector: ${error instanceof Error ? error.message : String(error)}`,
					"error",
				);
			});
		},
	});
	/**
	 * Runs the queue has ADMITTED (status `running`) but whose child command has
	 * not been submitted yet. A stop-policy abort uses this to tell "reserved a
	 * slot" from "child already working": the former is still abandoned.
	 */
	const launching = new Set<string>();
	/**
	 * Dependency plans, persisted BESIDE the runs they reference.
	 *
	 * The plan is a sibling record (`plans.json` in the same per-session run
	 * directory) rather than a field on a run because one plan owns several runs
	 * and outlives each of them. It reuses the same atomic writer and the same
	 * persist chain as `runs.json`: one lock, one ordering, no second store that
	 * could disagree with the runs it points at.
	 *
	 * Loading a persisted plan does NOT advance it by itself. `reconcileLoadedPlans`
	 * does so once, after the run index is loaded too: a plan is only meaningful
	 * next to the runs it points at.
	 */
	const plans = new Map<string, PlanRecord>();
	/**
	 * Plans whose terminal settlement has already been published (patch 22).
	 *
	 * A plan can be reduced after it is already terminal — a late settlement
	 * records a step without changing the plan — and `applyPlanAdvance` runs for
	 * those too. The set is what makes `orchestrator:plan-settled` mean "this plan
	 * became terminal", not "a reduction touched a terminal plan".
	 */
	const announcedPlans = new Set<string>();
	/**
	 * Runs whose terminal lifecycle event has already been published.
	 *
	 * Every terminal path (a child result, a cancel, an interrupt, a shutdown
	 * kill) reports the same event, and a few of them can observe the same run —
	 * an interrupt marker folded twice, a cancel after an interrupt. The set makes
	 * `orchestrator:run-settled` mean "this run reached a terminal state", once.
	 */
	const announcedRuns = new Set<string>();
	/**
	 * Session files a resume has claimed but not yet registered a run for.
	 *
	 * A resume does I/O (`mkdir`, `countSessionLines`) between the "is another
	 * resume in flight" scan and the new run landing in `runs`, so two calls fired
	 * without awaiting each other could both pass that scan. The claim is added and
	 * removed around that window; once the run is registered the ordinary scan sees
	 * it.
	 */
	const reservedResumes = new Set<string>();
	/**
	 * Resolvers for pending `subagent_wait` calls (local patch 19), keyed by run id.
	 *
	 * The settle watcher is the extension's only poll loop; a wait adds none. These
	 * resolvers are invoked by the terminal transitions that already exist —
	 * `finalizeRun` and `markRunFailed` (both watcher-driven), `subagent_cancel`,
	 * `noteInterrupt` and `session_shutdown` — so a waiter wakes within one 500 ms
	 * tick of the run actually settling. A waiter that never gets a transition is
	 * released by its own timeout instead, which returns the current record.
	 */
	const settleWaiters = new Map<string, Set<(run: RunRecord) => void>>();
	/**
	 * Resolvers for pending `subagent_wait({ plan })` calls, keyed by plan id.
	 *
	 * A plan spans several waves, so its later run ids do not exist when the reply
	 * is written and cannot be named there. The plan id is therefore the handle
	 * that covers the whole thing (finding 3 from ticket 05), and this is where a
	 * waiter on it is held. Resolved by the same place that makes the plan
	 * terminal — `applyPlanAdvance`, the cancel cascade — so no wait adds a timer.
	 */
	const planWaiters = new Map<string, Set<() => void>>();
	// Released at session end, before kill-on-shutdown flips any status: a waiter
	// pending when the session ends must say "ended", never "settled".
	const endWaiters = new Set<() => void>();
	// Per-run classifier state (local patch 14). Pure state, kept here because it
	// is derived from run.activity and thrown away with the run.
	const statusStates = new Map<string, SubagentStatusState>();
	// The TUI driving our widget, captured when pi installs it. Only ever set in
	// TUI mode: RPC drops component factories, so there is no TUI to poke there.
	let widgetTui: { requestRender: () => void } | undefined;
	// Stopping the ticker, not the timer handle: see startRepeatingRefresh.
	let widgetTimer: (() => void) | undefined;
	let widgetTimerIntervalMs: number | undefined;
	let spinnerTick = 0;
	// The context that owns the widget. Held so the ticker can clear the widget
	// when the last run finishes; TUI-only, and dropped at shutdown.
	let statusUi: ExtensionContext | undefined;
	let widgetInstalled = false;

	/**
	 * Release every `subagent_wait` call registered for `run` (local patch 19).
	 *
	 * Called only where a run REACHES a terminal state, which is the only thing a
	 * waiter is waiting for: the tool reads no status before registering, so
	 * there is no check-to-registration gap to lose a transition in, and one
	 * that is never woken at all is caught by its timeout, which returns the
	 * current record rather than an error.
	 */
	const notifyWaiters = (run: RunRecord): void => {
		const waiters = settleWaiters.get(run.id);
		if (!waiters) return;
		settleWaiters.delete(run.id);
		for (const waiter of waiters) waiter(run);
	};

	/**
	 * Release every `subagent_wait({ plan })` call once the plan is over.
	 *
	 * A plan is over when nothing is running or pending, which only `plan.ts` can
	 * decide; every caller that applies a reduction calls this afterwards. Called
	 * only on a terminal plan: a plan that is still running has nothing to report
	 * yet, and its waiters keep waiting on later waves.
	 */
	const notifyPlanWaiters = (plan: PlanRecord): void => {
		if (plan.status === "running") return;
		const waiters = planWaiters.get(plan.id);
		if (!waiters) return;
		planWaiters.delete(plan.id);
		for (const waiter of waiters) waiter();
	};

	/**
	 * Wait until a plan is terminal, or `timeoutMs` elapses, whichever first.
	 *
	 * The plan-level wait from ticket 05's finding 3: a dependency plan's reply
	 * can only name the first wave's run ids, because later waves do not exist yet,
	 * so the plan id is the only handle that covers the whole graph. One registered
	 * resolver, no poll: `notifyPlanWaiters` releases it from whichever path made
	 * the plan terminal — a settlement, a cancel, a reconciliation at load.
	 *
	 * Same contract as `waitForRunsSettled`: a timeout returns the current state
	 * rather than an error, a session end releases the call early, and an aborted
	 * tool call rejects.
	 */
	const claimRunForWait = (run: RunRecord): void => {
		if ((run.deliveryState ?? "unconsumed") === "unconsumed") {
			run.deliveryState = "wait_claimed";
		}
	};

	const claimPlanForWait = (plan: PlanRecord): void => {
		for (const step of plan.steps) {
			for (const runId of step.runIds) {
				const run = runs.get(runId);
				if (run) claimRunForWait(run);
			}
		}
		for (const run of runs.values()) {
			if (run.planId === plan.id) claimRunForWait(run);
		}
	};

	const releaseUnsettledClaim = (run: RunRecord): void => {
		if (isTerminal(run.status) || run.deliveryState !== "wait_claimed") return;
		const heldByRunWaiter = (settleWaiters.get(run.id)?.size ?? 0) > 0;
		const heldByPlanWaiter = run.planId ? (planWaiters.get(run.planId)?.size ?? 0) > 0 : false;
		if (!heldByRunWaiter && !heldByPlanWaiter) {
			run.deliveryState = "unconsumed";
		}
	};

	const releaseSettledClaimOnAbort = (run: RunRecord): void => {
		if (!isTerminal(run.status) || run.deliveryState !== "wait_claimed") return;
		const heldByRunWaiter = (settleWaiters.get(run.id)?.size ?? 0) > 0;
		const heldByPlanWaiter = run.planId ? (planWaiters.get(run.planId)?.size ?? 0) > 0 : false;
		if (!heldByRunWaiter && !heldByPlanWaiter) {
			run.deliveryState = "unconsumed";
			void notifyCompletion(run);
		}
	};

	const consumeSettledRun = (run: RunRecord): boolean => {
		if (!isTerminal(run.status) || run.deliveryState === "consumed") return false;
		run.deliveryState = "consumed";
		return true;
	};

	const formatActiveRunAbortLine = (run: RunRecord, stepId?: string): string => {
		const elapsedText = formatDuration(run.startedAt ?? run.createdAt) ?? "0s";
		const activityText = holdsChild(run.status) ? formatActivity(run.activity) : undefined;
		const turnCount = run.activity?.turns ?? run.usage?.turns ?? 0;
		const stepPrefix = stepId ? `[${stepId}] ` : "";
		return `- ${stepPrefix}${run.id} (status: ${run.status}${activityText ? `, phase: ${activityText}` : ""}, turn ${turnCount}, elapsed ${elapsedText})`;
	};

	const formatRunsAbortMessage = (targets: RunRecord[]): string => {
		const activeRuns = targets.filter((run) => !isTerminal(run.status));
		if (activeRuns.length === 0) return "Subagent wait aborted.";
		return [
			"Subagent wait aborted.",
			"Still-running worker(s):",
			...activeRuns.map((run) => formatActiveRunAbortLine(run)),
			"Those worker(s) are still running. Inspect with subagent_status or stop with subagent_cancel.",
		].join("\n");
	};

	const formatPlanAbortMessage = (plan: PlanRecord): string => {
		const activeRuns: Array<{ run: RunRecord; stepId?: string }> = [];
		const seen = new Set<string>();
		for (const step of plan.steps) {
			for (const runId of step.runIds) {
				if (seen.has(runId)) continue;
				const run = runs.get(runId);
				if (run && !isTerminal(run.status)) {
					seen.add(runId);
					activeRuns.push({ run, stepId: step.id });
				}
			}
		}
		for (const run of runs.values()) {
			if (run.planId === plan.id && !seen.has(run.id) && !isTerminal(run.status)) {
				seen.add(run.id);
				activeRuns.push({ run });
			}
		}
		if (activeRuns.length === 0) return "Subagent wait aborted.";
		return [
			"Subagent wait aborted.",
			`Plan ${plan.id} still has running worker(s):`,
			...activeRuns.map(({ run, stepId }) => formatActiveRunAbortLine(run, stepId)),
			`Those worker(s) are still running. Inspect with subagent_status (e.g. id: "${plan.id}") or stop with subagent_cancel.`,
		].join("\n");
	};

	const waitForPlanSettled = (
		plan: PlanRecord,
		timeoutMs: number,
		signal: AbortSignal | undefined,
	): Promise<{ timedOut: boolean; ended: boolean }> =>
		new Promise<{ timedOut: boolean; ended: boolean }>((resolve, reject) => {
			claimPlanForWait(plan);
			if (plan.status !== "running") return resolve({ timedOut: false, ended: false });
			let settled = false;
			let sawEnded = false;
			const waiter = (): void => finish(false);
			const cleanup = (): void => {
				const set = planWaiters.get(plan.id);
				if (set) {
					set.delete(waiter);
					if (set.size === 0) planWaiters.delete(plan.id);
				}
				endWaiters.delete(end);
				clearTimeout(timer);
				signal?.removeEventListener("abort", onAbort);
				for (const step of plan.steps) {
					for (const runId of step.runIds) {
						const run = runs.get(runId);
						if (run) releaseUnsettledClaim(run);
					}
				}
				for (const run of runs.values()) {
					if (run.planId === plan.id) releaseUnsettledClaim(run);
				}
			};
			const timer = setTimeout(() => finish(true), Math.max(0, timeoutMs));
			const end = (): void => {
				sawEnded = true;
				finish(false);
			};
			const finish = (timedOut: boolean): void => {
				if (settled) return;
				settled = true;
				cleanup();
				resolve({ timedOut, ended: sawEnded });
			};
			const onAbort = (): void => {
				if (settled) return;
				settled = true;
				cleanup();
				for (const step of plan.steps) {
					for (const runId of step.runIds) {
						const run = runs.get(runId);
						if (run) releaseSettledClaimOnAbort(run);
					}
				}
				for (const run of runs.values()) {
					if (run.planId === plan.id) releaseSettledClaimOnAbort(run);
				}
				reject(new Error(formatPlanAbortMessage(plan)));
			};
			if (signal?.aborted) {
				onAbort();
				return;
			}
			endWaiters.add(end);
			let set = planWaiters.get(plan.id);
			if (!set) {
				set = new Set();
				planWaiters.set(plan.id, set);
			}
			set.add(waiter);
			signal?.addEventListener("abort", onAbort, { once: true });
		});

	/**
	 * Wait until every named run is terminal, or `timeoutMs` elapses, whichever
	 * first. Resolves `{ timedOut, ended }`; it never rejects except on tool-call abort.
	 *
	 * One registered waiter per still-live run: whichever settles last releases
	 * the whole call. The filter at entry is the terminal check — the tool makes
	 * no earlier status read to race with, and the registration loop below is
	 * synchronous, so no transition can land between the two.
	 */
	const waitForRunsSettled = (
		targets: RunRecord[],
		timeoutMs: number,
		signal: AbortSignal | undefined,
	): Promise<{ timedOut: boolean; ended: boolean }> =>
		new Promise<{ timedOut: boolean; ended: boolean }>((resolve, reject) => {
			for (const run of targets) claimRunForWait(run);
			const pending = new Set(targets.filter((run) => !isTerminal(run.status)));
			if (pending.size === 0) return resolve({ timedOut: false, ended: false });
			let settled = false;
			const registered = new Map<string, (run: RunRecord) => void>();
			const cleanup = (): void => {
				for (const [runId, waiter] of registered) {
					const set = settleWaiters.get(runId);
					if (set) {
						set.delete(waiter);
						if (set.size === 0) settleWaiters.delete(runId);
					}
				}
				registered.clear();
				endWaiters.delete(end);
				clearTimeout(timer);
				signal?.removeEventListener("abort", onAbort);
				for (const run of targets) releaseUnsettledClaim(run);
			};
			const timer = setTimeout(() => finish(true), Math.max(0, timeoutMs));
			let sawEnded = false;
			const end = (): void => {
				sawEnded = true;
				finish(false);
			};
			const finish = (timedOut: boolean): void => {
				if (settled) return;
				settled = true;
				cleanup();
				resolve({ timedOut, ended: sawEnded });
			};
			const onAbort = (): void => {
				if (settled) return;
				settled = true;
				cleanup();
				for (const run of targets) releaseSettledClaimOnAbort(run);
				reject(new Error(formatRunsAbortMessage(targets)));
			};
			if (signal?.aborted) {
				onAbort();
				return;
			}
			endWaiters.add(end);
			for (const run of pending) {
				const waiter = (): void => {
					pending.delete(run);
					if (pending.size === 0) finish(false);
				};
				let set = settleWaiters.get(run.id);
				if (!set) {
					set = new Set();
					settleWaiters.set(run.id, set);
				}
				set.add(waiter);
				registered.set(run.id, waiter);
			}
			signal?.addEventListener("abort", onAbort, { once: true });
		});

	/**
	 * A run that is terminal AND owns no live child has nothing left to settle.
	 *
	 * The watcher checks this at tick entry, but a tick that is already in flight
	 * can be outrun by `subagent_cancel` (whose kill-session exec is awaited) or by
	 * shutdown. Without the same check inside the finalisers, a cancelled run is
	 * flipped back to completed/failed, persisted and announced a second time.
	 */
	const isSettledRun = (run: RunRecord): boolean => isTerminal(run.status) && !holdsChild(run.status);
	// Set by session_shutdown. The watcher deletes its own timer from the map at
	// the start of a tick and re-arms one at the end, so a tick already in flight
	// when shutdown clears the map would otherwise re-arm a timer nothing will
	// ever clear again. The flag lives in the factory closure, so it starts false
	// again for every fresh extension load.
	let shuttingDown = false;
	let agentBusy = false;
	const pendingNotificationIds = new Set<string>();
	/**
	 * The context the current tool call or session belongs to. Held so a plan
	 * advance triggered by a settlement can prepare a retry's handoff session
	 * without a tool call in scope. Set by `ensureSessionPaths`, which every tool
	 * entry point calls before doing anything else.
	 */
	let sessionContext: ExtensionContext | undefined;
	const operationalWarningKeys = new Set<string>();
	const notifyOperationalWarning = (message: string): void => {
		const safe = sanitizeRunText(message).replace(/\s+/g, " ").trim().slice(0, 240);
		if (!safe || operationalWarningKeys.has(safe) || operationalWarningKeys.size >= 16) return;
		operationalWarningKeys.add(safe);
		try {
			sessionContext?.ui?.notify?.(safe, "warning");
		} catch {
			// A soft warning must never stop otherwise authorized work.
		}
	};
	let parentExecutionMode: ExecutionModeInfo = defaultExecutionModeInfo();
	const refreshParentExecutionMode = async (
		ctx: ExtensionContext | undefined = sessionContext,
	): Promise<ExecutionModeInfo> => {
		const info = await requestExecutionMode(pi, ctx);
		parentExecutionMode = info ?? defaultExecutionModeInfo();
		return parentExecutionMode;
	};
	const persistence = createPersistenceCoordinator({
		getAgentDir,
		getRuns: () => runs.values(),
		getPlans: () => plans.values(),
	});
	const persist = (): Promise<void> => persistence.persist();

	const activeCount = (): number => {
		let count = 0;
		for (const run of runs.values()) {
			// An interrupted run still holds a child process, so it keeps its slot.
			// `queued` is excluded because drainQueue gates on this number.
			if (run.status === "running" || run.status === "interrupted") count++;
		}
		return count;
	};

	const formatCompactReportDigest = (run: RunRecord): string[] => {
		const lines: string[] = [];
		if (run.report?.status) {
			const normalized = run.report.summary?.trim().replace(/\s+/g, " ");
			const digest =
				normalized && normalized.length > REPORT_SUMMARY_DIGEST_CHARS
					? `${normalized.slice(0, REPORT_SUMMARY_DIGEST_CHARS - 1)}…`
					: normalized;
			lines.push(`Report: ${run.report.status}${digest ? ` — ${digest}` : ""}`);
		}
		if (run.report?.artifactPath) {
			lines.push(`Report file: ${run.report.artifactPath}`);
		}
		return lines;
	};

	const notifyCompletion = async (run: RunRecord, options?: { wakeClaimed?: boolean }): Promise<void> => {
		if (!notifyOnCompletion || shuttingDown) return;
		if ((run.deliveryState ?? "unconsumed") !== "unconsumed") return;
		if (options?.wakeClaimed) {
			run.deliveryState = "consumed";
			await persist();
			refreshStatusWidget();
			return;
		}
		if (run.source === "review-command") {
			run.deliveryState = "consumed";
			await persist();
			if (shuttingDown) return;
			refreshStatusWidget();
			const label = run.status === "completed" ? "finished" : run.status;
			const usage = formatUsage(run.usage);
			const taskLine = run.task.split("\n", 1)[0]?.slice(0, 140) ?? run.task;
			const text = [
				`Review ${run.id} ${label}.`,
				`Task: ${taskLine}`,
				`Status: ${run.status}${usage ? ` · ${usage}` : ""}${run.error ? ` — ${run.error}` : ""}`,
				...formatCompactReportDigest(run),
			].join("\n");
			try {
				pi.appendEntry(REVIEW_RESULT_ENTRY_TYPE, {
					id: run.id,
					status: run.status,
					task: taskLine,
					...(usage ? { usage } : {}),
					...(run.error ? { error: run.error } : {}),
					...(run.report?.status ? { reportStatus: run.report.status } : {}),
					...(run.report?.summary ? { summary: run.report.summary } : {}),
					...(run.report?.artifactPath ? { reportPath: run.report.artifactPath } : {}),
					...(run.report
						? { findings: Array.isArray(run.report.findings) ? run.report.findings : [] }
						: {}),
					...(typeof run.report?.revision === "string" ? { revision: run.report.revision } : {}),
					...(run.report?.unresolved ? { unresolved: run.report.unresolved } : {}),
					...(run.cwd ? { changeKey: reviewChangeKey(run.cwd) } : {}),
					content: text,
				});
			} catch (error) {
				console.error(`[subagent] Failed to append review entry for ${run.id}: ${error instanceof Error ? error.message : String(error)}`);
			}
			return;
		}
		if (agentBusy) {
			pendingNotificationIds.add(run.id);
			return;
		}
		run.deliveryState = "consumed";
		await persist();
		if (shuttingDown) return;
		refreshStatusWidget();
		const label = run.status === "completed" ? "finished" : run.status;
		const usage = formatUsage(run.usage);
		const text = [
			`Subagent ${run.id} ${label}.`,
			`Task: ${run.task.split("\n", 1)[0]?.slice(0, 140) ?? run.task}`,
			`Status: ${run.status}${usage ? ` · ${usage}` : ""}${run.error ? ` — ${run.error}` : ""}`,
			...formatCompactReportDigest(run),
			`Collect the result with subagent_status({ id: "${run.id}" }).`,
		].join("\n");
		try {
			await pi.sendMessage(
				{
					customType: RESULT_MESSAGE_TYPE,
					content: text,
					display: true,
					details: { id: run.id, status: run.status, error: run.error },
				},
				{ deliverAs: "nextTurn", triggerTurn: false },
			);
		} catch (error) {
			// The session may be shutting down; state is still on disk.
			console.error(`[subagent] Failed to notify about ${run.id}: ${error instanceof Error ? error.message : String(error)}`);
		}
	};

	/**
	 * Read the usage a run has burned so far, honouring its inherited-context
	 * baseline.
	 *
	 * Called before a terminal status is persisted by the paths that never receive a
	 * child result — cancel, and a tmux-level failure — so a run that spent real
	 * tokens before it stopped does not report none. `readSessionUsage` already
	 * excludes the lines a fork or resume inherited; a missing or unreadable session
	 * file leaves the field as it was. The `?? run.usage` fallback is a no-op today:
	 * every caller reaches here with `usage` unset (`subagent_resume` clears it on
	 * the new record), so it can neither surface stale data nor erase a value that
	 * a future caller already set.
	 */
	const captureRunUsage = async (run: RunRecord): Promise<void> => {
		if (deps.captureRunUsage) {
			await deps.captureRunUsage(run);
			return;
		}
		const sessionFile = await findChildSessionFile(run);
		const transcriptUsage = await readSessionUsage(sessionFile, { fromLine: run.usageFromLine ?? 0 });
		run.usage = reconcileUsageSnapshots(run.usage, transcriptUsage);
		// Remember a discovered path: it makes the child session visible to
		// subagent_status and subagent_clean, which otherwise would not know one
		// exists until the run reported a result.
		if (sessionFile) run.sessionFile = sessionFile;
	};

	/**
	 * Publish that a run was admitted (ticket 02). One event per run id: plan
	 * retries create new ids and therefore publish their own start. Total by
	 * construction: `publishOrchestrationEvent` never throws and its result is
	 * deliberately ignored.
	 */
	const publishRunStarted = (run: RunRecord): void => {
		const startedAt = run.startedAt ?? run.createdAt;
		publishOrchestrationEvent(pi, ORCHESTRATION_EVENTS.runStarted, {
			runId: run.id,
			status: run.status === "running" ? "running" : "queued",
			...(run.cwd ? { cwd: run.cwd } : {}),
			...(run.resumeOf ? { resumeOf: run.resumeOf } : {}),
			...(run.planId ? { planId: run.planId } : {}),
			...(run.stepId ? { stepId: run.stepId } : {}),
			...(run.role ? { role: run.role } : {}),
			...(run.provider ? { provider: run.provider } : {}),
			...(run.model ? { model: run.model } : {}),
			...(startedAt !== undefined ? { startedAt } : {}),
			at: run.createdAt ?? Date.now(),
		});
	};

	/**
	 * Publish the current live runs: on reload, so a parent that starts after a
	 * restart knows what is in flight before its first settlement, and after a
	 * successful in-place resume, so an interrupted worker's restored `running`
	 * state re-enters the parent's live set. A terminal run is omitted: it is not
	 * live, and its own settlement event already said so.
	 */
	const toSnapshotMetadata = (run: RunRecord): { role?: string; resumeOf?: string } => {
		const role = typeof run.role === "string" && run.role.trim() ? run.role.trim().toLowerCase() : undefined;
		const resumeOf = typeof run.resumeOf === "string" && run.resumeOf.trim() ? run.resumeOf.trim() : undefined;
		return {
			...(role ? { role } : {}),
			...(resumeOf ? { resumeOf } : {}),
		};
	};

	const publishRunsSnapshot = (): void => {
		// `interrupted` is deliberately NOT live here. In-process its settlement
		// event already released the park, and a reloaded parent that treated it as
		// live would park with no wake left: the interrupt marker does not publish
		// again. The run keeps its watcher and can still finalize later; that is a
		// normal `run-settled`, not a reason to wait for this one.
		const allRuns = [...runs.values()];
		const live = allRuns
			.filter((run) => run.status === "queued" || run.status === "running")
			.map((run) => ({
				runId: run.id,
				status: run.status as "queued" | "running",
				...(run.cwd ? { cwd: run.cwd } : {}),
				...toSnapshotMetadata(run),
			}));
		const knownRuns = allRuns.map((run) => ({
			runId: run.id,
			...toSnapshotMetadata(run),
		}));
		publishOrchestrationEvent(pi, ORCHESTRATION_EVENTS.runsSnapshot, {
			runs: live,
			...(knownRuns.length > 0 ? { knownRuns } : {}),
			at: Date.now(),
		});
	};

	/**
	 * Publish a run's terminal transition (patch 22, extended by ticket 02).
	 *
	 * Every terminal status is reported — completed, failed, cancelled and
	 * interrupted — because a parked parent is released by whichever one happens
	 * last, not only by a child that reported an answer. Published at most once per
	 * run id: the terminal paths can observe the same run twice (an interrupt
	 * marker folded again, a cancel after an interrupt). Called after `persist`
	 * where the path persists, so a subscriber reading `runs.json` sees the same
	 * status. Total by construction: `publishOrchestrationEvent` never throws and
	 * its result is deliberately ignored.
	 */
	const publishRunSettled = (run: RunRecord): boolean => {
		if (announcedRuns.has(run.id)) return false;
		const status =
			run.status === "completed" || run.status === "failed" || run.status === "cancelled" || run.status === "interrupted"
				? run.status
				: null;
		if (!status) return false;
		announcedRuns.add(run.id);
		let wakeClaimed = false;
		const startedAt = run.startedAt ?? run.createdAt;
		const normalizedStatus: "ok" | "blocked" | "failed" | undefined =
			run.report?.status === "ok" || run.report?.status === "blocked" || run.report?.status === "failed"
				? run.report.status
				: undefined;
		const parsedReport = normalizedStatus
			? {
					status: normalizedStatus,
					...(run.report?.summary ? { summary: run.report.summary } : {}),
					...(run.report?.unresolved ? { unresolved: run.report.unresolved } : {}),
					...(Array.isArray(run.report?.findings) ? { findings: run.report.findings } : {}),
					...(typeof run.report?.revision === "string" ? { revision: run.report.revision } : {}),
				}
			: undefined;
		publishOrchestrationEvent(pi, ORCHESTRATION_EVENTS.runSettled, {
			runId: run.id,
			status,
			...(run.cwd ? { cwd: run.cwd } : {}),
			...(run.planId ? { planId: run.planId } : {}),
			...(run.stepId ? { stepId: run.stepId } : {}),
			...(run.role ? { role: run.role } : {}),
			...(run.provider ? { provider: run.provider } : {}),
			...(run.model ? { model: run.model } : {}),
			...(startedAt !== undefined ? { startedAt } : {}),
			...(run.activitySummary ? { activitySummary: run.activitySummary } : {}),
			...(run.error ? { error: run.error } : {}),
			...(parsedReport ? { report: parsedReport } : {}),
			finishedAt: run.finishedAt ?? Date.now(),
			claimWake: () => {
				wakeClaimed = true;
			},
		});
		return wakeClaimed;
	};

	/** Publish a plan's terminal transition at most once (patch 22). */
	const publishPlanSettled = (plan: PlanRecord): void => {
		if (plan.status === "running" || announcedPlans.has(plan.id)) return;
		announcedPlans.add(plan.id);
		publishOrchestrationEvent(pi, ORCHESTRATION_EVENTS.planSettled, {
			planId: plan.id,
			status: plan.status === "completed" || plan.status === "failed" ? plan.status : "cancelled",
			...(plan.reason ? { reason: plan.reason } : {}),
			finishedAt: plan.finishedAt ?? Date.now(),
		});
	};

	/**
	 * The terminal tail both finalisers share: read the child's usage, persist,
	 * notify, refresh the widget, schedule the reap. Callers set their
	 * status-specific fields first.
	 *
	 * The notification comes before the display refresh deliberately: a display
	 * problem must never be able to swallow the completion message, which is how
	 * the main agent learns the run ended.
	 */
	const recordSubagentUsage = (run: RunRecord): void => {
		const usage = run.usage;
		if (!isCompleteUsage(usage)) return;
		if (typeof pi.appendUsage !== "function") return;
		try {
			pi.appendUsage({
				kind: "subagent",
				provider: run.provider,
				model: run.model,
				usage: {
					input: usage.input,
					output: usage.output,
					cacheRead: usage.cacheRead,
					cacheWrite: usage.cacheWrite,
					totalTokens: usage.totalTokens,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: usage.cost },
				},
				note: run.role ? `${run.role} (${run.id})` : run.id,
			});
		} catch (error) {
			// Usage accounting must never block run settlement, but degradation stays visible.
			notifyOperationalWarning(
				`Subagent usage accounting degraded: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	};

	const settleRun = async (run: RunRecord): Promise<void> => {
		// The child may have spent real tokens even when it failed at the tmux
		// level; a failure must not report none. See captureRunUsage.
		await captureRunUsage(run);
		recordSubagentUsage(run);
		await persist();
		const wakeClaimed = publishRunSettled(run);
		await notifyCompletion(run, { wakeClaimed });
		refreshStatusWidget();
	};

	const takeoverClaims = new Map<string, Promise<ParentTakeoverState>>();
	const standaloneRetryClaims = new Map<string, Promise<void>>();

	interface PendingParentTakeoverDelivery {
		parentSessionId: string;
		idempotencyKey: string;
		message: {
			customType: string;
			content: string;
			display: boolean;
			details: { takeover: ParentTakeoverRequest };
		};
	}
	/**
	 * Approved takeovers that could not be delivered into an active parent run.
	 * Pi queues an active `followUp` inside that run without a fresh
	 * `before_agent_start`, so the orchestrator would never bind the takeover
	 * scope. Keep them here until the parent settles and a distinct scoped run can
	 * start, or fail closed if the session disappears first.
	 */
	const pendingParentTakeoverDeliveries = new Map<string, PendingParentTakeoverDelivery>();
	const parentTakeoverDeliveryState = (
		ctx: ExtensionContext,
	): { state: "idle" | "busy" | "unknown"; pending: boolean } => {
		if (typeof ctx.isIdle !== "function") return { state: "unknown", pending: false };
		let idle: boolean;
		try {
			idle = ctx.isIdle() === true;
		} catch {
			return { state: "unknown", pending: false };
		}
		let pending = false;
		if (typeof ctx.hasPendingMessages === "function") {
			try {
				pending = ctx.hasPendingMessages() === true;
			} catch {
				return { state: "unknown", pending: false };
			}
		}
		return { state: idle ? "idle" : "busy", pending };
	};
	const pendingTakeoverKey = (parentSessionId: string, idempotencyKey: string): string =>
		`${parentSessionId}\u0000${idempotencyKey}`;
	const publishPendingTakeoverFailure = (delivery: PendingParentTakeoverDelivery, error: string): void => {
		publishOrchestrationEvent(pi, ORCHESTRATION_EVENTS.parentTakeoverCompleted, {
			parentSessionId: delivery.parentSessionId,
			idempotencyKey: delivery.idempotencyKey,
			executed: false,
			error: sanitizeRunText(error),
		});
	};
	const failPendingParentTakeoverDeliveries = (error: string): void => {
		const pending = [...pendingParentTakeoverDeliveries.values()];
		pendingParentTakeoverDeliveries.clear();
		for (const delivery of pending) publishPendingTakeoverFailure(delivery, error);
	};
	const flushPendingParentTakeoverDeliveries = (): void => {
		if (shuttingDown || pendingParentTakeoverDeliveries.size === 0) return;
		const ctx = sessionContext;
		if (!ctx) return;
		for (const [key, delivery] of [...pendingParentTakeoverDeliveries.entries()]) {
			const currentSessionId = ctx.sessionManager.getSessionId();
			if (currentSessionId !== delivery.parentSessionId) {
				pendingParentTakeoverDeliveries.delete(key);
				publishPendingTakeoverFailure(
					delivery,
					"Parent takeover was not delivered because the parent session changed before a distinct scoped run could start.",
				);
				continue;
			}
			const deliveryState = parentTakeoverDeliveryState(ctx);
			if (deliveryState.state === "unknown") {
				pendingParentTakeoverDeliveries.delete(key);
				publishPendingTakeoverFailure(
					delivery,
					"Parent takeover was not delivered because parent idleness could not be confirmed for a distinct scoped run.",
				);
				continue;
			}
			if (deliveryState.state !== "idle" || deliveryState.pending) continue;
			pendingParentTakeoverDeliveries.delete(key);
			try {
				pi.sendMessage(delivery.message, { triggerTurn: true, deliverAs: "followUp" });
			} catch (error) {
				publishPendingTakeoverFailure(
					delivery,
					`Parent takeover could not be delivered as a distinct scoped run: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
		}
	};

	const applyFailureClassification = (
		run: RunRecord,
		failure?: RunFailureMetadata,
	): WorkerFailureClassification => {
		if (failure) run.failure = failure;
		const metadata = failure ?? run.failure ?? { phase: "settled" };
		const classification = classifyWorkerFailure({
			status: run.status,
			...(run.error ? { error: run.error } : {}),
			...(run.output ? { output: run.output } : {}),
			...(metadata.stopReason ? { stopReason: metadata.stopReason } : {}),
			failure: metadata,
			...(metadata.rejection ? { rejection: metadata.rejection } : {}),
		});
		const previous = run.recovery;
		const operationId = previous?.operationId ?? runOperationId(run);
		const taskId = previous?.taskId ?? runTaskId(run);
		run.recovery = {
			...(previous ?? {}),
			operationId,
			taskId,
			attempt: previous?.attempt ?? 1,
			retryLimit: previous?.retryLimit ?? 0,
			classification,
		};
		return classification;
	};

	const setTakeoverState = (
		target: {
			run: RunRecord;
			plan?: PlanRecord;
			step?: PlanStepState;
		},
		state: ParentTakeoverState,
	): void => {
		const previous = target.run.recovery;
		target.run.recovery = {
			...(previous ?? {
				operationId: runOperationId(target.run),
				taskId: runTaskId(target.run),
				attempt: 1,
				retryLimit: 0,
			}),
			takeover: state,
		};
		if (target.step) {
			target.step.recovery = {
				...(target.step.recovery ?? {}),
				takeover: state,
			};
		}
	};

	const buildTakeoverRequest = (target: {
		run: RunRecord;
		plan?: PlanRecord;
		step?: PlanStepState;
		classification: WorkerFailureClassification;
		operationId: string;
		attempts: number;
		maxAttempts: number;
	}): ParentTakeoverRequest => {
		const run = target.run;
		const parentSessionId = sessionContext?.sessionManager.getSessionId() ?? persistence.sessionId ?? run.id;
		const repoId = workerPolicyRepoId(run.cwd).id;
		const profile = resolveRecordedWorkerProfile(run, parentSessionId);
		const mode = profile.mode;
		const modeSource = profile.modeSource;
		const idempotencyKey = workerRecoveryIdempotencyKey({
			parentSessionId,
			operationId: target.operationId,
			equivalenceKey: target.classification.equivalenceKey,
			...(target.plan ? { planId: target.plan.id } : {}),
		});
		const tools = resolveRecordedRunTools(run, profile.trustedBrief);
		const capabilities = resolveRecordedRunCapabilities(run, profile.trustedBrief);
		return buildParentTakeoverRequest({
			contractVersion: 1,
			idempotencyKey,
			parentSessionId,
			...(target.plan ? { planId: target.plan.id } : {}),
			...(run.stepId ? { stepId: run.stepId } : {}),
			runId: run.id,
			workerId: run.id,
			operationId: target.operationId,
			taskId: runTaskId(run),
			repoId,
			...(run.role ? { role: run.role } : {}),
			mode,
			modeSource,
			task: run.task,
			cwd: run.cwd,
			provider: run.provider,
			model: run.model,
			thinking: run.thinking,
			handoff: run.mode ?? "standalone",
			trusted: run.trusted,
			tools,
			...(run.skills ? { skills: [...run.skills] } : {}),
			...(run.eligibleSkills ? { eligibleSkills: [...run.eligibleSkills] } : {}),
			capabilities,
			...(run.maxTurns !== undefined ? { maxTurns: run.maxTurns } : {}),
			...(run.source ? { source: run.source } : {}),
			failure: {
				kind: target.classification.kind,
				equivalenceKey: target.classification.equivalenceKey,
				attempts: target.attempts,
				maxAttempts: target.maxAttempts,
				reason: target.classification.reason,
				remedy: target.classification.remedy,
			},
		});
	};

	const takeoverPromptTitle = (request: ParentTakeoverRequest): string =>
		redactSecrets(
			[
				`Subagent worker recovery exhausted after ${request.failure.attempts}/${request.failure.maxAttempts} attempt(s).`,
				`Operation: ${request.operationId}`,
				`Repository: ${request.repoId}`,
				`Role: ${request.role ?? "worker"} - Mode: ${request.mode}`,
				`Scope tools: ${request.tools.join(", ") || "(none)"}`,
				`Scope capabilities: ${request.capabilities.join(", ") || "(none)"}`,
				`Failure: ${request.failure.kind} (${request.failure.equivalenceKey})`,
				`Reason: ${request.failure.reason}`,
				`Remedy: ${request.failure.remedy}`,
				`Options: ${PARENT_TAKEOVER_OPTIONS.join(" / ")}`,
			].join("\n"),
		).slice(0, 4000);

	const defaultParentTakeover = async (request: ParentTakeoverRequest): Promise<ParentTakeoverResult> => {
		if (!sessionContext) {
			return { executed: false, error: "No parent session context is available for takeover." };
		}
		if (typeof pi.sendMessage !== "function") {
			return { executed: false, error: "Parent messaging is unavailable; takeover was not executed." };
		}
		if (sessionContext.sessionManager.getSessionId() !== request.parentSessionId) {
			return {
				executed: false,
				error: "Parent takeover was not delivered because the parent session changed; start a fresh scoped operation.",
			};
		}
		const content = redactSecrets(
			[
				"User approved parent takeover for a failed worker operation.",
				"Execute only the original operation scope below under current parent authorization ceilings and once-grant protection.",
				`Idempotency key: ${request.idempotencyKey}`,
				`Operation: ${request.operationId} - Task: ${request.taskId} - Repo: ${request.repoId}`,
				`Role: ${request.role ?? "worker"} - Mode: ${request.mode}`,
				`Tools: ${request.tools.join(", ") || "(none)"}`,
				`Capabilities: ${request.capabilities.join(", ") || "(none)"}`,
				`Original task:\n${request.task}`,
			].join("\n"),
		);
		const message = {
			customType: PARENT_TAKEOVER_MESSAGE_TYPE,
			content,
			display: true,
			details: { takeover: request },
		};
		const deliveryState = parentTakeoverDeliveryState(sessionContext);
		if (deliveryState.state === "unknown") {
			return {
				executed: false,
				error:
					"Parent takeover was not delivered because parent idleness could not be confirmed for a distinct scoped run.",
			};
		}
		if (deliveryState.state !== "idle" || deliveryState.pending) {
			const key = pendingTakeoverKey(request.parentSessionId, request.idempotencyKey);
			if (!pendingParentTakeoverDeliveries.has(key)) {
				pendingParentTakeoverDeliveries.set(key, {
					parentSessionId: request.parentSessionId,
					idempotencyKey: request.idempotencyKey,
					message,
				});
			}
			return {
				executed: false,
				delivered: true,
				output:
					"Parent takeover deferred until the active parent run settles so it starts a distinct scoped run; execution confirmation is pending.",
			};
		}
		try {
			await pi.sendMessage(message, { triggerTurn: true, deliverAs: "followUp" });
			return {
				executed: false,
				delivered: true,
				output: "Parent takeover delivered with the original operation scope; execution confirmation is pending.",
			};
		} catch (error) {
			return {
				executed: false,
				error: sanitizeRunText(error instanceof Error ? error.message : String(error)),
			};
		}
	};

	const offerParentTakeover = async (target: {
		run: RunRecord;
		plan?: PlanRecord;
		step?: PlanStepState;
		classification: WorkerFailureClassification;
		operationId: string;
		attempts: number;
		maxAttempts: number;
	}): Promise<ParentTakeoverState> => {
		const key = `takeover:${target.plan?.id ?? "run"}:${target.operationId}:${target.classification.equivalenceKey}`;
		const inFlight = takeoverClaims.get(key);
		if (inFlight) return inFlight;
		const existing = target.run.recovery?.takeover ?? target.step?.recovery?.takeover;
		if (existing) return existing;
		const request = buildTakeoverRequest(target);
		const promise = (async (): Promise<ParentTakeoverState> => {
			const offered: ParentTakeoverState = {
				status: "offered",
				idempotencyKey: request.idempotencyKey,
				at: Date.now(),
			};
			setTakeoverState(target, offered);
			await persist();
			const ctx = sessionContext;
			let choice: string | undefined;
			if (ctx?.hasUI && typeof ctx.ui?.select === "function") {
				try {
					choice = await ctx.ui.select(takeoverPromptTitle(request), [...PARENT_TAKEOVER_OPTIONS], {
						blockedKind: "permission",
					});
				} catch {
					choice = undefined;
				}
			}
			if (choice !== PARENT_TAKEOVER_OPTIONS[0]) {
				const denied: ParentTakeoverState = {
					status: "denied",
					idempotencyKey: request.idempotencyKey,
					at: Date.now(),
					reason:
						choice === undefined
							? "Parent takeover consent was unavailable or denied; no parent execution occurred."
							: "Parent takeover denied by explicit user choice; no parent execution occurred.",
				};
				setTakeoverState(target, denied);
				await persist();
				refreshStatusWidget();
				return denied;
			}
			if (shuttingDown || target.run.status === "cancelled") {
				const denied: ParentTakeoverState = {
					status: "denied",
					idempotencyKey: request.idempotencyKey,
					at: Date.now(),
					reason: "Parent takeover cancelled because the session or operation is no longer active.",
				};
				setTakeoverState(target, denied);
				await persist();
				return denied;
			}
			const approved: ParentTakeoverState = {
				status: "approved",
				idempotencyKey: request.idempotencyKey,
				at: Date.now(),
			};
			// Persist the exact approved request before execution so a crash or
			// duplicate settlement never silently replays the operation.
			setTakeoverState(target, approved);
			await persist();
			let result: ParentTakeoverResult;
			try {
				const handler = deps.parentTakeover ?? defaultParentTakeover;
				result = await handler(structuredClone(request));
			} catch (error) {
				result = {
					executed: false,
					error: sanitizeRunText(error instanceof Error ? error.message : String(error)),
				};
			}
			const finalState: ParentTakeoverState =
				result && result.executed === true
					? {
							status: "executed",
							idempotencyKey: request.idempotencyKey,
							at: Date.now(),
							...(result.output ? { output: sanitizeRunText(result.output).slice(0, 1024) } : {}),
						}
					: result && result.delivered === true
						? {
								status: "approved",
								idempotencyKey: request.idempotencyKey,
								at: Date.now(),
								...(result.output ? { output: sanitizeRunText(result.output).slice(0, 1024) } : {}),
							}
						: {
								status: "failed",
								idempotencyKey: request.idempotencyKey,
								at: Date.now(),
								reason: sanitizeRunText(result?.error ?? "Parent takeover did not execute."),
							};
			setTakeoverState(target, finalState);
			await persist();
			refreshStatusWidget();
			return finalState;
		})().finally(() => {
			takeoverClaims.delete(key);
		});
		takeoverClaims.set(key, promise);
		return promise;
	};

	subscribeOrchestrationEvent(pi, ORCHESTRATION_EVENTS.parentTakeoverCompleted, (payload: ParentTakeoverCompletionPayload) => {
		if (!payload || typeof payload !== "object") return;
		const currentParentSessionId = sessionContext?.sessionManager.getSessionId() ?? persistence.sessionId;
		if (payload.parentSessionId !== currentParentSessionId) return;
		for (const run of runs.values()) {
			const current = run.recovery?.takeover;
			if (!current || current.idempotencyKey !== payload.idempotencyKey) continue;
			if (current.status === "executed" || current.status === "failed") continue;
			const next: ParentTakeoverState = payload.executed
				? {
						status: "executed",
						idempotencyKey: current.idempotencyKey,
						at: Date.now(),
						...(current.output ? { output: current.output } : {}),
					}
				: {
						status: "failed",
						idempotencyKey: current.idempotencyKey,
						at: Date.now(),
						reason: sanitizeRunText(payload.error ?? "Parent takeover did not execute inside the approved scope."),
					};
			const plan = run.planId ? plans.get(run.planId) : undefined;
			const step = run.stepId ? plan?.steps.find((candidate) => candidate.id === run.stepId) : undefined;
			setTakeoverState({ run, ...(plan ? { plan } : {}), ...(step ? { step } : {}) }, next);
			void persist();
			refreshStatusWidget();
		}
	});

	const markRunFailedOnRecoverySetup = (run: RunRecord, message: string): void => {
		run.status = "failed";
		run.error = sanitizeRunText(message);
		run.finishedAt = Date.now();
		runs.set(run.id, run);
		publishRunSettled(run);
		notifyWaiters(run);
		void persist();
	};

	const launchStandaloneRecoveryAttempt = async (
		previous: RunRecord,
		classification: WorkerFailureClassification,
	): Promise<void> => {
		const recoveryState = previous.recovery;
		if (!recoveryState || shuttingDown) return;
		const nextAttempt = recoveryState.attempt + 1;
		if (nextAttempt > recoveryState.retryLimit + 1) return;
		const key = `retry:${recoveryState.operationId}:${nextAttempt}`;
		const inFlight = standaloneRetryClaims.get(key);
		if (inFlight) return inFlight;
		const claim = (async () => {
			const ctx = sessionContext;
			if (!ctx || shuttingDown) return;
			const activeTools = getActiveToolsForWorkerBrief();
			const previousProfile = resolveRecordedWorkerProfile(previous, ctx.sessionManager.getSessionId());
			const previousTools = resolveRecordedRunTools(previous, previousProfile.trustedBrief, activeTools);
			const previousCapabilities = resolveRecordedRunCapabilities(previous, previousProfile.trustedBrief);
			const id = randomUUID();
			const runDir = path.join(persistence.sessionRunsDir, id);
			const tmuxSession = tmuxSessionName(id);
			const run: RunRecord = {
				id,
				task: previous.task,
				cwd: previous.cwd,
				provider: previous.provider,
				model: previous.model,
				thinking: previous.thinking,
				tmuxSession,
				tmuxTarget: `${tmuxSession}:0.0`,
				attachCommand: "",
				runDir,
				resultPath: path.join(runDir, "result.json"),
				trusted: previous.trusted,
				status: "queued",
				deliveryState: "unconsumed",
				createdAt: Date.now(),
				mode: previous.mode,
				attempt: previous.attempt ?? 1,
				...(previous.role ? { role: previous.role } : {}),
				...(previous.tools !== undefined || previous.workerBrief !== undefined
					? { tools: previousTools }
					: {}),
				...(previous.skills ? { skills: [...previous.skills] } : {}),
				eligibleSkills: [...(previous.eligibleSkills ?? [])],
				executionMode: previous.executionMode,
				executionModeSource: previous.executionModeSource,
				...(previous.capabilities !== undefined
					? { capabilities: previousCapabilities as Capability[] }
					: {}),
				...(previous.maxTurns !== undefined ? { maxTurns: previous.maxTurns } : {}),
				...(previous.source ? { source: previous.source } : {}),
				recovery: {
					operationId: recoveryState.operationId,
					taskId: recoveryState.taskId,
					attempt: nextAttempt,
					retryLimit: recoveryState.retryLimit,
					parentRunId: previous.id,
					classification,
				},
			};
			updateAttachCommand(run);
			try {
				await mkdir(runDir, { recursive: true, mode: 0o700 });
				await mkdir(path.join(runDir, "session"), { recursive: true, mode: 0o700 });
				if (usesSessionFile(run.mode ?? "standalone")) {
					await requireInheritanceJustification(run, ctx);
					run.workerBrief = buildRunWorkerBrief(
						run,
						ctx,
						activeTools,
						deps.capabilityRegistry,
						preparedWorkerLaunchDecisions,
					);
					await prepareHandoffSession(run, ctx);
				}
				await writeRunWorkerBrief(
					run,
					ctx,
					activeTools,
					deps.capabilityRegistry,
					preparedWorkerLaunchDecisions,
				);
				if (shuttingDown) return;
				await startRun(run);
			} catch (error) {
				const message = sanitizeRunText(error instanceof Error ? error.message : String(error));
				markRunFailedOnRecoverySetup(run, `Failed to launch recovery attempt: ${message}`);
			}
		})();
		standaloneRetryClaims.set(key, claim.finally(() => standaloneRetryClaims.delete(key)));
		await claim;
	};

	const handleRunFailureRecovery = async (
		run: RunRecord,
		failure?: RunFailureMetadata,
	): Promise<WorkerFailureClassification | undefined> => {
		if (run.status !== "failed") return undefined;
		const classification = applyFailureClassification(run, failure);
		if (run.planId && run.stepId) {
			await advancePlanForRun(run, classification);
			return classification;
		}
		const state = run.recovery;
		if (classification.retryable && state && state.attempt <= state.retryLimit && !shuttingDown) {
			notifyOperationalWarning(
				`Worker retry scheduled for try ${state.attempt + 1}/${state.retryLimit + 1} after ${classification.kind}; original scope preserved. ${classification.remedy}`,
			);
			await persist();
			await launchStandaloneRecoveryAttempt(run, classification);
			return classification;
		}
		await persist();
		if (classification.retryable && classification.takeoverAllowed && !shuttingDown) {
			await offerParentTakeover({
				run,
				classification,
				operationId: runOperationId(run),
				attempts: state?.attempt ?? 1,
				maxAttempts: (state?.retryLimit ?? 0) + 1,
			});
		}
		return classification;
	};

	/**
	 * Publish a run's complete final text as its standalone report artifact and
	 * build the bounded copy that goes into the run record.
	 *
	 * The head is read back from the file through `readReportHead` rather than
	 * copied from the text in memory: that is the same path a consumer takes, and
	 * it proves a very long report is bounded to a truncation window in the run
	 * index. Any failure here degrades the report; it never fails the run.
	 */
	const publishRunReport = async (
		run: RunRecord,
		text: string,
		parsed: ChildReportValidation,
	): Promise<RunReport> => {
		const artifactPath = path.join(run.runDir, REPORT_FILE_NAME);
		try {
			await writeReportArtifact(artifactPath, text);
			const head = await readReportHead(artifactPath);
			return buildRunReport({ artifactPath, head, parsed });
		} catch (error) {
			// The in-memory text is the only copy left, so keep a bounded head of it
			// and make the broken pointer visible instead of failing the settlement.
			const bounded = truncateHead(text, { maxBytes: DEFAULT_MAX_BYTES, maxLines: DEFAULT_MAX_LINES });
			const head: ReportHead = { head: bounded.content, bytes: 0, truncated: bounded.truncated };
			return buildRunReport({
				artifactPath,
				head,
				parsed,
				degradation: `the report artifact could not be written: ${error instanceof Error ? error.message : String(error)}`,
			});
		}
	};

	const finalizeRun = async (run: RunRecord, result: ChildResult): Promise<void> => {
		if (isSettledRun(run)) return;
		run.finishedAt = result.finishedAt || Date.now();
		// The run is over one way or another, so an outstanding Escape is no longer
		// news; leaving it would make subagent_status report a pending interrupt on
		// a finished run.
		run.interruptRequestedAt = undefined;
		// The child reports the path it actually opened. Keep the one we already
		// recorded when it does not: a result without sessionFile must not erase
		// the pointer subagent_resume depends on.
		run.sessionFile = result.sessionFile ?? run.sessionFile;
		run.provider = result.provider ?? run.provider;
		run.model = result.model ?? run.model;
		run.thinking = result.thinking ?? run.thinking;
		if (result.activitySummary) run.activitySummary = result.activitySummary;
		let output = sanitizeRunText(result.output).trim();
		if (result.status === "failed" && result.error?.trim()) {
			const safeError = sanitizeRunText(result.error.trim());
			output += `${output ? "\n\n" : ""}Error: ${safeError}`;
			run.error = safeError;
		}
		const reportText = output || "(no text output)";
		run.output = truncateToolText(reportText);
		await captureRunUsage(run);
		// The artifact holds everything, including what `output` is about to lose to
		// the display cap; the record keeps only a bounded head and the pointer.
		run.report = await publishRunReport(run, reportText, resolveChildReport(result.report, sanitizeRunText(result.output)));
		if (isSettledRun(run)) return;
		run.status = result.status === "completed" ? "completed" : "failed";
		await settleRun(run);
		notifyWaiters(run);
		if (run.status === "failed") {
			await handleRunFailureRecovery(run, result.failure);
		} else {
			await advancePlanForRun(run);
		}
		void drainQueue();
	};

	const markRunFailed = async (
		run: RunRecord,
		message: string,
		failure?: RunFailureMetadata,
	): Promise<void> => {
		if (isSettledRun(run)) return;
		// Capture usage (and discover sessionFile) before flipping to "failed", so a
		// persisted/observable "failed" run never lacks usage or its transcript
		// pointer. persist() runs once, inside settleRun, after capture.
		await captureRunUsage(run);
		const safeMessage = sanitizeRunText(message);
		run.status = "failed";
		run.interruptRequestedAt = undefined;
		run.error = safeMessage;
		run.finishedAt = Date.now();
		// A run that failed before its child reported still leaves a readable
		// artifact: the failure text is its complete final report, and the plain
		// text is marked as degraded rather than pretending an envelope existed.
		run.report = await publishRunReport(run, safeMessage, resolveChildReport(undefined, ""));
		if (failure) run.failure = failure;
		await settleRun(run);
		notifyWaiters(run);
		await handleRunFailureRecovery(run, failure);
	};

	/**
	 * The failure text for a result file this parent cannot use.
	 *
	 * It does not capture tmux live: `settleRun` reaps the session immediately
	 * (`PI_SUBAGENT_REAP_DELAY_MS` defaults to 0), so by the time a human reads
	 * this the session is usually gone. What survives is the file, the child's
	 * transcript, and the run's retained `pane` snapshot — so the message names
	 * those instead, and `{ pane: true }` appends the last one when the caller's
	 * result no longer renders the pane separately.
	 */
	const unusableResultMessage = (run: RunRecord, detail: string | undefined, options: { pane?: boolean } = {}): string => {
		const lines = [`The child's result file at ${run.resultPath} is unusable: ${detail ?? "unknown reason"}.`];
		if (options.pane && run.pane) lines.push(`Last pane output:\n${run.pane}`);
		lines.push(
			`The run was failed rather than watched forever. Read that file to recover whatever the child wrote` +
				(run.sessionFile ? `, or resume its transcript (${run.sessionFile}) with subagent_resume.` : "."),
		);
		return lines.join("\n\n");
	};

// --- Lazy tool exposure (local patch 15) -------------------------------------
//
// The management tools (status, wait, cancel, interrupt, resume, clean) cost a request
// nothing when they are not used: their descriptions, parameter schemas, prompt
// snippets and guidelines are declared to the model on every call. pi already has
// a mechanism for that — a tool with `exposure: "codemode"` is never activated
// (`_isActivatedOnRegistration` requires a declarable exposure), so it is never
// declared, while remaining callable from a codemode script or after
// `tool_search` loads it.
//
// Registration is therefore DEFERRED to `session_start`, and that is forced, not
// chosen: pi's `getActiveTools()` and `getSettings()` throw during extension load
// ("Extension runtime not initialized"), so "is codemode available?" cannot be
// asked until the runtime binds. Registering at load and re-registering with a
// different exposure does NOT work — the declared set is built from the ACTIVE
// set (`_applyToolLoadout`), and a tool activated on registration stays active.
//
// Nothing can call a tool before the session starts, so deferring costs nothing.

/**
 * Register the management tools, hidden if pi can reach them another way.
 *
 * Called at `session_start` and again before every agent turn, because the tool
 * set can change underneath us: `/tools` switching `codemode` off would otherwise
 * strand all six at once — declared-as-codemode, no longer declared, and no
 * longer reachable. Re-registering `direct` re-activates them, since pi activates
 * a tool whose exposure BECOMES declarable and was not activated on registration.
 *
 * The memo is what makes that cheap: the common case is a no-op.
 */
// CLOSURE state, not module state: the factory (`subagentExtension`) opened far
// above and closes at the end of this file, so these reset on every extension
// load. A reload or a session replacement builds a new runtime and re-invokes the
// factory (`createAgentSessionServices` -> `resourceLoader.reload`), so the six
// tools are registered again for the new session. Do NOT hoist them to module
// scope: a module-level memo would survive the load and leave a fresh session
// with no management tools at all. (This block is written without the factory's
// indentation, which is what makes it read as module state; the braces say
// otherwise.)
let appliedManagementExposure: ToolExposure | undefined;
let managementToolsRegistered = false;

const registerManagementTools = (): void => {
	let exposure: ToolExposure | undefined;
	try {
		exposure = resolveManagementExposure(pi.getActiveTools());
	} catch (error) {
		// Not worth failing a session over: without an answer the tools are simply
		// declared, which is always correct.
		console.error(`[subagent] could not resolve tool exposure: ${error instanceof Error ? error.message : String(error)}`);
	}
	// The first call registers; after that only a changed answer does.
	if (managementToolsRegistered && appliedManagementExposure === exposure) return;
	managementToolsRegistered = true;
	appliedManagementExposure = exposure;
	for (const tool of managementToolDefinitions) {
		pi.registerTool(exposure ? { ...tool, exposure } : tool);
	}
};

const getActiveToolsForWorkerBrief = (): readonly string[] => {
	try {
		return pi.getActiveTools();
	} catch (error) {
		// An unbound host must still be able to launch. An empty snapshot is a
		// conservative brief input, not a grant or a reason to lose the run.
		console.error(`[subagent] could not snapshot tools for worker brief: ${error instanceof Error ? error.message : String(error)}`);
		return [];
	}
};

// --- Live widget (local patch 14) ---------------------------------------------
//
// The classifier is display-only, so none of this decides anything about a run:
// `advanceStatusState` reports a kind and nothing else. A caller that must REACT
// to a stall would have to derive the edge from `currentKind`; this one must not,
// because waking the parent would duplicate notifyCompletion and spam the main
// session with something the user is already watching below the editor.

/**
 * Runs with liveness worth showing: anything whose child may still exist.
 *
 * Interrupted runs sort last. They are long-lived by design — one holds its slot
 * until it is cancelled — so ordering purely by age lets a few of them occupy
 * every row and pushes a run the user just started into the "+N more" line.
 * Otherwise oldest first, which is creation order.
 */
const liveRuns = (): RunRecord[] =>
	[...runs.values()]
		.filter((run) => holdsChild(run.status))
		.sort((a, b) => {
			// Interrupted last: a positive value puts `a` after `b`.
			const settled = Number(a.status === "interrupted") - Number(b.status === "interrupted");
			return settled !== 0 ? settled : a.createdAt - b.createdAt;
		});

const statusStateFor = (run: RunRecord): SubagentStatusState => {
	const runStatus = run.status as LiveRunStatus;
	const existing = statusStates.get(run.id);
	if (!existing) {
		// A queued run has no startedAt yet, so its clock starts when it was asked
		// for: the widget then shows how long it has been waiting for a slot.
		return createStatusState({ runStatus, startTimeMs: run.startedAt ?? run.createdAt, stallAfterMs, toolStallAfterMs });
	}
	// A run's elapsed time means what subagent_status says it means:
	// time since it STARTED. While it was queued there was nothing to time, so the
	// clock is re-based when it finally starts — otherwise the widget would count
	// the queue wait forever and two surfaces would disagree on one number.
	if (existing.runStatus === "queued" && runStatus !== "queued" && run.startedAt !== undefined) {
		return withRunStatus({ ...existing, startTimeMs: run.startedAt }, runStatus);
	}
	return withRunStatus(existing, runStatus);
};

const currentSessionRunIds = new Set<string>();

const statusPriority = (kind: SubagentStatusKind): number => {
	switch (kind) {
		case "active":
		case "starting":
		case "waiting":
		case "question":
		case "stalled":
			return 0;
		case "queued":
			return 1;
		case "interrupted":
			return 2;
		case "failed":
			return 3;
		case "completed":
		case "cancelled":
			return 4;
	}
};

const isPlanChildVisibleKind = (kind: SubagentStatusKind): boolean =>
	kind === "active" ||
	kind === "starting" ||
	kind === "waiting" ||
	kind === "question" ||
	kind === "stalled" ||
	kind === "failed" ||
	kind === "interrupted";

const toWidgetRunEntry = (run: RunRecord, now: number): { row: StatusRow; priority: number; sortTime: number } => {
	if (holdsChild(run.status)) {
		// classifyStatus, not advanceStatusState: the stored state is already
		// advanced by refreshStatusWidget, and rendering must not move it.
		const snapshot = classifyStatus(statusStates.get(run.id) ?? statusStateFor(run), now);
		const priority = statusPriority(snapshot.kind);
		return {
			row: {
				runId: run.id,
				id: run.id.slice(0, 8),
				role: run.role,
				task: run.task,
				kind: snapshot.kind,
				elapsedText: snapshot.elapsedText,
				detail: statusDetail(snapshot),
				planId: run.planId,
			},
			priority,
			sortTime: run.createdAt,
		};
	}
	const kind = run.status as SubagentStatusKind;
	return {
		row: {
			runId: run.id,
			id: run.id.slice(0, 8),
			role: run.role,
			task: run.task,
			kind,
			elapsedText: formatDuration(run.startedAt ?? run.createdAt, run.finishedAt) ?? "0s",
			detail: run.status,
			planId: run.planId,
		},
		priority: statusPriority(kind),
		sortTime: run.finishedAt ?? run.createdAt,
	};
};

const compareWidgetEntries = (
	a: { priority: number; sortTime: number },
	b: { priority: number; sortTime: number },
): number => {
	if (a.priority !== b.priority) return a.priority - b.priority;
	// Live runs (priority 0-2): oldest first; settled runs (3-4): newest first.
	return a.priority <= 2 ? a.sortTime - b.sortTime : b.sortTime - a.sortTime;
};

const highestPriorityRun = (now: number): RunRecord | undefined => {
	const entries = [...runs.values()].map((run) => ({
		run,
		...toWidgetRunEntry(run, now),
	}));
	entries.sort(compareWidgetEntries);
	return entries[0]?.run;
};

const statusRows = (now: number): StatusRow[] => {
	const candidateRuns = [...runs.values()].filter(
		(run) =>
			holdsChild(run.status) ||
			(currentSessionRunIds.has(run.id) && (run.deliveryState ?? "unconsumed") !== "consumed"),
	);

	const standaloneGroups: Array<{ priority: number; sortTime: number; rows: StatusRow[] }> = [];
	const planRuns = new Map<string, RunRecord[]>();

	for (const run of candidateRuns) {
		if (run.planId && plans.has(run.planId)) {
			const list = planRuns.get(run.planId) ?? [];
			list.push(run);
			planRuns.set(run.planId, list);
		} else {
			const entry = toWidgetRunEntry(run, now);
			standaloneGroups.push({
				priority: entry.priority,
				sortTime: entry.sortTime,
				rows: [entry.row],
			});
		}
	}

	const planGroups: Array<{ priority: number; sortTime: number; rows: StatusRow[] }> = [];
	for (const [planId, groupRuns] of planRuns.entries()) {
		const plan = plans.get(planId)!;
		let done = 0;
		let failed = 0;
		let active = 0;
		let queued = 0;
		let cancelled = 0;
		for (const step of plan.steps) {
			if (step.status === "completed") {
				done += 1;
			} else if (step.status === "failed") {
				failed += 1;
			} else if (step.status === "cancelled") {
				cancelled += 1;
			} else if (step.status === "pending") {
				queued += 1;
			} else if (step.status === "running") {
				const latestRunId = step.runIds.at(-1);
				const stepRun = latestRunId ? runs.get(latestRunId) : undefined;
				if (stepRun?.status === "queued") queued += 1;
				else active += 1;
			}
		}

		const headerKind: SubagentStatusKind =
			plan.status === "cancelled" || (cancelled > 0 && active === 0 && failed === 0 && queued === 0)
				? "cancelled"
				: failed > 0
					? "failed"
					: active > 0
						? "active"
						: done === plan.steps.length
							? "completed"
							: "queued";
		const headerSummary: PlanHeaderSummary = {
			planId,
			done,
			total: plan.steps.length,
			active,
			queued,
			failed,
			cancelled,
		};
		const headerRow: StatusRow = {
			runId: "",
			id: planId.slice(0, 8),
			task: "",
			kind: headerKind,
			elapsedText: "",
			detail: "",
			planId,
			planHeader: headerSummary,
		};

		const childEntries = groupRuns
			.map((run) => toWidgetRunEntry(run, now))
			.filter((entry) => isPlanChildVisibleKind(entry.row.kind))
			.sort(compareWidgetEntries);

		const childRows: StatusRow[] = childEntries.map((entry) => ({
			...entry.row,
			indent: true,
		}));

		const topPriority = childEntries[0]?.priority ?? statusPriority(headerKind);
		const topSortTime = childEntries[0]?.sortTime ?? plan.createdAt;
		planGroups.push({
			priority: topPriority,
			sortTime: topSortTime,
			rows: [headerRow, ...childRows],
		});
	}

	const allGroups = [...standaloneGroups, ...planGroups].sort(compareWidgetEntries);
	return allGroups.flatMap((group) => group.rows);
};

/** Fold one observation into a run's classifier state and refresh the widget. */
const observeRunStatus = (run: RunRecord, observation: StatusObservation): void => {
	statusStates.set(run.id, observeStatus(statusStateFor(run), observation, Date.now()));
	refreshStatusWidget();
};

const clearWidget = (): void => {
	stopWidgetTimer();
	widgetTui = undefined;
	if (!widgetInstalled) return;
	widgetInstalled = false;
	statusUi?.ui.setWidget(WIDGET_KEY, undefined);
};

/**
 * Start or adjust the render ticker, once there is something to show.
 *
 * Uses 200 ms while any live run is active or starting (driving the Braille
 * spinner), and 1000 ms otherwise (e.g. queued or interrupted). Stopped as
 * soon as no run is live, keeping an idle session's event loop empty.
 */
const startWidgetTimer = (intervalMs: number): void => {
	// Only TUI can render this, and installWidget is a no-op elsewhere, so a
	// ticker in RPC or print would be a timer that re-renders nothing.
	if (shuttingDown || statusUi?.mode !== "tui") return;
	if (widgetTimer && widgetTimerIntervalMs === intervalMs) return;
	stopWidgetTimer();
	widgetTimerIntervalMs = intervalMs;
	widgetTimer = startRepeatingRefresh(() => refreshStatusWidget(), intervalMs);
};

const stopWidgetTimer = (): void => {
	widgetTimer?.();
	widgetTimer = undefined;
	widgetTimerIntervalMs = undefined;
};

/** Advance every live run's classifier and re-render the widget. */
const refreshStatusWidget = (now = Date.now()): void => {
	// Nothing below this line can be seen in RPC, print or json, and the classifier
	// state it maintains would be dead weight there.
	if (shuttingDown || statusUi?.mode !== "tui") return;

	for (const [runId] of statusStates) {
		const run = runs.get(runId);
		if (run && holdsChild(run.status)) continue;
		// A finished run has no liveness left to classify, and keeping its state
		// would let a future run inherit its history.
		statusStates.delete(runId);
	}
	const live = liveRuns();
	let hasAnimatedRun = false;
	for (const run of live) {
		const { nextState, snapshot } = advanceStatusState(statusStateFor(run), now);
		statusStates.set(run.id, nextState);
		if (snapshot.kind === "active" || snapshot.kind === "starting") {
			hasAnimatedRun = true;
		}
	}

	// Nothing to show: take the widget down rather than leaving an empty strip
	// above the editor. Installed lazily, so an idle session never calls
	// setWidget at all.
	const rows = statusRows(now);
	if (rows.length === 0) {
		stopWidgetTimer();
		clearWidget();
		return;
	}
	if (!widgetInstalled) installWidget();
	if (live.length === 0) {
		stopWidgetTimer();
	} else {
		if (hasAnimatedRun) {
			spinnerTick = (spinnerTick + 1) % 10_000;
		}
		startWidgetTimer(hasAnimatedRun ? WIDGET_ACTIVE_TICK_MS : WIDGET_IDLE_TICK_MS);
	}
	widgetTui?.requestRender();
};

const openRunPicker = async (): Promise<void> => {
	const uiCtx = sessionContext ?? statusUi;
	if (!uiCtx || uiCtx.mode !== "tui" || !uiCtx.hasUI || shuttingDown) return;
	const now = Date.now();
	const pickerEntries = [...runs.values()]
		.map((run) => ({ run, ...toWidgetRunEntry(run, now) }))
		.sort(compareWidgetEntries);
	if (pickerEntries.length === 0) {
		uiCtx.ui.notify("No subagent runs found.", "info");
		return;
	}
	const labels = pickerEntries.map(
		({ run }) => `${formatRunLabel(run.id, run.role)} (${run.id.slice(0, 8)}) [${run.status}] — ${run.task.replace(/\s+/g, " ").trim().slice(0, 60)}`,
	);
	const chosen = await uiCtx.ui.select("Inspect subagent run", labels);
	if (!chosen) return;
	const idx = labels.indexOf(chosen);
	if (idx >= 0) {
		await openInspectorForRun(pickerEntries[idx]!.run.id);
	}
};

/**
 * Install the widget component.
 *
 * Guarded on `ctx.mode`, not `ctx.hasUI`: RPC reports hasUI too but forwards only
 * string arrays and silently drops a component factory, so installing one there
 * would show a widget that can never update. print and json no-op the UI anyway.
 */
const installWidget = (): void => {
	if (!statusUi || statusUi.mode !== "tui" || widgetInstalled) return;
	statusUi.ui.setWidget(
		WIDGET_KEY,
		createStatusWidget({
			getRows: () => statusRows(Date.now()),
			getSpinnerTick: () => spinnerTick,
			onCreate: (tui) => {
				widgetTui = tui;
			},
			onRowClick: (row) => {
				void openInspectorForRun(row.runId).catch((error) => {
					statusUi?.ui.notify(
						`Could not open inspector: ${error instanceof Error ? error.message : String(error)}`,
						"error",
					);
				});
			},
			onOverflowClick: () => {
				void openRunPicker().catch((error) => {
					statusUi?.ui.notify(
						`Could not open run picker: ${error instanceof Error ? error.message : String(error)}`,
						"error",
					);
				});
			},
		}),
		{ placement: "aboveEditor" },
	);
	widgetInstalled = true;
};

	/**
	 * Fold a child-written interrupt marker into the run.
	 *
	 * Returns true when the record changed. Counters are raised monotonically and
	 * the timestamp only moves forward, so a marker that was already recorded
	 * (the watcher and the tool's confirmation poll both read the same file)
	 * cannot rewind or double-count the run. `runId` validation is what makes a
	 * leftover marker from an earlier attempt harmless, but it cannot make an
	 * *older* marker for this same run harmless — that is the caller's job, via
	 * the `since` baseline.
	 */
	const cancelBeforeLaunch = async (run: RunRecord): Promise<void> => {
		if (run.status === "cancelled") return;
		run.status = "cancelled";
		run.finishedAt = Date.now();
		run.error ??= "Cancelled: session shut down before launch.";
		publishRunSettled(run);
		notifyWaiters(run);
		await persist();
	};

	const launchRun = async (run: RunRecord): Promise<void> => {
			try {
				if (run.status === "cancelled") return;
				if (shuttingDown) {
					await cancelBeforeLaunch(run);
					return;
				}
				if (!run.workerBrief) throw new Error("Worker brief is missing; refusing to launch without one.");

				const childExtensionPath = resolveChildExtensionPath(run.cwd, EXTENSION_PATH, run.trusted);
				const extensionPlan = resolveWorkerExtensionPlan(childExtensionPath, process.env, { cwd: run.cwd });
				const extraExtensions = extensionPlan.extensions;
				for (const diagnostic of extensionPlan.diagnostics) {
					console.warn(`[subagent] ${diagnostic}`);
					notifyOperationalWarning(diagnostic);
				}
				const launchContext = sessionContext;
				if (!launchContext) {
					throw new Error("No parent session context is available for the trusted worker launch record.");
				}
				const activeTools = getActiveToolsForWorkerBrief();
				const launchDecision = consumeRunWorkerLaunchDecision(
					run,
					launchContext,
					activeTools,
					deps.capabilityRegistry,
					preparedWorkerLaunchDecisions,
				);
				const launchRecord = buildWorkerLaunchRecordFromDecision(launchDecision);
				if (run.status === "cancelled") return;
				if (shuttingDown) {
					await cancelBeforeLaunch(run);
					return;
				}
				if (!workerBriefMatchesDecision(run.workerBrief, launchDecision)) {
					run.workerBrief = buildWorkerBriefFromDecision(launchDecision);
					await writeRunWorkerBrief(
						run,
						launchContext,
						activeTools,
						deps.capabilityRegistry,
						preparedWorkerLaunchDecisions,
					);
				}
				const initialPrompt = buildChildTaskPrompt(run.workerBrief);
				const launchTools = [...launchDecision.permissions.tools];
				const launchSkills = sanitizeSkills(run.skills);
				const piArgs = buildChildRpcPiArgs({
					mode: run.mode ?? "standalone",
					invocation: getPiInvocationParts(),
					provider: run.provider,
					model: run.model,
					thinking: run.thinking,
					sessionDir: path.join(run.runDir, "session"),
					sessionFile: run.sessionFile,
					sessionId: run.id,
					name: run.tmuxSession,
					...(run.role ? { role: run.role } : {}),
					trusted: run.trusted,
					extensionPath: childExtensionPath,
					...(extraExtensions.length > 0 ? { extraExtensions } : {}),
					...(launchSkills ? { skills: launchSkills } : {}),
					tools: launchTools,
				});

				const childEnv: Record<string, string | undefined> = {
					...process.env,
					GIT_TERMINAL_PROMPT: process.env.GIT_TERMINAL_PROMPT || "0",
					GCM_INTERACTIVE: process.env.GCM_INTERACTIVE || "never",
					GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND || "ssh -o BatchMode=yes",
					[CHILD_ENV]: "1",
					PI_SUBAGENT_RPC: "1",
					PI_ORCHESTRATOR_ROLE: "worker",
					[WORKER_LAUNCH_ENV]: serializeWorkerLaunchRecord(launchRecord),
				};
				delete childEnv.PI_SUBAGENT_CAPABILITIES;
				delete childEnv.PI_ALLOW_CAPABILITIES;
				if (run.role) {
					childEnv.PI_SUBAGENT_ROLE = run.role;
				} else {
					delete childEnv.PI_SUBAGENT_ROLE;
				}
				if (typeof run.maxTurns === "number" && Number.isInteger(run.maxTurns) && run.maxTurns >= 1) {
					childEnv[MAX_TURNS_ENV] = String(run.maxTurns);
				} else {
					delete childEnv[MAX_TURNS_ENV];
				}

				const handle = startRpcWorker({
					runId: run.id,
					runDir: run.runDir,
					command: piArgs[0]!,
					args: piArgs.slice(1),
					cwd: run.cwd,
					env: childEnv,
					...(run.role ? { role: run.role } : {}),
					initialPrompt,
					...(run.maxTurns !== undefined ? { maxTurns: run.maxTurns } : {}),
					spawnRpc,
					...(deps.processHost !== undefined ? { processHost: deps.processHost } : {}),
					...(deps.detachedProcessGroup !== undefined
						? { detachedProcessGroup: deps.detachedProcessGroup }
						: {}),
					onCleanupIncomplete: (info) => {
						const signal = info.signal ? ` ${info.signal}` : "";
						const pids = info.pids.length > 0 ? ` (pids: ${info.pids.join(", ")})` : "";
						const entry = {
							phase: info.phase,
							...(info.signal ? { signal: info.signal } : {}),
							reason: info.reason,
							pids: [...info.pids],
						};
						const existing = run.cleanupIncomplete ?? [];
						const duplicate = existing.some(
							(item) =>
								item.phase === entry.phase &&
								item.signal === entry.signal &&
								item.reason === entry.reason &&
								item.pids.join(",") === entry.pids.join(","),
						);
						if (!duplicate) {
							run.cleanupIncomplete = [...existing, entry].slice(-8);
							void persist();
						}
						notifyOperationalWarning(
							`Subagent ${info.runId} cleanup incomplete during ${info.phase}${signal}${pids}: ${info.reason}`,
						);
					},
					launchRecord,
					authorizeWorker: (info, ctx) => {
						const injected = deps.authorizeWorker;
						if (injected) return injected(info, ctx);
						return requestWorkerAuthorization(pi, info, ctx);
					},
					syncWorkerPolicy: (info, ctx) => {
						const injected = deps.syncWorkerPolicy;
						if (injected) return injected(info, ctx);
						return requestWorkerPolicySync(pi, info, ctx);
					},
					getCtx: () => sessionContext,
					isShuttingDown: () => shuttingDown,
					uiHooks: coordinatedUiHooks,
					onState: async (state) => {
						if (state.sessionFile && !run.sessionFile) {
							run.sessionFile = state.sessionFile;
							await persist();
						}
					},
					onSnapshot: (snap) => {
						if (snap.usage) run.usage = snap.usage;
						if (snap.activitySummary) run.activitySummary = snap.activitySummary;
						run.activity = {
							phase: snap.phase,
							scope: snap.scope,
							toolName: snap.toolName,
							turns: snap.turns,
							sequence: (run.activity?.sequence ?? 0) + 1,
							updatedAt: Date.now(),
						};
						try {
							observeRunStatus(run, {
								snapshot: "present",
								phase: snap.phase,
								updatedAt: run.activity.updatedAt,
								sequence: run.activity.sequence,
								scope: snap.scope as SubagentActivityScope | undefined,
								toolName: snap.toolName,
							});
						} catch {
							// ignore display status error
						}
						refreshStatusWidget();
					},
					onStreamEvent: (ev) => {
						const subs = streamSubscribers.get(run.id);
						if (subs) {
							for (const cb of [...subs]) cb(ev);
						}
					},
					onSettled: async (payload) => {
						rpcHandles.delete(run.id);
						if (payload.sessionFile && !run.sessionFile) run.sessionFile = payload.sessionFile;
						if (payload.usage) run.usage = payload.usage;
						if (payload.activitySummary) run.activitySummary = payload.activitySummary;
						const parsedReport = parseChildReportText(payload.output);
						const childResult: ChildResult = {
							version: 1,
							status: payload.status,
							output: payload.output,
							...(payload.error ? { error: payload.error } : {}),
							...(payload.stopReason ? { stopReason: payload.stopReason } : {}),
							sessionFile: payload.sessionFile ?? run.sessionFile,
							provider: payload.provider ?? run.provider,
							model: payload.model ?? run.model,
							thinking: run.thinking,
							finishedAt: Date.now(),
							...(parsedReport.ok ? { report: parsedReport.report } : {}),
							...(payload.activitySummary ? { activitySummary: payload.activitySummary } : {}),
							...(payload.failure ? { failure: payload.failure } : {}),
						};
						await finalizeRun(run, childResult);
					},
					onInterrupted: async (info) => {
						if (info.usage) run.usage = info.usage;
						if (info.activitySummary) run.activitySummary = info.activitySummary;
						if (
							run.activity?.phase !== "waiting" ||
							run.activity.toolName !== undefined ||
							run.activity.scope !== undefined
						) {
							const snap = rpcHandles.get(run.id)?.getSnapshot();
							run.activity = {
								phase: "waiting",
								scope: undefined,
								toolName: undefined,
								turns: snap?.turns ?? run.activity?.turns ?? run.usage?.turns ?? 0,
								sequence: (run.activity?.sequence ?? 0) + 1,
								updatedAt: Date.now(),
							};
						}
						// Enter interrupted synchronously before async usage capture so an
						// interrupt confirmation or resume cannot race a late status write.
						run.status = "interrupted";
						run.interruptedAt = Date.now();
						run.interrupts = (run.interrupts ?? 0) + 1;
						run.interruptRequestedAt = undefined;
						statusStates.delete(run.id);
						try {
							await captureRunUsage(run);
						} catch (error) {
							notifyOperationalWarning(
								`Subagent usage capture degraded during interrupt: ${error instanceof Error ? error.message : String(error)}`,
							);
						}
						await persist();
						publishRunSettled(run);
						notifyWaiters(run);
						refreshStatusWidget();
					},
					onUnexpectedExit: async ({ code, signal, stderrTail, usage, activitySummary, failure }) => {
						rpcHandles.delete(run.id);
						if (usage) run.usage = usage;
						if (activitySummary) run.activitySummary = activitySummary;
						const detail = sanitizeRunText(`Subagent RPC process exited before settling (code=${code ?? "null"}, signal=${signal ?? "null"})${stderrTail ? `:\n${stderrTail}` : "."}`);
						await markRunFailed(
							run,
							detail,
							failure ?? {
								phase: "startup",
								exitCode: code,
								signal,
								launchError: code !== 0 || Boolean(signal),
							},
						);
						void drainQueue();
					},
				});

				if (!isTerminal(run.status)) {
					rpcHandles.set(run.id, handle);
					run.status = "running";
					run.startedAt = Date.now();
					await persist();
				} else {
					await handle.cancel().catch(() => undefined);
				}
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				const handle = rpcHandles.get(run.id);
				if (handle) {
					rpcHandles.delete(run.id);
					await handle.cancel().catch(() => undefined);
				}
				const nonRetryable = Boolean(
					error && typeof error === "object" && (error as { workerNonRetryable?: unknown }).workerNonRetryable === true,
				);
				const launchUnavailable =
					Boolean(error && typeof error === "object" && (error as { workerLaunchUnavailable?: unknown }).workerLaunchUnavailable === true);
				await markRunFailed(
					run,
					message,
					nonRetryable
						? { phase: "settled", authorizationDenied: true }
						: {
								phase: "launch",
								...(launchUnavailable ? { launchError: true, spawnError: true } : {}),
							},
				);
			}
	};

	const inFlightDrains = new Set<Promise<void>>();

	const drainQueue = (): Promise<void> => {
		const drain = (async () => {
			while (!shuttingDown && activeCount() < maxConcurrent) {
				const admitted: RunRecord[] = [];
				while (!shuttingDown && activeCount() < maxConcurrent) {
					const next = [...runs.values()].find((run) => run.status === "queued");
					if (!next) break;
					next.status = "running";
					next.startedAt = Date.now();
					launching.add(next.id);
					admitted.push(next);
				}
				if (admitted.length === 0) return;
				await persist();
				await Promise.allSettled(
					admitted.map(async (run) => {
						try {
							if (shuttingDown) {
								await cancelBeforeLaunch(run);
								return;
							}
							await launchRun(run);
						} finally {
							launching.delete(run.id);
						}
					}),
				);
			}
		})().finally(() => {
			inFlightDrains.delete(drain);
		});
		inFlightDrains.add(drain);
		return drain;
	};

	const startRun = async (run: RunRecord): Promise<void> => {
		if (shuttingDown) {
			runs.set(run.id, run);
			await cancelBeforeLaunch(run);
			return;
		}
		runs.set(run.id, run);
		currentSessionRunIds.add(run.id);
		// Announced before the queue admits it: the parent's live set must include a
		// run from the moment the tool returned its id, queued or not.
		publishRunStarted(run);
		await persist();
		await drainQueue();
		// Show the run in the widget now rather than up to 500ms later on the first
		// watcher tick: "I started something" deserves an immediate answer.
		refreshStatusWidget();
	};

	const normalizeDispatchHandoff = (handoff: SubagentDispatchPayload["handoff"]): LaunchMode => {
		if (handoff === undefined || handoff === false) return "standalone";
		if (handoff === true) return "fork";
		if (handoff === "standalone" || handoff === "lineage" || handoff === "fork") return handoff;
		throw new Error(`Invalid subagent handoff mode: ${String(handoff)}`);
	};

	const launchSingleRun = async (
		ctx: ExtensionContext,
		params: {
			task: string;
			cwd?: string;
			provider?: string;
			model?: string;
			thinking?: string;
			handoff?: LaunchMode;
			role?: string;
			tools?: string[];
			skills?: string[];
			capabilities?: string[];
			maxTurns?: number;
			retries?: number;
			source?: string;
		},
	): Promise<RunRecord> => {
		if (!params.task?.trim()) {
			throw new Error("Subagent task must not be empty. Pass `task` for one run or `tasks` for a fan-out.");
		}
		await ensureSessionPaths(ctx);

		const cwd = path.resolve(ctx.cwd, params.cwd?.trim() || ".");
		await validateCwd(cwd);

		const selectedModel = resolveModel(ctx, params.provider, params.model);
		await validateModelSelection(ctx, selectedModel, hasExplicitModelOverride(params.provider, params.model));
		const thinking = params.thinking ?? pi.getThinkingLevel();
		const mode = (params.handoff ?? "standalone") as LaunchMode;
		const role = sanitizeRole(params.role);
		const requestedTools = sanitizeTools(params.tools);
		const selectedMode = workerModeSelection(role, await refreshParentExecutionMode(ctx));
		const executionMode = selectedMode.mode;
		const executionModeSource = selectedMode.modeSource;
		const skillSelection = resolveWorkerSkills(role, params.skills, cwd, {
			registry: deps.skillRegistry,
			mode: executionMode,
		});
		const skills = skillSelection.paths;
		const eligibleSkills = skillSelection.eligibleSkillIds;
		const capabilities = sanitizeCapabilities(params.capabilities);
		const maxTurns = resolveMaxTurns(params.maxTurns, role);
		const retryLimit =
			params.retries !== undefined
				? params.retries
				: deps.workerRecoveryRetryLimit ?? readNonNegativeIntEnv("PI_SUBAGENT_RECOVERY_RETRIES", 0);
		if (!Number.isInteger(retryLimit) || retryLimit < 0) {
			throw new Error("Subagent recovery retries must be a non-negative whole number.");
		}
		const id = randomUUID();
		const runDir = path.join(persistence.sessionRunsDir, id);
		const resultPath = path.join(runDir, "result.json");
		const tmuxSession = tmuxSessionName(id);
		const trusted = isSameOrDescendant(path.resolve(ctx.cwd), cwd) && ctx.isProjectTrusted();
		const activeTools = getActiveToolsForWorkerBrief();
		const tools = capWorkerToolsForRole(
			resolveWorkerTools(requestedTools, { activeTools, cwd, trusted }),
			role,
		);
		const run: RunRecord = {
			id,
			task: sanitizeRunText(params.task),
			cwd,
			provider: selectedModel.provider,
			model: selectedModel.model,
			thinking,
			tmuxSession,
			tmuxTarget: `${tmuxSession}:0.0`,
			attachCommand: "",
			runDir,
			resultPath,
			trusted,
			status: "queued",
			deliveryState: "unconsumed",
			createdAt: Date.now(),
			mode,
			attempt: 1,
			...(role ? { role } : {}),
			tools,
			...(skills ? { skills } : {}),
			eligibleSkills,
			executionMode,
			executionModeSource,
			...(capabilities ? { capabilities } : {}),
			maxTurns,
			recovery: {
				operationId: id,
				taskId: id,
				attempt: 1,
				retryLimit,
			},
			...(params.source?.trim() ? { source: params.source.trim() } : {}),
		};
		updateAttachCommand(run);

		await mkdir(runDir, { recursive: true, mode: 0o700 });
		await mkdir(path.join(runDir, "session"), { recursive: true, mode: 0o700 });

		// Snapshot the handoff now, while the parent's branch is the one the
		// user just asked about, rather than at launch once the run is dequeued.
		if (usesSessionFile(mode)) {
			await requireInheritanceJustification(run, ctx);
			run.workerBrief = buildRunWorkerBrief(
				run,
				ctx,
				activeTools,
				deps.capabilityRegistry,
				preparedWorkerLaunchDecisions,
			);
			await prepareHandoffSession(run, ctx);
		}
		await writeRunWorkerBrief(
			run,
			ctx,
			activeTools,
			deps.capabilityRegistry,
			preparedWorkerLaunchDecisions,
		);

		await startRun(run);
		return run;
	};

	// --- Dependency plans -----------------------------------------------------
	//
	// A plan's steps are launched through the SAME `startRun`/`drainQueue` path as
	// a standalone run, so fan-out children share the one concurrency budget
	// instead of opening a second queue. The plan record is advanced from the
	// settle path (see `advancePlanForRun`), never from a scheduler of its own.

	/** Collect the latest RunRecord for each step in a plan (for TUI card details). */
	const collectPlanRuns = (plan: PlanRecord): RunRecord[] => {
		const collected: RunRecord[] = [];
		const seen = new Set<string>();
		for (const step of plan.steps) {
			for (const runId of step.runIds) {
				if (seen.has(runId)) continue;
				const stepRun = runs.get(runId);
				if (stepRun) {
					seen.add(runId);
					collected.push(stepRun);
				}
			}
		}
		// Reconciliation can adopt a run before the plan index records its id.
		for (const run of [...runs.values()].sort((a, b) => a.createdAt - b.createdAt)) {
			if (run.planId !== plan.id || seen.has(run.id)) continue;
			seen.add(run.id);
			collected.push(run);
		}
		syncPlanUsage(plan, collected.map((run) => ({
			runId: run.id,
			stepId: run.stepId,
			sessionFile: run.sessionFile,
			usage: run.usage,
		})));
		return collected;
	};

	/** Refresh a plan's derived usage from its runs before rendering a read-only view. */
	const syncPlanUsageFromRuns = (plan: PlanRecord): void => {
		syncPlanUsage(plan, [...runs.values()]
			.filter((run) => run.planId === plan.id)
			.map((run) => ({ runId: run.id, stepId: run.stepId, sessionFile: run.sessionFile, usage: run.usage })));
	};

	/**
	 * Resolve the effective scope a plan retry must preserve from its latest prior
	 * attempt owned by this plan/step. The recorded run and step scopes are
	 * authoritative; the standalone recovery validation/intersection is reused so
	 * a stale or cross-worker brief can only narrow that scope, never widen it.
	 * Explicit empty and absent recorded scope stay closed. Only a missing prior
	 * run record (a launch that failed before registration) falls back to the
	 * original step selection.
	 */
	const resolvePlanRetryScope = (
		plan: PlanRecord,
		step: PlanStepState,
	): { tools: string[] | undefined; capabilities: string[] | undefined } => {
		const parentSessionId = sessionContext?.sessionManager.getSessionId() ?? persistence.sessionId;
		for (let index = step.runIds.length - 1; index >= 0; index--) {
			const runId = step.runIds[index];
			const priorRun = runId ? runs.get(runId) : undefined;
			if (
				!priorRun ||
				priorRun.id !== runId ||
				priorRun.planId !== plan.id ||
				priorRun.stepId !== step.id
			) {
				continue;
			}
			const profile = resolveRecordedWorkerProfile(priorRun, parentSessionId);
			const recordedTools = resolveRecordedRunTools(priorRun, profile.trustedBrief);
			const recordedCapabilities = resolveRecordedRunCapabilities(priorRun, profile.trustedBrief);
			// A retry can never exceed the scope recorded on the plan step, even
			// when the prior run or its brief is stale or widened.
			const stepTools =
				step.tools !== undefined
					? new Set(
							capWorkerToolsForRole(
								resolveWorkerTools(step.tools, {
									activeTools: [],
									cwd: step.cwd,
									trusted: step.trusted,
								}),
								step.role,
							),
						)
					: undefined;
			const stepCapabilities =
				step.capabilities !== undefined
					? new Set(sanitizeCapabilities(step.capabilities) ?? [])
					: undefined;
			return {
				tools: stepTools
					? recordedTools.filter((tool) => stepTools.has(tool))
					: recordedTools,
				capabilities: stepCapabilities
					? recordedCapabilities.filter((capability) => stepCapabilities.has(capability))
					: recordedCapabilities,
			};
		}
		return {
			tools: step.tools !== undefined ? [...step.tools] : undefined,
			capabilities: step.capabilities !== undefined ? [...step.capabilities] : undefined,
		};
	};

	/** Build the run record for one attempt of a plan step. No I/O, no launch. */
	const buildPlanRun = (plan: PlanRecord, step: PlanStepState): RunRecord => {
		const id = randomUUID();
		const runDir = path.join(persistence.sessionRunsDir, id);
		const tmuxSession = tmuxSessionName(id);
		const retryScope = resolvePlanRetryScope(plan, step);
		const run: RunRecord = {
			id,
			task: step.task,
			cwd: step.cwd,
			provider: step.provider,
			model: step.model,
			thinking: step.thinking,
			tmuxSession,
			tmuxTarget: `${tmuxSession}:0.0`,
			attachCommand: "",
			runDir,
			resultPath: path.join(runDir, "result.json"),
			trusted: step.trusted,
			status: "queued",
			deliveryState: "unconsumed",
			createdAt: Date.now(),
			mode: step.handoff as LaunchMode,
			attempt: step.attempts + 1,
			planId: plan.id,
			stepId: step.id,
			...(step.role ? { role: step.role } : {}),
			...(retryScope.tools !== undefined ? { tools: retryScope.tools } : {}),
			...(step.skills && step.skills.length > 0 ? { skills: [...step.skills] } : {}),
			eligibleSkills: [...(step.eligibleSkills ?? [])],
			executionMode: step.executionMode,
			executionModeSource:
				step.executionModeSource === "explicit" ||
				step.executionModeSource === "inferred" ||
				step.executionModeSource === "none"
					? step.executionModeSource
					: workerDefaultModeSource(step.role, step.executionMode),
			...(retryScope.capabilities !== undefined
				? { capabilities: retryScope.capabilities as Capability[] }
				: {}),
			...(step.maxTurns !== undefined ? { maxTurns: step.maxTurns } : {}),
			recovery: {
				operationId: step.id,
				taskId: step.id,
				attempt: step.attempts + 1,
				retryLimit: step.retries,
				...(step.recovery?.classification ? { classification: step.recovery.classification } : {}),
				...(step.recovery?.takeover ? { takeover: step.recovery.takeover } : {}),
			},
		};
		updateAttachCommand(run);
		return run;
	};

	/**
	 * Prepare and start one attempt of a plan step.
	 *
	 * The attempt is counted (`markStepLaunched`) BEFORE any filesystem work, so a
	 * launch that throws still consumes retry budget and cannot loop forever. The
	 * handoff snapshot for a retry is taken when that retry launches, because each
	 * attempt owns a fresh run dir and its seeded session file lives inside it.
	 */
	const checkRoleEnabled = (
		role: string | undefined,
		cwd?: string,
		options?: { ignoreDirectBypass?: boolean },
	): RoleEnabledCheckResult | undefined => {
		if (typeof role !== "string" || !role.trim()) return undefined;
		const payload: RoleEnabledCheckPayload = {
			role,
			...(cwd ? { cwd } : {}),
			...(options?.ignoreDirectBypass !== undefined ? { ignoreDirectBypass: options.ignoreDirectBypass } : {}),
		};
		publishOrchestrationEvent(pi, ORCHESTRATION_EVENTS.checkRoleEnabled, payload);
		return payload.result;
	};

	const launchPlanStep = async (plan: PlanRecord, step: PlanStepState): Promise<void> => {
		if (plan.status !== "running" || step.status !== "pending") return;
		if (step.role) {
			const roleCheck = checkRoleEnabled(step.role, step.cwd);
			if (roleCheck) {
				if (!roleCheck.allowed) {
					const reason = roleCheck.reason ?? `Subagent role "${step.role}" is disabled.`;
					await applyPlanAdvance(plan, rejectPendingPlanStep(plan, step.id, reason));
					return;
				}
				if (roleCheck.reason) {
					sessionContext?.ui?.notify?.(roleCheck.reason, "warning");
				}
			}
		}
		const run = buildPlanRun(plan, step);
		if (planWaiters.has(plan.id)) claimRunForWait(run);
		if (!markStepLaunched(plan, step.id, run.id)) return;
		try {
			await mkdir(run.runDir, { recursive: true, mode: 0o700 });
			await mkdir(path.join(run.runDir, "session"), { recursive: true, mode: 0o700 });
			if (!sessionContext) throw new Error("No parent session context is available for a worker brief.");
			const activeTools = getActiveToolsForWorkerBrief();
			if (usesSessionFile(run.mode ?? "standalone")) {
				await requireInheritanceJustification(run, sessionContext);
				run.workerBrief = buildRunWorkerBrief(
					run,
					sessionContext,
					activeTools,
					deps.capabilityRegistry,
					preparedWorkerLaunchDecisions,
				);
				// `sessionContext` is the CURRENT session's ctx, refreshed by every
				// `ensureSessionPaths` call. A plan resumed after a reload must hand off
				// from the branch the loading session is on, never from whatever context
				// created the plan — that context is stale, and forking it would seed the
				// child with a conversation the user has already left.
				await prepareHandoffSession(run, sessionContext);
			}
			await writeRunWorkerBrief(
				run,
				sessionContext,
				activeTools,
				deps.capabilityRegistry,
				preparedWorkerLaunchDecisions,
			);
			// A sibling failure under `failurePolicy: "stop"`, `subagent_cancel`, or
			// `session_shutdown` may have ended the plan or step while async setup
			// (`mkdir` / `writeFile` / `prepareHandoffSession`) was in flight. Re-check
			// before `startRun(run)` so we never spawn an orphan tmux session.
			if (shuttingDown || plan.status !== "running" || step.status !== "running") {
				if (step.status === "running") {
					step.status = "cancelled";
					step.finishedAt = Date.now();
					step.error ??=
						plan.status === "failed"
							? "Abandoned: the plan stopped after another step failed."
							: shuttingDown
								? "Cancelled: session shut down before the step launched."
								: "Cancelled: the plan was cancelled before the step launched.";
				}
				run.status = "cancelled";
				run.finishedAt = Date.now();
				run.error = run.error ?? step.error ?? plan.reason ?? "Cancelled before launch.";
				runs.set(run.id, run);
				publishRunSettled(run);
				notifyWaiters(run);
				if (!shuttingDown && plan.status === "running") {
					await applyPlanAdvance(plan, resolvePlan(plan));
				} else {
					publishPlanSettled(plan);
					notifyPlanWaiters(plan);
					await persist();
					refreshStatusWidget();
				}
				return;
			}
			await startRun(run);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			const nonRetryable = Boolean(
				error && typeof error === "object" && (error as { workerNonRetryable?: unknown }).workerNonRetryable === true,
			);
			const launchUnavailable =
				Boolean(error && typeof error === "object" && (error as { workerLaunchUnavailable?: unknown }).workerLaunchUnavailable === true);
			const failureMessage = nonRetryable ? message : `Failed to launch step ${step.id}: ${message}`;
			const classification = classifyWorkerFailure({
				status: "failed",
				error: failureMessage,
				failure: nonRetryable
					? { phase: "settled", authorizationDenied: true }
					: {
							phase: "launch",
							...(launchUnavailable ? { launchError: true, spawnError: true } : {}),
						},
			});
			await persist();
			await applyPlanAdvance(
				plan,
				failPlanStep(
					plan,
					step.id,
					failureMessage,
					Date.now(),
					classification,
				),
			);
		}
	};

	/** Abandon a step's run while it is still only queued: it never started. */
	const abandonQueuedStep = async (step: PlanStepState, reason: string): Promise<void> => {
		const runId = step.runIds.at(-1);
		const run = runId ? runs.get(runId) : undefined;
		// A step whose child is already alive is left to record its own outcome: the
		// failure policy only prevents further STARTS, and cancelling a live child is
		// `subagent_cancel`'s job (which also settles the plan step).
		// `launching` covers the admitted-but-not-submitted window: the queue flipped
		// the run to `running` before its child command went out, and `launchRun`
		// re-checks this cancellation before submitting.
		if (!run || (run.status !== "queued" && !launching.has(run.id))) return;
		step.status = "cancelled";
		step.finishedAt = Date.now();
		run.status = "cancelled";
		run.finishedAt = Date.now();
		run.error = run.error ?? reason;
		// A queued run is live to a parked parent too: abandoning it is terminal.
		publishRunSettled(run);
		notifyWaiters(run);
	};

	/**
	 * Apply a plan reduction: abandon what the policy cancelled, then start what
	 * is ready. Idempotent because the reduction itself is (see plan.ts).
	 */
	const applyPlanAdvance = async (
		plan: PlanRecord,
		advance: ReturnType<typeof settlePlanStep>,
	): Promise<void> => {
		// Whatever this reduction did, a plan that is no longer running releases the
		// callers waiting on `subagent_wait({ plan })`. Done before the early return
		// so a reduction that only recorded a late step outcome still releases them.
		notifyPlanWaiters(plan);
		if (!advance.changed) return;

		if (advance.stop) {
			// `stop` means no further step STARTS. Queued runs belong to steps that
			// were admitted but never got a child, so they are abandoned here; live
			// children keep running and record their own outcome — cancelling a live
			// child is `subagent_cancel`'s job, not a failure policy's.
			for (const stepId of queuedStopCandidates(plan)) {
				const step = plan.steps.find((candidate) => candidate.id === stepId);
				if (step) await abandonQueuedStep(step, "Abandoned: the plan stopped after another step failed.");
			}
		}
		for (const stepId of advance.cancelled) {
			const step = plan.steps.find((candidate) => candidate.id === stepId);
			if (!step) continue;
			if (step.runIds.length > 0) await abandonQueuedStep(step, "Abandoned: a dependency failed.");
		}

		await persist();
		publishPlanSettled(plan);

		for (const stepId of advance.launch) {
			if (plan.status !== "running") break;
			const step = plan.steps.find((candidate) => candidate.id === stepId);
			// Re-checked here, synchronously with `launchPlanStep`'s own guard: a
			// second advance (a settlement landing right after `session_start`, or a
			// reconciliation) may have launched this step already, and `pending` is
			// the only truthful state to launch from.
			if (!step || step.status !== "pending") continue;
			if (step.attempts > 0) {
				notifyOperationalWarning(
					`Plan step "${step.id}" retry ${step.attempts + 1}/${step.retries + 1} scheduled after a retryable failure; original scope preserved.`,
				);
			}
			await launchPlanStep(plan, step);
		}
		for (const candidate of advance.takeover ?? []) {
			const step = plan.steps.find((candidateStep) => candidateStep.id === candidate.stepId);
			if (!step) continue;
			const runId = candidate.runId ?? step.runIds.at(-1);
			const run = runId ? runs.get(runId) : undefined;
			if (!run) continue;
			await offerParentTakeover({
				run,
				plan,
				step,
				classification: candidate.classification,
				operationId: runOperationId(run),
				attempts: step.attempts,
				maxAttempts: step.retries + 1,
			});
		}
		notifyPlanWaiters(plan);
		refreshStatusWidget();
	};

	/**
	 * The settle path's plan hook: called once per settled run, right where the
	 * run's own finalisation has already been persisted and announced.
	 *
	 * Two outcomes reach the plan from here. `completed` / `failed` go through
	 * `settlePlanStep`. `cancelled` goes through `cancelPlanStep`, because a cancel
	 * produces no result file and never reaches the finaliser: without this the
	 * step would stay `running` with nothing left able to settle it.
	 */
	const advancePlanForRun = async (
		run: RunRecord,
		failure?: WorkerFailureClassification,
	): Promise<ReturnType<typeof settlePlanStep> | undefined> => {
		if (!run.planId || !run.stepId) return undefined;
		const plan = plans.get(run.planId);
		if (!plan) return undefined;
		const advance =
			run.status === "cancelled"
				? cancelPlanStep(plan, run.stepId, `Cancelled: step "${run.stepId}" was cancelled.`)
				: run.status === "completed" || run.status === "failed"
					? settlePlanStep(plan, {
							stepId: run.stepId,
							runId: run.id,
							outcome: run.status,
							error: run.error,
							...(failure ? { failure } : {}),
						})
					: undefined;
		if (!advance) return undefined;
		await applyPlanAdvance(plan, advance);
		return advance;
	};

	/**
	 * Take a run out of service: kill its child, mark it cancelled and read the
	 * usage it already burned.
	 *
	 * Shared by `subagent_cancel` and the plan-level cascade so both cancel the
	 * same way. The caller persists and wakes waiters, because a plan cancel does
	 * both once for several runs.
	 *
	 * Returns false for a run that is already settled and owns no child, so an
	 * idempotent cascade cannot report work it did not do.
	 */
	const cancelRunRecord = async (run: RunRecord, reason?: string): Promise<boolean> => {
		if (isTerminal(run.status) && !holdsChild(run.status)) return false;
		run.interruptRequestedAt = undefined;
		const rpcHandle = rpcHandles.get(run.id);
		if (rpcHandle) {
			rpcHandles.delete(run.id);
			await rpcHandle.cancel().catch(() => undefined);
		}
		run.status = "cancelled";
		run.finishedAt = Date.now();
		if (reason) run.error ??= reason;
		// A cancelled run is very often one that had already spent real tokens;
		// read them before the terminal status is persisted, not never. The session
		// file survives the tmux kill, so this is still readable.
		await captureRunUsage(run);
		// Cancellation is terminal for a parked parent, not only for status/wait.
		publishRunSettled(run);
		return true;
	};

	/**
	 * One-shot, load-time reconciliation of every persisted plan (R23).
	 *
	 * The rules live in `plan.ts` (`reconcilePlan`) because they are pure. What
	 * matters here is WHERE the run view comes from: `runs` as loaded, which is
	 * the whole truth about what a child is doing — and the reason the plan index
	 * can be behind it. A test that seeded a plan index by hand (or a crash
	 * between the two renames) lands here.
	 *
	 * Runs are matched by `planId` + `stepId` rather than by the step's recorded
	 * `runIds`, so a run the plan index never wrote is still found. An `interrupted`
	 * run is matched too and counts as live: its child still exists.
	 *
	 * Idempotent against the settle path. Every reduction goes through the same
	 * guarded plan functions, and a step is launched only while it is `pending`, so
	 * a settlement landing right after `session_start` cannot double-launch one.
	 * The persistence coordinator sequences this once per loaded session; the
	 * settle path stays the advance source and no timer is created here.
	 */
	const reconcileLoadedPlans = async (): Promise<void> => {
		for (const plan of [...plans.values()]) {
			const runsByStep: Record<string, PlanStepRun[]> = {};
			for (const run of runs.values()) {
				if (run.planId !== plan.id || !run.stepId) continue;
				(runsByStep[run.stepId] ??= []).push({
					runId: run.id,
					status: run.status,
					error: run.error,
					createdAt: run.createdAt,
					...(run.recovery?.classification ? { failure: run.recovery.classification } : {}),
				});
			}
			const { advance, recovered } = reconcilePlan(plan, runsByStep);
			if (recovered.length > 0) {
				console.error(`[subagent] plan ${plan.id} reconciled after reload: ${recovered.join("; ")}`);
			}
			await applyPlanAdvance(plan, advance);
		}
	};

	const ensureSessionPaths = async (ctx: ExtensionContext): Promise<void> => {
		sessionContext = ctx;
		if (persistence.hasSession) return;
		await persistence.openSession(ctx.sessionManager.getSessionId());
		await persistence.reload({
			restorePlan: (plan) => {
				plans.set(plan.id, plan);
			},
			restoreRun: (run) => {
				let mutated = false;
				if (run.deliveryState === "wait_claimed") {
					run.deliveryState = "unconsumed";
				}
				if (run.rpcTerminatedOnShutdown) {
					delete run.rpcTerminatedOnShutdown;
					if (run.status === "running") {
						run.status = "failed";
						run.error ??= "Parent session ended while child was running.";
						run.finishedAt ??= Date.now();
						mutated = true;
					} else if (run.status === "interrupted") {
						run.status = "cancelled";
						run.finishedAt ??= Date.now();
						mutated = true;
					}
				}
				updateAttachCommand(run);
				runs.set(run.id, run);
				return mutated;
			},
			reconcile: reconcileLoadedPlans,
		});
		// Only now may queued runs be admitted: a queued plan step whose failure is
		// still only in `runs.json` must be abandoned by the policy first.
		await drainQueue();
		// The reload rebuild: whatever is still queued, running or interrupted after
		// reconciliation and the drain is the live set a parent needs before its
		// first settlement in this session.
		publishRunsSnapshot();
		void persistence.gcRunDirectories(gcDays);
	};

	// Registered before the first await: `ensureSessionPaths` does filesystem I/O
	// and can reject, and the tools must not disappear with it.
	pi.on("before_agent_start", (_event, ctx) => {
		sessionContext = ctx;
		registerManagementTools();
	});

	pi.on("agent_start", () => {
		agentBusy = true;
	});

	pi.on("agent_end", async () => {
		agentBusy = false;
		if (shuttingDown || pendingNotificationIds.size === 0) return;
		const ids = [...pendingNotificationIds];
		for (const id of ids) {
			if (shuttingDown || agentBusy) break;
			pendingNotificationIds.delete(id);
			const run = runs.get(id);
			if (!run || (run.deliveryState ?? "unconsumed") !== "unconsumed") continue;
			await notifyCompletion(run);
		}
	});

	pi.on("agent_settled", (event) => {
		if ((event as { aborted?: boolean }).aborted === true) {
			failPendingParentTakeoverDeliveries(
				"Parent takeover was not delivered because the active parent run was aborted before a distinct scoped run could start.",
			);
			return;
		}
		flushPendingParentTakeoverDeliveries();
	});

	pi.on("session_switch", () => {
		agentBusy = false;
		pendingNotificationIds.clear();
		failPendingParentTakeoverDeliveries(
			"Parent takeover was not delivered because the parent session switched before a distinct scoped run could start.",
		);
	});

	subscribeOrchestrationEvent(pi, ORCHESTRATION_EVENTS.subagentDispatch, (payload) => {
		if (!payload || typeof payload !== "object") return;
		try {
			payload.onAccepted?.();
		} catch {
			// Ignore callback errors from external dispatch callers.
		}

		const report = (result: Parameters<NonNullable<SubagentDispatchPayload["onDispatched"]>>[0]) => {
			try {
				payload.onDispatched?.(result);
			} catch {
				// Ignore callback errors from external dispatch callers.
			}
		};

		if (shuttingDown) {
			report({ ok: false, error: "Subagent runtime is shutting down." });
			return;
		}
		const ctx = sessionContext;
		if (!ctx) {
			report({ ok: false, error: "Subagent runtime is not initialized (no active session context)." });
			return;
		}
		const roleCheck = checkRoleEnabled(payload.role, payload.cwd ?? ctx.cwd, { ignoreDirectBypass: true });
		if (roleCheck) {
			if (!roleCheck.allowed) {
				report({
					ok: false,
					error: roleCheck.reason ?? `Subagent role "${payload.role}" is disabled.`,
				});
				return;
			}
			if (roleCheck.reason) {
				ctx.ui?.notify?.(roleCheck.reason, "warning");
			}
		}

		void (async () => {
			try {
				const mode = normalizeDispatchHandoff(payload.handoff);
				const run = await launchSingleRun(ctx, {
					task: payload.task,
					cwd: payload.cwd,
					provider: payload.provider,
					model: payload.model,
					thinking: payload.thinking,
					handoff: mode,
					role: payload.role,
					tools: payload.tools,
					source: payload.source,
				});
				if (run.status === "failed") {
					report({
						ok: false,
						runId: run.id,
						provider: run.provider,
						model: run.model,
						thinking: run.thinking,
						error: run.error ?? "Subagent run failed during launch.",
					});
					return;
				}
				report({
					ok: true,
					runId: run.id,
					provider: run.provider,
					model: run.model,
					thinking: run.thinking,
				});
			} catch (error) {
				report({
					ok: false,
					error: error instanceof Error ? error.message : String(error),
				});
			}
		})();
	});

	pi.on("session_start", async (_event, ctx) => {
		operationalWarningKeys.clear();
		registerManagementTools();
		await ensureSessionPaths(ctx);
		// Remember where the widget would live, but do not install it yet: pi
		// re-arms this extension on reload, and an idle session must not leave an
		// empty strip above the editor. The first live run installs it.
		if (ctx.mode === "tui") statusUi = ctx;
		refreshStatusWidget();
	});

	pi.on("session_shutdown", async () => {
		shuttingDown = true;
		agentBusy = false;
		pendingNotificationIds.clear();
		failPendingParentTakeoverDeliveries(
			"Parent takeover was not delivered because the parent session shut down before a distinct scoped run could start.",
		);
		// First, before any kill-on-shutdown flip: every pending wait is ending,
		// and none of them settled, whatever the run status becomes below.
		for (const end of [...endWaiters]) end();
		// The widget and its ticker are parent-session furniture: both must go when
		// the session does, or the ticker keeps the event loop alive (local patch 10).
		stopWidgetTimer();
		clearWidget();
		if (activeInspector) {
			activeInspector.close();
			activeInspector = null;
		}
		suspendedInspector = null;
		statusStates.clear();
		currentSessionRunIds.clear();
		// Per-session scratch: a reload builds a fresh closure, so this is belt and
		// braces, but it keeps the one piece of in-flight resume state from outliving
		// the session if the closure is ever reused.
		reservedResumes.clear();
		statusUi = undefined;
		// Wait for any in-flight queue drain / launchRun to observe `shuttingDown`
		// and release its `launching` entries before we cancel remaining queued runs
		// and persist final state.
		while (inFlightDrains.size > 0) {
			await Promise.allSettled([...inFlightDrains]);
		}
		for (const run of runs.values()) {
			if (run.status === "queued" || launching.has(run.id)) {
				await cancelBeforeLaunch(run);
			} else if (killOnShutdown && holdsChild(run.status)) {
				run.status = "cancelled";
				run.finishedAt = Date.now();
				await captureRunUsage(run);
				publishRunSettled(run);
				notifyWaiters(run);
			}
		}
		for (const [id, handle] of [...rpcHandles.entries()]) {
			rpcHandles.delete(id);
			const run = runs.get(id);
			if (run && holdsChild(run.status)) {
				run.rpcTerminatedOnShutdown = true;
			}
			await handle.cancel().catch(() => undefined);
		}
		await persist();
	});

	pi.registerMessageRenderer(RESULT_MESSAGE_TYPE, (message, _options, theme) => {
		const details = message.details as { status?: string } | undefined;
		const icon =
			details?.status === "completed" ? theme.fg("success", "✓") : details?.status === "failed" ? theme.fg("error", "✗") : theme.fg("warning", "●");
		return new Text(`${icon} ${String(message.content)}`, 0, 0);
	});

	pi.registerEntryRenderer?.(REVIEW_RESULT_ENTRY_TYPE, (entry, _options, theme) => {
		const data = entry.data as { status?: string; content?: string } | undefined;
		const icon =
			data?.status === "completed" ? theme.fg("success", "✓") : data?.status === "failed" ? theme.fg("error", "✗") : theme.fg("warning", "●");
		return new Text(`${icon} ${String(data?.content ?? "")}`, 0, 0);
	});

	deps.onTestHooks?.({
		finalizeRun,
		notifyCompletion,
		runs,
		plans,
		ensureSessionPaths,
	});

	/**
	 * Per-step shape shared by the fan-out surface.
	 *
	 * `tasks` is the ONE plan shape: an item with no `dependsOn` is a fan-out
	 * step with no edges, so a plain fan-out and a dependency graph take the same
	 * validation path and produce the same plan record. The top-level `task`
	 * parameter is retained as sugar for a one-step plan because it is the
	 * standalone contract existing callers already use; the two are mutually
	 * exclusive.
	 */
	const stepParameters = Type.Object({
		id: Type.Optional(Type.String()),
		task: Type.String(),
		cwd: Type.Optional(Type.String()),
		provider: Type.Optional(Type.String()),
		model: Type.Optional(Type.String()),
		thinking: Type.Optional(StringEnum(THINKING_LEVELS)),
		handoff: Type.Optional(StringEnum(HANDOFF_MODES)),
		role: Type.Optional(Type.String()),
		tools: Type.Optional(Type.Array(Type.String())),
		skills: Type.Optional(Type.Array(Type.String())),
		capabilities: Type.Optional(Type.Array(StringEnum(ALL_CAPABILITIES))),
		maxTurns: Type.Optional(Type.Integer({ minimum: 1 })),
		dependsOn: Type.Optional(Type.Array(Type.String())),
		retries: Type.Optional(Type.Integer({ minimum: 0 })),
	});

	pi.registerTool({
		name: "subagent",
		label: "Subagent",
		description: SUBAGENT_DESCRIPTION,
		promptSnippet: "Start delegated, non-blocking, RPC-supervised Pi subagents (one or a dependency plan)",
		promptGuidelines: [
			"Wait once via subagent_wait({ id | ids | plan }); interrupt keeps slot, cancel stops.",
		],
		parameters: Type.Object({
			// The standalone contract. Kept optional because a fan-out request
			// supplies `tasks` instead; exactly one of the two is accepted.
			task: Type.Optional(Type.String()),
			cwd: Type.Optional(Type.String()),
			provider: Type.Optional(Type.String()),
			model: Type.Optional(Type.String()),
			thinking: Type.Optional(StringEnum(THINKING_LEVELS)),
			handoff: Type.Optional(StringEnum(HANDOFF_MODES)),
			role: Type.Optional(Type.String()),
			tools: Type.Optional(Type.Array(Type.String())),
			skills: Type.Optional(Type.Array(Type.String())),
			capabilities: Type.Optional(Type.Array(StringEnum(ALL_CAPABILITIES))),
			maxTurns: Type.Optional(Type.Integer({ minimum: 1 })),
			retries: Type.Optional(Type.Integer({ minimum: 0 })),
			tasks: Type.Optional(Type.Array(stepParameters)),
			failurePolicy: Type.Optional(StringEnum(["stop", "continue"] as const)),
			retryLimit: Type.Optional(Type.Integer({ minimum: 0 })),
		}),

		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			if (signal?.aborted) throw new Error("Subagent aborted.");
			await ensureSessionPaths(ctx);

			if (params.tasks !== undefined) {
				if (params.task !== undefined) throw new Error("Pass either `task` (one run) or `tasks` (a fan-out/plan), not both.");

				// Everything is resolved and validated BEFORE the plan is recorded or
				// any run exists: a rejected cwd, model or dependency graph must leave
				// nothing launched and nothing half-written.
				const specs: PlanStepSpec[] = [];
				const parentMode = await refreshParentExecutionMode(ctx);
				for (const item of params.tasks) {
					const cwd = path.resolve(ctx.cwd, item.cwd?.trim() || ".");
					await validateCwd(cwd);
					const selectedModel = resolveModel(ctx, item.provider, item.model);
					await validateModelSelection(ctx, selectedModel, hasExplicitModelOverride(item.provider, item.model));
					const role = sanitizeRole(item.role);
					const requestedTools = sanitizeTools(item.tools);
					const selectedMode = workerModeSelection(role, parentMode);
					const executionMode = selectedMode.mode;
					const skillSelection = resolveWorkerSkills(role, item.skills, cwd, {
						registry: deps.skillRegistry,
						mode: executionMode,
					});
					const skills = skillSelection.paths;
					const eligibleSkills = skillSelection.eligibleSkillIds;
					const capabilities = sanitizeCapabilities(item.capabilities);
					const maxTurns = resolveMaxTurns(item.maxTurns, role);
					const trusted = isSameOrDescendant(path.resolve(ctx.cwd), cwd) && ctx.isProjectTrusted();
					const activeTools = getActiveToolsForWorkerBrief();
					const tools = capWorkerToolsForRole(
						resolveWorkerTools(requestedTools, { activeTools, cwd, trusted }),
						role,
					);
					specs.push({
						id: item.id,
						task: item.task,
						cwd,
						provider: selectedModel.provider,
						model: selectedModel.model,
						thinking: item.thinking ?? pi.getThinkingLevel(),
						handoff: item.handoff ?? "standalone",
						trusted,
						...(role ? { role } : {}),
						tools,
						...(skills ? { skills } : {}),
						eligibleSkills,
						executionMode,
						executionModeSource: selectedMode.modeSource,
						...(capabilities ? { capabilities } : {}),
						maxTurns,
						dependsOn: item.dependsOn,
						retries: item.retries,
					});
				}

				const built = buildPlan(randomUUID(), specs, {
					policy: params.failurePolicy as FailurePolicy | undefined,
					retryLimit: params.retryLimit,
				});
				if (!built.ok) throw new Error(`Plan rejected: ${built.error}`);
				const plan = built.plan;
				plans.set(plan.id, plan);
				await persist();

				for (const stepId of readyStepIds(plan)) {
					if (shuttingDown || plan.status !== "running") break;
					const step = plan.steps.find((candidate) => candidate.id === stepId);
					if (step) await launchPlanStep(plan, step);
				}
				await persist();

				const lines = [
					`Plan ${plan.id} started: ${plan.steps.length} step(s), policy ${plan.policy}` +
						`${plan.steps.some((step) => step.retries > 0) ? `, retry cap ${Math.max(...plan.steps.map((step) => step.retries))}` : ""}.`,
				];
				for (const [index, step] of plan.steps.entries()) {
					const runId = step.runIds.at(-1);
					const state =
						step.status === "pending"
							? `pending (waits for ${step.dependsOn.join(", ")})`
							: `${step.status}${step.attempts > 1 ? ` attempt ${step.attempts}/${step.retries + 1}` : ""}`;
					lines.push(`  ${index + 1}. ${step.id}  ${runId ?? "—"}  ${state}`);
				}
				const ordered = plan.steps
					.map((step) => step.runIds.at(-1))
					.filter((id): id is string => Boolean(id))
					.map((id) => runs.get(id))
					.filter((run): run is RunRecord => Boolean(run));
				// The plan id, not the first wave's run ids: a dependency plan's later
				// steps have no run yet, so no list of ids can cover the whole thing
				// (finding 3 from ticket 05).
				lines.push(
					`Wait: call subagent_wait({ plan: "${plan.id}" }) once — it returns when every step is over, with each step's status and run id.`,
				);
				lines.push(`Inspect or cancel the whole plan with subagent_status({ id }) and subagent_cancel({ id }) on the plan id.`);
				return { content: [{ type: "text", text: lines.join("\n") }], details: { plan, runs: ordered } };
			}

			const run = await launchSingleRun(ctx, {
				task: params.task ?? "",
				cwd: params.cwd,
				provider: params.provider,
				model: params.model,
				thinking: params.thinking,
				handoff: (params.handoff ?? "standalone") as LaunchMode,
				role: params.role,
				tools: params.tools,
				skills: params.skills,
				capabilities: params.capabilities,
				maxTurns: params.maxTurns,
				retries: params.retries,
			});
			const id = run.id;

			const queued = run.status === "queued";
			const text = [
				queued
					? `Subagent ${id} queued (${activeCount()}/${maxConcurrent} active; an interrupted run counts as active until it is cancelled).`
					: `Subagent ${id} started.`,
				`Model: ${run.provider}/${run.model} (${run.thinking})`,
				`Attach: ${run.attachCommand}`,
				`Wait: call subagent_wait({ id: "${id}" }) once to collect the result`,
			].join("\n");
			return { content: [{ type: "text", text }], details: run };
		},

		/**
		 * Add the "the other subagent tools are hidden" note only when they are.
		 *
		 * It is 360 bytes of system prompt per request, and it is a lie in a session
		 * that never enabled codemode or tool_search — where those tools are declared
		 * like any other. pi calls this whenever the active tool set changes, so it
		 * also keeps itself correct if `/tools` turns discovery on mid-session.
		 */
		prepareLoadout(loadout) {
			if (loadout.getExposure("subagent_status") !== "codemode") return undefined;
			const tool = loadout.declared.find((entry) => entry.name === "subagent");
			const description = tool?.description ?? SUBAGENT_DESCRIPTION;
			return {
				descriptions: {
					subagent: `${description} The other subagent tools (subagent_wait, subagent_status, subagent_cancel, subagent_interrupt, subagent_resume, subagent_clean) are not declared while \`codemode\` or \`tool_search\` is active: reach them with tool_search, or tools.<name>(...) in a codemode script.`,
				},
			};
		},

		renderCall(args, theme) {
			return renderLifecycleCall("subagent", args as Record<string, unknown>, theme);
		},

		renderResult(result, options, theme) {
			return renderLifecycleResult(result, options, theme);
		},
	});

	// The management tools, registered by `registerManagementTools` once the
	// runtime is bound and their exposure is known. `subagent` above is not: it is
	// the entry point, and it stays declared.
	const managementToolDefinitions: ToolDefinition[] = [
		{
			name: "subagent_wait",
			label: "Subagent Wait",
			description:
				"subagent_wait blocks once for run(s) or a plan to settle (use instead of polling subagent_status). Pass a larger timeoutMs (e.g. 1800000) for long builds or deploys. Returns report-first summary, or state+pane on timeout.",
			promptSnippet: "Wait once for a subagent run or a whole plan to settle and collect its result",
			parameters: Type.Object({
				id: Type.Optional(Type.String({ description: "Run id (or the string returned by subagent())." })),
				plan: Type.Optional(Type.String({ description: "Plan id (all waves; or the string returned by subagent())." })),
				ids: Type.Optional(Type.Array(Type.String(), { description: "Run ids (or strings returned by subagent())." })),
				timeoutMs: Type.Optional(
					Type.Number({ description: "Default 600000; pass a larger timeoutMs (e.g. 1800000) for long builds or deploys." }),
				),
				includeOutput: Type.Optional(Type.Boolean()),
				includePane: Type.Optional(Type.Boolean()),
			}),

			async execute(_toolCallId, params, signal, _onUpdate, ctx) {
				await ensureSessionPaths(ctx);
				const given = [params.id, params.plan, params.ids].filter((value) => value !== undefined).length;
				if (given > 1) {
					throw new Error("subagent_wait takes either id or ids, not both — or plan on its own.");
				}
				const timeoutMs = resolveWaitTimeout(params.timeoutMs);
				const nextTimeoutMs = timeoutMs < 1_800_000 ? 1_800_000 : Math.min(timeoutMs * 2, 2_147_483_647);
				const includeOutput = params.includeOutput ?? false;
				const planRefFromId =
					params.id !== undefined &&
					params.plan === undefined &&
					/\s/.test(params.id.trim()) &&
					(/\bPlan\s+[^\s:]+\s+started\b/.test(params.id) ||
						/subagent_wait\(\{\s*plan:\s*["'][^"'\s]+["']/.test(params.id))
						? resolveSubagentWaitRef(params.id, "plan")
						: undefined;
				const barePlanIdFromId = (() => {
					if (params.id === undefined || params.plan !== undefined || planRefFromId !== undefined) return undefined;
					const resolved = resolveSubagentWaitRef(params.id, "run");
					return !runs.has(resolved) && plans.has(resolved) ? resolved : undefined;
				})();
				const effectivePlanRaw = params.plan ?? planRefFromId ?? barePlanIdFromId;
				if (effectivePlanRaw !== undefined) {
					const id = resolveSubagentWaitRef(effectivePlanRaw, "plan");
					const plan = plans.get(id);
					if (!plan) throw new Error(`Unknown subagent plan: ${id}`);
					const { timedOut, ended } = await waitForPlanSettled(plan, timeoutMs, signal);
					let consumedAny = false;
					for (const run of runs.values()) {
						if (run.planId === plan.id && consumeSettledRun(run)) consumedAny = true;
					}
					if (consumedAny) {
						await persist();
						refreshStatusWidget();
					}
					const pending = plan.steps.filter((step) => step.status === "running" || step.status === "pending").length;
					const elapsedText = formatDuration(plan.createdAt) ?? "0s";
					const liveStepPhases = plan.steps
						.filter((step) => step.status === "running" || step.status === "pending")
						.map((step) => {
							const runId = step.runIds.at(-1);
							const stepRun = runId ? runs.get(runId) : undefined;
							const phase =
								(stepRun && holdsChild(stepRun.status) ? formatActivity(stepRun.activity) : undefined) ??
								stepRun?.status ??
								step.status;
							const turnCount = stepRun?.activity?.turns ?? stepRun?.usage?.turns ?? 0;
							return `${step.id}: ${phase} (turn ${turnCount})`;
						})
						.join(", ");
					syncPlanUsageFromRuns(plan);
					const lines = [
						ended
							? `Session ended before plan ${id} finished (status: ${plan.status}, ${pending} step(s) still live). The plan is persisted: reload this session and it resumes at the first unfinished step.`
							: timedOut
								? `Plan ${id} did not finish within ${timeoutMs}ms (status: ${plan.status}, elapsed: ${elapsedText}, ${pending} step(s) still live${liveStepPhases ? `: ${liveStepPhases}` : ""}). It keeps running; to keep waiting, call subagent_wait({ plan: "${id}", timeoutMs: ${nextTimeoutMs} }), or inspect it with subagent_status({ id: "${id}" }).`
								: `Plan ${id} finished: ${plan.status}.`,
						"",
						planSummary(plan, runs),
					];
					for (const step of plan.steps) {
						const runId = step.runIds.at(-1);
						const stepRun = runId ? runs.get(runId) : undefined;
						if (stepRun) {
							lines.push(
								"",
								runSummary(stepRun, {
									pane: params.includePane ?? showsPane(stepRun.status),
									output: includeOutput,
								}),
							);
						}
					}
					return {
						content: [{ type: "text", text: lines.join("\n") }],
						details: { plan, runs: collectPlanRuns(plan), timedOut, ended, status: plan.status },
					};
				}
				if (params.id !== undefined) {
					const id = resolveSubagentWaitRef(params.id, "run");
					const run = runs.get(id);
					if (!run) throw new Error(`Unknown subagent run: ${id}`);
					const { timedOut, ended } = await waitForRunsSettled([run], timeoutMs, signal);
					if (consumeSettledRun(run)) {
						await persist();
						refreshStatusWidget();
					}
					const summary = runSummary(run, {
						pane: params.includePane ?? showsPane(run.status),
						output: includeOutput,
					});
					const elapsedText = formatDuration(run.startedAt ?? run.createdAt) ?? "0s";
					const livePhase = (holdsChild(run.status) ? formatActivity(run.activity) : undefined) ?? run.status;
					const turnCount = run.activity?.turns ?? run.usage?.turns ?? 0;
					const text = ended
						? `Session ended before subagent ${id.slice(0, 8)} settled (status: ${run.status}). The run was not completed; its transcript is preserved.\n\n${summary}`
						: timedOut
							? `Subagent ${id.slice(0, 8)} did not settle within ${timeoutMs}ms (status: ${run.status}) — elapsed: ${elapsedText}, turn ${turnCount}, phase: ${livePhase}. To keep waiting, call subagent_wait({ id: "${id}", timeoutMs: ${nextTimeoutMs} }).\n\n${summary}`
							: summary;
					return { content: [{ type: "text", text }], details: { runs: [run], timedOut, ended } };
				}
				if (params.ids !== undefined) {
					const ids = params.ids.map((value) => resolveSubagentWaitRef(value, "run"));
					if (ids.length === 0) throw new Error("subagent_wait needs at least one id in ids.");
					const targets: RunRecord[] = [];
					for (const id of ids) {
						const run = runs.get(id);
						if (!run) {
							throw new Error(
								`Unknown subagent run: ${id}` +
									(plans.has(id) ? ". That is a plan id: pass it as plan to wait for the whole plan." : ""),
							);
						}
						targets.push(run);
					}
					const { timedOut, ended } = await waitForRunsSettled(targets, timeoutMs, signal);
					let consumedAny = false;
					for (const run of targets) {
						if (consumeSettledRun(run)) consumedAny = true;
					}
					if (consumedAny) {
						await persist();
						refreshStatusWidget();
					}
					const pendingRuns = targets.filter((run) => !isTerminal(run.status));
					const pendingDetails = pendingRuns
						.map((run) => {
							const elapsedText = formatDuration(run.startedAt ?? run.createdAt) ?? "0s";
							const phase = (holdsChild(run.status) ? formatActivity(run.activity) : undefined) ?? run.status;
							const turnCount = run.activity?.turns ?? run.usage?.turns ?? 0;
							return `${run.id.slice(0, 8)}: ${phase}, turn ${turnCount}, elapsed ${elapsedText}`;
						})
						.join("; ");
					const lines = [
						ended
							? `Session ended before all runs settled: ${targets.length - pendingRuns.length} of ${targets.length} settled, ${pendingRuns.length} still ${pendingRuns.map((run) => run.status).join(", ")}. Not completed; the transcript is preserved.`
							: timedOut
								? `Timed out after ${timeoutMs}ms: ${targets.length - pendingRuns.length} of ${targets.length} run(s) settled, ${pendingRuns.length} still ${pendingRuns.map((run) => run.status).join(", ")} (${pendingDetails}). To keep waiting, call subagent_wait({ ids: ${JSON.stringify(pendingRuns.map((r) => r.id))}, timeoutMs: ${nextTimeoutMs} }).`
								: `All ${targets.length} run(s) settled.`,
					];
					for (const run of targets) {
						// A settled run's pane is a dead TUI frame (spinner remnants and
						// stale text), not a result: only a run whose child is still alive
						// gets a pane by default (`showsPane`), unless includePane is set.
						lines.push(
							"",
							runSummary(run, {
								pane: params.includePane ?? showsPane(run.status),
								output: includeOutput,
							}),
						);
					}
					return { content: [{ type: "text", text: lines.join("\n") }], details: { runs: targets, timedOut, ended } };
				}
				throw new Error("subagent_wait needs an id or a list of ids, or plan.");
			},
			renderCall(args, theme) {
				return renderLifecycleCall("subagent_wait", args as Record<string, unknown>, theme);
			},
			renderResult(result, options, theme) {
				return renderLifecycleResult(result, options, theme);
			},
		},

		{
			name: "subagent_status",
			label: "Subagent Status",
			description:
				"Inspect live run/plan state or list all (report-first when settled; non-blocking). Use subagent_wait to wait.",
			promptSnippet: "Inspect non-blocking subagent runs, plans and their output",
			parameters: Type.Object({
				id: Type.Optional(Type.String({ description: "Run/plan id (omit to list)." })),
				include_output: Type.Optional(Type.Boolean()),
				includeOutput: Type.Optional(Type.Boolean()),
				includePane: Type.Optional(Type.Boolean()),
				compact: Type.Optional(Type.Boolean({ description: "1-line list rows." })),
			}),

			async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
				await ensureSessionPaths(ctx);
				const includeOutput = params.includeOutput ?? params.include_output ?? false;
				const runsArray = [...runs.values()].sort((a, b) => a.createdAt - b.createdAt);
				const plansArray = [...plans.values()].sort((a, b) => a.createdAt - b.createdAt);
				if (params.id) {
					const run = runs.get(resolveSubagentWaitRef(params.id, "run"));
					if (run) {
						if (consumeSettledRun(run)) {
							await persist();
							refreshStatusWidget();
						}
						return {
							content: [
								{
									type: "text",
									text: runSummary(run, {
										pane: params.includePane ?? showsPane(run.status),
										output: includeOutput,
									}),
								},
							],
							details: { runs: [run] },
						};
					}
					// The same tool inspects a plan by id: the plan IS the record for its steps,
					// and making a caller guess that step runs are the only handle would hide
					// exactly the status this ticket is about.
					const plan = plans.get(resolveSubagentWaitRef(params.id, "plan"));
					if (plan) {
						let consumedAny = false;
						for (const step of plan.steps) {
							const runId = step.runIds.at(-1);
							const stepRun = runId ? runs.get(runId) : undefined;
							if (stepRun && consumeSettledRun(stepRun)) consumedAny = true;
						}
						if (consumedAny) {
							await persist();
							refreshStatusWidget();
						}
						syncPlanUsageFromRuns(plan);
						const lines = [planSummary(plan, runs)];
						if (includeOutput || params.includePane === true) {
							for (const step of plan.steps) {
								const runId = step.runIds.at(-1);
								const stepRun = runId ? runs.get(runId) : undefined;
								if (stepRun) {
									lines.push(
										"",
										runSummary(stepRun, {
											pane: params.includePane ?? showsPane(stepRun.status),
											output: includeOutput,
										}),
									);
								}
							}
						}
						return { content: [{ type: "text", text: lines.join("\n") }], details: { plan, runs: collectPlanRuns(plan) } };
					}
					throw new Error(`Unknown subagent run or plan: ${params.id}`);
				}
				if (runsArray.length === 0 && plansArray.length === 0) {
					return { content: [{ type: "text", text: "No subagent runs in this session." }], details: { runs: [], plans: [] } };
				}
				// The budget spans the WHOLE list (see listview.ts): without it a poll
				// pays PANE_PREVIEW_LINES for every live run, which at four concurrent
				// runs is most of the payload and says little a status line does not.
				// `compact` drops the detail blocks entirely.
				//
				// A plan and its steps are ONE row, not one row per step: a ten-step plan
				// must not spend the budget ten times (R25), and the plan block names
				// every step's latest run id, so no run becomes unreachable. A run whose
				// plan is gone (or whose plan file was pruned) stays a row of its own.
				for (const plan of plansArray) syncPlanUsageFromRuns(plan);
				const planIds = new Set(plansArray.map((plan) => plan.id));
				const stepRuns = runsArray.filter((run) => run.planId !== undefined && planIds.has(run.planId));
				const entries: (ListRow & { run?: RunRecord; plan?: PlanRecord })[] = [
					...runsArray
						.filter((run) => !(run.planId !== undefined && planIds.has(run.planId)))
						.map((run) => ({ ...listRow(run), run })),
					...plansArray.map((plan) => ({ ...planListRow(plan, runs), plan })),
				].sort((a, b) => a.createdAt - b.createdAt);
				const text = renderRunList({
					runs: entries,
					compact: params.compact === true,
					renderDetail: (entry) => {
						if (entry.plan) return planSummary(entry.plan, runs);
						const run = entry.run as RunRecord;
						// An interrupted run has no final output yet but its pane is the
						// only view of the child's prompt, so it is shown like a running one.
						const live = showsPane(run.status);
						return runSummary(run, {
							pane: params.includePane ?? live,
							output: includeOutput,
						});
					},
					// A bound that silently withholds an answer is worse than a big one: a
					// model that cannot tell "left out" from "there is none" will not go and
					// ask. Only include_output can be withheld this way, so only it needs
					// saying; the pane is a nicety the caller did not ask for by name.
					omittedNote: (omitted) => {
						const withheld = omitted.filter((entry) => entry.run && !showsPane(entry.run.status) && entry.run.output !== undefined);
						const notes: string[] = [];
						if (withheld.length > 0) {
							notes.push(
								`${withheld.length} finished run(s) have output that this list's detail budget left out. ` +
									`Call subagent_status({ id }) for each; omit include_output to see status only.`,
							);
						}
						// Plan steps are folded into their plan's row, so `include_output` cannot
						// reach them from here. Say where they went rather than dropping them
						// silently — the plan block in compact/detail form never carries output.
						const folded = includeOutput ? stepRuns.filter((run) => run.output !== undefined) : [];
						if (folded.length > 0) {
							notes.push(
								`${folded.length} plan step run(s) are folded into their plan's row; ` +
									`inspect the plan by id to see each step's run id, then inspect that run by id.`,
							);
						}
						return notes.length > 0 ? notes.join("\n") : undefined;
					},
				});
				return { content: [{ type: "text", text }], details: { runs: runsArray, plans: plansArray } };
			},
			renderCall(args, theme) {
				return renderLifecycleCall("subagent_status", args as Record<string, unknown>, theme);
			},
			renderResult(result, options, theme) {
				return renderLifecycleResult(result, options, theme);
			},
		},

		{
			name: "subagent_cancel",
			label: "Subagent Cancel",
			description:
				"Cancel an RPC subagent run or plan by id (`continue` cancels dependents; `stop` halts plan).",
			promptSnippet: "Cancel a running non-blocking subagent or a whole plan",
			parameters: Type.Object({
				id: Type.String({ description: "Run or plan id." }),
			}),

			async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
				await ensureSessionPaths(ctx);
				const planId = resolveSubagentWaitRef(params.id, "plan");
				const plan = plans.get(planId);
				if (plan) {
					const cancelled = cancelPlan(plan, "Cancelled: the plan was cancelled by subagent_cancel.");
					if (!cancelled.changed) {
						return {
							content: [{ type: "text", text: `Plan ${planId} is already ${plan.status}.` }],
							details: { plan, runs: collectPlanRuns(plan) },
						};
					}
					const dropped = cancelled.cancelled.filter((stepId) => !cancelled.live.includes(stepId));
					const kept = plan.steps.filter((step) => step.status === "completed" || step.status === "failed").map((step) => step.id);
					const cancelledRuns: RunRecord[] = [];
					const liveNotes: string[] = [];
					for (const stepId of cancelled.live) {
						const runId = plan.steps.find((step) => step.id === stepId)?.runIds.at(-1);
						const run = runId ? runs.get(runId) : undefined;
						liveNotes.push(`${stepId} (${runId ?? "no run"})`);
						if (run && (await cancelRunRecord(run, `Cancelled: plan ${plan.id} was cancelled.`))) cancelledRuns.push(run);
					}
					await persist();
					publishPlanSettled(plan);
					for (const run of cancelledRuns) notifyWaiters(run);
					notifyPlanWaiters(plan);
					refreshStatusWidget();
					void drainQueue();
					const lines = [
						plan.status === "cancelled"
							? `Plan ${planId} cancelled.`
							: `Plan ${planId} was already ${plan.status}; released the children it still owned.`,
						`  live steps cancelled: ${liveNotes.join(", ") || "none"}`,
						`  not started, cancelled: ${dropped.join(", ") || "none"}`,
						`  kept with their records: ${kept.join(", ") || "none"}`,
					];
					return { content: [{ type: "text", text: lines.join("\n") }], details: { plan, runs: collectPlanRuns(plan) } };
				}

				const id = resolveSubagentWaitRef(params.id, "run");
				const run = runs.get(id);
				if (!run) throw new Error(`Unknown subagent run: ${id}`);
				// An interrupted run is terminal but still owns a live child, so cancel
				// must keep working for it: cancelling is how an interrupted child is
				// finally released.
				if (isTerminal(run.status) && !holdsChild(run.status)) {
					return { content: [{ type: "text", text: `Subagent ${id} is already ${run.status}.` }], details: run };
				}
				await cancelRunRecord(run);
				await persist();
				notifyWaiters(run);
				// The cancel path is the second place that knows a step ended: settle it,
				// or a plan whose only step was cancelled waits forever for a result that
				// will never exist.
				const advance = await advancePlanForRun(run);
				refreshStatusWidget();
				void drainQueue();
				const lines = [`Subagent ${id} cancelled.`];
				const parentPlan = run.planId ? plans.get(run.planId) : undefined;
				if (advance?.changed && parentPlan) {
					lines.push(`Plan ${parentPlan.id} step "${run.stepId}": cancelled.`);
					if (advance.cancelled.length > 0) {
						lines.push(`Also cancelled, because they can never run now: ${advance.cancelled.join(", ")}.`);
					}
					lines.push(`Plan status: ${parentPlan.status}${parentPlan.reason ? ` — ${parentPlan.reason}` : ""}.`);
				}
				return { content: [{ type: "text", text: lines.join("\n") }], details: run };
			},
			renderCall(args, theme) {
				return renderLifecycleCall("subagent_cancel", args as Record<string, unknown>, theme);
			},
			renderResult(result, options, theme) {
				return renderLifecycleResult(result, options, theme);
			},
		},

		{
			name: "subagent_interrupt",
			label: "Subagent Interrupt",
			description:
				"Send an RPC abort to stop the current turn while keeping the child/transcript alive (holds slot until subagent_cancel).",
			promptSnippet: "Abort a running subagent's turn while keeping the child alive",
			parameters: Type.Object({
				id: Type.String({ description: "Run id." }),
			}),

			async execute(_toolCallId, params, signal, _onUpdate, ctx) {
				await ensureSessionPaths(ctx);
				const id = resolveSubagentWaitRef(params.id, "run");
				const run = runs.get(id);
				if (!run) throw new Error(`Unknown subagent run: ${id}`);
				if (run.status === "queued") {
					throw new Error(
						`Subagent ${id} has not started yet, so there is no turn to interrupt. ` +
							`Use subagent_cancel to drop it from the queue.`,
					);
				}
				// isTerminal && !holdsChild: a completed, failed or cancelled run has no
				// child left to steer. An interrupted one does, so abort can be sent again
				// (the child may have been steered and started working again).
				if (isTerminal(run.status) && !holdsChild(run.status)) {
					return { content: [{ type: "text", text: `Subagent ${id} is already ${run.status}.` }], details: run };
				}

				const baseline = { interrupts: run.interrupts ?? 0, at: run.interruptedAt ?? 0 };

				run.interruptRequestedAt = Date.now();
				await persist();

				const rpcHandle = rpcHandles.get(run.id);
				if (rpcHandle) {
					await rpcHandle.interrupt();
					const deadline = Date.now() + interruptConfirmMs;
					const interruptConfirmed = (): boolean =>
						(run.interrupts ?? 0) > baseline.interrupts || (run.interruptedAt ?? 0) > baseline.at;
					while (Date.now() < deadline) {
						if (interruptConfirmed() || (isTerminal(run.status) && !holdsChild(run.status))) break;
						if (signal?.aborted) break;
						await abortableDelay(Math.min(INTERRUPT_POLL_MS, Math.max(10, deadline - Date.now())), signal);
					}
					const lines =
						run.status === "interrupted" && interruptConfirmed()
							? [
									`Subagent ${id} interrupted.`,
									"The child aborted its current turn and is idle; its session file is intact.",
									`Next: subagent_cancel to stop it, or steer it via RPC. It still holds its concurrency slot until then.`,
								]
							: [
									`Interrupt requested for subagent ${id} (current status: ${run.status}).`,
								];
					return { content: [{ type: "text", text: lines.join("\n") }], details: run };
				}

				return { content: [{ type: "text", text: `Subagent ${id} has no live RPC process.` }], details: run };
			},
			renderCall(args, theme) {
				return renderLifecycleCall("subagent_interrupt", args as Record<string, unknown>, theme);
			},
			renderResult(result, options, theme) {
				return renderLifecycleResult(result, options, theme);
			},
		},

		{
			name: "subagent_resume",
			label: "Subagent Resume",
			description:
				'Continue a finished/cancelled subagent transcript, or deliver a follow-up/steer to a live RPC worker when mode is set. Pass id (run id, not a plan id) and message (follow-up prompt — parameter name is message, not "prompt").',
			promptSnippet: "Continue a finished subagent conversation or message a live RPC worker",
			parameters: Type.Object({
				id: Type.String({ description: "Run id (individual step run id, not a plan id)." }),
				message: Type.String({ description: 'Follow-up prompt (parameter name is message, not "prompt").' }),
				mode: Type.Optional(StringEnum(["follow_up", "steer"] as const)),
			}),

			async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
				await ensureSessionPaths(ctx);
				const message = params.message.trim();
				if (!message) throw new Error("Resume message must not be empty.");
				const id = resolveSubagentWaitRef(params.id, "run");
				const previous = runs.get(id);
				if (!previous) {
					throw new Error(
						`Unknown subagent run: ${id}` +
							(plans.has(id) ? ". That is a plan id: resume an individual step run id instead." : ""),
					);
				}
				if (holdsChild(previous.status)) {
					if (params.mode === "follow_up") {
						const sent = await followUpRun(previous.id, message);
						if (!sent) {
							throw new Error(`Subagent ${previous.id} (${previous.status}) does not have an active RPC worker.`);
						}
						return {
							content: [
								{
									type: "text",
									text: `Sent follow-up message to live subagent ${previous.id} (${previous.status}).`,
								},
							],
							details: previous,
						};
					}
					if (params.mode === "steer") {
						const sent = await steerRun(previous.id, message);
						if (!sent) {
							throw new Error(`Subagent ${previous.id} (${previous.status}) does not have an active RPC worker.`);
						}
						return {
							content: [
								{
									type: "text",
									text: `Sent steer message to live subagent ${previous.id} (${previous.status}).`,
								},
							],
							details: previous,
						};
					}
					return {
						content: [
							{
								type: "text",
								text:
									`Subagent ${previous.id} still has a live child (${previous.status}); a second pi process would append to the same transcript. ` +
									`Attach (${previous.attachCommand}) and type the follow-up there, or pass mode: "follow_up" | "steer", or subagent_cancel the run first and then resume it.`,
							},
						],
						details: previous,
					};
				}

				// The transcript outlives the tmux session, so the conversation is
				// still there. If it is not, fail loudly instead of letting pi
				// silently open an empty session.
				const sessionFile = requireExistingSession(previous.sessionFile, previous.id);

				// A finished run stays terminal forever, so nothing stops two resumes
				// of the same transcript from both passing the guard above. Two pi
				// processes appending to one JSONL produce interleaved branches and
				// scrambled usage baselines, so refuse while one is still in flight.
				const concurrent = [...runs.values()].find(
					(candidate) =>
						candidate.id !== previous.id && holdsChild(candidate.status) && candidate.sessionFile === sessionFile,
				);
				if (concurrent) {
					throw new Error(
						`Run ${concurrent.id} is already using this session file (${concurrent.status}). ` +
							`Wait for it to finish, or resume it instead of ${previous.id}.`,
					);
				}

				// The scan above only sees runs that have ALREADY registered. The work
				// below (mkdir, countSessionLines) awaits before the new run lands, so a
				// second resume fired without awaiting this one would pass the same scan.
				// Claim the transcript synchronously — no await between the check and the
				// add — and release it once the run is registered, where the scan sees it.
				if (reservedResumes.has(sessionFile)) {
					throw new Error(
						`Another resume of session file ${sessionFile} is already starting. ` +
							`Wait for it to launch, then resume it instead of ${previous.id}.`,
					);
				}
				reservedResumes.add(sessionFile);
				try {
					const id = randomUUID();
					const runDir = path.join(persistence.sessionRunsDir, id);
					const tmuxSession = tmuxSessionName(id);
					const parentMode = await refreshParentExecutionMode(ctx);
					const executionMode =
						parentMode.modeSource === "explicit"
							? parentMode.mode
							: previous.executionMode ?? workerExecutionMode(previous.role);
					const executionModeSource: AuthorizationContext["modeSource"] =
						parentMode.modeSource === "explicit"
							? "explicit"
							: previous.executionModeSource ??
								workerDefaultModeSource(previous.role, executionMode);
					const resumedSelection = resolveWorkerSkills(previous.role, previous.skills, previous.cwd, {
						registry: deps.skillRegistry,
						mode: executionMode,
					});
					const resumedSkills = resumedSelection.paths;
					const activeTools = getActiveToolsForWorkerBrief();
					const previousProfile = resolveRecordedWorkerProfile(previous, ctx.sessionManager.getSessionId());
					const previousTools = resolveRecordedRunTools(previous, previousProfile.trustedBrief, activeTools);
					const previousCapabilities = resolveRecordedRunCapabilities(previous, previousProfile.trustedBrief);
					const tools = capWorkerToolsForRole(
						resolveWorkerTools(previousTools, {
							activeTools,
							cwd: previous.cwd,
							trusted: previous.trusted,
						}),
						previous.role,
					);
					const run: RunRecord = {
						...previous,
						tools,
						...(previous.capabilities !== undefined
							? { capabilities: previousCapabilities as Capability[] }
							: {}),
						...(resumedSkills ? { skills: resumedSkills } : { skills: undefined }),
						eligibleSkills: resumedSelection.eligibleSkillIds,
						executionMode,
						executionModeSource,
						id,
						// The follow-up becomes this attempt's task; the original stays on the
						// ancestor record, which `resumeOf` points at. Appending instead
						// would grow the field without bound across attempts.
						task: sanitizeRunText(message),
						tmuxSession,
						tmuxTarget: `${tmuxSession}:0.0`,
						attachCommand: "",
						runDir,
						resultPath: path.join(runDir, "result.json"),
						status: "queued",
						deliveryState: "unconsumed",
						createdAt: Date.now(),
						startedAt: undefined,
						finishedAt: undefined,
						pane: undefined,
						output: undefined,
						// The ancestor's artifact belongs to the ancestor's run dir and
						// describes the ancestor's answer; inheriting it would report a
						// previous attempt's report as this one's from the moment it is
						// queued, and keep it if this attempt is cancelled.
						report: undefined,
						error: undefined,
						usage: undefined,
						activity: undefined,
						activitySummary: undefined,
						// Interrupt history belongs to the run that owns it: a fresh child was
						// never sent an Escape, and inheriting the counters would make
						// subagent_status report an interrupt for an attempt that had none.
						interrupts: undefined,
						interruptedAt: undefined,
						interruptRequestedAt: undefined,
						// A pending question belongs to the attempt that asked it: this attempt
						// gets a fresh channel, so inheriting one would report a blocked run that
						// is not blocked and point subagent_answer at a dead request.
						mode: "resume",
						workerBrief: undefined,
						inheritanceJustification: undefined,
						failure: undefined,
						recovery: undefined,
						resumeOf: previous.id,
						attempt: (previous.attempt ?? 1) + 1,
						planId: undefined,
						stepId: undefined,
						sessionFile,
					};
					updateAttachCommand(run);

					await mkdir(runDir, { recursive: true, mode: 0o700 });
					await mkdir(path.join(runDir, "session"), { recursive: true, mode: 0o700 });
					await writeRunWorkerBrief(
						run,
						ctx,
						activeTools,
						deps.capabilityRegistry,
						preparedWorkerLaunchDecisions,
					);
					// Only the child's new turns are charged to this attempt.
					run.usageFromLine = await countSessionLines(sessionFile);

					await startRun(run);

					const lines = [
						`Resumed subagent ${previous.id} as ${id} (attempt ${run.attempt}).`,
						`Follow-up: ${sanitizeRunText(message).split("\n", 1)[0] ?? sanitizeRunText(message)}`,
						`Session: ${sessionFile}`,
						`Attach: ${run.attachCommand}`,
					];
					return { content: [{ type: "text", text: lines.join("\n") }], details: run };
				} finally {
					// `startRun` has registered the run, so the ordinary scan sees it now;
					// the claim has done its job either way.
					reservedResumes.delete(sessionFile);
				}
			},
			renderCall(args, theme) {
				return renderLifecycleCall("subagent_resume", args as Record<string, unknown>, theme);
			},
			renderResult(result, options, theme) {
				return renderLifecycleResult(result, options, theme);
			},
		},

		{
			name: "subagent_clean",
			label: "Subagent Clean",
			description:
				"Clean up settled subagent runs and optionally delete run dirs.",
			promptSnippet: "Clean up settled subagent runs and run directories",
			parameters: Type.Object({
				all_sessions: Type.Optional(Type.Boolean()),
				delete_files: Type.Optional(Type.Boolean()),
				older_than_hours: Type.Optional(Type.Number()),
			}),

			async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
				await ensureSessionPaths(ctx);
				const deleteFiles = params.delete_files ?? false;
				const cutoff = Date.now() - (params.older_than_hours ?? 0) * 3_600_000;

				const targets: RunRecord[] = [...runs.values()];
				const seenIds = new Set<string>(targets.map((r) => r.id));
				const foreignRemovedIds = new Map<string, Set<string>>();
				const runOrigin = new Map<RunRecord, string>();

				if (params.all_sessions) {
					const seenSessions = new Set<string>();
					for (const rootDir of [RUNS_DIR, LEGACY_RUNS_DIR]) {
						const root = path.join(getAgentDir(), rootDir);
						let dirs: Dirent[] = [];
						try {
							dirs = await readdir(root, { withFileTypes: true });
						} catch {
							dirs = [];
						}
						for (const entry of dirs) {
							if (!entry.isDirectory() || entry.name === persistence.sessionId) continue;
							if (rootDir === LEGACY_RUNS_DIR && seenSessions.has(entry.name)) continue;
							const indexPath = path.join(root, entry.name, "runs.json");
							if (rootDir === RUNS_DIR && existsSync(indexPath)) {
								seenSessions.add(entry.name);
							}
							try {
								const parsed = JSON.parse(await readFile(indexPath, "utf8")) as unknown;
								if (!Array.isArray(parsed)) continue;
								const foreignRuns = parsed.filter(
									(run): run is RunRecord => Boolean(run && typeof run === "object" && (run as RunRecord).id),
								);
								foreignRemovedIds.set(indexPath, new Set());
								for (const run of foreignRuns) {
									if (seenIds.has(run.id)) continue;
									seenIds.add(run.id);
									targets.push(run);
									runOrigin.set(run, indexPath);
								}
							} catch {
								// No index for this directory.
							}
						}
					}
				}

				let killed = 0;
				let deleted = 0;
				let skipped = 0;
				let deletedTranscripts = 0;
				const retained: string[] = [];
				for (const run of targets) {
					// holdsChild, not !isTerminal: cleaning up must never kill an
					// interrupted run's child, which still holds the resumable session.
					if (holdsChild(run.status)) {
						skipped++;
						continue;
					}
					if (run.finishedAt && run.finishedAt > cutoff) {
						skipped++;
						continue;
					}
					// A resumed run keeps its transcript in its ANCESTOR's run dir, so
					// deleting that dir would pull the file out from under a run that
					// may still be running. pi holds the descriptor open, so the child
					// would keep writing to an unlinked inode and lose every entry
					// silently. Leave the dir alone and say so.
					if (deleteFiles && run.runDir && runDirOwnsLiveTranscript(run, targets)) {
						retained.push(run.id);
						skipped++;
						continue;
					}
					killed++;
					if (deleteFiles && run.runDir) {
						// Normally the transcript outlives the run and stays resumable.
						// Deleting the run dir destroys it, so say so rather than losing
						// a conversation the user may still want to resume.
						if (run.sessionFile && existsSync(run.sessionFile) && isSameOrDescendant(run.runDir, run.sessionFile)) {
							deletedTranscripts++;
						}
						await rm(run.runDir, { recursive: true, force: true }).catch(() => undefined);
						deleted++;
						if (runs.get(run.id) === run) {
							runs.delete(run.id);
						} else {
							const origin = runOrigin.get(run);
							if (origin) foreignRemovedIds.get(origin)?.add(run.id);
						}
					}
				}
				if (deleteFiles) {
					await persist();
					for (const [indexPath, removedIds] of foreignRemovedIds) {
						if (removedIds.size === 0) continue;
						try {
							const parsed = JSON.parse(await readFile(indexPath, "utf8")) as unknown;
							if (!Array.isArray(parsed)) continue;
							const freshRuns = parsed.filter(
								(run): run is RunRecord => Boolean(run && typeof run === "object" && (run as RunRecord).id),
							);
							const remaining = freshRuns.filter((run) => !removedIds.has(run.id));
							await persistence.writeIndex(indexPath, remaining);
						} catch (error) {
							const code = (error as NodeJS.ErrnoException | undefined)?.code;
							if (code === "ENOENT") continue;
							console.error(
								`[subagent] Failed to persist cleaned runs to ${indexPath}: ${error instanceof Error ? error.message : String(error)}`,
							);
						}
					}
				}
				const summary = [`Cleaned ${killed} settled run(s), deleted ${deleted} run dir(s), skipped ${skipped}.`];
				if (deleteFiles && deletedTranscripts > 0) {
					summary.push(
						`Also deleted ${deletedTranscripts} child session transcript(s); those runs can no longer be resumed.`,
					);
				}
				if (retained.length > 0) {
					summary.push(
						`Kept ${retained.length} run dir(s) that still hold the session file of a live run: ${retained.join(", ")}.`,
					);
				}
				return {
					content: [{ type: "text", text: summary.join("\n") }],
					details: { killed, deleted, skipped, deletedTranscripts },
				};
			},
		},
	];
}

// Internals exposed for unit tests. See local patch 9 in the header comment.
// Nothing here is used by the extension at runtime.
export const __test__ = {
	abortableDelay,
	attachFlagValue,
	formatDuration,
	holdsChild,
	isReadOnlySubagentRole,
	isSameOrDescendant,
	isTerminal,
	listRow,
	readBooleanEnv,
	readIntEnv,
	readNonNegativeIntEnv,
	resolveManagementExposure,
	resolveModel,
	resolveWaitTimeout,
	runDirOwnsLiveTranscript,
	runSummary,
	shellQuote,
	startRepeatingRefresh,
	statusDetail,
	showsPane,
	textFromAssistant,
	tmuxSessionName,
	truncateToolText,
	updateAttachCommand,
	validateCwd,
	writeJsonAtomic,
};

export {
	applyMaxTurnsMargin,
	createTurnBudgetGuard,
	MAX_TURNS_ENV,
	parseChildMaxTurnsEnv,
	SUBAGENT_MAX_TURNS_MARGIN,
};
export type { ChildResult, DeliveryState, RunRecord, RunStatus };
