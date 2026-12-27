/**
 * Dynamic model discovery helpers. No model IDs or presets are hardcoded:
 * onboarding always reads the available models from Pi's model registry and
 * groups them by provider.
 */

export interface RegistryModelLike {
	provider?: unknown;
	id?: unknown;
	name?: unknown;
	reasoning?: unknown;
}

export interface NormalizedModel {
	provider: string;
	id: string;
	name: string;
	reasoning: boolean;
}

export interface ProviderModelGroup {
	provider: string;
	displayName: string;
	models: NormalizedModel[];
}

export interface ModelRegistryLike {
	getAvailable?: () => unknown;
	getProviderDisplayName?: (provider: string) => string;
	refresh?: (options?: {
		allowNetwork?: boolean;
		providers?: readonly string[];
		force?: boolean;
		signal?: AbortSignal;
	}) => unknown;
	getProviderAuthStatus?: (provider: string) => unknown;
	getProviderAuth?: (provider: string) => unknown;
	getRegisteredProviderIds?: () => unknown;
	getError?: () => unknown;
}

function cleanString(value: unknown): string {
	return typeof value === "string" ? value.trim() : "";
}

export function normalizeRegistryModels(raw: unknown): NormalizedModel[] {
	if (!Array.isArray(raw)) return [];
	const seen = new Set<string>();
	const models: NormalizedModel[] = [];
	for (const item of raw) {
		if (!item || typeof item !== "object") continue;
		const record = item as RegistryModelLike;
		const provider = cleanString(record.provider);
		const id = cleanString(record.id);
		if (!provider || !id) continue;
		const key = `${provider}\0${id}`;
		if (seen.has(key)) continue;
		seen.add(key);
		const name = cleanString(record.name) || id;
		models.push({ provider, id, name, reasoning: record.reasoning === true });
	}
	models.sort((a, b) => {
		const provider = a.provider.localeCompare(b.provider);
		if (provider !== 0) return provider;
		const name = a.name.localeCompare(b.name);
		return name !== 0 ? name : a.id.localeCompare(b.id);
	});
	return models;
}

export function groupModelsByProvider(
	models: readonly NormalizedModel[],
	displayNameFor?: (provider: string) => string | undefined,
): ProviderModelGroup[] {
	const groups = new Map<string, ProviderModelGroup>();
	for (const model of models) {
		let group = groups.get(model.provider);
		if (!group) {
			const displayName = displayNameFor?.(model.provider)?.trim() || model.provider;
			group = { provider: model.provider, displayName, models: [] };
			groups.set(model.provider, group);
		}
		group.models.push(model);
	}
	const result = [...groups.values()];
	result.sort((a, b) => {
		const display = a.displayName.localeCompare(b.displayName);
		return display !== 0 ? display : a.provider.localeCompare(b.provider);
	});
	for (const group of result) {
		group.models.sort((a, b) => {
			const name = a.name.localeCompare(b.name);
			return name !== 0 ? name : a.id.localeCompare(b.id);
		});
	}
	return result;
}

/** Read available models defensively; a missing or broken registry is an empty list. */
export function availableModelGroups(registry: ModelRegistryLike | undefined): ProviderModelGroup[] {
	if (!registry || typeof registry.getAvailable !== "function") return [];
	try {
		const raw = registry.getAvailable();
		const displayNameFor =
			typeof registry.getProviderDisplayName === "function"
				? (provider: string) => {
						try {
							return registry.getProviderDisplayName?.(provider);
						} catch {
							return undefined;
						}
					}
				: undefined;
		return groupModelsByProvider(normalizeRegistryModels(raw), displayNameFor);
	} catch {
		return [];
	}
}

export function modelKey(provider: string, id: string): string {
	return `${provider}/${id}`;
}

export function formatModelLabel(model: NormalizedModel): string {
	const name = model.name && model.name !== model.id ? `${model.name} (${model.id})` : model.id;
	return `${model.provider} / ${name}`;
}

export function flattenProviderModels(groups: readonly ProviderModelGroup[]): NormalizedModel[] {
	const result: NormalizedModel[] = [];
	for (const group of groups) result.push(...group.models);
	return result;
}

export function isAvailableModel(
	groups: readonly ProviderModelGroup[],
	provider: string,
	modelId: string,
): boolean {
	return groups.some(
		(group) => group.provider === provider && group.models.some((model) => model.id === modelId),
	);
}

/** Action label the flow/UI should offer when authentication changed or no models are visible. */
export const REFRESH_MODELS_ACTION_LABEL = "Refresh available models";

