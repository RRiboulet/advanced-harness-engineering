// Per-launch worker authorization decision, brief construction and recorded
// worker/profile scope resolution. Pure domain logic plus the brief writer; the
// concrete runtime consumes one immutable decision per launch.

import { writeFile } from "node:fs/promises";
import * as path from "node:path";
import { getAgentDir, SettingsManager, type ExtensionContext } from "@earendil-works/pi-coding-agent";

import type { RunRecord } from "./run.ts";
import { buildChildTaskPrompt } from "../report.ts";
import {
	type WorkerBrief,
	type WorkerLaunchScope,
} from "../worker-brief.ts";
import {
	buildWorkerBriefFromDecision,
	capWorkerToolsForRole,
	cleanWorkerTools,
	resolveWorkerLaunchDecision,
	sanitizeCapabilities,
	sanitizeRole,
	workerDefaultModeSource,
	workerExecutionMode,
	workerRepoId,
	workerRoleOperationCeiling,
	type WorkerLaunchDecision,
} from "../worker-authorization.ts";
import {
	resolveRepoPolicyContext,
	sessionPolicyFile,
	type AuthorizationContext,
	type CapabilityRegistry,
	type ExecutionModeInfo,
} from "../../orchestrator/events.ts";

export function workerModeSelection(
	role: string | undefined,
	parentMode: ExecutionModeInfo | undefined,
): { mode: AuthorizationContext["mode"]; modeSource: AuthorizationContext["modeSource"] } {
	if (parentMode?.modeSource === "explicit") {
		return { mode: parentMode.mode, modeSource: "explicit" };
	}
	const mode = workerExecutionMode(role);
	return {
		mode,
		modeSource: workerDefaultModeSource(role, mode),
	};
}

const FALLBACK_CHILD_DEFAULT_TOOLS = ["read", "bash", "edit", "write"] as const;

interface WorkerToolResolutionContext {
	activeTools: readonly string[];
	cwd: string;
	trusted: boolean;
}

function childDefaultTools(cwd: string, trusted: boolean): string[] {
	const configured = SettingsManager.create(cwd, getAgentDir(), { projectTrusted: trusted }).getDefaultTools();
	return configured ? cleanWorkerTools(configured) : [...FALLBACK_CHILD_DEFAULT_TOOLS];
}

/**
 * Resolve the exact loadout shared by the brief and child argv. Plain lists
 * replace the selection; an omitted list retains the parent's active snapshot.
 * Modifiers alone are applied in order to the CHILD's configured defaults, as
 * Pi does, rather than to the parent's potentially different active tools.
 */
export function resolveWorkerTools(
	requested: readonly string[] | undefined,
	context: WorkerToolResolutionContext,
): string[] {
	const requestedTools = cleanWorkerTools(requested ?? context.activeTools);
	const modifiers = requestedTools.filter((tool) => tool.startsWith("+") || tool.startsWith("-"));
	if (modifiers.length > 0 && modifiers.length !== requestedTools.length) {
		throw new Error("Worker tool names cannot be mixed with +name or -name entries");
	}
	const base = modifiers.length > 0 ? childDefaultTools(context.cwd, context.trusted) : requestedTools;
	for (const tool of [...requestedTools, ...base]) {
		if (!/^[+-]?[A-Za-z0-9][A-Za-z0-9_.:-]*$/u.test(tool)) {
			throw new Error(`Invalid exact worker tool ID: ${tool}`);
		}
	}
	if (modifiers.length === 0) return [...new Set(requestedTools)];

	const resolved = [...base];
	for (const entry of requestedTools) {
		const name = entry.slice(1);
		const index = resolved.indexOf(name);
		if (entry.startsWith("+") && index === -1) resolved.push(name);
		else if (entry.startsWith("-") && index !== -1) resolved.splice(index, 1);
	}
	// Deduplicate only AFTER ordered evaluation; the same final list is used in
	// the brief and passed as a plain allowlist so transcript state cannot widen it.
	return [...new Set(resolved)];
}

export function runTaskId(run: RunRecord): string {
	return run.recovery?.taskId ?? run.stepId ?? run.id;
}

export function runOperationId(run: RunRecord): string {
	return run.recovery?.operationId ?? run.stepId ?? run.id;
}

