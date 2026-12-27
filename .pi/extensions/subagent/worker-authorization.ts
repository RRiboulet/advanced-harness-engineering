import { createHash, randomUUID } from "node:crypto";
import * as path from "node:path";

import {
	ALL_CAPABILITIES,
	READ_ONLY_WORKER_TOOLS,
	createCapabilityRegistry,
	isReadOnlyWorkerToolRole,
	type AuthorizationContext,
	type Capability,
	type CapabilityCatalogSnapshot,
	type CapabilityRegistry,
	normalizeWorkerLaunchRecord,
	type ExactId,
	type WorkerGrant,
	type WorkerLaunchRecord,
} from "../orchestrator/events.ts";
import {
	buildWorkerBrief,
	type InheritanceJustification,
	type RoleOperationCeiling,
	type WorkerBrief,
	type WorkerBriefInput,
	type WorkerHandoffMode,
} from "./worker-brief.ts";

export {
	WORKER_AUTHORIZATION_OPTIONS,
	WORKER_AUTHORIZATION_PREFIX,
	WORKER_AUTHORIZATION_REQUEST_CHANNEL,
	WORKER_GRANT_CONSUMED_CONTRACT_VERSION,
	WORKER_GRANT_CONSUMED_ENTRY_TYPE,
	WORKER_LAUNCH_ENV,
	authorizationContextMatchesLaunch,
	authorizedChoiceForDuration,
	bindRequestToLaunch,
	buildWorkerAuthorizationRequest,
	capabilityForShellOperation,
	createExactWorkerGrant,
	formatWorkerAuthorizationPrompt,
	getWorkerAuthorizationHandler,
	normalizeWorkerLaunchRecord,
	parseWorkerAuthorizationRequest,
	parseWorkerAuthorizationResponse,
	parseWorkerAuthorizationTitle,
	parseWorkerLaunchRecordEnv,
	registerWorkerAuthorizationHandler,
	requestWorkerAuthorization,
	serializeWorkerAuthorizationResponse,
	serializeWorkerLaunchRecord,
	validateExactWorkerGrant,
	validateWorkerAuthorizationRequest,
	type ParsedWorkerAuthorizationRequest,
	type ParsedWorkerAuthorizationResponse,
	type WorkerAuthorizationChannelInfo,
	type WorkerAuthorizationContextSnapshot,
	type WorkerAuthorizationDecision,
	type WorkerAuthorizationDuration,
	type WorkerAuthorizationHandler,
	type WorkerAuthorizationRequest,
	type WorkerAuthorizationResponse,
	type WorkerAuthorizationValidation,
	type WorkerLaunchRecord,
} from "../orchestrator/events.ts";

/** Normalize a role identifier to its canonical trimmed lowercase form. */
export function sanitizeRole(role: string | undefined): string | undefined {
	if (typeof role !== "string") return undefined;
	const trimmed = role.trim().toLowerCase();
	return trimmed.length > 0 ? trimmed : undefined;
}

function canonicalCapabilityList(
	capabilities: readonly string[] | undefined,
	allowed: ReadonlySet<string>,
): string[] | undefined {
	if (capabilities === undefined) return undefined;
	if (!Array.isArray(capabilities)) {
		throw new Error("Capabilities must be an array of capability IDs.");
	}
	const canonical: string[] = [];
	const seen = new Set<string>();
	for (const raw of capabilities) {
		if (typeof raw !== "string") throw new Error("Capability entries must be strings.");
		const trimmed = raw.trim();
		if (!trimmed) throw new Error("Capability entries must be non-empty strings.");
		const normalized = allowed.has(trimmed) ? trimmed : trimmed.toLowerCase();
		if (!allowed.has(normalized)) {
			throw new Error(
				`Unknown capability "${trimmed}". Allowed capabilities: ${[...allowed].sort().join(", ")}.`,
			);
		}
		if (!seen.has(normalized)) {
			seen.add(normalized);
			canonical.push(normalized);
		}
	}
	return canonical;
}

/** Canonicalize, validate and dedupe explicit capability input. Omission stays undefined. */
export function sanitizeCapabilities(capabilities: readonly string[] | undefined): Capability[] | undefined {
	return canonicalCapabilityList(capabilities, new Set(ALL_CAPABILITIES)) as Capability[] | undefined;
}

/** Read-only role ceilings bind the requested capability ceiling. */
function capWorkerCapabilitiesForRole(
	capabilities: readonly string[],
	roleOperationCeiling: RoleOperationCeiling,
	_registry: CapabilityRegistry,
): string[] {
	if (roleOperationCeiling === "read-only") return [];
	return [...capabilities];
}

