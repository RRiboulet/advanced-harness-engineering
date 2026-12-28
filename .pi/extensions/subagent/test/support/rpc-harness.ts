import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { RpcChildProcess, SpawnRpcOptions } from "../../rpc-supervisor.ts";

export interface FakeRpcChildOptions {
	sessionFile?: string;
	sessionId?: string;
	autoRespondGetState?: boolean;
	autoRespondPrompt?: boolean;
	autoRespondAbort?: boolean;
}

export class FakeRpcChild extends EventEmitter implements RpcChildProcess {
	readonly stdin = new PassThrough();
	readonly stdout = new PassThrough();
	readonly stderr = new PassThrough();
	pid = 42000 + Math.floor(Math.random() * 1000);
	killed = false;
	exitCode: number | null = null;
	readonly commands: Record<string, unknown>[] = [];
	readonly uiResponses: Record<string, unknown>[] = [];
	readonly killSignals: (NodeJS.Signals | number | undefined)[] = [];
	private stdinBuffer = "";
	private readonly opts: FakeRpcChildOptions;

	constructor(opts: FakeRpcChildOptions = {}) {
		super();
		this.opts = {
			sessionFile: opts.sessionFile ?? "/tmp/fake-session.jsonl",
			sessionId: opts.sessionId ?? "fake-session-id",
			autoRespondGetState: opts.autoRespondGetState ?? true,
			autoRespondPrompt: opts.autoRespondPrompt ?? true,
			autoRespondAbort: opts.autoRespondAbort ?? true,
		};

		this.stdin.setEncoding("utf8");
		this.stdin.on("data", (chunk: string) => {
			this.stdinBuffer += chunk;
			while (true) {
				const nl = this.stdinBuffer.indexOf("\n");
				if (nl === -1) break;
				let line = this.stdinBuffer.slice(0, nl);
				this.stdinBuffer = this.stdinBuffer.slice(nl + 1);
				if (line.endsWith("\r")) line = line.slice(0, -1);
				if (!line.trim()) continue;
				const parsed = JSON.parse(line) as Record<string, unknown>;
				if (parsed.type === "extension_ui_response") {
					this.uiResponses.push(parsed);
					this.emit("ui_response", parsed);
				} else {
					this.commands.push(parsed);
					this.emit("command", parsed);
					this.handleDefaultCommand(parsed);
				}
			}
		});

		this.stdin.on("end", () => {
			this.emit("stdin_closed");
		});
	}

	private handleDefaultCommand(cmd: Record<string, unknown>): void {
		const id = typeof cmd.id === "string" ? cmd.id : undefined;
		if (cmd.type === "get_state" && this.opts.autoRespondGetState) {
			this.emitRecord({
				...(id ? { id } : {}),
				type: "response",
				command: "get_state",
				success: true,
				data: {
					sessionFile: this.opts.sessionFile,
					sessionId: this.opts.sessionId,
					isStreaming: false,
					isCompacting: false,
				},
			});
		} else if (cmd.type === "prompt" && this.opts.autoRespondPrompt) {
			this.emitRecord({
				...(id ? { id } : {}),
				type: "response",
				command: "prompt",
				success: true,
				data: { disposition: "started" },
			});
		} else if (
			(cmd.type === "steer" ||
				cmd.type === "follow_up" ||
				cmd.type === "clear_queue" ||
				(cmd.type === "abort" && this.opts.autoRespondAbort)) &&
			id
		) {
			this.emitRecord({
				id,
				type: "response",
				command: cmd.type,
				success: true,
				...(cmd.type === "clear_queue" ? { data: { steering: [], followUp: [] } } : {}),
				...(cmd.type === "steer" || cmd.type === "follow_up" ? { data: { disposition: "queued" } } : {}),
			});
		}
	}

	emitRecord(record: Record<string, unknown>): void {
		this.stdout.write(`${JSON.stringify(record)}\n`);
	}

	emitRawStdout(text: string): void {
		this.stdout.write(text);
	}

	emitStderr(text: string): void {
		this.stderr.write(text);
	}

	exitWith(code: number | null, signal: NodeJS.Signals | null = null): void {
		this.exitCode = code;
		this.stdout.end();
		this.stderr.end();
		this.emit("exit", code, signal);
		this.emit("close", code, signal);
	}

	kill(signal?: NodeJS.Signals | number): boolean {
		this.killed = true;
		this.killSignals.push(signal);
		this.emit("killed", signal);
		return true;
	}
}

export interface SpawnedRpcCall {
	options: SpawnRpcOptions;
	child: FakeRpcChild;
}

export function createFakeRpcSpawner(configure?: (child: FakeRpcChild, options: SpawnRpcOptions) => void): {
	spawnRpc: (options: SpawnRpcOptions) => RpcChildProcess;
	spawned: SpawnedRpcCall[];
} {
	const spawned: SpawnedRpcCall[] = [];
	const spawnRpc = (options: SpawnRpcOptions): RpcChildProcess => {
		const child = new FakeRpcChild();
		spawned.push({ options, child });
		configure?.(child, options);
		return child;
	};
	return { spawnRpc, spawned };
}
