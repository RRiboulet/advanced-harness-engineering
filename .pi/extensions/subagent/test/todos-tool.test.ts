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
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { test } from "node:test";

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

