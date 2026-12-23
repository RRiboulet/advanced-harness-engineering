/**
 * Cache-first model-context delivery for the orchestrator.
 *
 * The existing policy, delegation, worklog, advisor and compaction records stay
 * authoritative. This runtime only turns their changed, model-facing state into
 * bounded append-only messages. Each extension session owns one runtime, so
 * sequence numbers and replay suppression are deliberately per execution
 * context; no parent/worker cache sharing is implied.
 */

import { createHash } from "node:crypto";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import { isSensitiveKey, redactSecrets } from "./advisor.ts";

export const CONTEXT_DELTA_ENTRY_TYPE = "orchestrator-context-delta";
export const CONTEXT_DELTA_MESSAGE_TYPE = "orchestrator:context-delta";
export const CONTEXT_DELTA_CUSTOM_TYPE = CONTEXT_DELTA_MESSAGE_TYPE;
export const MAX_CONTEXT_DELTA_PAYLOAD_BYTES = 8192;
export const MAX_CONTEXT_DELTA_MESSAGE_BYTES = 16384;
const MAX_DELTA_ID_BYTES = 160;
// Producers own tighter semantic bounds (worklog 2 KiB, compaction 4 KiB).
// Keep enough room for their complete framed text plus delta metadata so the
// transport never cuts off closing tags, truncation notes, or final rules.
const MAX_STRING_BYTES = 4096;
const MAX_DEPTH = 6;
const MAX_ARRAY_ITEMS = 16;
const MAX_OBJECT_KEYS = 16;
const CATALOG_RESTRICTION_PAYLOAD_KEYS = new Set([
	"effect",
	"state",
	"scope",
	"toolId",
	"tool",
	"integrationId",
	"capabilityId",
	"ruleId",
	"structureVersion",
	"runId",
	"workerId",
	"sessionId",
	"contextId",
]);

export const CONTEXT_DELTA_KINDS = [
	"mode",
	"permission",
	"skill",
	"worklog",
	"progress",
	"catalog-restriction",
] as const;
export type ContextDeltaKind = (typeof CONTEXT_DELTA_KINDS)[number];

export const CONTEXT_REBUILD_REASONS = [
	"sdk-compaction",
	"session-fork-initialization",
	"catalog-structure-version-change",
	"explicit-unavoidable",
] as const;
export type ContextRebuildReason = (typeof CONTEXT_REBUILD_REASONS)[number];

export interface ContextDelta {
	deltaId: string;
	sequence: number;
	baseStructureVersion: number;
	kind: ContextDeltaKind;
	payload: unknown;
}

export interface ContextDeltaInput {
	kind: ContextDeltaKind;
	payload: unknown;
	/** Producers with a durable state ID should supply it for cross-context replay. */
	deltaId?: string;
}

export interface MeasuredContextUsage {
	uncachedInput: number | null;
	cacheRead: number | null;
	cacheWrite: number | null;
	output: number | null;
	cost: number | null;
}

export type UnknownMetric = number | "unknown";
export interface ContextCacheReport {
	source: "measured" | "unknown";
	uncachedInput: UnknownMetric;
	cacheRead: UnknownMetric;
	cacheWrite: UnknownMetric;
	output: UnknownMetric;
	cost: UnknownMetric;
	promptTokens: UnknownMetric;
	cacheHitRate: UnknownMetric;
}

export interface ContextRebuildRecord {
	action: "rebuild";
	at: number;
	contextId: string;
	reason: ContextRebuildReason;
	detail?: string;
	structureVersionBefore: number;
	structureVersionAfter: number;
	prefixBeforeSha256: string;
	prefixAfterSha256: string;
}

export interface ContextSuppressionRecord {
	action: "suppressed";
	at: number;
	contextId: string;
	reason: string;
	deltaId?: string;
	sequence?: number;
}

export const MAX_OPERATIONAL_DEGRADATIONS = 8;
const MAX_OPERATIONAL_MESSAGE_CHARS = 512;
const OPERATIONAL_DEGRADATION_SOURCES = ["cache", "telemetry", "budget", "progress", "recovery"] as const;
export type OperationalDegradationSource = (typeof OPERATIONAL_DEGRADATION_SOURCES)[number];

/** A bounded, redacted soft operational warning; never an authorization failure. */
export interface OperationalDegradation {
	source: OperationalDegradationSource;
	code: string;
	status: "degraded";
	message: string;
	remedy: string;
}

