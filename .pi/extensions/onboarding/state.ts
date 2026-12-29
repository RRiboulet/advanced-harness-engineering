/**
 * Onboarding state persistence and startup gating.
 *
 * `scripts/bootstrap.sh` creates `<activeAgentDir>/onboarding.json` for a fresh
 * install only:
 *   { schemaVersion: 1, installedAt: ISO, status: "pending", lastCompletedStep: null }
 * No file is silent. Completed/dismissed states are never prompted again.
 */

import * as path from "node:path";

import {
	DEFAULT_REMIND_COOLDOWN_MS,
	ONBOARDING_REMIND_COOLDOWN_ENV,
	ONBOARDING_SCHEMA_VERSION,
	ONBOARDING_STATE_BASENAME,
	ONBOARDING_STATUSES,
	SETTINGS_BASENAME,
	type OnboardingStatus,
} from "./constants.ts";
import {
	OnboardingConfigError,
	atomicWriteJson,
	isRecord,
	readJsonObjectSnapshot,
	readRawSnapshot,
	type RawSnapshot,
} from "./fs-safe.ts";

export interface OnboardingProgress {
	mode?: string;
	scope?: string;
	lastStep?: string;
	lastCompletedStep?: string | null;
	/** Canonical project root this progress belongs to. */
	projectRoot?: string;
	draft?: Record<string, unknown>;
	integrationChecks?: Record<string, unknown>;
}

export interface OnboardingState {
	schemaVersion: typeof ONBOARDING_SCHEMA_VERSION;
	installedAt: string;
	status: OnboardingStatus;
	lastCompletedStep: string | null;
	startedAt?: string;
	updatedAt?: string;
	completedAt?: string;
	dismissedAt?: string;
	lastPromptedAt?: string;
	promptCount?: number;
	progress?: OnboardingProgress;
	/** Isolated safe progress per project root (private agent-dir metadata only). */
	progressByProject?: Record<string, OnboardingProgress>;
	[key: string]: unknown;
}

export interface OnboardingStateRead {
	path: string;
	exists: boolean;
	state?: OnboardingState;
	error?: string;
}

export function onboardingStateFile(agentDir: string): string {
	return path.join(path.resolve(agentDir), ONBOARDING_STATE_BASENAME);
}

function isValidIsoString(value: unknown): value is string {
	return typeof value === "string" && value.trim().length > 0 && Number.isFinite(Date.parse(value));
}

function validateOnboardingProgress(
	value: unknown,
	source: string,
): asserts value is OnboardingProgress {
	if (!isRecord(value)) {
		throw new OnboardingConfigError("invalid-state", `${source}: progress must be an object`);
	}
	for (const key of ["mode", "scope", "lastStep"] as const) {
		if (value[key] !== undefined && typeof value[key] !== "string") {
			throw new OnboardingConfigError("invalid-state", `${source}: progress.${key} must be a string`);
		}
	}
	if (value.draft !== undefined && !isRecord(value.draft)) {
		throw new OnboardingConfigError("invalid-state", `${source}: progress.draft must be an object`);
	}
	if (value.integrationChecks !== undefined && !isRecord(value.integrationChecks)) {
		throw new OnboardingConfigError(
			"invalid-state",
			`${source}: progress.integrationChecks must be an object`,
		);
	}
	if (value.projectRoot !== undefined && typeof value.projectRoot !== "string") {
		throw new OnboardingConfigError("invalid-state", `${source}: progress.projectRoot must be a string`);
	}
	if (
		value.lastCompletedStep !== undefined &&
		value.lastCompletedStep !== null &&
		typeof value.lastCompletedStep !== "string"
	) {
		throw new OnboardingConfigError(
			"invalid-state",
			`${source}: progress.lastCompletedStep must be a string or null`,
		);
	}
}

export function validateOnboardingState(value: unknown, source = ONBOARDING_STATE_BASENAME): OnboardingState {
	if (!isRecord(value)) {
		throw new OnboardingConfigError("invalid-state", `${source} must contain a JSON object`);
	}
	if (value.schemaVersion !== ONBOARDING_SCHEMA_VERSION) {
		throw new OnboardingConfigError(
			"invalid-state",
			`${source}: schemaVersion must be ${ONBOARDING_SCHEMA_VERSION}`,
		);
	}
	if (!isValidIsoString(value.installedAt)) {
		throw new OnboardingConfigError("invalid-state", `${source}: installedAt must be an ISO timestamp`);
	}
	if (
		typeof value.status !== "string" ||
		!(ONBOARDING_STATUSES as readonly string[]).includes(value.status)
	) {
		throw new OnboardingConfigError(
			"invalid-state",
			`${source}: status must be one of ${ONBOARDING_STATUSES.join(", ")}`,
		);
	}
	if (
		value.lastCompletedStep !== null &&
		typeof value.lastCompletedStep !== "string"
	) {
		throw new OnboardingConfigError(
			"invalid-state",
			`${source}: lastCompletedStep must be a string or null`,
		);
	}
	for (const key of ["startedAt", "updatedAt", "completedAt", "dismissedAt", "lastPromptedAt"] as const) {
		if (value[key] !== undefined && !isValidIsoString(value[key])) {
			throw new OnboardingConfigError("invalid-state", `${source}: ${key} must be an ISO timestamp`);
		}
	}
	if (
		value.promptCount !== undefined &&
		(typeof value.promptCount !== "number" ||
			!Number.isInteger(value.promptCount) ||
			value.promptCount < 0)
	) {
		throw new OnboardingConfigError("invalid-state", `${source}: promptCount must be a non-negative integer`);
	}
	if (value.progress !== undefined) {
		validateOnboardingProgress(value.progress, source);
	}
	if (value.progressByProject !== undefined) {
		if (!isRecord(value.progressByProject)) {
			throw new OnboardingConfigError("invalid-state", `${source}: progressByProject must be an object`);
		}
		for (const [projectRoot, progress] of Object.entries(value.progressByProject)) {
			if (!projectRoot.trim()) {
				throw new OnboardingConfigError("invalid-state", `${source}: progressByProject keys must be non-empty project roots`);
			}
			validateOnboardingProgress(progress, `${source}: progressByProject[${projectRoot}]`);
		}
	}
	return value as OnboardingState;
}

