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
	createAuthorizationEngine,
	freezeInvocationInput,
	type AuthorizationContext,
	type AuthorizationDecision,
	type AuthorizationEngine,
	type PermissionRule,
	type PolicyFileFailure,
} from "./authorization.ts";
import { redactSecrets } from "./advisor.ts";
import {
	createCapabilityRegistry,
	isCanonicalExactId,
	type CapabilityRegistry,
} from "./capability-registry.ts";
import type { ContextDeltaEmitter } from "./context-delta.ts";
import {
	LEGACY_POLICY_SKILL_UNLOCK_ENTRY_TYPE,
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
	formatWorkerAuthorizationPrompt,
	createExactWorkerGrant,
	validateWorkerAuthorizationRequest,
	type WorkerAuthorizationChannelInfo,
	type WorkerAuthorizationDecision,
	type WorkerAuthorizationRequest,
	type WorkerLaunchRecord,
} from "./worker-authorization.ts";

export const POLICY_SKILL_UNLOCK_ENTRY_TYPE = LEGACY_POLICY_SKILL_UNLOCK_ENTRY_TYPE;
export { POLICY_SKILL_WORKFLOW_ENTRY_TYPE } from "./skill-workflow.ts";
export const ALLOW_CAPABILITIES_ENV = "PI_ALLOW_CAPABILITIES";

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
	/** @deprecated Soft-gate overrides never bypass central authorization. */
	consumeOverride?: () => boolean;
	/** @deprecated Legacy request metadata only; never an authorization grant. */
	allowedCapabilities?: ReadonlySet<Capability>;
	/** @deprecated Legacy environment is ignored as authority. */
	getAllowCapabilitiesEnv?: () => string | undefined;
	/** Model-facing notification only; policy state remains in this session. */
	emitDelta?: ContextDeltaEmitter;
	/** Visible warning sink for ignored invalid/widening file constructs. */
	onPolicyWarning?: (message: string) => void;
	/** Deterministic test seams; production uses random workflow IDs and Date.now. */
	createSkillWorkflowId?: () => string;
	now?: () => number;
	/** Shared typed registry and decision spy used by both parent and worker adapters. */
	registry?: CapabilityRegistry;
	onAuthorizationDecision?: (decision: AuthorizationDecision) => void;
	actor?: "parent" | "worker";
	role?: string;
	workerId?: string;
	mode?: AuthorizationContext["mode"];
	policyVersion?: number;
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

