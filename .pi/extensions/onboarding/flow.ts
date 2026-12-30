/**
 * Onboarding flows: guided dashboard loop, startup prompt, and targeted native
 * prompt commands. All mutations go through `buildOnboardingPlan` and
 * `applyOnboardingPlan`; no write bypasses preview/confirmation/backups.
 */

import * as path from "node:path";

import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";

import { READ_ONLY_WORKER_TOOLS, isReadOnlyWorkerToolRole } from "../orchestrator/events.ts";

import {
	ALL_ROLES,
	DELEGATION_ENV,
	DELEGATION_MODES,
	DELEGATION_MODE_DESCRIPTIONS,
	INTEGRATION_IDS,
	INTEGRATION_LABELS,
	ONBOARDING_COMMAND,
	PREFERENCE_DEFINITIONS,
	PREFERENCE_INFO_ITEMS,
	ROLE_BASELINE_SKILLS,
	ROLE_DEFAULTS,
	THINKING_LEVELS,
	THINKING_LEVEL_DESCRIPTIONS,
	preferenceValueLabel,
	type IntegrationCheckResult,
	type OnboardingScope,
	type PreferenceValue,
	type RoleName,
	type ThinkingLevel,
} from "./constants.ts";
import {
	OnboardingApplyError,
	applyOnboardingPlan,
	buildOnboardingPlan,
	readTargetDelegationBase,
	readTargetSettingsBase,
	resolveConfigTarget,
	onboardingStatePath,
	formatReloadGuidance,
	type ConfigTarget,
	type PlanBuildResult,
} from "./config.ts";
import {
	createDefaultDraft,
	hydrateDraft,
	resumeStepFor,
	sanitizeDraft,
	stepsForMode,
	type OnboardingDraft,
	type RoleDraft,
	type StepId,
} from "./draft.ts";
import {
	checkIntegrationsLocally as checkLocalIntegrations,
	formatIntegrationResults,
	runIntegrationFlow,
	type IntegrationExec,
} from "./integrations.ts";
import {
	REFRESH_MODELS_ACTION_LABEL,
	availableModelGroups,
	buildModelAccessReport,
	isAvailableModel,
	refreshModelAccess,
	type ModelAccessReport,
	type ProviderModelGroup,
} from "./models.ts";
import {
	hasConfiguredUserDefaults,
	isOnboardingExcludedEnvironment,
	markCompleted,
	markDismissed,
	markInProgress,
	markReminded,
	onboardingProjectKey,
	projectProgressFor,
	readOnboardingState,
	resolveRemindCooldownMs,
	shouldPromptOnStartup,
	updateOnboardingState,
	type OnboardingProgress,
	type OnboardingState,
	type OnboardingStateRead,
} from "./state.ts";
import { inspectHealth } from "./health.ts";
import {
	ADAPTIVE_PREFERENCES_ENV,
	isAdaptivePreferencesEnabled,
	proposePreferences,
} from "./preferences.ts";
import { runFirstTaskFlow, type FirstTaskDeps } from "./first-task.ts";
import {
	createOnboardingDashboardComponent,
	type DashboardEnvironment,
	type DashboardResult,
	type DashboardRoleBase,
	type DashboardScopeBaselines,
} from "./ui.ts";

export interface OnboardingDeps {
	env?: NodeJS.ProcessEnv;
	now?: () => Date;
	agentDir?: () => string;
	fetchImpl?: typeof fetch;
	execImpl?: IntegrationExec;
	firstTaskExec?: FirstTaskDeps["firstTaskExec"];
	firstTaskProgress?: FirstTaskDeps["firstTaskProgress"];
	firstTaskStrictReadiness?: FirstTaskDeps["firstTaskStrictReadiness"];
}

function resolveAgentDir(deps: OnboardingDeps): string {
	return path.resolve(deps.agentDir ? deps.agentDir() : getAgentDir());
}

function resolveEnv(deps: OnboardingDeps): NodeJS.ProcessEnv {
	return deps.env ?? process.env;
}

function resolveNow(deps: OnboardingDeps): Date {
	return deps.now ? deps.now() : new Date();
}

function isTrusted(ctx: ExtensionContext): boolean {
	try {
		return typeof ctx.isProjectTrusted === "function" ? Boolean(ctx.isProjectTrusted()) : false;
	} catch {
		return false;
	}
}

function notify(ctx: ExtensionContext, message: string, type: "info" | "warning" | "error" = "info"): void {
	try {
		if (ctx.ui && typeof ctx.ui.notify === "function") {
			ctx.ui.notify(message, type);
			return;
		}
	} catch {
		// fall through to console
	}
	console.log(message);
}

function isTui(ctx: ExtensionContext): boolean {
	return ctx.mode === "tui";
}

function hasTuiSelect(ctx: ExtensionContext): boolean {
	return isTui(ctx) && ctx.hasUI !== false && typeof ctx.ui?.select === "function";
}

function hasTuiConfirm(ctx: ExtensionContext): boolean {
	return isTui(ctx) && ctx.hasUI !== false && typeof ctx.ui?.confirm === "function";
}

function valueAtPath(root: Record<string, unknown>, keys: readonly string[]): unknown {
	let current: unknown = root;
	for (const key of keys) {
		if (!current || typeof current !== "object" || Array.isArray(current)) return undefined;
		current = (current as Record<string, unknown>)[key];
	}
	return current;
}

function formatPreferenceCurrent(value: unknown): string {
	if (value === undefined) return "not set (Pi default)";
	if (typeof value === "string" || typeof value === "boolean" || typeof value === "number") {
		return preferenceValueLabel(value);
	}
	return "(unsupported value)";
}

function currentPreferenceValues(
	settings: Record<string, unknown>,
	delegation: Record<string, unknown> | undefined,
	fallbackSettings?: Record<string, unknown>,
	fallbackDelegation?: Record<string, unknown>,
): Record<string, { saved?: PreferenceValue; display: string }> {
	const out: Record<string, { saved?: PreferenceValue; display: string }> = {};
	for (const definition of PREFERENCE_DEFINITIONS) {
		const primary = definition.owner === "settings" ? settings : (delegation ?? {});
		const fallback = definition.owner === "settings" ? fallbackSettings : fallbackDelegation;
		const own = valueAtPath(primary, definition.path);
		const inherited = own === undefined && fallback ? valueAtPath(fallback, definition.path) : undefined;
		const raw = own !== undefined ? own : inherited;
		const saved = definition.values.find((allowed) => Object.is(allowed, raw)) as PreferenceValue | undefined;
		const displayRaw =
			raw === undefined && definition.id === "delegation.mode"
				? "warn (default)"
				: formatPreferenceCurrent(raw);
		out[definition.id] = {
			...(saved !== undefined ? { saved } : {}),
			display: displayRaw + (own === undefined && inherited !== undefined ? " (inherited from global)" : ""),
		};
	}
	return out;
}

function globalDelegationForTarget(
	scope: OnboardingScope,
	cwd: string,
	agentDir: string,
	env: NodeJS.ProcessEnv,
	trusted: boolean,
): Record<string, unknown> | undefined {
	if (scope !== "project") return undefined;
	try {
		const globalTarget = resolveConfigTarget({ scope: "global", cwd, agentDir, env, trusted });
		return (readTargetDelegationBase(globalTarget) as Record<string, unknown> | undefined) ?? {};
	} catch {
		return undefined;
	}
}

function globalSettingsForTarget(
	scope: OnboardingScope,
	cwd: string,
	agentDir: string,
	env: NodeJS.ProcessEnv,
	trusted: boolean,
): Record<string, unknown> {
	if (scope !== "project") return {};
	try {
		const globalTarget = resolveConfigTarget({ scope: "global", cwd, agentDir, env, trusted });
		return readTargetSettingsBase(globalTarget) ?? {};
	} catch {
		return {};
	}
}

