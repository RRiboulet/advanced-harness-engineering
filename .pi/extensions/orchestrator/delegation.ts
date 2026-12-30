/**
 * Pure logic and configuration loader for the Pragmatic Orchestrator delegation
 * workflow: role->model routing, per-turn discovery budgets, parent write caps,
 * read-only shell allowlist, and post-edit test/code-review completion gates.
 *
 * Zero Pi runtime coupling: every rule is testable as a pure function.
 */

import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { redactSecrets } from "./advisor.ts";
import { GATE_CONFIG_BASENAME } from "./config.ts";
import {
	acceptReviewFindingsByUser,
	mergeReviewFindings,
	mergeStrictReviewFindings,
	restoreReviewFindings,
	reviewChangeKey as reviewChangeKeyFor,
	reviewRevision,
	serializeReviewFindings,
	summarizeOpenFindings,
	hasUnaccountedBlockingFindings,
	REVIEW_FINDINGS_ENTRY_TYPE,
	type ReviewFindingClosureProvenance,
	type ReviewFindingRecord,
	type StrictReviewFindingsResult,
} from "./review-findings.ts";
export {
	acceptReviewFindingsByUser,
	mergeReviewFindings,
	mergeStrictReviewFindings,
	restoreReviewFindings,
	reviewChangeKey as reviewChangeKeyFor,
	reviewRevision,
	serializeReviewFindings,
	summarizeOpenFindings,
	hasUnaccountedBlockingFindings,
	REVIEW_FINDINGS_ENTRY_TYPE,
	type ReviewFindingClosureProvenance,
	type ReviewFindingRecord,
	type StrictReviewFindingsResult,
} from "./review-findings.ts";
import { resolveSubagentWaitRef, type RunSettledPayload, type RunStartedPayload, type RunsSnapshotPayload } from "./events.ts";
import { ALL_CAPABILITIES } from "./policy.ts";
import { detectWeakCommand } from "./verify.ts";
import { extractNonZeroSkippedTestCount } from "./skipped-tests.ts";
import { globToRegExp } from "./workspace.ts";

export const DELEGATION_MODES = ["enforce", "warn", "off"] as const;
export type DelegationMode = (typeof DELEGATION_MODES)[number];
export const DEPRECATED_AUTONOMOUS_FRONTIER_WARNING =
	'Delegation mode "autonomous-frontier" is deprecated and has been coerced to "enforce".';

export const DELEGATION_SECTION = "delegation";
export const DELEGATION_CONFIG_BASENAME = "orchestrator-delegation.json";
export const DELEGATION_ENV = "PI_ORCHESTRATOR_DELEGATION";
export const DELEGATION_CONFIG_ENV = "PI_ORCHESTRATOR_DELEGATION_CONFIG";
/** Wave 2-06 candidate opt-in for model-judged advisory guidance (exactly "1").
 *  Advisory prompt text only: never a router, authority, or gate change. */
export const ADAPTIVE_GUIDANCE_ENV = "PI_HARNESS_ADAPTIVE";
export const RECORD_REVIEW_TOOL = "orchestrator_record_review";
export const MAIN_REVIEW_VERDICTS = ["pass", "accepted_with_notes", "fail"] as const;
export type MainReviewVerdict = (typeof MAIN_REVIEW_VERDICTS)[number];

export interface MainModelReviewRecord {
	verdict: MainReviewVerdict;
	scope: string;
	summary: string;
	inspectedPaths?: string[];
	recordedAt: number;
}

export interface MainModelReviewResult {
	ok: boolean;
	error?: string;
	review?: MainModelReviewRecord;
}

/** Trusted-controller-only strict settlement options (opt-in; no defaults change). */
export interface StrictDelegationSettlementOptions {
	candidateId: string;
	provenance?: ReviewFindingClosureProvenance;
	reportComplete?: boolean;
	timedOut?: boolean;
	truncated?: boolean;
	unavailable?: boolean;
	attempt?: number;
	maxAttempts?: number;
	attemptCapExhausted?: boolean;
	userAcceptedFindingIds?: Iterable<string>;
	userAcceptanceEvidence?: string;
	revision?: string;
}

export type TurnMode = "qa" | "debug" | "review" | "implement" | "quick-fix" | "security";

/** The parent rules that get a per-turn warn-once when `softFirstOffense` is on
 *  (spec R1): direct `write`, edit of an unread file, edit-line cap, edit-file
 *  cap, and discovery-budget overflow. */
export const SOFT_FIRST_RULES = ["write", "edit-unread", "edit-lines", "edit-files", "discovery"] as const;
export type SoftFirstRule = (typeof SOFT_FIRST_RULES)[number];

export interface RoleSpec {
	provider?: string;
	model?: string;
	inheritModel?: boolean;
	thinking?: string;
	tools?: string[];
	description: string;
	configuredByUser: boolean;
	enabled: boolean;
}

export interface DelegationConfig {
	mode: DelegationMode;
	/** Opt-in wave2-06 model-judged advisory guidance; enabled only by
	 *  PI_HARNESS_ADAPTIVE=1. It changes prompt wording, never routing or authority. */
	adaptiveGuidance?: boolean;
	directPrefix: string;
	discoveryTools: string[];
	discoveryBudgets: Record<TurnMode, number>;
	maxEditLines: number;
	maxEditedFilesPerTurn: number;
	/** First violation of a given parent rule in a turn warns instead of denying
	 *  (spec R1). `true` (default): the first same-rule violation per turn is
	 *  allowed once with the steering warning; the second hard-denies. `false`
	 *  keeps the hard deny on the first offense. */
	softFirstOffense: boolean;
	/** Refill the discovery budget once per turn when the turn is reclassified
	 *  mid-turn (spec R3). `true` (default): the first task-shape change of a
	 *  turn resets the discovery count to the new mode's budget, once per turn;
	 *  `false` keeps the fixed per-turn budget. */
	discoveryReclassifyRefill: boolean;
	steerUnlockThreshold: number;
	settleAttemptCap: number;
	reviewThresholdFiles: number;
	reviewThresholdLines: number;
	selfReviewMaxFiles: number;
	selfReviewMaxLines: number;
	selfReviewBlockedPatterns: string[];
	ignoredArtifactPatterns: string[];
	exemptExtensions: string[];
	testExtensions: string[];
	reviewExtensions: string[];
	verifyCommandPatterns: string[];
	verifyExcludePatterns: string[];
	modelMentionPatterns: string[];
	roles: Record<string, RoleSpec>;
}

export interface DelegationConfigSource {
	/** Highest-precedence valid layer that applied at least one limit setting. */
	layer: "defaults" | "global" | "project";
	/** Which global limit source was applied; never a filesystem path. */
	globalKind: "none" | "agent" | "env";
	/** True when a trusted project `.pi/orchestrator.json` delegation section applied at least one limit setting. */
	projectSection: boolean;
}

export interface DelegationConfigRead {
	config: DelegationConfig;
	warnings: string[];
	/** Read-only owner attribution for display; never exposes user paths. */
	source: DelegationConfigSource;
}

export interface ConfiguredModelCandidate {
	provider?: string;
	model: string;
}

export interface ExplicitModelSelection {
	alias: string;
	role: string;
	status: "resolved" | "ambiguous" | "unresolved";
	provider?: string;
	model?: string;
	candidateModels: ConfiguredModelCandidate[];
}

export interface TurnClassification {
	turnMode: TurnMode;
	discoveryBudget: number;
	directBypass: boolean;
	promptHasModelMention: boolean;
	/** User-requested model selection scoped to one role for this turn only. */
	userModelSelection?: ExplicitModelSelection;
	/** True when a task-shape regex matched the text (security/review/debug/
	 *  quick-fix/qa), false when only the `implement` fallback applied. Lets
	 *  mid-turn reclassification signals ignore shape-less prose (e.g. wake
	 *  messages) that would otherwise always classify as `implement`. */
	shapeMatched?: boolean;
}

export interface DelegationState {
	// Turn state
	turnMode: TurnMode;
	discoveryBudget: number;
	discoveryCount: number;
	/** Set once the once-per-turn discovery refill (spec R3) has been consumed;
	 *  cleared with the other per-turn counters. */
	discoveryReclassifyRefillUsed: boolean;
	directBypass: boolean;
	promptHasModelMention: boolean;
	/** Explicit model choice from the current user request; cleared per turn. */
	userModelSelection?: ExplicitModelSelection;
	editedFilesThisTurn: Set<string>;
	/** Cumulative changed lines across all parent edits allowed this turn (spec
	 *  R2 as shipped by ticket 08): `maxEditLines` bounds the per-turn TOTAL
	 *  across the edited files, not each edit alone; cleared with the other
	 *  per-turn counters. */
	editedLinesThisTurn: number;
	/** Rules already soft-warned this turn (spec R1); cleared with the other
	 *  per-turn counters. */
	softWarnedRules: Set<SoftFirstRule>;
	steerCounts: Map<string, number>;
	countedSteerToolCallIds: Set<string>;
	escalationUnlocked: boolean;
	settleBlocksThisTurn: number;
	mutatedFilesThisTurn: boolean;
	// Session state
	viewedFiles: Set<string>;
	testsRequired: boolean;
	testsVerified: boolean;
	verifiedCommandsSinceLastEdit: string[];
	skippedTestWarnings: string[];
	/** Maps normalized worktree cwd (or "" when unknown) -> latest code edit timestamp in that worktree. */
	dirtyTestCwds: Map<string, number>;
	reviewRequired: boolean;
	reviewVerified: boolean;
	securitySensitiveDirty: boolean;
	dirtyReviewFiles: Set<string>;
	dirtyReviewMatchCandidates: Map<string, string[]>;
	dirtyReviewLines: number;
	parentEditedReviewDirty: boolean;
	hasCompletedReview: boolean;
	postReviewDirtyFiles: Set<string>;
	reviewFindingsBlocking: boolean;
	lastReviewFindingsSummary?: string;
	lastCodeEditAt: number;
	lastReviewEditAt: number;
	lastReviewInspectionAt: number;
	lastMainReview: MainModelReviewRecord | null;
	reviewChangeKey: string;
	reviewFindings: ReviewFindingRecord[];
	/** Strict opt-in controller only; absent/false preserves default warn/enforce behavior. */
	strictClosureActive?: boolean;
	strictClosureBlocking?: boolean;
	runLineage: Map<string, string>;
	runTurnModes: Map<string, TurnMode>;
	runRoles: Map<string, string>;
	liveReviewRuns: Map<string, string>;
	pendingReviewDispatches: Map<string, string>;
}

export const GATE_CRITICAL_ROLES: ReadonlySet<string> = new Set([
	"coder",
	"reviewer",
	"security-reviewer",
]);

export function isRoleEnabled(config: DelegationConfig, roleName: string): boolean {
	const resolved = lookupRoleSpec(config.roles, roleName);
	return resolved ? resolved.spec.enabled !== false : false;
}

export const DEFAULT_ROLES: Readonly<Record<string, RoleSpec>> = Object.assign(Object.create(null), {
	explore: {
		inheritModel: true,
		thinking: "medium",
		tools: ["read", "grep", "find", "ls", "bash"],
		description: "Read-only codebase search and discovery",
		configuredByUser: false,
		enabled: true,
	},
	research: {
		inheritModel: true,
		thinking: "low",
		tools: ["read", "grep", "find", "ls", "bash"],
		description: "Read-only docs and reference lookup",
		configuredByUser: false,
		enabled: true,
	},
	oracle: {
		inheritModel: true,
		thinking: "high",
		tools: ["read", "grep", "find", "ls", "bash"],
		description: "Second opinion for high-risk/complex planning, architecture tradeoffs, spec stress-testing, and post-stall diagnosis",
		configuredByUser: false,
		enabled: true,
	},
	coder: {
		inheritModel: true,
		thinking: "high",
		description: "Implementation, multi-file edits, and running tests/linters",
		configuredByUser: false,
		enabled: true,
	},
	reviewer: {
		inheritModel: true,
		thinking: "high",
		tools: ["read", "grep", "find", "ls", "bash"],
		description: "Independent code review",
		configuredByUser: false,
		enabled: true,
	},
	"security-reviewer": {
		inheritModel: true,
		thinking: "medium",
		tools: ["read", "grep", "find", "ls", "bash"],
		description: "Audit for high-risk auth, security, concurrency, redaction, and data-migration diffs (runs interrogate)",
		configuredByUser: false,
		enabled: true,
	},
});

export const DEFAULT_DELEGATION_CONFIG: DelegationConfig = {
	mode: "warn",
	adaptiveGuidance: false,
	directPrefix: "!direct",
	discoveryTools: ["read", "grep", "find", "ls"],
	discoveryBudgets: {
		qa: 12,
		debug: 8,
		review: 8,
		implement: 6,
		"quick-fix": 6,
		security: 4,
	},
	maxEditLines: 60,
	maxEditedFilesPerTurn: 3,
	softFirstOffense: true,
	discoveryReclassifyRefill: true,
	steerUnlockThreshold: 2,
	settleAttemptCap: 2,
	reviewThresholdFiles: 3,
	reviewThresholdLines: 80,
	selfReviewMaxFiles: 3,
	selfReviewMaxLines: 150,
	selfReviewBlockedPatterns: [
		"**/auth/**",
		"**/auth",
		"**/auth.*",
		"**/auth-*",
		"**/auth-*/**",
		"**/auth_*",
		"**/auth_*/**",
		"**/*-auth*",
		"**/*-auth*/**",
		"**/*_auth*",
		"**/*_auth*/**",
		"**/oauth*",
		"**/oauth*/**",
		"**/*security*",
		"**/*security*/**",
		"**/*crypto*",
		"**/*crypto*/**",
		"**/*policy*",
		"**/*policy*/**",
		"**/*credentials*",
		"**/*credentials*/**",
		"**/migrations/**",
		"**/.github/workflows/**",
	],
	ignoredArtifactPatterns: [
		"**/node_modules/**",
		"**/.vite/**",
		"**/.cache/**",
		"**/dist/**",
		"build/**",
		"**/.next/**",
		"out/**",
		"**/coverage/**",
		"**/*.tsbuildinfo",
		"**/package-lock.json",
		"**/pnpm-lock.yaml",
		"**/yarn.lock",
	],
	exemptExtensions: [".md", ".txt", ".rst", ".adoc"],
	testExtensions: [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".py", ".go", ".rs", ".java", ".rb", ".sh"],
	reviewExtensions: [
		".ts",
		".tsx",
		".js",
		".jsx",
		".mjs",
		".cjs",
		".py",
		".go",
		".rs",
		".java",
		".rb",
		".sh",
		".tf",
		".sql",
		".json",
		".yml",
		".yaml",
		".toml",
	],
	verifyCommandPatterns: [
		String.raw`^(?:[^\s]*\/)?node\s+--test\b`,
		String.raw`^(?:(?:[^\s]*\/)?node\s+)?(?:\.\/|[^\s]*\/)?tools\/quality-gate\.mjs\b`,
		String.raw`^(?:(?:python3?|py)\s+-m\s+|(?:uv\s+run|poetry\s+run|pipenv\s+run)\s+)?(?:[^\s]*\/)?pytest\b`,
		String.raw`^(?:(?:python3?|py)\s+-m\s+|(?:uv\s+run|poetry\s+run)\s+)?(?:[^\s]*\/)?ruff\b`,
		String.raw`^(?:(?:npx|pnpm\s+exec|bunx)\s+)?(?:[^\s]*\/)?vitest\b`,
		String.raw`^(?:(?:npx|pnpm\s+exec|bunx)\s+)?(?:[^\s]*\/)?jest\b`,
		String.raw`^(?:[^\s]*\/)?(npm|pnpm|yarn|bun)\s+(run\s+)?(test|lint|check|typecheck)\b`,
		String.raw`^(?:[^\s]*\/)?pnpm\s+(?:-r|--recursive)(?:\s+run)?\s+(test|lint|check|typecheck)\b`,
		String.raw`^(?:[^\s]*\/)?cargo\s+(test|check|clippy)\b`,
		String.raw`^(?:[^\s]*\/)?go\s+test\b`,
		String.raw`^(?:[^\s]*\/)?make\s+(test|check)\b`,
		String.raw`^(?:(?:python3?|py)\s+-m\s+)?(?:[^\s]*\/)?unittest\b`,
		String.raw`^(?:(?:ba)?sh\s+)?(?:\.\/|[^\s]*\/)?scripts\/test\.sh\b`,
		String.raw`^(?:(?:ba)?sh\s+)?(?:[^\s]*\/)?run_[^\s]*tests\.sh\b`,
		String.raw`^(?:(?:ba)?sh\s+)?(?:[^\s]*\/)?test-isolated-[^\s]*\.sh\b`,
		String.raw`^(?:(?:npx|pnpm\s+exec|bunx)\s+)?(?:[^\s]*\/)?tsc\b`,
		String.raw`^(?:(?:npx|pnpm\s+exec|bunx)\s+)?(?:[^\s]*\/)?eslint\b`,
		String.raw`^(?:[^\s]*\/)?deno\s+(test|check|lint)\b`,
		String.raw`^(?:[^\s]*\/)?mvnw?(?:\s+-\S+)*\s+(?:clean\s+)?(?:test|verify|compile|test-compile)\b`,
		String.raw`^(?:[^\s]*\/)?gradlew?(?:\s+-\S+)*\s+(?:clean\s+)?(?:test|check|build)\b`,
		String.raw`^(?:[^\s]*\/)?dotnet\s+test\b`,
		String.raw`^(?:bundle\s+exec\s+)?(?:[^\s]*\/)?rspec\b`,
	],
	verifyExcludePatterns: [
		"test-local-",
		String.raw`\buvicorn\b`,
		String.raw`\bwatch\b`,
		String.raw`--watch\b`,
		String.raw`\bquality-gate\.mjs\b.*\s(?:--status|--list|--help|-h)(?=\s|$)`,
		String.raw`\bquality-gate\.mjs\b.*\s--config(?:\s+|=)(?:["']?(?:\/|~|\.\.(?:\/|$))|[^\s"']*\/\.\.(?:\/|$))`,
	],
	modelMentionPatterns: [
		String.raw`\b(opus|sonnet|haiku|deepseek|gemini|claude|gpt[\w.-]*|model|provider)\b`,
	],
	roles: DEFAULT_ROLES as Record<string, RoleSpec>,
};

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

const RESERVED_ROLE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export function normalizeRoleName(role: string): string {
	return role.trim().toLowerCase();
}

function lookupRoleSpec(
	roles: Readonly<Record<string, RoleSpec>>,
	rawRoleName: string,
): { canonicalName: string; spec: RoleSpec } | undefined {
	const normalized = normalizeRoleName(rawRoleName);
	if (!normalized || RESERVED_ROLE_KEYS.has(normalized)) return undefined;
	if (Object.hasOwn(roles, normalized)) {
		return { canonicalName: normalized, spec: roles[normalized]! };
	}
	for (const [key, spec] of Object.entries(roles)) {
		if (normalizeRoleName(key) === normalized && !RESERVED_ROLE_KEYS.has(normalized)) {
			return { canonicalName: key, spec };
		}
	}
	return undefined;
}

function cloneRoles(roles: Readonly<Record<string, RoleSpec>>): Record<string, RoleSpec> {
	const out: Record<string, RoleSpec> = Object.create(null);
	for (const [name, spec] of Object.entries(roles)) {
		const normalized = normalizeRoleName(name);
		if (!normalized || RESERVED_ROLE_KEYS.has(normalized)) continue;
		out[normalized] = {
			...spec,
			...(spec.tools ? { tools: [...spec.tools] } : {}),
		};
	}
	return out;
}

function cloneDefaultConfig(): DelegationConfig {
	return {
		...DEFAULT_DELEGATION_CONFIG,
		discoveryTools: [...DEFAULT_DELEGATION_CONFIG.discoveryTools],
		discoveryBudgets: { ...DEFAULT_DELEGATION_CONFIG.discoveryBudgets },
		exemptExtensions: [...DEFAULT_DELEGATION_CONFIG.exemptExtensions],
		testExtensions: [...DEFAULT_DELEGATION_CONFIG.testExtensions],
		reviewExtensions: [...DEFAULT_DELEGATION_CONFIG.reviewExtensions],
		selfReviewBlockedPatterns: [...DEFAULT_DELEGATION_CONFIG.selfReviewBlockedPatterns],
		ignoredArtifactPatterns: [...DEFAULT_DELEGATION_CONFIG.ignoredArtifactPatterns],
		verifyCommandPatterns: [...DEFAULT_DELEGATION_CONFIG.verifyCommandPatterns],
		verifyExcludePatterns: [...DEFAULT_DELEGATION_CONFIG.verifyExcludePatterns],
		modelMentionPatterns: [...DEFAULT_DELEGATION_CONFIG.modelMentionPatterns],
		roles: cloneRoles(DEFAULT_DELEGATION_CONFIG.roles),
	};
}

function isDelegationMode(value: unknown): value is DelegationMode {
	return typeof value === "string" && (DELEGATION_MODES as readonly string[]).includes(value);
}

function mergeStringArray(
	raw: unknown,
	fieldName: string,
	warnings: string[],
	validateRegex = false,
): string[] | undefined {
	if (raw === undefined) return undefined;
	if (!Array.isArray(raw)) {
		warnings.push(`${fieldName} must be an array of strings`);
		return undefined;
	}
	const out: string[] = [];
	for (const item of raw) {
		if (typeof item !== "string" || !item.trim()) {
			warnings.push(`${fieldName} contains a non-string or empty entry; skipping it`);
			continue;
		}
		if (validateRegex) {
			try {
				new RegExp(item, "i");
			} catch (err) {
				warnings.push(`${fieldName} invalid regex "${item}": ${err instanceof Error ? err.message : String(err)}`);
				continue;
			}
		}
		out.push(item);
	}
	return out;
}

function mergeNonNegativeInt(
	raw: unknown,
	fieldName: string,
	warnings: string[],
): number | undefined {
	if (raw === undefined) return undefined;
	if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 0) {
		warnings.push(`${fieldName} must be a non-negative integer`);
		return undefined;
	}
	return raw;
}

function mergePositiveInt(
	raw: unknown,
	fieldName: string,
	warnings: string[],
): number | undefined {
	if (raw === undefined) return undefined;
	if (typeof raw !== "number" || !Number.isInteger(raw) || raw <= 0) {
		warnings.push(`${fieldName} must be a positive integer`);
		return undefined;
	}
	return raw;
}

function mergeBoolean(raw: unknown, fieldName: string, warnings: string[]): boolean | undefined {
	if (raw === undefined) return undefined;
	if (typeof raw !== "boolean") {
		warnings.push(`${fieldName} must be a boolean`);
		return undefined;
	}
	return raw;
}

function mergeRoleOverride(
	base: Record<string, RoleSpec>,
	rawRoles: unknown,
	sourceLabel: string,
	warnings: string[],
): void {
	if (rawRoles === undefined) return;
	if (!isRecord(rawRoles)) {
		warnings.push(`${sourceLabel}: delegation.roles must be an object`);
		return;
	}
	const seenInLayer = new Set<string>();
	for (const [roleName, rawSpec] of Object.entries(rawRoles)) {
		const trimmedName = roleName.trim();
		const normalizedName = trimmedName.toLowerCase();
		if (RESERVED_ROLE_KEYS.has(normalizedName)) {
			warnings.push(`${sourceLabel}: ignoring reserved role name "${trimmedName}"`);
			continue;
		}
		if (!normalizedName || !isRecord(rawSpec)) {
			warnings.push(`${sourceLabel}: role "${roleName}" must be an object`);
			continue;
		}
		if (seenInLayer.has(normalizedName)) {
			warnings.push(
				`${sourceLabel}: role "${trimmedName}" collides case-insensitively with "${normalizedName}"; merging into "${normalizedName}"`,
			);
		}
		seenInLayer.add(normalizedName);
		const prev = Object.hasOwn(base, normalizedName) ? base[normalizedName] : undefined;
		const next: RoleSpec = prev
			? { ...prev, ...(prev.tools ? { tools: [...prev.tools] } : {}) }
			: { description: `Custom role ${normalizedName}`, configuredByUser: true, enabled: true };

		const hasExplicitProvider = typeof rawSpec.provider === "string" && rawSpec.provider.trim().length > 0;
		const hasExplicitModel = typeof rawSpec.model === "string" && rawSpec.model.trim().length > 0;

		if (hasExplicitProvider) next.provider = (rawSpec.provider as string).trim();
		if (hasExplicitModel) next.model = (rawSpec.model as string).trim();
		if (typeof rawSpec.thinking === "string" && rawSpec.thinking.trim()) {
			next.thinking = rawSpec.thinking.trim();
		}
		if (typeof rawSpec.description === "string" && rawSpec.description.trim()) {
			next.description = rawSpec.description.trim();
		}
		if (rawSpec.tools !== undefined) {
			const tools = mergeStringArray(rawSpec.tools, `${sourceLabel}: roles.${normalizedName}.tools`, warnings);
			if (tools) {
				const normalizedTools = [...new Set(tools.map((t) => t.trim().toLowerCase()).filter((t) => t.length > 0))];
				if (isReadOnlyWorkerToolRole(normalizedName)) {
					const disallowed = normalizedTools.filter((t) => !READ_ONLY_WORKER_TOOL_SET.has(t));
					const allowed = normalizedTools.filter((t) => READ_ONLY_WORKER_TOOL_SET.has(t));
					if (disallowed.length > 0) {
						warnings.push(
							`${sourceLabel}: roles.${normalizedName}.tools contains disallowed tool(s) (${disallowed.join(", ")}) for read-only role; stripping them`,
						);
					}
					next.tools =
						allowed.length > 0
							? allowed
							: [...(DEFAULT_ROLES[normalizedName]?.tools ?? READ_ONLY_WORKER_TOOLS)];
				} else {
					next.tools = normalizedTools;
				}
			}
		}
		const enabled = mergeBoolean(rawSpec.enabled, `${sourceLabel}: roles.${normalizedName}.enabled`, warnings);
		if (enabled !== undefined) next.enabled = enabled;

		if (typeof rawSpec.inheritModel === "boolean") {
			next.inheritModel = rawSpec.inheritModel;
			next.configuredByUser = true;
			if (rawSpec.inheritModel && !hasExplicitProvider && !hasExplicitModel) {
				delete next.provider;
				delete next.model;
			}
		} else if (hasExplicitProvider || hasExplicitModel) {
			next.inheritModel = false;
			next.configuredByUser = true;
		} else if (!prev) {
			next.configuredByUser = true;
		}

		base[normalizedName] = next;
	}
}

function mergeDelegationLayer(
	target: DelegationConfig,
	rawLayer: unknown,
	sourceLabel: string,
	warnings: string[],
): boolean {
	if (!isRecord(rawLayer)) {
		warnings.push(`${sourceLabel}: delegation config must be a JSON object`);
		return false;
	}
	let appliedLimit = false;

	if (rawLayer.mode !== undefined) {
		if (typeof rawLayer.mode === "string" && rawLayer.mode.trim().toLowerCase() === "autonomous-frontier") {
			target.mode = "enforce";
			warnings.push(DEPRECATED_AUTONOMOUS_FRONTIER_WARNING);
		} else if (isDelegationMode(rawLayer.mode)) {
			target.mode = rawLayer.mode;
		} else {
			warnings.push(`${sourceLabel}: invalid mode "${String(rawLayer.mode)}"`);
		}
	}

	if (rawLayer.directPrefix !== undefined) {
		if (typeof rawLayer.directPrefix === "string" && rawLayer.directPrefix.trim()) {
			target.directPrefix = rawLayer.directPrefix.trim();
		} else {
			warnings.push(`${sourceLabel}: directPrefix must be a non-empty string`);
		}
	}

	const discoveryTools = mergeStringArray(rawLayer.discoveryTools, `${sourceLabel}: discoveryTools`, warnings);
	if (discoveryTools) target.discoveryTools = discoveryTools;

	if (rawLayer.discoveryBudgets !== undefined) {
		if (!isRecord(rawLayer.discoveryBudgets)) {
			warnings.push(`${sourceLabel}: discoveryBudgets must be an object`);
		} else {
			for (const mode of Object.keys(target.discoveryBudgets) as TurnMode[]) {
				const v = mergeNonNegativeInt(
					rawLayer.discoveryBudgets[mode],
					`${sourceLabel}: discoveryBudgets.${mode}`,
					warnings,
				);
				if (v !== undefined) {
					target.discoveryBudgets[mode] = v;
					appliedLimit = true;
				}
			}
		}
	}

	const maxEditLines = mergePositiveInt(rawLayer.maxEditLines, `${sourceLabel}: maxEditLines`, warnings);
	if (maxEditLines !== undefined) {
		target.maxEditLines = maxEditLines;
		appliedLimit = true;
	}

	const maxEditedFiles = mergePositiveInt(
		rawLayer.maxEditedFilesPerTurn,
		`${sourceLabel}: maxEditedFilesPerTurn`,
		warnings,
	);
	if (maxEditedFiles !== undefined) {
		target.maxEditedFilesPerTurn = maxEditedFiles;
		appliedLimit = true;
	}

	const softFirstOffense = mergeBoolean(rawLayer.softFirstOffense, `${sourceLabel}: softFirstOffense`, warnings);
	if (softFirstOffense !== undefined) target.softFirstOffense = softFirstOffense;

	const reclassifyRefill = mergeBoolean(
		rawLayer.discoveryReclassifyRefill,
		`${sourceLabel}: discoveryReclassifyRefill`,
		warnings,
	);
	if (reclassifyRefill !== undefined) target.discoveryReclassifyRefill = reclassifyRefill;

	if (rawLayer.block !== undefined) {
		// Ticket 08 / F4: `block` is not a delegation key. The top-level `block`
		// of `.pi/orchestrator.json` is owned by the gate config (config.ts), the
		// single effective path; a `block` inside a delegation layer is inert, so
		// it is rejected with a warning instead of silently accepted.
		warnings.push(
			`${sourceLabel}: block is not a delegation key (the top-level block of ${GATE_CONFIG_BASENAME} is owned by the gate config); ignoring it`,
		);
	}

	const steerThreshold = mergePositiveInt(
		rawLayer.steerUnlockThreshold,
		`${sourceLabel}: steerUnlockThreshold`,
		warnings,
	);
	if (steerThreshold !== undefined) target.steerUnlockThreshold = steerThreshold;

	const settleCap = mergeNonNegativeInt(rawLayer.settleAttemptCap, `${sourceLabel}: settleAttemptCap`, warnings);
	if (settleCap !== undefined) {
		target.settleAttemptCap = settleCap;
		appliedLimit = true;
	}

	const revFiles = mergePositiveInt(rawLayer.reviewThresholdFiles, `${sourceLabel}: reviewThresholdFiles`, warnings);
	if (revFiles !== undefined) target.reviewThresholdFiles = revFiles;

	const revLines = mergePositiveInt(rawLayer.reviewThresholdLines, `${sourceLabel}: reviewThresholdLines`, warnings);
	if (revLines !== undefined) target.reviewThresholdLines = revLines;

	const selfRevFiles = mergeNonNegativeInt(rawLayer.selfReviewMaxFiles, `${sourceLabel}: selfReviewMaxFiles`, warnings);
	if (selfRevFiles !== undefined) target.selfReviewMaxFiles = selfRevFiles;

	const selfRevLines = mergeNonNegativeInt(rawLayer.selfReviewMaxLines, `${sourceLabel}: selfReviewMaxLines`, warnings);
	if (selfRevLines !== undefined) target.selfReviewMaxLines = selfRevLines;

	const selfRevBlocked = mergeStringArray(
		rawLayer.selfReviewBlockedPatterns,
		`${sourceLabel}: selfReviewBlockedPatterns`,
		warnings,
	);
	if (selfRevBlocked) target.selfReviewBlockedPatterns = selfRevBlocked;

	const ignoredArtifacts = mergeStringArray(
		rawLayer.ignoredArtifactPatterns,
		`${sourceLabel}: ignoredArtifactPatterns`,
		warnings,
	);
	if (ignoredArtifacts) target.ignoredArtifactPatterns = ignoredArtifacts;

	const exemptExts = mergeStringArray(rawLayer.exemptExtensions, `${sourceLabel}: exemptExtensions`, warnings);
	if (exemptExts) target.exemptExtensions = exemptExts.map((e) => e.toLowerCase());

	const testExts = mergeStringArray(rawLayer.testExtensions, `${sourceLabel}: testExtensions`, warnings);
	if (testExts) target.testExtensions = testExts.map((e) => e.toLowerCase());

	const revExts = mergeStringArray(rawLayer.reviewExtensions, `${sourceLabel}: reviewExtensions`, warnings);
	if (revExts) target.reviewExtensions = revExts.map((e) => e.toLowerCase());

	const verifyPatterns = mergeStringArray(
		rawLayer.verifyCommandPatterns,
		`${sourceLabel}: verifyCommandPatterns`,
		warnings,
		true,
	);
	if (verifyPatterns) target.verifyCommandPatterns = verifyPatterns;

	const verifyExcludes = mergeStringArray(
		rawLayer.verifyExcludePatterns,
		`${sourceLabel}: verifyExcludePatterns`,
		warnings,
		true,
	);
	if (verifyExcludes) target.verifyExcludePatterns = verifyExcludes;

	const mentionPatterns = mergeStringArray(
		rawLayer.modelMentionPatterns,
		`${sourceLabel}: modelMentionPatterns`,
		warnings,
		true,
	);
	if (mentionPatterns) target.modelMentionPatterns = mentionPatterns;

	mergeRoleOverride(target.roles, rawLayer.roles, sourceLabel, warnings);
	return appliedLimit;
}

function readJsonSafe(filePath: string, sourceLabel: string, warnings: string[]): unknown | undefined {
	let raw: string;
	try {
		raw = readFileSync(filePath, "utf8");
	} catch {
		// Fixed warning only: no path, raw exception, or user value.
		warnings.push(`${sourceLabel}: unreadable file`);
		return undefined;
	}
	try {
		return JSON.parse(raw) as unknown;
	} catch {
		// Fixed warning only: JSON.parse messages can include input excerpts.
		warnings.push(`${sourceLabel}: invalid JSON`);
		return undefined;
	}
}

export function readDelegationConfig(
	cwd: string,
	options: { trusted?: boolean; env?: NodeJS.ProcessEnv; agentDir?: string } = {},
): DelegationConfigRead {
	const env = options.env ?? process.env;
	const warnings: string[] = [];
	const config = cloneDefaultConfig();

	const agentDir = options.agentDir ?? (env.PI_CODING_AGENT_DIR?.trim() || path.join(os.homedir(), ".pi", "agent"));
	const explicitGlobalPath = env[DELEGATION_CONFIG_ENV]?.trim();
	const globalPath = explicitGlobalPath || path.join(agentDir, DELEGATION_CONFIG_BASENAME);
	const globalLabel = explicitGlobalPath
		? `global delegation config (${DELEGATION_CONFIG_ENV})`
		: `global ${DELEGATION_CONFIG_BASENAME}`;
	let globalKind: DelegationConfigSource["globalKind"] = "none";

	if (existsSync(globalPath)) {
		const parsed = readJsonSafe(globalPath, globalLabel, warnings);
		if (parsed !== undefined) {
			const appliedLimit = mergeDelegationLayer(config, parsed, globalLabel, warnings);
			if (appliedLimit) globalKind = explicitGlobalPath ? "env" : "agent";
		}
	} else if (explicitGlobalPath) {
		warnings.push(`${DELEGATION_CONFIG_ENV} points to a missing file`);
	}

	let projectSection = false;
	if (options.trusted === true) {
		const projectPath = path.join(cwd, ".pi", GATE_CONFIG_BASENAME);
		const projectLabel = `project .pi/${GATE_CONFIG_BASENAME}`;
		if (existsSync(projectPath)) {
			const parsed = readJsonSafe(projectPath, projectLabel, warnings);
			if (parsed !== undefined) {
				if (!isRecord(parsed)) {
					warnings.push(`${projectLabel}: expected top-level JSON object`);
				} else if (parsed[DELEGATION_SECTION] !== undefined) {
					const appliedLimit = mergeDelegationLayer(
						config,
						parsed[DELEGATION_SECTION],
						`${projectLabel}#${DELEGATION_SECTION}`,
						warnings,
					);
					if (appliedLimit) projectSection = true;
				}
				// The project file's top-level `block` is deliberately NOT merged
				// here (ticket 08 / F4): the gate config (config.ts) owns it, so
				// that top-level block is the single effective path.
			}
		}
	}

	const envMode = env[DELEGATION_ENV]?.trim().toLowerCase();
	if (envMode) {
		if (envMode === "autonomous-frontier") {
			config.mode = "enforce";
			warnings.push(DEPRECATED_AUTONOMOUS_FRONTIER_WARNING);
		} else if (isDelegationMode(envMode)) {
			config.mode = envMode;
		} else {
			warnings.push(`${DELEGATION_ENV}="${envMode}" is invalid; expected ${DELEGATION_MODES.join(" | ")}`);
		}
	}

	// Wave 2-06 candidate is opt-in only: exactly "1" enables model-judged
	// advisory prompt wording; every other/unset value keeps current guidance.
	config.adaptiveGuidance = env[ADAPTIVE_GUIDANCE_ENV]?.trim() === "1";

	return {
		config,
		warnings,
		source: {
			layer: projectSection ? "project" : globalKind !== "none" ? "global" : "defaults",
			globalKind,
			projectSection,
		},
	};
}

