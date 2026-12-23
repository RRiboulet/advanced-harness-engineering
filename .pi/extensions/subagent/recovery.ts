/**
 * Bounded worker recovery and takeover consent (UCE-08 / Q5, Q18, Q29).
 *
 * Only explicitly classified launch/unavailability failures are retryable.
 * Every other outcome — cancellation, hard-host protection, authorization
 * denial, stale/disconnected policy, ambiguous external mutation, and ordinary
 * nonretryable failure — stops without automatic retry or reroute. After the
 * configured automatic attempt bound is exhausted, the caller must ask the
 * user explicitly before any parent takeover. A takeover request preserves the
 * original operation/grant scope and carries a stable idempotency key; a
 * consumed once grant is never replayed.
 *
 * This module is classification/contract only. The extension runtime owns the
 * bounded attempt loop, the user consent prompt, the idempotency claim, and the
 * actual parent execution wiring.
 */

import { createHash } from "node:crypto";

import {
	redactSecrets,
	type AuthorizationContext,
	type StructuredRejection,
} from "../orchestrator/events.ts";

export const WORKER_RECOVERY_CONTRACT_VERSION = 1 as const;

export type WorkerFailureKind =
	| "launch-unavailable"
	| "ambiguous-external-mutation"
	| "cancelled"
	| "authorization-denied"
	| "hard-host-block"
	| "policy-stale"
	| "nonretryable";

export interface ExternalMutationEvidence {
	toolId?: string;
	integrationId?: string;
	operation?: string;
	failed?: boolean;
	succeeded?: boolean;
}

/** Parent-supervisor evidence about how a worker failure happened. */
export interface RunFailureMetadata {
	phase?: "launch" | "startup" | "running" | "settled" | "interrupted" | string;
	launchError?: boolean;
	spawnError?: boolean;
	sawToolExecution?: boolean;
	hasSideEffect?: boolean;
	ambiguous?: boolean;
	exitCode?: number | null;
	signal?: string | null;
	stopReason?: string;
	aborted?: boolean;
	maxTurnsExceeded?: boolean;
	externalMutation?: ExternalMutationEvidence;
	policyRejection?: StructuredRejection | Record<string, unknown>;
	authorizationDenied?: boolean;
	rejection?: StructuredRejection | Record<string, unknown>;
	errorCode?: string;
}

export interface WorkerFailureEvidence {
	status?: string;
	error?: string;
	output?: string;
	stopReason?: string;
	cancelled?: boolean;
	failure?: RunFailureMetadata;
	rejection?: StructuredRejection | Record<string, unknown>;
	operation?: {
		toolId?: string;
		integrationId?: string;
		operation?: string;
		externalMutation?: boolean;
	};
}

export interface WorkerFailureClassification {
	contractVersion: typeof WORKER_RECOVERY_CONTRACT_VERSION;
	kind: WorkerFailureKind;
	retryable: boolean;
	takeoverAllowed: boolean;
	reason: string;
	remedy: string;
	equivalenceKey: string;
}

export interface ParentTakeoverState {
	status: "offered" | "denied" | "approved" | "executed" | "failed";
	idempotencyKey: string;
	at: number;
	reason?: string;
	output?: string;
}

export interface RecoveryRecord {
	classification?: WorkerFailureClassification;
	takeover?: ParentTakeoverState;
}

export interface RunRecoveryState extends RecoveryRecord {
	operationId: string;
	taskId: string;
	attempt: number;
	retryLimit: number;
	parentRunId?: string;
}

export interface ParentTakeoverRequest {
	contractVersion: typeof WORKER_RECOVERY_CONTRACT_VERSION;
	idempotencyKey: string;
	parentSessionId: string;
	planId?: string;
	stepId?: string;
	runId: string;
	workerId?: string;
	operationId: string;
	taskId: string;
	repoId: string;
	role?: string;
	mode: AuthorizationContext["mode"];
	modeSource?: AuthorizationContext["modeSource"];
	task: string;
	cwd: string;
	provider: string;
	model: string;
	thinking: string;
	handoff: string;
	trusted: boolean;
	tools: string[];
	skills?: string[];
	eligibleSkills?: string[];
	capabilities: string[];
	maxTurns?: number;
	source?: string;
	failure: {
		kind: WorkerFailureKind;
		equivalenceKey: string;
		attempts: number;
		maxAttempts: number;
		reason: string;
		remedy: string;
	};
}

export interface ParentTakeoverResult {
	executed: boolean;
	/** The approved request was handed to the parent run; completion is still pending. */
	delivered?: boolean;
	output?: string;
	error?: string;
}

export type ParentTakeoverHandler = (
	request: ParentTakeoverRequest,
) => Promise<ParentTakeoverResult> | ParentTakeoverResult;

