/**
 * Protected parent/RPC worker authorization channel (UCE-04).
 *
 * A worker never receives ambient authority from environment variables or
 * task text. The parent records a trusted launch identity (session/worker/run/
 * task/repo/role/mode/tools/integrations/capability ceiling) at spawn time.
 * When the worker's central policy session needs user approval, it sends this
 * exact scope over the existing RPC extension UI channel using a reserved
 * prefix; the parent supervisor validates the request against the trusted
 * launch record and an explicitly connected parent authorizer. The worker
 * rejects any response that is not an exact, narrowed grant bound to its
 * launch identity.
 *
 * The parent authorizer is registered by the orchestrator's PolicySession,
 * which checks current parent/role/mode/repo policy and asks the user with
 * `formatWorkerAuthorizationPrompt`. A missing registration fails closed
 * without falling back to a generic UI prompt.
 */

import { randomUUID } from "node:crypto";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import { redactSecrets } from "./advisor.ts";
import type { AuthorizationContext, Capability, WorkerGrant } from "./authorization.ts";
import { isCanonicalExactId, type ExactId } from "./capability-registry.ts";

const ALL_CAPABILITIES: readonly Capability[] = ["git:push", "gh:write", "env:deploy", "system:sudo"];

export const WORKER_AUTHORIZATION_PREFIX = "UCE_WORKER_AUTHORIZATION_V1\n";
export const WORKER_AUTHORIZATION_OPTIONS = ["Allow once", "Allow for session", "Deny"] as const;
/** Parent-injected trusted launch record; never an authorization grant by itself. */
export const WORKER_LAUNCH_ENV = "PI_SUBAGENT_LAUNCH_V1";
/** Durable session-log record used to reject replayed consumed worker once grants. */
export const WORKER_GRANT_CONSUMED_ENTRY_TYPE = "uce-worker-grant-consumed";
export const WORKER_GRANT_CONSUMED_CONTRACT_VERSION = 1 as const;

export type WorkerAuthorizationDuration = "once" | "session";

/** Trusted launch identity written by the parent before spawning a worker. */
export interface WorkerLaunchRecord {
	parentSessionId: ExactId;
	workerId: ExactId;
	runId: ExactId;
	taskId: ExactId;
	repoId: ExactId;
	repoPolicyFile?: string;
	/** Trusted parent session policy sidecar, protected from worker edits. */
	parentSessionPolicyFile?: string;
	role: ExactId;
	mode: AuthorizationContext["mode"];
	modeSource?: AuthorizationContext["modeSource"];
	tools: readonly ExactId[];
	integrations: readonly ExactId[];
	/** Requested capability ceiling; a grant still needs explicit user approval. */
	capabilityCeiling: readonly ExactId[];
	policyVersion?: number;
	policyFingerprint?: ExactId;
	/** Production launch opt-in for protected live parent policy synchronization. */
	livePolicyChannel?: boolean;
}

export interface WorkerAuthorizationContextSnapshot {
	sessionId?: ExactId;
	parentSessionId?: ExactId;
	workerId?: ExactId;
	runId: ExactId;
	taskId: ExactId;
	repoId: ExactId;
	actor?: "parent" | "worker";
	role?: ExactId;
	mode?: AuthorizationContext["mode"];
	modeSource?: AuthorizationContext["modeSource"];
	executionId?: ExactId;
	toolId?: ExactId;
	integrationId?: ExactId;
	parentToolCallId?: ExactId;
	policyVersion?: number;
	catalogVersion?: number;
}

export interface WorkerAuthorizationRequest {
	operation: ExactId;
	toolId: ExactId;
	integrationId: ExactId;
	approvalScopeKey: ExactId;
	grantScopeKey: ExactId;
	invocationScopeKey: ExactId;
	/** Fresh per-prompt binding; a replayed response from another request must not validate. */
	requestNonce?: ExactId;
	/** Parent-side check of an existing session grant without prompting for new authority. */
	revalidationOnly?: true;
	policyFingerprint: ExactId;
	policyVersion: number;
	context: WorkerAuthorizationContextSnapshot;
	capabilities: readonly ExactId[];
}

export interface WorkerAuthorizationDecision {
	allowed: boolean;
	duration?: WorkerAuthorizationDuration;
	reason?: string;
	grantId?: ExactId;
	ruleId?: ExactId;
	/** Optional explicit grant; when present it must match the exact request scope. */
	grant?: WorkerGrant;
}