export interface ContextRuntimeState {
	contextId: string;
	actor: "parent" | "worker";
	prefix: string;
	prefixSha256: string;
	structureVersion: number;
	sequence: number;
	pending: ContextDelta[];
	delivered: ContextDelta[];
	rebuilds: ContextRebuildRecord[];
	suppressions: ContextSuppressionRecord[];
	degradations: OperationalDegradation[];
	cache: ContextCacheReport;
}

export interface ContextDeltaRuntimeOptions {
	actor?: "parent" | "worker";
	/** Defaults to the Pi session ID. Tests and embedded hosts may supply a stable label. */
	contextId?: string;
	idSeed?: string;
	now?: () => number;
}

export interface ContextBuildResult {
	prefix: string;
	structureVersion: number;
	rebuilt: boolean;
}

export interface ContextDeltaRuntime {
	publish(input: ContextDeltaInput): ContextDelta | null;
	/** Immediate delivery and the public replay seam. Returns false when suppressed. */
	deliver(delta: ContextDelta): boolean;
	/**
	 * Deliver queued deltas in sequence order. Returns the number sent.
	 * A real SDK context appends to the canonical session directly, avoiding
	 * AgentSession's deferred streaming send; `context` covers later producers.
	 */
	flush(ctx?: ExtensionContext): number;
	build(input: {
		prefix: string;
		structureVersion?: number;
		rebuildReason?: ContextRebuildReason;
	}): ContextBuildResult;
	rebuild(input: {
		reason: ContextRebuildReason;
		prefix?: string;
		structureVersion?: number;
		detail?: string;
	}): ContextRebuildRecord | null;
	/** Supply provider-measured usage only; builder intent never sets these fields. */
	recordUsage(usage: MeasuredContextUsage | null, options?: { reason?: string }): void;
	/** Record a bounded, redacted soft warning and append an advisory progress delta. */
	reportDegradation(input: {
		source?: OperationalDegradationSource;
		code?: string;
		message: string;
		remedy?: string;
	}): OperationalDegradation | null;
	serialize(options?: { labels?: Readonly<Record<string, string>> }): string;
	getState(): ContextRuntimeState;
}

export type ContextDeltaEmitter = (input: ContextDeltaInput) => ContextDelta | null;

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function sha256(text: string): string {
	return createHash("sha256").update(text, "utf8").digest("hex");
}

function truncateUtf8(text: string, maxBytes: number): string {
	if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
	if (maxBytes <= 1) return "";
	const head = Buffer.from(text, "utf8")
		.subarray(0, maxBytes - 1)
		.toString("utf8")
		.replace(/\uFFFD+$/u, "");
	return `${head}…`;
}

function cleanString(value: string): string {
	return redactSecrets(value);
}

/** Normalize untrusted input before hashing, persistence or model delivery. */
function normalizeValue(value: unknown, depth = 0, seen = new Set<object>()): unknown {
	if (value === null || typeof value === "boolean") return value;
	if (typeof value === "string") return cleanString(value);
	if (typeof value === "number") return Number.isFinite(value) ? value : null;
	if (typeof value === "bigint") return cleanString(value.toString());
	if (value === undefined || typeof value === "function" || typeof value === "symbol") return null;
	if (depth >= MAX_DEPTH) return "[depth-limited]";
	if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
	if (typeof value !== "object") return cleanString(String(value));
	if (seen.has(value)) return "[circular]";
	seen.add(value);
	try {
		if (Array.isArray(value)) return value.map((item) => normalizeValue(item, depth + 1, seen));
		const output: Record<string, unknown> = {};
		for (const key of Object.keys(value).sort()) {
			const item = (value as Record<string, unknown>)[key];
			if (item === undefined || typeof item === "function" || typeof item === "symbol") continue;
			output[truncateUtf8(cleanString(key), 256)] = isSensitiveKey(key)
				? "[redacted]"
				: normalizeValue(item, depth + 1, seen);
		}
		return output;
	} finally {
		seen.delete(value);
	}
}

function canonicalJson(value: unknown): string {
	return JSON.stringify(normalizeValue(value));
}

