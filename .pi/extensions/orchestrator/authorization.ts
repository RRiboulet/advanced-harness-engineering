/**
 * Central UCE-01 authorization dispatch. Classifiers describe operations; this
 * engine alone combines them with exact rules and explicit approval. Invocation
 * bodies and skill instructions never enter decision records or grant authority.
 */

import { createHash } from "node:crypto";
import { serialize } from "node:v8";

import { redactSecrets } from "./advisor.ts";

import {
	CapabilityRegistry,
	isCanonicalExactId,
	type ExactId,
	type OperationClass,
	type OperationClassification,
} from "./capability-registry.ts";
import { evaluateExplicitModeCeiling } from "./execution-mode.ts";

export type {
	CapabilityCatalogSnapshot,
	CapabilityDescriptor,
	ExactId,
	IntegrationDescriptor,
	OperationClass,
	OperationClassification,
	RepoDescriptor,
	ToolDescriptor,
} from "./capability-registry.ts";

export const AUTHORIZATION_CONTRACT_VERSION = 2 as const;

export interface AuthorizationContext {
	sessionId: ExactId;
	/** Trusted parent launch identity for a worker; never accepted from tool input. */
	parentSessionId?: ExactId;
	executionId: ExactId;
	runId: ExactId;
	taskId: ExactId;
	repoId: ExactId;
	actor: "parent" | "worker";
	workerId?: ExactId;
	role: ExactId;
	mode: "auto" | "plan" | "implement" | "review";
	modeSource: "explicit" | "inferred" | "none";
	toolId: ExactId;
	integrationId: ExactId;
	parentToolCallId?: ExactId;
	policyVersion: number;
	catalogVersion: number;
}

export interface PermissionRule {
	id: ExactId;
	scope: "session" | "repo" | "global";
	effect: "allow" | "deny";
	duration: "once" | "session" | "persistent";
	capabilityId?: ExactId;
	toolId?: ExactId;
	integrationId?: ExactId;
	/** Trusted session allows are limited to the exact classified operation. */
	operation?: ExactId;
	repoId: ExactId;
	workerId?: ExactId;
	/** Optional trusted launch bindings for interactive once/session authority. */
	actor?: "parent" | "worker";
	sessionId?: ExactId;
	parentSessionId?: ExactId;
	runId?: ExactId;
	taskId?: ExactId;
	policyVersion?: number;
	grantScopeKey?: ExactId;
	invocationScopeKey?: ExactId;
	capabilityIds?: readonly ExactId[];
	createdBy: "user";
}

export interface StructuredRejection {
	contractVersion: typeof AUTHORIZATION_CONTRACT_VERSION;
	code: ExactId;
	source: "permission" | "role" | "mode" | "workflow" | "integration" | "host" | "worker";
	decidedBy: "session" | "repo" | "global" | "default" | "integration";
	retryable: boolean;
	remedy: string;
	equivalenceKey: ExactId;
}

export interface AuthorizationDecision {
	contractVersion: typeof AUTHORIZATION_CONTRACT_VERSION;
	allowed: boolean;
	operationClass: OperationClass;
	/** Secret-free binding to the exact operation and authorization context. */
	approvalScopeKey: ExactId;
	/** Stable authority scope: excludes volatile execution/call and policy versions. */
	grantScopeKey: ExactId;
	/** Stable once-only binding: grant scope plus the exact invocation digest. */
	invocationScopeKey: ExactId;
	context: AuthorizationContext;
	classifications: readonly OperationClassification[];
	matchedRuleIds: readonly ExactId[];
	rejection?: StructuredRejection;
}

export interface WorkerGrant {
	grantId: ExactId;
	parentSessionId: ExactId;
	workerId: ExactId;
	runId: ExactId;
	taskId: ExactId;
	repoId: ExactId;
	capabilities: readonly ExactId[];
	tools: readonly ExactId[];
	integrations: readonly ExactId[];
	policyVersion: number;
	duration: "once" | "session";
	/** Exact authority scope this grant response was issued for. */
	grantScopeKey?: ExactId;
	/** Exact invocation binding required for every worker grant response. */
	invocationScopeKey?: ExactId;
	/** Exact approval scope displayed for the issuing request. */
	approvalScopeKey?: ExactId;
	/** Exact per-prompt nonce binding for replay-resistant responses. */
	requestNonce?: ExactId;
}