export interface WorkerAuthorizationChannelInfo {
	request: WorkerAuthorizationRequest;
	launch: WorkerLaunchRecord;
	requestedCapabilities: readonly ExactId[];
	/** Readable user prompt naming parent/worker/run/task/repo/role/mode/scope. */
	prompt: string;
	options: readonly string[];
}

export type WorkerAuthorizationHandler = (
	info: WorkerAuthorizationChannelInfo,
	ctx?: Pick<ExtensionContext, "hasUI" | "ui">,
) => Promise<WorkerAuthorizationDecision> | WorkerAuthorizationDecision;

let activeWorkerAuthorizationHandler: WorkerAuthorizationHandler | undefined;

/**
 * Shared-event channel used instead of one module singleton. Pi loads every
 * extension through a separate Jiti instance (`moduleCache: false`), so module
 * state is not shared between the orchestrator and subagent copies. The host's
 * `pi.events` bus IS shared, so the connected parent handler is reached over it.
 */
export const WORKER_AUTHORIZATION_REQUEST_CHANNEL = "orchestrator:worker-authorization:request";

interface WorkerAuthorizationEnvelope {
	info: WorkerAuthorizationChannelInfo;
	ctx?: Pick<ExtensionContext, "hasUI" | "ui">;
	accepted: boolean;
	reply: (decision: WorkerAuthorizationDecision) => void;
}

/** Production parent wiring: register the orchestrator PolicySession-backed handler. */
export function registerWorkerAuthorizationHandler(
	handler: WorkerAuthorizationHandler,
	pi?: Pick<ExtensionAPI, "events">,
): () => void {
	activeWorkerAuthorizationHandler = handler;
	let unsubscribe: (() => void) | undefined;
	const events = pi?.events;
	if (events && typeof events.on === "function") {
		try {
			unsubscribe = events.on(WORKER_AUTHORIZATION_REQUEST_CHANNEL, (payload: unknown) => {
				if (!payload || typeof payload !== "object") return;
				const envelope = payload as WorkerAuthorizationEnvelope;
				if (typeof envelope.reply !== "function") return;
				envelope.accepted = true;
				void Promise.resolve()
					.then(() => handler(envelope.info, envelope.ctx))
					.then(
						(decision) => envelope.reply(decision),
						(error) =>
							envelope.reply({
								allowed: false,
								reason: `Worker authorization denied: parent handler failed closed (${redactSecrets(
									error instanceof Error ? error.message : String(error),
								).slice(0, 256)}).`,
							}),
					);
			});
		} catch {
			unsubscribe = undefined;
		}
	}
	return () => {
		if (activeWorkerAuthorizationHandler === handler) activeWorkerAuthorizationHandler = undefined;
		try {
			unsubscribe?.();
		} catch {
			// Shutdown cleanup must not escape.
		}
	};
}

export function getWorkerAuthorizationHandler(): WorkerAuthorizationHandler | undefined {
	return activeWorkerAuthorizationHandler;
}

/**
 * Ask the connected parent handler over the shared host event bus. The
 * envelope's `accepted` flag is set synchronously by the listener (before any
 * await), so absence is detected without guessing or falling back to UI.
 */
export async function requestWorkerAuthorization(
	pi: Pick<ExtensionAPI, "events"> | undefined,
	info: WorkerAuthorizationChannelInfo,
	ctx?: Pick<ExtensionContext, "hasUI" | "ui">,
): Promise<WorkerAuthorizationDecision> {
	const events = pi?.events;
	if (events && typeof events.emit === "function") {
		let resolveReply: ((decision: WorkerAuthorizationDecision) => void) | undefined;
		let settled = false;
		const response = new Promise<WorkerAuthorizationDecision>((resolve) => {
			resolveReply = resolve;
		});
		const envelope: WorkerAuthorizationEnvelope = {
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
			events.emit(WORKER_AUTHORIZATION_REQUEST_CHANNEL, envelope);
		} catch {
			// A host bus failure is an unavailable channel, never generic UI fallback.
		}
		if (envelope.accepted) return await response;
	}
	if (activeWorkerAuthorizationHandler) {
		try {
			return await activeWorkerAuthorizationHandler(info, ctx);
		} catch {
			return {
				allowed: false,
				reason: "Worker authorization denied: connected handler failed closed.",
			};
		}
	}
	return {
		allowed: false,
		reason:
			"Worker authorization channel unavailable: no shared parent authorization handler is connected; capability execution stays closed.",
	};
}

export type WorkerAuthorizationResponse =
	| {
			allowed: true;
			duration: WorkerAuthorizationDuration;
			grant: WorkerGrant;
			ruleId?: ExactId;
	  }
	| {
			allowed: false;
			reason: string;
	  };

