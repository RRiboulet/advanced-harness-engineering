/**
 * Central UCE-01 authorization dispatch. Classifiers describe operations; this
 * engine alone combines them with exact rules and explicit approval. Invocation
 * bodies and skill instructions never enter decision records or grant authority.
 */

import {
	CapabilityRegistry,
	type ExactId,
	type OperationClass,
	type OperationClassification,
} from "./capability-registry.ts";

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

export const AUTHORIZATION_CONTRACT_VERSION = 1 as const;

export interface AuthorizationContext {
	sessionId: ExactId;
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
	repoId: ExactId;
	workerId?: ExactId;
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
}

export interface AuthorizationApproval {
	allowed: boolean;
	/** Exact user-approval record ID, never a credential or invocation body. */
	ruleId: ExactId;
}

export interface AuthorizeOptions {
	rules?: readonly PermissionRule[];
	approval?: AuthorizationApproval;
}

export interface DispatchRequest {
	context: AuthorizationContext;
	operation: ExactId;
	rules?: readonly PermissionRule[];
	approve?: (decision: AuthorizationDecision) => Promise<AuthorizationApproval> | AuthorizationApproval;
	execute: () => Promise<unknown> | unknown;
	/** Untrusted skill text is accepted at this seam only to prove it is ignored. */
	skillInstructions?: string;
}

export interface DispatchResult {
	decision: AuthorizationDecision;
	executed: boolean;
	result?: unknown;
}

export interface AuthorizationEngineOptions {
	onDecision?: (decision: AuthorizationDecision) => void;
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
		const decisionContext = clone({ ...context, catalogVersion: this.registry.catalogVersion });
		const registered = this.registry.classificationsFor(operation);
		const classifications: OperationClassification[] =
			registered.length > 0
				? registered.map(clone)
				: [
						{
							operation,
							class: "unknown",
							capabilities: [],
							source: "central-registry",
							readOnlyDeclarationTrusted: false,
							equivalenceKey: `unknown:${operation}`,
						},
					];
		const operationClass = classifications.reduce<OperationClass>(
			(strictest, classification) =>
				CLASS_RANK[classification.class] > CLASS_RANK[strictest] ? classification.class : strictest,
			"ordinary",
		);
		const capabilities = new Set(classifications.flatMap((classification) => classification.capabilities));
		const applicable = (options.rules ?? []).filter((rule) => {
			if (rule.repoId !== decisionContext.repoId) return false;
			if (rule.capabilityId && !capabilities.has(rule.capabilityId)) return false;
			if (rule.toolId && rule.toolId !== decisionContext.toolId) return false;
			if (rule.integrationId && rule.integrationId !== decisionContext.integrationId) return false;
			if (rule.workerId && rule.workerId !== decisionContext.workerId) return false;
			return true;
		});
		const matchedRuleIds = uniqueSorted([
			...applicable.map((rule) => rule.id),
			...(options.approval ? [options.approval.ruleId] : []),
		]);
		const equivalenceKey = classifications.map((classification) => classification.equivalenceKey).sort().join("+");
		const deny = applicable.find((rule) => rule.effect === "deny");
		let rejection: StructuredRejection | undefined;

		if (operationClass === "hard-denied") {
			rejection = {
				contractVersion: AUTHORIZATION_CONTRACT_VERSION,
				code: "hard-denied",
				source: "host",
				decidedBy: "default",
				retryable: false,
				remedy: "Do not retry this operation; ask the user to choose a different exact operation.",
				equivalenceKey,
			};
		} else if (deny) {
			rejection = {
				contractVersion: AUTHORIZATION_CONTRACT_VERSION,
				code: "permission-denied",
				source: "permission",
				decidedBy: deny.scope,
				retryable: false,
				remedy: "Ask the user to review the exact deny with /permissions; approval cannot override it.",
				equivalenceKey,
			};
		} else if (operationClass === "sensitive" || operationClass === "unknown") {
			if (!options.approval) {
				rejection = {
					contractVersion: AUTHORIZATION_CONTRACT_VERSION,
					code: "approval-required",
					source: "permission",
					decidedBy: "default",
					retryable: true,
					remedy: `Approve the exact ${operation} operation for ${decisionContext.repoId} through the user-only authorization prompt.`,
					equivalenceKey,
				};
			} else if (!options.approval.allowed) {
				rejection = {
					contractVersion: AUTHORIZATION_CONTRACT_VERSION,
					code: "approval-denied",
					source: "permission",
					decidedBy: "session",
					retryable: false,
					remedy: "Ask the user to approve the exact operation and scope before retrying.",
					equivalenceKey,
				};
			}
		}

		return this.record({
			contractVersion: AUTHORIZATION_CONTRACT_VERSION,
			allowed: rejection === undefined,
			operationClass,
			context: decisionContext,
			classifications: clone(classifications),
			matchedRuleIds,
			...(rejection ? { rejection } : {}),
		});
	}

	async dispatch(request: DispatchRequest): Promise<DispatchResult> {
		let decision = this.authorize(request.context, request.operation, { rules: request.rules });
		if (decision.rejection?.code === "approval-required" && request.approve) {
			let approval: AuthorizationApproval;
			try {
				approval = await request.approve(clone(decision));
			} catch {
				approval = { allowed: false, ruleId: "approval:unavailable" };
			}
			decision = this.authorize(request.context, request.operation, {
				rules: request.rules,
				approval,
			});
		}
		// Deliberately do not inspect request.skillInstructions or execution inputs:
		// neither can create a rule, catalog entry, approval, or grant.
		if (!decision.allowed) return { decision, executed: false };
		const result = await request.execute();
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
