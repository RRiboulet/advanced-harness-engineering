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
import { fork, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import todosExtension, { __test__ } from "../../todos.ts";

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

interface TodoChildCallResult {
	text: string;
	details: Record<string, any>;
}

/** Parent half of the isolated todo writer used by the lock/mode/kill tests. */
class TodoChild {
	readonly child: ReturnType<typeof fork>;
	readonly messages: Record<string, any>[] = [];
	readonly events: { channel: string; payload: any }[] = [];
	private readonly consumed = new Set<Record<string, any>>();
	private readonly waiters: Array<{
		predicate: (message: Record<string, any>) => boolean;
		resolve: (message: Record<string, any>) => void;
		reject: (error: Error) => void;
		timer: NodeJS.Timeout;
	}> = [];
	private stderr = "";
	private exitResult?: { code: number | null; signal: NodeJS.Signals | null };
	private seq = 0;

	constructor(config: Record<string, any>) {
		const env: NodeJS.ProcessEnv = { ...process.env, TODOS_CHILD_CONFIG: JSON.stringify(config) };
		if (typeof config.todoDir === "string") env.PI_TODO_PATH = config.todoDir;
		this.child = fork(TODOS_CHILD_HELPER, [], {
			env,
			stdio: ["ignore", "ignore", "pipe", "ipc"],
		});
		this.child.stderr?.on("data", (chunk) => {
			this.stderr += chunk.toString();
		});
		this.child.on("message", (raw) => {
			const message = raw as Record<string, any>;
			if (!message || typeof message !== "object") return;
			if (message.type === "event") {
				this.events.push({ channel: String(message.channel), payload: message.payload });
			}
			this.messages.push(message);
			for (const waiter of [...this.waiters]) {
				if (waiter.predicate(message)) {
					clearTimeout(waiter.timer);
					this.waiters.splice(this.waiters.indexOf(waiter), 1);
					this.consumed.add(message);
					waiter.resolve(message);
				}
			}
		});
		this.child.on("exit", (code, signal) => {
			this.exitResult = { code, signal };
			for (const waiter of [...this.waiters]) {
				clearTimeout(waiter.timer);
				this.waiters.splice(this.waiters.indexOf(waiter), 1);
				waiter.reject(
					new Error(
						`todo child exited (code=${code}, signal=${signal}) while waiting; stderr=${this.stderr.trim()}`,
					),
				);
			}
		});
	}

	get exited(): boolean {
		return this.exitResult !== undefined;
	}

	waitFor(
		predicate: (message: Record<string, any>) => boolean,
		label: string,
		timeoutMs = 5000,
	): Promise<Record<string, any>> {
		const buffered = this.messages.find((message) => !this.consumed.has(message) && predicate(message));
		if (buffered) {
			this.consumed.add(buffered);
			return Promise.resolve(buffered);
		}
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				const index = this.waiters.findIndex((waiter) => waiter.timer === timer);
				if (index >= 0) this.waiters.splice(index, 1);
				reject(new Error(`timed out waiting for ${label}; stderr=${this.stderr.trim()}`));
			}, timeoutMs);
			this.waiters.push({ predicate, resolve, reject, timer });
		});
	}

	send(message: Record<string, unknown>): void {
		if (this.exited || !this.child.connected) throw new Error("todo child IPC is closed");
		this.child.send(message);
	}

	release(blockId: string): void {
		this.send({ type: "release", blockId });
	}

	async call(params: Record<string, unknown>, timeoutMs = 5000): Promise<TodoChildCallResult> {
		const id = `call-${++this.seq}`;
		this.send({ type: "call", id, params });
		const message = await this.waitFor(
			(item) => (item.type === "result" || item.type === "callError") && item.id === id,
			`result for ${id}`,
			timeoutMs,
		);
		if (message.type === "callError") throw new Error(String(message.message));
		return {
			text: String(message.text ?? ""),
			details: (message.details ?? {}) as Record<string, any>,
		};
	}

	waitForExit(timeoutMs = 5000): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
		if (this.exitResult) return Promise.resolve(this.exitResult);
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				reject(new Error(`timed out waiting for child exit; stderr=${this.stderr.trim()}`));
			}, timeoutMs);
			this.child.once("exit", (code, signal) => {
				clearTimeout(timer);
				resolve({ code, signal });
			});
		});
	}

	async dispose(): Promise<void> {
		if (this.exited) return;
		try {
			this.child.kill("SIGKILL");
		} catch {
			// The child already exited between the check and the kill.
		}
		await this.waitForExit(2000).catch(() => undefined);
	}
}

