/**
 * Shared, dependency-free constants for the onboarding extension.
 *
 * Everything that another onboarding module needs at runtime lives here so the
 * modules can stay acyclic and testable without Pi's runtime.
 */

export const ONBOARDING_SCHEMA_VERSION = 1 as const;
export const ONBOARDING_STATE_BASENAME = "onboarding.json";
export const SETTINGS_BASENAME = "settings.json";
export const DELEGATION_BASENAME = "orchestrator-delegation.json";
export const ORCHESTRATOR_BASENAME = "orchestrator.json";
export const MCP_BASENAME = "mcp.json";
export const BACKUP_DIRNAME = "onboarding-backups";
export const DELEGATION_SECTION = "delegation";
export const ONBOARDING_COMMAND = "onboarding";
export const ONBOARDING_REMIND_COOLDOWN_ENV = "PI_ONBOARDING_REMIND_COOLDOWN_MS";
export const DELEGATION_ENV = "PI_ORCHESTRATOR_DELEGATION";
export const DELEGATION_CONFIG_ENV = "PI_ORCHESTRATOR_DELEGATION_CONFIG";
export const DEFAULT_REMIND_COOLDOWN_MS = 24 * 60 * 60 * 1000;

export const THINKING_LEVELS = [
	"off",
	"minimal",
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
] as const;
export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

export const THINKING_LEVEL_DESCRIPTIONS: Record<ThinkingLevel, string> = {
	off: "No extra reasoning steps; fastest and cheapest.",
	minimal: "Very light reasoning for simple tasks.",
	low: "Light reasoning for routine edits and lookups.",
	medium: "Balanced default effort.",
	high: "Deep reasoning for complex implementation and review.",
	xhigh: "Extra-high reasoning where the model supports it.",
	max: "Highest reasoning effort where the model supports it.",
};

export const DELEGATION_MODES = ["warn", "enforce", "off"] as const;
export type DelegationMode = (typeof DELEGATION_MODES)[number];

export const DELEGATION_MODE_DESCRIPTIONS: Record<DelegationMode, string> = {
	warn: "Recommended default: advises on role routing, discovery budgets, and review gates without blocking parent tools.",
	enforce: "Routes larger edits and discovery through subagents; blocks over-cap parent edits/discovery and arms post-edit verification and review gates.",
	off: "Disables delegation guardrails for this scope. Choose explicitly only when you understand the tradeoff.",
};

export const ONBOARDING_STATUSES = ["pending", "in_progress", "completed", "dismissed"] as const;
export type OnboardingStatus = (typeof ONBOARDING_STATUSES)[number];

export const ONBOARDING_SCOPES = ["global", "project"] as const;
export type OnboardingScope = (typeof ONBOARDING_SCOPES)[number];

export const ONBOARDING_MODES = ["quick", "advanced"] as const;
export type OnboardingMode = (typeof ONBOARDING_MODES)[number];

export const ALL_ROLES = [
	"explore",
	"research",
	"oracle",
	"coder",
	"reviewer",
	"security-reviewer",
] as const;
export type RoleName = (typeof ALL_ROLES)[number];

export const ROLE_DEFAULTS: Record<
	RoleName,
	{
		thinking: ThinkingLevel;
		enabled: boolean;
		tools: readonly string[] | null;
		description: string;
	}
> = {
	explore: {
		thinking: "medium",
		enabled: true,
		tools: ["read", "grep", "find", "ls", "bash"],
		description: "Read-only codebase search and discovery",
	},
	research: {
		thinking: "low",
		enabled: true,
		tools: ["read", "grep", "find", "ls", "bash"],
		description: "Read-only docs and reference lookup",
	},
	oracle: {
		thinking: "high",
		enabled: true,
		tools: ["read", "grep", "find", "ls", "bash"],
		description:
			"Second opinion for high-risk/complex planning, architecture tradeoffs, spec stress-testing, and post-stall diagnosis",
	},
	coder: {
		thinking: "high",
		enabled: true,
		tools: null,
		description: "Implementation, multi-file edits, and running tests/linters",
	},
	reviewer: {
		thinking: "high",
		enabled: true,
		tools: ["read", "grep", "find", "ls", "bash"],
		description: "Independent code review",
	},
	"security-reviewer": {
		thinking: "medium",
		enabled: true,
		tools: ["read", "grep", "find", "ls", "bash"],
		description: "Audit for high-risk auth, security, concurrency, redaction, and data-migration diffs (runs interrogate)",
	},
};

