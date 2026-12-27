/**
 * Onboarding draft model, step ordering, and safe persistence projection.
 *
 * The draft holds only explicit, whitelisted configuration choices and
 * non-secret integration status summaries. `sanitizeDraft` rebuilds the object
 * from known fields so persisted progress cannot accidentally contain raw
 * secrets or arbitrary values.
 */

import {
	ALL_ROLES,
	DELEGATION_MODES,
	INTEGRATION_IDS,
	INTEGRATION_LABELS,
	ONBOARDING_MODES,
	ONBOARDING_SCOPES,
	PREFERENCE_DEFINITIONS,
	THINKING_LEVELS,
	type DelegationMode,
	type IntegrationCheckResult,
	type IntegrationId,
	type IntegrationStatus,
	type OnboardingMode,
	type OnboardingScope,
	type RoleName,
	type ThinkingLevel,
} from "./constants.ts";

export type StepId =
	| "welcome"
	| "scope"
	| "model"
	| "thinking"
	| "delegation"
	| "roles"
	| "integrations"
	| "preferences"
	| "guide"
	| "review";

export const QUICK_STEPS: readonly StepId[] = [
	"welcome",
	"scope",
	"model",
	"thinking",
	"delegation",
	"review",
];

export const ADVANCED_STEPS: readonly StepId[] = [
	"welcome",
	"scope",
	"model",
	"thinking",
	"delegation",
	"roles",
	"integrations",
	"preferences",
	"guide",
	"review",
];

export type ModelDraft =
	| { kind: "keep" }
	| { kind: "clear" }
	| { kind: "model"; provider: string; model: string };

export type RoleModelDraft =
	| { kind: "inherit" }
	| { kind: "model"; provider: string; model: string };

export interface RoleDraft {
	model?: RoleModelDraft;
	thinking?: ThinkingLevel;
	enabled?: boolean;
	tools?: string[];
}

export type PreferenceValue = string | boolean | number;

export interface OnboardingDraft {
	mode: OnboardingMode;
	scope: OnboardingScope;
	model: ModelDraft;
	thinking: "keep" | ThinkingLevel;
	delegationMode: "keep" | DelegationMode;
	roles: Record<string, RoleDraft>;
	preferences: Record<string, PreferenceValue>;
	integrationResults: Record<string, IntegrationCheckResult>;
}

export function stepsForMode(mode: OnboardingMode): readonly StepId[] {
	return mode === "advanced" ? ADVANCED_STEPS : QUICK_STEPS;
}

export function createDefaultDraft(): OnboardingDraft {
	return {
		mode: "quick",
		scope: "global",
		model: { kind: "keep" },
		thinking: "keep",
		delegationMode: "keep",
		roles: {},
		preferences: {},
		integrationResults: {},
	};
}

export function cloneDraft(draft: OnboardingDraft): OnboardingDraft {
	return structuredClone(draft);
}

export function resumeStepFor(
	steps: readonly StepId[],
	lastCompletedStep: string | null,
): { step: StepId; index: number } {
	if (steps.length === 0) return { step: "welcome", index: 0 };
	if (!lastCompletedStep) return { step: steps[0]!, index: 0 };
	const index = steps.indexOf(lastCompletedStep as StepId);
	if (index < 0) return { step: steps[0]!, index: 0 };
	if (index >= steps.length - 1) return { step: steps[index]!, index };
	return { step: steps[index + 1]!, index: index + 1 };
}

export function previousStep(steps: readonly StepId[], current: StepId): StepId | undefined {
	const index = steps.indexOf(current);
	if (index <= 0) return undefined;
	return steps[index - 1];
}

export function nextStep(steps: readonly StepId[], current: StepId): StepId | undefined {
	const index = steps.indexOf(current);
	if (index < 0 || index >= steps.length - 1) return undefined;
	return steps[index + 1];
}

function cleanString(value: unknown, maxLength = 256): string | null {
	if (typeof value !== "string") return null;
	const trimmed = value.trim();
	if (!trimmed || trimmed.length > maxLength) return null;
	if (/[\u0000-\u001f\u007f]/.test(trimmed)) return null;
	return trimmed;
}