async function spawnTodoChild(config: Record<string, any> = {}): Promise<TodoChild> {
	const child = new TodoChild(config);
	try {
		await child.waitFor((message) => message.type === "ready", "child ready");
		return child;
	} catch (error) {
		await child.dispose();
		throw error;
	}
}

function countOccurrences(haystack: string, needle: string): number {
	return haystack.split(needle).length - 1;
}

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

test("a delayed stale reclaim cannot remove a live successor lock or enter its mutation", POSIX_ONLY, async () => {
	const dir = await mkdtemp(path.join(tmpdir(), "todos-reclaim-race-"));
	let reclaimer: TodoChild | undefined;
	let contender: TodoChild | undefined;
	try {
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
		reclaimer = await spawnTodoChild({ todoDir: dir, blockUnlinkPath: lockPath, beforeRenameBlock: true });
		contender = await spawnTodoChild({ todoDir: dir, beforeRenameBlock: true });

		const reclaimerFirst = reclaimer.call({ action: "append", id, body: "from-b" });
		reclaimerFirst.catch(() => undefined);
		const beforeUnlink = await reclaimer.waitFor(
			(message) => message.type === "beforeUnlink",
			"reclaimer paused before stale unlink",
		);

		const contenderFirst = contender.call({ action: "append", id, body: "from-c" });
		contenderFirst.catch(() => undefined);
		const contenderOutcome = await contender.waitFor(
			(message) => message.type === "beforeRename" || message.type === "result" || message.type === "callError",
			"contender outcome while stale unlink is paused",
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
		const blockedResult = await contenderFirst;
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
		);
		const liveInfo = JSON.parse(await readFile(lockPath, "utf8")) as { pid: number; token: string };
		assert.equal(liveInfo.pid, reclaimer.child.pid);
		assert.notEqual(liveInfo.token, "dead-token");
		assert.equal(await readFile(filePath, "utf8"), seed, "the winner has not renamed yet");

		const duringMutation = await contender.call({ action: "append", id, body: "from-c" });
		assert.ok(duringMutation.details.error, "a live owner inside mutation refuses the loser");
		assert.deepEqual(
			JSON.parse(await readFile(lockPath, "utf8")),
			liveInfo,
			"the loser does not change the winner's live token",
		);
		assert.equal(await readFile(filePath, "utf8"), seed, "the loser does not enter or alter the mutation");
		assert.equal(contender.events.length, 0, "the loser publishes no success event");

		await reclaimer.release(String(reclaimerRename.blockId));
		const reclaimerDone = await reclaimerFirst;
		assert.equal(reclaimerDone.details.error, undefined);
		assert.equal(reclaimerDone.details.action, "append");
		await reclaimer.waitFor(
			(message) => message.type === "event" && message.channel === "orchestrator:todo-changed",
			"winner mutation event",
		);
		assert.equal(reclaimer.events.length, 1);
		assert.equal(existsSync(lockPath), false, "the winner releases its lock");
		const afterWinner = await readFile(filePath, "utf8");
		assert.equal(countOccurrences(afterWinner, "from-b"), 1);
		assert.equal(countOccurrences(afterWinner, "from-c"), 0);

		const contenderFinal = contender.call({ action: "append", id, body: "from-c" });
		contenderFinal.catch(() => undefined);
		const contenderRename = await contender.waitFor(
			(message) => message.type === "beforeRename",
			"retried contender enters its mutation",
		);
		await contender.release(String(contenderRename.blockId));
		const contenderDone = await contenderFinal;
		assert.equal(contenderDone.details.error, undefined);
		assert.equal(contenderDone.details.action, "append");
		await contender.waitFor(
			(message) => message.type === "event" && message.channel === "orchestrator:todo-changed",
			"loser retry mutation event",
		);
		assert.equal(contender.events.length, 1);
		const finalText = await readFile(filePath, "utf8");
		assert.equal(countOccurrences(finalText, "from-b"), 1, "the winner's append survives once");
		assert.equal(countOccurrences(finalText, "from-c"), 1, "the retried loser's append survives once");
		assert.equal(existsSync(lockPath), false, "the retried writer releases its lock");
	} finally {
		await reclaimer?.dispose();
		await contender?.dispose();
		await rm(dir, { recursive: true, force: true });
	}
});

