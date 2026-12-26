/**
 * Execution modes and plan-artifact containment (UCE-07).
 *
 * Execution mode is orthogonal to delegation mode and capability grants. Only
 * an explicit trusted user selection is enforceable; inferred task language
 * never changes the effective mode or grants authority. This module is pure
 * and performs no I/O at import time.
 */

import { lstatSync, readlinkSync, realpathSync, statSync } from "node:fs";
import * as path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import { redactSecrets } from "./advisor.ts";
import type { AuthorizationContext, OperationClass, StructuredRejection } from "./authorization.ts";
import type { ExactId } from "./capability-registry.ts";
import { normalizeUserPath } from "./policy-files.ts";

export const EXECUTION_MODES = ["auto", "plan", "implement", "review"] as const;
export type ExecutionMode = (typeof EXECUTION_MODES)[number];

export const DEFAULT_EXECUTION_MODE: ExecutionMode = "auto";
export const DEFAULT_PLAN_ARTIFACT_ROOT = "docs/specs";
export const EXECUTION_MODE_CONTRACT_VERSION = 1 as const;
export const EXECUTION_MODE_ENTRY_TYPE = "orchestrator-execution-mode";
export const EXECUTION_MODE_REQUEST_CHANNEL = "orchestrator:execution-mode:request";

export interface ExecutionModeState {
	contractVersion: typeof EXECUTION_MODE_CONTRACT_VERSION;
	mode: ExecutionMode;
	modeSource: "explicit";
	planArtifactRoot: string;
	requestedPlanArtifacts: readonly string[];
	revision: number;
	updatedAt: number;
}

export interface ExecutionModeInfo {
	mode: ExecutionMode;
	modeSource: AuthorizationContext["modeSource"];
	planArtifactRoot: string;
	requestedPlanArtifacts: readonly string[];
	revision: number;
}

export type ParsedModeCommand =
	| { kind: "status" }
	| { kind: "explain" }
	| { kind: "set"; mode: ExecutionMode; artifact?: string }
	| { kind: "invalid"; remedy: string };

export function isExecutionMode(value: unknown): value is ExecutionMode {
	return typeof value === "string" && (EXECUTION_MODES as readonly string[]).includes(value);
}

export function defaultExecutionModeInfo(): ExecutionModeInfo {
	return {
		mode: DEFAULT_EXECUTION_MODE,
		modeSource: "none",
		planArtifactRoot: DEFAULT_PLAN_ARTIFACT_ROOT,
		requestedPlanArtifacts: [],
		revision: 0,
	};
}

export function parseModeCommand(text: string): ParsedModeCommand | undefined {
	const trimmed = typeof text === "string" ? text.trim() : "";
	if (!/^\/mode(?=\s|$)/u.test(trimmed)) return undefined;
	const rest = trimmed.slice("/mode".length).trim();
	if (!rest || rest === "status") return { kind: "status" };
	if (rest === "explain") return { kind: "explain" };
	const firstSpace = rest.search(/\s/u);
	const modeText = (firstSpace === -1 ? rest : rest.slice(0, firstSpace)).toLowerCase();
	if (!isExecutionMode(modeText)) {
		return {
			kind: "invalid",
			remedy: "Usage: /mode [auto|plan|implement|review] [exact-artifact-path] | /mode status | /mode explain. No mode changed.",
		};
	}
	let remainder = firstSpace === -1 ? "" : rest.slice(firstSpace + 1).trim();
	if (remainder.startsWith("--artifact ")) remainder = remainder.slice("--artifact ".length).trim();
	if ((remainder.startsWith('"') && remainder.endsWith('"')) || (remainder.startsWith("'") && remainder.endsWith("'"))) {
		remainder = remainder.slice(1, -1).trim();
	}
	if (modeText !== "plan" && remainder) {
		return {
			kind: "invalid",
			remedy: `Only plan mode accepts an exact planning artifact path; /mode ${modeText} does not take an artifact. No mode changed.`,
		};
	}
	return { kind: "set", mode: modeText, ...(remainder ? { artifact: remainder } : {}) };
}

