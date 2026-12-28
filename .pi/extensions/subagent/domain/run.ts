// Run identity, lifecycle state and child-result contracts.
//
// This module owns the shared run/result shapes consumed by runtime,
// presentation and tests. It contains types and pure predicates only; the
// lifecycle service owns status transitions and mutable runtime collections.

import type {
	AuthorizationContext,
	Capability,
	ChildActivitySummary,
} from "../../orchestrator/events.ts";
import type {
	InheritanceJustification,
	LaunchMode,
} from "../handoff.ts";
import type { RunFailureMetadata, RunRecoveryState } from "../recovery.ts";
import type { ChildReportValidation, RunReport } from "../report.ts";
import type { RunUsage } from "../usage.ts";
import type { WorkerBrief } from "../worker-brief.ts";
import type { SubagentActivityPhase, SubagentActivityScope } from "../contracts/rpc.ts";

export type RunStatus = "queued" | "running" | "completed" | "failed" | "cancelled" | "interrupted";
export type DeliveryState = "unconsumed" | "wait_claimed" | "consumed";

export interface RunCleanupIncomplete {
	phase: "terminate" | "reap" | "exit-cleanup" | "delayed-kill";
	signal?: string;
	reason: string;
	pids: number[];
}

export interface RunActivity {
	phase: SubagentActivityPhase;
	scope?: SubagentActivityScope;
	toolName?: string;
	turns?: number;
	sequence: number;
	updatedAt: number;
}

export interface ChildResult {
	version: number;
	status: "completed" | "failed";
	output: string;
	error?: string;
	stopReason?: string;
	sessionFile?: string;
	provider?: string;
	model?: string;
	thinking?: string;
	finishedAt: number;
	report?: ChildReportValidation;
	activitySummary?: ChildActivitySummary;
	/** Trusted supervisor failure evidence used by UCE-08 recovery classification. */
	failure?: RunFailureMetadata;
}

export interface RunRecord {
	id: string;
	task: string;
	cwd: string;
	provider: string;
	model: string;
	thinking: string;
	tmuxSession: string;
	tmuxTarget: string;
	attachCommand: string;
	captureCommand?: string;
	runDir: string;
	resultPath: string;
	trusted: boolean;
	status: RunStatus;
	deliveryState?: DeliveryState;
	createdAt: number;
	startedAt?: number;
	finishedAt?: number;
	pane?: string;
	output?: string;
	error?: string;
	sessionFile?: string;
	usage?: RunUsage;
	/**
	 * How this run was launched. `standalone` is the default and the only mode
	 * that predates context handoff; the others address an existing session
	 * file. Persisted, so a reload can still resume a run.
	 */
	mode?: LaunchMode;
	/** For a resumed run, the run id this attempt continues directly. */
	resumeOf?: string;
	/** 1 for a fresh run; incremented on each resume. */
	attempt?: number;
	/**
	 * Leading lines of `sessionFile` inherited from the parent run rather than
	 * produced by this run. Used as the usage baseline so a fork or a resume
	 * is not charged for context it did not generate.
	 */
	usageFromLine?: number;
	/** Latest child activity snapshot, reduced to what the parent needs. */
	activity?: RunActivity;
	/**
	 * When Escape was last sent to this run's pane, before the child confirmed an
	 * aborted turn. Cleared once the marker lands.
	 */
	interruptRequestedAt?: number;
	/** When the child last settled an aborted turn. */
	interruptedAt?: number;
	/** Aborted turns this run has settled, taken from the child's marker. */
	interrupts?: number;
	/**
	 * The child's final report, as the parent could read it (report.ts): a pointer
	 * to the standalone artifact, a bounded copy of its head, and the envelope's
	 * own fields when they parsed. Persisted in `runs.json`, so a consumer that
	 * never opens the artifact still works.
	 */
	report?: RunReport;
	/** The dependency plan this run's step belongs to, if it was a fan-out step. */
	planId?: string;
	/** The step inside that plan this run is one attempt of. */
	stepId?: string;
	/** Optional declarative role tag for orchestration consumers. */
	role?: string;
	/** Resolved exact tool loadout shared by the child launch and worker brief. */
	tools?: string[];
	/** Selected exact skill paths passed to child `pi --skill`. */
	skills?: string[];
	/** Exact eligible skill IDs selected by the parent, never by the worker. */
	eligibleSkills?: string[];
	/** Execution-mode ceiling recorded in the standalone brief. */
	executionMode?: AuthorizationContext["mode"];
	/** Trusted provenance of the selected execution mode. */
	executionModeSource?: AuthorizationContext["modeSource"];
	/** Complete sanitized brief delivered in the worker's initial prompt. */
	workerBrief?: WorkerBrief;
	/** User-recorded approval for lineage/fork transcript inheritance. */
	inheritanceJustification?: InheritanceJustification;
	/** Requested capability ceiling; this is not an authorization grant. */
	capabilities?: Capability[];
	/** Per-run turn ceiling before wrap-up steer and hard abort. */
	maxTurns?: number;
	/** Optional origin tag (e.g. `"review-command"` for `/review` dispatches). */
	source?: string;
	/** Change identity captured at dispatch so review findings persist against the launched branch. */
	reviewChangeKey?: string;
	/** Structured summary of child file edits and passing commands, when reported. */
	activitySummary?: ChildActivitySummary;
	/** Set on session_shutdown when an active RPC child was killed without killOnShutdown. */
	rpcTerminatedOnShutdown?: boolean;
	/** Trusted failure evidence persisted for recovery and reload reconciliation. */
	failure?: RunFailureMetadata;
	/** Process-group cleanup diagnostics that could not be verified/completed. */
	cleanupIncomplete?: RunCleanupIncomplete[];
	/** UCE-08 recovery operation identity, attempt bound, classification, and takeover consent. */
	recovery?: RunRecoveryState;
}

/**
 * True when a run has reached a terminal lifecycle state.
 *
 * This is the "wait is complete" answer, not the "worker is free" answer:
 * `interrupted` is terminal for waits, clean selection and resume decisions,
 * while its child process may still be alive (see `holdsChild` and the worker
 * owner's occupancy query).
 */
export function isTerminal(status: RunStatus): boolean {
	return status === "completed" || status === "failed" || status === "cancelled" || status === "interrupted";
}

/**
 * True when a run's child process may still exist, and therefore owns a tmux
 * session, a concurrency slot and an open session file.
 *
 * This is deliberately not `!isTerminal`. `interrupted` is terminal — the run
 * will produce no further result of its own accord — but its child is still
 * sitting at a prompt with its transcript intact, so anything that would
 * destroy or free that child must consult this predicate instead.
 */
export function holdsChild(status: RunStatus): boolean {
	return status === "queued" || status === "running" || status === "interrupted";
}