export type ParsedWorkerAuthorizationRequest =
	| { ok: true; request: WorkerAuthorizationRequest }
	| { ok: false; reason: string };

export type ParsedWorkerAuthorizationResponse =
	| { ok: true; response: WorkerAuthorizationResponse }
	| { ok: false; reason: string };

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function uniqueSortedExactIds(value: unknown, field: string): ExactId[] {
	if (!Array.isArray(value)) throw new Error(`${field} must be an array of canonical exact IDs`);
	const ids: ExactId[] = [];
	for (const entry of value) {
		if (!isCanonicalExactId(entry)) throw new Error(`${field} contains an invalid exact ID`);
		ids.push(entry);
	}
	return [...new Set(ids)].sort();
}

function validMode(value: unknown): value is AuthorizationContext["mode"] {
	return value === "auto" || value === "plan" || value === "implement" || value === "review";
}

const READ_ONLY_REVIEW_ROLES = new Set([
	"reviewer",
	"security-reviewer",
	"explore",
	"research",
	"oracle",
]);

/** Default provenance for a launch record that predates explicit modeSource capture. */
export function defaultWorkerLaunchModeSource(
	role: string,
	mode: AuthorizationContext["mode"],
): AuthorizationContext["modeSource"] {
	if (mode !== "review" && mode !== "plan") return "none";
	return mode === "review" && READ_ONLY_REVIEW_ROLES.has(role.trim().toLowerCase())
		? "inferred"
		: "explicit";
}

/** Trusted launch provenance; worker-supplied request metadata never overrides it. */
export function resolveWorkerLaunchModeSource(
	launch: Pick<WorkerLaunchRecord, "role" | "mode" | "modeSource">,
): AuthorizationContext["modeSource"] {
	return launch.modeSource ?? defaultWorkerLaunchModeSource(launch.role, launch.mode);
}

/** Trusted mode provenance for a launch, deriving a legacy default when omitted. */
export function workerLaunchModeSource(launch: WorkerLaunchRecord): AuthorizationContext["modeSource"] {
	return resolveWorkerLaunchModeSource(launch);
}

function boundedPath(value: unknown, field: string): string {
	if (typeof value !== "string" || !value.trim()) throw new Error(`${field} must be a non-empty path`);
	const safe = redactSecrets(value.trim());
	if (safe.length > 2048) throw new Error(`${field} exceeds 2048 characters`);
	return safe;
}

/** Validate and normalize a launch record received from trusted parent state. */
export function normalizeWorkerLaunchRecord(value: unknown): WorkerLaunchRecord {
	if (!isRecord(value)) throw new Error("Worker launch record must be an object");
	const requiredIds = ["parentSessionId", "workerId", "runId", "taskId", "repoId", "role"] as const;
	for (const field of requiredIds) {
		if (!isCanonicalExactId(value[field])) throw new Error(`Worker launch ${field} must be a canonical exact ID`);
	}
	if (!validMode(value.mode)) throw new Error("Worker launch mode is invalid");
	if (
		value.modeSource !== undefined &&
		value.modeSource !== "explicit" &&
		value.modeSource !== "inferred" &&
		value.modeSource !== "none"
	) {
		throw new Error("Worker launch modeSource is invalid");
	}
	const tools = uniqueSortedExactIds(value.tools, "launch.tools");
	const integrations = uniqueSortedExactIds(value.integrations, "launch.integrations");
	const capabilityCeiling = uniqueSortedExactIds(value.capabilityCeiling, "launch.capabilityCeiling");
	const policyVersion = value.policyVersion;
	if (
		policyVersion !== undefined &&
		(!Number.isSafeInteger(policyVersion) || policyVersion < 0)
	) {
		throw new Error("Worker launch policyVersion must be a non-negative integer");
	}
	if (value.policyFingerprint !== undefined && !isCanonicalExactId(value.policyFingerprint)) {
		throw new Error("Worker launch policyFingerprint must be a canonical exact ID");
	}
	if (value.livePolicyChannel !== undefined && typeof value.livePolicyChannel !== "boolean") {
		throw new Error("Worker launch livePolicyChannel must be a boolean");
	}
	return {
		parentSessionId: value.parentSessionId,
		workerId: value.workerId,
		runId: value.runId,
		taskId: value.taskId,
		repoId: value.repoId,
		...(value.repoPolicyFile !== undefined
			? { repoPolicyFile: boundedPath(value.repoPolicyFile, "launch.repoPolicyFile") }
			: {}),
		...(value.parentSessionPolicyFile !== undefined
			? {
					parentSessionPolicyFile: boundedPath(
						value.parentSessionPolicyFile,
						"launch.parentSessionPolicyFile",
					),
				}
			: {}),
		role: value.role,
		mode: value.mode,
		...(value.modeSource !== undefined
			? { modeSource: value.modeSource as AuthorizationContext["modeSource"] }
			: {}),
		tools,
		integrations,
		capabilityCeiling,
		...(policyVersion !== undefined ? { policyVersion } : {}),
		...(value.policyFingerprint !== undefined ? { policyFingerprint: value.policyFingerprint } : {}),
		...(value.livePolicyChannel === true ? { livePolicyChannel: true } : {}),
	};
}

