// Public composition contracts for the parent extension and its tests.

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

import type { CapabilityRegistry, SkillRegistry, WorkerPolicySyncHandler } from "../../orchestrator/events.ts";
import type { ChildResult, DeliveryState, RunRecord, RunStatus } from "../domain/run.ts";
import type { PlanRecord } from "../plan.ts";
import type { ParentTakeoverHandler } from "../recovery.ts";
import type { RpcSupervisorOptions, RpcWorkerUiHooks, SpawnRpcFn } from "../rpc-supervisor.ts";
import type { WorkerAuthorizationHandler } from "../worker-authorization.ts";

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
