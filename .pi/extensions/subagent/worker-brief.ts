/**
 * Minimal standalone worker briefs (UCE-10).
 *
 * Authority comes only from the protected launch record, WorkerGrant, role
 * ceiling, and selector/catalog inputs. Task text, workerInput, and inherited
 * transcripts are data: they are never consulted for grants or scope. Transcript
 * bytes remain in the existing handoff owner and are not copied into the brief.
 */

import { createHash } from "node:crypto";

import {
	redactSecrets,
	sanitizeStructuredValue,
	type AuthorizationContext,
	type CapabilityCatalogSnapshot,
	type ExactId,
	type WorkerGrant,
} from "../orchestrator/events.ts";

export const WORKER_BRIEF_CONTRACT_VERSION = 1 as const;
/** Bounded task text; large enough for the preserved `/review` rubric prompt. */
export const MAX_WORKER_BRIEF_TASK_CHARS = 16_000;

export type WorkerHandoffMode = "standalone" | "lineage" | "fork";
export type RoleOperationCeiling = "read-only" | "ordinary" | "sensitive";

export interface WorkerLaunchScope {
	parentSessionId: ExactId;
	workerId: ExactId;
	runId: ExactId;
	taskId: ExactId;
	repoId: ExactId;
}

export interface InheritanceJustification extends WorkerLaunchScope {
	justificationId: ExactId;
	recordedBy: "user";
	reason: string;
}

export interface WorkerBriefInput {
	task: string;
	/** Trusted launch record; must exactly match the protected grant. */
	launch: WorkerLaunchScope;
	artifactScope: readonly string[];
	roleId: ExactId;
	roleOperationCeiling: RoleOperationCeiling;
	mode: AuthorizationContext["mode"];
	catalog: CapabilityCatalogSnapshot;
	grant: WorkerGrant;
	/** Requested ceiling only; unlike grant.capabilities, this is not approval. */
	capabilityCeiling?: readonly ExactId[];
	/** Output of the eligible-skill selector, not worker-supplied authority. */
	eligibleSkills: readonly ExactId[];
	inputs: Record<string, unknown>;
	completionCriteria: readonly string[];
	verificationCriteria: readonly string[];
	handoff?: {
		mode: WorkerHandoffMode;
		/** Untrusted and deliberately not copied into the brief. */
		parentTranscript?: unknown;
		justification?: InheritanceJustification;
	};
	/** Untrusted worker-controlled data; deliberately ignored in full. */
	workerInput?: unknown;
}

export interface WorkerAuthorizationCeiling extends WorkerLaunchScope {
	grantId: ExactId;
	policyVersion: number;
	catalogVersion: number;
	duration: "once" | "session";
	capabilities: readonly ExactId[];
	/** Requested operations remain subject to approval; this never grants them. */
	capabilityCeiling: readonly ExactId[];
	tools: readonly ExactId[];
	integrations: readonly ExactId[];
	roleId: ExactId;
	roleOperationCeiling: RoleOperationCeiling;
	mode: AuthorizationContext["mode"];
}

export interface WorkerBrief {
	contractVersion: typeof WORKER_BRIEF_CONTRACT_VERSION;
	task: string;
	repoScope: { repoId: ExactId; artifactScope: readonly string[] };
	roleId: ExactId;
	roleOperationCeiling: RoleOperationCeiling;
	mode: AuthorizationContext["mode"];
	grantedCapabilities: readonly ExactId[];
	capabilityCeiling: readonly ExactId[];
	grantedTools: readonly ExactId[];
	grantedIntegrations: readonly ExactId[];
	eligibleSkills: readonly ExactId[];
	inputs: Record<string, unknown>;
	completionCriteria: readonly string[];
	verificationCriteria: readonly string[];
	authorizationCeiling: WorkerAuthorizationCeiling;
	inheritance: {
		mode: WorkerHandoffMode;
		transcriptHandling: "none" | "separate";
		justification?: InheritanceJustification;
	};
	authority: {
		source: "protected-worker-grant";
		briefGrants: false;
		transcriptGrants: false;
		workerInputIgnored: true;
	};
}

const REQUIRED_FIELDS = [
	"task",
	"launch",
	"artifactScope",
	"roleId",
	"roleOperationCeiling",
	"mode",
	"catalog",
	"grant",
	"eligibleSkills",
	"inputs",
	"completionCriteria",
	"verificationCriteria",
] as const;

const WORKER_SECRET_QUERY_KEY = String.raw`access|refresh|session|cookie|code|token|access[_-]?token|refresh[_-]?token|api[_-]?key|secret|password|authorization`;
const WORKER_SECRET_QUERY = new RegExp(`([?&](?:${WORKER_SECRET_QUERY_KEY})=)[^&#\\s]*`, "giu");