export interface AuthorizationApproval {
	allowed: boolean;
	/** Exact user-approval record ID, never a credential or invocation body. */
	ruleId: ExactId;
	/** Must equal the approvalScopeKey shown to the user for this exact request. */
	scopeKey: ExactId;
}

export interface AuthorizeOptions {
	/** Caller-supplied restrictions only; allow entries are ignored to prevent self-grants. */
	rules?: readonly PermissionRule[];
	approval?: AuthorizationApproval;
	/** Exact validated invocation input; only its digest enters the approval scope. */
	input?: unknown;
	/** Set by the adaptation layer if the actual input could not be frozen. */
	inputValid?: boolean;
	/** Set false when a session reconstruction makes a pending response stale. */
	requestStillCurrent?: boolean;
	/** Consume matching once authority synchronously before allowing execution. */
	consumeApproval?: boolean;
	/** Raise the operation-class floor to unknown without hiding descriptor/classifier floors. */
	unknownOperationFloor?: boolean;
}

export interface TrustedIntegration {
	integrationId: ExactId;
	source: ExactId;
}

export interface DispatchRequest {
	context: AuthorizationContext;
	operation: ExactId;
	/** Exact invocation input, frozen before approval and passed to the trusted executor. */
	input?: unknown;
	/** Caller-supplied denies only; trusted allows come from the engine composition root. */
	rules?: readonly PermissionRule[];
	approve?: (decision: AuthorizationDecision) => Promise<AuthorizationApproval> | AuthorizationApproval;
	/** Trusted executor contract: use this immutable snapshot, not mutable ambient request state. */
	execute: (input: unknown) => Promise<unknown> | unknown;
	/** Untrusted skill text is accepted at this seam only to prove it is ignored. */
	skillInstructions?: string;
}

export interface DispatchResult {
	decision: AuthorizationDecision;
	executed: boolean;
	result?: unknown;
}

export interface AuthorizationCeiling {
	ruleId: ExactId;
	code: ExactId;
	source: StructuredRejection["source"];
	decidedBy: StructuredRejection["decidedBy"];
	retryable?: boolean;
	remedy: string;
	equivalenceKey?: ExactId;
}

/** A trusted file/version failure. The loader redacts paths before constructing remedies. */
export interface PolicyFileFailure extends AuthorizationCeiling {
	source: "permission";
	decidedBy: "session" | "repo" | "global";
	retryable: false;
}

export interface AuthorizationCeilingDetails {
	operation: ExactId;
	operationClass: OperationClass;
	capabilities: readonly ExactId[];
	toolId: ExactId;
	integrationId: ExactId;
	/** Exact frozen request input for trusted delegation/launch ceiling inspection only. */
	input?: unknown;
}

export interface AuthorizationEngineOptions {
	onDecision?: (decision: AuthorizationDecision) => void;
	/** Trusted policy-session rules for this request context. Never populated from dispatch/request input. */
	getTrustedRules?: (context: AuthorizationContext) => readonly PermissionRule[];
	/** Trusted role/mode/worker intersections for the normalized request context. */
	getTrustedCeilings?: (
		context: AuthorizationContext,
		details: AuthorizationCeilingDetails,
	) => readonly AuthorizationCeiling[];
	getTrustedIntegrations?: (context: AuthorizationContext) => readonly TrustedIntegration[];
	/** Trusted versioned-file failures for this request context; malformed policy never disappears from a decision. */
	getPolicyFailures?: (context: AuthorizationContext) => readonly PolicyFileFailure[];
	/** Trusted explicit execution-mode state; inferred task types never populate this seam. */
	getExecutionModePolicy?: (context: AuthorizationContext) => {
		cwd: string;
		planArtifactRoot: string;
		requestedPlanArtifacts: readonly string[];
	};
	/** Atomic trusted once consumption. Returns false when another call consumed/revoked it. */
	consumeTrustedRule?: (rule: PermissionRule, context: AuthorizationContext, operation: ExactId) => boolean;
}