export const DEFAULT_MODEL_REFRESH_TIMEOUT_MS = 15_000;

export type ProviderAuthState = "configured" | "unconfigured" | "expired" | "unknown";

export interface ProviderAuthReport {
	provider: string;
	displayName: string;
	state: ProviderAuthState;
	configured: boolean;
	source?: string;
	label?: string;
	warning?: string;
	guidance?: string;
}

export interface ModelAccessReport {
	groups: ProviderModelGroup[];
	models: NormalizedModel[];
	providers: ProviderAuthReport[];
	warnings: string[];
	guidance: string[];
}

export interface ModelRefreshOptions {
	allowNetwork?: boolean;
	providers?: readonly string[];
	force?: boolean;
	signal?: AbortSignal;
	timeoutMs?: number;
}

export interface ModelRefreshReport extends ModelAccessReport {
	refreshAttempted: boolean;
	refreshed: boolean;
	aborted: boolean;
	timedOut: boolean;
	errors: string[];
}

export interface ProviderAuthCheckResult {
	provider: string;
	resolved: boolean;
	report: ProviderAuthReport;
	warning?: string;
	timedOut?: boolean;
	aborted?: boolean;
}

function redactModelDiagnostic(text: string): string {
	return text
		.replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{8,}\b/g, "[REDACTED]")
		.replace(/\bgithub_pat_[A-Za-z0-9_]{8,}\b/g, "[REDACTED]")
		.replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, "[REDACTED]")
		.replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{6,}/gi, "$1[REDACTED]")
		.replace(/((?:api[_-]?key|token|secret|password)\s*[=:]\s*)[^\s,;]+/gi, "$1[REDACTED]");
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function displayNameFor(registry: ModelRegistryLike | undefined, provider: string): string {
	if (!registry || typeof registry.getProviderDisplayName !== "function") return provider;
	try {
		return registry.getProviderDisplayName(provider)?.trim() || provider;
	} catch {
		return provider;
	}
}

export function providerAuthReport(
	registry: ModelRegistryLike | undefined,
	provider: string,
): ProviderAuthReport {
	const displayName = displayNameFor(registry, provider);
	const missingGuidance = `Run /login ${provider} in Pi (or set the provider's API key environment variable), then choose "${REFRESH_MODELS_ACTION_LABEL}". Onboarding never collects or stores credentials.`;
	if (!registry || typeof registry.getProviderAuthStatus !== "function") {
		return { provider, displayName, state: "unknown", configured: false };
	}
	let raw: unknown;
	try {
		raw = registry.getProviderAuthStatus(provider);
	} catch (error) {
		return {
			provider,
			displayName,
			state: "unknown",
			configured: false,
			warning: `Could not read authentication status for ${provider}: ${redactModelDiagnostic(errorMessage(error))}. Run /login ${provider} or inspect provider settings, then refresh.`,
		};
	}
	if (typeof raw === "boolean") {
		return raw
			? { provider, displayName, state: "configured", configured: true }
			: { provider, displayName, state: "unconfigured", configured: false, warning: `No usable credentials were detected for ${provider}. ${missingGuidance}`, guidance: missingGuidance };
	}
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		return {
			provider,
			displayName,
			state: "unknown",
			configured: false,
			warning: `Authentication status for ${provider} was unavailable. ${missingGuidance}`,
			guidance: missingGuidance,
		};
	}
	const record = raw as Record<string, unknown>;
	const configured = record.configured === true;
	const source = cleanString(record.source) || undefined;
	const label = cleanString(record.label) || undefined;
	if (configured) {
		return {
			provider,
			displayName,
			state: "configured",
			configured: true,
			...(source ? { source } : {}),
			...(label ? { label } : {}),
		};
	}
	if (source === "stored") {
		return {
			provider,
			displayName,
			state: "expired",
			configured: false,
			source,
			...(label ? { label } : {}),
			warning: `Stored credentials for ${provider} did not resolve; they may be expired or invalid. ${missingGuidance}`,
			guidance: missingGuidance,
		};
	}
	return {
		provider,
		displayName,
		state: "unconfigured",
		configured: false,
		...(source ? { source } : {}),
		...(label ? { label } : {}),
		warning: `No usable credentials were detected for ${provider}. ${missingGuidance}`,
		guidance: missingGuidance,
	};
}

