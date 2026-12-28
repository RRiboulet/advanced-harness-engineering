/**
 * Configuration planning and safe apply for onboarding.
 *
 * A plan is computed and validated before any write. Applying requires the
 * exact bytes captured at preview time, creates mode-0600 backups for replaced
 * files, writes atomically, validates readback, and rolls back best-effort on a
 * mid-apply failure.
 */

import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import * as path from "node:path";
import { isDeepStrictEqual } from "node:util";

import { CONFIG_DIR_NAME, getAgentDir } from "@earendil-works/pi-coding-agent";

import { READ_ONLY_WORKER_TOOL_SET, isReadOnlyWorkerToolRole } from "../orchestrator/events.ts";
import {
	ALL_ROLES,
	BACKUP_DIRNAME,
	DELEGATION_BASENAME,
	DELEGATION_MODES,
	DELEGATION_SECTION,
	MCP_BASENAME,
	ORCHESTRATOR_BASENAME,
	ONBOARDING_STATE_BASENAME,
	PREFERENCE_DEFINITIONS,
	SETTINGS_BASENAME,
	THINKING_LEVELS,
	type DelegationMode,
	type OnboardingScope,
	type PreferenceDefinition,
	type ThinkingLevel,
} from "./constants.ts";
import type { OnboardingDraft } from "./draft.ts";
import { isAvailableModel, type ProviderModelGroup } from "./models.ts";
import {
	OnboardingConfigError,
	atomicWriteJson,
	atomicWriteRaw,
	createBackup,
	isRecord,
	readJsonObjectSnapshot,
	readRawSnapshot,
	removeFileIfUnchanged,
	restoreBackup,
	sanitizeTimestamp,
	serializeJson,
	type JsonObjectSnapshot,
	type RawSnapshot,
} from "./fs-safe.ts";

const DELEGATION_ENV = "PI_ORCHESTRATOR_DELEGATION";
const DELEGATION_CONFIG_ENV = "PI_ORCHESTRATOR_DELEGATION_CONFIG";

export interface ConfigTarget {
	scope: OnboardingScope;
	root: string;
	agentDir: string;
	cwd: string;
	settingsPath: string;
	delegationPath: string;
	/** Expected safety root for the delegation target (differs for an explicit global path). */
	delegationRoot: string;
	/** True when PI_ORCHESTRATOR_DELEGATION_CONFIG selected the global delegation target. */
	delegationPathExplicit: boolean;
	delegationSection: string | null;
	mcpPath: string;
	statePath: string;
}

export function onboardingStatePath(agentDir: string): string {
	return path.join(path.resolve(agentDir), ONBOARDING_STATE_BASENAME);
}

const RESERVED_PROFILE_FILES = new Set([
	SETTINGS_BASENAME,
	MCP_BASENAME,
	ONBOARDING_STATE_BASENAME,
	ORCHESTRATOR_BASENAME,
]);

function isPathWithinOrEqual(base: string, candidate: string): boolean {
	const relative = path.relative(path.resolve(base), path.resolve(candidate));
	return (
		relative === "" ||
		(relative !== ".." &&
			!relative.startsWith(`..${path.sep}`) &&
			!path.isAbsolute(relative))
	);
}

function resolveExistingRealPath(file: string): string {
	let current = path.resolve(file);
	const missingSegments: string[] = [];
	for (;;) {
		try {
			const real = realpathSync(current);
			return missingSegments.length > 0
				? path.join(real, ...[...missingSegments].reverse())
				: real;
		} catch {
			const parent = path.dirname(current);
			if (parent === current) return path.resolve(file);
			missingSegments.push(path.basename(current));
			current = parent;
		}
	}
}

function validateExplicitTargetLocation(
	candidate: string,
	cwd: string,
	agentDir: string,
	displayPath: string,
): void {
	if (isPathWithinOrEqual(cwd, candidate)) {
		throw new OnboardingConfigError(
			"invalid-path",
			`Refusing ${DELEGATION_CONFIG_ENV} target ${displayPath}: global delegation cannot target a project-owned path inside ${path.resolve(cwd)}. Use project scope with a trusted project instead.`,
		);
	}
	if (isPathWithinOrEqual(agentDir, candidate)) {
		const relative = path.relative(path.resolve(agentDir), candidate);
		if (relative) {
			const first = relative.split(path.sep)[0];
			if (first && RESERVED_PROFILE_FILES.has(first)) {
				throw new OnboardingConfigError(
					"invalid-path",
					`Refusing ${DELEGATION_CONFIG_ENV} target ${displayPath}: ${first} is a reserved profile file in ${path.resolve(agentDir)}.`,
				);
			}
			if (first === BACKUP_DIRNAME) {
				throw new OnboardingConfigError(
					"invalid-path",
					`Refusing ${DELEGATION_CONFIG_ENV} target ${displayPath}: ${BACKUP_DIRNAME} is reserved for private backups in ${path.resolve(agentDir)}.`,
				);
			}
		}
		return;
	}
	const parsedRoot = path.parse(candidate).root;
	const segments = candidate.slice(parsedRoot.length).split(path.sep).filter(Boolean);
	let prefix = parsedRoot;
	for (const segment of segments) {
		prefix = path.join(prefix, segment);
		if (segment === CONFIG_DIR_NAME && !isPathWithinOrEqual(prefix, agentDir)) {
			throw new OnboardingConfigError(
				"invalid-path",
				`Refusing ${DELEGATION_CONFIG_ENV} target ${displayPath}: ${CONFIG_DIR_NAME} is a project configuration directory; global delegation cannot write there without project trust.`,
			);
		}
	}
}

