/**
 * UCE-05 structured rejection presentation and duplicate suppression.
 *
 * The central authorization engine decides allow/deny; this module only
 * formats/persists the structured rejection and suppresses equivalent
 * nonretryable attempts within the same workflow/repo/operation scope. It never
 * retries, reroutes, or changes an authorization decision.
 */

import { createHash } from "node:crypto";

import { redactSecrets } from "./advisor.ts";
import type { AuthorizationContext, AuthorizationDecision, OperationClass, StructuredRejection } from "./authorization.ts";

export const REJECTION_LOG_ENTRY_TYPE = "orchestrator-authorization-rejection";
export const REJECTION_PRESENTATION_VERSION = 1 as const;

export interface RejectionRecord {
	version: typeof REJECTION_PRESENTATION_VERSION;
	action: "visible" | "suppressed";
	at: number;
	scopeKey: string;
	code: string;
	source: StructuredRejection["source"];
	decidedBy: StructuredRejection["decidedBy"];
	retryable: boolean;
	remedy: string;
	equivalenceKey: string;
	suppressionCount: number;
	actor: AuthorizationContext["actor"];
	repoId: string;
	role: string;
	mode: AuthorizationContext["mode"];
	workerId?: string;
	toolId: string;
	integrationId: string;
	operationClass: OperationClass;
	policyVersion: number;
	catalogVersion: number;
	matchedRuleIds: readonly string[];
	reason: string;
}

export interface RejectionPresentation {
	visible: boolean;
	suppressed: boolean;
	suppressionCount: number;
	record: RejectionRecord;
	reason: string;
}

export interface RejectionSuppressorOptions {
	now?: () => number;
	maxLogEntries?: number;
	onRecord?: (record: RejectionRecord) => void;
}

export interface RejectionSuppressor {
	present(decision: AuthorizationDecision): RejectionPresentation;
	getLog(): readonly RejectionRecord[];
	getSuppressionCount(equivalenceKey: string): number;
}