function registryProviderIds(registry: ModelRegistryLike | undefined): string[] {
	if (!registry || typeof registry.getRegisteredProviderIds !== "function") return [];
	try {
		const raw = registry.getRegisteredProviderIds();
		if (!Array.isArray(raw)) return [];
		return raw.map((item) => cleanString(item)).filter((item) => item.length > 0);
	} catch {
		return [];
	}
}

export function buildModelAccessReport(
	registry: ModelRegistryLike | undefined,
	groups?: readonly ProviderModelGroup[],
): ModelAccessReport {
	const resolvedGroups = groups ? [...groups] : availableModelGroups(registry);
	const models = flattenProviderModels(resolvedGroups);
	const providerIds = new Set<string>(resolvedGroups.map((group) => group.provider));
	for (const id of registryProviderIds(registry)) providerIds.add(id);
	const providers = [...providerIds]
		.sort((a, b) => a.localeCompare(b))
		.map((provider) => providerAuthReport(registry, provider));
	const warnings: string[] = [];
	for (const report of providers) {
		if (report.warning) warnings.push(report.warning);
	}
	if (registry && typeof registry.getError === "function") {
		try {
			const registryError = cleanString(registry.getError());
			if (registryError) {
				warnings.push(`Model registry reported: ${redactModelDiagnostic(registryError)}`);
			}
		} catch {
			// registry diagnostics are best effort
		}
	}
	const guidance: string[] = [];
	if (models.length === 0) {
		warnings.unshift("No authenticated provider models are available.");
		guidance.push(
			"Authenticate a provider with /login in Pi (or set its API key environment variable); onboarding never collects credentials.",
			`Then choose "${REFRESH_MODELS_ACTION_LABEL}" to reload Pi's model registry without restarting.`,
			"No model is guessed, ranked, or substituted: your existing selection is preserved until you pick an available model.",
		);
	} else if (providers.some((report) => report.warning)) {
		guidance.push(
			`Some provider credentials need attention. Re-authenticate with /login <provider>, then choose "${REFRESH_MODELS_ACTION_LABEL}".`,
		);
	}
	return { groups: resolvedGroups, models, providers, warnings, guidance };
}

function awaitWithTimeout<T>(
	promise: Promise<T>,
	timeoutMs: number | undefined,
	outerSignal: AbortSignal | undefined,
): Promise<
	| { kind: "fulfilled"; value: T }
	| { kind: "rejected"; error: unknown }
	| { kind: "timed-out" }
	| { kind: "aborted" }
> {
	if (outerSignal?.aborted) return Promise.resolve({ kind: "aborted" });
	if (!timeoutMs || timeoutMs <= 0) {
		return promise.then(
			(value) => ({ kind: "fulfilled" as const, value }),
			(error) => ({ kind: "rejected" as const, error }),
		);
	}
	return new Promise((resolve) => {
		let settled = false;
		const finish = (outcome: Parameters<typeof resolve>[0]) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			outerSignal?.removeEventListener("abort", onAbort);
			resolve(outcome);
		};
		const timer = setTimeout(() => finish({ kind: "timed-out" }), timeoutMs);
		const onAbort = () => finish({ kind: "aborted" });
		outerSignal?.addEventListener("abort", onAbort, { once: true });
		promise.then(
			(value) => finish({ kind: "fulfilled", value }),
			(error) => finish({ kind: "rejected", error }),
		);
	});
}

function parseRefreshErrors(raw: unknown): { errors: string[]; aborted: boolean } {
	if (!raw || typeof raw !== "object") return { errors: [], aborted: false };
	const record = raw as Record<string, unknown>;
	const aborted = record.aborted === true;
	const errors: string[] = [];
	const rawErrors = record.errors;
	if (rawErrors instanceof Map) {
		for (const [provider, error] of rawErrors.entries()) {
			errors.push(`${String(provider)}: ${redactModelDiagnostic(errorMessage(error))}`);
		}
	} else if (Array.isArray(rawErrors)) {
		for (const error of rawErrors) errors.push(redactModelDiagnostic(errorMessage(error)));
	} else if (rawErrors && typeof rawErrors === "object") {
		for (const [provider, error] of Object.entries(rawErrors as Record<string, unknown>)) {
			errors.push(`${provider}: ${redactModelDiagnostic(errorMessage(error))}`);
		}
	}
	return { errors, aborted };
}

