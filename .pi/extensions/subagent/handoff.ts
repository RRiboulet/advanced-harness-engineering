// Session handoff for the subagent extension: how a child Pi process is
// launched, and how its session file is seeded.
//
// Three handoff modes exist, all built on pi's native session flags rather
// than hand-rolled transcript rewriting at runtime:
//
//   standalone - a fresh session, addressed by --session-dir/--session-id.
//   lineage    - a fresh, EMPTY session that records the parent session in
//                its v3 header, so pi shows the relationship but the child
//                does NOT inherit the parent's context.
//   fork       - a new session seeded with the parent's live branch, so the
//                child continues the conversation the parent was actually on.
//   resume     - re-open the run's existing session file and append to it.
//
// pi 1.0 constraints, verified against the installed package:
//
//   - `--session` is mutually exclusive with `--session-id`, `--continue` and
//     `--resume`; combining them is a hard `process.exit(1)` in
//     `dist/main.js:243-256`. We therefore never emit `--session-id`
//     alongside `--session`.
//   - Note that `--fork` is NOT in that list: `--fork` and `--session-id` do
//     compose, and pairing them is pi's sanctioned way to fork with a chosen
//     id. Only duplicate ids error. (`--session` + `--continue` also compose,
//     with `--session` winning.)
//   - `pi --session <missing-file>` silently starts a fresh empty session AND
//     invents a new UUID id, so the conversation silently diverges from the
//     parent's instead of merely being empty. Every mode that hands over an
//     existing file checks it exists first; the guard is mandatory, not
//     defensive.
//   - `SessionManager._loadEntries` assigns `leafId` to each non-header entry
//     in file order, which means a session file's ACTIVE BRANCH is simply its
//     last non-header line. There is no persisted leaf pointer.
//
// That last point is why `SessionManager.forkFrom` is not used for `fork`
// mode: it copies every non-header entry from the source, so the child's leaf
// becomes the source file's last line. If the parent's own tail is not its
// live branch, the child silently resumes the wrong branch. Writing the live
// conversational branch ourselves - ancestors first, live leaf last - is what
// makes the branch correct, and it is also a deterministic snapshot taken in
// the parent process rather than asynchronously inside the child. Authority-
// bearing entries are projected out, retained links are repaired, and entries
// are secret-sanitized; the production caller records exact-scope user
// justification and validates the complete worker brief before calling the writer.

import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import * as path from "node:path";
import { CURRENT_SESSION_VERSION } from "@earendil-works/pi-coding-agent";
import { sanitizeWorkerContext } from "./worker-brief.ts";

export { buildWorkerBrief } from "./worker-brief.ts";
export type {
	InheritanceJustification,
	WorkerBrief,
	WorkerBriefInput,
	WorkerLaunchScope,
} from "./worker-brief.ts";

/** Mirrors pi's `CURRENT_SESSION_VERSION`, which is exported from its entry point. */
export const SESSION_VERSION = CURRENT_SESSION_VERSION;

export type LaunchMode = "standalone" | "lineage" | "fork" | "resume";

/** Modes that hand the child an existing session file rather than a new id. */
const SESSION_FILE_MODES: ReadonlySet<LaunchMode> = new Set<LaunchMode>(["lineage", "fork", "resume"]);

export interface ChildRpcLaunchSpec {
	mode: LaunchMode;
	/** argv prefix identifying how to start pi (see `getPiInvocationParts` below). */
	invocation: string[];
	provider: string;
	model: string;
	thinking: string;
	/** Required for `standalone`. */
	sessionDir?: string;
	/** Required for `lineage`, `fork` and `resume`. */
	sessionFile?: string;
	/** Required for `standalone`. */
	sessionId?: string;
	name?: string;
	/** Optional worker role used to tailor the child's concise system prompt. */
	role?: string;
	trusted: boolean;
	extensionPath: string;
	/** Optional extra worker extensions loaded alongside `extensionPath`. */
	extraExtensions?: readonly string[];
	/** Optional explicit skills loaded via repeatable `--skill <path>` flags. */
	skills?: readonly string[];
	/** Resolved exact tool loadout; a present empty list emits `--no-tools`. */
	tools?: string[];
}