function assertSafeExplicitDelegationTarget(
	explicitPath: string,
	cwd: string,
	agentDir: string,
): void {
	const resolved = path.resolve(explicitPath);
	const resolvedCwd = path.resolve(cwd);
	const resolvedAgent = path.resolve(agentDir);
	validateExplicitTargetLocation(resolved, resolvedCwd, resolvedAgent, resolved);

	// Also validate the real location of existing symlinked ancestors so a
	// symlink outside the project cannot redirect global writes into it (or onto
	// a reserved profile file).
	const realTarget = resolveExistingRealPath(resolved);
	if (realTarget !== resolved) {
		validateExplicitTargetLocation(
			realTarget,
			resolveExistingRealPath(resolvedCwd),
			resolveExistingRealPath(resolvedAgent),
			resolved,
		);
	}
}

export function resolveConfigTarget(options: {
	scope: OnboardingScope;
	cwd: string;
	agentDir?: string;
	trusted: boolean;
	env?: NodeJS.ProcessEnv;
}): ConfigTarget {
	const env = options.env ?? process.env;
	const envAgentDir = env.PI_CODING_AGENT_DIR?.trim();
	const agentDir = path.resolve(options.agentDir ?? (envAgentDir || getAgentDir()));
	const cwd = path.resolve(options.cwd);
	if (options.scope === "project") {
		if (!options.trusted) {
			throw new OnboardingConfigError(
				"untrusted",
				"Project overrides require a trusted project. Use the global agent dir or trust this project first.",
			);
		}
		const projectDir = path.join(cwd, CONFIG_DIR_NAME);
		return {
			scope: "project",
			root: cwd,
			agentDir,
			cwd,
			settingsPath: path.join(projectDir, SETTINGS_BASENAME),
			delegationPath: path.join(projectDir, ORCHESTRATOR_BASENAME),
			delegationRoot: cwd,
			delegationPathExplicit: false,
			delegationSection: DELEGATION_SECTION,
			mcpPath: path.join(projectDir, "mcp.json"),
			statePath: onboardingStatePath(agentDir),
		};
	}
	const explicitRaw = env[DELEGATION_CONFIG_ENV]?.trim();
	const explicitPath = explicitRaw ? path.resolve(explicitRaw) : undefined;
	if (explicitPath) {
		assertSafeExplicitDelegationTarget(explicitPath, cwd, agentDir);
	}
	let delegationRoot = agentDir;
	if (explicitPath) {
		const relative = path.relative(agentDir, explicitPath);
		if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
			delegationRoot = path.dirname(explicitPath);
		}
	}
	return {
		scope: "global",
		root: agentDir,
		agentDir,
		cwd,
		settingsPath: path.join(agentDir, SETTINGS_BASENAME),
		delegationPath: explicitPath ?? path.join(agentDir, DELEGATION_BASENAME),
		delegationRoot,
		delegationPathExplicit: Boolean(explicitPath),
		delegationSection: null,
		mcpPath: path.join(agentDir, "mcp.json"),
		statePath: onboardingStatePath(agentDir),
	};
}

function fail(source: string, message: string): never {
	throw new OnboardingConfigError("invalid-config", `${source}: ${message}`);
}

function isNonEmptyString(value: unknown): value is string {
	return typeof value === "string" && value.trim().length > 0;
}

