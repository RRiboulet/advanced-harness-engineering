import { execFile, execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import type { EventEmitter } from "node:events";
import { readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { appendFile, readFile, stat } from "node:fs/promises";
import * as path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { promisify } from "node:util";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { redactSecrets, isCanonicalExactId, sanitizeStructuredValue } from "../orchestrator/events.ts";
import {
	WORKER_POLICY_SYNC_PREFIX,
	buildUnavailableWorkerPolicyRejection,
	normalizeWorkerPolicyModeUpdate,
	parseWorkerPolicySyncTitle,
	serializeWorkerPolicySyncResponse,
	validateWorkerPolicySyncRequest,
	workerPolicyRejection,
	type WorkerPolicyDecision,
	type WorkerPolicySyncHandler,
} from "../orchestrator/events.ts";
import type { ChildActivitySummary, ChildPassedCommandSummary } from "../orchestrator/events.ts";
import { extractNonZeroSkippedTestCount, extractTextFromContent } from "../orchestrator/skipped-tests.ts";
import type { ExternalMutationEvidence, RunFailureMetadata } from "./recovery.ts";
import type {
	RpcStreamEvent,
	SubagentActivityPhase,
	SubagentActivityScope,
} from "./contracts/rpc.ts";
export type { RpcStreamEvent, SubagentActivityPhase, SubagentActivityScope };
import {
	createOwnedProcessTracker,
	defaultProcessHost,
	type OwnedProcessTracker,
	type OwnedSignalResult,
	type ProcessHost,
} from "./rpc/owned-termination.ts";
import { createUsageAccumulator, sumUsage as addRunUsage, usageFromProvider, type RunUsage } from "./usage.ts";
import { canAttributeGitObservedChanges } from "./rpc/activity-attribution.ts";
import {
	WORKER_AUTHORIZATION_OPTIONS,
	WORKER_AUTHORIZATION_PREFIX,
	bindRequestToLaunch,
	createExactWorkerGrant,
	formatWorkerAuthorizationPrompt,
	normalizeWorkerLaunchRecord,
	parseWorkerAuthorizationTitle,
	serializeWorkerAuthorizationResponse,
	validateExactWorkerGrant,
	validateWorkerAuthorizationRequest,
	type WorkerAuthorizationDecision,
	type WorkerAuthorizationHandler,
	type WorkerAuthorizationResponse,
	type WorkerLaunchRecord,
} from "./worker-authorization.ts";

export interface RpcChildProcess extends EventEmitter {
	stdin: NodeJS.WritableStream | null;
	stdout: NodeJS.ReadableStream | null;
	stderr: NodeJS.ReadableStream | null;
	pid?: number;
	killed?: boolean;
	exitCode?: number | null;
	kill(signal?: NodeJS.Signals | number): boolean;
}

export interface SpawnRpcOptions {
	command: string;
	args: string[];
	cwd: string;
	env: Record<string, string | undefined>;
}

export type SpawnRpcFn = (options: SpawnRpcOptions) => RpcChildProcess;

export function defaultSpawnRpc(options: SpawnRpcOptions): RpcChildProcess {
	return spawn(options.command, options.args, {
		cwd: options.cwd,
		env: options.env,
		stdio: ["pipe", "pipe", "pipe"],
		...(process.platform !== "win32" ? { detached: true } : {}),
	});
}

export interface RpcResponse {
	id?: string;
	type: "response";
	command: string;
	success: boolean;
	data?: Record<string, unknown>;
	error?: string;
}

export interface RpcLiveSnapshot {
	turns: number;
	phase: SubagentActivityPhase;
	toolName?: string;
	scope?: string;
	usage?: RunUsage;
	activitySummary?: ChildActivitySummary;
	sessionFile?: string;
	sessionId?: string;
}

export interface RpcSettledPayload {
	status: "completed" | "failed";
	output: string;
	error?: string;
	stopReason?: string;
	provider?: string;
	model?: string;
	usage?: RunUsage;
	activitySummary?: ChildActivitySummary;
	sessionFile?: string;
	/** Trusted supervisor evidence for UCE-08 recovery classification. */
	failure?: RunFailureMetadata;
}

export interface RpcWorkerUiHooks {
	onWorkerUiPromptStart?: (info: {
		runId: string;
		requestId: string;
		method: string;
		title?: string;
	}) => void | Promise<void>;
	onWorkerUiPromptEnd?: (info: {
		runId: string;
		requestId: string;
		method: string;
	}) => void | Promise<void>;
}

export interface RpcSupervisorOptions {
	runId: string;
	runDir: string;
	command: string;
	args: string[];
	cwd: string;
	env: Record<string, string | undefined>;
	role?: string;
	initialPrompt: string;
	maxTurns?: number;
	spawnRpc?: SpawnRpcFn;
	/** Trusted parent launch identity for this worker; never derived from worker input. */
	launchRecord?: WorkerLaunchRecord;
	/**
	 * Connected parent policy/UI authorization channel for worker grants.
	 * Absence fails protected worker authorization closed without forwarding a
	 * generic prompt (see worker-authorization.ts for parent integration notes).
	 */
	authorizeWorker?: WorkerAuthorizationHandler;
	/** Connected parent policy channel for live worker policy version sync. */
	syncWorkerPolicy?: WorkerPolicySyncHandler;
	getCtx?: () => ExtensionContext | undefined;
	isShuttingDown?: () => boolean;
	uiHooks?: RpcWorkerUiHooks;
	terminateGraceMs?: number;
	/** Test seam for detached process ownership; defaults to OS process APIs. */
	processHost?: ProcessHost;
	/** Test seam that enables detached ownership with an injected spawnRpc. */
	detachedProcessGroup?: boolean;
	/** Surfaces cleanup that could not be verified/completed rather than claiming success. */
	onCleanupIncomplete?: (info: CleanupIncompleteInfo) => void;
	/** Fires once when worker/process-group cleanup has finished (successfully or incomplete). */
	onCleanupComplete?: (info: CleanupCompleteInfo) => void;
	onState?: (state: { sessionFile?: string; sessionId?: string }) => void | Promise<void>;
	onSnapshot?: (snapshot: RpcLiveSnapshot) => void | Promise<void>;
	onStreamEvent?: (event: RpcStreamEvent) => void;
	onSettled?: (payload: RpcSettledPayload) => void | Promise<void>;
	onInterrupted?: (info: { stopReason?: string; usage?: RunUsage; activitySummary?: ChildActivitySummary }) => void | Promise<void>;
	onUnexpectedExit?: (info: {
		code: number | null;
		signal: NodeJS.Signals | null;
		stderrTail: string;
		usage?: RunUsage;
		activitySummary?: ChildActivitySummary;
		/** Trusted supervisor evidence for UCE-08 recovery classification. */
		failure?: RunFailureMetadata;
	}) => void | Promise<void>;
}

export interface CleanupIncompleteInfo {
	runId: string;
	phase: "terminate" | "reap" | "exit-cleanup" | "delayed-kill";
	signal?: NodeJS.Signals;
	reason: string;
	pids: number[];
}

export interface CleanupCompleteInfo {
	runId: string;
	incomplete: boolean;
	reasons: string[];
	pids: number[];
}

export interface RpcWorkerHandle {
	readonly runId: string;
	readonly alive: boolean;
	steer(message: string): Promise<RpcResponse>;
	followUp(message: string): Promise<RpcResponse>;
	prompt(message: string): Promise<RpcResponse>;
	interrupt(): Promise<void>;
	cancel(): Promise<void>;
	getSnapshot(): RpcLiveSnapshot;
}

const STREAM_FILE_NAME = "stream.jsonl";
const DEFAULT_COMMAND_TIMEOUT_MS = 15_000;
const DEFAULT_TERMINATE_GRACE_MS = 500;
const MAX_STDERR_BYTES = 4096;
const MAX_STDOUT_LINE_BYTES = 4 * 1024 * 1024;
const MAX_PASSED_COMMANDS = 50;
const MAX_PASSED_COMMAND_CHARS = 200;
const GIT_COMMAND_TIMEOUT_MS = 5_000;
const GIT_MAX_BUFFER_BYTES = 2 * 1024 * 1024;
const GIT_HASH_MAX_FILE_BYTES = 512 * 1024;
const GIT_MAX_DIRTY_FILES = 500;
const GIT_FINGERPRINT_CONCURRENCY = 16;
const GIT_EMPTY_TREE_SHA = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const GIT_EMPTY_TREE_SHA256 = "6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321";
const GIT_SHA_RE = /^[0-9a-f]{40,64}$/i;
const READ_ONLY_GIT_SNAPSHOT_ROLES = new Set(["reviewer", "security-reviewer", "explore", "research", "oracle"]);
const SHELL_METACHAR_RE = /&&|\|\||[&;|><`\r\n#]|\$\(/;
const LEADING_ENV_RE =
	/^(?:(?:env(?:\s+-[iu0]+|\s+--ignore-environment)*|[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s]*))\s+)*/;
const GIT_BRANCH_READ_ONLY_NO_VALUE_FLAGS = new Set([
	"--show-current",
	"--list",
	"--all",
	"--remotes",
	"--verbose",
	"--no-abbrev",
	"--ignore-case",
	"--no-color",
	"--no-column",
	"--quiet",
]);
const GIT_BRANCH_READ_ONLY_VALUE_FLAGS = new Set([
	"--contains",
	"--no-contains",
	"--merged",
	"--no-merged",
	"--points-at",
	"--sort",
	"--format",
	"--abbrev",
	"--color",
	"--column",
]);
const VERIFICATION_MUTATING_FLAGS = new Set([
	"--fix",
	"--unsafe-fixes",
	"--write",
	"--import",
	"--require",
	"-r",
	"-e",
	"--eval",
	"-p",
	"--print",
]);
const VERIFICATION_COMMAND_PATTERNS: readonly RegExp[] = [
	/^node\s+--test\b/i,
	/^(?:python3?(?:\.\d+)?\s+-m\s+)?pytest\b/i,
	/^ruff\b/i,
	/^(?:npx\s+)?vitest\b/i,
	/^(?:npx\s+)?jest\b/i,
	/^(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:test|lint|check|typecheck)\b/i,
	/^cargo\s+(?:test|check|clippy)\b/i,
	/^go\s+test\b/i,
	/^make\s+test\b/i,
	/^(?:python3?(?:\.\d+)?\s+-m\s+)?unittest\b/i,
	/^(?:(?:ba|z|da)?sh\s+)?(?:\.\/)?(?:[\w./-]+\/)?run_[^\s]*tests\.sh(?:\s|$)/i,
	/^(?:(?:ba|z|da)?sh\s+)?(?:\.\/)?(?:[\w./-]+\/)?test-isolated-[^\s]*\.sh(?:\s|$)/i,
];

function tokenizeShellWords(input: string): string[] | null {
	const tokens: string[] = [];
	let current = "";
	let hasToken = false;
	let quote: "'" | '"' | null = null;
	let escaped = false;

	for (let i = 0; i < input.length; i++) {
		const ch = input[i]!;
		if (escaped) {
			current += ch;
			hasToken = true;
			escaped = false;
			continue;
		}
		if (quote === "'") {
			if (ch === "'") {
				quote = null;
			} else {
				current += ch;
			}
			hasToken = true;
			continue;
		}
		if (quote === '"') {
			if (ch === '"') {
				quote = null;
			} else if (ch === "\\") {
				const next = input[i + 1];
				if (next === '"' || next === "\\") {
					escaped = true;
				} else {
					current += ch;
				}
			} else {
				current += ch;
			}
			hasToken = true;
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
			hasToken = true;
		} else if (ch === "\\") {
			escaped = true;
			hasToken = true;
		} else if (/\s/.test(ch)) {
			if (hasToken) {
				tokens.push(current);
				current = "";
				hasToken = false;
			}
		} else {
			current += ch;
			hasToken = true;
		}
	}

	if (quote !== null || escaped) return null;
	if (hasToken) tokens.push(current);
	return tokens;
}

function isReadOnlyVerificationCommand(cmdBody: string): boolean {
	if (!VERIFICATION_COMMAND_PATTERNS.some((re) => re.test(cmdBody))) return false;
	const tokens = tokenizeShellWords(cmdBody);
	if (!tokens || tokens.length === 0) return false;
	if (tokens[0]?.toLowerCase() === "ruff" && tokens[1]?.toLowerCase() === "format") return false;
	for (const tok of tokens) {
		const eqIdx = tok.indexOf("=");
		const flag = eqIdx > 0 ? tok.slice(0, eqIdx) : tok;
		if (VERIFICATION_MUTATING_FLAGS.has(flag)) return false;
	}
	return true;
}

function isReadOnlyGitInspectionCommand(command: string): boolean {
	const tokens = tokenizeShellWords(command);
	if (!tokens || tokens.length < 2) return false;
	if (tokens[0]!.toLowerCase() !== "git") return false;
	const subcmd = tokens[1]!.toLowerCase();
	if (!["status", "rev-parse", "diff", "log", "show", "branch", "merge-base"].includes(subcmd)) {
		return false;
	}
	const restTokens = tokens.slice(2);
	if (restTokens.length === 0) return true;
	if (subcmd === "diff" || subcmd === "log" || subcmd === "show") {
		for (const tok of restTokens) {
			if (tok === "--") break;
			if (
				tok === "--output" ||
				tok.startsWith("--output=") ||
				tok === "-o" ||
				tok.startsWith("-o") ||
				tok === "--ext-diff" ||
				tok.startsWith("--ext-diff=")
			) {
				return false;
			}
		}
		return true;
	}
	if (subcmd === "branch") {
		let expectingFlagValue = false;
		for (const tok of restTokens) {
			if (expectingFlagValue) {
				if (tok === "--" || tok.startsWith("-")) return false;
				expectingFlagValue = false;
				continue;
			}
			if (tok === "--") return false;
			if (!tok.startsWith("-")) return false;
			if (GIT_BRANCH_READ_ONLY_NO_VALUE_FLAGS.has(tok)) continue;
			if (/^-[larviq]+$/.test(tok)) continue;
			if (GIT_BRANCH_READ_ONLY_VALUE_FLAGS.has(tok)) {
				expectingFlagValue = true;
				continue;
			}
			const eqIdx = tok.indexOf("=");
			if (eqIdx > 0 && GIT_BRANCH_READ_ONLY_VALUE_FLAGS.has(tok.slice(0, eqIdx))) {
				continue;
			}
			return false;
		}
		return true;
	}
	return true;
}

const READ_ONLY_FILE_COMMANDS = new Set([
	"cat",
	"head",
	"tail",
	"less",
	"more",
	"ls",
	"pwd",
	"stat",
	"file",
	"wc",
	"grep",
	"egrep",
	"fgrep",
	"rg",
	"ag",
	"diff",
	"cmp",
	"basename",
	"dirname",
	"realpath",
	"readlink",
	"which",
	"type",
	"echo",
	"printf",
	"date",
	"uname",
	"whoami",
	"id",
]);

function isReadOnlyFileInspectionCommand(cmdBody: string): boolean {
	const tokens = tokenizeShellWords(cmdBody);
	if (!tokens || tokens.length === 0) return false;
	const command = path.basename(tokens[0]!.toLowerCase());
	if (READ_ONLY_FILE_COMMANDS.has(command)) return true;
	if (command === "find") {
		return !tokens.some((token) =>
			/^-(?:delete|exec|execdir|ok|okdir|fprint|fprint0|fprintf|fls)(?:$|=)/.test(token),
		);
	}
	return false;
}

function isNonMutatingBashCommand(command: string): boolean {
	const trimmed = command.trim();
	if (!trimmed) return false;
	if (SHELL_METACHAR_RE.test(trimmed)) return false;
	const envPrefixMatch = trimmed.match(LEADING_ENV_RE);
	const envPrefix = envPrefixMatch ? envPrefixMatch[0] : "";
	if (/\bGIT_[A-Z0-9_]*\s*=/i.test(envPrefix)) {
		return false;
	}
	const cmdBody = trimmed.slice(envPrefix.length);
	if (!cmdBody) return false;
	return (
		isReadOnlyVerificationCommand(cmdBody) ||
		isReadOnlyGitInspectionCommand(cmdBody) ||
		isReadOnlyFileInspectionCommand(cmdBody)
	);
}

interface ShellCommandToken {
	value: string;
	/** True only for unquoted, unescaped shell syntax characters. */
	operator: boolean;
}

function splitShellCommandTokens(command: string): ShellCommandToken[] {
	const tokens: ShellCommandToken[] = [];
	let current = "";
	let hasToken = false;
	let quote: "'" | '"' | null = null;
	let escaped = false;
	const flush = (): void => {
		if (!hasToken) return;
		tokens.push({ value: current, operator: false });
		current = "";
		hasToken = false;
	};
	for (let i = 0; i < command.length; i++) {
		const ch = command[i]!;
		if (escaped) {
			current += ch;
			hasToken = true;
			escaped = false;
			continue;
		}
		if (quote === "'") {
			if (ch === "'") quote = null;
			else current += ch;
			hasToken = true;
			continue;
		}
		if (quote === '"') {
			if (ch === '"') quote = null;
			else if (ch === "\\") escaped = true;
			else current += ch;
			hasToken = true;
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
			hasToken = true;
			continue;
		}
		if (ch === "\\") {
			escaped = true;
			hasToken = true;
			continue;
		}
		if (";|&<>()".includes(ch)) {
			flush();
			tokens.push({ value: ch, operator: true });
			continue;
		}
		if (ch === "\n" || ch === "\r") {
			flush();
			tokens.push({ value: ";", operator: true });
			continue;
		}
		if (/\s/.test(ch)) {
			flush();
			continue;
		}
		current += ch;
		hasToken = true;
	}
	flush();
	return tokens;
}

function shellPathCandidate(token: string, cwd: string | undefined): string | undefined {
	if (!token) return undefined;
	if (/^[;&|<>()]+$/.test(token) || token.startsWith("#") || token === "--") return undefined;
	let candidate = token;
	if (candidate.startsWith("-")) {
		const eq = candidate.indexOf("=");
		if (eq <= 0) return undefined;
		candidate = candidate.slice(eq + 1);
	}
	if (!candidate) return undefined;
	if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(candidate)) return undefined;
	if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(candidate)) return undefined;
	if (candidate === "." || candidate === "..") return candidate;
	if (candidate.includes("/") || /\.[A-Za-z0-9]+$/.test(candidate)) return candidate;
	if (cwd) {
		try {
			const st = statSync(path.resolve(cwd, candidate));
			if (st.isFile() || st.isDirectory()) return candidate;
		} catch {
			// Path was created and removed within the command; require a path-like token shape.
		}
	}
	return undefined;
}

const MUTATING_SHELL_COMMANDS = new Set([
	"rm",
	"rmdir",
	"mv",
	"cp",
	"ln",
	"install",
	"mkdir",
	"mkfifo",
	"touch",
	"truncate",
	"chmod",
	"chown",
	"chgrp",
	"tee",
	"dd",
	"patch",
	"unzip",
]);

const MUTATING_GIT_SUBCOMMANDS = new Set([
	"add",
	"rm",
	"mv",
	"restore",
	"checkout",
	"switch",
	"reset",
	"clean",
	"commit",
	"merge",
	"rebase",
	"cherry-pick",
	"revert",
	"am",
	"apply",
	"stash",
	"branch",
	"tag",
	"init",
	"pull",
]);

const GIT_VALUE_FLAGS = new Set([
	"-m",
	"--message",
	"-F",
	"--file",
	"-C",
	"-c",
	"--author",
	"--date",
	"--git-dir",
	"--work-tree",
	"-t",
	"-b",
	"-B",
	"--onto",
	"--strategy",
	"-s",
	"--strategy-option",
	"-X",
]);

function shellSegmentPathArgs(args: string[], cwd: string | undefined): string[] {
	const paths: string[] = [];
	for (let i = 0; i < args.length; i++) {
		const token = args[i]!;
		if (token === "--" || token === "-") continue;
		if (token.startsWith("-")) continue;
		const candidate = shellPathCandidate(token, cwd);
		if (candidate) paths.push(candidate);
	}
	return paths;
}

function processMutatingCommandSegment(
	tokens: string[],
	cwd: string | undefined,
	paths: Set<string>,
): void {
	let start = 0;
	while (start < tokens.length) {
		const token = tokens[start]!;
		if (token === "env" || token === "sudo" || token === "command") {
			start++;
			continue;
		}
		if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(token)) {
			start++;
			continue;
		}
		break;
	}
	if (start >= tokens.length) return;
	const command = path.basename(tokens[start]!.toLowerCase());
	const args = tokens.slice(start + 1);

	if (command === "git") {
		let i = 0;
		while (i < args.length && args[i]!.startsWith("-")) {
			const flag = args[i]!;
			i += flag === "-C" || flag === "-c" || flag === "--git-dir" || flag === "--work-tree" ? 2 : 1;
		}
		const subcommand = args[i]?.toLowerCase();
		if (!subcommand) return;
		const rest = args.slice(i + 1);
		for (let j = 0; j < rest.length; j++) {
			const token = rest[j]!;
			if (token.startsWith("--output=")) {
				const candidate = shellPathCandidate(token.slice("--output=".length), cwd);
				if (candidate) paths.add(candidate);
			} else if ((token === "--output" || token === "-o") && rest[j + 1]) {
				const candidate = shellPathCandidate(rest[j + 1]!, cwd);
				if (candidate) paths.add(candidate);
				j++;
			}
		}
		if (!MUTATING_GIT_SUBCOMMANDS.has(subcommand)) return;
		for (let j = 0; j < rest.length; j++) {
			const token = rest[j]!;
			if (token === "--" || token === "-") continue;
			if (token.startsWith("-")) {
				if (GIT_VALUE_FLAGS.has(token) && rest[j + 1] !== undefined) j++;
				continue;
			}
			if (GIT_VALUE_FLAGS.has(rest[j - 1] ?? "")) continue;
			const candidate = shellPathCandidate(token, cwd);
			if (candidate) paths.add(candidate);
		}
		return;
	}

	if (command === "sed" || command === "perl") {
		const inPlace = args.some(
			(flag) => flag === "--in-place" || flag.startsWith("--in-place=") || /^-i/.test(flag),
		);
		if (!inPlace) return;
		let hasExpressionFlag = false;
		let scriptSkipped = false;
		for (let i = 0; i < args.length; i++) {
			const token = args[i]!;
			if (token === "-e" || token === "--expression" || token === "-f" || token === "--file") {
				hasExpressionFlag = true;
				i++;
				continue;
			}
			if (token === "--" || token.startsWith("-")) continue;
			if (!hasExpressionFlag && !scriptSkipped) {
				scriptSkipped = true;
				continue;
			}
			const candidate = shellPathCandidate(token, cwd);
			if (candidate) paths.add(candidate);
		}
		return;
	}

	if (command === "dd") {
		for (const token of args) {
			if (token.startsWith("of=")) {
				const candidate = shellPathCandidate(token.slice(3), cwd);
				if (candidate) paths.add(candidate);
			}
		}
		return;
	}

	if (command === "echo" || command === "printf") return;
	if (!MUTATING_SHELL_COMMANDS.has(command)) return;
	const pathArgs = shellSegmentPathArgs(args, cwd);
	if (command === "cp") {
		const destination = pathArgs.at(-1);
		if (destination) paths.add(destination);
		return;
	}
	for (const candidate of pathArgs) paths.add(candidate);
}

/** Paths explicitly targeted by shell mutation syntax/commands; readers stay unknown. */
function extractMutatingBashPaths(tokens: ShellCommandToken[], cwd: string | undefined): string[] {
	const paths = new Set<string>();
	let commandTokens: string[] = [];
	const flush = (): void => {
		if (commandTokens.length > 0) processMutatingCommandSegment(commandTokens, cwd, paths);
		commandTokens = [];
	};
	for (let i = 0; i < tokens.length; i++) {
		const token = tokens[i]!;
		if (token.operator && /^[;&|()]+$/.test(token.value)) {
			flush();
			continue;
		}
		if (token.operator && (token.value === ">" || token.value === ">>" || token.value === ">|")) {
			while (i + 1 < tokens.length) {
				const next = tokens[i + 1]!;
				if (next.operator && /^>+$/.test(next.value)) i++;
				else break;
			}
			const target = tokens[i + 1];
			if (target && !target.operator && !/^[;&|()<>]+$/.test(target.value)) {
				const candidate = shellPathCandidate(target.value, cwd);
				if (candidate) paths.add(candidate);
				i++;
			}
			continue;
		}
		if (token.operator && (token.value === "<" || token.value === "<<" || token.value === "<<<")) {
			i++;
			continue;
		}
		commandTokens.push(token.value);
	}
	flush();
	return [...paths];
}

function extractGitImplicitPathEvidence(tokens: ShellCommandToken[], cwd: string | undefined): string[] {
	if (!cwd) return [];
	let mutatesHead = false;
	let atCommandStart = true;
	for (let i = 0; i < tokens.length; i++) {
		const token = tokens[i]!;
		if (token.operator && /^[;|&()]+$/.test(token.value)) {
			atCommandStart = true;
			continue;
		}
		if (token.operator && (token.value === "<" || token.value === ">")) continue;
		if (!atCommandStart) continue;
		if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(token.value)) continue;
		atCommandStart = false;
		if (token.value !== "git" && !token.value.endsWith("/git")) continue;
		let j = i + 1;
		while (j < tokens.length && tokens[j]!.value.startsWith("-")) {
			const opt = tokens[j]!.value;
			j += opt === "-C" || opt === "-c" || opt === "--git-dir" || opt === "--work-tree" ? 2 : 1;
		}
		const subcommand = tokens[j]?.value.toLowerCase();
		if (subcommand && ["cherry-pick", "revert", "merge", "commit", "am"].includes(subcommand)) {
			mutatesHead = true;
		}
	}
	if (!mutatesHead) return [];
	try {
		const top = execFileSync("git", ["rev-parse", "--show-toplevel"], {
			cwd,
			encoding: "utf8",
			timeout: 2_000,
			stdio: ["ignore", "pipe", "ignore"],
		}).trim();
		if (!top) return [];
		const output = execFileSync(
			"git",
			["diff-tree", "--root", "--no-commit-id", "--name-only", "-r", "-z", "HEAD"],
			{ cwd, encoding: "utf8", timeout: 2_000, stdio: ["ignore", "pipe", "ignore"] },
		);
		return output
			.split("\0")
			.map((entry) => entry.trim())
			.filter((entry) => entry.length > 0)
			.map((entry) => path.join(top, entry));
	} catch {
		return [];
	}
}

async function runWithConcurrency<T>(
	items: readonly T[],
	concurrency: number,
	worker: (item: T) => Promise<void>,
): Promise<void> {
	if (items.length === 0) return;
	let nextIndex = 0;
	const workerCount = Math.min(Math.max(1, concurrency), items.length);
	await Promise.all(
		Array.from({ length: workerCount }, async () => {
			while (nextIndex < items.length) {
				const idx = nextIndex++;
				await worker(items[idx]!);
			}
		}),
	);
}

function shouldCaptureGitSnapshot(options: Pick<RpcSupervisorOptions, "role" | "env">): boolean {
	const rawRole = options.role ?? options.env?.PI_SUBAGENT_ROLE;
	if (!rawRole) return true;
	return !READ_ONLY_GIT_SNAPSHOT_ROLES.has(rawRole.trim().toLowerCase());
}

const execFileAsync = promisify(execFile);

interface GitStatusEntry {
	status: string;
	path: string;
	oldPath?: string;
}

interface GitSnapshotFile {
	status: string;
	changedLines: number;
	fingerprint: string;
	oldPath?: string;
}

interface GitSnapshot {
	repoRoot: string;
	headSha: string | null;
	files: Map<string, GitSnapshotFile>;
}

async function runGit(cwd: string, args: string[]): Promise<string | undefined> {
	try {
		const { stdout } = await execFileAsync("git", args, {
			cwd,
			timeout: GIT_COMMAND_TIMEOUT_MS,
			maxBuffer: GIT_MAX_BUFFER_BYTES,
			encoding: "utf8",
		});
		return stdout;
	} catch {
		return undefined;
	}
}

function parseGitStatusPorcelainZ(output: string): GitStatusEntry[] {
	const tokens = output.split("\0");
	const entries: GitStatusEntry[] = [];
	for (let i = 0; i < tokens.length; i++) {
		const token = tokens[i];
		if (!token || token.length < 4) continue;
		const status = token.slice(0, 2);
		const filePath = token.slice(3);
		if (!filePath) continue;
		const isRenameOrCopy = status[0] === "R" || status[0] === "C" || status[1] === "R" || status[1] === "C";
		let oldPath: string | undefined;
		if (isRenameOrCopy && i + 1 < tokens.length) {
			oldPath = tokens[++i] || undefined;
		}
		entries.push({ status, path: filePath, ...(oldPath ? { oldPath } : {}) });
	}
	return entries;
}

function parseNumstatCount(raw: string): number {
	if (!raw || raw === "-") return 0;
	const n = Number.parseInt(raw, 10);
	return Number.isFinite(n) && n >= 0 ? n : 0;
}

function parseGitNumstatZEntries(output: string): { path: string; oldPath?: string; changedLines: number }[] {
	const tokens = output.split("\0");
	const entries: { path: string; oldPath?: string; changedLines: number }[] = [];
	for (let i = 0; i < tokens.length; i++) {
		const token = tokens[i];
		if (!token) continue;
		const firstTab = token.indexOf("\t");
		const secondTab = firstTab === -1 ? -1 : token.indexOf("\t", firstTab + 1);
		if (firstTab === -1 || secondTab === -1) continue;
		const added = parseNumstatCount(token.slice(0, firstTab));
		const deleted = parseNumstatCount(token.slice(firstTab + 1, secondTab));
		const changedLines = added + deleted;
		let filePath = token.slice(secondTab + 1);
		let oldPath: string | undefined;
		if (!filePath && i + 2 < tokens.length) {
			oldPath = tokens[++i] || undefined;
			filePath = tokens[++i] ?? "";
		}
		if (!filePath) continue;
		entries.push({ path: filePath, ...(oldPath ? { oldPath } : {}), changedLines });
	}
	return entries;
}

function parseGitNumstatZ(output: string, target: Map<string, number>): void {
	for (const entry of parseGitNumstatZEntries(output)) {
		target.set(entry.path, (target.get(entry.path) ?? 0) + entry.changedLines);
	}
}

function countBufferLines(buf: Buffer): number {
	if (buf.length === 0) return 0;
	let lines = 0;
	for (let i = 0; i < buf.length; i++) {
		if (buf[i] === 0x0a) lines += 1;
	}
	if (buf[buf.length - 1] !== 0x0a) lines += 1;
	return lines;
}

async function fingerprintFile(
	absPath: string,
	status: string,
	numstatLines: number,
): Promise<{ fingerprint: string; untrackedLines?: number }> {
	if (status[0] === "D" || status[1] === "D") {
		return { fingerprint: `deleted:${status}:${numstatLines}` };
	}
	try {
		const st = await stat(absPath);
		if (!st.isFile()) {
			return { fingerprint: `nonfile:${status}:${numstatLines}` };
		}
		if (st.size <= GIT_HASH_MAX_FILE_BYTES) {
			const buf = await readFile(absPath);
			const hash = createHash("sha256").update(buf).digest("hex");
			const untrackedLines = status === "??" ? countBufferLines(buf) : undefined;
			return {
				fingerprint: `${status}:${numstatLines}:${st.size}:${hash}`,
				...(untrackedLines !== undefined ? { untrackedLines } : {}),
			};
		}
		return { fingerprint: `${status}:${numstatLines}:${st.size}:${st.mtimeMs}` };
	} catch {
		return { fingerprint: `missing:${status}:${numstatLines}` };
	}
}

async function captureGitSnapshot(cwd: string): Promise<GitSnapshot | undefined> {
	const topLevelRaw = await runGit(cwd, ["rev-parse", "--show-toplevel"]);
	if (!topLevelRaw) return undefined;
	const repoRoot = topLevelRaw.trim();
	if (!repoRoot) return undefined;

	const [statusRaw, headRaw] = await Promise.all([
		runGit(repoRoot, ["status", "--porcelain=v1", "-z", "-uall"]),
		runGit(repoRoot, ["rev-parse", "HEAD"]),
	]);
	if (statusRaw === undefined) return undefined;
	const headSha = headRaw ? headRaw.trim() || null : null;

	const entries = parseGitStatusPorcelainZ(statusRaw).slice(0, GIT_MAX_DIRTY_FILES);
	const numstatMap = new Map<string, number>();
	if (entries.length > 0) {
		const headNumstat = await runGit(repoRoot, ["diff", "--numstat", "-z", "HEAD"]);
		if (headNumstat !== undefined) {
			parseGitNumstatZ(headNumstat, numstatMap);
		} else {
			const [unstaged, staged] = await Promise.all([
				runGit(repoRoot, ["diff", "--numstat", "-z"]),
				runGit(repoRoot, ["diff", "--numstat", "-z", "--cached"]),
			]);
			if (unstaged !== undefined) parseGitNumstatZ(unstaged, numstatMap);
			if (staged !== undefined) parseGitNumstatZ(staged, numstatMap);
		}
	}

	const files = new Map<string, GitSnapshotFile>();
	await runWithConcurrency(entries, GIT_FINGERPRINT_CONCURRENCY, async (entry) => {
		const numstatLines = numstatMap.get(entry.path) ?? 0;
		const { fingerprint, untrackedLines } = await fingerprintFile(
			path.resolve(repoRoot, entry.path),
			entry.status,
			numstatLines,
		);
		const changedLines = entry.status === "??" ? (untrackedLines ?? 0) : numstatLines;
		files.set(entry.path, {
			status: entry.status,
			changedLines,
			fingerprint,
			...(entry.oldPath ? { oldPath: entry.oldPath } : {}),
		});
	});

	return { repoRoot, headSha, files };
}

function canonicalizePath(targetPath: string): string {
	const resolved = path.resolve(targetPath);
	try {
		return realpathSync(resolved);
	} catch {
		const tail: string[] = [];
		let cur = resolved;
		while (true) {
			const parent = path.dirname(cur);
			if (parent === cur) {
				return resolved;
			}
			tail.unshift(path.basename(cur));
			cur = parent;
			try {
				return path.join(realpathSync(cur), ...tail);
			} catch {
				// continue walking up to an existing ancestor
			}
		}
	}
}

function resolveCanonicalPath(baseCwd: string | undefined, filePath: string): string {
	return canonicalizePath(baseCwd ? path.resolve(baseCwd, filePath) : filePath);
}

function toDisplayGitPath(repoRoot: string, gitRelPath: string, cwd: string): string {
	const absPath = canonicalizePath(path.resolve(repoRoot, gitRelPath));
	const canonicalCwd = canonicalizePath(cwd);
	const relToCwd = path.relative(canonicalCwd, absPath);
	return relToCwd && !relToCwd.startsWith("..") && !path.isAbsolute(relToCwd)
		? relToCwd.replace(/\\/g, "/")
		: absPath;
}

async function diffGitSnapshots(
	pre: GitSnapshot | undefined,
	post: GitSnapshot | undefined,
	cwd: string,
): Promise<{ path: string; changedLines: number }[]> {
	if (!post) return [];
	const sameRepoPre = pre && pre.repoRoot === post.repoRoot ? pre : undefined;
	const merged = new Map<string, number>();
	const addResult = (gitRelPath: string, changedLines: number): void => {
		const displayPath = toDisplayGitPath(post.repoRoot, gitRelPath, cwd);
		merged.set(displayPath, (merged.get(displayPath) ?? 0) + changedLines);
	};

	for (const [gitRelPath, postEntry] of post.files.entries()) {
		const preEntry = sameRepoPre?.files.get(gitRelPath);
		if (preEntry && preEntry.fingerprint === postEntry.fingerprint && preEntry.oldPath === postEntry.oldPath) continue;
		let changedLines: number;
		if (preEntry) {
			const delta = postEntry.changedLines - preEntry.changedLines;
			changedLines = delta > 0 ? delta : Math.max(1, postEntry.changedLines);
		} else {
			changedLines = postEntry.changedLines;
		}
		addResult(gitRelPath, changedLines);
		if ((postEntry.status[0] === "R" || postEntry.status[1] === "R") && postEntry.oldPath) {
			addResult(postEntry.oldPath, changedLines);
		}
	}

	if (sameRepoPre && post.headSha && sameRepoPre.headSha !== post.headSha) {
		const baseSha =
			sameRepoPre.headSha === null
				? post.headSha.length === 64
					? GIT_EMPTY_TREE_SHA256
					: GIT_EMPTY_TREE_SHA
				: sameRepoPre.headSha;
		if (GIT_SHA_RE.test(baseSha) && GIT_SHA_RE.test(post.headSha)) {
			const commitNumstat = await runGit(post.repoRoot, [
				"diff",
				"--numstat",
				"-M",
				"-z",
				`${baseSha}..${post.headSha}`,
				"--",
			]);
			if (commitNumstat) {
				for (const entry of parseGitNumstatZEntries(commitNumstat)) {
					addResult(entry.path, entry.changedLines);
					if (entry.oldPath) {
						addResult(entry.oldPath, entry.changedLines);
					}
				}
			}
		}
	}

	return Array.from(merged, ([filePath, changedLines]) => ({ path: filePath, changedLines }));
}

function addUsage(base: RunUsage | undefined, delta: RunUsage, totalTurns: number): RunUsage {
	// Both inputs came from usageFromProvider, so the result is defined.
	return addRunUsage(base, delta, totalTurns)!;
}

function countTextLines(text: unknown): number {
	if (typeof text !== "string" || text.length === 0) return 0;
	const lines = text.split("\n");
	if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
	return lines.length;
}

function computeFileSha256Sync(absPath: string): string | null {
	try {
		const buf = readFileSync(absPath);
		return createHash("sha256").update(buf).digest("hex");
	} catch {
		return null;
	}
}

async function computeFileSha256(absPath: string): Promise<string | null> {
	try {
		const buf = await readFile(absPath);
		return createHash("sha256").update(buf).digest("hex");
	} catch {
		return null;
	}
}

export function createChildActivityTracker(now: () => number = Date.now, cwd?: string) {
	const canonicalCwd = cwd ? canonicalizePath(cwd) : undefined;
	const inFlight = new Map<string, { toolName: string; args: unknown }>();
	const editedFiles = new Map<string, { changedLines: number; lastEditAt: number; postEditHash: string | null }>();
	const passedCommands: ChildPassedCommandSummary[] = [];
	const mutatingBashPathEvidence = new Map<string, number>();
	let lastEditAt: number | undefined;
	let lastMutatingBashAt: number | undefined;

	return {
		onStart(event: { toolCallId?: unknown; toolName?: unknown; args?: unknown }): void {
			if (typeof event.toolCallId !== "string" || event.toolCallId.length === 0) return;
			const toolName = typeof event.toolName === "string" ? event.toolName : "";
			inFlight.set(event.toolCallId, { toolName, args: event.args });
		},
		onEnd(event: { toolCallId?: unknown; toolName?: unknown; isError?: unknown; args?: unknown; result?: unknown }): void {
			const callId = typeof event.toolCallId === "string" && event.toolCallId.length > 0 ? event.toolCallId : undefined;
			const started = callId ? inFlight.get(callId) : undefined;
			if (callId) inFlight.delete(callId);
			const toolName =
				typeof event.toolName === "string" && event.toolName.length > 0
					? event.toolName
					: started?.toolName ?? "";
			const args = isRecord(event.args) ? event.args : started?.args;
			if (!isRecord(args)) return;

			if (toolName === "bash" || toolName === "powershell") {
				const rawCommand = typeof args.command === "string" ? args.command.trim() : "";
				if (!rawCommand) return;
				const completedAt = now();
				if (!isNonMutatingBashCommand(rawCommand)) {
					lastMutatingBashAt = completedAt;
					// Shell text is evidence only for paths explicitly targeted by a
					// mutating shell operation. Reading or inspecting the shared tree
					// (cat, grep, failed/unknown readers) must not claim concurrent edits.
					const tokens = splitShellCommandTokens(rawCommand);
					for (const candidate of extractMutatingBashPaths(tokens, canonicalCwd)) {
						mutatingBashPathEvidence.set(candidate, completedAt);
					}
					if (event.isError !== true) {
						for (const gitPath of extractGitImplicitPathEvidence(tokens, canonicalCwd)) {
							mutatingBashPathEvidence.set(gitPath, completedAt);
						}
					}
				}
				if (event.isError === true) return;
				const outputText = extractToolResultText(event.result);
				const skippedCount = outputText ? extractNonZeroSkippedTestCount(outputText) : null;
				passedCommands.push({
					command: redactSecrets(rawCommand).slice(0, MAX_PASSED_COMMAND_CHARS),
					at: completedAt,
					...(skippedCount !== null ? { skippedCount } : {}),
				});
				if (passedCommands.length > MAX_PASSED_COMMANDS) {
					passedCommands.splice(0, passedCommands.length - MAX_PASSED_COMMANDS);
				}
				return;
			}

			if (event.isError === true) return;

			if (toolName === "edit" || toolName === "write") {
				const rawPath =
					typeof args.path === "string"
						? args.path
						: typeof args.file_path === "string"
							? args.file_path
							: "";
				const filePath = rawPath.trim();
				if (!filePath) return;
				let changedLines = 0;
				if (toolName === "edit") {
					if (Array.isArray(args.edits)) {
						for (const item of args.edits) {
							if (!isRecord(item)) continue;
							changedLines += Math.max(countTextLines(item.oldText), countTextLines(item.newText));
						}
					} else {
						changedLines = Math.max(countTextLines(args.oldText), countTextLines(args.newText));
					}
				} else {
					changedLines = countTextLines(args.content);
				}
				const editedAt = now();
				const resolvedPath = resolveCanonicalPath(canonicalCwd, filePath);
				const postEditHash = computeFileSha256Sync(resolvedPath);
				const prev = editedFiles.get(filePath);
				editedFiles.set(filePath, {
					changedLines: (prev?.changedLines ?? 0) + changedLines,
					lastEditAt: editedAt,
					postEditHash,
				});
				lastEditAt = editedAt;
				return;
			}
		},
		getLastMutatingBashAt(): number | undefined {
			return lastMutatingBashAt;
		},
		getMutatingBashPathEvidence(): Array<{ path: string; at: number }> {
			return Array.from(mutatingBashPathEvidence, ([evidencePath, at]) => ({ path: evidencePath, at }));
		},
		getPostEditHashes(): Map<string, string | null> {
			const latestByResolved = new Map<string, { lastEditAt: number; postEditHash: string | null }>();
			for (const [filePath, info] of editedFiles.entries()) {
				const resolvedPath = resolveCanonicalPath(canonicalCwd, filePath);
				const prev = latestByResolved.get(resolvedPath);
				if (!prev || info.lastEditAt >= prev.lastEditAt) {
					latestByResolved.set(resolvedPath, {
						lastEditAt: info.lastEditAt,
						postEditHash: info.postEditHash,
					});
				}
			}
			const result = new Map<string, string | null>();
			for (const [resolvedPath, info] of latestByResolved.entries()) {
				result.set(resolvedPath, info.postEditHash);
			}
			return result;
		},
		getSummary(): ChildActivitySummary | undefined {
			if (editedFiles.size === 0 && passedCommands.length === 0) return undefined;
			return {
				editedFiles: Array.from(editedFiles, ([filePath, info]) => ({
					path: filePath,
					changedLines: info.changedLines,
					lastEditAt: info.lastEditAt,
				})),
				passedCommands: [...passedCommands],
				...(lastEditAt !== undefined ? { lastEditAt } : {}),
			};
		},
	};
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function extractToolResultText(result: unknown): string {
	if (typeof result === "string") return result;
	if (!isRecord(result)) return "";
	return extractTextFromContent(result.content);
}

function parseRpcUsage(raw: unknown, turns: number): RunUsage | undefined {
	return usageFromProvider(raw, turns);
}

function extractToolScope(args: unknown): string | undefined {
	if (!isRecord(args)) return undefined;
	for (const key of ["path", "command", "query", "pattern"]) {
		const value = args[key];
		if (typeof value === "string" && value.trim()) {
			return redactSecrets(value.trim()).slice(0, 120);
		}
	}
	return undefined;
}

const UI_PROMPT_TRUNCATE_SUFFIX = "… (truncated)";

export function clampUiPromptText(
	text: string,
	opts?: { maxLines?: number; maxChars?: number },
): string {
	const maxLines = Math.max(1, Math.floor(opts?.maxLines ?? 6));
	const maxChars = Math.max(1, Math.floor(opts?.maxChars ?? 400));
	const lines = text.split(/\r?\n/);
	if (lines.length <= maxLines && text.length <= maxChars) {
		return text;
	}
	if (maxChars <= UI_PROMPT_TRUNCATE_SUFFIX.length) {
		return UI_PROMPT_TRUNCATE_SUFFIX.slice(0, maxChars);
	}
	const charBudget = maxChars - UI_PROMPT_TRUNCATE_SUFFIX.length;
	let clipped = lines.slice(0, maxLines).join("\n");
	if (clipped.length > charBudget) {
		clipped = clipped.slice(0, charBudget);
	}
	clipped = clipped.replace(/[\s\n]+$/, "");
	if (!clipped) {
		return UI_PROMPT_TRUNCATE_SUFFIX;
	}
	const clippedLineCount = clipped.split("\n").length;
	const separator =
		clippedLineCount < maxLines && clipped.length + 1 + UI_PROMPT_TRUNCATE_SUFFIX.length <= maxChars
			? "\n"
			: " ";
	if (clipped.length + separator.length + UI_PROMPT_TRUNCATE_SUFFIX.length <= maxChars) {
		return `${clipped}${separator}${UI_PROMPT_TRUNCATE_SUFFIX}`;
	}
	const trimmed = clipped
		.slice(0, Math.max(0, maxChars - separator.length - UI_PROMPT_TRUNCATE_SUFFIX.length))
		.replace(/[\s\n]+$/, "");
	return trimmed ? `${trimmed}${separator}${UI_PROMPT_TRUNCATE_SUFFIX}` : UI_PROMPT_TRUNCATE_SUFFIX;
}

export function startRpcWorker(options: RpcSupervisorOptions): RpcWorkerHandle {
	const spawnFn = options.spawnRpc ?? defaultSpawnRpc;
	let trustedLaunch: WorkerLaunchRecord | undefined;
	let launchRecordFailure: string | undefined;
	const forwardedOnceGrantIds = new Set<string>();
	let promptAccepted = false;
	let sawToolExecution = false;
	let externalMutation: ExternalMutationEvidence | undefined;
	let policyRejection: RunFailureMetadata["policyRejection"];
	let authorizationDenied = false;
	const isExternalMutationTool = (toolName: string | undefined): boolean => {
		const normalized = toolName?.trim().toLowerCase() ?? "";
		return (
			normalized === "jira_add_comment" ||
			normalized === "jira_transition_issue" ||
			normalized === "jira_create_issue" ||
			normalized === "jira_update_issue" ||
			normalized.startsWith("mcp__")
		);
	};
	const integrationForTool = (toolName: string | undefined): string | undefined => {
		const normalized = toolName?.trim().toLowerCase() ?? "";
		if (normalized.startsWith("jira_")) return "jira";
		if (normalized.startsWith("mcp__")) {
			const server = normalized.split("__")[1];
			if (server) return `mcp:${server === "chrome_devtools" ? "chrome-devtools" : server}`;
		}
		return "local";
	};
	const failureMetadata = (overrides: Partial<RunFailureMetadata> = {}): RunFailureMetadata => ({
		phase: promptAccepted ? "running" : "startup",
		sawToolExecution,
		...(externalMutation ? { externalMutation: { ...externalMutation } } : {}),
		...(policyRejection !== undefined ? { policyRejection } : {}),
		...(authorizationDenied ? { authorizationDenied: true } : {}),
		...overrides,
	});
	if (options.launchRecord !== undefined) {
		try {
			trustedLaunch = normalizeWorkerLaunchRecord(options.launchRecord);
		} catch (error) {
			launchRecordFailure = error instanceof Error ? error.message : String(error);
		}
	}
	const spawnedDetached =
		process.platform !== "win32" && (options.detachedProcessGroup ?? spawnFn === defaultSpawnRpc);
	const processHost = options.processHost ?? defaultProcessHost;
	const streamPath = path.join(options.runDir, STREAM_FILE_NAME);
	let child: RpcChildProcess;
	try {
		child = spawnFn({
			command: options.command,
			args: options.args,
			cwd: options.cwd,
			env: options.env,
		});
	} catch (error) {
		const wrapped = error instanceof Error ? error : new Error(String(error));
		(wrapped as Error & { workerLaunchUnavailable?: boolean }).workerLaunchUnavailable = true;
		throw wrapped;
	}
	child.stdin?.on("error", () => {
		/* ignore EPIPE on fast-exiting child */
	});

	let ownedProcesses: OwnedProcessTracker | undefined;
	if (spawnedDetached && typeof child.pid === "number" && child.pid > 0) {
		ownedProcesses = createOwnedProcessTracker(child.pid, processHost);
	}

	let reqSeq = 0;
	let streamSeq = 0;
	let alive = true;
	let settled = false;
	let cancelled = false;
	let interruptPending = false;
	let interruptSettlement: Promise<void> = Promise.resolve();
	let turns = 0;
	let maxTurnsExceeded = false;
	let phase: SubagentActivityPhase = "starting";
	let activeToolName: string | undefined;
	let activeScope: string | undefined;
	const assistantUsageContributions: Array<{ raw: unknown; label: string }> = [];
	let completedUsage: RunUsage | undefined;
	let latestUsage: RunUsage | undefined;
	const nestedUsageContributions = new Map<
		string,
		{ parentCallId: string; raw: unknown; label: string; missingObservation: boolean }
	>();
	const nestedAggregateCallIds = new Set<string>();
	let anonymousNestedUsageSeq = 0;
	let sessionFile: string | undefined;
	let sessionId: string | undefined;
	let lastAssistant: Record<string, unknown> | undefined;
	let lastAgentError: string | undefined;
	let stderrTail = "";
	const canonicalCwd = canonicalizePath(options.cwd);
	const activityTracker = createChildActivityTracker(Date.now, canonicalCwd);
	const captureGit = shouldCaptureGitSnapshot(options);
	const preGitSnapshotPromise = captureGit
		? captureGitSnapshot(options.cwd).catch(() => undefined)
		: Promise.resolve(undefined);
	const pendingCommands = new Map<
		string,
		{ resolve: (res: RpcResponse) => void; reject: (err: Error) => void; timer: NodeJS.Timeout }
	>();
	let pendingStreamLines: string[] = [];
	let streamDrainPromise: Promise<void> | null = null;
	let uiRequestChain: Promise<void> = Promise.resolve();
	let killGraceTimer: NodeJS.Timeout | undefined;
	let terminateInitiated = false;
	let childFinished = false;
	let delayedKillAttempted = false;
	let cleanupCompleteReported = false;
	let cleanupVerificationTimer: NodeJS.Timeout | undefined;
	let cleanupVerificationStartedAt: number | undefined;
	const cleanupIncompleteReasons = new Set<string>();
	const cleanupIncompletePids = new Set<number>();

	const scheduleStreamDrain = (): Promise<void> => {
		if (!streamDrainPromise) {
			streamDrainPromise = (async () => {
				try {
					while (pendingStreamLines.length > 0) {
						const batch = pendingStreamLines.join("");
						pendingStreamLines = [];
						await appendFile(streamPath, batch, "utf8").catch(() => undefined);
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

	const flushStreamWrites = async (): Promise<void> => {
		while (pendingStreamLines.length > 0 || streamDrainPromise !== null) {
			await scheduleStreamDrain();
		}
	};

	const streamingDeltas = new Map<string, { raw: string; unsafe: boolean }>();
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
	const normalizeRecordEnvelope = (raw: Record<string, unknown>): Record<string, unknown> | null => {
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
		const ts = Date.now();
		const seq = ++streamSeq;
		const sanitized = sanitizeStructuredValue({ ts, seq, ...record });
		const safeRecord = isRecord(sanitized) ? { ...sanitized, ts, seq } : { ts, seq };
		options.onStreamEvent?.({ runId: options.runId, ts, seq, record: safeRecord });
		pendingStreamLines.push(`${JSON.stringify(safeRecord)}\n`);
		void scheduleStreamDrain();
	};

	const recomputeCompletedUsage = (): void => {
		const accumulator = createUsageAccumulator();
		for (const contribution of assistantUsageContributions) {
			accumulator.add(contribution.raw, false, contribution.label);
		}
		for (const contribution of nestedUsageContributions.values()) {
			accumulator.add(contribution.raw, false, contribution.label);
			if (contribution.missingObservation && isRecord(contribution.raw)) {
				// Keep a replayed missing observation as a diagnostic without
				// replacing the known usage already associated with this identity.
				accumulator.add(undefined, false, contribution.label);
			}
		}
		completedUsage = accumulator.sawUsage || accumulator.hasWarnings ? accumulator.finish() : undefined;
		if (completedUsage) completedUsage.turns = turns;
		latestUsage = completedUsage ? { ...completedUsage } : undefined;
	};

	const recordNestedUsage = (
		raw: unknown,
		key?: unknown,
		parentToolCallId?: unknown,
		aggregate = false,
		label = "provider usage",
		includeMissing = false,
	): void => {
		if (!includeMissing && !isRecord(raw)) return;
		const suppliedKey = typeof key === "string" && key.length > 0 ? key : undefined;
		const suppliedParent = typeof parentToolCallId === "string" && parentToolCallId.length > 0
			? parentToolCallId
			: suppliedKey;
		const parentCallId = suppliedParent ?? `anonymous-${++anonymousNestedUsageSeq}`;
		const contributionKey = suppliedKey ?? `anonymous-${anonymousNestedUsageSeq}`;
		if (!aggregate && nestedAggregateCallIds.has(parentCallId)) return;
		if (aggregate && suppliedKey) {
			// A top-level toolResult contains the sum of all nested calls beneath
			// it. Replace their live estimates with that aggregate; adding both
			// would bill the same nested model work twice.
			for (const [candidateKey, contribution] of nestedUsageContributions) {
				if (contribution.parentCallId === suppliedKey) nestedUsageContributions.delete(candidateKey);
			}
			nestedAggregateCallIds.add(suppliedKey);
		}
		const previous = nestedUsageContributions.get(contributionKey);
		const missingObservation = includeMissing && !isRecord(raw);
		nestedUsageContributions.set(contributionKey, {
			parentCallId,
			raw: missingObservation && previous && isRecord(previous.raw) ? previous.raw : raw,
			label,
			missingObservation: Boolean(previous?.missingObservation || missingObservation),
		});
		recomputeCompletedUsage();
		notifySnapshot();
	};

	const buildActivitySummary = (): ChildActivitySummary | undefined => activityTracker.getSummary();

	const buildSettledActivitySummary = async (): Promise<ChildActivitySummary | undefined> => {
		const base = activityTracker.getSummary();
		if (!captureGit) return base;
		const pathEvidence = activityTracker.getMutatingBashPathEvidence();
		const hadMutatingTool = pathEvidence.length > 0;
		if (
			!canAttributeGitObservedChanges({
				role: options.role ?? options.env?.PI_SUBAGENT_ROLE,
				hadMutatingTool,
			})
		) {
			// Shared working-tree changes are not evidence about this worker. Keep
			// only worker-specific tool-event attribution; leave the rest unknown.
			return base;
		}
		const [pre, post] = await Promise.all([
			preGitSnapshotPromise,
			captureGitSnapshot(options.cwd).catch(() => undefined),
		]);
		const allGitEdits = await diffGitSnapshots(pre, post, canonicalCwd);
		const canonicalEvidence = pathEvidence.map((entry) => ({
			canonical: resolveCanonicalPath(canonicalCwd, entry.path),
			at: entry.at,
		}));
		const evidenceAtFor = (resolvedPath: string): number | undefined => {
			let matchedAt: number | undefined;
			for (const evidence of canonicalEvidence) {
				const rel = path.relative(evidence.canonical, resolvedPath);
				const isWithin = rel === "" || (rel.length > 0 && !rel.startsWith("..") && !path.isAbsolute(rel));
				if (!isWithin) continue;
				matchedAt = matchedAt === undefined ? evidence.at : Math.max(matchedAt, evidence.at);
			}
			return matchedAt;
		};
		const gitEdits = allGitEdits.flatMap((edit) => {
			const at = evidenceAtFor(resolveCanonicalPath(canonicalCwd, edit.path));
			return at === undefined ? [] : [{ ...edit, evidenceAt: at }];
		});
		if (gitEdits.length === 0 && (!base || base.editedFiles.length === 0)) return base;

		const settledAt = Date.now();
		const postEditHashes = activityTracker.getPostEditHashes();
		const mergedEditedFiles = base ? base.editedFiles.map((f) => ({ ...f })) : [];
		const indexByResolved = new Map<string, number>();
		for (let i = 0; i < mergedEditedFiles.length; i++) {
			indexByResolved.set(resolveCanonicalPath(canonicalCwd, mergedEditedFiles[i]!.path), i);
		}
		let changedAny = false;
		let latestGitEditAt: number | undefined;
		for (const ge of gitEdits) {
			const resolved = resolveCanonicalPath(canonicalCwd, ge.path);
			const existingIdx = indexByResolved.get(resolved);
			if (existingIdx !== undefined) {
				const existing = mergedEditedFiles[existingIdx]!;
				const mergedLines = Math.max(existing.changedLines, ge.changedLines);
				if (mergedLines > existing.changedLines) {
					existing.changedLines = mergedLines;
					changedAny = true;
				}
				continue;
			}
			indexByResolved.set(resolved, mergedEditedFiles.length);
			mergedEditedFiles.push({
				path: ge.path,
				changedLines: ge.changedLines,
				lastEditAt: ge.evidenceAt,
			});
			latestGitEditAt = Math.max(latestGitEditAt ?? 0, ge.evidenceAt);
			changedAny = true;
		}
		for (const entry of mergedEditedFiles) {
			const resolved = resolveCanonicalPath(canonicalCwd, entry.path);
			if (!postEditHashes.has(resolved)) continue;
			const evidenceAt = evidenceAtFor(resolved);
			if (evidenceAt === undefined) continue;
			const storedHash = postEditHashes.get(resolved);
			const currentHash = await computeFileSha256(resolved);
			if (currentHash !== storedHash) {
				const bumpedAt = Math.max(entry.lastEditAt, evidenceAt);
				if (bumpedAt > entry.lastEditAt) {
					entry.lastEditAt = bumpedAt;
				}
				latestGitEditAt = Math.max(latestGitEditAt ?? 0, bumpedAt);
				changedAny = true;
			}
		}
		if (!changedAny) return base;
		const summaryLastEditAt =
			latestGitEditAt !== undefined
				? Math.max(base?.lastEditAt ?? 0, latestGitEditAt)
				: base?.lastEditAt;
		return {
			editedFiles: mergedEditedFiles,
			passedCommands: base?.passedCommands ? [...base.passedCommands] : [],
			...(summaryLastEditAt !== undefined ? { lastEditAt: summaryLastEditAt } : {}),
		};
	};

	const currentSnapshot = (): RpcLiveSnapshot => ({
		turns,
		phase,
		...(activeToolName ? { toolName: activeToolName } : {}),
		...(activeScope ? { scope: activeScope } : {}),
		...(latestUsage ? { usage: { ...latestUsage } } : {}),
		...(buildActivitySummary() ? { activitySummary: buildActivitySummary() } : {}),
		...(sessionFile ? { sessionFile } : {}),
		...(sessionId ? { sessionId } : {}),
	});

	const notifySnapshot = (): void => {
		void Promise.resolve(options.onSnapshot?.(currentSnapshot())).catch(() => undefined);
	};

	const writeStdin = (payload: Record<string, unknown>): boolean => {
		if (!alive || !child.stdin || (child.stdin as { destroyed?: boolean }).destroyed) return false;
		try {
			child.stdin.write(`${JSON.stringify(payload)}\n`);
			return true;
		} catch {
			return false;
		}
	};

	const sendCommand = (cmd: Record<string, unknown>, timeoutMs = DEFAULT_COMMAND_TIMEOUT_MS): Promise<RpcResponse> => {
		const id = `rpc-${++reqSeq}`;
		return new Promise<RpcResponse>((resolve, reject) => {
			const timer = setTimeout(() => {
				pendingCommands.delete(id);
				reject(new Error(`RPC command ${String(cmd.type)} timed out after ${timeoutMs}ms`));
			}, timeoutMs);
			timer.unref?.();
			pendingCommands.set(id, { resolve, reject, timer });
			if (!writeStdin({ id, ...cmd })) {
				clearTimeout(timer);
				pendingCommands.delete(id);
				reject(new Error(`RPC child stdin is closed for command ${String(cmd.type)}`));
			}
		});
	};

	const reportCleanupIncomplete = (
		phase: CleanupIncompleteInfo["phase"],
		result: Pick<OwnedSignalResult, "incomplete" | "skipped" | "reasons">,
		signal?: NodeJS.Signals,
	): void => {
		if (!result.incomplete) return;
		const reasons = result.reasons.length > 0 ? result.reasons : ["cleanup ownership could not be established"];
		const pids = result.skipped.map((entry) => entry.pid);
		for (const reason of reasons) cleanupIncompleteReasons.add(reason);
		for (const pid of pids) cleanupIncompletePids.add(pid);
		try {
			options.onCleanupIncomplete?.({
				runId: options.runId,
				phase,
				...(signal ? { signal } : {}),
				reason: reasons.join("; "),
				pids,
			});
		} catch {
			// Diagnostics must never break termination.
		}
	};

	const completeCleanup = (): void => {
		if (cleanupCompleteReported) return;
		cleanupCompleteReported = true;
		if (cleanupVerificationTimer) {
			clearTimeout(cleanupVerificationTimer);
			cleanupVerificationTimer = undefined;
		}
		if (killGraceTimer) {
			clearTimeout(killGraceTimer);
			killGraceTimer = undefined;
		}
		try {
			options.onCleanupComplete?.({
				runId: options.runId,
				incomplete: cleanupIncompleteReasons.size > 0 || cleanupIncompletePids.size > 0,
				reasons: [...cleanupIncompleteReasons],
				pids: [...cleanupIncompletePids].sort((a, b) => a - b),
			});
		} catch {
			// Diagnostics must never break termination.
		}
	};

	const maybeCompleteCleanup = (): void => {
		if (cleanupCompleteReported || !childFinished) return;
		if (!spawnedDetached || !ownedProcesses) {
			completeCleanup();
			return;
		}
		if (!terminateInitiated) return;
		const live = ownedProcesses.listLiveOwnedPids();
		const recordedIncomplete = ownedProcesses.collectIncompleteOwnership();
		if (
			recordedIncomplete.incomplete &&
			(recordedIncomplete.reasons.some((reason) => !cleanupIncompleteReasons.has(reason)) ||
				recordedIncomplete.skipped.some((entry) => !cleanupIncompletePids.has(entry.pid)))
		) {
			reportCleanupIncomplete(
				delayedKillAttempted ? "delayed-kill" : "terminate",
				recordedIncomplete,
			);
		}
		if (live.length === 0) {
			completeCleanup();
			return;
		}
		if (!delayedKillAttempted) {
			armKillGraceTimer();
			return;
		}
		// The delayed SIGKILL was sent. Give the verified processes a brief
		// window to disappear before reporting cleanup complete.
		if (cleanupVerificationStartedAt === undefined) cleanupVerificationStartedAt = Date.now();
		if (Date.now() - cleanupVerificationStartedAt >= 2_000) {
			for (const pid of live) {
				const reason = `process ${pid} is still alive after SIGKILL cleanup`;
				cleanupIncompleteReasons.add(reason);
				cleanupIncompletePids.add(pid);
				try {
					options.onCleanupIncomplete?.({
						runId: options.runId,
						phase: "delayed-kill",
						signal: "SIGKILL",
						reason,
						pids: [pid],
					});
				} catch {
					// Diagnostics must never break termination.
				}
			}
			completeCleanup();
			return;
		}
		if (!cleanupVerificationTimer) {
			cleanupVerificationTimer = setTimeout(() => {
				cleanupVerificationTimer = undefined;
				maybeCompleteCleanup();
			}, 25);
			cleanupVerificationTimer.unref?.();
		}
	};

	const armKillGraceTimer = (): void => {
		if (killGraceTimer) return;
		const graceMs = options.terminateGraceMs ?? DEFAULT_TERMINATE_GRACE_MS;
		killGraceTimer = setTimeout(() => {
			killGraceTimer = undefined;
			if (spawnedDetached) {
				if (ownedProcesses) {
					const result = ownedProcesses.signalOwned("SIGKILL", { includeLeader: true, rescan: true });
					reportCleanupIncomplete("delayed-kill", result, "SIGKILL");
				}
				delayedKillAttempted = true;
				maybeCompleteCleanup();
				return;
			}
			if (!alive) {
				maybeCompleteCleanup();
				return;
			}
			try {
				child.kill("SIGKILL");
			} catch {
				// ignore
			}
		}, graceMs);
		killGraceTimer.unref?.();
	};

	const closeAndTerminate = (): void => {
		try {
			child.stdin?.end();
		} catch {
			// ignore
		}
		if (!alive) return;
		terminateInitiated = true;
		if (spawnedDetached) {
			if (ownedProcesses) {
				ownedProcesses.captureOwnedGroup({ allowAfterLeaderExit: true });
				const result = ownedProcesses.signalOwned("SIGTERM", { includeLeader: true, rescan: true });
				reportCleanupIncomplete("terminate", result, "SIGTERM");
			}
		} else {
			try {
				child.kill("SIGTERM");
			} catch {
				// ignore
			}
		}
		armKillGraceTimer();
	};

	const reapOwnedDescendants = async (): Promise<void> => {
		if (!ownedProcesses) return;
		ownedProcesses.captureOwnedGroup({ allowAfterLeaderExit: false });
		let result = ownedProcesses.signalOwned("SIGTERM", { includeLeader: false, rescan: true });
		reportCleanupIncomplete("reap", result, "SIGTERM");
		const graceMs = options.terminateGraceMs ?? DEFAULT_TERMINATE_GRACE_MS;
		await new Promise<void>((resolve) => {
			const timer = setTimeout(resolve, graceMs);
			timer.unref?.();
		});
		result = ownedProcesses.signalOwned("SIGKILL", { includeLeader: false, rescan: true });
		reportCleanupIncomplete("reap", result, "SIGKILL");
		maybeCompleteCleanup();
	};

	const settleFailedRun = (info: { error: string; failure: RunFailureMetadata }): void => {
		if (settled || cancelled) return;
		settled = true;
		interruptPending = false;
		phase = "done";
		activeToolName = undefined;
		activeScope = undefined;
		closeAndTerminate();
		void Promise.all([flushStreamWrites(), buildSettledActivitySummary()])
			.then(([, activitySummary]) =>
				options.onSettled?.({
					status: "failed",
					output: "",
					error: info.error,
					failure: info.failure,
					...(latestUsage ? { usage: latestUsage } : {}),
					...(activitySummary ? { activitySummary } : {}),
					...(sessionFile ? { sessionFile } : {}),
				}),
			)
			.catch(() => undefined);
	};

	const armMaxTurnsAbort = (): void => {
		if (maxTurnsExceeded || settled || cancelled) return;
		maxTurnsExceeded = true;
		const graceMs = options.terminateGraceMs ?? DEFAULT_TERMINATE_GRACE_MS;
		void sendCommand({ type: "abort" }, graceMs).catch(() => undefined);
		const timer = setTimeout(() => {
			if (settled || cancelled || !alive) return;
			settleFailedRun({
				error: `Subagent exceeded maxTurns ceiling (${options.maxTurns} turns) and was aborted.`,
				failure: failureMetadata({
					phase: "settled",
					aborted: true,
					maxTurnsExceeded: true,
					stopReason: "aborted",
				}),
			});
		}, graceMs);
		timer.unref?.();
	};

	const waitForAbortOutcome = (graceMs: number): Promise<"success" | "rejected" | "unsettled"> => {
		return new Promise((resolve) => {
			let done = false;
			let timer: ReturnType<typeof setTimeout> | undefined;
			const finish = (outcome: "success" | "rejected" | "unsettled") => {
				if (done) return;
				done = true;
				if (timer) clearTimeout(timer);
				resolve(outcome);
			};
			timer = setTimeout(() => {
				finish(!alive || settled || cancelled ? "rejected" : "unsettled");
			}, graceMs);
			timer.unref?.();
			sendCommand({ type: "abort" }, graceMs)
				.then((res) => {
					if (!res || res.success === false || !alive) finish("rejected");
					else finish("success");
				})
				.catch(() => {
					finish(!alive || settled || cancelled ? "rejected" : "unsettled");
				});
		});
	};

	const writeWorkerAuthorizationResponse = (id: string, response: WorkerAuthorizationResponse): void => {
		if (!id) return;
		authorizationDenied = response.allowed !== true;
		writeStdin({ type: "extension_ui_response", id, value: serializeWorkerAuthorizationResponse(response) });
	};

	const writeWorkerPolicySyncResponse = (id: string, response: WorkerPolicyDecision): void => {
		if (!id) return;
		policyRejection = response.ok === true ? undefined : response.rejection;
		writeStdin({ type: "extension_ui_response", id, value: serializeWorkerPolicySyncResponse(response) });
	};

	const denyWorkerAuthorization = (id: string, reason: string): void => {
		writeWorkerAuthorizationResponse(id, {
			allowed: false,
			reason: redactSecrets(reason).slice(0, 512),
		});
	};

	const handleProtectedWorkerAuthorization = async (
		id: string,
		method: string,
		rawTitle: string,
	): Promise<void> => {
		if (method !== "select") {
			denyWorkerAuthorization(id, "Worker authorization channel rejected an unsupported request method.");
			return;
		}
		if (cancelled || (options.isShuttingDown?.() ?? false)) {
			denyWorkerAuthorization(id, "Worker authorization channel unavailable: connection closed.");
			return;
		}
		if (!trustedLaunch) {
			denyWorkerAuthorization(
				id,
				launchRecordFailure
					? "Worker authorization channel unavailable: trusted launch record is invalid."
					: "Worker authorization channel unavailable: no trusted launch record is connected.",
			);
			return;
		}
		if (typeof options.authorizeWorker !== "function") {
			denyWorkerAuthorization(
				id,
				"Worker authorization channel unavailable: no parent authorization channel is connected.",
			);
			return;
		}
		const parsed = parseWorkerAuthorizationTitle(rawTitle);
		if (!parsed.ok) {
			denyWorkerAuthorization(id, `Worker authorization request rejected: ${parsed.reason}`);
			return;
		}
		const validation = validateWorkerAuthorizationRequest(parsed.request, trustedLaunch);
		if (!validation.ok || !validation.request || !validation.requestedCapabilities) {
			denyWorkerAuthorization(id, `Worker grant denied: ${validation.reason ?? "scope validation failed"}.`);
			return;
		}
		const request = bindRequestToLaunch(validation.request, trustedLaunch);
		const requestedCapabilities = validation.requestedCapabilities;
		const prompt = formatWorkerAuthorizationPrompt(request, trustedLaunch, requestedCapabilities);
		let decision: WorkerAuthorizationDecision;
		try {
			decision = await options.authorizeWorker(
				{
					request,
					launch: trustedLaunch,
					requestedCapabilities,
					prompt,
					options: [...WORKER_AUTHORIZATION_OPTIONS],
				},
				options.getCtx?.(),
			);
		} catch {
			denyWorkerAuthorization(id, "Worker grant denied: parent authorization channel failed closed.");
			return;
		}
		if (!decision || typeof decision !== "object" || decision.allowed !== true) {
			const reason =
				decision && typeof decision === "object" && typeof decision.reason === "string"
					? decision.reason
					: "Worker grant denied by parent authorization channel.";
			denyWorkerAuthorization(id, reason);
			return;
		}
		const duration = decision.duration;
		if (duration !== "once" && duration !== "session") {
			denyWorkerAuthorization(id, "Worker grant denied: missing exact approval duration.");
			return;
		}
		let ruleId: string | undefined;
		if (decision.ruleId !== undefined) {
			if (!isCanonicalExactId(decision.ruleId)) {
				denyWorkerAuthorization(id, "Worker grant denied: approval rule ID is not canonical.");
				return;
			}
			ruleId = decision.ruleId;
		}
		let grant;
		if (decision.grant !== undefined) {
			const checked = validateExactWorkerGrant(
				decision.grant,
				request,
				trustedLaunch,
				requestedCapabilities,
				duration,
			);
			if (!checked.ok) {
				denyWorkerAuthorization(id, `Worker grant denied: ${checked.reason}`);
				return;
			}
			grant = checked.grant;
		} else {
			if (decision.grantId !== undefined && !isCanonicalExactId(decision.grantId)) {
				denyWorkerAuthorization(id, "Worker grant denied: grant ID is not canonical.");
				return;
			}
			grant = createExactWorkerGrant(
				request,
				trustedLaunch,
				requestedCapabilities,
				duration,
				decision.grantId,
			);
		}
		if (grant.duration === "once") {
			if (forwardedOnceGrantIds.has(grant.grantId)) {
				denyWorkerAuthorization(id, "Worker grant denied: this once grant was already issued and consumed.");
				return;
			}
			forwardedOnceGrantIds.add(grant.grantId);
		}
		writeWorkerAuthorizationResponse(id, {
			allowed: true,
			duration,
			grant,
			...(ruleId ? { ruleId } : {}),
		});
	};

	const handleProtectedWorkerPolicySync = async (
		id: string,
		method: string,
		rawTitle: string,
	): Promise<void> => {
		if (method !== "select") {
			writeWorkerPolicySyncResponse(id, {
				ok: false,
				rejection: workerPolicyRejection(
					"worker-policy-invalid",
					"Worker policy sync rejected an unsupported request method.",
				),
			});
			return;
		}
		if (cancelled || (options.isShuttingDown?.() ?? false)) {
			writeWorkerPolicySyncResponse(id, {
				ok: false,
				rejection: buildUnavailableWorkerPolicyRejection(),
			});
			return;
		}
		if (!trustedLaunch) {
			writeWorkerPolicySyncResponse(id, {
				ok: false,
				rejection: workerPolicyRejection(
					"worker-policy-unavailable",
					launchRecordFailure
						? "Worker policy channel unavailable: trusted launch record is invalid; relaunch before retrying capability execution."
						: "Worker policy channel unavailable: no trusted launch record is connected; relaunch before retrying capability execution.",
				),
			});
			return;
		}
		if (typeof options.syncWorkerPolicy !== "function") {
			writeWorkerPolicySyncResponse(id, {
				ok: false,
				rejection: buildUnavailableWorkerPolicyRejection(),
			});
			return;
		}
		const parsed = parseWorkerPolicySyncTitle(rawTitle);
		if (!parsed.ok) {
			writeWorkerPolicySyncResponse(id, {
				ok: false,
				rejection: workerPolicyRejection(
					"worker-policy-invalid",
					`Worker policy sync request rejected: ${redactSecrets(parsed.reason)}.`,
				),
			});
			return;
		}
		const validation = validateWorkerPolicySyncRequest(parsed.request, trustedLaunch);
		if (!validation.ok) {
			writeWorkerPolicySyncResponse(id, {
				ok: false,
				rejection: workerPolicyRejection(
					"worker-policy-invalid",
					`Worker policy sync request rejected: ${validation.reason}. Reconnect the worker to its trusted parent policy channel.`,
				),
			});
			return;
		}
		let decision: WorkerPolicyDecision;
		try {
			decision = await options.syncWorkerPolicy(
				{ request: validation.request, launch: trustedLaunch },
				options.getCtx?.(),
			);
		} catch {
			writeWorkerPolicySyncResponse(id, {
				ok: false,
				rejection: buildUnavailableWorkerPolicyRejection(),
			});
			return;
		}
		if (!decision || typeof decision !== "object" || typeof decision.ok !== "boolean") {
			writeWorkerPolicySyncResponse(id, {
				ok: false,
				rejection: workerPolicyRejection(
					"worker-policy-invalid",
					"Worker policy sync received a malformed parent decision; resynchronize with a valid update.",
				),
			});
			return;
		}
		if (
			decision.ok &&
			decision.update &&
			typeof decision.update === "object" &&
			(decision.update.mode === undefined ||
				decision.update.mode === "auto" ||
				decision.update.mode === "plan" ||
				decision.update.mode === "implement" ||
				decision.update.mode === "review") &&
			(decision.update.modeSource === undefined ||
				decision.update.modeSource === "explicit" ||
				decision.update.modeSource === "inferred" ||
				decision.update.modeSource === "none")
		) {
			const normalizedUpdate = normalizeWorkerPolicyModeUpdate(decision.update, {
				mode: trustedLaunch.mode,
				modeSource: trustedLaunch.modeSource,
				role: trustedLaunch.role,
			});
			decision = { ...decision, update: normalizedUpdate };
			if (normalizedUpdate.mode !== undefined && normalizedUpdate.modeSource !== undefined) {
				trustedLaunch = {
					...trustedLaunch,
					mode: normalizedUpdate.mode,
					modeSource: normalizedUpdate.modeSource,
				};
			}
		}
		writeWorkerPolicySyncResponse(id, decision);
	};

	const handleUiRequest = async (record: Record<string, unknown>): Promise<void> => {
		const id = typeof record.id === "string" ? record.id : "";
		const method = typeof record.method === "string" ? record.method : "";
		if (!method) return;
		const rawTitle = typeof record.title === "string" ? record.title : "";
		if (rawTitle.startsWith(WORKER_AUTHORIZATION_PREFIX)) {
			if (!id) return;
			await handleProtectedWorkerAuthorization(id, method, rawTitle);
			return;
		}
		if (rawTitle.startsWith(WORKER_POLICY_SYNC_PREFIX)) {
			if (!id) return;
			await handleProtectedWorkerPolicySync(id, method, rawTitle);
			return;
		}

		const ctx = options.getCtx?.();
		const hasUI = Boolean(ctx?.hasUI && ctx.ui) && !cancelled && !(options.isShuttingDown?.() ?? false);

		// Fire-and-forget UI methods never expect extension_ui_response
		if (method === "notify") {
			if (hasUI && typeof ctx?.ui?.notify === "function") {
				const msg = typeof record.message === "string" ? record.message : "";
				const notifyType =
					record.notifyType === "warning" || record.notifyType === "error" || record.notifyType === "info"
						? record.notifyType
						: "info";
				ctx.ui.notify(msg, notifyType);
			}
			return;
		}
		if (method === "setStatus" || method === "setWidget" || method === "setTitle" || method === "set_editor_text") {
			return;
		}

		if (!id) return;

		// Fail closed when headless or shutting down / cancelled
		if (!hasUI || !ctx?.ui) {
			if (method === "confirm") {
				writeStdin({ type: "extension_ui_response", id, confirmed: false });
			} else {
				writeStdin({ type: "extension_ui_response", id, cancelled: true });
			}
			return;
		}

		const title = typeof record.title === "string" ? record.title : undefined;
		const timeout = typeof record.timeout === "number" && Number.isFinite(record.timeout) ? record.timeout : undefined;
		const dialogOpts = timeout !== undefined ? { timeout } : undefined;

		await Promise.resolve(
			options.uiHooks?.onWorkerUiPromptStart?.({ runId: options.runId, requestId: id, method, title }),
		).catch(() => undefined);

		let responsePayload: Record<string, unknown> =
			method === "confirm"
				? { type: "extension_ui_response", id, confirmed: false }
				: { type: "extension_ui_response", id, cancelled: true };

		try {
			if (method === "confirm") {
				const safeTitle = clampUiPromptText(title ?? "Confirm");
				const message = typeof record.message === "string" ? record.message : "";
				const safeMessage = clampUiPromptText(message, { maxLines: 4, maxChars: 240 });
				const confirmed = await ctx.ui.confirm(safeTitle, safeMessage, dialogOpts);
				responsePayload = { type: "extension_ui_response", id, confirmed: Boolean(confirmed) };
			} else if (method === "select") {
				const safeTitle = clampUiPromptText(title ?? "Select");
				const opts = Array.isArray(record.options)
					? record.options.filter((o): o is string => typeof o === "string")
					: [];
				const selected = await ctx.ui.select(safeTitle, opts, dialogOpts);
				if (typeof selected === "string") {
					responsePayload = { type: "extension_ui_response", id, value: selected };
				}
			} else if (method === "input") {
				const placeholder = typeof record.placeholder === "string" ? record.placeholder : undefined;
				const value = await ctx.ui.input(title ?? "Input", placeholder, dialogOpts);
				if (typeof value === "string") {
					responsePayload = { type: "extension_ui_response", id, value };
				}
			} else if (method === "editor") {
				const prefill = typeof record.prefill === "string" ? record.prefill : undefined;
				const value = await ctx.ui.editor(title ?? "Edit", prefill);
				if (typeof value === "string") {
					responsePayload = { type: "extension_ui_response", id, value };
				}
			}
		} catch {
			// Fail closed with default responsePayload
		} finally {
			await Promise.resolve(
				options.uiHooks?.onWorkerUiPromptEnd?.({ runId: options.runId, requestId: id, method }),
			).catch(() => undefined);
			writeStdin(responsePayload);
		}
	};

	const enqueueUiRequest = (record: Record<string, unknown>): void => {
		const method = typeof record.method === "string" ? record.method : "";
		if (
			method === "notify" ||
			method === "setStatus" ||
			method === "setWidget" ||
			method === "setTitle" ||
			method === "set_editor_text"
		) {
			void handleUiRequest(record);
			return;
		}
		uiRequestChain = uiRequestChain.then(() => handleUiRequest(record)).catch(() => undefined);
	};

	const handleRecord = (rawRecord: Record<string, unknown>): void => {
		const record = normalizeRecordEnvelope(rawRecord);
		if (!record) return;
		const type = typeof record.type === "string" ? record.type : "";
		appendStreamRecord(record);

		if (type === "response") {
			const id = typeof record.id === "string" ? record.id : undefined;
			if (id && pendingCommands.has(id)) {
				const pending = pendingCommands.get(id)!;
				pendingCommands.delete(id);
				clearTimeout(pending.timer);
				pending.resolve(record as unknown as RpcResponse);
			}
			return;
		}

		if (type === "extension_ui_request") {
			enqueueUiRequest(record);
			return;
		}

		if (type === "agent_start") {
			phase = "active";
			notifySnapshot();
			return;
		}

		if (type === "turn_start") {
			turns += 1;
			phase = "active";
			activeToolName = undefined;
			activeScope = undefined;
			notifySnapshot();
			const maxTurns = options.maxTurns;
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
			const maxTurns = options.maxTurns;
			if (
				typeof maxTurns === "number" &&
				Number.isInteger(maxTurns) &&
				maxTurns >= 1 &&
				turns >= maxTurns &&
				!maxTurnsExceeded &&
				!settled &&
				!cancelled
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
			const parsedUsage = parseRpcUsage(record.usage, turns);
			if (parsedUsage) latestUsage = addUsage(completedUsage, parsedUsage, turns);
			notifySnapshot();
			return;
		}

		if (type === "message_end") {
			const message = isRecord(record.message) ? record.message : undefined;
			if (message && message.role === "assistant") {
				lastAssistant = message;
				assistantUsageContributions.push({ raw: message.usage, label: "assistant usage" });
				recomputeCompletedUsage();
			} else if (message?.role === "toolResult") {
				recordNestedUsage(
					message.usage,
					message.toolCallId ?? record.toolCallId,
					message.toolCallId ?? record.toolCallId,
					true,
				);
			}
			notifySnapshot();
			return;
		}

		if (type === "usage" && record.kind === "advisor") {
			const advisorId = record.id ?? record.usageId;
			recordNestedUsage(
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
			sawToolExecution = true;
			activeToolName = typeof record.toolName === "string" ? record.toolName : undefined;
			if (isExternalMutationTool(activeToolName)) {
				externalMutation = {
					...(activeToolName ? { toolId: activeToolName } : {}),
					...(integrationForTool(activeToolName) ? { integrationId: integrationForTool(activeToolName) } : {}),
					operation: typeof activeToolName === "string" && activeToolName.startsWith("jira_")
						? "external:mutate"
						: "external",
				};
			}
			activeScope = extractToolScope(record.args);
			activityTracker.onStart({
				toolCallId: record.toolCallId,
				toolName: record.toolName,
				args: record.args,
			});
			notifySnapshot();
			return;
		}

		if (type === "tool_execution_end") {
			const toolName = typeof record.toolName === "string" ? record.toolName : activeToolName;
			if (isExternalMutationTool(toolName)) {
				externalMutation = {
					...(externalMutation ?? {}),
					...(toolName ? { toolId: toolName } : {}),
					...(integrationForTool(toolName) ? { integrationId: integrationForTool(toolName) } : {}),
					operation: typeof toolName === "string" && toolName.startsWith("jira_") ? "external:mutate" : "external",
					...(record.isError === true ? { failed: true } : { succeeded: true }),
				};
			}
			const resultUsage = isRecord(record.result) ? record.result.usage : undefined;
			recordNestedUsage(record.usage ?? resultUsage, record.toolCallId, record.parentToolCallId);
			activityTracker.onEnd({
				toolCallId: record.toolCallId,
				toolName: record.toolName,
				isError: record.isError,
				args: record.args,
				result: record.result,
			});
			phase = "active";
			activeToolName = undefined;
			activeScope = undefined;
			notifySnapshot();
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
			if (cancelled || settled) return;
			const aborted = Boolean(record.aborted);
			if (interruptPending) {
				interruptPending = false;
				phase = "waiting";
				activeToolName = undefined;
				activeScope = undefined;
				const stopReason = typeof lastAssistant?.stopReason === "string" ? lastAssistant.stopReason : undefined;
				lastAssistant = undefined;
				lastAgentError = undefined;
				notifySnapshot();
				interruptSettlement = flushStreamWrites()
					.then(async () => {
						await options.onInterrupted?.({
							stopReason,
							usage: latestUsage,
							activitySummary: buildActivitySummary(),
						});
					})
					.catch(() => undefined);
				return;
			}

			settled = true;
			phase = "done";
			activeToolName = undefined;
			activeScope = undefined;
			const stopReason = typeof lastAssistant?.stopReason === "string" ? lastAssistant.stopReason : undefined;
			const assistantError =
				typeof lastAssistant?.errorMessage === "string"
					? redactSecrets(lastAssistant.errorMessage)
					: lastAgentError
						? redactSecrets(lastAgentError)
						: undefined;
			const output = redactSecrets(lastAssistant ? extractTextFromContent(lastAssistant.content) : "");
			const failed =
				maxTurnsExceeded ||
				aborted ||
				!lastAssistant ||
				stopReason === "error" ||
				stopReason === "aborted";
			const maxTurnsError = maxTurnsExceeded
				? `Subagent exceeded maxTurns ceiling (${options.maxTurns} turns) and was aborted.`
				: undefined;
			void Promise.all([flushStreamWrites(), buildSettledActivitySummary()])
				.then(([, activitySummary]) => {
					const payload: RpcSettledPayload = {
						status: failed ? "failed" : "completed",
						output,
						...(failed
							? {
									error:
										maxTurnsError ??
										assistantError ??
										(aborted
											? "Subagent run was aborted."
											: !lastAssistant
												? "Subagent exited without an assistant response."
												: "Subagent run failed."),
									failure: failureMetadata({
										phase: "settled",
										...(stopReason ? { stopReason } : {}),
										aborted,
										...(maxTurnsExceeded ? { maxTurnsExceeded: true } : {}),
									}),
								}
							: {}),
						...(stopReason ? { stopReason } : {}),
						...(typeof lastAssistant?.provider === "string" ? { provider: lastAssistant.provider } : {}),
						...(typeof lastAssistant?.model === "string" ? { model: lastAssistant.model } : {}),
						...(latestUsage ? { usage: latestUsage } : {}),
						...(activitySummary ? { activitySummary } : {}),
						...(sessionFile ? { sessionFile } : {}),
					};
					return options.onSettled?.(payload);
				})
				.finally(() => {
					closeAndTerminate();
				});
		}
	};

	// Strict LF-only JSONL framing (never Node readline, which splits on U+2028/U+2029)
	const decoder = new StringDecoder("utf8");
	let stdoutBuffer = "";
	let discardingOversizedLine = false;
	const processStdoutChunk = (text: string): void => {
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
				if (stdoutBuffer.length > MAX_STDOUT_LINE_BYTES) {
					stdoutBuffer = "";
					discardingOversizedLine = true;
				}
				break;
			}
			let line = stdoutBuffer.slice(0, nl);
			stdoutBuffer = stdoutBuffer.slice(nl + 1);
			if (line.length > MAX_STDOUT_LINE_BYTES) continue;
			if (line.endsWith("\r")) line = line.slice(0, -1);
			if (!line.trim()) continue;
			try {
				const parsed = JSON.parse(line);
				if (isRecord(parsed)) handleRecord(parsed);
			} catch {
				// Ignore malformed JSONL lines gracefully
			}
		}
	};

	child.stdout?.on("data", (chunk: Buffer | string) => {
		const text = typeof chunk === "string" ? chunk : decoder.write(chunk);
		if (text) processStdoutChunk(text);
	});
	child.stdout?.on("end", () => {
		const tail = decoder.end();
		if (tail) processStdoutChunk(tail);
		if (stdoutBuffer.trim()) processStdoutChunk("\n");
	});

	child.stderr?.on("data", (chunk: Buffer | string) => {
		const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
		stderrTail = (stderrTail + text).slice(-MAX_STDERR_BYTES);
	});

	const rejectPendingCommands = (err: Error): void => {
		for (const [id, pending] of pendingCommands.entries()) {
			clearTimeout(pending.timer);
			pending.reject(err);
			pendingCommands.delete(id);
		}
	};

	const cleanupDetachedGroupOnExit = (): void => {
		if (!spawnedDetached || terminateInitiated || !ownedProcesses) return;
		terminateInitiated = true;
		const captured = ownedProcesses.captureOwnedGroup({ allowAfterLeaderExit: true });
		const result = ownedProcesses.signalOwned("SIGTERM", { includeLeader: true, rescan: false });
		reportCleanupIncomplete("exit-cleanup", result, "SIGTERM");
		if (captured.length > 0 || result.incomplete) {
			armKillGraceTimer();
		}
	};

	child.on("exit", () => {
		cleanupDetachedGroupOnExit();
	});

	child.on("close", (code: number | null, signal: NodeJS.Signals | null) => {
		alive = false;
		childFinished = true;
		if (!spawnedDetached) {
			if (killGraceTimer) {
				clearTimeout(killGraceTimer);
				killGraceTimer = undefined;
			}
		} else {
			if (!terminateInitiated) {
				cleanupDetachedGroupOnExit();
			}
			if (killGraceTimer && ownedProcesses && !ownedProcesses.hasLiveOwned()) {
				clearTimeout(killGraceTimer);
				killGraceTimer = undefined;
			}
		}
		maybeCompleteCleanup();
		rejectPendingCommands(new Error(`RPC child exited (code=${code}, signal=${signal})`));
		if (!settled && !cancelled) {
			settled = true;
			void Promise.all([flushStreamWrites(), buildSettledActivitySummary()]).then(([, activitySummary]) =>
				options.onUnexpectedExit?.({
					code,
					signal,
					stderrTail: stderrTail.trim(),
					usage: latestUsage,
					activitySummary,
					failure: failureMetadata({
						phase: promptAccepted ? "running" : "startup",
						exitCode: code,
						signal,
						...(!promptAccepted && !sawToolExecution ? { launchError: true } : {}),
					}),
				}),
			);
		}
	});

	child.on("error", (err: Error) => {
		alive = false;
		childFinished = true;
		cleanupDetachedGroupOnExit();
		maybeCompleteCleanup();
		rejectPendingCommands(err);
		if (!settled && !cancelled) {
			settled = true;
			void Promise.all([flushStreamWrites(), buildSettledActivitySummary()]).then(([, activitySummary]) =>
				options.onUnexpectedExit?.({
					code: null,
					signal: null,
					stderrTail: err.message,
					usage: latestUsage,
					activitySummary,
					failure: failureMetadata({
						phase: promptAccepted ? "running" : "startup",
						launchError: true,
						spawnError: true,
						exitCode: null,
						signal: null,
					}),
				}),
			);
		}
	});

	// Startup sequence: get_state (to capture sessionFile) while pre-run git snapshot settles, then initial prompt
	void (async () => {
		try {
			const stateRes = await sendCommand({ type: "get_state" });
			if (stateRes.success && isRecord(stateRes.data)) {
				if (typeof stateRes.data.sessionFile === "string" && stateRes.data.sessionFile.trim()) {
					sessionFile = stateRes.data.sessionFile.trim();
				}
				if (typeof stateRes.data.sessionId === "string" && stateRes.data.sessionId.trim()) {
					sessionId = stateRes.data.sessionId.trim();
				}
				if (!alive || settled || cancelled) return;
				await Promise.resolve(options.onState?.({ sessionFile, sessionId }));
			}
		} catch {
			// Best-effort get_state; continue to prompt if still alive
		}
		await preGitSnapshotPromise;
		if (!alive || settled || cancelled) return;
		try {
			const promptRes = await sendCommand({ type: "prompt", message: options.initialPrompt });
			if (promptRes.success && !settled && !cancelled) {
				promptAccepted = true;
			}
			if (!promptRes.success) {
				if (!settled && !cancelled) {
					settled = true;
					const activitySummary = await buildSettledActivitySummary();
					await Promise.resolve(
						options.onSettled?.({
							status: "failed",
							output: "",
							error: promptRes.error ?? "RPC prompt command rejected.",
							usage: latestUsage,
							...(activitySummary ? { activitySummary } : {}),
							sessionFile,
							failure: failureMetadata({
								phase: promptAccepted ? "running" : "startup",
								launchError: !promptAccepted && !sawToolExecution,
							}),
						}),
					);
					closeAndTerminate();
				}
			} else if (isRecord(promptRes.data) && promptRes.data.disposition === "handled") {
				if (!settled && !cancelled) {
					settled = true;
					const activitySummary = await buildSettledActivitySummary();
					await Promise.resolve(
						options.onSettled?.({
							status: "completed",
							output: "",
							usage: latestUsage,
							...(activitySummary ? { activitySummary } : {}),
							sessionFile,
						}),
					);
					closeAndTerminate();
				}
			}
		} catch (err) {
			if (!settled && !cancelled && alive) {
				settled = true;
				const activitySummary = await buildSettledActivitySummary();
				await Promise.resolve(
					options.onSettled?.({
						status: "failed",
						output: "",
						error: err instanceof Error ? err.message : String(err),
						usage: latestUsage,
						...(activitySummary ? { activitySummary } : {}),
						sessionFile,
						failure: failureMetadata({
							phase: promptAccepted ? "running" : "startup",
							launchError: !promptAccepted && !sawToolExecution,
						}),
					}),
				);
				closeAndTerminate();
			}
		}
	})();

	return {
		runId: options.runId,
		get alive() {
			return alive;
		},
		steer(message: string) {
			return interruptSettlement.then(() => sendCommand({ type: "steer", message }));
		},
		followUp(message: string) {
			return interruptSettlement.then(() => sendCommand({ type: "follow_up", message }));
		},
		async prompt(message: string) {
			await interruptSettlement;
			lastAssistant = undefined;
			lastAgentError = undefined;
			return sendCommand({ type: "prompt", message });
		},
		async interrupt() {
			if (!alive || settled || cancelled) return;
			interruptPending = true;
			const graceMs = options.terminateGraceMs ?? DEFAULT_TERMINATE_GRACE_MS;
			try {
				await sendCommand({ type: "clear_queue" }, graceMs).catch(() => undefined);
				if (!alive || settled || cancelled) {
					interruptPending = false;
					return;
				}
				const outcome = await waitForAbortOutcome(graceMs);
				if (!alive || settled || cancelled) {
					interruptPending = false;
					return;
				}
				if (outcome === "unsettled") {
					interruptPending = false;
					settleFailedRun({
						error: "Subagent interrupt did not settle within the terminate grace and was terminated.",
						failure: failureMetadata({
							phase: promptAccepted ? "running" : "startup",
							aborted: true,
							stopReason: "aborted",
						}),
					});
					return;
				}
				if (outcome === "rejected") interruptPending = false;
				// The worker is still alive (success or rejected abort). Do not kill it.
				// Reap every other member of its process group, then SIGKILL survivors after the grace.
				if (spawnedDetached) {
					await reapOwnedDescendants();
				}
			} catch (err) {
				interruptPending = false;
				throw err;
			}
		},
		async cancel() {
			cancelled = true;
			settled = true;
			await sendCommand({ type: "abort" }, 1_000).catch(() => undefined);
			closeAndTerminate();
		},
		getSnapshot: currentSnapshot,
	};
}
