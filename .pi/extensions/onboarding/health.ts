/**
 * Read-only onboarding health inspection.
 *
 * `inspectHealth` re-reads effective settings, onboarding state, delegation
 * configuration, the model registry and local integration checks through their
 * owning readers. It never writes files, locks configuration, spawns commands,
 * probes the network or emits credentials. Optional failures never set
 * `blocked`; unresolved required failures always do.
 */

import * as path from "node:path";

import {
	CONFIG_DIR_NAME,
	SettingsManager,
	getAgentDir,
	type ExtensionContext,
} from "@earendil-works/pi-coding-agent";

import {
	DELEGATION_CONFIG_ENV,
	DELEGATION_ENV,
	readDelegationConfig,
} from "../orchestrator/delegation.ts";
import {
	ALL_ROLES,
	DELEGATION_MODES,
	INTEGRATION_IDS,
	PREFERENCE_DEFINITIONS,
	preferenceValueLabel,
} from "./constants.ts";
import { validateDelegationDocument, validateSettingsDocument } from "./config.ts";
import { isRecord, readJsonObjectSnapshot } from "./fs-safe.ts";
import { checkIntegrationsLocally } from "./integrations.ts";
import { availableModelGroups, flattenProviderModels, isAvailableModel } from "./models.ts";
import { projectProgressFor, readOnboardingState } from "./state.ts";

export interface HealthResult {
	lines: string[];
	blocked: boolean;
}

export interface InspectHealthOptions {
	agentDir?: string;
	env?: NodeJS.ProcessEnv;
	now?: Date;
}

interface RequiredIssue {
	status: "blocked" | "unknown";
	message: string;
	fix: string;
}

interface OptionalIssue {
	status: string;
	message: string;
	fix?: string;
}

interface LayerRead {
	file: string;
	exists: boolean;
	raw?: string;
	value?: Record<string, unknown>;
	error?: string;
	errorKind?: "read" | "schema";
}

const SECRET_ENV_KEY = /(?:^|_)(?:TOKEN|API_?KEY|SECRET|PASSWORD|PASS|CREDENTIAL|AUTH)(?:_|$)/i;
const SECRET_SETTING_KEY = /secret|token|api[_-]?key|password|passphrase|credential|authorization|header/i;
const SECRET_VALUE_PATTERN =
	/\b(?:sk-[A-Za-z0-9_-]{6,}|gh[pousr]_[A-Za-z0-9]{6,}|github_pat_[A-Za-z0-9_]{6,}|xox[baprs]-[A-Za-z0-9-]{6,})\b/g;
const BEARER_PATTERN = /\bBearer\s+[A-Za-z0-9._~+\/-]{6,}/gi;

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function oneLine(value: string, max = 240): string {
	const compact = value.replace(/[\r\n\t]+/g, " ").trim();
	return compact.length > max ? `${compact.slice(0, max - 1)}…` : compact;
}

function getAtPath(root: Record<string, unknown>, keys: readonly string[]): unknown {
	let current: unknown = root;
	for (const key of keys) {
		if (!isRecord(current)) return undefined;
		current = current[key];
	}
	return current;
}

function resolveTrusted(ctx: ExtensionContext): boolean {
	try {
		return typeof ctx.isProjectTrusted === "function" ? Boolean(ctx.isProjectTrusted()) : false;
	} catch {
		return false;
	}
}

function collectSecretValuesFromValue(value: unknown, out: Set<string>, depth = 0): void {
	if (depth > 6) return;
	if (Array.isArray(value)) {
		for (const item of value) collectSecretValuesFromValue(item, out, depth + 1);
		return;
	}
	if (!isRecord(value)) return;
	for (const [key, entry] of Object.entries(value)) {
		if (typeof entry === "string" && SECRET_SETTING_KEY.test(key)) {
			const trimmed = entry.trim();
			if (trimmed.length >= 6) out.add(trimmed);
		} else if (entry && typeof entry === "object") {
			collectSecretValuesFromValue(entry, out, depth + 1);
		}
	}
}

function collectSecretValues(env: NodeJS.ProcessEnv, values: readonly unknown[]): string[] {
	const secrets = new Set<string>();
	for (const [key, value] of Object.entries(env)) {
		if (typeof value === "string" && SECRET_ENV_KEY.test(key)) {
			const trimmed = value.trim();
			if (trimmed.length >= 6) secrets.add(trimmed);
		}
	}
	for (const value of values) collectSecretValuesFromValue(value, secrets);
	return [...secrets].sort((a, b) => b.length - a.length);
}

