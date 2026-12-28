// Concrete RPC worker-transport adapter.
//
// Wraps `startRpcWorker` behind a narrow per-request interface: launch inputs
// plus per-run event handlers. Scheduling and plan execution receive only the
// higher-level domain `WorkerTransport` contract and never import this module;
// `index.ts` composes it when preparing a concrete worker launch.

import {
	startRpcWorker,
	type RpcSupervisorOptions,
	type RpcWorkerHandle,
	type SpawnRpcFn,
} from "../rpc-supervisor.ts";

export type RpcWorkerTransportConfig = Pick<
	RpcSupervisorOptions,
	| "processHost"
	| "detachedProcessGroup"
	| "authorizeWorker"
	| "syncWorkerPolicy"
	| "getCtx"
	| "isShuttingDown"
	| "uiHooks"
> & { spawnRpc: SpawnRpcFn };

export type RpcWorkerTransportHandlers = Pick<
	RpcSupervisorOptions,
	| "onCleanupIncomplete"
	| "onState"
	| "onSnapshot"
	| "onStreamEvent"
	| "onSettled"
	| "onInterrupted"
	| "onUnexpectedExit"
>;

export type RpcWorkerTransportRequest = Pick<
	RpcSupervisorOptions,
	| "runId"
	| "runDir"
	| "command"
	| "args"
	| "cwd"
	| "env"
	| "role"
	| "initialPrompt"
	| "maxTurns"
	| "launchRecord"
> & { handlers: RpcWorkerTransportHandlers };

export interface RpcWorkerTransport {
	start(request: RpcWorkerTransportRequest): RpcWorkerHandle;
}

export function createRpcWorkerTransport(config: RpcWorkerTransportConfig): RpcWorkerTransport {
	return {
		start(request) {
			const { handlers, ...launch } = request;
			return startRpcWorker({
				...config,
				...launch,
				...handlers,
			});
		},
	};
}