function buildScopeBaselines(
	scope: OnboardingScope,
	ctx: ExtensionContext,
	agentDir: string,
	env: NodeJS.ProcessEnv,
	trusted: boolean,
): DashboardScopeBaselines {
	const target = resolveConfigTarget({ scope, cwd: ctx.cwd, agentDir, env, trusted });
	const settingsBase = readTargetSettingsBase(target) ?? {};
	const globalSettingsBase = globalSettingsForTarget(scope, ctx.cwd, agentDir, env, trusted);
	const delegationBase = readTargetDelegationBase(target);
	const globalDelegationBase = globalDelegationForTarget(scope, ctx.cwd, agentDir, env, trusted);
	const envNotice = delegationEnvNotice(env);
	const effectiveDelegationMode = envNotice
		? `${delegationBase?.mode ?? "warn"} saved; ${env[DELEGATION_ENV]?.trim()} from environment`
		: delegationBase?.mode;
	return {
		roleBase: roleBaseFromTarget(target),
		currentDefaults: {
			...(typeof settingsBase.defaultProvider === "string"
				? { defaultProvider: settingsBase.defaultProvider }
				: {}),
			...(typeof settingsBase.defaultModel === "string" ? { defaultModel: settingsBase.defaultModel } : {}),
			...(typeof settingsBase.defaultThinkingLevel === "string"
				? { defaultThinkingLevel: settingsBase.defaultThinkingLevel }
				: {}),
		},
		currentEffectiveThinking:
			typeof ctx.thinkingLevel === "string"
				? ctx.thinkingLevel
				: typeof settingsBase.defaultThinkingLevel === "string"
					? settingsBase.defaultThinkingLevel
					: undefined,
		currentDelegationMode: delegationBase?.mode,
		effectiveDelegationMode,
		delegationPrecedenceLines: envNotice ? [envNotice] : [],
		currentPreferences: currentPreferenceValues(
			settingsBase,
			(delegationBase as Record<string, unknown> | undefined) ?? {},
			globalSettingsBase,
			globalDelegationBase,
		),
	};
}

function delegationEnvNotice(env: NodeJS.ProcessEnv): string | undefined {
	const raw = env[DELEGATION_ENV]?.trim();
	if (!raw) return undefined;
	const normalized = raw.toLowerCase();
	const shown = (DELEGATION_MODES as readonly string[]).includes(normalized)
		? normalized
		: `${raw} (invalid value ignored by the reader)`;
	return `Environment precedence: ${DELEGATION_ENV}=${shown} pins the runtime delegation mode; saved file mode changes are masked until the variable is unset. This variable is never modified by onboarding.`;
}

function staleModelSelectionErrors(
	draft: OnboardingDraft,
	groups: readonly ProviderModelGroup[],
): string[] {
	const errors: string[] = [];
	if (draft.model.kind === "model") {
		const { provider, model } = draft.model;
		if (!isAvailableModel(groups, provider, model)) {
			errors.push(
				`Selected main model ${provider}/${model} is no longer in the available model registry; reopen /onboarding models to choose an available model (nothing was substituted).`,
			);
		}
	}
	for (const role of ALL_ROLES) {
		const roleModel = draft.roles[role]?.model;
		if (roleModel?.kind === "model" && !isAvailableModel(groups, roleModel.provider, roleModel.model)) {
			errors.push(
				`Role ${role} model ${roleModel.provider}/${roleModel.model} is no longer in the available model registry; choose an available model or inherit the parent (nothing was substituted).`,
			);
		}
	}
	return errors;
}

function formatApplyFailure(error: unknown): string {
	if (error instanceof OnboardingApplyError) {
		const details = error.details;
		return [
			"Onboarding apply failed; setup is not complete.",
			error.message,
			`Completed writes: ${details.completedWrites.length > 0 ? details.completedWrites.join(", ") : "none"}`,
			`Backups: ${details.backups.length > 0 ? details.backups.join(", ") : "none"}`,
			`Rollback: ${
				details.rollback.length > 0
					? details.rollback
							.map((outcome) =>
								outcome.ok
									? `${outcome.path} (${outcome.restoredFrom ? `restored from ${outcome.restoredFrom}` : "removed new file"})`
									: `${outcome.path} (ROLLBACK FAILED: ${outcome.error ?? "unknown"})`,
							)
							.join("; ")
					: "none needed"
			}`,
			`Retry: ${details.retry}`,
		].join("\n");
	}
	return `Apply refused: ${error instanceof Error ? error.message : String(error)}. No changes were written by this attempt.`;
}

function requestStatusLines(
	health: { lines: string[] },
	prefix: string,
): string {
	const requiredIndex = health.lines.findIndex((line) => line.startsWith("required issues"));
	const nextIndex = health.lines.findIndex((line) => line.startsWith("next steps:"));
	if (requiredIndex < 0) return `${prefix}\n${health.lines.join("\n")}`;
	const end = nextIndex > requiredIndex ? nextIndex : health.lines.length;
	return [prefix, ...health.lines.slice(requiredIndex, end)].join("\n");
}

export function usageText(): string {
	return [
		`Usage: /${ONBOARDING_COMMAND} [status|doctor|models|delegation|integrations|preferences]`,
		`- ${ONBOARDING_COMMAND} first-task: guided real first task in your repository (session-only; asks before any action; reports command outcome only)`,
		"- no argument: open the guided onboarding dashboard (TUI)",
		"- status: show onboarding state and progress",
		"- doctor: validate config/model/integration readiness without changing anything",
		"- models: choose main model and thinking level from the available registry",
		"- delegation: choose delegation mode and edit role overrides",
		"- integrations: guided local checks and consent-gated actions for gh/Jira/Brave/MCP/Docker/devcontainers",
		"- preferences: edit supported Pi settings in the selected scope",
	].join("\n");
}

function collectAvailableTools(pi: ExtensionAPI): string[] {
	try {
		const all = pi.getAllTools?.();
		if (!Array.isArray(all)) return [];
		const names = all
			.map((tool) => (tool && typeof tool === "object" && "name" in tool ? String((tool as { name: unknown }).name) : ""))
			.filter((name) => name.length > 0);
		return [...new Set(names)].sort((a, b) => a.localeCompare(b));
	} catch {
		return [];
	}
}

function roleBaseFromTarget(target: ConfigTarget): Record<string, DashboardRoleBase> {
	const base = readTargetDelegationBase(target);
	const result: Record<string, DashboardRoleBase> = {};
	if (!base) return result;
	for (const [role, spec] of Object.entries(base.roles)) {
		const entry: DashboardRoleBase = {};
		if (typeof spec.provider === "string") entry.provider = spec.provider;
		if (typeof spec.model === "string") entry.model = spec.model;
		if (typeof spec.inheritModel === "boolean") entry.inheritModel = spec.inheritModel;
		if (typeof spec.thinking === "string") entry.thinking = spec.thinking;
		if (typeof spec.enabled === "boolean") entry.enabled = spec.enabled;
		if (Array.isArray(spec.tools)) entry.tools = spec.tools.filter((tool): tool is string => typeof tool === "string");
		result[role] = entry;
	}
	return result;
}

function roleSummaryForNative(
	role: RoleName,
	base: Record<string, unknown> | undefined,
	draftRole: RoleDraft | undefined,
): string {
	const defaults = ROLE_DEFAULTS[role];
	const baseRecord = base && typeof base === "object" ? base : {};
	const draftRecord = draftRole ?? {};
	let model = "inherit parent model";
	if (draftRecord.model?.kind === "inherit") model = "inherit parent model";
	else if (draftRecord.model?.kind === "model") model = `${draftRecord.model.provider}/${draftRecord.model.model}`;
	else if (
		baseRecord.inheritModel !== true &&
		typeof baseRecord.provider === "string" &&
		typeof baseRecord.model === "string"
	) {
		model = `${baseRecord.provider}/${baseRecord.model}`;
	}
	const thinking =
		draftRecord.thinking ??
		(typeof baseRecord.thinking === "string" ? baseRecord.thinking : defaults.thinking);
	const enabled =
		draftRecord.enabled ?? (typeof baseRecord.enabled === "boolean" ? baseRecord.enabled : defaults.enabled);
	const tools = draftRecord.tools ?? (Array.isArray(baseRecord.tools) ? baseRecord.tools : defaults.tools);
	return `${model}; thinking ${thinking}; ${enabled ? "enabled" : "disabled"}; tools ${tools ? tools.join(",") || "(none)" : "default"}; skills ${ROLE_BASELINE_SKILLS[role].join(",") || "none"}`;
}