// --- Turn classifier -------------------------------------------------------

const SECURITY_REGEX =
	/(?:^|\s)\/security-review\b|\b(security|vulnerab\w*|cve|xss|sqli|sql\s+injection|csrf|ssrf|auth(?:entication|orization)?\s+bypass|exploit|pentest|red[- ]?team|secrets?\s+leak|audit\s+security|owasp)\b/i;
const REVIEW_REGEX =
	/(?:^|\s)(?:\/review\b|code[- ]?review|review\s+(?:this|the|my|our|pr|pull\s+request|diff|branch|changes?|commit|patch)|audit\s+(?:diff|changes|pr)|inspect\s+pr)\b|^review\b/i;
const DEBUG_REGEX =
	/\b(debug|diagnose|troubleshoot|why\s+(?:is|does|did|are|were)|failing\s+test|test\s+fail\w*|stack\s*trace|exception|traceback|crash(?:ing|ed)?|flaky|regression|root\s+cause|investigate\s+(?:the\s+)?(?:bug|error|failure|issue))\b/i;
const QUICK_FIX_REGEX =
	/\b(quick[- ]?fix|typo|rename|formatting|lint\s+fix|one[- ]?liner|small\s+(?:fix|change|edit|tweak)|trivial|minor\s+(?:fix|change|edit))\b/i;
const QA_LEAD_REGEX =
	/^(?:what|where|when|who|why|how|which|does|do|is|are|can|could|explain|describe|list|show|find|summarize|tell\s+me)\b/i;
const EDIT_INTENT_REGEX =
	/\b(implement|build|create|add|write|refactor|fix|update|change|modify|delete|remove|migrate|wire|integrate)\b/i;

const EXPLICIT_MODEL_SELECTION_RE =
	/\buse\s+[`"']?([a-z0-9][a-z0-9._:/@+-]*)[`"']?\s+for\s+(?:the\s+)?[`"']?([a-z][a-z0-9_-]*)[`"']?(?=\s|$|[.,;])/i;
const EXPLICIT_MODEL_SELECTION_REVERSE_RE =
	/\bfor\s+(?:the\s+)?[`"']?([a-z][a-z0-9_-]*)[`"']?,?\s+(?:please\s+)?use\s+[`"']?([a-z0-9][a-z0-9._:/@+-]*)[`"']?(?=\s|$|[.,;])/i;
