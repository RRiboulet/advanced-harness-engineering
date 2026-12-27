// RPC record/message handler: owns transient record state (turns via usage
// tracker, phase/tool visibility, last assistant/error, interrupt pending).
// Terminal outcomes are reported to the settlement/lifecycle callback owners.

import type { RunFailureMetadata } from "../recovery.ts";
import type { RpcUsageTracker } from "./usage-tracker.ts";
import type { FailureState } from "./failure-state.ts";
import type { StreamJournal } from "./stream-journal.ts";
import type { RpcTransport } from "./jsonl-transport.ts";
import type { createChildActivityTracker } from "./activity-tracker.ts";
import { isRecord, extractToolScope } from "./record-values.ts";
import { DEFAULT_TERMINATE_GRACE_MS } from "./process-lifetime.ts";

export interface MessageHandlerDeps {
	maxTurns?: number;
	terminateGraceMs?: number;
	transport: Pick<RpcTransport, "sendCommand" | "resolveResponse">;
	journal: Pick<StreamJournal, "appendRawRecord">;
	usageTracker: RpcUsageTracker;
	activityTracker: ReturnType<typeof createChildActivityTracker>;
	failureState: FailureState;
	notifySnapshot: () => void;
	enqueueUiRequest: (record: Record<string, unknown>) => void;
	isClosed: () => boolean;
	isAlive: () => boolean;
	flushStreamWrites: () => Promise<void>;
	onInterruptSettled: (info: {
		stopReason?: string;
		usage?: ReturnType<RpcUsageTracker["getLatestUsage"]>;
		activitySummary?: ReturnType<typeof createChildActivityTracker>["getSummary"] extends () => infer R ? R : never;
	}) => Promise<void> | void;
	claimSettlement: () => boolean;
	startAgentSettlement: (source: {
		aborted: boolean;
		lastAssistant?: Record<string, unknown>;
		lastAgentError?: string;
		maxTurnsExceeded: boolean;
	}) => void;
	settleFailed: (info: { error: string; failure: RunFailureMetadata }) => void;
}

export interface RpcMessageHandler {
	handleRecord(rawRecord: Record<string, unknown>): void;
	getSnapshotBase(): {
		turns: number;
		phase: "starting" | "active" | "waiting" | "done";
		toolName?: string;
		scope?: string;
	};
	resetPromptState(): void;
	beginInterrupt(): void;
	cancelInterrupt(): void;
	isInterruptPending(): boolean;
	awaitInterruptSettlement(): Promise<void>;
	markFailedSettlement(): void;
}