test("a symlinked todo directory shares the stale-reclaim guard", POSIX_ONLY, async () => {
	const root = await mkdtemp(path.join(tmpdir(), "todos-guard-alias-"));
	const realDir = path.join(root, "real");
	const aliasDir = path.join(root, "alias");
	let reclaimer: TodoChild | undefined;
	let contender: TodoChild | undefined;
	try {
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

		reclaimer = await spawnTodoChild({
			todoDir: realDir,
			blockUnlinkPath: lockPath,
			beforeRenameBlock: true,
		});
		contender = await spawnTodoChild({ todoDir: aliasDir, beforeRenameBlock: true });

		const reclaimerFirst = reclaimer.call({ action: "append", id, body: "from-real" });
		reclaimerFirst.catch(() => undefined);
		const beforeUnlink = await reclaimer.waitFor(
			(message) => message.type === "beforeUnlink",
			"reclaimer paused before stale unlink",
		);

		const contenderFirst = contender.call({ action: "append", id, body: "from-alias" }, 4000);
		contenderFirst.catch(() => undefined);
		const outcome = await contender.waitFor(
			(message) => message.type === "beforeRename" || message.type === "result" || message.type === "callError",
			"alias contender outcome while guard is held",
			4000,
		);
		assert.notEqual(
			outcome.type,
			"beforeRename",
			"a contender through a symlink alias must not bypass the physical reclaim guard",
		);
		const blocked = await contenderFirst;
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
		);
		await reclaimer.release(String(reclaimerRename.blockId));
		const reclaimerDone = await reclaimerFirst;
		assert.equal(reclaimerDone.details.error, undefined);
		assert.equal(countOccurrences(await readFile(filePath, "utf8"), "from-real"), 1);
		assert.equal(existsSync(lockPath), false);

		const retry = contender.call({ action: "append", id, body: "from-alias" });
		retry.catch(() => undefined);
		const retryRename = await contender.waitFor(
			(message) => message.type === "beforeRename",
			"alias contender retry enters its mutation",
		);
		await contender.release(String(retryRename.blockId));
		const retryDone = await retry;
		assert.equal(retryDone.details.error, undefined);
		const finalText = await readFile(filePath, "utf8");
		assert.equal(countOccurrences(finalText, "from-real"), 1, "the real-path update survives once");
		assert.equal(countOccurrences(finalText, "from-alias"), 1, "the alias retry update survives once");
	} finally {
		await reclaimer?.dispose();
		await contender?.dispose();
		await rm(root, { recursive: true, force: true });
	}
});