function buildProgressPayload(
	draft: OnboardingDraft,
	projectRoot: string,
	lastCompletedStep?: string | null,
): OnboardingProgress {
	return {
		mode: draft.mode,
		scope: draft.scope,
		projectRoot,
		lastCompletedStep: lastCompletedStep ?? null,
		...(lastCompletedStep ? { lastStep: lastCompletedStep } : {}),
		draft: sanitizeDraft(draft),
	};
}

function withProjectProgress(
	state: OnboardingState,
	projectRoot: string,
	progress: OnboardingProgress,
): Record<string, OnboardingProgress> {
	return { ...(state.progressByProject ?? {}), [projectRoot]: progress };
}

function persistProgressState(
	agentDir: string,
	projectRoot: string,
	draft: OnboardingDraft,
	lastCompletedStep: string | null,
	deps: OnboardingDeps,
): void {
	const now = resolveNow(deps);
	updateOnboardingState(
		agentDir,
		(state) => {
			const progress = buildProgressPayload(draft, projectRoot, lastCompletedStep);
			const progressByProject = withProjectProgress(state, projectRoot, progress);
			if (state.status === "completed" || state.status === "dismissed") {
				return { ...state, progress, progressByProject, updatedAt: now.toISOString() };
			}
			return { ...markInProgress(state, { lastCompletedStep, progress, now }), progressByProject };
		},
		{ createIfMissing: true, now },
	);
}

function persistPausedState(
	agentDir: string,
	projectRoot: string,
	draft: OnboardingDraft,
	lastCompletedStep: string | null,
	deps: OnboardingDeps,
): void {
	persistProgressState(agentDir, projectRoot, draft, lastCompletedStep, deps);
}

function persistCompletedState(
	agentDir: string,
	projectRoot: string,
	draft: OnboardingDraft,
	lastCompletedStep: string,
	deps: OnboardingDeps,
): void {
	const now = resolveNow(deps);
	updateOnboardingState(
		agentDir,
		(state) => {
			const progress = buildProgressPayload(draft, projectRoot, lastCompletedStep);
			const progressByProject = withProjectProgress(state, projectRoot, progress);
			return { ...markCompleted(state, lastCompletedStep, now), progress, progressByProject };
		},
		{ createIfMissing: true, now },
	);
}

function persistDismissedState(
	agentDir: string,
	projectRoot: string,
	draft: OnboardingDraft,
	deps: OnboardingDeps,
	create: boolean,
): void {
	const now = resolveNow(deps);
	const existing = readOnboardingState(agentDir);
	if (!existing.exists && !create) return;
	updateOnboardingState(
		agentDir,
		(state) => {
			const progress = buildProgressPayload(draft, projectRoot);
			const progressByProject = withProjectProgress(state, projectRoot, progress);
			return { ...markDismissed(state, now), progress, progressByProject };
		},
		{ createIfMissing: true, now },
	);
}

function savedProgressForState(
	state: OnboardingState | undefined,
	cwd: string,
): {
	progress?: OnboardingProgress;
	draft: OnboardingDraft;
	lastCompletedStep: string | null;
} {
	const progress = projectProgressFor(state, cwd);
	if (!progress) return { draft: createDefaultDraft(), lastCompletedStep: null };
	const lastCompletedStep =
		typeof progress.lastCompletedStep === "string"
			? progress.lastCompletedStep
			: typeof progress.lastStep === "string"
				? progress.lastStep
				: (state?.lastCompletedStep ?? null);
	return { progress, draft: hydrateDraft(progress.draft), lastCompletedStep };
}

function planForDraft(
	draft: OnboardingDraft,
	ctx: ExtensionContext,
	agentDir: string,
	modelGroups: ProviderModelGroup[],
	env: NodeJS.ProcessEnv,
): PlanBuildResult {
	return buildOnboardingPlan(draft, {
		cwd: ctx.cwd,
		agentDir,
		env,
		trusted: isTrusted(ctx),
		availableModels: modelGroups,
	});
}

async function openDashboard(
	ctx: ExtensionContext,
	env: DashboardEnvironment,
): Promise<DashboardResult | undefined> {
	if (ctx.mode !== "tui" || typeof ctx.ui?.custom !== "function") return undefined;
	try {
		return await ctx.ui.custom<DashboardResult>((tui, theme, keybindings, done) =>
			createOnboardingDashboardComponent(env, tui, theme, keybindings, done),
		);
	} catch (error) {
		notify(
			ctx,
			`Onboarding dashboard closed: ${error instanceof Error ? error.message : String(error)}`,
			"warning",
		);
		return undefined;
	}
}

export interface WizardOutcome {
	status: "completed" | "cancelled" | "dismissed" | "unavailable";
}

function completionGuidance(target: ConfigTarget, healthLines: readonly string[]): string[] {
	const validation = healthLines.filter((line) =>
		/^(status|blocked|summary):|^  - /.test(line),
	).slice(0, 8);
	return [
		"Validation (re-read from saved settings through their owners):",
		...(validation.length > 0 ? validation : ["  - no blocking required issues reported"]),
		"",
		formatReloadGuidance(target),
		"",
		"Useful commands:",
		"  - /model and /thinking adjust the current session; /delegation --json inspects effective delegation.",
		"  - /onboarding status | doctor | models | delegation | integrations | preferences revisits one section.",
		"",
		"Example workflow:",
		"  - Ask Pi to inspect a small project, run /onboarding doctor if anything looks off, then use /review before committing.",
		"",
		"First real task (optional): run /onboarding first-task to choose one small change in your own repository, with consent before any handoff or verification; a labeled example never satisfies ONB-03.",
		"",
		"Revisit any section without repeating installation: /onboarding (dashboard) or /onboarding <section>.",
	];
}

