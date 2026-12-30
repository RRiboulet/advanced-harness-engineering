// Behaviour pin for the `todo` tool's result shapes.
//
// Risk covered: the six id-taking actions (get/update/append/delete/claim/
// release) each used to spell out the same guard/validate/`existsSync`/
// error-shape block by hand. The cleanup folded them into `resolveExistingTodo`
// + `todoToolResult` + `todoToolError`, and a refactor of ~250 lines of tool
// plumbing is exactly the kind that is "obviously" behaviour-preserving until a
// string changes. The expected text and `details` below are the PRE-refactor
// values, written out rather than produced by the new helpers, so this file
// fails if the collapse altered an output.
//
// The not-found test deliberately pins an inconsistency: `get`/`update`/`append`
// store the terse "not found" in `details.error` while the text carries the full
// message, and `delete`/`claim`/`release` store the full message in both. That is
// what the code did. Harmonising it is a separate, deliberate change, and this
// assertion is what forces it to be deliberate.
//
// todos.ts used to be unloadable under node's strip-only loader (a TypeScript
// parameter property), which is why it had no unit test at all. That syntax is
// gone, so this file imports the real factory and drives the real `execute`.
// extension-load.test.ts now lists todos.ts too, pinning the strict-ESM load.

import assert from "node:assert/strict";
import { fork, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, readlinkSync } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

const SESSION_ID = "todos-tool-test";

type ToolResult = {
	content: { type: string; text: string }[];
	details: Record<string, unknown>;
};

type Call = (
	label: string,
	params: Record<string, unknown>,
) => Promise<{ text: string; details: Record<string, unknown> }>;

type TodoHarnessOptions = {
	hasUI?: boolean;
	confirm?: (title: string, message: string) => Promise<boolean> | boolean;
	sessionId?: string;
};

type TodoHarness = {
	dir: string;
	events: { channel: string; payload: unknown }[];
	fire: (event: string, ...args: unknown[]) => Promise<void>;
};

/**
 * Boot the real `todo` tool against a throwaway PI_TODO_PATH directory and hand
 * `fn` a caller. The extension factory is called, not the helpers directly, so
 * the test exercises the same `execute` switch the agent hits.
 */
async function withTodoTool<T>(
	fn: (call: Call, harness: TodoHarness) => Promise<T>,
	options: TodoHarnessOptions = {},
): Promise<T> {
	const todosDir = await mkdtemp(path.join(tmpdir(), "todos-tool-test-"));
	const previousTodoPath = process.env.PI_TODO_PATH;
	process.env.PI_TODO_PATH = todosDir;
	try {
		let definition: { execute: (...args: unknown[]) => Promise<ToolResult> } | undefined;
		const handlers = new Map<string, Array<(...args: unknown[]) => unknown>>();
		const events: { channel: string; payload: unknown }[] = [];
		const pi = {
			on: (event: string, handler: (...args: unknown[]) => unknown) => {
				const list = handlers.get(event) ?? [];
				list.push(handler);
				handlers.set(event, list);
			},
			events: {
				emit: (channel: string, payload: unknown) => {
					events.push({ channel, payload });
				},
			},
			registerTool: (tool: { name: string; execute: (...args: unknown[]) => Promise<ToolResult> }) => {
				if (tool.name === "todo") definition = tool;
			},
			registerCommand: () => undefined,
		};
		todosExtension(pi as never);
		assert.ok(definition, "the todo tool must be registered");

		const sessionId = options.sessionId ?? SESSION_ID;
		const ctx = {
			cwd: process.cwd(),
			hasUI: options.hasUI ?? false,
			ui: {
				confirm: async (title: string, message: string) => {
					if (!options.confirm) return false;
					return options.confirm(title, message);
				},
				notify: () => undefined,
			},
			sessionManager: {
				getSessionId: () => sessionId,
				getSessionFile: () => path.join(todosDir, `${sessionId}.jsonl`),
			},
		};
		const call: Call = async (label, params) => {
			const result = await definition!.execute(`call-${label}`, params, undefined, undefined, ctx);
			return { text: result.content[0]?.text ?? "", details: result.details ?? {} };
		};
		const fire = async (event: string, ...args: unknown[]) => {
			for (const handler of handlers.get(event) ?? []) {
				await handler(...args);
			}
		};
		return await fn(call, { dir: todosDir, events, fire });
	} finally {
		if (previousTodoPath === undefined) delete process.env.PI_TODO_PATH;
		else process.env.PI_TODO_PATH = previousTodoPath;
		await rm(todosDir, { recursive: true, force: true });
	}
}

/** A pid this test spawned that has already exited. `kill(pid, 0)` is ESRCH. */
async function deadPid(): Promise<number> {
	const child = spawn(process.execPath, ["-e", "process.exit(0)"], { stdio: "ignore" });
	await new Promise<void>((resolve, reject) => {
		child.once("exit", () => resolve());
		child.once("error", reject);
	});
	assert.ok(child.pid, "spawned child has a pid");
	await assert.rejects(async () => process.kill(child.pid!, 0), (error: NodeJS.ErrnoException) => error.code === "ESRCH");
	return child.pid;
}

async function writeLock(
	dir: string,
	id: string,
	info: Record<string, unknown>,
	mtimeMs?: number,
): Promise<string> {
	const lockPath = path.join(dir, `${id}.lock`);
	await writeFile(lockPath, JSON.stringify(info, null, 2));
	if (mtimeMs !== undefined) {
		const when = new Date(mtimeMs);
		await utimes(lockPath, when, when);
	}
	return lockPath;
}

function lockCtx(dir: string, sessionId: string) {
	return {
		hasUI: false,
		sessionManager: {
			getSessionId: () => sessionId,
			getSessionFile: () => path.join(dir, `${sessionId}.jsonl`),
		},
	};
}

const STALE_MS = 31 * 60 * 1000;
const TODOS_CHILD_HELPER = path.join(path.dirname(fileURLToPath(import.meta.url)), "todos-child.ts");

// Importing `todos.ts` pulls in `@earendil-works/pi-coding-agent`, `pi-ai`,
// `pi-tui` and `typebox`; evaluating those UI-only packages takes ~1.9 s per
// process on this host, and each isolated child used to pay that cost. This
// file drives the tool's execute path, locks and GC and never renders the
// `/todos` UI, so the test process and its children receive tiny module stubs
// for those packages. The real `todos.ts` module is still loaded and executed
// everywhere; its strict-ESM linkage against the real packages stays pinned by
// `extension-load.test.ts`. Children also share a Node compile cache. Child
// startup drops from ~1.9 s to ~0.1 s once the cache is warm.
const CHILD_UI_STUBS: Record<string, string> = {
	"@earendil-works/pi-coding-agent": `
		export class DynamicBorder { constructor(...args) { this.args = args; } }
		export function copyToClipboard() {}
		export function getMarkdownTheme() { return {}; }
		export function keyHint(_id, fallback) { return fallback ?? ""; }
	`,
	"@earendil-works/pi-ai": `
		export function StringEnum(values, options) { return { type: "string", enum: values, ...options }; }
	`,
	"typebox": `
		const schema = (type) => (options) => ({ type, ...options });
		export const Type = {
			Object: (properties) => ({ type: "object", properties }),
			Optional: (value) => value,
			String: schema("string"),
			Array: (items) => ({ type: "array", items }),
			Boolean: schema("boolean"),
		};
	`,
	"@earendil-works/pi-tui": `
		export class Container {
			addChild(child) {}
			clear() {}
		}
		export class Input {
			focused = false;
			onSubmit = () => {};
			setValue() {}
			getValue() { return ""; }
			handleInput() {}
		}
		export class Markdown { constructor(...args) { this.args = args; } }
		export class SelectList { constructor(...args) { this.args = args; } handleInput() {} }
		export class Spacer { constructor(...args) { this.args = args; } }
		export class Text { constructor(text) { this.text = text; } setText(text) { this.text = text; } }
		export const Key = { ctrlShift: () => "", left: "", right: "" };
		export const fuzzyMatch = () => null;
		export const matchesKey = () => false;
		export const truncateToWidth = (value, width) => String(value).slice(0, Number(width) || 0);
		export const visibleWidth = (value) => String(value).length;
	`,
};

const CHILD_PRELOAD_SOURCE = `
import { registerHooks } from "node:module";
const stubs = ${JSON.stringify(CHILD_UI_STUBS)};
const urls = Object.fromEntries(
	Object.entries(stubs).map(([specifier, source]) => [
		specifier,
		"data:text/javascript," + encodeURIComponent(source),
	]),
);
registerHooks({
	resolve(specifier, context, nextResolve) {
		const url = urls[specifier];
		if (url) return { url, shortCircuit: true };
		return nextResolve(specifier, context);
	},
});
`;
const CHILD_PRELOAD_URL = `data:text/javascript,${encodeURIComponent(CHILD_PRELOAD_SOURCE)}`;
const CHILD_COMPILE_CACHE_DIR = await mkdtemp(path.join(tmpdir(), "todos-tool-compile-cache-"));
after(async () => {
	await rm(CHILD_COMPILE_CACHE_DIR, { recursive: true, force: true });
});

function installUiStubs(): void {
	const urls = Object.fromEntries(
		Object.entries(CHILD_UI_STUBS).map(([specifier, source]) => [
			specifier,
			`data:text/javascript,${encodeURIComponent(source)}`,
		]),
	);
	registerHooks({
		resolve(specifier, context, nextResolve) {
			const url = urls[specifier];
			if (url) return { url, shortCircuit: true };
			return nextResolve(specifier, context);
		},
	});
}
installUiStubs();
const { default: todosExtension, __test__ } = await import("../../todos.ts");
const { wrapDisplayLines } = await import("../../orchestrator/provenance.ts");

interface TodoChildCallResult {
	text: string;
	details: Record<string, any>;
}

// Startup includes fork, Node boot and importing/registering the extension, so
// it gets its own load-tolerant bound. Result, barrier and cleanup waits keep
// separate bounds; failure tests shorten them explicitly instead of relying on
// wall-clock timing. Result timers start only when a result is awaited so an
// intentional barrier cannot consume an unrelated mutation deadline.
const STARTUP_TIMEOUT_MS = 30_000;
const IPC_TIMEOUT_MS = 30_000;
const MUTATION_TIMEOUT_MS = 30_000;
const CLEANUP_TIMEOUT_MS = 10_000;

type TodoChildOptions = {
	readyTimeoutMs?: number;
	ipcTimeoutMs?: number;
	mutationTimeoutMs?: number;
	cleanupTimeoutMs?: number;
	networkNamespace?: boolean;
};

type WaitOptions = {
	timeoutMs?: number;
	phase?: string;
	consume?: boolean;
};

type CallOptions = {
	timeoutMs?: number;
	phase?: string;
};

type ChildError = Error & {
	phase?: string;
	childPid?: number | undefined;
	stderr?: string;
	exitCode?: number | null;
	exitSignal?: NodeJS.Signals | null;
};

class TodoChildToolError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "TodoChildToolError";
	}
}

type ChildWaiter = {
	predicate: (message: Record<string, any>) => boolean;
	label: string;
	phase: string;
	consume: boolean;
	resolve: (message: Record<string, any>) => void;
	reject: (error: Error) => void;
	timer: NodeJS.Timeout;
};

type ExitWaiter = {
	resolve: (result: { code: number | null; signal: NodeJS.Signals | null }) => void;
	reject: (error: Error) => void;
	timer: NodeJS.Timeout;
};

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function combineWithCleanup(original: unknown, cleanup: unknown): AggregateError {
	const originalError = original instanceof Error ? original : new Error(String(original));
	const cleanupError = cleanup instanceof Error ? cleanup : new Error(String(cleanup));
	return new AggregateError(
		[originalError, cleanupError],
		`${originalError.message}; cleanup also failed: ${cleanupError.message}`,
	);
}

/** Parent half of the isolated todo writer used by the lock/mode/kill tests. */
class TodoChild {
	readonly child: ChildProcess;
	readonly messages: Record<string, any>[] = [];
	readonly events: { channel: string; payload: any }[] = [];
	readyInfo?: Record<string, any>;
	private readonly consumed = new Set<Record<string, any>>();
	private readonly waiters: ChildWaiter[] = [];
	private readonly exitWaiters: ExitWaiter[] = [];
	private readonly readyTimeoutMs: number;
	private readonly ipcTimeoutMs: number;
	private readonly mutationTimeoutMs: number;
	private readonly cleanupTimeoutMs: number;
	private stderr = "";
	private exitResult?: { code: number | null; signal: NodeJS.Signals | null };
	private childError?: Error;
	private seq = 0;

	constructor(config: Record<string, any>, options: TodoChildOptions = {}) {
		this.readyTimeoutMs = options.readyTimeoutMs ?? STARTUP_TIMEOUT_MS;
		this.ipcTimeoutMs = options.ipcTimeoutMs ?? IPC_TIMEOUT_MS;
		this.mutationTimeoutMs = options.mutationTimeoutMs ?? MUTATION_TIMEOUT_MS;
		this.cleanupTimeoutMs = options.cleanupTimeoutMs ?? CLEANUP_TIMEOUT_MS;
		const env: NodeJS.ProcessEnv = {
			...process.env,
			TODOS_CHILD_CONFIG: JSON.stringify(config),
			NODE_COMPILE_CACHE: CHILD_COMPILE_CACHE_DIR,
		};
		const inheritedNodeOptions = process.env.NODE_OPTIONS?.trim();
		env.NODE_OPTIONS = `${inheritedNodeOptions ? `${inheritedNodeOptions} ` : ""}--import=${CHILD_PRELOAD_URL}`;
		if (typeof config.todoDir === "string") env.PI_TODO_PATH = config.todoDir;
		const stdio: Array<"ignore" | "pipe" | "ipc"> = ["ignore", "ignore", "pipe", "ipc"];
		this.child = options.networkNamespace
			? spawn(
					"/usr/bin/unshare",
					["--user", "--net", "--", process.execPath, TODOS_CHILD_HELPER],
					{ env, stdio },
				)
			: fork(TODOS_CHILD_HELPER, [], { env, stdio });
		this.child.stderr?.on("data", (chunk) => {
			this.stderr += chunk.toString();
		});
		this.child.on("message", (raw) => {
			const message = raw as Record<string, any>;
			if (!message || typeof message !== "object") return;
			if (message.type === "event") {
				this.events.push({ channel: String(message.channel), payload: message.payload });
			}
			if (message.type === "ready") this.readyInfo = message;
			this.messages.push(message);
			for (const waiter of [...this.waiters]) {
				if (waiter.predicate(message)) {
					clearTimeout(waiter.timer);
					this.waiters.splice(this.waiters.indexOf(waiter), 1);
					if (waiter.consume) this.consumed.add(message);
					waiter.resolve(message);
				}
			}
		});
		this.child.on("error", (error) => {
			this.childError = error;
			this.rejectWaiters((waiter) =>
				this.makeError(waiter.phase, `todo child failed before ${waiter.label}: ${error.message}`),
			);
			this.rejectExitWaiters(() =>
				this.makeError("cleanup", `todo child failed before exit: ${error.message}`),
			);
		});
		this.child.on("exit", (code, signal) => {
			this.exitResult = { code, signal };
			this.rejectWaiters((waiter) =>
				this.makeError(waiter.phase, `todo child exited before ${waiter.label}`),
			);
			for (const waiter of [...this.exitWaiters]) {
				clearTimeout(waiter.timer);
				this.exitWaiters.splice(this.exitWaiters.indexOf(waiter), 1);
				waiter.resolve({ code, signal });
			}
		});
	}

