/**
 * UCE-05 protected parent/RPC live worker policy channel.
 *
 * The worker asks its connected parent for the current versioned policy state
 * over the existing extension UI/RPC bridge using a reserved title prefix. The
 * parent validates the trusted launch identity and returns deny-only
 * restrictions plus versioned state; the worker validates monotonic version
 * and exact launch binding before applying anything. A missing, malformed, or
 * stale response pauses capability execution with a structured update remedy.
 */

import { createHash } from "node:crypto";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import { redactSecrets } from "./advisor.ts";
import {
	AUTHORIZATION_CONTRACT_VERSION,
	type AuthorizationContext,
	type PermissionRule,
	type StructuredRejection,
} from "./authorization.ts";
import { isCanonicalExactId, type ExactId } from "./capability-registry.ts";
import type { WorkerLaunchRecord } from "./worker-authorization.ts";

export const WORKER_POLICY_SYNC_CONTRACT_VERSION = 1 as const;
export const WORKER_POLICY_SYNC_PREFIX = "UCE_WORKER_POLICY_SYNC_V1\n";
export const WORKER_POLICY_SYNC_OPTIONS = ["Apply policy update"] as const;
export const WORKER_POLICY_SYNC_UPDATE_REMEDY =
	"Reconnect the worker to its trusted parent policy channel and apply a valid policy update before retrying capability execution.";
export const WORKER_POLICY_SYNC_STALE_REMEDY =
	"Apply the current trusted parent policy version; the stale policy update was rejected. Reconnect the worker and retry the operation.";
export const WORKER_POLICY_SYNC_INVALID_REMEDY =
	"Resynchronize the worker with a valid exact typed policy update from its trusted parent before retrying capability execution.";

export interface WorkerPolicySyncRequest {
	contractVersion: typeof WORKER_POLICY_SYNC_CONTRACT_VERSION;
	parentSessionId: ExactId;
	workerId: ExactId;
	runId: ExactId;
	taskId: ExactId;
	repoId: ExactId;
	appliedPolicyVersion: number;
	appliedPolicyFingerprint?: ExactId;
	catalogVersion?: number;
}

export interface WorkerPolicySkillState {
	version: number;
	currentSkillId?: ExactId;
	workflowId?: ExactId;
	state?: "active" | "completed" | "abandoned";
}

export interface WorkerPolicyUpdate {
	contractVersion: typeof WORKER_POLICY_SYNC_CONTRACT_VERSION;
	parentSessionId: ExactId;
	workerId: ExactId;
	runId: ExactId;
	taskId: ExactId;
	repoId: ExactId;
	policyVersion: number;
	policyFingerprint: ExactId;
	/** Deny-only restrictions applicable to this exact worker/repo scope. */
	restrictions: readonly PermissionRule[];
	mode?: AuthorizationContext["mode"];
	modeSource?: AuthorizationContext["modeSource"];
	role?: ExactId;
	skillState?: WorkerPolicySkillState;
	catalogVersion?: number;
	catalogRestrictions?: readonly ExactId[];
}

export interface WorkerPolicySyncInfo {
	request: WorkerPolicySyncRequest;
	launch: WorkerLaunchRecord;
}

export type WorkerPolicyDecision =
	| { ok: true; update: WorkerPolicyUpdate }
	| { ok: false; rejection: StructuredRejection };

export type WorkerPolicySyncDecision = WorkerPolicyDecision;
export type WorkerPolicySyncResponse = WorkerPolicyDecision;
export type WorkerPolicySyncHandler = (
	info: WorkerPolicySyncInfo,
	ctx?: Pick<ExtensionContext, "hasUI" | "ui">,
) => Promise<WorkerPolicyDecision> | WorkerPolicyDecision;

export type ParsedWorkerPolicySyncRequest =
	| { ok: true; request: WorkerPolicySyncRequest }
	| { ok: false; reason: string };

export type ParsedWorkerPolicySyncResponse =
	| { ok: true; response: WorkerPolicySyncResponse }
	| { ok: false; reason: string };

export type WorkerPolicyUpdateValidation =
	| { ok: true; update: WorkerPolicyUpdate }
	| { ok: false; rejection: StructuredRejection };