export function readOnboardingState(agentDir: string): OnboardingStateRead {
	const file = onboardingStateFile(agentDir);
	try {
		const snapshot = readRawSnapshot(file, agentDir);
		if (!snapshot.exists) return { path: file, exists: false };
		const json = readJsonObjectSnapshot(file, agentDir);
		const state = validateOnboardingState(json.value, file);
		return { path: file, exists: true, state };
	} catch (error) {
		return {
			path: file,
			exists: true,
			error: error instanceof Error ? error.message : String(error),
		};
	}
}

export function initialOnboardingState(now: Date = new Date()): OnboardingState {
	return {
		schemaVersion: ONBOARDING_SCHEMA_VERSION,
		installedAt: now.toISOString(),
		status: "pending",
		lastCompletedStep: null,
	};
}

export function writeOnboardingState(
	agentDir: string,
	state: OnboardingState,
	options: {
		now?: Date;
		expectedRaw?: RawSnapshot;
	} = {},
): OnboardingState {
	const now = options.now ?? new Date();
	const next: OnboardingState = {
		...state,
		updatedAt: now.toISOString(),
	};
	validateOnboardingState(next);
	const file = onboardingStateFile(agentDir);
	const expected = options.expectedRaw ?? readRawSnapshot(file, agentDir);
	atomicWriteJson(file, next, { root: agentDir, expectedRaw: expected, mode: 0o600 });
	return next;
}

export function updateOnboardingState(
	agentDir: string,
	updater: (state: OnboardingState) => OnboardingState,
	options: {
		now?: Date;
		createIfMissing?: boolean;
	} = {},
): OnboardingState {
	const now = options.now ?? new Date();
	const file = onboardingStateFile(agentDir);
	const raw = readRawSnapshot(file, agentDir);
	let current: OnboardingState;
	if (!raw.exists) {
		if (!options.createIfMissing) {
			throw new OnboardingConfigError("missing-state", `Onboarding state file does not exist: ${file}`);
		}
		current = initialOnboardingState(now);
	} else {
		const snapshot = readJsonObjectSnapshot(file, agentDir);
		current = validateOnboardingState(snapshot.value, file);
	}
	const next = updater(structuredClone(current));
	validateOnboardingState(next);
	const written = {
		...next,
		updatedAt: now.toISOString(),
	};
	atomicWriteJson(file, written, { root: agentDir, expectedRaw: raw, mode: 0o600 });
	return written;
}

export function markReminded(state: OnboardingState, now: Date = new Date()): OnboardingState {
	return {
		...state,
		lastPromptedAt: now.toISOString(),
		promptCount: (state.promptCount ?? 0) + 1,
		updatedAt: now.toISOString(),
	};
}

export function markDismissed(state: OnboardingState, now: Date = new Date()): OnboardingState {
	const next: OnboardingState = {
		...state,
		status: "dismissed",
		dismissedAt: now.toISOString(),
		updatedAt: now.toISOString(),
	};
	delete next.lastPromptedAt;
	return next;
}

export function onboardingProjectKey(cwd: string): string {
	return path.resolve(cwd);
}

/**
 * Return saved progress only for the current project. New writes always record
 * `projectRoot`; legacy untagged drafts are only reused for global-scope choices
 * (project-scope drafts without an identity are ambiguous and hidden).
 */
export function projectProgressFor(
	state: OnboardingState | undefined,
	cwd: string,
): OnboardingProgress | undefined {
	if (!state) return undefined;
	const key = onboardingProjectKey(cwd);
	const mapped = state.progressByProject?.[key];
	if (mapped) return mapped;
	const legacy = state.progress;
	if (!legacy) return undefined;
	if (legacy.projectRoot !== undefined) return legacy.projectRoot === key ? legacy : undefined;
	if (legacy.scope === "project") return undefined;
	return legacy;
}