export function workerLaunchScope(run: RunRecord, ctx: ExtensionContext): WorkerLaunchScope {
	return {
		parentSessionId: ctx.sessionManager.getSessionId(),
		workerId: run.id,
		runId: run.id,
		taskId: runTaskId(run),
		repoId: workerRepoId(run.cwd),
	};
}

export function workerPolicyRepoId(cwd: string): { id: string; filePath?: string } {
	try {
		const repo = resolveRepoPolicyContext(cwd);
		return { id: repo.id, filePath: repo.filePath };
	} catch {
		return { id: workerRepoId(cwd) };
	}
}

const WORKER_EXECUTION_MODES = new Set<AuthorizationContext["mode"]>([
	"auto",
	"plan",
	"implement",
	"review",
]);

function workerModeValue(value: unknown): AuthorizationContext["mode"] | undefined {
	return typeof value === "string" && WORKER_EXECUTION_MODES.has(value as AuthorizationContext["mode"])
		? (value as AuthorizationContext["mode"])
		: undefined;
}

/**
 * A persisted brief is trusted only for the exact run identity and role it was
 * recorded for. A stale or transplanted brief must never supply permissions or
 * override the recorded execution mode.
 */
function workerBriefMatchesRun(
	run: RunRecord,
	brief: WorkerBrief | undefined,
	expected: {
		role: string;
		parentSessionId?: string;
		mode?: AuthorizationContext["mode"];
	},
): brief is WorkerBrief {
	if (!brief || typeof brief !== "object") return false;
	const ceiling = brief.authorizationCeiling;
	if (!ceiling || typeof ceiling !== "object") return false;
	const repoId = workerRepoId(run.cwd);
	if (ceiling.workerId !== run.id || ceiling.runId !== run.id) return false;
	if (ceiling.taskId !== runTaskId(run)) return false;
	if (ceiling.repoId !== repoId || brief.repoScope?.repoId !== repoId) return false;
	if (expected.parentSessionId !== undefined && ceiling.parentSessionId !== expected.parentSessionId) {
		return false;
	}
	if (sanitizeRole(brief.roleId) !== expected.role || sanitizeRole(ceiling.roleId) !== expected.role) {
		return false;
	}
	const roleCeiling = workerRoleOperationCeiling(expected.role);
	if (brief.roleOperationCeiling !== roleCeiling || ceiling.roleOperationCeiling !== roleCeiling) {
		return false;
	}
	if (!Array.isArray(brief.grantedTools) || !Array.isArray(brief.capabilityCeiling)) return false;
	if (brief.mode !== ceiling.mode) return false;
	const briefMode = workerModeValue(brief.mode);
	if (!briefMode) return false;
	if (expected.mode !== undefined && briefMode !== expected.mode) return false;
	return true;
}

export function resolveRecordedWorkerProfile(
	run: RunRecord,
	parentSessionId?: string,
): {
	role: string;
	mode: AuthorizationContext["mode"];
	modeSource: AuthorizationContext["modeSource"];
	trustedBrief: WorkerBrief | undefined;
	policyVersion: number;
} {
	const role = sanitizeRole(run.role) ?? "coder";
	const runMode = workerModeValue(run.executionMode);
	const existingBrief = run.workerBrief;
	const trustedBrief =
		existingBrief &&
		workerBriefMatchesRun(run, existingBrief, {
			role,
			...(parentSessionId !== undefined ? { parentSessionId } : {}),
			...(runMode !== undefined ? { mode: runMode } : {}),
		})
			? existingBrief
			: undefined;
	const mode = runMode ?? trustedBrief?.mode ?? workerExecutionMode(role);
	const modeSource = run.executionModeSource ?? workerDefaultModeSource(role, mode);
	const policyVersion =
		trustedBrief &&
		Number.isSafeInteger(trustedBrief.authorizationCeiling.policyVersion) &&
		trustedBrief.authorizationCeiling.policyVersion >= 1
			? trustedBrief.authorizationCeiling.policyVersion
			: 1;
	return { role, mode, modeSource, trustedBrief, policyVersion };
}

/**
 * Resolve the recorded tool scope. The run's recorded selection is
 * authoritative; a consistent brief can only narrow it. Explicit empty stays
 * empty, while an omitted legacy list may still fall back to a trusted brief
 * or the active parent snapshot.
 */