/** Candidate keys are validated by normalizedKey/isWorkerSecretKey below. */
const WORKER_ASSIGNMENT_CANDIDATE = /(?<![A-Za-z0-9_-])([A-Za-z0-9_-]+)(?=\\*["']?(\s*)([:=])(\s*))/giu;

function normalizedKey(key: string): string {
	return key.toLowerCase().replace(/[^a-z0-9]/gu, "");
}

/** Session/cookie and OAuth access/refresh values are never brief inputs. */
function isWorkerSecretKey(key: string): boolean {
	return /^(?:cookie|session|access|refresh)(?:cookie|token|key|secret|id)?$/u.test(normalizedKey(key));
}

/**
 * Reuse the shared assignment/JSON scanner for worker-only credential keys.
 * Renaming a key to a unique `*password` placeholder lets that scanner own
 * quoting, escaped JSON, and fail-closed boundaries; restore the key afterward.
 */
function redactWorkerText(value: string): string {
	const queryRedacted = value.replace(WORKER_SECRET_QUERY, "$1[redacted]");
	// A digest-scoped prefix avoids both collisions and adversarial repeated
	// prefix scans. It contains only regex-safe hexadecimal/underscore characters.
	const placeholderPrefix = `WORKERCONTEXT${createHash("sha256").update(queryRedacted).digest("hex")}_`;
	const originalKeys = new Map<string, string>();
	let placeholderIndex = 0;
	const rewritten = queryRedacted.replace(
		WORKER_ASSIGNMENT_CANDIDATE,
		(match: string, key: string, beforeSeparator: string, separator: string, whitespace: string, offset: number) => {
			if (!isWorkerSecretKey(key)) return match;
			const before = queryRedacted[offset - 1] ?? "";
			const after = queryRedacted[offset + key.length] ?? "";
			const quoted = before === '"' || before === "'" || after === '"' || after === "'";
			// Unquoted, compact session namespaces (session:fixture and
			// rule:session:…) are identifiers, not free-text assignments.
			if (
				normalizedKey(key) === "session" &&
				separator === ":" &&
				beforeSeparator === "" &&
				whitespace === "" &&
				!quoted
			) {
				return match;
			}
			const placeholder = `${placeholderPrefix}${placeholderIndex++}password`;
			originalKeys.set(placeholder, key);
			return placeholder;
		},
	);
	let redacted = redactSecrets(rewritten);
	if (originalKeys.size > 0) {
		redacted = redacted.replace(
			new RegExp(`${placeholderPrefix}\\d+password`, "gu"),
			(placeholder) => originalKeys.get(placeholder) ?? placeholder,
		);
	}
	return redacted;
}

/**
 * Last-mile worker-context sanitizer. In addition to the shared redactor, drop
 * ambient session/cookie/OAuth fields and redact their URL, free-text assignment,
 * and serialized forms. This is deliberately fail-closed: worker context is data,
 * not a place for credentials.
 */
export function sanitizeWorkerContext(value: unknown): unknown {
	const visit = (item: unknown, depth: number, seen: Set<object>): unknown => {
		if (typeof item === "string") return redactWorkerText(item);
		if (!item || typeof item !== "object") return item;
		if (depth >= 100) return "[depth-limited]";
		if (seen.has(item)) return "[circular]";
		seen.add(item);
		try {
			if (Array.isArray(item)) return item.map((entry) => visit(entry, depth + 1, seen));
			if (item instanceof Date) return item;
			const cleaned: Record<string, unknown> = {};
			for (const key of Object.keys(item)) {
				if (isWorkerSecretKey(key)) continue;
				cleaned[redactWorkerText(key)] = visit((item as Record<string, unknown>)[key], depth + 1, seen);
			}
			return cleaned;
		} finally {
			seen.delete(item);
		}
	};
	return sanitizeStructuredValue(visit(value, 0, new Set<object>()));
}

const AUTHORITY_INPUT_KEYS = new Set([
	"capabilities",
	"tools",
	"integrations",
	"skills",
	"eligibleskills",
	"repoid",
	"runid",
	"taskid",
	"workerid",
	"grant",
	"role",
	"roleid",
	"mode",
]);

function cleanText(value: unknown, field: string, maxLength = 4_000): string {
	if (typeof value !== "string") throw new Error(`Worker brief ${field} must be text`);
	const cleaned = redactWorkerText(value).trim();
	if (!cleaned) throw new Error(`Worker brief ${field} must be non-empty`);
	if (cleaned.length > maxLength) throw new Error(`Worker brief ${field} exceeds ${maxLength} characters`);
	return cleaned;
}

function cleanList(value: unknown, field: string, options: { nonEmpty?: boolean; max?: number } = {}): string[] {
	if (!Array.isArray(value)) throw new Error(`Worker brief ${field} must be an array`);
	if (options.nonEmpty && value.length === 0) throw new Error(`Worker brief ${field} must be non-empty`);
	const max = options.max ?? 64;
	if (value.length > max) throw new Error(`Worker brief ${field} exceeds ${max} entries`);
	return [
		...new Set(value.map((entry, index) => cleanText(entry, `${field}[${index}]`, 2_000))),
	];
}

function cleanLaunch(value: unknown): WorkerLaunchScope {
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Worker brief launch must be an object");
	const launch = value as Record<string, unknown>;
	return {
		parentSessionId: cleanText(launch.parentSessionId, "launch.parentSessionId", 512),
		workerId: cleanText(launch.workerId, "launch.workerId", 512),
		runId: cleanText(launch.runId, "launch.runId", 512),
		taskId: cleanText(launch.taskId, "launch.taskId", 512),
		repoId: cleanText(launch.repoId, "launch.repoId", 512),
	};
}

function validateGrantScope(launch: WorkerLaunchScope, grant: WorkerGrant): void {
	for (const field of ["parentSessionId", "workerId", "runId", "taskId", "repoId"] as const) {
		if (launch[field] !== grant[field]) throw new Error(`Worker grant scope mismatch: ${field}`);
	}
}

function registeredIds(catalog: CapabilityCatalogSnapshot, kind: "capabilities" | "tools" | "integrations" | "repos"): Set<string> {
	if (!catalog || !Array.isArray(catalog[kind])) throw new Error(`Worker brief catalog.${kind} must be an array`);
	return new Set(catalog[kind].map((descriptor) => descriptor.id));
}

function validateCatalogScope(input: WorkerBriefInput, launch: WorkerLaunchScope): void {
	const capabilities = registeredIds(input.catalog, "capabilities");
	const capabilityCeiling = new Set(input.capabilityCeiling ?? input.grant.capabilities);
	for (const id of capabilityCeiling) {
		if (!capabilities.has(id)) throw new Error(`Worker capability ceiling is absent from the catalog: ${id}`);
	}
	for (const id of input.grant.capabilities) {
		if (!capabilityCeiling.has(id)) throw new Error(`Worker grant exceeds its capability ceiling: ${id}`);
	}
	const tools = registeredIds(input.catalog, "tools");
	const integrations = registeredIds(input.catalog, "integrations");
	const repos = registeredIds(input.catalog, "repos");
	for (const id of input.grant.capabilities) {
		if (!capabilities.has(id)) throw new Error(`Worker grant capability is absent from the catalog: ${id}`);
	}
	for (const id of input.grant.tools) {
		if (!tools.has(id)) throw new Error(`Worker grant tool is absent from the catalog: ${id}`);
	}
	for (const id of input.grant.integrations) {
		if (!integrations.has(id)) throw new Error(`Worker grant integration is absent from the catalog: ${id}`);
	}
	if (!repos.has(launch.repoId)) throw new Error(`Worker launch repo is absent from the catalog: ${launch.repoId}`);
}

function cleanInputs(value: unknown): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Worker brief inputs must be an object");
	const visit = (item: unknown, depth: number, seen: Set<object>): void => {
		if (!item || typeof item !== "object" || depth >= 100 || seen.has(item)) return;
		seen.add(item);
		try {
			for (const [key, entry] of Object.entries(item)) {
				if (AUTHORITY_INPUT_KEYS.has(key.toLowerCase())) {
					throw new Error(`Worker brief inputs cannot define authority: ${key}`);
				}
				visit(entry, depth + 1, seen);
			}
		} finally {
			seen.delete(item);
		}
	};
	visit(value, 0, new Set<object>());
	const sanitized = sanitizeWorkerContext(value);
	if (!sanitized || typeof sanitized !== "object" || Array.isArray(sanitized)) {
		throw new Error("Worker brief inputs could not be sanitized");
	}
	return sanitized as Record<string, unknown>;
}

function cleanJustification(value: unknown, launch: WorkerLaunchScope): InheritanceJustification {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		throw new Error("lineage/fork inheritance requires a structured justification");
	}
	const candidate = value as Record<string, unknown>;
	if (candidate.recordedBy !== "user") throw new Error("Inheritance justification recordedBy must be user");
	const justification: InheritanceJustification = {
		justificationId: cleanText(candidate.justificationId, "justification.justificationId", 512),
		recordedBy: "user",
		reason: cleanText(candidate.reason, "justification.reason", 2_000),
		parentSessionId: cleanText(candidate.parentSessionId, "justification.parentSessionId", 512),
		workerId: cleanText(candidate.workerId, "justification.workerId", 512),
		runId: cleanText(candidate.runId, "justification.runId", 512),
		taskId: cleanText(candidate.taskId, "justification.taskId", 512),
		repoId: cleanText(candidate.repoId, "justification.repoId", 512),
	};
	for (const field of ["parentSessionId", "workerId", "runId", "taskId", "repoId"] as const) {
		if (justification[field] !== launch[field]) throw new Error(`Inheritance justification scope mismatch: ${field}`);
	}
	return justification;
}