function isStringArray(value: unknown): value is string[] {
	return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function isValidThinking(value: unknown): value is ThinkingLevel {
	return typeof value === "string" && (THINKING_LEVELS as readonly string[]).includes(value);
}

function isValidDelegationMode(value: unknown): value is DelegationMode {
	return typeof value === "string" && (DELEGATION_MODES as readonly string[]).includes(value);
}

export function validateSettingsDocument(value: Record<string, unknown>, source = "settings.json"): void {
	if ("defaultProvider" in value && value.defaultProvider !== undefined && !isNonEmptyString(value.defaultProvider)) {
		fail(source, "defaultProvider must be a non-empty string");
	}
	if ("defaultModel" in value && value.defaultModel !== undefined && !isNonEmptyString(value.defaultModel)) {
		fail(source, "defaultModel must be a non-empty string");
	}
	if (
		"defaultThinkingLevel" in value &&
		value.defaultThinkingLevel !== undefined &&
		!isValidThinking(value.defaultThinkingLevel)
	) {
		fail(source, `defaultThinkingLevel must be one of ${THINKING_LEVELS.join(", ")}`);
	}
	if ("defaultTools" in value && value.defaultTools !== undefined && !isStringArray(value.defaultTools)) {
		fail(source, "defaultTools must be an array of strings");
	}
	for (const key of ["hideThinkingBlock", "enableSkillCommands"] as const) {
		if (key in value && value[key] !== undefined && typeof value[key] !== "boolean") {
			fail(source, `${key} must be a boolean`);
		}
	}
	if ("quietStartup" in value && value.quietStartup !== undefined) {
		const quiet = value.quietStartup;
		if (typeof quiet !== "boolean" && quiet !== "header") {
			fail(source, 'quietStartup must be a boolean or "header"');
		}
	}
	if ("tuiMode" in value && value.tuiMode !== undefined && value.tuiMode !== "regular" && value.tuiMode !== "fullscreen") {
		fail(source, 'tuiMode must be "regular" or "fullscreen"');
	}
	if ("outputPad" in value && value.outputPad !== undefined && value.outputPad !== 0 && value.outputPad !== 1) {
		fail(source, "outputPad must be 0 or 1");
	}
	if ("cacheWarming" in value && value.cacheWarming !== undefined && !["off", "streaming", "idle"].includes(String(value.cacheWarming))) {
		fail(source, 'cacheWarming must be "off", "streaming", or "idle"');
	}
	if (
		"defaultProjectTrust" in value &&
		value.defaultProjectTrust !== undefined &&
		!["ask", "always", "never"].includes(String(value.defaultProjectTrust))
	) {
		fail(source, 'defaultProjectTrust must be "ask", "always", or "never"');
	}
	if ("notices" in value && value.notices !== undefined) {
		if (!isRecord(value.notices)) fail(source, "notices must be an object");
		for (const key of ["cacheMisses", "cacheWarming", "compactionCosts", "reasoningDrops"]) {
			if (key in value.notices && value.notices[key] !== undefined && typeof value.notices[key] !== "boolean") {
				fail(source, `notices.${key} must be a boolean`);
			}
		}
	}
	if ("codemode" in value && value.codemode !== undefined) {
		if (!isRecord(value.codemode)) fail(source, "codemode must be an object");
		if (
			"mode" in value.codemode &&
			value.codemode.mode !== undefined &&
			value.codemode.mode !== "on" &&
			value.codemode.mode !== "only"
		) {
			fail(source, 'codemode.mode must be "on" or "only"');
		}
		if (
			"inlineBudget" in value.codemode &&
			value.codemode.inlineBudget !== undefined &&
			(typeof value.codemode.inlineBudget !== "number" ||
				!Number.isFinite(value.codemode.inlineBudget) ||
				value.codemode.inlineBudget < 0)
		) {
			fail(source, "codemode.inlineBudget must be a non-negative number");
		}
	}
	if ("markdown" in value && value.markdown !== undefined) {
		if (!isRecord(value.markdown)) fail(source, "markdown must be an object");
		if (
			"showLinkUrls" in value.markdown &&
			value.markdown.showLinkUrls !== undefined &&
			typeof value.markdown.showLinkUrls !== "boolean"
		) {
			fail(source, "markdown.showLinkUrls must be a boolean");
		}
		if (
			"codeBlockIndent" in value.markdown &&
			value.markdown.codeBlockIndent !== undefined &&
			typeof value.markdown.codeBlockIndent !== "string"
		) {
			fail(source, "markdown.codeBlockIndent must be a string");
		}
		if (
			"mermaid" in value.markdown &&
			value.markdown.mermaid !== undefined &&
			!["off", "final", "streaming"].includes(String(value.markdown.mermaid))
		) {
			fail(source, 'markdown.mermaid must be "off", "final", or "streaming"');
		}
	}
}

function validateRoleSpec(role: string, value: unknown, source: string): void {
	if (!isRecord(value)) fail(source, `roles.${role} must be an object`);
	if ("provider" in value && value.provider !== undefined && !isNonEmptyString(value.provider)) {
		fail(source, `roles.${role}.provider must be a non-empty string`);
	}
	if ("model" in value && value.model !== undefined && !isNonEmptyString(value.model)) {
		fail(source, `roles.${role}.model must be a non-empty string`);
	}
	if ("inheritModel" in value && value.inheritModel !== undefined && typeof value.inheritModel !== "boolean") {
		fail(source, `roles.${role}.inheritModel must be a boolean`);
	}
	if ("enabled" in value && value.enabled !== undefined && typeof value.enabled !== "boolean") {
		fail(source, `roles.${role}.enabled must be a boolean`);
	}
	if ("thinking" in value && value.thinking !== undefined && !isValidThinking(value.thinking)) {
		fail(source, `roles.${role}.thinking must be one of ${THINKING_LEVELS.join(", ")}`);
	}
	if ("tools" in value && value.tools !== undefined && !isStringArray(value.tools)) {
		fail(source, `roles.${role}.tools must be an array of strings`);
	}
	if ("description" in value && value.description !== undefined && typeof value.description !== "string") {
		fail(source, `roles.${role}.description must be a string`);
	}
}

export function validateDelegationLayer(value: Record<string, unknown>, source = "orchestrator-delegation.json"): void {
	if ("mode" in value && value.mode !== undefined && !isValidDelegationMode(value.mode)) {
		fail(source, `mode must be one of ${DELEGATION_MODES.join(", ")}`);
	}
	if ("directPrefix" in value && value.directPrefix !== undefined && !isNonEmptyString(value.directPrefix)) {
		fail(source, "directPrefix must be a non-empty string");
	}
	if ("roles" in value && value.roles !== undefined) {
		if (!isRecord(value.roles)) fail(source, "roles must be an object");
		for (const [role, spec] of Object.entries(value.roles)) {
			validateRoleSpec(role, spec, source);
		}
	}
	for (const key of ["discoveryTools", "selfReviewBlockedPatterns", "ignoredArtifactPatterns", "exemptExtensions", "testExtensions", "reviewExtensions", "verifyCommandPatterns", "verifyExcludePatterns", "modelMentionPatterns"]) {
		if (key in value && value[key] !== undefined && !isStringArray(value[key])) {
			fail(source, `${key} must be an array of strings`);
		}
	}
	if (
		"discoveryBudgets" in value &&
		value.discoveryBudgets !== undefined &&
		!isRecord(value.discoveryBudgets)
	) {
		fail(source, "discoveryBudgets must be an object");
	}
	if ("block" in value && value.block !== undefined && !isRecord(value.block)) {
		// The real reader warns and ignores; onboarding refuses to write a layer
		// that is already structurally wrong so it never preserves an accidental key.
		fail(source, "block must be an object (and belongs to orchestrator.json, not delegation)");
	}
}

export function validateDelegationDocument(
	value: Record<string, unknown>,
	source: string,
	section: string | null,
): void {
	if (section) {
		if (!(section in value) || value[section] === undefined) return;
		if (!isRecord(value[section])) fail(source, `${section} must be an object`);
		validateDelegationLayer(value[section], `${source}#${section}`);
		return;
	}
	validateDelegationLayer(value, source);
}

export function validateMcpDocument(value: Record<string, unknown>, source = "mcp.json"): void {
	if (!("mcpServers" in value) || value.mcpServers === undefined) return;
	if (!isRecord(value.mcpServers)) fail(source, "mcpServers must be an object");
	for (const [name, config] of Object.entries(value.mcpServers)) {
		if (!isRecord(config)) fail(source, `mcpServers.${name} must be an object`);
	}
}

function readValidatedFile(
	file: string,
	root: string,
	validator: (value: Record<string, unknown>, source: string) => void,
): { snapshot: JsonObjectSnapshot } {
	const snapshot = readJsonObjectSnapshot(file, root);
	validator(snapshot.value, file);
	return { snapshot };
}

function getAtPath(root: Record<string, unknown>, keys: readonly string[]): unknown {
	let current: unknown = root;
	for (const key of keys) {
		if (!isRecord(current)) return undefined;
		current = current[key];
	}
	return current;
}

function setAtPath(root: Record<string, unknown>, keys: readonly string[], value: unknown): void {
	if (keys.length === 0) return;
	let current = root;
	for (let index = 0; index < keys.length - 1; index += 1) {
		const key = keys[index]!;
		const next = current[key];
		if (!isRecord(next)) {
			const created: Record<string, unknown> = {};
			current[key] = created;
			current = created;
		} else {
			current = next;
		}
	}
	current[keys[keys.length - 1]!] = value;
}

function deleteAtPath(root: Record<string, unknown>, keys: readonly string[]): void {
	if (keys.length === 0) return;
	let current: unknown = root;
	for (let index = 0; index < keys.length - 1; index += 1) {
		if (!isRecord(current)) return;
		current = current[keys[index]!];
	}
	if (isRecord(current)) delete current[keys[keys.length - 1]!];
}

function formatValue(value: unknown): string {
	if (value === undefined) return "(unset)";
	if (typeof value === "string") return value;
	if (typeof value === "boolean" || typeof value === "number") return String(value);
	if (Array.isArray(value) && value.every((item) => typeof item === "string")) return `[${value.join(", ")}]`;
	return JSON.stringify(value);
}

function recordFieldChange(
	summary: string[],
	label: string,
	before: unknown,
	after: unknown,
): boolean {
	if (isDeepStrictEqual(before, after)) return false;
	const action = before === undefined ? "add" : after === undefined ? "remove" : "replace";
	summary.push(`${label} (${action}): ${formatValue(before)} -> ${formatValue(after)}`);
	return true;
}

export interface PlannedWrite {
	kind: "settings" | "delegation";
	path: string;
	root: string;
	before: RawSnapshot;
	afterValue: Record<string, unknown>;
	afterRaw: string;
	summary: string[];
}

export interface PlanBuildResult {
	ok: boolean;
	errors: string[];
	lines: string[];
	writes: PlannedWrite[];
	target: ConfigTarget | null;
}

export interface PlanBuildOptions {
	cwd: string;
	agentDir?: string;
	trusted: boolean;
	env?: NodeJS.ProcessEnv;
	availableModels?: readonly ProviderModelGroup[];
}

function findPreference(id: string): PreferenceDefinition | undefined {
	return PREFERENCE_DEFINITIONS.find((definition) => definition.id === id);
}

function pushUniqueSummary(summary: string[], line: string): void {
	if (!summary.includes(line)) summary.push(line);
}

export function buildOnboardingPlan(
	draft: OnboardingDraft,
	options: PlanBuildOptions,
): PlanBuildResult {
	let target: ConfigTarget;
	try {
		target = resolveConfigTarget({
			scope: draft.scope,
			cwd: options.cwd,
			...(options.agentDir !== undefined ? { agentDir: options.agentDir } : {}),
			...(options.env !== undefined ? { env: options.env } : {}),
			trusted: options.trusted,
		});
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return { ok: false, errors: [message], lines: [`Cannot prepare configuration: ${message}`], writes: [], target: null };
	}

	const errors: string[] = [];
	let settingsSnapshot: JsonObjectSnapshot | undefined;
	let delegationSnapshot: JsonObjectSnapshot | undefined;
	try {
		settingsSnapshot = readValidatedFile(
			target.settingsPath,
			target.root,
			validateSettingsDocument,
		).snapshot;
	} catch (error) {
		errors.push(error instanceof Error ? error.message : String(error));
	}
	try {
		delegationSnapshot = readValidatedFile(
			target.delegationPath,
			target.delegationRoot,
			(value, source) => validateDelegationDocument(value, source, target.delegationSection),
		).snapshot;
	} catch (error) {
		errors.push(error instanceof Error ? error.message : String(error));
	}
	if (errors.length > 0 || !settingsSnapshot || !delegationSnapshot) {
		return {
			ok: false,
			errors,
			lines: ["Cannot prepare configuration:", ...errors.map((message) => `  - ${message}`)],
			writes: [],
			target,
		};
	}

	const settings = structuredClone(settingsSnapshot.value);
	const delegationDoc = structuredClone(delegationSnapshot.value);
	const writes: PlannedWrite[] = [];

	// --- Settings ---------------------------------------------------------
	const settingsSummary: string[] = [];
	const beforeSettings = structuredClone(settings);

	if (draft.model.kind === "clear") {
		const oldProvider = getAtPath(settings, ["defaultProvider"]);
		const oldModel = getAtPath(settings, ["defaultModel"]);
		deleteAtPath(settings, ["defaultProvider"]);
		deleteAtPath(settings, ["defaultModel"]);
		recordFieldChange(settingsSummary, "default model", { provider: oldProvider, model: oldModel }, undefined);
	} else if (draft.model.kind === "model") {
		const provider = draft.model.provider.trim();
		const model = draft.model.model.trim();
		if (!provider || !model) {
			errors.push("Selected main model is missing a provider or model id");
		} else if (options.availableModels && !isAvailableModel(options.availableModels, provider, model)) {
			errors.push(`Selected main model ${provider}/${model} is not in the currently available model registry`);
		} else {
			const oldProvider = getAtPath(settings, ["defaultProvider"]);
			const oldModel = getAtPath(settings, ["defaultModel"]);
			settings.defaultProvider = provider;
			settings.defaultModel = model;
			recordFieldChange(
				settingsSummary,
				"default model",
				(oldProvider || oldModel) ? { provider: oldProvider, model: oldModel } : undefined,
				{ provider, model },
			);
		}
	}

	if (draft.thinking !== "keep") {
		if (!isValidThinking(draft.thinking)) {
			errors.push(`Invalid thinking level: ${String(draft.thinking)}`);
		} else {
			const previous = getAtPath(settings, ["defaultThinkingLevel"]);
			settings.defaultThinkingLevel = draft.thinking;
			recordFieldChange(settingsSummary, "default thinking level", previous, draft.thinking);
		}
	}

	let delegationModePreference: { label: string; value: DelegationMode } | undefined;
	for (const [id, value] of Object.entries(draft.preferences)) {
		const definition = findPreference(id);
		if (!definition) {
			errors.push(`Unknown preference: ${id}`);
			continue;
		}
		if (definition.scope === "global" && target.scope === "project") {
			errors.push(`${definition.label} can only be set in the global agent-directory settings`);
			continue;
		}
		const allowed = definition.values.find((candidate) => Object.is(candidate, value));
		if (allowed === undefined) {
			errors.push(`Invalid value for ${definition.label}: ${String(value)}`);
			continue;
		}
		if (definition.owner === "delegation") {
			if (definition.path.length !== 1 || definition.path[0] !== "mode" || !isValidDelegationMode(allowed)) {
				errors.push(`Unsupported delegation preference: ${id}`);
				continue;
			}
			delegationModePreference = { label: definition.label, value: allowed };
			continue;
		}
		const previous = getAtPath(settings, definition.path);
		setAtPath(settings, definition.path, allowed);
		recordFieldChange(settingsSummary, definition.label, previous, allowed);
	}

	// --- Delegation -------------------------------------------------------
	const delegationSummary: string[] = [];
	const beforeDelegationDoc = structuredClone(delegationDoc);
	let layer: Record<string, unknown>;
	let layerWasPresent = true;
	if (target.delegationSection) {
		const existing = delegationDoc[target.delegationSection];
		if (existing === undefined) {
			layer = {};
			layerWasPresent = false;
		} else if (isRecord(existing)) {
			layer = existing;
		} else {
			errors.push(`${target.delegationPath}#${target.delegationSection} must be an object`);
			layer = {};
			layerWasPresent = false;
		}
	} else {
		layer = delegationDoc;
	}

	let selectedDelegationMode: { label: string; value: DelegationMode } | undefined;
	if (draft.delegationMode !== "keep") {
		if (!isValidDelegationMode(draft.delegationMode)) {
			errors.push(`Invalid delegation mode: ${String(draft.delegationMode)}`);
		} else {
			selectedDelegationMode = { label: "delegation mode", value: draft.delegationMode };
		}
	}
	if (delegationModePreference) {
		if (selectedDelegationMode && selectedDelegationMode.value !== delegationModePreference.value) {
			errors.push(
				`Conflicting delegation mode selections: ${selectedDelegationMode.value} (delegation step) and ${delegationModePreference.value} (${delegationModePreference.label})`,
			);
		} else if (!selectedDelegationMode) {
			selectedDelegationMode = delegationModePreference;
		}
	}
	if (selectedDelegationMode) {
		const previous = layer.mode;
		layer.mode = selectedDelegationMode.value;
		recordFieldChange(delegationSummary, selectedDelegationMode.label, previous, selectedDelegationMode.value);
	}

	const roles = draft.roles;
	for (const role of ALL_ROLES) {
		const roleDraft = roles[role];
		if (!roleDraft) continue;
		const existingRoles = isRecord(layer.roles) ? layer.roles : undefined;
		if (layer.roles === undefined) {
			layer.roles = {};
		} else if (!isRecord(layer.roles)) {
			errors.push(`${target.delegationPath}: delegation.roles must be an object`);
			continue;
		}
		const rolesRecord = layer.roles as Record<string, unknown>;
		const existingRole = existingRoles && isRecord(existingRoles[role]) ? existingRoles[role] : undefined;
		const nextRole: Record<string, unknown> = existingRole ? structuredClone(existingRole) : {};

		if (roleDraft.model) {
			if (roleDraft.model.kind === "inherit") {
				delete nextRole.provider;
				delete nextRole.model;
				nextRole.inheritModel = true;
				pushUniqueSummary(delegationSummary, `role ${role}: inherit parent model`);
			} else {
				const provider = roleDraft.model.provider.trim();
				const model = roleDraft.model.model.trim();
				if (!provider || !model) {
					errors.push(`Role ${role} model override is missing a provider or model id`);
				} else if (options.availableModels && !isAvailableModel(options.availableModels, provider, model)) {
					errors.push(
						`Role ${role} model ${provider}/${model} is not in the currently available model registry`,
					);
				} else {
					nextRole.provider = provider;
					nextRole.model = model;
					nextRole.inheritModel = false;
					pushUniqueSummary(delegationSummary, `role ${role}: model ${provider}/${model}`);
				}
			}
		}
		if (roleDraft.thinking !== undefined) {
			if (!isValidThinking(roleDraft.thinking)) {
				errors.push(`Role ${role} thinking level is invalid`);
			} else {
				nextRole.thinking = roleDraft.thinking;
				pushUniqueSummary(delegationSummary, `role ${role}: thinking ${roleDraft.thinking}`);
			}
		}
		if (roleDraft.enabled !== undefined) {
			if (typeof roleDraft.enabled !== "boolean") {
				errors.push(`Role ${role} enabled must be a boolean`);
			} else {
				nextRole.enabled = roleDraft.enabled;
				pushUniqueSummary(delegationSummary, `role ${role}: ${roleDraft.enabled ? "enabled" : "disabled"}`);
			}
		}
		if (roleDraft.tools !== undefined) {
			if (!Array.isArray(roleDraft.tools) || roleDraft.tools.some((tool) => typeof tool !== "string")) {
				errors.push(`Role ${role} tools must be an array of tool names`);
			} else {
				const tools = [...new Set(roleDraft.tools.map((tool) => tool.trim().toLowerCase()).filter(Boolean))];
				if (tools.length === 0) {
					errors.push(
						`Role ${role} tools must include at least one tool; an empty list would restore defaults or omit routing restrictions in the delegation reader`,
					);
				} else if (isReadOnlyWorkerToolRole(role)) {
					const disallowed = tools.filter((tool) => !READ_ONLY_WORKER_TOOL_SET.has(tool));
					if (disallowed.length > 0) {
						errors.push(
							`Role ${role} is read-only; disallowed tool(s): ${disallowed.join(", ")} (allowed: ${[...READ_ONLY_WORKER_TOOL_SET].join(", ")})`,
						);
					} else {
						nextRole.tools = tools;
						pushUniqueSummary(delegationSummary, `role ${role}: tools ${tools.join(", ")}`);
					}
				} else {
					nextRole.tools = tools;
					pushUniqueSummary(delegationSummary, `role ${role}: tools ${tools.join(", ")}`);
				}
			}
		}

		if (!isDeepStrictEqual(existingRole ?? {}, nextRole)) {
			rolesRecord[role] = nextRole;
		}
	}

	if (target.delegationSection && !layerWasPresent && Object.keys(layer).length > 0) {
		delegationDoc[target.delegationSection] = layer;
	}

	if (errors.length === 0) {
		try {
			validateSettingsDocument(settings, target.settingsPath);
		} catch (error) {
			errors.push(error instanceof Error ? error.message : String(error));
		}
		try {
			validateDelegationDocument(delegationDoc, target.delegationPath, target.delegationSection);
		} catch (error) {
			errors.push(error instanceof Error ? error.message : String(error));
		}
	}

	if (errors.length > 0) {
		return {
			ok: false,
			errors,
			lines: ["Cannot prepare configuration:", ...errors.map((message) => `  - ${message}`)],
			writes: [],
			target,
		};
	}

	if (!isDeepStrictEqual(beforeSettings, settings)) {
		if (settingsSummary.length === 0) settingsSummary.push("settings updated");
		writes.push({
			kind: "settings",
			path: target.settingsPath,
			root: target.root,
			before: {
				exists: settingsSnapshot.exists,
				raw: settingsSnapshot.raw,
				mode: settingsSnapshot.mode,
			},
			afterValue: settings,
			afterRaw: serializeJson(settings),
			summary: settingsSummary,
		});
	}
	if (!isDeepStrictEqual(beforeDelegationDoc, delegationDoc)) {
		if (delegationSummary.length === 0) delegationSummary.push("delegation config updated");
		writes.push({
			kind: "delegation",
			path: target.delegationPath,
			root: target.delegationRoot,
			before: {
				exists: delegationSnapshot.exists,
				raw: delegationSnapshot.raw,
				mode: delegationSnapshot.mode,
			},
			afterValue: delegationDoc,
			afterRaw: serializeJson(delegationDoc),
			summary: delegationSummary,
		});
	}

	const lines: string[] = [];
	lines.push(
		`Scope: ${
			target.scope === "global"
				? `global agent dir (${target.agentDir})`
				: `trusted project overrides (${target.root})`
		}`,
	);
	if (target.delegationPathExplicit) {
		lines.push(`${DELEGATION_CONFIG_ENV} selects global delegation target: ${target.delegationPath}`);
	}
	if (writes.length === 0) {
		lines.push("No configuration changes.");
	} else {
		for (const write of writes) {
			lines.push(`File: ${write.path}`);
			for (const item of write.summary) lines.push(`  - ${item}`);
		}
	}
	const env = options.env ?? process.env;
	const envMode = env[DELEGATION_ENV]?.trim();
	if (envMode && (draft.delegationMode !== "keep" || writes.some((write) => write.kind === "delegation"))) {
		const shown = isValidDelegationMode(envMode.toLowerCase()) ? envMode.toLowerCase() : "set (invalid value ignored by the reader)";
		lines.push(
			`Note: ${DELEGATION_ENV} overrides the runtime delegation mode (${shown}); the environment variable was not modified.`,
		);
	}
	return { ok: true, errors: [], lines, writes, target };
}

function snapshotEquals(a: RawSnapshot, b: RawSnapshot): boolean {
	return (
		a.exists === b.exists &&
		(a.raw ?? null) === (b.raw ?? null) &&
		(a.mode ?? null) === (b.mode ?? null)
	);
}

function expectedModeAfterWrite(write: PlannedWrite): number {
	return write.before.mode ?? 0o600;
}

function commonAncestorPath(a: string, b: string): string {
	const resolvedA = path.resolve(a);
	const resolvedB = path.resolve(b);
	const rootA = path.parse(resolvedA).root;
	if (path.parse(resolvedB).root !== rootA) return rootA;
	const partsA = resolvedA.slice(rootA.length).split(path.sep).filter(Boolean);
	const partsB = resolvedB.slice(rootA.length).split(path.sep).filter(Boolean);
	const common: string[] = [];
	for (let index = 0; index < Math.min(partsA.length, partsB.length); index += 1) {
		if (partsA[index] !== partsB[index]) break;
		common.push(partsA[index]!);
	}
	return common.length === 0 ? rootA : path.join(rootA, ...common);
}

export interface ApplyResult {
	written: string[];
	backups: string[];
}

export interface RollbackOutcome {
	path: string;
	ok: boolean;
	restoredFrom: string | null;
	error?: string;
}

export interface ApplyFailureDetails {
	failedPath: string | null;
	failedCode: string;
	completedWrites: string[];
	backups: string[];
	rollback: RollbackOutcome[];
	retry: string;
}

export class OnboardingApplyError extends OnboardingConfigError {
	details: ApplyFailureDetails;

	constructor(code: string, message: string, details: ApplyFailureDetails) {
		super(code, message);
		this.name = "OnboardingApplyError";
		this.details = details;
	}
}

export interface ApplyOptions {
	agentDir: string;
	now?: Date;
	backupDir?: string;
	/** Required as `true` when applying to project scope; pass the current trust state. */
	trusted?: boolean;
	env?: NodeJS.ProcessEnv;
}

function rollbackWrites(applied: { write: PlannedWrite; backupPath: string | null }[]): RollbackOutcome[] {
	const outcomes: RollbackOutcome[] = [];
	for (const entry of [...applied].reverse()) {
		const { write, backupPath } = entry;
		const expectedAfter: RawSnapshot = {
			exists: true,
			raw: write.afterRaw,
			mode: expectedModeAfterWrite(write),
		};
		try {
			if (write.before.exists && write.before.raw !== null) {
				let restoredFrom: string | null = null;
				if (backupPath) {
					restoreBackup(backupPath, write.path, {
						root: write.root,
						expectedRaw: expectedAfter,
						...(write.before.mode !== null ? { mode: write.before.mode } : {}),
					});
					restoredFrom = backupPath;
				} else {
					atomicWriteRaw(write.path, write.before.raw, {
						root: write.root,
						expectedRaw: expectedAfter,
						...(write.before.mode !== null ? { mode: write.before.mode } : {}),
					});
				}
				const restored = readRawSnapshot(write.path, write.root);
				if (
					!restored.exists ||
					restored.raw !== write.before.raw ||
					(write.before.mode !== null && restored.mode !== write.before.mode)
				) {
					throw new Error("restored bytes or permissions do not match the original snapshot");
				}
				outcomes.push({ path: write.path, ok: true, restoredFrom });
			} else {
				const current = readRawSnapshot(write.path, write.root);
				if (!current.exists) {
					outcomes.push({ path: write.path, ok: true, restoredFrom: null });
				} else if (removeFileIfUnchanged(write.path, write.root, expectedAfter)) {
					outcomes.push({ path: write.path, ok: true, restoredFrom: null });
				} else {
					outcomes.push({
						path: write.path,
						ok: false,
						restoredFrom: null,
						error: "file changed before rollback could remove it",
					});
				}
			}
		} catch (error) {
			outcomes.push({
				path: write.path,
				ok: false,
				restoredFrom: backupPath,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}
	return outcomes.reverse();
}

function validateWrittenFile(write: PlannedWrite, target: ConfigTarget): void {
	const snapshot = readJsonObjectSnapshot(write.path, write.root);
	if (write.kind === "settings") validateSettingsDocument(snapshot.value, write.path);
	else validateDelegationDocument(snapshot.value, write.path, target.delegationSection);
	if (
		!isDeepStrictEqual(snapshot.value, write.afterValue) ||
		snapshot.raw !== write.afterRaw ||
		snapshot.mode !== expectedModeAfterWrite(write)
	) {
		throw new OnboardingConfigError(
			"validation-failed",
			`Validation failed after writing ${write.path}: on-disk content or permissions differ from the validated plan`,
		);
	}
}

export function applyOnboardingPlan(plan: PlanBuildResult, options: ApplyOptions): ApplyResult {
	if (!plan.ok || !plan.target) {
		throw new OnboardingConfigError(
			"invalid-plan",
			plan.errors.length > 0 ? plan.errors.join("; ") : "Onboarding plan is invalid",
		);
	}
	if (plan.writes.length === 0) return { written: [], backups: [] };
	const target = plan.target;
	if (target.scope === "project" && options.trusted !== true) {
		throw new OnboardingConfigError(
			"untrusted",
			"Refusing project write: project trust is required at write time. Re-run onboarding after verifying trust or choose global scope.",
		);
	}
	// Recheck that the resolved destinations (including an explicit global
	// delegation path) are still the targets that were previewed.
	const currentTarget = resolveConfigTarget({
		scope: target.scope,
		cwd: target.cwd,
		agentDir: target.agentDir,
		trusted: target.scope === "project" ? true : options.trusted === true,
		...(options.env !== undefined ? { env: options.env } : {}),
	});
	for (const key of ["root", "settingsPath", "delegationPath", "delegationRoot", "delegationSection"] as const) {
		if (currentTarget[key] !== target[key]) {
			throw new OnboardingConfigError(
				"stale-target",
				`Refusing to apply: resolved target ${key} changed since preview (${String(target[key])} -> ${String(currentTarget[key])}). Re-run the preview.`,
			);
		}
	}

	// Preflight every target before writing anything: stale/symlinked files abort
	// the whole batch. Targets already at the exact planned bytes are converged
	// no-ops, which makes repeating an apply safe without extra writes/backups.
	const pending: PlannedWrite[] = [];
	for (const write of plan.writes) {
		const current = readRawSnapshot(write.path, write.root);
		if (snapshotEquals(current, write.before)) {
			pending.push(write);
		} else if (
			current.exists &&
			current.raw === write.afterRaw &&
			current.mode === expectedModeAfterWrite(write)
		) {
			validateWrittenFile(write, target);
		} else {
			throw new OnboardingConfigError(
				"stale",
				`Refusing to apply stale config ${write.path}: it changed since the preview was prepared`,
			);
		}
	}
	if (pending.length === 0) return { written: [], backups: [] };

	const now = options.now ?? new Date();
	const backupRoot =
		options.backupDir ??
		path.join(
			path.resolve(options.agentDir),
			BACKUP_DIRNAME,
			`${sanitizeTimestamp(now)}-${randomUUID().slice(0, 8)}`,
		);
	const backupContainmentRoot = options.backupDir
		? commonAncestorPath(path.resolve(options.agentDir), path.resolve(backupRoot))
		: path.resolve(options.agentDir);
	const backups: string[] = [];
	const applied: { write: PlannedWrite; backupPath: string | null }[] = [];
	let failedPath: string | null = null;
	try {
		for (let index = 0; index < pending.length; index += 1) {
			const write = pending[index]!;
			failedPath = write.path;
			let backupPath: string | null = null;
			if (write.before.exists) {
				backupPath = createBackup(
					write.path,
					write.root,
					backupRoot,
					index,
					write.before,
					backupContainmentRoot,
				);
				backups.push(backupPath);
			}
			atomicWriteJson(write.path, write.afterValue, {
				root: write.root,
				expectedRaw: write.before,
				...(write.before.mode !== null ? { mode: write.before.mode } : {}),
			});
			applied.push({ write, backupPath });
		}
		failedPath = null;
		// Validate what actually landed on disk; if anything drifted, roll back.
		for (const write of pending) {
			failedPath = write.path;
			validateWrittenFile(write, target);
		}
		return { written: pending.map((write) => write.path), backups };
	} catch (error) {
		const rollback = rollbackWrites(applied);
		const failedCode = error instanceof OnboardingConfigError ? error.code : "apply-failed";
		const reason = error instanceof Error ? error.message : String(error);
		const completedWrites = applied.map((entry) => entry.write.path);
		const rollbackText =
			rollback.length === 0
				? "no completed writes to roll back"
				: rollback
						.map((outcome) => {
							if (outcome.ok) {
								return `${outcome.path}: ${
									outcome.restoredFrom ? `restored from ${outcome.restoredFrom}` : "removed new file"
								}`;
							}
							return `${outcome.path}: ROLLBACK FAILED (${outcome.error ?? "unknown"})${
								outcome.restoredFrom ? `; restore from ${outcome.restoredFrom}` : ""
							}`;
						})
						.join("; ");
		const allRolledBack = rollback.every((outcome) => outcome.ok);
		const retry = allRolledBack
			? "Fix the failure cause and retry the same apply; repeated apply converges without duplicate writes or backups."
			: "Restore the unresolved file from the listed backup before retrying the same apply.";
		const details: ApplyFailureDetails = {
			failedPath,
			failedCode,
			completedWrites,
			backups,
			rollback,
			retry,
		};
		const message = `Onboarding apply failed${
			failedPath ? ` while handling ${failedPath}` : ""
		}: ${reason}. Completed writes: ${
			completedWrites.length > 0 ? completedWrites.join(", ") : "none"
		}. Rollback: ${rollbackText}. Backups: ${
			backups.length > 0 ? backups.join(", ") : "none"
		}. ${retry}`;
		throw new OnboardingApplyError(failedCode, message, details);
	}
}

export function formatReloadGuidance(target: ConfigTarget): string {
	const overrideText =
		target.scope === "global"
			? `Global agent-dir config (${target.agentDir}) applies to every project. A trusted project's ${CONFIG_DIR_NAME}/settings.json and ${CONFIG_DIR_NAME}/${ORCHESTRATOR_BASENAME}#${DELEGATION_SECTION} override these values only for that trusted project; untrusted projects ignore project files.`
			: `Project overrides (${target.root}/${CONFIG_DIR_NAME}) apply only while this project is trusted and take precedence over the global agent-dir config (${target.agentDir}). Untrusted projects ignore project files.`;
	return `${overrideText} Run /reload to apply configuration changes to this session; new sessions pick them up automatically.`;
}

/** Read the selected target layer for display; malformed configs return undefined. */
export function readTargetDelegationBase(
	target: ConfigTarget,
): { mode?: string; roles: Record<string, Record<string, unknown>> } | undefined {
	try {
		const snapshot = readJsonObjectSnapshot(target.delegationPath, target.delegationRoot);
		validateDelegationDocument(snapshot.value, target.delegationPath, target.delegationSection);
		const layer = target.delegationSection
			? isRecord(snapshot.value[target.delegationSection])
				? (snapshot.value[target.delegationSection] as Record<string, unknown>)
				: {}
			: snapshot.value;
		const roles: Record<string, Record<string, unknown>> = {};
		if (isRecord(layer.roles)) {
			for (const [role, spec] of Object.entries(layer.roles)) {
				if (isRecord(spec)) roles[role] = spec;
			}
		}
		return {
			...(typeof layer.mode === "string" ? { mode: layer.mode } : {}),
			roles,
		};
	} catch {
		return undefined;
	}
}

export function readTargetSettingsBase(target: ConfigTarget): Record<string, unknown> | undefined {
	try {
		const snapshot = readJsonObjectSnapshot(target.settingsPath, target.root);
		validateSettingsDocument(snapshot.value, target.settingsPath);
		return snapshot.value;
	} catch {
		return undefined;
	}
}

export function describeSettingsTarget(target: ConfigTarget): string {
	return target.scope === "global"
		? `global agent dir (${target.agentDir})`
		: `trusted project (${target.root})`;
}