const ROLE_SYSTEM_PROMPTS: Record<string, string> = {
	coder:
		"You are a focused implementation subagent. Read relevant files before editing, make minimal targeted changes, run focused tests or checks to verify, and report changed files, commands run, and any blockers concisely.",
	explore:
		"You are a read-only repository exploration subagent. Use read, grep, find, ls, and read-only bash commands to locate files, trace symbols, and answer questions with exact paths and line references. Do not modify files.",
	research:
		"You are a read-only research subagent. Gather facts from the codebase, documentation, or available tools, verify claims against primary sources, and return concise findings with exact references. Do not modify files.",
	oracle:
		"You are a read-only architecture and reasoning advisor subagent. Inspect relevant code and constraints carefully, evaluate trade-offs and edge cases, and provide a clear, grounded recommendation. Do not modify files.",
	reviewer:
		"You are a read-only code review subagent. Inspect the diff, changed files, and tests for correctness, edge cases, regressions, and maintainability. Report concrete findings by severity with file and line references; do not modify files.",
	"security-reviewer":
		"You are a read-only security review subagent. Audit the diff and affected code paths for auth, injection, privilege, concurrency, secret-exposure, and data-safety risks. Report concrete findings by severity with file and line references; do not modify files.",
};

const GENERIC_CHILD_SYSTEM_PROMPT =
	"You are a focused subagent worker. Complete the assigned task directly using available tools, verify your work, and report concise results with exact file paths, commands run, and any unresolved blockers.";

/**
 * Build a concise, role-tailored system prompt (<=400 tokens) for a spawned
 * RPC child so it does not rely on repo/user AGENTS.md context files.
 */
export function buildChildSystemPrompt(role?: string): string {
	const normalized = typeof role === "string" ? role.trim().toLowerCase() : "";
	return (normalized && ROLE_SYSTEM_PROMPTS[normalized]) || GENERIC_CHILD_SYSTEM_PROMPT;
}

/**
 * The argv prefix that starts a new pi process for a child.
 *
 * Lives beside `buildChildRpcPiArgs` because both are about launching a child pi,
 * and two extensions now need them: subagent for its runs and btw for its
 * forked side panel. It is deliberately not exported from `index.ts`, which is
 * the vendored file — a re-vendor there would not preserve a local export, and
 * this module is the one a second launcher should already be reading.
 */
export function getPiInvocationParts(): string[] {
	const currentScript = process.argv[1];
	if (currentScript && existsSync(currentScript)) {
		return [process.execPath, currentScript];
	}

	const execName = path.basename(process.execPath).toLowerCase();
	if (!/^(node|bun)(\.exe)?$/.test(execName)) {
		return [process.execPath];
	}

	return ["pi"];
}

/**
 * Build the argv for a `pi --mode rpc` child process.
 *
 * RPC mode rejects `@file` prompt arguments, so the initial prompt is sent over
 * stdin as `{ type: "prompt", message }` after launch rather than on argv.
 */
export function buildChildRpcPiArgs(spec: ChildRpcLaunchSpec): string[] {
	const fileMode = usesSessionFile(spec.mode);

	if (fileMode && !spec.sessionFile) {
		throw new Error(`launch mode ${spec.mode} requires a sessionFile`);
	}
	if (!fileMode && (!spec.sessionDir || !spec.sessionId)) {
		throw new Error(`launch mode ${spec.mode} requires a sessionDir and a sessionId`);
	}

	const sessionArgs = fileMode
		? ["--session", spec.sessionFile as string]
		: ["--session-dir", spec.sessionDir as string, "--session-id", spec.sessionId as string];

	const cleanedTools = (spec.tools ?? [])
		.filter((tool): tool is string => typeof tool === "string")
		.map((tool) => tool.trim())
		.filter((tool) => tool.length > 0);

	const cleanedExtraExtensions: string[] = [];
	const seenExtensions = new Set<string>([spec.extensionPath]);
	for (const ext of spec.extraExtensions ?? []) {
		if (typeof ext !== "string") continue;
		const trimmed = ext.trim();
		if (!trimmed || seenExtensions.has(trimmed)) continue;
		seenExtensions.add(trimmed);
		cleanedExtraExtensions.push(trimmed);
	}

	const cleanedSkills: string[] = [];
	const seenSkills = new Set<string>();
	for (const skill of spec.skills ?? []) {
		if (typeof skill !== "string") continue;
		const trimmed = skill.trim();
		if (!trimmed || seenSkills.has(trimmed)) continue;
		seenSkills.add(trimmed);
		cleanedSkills.push(trimmed);
	}

	return [
		...spec.invocation,
		"--mode",
		"rpc",
		"--no-extensions",
		"--no-skills",
		"--no-mcp",
		"--no-prompt-templates",
		"--no-themes",
		"--no-context-files",
		"--system-prompt",
		buildChildSystemPrompt(spec.role),
		"--provider",
		spec.provider,
		"--model",
		spec.model,
		"--thinking",
		spec.thinking,
		...sessionArgs,
		...(spec.name ? ["--name", spec.name] : []),
		spec.trusted ? "--approve" : "--no-approve",
		"--extension",
		spec.extensionPath,
		...cleanedExtraExtensions.flatMap((ext) => ["--extension", ext]),
		...cleanedSkills.flatMap((skill) => ["--skill", skill]),
		...(spec.tools
			? cleanedTools.length > 0
				? ["--tools", cleanedTools.join(",")]
				: ["--no-tools"]
			: []),
	];
}