/** Effective execution mode implied by a worker role when no explicit mode exists. */
export function workerExecutionMode(role: string | undefined): AuthorizationContext["mode"] {
	const normalized = sanitizeRole(role);
	return normalized === "reviewer" ||
		normalized === "security-reviewer" ||
		normalized === "explore" ||
		normalized === "research" ||
		normalized === "oracle"
		? "review"
		: "implement";
}

/** Provenance fallback when only role and effective mode are known. */
export function workerDefaultModeSource(
	role: string | undefined,
	mode: AuthorizationContext["mode"],
): AuthorizationContext["modeSource"] {
	if (mode !== "review" && mode !== "plan") return "none";
	return workerExecutionMode(role) === mode ? "inferred" : "explicit";
}

/** Role profile operation ceiling shared by launch artifacts and child enforcement. */
export function workerRoleOperationCeiling(role: string | undefined): RoleOperationCeiling {
	const normalized = sanitizeRole(role);
	return isReadOnlyWorkerToolRole(normalized)
		? "read-only"
		: normalized === "coder"
			? "sensitive"
			: "ordinary";
}

export function cleanWorkerTools(values: readonly string[]): string[] {
	return values.filter((value) => typeof value === "string").map((value) => value.trim()).filter(Boolean);
}

/** Read-only role profiles cap the concrete tool loadout before it becomes authority. */
export function capWorkerToolsForRole(tools: readonly string[], role: string | undefined): string[] {
	if (!isReadOnlyWorkerToolRole(role)) return [...tools];
	const allowed = new Set(READ_ONLY_WORKER_TOOLS);
	return tools.filter((tool) => allowed.has(tool.trim().toLowerCase()));
}

/** Legacy path-derived repository ID used by the brief's launch scope. */
export function workerRepoId(cwd: string): string {
	return `repo:${Buffer.from(path.resolve(cwd), "utf8").toString("hex")}`;
}



export interface WorkerPolicyFingerprintInput {
	repoId: ExactId;
	role: ExactId;
	mode: AuthorizationContext["mode"];
	tools: readonly ExactId[];
	integrations: readonly ExactId[];
	capabilityCeiling: readonly ExactId[];
	policyVersion?: number;
}

/** One deterministic fingerprint over the complete effective permission tuple. */
export function workerPolicyFingerprint(policy: WorkerPolicyFingerprintInput): ExactId {
	return `policy:${createHash("sha256")
		.update(
			JSON.stringify({
				repoId: policy.repoId,
				role: policy.role,
				mode: policy.mode,
				tools: [...policy.tools].sort(),
				integrations: [...policy.integrations].sort(),
				capabilityCeiling: [...policy.capabilityCeiling].sort(),
				policyVersion: policy.policyVersion ?? 0,
			}),
		)
		.digest("hex")}`;
}

export interface WorkerLaunchDecisionBriefInputs {
	task: string;
	artifactScope: readonly string[];
	eligibleSkills: readonly string[];
	inputs: Record<string, unknown>;
	completionCriteria: readonly string[];
	verificationCriteria: readonly string[];
	handoff: {
		mode: WorkerHandoffMode;
		justification?: InheritanceJustification;
	};
}

export interface WorkerLaunchDecisionInput {
	parentSessionId: ExactId;
	workerId: ExactId;
	runId: ExactId;
	taskId: ExactId;
	/** Canonical policy repository identity used by the launch record. */
	repoId: ExactId;
	/** Path-derived repository identity used by the brief launch scope. */
	briefRepoId: ExactId;
	repoPolicyFile?: string;
	parentSessionPolicyFile?: string;
	role?: string;
	mode?: AuthorizationContext["mode"];
	modeSource?: AuthorizationContext["modeSource"];
	/** Requested/resolved tool selection before the role ceiling is applied. */
	requestedTools: readonly string[];
	capabilityCeiling?: readonly string[];
	policyVersion?: number;
	/** Ignored persisted hint: integrations are always re-derived from current tools/capabilities. */
	existingGrantedIntegrations?: readonly string[];
	capabilityRegistry?: CapabilityRegistry;
	briefInputs: WorkerLaunchDecisionBriefInputs;
}

export interface WorkerLaunchDecisionPermissions {
	readonly roleOperationCeiling: RoleOperationCeiling;
	/** Requested capabilities remain a ceiling; an actual grant needs parent approval. */
	readonly grantedCapabilities: readonly ExactId[];
	readonly capabilityCeiling: readonly ExactId[];
	readonly tools: readonly ExactId[];
	readonly integrations: readonly ExactId[];
}

