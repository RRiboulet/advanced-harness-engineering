// Isolated child process for the todo tool's cross-process lock, mode and
// crash-recovery tests. Parent tests talk to it over the Node IPC channel.
// The child boots the real `todos.ts` extension factory against the temporary
// PI_TODO_PATH the parent supplies.
import { writeSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import todosExtension, { __test__ } from "../../todos.ts";

interface ChildConfig {
	umask?: number;
	blockUnlinkPath?: string;
	blockAfterUnlinkPath?: string;
	recordStageOpen?: { todoId: string };
	blockLockOpen?: { todoId: string };
	failStatPath?: string;
	fakeDirIdentity?: { paths: string[]; dev: string; ino: string };
	failChmod?: boolean;
	beforeRenameBlock?: boolean;
	blockModeLookup?: boolean;
	failBeforeStaleUnlink?: boolean;
	startupBarrier?: boolean;
	exitBeforeReady?: number | { code?: number; stderr?: string };
	neverReady?: boolean;
}

interface WireMessage {
	type: string;
	id?: string;
	blockId?: string;
	params?: Record<string, unknown>;
}

const config = JSON.parse(process.env.TODOS_CHILD_CONFIG ?? "{}") as ChildConfig;
const todosDir = process.env.PI_TODO_PATH;
if (!todosDir) throw new Error("todos-child requires PI_TODO_PATH");

if (typeof config.umask === "number") process.umask(config.umask);

const send = (message: Record<string, unknown>) => {
	if (typeof process.send === "function") process.send(message);
};

const pendingBlocks = new Map<string, () => void>();
let blockSeq = 0;
function block(blockId: string, message: Record<string, unknown>): Promise<void> {
	return new Promise((resolve) => {
		pendingBlocks.set(blockId, resolve);
		send({ ...message, blockId });
	});
}

const originalUnlink = fs.unlink;
if (config.blockUnlinkPath || config.blockAfterUnlinkPath) {
	let blockedBefore = false;
	let blockedAfter = false;
	fs.unlink = async (...args) => {
		const filePath = String(args[0]);
		if (!blockedBefore && config.blockUnlinkPath && filePath === config.blockUnlinkPath) {
			blockedBefore = true;
			const blockId = `unlink-${++blockSeq}`;
			await block(blockId, { type: "beforeUnlink", path: filePath });
		}
		const result = await originalUnlink.apply(fs, args);
		if (!blockedAfter && config.blockAfterUnlinkPath && filePath === config.blockAfterUnlinkPath) {
			blockedAfter = true;
			const blockId = `unlink-after-${++blockSeq}`;
			await block(blockId, { type: "afterUnlink", path: filePath });
		}
		return result;
	};
}

const originalOpen = fs.open;
if (config.recordStageOpen || config.blockLockOpen) {
	const stagePrefix = config.recordStageOpen ? `.${config.recordStageOpen.todoId}.md.` : undefined;
	const lockBaseName = config.blockLockOpen ? `${config.blockLockOpen.todoId}.lock` : undefined;
	fs.open = async (...args) => {
		const handle = await originalOpen.apply(fs, args);
		const [filePath, flags, mode] = args;
		if (
			typeof filePath === "string" &&
			flags === "wx" &&
			stagePrefix &&
			filePath.includes(stagePrefix) &&
			filePath.endsWith(".tmp")
		) {
			const stats = await handle.stat();
			send({
				type: "stageCreated",
				path: filePath,
				mode: stats.mode & 0o777,
				openMode: mode ?? null,
			});
		}
		if (typeof filePath === "string" && flags === "wx" && lockBaseName) {
			const baseName = path.basename(filePath);
			const isLockArtifact =
				baseName === lockBaseName ||
				(baseName.startsWith(`.${lockBaseName}.`) && baseName.endsWith(".tmp"));
			if (isLockArtifact) {
				const blockId = `lock-${++blockSeq}`;
				await block(blockId, { type: "beforeLockWrite", path: filePath });
			}
		}
		return handle;
	};
}

const originalStat = fs.stat;
if (config.failStatPath || config.fakeDirIdentity) {
	const fakePaths = new Set((config.fakeDirIdentity?.paths ?? []).map((item) => path.resolve(item)));
	fs.stat = async (filePath, ...rest) => {
		if (config.failStatPath && String(filePath) === config.failStatPath) {
			const error = new Error("injected stat failure");
			error.code = "EIO";
			throw error;
		}
		const stats = await originalStat.call(fs, filePath, ...rest);
		const options = rest[0];
		const wantsBigInt =
			typeof options === "object" && options !== null && (options as { bigint?: boolean }).bigint === true;
		if (
			config.fakeDirIdentity &&
			wantsBigInt &&
			fakePaths.has(path.resolve(String(filePath)))
		) {
			return Object.assign(Object.create(Object.getPrototypeOf(stats)), stats, {
				dev: BigInt(config.fakeDirIdentity.dev),
				ino: BigInt(config.fakeDirIdentity.ino),
			});
		}
		return stats;
	};
}

if (config.failChmod) {
	fs.chmod = async () => {
		const error = new Error("injected chmod failure") as NodeJS.ErrnoException;
		error.code = "EIO";
		throw error;
	};
}

if (config.beforeRenameBlock) {
	__test__.setBeforeTodoRename(async (tempPath, filePath) => {
		const blockId = `rename-${++blockSeq}`;
		await block(blockId, { type: "beforeRename", tempPath, filePath });
	});
}

if (config.blockModeLookup) {
	__test__.setBeforeReplacementModeLookup(async (filePath) => {
		const blockId = `mode-${++blockSeq}`;
		await block(blockId, { type: "beforeModeLookup", filePath });
	});
}

if (config.failBeforeStaleUnlink) {
	__test__.setBeforeStaleUnlink(() => {
		throw new Error("injected stale reclaim failure");
	});
}

let definition: { execute: (...args: unknown[]) => Promise<{ content: { text?: string }[]; details?: unknown }> } | undefined;
const pi = {
	on: () => undefined,
	events: {
		emit: (channel: string, payload: unknown) => send({ type: "event", channel, payload }),
	},
	registerTool: (tool: typeof definition) => {
		if (tool && (tool as { name?: string }).name === "todo") definition = tool;
	},
	registerCommand: () => undefined,
};
todosExtension(pi as never);
if (!definition) throw new Error("todos-child could not register the todo tool");

const sessionId = "todos-child-session";
const ctx = {
	cwd: process.cwd(),
	hasUI: false,
	ui: {
		confirm: async () => false,
		notify: () => undefined,
	},
	sessionManager: {
		getSessionId: () => sessionId,
		getSessionFile: () => path.join(todosDir, `${sessionId}.jsonl`),
	},
};

process.on("message", (raw: WireMessage) => {
	if (!raw || typeof raw !== "object") return;
	if (raw.type === "release") {
		const release = raw.blockId ? pendingBlocks.get(raw.blockId) : undefined;
		if (release && raw.blockId) {
			pendingBlocks.delete(raw.blockId);
			release();
		}
		return;
	}
	if (raw.type === "call" && raw.id) {
		const id = raw.id;
		const params = raw.params ?? {};
		send({ type: "callStart", id, action: params.action });
		void definition!
			.execute(`call-${id}`, params, undefined, undefined, ctx)
			.then((result) => {
				send({
					type: "result",
					id,
					text: result.content[0]?.text ?? "",
					details: result.details ?? {},
				});
			})
			.catch((error: unknown) => {
				send({
					type: "callError",
					id,
					message: error instanceof Error ? error.message : String(error),
				});
			});
	}
});

if (config.exitBeforeReady !== undefined) {
	const exit = typeof config.exitBeforeReady === "number" ? { code: config.exitBeforeReady } : config.exitBeforeReady;
	writeSync(2, exit.stderr ?? "injected child exit before ready\n");
	process.exit(exit.code ?? 7);
}
if (config.startupBarrier) {
	await block("startup-barrier", { type: "startupBarrier" });
}
if (config.neverReady) {
	writeSync(2, "injected never-ready child\n");
	send({ type: "neverReady" });
	setInterval(() => undefined, 1000);
} else {
	let netns: string | null = null;
	if (process.platform === "linux") {
		netns = await fs.readlink("/proc/self/ns/net").catch(() => null);
	}
	let dirDev: string | null = null;
	let dirIno: string | null = null;
	try {
		const dirStats = await fs.stat(todosDir, { bigint: true });
		dirDev = dirStats.dev.toString();
		dirIno = dirStats.ino.toString();
	} catch {
		// Leave absent when the fixture directory cannot be stated.
	}
	send({ type: "ready", netns, dirDev, dirIno });
}