/** True when the mode addresses an existing session file instead of a new id. */
export function usesSessionFile(mode: LaunchMode): boolean {
	return SESSION_FILE_MODES.has(mode);
}

/** Where a checkout of this repo keeps this extension, relative to its root. */
const CHILD_EXTENSION_RELATIVE_PATH = path.join(".pi", "extensions", "subagent", "index.ts");

/** Where a project states which of its own resources to load, relative to its root. */
const PROJECT_SETTINGS_RELATIVE_PATH = path.join(".pi", "settings.json");

/** This extension as a settings pattern names it: relative to `.pi/`, `/`-separated. */
const CHILD_EXTENSION_SETTING_PATH = "extensions/subagent/index.ts";

/** Settings glob to RegExp: `**` crosses separators, `*` and `?` stay inside one segment. */
function settingsGlobMatches(pattern: string, relativePath: string): boolean {
	const glob = pattern.split(path.sep === "\\" ? "\\" : "/").join("/");
	let source = "^";
	for (let index = 0; index < glob.length; index += 1) {
		const char = glob[index];
		if (char === "*") {
			if (glob[index + 1] === "*") {
				index += 1;
				if (glob[index + 1] === "/") {
					index += 1;
					source += "(?:.*/)?";
				} else {
					source += ".*";
				}
			} else {
				source += "[^/]*";
			}
		} else if (char === "?") {
			source += "[^/]";
		} else if ("\\^$.|+()[]{}".includes(char)) {
			source += `\\${char}`;
		} else {
			source += char;
		}
	}
	return new RegExp(`${source}$`).test(relativePath);
}

/** The `extensions` entries from `<root>/.pi/settings.json`, or none. */
function projectExtensionSettings(root: string): string[] {
	let text: string;
	try {
		text = readFileSync(path.join(root, PROJECT_SETTINGS_RELATIVE_PATH), "utf8");
	} catch {
		// No project settings, or one this process may not read: "no opinion". Pi
		// diagnoses an unreadable settings file itself; a launch must not fail on a
		// guess about what it meant.
		return [];
	}
	try {
		const parsed = JSON.parse(text) as { extensions?: unknown };
		if (!Array.isArray(parsed.extensions)) return [];
		return parsed.extensions.filter((entry): entry is string => typeof entry === "string");
	} catch {
		return [];
	}
}

/**
 * Does this project exclude its own copy of this extension from discovery?
 *
 * The project `extensions` array narrows discovery with `!glob`, `-path` and `+path`
 * (docs/settings.md#resources), and its paths resolve from `.pi/`. Only exclusions
 * matter here: a project that lists its extension tree plainly still has it
 * discovered, which is the case `resolveChildExtensionPath` already handles.
 */
function excludesOwnExtensionTree(root: string): boolean {
	let excluded = false;
	for (const entry of projectExtensionSettings(root)) {
		if (entry.startsWith("!")) {
			if (settingsGlobMatches(entry.slice(1), CHILD_EXTENSION_SETTING_PATH)) excluded = true;
		} else if (entry.startsWith("-")) {
			if (entry.slice(1).split(path.sep === "\\" ? "\\" : "/").join("/") === CHILD_EXTENSION_SETTING_PATH) excluded = true;
		} else if (entry.startsWith("+")) {
			// An exact re-inclusion after a broad exclusion.
			if (entry.slice(1).split(path.sep === "\\" ? "\\" : "/").join("/") === CHILD_EXTENSION_SETTING_PATH) excluded = false;
		}
	}
	return excluded;
}