export function serializeWorkerLaunchRecord(record: WorkerLaunchRecord): string {
	return JSON.stringify(normalizeWorkerLaunchRecord(record));
}

export function parseWorkerLaunchRecordEnv(raw: string | undefined): WorkerLaunchRecord | undefined {
	if (raw === undefined) return undefined;
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		throw new Error("Trusted worker launch record is malformed JSON");
	}
	return normalizeWorkerLaunchRecord(parsed);
}

function parseContextSnapshot(value: unknown): WorkerAuthorizationContextSnapshot | undefined {
	if (!isRecord(value)) return undefined;
	if (!isCanonicalExactId(value.runId) || !isCanonicalExactId(value.taskId) || !isCanonicalExactId(value.repoId)) {
		return undefined;
	}
	const snapshot: WorkerAuthorizationContextSnapshot = {
		runId: value.runId,
		taskId: value.taskId,
		repoId: value.repoId,
	};
	const optionalIdFields = [
		"sessionId",
		"parentSessionId",
		"workerId",
		"role",
		"executionId",
		"toolId",
		"integrationId",
		"parentToolCallId",
	] as const;
	for (const field of optionalIdFields) {
		if (value[field] === undefined) continue;
		if (!isCanonicalExactId(value[field])) return undefined;
		snapshot[field] = value[field] as string;
	}
	if (value.actor !== undefined) {
		if (value.actor !== "parent" && value.actor !== "worker") return undefined;
		snapshot.actor = value.actor;
	}
	if (value.mode !== undefined) {
		if (!validMode(value.mode)) return undefined;
		snapshot.mode = value.mode;
	}
	if (value.modeSource !== undefined) {
		if (value.modeSource !== "explicit" && value.modeSource !== "inferred" && value.modeSource !== "none") {
			return undefined;
		}
		snapshot.modeSource = value.modeSource;
	}
	for (const field of ["policyVersion", "catalogVersion"] as const) {
		if (value[field] === undefined) continue;
		if (!Number.isSafeInteger(value[field]) || (value[field] as number) < 0) return undefined;
		snapshot[field] = value[field] as number;
	}
	return snapshot;
}

export function parseWorkerAuthorizationRequest(rawPayload: unknown): ParsedWorkerAuthorizationRequest {
	let payload: unknown = rawPayload;
	if (typeof rawPayload === "string") {
		try {
			payload = JSON.parse(rawPayload);
		} catch {
			return { ok: false, reason: "Worker authorization request is not valid JSON." };
		}
	}
	if (!isRecord(payload)) return { ok: false, reason: "Worker authorization request must be an object." };
	const requiredIds = [
		"operation",
		"toolId",
		"integrationId",
		"approvalScopeKey",
		"grantScopeKey",
		"invocationScopeKey",
		"policyFingerprint",
	] as const;
	for (const field of requiredIds) {
		if (!isCanonicalExactId(payload[field])) {
			return { ok: false, reason: `Worker authorization ${field} must be a canonical exact ID.` };
		}
	}
	if (!Number.isSafeInteger(payload.policyVersion) || (payload.policyVersion as number) < 0) {
		return { ok: false, reason: "Worker authorization policyVersion must be a non-negative integer." };
	}
	if (payload.requestNonce !== undefined && !isCanonicalExactId(payload.requestNonce)) {
		return { ok: false, reason: "Worker authorization requestNonce must be a canonical exact ID." };
	}
	if (payload.revalidationOnly !== undefined && payload.revalidationOnly !== true) {
		return { ok: false, reason: "Worker authorization revalidationOnly must be true when present." };
	}
	const context = parseContextSnapshot(payload.context);
	if (!context) return { ok: false, reason: "Worker authorization context is missing exact run/task/repo binding." };
	let capabilities: ExactId[];
	try {
		capabilities =
			payload.capabilities === undefined ? [] : uniqueSortedExactIds(payload.capabilities, "request.capabilities");
	} catch (error) {
		return { ok: false, reason: error instanceof Error ? error.message : "Worker authorization capabilities are invalid." };
	}
	return {
		ok: true,
		request: {
			operation: payload.operation as string,
			toolId: payload.toolId as string,
			integrationId: payload.integrationId as string,
			approvalScopeKey: payload.approvalScopeKey as string,
			grantScopeKey: payload.grantScopeKey as string,
			invocationScopeKey: payload.invocationScopeKey as string,
			...(payload.requestNonce !== undefined
				? { requestNonce: payload.requestNonce as string }
				: {}),
			...(payload.revalidationOnly === true ? { revalidationOnly: true as const } : {}),
			policyFingerprint: payload.policyFingerprint as string,
			policyVersion: payload.policyVersion as number,
			context,
			capabilities,
		},
	};
}