export interface AuthorizationEngine {
	authorize(context: AuthorizationContext, operation: ExactId, options?: AuthorizeOptions): AuthorizationDecision;
	dispatch(request: DispatchRequest): Promise<DispatchResult>;
	getDecisions(): readonly AuthorizationDecision[];
}

const CLASS_RANK: Readonly<Record<OperationClass, number>> = {
	ordinary: 0,
	sensitive: 1,
	unknown: 2,
	"hard-denied": 3,
};

function clone<T>(value: T): T {
	return structuredClone(value);
}

function uniqueSorted(values: Iterable<string>): string[] {
	return [...new Set(values)].sort();
}

function digest(value: string): string {
	return createHash("sha256").update(value).digest("hex");
}

function invocationDigest(value: unknown): string {
	return createHash("sha256").update(serialize(value)).digest("hex");
}

/** Freeze the actual invocation object, including nested arrays and objects. */
export function freezeInvocationInput<T>(value: T): T {
	const seen = new WeakSet<object>();
	const visit = (current: unknown): void => {
		if (current === null || (typeof current !== "object" && typeof current !== "function")) return;
		const object = current as object;
		if (seen.has(object)) return;
		seen.add(object);
		for (const key of Reflect.ownKeys(object)) {
			const descriptor = Object.getOwnPropertyDescriptor(object, key);
			if (descriptor && "value" in descriptor) visit(descriptor.value);
		}
		Object.freeze(object);
	};
	visit(value);
	return value;
}

function safeRecordId(value: unknown, prefix: string): ExactId {
	return isCanonicalExactId(value) ? value : `${prefix}:${digest(typeof value === "string" ? value : String(value))}`;
}

function normalizeContext(context: AuthorizationContext, catalogVersion: number): { context: AuthorizationContext; valid: boolean } {
	const candidate = context as AuthorizationContext & Record<string, unknown>;
	const requiredIds = [
		candidate.sessionId,
		candidate.executionId,
		candidate.runId,
		candidate.taskId,
		candidate.repoId,
		candidate.role,
		candidate.toolId,
		candidate.integrationId,
	];
	const valid =
		requiredIds.every(isCanonicalExactId) &&
		(candidate.actor === "parent" || candidate.actor === "worker") &&
		(candidate.workerId === undefined || isCanonicalExactId(candidate.workerId)) &&
		(candidate.parentSessionId === undefined || isCanonicalExactId(candidate.parentSessionId)) &&
		(candidate.parentToolCallId === undefined || isCanonicalExactId(candidate.parentToolCallId)) &&
		["auto", "plan", "implement", "review"].includes(candidate.mode) &&
		["explicit", "inferred", "none"].includes(candidate.modeSource) &&
		Number.isSafeInteger(candidate.policyVersion) &&
		candidate.policyVersion >= 0;
	const mode = ["auto", "plan", "implement", "review"].includes(candidate.mode) ? candidate.mode : "auto";
	const modeSource = ["explicit", "inferred", "none"].includes(candidate.modeSource) ? candidate.modeSource : "none";
	return {
		valid,
		context: {
			sessionId: safeRecordId(candidate.sessionId, "session"),
			...(candidate.parentSessionId !== undefined
				? { parentSessionId: safeRecordId(candidate.parentSessionId, "session") }
				: {}),
			executionId: safeRecordId(candidate.executionId, "execution"),
			runId: safeRecordId(candidate.runId, "run"),
			taskId: safeRecordId(candidate.taskId, "task"),
			repoId: safeRecordId(candidate.repoId, "repo"),
			actor: candidate.actor === "parent" ? "parent" : "worker",
			...(candidate.workerId !== undefined ? { workerId: safeRecordId(candidate.workerId, "worker") } : {}),
			role: safeRecordId(candidate.role, "role"),
			mode,
			modeSource,
			toolId: safeRecordId(candidate.toolId, "tool"),
			integrationId: safeRecordId(candidate.integrationId, "integration"),
			...(candidate.parentToolCallId !== undefined
				? { parentToolCallId: safeRecordId(candidate.parentToolCallId, "call") }
				: {}),
			policyVersion: Number.isSafeInteger(candidate.policyVersion) && candidate.policyVersion >= 0 ? candidate.policyVersion : 0,
			catalogVersion,
		},
	};
}