export async function runOnboardingWizard(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	options: {
		draft?: OnboardingDraft;
		startStep?: StepId;
		lastCompletedStep?: string | null;
		/** Persist dismissal/create state when the user skips the guide. */
		createStateOnSkip?: boolean;
	},
	deps: OnboardingDeps = {},
): Promise<WizardOutcome> {
	if (ctx.mode !== "tui" || typeof ctx.ui?.custom !== "function") {
		notify(ctx, "/onboarding guide requires interactive TUI mode.", "warning");
		return { status: "unavailable" };
	}
	const agentDir = resolveAgentDir(deps);
	const projectRoot = onboardingProjectKey(ctx.cwd);
	const env = resolveEnv(deps);
	const trusted = isTrusted(ctx);
	let draft = options.draft ? structuredClone(options.draft) : createDefaultDraft();
	const initialSteps = stepsForMode(draft.mode);
	let lastCompletedStep = options.lastCompletedStep ?? null;
	let startStep =
		options.startStep ??
		resumeStepFor(initialSteps, lastCompletedStep).step;
	let integrationResults: Record<string, IntegrationCheckResult> = checkIntegrations(
		env,
		ctx.cwd,
		agentDir,
		trusted,
		resolveNow(deps),
	);
	// Seed from persisted safe results, then refresh local checks for freshness.
	for (const [id, result] of Object.entries(integrationResults)) {
		if (!draft.integrationResults[id]) draft.integrationResults[id] = result;
	}
	let progressErrorNotified = false;

	while (true) {
		const modelGroups = availableModelGroups(ctx.modelRegistry);
		const modelReport = buildModelAccessReport(ctx.modelRegistry, modelGroups);
		let scopeBaselines: DashboardScopeBaselines;
		try {
			scopeBaselines = buildScopeBaselines(draft.scope, ctx, agentDir, env, isTrusted(ctx));
		} catch (error) {
			notify(ctx, error instanceof Error ? error.message : String(error), "error");
			return { status: "cancelled" };
		}
		const dashboardEnv: DashboardEnvironment = {
			draft,
			startStep,
			lastCompletedStep,
			trusted,
			agentDir,
			adaptiveProgress: deps.firstTaskProgress,
			adaptiveEnv: env,
			projectDir: path.join(ctx.cwd, ".pi"),
			modelGroups,
			modelWarnings: modelReport.warnings,
			modelGuidance: modelReport.guidance,
			availableTools: collectAvailableTools(pi),
			...scopeBaselines,
			loadScopeBaselines: (scope) =>
				buildScopeBaselines(scope, ctx, agentDir, env, isTrusted(ctx)),
			integrationResults,
			buildPreview: (previewDraft) => {
				const plan = planForDraft(previewDraft, ctx, agentDir, availableModelGroups(ctx.modelRegistry), env);
				return { ok: plan.ok, errors: plan.errors, lines: plan.lines };
			},
			onProgress: (step, completed, nextDraft) => {
				lastCompletedStep = completed;
				startStep = step;
				draft = nextDraft;
				try {
					persistProgressState(agentDir, projectRoot, nextDraft, completed, deps);
				} catch (error) {
					if (!progressErrorNotified) {
						progressErrorNotified = true;
						notify(
							ctx,
							`Could not save onboarding progress: ${error instanceof Error ? error.message : String(error)}`,
							"warning",
						);
					}
				}
			},
		};

		const result = await openDashboard(ctx, dashboardEnv);
		if (!result) {
			try {
				persistPausedState(agentDir, projectRoot, draft, lastCompletedStep, deps);
			} catch {
				// ignore
			}
			return { status: "cancelled" };
		}
		draft = result.draft;
		lastCompletedStep = result.lastCompletedStep;

		if (result.type === "cancel") {
			try {
				persistPausedState(agentDir, projectRoot, draft, lastCompletedStep, deps);
			} catch (error) {
				notify(
					ctx,
					`Could not save onboarding progress: ${error instanceof Error ? error.message : String(error)}`,
					"warning",
				);
			}
			notify(ctx, "Onboarding paused. Run /onboarding to resume later.", "info");
			return { status: "cancelled" };
		}
		if (result.type === "skip") {
			try {
				persistDismissedState(agentDir, projectRoot, draft, deps, options.createStateOnSkip === true);
			} catch {
				// best effort dismissal
			}
			notify(ctx, "Onboarding skipped. Run /onboarding anytime to revisit it.", "info");
			return { status: "dismissed" };
		}
		if (result.type === "refresh-models") {
			const refresh = await refreshModelAccess(ctx.modelRegistry, { allowNetwork: false });
			const messages = [...refresh.errors, ...refresh.warnings.filter((item) => !refresh.errors.includes(item)), ...refresh.guidance];
			notify(
				ctx,
				[
					`Model registry refresh ${refresh.refreshed ? "completed" : "finished with notices"}: ${refresh.models.length} available model(s).`,
					...new Set(messages),
				].join("\n"),
				refresh.refreshed && refresh.errors.length === 0 ? "info" : "warning",
			);
			startStep = "model";
			continue;
		}
		if (result.type === "integration") {
			const updated = await runIntegrationFlow(result.id, {
				ctx,
				pi,
				env,
				cwd: ctx.cwd,
				agentDir,
				trusted,
				now: resolveNow(deps),
				...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
				...(deps.execImpl ? { execImpl: deps.execImpl } : {}),
			});
			integrationResults = { ...integrationResults, [result.id]: updated };
			draft = { ...draft, integrationResults: { ...draft.integrationResults, [result.id]: updated } };
			try {
				persistProgressState(agentDir, projectRoot, draft, lastCompletedStep, deps);
			} catch {
				// progress persistence is best effort here
			}
			startStep = "integrations";
			continue;
		}
		if (result.type === "first-task") {
			await runFirstTaskFlow(pi, ctx, deps);
			startStep = "welcome";
			continue;
		}
		if (result.type === "apply") {
			const previewGroups = availableModelGroups(ctx.modelRegistry);
			const plan = planForDraft(draft, ctx, agentDir, previewGroups, env);
			if (!plan.ok || !plan.target) {
				notify(ctx, `Cannot apply onboarding changes:\n${plan.errors.join("\n")}`, "error");
				startStep = "review";
				continue;
			}
			const confirmationText = [
				plan.lines.join("\n"),
				"",
				formatReloadGuidance(plan.target),
				"",
				"Apply these changes? Existing files are backed up before writing.",
			].join("\n");
			let confirmed = false;
			try {
				if (typeof ctx.ui?.confirm === "function") {
					confirmed = await ctx.ui.confirm("Apply onboarding changes", confirmationText, {
						blockedKind: "question",
					});
				}
			} catch {
				confirmed = false;
			}
			if (!confirmed) {
				notify(ctx, "Onboarding apply cancelled; nothing was written.", "info");
				startStep = "review";
				continue;
			}
			// Revalidate selections against the current registry after approval,
			// even if it is now empty, and pass the current trust state at apply time.
			const staleErrors = staleModelSelectionErrors(draft, availableModelGroups(ctx.modelRegistry));
			if (staleErrors.length > 0) {
				notify(
					ctx,
					`Cannot apply onboarding changes because the model registry changed after preview:\n${staleErrors.join("\n")}`,
					"error",
				);
				startStep = "review";
				continue;
			}
			try {
				const applied = applyOnboardingPlan(plan, {
					agentDir,
					now: resolveNow(deps),
					trusted: isTrusted(ctx),
					env,
				});
				const health = await inspectHealth(ctx, { agentDir, env, now: resolveNow(deps) });
				if (health.blocked) {
					// Configuration may be written, but required failures must not be
					// reported as completion. Preserve pending/in-progress state.
					try {
						persistPausedState(agentDir, projectRoot, draft, lastCompletedStep, deps);
					} catch {
						// progress save is best effort
					}
					const appliedNote =
						applied.written.length > 0
							? "Onboarding configuration was written, but"
							: "No configuration was written, and";
					notify(
						ctx,
						requestStatusLines(
							health,
							`${appliedNote} onboarding is not complete until required issues are resolved.\n${health.lines.slice(0, 4).join("\n")}`,
						),
						"error",
					);
					startStep = "review";
					continue;
				}
				try {
					persistCompletedState(agentDir, projectRoot, draft, "review", deps);
				} catch (error) {
					notify(
						ctx,
						`Configuration was applied, but onboarding state could not be saved: ${error instanceof Error ? error.message : String(error)}`,
						"warning",
					);
				}
				const summary =
					applied.written.length > 0
						? [
								"Onboarding changes applied:",
								plan.lines.join("\n"),
								`Backups: ${applied.backups.length > 0 ? applied.backups.join(", ") : "none (no existing files replaced)"}`,
							].join("\n")
						: "Onboarding completed with no configuration changes.";
				notify(
					ctx,
					[summary, "", ...completionGuidance(plan.target, health.lines)].join("\n"),
					"info",
				);
				return { status: "completed" };
			} catch (error) {
				notify(ctx, formatApplyFailure(error), "error");
				startStep = "review";
				continue;
			}
		}
	}
}

function checkIntegrations(
	env: NodeJS.ProcessEnv,
	cwd: string,
	agentDir: string,
	trusted: boolean,
	now: Date,
): Record<string, IntegrationCheckResult> {
	// Lazy import avoidance is unnecessary; checkIntegrationsLocally is pure sync.
	return checkLocalIntegrations({ env, cwd, agentDir, trusted, now });
}

const startupPromptsInFlight = new WeakSet<object>();