/** Baseline skills the subagent extension mounts per role (informational here;
 * role config does not support a skills field, so onboarding only displays them). */
export const ROLE_BASELINE_SKILLS: Record<RoleName, readonly string[]> = {
	explore: [],
	research: [],
	oracle: [],
	coder: ["tdd", "commit", "prove-it-works"],
	reviewer: ["review-change"],
	"security-reviewer": ["interrogate"],
};

export const INTEGRATION_IDS = [
	"gh",
	"jira",
	"brave",
	"mcp",
	"docker",
	"devcontainers",
] as const;
export type IntegrationId = (typeof INTEGRATION_IDS)[number];

export const INTEGRATION_LABELS: Record<IntegrationId, string> = {
	gh: "GitHub CLI (gh)",
	jira: "Jira",
	brave: "Brave web search",
	mcp: "MCP servers",
	docker: "Docker",
	devcontainers: "Devcontainers",
};

export type IntegrationStatus = "configured" | "missing" | "warning" | "skipped";

export interface IntegrationCheckResult {
	id: IntegrationId;
	label: string;
	status: IntegrationStatus;
	summary: string;
	detail: string;
	checkedAt?: string;
}

export type PreferenceOwner = "settings" | "delegation";

export interface PreferenceDefinition {
	id: string;
	label: string;
	description: string;
	/** The real owning consumer/document for this preference. */
	owner: PreferenceOwner;
	path: readonly string[];
	values: readonly (string | boolean | number)[];
	scope: "global" | "project" | "both";
	/** Named native control for unsupported/ambiguous/natural-language guidance. */
	nativeControl: string;
	/** Lowercase phrases used by the opt-in natural-language proposal path. */
	aliases: readonly string[];
}

export interface PreferenceInfoItem {
	id: string;
	label: string;
	description: string;
	tradeoff: string;
	nativeControl: string;
}