test("a paused reclaimer after unlink blocks acquisition without abandoning a live token", POSIX_ONLY, async () => {
	const dir = await mkdtemp(path.join(tmpdir(), "todos-reclaim-after-unlink-"));
	let reclaimer: TodoChild | undefined;
	let contender: TodoChild | undefined;
	try {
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

		reclaimer = await spawnTodoChild({
			todoDir: dir,
			blockAfterUnlinkPath: lockPath,
			beforeRenameBlock: true,
		});
		const reclaimerFirst = reclaimer.call({ action: "append", id, body: "from-reclaimer" });
		reclaimerFirst.catch(() => undefined);
		const afterUnlink = await reclaimer.waitFor(
			(message) => message.type === "afterUnlink",
			"reclaimer paused after stale unlink",
		);
		assert.equal(afterUnlink.path, lockPath);
		assert.equal(existsSync(lockPath), false, "the stale lock is already unlinked while the guard is held");

		contender = await spawnTodoChild({ todoDir: dir });
		const refused = await contender.call({ action: "append", id, body: "from-contender" }, 4000);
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
		);
		await reclaimer.release(String(reclaimerRename.blockId));
		const reclaimerDone = await reclaimerFirst;
		assert.equal(reclaimerDone.details.error, undefined);
		await reclaimer.waitFor(
			(message) => message.type === "event" && message.channel === "orchestrator:todo-changed",
			"reclaimer mutation event",
		);
		assert.equal(existsSync(lockPath), false, "the reclaimer releases its live token");
		assert.equal(countOccurrences(await readFile(filePath, "utf8"), "from-reclaimer"), 1);

		const retried = await contender.call({ action: "append", id, body: "from-contender" });
		assert.equal(retried.details.error, undefined);
		const finalText = await readFile(filePath, "utf8");
		assert.equal(countOccurrences(finalText, "from-reclaimer"), 1, "the reclaimer update survives once");
		assert.equal(countOccurrences(finalText, "from-contender"), 1, "the retried contender update survives once");
	} finally {
		await reclaimer?.dispose();
		await contender?.dispose();
		await rm(dir, { recursive: true, force: true });
	}
});

test("a killed reclaimer releases its recovery guard for a fresh contender", POSIX_ONLY, async () => {
	const dir = await mkdtemp(path.join(tmpdir(), "todos-reclaimer-kill-"));
	let reclaimer: TodoChild | undefined;
	let fresh: TodoChild | undefined;
	try {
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

		reclaimer = await spawnTodoChild({ todoDir: dir, blockUnlinkPath: lockPath });
		const doomed = reclaimer.call({ action: "append", id, body: "doomed" });
		doomed.catch(() => undefined);
		const beforeUnlink = await reclaimer.waitFor(
			(message) => message.type === "beforeUnlink",
			"reclaimer paused before stale unlink",
		);
		assert.equal(beforeUnlink.path, lockPath);
		reclaimer.child.kill("SIGKILL");
		const exit = await reclaimer.waitForExit();
		assert.equal(exit.code, null);
		assert.equal(exit.signal, "SIGKILL");
		assert.equal(
			(JSON.parse(await readFile(lockPath, "utf8")) as { token: string }).token,
			"dead-token",
			"the SIGKILLed reclaimer left the judged dead lock in place",
		);

		fresh = await spawnTodoChild({ todoDir: dir });
		const recovered = await fresh.call({ action: "append", id, body: "recovered" });
		assert.equal(recovered.details.error, undefined);
		assert.equal(recovered.details.action, "append");
		const finalText = await readFile(filePath, "utf8");
		assert.equal(countOccurrences(finalText, "recovered"), 1);
		assert.equal(existsSync(lockPath), false);
	} finally {
		await reclaimer?.dispose();
		await fresh?.dispose();
		await rm(dir, { recursive: true, force: true });
	}
});

test("a reclaimer killed after exclusive lock creation leaves no ambiguous lock and a fresh writer recovers", POSIX_ONLY, async () => {
	const dir = await mkdtemp(path.join(tmpdir(), "todos-lock-publish-kill-"));
	let reclaimer: TodoChild | undefined;
	let fresh: TodoChild | undefined;
	try {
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

		reclaimer = await spawnTodoChild({ todoDir: dir, blockLockOpen: { todoId: id } });
		const doomed = reclaimer.call({ action: "append", id, body: "doomed" });
		doomed.catch(() => undefined);
		const barrier = await reclaimer.waitFor(
			(message) => message.type === "beforeLockWrite",
			"reclaimer paused after exclusive lock-file creation before JSON",
		);
		const createdPath = String(barrier.path);

		reclaimer.child.kill("SIGKILL");
		const exit = await reclaimer.waitForExit();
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

		fresh = await spawnTodoChild({ todoDir: dir });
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
	} finally {
		await reclaimer?.dispose();
		await fresh?.dispose();
		await rm(dir, { recursive: true, force: true });
	}
});