/** Apply collection and UTF-8 bounds after redaction, preserving valid JSON. */
function boundValue(value: unknown, depth = 0): unknown {
	if (typeof value === "string") return truncateUtf8(cleanString(value), MAX_STRING_BYTES);
	if (value === null || typeof value === "boolean" || typeof value === "number") return value;
	if (depth >= MAX_DEPTH) return "[depth-limited]";
	if (Array.isArray(value)) {
		const items = value.slice(0, MAX_ARRAY_ITEMS).map((item) => boundValue(item, depth + 1));
		if (value.length > MAX_ARRAY_ITEMS) items.push("[array-truncated]");
		return items;
	}
	if (isRecord(value)) {
		const output: Record<string, unknown> = {};
		const keys = Object.keys(value).sort();
		for (const key of keys.slice(0, MAX_OBJECT_KEYS)) output[key] = boundValue(value[key], depth + 1);
		if (keys.length > MAX_OBJECT_KEYS) output["[object-truncated]"] = true;
		return output;
	}
	return null;
}

function boundedPayload(value: unknown): unknown {
	const normalized = normalizeValue(value);
	const bounded = boundValue(normalized);
	// Hashing uses the full normalized value, so distinct large states do not
	// collapse merely because their delivered preview is bounded.
	if (Buffer.byteLength(JSON.stringify(bounded), "utf8") <= MAX_CONTEXT_DELTA_PAYLOAD_BYTES) return bounded;
	return { truncated: true };
}

/**
 * Catalog-restriction deltas have a fixed typed payload. Project onto the known
 * structural fields so arbitrary invocation data or synthetic secrets cannot be
 * persisted in runtime records even when a producer publishes them directly.
 */
function normalizeDeltaPayload(kind: ContextDeltaKind, value: unknown): unknown {
	const normalized = normalizeValue(value);
	if (kind !== "catalog-restriction" || !isRecord(normalized)) return normalized;
	const output: Record<string, unknown> = {};
	for (const key of Object.keys(normalized).sort()) {
		if (CATALOG_RESTRICTION_PAYLOAD_KEYS.has(key)) output[key] = normalized[key];
	}
	return output;
}

function unknownCacheReport(): ContextCacheReport {
	return {
		source: "unknown",
		uncachedInput: "unknown",
		cacheRead: "unknown",
		cacheWrite: "unknown",
		output: "unknown",
		cost: "unknown",
		promptTokens: "unknown",
		cacheHitRate: "unknown",
	};
}

function metric(value: number | null): UnknownMetric {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : "unknown";
}

/** Compute cache claims exclusively from measured provider fields. */
export function cacheReportFromUsage(usage: MeasuredContextUsage | null): ContextCacheReport {
	if (!usage) return unknownCacheReport();
	const uncachedInput = metric(usage.uncachedInput);
	const cacheRead = metric(usage.cacheRead);
	const cacheWrite = metric(usage.cacheWrite);
	const knownBuckets = [uncachedInput, cacheRead, cacheWrite].every((value) => typeof value === "number");
	const promptTokens = knownBuckets
		? (uncachedInput as number) + (cacheRead as number) + (cacheWrite as number)
		: "unknown";
	return {
		source: "measured",
		uncachedInput,
		cacheRead,
		cacheWrite,
		output: metric(usage.output),
		cost: metric(usage.cost),
		promptTokens,
		cacheHitRate:
			typeof promptTokens === "number" && promptTokens > 0 && typeof cacheRead === "number"
				? cacheRead / promptTokens
				: "unknown",
	};
}

function normalizeOperationalDegradation(input: {
	source?: OperationalDegradationSource;
	code?: string;
	message: string;
	remedy?: string;
}): OperationalDegradation | null {
	const source = input.source && (OPERATIONAL_DEGRADATION_SOURCES as readonly string[]).includes(input.source)
		? input.source
		: "telemetry";
	const rawCode = typeof input.code === "string" && input.code.trim() ? input.code : `${source}-degraded`;
	const code = truncateUtf8(cleanString(rawCode).replace(/[^A-Za-z0-9._:/-]/g, "-"), 128) || "degraded";
	const message = truncateUtf8(cleanString(input.message), MAX_OPERATIONAL_MESSAGE_CHARS).trim();
	if (!message) return null;
	const remedy = truncateUtf8(
		cleanString(
			input.remedy ?? "Continue with affected metrics marked unknown; restore the cache or telemetry provider before relying on them.",
		),
		MAX_OPERATIONAL_MESSAGE_CHARS,
	).trim();
	return { source, code, status: "degraded", message, remedy };
}

function validVersion(value: number | undefined, fallback: number): number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : fallback;
}