	get exited(): boolean {
		return this.exitResult !== undefined;
	}

	get pid(): number | undefined {
		return this.child.pid;
	}

	private diagnostics(phase: string): string {
		let exit: string;
		if (this.exitResult) {
			const { code, signal } = this.exitResult;
			exit = code !== null ? `exit code ${code}` : signal !== null ? `exit signal ${signal}` : "exited";
		} else if (this.childError) {
			exit = `child error ${this.childError.message}`;
		} else {
			exit = "still running";
		}
		const stderr = this.stderr.trim();
		return `phase=${phase}; pid=${this.child.pid ?? "unknown"}; ${exit}; stderr=${stderr || "<empty>"}`;
	}

	private makeError(phase: string, message: string): Error {
		const error = new Error(`${message}; ${this.diagnostics(phase)}`) as ChildError;
		error.phase = phase;
		error.childPid = this.child.pid;
		error.stderr = this.stderr;
		error.exitCode = this.exitResult?.code ?? null;
		error.exitSignal = this.exitResult?.signal ?? null;
		return error;
	}

	private rejectWaiters(factory: (waiter: ChildWaiter) => Error): void {
		for (const waiter of [...this.waiters]) {
			clearTimeout(waiter.timer);
			this.waiters.splice(this.waiters.indexOf(waiter), 1);
			waiter.reject(factory(waiter));
		}
	}

	private rejectExitWaiters(factory: () => Error): void {
		for (const waiter of [...this.exitWaiters]) {
			clearTimeout(waiter.timer);
			this.exitWaiters.splice(this.exitWaiters.indexOf(waiter), 1);
			waiter.reject(factory());
		}
	}

	waitFor(
		predicate: (message: Record<string, any>) => boolean,
		label: string,
		options: WaitOptions | number = {},
	): Promise<Record<string, any>> {
		const opts = typeof options === "number" ? { timeoutMs: options } : options;
		const timeoutMs = opts.timeoutMs ?? this.ipcTimeoutMs;
		const phase = opts.phase ?? "IPC";
		const consume = opts.consume ?? true;
		const buffered = this.messages.find((message) => !this.consumed.has(message) && predicate(message));
		if (buffered) {
			if (consume) this.consumed.add(buffered);
			return Promise.resolve(buffered);
		}
		if (this.exitResult) {
			return Promise.reject(this.makeError(phase, `todo child exited before ${label}`));
		}
		if (this.childError) {
			return Promise.reject(
				this.makeError(phase, `todo child failed before ${label}: ${this.childError.message}`),
			);
		}
		return new Promise((resolve, reject) => {
			const waiter: ChildWaiter = {
				predicate,
				label,
				phase,
				consume,
				resolve,
				reject,
				timer: undefined as unknown as NodeJS.Timeout,
			};
			waiter.timer = setTimeout(() => {
				const index = this.waiters.indexOf(waiter);
				if (index >= 0) this.waiters.splice(index, 1);
				reject(this.makeError(phase, `todo child timed out after ${timeoutMs}ms waiting for ${label}`));
			}, timeoutMs);
			this.waiters.push(waiter);
		});
	}

	waitReady(options: { timeoutMs?: number } = {}): Promise<void> {
		return this.waitFor(
			(message) => message.type === "ready",
			"child ready",
			{ phase: "startup", timeoutMs: options.timeoutMs ?? this.readyTimeoutMs },
		).then(() => undefined);
	}

	send(message: Record<string, unknown>, phase = "IPC send"): void {
		if (this.exited || !this.child.connected || this.childError) {
			throw this.makeError(phase, "todo child IPC is closed");
		}
		try {
			this.child.send(message);
		} catch (error) {
			throw this.makeError(phase, `todo child IPC send failed: ${errorText(error)}`);
		}
	}

	release(blockId: string): void {
		this.send({ type: "release", blockId }, "barrier release");
	}

	beginCall(params: Record<string, unknown>): {
		id: string;
		result: (options?: CallOptions) => Promise<TodoChildCallResult>;
	} {
		const id = `call-${++this.seq}`;
		this.send({ type: "call", id, params }, "call send");
		return {
			id,
			result: (options: CallOptions = {}) => this.waitForResult(id, options),
		};
	}

	private async waitForResult(id: string, options: CallOptions): Promise<TodoChildCallResult> {
		const message = await this.waitFor(
			(item) => (item.type === "result" || item.type === "callError") && item.id === id,
			`result for ${id}`,
			{
				phase: options.phase ?? "mutation",
				timeoutMs: options.timeoutMs ?? this.mutationTimeoutMs,
			},
		);
		if (message.type === "callError") throw new TodoChildToolError(String(message.message));
		return {
			text: String(message.text ?? ""),
			details: (message.details ?? {}) as Record<string, any>,
		};
	}

	call(params: Record<string, unknown>, options: CallOptions = {}): Promise<TodoChildCallResult> {
		return this.beginCall(params).result(options);
	}

	waitForExit(
		timeoutMs = this.cleanupTimeoutMs,
		phase = "cleanup",
	): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
		if (this.exitResult) return Promise.resolve(this.exitResult);
		if (this.childError) {
			return Promise.reject(
				this.makeError(phase, `todo child failed before exit: ${this.childError.message}`),
			);
		}
		if (timeoutMs <= 0) {
			return Promise.reject(this.makeError(phase, `todo child did not exit within ${timeoutMs}ms`));
		}
		return new Promise((resolve, reject) => {
			const waiter: ExitWaiter = {
				resolve,
				reject,
				timer: undefined as unknown as NodeJS.Timeout,
			};
			waiter.timer = setTimeout(() => {
				const index = this.exitWaiters.indexOf(waiter);
				if (index >= 0) this.exitWaiters.splice(index, 1);
				reject(this.makeError(phase, `todo child did not exit within ${timeoutMs}ms`));
			}, timeoutMs);
			this.exitWaiters.push(waiter);
		});
	}

	async dispose(timeoutMs = this.cleanupTimeoutMs): Promise<void> {
		if (this.exited) return;
		try {
			const signaled = this.child.kill("SIGKILL");
			if (!signaled && !this.exited) throw new Error("kill(SIGKILL) returned false");
		} catch (error) {
			if (this.exited) return;
			throw this.makeError("cleanup", `todo child cleanup could not signal pid: ${errorText(error)}`);
		}
		try {
			await this.waitForExit(timeoutMs, "cleanup");
		} catch (error) {
			if (this.exited) return;
			throw error;
		}
	}
}

async function disposeAfterError(
	child: TodoChild,
	original: unknown,
	cleanupTimeoutMs?: number,
): Promise<never> {
	try {
		await child.dispose(cleanupTimeoutMs);
	} catch (cleanupError) {
		throw combineWithCleanup(original, cleanupError);
	}
	throw original;
}

async function spawnTodoChild(
	config: Record<string, any> = {},
	options: TodoChildOptions = {},
): Promise<TodoChild> {
	const child = new TodoChild(config, options);
	try {
		await child.waitReady();
		return child;
	} catch (error) {
		return disposeAfterError(child, error);
	}
}

type FixtureCleanupScope = {
	track: <T extends TodoChild>(child: T) => T;
	spawn: (config?: Record<string, any>, options?: TodoChildOptions) => Promise<TodoChild>;
	cleanup: (cleanup: () => Promise<unknown>) => void;
};

function combineFixtureFailures(original: unknown, failures: unknown[], hadOriginal: boolean): Error {
	const originalError = hadOriginal
		? original instanceof Error
			? original
			: new Error(String(original))
		: undefined;
	if (failures.length === 0) return originalError!;
	const cleanupErrors = failures.map((failure) =>
		failure instanceof Error ? failure : new Error(String(failure)),
	);
	const cleanupSummary = cleanupErrors.map((error) => error.message).join("; ");
	if (!originalError) {
		return new AggregateError(cleanupErrors, `fixture cleanup failed: ${cleanupSummary}`);
	}
	return new AggregateError(
		[originalError, ...cleanupErrors],
		`${originalError.message}; cleanup also failed: ${cleanupSummary}`,
	);
}

async function withFixtureCleanup<T>(body: (fixture: FixtureCleanupScope) => Promise<T>): Promise<T> {
	const children: TodoChild[] = [];
	const cleanups: Array<() => Promise<unknown>> = [];
	let result: T | undefined;
	let original: unknown;
	let failed = false;
	const track = <C extends TodoChild>(child: C): C => {
		children.push(child);
		return child;
	};
	try {
		result = await body({
			track,
			spawn: async (config, options) => track(await spawnTodoChild(config, options)),
			cleanup: (cleanup) => {
				cleanups.push(cleanup);
			},
		});
	} catch (error) {
		failed = true;
		original = error;
	}
	const failures: unknown[] = [];
	for (const outcome of await Promise.allSettled(children.map((child) => child.dispose()))) {
		if (outcome.status === "rejected") failures.push(outcome.reason);
	}
	for (const outcome of await Promise.allSettled(cleanups.map((cleanup) => cleanup()))) {
		if (outcome.status === "rejected") failures.push(outcome.reason);
	}
	if (failed || failures.length > 0) throw combineFixtureFailures(original, failures, failed);
	return result as T;
}

async function assertToolCallRejects(promise: Promise<unknown>, expected: RegExp): Promise<void> {
	await assert.rejects(promise, (error: unknown) => {
		assert.equal(
			(error as ChildError | undefined)?.phase,
			undefined,
			`a lifecycle error must not satisfy a product tool-error assertion: ${errorText(error)}`,
		);
		assert.ok(
			error instanceof TodoChildToolError,
			`expected a product tool error over IPC, got ${errorText(error)}`,
		);
		assert.match(error.message, expected);
		return true;
	});
}

function countOccurrences(haystack: string, needle: string): number {
	return haystack.split(needle).length - 1;
}

async function assertChildReaped(child: TodoChild): Promise<void> {
	assert.equal(child.exited, true, "the fixture child must have exited");
	const pid = child.pid;
	assert.ok(pid, "the fixture child has a pid");
	if (process.platform !== "win32") {
		await assert.rejects(
			async () => process.kill(pid, 0),
			(error: NodeJS.ErrnoException) => error.code === "ESRCH",
		);
	}
}