const SECRET_LIKE_PATTERNS: readonly RegExp[] = [
	/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{10,}\b/g,
	/\bgithub_pat_[A-Za-z0-9_]{10,}\b/g,
	/\bsk-[A-Za-z0-9_-]{8,}\b/g,
	/\bxox[abprs]-[A-Za-z0-9-]{8,}\b/g,
	/\b(?:AKIA|ASIA)[A-Z0-9]{12,}\b/g,
	/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}\b/gi,
];

/** Mask credential-shaped substrings before persisting or rendering free text. */
export function redactSecretLikeText(value: string): string {
	let redacted = value;
	for (const pattern of SECRET_LIKE_PATTERNS) {
		redacted = redacted.replace(pattern, "[redacted]");
	}
	return redacted;
}

function isThinkingLevel(value: unknown): value is ThinkingLevel {
	return typeof value === "string" && (THINKING_LEVELS as readonly string[]).includes(value);
}

function isDelegationMode(value: unknown): value is DelegationMode {
	return typeof value === "string" && (DELEGATION_MODES as readonly string[]).includes(value);
}

function isOnboardingMode(value: unknown): value is OnboardingMode {
	return typeof value === "string" && (ONBOARDING_MODES as readonly string[]).includes(value);
}

function isOnboardingScope(value: unknown): value is OnboardingScope {
	return typeof value === "string" && (ONBOARDING_SCOPES as readonly string[]).includes(value);
}

function allowedPreferenceValue(id: string, value: unknown): PreferenceValue | undefined {
	const definition = PREFERENCE_DEFINITIONS.find((item) => item.id === id);
	if (!definition) return undefined;
	return definition.values.find((allowed) => Object.is(allowed, value));
}

export interface PersistedIntegrationEvidence {
	presence: "present" | "missing" | "unknown";
	configuration: "configured" | "missing" | "partial" | "invalid" | "unknown";
	authentication: "configured" | "missing" | "invalid" | "unknown" | "not-applicable";
	verification: "unverified" | "verified" | "failed" | "skipped";
}

export type SafeIntegrationResult = IntegrationCheckResult & {
	evidence: PersistedIntegrationEvidence;
};

function pickEvidenceValue<T extends string>(
	value: unknown,
	allowed: readonly T[],
	fallback: T,
): T {
	return typeof value === "string" && (allowed as readonly string[]).includes(value)
		? (value as T)
		: fallback;
}

function sanitizeIntegrationEvidence(
	value: unknown,
	status: IntegrationStatus,
): PersistedIntegrationEvidence {
	const record =
		value && typeof value === "object" && !Array.isArray(value)
			? (value as Record<string, unknown>)
			: {};
	return {
		presence: pickEvidenceValue(record.presence, ["present", "missing", "unknown"], "unknown"),
		configuration: pickEvidenceValue(
			record.configuration,
			["configured", "missing", "partial", "invalid", "unknown"],
			status === "configured" ? "configured" : status === "missing" ? "missing" : "unknown",
		),
		authentication: pickEvidenceValue(
			record.authentication,
			["configured", "missing", "invalid", "unknown", "not-applicable"],
			status === "configured" ? "configured" : status === "missing" ? "missing" : "unknown",
		),
		verification: pickEvidenceValue(
			record.verification,
			["unverified", "verified", "failed", "skipped"],
			status === "skipped" ? "skipped" : "unverified",
		),
	};
}

function cleanTimestamp(value: unknown): string | undefined {
	const text = cleanString(value, 64);
	if (!text || !Number.isFinite(Date.parse(text))) return undefined;
	return text;
}

/**
 * Persist only fixed diagnostic summaries and structured evidence. Never copy
 * summary/detail free text (for example parser messages or command output) into
 * progress: those may contain credentials that pattern matching cannot catch.
 */
function fixedIntegrationSummary(id: IntegrationId, status: IntegrationStatus): string {
	if (status === "configured") {
		switch (id) {
			case "gh":
				return "GitHub CLI configuration is present";
			case "jira":
				return "Jira HTTPS base URL and token file are present";
			case "brave":
				return "BRAVE_API_KEY is present in the environment";
			case "mcp":
				return "MCP servers are configured";
			case "docker":
				return "Docker configuration is present";
			case "devcontainers":
				return "Devcontainer configuration is present";
		}
	}
	if (status === "missing") {
		switch (id) {
			case "gh":
				return "GitHub CLI authentication was not detected locally";
			case "jira":
				return "Jira configuration is missing";
			case "brave":
				return "BRAVE_API_KEY is not set";
			case "mcp":
				return "No MCP servers are configured";
			case "docker":
				return "Docker socket or DOCKER_HOST was not detected";
			case "devcontainers":
				return "No devcontainer configuration was found";
		}
	}
	if (status === "skipped") return "Integration check skipped";
	return "Integration check reported a warning";
}