export async function handleSessionStart(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	event: { reason?: string } | undefined,
	deps: OnboardingDeps = {},
): Promise<void> {
	if (startupPromptsInFlight.has(ctx)) return;
	startupPromptsInFlight.add(ctx);
	try {
		const reason = event?.reason;
		if (reason && reason !== "startup") return;
		if (ctx.mode !== "tui") return;
		if (typeof ctx.ui?.select !== "function") return;
		const env = resolveEnv(deps);
		if (isOnboardingExcludedEnvironment(env)) return;
		const agentDir = resolveAgentDir(deps);
		const now = resolveNow(deps);
		const read = readOnboardingState(agentDir);
		const decision = shouldPromptOnStartup({
			stateRead: read,
			mode: ctx.mode,
			env,
			now,
			cooldownMs: resolveRemindCooldownMs(env),
			configuredUser: hasConfiguredUserDefaults(agentDir),
		});
		if (!decision.prompt || !read.state) return;
		const state = read.state;
		const saved = savedProgressForState(state, ctx.cwd);
		const resuming = state.status === "in_progress" && Boolean(saved.progress);
		const startLabel = resuming ? "Resume onboarding" : "Start onboarding";
		const choices = [startLabel, "Remind me later", "Skip onboarding"];
		const choice = await ctx.ui.select(
			"Pi onboarding",
			choices,
			{ blockedKind: "question" },
		);
		if (choice === startLabel) {
			const draft = saved.progress ? saved.draft : createDefaultDraft();
			const steps = stepsForMode(draft.mode);
			const lastCompletedStep = saved.progress ? saved.lastCompletedStep : null;
			const resume = resumeStepFor(steps, lastCompletedStep);
			await runOnboardingWizard(
				pi,
				ctx,
				{
					draft,
					startStep: resume.step,
					lastCompletedStep,
				},
				deps,
			);
			return;
		}
		if (choice === "Skip onboarding") {
			updateOnboardingState(agentDir, (current) => markDismissed(current, now), { now });
			notify(ctx, "Onboarding dismissed. Run /onboarding anytime if you change your mind.", "info");
			return;
		}
		// "Remind me later" or Escape at the reminder: honour the cooldown.
		updateOnboardingState(agentDir, (current) => markReminded(current, now), { now });
	} catch {
		// Startup onboarding must never break Pi startup.
	} finally {
		startupPromptsInFlight.delete(ctx);
	}
}

function formatStatus(agentDir: string, read: OnboardingStateRead, cwd?: string): string {
	const lines = [`Pi onboarding state: ${read.path}`];
	if (!read.exists) {
		lines.push("status: no state file (silent on startup; bootstrap creates it for a fresh install only)");
		lines.push(`Run /${ONBOARDING_COMMAND} in TUI mode to start the guided setup.`);
		return lines.join("\n");
	}
	if (read.error || !read.state) {
		lines.push(`status: invalid (${read.error ?? "unknown error"})`);
		lines.push("Startup reminders are suppressed until the state file is repaired.");
		return lines.join("\n");
	}
	const state = read.state;
	lines.push(`status: ${state.status}`);
	lines.push(`installedAt: ${state.installedAt}`);
	lines.push(`lastCompletedStep: ${state.lastCompletedStep ?? "(none)"}`);
	if (state.startedAt) lines.push(`startedAt: ${state.startedAt}`);
	if (state.completedAt) lines.push(`completedAt: ${state.completedAt}`);
	if (state.dismissedAt) lines.push(`dismissedAt: ${state.dismissedAt}`);
	if (state.lastPromptedAt) lines.push(`lastPromptedAt: ${state.lastPromptedAt}`);
	if (state.promptCount !== undefined) lines.push(`promptCount: ${state.promptCount}`);
	const progress = cwd ? projectProgressFor(state, cwd) : state.progress;
	if (progress) {
		lines.push(
			`progress: mode=${progress.mode ?? "(unset)"}, scope=${progress.scope ?? "(unset)"}${
				typeof progress.lastStep === "string" ? `, lastStep=${progress.lastStep}` : ""
			}`,
		);
		const draft = hydrateDraft(progress.draft);
		const integrationCount = Object.keys(draft.integrationResults).length;
		if (integrationCount > 0) lines.push(`integration checks recorded: ${integrationCount}`);
	}
	lines.push(
		`Commands: /${ONBOARDING_COMMAND} [status|doctor|models|delegation|integrations|preferences]`,
	);
	return lines.join("\n");
}

async function promptScope(
	ctx: ExtensionContext,
	agentDir: string,
	cwd: string,
	trusted: boolean,
): Promise<OnboardingScope | "cancel" | undefined> {
	if (typeof ctx.ui?.select !== "function") return undefined;
	const globalLabel = `Global agent dir — ${agentDir}`;
	const projectLabel = `Project overrides (trusted) — ${path.join(cwd, ".pi")}`;
	const choices = [globalLabel, ...(trusted ? [projectLabel] : []), "Cancel"];
	const choice = await ctx.ui.select(
		"Apply onboarding configuration to which scope?",
		choices,
		{ blockedKind: "question" },
	);
	if (choice === globalLabel) return "global";
	if (choice === projectLabel && trusted) return "project";
	if (choice === "Cancel" || !choice) return "cancel";
	return undefined;
}

function modelSelectOptions(
	groups: ProviderModelGroup[],
	options: {
		keepLabel?: string;
		clearLabel?: string;
		includeCancel?: boolean;
	},
): { labels: string[]; byLabel: Map<string, OnboardingDraft["model"]> } {
	const labels: string[] = [];
	const byLabel = new Map<string, OnboardingDraft["model"]>();
	if (options.keepLabel) {
		labels.push(options.keepLabel);
		byLabel.set(options.keepLabel, { kind: "keep" });
	}
	if (options.clearLabel) {
		labels.push(options.clearLabel);
		byLabel.set(options.clearLabel, { kind: "clear" });
	}
	for (const group of groups) {
		for (const model of group.models) {
			const label = `[${group.provider}] ${model.name && model.name !== model.id ? `${model.name} (${model.id})` : model.id}`;
			if (byLabel.has(label)) continue;
			labels.push(label);
			byLabel.set(label, { kind: "model", provider: group.provider, model: model.id });
		}
	}
	if (options.includeCancel) labels.push("Cancel");
	return { labels, byLabel };
}

async function confirmAndApplyNative(
	ctx: ExtensionContext,
	plan: PlanBuildResult,
	deps: OnboardingDeps,
	options: { markComplete?: OnboardingDraft; draft?: OnboardingDraft } = {},
): Promise<boolean> {
	if (!plan.ok || !plan.target) {
		notify(ctx, `Cannot apply configuration:\n${plan.errors.join("\n")}`, "error");
		return false;
	}
	if (plan.writes.length === 0) {
		notify(ctx, "No configuration changes to apply.", "info");
		return false;
	}
	if (!hasTuiConfirm(ctx)) {
		notify(ctx, "Applying onboarding changes requires interactive TUI confirmation.", "warning");
		return false;
	}
	const confirmationText = [
		plan.lines.join("\n"),
		"",
		formatReloadGuidance(plan.target),
		"",
		"Apply these changes? Existing files are backed up before writing.",
	].join("\n");
	const confirmed = await ctx.ui.confirm("Apply onboarding changes", confirmationText, {
		blockedKind: "question",
	});
	if (!confirmed) {
		notify(ctx, "Onboarding apply cancelled; nothing was written.", "info");
		return false;
	}
	if (options.draft) {
		const staleErrors = staleModelSelectionErrors(options.draft, availableModelGroups(ctx.modelRegistry));
		if (staleErrors.length > 0) {
			notify(
				ctx,
				`Cannot apply configuration because the model registry changed after preview:\n${staleErrors.join("\n")}`,
				"error",
			);
			return false;
		}
	}
	try {
		const env = resolveEnv(deps);
		const agentDir = resolveAgentDir(deps);
		const applied = applyOnboardingPlan(plan, {
			agentDir,
			now: resolveNow(deps),
			trusted: isTrusted(ctx),
			env,
		});
		if (options.markComplete) {
			const health = await inspectHealth(ctx, { agentDir, env, now: resolveNow(deps) });
			if (health.blocked) {
				notify(
					ctx,
					requestStatusLines(health, "Configuration was applied, but onboarding is not complete until required issues are resolved."),
					"error",
				);
				return false;
			}
			persistCompletedState(agentDir, onboardingProjectKey(ctx.cwd), options.markComplete, "review", deps);
		}
		const summary =
			applied.written.length > 0
				? [
						"Onboarding changes applied:",
						plan.lines.join("\n"),
						`Backups: ${applied.backups.length > 0 ? applied.backups.join(", ") : "none (no existing files replaced)"}`,
					].join("\n")
				: "No configuration changes.";
		notify(ctx, `${summary}\n\n${formatReloadGuidance(plan.target)}`, "info");
		return true;
	} catch (error) {
		notify(ctx, formatApplyFailure(error), "error");
		return false;
	}
}