/** Immutable per-launch authorization decision shared by the launch record and brief. */
export interface WorkerLaunchDecision {
	readonly contractVersion: 1;
	readonly parentSessionId: ExactId;
	readonly workerId: ExactId;
	readonly runId: ExactId;
	readonly taskId: ExactId;
	readonly repoId: ExactId;
	readonly briefRepoId: ExactId;
	readonly repoPolicyFile?: string;
	readonly parentSessionPolicyFile?: string;
	readonly role: ExactId;
	readonly mode: AuthorizationContext["mode"];
	readonly modeSource: AuthorizationContext["modeSource"];
	readonly permissions: WorkerLaunchDecisionPermissions;
	readonly policyVersion: number;
	readonly policyFingerprint: ExactId;
	readonly livePolicyChannel: true;
	readonly grant: WorkerGrant;
	readonly catalog: CapabilityCatalogSnapshot;
	readonly briefInputs: WorkerLaunchDecisionBriefInputs;
}

function freezePlain<T>(value: T, seen = new Map<object, unknown>()): T {
	if (value === null || typeof value !== "object") return value;
	const object = value as object;
	if (seen.has(object)) return seen.get(object) as T;
	if (Array.isArray(value)) {
		const copy: unknown[] = [];
		seen.set(object, copy);
		for (const entry of value) copy.push(freezePlain(entry, seen));
		return Object.freeze(copy) as T;
	}
	if (value instanceof Date) {
		const copy = new Date(value.getTime());
		seen.set(object, copy);
		return Object.freeze(copy) as T;
	}
	const copy: Record<string, unknown> = {};
	seen.set(object, copy);
	for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
		copy[key] = freezePlain(entry, seen);
	}
	return Object.freeze(copy) as T;
}

function sameId(left: { id: string }, right: { id: string }): number {
	return left.id.localeCompare(right.id);
}

function buildDecisionCatalog(
	registry: CapabilityRegistry,
	briefRepoId: ExactId,
): CapabilityCatalogSnapshot {
	const snapshot = registry.snapshot();
	const reposById = new Map(snapshot.repos.map((descriptor) => [descriptor.id, descriptor]));
	let version = snapshot.catalogVersion;
	if (!reposById.has(briefRepoId)) {
		reposById.set(briefRepoId, {
			id: briefRepoId,
			activation: "Select this exact repository in /permissions.",
		});
		version += 1;
	}
	return freezePlain({
		catalogVersion: version,
		capabilities: [...snapshot.capabilities].sort(sameId),
		tools: [...snapshot.tools].sort(sameId),
		integrations: [...snapshot.integrations].sort(sameId),
		repos: [...reposById.values()].sort(sameId),
		classifications: [...snapshot.classifications].sort(
			(left, right) =>
				left.operation.localeCompare(right.operation) ||
				left.source.localeCompare(right.source) ||
				left.equivalenceKey.localeCompare(right.equivalenceKey),
		),
	});
}

/**
 * Resolve every launch permission exactly once. The returned decision is frozen
 * and is the only source for both buildWorkerLaunchRecordFromDecision and
 * buildWorkerBriefFromDecision. Task text, worker input, and transcripts are
 * never consulted for authority.
 */