function fixedIntegrationDetail(evidence: PersistedIntegrationEvidence): string {
	return `Structured evidence: presence=${evidence.presence}; configuration=${evidence.configuration}; authentication=${evidence.authentication}; verification=${evidence.verification}. Raw diagnostic text is not persisted ([redacted]).`;
}

function sanitizeIntegrationResult(
	id: IntegrationId,
	value: unknown,
): SafeIntegrationResult | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	const record = value as Record<string, unknown>;
	const status = record.status;
	if (
		status !== "configured" &&
		status !== "missing" &&
		status !== "warning" &&
		status !== "skipped"
	) {
		return undefined;
	}
	const evidence = sanitizeIntegrationEvidence(record.evidence, status as IntegrationStatus);
	const checkedAt = cleanTimestamp(record.checkedAt);
	return {
		id,
		label: INTEGRATION_LABELS[id],
		status: status as IntegrationStatus,
		summary: fixedIntegrationSummary(id, status as IntegrationStatus),
		detail: fixedIntegrationDetail(evidence),
		evidence,
		...(checkedAt ? { checkedAt } : {}),
	};
}

/**
 * Build the safe persistence representation of a draft. Unknown keys, free-form
 * text, and any non-whitelisted values are dropped.
 */
export function sanitizeDraft(draft: Partial<OnboardingDraft> | undefined): Record<string, unknown> {
	const source = draft && typeof draft === "object" ? draft : {};
	const mode = isOnboardingMode(source.mode) ? source.mode : "quick";
	const scope = isOnboardingScope(source.scope) ? source.scope : "global";

	let model: Record<string, unknown> = { kind: "keep" };
	const rawModel = source.model;
	if (rawModel?.kind === "clear") {
		model = { kind: "clear" };
	} else if (rawModel?.kind === "model") {
		const provider = cleanString(rawModel.provider);
		const modelId = cleanString(rawModel.model);
		if (provider && modelId) model = { kind: "model", provider, model: modelId };
	}

	const thinking = isThinkingLevel(source.thinking) ? source.thinking : "keep";
	const delegationMode = isDelegationMode(source.delegationMode) ? source.delegationMode : "keep";

	const roles: Record<string, unknown> = {};
	const rawRoles = source.roles;
	if (rawRoles && typeof rawRoles === "object" && !Array.isArray(rawRoles)) {
		for (const role of ALL_ROLES) {
			const rawRole = (rawRoles as Record<string, unknown>)[role];
			if (!rawRole || typeof rawRole !== "object" || Array.isArray(rawRole)) continue;
			const record = rawRole as Record<string, unknown>;
			const roleOut: Record<string, unknown> = {};
			if (record.model && typeof record.model === "object" && !Array.isArray(record.model)) {
				const rawRoleModel = record.model as Record<string, unknown>;
				if (rawRoleModel.kind === "inherit") {
					roleOut.model = { kind: "inherit" };
				} else if (rawRoleModel.kind === "model") {
					const provider = cleanString(rawRoleModel.provider);
					const modelId = cleanString(rawRoleModel.model);
					if (provider && modelId) roleOut.model = { kind: "model", provider, model: modelId };
				}
			}
			if (isThinkingLevel(record.thinking)) roleOut.thinking = record.thinking;
			if (typeof record.enabled === "boolean") roleOut.enabled = record.enabled;
			if (Array.isArray(record.tools)) {
				const tools = [
					...new Set(
						record.tools
							.map((item) => cleanString(item, 128)?.toLowerCase())
							.filter((item): item is string => Boolean(item)),
					),
				];
				roleOut.tools = tools;
			}
			if (Object.keys(roleOut).length > 0) roles[role] = roleOut;
		}
	}

	const preferences: Record<string, PreferenceValue> = {};
	const rawPreferences = source.preferences;
	if (rawPreferences && typeof rawPreferences === "object" && !Array.isArray(rawPreferences)) {
		for (const [id, value] of Object.entries(rawPreferences as Record<string, unknown>)) {
			const allowed = allowedPreferenceValue(id, value);
			if (allowed !== undefined) preferences[id] = allowed;
		}
	}

	const integrations: Record<string, unknown> = {};
	const rawIntegrations = source.integrationResults;
	if (rawIntegrations && typeof rawIntegrations === "object" && !Array.isArray(rawIntegrations)) {
		for (const id of INTEGRATION_IDS) {
			const result = sanitizeIntegrationResult(
				id,
				(rawIntegrations as Record<string, unknown>)[id],
			);
			if (result) {
				integrations[id] = {
					status: result.status,
					summary: result.summary,
					detail: result.detail,
					evidence: result.evidence,
					...(result.checkedAt ? { checkedAt: result.checkedAt } : {}),
				};
			}
		}
	}

	return {
		mode,
		scope,
		model,
		thinking,
		delegationMode,
		roles,
		preferences,
		integrationResults: integrations,
	};
}

