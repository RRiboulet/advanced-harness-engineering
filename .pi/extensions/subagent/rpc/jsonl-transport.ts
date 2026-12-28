// JSONL transport for a worker RPC child: strict LF framing (never readline,
// which splits on U+2028/U+2029), stdin command writes and pending-command
// correlation/timeouts. It owns no run state and no process lifetime decisions.

import { StringDecoder } from "node:string_decoder";

import type { RpcChildProcess, RpcResponse } from "./messages.ts";
import { isRecord } from "./record-values.ts";

export const DEFAULT_COMMAND_TIMEOUT_MS = 15_000;
export const MAX_STDOUT_LINE_BYTES = 4 * 1024 * 1024;

export interface JsonlRecordParser {
	write(chunk: Buffer | string): void;
	end(): void;
}

export function createJsonlRecordParser(
	onRecord: (record: Record<string, unknown>) => void,
	options: { maxLineBytes?: number } = {},
): JsonlRecordParser {
	const maxLineBytes = options.maxLineBytes ?? MAX_STDOUT_LINE_BYTES;
	const decoder = new StringDecoder("utf8");
	let stdoutBuffer = "";
	let discardingOversizedLine = false;
	const processText = (text: string): void => {
		if (discardingOversizedLine) {
			const nl = text.indexOf("\n");
			if (nl === -1) return;
			discardingOversizedLine = false;
			stdoutBuffer = text.slice(nl + 1);
		} else {
			stdoutBuffer += text;
		}
		while (true) {
			const nl = stdoutBuffer.indexOf("\n");
			if (nl === -1) {
				if (stdoutBuffer.length > maxLineBytes) {
					stdoutBuffer = "";
					discardingOversizedLine = true;
				}
				break;
			}
			let line = stdoutBuffer.slice(0, nl);
			stdoutBuffer = stdoutBuffer.slice(nl + 1);
			if (line.length > maxLineBytes) continue;
			if (line.endsWith("\r")) line = line.slice(0, -1);
			if (!line.trim()) continue;
			try {
				const parsed = JSON.parse(line);
				if (isRecord(parsed)) onRecord(parsed);
			} catch {
				// Ignore malformed JSONL lines gracefully
			}
		}
	};
	return {
		write(chunk: Buffer | string): void {
			const text = typeof chunk === "string" ? chunk : decoder.write(chunk);
			if (text) processText(text);
		},
		end(): void {
			const tail = decoder.end();
			if (tail) processText(tail);
			if (stdoutBuffer.trim()) processText("\n");
		},
	};
}

export interface RpcTransport {
	write(payload: Record<string, unknown>): boolean;
	sendCommand(command: Record<string, unknown>, timeoutMs?: number): Promise<RpcResponse>;
	resolveResponse(record: Record<string, unknown>): void;
	rejectPending(error: Error): void;
	dispose(): void;
}

export function createRpcTransport(input: {
	child: RpcChildProcess;
	isAlive: () => boolean;
	onRecord: (record: Record<string, unknown>) => void;
	commandTimeoutMs?: number;
}): RpcTransport {
	const { child, isAlive, onRecord } = input;
	const commandTimeoutMs = input.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
	child.stdin?.on("error", () => {
		/* ignore EPIPE on fast-exiting child */
	});
	let reqSeq = 0;
	const pendingCommands = new Map<
		string,
		{ resolve: (response: RpcResponse) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }
	>();

	const write = (payload: Record<string, unknown>): boolean => {
		if (!isAlive() || !child.stdin || (child.stdin as { destroyed?: boolean }).destroyed) return false;
		try {
			child.stdin.write(`${JSON.stringify(payload)}\n`);
			return true;
		} catch {
			return false;
		}
	};

	const sendCommand = (
		command: Record<string, unknown>,
		timeoutMs = commandTimeoutMs,
	): Promise<RpcResponse> => {
		const id = `rpc-${++reqSeq}`;
		return new Promise<RpcResponse>((resolve, reject) => {
			const timer = setTimeout(() => {
				pendingCommands.delete(id);
				reject(new Error(`RPC command ${String(command.type)} timed out after ${timeoutMs}ms`));
			}, timeoutMs);
			timer.unref?.();
			pendingCommands.set(id, { resolve, reject, timer });
			if (!write({ id, ...command })) {
				clearTimeout(timer);
				pendingCommands.delete(id);
				reject(new Error(`RPC child stdin is closed for command ${String(command.type)}`));
			}
		});
	};

	const resolveResponse = (record: Record<string, unknown>): void => {
		if (record.type !== "response") return;
		const id = typeof record.id === "string" ? record.id : undefined;
		if (!id || !pendingCommands.has(id)) return;
		const pending = pendingCommands.get(id)!;
		pendingCommands.delete(id);
		clearTimeout(pending.timer);
		pending.resolve(record as unknown as RpcResponse);
	};

	const rejectPending = (error: Error): void => {
		for (const [id, pending] of pendingCommands.entries()) {
			clearTimeout(pending.timer);
			pending.reject(error);
			pendingCommands.delete(id);
		}
	};

	const parser = createJsonlRecordParser(onRecord);
	const onData = (chunk: Buffer | string): void => {
		parser.write(chunk);
	};
	const onEnd = (): void => {
		parser.end();
	};
	child.stdout?.on("data", onData);
	child.stdout?.on("end", onEnd);

	return {
		write,
		sendCommand,
		resolveResponse,
		rejectPending,
		dispose() {
			child.stdout?.off("data", onData);
			child.stdout?.off("end", onEnd);
		},
	};
}