export function resolveRecordedRunTools(
	run: RunRecord,
	trustedBrief: WorkerBrief | undefined,
	activeTools?: readonly string[],
): string[] {
	const context = { activeTools: activeTools ?? [], cwd: run.cwd, trusted: run.trusted };
	let tools: string[];
	if (run.tools !== undefined) {
		if (!Array.isArray(run.tools)) throw new Error("Recorded worker tools must be an array.");
		tools = resolveWorkerTools(run.tools, context);
		if (trustedBrief) {
			const allowed = new Set(cleanWorkerTools(trustedBrief.grantedTools));
			tools = tools.filter((tool) => allowed.has(tool));
		}
	} else if (trustedBrief) {
		tools = cleanWorkerTools(trustedBrief.grantedTools);
	} else if (run.workerBrief !== undefined) {
		// A brief exists but does not belong to this run/role; fail closed.
		tools = [];
	} else if (activeTools !== undefined) {
		tools = resolveWorkerTools(undefined, context);
	} else {
		tools = [];
	}
	return capWorkerToolsForRole(tools, run.role);
}

/**
 * Resolve the recorded capability ceiling. Omitted and explicit empty both
 * mean no requested ceiling; a consistent brief can only narrow recorded
 * capabilities, never introduce a stale capability that the run did not record.
 */
export function resolveRecordedRunCapabilities(
	run: RunRecord,
	trustedBrief: WorkerBrief | undefined,
): string[] {
	let capabilities: string[];
	if (run.capabilities !== undefined) {
		if (!Array.isArray(run.capabilities)) throw new Error("Recorded worker capabilities must be an array.");
		capabilities = [...new Set(sanitizeCapabilities(run.capabilities) ?? [])];
	} else {
		capabilities = [];
	}
	if (trustedBrief) {
		const allowed = new Set(cleanWorkerTools(trustedBrief.capabilityCeiling));
		capabilities = capabilities.filter((capability) => allowed.has(capability));
	}
	return capabilities;
}

function sameStringSet(left: readonly unknown[], right: readonly unknown[]): boolean {
	if (!Array.isArray(left) || !Array.isArray(right)) return false;
	const cleanLeft = left.filter((entry): entry is string => typeof entry === "string");
	const cleanRight = right.filter((entry): entry is string => typeof entry === "string");
	if (cleanLeft.length !== left.length || cleanRight.length !== right.length) return false;
	const sortedLeft = [...new Set(cleanLeft)].sort();
	const sortedRight = [...new Set(cleanRight)].sort();
	return sortedLeft.length === sortedRight.length && sortedLeft.every((entry, index) => entry === sortedRight[index]);
}

export function workerBriefMatchesDecision(brief: WorkerBrief | undefined, decision: WorkerLaunchDecision): boolean {
	if (!brief || typeof brief !== "object") return false;
	const ceiling = brief.authorizationCeiling;
	if (!ceiling || typeof ceiling !== "object") return false;
	if (brief.contractVersion !== 1) return false;
	if (
		ceiling.parentSessionId !== decision.parentSessionId ||
		ceiling.workerId !== decision.workerId ||
		ceiling.runId !== decision.runId ||
		ceiling.taskId !== decision.taskId ||
		ceiling.repoId !== decision.briefRepoId ||
		brief.repoScope?.repoId !== decision.briefRepoId
	) {
		return false;
	}
	if (
		brief.roleId !== decision.role ||
		ceiling.roleId !== decision.role ||
		brief.roleOperationCeiling !== decision.permissions.roleOperationCeiling ||
		ceiling.roleOperationCeiling !== decision.permissions.roleOperationCeiling
	) {
		return false;
	}
	if (brief.mode !== decision.mode || ceiling.mode !== decision.mode) return false;
	if (ceiling.policyVersion !== decision.policyVersion) return false;
	if (!sameStringSet(brief.grantedTools, decision.permissions.tools)) return false;
	if (!sameStringSet(brief.grantedCapabilities, decision.grant.capabilities)) return false;
	if (!sameStringSet(brief.capabilityCeiling, decision.permissions.capabilityCeiling)) return false;
	if (!sameStringSet(brief.grantedIntegrations, decision.permissions.integrations)) return false;
	return true;
}

