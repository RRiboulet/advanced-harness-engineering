// Concrete worker launch execution for one admitted run.
//
// Composes the RPC worker transport with the immutable launch decision, child
// argv/environment, worker handle attachment and launch failure settlement.
// Queue admission stays in scheduler.ts and run preparation stays in
// run-preparation.ts; this owner only submits the prepared launch.

import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import {
	requestWorkerPolicySync,
	type WorkerPolicySyncHandler,
} from "../../orchestrator/events.ts";
import { CHILD_ENV, resolveWorkerExtensionPlan } from "../configuration.ts";
import { buildWorkerBriefFromDecision, serializeWorkerLaunchRecord } from "../worker-authorization.ts";
import {
	buildWorkerLaunchRecordFromDecision,
	requestWorkerAuthorization,
	type WorkerAuthorizationHandler,
} from "../worker-authorization.ts";
import { workerBriefMatchesDecision } from "../domain/worker-launch.ts";
import type { RunRecord } from "../domain/run.ts";
import {
	buildChildRpcPiArgs,
	getPiInvocationParts,
	resolveChildExtensionPath,
} from "../handoff.ts";
import type { RunLifecycleService } from "../lifecycle.ts";
import type { NotificationOwner } from "../notifications.ts";
import { buildChildTaskPrompt } from "../report.ts";
import type { RpcWorkerTransportHandlers } from "../rpc/worker-transport.ts";
import { createRpcWorkerTransport } from "../rpc/worker-transport.ts";
import type {
	RpcSupervisorOptions,
	RpcWorkerUiHooks,
	SpawnRpcFn,
} from "../rpc-supervisor.ts";
import { MAX_TURNS_ENV } from "../turn-budget.ts";
import { WORKER_LAUNCH_ENV } from "../worker-authorization.ts";
import { sanitizeSkills } from "../worker-options.ts";
import type { WorkerOwner } from "../worker-owner.ts";
import type { RunPreparer } from "./run-preparation.ts";

const EXTENSION_PATH = fileURLToPath(new URL("../index.ts", import.meta.url));

export interface RunLaunchExecutorOptions {
	pi: ExtensionAPI;
	spawnRpc: SpawnRpcFn;
	processHost?: RpcSupervisorOptions["processHost"];
	detachedProcessGroup?: RpcSupervisorOptions["detachedProcessGroup"];
	authorizeWorker?: WorkerAuthorizationHandler;
	syncWorkerPolicy?: WorkerPolicySyncHandler;
	uiHooks: RpcWorkerUiHooks;
	getSessionContext(): ExtensionContext | undefined;
	isShuttingDown(): boolean;
	getActiveTools(): readonly string[];
	preparation: RunPreparer;
	workerOwner: WorkerOwner;
	lifecycle: RunLifecycleService;
	notifications: NotificationOwner;
	persist(): Promise<void>;
	cancelBeforeLaunch(run: RunRecord): Promise<void>;
	markRunFailed(
		run: RunRecord,
		message: string,
		failure?: import("../recovery.ts").RunFailureMetadata,
	): Promise<void>;
	getHandlers(run: RunRecord): RpcWorkerTransportHandlers;
}

export interface RunLaunchExecutor {
	launchRun(run: RunRecord): Promise<void>;
}

export function createRunLaunchExecutor(options: RunLaunchExecutorOptions): RunLaunchExecutor {
	const workerTransport = createRpcWorkerTransport({
		spawnRpc: options.spawnRpc,
		...(options.processHost !== undefined ? { processHost: options.processHost } : {}),
		...(options.detachedProcessGroup !== undefined
			? { detachedProcessGroup: options.detachedProcessGroup }
			: {}),
		authorizeWorker: (info, ctx) => {
			if (options.authorizeWorker) return options.authorizeWorker(info, ctx);
			return requestWorkerAuthorization(options.pi, info, ctx);
		},
		syncWorkerPolicy: (info, ctx) => {
			if (options.syncWorkerPolicy) return options.syncWorkerPolicy(info, ctx);
			return requestWorkerPolicySync(options.pi, info, ctx);
		},
		getCtx: () => options.getSessionContext(),
		isShuttingDown: () => options.isShuttingDown(),
		uiHooks: options.uiHooks,
	});

	const launchRun = async (run: RunRecord): Promise<void> => {
		try {
			if (run.status === "cancelled") return;
			if (options.isShuttingDown()) {
				await options.cancelBeforeLaunch(run);
				return;
			}
			if (!run.workerBrief) throw new Error("Worker brief is missing; refusing to launch without one.");

			const childExtensionPath = resolveChildExtensionPath(run.cwd, EXTENSION_PATH, run.trusted);
			const extensionPlan = resolveWorkerExtensionPlan(childExtensionPath, process.env, { cwd: run.cwd });
			const extraExtensions = extensionPlan.extensions;
			for (const diagnostic of extensionPlan.diagnostics) {
				console.warn(`[subagent] ${diagnostic}`);
				options.notifications.notifyOperationalWarning(diagnostic);
			}
			const launchContext = options.getSessionContext();
			if (!launchContext) {
				throw new Error("No parent session context is available for the trusted worker launch record.");
			}
			const activeTools = options.getActiveTools();
			const launchDecision = options.preparation.consumeLaunchDecision(run, launchContext, activeTools);
			const launchRecord = buildWorkerLaunchRecordFromDecision(launchDecision);
			if (run.status === "cancelled") return;
			if (options.isShuttingDown()) {
				await options.cancelBeforeLaunch(run);
				return;
			}
			if (!workerBriefMatchesDecision(run.workerBrief, launchDecision)) {
				run.workerBrief = buildWorkerBriefFromDecision(launchDecision);
				await options.preparation.writeBrief(run, launchContext, activeTools);
				// The brief rewrite awaits filesystem writes; cancellation or shutdown can
				// arrive in that window and must win before the child is spawned.
				if (run.status === "cancelled") return;
				if (options.isShuttingDown()) {
					await options.cancelBeforeLaunch(run);
					return;
				}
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

			const handle = workerTransport.start({
				runId: run.id,
				runDir: run.runDir,
				command: piArgs[0]!,
				args: piArgs.slice(1),
				cwd: run.cwd,
				env: childEnv,
				...(run.role ? { role: run.role } : {}),
				initialPrompt,
				...(run.maxTurns !== undefined ? { maxTurns: run.maxTurns } : {}),
				launchRecord,
				handlers: options.getHandlers(run),
			});

			if (!options.lifecycle.isWaitComplete(run)) {
				options.workerOwner.attach(run.id, handle);
				options.lifecycle.start(run);
				run.startedAt = Date.now();
				await options.persist();
			} else {
				await handle.cancel().catch(() => undefined);
			}
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			const handle = options.workerOwner.detach(run.id);
			if (handle) {
				await handle.cancel().catch(() => undefined);
			}
			const nonRetryable = Boolean(
				error && typeof error === "object" && (error as { workerNonRetryable?: unknown }).workerNonRetryable === true,
			);
			const launchUnavailable =
				Boolean(error && typeof error === "object" && (error as { workerLaunchUnavailable?: unknown }).workerLaunchUnavailable === true);
			await options.markRunFailed(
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

	return { launchRun };
}