test("a child that exits before readiness fails promptly with phase, exit status and stderr", async () => {
	const dir = await mkdtemp(path.join(tmpdir(), "todos-child-exit-ready-"));
	try {
		await assert.rejects(
			() => spawnTodoChild({
				todoDir: dir,
				exitBeforeReady: { code: 23, stderr: "boom-before-ready\n" },
			}),
			(error: unknown) => {
				const message = error instanceof Error ? error.message : String(error);
				assert.match(message, /phase=startup/);
				assert.match(message, /exit code 23/);
				assert.match(message, /boom-before-ready/);
				assert.doesNotMatch(message, /timed out/);
				return true;
			},
		);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("a delayed but responsive child becomes ready after its startup barrier", async () => {
	const dir = await mkdtemp(path.join(tmpdir(), "todos-child-delayed-ready-"));
	let child: TodoChild | undefined;
	await withFixtureCleanup(async ({ track, cleanup }) => {
		cleanup(() => rm(dir, { recursive: true, force: true }));
		child = track(new TodoChild({ todoDir: dir, startupBarrier: true }, { readyTimeoutMs: 10_000 }));
		const barrier = await child.waitFor(
			(message) => message.type === "startupBarrier",
			"startup barrier",
			{ phase: "startup", timeoutMs: 10_000 },
		);
		assert.equal(
			child.messages.some((message) => message.type === "ready"),
			false,
			"the child must not report ready before the barrier is released",
		);
		const ready = child.waitReady();
		child.release(String(barrier.blockId));
		await ready;
		assert.equal(
			child.messages.some((message) => message.type === "ready"),
			true,
			"the child reports ready once the startup barrier is released",
		);
	});
	await assertChildReaped(child!);
});

test("a never-ready child fails within its bounded startup wait with diagnostics", async () => {
	const dir = await mkdtemp(path.join(tmpdir(), "todos-child-never-ready-"));
	let child: TodoChild | undefined;
	await withFixtureCleanup(async ({ track, cleanup }) => {
		cleanup(() => rm(dir, { recursive: true, force: true }));
		child = track(new TodoChild({ todoDir: dir, neverReady: true }));
		await child.waitFor(
			(message) => message.type === "neverReady",
			"never-ready fixture barrier",
			{ phase: "startup", timeoutMs: 10_000 },
		);
		await assert.rejects(
			() => child!.waitReady({ timeoutMs: 150 }),
			(error: unknown) => {
				const message = error instanceof Error ? error.message : String(error);
				assert.match(message, /phase=startup/);
				assert.match(message, /timed out after 150ms/);
				assert.match(message, /still running/);
				assert.match(message, /injected never-ready child/);
				return true;
			},
		);
		assert.equal(child.exited, false, "the never-ready child is only gone after cleanup");
	});
	await assertChildReaped(child!);
});

test("a cleanup failure is surfaced with the original error and still reaps the child", async () => {
	const dir = await mkdtemp(path.join(tmpdir(), "todos-child-cleanup-fail-"));
	const originalDispose = TodoChild.prototype.dispose;
	let disposed: TodoChild | undefined;
	await withFixtureCleanup(async ({ cleanup }) => {
		cleanup(async () => {
			TodoChild.prototype.dispose = originalDispose;
			await rm(dir, { recursive: true, force: true });
		});
		TodoChild.prototype.dispose = async function (timeoutMs) {
			disposed = this as TodoChild;
			await originalDispose.call(this, timeoutMs);
			throw new Error("injected startup cleanup failure");
		};
		await assert.rejects(
			() => spawnTodoChild({
				todoDir: dir,
				exitBeforeReady: { code: 23, stderr: "boom-before-cleanup\n" },
			}),
			(error: unknown) => {
				assert.ok(error instanceof AggregateError, "both failures are combined");
				assert.match(error.message, /exit code 23/);
				assert.match(error.message, /cleanup also failed: injected startup cleanup failure/);
				assert.equal(error.errors.length, 2);
				assert.match(String((error.errors[0] as Error).message), /phase=startup/);
				assert.match(String((error.errors[1] as Error).message), /injected startup cleanup failure/);
				return true;
			},
		);
		assert.ok(disposed, "the failed startup child was disposed");
		await assertChildReaped(disposed!);
	});
});

test("a first fixture cleanup failure still reaps its peer and retains the failed assertion", async () => {
	const dir = await mkdtemp(path.join(tmpdir(), "todos-cleanup-peers-"));
	let first: TodoChild | undefined;
	let second: TodoChild | undefined;
	try {
		await assert.rejects(
			() =>
				withFixtureCleanup(async ({ track, cleanup }) => {
					cleanup(() => rm(dir, { recursive: true, force: true }));
					first = track(new TodoChild({ todoDir: dir, neverReady: true }));
					second = track(new TodoChild({ todoDir: dir, neverReady: true }));
					await first.waitFor(
						(message) => message.type === "neverReady",
						"first never-ready barrier",
						{ phase: "startup", timeoutMs: 10_000 },
					);
					await second.waitFor(
						(message) => message.type === "neverReady",
						"second never-ready barrier",
						{ phase: "startup", timeoutMs: 10_000 },
					);
					const realDispose = first.dispose.bind(first);
					first.dispose = async () => {
						await realDispose();
						throw new Error("injected first cleanup failure");
					};
					assert.fail("primary assertion failure");
				}),
			(error: unknown) => {
				assert.ok(error instanceof AggregateError, "primary and cleanup failures are combined");
				assert.equal(error.errors.length, 2);
				assert.match(error.message, /primary assertion failure/);
				assert.match(error.message, /cleanup also failed: injected first cleanup failure/);
				assert.equal((error.errors[0] as Error).name, "AssertionError");
				assert.match(String((error.errors[0] as Error).message), /primary assertion failure/);
				assert.match(String((error.errors[1] as Error).message), /injected first cleanup failure/);
				return true;
			},
		);
		await assertChildReaped(first!);
		await assertChildReaped(second!);
	} finally {
		await Promise.allSettled([
			first?.dispose(),
			second?.dispose(),
			rm(dir, { recursive: true, force: true }),
		]);
	}
});

test("a product tool-error assertion rejects a matching lifecycle timeout", async () => {
	const dir = await mkdtemp(path.join(tmpdir(), "todos-negative-false-positive-"));
	await withFixtureCleanup(async ({ spawn, cleanup }) => {
		cleanup(() => rm(dir, { recursive: true, force: true }));
		const id = "deadbeef";
		await writeFile(path.join(dir, `${id}.md`), todoSeed(id, "base"), "utf8");
		const child = await spawn({ todoDir: dir, beforeRenameBlock: true });
		await assert.rejects(
			() =>
				assertToolCallRejects(
					child.call(
						{ action: "append", id, body: "must-not-run" },
						{ phase: "guard failure", timeoutMs: 100 },
					),
					/guard|coordination/i,
				),
			(error: unknown) => {
				const message = errorText(error);
				assert.match(message, /lifecycle error must not satisfy a product tool-error assertion/);
				assert.match(message, /phase=guard failure/);
				assert.match(message, /timed out after 100ms/);
				return true;
			},
		);
	});
});

function todoSeed(id: string, body: string): string {
	return `${JSON.stringify(
		{ id, title: "seed", tags: [], status: "open", created_at: "2026-01-01T00:00:00.000Z" },
		null,
		2,
	)}\n\n${body}\n`;
}

const ACTIONS = ["get", "update", "append", "delete", "claim", "release"] as const;

/**
 * Pin a success result's exact key set, not just the fields a test happens to
 * read: an extra key (a stray `error`, say) or a dropped `todo` would otherwise
 * pass every other assertion here.
 */
function assertSuccess(details: Record<string, unknown>, action: string): void {
	assert.deepEqual(Object.keys(details).sort(), ["action", "todo"], `${action}: success details keys`);
	assert.equal(details.action, action, `${action}: success details action`);
}

test("every id-taking action reports a missing id identically", async () => {
	await withTodoTool(async (call) => {
		for (const action of ACTIONS) {
			const { text, details } = await call(action, { action });
			assert.equal(text, "Error: id required", `${action}: content text`);
			assert.deepEqual(details, { action, error: "id required" }, `${action}: details`);
		}
	});
});

test("every id-taking action reports a malformed id identically", async () => {
	await withTodoTool(async (call) => {
		const message = "Invalid todo id. Expected TODO-<hex>.";
		for (const action of ACTIONS) {
			const { text, details } = await call(action, { action, id: "not-hex" });
			assert.equal(text, message, `${action}: content text`);
			assert.deepEqual(details, { action, error: message }, `${action}: details`);
		}
	});
});

test("not-found text is shared; details.error keeps each action's historical shape", async () => {
	await withTodoTool(async (call) => {
		const full = "Todo TODO-deadbeef not found";
		for (const action of ACTIONS) {
			const { text, details } = await call(action, { action, id: "deadbeef" });
			assert.equal(text, full, `${action}: content text`);
			const terse = action === "get" || action === "update" || action === "append";
			assert.deepEqual(details, { action, error: terse ? "not found" : full }, `${action}: details`);
		}
	});
});

test("not-found keeps the id case each action always echoed", async () => {
	// The one place the six actions do NOT agree. get/update/append/delete resolve
	// the id in the tool itself, which lower-cases it; claim/release hand the raw
	// id to a module mutator whose message preserves the caller's case. That is
	// the pre-refactor behaviour and the reason those mutators were left alone:
	// folding them onto `resolveExistingTodo` would lower-case their messages.
	await withTodoTool(async (call) => {
		for (const action of ACTIONS) {
			const { text } = await call(action, { action, id: "DEADBEEF" });
			const preservesCase = action === "claim" || action === "release";
			assert.equal(
				text,
				preservesCase ? "Todo TODO-DEADBEEF not found" : "Todo TODO-deadbeef not found",
				`${action}: content text`,
			);
		}
	});
});

test("create without a title reports the title guard", async () => {
	await withTodoTool(async (call) => {
		const { text, details } = await call("create", { action: "create" });
		assert.equal(text, "Error: title required");
		assert.deepEqual(details, { action: "create", error: "title required" });
	});
});

test("a created todo round-trips through the success shapes unchanged", async () => {
	await withTodoTool(async (call) => {
		const created = await call("create", { action: "create", title: "Ship it", tags: ["x"], body: "first" });
		assertSuccess(created.details, "create");
		assert.match(created.text, /"id": "TODO-[a-f0-9]{8}"/, "agent-facing text uses the TODO- prefix");
		const createdTodo = created.details.todo as { id: string };
		assert.match(createdTodo.id, /^[a-f0-9]{8}$/, "details carry the raw id");

		const got = await call("get", { action: "get", id: createdTodo.id });
		assertSuccess(got.details, "get");
		const gotTodo = got.details.todo as { id: string; title: string; body: string };
		assert.equal(gotTodo.id, createdTodo.id, "get returns the todo create wrote");
		assert.equal(gotTodo.title, "Ship it");
		// create hands back the in-memory body ("first"); get re-parses the file,
		// whose body carries the serializer's trailing newline. Compare the text.
		assert.equal(gotTodo.body.trim(), "first");

		const updated = await call("update", { action: "update", id: createdTodo.id, title: "Ship it well" });
		assertSuccess(updated.details, "update");
		assert.match(updated.text, /"title": "Ship it well"/);

		const appended = await call("append", { action: "append", id: createdTodo.id, body: "more" });
		assertSuccess(appended.details, "append");
		assert.match(appended.text, /"body": "first\\n\\nmore/, "append keeps the original text and adds the new");

		const claimed = await call("claim", { action: "claim", id: createdTodo.id });
		assertSuccess(claimed.details, "claim");
		assert.equal((claimed.details.todo as { assigned_to_session?: string }).assigned_to_session, SESSION_ID);

		const released = await call("release", { action: "release", id: createdTodo.id });
		assertSuccess(released.details, "release");
		assert.equal((released.details.todo as { assigned_to_session?: string }).assigned_to_session, undefined);

		const deleted = await call("delete", { action: "delete", id: createdTodo.id });
		assertSuccess(deleted.details, "delete");

		const gone = await call("get", { action: "get", id: createdTodo.id });
		assert.deepEqual(gone.details, { action: "get", error: "not found" });
	});
});

test("a dead owner's lock is acquired without a confirm, including non-interactive", async () => {
	const pid = await deadPid();
	let confirmed = false;
	await withTodoTool(
		async (call, { dir }) => {
			const created = await call("create", { action: "create", title: "held by a dead pid" });
			const id = (created.details.todo as { id: string }).id;
			await writeLock(dir, id, {
				id,
				pid,
				token: "dead-owner",
				session: "other-session.jsonl",
				created_at: new Date().toISOString(),
			});
			const updated = await call("update", { action: "update", id, title: "reclaimed" });
			assertSuccess(updated.details, "update");
			assert.equal((updated.details.todo as { title: string }).title, "reclaimed");
			assert.equal(confirmed, false, "a dead pid is reclaimed immediately, with no confirm");
			assert.equal(existsSync(path.join(dir, `${id}.lock`)), false, "the tool still releases the lock it acquired");
		},
		{
			hasUI: true,
			confirm: async () => {
				confirmed = true;
				return true;
			},
		},
	);
});

test("a live pid cannot be stolen at any age, even when interactive confirm would steal", async () => {
	let confirmed = false;
	await withTodoTool(
		async (call, { dir }) => {
			const created = await call("create", { action: "create", title: "still held" });
			const id = (created.details.todo as { id: string }).id;
			const lockPath = await writeLock(
				dir,
				id,
				{
					id,
					pid: process.pid,
					session: "session-a.jsonl",
					created_at: new Date(Date.now() - 31 * 60 * 1000).toISOString(),
				},
				Date.now() - 31 * 60 * 1000,
			);
			const before = await readFile(lockPath, "utf8");
			const updated = await call("update", { action: "update", id, title: "stolen" });
			assert.equal(confirmed, false, "a live pid is not offered for stealing");
			assert.ok(updated.details.error, "session B must not acquire session A's live lock");
			assert.equal(updated.details.todo, undefined);
			assert.equal(await readFile(lockPath, "utf8"), before, "the live owner's lock file stays in place");
			const got = await call("get", { action: "get", id });
			assert.equal((got.details.todo as { title: string }).title, "still held");
		},
		{
			hasUI: true,
			confirm: async () => {
				confirmed = true;
				return true;
			},
		},
	);
});

test("a releaser does not remove a lock another session has replaced", async () => {
	const dir = await mkdtemp(path.join(tmpdir(), "todos-lock-owner-"));
	try {
		const id = "abc12345";
		const ctx = {
			hasUI: false,
			sessionManager: {
				getSessionId: () => "session-a",
				getSessionFile: () => path.join(dir, "session-a.jsonl"),
			},
		};
		const release = await __test__.acquireLock(dir, id, ctx as never);
		assert.equal("error" in (release as object), false, "session A acquires the lock");
		const lockPath = path.join(dir, `${id}.lock`);
		const replacement = JSON.stringify(
			{ id, pid: process.pid, session: "session-b.jsonl", token: "session-b-token", created_at: new Date().toISOString() },
			null,
			2,
		);
		await writeFile(lockPath, replacement);
		await (release as () => Promise<void>)();
		assert.equal(await readFile(lockPath, "utf8"), replacement, "session A's releaser must leave session B's lock in place");
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("an EPERM lock younger than 30 minutes is refused in interactive and non-interactive mode", async () => {
	let probe: NodeJS.ErrnoException | undefined;
	try {
		process.kill(1, 0);
	} catch (error) {
		probe = error as NodeJS.ErrnoException;
	}
	assert.equal(probe?.code, "EPERM", "this environment must not be able to signal pid 1");

	for (const hasUI of [false, true]) {
		let confirmed = false;
		await withTodoTool(
			async (call, { dir }) => {
				const created = await call("create", { action: "create", title: "eperm" });
				const id = (created.details.todo as { id: string }).id;
				const lockPath = await writeLock(dir, id, {
					id,
					pid: 1,
					session: "root-session.jsonl",
					created_at: new Date().toISOString(),
				});
				const before = await readFile(lockPath, "utf8");
				const updated = await call("update", { action: "update", id, title: "stolen" });
				assert.equal(confirmed, false, `confirm must not run for a young EPERM lock (hasUI=${hasUI})`);
				assert.ok(updated.details.error, `young EPERM lock is refused (hasUI=${hasUI})`);
				assert.equal(await readFile(lockPath, "utf8"), before);
			},
			{
				hasUI,
				confirm: async () => {
					confirmed = true;
					return true;
				},
			},
		);
	}
});

test("session B cannot acquire the lock session A still holds", async () => {
	await withTodoTool(async (call, { dir }) => {
		const created = await call("create", { action: "create", title: "owned" });
		const id = (created.details.todo as { id: string }).id;
		const release = await __test__.acquireLock(dir, id, lockCtx(dir, "session-a") as never);
		assert.equal("error" in (release as object), false);
		try {
			const lockPath = path.join(dir, `${id}.lock`);
			const before = await readFile(lockPath, "utf8");
			const updated = await call("update", { action: "update", id, title: "stolen" });
			assert.match(String(updated.details.error), /is locked/);
			assert.equal(await readFile(lockPath, "utf8"), before, "B's failed acquire leaves A's lock in place");
		} finally {
			await (release as () => Promise<void>)();
		}
	}, { sessionId: "session-b" });
});

test("a dead pid is reclaimed without a confirm and the new token differs", async () => {
	const dir = await mkdtemp(path.join(tmpdir(), "todos-dead-pid-"));
	try {
		const id = "deadbeef";
		const pid = await deadPid();
		await writeLock(dir, id, { id, pid, token: "old-token", created_at: new Date().toISOString() });
		const release = await __test__.acquireLock(dir, id, lockCtx(dir, "session-b") as never);
		assert.equal("error" in (release as object), false, "non-interactive reclaim of a dead pid");
		try {
			const info = JSON.parse(await readFile(path.join(dir, `${id}.lock`), "utf8")) as { token?: string; pid?: number };
			assert.notEqual(info.token, "old-token");
			assert.equal(info.pid, process.pid);
			assert.ok(info.token);
		} finally {
			await (release as () => Promise<void>)();
		}
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("a tokenless dead-pid lock is reclaimed without inventing a token for it", async () => {
	const dir = await mkdtemp(path.join(tmpdir(), "todos-tokenless-"));
	try {
		const id = "cafebabe";
		const pid = await deadPid();
		await writeLock(dir, id, { id, pid, session: "old.jsonl", created_at: new Date().toISOString() });
		const release = await __test__.acquireLock(dir, id, lockCtx(dir, "session-b") as never);
		assert.equal("error" in (release as object), false);
		try {
			const info = JSON.parse(await readFile(path.join(dir, `${id}.lock`), "utf8")) as { token?: string };
			assert.equal(typeof info.token, "string");
		} finally {
			await (release as () => Promise<void>)();
		}
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("a lock rewritten after the dead-pid decision is not removed", async () => {
	const dir = await mkdtemp(path.join(tmpdir(), "todos-recheck-"));
	try {
		const id = "f00d1234";
		const pid = await deadPid();
		const lockPath = await writeLock(dir, id, {
			id,
			pid,
			token: "dead-token",
			created_at: new Date().toISOString(),
		});
		const replacement = JSON.stringify(
			{ id, pid: process.pid, token: "fresh-token", created_at: new Date().toISOString() },
			null,
			2,
		);
		__test__.setBeforeStaleUnlink(async () => {
			await writeFile(lockPath, replacement);
		});
		try {
			const result = await __test__.acquireLock(dir, id, lockCtx(dir, "session-b") as never);
			assert.equal("error" in (result as object), true, "the rewritten lock is not stolen");
			assert.equal(await readFile(lockPath, "utf8"), replacement);
		} finally {
			__test__.setBeforeStaleUnlink(undefined);
		}
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("an old EPERM lock is refused non-interactive and re-checked before an interactive steal", async () => {
	const dir = await mkdtemp(path.join(tmpdir(), "todos-eperm-old-"));
	try {
		const id = "e5e5e5e5";
		const lockPath = path.join(dir, `${id}.lock`);
		const original = JSON.stringify(
			{ id, pid: 1, token: "eperm-token", session: "root.jsonl", created_at: new Date().toISOString() },
			null,
			2,
		);
		await writeFile(lockPath, original);
		await utimes(lockPath, new Date(Date.now() - STALE_MS), new Date(Date.now() - STALE_MS));

		const refused = await __test__.acquireLock(dir, id, lockCtx(dir, "session-b") as never);
		assert.match(String((refused as { error: string }).error), /rerun in interactive mode/);
		assert.equal(await readFile(lockPath, "utf8"), original);

		const replacement = JSON.stringify(
			{ id, pid: process.pid, token: "replaced-token", created_at: new Date().toISOString() },
			null,
			2,
		);
		__test__.setBeforeStaleUnlink(async () => {
			await writeFile(lockPath, replacement);
		});
		try {
			const interactive = await __test__.acquireLock(dir, id, {
				...lockCtx(dir, "session-b"),
				hasUI: true,
				ui: { confirm: async () => true },
			} as never);
			assert.equal("error" in (interactive as object), true);
			assert.equal(await readFile(lockPath, "utf8"), replacement, "interactive steal re-checks the token before unlink");
		} finally {
			__test__.setBeforeStaleUnlink(undefined);
		}
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("session_shutdown and process exit release only tokens this process wrote", async () => {
	await withTodoTool(async (_call, { dir, fire }) => {
		const ownedId = "aaaa1111";
		const otherId = "bbbb2222";
		const release = await __test__.acquireLock(dir, ownedId, lockCtx(dir, "session-a") as never);
		assert.equal("error" in (release as object), false);
		const otherPath = await writeLock(dir, otherId, {
			id: otherId,
			pid: 424242,
			token: "not-ours",
			created_at: new Date().toISOString(),
		});
		const otherBefore = await readFile(otherPath, "utf8");
		await fire("session_shutdown");
		assert.equal(existsSync(path.join(dir, `${ownedId}.lock`)), false, "shutdown removes the token this process wrote");
		assert.equal(await readFile(otherPath, "utf8"), otherBefore, "shutdown does not remove another token");
		assert.deepEqual(__test__.heldTokens(), []);

		const again = await __test__.acquireLock(dir, ownedId, lockCtx(dir, "session-a") as never);
		assert.equal("error" in (again as object), false);
		const replaced = JSON.stringify(
			{ id: ownedId, pid: 7, token: "someone-else", created_at: new Date().toISOString() },
			null,
			2,
		);
		await writeFile(path.join(dir, `${ownedId}.lock`), replaced);
		await fire("session_shutdown");
		assert.equal(await readFile(path.join(dir, `${ownedId}.lock`), "utf8"), replaced);

		const exitOwned = await __test__.acquireLock(dir, ownedId, lockCtx(dir, "session-a") as never);
		assert.equal("error" in (exitOwned as object), true, "the replacement is still held by someone else");
		const exitId = "cccc3333";
		const exitRelease = await __test__.acquireLock(dir, exitId, lockCtx(dir, "session-a") as never);
		assert.equal("error" in (exitRelease as object), false);
		assert.ok(process.listeners("exit").includes(__test__.releaseAllHeldLocksSync));
		__test__.releaseAllHeldLocksSync();
		assert.equal(existsSync(path.join(dir, `${exitId}.lock`)), false);
		assert.equal(await readFile(path.join(dir, `${ownedId}.lock`), "utf8"), replaced, "exit does not remove a token this process does not hold");
		assert.equal(await readFile(otherPath, "utf8"), otherBefore);
	});
});

test("withTodoLock still owner-releases in finally, and does not remove a replacement", async () => {
	const dir = await mkdtemp(path.join(tmpdir(), "todos-finally-"));
	try {
		const id = "dddd4444";
		await assert.rejects(
			() => __test__.withTodoLock(dir, id, lockCtx(dir, "session-a") as never, async () => {
				throw new Error("cancelled");
			}),
			/cancelled/,
		);
		assert.equal(existsSync(path.join(dir, `${id}.lock`)), false, "finally releases the token this call acquired");

		const replacement = JSON.stringify(
			{ id, pid: 9, token: "replacement", created_at: new Date().toISOString() },
			null,
			2,
		);
		await assert.rejects(
			() => __test__.withTodoLock(dir, id, lockCtx(dir, "session-a") as never, async () => {
				await writeFile(path.join(dir, `${id}.lock`), replacement);
				throw new Error("cancelled");
			}),
			/cancelled/,
		);
		assert.equal(await readFile(path.join(dir, `${id}.lock`), "utf8"), replacement);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("a torn leading brace is not an open todo, and a body-only file still is", async () => {
	await withTodoTool(async (call, { dir }) => {
		await writeFile(path.join(dir, "aaaa1111.md"), '{ "title": "torn"');
		await writeFile(path.join(dir, "bbbb2222.md"), "notes only");
		const listed = await call("list", { action: "list" });
		const todos = listed.details.todos as { id: string; title: string; status: string }[];
		assert.equal(todos.find((todo) => todo.id === "aaaa1111"), undefined, "list skips a torn leading brace");
		const notes = todos.find((todo) => todo.id === "bbbb2222");
		assert.ok(notes, "a file that does not start with { stays listed");
		assert.equal(notes.title, "");
		assert.equal(notes.status, "open");

		const torn = await call("get", { action: "get", id: "aaaa1111" });
		assert.ok(torn.details.error, "get returns an error for torn front matter");
		assert.equal(torn.details.todo, undefined, "get does not invent a title or status");
		assert.equal(torn.text.includes('"status": "open"'), false);

		const body = await call("get", { action: "get", id: "bbbb2222" });
		assertSuccess(body.details, "get");
		const got = body.details.todo as { title: string; status: string; body: string };
		assert.equal(got.title, "");
		assert.equal(got.status, "open");
		assert.equal(got.body.trim(), "notes only");
	});
});

test("a crash before rename leaves the previous bytes and overlapping updates do not interleave", async () => {
	await withTodoTool(async (call, { dir, events }) => {
		const created = await call("create", { action: "create", title: "keep", body: "kept" });
		const id = (created.details.todo as { id: string }).id;
		const filePath = path.join(dir, `${id}.md`);
		const before = await readFile(filePath, "utf8");
		assert.match(before, /kept/);
		events.length = 0;

		let tempPath = "";
		__test__.setBeforeTodoRename((temp) => {
			tempPath = temp;
			throw new Error("killed before rename");
		});
		try {
			await assert.rejects(
				() => call("update", { action: "update", id, body: "replaced" }),
				/killed before rename/,
			);
		} finally {
			__test__.setBeforeTodoRename(undefined);
		}
		assert.equal(await readFile(filePath, "utf8"), before, "the live file is unchanged when rename does not run");
		assert.ok(tempPath, "the writer created a sibling temp");
		assert.equal(tempPath.endsWith(".md"), false);
		assert.equal(existsSync(tempPath), true);
		const listed = await call("list", { action: "list" });
		const text = listed.text;
		assert.equal(text.includes(path.basename(tempPath)), false, "list does not show the temporary name");
		assert.equal(events.length, 0, "todo-changed is not published before rename");

		let releasePaused: () => void = () => {};
		const paused = new Promise<void>((resolve) => {
			releasePaused = resolve;
		});
		let publishedDuringPause = false;
		__test__.setBeforeTodoRename(async () => {
			publishedDuringPause = events.some((event) => event.channel === "orchestrator:todo-changed");
			releasePaused();
			await new Promise((resolve) => setTimeout(resolve, 40));
		});
		const first = call("update", { action: "update", id, title: "writer-a", body: "alpha-body" });
		await paused;
		const second = await call("update", { action: "update", id, title: "writer-b", body: "beta-body" });
		assert.ok(second.details.error, "the second writer cannot mix bytes into the first writer's file");
		const during = await readFile(filePath, "utf8");
		assert.equal(during, before, "until rename, the live file is still the previous bytes");
		__test__.setBeforeTodoRename(undefined);
		const finished = await first;
		assertSuccess(finished.details, "update");
		const after = await readFile(filePath, "utf8");
		assert.match(after, /writer-a/);
		assert.match(after, /alpha-body/);
		assert.equal(after.includes("writer-b"), false);
		assert.equal(after.includes("beta-body"), false);
		assert.equal(publishedDuringPause, false, "todo-changed is published only after rename");
		assert.ok(events.some((event) => event.channel === "orchestrator:todo-changed"));
	});
});

const POSIX_ONLY = { skip: process.platform === "win32" };
const LINUX_ONLY = { skip: process.platform === "linux" ? false : "requires Linux network namespaces and flock guard" };

function lockGuardPath(dir: string, id: string): string {
	return path.join(dir, `.${id}.lock.guard`);
}

const NETWORK_NAMESPACE_SKIP = (() => {
	if (process.platform !== "linux") return "blocked: Linux network namespaces required";
	if (!existsSync("/usr/bin/unshare")) return "blocked: /usr/bin/unshare is unavailable";
	const probe = spawnSync(
		"/usr/bin/unshare",
		[
			"--user",
			"--net",
			"--",
			process.execPath,
			"-e",
			"process.stdout.write(require('node:fs').readlinkSync('/proc/self/ns/net'))",
		],
		{ encoding: "utf8", timeout: 5_000 },
	);
	if (probe.error) return `blocked: unshare probe failed: ${probe.error.message}`;
	const observed = probe.stdout.trim();
	if (probe.status !== 0) {
		return `blocked: /usr/bin/unshare --user --net failed: ${probe.stderr.trim() || `exit ${probe.status}`}`;
	}
	const own = readlinkSync("/proc/self/ns/net");
	if (!/^net:\[\d+\]$/.test(observed) || observed === own) {
		return `blocked: no distinct network namespace observed (${observed || "none"})`;
	}
	return false;
})();

test("a delayed stale reclaim cannot remove a live successor lock or enter its mutation", POSIX_ONLY, async () => {
	const dir = await mkdtemp(path.join(tmpdir(), "todos-reclaim-race-"));
	await withFixtureCleanup(async ({ spawn, cleanup }) => {
		cleanup(() => rm(dir, { recursive: true, force: true }));
		const id = "a1b2c3d4";
		const filePath = path.join(dir, `${id}.md`);
		const lockPath = path.join(dir, `${id}.lock`);
		const seed = todoSeed(id, "base");
		await writeFile(filePath, seed, "utf8");
		await writeLock(dir, id, {
			id,
			pid: await deadPid(),
			token: "dead-token",
			session: "old.jsonl",
			created_at: new Date().toISOString(),
		});

		// B stops immediately before the old unlink call, after its final token
		// comparison. With serialized recovery it holds the recovery guard here.
		const reclaimer = await spawn({ todoDir: dir, blockUnlinkPath: lockPath, beforeRenameBlock: true });
		const contender = await spawn({ todoDir: dir, beforeRenameBlock: true });

		const reclaimerCall = reclaimer.beginCall({ action: "append", id, body: "from-b" });
		const beforeUnlink = await reclaimer.waitFor(
			(message) => message.type === "beforeUnlink",
			"reclaimer paused before stale unlink",
			{ phase: "reclaim barrier" },
		);

		const contenderCall = contender.beginCall({ action: "append", id, body: "from-c" });
		const contenderOutcome = await contender.waitFor(
			(message) => message.type === "beforeRename" || message.type === "result" || message.type === "callError",
			"contender outcome while stale unlink is paused",
			{ phase: "contender outcome", consume: false },
		);

		if (contenderOutcome.type === "beforeRename") {
			// The old race: the contender reclaimed the dead lock and entered its
			// mutation while the first reclaimer was still paused before unlink.
			const successorToken = (JSON.parse(await readFile(lockPath, "utf8")) as { token: string }).token;
			assert.notEqual(successorToken, "dead-token");
			await reclaimer.release(String(beforeUnlink.blockId));
			const reclaimerOutcome = await reclaimer.waitFor(
				(message) => message.type === "beforeRename" || message.type === "result" || message.type === "callError",
				"reclaimer outcome after delayed unlink",
				{ phase: "reclaimer outcome" },
			);
			assert.equal(reclaimerOutcome.type, "beforeRename", "the stale reclaimer should reach its mutation once unblocked");
			const currentRaw = await readFile(lockPath, "utf8").catch(() => "");
			const currentToken = currentRaw ? (JSON.parse(currentRaw) as { token?: string }).token : undefined;
			assert.equal(
				currentToken,
				successorToken,
				"the delayed stale unlink must not remove the successor's live lock",
			);
			return;
		}

		assert.equal(contenderOutcome.type, "result", "the blocked contender must not enter the mutation or crash");
		const blockedResult = await contenderCall.result({ phase: "contender refusal" });
		assert.ok(blockedResult.details.error, "the contender is refused while the guard is held");
		assert.equal(
			(JSON.parse(await readFile(lockPath, "utf8")) as { token: string }).token,
			"dead-token",
			"the blocked contender leaves the dead lock untouched",
		);
		assert.equal(await readFile(filePath, "utf8"), seed, "the blocked contender does not touch the todo");
		assert.equal(
			contender.messages.some((message) => message.type === "beforeRename"),
			false,
			"the contender never entered its mutation while the reclaimer held the guard",
		);

		await reclaimer.release(String(beforeUnlink.blockId));
		const reclaimerRename = await reclaimer.waitFor(
			(message) => message.type === "beforeRename",
			"reclaimer enters its mutation",
			{ phase: "reclaimer mutation barrier" },
		);
		const liveInfo = JSON.parse(await readFile(lockPath, "utf8")) as { pid: number; token: string };
		assert.equal(liveInfo.pid, reclaimer.child.pid);
		assert.notEqual(liveInfo.token, "dead-token");
		assert.equal(await readFile(filePath, "utf8"), seed, "the winner has not renamed yet");

		const duringMutation = await contender.call(
			{ action: "append", id, body: "from-c" },
			{ phase: "contender during mutation" },
		);
		assert.ok(duringMutation.details.error, "a live owner inside mutation refuses the loser");
		assert.deepEqual(
			JSON.parse(await readFile(lockPath, "utf8")),
			liveInfo,
			"the loser does not change the winner's live token",
		);
		assert.equal(await readFile(filePath, "utf8"), seed, "the loser does not enter or alter the mutation");
		assert.equal(contender.events.length, 0, "the loser publishes no success event");

		await reclaimer.release(String(reclaimerRename.blockId));
		const reclaimerDone = await reclaimerCall.result({ phase: "reclaimer mutation result" });
		assert.equal(reclaimerDone.details.error, undefined);
		assert.equal(reclaimerDone.details.action, "append");
		await reclaimer.waitFor(
			(message) => message.type === "event" && message.channel === "orchestrator:todo-changed",
			"winner mutation event",
			{ phase: "winner event" },
		);
		assert.equal(reclaimer.events.length, 1);
		assert.equal(existsSync(lockPath), false, "the winner releases its lock");
		const afterWinner = await readFile(filePath, "utf8");
		assert.equal(countOccurrences(afterWinner, "from-b"), 1);
		assert.equal(countOccurrences(afterWinner, "from-c"), 0);

		const contenderFinal = contender.beginCall({ action: "append", id, body: "from-c" });
		const contenderRename = await contender.waitFor(
			(message) => message.type === "beforeRename",
			"retried contender enters its mutation",
			{ phase: "contender retry barrier" },
		);
		await contender.release(String(contenderRename.blockId));
		const contenderDone = await contenderFinal.result({ phase: "contender retry result" });
		assert.equal(contenderDone.details.error, undefined);
		assert.equal(contenderDone.details.action, "append");
		await contender.waitFor(
			(message) => message.type === "event" && message.channel === "orchestrator:todo-changed",
			"loser retry mutation event",
			{ phase: "loser retry event" },
		);
		assert.equal(contender.events.length, 1);
		const finalText = await readFile(filePath, "utf8");
		assert.equal(countOccurrences(finalText, "from-b"), 1, "the winner's append survives once");
		assert.equal(countOccurrences(finalText, "from-c"), 1, "the retried loser's append survives once");
		assert.equal(existsSync(lockPath), false, "the retried writer releases its lock");
	});
});

test("a symlinked todo directory shares the stale-reclaim guard", POSIX_ONLY, async () => {
	const root = await mkdtemp(path.join(tmpdir(), "todos-guard-alias-"));
	const realDir = path.join(root, "real");
	const aliasDir = path.join(root, "alias");
	await withFixtureCleanup(async ({ spawn, cleanup }) => {
		cleanup(() => rm(root, { recursive: true, force: true }));
		await mkdir(realDir);
		await symlink(realDir, aliasDir, "dir");
		const id = "d1e2f3a4";
		const filePath = path.join(realDir, `${id}.md`);
		const lockPath = path.join(realDir, `${id}.lock`);
		const seed = todoSeed(id, "base");
		await writeFile(filePath, seed, "utf8");
		await writeLock(realDir, id, {
			id,
			pid: await deadPid(),
			token: "dead-token",
			session: "old.jsonl",
			created_at: new Date().toISOString(),
		});

		const reclaimer = await spawn({
			todoDir: realDir,
			blockUnlinkPath: lockPath,
			beforeRenameBlock: true,
		});
		const contender = await spawn({ todoDir: aliasDir, beforeRenameBlock: true });

		const reclaimerCall = reclaimer.beginCall({ action: "append", id, body: "from-real" });
		const beforeUnlink = await reclaimer.waitFor(
			(message) => message.type === "beforeUnlink",
			"reclaimer paused before stale unlink",
			{ phase: "reclaim barrier" },
		);

		const contenderCall = contender.beginCall({ action: "append", id, body: "from-alias" });
		const outcome = await contender.waitFor(
			(message) => message.type === "beforeRename" || message.type === "result" || message.type === "callError",
			"alias contender outcome while guard is held",
			{ phase: "alias contender outcome", consume: false },
		);
		assert.notEqual(
			outcome.type,
			"beforeRename",
			"a contender through a symlink alias must not bypass the physical reclaim guard",
		);
		const blocked = await contenderCall.result({ phase: "alias contender refusal" });
		assert.ok(blocked.details.error, "the alias contender is refused while the guard is held");
		assert.equal(
			(JSON.parse(await readFile(lockPath, "utf8")) as { token: string }).token,
			"dead-token",
			"the blocked alias contender leaves the judged dead lock untouched",
		);
		assert.equal(await readFile(filePath, "utf8"), seed, "the blocked alias contender does not mutate the todo");
		assert.equal(
			contender.messages.some((message) => message.type === "beforeRename"),
			false,
			"the alias contender never enters its mutation while the guard is held",
		);

		await reclaimer.release(String(beforeUnlink.blockId));
		const reclaimerRename = await reclaimer.waitFor(
			(message) => message.type === "beforeRename",
			"reclaimer enters its mutation",
			{ phase: "reclaimer mutation barrier" },
		);
		await reclaimer.release(String(reclaimerRename.blockId));
		const reclaimerDone = await reclaimerCall.result({ phase: "reclaimer mutation result" });
		assert.equal(reclaimerDone.details.error, undefined);
		assert.equal(countOccurrences(await readFile(filePath, "utf8"), "from-real"), 1);
		assert.equal(existsSync(lockPath), false);

		const retry = contender.beginCall({ action: "append", id, body: "from-alias" });
		const retryRename = await contender.waitFor(
			(message) => message.type === "beforeRename",
			"alias contender retry enters its mutation",
			{ phase: "alias contender retry barrier" },
		);
		await contender.release(String(retryRename.blockId));
		const retryDone = await retry.result({ phase: "alias contender retry result" });
		assert.equal(retryDone.details.error, undefined);
		const finalText = await readFile(filePath, "utf8");
		assert.equal(countOccurrences(finalText, "from-real"), 1, "the real-path update survives once");
		assert.equal(countOccurrences(finalText, "from-alias"), 1, "the alias retry update survives once");
	});
});

test("a paused reclaimer after unlink blocks acquisition without abandoning a live token", POSIX_ONLY, async () => {
	const dir = await mkdtemp(path.join(tmpdir(), "todos-reclaim-after-unlink-"));
	await withFixtureCleanup(async ({ spawn, cleanup }) => {
		cleanup(() => rm(dir, { recursive: true, force: true }));
		const id = "e2f3a4b5";
		const filePath = path.join(dir, `${id}.md`);
		const lockPath = path.join(dir, `${id}.lock`);
		const seed = todoSeed(id, "base");
		await writeFile(filePath, seed, "utf8");
		await writeLock(dir, id, {
			id,
			pid: await deadPid(),
			token: "dead-token",
			session: "old.jsonl",
			created_at: new Date().toISOString(),
		});

		// Start both peers before timing the contested reclamation: peer startup
		// must not consume the paused reclaimer's mutation deadline.
		const reclaimer = await spawn({
			todoDir: dir,
			blockAfterUnlinkPath: lockPath,
			beforeRenameBlock: true,
		});
		const contender = await spawn({ todoDir: dir });
		const reclaimerCall = reclaimer.beginCall({ action: "append", id, body: "from-reclaimer" });
		const afterUnlink = await reclaimer.waitFor(
			(message) => message.type === "afterUnlink",
			"reclaimer paused after stale unlink",
			{ phase: "reclaim barrier" },
		);
		assert.equal(afterUnlink.path, lockPath);
		assert.equal(existsSync(lockPath), false, "the stale lock is already unlinked while the guard is held");

		const refused = await contender.call(
			{ action: "append", id, body: "from-contender" },
			{ phase: "contender refusal" },
		);
		assert.ok(
			refused.details.error,
			"a contender must be refused while the paused reclaimer holds the guard after unlink",
		);
		assert.equal(existsSync(lockPath), false, "a refused contender creates no live token");
		assert.equal(await readFile(filePath, "utf8"), seed, "a refused contender does not mutate the todo");
		assert.equal(contender.events.length, 0, "a refused contender publishes no success event");

		await reclaimer.release(String(afterUnlink.blockId));
		const reclaimerRename = await reclaimer.waitFor(
			(message) => message.type === "beforeRename",
			"reclaimer enters its mutation after unlink",
			{ phase: "reclaimer mutation barrier" },
		);
		await reclaimer.release(String(reclaimerRename.blockId));
		const reclaimerDone = await reclaimerCall.result({ phase: "reclaimer mutation result" });
		assert.equal(reclaimerDone.details.error, undefined);
		await reclaimer.waitFor(
			(message) => message.type === "event" && message.channel === "orchestrator:todo-changed",
			"reclaimer mutation event",
			{ phase: "reclaimer event" },
		);
		assert.equal(existsSync(lockPath), false, "the reclaimer releases its live token");
		assert.equal(countOccurrences(await readFile(filePath, "utf8"), "from-reclaimer"), 1);

		const retried = await contender.call(
			{ action: "append", id, body: "from-contender" },
			{ phase: "contender retry result" },
		);
		assert.equal(retried.details.error, undefined);
		const finalText = await readFile(filePath, "utf8");
		assert.equal(countOccurrences(finalText, "from-reclaimer"), 1, "the reclaimer update survives once");
		assert.equal(countOccurrences(finalText, "from-contender"), 1, "the retried contender update survives once");
	});
});

test("a killed reclaimer releases its recovery guard for a fresh contender", POSIX_ONLY, async () => {
	const dir = await mkdtemp(path.join(tmpdir(), "todos-reclaimer-kill-"));
	await withFixtureCleanup(async ({ spawn, cleanup }) => {
		cleanup(() => rm(dir, { recursive: true, force: true }));
		const id = "b1c2d3e4";
		const filePath = path.join(dir, `${id}.md`);
		const lockPath = path.join(dir, `${id}.lock`);
		const seed = todoSeed(id, "base");
		await writeFile(filePath, seed, "utf8");
		await writeLock(dir, id, {
			id,
			pid: await deadPid(),
			token: "dead-token",
			session: "old.jsonl",
			created_at: new Date().toISOString(),
		});

		const reclaimer = await spawn({ todoDir: dir, blockUnlinkPath: lockPath });
		const doomed = reclaimer.beginCall({ action: "append", id, body: "doomed" });
		const beforeUnlink = await reclaimer.waitFor(
			(message) => message.type === "beforeUnlink",
			"reclaimer paused before stale unlink",
			{ phase: "reclaim barrier" },
		);
		assert.equal(beforeUnlink.path, lockPath);
		reclaimer.child.kill("SIGKILL");
		const exit = await reclaimer.waitForExit(undefined, "kill wait");
		assert.equal(doomed.id.length > 0, true, "the killed call was sent before the barrier");
		assert.equal(exit.code, null);
		assert.equal(exit.signal, "SIGKILL");
		assert.equal(
			(JSON.parse(await readFile(lockPath, "utf8")) as { token: string }).token,
			"dead-token",
			"the SIGKILLed reclaimer left the judged dead lock in place",
		);

		const fresh = await spawn({ todoDir: dir });
		const recovered = await fresh.call({ action: "append", id, body: "recovered" });
		assert.equal(recovered.details.error, undefined);
		assert.equal(recovered.details.action, "append");
		const finalText = await readFile(filePath, "utf8");
		assert.equal(countOccurrences(finalText, "recovered"), 1);
		assert.equal(existsSync(lockPath), false);
	});
});

test("a reclaimer killed after exclusive lock creation leaves no ambiguous lock and a fresh writer recovers", POSIX_ONLY, async () => {
	const dir = await mkdtemp(path.join(tmpdir(), "todos-lock-publish-kill-"));
	await withFixtureCleanup(async ({ spawn, cleanup }) => {
		cleanup(() => rm(dir, { recursive: true, force: true }));
		const id = "d4e5f6a7";
		const filePath = path.join(dir, `${id}.md`);
		const lockPath = path.join(dir, `${id}.lock`);
		const seed = todoSeed(id, "base");
		await writeFile(filePath, seed, "utf8");
		await writeLock(dir, id, {
			id,
			pid: await deadPid(),
			token: "dead-token",
			session: "old.jsonl",
			created_at: new Date().toISOString(),
		});

		const reclaimer = await spawn({ todoDir: dir, blockLockOpen: { todoId: id } });
		const doomed = reclaimer.beginCall({ action: "append", id, body: "doomed" });
		const barrier = await reclaimer.waitFor(
			(message) => message.type === "beforeLockWrite",
			"reclaimer paused after exclusive lock-file creation before JSON",
			{ phase: "lock publish barrier" },
		);
		const createdPath = String(barrier.path);

		reclaimer.child.kill("SIGKILL");
		const exit = await reclaimer.waitForExit(undefined, "kill wait");
		assert.equal(doomed.id.length > 0, true, "the killed call was sent before the barrier");
		assert.equal(exit.code, null, "the reclaimer died from a signal");
		assert.equal(exit.signal, "SIGKILL", "the reclaimer was killed with SIGKILL");

		assert.equal(
			existsSync(lockPath),
			false,
			"killing reclamation after exclusive creation leaves no ambiguous unreadable .lock",
		);
		assert.notEqual(createdPath, lockPath, "the incomplete lock was only a private sibling, never published");
		assert.equal(existsSync(createdPath), true, "the killed reclaimer leaves only its orphan temp");
		assert.equal((await stat(createdPath)).mode & 0o777, 0o600, "the orphan lock temp is private");
		assert.equal(await readFile(filePath, "utf8"), seed, "the killed reclaimer did not mutate the todo");

		const unknownId = "e5f6a7b8";
		const unknownFile = path.join(dir, `${unknownId}.md`);
		const unknownLockPath = path.join(dir, `${unknownId}.lock`);
		const unknownTodo = todoSeed(unknownId, "protected");
		const unknownLock = "{not complete json";
		await writeFile(unknownFile, unknownTodo, "utf8");
		await writeFile(unknownLockPath, unknownLock, "utf8");

		const fresh = await spawn({ todoDir: dir });
		const protectedResult = await fresh.call({ action: "append", id: unknownId, body: "nope" });
		assert.ok(protectedResult.details.error, "an unrelated unknown-owner .lock is still protected non-interactively");
		assert.equal(await readFile(unknownLockPath, "utf8"), unknownLock, "the unknown owner's lock is untouched");
		assert.equal(await readFile(unknownFile, "utf8"), unknownTodo, "the unknown owner's todo is untouched");
		assert.equal(fresh.events.length, 0, "the protected attempt publishes no event");

		const recovered = await fresh.call({ action: "append", id, body: "recovered" });
		assert.equal(recovered.details.error, undefined, "a fresh writer recovers without manual cleanup");
		assert.equal(recovered.details.action, "append");
		const finalText = await readFile(filePath, "utf8");
		assert.equal(countOccurrences(finalText, "recovered"), 1);
		assert.equal(countOccurrences(finalText, "doomed"), 0);
		assert.equal(existsSync(lockPath), false, "the fresh writer releases its lock");
	});
});

test("distinct todo directories with the same filesystem identity share one reclaim guard", POSIX_ONLY, async () => {
	const root = await mkdtemp(path.join(tmpdir(), "todos-guard-identity-"));
	const dirA = path.join(root, "a");
	const dirB = path.join(root, "b");
	await withFixtureCleanup(async ({ spawn, cleanup }) => {
		cleanup(() => rm(root, { recursive: true, force: true }));
		await mkdir(dirA);
		await mkdir(dirB);
		const id = "f6a7b8c9";
		const fileA = path.join(dirA, `${id}.md`);
		const fileB = path.join(dirB, `${id}.md`);
		const lockA = path.join(dirA, `${id}.lock`);
		const seedA = todoSeed(id, "base-a");
		const seedB = todoSeed(id, "base-b");
		await writeFile(fileA, seedA, "utf8");
		await writeFile(fileB, seedB, "utf8");
		await writeLock(dirA, id, {
			id,
			pid: await deadPid(),
			token: "dead-token",
			session: "old.jsonl",
			created_at: new Date().toISOString(),
		});

		// Simulate a bind-mount alias without privileges: two distinct pathnames
		// report the same bigint device/inode for their parent directory.
		const fakeDirIdentity = {
			paths: [dirA, dirB],
			dev: "9007199254740993",
			ino: "9007199254740995",
		};
		const reclaimer = await spawn({
			todoDir: dirA,
			blockUnlinkPath: lockA,
			beforeRenameBlock: true,
			fakeDirIdentity,
		});
		const contender = await spawn({
			todoDir: dirB,
			beforeRenameBlock: true,
			fakeDirIdentity,
		});

		const reclaimerCall = reclaimer.beginCall({ action: "append", id, body: "from-a" });
		const beforeUnlink = await reclaimer.waitFor(
			(message) => message.type === "beforeUnlink",
			"reclaimer paused before stale unlink",
			{ phase: "reclaim barrier" },
		);

		const contenderCall = contender.beginCall({ action: "append", id, body: "from-b" });
		const outcome = await contender.waitFor(
			(message) => message.type === "beforeRename" || message.type === "result" || message.type === "callError",
			"contender outcome while identity-sharing guard is held",
			{ phase: "contender outcome", consume: false },
		);
		assert.notEqual(
			outcome.type,
			"beforeRename",
			"distinct pathnames with the same parent filesystem identity must share the guard",
		);
		const blocked = await contenderCall.result({ phase: "contender refusal" });
		assert.ok(blocked.details.error, "the contender is refused while the shared guard is held");
		assert.equal(await readFile(fileB, "utf8"), seedB, "the blocked contender does not mutate its todo");
		assert.equal(
			contender.messages.some((message) => message.type === "beforeRename"),
			false,
			"the blocked contender never enters its mutation",
		);

		await reclaimer.release(String(beforeUnlink.blockId));
		const reclaimerRename = await reclaimer.waitFor(
			(message) => message.type === "beforeRename",
			"reclaimer enters its mutation",
			{ phase: "reclaimer mutation barrier" },
		);
		const liveInfo = JSON.parse(await readFile(lockA, "utf8")) as { pid: number; token: string };
		assert.equal(liveInfo.pid, reclaimer.child.pid);
		assert.notEqual(liveInfo.token, "dead-token");
		await reclaimer.release(String(reclaimerRename.blockId));
		const reclaimerDone = await reclaimerCall.result({ phase: "reclaimer mutation result" });
		assert.equal(reclaimerDone.details.error, undefined);
		assert.equal(countOccurrences(await readFile(fileA, "utf8"), "from-a"), 1);
		assert.equal(existsSync(lockA), false);

		const retried = contender.beginCall({ action: "append", id, body: "from-b" });
		const retryRename = await contender.waitFor(
			(message) => message.type === "beforeRename",
			"retried contender enters its mutation",
			{ phase: "contender retry barrier" },
		);
		await contender.release(String(retryRename.blockId));
		const retriedDone = await retried.result({ phase: "contender retry result" });
		assert.equal(retriedDone.details.error, undefined);
		const finalA = await readFile(fileA, "utf8");
		const finalB = await readFile(fileB, "utf8");
		assert.equal(countOccurrences(finalA, "from-a"), 1);
		assert.equal(countOccurrences(finalA, "from-b"), 0);
		assert.equal(countOccurrences(finalB, "from-b"), 1);
		assert.equal(countOccurrences(finalB, "from-a"), 0);
	});
});

test("a stat failure on the lock parent fails closed without a lexical fallback", POSIX_ONLY, async () => {
	const dir = await mkdtemp(path.join(tmpdir(), "todos-guard-stat-fail-"));
	await withFixtureCleanup(async ({ spawn, cleanup }) => {
		cleanup(() => rm(dir, { recursive: true, force: true }));
		const id = "a7b8c9d0";
		const filePath = path.join(dir, `${id}.md`);
		const lockPath = path.join(dir, `${id}.lock`);
		const seed = todoSeed(id, "base");
		await writeFile(filePath, seed, "utf8");
		await writeLock(dir, id, {
			id,
			pid: await deadPid(),
			token: "dead-token",
			session: "old.jsonl",
			created_at: new Date().toISOString(),
		});

		const child = await spawn({ todoDir: dir, failStatPath: dir });
		await assertToolCallRejects(
			child.call({ action: "append", id, body: "must-not-run" }),
			/injected stat failure/,
		);
		assert.equal(await readFile(filePath, "utf8"), seed, "the todo is untouched when guard identity cannot be read");
		assert.equal(
			(JSON.parse(await readFile(lockPath, "utf8")) as { token?: string }).token,
			"dead-token",
			"no lexical fallback key acquired or removed the lock",
		);
		assert.equal(child.events.length, 0, "a failed guard identity check publishes no event");
		assert.deepEqual((await readdir(dir)).sort(), [`${id}.lock`, `${id}.md`].sort(), "no lock temp is left behind");
	});
});

test("a failed stale reclaim releases the recovery guard", POSIX_ONLY, async () => {
	const dir = await mkdtemp(path.join(tmpdir(), "todos-reclaim-fail-"));
	await withFixtureCleanup(async ({ spawn, cleanup }) => {
		cleanup(() => rm(dir, { recursive: true, force: true }));
		const id = "c1d2e3f4";
		const filePath = path.join(dir, `${id}.md`);
		const lockPath = path.join(dir, `${id}.lock`);
		const seed = todoSeed(id, "base");
		await writeFile(filePath, seed, "utf8");
		await writeLock(dir, id, {
			id,
			pid: await deadPid(),
			token: "dead-token",
			session: "old.jsonl",
			created_at: new Date().toISOString(),
		});

		const failed = await spawn({ todoDir: dir, failBeforeStaleUnlink: true });
		await assertToolCallRejects(
			failed.call({ action: "append", id, body: "failed" }),
			/injected stale reclaim failure/,
		);
		assert.equal(await readFile(filePath, "utf8"), seed);
		assert.equal(
			(JSON.parse(await readFile(lockPath, "utf8")) as { token: string }).token,
			"dead-token",
		);

		const fresh = await spawn({ todoDir: dir });
		const recovered = await fresh.call({ action: "append", id, body: "after-failure" });
		assert.equal(recovered.details.error, undefined);
		assert.equal(recovered.details.action, "append");
		assert.equal(countOccurrences(await readFile(filePath, "utf8"), "after-failure"), 1);
		assert.equal(existsSync(lockPath), false);
	});
});

test("cross-network-namespace stale reclaim blocks a contender and preserves independent IDs", { skip: NETWORK_NAMESPACE_SKIP }, async (t) => {
	const dir = await mkdtemp(path.join(tmpdir(), "todos-reclaim-netns-race-"));
	await withFixtureCleanup(async ({ spawn, cleanup }) => {
		cleanup(() => rm(dir, { recursive: true, force: true }));
		const id = "b2c3d4e5";
		const otherId = "c3d4e5f6";
		const filePath = path.join(dir, `${id}.md`);
		const lockPath = path.join(dir, `${id}.lock`);
		const otherPath = path.join(dir, `${otherId}.md`);
		const guardPath = lockGuardPath(dir, id);
		const seed = todoSeed(id, "base");
		const otherSeed = todoSeed(otherId, "other-base");
		await writeFile(filePath, seed, "utf8");
		await writeFile(otherPath, otherSeed, "utf8");
		await writeLock(dir, id, {
			id,
			pid: await deadPid(),
			token: "dead-token",
			session: "old.jsonl",
			created_at: new Date().toISOString(),
		});

		// Both writers run in distinct unprivileged Linux network namespaces with
		// shared PID visibility and the same shared todo directory.
		const reclaimer = await spawn(
			{
				todoDir: dir,
				blockUnlinkPath: lockPath,
				beforeRenameBlock: true,
			},
			{ networkNamespace: true },
		);
		const contender = await spawn(
			{ todoDir: dir, beforeRenameBlock: true },
			{ networkNamespace: true },
		);

		const reclaimerNs = String(reclaimer.readyInfo?.netns);
		const contenderNs = String(contender.readyInfo?.netns);
		const dirStats = await stat(dir, { bigint: true });
		assert.match(reclaimerNs, /^net:\[\d+\]$/, "reclaimer reports its own network namespace");
		assert.match(contenderNs, /^net:\[\d+\]$/, "contender reports its own network namespace");
		assert.notEqual(reclaimerNs, contenderNs, "the two writers are in distinct network namespaces");
		for (const child of [reclaimer, contender]) {
			assert.equal(String(child.readyInfo?.dirDev), dirStats.dev.toString(), "shared directory device");
			assert.equal(String(child.readyInfo?.dirIno), dirStats.ino.toString(), "shared directory inode");
		}
		t.diagnostic(
			`netns reclaimer=${reclaimerNs} contender=${contenderNs} dir=${dirStats.dev}:${dirStats.ino}`,
		);

		const reclaimerCall = reclaimer.beginCall({ action: "append", id, body: "from-ns-a" });
		const beforeUnlink = await reclaimer.waitFor(
			(message) => message.type === "beforeUnlink",
			"reclaimer paused before stale unlink",
			{ phase: "reclaim barrier" },
		);
		assert.equal(beforeUnlink.path, lockPath);

		const contenderCall = contender.beginCall({ action: "append", id, body: "from-ns-b" });
		const contenderOutcome = await contender.waitFor(
			(message) => message.type === "beforeRename" || message.type === "result" || message.type === "callError",
			"cross-namespace contender outcome while stale unlink is paused",
			{ phase: "cross-namespace contender outcome", consume: false },
		);
		assert.notEqual(
			contenderOutcome.type,
			"beforeRename",
			"a writer in another network namespace must not pass the paused stale reclaim",
		);
		const blocked = await contenderCall.result({ phase: "cross-namespace contender refusal" });
		assert.ok(blocked.details.error, "the cross-namespace contender is refused while the guard is held");
		assert.equal(
			(JSON.parse(await readFile(lockPath, "utf8")) as { token: string }).token,
			"dead-token",
			"the blocked contender leaves the judged dead lock untouched",
		);
		assert.equal(await readFile(filePath, "utf8"), seed, "the blocked contender does not touch the todo");
		assert.equal(
			contender.messages.some((message) => message.type === "beforeRename"),
			false,
			"the contender never entered its mutation while the reclaimer held the guard",
		);
		assert.equal(contender.events.length, 0, "the blocked contender publishes no success event");
		const guardBefore = await stat(guardPath);
		assert.equal(guardBefore.isFile(), true, "the winner holds a regular hidden guard file");
		assert.equal(guardBefore.mode & 0o077, 0, "the hidden guard file is private");

		// The guard is per todo id, so an unrelated id progresses while the winner is paused.
		const independentCall = contender.beginCall(
			{ action: "append", id: otherId, body: "independent" },
		);
		const independentRename = await contender.waitFor(
			(message) => message.type === "beforeRename",
			"independent todo id enters its mutation",
			{ phase: "independent id progress" },
		);
		assert.equal(String(independentRename.filePath), otherPath, "a different todo id is not serialized behind the held guard");
		await contender.release(String(independentRename.blockId));
		const independent = await independentCall.result({ phase: "independent id progress result" });
		assert.equal(independent.details.error, undefined, "a different todo id is not serialized behind the held guard");
		assert.equal(independent.details.action, "append");
		await contender.waitFor(
			(message) =>
				message.type === "event" &&
				message.channel === "orchestrator:todo-changed" &&
				message.payload?.id === otherId,
			"independent id event",
			{ phase: "independent id event" },
		);
		assert.equal(contender.events.length, 1);
		assert.equal(countOccurrences(await readFile(otherPath, "utf8"), "independent"), 1);

		await reclaimer.release(String(beforeUnlink.blockId));
		const reclaimerRename = await reclaimer.waitFor(
			(message) => message.type === "beforeRename",
			"reclaimer enters its mutation",
			{ phase: "reclaimer mutation barrier" },
		);
		const liveInfo = JSON.parse(await readFile(lockPath, "utf8")) as { pid: number; token: string };
		assert.equal(liveInfo.pid, reclaimer.child.pid);
		assert.notEqual(liveInfo.token, "dead-token");
		assert.equal(await readFile(filePath, "utf8"), seed, "the winner has not renamed yet");

		const eventsBeforeDuring = contender.events.length;
		const duringMutation = await contender.call(
			{ action: "append", id, body: "from-ns-b" },
			{ phase: "cross-namespace contender during mutation" },
		);
		assert.ok(duringMutation.details.error, "a live owner inside mutation refuses the cross-namespace loser");
		assert.deepEqual(
			JSON.parse(await readFile(lockPath, "utf8")),
			liveInfo,
			"the loser does not change the winner's live token",
		);
		assert.equal(await readFile(filePath, "utf8"), seed, "the loser does not enter or alter the mutation");
		assert.equal(contender.events.length, eventsBeforeDuring, "the loser publishes no success event for the blocked append");

		await reclaimer.release(String(reclaimerRename.blockId));
		const reclaimerDone = await reclaimerCall.result({ phase: "reclaimer mutation result" });
		assert.equal(reclaimerDone.details.error, undefined);
		assert.equal(reclaimerDone.details.action, "append");
		await reclaimer.waitFor(
			(message) => message.type === "event" && message.channel === "orchestrator:todo-changed",
			"winner mutation event",
			{ phase: "winner event" },
		);
		assert.equal(reclaimer.events.length, 1);
		assert.equal(existsSync(lockPath), false, "the winner releases its lock");
		const afterWinner = await readFile(filePath, "utf8");
		assert.equal(countOccurrences(afterWinner, "from-ns-a"), 1);
		assert.equal(countOccurrences(afterWinner, "from-ns-b"), 0);

		const contenderFinal = contender.beginCall({ action: "append", id, body: "from-ns-b" });
		const contenderRename = await contender.waitFor(
			(message) => message.type === "beforeRename",
			"retried contender enters its mutation",
			{ phase: "contender retry barrier" },
		);
		await contender.release(String(contenderRename.blockId));
		const contenderDone = await contenderFinal.result({ phase: "contender retry result" });
		assert.equal(contenderDone.details.error, undefined);
		assert.equal(contenderDone.details.action, "append");
		await contender.waitFor(
			(message) =>
				message.type === "event" &&
				message.channel === "orchestrator:todo-changed" &&
				message.payload?.id === id,
			"loser retry mutation event",
			{ phase: "loser retry event" },
		);
		assert.equal(contender.events.length, 2, "the independent id and retried append each publish once");
		const finalText = await readFile(filePath, "utf8");
		assert.equal(countOccurrences(finalText, "from-ns-a"), 1, "the winner's append survives once");
		assert.equal(countOccurrences(finalText, "from-ns-b"), 1, "the retried loser's append survives once");
		assert.equal(existsSync(lockPath), false, "the retried writer releases its lock");
		assert.equal(existsSync(guardPath), true, "the hidden guard inode is never unlinked");
		const guardAfter = await stat(guardPath);
		assert.equal(guardAfter.ino, guardBefore.ino, "the same guard inode is retained");
		assert.equal(guardAfter.dev, guardBefore.dev, "the guard stays on the same directory device");
	});
});

test("a killed cross-network-namespace holder lets a fresh writer recover without unlinking the guard", { skip: NETWORK_NAMESPACE_SKIP }, async (t) => {
	const dir = await mkdtemp(path.join(tmpdir(), "todos-reclaim-netns-kill-"));
	await withFixtureCleanup(async ({ spawn, cleanup }) => {
		cleanup(() => rm(dir, { recursive: true, force: true }));
		const id = "c4d5e6f7";
		const filePath = path.join(dir, `${id}.md`);
		const lockPath = path.join(dir, `${id}.lock`);
		const guardPath = lockGuardPath(dir, id);
		const seed = todoSeed(id, "base");
		await writeFile(filePath, seed, "utf8");
		await writeLock(dir, id, {
			id,
			pid: await deadPid(),
			token: "dead-token",
			session: "old.jsonl",
			created_at: new Date().toISOString(),
		});

		const reclaimer = await spawn(
			{ todoDir: dir, blockUnlinkPath: lockPath },
			{ networkNamespace: true },
		);
		const fresh = await spawn({ todoDir: dir }, { networkNamespace: true });
		const reclaimerNs = String(reclaimer.readyInfo?.netns);
		const freshNs = String(fresh.readyInfo?.netns);
		assert.match(reclaimerNs, /^net:\[\d+\]$/);
		assert.match(freshNs, /^net:\[\d+\]$/);
		assert.notEqual(reclaimerNs, freshNs, "holder and fresh writer are in distinct network namespaces");
		const dirStats = await stat(dir, { bigint: true });
		for (const child of [reclaimer, fresh]) {
			assert.equal(String(child.readyInfo?.dirDev), dirStats.dev.toString());
			assert.equal(String(child.readyInfo?.dirIno), dirStats.ino.toString());
		}
		t.diagnostic(`netns holder=${reclaimerNs} fresh=${freshNs} dir=${dirStats.dev}:${dirStats.ino}`);

		const doomed = reclaimer.beginCall({ action: "append", id, body: "doomed" });
		const beforeUnlink = await reclaimer.waitFor(
			(message) => message.type === "beforeUnlink",
			"reclaimer paused before stale unlink",
			{ phase: "reclaim barrier" },
		);
		assert.equal(beforeUnlink.path, lockPath);
		const guardBeforeKill = await stat(guardPath);
		assert.equal(guardBeforeKill.isFile(), true);

		reclaimer.child.kill("SIGKILL");
		const exit = await reclaimer.waitForExit(undefined, "kill wait");
		assert.equal(doomed.id.length > 0, true, "the killed call was sent before the barrier");
		assert.equal(exit.code, null);
		assert.equal(exit.signal, "SIGKILL");
		assert.equal(
			(JSON.parse(await readFile(lockPath, "utf8")) as { token: string }).token,
			"dead-token",
			"the SIGKILLed cross-namespace reclaimer left the judged dead lock in place",
		);
		assert.equal(await readFile(filePath, "utf8"), seed, "the killed holder did not mutate the todo");
		assert.equal(existsSync(guardPath), true, "the guard inode survives the holder kill");

		const recovered = await fresh.call(
			{ action: "append", id, body: "recovered" },
			{ phase: "fresh cross-namespace recovery" },
		);
		assert.equal(recovered.details.error, undefined);
		assert.equal(recovered.details.action, "append");
		await fresh.waitFor(
			(message) => message.type === "event" && message.channel === "orchestrator:todo-changed",
			"fresh writer mutation event",
			{ phase: "fresh writer event" },
		);
		const finalText = await readFile(filePath, "utf8");
		assert.equal(countOccurrences(finalText, "recovered"), 1);
		assert.equal(countOccurrences(finalText, "doomed"), 0);
		assert.equal(existsSync(lockPath), false, "the fresh writer releases the reclaimed lock");
		const guardAfter = await stat(guardPath);
		assert.equal(guardAfter.isFile(), true, "the guard remains a regular file after recovery");
		assert.equal(guardAfter.ino, guardBeforeKill.ino, "recovery reuses the same guard inode");
		assert.equal(guardAfter.dev, guardBeforeKill.dev, "recovery keeps the guard on the same device");
	});
});

test("a symlink todo lock guard fails closed before changing the lock or todo", LINUX_ONLY, async () => {
	const dir = await mkdtemp(path.join(tmpdir(), "todos-guard-symlink-"));
	await withFixtureCleanup(async ({ spawn, cleanup }) => {
		cleanup(() => rm(dir, { recursive: true, force: true }));
		const id = "d5e6f7a8";
		const filePath = path.join(dir, `${id}.md`);
		const lockPath = path.join(dir, `${id}.lock`);
		const guardPath = lockGuardPath(dir, id);
		const targetPath = path.join(dir, "guard-target");
		const seed = todoSeed(id, "base");
		await writeFile(filePath, seed, "utf8");
		await writeFile(targetPath, "untouched", "utf8");
		await symlink(targetPath, guardPath);
		await writeLock(dir, id, {
			id,
			pid: await deadPid(),
			token: "dead-token",
			session: "old.jsonl",
			created_at: new Date().toISOString(),
		});

		const child = await spawn({ todoDir: dir });
		await assertToolCallRejects(
			child.call({ action: "append", id, body: "must-not-run" }, { phase: "guard failure" }),
			/guard|ELOOP|symbolic link|coordination/i,
		);
		assert.equal(
			(JSON.parse(await readFile(lockPath, "utf8")) as { token: string }).token,
			"dead-token",
			"a coordination failure leaves the existing lock token unchanged",
		);
		assert.equal(await readFile(filePath, "utf8"), seed, "a coordination failure leaves todo bytes unchanged");
		assert.equal(await readFile(targetPath, "utf8"), "untouched", "the symlink target is untouched");
		assert.equal(child.events.length, 0, "a coordination failure publishes no event");
		assert.equal((await lstat(guardPath)).isSymbolicLink(), true, "the guard path is not replaced or unlinked");
		const entries = await readdir(dir);
		assert.equal(entries.some((entry) => entry.includes(".tmp")), false, "no lock temp is left behind");
	});
});

test("a FIFO todo lock guard fails closed without blocking or changing the lock or todo", LINUX_ONLY, async () => {
	const dir = await mkdtemp(path.join(tmpdir(), "todos-guard-fifo-"));
	await withFixtureCleanup(async ({ spawn, cleanup }) => {
		cleanup(() => rm(dir, { recursive: true, force: true }));
		const id = "e6f7a8b9";
		const filePath = path.join(dir, `${id}.md`);
		const lockPath = path.join(dir, `${id}.lock`);
		const guardPath = lockGuardPath(dir, id);
		const seed = todoSeed(id, "base");
		await writeFile(filePath, seed, "utf8");
		await writeLock(dir, id, {
			id,
			pid: await deadPid(),
			token: "dead-token",
			session: "old.jsonl",
			created_at: new Date().toISOString(),
		});
		const mkfifo = spawnSync("/usr/bin/mkfifo", [guardPath], { encoding: "utf8", timeout: 5_000 });
		assert.equal(mkfifo.status, 0, `mkfifo failed: ${mkfifo.stderr}`);
		assert.equal((await lstat(guardPath)).isFIFO(), true);

		const child = await spawn({ todoDir: dir });
		await assertToolCallRejects(
			child.call(
				{ action: "append", id, body: "must-not-run" },
				{ phase: "guard failure", timeoutMs: 3_000 },
			),
			/guard|regular file|coordination/i,
		);
		assert.equal(
			(JSON.parse(await readFile(lockPath, "utf8")) as { token: string }).token,
			"dead-token",
			"a coordination failure leaves the existing lock token unchanged",
		);
		assert.equal(await readFile(filePath, "utf8"), seed, "a coordination failure leaves todo bytes unchanged");
		assert.equal(child.events.length, 0, "a coordination failure publishes no event");
		assert.equal((await lstat(guardPath)).isFIFO(), true, "the FIFO guard inode is not replaced or unlinked");
		const entries = await readdir(dir);
		assert.equal(entries.some((entry) => entry.includes(".tmp")), false, "no lock temp is left behind");
	});
});

for (const originalMode of [0o600, 0o640, 0o400]) {
	test(
		`replacing a ${originalMode.toString(8)} todo keeps it private through staging`, POSIX_ONLY,
		async () => {
			await withTodoTool(async (call, { dir }) => {
				const created = await call("create", { action: "create", title: "private", body: "old-body" });
				const id = (created.details.todo as { id: string }).id;
				const filePath = path.join(dir, `${id}.md`);
				await chmod(filePath, originalMode);
				const before = await readFile(filePath);
				assert.equal((await stat(filePath)).mode & 0o777, originalMode);

				await withFixtureCleanup(async ({ spawn }) => {
					const child = await spawn({
						umask: 0o022,
						recordStageOpen: { todoId: id },
						beforeRenameBlock: true,
					});
					const updateCall = child.beginCall({ action: "update", id, title: "private", body: "new-body" });
					const stageCreated = await child.waitFor(
						(message) => message.type === "stageCreated",
						"stage creation",
						{ phase: "stage creation" },
					);
					const beforeRename = await child.waitFor(
						(message) => message.type === "beforeRename",
						"populated stage",
						{ phase: "rename barrier" },
					);
					const expectedStageMode = originalMode & 0o600;
					assert.equal(
						Number(stageCreated.mode),
						expectedStageMode,
						"the stage starts at the restrictively intersected creation mode before content",
					);
					assert.equal(
						Number(stageCreated.mode) & ~originalMode,
						0,
						"the stage never grants a permission bit the existing todo lacked",
					);
					const stagePath = String(beforeRename.tempPath);
					assert.equal(stagePath.endsWith(".md"), false, "the stage is not a live todo name");
					assert.equal((await stat(stagePath)).mode & 0o777, originalMode, "populated stage keeps original mode");
					assert.match(await readFile(stagePath, "utf8"), /new-body/);
					assert.equal((await stat(filePath)).mode & 0o777, originalMode, "live todo keeps its mode until rename");
					assert.deepEqual(await readFile(filePath), before, "live bytes are untouched until rename");

					await child.release(String(beforeRename.blockId));
					const updated = await updateCall.result({ phase: "update result" });
					assert.equal(updated.details.error, undefined);
					assert.equal(updated.details.action, "update");
					assert.equal((await stat(filePath)).mode & 0o777, originalMode, "replacement keeps exact mode");
					assert.match(await readFile(filePath, "utf8"), /new-body/);
					await child.waitFor(
						(message) => message.type === "event" && message.channel === "orchestrator:todo-changed",
						"update event",
						{ phase: "update event" },
					);
					assert.equal(child.events.length, 1, "exactly one success event is published");
					assert.equal(child.events[0].payload.action, "update");
				});
			});
		},
	);
}

for (const failure of ["read", "apply"] as const) {
	test(`a mode ${failure} failure preserves the original todo and publishes no event`, POSIX_ONLY, async () => {
		await withTodoTool(async (call, { dir }) => {
			const created = await call("create", { action: "create", title: "private", body: "kept" });
			const id = (created.details.todo as { id: string }).id;
			const filePath = path.join(dir, `${id}.md`);
			await chmod(filePath, 0o600);
			const before = await readFile(filePath);
			const config =
				failure === "read"
					? { umask: 0o022, failStatPath: filePath }
					: { umask: 0o022, failChmod: true };
			await withFixtureCleanup(async ({ spawn }) => {
				const child = await spawn(config);
				await assertToolCallRejects(
					child.call(
						{ action: "update", id, title: "private", body: "replaced" },
						{ phase: "mode failure result" },
					),
					new RegExp(failure === "read" ? "injected stat failure" : "injected chmod failure"),
				);
				assert.equal(child.events.length, 0, "no mutation event on a failed mode operation");
				assert.deepEqual(await readFile(filePath), before, "original bytes remain");
				assert.equal((await stat(filePath)).mode & 0o777, 0o600, "original mode remains");
				const entries = await readdir(dir);
				const expectedEntries = process.platform === "linux"
					? [`.${id}.lock.guard`, `${id}.md`].sort()
					: [`${id}.md`];
				assert.deepEqual(
					entries.sort(),
					expectedEntries,
					"only the platform's persistent guard, if any, remains; no stage or lock is left behind",
				);
				const listed = await call("list", { action: "list" });
				assert.equal((listed.details.todos as unknown[]).length, 1, "list ignores the hidden guard file");
				assert.equal(listed.text.includes(".guard"), false, "list text never exposes the guard file");
			});
		});
	});
}

test("a hard-killed todo writer leaves the live todo untouched and a fresh writer reclaims", POSIX_ONLY, async () => {
	await withTodoTool(async (call, { dir }) => {
		const created = await call("create", { action: "create", title: "kept", body: "kept" });
		const id = (created.details.todo as { id: string }).id;
		const filePath = path.join(dir, `${id}.md`);
		const lockPath = path.join(dir, `${id}.lock`);
		await chmod(filePath, 0o600);
		const originalBytes = await readFile(filePath);
		const originalMode = (await stat(filePath)).mode & 0o777;

		await withFixtureCleanup(async ({ spawn }) => {
			const writer = await spawn({ beforeRenameBlock: true });
			const updateCall = writer.beginCall({ action: "update", id, title: "kept", body: "replaced" });
			const beforeRename = await writer.waitFor(
				(message) => message.type === "beforeRename",
				"writer paused after sync/close before rename",
				{ phase: "rename barrier" },
			);
			assert.equal(updateCall.id.length > 0, true, "the killed writer call was sent before the barrier");
			const stagePath = String(beforeRename.tempPath);
			assert.equal(stagePath.endsWith(".md"), false);
			assert.equal(existsSync(stagePath), true, "the staged file exists before the hard kill");
			assert.ok(writer.child.pid);

			writer.child.kill("SIGKILL");
			const exit = await writer.waitForExit(undefined, "kill wait");
			assert.equal(exit.code, null, "the writer died from a signal");
			assert.equal(exit.signal, "SIGKILL", "the writer was killed with SIGKILL");

			assert.deepEqual(await readFile(filePath), originalBytes, "live bytes are unchanged before retry");
			assert.equal((await stat(filePath)).mode & 0o777, originalMode, "live mode is unchanged before retry");
			assert.equal(writer.events.length, 0, "no success event was observed before retry");
			const listed = await call("list", { action: "list" });
			const todos = listed.details.todos as { id: string; title: string }[];
			assert.equal(todos.length, 1, "list still returns only the original todo");
			assert.equal(todos[0].id, id);
			assert.equal(todos[0].title, "kept");
			assert.equal(existsSync(lockPath), true, "the dead writer left its lock for reclamation");

			const recovered = await call("update", { action: "update", id, title: "kept", body: "recovered" });
			assert.equal(recovered.details.error, undefined);
			assert.equal(recovered.details.action, "update");
			assert.match(await readFile(filePath, "utf8"), /recovered/);
			assert.equal(existsSync(lockPath), false, "the fresh writer releases the reclaimed lock");
		});
	});
});

function todoSeedWith(id: string, status: string, createdAt: string, body: string): string {
	return `${JSON.stringify(
		{ id, title: "seed", tags: [], status, created_at: createdAt },
		null,
		2,
	)}\n\n${body}\n`;
}

function deferredBarrier(label: string, timeoutMs = 10_000): { promise: Promise<void>; resolve: () => void } {
	let resolveFn: () => void = () => undefined;
	const promise = new Promise<void>((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error(`timed out after ${timeoutMs}ms waiting for ${label}`)), timeoutMs);
		resolveFn = () => {
			clearTimeout(timer);
			resolve();
		};
	});
	void promise.catch(() => undefined);
	return { promise, resolve: resolveFn };
}

function gcStartupContext(
	dir: string,
	options: { hasUI?: boolean; onPrompt?: () => void; sessionId?: string } = {},
) {
	const sessionId = options.sessionId ?? "gc-session";
	return {
		cwd: process.cwd(),
		hasUI: options.hasUI ?? false,
		ui: {
			confirm: async () => {
				options.onPrompt?.();
				return false;
			},
			notify: () => undefined,
		},
		sessionManager: {
			getSessionId: () => sessionId,
			getSessionFile: () => path.join(dir, `${sessionId}.jsonl`),
		},
	};
}

const DAY_MS = 24 * 60 * 60 * 1000;

function expiredIso(days = 30): string {
	return new Date(Date.now() - days * DAY_MS).toISOString();
}

async function writeGcSettings(dir: string, settings: { gc: boolean; gcDays: number }): Promise<void> {
	await writeFile(path.join(dir, "settings.json"), JSON.stringify(settings), "utf8");
}

test("startup GC skips a busy replacement and leaves the writer's private mode and event intact", POSIX_ONLY, async () => {
	await withTodoTool(async (_call, { dir, fire }) => {
		const id = "aa11bb22";
		const filePath = path.join(dir, `${id}.md`);
		await writeFile(filePath, todoSeedWith(id, "closed", expiredIso(), "private-kept"), "utf8");
		await chmod(filePath, 0o600);
		await writeGcSettings(dir, { gc: true, gcDays: 7 });

		let prompted = false;
		const gcCtx = gcStartupContext(dir, {
			hasUI: true,
			onPrompt: () => {
				prompted = true;
			},
		});
		await withFixtureCleanup(async ({ spawn }) => {
			const child = await spawn({
				umask: 0o022,
				recordStageOpen: { todoId: id },
				blockModeLookup: true,
				beforeRenameBlock: true,
			});
			const updateCall = child.beginCall({ action: "update", id, status: "open", body: "reopened-private" });
			const paused = await child.waitFor(
				(message) => message.type === "beforeModeLookup",
				"writer paused after read before mode lookup",
				{ phase: "mode lookup barrier" },
			);
			assert.equal(String(paused.filePath), filePath);

			await fire("session_start", {}, gcCtx);
			assert.equal(prompted, false, "GC must not prompt for a busy candidate");
			assert.equal(existsSync(filePath), true, "GC must not delete the busy writer's todo");
			assert.equal((await stat(filePath)).mode & 0o777, 0o600, "live mode stays private while the writer is paused");

			child.release(String(paused.blockId));
			const stageCreated = await child.waitFor(
				(message) => message.type === "stageCreated",
				"private stage creation",
				{ phase: "stage creation" },
			);
			const beforeRename = await child.waitFor(
				(message) => message.type === "beforeRename",
				"populated private stage",
				{ phase: "rename barrier" },
			);
			assert.equal(Number(stageCreated.mode), 0o600, "the stage starts private before any content");
			assert.equal(
				(await stat(String(beforeRename.tempPath))).mode & 0o777,
				0o600,
				"the populated stage keeps the original private mode",
			);
			assert.equal((await stat(filePath)).mode & 0o777, 0o600, "the live todo stays private before rename");

			await child.release(String(beforeRename.blockId));
			const updated = await updateCall.result({ phase: "update result" });
			assert.equal(updated.details.error, undefined);
			assert.equal(updated.details.action, "update");
			await child.waitFor(
				(message) => message.type === "event" && message.channel === "orchestrator:todo-changed",
				"writer success event",
				{ phase: "writer event" },
			);
			assert.equal(child.events.length, 1, "exactly one success event is published");
			assert.equal((await stat(filePath)).mode & 0o777, 0o600, "the replacement stays private");
			const current = await readFile(filePath, "utf8");
			assert.match(current, /"status": "open"/);
			assert.match(current, /reopened-private/);

			await fire("session_start", {}, gcCtx);
			assert.equal(prompted, false, "later GC still does not prompt");
			assert.equal(existsSync(filePath), true, "GC preserves the reopened todo");
		});
	});
});

test("GC rereads eligibility under the todo lock and preserves a todo reopened after discovery", POSIX_ONLY, async () => {
	await withTodoTool(async (call, { dir, fire }) => {
		const id = "bb22cc33";
		const filePath = path.join(dir, `${id}.md`);
		await writeFile(filePath, todoSeedWith(id, "closed", expiredIso(), "old-closed"), "utf8");
		await chmod(filePath, 0o600);
		await writeGcSettings(dir, { gc: true, gcDays: 7 });

		const paused = deferredBarrier("GC candidate discovery");
		let releaseResolve: () => void = () => undefined;
		const release = new Promise<void>((resolve) => {
			releaseResolve = resolve;
		});
		let gcPromise: Promise<void> | undefined;
		try {
			__test__.setBeforeGcCandidateLock(async (candidate) => {
				if (candidate.id === id) {
					paused.resolve();
					await release;
				}
			});
			gcPromise = fire("session_start", {}, gcStartupContext(dir));
			await paused.promise;

			const reopened = await call("update", { action: "update", id, status: "open", body: "reopened-after-discovery" });
			assertSuccess(reopened.details, "update");
			releaseResolve();
			await gcPromise;
			gcPromise = undefined;
			assert.equal(existsSync(filePath), true, "GC preserves the reopened todo");
			const content = await readFile(filePath, "utf8");
			assert.match(content, /"status": "open"/);
			assert.match(content, /reopened-after-discovery/);
			assert.equal((await stat(filePath)).mode & 0o777, 0o600);
		} finally {
			__test__.setBeforeGcCandidateLock(undefined);
			releaseResolve();
			if (gcPromise) await gcPromise.catch(() => undefined);
		}
	});
});

test("startup GC skips busy and unverifiable candidates without prompting or aborting", LINUX_ONLY, async () => {
	await withTodoTool(async (_call, { dir, fire }) => {
		const busyId = "cc33dd44";
		const busyPath = path.join(dir, `${busyId}.md`);
		await writeFile(busyPath, todoSeedWith(busyId, "closed", expiredIso(), "busy"), "utf8");
		await writeLock(dir, busyId, {
			id: busyId,
			pid: process.pid,
			token: "live-owner-token",
			session: "live.jsonl",
			created_at: new Date().toISOString(),
		});

		const unverifiableId = "dd44ee55";
		const unverifiablePath = path.join(dir, `${unverifiableId}.md`);
		await writeFile(unverifiablePath, todoSeedWith(unverifiableId, "closed", expiredIso(), "unverifiable"), "utf8");
		const guardPath = lockGuardPath(dir, unverifiableId);
		await writeFile(path.join(dir, "guard-target"), "untouched", "utf8");
		await symlink(path.join(dir, "guard-target"), guardPath);

		const collectId = "ee55ff66";
		const collectPath = path.join(dir, `${collectId}.md`);
		await writeFile(collectPath, todoSeedWith(collectId, "closed", expiredIso(), "collect"), "utf8");
		await writeGcSettings(dir, { gc: true, gcDays: 7 });

		let prompted = false;
		await fire(
			"session_start",
			{},
			gcStartupContext(dir, {
				hasUI: true,
				onPrompt: () => {
					prompted = true;
				},
			}),
		);
		assert.equal(prompted, false, "GC must never prompt for busy or unverifiable candidates");
		assert.equal(existsSync(busyPath), true, "a busy candidate is skipped");
		assert.equal(existsSync(unverifiablePath), true, "an unverifiable candidate is skipped");
		assert.equal(existsSync(collectPath), false, "other eligible candidates are still collected");
		assert.equal((await lstat(guardPath)).isSymbolicLink(), true, "the unverifiable guard symlink is untouched");
	});
});

test("a replacement removed between read and mode lookup fails without a stage, recreation or event", POSIX_ONLY, async () => {
	await withTodoTool(async (call, { dir }) => {
		const created = await call("create", { action: "create", title: "gone", body: "private-body" });
		const id = (created.details.todo as { id: string }).id;
		const filePath = path.join(dir, `${id}.md`);
		await chmod(filePath, 0o600);
		await withFixtureCleanup(async ({ spawn }) => {
			const child = await spawn({
				umask: 0o022,
				blockModeLookup: true,
				recordStageOpen: { todoId: id },
			});
			const updateCall = child.beginCall({ action: "update", id, title: "gone", body: "replacement-body" });
			const paused = await child.waitFor(
				(message) => message.type === "beforeModeLookup",
				"writer paused before replacement mode lookup",
				{ phase: "mode lookup barrier" },
			);
			assert.equal(String(paused.filePath), filePath);
			await rm(filePath);
			child.release(String(paused.blockId));
			await assertToolCallRejects(
				updateCall.result({ phase: "missing replacement result" }),
				/Todo replacement target is missing/i,
			);
			assert.equal(existsSync(filePath), false, "the removed replacement is not recreated");
			assert.equal(child.events.length, 0, "no success event is published");
			assert.equal(
				child.messages.some((message) => message.type === "stageCreated"),
				false,
				"no stage is opened for a missing replacement",
			);
			const entries = await readdir(dir);
			assert.equal(entries.some((entry) => entry.includes(".tmp")), false, "no stage file is left behind");
		});
	});
});

test("a nonregular replacement target fails closed without a stage or event", POSIX_ONLY, async () => {
	await withTodoTool(async (call, { dir }) => {
		const created = await call("create", { action: "create", title: "not-file", body: "private-body" });
		const id = (created.details.todo as { id: string }).id;
		const filePath = path.join(dir, `${id}.md`);
		await chmod(filePath, 0o600);
		await withFixtureCleanup(async ({ spawn }) => {
			const child = await spawn({
				umask: 0o022,
				blockModeLookup: true,
				recordStageOpen: { todoId: id },
			});
			const updateCall = child.beginCall({ action: "update", id, title: "not-file", body: "replacement-body" });
			const paused = await child.waitFor(
				(message) => message.type === "beforeModeLookup",
				"writer paused before nonregular target lookup",
				{ phase: "mode lookup barrier" },
			);
			await rm(filePath);
			await mkdir(filePath);
			child.release(String(paused.blockId));
			await assertToolCallRejects(
				updateCall.result({ phase: "nonregular replacement result" }),
				/Todo replacement target is not a regular file/i,
			);
			assert.equal((await lstat(filePath)).isDirectory(), true, "the nonregular target is left untouched");
			assert.equal(child.events.length, 0, "no success event is published");
			assert.equal(
				child.messages.some((message) => message.type === "stageCreated"),
				false,
				"no stage is opened for a nonregular replacement",
			);
			const entries = await readdir(dir);
			assert.equal(entries.some((entry) => entry.includes(".tmp")), false, "no stage file is left behind");
		});
	});
});

test("startup GC collects uncontended expired closed todos and an update after GC does not recreate them", POSIX_ONLY, async () => {
	await withTodoTool(async (call, { dir, events, fire }) => {
		const expiredClosed = "ff11ee22";
		const openOld = "ee22dd33";
		const recentClosed = "dd33cc44";
		const expiredPath = path.join(dir, `${expiredClosed}.md`);
		const openPath = path.join(dir, `${openOld}.md`);
		const recentPath = path.join(dir, `${recentClosed}.md`);
		await writeFile(expiredPath, todoSeedWith(expiredClosed, "closed", expiredIso(), "collect-me"), "utf8");
		await writeFile(openPath, todoSeedWith(openOld, "open", expiredIso(), "keep-open"), "utf8");
		await writeFile(recentPath, todoSeedWith(recentClosed, "closed", new Date().toISOString(), "keep-recent"), "utf8");
		await writeGcSettings(dir, { gc: true, gcDays: 7 });

		await fire("session_start", {}, gcStartupContext(dir));
		assert.equal(existsSync(expiredPath), false, "an uncontended expired closed todo is collected");
		assert.equal(existsSync(openPath), true, "an old open todo is preserved");
		assert.equal(existsSync(recentPath), true, "a closed todo newer than the cutoff is preserved");

		const updateAfterGc = await call("update", { action: "update", id: expiredClosed, title: "back", body: "recreate" });
		assert.ok(updateAfterGc.details.error, "an update after GC reports not found");
		assert.equal(updateAfterGc.details.todo, undefined);
		assert.equal(existsSync(expiredPath), false, "the GC-deleted todo is not recreated");
		assert.equal(events.length, 0, "the failed update publishes no event");

		await writeGcSettings(dir, { gc: false, gcDays: 7 });
		const disabledId = "cc44bb55";
		const disabledPath = path.join(dir, `${disabledId}.md`);
		await writeFile(disabledPath, todoSeedWith(disabledId, "closed", expiredIso(), "gc-disabled"), "utf8");
		await fire("session_start", {}, gcStartupContext(dir));
		assert.equal(existsSync(disabledPath), true, "GC disabled still preserves expired closed todos");
	});
});

test("a genuine todo create still follows the process umask", POSIX_ONLY, async () => {
	await withTodoTool(async (_call, { dir }) => {
		await withFixtureCleanup(async ({ spawn }) => {
			const child = await spawn({ umask: 0o022 });
			const created = await child.call({ action: "create", title: "umask", body: "new-todo" });
			assert.equal(created.details.error, undefined);
			assertSuccess(created.details, "create");
			const id = (created.details.todo as { id: string }).id;
			const filePath = path.join(dir, `${id}.md`);
			assert.equal((await stat(filePath)).mode & 0o777, 0o644, "a new todo keeps umask-based permissions");
		});
	});
});

const stripSgrForWidth = (value: string): string => value.replace(/\x1b\[[0-9;]*m/g, "");

test("the UI-stubbed todo graph loads lightweight display wrapping with bounded positive and negative cases", () => {
	// Positive: plain words and ANSI-styled text wrap to the requested visible width without
	// splitting SGR sequences, and content is preserved apart from dropped wrap whitespace.
	const plain = wrapDisplayLines(["alpha beta gamma", "", "  leading spaces and long text"], 10);
	assert.ok(plain.length >= 4, "long lines are wrapped and the empty line is preserved");
	assert.ok(plain.includes(""), "empty display lines stay empty");
	assert.equal(plain[0], "alpha beta");
	assert.ok(plain.includes("  leading"), "leading indentation is retained when it fits");
	for (const line of plain) {
		assert.ok(stripSgrForWidth(line).length <= 10, `positive line exceeds width: ${JSON.stringify(line)}`);
	}

	const styled = wrapDisplayLines(["\x1b[31mred blue green\x1b[0m"], 10);
	assert.ok(styled.length >= 2, "styled text longer than width wraps");
	assert.ok(styled.some((line) => line.includes("\x1b[31m")), "wrap preserves the active SGR style");
	const joinedStyled = styled.join("");
	assert.equal(joinedStyled.replace(/\x1b\[[0-9;]*m/g, "").replace(/\s+/g, ""), "redbluegreen");
	assert.equal(
		joinedStyled.replace(/\x1b\[[0-9;]*m/g, "").includes("\x1b"),
		false,
		"wrap must not split ANSI escape sequences",
	);

	// Negative: an unbroken word must be hard-wrapped instead of escaping the width bound.
	const broken = wrapDisplayLines(["abcdefghijkl"], 4);
	assert.ok(broken.length >= 3, "long tokens are split across lines");
	assert.equal(broken.join(""), "abcdefghijkl");
	for (const line of broken) {
		assert.ok(stripSgrForWidth(line).length <= 4, `negative line exceeds width: ${JSON.stringify(line)}`);
		assert.notEqual(line, "abcdefghijkl", "the unbounded token must not pass through");
	}
});

