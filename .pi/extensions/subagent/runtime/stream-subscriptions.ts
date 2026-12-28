// Per-run RPC stream subscriptions for the live inspector and stream observers.
//
// Owns one listener set per run id for a parent runtime instance. Publishing
// iterates a snapshot so a listener that unsubscribes during delivery cannot
// skip another listener; removing the last listener deletes the run entry.

import type { RpcStreamEvent } from "../contracts/rpc.ts";

export type RunStreamListener = (event: RpcStreamEvent) => void;

export interface RunStreamSubscriptions {
	subscribe(runId: string, listener: RunStreamListener): () => void;
	publish(runId: string, event: RpcStreamEvent): void;
}

export function createRunStreamSubscriptions(): RunStreamSubscriptions {
	const subscribers = new Map<string, Set<RunStreamListener>>();
	return {
		subscribe(runId, listener) {
			let set = subscribers.get(runId);
			if (!set) {
				set = new Set();
				subscribers.set(runId, set);
			}
			set.add(listener);
			return () => {
				set?.delete(listener);
				if (set?.size === 0) subscribers.delete(runId);
			};
		},
		publish(runId, event) {
			const set = subscribers.get(runId);
			if (!set) return;
			for (const listener of [...set]) listener(event);
		},
	};
}
