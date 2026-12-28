// RPC worker message and callback contracts shared by the supervisor,
// transport, settlement and lifecycle-facing adapters. The supervisor reports
// outcomes through these callbacks; it never owns run status.

import type { EventEmitter } from "node:events";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ChildActivitySummary } from "../../orchestrator/events.ts";
import type { RunFailureMetadata } from "../recovery.ts";
import type { RunUsage } from "../usage.ts";
import type { WorkerAuthorizationHandler, WorkerLaunchRecord } from "../worker-authorization.ts";
import type { WorkerPolicySyncHandler } from "../../orchestrator/events.ts";
import type { RpcStreamEvent, SubagentActivityPhase } from "../contracts/rpc.ts";
import type { ProcessHost } from "./owned-termination.ts";

export interface RpcChildProcess extends EventEmitter {
	stdin: NodeJS.WritableStream | null;
	stdout: NodeJS.ReadableStream | null;
	stderr: NodeJS.ReadableStream | null;
	pid?: number;
	killed?: boolean;
	exitCode?: number | null;
	kill(signal?: NodeJS.Signals | number): boolean;
}

export interface SpawnRpcOptions {
	command: string;
	args: string[];
	cwd: string;
	env: Record<string, string | undefined>;
}

export type SpawnRpcFn = (options: SpawnRpcOptions) => RpcChildProcess;

export interface RpcResponse {
	id?: string;
	type: "response";
	command: string;
	success: boolean;
	data?: Record<string, unknown>;
	error?: string;
}

export interface RpcLiveSnapshot {
	turns: number;
	phase: SubagentActivityPhase;
	toolName?: string;
	scope?: string;
	usage?: RunUsage;
	activitySummary?: ChildActivitySummary;
	sessionFile?: string;
	sessionId?: string;
}

export interface RpcSettledPayload {
	status: "completed" | "failed";
	output: string;
	error?: string;
	stopReason?: string;
	provider?: string;
	model?: string;
	usage?: RunUsage;
	activitySummary?: ChildActivitySummary;
	sessionFile?: string;
	/** Trusted supervisor evidence for UCE-08 recovery classification. */
	failure?: RunFailureMetadata;
}

export interface RpcWorkerUiHooks {
	onWorkerUiPromptStart?: (info: {
		runId: string;
		requestId: string;
		method: string;
		title?: string;
	}) => void | Promise<void>;
	onWorkerUiPromptEnd?: (info: {
		runId: string;
		requestId: string;
		method: string;
	}) => void | Promise<void>;
}

export interface RpcSupervisorOptions {
	runId: string;
	runDir: string;
	command: string;
	args: string[];
	cwd: string;
	env: Record<string, string | undefined>;
	role?: string;
	initialPrompt: string;
	maxTurns?: number;
	spawnRpc?: SpawnRpcFn;
	/** Trusted parent launch identity for this worker; never derived from worker input. */
	launchRecord?: WorkerLaunchRecord;
	/**
	 * Connected parent policy/UI authorization channel for worker grants.
	 * Absence fails protected worker authorization closed without forwarding a
	 * generic prompt (see worker-authorization.ts for parent integration notes).
	 */
	authorizeWorker?: WorkerAuthorizationHandler;
	/** Connected parent policy channel for live worker policy version sync. */
	syncWorkerPolicy?: WorkerPolicySyncHandler;
	getCtx?: () => ExtensionContext | undefined;
	isShuttingDown?: () => boolean;
	uiHooks?: RpcWorkerUiHooks;
	terminateGraceMs?: number;
	/** Test seam for detached process ownership; defaults to OS process APIs. */
	processHost?: ProcessHost;
	/** Test seam that enables detached ownership with an injected spawnRpc. */
	detachedProcessGroup?: boolean;
	/** Surfaces cleanup that could not be verified/completed rather than claiming success. */
	onCleanupIncomplete?: (info: CleanupIncompleteInfo) => void;
	/** Fires once when worker/process-group cleanup has finished (successfully or incomplete). */
	onCleanupComplete?: (info: CleanupCompleteInfo) => void;
	onState?: (state: { sessionFile?: string; sessionId?: string }) => void | Promise<void>;
	onSnapshot?: (snapshot: RpcLiveSnapshot) => void | Promise<void>;
	onStreamEvent?: (event: RpcStreamEvent) => void;
	onSettled?: (payload: RpcSettledPayload) => void | Promise<void>;
	onInterrupted?: (info: { stopReason?: string; usage?: RunUsage; activitySummary?: ChildActivitySummary }) => void | Promise<void>;
	onUnexpectedExit?: (info: {
		code: number | null;
		signal: NodeJS.Signals | null;
		stderrTail: string;
		usage?: RunUsage;
		activitySummary?: ChildActivitySummary;
		/** Trusted supervisor evidence for UCE-08 recovery classification. */
		failure?: RunFailureMetadata;
	}) => void | Promise<void>;
}

export interface CleanupIncompleteInfo {
	runId: string;
	phase: "terminate" | "reap" | "exit-cleanup" | "delayed-kill";
	signal?: NodeJS.Signals;
	reason: string;
	pids: number[];
}

export interface CleanupCompleteInfo {
	runId: string;
	incomplete: boolean;
	reasons: string[];
	pids: number[];
}

export interface RpcWorkerHandle {
	readonly runId: string;
	readonly alive: boolean;
	steer(message: string): Promise<RpcResponse>;
	followUp(message: string): Promise<RpcResponse>;
	prompt(message: string): Promise<RpcResponse>;
	interrupt(): Promise<void>;
	cancel(): Promise<void>;
	getSnapshot(): RpcLiveSnapshot;
}