function redactLine(line: string, secrets: readonly string[]): string {
	let out = line;
	for (const secret of secrets) {
		if (secret && out.includes(secret)) out = out.split(secret).join("[redacted]");
	}
	out = out.replace(SECRET_VALUE_PATTERN, "[redacted]");
	out = out.replace(BEARER_PATTERN, "Bearer [redacted]");
	return out;
}

function readLayer(file: string, root: string): LayerRead {
	try {
		const snapshot = readJsonObjectSnapshot(file, root);
		if (!snapshot.exists) return { file, exists: false };
		return {
			file,
			exists: true,
			raw: snapshot.raw ?? "",
			value: snapshot.value,
		};
	} catch (error) {
		return {
			file,
			exists: true,
			error: oneLine(errorMessage(error)),
			errorKind: "read",
		};
	}
}

function readSettingsLayer(file: string, root: string): LayerRead {
	const layer = readLayer(file, root);
	if (!layer.value) return layer;
	try {
		validateSettingsDocument(layer.value, file);
		return layer;
	} catch (error) {
		return { ...layer, error: oneLine(errorMessage(error)), errorKind: "schema" };
	}
}

function readDelegationLayer(file: string, root: string, section: string | null): LayerRead {
	const layer = readLayer(file, root);
	if (!layer.value) return layer;
	try {
		validateDelegationDocument(layer.value, file, section);
		return layer;
	} catch (error) {
		return { ...layer, error: oneLine(errorMessage(error)), errorKind: "schema" };
	}
}

function safeScalar(value: unknown): string {
	if (value === undefined) return "(not set)";
	if (typeof value === "string") return oneLine(value, 120);
	if (typeof value === "boolean" || typeof value === "number") return String(value);
	if (Array.isArray(value) && value.every((item) => typeof item === "string")) {
		return oneLine(`[${value.join(", ")}]`, 160);
	}
	return "(present)";
}

function looksLikeSecret(value: string): boolean {
	if (value.length > 80) return true;
	if (/^(sk-|gh[pousr]_|github_pat_|xox[baprs]-)/i.test(value)) return true;
	if (/^Bearer\s+/i.test(value)) return true;
	if (/^[A-Za-z0-9+/=_-]{40,}$/.test(value)) return true;
	return false;
}

function formatSettingValue(value: unknown): string {
	if (typeof value === "string") {
		if (looksLikeSecret(value)) return "(masked)";
		return oneLine(value, 120);
	}
	if (typeof value === "boolean" || typeof value === "number") return String(value);
	return "(present)";
}

function sourceForPath(
	pathKeys: readonly string[],
	global: Record<string, unknown>,
	project: Record<string, unknown>,
	trusted: boolean,
): string {
	if (trusted && getAtPath(project, pathKeys) !== undefined) return "project override (trusted)";
	if (getAtPath(global, pathKeys) !== undefined) return "global agent dir";
	return "default/unset";
}

function preferenceRootKeys(): Map<string, typeof PREFERENCE_DEFINITIONS> {
	const roots = new Map<string, typeof PREFERENCE_DEFINITIONS>();
	for (const definition of PREFERENCE_DEFINITIONS) {
		if (definition.owner !== "settings") continue;
		const root = definition.path[0]!;
		const list = [...(roots.get(root) ?? []), definition];
		roots.set(root, list);
	}
	return roots;
}

function formatSettingsDetailLines(
	effective: Record<string, unknown>,
	global: Record<string, unknown>,
	project: Record<string, unknown>,
	trusted: boolean,
): string[] {
	const lines: string[] = [];
	const preferenceRoots = preferenceRootKeys();
	const safeTransitionKeys = new Set([
		"defaultProvider",
		"defaultModel",
		"defaultThinkingLevel",
		"defaultTools",
	]);
	for (const [key, value] of Object.entries(effective).sort(([a], [b]) => a.localeCompare(b))) {
		if (safeTransitionKeys.has(key)) {
			const source = sourceForPath([key], global, project, trusted);
			lines.push(`  ${key}: ${safeScalar(value)} (source: ${source})`);
			continue;
		}
		if (SECRET_SETTING_KEY.test(key)) {
			lines.push(`  ${key}: (masked)`);
			continue;
		}
		const definitions = preferenceRoots.get(key);
		if (definitions) {
			let handled = false;
			for (const definition of definitions) {
				const current = getAtPath(effective, definition.path);
				if (current === undefined) continue;
				handled = true;
				const valid = definition.values.some((allowed) => Object.is(allowed, current));
				const rendered =
					valid && (typeof current === "string" || typeof current === "boolean" || typeof current === "number")
						? preferenceValueLabel(current)
						: "(invalid value)";
				const source = sourceForPath(definition.path, global, project, trusted);
				lines.push(`  ${definition.id}: ${rendered} (source: ${source})`);
			}
			const extraKeys =
				isRecord(value) &&
				Object.keys(value).some(
					(nestedKey) =>
						!definitions.some(
							(definition) => definition.path.length > 1 && definition.path[1] === nestedKey,
						),
				);
			if (extraKeys) lines.push(`  ${key}: (other nested keys present; values hidden)`);
			if (!handled && !extraKeys) lines.push(`  ${key}: (present)`);
			continue;
		}
		if (isRecord(value) || Array.isArray(value)) {
			lines.push(`  ${key}: (present; nested values hidden)`);
			continue;
		}
		lines.push(`  ${key}: ${formatSettingValue(value)}`);
	}
	if (lines.length === 0) lines.push("  (no saved settings; Pi defaults apply)");
	return lines;
}