test("distinct todo directories with the same filesystem identity share one reclaim guard", POSIX_ONLY, async () => {
	const root = await mkdtemp(path.join(tmpdir(), "todos-guard-identity-"));
	const dirA = path.join(root, "a");
	const dirB = path.join(root, "b");
	let reclaimer: TodoChild | undefined;
	let contender: TodoChild | undefined;
	try {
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
		reclaimer = await spawnTodoChild({
			todoDir: dirA,
			blockUnlinkPath: lockA,
			beforeRenameBlock: true,
			fakeDirIdentity,
		});
		contender = await spawnTodoChild({
			todoDir: dirB,
			beforeRenameBlock: true,
			fakeDirIdentity,
		});

		const reclaimerFirst = reclaimer.call({ action: "append", id, body: "from-a" });
		reclaimerFirst.catch(() => undefined);
		const beforeUnlink = await reclaimer.waitFor(
			(message) => message.type === "beforeUnlink",
			"reclaimer paused before stale unlink",
		);

		const contenderFirst = contender.call({ action: "append", id, body: "from-b" }, 4000);
		contenderFirst.catch(() => undefined);
		const outcome = await contender.waitFor(
			(message) => message.type === "beforeRename" || message.type === "result" || message.type === "callError",
			"contender outcome while identity-sharing guard is held",
			4000,
		);
		assert.notEqual(
			outcome.type,
			"beforeRename",
			"distinct pathnames with the same parent filesystem identity must share the guard",
		);
		const blocked = await contenderFirst;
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
		);
		const liveInfo = JSON.parse(await readFile(lockA, "utf8")) as { pid: number; token: string };
		assert.equal(liveInfo.pid, reclaimer.child.pid);
		assert.notEqual(liveInfo.token, "dead-token");
		await reclaimer.release(String(reclaimerRename.blockId));
		const reclaimerDone = await reclaimerFirst;
		assert.equal(reclaimerDone.details.error, undefined);
		assert.equal(countOccurrences(await readFile(fileA, "utf8"), "from-a"), 1);
		assert.equal(existsSync(lockA), false);

		const retried = contender.call({ action: "append", id, body: "from-b" });
		retried.catch(() => undefined);
		const retryRename = await contender.waitFor(
			(message) => message.type === "beforeRename",
			"retried contender enters its mutation",
		);
		await contender.release(String(retryRename.blockId));
		const retriedDone = await retried;
		assert.equal(retriedDone.details.error, undefined);
		const finalA = await readFile(fileA, "utf8");
		const finalB = await readFile(fileB, "utf8");
		assert.equal(countOccurrences(finalA, "from-a"), 1);
		assert.equal(countOccurrences(finalA, "from-b"), 0);
		assert.equal(countOccurrences(finalB, "from-b"), 1);
		assert.equal(countOccurrences(finalB, "from-a"), 0);
	} finally {
		await reclaimer?.dispose();
		await contender?.dispose();
		await rm(root, { recursive: true, force: true });
	}
});

