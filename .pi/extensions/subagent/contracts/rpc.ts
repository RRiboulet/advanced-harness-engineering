// RPC transport/message contracts shared by the RPC supervisor and read-only
// presentation consumers. The supervisor owns live transport and settlement;
// this module owns only the serializable contract types.

export type SubagentActivityPhase = "starting" | "active" | "waiting" | "done";
export type SubagentActivityScope = "agent" | "provider" | "streaming" | "tool";

export interface RpcStreamEvent {
	runId: string;
	ts: number;
	seq?: number;
	record: Record<string, unknown>;
}