function canonicalThroughExisting(rawPath: string, depth = 0): string {
	if (depth > 40) return path.resolve(rawPath);
	const absolute = path.resolve(rawPath);
	let probe = absolute;
	const tail: string[] = [];
	for (let index = 0; index < 128; index += 1) {
		try {
			const stat = lstatSync(probe);
			if (stat.isSymbolicLink()) {
				const link = readlinkSync(probe);
				const target = path.resolve(path.dirname(probe), link);
				const resolvedTarget = canonicalThroughExisting(target, depth + 1);
				return tail.length > 0 ? path.join(resolvedTarget, ...tail.reverse()) : resolvedTarget;
			}
			const real = realpathSync(probe);
			return tail.length > 0 ? path.join(real, ...tail.reverse()) : real;
		} catch {
			const parent = path.dirname(probe);
			if (parent === probe) return absolute;
			tail.push(path.basename(probe));
			probe = parent;
		}
	}
	return absolute;
}

function isContained(root: string, candidate: string): boolean {
	const relative = path.relative(root, candidate);
	return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function isInsideRootFile(root: string, candidate: string): boolean {
	const relative = path.relative(root, candidate);
	return relative !== "" && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function forbiddenArtifactPath(canonicalCwd: string, canonicalTarget: string): boolean {
	const relative = path.relative(canonicalCwd, canonicalTarget).split(path.sep).join("/");
	if (!relative || relative === ".") return true;
	const segments = relative.split("/").map((segment) => segment.toLowerCase());
	if (segments.includes(".git") || segments.includes("node_modules") || segments.includes(".pi")) return true;
	const base = segments.at(-1) ?? "";
	return ["permissions.json", "settings.json", "auth.json", "mcp-auth.json"].includes(base);
}

export function normalizePlanArtifactRoot(raw: unknown): { ok: true; root: string } | { ok: false; remedy: string } {
	const candidate = raw === undefined ? DEFAULT_PLAN_ARTIFACT_ROOT : raw;
	if (typeof candidate !== "string" || !candidate.trim()) {
		return {
			ok: false,
			remedy: `Designated plan artifact root must be a non-empty relative path; using ${DEFAULT_PLAN_ARTIFACT_ROOT}.`,
		};
	}
	const trimmed = candidate.trim().replace(/\\/g, "/");
	if (
		path.posix.isAbsolute(trimmed) ||
		/[\u0000-\u001f\u007f]/u.test(trimmed) ||
		/[*?[\]{}]/u.test(trimmed)
	) {
		return { ok: false, remedy: "Designated plan artifact root must be a plain relative directory inside the repository." };
	}
	const segments = trimmed.split("/").filter((segment) => segment.length > 0 && segment !== ".");
	if (segments.length === 0 || segments.some((segment) => segment === "..")) {
		return { ok: false, remedy: "Designated plan artifact root must stay inside the repository without '..' segments." };
	}
	return { ok: true, root: segments.join("/") };
}

function cleanArtifactCandidate(raw: string): { ok: true; normalized: string } | { ok: false; remedy: string } {
	const trimmed = raw.trim();
	if (!trimmed) return { ok: false, remedy: "Name one exact planning artifact path." };
	if (/[\u0000-\u001f\u007f]/u.test(trimmed) || /[*?[\]{}]/u.test(trimmed)) {
		return { ok: false, remedy: "Planning artifact paths must be exact names without globs or control characters." };
	}
	if (redactSecrets(trimmed) !== trimmed) {
		return { ok: false, remedy: "Planning artifact paths must not contain credential or secret values." };
	}
	const normalized = normalizeUserPath(trimmed).replace(/\\/g, "/");
	if (path.posix.isAbsolute(normalized)) {
		return { ok: false, remedy: "Planning artifact paths must be relative to the repository, not absolute or file URLs." };
	}
	const rawSegments = normalized.split("/");
	if (rawSegments.some((segment) => segment === "..")) {
		return { ok: false, remedy: "Planning artifact paths must not contain '..' traversal segments." };
	}
	const segments = rawSegments.filter((segment) => segment.length > 0 && segment !== ".");
	if (segments.length === 0) return { ok: false, remedy: "Name one exact planning artifact path." };
	return { ok: true, normalized: segments.join("/") };
}

interface ResolvedPlanRoot {
	ok: true;
	cwd: string;
	root: string;
	rootLabel: string;
}

function resolvePlanRoot(cwd: string, rawRoot: string): ResolvedPlanRoot | { ok: false; remedy: string } {
	const checkedRoot = normalizePlanArtifactRoot(rawRoot);
	if (!checkedRoot.ok) return checkedRoot;
	const absoluteCwd = path.resolve(cwd);
	const canonicalCwd = canonicalThroughExisting(absoluteCwd);
	const canonicalRoot = canonicalThroughExisting(path.resolve(absoluteCwd, checkedRoot.root));
	if (!isContained(canonicalCwd, canonicalRoot) || canonicalRoot === canonicalCwd) {
		return {
			ok: false,
			remedy: "Designated plan artifact root resolves outside the repository; trusted configuration may only narrow the root.",
		};
	}
	return { ok: true, cwd: canonicalCwd, root: canonicalRoot, rootLabel: checkedRoot.root };
}

export interface ResolvedPlanArtifact {
	/** Exact canonical path relative to the canonical repository cwd, '/'-separated. */
	relativePath: string;
	canonicalPath: string;
}

/**
 * Resolve an explicit user-named planning artifact request. The request must be
 * relative and exact, may name the root-relative filename or the repo-relative
 * path, and is accepted only after SDK-alias normalization and canonical
 * containment (including symlink resolution) under the designated root.
 */
export function resolvePlanArtifactRequest(
	raw: string,
	cwd: string,
	rawRoot: string = DEFAULT_PLAN_ARTIFACT_ROOT,
): { ok: true; artifact: ResolvedPlanArtifact } | { ok: false; remedy: string } {
	const root = resolvePlanRoot(cwd, rawRoot);
	if (!root.ok) return root;
	const cleaned = cleanArtifactCandidate(raw);
	if (!cleaned.ok) return cleaned;
	const primary = canonicalThroughExisting(path.resolve(path.resolve(cwd), cleaned.normalized));
	let canonicalTarget: string | undefined;
	if (isInsideRootFile(root.root, primary)) {
		canonicalTarget = primary;
	} else {
		const underRoot = canonicalThroughExisting(path.resolve(path.resolve(cwd), root.rootLabel, cleaned.normalized));
		if (isInsideRootFile(root.root, underRoot)) canonicalTarget = underRoot;
	}
	if (!canonicalTarget || !isInsideRootFile(root.root, canonicalTarget)) {
		return {
			ok: false,
			remedy: `Exact planning artifact "${redactSecrets(raw).slice(0, 160)}" is outside designated root ${root.rootLabel}. Request an exact artifact inside that root with /mode plan <exact-relative-artifact>.`,
		};
	}
	if (forbiddenArtifactPath(root.cwd, canonicalTarget)) {
		return { ok: false, remedy: "Config, permission, dependency, and git-internal files never qualify as planning artifacts." };
	}
	try {
		if (statSync(canonicalTarget).isDirectory()) {
			return { ok: false, remedy: "A planning artifact must be an exact file path, not a directory." };
		}
	} catch {
		// A not-yet-created file is valid when its parent/alias containment is safe.
	}
	const relativePath = path.relative(root.cwd, canonicalTarget).split(path.sep).join("/");
	return { ok: true, artifact: { relativePath, canonicalPath: canonicalTarget } };
}

function resolveActualArtifactTarget(
	raw: string,
	cwd: string,
	rawRoot: string,
): { ok: true; canonicalPath: string } | { ok: false } {
	const root = resolvePlanRoot(cwd, rawRoot);
	if (!root.ok) return { ok: false };
	if (!raw || /[\u0000-\u001f\u007f]/u.test(raw)) return { ok: false };
	// Resolve exactly as the installed SDK write/edit tools do: normalizeUserPath
	// strips @, expands ~/file URLs, and folds unicode spaces, but does not trim
	// ASCII whitespace or translate backslashes on POSIX. Authorization must name
	// the file the SDK will actually target, not a friendlier variant.
	const normalized = normalizeUserPath(raw);
	const rawSegments = normalized.split(/[\\/]/u);
	if (rawSegments.some((segment) => segment === "..")) return { ok: false };
	const absolute = path.isAbsolute(normalized)
		? path.resolve(normalized)
		: path.resolve(path.resolve(cwd), normalized);
	const canonicalTarget = canonicalThroughExisting(absolute);
	if (!isInsideRootFile(root.root, canonicalTarget)) return { ok: false };
	if (forbiddenArtifactPath(root.cwd, canonicalTarget)) return { ok: false };
	try {
		if (statSync(canonicalTarget).isDirectory()) return { ok: false };
	} catch {
		// Creating a new exact file is allowed if containment holds.
	}
	return { ok: true, canonicalPath: canonicalTarget };
}

function pathInputsFromTool(input: unknown): string[] {
	if (!input || typeof input !== "object" || Array.isArray(input)) return [];
	const record = input as Record<string, unknown>;
	const paths: string[] = [];
	for (const key of ["path", "file_path"]) {
		if (typeof record[key] === "string" && record[key].trim()) paths.push(record[key]);
	}
	if (Array.isArray(record.paths)) {
		for (const entry of record.paths) {
			if (typeof entry === "string" && entry.trim()) paths.push(entry);
		}
	}
	return paths;
}

const MUTATING_FILE_TOOLS = new Set(["write", "edit", "apply_patch", "notebook_edit", "delete", "move", "rename"]);
const SHELL_TOOLS = new Set(["bash", "powershell", "shell"]);

function modeRejection(mode: ExecutionMode, equivalenceKey: string, remedy: string) {
	return {
		ruleId: `mode:${mode}`,
		code: "mode-denied",
		source: "mode" as const,
		decidedBy: "default" as const,
		retryable: false,
		remedy: redactSecrets(remedy),
		equivalenceKey,
	};
}

export interface ModeCeilingEvaluationInput {
	context: AuthorizationContext;
	operation: ExactId;
	operationClass: OperationClass;
	toolId: ExactId;
	integrationId: ExactId;
	equivalenceKey: ExactId;
	input?: unknown;
	cwd?: string;
	planArtifactRoot?: string;
	requestedPlanArtifacts?: readonly string[];
}

/**
 * Evaluate only explicit execution-mode ceilings. The central engine remains
 * the sole authority; this function merely describes the mode ceiling for
 * explicit review/plan. Inferred modes return undefined and grant nothing.
 */
export function evaluateExplicitModeCeiling(input: ModeCeilingEvaluationInput) {
	const { context } = input;
	if (context.modeSource !== "explicit") return undefined;
	const mode = context.mode;
	if (mode !== "review" && mode !== "plan") return undefined;

	const isRestrictedClass = input.operationClass === "unknown" || input.operationClass === "sensitive";
	if (isRestrictedClass) {
		const remedy =
			mode === "review"
				? `Explicit review mode is read-only and cannot approve ${input.operationClass} external operations or mutations; perform an approved read with normal trust/policy or switch to /mode implement.`
				: `Explicit plan mode prohibits external mutations and unknown external operations unless independently classified read-only by a trusted integration; request an exact planning artifact with /mode plan <exact-relative-artifact> or switch to /mode implement.`;
		return modeRejection(mode, input.equivalenceKey, remedy);
	}

	const toolId = input.toolId.trim().toLowerCase();
	const isShell = SHELL_TOOLS.has(toolId);
	const isFileMutation = MUTATING_FILE_TOOLS.has(toolId);
	const rootInput = input.planArtifactRoot ?? DEFAULT_PLAN_ARTIFACT_ROOT;
	const checkedRoot = normalizePlanArtifactRoot(rootInput);
	const rootLabel = checkedRoot.ok ? checkedRoot.root : DEFAULT_PLAN_ARTIFACT_ROOT;

	if (mode === "review") {
		if (isShell || isFileMutation) {
			return modeRejection(
				mode,
				input.equivalenceKey,
				`Explicit review mode is read-only for local files and shell commands; ${isShell ? "do not run shell commands" : "use read/grep/find/ls instead of write/edit"} or switch to /mode implement.`,
			);
		}
		return undefined;
	}

	// Explicit plan mode: every mutation must be one exact user-named artifact.
	if (isShell) {
		return modeRejection(
			mode,
			input.equivalenceKey,
			`Explicit plan mode prohibits shell commands and shell redirection; only one exact user-named planning artifact inside designated root ${rootLabel} may be written. Request /mode plan <exact-relative-artifact> or switch to /mode implement.`,
		);
	}
	if (!isFileMutation) return undefined;
	if (context.actor === "worker") {
		return modeRejection(
			mode,
			input.equivalenceKey,
			`Explicit plan mode prohibits worker writes; only an exact user-named planning artifact inside designated root ${rootLabel} may be written by the parent. Switch to /mode implement for worker mutations.`,
		);
	}
	const targets = pathInputsFromTool(input.input);
	if (targets.length !== 1) {
		return modeRejection(
			mode,
			input.equivalenceKey,
			`Explicit plan mode requires one exact path matching the user-named planning artifact inside designated root ${rootLabel}. Request /mode plan <exact-relative-artifact> or switch to /mode implement.`,
		);
	}
	const cwd = input.cwd ?? process.cwd();
	const requested = new Set<string>();
	for (const requestedRaw of input.requestedPlanArtifacts ?? []) {
		const resolved = resolvePlanArtifactRequest(requestedRaw, cwd, rootInput);
		if (resolved.ok) requested.add(resolved.artifact.canonicalPath);
	}
	if (requested.size > 0) {
		const actual = resolveActualArtifactTarget(targets[0]!, cwd, rootInput);
		if (actual.ok && requested.has(actual.canonicalPath)) return undefined;
	}
	return modeRejection(
		mode,
		input.equivalenceKey,
		`Explicit plan mode permits only the exact user-named planning artifact inside designated root ${rootLabel}; this path does not match. Request it explicitly with /mode plan <exact-relative-artifact> or switch to /mode implement.`,
	);
}

export function formatExecutionModeStatus(info: ExecutionModeInfo): string {
	const artifacts = info.requestedPlanArtifacts.length > 0 ? info.requestedPlanArtifacts.join(", ") : "(none)";
	return [
		`Execution mode: ${info.mode} (${info.modeSource})`,
		`Delegation mode is independent (inspect with /delegation).`,
		`Plan artifact root: ${info.planArtifactRoot}`,
		`Requested plan artifacts: ${artifacts}`,
		`Change: /mode auto|plan|implement|review (plan accepts one exact artifact path).`,
	].join("\n");
}

export function formatExecutionModeExplain(info: ExecutionModeInfo): string {
	return [
		formatExecutionModeStatus(info),
		"auto: routes work and grants no operation by itself.",
		"implement: normal central authorization for ordinary work; sensitive/unknown operations still require exact approval.",
		"review: explicit read-only ceiling for local files and shell commands; external reads follow normal trust/policy.",
		"plan: explicit mutation ceiling allowing only the exact user-named planning artifact inside the designated root.",
		"Inferred task language never changes the effective mode or grants authority.",
	].join("\n");
}

/** Validate and normalize a persisted mode record from the active branch. */
export function normalizeExecutionModeRecord(value: unknown): ExecutionModeState | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	const record = value as Record<string, unknown>;
	if (record.contractVersion !== EXECUTION_MODE_CONTRACT_VERSION) return undefined;
	if (!isExecutionMode(record.mode) || record.modeSource !== "explicit") return undefined;
	const root = normalizePlanArtifactRoot(record.planArtifactRoot);
	if (!root.ok) return undefined;
	if (!Number.isSafeInteger(record.revision) || (record.revision as number) < 0) return undefined;
	if (!Array.isArray(record.requestedPlanArtifacts)) return undefined;
	const artifacts = record.requestedPlanArtifacts.filter(
		(entry): entry is string => typeof entry === "string" && entry.trim().length > 0,
	);
	if (record.mode !== "plan" && artifacts.length > 0) return undefined;
	return {
		contractVersion: EXECUTION_MODE_CONTRACT_VERSION,
		mode: record.mode,
		modeSource: "explicit",
		planArtifactRoot: root.root,
		requestedPlanArtifacts: record.mode === "plan" ? [...new Set(artifacts)].sort() : [],
		revision: record.revision as number,
		updatedAt: typeof record.updatedAt === "number" && Number.isFinite(record.updatedAt) ? record.updatedAt : 0,
	};
}

export function modeInfoFromState(
	state: Pick<ExecutionModeState, "mode" | "modeSource" | "planArtifactRoot" | "requestedPlanArtifacts" | "revision">,
): ExecutionModeInfo {
	return {
		mode: state.mode,
		modeSource: state.modeSource,
		planArtifactRoot: state.planArtifactRoot,
		requestedPlanArtifacts: [...state.requestedPlanArtifacts],
		revision: state.revision,
	};
}

// --- Protected cross-extension provider channel ---------------------------
// Orchestrator and subagent load through separate Jiti module instances, so
// state travels over the shared host event bus rather than module singletons.

interface ExecutionModeRequestEnvelope {
	ctx?: Pick<ExtensionContext, "hasUI" | "ui">;
	accepted: boolean;
	reply: (info: ExecutionModeInfo) => void;
}

export type ExecutionModeProvider = (
	ctx?: Pick<ExtensionContext, "hasUI" | "ui">,
) => ExecutionModeInfo | Promise<ExecutionModeInfo>;

let activeExecutionModeProvider: ExecutionModeProvider | undefined;

function normalizeModeInfo(value: unknown): ExecutionModeInfo | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	const info = value as Record<string, unknown>;
	if (!isExecutionMode(info.mode)) return undefined;
	const modeSource =
		info.modeSource === "explicit" || info.modeSource === "none" || info.modeSource === "inferred"
			? info.modeSource
			: "none";
	const root = normalizePlanArtifactRoot(info.planArtifactRoot);
	if (!root.ok) return undefined;
	const artifacts = Array.isArray(info.requestedPlanArtifacts)
		? info.requestedPlanArtifacts.filter((entry): entry is string => typeof entry === "string")
		: [];
	return {
		mode: info.mode,
		modeSource,
		planArtifactRoot: root.root,
		requestedPlanArtifacts: [...new Set(artifacts)].sort(),
		revision: Number.isSafeInteger(info.revision) && (info.revision as number) >= 0 ? (info.revision as number) : 0,
	};
}

