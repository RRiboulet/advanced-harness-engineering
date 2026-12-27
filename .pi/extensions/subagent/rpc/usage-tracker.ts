// RPC usage accounting owner: assistant/nested contributions, aggregate
// replacement, message_update previews and turn count. Pure state, no I/O.

import { createUsageAccumulator, sumUsage as addRunUsage, usageFromProvider, type RunUsage } from "../usage.ts";
import { isRecord, parseRpcUsage } from "./record-values.ts";

export interface RpcUsageTracker {
	getTurns(): number;
	incrementTurns(): number;
	recordAssistantMessage(message: Record<string, unknown>): void;
	recordMessageUpdate(rawUsage: unknown): void;
	recordNestedUsage(
		raw: unknown,
		key?: unknown,
		parentToolCallId?: unknown,
		aggregate?: boolean,
		label?: string,
		includeMissing?: boolean,
	): void;
	getLatestUsage(): RunUsage | undefined;
	getCompletedUsage(): RunUsage | undefined;
}

export function createRpcUsageTracker(input: {
	notifySnapshot?: () => void;
} = {}): RpcUsageTracker {
	let turns = 0;
	const assistantUsageContributions: Array<{ raw: unknown; label: string }> = [];
	let completedUsage: RunUsage | undefined;
	let latestUsage: RunUsage | undefined;
	const nestedUsageContributions = new Map<
		string,
		{ parentCallId: string; raw: unknown; label: string; missingObservation: boolean }
	>();
	const nestedAggregateCallIds = new Set<string>();
	let anonymousNestedUsageSeq = 0;

	const addUsage = (base: RunUsage | undefined, delta: RunUsage, totalTurns: number): RunUsage => {
		// Both inputs came from usageFromProvider, so the result is defined.
		return addRunUsage(base, delta, totalTurns)!;
	};

	const recomputeCompletedUsage = (): void => {
		const accumulator = createUsageAccumulator();
		for (const contribution of assistantUsageContributions) {
			accumulator.add(contribution.raw, false, contribution.label);
		}
		for (const contribution of nestedUsageContributions.values()) {
			accumulator.add(contribution.raw, false, contribution.label);
			if (contribution.missingObservation && isRecord(contribution.raw)) {
				// Keep a replayed missing observation as a diagnostic without
				// replacing the known usage already associated with this identity.
				accumulator.add(undefined, false, contribution.label);
			}
		}
		completedUsage = accumulator.sawUsage || accumulator.hasWarnings ? accumulator.finish() : undefined;
		if (completedUsage) completedUsage.turns = turns;
		latestUsage = completedUsage ? { ...completedUsage } : undefined;
	};

	return {
		getTurns: () => turns,
		incrementTurns() {
			turns += 1;
			return turns;
		},
		recordAssistantMessage(message) {
			assistantUsageContributions.push({ raw: message.usage, label: "assistant usage" });
			recomputeCompletedUsage();
		},
		recordMessageUpdate(rawUsage) {
			const parsedUsage = parseRpcUsage(rawUsage, turns);
			if (parsedUsage) latestUsage = addUsage(completedUsage, parsedUsage, turns);
		},
		recordNestedUsage(
			raw,
			key,
			parentToolCallId,
			aggregate = false,
			label = "provider usage",
			includeMissing = false,
		) {
			if (!includeMissing && !isRecord(raw)) return;
			const suppliedKey = typeof key === "string" && key.length > 0 ? key : undefined;
			const suppliedParent = typeof parentToolCallId === "string" && parentToolCallId.length > 0
				? parentToolCallId
				: suppliedKey;
			const parentCallId = suppliedParent ?? `anonymous-${++anonymousNestedUsageSeq}`;
			const contributionKey = suppliedKey ?? `anonymous-${anonymousNestedUsageSeq}`;
			if (!aggregate && nestedAggregateCallIds.has(parentCallId)) return;
			if (aggregate && suppliedKey) {
				// A top-level toolResult contains the sum of all nested calls beneath
				// it. Replace their live estimates with that aggregate; adding both
				// would bill the same nested model work twice.
				for (const [candidateKey, contribution] of nestedUsageContributions) {
					if (contribution.parentCallId === suppliedKey) nestedUsageContributions.delete(candidateKey);
				}
				nestedAggregateCallIds.add(suppliedKey);
			}
			const previous = nestedUsageContributions.get(contributionKey);
			const missingObservation = includeMissing && !isRecord(raw);
			nestedUsageContributions.set(contributionKey, {
				parentCallId,
				raw: missingObservation && previous && isRecord(previous.raw) ? previous.raw : raw,
				label,
				missingObservation: Boolean(previous?.missingObservation || missingObservation),
			});
			recomputeCompletedUsage();
			input.notifySnapshot?.();
		},
		getLatestUsage: () => latestUsage,
		getCompletedUsage: () => completedUsage,
	};
}