export function resolveWorkerLaunchDecision(input: WorkerLaunchDecisionInput): WorkerLaunchDecision {
	const role = sanitizeRole(input.role) ?? "coder";
	const roleOperationCeiling = workerRoleOperationCeiling(role);
	const mode = input.mode ?? workerExecutionMode(role);
	const modeSource =
		input.modeSource ??
		(input.mode !== undefined
			? "explicit"
			: mode === "review" || mode === "plan"
				? "inferred"
				: "none");
	if (modeSource !== "explicit" && modeSource !== "inferred" && modeSource !== "none") {
		throw new Error("Worker launch modeSource is invalid");
	}
	const registry = input.capabilityRegistry ?? createCapabilityRegistry();
	const registrySnapshot = registry.snapshot();
	const registeredCapabilities = new Set(
		registrySnapshot.capabilities.map((descriptor) => descriptor.id),
	);
	const allowedCapabilities = new Set(
		ALL_CAPABILITIES.filter((capability) => registeredCapabilities.has(capability)),
	);
	const requestedCapabilities = canonicalCapabilityList(input.capabilityCeiling, allowedCapabilities) ?? [];
	const capabilityCeiling = capWorkerCapabilitiesForRole(
		requestedCapabilities,
		roleOperationCeiling,
		registry,
	);
	const tools = [
		...new Set(capWorkerToolsForRole(cleanWorkerTools(input.requestedTools), role)),
	].filter((tool) => {
		const descriptor = registry.getTool(tool);
		return descriptor !== undefined && registry.getIntegration(descriptor.integrationId) !== undefined;
	});
	const integrationSet = new Set<string>();
	for (const tool of tools) {
		const descriptor = registry.getTool(tool);
		if (descriptor) integrationSet.add(descriptor.integrationId);
	}
	for (const capability of capabilityCeiling) {
		const descriptor = registry.getCapability(capability);
		if (!descriptor) continue;
		for (const integrationId of descriptor.integrations) {
			if (registry.getIntegration(integrationId)) integrationSet.add(integrationId);
		}
	}
	const integrations = [...integrationSet].sort();
	const policyVersion = input.policyVersion ?? 1;
	const policyFingerprint = workerPolicyFingerprint({
		repoId: input.repoId,
		role,
		mode,
		tools,
		integrations,
		capabilityCeiling,
		policyVersion,
	});
	const grantedCapabilities: readonly ExactId[] = Object.freeze([]);
	const catalog = buildDecisionCatalog(registry, input.briefRepoId);
	const grant: WorkerGrant = {
		grantId: `grant:${randomUUID()}`,
		parentSessionId: input.parentSessionId,
		workerId: input.workerId,
		runId: input.runId,
		taskId: input.taskId,
		repoId: input.briefRepoId,
		capabilities: [...grantedCapabilities],
		tools: [...tools],
		integrations: [...integrations],
		policyVersion,
		duration: "session",
	};
	const justification = input.briefInputs.handoff.justification;
	const briefInputs: WorkerLaunchDecisionBriefInputs = {
		task: input.briefInputs.task,
		artifactScope: [...input.briefInputs.artifactScope],
		eligibleSkills: [...input.briefInputs.eligibleSkills],
		inputs: { ...input.briefInputs.inputs },
		completionCriteria: [...input.briefInputs.completionCriteria],
		verificationCriteria: [...input.briefInputs.verificationCriteria],
		handoff: {
			mode: input.briefInputs.handoff.mode,
			...(justification ? { justification: { ...justification } } : {}),
		},
	};
	const decision: WorkerLaunchDecision = {
		contractVersion: 1,
		parentSessionId: input.parentSessionId,
		workerId: input.workerId,
		runId: input.runId,
		taskId: input.taskId,
		repoId: input.repoId,
		briefRepoId: input.briefRepoId,
		...(input.repoPolicyFile ? { repoPolicyFile: input.repoPolicyFile } : {}),
		...(input.parentSessionPolicyFile ? { parentSessionPolicyFile: input.parentSessionPolicyFile } : {}),
		role,
		mode,
		modeSource,
		permissions: {
			roleOperationCeiling,
			grantedCapabilities,
			capabilityCeiling,
			tools,
			integrations,
		},
		policyVersion,
		policyFingerprint,
		livePolicyChannel: true,
		grant,
		catalog,
		briefInputs,
	};
	return freezePlain(decision);
}

/** Build the launch record only from the resolved per-launch decision. */
export function buildWorkerLaunchRecordFromDecision(decision: WorkerLaunchDecision): WorkerLaunchRecord {
	return normalizeWorkerLaunchRecord({
		parentSessionId: decision.parentSessionId,
		workerId: decision.workerId,
		runId: decision.runId,
		taskId: decision.taskId,
		repoId: decision.repoId,
		...(decision.repoPolicyFile ? { repoPolicyFile: decision.repoPolicyFile } : {}),
		...(decision.parentSessionPolicyFile
			? { parentSessionPolicyFile: decision.parentSessionPolicyFile }
			: {}),
		role: decision.role,
		mode: decision.mode,
		modeSource: decision.modeSource,
		tools: [...decision.permissions.tools].sort(),
		integrations: [...decision.permissions.integrations].sort(),
		capabilityCeiling: [...decision.permissions.capabilityCeiling].sort(),
		policyVersion: decision.policyVersion,
		policyFingerprint: decision.policyFingerprint,
		livePolicyChannel: decision.livePolicyChannel,
	});
}

/** Build the worker brief only from the resolved per-launch decision. */
export function buildWorkerBriefFromDecision(decision: WorkerLaunchDecision): WorkerBrief {
	const briefInput: WorkerBriefInput = {
		task: decision.briefInputs.task,
		launch: {
			parentSessionId: decision.parentSessionId,
			workerId: decision.workerId,
			runId: decision.runId,
			taskId: decision.taskId,
			repoId: decision.briefRepoId,
		},
		artifactScope: decision.briefInputs.artifactScope,
		roleId: decision.role,
		roleOperationCeiling: decision.permissions.roleOperationCeiling,
		mode: decision.mode,
		catalog: decision.catalog,
		grant: decision.grant,
		capabilityCeiling: decision.permissions.capabilityCeiling,
		eligibleSkills: decision.briefInputs.eligibleSkills,
		inputs: decision.briefInputs.inputs,
		completionCriteria: decision.briefInputs.completionCriteria,
		verificationCriteria: decision.briefInputs.verificationCriteria,
		handoff: decision.briefInputs.handoff,
	};
	return buildWorkerBrief(briefInput);
}