function authSourceLabel(source: unknown): string {
	if (
		source === "stored" ||
		source === "runtime" ||
		source === "environment" ||
		source === "fallback" ||
		source === "models_json_key" ||
		source === "models_json_command"
	) {
		return ` (${source})`;
	}
	return "";
}

function inspectAuthStatus(
	registry: unknown,
	provider: string,
): { known: boolean; configured?: boolean; source?: string; error?: string } {
	if (!registry || typeof registry !== "object") return { known: false };
	const method = (registry as Record<string, unknown>).getProviderAuthStatus;
	if (typeof method !== "function") return { known: false };
	try {
		const raw = (method as (provider: string) => unknown).call(registry, provider);
		if (!isRecord(raw) || typeof raw.configured !== "boolean") return { known: false };
		return {
			known: true,
			configured: raw.configured,
			...(typeof raw.source === "string" ? { source: raw.source } : {}),
		};
	} catch (error) {
		return { known: false, error: oneLine(errorMessage(error)) };
	}
}

function sanitizedDelegationWarning(warning: string): string {
	if (warning.startsWith(`${DELEGATION_ENV}=`) && warning.includes("invalid")) {
		return `${DELEGATION_ENV} is set to an invalid mode; expected ${DELEGATION_MODES.join(" | ")}`;
	}
	return oneLine(warning);
}