/** Hydrate a persisted sanitized draft into a complete, safe draft. */
export function hydrateDraft(value: unknown): OnboardingDraft {
	const draft = createDefaultDraft();
	if (!value || typeof value !== "object" || Array.isArray(value)) return draft;
	const record = value as Record<string, unknown>;
	if (isOnboardingMode(record.mode)) draft.mode = record.mode;
	if (isOnboardingScope(record.scope)) draft.scope = record.scope;

	if (record.model && typeof record.model === "object" && !Array.isArray(record.model)) {
		const model = record.model as Record<string, unknown>;
		if (model.kind === "clear") draft.model = { kind: "clear" };
		else if (model.kind === "model") {
			const provider = cleanString(model.provider);
			const modelId = cleanString(model.model);
			if (provider && modelId) draft.model = { kind: "model", provider, model: modelId };
		}
	}
	if (isThinkingLevel(record.thinking)) draft.thinking = record.thinking;
	if (isDelegationMode(record.delegationMode)) draft.delegationMode = record.delegationMode;

	if (record.roles && typeof record.roles === "object" && !Array.isArray(record.roles)) {
		for (const role of ALL_ROLES) {
			const rawRole = (record.roles as Record<string, unknown>)[role];
			if (!rawRole || typeof rawRole !== "object" || Array.isArray(rawRole)) continue;
			const roleRecord = rawRole as Record<string, unknown>;
			const roleDraft: RoleDraft = {};
			if (roleRecord.model && typeof roleRecord.model === "object" && !Array.isArray(roleRecord.model)) {
				const rawModel = roleRecord.model as Record<string, unknown>;
				if (rawModel.kind === "inherit") roleDraft.model = { kind: "inherit" };
				else if (rawModel.kind === "model") {
					const provider = cleanString(rawModel.provider);
					const modelId = cleanString(rawModel.model);
					if (provider && modelId) roleDraft.model = { kind: "model", provider, model: modelId };
				}
			}
			if (isThinkingLevel(roleRecord.thinking)) roleDraft.thinking = roleRecord.thinking;
			if (typeof roleRecord.enabled === "boolean") roleDraft.enabled = roleRecord.enabled;
			if (Array.isArray(roleRecord.tools)) {
				roleDraft.tools = [
					...new Set(
						roleRecord.tools
							.map((item) => cleanString(item, 128)?.toLowerCase())
							.filter((item): item is string => Boolean(item)),
					),
				];
			}
			if (Object.keys(roleDraft).length > 0) draft.roles[role] = roleDraft;
		}
	}

	if (record.preferences && typeof record.preferences === "object" && !Array.isArray(record.preferences)) {
		for (const [id, rawValue] of Object.entries(record.preferences as Record<string, unknown>)) {
			const allowed = allowedPreferenceValue(id, rawValue);
			if (allowed !== undefined) draft.preferences[id] = allowed;
		}
	}

	if (
		record.integrationResults &&
		typeof record.integrationResults === "object" &&
		!Array.isArray(record.integrationResults)
	) {
		for (const id of INTEGRATION_IDS) {
			const result = sanitizeIntegrationResult(
				id,
				(record.integrationResults as Record<string, unknown>)[id],
			);
			if (result) draft.integrationResults[id] = result;
		}
	}
	return draft;
}

export function isRoleName(value: string): value is RoleName {
	return (ALL_ROLES as readonly string[]).includes(value);
}
