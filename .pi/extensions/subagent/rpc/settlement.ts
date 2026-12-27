// RPC settlement gate and outcome payload construction.
//
// The gate guarantees a worker reports at most one terminal outcome after
// cancellation. The supervisor hands that outcome to the parent lifecycle
// service through onSettled/onUnexpectedExit/onInterrupted and never mutates
// RunRecord.status itself.

import type { ChildActivitySummary } from "../../orchestrator/events.ts";
import { redactSecrets } from "../../orchestrator/events.ts";
import { extractTextFromContent } from "../../orchestrator/skipped-tests.ts";
import { sanitizeReportTextPreservingFindings } from "../report.ts";
import type { RpcSettledPayload } from "./messages.ts";
import type { RunFailureMetadata } from "../recovery.ts";
import type { RunUsage } from "../usage.ts";

export interface SettlementGate {
	readonly settled: boolean;
	readonly cancelled: boolean;
	isClosed(): boolean;
	claim(): boolean;
	cancel(): void;
}

export function createSettlementGate(): SettlementGate {
	let settled = false;
	let cancelled = false;
	return {
		get settled() {
			return settled;
		},
		get cancelled() {
			return cancelled;
		},
		isClosed: () => settled || cancelled,
		claim() {
			if (settled || cancelled) return false;
			settled = true;
			return true;
		},
		cancel() {
			cancelled = true;
			settled = true;
		},
	};
}

export function buildAgentSettlement(input: {
	aborted: boolean;
	lastAssistant?: Record<string, unknown>;
	lastAgentError?: string;
	maxTurnsExceeded: boolean;
	maxTurns?: number;
	usage?: RunUsage;
	activitySummary?: ChildActivitySummary;
	sessionFile?: string;
	failureMetadata: (overrides?: Partial<RunFailureMetadata>) => RunFailureMetadata;
}): RpcSettledPayload {
	const { aborted, lastAssistant, lastAgentError, maxTurnsExceeded, maxTurns } = input;
	const stopReason = typeof lastAssistant?.stopReason === "string" ? lastAssistant.stopReason : undefined;
	const assistantError =
		typeof lastAssistant?.errorMessage === "string"
			? redactSecrets(lastAssistant.errorMessage)
			: lastAgentError
				? redactSecrets(lastAgentError)
				: undefined;
	const output = sanitizeReportTextPreservingFindings(
		lastAssistant ? extractTextFromContent(lastAssistant.content) : "",
		redactSecrets,
	);
	const failed =
		maxTurnsExceeded ||
		aborted ||
		!lastAssistant ||
		stopReason === "error" ||
		stopReason === "aborted";
	const maxTurnsError = maxTurnsExceeded
		? `Subagent exceeded maxTurns ceiling (${maxTurns} turns) and was aborted.`
		: undefined;
	return {
		status: failed ? "failed" : "completed",
		output,
		...(failed
			? {
					error:
						maxTurnsError ??
						assistantError ??
						(aborted
							? "Subagent run was aborted."
							: !lastAssistant
								? "Subagent exited without an assistant response."
								: "Subagent run failed."),
					failure: input.failureMetadata({
						phase: "settled",
						...(stopReason ? { stopReason } : {}),
						aborted,
						...(maxTurnsExceeded ? { maxTurnsExceeded: true } : {}),
					}),
				}
			: {}),
		...(stopReason ? { stopReason } : {}),
		...(typeof lastAssistant?.provider === "string" ? { provider: lastAssistant.provider } : {}),
		...(typeof lastAssistant?.model === "string" ? { model: lastAssistant.model } : {}),
		...(input.usage ? { usage: input.usage } : {}),
		...(input.activitySummary ? { activitySummary: input.activitySummary } : {}),
		...(input.sessionFile ? { sessionFile: input.sessionFile } : {}),
	};
}