function digest(value: string): string {
	return createHash("sha256").update(value).digest("hex");
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function canonical(value: unknown): value is ExactId {
	return isCanonicalExactId(value);
}

function nonNegativeInteger(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function validMode(value: unknown): value is AuthorizationContext["mode"] {
	return value === "auto" || value === "plan" || value === "implement" || value === "review";
}

function validModeSource(value: unknown): value is AuthorizationContext["modeSource"] {
	return value === "explicit" || value === "inferred" || value === "none";
}

const READ_ONLY_REVIEW_ROLES = new Set([
	"reviewer",
	"security-reviewer",
	"explore",
	"research",
	"oracle",
]);

/** Mode provenance implied by a worker role when no explicit source is supplied. */
export function defaultWorkerPolicyModeSource(
	role: string | undefined,
	mode: AuthorizationContext["mode"],
): AuthorizationContext["modeSource"] {
	if (mode !== "review" && mode !== "plan") return "none";
	return mode === "review" && READ_ONLY_REVIEW_ROLES.has((role ?? "").trim().toLowerCase())
		? "inferred"
		: "explicit";
}

/**
 * Normalize mode provenance once when a policy update is applied so the policy
 * session and the child's trusted launch record cannot disagree about whether
 * an explicit ceiling is in force.
 */
export function normalizeWorkerPolicyModeUpdate(
	update: WorkerPolicyUpdate,
	previous: {
		mode: AuthorizationContext["mode"];
		modeSource?: AuthorizationContext["modeSource"];
		role?: string;
	},
): WorkerPolicyUpdate {
	const previousModeSource =
		previous.modeSource ?? defaultWorkerPolicyModeSource(previous.role, previous.mode);
	const mode = update.mode ?? previous.mode;
	const modeSource =
		update.modeSource ??
		(mode === previous.mode
			? previousModeSource
			: defaultWorkerPolicyModeSource(update.role ?? previous.role, mode));
	return { ...update, mode, modeSource };
}

export function workerPolicyRejection(
	code: ExactId,
	remedy: string,
	options: {
		source?: StructuredRejection["source"];
		decidedBy?: StructuredRejection["decidedBy"];
		equivalenceKey?: ExactId;
		retryable?: boolean;
	} = {},
): StructuredRejection {
	const safeCode = isCanonicalExactId(code) ? code : `worker-policy:${digest(String(code))}`;
	return {
		contractVersion: AUTHORIZATION_CONTRACT_VERSION,
		code: safeCode,
		source: options.source ?? "worker",
		decidedBy: options.decidedBy ?? "default",
		retryable: options.retryable === true,
		remedy: redactSecrets(remedy).slice(0, 1024),
		equivalenceKey:
			options.equivalenceKey && isCanonicalExactId(options.equivalenceKey)
				? options.equivalenceKey
				: `worker-policy:${safeCode}:v1`,
	};
}

function exactIdentity(
	value: Record<string, unknown>,
): { parentSessionId: ExactId; workerId: ExactId; runId: ExactId; taskId: ExactId; repoId: ExactId } | undefined {
	const fields = ["parentSessionId", "workerId", "runId", "taskId", "repoId"] as const;
	const output: Partial<Record<(typeof fields)[number], ExactId>> = {};
	for (const field of fields) {
		if (!canonical(value[field])) return undefined;
		output[field] = value[field] as ExactId;
	}
	return output as {
		parentSessionId: ExactId;
		workerId: ExactId;
		runId: ExactId;
		taskId: ExactId;
		repoId: ExactId;
	};
}

export function buildWorkerPolicySyncRequest(
	launch: WorkerLaunchRecord,
	state: { policyVersion: number; policyFingerprint?: ExactId; catalogVersion?: number },
): WorkerPolicySyncRequest {
	return {
		contractVersion: WORKER_POLICY_SYNC_CONTRACT_VERSION,
		parentSessionId: launch.parentSessionId,
		workerId: launch.workerId,
		runId: launch.runId,
		taskId: launch.taskId,
		repoId: launch.repoId,
		appliedPolicyVersion: state.policyVersion,
		...(state.policyFingerprint ? { appliedPolicyFingerprint: state.policyFingerprint } : {}),
		...(state.catalogVersion !== undefined ? { catalogVersion: state.catalogVersion } : {}),
	};
}

export function serializeWorkerPolicySyncRequest(request: WorkerPolicySyncRequest): string {
	return JSON.stringify(request, null, 0);
}

export function parseWorkerPolicySyncRequest(rawPayload: unknown): ParsedWorkerPolicySyncRequest {
	let payload: unknown = rawPayload;
	if (typeof rawPayload === "string") {
		try {
			payload = JSON.parse(rawPayload);
		} catch {
			return { ok: false, reason: "Worker policy sync request is not valid JSON." };
		}
	}
	if (!isRecord(payload)) return { ok: false, reason: "Worker policy sync request must be an object." };
	if (payload.contractVersion !== WORKER_POLICY_SYNC_CONTRACT_VERSION) {
		return { ok: false, reason: "Worker policy sync request has an unsupported contract version." };
	}
	const identity = exactIdentity(payload);
	if (!identity) return { ok: false, reason: "Worker policy sync request is missing exact launch identity." };
	if (!nonNegativeInteger(payload.appliedPolicyVersion)) {
		return { ok: false, reason: "Worker policy sync appliedPolicyVersion must be a non-negative integer." };
	}
	if (payload.appliedPolicyFingerprint !== undefined && !canonical(payload.appliedPolicyFingerprint)) {
		return { ok: false, reason: "Worker policy sync appliedPolicyFingerprint must be a canonical exact ID." };
	}
	if (payload.catalogVersion !== undefined && !nonNegativeInteger(payload.catalogVersion)) {
		return { ok: false, reason: "Worker policy sync catalogVersion must be a non-negative integer." };
	}
	return {
		ok: true,
		request: {
			contractVersion: WORKER_POLICY_SYNC_CONTRACT_VERSION,
			...identity,
			appliedPolicyVersion: payload.appliedPolicyVersion,
			...(payload.appliedPolicyFingerprint !== undefined
				? { appliedPolicyFingerprint: payload.appliedPolicyFingerprint as ExactId }
				: {}),
			...(payload.catalogVersion !== undefined ? { catalogVersion: payload.catalogVersion } : {}),
		},
	};
}

export function parseWorkerPolicySyncTitle(title: string): ParsedWorkerPolicySyncRequest {
	if (!title.startsWith(WORKER_POLICY_SYNC_PREFIX)) {
		return { ok: false, reason: "Worker policy sync title is missing the reserved prefix." };
	}
	return parseWorkerPolicySyncRequest(title.slice(WORKER_POLICY_SYNC_PREFIX.length));
}

export function validateWorkerPolicySyncRequest(
	input: WorkerPolicySyncRequest,
	launch: WorkerLaunchRecord,
): { ok: true; request: WorkerPolicySyncRequest } | { ok: false; reason: string } {
	if (!isRecord(input) || input.contractVersion !== WORKER_POLICY_SYNC_CONTRACT_VERSION) {
		return { ok: false, reason: "Worker policy sync request contract version is invalid." };
	}
	if (input.parentSessionId !== launch.parentSessionId) return { ok: false, reason: "parent session identity mismatch" };
	if (input.workerId !== launch.workerId) return { ok: false, reason: "worker identity mismatch" };
	if (input.runId !== launch.runId) return { ok: false, reason: "run identity mismatch" };
	if (input.taskId !== launch.taskId) return { ok: false, reason: "task identity mismatch" };
	if (input.repoId !== launch.repoId) return { ok: false, reason: "repository identity mismatch" };
	if (!nonNegativeInteger(input.appliedPolicyVersion)) {
		return { ok: false, reason: "applied policy version is invalid" };
	}
	if (input.appliedPolicyFingerprint !== undefined && !canonical(input.appliedPolicyFingerprint)) {
		return { ok: false, reason: "applied policy fingerprint is invalid" };
	}
	if (input.catalogVersion !== undefined && !nonNegativeInteger(input.catalogVersion)) {
		return { ok: false, reason: "catalog version is invalid" };
	}
	return { ok: true, request: input };
}

function validRestriction(name: string, value: unknown): value is PermissionRule {
	if (!isRecord(value)) return false;
	if (!canonical(value.id) || !canonical(value.repoId)) return false;
	if (value.effect !== "deny") return false;
	if (value.scope !== "session" && value.scope !== "repo" && value.scope !== "global") return false;
	if (value.duration !== "session" && value.duration !== "persistent") return false;
	if (value.createdBy !== "user") return false;
	const optionalIds = [
		"capabilityId",
		"toolId",
		"integrationId",
		"operation",
		"workerId",
		"sessionId",
		"parentSessionId",
		"runId",
		"taskId",
		"policyVersion",
		"grantScopeKey",
		"invocationScopeKey",
	] as const;
	for (const field of optionalIds) {
		if (value[field] === undefined) continue;
		if (field === "policyVersion") {
			if (!nonNegativeInteger(value[field])) return false;
		} else if (!canonical(value[field])) {
			return false;
		}
	}
	if (
		value.capabilityIds !== undefined &&
		(!Array.isArray(value.capabilityIds) || !value.capabilityIds.every(canonical))
	) {
		return false;
	}
	if (value.actor !== undefined && value.actor !== "parent" && value.actor !== "worker") return false;
	return true;
}

function normalizeRestriction(rule: PermissionRule): PermissionRule {
	return {
		id: rule.id,
		scope: rule.scope,
		effect: "deny",
		duration: rule.duration,
		repoId: rule.repoId,
		createdBy: "user",
		...(rule.capabilityId ? { capabilityId: rule.capabilityId } : {}),
		...(rule.toolId ? { toolId: rule.toolId } : {}),
		...(rule.integrationId ? { integrationId: rule.integrationId } : {}),
		...(rule.operation ? { operation: rule.operation } : {}),
		...(rule.workerId ? { workerId: rule.workerId } : {}),
		...(rule.actor ? { actor: rule.actor } : {}),
		...(rule.sessionId ? { sessionId: rule.sessionId } : {}),
		...(rule.parentSessionId ? { parentSessionId: rule.parentSessionId } : {}),
		...(rule.runId ? { runId: rule.runId } : {}),
		...(rule.taskId ? { taskId: rule.taskId } : {}),
		...(rule.policyVersion !== undefined ? { policyVersion: rule.policyVersion } : {}),
		...(rule.grantScopeKey ? { grantScopeKey: rule.grantScopeKey } : {}),
		...(rule.invocationScopeKey ? { invocationScopeKey: rule.invocationScopeKey } : {}),
		...(rule.capabilityIds ? { capabilityIds: [...rule.capabilityIds] } : {}),
	};
}

export function validateWorkerPolicyUpdate(
	value: unknown,
	launch: WorkerLaunchRecord,
	previous?: { policyVersion: number; policyFingerprint?: ExactId },
): WorkerPolicyUpdateValidation {
	if (!isRecord(value)) {
		return {
			ok: false,
			rejection: workerPolicyRejection("worker-policy-invalid", WORKER_POLICY_SYNC_INVALID_REMEDY),
		};
	}
	if (value.contractVersion !== WORKER_POLICY_SYNC_CONTRACT_VERSION) {
		return {
			ok: false,
			rejection: workerPolicyRejection("worker-policy-invalid", WORKER_POLICY_SYNC_INVALID_REMEDY),
		};
	}
	const identity = exactIdentity(value);
	if (!identity) {
		return {
			ok: false,
			rejection: workerPolicyRejection("worker-policy-invalid", WORKER_POLICY_SYNC_INVALID_REMEDY),
		};
	}
	if (
		identity.parentSessionId !== launch.parentSessionId ||
		identity.workerId !== launch.workerId ||
		identity.runId !== launch.runId ||
		identity.taskId !== launch.taskId ||
		identity.repoId !== launch.repoId
	) {
		return {
			ok: false,
			rejection: workerPolicyRejection(
				"worker-policy-stale",
				"The policy update identity does not match this worker's trusted launch record. Reconnect the worker to its trusted parent policy channel.",
			),
		};
	}
	if (!nonNegativeInteger(value.policyVersion) || value.policyVersion < launch.policyVersion) {
		return {
			ok: false,
			rejection: workerPolicyRejection("worker-policy-stale", WORKER_POLICY_SYNC_STALE_REMEDY),
		};
	}
	if (!canonical(value.policyFingerprint)) {
		return {
			ok: false,
			rejection: workerPolicyRejection("worker-policy-invalid", WORKER_POLICY_SYNC_INVALID_REMEDY),
		};
	}
	if (previous) {
		if (value.policyVersion < previous.policyVersion) {
			return {
				ok: false,
				rejection: workerPolicyRejection("worker-policy-stale", WORKER_POLICY_SYNC_STALE_REMEDY),
			};
		}
		if (
			value.policyVersion === previous.policyVersion &&
			previous.policyFingerprint !== undefined &&
			value.policyFingerprint !== previous.policyFingerprint
		) {
			return {
				ok: false,
				rejection: workerPolicyRejection("worker-policy-stale", WORKER_POLICY_SYNC_STALE_REMEDY),
			};
		}
	}
	if (!Array.isArray(value.restrictions)) {
		return {
			ok: false,
			rejection: workerPolicyRejection("worker-policy-invalid", WORKER_POLICY_SYNC_INVALID_REMEDY),
		};
	}
	const restrictions: PermissionRule[] = [];
	for (const candidate of value.restrictions) {
		if (!validRestriction("restriction", candidate) || candidate.repoId !== launch.repoId) {
			return {
				ok: false,
				rejection: workerPolicyRejection("worker-policy-invalid", WORKER_POLICY_SYNC_INVALID_REMEDY),
			};
		}
		restrictions.push(normalizeRestriction(candidate));
	}
	if (value.mode !== undefined && !validMode(value.mode)) {
		return {
			ok: false,
			rejection: workerPolicyRejection("worker-policy-invalid", WORKER_POLICY_SYNC_INVALID_REMEDY),
		};
	}
	if (value.modeSource !== undefined && !validModeSource(value.modeSource)) {
		return {
			ok: false,
			rejection: workerPolicyRejection("worker-policy-invalid", WORKER_POLICY_SYNC_INVALID_REMEDY),
		};
	}
	if (value.role !== undefined && !canonical(value.role)) {
		return {
			ok: false,
			rejection: workerPolicyRejection("worker-policy-invalid", WORKER_POLICY_SYNC_INVALID_REMEDY),
		};
	}
	if (value.catalogVersion !== undefined && !nonNegativeInteger(value.catalogVersion)) {
		return {
			ok: false,
			rejection: workerPolicyRejection("worker-policy-invalid", WORKER_POLICY_SYNC_INVALID_REMEDY),
		};
	}
	if (
		value.catalogRestrictions !== undefined &&
		(!Array.isArray(value.catalogRestrictions) || !value.catalogRestrictions.every(canonical))
	) {
		return {
			ok: false,
			rejection: workerPolicyRejection("worker-policy-invalid", WORKER_POLICY_SYNC_INVALID_REMEDY),
		};
	}
	let skillState: WorkerPolicySkillState | undefined;
	if (value.skillState !== undefined) {
		if (!isRecord(value.skillState) || !nonNegativeInteger(value.skillState.version)) {
			return {
				ok: false,
				rejection: workerPolicyRejection("worker-policy-invalid", WORKER_POLICY_SYNC_INVALID_REMEDY),
			};
		}
		const state = value.skillState;
		if (state.currentSkillId !== undefined && !canonical(state.currentSkillId)) {
			return {
				ok: false,
				rejection: workerPolicyRejection("worker-policy-invalid", WORKER_POLICY_SYNC_INVALID_REMEDY),
			};
		}
		if (state.workflowId !== undefined && !canonical(state.workflowId)) {
			return {
				ok: false,
				rejection: workerPolicyRejection("worker-policy-invalid", WORKER_POLICY_SYNC_INVALID_REMEDY),
			};
		}
		if (
			state.state !== undefined &&
			state.state !== "active" &&
			state.state !== "completed" &&
			state.state !== "abandoned"
		) {
			return {
				ok: false,
				rejection: workerPolicyRejection("worker-policy-invalid", WORKER_POLICY_SYNC_INVALID_REMEDY),
			};
		}
		skillState = {
			version: state.version,
			...(state.currentSkillId !== undefined ? { currentSkillId: state.currentSkillId as ExactId } : {}),
			...(state.workflowId !== undefined ? { workflowId: state.workflowId as ExactId } : {}),
			...(state.state !== undefined
				? { state: state.state as WorkerPolicySkillState["state"] }
				: {}),
		};
	}
	return {
		ok: true,
		update: {
			contractVersion: WORKER_POLICY_SYNC_CONTRACT_VERSION,
			...identity,
			policyVersion: value.policyVersion,
			policyFingerprint: value.policyFingerprint as ExactId,
			restrictions,
			...(value.mode !== undefined ? { mode: value.mode as AuthorizationContext["mode"] } : {}),
			...(value.modeSource !== undefined
				? { modeSource: value.modeSource as AuthorizationContext["modeSource"] }
				: {}),
			...(value.role !== undefined ? { role: value.role as ExactId } : {}),
			...(skillState ? { skillState } : {}),
			...(value.catalogVersion !== undefined ? { catalogVersion: value.catalogVersion } : {}),
			...(value.catalogRestrictions !== undefined
				? { catalogRestrictions: [...(value.catalogRestrictions as ExactId[])] }
				: {}),
		},
	};
}

export function serializeWorkerPolicySyncResponse(response: WorkerPolicySyncResponse): string {
	return JSON.stringify(response);
}

export function parseWorkerPolicySyncResponse(raw: unknown): ParsedWorkerPolicySyncResponse {
	if (typeof raw !== "string") return { ok: false, reason: "Worker policy sync response is missing." };
	let payload: unknown;
	try {
		payload = JSON.parse(raw);
	} catch {
		return { ok: false, reason: "Worker policy sync response is not valid JSON." };
	}
	if (!isRecord(payload) || typeof payload.ok !== "boolean") {
		return { ok: false, reason: "Worker policy sync response must include boolean ok." };
	}
	if (payload.ok === true) {
		if (!isRecord(payload.update)) {
			return { ok: false, reason: "Worker policy sync response is missing its update." };
		}
		return {
			ok: true,
			response: { ok: true, update: payload.update as unknown as WorkerPolicyUpdate },
		};
	}
	if (!isRecord(payload.rejection)) {
		return { ok: false, reason: "Worker policy sync denial is missing a structured rejection." };
	}
	return {
		ok: true,
		response: {
			ok: false,
			rejection: {
				contractVersion: AUTHORIZATION_CONTRACT_VERSION,
				code:
					canonical(payload.rejection.code)
						? (payload.rejection.code as ExactId)
						: `worker-policy:${digest(String(payload.rejection.code))}`,
				source:
					payload.rejection.source === "permission" ||
					payload.rejection.source === "role" ||
					payload.rejection.source === "mode" ||
					payload.rejection.source === "workflow" ||
					payload.rejection.source === "integration" ||
					payload.rejection.source === "host" ||
					payload.rejection.source === "worker"
						? payload.rejection.source
						: "worker",
				decidedBy:
					payload.rejection.decidedBy === "session" ||
					payload.rejection.decidedBy === "repo" ||
					payload.rejection.decidedBy === "global" ||
					payload.rejection.decidedBy === "default" ||
					payload.rejection.decidedBy === "integration"
						? payload.rejection.decidedBy
						: "default",
				retryable: payload.rejection.retryable === true,
				remedy:
					typeof payload.rejection.remedy === "string" && payload.rejection.remedy.trim()
						? redactSecrets(payload.rejection.remedy).slice(0, 1024)
						: WORKER_POLICY_SYNC_UPDATE_REMEDY,
				equivalenceKey:
					canonical(payload.rejection.equivalenceKey)
						? (payload.rejection.equivalenceKey as ExactId)
						: `worker-policy:${String(payload.rejection.code ?? "denied")}:v1`,
			},
		},
	};
}

export function buildStaleWorkerPolicyRejection(): StructuredRejection {
	return workerPolicyRejection("worker-policy-stale", WORKER_POLICY_SYNC_STALE_REMEDY);
}

export function buildInvalidWorkerPolicyRejection(): StructuredRejection {
	return workerPolicyRejection("worker-policy-invalid", WORKER_POLICY_SYNC_INVALID_REMEDY);
}

export function buildUnavailableWorkerPolicyRejection(): StructuredRejection {
	return workerPolicyRejection("worker-policy-unavailable", WORKER_POLICY_SYNC_UPDATE_REMEDY);
}

export const WORKER_POLICY_SYNC_REQUEST_CHANNEL = "orchestrator:worker-policy-sync:request";

interface WorkerPolicySyncEnvelope {
	info: WorkerPolicySyncInfo;
	ctx?: Pick<ExtensionContext, "hasUI" | "ui">;
	accepted: boolean;
	reply: (decision: WorkerPolicyDecision) => void;
}

let activeWorkerPolicySyncHandler: WorkerPolicySyncHandler | undefined;

export function registerWorkerPolicySyncHandler(
	handler: WorkerPolicySyncHandler,
	pi?: Pick<ExtensionAPI, "events">,
): () => void {
	activeWorkerPolicySyncHandler = handler;
	let unsubscribe: (() => void) | undefined;
	const events = pi?.events;
	if (events && typeof events.on === "function") {
		try {
			unsubscribe = events.on(WORKER_POLICY_SYNC_REQUEST_CHANNEL, (payload: unknown) => {
				if (!isRecord(payload)) return;
				const envelope = payload as unknown as WorkerPolicySyncEnvelope;
				if (typeof envelope.reply !== "function") return;
				envelope.accepted = true;
				void Promise.resolve()
					.then(() => handler(envelope.info, envelope.ctx))
					.then(
						(decision) => envelope.reply(decision),
						() => envelope.reply({ ok: false, rejection: buildUnavailableWorkerPolicyRejection() }),
					);
			});
		} catch {
			unsubscribe = undefined;
		}
	}
	return () => {
		if (activeWorkerPolicySyncHandler === handler) activeWorkerPolicySyncHandler = undefined;
		try {
			unsubscribe?.();
		} catch {
			// Shutdown cleanup must not escape.
		}
	};
}

export function getWorkerPolicySyncHandler(): WorkerPolicySyncHandler | undefined {
	return activeWorkerPolicySyncHandler;
}

export async function requestWorkerPolicySync(
	pi: Pick<ExtensionAPI, "events"> | undefined,
	info: WorkerPolicySyncInfo,
	ctx?: Pick<ExtensionContext, "hasUI" | "ui">,
): Promise<WorkerPolicyDecision> {
	const events = pi?.events;
	if (events && typeof events.emit === "function") {
		let resolveReply: ((decision: WorkerPolicyDecision) => void) | undefined;
		let settled = false;
		const response = new Promise<WorkerPolicyDecision>((resolve) => {
			resolveReply = resolve;
		});
		const envelope: WorkerPolicySyncEnvelope = {
			info,
			ctx,
			accepted: false,
			reply: (decision) => {
				if (settled) return;
				settled = true;
				resolveReply?.(decision);
			},
		};
		try {
			events.emit(WORKER_POLICY_SYNC_REQUEST_CHANNEL, envelope);
		} catch {
			// A host bus failure is an unavailable channel, never stale authority.
		}
		if (envelope.accepted) return await response;
	}
	if (activeWorkerPolicySyncHandler) {
		try {
			return await activeWorkerPolicySyncHandler(info, ctx);
		} catch {
			return { ok: false, rejection: buildUnavailableWorkerPolicyRejection() };
		}
	}
	return { ok: false, rejection: buildUnavailableWorkerPolicyRejection() };
}

/** Deterministic fingerprint for a worker policy update; includes every versioned axis. */
export function fingerprintWorkerPolicyUpdate(
	update: Omit<WorkerPolicyUpdate, "policyFingerprint">,
): ExactId {
	const normalized = {
		contractVersion: update.contractVersion,
		parentSessionId: update.parentSessionId,
		workerId: update.workerId,
		runId: update.runId,
		taskId: update.taskId,
		repoId: update.repoId,
		policyVersion: update.policyVersion,
		restrictions: [...update.restrictions].sort((left, right) => left.id.localeCompare(right.id)),
		mode: update.mode ?? "auto",
		modeSource: update.modeSource ?? "none",
		role: update.role ?? "",
		skillState: update.skillState ?? null,
		catalogVersion: update.catalogVersion ?? 0,
		catalogRestrictions: [...(update.catalogRestrictions ?? [])].sort(),
	};
	return `policy:${digest(JSON.stringify(normalized))}`;
}