const REJECTION_SOURCES = new Set(["permission", "role", "mode", "workflow", "integration", "host", "worker"]);
const REJECTION_DECIDERS = new Set(["session", "repo", "global", "default", "integration"]);

function normalizeCeiling(value: AuthorizationCeiling, policyFile: boolean): AuthorizationCeiling {
	const candidate = value as AuthorizationCeiling & Record<string, unknown>;
	const scope = candidate?.decidedBy;
	const valid =
		isCanonicalExactId(candidate?.ruleId) &&
		isCanonicalExactId(candidate?.code) &&
		REJECTION_SOURCES.has(candidate?.source) &&
		REJECTION_DECIDERS.has(candidate?.decidedBy) &&
		(candidate?.retryable === undefined || typeof candidate.retryable === "boolean") &&
		typeof candidate?.remedy === "string" &&
		candidate.remedy.trim().length > 0 &&
		candidate.remedy.length <= 2048 &&
		(candidate?.equivalenceKey === undefined || isCanonicalExactId(candidate.equivalenceKey)) &&
		(!policyFile ||
			(candidate.source === "permission" &&
				(candidate.decidedBy === "session" || candidate.decidedBy === "repo" || candidate.decidedBy === "global") &&
				candidate.retryable === false));
	if (valid) return { ...clone(candidate), remedy: redactSecrets(candidate.remedy) };
	return {
		ruleId: safeRecordId(candidate?.ruleId, policyFile ? "policy-file" : "ceiling"),
		code: policyFile ? "policy-invalid" : "ceiling-invalid",
		source: policyFile ? "permission" : "integration",
		decidedBy:
			policyFile && (scope === "session" || scope === "repo" || scope === "global") ? scope : "default",
		retryable: false,
		remedy: policyFile
			? "Repair the versioned policy file and reload a valid policy version before retrying."
			: "Provide a valid trusted role, mode, or worker ceiling before retrying.",
		equivalenceKey: policyFile ? "policy-file:invalid" : "ceiling:invalid",
	};
}

function validRule(rule: PermissionRule): boolean {
	return (
		isCanonicalExactId(rule?.id) &&
		isCanonicalExactId(rule.repoId) &&
		(rule.scope === "session" || rule.scope === "repo" || rule.scope === "global") &&
		(rule.effect === "allow" || rule.effect === "deny") &&
		(rule.duration === "once" || rule.duration === "session" || rule.duration === "persistent") &&
		rule.createdBy === "user" &&
		(rule.capabilityId === undefined || isCanonicalExactId(rule.capabilityId)) &&
		(rule.toolId === undefined || isCanonicalExactId(rule.toolId)) &&
		(rule.integrationId === undefined || isCanonicalExactId(rule.integrationId)) &&
		(rule.operation === undefined || isCanonicalExactId(rule.operation)) &&
		(rule.workerId === undefined || isCanonicalExactId(rule.workerId)) &&
		(rule.actor === undefined || rule.actor === "parent" || rule.actor === "worker") &&
		(rule.sessionId === undefined || isCanonicalExactId(rule.sessionId)) &&
		(rule.parentSessionId === undefined || isCanonicalExactId(rule.parentSessionId)) &&
		(rule.runId === undefined || isCanonicalExactId(rule.runId)) &&
		(rule.taskId === undefined || isCanonicalExactId(rule.taskId)) &&
		(rule.policyVersion === undefined || (Number.isSafeInteger(rule.policyVersion) && rule.policyVersion >= 0)) &&
		(rule.grantScopeKey === undefined || isCanonicalExactId(rule.grantScopeKey)) &&
		(rule.invocationScopeKey === undefined || isCanonicalExactId(rule.invocationScopeKey)) &&
		(rule.capabilityIds === undefined ||
			(Array.isArray(rule.capabilityIds) && rule.capabilityIds.every(isCanonicalExactId))) &&
		(rule.effect !== "allow" ||
			rule.duration !== "once" ||
			(rule.grantScopeKey !== undefined && rule.invocationScopeKey !== undefined))
	);
}