export function parseWorkerAuthorizationTitle(title: string): ParsedWorkerAuthorizationRequest {
	if (!title.startsWith(WORKER_AUTHORIZATION_PREFIX)) {
		return { ok: false, reason: "Worker authorization title is missing the reserved prefix." };
	}
	return parseWorkerAuthorizationRequest(title.slice(WORKER_AUTHORIZATION_PREFIX.length));
}

function exactShellCapabilities(operation: ExactId): ExactId[] | undefined {
	if (operation === "shell:ordinary") return [];
	if (!operation.startsWith("shell:")) return undefined;
	const capability = operation.slice("shell:".length);
	if (!(ALL_CAPABILITIES as readonly string[]).includes(capability)) return undefined;
	return [capability];
}

function sameExactIds(left: readonly ExactId[], right: readonly ExactId[]): boolean {
	return left.length === right.length && left.every((value, index) => value === right[index]);
}

export interface WorkerAuthorizationValidation {
	ok: boolean;
	request?: WorkerAuthorizationRequest;
	requestedCapabilities?: readonly ExactId[];
	reason?: string;
}

/** Validate that a worker request stays inside its trusted launch identity and ceiling. */
export function validateWorkerAuthorizationRequest(
	input: WorkerAuthorizationRequest,
	launch: WorkerLaunchRecord,
): WorkerAuthorizationValidation {
	const request = input;
	const context = request.context;
	if (context.runId !== launch.runId) return { ok: false, reason: "run identity mismatch" };
	if (context.taskId !== launch.taskId) return { ok: false, reason: "task identity mismatch" };
	if (context.repoId !== launch.repoId) return { ok: false, reason: "repository identity mismatch" };
	if (context.parentSessionId !== undefined && context.parentSessionId !== launch.parentSessionId) {
		return { ok: false, reason: "parent session identity mismatch" };
	}
	if (context.workerId !== undefined && context.workerId !== launch.workerId) {
		return { ok: false, reason: "worker identity mismatch" };
	}
	if (context.role !== undefined && context.role !== launch.role) {
		return { ok: false, reason: "role ceiling mismatch" };
	}
	if (context.mode !== undefined && context.mode !== launch.mode) {
		return { ok: false, reason: "mode ceiling mismatch" };
	}
	const expectedModeSource = workerLaunchModeSource(launch);
	if (context.modeSource !== undefined && context.modeSource !== expectedModeSource) {
		return { ok: false, reason: "mode source mismatch (provenance)" };
	}
	if (context.actor !== undefined && context.actor !== "worker") {
		return { ok: false, reason: "actor must be worker" };
	}
	if (context.toolId !== undefined && context.toolId !== request.toolId) {
		return { ok: false, reason: "context tool mismatch" };
	}
	if (context.integrationId !== undefined && context.integrationId !== request.integrationId) {
		return { ok: false, reason: "context integration mismatch" };
	}
	if (!launch.tools.includes(request.toolId)) {
		return { ok: false, reason: `tool ${request.toolId} exceeds the launch loadout` };
	}
	if (!launch.integrations.includes(request.integrationId)) {
		return { ok: false, reason: `integration ${request.integrationId} exceeds the launch scope` };
	}
	const requestedCapabilities = [...request.capabilities].sort();
	const expectedShell = exactShellCapabilities(request.operation);
	if (expectedShell !== undefined && !sameExactIds(requestedCapabilities, expectedShell)) {
		return {
			ok: false,
			reason: `capabilities [${requestedCapabilities.join(", ")}] do not exactly match the classified operation ${request.operation}`,
		};
	}
	for (const capability of requestedCapabilities) {
		if (!launch.capabilityCeiling.includes(capability)) {
			return { ok: false, reason: `capability ${capability} exceeds the requested worker ceiling` };
		}
	}
	if (launch.policyVersion !== undefined && request.policyVersion < launch.policyVersion) {
		return { ok: false, reason: "stale worker policy version" };
	}
	if (launch.policyFingerprint !== undefined && request.policyFingerprint !== launch.policyFingerprint) {
		return { ok: false, reason: "policy fingerprint mismatch" };
	}
	return { ok: true, request, requestedCapabilities };
}

