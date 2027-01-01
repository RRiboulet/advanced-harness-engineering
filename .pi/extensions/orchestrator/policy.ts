/**
 * Shared capability, host-integrity, and user-only skill lock policy.
 *
 * Zero-side-effect ESM module: performs no filesystem reads, timers, or env
 * mutations at import time. Parent and worker runtimes share this policy-session
 * adapter, which delegates every capability decision to the central engine.
 */

import { createHash, randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import * as path from "node:path";
import type { ExtensionAPI, ExtensionContext, InputEventResult } from "@earendil-works/pi-coding-agent";

import {
	AUTHORIZATION_CONTRACT_VERSION,
	createAuthorizationEngine,
	freezeInvocationInput,
	type AuthorizationContext,
	type AuthorizationDecision,
	type AuthorizationEngine,
	type PermissionRule,
	type PolicyFileFailure,
	type StructuredRejection,
} from "./authorization.ts";
import { redactSecrets } from "./advisor.ts";
import {
	createCapabilityRegistry,
	isCanonicalExactId,
	type CapabilityRegistry,
	type ExactId,
} from "./capability-registry.ts";
import type { ContextDeltaEmitter } from "./context-delta.ts";
import {
	createRejectionSuppressor,
	normalizeStructuredRejection,
	type RejectionRecord,
} from "./rejection-suppression.ts";
import {
	defaultWorkerPolicyModeSource,
	fingerprintWorkerPolicyUpdate,
	normalizeWorkerPolicyModeUpdate,
	validateWorkerPolicySyncRequest,
	validateWorkerPolicyUpdate,
	workerPolicyRejection,
	WORKER_POLICY_SYNC_CONTRACT_VERSION,
	WORKER_POLICY_SYNC_STALE_REMEDY,
	type WorkerPolicyDecision,
	type WorkerPolicySyncInfo,
	type WorkerPolicyUpdate,
} from "./worker-policy-sync.ts";
import {
	POLICY_SKILL_WORKFLOW_ENTRY_TYPE,
	SkillWorkflowStore,
	isExplicitSkillUserSource,
	parseSkillWorkflowCommand,
	type SkillActivation,
	type SkillWorkflowRecord,
	type SkillWorkflowTransition,
} from "./skill-workflow.ts";
import {
	createPolicyFileLoader,
	defaultGlobalPolicyFile,
	isPolicyFilePath,
	normalizeUserPath,
	resolveRepoPolicyContext,
	resolveUserPath,
	sessionPolicyFile,
	updatePolicyFileAtomic,
	type PolicyFileDocument,
	type PolicyFileLoader,
	type PolicyFileScope,
	type RepoPolicyContext,
} from "./policy-files.ts";
import {
	DEFAULT_PLAN_ARTIFACT_ROOT,
	EXECUTION_MODE_CONTRACT_VERSION,
	EXECUTION_MODE_ENTRY_TYPE,
	formatExecutionModeExplain,
	formatExecutionModeStatus,
	isExecutionMode,
	modeInfoFromState,
	normalizeExecutionModeRecord,
	normalizePlanArtifactRoot,
	parseModeCommand,
	resolvePlanArtifactRequest,
	type ExecutionModeInfo,
	type ExecutionModeState,
} from "./execution-mode.ts";
import {
	formatStructuralCatalogPermissions,
	resolveStructuralRequest,
	type StructuralCatalog,
} from "./structural-catalog.ts";
import {
	formatWorkerAuthorizationPrompt,
	createExactWorkerGrant,
	validateWorkerAuthorizationRequest,
	workerLaunchModeSource,
	type WorkerAuthorizationChannelInfo,
	type WorkerAuthorizationDecision,
	type WorkerAuthorizationRequest,
	type WorkerLaunchRecord,
} from "./worker-authorization.ts";

export { POLICY_SKILL_WORKFLOW_ENTRY_TYPE } from "./skill-workflow.ts";

export const DEFAULT_USER_ONLY_SKILLS = [
	"arena",
	"to-spec",
	"to-tickets",
	"implement",
	"implement-spec",
	"verify-app",
	"recall",
	"handoff",
] as const;

export type Capability = "git:push" | "gh:write" | "env:deploy" | "system:sudo";

export const ALL_CAPABILITIES: readonly Capability[] = [
	"git:push",
	"gh:write",
	"env:deploy",
	"system:sudo",
] as const;

export interface HostIntegrityViolation {
	kind: "socket-chmod" | "destructive-root";
	reason: string;
}

export interface PolicyToolCallResult {
	block: true;
	reason: string;
}

export interface PolicySessionOptions {
	/** Model-facing notification only; policy state remains in this session. */
	emitDelta?: ContextDeltaEmitter;
	/** Visible warning sink for ignored invalid/widening file constructs. */
	onPolicyWarning?: (message: string) => void;
	/** Deterministic test seams; production uses random workflow IDs and Date.now. */
	createSkillWorkflowId?: () => string;
	now?: () => number;
	/** Shared typed registry and decision spy used by both parent and worker adapters. */
	registry?: CapabilityRegistry;
	/** Trusted-user narrowing of the designated plan artifact root (relative to cwd). */
	planArtifactRoot?: string;
	/** Structural catalog initialized for this parent/worker context (UCE-14). */
	getStructuralCatalog?: () => StructuralCatalog | undefined;
	onAuthorizationDecision?: (decision: AuthorizationDecision) => void;
	/** Structured rejection/suppression log sink; never receives invocation secrets. */
	onRejectionRecord?: (record: RejectionRecord) => void;
	actor?: "parent" | "worker";
	role?: string;
	workerId?: string;
	mode?: AuthorizationContext["mode"];
	modeSource?: AuthorizationContext["modeSource"];
	policyVersion?: number;
	/** Trusted worker launch record; launch ceilings bind every worker path. */
	trustedLaunch?: WorkerLaunchRecord;
	/** Trusted capability ceiling for a worker context (derived from launch only). */
	capabilityCeiling?: readonly ExactId[];
	/** Trusted host/launch record only. Tool events never supply these identities. */
	trustedIdentity?: {
		runId?: string;
		taskId?: string;
		parentSessionId?: string;
	};
	/**
	 * Parent-mediated worker grant mode: every sensitive/unknown invocation must
	 * be revalidated with the parent policy instead of retaining local session
	 * authority, so parent revocation reaches an existing worker immediately.
	 */
	remoteWorkerAuthority?: boolean;
}

type PermissionsCommandContext = Pick<ExtensionContext, "hasUI" | "ui"> &
	Partial<Pick<ExtensionContext, "sessionManager">>;

export interface ParentTakeoverScope {
	parentSessionId: string;
	idempotencyKey: string;
	operationId: string;
	runId: string;
	taskId: string;
	repoId: string;
	role?: string;
	mode: AuthorizationContext["mode"];
	modeSource?: AuthorizationContext["modeSource"];
	tools: readonly string[];
	capabilities: readonly string[];
}

export interface ParentTakeoverCompletion {
	parentSessionId: string;
	idempotencyKey: string;
	executed: boolean;
	error?: string;
}

export interface PolicySession {
	reconstruct(
		ctx: Pick<ExtensionContext, "cwd" | "sessionManager"> & Partial<Pick<ExtensionContext, "ui">>,
	): void;
	handleInput(
		event: { text?: unknown; source?: unknown },
		ctx: Pick<ExtensionContext, "hasUI" | "ui"> | undefined,
		pi: Pick<ExtensionAPI, "appendEntry" | "sendMessage">,
	): Promise<InputEventResult | undefined>;
	/** R6 (user-only skill locks) + R7 (host-integrity invariants). */
	evaluateInvariants(event: Record<string, unknown>): PolicyToolCallResult | undefined;
	/** User-only /permissions dispatch from a trusted input source. */
	handlePermissionsInput(
		event: { text?: unknown; source?: unknown },
		ctx: Pick<ExtensionContext, "hasUI" | "ui">,
		pi: Pick<ExtensionAPI, "appendEntry" | "sendMessage">,
	): Promise<InputEventResult | undefined>;
	/** User-only /mode dispatch from a trusted input source. */
	handleModeInput(
		event: { text?: unknown; source?: unknown },
		ctx: Pick<ExtensionContext, "hasUI" | "ui">,
		pi: Pick<ExtensionAPI, "appendEntry" | "sendMessage">,
	): Promise<InputEventResult | undefined>;
	/** Current effective execution mode and persisted exact plan artifact request. */
	getExecutionMode(): ExecutionModeInfo;
	/** Publish the current explicit mode state once as a bounded context delta. */
	syncExecutionModeDelta(force?: boolean): void;
	/** R8 + R10 (interactive/headless capability consent). */
	evaluateCapabilities(
		event: Record<string, unknown>,
		ctx: Pick<ExtensionContext, "hasUI" | "ui">,
	): Promise<PolicyToolCallResult | undefined>;
	evaluateToolCall(
		event: Record<string, unknown>,
		ctx: Pick<ExtensionContext, "hasUI" | "ui">,
	): Promise<PolicyToolCallResult | undefined>;
	wasBlocked(event: object): boolean;
	getUnlockedSkills(): ReadonlySet<string>;
	getCurrentSkillWorkflow(): SkillActivation | undefined;
	getSkillWorkflows(): readonly SkillActivation[];
	getSessionCapabilities(): ReadonlySet<Capability>;
	getAuthorizationDecisions(): readonly AuthorizationDecision[];
	getRejectionLog(): readonly RejectionRecord[];
	getWorkerPolicyState(): {
		policyVersion: number;
		policyFingerprint?: ExactId;
		catalogVersion: number;
	};
	applyWorkerPolicyUpdate(
		update: WorkerPolicyUpdate,
		launch: WorkerLaunchRecord,
	): { ok: true; update: WorkerPolicyUpdate } | { ok: false; rejection: StructuredRejection };
	setWorkerPolicyPause(rejection: StructuredRejection): void;
	getWorkerPolicyStatus(): {
		paused: boolean;
		policyVersion: number;
		policyFingerprint?: ExactId;
		restrictions: readonly PermissionRule[];
		catalogRestrictions: readonly ExactId[];
		rejection?: StructuredRejection;
	};
	/** Production parent-side protected live policy synchronization for an existing worker. */
	syncWorkerPolicy(
		info: WorkerPolicySyncInfo,
		ctx?: Pick<ExtensionContext, "hasUI" | "ui">,
	): Promise<WorkerPolicyDecision>;
	/** Reload versioned files at the public policy seam; production hooks call this automatically. */
	reloadPolicy(): void;
	/** User-only /permissions command handler; returns secret-redacted readable output. */
	permissionsCommand(args: string, ctx: PermissionsCommandContext): Promise<string>;
	/** Production parent-side explicit worker grant authorization over the protected RPC channel. */
	authorizeWorkerGrant(
		info: WorkerAuthorizationChannelInfo,
		ctx?: Pick<ExtensionContext, "hasUI" | "ui">,
	): Promise<WorkerAuthorizationDecision>;
	/** Bind an approved parent takeover request to the current parent run. */
	beginParentTakeoverScope(scope: ParentTakeoverScope | undefined): void;
	/** Record that an allowed parent operation occurred inside the active takeover scope. */
	noteParentTakeoverExecution(): void;
	/** Clear the active parent takeover scope and report whether execution occurred. */
	finishParentTakeoverScope(): ParentTakeoverCompletion | undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Scan `<cwd>/skills/*\/SKILL.md` for `disable-model-invocation: true` and merge
 * with `DEFAULT_USER_ONLY_SKILLS`. Safe to call on missing/unreadable dirs.
 */
export function discoverUserOnlySkills(cwd?: string): Set<string> {
	const locked = new Set<string>(DEFAULT_USER_ONLY_SKILLS);
	if (!cwd) return locked;
	const skillsDir = path.join(cwd, "skills");
	if (!existsSync(skillsDir)) return locked;
	try {
		const entries = readdirSync(skillsDir, { withFileTypes: true });
		for (const entry of entries) {
			if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
			const skillName = entry.name.toLowerCase();
			const skillFile = path.join(skillsDir, entry.name, "SKILL.md");
			if (!existsSync(skillFile)) continue;
			try {
				const raw = readFileSync(skillFile, "utf8");
				const fm = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/);
				if (!fm) continue;
				if (/^disable-model-invocation\s*:\s*true\s*$/im.test(fm[1])) {
					locked.add(skillName);
				} else if (/^disable-model-invocation\s*:\s*false\s*$/im.test(fm[1])) {
					locked.delete(skillName);
				}
			} catch {
				// Ignore unreadable SKILL.md
			}
		}
	} catch {
		// Ignore unreadable skills/ directory
	}
	return locked;
}

/**
 * Parse an explicit leading slash command (`/<name>` or `/skill:<name>`).
 * Returns lowercased skill name or `null`.
 */
export function parseUserSkillSlashCommand(text: string): string | null {
	if (typeof text !== "string") return null;
	const trimmed = text.trim();
	const match = trimmed.match(/^\/(?:skill:)?([a-z0-9][a-z0-9-]*)(?=\s|$)/i);
	return match ? match[1].toLowerCase() : null;
}

function collectPathStrings(input: Record<string, unknown>): string[] {
	const paths: string[] = [];
	for (const key of ["path", "file_path", "dir", "directory", "cwd"]) {
		if (typeof input[key] === "string" && input[key].trim()) {
			paths.push(input[key]);
		}
	}
	if (Array.isArray(input.paths)) {
		for (const item of input.paths) {
			if (typeof item === "string" && item.trim()) paths.push(item);
		}
	}
	return paths;
}

function matchLockedSkillInPath(
	rawPath: string,
	userOnlySkills: ReadonlySet<string>,
	unlockedSkills: ReadonlySet<string>,
): string | null {
	const normalized = path.posix.normalize(rawPath.replace(/\\/g, "/"));
	const re = /(?:^|\/)skills\/([a-z0-9][a-z0-9-]*)(?:\/|$)/gi;
	let m: RegExpExecArray | null;
	while ((m = re.exec(normalized)) !== null) {
		const skill = m[1].toLowerCase();
		if (userOnlySkills.has(skill) && !unlockedSkills.has(skill)) {
			return skill;
		}
	}
	return null;
}

function matchLockedSkillGlob(
	globSegment: string,
	userOnlySkills: ReadonlySet<string>,
	unlockedSkills: ReadonlySet<string>,
): string | null {
	if (!/[*?[\]]/.test(globSegment)) return null;
	const escaped = globSegment
		.toLowerCase()
		.replace(/[.+^${}()|\\]/g, "\\$&")
		.replace(/\*/g, ".*")
		.replace(/\?/g, ".");
	let re: RegExp;
	try {
		re = new RegExp(`^${escaped}$`);
	} catch {
		return null;
	}
	for (const skill of userOnlySkills) {
		if (!unlockedSkills.has(skill) && re.test(skill)) {
			return skill;
		}
	}
	return null;
}

function targetsSkillsRoot(rawPath: string): boolean {
	const normalized = path.posix.normalize(rawPath.replace(/\\/g, "/")).replace(/\/+$/, "");
	return normalized === "skills" || normalized.endsWith("/skills");
}

function adaptiveSkillDiscoveryEnabled(): boolean {
	return process.env.PI_HARNESS_ADAPTIVE === "1";
}

function isBroadWildcardSegment(segment: string): boolean {
	return /^[*?]+$/u.test(segment);
}

function globTargetsSkillCatalog(lowerGlob: string): boolean {
	if (lowerGlob.includes("skill.md")) return true;
	if (/(?:^|\/|\*)skill\./.test(lowerGlob)) return true;
	return lowerGlob.split("/").some(
		(segment) =>
			segment === "skill" ||
			segment === "skills" ||
			/^skills?[*?]/.test(segment),
	);
}

function patternTargetsSkillCatalogFile(pathPattern: string): boolean {
	const lower = pathPattern.toLowerCase();
	if (lower.includes("skill.md")) return true;
	if (/(?:^|\/|\*)skill\./.test(lower)) return true;
	return lower.split("/").some((segment) => {
		if (segment === "skills" || segment === "skill") return false;
		return segment.startsWith("skill.") || segment.startsWith("skill*") || segment.startsWith("skill?");
	});
}

// Only provable name-only listing commands may scan skills/* broadly.
const ADAPTIVE_BROAD_LISTING_COMMANDS = new Set(["find", "fd", "ls"]);

const FIND_EXECUTION_FLAGS = new Set(["-exec", "-execdir", "-ok", "-okdir", "-delete"]);

function hasExecutableListingArgs(cmdName: string, tokens: readonly string[]): boolean {
	if (cmdName === "find") {
		return tokens.slice(1).some((tok) => FIND_EXECUTION_FLAGS.has(tok));
	}
	if (cmdName === "fd") {
		return tokens.slice(1).some(
			(tok) =>
				tok.startsWith("--exec") ||
				tok.startsWith("-x") ||
				tok.startsWith("-X") ||
				/^-[^-]*[xX]/u.test(tok),
		);
	}
	return false;
}

function isSkillsAncestorPath(rawPath: string, cwd?: string): boolean {
	const unixPath = rawPath.replace(/\\/g, "/");
	const normalized = path.posix.normalize(unixPath).replace(/\/+$/, "");
	if (normalized === "" || normalized === "." || normalized === "/") return true;
	if (/^\.\.(?:\/\.\.)*$/.test(normalized)) return true;
	if (cwd) {
		const normCwd = path.posix.normalize(cwd.replace(/\\/g, "/")).replace(/\/+$/, "");
		const resolved = path.posix.resolve(normCwd, unixPath).replace(/\/+$/, "");
		if (resolved === "" || resolved === "/") return true;
		if (resolved === normCwd || normCwd.startsWith(`${resolved}/`)) return true;
	}
	if (normalized.startsWith("../")) return true;
	return false;
}

function expandSimpleBraces(input: string, maxExpansions = 128): { values: string[]; truncated: boolean } {
	if (!input.includes("{") || !input.includes("}")) return { values: [input], truncated: false };
	let results: string[] = [input];
	let truncated = false;
	for (let iter = 0; iter < 8; iter += 1) {
		let expandedAny = false;
		const next: string[] = [];
		for (const item of results) {
			const m = item.match(/\{([^{}]*,[^{}]*)\}/);
			if (!m || m.index === undefined) {
				next.push(item);
				if (next.length > maxExpansions) {
					next.pop();
					truncated = true;
					break;
				}
				continue;
			}
			expandedAny = true;
			const prefix = item.slice(0, m.index);
			const suffix = item.slice(m.index + m[0].length);
			for (const opt of m[1].split(",")) {
				next.push(`${prefix}${opt}${suffix}`);
				if (next.length > maxExpansions) {
					next.pop();
					truncated = true;
					break;
				}
			}
			if (truncated) break;
		}
		results = next;
		if (truncated || !expandedAny) break;
		if (iter === 7 && results.some((item) => /\{([^{}]*,[^{}]*)\}/.test(item))) {
			truncated = true;
		}
	}
	return { values: results, truncated };
}

function stripShellTokenDelimiters(tok: string): string {
	let cleaned = tok.trim();
	cleaned = cleaned.replace(/^['"]+|['"]+$/g, "");
	cleaned = cleaned.replace(/^[A-Za-z_][A-Za-z0-9_]*=/, "");
	cleaned = cleaned.replace(/^['"]+|['"]+$/g, "");
	return cleaned;
}

function firstLockedSkill(
	userOnlySkills: ReadonlySet<string>,
	unlockedSkills: ReadonlySet<string>,
): string | null {
	for (const skill of userOnlySkills) {
		if (!unlockedSkills.has(skill)) return skill;
	}
	return null;
}

const LOCKED_SKILL_READERS = new Set([
	"grep",
	"rg",
	"ag",
	"ack",
	"find",
	"fd",
	"ls",
	"cat",
	"head",
	"tail",
]);

const READER_PATTERN_FLAGS = new Set(["-e", "-f", "--regexp", "--file"]);

const READER_VALUE_FLAGS: Readonly<Record<string, ReadonlySet<string>>> = {
	grep: new Set([
		"-e", "-f", "-m", "-A", "-B", "-C", "-d", "-D",
		"--regexp", "--file", "--max-count", "--after-context", "--before-context", "--context",
		"--directories", "--devices", "--include", "--exclude", "--exclude-dir", "--label",
		"--binary-files", "--color", "--colour",
	]),
	rg: new Set([
		"-e", "-f", "-m", "-A", "-B", "-C", "-g", "-t", "-T", "-j", "-E", "-r",
		"--regexp", "--file", "--max-count", "--after-context", "--before-context", "--context",
		"--glob", "--type", "--type-not", "--type-add", "--max-depth", "--threads", "--encoding",
		"--engine", "--pre", "--pre-glob", "--replace", "--color", "--colors", "--sort", "--sortr",
		"--path-separator", "--field-match-separator", "--context-separator", "--field-context-separator",
	]),
	ag: new Set([
		"-e", "-m", "-A", "-B", "-C", "-G", "-g",
		"--ignore", "--ignore-dir", "--depth", "--max-count", "--after", "--before", "--context",
		"--color", "--color-path", "--color-match", "--pager", "--workers",
	]),
	ack: new Set([
		"-e", "-m", "-A", "-B", "-C", "--match", "--max-count", "--after-context",
		"--before-context", "--context", "--type", "--type-set", "--ignore-dir", "--ignore-file",
		"--color", "--colour", "--pager",
	]),
	fd: new Set([
		"-e", "-E", "-t", "-T", "-d", "-x", "-X", "-S", "-j", "-c",
		"--extension", "--exclude", "--type", "--type-not", "--max-depth", "--maxdepth", "--exec",
		"--exec-batch", "--threads", "--color", "--search-path", "--base-directory", "--path-separator",
		"--ignore-file", "--changed-within", "--changed-before", "--size", "--owner",
	]),
	ls: new Set([
		"-I", "--ignore", "-w", "--width", "-T", "--tabsize", "--format", "--hide", "--color",
		"--quoting-style", "--time", "--block-size",
	]),
	cat: new Set(),
	head: new Set(["-n", "-c", "--lines", "--bytes"]),
	tail: new Set(["-n", "-c", "-s", "--lines", "--bytes", "--sleep-interval", "--pid"]),
};

function readerPathOperands(cmdName: string, tokens: readonly string[]): { paths: string[]; omitted: boolean } {
	const args = tokens.slice(1);
	if (cmdName === "find") {
		let index = 0;
		while (index < args.length) {
			const tok = args[index]!;
			if (tok === "-D") {
				index += 2;
				continue;
			}
			if (/^-(?:H|L|P|O[0-9]*)$/u.test(tok)) {
				index += 1;
				continue;
			}
			break;
		}
		const paths: string[] = [];
		for (; index < args.length; index += 1) {
			const tok = args[index]!;
			if (tok === "(" || tok === ")" || tok === "!" || tok === "," || tok.startsWith("-")) break;
			paths.push(tok);
		}
		return { paths, omitted: paths.length === 0 };
	}

	const valueFlags = READER_VALUE_FLAGS[cmdName] ?? new Set<string>();
	const positionals: string[] = [];
	let patternFromFlag = false;
	let afterDashDash = false;
	for (let index = 0; index < args.length; index += 1) {
		const tok = args[index]!;
		if (!afterDashDash && tok === "--") {
			afterDashDash = true;
			continue;
		}
		if (!afterDashDash && tok.startsWith("-") && tok !== "-") {
			const eq = tok.indexOf("=");
			const flag = eq === -1 ? tok : tok.slice(0, eq);
			if (!tok.startsWith("--") && /^-[A-Za-z]+$/u.test(tok) && tok.length > 2) {
				for (const ch of tok.slice(1)) {
					if (READER_PATTERN_FLAGS.has(`-${ch}`)) patternFromFlag = true;
				}
				const lastFlag = `-${tok[tok.length - 1]}`;
				if (valueFlags.has(lastFlag)) index += 1;
				continue;
			}
			if (READER_PATTERN_FLAGS.has(flag)) patternFromFlag = true;
			if (eq === -1 && valueFlags.has(flag)) index += 1;
			continue;
		}
		positionals.push(tok);
	}

	if (cmdName === "ls" || cmdName === "cat" || cmdName === "head" || cmdName === "tail") {
		return { paths: positionals, omitted: positionals.length === 0 };
	}
	if (patternFromFlag) {
		return { paths: positionals, omitted: positionals.length === 0 };
	}
	const paths = positionals.slice(1);
	return { paths, omitted: paths.length === 0 };
}

function readerSearchPatternTokenIndices(cmdName: string, tokens: readonly string[]): Set<number> {
	const indices = new Set<number>();
	if (cmdName !== "grep" && cmdName !== "rg" && cmdName !== "ag" && cmdName !== "ack") return indices;
	const args = tokens.slice(1);
	const valueFlags = READER_VALUE_FLAGS[cmdName] ?? new Set<string>();
	let afterDashDash = false;
	let patternFromFlag = false;
	const positionals: number[] = [];
	for (let i = 0; i < args.length; i += 1) {
		const tok = args[i]!;
		const tokenIndex = i + 1;
		if (!afterDashDash && tok === "--") {
			afterDashDash = true;
			continue;
		}
		if (!afterDashDash && tok.startsWith("-") && tok !== "-") {
			const eq = tok.indexOf("=");
			const flag = eq === -1 ? tok : tok.slice(0, eq);
			if (!tok.startsWith("--") && /^-[A-Za-z]+$/u.test(tok) && tok.length > 2) {
				for (const ch of tok.slice(1)) {
					if (ch === "e") {
						patternFromFlag = true;
						if (tok[tok.length - 1] === "e" && i + 1 < args.length) indices.add(i + 2);
					}
					if (ch === "f") patternFromFlag = true;
				}
				if (valueFlags.has(`-${tok[tok.length - 1]}`)) i += 1;
				continue;
			}
			if (flag === "-e" || flag === "--regexp") {
				patternFromFlag = true;
				if (eq !== -1) {
					indices.add(tokenIndex);
				} else if (i + 1 < args.length) {
					indices.add(i + 2);
					i += 1;
				}
				continue;
			}
			if (flag === "-f" || flag === "--file") {
				patternFromFlag = true;
				if (eq === -1) i += 1;
				continue;
			}
			if (eq === -1 && valueFlags.has(flag)) i += 1;
			continue;
		}
		positionals.push(tokenIndex);
	}
	if (!patternFromFlag && positionals.length > 0) indices.add(positionals[0]!);
	return indices;
}

function readerPathTargetsSkillsRoot(
	rawPath: string,
	cwdHint: string | null,
	_cwd?: string,
): boolean {
	const unixPath = rawPath.replace(/\\/g, "/");
	const effective = cwdHint && !unixPath.startsWith("/")
		? path.posix.normalize(path.posix.join(cwdHint, unixPath))
		: unixPath;
	// A reader aimed at the repository root (for example `find .` or `rg --files .`)
	// is an ordinary source/test inventory request, not access to a locked skill.
	// Only an explicit `skills` directory operand targets the skill catalog.
	return targetsSkillsRoot(effective);
}

function isPlausibleBashPathToken(token: string): boolean {
	if (!token) return false;
	if (/[()'"`;|&$=]/u.test(token)) return false;
	if (/\s/u.test(token)) return false;
	return true;
}

// ANSI-C/locale-quoted deferred payloads cannot be re-tokenized reliably without
// a shell decoder. Fail closed only when the raw segment references a locked
// skill path or catalog marker; unrelated deferred commands stay allowed.
function ambiguousQuotedDeferredSkillReference(
	segment: string,
	userOnlySkills: ReadonlySet<string>,
	unlockedSkills: ReadonlySet<string>,
): string | null {
	const referencesCatalog =
		/(?:^|[^a-z_-])skill\.md/i.test(segment) ||
		/(?:^|[^a-z_-])skills(?:[^a-z_-]|$)/i.test(segment);
	if (!referencesCatalog) return null;
	const lower = segment.toLowerCase();
	let matched: string | null = null;
	for (const skill of userOnlySkills) {
		if (unlockedSkills.has(skill) || !lower.includes(skill)) continue;
		if (!matched || skill.length > matched.length) matched = skill;
	}
	return matched ?? firstLockedSkill(userOnlySkills, unlockedSkills);
}

/**
 * Detect whether a tool call reads or searches a locked `disable-model-invocation: true` skill.
 */
export function detectLockedSkillAccess(
	toolName: string,
	input: unknown,
	userOnlySkills: ReadonlySet<string>,
	unlockedSkills: ReadonlySet<string>,
	cwd?: string,
	depth = 0,
): string | null {
	if (!isRecord(input)) return null;
	if (depth > 5) return firstLockedSkill(userOnlySkills, unlockedSkills);
	const adaptive = adaptiveSkillDiscoveryEnabled();
	const ambiguousShell = hasShellPipelineOrSubstitution(
		typeof input.command === "string" ? input.command : "",
	);

	if (toolName === "bash" || toolName === "powershell") {
		const cmd = typeof input.command === "string" ? input.command : "";
		if (!cmd) return null;
		const commandSegments = splitCommandSegments(cmd);
		const singleStaticListingCommand =
			depth === 0 &&
			commandSegments.length === 1 &&
			!ambiguousShell &&
			!hasAmbiguousListingSyntax(cmd);
		let cwdHint: string | null = null;
		for (const segment of commandSegments) {
			const tokens = tokenizeShellSegment(segment);
			if (tokens.length === 0) continue;
			const stripped = stripCommandWrappers(tokens);
			const cmdName = stripped.tokens[0] ? path.posix.basename(stripped.tokens[0].replace(/\\/g, "/")) : "";
			if (cmdName === "cd" && stripped.tokens[1]) {
				const target = stripped.tokens[1].replace(/\\/g, "/");
				cwdHint = cwdHint
					? path.posix.normalize(path.posix.join(cwdHint, target))
					: path.posix.normalize(target);
				continue;
			}

			const patternOffset = adaptive
				? (() => {
						const offset = tokens.length - stripped.tokens.length;
						if (offset < 0) return null;
						for (let i = 0; i < stripped.tokens.length; i += 1) {
							if (tokens[offset + i] !== stripped.tokens[i]) return null;
						}
						return offset;
					})()
				: null;
			const patternIndices = adaptive && patternOffset !== null
				? new Set([...readerSearchPatternTokenIndices(cmdName, stripped.tokens)].map((index) => index + patternOffset))
				: new Set<number>();
			for (let tokIndex = 0; tokIndex < tokens.length; tokIndex += 1) {
				if (patternIndices.has(tokIndex)) continue;
				const tok = tokens[tokIndex]!;
				const subTokens = tok.split(/[<>]+/);
				for (const subTok of subTokens) {
					const cleanTok = stripShellTokenDelimiters(subTok);
					if (!cleanTok) continue;
					const colonParts = [cleanTok];
					for (let idx = cleanTok.indexOf(":"); idx !== -1; idx = cleanTok.indexOf(":", idx + 1)) {
						const afterColon = cleanTok.slice(idx + 1);
						if (afterColon) colonParts.push(afterColon);
					}
					for (const part of colonParts) {
						if (!LOCKED_SKILL_READERS.has(cmdName) && !isPlausibleBashPathToken(part)) continue;
						const { values: expandedParts, truncated } = expandSimpleBraces(part);
						for (const expanded of expandedParts) {
							const candidate = cwdHint && !expanded.startsWith("/") && !expanded.startsWith("skills/") && expanded !== "skills"
								? path.posix.join(cwdHint, expanded.replace(/\\/g, "/"))
								: expanded;
							const hit = matchLockedSkillInPath(candidate, userOnlySkills, unlockedSkills);
							if (hit) return hit;

							const norm = path.posix.normalize(candidate.replace(/\\/g, "/"));
							const globMatch = norm.match(/(?:^|\/)skills\/([^/]+)(?:\/|$)/i);
							if (globMatch) {
								const globHit = matchLockedSkillGlob(globMatch[1], userOnlySkills, unlockedSkills);
								if (globHit) {
									const broadAdaptiveScan =
										adaptive &&
										singleStaticListingCommand &&
										isBroadWildcardSegment(globMatch[1]) &&
										ADAPTIVE_BROAD_LISTING_COMMANDS.has(cmdName) &&
										!patternTargetsSkillCatalogFile(norm) &&
										!stripped.wrapped &&
										!hasExecutableListingArgs(cmdName, stripped.tokens);
									if (!broadAdaptiveScan) return globHit;
								}
							}
						}
						if (truncated && (/skill/i.test(part) || (cwdHint !== null && /skill/i.test(cwdHint)))) {
							const lowerPart = part.toLowerCase();
							for (const skill of userOnlySkills) {
								if (!unlockedSkills.has(skill) && lowerPart.includes(skill)) {
									return skill;
								}
							}
							const fallbackLocked = firstLockedSkill(userOnlySkills, unlockedSkills);
							if (fallbackLocked) return fallbackLocked;
						}
					}
				}
			}

			if (LOCKED_SKILL_READERS.has(cmdName)) {
				const lockedSkill = firstLockedSkill(userOnlySkills, unlockedSkills);
				if (lockedSkill) {
					const { paths } = readerPathOperands(cmdName, stripped.tokens);
					// Omitted path operands mean stdin (for example `git log | head` or `ls`),
					// not access to a locked skill. Explicit locked paths were already checked
					// above, including shell redirections such as `cat <skills/arena/SKILL.md`.
					for (const operand of paths) {
						const { values: expandedPaths, truncated } = expandSimpleBraces(operand);
						for (const expanded of expandedPaths) {
							const clean = stripShellTokenDelimiters(expanded);
							if (!clean) continue;
							if (readerPathTargetsSkillsRoot(clean, cwdHint, cwd)) return lockedSkill;
						}
						if (truncated) return lockedSkill;
					}
				}
			}

			// Also check inner shell wrapper commands (-c), eval payloads, and
			// quoted trap/alias bodies that defer another shell command.
			const deferredInners = [
				extractShellWrapperInnerCommand(stripped.tokens),
				extractEvalInnerCommand(stripped.tokens),
				...extractTrapInnerCommands(stripped.tokens),
				...extractAliasInnerCommands(stripped.tokens),
			].filter((inner): inner is string => typeof inner === "string" && inner.length > 0);
			if (deferredInners.length > 0 && /\$['"]/.test(segment)) {
				const ambiguousHit = ambiguousQuotedDeferredSkillReference(
					segment,
					userOnlySkills,
					unlockedSkills,
				);
				if (ambiguousHit) return ambiguousHit;
			}
			for (const inner of deferredInners) {
				const innerHit = detectLockedSkillAccess(
					"bash",
					{ command: inner },
					userOnlySkills,
					unlockedSkills,
					cwd,
					depth + 1,
				);
				if (innerHit) return innerHit;
			}
		}
		return null;
	}

	const adaptiveNameListingTool = adaptive && (toolName === "find" || toolName === "glob");
	if (
		toolName === "read" ||
		toolName === "grep" ||
		toolName === "find" ||
		toolName === "ls" ||
		toolName === "glob" ||
		toolName === "edit" ||
		toolName === "write"
	) {
		const paths = collectPathStrings(input);
		for (const p of paths) {
			const hit = matchLockedSkillInPath(p, userOnlySkills, unlockedSkills);
			if (hit) return hit;
		}
		for (const filterKey of ["glob", "pattern"]) {
			if (adaptive && toolName === "grep" && filterKey === "pattern") continue;
			const rawVal = typeof input[filterKey] === "string" ? input[filterKey] : "";
			if (!rawVal) continue;
			const { values: expandedVals, truncated } = expandSimpleBraces(rawVal);
			for (const expanded of expandedVals) {
				const pathHit = matchLockedSkillInPath(expanded, userOnlySkills, unlockedSkills);
				if (pathHit) return pathHit;
			}
			if (truncated && /skill/i.test(rawVal)) {
				const lowerRaw = rawVal.toLowerCase();
				for (const skill of userOnlySkills) {
					if (!unlockedSkills.has(skill) && lowerRaw.includes(skill)) {
						return skill;
					}
				}
				const fallbackLocked = firstLockedSkill(userOnlySkills, unlockedSkills);
				if (fallbackLocked) return fallbackLocked;
			}
		}
		if (paths.some(targetsSkillsRoot)) {
			const scopeRaw = toolName === "find" || toolName === "glob" ? input.pattern : input.glob;
			const globVal = typeof scopeRaw === "string" ? scopeRaw.trim() : "";
			if (globVal) {
				const { values: expandedGlobs, truncated } = expandSimpleBraces(globVal);
				let allSafeConcrete = !truncated;
				for (const expanded of expandedGlobs) {
					const normalizedGlob = path.posix.normalize(expanded.replace(/\\/g, "/"));
					const firstSeg = normalizedGlob.split("/")[0]?.toLowerCase() ?? "";
					if (!firstSeg || /[*?[\]{}]/.test(firstSeg)) {
						allSafeConcrete = false;
						const globHit = firstSeg ? matchLockedSkillGlob(firstSeg, userOnlySkills, unlockedSkills) : null;
						if (globHit) return globHit;
						continue;
					}
					if (userOnlySkills.has(firstSeg) && !unlockedSkills.has(firstSeg)) {
						return firstSeg;
					}
				}
				if (allSafeConcrete) {
					return null;
				}
			}
			for (const filterKey of ["glob", "pattern"]) {
				const val = typeof input[filterKey] === "string" ? input[filterKey].toLowerCase() : "";
				if (!val) continue;
				for (const skill of userOnlySkills) {
					if (!unlockedSkills.has(skill) && val.includes(skill)) {
						return skill;
					}
				}
			}
			const fallbackLocked = firstLockedSkill(userOnlySkills, unlockedSkills);
			if (fallbackLocked) return fallbackLocked;
		}
		if (
			(toolName === "grep" || toolName === "find" || toolName === "glob") &&
			(paths.length === 0 || paths.some((p) => isSkillsAncestorPath(p, cwd)))
		) {
			const scopeRaw = toolName === "find" || toolName === "glob"
				? (typeof input.pattern === "string" ? input.pattern : typeof input.glob === "string" ? input.glob : "")
				: (typeof input.glob === "string" ? input.glob : "");
			const globVal = scopeRaw.trim();
			if (globVal) {
				const { values: expandedGlobs, truncated } = expandSimpleBraces(globVal);
				for (const expanded of expandedGlobs) {
					const normalizedGlob = path.posix.normalize(expanded.replace(/\\/g, "/"));
					const lowerGlob = normalizedGlob.toLowerCase();
					let allowBroadSkillsListing = false;

					const skillsSubMatch = normalizedGlob.match(/(?:^|\/)skills\/([^/]+)(?:\/|$)/i);
					if (skillsSubMatch) {
						const seg = skillsSubMatch[1].toLowerCase();
						if (!/[*?[\]{}]/.test(seg)) {
							if (userOnlySkills.has(seg) && !unlockedSkills.has(seg)) {
								return seg;
							}
							continue;
						}
						if (
							adaptiveNameListingTool &&
							isBroadWildcardSegment(seg) &&
							!patternTargetsSkillCatalogFile(normalizedGlob)
						) {
							allowBroadSkillsListing = true;
						} else {
							const globHit = matchLockedSkillGlob(seg, userOnlySkills, unlockedSkills);
							if (globHit) return globHit;
							const fallbackLocked = firstLockedSkill(userOnlySkills, unlockedSkills);
							if (fallbackLocked) return fallbackLocked;
						}
					}

					for (const seg of lowerGlob.split("/")) {
						if (userOnlySkills.has(seg) && !unlockedSkills.has(seg)) {
							return seg;
						}
					}

					if (allowBroadSkillsListing) continue;

					const targetsSkillMd = adaptiveNameListingTool
						? globTargetsSkillCatalog(lowerGlob)
						: lowerGlob.includes("skill.md") ||
							/(?:^|\/|\*)skill\./.test(lowerGlob) ||
							/(?:^|\/|\*)skills?(?:\*|\/|$)/.test(lowerGlob);
					if (targetsSkillMd) {
						for (const skill of userOnlySkills) {
							if (!unlockedSkills.has(skill) && lowerGlob.includes(skill)) {
								return skill;
							}
						}
						const fallbackLocked = firstLockedSkill(userOnlySkills, unlockedSkills);
						if (fallbackLocked) return fallbackLocked;
					}
				}
				if (truncated && /skill/i.test(globVal)) {
					const lowerGlob = globVal.toLowerCase();
					for (const skill of userOnlySkills) {
						if (!unlockedSkills.has(skill) && lowerGlob.includes(skill)) {
							return skill;
						}
					}
					const fallbackLocked = firstLockedSkill(userOnlySkills, unlockedSkills);
					if (fallbackLocked) return fallbackLocked;
				}
			}
		}
	}

	return null;
}

function hasShellPipelineOrSubstitution(command: string): boolean {
	let inSingle = false;
	let inDouble = false;
	let escaped = false;
	for (let i = 0; i < command.length; i += 1) {
		const ch = command[i];
		if (escaped) {
			escaped = false;
			continue;
		}
		if (inSingle) {
			if (ch === "'") inSingle = false;
			continue;
		}
		if (inDouble) {
			if (ch === "\\") {
				escaped = true;
				continue;
			}
			if (ch === '"') {
				inDouble = false;
				continue;
			}
			if (ch === "`" || ch === "$") return true;
			continue;
		}
		if (ch === "\\") {
			escaped = true;
			continue;
		}
		if (ch === "'") {
			inSingle = true;
			continue;
		}
		if (ch === '"') {
			inDouble = true;
			continue;
		}
		if (
			ch === "`" ||
			ch === "$" ||
			ch === "|" ||
			ch === ";" ||
			ch === "&" ||
			ch === "\n" ||
			ch === "\r" ||
			(ch === "<" && command[i + 1] === "(") ||
			(ch === ">" && command[i + 1] === "(")
		) {
			return true;
		}
	}
	return false;
}

// Broad opt-in listings must be provably static. Reject shell constructs that
// can rewrite arguments after tokenization (expansions, ANSI-C/locale quoting,
// brace expansion, line continuations) and unquoted globs that can expand into
// option-looking tokens such as `-exe?` -> `-exec`.
function hasAmbiguousListingSyntax(segment: string): boolean {
	let inSingle = false;
	let inDouble = false;
	let escaped = false;
	let hasToken = false;
	let tokenFirst = "";
	let tokenStartsWithGlob = false;
	let tokenHasUnquotedGlob = false;

	const append = (ch: string): void => {
		if (tokenFirst === "") tokenFirst = ch;
		hasToken = true;
	};
	const finishToken = (): boolean => {
		const risky = tokenHasUnquotedGlob && (tokenStartsWithGlob || tokenFirst === "-");
		hasToken = false;
		tokenFirst = "";
		tokenStartsWithGlob = false;
		tokenHasUnquotedGlob = false;
		return risky;
	};

	for (let i = 0; i < segment.length; i += 1) {
		const ch = segment[i]!;
		if (escaped) {
			if (ch === "\n") return true;
			append(ch);
			escaped = false;
			continue;
		}
		if (inSingle) {
			if (ch === "'") {
				inSingle = false;
				hasToken = true;
			} else {
				append(ch);
			}
			continue;
		}
		if (inDouble) {
			if (ch === "\\") {
				escaped = true;
				hasToken = true;
				continue;
			}
			if (ch === '"') {
				inDouble = false;
				hasToken = true;
				continue;
			}
			if (ch === "$" || ch === "`") return true;
			append(ch);
			continue;
		}
		if (ch === "\\") {
			escaped = true;
			hasToken = true;
			continue;
		}
		if (ch === "'") {
			inSingle = true;
			hasToken = true;
			continue;
		}
		if (ch === '"') {
			inDouble = true;
			hasToken = true;
			continue;
		}
		if (ch === "$" || ch === "`") return true;
		if (ch === "{" || ch === "}") return true;
		if (ch === "*" || ch === "?" || ch === "[") {
			tokenHasUnquotedGlob = true;
			if (tokenFirst === "") tokenStartsWithGlob = true;
			append(ch);
			continue;
		}
		if (/\s/u.test(ch)) {
			if (finishToken()) return true;
			continue;
		}
		append(ch);
	}
	if (escaped) return true;
	return hasToken ? finishToken() : false;
}

function splitCommandSegments(command: string): string[] {
	const segments: string[] = [];
	let current = "";
	let inSingle = false;
	let inDouble = false;
	let escaped = false;

	const pushCurrent = () => {
		const trimmed = current.trim();
		if (trimmed) segments.push(trimmed);
		current = "";
	};

	for (let i = 0; i < command.length; i += 1) {
		const ch = command[i];
		if (escaped) {
			current += ch;
			escaped = false;
			continue;
		}
		if (inSingle) {
			if (ch === "'") inSingle = false;
			current += ch;
			continue;
		}
		if (inDouble) {
			if (ch === "\\") {
				current += ch;
				escaped = true;
				continue;
			}
			if (ch === '"') inDouble = false;
			current += ch;
			continue;
		}
		if (ch === "\\") {
			current += ch;
			escaped = true;
			continue;
		}
		if (ch === "'") {
			inSingle = true;
			current += ch;
			continue;
		}
		if (ch === '"') {
			inDouble = true;
			current += ch;
			continue;
		}
		if (ch === "\n" || ch === ";") {
			pushCurrent();
			continue;
		}
		if (ch === "&") {
			if (command[i + 1] === "&") {
				pushCurrent();
				i += 1;
				continue;
			}
			const prev = i > 0 ? command[i - 1] : "";
			const next = command[i + 1] ?? "";
			if (prev !== ">" && prev !== "<" && next !== ">") {
				pushCurrent();
				continue;
			}
		}
		if (ch === "|" && command[i + 1] === "|") {
			pushCurrent();
			i += 1;
			continue;
		}
		if (ch === "|") {
			pushCurrent();
			continue;
		}
		current += ch;
	}
	pushCurrent();
	return segments;
}

function tokenizeShellSegment(segment: string): string[] {
	const tokens: string[] = [];
	let current = "";
	let hasToken = false;
	let inSingle = false;
	let inDouble = false;
	let escaped = false;

	const pushToken = () => {
		if (hasToken) {
			tokens.push(current);
			current = "";
			hasToken = false;
		}
	};

	for (let i = 0; i < segment.length; i += 1) {
		const ch = segment[i];
		if (escaped) {
			current += ch;
			hasToken = true;
			escaped = false;
			continue;
		}
		if (inSingle) {
			if (ch === "'") {
				inSingle = false;
			} else {
				current += ch;
			}
			hasToken = true;
			continue;
		}
		if (inDouble) {
			if (ch === "\\") {
				const next = segment[i + 1];
				if (next === '"' || next === "\\" || next === "$" || next === "`") {
					escaped = true;
				} else {
					current += ch;
				}
				hasToken = true;
				continue;
			}
			if (ch === '"') {
				inDouble = false;
				hasToken = true;
				continue;
			}
			current += ch;
			hasToken = true;
			continue;
		}
		if (ch === "\\") {
			escaped = true;
			hasToken = true;
			continue;
		}
		if (ch === "'") {
			inSingle = true;
			hasToken = true;
			continue;
		}
		if (ch === '"') {
			inDouble = true;
			hasToken = true;
			continue;
		}
		if (/\s/.test(ch)) {
			pushToken();
			continue;
		}
		current += ch;
		hasToken = true;
	}
	pushToken();

	// Strip outer subshell parentheses from first/last tokens
	while (tokens.length > 0 && tokens[0].startsWith("(")) {
		const stripped = tokens[0].slice(1);
		if (stripped) {
			tokens[0] = stripped;
		} else {
			tokens.shift();
		}
	}
	while (tokens.length > 0 && tokens[tokens.length - 1].endsWith(")")) {
		const last = tokens[tokens.length - 1];
		const openCount = (last.match(/\(/g) ?? []).length;
		const closeCount = (last.match(/\)/g) ?? []).length;
		if (closeCount <= openCount) break;
		const stripped = last.slice(0, -1);
		if (stripped) {
			tokens[tokens.length - 1] = stripped;
		} else {
			tokens.pop();
		}
	}

	return tokens;
}

const SOCKET_OR_RUNTIME_TARGET_RE = /(?:docker\.sock\b|(?:^|[\s"'=])\/(?:var\/)?run(?:\/|$|\s)|(?:^|[\s"'=])\/dev(?:\/|$|\s))/;
const SYSTEM_TOP_DIRS_RE = /^\/(?:etc|usr|var|bin|sbin|lib|lib64|boot|sys|proc|dev)\/?$/;

function isWorldWritableChmodMode(tok: string): boolean {
	if (tok === "--reference" || tok.startsWith("--reference=")) return true;
	if (/^0*[0-7]{3,4}$/.test(tok)) {
		return /[2367]$/.test(tok);
	}
	// Symbolic modes, e.g. a+rwX, o+wX, +rw, =rwx, u=rwx,go+w
	const clauses = tok.split(",");
	for (const clause of clauses) {
		const m = clause.match(/^([ugoa]*)([+=])([rwxXst]+)$/);
		if (!m) {
			// Could be removal like o-w; still keep checking other clauses
			if (/^[ugoa]*-[rwxXst]+$/.test(clause)) {
				continue;
			}
			return false;
		}
		const who = m[1];
		const perms = m[3];
		if ((who === "" || who.includes("a") || who.includes("o")) && perms.includes("w")) {
			return true;
		}
	}
	return false;
}

/** Parse the directory operand of `cd`/`pushd`, honoring `--` and options. */
function shellCdTarget(tokens: readonly string[]): string | undefined {
	for (let i = 1; i < tokens.length; i += 1) {
		const tok = tokens[i]!;
		if (tok === "--") return tokens[i + 1];
		if (tok === "-") return undefined;
		if (tok.startsWith("-") && /^-[A-Za-z]+$/u.test(tok)) continue;
		return tok;
	}
	return undefined;
}

/**
 * Detect hard-blocked host-integrity invariants:
 * - World-writable socket/device `chmod` (666, 777, o+w, a+rw, etc. on docker.sock, /var/run/*, /run/*, /dev/*)
 * - Destructive root/host wipes (`rm -rf /`, `rm -rf /*`, `rm -rf /etc`, `mkfs /dev/...`, `dd ... of=/dev/sd*`)
 */
export function detectHostIntegrityViolation(command: string, depth = 0): HostIntegrityViolation | null {
	if (!command || typeof command !== "string" || depth > 5) return null;

	let cwdHint: string | null = null;

	for (const segment of splitCommandSegments(command)) {
		const tokens = tokenizeShellSegment(segment);
		if (tokens.length === 0) continue;

		const { tokens: stripped } = stripCommandWrappers(tokens);
		const cmdName = stripped[0] ? path.posix.basename(stripped[0].replace(/\\/g, "/")) : "";

		if (cmdName === "cd" || cmdName === "pushd") {
			const target = shellCdTarget(stripped);
			if (target) {
				const dir = target.replace(/\\/g, "/");
				cwdHint = cwdHint
					? path.posix.resolve(cwdHint, dir)
					: path.posix.normalize(dir);
			}
			continue;
		}

		// Recursively inspect inner shell wrapper commands (`sh -c "..."`, `bash -lc "..."`)
		const inner = extractShellWrapperInnerCommand(stripped);
		if (inner) {
			const innerViolation = detectHostIntegrityViolation(inner, depth + 1);
			if (innerViolation) return innerViolation;
		}

		if (cmdName === "chmod") {
			let hasWorldWrite = false;
			const targets: string[] = [];
			let seenMode = false;
			for (let i = 1; i < stripped.length; i += 1) {
				const tok = stripped[i];
				if (tok === "--reference") {
					hasWorldWrite = true;
					i += 1;
					continue;
				}
				if (tok.startsWith("--reference=")) {
					hasWorldWrite = true;
					continue;
				}
				if (!seenMode && (tok.startsWith("--") || /^-[RfvcHLP]+$/.test(tok))) {
					continue;
				}
				if (!seenMode && isWorldWritableChmodMode(tok)) {
					hasWorldWrite = true;
					seenMode = true;
					continue;
				}
				if (!seenMode && (/^[ugoa]*[+-=][rwxXst,]+$/.test(tok) || /^[0-7]+$/.test(tok))) {
					seenMode = true;
					continue;
				}
				targets.push(tok);
			}

			if (hasWorldWrite) {
				const targetMatch =
					SOCKET_OR_RUNTIME_TARGET_RE.test(segment) ||
					targets.some((t) => {
						const norm = cwdHint
							? path.posix.resolve(cwdHint, t.replace(/\\/g, "/"))
							: path.posix.normalize(t.replace(/\\/g, "/"));
						return SOCKET_OR_RUNTIME_TARGET_RE.test(norm);
					});
				if (targetMatch) {
					return {
						kind: "socket-chmod",
						reason:
							"Blocked host-integrity violation: making sockets or runtime devices world-writable is not allowed. Use group membership such as 'sg docker -c ...' instead of making sockets world-writable.",
					};
				}
			}
		}

		if (cmdName === "rm") {
			let hasRecursive = false;
			let hasForce = false;
			let hasNoPreserveRoot = false;
			const targets: string[] = [];
			for (let i = 1; i < stripped.length; i += 1) {
				const tok = stripped[i];
				if (tok === "--recursive") hasRecursive = true;
				else if (tok === "--force") hasForce = true;
				else if (tok === "--no-preserve-root") hasNoPreserveRoot = true;
				else if (/^-[a-zA-Z]+$/.test(tok)) {
					if (tok.includes("r") || tok.includes("R")) hasRecursive = true;
					if (tok.includes("f")) hasForce = true;
				} else if (!tok.startsWith("-")) {
					targets.push(tok);
				}
			}
			if (hasNoPreserveRoot || (hasRecursive && hasForce)) {
				for (const target of targets) {
					const raw = target.replace(/\\/g, "/");
					const norm = cwdHint
						? path.posix.resolve(cwdHint, raw)
						: raw.startsWith("/") || raw.includes("/")
							? path.posix.normalize(raw)
							: raw;
					if (norm === "/" || norm === "/*" || SYSTEM_TOP_DIRS_RE.test(norm)) {
						return {
							kind: "destructive-root",
							reason:
								"Blocked host-integrity violation: destructive host/root filesystem operation is not allowed. Scope deletions to a specific project or temporary directory.",
						};
					}
				}
			}
		}

		if (/^mkfs(?:\.[a-z0-9]+)?$/.test(cmdName) && stripped.some((t) => path.posix.normalize(t.replace(/\\/g, "/")).startsWith("/dev/"))) {
			return {
				kind: "destructive-root",
				reason:
					"Blocked host-integrity violation: formatting block devices is not allowed.",
			};
		}

		if (cmdName === "dd" && /\bof=\/dev\/(?:sd|nvme|vd|hd|xvd)[a-z0-9]*/.test(segment)) {
			return {
				kind: "destructive-root",
				reason:
					"Blocked host-integrity violation: raw block device writes are not allowed.",
			};
		}
	}

	return null;
}

const SUDO_ARG_FLAGS = new Set(["-u", "-g", "-h", "-p", "-C", "-D", "-R", "-T", "-U", "-r", "-t"]);
const ENV_ARG_FLAGS = new Set(["-u", "-C", "--unset", "--chdir"]);
const SHELL_WRAPPERS = new Set(["sh", "bash", "zsh", "dash", "ksh", "ash"]);

function extractShellWrapperInnerCommand(tokens: string[]): string | null {
	if (tokens.length < 3) return null;
	const cmd = path.posix.basename(tokens[0].replace(/\\/g, "/"));
	if (!SHELL_WRAPPERS.has(cmd)) return null;
	for (let i = 1; i < tokens.length - 1; i += 1) {
		const tok = tokens[i];
		if (tok === "--") break;
		if (tok === "-c" || /^-[a-zA-Z]*c$/.test(tok)) {
			return tokens[i + 1] ?? null;
		}
		if (!tok.startsWith("-")) break;
	}
	return null;
}

function extractEvalInnerCommand(tokens: string[]): string | null {
	if (tokens.length < 2) return null;
	const cmd = path.posix.basename(tokens[0].replace(/\\/g, "/"));
	if (cmd !== "eval") return null;
	const payload = tokens.slice(1).join(" ").trim();
	return payload || null;
}

function extractTrapInnerCommands(tokens: string[]): string[] {
	if (tokens.length < 2) return [];
	const cmd = path.posix.basename(tokens[0].replace(/\\/g, "/"));
	if (cmd !== "trap") return [];
	let i = 1;
	while (i < tokens.length) {
		const tok = tokens[i]!;
		if (tok === "--") {
			i += 1;
			break;
		}
		if (tok === "-p" || tok === "-l" || /^-[pl]+$/.test(tok)) {
			i += 1;
			continue;
		}
		break;
	}
	return i < tokens.length ? [tokens[i]!] : [];
}

function extractAliasInnerCommands(tokens: string[]): string[] {
	if (tokens.length < 2) return [];
	const cmd = path.posix.basename(tokens[0].replace(/\\/g, "/"));
	if (cmd !== "alias") return [];
	const payloads: string[] = [];
	for (let i = 1; i < tokens.length; i += 1) {
		const tok = tokens[i]!;
		if (tok === "--" || tok.startsWith("-")) continue;
		const eq = tok.indexOf("=");
		if (eq > 0) {
			const value = tok.slice(eq + 1);
			if (value) payloads.push(value);
		}
	}
	return payloads;
}

function stripCommandWrappers(rawTokens: string[]): {
	tokens: string[];
	hasSudo: boolean;
	env: Readonly<Record<string, string>>;
	wrapped: boolean;
} {
	const tokens = [...rawTokens];
	const env: Record<string, string> = {};
	const recordEnv = (tok: string): void => {
		const eq = tok.indexOf("=");
		if (eq > 0) env[tok.slice(0, eq)] = tok.slice(eq + 1);
	};
	let i = 0;
	let hasSudo = false;

	while (i < tokens.length) {
		const tok = tokens[i];
		if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) {
			recordEnv(tok);
			i += 1;
			continue;
		}
		const base = path.posix.basename(tok.replace(/\\/g, "/"));
		if (base === "sudo") {
			hasSudo = true;
			i += 1;
			while (i < tokens.length && tokens[i].startsWith("-")) {
				const flag = tokens[i];
				i += 1;
				if (flag === "--") break;
				if (SUDO_ARG_FLAGS.has(flag) && i < tokens.length) {
					i += 1;
				}
			}
			continue;
		}
		if (base === "env") {
			i += 1;
			while (i < tokens.length) {
				const arg = tokens[i];
				if (arg === "--") {
					i += 1;
					break;
				}
				if (arg === "-S" || arg === "--split-string") {
					if (i + 1 < tokens.length) {
						const splitTokens = tokenizeShellSegment(tokens[i + 1]);
						tokens.splice(i, 2, ...splitTokens);
						continue;
					}
					i += 1;
					continue;
				}
				if (arg.startsWith("--split-string=")) {
					const splitTokens = tokenizeShellSegment(arg.slice("--split-string=".length));
					tokens.splice(i, 1, ...splitTokens);
					continue;
				}
				if (arg.startsWith("-S") && arg.length > 2) {
					const splitTokens = tokenizeShellSegment(arg.slice(2));
					tokens.splice(i, 1, ...splitTokens);
					continue;
				}
				if (ENV_ARG_FLAGS.has(arg)) {
					i += 2;
					continue;
				}
				if (arg.startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(arg)) {
					if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(arg)) recordEnv(arg);
					i += 1;
					continue;
				}
				break;
			}
			continue;
		}
		if (base === "builtin") {
			i += 1;
			while (i < tokens.length && tokens[i].startsWith("-")) {
				const flag = tokens[i];
				i += 1;
				if (flag === "--") break;
			}
			continue;
		}
		if (base === "command") {
			i += 1;
			while (i < tokens.length && (tokens[i] === "-p" || tokens[i] === "-v" || tokens[i] === "-V" || tokens[i] === "--")) {
				const flag = tokens[i];
				i += 1;
				if (flag === "--") break;
			}
			continue;
		}
		if (base === "nohup") {
			i += 1;
			continue;
		}
		if (base === "rtk") {
			i += 1;
			while (i < tokens.length && tokens[i].startsWith("-")) {
				const flag = tokens[i];
				i += 1;
				if (flag === "--") break;
			}
			continue;
		}
		if (base === "exec") {
			i += 1;
			while (i < tokens.length && tokens[i].startsWith("-")) {
				const flag = tokens[i];
				i += 1;
				if (flag === "--") break;
				if (flag === "-a" && i < tokens.length) i += 1;
			}
			continue;
		}
		break;
	}

	const rest = tokens.slice(i);
	if (rest.length > 0) {
		rest[0] = path.posix.basename(rest[0].replace(/\\/g, "/"));
	}
	return { tokens: rest, hasSudo, env, wrapped: i > 0 };
}

function extractGitSubcommand(tokens: string[]): string | null {
	if (tokens[0] !== "git") return null;
	let i = 1;
	while (i < tokens.length) {
		const tok = tokens[i];
		if (
			tok === "-C" ||
			tok === "-c" ||
			tok === "--git-dir" ||
			tok === "--work-tree" ||
			tok === "--namespace" ||
			tok === "--config-env"
		) {
			i += 2;
			continue;
		}
		if (tok.startsWith("-")) {
			i += 1;
			continue;
		}
		return tok;
	}
	return null;
}

const GH_READ_ONLY_SUBCOMMANDS: Readonly<Record<string, ReadonlySet<string>>> = {
	auth: new Set(["status"]),
	pr: new Set(["view", "list", "checks", "diff", "status"]),
	run: new Set(["list", "view"]),
	issue: new Set(["list", "view"]),
	release: new Set(["list", "view"]),
	repo: new Set(["view", "list"]),
	workflow: new Set(["list", "view"]),
	secret: new Set(["list"]),
	variable: new Set(["list"]),
	cache: new Set(["list"]),
	label: new Set(["list"]),
	gist: new Set(["list", "view"]),
	search: new Set(["repos", "issues", "prs", "commits", "code", "users", "wikis"]),
};

function ghPositionals(tokens: readonly string[], start: number): string[] {
	const positionals: string[] = [];
	for (let index = start; index < tokens.length; index += 1) {
		const tok = tokens[index]!;
		if (tok === "--") {
			for (const rest of tokens.slice(index + 1)) positionals.push(rest);
			break;
		}
		if (
			tok === "-R" ||
			tok === "--repo" ||
			tok === "--hostname"
		) {
			index += 1;
			continue;
		}
		if (tok.startsWith("--repo=") || tok.startsWith("--hostname=") || (/^-R./u.test(tok))) continue;
		if (tok.startsWith("-")) continue;
		positionals.push(tok);
	}
	return positionals;
}

function isGhWrite(tokens: string[]): boolean {
	if (tokens[0] !== "gh" || tokens.length < 2) return false;
	const positionals = ghPositionals(tokens, 1);
	const sub = positionals[0];
	if (!sub) return false;

	if (sub === "api") {
		const apiIndex = tokens.indexOf("api", 1);
		let explicitMethod: string | null = null;
		let hasMutatingFieldOrInput = false;
		for (let j = apiIndex + 1; j < tokens.length; j += 1) {
			const tok = tokens[j]!;
			const inlineMethod = tok.match(/^(?:-X|--method=)([A-Za-z]+)$/u);
			if (inlineMethod) {
				explicitMethod = inlineMethod[1]!.toUpperCase();
				continue;
			}
			if ((tok === "-X" || tok === "--method") && j + 1 < tokens.length) {
				explicitMethod = tokens[j + 1]!.toUpperCase();
				j += 1;
				continue;
			}
			if (
				tok === "-f" ||
				tok === "-F" ||
				tok === "--raw-field" ||
				tok === "--field" ||
				tok === "--input" ||
				tok.startsWith("--raw-field=") ||
				tok.startsWith("--field=") ||
				tok.startsWith("--input=") ||
				(/^-f.+/u.test(tok)) ||
				(/^-F.+/u.test(tok))
			) {
				hasMutatingFieldOrInput = true;
			}
		}
		if (explicitMethod) {
			return /^(?:POST|PUT|PATCH|DELETE)$/u.test(explicitMethod);
		}
		return hasMutatingFieldOrInput;
	}

	if (sub === "status") return false;
	const readOnly = GH_READ_ONLY_SUBCOMMANDS[sub];
	if (!readOnly) return true;
	const verb = positionals[1];
	if (!verb) return true;
	return !readOnly.has(verb);
}

const DEPLOY_ARG_FLAGS = new Set([
	"-n",
	"--namespace",
	"--context",
	"--kubeconfig",
	"-chdir",
	"--chdir",
	"-C",
	"-s",
	"--stage",
	"--app",
	"-a",
	"-f",
	"--filename",
	"--profile",
	"--region",
	"-c",
	"--config",
	"--var",
	"--var-file",
]);

function firstSubcommandToken(tokens: string[]): string {
	for (let i = 1; i < tokens.length; i += 1) {
		const tok = tokens[i];
		if (tok === "--") break;
		if (DEPLOY_ARG_FLAGS.has(tok)) {
			i += 1;
			continue;
		}
		if (tok.startsWith("-")) continue;
		return tok;
	}
	return "";
}

function isEnvDeploy(tokens: string[]): boolean {
	if (tokens.length === 0) return false;
	const cmd = tokens[0];
	const sub = firstSubcommandToken(tokens);

	if ((cmd === "terraform" || cmd === "tofu") && (sub === "apply" || sub === "destroy")) return true;
	if (cmd === "cdk" && (sub === "deploy" || sub === "destroy")) return true;
	if ((cmd === "serverless" || cmd === "sls" || cmd === "sam") && sub === "deploy") return true;
	if (cmd === "kubectl" && (sub === "apply" || sub === "delete")) return true;
	if (cmd === "helm" && (sub === "install" || sub === "upgrade" || sub === "uninstall")) return true;

	const scriptCandidate = SHELL_WRAPPERS.has(cmd) ? sub : cmd;
	if (scriptCandidate) {
		const base = path.posix.basename(scriptCandidate.replace(/\\/g, "/"));
		if (/^deploy[\w.-]*\.sh$/.test(base)) return true;
	}

	return false;
}

/**
 * Detect privileged external capabilities required by a shell command.
 * Read-only git/gh/terraform/kubectl/helm commands return `[]`.
 */
export function detectRequiredCapabilities(command: string, depth = 0): Capability[] {
	if (!command || typeof command !== "string" || depth > 5) return [];
	const found = new Set<Capability>();

	for (const segment of splitCommandSegments(command)) {
		const rawTokens = tokenizeShellSegment(segment);
		if (rawTokens.length === 0) continue;
		const { tokens, hasSudo } = stripCommandWrappers(rawTokens);
		if (hasSudo) found.add("system:sudo");
		if (extractGitSubcommand(tokens) === "push") found.add("git:push");
		if (isGhWrite(tokens)) found.add("gh:write");
		if (isEnvDeploy(tokens)) found.add("env:deploy");

		const inner = extractShellWrapperInnerCommand(tokens);
		if (inner) {
			for (const cap of detectRequiredCapabilities(inner, depth + 1)) {
				found.add(cap);
			}
		}
	}

	return [...found];
}

const CAPABILITY_COMMAND_PREVIEW_MAX_CHARS = 180;

export function buildCapabilityPromptTitle(capability: Capability, command: string): string {
	const normalized = redactSecrets(command).replace(/\s+/g, " ").trim();
	const preview =
		normalized.length > CAPABILITY_COMMAND_PREVIEW_MAX_CHARS
			? `${normalized.slice(0, CAPABILITY_COMMAND_PREVIEW_MAX_CHARS - 1)}…`
			: normalized;
	const lines = [
		`Authorize capability "${capability}"?`,
		`Command: ${preview}`,
	];
	if (capability === "env:deploy") {
		lines.push(
			"Pre-flight readiness checklist (verify read-only): (1) executable mode/shebang, (2) required env vars/creds/state,",
			"(3) outbound proxy/network config, (4) immutable artifact digest vs :latest.",
		);
	}
	return lines.join("\n");
}

function policyId(prefix: string, value: unknown): string {
	if (isCanonicalExactId(value)) return value;
	const text = typeof value === "string" ? value : String(value);
	return `${prefix}:${createHash("sha256").update(text).digest("hex")}`;
}

function capabilityIntegration(capability: Capability): string {
	if (capability === "git:push") return "git";
	if (capability === "gh:write") return "gh";
	return "local";
}


interface RepoScope {
	repoId: string;
	repoContext?: RepoPolicyContext;
}

interface ShellCapabilityTarget {
	capability: Capability;
	repo: RepoScope;
}

interface ShellCommandAnalysis {
	targets: ShellCapabilityTarget[];
	repos: RepoScope[];
}

interface GitSelectionParse {
	cwd: string;
	gitDir?: string;
	workTree?: string;
	subcommand: string | null;
}

function expandShellPathToken(value: string, baseCwd: string = process.cwd()): string {
	let token = value.trim();
	const home = homedir();
	if (token === "~") token = home;
	else if (token.startsWith("~/")) token = path.join(home, token.slice(2));
	else if (token === "$HOME" || token === "${HOME}") token = home;
	else if (token.startsWith("$HOME/")) token = path.join(home, token.slice(6));
	else if (token.startsWith("${HOME}/")) token = path.join(home, token.slice(8));
	return resolveUserPath(token, baseCwd);
}

function resolveShellPathToken(value: string, cwd: string): string {
	let token = value.trim();
	const home = homedir();
	if (token === "~") token = home;
	else if (token.startsWith("~/")) token = path.join(home, token.slice(2));
	else if (token === "$HOME" || token === "${HOME}") token = home;
	else if (token.startsWith("$HOME/")) token = path.join(home, token.slice(6));
	else if (token.startsWith("${HOME}/")) token = path.join(home, token.slice(8));
	return resolveUserPath(token, cwd);
}

function parseGitSelection(tokens: string[], baseCwd: string): GitSelectionParse {
	let cwd = baseCwd;
	let gitDir: string | undefined;
	let workTree: string | undefined;
	let i = 1;
	while (i < tokens.length) {
		const tok = tokens[i]!;
		if (tok === "--") {
			i += 1;
			break;
		}
		if (tok === "-C") {
			const target = tokens[i + 1];
			if (target === undefined) return { cwd, gitDir, workTree, subcommand: null };
			cwd = resolveShellPathToken(target, cwd);
			i += 2;
			continue;
		}
		if (tok.startsWith("-C") && tok.length > 2) {
			cwd = resolveShellPathToken(tok.slice(2), cwd);
			i += 1;
			continue;
		}
		if (tok === "--git-dir" || tok === "--work-tree") {
			const value = tokens[i + 1];
			if (value !== undefined) {
				if (tok === "--git-dir") gitDir = resolveShellPathToken(value, cwd);
				else workTree = resolveShellPathToken(value, cwd);
			}
			i += 2;
			continue;
		}
		if (tok.startsWith("--git-dir=")) {
			gitDir = resolveShellPathToken(tok.slice("--git-dir=".length), cwd);
			i += 1;
			continue;
		}
		if (tok.startsWith("--work-tree=")) {
			workTree = resolveShellPathToken(tok.slice("--work-tree=".length), cwd);
			i += 1;
			continue;
		}
		if (tok === "-c" || tok === "--config-env" || tok === "--namespace") {
			i += 2;
			continue;
		}
		if (tok.startsWith("-")) {
			i += 1;
			continue;
		}
		return { cwd, gitDir, workTree, subcommand: tok };
	}
	return { cwd, gitDir, workTree, subcommand: null };
}

function extractGhRepository(tokens: string[]): string | null {
	for (let i = 1; i < tokens.length; i += 1) {
		const tok = tokens[i]!;
		if (tok === "--") break;
		if (tok === "-R" || tok === "--repo") {
			const value = tokens[i + 1];
			return value && !value.startsWith("-") ? value : null;
		}
		if (tok.startsWith("--repo=")) return tok.slice("--repo=".length) || null;
		if (tok.startsWith("-R") && tok.length > 2) return tok.slice(2);
	}
	return null;
}

function remoteRepoScope(value: string): RepoScope {
	const safe = value.replace(/[^A-Za-z0-9._:/-]/gu, "_");
	const id = isCanonicalExactId(`repo:gh:${safe}`) ? `repo:gh:${safe}` : policyId("repo", `gh:${value}`);
	return { repoId: id };
}

function analyzeShellCommand(
	command: string,
	baseCwd: string,
	resolveRepo: (cwd: string, selection?: { gitDir?: string; workTree?: string }) => RepoScope,
	depth = 0,
): ShellCommandAnalysis {
	let cwd = baseCwd;
	const targets: ShellCapabilityTarget[] = [];
	const repos: RepoScope[] = [];
	const carriedEnv: Record<string, string> = {};
	const addRepo = (repo: RepoScope): void => {
		if (!repos.some((candidate) => candidate.repoId === repo.repoId)) repos.push(repo);
	};
	const addTarget = (capability: Capability, repo: RepoScope): void => {
		addRepo(repo);
		if (!targets.some((candidate) => candidate.capability === capability && candidate.repo.repoId === repo.repoId)) {
			targets.push({ capability, repo });
		}
	};
	for (const segment of splitCommandSegments(command)) {
		const rawTokens = tokenizeShellSegment(segment);
		if (rawTokens.length === 0) continue;
		const { tokens, hasSudo, env } = stripCommandWrappers(rawTokens);
		if (tokens.length === 0) continue;
		const cmdName = path.posix.basename((tokens[0] ?? "").replace(/\\/g, "/"));
		const commandEnv = { ...carriedEnv, ...env };
		if (cmdName === "export" || cmdName === "declare" || cmdName === "typeset") {
			for (const token of tokens.slice(1)) {
				if (token.startsWith("-")) continue;
				const eq = token.indexOf("=");
				if (eq <= 0) continue;
				let name = token.slice(0, eq);
				const append = name.endsWith("+");
				if (append) name = name.slice(0, -1);
				if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) continue;
				const value = token.slice(eq + 1);
				carriedEnv[name] = append && carriedEnv[name] !== undefined ? `${carriedEnv[name]}${value}` : value;
			}
		} else if (cmdName === "unset") {
			for (const token of tokens.slice(1)) {
				if (!token.startsWith("-")) delete carriedEnv[token];
			}
		}
		if (cmdName === "cd" || cmdName === "pushd") {
			const target = shellCdTarget(tokens);
			if (target) cwd = resolveShellPathToken(target, cwd);
			continue;
		}
		let segmentRepo: RepoScope;
		let gitSubcommand: string | null = null;
		if (cmdName === "git") {
			const parsed = parseGitSelection(tokens, cwd);
			const envGitDir = commandEnv.GIT_DIR ? resolveShellPathToken(commandEnv.GIT_DIR, cwd) : undefined;
			const envWorkTree = commandEnv.GIT_WORK_TREE ? resolveShellPathToken(commandEnv.GIT_WORK_TREE, cwd) : undefined;
			const gitDir = parsed.gitDir ?? envGitDir;
			const workTree = parsed.workTree ?? envWorkTree;
			const selection = {
				...(gitDir ? { gitDir } : {}),
				...(workTree ? { workTree } : {}),
			};
			segmentRepo = resolveRepo(parsed.cwd, Object.keys(selection).length > 0 ? selection : undefined);
			gitSubcommand = parsed.subcommand;
		} else if (cmdName === "gh") {
			const envRepo = commandEnv.GH_REPO?.trim();
			const remote = extractGhRepository(tokens) ?? (envRepo ? envRepo : null);
			segmentRepo = remote ? remoteRepoScope(remote) : resolveRepo(cwd);
		} else {
			segmentRepo = resolveRepo(cwd);
		}
		addRepo(segmentRepo);
		if (hasSudo) addTarget("system:sudo", segmentRepo);
		if (gitSubcommand === "push") addTarget("git:push", segmentRepo);
		if (isGhWrite(tokens)) addTarget("gh:write", segmentRepo);
		if (isEnvDeploy(tokens)) addTarget("env:deploy", segmentRepo);
		const inner = extractShellWrapperInnerCommand(tokens);
		if (inner && depth < 5) {
			const nested = analyzeShellCommand(inner, cwd, resolveRepo, depth + 1);
			for (const target of nested.targets) addTarget(target.capability, target.repo);
			for (const repo of nested.repos) addRepo(repo);
		}
	}
	return { targets, repos };
}

function policyTokenPathCandidates(token: string): string[] {
	const candidates: string[] = [];
	const add = (value: string): void => {
		const trimmed = value.trim();
		if (trimmed) candidates.push(trimmed);
	};
	for (const piece of token.split(/[<>]+/u)) add(piece);
	const equals = token.indexOf("=");
	if (equals > 0 && equals < token.length - 1) add(token.slice(equals + 1));
	return candidates;
}

function shellGlobMatches(pattern: string, value: string, caseInsensitive = false): boolean {
	let source = "";
	for (let index = 0; index < pattern.length; index += 1) {
		const ch = pattern[index]!;
		if (ch === "*") {
			source += ".*";
			continue;
		}
		if (ch === "?") {
			source += ".";
			continue;
		}
		if (ch === "[") {
			const end = pattern.indexOf("]", index + 1);
			if (end === -1) {
				source += "\\[";
				continue;
			}
			let content = pattern.slice(index + 1, end);
			if (content.startsWith("!") || content.startsWith("^")) content = `^${content.slice(1)}`;
			source += `[${content}]`;
			index = end;
			continue;
		}
		source += ch.replace(/[.+^${}()|\\]/g, "\\$&");
	}
	try {
		return new RegExp(`^${source}$`, caseInsensitive ? "iu" : "u").test(value);
	} catch {
		return false;
	}
}

function pathIsEqualOrAncestor(candidate: string, target: string): boolean {
	const resolvedCandidate = path.resolve(candidate);
	const resolvedTarget = path.resolve(target);
	if (resolvedCandidate === resolvedTarget) return true;
	const prefix = resolvedCandidate.endsWith(path.sep) ? resolvedCandidate : `${resolvedCandidate}${path.sep}`;
	return resolvedTarget.startsWith(prefix);
}

function rmPolicyMutationTarget(
	tokens: readonly string[],
	currentCwd: string,
	policyFiles: readonly string[],
): string | null {
	const operands: string[] = [];
	let afterDashDash = false;
	for (let index = 1; index < tokens.length; index += 1) {
		const token = tokens[index]!;
		if (!afterDashDash && token === "--") {
			afterDashDash = true;
			continue;
		}
		if (!afterDashDash && token.startsWith("-")) continue;
		operands.push(token);
	}
	for (const operand of operands) {
		const { values } = expandSimpleBraces(operand);
		for (const expanded of values) {
			const targetAbs = expandShellPathToken(expanded, currentCwd);
			const exactHit = policyFiles.find((file) => isPolicyFilePath(targetAbs, [file], currentCwd));
			if (exactHit) return exactHit;
			const basePattern = path.basename(targetAbs);
			if (/[*?[\]]/.test(basePattern)) {
				const policyDirs = policyFiles.map((file) => path.dirname(path.resolve(file)));
				if (isPolicyFilePath(path.dirname(targetAbs), policyDirs, currentCwd)) {
					for (const file of policyFiles) {
						if (shellGlobMatches(basePattern, path.basename(path.resolve(file)))) return file;
					}
				}
				continue;
			}
			for (const file of policyFiles) {
				if (pathIsEqualOrAncestor(targetAbs, file)) return file;
			}
		}
	}
	return null;
}

function findPolicyMutationTarget(
	tokens: readonly string[],
	policyFiles: readonly string[],
): string | null {
	let namePattern: string | null = null;
	let caseInsensitive = false;
	let deletesTarget = false;
	for (let index = 1; index < tokens.length; index += 1) {
		const token = tokens[index]!;
		if (token === "-delete") {
			deletesTarget = true;
			continue;
		}
		if (token === "-name" || token === "-iname") {
			const value = tokens[index + 1];
			if (value !== undefined) {
				namePattern = value;
				caseInsensitive = token === "-iname";
				index += 1;
			}
			continue;
		}
		if (token === "-exec" || token === "-execdir") {
			const executable = tokens[index + 1];
			if (executable && path.posix.basename(executable.replace(/\\/g, "/")) === "rm") deletesTarget = true;
		}
	}
	if (!namePattern || !deletesTarget) return null;
	for (const file of policyFiles) {
		if (shellGlobMatches(namePattern, path.basename(path.resolve(file)), caseInsensitive)) return file;
	}
	return null;
}

function findPolicyMutationInCommand(
	command: string,
	cwd: string,
	policyFiles: readonly string[],
	depth = 0,
): string | null {
	if (!command || depth > 5 || policyFiles.length === 0) return null;
	const literalForms = new Set<string>();
	for (const file of policyFiles) {
		literalForms.add(file);
		literalForms.add(path.resolve(file));
		const relative = path.relative(cwd, path.resolve(file));
		if (relative && !relative.startsWith("..") && !path.isAbsolute(relative)) literalForms.add(relative);
	}
	for (const form of literalForms) {
		if (form && command.includes(form)) return form;
	}
	let currentCwd = cwd;
	for (const segment of splitCommandSegments(command)) {
		const rawTokens = tokenizeShellSegment(segment);
		if (rawTokens.length === 0) continue;
		const { tokens } = stripCommandWrappers(rawTokens);
		if (tokens.length === 0) continue;
		const cmdName = path.posix.basename((tokens[0] ?? "").replace(/\\/g, "/"));
		if (cmdName === "cd" || cmdName === "pushd") {
			const target = shellCdTarget(tokens);
			if (target) currentCwd = resolveShellPathToken(target, currentCwd);
			continue;
		}
		for (const token of [...rawTokens, ...tokens]) {
			for (const candidate of policyTokenPathCandidates(token)) {
				if (isPolicyFilePath(expandShellPathToken(candidate, currentCwd), policyFiles, currentCwd)) {
					return (
						policyFiles.find((file) => isPolicyFilePath(expandShellPathToken(candidate, currentCwd), [file], currentCwd)) ??
						candidate
					);
				}
			}
		}
		if (cmdName === "rm") {
			const hit = rmPolicyMutationTarget(tokens, currentCwd, policyFiles);
			if (hit) return hit;
		}
		if (cmdName === "find") {
			const hit = findPolicyMutationTarget(tokens, policyFiles);
			if (hit) return hit;
		}
		const inner = extractShellWrapperInnerCommand(tokens);
		if (inner) {
			const hit = findPolicyMutationInCommand(inner, currentCwd, policyFiles, depth + 1);
			if (hit) return hit;
		}
	}
	return null;
}

const CREDENTIAL_FILE_NAMES = new Set([
	"auth.json",
	"mcp-auth.json",
	"credentials",
	"credentials.json",
	"secrets",
	"secrets.json",
	"secret.json",
	"token",
	"token.json",
	".netrc",
	".git-credentials",
	"id_rsa",
	"id_ed25519",
]);

function isCredentialStorePath(raw: string): boolean {
	const cleaned = raw.trim().replace(/^["']+|["']+$/g, "");
	if (!cleaned) return false;
	// Match the installed SDK's path aliases (`@`, `~`, `file://`, unicode spaces)
	// before testing the basename/pattern so an alias cannot hide a credential file.
	const normalized = normalizeUserPath(cleaned).replace(/\\/g, "/");
	if (!normalized) return false;
	const lower = normalized.toLowerCase();
	const base = path.posix.basename(lower);
	if (CREDENTIAL_FILE_NAMES.has(base)) return true;
	if (base === ".env" || base.startsWith(".env.")) return true;
	if (/(?:^|\/)\.(?:ssh|aws|gnupg)(?:\/|$)/u.test(lower)) return true;
	if (lower.includes("/.pi/agent/") && /(?:auth|credential|token|secret)/u.test(base)) return true;
	return false;
}

function isCredentialEnvName(name: string): boolean {
	return /(?:^|_)(?:api_?key|key|token|secret|password|passwd|auth(?:_token)?|credentials?)(?:_|$)/iu.test(name.trim());
}

const SHELL_FD_PREFIX_RE = /^(?:[0-9]+|\{[A-Za-z_][A-Za-z0-9_]*\})$/u;
const SHELL_REDIRECTION_OPERATOR_RE =
	/^(?:[0-9]+|\{[A-Za-z_][A-Za-z0-9_]*\})?(?:&>>?|<<<|>>?|<&?|<>|>\|)(?:&-|&[0-9]*|-)?$/u;

function shellRedirectionOperator(tok: string): { needsTarget: boolean } | null {
	if (!SHELL_REDIRECTION_OPERATOR_RE.test(tok)) return null;
	return { needsTarget: !/(?:&[0-9]+|&-)$/u.test(tok) };
}

function shellRedirectionTargetEnd(tokens: readonly string[], start: number): number {
	let balance = 0;
	let index = start;
	for (; index < tokens.length; index += 1) {
		for (const ch of tokens[index]!) {
			if (ch === "(") balance += 1;
			else if (ch === ")") balance -= 1;
		}
		if (balance <= 0) return index + 1;
	}
	return index;
}

function shellTokensWithoutRedirections(tokens: readonly string[]): string[] {
	const out: string[] = [];
	const attached = /^([\s\S]*?)((?:&>>?|<<<|>>?|<&?|<>|>\|)(?:&-|&[0-9]*|-)?)([\s\S]*)$/u;
	const commentIndex = tokens.findIndex((tok) => tok.startsWith("#"));
	const active = commentIndex === -1 ? tokens : tokens.slice(0, commentIndex);
	for (let index = 0; index < active.length; index += 1) {
		const tok = active[index]!;
		const standalone = shellRedirectionOperator(tok);
		if (standalone) {
			if (standalone.needsTarget && index + 1 < active.length) {
				index = shellRedirectionTargetEnd(active, index + 1) - 1;
			}
			continue;
		}
		const match = attached.exec(tok);
		if (!match) {
			out.push(tok);
			continue;
		}
		const prefix = match[1] ?? "";
		const operator = match[2] ?? "";
		const suffix = match[3] ?? "";
		if (prefix && !SHELL_FD_PREFIX_RE.test(prefix)) out.push(prefix);
		if (!suffix && !/(?:&[0-9]+|&-)$/u.test(operator) && index + 1 < active.length) {
			index = shellRedirectionTargetEnd(active, index + 1) - 1;
		}
	}
	return out;
}

function isBareEnvInvocation(tokens: readonly string[]): boolean {
	if (stripCommandWrappers([...tokens]).tokens.length > 0) return false;
	const envIndex = tokens.findIndex((tok) => path.posix.basename(tok.replace(/\\/g, "/")) === "env");
	if (envIndex === -1) return false;
	for (let index = envIndex + 1; index < tokens.length; index += 1) {
		const arg = tokens[index]!;
		if (ENV_ARG_FLAGS.has(arg)) {
			index += 1;
			continue;
		}
		if (arg === "--" || arg.startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(arg)) continue;
		return false;
	}
	return true;
}

function isEnvironmentDumpInvocation(tokens: readonly string[]): boolean {
	if (isBareEnvInvocation(tokens)) return true;
	const { tokens: commandTokens } = stripCommandWrappers([...tokens]);
	if (commandTokens.length === 0) return false;
	const cmdName = path.posix.basename((commandTokens[0] ?? "").replace(/\\/g, "/"));
	if (cmdName === "printenv") {
		const vars = commandTokens.slice(1).filter((token) => !token.startsWith("-"));
		return vars.length === 0 || vars.some(isCredentialEnvName);
	}
	if (
		cmdName === "export" &&
		commandTokens.slice(1).some((token) => /^-[A-Za-z]*p[A-Za-z]*$/u.test(token))
	) {
		return true;
	}
	if (cmdName === "set" && commandTokens.length === 1) return true;
	if (
		cmdName === "compgen" &&
		commandTokens.slice(1).some((token) => /^-[A-Za-z]*e[A-Za-z]*$/u.test(token))
	) {
		return true;
	}
	return false;
}

function detectShellCredentialAccess(command: string, depth = 0): string | undefined {
	if (!command || depth > 5) return undefined;
	for (const segment of splitCommandSegments(command)) {
		const rawTokens = tokenizeShellSegment(segment);
		if (rawTokens.length === 0) continue;
		if (isEnvironmentDumpInvocation(shellTokensWithoutRedirections(rawTokens))) {
			return "credential-store:environment";
		}
		const { tokens } = stripCommandWrappers(rawTokens);
		if (tokens.length === 0) {
			continue;
		}
		for (const token of [...rawTokens, ...tokens]) {
			for (const piece of token.split(/[<>]+/u)) {
				const cleaned = stripShellTokenDelimiters(piece);
				if (isCredentialStorePath(cleaned)) return "credential-store:file";
			}
		}
		const cmdName = path.posix.basename((tokens[0] ?? "").replace(/\\/g, "/"));
		if (cmdName === "eval" && tokens.length > 1) {
			const nested = detectShellCredentialAccess(tokens.slice(1).join(" "), depth + 1);
			if (nested) return nested;
		}
		if (
			(cmdName === "echo" || cmdName === "printf") &&
			tokens.some((token) => /\$(?:\{)?[A-Za-z_][A-Za-z0-9_]*(?:\})?/u.test(token) && isCredentialEnvName(token.replace(/[${}]/gu, "")))
		) {
			return "credential-store:environment";
		}
		const inner = extractShellWrapperInnerCommand(tokens);
		if (inner) {
			const nested = detectShellCredentialAccess(inner, depth + 1);
			if (nested) return nested;
		}
	}
	return undefined;
}

function detectCredentialStoreAccess(toolName: string, input: unknown, cwd: string): string | undefined {
	if (!isRecord(input)) return undefined;
	if (["read", "write", "edit", "grep", "find", "glob", "ls"].includes(toolName)) {
		for (const candidate of collectPathStrings(input)) {
			if (isCredentialStorePath(candidate)) return "credential-store:file";
		}
		for (const key of toolName === "find" || toolName === "glob" ? ["glob", "pattern"] : ["glob"]) {
			const pattern = typeof input[key] === "string" ? input[key] : "";
			if (pattern && isCredentialStorePath(pattern)) return "credential-store:file";
		}
		return undefined;
	}
	if (toolName === "bash" || toolName === "powershell") {
		const command = typeof input.command === "string" ? input.command : "";
		if (!command) return undefined;
		if (isCredentialStorePath(command)) return "credential-store:file";
		const access = detectShellCredentialAccess(command);
		if (access) return access;
	}
	return undefined;
}

const READ_ONLY_ROLE_IDS = new Set(["explore", "research", "oracle", "reviewer", "security-reviewer"]);
const READ_ONLY_ROLE_TOOL_IDS = new Set([
	"read",
	"grep",
	"find",
	"ls",
	"bash",
	"powershell",
	"codemode",
	"orchestrator_worklog",
]);
const ROLE_CEILING_RANK: Readonly<Record<string, number>> = {
	"read-only": 0,
	ordinary: 1,
	sensitive: 2,
};

function normalizedRoleName(role: string): string {
	return role.trim().toLowerCase();
}

function isReadOnlyRoleName(role: string): boolean {
	return READ_ONLY_ROLE_IDS.has(normalizedRoleName(role));
}

function roleProfileCeilingName(
	role: string,
	actor: AuthorizationContext["actor"] = "parent",
): "read-only" | "ordinary" | "sensitive" {
	const normalized = normalizedRoleName(role);
	if (READ_ONLY_ROLE_IDS.has(normalized)) return "read-only";
	if (normalized === "coder") return "sensitive";
	// The parent role name only carries the sensitive ceiling when the actual
	// actor is the parent. A worker cannot claim parent privilege by role name.
	if (normalized === "parent") return actor === "parent" ? "sensitive" : "ordinary";
	return "ordinary";
}

function roleCeilingRank(role: string, actor: AuthorizationContext["actor"] = "parent"): number {
	return ROLE_CEILING_RANK[roleProfileCeilingName(role, actor)] ?? 0;
}

const READ_ONLY_ROLE_SHELL_COMMANDS = new Set([
	"ls",
	"pwd",
	"stat",
	"wc",
	"date",
	"cat",
	"head",
	"tail",
	"nl",
	"grep",
	"egrep",
	"fgrep",
	"rg",
	"find",
	"fd",
	"tree",
	"file",
	"du",
	"df",
	"readlink",
	"realpath",
	"basename",
	"dirname",
	"printf",
	"echo",
	"true",
	"false",
	"test",
	"which",
	"type",
	"sort",
	"uniq",
	"cut",
	"tr",
	"git",
	"gh",
]);
const READ_ONLY_ROLE_GIT_READ_SUBCOMMANDS = new Set([
	"status",
	"diff",
	"log",
	"show",
	"grep",
	"rev-parse",
	"cat-file",
	"describe",
	"name-rev",
	"merge-base",
	"ls-files",
	"shortlog",
	"blame",
	"branch",
	"tag",
	"remote",
	"config",
	"worktree",
]);

function hasUnquotedShellRedirectOrSubstitution(command: string): boolean {
	let inSingle = false;
	let inDouble = false;
	let escaped = false;
	for (let index = 0; index < command.length; index += 1) {
		const ch = command[index]!;
		const next = command[index + 1];
		if (escaped) {
			escaped = false;
			continue;
		}
		if (inSingle) {
			if (ch === "'") inSingle = false;
			continue;
		}
		if (inDouble) {
			if (ch === "\\") escaped = true;
			else if (ch === '"') inDouble = false;
			else if (ch === "`" || (ch === "$" && next === "(")) return true;
			continue;
		}
		if (ch === "\\") {
			escaped = true;
			continue;
		}
		if (ch === "'") {
			inSingle = true;
			continue;
		}
		if (ch === '"') {
			inDouble = true;
			continue;
		}
		if (ch === ">" || ch === "<" || ch === "`" || (ch === "$" && next === "(")) return true;
	}
	return false;
}

/** Read-only role shell ceiling: allow only simple read-only inspection commands. */
const READ_ONLY_BRANCH_SHORT_CHARS = new Set(["a", "r", "v", "l", "i"]);
const READ_ONLY_BRANCH_BOOL_LONG_FLAGS = new Set([
	"--all",
	"--remotes",
	"--verbose",
	"--list",
	"--show-current",
	"--no-abbrev",
	"--no-color",
	"--no-column",
	"--no-merged",
	"--merged",
	"--contains",
	"--no-contains",
	"--ignore-case",
	"--omit-empty",
]);
const READ_ONLY_BRANCH_OPTIONAL_VALUE_LONG_FLAGS = new Set([
	"--contains",
	"--no-contains",
	"--merged",
	"--no-merged",
]);
const READ_ONLY_BRANCH_EQ_ONLY_LONG_FLAGS = new Set(["--abbrev", "--color", "--column"]);
const READ_ONLY_BRANCH_REQUIRED_VALUE_LONG_FLAGS = new Set(["--points-at", "--sort", "--format"]);
const READ_ONLY_TAG_BOOL_LONG_FLAGS = new Set([
	"--list",
	"--ignore-case",
	"--no-column",
	"--no-color",
	"--omit-empty",
]);
const READ_ONLY_TAG_OPTIONAL_VALUE_LONG_FLAGS = new Set([
	"--contains",
	"--no-contains",
	"--merged",
	"--no-merged",
]);
const READ_ONLY_TAG_EQ_ONLY_LONG_FLAGS = new Set(["--color", "--column"]);
const READ_ONLY_TAG_REQUIRED_VALUE_LONG_FLAGS = new Set(["--points-at", "--sort", "--format"]);
const READ_ONLY_WORKTREE_BOOL_LONG_FLAGS = new Set(["--porcelain", "--verbose"]);
const READ_ONLY_WORKTREE_SHORT_CHARS = new Set(["v", "z"]);

function isSafeReadOnlyDateArgs(args: readonly string[]): boolean {
	for (let i = 0; i < args.length; i += 1) {
		const arg = args[i]!;
		if (arg.startsWith("+")) continue;
		if (
			arg === "--utc" ||
			arg === "--universal" ||
			arg === "--iso-8601" ||
			arg.startsWith("--iso-8601=") ||
			arg === "--rfc-email" ||
			arg === "--rfc-2822" ||
			arg.startsWith("--rfc-3339=") ||
			arg.startsWith("--date=")
		) {
			continue;
		}
		if (arg === "--rfc-3339" || arg === "--date") {
			if (i + 1 >= args.length) return false;
			i += 1;
			continue;
		}
		if (arg.startsWith("-") && !arg.startsWith("--") && arg.length > 1) {
			const flags = arg.slice(1);
			let ok = true;
			for (let j = 0; j < flags.length; j += 1) {
				const ch = flags[j]!;
				if (ch === "d") {
					if (j + 1 >= flags.length) {
						if (i + 1 >= args.length) return false;
						i += 1;
					}
					break;
				}
				if (ch === "I") break;
				if (ch === "u" || ch === "R") continue;
				ok = false;
				break;
			}
			if (!ok) return false;
			continue;
		}
		return false;
	}
	return true;
}

function isSafeReadOnlyGitBranchArgs(args: readonly string[]): boolean {
	let hasListFlag = false;
	let endOfOptions = false;
	for (let i = 0; i < args.length; i += 1) {
		const arg = args[i]!;
		if (endOfOptions) {
			if (!hasListFlag) return false;
			continue;
		}
		if (arg === "--") {
			endOfOptions = true;
			continue;
		}
		if (arg === "--list" || arg === "-l") {
			hasListFlag = true;
			continue;
		}
		if (arg.startsWith("--")) {
			const eqIdx = arg.indexOf("=");
			const flagName = eqIdx === -1 ? arg : arg.slice(0, eqIdx);
			const hasEq = eqIdx !== -1;
			if (READ_ONLY_BRANCH_REQUIRED_VALUE_LONG_FLAGS.has(flagName)) {
				if (!hasEq) {
					if (i + 1 >= args.length) return false;
					i += 1;
				}
				continue;
			}
			if (READ_ONLY_BRANCH_OPTIONAL_VALUE_LONG_FLAGS.has(flagName)) {
				if (!hasEq && i + 1 < args.length && !args[i + 1]!.startsWith("-")) i += 1;
				continue;
			}
			if (READ_ONLY_BRANCH_EQ_ONLY_LONG_FLAGS.has(flagName)) continue;
			if (READ_ONLY_BRANCH_BOOL_LONG_FLAGS.has(flagName)) {
				if (hasEq) return false;
				continue;
			}
			return false;
		}
		if (arg.startsWith("-")) {
			if (arg.length === 1) return false;
			for (const ch of arg.slice(1)) {
				if (!READ_ONLY_BRANCH_SHORT_CHARS.has(ch)) return false;
				if (ch === "l") hasListFlag = true;
			}
			continue;
		}
		if (!hasListFlag) return false;
	}
	return true;
}

function isSafeReadOnlyGitTagArgs(args: readonly string[]): boolean {
	let hasListFlag = false;
	let endOfOptions = false;
	for (let i = 0; i < args.length; i += 1) {
		const arg = args[i]!;
		if (endOfOptions) {
			if (!hasListFlag) return false;
			continue;
		}
		if (arg === "--") {
			endOfOptions = true;
			continue;
		}
		if (arg === "--list" || arg === "-l") {
			hasListFlag = true;
			continue;
		}
		if (arg.startsWith("--")) {
			const eqIdx = arg.indexOf("=");
			const flagName = eqIdx === -1 ? arg : arg.slice(0, eqIdx);
			const hasEq = eqIdx !== -1;
			if (READ_ONLY_TAG_REQUIRED_VALUE_LONG_FLAGS.has(flagName)) {
				if (!hasEq) {
					if (i + 1 >= args.length) return false;
					i += 1;
				}
				continue;
			}
			if (READ_ONLY_TAG_OPTIONAL_VALUE_LONG_FLAGS.has(flagName)) {
				if (!hasEq && i + 1 < args.length) i += 1;
				continue;
			}
			if (READ_ONLY_TAG_EQ_ONLY_LONG_FLAGS.has(flagName)) continue;
			if (READ_ONLY_TAG_BOOL_LONG_FLAGS.has(flagName)) {
				if (hasEq) return false;
				continue;
			}
			return false;
		}
		if (arg.startsWith("-")) {
			if (arg.length === 1) return false;
			for (let j = 1; j < arg.length; j += 1) {
				const ch = arg[j]!;
				if (ch === "l") {
					hasListFlag = true;
					continue;
				}
				if (ch === "i") continue;
				if (ch === "n") {
					const rest = arg.slice(j + 1);
					if (rest.length > 0 && !/^\d+$/u.test(rest)) return false;
					break;
				}
				return false;
			}
			continue;
		}
		if (!hasListFlag) return false;
	}
	return true;
}

function isSafeReadOnlyGitWorktreeArgs(args: readonly string[]): boolean {
	if (args.length === 0 || args[0] !== "list") return false;
	for (let i = 1; i < args.length; i += 1) {
		const arg = args[i]!;
		if (arg === "--") return false;
		if (arg.startsWith("--")) {
			if (arg.includes("=")) return false;
			if (!READ_ONLY_WORKTREE_BOOL_LONG_FLAGS.has(arg)) return false;
			continue;
		}
		if (arg.startsWith("-")) {
			if (arg.length === 1) return false;
			for (const ch of arg.slice(1)) {
				if (!READ_ONLY_WORKTREE_SHORT_CHARS.has(ch)) return false;
			}
			continue;
		}
		return false;
	}
	return true;
}

function parseReadOnlyGitInvocation(tokens: readonly string[]): { subcommand: string; args: string[] } | null {
	let i = 1;
	while (i < tokens.length) {
		const tok = tokens[i]!;
		if (tok === "--") {
			i += 1;
			break;
		}
		if (tok === "-C") {
			if (i + 1 >= tokens.length) return null;
			i += 2;
			continue;
		}
		if (/^-C./u.test(tok)) {
			i += 1;
			continue;
		}
		if (tok === "--git-dir" || tok === "--work-tree" || tok === "--namespace") {
			if (i + 1 >= tokens.length) return null;
			i += 2;
			continue;
		}
		if (/^--(?:git-dir|work-tree|namespace)=/u.test(tok)) {
			i += 1;
			continue;
		}
		if (
			[
				"--no-pager",
				"--no-optional-locks",
				"--literal-pathspecs",
				"--glob-pathspecs",
				"--noglob-pathspecs",
				"--icase-pathspecs",
				"--no-replace-objects",
			].includes(tok)
		) {
			i += 1;
			continue;
		}
		if (tok.startsWith("-")) return null;
		break;
	}
	const subcommand = tokens[i];
	if (!subcommand) return null;
	return { subcommand, args: tokens.slice(i + 1) };
}

/** Read-only role shell ceiling: allow only simple read-only inspection commands. */
function isReadOnlyRoleShellCommandAllowed(command: string, toolId: string): boolean {
	if (typeof command !== "string" || !command.trim()) return false;
	if (hasUnquotedShellRedirectOrSubstitution(command)) return false;
	const normalizedTool = toolId.trim().toLowerCase();
	if (normalizedTool === "powershell") {
		return /^\s*(?:Get|Select|Measure|Test|Compare|Format|Sort|Where|Group)-[A-Za-z0-9_]+\b[^|;&<>`]*$/u.test(command);
	}
	for (const segment of splitCommandSegments(command)) {
		const rawTokens = tokenizeShellSegment(segment);
		if (rawTokens.length === 0) continue;
		const rawBase = path.posix.basename(rawTokens[0]!.replace(/\\/g, "/"));
		if (!READ_ONLY_ROLE_SHELL_COMMANDS.has(rawBase)) return false;
		const { tokens, hasSudo, env } = stripCommandWrappers(rawTokens);
		if (hasSudo || tokens.length === 0 || Object.keys(env).length > 0) return false;
		const base = path.posix.basename(tokens[0]!.replace(/\\/g, "/"));
		if (base !== rawBase || !READ_ONLY_ROLE_SHELL_COMMANDS.has(base)) return false;
		const args = tokens.slice(1);
		if (base === "find") {
			if (
				args.some((arg) =>
					["-delete", "-exec", "-execdir", "-ok", "-okdir", "-fprint", "-fprint0", "-fprintf", "-fls"].some(
						(flag) => arg === flag || arg.startsWith(`${flag}=`),
					),
				)
			) {
				return false;
			}
		}
		if (base === "fd") {
			if (
				args.some(
					(arg) =>
						arg === "--exec" ||
						arg.startsWith("--exec=") ||
						arg === "--exec-batch" ||
						arg.startsWith("--exec-batch=") ||
						(arg.startsWith("-") && !arg.startsWith("--") && /[xX]/u.test(arg)),
				)
			) {
				return false;
			}
		}
		if (base === "rg") {
			if (
				args.some((arg) =>
					arg === "--pre" ||
					arg.startsWith("--pre=") ||
					arg === "--pre-glob" ||
					arg.startsWith("--pre-glob="),
				)
			) {
				return false;
			}
		}
		if (base === "tree") {
			if (
				args.some(
					(arg) =>
						arg === "--output" ||
						arg.startsWith("--output=") ||
						(arg.startsWith("-") && !arg.startsWith("--") && arg.includes("o")),
				)
			) {
				return false;
			}
		}
		if (base === "file") {
			if (
				args.some(
					(arg) =>
						arg === "--compile" ||
						arg.startsWith("--compile=") ||
						(arg.startsWith("-") && !arg.startsWith("--") && arg.includes("C")),
				)
			) {
				return false;
			}
		}
		if (base === "sort") {
			if (
				args.some(
					(arg) =>
						arg.startsWith("--output") ||
						arg.startsWith("--temporary-directory") ||
						arg.startsWith("--compress-program") ||
						(arg.startsWith("-") && !arg.startsWith("--") && /[oT]/u.test(arg)),
				)
			) {
				return false;
			}
		}
		if (base === "date") {
			if (!isSafeReadOnlyDateArgs(args)) return false;
		}
		if (base === "uniq") {
			if (args.filter((arg) => !arg.startsWith("-")).length > 1) return false;
		}
		if (base === "git") {
			const invocation = parseReadOnlyGitInvocation(tokens);
			if (!invocation || !READ_ONLY_ROLE_GIT_READ_SUBCOMMANDS.has(invocation.subcommand)) return false;
			const { subcommand, args: rest } = invocation;
			if (subcommand === "branch" && !isSafeReadOnlyGitBranchArgs(rest)) return false;
			if (subcommand === "tag" && !isSafeReadOnlyGitTagArgs(rest)) return false;
			if (subcommand === "worktree" && !isSafeReadOnlyGitWorktreeArgs(rest)) return false;
			if (subcommand === "remote") {
				const positionals = rest.filter((arg) => !arg.startsWith("-"));
				if (
					positionals.length > 2 ||
					(positionals.length > 0 && positionals[0] !== "show" && positionals[0] !== "get-url")
				) {
					return false;
				}
			}
			if (subcommand === "config") {
				const reads = rest.some((arg) =>
					["--get", "--get-all", "--get-regexp", "--list", "-l", "--show-origin"].includes(arg),
				);
				const writes = rest.some((arg) =>
					[
						"-e",
						"--edit",
						"--add",
						"--replace-all",
						"--unset",
						"--unset-all",
						"--rename-section",
						"--remove-section",
					].includes(arg),
				);
				if (!reads || writes) return false;
			}
			// Nominal read subcommands can still write output or launch helper
			// programs. Reject those option forms instead of trusting the subcommand.
			const unsafeGitOption = rest.some(
				(arg) =>
					/^--output(?:=|$)/u.test(arg) ||
					/^--ext-diff(?:=|$)/u.test(arg) ||
					/^--textconv(?:=|$)/u.test(arg) ||
					/^--filters(?:=|$)/u.test(arg) ||
					/^--paginate(?:=|$)/u.test(arg) ||
					/^--exec(?:=|$)/u.test(arg) ||
					/^--open-files-in-pager(?:=|$)/u.test(arg) ||
					/^-O/u.test(arg),
			);
			if (unsafeGitOption) return false;
		}
		if (base === "gh") {
			if (isGhWrite(tokens)) return false;
			const group = args[0];
			if (!group || ["auth", "config", "extension", "alias"].includes(group)) return false;
		}
	}
	return true;
}

export function createPolicySession(options: PolicySessionOptions = {}): PolicySession {
	const registry = options.registry ?? createCapabilityRegistry();
	const trustedLaunch = options.trustedLaunch;
	const actor =
		options.actor ??
		(trustedLaunch
			? "worker"
			: process.env.PI_SUBAGENT_CHILD === "1" || process.env.PI_TMUX_SUBAGENT_CHILD === "1"
				? "worker"
				: "parent");
	// Legacy env-only workers get their explicit normalized role, but never an
	// implicit coder role: missing/blank/unknown roles retain the ordinary ceiling.
	const legacyEnvWorkerRole = (() => {
		if (actor !== "worker" || trustedLaunch !== undefined || options.role !== undefined) return undefined;
		const raw = process.env.PI_SUBAGENT_ROLE;
		if (typeof raw !== "string") return undefined;
		const normalized = raw.trim().toLowerCase();
		return normalized.length > 0 ? normalized : undefined;
	})();
	const role = policyId(
		"role",
		options.role ??
			trustedLaunch?.role ??
			(actor === "worker" ? legacyEnvWorkerRole ?? "worker" : "parent"),
	);
	let runId = policyId("run", options.trustedIdentity?.runId ?? trustedLaunch?.runId ?? `run:${actor}`);
	let taskId = policyId("task", options.trustedIdentity?.taskId ?? trustedLaunch?.taskId ?? `task:${actor}`);
	let parentSessionId = options.trustedIdentity?.parentSessionId ?? trustedLaunch?.parentSessionId;
	let parentTakeoverScope: ParentTakeoverScope | undefined;
	let parentTakeoverAttempted = false;
	let userOnlySkills = discoverUserOnlySkills();
	const workflows = new SkillWorkflowStore({
		...(options.createSkillWorkflowId ? { createWorkflowId: options.createSkillWorkflowId } : {}),
		...(options.now ? { now: options.now } : {}),
	});
	let sessionCwd: string | undefined;
	let sessionId = policyId("session", "session:unknown");
	let repoId = policyId("repo", process.cwd());
	let executionCounter = 0;
	let reconstructionGeneration = 0;
	let fallbackPolicyVersion = 1;
	let loaderVersionOffset = 0;
	let policyLoader: PolicyFileLoader | undefined;
	let loadedFileRules: PermissionRule[] = [];
	let policyFilePaths: string[] = [];
	let repoPolicyPath: string | undefined;
	let sessionPolicyPath: string | undefined;
	let policyResolutionFailure: PolicyFileFailure | undefined;
	let notifyPolicyWarning: ((message: string) => void) | undefined;
	let primaryRepoContext: RepoPolicyContext | undefined;
	const repoContextCache = new Map<string, RepoPolicyContext>();
	const extraRepoLoaders = new Map<string, PolicyFileLoader>();
	const extraRepoFailures = new Map<string, PolicyFileFailure>();
	const sessionCapabilities = new Set<Capability>();
	const sessionRules: PermissionRule[] = [];
	const emittedSessionGrantScopes = new Set<string>();
	const pendingApprovals = new Map<
		string,
		{
			promise: Promise<{
				result: PolicyToolCallResult | undefined;
				decision: AuthorizationDecision;
				choice: string | undefined;
			}>;
		}
	>();
	const blockedEvents = new WeakSet<object>();
	const invocations = new WeakMap<object, { input: unknown; valid: boolean; frozen: boolean }>();
	const rejections = createRejectionSuppressor({
		...(options.now ? { now: options.now } : {}),
		...(options.onRejectionRecord ? { onRecord: options.onRejectionRecord } : {}),
	});
	let livePolicyVersion: number | undefined;
	let permissionTransitionSequence = 0;
	let livePolicyFingerprint: ExactId | undefined;
	let liveRestrictions: PermissionRule[] = [];
	let workerPolicyPause: StructuredRejection | undefined;
	let workerPolicyMetadata: {
		mode?: AuthorizationContext["mode"];
		modeSource?: AuthorizationContext["modeSource"];
		role?: ExactId;
		skillState?: WorkerPolicyUpdate["skillState"];
		catalogVersion?: number;
		catalogRestrictions?: readonly ExactId[];
	} = {};
	const configuredPlanArtifactRootCheck = normalizePlanArtifactRoot(options.planArtifactRoot);
	const configuredPlanArtifactRoot = configuredPlanArtifactRootCheck.ok
		? configuredPlanArtifactRootCheck.root
		: DEFAULT_PLAN_ARTIFACT_ROOT;
	let executionMode: AuthorizationContext["mode"] =
		options.mode !== undefined && isExecutionMode(options.mode) ? options.mode : "auto";
	let executionModeSource: AuthorizationContext["modeSource"] = options.modeSource ?? "none";
	let requestedPlanArtifacts: string[] = [];
	let executionModeRevision = 0;
	let executionModeUpdatedAt = 0;
	let lastEmittedExecutionModeSignature = "";
	const effectiveExecutionMode = (): AuthorizationContext["mode"] =>
		actor === "worker" && workerPolicyMetadata.mode !== undefined
			? workerPolicyMetadata.mode
			: executionMode;
	const effectiveRole = (): ExactId =>
		actor === "worker" && workerPolicyMetadata.role !== undefined ? workerPolicyMetadata.role : role;
	const effectiveExecutionModeSource = (): AuthorizationContext["modeSource"] => {
		if (actor === "worker" && workerPolicyMetadata.mode !== undefined) {
			return (
				workerPolicyMetadata.modeSource ??
				defaultWorkerPolicyModeSource(
					workerPolicyMetadata.role ?? effectiveRole(),
					workerPolicyMetadata.mode,
				)
			);
		}
		return executionModeSource;
	};
	const executionModeInfo = (): ExecutionModeInfo => ({
		mode: effectiveExecutionMode(),
		modeSource: effectiveExecutionModeSource(),
		planArtifactRoot: configuredPlanArtifactRoot,
		requestedPlanArtifacts: actor === "worker" ? [] : [...requestedPlanArtifacts],
		revision: executionModeRevision,
	});
	let lastPolicyStateSignature = "";
	let policyStateRevision = 0;
	const policyStateSignature = (): string =>
		JSON.stringify({
			sessionRules: [...sessionRules]
				.sort((left, right) => left.id.localeCompare(right.id))
				.map((rule) => rule),
			workflows: workflows
				.getSkillWorkflows()
				.map((entry) => [entry.skillId, entry.workflowId, entry.state]),
			mode: effectiveExecutionMode(),
			modeSource: effectiveExecutionModeSource(),
			planArtifactRoot: configuredPlanArtifactRoot,
			requestedPlanArtifacts: actor === "worker" ? [] : requestedPlanArtifacts,
			modeRevision: executionModeRevision,
			role: effectiveRole(),
			catalogVersion: registry.catalogVersion,
		});
	const refreshPolicyStateRevision = (): void => {
		if (options.policyVersion !== undefined) return;
		const signature = policyStateSignature();
		if (!lastPolicyStateSignature) {
			lastPolicyStateSignature = signature;
			return;
		}
		if (signature !== lastPolicyStateSignature) {
			lastPolicyStateSignature = signature;
			policyStateRevision += 1;
		}
	};
	const currentPolicyVersion = (): number => {
		if (livePolicyVersion !== undefined) return livePolicyVersion;
		refreshPolicyStateRevision();
		const fileVersion = policyLoader
			? policyLoader.snapshot.version + loaderVersionOffset
			: fallbackPolicyVersion;
		const base = options.policyVersion ?? fileVersion;
		return base + (options.policyVersion === undefined ? policyStateRevision : 0);
	};
	const currentCatalogVersion = (): number =>
		options.getStructuralCatalog?.()?.structureVersion ?? registry.catalogVersion;
	const nextPermissionTransitionDeltaId = (ruleId: string, action: "restricted" | "reset"): string => {
		permissionTransitionSequence += 1;
		return `permission:${ruleId}:${action}:${currentPolicyVersion()}:${permissionTransitionSequence}`;
	};

	const register = (
		operation: string,
		className: "ordinary" | "sensitive" | "unknown" | "hard-denied",
		toolId: string,
		integrationId: string,
		capabilities: readonly Capability[] = [],
	): void => {
		registry.registerClassification({
			operation,
			class: className,
			capabilities,
			source: `orchestrator-policy:${toolId}`,
			toolId,
			integrationId,
			readOnlyDeclarationTrusted: false,
			equivalenceKey: `${operation}:v1`,
		});
	};
	// Generic tool operations are explicit only for Pi's known built-in catalog.
	// Extension operations must arrive through their own tool/integration-bound
	// classification; an ordinary descriptor default never classifies an unknown operation.
	for (const builtIn of createCapabilityRegistry().snapshot().tools) {
		const tool = registry.getTool(builtIn.id);
		if (!tool || tool.integrationId !== builtIn.integrationId) continue;
		register(`tool:${builtIn.id}`, builtIn.defaultClass, builtIn.id, builtIn.integrationId);
	}
	for (const toolId of ["bash", "powershell"]) {
		register("shell:ordinary", "ordinary", toolId, "local");
		for (const capability of ALL_CAPABILITIES) {
			register(`shell:${capability}`, "sensitive", toolId, capabilityIntegration(capability), [capability]);
		}
		register("host:socket-chmod", "hard-denied", toolId, "local");
		register("host:destructive-root", "hard-denied", toolId, "local");
	}
	for (const toolId of ["bash", "powershell", "write", "edit"]) {
		register("host:policy-file", "hard-denied", toolId, registry.getTool(toolId)?.integrationId ?? "local");
	}
	const activePolicyFiles = (): string[] => {
		const paths = [...policyFilePaths];
		for (const loader of extraRepoLoaders.values()) paths.push(...loader.snapshot.filePaths);
		if (actor === "worker" && trustedLaunch?.parentSessionPolicyFile) {
			paths.push(trustedLaunch.parentSessionPolicyFile);
		}
		return [...new Set(paths)];
	};
	const prepareRepoScope = (context: RepoPolicyContext): RepoScope => {
		if (context.id === primaryRepoContext?.id) return { repoId: context.id, repoContext: primaryRepoContext };
		if (!registry.getRepo(context.id)) {
			registry.registerRepo({ id: context.id, activation: "Review the exact repository rule with /permissions." });
		}
		if (!extraRepoLoaders.has(context.id)) {
			const loader = createPolicyFileLoader({
				registry,
				repo: { id: context.id, filePath: context.filePath },
				onWarning: warnPolicy,
			});
			try {
				loader.reload();
				extraRepoLoaders.set(context.id, loader);
				extraRepoFailures.delete(context.id);
			} catch (error) {
				extraRepoFailures.set(context.id, {
					ruleId: `policy-file:repo:${policyId("path", context.filePath)}`,
					code: "policy-invalid",
					source: "permission",
					decidedBy: "repo",
					retryable: false,
					remedy: `Repair the target repository policy file before retrying. ${redactSecrets(error instanceof Error ? error.message : String(error))}`,
					equivalenceKey: "policy-file:target-repo:identity",
				});
			}
		}
		return { repoId: context.id, repoContext: context };
	};
	const resolveTargetRepoScope = (
		cwd: string,
		selection?: { gitDir?: string; workTree?: string },
	): RepoScope => {
		const key = `${path.resolve(cwd)}\0${selection?.gitDir ?? ""}\0${selection?.workTree ?? ""}`;
		const cached = repoContextCache.get(key);
		if (cached && cached.id === primaryRepoContext?.id) return prepareRepoScope(cached);
		if (primaryRepoContext && !selection?.gitDir && !selection?.workTree && path.resolve(cwd) === path.resolve(sessionCwd ?? "")) {
			return prepareRepoScope(primaryRepoContext);
		}
		const resolved = cached ?? resolveRepoPolicyContext(cwd, selection);
		repoContextCache.set(key, resolved);
		return prepareRepoScope(resolved);
	};
	const engine: AuthorizationEngine = createAuthorizationEngine(registry, {
		onDecision: options.onAuthorizationDecision,
		getTrustedRules: (context) => {
			const fileRules = [...loadedFileRules];
			if (context.repoId !== repoId) {
				const extra = extraRepoLoaders.get(context.repoId);
				if (extra) fileRules.push(...extra.snapshot.rules);
			}
			// File allows are parent/user authority, never implicit remote-worker
			// authority. Worker files may still contribute denies.
			const trustedFileRules =
				options.remoteWorkerAuthority && actor === "worker"
					? fileRules.filter((rule) => rule.effect === "deny")
					: fileRules;
			return [...trustedFileRules, ...liveRestrictions, ...sessionRules];
		},
		getTrustedIntegrations: () =>
			(policyLoader?.snapshot.trustedIntegrations ?? []).map((entry) => ({
				integrationId: entry.integrationId,
				source: `user:${entry.source}`,
			})),
		getExecutionModePolicy: () => ({
			cwd: sessionCwd ?? process.cwd(),
			planArtifactRoot: configuredPlanArtifactRoot,
			requestedPlanArtifacts: actor === "worker" ? [] : [...requestedPlanArtifacts],
		}),
		getTrustedCeilings: (context, details) => {
			const ceilings: {
				ruleId: string;
				code: string;
				source: "permission" | "role" | "mode" | "workflow" | "integration" | "host" | "worker";
				decidedBy: "session" | "repo" | "global" | "default" | "integration";
				retryable?: boolean;
				remedy: string;
				equivalenceKey?: string;
			}[] = [];
			if (isReadOnlyRoleName(context.role)) {
				const normalized = normalizedRoleName(context.role);
				const toolId = context.toolId.trim().toLowerCase();
				const toolAllowed = READ_ONLY_ROLE_TOOL_IDS.has(toolId);
				const shellTool = toolId === "bash" || toolId === "powershell";
				const shellCommand =
					isRecord(details.input) && typeof details.input.command === "string"
						? details.input.command
						: "";
				// Read-only role profiles enforce the shell ceiling on every path,
				// including legacy env-only workers; there is no unrestricted fallback.
				const shellAllowed =
					!shellTool || isReadOnlyRoleShellCommandAllowed(shellCommand, toolId);
				if (details.operationClass !== "ordinary" || !toolAllowed || !shellAllowed) {
					ceilings.push({
						ruleId: `role:read-only:${normalized}`,
						code: "role-denied",
						source: "role",
						decidedBy: "default",
						retryable: false,
						remedy: `Role ${normalized} has a read-only ceiling and cannot execute ${details.operationClass} operation ${redactSecrets(details.operation)} with tool ${context.toolId}. Choose a role whose ceiling permits the exact operation.`,
						equivalenceKey: `role:read-only:${normalized}:v1`,
					});
				}
			} else if (roleProfileCeilingName(context.role, context.actor) === "ordinary") {
				const normalized = normalizedRoleName(context.role);
				const sensitiveCapability = details.capabilities.some((capability) =>
					(ALL_CAPABILITIES as readonly string[]).includes(capability),
				);
				if (details.operationClass === "sensitive" || sensitiveCapability) {
					ceilings.push({
						ruleId: `role:ordinary:${normalized}`,
						code: "role-denied",
						source: "role",
						decidedBy: "default",
						retryable: false,
						remedy: `Role ${normalized} has an ordinary ceiling and cannot execute sensitive operation ${redactSecrets(details.operation)} with tool ${context.toolId}. Choose a role whose ceiling permits the exact operation.`,
						equivalenceKey: `role:ordinary:${normalized}:v1`,
					});
				}
			}
			const activeLaunch = trustedLaunch;
			const capabilityCeiling = options.capabilityCeiling ?? activeLaunch?.capabilityCeiling;
			if (context.actor === "worker" && capabilityCeiling !== undefined) {
				for (const capability of details.capabilities) {
					if (capabilityCeiling.includes(capability)) continue;
					ceilings.push({
						ruleId: `worker:capability-ceiling:${capability}`,
						code: "worker-capability-denied",
						source: "worker",
						decidedBy: "default",
						retryable: false,
						remedy: `Worker launch excludes capability ${capability}; ask the user to approve a worker grant or launch that names the exact capability.`,
						equivalenceKey: `worker:capability-ceiling:${capability}:v1`,
					});
				}
			}
			if (activeLaunch && context.actor === "worker") {
				if (!activeLaunch.tools.includes(context.toolId)) {
					ceilings.push({
						ruleId: `worker:tool-ceiling:${context.toolId}`,
						code: "worker-loadout-denied",
						source: "worker",
						decidedBy: "default",
						retryable: false,
						remedy: `Worker launch loadout excludes tool ${context.toolId}; runtime parameters cannot widen it. Relaunch with an exact user-approved tool ceiling.`,
						equivalenceKey: `worker:tool-ceiling:${context.toolId}:v1`,
					});
				}
				if (!activeLaunch.integrations.includes(context.integrationId)) {
					ceilings.push({
						ruleId: `worker:integration-ceiling:${context.integrationId}`,
						code: "worker-integration-denied",
						source: "worker",
						decidedBy: "default",
						retryable: false,
						remedy: `Worker launch excludes integration ${context.integrationId}; runtime parameters cannot widen it. Relaunch with an exact user-approved integration ceiling.`,
						equivalenceKey: `worker:integration-ceiling:${context.integrationId}:v1`,
					});
				}
				if (context.repoId !== activeLaunch.repoId) {
					ceilings.push({
						ruleId: `worker:repo-binding:${activeLaunch.repoId}`,
						code: "worker-repo-mismatch",
						source: "worker",
						decidedBy: "default",
						retryable: false,
						remedy: `Worker authorization is bound to launch repository ${activeLaunch.repoId}; runtime parameters cannot switch repositories.`,
						equivalenceKey: "worker:repo-binding:v1",
					});
				}
				if (
					context.runId !== activeLaunch.runId ||
					context.taskId !== activeLaunch.taskId ||
					(context.parentSessionId !== undefined && context.parentSessionId !== activeLaunch.parentSessionId)
				) {
					ceilings.push({
						ruleId: "worker:launch-identity",
						code: "worker-launch-mismatch",
						source: "worker",
						decidedBy: "default",
						retryable: false,
						remedy: "Worker authorization identity does not match its trusted launch record; runtime parameters cannot change run, task, or parent session binding.",
						equivalenceKey: "worker:launch-identity:v1",
					});
				}
				if (context.toolId === "subagent" && isRecord(details.input)) {
					const delegationItems: Record<string, unknown>[] = [];
					if (Array.isArray(details.input.tasks)) {
						for (const item of details.input.tasks) {
							if (isRecord(item)) delegationItems.push(item);
						}
					} else {
						delegationItems.push(details.input);
					}
					for (const item of delegationItems) {
						if (Array.isArray(item.capabilities)) {
							for (const rawCapability of item.capabilities) {
								if (typeof rawCapability !== "string" || !isCanonicalExactId(rawCapability)) continue;
								if (activeLaunch.capabilityCeiling.includes(rawCapability)) continue;
								ceilings.push({
									ruleId: `worker:delegation:capability:${rawCapability}`,
									code: "worker-delegation-denied",
									source: "worker",
									decidedBy: "default",
									retryable: false,
									remedy: `Nested delegation cannot request capability ${rawCapability} beyond the worker launch ceiling [${activeLaunch.capabilityCeiling.join(", ") || "none"}].`,
									equivalenceKey: `worker:delegation:capability:${rawCapability}:v1`,
								});
							}
						}
						if (Array.isArray(item.tools)) {
							for (const rawTool of item.tools) {
								if (typeof rawTool !== "string") continue;
								const tool = rawTool.replace(/^[+-]/u, "").trim();
								if (!tool || !isCanonicalExactId(tool)) continue;
								if (activeLaunch.tools.includes(tool)) continue;
								ceilings.push({
									ruleId: `worker:delegation:tool:${tool}`,
									code: "worker-delegation-denied",
									source: "worker",
									decidedBy: "default",
									retryable: false,
									remedy: `Nested delegation cannot request tool ${tool} beyond the worker launch loadout [${activeLaunch.tools.join(", ") || "none"}].`,
									equivalenceKey: `worker:delegation:tool:${tool}:v1`,
								});
							}
						}
						if (typeof item.role === "string" && item.role.trim()) {
							const requestedRole = normalizedRoleName(item.role);
							if (roleCeilingRank(requestedRole, "worker") > roleCeilingRank(context.role, context.actor)) {
								ceilings.push({
									ruleId: `worker:delegation:role:${requestedRole}`,
									code: "role-denied",
									source: "role",
									decidedBy: "default",
									retryable: false,
									remedy: `Nested delegation cannot request role ${requestedRole} above the worker role ceiling ${roleProfileCeilingName(context.role, context.actor)}.`,
									equivalenceKey: `worker:delegation:role:${requestedRole}:v1`,
								});
							}
						}
					}
				}
			}
			if (context.actor === "worker" && workerPolicyPause) {
				ceilings.push({
					ruleId: `worker-policy:${workerPolicyPause.code}`,
					code: workerPolicyPause.code,
					source: workerPolicyPause.source,
					decidedBy: workerPolicyPause.decidedBy,
					retryable: false,
					remedy: workerPolicyPause.remedy,
					equivalenceKey: workerPolicyPause.equivalenceKey,
				});
			}
			if (context.actor === "worker" && workerPolicyMetadata.catalogRestrictions?.length) {
				const restricted = workerPolicyMetadata.catalogRestrictions;
				const matched = restricted.find(
					(id) => id === context.toolId || id === context.integrationId,
				);
				if (matched) {
					ceilings.push({
						ruleId: `worker:catalog-restriction:${matched}`,
						code: "worker-catalog-denied",
						source: "worker",
						decidedBy: "default",
						retryable: false,
						remedy: `Worker policy restricts catalog entry ${matched}; apply a valid updated worker policy that names the exact permitted scope before retrying.`,
						equivalenceKey: `worker:catalog-restriction:${matched}:v1`,
					});
				}
			}
			if (context.actor === "parent" && parentTakeoverScope) {
				const scope = parentTakeoverScope;
				const violations: string[] = [];
				if (context.repoId !== scope.repoId) {
					violations.push(`repo ${context.repoId} differs from approved repo ${scope.repoId}`);
				}
				if (!scope.tools.includes(context.toolId)) {
					violations.push(`tool ${context.toolId} is outside approved tools [${scope.tools.join(", ") || "none"}]`);
				}
				const outsideCapabilities = details.capabilities.filter(
					(capability) => !scope.capabilities.includes(capability),
				);
				if (outsideCapabilities.length > 0) {
					violations.push(
						`capability ${outsideCapabilities.join(", ")} is outside approved capabilities [${scope.capabilities.join(", ") || "none"}]`,
					);
				}
				const scopeToolId = context.toolId.trim().toLowerCase();
				const scopeShellTool = ["bash", "powershell", "shell"].includes(scopeToolId);
				const scopeShellCommand =
					isRecord(details.input) && typeof details.input.command === "string"
						? details.input.command
						: "";
				if (scope.role) {
					// Takeover scope describes the original worker, never the parent.
					const scopeCeiling = roleProfileCeilingName(scope.role, "worker");
					const sensitiveRequest =
						details.operationClass === "sensitive" ||
						details.capabilities.some((capability) =>
							(ALL_CAPABILITIES as readonly string[]).includes(capability),
						);
					if (scopeCeiling === "read-only") {
						const readOnlyToolAllowed = READ_ONLY_ROLE_TOOL_IDS.has(scopeToolId);
						const readOnlyShellAllowed =
							(scopeToolId !== "bash" && scopeToolId !== "powershell") ||
							isReadOnlyRoleShellCommandAllowed(scopeShellCommand, scopeToolId);
						if (
							details.operationClass !== "ordinary" ||
							READ_ONLY_OPERATION_TOOLS.has(context.toolId) ||
							!readOnlyToolAllowed ||
							!readOnlyShellAllowed
						) {
							violations.push(`approved role ${scope.role} is read-only`);
						}
					} else if (scopeCeiling === "ordinary" && sensitiveRequest) {
						violations.push(`approved role ${scope.role} has an ordinary ceiling`);
					}
				}
				if (scope.mode === "review" || scope.mode === "plan") {
					const scopeMutatingTool =
						READ_ONLY_OPERATION_TOOLS.has(context.toolId) ||
						["apply_patch", "notebook_edit", "delete", "move", "rename"].includes(scopeToolId);
					// Read-only role profiles infer review mode; only an explicit scoped
					// review/plan mode carries the stricter no-shell ceiling.
					const scopeExplicitRestrictedMode = scope.modeSource !== "inferred";
					if (
						details.operationClass !== "ordinary" ||
						scopeMutatingTool ||
						(scopeExplicitRestrictedMode && scopeShellTool)
					) {
						violations.push(`approved mode ${scope.mode} excludes this operation`);
					}
				}
				if (violations.length > 0) {
					ceilings.push({
						ruleId: "parent-takeover:scope",
						code: "parent-takeover-scope-denied",
						source: "workflow",
						decidedBy: "default",
						retryable: false,
						remedy: `Parent takeover is limited to the approved original operation scope: ${violations.join("; ")}.`,
						equivalenceKey: "parent-takeover:scope:v1",
					});
				}
			}
			const structuralCatalog = options.getStructuralCatalog?.();
			if (structuralCatalog) {
				const structural = resolveStructuralRequest(structuralCatalog, {
					toolId: context.toolId,
					integrationId: context.integrationId,
				});
				if (structural.known && !structural.allowed && structural.rejection) {
					ceilings.push({
						ruleId: structural.rejection.ruleId,
						code: structural.rejection.code,
						source: structural.rejection.source,
						decidedBy: structural.rejection.decidedBy,
						retryable: false,
						remedy: structural.rejection.remedy,
						equivalenceKey: structural.rejection.equivalenceKey,
					});
				}
			}
			return ceilings;
		},
		getPolicyFailures: (context) => {
			const failures = [
				...(policyLoader?.snapshot.failures ?? []),
				...(policyResolutionFailure ? [policyResolutionFailure] : []),
			];
			const extra = extraRepoLoaders.get(context.repoId);
			if (extra) failures.push(...extra.snapshot.failures);
			const identityFailure = extraRepoFailures.get(context.repoId);
			if (identityFailure) failures.push(identityFailure);
			return failures;
		},
		consumeTrustedRule: (rule) => {
			const index = sessionRules.findIndex(
				(candidate) =>
					candidate.id === rule.id &&
					candidate.duration === "once" &&
					candidate.grantScopeKey === rule.grantScopeKey &&
					candidate.invocationScopeKey === rule.invocationScopeKey,
			);
			if (index < 0) return false;
			sessionRules.splice(index, 1);
			return true;
		},
	});

	const warnPolicy = (message: string): void => {
		const safe = redactSecrets(message);
		try {
			options.onPolicyWarning?.(safe);
			notifyPolicyWarning?.(safe);
		} catch {
			// Warning sinks are diagnostic and never decide authorization.
		}
	};

	const reloadPolicy = (): void => {
		if (!policyLoader) return;
		try {
			const snapshot = policyLoader.reload();
			loadedFileRules = [...snapshot.rules];
			policyFilePaths = [...snapshot.filePaths];
			policyResolutionFailure = undefined;
			for (const [id, loader] of extraRepoLoaders) {
				try {
					loader.reload();
					extraRepoFailures.delete(id);
				} catch (error) {
					extraRepoFailures.set(id, {
						ruleId: `policy-file:repo:${policyId("path", id)}`,
						code: "policy-invalid",
						source: "permission",
						decidedBy: "repo",
						retryable: false,
						remedy: `Repair the target repository policy file before retrying. ${redactSecrets(error instanceof Error ? error.message : String(error))}`,
						equivalenceKey: "policy-file:target-repo:reload",
					});
				}
			}
		} catch (error) {
			loadedFileRules = [];
			policyResolutionFailure = {
				ruleId: `policy-file:repo:${policyId("path", policyFilePaths.join("\n"))}`,
				code: "policy-invalid",
				source: "permission",
				decidedBy: "repo",
				retryable: false,
				remedy: `Reload a valid versioned policy after repairing the repository policy file. ${redactSecrets(error instanceof Error ? error.message : String(error))}`,
				equivalenceKey: "policy-file:repo:reload",
			};
			warnPolicy(policyResolutionFailure.remedy);
		}
	};

	const rebuildSessionCapabilities = (): void => {
		sessionCapabilities.clear();
		for (const rule of sessionRules) {
			if (rule.duration !== "session" || rule.effect !== "allow") continue;
			for (const capability of [...(rule.capabilityIds ?? []), ...(rule.capabilityId ? [rule.capabilityId] : [])]) {
				if (ALL_CAPABILITIES.includes(capability as Capability)) sessionCapabilities.add(capability as Capability);
			}
		}
	};

	const reconstruct = (
		ctx: Pick<ExtensionContext, "cwd" | "sessionManager"> & Partial<Pick<ExtensionContext, "ui">>,
	): void => {
		const preservedPolicyVersion = currentPolicyVersion();
		reconstructionGeneration += 1;
		parentTakeoverScope = undefined;
		parentTakeoverAttempted = false;
		const previousSessionId = sessionId;
		const cwd =
			typeof ctx.cwd === "string" && ctx.cwd.trim().length > 0 ? ctx.cwd : process.cwd();
		sessionCwd = cwd;
		repoId = policyId("repo", cwd);
		policyLoader = undefined;
		primaryRepoContext = undefined;
		repoContextCache.clear();
		extraRepoLoaders.clear();
		extraRepoFailures.clear();
		loadedFileRules = [];
		policyResolutionFailure = undefined;
		notifyPolicyWarning = (message) => ctx.ui?.notify?.(message, "warning");
		let sessionFile: string | undefined;
		try {
			const trustedSessionId = ctx.sessionManager?.getSessionId?.() || "session:unknown";
			sessionId = policyId("session", trustedSessionId);
			parentSessionId =
				options.trustedIdentity?.parentSessionId ?? trustedLaunch?.parentSessionId ?? trustedSessionId;
			runId = policyId("run", options.trustedIdentity?.runId ?? trustedLaunch?.runId ?? trustedSessionId);
			taskId = policyId("task", options.trustedIdentity?.taskId ?? trustedLaunch?.taskId ?? trustedSessionId);
			sessionFile = ctx.sessionManager?.getSessionFile?.();
		} catch {
				sessionId = policyId("session", "session:unknown");
				parentSessionId =
					options.trustedIdentity?.parentSessionId ?? trustedLaunch?.parentSessionId ?? "session:unknown";
				runId = policyId("run", options.trustedIdentity?.runId ?? trustedLaunch?.runId ?? "session:unknown");
				taskId = policyId("task", options.trustedIdentity?.taskId ?? trustedLaunch?.taskId ?? "session:unknown");
		}
		sessionPolicyPath = sessionFile ? sessionPolicyFile(sessionFile) : undefined;
		repoPolicyPath = path.join(cwd, ".pi", "permissions.json");
		policyFilePaths = [
			defaultGlobalPolicyFile(),
			repoPolicyPath,
			...(sessionPolicyPath ? [sessionPolicyPath] : []),
		];
		try {
			const repo = resolveRepoPolicyContext(cwd);
			primaryRepoContext = repo;
			repoId = repo.id;
			repoPolicyPath = repo.filePath;
			policyFilePaths = [
				defaultGlobalPolicyFile(),
				repo.filePath,
				...(sessionPolicyPath ? [sessionPolicyPath] : []),
			];
			if (!registry.getRepo(repo.id)) {
				registry.registerRepo({ id: repo.id, activation: "Review the exact repository rule with /permissions." });
			}
			policyLoader = createPolicyFileLoader({
				registry,
				repo: { id: repo.id, filePath: repo.filePath },
				globalFile: defaultGlobalPolicyFile(),
				...(sessionFile ? { sessionFile: sessionPolicyFile(sessionFile) } : {}),
				onWarning: warnPolicy,
			});
			reloadPolicy();
		} catch (error) {
			policyLoader = undefined;
			loadedFileRules = [];
			policyResolutionFailure = {
				ruleId: `policy-file:repo:${policyId("path", cwd)}`,
				code: "policy-invalid",
				source: "permission",
				decidedBy: "repo",
				retryable: false,
				remedy: `Resolve the canonical repository and repair its versioned policy file before reloading. ${redactSecrets(error instanceof Error ? error.message : String(error))}`,
				equivalenceKey: "policy-file:repo:identity",
			};
			warnPolicy(policyResolutionFailure.remedy);
		}
		userOnlySkills = discoverUserOnlySkills(cwd);
		let branch: readonly unknown[] = [];
		try {
			branch = ctx.sessionManager?.getBranch?.() ?? [];
		} catch {
			branch = [];
		}
		workflows.reconstruct(branch);
		if (actor === "parent") {
			let restored: ExecutionModeState | undefined;
			for (let index = branch.length - 1; index >= 0; index -= 1) {
				const entry = branch[index] as Record<string, unknown> | undefined;
				if (!entry || entry.type !== "custom" || entry.customType !== EXECUTION_MODE_ENTRY_TYPE) continue;
				restored = normalizeExecutionModeRecord(entry.data);
				if (restored) break;
			}
			if (restored) {
				executionMode = restored.mode;
				executionModeSource = "explicit";
				executionModeRevision = restored.revision;
				executionModeUpdatedAt = restored.updatedAt;
				requestedPlanArtifacts = [];
				if (restored.mode === "plan") {
					for (const rawArtifact of restored.requestedPlanArtifacts) {
						const resolved = resolvePlanArtifactRequest(rawArtifact, cwd, configuredPlanArtifactRoot);
						if (resolved.ok) requestedPlanArtifacts.push(resolved.artifact.relativePath);
					}
					requestedPlanArtifacts = [...new Set(requestedPlanArtifacts)].sort();
				}
			} else {
				executionMode = options.mode !== undefined && isExecutionMode(options.mode) ? options.mode : "auto";
				executionModeSource = options.modeSource ?? "none";
				requestedPlanArtifacts = [];
				executionModeRevision = 0;
				executionModeUpdatedAt = 0;
			}
		}
		lastEmittedExecutionModeSignature = "";
		ctx.ui?.setStatus?.("orchestrator-mode", `mode: ${effectiveExecutionMode()}`);
		if (previousSessionId !== sessionId) {
			sessionRules.length = 0;
			emittedSessionGrantScopes.clear();
		}
		// Once authority is never reconstructed. Session authority survives only
		// compaction/tree reconstruction of the same trusted session identity.
		for (let index = sessionRules.length - 1; index >= 0; index -= 1) {
			if (sessionRules[index]?.duration === "once") sessionRules.splice(index, 1);
		}
		rebuildSessionCapabilities();
		if (options.policyVersion === undefined) {
			if (policyLoader) {
				loaderVersionOffset = Math.max(loaderVersionOffset, preservedPolicyVersion - 1);
			} else {
				fallbackPolicyVersion = Math.max(fallbackPolicyVersion, preservedPolicyVersion);
			}
			policyStateRevision = 0;
			lastPolicyStateSignature = policyStateSignature();
		}
	};

	const sendWorkflowMessage = (
		pi: Pick<ExtensionAPI, "appendEntry" | "sendMessage">,
		content: string,
	): void => {
		try {
			pi.sendMessage?.(
				{ customType: "orchestrator-skill-workflow", content: redactSecrets(content), display: true },
				{ triggerTurn: false },
			);
		} catch {
			// Status delivery is diagnostic; the persisted transition remains authoritative.
		}
	};

	const workflowCommit = (
		pi: Pick<ExtensionAPI, "appendEntry" | "sendMessage">,
	): ((record: SkillWorkflowRecord) => void) => {
		return (record) => pi.appendEntry?.(POLICY_SKILL_WORKFLOW_ENTRY_TYPE, record);
	};

	const emitWorkflowTransition = (transition: SkillWorkflowTransition): void => {
		if (!transition.changed || !transition.activation || !transition.record) return;
		const activation = transition.activation;
		options.emitDelta?.({
			kind: "skill",
			payload: {
				skill: activation.skillId,
				skillId: activation.skillId,
				workflowId: activation.workflowId,
				state: activation.state,
				activatedBy: activation.activatedBy,
				action: transition.record.action,
			},
		});
	};

	const activationMessage = (transition: SkillWorkflowTransition): string => {
		const activation = transition.activation;
		if (!activation) return transition.rejection?.remedy ?? "No skill workflow authority changed.";
		if (activation.state !== "active") {
			return `Skill workflow ${activation.workflowId} for ${activation.skillId} is ${activation.state}; the skill is relocked.`;
		}
		return [
			`Skill workflow ${activation.workflowId} is active for ${activation.skillId} only.`,
			`Complete: /skill-workflow complete ${activation.skillId} ${activation.workflowId}`,
			`Abandon: /skill-workflow abandon ${activation.skillId} ${activation.workflowId}`,
		].join("\n");
	};

	const workflowStatus = (): string => {
		const current = workflows.getCurrentSkillWorkflow();
		const records = workflows.getSkillWorkflows();
		const lines = [
			current
				? `Current: ${current.skillId} ${current.workflowId} (${current.state})`
				: "No current skill workflow. Historical entries grant no access.",
		];
		for (const record of records.slice(-16)) {
			lines.push(`- ${record.skillId} ${record.workflowId}: ${record.state}`);
		}
		lines.push("User activation: /skill:<name>. Explicit resumption: /skill-workflow resume <skill> <workflow:ID>.");
		return lines.join("\n");
	};

	const confirmUserOnlyWorkflow = async (
		ctx: Pick<ExtensionContext, "hasUI" | "ui"> | undefined,
		title: string,
		message: string,
	): Promise<boolean> => {
		if (!ctx?.hasUI || typeof ctx.ui?.confirm !== "function") return false;
		try {
			return await ctx.ui.confirm(title, message);
		} catch {
			return false;
		}
	};

	const handleInput = async (
		event: { text?: unknown; source?: unknown },
		ctx: Pick<ExtensionContext, "hasUI" | "ui"> | undefined,
		pi: Pick<ExtensionAPI, "appendEntry" | "sendMessage">,
	): Promise<InputEventResult | undefined> => {
		const text = typeof event.text === "string" ? event.text : "";
		if (/^\/mode(?=\s|$)/u.test(text.trim())) {
			if (!isExplicitSkillUserSource(event.source)) {
				sendWorkflowMessage(pi, "Mode commands are user-only; agents cannot change execution mode or ceilings.");
			}
			// Never let `/mode` continue as a model prompt; user dispatch is handled
			// by handleModeInput through the trusted input event source.
			return { action: "handled" };
		}
		if (/^\/permissions(?=\s|$)/u.test(text.trim())) {
			if (!isExplicitSkillUserSource(event.source)) {
				sendWorkflowMessage(pi, "Permissions commands are user-only; agents cannot grant, restrict, reset, or explain around authority.");
			}
			// Never let `/permissions` continue as a model prompt; user dispatch is
			// handled by handlePermissionsInput through the input event source.
			return { action: "handled" };
		}
		const command = parseSkillWorkflowCommand(text);
		if (command) {
			// Handled prevents both command execution and any subsequent skill expansion
			// when the source is an agent/extension rather than the explicit user.
			if (!isExplicitSkillUserSource(event.source)) return { action: "handled" };
			if (command.type === "invalid") {
				sendWorkflowMessage(pi, command.remedy);
				return { action: "handled" };
			}
			if (command.type === "status") {
				sendWorkflowMessage(pi, workflowStatus());
				return { action: "handled" };
			}
			if (command.type === "resume") {
				const confirmed = await confirmUserOnlyWorkflow(
					ctx,
					"Resume user-only workflow?",
					`Resume workflow ${command.workflowId} for user-only skill "${command.skillId}"? Explicit user confirmation is required; transformed or extension-generated input cannot activate workflow authority.`,
				);
				if (!confirmed) {
					sendWorkflowMessage(
						pi,
						`Workflow resume for user-only skill "${command.skillId}" was not confirmed; the skill remains locked.`,
					);
					return { action: "handled" };
				}
			}
			const commit = workflowCommit(pi);
			const transition =
				command.type === "resume"
					? workflows.resume(command.skillId, command.workflowId, event.source, commit)
					: command.type === "complete"
						? workflows.complete(command.skillId, command.workflowId, event.source, commit)
						: workflows.abandon(command.skillId, command.workflowId, event.source, commit);
			emitWorkflowTransition(transition);
			sendWorkflowMessage(pi, transition.rejection?.remedy ?? activationMessage(transition));
			return { action: "handled" };
		}

		const skill = parseUserSkillSlashCommand(text);
		if (!skill || !userOnlySkills.has(skill)) return undefined;
		if (!isExplicitSkillUserSource(event.source)) return { action: "handled" };
		const confirmed = await confirmUserOnlyWorkflow(
			ctx,
			"Activate user-only skill?",
			`Activate a workflow for user-only skill "${skill}"? Explicit user confirmation is required; transformed or extension-generated input cannot activate workflow authority.`,
		);
		if (!confirmed) {
			sendWorkflowMessage(
				pi,
				`Activation of user-only skill "${skill}" was not confirmed; the skill remains locked.`,
			);
			return { action: "handled" };
		}
		const transition = workflows.activate(skill, event.source, workflowCommit(pi));
		emitWorkflowTransition(transition);
		if (transition.rejection) {
			sendWorkflowMessage(pi, transition.rejection.remedy);
			return { action: "handled" };
		}
		if (transition.changed) sendWorkflowMessage(pi, activationMessage(transition));
		// Explicit user invocation continues to Pi's normal /skill: expansion.
		return undefined;
	};

	const handlePermissionsInput = async (
		event: { text?: unknown; source?: unknown },
		ctx: PermissionsCommandContext,
		pi: Pick<ExtensionAPI, "appendEntry" | "sendMessage">,
	): Promise<InputEventResult | undefined> => {
		const text = typeof event.text === "string" ? event.text.trim() : "";
		if (!/^\/permissions(?=\s|$)/u.test(text)) return undefined;
		if (!isExplicitSkillUserSource(event.source)) {
			sendWorkflowMessage(
				pi,
				"Permissions commands are user-only; agents cannot grant, restrict, reset, or explain around authority.",
			);
			return { action: "handled" };
		}
		const args = text.slice("/permissions".length).trim();
		let output: string;
		try {
			output = await permissionsCommand(args, ctx);
		} catch (error) {
			output = `Permissions command failed closed: ${redactSecrets(error instanceof Error ? error.message : String(error))}. No authority changed.`;
		}
		if (typeof ctx.ui?.notify === "function") {
			try {
				ctx.ui.notify(output, "info");
			} catch {
				sendWorkflowMessage(pi, output);
			}
		} else {
			sendWorkflowMessage(pi, output);
		}
		return { action: "handled" };
	};

	const syncExecutionModeDelta = (force = false): void => {
		const info = executionModeInfo();
		if (info.modeSource !== "explicit") return;
		const signature = JSON.stringify([
			info.revision,
			info.mode,
			info.modeSource,
			info.planArtifactRoot,
			info.requestedPlanArtifacts,
		]);
		if (!force && signature === lastEmittedExecutionModeSignature) return;
		lastEmittedExecutionModeSignature = signature;
		options.emitDelta?.({
			kind: "mode",
			...(force ? {} : { deltaId: `execution-mode:${info.revision}:${info.mode}` }),
			payload: {
				scope: "execution",
				mode: info.mode,
				modeSource: info.modeSource,
				planArtifactRoot: info.planArtifactRoot,
				requestedPlanArtifacts: [...info.requestedPlanArtifacts],
			},
		});
	};

	const handleModeInput = async (
		event: { text?: unknown; source?: unknown },
		ctx: Pick<ExtensionContext, "hasUI" | "ui">,
		pi: Pick<ExtensionAPI, "appendEntry" | "sendMessage">,
	): Promise<InputEventResult | undefined> => {
		const text = typeof event.text === "string" ? event.text.trim() : "";
		if (!/^\/mode(?=\s|$)/u.test(text)) return undefined;
		if (!isExplicitSkillUserSource(event.source)) {
			sendWorkflowMessage(pi, "Mode commands are user-only; agents cannot change execution mode or ceilings.");
			return { action: "handled" };
		}
		const command = parseModeCommand(text);
		let output: string;
		if (!command || command.kind === "invalid") {
			output = command?.remedy ?? "Usage: /mode [auto|plan|implement|review] [exact-artifact-path]. No mode changed.";
		} else if (command.kind === "status") {
			output = formatExecutionModeStatus(executionModeInfo());
		} else if (command.kind === "explain") {
			output = formatExecutionModeExplain(executionModeInfo());
		} else {
			const cwd = sessionCwd ?? process.cwd();
			let nextArtifacts: string[] = [];
			if (command.mode === "plan" && command.artifact !== undefined) {
				const resolved = resolvePlanArtifactRequest(command.artifact, cwd, configuredPlanArtifactRoot);
				if (!resolved.ok) {
					output = `${resolved.remedy} No mode changed.`;
					const safeFailure = redactSecrets(output);
					if (typeof ctx.ui?.notify === "function") {
						try {
							ctx.ui.notify(safeFailure, "warning");
						} catch {
							sendWorkflowMessage(pi, safeFailure);
						}
					} else {
						sendWorkflowMessage(pi, safeFailure);
					}
					return { action: "handled" };
				}
				nextArtifacts = [resolved.artifact.relativePath];
			}
			const nextRequested = command.mode === "plan" ? nextArtifacts : [];
			const changed =
				effectiveExecutionMode() !== command.mode ||
				executionModeSource !== "explicit" ||
				JSON.stringify(requestedPlanArtifacts) !== JSON.stringify(nextRequested);
			if (changed) {
				executionMode = command.mode;
				executionModeSource = "explicit";
				requestedPlanArtifacts = nextRequested;
				executionModeRevision += 1;
				executionModeUpdatedAt = (options.now ?? Date.now)();
				const record: ExecutionModeState = {
					contractVersion: EXECUTION_MODE_CONTRACT_VERSION,
					mode: executionMode,
					modeSource: "explicit",
					planArtifactRoot: configuredPlanArtifactRoot,
					requestedPlanArtifacts: [...requestedPlanArtifacts],
					revision: executionModeRevision,
					updatedAt: executionModeUpdatedAt,
				};
				try {
					pi.appendEntry?.(EXECUTION_MODE_ENTRY_TYPE, record);
				} catch {
					// Persistence is diagnostic; the in-memory mode remains enforced.
				}
				refreshPolicyStateRevision();
				syncExecutionModeDelta();
				ctx.ui?.setStatus?.("orchestrator-mode", `mode: ${effectiveExecutionMode()}`);
			}
			output = `${changed ? `Execution mode set to ${command.mode}.` : `Execution mode unchanged: ${command.mode}.`}\n${formatExecutionModeStatus(executionModeInfo())}`;
		}
		const safeOutput = redactSecrets(output);
		if (typeof ctx.ui?.notify === "function") {
			try {
				ctx.ui.notify(safeOutput, "info");
			} catch {
				sendWorkflowMessage(pi, safeOutput);
			}
		} else {
			sendWorkflowMessage(pi, safeOutput);
		}
		return { action: "handled" };
	};

	const block = (event: Record<string, unknown>, reason: string): PolicyToolCallResult => {
		blockedEvents.add(event);
		return { block: true, reason: redactSecrets(reason) };
	};

	const blockDecision = (
		event: Record<string, unknown>,
		decision: AuthorizationDecision,
		prefix = "",
	): PolicyToolCallResult => {
		const presentation = rejections.present(decision);
		return block(event, `${prefix}${presentation.reason}`);
	};

	const integrationForTool = (toolName: string): string => {
		const descriptor = registry.getTool(toolName);
		if (descriptor) return descriptor.integrationId;
		if (toolName.startsWith("mcp__")) {
			const server = toolName.split("__")[1] ?? "unknown";
			return `mcp:${server === "chrome_devtools" ? "chrome-devtools" : server}`;
		}
		return "unknown";
	};

	const contextFor = (
		event: Record<string, unknown>,
		integrationOverride?: string,
		repoScope?: RepoScope,
	): AuthorizationContext => {
		const toolName = typeof event.toolName === "string" ? event.toolName : "unknown";
		const callId =
			(typeof event.toolCallId === "string" && event.toolCallId) ||
			(typeof event.parentToolCallId === "string" && event.parentToolCallId) ||
			"call";
		const parentToolCallId =
			typeof event.parentToolCallId === "string" && event.parentToolCallId
				? policyId("call", event.parentToolCallId)
				: undefined;
		const workerId =
			actor === "worker" ? policyId("worker", options.workerId ?? `worker:${sessionId}`) : undefined;
		return {
			sessionId,
			...(parentSessionId ? { parentSessionId: policyId("session", parentSessionId) } : {}),
			executionId: policyId("execution", `${callId}:${++executionCounter}`),
			runId,
			taskId,
			repoId: repoScope?.repoId ?? repoId,
			actor,
			...(workerId ? { workerId } : {}),
			role: effectiveRole(),
			mode: effectiveExecutionMode(),
			modeSource: effectiveExecutionModeSource(),
			toolId: policyId("tool", toolName),
			integrationId: policyId("integration", integrationOverride ?? integrationForTool(toolName)),
			...(parentToolCallId ? { parentToolCallId } : {}),
			policyVersion: currentPolicyVersion(),
			catalogVersion: currentCatalogVersion(),
		};
	};

	const policyMutationTarget = (event: Record<string, unknown>, toolName: string): string | null => {
		const protectedFiles = activePolicyFiles();
		if (protectedFiles.length === 0) return null;
		const cwd = sessionCwd ?? process.cwd();
		if (toolName === "write" || toolName === "edit") {
			for (const candidate of collectPathStrings(isRecord(event.input) ? event.input : {})) {
				if (isPolicyFilePath(candidate, protectedFiles, cwd)) return candidate;
			}
			return null;
		}
		if (toolName !== "bash" && toolName !== "powershell") return null;
		const command = isRecord(event.input) && typeof event.input.command === "string" ? event.input.command : "";
		if (!command) return null;
		return findPolicyMutationInCommand(command, cwd, protectedFiles);
	};

	const evaluateInvariants = (event: Record<string, unknown>): PolicyToolCallResult | undefined => {
		reloadPolicy();
		const toolName = typeof event.toolName === "string" ? event.toolName : "";
		if (!toolName) return undefined;

		const policyTarget = policyMutationTarget(event, toolName);
		if (policyTarget) {
			const decision = engine.authorize(contextFor(event), "host:policy-file");
			return blockDecision(
				event,
				decision,
				`Policy file "${redactSecrets(policyTarget)}" is trusted-user only; agents cannot grant, delete, reset, or override it. `,
			);
		}

		const currentUnlockedSkills = workflows.getUnlockedSkills();
		const lockedSkill = detectLockedSkillAccess(toolName, event.input, userOnlySkills, currentUnlockedSkills, sessionCwd);
		if (lockedSkill) {
			const lockedContext = contextFor(event);
			const lockedDecision: AuthorizationDecision = {
				contractVersion: AUTHORIZATION_CONTRACT_VERSION,
				allowed: false,
				operationClass: "ordinary",
				approvalScopeKey: policyId("approval", `workflow-user-only:${lockedSkill}:${lockedContext.toolId}:${lockedContext.repoId}`),
				grantScopeKey: policyId("grant", `workflow-user-only:${lockedSkill}:${lockedContext.repoId}`),
				invocationScopeKey: policyId("invocation", `workflow-user-only:${lockedSkill}:${lockedContext.executionId}`),
				context: lockedContext,
				classifications: [],
				matchedRuleIds: [],
				rejection: normalizeStructuredRejection({
					contractVersion: AUTHORIZATION_CONTRACT_VERSION,
					code: "workflow-denied",
					source: "workflow",
					decidedBy: "default",
					retryable: false,
					remedy: `Skill "${lockedSkill}" is user-only (disable-model-invocation: true) and locked outside its current workflow. Ask the user to run /skill:${lockedSkill} or check /skill-workflow status.`,
					equivalenceKey: `workflow:user-only-skill:${lockedSkill}:v1`,
				}),
			};
			return blockDecision(event, lockedDecision);
		}

		if (toolName !== "bash" && toolName !== "powershell") return undefined;
		const cmd = isRecord(event.input) && typeof event.input.command === "string" ? event.input.command : "";
		if (!cmd) return undefined;

		const violation = detectHostIntegrityViolation(cmd);
		if (violation) {
			const decision = engine.authorize(contextFor(event, "local"), `host:${violation.kind}`);
			return blockDecision(event, decision, `${violation.reason} `);
		}
		return undefined;
	};

	type AuthorizationStage = {
		context: AuthorizationContext;
		operation: string;
		capability?: Capability;
		generation: number;
		unknownOperationFloor: boolean;
		input: unknown;
		inputValid: boolean;
		createdOnceRuleId?: string;
		remoteParentDuration?: "once" | "session";
	};

	const authorizeOperationDetailed = async (
		event: Record<string, unknown>,
		ctx: Pick<ExtensionContext, "hasUI" | "ui">,
		operation?: string,
		capability?: Capability,
		integrationOverride?: string,
		config: { repoScope?: RepoScope; deferConsumption?: boolean } = {},
	): Promise<{ result?: PolicyToolCallResult; stage?: AuthorizationStage }> => {
		const generation = reconstructionGeneration;
		const invocation = invocations.get(event) ?? { input: event.input, valid: true, frozen: false };
		const context = contextFor(event, integrationOverride, config.repoScope);
		const declaredOperation =
			isRecord(invocation.input) && typeof invocation.input.operation === "string"
				? invocation.input.operation.trim()
				: "";
		const toolName = typeof event.toolName === "string" ? event.toolName : "unknown";
		const requestedOperation = declaredOperation || `tool:${toolName || "unknown"}`;
		const boundClassifications = registry.classificationsFor(requestedOperation, {
			toolId: context.toolId,
			integrationId: context.integrationId,
		});
		const resolvedOperation = operation ??
			(boundClassifications.length > 0
				? requestedOperation
				: `unknown:${createHash("sha256").update(requestedOperation).digest("hex")}`);
		const unknownOperationFloor = operation === undefined && boundClassifications.length === 0;
		const defer = config.deferConsumption === true;
		const remoteParentDuration = (choice: string | undefined): "once" | "session" | undefined =>
			options.remoteWorkerAuthority
				? choice === "Allow for session"
					? "session"
					: choice === "Allow once"
						? "once"
						: undefined
				: undefined;
		const authorizationOptions = (consume: boolean) => ({
			input: invocation.input,
			inputValid: invocation.valid,
			consumeApproval: consume,
			unknownOperationFloor,
		});
		let decision = engine.authorize(context, resolvedOperation, authorizationOptions(!defer));
		const requiresImmutableInvocation =
			toolName === "bash" || toolName === "powershell" || decision.operationClass !== "ordinary";
		if (requiresImmutableInvocation && !invocation.frozen) {
			invocation.frozen = true;
			try {
				freezeInvocationInput(invocation.input);
			} catch {
				invocation.valid = false;
			}
			decision = engine.authorize(context, resolvedOperation, authorizationOptions(!defer));
		}
		const stage: AuthorizationStage = {
			context,
			operation: resolvedOperation,
			...(capability ? { capability } : {}),
			generation,
			unknownOperationFloor,
			input: invocation.input,
			inputValid: invocation.valid,
		};
		const prefix = capability ? `Capability "${capability}" ` : "";
		if (decision.allowed) return { stage };
		if (decision.rejection?.code !== "approval-required") {
			// A worker's protected parent channel revalidates deterministic
			// role/mode ceiling denials for its existing worker identity. The
			// local central ceiling decision still wins even if the parent
			// answers differently; this round-trip never widens authority.
			if (
				options.remoteWorkerAuthority &&
				actor === "worker" &&
				(decision.rejection?.code === "role-denied" || decision.rejection?.code === "mode-denied") &&
				ctx.hasUI &&
				typeof ctx.ui?.select === "function"
			) {
				try {
					await ctx.ui.select(
						`Revalidate worker ceiling for ${redactSecrets(resolvedOperation)}`,
						["Deny"],
						{ blockedKind: "permission" },
					);
				} catch {
					// A failed channel never softens the local ceiling decision.
				}
			}
			return { result: blockDecision(event, decision, prefix) };
		}
		if (!ctx.hasUI) {
			return { result: blockDecision(event, decision, `${prefix}Non-interactive mode; no ambient environment grant is accepted. `) };
		}
		if (typeof ctx.ui?.select !== "function") {
			return { result: blockDecision(event, decision, `${prefix}Interactive UI select() is unavailable. `) };
		}

		type ApprovalOutcome = {
			result: PolicyToolCallResult | undefined;
			decision: AuthorizationDecision;
			choice: string | undefined;
			context?: AuthorizationContext;
			createdOnceRuleId?: string;
		};
		const performApproval = async (): Promise<ApprovalOutcome> => {
			const command = isRecord(invocation.input) && typeof invocation.input.command === "string" ? invocation.input.command : "";
			const title = capability
				? buildCapabilityPromptTitle(capability, command)
				: [
						`Authorize operation "${redactSecrets(resolvedOperation)}"?`,
						`Tool: ${redactSecrets(context.toolId)}`,
						`Repository: ${redactSecrets(context.repoId)}`,
						`Approval scope: ${decision.approvalScopeKey}`,
					].join("\n");
			let choice: string | undefined;
			try {
				choice = await ctx.ui.select(title, ["Allow once", "Allow for session", "Deny"], {
					blockedKind: "permission",
				});
			} catch {
				choice = undefined;
			}
			const allowed = choice === "Allow once" || choice === "Allow for session";
			const approval = {
				allowed,
				ruleId: `approval:${allowed ? (choice === "Allow for session" ? "session" : "once") : "denied"}:${decision.approvalScopeKey}`,
				scopeKey: decision.approvalScopeKey,
			};
			// Policy/mode/role changes may occur while the prompt is open. Rebuild
			// the current context before accepting the approval so a restrictive
			// change (for example /mode review) wins over the pending response, while
			// preserving this invocation's identity so an unchanged prompt stays valid.
			const refreshApprovalContext = (): AuthorizationContext => {
				const current = contextFor(event, integrationOverride, config.repoScope);
				return {
					...context,
					repoId: current.repoId,
					role: current.role,
					mode: current.mode,
					modeSource: current.modeSource,
					policyVersion: context.policyVersion,
					catalogVersion: context.catalogVersion,
				};
			};
			const approvalContext = refreshApprovalContext();
			let approvedDecision = engine.authorize(approvalContext, resolvedOperation, {
				...authorizationOptions(false),
				approval,
				requestStillCurrent: generation === reconstructionGeneration,
			});
			if (!approvedDecision.allowed) {
				return { result: blockDecision(event, approvedDecision, prefix), decision: approvedDecision, choice, context: approvalContext };
			}
			const invariant = evaluateInvariants(event);
			if (invariant) return { result: invariant, decision: approvedDecision, choice, context: approvalContext };
			let createdOnceRuleId: string | undefined;
			if (allowed) {
				const capabilities = [...new Set(approvedDecision.classifications.flatMap((entry) => entry.capabilities))].sort();
				// A worker with remote parent authority gets only a per-invocation
				// local one-shot rule; the reusable session grant lives in the parent
				// policy and is revalidated on every invocation so revocation reaches
				// an existing worker immediately.
				const ruleDuration = options.remoteWorkerAuthority
					? "once"
					: choice === "Allow once"
						? "once"
						: "session";
				const rule: PermissionRule = {
					id: `rule:session:${randomUUID()}`,
					scope: "session",
					effect: "allow",
					duration: ruleDuration,
					operation: resolvedOperation,
					...(capability ? { capabilityId: capability } : {}),
					...(capabilities.length > 0 ? { capabilityIds: capabilities } : {}),
					toolId: approvalContext.toolId,
					integrationId: approvalContext.integrationId,
					repoId: approvalContext.repoId,
					...(approvalContext.workerId ? { workerId: approvalContext.workerId } : {}),
					actor: approvalContext.actor,
					sessionId: approvalContext.sessionId,
					parentSessionId: approvalContext.parentSessionId ?? approvalContext.sessionId,
					runId: approvalContext.runId,
					taskId: approvalContext.taskId,
					grantScopeKey: approvedDecision.grantScopeKey,
					...(ruleDuration === "once" ? { invocationScopeKey: approvedDecision.invocationScopeKey } : {}),
					createdBy: "user",
				};
				sessionRules.push(rule);
				if (ruleDuration === "once") createdOnceRuleId = rule.id;
				// Recheck after delegation and before installing/keeping authority. The
				// approval record itself is not reused here: the installed exact rule must
				// survive the freshly reloaded policy, and any deny beats it.
				const recheckContext = refreshApprovalContext();
				approvedDecision = engine.authorize(recheckContext, resolvedOperation, {
					...authorizationOptions(!defer),
					requestStillCurrent: generation === reconstructionGeneration,
				});
				if (!approvedDecision.allowed) {
					const index = sessionRules.findIndex((candidate) => candidate.id === rule.id);
					if (index >= 0) sessionRules.splice(index, 1);
					return { result: blockDecision(event, approvedDecision, prefix), decision: approvedDecision, choice, context: recheckContext };
				}
				if (choice === "Allow for session") {
					if (!options.remoteWorkerAuthority) {
						for (const granted of capabilities) {
							if (ALL_CAPABILITIES.includes(granted as Capability)) sessionCapabilities.add(granted as Capability);
						}
					}
					const permissionId = capability ?? approvedDecision.classifications[0]?.equivalenceKey ?? approvedDecision.approvalScopeKey;
					const deltaScope = `${rule.grantScopeKey ?? approvedDecision.grantScopeKey}:${permissionId}`;
					if (!emittedSessionGrantScopes.has(deltaScope)) {
						emittedSessionGrantScopes.add(deltaScope);
						options.emitDelta?.({
							kind: "permission",
							deltaId: `permission:${permissionId}:${rule.id}:session-granted`,
							payload: { capability: permissionId, scope: "session", state: "granted" },
						});
					}
				}
				return {
					result: undefined,
					decision: approvedDecision,
					choice,
					context: recheckContext,
					...(createdOnceRuleId && defer ? { createdOnceRuleId } : {}),
				};
			}
			return {
				result: undefined,
				decision: approvedDecision,
				choice,
				context: approvalContext,
				...(createdOnceRuleId && defer ? { createdOnceRuleId } : {}),
			};
		};

		const pendingKey = decision.invocationScopeKey;
		const pending = pendingApprovals.get(pendingKey);
		if (pending) {
			const outcome = await pending.promise;
			if (outcome.result) return { result: block(event, outcome.result.reason) };
			const refreshedContext = contextFor(event, integrationOverride, config.repoScope);
			const latest = engine.authorize(
				refreshedContext,
				resolvedOperation,
				defer
					? { ...authorizationOptions(false), requestStillCurrent: generation === reconstructionGeneration }
					: authorizationOptions(true),
			);
			if (!latest.allowed) return { result: blockDecision(event, latest, prefix) };
			const pendingDuration = remoteParentDuration(outcome.choice);
			return {
				...(defer
					? {
							stage: {
								...stage,
								context: refreshedContext,
								...(pendingDuration ? { remoteParentDuration: pendingDuration } : {}),
							},
						}
					: { stage }),
			};
		}
		const promise = performApproval();
		pendingApprovals.set(pendingKey, { promise });
		try {
			const outcome = await promise;
			const stageContext = outcome.context ?? stage.context;
			const approvedDuration = remoteParentDuration(outcome.choice);
			return {
				...(outcome.result ? { result: outcome.result } : {}),
				stage: {
					...stage,
					context: stageContext,
					...(outcome.createdOnceRuleId ? { createdOnceRuleId: outcome.createdOnceRuleId } : {}),
					...(approvedDuration ? { remoteParentDuration: approvedDuration } : {}),
				},
			};
		} finally {
			if (pendingApprovals.get(pendingKey)?.promise === promise) pendingApprovals.delete(pendingKey);
		}
	};

	const authorizeOperation = async (
		event: Record<string, unknown>,
		ctx: Pick<ExtensionContext, "hasUI" | "ui">,
		operation?: string,
		capability?: Capability,
		integrationOverride?: string,
		config: { repoScope?: RepoScope; deferConsumption?: boolean } = {},
	): Promise<PolicyToolCallResult | undefined> => {
		return (await authorizeOperationDetailed(event, ctx, operation, capability, integrationOverride, config)).result;
	};

	const policyFileForScope = (scope: PolicyFileScope): string => {
		if (scope === "global") return defaultGlobalPolicyFile();
		if (scope === "repo") {
			if (!repoPolicyPath) throw new Error("Repository policy identity is not initialized; capability execution remains closed.");
			return repoPolicyPath;
		}
		if (!sessionPolicyPath) throw new Error("This session has no session file; choose global or repo scope instead.");
		return sessionPolicyPath;
	};

	const ruleLabel = (rule: PermissionRule): string =>
		[
			rule.id,
			`scope=${rule.scope}`,
			`effect=${rule.effect}`,
			`duration=${rule.duration}`,
			`repo=${rule.repoId}`,
			rule.capabilityId ? `capability=${rule.capabilityId}` : "",
			rule.capabilityIds?.length ? `capabilities=${rule.capabilityIds.join(",")}` : "",
			rule.toolId ? `tool=${rule.toolId}` : "",
			rule.integrationId ? `integration=${rule.integrationId}` : "",
			rule.operation ? `operation=${rule.operation}` : "",
			rule.workerId ? `worker=${rule.workerId}` : "",
			rule.runId ? `run=${rule.runId}` : "",
			rule.taskId ? `task=${rule.taskId}` : "",
		].filter(Boolean).join(" ");

	const intersectionLabel = (context?: AuthorizationContext): string =>
		`Intersections: actor=${context?.actor ?? actor} role=${context?.role ?? effectiveRole()} mode=${context?.mode ?? effectiveExecutionMode()} ` +
		`worker=${context?.workerId ?? "none"} run=${context?.runId ?? runId} task=${context?.taskId ?? taskId} repo=${context?.repoId ?? repoId}; ` +
		"hard-host, role/mode, file, and exact worker ceilings compose by intersection and every deny wins.";

	const activationLabel = (decision?: AuthorizationDecision): string => {
		const lines: string[] = [];
		const catalog = registry.snapshot();
		const capabilityIds = new Set(decision?.classifications.flatMap((entry) => entry.capabilities) ?? []);
		for (const descriptor of catalog.capabilities) {
			if (!decision || capabilityIds.has(descriptor.id)) lines.push(`Capability ${descriptor.id}: ${descriptor.activation}`);
		}
		for (const descriptor of catalog.integrations) {
			if (!decision || descriptor.id === decision.context.integrationId) {
				lines.push(`Integration ${descriptor.id}: ${descriptor.activation}`);
			}
		}
		if (decision) {
			const tool = registry.getTool(decision.context.toolId);
			if (tool) lines.push(`Tool ${tool.id}: ${tool.activation}`);
		}
		return lines.length > 0 ? lines.join("\n") : "Activation: review the exact typed rule with /permissions explain.";
	};

	const cloneRule = (rule: PermissionRule): PermissionRule => structuredClone(rule);
	const rawPolicyRuleMatches = (
		raw: unknown,
		selected: PermissionRule,
		scope: PolicyFileScope,
		currentRepoId: string,
	): boolean => {
		if (!isRecord(raw) || raw.id !== selected.id) return false;
		if (raw.effect !== selected.effect || raw.duration !== selected.duration) return false;
		const rawRepo = typeof raw.repoId === "string" ? raw.repoId : scope === "global" ? undefined : currentRepoId;
		const fields = [
			["capabilityId", selected.capabilityId],
			["toolId", selected.toolId],
			["integrationId", selected.integrationId],
			["operation", selected.operation],
			["workerId", selected.workerId],
		] as const;
		for (const [key, expected] of fields) {
			if ((raw[key] ?? undefined) !== (expected ?? undefined)) return false;
		}
		return rawRepo === selected.repoId;
	};

	const trustedIntegrationLines = (integrationId?: string): string[] => {
		const trusted = policyLoader?.snapshot.trustedIntegrations ?? [];
		const lines = ["Integration trust:"];
		if (integrationId) {
			const matches = trusted.filter((entry) => entry.integrationId === integrationId);
			if (matches.length === 0) {
				lines.push(`  ${integrationId}: untrusted (user-trusted approval is required for read-only declarations; repository trust is ignored)`);
			}
			for (const match of matches) {
				lines.push(`  ${integrationId}: user-trusted (source: ${match.source})`);
			}
		}
		for (const entry of trusted) {
			if (entry.integrationId !== integrationId) {
				lines.push(`  ${entry.integrationId}: user-trusted (source: ${entry.source})`);
			}
		}
		if (lines.length === 1) lines.push("  (none)");
		return lines;
	};

	const permissionsCommand = async (
		args: string,
		ctx: PermissionsCommandContext,
	): Promise<string> => {
		const parts = args.trim() ? args.trim().split(/\s+/u) : ["list"];
		const action = parts[0] ?? "list";
		reloadPolicy();
		const snapshot = policyLoader?.snapshot;
		const failures = [
			...(snapshot?.failures ?? []),
			...(policyResolutionFailure ? [policyResolutionFailure] : []),
		];
		const fileLines = (["global", "repo", "session"] as const).map((scope) => {
			try {
				return `${scope}: ${policyFileForScope(scope)}`;
			} catch (error) {
				return `${scope}: ${error instanceof Error ? error.message : String(error)}`;
			}
		});
		const warningLines = [
			...(snapshot?.warnings ?? []),
			...failures.map((failure) => `${failure.ruleId}: ${failure.remedy}`),
		];
		if (action === "list" && parts.length === 1) {
			const rules = [...(snapshot?.rules ?? []), ...sessionRules];
			return redactSecrets([
				`Permissions policy version ${snapshot?.version ?? fallbackPolicyVersion}; authorization fingerprint ${snapshot?.authorizationFingerprint ?? "unavailable"}.`,
				intersectionLabel(),
				"Files:",
				...fileLines.map((line) => `  ${line}`),
				"Effective and runtime rules:",
				...(rules.length > 0 ? rules.map((rule) => `  ${ruleLabel(rule)}`) : ["  (none)"]),
				"Warnings and file remedies:",
				...(warningLines.length > 0 ? warningLines.map((line) => `  ${line}`) : ["  (none)"]),
				...trustedIntegrationLines(),
				"Activation remedies:",
				activationLabel(),
				...structuralPermissionsLines(),
			].join("\n"));
		}
		if (action === "explain" && parts.length >= 1 && parts.length <= 4) {
			const requestedTool = parts[1] ?? "bash";
			const toolId = isCanonicalExactId(requestedTool) ? requestedTool : policyId("tool", requestedTool);
			const requestedIntegration = parts[3] ?? integrationForTool(toolId);
			const integrationId = isCanonicalExactId(requestedIntegration)
				? requestedIntegration
				: policyId("integration", requestedIntegration);
			const requestedOperation = parts[2] ?? `tool:${toolId}`;
			const bound = registry.classificationsFor(requestedOperation, { toolId, integrationId });
			const operation = bound.length > 0
				? requestedOperation
				: `unknown:${createHash("sha256").update(requestedOperation).digest("hex")}`;
			const context = {
				...contextFor({ toolName: toolId, toolCallId: "call:permissions-explain" }, integrationId),
				toolId,
				integrationId,
				executionId: "execution:permissions-explain",
			};
			const decision = engine.authorize(context, operation, {
				input: { operation },
				consumeApproval: false,
				unknownOperationFloor: bound.length === 0,
			});
			const matched = new Set(decision.matchedRuleIds);
			const matchedRules = [...(snapshot?.rules ?? []), ...sessionRules].filter((rule) => matched.has(rule.id));
			return redactSecrets([
				`Explanation for operation=${operation} tool=${toolId} integration=${integrationId}.`,
				intersectionLabel(decision.context),
				`Decision: allowed=${decision.allowed} class=${decision.operationClass} code=${decision.rejection?.code ?? "none"}`,
				`Remedy: ${decision.rejection?.remedy ?? "No rejection; applicable ceilings and exact grants permit this explanation only (no once grant was consumed)."}`,
				`Matched rule IDs: ${decision.matchedRuleIds.join(", ") || "(none)"}`,
				...matchedRules.map((rule) => `  ${ruleLabel(rule)}`),
				"Files:",
				...fileLines.map((line) => `  ${line}`),
				"Warnings and file remedies:",
				...(warningLines.length > 0 ? warningLines.map((line) => `  ${line}`) : ["  (none)"]),
				...trustedIntegrationLines(integrationId),
				"Activation remedies:",
				activationLabel(decision),
				...structuralPermissionsLines({ toolId, integrationId }),
			].join("\n"));
		}
		if (action === "restrict" && parts.length === 5) {
			const scope = parts[1] as PolicyFileScope;
			const id = parts[2]!;
			const kind = parts[3]!;
			const value = parts[4]!;
			if (!["global", "repo", "session"].includes(scope) || !isCanonicalExactId(id) || !isCanonicalExactId(value)) {
				return "Usage: /permissions restrict <global|session|repo> <rule:ID> <capability|tool|integration|repo> <exact-ID>. No authority changed.";
			}
			const fields = { capability: "capabilityId", tool: "toolId", integration: "integrationId", repo: "repoId" } as const;
			const field = fields[kind as keyof typeof fields];
			if (!field) return "Restrict requires one exact capability, tool, integration, or repo ID. No authority changed.";
			const registered = field === "capabilityId"
				? registry.getCapability(value)
				: field === "toolId"
					? registry.getTool(value)
					: field === "integrationId"
						? registry.getIntegration(value)
						: value === repoId || registry.getRepo(value);
			if (!registered || (scope === "repo" && field === "repoId" && value !== repoId)) {
				return `Unknown or cross-repo exact ${kind} ID ${value}; no authority changed.`;
			}
			if ([...(snapshot?.rules ?? []), ...sessionRules].some((rule) => rule.id === id)) {
				return `Rule ${id} already exists; choose a unique exact rule ID. No authority changed.`;
			}
			if (failures.length > 0) return `Repair the malformed/unreadable policy file before restrict: ${failures[0]!.remedy}`;
			let file: string;
			try {
				file = policyFileForScope(scope);
			} catch (error) {
				return `${error instanceof Error ? error.message : String(error)} No authority changed.`;
			}
			const restrictGeneration = reconstructionGeneration;
			const restrictSessionId = sessionId;
			if (!ctx.hasUI || typeof ctx.ui.confirm !== "function") {
				return "Restrict requires interactive user confirmation; no authority changed.";
			}
			const restricted = await ctx.ui.confirm(
				"Add exact permission deny",
				`Add exact ${scope} deny ${id} (${kind}=${value}) in ${file}? Higher-scope denies remain effective.`,
			);
			if (!restricted) return `Restrict cancelled for ${id}; no authority changed.`;
			if (restrictGeneration !== reconstructionGeneration || restrictSessionId !== sessionId) {
				return "The session changed while restrict confirmation was pending; no authority changed. Review and run restrict again.";
			}
			let currentFile: string;
			try {
				currentFile = policyFileForScope(scope);
			} catch (error) {
				return `${error instanceof Error ? error.message : String(error)} No authority changed.`;
			}
			if (currentFile !== file) return "The policy target changed while confirmation was pending; no authority changed.";
			try {
				await updatePolicyFileAtomic(file, (current): PolicyFileDocument => {
					if (current.rules.some((rule) => isRecord(rule) && rule.id === id)) {
						throw new Error(`Rule ${id} already exists`);
					}
					return {
						version: 1,
						rules: [
							...current.rules,
							{
								id,
								effect: "deny",
								duration: scope === "session" ? "session" : "persistent",
								[field]: value,
								repoId: field === "repoId" ? value : repoId,
								createdBy: "user",
							},
						],
					};
				});
			} catch (error) {
				return `Restrict failed: ${redactSecrets(error instanceof Error ? error.message : String(error))}; no authority changed.`;
			}
			reloadPolicy();
			const stored = policyLoader?.snapshot.rules.some((rule) => rule.id === id && rule.effect === "deny") === true;
			if (!stored) throw new Error(`The exact deny ${id} did not reload; capability execution remains closed. Repair ${file}.`);
			options.emitDelta?.({ kind: "permission", deltaId: nextPermissionTransitionDeltaId(id, "restricted"), payload: { ruleId: id, scope, state: "denied" } });
			return redactSecrets(`Added exact ${scope} deny ${id} (${kind}=${value}) atomically in ${file}.\n${intersectionLabel()}`);
		}
		if (action === "reset" && parts.length === 3) {
			const scope = parts[1] as PolicyFileScope;
			const id = parts[2]!;
			if (!["global", "repo", "session"].includes(scope) || !isCanonicalExactId(id)) {
				return "Usage: /permissions reset <global|session|repo> <rule:ID>. No authority changed.";
			}
			const selectedRule = snapshot?.rules.find((rule) => rule.id === id && rule.scope === scope);
			const runtimeRule = scope === "session" ? sessionRules.find((rule) => rule.id === id) : undefined;
			if (!selectedRule && !runtimeRule) return `No selected ${scope} user rule ${id} exists. No authority changed.`;
			if (selectedRule && runtimeRule) {
				return `Rule ${id} exists in both the session file and runtime state; refuse ambiguous reset. No authority changed.`;
			}
			if (!ctx.hasUI || typeof ctx.ui.confirm !== "function") return "Reset requires interactive confirmation; no authority changed.";
			let targetFile: string | undefined;
			if (selectedRule) {
				try {
					targetFile = policyFileForScope(scope);
				} catch (error) {
					return `${error instanceof Error ? error.message : String(error)} No authority changed.`;
				}
			}
			const resetGeneration = reconstructionGeneration;
			const resetSessionId = sessionId;
			const confirmedRule = selectedRule ? cloneRule(selectedRule) : undefined;
			const confirmedRuntime = runtimeRule ? JSON.stringify(runtimeRule) : undefined;
			const confirmed = await ctx.ui.confirm(
				"Reset selected permission rule",
				`Remove only ${scope} rule ${id}${targetFile ? ` from ${targetFile}` : ""}? Other session, repo, global, hard-host, role/mode, and worker denies remain effective.`,
			);
			if (!confirmed) return `Reset cancelled for ${id}; no authority changed.`;
			if (resetGeneration !== reconstructionGeneration || resetSessionId !== sessionId) {
				return "The session changed while reset confirmation was pending; no authority changed. Review and run reset again.";
			}
			if (targetFile && confirmedRule) {
				let currentFile: string;
				try {
					currentFile = policyFileForScope(scope);
				} catch (error) {
					return `${error instanceof Error ? error.message : String(error)} No authority changed.`;
				}
				if (currentFile !== targetFile) return "The policy target changed while reset confirmation was pending; no authority changed.";
				reloadPolicy();
				const currentSnapshot = policyLoader?.snapshot;
				const currentFailures = [
					...(currentSnapshot?.failures ?? []),
					...(policyResolutionFailure ? [policyResolutionFailure] : []),
				];
				if (currentFailures.length > 0) {
					return `Policy became malformed or unreadable while confirmation was pending: ${currentFailures[0]!.remedy} No authority changed.`;
				}
				const currentRule = currentSnapshot?.rules.find((rule) => rule.id === id && rule.scope === scope);
				if (!currentRule || JSON.stringify(currentRule) !== JSON.stringify(confirmedRule)) {
					return `Selected ${scope} rule ${id} changed while confirmation was pending; no authority changed. Review with /permissions list.`;
				}
				try {
					await updatePolicyFileAtomic(targetFile, (current): PolicyFileDocument => {
						const index = current.rules.findIndex((rule) => isRecord(rule) && rule.id === id);
						if (index < 0) throw new Error(`Selected ${scope} rule ${id} no longer exists`);
						if (!rawPolicyRuleMatches(current.rules[index], currentRule, scope, currentRule.repoId)) {
							throw new Error(`Selected ${scope} rule ${id} changed while confirmation was pending`);
						}
						const rules = [...current.rules];
						rules.splice(index, 1);
						return { version: 1, rules };
					});
				} catch (error) {
					return `Reset failed: ${redactSecrets(error instanceof Error ? error.message : String(error))}; no authority changed.`;
				}
			}
			if (runtimeRule && confirmedRuntime !== undefined) {
				const index = sessionRules.findIndex((rule) => rule.id === id && JSON.stringify(rule) === confirmedRuntime);
				if (index < 0) return `Selected runtime session rule ${id} changed while confirmation was pending; no authority changed.`;
				sessionRules.splice(index, 1);
				rebuildSessionCapabilities();
			}
			reloadPolicy();
			options.emitDelta?.({ kind: "permission", deltaId: nextPermissionTransitionDeltaId(id, "reset"), payload: { ruleId: id, scope, state: "reset" } });
			return redactSecrets(`Reset only ${scope} rule ${id} after confirmation. Higher-scope and other exact denies were not removed.\n${intersectionLabel()}`);
		}
		return "Usage: /permissions list | explain [tool] [operation] [integration] | restrict <global|session|repo> <rule:ID> <capability|tool|integration|repo> <exact-ID> | reset <global|session|repo> <rule:ID>.";
	};

	const READ_ONLY_WORKER_ROLES = new Set([
		"explore",
		"research",
		"oracle",
		"reviewer",
		"security-reviewer",
	]);
	const READ_ONLY_OPERATION_TOOLS = new Set(["write", "edit"]);
	// Mirrors the explicit execution-mode ceiling: review/plan prohibit shell
	// commands and every mutating file tool, including ordinary shell operations.
	const MODE_RESTRICTED_TOOLS = new Set([
		"write",
		"edit",
		"apply_patch",
		"notebook_edit",
		"delete",
		"move",
		"rename",
		"bash",
		"powershell",
		"shell",
	]);

	const sameExactIdList = (left: readonly string[], right: readonly string[]): boolean =>
		left.length === right.length && left.every((value, index) => value === right[index]);

	const explicitWorkerGrantRuleId = (
		decision: AuthorizationDecision,
		request: WorkerAuthorizationRequest,
		launch: WorkerLaunchRecord,
		context: AuthorizationContext,
		requestedCapabilities: readonly string[],
	): string | undefined => {
		const expectedCapabilities = [...requestedCapabilities].sort();
		for (const ruleId of decision.matchedRuleIds) {
			const rule = sessionRules.find((candidate) => candidate.id === ruleId);
			if (!rule) continue;
			if (
				rule.scope !== "session" ||
				rule.effect !== "allow" ||
				rule.duration !== "session" ||
				rule.actor !== "worker" ||
				rule.workerId !== launch.workerId ||
				rule.runId !== launch.runId ||
				rule.taskId !== launch.taskId ||
				rule.parentSessionId !== launch.parentSessionId ||
				rule.repoId !== launch.repoId ||
				rule.toolId !== request.toolId ||
				rule.integrationId !== request.integrationId ||
				rule.operation !== request.operation
			) {
				continue;
			}
			if (rule.sessionId && rule.sessionId !== context.sessionId) continue;
			const granted = [...new Set([...(rule.capabilityIds ?? []), ...(rule.capabilityId ? [rule.capabilityId] : [])])].sort();
			if (!sameExactIdList(granted, expectedCapabilities)) continue;
			return rule.id;
		}
		return undefined;
	};

	const authorizeWorkerGrant = async (
		info: WorkerAuthorizationChannelInfo,
		ctx?: Pick<ExtensionContext, "hasUI" | "ui">,
	): Promise<WorkerAuthorizationDecision> => {
		const deny = (reason: string): WorkerAuthorizationDecision => ({
			allowed: false,
			reason: redactSecrets(reason).slice(0, 1024),
		});
		if (!info || typeof info !== "object" || !info.request || !info.launch) {
			return deny("Worker grant denied: trusted worker launch record is missing; no fallback authority exists.");
		}
		reloadPolicy();
		const validation = validateWorkerAuthorizationRequest(info.request, info.launch);
		if (!validation.ok || !validation.request || !validation.requestedCapabilities) {
			return deny(`Worker grant denied: ${validation.reason ?? "invalid protected request"}.`);
		}
		const request = validation.request;
		const launch = info.launch;
		if (launch.parentSessionId !== sessionId) {
			return deny(
				`Worker grant denied: parent session identity mismatch (expected ${sessionId}, launch names ${launch.parentSessionId}).`,
			);
		}
		if (launch.repoId !== repoId) {
			if (!registry.getRepo(launch.repoId)) {
				registry.registerRepo({
					id: launch.repoId,
					activation: "Review the exact repository rule with /permissions.",
				});
			}
			if (!extraRepoLoaders.has(launch.repoId)) {
				if (!launch.repoPolicyFile) {
					return deny(
						`Worker grant denied: policy-invalid (repo): no trusted repository policy file was recorded for ${launch.repoId}.`,
					);
				}
				const extraLoader = createPolicyFileLoader({
					registry,
					repo: { id: launch.repoId, filePath: launch.repoPolicyFile },
					onWarning: warnPolicy,
				});
				try {
					extraLoader.reload();
					extraRepoLoaders.set(launch.repoId, extraLoader);
					extraRepoFailures.delete(launch.repoId);
				} catch (error) {
					extraRepoFailures.set(launch.repoId, {
						ruleId: `policy-file:repo:${policyId("path", launch.repoPolicyFile)}`,
						code: "policy-invalid",
						source: "permission",
						decidedBy: "repo",
						retryable: false,
						remedy: `Repair the target repository policy file before retrying. ${redactSecrets(error instanceof Error ? error.message : String(error))}`,
						equivalenceKey: "policy-file:target-repo:identity",
					});
				}
			}
		}
		const context: AuthorizationContext = {
			sessionId:
				request.context.sessionId && isCanonicalExactId(request.context.sessionId)
					? request.context.sessionId
					: policyId("session", launch.workerId),
			parentSessionId: launch.parentSessionId,
			executionId: `execution:${randomUUID()}`,
			runId: launch.runId,
			taskId: launch.taskId,
			repoId: launch.repoId,
			actor: "worker",
			workerId: launch.workerId,
			role: policyId("role", launch.role),
			mode: launch.mode,
			modeSource: workerLaunchModeSource(launch),
			toolId: policyId("tool", request.toolId),
			integrationId: policyId("integration", request.integrationId),
			...(request.context.parentToolCallId
				? { parentToolCallId: policyId("call", request.context.parentToolCallId) }
				: {}),
			policyVersion: policyLoader?.snapshot.version ?? fallbackPolicyVersion,
			catalogVersion: currentCatalogVersion(),
		};
		const boundClassifications = registry.classificationsFor(request.operation, {
			toolId: context.toolId,
			integrationId: context.integrationId,
		});
		// An unclassified external operation remains an unknown operation in the
		// shared engine and still requires explicit scoped user approval; it is
		// never an ordinary default. Its exact capability set is empty.
		const classifiedCapabilities = [...new Set(boundClassifications.flatMap((entry) => entry.capabilities))].sort();
		const requestedCapabilities = [...validation.requestedCapabilities].sort();
		if (!sameExactIdList(classifiedCapabilities, requestedCapabilities)) {
			return deny(
				`Worker grant denied: requested capabilities [${requestedCapabilities.join(", ")}] do not exactly match the trusted operation classification [${classifiedCapabilities.join(", ") || "none"}].`,
			);
		}
		const unknownOperationFloor = false;
		const authorizeCurrent = (): AuthorizationDecision =>
			engine.authorize(context, request.operation, {
				consumeApproval: false,
				unknownOperationFloor,
			});
		const roleEntriesForCeiling = (): { roleName: string; actor: AuthorizationContext["actor"] }[] => {
			const entries: { roleName: string; actor: AuthorizationContext["actor"] }[] = [
				{ roleName: launch.role.toLowerCase(), actor: "worker" },
			];
			if (options.role) {
				entries.push({ roleName: options.role.trim().toLowerCase(), actor: "parent" });
			}
			return entries;
		};
		const modeCeilingFor = (): { restrictedMode?: "plan" | "review"; explicit: boolean } => {
			const modes = new Set<string>();
			const explicitModes = new Set<string>();
			const add = (mode: AuthorizationContext["mode"], source: AuthorizationContext["modeSource"]): void => {
				if (mode !== "plan" && mode !== "review") return;
				modes.add(mode);
				if (source === "explicit") explicitModes.add(mode);
			};
			add(launch.mode, workerLaunchModeSource(launch));
			if (options.mode) add(options.mode, options.modeSource ?? "none");
			const parentModeInfo = executionModeInfo();
			add(parentModeInfo.mode, parentModeInfo.modeSource);
			return {
				restrictedMode: modes.has("plan") ? "plan" : modes.has("review") ? "review" : undefined,
				explicit: explicitModes.size > 0,
			};
		};
		const ceilingReasons = (decision: AuthorizationDecision): string[] => {
			const reasons: string[] = [];
			const roleEntries = roleEntriesForCeiling();
			const { restrictedMode, explicit: explicitRestrictedMode } = modeCeilingFor();
			const readOnlyRole = roleEntries.some(({ roleName }) => READ_ONLY_WORKER_ROLES.has(roleName));
			const ordinaryRole = roleEntries.find(
				({ roleName, actor }) => roleProfileCeilingName(roleName, actor) === "ordinary",
			)?.roleName;
			const mutatingTool = READ_ONLY_OPERATION_TOOLS.has(request.toolId);
			const normalizedToolId = request.toolId.trim().toLowerCase();
			const restrictedTool = MODE_RESTRICTED_TOOLS.has(normalizedToolId);
			const readOnlyShellRequest =
				readOnlyRole &&
				(normalizedToolId === "bash" || normalizedToolId === "powershell" || normalizedToolId === "shell") &&
				request.operation === "shell:ordinary";
			if (readOnlyRole && (decision.operationClass !== "ordinary" || mutatingTool || readOnlyShellRequest)) {
				reasons.push(
					`role-denied: read-only role ${launch.role} cannot approve ${decision.operationClass} operation ${request.operation} with tool ${request.toolId}`,
				);
			}
			const sensitiveRequest =
				decision.operationClass === "sensitive" ||
				requestedCapabilities.some((capability) =>
					(ALL_CAPABILITIES as readonly string[]).includes(capability),
				);
			if (ordinaryRole && sensitiveRequest) {
				reasons.push(
					`role-denied: ordinary role ${ordinaryRole} cannot approve sensitive operation ${request.operation} with tool ${request.toolId}`,
				);
			}
			if (
				restrictedMode &&
				(decision.operationClass !== "ordinary" ||
					((explicitRestrictedMode || readOnlyRole) && restrictedTool))
			) {
				reasons.push(
					`mode-denied: explicit ${restrictedMode} mode ceiling cannot approve ${decision.operationClass} operation ${request.operation} with tool ${request.toolId}`,
				);
			}
			return reasons;
		};
		const denialReasons = (decision: AuthorizationDecision): string[] => {
			const reasons = [...ceilingReasons(decision)];
			if (!decision.allowed && decision.rejection?.code !== "approval-required") {
				reasons.push(
					`${decision.rejection?.code ?? "permission-denied"} (${decision.rejection?.source ?? "permission"}/${decision.rejection?.decidedBy ?? "default"}): ${decision.rejection?.remedy ?? "policy denied this worker operation"}`,
				);
			}
			return reasons;
		};
		let base = authorizeCurrent();
		const baseDenied = denialReasons(base);
		if (baseDenied.length > 0) return deny(`Worker grant denied: ${baseDenied.join("; ")}.`);
		const existingWorkerRuleId = base.allowed
			? explicitWorkerGrantRuleId(base, request, launch, context, requestedCapabilities)
			: undefined;
		if (request.revalidationOnly) {
			if (base.allowed && existingWorkerRuleId) {
				const grant = createExactWorkerGrant(request, launch, requestedCapabilities, "session");
				return {
					allowed: true,
					duration: "session",
					grant,
					grantId: grant.grantId,
					ruleId: existingWorkerRuleId,
				};
			}
			return deny(`Worker grant revalidation failed: ${base.rejection?.code ?? "permission-denied"}.`);
		}
		if (base.allowed && existingWorkerRuleId) {
			const grant = createExactWorkerGrant(request, launch, requestedCapabilities, "session");
			return {
				allowed: true,
				duration: "session",
				grant,
				grantId: grant.grantId,
				ruleId: existingWorkerRuleId,
			};
		}
		// A parent/file allow (or any allow without an explicit worker-bound grant)
		// is never implicit worker authority: an interactive explicit user
		// decision naming this exact worker/run/task/repo scope is still required.
		if (!base.allowed && base.rejection?.code !== "approval-required") {
			return deny(`Worker grant denied: ${base.rejection?.code ?? "permission-denied"}: ${base.rejection?.remedy ?? "policy denied."}`);
		}
		if (!ctx?.hasUI || !ctx.ui || typeof ctx.ui.select !== "function") {
			return deny(
				"Non-interactive parent has no interactive UI; explicit worker grant approval is unavailable and fails closed.",
			);
		}
		const promptGeneration = reconstructionGeneration;
		const promptSessionId = sessionId;
		const promptParentSessionId = parentSessionId;
		const prompt = formatWorkerAuthorizationPrompt(request, launch, requestedCapabilities);
		let choice: string | undefined;
		try {
			choice = await ctx.ui.select(prompt, ["Allow once", "Allow for session", "Deny"], {
				blockedKind: "permission",
			});
		} catch {
			choice = undefined;
		}
		if (generationStale(promptGeneration, promptSessionId, promptParentSessionId)) {
			return deny("The parent session changed while worker approval was pending; worker grant denied stale.");
		}
		if (choice !== "Allow once" && choice !== "Allow for session") {
			return deny("Worker grant denied by explicit user choice.");
		}
		// Reload and re-evaluate intersections after the user decision: a repo,
		// global, session, role, or mode ceiling change while the prompt was pending
		// still wins before any new session grant is installed.
		reloadPolicy();
		let current = authorizeCurrent();
		const currentDenied = denialReasons(current);
		if (currentDenied.length > 0) return deny(`Worker grant denied after policy recheck: ${currentDenied.join("; ")}.`);
		const duration = choice === "Allow for session" ? "session" : "once";
		let ruleId: string | undefined;
		if (duration === "session") {
			const capabilities = [...requestedCapabilities].sort();
			const rule: PermissionRule = {
				id: `rule:session:${randomUUID()}`,
				scope: "session",
				effect: "allow",
				duration: "session",
				operation: request.operation,
				...(capabilities.length > 0 ? { capabilityIds: capabilities } : {}),
				toolId: context.toolId,
				integrationId: context.integrationId,
				repoId: launch.repoId,
				workerId: launch.workerId,
				actor: "worker",
				sessionId: context.sessionId,
				parentSessionId: launch.parentSessionId,
				runId: launch.runId,
				taskId: launch.taskId,
				grantScopeKey: current.grantScopeKey,
				createdBy: "user",
			};
			sessionRules.push(rule);
			ruleId = rule.id;
			const installed = authorizeCurrent();
			const installedDenied = denialReasons(installed);
			if (!installed.allowed || installedDenied.length > 0) {
				const index = sessionRules.findIndex((candidate) => candidate.id === rule.id);
				if (index >= 0) sessionRules.splice(index, 1);
				return deny(`Worker grant denied after installing exact session rule: ${installedDenied.join("; ") || installed.rejection?.code || "permission-denied"}.`);
			}
			current = installed;
		}
		const grant = createExactWorkerGrant(request, launch, requestedCapabilities, duration);
		return {
			allowed: true,
			duration,
			grant,
			grantId: grant.grantId,
			...(ruleId ? { ruleId } : {}),
		};
	};

	const generationStale = (
		generation: number,
		expectedSessionId: string,
		expectedParentSessionId: string | undefined,
	): boolean =>
		generation !== reconstructionGeneration ||
		sessionId !== expectedSessionId ||
		parentSessionId !== expectedParentSessionId;

	const evaluateCapabilities = async (
		event: Record<string, unknown>,
		ctx: Pick<ExtensionContext, "hasUI" | "ui">,
	): Promise<PolicyToolCallResult | undefined> => {
		invocations.set(event, { input: event.input, valid: true, frozen: false });
		const invariant = evaluateInvariants(event);
		if (invariant) return invariant;
		const toolName = typeof event.toolName === "string" ? event.toolName : "";
		const credentialAccess = detectCredentialStoreAccess(
			toolName,
			invocations.get(event)?.input ?? event.input,
			sessionCwd ?? process.cwd(),
		);
		if (toolName !== "bash" && toolName !== "powershell") {
			if (credentialAccess) {
				const credentialResult = await authorizeOperation(
					event,
					ctx,
					"credential-store:read",
					undefined,
					credentialAccess,
				);
				if (credentialResult) return credentialResult;
			}
			return await authorizeOperation(event, ctx);
		}
		if (credentialAccess) {
			const credentialResult = await authorizeOperation(
				event,
				ctx,
				"credential-store:read",
				undefined,
				credentialAccess,
			);
			if (credentialResult) return credentialResult;
		}
		const input = invocations.get(event)?.input;
		const cmd = isRecord(input) && typeof input.command === "string" ? input.command : "";
		const baseCwd = sessionCwd ?? process.cwd();
		let analysis: ShellCommandAnalysis;
		try {
			analysis = analyzeShellCommand(cmd, baseCwd, resolveTargetRepoScope);
		} catch (error) {
			return block(
				event,
				`parent:repo-identity-invalid: Cannot resolve the target repository policy scope. ${redactSecrets(error instanceof Error ? error.message : String(error))}`,
			);
		}
		const targets = analysis.targets;
		const repos = analysis.repos.length > 0 ? analysis.repos : [{ repoId }];
		const explicitRestrictedMode =
			(effectiveExecutionModeSource() === "explicit" &&
				(effectiveExecutionMode() === "review" || effectiveExecutionMode() === "plan")) ||
			(parentTakeoverScope !== undefined &&
				(parentTakeoverScope.mode === "review" || parentTakeoverScope.mode === "plan") &&
				parentTakeoverScope.modeSource !== "inferred");
		// In explicit review/plan a shell command with classified sensitive targets
		// must compose those target capability/role/mode/repo ceilings first; an
		// early ordinary-shell mode denial would hide the stricter applicable rules.
		if (!(explicitRestrictedMode && targets.length > 0)) {
			for (const repo of repos) {
				const result = await authorizeOperation(event, ctx, "shell:ordinary", undefined, undefined, { repoScope: repo });
				if (result) return result;
			}
		}
		if (targets.length === 0) return undefined;
		const multi = targets.length > 1;
		const stages: AuthorizationStage[] = [];
		const createdOnceRuleIds: string[] = [];
		const removeCreatedOnceRules = (): void => {
			for (const ruleId of createdOnceRuleIds) {
				const index = sessionRules.findIndex((rule) => rule.id === ruleId && rule.duration === "once");
				if (index >= 0) sessionRules.splice(index, 1);
			}
		};
		for (const target of targets) {
			const outcome = await authorizeOperationDetailed(
				event,
				ctx,
				`shell:${target.capability}`,
				target.capability,
				capabilityIntegration(target.capability),
				{ repoScope: target.repo, deferConsumption: multi },
			);
			if (outcome.result) {
				removeCreatedOnceRules();
				return outcome.result;
			}
			if (outcome.stage) {
				stages.push(outcome.stage);
				if (outcome.stage.createdOnceRuleId) createdOnceRuleIds.push(outcome.stage.createdOnceRuleId);
			}
		}
		if (!multi) return undefined;
		// Compound shell calls can prompt/approve several capabilities. Revalidate
		// every earlier capability against the final reloaded policy before any
		// once grant is consumed or the shell call is allowed to run.
		const finalInvariant = evaluateInvariants(event);
		if (finalInvariant) {
			removeCreatedOnceRules();
			return finalInvariant;
		}
		if (options.remoteWorkerAuthority && actor === "worker") {
			for (const stage of stages) {
				if (stage.remoteParentDuration !== "session" || !stage.createdOnceRuleId) continue;
				const ruleIndex = sessionRules.findIndex((rule) => rule.id === stage.createdOnceRuleId);
				const stagedRule = ruleIndex >= 0 ? sessionRules[ruleIndex] : undefined;
				if (!stagedRule) {
					removeCreatedOnceRules();
					return block(event, "Worker grant revalidation failed: staged local rule disappeared before commit.");
				}
				sessionRules.splice(ruleIndex, 1);
				const parentCheck = engine.authorize(stage.context, stage.operation, {
					input: stage.input,
					inputValid: stage.inputValid,
					consumeApproval: false,
					unknownOperationFloor: stage.unknownOperationFloor,
					requestStillCurrent: stage.generation === reconstructionGeneration,
				});
				let revalidationChoice: string | undefined;
				if (
					parentCheck.rejection?.code === "approval-required" &&
					ctx.hasUI &&
					typeof ctx.ui?.select === "function"
				) {
					try {
						revalidationChoice = await ctx.ui.select(
							`Revalidate worker grant for ${redactSecrets(stage.operation)}`,
							["Allow once", "Allow for session", "Deny"],
							{ blockedKind: "permission", revalidationOnly: true },
						);
					} catch {
						revalidationChoice = undefined;
					}
				}
				if (revalidationChoice !== "Allow for session") {
					removeCreatedOnceRules();
					return block(
						event,
						`Worker grant revalidation failed: parent authority for ${stage.capability ? `capability "${stage.capability}" ` : `operation "${stage.operation}" `}was revoked or changed while the compound invocation was pending.`,
					);
				}
				sessionRules.push(stagedRule);
			}
		}
		for (const stage of stages) {
			const check = engine.authorize(stage.context, stage.operation, {
				input: stage.input,
				inputValid: stage.inputValid,
				consumeApproval: false,
				unknownOperationFloor: stage.unknownOperationFloor,
				requestStillCurrent: stage.generation === reconstructionGeneration,
			});
			if (!check.allowed) {
				removeCreatedOnceRules();
				return blockDecision(event, check, stage.capability ? `Capability "${stage.capability}" ` : "");
			}
		}
		for (const stage of stages) {
			const check = engine.authorize(stage.context, stage.operation, {
				input: stage.input,
				inputValid: stage.inputValid,
				consumeApproval: true,
				unknownOperationFloor: stage.unknownOperationFloor,
				requestStillCurrent: stage.generation === reconstructionGeneration,
			});
			if (!check.allowed) {
				removeCreatedOnceRules();
				return blockDecision(event, check, stage.capability ? `Capability "${stage.capability}" ` : "");
			}
		}
		return undefined;
	};

	const evaluateToolCall = async (
		event: Record<string, unknown>,
		ctx: Pick<ExtensionContext, "hasUI" | "ui">,
	): Promise<PolicyToolCallResult | undefined> => {
		const invariantBlock = evaluateInvariants(event);
		if (invariantBlock) return invariantBlock;
		const result = await evaluateCapabilities(event, ctx);
		if (!result && parentTakeoverScope) parentTakeoverAttempted = true;
		return result;
	};

	const getWorkerPolicyState = (): {
		policyVersion: number;
		policyFingerprint?: ExactId;
		catalogVersion: number;
	} => ({
		policyVersion: currentPolicyVersion(),
		...(livePolicyFingerprint ? { policyFingerprint: livePolicyFingerprint } : {}),
		catalogVersion: currentCatalogVersion(),
	});

	const setWorkerPolicyPause = (rejection: StructuredRejection): void => {
		workerPolicyPause = normalizeStructuredRejection(rejection, {
			source: "worker",
			decidedBy: "default",
			equivalenceKey: "worker-policy:unavailable:v1",
		});
	};

	const applyWorkerPolicyUpdate = (
		update: WorkerPolicyUpdate,
		launch: WorkerLaunchRecord,
	): { ok: true; update: WorkerPolicyUpdate } | { ok: false; rejection: StructuredRejection } => {
		const previousVersion = livePolicyVersion ?? options.policyVersion ?? launch.policyVersion;
		const checked = validateWorkerPolicyUpdate(update, launch, {
			policyVersion: previousVersion,
			...(livePolicyFingerprint ? { policyFingerprint: livePolicyFingerprint } : {}),
		});
		if (!checked.ok) {
			setWorkerPolicyPause(checked.rejection);
			return checked;
		}
		livePolicyVersion = checked.update.policyVersion;
		livePolicyFingerprint = checked.update.policyFingerprint;
		liveRestrictions = checked.update.restrictions.map((rule) => structuredClone(rule));
		const normalizedUpdate = normalizeWorkerPolicyModeUpdate(checked.update, {
			mode: effectiveExecutionMode(),
			modeSource: effectiveExecutionModeSource(),
			role: effectiveRole(),
		});
		workerPolicyMetadata = {
			...(normalizedUpdate.mode ? { mode: normalizedUpdate.mode } : {}),
			...(normalizedUpdate.modeSource ? { modeSource: normalizedUpdate.modeSource } : {}),
			...(normalizedUpdate.role ? { role: normalizedUpdate.role } : {}),
			...(normalizedUpdate.skillState ? { skillState: normalizedUpdate.skillState } : {}),
			...(normalizedUpdate.catalogVersion !== undefined
				? { catalogVersion: normalizedUpdate.catalogVersion }
				: {}),
			...(normalizedUpdate.catalogRestrictions
				? { catalogRestrictions: [...normalizedUpdate.catalogRestrictions] }
				: {}),
		};
		workerPolicyPause = undefined;
		return { ok: true, update: normalizedUpdate };
	};

	const getWorkerPolicyStatus = () => ({
		paused: workerPolicyPause !== undefined,
		policyVersion: currentPolicyVersion(),
		...(livePolicyFingerprint ? { policyFingerprint: livePolicyFingerprint } : {}),
		restrictions: structuredClone(liveRestrictions),
		catalogRestrictions: [...(workerPolicyMetadata.catalogRestrictions ?? [])],
		...(workerPolicyPause ? { rejection: structuredClone(workerPolicyPause) } : {}),
	});

	const syncWorkerPolicy = async (info: WorkerPolicySyncInfo): Promise<WorkerPolicyDecision> => {
		const request = info?.request;
		const launch = info?.launch;
		if (!request || !launch) {
			return {
				ok: false,
				rejection: workerPolicyRejection(
					"worker-policy-invalid",
					"Provide a launch-bound policy synchronization request before retrying capability execution.",
				),
			};
		}
		const validation = validateWorkerPolicySyncRequest(request, launch);
		if (!validation.ok) {
			return {
				ok: false,
				rejection: workerPolicyRejection(
					"worker-policy-invalid",
					`Policy synchronization request rejected: ${validation.reason}. Reconnect the worker to its trusted parent policy channel.`,
				),
			};
		}
		if (launch.parentSessionId !== sessionId) {
			return {
				ok: false,
				rejection: workerPolicyRejection(
					"worker-policy-stale",
					"The worker policy request does not match this trusted parent session. Reconnect the worker to its parent session and apply a valid update.",
				),
			};
		}
		if (launch.repoId !== repoId) {
			if (!registry.getRepo(launch.repoId)) {
				registry.registerRepo({
					id: launch.repoId,
					activation: "Review the exact repository rule with /permissions.",
				});
			}
			if (!extraRepoLoaders.has(launch.repoId)) {
				if (!launch.repoPolicyFile) {
					return {
						ok: false,
						rejection: workerPolicyRejection(
							"policy-invalid",
							"No trusted repository policy file was recorded for this worker repository; restore a valid repo policy file and reload.",
							{
								source: "permission",
								decidedBy: "repo",
								equivalenceKey: "policy-file:target-repo:identity",
							},
						),
					};
				}
				const extraLoader = createPolicyFileLoader({
					registry,
					repo: { id: launch.repoId, filePath: launch.repoPolicyFile },
					onWarning: warnPolicy,
				});
				try {
					extraLoader.reload();
					extraRepoLoaders.set(launch.repoId, extraLoader);
					extraRepoFailures.delete(launch.repoId);
				} catch (error) {
					extraRepoFailures.set(launch.repoId, {
						ruleId: `policy-file:repo:${policyId("path", launch.repoPolicyFile)}`,
						code: "policy-invalid",
						source: "permission",
						decidedBy: "repo",
						retryable: false,
						remedy: `Repair the target repository policy file before retrying. ${redactSecrets(error instanceof Error ? error.message : String(error))}`,
						equivalenceKey: "policy-file:target-repo:identity",
					});
				}
			}
		}
		reloadPolicy();
		const failures: PolicyFileFailure[] = [
			...(policyLoader?.snapshot.failures ?? []),
			...(policyResolutionFailure ? [policyResolutionFailure] : []),
			...(extraRepoLoaders.get(launch.repoId)?.snapshot.failures ?? []),
			...(extraRepoFailures.has(launch.repoId) ? [extraRepoFailures.get(launch.repoId)!] : []),
		];
		if (failures.length > 0) {
			const failure = [...failures].sort((left, right) => left.ruleId.localeCompare(right.ruleId))[0]!;
			return {
				ok: false,
				rejection: workerPolicyRejection(failure.code, failure.remedy, {
					source: failure.source,
					decidedBy: failure.decidedBy,
					equivalenceKey: failure.equivalenceKey,
				}),
			};
		}
		const ruleMap = new Map<ExactId, PermissionRule>();
		for (const rule of [
			...loadedFileRules,
			...(extraRepoLoaders.get(launch.repoId)?.snapshot.rules ?? []),
			...sessionRules,
		]) {
			if (rule.effect !== "deny" || rule.repoId !== launch.repoId) continue;
			ruleMap.set(rule.id, structuredClone(rule));
		}
		const restrictions = [...ruleMap.values()].sort((left, right) => left.id.localeCompare(right.id));
		const policyVersion = currentPolicyVersion();
		const workflow = workflows.getCurrentSkillWorkflow();
		const skillState = {
			version: policyStateRevision,
			...(workflow
				? {
						currentSkillId: workflow.skillId,
						workflowId: workflow.workflowId,
						state: workflow.state,
					}
				: {}),
		};
		const parentMode = executionModeInfo();
		const workerMode =
			parentMode.modeSource === "explicit" ? parentMode.mode : launch.mode;
		const workerModeSource =
			parentMode.modeSource === "explicit"
				? "explicit"
				: workerLaunchModeSource(launch);
		const baseUpdate: Omit<WorkerPolicyUpdate, "policyFingerprint"> = {
			contractVersion: WORKER_POLICY_SYNC_CONTRACT_VERSION,
			parentSessionId: launch.parentSessionId,
			workerId: launch.workerId,
			runId: launch.runId,
			taskId: launch.taskId,
			repoId: launch.repoId,
			policyVersion,
			restrictions,
			mode: workerMode,
			modeSource: workerModeSource,
			role: policyId("role", launch.role),
			skillState,
			catalogVersion: currentCatalogVersion(),
			catalogRestrictions: [
				...new Set(
					(options.getStructuralCatalog?.()?.hidden ?? []).map((entry) => entry.id),
				),
			].sort((left, right) => left.localeCompare(right)),
		};
		const update: WorkerPolicyUpdate = {
			...baseUpdate,
			policyFingerprint: fingerprintWorkerPolicyUpdate(baseUpdate),
		};
		if (request.appliedPolicyVersion > update.policyVersion) {
			return {
				ok: false,
				rejection: workerPolicyRejection("worker-policy-stale", WORKER_POLICY_SYNC_STALE_REMEDY),
			};
		}
		if (
			request.appliedPolicyVersion === update.policyVersion &&
			request.appliedPolicyFingerprint !== undefined &&
			request.appliedPolicyFingerprint !== update.policyFingerprint
		) {
			return {
				ok: false,
				rejection: workerPolicyRejection("worker-policy-stale", WORKER_POLICY_SYNC_STALE_REMEDY),
			};
		}
		return { ok: true, update };
	};

	const structuralPermissionsLines = (target?: { toolId?: string; integrationId?: string }): string[] => {
		const catalog = options.getStructuralCatalog?.();
		if (!catalog) return [];
		return [
			"Structural catalog:",
			...formatStructuralCatalogPermissions(catalog, target ? { target } : {}).map((line) => `  ${line}`),
		];
	};

	const beginParentTakeoverScope = (scope: ParentTakeoverScope | undefined): void => {
		parentTakeoverAttempted = false;
		if (!scope || typeof scope !== "object") {
			parentTakeoverScope = undefined;
			return;
		}
		const validParent = isCanonicalExactId(scope.parentSessionId) && scope.parentSessionId === sessionId;
		const validIdentity =
			isCanonicalExactId(scope.idempotencyKey) &&
			isCanonicalExactId(scope.operationId) &&
			isCanonicalExactId(scope.runId) &&
			isCanonicalExactId(scope.taskId) &&
			isCanonicalExactId(scope.repoId) &&
			["auto", "plan", "implement", "review"].includes(scope.mode) &&
			Array.isArray(scope.tools) &&
			Array.isArray(scope.capabilities) &&
			scope.tools.every(isCanonicalExactId) &&
			scope.capabilities.every(isCanonicalExactId) &&
			(scope.role === undefined || isCanonicalExactId(scope.role));
		if (!validParent || !validIdentity) {
			parentTakeoverScope = undefined;
			return;
		}
		parentTakeoverScope = {
			parentSessionId: scope.parentSessionId,
			idempotencyKey: scope.idempotencyKey,
			operationId: scope.operationId,
			runId: scope.runId,
			taskId: scope.taskId,
			repoId: scope.repoId,
			...(scope.role ? { role: scope.role } : {}),
			mode: scope.mode,
			...(scope.modeSource ? { modeSource: scope.modeSource } : {}),
			tools: [...new Set(scope.tools)],
			capabilities: [...new Set(scope.capabilities)],
		};
	};

	const noteParentTakeoverExecution = (): void => {
		if (parentTakeoverScope) parentTakeoverAttempted = true;
	};

	const finishParentTakeoverScope = (): ParentTakeoverCompletion | undefined => {
		const scope = parentTakeoverScope;
		if (!scope) return undefined;
		const executed = parentTakeoverAttempted;
		parentTakeoverScope = undefined;
		parentTakeoverAttempted = false;
		return {
			parentSessionId: scope.parentSessionId,
			idempotencyKey: scope.idempotencyKey,
			executed,
			...(executed
				? {}
				: { error: "Parent takeover run ended without executing an operation inside the approved scope." }),
		};
	};

	return {
		reconstruct,
		handleInput,
		handlePermissionsInput,
		handleModeInput,
		getExecutionMode: () => executionModeInfo(),
		syncExecutionModeDelta,
		evaluateInvariants,
		evaluateCapabilities,
		evaluateToolCall,
		wasBlocked: (event: object) => blockedEvents.has(event),
		getUnlockedSkills: () => workflows.getUnlockedSkills(),
		getCurrentSkillWorkflow: () => workflows.getCurrentSkillWorkflow(),
		getSkillWorkflows: () => workflows.getSkillWorkflows(),
		getSessionCapabilities: () => new Set(sessionCapabilities),
		getAuthorizationDecisions: () => engine.getDecisions(),
		getRejectionLog: () => rejections.getLog(),
		getWorkerPolicyState,
		applyWorkerPolicyUpdate,
		setWorkerPolicyPause,
		getWorkerPolicyStatus,
		reloadPolicy,
		permissionsCommand,
		authorizeWorkerGrant,
		syncWorkerPolicy,
		beginParentTakeoverScope,
		noteParentTakeoverExecution,
		finishParentTakeoverScope,
	};
}