export function markCompleted(
	state: OnboardingState,
	lastCompletedStep: string,
	now: Date = new Date(),
): OnboardingState {
	const next: OnboardingState = {
		...state,
		status: "completed",
		lastCompletedStep,
		completedAt: now.toISOString(),
		updatedAt: now.toISOString(),
	};
	delete next.lastPromptedAt;
	return next;
}

export function markInProgress(
	state: OnboardingState,
	options: {
		lastCompletedStep: string | null;
		progress: OnboardingProgress;
		now?: Date;
	},
): OnboardingState {
	const now = options.now ?? new Date();
	const next: OnboardingState = {
		...state,
		status: "in_progress",
		startedAt: state.startedAt ?? now.toISOString(),
		lastCompletedStep: options.lastCompletedStep,
		progress: options.progress,
		updatedAt: now.toISOString(),
	};
	// An explicitly paused/interrupted guide resumes without waiting for the
	// reminder cooldown.
	delete next.lastPromptedAt;
	return next;
}

function envFlagTruthy(value: string | undefined): boolean {
	if (typeof value !== "string") return false;
	const normalized = value.trim().toLowerCase();
	return normalized.length > 0 && !["0", "false", "no", "off"].includes(normalized);
}

export function isOnboardingExcludedEnvironment(env: NodeJS.ProcessEnv = process.env): boolean {
	if (envFlagTruthy(env.CI)) return true;
	if (envFlagTruthy(env.PI_ONBOARDING_DISABLED)) return true;
	const piOnboarding = typeof env.PI_ONBOARDING === "string" ? env.PI_ONBOARDING.trim().toLowerCase() : "";
	if (piOnboarding && ["off", "0", "false", "disabled", "no"].includes(piOnboarding)) return true;
	if (envFlagTruthy(env.PI_SUBAGENT_CHILD)) return true;
	if (envFlagTruthy(env.PI_TMUX_SUBAGENT_CHILD)) return true;
	if (typeof env.PI_ORCHESTRATOR_ROLE === "string" && env.PI_ORCHESTRATOR_ROLE.trim().toLowerCase() === "worker") {
		return true;
	}
	if (typeof env.PI_SUBAGENT_ROLE === "string" && env.PI_SUBAGENT_ROLE.trim().length > 0) return true;
	return false;
}

export function resolveRemindCooldownMs(env: NodeJS.ProcessEnv = process.env): number {
	const raw = env[ONBOARDING_REMIND_COOLDOWN_ENV];
	if (typeof raw !== "string" || !raw.trim()) return DEFAULT_REMIND_COOLDOWN_MS;
	const parsed = Number(raw.trim());
	if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_REMIND_COOLDOWN_MS;
	return Math.floor(parsed);
}

export function hasConfiguredUserDefaults(agentDir: string): boolean {
	try {
		const file = path.join(path.resolve(agentDir), SETTINGS_BASENAME);
		const snapshot = readJsonObjectSnapshot(file, agentDir);
		if (!snapshot.exists) return false;
		const provider = snapshot.value.defaultProvider;
		const model = snapshot.value.defaultModel;
		return (
			(typeof provider === "string" && provider.trim().length > 0) ||
			(typeof model === "string" && model.trim().length > 0)
		);
	} catch {
		// An unreadable or malformed settings file is ambiguous; do not invite on
		// top of it. Manual `/onboarding` remains available.
		return true;
	}
}

export interface StartupPromptDecision {
	prompt: boolean;
	reason: string;
}

export function shouldPromptOnStartup(input: {
	stateRead: OnboardingStateRead;
	mode: string;
	env?: NodeJS.ProcessEnv;
	now?: Date;
	cooldownMs?: number;
	configuredUser?: boolean;
}): StartupPromptDecision {
	if (input.mode !== "tui") return { prompt: false, reason: "not-tui" };
	if (isOnboardingExcludedEnvironment(input.env ?? process.env)) {
		return { prompt: false, reason: "excluded-environment" };
	}
	if (!input.stateRead.exists) return { prompt: false, reason: "no-state-file" };
	if (input.stateRead.error || !input.stateRead.state) {
		return { prompt: false, reason: "invalid-state" };
	}
	const state = input.stateRead.state;
	if (state.status === "completed") return { prompt: false, reason: "completed" };
	if (state.status === "dismissed") return { prompt: false, reason: "dismissed" };
	if (input.configuredUser && state.status === "pending" && !state.progress) {
		return { prompt: false, reason: "configured-user" };
	}
	if (state.lastPromptedAt) {
		const last = Date.parse(state.lastPromptedAt);
		const now = (input.now ?? new Date()).getTime();
		const cooldown = input.cooldownMs ?? DEFAULT_REMIND_COOLDOWN_MS;
		// Treat a clock moved backwards as still inside the cooldown so an early
		// duplicate reminder never fires.
		if (Number.isFinite(last) && (now < last || now - last < cooldown)) {
			return { prompt: false, reason: "cooldown" };
		}
	}
	return { prompt: true, reason: state.status === "in_progress" ? "resume-interrupted" : "fresh-install" };
}