function validSequence(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function isKind(value: unknown): value is ContextDeltaKind {
	return typeof value === "string" && (CONTEXT_DELTA_KINDS as readonly string[]).includes(value);
}

function isReason(value: unknown): value is ContextRebuildReason {
	return typeof value === "string" && (CONTEXT_REBUILD_REASONS as readonly string[]).includes(value);
}

function escapeAttribute(value: string): string {
	return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** The exact model-facing serialization captured by the public delivery seam. */
export function serializeContextDelta(delta: ContextDelta): string {
	const body = typeof delta.payload === "string" ? delta.payload : canonicalJson(delta.payload);
	return `<context-delta delta-id="${escapeAttribute(delta.deltaId)}" sequence="${delta.sequence}" base-structure-version="${delta.baseStructureVersion}" kind="${delta.kind}">\n${body}\n</context-delta>`;
}

function applyLabels(value: unknown, labels: Readonly<Record<string, string>>): unknown {
	if (typeof value === "string") {
		let output = value;
		for (const key of Object.keys(labels).sort((a, b) => b.length - a.length)) {
			if (key) output = output.split(key).join(labels[key] ?? key);
		}
		return output;
	}
	if (Array.isArray(value)) return value.map((item) => applyLabels(item, labels));
	if (isRecord(value)) {
		return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, applyLabels(item, labels)]));
	}
	return value;
}