class CentralAuthorizationEngine implements AuthorizationEngine {
	private readonly decisions: AuthorizationDecision[] = [];
	private readonly registry: CapabilityRegistry;
	private readonly options: AuthorizationEngineOptions;

	constructor(registry: CapabilityRegistry, options: AuthorizationEngineOptions = {}) {
		this.registry = registry;
		this.options = options;
	}

	private record(decision: AuthorizationDecision): AuthorizationDecision {
		const stored = clone(decision);
		this.decisions.push(stored);
		try {
			this.options.onDecision?.(clone(stored));
		} catch {
			// A diagnostic spy is not an authorization input or a second decision path.
		}
		return clone(stored);
	}

	authorize(context: AuthorizationContext, operation: ExactId, options: AuthorizeOptions = {}): AuthorizationDecision {
		const normalized = normalizeContext(context, this.registry.catalogVersion);
		const decisionContext = normalized.context;
		let inputDigest = "none";
		let inputValid = options.inputValid !== false;
		if (!inputValid) {
			inputDigest = "invalid";
		} else if (Object.prototype.hasOwnProperty.call(options, "input")) {
			try {
				inputDigest = invocationDigest(options.input);
			} catch {
				inputValid = false;
				inputDigest = "invalid";
			}
		}
		const registered = this.registry.classificationsFor(operation, {
			toolId: decisionContext.toolId,
			integrationId: decisionContext.integrationId,
		});
		const needsUnknownFloor = registered.length === 0 || options.unknownOperationFloor === true;
		const classifications: OperationClassification[] = [
			...(needsUnknownFloor
				? [
						{
							operation: "unknown:operation",
							class: "unknown" as const,
							capabilities: [],
							source: "central-registry",
							readOnlyDeclarationTrusted: false,
							equivalenceKey: `unknown:${digest(operation)}`,
						},
					]
				: []),
			...registered.map(clone),
		];
		const trustedIntegrations = new Set(
			(this.options.getTrustedIntegrations?.(decisionContext) ?? [])
				.filter((entry) => entry && isCanonicalExactId(entry.integrationId))
				.map((entry) => entry.integrationId),
		);
		const integrationTrusted = trustedIntegrations.has(decisionContext.integrationId);
		const externalIntegration = decisionContext.integrationId !== "local";
		const effectiveClassifications: OperationClassification[] = classifications.map((entry) => {
			if (!externalIntegration || entry.class !== "ordinary") return entry;
			if (!integrationTrusted) {
				return { ...entry, class: "unknown", readOnlyDeclarationTrusted: false };
			}
			return { ...entry, readOnlyDeclarationTrusted: entry.readOnlyDeclarationTrusted && integrationTrusted };
		});
		const descriptorClasses: OperationClass[] = [];
		const tool = this.registry.getTool(decisionContext.toolId);
		const integration = this.registry.getIntegration(decisionContext.integrationId);
		if (tool) descriptorClasses.push(tool.defaultClass);
		if (integration && registered.length === 0) descriptorClasses.push(integration.defaultClass);
		for (const classification of effectiveClassifications) {
			for (const capability of classification.capabilities) {
				const descriptor = this.registry.getCapability(capability);
				if (descriptor) descriptorClasses.push(descriptor.defaultClass);
			}
		}
		const operationClass = [...effectiveClassifications.map((classification) => classification.class), ...descriptorClasses].reduce<OperationClass>(
			(strictest, classification) =>
				CLASS_RANK[classification] > CLASS_RANK[strictest] ? classification : strictest,
			"ordinary",
		);
		const capabilities = new Set(effectiveClassifications.flatMap((classification) => classification.capabilities));
		const candidateRules = [
			...(options.rules ?? []).filter((rule) => rule?.effect === "deny"),
			...(this.options.getTrustedRules?.(decisionContext) ?? []),
		];
		const classificationKeys = classifications.map((classification) => classification.equivalenceKey).sort();
		const equivalenceKey =
			classificationKeys.length === 1 ? classificationKeys[0]! : `combined:${digest(classificationKeys.join("+"))}`;
		const grantContext = { ...decisionContext };
		delete grantContext.executionId;
		delete grantContext.parentToolCallId;
		delete grantContext.policyVersion;
		delete grantContext.catalogVersion;
		const grantScopeKey = `grant:${digest(
			JSON.stringify({
				operation: digest(operation),
				context: grantContext,
				classifications: classificationKeys,
			}),
		)}`;
		const invocationScopeKey = `invocation:${digest(JSON.stringify({ grantScopeKey, inputDigest }))}`;
		const applicable = candidateRules.filter((rule) => {
			if (!validRule(rule)) return false;
			if (rule.repoId !== decisionContext.repoId) return false;
			if (rule.capabilityId && !capabilities.has(rule.capabilityId)) return false;
			if (rule.capabilityIds || rule.grantScopeKey) {
				const granted = new Set([...(rule.capabilityIds ?? []), ...(rule.capabilityId ? [rule.capabilityId] : [])]);
				if (![...capabilities].every((capability) => granted.has(capability))) return false;
			}
			if (rule.toolId && rule.toolId !== decisionContext.toolId) return false;
			if (rule.integrationId && rule.integrationId !== decisionContext.integrationId) return false;
			if (rule.operation && rule.operation !== operation) return false;
			if (rule.workerId && rule.workerId !== decisionContext.workerId) return false;
			if (rule.actor && rule.actor !== decisionContext.actor) return false;
			if (rule.sessionId && rule.sessionId !== decisionContext.sessionId) return false;
			if (rule.parentSessionId && rule.parentSessionId !== (decisionContext.parentSessionId ?? decisionContext.sessionId)) return false;
			if (rule.runId && rule.runId !== decisionContext.runId) return false;
			if (rule.taskId && rule.taskId !== decisionContext.taskId) return false;
			if (rule.policyVersion !== undefined && rule.policyVersion !== decisionContext.policyVersion) return false;
			if (rule.grantScopeKey && rule.grantScopeKey !== grantScopeKey) return false;
			if (rule.invocationScopeKey && rule.invocationScopeKey !== invocationScopeKey) return false;
			return true;
		});
		const approvalScopeKey = `approval:${digest(
			JSON.stringify({
				operation: digest(operation),
				context: decisionContext,
				classifications: classificationKeys,
				inputDigest,
			}),
		)}`;
		const approval = options.approval;
		const hasApproval = Object.prototype.hasOwnProperty.call(options, "approval");
		const approvalRecord = approval && typeof approval === "object" ? approval : undefined;
		const approvalAllowed =
			approvalRecord && typeof approvalRecord.allowed === "boolean" ? approvalRecord.allowed : undefined;
		const approvalRuleId =
			approvalRecord && isCanonicalExactId(approvalRecord.ruleId) ? approvalRecord.ruleId : undefined;
		const approvalScope =
			approvalRecord && isCanonicalExactId(approvalRecord.scopeKey) ? approvalRecord.scopeKey : undefined;
		const approvalValid =
			hasApproval && approvalAllowed !== undefined && approvalRuleId !== undefined && approvalScope === approvalScopeKey;
		const hasDetailsInput = Object.prototype.hasOwnProperty.call(options, "input");
		const trustedCeilings = (
			this.options.getTrustedCeilings?.(decisionContext, {
				operation,
				operationClass,
				capabilities: [...capabilities].sort(),
				toolId: decisionContext.toolId,
				integrationId: decisionContext.integrationId,
				...(hasDetailsInput ? { input: options.input } : {}),
			}) ?? []
		).map((ceiling) => normalizeCeiling(ceiling, false));
		const modePolicy = this.options.getExecutionModePolicy?.(decisionContext);
		const modeCeiling = evaluateExplicitModeCeiling({
			context: decisionContext,
			operation,
			operationClass,
			toolId: decisionContext.toolId,
			integrationId: decisionContext.integrationId,
			equivalenceKey,
			...(hasDetailsInput ? { input: options.input } : {}),
			cwd: modePolicy?.cwd ?? process.cwd(),
			planArtifactRoot: modePolicy?.planArtifactRoot ?? "docs/specs",
			requestedPlanArtifacts: modePolicy?.requestedPlanArtifacts ?? [],
		});
		if (modeCeiling) trustedCeilings.push(normalizeCeiling(modeCeiling, false));
		const policyFailures = (this.options.getPolicyFailures?.(decisionContext) ?? []).map((failure) =>
			normalizeCeiling(failure, true),
		);
		const matchedRuleIds = uniqueSorted([
			...applicable.map((rule) => rule.id),
			...trustedCeilings.map((ceiling) => ceiling.ruleId),
			...policyFailures.map((failure) => failure.ruleId),
			...(approvalValid && approvalRuleId ? [approvalRuleId] : []),
		]);
		const scopeRank = { session: 1, global: 2, repo: 3 } as const;
		const deny = applicable
			.filter((rule) => rule.effect === "deny")
			.sort((left, right) => scopeRank[right.scope] - scopeRank[left.scope] || left.id.localeCompare(right.id))[0];
		const exactAllow = applicable.some(
			(rule) =>
				rule.effect === "allow" &&
				((rule.scope === "session" && (rule.duration === "session" || rule.duration === "once")) ||
					(rule.scope === "global" && rule.duration === "persistent" && operationClass === "ordinary")),
		);
		let rejection: StructuredRejection | undefined;
		const reject = (
			code: ExactId,
			source: StructuredRejection["source"],
			decidedBy: StructuredRejection["decidedBy"],
			retryable: boolean,
			remedy: string,
		): void => {
			rejection = { contractVersion: AUTHORIZATION_CONTRACT_VERSION, code, source, decidedBy, retryable, remedy, equivalenceKey };
		};

		if (operationClass === "hard-denied") {
			reject(
				"hard-denied",
				"host",
				"default",
				false,
				"Do not retry this operation; ask the user to choose a different exact operation.",
			);
		} else if (!normalized.valid) {
			reject(
				"context-invalid",
				"integration",
				"default",
				false,
				"Provide a canonical, secret-free authorization context before retrying.",
			);
		} else if (!inputValid) {
			reject(
				"input-invalid",
				"integration",
				"default",
				false,
				"Provide the exact serializable invocation input as an immutable snapshot before retrying.",
			);
		} else if (policyFailures.length > 0) {
			const failure = [...policyFailures].sort((left, right) => left.ruleId.localeCompare(right.ruleId))[0]!;
			reject(
				failure.code,
				"permission",
				failure.decidedBy,
				false,
				failure.remedy,
			);
		} else if (trustedCeilings.length > 0) {
			const ceiling = [...trustedCeilings].sort((left, right) => left.ruleId.localeCompare(right.ruleId))[0]!;
			reject(
				ceiling.code,
				ceiling.source,
				ceiling.decidedBy,
				ceiling.retryable === true,
				ceiling.remedy,
			);
		} else if (deny) {
			reject(
				"permission-denied",
				"permission",
				deny.scope,
				false,
				"Ask the user to review the exact deny with /permissions; approval cannot override it.",
			);
		} else if (options.requestStillCurrent === false) {
			reject(
				"approval-stale",
				"permission",
				"session",
				false,
				"The session was reconstructed while approval was pending; review and approve the current request again.",
			);
		} else if (operationClass === "sensitive" || operationClass === "unknown") {
			// Explicit responses and malformed approvals take precedence over every session allow.
			if (hasApproval && !approvalValid) {
				reject(
					"approval-invalid",
					"permission",
					"session",
					false,
					"Ask the user to approve the exact operation and scope again; malformed or replayed approval was rejected.",
				);
			} else if (hasApproval && !approvalAllowed) {
				reject(
					"approval-denied",
					"permission",
					"session",
					false,
					"Ask the user to approve the exact operation and scope before retrying.",
				);
			} else if (!hasApproval && !exactAllow) {
				const activation = [
					this.registry.getTool(decisionContext.toolId)?.activation,
					this.registry.getIntegration(decisionContext.integrationId)?.activation,
					...[...capabilities].map((id) => this.registry.getCapability(id)?.activation),
				]
					.filter((line): line is string => typeof line === "string" && line.trim().length > 0);
				reject(
					"approval-required",
					"permission",
					"default",
					true,
					`Approve the exact displayed operation and repository scope through the user-only authorization prompt. ${activation.join(" ")}`.trim(),
				);
			}
		}

		const onceGrant = applicable.find((rule) => rule.effect === "allow" && rule.duration === "once");
		if (onceGrant && options.consumeApproval === true && rejection === undefined) {
			const consumed = this.options.consumeTrustedRule?.(clone(onceGrant), clone(decisionContext), operation) === true;
			if (!consumed) {
				reject(
					"grant-consumed",
					"permission",
					onceGrant.scope,
					false,
					"This once grant was already consumed or revoked; ask the user for a new exact approval.",
				);
			}
		}

		return this.record({
			contractVersion: AUTHORIZATION_CONTRACT_VERSION,
			allowed: rejection === undefined,
			operationClass,
			approvalScopeKey,
			grantScopeKey,
			invocationScopeKey,
			context: decisionContext,
			classifications: clone(effectiveClassifications),
			matchedRuleIds,
			...(rejection ? { rejection } : {}),
		});
	}