/** Normalize a request to the exact trusted launch identity before parent review. */
export function bindRequestToLaunch(
	request: WorkerAuthorizationRequest,
	launch: WorkerLaunchRecord,
): WorkerAuthorizationRequest {
	return {
		...request,
		context: {
			...request.context,
			parentSessionId: launch.parentSessionId,
			workerId: launch.workerId,
			runId: launch.runId,
			taskId: launch.taskId,
			repoId: launch.repoId,
			role: launch.role,
			mode: launch.mode,
			modeSource: workerLaunchModeSource(launch),
			actor: "worker",
		},
	};
}

export function formatWorkerAuthorizationPrompt(
	request: WorkerAuthorizationRequest,
	launch: WorkerLaunchRecord,
	requestedCapabilities: readonly ExactId[],
): string {
	const capabilities = requestedCapabilities.length > 0 ? requestedCapabilities.join(", ") : "(none)";
	const lines = [
		"Approve explicit worker grant?",
		`Parent session: ${launch.parentSessionId}`,
		`Worker: ${launch.workerId}`,
		`Run: ${launch.runId}`,
		`Task: ${launch.taskId}`,
		`Role: ${launch.role}`,
		`Mode: ${launch.mode}`,
		`Repo: ${launch.repoId}`,
		`Capability: ${capabilities}`,
		`Tool: ${request.toolId}`,
		`Integration: ${request.integrationId}`,
		`Operation: ${request.operation}`,
		`Policy version: ${request.policyVersion}`,
		`Approval scope: ${request.approvalScopeKey}`,
		"Options: Allow once / Allow for session / Deny",
	];
	return redactSecrets(lines.join("\n"));
}

export function createExactWorkerGrant(
	request: WorkerAuthorizationRequest,
	launch: WorkerLaunchRecord,
	requestedCapabilities: readonly ExactId[],
	duration: WorkerAuthorizationDuration,
	grantId: ExactId = `grant:${randomUUID()}`,
): WorkerGrant {
	return {
		grantId,
		parentSessionId: launch.parentSessionId,
		workerId: launch.workerId,
		runId: launch.runId,
		taskId: launch.taskId,
		repoId: launch.repoId,
		capabilities: [...requestedCapabilities].sort(),
		tools: [request.toolId],
		integrations: [request.integrationId],
		policyVersion: request.policyVersion,
		duration,
		grantScopeKey: request.grantScopeKey,
		invocationScopeKey: request.invocationScopeKey,
		approvalScopeKey: request.approvalScopeKey,
		...(request.requestNonce !== undefined ? { requestNonce: request.requestNonce } : {}),
	};
}