/** Refresh Pi's registry (local catalog reload by default; network is opt-in) and re-read access. */
export async function refreshModelAccess(
	registry: ModelRegistryLike | undefined,
	options: ModelRefreshOptions = {},
): Promise<ModelRefreshReport> {
	const errors: string[] = [];
	let refreshAttempted = false;
	let refreshed = false;
	let aborted = false;
	let timedOut = false;
	const timeoutMs = options.timeoutMs ?? DEFAULT_MODEL_REFRESH_TIMEOUT_MS;
	if (registry && typeof registry.refresh === "function") {
		refreshAttempted = true;
		const controller = new AbortController();
		let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
		if (timeoutMs > 0) {
			timeoutTimer = setTimeout(() => controller.abort(), timeoutMs);
		}
		const signals: AbortSignal[] = [controller.signal];
		if (options.signal) signals.push(options.signal);
		const signal = signals.length > 1 ? AbortSignal.any(signals) : signals[0];
		const refreshPromise = Promise.resolve().then(() =>
			registry.refresh!({
				...(options.allowNetwork !== undefined ? { allowNetwork: options.allowNetwork } : {}),
				...(options.providers ? { providers: [...options.providers] } : {}),
				...(options.force !== undefined ? { force: options.force } : {}),
				signal,
			}),
		);
		// Never let a late rejection from an abandoned refresh become unhandled.
		refreshPromise.catch(() => {});
		const outcome = await awaitWithTimeout(refreshPromise, timeoutMs, options.signal);
		if (timeoutTimer) clearTimeout(timeoutTimer);
		if (outcome.kind === "timed-out") {
			timedOut = true;
			errors.push(`Model registry refresh timed out after ${timeoutMs}ms; showing the last known models. Check network access or run /reload and retry.`);
		} else if (outcome.kind === "aborted") {
			aborted = true;
			errors.push("Model registry refresh was cancelled; showing the last known models.");
		} else if (outcome.kind === "rejected") {
			errors.push(
				`Model registry refresh failed: ${redactModelDiagnostic(errorMessage(outcome.error))}. Last known models are still shown; check provider configuration and retry.`,
			);
		} else {
			const parsed = parseRefreshErrors(outcome.value);
			if (parsed.aborted) aborted = true;
			for (const item of parsed.errors) {
				errors.push(`Provider refresh error: ${item}. Last known models are still shown; check provider configuration and retry.`);
			}
			refreshed = !parsed.aborted && parsed.errors.length === 0;
		}
	} else {
		errors.push("Model registry refresh is unavailable in this Pi context; run /reload or restart Pi after authenticating.");
	}
	const report = buildModelAccessReport(registry);
	return {
		...report,
		refreshAttempted,
		refreshed,
		aborted,
		timedOut,
		errors,
		warnings: [...errors, ...report.warnings],
		guidance: report.guidance,
	};
}

/** Resolve/refresh a provider's credentials through Pi and return a secret-free status report. */
export async function refreshProviderAuth(
	registry: ModelRegistryLike | undefined,
	provider: string,
	options: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<ProviderAuthCheckResult> {
	const timeoutMs = options.timeoutMs ?? DEFAULT_MODEL_REFRESH_TIMEOUT_MS;
	const guidance = `Run /login ${provider} to re-authenticate, then choose "${REFRESH_MODELS_ACTION_LABEL}".`;
	let warning: string | undefined;
	let timedOut = false;
	let aborted = false;
	let resolved: boolean | undefined;
	if (registry && typeof registry.getProviderAuth === "function") {
		const attempt = Promise.resolve().then(() => registry.getProviderAuth!(provider));
		attempt.catch(() => {});
		const outcome = await awaitWithTimeout(attempt, timeoutMs, options.signal);
		if (outcome.kind === "timed-out") {
			timedOut = true;
			resolved = false;
			warning = `Authentication refresh for ${provider} timed out after ${timeoutMs}ms. Check network access and credentials. ${guidance}`;
		} else if (outcome.kind === "aborted") {
			aborted = true;
			resolved = false;
			warning = `Authentication refresh for ${provider} was cancelled. ${guidance}`;
		} else if (outcome.kind === "rejected") {
			resolved = false;
			warning = `Authentication refresh for ${provider} failed: ${redactModelDiagnostic(errorMessage(outcome.error))}. ${guidance}`;
		} else if (outcome.value) {
			resolved = true;
		} else {
			resolved = false;
			warning = `No usable authentication resolved for ${provider}. ${guidance}`;
		}
	}
	const report = providerAuthReport(registry, provider);
	if (resolved === undefined) resolved = report.configured;
	if (!warning && report.warning) warning = report.warning;
	return {
		provider,
		resolved,
		report,
		...(warning ? { warning } : {}),
		...(timedOut ? { timedOut: true } : {}),
		...(aborted ? { aborted: true } : {}),
	};
}