async function editRolesNative(
	ctx: ExtensionContext,
	options: {
		groups: ProviderModelGroup[];
		baseLayer: Record<string, Record<string, unknown>>;
		draft: OnboardingDraft;
		includeTools: boolean;
		heading: string;
	},
): Promise<"done" | "cancel"> {
	const { groups, baseLayer, draft, includeTools, heading } = options;
	while (true) {
		const roleLabels: string[] = [];
		const roleByLabel = new Map<string, RoleName>();
		for (const role of ALL_ROLES) {
			const label = `${role} — ${roleSummaryForNative(role, baseLayer[role], draft.roles[role])}`;
			roleLabels.push(label);
			roleByLabel.set(label, role);
		}
		const finishLabel = "Finish and review";
		const cancelLabel = "Cancel";
		const roleChoice = await ctx.ui.select(
			heading,
			[...roleLabels, finishLabel, cancelLabel],
			{ blockedKind: "question" },
		);
		if (!roleChoice || roleChoice === cancelLabel) return "cancel";
		if (roleChoice === finishLabel) return "done";
		const role = roleByLabel.get(roleChoice);
		if (!role) continue;

		while (true) {
			const roleDraft = draft.roles[role];
			const summary = roleSummaryForNative(role, baseLayer[role], roleDraft);
			const actions = [
				`Model: ${summary.split(";")[0]}`,
				`Thinking: ${summary.split(";")[1]?.replace(/^ thinking /, "") ?? "keep"}`,
				`Enabled: ${summary.includes("; disabled;") ? "no" : "yes"}`,
				...(includeTools
					? [`Tools: ${summary.split(";")[3]?.replace(/^ tools /, "") ?? "default"}`]
					: []),
				"Baseline skills: " + (ROLE_BASELINE_SKILLS[role].join(", ") || "none"),
				"Back to roles",
				"Cancel",
			];
			const action = await ctx.ui.select(`Role ${role}`, actions, { blockedKind: "question" });
			if (!action || action === "Cancel") return "cancel";
			if (action === "Back to roles") break;
			if (action.startsWith("Baseline skills:")) continue;
			if (action.startsWith("Model:")) {
				const labels: string[] = ["Keep existing"];
				const byLabel = new Map<string, RoleDraft["model"] | "keep">();
				byLabel.set("Keep existing", "keep");
				const inheritLabel = "Inherit parent model";
				labels.push(inheritLabel);
				byLabel.set(inheritLabel, { kind: "inherit" });
				for (const group of groups) {
					for (const model of group.models) {
						const label = `[${group.provider}] ${model.name && model.name !== model.id ? `${model.name} (${model.id})` : model.id}`;
						if (byLabel.has(label)) continue;
						labels.push(label);
						byLabel.set(label, { kind: "model", provider: group.provider, model: model.id });
					}
				}
				labels.push("Cancel");
				const choice = await ctx.ui.select(`Model for ${role}`, labels, { blockedKind: "question" });
				if (!choice || choice === "Cancel") continue;
				const picked = byLabel.get(choice);
				if (!picked || picked === "keep") continue;
				draft.roles[role] = { ...(draft.roles[role] ?? {}), model: picked };
				continue;
			}
			if (action.startsWith("Thinking:")) {
				const labels = ["Keep existing", ...THINKING_LEVELS, "Cancel"];
				const choice = await ctx.ui.select(`Thinking for ${role}`, labels, { blockedKind: "question" });
				if (!choice || choice === "Cancel" || choice === "Keep existing") continue;
				if ((THINKING_LEVELS as readonly string[]).includes(choice)) {
					draft.roles[role] = { ...(draft.roles[role] ?? {}), thinking: choice as ThinkingLevel };
				}
				continue;
			}
			if (action.startsWith("Enabled:")) {
				const labels = ["Keep existing", "Enabled", "Disabled", "Cancel"];
				const choice = await ctx.ui.select(`Enabled state for ${role}`, labels, { blockedKind: "question" });
				if (!choice || choice === "Cancel" || choice === "Keep existing") continue;
				draft.roles[role] = { ...(draft.roles[role] ?? {}), enabled: choice === "Enabled" };
				continue;
			}
			if (action.startsWith("Tools:")) {
				const currentTools = draft.roles[role]?.tools ?? (Array.isArray(baseLayer[role]?.tools) ? (baseLayer[role]?.tools as string[]) : ROLE_DEFAULTS[role].tools);
				const currentText = currentTools ? currentTools.join(",") : "default";
				const readOnly = isReadOnlyWorkerToolRole(role);
				const allowed = [...READ_ONLY_WORKER_TOOLS].join(",");
				const value = await ctx.ui.input(
					readOnly
						? `Tools for ${role} (read-only policy permits ${allowed}; blank keeps ${currentText}; '-' clears)`
						: `Tools for ${role} (comma-separated; blank keeps existing ${currentText}; '-' clears)`,
					currentText,
				);
				if (value === undefined) continue;
				const trimmed = value.trim();
				if (trimmed === "") continue;
				const tools =
					trimmed === "-"
						? []
						: [...new Set(trimmed.split(",").map((tool) => tool.trim().toLowerCase()).filter(Boolean))];
				draft.roles[role] = { ...(draft.roles[role] ?? {}), tools };
			}
		}
	}
}

async function runModelsCommand(pi: ExtensionAPI, ctx: ExtensionContext, deps: OnboardingDeps): Promise<void> {
	if (!hasTuiSelect(ctx)) {
		notify(ctx, "/onboarding models requires interactive TUI mode.", "warning");
		return;
	}
	const agentDir = resolveAgentDir(deps);
	const env = resolveEnv(deps);
	const trusted = isTrusted(ctx);
	const scope = await promptScope(ctx, agentDir, ctx.cwd, trusted);
	if (!scope || scope === "cancel") return;
	const target = resolveConfigTarget({ scope, cwd: ctx.cwd, agentDir, trusted, env });
	const settings = readTargetSettingsBase(target) ?? {};
	const currentDefault =
		typeof settings.defaultProvider === "string" || typeof settings.defaultModel === "string"
			? `${typeof settings.defaultProvider === "string" ? settings.defaultProvider : "(unset)"}/${typeof settings.defaultModel === "string" ? settings.defaultModel : "(unset)"}`
			: "Pi automatic (no saved default)";
	let lastNotices = "";
	const notifyModelNotices = (report: ModelAccessReport): void => {
		const notices = [...new Set([...report.warnings, ...report.guidance])];
		if (notices.length === 0) return;
		const text = notices.join("\n");
		if (text === lastNotices) return;
		lastNotices = text;
		notify(ctx, `Model access notes:\n${text}`, report.models.length === 0 ? "warning" : "info");
	};
	let modelDraft: OnboardingDraft["model"] | undefined;
	while (!modelDraft) {
		const groups = availableModelGroups(ctx.modelRegistry);
		const report = buildModelAccessReport(ctx.modelRegistry, groups);
		notifyModelNotices(report);
		const modelOptions = modelSelectOptions(groups, {
			keepLabel: `Keep current default (${currentDefault})`,
			...(settings.defaultProvider !== undefined || settings.defaultModel !== undefined
				? { clearLabel: "Clear saved default (use Pi automatic)" }
				: {}),
		});
		const labels = [...modelOptions.labels, REFRESH_MODELS_ACTION_LABEL, "Cancel"];
		const modelChoice = await ctx.ui.select(
			"Main model (available registry models grouped by provider; no presets)",
			labels,
			{ blockedKind: "question" },
		);
		if (!modelChoice || modelChoice === "Cancel") return;
		if (modelChoice === REFRESH_MODELS_ACTION_LABEL) {
			const refresh = await refreshModelAccess(ctx.modelRegistry, { allowNetwork: false });
			lastNotices = "";
			const messages = [
				`Model registry refresh ${refresh.refreshed ? "completed" : "finished with notices"}: ${refresh.models.length} available model(s).`,
				...new Set([...refresh.errors, ...refresh.warnings, ...refresh.guidance]),
			];
			notify(ctx, messages.join("\n"), refresh.refreshed && refresh.errors.length === 0 ? "info" : "warning");
			continue;
		}
		const picked = modelOptions.byLabel.get(modelChoice);
		if (!picked) return;
		modelDraft = picked;
	}

	const currentThinking =
		(typeof settings.defaultThinkingLevel === "string" ? settings.defaultThinkingLevel : undefined) ??
		(typeof ctx.thinkingLevel === "string" ? `${ctx.thinkingLevel} (session)` : "Pi default");
	const thinkingLabels = [
		`Keep current startup level (${currentThinking})`,
		...THINKING_LEVELS.map((level) => `${level} — ${THINKING_LEVEL_DESCRIPTIONS[level]}`),
		"Cancel",
	];
	const thinkingChoice = await ctx.ui.select("Main thinking level", thinkingLabels, {
		blockedKind: "question",
	});
	if (!thinkingChoice || thinkingChoice === "Cancel") return;
	let thinkingDraft: "keep" | ThinkingLevel = "keep";
	if (thinkingChoice !== thinkingLabels[0]) {
		const level = THINKING_LEVELS.find((candidate) => thinkingChoice.startsWith(`${candidate} —`));
		if (!level) return;
		thinkingDraft = level;
	}
	const draft = createDefaultDraft();
	draft.scope = scope;
	draft.model = modelDraft;
	draft.thinking = thinkingDraft;
	const base = readTargetDelegationBase(target) ?? { roles: {} };
	const rolesResult = await editRolesNative(ctx, {
		groups: availableModelGroups(ctx.modelRegistry),
		baseLayer: base.roles,
		draft,
		includeTools: false,
		heading: "Subagent roles (all six can inherit or override the parent model)",
	});
	if (rolesResult === "cancel") return;
	const plan = planForDraft(draft, ctx, agentDir, availableModelGroups(ctx.modelRegistry), env);
	await confirmAndApplyNative(ctx, plan, deps, { draft });
	void pi;
}