/** Validate an explicit or parent-constructed grant against request and launch exactly. */
export function validateExactWorkerGrant(
	grant: unknown,
	request: WorkerAuthorizationRequest,
	launch: WorkerLaunchRecord,
	requestedCapabilities: readonly ExactId[],
	expectedDuration?: WorkerAuthorizationDuration,
): { ok: true; grant: WorkerGrant } | { ok: false; reason: string } {
	if (!isRecord(grant)) return { ok: false, reason: "Worker grant must be an object." };
	const fields = [
		"grantId",
		"parentSessionId",
		"workerId",
		"runId",
		"taskId",
		"repoId",
	] as const;
	for (const field of fields) {
		if (!isCanonicalExactId(grant[field])) return { ok: false, reason: `Worker grant ${field} is invalid.` };
	}
	if (grant.parentSessionId !== launch.parentSessionId) return { ok: false, reason: "Worker grant parent mismatch." };
	if (grant.workerId !== launch.workerId) return { ok: false, reason: "Worker grant worker mismatch." };
	if (grant.runId !== launch.runId) return { ok: false, reason: "Worker grant run mismatch." };
	if (grant.taskId !== launch.taskId) return { ok: false, reason: "Worker grant task mismatch." };
	if (grant.repoId !== launch.repoId) return { ok: false, reason: "Worker grant repo mismatch." };
	if (grant.duration !== "once" && grant.duration !== "session") {
		return { ok: false, reason: "Worker grant duration is invalid." };
	}
	if (expectedDuration !== undefined && grant.duration !== expectedDuration) {
		return { ok: false, reason: "Worker grant duration mismatch." };
	}
	if (!Number.isSafeInteger(grant.policyVersion) || grant.policyVersion !== request.policyVersion) {
		return { ok: false, reason: "Worker grant policy version mismatch." };
	}
	if (!isCanonicalExactId(grant.grantScopeKey) || grant.grantScopeKey !== request.grantScopeKey) {
		return { ok: false, reason: "Worker grant scope binding mismatch." };
	}
	if (!isCanonicalExactId(grant.invocationScopeKey) || grant.invocationScopeKey !== request.invocationScopeKey) {
		return { ok: false, reason: "Worker grant invocation binding mismatch." };
	}
	if (!isCanonicalExactId(grant.approvalScopeKey) || grant.approvalScopeKey !== request.approvalScopeKey) {
		return { ok: false, reason: "Worker grant approval scope binding mismatch." };
	}
	if (request.requestNonce !== undefined) {
		if (!isCanonicalExactId(grant.requestNonce) || grant.requestNonce !== request.requestNonce) {
			return { ok: false, reason: "Worker grant request nonce binding mismatch." };
		}
	} else if (grant.requestNonce !== undefined) {
		return { ok: false, reason: "Worker grant request nonce binding mismatch." };
	}
	let capabilities: ExactId[];
	let tools: ExactId[];
	let integrations: ExactId[];
	try {
		capabilities = uniqueSortedExactIds(grant.capabilities, "grant.capabilities");
		tools = uniqueSortedExactIds(grant.tools, "grant.tools");
		integrations = uniqueSortedExactIds(grant.integrations, "grant.integrations");
	} catch (error) {
		return { ok: false, reason: error instanceof Error ? error.message : "Worker grant scope is invalid." };
	}
	const expectedCapabilities = [...requestedCapabilities].sort();
	if (
		capabilities.length !== expectedCapabilities.length ||
		capabilities.some((capability, index) => capability !== expectedCapabilities[index])
	) {
		return { ok: false, reason: "Worker grant capabilities exceed or narrow the exact request scope." };
	}
	if (tools.length !== 1 || tools[0] !== request.toolId) {
		return { ok: false, reason: "Worker grant tool exceeds the exact request scope." };
	}
	if (!launch.tools.includes(tools[0]!)) return { ok: false, reason: "Worker grant tool exceeds launch loadout." };
	if (integrations.length !== 1 || integrations[0] !== request.integrationId) {
		return { ok: false, reason: "Worker grant integration exceeds the exact request scope." };
	}
	if (!launch.integrations.includes(integrations[0]!)) {
		return { ok: false, reason: "Worker grant integration exceeds launch scope." };
	}
	for (const capability of capabilities) {
		if (!launch.capabilityCeiling.includes(capability)) {
			return { ok: false, reason: "Worker grant capability exceeds launch ceiling." };
		}
	}
	return {
		ok: true,
		grant: {
			grantId: grant.grantId,
			parentSessionId: launch.parentSessionId,
			workerId: launch.workerId,
			runId: launch.runId,
			taskId: launch.taskId,
			repoId: launch.repoId,
			capabilities,
			tools,
			integrations,
			policyVersion: request.policyVersion,
			duration: grant.duration,
			grantScopeKey: request.grantScopeKey,
			invocationScopeKey: request.invocationScopeKey,
			approvalScopeKey: request.approvalScopeKey,
			...(request.requestNonce !== undefined ? { requestNonce: request.requestNonce } : {}),
		},
	};
}

