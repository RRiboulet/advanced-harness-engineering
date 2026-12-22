/**
 * Shared capability, host-integrity, and user-only skill lock policy.
 *
 * Zero-side-effect ESM module: performs no filesystem reads, timers, or env
 * mutations at import time, and has no imports from other extension files so
 * both the parent orchestrator and future worker runtimes can share it without
 * circular dependencies.
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import * as path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import type { ContextDeltaEmitter } from "./context-delta.ts";

export const POLICY_SKILL_UNLOCK_ENTRY_TYPE = "orchestrator-policy-skill-unlock";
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
	/** One-shot override consumer from the parent orchestrator (`orchestrator_override`). */
	consumeOverride?: () => boolean;
	/** Optional bounded capability allowlist for workers. */
	allowedCapabilities?: ReadonlySet<Capability>;
	/** Optional env reader for testing without mutating `process.env`. */
	getAllowCapabilitiesEnv?: () => string | undefined;
	/** Model-facing notification only; policy state remains in this session. */
	emitDelta?: ContextDeltaEmitter;
}

export interface PolicySession {
	reconstruct(ctx: Pick<ExtensionContext, "cwd" | "sessionManager">): void;
	handleInput(event: { text?: unknown; source?: unknown }, pi: Pick<ExtensionAPI, "appendEntry">): void;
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
	getSessionCapabilities(): ReadonlySet<Capability>;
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
 * Reconstruct unlocked user-only skills from the active session branch.
 */
export function reconstructUnlockedSkills(branch: readonly unknown[]): Set<string> {
	const unlocked = new Set<string>();
	if (!Array.isArray(branch)) return unlocked;
	for (const entry of branch) {
		if (!isRecord(entry)) continue;
		if (entry.type !== "custom" || entry.customType !== POLICY_SKILL_UNLOCK_ENTRY_TYPE) continue;
		if (!isRecord(entry.data) || typeof entry.data.skill !== "string") continue;
		const name = entry.data.skill.trim().toLowerCase();
		if (name) unlocked.add(name);
	}
	return unlocked;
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
	const normalized = command.replace(/\s+/g, " ").trim();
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

export function createPolicySession(options: PolicySessionOptions = {}): PolicySession {
	let userOnlySkills = discoverUserOnlySkills();
	let unlockedSkills = new Set<string>();
	let sessionCwd: string | undefined;
	const sessionCapabilities = new Set<Capability>();
	const blockedEvents = new WeakSet<object>();

	const reconstruct = (ctx: Pick<ExtensionContext, "cwd" | "sessionManager">): void => {
		sessionCwd = ctx.cwd;
		userOnlySkills = discoverUserOnlySkills(ctx.cwd);
		let branch: readonly unknown[] = [];
		try {
			branch = ctx.sessionManager?.getBranch?.() ?? [];
		} catch {
			branch = [];
		}
		unlockedSkills = reconstructUnlockedSkills(branch);
		sessionCapabilities.clear();
	};

	const handleInput = (
		event: { text?: unknown; source?: unknown },
		pi: Pick<ExtensionAPI, "appendEntry">,
	): void => {
		if (event.source === "extension") return;
		const text = typeof event.text === "string" ? event.text : "";
		const skill = parseUserSkillSlashCommand(text);
		if (!skill || !userOnlySkills.has(skill)) return;
		const changed = !unlockedSkills.has(skill);
		unlockedSkills.add(skill);
		pi.appendEntry?.(POLICY_SKILL_UNLOCK_ENTRY_TYPE, { skill, at: Date.now() });
		if (changed) {
			options.emitDelta?.({
				kind: "skill",
				deltaId: `skill:${skill}:user-active`,
				payload: { skill, state: "active", activatedBy: "user" },
			});
		}
	};

	const block = (event: Record<string, unknown>, reason: string): PolicyToolCallResult => {
		blockedEvents.add(event);
		return { block: true, reason };
	};

	const evaluateInvariants = (event: Record<string, unknown>): PolicyToolCallResult | undefined => {
		const toolName = typeof event.toolName === "string" ? event.toolName : "";
		if (!toolName) return undefined;

		const lockedSkill = detectLockedSkillAccess(toolName, event.input, userOnlySkills, unlockedSkills, sessionCwd);
		if (lockedSkill) {
			return block(
				event,
				`Skill "${lockedSkill}" is user-only (disable-model-invocation: true) and locked for this session. Do not read or invoke it directly; suggest that the user run \`/skill:${lockedSkill}\` instead.`,
			);
		}

		if (toolName !== "bash" && toolName !== "powershell") return undefined;
		const cmd = isRecord(event.input) && typeof event.input.command === "string" ? event.input.command : "";
		if (!cmd) return undefined;

		const violation = detectHostIntegrityViolation(cmd);
		if (violation) {
			if (options.consumeOverride?.()) return undefined;
			return block(event, violation.reason);
		}

		return undefined;
	};

	const evaluateCapabilities = async (
		event: Record<string, unknown>,
		ctx: Pick<ExtensionContext, "hasUI" | "ui">,
	): Promise<PolicyToolCallResult | undefined> => {
		const toolName = typeof event.toolName === "string" ? event.toolName : "";
		if (toolName !== "bash" && toolName !== "powershell") return undefined;
		const cmd = isRecord(event.input) && typeof event.input.command === "string" ? event.input.command : "";
		if (!cmd) return undefined;

		const required = detectRequiredCapabilities(cmd);
		if (required.length === 0) return undefined;

		for (const cap of required) {
			if (options.allowedCapabilities && !options.allowedCapabilities.has(cap)) {
				return block(
					event,
					`Capability "${cap}" was not delegated to this worker (not in allowedCapabilities).`,
				);
			}
			if (sessionCapabilities.has(cap)) continue;

			const envRaw = options.getAllowCapabilitiesEnv
				? options.getAllowCapabilitiesEnv()
				: process.env[ALLOW_CAPABILITIES_ENV];
			const envAllowed = parseAllowedCapabilitiesEnv(envRaw);
			if (envAllowed === "*" || envAllowed.has(cap)) {
				continue;
			}

			if (ctx.hasUI) {
				if (typeof ctx.ui?.select !== "function") {
					return block(event, `Capability "${cap}" denied: interactive UI select() is unavailable.`);
				}
				const choice = await ctx.ui.select(
					buildCapabilityPromptTitle(cap, cmd),
					["Allow once", "Allow for session", "Deny"],
					{ blockedKind: "permission" },
				);
				if (choice === "Allow for session") {
					sessionCapabilities.add(cap);
					options.emitDelta?.({
						kind: "permission",
						deltaId: `permission:${cap}:session-granted`,
						payload: { capability: cap, scope: "session", state: "granted" },
					});
					continue;
				}
				if (choice === "Allow once") {
					continue;
				}
				return block(event, `Capability "${cap}" was denied by the user.`);
			}

			return block(
				event,
				`Capability "${cap}" is blocked in non-interactive mode (no UI). Set ${ALLOW_CAPABILITIES_ENV}=${cap} or run interactively to grant consent.`,
			);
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
		getUnlockedSkills: () => new Set(unlockedSkills),
		getSessionCapabilities: () => new Set(sessionCapabilities),
	};
}