/** Informational areas surfaced by /onboarding preferences (never mutated here). */
export const PREFERENCE_INFO_ITEMS: readonly PreferenceInfoItem[] = [
	{
		id: "quality-gates",
		label: "Quality gates and reviews",
		description:
			"Settlement gates and post-edit test/review gates catch unfinished work; reviews can run inline or through an isolated reviewer subagent.",
		tradeoff:
			"Stronger gates reduce missed regressions but add rounds; weakening them silently could let unverified changes through.",
		nativeControl: "/review, /gate status, and trusted .pi/orchestrator.json gate settings (see docs/harness/reviews.md)",
	},
	{
		id: "subagent-limits",
		label: "Subagent limits and delegation",
		description:
			"Delegation modes and per-role budgets cap parent edits and discovery while routing work to dedicated roles.",
		tradeoff:
			"warn explains without blocking; enforce blocks over-cap work and arms verification gates; off removes guardrails.",
		nativeControl: "/delegation, /onboarding delegation, and doc-harness extension settings",
	},
	{
		id: "checkpoints-recovery",
		label: "Checkpoints and recovery",
		description:
			"Git checkpoints snapshot tracked and untracked work before turns so an undone turn can be recovered without touching branches or the real index.",
		tradeoff:
			"Retains up to 20 per-session snapshots in memory; restoring changes working-tree files.",
		nativeControl: "/checkpoint [list | save <label> | <label>] and /undo [n]",
	},
	{
		id: "session-costs",
		label: "Session costs and usage",
		description:
			"The session-cost extension tracks token usage and cost in the status/widget area; cache-miss and compaction notices highlight expensive events.",
		tradeoff:
			"Notices are informative and can be noisy on long sessions; changing them does not change provider pricing or limits.",
		nativeControl: "Pi status/widget from the session-cost extension and /onboarding preferences notices.*",
	},
	{
		id: "context-compaction",
		label: "Context and compaction",
		description:
			"Pi compacts long sessions and reports compaction cost; thinking blocks and output padding affect transcript density.",
		tradeoff:
			"Compaction preserves room for new work but may summarize older details; hidden thinking blocks reduce noise but hide reasoning.",
		nativeControl: "/compact on Pi context controls plus hideThinkingBlock / notices.compactionCosts here",
	},
	{
		id: "codemode",
		label: "Codemode",
		description:
			"Codemode batches tool calls in scripts to reduce round trips; mode on keeps direct tools and adds codemode, only routes declared tools through it.",
		tradeoff:
			"More batching can save tokens but scripts are less interactive than direct calls.",
		nativeControl: "/onboarding preferences (codemode.mode) and .pi/settings.json codemode settings",
	},
	{
		id: "rtk",
		label: "RTK command rewrites",
		description:
			"RTK rewrites a fixed allowlist of read-only bash commands when rtk >= 0.25.0 is on PATH; it fails open and skips frozen inputs.",
		tradeoff:
			"Can reduce command output size, but disables via RTK_DISABLED=1 or when the version is too old.",
		nativeControl: "Install rtk on PATH or export RTK_DISABLED=1; see docs/harness/extensions.md",
	},
	{
		id: "tool-integrations",
		label: "Tool integrations",
		description:
			"MCP servers, web search/fetch, Jira and GitHub integrations load from Pi configuration and environment; defaultTools selects active tools.",
		tradeoff:
			"Enabling more services expands capabilities and context, and external services require credentials and connectivity.",
		nativeControl: "/mcp, /onboarding integrations, and .pi/settings.json defaultTools",
	},
	{
		id: "skills",
		label: "Skills",
		description:
			"Canonical skills load from the package manifest; user-invoked skills run only via /skill:<name>, model-invoked skills activate when relevant.",
		tradeoff:
			"More model-invoked skills add discoverable workflows but also prompt/context surface; enableSkillCommands toggles slash commands.",
		nativeControl: "/skill:<name>, /onboarding preferences (enableSkillCommands), and skills/ index",
	},
	{
		id: "security-trust",
		label: "Security, trust and authorization",
		description:
			"Project trust, capability policy, grants and execution-mode ceilings are enforced by Pi and extensions; onboarding never changes them.",
		tradeoff:
			"Stricter trust and policy reduce accidental unsafe actions but may require explicit approvals for trusted projects.",
		nativeControl: "Pi project trust prompts and policy/authorization files (not edited by onboarding)",
	},
	{
		id: "updates",
		label: "Updates and releases",
		description:
			"This release does not configure an automatic update policy; updates are installed deliberately from the local checkout or package manager.",
		tradeoff:
			"Manual updates avoid surprise changes but require re-running installation when you want a newer checkout.",
		nativeControl: "Re-run scripts/bootstrap.sh or pi install <checkout>; see docs/harness/branches.md",
	},
];

/**
 * Preferences the onboarding UI may edit. Every entry maps to a real key from
 * Pi's settings schema; the writer preserves all unrelated keys.
 */