const JIRA_WRITE_TOOLS = new Set([
	"jira_add_comment",
	"jira_transition_issue",
	"jira_create_issue",
	"jira_update_issue",
]);

const AUTH_DENIAL_CODES = new Set([
	"approval-denied",
	"approval-invalid",
	"approval-stale",
	"authorization-denied",
	"context-invalid",
	"denied",
	"grant-consumed",
	"input-invalid",
	"mode-denied",
	"permission-denied",
	"role-denied",
	"workflow-denied",
	"worker-denied",
]);

const AUTH_SOURCES = new Set(["permission", "role", "mode", "workflow", "worker", "integration"]);
const POLICY_CODES = new Set(["worker-policy-stale", "worker-policy-unavailable", "worker-policy-invalid"]);
const LAUNCH_ERROR_CODES = new Set(["EAGAIN", "EACCES", "ECONNREFUSED", "ECONNRESET", "EMFILE", "ENFILE", "ENOENT", "ETIMEDOUT"]);

function digest(value: string): string {
	return createHash("sha256").update(value).digest("hex");
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function safeText(value: unknown, max = 4096): string {
	if (typeof value !== "string") return "";
	return redactSecrets(value).trim().slice(0, max);
}

function safeStringList(value: unknown): string[] {
	if (!Array.isArray(value)) return [];
	return [
		...new Set(
			value
				.filter((entry): entry is string => typeof entry === "string")
				.map((entry) => redactSecrets(entry).trim())
				.filter(Boolean),
		),
	];
}

function isJiraWriteTool(toolId: string | undefined): boolean {
	return Boolean(toolId && JIRA_WRITE_TOOLS.has(toolId.trim().toLowerCase()));
}

function isExternalMutationOperation(
	toolId: string | undefined,
	integrationId: string | undefined,
	operation: string | undefined,
	declared: boolean | undefined,
): boolean {
	if (declared === true) return true;
	if (isJiraWriteTool(toolId)) return true;
	if (toolId && /^mcp__/i.test(toolId)) return true;
	if (operation && /(?:^|:)external:mutate(?::|$)/i.test(operation)) return true;
	if (integrationId && /^jira$/i.test(integrationId) && operation && /write|mutat|comment|transition|create|update/i.test(operation)) {
		return true;
	}
	return false;
}

function structuredFields(value: unknown): { code?: string; source?: string; decidedBy?: string; retryable?: boolean } {
	if (!isRecord(value)) return {};
	const code = typeof value.code === "string" ? value.code.toLowerCase() : undefined;
	const source = typeof value.source === "string" ? value.source.toLowerCase() : undefined;
	const decidedBy = typeof value.decidedBy === "string" ? value.decidedBy.toLowerCase() : undefined;
	const retryable = typeof value.retryable === "boolean" ? value.retryable : undefined;
	return { code, source, decidedBy, retryable };
}

function textStructuredFields(text: string): { code?: string; source?: string } {
	const code = /\bcode=([A-Za-z0-9:._-]+)/i.exec(text)?.[1]?.toLowerCase();
	const source = /\bsource=([A-Za-z0-9:._-]+)/i.exec(text)?.[1]?.toLowerCase();
	return { ...(code ? { code } : {}), ...(source ? { source } : {}) };
}

function resultClassification(
	kind: WorkerFailureKind,
	reason: string,
	remedy: string,
	identity: { code?: string; source?: string; operation?: string; toolId?: string; integrationId?: string },
): WorkerFailureClassification {
	const retryable = kind === "launch-unavailable";
	const takeoverAllowed = retryable;
	const equivalenceKey = `failure:${digest(
		JSON.stringify({
			kind,
			code: identity.code ?? "",
			source: identity.source ?? "",
			operation: identity.operation ?? "",
			toolId: identity.toolId ?? "",
			integrationId: identity.integrationId ?? "",
		}),
	).slice(0, 32)}`;
	return {
		contractVersion: WORKER_RECOVERY_CONTRACT_VERSION,
		kind,
		retryable,
		takeoverAllowed,
		reason: safeText(reason, 1024) || kind,
		remedy: safeText(remedy, 1024),
		equivalenceKey,
	};
}

/**
 * Classify one worker failure from trusted supervisor evidence and sanitized
 * failure text. Unknown evidence is nonretryable by default; there is no
 * default retry.
 */
export function classifyWorkerFailure(evidence: WorkerFailureEvidence): WorkerFailureClassification {
	const failure = evidence.failure ?? {};
	const errorText = safeText([evidence.error, evidence.output, evidence.stopReason].filter(Boolean).join("\n"));
	const failureText = safeText(
		[
			evidence.error,
			evidence.output,
			evidence.failure?.stopReason,
			isRecord(evidence.failure?.policyRejection) ? JSON.stringify(evidence.failure.policyRejection) : "",
			isRecord(evidence.failure?.rejection) ? JSON.stringify(evidence.failure.rejection) : "",
			isRecord(evidence.rejection) ? JSON.stringify(evidence.rejection) : "",
		]
			.filter(Boolean)
			.join("\n"),
	);
	const structured = structuredFields(failure.rejection ?? evidence.rejection ?? failure.policyRejection);
	const parsed = textStructuredFields(failureText);
	const code = (structured.code ?? failure.errorCode ?? parsed.code ?? "").toLowerCase();
	const source = (structured.source ?? parsed.source ?? "").toLowerCase();
	const operation = evidence.operation?.operation ?? failure.externalMutation?.operation;
	const toolId = evidence.operation?.toolId ?? failure.externalMutation?.toolId;
	const integrationId = evidence.operation?.integrationId ?? failure.externalMutation?.integrationId;
	const identity = { ...(code ? { code } : {}), ...(source ? { source } : {}), ...(operation ? { operation } : {}), ...(toolId ? { toolId } : {}), ...(integrationId ? { integrationId } : {}) };

	if (
		evidence.cancelled === true ||
		evidence.status === "cancelled" ||
		failure.aborted === true ||
		failure.stopReason === "aborted" ||
		evidence.stopReason === "aborted" ||
		/\b(?:cancell?ed|aborted by user|user (?:cancel|cancell?ed|abort))\b/i.test(errorText)
	) {
		return resultClassification(
			"cancelled",
			"The worker operation was cancelled; it is not retried or rerouted.",
			"Start a new explicitly scoped operation if the user still wants it done.",
			identity,
		);
	}

	if (
		code === "hard-denied" ||
		code.startsWith("host:") ||
		source === "host" ||
		/\b(?:hard-denied|hard-host|host integrity|host:[A-Za-z0-9._/-]+)\b/i.test(failureText)
	) {
		return resultClassification(
			"hard-host-block",
			"The worker operation hit a hard host protection; it is never retried or overridden.",
			"Choose a different exact operation; hard-host protections cannot be approved or retried.",
			identity,
		);
	}

	if (
		POLICY_CODES.has(code) ||
		code.startsWith("worker-policy-") ||
		failure.policyRejection !== undefined ||
		/\b(?:worker-policy-(?:stale|unavailable|invalid)|worker policy channel unavailable|stale worker policy|policy channel unavailable)\b/i.test(failureText)
	) {
		return resultClassification(
			"policy-stale",
			"The worker policy channel was stale or disconnected; capability execution failed closed.",
			"Reconnect the worker to its trusted parent policy channel, apply a valid policy update, and start a new explicitly authorized operation.",
			identity,
		);
	}

	if (
		failure.authorizationDenied === true ||
		AUTH_DENIAL_CODES.has(code) ||
		(code === "policy-invalid" && source !== "worker") ||
		AUTH_SOURCES.has(source) ||
		/\b(?:permission-denied|approval-denied|role-denied|mode-denied|workflow-denied|worker grant denied|authorization denied|blocked by (?:policy|workflow)|grant-consumed|source=(?:permission|role|mode|workflow|worker|integration))\b/i.test(failureText)
	) {
		return resultClassification(
			"authorization-denied",
			"The worker operation was denied by central authorization or an explicit user choice; it is not retried or rerouted.",
			"Review the exact denial remedy with /permissions or request a fresh, explicitly scoped operation.",
			identity,
		);
	}

	const externalMutation =
		isExternalMutationOperation(toolId, integrationId, operation, evidence.operation?.externalMutation) ||
		Boolean(failure.externalMutation) ||
		(safeText(`${evidence.error ?? ""}\n${evidence.output ?? ""}`).match(/\b(jira_add_comment|jira_transition_issue|jira_create_issue|jira_update_issue|external:mutate)\b/i) !== null &&
			/\b(?:ambiguous|uncertain|unknown outcome|outcome unknown|timed? ?out|timeout|econnreset|connection reset|socket hang up|may have|after (?:the )?(?:request|write|send)|partial)\b/i.test(failureText));
	const ambiguousText =
		failure.ambiguous === true ||
		/\b(?:ambiguous|uncertain|unknown outcome|outcome unknown|timed? ?out|timeout|econnreset|econnaborted|connection reset|socket hang up|network error|may have (?:been )?(?:applied|succeeded|executed|sent)|after (?:the )?(?:request|write|send)|partial(?:ly)?)\b/i.test(failureText);
	if (externalMutation && (ambiguousText || failure.externalMutation !== undefined || failure.sawToolExecution === true || isJiraWriteTool(toolId))) {
		return resultClassification(
			"ambiguous-external-mutation",
			"The external mutation may have partially succeeded; retrying or rerouting could duplicate a side effect.",
			"Verify the external system state manually before starting a new explicitly scoped operation.",
			identity,
		);
	}

	const transientCode = code.toUpperCase();
	const launchSignal =
		failure.launchError === true ||
		failure.spawnError === true ||
		LAUNCH_ERROR_CODES.has(transientCode) ||
		((failure.phase === "launch" || failure.phase === "startup") &&
			((failure.exitCode !== null && failure.exitCode !== undefined && failure.exitCode !== 0) ||
				Boolean(failure.signal) ||
				/\b(?:spawn|eagain|eacces|emfile|enfile|econnrefused|etimedout|unavailable|failed to launch|launch failed|exited before settling|rpc child exited|stdin is closed|epipe)\b/i.test(failureText))) ||
		(failure.sawToolExecution !== true &&
			/\b(?:spawn [A-Za-z0-9_-]*(?:ENOENT|EAGAIN|EACCES|EMFILE|ENFILE|ETIMEDOUT)|worker unavailable|launch unavailable|failed to launch worker|rpc child exited before settling|exited before settling|failed to spawn)\b/i.test(failureText));
	const settledOutcome = failure.phase === "settled" || evidence.stopReason === "error" || failure.stopReason === "error" || failure.maxTurnsExceeded === true;
	if (launchSignal && !settledOutcome && failure.sawToolExecution !== true && failure.hasSideEffect !== true && !externalMutation) {
		return resultClassification(
			"launch-unavailable",
			"The worker was unavailable before any tool execution; bounded launch/unavailability recovery may apply.",
			"Retry the same operation within the configured attempt bound, then ask the user before any parent takeover.",
			identity,
		);
	}

	return resultClassification(
		"nonretryable",
		"The worker failure is not explicitly classified retryable; it is not automatically retried or rerouted.",
		"Inspect the failure, preserve the original scope, and start a new explicitly authorized operation if appropriate.",
		identity,
	);
}

export function workerRecoveryIdempotencyKey(input: {
	parentSessionId: string;
	operationId: string;
	equivalenceKey: string;
	planId?: string;
}): string {
	const safeOperation = input.operationId.replace(/[^A-Za-z0-9._:/-]/g, "_").slice(0, 120) || "operation";
	return `takeover:${safeOperation}:${digest(
		JSON.stringify({
			parentSessionId: input.parentSessionId,
			operationId: input.operationId,
			...(input.planId ? { planId: input.planId } : {}),
			equivalenceKey: input.equivalenceKey,
		}),
	).slice(0, 24)}`;
}

/** Build a frozen, redacted request that carries only the original operation scope. */
export function buildParentTakeoverRequest(input: ParentTakeoverRequest): ParentTakeoverRequest {
	const request: ParentTakeoverRequest = {
		contractVersion: WORKER_RECOVERY_CONTRACT_VERSION,
		idempotencyKey: input.idempotencyKey,
		parentSessionId: input.parentSessionId,
		...(input.planId ? { planId: input.planId } : {}),
		...(input.stepId ? { stepId: input.stepId } : {}),
		runId: input.runId,
		...(input.workerId ? { workerId: input.workerId } : {}),
		operationId: input.operationId,
		taskId: input.taskId,
		repoId: input.repoId,
		...(input.role ? { role: input.role } : {}),
		mode: input.mode,
		...(input.modeSource ? { modeSource: input.modeSource } : {}),
		task: safeText(input.task, 8192),
		cwd: safeText(input.cwd, 2048),
		provider: safeText(input.provider, 512),
		model: safeText(input.model, 512),
		thinking: safeText(input.thinking, 64),
		handoff: safeText(input.handoff, 64),
		trusted: input.trusted === true,
		tools: safeStringList(input.tools),
		...(input.skills ? { skills: safeStringList(input.skills) } : {}),
		...(input.eligibleSkills ? { eligibleSkills: safeStringList(input.eligibleSkills) } : {}),
		capabilities: safeStringList(input.capabilities),
		...(input.maxTurns !== undefined ? { maxTurns: input.maxTurns } : {}),
		...(input.source ? { source: safeText(input.source, 512) } : {}),
		failure: {
			kind: input.failure.kind,
			equivalenceKey: input.failure.equivalenceKey,
			attempts: input.failure.attempts,
			maxAttempts: input.failure.maxAttempts,
			reason: safeText(input.failure.reason, 1024),
			remedy: safeText(input.failure.remedy, 1024),
		},
	};
	return Object.freeze(request);
}
