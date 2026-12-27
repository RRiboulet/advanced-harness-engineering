// Per-worker stream journal: validates record envelopes, suppresses fragmented
// streaming secrets, assigns sequence/timestamps, notifies observers and drains
// sanitized records to stream.jsonl.

import { appendFile } from "node:fs/promises";

import { redactSecrets, sanitizeStructuredValue } from "../../orchestrator/events.ts";
import type { RpcStreamEvent } from "../contracts/rpc.ts";
import { isRecord } from "./record-values.ts";

export interface StreamJournal {
	appendRawRecord(raw: Record<string, unknown>): Record<string, unknown> | null;
	flush(): Promise<void>;
}

export function createStreamJournal(input: {
	streamPath: string;
	runId: string;
	onStreamEvent?: (event: RpcStreamEvent) => void;
	now?: () => number;
}): StreamJournal {
	const now = input.now ?? Date.now;
	let streamSeq = 0;
	let pendingStreamLines: string[] = [];
	let streamDrainPromise: Promise<void> | null = null;
	const streamingDeltas = new Map<string, { raw: string; unsafe: boolean }>();

	const scheduleStreamDrain = (): Promise<void> => {
		if (!streamDrainPromise) {
			streamDrainPromise = (async () => {
				try {
					while (pendingStreamLines.length > 0) {
						const batch = pendingStreamLines.join("");
						pendingStreamLines = [];
						await appendFile(input.streamPath, batch, "utf8").catch(() => undefined);
					}
				} finally {
					streamDrainPromise = null;
					if (pendingStreamLines.length > 0) {
						void scheduleStreamDrain();
					}
				}
			})();
		}
		return streamDrainPromise;
	};

	const flush = async (): Promise<void> => {
		while (pendingStreamLines.length > 0 || streamDrainPromise !== null) {
			await scheduleStreamDrain();
		}
	};

	const sanitizeStreamingText = (text: string): string => {
		const redacted = redactSecrets(text);
		return redacted
			.replace(
				/\b(?:sk-[A-Za-z0-9_-]*|gh[pousr]_[A-Za-z0-9]*|github_pat_[A-Za-z0-9_]*|AKIA[0-9A-Z]*|xox[baprs]-[A-Za-z0-9-]*|Bearer\s+[A-Za-z0-9._~+/=-]+|Basic\s+[A-Za-z0-9+/=]+)/giu,
				(match) => {
					if (/^bearer\s/iu.test(match)) return "Bearer [redacted]";
					if (/^basic\s/iu.test(match)) return "Basic [redacted]";
					return "[redacted]";
				},
			)
			.replace(/([A-Za-z][A-Za-z0-9+.-]*:\/\/)[^\s/@]*:[^\s/@]*/gu, "$1[redacted]");
	};

	const normalizeRecordEnvelope = (
		raw: Record<string, unknown>,
	): Record<string, unknown> | null => {
		const rawType = typeof raw.type === "string" ? raw.type.trim() : "";
		if (!rawType) return null;
		const { ts: _ignoredTs, seq: _ignoredSeq, ...rest } = raw;
		const record: Record<string, unknown> = { ...rest, type: rawType };
		if (rawType === "turn_start" || rawType === "message_end" || rawType === "agent_settled") {
			streamingDeltas.clear();
		}
		if (record.type !== "message_update") return record;
		const event = isRecord(record.assistantMessageEvent) ? record.assistantMessageEvent : undefined;
		if (!event || typeof event.type !== "string" || !event.type.endsWith("_delta")) return record;
		const streamKey = event.type;
		const state = streamingDeltas.get(streamKey) ?? { raw: "", unsafe: false };
		state.raw += typeof event.delta === "string" ? event.delta : "";
		if (sanitizeStreamingText(state.raw) !== state.raw) state.unsafe = true;
		streamingDeltas.set(streamKey, state);
		if (state.unsafe) {
			// Focused streaming deltas can split a credential across records. Suppress
			// the raw fragment here and let the sanitized complete message_end render.
			const { delta: _delta, partial: _partial, ...safeEvent } = event;
			return { ...record, assistantMessageEvent: safeEvent };
		}
		return record;
	};

	const appendStreamRecord = (record: Record<string, unknown>): void => {
		const ts = now();
		const seq = ++streamSeq;
		const sanitized = sanitizeStructuredValue({ ts, seq, ...record });
		const safeRecord = isRecord(sanitized) ? { ...sanitized, ts, seq } : { ts, seq };
		input.onStreamEvent?.({ runId: input.runId, ts, seq, record: safeRecord });
		pendingStreamLines.push(`${JSON.stringify(safeRecord)}\n`);
		void scheduleStreamDrain();
	};

	return {
		appendRawRecord(raw) {
			const record = normalizeRecordEnvelope(raw);
			if (!record) return null;
			appendStreamRecord(record);
			return record;
		},
		flush,
	};
}