export function buildWorkerBrief(input: WorkerBriefInput): WorkerBrief {
	if (!input || typeof input !== "object") throw new Error("Worker brief input must be an object");
	for (const field of REQUIRED_FIELDS) {
		if (!Object.hasOwn(input, field) || input[field] === undefined) throw new Error(`Missing worker brief field: ${field}`);
	}
	if (!input.grant || typeof input.grant !== "object") throw new Error("Worker brief grant must be an object");
	const launch = cleanLaunch(input.launch);
	validateGrantScope(launch, input.grant);
	validateCatalogScope(input, launch);
	if (!Number.isInteger(input.grant.policyVersion) || input.grant.policyVersion < 1) {
		throw new Error("Worker grant policyVersion must be a positive integer");
	}
	if (input.grant.duration !== "once" && input.grant.duration !== "session") {
		throw new Error("Worker grant duration must be once or session");
	}
	if (!["read-only", "ordinary", "sensitive"].includes(input.roleOperationCeiling)) {
		throw new Error("Worker brief roleOperationCeiling is invalid");
	}
	if (!["auto", "plan", "implement", "review"].includes(input.mode)) throw new Error("Worker brief mode is invalid");

	const handoffMode = input.handoff?.mode ?? "standalone";
	if (!["standalone", "lineage", "fork"].includes(handoffMode)) throw new Error("Worker brief handoff mode is invalid");
	const justification =
		handoffMode === "standalone" ? undefined : cleanJustification(input.handoff?.justification, launch);
	const capabilities = cleanList(input.grant.capabilities, "grant.capabilities");
	const capabilityCeiling = cleanList(
		input.capabilityCeiling ?? input.grant.capabilities,
		"capabilityCeiling",
	);
	const tools = cleanList(input.grant.tools, "grant.tools", { max: Number.MAX_SAFE_INTEGER });
	const integrations = cleanList(input.grant.integrations, "grant.integrations", { max: Number.MAX_SAFE_INTEGER });
	const authorizationCeiling: WorkerAuthorizationCeiling = {
		...launch,
		grantId: cleanText(input.grant.grantId, "grant.grantId", 512),
		policyVersion: input.grant.policyVersion,
		catalogVersion: input.catalog.catalogVersion,
		duration: input.grant.duration,
		capabilities,
		capabilityCeiling,
		tools,
		integrations,
		roleId: cleanText(input.roleId, "roleId", 512),
		roleOperationCeiling: input.roleOperationCeiling,
		mode: input.mode,
	};
	const brief: WorkerBrief = {
		contractVersion: WORKER_BRIEF_CONTRACT_VERSION,
		task: cleanText(input.task, "task", MAX_WORKER_BRIEF_TASK_CHARS),
		repoScope: {
			repoId: launch.repoId,
			artifactScope: cleanList(input.artifactScope, "artifactScope", { nonEmpty: true, max: 128 }),
		},
		roleId: authorizationCeiling.roleId,
		roleOperationCeiling: input.roleOperationCeiling,
		mode: input.mode,
		grantedCapabilities: capabilities,
		capabilityCeiling,
		grantedTools: tools,
		grantedIntegrations: integrations,
		eligibleSkills: cleanList(input.eligibleSkills, "eligibleSkills"),
		inputs: cleanInputs(input.inputs),
		completionCriteria: cleanList(input.completionCriteria, "completionCriteria", { nonEmpty: true }),
		verificationCriteria: cleanList(input.verificationCriteria, "verificationCriteria", { nonEmpty: true }),
		authorizationCeiling,
		inheritance: {
			mode: handoffMode,
			transcriptHandling: handoffMode === "standalone" ? "none" : "separate",
			...(justification ? { justification } : {}),
		},
		authority: {
			source: "protected-worker-grant",
			briefGrants: false,
			transcriptGrants: false,
			workerInputIgnored: true,
		},
	};
	// Last-mile redaction covers every free-text field, including justification.
	return sanitizeWorkerContext(brief) as WorkerBrief;
}