export interface PolicySession {
	reconstruct(
		ctx: Pick<ExtensionContext, "cwd" | "sessionManager"> & Partial<Pick<ExtensionContext, "ui">>,
	): void;
	handleInput(
		event: { text?: unknown; source?: unknown },
		pi: Pick<ExtensionAPI, "appendEntry" | "sendMessage">,
	): InputEventResult | undefined;
	/** R6 (user-only skill locks) + R7 (host-integrity invariants). */
	evaluateInvariants(event: Record<string, unknown>): PolicyToolCallResult | undefined;
	/** User-only /permissions dispatch from a trusted input source. */
	handlePermissionsInput(
		event: { text?: unknown; source?: unknown },
		ctx: Pick<ExtensionContext, "hasUI" | "ui">,
		pi: Pick<ExtensionAPI, "appendEntry" | "sendMessage">,
	): Promise<InputEventResult | undefined>;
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
	/** Reload versioned files at the public policy seam; production hooks call this automatically. */
	reloadPolicy(): void;
	/** User-only /permissions command handler; returns secret-redacted readable output. */
	permissionsCommand(args: string, ctx: Pick<ExtensionContext, "hasUI" | "ui">): Promise<string>;
	/** Production parent-side explicit worker grant authorization over the protected RPC channel. */
	authorizeWorkerGrant(
		info: WorkerAuthorizationChannelInfo,
		ctx?: Pick<ExtensionContext, "hasUI" | "ui">,
	): Promise<WorkerAuthorizationDecision>;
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

/**
 * Legacy unlock entries are audit evidence only. Current authority comes only
 * from an explicit user transition in SkillWorkflowStore, never this history.
 */
export function reconstructUnlockedSkills(_branch: readonly unknown[]): Set<string> {
	return new Set();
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
	if (path.posix.isAbsolute(normalized) && !normalized.includes("/skills/") && !normalized.endsWith("/skills")) {
		return true;
	}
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

/**
 * Detect whether a tool call reads or searches a locked `disable-model-invocation: true` skill.
 */
export function detectLockedSkillAccess(
	toolName: string,
	input: unknown,
	userOnlySkills: ReadonlySet<string>,
	unlockedSkills: ReadonlySet<string>,
	cwd?: string,
): string | null {
	if (!isRecord(input)) return null;

	if (toolName === "bash" || toolName === "powershell") {
		const cmd = typeof input.command === "string" ? input.command : "";
		if (!cmd) return null;
		let cwdHint: string | null = null;
		for (const segment of splitCommandSegments(cmd)) {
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

			for (const tok of tokens) {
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
								if (globHit) return globHit;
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

			// Also check inner shell wrapper commands (-c)
			const inner = extractShellWrapperInnerCommand(stripped.tokens);
			if (inner) {
				const innerHit = detectLockedSkillAccess("bash", { command: inner }, userOnlySkills, unlockedSkills, cwd);
				if (innerHit) return innerHit;
			}
		}
		return null;
	}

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
				let allSkillsSubSafe = !truncated;
				let sawSkillsSub = false;
				for (const expanded of expandedGlobs) {
					const normalizedGlob = path.posix.normalize(expanded.replace(/\\/g, "/"));
					const lowerGlob = normalizedGlob.toLowerCase();

					const skillsSubMatch = normalizedGlob.match(/(?:^|\/)skills\/([^/]+)(?:\/|$)/i);
					if (skillsSubMatch) {
						sawSkillsSub = true;
						const seg = skillsSubMatch[1].toLowerCase();
						if (!/[*?[\]{}]/.test(seg)) {
							if (userOnlySkills.has(seg) && !unlockedSkills.has(seg)) {
								return seg;
							}
							continue;
						}
						allSkillsSubSafe = false;
						const globHit = matchLockedSkillGlob(seg, userOnlySkills, unlockedSkills);
						if (globHit) return globHit;
						const fallbackLocked = firstLockedSkill(userOnlySkills, unlockedSkills);
						if (fallbackLocked) return fallbackLocked;
					} else {
						allSkillsSubSafe = false;
					}

					for (const seg of lowerGlob.split("/")) {
						if (userOnlySkills.has(seg) && !unlockedSkills.has(seg)) {
							return seg;
						}
					}

					const targetsSkillMd =
						lowerGlob.includes("skill.md") ||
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
				if (sawSkillsSub && allSkillsSubSafe) {
					return null;
				}
			}
		}
	}

	return null;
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

function stripCommandWrappers(rawTokens: string[]): {
	tokens: string[];
	hasSudo: boolean;
	env: Readonly<Record<string, string>>;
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
	return { tokens: rest, hasSudo, env };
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

const GH_MUTATING_NOUNS = new Set(["pr", "release", "issue", "repo", "workflow", "run", "gist", "label"]);
const GH_MUTATING_VERBS = new Set([
	"create",
	"merge",
	"close",
	"reopen",
	"edit",
	"delete",
	"ready",
	"review",
	"comment",
	"lock",
	"unlock",
	"rerun",
	"cancel",
	"enable",
	"disable",
	"upload",
]);

function isGhWrite(tokens: string[]): boolean {
	if (tokens[0] !== "gh" || tokens.length < 2) return false;
	const positionals: string[] = [];
	let i = 1;
	while (i < tokens.length) {
		const tok = tokens[i];
		if (tok === "-R" || tok === "--repo" || tok === "--hostname") {
			i += 2;
			continue;
		}
		if (tok.startsWith("-")) {
			i += 1;
			continue;
		}
		positionals.push(tok);
		break;
	}
	const sub = positionals[0];
	if (!sub) return false;

	if (sub === "api") {
		let explicitMethod: string | null = null;
		let hasMutatingFieldOrInput = false;
		for (let j = i + 1; j < tokens.length; j += 1) {
			const tok = tokens[j];
			const inlineMethod = tok.match(/^(?:-X|--method=)([A-Za-z]+)$/);
			if (inlineMethod) {
				explicitMethod = inlineMethod[1].toUpperCase();
				continue;
			}
			if ((tok === "-X" || tok === "--method") && j + 1 < tokens.length) {
				explicitMethod = tokens[j + 1].toUpperCase();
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
				(/^-f.+/.test(tok)) ||
				(/^-F.+/.test(tok))
			) {
				hasMutatingFieldOrInput = true;
			}
		}
		if (explicitMethod) {
			return /^(?:POST|PUT|PATCH|DELETE)$/.test(explicitMethod);
		}
		return hasMutatingFieldOrInput;
	}

	// Collect remaining positionals (noun, verb) skipping global flags like -R / --repo / --hostname
	const restPositionals: string[] = [sub];
	for (let j = i + 1; j < tokens.length; j += 1) {
		const tok = tokens[j];
		if (tok === "-R" || tok === "--repo" || tok === "--hostname") {
			j += 1;
			continue;
		}
		if (tok.startsWith("-")) continue;
		restPositionals.push(tok);
		if (restPositionals.length >= 2) break;
	}

	if (GH_MUTATING_NOUNS.has(restPositionals[0]) && restPositionals.length >= 2) {
		return GH_MUTATING_VERBS.has(restPositionals[1]);
	}
	return false;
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

export function parseAllowedCapabilitiesEnv(raw?: string): Set<Capability> | "*" {
	if (!raw || typeof raw !== "string") return new Set();
	const tokens = raw
		.split(",")
		.map((s) => s.trim())
		.filter(Boolean);
	if (tokens.includes("*")) return "*";
	const allowed = new Set<Capability>();
	for (const tok of tokens) {
		if ((ALL_CAPABILITIES as readonly string[]).includes(tok)) {
			allowed.add(tok as Capability);
		}
	}
	return allowed;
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
		if (cmdName === "cd" || cmdName === "pushd") {
			const target = shellCdTarget(tokens);
			if (target) cwd = resolveShellPathToken(target, cwd);
			continue;
		}
		let segmentRepo: RepoScope;
		let gitSubcommand: string | null = null;
		if (cmdName === "git") {
			const parsed = parseGitSelection(tokens, cwd);
			const envGitDir = env.GIT_DIR ? resolveShellPathToken(env.GIT_DIR, cwd) : undefined;
			const envWorkTree = env.GIT_WORK_TREE ? resolveShellPathToken(env.GIT_WORK_TREE, cwd) : undefined;
			const gitDir = parsed.gitDir ?? envGitDir;
			const workTree = parsed.workTree ?? envWorkTree;
			const selection = {
				...(gitDir ? { gitDir } : {}),
				...(workTree ? { workTree } : {}),
			};
			segmentRepo = resolveRepo(parsed.cwd, Object.keys(selection).length > 0 ? selection : undefined);
			gitSubcommand = parsed.subcommand;
		} else if (cmdName === "gh") {
			const envRepo = env.GH_REPO?.trim();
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
		const inner = extractShellWrapperInnerCommand(tokens);
		if (inner) {
			const hit = findPolicyMutationInCommand(inner, currentCwd, policyFiles, depth + 1);
			if (hit) return hit;
		}
	}
	return null;
}

export function createPolicySession(options: PolicySessionOptions = {}): PolicySession {
	const registry = options.registry ?? createCapabilityRegistry();
	const actor =
		options.actor ??
		(process.env.PI_SUBAGENT_CHILD === "1" || process.env.PI_TMUX_SUBAGENT_CHILD === "1" ? "worker" : "parent");
	const role = policyId(
		"role",
		options.role ?? (actor === "worker" ? process.env.PI_SUBAGENT_ROLE || "coder" : "parent"),
	);
	let runId = policyId("run", options.trustedIdentity?.runId ?? `run:${actor}`);
	let taskId = policyId("task", options.trustedIdentity?.taskId ?? `task:${actor}`);
	let parentSessionId = options.trustedIdentity?.parentSessionId;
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
			const rules = [...loadedFileRules, ...sessionRules];
			if (context.repoId !== repoId) {
				const extra = extraRepoLoaders.get(context.repoId);
				if (extra) rules.push(...extra.snapshot.rules);
			}
			return rules;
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
		reconstructionGeneration += 1;
		fallbackPolicyVersion += 1;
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
			parentSessionId = options.trustedIdentity?.parentSessionId ?? trustedSessionId;
			runId = policyId("run", options.trustedIdentity?.runId ?? trustedSessionId);
			taskId = policyId("task", options.trustedIdentity?.taskId ?? trustedSessionId);
			sessionFile = ctx.sessionManager?.getSessionFile?.();
		} catch {
				sessionId = policyId("session", "session:unknown");
				parentSessionId = options.trustedIdentity?.parentSessionId ?? "session:unknown";
				runId = policyId("run", options.trustedIdentity?.runId ?? "session:unknown");
				taskId = policyId("task", options.trustedIdentity?.taskId ?? "session:unknown");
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

	const handleInput = (
		event: { text?: unknown; source?: unknown },
		pi: Pick<ExtensionAPI, "appendEntry" | "sendMessage">,
	): InputEventResult | undefined => {
		const text = typeof event.text === "string" ? event.text : "";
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
		ctx: Pick<ExtensionContext, "hasUI" | "ui">,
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

	const block = (event: Record<string, unknown>, reason: string): PolicyToolCallResult => {
		blockedEvents.add(event);
		return { block: true, reason: redactSecrets(reason) };
	};

	const blockDecision = (
		event: Record<string, unknown>,
		decision: AuthorizationDecision,
		prefix = "",
	): PolicyToolCallResult => {
		const rejection = decision.rejection;
		return block(
			event,
			`${prefix}${decision.context.actor}:${rejection?.code ?? "authorization-denied"}: ${
				rejection?.remedy ?? "The central authorization engine denied this operation."
			}`,
		);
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
			role,
			mode: options.mode ?? "auto",
			modeSource: "none",
			toolId: policyId("tool", toolName),
			integrationId: policyId("integration", integrationOverride ?? integrationForTool(toolName)),
			...(parentToolCallId ? { parentToolCallId } : {}),
			policyVersion: options.policyVersion ?? policyLoader?.snapshot.version ?? fallbackPolicyVersion,
			catalogVersion: registry.catalogVersion,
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
			return block(
				event,
				`Skill "${lockedSkill}" is user-only (disable-model-invocation: true) and locked outside its current workflow. Do not read or invoke it directly; ask the user to run \`/skill:${lockedSkill}\` or check \`/skill-workflow status\`.`,
			);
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
		if (decision.rejection?.code !== "approval-required") return { result: blockDecision(event, decision, prefix) };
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
			let approvedDecision = engine.authorize(context, resolvedOperation, {
				...authorizationOptions(false),
				approval,
				requestStillCurrent: generation === reconstructionGeneration,
			});
			if (!approvedDecision.allowed) {
				return { result: blockDecision(event, approvedDecision, prefix), decision: approvedDecision, choice };
			}
			const invariant = evaluateInvariants(event);
			if (invariant) return { result: invariant, decision: approvedDecision, choice };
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
					toolId: context.toolId,
					integrationId: context.integrationId,
					repoId: context.repoId,
					...(context.workerId ? { workerId: context.workerId } : {}),
					actor: context.actor,
					sessionId: context.sessionId,
					parentSessionId: context.parentSessionId ?? context.sessionId,
					runId: context.runId,
					taskId: context.taskId,
					grantScopeKey: approvedDecision.grantScopeKey,
					...(ruleDuration === "once" ? { invocationScopeKey: approvedDecision.invocationScopeKey } : {}),
					createdBy: "user",
				};
				sessionRules.push(rule);
				if (ruleDuration === "once") createdOnceRuleId = rule.id;
				// Recheck after delegation and before installing/keeping authority. The
				// approval record itself is not reused here: the installed exact rule must
				// survive the freshly reloaded policy, and any deny beats it.
				approvedDecision = engine.authorize(context, resolvedOperation, {
					...authorizationOptions(!defer),
					requestStillCurrent: generation === reconstructionGeneration,
				});
				if (!approvedDecision.allowed) {
					const index = sessionRules.findIndex((candidate) => candidate.id === rule.id);
					if (index >= 0) sessionRules.splice(index, 1);
					return { result: blockDecision(event, approvedDecision, prefix), decision: approvedDecision, choice };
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
			}
			return {
				result: undefined,
				decision: approvedDecision,
				choice,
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
			return {
				...(defer ? { stage: { ...stage, context: refreshedContext } } : { stage }),
			};
		}
		const promise = performApproval();
		pendingApprovals.set(pendingKey, { promise });
		try {
			const outcome = await promise;
			return {
				...(outcome.result ? { result: outcome.result } : {}),
				...(outcome.createdOnceRuleId ? { stage: { ...stage, createdOnceRuleId: outcome.createdOnceRuleId } } : { stage }),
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
		`Intersections: actor=${context?.actor ?? actor} role=${context?.role ?? role} mode=${context?.mode ?? options.mode ?? "auto"} ` +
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

	const permissionsCommand = async (
		args: string,
		ctx: Pick<ExtensionContext, "hasUI" | "ui">,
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
				"Activation remedies:",
				activationLabel(),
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
				"Activation remedies:",
				activationLabel(decision),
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
			options.emitDelta?.({ kind: "permission", deltaId: `permission:${id}:restricted`, payload: { ruleId: id, scope, state: "denied" } });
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
			options.emitDelta?.({ kind: "permission", deltaId: `permission:${id}:reset`, payload: { ruleId: id, scope, state: "reset" } });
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
			modeSource: request.context.modeSource ?? "none",
			toolId: policyId("tool", request.toolId),
			integrationId: policyId("integration", request.integrationId),
			...(request.context.parentToolCallId
				? { parentToolCallId: policyId("call", request.context.parentToolCallId) }
				: {}),
			policyVersion: policyLoader?.snapshot.version ?? fallbackPolicyVersion,
			catalogVersion: registry.catalogVersion,
		};
		const boundClassifications = registry.classificationsFor(request.operation, {
			toolId: context.toolId,
			integrationId: context.integrationId,
		});
		if (boundClassifications.length === 0) {
			return deny(
				`Worker grant denied: operation ${redactSecrets(request.operation)} has no trusted classification for tool ${redactSecrets(request.toolId)} and integration ${redactSecrets(request.integrationId)}.`,
			);
		}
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
		const roleNames = new Set<string>([launch.role.toLowerCase()]);
		if (options.role) roleNames.add(options.role.trim().toLowerCase());
		const modeNames = new Set<string>([launch.mode]);
		if (options.mode) modeNames.add(options.mode);
		const ceilingReasons = (decision: AuthorizationDecision): string[] => {
			const reasons: string[] = [];
			const readOnlyRole = [...roleNames].some((roleName) => READ_ONLY_WORKER_ROLES.has(roleName));
			const mutatingTool = READ_ONLY_OPERATION_TOOLS.has(request.toolId);
			if (readOnlyRole && (decision.operationClass !== "ordinary" || mutatingTool)) {
				reasons.push(
					`role-denied: read-only role ${launch.role} cannot approve ${decision.operationClass} operation ${request.operation} with tool ${request.toolId}`,
				);
			}
			const restrictedMode = modeNames.has("plan") ? "plan" : modeNames.has("review") ? "review" : undefined;
			if (restrictedMode && (decision.operationClass !== "ordinary" || mutatingTool)) {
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
			if (!installed.allowed) {
				const index = sessionRules.findIndex((candidate) => candidate.id === rule.id);
				if (index >= 0) sessionRules.splice(index, 1);
				const installedDenied = denialReasons(installed);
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
		if (toolName !== "bash" && toolName !== "powershell") {
			return await authorizeOperation(event, ctx);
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
		for (const repo of analysis.repos) {
			const result = await authorizeOperation(event, ctx, "shell:ordinary", undefined, undefined, { repoScope: repo });
			if (result) return result;
		}
		const targets = analysis.targets;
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
		return await evaluateCapabilities(event, ctx);
	};

	return {
		reconstruct,
		handleInput,
		handlePermissionsInput,
		evaluateInvariants,
		evaluateCapabilities,
		evaluateToolCall,
		wasBlocked: (event: object) => blockedEvents.has(event),
		getUnlockedSkills: () => workflows.getUnlockedSkills(),
		getCurrentSkillWorkflow: () => workflows.getCurrentSkillWorkflow(),
		getSkillWorkflows: () => workflows.getSkillWorkflows(),
		getSessionCapabilities: () => new Set(sessionCapabilities),
		getAuthorizationDecisions: () => engine.getDecisions(),
		reloadPolicy,
		permissionsCommand,
		authorizeWorkerGrant,
	};
}