test("a stat failure on the lock parent fails closed without a lexical fallback", POSIX_ONLY, async () => {
	const dir = await mkdtemp(path.join(tmpdir(), "todos-guard-stat-fail-"));
	let child: TodoChild | undefined;
	try {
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

		child = await spawnTodoChild({ todoDir: dir, failStatPath: dir });
		await assert.rejects(
			() => child!.call({ action: "append", id, body: "must-not-run" }),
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
	} finally {
		await child?.dispose();
		await rm(dir, { recursive: true, force: true });
	}
});

test("a failed stale reclaim releases the recovery guard", POSIX_ONLY, async () => {
	const dir = await mkdtemp(path.join(tmpdir(), "todos-reclaim-fail-"));
	let failed: TodoChild | undefined;
	let fresh: TodoChild | undefined;
	try {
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

		failed = await spawnTodoChild({ todoDir: dir, failBeforeStaleUnlink: true });
		await assert.rejects(
			() => failed!.call({ action: "append", id, body: "failed" }),
			/injected stale reclaim failure/,
		);
		assert.equal(await readFile(filePath, "utf8"), seed);
		assert.equal(
			(JSON.parse(await readFile(lockPath, "utf8")) as { token: string }).token,
			"dead-token",
		);

		fresh = await spawnTodoChild({ todoDir: dir });
		const recovered = await fresh.call({ action: "append", id, body: "after-failure" });
		assert.equal(recovered.details.error, undefined);
		assert.equal(recovered.details.action, "append");
		assert.equal(countOccurrences(await readFile(filePath, "utf8"), "after-failure"), 1);
		assert.equal(existsSync(lockPath), false);
	} finally {
		await failed?.dispose();
		await fresh?.dispose();
		await rm(dir, { recursive: true, force: true });
	}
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

				let child: TodoChild | undefined;
				try {
					child = await spawnTodoChild({
						umask: 0o022,
						recordStageOpen: { todoId: id },
						beforeRenameBlock: true,
					});
					const updatePromise = child.call({ action: "update", id, title: "private", body: "new-body" });
					updatePromise.catch(() => undefined);
					const stageCreated = await child.waitFor(
						(message) => message.type === "stageCreated",
						"stage creation",
					);
					const beforeRename = await child.waitFor(
						(message) => message.type === "beforeRename",
						"populated stage",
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
					const updated = await updatePromise;
					assert.equal(updated.details.error, undefined);
					assert.equal(updated.details.action, "update");
					assert.equal((await stat(filePath)).mode & 0o777, originalMode, "replacement keeps exact mode");
					assert.match(await readFile(filePath, "utf8"), /new-body/);
					await child.waitFor(
						(message) => message.type === "event" && message.channel === "orchestrator:todo-changed",
						"update event",
					);
					assert.equal(child.events.length, 1, "exactly one success event is published");
					assert.equal(child.events[0].payload.action, "update");
				} finally {
					await child?.dispose();
				}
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
			let child: TodoChild | undefined;
			try {
				child = await spawnTodoChild(config);
				await assert.rejects(
					() => child!.call({ action: "update", id, title: "private", body: "replaced" }),
					new RegExp(failure === "read" ? "injected stat failure" : "injected chmod failure"),
				);
				assert.equal(child.events.length, 0, "no mutation event on a failed mode operation");
				assert.deepEqual(await readFile(filePath), before, "original bytes remain");
				assert.equal((await stat(filePath)).mode & 0o777, 0o600, "original mode remains");
				const entries = await readdir(dir);
				assert.deepEqual(entries, [`${id}.md`], "no stage or lock is left behind");
			} finally {
				await child?.dispose();
			}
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

		let writer: TodoChild | undefined;
		try {
			writer = await spawnTodoChild({ beforeRenameBlock: true });
			const updatePromise = writer.call({ action: "update", id, title: "kept", body: "replaced" });
			updatePromise.catch(() => undefined);
			const beforeRename = await writer.waitFor(
				(message) => message.type === "beforeRename",
				"writer paused after sync/close before rename",
			);
			const stagePath = String(beforeRename.tempPath);
			assert.equal(stagePath.endsWith(".md"), false);
			assert.equal(existsSync(stagePath), true, "the staged file exists before the hard kill");
			assert.ok(writer.child.pid);

			writer.child.kill("SIGKILL");
			const exit = await writer.waitForExit();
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
		} finally {
			await writer?.dispose();
		}
	});
});