export function registerExecutionModeProvider(
	handler: ExecutionModeProvider,
	pi?: Pick<ExtensionAPI, "events">,
): () => void {
	activeExecutionModeProvider = handler;
	let unsubscribe: (() => void) | undefined;
	const events = pi?.events;
	if (events && typeof events.on === "function") {
		try {
			unsubscribe = events.on(EXECUTION_MODE_REQUEST_CHANNEL, (payload: unknown) => {
				if (!payload || typeof payload !== "object") return;
				const envelope = payload as ExecutionModeRequestEnvelope;
				if (typeof envelope.reply !== "function") return;
				envelope.accepted = true;
				void Promise.resolve()
					.then(() => handler(envelope.ctx))
					.then(
						(info) => envelope.reply(normalizeModeInfo(info) ?? defaultExecutionModeInfo()),
						() => envelope.reply(defaultExecutionModeInfo()),
					);
			});
		} catch {
			unsubscribe = undefined;
		}
	}
	return () => {
		if (activeExecutionModeProvider === handler) activeExecutionModeProvider = undefined;
		try {
			unsubscribe?.();
		} catch {
			// Shutdown cleanup must not escape.
		}
	};
}

export async function requestExecutionMode(
	pi: Pick<ExtensionAPI, "events"> | undefined,
	ctx?: Pick<ExtensionContext, "hasUI" | "ui">,
): Promise<ExecutionModeInfo | undefined> {
	const events = pi?.events;
	if (events && typeof events.emit === "function") {
		let resolveReply: ((info: ExecutionModeInfo) => void) | undefined;
		let settled = false;
		const response = new Promise<ExecutionModeInfo>((resolve) => {
			resolveReply = resolve;
		});
		const envelope: ExecutionModeRequestEnvelope = {
			ctx,
			accepted: false,
			reply: (info) => {
				if (settled) return;
				settled = true;
				resolveReply?.(info);
			},
		};
		try {
			events.emit(EXECUTION_MODE_REQUEST_CHANNEL, envelope);
		} catch {
			// An unavailable bus is not an authorization grant.
		}
		if (envelope.accepted) return normalizeModeInfo(await response);
		// A host bus with no registered provider is an uninitialized orchestrator:
		// never borrow another extension instance's module state from the same process.
		return undefined;
	}
	if (activeExecutionModeProvider) {
		try {
			return normalizeModeInfo(await activeExecutionModeProvider(ctx));
		} catch {
			return undefined;
		}
	}
	return undefined;
}
