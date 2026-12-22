/**
 * Shared capability, host-integrity, and user-only skill lock policy.
 *
 * Zero-side-effect ESM module: performs no filesystem reads, timers, or env
 * mutations at import time. Parent and worker runtimes share this policy-session
 * adapter, which delegates every capability decision to the central engine.
 */

import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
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
	sessionPolicyFile,
	type PolicyFileLoader,
} from "./policy-files.ts";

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

		if (cmdName === "cd" && stripped[1]) {
			const dir = stripped[1].replace(/\\/g, "/");
			cwdHint = cwdHint
				? path.posix.resolve(cwdHint, dir)
				: path.posix.normalize(dir);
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

function stripCommandWrappers(rawTokens: string[]): { tokens: string[]; hasSudo: boolean } {
	const tokens = [...rawTokens];
	let i = 0;
	let hasSudo = false;

	while (i < tokens.length) {
		const tok = tokens[i];
		if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) {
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
	return { tokens: rest, hasSudo };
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

export function createPolicySession(options: PolicySessionOptions = {}): PolicySession {
	const registry = options.registry ?? createCapabilityRegistry();
	const actor =
		options.actor ??
		(process.env.PI_SUBAGENT_CHILD === "1" || process.env.PI_TMUX_SUBAGENT_CHILD === "1" ? "worker" : "parent");
	const role = policyId(
		"role",
		options.role ?? (actor === "worker" ? process.env.PI_SUBAGENT_ROLE || "coder" : "parent"),
	);
	const runId = policyId("run", `run:${actor}`);
	const taskId = policyId("task", `task:${actor}`);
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
	let policyResolutionFailure: PolicyFileFailure | undefined;
	let notifyPolicyWarning: ((message: string) => void) | undefined;
	const sessionCapabilities = new Set<Capability>();
	const sessionRules: PermissionRule[] = [];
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
	const engine: AuthorizationEngine = createAuthorizationEngine(registry, {
		onDecision: options.onAuthorizationDecision,
		getTrustedRules: () => [...loadedFileRules, ...sessionRules],
		getPolicyFailures: () => [
			...(policyLoader?.snapshot.failures ?? []),
			...(policyResolutionFailure ? [policyResolutionFailure] : []),
		],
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

	const reconstruct = (
		ctx: Pick<ExtensionContext, "cwd" | "sessionManager"> & Partial<Pick<ExtensionContext, "ui">>,
	): void => {
		reconstructionGeneration += 1;
		fallbackPolicyVersion += 1;
		sessionCwd = ctx.cwd;
		repoId = policyId("repo", ctx.cwd);
		policyLoader = undefined;
		loadedFileRules = [];
		policyResolutionFailure = undefined;
		notifyPolicyWarning = (message) => ctx.ui?.notify?.(message, "warning");
		let sessionFile: string | undefined;
		try {
			sessionId = policyId("session", ctx.sessionManager?.getSessionId?.() || "session:unknown");
			sessionFile = ctx.sessionManager?.getSessionFile?.();
		} catch {
			sessionId = policyId("session", "session:unknown");
		}
		policyFilePaths = [
			defaultGlobalPolicyFile(),
			path.join(ctx.cwd, ".pi", "permissions.json"),
			...(sessionFile ? [sessionPolicyFile(sessionFile)] : []),
		];
		try {
			const repo = resolveRepoPolicyContext(ctx.cwd);
			repoId = repo.id;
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
				ruleId: `policy-file:repo:${policyId("path", ctx.cwd)}`,
				code: "policy-invalid",
				source: "permission",
				decidedBy: "repo",
				retryable: false,
				remedy: `Resolve the canonical repository and repair its versioned policy file before reloading. ${redactSecrets(error instanceof Error ? error.message : String(error))}`,
				equivalenceKey: "policy-file:repo:identity",
			};
			warnPolicy(policyResolutionFailure.remedy);
		}
		userOnlySkills = discoverUserOnlySkills(ctx.cwd);
		let branch: readonly unknown[] = [];
		try {
			branch = ctx.sessionManager?.getBranch?.() ?? [];
		} catch {
			branch = [];
		}
		workflows.reconstruct(branch);
		sessionCapabilities.clear();
		sessionRules.length = 0;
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

	const contextFor = (event: Record<string, unknown>, integrationOverride?: string): AuthorizationContext => {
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
			executionId: policyId("execution", `${callId}:${++executionCounter}`),
			runId,
			taskId,
			repoId,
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
		if (policyFilePaths.length === 0) return null;
		const cwd = sessionCwd ?? process.cwd();
		if (toolName === "write" || toolName === "edit") {
			for (const candidate of collectPathStrings(isRecord(event.input) ? event.input : {})) {
				if (isPolicyFilePath(candidate, policyFilePaths, cwd)) return candidate;
			}
			return null;
		}
		if (toolName !== "bash" && toolName !== "powershell") return null;
		const command = isRecord(event.input) && typeof event.input.command === "string" ? event.input.command : "";
		if (!command) return null;
		for (const file of policyFilePaths) {
			if (command.includes(file) || command.includes(path.basename(file))) return file;
		}
		return null;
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

	const authorizeOperation = async (
		event: Record<string, unknown>,
		ctx: Pick<ExtensionContext, "hasUI" | "ui">,
		operation?: string,
		capability?: Capability,
		integrationOverride?: string,
	): Promise<PolicyToolCallResult | undefined> => {
		const generation = reconstructionGeneration;
		const invocation = invocations.get(event) ?? { input: event.input, valid: true, frozen: false };
		const context = contextFor(event, integrationOverride);
		const declaredOperation =
			isRecord(invocation.input) && typeof invocation.input.operation === "string"
				? invocation.input.operation.trim()
				: "";
		const toolName = typeof event.toolName === "string" ? event.toolName : "unknown";
		// Accept a declared operation only within its registered tool/integration
		// binding. Unknown names are hashed rather than falling back to a descriptor
		// default or persisting caller-supplied text in a session rule or prompt.
		const requestedOperation = declaredOperation || `tool:${toolName || "unknown"}`;
		const boundClassifications = registry.classificationsFor(requestedOperation, {
			toolId: context.toolId,
			integrationId: context.integrationId,
		});
		const resolvedOperation = operation ??
			(boundClassifications.length > 0
				? requestedOperation
				: `unknown:${createHash("sha256").update(requestedOperation).digest("hex")}`);
		const authorizationOptions = () => ({
			input: invocation.input,
			inputValid: invocation.valid,
			unknownOperationFloor: operation === undefined && boundClassifications.length === 0,
		});
		let decision = engine.authorize(context, resolvedOperation, authorizationOptions());
		const requiresImmutableInvocation =
			toolName === "bash" || toolName === "powershell" || decision.operationClass !== "ordinary";
		if (requiresImmutableInvocation && !invocation.frozen) {
			// Shell text can change its operation class, and non-ordinary operations need
			// an immutable approval/integrity binding. This remains synchronous and
			// post-delegation, before any prompt or execution; ordinary non-shell tools
			// keep supporting downstream metadata annotations.
			invocation.frozen = true;
			try {
				freezeInvocationInput(invocation.input);
			} catch {
				invocation.valid = false;
			}
			decision = engine.authorize(context, resolvedOperation, authorizationOptions());
		}
		const prefix = capability ? `Capability "${capability}" ` : "";
		if (decision.allowed) return undefined;
		if (decision.rejection?.code !== "approval-required") return blockDecision(event, decision, prefix);
		if (!ctx.hasUI) {
			return blockDecision(event, decision, `${prefix}Non-interactive mode; no ambient environment grant is accepted. `);
		}
		if (typeof ctx.ui?.select !== "function") {
			return blockDecision(event, decision, `${prefix}Interactive UI select() is unavailable. `);
		}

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
		decision = engine.authorize(context, resolvedOperation, {
			...authorizationOptions(),
			approval,
			requestStillCurrent: generation === reconstructionGeneration,
		});
		if (!decision.allowed) return blockDecision(event, decision, prefix);
		// Recheck after delegation and before installing any grant. The invocation
		// itself is frozen, while reconstruction invalidates the response generation.
		const invariant = evaluateInvariants(event);
		if (invariant) return invariant;
		if (choice === "Allow for session") {
			const rule: PermissionRule = {
				id: `rule:session:${decision.approvalScopeKey}`,
				scope: "session",
				effect: "allow",
				duration: "session",
				operation: resolvedOperation,
				...(capability ? { capabilityId: capability } : {}),
				toolId: context.toolId,
				integrationId: context.integrationId,
				repoId: context.repoId,
				...(context.workerId ? { workerId: context.workerId } : {}),
				createdBy: "user",
			};
			sessionRules.push(rule);
			if (capability) sessionCapabilities.add(capability);
			const permissionId = capability ?? decision.classifications[0]?.equivalenceKey ?? decision.approvalScopeKey;
			options.emitDelta?.({
				kind: "permission",
				deltaId: `permission:${permissionId}:session-granted`,
				payload: { capability: permissionId, scope: "session", state: "granted" },
			});
		}
		return undefined;
	};

	const evaluateCapabilities = async (
		event: Record<string, unknown>,
		ctx: Pick<ExtensionContext, "hasUI" | "ui">,
	): Promise<PolicyToolCallResult | undefined> => {
		// Capture Pi's actual validated args object after delegation's legitimate
		// patches. Non-ordinary authorization freezes this same object before any
		// prompt, so replacing event.input cannot change the approved execution.
		invocations.set(event, { input: event.input, valid: true, frozen: false });
		// Recheck after delegation rather than trusting the first invariant hook's snapshot.
		const invariant = evaluateInvariants(event);
		if (invariant) return invariant;
		const toolName = typeof event.toolName === "string" ? event.toolName : "";
		if (toolName !== "bash" && toolName !== "powershell") {
			return await authorizeOperation(event, ctx);
		}
		const input = invocations.get(event)?.input;
		const cmd = isRecord(input) && typeof input.command === "string" ? input.command : "";
		const required = detectRequiredCapabilities(cmd);
		if (required.length === 0) return await authorizeOperation(event, ctx, "shell:ordinary");
		for (const capability of required) {
			const result = await authorizeOperation(
				event,
				ctx,
				`shell:${capability}`,
				capability,
				capabilityIntegration(capability),
			);
			if (result) return result;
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
	};
}