export function consumeRunWorkerLaunchDecision(
	run: RunRecord,
	ctx: ExtensionContext,
	activeTools: readonly string[],
	capabilityRegistry: CapabilityRegistry | undefined,
	preparedDecisions: Map<string, WorkerLaunchDecision>,
): WorkerLaunchDecision {
	const prepared = preparedDecisions.get(run.id);
	preparedDecisions.delete(run.id);
	return prepared ?? resolveRunWorkerLaunchDecision(run, ctx, activeTools, capabilityRegistry);
}

/** Resolve one immutable launch authorization decision for a prepared run. */
export function resolveRunWorkerLaunchDecision(
	run: RunRecord,
	ctx: ExtensionContext,
	activeTools: readonly string[],
	capabilityRegistry?: CapabilityRegistry,
): WorkerLaunchDecision {
	const parentSessionId = ctx.sessionManager.getSessionId();
	const profile = resolveRecordedWorkerProfile(run, parentSessionId);
	const role = profile.role;
	const mode = profile.mode;
	const modeSource = profile.modeSource;
	const requestedTools = resolveRecordedRunTools(run, profile.trustedBrief, activeTools);
	const capabilityCeiling = resolveRecordedRunCapabilities(run, profile.trustedBrief);
	const repo = workerPolicyRepoId(run.cwd);
	let parentSessionPolicyFile: string | undefined;
	try {
		const parentSessionFile = ctx.sessionManager.getSessionFile?.();
		if (parentSessionFile) parentSessionPolicyFile = sessionPolicyFile(parentSessionFile);
	} catch {
		parentSessionPolicyFile = undefined;
	}
	const handoffMode = run.mode === "resume" ? "standalone" : (run.mode ?? "standalone");
	return resolveWorkerLaunchDecision({
		parentSessionId,
		workerId: run.id,
		runId: run.id,
		taskId: runTaskId(run),
		repoId: repo.id,
		briefRepoId: workerRepoId(run.cwd),
		...(repo.filePath ? { repoPolicyFile: repo.filePath } : {}),
		...(parentSessionPolicyFile ? { parentSessionPolicyFile } : {}),
		role,
		mode,
		modeSource,
		requestedTools,
		capabilityCeiling,
		policyVersion: profile.policyVersion,
		...(capabilityRegistry ? { capabilityRegistry } : {}),
		briefInputs: {
			task: run.task,
			artifactScope: ["."],
			eligibleSkills: run.eligibleSkills ?? [],
			inputs: {},
			completionCriteria: [
				"Complete the bounded task without exceeding the recorded repo, role, mode, grant, or skill scope.",
			],
			verificationCriteria: ["Run focused verification and report the actual commands and results."],
			handoff: {
				mode: handoffMode,
				...(run.inheritanceJustification
					? { justification: run.inheritanceJustification }
					: {}),
			},
		},
	});
}

/** Build the brief from one immutable launch decision, never from unverified claims. */
export function buildRunWorkerBrief(
	run: RunRecord,
	ctx: ExtensionContext,
	activeTools: readonly string[],
	capabilityRegistry: CapabilityRegistry | undefined,
	preparedDecisions: Map<string, WorkerLaunchDecision>,
): WorkerBrief {
	const decision = resolveRunWorkerLaunchDecision(run, ctx, activeTools, capabilityRegistry);
	preparedDecisions.set(run.id, decision);
	return buildWorkerBriefFromDecision(decision);
}

export async function writeRunWorkerBrief(
	run: RunRecord,
	ctx: ExtensionContext,
	activeTools: readonly string[],
	capabilityRegistry: CapabilityRegistry | undefined,
	preparedDecisions: Map<string, WorkerLaunchDecision>,
): Promise<void> {
	if (!run.workerBrief) {
		run.workerBrief = buildRunWorkerBrief(
			run,
			ctx,
			activeTools,
			capabilityRegistry,
			preparedDecisions,
		);
	}
	const initialPrompt = buildChildTaskPrompt(run.workerBrief);
	await writeFile(path.join(run.runDir, "brief.json"), `${JSON.stringify(run.workerBrief, null, 2)}\n`, {
		encoding: "utf8",
		mode: 0o600,
	});
	await writeFile(path.join(run.runDir, "task.md"), initialPrompt, { encoding: "utf8", mode: 0o600 });
}