async function inspectHealthInternal(
	ctx: ExtensionContext,
	options: InspectHealthOptions = {},
): Promise<HealthResult> {
	const env = options.env ?? process.env;
	const agentDir = path.resolve(options.agentDir ?? getAgentDir());
	const cwd = path.resolve(ctx.cwd);
	const trusted = resolveTrusted(ctx);
	const now = options.now ?? new Date();
	const required: RequiredIssue[] = [];
	const optional: OptionalIssue[] = [];
	const unknown: string[] = [];
	const skipped: string[] = [];
	const working: string[] = [];
	const seenRequired = new Set<string>();
	const seenOptional = new Set<string>();
	const layersForRedaction: unknown[] = [];

	const addRequired = (status: RequiredIssue["status"], message: string, fix: string): void => {
		const key = `${status}\0${message}`;
		if (seenRequired.has(key)) return;
		seenRequired.add(key);
		required.push({ status, message: oneLine(message), fix: oneLine(fix) });
	};
	const addOptional = (status: string, message: string, fix?: string): void => {
		const key = `${status}\0${message}`;
		if (seenOptional.has(key)) return;
		seenOptional.add(key);
		optional.push({
			status: oneLine(status),
			message: oneLine(message),
			...(fix ? { fix: oneLine(fix) } : {}),
		});
	};
	const addUnknown = (message: string): void => {
		const normalized = oneLine(message);
		if (!unknown.includes(normalized)) unknown.push(normalized);
	};

	// --- Onboarding lifecycle state -------------------------------------
	const stateRead = readOnboardingState(agentDir);
	let stateSummaryLine: string;
	if (!stateRead.exists) {
		stateSummaryLine = `onboarding state: ${stateRead.path} (missing; manual /onboarding remains available)`;
		skipped.push("onboarding invitation state: missing (not a fresh-install marker; manual /onboarding works)");
	} else if (stateRead.error || !stateRead.state) {
		stateSummaryLine = `onboarding state: ${stateRead.path} (invalid)`;
		addRequired(
			"blocked",
			`onboarding state is invalid at ${stateRead.path}: ${stateRead.error ?? "unknown validation error"}`,
			"Repair or move aside the malformed onboarding.json, then rerun /onboarding; no files were changed.",
		);
	} else {
		const state = stateRead.state;
		stateSummaryLine = `onboarding state: ${stateRead.path} (${state.status}; installedAt=${state.installedAt}; lastCompletedStep=${state.lastCompletedStep ?? "(none)"})`;
		if (state.status === "completed") {
			working.push(`onboarding state: completed${state.completedAt ? ` at ${state.completedAt}` : ""}`);
		} else if (state.status === "dismissed") {
			skipped.push("onboarding invitations: dismissed (suppressed; manual /onboarding remains available)");
		} else if (state.status === "pending") {
			working.push("onboarding state: pending first-run invitation");
		} else {
			const projectProgress = projectProgressFor(state, cwd);
			working.push(
				`onboarding state: in progress${typeof projectProgress?.lastStep === "string" ? ` (last step: ${projectProgress.lastStep})` : ""}`,
			);
		}
		layersForRedaction.push(state);
	}

	// --- Settings through Pi's effective reader -------------------------
	const globalSettingsFile = path.join(agentDir, "settings.json");
	const projectSettingsFile = path.join(cwd, CONFIG_DIR_NAME, "settings.json");
	const globalSettingsLayer = readSettingsLayer(globalSettingsFile, agentDir);
	layersForRedaction.push(globalSettingsLayer.value);
	if (globalSettingsLayer.error) {
		addRequired(
			"blocked",
			`global settings invalid (${globalSettingsFile}): ${globalSettingsLayer.error}`,
			"Repair or remove the invalid setting in the global settings file, then run /reload or restart Pi. Onboarding did not change any file.",
		);
	}
	let projectSettingsLayer: LayerRead = { file: projectSettingsFile, exists: false };
	if (trusted) {
		projectSettingsLayer = readSettingsLayer(projectSettingsFile, cwd);
		layersForRedaction.push(projectSettingsLayer.value);
		if (projectSettingsLayer.error) {
			addRequired(
				"blocked",
				`project settings invalid (${projectSettingsFile}): ${projectSettingsLayer.error}`,
				"Repair or remove the invalid setting in the trusted project's settings file, then run /reload. Nothing was written.",
			);
		}
	} else {
		skipped.push("project settings: ignored (project is not trusted)");
		skipped.push("project overrides (settings and delegation): skipped until this project is trusted");
	}

	const readOnlyStorage = {
		withLock(
			scope: "global" | "project",
			fn: (current: string | undefined) => string | undefined,
		): void {
			if (scope === "global") {
				fn(globalSettingsLayer.raw);
				return;
			}
			fn(trusted ? projectSettingsLayer.raw : undefined);
		},
	};
	let effectiveSettings: Record<string, unknown> = {};
	let globalSettings: Record<string, unknown> = {};
	let projectSettings: Record<string, unknown> = {};
	try {
		const manager = SettingsManager.fromStorage(readOnlyStorage, { projectTrusted: trusted });
		for (const loadError of manager.drainErrors()) {
			addRequired(
				"blocked",
				`${loadError.scope} settings could not be loaded${loadError.path ? ` (${loadError.path})` : ""}: ${oneLine(loadError.error.message)}`,
				"Repair the settings JSON, then run /reload or restart Pi; no files were changed.",
			);
		}
		const effectiveRaw = manager.getSettings();
		const globalRaw = manager.getGlobalSettings();
		const projectRaw = manager.getProjectSettings();
		effectiveSettings = isRecord(effectiveRaw) ? effectiveRaw : {};
		globalSettings = isRecord(globalRaw) ? globalRaw : {};
		projectSettings = isRecord(projectRaw) ? projectRaw : {};
	} catch (error) {
		addRequired(
			"blocked",
			`settings could not be read through Pi's settings reader: ${oneLine(errorMessage(error))}`,
			"Repair the settings JSON, then run /reload or restart Pi; no files were changed.",
		);
	}
	layersForRedaction.push(effectiveSettings, globalSettings, projectSettings);

	const settingsProblems = globalSettingsLayer.error || (trusted && projectSettingsLayer.error);
	if (!settingsProblems) working.push("settings: valid and re-read through Pi's settings reader");

	// --- Models and auth availability ------------------------------------
	const modelRegistry = (ctx as unknown as { modelRegistry?: unknown }).modelRegistry;
	const registryAvailable =
		Boolean(modelRegistry) &&
		typeof modelRegistry === "object" &&
		typeof (modelRegistry as { getAvailable?: unknown }).getAvailable === "function";
	const modelGroups = availableModelGroups(modelRegistry as never);
	const models = flattenProviderModels(modelGroups);
	const providerCounts = new Map<string, number>();
	for (const group of modelGroups) providerCounts.set(group.provider, group.models.length);

	const authCache = new Map<string, ReturnType<typeof inspectAuthStatus>>();
	const authFor = (provider: string) => {
		if (!authCache.has(provider)) authCache.set(provider, inspectAuthStatus(modelRegistry, provider));
		return authCache.get(provider)!;
	};
	const unknownAuthProviders: string[] = [];
	const configuredAuthProviders: string[] = [];
	const unconfiguredAuthProviders: string[] = [];
	for (const group of modelGroups) {
		const auth = authFor(group.provider);
		if (!auth.known) {
			unknownAuthProviders.push(group.provider);
		} else if (auth.configured) {
			configuredAuthProviders.push(`${group.provider}${authSourceLabel(auth.source)}`);
		} else {
			unconfiguredAuthProviders.push(group.provider);
		}
	}

	const configuredProvider =
		typeof effectiveSettings.defaultProvider === "string" && effectiveSettings.defaultProvider.trim()
			? effectiveSettings.defaultProvider.trim()
			: undefined;
	const configuredModel =
		typeof effectiveSettings.defaultModel === "string" && effectiveSettings.defaultModel.trim()
			? effectiveSettings.defaultModel.trim()
			: undefined;

	if (!registryAvailable) {
		addRequired(
			"unknown",
			"model registry is unavailable; a working model cannot be verified",
			"Run /onboarding doctor inside a normal Pi session with its model registry loaded, then authenticate a provider if needed. No files were changed.",
		);
	} else if (models.length === 0) {
		addRequired(
			"blocked",
			"no available models were detected; at least one authenticated provider/model is required",
			"Authenticate a provider in Pi (for example via /login or provider environment variables), reload, then choose a model in /onboarding models.",
		);
	} else {
		working.push(`models: ${models.length} available across ${modelGroups.map((group) => group.provider).join(", ")}`);
	}

	if (configuredProvider || configuredModel) {
		if (!configuredProvider || !configuredModel) {
			addRequired(
				"blocked",
				`configured default model is incomplete (defaultProvider=${configuredProvider ?? "(unset)"}, defaultModel=${configuredModel ?? "(unset)"})`,
				"Run /onboarding models to set both provider and model, or clear the saved default; existing files were not modified.",
			);
		} else if (registryAvailable && !isAvailableModel(modelGroups, configuredProvider, configuredModel)) {
			addRequired(
				"blocked",
				`configured default model ${configuredProvider}/${configuredModel} is not in the available registry`,
				"Run /onboarding models to choose an available model or clear the saved default; nothing was replaced automatically.",
			);
		} else if (registryAvailable) {
			const auth = authFor(configuredProvider);
			if (auth.known && auth.configured === false) {
				addRequired(
					"blocked",
					`configured default provider ${configuredProvider} has no usable authentication${authSourceLabel(auth.source)}`,
					`Authenticate ${configuredProvider} in Pi (/login or its provider environment variable), restart or /reload, then rerun /onboarding doctor. Secrets are never displayed.`,
				);
			} else if (!auth.known) {
				addUnknown(
					`authentication status for default provider ${configuredProvider} is unavailable (registry does not expose a usable provider auth status)`,
				);
			}
		}
	} else if (registryAvailable && models.length > 0) {
		working.push("default model: not saved (Pi automatic); available models can be selected in /onboarding models");
	}

	if (registryAvailable && models.length > 0) {
		if (unconfiguredAuthProviders.length > 0) {
			if (configuredProvider && unconfiguredAuthProviders.includes(configuredProvider)) {
				// Already reported as a required issue above.
			} else if (configuredAuthProviders.length === 0 && configuredAuthProviders.length !== models.length) {
				const allKnownUnconfigured =
					unconfiguredAuthProviders.length === modelGroups.length && unknownAuthProviders.length === 0;
				if (allKnownUnconfigured) {
					addRequired(
						"blocked",
						`no available provider has usable authentication (${unconfiguredAuthProviders.join(", ")})`,
						"Authenticate a provider in Pi (/login or a provider environment variable), reload, and rerun /onboarding doctor. Secrets are never displayed.",
					);
				}
			}
		}
		if (unknownAuthProviders.length > 0) {
			addUnknown(
				`provider authentication status unavailable for ${unknownAuthProviders.join(", ")} (registry does not expose provider auth status); relying on registry availability`,
			);
		}
	}

	// --- Delegation through the real effective reader -------------------
	const explicitGlobalDelegationPath = env[DELEGATION_CONFIG_ENV]?.trim();
	const globalDelegationFile = explicitGlobalDelegationPath
		? path.resolve(explicitGlobalDelegationPath)
		: path.join(agentDir, "orchestrator-delegation.json");
	const globalDelegationRoot = explicitGlobalDelegationPath ? path.dirname(globalDelegationFile) : agentDir;
	const projectDelegationFile = path.join(cwd, CONFIG_DIR_NAME, "orchestrator.json");

	const globalDelegationLayer = readDelegationLayer(globalDelegationFile, globalDelegationRoot, null);
	layersForRedaction.push(globalDelegationLayer.value);
	if (globalDelegationLayer.error) {
		addRequired(
			"blocked",
			`global delegation configuration invalid (${globalDelegationFile}): ${globalDelegationLayer.error}`,
			"Repair the delegation JSON, then run /reload or restart Pi. Onboarding made no changes.",
		);
	}
	if (explicitGlobalDelegationPath && !globalDelegationLayer.exists) {
		addRequired(
			"blocked",
			`${DELEGATION_CONFIG_ENV} points to a missing delegation file: ${globalDelegationFile}`,
			`Create that file or unset ${DELEGATION_CONFIG_ENV}; effective delegation falls back to Pi defaults until then.`,
		);
	}

	let projectDelegationLayer: LayerRead = { file: projectDelegationFile, exists: false };
	if (trusted) {
		projectDelegationLayer = readDelegationLayer(projectDelegationFile, cwd, "delegation");
		layersForRedaction.push(projectDelegationLayer.value);
		if (projectDelegationLayer.error) {
			addRequired(
				"blocked",
				`project delegation configuration invalid (${projectDelegationFile}#delegation): ${projectDelegationLayer.error}`,
				"Repair the project's .pi/orchestrator.json delegation section, then run /reload. Nothing was written.",
			);
		}
	}

	const delegationRead = readDelegationConfig(cwd, {
		trusted,
		env,
		agentDir,
	});
	for (const warning of delegationRead.warnings) {
		addRequired(
			"blocked",
			`delegation configuration warning: ${sanitizedDelegationWarning(warning)}`,
			"Fix the reported delegation configuration issue (or edit global/project files through /onboarding delegation), then run /reload. Nothing was auto-repaired.",
		);
	}
	const delegationConfig = delegationRead.config;
	layersForRedaction.push(delegationConfig);

	const envModeRaw = env[DELEGATION_ENV]?.trim();
	const envModeNormalized = envModeRaw?.toLowerCase();
	const envPinsMode =
		Boolean(envModeRaw) &&
		(envModeNormalized === "autonomous-frontier" || (DELEGATION_MODES as readonly string[]).includes(envModeNormalized ?? ""));
	const globalModeSet =
		globalDelegationLayer.value && typeof globalDelegationLayer.value.mode === "string";
	const projectLayer =
		trusted && projectDelegationLayer.value && isRecord(projectDelegationLayer.value.delegation)
			? projectDelegationLayer.value.delegation
			: undefined;
	const projectModeSet = Boolean(projectLayer && typeof projectLayer.mode === "string");
	let modeSource = "Pi default";
	if (envPinsMode) {
		modeSource = `pinned by ${DELEGATION_ENV}=${envModeRaw} (environment overrides saved files)`;
	} else if (projectModeSet) {
		modeSource = `trusted project override (${projectDelegationFile}#delegation)`;
	} else if (globalModeSet) {
		modeSource = `global file (${globalDelegationFile})`;
	}
	if (envPinsMode && (globalModeSet || projectModeSet)) {
		working.push(
			`delegation precedence: ${DELEGATION_ENV}=${envModeRaw} pins effective mode ${delegationConfig.mode}; saved file mode changes are masked until the variable is unset`,
		);
	}
	if (!globalDelegationLayer.error && !(trusted && projectDelegationLayer.error) && delegationRead.warnings.length === 0) {
		working.push("delegation: effective configuration is valid");
	}

	const delegationRoleLines: string[] = [];
	let enabledRoles = 0;
	let inheritingRoles = 0;
	for (const role of ALL_ROLES) {
		const spec = (delegationConfig.roles as Record<string, (typeof delegationConfig.roles)[string] | undefined>)[role];
		if (!spec) {
			addRequired(
				"blocked",
				`delegation role ${role} is missing from the effective configuration`,
				"Run /onboarding delegation to review the six supported roles, then run /reload.",
			);
			continue;
		}
		const enabled = spec.enabled !== false;
		const provider = typeof spec.provider === "string" && spec.provider.trim() ? spec.provider.trim() : undefined;
		const model = typeof spec.model === "string" && spec.model.trim() ? spec.model.trim() : undefined;
		const inherits = spec.inheritModel === true || (!provider && !model);
		const modelText = inherits
			? "inherits parent model"
			: provider && model
				? `${provider}/${model}`
				: "incomplete explicit model (inherit or set provider and model)";
		const toolsText = spec.tools ? spec.tools.join(",") || "(none)" : "default";
		delegationRoleLines.push(
			`  ${role}: ${enabled ? "enabled" : "disabled"}; ${modelText}; thinking ${oneLine(spec.thinking ?? "(default)", 40)}; tools ${oneLine(toolsText, 120)}`,
		);
		if (!enabled) {
			skipped.push(`delegation role ${role}: disabled (skipped by configuration)`);
			continue;
		}
		enabledRoles += 1;
		if (inherits) {
			inheritingRoles += 1;
			continue;
		}
		if (!provider || !model) {
			addRequired(
				"blocked",
				`delegation role ${role} has an incomplete model pin`,
				`Run /onboarding delegation and set both provider and model for ${role}, or return it to parent inheritance.`,
			);
			continue;
		}
		if (registryAvailable && !isAvailableModel(modelGroups, provider, model)) {
			addRequired(
				"blocked",
				`delegation role ${role} selects unavailable model ${provider}/${model}`,
				`Run /onboarding delegation to select an available model for ${role} or return it to inheritance; nothing was replaced.`,
			);
			continue;
		}
		if (registryAvailable) {
			const auth = authFor(provider);
			if (auth.known && auth.configured === false) {
				addRequired(
					"blocked",
					`delegation role ${role} uses provider ${provider} without usable authentication`,
					`Authenticate ${provider} in Pi or change ${role} in /onboarding delegation, then run /reload. Secrets are never displayed.`,
				);
			} else if (!auth.known) {
				addUnknown(
					`authentication status for role ${role} provider ${provider} is unavailable (registry does not expose provider auth status)`,
				);
			}
		}
	}
	if (inheritingRoles === ALL_ROLES.length && enabledRoles === ALL_ROLES.length) {
		working.push("delegation roles: all six enabled roles inherit the parent model");
	}

	// --- Optional integrations (local, offline) -------------------------
	const integrationResults = checkIntegrationsLocally({
		env,
		cwd,
		agentDir,
		trusted,
		now,
	});
	const integrationLines: string[] = [];
	for (const id of INTEGRATION_IDS) {
		const result = integrationResults[id];
		if (!result) continue;
		integrationLines.push(`  - ${result.label}: ${result.status} — ${oneLine(result.summary)}`);
		if (result.status === "configured") continue;
		if (result.status === "skipped") {
			skipped.push(`integration ${result.label}: skipped`);
			continue;
		}
		addOptional(
			result.status,
			`optional integration ${result.label}: ${result.summary}`,
			result.detail ? oneLine(result.detail) : undefined,
		);
	}

	const blocked = required.length > 0;
	const lines: string[] = [];
	lines.push("Pi onboarding health");
	lines.push(`agentDir: ${agentDir}`);
	lines.push(`cwd: ${cwd}`);
	lines.push(`projectTrusted: ${trusted ? "yes" : "no"}`);
	lines.push(`status: ${blocked ? "blocked" : "working"}`);
	lines.push(`blocked: ${blocked ? "yes" : "no"}`);
	lines.push(
		`summary: ${required.length} required issue(s), ${optional.length} optional issue(s), ${unknown.length} unknown, ${skipped.length} skipped`,
	);
	lines.push(stateSummaryLine);

	lines.push("working:");
	if (working.length === 0) lines.push("  - none");
	else for (const item of working) lines.push(`  - ${item}`);

	lines.push("required issues (must resolve before completion):");
	if (required.length === 0) {
		lines.push("  - none");
	} else {
		for (const issue of required) {
			lines.push(`  - [${issue.status}] ${issue.message}`);
			lines.push(`    fix: ${issue.fix}`);
		}
	}

	lines.push("optional issues (do not block completion):");
	if (optional.length === 0) {
		lines.push("  - none");
	} else {
		for (const issue of optional) {
			lines.push(`  - [${issue.status}] ${issue.message}`);
			if (issue.fix) lines.push(`    fix: ${issue.fix}`);
		}
	}

	lines.push("unknown:");
	if (unknown.length === 0) lines.push("  - none");
	else for (const item of unknown) lines.push(`  - ${item}`);

	lines.push("skipped:");
	if (skipped.length === 0) lines.push("  - none");
	else for (const item of skipped) lines.push(`  - ${item}`);

	lines.push("settings detail (effective via Pi SettingsManager; secrets masked):");
	lines.push(
		`  global file: ${globalSettingsFile} (${globalSettingsLayer.error ? "invalid" : globalSettingsLayer.exists ? "ok" : "missing"})`,
	);
	lines.push(
		`  project file: ${projectSettingsFile} (${
			!trusted
				? "skipped (project not trusted)"
				: projectSettingsLayer.error
					? "invalid"
					: projectSettingsLayer.exists
						? "applied (project trusted)"
						: "missing"
		})`,
	);
	for (const line of formatSettingsDetailLines(
		effectiveSettings,
		globalSettings,
		projectSettings,
		trusted,
	)) {
		lines.push(line);
	}

	lines.push("models detail:");
	if (!registryAvailable) {
		lines.push("  registry: unavailable");
	} else {
		lines.push(
			`  available: ${models.length} model(s)${modelGroups.length > 0 ? ` across ${modelGroups.map((group) => `${group.provider} (${providerCounts.get(group.provider) ?? 0})`).join(", ")}` : ""}`,
		);
		for (const group of modelGroups) {
			const auth = authFor(group.provider);
			const authText = !auth.known
				? "unknown"
				: auth.configured
					? `configured${authSourceLabel(auth.source)}`
					: "not configured";
			lines.push(`  provider ${group.provider}: ${providerCounts.get(group.provider) ?? 0} model(s); auth ${authText}`);
		}
		if (configuredProvider || configuredModel) {
			lines.push(
				`  default model: ${configuredProvider ?? "(unset)"}/${configuredModel ?? "(unset)"} (source: ${sourceForPath(["defaultProvider"], globalSettings, projectSettings, trusted)})`,
			);
		} else {
			lines.push("  default model: (not saved; Pi automatic)");
		}
	}
	if (configuredAuthProviders.length > 0) {
		lines.push(`  authenticated providers: ${configuredAuthProviders.join(", ")}`);
	}
	if (unconfiguredAuthProviders.length > 0) {
		lines.push(`  unauthenticated providers: ${unconfiguredAuthProviders.join(", ")}`);
	}

	lines.push("delegation detail:");
	lines.push(`  effective mode: ${delegationConfig.mode} (source: ${modeSource})`);
	lines.push(
		`  global file: ${globalDelegationFile} (${globalDelegationLayer.error ? "invalid" : globalDelegationLayer.exists ? "ok" : "missing"}${
			explicitGlobalDelegationPath ? `; selected by ${DELEGATION_CONFIG_ENV}` : ""
		})`,
	);
	lines.push(
		`  project file: ${projectDelegationFile}#delegation (${
			!trusted
				? "skipped (project not trusted)"
				: projectDelegationLayer.error
					? "invalid"
					: projectDelegationLayer.exists
						? "applied (project trusted)"
						: "missing"
		})`,
	);
	lines.push("  roles:");
	for (const line of delegationRoleLines) lines.push(`  ${line}`);

	lines.push("integrations (optional; local checks only; no network or command probes):");
	for (const line of integrationLines) lines.push(line);

	lines.push("next steps:");
	lines.push("  - Run /reload after saving settings, delegation or authentication changes; new sessions pick them up automatically.");
	lines.push("  - Revisit one section: /onboarding status | doctor | models | delegation | integrations | preferences");

	const secrets = collectSecretValues(env, layersForRedaction);
	return {
		lines: lines.map((line) => redactLine(line, secrets)),
		blocked,
	};
}

/**
 * Inspect onboarding health without mutating files, configuration, trust or
 * processes. Optional failures are reported but never block completion;
 * unresolved required failures (including unknown required readiness) do.
 */
export async function inspectHealth(
	ctx: ExtensionContext,
	options: InspectHealthOptions = {},
): Promise<HealthResult> {
	try {
		return await inspectHealthInternal(ctx, options);
	} catch (error) {
		const secrets = collectSecretValues(options.env ?? process.env, []);
		const lines = [
			"Pi onboarding health",
			"status: blocked",
			"blocked: yes",
			"required issues (must resolve before completion):",
			`  - [blocked] health inspection failed safely: ${oneLine(errorMessage(error))}`,
			"    fix: Check the agent directory and configuration permissions, then rerun /onboarding doctor. No files were changed.",
			"next steps:",
			"  - Run /reload after fixing configuration or authentication changes.",
		].map((line) => redactLine(line, secrets));
		return { lines, blocked: true };
	}
}
