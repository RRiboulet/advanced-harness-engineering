// Compatibility entry point for the RPC worker supervisor.
//
// The responsibilities now live behind small cohesive owners under `rpc/`:
// message contracts, JSONL transport/framing, stream journal, activity
// tracking/summary, usage tracking, failure metadata, worker security and UI
// channels, process lifetime, message handling, settlement and coordination.
// Public imports keep their original paths and shapes.

export type { RpcStreamEvent, SubagentActivityPhase, SubagentActivityScope } from "./contracts/rpc.ts";
export type {
	CleanupCompleteInfo,
	CleanupIncompleteInfo,
	RpcChildProcess,
	RpcLiveSnapshot,
	RpcResponse,
	RpcSettledPayload,
	RpcSupervisorOptions,
	RpcWorkerHandle,
	RpcWorkerUiHooks,
	SpawnRpcFn,
	SpawnRpcOptions,
} from "./rpc/messages.ts";
export { defaultSpawnRpc } from "./rpc/process-lifetime.ts";
export { createChildActivityTracker } from "./rpc/activity-tracker.ts";
export { clampUiPromptText } from "./rpc/ui-prompt-bridge.ts";
export { startRpcWorker } from "./rpc/worker-coordinator.ts";