export function parseWorkerAuthorizationResponse(raw: unknown): ParsedWorkerAuthorizationResponse {
	if (typeof raw !== "string") return { ok: false, reason: "Worker authorization response is not a string." };
	let payload: unknown;
	try {
		payload = JSON.parse(raw);
	} catch {
		return { ok: false, reason: "Worker authorization response is not valid JSON." };
	}
	if (!isRecord(payload) || typeof payload.allowed !== "boolean") {
		return { ok: false, reason: "Worker authorization response must include boolean allowed." };
	}
	if (!payload.allowed) {
		const reason =
			typeof payload.reason === "string" && payload.reason.trim()
				? redactSecrets(payload.reason.trim()).slice(0, 512)
				: "Worker grant denied by parent authorization channel.";
		return { ok: true, response: { allowed: false, reason } };
	}
	if (payload.duration !== "once" && payload.duration !== "session") {
		return { ok: false, reason: "Allowed worker response has an invalid duration." };
	}
	if (!isRecord(payload.grant)) {
		return { ok: false, reason: "Allowed worker response is missing its exact WorkerGrant." };
	}
	if (payload.ruleId !== undefined && !isCanonicalExactId(payload.ruleId)) {
		return { ok: false, reason: "Allowed worker response has an invalid ruleId." };
	}
	return {
		ok: true,
		response: {
			allowed: true,
			duration: payload.duration,
			grant: payload.grant as unknown as WorkerGrant,
			...(payload.ruleId !== undefined ? { ruleId: payload.ruleId as ExactId } : {}),
		},
	};
}

export function serializeWorkerAuthorizationResponse(response: WorkerAuthorizationResponse): string {
	return JSON.stringify(response);
}

/**
 * Build the child-side request payload from the central engine decision and
 * trusted launch identity. No invocation input or secret enters this record.
 */
export function buildWorkerAuthorizationRequest(
	decision: {
		approvalScopeKey: ExactId;
		grantScopeKey: ExactId;
		invocationScopeKey: ExactId;
		context: AuthorizationContext;
		classifications: readonly { operation: ExactId; source: ExactId; capabilities: readonly ExactId[] }[];
		rejection?: { equivalenceKey: ExactId };
	},
	launch: WorkerLaunchRecord,
): WorkerAuthorizationRequest {
	const classified = decision.classifications.find(
		(classification) => classification.source !== "central-registry" && classification.operation !== "unknown:operation",
	);
	const firstOperation = classified?.operation ?? decision.classifications[0]?.operation;
	const fallback = `operation:${decision.approvalScopeKey}`;
	const operation = isCanonicalExactId(firstOperation) && firstOperation !== "unknown:operation"
		? firstOperation
		: isCanonicalExactId(decision.rejection?.equivalenceKey)
			? `unknown:${decision.rejection!.equivalenceKey}`
			: fallback;
	const capabilities = uniqueSortedExactIds(
		[...new Set(decision.classifications.flatMap((classification) => classification.capabilities))],
		"decision.capabilities",
	);
	const context = decision.context;
	return {
		operation,
		toolId: context.toolId,
		integrationId: context.integrationId,
		approvalScopeKey: decision.approvalScopeKey,
		grantScopeKey: decision.grantScopeKey,
		invocationScopeKey: decision.invocationScopeKey,
		requestNonce: `nonce:${randomUUID()}`,
		policyFingerprint: launch.policyFingerprint ?? `policy:${context.policyVersion}`,
		policyVersion: context.policyVersion,
		context: {
			sessionId: context.sessionId,
			...(context.parentSessionId ? { parentSessionId: context.parentSessionId } : {}),
			...(context.workerId ? { workerId: context.workerId } : {}),
			runId: context.runId,
			taskId: context.taskId,
			repoId: context.repoId,
			actor: context.actor,
			role: context.role,
			mode: context.mode,
			modeSource: workerLaunchModeSource(launch),
			executionId: context.executionId,
			toolId: context.toolId,
			integrationId: context.integrationId,
			...(context.parentToolCallId ? { parentToolCallId: context.parentToolCallId } : {}),
			policyVersion: context.policyVersion,
			catalogVersion: context.catalogVersion,
		},
		capabilities,
	};
}

/** True when the decision context still matches the trusted worker launch exactly. */
export function authorizationContextMatchesLaunch(
	context: AuthorizationContext,
	launch: WorkerLaunchRecord,
): boolean {
	return (
		context.actor === "worker" &&
		context.parentSessionId === launch.parentSessionId &&
		context.workerId === launch.workerId &&
		context.runId === launch.runId &&
		context.taskId === launch.taskId &&
		context.repoId === launch.repoId &&
		context.role === launch.role &&
		context.mode === launch.mode &&
		context.modeSource === workerLaunchModeSource(launch)
	);
}

export function authorizedChoiceForDuration(duration: WorkerAuthorizationDuration): "Allow once" | "Allow for session" {
	return duration === "once" ? "Allow once" : "Allow for session";
}

export function capabilityForShellOperation(operation: string): Capability | undefined {
	const match = /^shell:([a-z]+:[a-z]+)$/u.exec(operation);
	if (!match) return undefined;
	return (ALL_CAPABILITIES as readonly string[]).includes(match[1]!) ? (match[1] as Capability) : undefined;
}