/**
 * The `--extension` argument for a child launched with `cwd`, or `undefined` to let
 * the child's own configuration decide.
 *
 * Two shapes of project exist, and a child has to be started differently in each:
 *
 * 1. **The project carries this extension in its own tree** — this repository, and a
 *    linked worktree under `.worktrees/`, which is the documented way to work a
 *    branch (see `skills/worktree/SKILL.md`). Pi discovers
 *    `<cwd>/.pi/extensions/subagent/index.ts` there without being asked, so naming
 *    it explicitly makes the two one path and it loads once.
 *
 * 2. **The project delegated its extension tree to an installed package**, by
 *    excluding its own copy in `.pi/settings.json`:
 *
 *        { "extensions": ["!extensions/**"] }
 *
 *    There the child's discovery loads the package's copy, exactly as this
 *    process's own discovery did — and naming the excluded local copy as well loads
 *    two builds of one extension, which pi refuses to start on:
 *
 *        Failed to load extension "<package>/.../subagent/index.ts":
 *        Flag "--attach-subagent" conflicts with
 *        <cwd>/.pi/extensions/subagent/index.ts
 *
 *    Measured in a project configured that way: every launch died before the child
 *    drew a frame, so the tool reported "Child Pi exited before reporting a result"
 *    with nothing about extensions.
 *
 *    So the excluded copy is never named. What is named instead is `fallback` — the
 *    copy *this* process is running, which in that shape is the package's. Naming
 *    the file discovery already loads is not a duplicate (pi keys on the resolved
 *    path), and it keeps the launch independent of the child's discovery settings:
 *    a child that inherits nothing still gets the extension. Deferring entirely —
 *    passing no `--extension` — would trade a loud pi startup error for a child
 *    that silently runs with no subagent extension at all.
 *
 * `trusted` gates the first shape, and is not optional. An explicit `--extension`
 * loads regardless of project trust *and* regardless of `--no-extensions`, while
 * discovery is trust-gated — so pointing the flag at an untrusted tree would
 * execute code from a directory this process just refused to trust. An untrusted
 * cwd gets no discovery either, so there is no duplicate to avoid and the fallback
 * is correct as well as safe.
 *
 * `fallback` is this process's own path, used whenever the child's tree is
 * untrusted or has no copy — a plain directory, another project, or a branch
 * predating this file.
 */
export function resolveChildExtensionPath(cwd: string, fallback: string, trusted: boolean): string {
	if (!trusted) return fallback;
	// Absolute, because a relative candidate would resolve against the CHILD's cwd at
	// launch time, naming a different file.
	const root = path.resolve(cwd);
	const candidate = path.join(root, CHILD_EXTENSION_RELATIVE_PATH);
	if (!existsSync(candidate)) return fallback;
	// The project's own copy is excluded from its discovery: naming it here would load
	// it next to the copy discovery does find. Name the running copy instead.
	return excludesOwnExtensionTree(root) ? fallback : candidate;
}

/** The v3 header pi writes for a new session. */
export function buildSessionHeader(options: {
	id: string;
	cwd: string;
	parentSession?: string;
	timestamp?: string;
}): Record<string, unknown> {
	const header: Record<string, unknown> = {
		type: "session",
		version: SESSION_VERSION,
		id: options.id,
		timestamp: options.timestamp ?? new Date().toISOString(),
		cwd: options.cwd,
	};
	if (options.parentSession) header.parentSession = options.parentSession;
	return header;
}

/** Count the newline-terminated entries in a JSONL session file. */
export async function countSessionLines(sessionFile: string): Promise<number> {
	const content = await readFile(sessionFile, "utf8");
	if (content.length === 0) return 0;
	const lines = content.split("\n");
	// A trailing newline yields a final empty element that is not an entry.
	if (lines[lines.length - 1] === "") lines.pop();
	return lines.length;
}

/**
 * Seed an empty session file that records `parentSession` in its header.
 *
 * The file must exist before the child starts: `pi --session <missing>` would
 * otherwise silently create a fresh session and drop the lineage link.
 */
