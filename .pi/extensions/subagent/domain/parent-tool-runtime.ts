// Narrow runtime-operation contract consumed by the subagent tool adapters
// and implemented by the parent runtime operations.
//
// Adapters validate and translate tool inputs/outputs; every scheduling,
// persistence, lifecycle and wait/notification effect stays behind these
// operations. Outcome shapes carry the records and read-only views needed by
// the adapter to build the compatible tool result.

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

import type { RunRecord } from "../domain/run.ts";
import type { PlanRecord } from "../plan.ts";

export type SubagentHandoffMode = "standalone" | "lineage" | "fork";
export type SubagentThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export interface SubagentTaskParams {
	task?: string;
	cwd?: string;
	provider?: string;
	model?: string;
	thinking?: SubagentThinkingLevel;
	handoff?: SubagentHandoffMode;
	role?: string;
	tools?: string[];
	skills?: string[];
	capabilities?: string[];
	maxTurns?: number;
	retries?: number;
}

export interface SubagentPlanStepParams extends SubagentTaskParams {
	id?: string;
	dependsOn?: string[];
}

export interface SubagentLaunchParams extends SubagentTaskParams {
	tasks?: SubagentPlanStepParams[];
	failurePolicy?: "stop" | "continue";
	retryLimit?: number;
}

export type SubagentLaunchOutcome =
	| { kind: "plan"; plan: PlanRecord; runs: RunRecord[] }
	| { kind: "run"; run: RunRecord; activeCount: number; maxConcurrent: number };

export interface SubagentWaitParams {
	id?: string;
	plan?: string;
	ids?: string[];
	timeoutMs?: number;
	includeOutput?: boolean;
	includePane?: boolean;
}

export type SubagentWaitOutcome =
	| {
			kind: "plan";
			resolvedId: string;
			plan: PlanRecord;
			runs: RunRecord[];
			runsById: ReadonlyMap<string, RunRecord>;
			timedOut: boolean;
			ended: boolean;
			timeoutMs: number;
			nextTimeoutMs: number;
	  }
	| {
			kind: "run";
			resolvedId: string;
			run: RunRecord;
			timedOut: boolean;
			ended: boolean;
			timeoutMs: number;
			nextTimeoutMs: number;
	  }
	| {
			kind: "runs";
			runs: RunRecord[];
			pendingRuns: RunRecord[];
			timedOut: boolean;
			ended: boolean;
			timeoutMs: number;
			nextTimeoutMs: number;
	  };

export type SubagentStatusInspectOutcome =
	| { kind: "run"; run: RunRecord }
	| { kind: "plan"; plan: PlanRecord; runs: RunRecord[]; runsById: ReadonlyMap<string, RunRecord> };

export type SubagentStatusListOutcome =
	| { kind: "empty" }
	| { kind: "list"; runs: RunRecord[]; plans: PlanRecord[]; runsById: ReadonlyMap<string, RunRecord> };

export type SubagentCancelOutcome =
	| {
			kind: "plan";
			resolvedId: string;
			plan: PlanRecord;
			runs: RunRecord[];
			changed: boolean;
			liveNotes: string[];
			dropped: string[];
			kept: string[];
	  }
	| {
			kind: "run";
			id: string;
			run: RunRecord;
			already: boolean;
			parentPlan?: PlanRecord;
			advance?: { changed: boolean; cancelled: string[] };
	  };

export type SubagentInterruptOutcome =
	| { kind: "already"; id: string; run: RunRecord }
	| { kind: "requested"; id: string; run: RunRecord; confirmed: boolean }
	| { kind: "no-rpc"; id: string; run: RunRecord };

export interface SubagentResumeParams {
	id: string;
	message: string;
	mode?: "follow_up" | "steer";
}

export type SubagentResumeOutcome =
	| { kind: "live_follow_up"; run: RunRecord }
	| { kind: "live_steer"; run: RunRecord }
	| { kind: "live_refusal"; run: RunRecord }
	| { kind: "resumed"; previous: RunRecord; run: RunRecord; sanitizedMessage: string };

export interface SubagentCleanParams {
	all_sessions?: boolean;
	delete_files?: boolean;
	older_than_hours?: number;
}

export interface SubagentCleanOutcome {
	deleteFiles: boolean;
	killed: number;
	deleted: number;
	skipped: number;
	deletedTranscripts: number;
	retained: string[];
}

export interface SubagentToolRuntime {
	launch(params: SubagentLaunchParams, ctx: ExtensionContext): Promise<SubagentLaunchOutcome>;
	wait(params: SubagentWaitParams, ctx: ExtensionContext, signal?: AbortSignal): Promise<SubagentWaitOutcome>;
	inspectStatus(id: string, ctx: ExtensionContext): Promise<SubagentStatusInspectOutcome>;
	listStatus(ctx: ExtensionContext): Promise<SubagentStatusListOutcome>;
	cancel(id: string, ctx: ExtensionContext): Promise<SubagentCancelOutcome>;
	interrupt(id: string, ctx: ExtensionContext, signal?: AbortSignal): Promise<SubagentInterruptOutcome>;
	resume(params: SubagentResumeParams, ctx: ExtensionContext): Promise<SubagentResumeOutcome>;
	clean(params: SubagentCleanParams, ctx: ExtensionContext): Promise<SubagentCleanOutcome>;
}