export const PREFERENCE_DEFINITIONS: readonly PreferenceDefinition[] = [
	{
		id: "codemode.mode",
		label: "Codemode mode",
		description:
			"on keeps normal tool calls and adds codemode for batching; only routes declared tools through codemode scripts.",
		owner: "settings",
		path: ["codemode", "mode"],
		values: ["on", "only"],
		scope: "both",
		nativeControl: "/onboarding preferences or .pi/settings.json codemode.mode",
		aliases: ["codemode mode", "codemode", "code mode"],
	},
	{
		id: "notices.cacheMisses",
		label: "Cache miss notices",
		description: "Show a notice when a response re-bills a significant part of the prompt cache.",
		owner: "settings",
		path: ["notices", "cacheMisses"],
		values: [true, false],
		scope: "both",
		nativeControl: "/onboarding preferences (Cache miss notices) or .pi/settings.json notices.cacheMisses",
		aliases: ["cache miss notices", "cache miss notice", "cache misses", "cache miss", "notices", "notice"],
	},
	{
		id: "notices.compactionCosts",
		label: "Compaction cost notices",
		description: "Show the cost of compactions and branch summaries.",
		owner: "settings",
		path: ["notices", "compactionCosts"],
		values: [true, false],
		scope: "both",
		nativeControl: "/onboarding preferences (Compaction cost notices) or .pi/settings.json notices.compactionCosts",
		aliases: [
			"compaction cost notices",
			"compaction cost notice",
			"compaction costs",
			"compaction cost",
			"notices",
			"notice",
		],
	},
	{
		id: "hideThinkingBlock",
		label: "Hide thinking blocks",
		description: "Hide model thinking blocks in the transcript.",
		owner: "settings",
		path: ["hideThinkingBlock"],
		values: [true, false],
		scope: "both",
		nativeControl: "/onboarding preferences (Hide thinking blocks) or .pi/settings.json hideThinkingBlock",
		aliases: ["hide thinking blocks", "hide thinking block", "thinking blocks", "thinking block"],
	},
	{
		id: "quietStartup",
		label: "Quiet startup",
		description: "Hide the startup header and loaded-resource listing, or only the resource listing.",
		owner: "settings",
		path: ["quietStartup"],
		values: [false, true, "header"],
		scope: "both",
		nativeControl: "/onboarding preferences (Quiet startup) or .pi/settings.json quietStartup",
		aliases: ["quiet startup", "startup header", "startup listing"],
	},
	{
		id: "tuiMode",
		label: "TUI mode",
		description: "Run the interactive UI in fullscreen or regular scrollback mode.",
		owner: "settings",
		path: ["tuiMode"],
		values: ["fullscreen", "regular"],
		scope: "both",
		nativeControl: "/onboarding preferences (TUI mode) or .pi/settings.json tuiMode",
		aliases: ["tui mode", "fullscreen mode", "scrollback mode", "regular mode"],
	},
	{
		id: "enableSkillCommands",
		label: "Skill commands",
		description: "Expose loaded skills as /skill:<name> commands.",
		owner: "settings",
		path: ["enableSkillCommands"],
		values: [true, false],
		scope: "both",
		nativeControl: "/onboarding preferences (Skill commands) or .pi/settings.json enableSkillCommands",
		aliases: ["skill commands", "skill command", "skill slash commands"],
	},
	{
		id: "outputPad",
		label: "Output padding",
		description: "Horizontal transcript padding for messages and tool output.",
		owner: "settings",
		path: ["outputPad"],
		values: [1, 0],
		scope: "both",
		nativeControl: "/onboarding preferences (Output padding) or .pi/settings.json outputPad",
		aliases: ["output padding", "output pad", "transcript padding"],
	},
	{
		id: "markdown.showLinkUrls",
		label: "Show link URLs",
		description: "Print link targets after link text in Markdown.",
		owner: "settings",
		path: ["markdown", "showLinkUrls"],
		values: [true, false],
		scope: "both",
		nativeControl: "/onboarding preferences (Show link URLs) or .pi/settings.json markdown.showLinkUrls",
		aliases: ["show link urls", "link urls", "link targets", "markdown link urls"],
	},
	{
		id: "cacheWarming",
		label: "Prompt cache warming",
		description: "Keep eligible provider prompt caches warm during and between active runs.",
		owner: "settings",
		path: ["cacheWarming"],
		values: ["idle", "streaming", "off"],
		scope: "global",
		nativeControl: "/onboarding preferences (Prompt cache warming) or .pi/settings.json cacheWarming",
		aliases: ["prompt cache warming", "cache warming", "cache warm"],
	},
	{
		id: "delegation.mode",
		label: "Delegation mode",
		description:
			"Delegation guardrail mode owned by the delegation config (orchestrator-delegation.json or trusted project .pi/orchestrator.json#delegation).",
		owner: "delegation",
		path: ["mode"],
		values: DELEGATION_MODES,
		scope: "both",
		nativeControl: "/delegation, /onboarding delegation, or orchestrator-delegation.json (and project .pi/orchestrator.json#delegation)",
		aliases: ["delegation mode", "delegation"],
	},
];

export function preferenceValueLabel(value: string | boolean | number): string {
	if (typeof value === "boolean") return value ? "enabled" : "disabled";
	if (typeof value === "number") return String(value);
	return value;
}