export function createMessageHandler(deps: MessageHandlerDeps): RpcMessageHandler {
	let interruptPending = false;
	let interruptSettlement: Promise<void> = Promise.resolve();
	let maxTurnsExceeded = false;
	let phase: "starting" | "active" | "waiting" | "done" = "starting";
	let activeToolName: string | undefined;
	let activeScope: string | undefined;
	let lastAssistant: Record<string, unknown> | undefined;
	let lastAgentError: string | undefined;

	const armMaxTurnsAbort = (): void => {
		if (maxTurnsExceeded || deps.isClosed()) return;
		maxTurnsExceeded = true;
		const graceMs = deps.terminateGraceMs ?? DEFAULT_TERMINATE_GRACE_MS;
		void deps.transport.sendCommand({ type: "abort" }, graceMs).catch(() => undefined);
		const timer = setTimeout(() => {
			if (deps.isClosed() || !deps.isAlive()) return;
			deps.settleFailed({
				error: `Subagent exceeded maxTurns ceiling (${deps.maxTurns} turns) and was aborted.`,
				failure: deps.failureState.snapshot({
					phase: "settled",
					aborted: true,
					maxTurnsExceeded: true,
					stopReason: "aborted",
				}),
			});
		}, graceMs);
		timer.unref?.();
	};

	const handleRecord = (rawRecord: Record<string, unknown>): void => {
		const record = deps.journal.appendRawRecord(rawRecord);
		if (!record) return;
		const type = typeof record.type === "string" ? record.type : "";

		if (type === "response") {
			deps.transport.resolveResponse(record);
			return;
		}

		if (type === "extension_ui_request") {
			deps.enqueueUiRequest(record);
			return;
		}

		if (type === "agent_start") {
			phase = "active";
			deps.notifySnapshot();
			return;
		}

		if (type === "turn_start") {
			const turns = deps.usageTracker.incrementTurns();
			phase = "active";
			activeToolName = undefined;
			activeScope = undefined;
			deps.notifySnapshot();
			const maxTurns = deps.maxTurns;
			if (
				typeof maxTurns === "number" &&
				Number.isInteger(maxTurns) &&
				maxTurns >= 1 &&
				turns > maxTurns &&
				!maxTurnsExceeded
			) {
				armMaxTurnsAbort();
			}
			return;
		}

		if (type === "turn_end") {
			const maxTurns = deps.maxTurns;
			const turns = deps.usageTracker.getTurns();
			if (
				typeof maxTurns === "number" &&
				Number.isInteger(maxTurns) &&
				maxTurns >= 1 &&
				turns >= maxTurns &&
				!maxTurnsExceeded &&
				!deps.isClosed()
			) {
				const toolResults = Array.isArray(record.toolResults) ? record.toolResults : [];
				const msg = isRecord(record.message) ? record.message : undefined;
				const stopReason = typeof msg?.stopReason === "string" ? msg.stopReason : undefined;
				if (toolResults.length > 0 || stopReason === "toolUse") {
					armMaxTurnsAbort();
				}
			}
			return;
		}

		if (type === "message_update") {
			deps.usageTracker.recordMessageUpdate(record.usage);
			deps.notifySnapshot();
			return;
		}

		if (type === "message_end") {
			const message = isRecord(record.message) ? record.message : undefined;
			if (message && message.role === "assistant") {
				lastAssistant = message;
				deps.usageTracker.recordAssistantMessage(message);
			} else if (message?.role === "toolResult") {
				deps.usageTracker.recordNestedUsage(
					message.usage,
					message.toolCallId ?? record.toolCallId,
					message.toolCallId ?? record.toolCallId,
					true,
				);
			}
			deps.notifySnapshot();
			return;
		}

		if (type === "usage" && record.kind === "advisor") {
			const advisorId = record.id ?? record.usageId;
			deps.usageTracker.recordNestedUsage(
				record.usage,
				typeof advisorId === "string" && advisorId ? `advisor:${advisorId}` : undefined,
				undefined,
				false,
				"advisor usage",
				true,
			);
			return;
		}

		if (type === "tool_execution_start") {
			phase = "active";
			activeToolName = typeof record.toolName === "string" ? record.toolName : undefined;
			deps.failureState.noteToolStart(activeToolName);
			activeScope = extractToolScope(record.args);
			deps.activityTracker.onStart({
				toolCallId: record.toolCallId,
				toolName: record.toolName,
				args: record.args,
			});
			deps.notifySnapshot();
			return;
		}

		if (type === "tool_execution_end") {
			const toolName = typeof record.toolName === "string" ? record.toolName : activeToolName;
			deps.failureState.noteToolEnd(toolName, record.isError === true);
			const resultUsage = isRecord(record.result) ? record.result.usage : undefined;
			deps.usageTracker.recordNestedUsage(record.usage ?? resultUsage, record.toolCallId, record.parentToolCallId);
			deps.activityTracker.onEnd({
				toolCallId: record.toolCallId,
				toolName: record.toolName,
				isError: record.isError,
				args: record.args,
				result: record.result,
			});
			phase = "active";
			activeToolName = undefined;
			activeScope = undefined;
			deps.notifySnapshot();
			return;
		}

		if (type === "agent_end") {
			const willRetry = Boolean(record.willRetry);
			if (!willRetry && Array.isArray(record.messages)) {
				for (let i = record.messages.length - 1; i >= 0; i--) {
					const m = record.messages[i];
					if (isRecord(m) && m.role === "assistant") {
						lastAssistant = m;
						if (m.stopReason === "error" && typeof m.errorMessage === "string") {
							lastAgentError = m.errorMessage;
						}
						break;
					}
				}
			}
			return;
		}

		if (type === "agent_settled") {
			if (deps.isClosed()) return;
			const aborted = Boolean(record.aborted);
			if (interruptPending) {
				interruptPending = false;
				phase = "waiting";
				activeToolName = undefined;
				activeScope = undefined;
				const stopReason = typeof lastAssistant?.stopReason === "string" ? lastAssistant.stopReason : undefined;
				lastAssistant = undefined;
				lastAgentError = undefined;
				deps.notifySnapshot();
				interruptSettlement = deps
					.flushStreamWrites()
					.then(async () => {
						await deps.onInterruptSettled({
							stopReason,
							usage: deps.usageTracker.getLatestUsage(),
							activitySummary: deps.activityTracker.getSummary(),
						});
					})
					.catch(() => undefined);
				return;
			}

			if (!deps.claimSettlement()) return;
			phase = "done";
			activeToolName = undefined;
			activeScope = undefined;
			deps.startAgentSettlement({
				aborted,
				lastAssistant,
				lastAgentError,
				maxTurnsExceeded,
			});
		}
	};

	return {
		handleRecord,
		getSnapshotBase() {
			return {
				turns: deps.usageTracker.getTurns(),
				phase,
				...(activeToolName ? { toolName: activeToolName } : {}),
				...(activeScope ? { scope: activeScope } : {}),
			};
		},
		resetPromptState() {
			lastAssistant = undefined;
			lastAgentError = undefined;
		},
		beginInterrupt() {
			interruptPending = true;
		},
		cancelInterrupt() {
			interruptPending = false;
		},
		isInterruptPending: () => interruptPending,
		awaitInterruptSettlement: () => interruptSettlement,
		markFailedSettlement() {
			phase = "done";
			activeToolName = undefined;
			activeScope = undefined;
		},
	};
}