export async function seedLineageSession(options: {
	sessionFile: string;
	id?: string;
	cwd: string;
	parentSession: string;
}): Promise<{ sessionFile: string; id: string }> {
	const id = options.id ?? randomUUID();
	const header = buildSessionHeader({ id, cwd: options.cwd, parentSession: options.parentSession });
	await writeFile(options.sessionFile, `${JSON.stringify(header)}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
	return { sessionFile: options.sessionFile, id };
}

/** One ancestor-to-leaf slice of a parent transcript. */
export interface ParentBranchEntry {
	id: string;
	parentId: string | null;
	[key: string]: unknown;
}

export interface ForkResult {
	sessionFile: string;
	/** Conversational entries inherited from the parent (excluding the new header). */
	inheritedEntries: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Only conversation and compaction summaries cross the worker boundary. In
 * particular, system messages restore tool declarations and custom entries
 * reconstruct extension authority when Pi opens the forked session.
 */
function isWorkerConversationalEntry(entry: ParentBranchEntry): boolean {
	if (entry.type === "compaction") return true;
	if (entry.type !== "message" || !isRecord(entry.message)) return false;
	return entry.message.role === "user" || entry.message.role === "assistant" || entry.message.role === "toolResult";
}

/** Project conversation onto a new, self-contained parent chain. */
function projectWorkerConversation(branch: ParentBranchEntry[]): ParentBranchEntry[] {
	const retained = branch.filter(isWorkerConversationalEntry);
	const retainedIds = new Set(retained.map((entry) => entry.id));
	return retained.map((entry, index) => {
		const projected: ParentBranchEntry = {
			...entry,
			parentId: index === 0 ? null : retained[index - 1]!.id,
		};
		if (entry.type !== "compaction") return projected;

		// A compaction's cached system message is another route for parent tool
		// declarations and prompt sections to re-enter the worker.
		delete projected.systemMessage;
		const compactionIndex = branch.indexOf(entry);
		const firstKeptIndex = branch.findIndex((candidate) => candidate.id === entry.firstKeptEntryId);
		let firstKeptEntryId = entry.id; // Keep no pre-compaction entries if the target was removed.
		if (firstKeptIndex >= 0) {
			for (let candidateIndex = firstKeptIndex; candidateIndex < compactionIndex; candidateIndex += 1) {
				const candidate = branch[candidateIndex]!;
				if (!retainedIds.has(candidate.id)) continue;
				firstKeptEntryId = candidate.id;
				break;
			}
		}
		projected.firstKeptEntryId = firstKeptEntryId;
		return projected;
	});
}

/**
 * Write a new session file seeded with the parent's LIVE conversational branch.
 *
 * `branch` must be ordered ancestors-first with the live leaf LAST, because
 * the last retained non-header line is what pi adopts as the active leaf. The
 * caller obtains that ordering from `SessionManager.getBranch()`. Authority-
 * bearing entries are projected out and all retained links are repaired.
 */
export async function forkLiveBranch(options: {
	sessionFile: string;
	branch: ParentBranchEntry[];
	id?: string;
	cwd: string;
	parentSession: string;
}): Promise<ForkResult> {
	const id = options.id ?? randomUUID();
	const header = buildSessionHeader({ id, cwd: options.cwd, parentSession: options.parentSession });
	const sanitized = options.branch.map((entry) => {
		const cleaned = sanitizeWorkerContext(entry);
		if (!cleaned || typeof cleaned !== "object" || Array.isArray(cleaned)) {
			throw new Error("Inherited transcript entry could not be sanitized");
		}
		return cleaned as ParentBranchEntry;
	});
	const branch = projectWorkerConversation(sanitized);
	const body = branch.map((entry) => JSON.stringify(entry)).join("\n");
	const content = body.length > 0 ? `${JSON.stringify(header)}\n${body}\n` : `${JSON.stringify(header)}\n`;
	await writeFile(options.sessionFile, content, { encoding: "utf8", mode: 0o600, flag: "wx" });
	return { sessionFile: options.sessionFile, inheritedEntries: branch.length };
}

/**
 * Guard for handing pi an existing file: `pi --session <missing-file>`
 * silently starts an empty session instead of failing, which would discard a
 * run's entire conversation without any error.
 */
export function requireExistingSession(sessionFile: string | undefined, runId: string): string {
	if (!sessionFile) {
		throw new Error(`Run ${runId} has no recorded sessionFile to resume; the run never reported one.`);
	}
	if (!existsSync(sessionFile)) {
		throw new Error(`Session file for run ${runId} is missing: ${sessionFile}`);
	}
	return sessionFile;
}