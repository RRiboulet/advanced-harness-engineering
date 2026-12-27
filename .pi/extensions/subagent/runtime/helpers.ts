// Runtime helpers shared by parent registration and compatibility exports:
// attach/flag parsing, wait bounds, tool exposure, timers, path/cwd validation,
// child session discovery and attach CLI handoff.

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { ToolExposure } from "@earendil-works/pi-coding-agent";

import type { RunRecord } from "../domain/run.ts";
import { shellQuote } from "../shell.ts";

export const ATTACH_FLAG = "attach-subagent";
const DEFAULT_WAIT_TIMEOUT_MS = 600_000;

export function tmuxSessionName(sessionId: string): string {
	return `pi-agent-${sessionId}`;
}

export function attachFlagValue(argv: string[]): string | undefined {
	const flag = `--${ATTACH_FLAG}`;
	for (let index = 2; index < argv.length; index++) {
		const argument = argv[index];
		if (argument === "--") break;
		if (argument === flag) {
			const value = argv[index + 1];
			return !value || value.startsWith("--") ? "" : value;
		}
		if (argument.startsWith(`${flag}=`)) return argument.slice(flag.length + 1);
	}
	return undefined;
}

export function updateAttachCommand(run: RunRecord): void {
	run.attachCommand = `pi --${ATTACH_FLAG} ${shellQuote(run.id)}`;
}

export function attachToSubagentAndExit(rawTarget: string): never {
	const target = rawTarget.trim();
	if (!target) {
		console.error(`Error: --${ATTACH_FLAG} requires the session id printed by the subagent tool.`);
		process.exit(2);
	}

	const cliPath = fileURLToPath(new URL("../attach-cli.ts", import.meta.url));
	const result = spawnSync(process.execPath, [cliPath, target], { stdio: "inherit" });
	if (result.error) {
		console.error(`Error attaching to subagent: ${result.error.message}`);
		process.exit(1);
	}
	process.exit(result.status ?? (result.signal ? 1 : 0));
}

/** "3s" for a 3000ms window, "0s" when confirming is disabled, "not waiting" for a negative one. */
export function formatConfirmWindow(ms: number): string {
	if (ms <= 0) return "time (confirmation is disabled)";
	return `${Math.round(ms / 1000)}s`;
}

/**
 * The wait bound for one `subagent_wait` call (local patch 19).
 *
 * A zero or negative bound means "check once and return the current state": a
 * timed-out wait is a result rather than an error, so an unusable number
 * degrades to that instead of throwing or silently waiting out the default.
 */
export function resolveWaitTimeout(timeoutMs: number | undefined): number {
	if (timeoutMs === undefined) return DEFAULT_WAIT_TIMEOUT_MS;
	if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs <= 0) return 0;
	// setTimeout clamps anything above 2^31-1 to 1 ms, which would report a
	// 24-day wait as an instant timeout.
	return Math.min(timeoutMs, 2_147_483_647);
}

/**
 * The exposure to register the management tools with, or undefined for `direct`.
 *
 * `undefined` means "declare them as usual", which is always correct — a tool the
 * model cannot find is worse than one it pays for — so this can only ever lose the
 * saving, never a capability.
 */
export function resolveManagementExposure(activeTools: readonly string[]): ToolExposure | undefined {
	// `getActiveTools()` is the RESOLVED set: settings layers, `--tools` and
	// `/tools` have all been applied by the time this runs, and only a genuinely
	// active tool can reach the model on demand. Reading the settings layer as well
	// would hide the tools in exactly the case where `--tools` switched codemode off.
	return activeTools.some((name) => name === "codemode" || name === "tool_search") ? "codemode" : undefined;
}

/**
 * Run `callback` every `intervalMs`, returning the function that stops it.
 *
 * `unref` matters: a widget ticker must never be the reason a session's event loop
 * stays alive (local patch 10). Module level and dependency-free so the mechanism
 * can be tested without a terminal, a tmux server or a run.
 */
export function startRepeatingRefresh(callback: () => void, intervalMs: number): () => void {
	const timer = setInterval(callback, intervalMs);
	timer.unref?.();
	return () => clearInterval(timer);
}

// A module-level binding rather than a direct call so the tests never start a
/**
 * A delay that gives up when its tool call is cancelled.
 *
 * The only cancellable caller left is the interrupt confirmation poll; the
 * removed blocking wait was the other one. Callers that do not care pass no
 * signal and simply get a sleep.
 */
export async function abortableDelay(ms: number, signal: AbortSignal | undefined): Promise<void> {
	if (signal?.aborted) throw new Error("Subagent polling aborted.");
	await new Promise<void>((resolve, reject) => {
		const cleanup = () => signal?.removeEventListener("abort", onAbort);
		const timer = setTimeout(() => {
			cleanup();
			resolve();
		}, ms);
		const onAbort = () => {
			clearTimeout(timer);
			cleanup();
			reject(new Error("Subagent polling aborted."));
		};
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

export async function validateCwd(cwd: string): Promise<void> {
	let info;
	try {
		info = await stat(cwd);
	} catch {
		throw new Error(`Subagent working directory does not exist: ${cwd}`);
	}
	if (!info.isDirectory()) throw new Error(`Subagent working directory is not a directory: ${cwd}`);
}

export function isSameOrDescendant(base: string, candidate: string): boolean {
	const relative = path.relative(base, candidate);
	return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

/**
 * The child's session file, discovering it for a standalone run that never
 * reported one.
 *
 * A standalone child is launched with `--session-dir <runDir>/session
 * --session-id <run id>`, and pi names the file `<timestamp>_<session id>.jsonl`
 * there. The parent does not learn the exact path until the child reports it in
 * `result.json`, so a run stopped before that — cancel, tmux failure — has to
 * find it to report the tokens it burned. The id suffix is tried first so a
 * leftover file from an earlier attempt in the same dir cannot be picked up;
 * the directory otherwise holds exactly one session for a standalone run.
 *
 * Uses the recorded `sessionFile` when there is one, which is also what every
 * non-standalone mode gets: lineage and fork write to a known path, and resume
 * appends to its ancestor's file (whose own session dir is empty).
 */
export async function findChildSessionFile(run: RunRecord): Promise<string | undefined> {
	if (run.sessionFile && existsSync(run.sessionFile)) return run.sessionFile;
	if (run.mode && run.mode !== "standalone") return run.sessionFile;
	const dir = path.join(run.runDir, "session");
	let entries: string[];
	try {
		entries = await readdir(dir);
	} catch {
		return run.sessionFile;
	}
	const jsonl = entries.filter((name) => name.endsWith(".jsonl"));
	const match = jsonl.find((name) => name.endsWith(`_${run.id}.jsonl`)) ?? (jsonl.length === 1 ? jsonl[0] : undefined);
	return match ? path.join(dir, match) : run.sessionFile;
}