async function runDelegationCommand(pi: ExtensionAPI, ctx: ExtensionContext, deps: OnboardingDeps): Promise<void> {
	if (!hasTuiSelect(ctx)) {
		notify(ctx, "/onboarding delegation requires interactive TUI mode.", "warning");
		return;
	}
	const agentDir = resolveAgentDir(deps);
	const env = resolveEnv(deps);
	const trusted = isTrusted(ctx);
	const scope = await promptScope(ctx, agentDir, ctx.cwd, trusted);
	if (!scope || scope === "cancel") return;
	const target = resolveConfigTarget({ scope, cwd: ctx.cwd, agentDir, trusted, env });
	const groups = availableModelGroups(ctx.modelRegistry);
	const base = readTargetDelegationBase(target) ?? { roles: {} };
	const baseLayer = base.roles;
	const currentMode = base.mode ?? "warn";
	const envNotice = delegationEnvNotice(env);
	if (envNotice) notify(ctx, envNotice, "warning");
	notify(
		ctx,
		`Persisted delegation target: ${target.delegationPath}${target.delegationPathExplicit ? ` (selected by PI_ORCHESTRATOR_DELEGATION_CONFIG)` : ""}. Session-only /delegation changes are not saved here; onboarding writes only the selected scope's persisted config.`,
		"info",
	);
	const modeLabels = [
		`Keep current mode (${currentMode})`,
		...DELEGATION_MODES.map(
			(mode) => `${mode}${mode === "warn" ? " (recommended default)" : ""} — ${DELEGATION_MODE_DESCRIPTIONS[mode]}`,
		),
		"Cancel",
	];
	const modeChoice = await ctx.ui.select("Delegation mode", modeLabels, { blockedKind: "question" });
	if (!modeChoice || modeChoice === "Cancel") return;
	let delegationMode: OnboardingDraft["delegationMode"] = "keep";
	if (modeChoice !== modeLabels[0]) {
		const mode = DELEGATION_MODES.find((candidate) => modeChoice.startsWith(`${candidate} `) || modeChoice === candidate);
		if (!mode) return;
		delegationMode = mode;
	}
	const draft = createDefaultDraft();
	draft.scope = scope;
	draft.delegationMode = delegationMode;
	const rolesResult = await editRolesNative(ctx, {
		groups,
		baseLayer,
		draft,
		includeTools: true,
		heading: "Delegation roles (all six can inherit or override)",
	});
	if (rolesResult === "cancel") return;
	const plan = planForDraft(draft, ctx, agentDir, groups, env);
	await confirmAndApplyNative(ctx, plan, deps, { draft });
	void pi;
}

async function runPreferencesCommand(ctx: ExtensionContext, deps: OnboardingDeps): Promise<void> {
	if (!hasTuiSelect(ctx)) {
		notify(ctx, "/onboarding preferences requires interactive TUI mode.", "warning");
		return;
	}
	const agentDir = resolveAgentDir(deps);
	const env = resolveEnv(deps);
	const trusted = isTrusted(ctx);
	const scope = await promptScope(ctx, agentDir, ctx.cwd, trusted);
	if (!scope || scope === "cancel") return;
	const target = resolveConfigTarget({ scope, cwd: ctx.cwd, agentDir, trusted, env });
	const settings = readTargetSettingsBase(target) ?? {};
	const delegationBase = readTargetDelegationBase(target) ?? {};
	const globalSettings = globalSettingsForTarget(scope, ctx.cwd, agentDir, env, trusted);
	const globalDelegation = globalDelegationForTarget(scope, ctx.cwd, agentDir, env, trusted);
	const current = currentPreferenceValues(
		settings,
		delegationBase as Record<string, unknown>,
		globalSettings,
		globalDelegation,
	);
	const draft = createDefaultDraft();
	draft.scope = scope;
	const definitions = PREFERENCE_DEFINITIONS.filter(
		(definition) => definition.scope !== "global" || scope === "global",
	);
	while (true) {
		const labels = [
			...definitions.map((definition) => {
				const value = draft.preferences[definition.id];
				return `${definition.label}: ${value === undefined ? "keep current" : preferenceValueLabel(value)} (current: ${current[definition.id]?.display ?? "not set (Pi default)"})`;
			}),
			...PREFERENCE_INFO_ITEMS.map((item) => `Info: ${item.label} — ${item.nativeControl}`),
			"Finish and review",
			"Cancel",
		];
		const choice = await ctx.ui.select("Supported Pi preferences", labels, { blockedKind: "question" });
		if (!choice || choice === "Cancel") return;
		if (choice === "Finish and review") break;
		const info = PREFERENCE_INFO_ITEMS.find((item) => choice.startsWith(`Info: ${item.label} —`));
		if (info) {
			notify(
				ctx,
				[
					`${info.label} (informational only; no setting changed)`,
					info.description,
					`Trade-off: ${info.tradeoff}`,
					`Native control: ${info.nativeControl}`,
				].join("\n"),
				"info",
			);
			continue;
		}
		const definition = definitions.find((item) => choice.startsWith(`${item.label}:`));
		if (!definition) continue;
		const valueLabels = ["Keep current (no change)", ...definition.values.map((value) => preferenceValueLabel(value)), "Cancel"];
		const valueChoice = await ctx.ui.select(
			`${definition.label} — ${definition.description} (current: ${current[definition.id]?.display ?? "not set (Pi default)"})`,
			valueLabels,
			{ blockedKind: "question" },
		);
		if (!valueChoice || valueChoice === "Cancel") continue;
		if (valueChoice === "Keep current (no change)") {
			delete draft.preferences[definition.id];
			continue;
		}
		const index = valueLabels.indexOf(valueChoice) - 1;
		if (index >= 0 && index < definition.values.length) {
			draft.preferences[definition.id] = definition.values[index]!;
		}
	}
	const plan = planForDraft(draft, ctx, agentDir, availableModelGroups(ctx.modelRegistry), env);
	await confirmAndApplyNative(ctx, plan, deps, { draft });
}

