// Composition entry point for the subagent extension.
//
// Parent registration/runtime lives in bootstrap/parent.ts and child
// registration in bootstrap/child.ts; this file only selects the compatible
// registration path and re-exports the public compatibility surface. Vendor
// attribution and local patch invariants live with the parent runtime.

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { resolveSubagentWaitRef } from "../orchestrator/events.ts";
import { registerChildExtension } from "./bootstrap/child.ts";
import {
	registerParentExtension,
	type SubagentExtensionDeps,
	type SubagentTestHooks,
} from "./bootstrap/parent.ts";
import { isChildLaunchEnvironment } from "./configuration.ts";
import type { ChildResult, DeliveryState, RunRecord, RunStatus } from "./domain/run.ts";
import { defaultSpawnRpc } from "./rpc-supervisor.ts";
import { ATTACH_FLAG, attachFlagValue, attachToSubagentAndExit } from "./runtime/helpers.ts";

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

export { __test__ } from "./composition/compatibility.ts";
export { getRoleBaselineSkills } from "./worker-options.ts";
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
export {
	applyMaxTurnsMargin,
	createTurnBudgetGuard,
	MAX_TURNS_ENV,
	parseChildMaxTurnsEnv,
	SUBAGENT_MAX_TURNS_MARGIN,
} from "./turn-budget.ts";
export type { SubagentExtensionDeps, SubagentTestHooks };
export type { ChildResult, DeliveryState, RunRecord, RunStatus };