const MODEL_SELECTION_NEGATION_RE =
	/\b(?:not|never|cannot)\b|\b[a-z]+n['\u2019]t\b/i;
const MODEL_SELECTION_SENTENCE_BOUNDARY_RE = /[.!?;\n](?=\s|$)/g;

function isNegatedModelSelectionInstruction(text: string, matchIndex: number, matchText: string): boolean {
	const useOffset = /\buse\b/i.exec(matchText)?.index ?? 0;
	const beforeUse = text.slice(0, matchIndex + useOffset);
	let sentenceStart = -1;
	MODEL_SELECTION_SENTENCE_BOUNDARY_RE.lastIndex = 0;
	let boundary: RegExpExecArray | null;
	while ((boundary = MODEL_SELECTION_SENTENCE_BOUNDARY_RE.exec(beforeUse)) !== null) {
		sentenceStart = boundary.index;
	}
	const clausePrefix = beforeUse.slice(sentenceStart + 1);
	const negationRe = new RegExp(MODEL_SELECTION_NEGATION_RE.source, "gi");
	let lastNegationEnd = -1;
	let negation: RegExpExecArray | null;
	while ((negation = negationRe.exec(clausePrefix)) !== null) {
		lastNegationEnd = negation.index + negation[0].length;
	}
	if (lastNegationEnd < 0) return false;
	const afterNegation = clausePrefix.slice(lastNegationEnd);
	// An earlier complete directive after the negation means the negation was
	// scoped to that earlier clause, not this affirmative one.
	if (EXPLICIT_MODEL_SELECTION_RE.test(afterNegation) || EXPLICIT_MODEL_SELECTION_REVERSE_RE.test(afterNegation)) {
		return false;
	}
	return true;
}

interface ExplicitModelSelectionMatch {
	alias: string;
	rawRole: string;
}

function findAffirmativeModelSelectionMatches(text: string): ExplicitModelSelectionMatch[] {
	const scan = (source: string, reverse: boolean): ExplicitModelSelectionMatch[] => {
		const matches: ExplicitModelSelectionMatch[] = [];
		const re = new RegExp(source, "gi");
		let match: RegExpExecArray | null;
		while ((match = re.exec(text)) !== null) {
			const alias = (reverse ? match[2] : match[1] ?? "").trim();
			const rawRole = (reverse ? match[1] : match[2] ?? "").trim();
			if (!alias || !rawRole) continue;
			if (isNegatedModelSelectionInstruction(text, match.index, match[0])) continue;
			matches.push({ alias, rawRole });
		}
		return matches;
	};
	// Preserve the forward-pattern preference so a reverse match overlapping a
	// forward directive cannot reinterpret the same "use <model>" token.
	const forward = scan(EXPLICIT_MODEL_SELECTION_RE.source, false);
	return forward.length > 0 ? forward : scan(EXPLICIT_MODEL_SELECTION_REVERSE_RE.source, true);
}
export interface ConfiguredModelSource {
	provider?: string;
	id?: string;
	model?: string;
}

function normalizeModelAlias(value: string): string {
	return value.trim().toLowerCase().replace(/[^a-z0-9]+/g, "");
}

function configuredModelCandidates(
	config: DelegationConfig,
	sources: readonly ConfiguredModelSource[] = [],
): ConfiguredModelCandidate[] {
	const seen = new Set<string>();
	const out: ConfiguredModelCandidate[] = [];
	const add = (provider: unknown, model: unknown): void => {
		if (typeof model !== "string" || !model.trim()) return;
		const normalizedProvider = typeof provider === "string" && provider.trim() ? provider.trim() : undefined;
		const normalizedModel = model.trim();
		const key = `${normalizedProvider ?? ""}\0${normalizedModel}`;
		if (seen.has(key)) return;
		seen.add(key);
		out.push({
			...(normalizedProvider ? { provider: normalizedProvider } : {}),
			model: normalizedModel,
		});
	};
	for (const spec of Object.values(config.roles)) {
		add(spec.provider, spec.model);
	}
	for (const source of sources) {
		add(source.provider, source.model ?? source.id);
	}
	return out;
}

export function resolveExplicitModelSelection(
	prompt: string,
	config: DelegationConfig,
	sources: readonly ConfiguredModelSource[] = [],
): ExplicitModelSelection | undefined {
	const text = String(prompt ?? "");
	const firstAffirmative = findAffirmativeModelSelectionMatches(text)[0];
	const alias = firstAffirmative?.alias ?? "";
	const rawRole = firstAffirmative?.rawRole ?? "";
	if (!alias || !rawRole) return undefined;
	const resolvedRole = lookupRoleSpec(config.roles, rawRole);
	const role = resolvedRole?.canonicalName ?? normalizeRoleName(rawRole);
	const candidates = configuredModelCandidates(config, sources);
	const normalizedAlias = normalizeModelAlias(alias);
	const aliasesFor = (candidate: ConfiguredModelCandidate): string[] => {
		const aliases = new Set<string>([normalizeModelAlias(candidate.model)]);
		const slash = candidate.model.lastIndexOf("/");
		if (slash >= 0 && slash < candidate.model.length - 1) {
			aliases.add(normalizeModelAlias(candidate.model.slice(slash + 1)));
		}
		if (candidate.provider !== undefined) {
			aliases.add(normalizeModelAlias(`${candidate.provider}/${candidate.model}`));
		}
		return [...aliases];
	};
	const exact = candidates.filter((candidate) => aliasesFor(candidate).includes(normalizedAlias));
	const matches =
		exact.length > 0
			? exact
			: candidates.filter((candidate) => {
					if (normalizedAlias.length < 2) return false;
					return aliasesFor(candidate).some((candidateAlias) => candidateAlias.startsWith(normalizedAlias));
				});
	if (matches.length === 0) {
		return { alias, role, status: "unresolved", candidateModels: [] };
	}
	if (matches.length > 1) {
		return { alias, role, status: "ambiguous", candidateModels: matches };
	}
	const match = matches[0]!;
	return {
		alias,
		role,
		status: "resolved",
		...(match.provider ? { provider: match.provider } : {}),
		model: match.model,
		candidateModels: matches,
	};
}

export function configuredModelsFromRegistry(registry: unknown): ConfiguredModelSource[] {
	if (!registry || typeof registry !== "object") return [];
	const record = registry as { getAll?: unknown; getAvailable?: unknown };
	for (const methodName of ["getAll", "getAvailable"] as const) {
		const method = record[methodName];
		if (typeof method !== "function") continue;
		try {
			// Pi's ModelRegistry methods read `this.runtime`; call them on the
			// registry receiver instead of detaching the function.
			const entries = (method as () => unknown).call(registry);
			if (!Array.isArray(entries)) continue;
			const out: ConfiguredModelSource[] = [];
			for (const entry of entries) {
				if (!entry || typeof entry !== "object") continue;
				const model = entry as { provider?: unknown; id?: unknown; model?: unknown };
				if (typeof model.provider !== "string") continue;
				if (typeof model.model === "string" && model.model.trim()) {
					out.push({ provider: model.provider, model: model.model });
				} else if (typeof model.id === "string" && model.id.trim()) {
					out.push({ provider: model.provider, id: model.id });
				}
			}
			if (out.length > 0) return out;
		} catch {
			// Ignore an inaccessible registry; role configuration still applies.
		}
	}
	return [];
}

function escapeRegExp(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function classifyTurn(
	prompt: string,
	config: DelegationConfig,
	configuredModels: readonly ConfiguredModelSource[] = [],
): TurnClassification {
	const trimmed = String(prompt ?? "").trimStart();
	const prefix = config.directPrefix || "!direct";
	const directRegex = new RegExp(`^${escapeRegExp(prefix)}(?=\\s|$)`, "i");
	const directMatch = directRegex.exec(trimmed);
	const directBypass = Boolean(directMatch);
	const body = directMatch ? trimmed.slice(directMatch[0].length).trim() : trimmed.trim();

	let turnMode: TurnMode = "implement";
	let shapeMatched = false;
	if (SECURITY_REGEX.test(body)) {
		turnMode = "security";
		shapeMatched = true;
	} else if (REVIEW_REGEX.test(body) || (/\baudit\b/i.test(body) && !EDIT_INTENT_REGEX.test(body))) {
		turnMode = "review";
		shapeMatched = true;
	} else if (DEBUG_REGEX.test(body)) {
		turnMode = "debug";
		shapeMatched = true;
	} else if (QUICK_FIX_REGEX.test(body)) {
		turnMode = "quick-fix";
		shapeMatched = true;
	} else if (QA_LEAD_REGEX.test(body) && !EDIT_INTENT_REGEX.test(body)) {
		turnMode = "qa";
		shapeMatched = true;
	} else if (body.endsWith("?") && !EDIT_INTENT_REGEX.test(body)) {
		turnMode = "qa";
		shapeMatched = true;
	}

	const userModelSelection = resolveExplicitModelSelection(body, config, configuredModels);
	let promptHasModelMention =
		userModelSelection !== undefined && userModelSelection.status !== "unresolved";
	if (!promptHasModelMention) {
		for (const pattern of config.modelMentionPatterns) {
			try {
				if (new RegExp(pattern, "i").test(body)) {
					promptHasModelMention = true;
					break;
				}
			} catch {
				// Ignore malformed regex already reported at config load
			}
		}
	}

	const discoveryBudget = config.discoveryBudgets[turnMode] ?? DEFAULT_DELEGATION_CONFIG.discoveryBudgets[turnMode];
	return {
		turnMode,
		discoveryBudget,
		directBypass,
		promptHasModelMention,
		...(userModelSelection ? { userModelSelection } : {}),
		shapeMatched,
	};
}

// --- State lifecycle -------------------------------------------------------

export function createDelegationState(): DelegationState {
	return {
		turnMode: "implement",
		discoveryBudget: DEFAULT_DELEGATION_CONFIG.discoveryBudgets.implement,
		discoveryCount: 0,
		discoveryReclassifyRefillUsed: false,
		directBypass: false,
		promptHasModelMention: false,
		userModelSelection: undefined,
		editedFilesThisTurn: new Set<string>(),
		editedLinesThisTurn: 0,
		softWarnedRules: new Set<SoftFirstRule>(),
		steerCounts: new Map<string, number>(),
		countedSteerToolCallIds: new Set<string>(),
		escalationUnlocked: false,
		settleBlocksThisTurn: 0,
		mutatedFilesThisTurn: false,
		viewedFiles: new Set<string>(),
		testsRequired: false,
		testsVerified: false,
		verifiedCommandsSinceLastEdit: [],
		skippedTestWarnings: [],
		dirtyTestCwds: new Map<string, number>(),
		reviewRequired: false,
		reviewVerified: false,
		securitySensitiveDirty: false,
		dirtyReviewFiles: new Set<string>(),
		dirtyReviewMatchCandidates: new Map<string, string[]>(),
		dirtyReviewLines: 0,
		parentEditedReviewDirty: false,
		hasCompletedReview: false,
		postReviewDirtyFiles: new Set<string>(),
		reviewFindingsBlocking: false,
		lastReviewFindingsSummary: undefined,
		lastCodeEditAt: 0,
		lastReviewEditAt: 0,
		lastReviewInspectionAt: 0,
		lastMainReview: null,
		reviewChangeKey: "",
		reviewFindings: [],
		runLineage: new Map<string, string>(),
		runTurnModes: new Map<string, TurnMode>(),
		runRoles: new Map<string, string>(),
		liveReviewRuns: new Map<string, string>(),
		pendingReviewDispatches: new Map<string, string>(),
	};
}

export function resetTurnCounters(state: DelegationState): void {
	state.discoveryCount = 0;
	state.discoveryReclassifyRefillUsed = false;
	state.editedFilesThisTurn.clear();
	state.editedLinesThisTurn = 0;
	state.softWarnedRules.clear();
	state.steerCounts.clear();
	state.countedSteerToolCallIds.clear();
	state.escalationUnlocked = false;
	state.mutatedFilesThisTurn = false;
}

export function resetTurnState(state: DelegationState, classification: TurnClassification): void {
	state.turnMode = classification.turnMode;
	state.discoveryBudget = classification.discoveryBudget;
	state.directBypass = classification.directBypass;
	state.promptHasModelMention = classification.promptHasModelMention;
	state.userModelSelection = classification.userModelSelection;
	resetTurnCounters(state);
	state.settleBlocksThisTurn = 0;
}

export interface TurnReclassification {
	/** True when the turn actually adopted the new classification. */
	changed: boolean;
	/** True when the discovery budget was refilled (count reset to the new
	 *  mode's budget). Implies `changed`. */
	refilled: boolean;
}

/**
 * Spec R3 mid-turn reclassification: when the task shape changes mid-turn, the
 * turn adopts the new mode and — at most once per turn, and only when
 * `discoveryReclassifyRefill` is on — the discovery count resets to the new
 * mode's budget. A second reclassification in the same turn never refills, and
 * with the toggle off the classification stays fixed for the whole turn.
 * Exceeding the (final) budget is still handled by `evaluateDiscovery`.
 */
export function reclassifyTurn(
	state: DelegationState,
	config: DelegationConfig,
	classification: TurnClassification,
): TurnReclassification {
	if (classification.turnMode === state.turnMode) return { changed: false, refilled: false };
	if (config.discoveryReclassifyRefill !== true) return { changed: false, refilled: false };
	if (state.discoveryReclassifyRefillUsed) return { changed: false, refilled: false };
	state.turnMode = classification.turnMode;
	state.discoveryBudget = classification.discoveryBudget;
	state.discoveryCount = 0;
	state.discoveryReclassifyRefillUsed = true;
	return { changed: true, refilled: true };
}

// --- Edit sizing & discovery/write guardrails ------------------------------

export function normalizeFilePath(filePath: string, cwd?: string): string {
	const trimmed = String(filePath ?? "").trim();
	if (!trimmed) return "";
	const base = typeof cwd === "string" ? cwd.trim() : "";
	return base ? path.resolve(base, trimmed) : path.normalize(trimmed);
}

export function countChangedLines(oldText: string, newText: string): number {
	const oldLines = oldText === "" ? [] : oldText.split(/\r?\n/);
	const newLines = newText === "" ? [] : newText.split(/\r?\n/);

	let start = 0;
	while (start < oldLines.length && start < newLines.length && oldLines[start] === newLines[start]) {
		start += 1;
	}

	let oldEnd = oldLines.length;
	let newEnd = newLines.length;
	while (oldEnd > start && newEnd > start && oldLines[oldEnd - 1] === newLines[newEnd - 1]) {
		oldEnd -= 1;
		newEnd -= 1;
	}

	return Math.max(oldEnd - start, newEnd - start);
}

export function extractEditInfo(
	toolName: string,
	input: unknown,
	cwd?: string,
): { path: string; changedLines: number; isWrite: boolean; exists?: boolean } {
	const rec = isRecord(input) ? input : {};
	const rawPath = typeof rec.path === "string" ? rec.path : typeof rec.file_path === "string" ? rec.file_path : "";
	const filePath = normalizeFilePath(rawPath, cwd);

	if (toolName === "write") {
		const content = typeof rec.content === "string" ? rec.content : "";
		let existingContent = "";
		const fileExists = Boolean(filePath && existsSync(filePath));
		if (fileExists) {
			try {
				existingContent = readFileSync(filePath, "utf8");
			} catch {
				existingContent = "";
			}
		}
		return {
			path: filePath,
			changedLines: countChangedLines(existingContent, content),
			isWrite: true,
			exists: fileExists,
		};
	}

	if (Array.isArray(rec.edits)) {
		let total = 0;
		for (const item of rec.edits) {
			if (!isRecord(item)) continue;
			const oldT =
				typeof item.oldText === "string"
					? item.oldText
					: typeof item.old_str === "string"
						? item.old_str
						: "";
			const newT =
				typeof item.newText === "string"
					? item.newText
					: typeof item.new_str === "string"
						? item.new_str
						: "";
			total += countChangedLines(oldT, newT);
		}
		return { path: filePath, changedLines: total, isWrite: false };
	}

	const oldText =
		typeof rec.oldText === "string" ? rec.oldText : typeof rec.old_str === "string" ? rec.old_str : "";
	const newText =
		typeof rec.newText === "string" ? rec.newText : typeof rec.new_str === "string" ? rec.new_str : "";
	return { path: filePath, changedLines: countChangedLines(oldText, newText), isWrite: false };
}

/**
 * Spec R1 soft-first accounting: in `enforce` mode with `softFirstOffense` on,
 * the first violation of `rule` in the current turn is allowed once with a
 * steering warning (the verbatim deny reason) instead of a hard deny. Returns
 * true exactly once per rule per turn and records the warn; outside enforce
 * mode (or with the toggle off) it never engages, so `warn`/`off`/`!direct`
 * behavior is unchanged.
 */
function softFirstWarnOnce(state: DelegationState, config: DelegationConfig, rule: SoftFirstRule): boolean {
	if (config.mode !== "enforce" || config.softFirstOffense !== true) return false;
	if (state.softWarnedRules.has(rule)) return false;
	state.softWarnedRules.add(rule);
	return true;
}

export interface DiscoveryEvaluationOptions {
	input?: unknown;
	cwd?: string;
	subagentArtifactRoot?: string | readonly string[];
}

function expandLeadingTilde(filePath: string): string {
	if (filePath === "~") return os.homedir();
	if (filePath.startsWith("~/") || filePath.startsWith("~\\")) {
		return path.join(os.homedir(), filePath.slice(2));
	}
	return filePath;
}

function anchorWithoutCollapsing(targetPath: string, cwd?: string): string {
	const expanded = expandLeadingTilde(targetPath);
	if (path.isAbsolute(expanded)) return expanded;
	const base = path.resolve(cwd ? expandLeadingTilde(cwd) : process.cwd());
	return base.endsWith(path.sep) ? `${base}${expanded}` : `${base}${path.sep}${expanded}`;
}

function resolveCanonicalPath(targetPath: string, cwd?: string): string {
	const anchored = anchorWithoutCollapsing(targetPath, cwd);
	const nativeRealpath = realpathSync.native ?? realpathSync;
	try {
		return nativeRealpath(anchored);
	} catch {
		// Resolve segment-by-segment using nativeRealpath so any existing prefix
		// (including symlink directories) is canonicalized BEFORE applying '..'.
		const { root } = path.parse(anchored);
		const segments = anchored.slice(root.length).split(/[\\/]+/).filter(Boolean);
		let current = root;
		try {
			current = nativeRealpath(root);
		} catch {
			// keep root as-is
		}
		for (let i = 0; i < segments.length; i += 1) {
			const seg = segments[i]!;
			if (seg === ".") continue;
			if (seg === "..") {
				current = path.dirname(current);
				continue;
			}
			const candidate = path.join(current, seg);
			try {
				current = nativeRealpath(candidate);
			} catch {
				return path.resolve(candidate, ...segments.slice(i + 1));
			}
		}
		return current;
	}
}

export function isSubagentArtifactRead(
	toolName: string,
	input: unknown,
	cwd: string | undefined,
	subagentArtifactRoot: string | readonly string[] | undefined,
): boolean {
	if (toolName !== "read" || !subagentArtifactRoot) return false;
	const roots = (Array.isArray(subagentArtifactRoot) ? subagentArtifactRoot : [subagentArtifactRoot])
		.map((r) => r.trim())
		.filter((r) => r.length > 0);
	if (roots.length === 0) return false;
	const rec = isRecord(input) ? input : {};
	const rawPath = typeof rec.path === "string" ? rec.path : typeof rec.file_path === "string" ? rec.file_path : "";
	const trimmed = rawPath.trim();
	if (!trimmed) return false;

	const canonicalTarget = resolveCanonicalPath(trimmed, cwd);
	for (const root of roots) {
		const canonicalRoot = resolveCanonicalPath(root);
		const rel = path.relative(canonicalRoot, canonicalTarget);
		if (rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)) {
			return true;
		}
	}
	return false;
}

export function evaluateDiscovery(
	state: DelegationState,
	config: DelegationConfig,
	toolName: string,
	options?: DiscoveryEvaluationOptions,
): { allowed: boolean; count: number; budget: number; reason?: string; warning?: string } {
	if (!config.discoveryTools.includes(toolName)) {
		return { allowed: true, count: state.discoveryCount, budget: state.discoveryBudget };
	}
	if (isSubagentArtifactRead(toolName, options?.input, options?.cwd, options?.subagentArtifactRoot)) {
		return { allowed: true, count: state.discoveryCount, budget: state.discoveryBudget };
	}
	if (state.discoveryCount >= state.discoveryBudget) {
		const reason = `Discovery budget exceeded (${state.discoveryCount}/${state.discoveryBudget} calls in "${state.turnMode}" mode). Delegate codebase exploration to subagent({ role: "explore", task: "..." }).`;
		if (softFirstWarnOnce(state, config, "discovery")) {
			return { allowed: true, count: state.discoveryCount, budget: state.discoveryBudget, warning: reason };
		}
		return {
			allowed: false,
			count: state.discoveryCount,
			budget: state.discoveryBudget,
			reason,
		};
	}
	state.discoveryCount += 1;
	return { allowed: true, count: state.discoveryCount, budget: state.discoveryBudget };
}

function resolveSymlinkTargetPath(filePath: string, cwd?: string): string | null {
	const trimmed = String(filePath ?? "").trim();
	if (!trimmed) return null;
	let current = resolveCanonicalPath(trimmed, cwd);
	const visited = new Set<string>();
	for (let hop = 0; hop < 16; hop += 1) {
		try {
			return realpathSync(current);
		} catch {
			let stat;
			try {
				stat = lstatSync(current);
			} catch (err) {
				const code = (err as NodeJS.ErrnoException | null)?.code;
				if (code === "ENOENT" || code === "ENOTDIR") {
					return current;
				}
				return null;
			}
			if (!stat.isSymbolicLink()) {
				return current;
			}
			if (visited.has(current)) {
				return null;
			}
			visited.add(current);
			let linkTarget: string;
			try {
				linkTarget = readlinkSync(current);
			} catch {
				return null;
			}
			current = resolveCanonicalPath(linkTarget, path.dirname(current));
		}
	}
	return null;
}

export function isDocOnlyFile(
	filePath: string,
	config: DelegationConfig = DEFAULT_DELEGATION_CONFIG,
	cwd?: string,
): boolean {
	const resolved = resolveSymlinkTargetPath(filePath, cwd);
	if (!resolved) return false;
	const ext = path.extname(resolved).toLowerCase();
	return config.exemptExtensions.includes(ext);
}

export function evaluateParentWrite(
	state: DelegationState,
	config: DelegationConfig,
	toolName: string,
	input: unknown,
	cwd?: string,
): { allowed: boolean; path: string; changedLines: number; reason?: string; warning?: string } {
	const info = extractEditInfo(toolName, input, cwd);

	if (state.escalationUnlocked) {
		if (info.path) state.editedFilesThisTurn.add(info.path);
		state.editedLinesThisTurn += info.changedLines;
		return { allowed: true, path: info.path, changedLines: info.changedLines };
	}

	if (!info.path) {
		return {
			allowed: false,
			path: "",
			changedLines: info.changedLines,
			reason: `Parent ${toolName === "write" ? "write" : "edit"} requires a target file path.`,
		};
	}

	if (isDocOnlyFile(info.path, config, cwd)) {
		return { allowed: true, path: info.path, changedLines: info.changedLines };
	}

	const requiresReadBeforeWrite = toolName !== "write" || info.exists === true;
	if (requiresReadBeforeWrite && !state.viewedFiles.has(info.path)) {
		const reason =
			toolName === "write"
				? `Parent cannot overwrite unread file "${info.path}". Read it first or delegate to subagent({ role: "coder", task: "..." }).`
				: `Parent cannot edit unread file "${info.path}". Read it first or delegate to subagent({ role: "coder", task: "..." }).`;
		if (softFirstWarnOnce(state, config, "edit-unread")) {
			state.editedFilesThisTurn.add(info.path);
			state.editedLinesThisTurn += info.changedLines;
			return { allowed: true, path: info.path, changedLines: info.changedLines, warning: reason };
		}
		return {
			allowed: false,
			path: info.path,
			changedLines: info.changedLines,
			reason,
		};
	}

	if (info.changedLines > config.maxEditLines) {
		const reason = `Parent edit to "${info.path}" changes ${info.changedLines} lines (cap: ${config.maxEditLines}). Delegate larger edits to subagent({ role: "coder", task: "..." }).`;
		if (softFirstWarnOnce(state, config, "edit-lines")) {
			state.editedFilesThisTurn.add(info.path);
			state.editedLinesThisTurn += info.changedLines;
			return { allowed: true, path: info.path, changedLines: info.changedLines, warning: reason };
		}
		return {
			allowed: false,
			path: info.path,
			changedLines: info.changedLines,
			reason,
		};
	}

	// Spec R2 (ticket 08): `maxEditLines` also bounds the per-turn TOTAL across
	// the edited files, checked together with the distinct-file count below and
	// layered under the same R1 warn-once rule ("edit-lines"): the first
	// line-cap offense of the turn warns + steers, the second hard-denies.
	const turnTotalLines = state.editedLinesThisTurn + info.changedLines;
	if (turnTotalLines > config.maxEditLines) {
		const reason = `Parent edit to "${info.path}" adds ${info.changedLines} changed line(s); this turn's total would be ${turnTotalLines} (cap: ${config.maxEditLines} total across up to ${config.maxEditedFilesPerTurn} files per turn). Delegate larger edits to subagent({ role: "coder", task: "..." }).`;
		if (softFirstWarnOnce(state, config, "edit-lines")) {
			state.editedFilesThisTurn.add(info.path);
			state.editedLinesThisTurn = turnTotalLines;
			return { allowed: true, path: info.path, changedLines: info.changedLines, warning: reason };
		}
		return {
			allowed: false,
			path: info.path,
			changedLines: info.changedLines,
			reason,
		};
	}

	if (!state.editedFilesThisTurn.has(info.path) && state.editedFilesThisTurn.size >= config.maxEditedFilesPerTurn) {
		const reason = `Parent can edit at most ${config.maxEditedFilesPerTurn} file(s) per turn (already touched: ${[...state.editedFilesThisTurn].join(", ")}). Delegate multi-file edits to subagent({ role: "coder", task: "..." }).`;
		if (softFirstWarnOnce(state, config, "edit-files")) {
			state.editedFilesThisTurn.add(info.path);
			state.editedLinesThisTurn += info.changedLines;
			return { allowed: true, path: info.path, changedLines: info.changedLines, warning: reason };
		}
		return {
			allowed: false,
			path: info.path,
			changedLines: info.changedLines,
			reason,
		};
	}

	// Reserve path immediately on allow so parallel tool calls in the same turn are caught.
	state.editedFilesThisTurn.add(info.path);
	state.editedLinesThisTurn += info.changedLines;
	return { allowed: true, path: info.path, changedLines: info.changedLines };
}

// --- Shell tokenization & allowlists ---------------------------------------

interface ShellPipelineParse {
	ok: boolean;
	stages: string[][];
}

function parseReadOnlyPipeline(command: string): ShellPipelineParse {
	if (!command || /[\r\n]/.test(command)) return { ok: false, stages: [] };

	const stages: string[][] = [];
	let currentTokens: string[] = [];
	let current = "";
	let hasToken = false;
	let inSingle = false;
	let inDouble = false;

	const flushToken = () => {
		if (hasToken) {
			currentTokens.push(current);
			current = "";
			hasToken = false;
		}
	};

	const flushStage = (): boolean => {
		flushToken();
		if (currentTokens.length === 0) return false;
		stages.push(currentTokens);
		currentTokens = [];
		return true;
	};

	for (let i = 0; i < command.length; i += 1) {
		const ch = command[i]!;
		const next = command[i + 1];
		const code = ch.charCodeAt(0);
		if ((code < 0x20 && ch !== "\t") || code === 0x7f) {
			return { ok: false, stages: [] };
		}

		if (inSingle) {
			if (ch === "'") {
				inSingle = false;
			} else {
				current += ch;
			}
			continue;
		}

		if (inDouble) {
			if (ch === "`" || ch === "$") return { ok: false, stages: [] };
			if (ch === "\\") {
				if (next === undefined) return { ok: false, stages: [] };
				const nextCode = next.charCodeAt(0);
				if ((nextCode < 0x20 && next !== "\t") || nextCode === 0x7f) {
					return { ok: false, stages: [] };
				}
				if (next === '"' || next === "\\" || next === "$" || next === "`") {
					current += next;
				} else {
					current += ch + next;
				}
				i += 1;
				continue;
			}
			if (ch === '"') {
				inDouble = false;
			} else {
				current += ch;
			}
			continue;
		}

		// Unquoted
		if (
			ch === "`" ||
			ch === ";" ||
			ch === "&" ||
			ch === ">" ||
			ch === "<" ||
			ch === "(" ||
			ch === ")" ||
			ch === "$" ||
			ch === "{" ||
			ch === "}" ||
			ch === "*" ||
			ch === "?" ||
			ch === "["
		) {
			return { ok: false, stages: [] };
		}
		if (ch === "~" && !hasToken) {
			return { ok: false, stages: [] };
		}
		if (ch === "|") {
			if (next === "|") return { ok: false, stages: [] };
			if (!flushStage()) return { ok: false, stages: [] };
			continue;
		}
		if (ch === "\\") {
			if (next === undefined) return { ok: false, stages: [] };
			const nextCode = next.charCodeAt(0);
			if ((nextCode < 0x20 && next !== "\t") || nextCode === 0x7f) {
				return { ok: false, stages: [] };
			}
			current += next;
			hasToken = true;
			i += 1;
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
		if (ch === " " || ch === "\t") {
			flushToken();
			continue;
		}
		if (/\s/.test(ch)) {
			return { ok: false, stages: [] };
		}
		current += ch;
		hasToken = true;
	}

	if (inSingle || inDouble) return { ok: false, stages: [] };
	if (!flushStage()) return { ok: false, stages: [] };
	return { ok: true, stages };
}

const BRANCH_SHORT_CHARS = new Set(["a", "r", "v", "l", "i"]);
const BRANCH_BOOL_LONG_FLAGS = new Set([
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
const BRANCH_OPTIONAL_VALUE_LONG_FLAGS = new Set([
	"--contains",
	"--no-contains",
	"--merged",
	"--no-merged",
]);
const BRANCH_EQ_ONLY_OPTIONAL_LONG_FLAGS = new Set([
	"--abbrev",
	"--color",
	"--column",
]);
const BRANCH_REQUIRED_VALUE_LONG_FLAGS = new Set(["--points-at", "--sort", "--format"]);
const WORKTREE_LIST_BOOL_LONG_FLAGS = new Set(["--porcelain", "--verbose"]);
const WORKTREE_LIST_SHORT_CHARS = new Set(["v", "z"]);
const TAG_BOOL_LONG_FLAGS = new Set([
	"--list",
	"--ignore-case",
	"--no-column",
	"--no-color",
	"--omit-empty",
]);
const TAG_OPTIONAL_VALUE_LONG_FLAGS = new Set([
	"--contains",
	"--no-contains",
	"--merged",
	"--no-merged",
]);
const TAG_EQ_ONLY_OPTIONAL_LONG_FLAGS = new Set(["--color", "--column"]);
const TAG_REQUIRED_VALUE_LONG_FLAGS = new Set(["--points-at", "--sort", "--format"]);
const GIT_INSPECTION_OUTPUT_PREFIXES = new Set(["diff", "log", "show"]);
const ALLOWED_GIT_READ_SUBCOMMANDS = new Set([
	"status",
	"diff",
	"log",
	"show",
	"rev-parse",
	"merge-base",
	"describe",
]);
const FETCH_BOOL_LONG_FLAGS = new Set([
	"--all",
	"--dry-run",
	"--quiet",
	"--verbose",
	"--tags",
	"--no-tags",
	"--multiple",
	"--no-recurse-submodules",
	"--no-auto-maintenance",
	"--no-auto-gc",
	"--no-write-fetch-head",
	"--ipv4",
	"--ipv6",
	"--progress",
	"--no-progress",
]);
const FETCH_VALUE_LONG_FLAGS = new Set([
	"--depth",
	"--shallow-since",
	"--shallow-exclude",
	"--deepen",
]);
const FETCH_SHORT_CHARS = new Set(["q", "v", "t", "n", "a", "m", "4", "6"]);
const ALLOWED_GH_READ_SUBCOMMANDS: Readonly<Record<string, ReadonlySet<string>>> = {
	auth: new Set(["status"]),
	pr: new Set(["view", "list", "checks", "diff", "status"]),
	run: new Set(["list", "view"]),
	issue: new Set(["list", "view"]),
	release: new Set(["list", "view"]),
};
const ALLOWED_PIPE_SINKS = new Set(["head", "tail", "wc", "cat", "sort", "uniq", "cut", "tr"]);

const SAFE_SORT_SHORT_FLAGS = new Set([
	"r",
	"n",
	"g",
	"h",
	"V",
	"f",
	"i",
	"u",
	"b",
	"d",
	"M",
	"c",
	"C",
	"z",
]);
const SAFE_SORT_LONG_FLAGS = new Set([
	"--reverse",
	"--numeric-sort",
	"--general-numeric-sort",
	"--human-numeric-sort",
	"--version-sort",
	"--ignore-case",
	"--unique",
	"--ignore-leading-blanks",
	"--dictionary-order",
	"--month-sort",
	"--check",
	"--zero-terminated",
]);
const SAFE_UNIQ_SHORT_FLAGS = new Set(["c", "d", "D", "i", "u", "z"]);
const SAFE_UNIQ_LONG_FLAGS = new Set([
	"--count",
	"--repeated",
	"--all-repeated",
	"--ignore-case",
	"--unique",
	"--zero-terminated",
]);

function isSafeDateArgs(args: string[]): boolean {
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
				if (ch === "I") {
					break;
				}
				if (ch === "u" || ch === "R") {
					continue;
				}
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

const SAFE_GIT_GREP_BOOL_LONG_FLAGS = new Set([
	"--line-number",
	"--no-line-number",
	"--ignore-case",
	"--extended-regexp",
	"--fixed-strings",
	"--basic-regexp",
	"--perl-regexp",
	"--files-with-matches",
	"--name-only",
	"--files-without-match",
	"--count",
	"--invert-match",
	"--word-regexp",
	"--full-name",
	"--no-full-name",
	"--cached",
	"--untracked",
	"--no-index",
	"--quiet",
	"--heading",
	"--no-heading",
	"--break",
	"--show-function",
	"--function-context",
	"--only-matching",
	"--null",
	"--text",
	"--no-text",
	"--and",
	"--or",
	"--not",
	"--all-match",
	"--column",
	"--no-column",
	"--recurse-submodules",
	"--no-recurse-submodules",
	"--color",
	"--no-color",
	"--recursive",
	"--no-recursive",
	"--exclude-standard",
	"--no-exclude-standard",
	"--no-textconv",
]);

const SAFE_GIT_GREP_VALUE_LONG_FLAGS = new Set([
	"--regexp",
	"--file",
	"--max-depth",
	"--threads",
	"--max-count",
	"--context",
	"--after-context",
	"--before-context",
]);

const SAFE_GIT_GREP_BOOL_SHORT_FLAGS = new Set([
	"n", "i", "E", "F", "G", "P", "l", "L", "c", "v", "w", "h", "H", "q", "p", "W", "o", "z", "a", "I", "r",
	"0", "1", "2", "3", "4", "5", "6", "7", "8", "9",
]);

const SAFE_GIT_GREP_VALUE_SHORT_FLAGS = new Set(["e", "f", "A", "B", "C", "m"]);

function isSafeGitGrepArgs(args: string[]): boolean {
	let expectValue = false;
	for (const arg of args) {
		if (expectValue) {
			expectValue = false;
			continue;
		}
		if (arg === "--") break;
		if (!arg.startsWith("-") || arg === "-") continue;
		if (arg.startsWith("--")) {
			const eqIdx = arg.indexOf("=");
			if (eqIdx >= 0) {
				const name = arg.slice(0, eqIdx);
				if (SAFE_GIT_GREP_VALUE_LONG_FLAGS.has(name) || name === "--color") continue;
				return false;
			}
			if (SAFE_GIT_GREP_BOOL_LONG_FLAGS.has(arg)) continue;
			if (SAFE_GIT_GREP_VALUE_LONG_FLAGS.has(arg)) {
				expectValue = true;
				continue;
			}
			return false;
		}
		for (let k = 1; k < arg.length; k += 1) {
			const ch = arg[k]!;
			if (SAFE_GIT_GREP_BOOL_SHORT_FLAGS.has(ch)) continue;
			if (SAFE_GIT_GREP_VALUE_SHORT_FLAGS.has(ch)) {
				if (k === arg.length - 1) expectValue = true;
				break;
			}
			return false;
		}
	}
	return true;
}

function isSafeSortArgs(args: string[]): boolean {
	for (let i = 0; i < args.length; i += 1) {
		const arg = args[i]!;
		if (!arg.startsWith("-") || arg === "-" || arg === "--") return false;
		if (arg.startsWith("--")) {
			if (SAFE_SORT_LONG_FLAGS.has(arg)) continue;
			if (arg.startsWith("--key=") || arg.startsWith("--field-separator=")) continue;
			if (arg === "--key" || arg === "--field-separator") {
				if (i + 1 >= args.length) return false;
				i += 1;
				continue;
			}
			return false;
		}
		const flags = arg.slice(1);
		let ok = true;
		for (let j = 0; j < flags.length; j += 1) {
			const ch = flags[j]!;
			if (ch === "k" || ch === "t") {
				if (j + 1 >= flags.length) {
					if (i + 1 >= args.length) return false;
					i += 1;
				}
				break;
			}
			if (SAFE_SORT_SHORT_FLAGS.has(ch)) continue;
			ok = false;
			break;
		}
		if (!ok) return false;
	}
	return true;
}

function isSafeUniqArgs(args: string[]): boolean {
	for (let i = 0; i < args.length; i += 1) {
		const arg = args[i]!;
		if (!arg.startsWith("-") || arg === "-" || arg === "--") return false;
		if (arg.startsWith("--")) {
			if (SAFE_UNIQ_LONG_FLAGS.has(arg)) continue;
			if (
				arg.startsWith("--skip-fields=") ||
				arg.startsWith("--skip-chars=") ||
				arg.startsWith("--check-chars=")
			) {
				continue;
			}
			if (arg === "--skip-fields" || arg === "--skip-chars" || arg === "--check-chars") {
				if (i + 1 >= args.length) return false;
				i += 1;
				continue;
			}
			return false;
		}
		const flags = arg.slice(1);
		let ok = true;
		for (let j = 0; j < flags.length; j += 1) {
			const ch = flags[j]!;
			if (ch === "f" || ch === "s" || ch === "w") {
				if (j + 1 >= flags.length) {
					if (i + 1 >= args.length) return false;
					i += 1;
				}
				break;
			}
			if (SAFE_UNIQ_SHORT_FLAGS.has(ch)) continue;
			ok = false;
			break;
		}
		if (!ok) return false;
	}
	return true;
}

function isSafePipeStage(stage: string[]): boolean {
	const sink = stage[0];
	if (!sink || !ALLOWED_PIPE_SINKS.has(sink)) return false;
	if (sink === "sort") return isSafeSortArgs(stage.slice(1));
	if (sink === "uniq") return isSafeUniqArgs(stage.slice(1));
	return true;
}

function isSafeGitBranchArgs(args: string[]): boolean {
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

			if (BRANCH_REQUIRED_VALUE_LONG_FLAGS.has(flagName)) {
				if (!hasEq) {
					if (i + 1 >= args.length) return false;
					i += 1;
				}
				continue;
			}
			if (BRANCH_OPTIONAL_VALUE_LONG_FLAGS.has(flagName)) {
				if (!hasEq && i + 1 < args.length && !args[i + 1]!.startsWith("-")) {
					i += 1;
				}
				continue;
			}
			if (BRANCH_EQ_ONLY_OPTIONAL_LONG_FLAGS.has(flagName)) {
				// Accepts bare `--flag` or `--flag=value`; never consumes a following positional token.
				continue;
			}
			if (BRANCH_BOOL_LONG_FLAGS.has(flagName)) {
				if (hasEq) return false;
				continue;
			}
			return false;
		}
		if (arg.startsWith("-")) {
			if (arg.length === 1) return false;
			for (const ch of arg.slice(1)) {
				if (!BRANCH_SHORT_CHARS.has(ch)) return false;
				if (ch === "l") hasListFlag = true;
			}
			continue;
		}
		// Positional argument: allowed only as pattern after --list / -l
		if (!hasListFlag) return false;
	}
	return true;
}

function isSafeGitWorktreeArgs(args: string[]): boolean {
	if (args.length === 0 || args[0] !== "list") return false;
	for (let i = 1; i < args.length; i += 1) {
		const arg = args[i]!;
		if (arg === "--") return false;
		if (arg.startsWith("--")) {
			if (arg.includes("=")) return false;
			if (!WORKTREE_LIST_BOOL_LONG_FLAGS.has(arg)) return false;
			continue;
		}
		if (arg.startsWith("-")) {
			if (arg.length === 1) return false;
			for (const ch of arg.slice(1)) {
				if (!WORKTREE_LIST_SHORT_CHARS.has(ch)) return false;
			}
			continue;
		}
		// Reject positional arguments
		return false;
	}
	return true;
}

function isSafeGitTagArgs(args: string[]): boolean {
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

			if (TAG_REQUIRED_VALUE_LONG_FLAGS.has(flagName)) {
				if (!hasEq) {
					if (i + 1 >= args.length) return false;
					i += 1;
				}
				continue;
			}
			if (TAG_OPTIONAL_VALUE_LONG_FLAGS.has(flagName)) {
				if (!hasEq && i + 1 < args.length) {
					i += 1;
				}
				continue;
			}
			if (TAG_EQ_ONLY_OPTIONAL_LONG_FLAGS.has(flagName)) {
				continue;
			}
			if (TAG_BOOL_LONG_FLAGS.has(flagName)) {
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
				if (ch === "i") {
					continue;
				}
				if (ch === "n") {
					const rest = arg.slice(j + 1);
					if (rest.length > 0 && !/^\d+$/.test(rest)) return false;
					break;
				}
				return false;
			}
			continue;
		}
		// Positional argument: allowed only as pattern after --list / -l
		if (!hasListFlag) return false;
	}
	return true;
}

function isSafeGitInspectionArgs(sub: string, args: string[]): boolean {
	if (!GIT_INSPECTION_OUTPUT_PREFIXES.has(sub)) return true;
	for (const arg of args) {
		if (arg === "--") break;
		if (arg === "--output" || arg.startsWith("--output=") || arg === "--ext-diff" || arg.startsWith("--ext-diff=")) {
			return false;
		}
	}
	return true;
}

function isSafeGitFetchArgs(args: string[]): boolean {
	let endOfOptions = false;
	for (let i = 0; i < args.length; i += 1) {
		const arg = args[i]!;
		if (!endOfOptions && arg === "--") {
			endOfOptions = true;
			continue;
		}
		if (!endOfOptions && arg.startsWith("--")) {
			const eqIdx = arg.indexOf("=");
			const flagName = eqIdx === -1 ? arg : arg.slice(0, eqIdx);
			const hasEq = eqIdx !== -1;

			if (FETCH_BOOL_LONG_FLAGS.has(flagName)) {
				if (hasEq) return false;
				continue;
			}
			if (FETCH_VALUE_LONG_FLAGS.has(flagName)) {
				if (hasEq) {
					const val = arg.slice(eqIdx + 1);
					if (!val || val.includes(":")) return false;
				} else {
					if (i + 1 >= args.length) return false;
					const val = args[i + 1]!;
					if (!val || val.startsWith("-") || val.includes(":")) return false;
					i += 1;
				}
				continue;
			}
			return false;
		}
		if (!endOfOptions && arg.startsWith("-")) {
			if (arg.length === 1) return false;
			for (const ch of arg.slice(1)) {
				if (!FETCH_SHORT_CHARS.has(ch)) return false;
			}
			continue;
		}
		if (arg.includes(":") || arg.startsWith("+")) return false;
	}
	return true;
}

function isSafeGhReadArgs(group: string, sub: string, args: string[]): boolean {
	if (group === "auth" && sub === "status") {
		for (let i = 0; i < args.length; i += 1) {
			const arg = args[i]!;
			if (arg === "--") break;
			if (arg.startsWith("--")) {
				const eqIdx = arg.indexOf("=");
				const flagName = eqIdx === -1 ? arg : arg.slice(0, eqIdx);
				if (flagName === "--show-token" || (flagName.length >= 3 && "--show-token".startsWith(flagName))) {
					return false;
				}
				if ((flagName === "--hostname" || flagName === "--json" || flagName === "--jq") && eqIdx === -1) {
					i += 1;
				}
				continue;
			}
			if (arg.startsWith("-") && arg.length > 1) {
				for (let j = 1; j < arg.length; j += 1) {
					const ch = arg[j]!;
					if (ch === "t") return false;
					if (ch === "h" || ch === "q") {
						if (j + 1 >= arg.length) {
							i += 1;
						}
						break;
					}
				}
			}
		}
	}
	return true;
}

function skipGitPrefix(tokens: string[]): number {
	let idx = 1;
	while (idx < tokens.length) {
		const tok = tokens[idx]!;
		if (tok === "-c" || (tok.startsWith("-c") && tok.length > 2)) {
			return -1;
		}
		if (tok === "--no-pager") {
			idx += 1;
			continue;
		}
		if (tok === "-C") {
			if (idx + 1 >= tokens.length) return -1;
			idx += 2;
			continue;
		}
		if (tok.startsWith("-C") && tok.length > 2) {
			idx += 1;
			continue;
		}
		break;
	}
	return idx;
}

export function isReadOnlyBashAllowed(command: string): boolean {
	const parsed = parseReadOnlyPipeline(String(command ?? "").trim());
	if (!parsed.ok || parsed.stages.length === 0) return false;

	const first = parsed.stages[0]!;
	const cmd = first[0]!;

	if (cmd === "ls" || cmd === "wc" || cmd === "stat") {
		// Allowed read-only inspection commands
	} else if (cmd === "date") {
		if (!isSafeDateArgs(first.slice(1))) return false;
	} else if (cmd === "git") {
		const subIdx = skipGitPrefix(first);
		if (subIdx < 0 || subIdx >= first.length) return false;
		const sub = first[subIdx]!;
		const subArgs = first.slice(subIdx + 1);
		if (sub === "branch") {
			if (!isSafeGitBranchArgs(subArgs)) return false;
		} else if (sub === "worktree") {
			if (!isSafeGitWorktreeArgs(subArgs)) return false;
		} else if (sub === "tag") {
			if (!isSafeGitTagArgs(subArgs)) return false;
		} else if (sub === "fetch") {
			if (!isSafeGitFetchArgs(subArgs)) return false;
		} else if (sub === "grep") {
			if (!isSafeGitGrepArgs(subArgs)) return false;
		} else if (!ALLOWED_GIT_READ_SUBCOMMANDS.has(sub)) {
			return false;
		} else if (!isSafeGitInspectionArgs(sub, subArgs)) {
			return false;
		}
	} else if (cmd === "gh") {
		if (first.length < 3) return false;
		const group = first[1]!;
		const sub = first[2]!;
		const allowedSubs = ALLOWED_GH_READ_SUBCOMMANDS[group];
		if (!allowedSubs || !allowedSubs.has(sub)) return false;
		if (!isSafeGhReadArgs(group, sub, first.slice(3))) return false;
	} else {
		return false;
	}

	for (let i = 1; i < parsed.stages.length; i += 1) {
		if (!isSafePipeStage(parsed.stages[i]!)) return false;
	}

	return true;
}

const FIND_MUTATING_FLAGS = new Set([
	"-delete",
	"-exec",
	"-execdir",
	"-ok",
	"-okdir",
	"-fprint",
	"-fprintf",
	"-fls",
]);

interface ShellCommandAnalysis {
	firstStageTokens: string[];
	stages: string[][];
	disallowedConstructs: string[];
	hasEmptyPipeStage: boolean;
	unclosedQuote: boolean;
}

function addUnique(list: string[], item: string): void {
	if (!list.includes(item)) list.push(item);
}

function analyzeShellCommand(command: string): ShellCommandAnalysis {
	const stages: string[][] = [];
	let firstStageTokens: string[] | null = null;
	let currentTokens: string[] = [];
	let current = "";
	let hasToken = false;
	let inSingle = false;
	let inDouble = false;
	const disallowedConstructs: string[] = [];
	let hasEmptyPipeStage = false;
	let sawChainOrBoundary = false;

	const flushToken = () => {
		if (hasToken) {
			currentTokens.push(current);
			current = "";
			hasToken = false;
		}
	};

	const captureFirstStageIfNeeded = () => {
		if (firstStageTokens === null) {
			flushToken();
			firstStageTokens = [...currentTokens];
		}
	};

	const flushPipeStage = () => {
		flushToken();
		if (firstStageTokens === null) {
			firstStageTokens = [...currentTokens];
		}
		if (!sawChainOrBoundary) {
			if (currentTokens.length === 0) {
				hasEmptyPipeStage = true;
			} else {
				stages.push(currentTokens);
			}
			currentTokens = [];
		}
	};

	for (let i = 0; i < command.length; i += 1) {
		const ch = command[i]!;
		const next = command[i + 1];

		if (ch === "\r" || ch === "\n") {
			captureFirstStageIfNeeded();
			sawChainOrBoundary = true;
			addUnique(disallowedConstructs, "newline");
			if (ch === "\r" && next === "\n") i += 1;
			continue;
		}

		if (inSingle) {
			if (ch === "'") {
				inSingle = false;
			} else {
				current += ch;
			}
			continue;
		}

		if (inDouble) {
			if (ch === "`") {
				captureFirstStageIfNeeded();
				addUnique(disallowedConstructs, "backtick (`...`)");
				continue;
			}
			if (ch === "$" && next === "(") {
				captureFirstStageIfNeeded();
				addUnique(disallowedConstructs, "command substitution ($(...))");
				i += 1;
				continue;
			}
			if (ch === "\\") {
				if (next === undefined) break;
				if (next === '"' || next === "\\" || next === "$" || next === "`") {
					current += next;
				} else {
					current += ch + next;
				}
				i += 1;
				continue;
			}
			if (ch === '"') {
				inDouble = false;
			} else {
				current += ch;
			}
			continue;
		}

		// Unquoted
		if (ch === "`") {
			captureFirstStageIfNeeded();
			sawChainOrBoundary = true;
			addUnique(disallowedConstructs, "backtick (`...`)");
			continue;
		}
		if (ch === "$" && next === "(") {
			captureFirstStageIfNeeded();
			sawChainOrBoundary = true;
			addUnique(disallowedConstructs, "command substitution ($(...))");
			i += 1;
			continue;
		}
		if (ch === "&") {
			captureFirstStageIfNeeded();
			sawChainOrBoundary = true;
			if (next === "&") {
				addUnique(disallowedConstructs, "&&");
				i += 1;
			} else {
				addUnique(disallowedConstructs, "&");
			}
			continue;
		}
		if (ch === ";") {
			captureFirstStageIfNeeded();
			sawChainOrBoundary = true;
			addUnique(disallowedConstructs, ";");
			continue;
		}
		if (ch === ">") {
			if (!sawChainOrBoundary && hasToken && /^[0-9]+$/.test(current)) {
				const fd = current;
				current = "";
				hasToken = false;
				captureFirstStageIfNeeded();
				addUnique(disallowedConstructs, `redirect (${fd}>)`);
			} else {
				captureFirstStageIfNeeded();
				addUnique(disallowedConstructs, "redirect (>)");
			}
			sawChainOrBoundary = true;
			continue;
		}
		if (ch === "<") {
			captureFirstStageIfNeeded();
			sawChainOrBoundary = true;
			if (next === "(") {
				addUnique(disallowedConstructs, "process substitution (<(...))");
				i += 1;
			} else {
				addUnique(disallowedConstructs, "redirect (<)");
			}
			continue;
		}
		if (ch === "(" || ch === ")") {
			captureFirstStageIfNeeded();
			sawChainOrBoundary = true;
			addUnique(disallowedConstructs, "subshell (...)");
			continue;
		}
		if (ch === "|") {
			if (next === "|") {
				captureFirstStageIfNeeded();
				sawChainOrBoundary = true;
				addUnique(disallowedConstructs, "||");
				i += 1;
				continue;
			}
			flushPipeStage();
			continue;
		}
		if (ch === "\\") {
			if (next === undefined) break;
			if (next === "\r" || next === "\n") {
				captureFirstStageIfNeeded();
				sawChainOrBoundary = true;
				addUnique(disallowedConstructs, "newline");
				i += 1;
				continue;
			}
			if (!sawChainOrBoundary) {
				current += next;
				hasToken = true;
			}
			i += 1;
			continue;
		}
		if (ch === "'") {
			inSingle = true;
			if (!sawChainOrBoundary) hasToken = true;
			continue;
		}
		if (ch === '"') {
			inDouble = true;
			if (!sawChainOrBoundary) hasToken = true;
			continue;
		}
		if (/\s/.test(ch)) {
			if (!sawChainOrBoundary) flushToken();
			continue;
		}
		if (!sawChainOrBoundary) {
			current += ch;
			hasToken = true;
		}
	}

	if (!sawChainOrBoundary) {
		flushPipeStage();
	} else {
		captureFirstStageIfNeeded();
	}

	return {
		firstStageTokens: firstStageTokens ?? [],
		stages,
		disallowedConstructs,
		hasEmptyPipeStage,
		unclosedQuote: inSingle || inDouble,
	};
}

type LeadingCommandClass =
	| { kind: "allowed-direct" }
	| { kind: "git-ls-files" }
	| { kind: "read-only-search"; toolHint: string }
	| { kind: "other" };

function classifyReadOnlyCommandPrefix(tokens: string[]): LeadingCommandClass {
	if (tokens.length === 0) return { kind: "other" };
	const cmd = tokens[0]!;

	if (cmd === "ls" || cmd === "wc" || cmd === "stat") {
		return { kind: "allowed-direct" };
	}

	if (cmd === "date") {
		return isSafeDateArgs(tokens.slice(1)) ? { kind: "allowed-direct" } : { kind: "other" };
	}

	if (cmd === "git") {
		const subIdx = skipGitPrefix(tokens);
		if (subIdx < 0 || subIdx >= tokens.length) return { kind: "other" };
		const sub = tokens[subIdx]!;
		const subArgs = tokens.slice(subIdx + 1);
		if (sub === "ls-files") return { kind: "git-ls-files" };
		if (sub === "branch") return isSafeGitBranchArgs(subArgs) ? { kind: "allowed-direct" } : { kind: "other" };
		if (sub === "worktree") return isSafeGitWorktreeArgs(subArgs) ? { kind: "allowed-direct" } : { kind: "other" };
		if (sub === "tag") return isSafeGitTagArgs(subArgs) ? { kind: "allowed-direct" } : { kind: "other" };
		if (sub === "fetch") return isSafeGitFetchArgs(subArgs) ? { kind: "allowed-direct" } : { kind: "other" };
		if (sub === "grep") return isSafeGitGrepArgs(subArgs) ? { kind: "allowed-direct" } : { kind: "other" };
		if (ALLOWED_GIT_READ_SUBCOMMANDS.has(sub)) {
			return isSafeGitInspectionArgs(sub, subArgs) ? { kind: "allowed-direct" } : { kind: "other" };
		}
		return { kind: "other" };
	}

	if (cmd === "gh") {
		if (tokens.length < 3) return { kind: "other" };
		const group = tokens[1]!;
		const sub = tokens[2]!;
		const allowedSubs = ALLOWED_GH_READ_SUBCOMMANDS[group];
		if (!allowedSubs || !allowedSubs.has(sub)) return { kind: "other" };
		return isSafeGhReadArgs(group, sub, tokens.slice(3)) ? { kind: "allowed-direct" } : { kind: "other" };
	}

	if (cmd === "grep" || cmd === "rg" || cmd === "ag" || cmd === "ack") {
		return { kind: "read-only-search", toolHint: "grep" };
	}
	if (cmd === "find") {
		if (tokens.slice(1).some((arg) => FIND_MUTATING_FLAGS.has(arg))) return { kind: "other" };
		return { kind: "read-only-search", toolHint: "find/ls" };
	}
	if (cmd === "fd" || cmd === "tree") {
		return { kind: "read-only-search", toolHint: "find/ls" };
	}
	if (cmd === "cat" || cmd === "head" || cmd === "tail" || cmd === "less" || cmd === "more" || cmd === "nl") {
		return { kind: "read-only-search", toolHint: "read" };
	}

	return { kind: "other" };
}

const DEFAULT_BASH_CODER_REASON = "Delegate shell/test/build execution to subagent({ role: 'coder', task: '...' })";

type ReadOnlyBashBlockReason =
	| { kind: "empty" }
	| { kind: "disallowed-constructs"; constructs: string[] }
	| { kind: "unclosed-quote" }
	| { kind: "empty-pipe-stage" }
	| { kind: "bad-pipe-sink"; formattedSinks: string; isGitLsFiles: boolean }
	| { kind: "git-ls-files" }
	| { kind: "read-only-search"; commandName: string; toolHint: string }
	| { kind: "other" };

function classifyReadOnlyBashBlock(command: string): ReadOnlyBashBlockReason {
	const trimmed = String(command ?? "").trim();
	if (!trimmed) return { kind: "empty" };

	const analysis = analyzeShellCommand(trimmed);
	const prefix = classifyReadOnlyCommandPrefix(analysis.firstStageTokens);

	if (prefix.kind === "allowed-direct" || prefix.kind === "git-ls-files") {
		if (analysis.disallowedConstructs.length > 0) {
			return { kind: "disallowed-constructs", constructs: analysis.disallowedConstructs };
		}
		if (analysis.unclosedQuote) {
			return { kind: "unclosed-quote" };
		}
		if (analysis.hasEmptyPipeStage) {
			return { kind: "empty-pipe-stage" };
		}

		const badSinks = analysis.stages
			.slice(1)
			.filter((stage) => !isSafePipeStage(stage))
			.map((stage) => stage[0] ?? "");
		if (badSinks.length > 0) {
			return {
				kind: "bad-pipe-sink",
				formattedSinks: badSinks.map((s) => `| ${s}`).join(", "),
				isGitLsFiles: prefix.kind === "git-ls-files",
			};
		}

		if (prefix.kind === "git-ls-files") {
			return { kind: "git-ls-files" };
		}

		return { kind: "other" };
	}

	if (prefix.kind === "read-only-search") {
		const hasOutputRedirect = analysis.disallowedConstructs.some(
			(c) => c === "redirect (>)" || (c.startsWith("redirect (") && c !== "redirect (2>)"),
		);
		if (hasOutputRedirect) {
			return { kind: "other" };
		}
		return {
			kind: "read-only-search",
			commandName: analysis.firstStageTokens[0] ?? "",
			toolHint: prefix.toolHint,
		};
	}

	return { kind: "other" };
}

export function explainReadOnlyBashBlock(command: string): string {
	const reason = classifyReadOnlyBashBlock(command);
	switch (reason.kind) {
		case "disallowed-constructs":
			return `Direct bash only allows single simple read-only commands without shell chaining, subshells, redirects, or newlines (found: ${reason.constructs.join(", ")}). Split into separate simple calls or delegate read-only discovery to subagent({ role: 'explore', task: '...' }).`;
		case "unclosed-quote":
			return "Direct bash command has an unclosed quote. Fix quoting for a single simple command or delegate read-only discovery to subagent({ role: 'explore', task: '...' }).";
		case "empty-pipe-stage":
			return "Direct bash command has an empty pipe stage. Run a single simple command or delegate read-only discovery to subagent({ role: 'explore', task: '...' }).";
		case "bad-pipe-sink":
			if (reason.isGitLsFiles) {
				return `Unsupported pipe sink (${reason.formattedSinks}) in direct bash (only | head, | tail, | wc, | cat, | sort, | uniq, | cut, | tr are allowed; \`git ls-files\` is also outside the direct bash allowlist). Filter in JS/codemode, use \`find\`/\`grep\`/\`ls\`, or delegate read-only discovery to subagent({ role: 'explore', task: '...' }).`;
			}
			return `Unsupported pipe sink (${reason.formattedSinks}) in direct bash (only | head, | tail, | wc, | cat, | sort, | uniq, | cut, | tr are allowed). Run without the pipe and filter in JS/codemode, split calls, or delegate read-only discovery to subagent({ role: 'explore', task: '...' }).`;
		case "git-ls-files":
			return "Direct bash does not allow `git ls-files`. Use `find`/`ls` directly or delegate read-only discovery to subagent({ role: 'explore', task: '...' }).";
		case "read-only-search":
			return `Direct bash does not allow \`${reason.commandName}\` for read-only search/inspection. Use \`read\`/\`grep\`/\`find\`/\`ls\` directly (prefer \`${reason.toolHint}\`) or delegate read-only discovery to subagent({ role: 'explore', task: '...' }).`;
		case "empty":
		case "other":
			return DEFAULT_BASH_CODER_REASON;
	}
}

export const READ_ONLY_WORKER_TOOLS: readonly string[] = ["read", "grep", "find", "ls", "bash"];
export const READ_ONLY_WORKER_TOOL_SET: ReadonlySet<string> = new Set(READ_ONLY_WORKER_TOOLS);
export const READ_ONLY_WORKER_BASH_ROLES: ReadonlySet<string> = new Set(["explore", "research", "oracle"]);
export const READ_ONLY_WORKER_TOOL_ROLES: ReadonlySet<string> = new Set([
	"explore",
	"research",
	"oracle",
	"reviewer",
	"security-reviewer",
]);

export function isReadOnlyWorkerBashRole(role: string | undefined): boolean {
	if (typeof role !== "string") return false;
	const normalized = role.trim().toLowerCase();
	return normalized.length > 0 && READ_ONLY_WORKER_BASH_ROLES.has(normalized);
}

export function isReadOnlyWorkerToolRole(role: string | undefined): boolean {
	if (typeof role !== "string") return false;
	const normalized = role.trim().toLowerCase();
	return normalized.length > 0 && READ_ONLY_WORKER_TOOL_ROLES.has(normalized);
}

export function isReadOnlyWorkerToolAllowed(toolName: string): boolean {
	const normalized = typeof toolName === "string" ? toolName.trim().toLowerCase() : "";
	return (
		READ_ONLY_WORKER_TOOL_SET.has(normalized) ||
		normalized === "powershell" ||
		normalized === "codemode" ||
		normalized === "orchestrator_worklog"
	);
}

export function explainWorkerReadOnlyToolBlock(toolName: string, role?: string): string {
	const normalizedRole = typeof role === "string" ? role.trim().toLowerCase() : "";
	const roleLabel = isReadOnlyWorkerToolRole(normalizedRole) ? normalizedRole : "explore";
	const normalizedTool = typeof toolName === "string" ? toolName.trim().toLowerCase() : "unknown";
	return `Blocked in ${roleLabel} worker: tool \`${normalizedTool}\` is not in the read-only allowlist (${READ_ONLY_WORKER_TOOLS.join(", ")}) for read-only workers. Use \`read\`/\`grep\`/\`find\`/\`ls\` or read-only \`bash\` instead, and report findings to the parent.`;
}

export function explainWorkerReadOnlyBashBlock(command: string, role?: string): string {
	const normalizedRole = typeof role === "string" ? role.trim().toLowerCase() : "";
	const roleLabel = isReadOnlyWorkerBashRole(normalizedRole) ? normalizedRole : "explore";
	const workerGuidance =
		`Read-only \`${roleLabel}\` (\`explore\`/\`research\`/\`oracle\`) workers are restricted to simple read-only bash commands (like \`ls\`, \`stat\`, \`wc\`, and read-only \`git\`/\`gh\` subcommands without chaining, subshells, or redirects). Use \`read\`/\`grep\`/\`find\`/\`ls\` instead, or report what cannot be run.`;

	const reason = classifyReadOnlyBashBlock(command);
	switch (reason.kind) {
		case "disallowed-constructs":
			return `Blocked in ${roleLabel} worker: shell chaining, subshells, redirects, or newlines are not allowed (found: ${reason.constructs.join(", ")}). ${workerGuidance}`;
		case "unclosed-quote":
			return `Blocked in ${roleLabel} worker: unclosed quote in command. ${workerGuidance}`;
		case "empty-pipe-stage":
			return `Blocked in ${roleLabel} worker: empty pipe stage in command. ${workerGuidance}`;
		case "bad-pipe-sink":
			return `Blocked in ${roleLabel} worker: unsupported pipe sink (${reason.formattedSinks}); only | head, | tail, | wc, | cat, | sort, | uniq, | cut, | tr are allowed. ${workerGuidance}`;
		case "git-ls-files":
			return `Blocked in ${roleLabel} worker: \`git ls-files\` is not in the read-only bash allowlist. ${workerGuidance}`;
		case "read-only-search":
			return `Blocked in ${roleLabel} worker: \`${reason.commandName}\` is not allowed in bash; prefer \`${reason.toolHint}\`. ${workerGuidance}`;
		case "empty":
		case "other":
			return workerGuidance;
	}
}

const REVIEW_INSPECTION_GIT_SUBCOMMANDS = new Set(["diff", "show", "status", "log"]);

function stripLeadingRtkToken(command: string): string {
	const raw = String(command ?? "");
	let i = 0;
	while (i < raw.length && /\s/.test(raw[i]!)) i += 1;
	const start = i;
	let token = "";
	let inSingle = false;
	let inDouble = false;
	for (; i < raw.length; i += 1) {
		const ch = raw[i]!;
		if (inSingle) {
			if (ch === "'") inSingle = false;
			else token += ch;
			continue;
		}
		if (inDouble) {
			if (ch === '"') {
				inDouble = false;
			} else if (ch === "\\" && i + 1 < raw.length) {
				token += raw[i + 1]!;
				i += 1;
			} else {
				token += ch;
			}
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
		if (ch === "\\" && i + 1 < raw.length) {
			token += raw[i + 1]!;
			i += 1;
			continue;
		}
		if (/\s/.test(ch)) break;
		token += ch;
	}
	if (start >= raw.length || inSingle || inDouble) return raw;
	if (path.posix.basename(token.replace(/\\/g, "/")) !== "rtk") return raw;
	return raw.slice(i).trim();
}

export function isReviewInspectionBashCommand(command: string): boolean {
	const normalizedCommand = stripLeadingRtkToken(command);
	if (!isReadOnlyBashAllowed(normalizedCommand)) return false;
	const parsed = parseReadOnlyPipeline(normalizedCommand.trim());
	if (!parsed.ok || parsed.stages.length === 0) return false;
	const first = parsed.stages[0]!;
	if (first[0] === "git") {
		const subIdx = skipGitPrefix(first);
		if (subIdx < 0 || subIdx >= first.length) return false;
		return REVIEW_INSPECTION_GIT_SUBCOMMANDS.has(first[subIdx]!);
	}
	if (first[0] === "gh" && first[1] === "pr" && first[2] === "diff") {
		return true;
	}
	return false;
}

function isSimpleCdTokens(seg: string[]): boolean {
	return seg.length === 2 && seg[0] === "cd" && seg[1]!.length > 0 && !seg[1]!.startsWith("-");
}

export function extractLeadingCdTarget(
	command: string,
	baseCwd?: string,
): { targetDir: string; rest: string } | null {
	const text = String(command ?? "").trim();
	if (!text) return null;
	if (!/^cd(?=\s)/.test(text)) return null;

	let i = 2;
	while (i < text.length && /\s/.test(text[i]!)) i += 1;
	if (i >= text.length) return null;

	let rawTarget = "";
	const first = text[i]!;
	if (first === "'") {
		i += 1;
		const start = i;
		while (i < text.length && text[i] !== "'") i += 1;
		if (i >= text.length) return null;
		rawTarget = text.slice(start, i);
		i += 1;
	} else if (first === '"') {
		i += 1;
		while (i < text.length && text[i] !== '"') {
			const ch = text[i]!;
			const next = text[i + 1];
			if (ch === "`" || ch === "$") return null;
			if (ch === "\\") {
				if (next === undefined) return null;
				if (next === '"' || next === "\\" || next === "$" || next === "`") {
					rawTarget += next;
				} else {
					rawTarget += ch + next;
				}
				i += 2;
				continue;
			}
			rawTarget += ch;
			i += 1;
		}
		if (i >= text.length || text[i] !== '"') return null;
		i += 1;
	} else {
		while (i < text.length) {
			const ch = text[i]!;
			if (/\s/.test(ch) || ch === "&") break;
			if (
				ch === "`" ||
				ch === "$" ||
				ch === ";" ||
				ch === "|" ||
				ch === ">" ||
				ch === "<" ||
				ch === "(" ||
				ch === ")" ||
				ch === "\n" ||
				ch === "\r"
			) {
				return null;
			}
			if (ch === "\\") {
				const next = text[i + 1];
				if (next === undefined) return null;
				rawTarget += next;
				i += 2;
				continue;
			}
			rawTarget += ch;
			i += 1;
		}
	}

	if (!rawTarget || rawTarget.startsWith("-") || rawTarget.includes("\0")) return null;

	while (i < text.length && /\s/.test(text[i]!)) i += 1;
	if (text[i] !== "&" || text[i + 1] !== "&") return null;
	i += 2;
	const rest = text.slice(i).trim();
	if (!rest) return null;
	if (/^cd\b/.test(rest)) return null;

	const trimmedBase = typeof baseCwd === "string" ? baseCwd.trim() : "";
	const targetDir = trimmedBase ? path.resolve(trimmedBase, rawTarget) : rawTarget;
	return { targetDir, rest };
}

export function classifyCommitOrPrCommand(command: string): "commit" | "push" | "pr-create" | "pr-merge" | null {
	const text = String(command ?? "").trim();
	if (!text) return null;

	// Tokenize respecting quotes; allow optional leading `git add ... && ` before commit/push/pr-create.
	const segments: string[][] = [];
	let tokens: string[] = [];
	let current = "";
	let hasToken = false;
	let inSingle = false;
	let inDouble = false;

	const flushToken = () => {
		if (hasToken) {
			tokens.push(current);
			current = "";
			hasToken = false;
		}
	};

	const flushSegment = (): boolean => {
		flushToken();
		if (tokens.length === 0) return false;
		segments.push(tokens);
		tokens = [];
		return true;
	};

	for (let i = 0; i < text.length; i += 1) {
		const ch = text[i]!;
		const next = text[i + 1];

		if (inSingle) {
			if (ch === "'") inSingle = false;
			else current += ch;
			continue;
		}
		if (inDouble) {
			if (ch === "`" || (ch === "$" && next === "(")) return null;
			if (ch === "\\") {
				if (next === undefined) return null;
				current += next === '"' || next === "\\" || next === "$" || next === "`" ? next : ch + next;
				i += 1;
				continue;
			}
			if (ch === '"') inDouble = false;
			else current += ch;
			continue;
		}

		if (ch === "`" || ch === ";" || ch === "|" || ch === ">" || ch === "<" || ch === "\n" || ch === "\r") {
			return null;
		}
		if (ch === "$" && next === "(") return null;
		if (ch === "&") {
			if (next !== "&") return null;
			if (!flushSegment()) return null;
			i += 1;
			continue;
		}
		if (ch === "\\") {
			if (next === undefined) return null;
			current += next;
			hasToken = true;
			i += 1;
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
			flushToken();
			continue;
		}
		current += ch;
		hasToken = true;
	}

	if (inSingle || inDouble) return null;
	if (!flushSegment() || segments.length === 0) return null;

	// Any preceding segment before the final commit/push/pr command may only be
	// an optional leading `cd <dir>` followed by zero or more `git add ...` segments.
	const startIdx = segments.length > 1 && isSimpleCdTokens(segments[0]!) ? 1 : 0;
	for (let i = startIdx; i < segments.length - 1; i += 1) {
		const seg = segments[i]!;
		if (seg[0] !== "git") return null;
		const subIdx = skipGitPrefix(seg);
		if (subIdx < 0 || seg[subIdx] !== "add") return null;
	}

	const last = segments[segments.length - 1]!;
	if (last[0] === "git") {
		const subIdx = skipGitPrefix(last);
		if (subIdx < 0 || subIdx >= last.length) return null;
		if (last[subIdx] === "commit") return "commit";
		if (last[subIdx] === "push") return "push";
		return null;
	}
	if (last[0] === "gh" && last[1] === "pr") {
		if (last[2] === "create") return "pr-create";
		if (last[2] === "merge") return "pr-merge";
	}
	return null;
}

export function isCommitOrPrCommand(command: string): boolean {
	return classifyCommitOrPrCommand(command) !== null;
}

const COMMIT_OR_PR_WRAPPERS = new Set(["env", "command", "builtin", "exec", "nohup", "time", "sudo", "nice", "timeout", "xargs", "rtk"]);
const SHELL_KEYWORDS = new Set(["if", "then", "elif", "else", "do", "while", "until", "!"]);
const GIT_OPTS_WITH_ARG = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--super-prefix", "--config-env", "--exec-path"]);
const SHELL_DASH_C_BINS = new Set(["sh", "bash", "zsh", "dash", "ksh"]);
const ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;

function tokenizeLooseShellSegments(command: string): { segments: string[][]; subshells: string[] } {
	const segments: string[][] = [];
	const subshells: string[] = [];
	let tokens: string[] = [];
	let current = "";
	let hasToken = false;
	let inSingle = false;
	let inDouble = false;

	const flushToken = () => {
		if (hasToken) {
			tokens.push(current);
			current = "";
			hasToken = false;
		}
	};
	const flushSegment = () => {
		flushToken();
		if (tokens.length > 0) {
			segments.push(tokens);
			tokens = [];
		}
	};

	for (let i = 0; i < command.length; i += 1) {
		const ch = command[i]!;
		const next = command[i + 1];

		if (inSingle) {
			if (ch === "'") inSingle = false;
			else current += ch;
			continue;
		}
		if (inDouble) {
			if (ch === "\\" && next !== undefined) {
				current += next === '"' || next === "\\" || next === "$" || next === "`" ? next : ch + next;
				i += 1;
				continue;
			}
			if (ch === '"') {
				inDouble = false;
				continue;
			}
			if (ch === "$" && next === "(") {
				let depth = 1;
				let j = i + 2;
				while (j < command.length && depth > 0) {
					if (command[j] === "(") depth += 1;
					else if (command[j] === ")") depth -= 1;
					j += 1;
				}
				subshells.push(command.slice(i + 2, depth === 0 ? j - 1 : j));
				i = j - 1;
				continue;
			}
			if (ch === "`") {
				const end = command.indexOf("`", i + 1);
				if (end > i) {
					subshells.push(command.slice(i + 1, end));
					i = end;
					continue;
				}
			}
			current += ch;
			continue;
		}

		if (ch === "#" && (i === 0 || /[\s;|&()<>]/.test(command[i - 1]!))) {
			while (i + 1 < command.length && command[i + 1] !== "\n") i += 1;
			continue;
		}
		if (ch === "$" && next === "(") {
			let depth = 1;
			let j = i + 2;
			while (j < command.length && depth > 0) {
				if (command[j] === "(") depth += 1;
				else if (command[j] === ")") depth -= 1;
				j += 1;
			}
			subshells.push(command.slice(i + 2, depth === 0 ? j - 1 : j));
			i = j - 1;
			continue;
		}
		if (ch === "`") {
			const end = command.indexOf("`", i + 1);
			if (end > i) {
				subshells.push(command.slice(i + 1, end));
				i = end;
				continue;
			}
		}
		if (ch === ";" || ch === "|" || ch === "&" || ch === "\n" || ch === "\r" || ch === "(" || ch === ")" || ch === "{" || ch === "}") {
			flushSegment();
			if ((ch === "|" && next === "|") || (ch === "&" && next === "&")) i += 1;
			continue;
		}
		if (ch === "\\" && next !== undefined) {
			current += next;
			hasToken = true;
			i += 1;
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
			flushToken();
			continue;
		}
		current += ch;
		hasToken = true;
	}
	flushSegment();
	return { segments, subshells };
}

function classifySegmentTokens(rawTokens: string[], depth: number): "commit" | "push" | "pr-create" | "pr-merge" | null {
	let idx = 0;
	while (idx < rawTokens.length) {
		const tok = rawTokens[idx]!;
		if (ENV_ASSIGN_RE.test(tok) || SHELL_KEYWORDS.has(tok)) {
			idx += 1;
			continue;
		}
		const base = path.posix.basename(tok.replace(/\\/g, "/"));
		if (COMMIT_OR_PR_WRAPPERS.has(base)) {
			idx += 1;
			while (idx < rawTokens.length && (rawTokens[idx]!.startsWith("-") || ENV_ASSIGN_RE.test(rawTokens[idx]!))) {
				const flag = rawTokens[idx]!;
				if (base === "env" && (flag === "-S" || flag === "--split-string") && idx + 1 < rawTokens.length && depth < 4) {
					const nested = detectAnyCommitOrPrCommandInner(rawTokens[idx + 1]!, depth + 1);
					if (nested) return nested;
					idx += 2;
				} else if (
					(base === "env" && flag === "-u") ||
					(base === "nice" && flag === "-n") ||
					(base === "sudo" && (flag === "-u" || flag === "-g" || flag === "-C" || flag === "-h" || flag === "-p")) ||
					(base === "timeout" && (flag === "-k" || flag === "-s" || flag === "--kill-after" || flag === "--signal")) ||
					(base === "xargs" && (flag === "-I" || flag === "-n" || flag === "-P" || flag === "-L" || flag === "-d"))
				) {
					idx += 2;
				} else {
					idx += 1;
				}
			}
			// `timeout [opts] <duration> <cmd...>`: skip duration positional argument
			if (base === "timeout" && idx < rawTokens.length && /^\d+(?:\.\d+)?[smhd]?$/i.test(rawTokens[idx]!)) {
				idx += 1;
			}
			continue;
		}
		break;
	}
	if (idx >= rawTokens.length) return null;
	const rest = rawTokens.slice(idx);
	const bin = path.posix.basename(rest[0]!.replace(/\\/g, "/"));

	if (bin === "eval" && rest.length > 1 && depth < 4) {
		return detectAnyCommitOrPrCommandInner(rest.slice(1).join(" "), depth + 1);
	}
	if (SHELL_DASH_C_BINS.has(bin) && depth < 4) {
		for (let i = 1; i < rest.length - 1; i += 1) {
			const arg = rest[i]!;
			if (arg === "-c" || /^-[a-zA-Z]*c[a-zA-Z]*$/.test(arg)) {
				const nested = detectAnyCommitOrPrCommandInner(rest[i + 1]!, depth + 1);
				if (nested) return nested;
			}
		}
		return null;
	}
	if (bin === "git") {
		let subIdx = 1;
		while (subIdx < rest.length) {
			const arg = rest[subIdx]!;
			if (arg === "--") {
				subIdx += 1;
				break;
			}
			if (GIT_OPTS_WITH_ARG.has(arg)) {
				subIdx += 2;
				continue;
			}
			if (arg.startsWith("-")) {
				subIdx += 1;
				continue;
			}
			break;
		}
		if (subIdx < rest.length) {
			if (rest[subIdx] === "commit") return "commit";
			if (rest[subIdx] === "push") return "push";
		}
		return null;
	}
	if (bin === "gh" && rest[1] === "pr") {
		if (rest[2] === "create") return "pr-create";
		if (rest[2] === "merge") return "pr-merge";
	}
	return null;
}

function detectAnyCommitOrPrCommandInner(command: string, depth: number): "commit" | "push" | "pr-create" | "pr-merge" | null {
	const text = String(command ?? "").trim();
	if (!text) return null;
	const plain = classifyCommitOrPrCommand(text);
	if (plain !== null) return plain;
	const { segments, subshells } = tokenizeLooseShellSegments(text);
	for (const seg of segments) {
		const kind = classifySegmentTokens(seg, depth);
		if (kind !== null) return kind;
	}
	if (depth < 4) {
		for (const sub of subshells) {
			const kind = detectAnyCommitOrPrCommandInner(sub, depth + 1);
			if (kind !== null) return kind;
		}
	}
	return null;
}

/**
 * Broad commit/push/PR detector for completion-gate enforcement.
 * Catches both plain commands and chained, piped, env-prefixed, wrapped
 * (`env`, `command`, `eval`, `sh -c`), subshell, or absolute-path invocations.
 * Unlike `classifyCommitOrPrCommand`, this should NOT be used to clear dirty
 * state after a commit (chained commands may mutate files after committing).
 */
export function detectAnyCommitOrPrCommand(command: string): "commit" | "push" | "pr-create" | "pr-merge" | null {
	return detectAnyCommitOrPrCommandInner(command, 0);
}

function splitRawCommandListSegments(command: string): { segments: string[]; subshells: string[] } {
	const segments: string[] = [];
	const subshells: string[] = [];
	let current = "";
	let inSingle = false;
	let inDouble = false;

	const flush = () => {
		const trimmed = current.trim();
		if (trimmed.length > 0) segments.push(trimmed);
		current = "";
	};

	for (let i = 0; i < command.length; i += 1) {
		const ch = command[i]!;
		const next = command[i + 1];

		if (inSingle) {
			current += ch;
			if (ch === "'") inSingle = false;
			continue;
		}
		if (inDouble) {
			current += ch;
			if (ch === "\\" && next !== undefined) {
				current += next;
				i += 1;
				continue;
			}
			if (ch === '"') {
				inDouble = false;
				continue;
			}
			if (ch === "$" && next === "(") {
				let depth = 1;
				let j = i + 2;
				while (j < command.length && depth > 0) {
					if (command[j] === "(") depth += 1;
					else if (command[j] === ")") depth -= 1;
					j += 1;
				}
				subshells.push(command.slice(i + 2, depth === 0 ? j - 1 : j));
				current += command.slice(i + 1, j);
				i = j - 1;
				continue;
			}
			if (ch === "`") {
				const end = command.indexOf("`", i + 1);
				if (end > i) {
					subshells.push(command.slice(i + 1, end));
					current += command.slice(i + 1, end + 1);
					i = end;
					continue;
				}
			}
			continue;
		}

		if (ch === "#" && (i === 0 || /[\s;|&()<>]/.test(command[i - 1]!))) {
			while (i + 1 < command.length && command[i + 1] !== "\n") i += 1;
			continue;
		}
		if (ch === "\\" && next !== undefined) {
			current += ch + next;
			i += 1;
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
		if (ch === "$" && next === "(") {
			let depth = 1;
			let j = i + 2;
			while (j < command.length && depth > 0) {
				if (command[j] === "(") depth += 1;
				else if (command[j] === ")") depth -= 1;
				j += 1;
			}
			subshells.push(command.slice(i + 2, depth === 0 ? j - 1 : j));
			current += command.slice(i, j);
			i = j - 1;
			continue;
		}
		if (ch === "`") {
			const end = command.indexOf("`", i + 1);
			if (end > i) {
				subshells.push(command.slice(i + 1, end));
				current += command.slice(i, end + 1);
				i = end;
				continue;
			}
		}
		if (ch === ";" || ch === "\n" || ch === "\r" || ch === "(" || ch === ")" || ch === "{" || ch === "}") {
			flush();
			continue;
		}
		if (ch === "|" && next === "|") {
			flush();
			i += 1;
			continue;
		}
		if (ch === "&") {
			if (next === "&") {
				flush();
				i += 1;
				continue;
			}
			const prev = i > 0 ? command[i - 1] : "";
			if (prev !== ">" && prev !== "<") {
				flush();
				continue;
			}
		}
		current += ch;
	}
	flush();
	return { segments, subshells };
}

function unwrapCommandTokens(rawTokens: string[]): { tokens: string[]; envSplitArgs: string[] } {
	const envSplitArgs: string[] = [];
	let idx = 0;
	while (idx < rawTokens.length) {
		const tok = rawTokens[idx]!;
		if (ENV_ASSIGN_RE.test(tok) || SHELL_KEYWORDS.has(tok)) {
			idx += 1;
			continue;
		}
		const base = path.posix.basename(tok.replace(/\\/g, "/"));
		if (COMMIT_OR_PR_WRAPPERS.has(base)) {
			idx += 1;
			while (idx < rawTokens.length && (rawTokens[idx]!.startsWith("-") || ENV_ASSIGN_RE.test(rawTokens[idx]!))) {
				const flag = rawTokens[idx]!;
				if (base === "env" && (flag === "-S" || flag === "--split-string") && idx + 1 < rawTokens.length) {
					envSplitArgs.push(rawTokens[idx + 1]!);
					idx += 2;
				} else if (
					(base === "env" && flag === "-u") ||
					(base === "nice" && flag === "-n") ||
					(base === "sudo" && (flag === "-u" || flag === "-g" || flag === "-C" || flag === "-h" || flag === "-p")) ||
					(base === "timeout" && (flag === "-k" || flag === "-s" || flag === "--kill-after" || flag === "--signal")) ||
					(base === "xargs" && (flag === "-I" || flag === "-n" || flag === "-P" || flag === "-L" || flag === "-d"))
				) {
					idx += 2;
				} else {
					idx += 1;
				}
			}
			if (base === "timeout" && idx < rawTokens.length && /^\d+(?:\.\d+)?[smhd]?$/i.test(rawTokens[idx]!)) {
				idx += 1;
			}
			continue;
		}
		break;
	}
	return { tokens: rawTokens.slice(idx), envSplitArgs };
}

function isGitAddTokens(rawTokens: string[]): boolean {
	const { tokens } = unwrapCommandTokens(rawTokens);
	if (tokens.length === 0) return false;
	const bin = path.posix.basename(tokens[0]!.replace(/\\/g, "/"));
	if (bin !== "git") return false;
	let subIdx = 1;
	while (subIdx < tokens.length) {
		const arg = tokens[subIdx]!;
		if (arg === "--") {
			subIdx += 1;
			break;
		}
		if (GIT_OPTS_WITH_ARG.has(arg)) {
			subIdx += 2;
			continue;
		}
		if (arg.startsWith("-")) {
			subIdx += 1;
			continue;
		}
		break;
	}
	return subIdx < tokens.length && tokens[subIdx] === "add";
}

function extractShellWrapperInnerCommands(rawTokens: string[]): string[] {
	const { tokens, envSplitArgs } = unwrapCommandTokens(rawTokens);
	const inners = [...envSplitArgs];
	if (tokens.length === 0) return inners;
	const bin = path.posix.basename(tokens[0]!.replace(/\\/g, "/"));
	if (bin === "eval" && tokens.length > 1) {
		inners.push(tokens.slice(1).join(" "));
		return inners;
	}
	if (SHELL_DASH_C_BINS.has(bin)) {
		for (let i = 1; i < tokens.length - 1; i += 1) {
			const arg = tokens[i]!;
			if (arg === "-c" || /^-[a-zA-Z]*c[a-zA-Z]*$/.test(arg)) {
				inners.push(tokens[i + 1]!);
			}
		}
	}
	return inners;
}

function isChainedCommitWithNonReadOnlySegmentInner(command: string, depth: number): boolean {
	if (depth > 4) return false;
	if (detectAnyCommitOrPrCommandInner(command, depth) !== "commit") return false;
	if (classifyCommitOrPrCommand(command) === "commit") return false;

	const { segments, subshells } = splitRawCommandListSegments(command);
	for (const sub of subshells) {
		if (detectAnyCommitOrPrCommandInner(sub, depth + 1) === "commit") return true;
		if (!isReadOnlyBashAllowed(sub)) return true;
	}
	if (segments.length <= 1) {
		if (segments.length === 1) {
			const segTokens = tokenizeLooseShellSegments(segments[0]!).segments[0] ?? [];
			for (const inner of extractShellWrapperInnerCommands(segTokens)) {
				if (isChainedCommitWithNonReadOnlySegmentInner(inner, depth + 1)) return true;
			}
		}
		return false;
	}

	for (const segText of segments) {
		const segTokens = tokenizeLooseShellSegments(segText).segments[0] ?? [];
		const inners = extractShellWrapperInnerCommands(segTokens);
		if (inners.length > 0) {
			let hasCommit = false;
			for (const inner of inners) {
				if (isChainedCommitWithNonReadOnlySegmentInner(inner, depth + 1)) return true;
				if (detectAnyCommitOrPrCommandInner(inner, depth + 1) === "commit") {
					hasCommit = true;
				}
			}
			if (hasCommit) continue;
			return true;
		}
		if (classifySegmentTokens(segTokens, depth) === "commit") continue;
		if (isGitAddTokens(segTokens)) continue;
		if (
			tokenizeLooseShellSegments(segText).subshells.length === 0 &&
			isSimpleCdTokens(segTokens) &&
			!/[<>|;&`]|\$\(/.test(segText) &&
			segTokens.every((t) => !/[<>|;&`]|\$\(/.test(t))
		) {
			continue;
		}
		if (isReadOnlyBashAllowed(segText)) continue;
		return true;
	}
	return false;
}

/**
 * Returns true when a bash command combines a `git commit` operation with at least
 * one non-read-only segment (e.g., `echo x > a.ts && git add a.ts && git commit -m y`
 * or `sh -c 'sed -i ... && git commit ...'`). Plain `git commit` and
 * `git add ... && git commit ...` (or read-only preflight checks + commit) return false.
 */
export function isChainedCommitWithNonReadOnlySegment(command: string): boolean {
	return isChainedCommitWithNonReadOnlySegmentInner(String(command ?? "").trim(), 0);
}

function stripUnquotedShellComments(command: string): string {
	let out = "";
	let inSingle = false;
	let inDouble = false;

	for (let i = 0; i < command.length; i += 1) {
		const ch = command[i]!;
		const next = command[i + 1];

		if (inSingle) {
			out += ch;
			if (ch === "'") inSingle = false;
			continue;
		}

		if (inDouble) {
			out += ch;
			if (ch === "\\" && next !== undefined) {
				out += next;
				i += 1;
			} else if (ch === '"') {
				inDouble = false;
			}
			continue;
		}

		// Unquoted
		if (ch === "\\" && next !== undefined) {
			out += ch + next;
			i += 1;
			continue;
		}
		if (ch === "'") {
			inSingle = true;
			out += ch;
			continue;
		}
		if (ch === '"') {
			inDouble = true;
			out += ch;
			continue;
		}
		if (ch === "#" && (i === 0 || /[\s;|&()<>]/.test(command[i - 1]!))) {
			while (i + 1 < command.length && command[i + 1] !== "\n") {
				i += 1;
			}
			continue;
		}
		out += ch;
	}

	return out;
}

function hasDisallowedOutputRedirection(command: string): boolean {
	let inSingle = false;
	let inDouble = false;

	for (let i = 0; i < command.length; i += 1) {
		const ch = command[i]!;
		const next = command[i + 1];

		if (inSingle) {
			if (ch === "'") inSingle = false;
			continue;
		}

		if (inDouble) {
			if (ch === "\\" && next !== undefined) {
				i += 1;
			} else if (ch === '"') {
				inDouble = false;
			}
			continue;
		}

		// Unquoted
		if (ch === "\\" && next !== undefined) {
			i += 1;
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
		if (ch === ">") {
			// Allow benign fd-to-fd duplication like 2>&1 (and 1>&2), never file redirections (> or >>).
			const prev = i > 0 ? command[i - 1] : undefined;
			const beforePrev = i > 1 ? command[i - 2] : undefined;
			const isFdPrefix =
				(prev === "2" || prev === "1") &&
				(beforePrev === undefined || /[\s;|&()]/.test(beforePrev));
			if (isFdPrefix && next === "&") {
				const target = command[i + 2];
				const afterTarget = command[i + 3];
				if (
					(target === "1" || target === "2") &&
					(afterTarget === undefined || /[\s;|&()]/.test(afterTarget))
				) {
					i += 2;
					continue;
				}
			}
			return true;
		}
	}

	return false;
}

function splitVerifyChain(command: string): string[][] | null {
	if (!command || /[\r\n]/.test(command)) return null;

	const segments: string[][] = [];
	let currentStages: string[] = [];
	let current = "";
	let inSingle = false;
	let inDouble = false;

	const flushStage = (): boolean => {
		const stage = current.trim();
		current = "";
		if (!stage) return false;
		currentStages.push(stage);
		return true;
	};

	const flushSegment = (): boolean => {
		if (!flushStage()) return false;
		segments.push(currentStages);
		currentStages = [];
		return true;
	};

	for (let i = 0; i < command.length; i += 1) {
		const ch = command[i]!;
		const next = command[i + 1];

		if (inSingle) {
			current += ch;
			if (ch === "'") inSingle = false;
			continue;
		}

		if (inDouble) {
			if (ch === "`") return null;
			if (ch === "$" && next === "(") return null;
			current += ch;
			if (ch === "\\") {
				if (next === undefined) return null;
				current += next;
				i += 1;
			} else if (ch === '"') {
				inDouble = false;
			}
			continue;
		}

		// Unquoted
		if (ch === "`" || ch === ";" || ch === "<" || ch === "(" || ch === ")") {
			return null;
		}
		if (ch === "$" && next === "(") {
			return null;
		}
		if (ch === "\\") {
			if (next === undefined) return null;
			current += ch + next;
			i += 1;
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
		if (ch === ">") {
			// hasDisallowedOutputRedirection already verified that any unquoted '>' is 2>&1 or 1>&2.
			const prev = i > 0 ? command[i - 1] : undefined;
			const beforePrev = i > 1 ? command[i - 2] : undefined;
			const isFdPrefix =
				(prev === "2" || prev === "1") &&
				(beforePrev === undefined || /[\s;|&()]/.test(beforePrev));
			if (isFdPrefix && next === "&") {
				const target = command[i + 2];
				const afterTarget = command[i + 3];
				if (
					(target === "1" || target === "2") &&
					(afterTarget === undefined || /[\s;|&()]/.test(afterTarget))
				) {
					current += ">&" + target;
					i += 2;
					continue;
				}
			}
			return null;
		}
		if (ch === "|") {
			if (next === "|") return null;
			if (!flushStage()) return null;
			continue;
		}
		if (ch === "&") {
			if (next === "&") {
				if (!flushSegment()) return null;
				i += 1;
				continue;
			}
			return null;
		}
		current += ch;
	}

	if (inSingle || inDouble) return null;
	if (!flushSegment()) return null;
	return segments;
}

function stripLeadingEnvVars(stage: string): string {
	let rest = stage.trim();
	while (rest) {
		const envAssign = /^[A-Za-z_][A-Za-z0-9_]*=(?:"(?:\\.|[^"])*"|'(?:[^'])*'|[^\s]*)\s+/.exec(rest);
		if (envAssign) {
			rest = rest.slice(envAssign[0].length).trimStart();
			continue;
		}
		const envCmd = /^(?:\/usr\/bin\/|\/bin\/)?env(?:\s+(?:-u\s+\S+|--unset(?:=|\s+)\S+|-\S+|[A-Za-z_][A-Za-z0-9_]*=(?:"(?:\\.|[^"])*"|'(?:[^'])*'|[^\s]*)))*\s+(.+)$/.exec(
			rest,
		);
		if (envCmd) {
			rest = envCmd[1]!.trimStart();
			continue;
		}
		const timeoutCmd =
			/^(?:\/usr\/bin\/|\/bin\/)?timeout(?:\s+(?:--preserve-status|--foreground|-v|--verbose|(?:--kill-after|--signal)(?:=\S+|\s+\S+)|-[ks]\s+\S+))*\s+(?:\d+(?:\.\d+)?[smhd]?)\s+(.+)$/.exec(
				rest,
			);
		if (timeoutCmd) {
			rest = timeoutCmd[1]!.trimStart();
			continue;
		}
		break;
	}
	return rest;
}

function tokenizeSimpleWords(stage: string): string[] {
	const words: string[] = [];
	let current = "";
	let hasToken = false;
	let inSingle = false;
	let inDouble = false;

	for (let i = 0; i < stage.length; i += 1) {
		const ch = stage[i]!;
		const next = stage[i + 1];
		if (inSingle) {
			if (ch === "'") inSingle = false;
			else current += ch;
			hasToken = true;
			continue;
		}
		if (inDouble) {
			if (ch === "\\" && next !== undefined) {
				current += next;
				i += 1;
			} else if (ch === '"') {
				inDouble = false;
			} else {
				current += ch;
			}
			hasToken = true;
			continue;
		}
		if (ch === "\\") {
			if (next !== undefined) {
				current += next;
				i += 1;
				hasToken = true;
			}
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
			if (hasToken) {
				words.push(current);
				current = "";
				hasToken = false;
			}
			continue;
		}
		current += ch;
		hasToken = true;
	}
	if (hasToken) words.push(current);
	return words;
}

const ALLOWED_VERIFY_PIPE_SINKS = new Set([
	"head",
	"tail",
	"wc",
	"cat",
	"grep",
	"rg",
	"awk",
	"sed",
	"cut",
	"sort",
	"uniq",
	"tr",
	"jq",
	"less",
	"more",
]);

const MUTATING_VERIFY_STAGE0_EXACT_FLAGS = new Set([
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

const MUTATING_VERIFY_STAGE0_LONG_FLAGS = [
	"--fix",
	"--unsafe-fixes",
	"--write",
	"--import",
	"--require",
	"--eval",
	"--print",
];

function stripSurroundingQuotes(token: string): string {
	let s = token.trim();
	while (
		s.length >= 2 &&
		((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")))
	) {
		s = s.slice(1, -1);
	}
	return s;
}

function isAllowedVerifyPipeSink(stage: string): boolean {
	const cmd = stripLeadingEnvVars(stage);
	const words = tokenizeSimpleWords(cmd);
	if (words.length === 0) return false;
	const execName = path.posix.basename(stripSurroundingQuotes(words[0]!).replace(/\\/g, "/")).toLowerCase();
	if (!ALLOWED_VERIFY_PIPE_SINKS.has(execName)) return false;
	if (execName === "sed") {
		let hasQuiet = false;
		for (let i = 1; i < words.length; i += 1) {
			const arg = stripSurroundingQuotes(words[i]!);
			if (arg === "--") break;
			if (arg === "--in-place" || arg.startsWith("--in-place=")) return false;
			if (arg === "--quiet" || arg === "--silent") {
				hasQuiet = true;
				continue;
			}
			if (arg.startsWith("-") && !arg.startsWith("--") && arg.length > 1) {
				if (arg.includes("i")) return false;
				if (arg.includes("n")) hasQuiet = true;
			}
		}
		return hasQuiet;
	}
	return true;
}

function hasDisallowedVerifyStage0Command(stage: string): boolean {
	const cmd = stripLeadingEnvVars(stage);
	const words = tokenizeSimpleWords(cmd);
	if (words.length === 0) return true;
	const execName = path.posix.basename(stripSurroundingQuotes(words[0]!).replace(/\\/g, "/")).toLowerCase();
	if (execName === "tee") return true;
	if (execName === "bash" || execName === "sh" || execName === "zsh" || execName === "dash") {
		for (let i = 1; i < words.length; i += 1) {
			const arg = stripSurroundingQuotes(words[i]!);
			if (arg === "--") break;
			if (!arg.startsWith("-")) break;
			if (/^-[^-]*c/.test(arg)) return true;
		}
	}
	for (let i = 0; i < words.length; i += 1) {
		const wordBase = path.posix.basename(stripSurroundingQuotes(words[i]!).replace(/\\/g, "/")).toLowerCase();
		if (wordBase === "ruff") {
			for (let j = i + 1; j < words.length; j += 1) {
				const sub = stripSurroundingQuotes(words[j]!);
				if (sub === "--") break;
				if (sub.startsWith("-")) continue;
				if (sub.toLowerCase() === "format") return true;
				break;
			}
		}
	}
	for (let i = 1; i < words.length; i += 1) {
		const clean = stripSurroundingQuotes(words[i]!);
		if (clean === "-r" && execName === "pnpm") continue;
		if (MUTATING_VERIFY_STAGE0_EXACT_FLAGS.has(clean)) return true;
		for (const flag of MUTATING_VERIFY_STAGE0_LONG_FLAGS) {
			if (clean.startsWith(`${flag}=`)) return true;
		}
	}
	return false;
}

function isCdSegment(stages: string[]): boolean {
	if (stages.length !== 1) return false;
	const words = tokenizeSimpleWords(stripLeadingEnvVars(stages[0]!));
	return words.length === 2 && words[0] === "cd" && words[1]!.length > 0;
}

function matchesVerifyStage(
	primaryStage: string,
	config: DelegationConfig,
	normalizedProj: string,
): boolean {
	if (normalizedProj) {
		const normalizedStage = primaryStage.replace(/\s+/g, " ");
		if (normalizedStage === normalizedProj || normalizedStage.startsWith(`${normalizedProj} `)) {
			return true;
		}
	}

	for (const pattern of config.verifyCommandPatterns) {
		try {
			if (new RegExp(pattern, "i").test(primaryStage)) return true;
		} catch {
			// Skip invalid regex
		}
	}

	return false;
}

export function isVerifyCommand(
	command: string,
	config: DelegationConfig,
	projectVerifyCmd?: string | null,
): boolean {
	const rawTrimmed = String(command ?? "").trim();
	if (!rawTrimmed) return false;
	const trimmed = stripUnquotedShellComments(rawTrimmed).trim();
	if (!trimmed) return false;
	if (hasDisallowedOutputRedirection(trimmed)) return false;
	if (detectWeakCommand(trimmed) !== null) return false;

	for (const exclude of config.verifyExcludePatterns) {
		try {
			if (new RegExp(exclude, "i").test(trimmed)) return false;
		} catch {
			// Skip invalid regex
		}
	}

	const segments = splitVerifyChain(trimmed);
	if (!segments) return false;

	const normalizedProj = typeof projectVerifyCmd === "string" ? projectVerifyCmd.trim().replace(/\s+/g, " ") : "";
	let hasVerifySegment = false;

	for (const stages of segments) {
		if (isCdSegment(stages)) {
			continue;
		}
		const primaryStage = stripLeadingEnvVars(stages[0]!);
		const isValidVerifySegment =
			!hasDisallowedVerifyStage0Command(primaryStage) &&
			matchesVerifyStage(primaryStage, config, normalizedProj) &&
			stages.slice(1).every((sink) => isAllowedVerifyPipeSink(sink));
		if (isValidVerifySegment) {
			hasVerifySegment = true;
		}
	}

	return hasVerifySegment;
}

// --- Role->model routing ---------------------------------------------------

export interface SubagentPatch {
	target: Record<string, unknown>;
	role: string;
	provider?: string;
	model?: string;
	thinking?: string;
	tools?: string[];
	capabilities?: string[];
	fallbackWarning?: string;
}

export interface SubagentCallEvaluation {
	allowed: boolean;
	reason?: string;
	kind?:
		| "missing-role"
		| "unknown-role"
		| "disabled-role"
		| "explicit-override"
		| "fork-handoff"
		| "read-only-tools"
		| "read-only-capabilities"
		| "oracle-code-review";
	patches: SubagentPatch[];
	fallbackWarnings: string[];
	warnings: string[];
}

const READ_ONLY_DISALLOWED_CAPABILITIES = new Set<string>(ALL_CAPABILITIES);

function hasNonEmptyString(value: unknown): value is string {
	return typeof value === "string" && value.trim().length > 0;
}

function isForkHandoff(value: unknown): boolean {
	return (typeof value === "string" && value.trim().toLowerCase() === "fork") || value === true;
}

export const REVIEW_ROLES: ReadonlySet<string> = new Set(["reviewer", "security-reviewer"]);

export function isExplicitExternalReviewTask(task: string): boolean {
	if (typeof task !== "string" || !task.trim()) return false;
	return (
		/\/pull\/\d+/i.test(task) ||
		/\bgh\s+pr\b/i.test(task) ||
		/\bpr\s*#\d+\b/i.test(task) ||
		/\bpull\s+request\b/i.test(task) ||
		/\bgit\s+diff\b/i.test(task) ||
		/\bcommit\s+[`'"]?[0-9a-f]{7,40}[`'"]?\b/i.test(task) ||
		/(?:^|\s)[`'"]?[a-z0-9._~^-]+(?:\/[a-z0-9._~^-]+)*\.\.\.?[a-z0-9._~^-]+(?:\/[a-z0-9._~^-]+)*[`'"]?(?=$|\s|[,;:.)])/i.test(
			task,
		)
	);
}

const ORACLE_LEGITIMATE_KEYWORDS_RE =
	/\b(stall(?:ed|ing)?|architectur(?:e|al)|design|trade-?offs?|root[- ]cause|debug(?:ging)?|investigat(?:e|ing|ion)|diagnos(?:e|ing|tic)|fail(?:ed|ing|ure|s)?|why|risks?)\b/i;
const ORACLE_CODE_REVIEW_ONLY_RE =
	/\b(review(?:ing)?\s+(?:of\s+)?(?:the\s+|this\s+|these\s+|my\s+)?(?:diff|commit|changes?|pr|pull\s+request)|(?:final|code|pr|diff)\s+review)\b/i;

export function isCodeReviewOnlyOracleTask(task: string): boolean {
	if (typeof task !== "string" || !task.trim()) return false;
	if (ORACLE_LEGITIMATE_KEYWORDS_RE.test(task)) return false;
	return ORACLE_CODE_REVIEW_ONLY_RE.test(task);
}

export interface ReviewDuplicationEvaluation {
	allowed: boolean;
	kind?: "duplicate-review-batch" | "review-in-flight" | "review-already-verified" | "no-dirty-review-files";
	reason?: string;
	requestedReviewRoles: string[];
}

const pendingReviewCwdsByState = new WeakMap<DelegationState, Map<string, Set<string>>>();
const pendingReviewChangeKeysByState = new WeakMap<DelegationState, Map<string, Map<string, string>>>();
const liveReviewCwdsByState = new WeakMap<DelegationState, Map<string, string>>();
const liveReviewChangeKeysByState = new WeakMap<DelegationState, Map<string, string>>();
const settledReviewRunsByState = new WeakMap<DelegationState, Set<string>>();

export function recordPendingReviewDispatch(
	state: DelegationState,
	toolCallId: string,
	role: string,
	cwdKeys?: readonly string[],
	changeKeys?: ReadonlyMap<string, string>,
): void {
	state.pendingReviewDispatches.set(toolCallId, role);
	const normalizedKeys = (cwdKeys ?? []).map((k) => k.trim()).filter(Boolean);
	if (normalizedKeys.length > 0) {
		let pendingCwds = pendingReviewCwdsByState.get(state);
		if (!pendingCwds) {
			pendingCwds = new Map<string, Set<string>>();
			pendingReviewCwdsByState.set(state, pendingCwds);
		}
		pendingCwds.set(toolCallId, new Set(normalizedKeys));
	} else {
		pendingReviewCwdsByState.get(state)?.delete(toolCallId);
	}
	const normalizedChangeKeys = new Map<string, string>();
	if (changeKeys) {
		for (const [cwdKey, changeKey] of changeKeys) {
			const normalizedCwdKey = cwdKey.trim();
			const normalizedChangeKey = typeof changeKey === "string" ? changeKey.trim() : "";
			if (normalizedCwdKey && normalizedChangeKey) {
				normalizedChangeKeys.set(normalizedCwdKey, normalizedChangeKey);
			}
		}
	}
	if (normalizedChangeKeys.size > 0) {
		let pendingKeys = pendingReviewChangeKeysByState.get(state);
		if (!pendingKeys) {
			pendingKeys = new Map<string, Map<string, string>>();
			pendingReviewChangeKeysByState.set(state, pendingKeys);
		}
		pendingKeys.set(toolCallId, normalizedChangeKeys);
	} else {
		pendingReviewChangeKeysByState.get(state)?.delete(toolCallId);
	}
}

function pendingReviewChangeKeyFor(
	state: DelegationState,
	toolCallId: string,
	runCwdKey?: string,
): string | undefined {
	const keys = pendingReviewChangeKeysByState.get(state)?.get(toolCallId);
	if (!keys) return undefined;
	if (runCwdKey) {
		const direct = keys.get(runCwdKey);
		if (direct) return direct;
	}
	if (keys.size === 1) return keys.values().next().value;
	return undefined;
}

export function deletePendingReviewDispatch(state: DelegationState, toolCallId: string): boolean {
	pendingReviewCwdsByState.get(state)?.delete(toolCallId);
	pendingReviewChangeKeysByState.get(state)?.delete(toolCallId);
	return state.pendingReviewDispatches.delete(toolCallId);
}

export function clearPendingReviewDispatches(state: DelegationState): void {
	state.pendingReviewDispatches.clear();
	pendingReviewCwdsByState.delete(state);
	pendingReviewChangeKeysByState.delete(state);
}

export function snapshotLiveReviewCwds(state: DelegationState): Map<string, string> {
	const liveCwds = liveReviewCwdsByState.get(state);
	return liveCwds ? new Map(liveCwds) : new Map();
}

export function snapshotLiveReviewChangeKeys(state: DelegationState): Map<string, string> {
	const liveKeys = liveReviewChangeKeysByState.get(state);
	return liveKeys ? new Map(liveKeys) : new Map();
}

export function restoreLiveReviewChangeKeys(state: DelegationState, keys: ReadonlyMap<string, string>): void {
	if (keys.size === 0) return;
	let liveKeys = liveReviewChangeKeysByState.get(state);
	if (!liveKeys) {
		liveKeys = new Map<string, string>();
		liveReviewChangeKeysByState.set(state, liveKeys);
	}
	for (const [runId, changeKey] of keys) {
		if (changeKey && state.liveReviewRuns.has(runId)) {
			liveKeys.set(runId, changeKey);
		}
	}
}

export function restoreLiveReviewCwds(state: DelegationState, cwds: ReadonlyMap<string, string>): void {
	if (cwds.size === 0) return;
	let liveCwds = liveReviewCwdsByState.get(state);
	if (!liveCwds) {
		liveCwds = new Map<string, string>();
		liveReviewCwdsByState.set(state, liveCwds);
	}
	for (const [runId, cwdKey] of cwds) {
		if (cwdKey && state.liveReviewRuns.has(runId)) {
			liveCwds.set(runId, cwdKey);
		}
	}
}

export function hasSettledReviewRun(state: DelegationState, runId: string): boolean {
	const id = runId.trim();
	return Boolean(id && settledReviewRunsByState.get(state)?.has(id));
}

export function snapshotSettledReviewRuns(state: DelegationState): Set<string> {
	const runs = settledReviewRunsByState.get(state);
	return runs ? new Set(runs) : new Set();
}

export function restoreSettledReviewRuns(state: DelegationState, runs: ReadonlySet<string>): void {
	if (runs.size === 0) return;
	let settled = settledReviewRunsByState.get(state);
	if (!settled) {
		settled = new Set<string>();
		settledReviewRunsByState.set(state, settled);
	}
	for (const runId of runs) {
		if (runId) settled.add(runId);
	}
}

function markSettledReviewRun(state: DelegationState, runId: string): void {
	let settled = settledReviewRunsByState.get(state);
	if (!settled) {
		settled = new Set<string>();
		settledReviewRunsByState.set(state, settled);
	}
	settled.add(runId);
}

function hasInFlightReviewConflict(
	state: DelegationState,
	requestedCwdKeys: ReadonlySet<string>,
	defaultCwdKey: string,
): boolean {
	const matchesUntagged =
		requestedCwdKeys.has(defaultCwdKey) || requestedCwdKeys.has("__default__");

	const pendingCwds = pendingReviewCwdsByState.get(state);
	for (const tcId of state.pendingReviewDispatches.keys()) {
		const entryCwds = pendingCwds?.get(tcId);
		if (entryCwds && entryCwds.size > 0) {
			for (const cwdKey of entryCwds) {
				if (requestedCwdKeys.has(cwdKey)) return true;
			}
		} else if (matchesUntagged) {
			return true;
		}
	}

	const liveCwds = liveReviewCwdsByState.get(state);
	for (const runId of state.liveReviewRuns.keys()) {
		const liveCwdKey = liveCwds?.get(runId);
		if (liveCwdKey) {
			if (requestedCwdKeys.has(liveCwdKey)) return true;
		} else if (matchesUntagged) {
			return true;
		}
	}

	return false;
}

export function extractRequestedReviewEntries(
	input: unknown,
	defaultCwd?: string,
): Array<{ role: string; cwdKey: string; explicitCwd: boolean; task: string }> {
	if (!isRecord(input)) return [];
	const results: Array<{ role: string; cwdKey: string; explicitCwd: boolean; task: string }> = [];
	const entries: Record<string, unknown>[] = [];
	if (Array.isArray(input.tasks)) {
		for (const item of input.tasks) {
			if (isRecord(item)) entries.push(item);
		}
	}
	if (hasNonEmptyString(input.role) || !Array.isArray(input.tasks)) {
		entries.push(input);
	}
	const parentCwd = hasNonEmptyString(input.cwd) ? input.cwd.trim() : undefined;
	const parentTask = hasNonEmptyString(input.task) ? input.task.trim() : "";
	const fallbackKey = defaultCwd ? normalizeWorktreeCwd(defaultCwd) : "__default__";
	for (const entry of entries) {
		if (hasNonEmptyString(entry.role)) {
			const normalized = normalizeRoleName(entry.role);
			if (REVIEW_ROLES.has(normalized)) {
				const rawCwd = hasNonEmptyString(entry.cwd) ? entry.cwd.trim() : parentCwd;
				const explicitCwd = Boolean(rawCwd);
				const cwdKey = rawCwd ? normalizeWorktreeCwd(rawCwd) : fallbackKey;
				const task = hasNonEmptyString(entry.task) ? entry.task.trim() : parentTask;
				results.push({ role: normalized, cwdKey, explicitCwd, task });
			}
		}
	}
	return results;
}

export function extractRequestedReviewRoles(input: unknown): string[] {
	return extractRequestedReviewEntries(input).map((e) => e.role);
}

export function evaluateReviewDuplication(
	state: DelegationState,
	config: DelegationConfig,
	input: unknown,
	options?: { overrideConsumed?: boolean; now?: number; defaultCwd?: string },
): ReviewDuplicationEvaluation {
	const requestedEntries = extractRequestedReviewEntries(input, options?.defaultCwd);
	const requestedReviewRoles = requestedEntries.map((e) => e.role);
	if (
		requestedReviewRoles.length === 0 ||
		state.directBypass ||
		options?.overrideConsumed ||
		config.mode === "off" ||
		state.turnMode === "review" ||
		state.turnMode === "security"
	) {
		return { allowed: true, requestedReviewRoles };
	}

	const decide = (
		kind: NonNullable<ReviewDuplicationEvaluation["kind"]>,
		reason: string,
	): ReviewDuplicationEvaluation => ({
		allowed: config.mode !== "enforce",
		kind,
		reason,
		requestedReviewRoles,
	});

	const defaultCwdKey = options?.defaultCwd ? normalizeWorktreeCwd(options.defaultCwd) : "__default__";
	const reviewMeta = reviewFileMetaByState.get(state);
	const dirtyCwdKeys = new Set<string>();
	if (reviewMeta) {
		for (const meta of reviewMeta.values()) {
			if (meta.cwdKey) dirtyCwdKeys.add(meta.cwdKey);
		}
	}
	const isCwdDirty = (cwdKey: string): boolean => {
		if (state.dirtyReviewFiles.size === 0) return false;
		if (dirtyCwdKeys.has(cwdKey)) return true;
		if (dirtyCwdKeys.size === 0 && cwdKey === defaultCwdKey) return true;
		return false;
	};

	const entriesByCwd = new Map<string, Array<{ role: string; cwdKey: string; explicitCwd: boolean }>>();
	for (const entry of requestedEntries) {
		const list = entriesByCwd.get(entry.cwdKey) ?? [];
		list.push(entry);
		entriesByCwd.set(entry.cwdKey, list);
	}

	for (const [cwdKey, group] of entriesByCwd) {
		if (group.length <= 1) continue;
		const groupRoles = group.map((g) => g.role);
		if (groupRoles.includes("reviewer") && groupRoles.includes("security-reviewer")) {
			return decide(
				"duplicate-review-batch",
				'Do not launch both "reviewer" and "security-reviewer" on the same diff; use "security-reviewer" alone (it satisfies both code-review and security gates).',
			);
		}
		if (!isCwdDirty(cwdKey)) continue;
		return decide(
			"duplicate-review-batch",
			"Do not launch multiple review subagents on the same diff; run at most one final review.",
		);
	}

	const requestedCwdKeys = new Set(requestedEntries.map((e) => e.cwdKey));
	if (hasInFlightReviewConflict(state, requestedCwdKeys, defaultCwdKey)) {
		return decide(
			"review-in-flight",
			"A review subagent is already pending or running for this session; wait for it to settle instead of launching a duplicate review.",
		);
	}

	const requiresSecurityReviewer =
		state.securitySensitiveDirty ||
		state.turnMode === "security" ||
		findBlockedSelfReviewFiles(
			state.dirtyReviewFiles,
			config.selfReviewBlockedPatterns,
			state.dirtyReviewMatchCandidates,
		).length > 0;

	const requestedRole = requestedReviewRoles[0]!;
	if (requestedRole === "security-reviewer" && requiresSecurityReviewer && !state.reviewVerified) {
		return { allowed: true, requestedReviewRoles };
	}

	if (state.reviewVerified) {
		return decide(
			"review-already-verified",
			"Code review is already verified for the current diff (no new review-relevant edits since the last review); do not run a redundant review.",
		);
	}

	if (state.dirtyReviewFiles.size === 0) {
		const isParallelOrExternal =
			requestedEntries.length > 1 ||
			requestedEntries.some((e) => e.explicitCwd && e.cwdKey !== defaultCwdKey);
		const isExplicitExternalReview = requestedEntries.every(
			(e) => e.role === "reviewer" && isExplicitExternalReviewTask(e.task),
		);
		if (isParallelOrExternal || isExplicitExternalReview) {
			return { allowed: true, requestedReviewRoles };
		}
		return decide(
			"no-dirty-review-files",
			`No review-relevant files have been modified yet (dirtyReviewFiles=0); use "explore" for planning/reconnaissance instead of "${requestedRole}" (or pass an explicit cwd / PR or commit reference to review an external repo or PR).`,
		);
	}

	return { allowed: true, requestedReviewRoles };
}

export function evaluateSubagentCall(
	state: DelegationState,
	config: DelegationConfig,
	input: unknown,
	options: { canUseModel?: (provider: string, model: string) => boolean; allowExplicitModelOverride?: boolean } = {},
): SubagentCallEvaluation {
	if (!isRecord(input)) {
		return { allowed: true, patches: [], fallbackWarnings: [], warnings: [] };
	}

	const isTaskList = Array.isArray(input.tasks);
	const entries: Record<string, unknown>[] = [];
	if (isTaskList) {
		for (const item of input.tasks) {
			if (isRecord(item)) entries.push(item);
		}
	}
	if (hasNonEmptyString(input.role) || !isTaskList) {
		entries.push(input);
	}

	const directPrefix = config.directPrefix || "!direct";
	const validRoles = Object.entries(config.roles)
		.filter(([, spec]) => spec.enabled !== false)
		.map(([name]) => name)
		.sort()
		.join(", ");
	const forkReason = `handoff: "fork" is blocked in ${config.mode} mode because transplanting the parent transcript into a cold-cache worker adds heavy prompt overhead. Use handoff: "standalone" (default) or "lineage", or prefix the prompt with ${directPrefix} where supported, or run /delegation direct for the next turn.`;

	const patches: SubagentPatch[] = [];
	const fallbackWarnings: string[] = [];
	const warnings: string[] = [];
	let firstKind: SubagentCallEvaluation["kind"];
	const isEnforcing = config.mode === "enforce";

	if (isTaskList && !hasNonEmptyString(input.role) && isForkHandoff(input.handoff) && !state.directBypass) {
		if (isEnforcing) {
			return {
				allowed: false,
				kind: "fork-handoff",
				reason: forkReason,
				patches: [],
				fallbackWarnings: [],
				warnings: [],
			};
		}
		if (config.mode === "warn") {
			firstKind ??= "fork-handoff";
			warnings.push(forkReason);
		}
	}

	for (const entry of entries) {
		if (isForkHandoff(entry.handoff) && !state.directBypass) {
			if (isEnforcing) {
				return {
					allowed: false,
					kind: "fork-handoff",
					reason: forkReason,
					patches: [],
					fallbackWarnings: [],
					warnings: [],
				};
			}
			if (config.mode === "warn") {
				firstKind ??= "fork-handoff";
				warnings.push(forkReason);
			}
		}

		if (!hasNonEmptyString(entry.role)) {
			if (!state.directBypass) {
				const missingReason = validRoles
					? `Subagent call requires an explicit "role" in ${config.mode} mode (or prefix the prompt with ${directPrefix} where supported, or run /delegation direct for the next turn). Valid roles: ${validRoles}.`
					: `Subagent call requires an explicit "role" in ${config.mode} mode (or prefix the prompt with ${directPrefix} where supported, or run /delegation direct for the next turn). No roles are currently enabled; enable one with /delegation enable <role>.`;
				if (isEnforcing) {
					return {
						allowed: false,
						kind: "missing-role",
						reason: missingReason,
						patches: [],
						fallbackWarnings: [],
						warnings: [],
					};
				}
				if (config.mode === "warn") {
					firstKind ??= "missing-role";
					warnings.push(missingReason);
				}
			}
			continue;
		}

		const resolved = lookupRoleSpec(config.roles, entry.role);
		if (!resolved) {
			if (config.mode === "off") {
				continue;
			}
			const rawRoleName = entry.role.trim();
			const unknownReason = validRoles
				? `Unknown subagent role "${rawRoleName}". Known roles: ${validRoles}.`
				: `Unknown subagent role "${rawRoleName}". No roles are currently enabled; enable one with /delegation enable <role>.`;
			if (isEnforcing) {
				return {
					allowed: false,
					kind: "unknown-role",
					reason: unknownReason,
					patches: [],
					fallbackWarnings: [],
					warnings: [],
				};
			}
			firstKind ??= "unknown-role";
			warnings.push(unknownReason);
			continue;
		}
		const { canonicalName: roleName, spec } = resolved;

		if (spec.enabled === false && !state.directBypass) {
			const disabledReason = `Subagent role "${roleName}" is disabled. Re-enable it with /delegation enable ${roleName}, or run /delegation direct for the next turn.`;
			if (isEnforcing) {
				return {
					allowed: false,
					kind: "disabled-role",
					reason: disabledReason,
					patches: [],
					fallbackWarnings: [],
					warnings: [],
				};
			}
			if (config.mode === "warn") {
				firstKind ??= "disabled-role";
				warnings.push(disabledReason);
			}
		}

		if (
			roleName === "oracle" &&
			!state.directBypass &&
			config.mode !== "off" &&
			state.reviewRequired &&
			!state.reviewVerified &&
			state.dirtyReviewFiles.size > 0
		) {
			const requiresSecurityReviewer =
				state.securitySensitiveDirty ||
				state.turnMode === "security" ||
				findBlockedSelfReviewFiles(
					state.dirtyReviewFiles,
					config.selfReviewBlockedPatterns,
					state.dirtyReviewMatchCandidates,
				).length > 0;
			const requiredReviewRole = requiresSecurityReviewer ? "security-reviewer" : "reviewer";
			const entryTask = hasNonEmptyString(entry.task)
				? entry.task
				: hasNonEmptyString(input.task)
					? input.task
					: "";
			if (isRoleEnabled(config, requiredReviewRole) && isCodeReviewOnlyOracleTask(entryTask)) {
				const oracleReviewReason = `Code review is pending; use "${requiredReviewRole}" instead of "oracle" for diff/code reviews ("oracle" does not satisfy the code-review completion gate).`;
				if (isEnforcing) {
					return {
						allowed: false,
						kind: "oracle-code-review",
						reason: oracleReviewReason,
						patches: [],
						fallbackWarnings: [],
						warnings: [],
					};
				}
				if (config.mode === "warn") {
					firstKind ??= "oracle-code-review";
					warnings.push(oracleReviewReason);
				}
			}
		}

		const hasExplicitProvider = hasNonEmptyString(entry.provider);
		const hasExplicitModel = hasNonEmptyString(entry.model);
		const hasExplicitOverride = hasExplicitProvider || hasExplicitModel;
		const selection = state.userModelSelection;
		if (
			selection?.status === "ambiguous" &&
			selection.role === roleName &&
			isEnforcing &&
			!state.directBypass &&
			!options.allowExplicitModelOverride
		) {
			const choices = selection.candidateModels
				.map((candidate) => (candidate.provider ? `${candidate.provider}/${candidate.model}` : candidate.model))
				.join(", ");
			return {
				allowed: false,
				kind: "explicit-override",
				reason: `Model selection "${selection.alias}" for role '${roleName}' is ambiguous across configured models (${choices}). Ask the user to name an exact provider/model.`,
				patches: [],
				fallbackWarnings: [],
				warnings: [],
			};
		}
		if (
			hasExplicitOverride &&
			isEnforcing &&
			!state.directBypass &&
			!options.allowExplicitModelOverride
		) {
			if (selection?.status === "ambiguous") {
				const choices = selection.candidateModels
					.map((candidate) => (candidate.provider ? `${candidate.provider}/${candidate.model}` : candidate.model))
					.join(", ");
				return {
					allowed: false,
					kind: "explicit-override",
					reason: `Model selection "${selection.alias}" for role '${roleName}' is ambiguous across configured models (${choices}). Ask the user to name an exact provider/model.`,
					patches: [],
					fallbackWarnings: [],
					warnings: [],
				};
			}
			if (selection?.status === "resolved") {
				const selectedLabel = selection.provider ? `${selection.provider}/${selection.model}` : selection.model;
				if (selection.role !== roleName) {
					return {
						allowed: false,
						kind: "explicit-override",
						reason: `The current user request authorizes model ${selectedLabel} only for role '${selection.role}', not '${roleName}'. Omit provider/model for '${roleName}' or ask the user.`,
						patches: [],
						fallbackWarnings: [],
						warnings: [],
					};
				}
				const providerMismatch =
					hasExplicitProvider && (entry.provider as string).trim() !== (selection.provider ?? "");
				const modelMismatch =
					hasExplicitModel && (entry.model as string).trim() !== (selection.model ?? "");
				if (providerMismatch || modelMismatch) {
					const requestedLabel = [entry.provider, entry.model]
						.filter(hasNonEmptyString)
						.map((value) => value.trim())
						.join("/");
					return {
						allowed: false,
						kind: "explicit-override",
						reason: `The current user request selected ${selectedLabel} for role '${roleName}'; explicit override ${requestedLabel} is not authorized (a provider quota failure does not authorize a different model).`,
						patches: [],
						fallbackWarnings: [],
						warnings: [],
					};
				}
			} else {
				return {
					allowed: false,
					kind: "explicit-override",
					reason: `Omit provider/model when using role '${roleName}' so configured role routing applies; only an explicit user model selection for this role can authorize an override.`,
					patches: [],
					fallbackWarnings: [],
					warnings: [],
				};
			}
		}

		const patch: SubagentPatch = { target: entry, role: roleName };
		const selectionForRole =
			state.userModelSelection?.status === "resolved" && state.userModelSelection.role === roleName
				? state.userModelSelection
				: undefined;

		if (selectionForRole) {
			if (!hasExplicitProvider && selectionForRole.provider) patch.provider = selectionForRole.provider;
			if (!hasExplicitModel && selectionForRole.model) patch.model = selectionForRole.model;
		} else if (!hasExplicitProvider && !hasExplicitModel && !spec.inheritModel && (spec.provider || spec.model)) {
			if (
				!spec.configuredByUser &&
				spec.provider &&
				spec.model &&
				options.canUseModel &&
				!options.canUseModel(spec.provider, spec.model)
			) {
				const warning = `Role "${roleName}" default model ${spec.provider}/${spec.model} has no configured credentials; falling back to inherited parent model.`;
				patch.fallbackWarning = warning;
				fallbackWarnings.push(warning);
			} else {
				if (spec.provider) patch.provider = spec.provider;
				if (spec.model) patch.model = spec.model;
			}
		}

		if (spec.thinking && !hasNonEmptyString(entry.thinking)) {
			patch.thinking = spec.thinking;
		}
		if (isReadOnlyWorkerToolRole(roleName)) {
			const fallbackTools = DEFAULT_ROLES[roleName]?.tools ?? [...READ_ONLY_WORKER_TOOLS];
			const rawAllowed = spec.tools && spec.tools.length > 0 ? spec.tools : fallbackTools;
			const filteredAllowed = [
				...new Set(
					rawAllowed
						.map((t) => t.trim().toLowerCase())
						.filter((t) => t.length > 0 && READ_ONLY_WORKER_TOOL_SET.has(t)),
				),
			];
			const allowedRoleTools = filteredAllowed.length > 0 ? filteredAllowed : [...fallbackTools];
			const allowedRoleToolSet = new Set(allowedRoleTools);

			if (entry.tools === undefined) {
				if (allowedRoleTools.length > 0) {
					patch.tools = [...allowedRoleTools];
				}
			} else if (!Array.isArray(entry.tools)) {
				const toolsReason = `Read-only role "${roleName}" requires an array of allowed read-only tools (${allowedRoleTools.join(", ")}).`;
				if (isEnforcing) {
					return {
						allowed: false,
						kind: "read-only-tools",
						reason: toolsReason,
						patches: [],
						fallbackWarnings: [],
						warnings: [],
					};
				}
				if (config.mode === "warn") {
					firstKind ??= "read-only-tools";
					warnings.push(toolsReason);
				}
				if (allowedRoleTools.length > 0) {
					patch.tools = [...allowedRoleTools];
				}
			} else {
				const stringEntries: string[] = [];
				let nonStringCount = 0;
				for (const item of entry.tools) {
					if (typeof item === "string") {
						stringEntries.push(item);
					} else {
						nonStringCount++;
					}
				}
				if (nonStringCount > 0 && config.mode !== "off") {
					warnings.push(
						`Read-only role "${roleName}" tools contains ${nonStringCount} non-string entr${nonStringCount === 1 ? "y" : "ies"}; ignoring non-string values.`,
					);
				}
				const requestedTools = stringEntries
					.map((t) => t.trim().toLowerCase())
					.filter((t) => t.length > 0);
				const needsNormalization =
					nonStringCount > 0 ||
					requestedTools.length !== stringEntries.length ||
					requestedTools.some((t, idx) => t !== stringEntries[idx]);
				const disallowed = requestedTools.filter(
					(t) => !READ_ONLY_WORKER_TOOL_SET.has(t) || !allowedRoleToolSet.has(t),
				);
				const allowedRequested = [
					...new Set(
						requestedTools.filter(
							(t) => READ_ONLY_WORKER_TOOL_SET.has(t) && allowedRoleToolSet.has(t),
						),
					),
				];
				if (disallowed.length > 0) {
					const toolsReason = `Read-only role "${roleName}" cannot request disallowed tools (${disallowed.join(", ")}). Allowed tools: ${allowedRoleTools.join(", ")}.`;
					if (isEnforcing) {
						return {
							allowed: false,
							kind: "read-only-tools",
							reason: toolsReason,
							patches: [],
							fallbackWarnings: [],
							warnings: [],
						};
					}
					if (config.mode === "warn") {
						firstKind ??= "read-only-tools";
						warnings.push(toolsReason);
					}
					patch.tools = allowedRequested.length > 0 ? allowedRequested : [...allowedRoleTools];
				} else if (requestedTools.length === 0 && allowedRoleTools.length > 0) {
					patch.tools = [...allowedRoleTools];
				} else if (needsNormalization) {
					patch.tools = [...allowedRequested];
				}
			}
		} else if (spec.tools && spec.tools.length > 0 && entry.tools === undefined) {
			patch.tools = [...spec.tools];
		}

		if (isReadOnlyWorkerToolRole(roleName) && entry.capabilities !== undefined) {
			if (!Array.isArray(entry.capabilities)) {
				const capReason = `Read-only role "${roleName}" cannot request elevated capabilities (${ALL_CAPABILITIES.join(", ")}).`;
				if (isEnforcing) {
					return {
						allowed: false,
						kind: "read-only-capabilities",
						reason: capReason,
						patches: [],
						fallbackWarnings: [],
						warnings: [],
					};
				}
				if (config.mode === "warn") {
					firstKind ??= "read-only-capabilities";
					warnings.push(capReason);
				}
				patch.capabilities = [];
			} else {
				const requestedCaps = entry.capabilities
					.filter((c): c is string => typeof c === "string")
					.map((c) => c.trim().toLowerCase())
					.filter((c) => c.length > 0);
				const disallowedCaps = requestedCaps.filter((c) => READ_ONLY_DISALLOWED_CAPABILITIES.has(c));
				const remainingCaps = requestedCaps.filter((c) => !READ_ONLY_DISALLOWED_CAPABILITIES.has(c));
				if (disallowedCaps.length > 0) {
					const capReason = `Read-only role "${roleName}" cannot request elevated capabilities (${disallowedCaps.join(", ")}).`;
					if (isEnforcing) {
						return {
							allowed: false,
							kind: "read-only-capabilities",
							reason: capReason,
							patches: [],
							fallbackWarnings: [],
							warnings: [],
						};
					}
					if (config.mode === "warn") {
						firstKind ??= "read-only-capabilities";
						warnings.push(capReason);
					}
					patch.capabilities = remainingCaps;
				}
			}
		}

		patches.push(patch);
	}

	return {
		allowed: true,
		...(firstKind !== undefined ? { kind: firstKind } : {}),
		...(warnings.length > 0 ? { reason: warnings.join(" ") } : {}),
		patches,
		fallbackWarnings,
		warnings,
	};
}

export function applySubagentPatches(patches: readonly SubagentPatch[]): void {
	for (const patch of patches) {
		if (patch.provider !== undefined) patch.target.provider = patch.provider;
		if (patch.model !== undefined) patch.target.model = patch.model;
		if (patch.thinking !== undefined) patch.target.thinking = patch.thinking;
		if (patch.tools !== undefined) patch.target.tools = [...patch.tools];
		if (patch.capabilities !== undefined) patch.target.capabilities = [...patch.capabilities];
	}
}

// --- Steer & completion gate tracking --------------------------------------

const STEER_TOOLS = new Set(["subagent_interrupt", "subagent_resume"]);

export function recordRunStarted(state: DelegationState, payload: RunStartedPayload): void {
	const runId = hasNonEmptyString(payload.runId) ? payload.runId.trim() : "";
	if (!runId) return;
	// A fresh start for a run id opens a new lifecycle; a later settlement for
	// the same id is not a replayed duplicate of the previous completed run.
	settledReviewRunsByState.get(state)?.delete(runId);
	const resumeOf = hasNonEmptyString(payload.resumeOf) ? payload.resumeOf.trim() : "";
	const rootId = resumeOf ? (state.runLineage.get(resumeOf) ?? resumeOf) : runId;
	state.runLineage.set(runId, rootId);
	const resumedMode = resumeOf ? (state.runTurnModes.get(resumeOf) ?? state.runTurnModes.get(rootId)) : undefined;
	const launchMode: TurnMode =
		resumedMode === "security" || state.turnMode === "security" ? "security" : state.turnMode;
	state.runTurnModes.set(runId, launchMode);
	const explicitRole = hasNonEmptyString(payload.role) ? normalizeRoleName(payload.role) : undefined;
	const inheritedRole = resumeOf ? (state.runRoles.get(resumeOf) ?? state.runRoles.get(rootId)) : undefined;
	const effectiveRole = explicitRole ?? inheritedRole;
	if (effectiveRole) {
		state.runRoles.set(runId, effectiveRole);
		if (REVIEW_ROLES.has(effectiveRole)) {
			state.liveReviewRuns.set(runId, effectiveRole);
			const runCwdKey = hasNonEmptyString(payload.cwd) ? normalizeWorktreeCwd(payload.cwd) : undefined;
			if (runCwdKey) {
				let liveCwds = liveReviewCwdsByState.get(state);
				if (!liveCwds) {
					liveCwds = new Map<string, string>();
					liveReviewCwdsByState.set(state, liveCwds);
				}
				liveCwds.set(runId, runCwdKey);
			}
			const pendingCwds = pendingReviewCwdsByState.get(state);
			let matchedPendingKey: string | undefined;
			if (runCwdKey && pendingCwds) {
				for (const [tcId, pendingRole] of state.pendingReviewDispatches) {
					if (pendingRole === effectiveRole && pendingCwds.get(tcId)?.has(runCwdKey)) {
						matchedPendingKey = tcId;
						break;
					}
				}
			}
			if (!matchedPendingKey) {
				for (const [tcId, pendingRole] of state.pendingReviewDispatches) {
					if (pendingRole !== effectiveRole) continue;
					const taggedCwds = pendingCwds?.get(tcId);
					if (runCwdKey && taggedCwds && taggedCwds.size > 0) continue;
					matchedPendingKey = tcId;
					break;
				}
			}
			const pendingChangeKey = matchedPendingKey
				? pendingReviewChangeKeyFor(state, matchedPendingKey, runCwdKey)
				: undefined;
			if (matchedPendingKey) {
				if (runCwdKey && pendingCwds) {
					const entryCwds = pendingCwds.get(matchedPendingKey);
					if (entryCwds && entryCwds.size > 1 && entryCwds.has(runCwdKey)) {
						entryCwds.delete(runCwdKey);
					} else {
						deletePendingReviewDispatch(state, matchedPendingKey);
					}
				} else {
					deletePendingReviewDispatch(state, matchedPendingKey);
				}
			}
			const dispatchChangeKey =
				(hasNonEmptyString(payload.reviewChangeKey) ? payload.reviewChangeKey.trim() : "") ||
				pendingChangeKey ||
				(hasNonEmptyString(payload.cwd) ? reviewChangeKeyFor(payload.cwd) : "");
			if (dispatchChangeKey) {
				let liveKeys = liveReviewChangeKeysByState.get(state);
				if (!liveKeys) {
					liveKeys = new Map<string, string>();
					liveReviewChangeKeysByState.set(state, liveKeys);
				}
				liveKeys.set(runId, dispatchChangeKey);
			}
		}
	}
}

export interface SubagentResumeEvaluation {
	allowed: boolean;
	kind?: "disabled-role";
	role?: string;
	reason?: string;
}

export function evaluateSubagentResume(
	state: DelegationState,
	config: DelegationConfig,
	input: unknown,
): SubagentResumeEvaluation {
	if (state.directBypass || config.mode === "off") {
		return { allowed: true };
	}
	const { rawRunId, rootId } = resolveSteerRunId(state, "subagent_resume", input);
	const trackedRole =
		(rawRunId ? state.runRoles.get(rawRunId) : undefined) ??
		(rootId ? state.runRoles.get(rootId) : undefined);
	if (!trackedRole) {
		return { allowed: true };
	}
	const resolved = lookupRoleSpec(config.roles, trackedRole);
	if (!resolved || resolved.spec.enabled !== false) {
		return { allowed: true };
	}
	const reason = `Subagent role "${resolved.canonicalName}" is disabled and cannot be resumed. Re-enable it with /delegation enable ${resolved.canonicalName}, or run /delegation direct for the next turn.`;
	if (config.mode === "enforce") {
		return {
			allowed: false,
			kind: "disabled-role",
			role: resolved.canonicalName,
			reason,
		};
	}
	return {
		allowed: true,
		kind: "disabled-role",
		role: resolved.canonicalName,
		reason,
	};
}

export function recordRunsSnapshot(state: DelegationState, payload: RunsSnapshotPayload): void {
	const liveEntries = Array.isArray(payload.runs) ? payload.runs : [];
	const knownEntries = Array.isArray(payload.knownRuns) ? payload.knownRuns : [];
	if (liveEntries.length === 0 && knownEntries.length === 0) return;

	const resumeOfById = new Map<string, string>();
	const roleById = new Map<string, string>();
	const cwdKeyById = new Map<string, string>();
	const liveIds = new Set<string>();
	const allIds = new Set<string>();

	const ingest = (
		entry: { runId?: unknown; role?: unknown; resumeOf?: unknown; cwd?: unknown } | undefined,
		isLive: boolean,
	): void => {
		const runId = hasNonEmptyString(entry?.runId) ? entry.runId.trim() : "";
		if (!runId) return;
		allIds.add(runId);
		if (isLive) liveIds.add(runId);
		if (hasNonEmptyString(entry?.resumeOf)) {
			resumeOfById.set(runId, entry.resumeOf.trim());
		}
		if (hasNonEmptyString(entry?.role)) {
			roleById.set(runId, normalizeRoleName(entry.role));
		}
		if (hasNonEmptyString(entry?.cwd)) {
			cwdKeyById.set(runId, normalizeWorktreeCwd(entry.cwd));
		}
	};

	for (const run of knownEntries) ingest(run, false);
	for (const run of liveEntries) ingest(run, true);

	const resolveRootAndRole = (runId: string): { rootId: string; role?: string } => {
		const visited = new Set<string>();
		let cur = runId;
		let rootId = runId;
		let resolvedRole: string | undefined = roleById.get(cur) ?? state.runRoles.get(cur);

		while (cur && !visited.has(cur)) {
			visited.add(cur);
			if (!resolvedRole) {
				resolvedRole = roleById.get(cur) ?? state.runRoles.get(cur);
			}
			const parent = resumeOfById.get(cur);
			if (parent) {
				cur = parent;
				rootId = parent;
				continue;
			}
			const existingRoot = state.runLineage.get(cur);
			if (existingRoot && existingRoot !== cur) {
				rootId = existingRoot;
				if (!resolvedRole) {
					resolvedRole = roleById.get(existingRoot) ?? state.runRoles.get(existingRoot);
				}
			}
			break;
		}
		return { rootId, role: resolvedRole };
	};

	for (const runId of allIds) {
		const { rootId, role } = resolveRootAndRole(runId);
		if (!state.runLineage.has(runId) || rootId !== runId) {
			state.runLineage.set(runId, rootId);
		}
		if (role && !state.runRoles.has(runId)) {
			state.runRoles.set(runId, role);
		}
		if (liveIds.has(runId) && !state.runTurnModes.has(runId)) {
			state.runTurnModes.set(runId, state.turnMode);
		}
		const effectiveRole = role ?? state.runRoles.get(runId);
		if (!liveIds.has(runId)) {
			state.liveReviewRuns.delete(runId);
			liveReviewCwdsByState.get(state)?.delete(runId);
		} else if (effectiveRole && REVIEW_ROLES.has(effectiveRole)) {
			state.liveReviewRuns.set(runId, effectiveRole);
			const snapCwdKey = cwdKeyById.get(runId);
			if (snapCwdKey) {
				let liveCwds = liveReviewCwdsByState.get(state);
				if (!liveCwds) {
					liveCwds = new Map<string, string>();
					liveReviewCwdsByState.set(state, liveCwds);
				}
				liveCwds.set(runId, snapCwdKey);
			}
		}
	}
}

export function resolveSteerRunId(
	state: DelegationState,
	toolName: string,
	input: unknown,
): { rawRunId: string; rootId: string | null } {
	const rec = isRecord(input) ? input : {};
	const candidates = [rec.id, rec.runId, rec.run_id];
	const nonEmpty: string[] = [];
	for (const candidate of candidates) {
		if (hasNonEmptyString(candidate)) {
			const normalized = resolveSubagentWaitRef(candidate, "run");
			if (normalized) {
				nonEmpty.push(normalized);
				const mapped = state.runLineage.get(normalized);
				if (mapped !== undefined) {
					return { rawRunId: normalized, rootId: mapped };
				}
			}
		}
	}
	return { rawRunId: nonEmpty[0] ?? "", rootId: null };
}

export function recordSteer(
	state: DelegationState,
	config: DelegationConfig,
	toolName: string,
	input: unknown,
): { unlocked: boolean; newlyUnlocked: boolean; count: number; runId: string } {
	const { rawRunId, rootId } = resolveSteerRunId(state, toolName, input);
	if (!STEER_TOOLS.has(toolName) || !rawRunId || rootId === null) {
		return { unlocked: state.escalationUnlocked, newlyUnlocked: false, count: 0, runId: rawRunId || "default" };
	}
	const count = (state.steerCounts.get(rootId) ?? 0) + 1;
	state.steerCounts.set(rootId, count);

	if (count >= config.steerUnlockThreshold) {
		const newlyUnlocked = !state.escalationUnlocked;
		state.escalationUnlocked = true;
		return { unlocked: true, newlyUnlocked, count, runId: rootId };
	}
	return { unlocked: false, newlyUnlocked: false, count, runId: rootId };
}

export function isReviewFile(filePath: string, config: DelegationConfig, cwd?: string): boolean {
	const norm = normalizeFilePath(filePath, cwd);
	if (!norm) return false;
	const ext = path.extname(norm).toLowerCase();
	if (config.exemptExtensions.includes(ext)) return false;
	return config.reviewExtensions.includes(ext);
}

function safeRealpath(targetPath: string): string | null {
	try {
		return realpathSync(targetPath);
	} catch {
		return null;
	}
}

function toRepoRelativePosixPath(filePath: string, cwd?: string): string {
	const base = typeof cwd === "string" ? cwd.trim() : "";
	if (!base) return filePath.replace(/\\/g, "/");
	const resolvedBase = path.resolve(base);
	const resolvedTarget = path.resolve(resolvedBase, filePath);
	const rel = path.relative(resolvedBase, resolvedTarget);
	if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) {
		return rel.replace(/\\/g, "/");
	}
	return resolvedTarget.replace(/\\/g, "/");
}

function getSelfReviewMatchCandidates(normPath: string, cwd?: string): string[] {
	const candidates: string[] = [];
	const pushUnique = (value: string): void => {
		if (value && !candidates.includes(value)) {
			candidates.push(value);
		}
	};

	pushUnique(toRepoRelativePosixPath(normPath, cwd));

	const realTarget = safeRealpath(normPath);
	if (realTarget) {
		const realBase =
			typeof cwd === "string" && cwd.trim()
				? (safeRealpath(path.resolve(cwd.trim())) ?? cwd.trim())
				: undefined;
		pushUnique(toRepoRelativePosixPath(realTarget, realBase));
	}
	return candidates;
}

const existingTestCwdsByState = new WeakMap<DelegationState, Set<string>>();
const reviewFileMetaByState = new WeakMap<
	DelegationState,
	Map<string, { cwdKey: string; lines: number; isSecurityTurn: boolean; lastEditAt: number }>
>();
const lastReviewedMetaByState = new WeakMap<
	DelegationState,
	{
		meta: Map<string, { cwdKey: string; lines: number; isSecurityTurn: boolean; lastEditAt: number }>;
		matchCandidates: Map<string, string[]>;
		parentEditedReviewDirty: boolean;
		securitySensitiveDirty: boolean;
	}
>();
const postStartDirtyFilesByState = new WeakMap<DelegationState, Set<string>>();
const lastBlockingReviewSettledAtByState = new WeakMap<DelegationState, number>();

function syncDirtyReviewLines(
	state: DelegationState,
	reviewMeta: Map<string, { cwdKey: string; lines: number; isSecurityTurn: boolean; lastEditAt: number }> | undefined,
): void {
	if (!reviewMeta || reviewMeta.size === 0) {
		state.dirtyReviewLines = 0;
		return;
	}
	let total = 0;
	for (const meta of reviewMeta.values()) {
		total += meta.lines;
	}
	state.dirtyReviewLines = total;
}

function rebaseCleanReviewDelta(state: DelegationState): void {
	const currentMeta = reviewFileMetaByState.get(state);
	if (currentMeta && currentMeta.size > 0) {
		const metaCopy = new Map<
			string,
			{ cwdKey: string; lines: number; isSecurityTurn: boolean; lastEditAt: number }
		>();
		let hasSecurityTurn = state.securitySensitiveDirty;
		for (const [norm, meta] of currentMeta.entries()) {
			metaCopy.set(norm, { ...meta });
			if (meta.isSecurityTurn) hasSecurityTurn = true;
		}
		const candidatesCopy = new Map<string, string[]>();
		for (const [norm, candidates] of state.dirtyReviewMatchCandidates.entries()) {
			candidatesCopy.set(norm, [...candidates]);
		}
		lastReviewedMetaByState.set(state, {
			meta: metaCopy,
			matchCandidates: candidatesCopy,
			parentEditedReviewDirty: state.parentEditedReviewDirty,
			securitySensitiveDirty: hasSecurityTurn,
		});
	}
	reviewFileMetaByState.delete(state);
	postStartDirtyFilesByState.delete(state);
	state.dirtyReviewFiles.clear();
	state.dirtyReviewMatchCandidates.clear();
	state.dirtyReviewLines = 0;
	state.parentEditedReviewDirty = false;
}

function resolveFileWorktreeKey(norm: string, cwdKey: string): string {
	if (!norm || !path.isAbsolute(norm)) {
		return cwdKey;
	}
	const dir = path.dirname(norm);
	if (existsSync(dir)) {
		return normalizeWorktreeCwd(dir);
	}
	if (cwdKey && (norm === cwdKey || norm.startsWith(cwdKey + path.sep))) {
		return cwdKey;
	}
	let probe = path.dirname(dir);
	while (probe && probe !== path.dirname(probe)) {
		if (existsSync(probe)) {
			const found = normalizeWorktreeCwd(probe);
			if (existsSync(path.join(found, ".git"))) {
				return found;
			}
			break;
		}
		probe = path.dirname(probe);
	}
	return cwdKey;
}

function pruneDeletedDirtyTestCwds(state: DelegationState, config?: DelegationConfig): void {
	const existing = existingTestCwdsByState.get(state);
	if (existing && state.dirtyTestCwds.size > 0) {
		let pruned = false;
		for (const key of state.dirtyTestCwds.keys()) {
			if (key && existing.has(key) && !existsSync(key)) {
				state.dirtyTestCwds.delete(key);
				existing.delete(key);
				pruned = true;
			}
		}
		if (pruned && state.testsRequired && state.dirtyTestCwds.size === 0) {
			state.testsVerified = true;
		}
	}

	const reviewMeta = reviewFileMetaByState.get(state);
	if (reviewMeta && state.dirtyReviewFiles.size > 0) {
		let prunedReview = false;
		for (const [norm, meta] of reviewMeta.entries()) {
			if (meta.cwdKey && !existsSync(meta.cwdKey)) {
				state.dirtyReviewFiles.delete(norm);
				state.postReviewDirtyFiles.delete(norm);
				postStartDirtyFilesByState.get(state)?.delete(norm);
				state.dirtyReviewMatchCandidates.delete(norm);
				reviewMeta.delete(norm);
				prunedReview = true;
			}
		}
		if (prunedReview) {
			if (state.dirtyReviewFiles.size === 0) {
				postStartDirtyFilesByState.delete(state);
				state.dirtyReviewLines = 0;
				state.parentEditedReviewDirty = false;
				state.reviewRequired = false;
				state.securitySensitiveDirty = false;
				state.lastReviewEditAt = 0;
			} else {
				let hasSecurityTurnRemaining = false;
				let maxLastEditAt = 0;
				let totalLines = 0;
				for (const meta of reviewMeta.values()) {
					totalLines += meta.lines;
					if (meta.isSecurityTurn) {
						hasSecurityTurnRemaining = true;
					}
					if (meta.lastEditAt > maxLastEditAt) {
						maxLastEditAt = meta.lastEditAt;
					}
				}
				state.dirtyReviewLines = totalLines;
				state.securitySensitiveDirty = hasSecurityTurnRemaining;
				state.lastReviewEditAt = maxLastEditAt;
				if (config) {
					const hasBlockedRemaining =
						config.selfReviewBlockedPatterns.length > 0 &&
						findBlockedSelfReviewFiles(
							state.dirtyReviewFiles,
							config.selfReviewBlockedPatterns,
							state.dirtyReviewMatchCandidates,
						).length > 0;
					const reviewThresholds = getEffectiveReviewThresholds(config);
					state.reviewRequired =
						state.securitySensitiveDirty ||
						hasBlockedRemaining ||
						state.dirtyReviewFiles.size >= reviewThresholds.files ||
						state.dirtyReviewLines >= reviewThresholds.lines;
				}
			}
		}
	}
}

export function getEffectiveReviewThresholds(config: DelegationConfig): { files: number; lines: number } {
	return {
		files: config.reviewThresholdFiles,
		lines: config.reviewThresholdLines,
	};
}

function isPathInsideDir(target: string, dir: string): boolean {
	if (!target || !dir) return false;
	const normalizedDir = dir.endsWith(path.sep) ? dir.slice(0, -1) : dir;
	return target === normalizedDir || target.startsWith(normalizedDir + path.sep);
}

const TEST_ONLY_DIR_RE = /^(?:.*\/)?(?:tests?|__tests__)\//i;
const TEST_ONLY_FILE_RE = /(?:\.(?:test|spec)\.[^/]+|_spec\.rb)$/i;
const TEST_ONLY_SENSITIVE_DIR_SEGMENT_RE = /(?:auth|oauth|security|crypto|policy|credentials|migrations)/i;
const TEST_ONLY_WORKFLOWS_DIR_RE = /(?:^|\/)\.github\/workflows(?:\/|$)/i;
const NON_TEST_ONLY_PRESERVE_EXTENSIONS = new Set([".json", ".yaml", ".yml", ".sql", ".tf", ".sh"]);

export function isTestOnlyFilePath(filePath: string): boolean {
	const raw = filePath.replace(/\\/g, "/").trim();
	if (!raw) return false;
	if (raw.startsWith("..") || path.posix.isAbsolute(raw) || /^[a-zA-Z]:\//.test(raw)) {
		return false;
	}
	const normalized = path.posix.normalize(raw);
	if (!normalized || normalized === "." || normalized.startsWith("..") || path.posix.isAbsolute(normalized)) {
		return false;
	}
	const dir = path.posix.dirname(normalized);
	if (dir !== "." && (TEST_ONLY_SENSITIVE_DIR_SEGMENT_RE.test(dir) || TEST_ONLY_WORKFLOWS_DIR_RE.test(dir))) {
		return false;
	}
	if (TEST_ONLY_DIR_RE.test(normalized)) return true;
	const base = path.posix.basename(normalized);
	return TEST_ONLY_FILE_RE.test(base);
}

export type GitCheckIgnoreRunner = (
	effectiveRoot: string,
	relPaths: readonly string[],
) => ReadonlySet<string>;

export type GitTrackedRunner = (
	effectiveRoot: string,
	relPaths: readonly string[],
) => ReadonlySet<string>;

export function runGitTrackedBatch(
	effectiveRoot: string,
	relPaths: readonly string[],
): ReadonlySet<string> {
	if (!effectiveRoot || relPaths.length === 0 || !existsSync(path.join(effectiveRoot, ".git"))) {
		return new Set(relPaths);
	}
	try {
		const res = spawnSync("git", ["ls-files", "-z", "--", ...relPaths], {
			cwd: effectiveRoot,
			encoding: "utf8",
			timeout: 2000,
		});
		if (res.error || res.signal || res.status !== 0 || typeof res.stdout !== "string") {
			return new Set(relPaths);
		}
		const tracked = new Set<string>();
		for (const entry of res.stdout.split("\0")) {
			if (entry.length > 0) tracked.add(entry);
		}
		return tracked;
	} catch {
		return new Set(relPaths);
	}
}

export function runGitCheckIgnoreBatch(
	effectiveRoot: string,
	relPaths: readonly string[],
): ReadonlySet<string> {
	if (!effectiveRoot || relPaths.length === 0 || !existsSync(path.join(effectiveRoot, ".git"))) {
		return new Set();
	}
	try {
		const res = spawnSync("git", ["check-ignore", "-z", "--stdin"], {
			cwd: effectiveRoot,
			input: relPaths.join("\0") + "\0",
			encoding: "utf8",
			timeout: 2000,
		});
		if (res.error || res.signal || (res.status !== 0 && res.status !== 1)) {
			return new Set();
		}
		if (res.status === 1 || typeof res.stdout !== "string" || res.stdout.length === 0) {
			return new Set();
		}
		const ignored = new Set<string>();
		for (const entry of res.stdout.split("\0")) {
			if (entry.length > 0) ignored.add(entry);
		}
		return ignored;
	} catch {
		return new Set();
	}
}

function resolveGitCheckIgnoreTarget(
	effectiveTarget: string,
	gitRoot: string,
	cwd?: string,
): { effectiveRoot: string; relPath: string } | null {
	if (!gitRoot || !existsSync(path.join(gitRoot, ".git"))) return null;
	let effectiveRoot = gitRoot;
	let relPath = toRepoRelativePosixPath(effectiveTarget, effectiveRoot);
	if (!relPath || path.posix.isAbsolute(relPath) || relPath.startsWith("..")) {
		const realBase = safeRealpath(path.resolve(gitRoot));
		if (!realBase) return null;
		const realTarget = safeRealpath(effectiveTarget) ?? resolveCanonicalPath(effectiveTarget, cwd);
		effectiveRoot = realBase;
		relPath = toRepoRelativePosixPath(realTarget, realBase);
	}
	if (!relPath || relPath === "." || path.posix.isAbsolute(relPath) || relPath.startsWith("..")) {
		return null;
	}
	return { effectiveRoot, relPath };
}

interface ResolvedFileMutation {
	norm: string;
	effectiveTarget: string;
	ext: string;
	fileWorktreeKey: string;
	fileWorktreeIsGitRoot: boolean;
	gitIgnoreTarget: { effectiveRoot: string; relPath: string } | null;
}

function resolveFileMutationTarget(
	config: DelegationConfig,
	filePath: string,
	cwd?: string,
): ResolvedFileMutation | null {
	const norm = normalizeFilePath(filePath, cwd);
	if (!norm) return null;
	if (isIgnoredArtifactPath(norm, config, cwd)) return null;
	const resolvedTarget = resolveSymlinkTargetPath(filePath, cwd);
	if (resolvedTarget && config.exemptExtensions.includes(path.extname(resolvedTarget).toLowerCase())) {
		return null;
	}
	const effectiveTarget = resolvedTarget ?? norm;
	const ext = path.extname(effectiveTarget).toLowerCase();

	const cwdKey = normalizeWorktreeCwd(cwd);
	let fileWorktreeKey = resolveFileWorktreeKey(norm, cwdKey);
	const cwdInGitWorktree = Boolean(cwdKey && existsSync(path.join(cwdKey, ".git")));
	if (cwdInGitWorktree) {
		const canon = resolveCanonicalPath(norm, cwd);
		const canonWorktreeKey = resolveFileWorktreeKey(canon, cwdKey);
		const canonInGitWorktree = Boolean(canonWorktreeKey && existsSync(path.join(canonWorktreeKey, ".git")));
		if (!canonInGitWorktree && !isPathInsideDir(canon, cwdKey)) {
			return null;
		}
		if (canonInGitWorktree) {
			fileWorktreeKey = canonWorktreeKey;
		}
	}

	const fileWorktreeIsGitRoot = Boolean(fileWorktreeKey && existsSync(path.join(fileWorktreeKey, ".git")));
	const gitIgnoreTarget = fileWorktreeIsGitRoot
		? resolveGitCheckIgnoreTarget(effectiveTarget, fileWorktreeKey, cwd)
		: null;
	return {
		norm,
		effectiveTarget,
		ext,
		fileWorktreeKey,
		fileWorktreeIsGitRoot,
		gitIgnoreTarget,
	};
}

function applyResolvedFileMutation(
	state: DelegationState,
	config: DelegationConfig,
	resolved: ResolvedFileMutation,
	changedLines: number,
	at: number,
	cwd?: string,
	options?: { turnMode?: TurnMode; source?: "parent" | "child" },
): void {
	const { norm, effectiveTarget, ext, fileWorktreeKey, fileWorktreeIsGitRoot } = resolved;
	if (isIgnoredArtifactPath(norm, config, fileWorktreeKey || cwd)) return;
	const resolvedCwd = cwd && cwd.trim() ? path.resolve(cwd.trim()) : "";
	let relForTestCheck = "";
	if (fileWorktreeIsGitRoot) {
		relForTestCheck = toRepoRelativePosixPath(effectiveTarget, fileWorktreeKey);
		if (path.posix.isAbsolute(relForTestCheck) || relForTestCheck.startsWith("..")) {
			const realBase = safeRealpath(path.resolve(fileWorktreeKey));
			if (realBase) {
				const realTarget = safeRealpath(effectiveTarget) ?? resolveCanonicalPath(effectiveTarget, cwd);
				relForTestCheck = toRepoRelativePosixPath(realTarget, realBase);
			}
		}
	} else if (resolvedCwd) {
		relForTestCheck = toRepoRelativePosixPath(effectiveTarget, resolvedCwd);
		if (path.posix.isAbsolute(relForTestCheck) || relForTestCheck.startsWith("..")) {
			const realBase = safeRealpath(resolvedCwd);
			if (realBase) {
				const realTarget = safeRealpath(effectiveTarget) ?? resolveCanonicalPath(effectiveTarget, cwd);
				relForTestCheck = toRepoRelativePosixPath(realTarget, realBase);
			}
		}
	} else if (!path.isAbsolute(norm)) {
		relForTestCheck = toRepoRelativePosixPath(effectiveTarget, process.cwd());
		if (path.posix.isAbsolute(relForTestCheck) || relForTestCheck.startsWith("..")) {
			const realBase = safeRealpath(process.cwd());
			if (realBase) {
				const realTarget = safeRealpath(effectiveTarget) ?? resolveCanonicalPath(effectiveTarget, cwd);
				relForTestCheck = toRepoRelativePosixPath(realTarget, realBase);
			}
		}
	}
	const isTestCodeExtension = config.testExtensions.includes(ext) && !NON_TEST_ONLY_PRESERVE_EXTENSIONS.has(ext);
	const isPostReviewTestOnlyEdit =
		state.hasCompletedReview &&
		state.reviewVerified &&
		!state.reviewFindingsBlocking &&
		isTestCodeExtension &&
		isTestOnlyFilePath(relForTestCheck);

	const effectiveTurnMode = options?.turnMode ?? state.turnMode;
	const isSecurityTurn = effectiveTurnMode === "security";
	if (isSecurityTurn && !isPostReviewTestOnlyEdit) {
		state.securitySensitiveDirty = true;
	}

	const fileCwdExisted = Boolean(fileWorktreeKey && existsSync(fileWorktreeKey));

	if (config.testExtensions.includes(ext)) {
		state.testsRequired = true;
		state.testsVerified = false;
		state.mutatedFilesThisTurn = true;
		state.lastCodeEditAt = Math.max(state.lastCodeEditAt, at);
		const prev = state.dirtyTestCwds.get(fileWorktreeKey) ?? 0;
		state.dirtyTestCwds.set(fileWorktreeKey, Math.max(prev, at));
		if (fileCwdExisted) {
			let existing = existingTestCwdsByState.get(state);
			if (!existing) {
				existing = new Set<string>();
				existingTestCwdsByState.set(state, existing);
			}
			existing.add(fileWorktreeKey);
		}
	}

	if (isPostReviewTestOnlyEdit) {
		state.mutatedFilesThisTurn = true;
		state.skippedTestWarnings = [];
		state.verifiedCommandsSinceLastEdit = [];
		return;
	}

	const matchCandidates = getSelfReviewMatchCandidates(norm, fileWorktreeKey || cwd);
	const isBlockedSensitive =
		config.selfReviewBlockedPatterns.length > 0 &&
		compileSelfReviewBlockedRegexes(config.selfReviewBlockedPatterns).some((re) =>
			matchCandidates.some((candidate) => re.test(candidate)),
		);
	if (isBlockedSensitive || isSecurityTurn || isReviewFile(effectiveTarget, config)) {
		state.mutatedFilesThisTurn = true;
		state.dirtyReviewFiles.add(norm);
		if (options?.source !== "child") {
			state.parentEditedReviewDirty = true;
		}
		if (state.hasCompletedReview) {
			state.postReviewDirtyFiles.add(norm);
		}
		postStartDirtyFilesByState.get(state)?.add(norm);
		state.dirtyReviewMatchCandidates.set(norm, matchCandidates);
		let reviewMeta = reviewFileMetaByState.get(state);
		if (!reviewMeta) {
			reviewMeta = new Map();
			reviewFileMetaByState.set(state, reviewMeta);
		}
		const prevMeta = reviewMeta.get(norm);
		const prevCwdSurvives = Boolean(prevMeta?.cwdKey && existsSync(prevMeta.cwdKey));
		const metaCwdKey = prevCwdSurvives
			? prevMeta!.cwdKey
			: fileCwdExisted
				? fileWorktreeKey
				: (prevMeta?.cwdKey ?? "");
		reviewMeta.set(norm, {
			cwdKey: metaCwdKey,
			lines: Math.max(prevMeta?.lines ?? 0, Math.max(0, changedLines)),
			isSecurityTurn: Boolean(prevMeta?.isSecurityTurn || isSecurityTurn),
			lastEditAt: Math.max(prevMeta?.lastEditAt ?? 0, at),
		});
		lastReviewedMetaByState.delete(state);
		syncDirtyReviewLines(state, reviewMeta);
		state.lastReviewEditAt = Math.max(state.lastReviewEditAt, at);
		state.reviewVerified = false;
		state.verifiedCommandsSinceLastEdit = [];
		state.skippedTestWarnings = [];
		if (at >= state.lastReviewInspectionAt) {
			state.lastReviewInspectionAt = 0;
		}
		const reviewThresholds = getEffectiveReviewThresholds(config);
		if (
			isBlockedSensitive ||
			isSecurityTurn ||
			state.dirtyReviewFiles.size >= reviewThresholds.files ||
			state.dirtyReviewLines >= reviewThresholds.lines
		) {
			state.reviewRequired = true;
		}
	}
}

export function recordFileMutation(
	state: DelegationState,
	config: DelegationConfig,
	filePath: string,
	changedLines: number,
	at: number,
	cwd?: string,
	options?: {
		turnMode?: TurnMode;
		source?: "parent" | "child";
		gitCheckIgnoreRunner?: GitCheckIgnoreRunner;
		gitTrackedRunner?: GitTrackedRunner;
	},
): void {
	const resolved = resolveFileMutationTarget(config, filePath, cwd);
	if (!resolved) return;
	if (resolved.gitIgnoreTarget) {
		const { effectiveRoot, relPath } = resolved.gitIgnoreTarget;
		const runner = options?.gitCheckIgnoreRunner ?? runGitCheckIgnoreBatch;
		try {
			if (runner(effectiveRoot, [relPath]).has(relPath)) return;
		} catch {
			// Fail closed on git check-ignore error/timeout
		}
		if (resolved.ext === ".jsonl") {
			const trackedRunner = options?.gitTrackedRunner ?? runGitTrackedBatch;
			let isTracked = true;
			try {
				isTracked = trackedRunner(effectiveRoot, [relPath]).has(relPath);
			} catch {
				isTracked = true; // Fail closed on git ls-files error/timeout
			}
			if (!isTracked) return;
		}
	}
	applyResolvedFileMutation(state, config, resolved, changedLines, at, cwd, options);
}

export interface FileMutationEntry {
	filePath: string;
	changedLines: number;
	at: number;
	cwd?: string;
	turnMode?: TurnMode;
	source?: "parent" | "child";
}

export function recordFileMutations(
	state: DelegationState,
	config: DelegationConfig,
	mutations: readonly FileMutationEntry[],
	options?: { gitCheckIgnoreRunner?: GitCheckIgnoreRunner; gitTrackedRunner?: GitTrackedRunner },
): void {
	if (mutations.length === 0) return;
	const resolvedList: Array<{ entry: FileMutationEntry; resolved: ResolvedFileMutation }> = [];
	const pathsByRoot = new Map<string, Set<string>>();
	for (const entry of mutations) {
		const resolved = resolveFileMutationTarget(config, entry.filePath, entry.cwd);
		if (!resolved) continue;
		resolvedList.push({ entry, resolved });
		if (resolved.gitIgnoreTarget) {
			let set = pathsByRoot.get(resolved.gitIgnoreTarget.effectiveRoot);
			if (!set) {
				set = new Set<string>();
				pathsByRoot.set(resolved.gitIgnoreTarget.effectiveRoot, set);
			}
			set.add(resolved.gitIgnoreTarget.relPath);
		}
	}
	const ignoredKeys = new Set<string>();
	const runner = options?.gitCheckIgnoreRunner ?? runGitCheckIgnoreBatch;
	for (const [effectiveRoot, relSet] of pathsByRoot) {
		try {
			const ignored = runner(effectiveRoot, Array.from(relSet));
			for (const relPath of ignored) {
				ignoredKeys.add(`${effectiveRoot}\0${relPath}`);
			}
		} catch {
			// Fail closed on git check-ignore error/timeout
		}
	}
	const jsonlPathsByRoot = new Map<string, Set<string>>();
	for (const { resolved } of resolvedList) {
		if (resolved.ext !== ".jsonl" || !resolved.gitIgnoreTarget) continue;
		const { effectiveRoot, relPath } = resolved.gitIgnoreTarget;
		const key = `${effectiveRoot}\0${relPath}`;
		if (ignoredKeys.has(key)) continue;
		let set = jsonlPathsByRoot.get(effectiveRoot);
		if (!set) {
			set = new Set<string>();
			jsonlPathsByRoot.set(effectiveRoot, set);
		}
		set.add(relPath);
	}
	const trackedJsonlKeys = new Set<string>();
	const trackedRunner = options?.gitTrackedRunner ?? runGitTrackedBatch;
	for (const [effectiveRoot, relSet] of jsonlPathsByRoot) {
		const relList = Array.from(relSet);
		try {
			const tracked = trackedRunner(effectiveRoot, relList);
			for (const relPath of tracked) {
				trackedJsonlKeys.add(`${effectiveRoot}\0${relPath}`);
			}
		} catch {
			// Fail closed on git ls-files error/timeout: treat as tracked
			for (const relPath of relList) {
				trackedJsonlKeys.add(`${effectiveRoot}\0${relPath}`);
			}
		}
	}
	for (const { entry, resolved } of resolvedList) {
		if (resolved.gitIgnoreTarget) {
			const key = `${resolved.gitIgnoreTarget.effectiveRoot}\0${resolved.gitIgnoreTarget.relPath}`;
			if (ignoredKeys.has(key)) continue;
			if (resolved.ext === ".jsonl" && !trackedJsonlKeys.has(key)) continue;
		}
		applyResolvedFileMutation(state, config, resolved, entry.changedLines, entry.at, entry.cwd, {
			...(entry.turnMode ? { turnMode: entry.turnMode } : {}),
			...(entry.source ? { source: entry.source } : {}),
		});
	}
}

export function recordReviewInspection(state: DelegationState, at: number): void {
	state.lastReviewInspectionAt = Math.max(state.lastReviewInspectionAt, at);
}

const compiledBlockedRegexesByArray = new WeakMap<
	readonly string[],
	{ snapshot: string; regexes: RegExp[] }
>();
const compiledBlockedRegexesByKey = new Map<string, RegExp[]>();
const MAX_BLOCKED_REGEX_CACHE_ENTRIES = 32;

function compileSelfReviewBlockedRegexes(patterns: readonly string[]): RegExp[] {
	if (patterns.length === 0) return [];
	const snapshot = patterns.join("\0");
	const cachedArr = compiledBlockedRegexesByArray.get(patterns);
	if (cachedArr && cachedArr.snapshot === snapshot) {
		return cachedArr.regexes;
	}
	let regexes = compiledBlockedRegexesByKey.get(snapshot);
	if (!regexes) {
		regexes = patterns.map((pattern) =>
			globToRegExp(pattern.replace(/\\/g, "/"), { separator: "/", caseInsensitive: true }),
		);
		if (compiledBlockedRegexesByKey.size >= MAX_BLOCKED_REGEX_CACHE_ENTRIES) {
			const oldestKey = compiledBlockedRegexesByKey.keys().next().value;
			if (oldestKey !== undefined) compiledBlockedRegexesByKey.delete(oldestKey);
		}
		compiledBlockedRegexesByKey.set(snapshot, regexes);
	}
	compiledBlockedRegexesByArray.set(patterns, { snapshot, regexes });
	return regexes;
}

const compiledIgnoredArtifactRegexesByArray = new WeakMap<
	readonly string[],
	{ snapshot: string; regexes: RegExp[] }
>();
const compiledIgnoredArtifactRegexesByKey = new Map<string, RegExp[]>();

function normalizeArtifactPattern(pattern: string): string {
	let p = pattern.trim().replace(/\\/g, "/");
	if (!p) return "";
	if (p.startsWith("/")) {
		p = p.slice(1);
	} else if (!p.startsWith("**/") && (p.endsWith("/") || !p.includes("/"))) {
		p = `**/${p}`;
	}
	if (p.endsWith("/")) {
		p = `${p}**`;
	}
	return p;
}

function compileIgnoredArtifactRegexes(patterns: readonly string[]): RegExp[] {
	if (patterns.length === 0) return [];
	const snapshot = patterns.join("\0");
	const cachedArr = compiledIgnoredArtifactRegexesByArray.get(patterns);
	if (cachedArr && cachedArr.snapshot === snapshot) {
		return cachedArr.regexes;
	}
	let regexes = compiledIgnoredArtifactRegexesByKey.get(snapshot);
	if (!regexes) {
		regexes = [];
		for (const rawPattern of patterns) {
			const normalized = normalizeArtifactPattern(rawPattern);
			if (!normalized) continue;
			regexes.push(globToRegExp(normalized, { separator: "/", caseInsensitive: true }));
		}
		if (compiledIgnoredArtifactRegexesByKey.size >= MAX_BLOCKED_REGEX_CACHE_ENTRIES) {
			const oldestKey = compiledIgnoredArtifactRegexesByKey.keys().next().value;
			if (oldestKey !== undefined) compiledIgnoredArtifactRegexesByKey.delete(oldestKey);
		}
		compiledIgnoredArtifactRegexesByKey.set(snapshot, regexes);
	}
	compiledIgnoredArtifactRegexesByArray.set(patterns, { snapshot, regexes });
	return regexes;
}

export function isIgnoredArtifactPath(
	filePath: string,
	config: DelegationConfig = DEFAULT_DELEGATION_CONFIG,
	cwd?: string,
): boolean {
	const patterns = config.ignoredArtifactPatterns;
	if (!patterns || patterns.length === 0) return false;
	const norm = normalizeFilePath(filePath, cwd);
	if (!norm) return false;
	const regexes = compileIgnoredArtifactRegexes(patterns);
	if (regexes.length === 0) return false;
	const candidates = getSelfReviewMatchCandidates(norm, cwd);
	if (
		config.selfReviewBlockedPatterns &&
		config.selfReviewBlockedPatterns.length > 0 &&
		compileSelfReviewBlockedRegexes(config.selfReviewBlockedPatterns).some((re) =>
			candidates.some((candidate) => re.test(candidate)),
		)
	) {
		return false;
	}
	return regexes.some((re) => candidates.some((candidate) => re.test(candidate)));
}

function findBlockedSelfReviewFiles(
	dirtyFiles: ReadonlySet<string>,
	patterns: readonly string[],
	matchCandidates?: ReadonlyMap<string, string[]>,
): string[] {
	if (dirtyFiles.size === 0 || patterns.length === 0) return [];
	const regexes = compileSelfReviewBlockedRegexes(patterns);
	const matched: string[] = [];
	for (const filePath of dirtyFiles) {
		const candidates = matchCandidates?.get(filePath) ?? [filePath.replace(/\\/g, "/")];
		if (regexes.some((re) => candidates.some((candidate) => re.test(candidate)))) {
			matched.push(candidates[0] ?? filePath);
		}
	}
	return matched;
}

export function recordMainModelReview(
	state: DelegationState,
	input: unknown,
	now: number,
	config: DelegationConfig = DEFAULT_DELEGATION_CONFIG,
): MainModelReviewResult {
	if (!isRecord(input)) {
		return {
			ok: false,
			error: `${RECORD_REVIEW_TOOL} requires an object with verdict, scope, and summary.`,
		};
	}

	const verdict = input.verdict;
	if (typeof verdict !== "string" || !(MAIN_REVIEW_VERDICTS as readonly string[]).includes(verdict)) {
		return {
			ok: false,
			error: `Invalid verdict "${String(verdict ?? "")}"; expected one of: ${MAIN_REVIEW_VERDICTS.join(", ")}.`,
		};
	}

	const scope = typeof input.scope === "string" ? input.scope.trim() : "";
	if (!scope) {
		return {
			ok: false,
			error: `${RECORD_REVIEW_TOOL} requires a non-empty scope describing the inspected diff or files.`,
		};
	}

	const summary = typeof input.summary === "string" ? input.summary.trim() : "";
	if (!summary) {
		return {
			ok: false,
			error: `${RECORD_REVIEW_TOOL} requires a non-empty summary of findings or clean review confirmation.`,
		};
	}

	let inspectedPaths: string[] | undefined;
	if (input.inspectedPaths !== undefined) {
		if (!Array.isArray(input.inspectedPaths)) {
			return {
				ok: false,
				error: "inspectedPaths must be an array of non-empty strings when provided.",
			};
		}
		inspectedPaths = [];
		for (const item of input.inspectedPaths) {
			if (typeof item !== "string" || !item.trim()) {
				return {
					ok: false,
					error: "inspectedPaths entries must be non-empty strings.",
				};
			}
			inspectedPaths.push(item.trim());
		}
	}

	pruneDeletedDirtyTestCwds(state, config);

	const ledgerOpenSummary = summarizeOpenFindings(state.reviewFindings, state.reviewChangeKey);
	if (ledgerOpenSummary) {
		state.reviewFindingsBlocking = true;
		if (state.lastReviewFindingsSummary !== DEGRADED_REVIEW_REPORT_SUMMARY) {
			state.lastReviewFindingsSummary = ledgerOpenSummary;
		}
	}
	if (
		ledgerOpenSummary ||
		(state.reviewFindingsBlocking && state.lastReviewFindingsSummary !== DEGRADED_REVIEW_REPORT_SUMMARY)
	) {
		const findingsNote = (ledgerOpenSummary ?? state.lastReviewFindingsSummary)
			? ` (${ledgerOpenSummary ?? state.lastReviewFindingsSummary})`
			: "";
		return {
			ok: false,
			error:
				`${RECORD_REVIEW_TOOL} cannot clear blocking findings from an independent reviewer${findingsNote}. Fix the reported findings via subagent({ role: "coder", task: "..." }) and run an independent delta re-review with subagent({ role: "reviewer", task: "..." }) or subagent({ role: "security-reviewer", task: "..." }).`,
		};
	}

	if (state.turnMode === "security" || state.securitySensitiveDirty) {
		return {
			ok: false,
			error:
				`${RECORD_REVIEW_TOOL} is not permitted ${state.turnMode === "security" ? "in 'security' task mode" : "after edits made during a 'security' turn"}. Dispatch an isolated subagent({ role: "security-reviewer", task: "..." }) instead (or ask the user to run /gate override <reason> if explicitly bypassing).`,
		};
	}

	const blockedFiles = findBlockedSelfReviewFiles(
		state.dirtyReviewFiles,
		config.selfReviewBlockedPatterns,
		state.dirtyReviewMatchCandidates,
	);
	if (blockedFiles.length > 0) {
		const listed = blockedFiles.slice(0, 3).join(", ");
		const extra = blockedFiles.length > 3 ? ` (+${blockedFiles.length - 3} more)` : "";
		return {
			ok: false,
			error:
				`${RECORD_REVIEW_TOOL} is not permitted for sensitive path(s) (${listed}${extra}) matching selfReviewBlockedPatterns. Dispatch an isolated subagent({ role: "security-reviewer", task: "..." }) instead (or ask the user to run /gate override <reason> if explicitly bypassing).`,
		};
	}

	const reviewThresholds = getEffectiveReviewThresholds(config);
	const reviewTriggered =
		state.dirtyReviewFiles.size >= reviewThresholds.files ||
		state.dirtyReviewLines >= reviewThresholds.lines;
	if (state.parentEditedReviewDirty && reviewTriggered && isRoleEnabled(config, "reviewer")) {
		return {
			ok: false,
			error:
				`${RECORD_REVIEW_TOOL} is not permitted on parent-edited diffs once the review gate triggers (${state.dirtyReviewFiles.size} file(s), ${state.dirtyReviewLines} changed line(s); threshold: ${reviewThresholds.files} file(s) or ${reviewThresholds.lines} line(s)). Dispatch an isolated subagent({ role: "reviewer", task: "..." }) (or "security-reviewer" for security-sensitive diffs) instead (or ask the user to run /gate override <reason> if explicitly bypassing).`,
		};
	}

	if (state.dirtyReviewFiles.size > config.selfReviewMaxFiles) {
		return {
			ok: false,
			error:
				`${RECORD_REVIEW_TOOL} is limited to <= ${config.selfReviewMaxFiles} dirty review-relevant file(s) (got ${state.dirtyReviewFiles.size}). Dispatch an isolated subagent({ role: "reviewer", task: "..." }) (or "security-reviewer" for high-risk diffs) instead (or ask the user to run /gate override <reason> if explicitly bypassing).`,
		};
	}

	if (state.dirtyReviewLines > config.selfReviewMaxLines) {
		return {
			ok: false,
			error:
				`${RECORD_REVIEW_TOOL} is limited to <= ${config.selfReviewMaxLines} changed line(s) (got ${state.dirtyReviewLines}). Dispatch an isolated subagent({ role: "reviewer", task: "..." }) (or "security-reviewer" for high-risk diffs) instead (or ask the user to run /gate override <reason> if explicitly bypassing).`,
		};
	}

	if (
		state.lastReviewEditAt > 0 &&
		(state.lastReviewInspectionAt <= 0 || state.lastReviewInspectionAt < state.lastReviewEditAt)
	) {
		return {
			ok: false,
			error:
				"Post-edit inspection evidence is missing or stale. Inspect the current changes (e.g. run `git diff` / `git show` or `read` the modified files) before calling orchestrator_record_review.",
		};
	}

	const typedVerdict = verdict as MainReviewVerdict;
	const review: MainModelReviewRecord = {
		verdict: typedVerdict,
		scope,
		summary,
		...(inspectedPaths && inspectedPaths.length > 0 ? { inspectedPaths } : {}),
		recordedAt: now,
	};
	state.lastMainReview = review;
	state.reviewVerified = typedVerdict === "pass" || typedVerdict === "accepted_with_notes";
	state.hasCompletedReview = true;
	state.postReviewDirtyFiles.clear();
	if (state.reviewVerified) {
		state.reviewFindingsBlocking = false;
		state.lastReviewFindingsSummary = undefined;
		lastBlockingReviewSettledAtByState.delete(state);
		rebaseCleanReviewDelta(state);
	}
	return { ok: true, review };
}

export function normalizeWorktreeCwd(cwd?: string): string {
	if (!cwd || cwd.trim().length === 0) return "";
	const resolved = path.resolve(cwd.trim());
	if (!existsSync(resolved)) {
		return resolved;
	}
	const canonical = safeRealpath(resolved) ?? resolved;
	let dir = canonical;
	while (true) {
		if (existsSync(path.join(dir, ".git"))) {
			return dir;
		}
		const parent = path.dirname(dir);
		if (parent === dir) break;
		dir = parent;
	}
	return canonical;
}

export function armTestsGateFailSafe(state: DelegationState, at: number, cwd?: string): void {
	state.testsRequired = true;
	state.testsVerified = false;
	state.mutatedFilesThisTurn = true;
	state.lastCodeEditAt = Math.max(state.lastCodeEditAt, at);
	const cwdKey = normalizeWorktreeCwd(cwd);
	const prev = state.dirtyTestCwds.get(cwdKey) ?? 0;
	state.dirtyTestCwds.set(cwdKey, Math.max(prev, at));
	if (cwdKey && existsSync(cwdKey)) {
		let existing = existingTestCwdsByState.get(state);
		if (!existing) {
			existing = new Set<string>();
			existingTestCwdsByState.set(state, existing);
		}
		existing.add(cwdKey);
	}
}

export function recordPassedCommand(
	state: DelegationState,
	config: DelegationConfig,
	command: string,
	at: number,
	projectVerifyCmd?: string | null,
	cwd?: string,
	output?: string,
	skippedCount?: number,
): boolean {
	if (!state.testsRequired) return false;
	if (!isVerifyCommand(command, config, projectVerifyCmd)) return false;

	pruneDeletedDirtyTestCwds(state, config);

	const cdTarget = extractLeadingCdTarget(command, cwd);
	const effectiveCwd = cdTarget ? cdTarget.targetDir : cwd;
	const cwdKey = normalizeWorktreeCwd(effectiveCwd);
	if (cwdKey) {
		if (state.dirtyTestCwds.has(cwdKey)) {
			const editAt = state.dirtyTestCwds.get(cwdKey)!;
			if (at < editAt) return false;
			state.dirtyTestCwds.delete(cwdKey);
		} else if (state.dirtyTestCwds.size === 0 && at < state.lastCodeEditAt) {
			return false;
		}
		if (state.dirtyTestCwds.has("")) {
			const unknownEditAt = state.dirtyTestCwds.get("")!;
			if (at >= unknownEditAt) {
				state.dirtyTestCwds.delete("");
			}
		}
	} else {
		if (state.dirtyTestCwds.has("")) {
			const editAt = state.dirtyTestCwds.get("")!;
			if (at < editAt) return false;
			state.dirtyTestCwds.delete("");
		} else if (state.dirtyTestCwds.size === 0 && at < state.lastCodeEditAt) {
			return false;
		}
	}
	const normalizedCmd = command.trim();
	if (
		normalizedCmd &&
		!state.verifiedCommandsSinceLastEdit.includes(normalizedCmd) &&
		state.verifiedCommandsSinceLastEdit.length < 8
	) {
		state.verifiedCommandsSinceLastEdit.push(normalizedCmd);
	}
	const resolvedSkippedCount =
		typeof skippedCount === "number" && Number.isFinite(skippedCount) && skippedCount > 0
			? Math.floor(skippedCount)
			: typeof output === "string" && output.trim()
				? extractNonZeroSkippedTestCount(output)
				: null;
	if (resolvedSkippedCount !== null) {
		const warning = normalizedCmd
			? `${normalizedCmd}: ${resolvedSkippedCount} skipped`
			: `${resolvedSkippedCount} skipped`;
		if (
			!state.skippedTestWarnings.includes(warning) &&
			state.skippedTestWarnings.length < 8
		) {
			state.skippedTestWarnings.push(warning);
		}
	}
	state.testsVerified = state.testsVerified || state.dirtyTestCwds.size === 0;
	return state.testsVerified;
}

const DEGRADED_REVIEW_REPORT_SUMMARY = "reviewer completed without a parseable subagent-report";

function recordChildSettledInternal(
	state: DelegationState,
	config: DelegationConfig,
	payload: RunSettledPayload,
	projectVerifyCmd?: string | null,
	fallbackCwd?: string,
	options?: {
		gitCheckIgnoreRunner?: GitCheckIgnoreRunner;
		branchEntries?: readonly unknown[];
		strict?: StrictDelegationSettlementOptions;
	},
): StrictReviewFindingsResult | undefined {
	const settledRunId = hasNonEmptyString(payload.runId) ? payload.runId.trim() : "";
	const reportedRole = typeof payload.role === "string" ? normalizeRoleName(payload.role) : "";
	const strictOptions = options?.strict;
	const strictPinnedRole =
		strictOptions?.provenance && typeof strictOptions.provenance.role === "string"
			? normalizeRoleName(strictOptions.provenance.role)
			: "";
	const settledRole = reportedRole || strictPinnedRole;
	let strictResult: StrictReviewFindingsResult | undefined;
	// Reject duplicate delivery of an already-completed review settlement before
	// consuming bindings or mutating review state, including after branch switches.
	if (settledRunId && hasSettledReviewRun(state, settledRunId)) return undefined;
	let reviewVerifiedSuccessfully = false;
	let settledTurnMode: TurnMode | undefined;
	let removedLiveReview = false;
	let settledReviewChangeKey: string | undefined;
	if (hasNonEmptyString(payload.runId)) {
		const id = payload.runId.trim();
		const liveChangeKeys = liveReviewChangeKeysByState.get(state);
		if (liveChangeKeys) {
			settledReviewChangeKey = liveChangeKeys.get(id);
			liveChangeKeys.delete(id);
		}
		removedLiveReview = state.liveReviewRuns.delete(id);
		liveReviewCwdsByState.get(state)?.delete(id);
		if (!state.runLineage.has(id)) {
			state.runLineage.set(id, id);
		}
		if (hasNonEmptyString(payload.role) && !state.runRoles.has(id)) {
			state.runRoles.set(id, normalizeRoleName(payload.role));
		}
		const rootId = state.runLineage.get(id) ?? id;
		settledTurnMode = state.runTurnModes.get(id) ?? state.runTurnModes.get(rootId);
	}
	const summary = payload.activitySummary;
	const missingTerminalWorktree =
		(payload.status === "cancelled" || payload.status === "failed") &&
		hasNonEmptyString(payload.cwd) &&
		!existsSync(path.resolve(payload.cwd.trim()));
	if (summary) {
		const editCwd = payload.cwd ?? fallbackCwd;
		const cwdKey = normalizeWorktreeCwd(editCwd);
		const mutationBatch: FileMutationEntry[] = [];
		for (const edit of summary.editedFiles) {
			if (missingTerminalWorktree) {
				const norm = normalizeFilePath(edit.path, editCwd);
				const fileWorktreeKey = resolveFileWorktreeKey(norm, cwdKey);
				if (!fileWorktreeKey || !existsSync(fileWorktreeKey)) {
					continue;
				}
			}
			const editAt = edit.lastEditAt ?? summary.lastEditAt ?? payload.finishedAt;
			mutationBatch.push({
				filePath: edit.path,
				changedLines: edit.changedLines,
				at: editAt,
				cwd: editCwd,
				...(settledTurnMode ? { turnMode: settledTurnMode } : {}),
				source: "child",
			});
		}
		recordFileMutations(state, config, mutationBatch, options);
		if (!missingTerminalWorktree) {
			for (const cmd of summary.passedCommands) {
				recordPassedCommand(state, config, cmd.command, cmd.at, projectVerifyCmd, editCwd, undefined, cmd.skippedCount);
			}
		}
	}

	if (!removedLiveReview && REVIEW_ROLES.has(settledRole)) {
		const settledCwdKey = hasNonEmptyString(payload.cwd) ? normalizeWorktreeCwd(payload.cwd) : undefined;
		const pendingCwds = pendingReviewCwdsByState.get(state);
		let matchedPendingKey: string | undefined;
		if (settledCwdKey && pendingCwds) {
			for (const [tcId, pendingRole] of state.pendingReviewDispatches) {
				if (pendingRole === settledRole && pendingCwds.get(tcId)?.has(settledCwdKey)) {
					matchedPendingKey = tcId;
					break;
				}
			}
		}
		if (!matchedPendingKey) {
			for (const [tcId, pendingRole] of state.pendingReviewDispatches) {
				if (pendingRole !== settledRole) continue;
				const taggedCwds = pendingCwds?.get(tcId);
				if (settledCwdKey && taggedCwds && taggedCwds.size > 0) continue;
				matchedPendingKey = tcId;
				break;
			}
		}
		if (matchedPendingKey) {
			if (settledCwdKey && pendingCwds) {
				const entryCwds = pendingCwds.get(matchedPendingKey);
				if (entryCwds && entryCwds.size > 1 && entryCwds.has(settledCwdKey)) {
					entryCwds.delete(settledCwdKey);
				} else {
					deletePendingReviewDispatch(state, matchedPendingKey);
				}
			} else {
				deletePendingReviewDispatch(state, matchedPendingKey);
			}
		}
	}
	if (
		payload.status === "completed" &&
		(settledRole === "reviewer" || settledRole === "security-reviewer")
	) {
		pruneDeletedDirtyTestCwds(state, config);
		const reviewerCwdKey = hasNonEmptyString(payload.cwd) ? normalizeWorktreeCwd(payload.cwd) : "";
		const lastReviewed = lastReviewedMetaByState.get(state);
		let matchesDirtyScope = true;
		if (reviewerCwdKey) {
			const reviewMeta = reviewFileMetaByState.get(state);
			const dirtyCwdKeys = new Set<string>();
			if (reviewMeta) {
				for (const norm of state.dirtyReviewFiles) {
					const meta = reviewMeta.get(norm);
					if (meta?.cwdKey) dirtyCwdKeys.add(meta.cwdKey);
				}
			}
			if (dirtyCwdKeys.size > 0) {
				matchesDirtyScope = dirtyCwdKeys.has(reviewerCwdKey);
			} else if (lastReviewed && lastReviewed.meta.size > 0) {
				const lastReviewedCwdKeys = new Set<string>();
				for (const meta of lastReviewed.meta.values()) {
					if (meta.cwdKey) lastReviewedCwdKeys.add(meta.cwdKey);
				}
				if (lastReviewedCwdKeys.size > 0) {
					matchesDirtyScope = lastReviewedCwdKeys.has(reviewerCwdKey);
				} else if (hasNonEmptyString(fallbackCwd)) {
					matchesDirtyScope = reviewerCwdKey === normalizeWorktreeCwd(fallbackCwd);
				}
			} else if (hasNonEmptyString(fallbackCwd)) {
				matchesDirtyScope = reviewerCwdKey === normalizeWorktreeCwd(fallbackCwd);
			}
		}
		const startedAt = payload.startedAt ?? payload.finishedAt;
		if (matchesDirtyScope) {
			const requiresSecurityReviewer =
				state.securitySensitiveDirty ||
				state.turnMode === "security" ||
				findBlockedSelfReviewFiles(
					state.dirtyReviewFiles,
					config.selfReviewBlockedPatterns,
					state.dirtyReviewMatchCandidates,
				).length > 0;
			const unresolvedList = Array.isArray(payload.report?.unresolved)
				? payload.report!.unresolved.filter(
						(item): item is string => typeof item === "string" && item.trim().length > 0,
					)
				: [];
			const missingReport = !payload.report;
			const hasBlockingReport = missingReport || payload.report!.status !== "ok";
			if (hasBlockingReport) {
				const hasDirtyOrJustReviewed =
					state.dirtyReviewFiles.size > 0 || Boolean(lastReviewed && lastReviewed.meta.size > 0);
				if (startedAt >= state.lastReviewEditAt && hasDirtyOrJustReviewed) {
					if (state.dirtyReviewFiles.size === 0 && lastReviewed && lastReviewed.meta.size > 0) {
						const restoredMeta = new Map<
							string,
							{ cwdKey: string; lines: number; isSecurityTurn: boolean; lastEditAt: number }
						>();
						for (const [norm, meta] of lastReviewed.meta.entries()) {
							state.dirtyReviewFiles.add(norm);
							restoredMeta.set(norm, { ...meta });
							const candidates = lastReviewed.matchCandidates.get(norm);
							if (candidates) {
								state.dirtyReviewMatchCandidates.set(norm, [...candidates]);
							}
						}
						reviewFileMetaByState.set(state, restoredMeta);
						syncDirtyReviewLines(state, restoredMeta);
						state.parentEditedReviewDirty = lastReviewed.parentEditedReviewDirty;
						if (lastReviewed.securitySensitiveDirty) {
							state.securitySensitiveDirty = true;
						}
						state.reviewRequired = true;
						lastReviewedMetaByState.delete(state);
					}
					state.reviewVerified = false;
					state.reviewFindingsBlocking = true;
					const prevBlockingSettledAt = lastBlockingReviewSettledAtByState.get(state) ?? 0;
					lastBlockingReviewSettledAtByState.set(state, Math.max(prevBlockingSettledAt, payload.finishedAt));
					if (missingReport) {
						state.lastReviewFindingsSummary = DEGRADED_REVIEW_REPORT_SUMMARY;
					} else {
						const rawSummary =
							unresolvedList.length > 0
								? unresolvedList.join("; ")
								: typeof payload.report?.summary === "string"
									? payload.report.summary.trim()
									: "";
						const safeSummary = redactSecrets(rawSummary);
						state.lastReviewFindingsSummary =
							safeSummary.length > 300
								? `${safeSummary.slice(0, 297)}...`
								: safeSummary || `status: ${payload.report!.status}`;
					}
					state.hasCompletedReview = true;
					state.postReviewDirtyFiles.clear();
					postStartDirtyFilesByState.delete(state);
				}
			} else if (!requiresSecurityReviewer || settledRole === "security-reviewer") {
				const lastBlockingSettledAt = lastBlockingReviewSettledAtByState.get(state);
				const blockedByPriorSibling =
					state.reviewFindingsBlocking &&
					lastBlockingSettledAt !== undefined &&
					startedAt < lastBlockingSettledAt;
				if (blockedByPriorSibling) {
					state.hasCompletedReview = true;
				} else if (startedAt >= state.lastReviewEditAt) {
					state.reviewVerified = true;
					reviewVerifiedSuccessfully = true;
					state.reviewFindingsBlocking = false;
					state.lastReviewFindingsSummary = undefined;
					lastBlockingReviewSettledAtByState.delete(state);
					state.hasCompletedReview = true;
					state.postReviewDirtyFiles.clear();
					if (settledRole === "security-reviewer") {
						state.securitySensitiveDirty = false;
					}
					rebaseCleanReviewDelta(state);
				} else {
					state.reviewVerified = false;
					state.reviewFindingsBlocking = false;
					state.lastReviewFindingsSummary = undefined;
					lastBlockingReviewSettledAtByState.delete(state);
					state.hasCompletedReview = true;
					state.reviewRequired = true;
					const reviewMeta = reviewFileMetaByState.get(state);
					const postStartFiles = new Set<string>();
					if (reviewMeta) {
						let hasSecurityTurnRemaining = false;
						for (const [norm, meta] of reviewMeta.entries()) {
							if (meta.lastEditAt > startedAt) {
								postStartFiles.add(norm);
								if (meta.isSecurityTurn) {
									hasSecurityTurnRemaining = true;
								}
							} else {
								reviewMeta.delete(norm);
								state.dirtyReviewFiles.delete(norm);
								state.dirtyReviewMatchCandidates.delete(norm);
							}
						}
						syncDirtyReviewLines(state, reviewMeta);
						if (settledRole === "security-reviewer") {
							state.securitySensitiveDirty = hasSecurityTurnRemaining;
						}
					}
					state.postReviewDirtyFiles.clear();
					for (const norm of postStartFiles) {
						state.postReviewDirtyFiles.add(norm);
					}
					if (postStartFiles.size > 0) {
						postStartDirtyFilesByState.set(state, postStartFiles);
					} else {
						postStartDirtyFilesByState.delete(state);
					}
				}
			}
		}
	}
	if (payload.status === "completed" && REVIEW_ROLES.has(settledRole)) {
		const reviewCwd = typeof payload.cwd === "string" && payload.cwd.trim() ? payload.cwd : fallbackCwd;
		// Refresh the active change identity at the boundary so a branch switch
		// moves the gate to the current change instead of old findings, and
		// restore that destination change's persisted ledger before settlement.
		const fallbackKey = fallbackCwd ? reviewChangeKeyFor(fallbackCwd) : "";
		const activeKeyChanged = Boolean(fallbackKey && fallbackKey !== state.reviewChangeKey);
		if (activeKeyChanged) state.reviewChangeKey = fallbackKey;
		if (!state.reviewChangeKey && fallbackKey) state.reviewChangeKey = fallbackKey;
		if (options?.branchEntries && state.reviewChangeKey) {
			try {
				const key = state.reviewChangeKey;
				const restored = restoreReviewFindings(options.branchEntries, key);
				const merged = new Map<string, ReviewFindingRecord>();
				for (const finding of state.reviewFindings) {
					if (finding.changeKey === key) merged.set(finding.id, finding);
				}
				for (const finding of restored) {
					const existing = merged.get(finding.id);
					if (!existing || finding.updatedAt >= existing.updatedAt) merged.set(finding.id, finding);
				}
				state.reviewFindings = [
					...state.reviewFindings.filter((finding) => finding.changeKey !== key),
					...merged.values(),
				];
			} catch {
				// Keep the in-memory ledger when branch entries cannot be read.
			}
		}
		if (activeKeyChanged || (options?.branchEntries && state.reviewChangeKey)) {
			const nextSummary = summarizeOpenFindings(state.reviewFindings, state.reviewChangeKey);
			if (nextSummary) {
				state.reviewFindingsBlocking = true;
				state.reviewVerified = false;
				state.lastReviewFindingsSummary = nextSummary;
			} else {
				state.reviewFindingsBlocking = false;
				state.lastReviewFindingsSummary = undefined;
			}
		}
		// Pin each review to the change identity captured at dispatch/start.
		const reviewKey = settledReviewChangeKey || reviewChangeKeyFor(reviewCwd);
		if (!state.reviewChangeKey && reviewKey) state.reviewChangeKey = reviewKey;
		const mergeKey = reviewKey || state.reviewChangeKey;
		const revision =
			payload.report?.revision?.trim() ||
			reviewRevision(reviewCwd) ||
			payload.runId ||
			"unknown";
		const hadOpenBlockingBeforeMerge = Boolean(
			summarizeOpenFindings(state.reviewFindings, mergeKey),
		);
		// Record every completed review for its change, even when this session
		// authored none of the diff and holds no session-tracked dirty state.
		if (strictOptions) {
			strictResult = mergeStrictReviewFindings(state.reviewFindings, payload.report, {
				changeKey: mergeKey,
				candidateId: strictOptions.candidateId,
				provenance: strictOptions.provenance,
				revision: strictOptions.revision ?? revision,
				now: payload.finishedAt,
				runId: payload.runId,
				settlementStatus: payload.status,
				settledRole,
				reportComplete: strictOptions.reportComplete,
				timedOut: strictOptions.timedOut,
				truncated: strictOptions.truncated,
				unavailable: strictOptions.unavailable,
				attempt: strictOptions.attempt,
				maxAttempts: strictOptions.maxAttempts,
				attemptCapExhausted: strictOptions.attemptCapExhausted,
				userAcceptedFindingIds: strictOptions.userAcceptedFindingIds,
				userAcceptanceEvidence: strictOptions.userAcceptanceEvidence,
			});
			state.reviewFindings = strictResult.findings;
		} else {
			state.reviewFindings = mergeReviewFindings(state.reviewFindings, payload.report, {
				changeKey: mergeKey,
				revision,
				now: payload.finishedAt,
				runId: payload.runId,
			});
		}
		// A review of a different worktree/change is recorded in the ledger but
		// must never re-key or clear the active change's settlement state.
		if (mergeKey === state.reviewChangeKey) {
			const openSummary = summarizeOpenFindings(state.reviewFindings, state.reviewChangeKey);
			const activeFindings = state.reviewFindings.filter(
				(finding) => finding.changeKey === state.reviewChangeKey,
			);
			if (openSummary) {
				state.reviewFindingsBlocking = true;
				state.reviewVerified = false;
				if (state.lastReviewFindingsSummary !== DEGRADED_REVIEW_REPORT_SUMMARY) {
					state.lastReviewFindingsSummary = openSummary;
				}
			} else if (payload.report?.status === "ok" && activeFindings.length > 0) {
				// The normal review path above already decided reviewVerified
				// (including post-start edits); only clear the ledger's blocking
				// summary here.
				state.reviewFindingsBlocking = false;
				state.lastReviewFindingsSummary = undefined;
				const hasRemediationEvidence = activeFindings.some(
					(finding) =>
						(finding.disposition === "fixed" || finding.disposition === "disproved") &&
						Boolean(finding.supportingEvidence?.trim()),
				);
				// Restoring the persisted ledger above can temporarily re-arm the
				// gate from the previous open finding; after an evidenced successful
				// remediation of this active change with no blockers left, restore the
				// verification granted by the normal review path.
				if (
					reviewVerifiedSuccessfully &&
					mergeKey === state.reviewChangeKey &&
					hadOpenBlockingBeforeMerge &&
					hasRemediationEvidence
				) {
					state.reviewVerified = true;
				}
			}
		}
	}
	if (strictOptions) {
		if (!strictResult) {
			const strictKey =
				state.reviewChangeKey ||
				(typeof payload.cwd === "string" && payload.cwd.trim() ? reviewChangeKeyFor(payload.cwd) : "") ||
				(fallbackCwd ? reviewChangeKeyFor(fallbackCwd) : "");
			strictResult = mergeStrictReviewFindings(state.reviewFindings, payload.report, {
				changeKey: strictKey,
				candidateId: strictOptions.candidateId,
				provenance: strictOptions.provenance,
				revision: strictOptions.revision,
				now: payload.finishedAt,
				runId: payload.runId,
				settlementStatus: payload.status,
				settledRole,
				reportComplete: false,
				timedOut: strictOptions.timedOut,
				truncated: strictOptions.truncated,
				unavailable: strictOptions.unavailable,
				attempt: strictOptions.attempt,
				maxAttempts: strictOptions.maxAttempts,
				attemptCapExhausted: strictOptions.attemptCapExhausted,
				userAcceptedFindingIds: strictOptions.userAcceptedFindingIds,
				userAcceptanceEvidence: strictOptions.userAcceptanceEvidence,
			});
			state.reviewFindings = strictResult.findings;
		}
		state.strictClosureActive = true;
		state.strictClosureBlocking = strictResult.blocking;
		if (strictResult.blocking) {
			state.reviewVerified = false;
			state.reviewFindingsBlocking = true;
			state.lastReviewFindingsSummary =
				summarizeOpenFindings(state.reviewFindings, state.reviewChangeKey) ??
				summarizeOpenFindings(state.reviewFindings, strictResult.changeKey) ??
				strictResult.reason ??
				"strict review closure blocked";
		} else {
			state.reviewFindingsBlocking = false;
			state.lastReviewFindingsSummary = undefined;
			state.reviewVerified = true;
		}
	}
	if (settledRunId && payload.status === "completed" && REVIEW_ROLES.has(settledRole)) {
		markSettledReviewRun(state, settledRunId);
	}
	return strictResult;
}

export function recordChildSettled(
	state: DelegationState,
	config: DelegationConfig,
	payload: RunSettledPayload,
	projectVerifyCmd?: string | null,
	fallbackCwd?: string,
	options?: {
		gitCheckIgnoreRunner?: GitCheckIgnoreRunner;
		branchEntries?: readonly unknown[];
		strict?: StrictDelegationSettlementOptions;
	},
): void {
	recordChildSettledInternal(state, config, payload, projectVerifyCmd, fallbackCwd, options);
}

/** Typed strict settlement API for a later trusted controller. */
export function recordStrictReviewSettlement(
	state: DelegationState,
	config: DelegationConfig,
	payload: RunSettledPayload,
	strict: StrictDelegationSettlementOptions,
	options: {
		projectVerifyCmd?: string | null;
		fallbackCwd?: string;
		branchEntries?: readonly unknown[];
		gitCheckIgnoreRunner?: GitCheckIgnoreRunner;
	} = {},
): StrictReviewFindingsResult {
	const result = recordChildSettledInternal(
		state,
		config,
		payload,
		options.projectVerifyCmd ?? null,
		options.fallbackCwd,
		{
			...(options.gitCheckIgnoreRunner ? { gitCheckIgnoreRunner: options.gitCheckIgnoreRunner } : {}),
			...(options.branchEntries ? { branchEntries: options.branchEntries } : {}),
			strict,
		},
	);
	if (result) return result;
	const changeKey =
		state.reviewChangeKey ||
		(typeof payload.cwd === "string" && payload.cwd.trim() ? reviewChangeKeyFor(payload.cwd) : "");
	const failed = mergeStrictReviewFindings(state.reviewFindings, payload.report, {
		changeKey,
		candidateId: strict.candidateId,
		provenance: strict.provenance,
		now: payload.finishedAt,
		runId: payload.runId,
		settlementStatus: "incomplete",
		reportComplete: false,
	});
	state.reviewFindings = failed.findings;
	state.strictClosureActive = true;
	state.strictClosureBlocking = true;
	state.reviewVerified = false;
	state.reviewFindingsBlocking = true;
	state.lastReviewFindingsSummary =
		summarizeOpenFindings(state.reviewFindings, state.reviewChangeKey) ?? failed.reason ?? "strict review closure blocked";
	return failed;
}

export function clearDirtyState(state: DelegationState): void {
	state.testsRequired = false;
	state.testsVerified = false;
	state.verifiedCommandsSinceLastEdit = [];
	state.skippedTestWarnings = [];
	state.dirtyTestCwds.clear();
	existingTestCwdsByState.delete(state);
	reviewFileMetaByState.delete(state);
	lastReviewedMetaByState.delete(state);
	postStartDirtyFilesByState.delete(state);
	lastBlockingReviewSettledAtByState.delete(state);
	state.reviewRequired = false;
	state.reviewVerified = false;
	state.securitySensitiveDirty = false;
	state.dirtyReviewFiles.clear();
	state.dirtyReviewMatchCandidates.clear();
	state.dirtyReviewLines = 0;
	state.parentEditedReviewDirty = false;
	state.hasCompletedReview = false;
	state.postReviewDirtyFiles.clear();
	state.reviewFindingsBlocking = false;
	state.strictClosureBlocking = false;
	state.lastReviewFindingsSummary = undefined;
	state.lastCodeEditAt = 0;
	state.lastReviewEditAt = 0;
	state.lastReviewInspectionAt = 0;
	state.lastMainReview = null;
}

export interface CompletionGateEvaluation {
	pending: Array<"tests" | "code-review">;
	satisfiablePending: Array<"tests" | "code-review">;
	reason: string;
	disabledRoles: string[];
	blockedByDisabledRoles: boolean;
}

/** Generated review context is bounded independently of the original user task. */
export const REVIEW_PROMPT_GENERATED_MAX_CHARS = 4_000;
const MAX_GENERATED_REVIEW_TASK_CHARS = 3_600;
const MAX_GENERATED_REVIEW_FILES = 8;
const MAX_GENERATED_REVIEW_PATH_CHARS = 220;
const MAX_REVIEW_EVIDENCE_FILES = 12;
const MAX_REVIEW_EVIDENCE_COMMANDS = 6;
const MAX_REVIEW_EVIDENCE_ITEM_CHARS = 200;
const MAX_REVIEW_EVIDENCE_DIFF_STAT_CHARS = 1_000;

function clampGeneratedText(value: string, maxChars: number, label: string): string {
	if (value.length <= maxChars) return value;
	const suffix = `\n... (${label} truncated to ${maxChars} characters)`;
	if (maxChars <= suffix.length) return value.slice(0, Math.max(0, maxChars));
	return `${value.slice(0, maxChars - suffix.length).trimEnd()}${suffix}`;
}

function boundGeneratedPath(value: string, maxChars = MAX_GENERATED_REVIEW_PATH_CHARS): string {
	const clean = value.trim().replace(/\s+/g, " ");
	if (clean.length <= maxChars) return clean;
	return `${clean.slice(0, Math.max(0, maxChars - 3))}...`;
}

function boundGeneratedPathList(files: readonly string[]): string {
	const shown = files.slice(0, MAX_GENERATED_REVIEW_FILES).map((file) => boundGeneratedPath(file));
	const extra = files.length - shown.length;
	return extra > 0 ? `${shown.join(", ")} (+${extra} more)` : shown.join(", ");
}

function boundGeneratedReviewTask(task: string): string {
	return clampGeneratedText(task, MAX_GENERATED_REVIEW_TASK_CHARS, "generated review task");
}

/** Serialize the generated task as a JSON string literal so findings and
 * filenames containing quotes, backslashes, or newlines cannot break out of
 * the quoted `subagent({ task: ... })` suggestion. Bound the serialized
 * literal itself since escaping can expand the text. */
function serializeGeneratedReviewTask(task: string): string {
	const bounded = boundGeneratedReviewTask(task);
	const serialized = JSON.stringify(bounded);
	if (serialized.length <= MAX_GENERATED_REVIEW_TASK_CHARS + 2) return serialized;
	const suffix = "\n... (generated review task truncated to fit prompt budget)";
	let low = 0;
	let high = bounded.length;
	while (low < high) {
		const mid = Math.ceil((low + high) / 2);
		const candidate = JSON.stringify(`${bounded.slice(0, mid).trimEnd()}${suffix}`);
		if (candidate.length <= MAX_GENERATED_REVIEW_TASK_CHARS + 2) low = mid;
		else high = mid - 1;
	}
	return JSON.stringify(`${bounded.slice(0, low).trimEnd()}${suffix}`);
}

export function evaluateCompletionGate(
	state: DelegationState,
	config: DelegationConfig,
): CompletionGateEvaluation {
	pruneDeletedDirtyTestCwds(state, config);
	const pending: Array<"tests" | "code-review"> = [];
	if (state.testsRequired && !state.testsVerified) pending.push("tests");
	const hasBlockedSensitiveFiles =
		findBlockedSelfReviewFiles(
			state.dirtyReviewFiles,
			config.selfReviewBlockedPatterns,
			state.dirtyReviewMatchCandidates,
		).length > 0;
	const requiresSecurityReviewer =
		state.securitySensitiveDirty ||
		state.turnMode === "security" ||
		hasBlockedSensitiveFiles;
	const reviewTriggered = state.reviewRequired;
	const openFindingSummary = summarizeOpenFindings(state.reviewFindings, state.reviewChangeKey);
	if (openFindingSummary) {
		state.reviewFindingsBlocking = true;
		state.reviewVerified = false;
		if (state.lastReviewFindingsSummary !== DEGRADED_REVIEW_REPORT_SUMMARY) state.lastReviewFindingsSummary = openFindingSummary;
	}
	const hasOpenLedgerFindings = hasUnaccountedBlockingFindings(state.reviewFindings, state.reviewChangeKey);
	const strictActive = state.strictClosureActive === true;
	const strictRequiresReview =
		strictActive &&
		(state.strictClosureBlocking === true ||
			state.reviewFindingsBlocking ||
			hasOpenLedgerFindings ||
			(reviewTriggered && !state.reviewVerified));
	if (
		(config.mode === "enforce" && ((reviewTriggered && !state.reviewVerified) || state.reviewFindingsBlocking || hasOpenLedgerFindings)) ||
		strictRequiresReview
	) {
		pending.push("code-review");
	}
	if (pending.length === 0) {
		return { pending, satisfiablePending: [], reason: "", disabledRoles: [], blockedByDisabledRoles: false };
	}

	const parts: string[] = [];
	const disabledRoles: string[] = [];
	const satisfiablePending: Array<"tests" | "code-review"> = [];
	if (pending.includes("tests")) {
		satisfiablePending.push("tests");
		parts.push(
			isRoleEnabled(config, "coder")
				? 'run verification tests directly via bash (or via subagent({ role: "coder", task: "Run the test suite and report results" }))'
				: "run verification tests directly via bash",
		);
	}
	if (pending.includes("code-review")) {
		const isDegradedReport =
			state.reviewFindingsBlocking &&
			state.lastReviewFindingsSummary === DEGRADED_REVIEW_REPORT_SUMMARY;
		if (state.reviewFindingsBlocking && state.postReviewDirtyFiles.size === 0 && !isDegradedReport) {
			const summaryNote = state.lastReviewFindingsSummary ? ` (${state.lastReviewFindingsSummary})` : "";
			if (isRoleEnabled(config, "coder")) {
				satisfiablePending.push("code-review");
				parts.push(
					`fix the blocking review findings${summaryNote} via subagent({ role: "coder", task: "..." }) and run a delta re-review before settling`,
				);
			} else {
				disabledRoles.push("coder");
				parts.push(
					`blocking review findings remain unresolved${summaryNote}, and role "coder" is disabled (re-enable with /delegation enable coder or ask the user to run /gate override <reason>)`,
				);
			}
		} else {
			const canSelfReview =
				(!state.reviewFindingsBlocking || isDegradedReport) &&
				!requiresSecurityReviewer &&
				state.dirtyReviewFiles.size <= config.selfReviewMaxFiles &&
				state.dirtyReviewLines <= config.selfReviewMaxLines;
			const postStartFilesSet = postStartDirtyFilesByState.get(state);
			const postStartFiles = postStartFilesSet ? Array.from(postStartFilesSet) : [];
			const postStartList = boundGeneratedPathList(postStartFiles);
			const postStartNote =
				postStartFiles.length > 0
					? `source edits occurred after reviewer started: ${postStartList}`
					: "";
			const deltaFiles = Array.from(state.postReviewDirtyFiles);
			const deltaList = boundGeneratedPathList(deltaFiles);
			const blockingNote =
				state.reviewFindingsBlocking && state.lastReviewFindingsSummary
					? ` (${state.lastReviewFindingsSummary})`
					: "";
			const securityTask = serializeGeneratedReviewTask(
				postStartNote
					? postStartNote
					: deltaFiles.length > 0
						? `Verify prior${state.reviewFindingsBlocking ? " blocking" : ""} review findings${blockingNote} are resolved in the delta files: ${deltaList}`
						: "Review the diff for security, correctness, acceptance-criteria-to-file/test mapping, external contract consumers, and verification commands (treat changed files failing lint/test as failing); include spec/ticket paths and pre-existing baseline failures",
			);
			const reviewTask = serializeGeneratedReviewTask(
				postStartNote
					? postStartNote
					: deltaFiles.length > 0
						? `Verify prior${state.reviewFindingsBlocking ? " blocking" : ""} review findings${blockingNote} are resolved in the delta files: ${deltaList}`
						: "Review the diff for bugs, regressions, acceptance-criteria-to-file/test mapping, external contract consumers, and verification commands (treat changed files failing lint/test as failing); include spec/ticket paths and pre-existing baseline failures",
			);
			if (requiresSecurityReviewer) {
				if (isRoleEnabled(config, "security-reviewer")) {
					satisfiablePending.push("code-review");
					parts.push(
						`run an independent security review (${state.dirtyReviewFiles.size} file(s), ${state.dirtyReviewLines} changed line(s)) via subagent({ role: "security-reviewer", task: ${securityTask} })`,
					);
				} else {
					disabledRoles.push("security-reviewer");
					parts.push(
						`role "security-reviewer" is disabled and self-review is not permitted for security-sensitive diffs (${state.dirtyReviewFiles.size} file(s), ${state.dirtyReviewLines} changed line(s)); re-enable with /delegation enable security-reviewer or ask the user to run /gate override <reason>`,
					);
				}
			} else if (isRoleEnabled(config, "reviewer")) {
				satisfiablePending.push("code-review");
				if (state.reviewFindingsBlocking) {
					parts.push(
						`run an independent delta re-review (${state.dirtyReviewFiles.size} file(s), ${state.dirtyReviewLines} changed line(s)) via subagent({ role: "reviewer", task: ${reviewTask} })`,
					);
				} else if (state.parentEditedReviewDirty || !canSelfReview) {
					parts.push(
						`run an independent review (${state.dirtyReviewFiles.size} file(s), ${state.dirtyReviewLines} changed line(s)) via subagent({ role: "reviewer", task: ${reviewTask} })`,
					);
				} else {
					parts.push(
						`inspect the diff and call ${RECORD_REVIEW_TOOL}, or run an independent review (${state.dirtyReviewFiles.size} file(s), ${state.dirtyReviewLines} changed line(s)) via subagent({ role: "reviewer", task: ${reviewTask} })`,
					);
				}
			} else if (canSelfReview) {
				satisfiablePending.push("code-review");
				const postStartSuffix = postStartNote ? ` — ${postStartNote}` : "";
				parts.push(
					`inspect the diff and call ${RECORD_REVIEW_TOOL}${postStartSuffix} (role "reviewer" is disabled; re-enable with /delegation enable reviewer or ask the user to run /gate override <reason>)`,
				);
			} else {
				disabledRoles.push("reviewer");
				if (state.reviewFindingsBlocking) {
					parts.push(
						`role "reviewer" is disabled and self-review cannot clear blocking review findings (${state.dirtyReviewFiles.size} file(s), ${state.dirtyReviewLines} changed line(s)); re-enable with /delegation enable reviewer or ask the user to run /gate override <reason>`,
					);
				} else {
					parts.push(
						`role "reviewer" is disabled and the diff (${state.dirtyReviewFiles.size} file(s), ${state.dirtyReviewLines} changed line(s)) exceeds self-review limits; re-enable with /delegation enable reviewer or ask the user to run /gate override <reason>`,
					);
				}
			}
		}
	}
	return {
		pending,
		satisfiablePending,
		reason: `Delegation completion gate pending [${pending.join(", ")}]: ${parts.join(" and ")}.`,
		disabledRoles,
		blockedByDisabledRoles: satisfiablePending.length === 0,
	};
}

export function formatLiveRunsSettlementMessage(
	liveRunIds: readonly string[],
	pendingGateReason?: string,
): string {
	const ids = liveRunIds.filter((id) => typeof id === "string" && id.trim().length > 0);
	const listed = ids.length > 0 ? ids.join(", ") : "active background worker(s)";
	const base = `Live delegated subagent run(s) are still active (${listed}). Wait for and collect their results with subagent_wait({ id / ids / plan }) or inspect with subagent_status before settling (or grant /gate override <reason> if intentionally leaving them running).`;
	return pendingGateReason ? `${base} ${pendingGateReason}` : base;
}

// --- Formatting ------------------------------------------------------------

export function formatModeDirective(
	turnMode: TurnMode,
	discoveryBudget: number,
	adaptive = false,
	mode: DelegationMode = "warn",
): string {
	if (adaptive) {
		const enforcing = mode === "enforce";
		const prefix = enforcing
			? `Mode: ${turnMode} (direct discovery budget: ${discoveryBudget}; adaptive enforce — caps, gates, and role rules apply).`
			: `Mode: ${turnMode} (direct discovery budget: ${discoveryBudget}; advisory only — model judgment decides).`;
		if (enforcing) {
			switch (turnMode) {
				case "security":
					return `${prefix} Plan/delegate high-risk work to \`coder\`/\`explore\` and run \`security-reviewer\` on the final diff.`;
				case "review":
					return `${prefix} Review small diffs directly within self-review limits; delegate broader review to \`reviewer\` or lookups to \`explore\`.`;
				case "debug":
					return `${prefix} Handle known-file diagnosis directly within the discovery budget; delegate broad search to \`explore\` or test/fix execution to \`coder\`.`;
				case "implement":
					return `${prefix} Direct edits only within enforced caps; delegate multi-file, ambiguous, or high-risk work to \`explore\`/\`coder\` with required review/security.`;
				case "quick-fix":
					return `${prefix} Tiny single-file edits only within enforced caps; delegate to \`coder\` when scope grows.`;
				case "qa":
					return `${prefix} Answer small lookups directly; delegate broad or multi-area discovery to \`explore\`.`;
			}
		}
		switch (turnMode) {
			case "security":
				return `${prefix} For high-risk work, plan/delegate to \`coder\`/\`explore\` and run \`security-reviewer\` on the final diff.`;
			case "review":
				return `${prefix} Review small diffs directly; delegate broader review to \`reviewer\` or lookups to \`explore\` when warranted.`;
			case "debug":
				return `${prefix} Handle known-file diagnosis directly; delegate broad search to \`explore\` or test/fix execution to \`coder\` when warranted.`;
			case "implement":
				return `${prefix} Simple, known-file edits can be direct with proportional verification; consider \`explore\`/\`coder\` for multi-file, ambiguous, or high-risk work.`;
			case "quick-fix":
				return `${prefix} Tiny single-file edits can be direct with proportional verification; delegate to \`coder\` when scope grows.`;
			case "qa":
				return `${prefix} Answer small lookups directly; delegate broad or multi-area discovery to \`explore\` when warranted.`;
		}
	}
	switch (turnMode) {
		case "security":
			return `Mode: security (direct discovery budget: ${discoveryBudget}). Delegate recon/discovery to \`explore\` and implementation to \`coder\`, then run \`security-reviewer\` once on the final diff; avoid broad manual reads or test runs on the parent.`;
		case "review":
			return `Mode: review (direct discovery budget: ${discoveryBudget}). Delegate diff review to \`reviewer\` and broader lookups to \`explore\`; keep parent shell calls read-only.`;
		case "debug":
			return `Mode: debug (direct discovery budget: ${discoveryBudget}). Delegate broad search to \`explore\` and test/repro/fix execution to \`coder\`.`;
		case "implement":
			return `Mode: implement (direct discovery budget: ${discoveryBudget}). Plan on the parent, then delegate discovery to \`explore\` and code/test execution to \`coder\`.`;
		case "quick-fix":
			return `Mode: quick-fix (direct discovery budget: ${discoveryBudget}). Keep tiny single-file edits surgical or delegate to \`coder\`; delegate tests/lint to \`coder\`.`;
		case "qa":
			return `Mode: qa (direct discovery budget: ${discoveryBudget}). Answer directly for small lookups; delegate broad or multi-area codebase discovery to \`explore\`.`;
	}
}

export function formatTurnDirective(state: DelegationState, config: DelegationConfig): string {
	const adaptive = config.adaptiveGuidance === true;
	const adaptiveDirectPrefix = boundAdaptiveInline(
		config.directPrefix || "!direct",
		MAX_ADAPTIVE_OPTIONAL_VALUE_CHARS,
	);
	let directive = formatModeDirective(state.turnMode, state.discoveryBudget, adaptive, config.mode);
	const disabledNotes: string[] = [];
	if (adaptive) {
		if (state.turnMode === "security" && !isRoleEnabled(config, "security-reviewer")) {
			disabledNotes.push('role "security-reviewer" is disabled (re-enable with /delegation enable security-reviewer or ask the user to run /gate override <reason>)');
		} else if (state.turnMode === "review" && !isRoleEnabled(config, "reviewer")) {
			disabledNotes.push('role "reviewer" is disabled (re-enable with /delegation enable reviewer or ask the user to run /gate override <reason>)');
		} else if ((state.turnMode === "debug" || state.turnMode === "implement" || state.turnMode === "quick-fix") && !isRoleEnabled(config, "coder")) {
			disabledNotes.push(
				config.mode === "enforce"
					? 'role "coder" is disabled (re-enable with /delegation enable coder or ask the user to run /gate override <reason>)'
					: `role "coder" is disabled (re-enable with /delegation enable coder, use ${adaptiveDirectPrefix}, or ask the user to run /gate override <reason>)`,
			);
		}
	} else if (state.turnMode === "security" && !isRoleEnabled(config, "security-reviewer")) {
		directive = `Mode: security (direct discovery budget: ${state.discoveryBudget}). Delegate recon/discovery to \`explore\`; \`security-reviewer\` is disabled for final review; avoid broad manual reads or test runs on the parent.`;
		disabledNotes.push('role "security-reviewer" is disabled (re-enable with /delegation enable security-reviewer or ask the user to run /gate override <reason>)');
	} else if (state.turnMode === "review" && !isRoleEnabled(config, "reviewer")) {
		const explorePart = isRoleEnabled(config, "explore")
			? "Delegate broader lookups to `explore`; "
			: "";
		directive = `Mode: review (direct discovery budget: ${state.discoveryBudget}). ${explorePart}use \`${RECORD_REVIEW_TOOL}\` within self-review limits; keep parent shell calls read-only.`;
		disabledNotes.push('role "reviewer" is disabled (re-enable with /delegation enable reviewer or ask the user to run /gate override <reason>)');
	} else if ((state.turnMode === "debug" || state.turnMode === "implement" || state.turnMode === "quick-fix") && !isRoleEnabled(config, "coder")) {
		const explorePart = state.turnMode !== "quick-fix" && isRoleEnabled(config, "explore")
			? "Delegate broad search to `explore`; "
			: "";
		directive = `Mode: ${state.turnMode} (direct discovery budget: ${state.discoveryBudget}). ${explorePart}\`coder\` is disabled for delegated edits/tests.`;
		disabledNotes.push(`role "coder" is disabled (re-enable with /delegation enable coder, use ${config.directPrefix}, or ask the user to run /gate override <reason>)`);
	}
	if (disabledNotes.length > 0) {
		directive = `${directive} Note: ${disabledNotes.join("; ")}.`;
	}
	const prefixNote = adaptive ? adaptiveDirectPrefix : config.directPrefix;
	return state.directBypass ? `${directive} (${prefixNote} active for this turn.)` : directive;
}

export interface CompactSkillForPrompt {
	name: string;
	description: string;
	filePath: string;
	disableModelInvocation?: boolean;
}

/** Compact, cache-stable skills listing for the opt-in adaptive context candidate.
 *  Preserves every model-invocable skill's name, full description, and resolvable
 *  location while replacing the verbose XML envelope with a common-root line list.
 *  User-only skills (disableModelInvocation) stay excluded exactly as Pi's built-in
 *  prompt excludes them. */
export function formatCompactSkillsForPrompt(skills: readonly CompactSkillForPrompt[]): string {
	const visible = skills.filter(
		(skill) =>
			skill &&
			!skill.disableModelInvocation &&
			typeof skill.name === "string" &&
			typeof skill.description === "string" &&
			typeof skill.filePath === "string",
	);
	if (visible.length === 0) return "";
	const dirs = visible.map((skill) => path.dirname(skill.filePath));
	const commonSegments = dirs[0]!.split(path.sep);
	let commonLength = commonSegments.length;
	for (const dir of dirs.slice(1)) {
		const segments = dir.split(path.sep);
		commonLength = Math.min(commonLength, segments.length);
		for (let index = 0; index < commonLength; index++) {
			if (commonSegments[index] !== segments[index]) {
				commonLength = index;
				break;
			}
		}
	}
	const root = commonSegments.slice(0, commonLength).join(path.sep);
	const useRoot = root.length > 0 && root !== path.sep;
	const lines = [
		"Task-matching skills (read only the listed model-invoked skill file when its description matches; resolve relative paths against its directory):",
		"User-only skills stay hidden: never read their files; ask the user to run `/skill:<name>`.",
	];
	if (useRoot) lines.push(`Root: ${root}`);
	for (const skill of visible) {
		const location = useRoot
			? path.relative(root, skill.filePath).split(path.sep).join("/")
			: skill.filePath;
		lines.push(`- ${skill.name}: ${skill.description} [${location}]`);
	}
	return lines.join("\n");
}

const COMPACT_ROLE_DESCRIPTIONS: Readonly<Record<string, string>> = {
	explore: "discovery/search",
	research: "docs/web refs",
	oracle: "architecture, risk, stalls",
	coder: "edits, tests, builds",
	reviewer: "diff review",
	"security-reviewer": "auth, security, concurrency, redaction, and data-migration (`interrogate`)",
};

export const MAX_ADAPTIVE_DELEGATION_SECTION_CHARS = 2400;
export const MAX_DELEGATION_STATUS_CHARS = 4096;

const MAX_ADAPTIVE_OPTIONAL_LIST_CHARS = 88;
const MAX_ADAPTIVE_OPTIONAL_EXTENSION_CHARS = 56;
const MAX_ADAPTIVE_OPTIONAL_ITEM_CHARS = 28;
const MAX_ADAPTIVE_OPTIONAL_VALUE_CHARS = 24;

function boundAdaptiveInline(value: unknown, maxChars: number): string {
	const clean = String(value ?? "").replace(/\s+/g, " ").trim();
	if (clean.length <= maxChars) return clean;
	return `${clean.slice(0, Math.max(0, maxChars - 3))}...`;
}

function formatBoundedAdaptiveList(
	values: readonly string[],
	maxChars: number,
	separator = ", ",
): string {
	if (values.length === 0) return "";
	const items = values.map((value) => boundAdaptiveInline(value, MAX_ADAPTIVE_OPTIONAL_ITEM_CHARS));
	const budget = Math.max(1, maxChars - 16);
	const shown: string[] = [];
	let used = 0;
	for (let index = 0; index < items.length; index++) {
		const item = items[index]!;
		const projected = shown.length === 0 ? item.length : used + separator.length + item.length;
		if (projected > budget) {
			const suffix = `(+${items.length - index} more)`;
			if (shown.length === 0) {
				const room = Math.max(0, maxChars - suffix.length - 1);
				return `${item.slice(0, room)} ${suffix}`.trim();
			}
			return `${shown.join(separator)} ${suffix}`;
		}
		shown.push(item);
		used = projected;
	}
	return shown.join(separator);
}

export function formatAdaptiveDelegationSection(config: DelegationConfig): string {
	const disabledRoles: string[] = [];
	const enabledRoles: string[] = [];
	for (const [name, spec] of Object.entries(config.roles)) {
		if (spec.enabled === false) {
			disabledRoles.push(name);
			continue;
		}
		enabledRoles.push(name);
	}
	disabledRoles.sort();
	const coderEnabled = isRoleEnabled(config, "coder");
	const reviewerEnabled = isRoleEnabled(config, "reviewer");
	const securityReviewerEnabled = isRoleEnabled(config, "security-reviewer");
	const disabledGateCritical = disabledRoles.filter((role) => GATE_CRITICAL_ROLES.has(role));

	const maxEditLinesText = boundAdaptiveInline(config.maxEditLines, 12);
	const maxEditedFilesText = boundAdaptiveInline(config.maxEditedFilesPerTurn, 12);
	const reviewThresholdFilesText = boundAdaptiveInline(config.reviewThresholdFiles, 12);
	const reviewThresholdLinesText = boundAdaptiveInline(config.reviewThresholdLines, 12);
	const steerThresholdText = boundAdaptiveInline(config.steerUnlockThreshold, 12);
	const directPrefix = boundAdaptiveInline(config.directPrefix || "!direct", MAX_ADAPTIVE_OPTIONAL_VALUE_CHARS);
	const exemptExtensionsText = formatBoundedAdaptiveList(
		config.exemptExtensions,
		MAX_ADAPTIVE_OPTIONAL_EXTENSION_CHARS,
		"/",
	);
	const enabledRolesText = formatBoundedAdaptiveList(enabledRoles, MAX_ADAPTIVE_OPTIONAL_LIST_CHARS);
	const disabledRolesText = formatBoundedAdaptiveList(disabledRoles, MAX_ADAPTIVE_OPTIONAL_LIST_CHARS);
	const disabledGateCriticalText = formatBoundedAdaptiveList(
		disabledGateCritical,
		MAX_ADAPTIVE_OPTIONAL_LIST_CHARS,
	);

	const verifyTestsInstruction = coderEnabled
		? "tests/lint/build proportional to risk (direct/`coder`)"
		: "tests/lint/build directly via `bash` (`coder` disabled: `/delegation enable coder`/`/gate override <reason>`)";
	const verifyReviewInstruction = reviewerEnabled
		? `≤1 final review (≥${reviewThresholdFilesText} files/${reviewThresholdLinesText}L: \`reviewer\`/\`/review\` or \`${RECORD_REVIEW_TOOL}\`)`
		: `≤1 final review via \`${RECORD_REVIEW_TOOL}\` (large/blocking: \`/delegation enable reviewer\`/\`/gate override <reason>\`)`;
	const verifySecurityInstruction = securityReviewerEnabled
		? "high-risk diffs→`security-reviewer`"
		: "high-risk diffs need `security-reviewer` (`/delegation enable security-reviewer`/`/gate override <reason>`)";
	const delegationUsage = "/delegation [enforce|warn|off|direct|enable <role>|disable <role>|reset|--json]";

	const enforcing = config.mode === "enforce";
	const leadLine = enforcing
		? "- **Enforcement active:** caps, discovery budgets, disabled roles, and completion gates are enforced; delegate larger/multi-file edits to `subagent({ role: \"coder\" })` and satisfy required review/security gates."
		: config.mode === "warn"
			? "- **Direct-first preference (advisory):** Prefer working directly when capable; delegate only for concrete benefit (e.g. `subagent({ role: \"coder\" })` for edits). Model judgment decides."
			: "- **Guardrails off (advisory):** Prefer working directly when capable; delegate only for concrete benefit (e.g. `subagent({ role: \"coder\" })`).";
	const rule1 = enforcing
		? "1. Pass `role` on `subagent`; omit `provider`/`model` unless explicitly named."
		: "1. Pass `role` on `subagent`; omit `provider`/`model` unless named or using direct bypass.";
	const footer = enforcing
		? "Details/usage: /delegation."
		: `Escape: \`${directPrefix}\` (SDK/RPC) or \`/delegation direct\` next turn; ${delegationUsage}.`;
	const guidanceLine = enforcing
		? "- **Enforced guidance (not optional strategy):** Caps, discovery budgets, disabled roles, and review/security gates stay enforced; direct work stays within caps with proportional verification, and complex, multi-file, ambiguous, or high-risk work delegates and satisfies required review/security (`subagent`)."
		: "- **Model-judged guidance (advisory only; you decide strategy):** Not a router or authority; no classifier selects workflow. Simple, known-file, typo, or QA work can be direct with proportional verification. Complex, multi-file, ambiguous, or high-risk work: consider planning, delegation, and independent review/security (`subagent`).";
	const proportionalityLine = enforcing
		? null
		: "- Comments/docs: direct. Bounded bug: diagnosing-bugs/tdd/prove-it-works. Persisted format: blast-radius/design; disjoint delegation optional. Sensitive: security-reviewer required. Reassess; simplify as risk falls.";

	const section = [
		`## Pragmatic Orchestrator Delegation (${config.mode})`,
		leadLine,
		guidanceLine,
		...(proportionalityLine ? [proportionalityLine] : []),
		"**Role split:**",
		`- **Handle directly:** \`bash\` tests/lint/build (commit/push/PR gated), \`${RECORD_REVIEW_TOOL}\`, \`edit\`/\`write\` ≤${maxEditLinesText}L/≤${maxEditedFilesText} files after \`read\`, doc-only (${exemptExtensionsText || "none"}).`,
		...(disabledGateCritical.length > 0 && config.mode === "enforce"
			? [`Disabled gate-critical roles in enforce mode (${disabledGateCriticalText}): do not invoke disabled roles; re-enable with \`/delegation enable <role>\` or use \`/gate override <reason>\`.`]
			: []),
		"**Delegation rules:**",
		rule1,
		"2. Briefs: known files/findings; avoid duplicate discovery/report; `delegation-playbook`; thinking: Details: /delegation; `skills: [...]`. User-only: `/skill:<name>`; never read their files.",
		"3. Parallelize `tasks[]`/worktrees; `orchestrator_workspace`/`orchestrator_reserve` cross-session only.",
		`4. Steer ≤${steerThresholdText} times before \`oracle\`; edits within caps.`,
		`5. Verify (\`prove-it-works\`): ${verifyTestsInstruction}; ${verifyReviewInstruction}; ${verifySecurityInstruction}; keep necessary reproduction, test, review, or security verification; settle after clean review/security.`,
		`**Configured roles:** ${enabledRolesText || "(none enabled)"}. Read-only roles: read,grep,find,ls,bash; no shell test/build/mutation (tests/builds→\`coder\`/\`bash\`).`,
		...(disabledRoles.length > 0 ? [`Disabled roles: ${disabledRolesText}`] : []),
		footer,
	].join("\n");
	return clampGeneratedText(section, MAX_ADAPTIVE_DELEGATION_SECTION_CHARS, "adaptive delegation guidance");
}

export function formatDelegationSection(config: DelegationConfig): string {
	const adaptive = config.adaptiveGuidance === true;
	if (adaptive) return formatAdaptiveDelegationSection(config);
	const disabledRoles: string[] = [];
	const roleLines: string[] = [];
	for (const [name, spec] of Object.entries(config.roles)) {
		if (spec.enabled === false) {
			disabledRoles.push(name);
			continue;
		}
		const target = spec.inheritModel
			? "inherit parent model"
			: spec.provider && spec.model
				? `${spec.provider}/${spec.model}`
				: spec.model
					? spec.model
					: "inherit parent model";
		const details = [target];
		if (spec.thinking) details.push(`thinking=${spec.thinking}`);
		if (spec.tools?.length) details.push(`tools=[${spec.tools.join(",")}]`);
		const desc = COMPACT_ROLE_DESCRIPTIONS[name] ?? spec.description;
		roleLines.push(`- ${name} (${details.join(", ")}): ${desc}`);
	}
	disabledRoles.sort();
	const coderEnabled = isRoleEnabled(config, "coder");
	const reviewerEnabled = isRoleEnabled(config, "reviewer");
	const securityReviewerEnabled = isRoleEnabled(config, "security-reviewer");
	const disabledGateCritical = disabledRoles.filter((role) => GATE_CRITICAL_ROLES.has(role));

	const verifyTestsInstruction = coderEnabled
		? adaptive
			? "tests/lint/build proportional to risk (direct or `coder`)"
			: "tests/lint/build in `coder`"
		: "`coder` disabled (`/delegation enable coder` or /gate override <reason>)";
	const verifyReviewInstruction = reviewerEnabled
		? `≤1 final review (≥${config.reviewThresholdFiles} files/${config.reviewThresholdLines}L: \`reviewer\`/\`/review\` or \`${RECORD_REVIEW_TOOL}\`)`
		: `≤1 final review via \`${RECORD_REVIEW_TOOL}\` (\`reviewer\` is currently disabled; for larger diffs re-enable with \`/delegation enable reviewer\` or use \`/gate override <reason>\`)`;
	const verifySecurityInstruction = securityReviewerEnabled
		? "route high-risk diffs to `security-reviewer`"
		: "high-risk diffs require `security-reviewer`, which is currently disabled (`/delegation enable security-reviewer` or /gate override <reason>)";
	const delegationUsage = "/delegation [enforce|warn|off|direct|enable <role>|disable <role>|reset|--json]";
	const skillOverrideLine = coderEnabled
		? adaptive
			? `When delegating edit/build use \`subagent({ role: "coder" })\`; direct parent edits remain bounded by the configured caps in \`enforce\` mode. Escape: \`${config.directPrefix}\` where supported (SDK/RPC) or \`/delegation direct\` next turn in Pi interactive (\`!\` runs bash first); \`${delegationUsage}\`.`
			: `Override: route edit/build via \`subagent({ role: "coder" })\`. Escape: \`${config.directPrefix}\` where supported (SDK/RPC) or \`/delegation direct\` next turn in Pi interactive (\`!\` runs bash first); \`${delegationUsage}\`.`
		: `Override: \`coder\` disabled—\`/delegation enable coder\`, \`${config.directPrefix}\`, or \`/gate override <reason>\`. Escape: \`${config.directPrefix}\` where supported (SDK/RPC) or \`/delegation direct\` next turn in Pi interactive (\`!\` runs bash first); \`${delegationUsage}\`.`;

	return [
		`## Pragmatic Orchestrator Delegation (${config.mode})`,
		"**Role split:**",
		`- **Handle directly:** running \`bash\` directly (test/lint/build; commit/push/PR gated), \`${RECORD_REVIEW_TOOL}\`, small direct \`edit\`/\`write\`s (≤${config.maxEditLines}L, ≤${config.maxEditedFilesPerTurn} files; \`read\` first), doc-only \`edit\`/\`write\`s (${config.exemptExtensions.join("/")}).`,
		...(adaptive
			? [
					`- **Model-judged guidance (advisory only; you decide strategy):** Assess task complexity and risk yourself; this is not a router or authority and no classifier selects your workflow. Simple, known-file, typo, or QA work can be handled directly with proportional verification. Complex, multi-file, ambiguous, or high-risk work should consider planning, delegation, and independent review/security (\`subagent\`).`,
					`- **Delegation options (\`subagent\`):** \`explore\`, \`research\`, \`oracle\`, \`coder\` (larger or multi-file edits when you delegate), \`reviewer\`, \`security-reviewer\`.`,
				]
			: [
					`- **Delegate by default (\`subagent\`):** \`explore\`, \`research\`, \`oracle\`, \`coder\` (multi-file or over-budget \`edit\`/\`write\`s), \`reviewer\`, \`security-reviewer\`.`,
				]),
		"",
		"**Configured roles:**",
		...roleLines,
		...(disabledRoles.length > 0 ? [`Disabled roles: ${disabledRoles.join(", ")}`] : []),
		...(disabledGateCritical.length > 0 && config.mode === "enforce"
			? [
					`Disabled gate-critical roles in enforce mode (${disabledGateCritical.join(", ")}): do not invoke disabled roles; re-enable with \`/delegation enable <role>\` or use \`/gate override <reason>\`.`,
				]
			: []),
		"",
		"**Delegation rules:**",
		`1. Pass \`role\` on \`subagent\`; omit \`provider\`/\`model\` unless named or using \`/delegation direct\` (or \`${config.directPrefix}\` where supported).`,
		`2. Self-contained briefs (load \`delegation-playbook\` for wave/review tips). Role baselines already mount core skills (\`coder\`: \`tdd\`/\`commit\`/\`prove-it-works\`, \`reviewer\`: \`review-change\`, \`security-reviewer\`: \`interrogate\`); pass \`skills: [...]\` (e.g., \`idempotent-operations\`).`,
		"3. Parallelize `tasks[]` or use worktrees (`.worktrees/`); `orchestrator_workspace`/`orchestrator_reserve` only for cross-session peers.",
		`4. Steer at most ${config.steerUnlockThreshold} times before \`oracle\`; after ${config.steerUnlockThreshold} steers, direct parent editing unlocks.`,
		`5. Verify (\`prove-it-works\`): ${verifyTestsInstruction}; ${verifyReviewInstruction}; ${verifySecurityInstruction}; once reviewer/security-reviewer passes with no blocking findings, settle directly without extra coder polish cycles unless requested.`,
		skillOverrideLine,
	].join("\n");
}

export interface DelegationStatusOptions {
	sessionRoleEnabledOverrides?: ReadonlyMap<string, boolean> | Readonly<Record<string, boolean>>;
}

/** Bounded on-demand delegation detail; full role configuration remains in the
 *  `/delegation --json` snapshot. Optional per-role detail is never injected
 *  into the static prompt prefix. */
export function formatDelegationStatus(
	state: DelegationState,
	config: DelegationConfig,
	options?: DelegationStatusOptions,
): string {
	const gate = evaluateCompletionGate(state, config);
	const lastReviewNote = state.lastMainReview ? `, lastMainReview=${state.lastMainReview.verdict}` : "";
	const overrides = options?.sessionRoleEnabledOverrides;
	const hasSessionOverride = (roleName: string): boolean => {
		const key = normalizeRoleName(roleName);
		if (!overrides || !key || RESERVED_ROLE_KEYS.has(key)) return false;
		if (overrides instanceof Map) return overrides.has(key);
		return Object.hasOwn(overrides as Record<string, boolean>, key);
	};
	const lines = [
		`Delegation mode: ${config.mode}`,
		`Turn: mode=${state.turnMode}, directBypass=${state.directBypass}, discovery=${state.discoveryCount}/${state.discoveryBudget}, editedFilesThisTurn=${state.editedFilesThisTurn.size}, editedLinesThisTurn=${state.editedLinesThisTurn}/${config.maxEditLines}, escalationUnlocked=${state.escalationUnlocked}, settleBlocks=${state.settleBlocksThisTurn}/${config.settleAttemptCap}`,
		`Gates: testsRequired=${state.testsRequired} (verified=${state.testsVerified}), reviewRequired=${state.reviewRequired} (verified=${state.reviewVerified}), dirtyFiles=${state.dirtyReviewFiles.size}, dirtyLines=${state.dirtyReviewLines}${lastReviewNote}`,
		`Pending gates: ${gate.pending.length > 0 ? gate.pending.join(", ") : "none"}`,
		"Roles:",
	];
	for (const [name, spec] of Object.entries(config.roles)) {
		const routeRaw = spec.inheritModel
			? "inherit"
			: spec.provider && spec.model
				? `${spec.provider}/${spec.model}`
				: spec.model
					? spec.model
					: "inherit";
		const route = clampGeneratedText(routeRaw, 160, "role route");
		const toolsText = spec.tools?.length
			? clampGeneratedText(`tools=${spec.tools.join(",")}`, 160, "role tools")
			: null;
		const thinkingText = spec.thinking
			? `thinking=${boundGeneratedPath(spec.thinking, 40)}`
			: null;
		const extras = [
			spec.enabled === false ? "disabled" : "enabled",
			hasSessionOverride(name) ? "session override" : null,
			thinkingText,
			toolsText,
			spec.configuredByUser ? "user-configured" : "default",
		].filter(Boolean);
		const description = clampGeneratedText(spec.description, 160, "role description");
		lines.push(`- ${boundGeneratedPath(name, 80)}: ${route} (${extras.join(", ")}) — ${description}`);
	}
	return clampGeneratedText(lines.join("\n"), MAX_DELEGATION_STATUS_CHARS, "delegation status");
}
export const REVIEW_EVIDENCE_HEADER = "## Bundled Review Context (auto-attached by harness)";

export interface ReviewEvidenceBundleInput {
	changedFiles?: readonly string[];
	changedLines?: number;
	verifiedCommands?: readonly string[];
	skippedTestWarnings?: readonly string[];
	diffStat?: string;
	qualityReceipts?: {
		shortHash: string;
		passedChecks: string[];
		passedStages: string[];
	};
	/** Optional smaller budget when the generated context is appended to an original task. */
	maxChars?: number;
}

export function formatReviewEvidenceBundle(input: ReviewEvidenceBundleInput): string {
	const files = (input.changedFiles ?? []).map((f) => f.trim()).filter(Boolean);
	const commands = (input.verifiedCommands ?? []).map((c) => c.trim()).filter(Boolean);
	const skippedWarnings = (input.skippedTestWarnings ?? []).map((w) => w.trim()).filter(Boolean);
	const diffStat = (input.diffStat ?? "").trim();
	const receipts = input.qualityReceipts;
	const hasReceipts =
		Boolean(receipts) &&
		(receipts!.passedChecks.length > 0 || receipts!.passedStages.length > 0);

	if (files.length === 0 && commands.length === 0 && skippedWarnings.length === 0 && !diffStat && !hasReceipts) {
		return "";
	}

	const sections: string[] = [REVIEW_EVIDENCE_HEADER];

	if (files.length > 0) {
		const linesNote =
			typeof input.changedLines === "number" && input.changedLines > 0
				? `, ~${input.changedLines} changed lines`
				: "";
		const shownFiles = files.slice(0, MAX_REVIEW_EVIDENCE_FILES);
		const fileLines = shownFiles.map(
			(f) => `- \`${boundGeneratedPath(f, MAX_REVIEW_EVIDENCE_ITEM_CHARS)}\``,
		);
		if (files.length > shownFiles.length) {
			fileLines.push(`- ... (+${files.length - shownFiles.length} more files)`);
		}
		sections.push(`### Session-edited files (${files.length}${linesNote})`, fileLines.join("\n"));
	}

	if (commands.length > 0 || hasReceipts || skippedWarnings.length > 0) {
		const shownCommands = commands.slice(0, MAX_REVIEW_EVIDENCE_COMMANDS);
		const cmdLines = shownCommands.map(
			(c) => `- \`${boundGeneratedPath(c, MAX_REVIEW_EVIDENCE_ITEM_CHARS)}\``,
		);
		if (commands.length > shownCommands.length) {
			cmdLines.push(`- ... (+${commands.length - shownCommands.length} more commands)`);
		}
		if (hasReceipts) {
			cmdLines.push(
				`- quality receipts (tree ${receipts!.shortHash}): stages=[${receipts!.passedStages.join(", ")}] checks=[${receipts!.passedChecks.join(", ")}] (already passed on this tree; do not re-run)`,
			);
		}
		if (skippedWarnings.length > 0) {
			const boundedWarnings = clampGeneratedText(
				`${skippedWarnings.slice(0, 8).join("; ")}${
					skippedWarnings.length > 8 ? `; (+${skippedWarnings.length - 8} more warnings)` : ""
				}`,
				600,
				"skipped-test warnings",
			);
			cmdLines.push(
				`- Skipped-test warnings: ${boundedWarnings} (inspect whether newly added tests are silently skipping)`,
			);
		}
		sections.push(
			"### Passing verification commands since last edit",
			cmdLines.join("\n"),
			"Note: These verification commands already passed after the latest edit; do not re-run already-passing full suites unnecessarily unless you suspect a gap.",
		);
	} else {
		sections.push(
			"Note: Do not re-run full test suites unnecessarily unless you suspect a gap in verification.",
		);
	}

	if (diffStat) {
		sections.push(
			"### git diff --stat",
			"```",
			clampGeneratedText(diffStat, MAX_REVIEW_EVIDENCE_DIFF_STAT_CHARS, "diff stat"),
			"```",
			"Note: Inspect specific hunks on demand with `git diff <path>` or `read` using the stat map above.",
		);
	}

	const maxChars = input.maxChars ?? REVIEW_PROMPT_GENERATED_MAX_CHARS;
	return clampGeneratedText(sections.join("\n\n"), maxChars, "review context");
}

