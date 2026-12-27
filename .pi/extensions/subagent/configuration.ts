// Environment and configuration reads for the subagent extension.
//
// Every read happens when the owning function is called (extension
// construction or launch), never at module import time. Callers may pass an
// explicit environment object so isolated instances can be constructed in one
// process without sharing values.

import { realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

import { DEFAULT_STALL_AFTER_MS, DEFAULT_TOOL_STALL_AFTER_MS } from "./domain/status-limits.ts";
import { MAX_TURNS_ENV } from "./turn-budget.ts";
import { WORKER_LAUNCH_ENV } from "./worker-authorization.ts";

export const CHILD_ENV = "PI_SUBAGENT_CHILD";
export const LEGACY_CHILD_ENV = "PI_TMUX_SUBAGENT_CHILD";

export const DEFAULT_MAX_CONCURRENT = 8;
export const GC_DAYS = 7;
/** Default grace period for confirming an interrupt before reporting "requested". */
export const DEFAULT_INTERRUPT_CONFIRM_MS = 3_000;
/** Default silence, in seconds, before a run is called stalled (local patch 14). */
export const DEFAULT_STALL_SECONDS = DEFAULT_STALL_AFTER_MS / 1000;
/** Same, for a run inside a tool call, which is silent by construction. */
export const DEFAULT_TOOL_STALL_SECONDS = DEFAULT_TOOL_STALL_AFTER_MS / 1000;

/**
 * Read a positive integer from the environment.
 *
 * Strict on purpose: `parseInt` would happily read the "3" out of "3m" and the "1"
 * out of "1e9", and a threshold silently shortened by a typo is worse than one
 * that was ignored (the default is the documented behaviour).
 */
export function readIntEnv(
	name: string,
	fallback: number,
	env: NodeJS.ProcessEnv = process.env,
): number {
	const raw = env[name]?.trim();
	if (!raw) return fallback;
	if (!/^\d+$/.test(raw) || Number.parseInt(raw, 10) <= 0) {
		// Say so rather than silently running on the default: a typo in a
		// threshold is exactly the case where silence is expensive.
		console.error(`[subagent] ${name}="${raw}" is not a positive whole number; using ${fallback}.`);
		return fallback;
	}
	return Number.parseInt(raw, 10);
}

export function readBooleanEnv(
	name: string,
	fallback: boolean,
	env: NodeJS.ProcessEnv = process.env,
): boolean {
	const raw = env[name]?.trim();
	if (!raw) return fallback;
	return !/^(0|false|no|off)$/i.test(raw);
}

export function readNonNegativeIntEnv(
	name: string,
	fallback: number,
	env: NodeJS.ProcessEnv = process.env,
): number {
	const raw = env[name]?.trim();
	if (!raw) return fallback;
	const parsed = Number.parseInt(raw, 10);
	return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

export interface ParentConfiguration {
	maxConcurrent: number;
	notifyOnCompletion: boolean;
	killOnShutdown: boolean;
	gcDays: number;
	interruptConfirmMs: number;
	stallAfterMs: number;
	toolStallAfterMs: number;
}

/** Read the parent runtime configuration at its original construction point. */
export function readParentConfiguration(env: NodeJS.ProcessEnv = process.env): ParentConfiguration {
	return {
		maxConcurrent: readIntEnv("PI_SUBAGENT_MAX_CONCURRENT", DEFAULT_MAX_CONCURRENT, env),
		notifyOnCompletion: readBooleanEnv("PI_SUBAGENT_NOTIFY", true, env),
		killOnShutdown: readBooleanEnv("PI_SUBAGENT_KILL_ON_SHUTDOWN", false, env),
		gcDays: readNonNegativeIntEnv("PI_SUBAGENT_GC_DAYS", GC_DAYS, env),
		// How long subagent_interrupt waits for the child to confirm the interrupt
		// before reporting "requested" instead of "interrupted".
		interruptConfirmMs: readNonNegativeIntEnv("PI_SUBAGENT_INTERRUPT_CONFIRM_MS", DEFAULT_INTERRUPT_CONFIRM_MS, env),
		// How long a run may go without a usable activity snapshot before the widget
		// calls it stalled. Deliberately generous: our children shut down at
		// `agent_settled`, so silence is usually a long tool, not a hung child.
		stallAfterMs: readIntEnv("PI_SUBAGENT_STALL_SECONDS", DEFAULT_STALL_SECONDS, env) * 1000,
		// A tool call produces no events while it prints nothing, so it needs a much
		// longer leash than a streaming or waiting child.
		toolStallAfterMs:
			readIntEnv("PI_SUBAGENT_TOOL_STALL_SECONDS", DEFAULT_TOOL_STALL_SECONDS, env) * 1000,
	};
}

/** Legacy and current child markers select the child registration path. */
export function isChildLaunchEnvironment(env: NodeJS.ProcessEnv = process.env): boolean {
	return env[CHILD_ENV] === "1" || env[LEGACY_CHILD_ENV] === "1";
}

export interface ChildLaunchEnvironment {
	childRole: string | undefined;
	rawTrustedLaunch: string | undefined;
	rawMaxTurns: string | undefined;
}

/** Latch the child launch inputs before the markers are scrubbed. */
export function readChildLaunchEnvironment(env: NodeJS.ProcessEnv = process.env): ChildLaunchEnvironment {
	return {
		childRole: env.PI_SUBAGENT_ROLE,
		rawTrustedLaunch: env[WORKER_LAUNCH_ENV],
		rawMaxTurns: env[MAX_TURNS_ENV],
	};
}

/** Consume and clear launch-only markers at the original child-init time. */
export function clearChildLaunchEnvironment(env: NodeJS.ProcessEnv = process.env): void {
	delete env[CHILD_ENV];
	delete env[LEGACY_CHILD_ENV];
	delete env.PI_SUBAGENT_RPC;
	delete env.PI_SUBAGENT_CAPABILITIES;
	delete env.PI_ALLOW_CAPABILITIES;
	delete env[MAX_TURNS_ENV];
	delete env[WORKER_LAUNCH_ENV];
}

/** Clear the role markers when the worker session starts. */
export function clearWorkerRoleEnvironment(env: NodeJS.ProcessEnv = process.env): void {
	delete env.PI_ORCHESTRATOR_ROLE;
	delete env.PI_SUBAGENT_ROLE;
}

const WORKER_EXTENSION_SCHEME_RE = /^(?:builtin|npm|git|https?|file)$/i;

function splitColonDelimitedWorkerExtensions(chunk: string): string[] {
	const entries: string[] = [];
	let entryStart = 0;
	for (let i = 0; i < chunk.length; i += 1) {
		if (chunk[i] !== ":") continue;
		const before = chunk.slice(entryStart, i).trim();
		const after = chunk.slice(i + 1);
		if (WORKER_EXTENSION_SCHEME_RE.test(before)) continue;
		if (after.startsWith("//") || (/:\/\/[^/:?#]+$/.test(before) && /^\d+(?:[/:?#]|$)/.test(after))) continue;
		if (/^git:[^/:]+@[^/:]+$/i.test(before)) continue;
		entries.push(chunk.slice(entryStart, i));
		entryStart = i + 1;
	}
	entries.push(chunk.slice(entryStart));
	return entries;
}

export function parseWorkerExtensionsEnv(raw: string | undefined): string[] {
	if (!raw) return [];
	const chunks = raw.split(path.delimiter === ";" ? /[,;]/ : /,/);
	const entries = path.delimiter === ";" ? chunks : chunks.flatMap(splitColonDelimitedWorkerExtensions);
	return entries.map((entry) => entry.trim()).filter((entry) => entry.length > 0);
}

export interface WorkerExtensionPlan {
	/** Extra worker extension specifiers passed as repeatable `--extension` args. */
	extensions: string[];
	/** Human-readable diagnostics for stale optional entries and required-path problems. */
	diagnostics: string[];
	/** Configured optional RTK entries that no longer exist on disk. */
	staleOptional: string[];
	/** Required extension paths that do not exist (the launch itself will fail via Pi). */
	missingRequired: string[];
}

export interface WorkerExtensionPlanOptions {
	/** Working directory used to resolve relative extension paths. */
	cwd?: string;
	/** Bundled RTK path; defaults to the copy shipped beside this extension. */
	bundledRtkPath?: string;
}

const EXTENSION_SCHEME_PREFIX_RE = /^(?:builtin|npm|git|https?|file):/i;
const KNOWN_BUILTIN_EXTENSIONS = new Set(["builtin:mcp", "builtin:llama.cpp", "builtin:codemode", "builtin:tool-search"]);
const DEFAULT_BUNDLED_RTK_PATH = fileURLToPath(new URL("../rtk.ts", import.meta.url));

function expandConfiguredPath(specifier: string, cwd: string): string {
	if (specifier === "~") return homedir();
	if (specifier.startsWith("~/")) return path.join(homedir(), specifier.slice(2));
	return path.resolve(cwd, specifier);
}

function isRtkExtensionSpecifier(specifier: string): boolean {
	if (EXTENSION_SCHEME_PREFIX_RE.test(specifier)) return false;
	const normalized = specifier.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
	const base = path.posix.basename(normalized);
	if (base === "rtk.ts" || base === "rtk.js" || base === "rtk") return true;
	return normalized.endsWith("/rtk/index.ts") || normalized.endsWith("/rtk/index.js");
}

type ExtensionPathState =
	| { status: "exists"; resolvedPath: string }
	| { status: "missing" }
	| { status: "error"; message: string; code?: string };

function inspectExtensionPath(specifier: string, cwd: string): ExtensionPathState {
	const candidate = expandConfiguredPath(specifier, cwd);
	try {
		statSync(candidate);
		try {
			return { status: "exists", resolvedPath: realpathSync(candidate) };
		} catch {
			return { status: "exists", resolvedPath: candidate };
		}
	} catch (error) {
		const failure = error as NodeJS.ErrnoException;
		if (failure?.code === "ENOENT" || failure?.code === "ENOTDIR") return { status: "missing" };
		return {
			status: "error",
			message: failure instanceof Error ? failure.message : String(error),
			...(failure?.code ? { code: failure.code } : {}),
		};
	}
}

/**
 * Resolve inherited worker extension specifiers.
 *
 * Required extensions are preserved verbatim (and surfaced in diagnostics when
 * missing) so Pi fails startup loudly instead of silently running without them.
 * Optional RTK entries are special: a stale standalone path is ignored with a
 * diagnostic and replaced by the bundled copy when retained; duplicate RTK
 * copies (for example a standalone file plus the bundled file) collapse to one
 * `--extension` so the rewrite hook is registered once.
 */
export function resolveWorkerExtensionPlan(
	childExtensionPath: string,
	env: NodeJS.ProcessEnv = process.env,
	options: WorkerExtensionPlanOptions = {},
): WorkerExtensionPlan {
	const cwd = path.resolve(options.cwd ?? process.cwd());
	const childState = inspectExtensionPath(childExtensionPath, cwd);
	if (childState.status === "missing") {
		throw new Error(`Required policy extension "${childExtensionPath}" is missing; worker launch blocked.`);
	}
	if (childState.status === "error") {
		throw new Error(`Required policy extension "${childExtensionPath}" is not accessible: ${childState.message}`);
	}
	const parsedEntries = parseWorkerExtensionsEnv(env.PI_SUBAGENT_WORKER_EXTENSIONS);
	const bundledRtkPath = path.resolve(options.bundledRtkPath ?? DEFAULT_BUNDLED_RTK_PATH);
	const bundledState = inspectExtensionPath(bundledRtkPath, cwd);
	const bundledExists = bundledState.status === "exists";
	const bundledIdentity = bundledState.status === "exists" ? bundledState.resolvedPath : undefined;

	const diagnostics: string[] = [];
	const staleOptional: string[] = [];
	const missingRequired: string[] = [];
	const seen = new Set<string>([childExtensionPath]);
	const seenIdentities = new Map<string, string>();
	const extensions: string[] = [];

	interface RtkCandidate {
		specifier: string;
		resolvedPath: string;
		isBundled: boolean;
	}
	const existingRtk: RtkCandidate[] = [];
	const missingRtk: string[] = [];

	for (const entry of parsedEntries) {
		if (EXTENSION_SCHEME_PREFIX_RE.test(entry)) continue;
		if (!isRtkExtensionSpecifier(entry)) continue;
		const state = inspectExtensionPath(entry, cwd);
		if (state.status === "missing") {
			missingRtk.push(entry);
		} else if (state.status === "error") {
			throw new Error(`Worker extension "${entry}" is not accessible: ${state.message}`);
		} else {
			existingRtk.push({
				specifier: entry,
				resolvedPath: state.resolvedPath,
				isBundled: Boolean(bundledIdentity && state.resolvedPath === bundledIdentity),
			});
		}
	}

	let chosenRtk: string | undefined;
	const configuredBundled = existingRtk.find((candidate) => candidate.isBundled);
	if (configuredBundled) {
		chosenRtk = configuredBundled.specifier;
	} else if (existingRtk.length > 0) {
		chosenRtk = existingRtk[0]!.specifier;
	} else if (bundledExists) {
		chosenRtk = bundledRtkPath;
	}

	for (const entry of missingRtk) {
		staleOptional.push(entry);
		diagnostics.push(
			chosenRtk
				? `Stale optional worker extension "${entry}" was not found; ignoring it and retaining RTK at "${chosenRtk}".`
				: `Stale optional worker extension "${entry}" was not found and no bundled RTK is available; ignoring it.`,
		);
	}

	let chosenRtkEmitted = false;
	for (const configured of parsedEntries) {
		const trimmed = configured.trim();
		if (!trimmed) continue;

		if (EXTENSION_SCHEME_PREFIX_RE.test(trimmed)) {
			if (/^builtin:/i.test(trimmed) && !KNOWN_BUILTIN_EXTENSIONS.has(trimmed)) {
				diagnostics.push(`Unknown builtin worker extension "${trimmed}"; worker startup will fail.`);
			}
			if (!seen.has(trimmed)) {
				seen.add(trimmed);
				extensions.push(trimmed);
			}
			continue;
		}

		if (isRtkExtensionSpecifier(trimmed)) {
			if (!chosenRtk || chosenRtkEmitted) continue;
			if (!seen.has(chosenRtk)) {
				seen.add(chosenRtk);
				extensions.push(chosenRtk);
			}
			chosenRtkEmitted = true;
			continue;
		}

		if (seen.has(trimmed)) continue;
		const state = inspectExtensionPath(trimmed, cwd);
		if (state.status === "error") {
			throw new Error(`Worker extension "${trimmed}" is not accessible: ${state.message}`);
		}
		if (state.status === "missing") {
			missingRequired.push(trimmed);
			diagnostics.push(
				`Required worker extension "${trimmed}" was not found; worker startup will fail until it is restored or removed.`,
			);
			seen.add(trimmed);
			extensions.push(trimmed);
			continue;
		}
		const duplicateOf = seenIdentities.get(state.resolvedPath);
		if (duplicateOf) {
			diagnostics.push(
				`Duplicate worker extension "${trimmed}" ignored; already loading the same file as "${duplicateOf}".`,
			);
			continue;
		}
		seen.add(trimmed);
		seenIdentities.set(state.resolvedPath, trimmed);
		extensions.push(trimmed);
	}

	// When a stale optional RTK entry was present but no RTK entry appeared in
	// the configured list? It always appears in the loop above. If the only RTK
	// entry was missing and there was no bundled copy, it was simply omitted.
	if (chosenRtk && !chosenRtkEmitted && existingRtk.length > 0) {
		extensions.push(chosenRtk);
	}

	// Report duplicate configured RTK copies after selection.
	if (chosenRtk) {
		for (const candidate of existingRtk) {
			if (candidate.specifier === chosenRtk) continue;
			if (candidate.isBundled && chosenRtk === candidate.specifier) continue;
			diagnostics.push(`Duplicate optional RTK worker extension "${candidate.specifier}" ignored; using "${chosenRtk}".`);
		}
	}

	return { extensions, diagnostics, staleOptional, missingRequired };
}

export function resolveWorkerExtensions(
	childExtensionPath: string,
	env: NodeJS.ProcessEnv = process.env,
	options: WorkerExtensionPlanOptions = {},
): string[] {
	return resolveWorkerExtensionPlan(childExtensionPath, env, options).extensions;
}

interface ModelRegistryLike {
	getProvider?: (provider: string) => unknown;
	find?: (provider: string, modelId: string) => unknown;
	getApiKeyAndHeaders?: (model: unknown) => Promise<{ ok: boolean; error?: string }>;
	getApiKeyForProvider?: (provider: string) => Promise<string | undefined>;
	hasConfiguredAuth?: (model: unknown) => boolean;
	getProviderAuthStatus?: (provider: string) => { configured?: boolean } | undefined;
}

export function resolveModel(
	ctx: ExtensionContext,
	providerOverride: string | undefined,
	modelOverride: string | undefined,
	env: NodeJS.ProcessEnv = process.env,
): { provider: string; model: string } {
	const envProvider = env.PI_SUBAGENT_PROVIDER?.trim();
	const envModel = env.PI_SUBAGENT_MODEL?.trim();
	const explicitProvider = providerOverride?.trim() || envProvider;
	const explicitModel = modelOverride?.trim() || envModel;

	let provider = explicitProvider || ctx.model?.provider || "";
	let model = explicitModel || ctx.model?.id || env.PI_MODEL?.trim() || "";

	// Preserve exact registered ids before treating a provider-like prefix as
	// shorthand. Otherwise, split a qualified explicit override only when its
	// prefix is a known provider; inherited model ids are never parsed.
	const registry = (ctx as { modelRegistry?: ModelRegistryLike }).modelRegistry;
	const isRegistered = (candidateProvider: string, candidateModel: string) =>
		Boolean(registry?.find?.(candidateProvider, candidateModel));
	if (explicitModel && !isRegistered(provider, model)) {
		if (!explicitProvider) {
			const separator = explicitModel.indexOf("/");
			if (separator > 0 && separator < explicitModel.length - 1) {
				const candidateProvider = explicitModel.slice(0, separator);
				if (candidateProvider === ctx.model?.provider || registry?.getProvider?.(candidateProvider)) {
					provider = candidateProvider;
					if (!isRegistered(provider, explicitModel)) model = explicitModel.slice(separator + 1);
				}
			}
		} else {
			const providerPrefix = `${explicitProvider}/`;
			if (model.startsWith(providerPrefix)) model = model.slice(providerPrefix.length);
		}
	}

	if (!model) throw new Error("No model is active. Pass both provider and model to the subagent tool.");
	if (!provider) throw new Error("No provider is active. Pass both provider and model to the subagent tool.");
	return { provider, model };
}

export function hasExplicitModelOverride(
	providerOverride: string | undefined,
	modelOverride: string | undefined,
	env: NodeJS.ProcessEnv = process.env,
): boolean {
	return Boolean(
		providerOverride?.trim() ||
			modelOverride?.trim() ||
			env.PI_SUBAGENT_PROVIDER?.trim() ||
			env.PI_SUBAGENT_MODEL?.trim(),
	);
}

export async function validateModelSelection(
	ctx: ExtensionContext,
	selected: { provider: string; model: string },
	explicitOverride: boolean,
): Promise<void> {
	if (!explicitOverride) return;
	const registry = (ctx as { modelRegistry?: ModelRegistryLike }).modelRegistry;
	if (!registry) return;

	let resolvedModel: unknown;
	if (typeof registry.find === "function") {
		resolvedModel = registry.find(selected.provider, selected.model);
		if (!resolvedModel) {
			throw new Error(
				`Unknown subagent model: ${selected.provider}/${selected.model}. Check the provider and model id.`,
			);
		}
	}

	const hasConfiguredAuthCheck = resolvedModel !== undefined && typeof registry.hasConfiguredAuth === "function";
	const hasProviderAuthStatusCheck = typeof registry.getProviderAuthStatus === "function";
	const hasApiKeyAndHeadersCheck = resolvedModel !== undefined && typeof registry.getApiKeyAndHeaders === "function";

	if (hasConfiguredAuthCheck) {
		if (!registry.hasConfiguredAuth!(resolvedModel)) {
			throw new Error(
				`No credentials configured for subagent provider "${selected.provider}" (model ${selected.provider}/${selected.model}). Configure credentials (for example via /login or provider API key) before launching.`,
			);
		}
	} else if (hasProviderAuthStatusCheck) {
		const status = registry.getProviderAuthStatus!(selected.provider);
		if (status && status.configured === false) {
			throw new Error(
				`No credentials configured for subagent provider "${selected.provider}" (model ${selected.provider}/${selected.model}). Configure credentials (for example via /login or provider API key) before launching.`,
			);
		}
	}

	if (hasApiKeyAndHeadersCheck) {
		const auth = await registry.getApiKeyAndHeaders!(resolvedModel);
		if (auth && auth.ok === false) {
			throw new Error(
				`No credentials configured for subagent model ${selected.provider}/${selected.model}: ${auth.error ?? "missing API key"}. Configure credentials (for example via /login or provider API key) before launching.`,
			);
		}
	}

	if (
		!hasConfiguredAuthCheck &&
		!hasProviderAuthStatusCheck &&
		!hasApiKeyAndHeadersCheck &&
		typeof registry.getApiKeyForProvider === "function"
	) {
		const apiKey = await registry.getApiKeyForProvider(selected.provider);
		if (!apiKey) {
			throw new Error(
				`No credentials configured for subagent provider "${selected.provider}" (model ${selected.provider}/${selected.model}). Configure credentials (for example via /login or provider API key) before launching.`,
			);
		}
	}
}