async function runNaturalLanguagePreferencesCommand(
	ctx: ExtensionContext,
	request: string,
	deps: OnboardingDeps,
): Promise<void> {
	const env = resolveEnv(deps);
	if (!isAdaptivePreferencesEnabled(env)) {
		notify(
			ctx,
			[
				`Natural-language preference proposals are opt-in; set ${ADAPTIVE_PREFERENCES_ENV}=1 to enable them.`,
				"Use /onboarding preferences interactively for the same validated path.",
				"No changes were written.",
			].join("\n"),
			"warning",
		);
		return;
	}
	const proposal = proposePreferences(request);
	if (proposal.status === "empty") {
		notify(ctx, "Usage: /onboarding preferences <natural-language preference request>", "info");
		return;
	}
	if (proposal.status === "ambiguous" || proposal.status === "unsupported") {
		notify(
			ctx,
			[
				proposal.status === "ambiguous"
					? `Preference request is ambiguous: ${proposal.reason}`
					: `Preference request is unsupported: ${proposal.reason}`,
				...(proposal.status === "ambiguous" && proposal.candidates.length > 0
					? [`Candidates: ${proposal.candidates.join(", ")}`]
					: []),
				`Native control: ${proposal.nativeControl}`,
				"No changes were written.",
			].join("\n"),
			"warning",
		);
		return;
	}
	if (!isTui(ctx) || !hasTuiSelect(ctx) || !hasTuiConfirm(ctx)) {
		notify(
			ctx,
			[
				"Validated preference proposal preview (no changes were written):",
				...proposal.lines,
				"Interactive TUI confirmation is required to apply through the shared backup/atomic path.",
				"Native control: /onboarding preferences",
			].join("\n"),
			"info",
		);
		return;
	}
	const agentDir = resolveAgentDir(deps);
	const trusted = isTrusted(ctx);
	const scope = await promptScope(ctx, agentDir, ctx.cwd, trusted);
	if (!scope || scope === "cancel") {
		notify(ctx, "Preference request cancelled; nothing was written.", "info");
		return;
	}
	const draft = createDefaultDraft();
	draft.scope = scope;
	for (const assignment of proposal.assignments) {
		draft.preferences[assignment.id] = assignment.value;
	}
	const plan = planForDraft(draft, ctx, agentDir, availableModelGroups(ctx.modelRegistry), env);
	if (!plan.ok) {
		notify(
			ctx,
			[
				"Cannot apply preference request:",
				...plan.errors.map((error) => `  - ${error}`),
				"No changes were written.",
			].join("\n"),
			"error",
		);
		return;
	}
	if (plan.writes.length === 0) {
		notify(ctx, "No configuration changes; nothing was written.", "info");
		return;
	}
	await confirmAndApplyNative(ctx, plan, deps, { draft });
}

function formatIntegrationEvidenceDetails(
	results: Record<string, IntegrationCheckResult>,
): string[] {
	const lines: string[] = [];
	for (const id of INTEGRATION_IDS) {
		const result = results[id] as
			| (IntegrationCheckResult & { evidence?: { presence?: string; configuration?: string; authentication?: string; verification?: string } })
			| undefined;
		if (!result) continue;
		const evidence = result.evidence;
		const evidenceText = evidence
			? ` [presence=${evidence.presence ?? "unknown"}; configuration=${evidence.configuration ?? "unknown"}; authentication=${evidence.authentication ?? "unknown"}; verification=${evidence.verification ?? "unverified"}]`
			: "";
		lines.push(`${result.label}: ${result.status} — ${result.summary}${evidenceText}`);
		if (result.detail) lines.push(`  ${result.detail}`);
	}
	return lines;
}

async function runIntegrationsCommand(pi: ExtensionAPI, ctx: ExtensionContext, deps: OnboardingDeps): Promise<void> {
	const agentDir = resolveAgentDir(deps);
	const env = resolveEnv(deps);
	const now = resolveNow(deps);
	const trusted = isTrusted(ctx);
	let results = checkLocalIntegrations({ env, cwd: ctx.cwd, agentDir, trusted, now });
	if (!hasTuiSelect(ctx)) {
		notify(ctx, ["Integrations (local checks; no network):", ...formatIntegrationResults(results)].join("\n"), "info");
		return;
	}
	while (true) {
		const labels = INTEGRATION_IDS.map((id) => {
			const result = results[id]!;
			return `${INTEGRATION_LABELS[id]}: ${result.status} — ${result.summary}`;
		});
		const choice = await ctx.ui.select("Integration checks and actions (skippable)", [...labels, "Done"], {
			blockedKind: "question",
		});
		if (!choice || choice === "Done") break;
		const id = INTEGRATION_IDS.find((candidate) => choice.startsWith(`${INTEGRATION_LABELS[candidate]}:`));
		if (!id) continue;
		results = {
			...results,
			[id]: await runIntegrationFlow(id, {
				ctx,
				pi,
				env,
				cwd: ctx.cwd,
				agentDir,
				trusted,
				now: resolveNow(deps),
				...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
				...(deps.execImpl ? { execImpl: deps.execImpl } : {}),
			}),
		};
	}
	notify(
		ctx,
		["Integration status:", ...formatIntegrationResults(results), "", "Details:", ...formatIntegrationEvidenceDetails(results)].join("\n"),
		"info",
	);
}

async function runGuideFromCommand(pi: ExtensionAPI, ctx: ExtensionContext, deps: OnboardingDeps): Promise<void> {
	const agentDir = resolveAgentDir(deps);
	const read = readOnboardingState(agentDir);
	let draft = createDefaultDraft();
	let lastCompletedStep: string | null = null;
	let startStep: StepId = "welcome";
	if (read.exists && !read.error && read.state) {
		const state = read.state;
		const saved = savedProgressForState(state, ctx.cwd);
		if (saved.progress) {
			draft = saved.draft;
			if (state.status === "pending" || state.status === "in_progress") {
				lastCompletedStep = saved.lastCompletedStep;
				const steps = stepsForMode(draft.mode);
				startStep = resumeStepFor(steps, lastCompletedStep).step;
			}
		}
	}
	await runOnboardingWizard(pi, ctx, { draft, startStep, lastCompletedStep }, deps);
}

export async function runOnboardingCommand(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	args: string,
	deps: OnboardingDeps = {},
): Promise<void> {
	const raw = String(args ?? "").trim();
	const match = raw.match(/^(\S+)(?:\s+([\s\S]*))?$/);
	const command = match?.[1]?.toLowerCase() ?? "";
	const rest = (match?.[2] ?? "").trim();
	if (!command) {
		if (ctx.mode !== "tui") {
			notify(ctx, usageText(), "info");
			return;
		}
		await runGuideFromCommand(pi, ctx, deps);
		return;
	}
	const agentDir = resolveAgentDir(deps);
	const env = resolveEnv(deps);
	const now = resolveNow(deps);
	switch (command) {
		case "status": {
			const read = readOnboardingState(agentDir);
			const health = await inspectHealth(ctx, { agentDir, env, now });
			notify(
				ctx,
				`${formatStatus(agentDir, read, ctx.cwd)}\n\n${health.lines.join("\n")}`,
				health.blocked || read.error ? "warning" : "info",
			);
			return;
		}
		case "doctor": {
			const health = await inspectHealth(ctx, { agentDir, env, now });
			const lines = ["Pi onboarding doctor", ...health.lines.slice(1)];
			notify(ctx, lines.join("\n"), health.blocked ? "warning" : "info");
			return;
		}
		case "models":
			await runModelsCommand(pi, ctx, deps);
			return;
		case "delegation":
			await runDelegationCommand(pi, ctx, deps);
			return;
		case "preferences":
			if (rest) await runNaturalLanguagePreferencesCommand(ctx, rest, deps);
			else await runPreferencesCommand(ctx, deps);
			return;
		case "integrations":
			await runIntegrationsCommand(pi, ctx, deps);
			return;
		case "first-task":
			await runFirstTaskFlow(pi, ctx, deps);
			return;
		default:
			notify(ctx, `Unknown /${ONBOARDING_COMMAND} subcommand "${command}".\n\n${usageText()}`, "warning");
	}
}

export function onboardingStateLocation(agentDir: string): string {
	return onboardingStatePath(path.resolve(agentDir));
}