	async dispatch(request: DispatchRequest): Promise<DispatchResult> {
		// Capture every authority-bearing input before awaiting user interaction. The
		// executor receives this same frozen object; replacing request.input cannot
		// substitute different arguments after approval.
		const context = clone(request.context);
		const operation = request.operation;
		const rules = clone(request.rules ?? []);
		const approve = request.approve;
		const execute = request.execute;
		const input = request.input;
		const hasInput = Object.prototype.hasOwnProperty.call(request, "input");
		let inputValid = true;
		try {
			freezeInvocationInput(input);
		} catch {
			inputValid = false;
		}
		const options = (): AuthorizeOptions => ({
			rules,
			inputValid,
			consumeApproval: true,
			...(hasInput ? { input } : {}),
		});
		let decision = this.authorize(context, operation, options());
		if (decision.rejection?.code === "approval-required" && approve) {
			let approval: AuthorizationApproval;
			try {
				approval = await approve(clone(decision));
			} catch {
				approval = { allowed: false, ruleId: "approval:unavailable", scopeKey: decision.approvalScopeKey };
			}
			decision = this.authorize(context, operation, { ...options(), approval });
		}
		// Skill text never creates authority. Request drift is rejected by the frozen
		// snapshot and digest; a trusted executor must consume that snapshot directly.
		if (!decision.allowed) return { decision, executed: false };
		const result = await execute(input);
		return { decision, executed: true, result };
	}

	getDecisions(): readonly AuthorizationDecision[] {
		return clone(this.decisions);
	}
}

export function createAuthorizationEngine(
	registry: CapabilityRegistry,
	options: AuthorizationEngineOptions = {},
): AuthorizationEngine {
	return new CentralAuthorizationEngine(registry, options);
}