function digest(value: string): string {
	return createHash("sha256").update(value).digest("hex");
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

const SOURCES = new Set(["permission", "role", "mode", "workflow", "integration", "host", "worker"]);
const DECIDERS = new Set(["session", "repo", "global", "default", "integration"]);

function safeField(value: unknown, fallback: string): string {
	return typeof value === "string" && value.trim() ? redactSecrets(value).slice(0, 512) : fallback;
}

function normalizeRejection(decision: AuthorizationDecision): StructuredRejection {
	const rejection = decision.rejection;
	const code = safeField(rejection?.code, "authorization-denied");
	const source =
		rejection && SOURCES.has(rejection.source) ? rejection.source : "permission";
	const decidedBy =
		rejection && DECIDERS.has(rejection.decidedBy) ? rejection.decidedBy : "default";
	const equivalenceKey = safeField(
		rejection?.equivalenceKey,
		`rejection:${digest(JSON.stringify({ code, source, decidedBy }))}`,
	);
	const remedy = safeField(
		rejection?.remedy,
		"The central authorization engine denied this operation; ask the user to review the exact scope with /permissions.",
	);
	return {
		contractVersion: rejection?.contractVersion ?? 2,
		code,
		source,
		decidedBy,
		retryable: rejection?.retryable === true,
		remedy,
		equivalenceKey,
	};
}

/** Stable scope excludes volatile call/run/execution IDs. */
function suppressionScope(decision: AuthorizationDecision, rejection: StructuredRejection): string {
	const context = decision.context;
	return `reject-scope:${digest(
		JSON.stringify({
			sessionId: context.sessionId,
			actor: context.actor,
			workerId: context.workerId ?? "",
			repoId: context.repoId,
			role: context.role,
			mode: context.mode,
			toolId: context.toolId,
			integrationId: context.integrationId,
			operationClass: decision.operationClass,
			code: rejection.code,
			source: rejection.source,
			decidedBy: rejection.decidedBy,
			equivalenceKey: rejection.equivalenceKey,
			policyVersion: context.policyVersion,
			catalogVersion: context.catalogVersion,
		}),
	)}`;
}

function formatReason(
	record: Omit<RejectionRecord, "reason" | "version" | "at" | "scopeKey">,
): string {
	const structured =
		`source=${record.source} decidedBy=${record.decidedBy} retryable=${record.retryable} ` +
		`equivalenceKey=${record.equivalenceKey} policyVersion=${record.policyVersion} catalogVersion=${record.catalogVersion}`;
	const prefix = `${record.actor}:${record.code}`;
	if (record.action === "suppressed") {
		return redactSecrets(
			`${prefix}: duplicate nonretryable rejection suppressed ` +
				`(suppressionCount=${record.suppressionCount}, ${structured}) — ${record.remedy}`,
		);
	}
	return redactSecrets(`${prefix}: ${structured} — ${record.remedy}`);
}

export function createRejectionSuppressor(options: RejectionSuppressorOptions = {}): RejectionSuppressor {
	const now = options.now ?? Date.now;
	const maxLogEntries = Math.max(1, options.maxLogEntries ?? 512);
	const log: RejectionRecord[] = [];
	const visibleByScope = new Map<string, RejectionRecord>();
	const suppressionByScope = new Map<string, number>();

	const recordEvent = (record: RejectionRecord): void => {
		log.push(record);
		if (log.length > maxLogEntries) log.splice(0, log.length - maxLogEntries);
		try {
			options.onRecord?.(structuredClone(record));
		} catch {
			// Persistence is diagnostic and never changes the authorization decision.
		}
	};

	const present = (decision: AuthorizationDecision): RejectionPresentation => {
		const rejection = normalizeRejection(decision);
		const context = decision.context;
		const scopeKey = suppressionScope(decision, rejection);
		const prior = visibleByScope.get(scopeKey);
		const eligibleForSuppression = rejection.retryable === false && prior !== undefined;
		const suppressionCount = eligibleForSuppression
			? (suppressionByScope.get(scopeKey) ?? 0) + 1
			: 0;
		const action: RejectionRecord["action"] = eligibleForSuppression ? "suppressed" : "visible";
		const base = {
			version: REJECTION_PRESENTATION_VERSION,
			action,
			scopeKey,
			code: rejection.code,
			source: rejection.source,
			decidedBy: rejection.decidedBy,
			retryable: rejection.retryable,
			remedy: rejection.remedy,
			equivalenceKey: rejection.equivalenceKey,
			suppressionCount,
			actor: context.actor,
			repoId: context.repoId,
			role: context.role,
			mode: context.mode,
			...(context.workerId ? { workerId: context.workerId } : {}),
			toolId: context.toolId,
			integrationId: context.integrationId,
			operationClass: decision.operationClass,
			policyVersion: context.policyVersion,
			catalogVersion: context.catalogVersion,
			matchedRuleIds: [...decision.matchedRuleIds].sort(),
		};
		const record: RejectionRecord = {
			...base,
			at: now(),
			reason: formatReason(base),
		};
		if (eligibleForSuppression) {
			suppressionByScope.set(scopeKey, suppressionCount);
		} else if (!rejection.retryable) {
			visibleByScope.set(scopeKey, record);
			if (!suppressionByScope.has(scopeKey)) suppressionByScope.set(scopeKey, 0);
		}
		recordEvent(record);
		return {
			visible: action === "visible",
			suppressed: action === "suppressed",
			suppressionCount,
			record: structuredClone(record),
			reason: record.reason,
		};
	};

	return {
		present,
		getLog: () => structuredClone(log),
		getSuppressionCount: (equivalenceKey: string) =>
			[...visibleByScope.entries()]
				.filter(([, record]) => record.equivalenceKey === equivalenceKey)
				.reduce((max, [scope]) => Math.max(max, suppressionByScope.get(scope) ?? 0), 0),
	};
}

/** Normalize untrusted structured rejection fields before storing or displaying. */
export function normalizeStructuredRejection(
	value: unknown,
	fallback?: Partial<StructuredRejection>,
): StructuredRejection {
	const candidate = isRecord(value) ? value : {};
	const code = safeField(candidate.code, fallback?.code ?? "authorization-denied");
	const source = SOURCES.has(String(candidate.source))
		? (candidate.source as StructuredRejection["source"])
		: fallback?.source ?? "worker";
	const decidedBy = DECIDERS.has(String(candidate.decidedBy))
		? (candidate.decidedBy as StructuredRejection["decidedBy"])
		: fallback?.decidedBy ?? "default";
	const remedy = safeField(
		candidate.remedy,
		fallback?.remedy ??
			"Apply a valid trusted policy update before retrying capability execution.",
	);
	const equivalenceKey = safeField(
		candidate.equivalenceKey,
		fallback?.equivalenceKey ?? `rejection:${digest(JSON.stringify({ code, source, decidedBy }))}`,
	);
	return {
		contractVersion: candidate.contractVersion === 2 ? 2 : 2,
		code,
		source,
		decidedBy,
		retryable: candidate.retryable === true,
		remedy,
		equivalenceKey,
	};
}

export function emptyRejectionRecord(): RejectionRecord | undefined {
	return undefined;
}