export function registerContextDeltaRuntime(
	pi: ExtensionAPI,
	options: ContextDeltaRuntimeOptions = {},
): ContextDeltaRuntime {
	const actor = options.actor ?? "parent";
	const now = options.now ?? Date.now;
	const idSeed = options.idSeed ?? "orchestrator-context-v1";
	let contextId = truncateUtf8(cleanString(options.contextId ?? "context"), MAX_DELTA_ID_BYTES) || "context";
	let prefix = "";
	let prefixSha256 = sha256("");
	let prefixInitialized = false;
	let structureVersion = 1;
	let sequence = 0;
	let lastDeliveredSequence = 0;
	let authorizedPrefixChange = false;
	let cache = unknownCacheReport();
	let pending: ContextDelta[] = [];
	let delivered: ContextDelta[] = [];
	let rebuilds: ContextRebuildRecord[] = [];
	let suppressions: ContextSuppressionRecord[] = [];
	let degradations: OperationalDegradation[] = [];
	const degradationKeys = new Set<string>();
	const lastFingerprints = new Map<string, string>();
	const emitted = new Map<string, string>();
	const deliveredIds = new Set<string>();

	const appendAudit = (data: Record<string, unknown>): void => {
		try {
			pi.appendEntry?.(CONTEXT_DELTA_ENTRY_TYPE, boundedPayload(data));
		} catch {
			// Context observability must never block the authorized operation.
		}
	};

	const suppress = (reason: string, delta?: Partial<ContextDelta>): false => {
		const record: ContextSuppressionRecord = {
			action: "suppressed",
			at: now(),
			contextId,
			reason: truncateUtf8(cleanString(reason), 128),
			...(delta?.deltaId ? { deltaId: truncateUtf8(cleanString(delta.deltaId), MAX_DELTA_ID_BYTES) } : {}),
			...(validSequence(delta?.sequence) ? { sequence: delta.sequence } : {}),
		};
		suppressions.push(record);
		appendAudit(record);
		return false;
	};

	const state = (): ContextRuntimeState => ({
		contextId,
		actor,
		prefix,
		prefixSha256,
		structureVersion,
		sequence,
		pending: structuredClone(pending),
		delivered: structuredClone(delivered),
		rebuilds: structuredClone(rebuilds),
		suppressions: structuredClone(suppressions),
		degradations: structuredClone(degradations),
		cache: { ...cache },
	});

	const rebuild = (input: {
		reason: ContextRebuildReason;
		prefix?: string;
		structureVersion?: number;
		detail?: string;
	}): ContextRebuildRecord | null => {
		if (!isReason(input.reason)) {
			suppress("invalid-rebuild-reason");
			return null;
		}
		const nextVersion = validVersion(input.structureVersion, structureVersion);
		if (input.reason === "catalog-structure-version-change" && nextVersion <= structureVersion) {
			suppress("invalid-structure-version");
			return null;
		}
		if (input.reason !== "catalog-structure-version-change" && nextVersion !== structureVersion) {
			suppress("invalid-structure-version");
			return null;
		}
		const nextPrefix = typeof input.prefix === "string" ? input.prefix : prefix;
		const compaction = input.reason === "sdk-compaction";
		// A compaction removes model context, not authoritative producer state. Keep
		// updates which were emitted but not delivered, and restore the latest mode
		// because Pi's automatic continuation does not fire before_agent_start again.
		const retainedPending = pending.map((delta) => ({
			...delta,
			baseStructureVersion: nextVersion,
		}));
		const currentMode =
			compaction && !pending.some((delta) => delta.kind === "mode")
				? [...delivered].reverse().find((delta) => delta.kind === "mode")
				: undefined;
		const record: ContextRebuildRecord = {
			action: "rebuild",
			at: now(),
			contextId,
			reason: input.reason,
			...(input.detail ? { detail: truncateUtf8(cleanString(input.detail), 512) } : {}),
			structureVersionBefore: structureVersion,
			structureVersionAfter: nextVersion,
			prefixBeforeSha256: prefixSha256,
			prefixAfterSha256: sha256(nextPrefix),
		};
		prefix = nextPrefix;
		prefixSha256 = sha256(nextPrefix);
		prefixInitialized = true;
		structureVersion = nextVersion;
		// Historical deltas are not replayed into a compacted/forked context.
		// Pending state is retained and rebased so a structure-version rebuild
		// cannot silently lose an undelivered update.
		pending = retainedPending;
		for (const delta of pending) emitted.set(delta.deltaId, canonicalJson(delta));
		lastFingerprints.clear();
		authorizedPrefixChange = typeof input.prefix !== "string";
		rebuilds.push(record);
		appendAudit(record);
		if (currentMode) publish({ kind: "mode", payload: currentMode.payload });
		return structuredClone(record);
	};

	const build = (input: {
		prefix: string;
		structureVersion?: number;
		rebuildReason?: ContextRebuildReason;
	}): ContextBuildResult => {
		const nextVersion = validVersion(input.structureVersion, structureVersion);
		if (!prefixInitialized) {
			prefix = input.prefix;
			prefixSha256 = sha256(prefix);
			structureVersion = nextVersion;
			prefixInitialized = true;
			return { prefix, structureVersion, rebuilt: false };
		}
		if (prefix === input.prefix && structureVersion === nextVersion) {
			// The recorded compaction/fork authorized this build only. Once the
			// confirmed prefix arrives unchanged, a later rewrite needs its own reason.
			authorizedPrefixChange = false;
			return { prefix, structureVersion, rebuilt: false };
		}
		if (input.rebuildReason) {
			const record = rebuild({
				reason: input.rebuildReason,
				prefix: input.prefix,
				structureVersion: nextVersion,
			});
			return { prefix, structureVersion, rebuilt: record !== null };
		}
		if (authorizedPrefixChange) {
			authorizedPrefixChange = false;
			prefix = input.prefix;
			prefixSha256 = sha256(prefix);
			structureVersion = nextVersion;
			return { prefix, structureVersion, rebuilt: true };
		}
		suppress("avoidable-rebuild");
		return { prefix, structureVersion, rebuilt: false };
	};

	const publish = (input: ContextDeltaInput): ContextDelta | null => {
		if (!isKind(input.kind)) {
			suppress("invalid-delta-kind");
			return null;
		}
		const normalized = normalizeDeltaPayload(input.kind, input.payload);
		const bounded = boundedPayload(normalized);
		const fingerprint = sha256(JSON.stringify(normalized));
		const fingerprintKey = `${input.kind}\0${structureVersion}\0${fingerprint}`;
		if (lastFingerprints.get(input.kind) === fingerprintKey) return null;
		const latestPending = [...pending].reverse().find((delta) => delta.kind === input.kind);
		if (latestPending && canonicalJson(latestPending.payload) === canonicalJson(bounded)) {
			// Compaction retains undelivered state while producer-specific recovery
			// (including the RPC worker) may re-publish that same current state.
			return null;
		}

		const nextSequence = sequence + 1;
		const generatedId = `ctxdl_${sha256(
			`${idSeed}\0${contextId}\0${nextSequence}\0${input.kind}\0${structureVersion}\0${fingerprint}`,
		).slice(0, 24)}`;
		const requestedId = typeof input.deltaId === "string" ? truncateUtf8(cleanString(input.deltaId), MAX_DELTA_ID_BYTES) : "";
		const deltaId = requestedId || generatedId;
		if (emitted.has(deltaId) || deliveredIds.has(deltaId)) {
			suppress("duplicate-delta-id", { deltaId, sequence: nextSequence });
			return null;
		}
		const delta: ContextDelta = {
			deltaId,
			sequence: nextSequence,
			baseStructureVersion: structureVersion,
			kind: input.kind,
			payload: bounded,
		};
		const canonicalDelta = canonicalJson(delta);
		const message = serializeContextDelta(delta);
		if (Buffer.byteLength(message, "utf8") > MAX_CONTEXT_DELTA_MESSAGE_BYTES) {
			suppress("delta-too-large", { deltaId, sequence: nextSequence });
			return null;
		}
		sequence = nextSequence;
		lastFingerprints.set(input.kind, fingerprintKey);
		emitted.set(deltaId, canonicalDelta);
		pending.push(delta);
		appendAudit({ action: "emitted", at: now(), contextId, delta, fingerprint });
		return structuredClone(delta);
	};

	const normalizeDelta = (value: ContextDelta): ContextDelta | null => {
		if (!isRecord(value) || typeof value.deltaId !== "string" || !validSequence(value.sequence)) return null;
		if (!isKind(value.kind) || !Number.isSafeInteger(value.baseStructureVersion) || value.baseStructureVersion < 0) {
			return null;
		}
		return {
			deltaId: truncateUtf8(cleanString(value.deltaId), MAX_DELTA_ID_BYTES),
			sequence: value.sequence,
			baseStructureVersion: value.baseStructureVersion,
			kind: value.kind,
			payload: boundedPayload(normalizeDeltaPayload(value.kind, value.payload)),
		};
	};

	const deliverInternal = (
		candidate: ContextDelta,
		send?: (delta: ContextDelta, content: string) => void,
	): boolean => {
		const delta = normalizeDelta(candidate);
		if (!delta?.deltaId) return suppress("invalid-delta");
		if (deliveredIds.has(delta.deltaId)) return suppress("duplicate-delta-id", delta);
		const prior = emitted.get(delta.deltaId);
		if (prior && prior !== canonicalJson(delta)) return suppress("delta-id-collision", delta);
		if (delta.baseStructureVersion !== structureVersion) return suppress("stale-structure-version", delta);
		if (delta.sequence <= lastDeliveredSequence) return suppress("out-of-order-delta", delta);
		try {
			const content = serializeContextDelta(delta);
			if (Buffer.byteLength(content, "utf8") > MAX_CONTEXT_DELTA_MESSAGE_BYTES) {
				return suppress("delta-too-large", delta);
			}
			if (send) {
				send(delta, content);
			} else {
				pi.sendMessage(
					{
						customType: CONTEXT_DELTA_MESSAGE_TYPE,
						content,
						display: false,
						details: { delta: structuredClone(delta) },
					},
					{ triggerTurn: false },
				);
			}
		} catch (error) {
			return suppress(`delivery-error: ${error instanceof Error ? error.message : String(error)}`, delta);
		}
		deliveredIds.add(delta.deltaId);
		emitted.set(delta.deltaId, canonicalJson(delta));
		delivered.push(structuredClone(delta));
		lastDeliveredSequence = delta.sequence;
		return true;
	};

	const deliver = (candidate: ContextDelta): boolean => {
		const normalized = normalizeDelta(candidate);
		if (!normalized) return suppress("invalid-delta");
		// A direct delivery may not jump ahead of older queued state.
		if (pending.length > 0 && pending[0]?.deltaId !== normalized.deltaId) flush();
		pending = pending.filter((delta) => delta.deltaId !== normalized.deltaId);
		return deliverInternal(normalized);
	};

	const flush = (ctx?: ExtensionContext): number => {
		const batch = pending.sort((a, b) => a.sequence - b.sequence);
		pending = [];
		let sent = 0;
		const sessionManager = ctx?.sessionManager;
		if (sessionManager && typeof sessionManager.appendCustomMessageEntry === "function") {
			// before_agent_start, turn_end and session_compact all run after the
			// preceding assistant/tool-result messages are persisted. Appending at
			// those boundaries is therefore safe and makes the very next canonical
			// projection include the delta; sendMessage would defer it while streaming.
			for (const delta of batch) {
				if (
					deliverInternal(delta, (current, content) => {
						sessionManager.appendCustomMessageEntry(
							CONTEXT_DELTA_MESSAGE_TYPE,
							content,
							false,
							{ delta: structuredClone(current) },
						);
					})
				) {
					sent += 1;
				}
			}
			return sent;
		}
		for (const delta of batch) if (deliverInternal(delta)) sent += 1;
		return sent;
	};

	const resetContext = (nextContextId: string): void => {
		contextId = truncateUtf8(cleanString(nextContextId), MAX_DELTA_ID_BYTES) || "context";
		prefix = "";
		prefixSha256 = sha256("");
		prefixInitialized = false;
		structureVersion = 1;
		sequence = 0;
		lastDeliveredSequence = 0;
		authorizedPrefixChange = false;
		cache = unknownCacheReport();
		pending = [];
		delivered = [];
		rebuilds = [];
		suppressions = [];
		degradations = [];
		degradationKeys.clear();
		lastFingerprints.clear();
		emitted.clear();
		deliveredIds.clear();
	};

	/** Rebuild replay metadata exclusively from the currently active branch. */
	const reconcileBranch = (ctx: ExtensionContext): void => {
		let branch: readonly unknown[] = [];
		try {
			const candidate = ctx.sessionManager?.getBranch?.();
			if (Array.isArray(candidate)) branch = candidate;
		} catch {
			// An unreadable branch must not prevent the session from starting.
		}

		const audits = new Map<string, { fingerprint?: string }>();
		const deliveredById = new Map<string, ContextDelta>();
		let maxSequence = 0;
		let restoredStructureVersion: number | undefined;
		const restoreVersion = (value: unknown): void => {
			if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) return;
			restoredStructureVersion = Math.max(restoredStructureVersion ?? 0, value);
		};
		const observeDelta = (value: unknown): ContextDelta | null => {
			const delta = normalizeDelta(value as ContextDelta);
			if (!delta) return null;
			maxSequence = Math.max(maxSequence, delta.sequence);
			restoreVersion(delta.baseStructureVersion);
			return delta;
		};

		for (const entry of branch) {
			if (!isRecord(entry)) continue;
			if (entry.type === "custom" && entry.customType === CONTEXT_DELTA_ENTRY_TYPE && isRecord(entry.data)) {
				if (entry.data.action === "rebuild") restoreVersion(entry.data.structureVersionAfter);
				if (entry.data.action !== "emitted") continue;
				const delta = observeDelta(entry.data.delta);
				if (!delta) continue;
				const fingerprint = entry.data.fingerprint;
				audits.set(delta.deltaId, {
					...(typeof fingerprint === "string" && /^[a-f0-9]{64}$/u.test(fingerprint) ? { fingerprint } : {}),
				});
				continue;
			}
			if (entry.type !== "custom_message" || entry.customType !== CONTEXT_DELTA_MESSAGE_TYPE) continue;
			const details = isRecord(entry.details) ? entry.details : {};
			const delta = observeDelta(details.delta);
			if (delta) deliveredById.set(delta.deltaId, delta);
		}

		pending = [];
		delivered = [];
		emitted.clear();
		deliveredIds.clear();
		lastFingerprints.clear();
		sequence = maxSequence;
		lastDeliveredSequence = 0;
		authorizedPrefixChange = false;
		structureVersion = restoredStructureVersion ?? 1;

		const activeDelivered = [...deliveredById.values()].sort((a, b) => a.sequence - b.sequence);
		for (const delta of activeDelivered) {
			deliveredIds.add(delta.deltaId);
			emitted.set(delta.deltaId, canonicalJson(delta));
			delivered.push(structuredClone(delta));
			lastDeliveredSequence = Math.max(lastDeliveredSequence, delta.sequence);
			// New audits carry the full pre-bound payload fingerprint. For older
			// entries, the delivered payload is the best available deterministic
			// fingerprint and still covers ordinary bounded producer state.
			const fingerprint =
				audits.get(delta.deltaId)?.fingerprint ?? sha256(JSON.stringify(normalizeValue(delta.payload)));
			lastFingerprints.set(
				delta.kind,
				`${delta.kind}\0${delta.baseStructureVersion}\0${fingerprint}`,
			);
		}
	};

	const sessionIdOf = (ctx: ExtensionContext): string => {
		try {
			return ctx.sessionManager?.getSessionId?.() || contextId;
		} catch {
			return contextId;
		}
	};

	pi.on("session_start", async (event, ctx) => {
		const nextContextId = options.contextId ?? sessionIdOf(ctx);
		if (nextContextId !== contextId) resetContext(nextContextId);
		if (event.reason === "fork") {
			rebuild({ reason: "session-fork-initialization" });
			return;
		}
		reconcileBranch(ctx);
	});

	pi.on("session_tree", async (_event, ctx) => {
		reconcileBranch(ctx);
	});

	// Registered after the orchestrator's producers, this is the actual public
	// context-build/delta-delivery seam: observe the serialized prefix, then append.
	pi.on("before_agent_start", async (event, ctx) => {
		const hasIncomingPrefix = typeof event.systemPrompt === "string";
		const incomingPrefix = hasIncomingPrefix ? event.systemPrompt : "";
		const built = build({ prefix: incomingPrefix });
		flush(ctx);
		// Pi applies this return value as forceSystemPrompt for the actual provider
		// request. Observing or recording a suppressed rewrite is not enough: the
		// rendered SDK input must use the retained prefix too.
		if (hasIncomingPrefix && built.prefix !== incomingPrefix) return { systemPrompt: built.prefix };
	});

	// This hook fires for every assistant request, including tool-loop and
	// automatic-post-compaction continuations that have no new prompt. It covers
	// producers which published after the last boundary flush. Append to the
	// canonical session and to this already-built projection exactly once; do not
	// also call sendMessage, whose deferred copy could deliver the delta twice.
	pi.on("context", async (event, ctx) => {
		if (pending.length === 0 || typeof ctx.sessionManager?.appendCustomMessageEntry !== "function") return;
		const batch = pending.sort((a, b) => a.sequence - b.sequence);
		pending = [];
		const projected: typeof event.messages = [];
		for (const candidate of batch) {
			deliverInternal(candidate, (delta, content) => {
				const alreadyProjected = event.messages.some(
					(message) =>
						message.role === "custom" &&
						message.customType === CONTEXT_DELTA_MESSAGE_TYPE &&
						isRecord(message.details) &&
						isRecord(message.details.delta) &&
						message.details.delta.deltaId === delta.deltaId,
				);
				if (alreadyProjected) return;
				ctx.sessionManager.appendCustomMessageEntry(
					CONTEXT_DELTA_MESSAGE_TYPE,
					content,
					false,
					{ delta: structuredClone(delta) },
				);
				projected.push({
					role: "custom",
					customType: CONTEXT_DELTA_MESSAGE_TYPE,
					content,
					display: false,
					details: { delta: structuredClone(delta) },
					timestamp: now(),
				});
			});
		}
		if (projected.length > 0) return { messages: [...event.messages, ...projected] };
	});

	const reportDegradation: ContextDeltaRuntime["reportDegradation"] = (input) => {
		const notice = normalizeOperationalDegradation(input);
		if (!notice) return null;
		const key = `${notice.source}\0${notice.code}\0${notice.message}`;
		if (degradationKeys.has(key)) return null;
		if (degradations.length >= MAX_OPERATIONAL_DEGRADATIONS) return null;
		degradationKeys.add(key);
		degradations.push(notice);
		publish({
			kind: "progress",
			payload: {
				source: "operational-degradation",
				...notice,
			},
		});
		return structuredClone(notice);
	};

	return {
		publish,
		deliver,
		flush,
		build,
		rebuild,
		recordUsage: (usage, options) => {
			cache = cacheReportFromUsage(usage);
			if (!usage) {
				reportDegradation({
					source: "cache",
					code: "cache-unavailable",
					message: options?.reason ?? "cache/usage telemetry unavailable; affected metrics marked unknown",
					remedy: "Continue uncached or restore the cache/usage telemetry provider; metrics remain unknown until measured.",
				});
				return;
			}
			const unknown = [
				["uncachedInput", cache.uncachedInput],
				["cacheRead", cache.cacheRead],
				["cacheWrite", cache.cacheWrite],
				["output", cache.output],
				["cost", cache.cost],
			]
				.filter(([, value]) => value === "unknown")
				.map(([name]) => name);
			if (unknown.length > 0) {
				reportDegradation({
					source: "telemetry",
					code: "telemetry-incomplete",
					message: `usage telemetry missing ${unknown.join(", ")}; affected metrics marked unknown`,
					remedy: "Continue with measured fields; missing cache, output, or cost metrics stay unknown.",
				});
			}
		},
		reportDegradation,
		serialize: (serializeOptions = {}) =>
			JSON.stringify(normalizeValue(applyLabels(state(), serializeOptions.labels ?? {}))),
		getState: () => structuredClone(state()),
	};
}
