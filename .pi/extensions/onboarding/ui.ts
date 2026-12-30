/**
 * Themed keyboard custom TUI dashboard for onboarding.
 *
 * One component owns the guided screen: progress, step navigation/revisit,
 * quick vs advanced paths, role editing, preferences, integration shortcuts,
 * and the review screen. It returns a result; the flow layer performs native
 * confirmations, backups, and writes.
 */

import { Key, matchesKey, truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";

import { READ_ONLY_WORKER_TOOLS, isReadOnlyWorkerToolRole } from "../orchestrator/events.ts";
import {
	ALL_ROLES,
	DELEGATION_MODES,
	DELEGATION_MODE_DESCRIPTIONS,
	INTEGRATION_IDS,
	INTEGRATION_LABELS,
	PREFERENCE_DEFINITIONS,
	PREFERENCE_INFO_ITEMS,
	ROLE_BASELINE_SKILLS,
	ROLE_DEFAULTS,
	THINKING_LEVELS,
	THINKING_LEVEL_DESCRIPTIONS,
	preferenceValueLabel,
	type IntegrationCheckResult,
	type IntegrationId,
	type OnboardingMode,
	type OnboardingScope,
	type PreferenceValue,
	type RoleName,
	type ThinkingLevel,
} from "./constants.ts";
import {
	cloneDraft,
	nextStep,
	previousStep,
	stepsForMode,
	type OnboardingDraft,
	type RoleDraft,
	type StepId,
} from "./draft.ts";
import type { ProviderModelGroup } from "./models.ts";
import { firstTaskProgressFor, type FirstTaskProgressInput } from "./first-task.ts";

export interface ThemeLike {
	fg?: (color: string, text: string) => string;
	bold?: (text: string) => string;
	italic?: (text: string) => string;
}

export interface TuiLike {
	requestRender?: () => void;
}

export interface KeybindingsLike {
	matches?: (data: string, id: string) => boolean;
}

export interface DashboardRoleBase {
	provider?: string;
	model?: string;
	inheritModel?: boolean;
	thinking?: string;
	enabled?: boolean;
	tools?: string[];
}

export interface DashboardScopeBaselines {
	roleBase: Record<string, DashboardRoleBase>;
	currentDefaults: {
		defaultProvider?: string;
		defaultModel?: string;
		defaultThinkingLevel?: string;
	};
	currentEffectiveThinking?: string;
	currentDelegationMode?: string;
	effectiveDelegationMode?: string;
	delegationPrecedenceLines?: string[];
	currentPreferences?: Record<string, { saved?: PreferenceValue; display: string }>;
}

export interface DashboardEnvironment extends DashboardScopeBaselines {
	draft: OnboardingDraft;
	startStep: StepId;
	lastCompletedStep: string | null;
	trusted: boolean;
	agentDir: string;
	projectDir: string;
	modelGroups: ProviderModelGroup[];
	modelWarnings?: string[];
	modelGuidance?: string[];
	availableTools: string[];
	integrationResults: Record<string, IntegrationCheckResult>;
	buildPreview: (draft: OnboardingDraft) => { ok: boolean; errors: string[]; lines: string[] };
	onProgress?: (step: StepId, lastCompletedStep: string | null, draft: OnboardingDraft) => void;
	/** Reload effective settings/role/delegation baselines for the selected scope. */
	loadScopeBaselines?: (scope: OnboardingScope) => DashboardScopeBaselines;
	/** Optional read-only run/status progress rendered only with adaptive opt-in. */
	adaptiveProgress?: FirstTaskProgressInput;
	adaptiveEnv?: NodeJS.ProcessEnv;
}

export type DashboardResult =
	| {
			type: "apply" | "cancel" | "skip" | "refresh-models" | "first-task";
			draft: OnboardingDraft;
			step: StepId;
			lastCompletedStep: string | null;
	  }
	| {
			type: "integration";
			id: IntegrationId;
			draft: OnboardingDraft;
			step: StepId;
			lastCompletedStep: string | null;
	  };

export interface DashboardComponent {
	render: (width: number) => string[];
	invalidate: () => void;
	handleInput: (data: string) => void;
}

type View =
	| { kind: "step"; step: StepId }
	| { kind: "help" }
	| { kind: "role"; role: RoleName }
	| { kind: "role-model"; role: RoleName }
	| { kind: "role-thinking"; role: RoleName }
	| { kind: "role-tools"; role: RoleName }
	| { kind: "pref"; id: string }
	| { kind: "pref-info"; id: string };

interface Option {
	value: string;
	label: string;
	description?: string;
	header?: boolean;
	disabled?: boolean;
	checked?: boolean;
	data?: unknown;
}

interface ViewData {
	title: string;
	contentLines: string[];
	options: Option[];
	isSubview: boolean;
}

function themed(theme: ThemeLike | undefined, style: "fg" | "bold", colorOrText: string, maybeText?: string): string {
	if (!theme) return maybeText ?? colorOrText;
	try {
		if (style === "fg" && typeof theme.fg === "function" && maybeText !== undefined) {
			return theme.fg(colorOrText, maybeText);
		}
		if (style === "bold" && typeof theme.bold === "function") {
			return theme.bold(colorOrText);
		}
	} catch {
		// fall back to plain text
	}
	return maybeText ?? colorOrText;
}

function fg(theme: ThemeLike | undefined, color: string, text: string): string {
	return themed(theme, "fg", color, text);
}

function bold(theme: ThemeLike | undefined, text: string): string {
	return themed(theme, "bold", text);
}

export function renderProgressBar(done: number, total: number, width = 18): string {
	const safeTotal = Math.max(1, total);
	const clamped = Math.max(0, Math.min(safeTotal, done));
	const filled = Math.round((clamped / safeTotal) * width);
	return `[${"#".repeat(filled)}${"-".repeat(Math.max(0, width - filled))}]`;
}

function cloneData<T>(value: T): T {
	if (Array.isArray(value)) return [...value] as unknown as T;
	if (value && typeof value === "object") return structuredClone(value);
	return value;
}

function isRoleName(value: string): value is RoleName {
	return (ALL_ROLES as readonly string[]).includes(value);
}

export function createOnboardingDashboardComponent(
	env: DashboardEnvironment,
	tui: TuiLike | undefined,
	theme: ThemeLike | undefined,
	keybindings: KeybindingsLike | undefined,
	done: (result: DashboardResult) => void,
): DashboardComponent {
	let draft = cloneDraft(env.draft);
	let scopeBaselines: DashboardScopeBaselines = {
		roleBase: env.roleBase,
		currentDefaults: env.currentDefaults,
		currentEffectiveThinking: env.currentEffectiveThinking,
		currentDelegationMode: env.currentDelegationMode,
		effectiveDelegationMode: env.effectiveDelegationMode,
		delegationPrecedenceLines: env.delegationPrecedenceLines,
		currentPreferences: env.currentPreferences,
	};
	const draftsByScope: Partial<Record<OnboardingScope, OnboardingDraft>> = {
		[draft.scope]: draft,
	};
	let activeStep: StepId = env.startStep;
	let view: View = { kind: "step", step: env.startStep };
	let helpReturnView: View | undefined;
	let completedStep = env.lastCompletedStep;
	let selected = 0;
	let progressExpanded = false;
	let cachedWidth: number | undefined;
	let cachedLines: string[] | undefined;
	let closed = false;
	let previewCache:
		| { draft: OnboardingDraft; result: { ok: boolean; errors: string[]; lines: string[] } }
		| undefined;

	const requestRender = (): void => {
		try {
			tui?.requestRender?.();
		} catch {
			// render requests are best effort
		}
	};

	const invalidate = (): void => {
		cachedWidth = undefined;
		cachedLines = undefined;
		previewCache = undefined;
	};

	const touch = (): void => {
		invalidate();
		requestRender();
	};

	const currentTopStep = (): StepId => (view.kind === "step" ? view.step : activeStep);

	const roleBase = (role: RoleName): DashboardRoleBase => scopeBaselines.roleBase[role] ?? {};

	const effectiveRole = (role: RoleName): {
		modelSummary: string;
		thinking: string;
		enabled: boolean;
		tools: string[] | null;
	} => {
		const defaults = ROLE_DEFAULTS[role];
		const base = roleBase(role);
		const roleDraft: RoleDraft = draft.roles[role] ?? {};
		let modelSummary = "inherit parent model";
		if (roleDraft.model?.kind === "inherit") modelSummary = "inherit parent model";
		else if (roleDraft.model?.kind === "model") {
			modelSummary = `${roleDraft.model.provider}/${roleDraft.model.model}`;
		} else if (base.inheritModel !== true && typeof base.provider === "string" && typeof base.model === "string") {
			modelSummary = `${base.provider}/${base.model}`;
		}
		const thinking =
			roleDraft.thinking ??
			(typeof base.thinking === "string" ? base.thinking : defaults.thinking);
		const enabled =
			roleDraft.enabled ?? (typeof base.enabled === "boolean" ? base.enabled : defaults.enabled);
		const baseTools =
			Array.isArray(base.tools) && base.tools.every((tool) => typeof tool === "string")
				? [...base.tools]
				: null;
		const tools = roleDraft.tools ?? baseTools ?? (defaults.tools ? [...defaults.tools] : null);
		return { modelSummary, thinking, enabled, tools };
	};

	const sortedAvailableTools = (): string[] => {
		const fallback = [
			"read",
			"bash",
			"edit",
			"write",
			"grep",
			"find",
			"ls",
			"subagent",
			"codemode",
			"tool_search",
		];
		return [...new Set([...(env.availableTools ?? []), ...fallback])].sort((a, b) => a.localeCompare(b));
	};

	const allowedToolsForRole = (role: RoleName): string[] => {
		if (isReadOnlyWorkerToolRole(role)) return [...READ_ONLY_WORKER_TOOLS].sort((a, b) => a.localeCompare(b));
		return sortedAvailableTools();
	};

	const appendModelOptions = (options: Option[], groups: ProviderModelGroup[]): void => {
		if (groups.length === 0) {
			options.push({
				value: "no-models",
				label: "No authenticated models found — run /login or configure provider environment; keeping current is safe.",
				header: true,
			});
			return;
		}
		for (const group of groups) {
			options.push({
				value: `provider:${group.provider}`,
				label: `${group.displayName} (${group.provider})`,
				header: true,
			});
			for (const model of group.models) {
				const label = model.name && model.name !== model.id ? `${model.name} (${model.id})` : model.id;
				options.push({
					value: `model:${group.provider}:${model.id}`,
					label,
					description: model.reasoning ? "reasoning model" : "chat model",
					data: { kind: "model", provider: group.provider, model: model.id },
				});
			}
		}
	};

	const locateStepForMode = (step: StepId, mode: OnboardingMode): StepId => {
		const steps = stepsForMode(mode);
		return steps.includes(step) ? step : steps[0]!;
	};

	const buildViewData = (): ViewData => {
		const steps = stepsForMode(draft.mode);
		if (view.kind === "step" && !steps.includes(view.step)) {
			view = { kind: "step", step: locateStepForMode(view.step, draft.mode) };
		}
		if (view.kind === "step") activeStep = view.step;
		if (view.kind === "role" || view.kind === "role-model" || view.kind === "role-thinking" || view.kind === "role-tools") {
			if (!isRoleName(view.role)) {
				view = { kind: "step", step: "roles" };
				activeStep = "roles";
			}
		}
		if (view.kind === "pref-info" || view.kind === "pref") {
			const known = view.kind === "pref-info"
				? PREFERENCE_INFO_ITEMS.some((item) => item.id === (view as { id: string }).id)
				: PREFERENCE_DEFINITIONS.some((item) => item.id === (view as { id: string }).id);
			if (!known) {
				view = { kind: "step", step: "preferences" };
				activeStep = "preferences";
			}
		}

		if (view.kind === "help") {
			return {
				title: "Help & saved progress",
				contentLines: [
					"Controls: ↑/↓ or k/j move · Enter select · Esc or ← back/cancel · → or n next · b/← previous · s skip section · ? help · q pause & resume later (Esc backs out of subviews, q pauses).",
					`Saved on exit: safe draft progress (mode, scope, completed step, and whitelisted choices) is saved to ${env.agentDir}/onboarding.json. Settings and delegation files are not changed until Review → Apply is confirmed; provider logins, tokens, and other secrets are never stored, so credentials may need re-entry via /login or environment variables.`,
					"Skipping a section advances and keeps its current choices; it does not reset settings. Skipping onboarding from Welcome or Review dismisses startup invitations, while /onboarding always remains available manually.",
					"Back and revisit do not undo saved settings. Apply writes only the previewed diff, backs up existing files privately, and asks you to run /reload; quitting before confirming Apply requires re-confirming on resume.",
				],
				options: [{ value: "back", label: "Back (Esc)" }],
				isSubview: true,
			};
		}

		if (view.kind === "role") {
			const role = view.role;
			const info = effectiveRole(role);
			const defaults = ROLE_DEFAULTS[role];
			const skills = ROLE_BASELINE_SKILLS[role];
			return {
				title: `Role: ${role}`,
				contentLines: [
					defaults.description,
					`Model: ${info.modelSummary} · thinking ${info.thinking} · ${info.enabled ? "enabled" : "disabled"}`,
					`Baseline skills mounted by subagent: ${skills.length > 0 ? skills.join(", ") : "none (skills can still be passed explicitly)"}`,
					"All six roles can inherit the parent model; overrides are written only to the selected scope.",
				],
				options: [
					{
						value: "model",
						label: `Model: ${info.modelSummary}`,
						description: "Inherit the parent model or pick any available provider/model.",
					},
					{
						value: "thinking",
						label: `Thinking: ${info.thinking}`,
						description: "Choose the role's thinking level.",
					},
					{
						value: "enabled",
						label: `Enabled: ${info.enabled ? "yes" : "no"}`,
						description: "Press enter to toggle the role's enabled state for this scope.",
					},
					{
						value: "tools",
						label: `Tools: ${info.tools ? info.tools.join(", ") || "(none)" : "full default toolset"}`,
						description: "Supported advanced tools for this role; read-only roles stay restricted.",
					},
					{ value: "back", label: "Back to roles" },
				],
				isSubview: true,
			};
		}

		if (view.kind === "role-model") {
			const options: Option[] = [
				{
					value: "inherit",
					label: "Inherit parent model",
					description: "Removes an explicit role provider/model override in this scope.",
					data: { kind: "inherit" },
				},
			];
			appendModelOptions(options, env.modelGroups);
			return {
				title: `Role model: ${view.role}`,
				contentLines: ["Dynamic available registry models grouped by provider; no presets are hardcoded."],
				options,
				isSubview: true,
			};
		}

		if (view.kind === "role-thinking") {
			const role = view.role;
			const info = effectiveRole(role);
			const options: Option[] = [
				{
					value: "keep",
					label: "Keep current/default",
					description: `Leave the role's thinking at ${info.thinking}.`,
					data: undefined,
				},
				...THINKING_LEVELS.map((level) => ({
					value: `thinking:${level}`,
					label: level,
					description: THINKING_LEVEL_DESCRIPTIONS[level],
					data: level,
				})),
			];
			return {
				title: `Role thinking: ${role}`,
				contentLines: ["Pi clamps unsupported levels to the selected model's capabilities."],
				options,
				isSubview: true,
			};
		}

		if (view.kind === "role-tools") {
			const role = view.role;
			const info = effectiveRole(role);
			const allowed = allowedToolsForRole(role);
			const currentSet = new Set(
				info.tools ?? (isReadOnlyWorkerToolRole(role) ? [] : sortedAvailableTools()),
			);
			const skills = ROLE_BASELINE_SKILLS[role];
			const options: Option[] = allowed.map((tool) => ({
				value: `toggle:${tool}`,
				label: tool,
				checked: currentSet.has(tool),
				description: isReadOnlyWorkerToolRole(role) ? "read-only role allowed tool" : "supported tool",
				data: tool,
			}));
			options.push({ value: "done", label: "Done" });
			return {
				title: `Role tools: ${role}`,
				contentLines: [
					isReadOnlyWorkerToolRole(role)
						? `Read-only role: only ${allowed.join(", ")} are accepted by the real delegation reader.`
						: "Supported tools for this role (advanced; defaults are preserved unless toggled).",
					`Baseline skills: ${skills.length > 0 ? skills.join(", ") : "none"}`,
				],
				options,
				isSubview: true,
			};
		}

		if (view.kind === "pref") {
			const definition = PREFERENCE_DEFINITIONS.find((item) => item.id === view.id);
			if (!definition) {
				view = { kind: "step", step: "preferences" };
			} else {
				const current = scopeBaselines.currentPreferences?.[definition.id]?.display ?? "not set (Pi default)";
				const options: Option[] = [
					{
						value: "keep",
						label: "Keep current (no change)",
						description: `Leave this setting untouched (current saved value: ${current}).`,
						data: { keep: true },
					},
					...definition.values.map((value) => ({
						value: `value:${String(value)}`,
						label: preferenceValueLabel(value),
						data: { value },
					})),
				];
				return {
					title: `Preference: ${definition.label}`,
					contentLines: [
						definition.description,
						`Current owner/saved value: ${current}.`,
						"Only this setting is written; all unrelated settings are preserved.",
					],
					options,
					isSubview: true,
				};
			}
		}

		if (view.kind === "pref-info") {
			const item = PREFERENCE_INFO_ITEMS.find((entry) => entry.id === view.id);
			if (!item) {
				view = { kind: "step", step: "preferences" };
			} else {
				return {
					title: `Info: ${item.label}`,
					contentLines: [
						"Informational only: onboarding does not change this setting.",
						item.description,
						`Trade-off: ${item.tradeoff}`,
						`Native control: ${item.nativeControl}`,
					],
					options: [{ value: "back", label: "Back (Esc)" }],
					isSubview: true,
				};
			}
		}

		const step = (view as { kind: "step"; step: StepId }).step;
		if (step === "welcome") {
			return {
				title: "Welcome to Pi onboarding",
				contentLines: [
					"This guide configures the active Pi agent dir by default, with optional explicit trusted-project overrides.",
					`Settings and delegation files are not written until you preview and confirm. Safe progress (choices only, no secrets) is saved to ${env.agentDir}/onboarding.json so quit/resume keeps your place; backups are created before existing files are replaced.`,
					"Quick defaults covers scope, main model/thinking, and delegation mode. Advanced adds six roles, integrations, preferences, and a feature guide.",
				],
				options: [
					{
						value: "quick",
						label: "Quick defaults",
						description: "Fast guided setup; keeps untouched defaults and preserves unrelated settings.",
						data: "quick",
					},
					{
						value: "advanced",
						label: "Advanced setup",
						description: "Quick setup plus role overrides, supported tools/skills, integrations, preferences, and feature guide.",
						data: "advanced",
					},
					{
						value: "skip",
						label: "Skip onboarding",
						description: "Dismiss; do not prompt on startup again. Run /onboarding anytime to return.",
					},
					{
						value: "quit",
						label: "Quit and resume later",
						description: "Save progress and pause; startup can offer to resume next time.",
					},
					{
						value: "help",
						label: "Help & what is saved",
						description: "Controls, saved progress, skip vs reset, and re-entry notes.",
					},
					{
						value: "first-task",
						label: "Start a small real task in this repository",
						description:
							"Guided session-only first task with plain review/edit/editor handoff and consent before any action; labeled examples never satisfy ONB-03.",
					},
				],
				isSubview: false,
			};
		}

		if (step === "scope") {
			const options: Option[] = [
				{
					value: "global",
					label: `Global — ${env.agentDir}`,
					description: "Default: writes settings.json and orchestrator-delegation.json in the active Pi agent dir.",
					data: "global",
				},
			];
			if (env.trusted) {
				options.push({
					value: "project",
					label: `Project overrides — ${env.projectDir}`,
					description: "Explicit trusted project overrides: .pi/settings.json and .pi/orchestrator.json#delegation. Project settings take precedence only in trusted projects.",
					data: "project",
				});
			} else {
				options.push({
					value: "project-blocked",
					label: "Project overrides unavailable — project is not trusted",
					description: "Trust the project first if you want project-local overrides. Global scope is unaffected.",
					disabled: true,
				});
			}
			return {
				title: "Configuration scope",
				contentLines: [
					"Global config applies everywhere. Project overrides are explicit and only honored when the project is trusted; untrusted projects ignore them.",
					`Onboarding progress stays in ${env.agentDir}/onboarding.json.`,
				],
				options,
				isSubview: false,
			};
		}

		if (step === "model") {
			const { defaultProvider, defaultModel } = scopeBaselines.currentDefaults;
			const current =
				defaultProvider || defaultModel
					? `${defaultProvider ?? "(unset)"}/${defaultModel ?? "(unset)"}`
					: "Pi automatic (no saved default)";
			const options: Option[] = [
				{
					value: "keep",
					label: "Keep current default",
					description: `Current: ${current}`,
					data: { kind: "keep" },
				},
			];
			if (defaultProvider || defaultModel) {
				options.push({
					value: "clear",
					label: "Clear saved default (use Pi automatic)",
					description: "Removes defaultProvider and defaultModel from the selected settings file.",
					data: { kind: "clear" },
				});
			}
			appendModelOptions(options, env.modelGroups);
			options.push({
				value: "refresh-models",
				label: "Refresh available models",
				description: "Reload Pi's model registry after /login or provider changes; no credentials are collected or stored.",
			});
			const noticeLines = [...new Set([...(env.modelWarnings ?? []), ...(env.modelGuidance ?? [])])].slice(0, 6);
			return {
				title: "Main model",
				contentLines: [
					"Models come from the active model registry and are grouped by provider; no presets are hardcoded. Unchanged defaults are preserved.",
					...(env.modelGroups.length === 0
						? ["No authenticated models are available yet: run /login <provider> (or set its API key environment), then Refresh available models."]
						: []),
					...noticeLines,
				],
				options,
				isSubview: false,
			};
		}

		if (step === "thinking") {
			const current = scopeBaselines.currentEffectiveThinking ?? scopeBaselines.currentDefaults.defaultThinkingLevel ?? "medium (Pi default)";
			return {
				title: "Main thinking level",
				contentLines: ["Sets defaultThinkingLevel for new sessions. Pi clamps levels to what the model supports."],
				options: [
					{
						value: "keep",
						label: "Keep current startup level",
						description: `Current effective: ${current}`,
						data: "keep",
					},
					...THINKING_LEVELS.map((level) => ({
						value: `thinking:${level}`,
						label: level,
						description: THINKING_LEVEL_DESCRIPTIONS[level],
						data: level,
					})),
				],
				isSubview: false,
			};
		}

		if (step === "delegation") {
			const current = scopeBaselines.currentDelegationMode ?? "warn (default)";
			const effective = scopeBaselines.effectiveDelegationMode ?? current;
			return {
				title: "Delegation mode",
				contentLines: [
					"Delegation keeps exploration, multi-file edits, builds, and reviews in dedicated subagents. Modes are explicit and never silently weakened.",
					`Saved target mode: ${current}. Effective runtime mode: ${effective}. Onboarding saves persisted files only; session /delegation overrides are not saved.`,
					...(scopeBaselines.delegationPrecedenceLines ?? []),
				],
				options: [
					{
						value: "keep",
						label: "Keep current mode",
						description: `Current saved: ${current}. Effective runtime: ${effective}.`,
						data: "keep",
					},
					...DELEGATION_MODES.map((mode) => ({
						value: `mode:${mode}`,
						label: mode === "warn" ? "warn (recommended default)" : mode,
						description: DELEGATION_MODE_DESCRIPTIONS[mode],
						data: mode,
					})),
				],
				isSubview: false,
			};
		}

		if (step === "roles") {
			const options: Option[] = ALL_ROLES.map((role) => {
				const info = effectiveRole(role);
				const skills = ROLE_BASELINE_SKILLS[role];
				return {
					value: `role:${role}`,
					label: `${role} — ${info.modelSummary}, thinking ${info.thinking}, ${info.enabled ? "enabled" : "disabled"}`,
					description: `${ROLE_DEFAULTS[role].description}. Tools: ${info.tools ? info.tools.join(", ") || "(none)" : "full default toolset"}. Baseline skills: ${skills.length > 0 ? skills.join(", ") : "none"}.`,
					data: role,
				};
			});
			options.push({ value: "continue", label: "Continue" });
			return {
				title: "Subagent roles",
				contentLines: [
					"All six roles can inherit the parent model or use a provider/model override. Tools are supported advanced settings; baseline skills are shown for discovery.",
				],
				options,
				isSubview: false,
			};
		}

		if (step === "integrations") {
			const options: Option[] = INTEGRATION_IDS.map((id) => {
				const result = draft.integrationResults[id] ?? env.integrationResults[id];
				const evidence = (result as IntegrationCheckResult & { evidence?: { verification?: string } } | undefined)?.evidence;
				return {
					value: `integration:${id}`,
					label: `${INTEGRATION_LABELS[id]}: ${result?.status ?? "not checked"}${evidence?.verification ? ` (${evidence.verification})` : ""}`,
					description: result?.summary ?? "Press enter for guided local checks/actions. Network actions always ask first.",
					data: id,
				};
			});
			options.push({ value: "continue", label: "Continue" });
			return {
				title: "Integrations (skippable)",
				contentLines: [
					"Local checks inspect env/file presence only. Any network or server-connection check asks for explicit consent immediately before running.",
					"Select an integration for guided checks/actions, or press s to skip this step.",
				],
				options,
				isSubview: false,
			};
		}

		if (step === "preferences") {
			const options: Option[] = PREFERENCE_DEFINITIONS.filter(
				(definition) => definition.scope !== "global" || draft.scope === "global",
			).map((definition) => {
				const value = draft.preferences[definition.id];
				const selected = value === undefined ? "keep current" : preferenceValueLabel(value);
				const current = scopeBaselines.currentPreferences?.[definition.id]?.display ?? "not set (Pi default)";
				return {
					value: `pref:${definition.id}`,
					label: `${definition.label}: ${selected} (current: ${current})`,
					description: definition.description,
					data: definition.id,
				};
			});
			for (const item of PREFERENCE_INFO_ITEMS) {
				options.push({
					value: `pref-info:${item.id}`,
					label: `Info: ${item.label}`,
					description: item.description,
					data: item.id,
				});
			}
			options.push({ value: "continue", label: "Continue" });
			return {
				title: "Preferences",
				contentLines: [
					"Only real supported Pi settings are offered. Unrelated keys and defaults are preserved; security-sensitive settings such as project trust are not changed here.",
					"Info entries are informational only and link to native controls; they never change settings.",
				],
				options,
				isSubview: false,
			};
		}

		if (step === "guide") {
			const activeTools = (env.availableTools ?? []).slice(0, 24).join(", ");
			return {
				title: "Feature discovery & getting started",
				contentLines: [
					"Bundled features: /onboarding guide, /model + /thinking, /delegation (warn/enforce/off + six roles), /todos, /review, /checkpoint + /undo, /mcp, session cost status, web_search/web_fetch, Jira tools, RTK command savings.",
					`Currently available tools: ${activeTools || "discovered at runtime"}.`,
					"Skills: use /skill:<name> for user-invoked skills; model-invoked skills load when their descriptions match.",
					"Getting started: 1) confirm your model and thinking. 2) keep delegation on warn until you want enforcement. 3) enable only the integrations you use. 4) run /reload after applying config edits. 5) revisit with /onboarding [status|doctor|models|delegation|integrations|preferences].",
					"Overrides: global agent-dir config is the default; trusted project .pi/settings.json and .pi/orchestrator.json#delegation override it only in trusted projects.",
				],
				options: [
					{ value: "continue", label: "Continue to review" },
					{ value: "first-task", label: "Start a small real task in this repository" },
					{ value: "back", label: "Back" },
					{ value: "quit", label: "Quit and resume later" },
				],
				isSubview: false,
			};
		}

		// Review
		if (!previewCache || previewCache.draft !== draft) {
			let result: { ok: boolean; errors: string[]; lines: string[] };
			try {
				result = env.buildPreview(draft);
			} catch (error) {
				result = {
					ok: false,
					errors: [error instanceof Error ? error.message : String(error)],
					lines: [`Cannot preview changes: ${error instanceof Error ? error.message : String(error)}`],
				};
			}
			previewCache = { draft: draft, result };
		}
		const preview = previewCache.result;
		const contentLines = [
			...preview.lines,
			"",
			"Applying asks for confirmation, creates backups of existing files, validates the written JSON, and uses atomic writes.",
			"Run /reload after applying to activate changes in this session; new sessions pick them up automatically.",
		];
		const options: Option[] = [
			{
				value: "apply",
				label: preview.ok ? "Apply changes" : "Apply changes (fix configuration errors first)",
				description: "Preview the exact file/key changes above, then confirm in a native prompt.",
				disabled: !preview.ok,
			},
			{ value: "back", label: "Back to previous step" },
			{ value: "quit", label: "Quit and resume later" },
			{ value: "skip", label: "Skip onboarding (dismiss reminders; saved draft kept)" },
		];
		return {
			title: "Review changes",
			contentLines,
			options,
			isSubview: false,
		};
	};

	const firstSelectable = (options: Option[]): number => {
		const index = options.findIndex((option) => !option.header && !option.disabled);
		return index >= 0 ? index : 0;
	};

	const setView = (next: View, resetSelection = true): void => {
		view = next;
		if (next.kind === "step") activeStep = next.step;
		if (resetSelection) {
			const data = buildViewData();
			selected = firstSelectable(data.options);
		}
		touch();
	};

	const switchScope = (nextScope: OnboardingScope): boolean => {
		if (nextScope === draft.scope) return true;
		const previousScope = draft.scope;
		let nextBaselines: DashboardScopeBaselines | undefined;
		if (env.loadScopeBaselines) {
			try {
				nextBaselines = env.loadScopeBaselines(nextScope);
			} catch {
				return false;
			}
		}
		draftsByScope[previousScope] = cloneDraft(draft);
		const cached = draftsByScope[nextScope];
		if (cached) {
			draft = cloneDraft(cached);
		} else {
			draft = {
				mode: draft.mode,
				scope: nextScope,
				model: { kind: "keep" },
				thinking: "keep",
				delegationMode: "keep",
				roles: {},
				preferences: {},
				integrationResults: structuredClone(draft.integrationResults),
			};
		}
		if (nextBaselines) {
			scopeBaselines = { ...scopeBaselines, ...nextBaselines };
		}
		touch();
		return true;
	};

	const openHelp = (): void => {
		if (view.kind === "help") return;
		helpReturnView = view;
		setView({ kind: "help" });
	};

	const closeHelp = (): void => {
		const next = helpReturnView ?? { kind: "step", step: activeStep };
		helpReturnView = undefined;
		setView(next);
	};

	const finish = (result: DashboardResult): void => {
		if (closed) return;
		closed = true;
		done(result);
	};

	const baseResult = (type: "apply" | "cancel" | "skip"): DashboardResult => ({
		type,
		draft: cloneDraft(draft),
		step: currentTopStep(),
		lastCompletedStep: completedStep,
	});

	const progressAndAdvance = (step: StepId): void => {
		completedStep = step;
		try {
			env.onProgress?.(step, completedStep, cloneDraft(draft));
		} catch {
			// Persistence is best effort while navigating; apply/cancel also persist.
		}
		const steps = stepsForMode(draft.mode);
		const next = nextStep(steps, step) ?? step;
		setView({ kind: "step", step: next });
	};

	const skipStep = (): void => {
		if (view.kind !== "step") {
			setView(parentView(view));
			return;
		}
		if (view.step === "welcome" || view.step === "review") {
			finish(baseResult("skip"));
			return;
		}
		progressAndAdvance(view.step);
	};

	const parentView = (current: View): View => {
		if (current.kind === "help") return helpReturnView ?? { kind: "step", step: activeStep };
		if (current.kind === "role-model" || current.kind === "role-thinking" || current.kind === "role-tools") {
			return { kind: "role", role: current.role };
		}
		if (current.kind === "role") return { kind: "step", step: "roles" };
		if (current.kind === "pref" || current.kind === "pref-info") return { kind: "step", step: "preferences" };
		return current;
	};

	const toggleTool = (role: RoleName, tool: string): void => {
		const info = effectiveRole(role);
		const current = new Set(
			info.tools ?? (isReadOnlyWorkerToolRole(role) ? [] : sortedAvailableTools()),
		);
		if (current.has(tool)) current.delete(tool);
		else current.add(tool);
		const nextTools = [...current].sort((a, b) => a.localeCompare(b));
		const roleDraft: RoleDraft = { ...(draft.roles[role] ?? {}), tools: nextTools };
		draft = { ...draft, roles: { ...draft.roles, [role]: roleDraft } };
		touch();
	};

	const selectOption = (option: Option): void => {
		if (!option || option.header || option.disabled) return;
		if (view.kind === "help") {
			closeHelp();
			return;
		}
		if (view.kind === "role") {
			if (option.value === "back") {
				setView({ kind: "step", step: "roles" });
				return;
			}
			if (option.value === "model") {
				setView({ kind: "role-model", role: view.role });
				return;
			}
			if (option.value === "thinking") {
				setView({ kind: "role-thinking", role: view.role });
				return;
			}
			if (option.value === "tools") {
				setView({ kind: "role-tools", role: view.role });
				return;
			}
			if (option.value === "enabled") {
				const info = effectiveRole(view.role);
				const roleDraft: RoleDraft = { ...(draft.roles[view.role] ?? {}), enabled: !info.enabled };
				draft = { ...draft, roles: { ...draft.roles, [view.role]: roleDraft } };
				touch();
				return;
			}
			return;
		}
		if (view.kind === "role-model") {
			const role = view.role;
			const currentDraft = draft.roles[role] ?? {};
			if (option.data && typeof option.data === "object") {
				const data = option.data as { kind?: string; provider?: string; model?: string };
				if (data.kind === "inherit") {
					draft = {
						...draft,
						roles: { ...draft.roles, [role]: { ...currentDraft, model: { kind: "inherit" } } },
					};
					setView({ kind: "role", role });
					return;
				}
				if (data.provider && data.model) {
					draft = {
						...draft,
						roles: {
							...draft.roles,
							[role]: {
								...currentDraft,
								model: { kind: "model", provider: data.provider, model: data.model },
							},
						},
					};
					setView({ kind: "role", role });
					return;
				}
			}
			return;
		}
		if (view.kind === "role-thinking") {
			const role = view.role;
			const currentDraft = draft.roles[role] ?? {};
			if (option.value === "keep") {
				const nextRole = { ...currentDraft };
				delete nextRole.thinking;
				draft = { ...draft, roles: { ...draft.roles, [role]: nextRole } };
			} else if (option.data) {
				draft = {
					...draft,
					roles: { ...draft.roles, [role]: { ...currentDraft, thinking: option.data as ThinkingLevel } },
				};
			}
			setView({ kind: "role", role });
			return;
		}
		if (view.kind === "role-tools") {
			if (option.value === "done") {
				setView({ kind: "role", role: view.role });
				return;
			}
			if (typeof option.data === "string") toggleTool(view.role, option.data);
			return;
		}
		if (view.kind === "pref-info") {
			setView({ kind: "step", step: "preferences" });
			return;
		}
		if (view.kind === "pref") {
			const id = view.id;
			const preferences = { ...draft.preferences };
			if (option.value === "keep") {
				delete preferences[id];
			} else if (option.data && typeof option.data === "object" && "value" in option.data) {
				preferences[id] = (option.data as { value: string | boolean | number }).value;
			}
			draft = { ...draft, preferences };
			setView({ kind: "step", step: "preferences" });
			return;
		}
		if (view.kind !== "step") return;
		const step = view.step;
		if (step === "welcome") {
			if (option.value === "quick" || option.value === "advanced") {
				draft = { ...draft, mode: option.value };
				progressAndAdvance("welcome");
				return;
			}
			if (option.value === "skip") finish(baseResult("skip"));
			else if (option.value === "quit") finish(baseResult("cancel"));
			else if (option.value === "help") openHelp();
			else if (option.value === "first-task") {
				finish({
					type: "first-task",
					draft: cloneDraft(draft),
					step: currentTopStep(),
					lastCompletedStep: completedStep,
				});
			}
			return;
		}
		if (step === "scope") {
			if (option.data === "global" || option.data === "project") {
				if (option.data === "project" && !env.trusted) return;
				if (!switchScope(option.data)) return;
				progressAndAdvance("scope");
			}
			return;
		}
		if (step === "model") {
			if (option.value === "refresh-models") {
				finish({
					type: "refresh-models",
					draft: cloneDraft(draft),
					step: "model",
					lastCompletedStep: completedStep,
				});
				return;
			}
			if (option.data && typeof option.data === "object") {
				draft = { ...draft, model: option.data as OnboardingDraft["model"] };
				progressAndAdvance("model");
			}
			return;
		}
		if (step === "thinking") {
			if (option.data) {
				draft = { ...draft, thinking: option.data as "keep" | ThinkingLevel };
				progressAndAdvance("thinking");
			}
			return;
		}
		if (step === "delegation") {
			if (option.data === "keep" || option.data === "warn" || option.data === "enforce" || option.data === "off") {
				draft = { ...draft, delegationMode: option.data };
				progressAndAdvance("delegation");
			}
			return;
		}
		if (step === "roles") {
			if (option.value === "continue") {
				progressAndAdvance("roles");
				return;
			}
			if (typeof option.data === "string" && isRoleName(option.data)) {
				setView({ kind: "role", role: option.data });
			}
			return;
		}
		if (step === "integrations") {
			if (option.value === "continue") {
				progressAndAdvance("integrations");
				return;
			}
			if (typeof option.data === "string" && (INTEGRATION_IDS as readonly string[]).includes(option.data)) {
				finish({
					type: "integration",
					id: option.data as IntegrationId,
					draft: cloneDraft(draft),
					step: "integrations",
					lastCompletedStep: completedStep,
				});
			}
			return;
		}
		if (step === "preferences") {
			if (option.value === "continue") {
				progressAndAdvance("preferences");
				return;
			}
			if (option.value.startsWith("pref-info:") && typeof option.data === "string") {
				setView({ kind: "pref-info", id: option.data });
				return;
			}
			if (typeof option.data === "string") setView({ kind: "pref", id: option.data });
			return;
		}
		if (step === "guide") {
			if (option.value === "continue") progressAndAdvance("guide");
			else if (option.value === "first-task") {
				finish({
					type: "first-task",
					draft: cloneDraft(draft),
					step: currentTopStep(),
					lastCompletedStep: completedStep,
				});
			} else if (option.value === "back") {
				const steps = stepsForMode(draft.mode);
				const prev = previousStep(steps, "guide");
				if (prev) setView({ kind: "step", step: prev });
			} else if (option.value === "quit") finish(baseResult("cancel"));
			return;
		}
		if (step === "review") {
			if (option.value === "apply") finish(baseResult("apply"));
			else if (option.value === "back") {
				const steps = stepsForMode(draft.mode);
				const prev = previousStep(steps, "review");
				if (prev) setView({ kind: "step", step: prev });
			} else if (option.value === "quit") finish(baseResult("cancel"));
			else if (option.value === "skip") finish(baseResult("skip"));
		}
	};

	const matchesBinding = (data: string, id: string): boolean => {
		try {
			if (keybindings && typeof keybindings.matches === "function" && keybindings.matches(data, id)) return true;
		} catch {
			// fall through to direct key matches
		}
		if (id === "tui.select.up") return matchesKey(data, Key.up) || data === "k";
		if (id === "tui.select.down") return matchesKey(data, Key.down) || data === "j";
		if (id === "tui.select.confirm") return matchesKey(data, Key.enter) || data === "return";
		if (id === "tui.select.cancel") return matchesKey(data, "escape") || matchesKey(data, Key.ctrl("c"));
		return false;
	};

	const moveSelection = (delta: number): void => {
		const options = buildViewData().options;
		if (options.length === 0) return;
		let index = selected;
		for (let step = 0; step < options.length; step += 1) {
			index = (index + delta + options.length) % options.length;
			if (!options[index]?.header && !options[index]?.disabled) {
				selected = index;
				touch();
				return;
			}
		}
	};

	const handleInput = (data: string): void => {
		if (closed) return;
		if (data === "?" || data === "h") {
			if (view.kind === "help") closeHelp();
			else openHelp();
			return;
		}
		if (matchesBinding(data, "tui.select.cancel") || data === "q") {
			if (view.kind !== "step" && data !== "q" && !matchesKey(data, Key.ctrl("c"))) {
				if (view.kind === "help") closeHelp();
				else setView(parentView(view));
				return;
			}
			finish(baseResult("cancel"));
			return;
		}
		if (matchesBinding(data, "tui.select.up")) {
			moveSelection(-1);
			return;
		}
		if (matchesBinding(data, "tui.select.down")) {
			moveSelection(1);
			return;
		}
		if (data === "d" && firstTaskProgressFor(env.adaptiveProgress, env.adaptiveEnv ?? process.env)) {
			progressExpanded = !progressExpanded;
			touch();
			return;
		}
		if (data === "s") {
			skipStep();
			return;
		}
		if (data === "b" || matchesKey(data, Key.left)) {
			if (view.kind !== "step") {
				if (view.kind === "help") closeHelp();
				else setView(parentView(view));
				return;
			}
			const steps = stepsForMode(draft.mode);
			const prev = previousStep(steps, view.step);
			if (prev) setView({ kind: "step", step: prev });
			return;
		}
		if (data === "n" || matchesKey(data, Key.right)) {
			if (view.kind === "step") {
				const steps = stepsForMode(draft.mode);
				const next = nextStep(steps, view.step);
				if (next) setView({ kind: "step", step: next });
			}
			return;
		}
		if (matchesBinding(data, "tui.select.confirm")) {
			const options = buildViewData().options;
			const option = options[selected];
			if (option) selectOption(option);
			return;
		}
	};

	const addWrapped = (lines: string[], text: string, width: number, prefix = ""): void => {
		const available = Math.max(1, width - prefix.length);
		let wrapped: string[];
		try {
			wrapped = wrapTextWithAnsi(text, available);
		} catch {
			wrapped = text.split("\n");
		}
		for (const [index, line] of wrapped.entries()) {
			lines.push(`${index === 0 ? prefix : " ".repeat(prefix.length)}${line}`);
		}
	};

	const render = (width: number): string[] => {
		if (cachedLines && cachedWidth === width) return cachedLines;
		const renderWidth = Math.max(1, width);
		const safeLines: string[] = [];
		const data = buildViewData();
		const steps = stepsForMode(draft.mode);
		const topStep = currentTopStep();
		const stepIndex = steps.indexOf(topStep);
		const currentIndex = stepIndex < 0 ? 0 : stepIndex;
		const progress = renderProgressBar(currentIndex + 1, steps.length);
		addWrapped(
			safeLines,
			fg(
				theme,
				"accent",
				bold(theme, `Pi onboarding · ${draft.mode} · step ${currentIndex + 1}/${steps.length} ${progress}`),
			),
			renderWidth,
		);
		addWrapped(safeLines, fg(theme, "accent", data.title), renderWidth);
		const adaptiveProgress = firstTaskProgressFor(env.adaptiveProgress, env.adaptiveEnv ?? process.env);
		if (adaptiveProgress) {
			addWrapped(safeLines, fg(theme, "accent", bold(theme, adaptiveProgress.headline)), renderWidth);
			if (progressExpanded) {
				for (const detail of adaptiveProgress.details.slice(0, 10)) {
					addWrapped(safeLines, fg(theme, "dim", detail), renderWidth, "  ");
				}
				if (adaptiveProgress.truncated) {
					addWrapped(safeLines, fg(theme, "dim", "… details truncated"), renderWidth, "  ");
				}
			}
		}
		if (data.contentLines.length > 0) {
			safeLines.push("");
			let contentCount = 0;
			for (const line of data.contentLines) {
				if (contentCount >= 32) {
					addWrapped(safeLines, fg(theme, "dim", "… preview truncated; apply shows the final summary."), renderWidth);
					break;
				}
				if (line === "") {
					safeLines.push("");
					contentCount += 1;
					continue;
				}
				addWrapped(safeLines, line, renderWidth);
				contentCount += line.length > 0 ? 1 : 0;
			}
		}

		const options = data.options;
		if (options.length > 0) {
			safeLines.push("");
			const maxVisible = 10;
			let start = 0;
			if (options.length > maxVisible) {
				start = Math.max(0, Math.min(selected - Math.floor(maxVisible / 2), options.length - maxVisible));
				// Prefer adjusting so the selected row is visible even near the end.
				if (selected < start) start = selected;
				if (selected >= start + maxVisible) start = selected - maxVisible + 1;
			}
			const end = Math.min(options.length, start + maxVisible);
			for (let index = start; index < end; index += 1) {
				const option = options[index]!;
				if (option.header) {
					addWrapped(safeLines, fg(theme, "accent", bold(theme, option.label)), renderWidth, "  ");
					continue;
				}
				const isSelected = index === selected;
				const prefix = isSelected ? "> " : "  ";
				const checkbox = option.checked === undefined ? "" : option.checked ? "[x] " : "[ ] ";
				const label = `${prefix}${checkbox}${option.label}`;
				const styledLabel = option.disabled
					? fg(theme, "dim", label)
					: isSelected
						? fg(theme, "accent", bold(theme, label))
						: label;
				addWrapped(safeLines, styledLabel, renderWidth);
				if (isSelected && option.description) {
					addWrapped(safeLines, fg(theme, "muted", option.description), renderWidth, "    ");
				}
			}
			if (options.length > maxVisible) {
				const hiddenBefore = start;
				const hiddenAfter = options.length - end;
				if (hiddenBefore > 0 || hiddenAfter > 0) {
					safeLines.push(
						fg(
							theme,
							"dim",
							`  ${hiddenBefore > 0 ? `↑ ${hiddenBefore} more ` : ""}${hiddenAfter > 0 ? `↓ ${hiddenAfter} more` : ""}`.trimEnd(),
						),
					);
				}
			}
		}

		safeLines.push("");
		const progressHint = adaptiveProgress ? (progressExpanded ? " · d hide details" : " · d details") : "";
		const hint =
			(data.isSubview
				? "↑/↓ move · enter select · esc/← back · ? help · q pause"
				: "↑/↓ move · enter select · ←/→ or b/n revisit · s skip step · ? help · esc/q pause & resume later") +
			progressHint;
		addWrapped(safeLines, fg(theme, "dim", hint), renderWidth);

		cachedWidth = width;
		cachedLines = safeLines.map((line) => {
			try {
				return truncateToWidth(line, renderWidth);
			} catch {
				return line;
			}
		});
		return cachedLines;
	};

	// Normalize the initial selection and view against the current draft.
	try {
		const initialData = buildViewData();
		selected = firstSelectable(initialData.options);
	} catch {
		selected = 0;
	}

	return {
		render,
		invalidate,
		handleInput,
	};
}

export function dashboardInitialStep(env: Pick<DashboardEnvironment, "startStep" | "draft">): StepId {
	return locateStep(env.startStep, stepsForMode(env.draft.mode));
}

function locateStep(step: StepId, steps: readonly StepId[]): StepId {
	return steps.includes(step) ? step : steps[0]!;
}
