import { readdir, readFile, stat } from "node:fs/promises";
import * as path from "node:path";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

import {
	boundSessionCostText,
	compactConfiguredLimitGroups,
	compactConfiguredLimits,
	formatAuthorizedVerifiedCostOutput,
	formatLimitDetail,
	formatLimitGroupProvenance,
	hasVisibleConfiguredLimits,
	projectAuthorizedRunGroup,
	type ConfiguredLimitGroup,
	type ConfiguredLimits,
} from "./limits.ts";
import {
	ADVISOR_ENTRY_TYPE,
	createUsageAccumulator,
	normalizeRunUsage,
	readSessionUsage,
	reconcileUsageSnapshots,
	redactSecrets,
	sumUsage,
	wrapDisplayLines,
	sumUsageAttributions,
	usageFromProvider,
	type RunUsage,
} from "../orchestrator/events.ts";

const LIVE_RUN_STATUSES = new Set(["queued", "running"]);
const DEFAULT_CACHE_MAX_ENTRIES = 256;
const MAX_DEGRADATION_WARNINGS = 8;
const MAX_DEGRADATION_CHARS = 240;

export interface CachedTranscriptCost {
	mtimeMs: number;
	size: number;
	cost: number | null;
	usage?: RunUsage;
	warning?: string;
}

export interface TranscriptCostCache {
	readonly size: number;
	get(key: string): CachedTranscriptCost | undefined;
	set(key: string, value: CachedTranscriptCost): void;
	clear(): void;
}

export interface SubagentSessionCostResult extends RunUsage {
	runCount: number;
	hasLiveRuns: boolean;
	/** Soft operational degradation notices (cache/telemetry adapter failures), bounded and redacted. */
	degraded?: string[];
}

export interface SessionCostStatusInput {
	mainCost: number | null;
	subagentCost: number | null;
	runCount: number;
	mainUsage?: MainSessionUsageSummary;
	subagentUsage?: SubagentSessionCostResult;
	/** Read-only configured limits from the real owners (delegation/gate/advisor). */
	limits?: ConfiguredLimits;
	/** Optional strict-controller output; only its validated user-authorized budget is shown. */
	authorizedRunOutput?: unknown;
}

export interface MainSessionUsageSummary extends RunUsage {
	/** Legacy latest-assistant percentage; cacheHitRate is the aggregate ratio. */
	latestCacheHitRate: number | undefined;
	/** Distinguishes an empty session from provider fields that are unknown. */
	hasUsage?: boolean;
	/** Soft operational degradation notices (usage-reader failures), bounded and redacted. */
	degraded?: string[];
}

export interface FooterTheme {
	fg(color: string, text: string): string;
}

export interface FooterModelInfo {
	id?: string;
	provider?: string;
	reasoning?: boolean;
	contextWindow?: number;
}

export interface FooterContextUsage {
	tokens: number | null;
	contextWindow: number;
	percent: number | null;
}

export interface SessionCostFooterParams {
	cwd: string;
	home?: string;
	branch?: string | null;
	sessionName?: string | null;
	usage: MainSessionUsageSummary;
	subagentCost: number | null;
	subagentUsage?: SubagentSessionCostResult;
	runCount: number;
	contextUsage?: FooterContextUsage;
	model?: FooterModelInfo;
	thinkingLevel?: string;
	availableProviderCount?: number;
	extensionStatuses?: ReadonlyMap<string, string>;
	theme?: FooterTheme;
	limits?: ConfiguredLimits;
}

const IDENTITY_THEME: FooterTheme = {
	fg: (_color: string, text: string) => text,
};

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function toFiniteNonNegative(value: unknown): number | undefined {
	if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return undefined;
	return value;
}

function toNonNegInt(value: unknown): number {
	if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return 0;
	return Math.floor(value);
}

const MAX_ACCOUNTING_WARNINGS = 50;

function zeroUsage(): RunUsage {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: 0,
		turns: 0,
		promptTokens: 0,
		cacheHitRate: null,
		incomplete: false,
		warnings: [],
	};
}

function unknownUsage(warning: string): RunUsage {
	return {
		input: null,
		output: null,
		cacheRead: null,
		cacheWrite: null,
		totalTokens: null,
		cost: null,
		turns: 0,
		promptTokens: null,
		cacheHitRate: null,
		incomplete: true,
		warnings: [warning],
	};
}

/** Build an all-unknown usage record for a disabled/unavailable telemetry adapter. */
export function createUnknownUsage(warning: string): RunUsage {
	return unknownUsage(warning);
}

function noteDegradation(warnings: string[], message: string): void {
	const safe = redactSecrets(message).replace(/\s+/g, " ").trim();
	if (!safe) return;
	const bounded = safe.length <= MAX_DEGRADATION_CHARS ? safe : `${safe.slice(0, MAX_DEGRADATION_CHARS - 1)}…`;
	if (warnings.includes(bounded) || warnings.length >= MAX_DEGRADATION_WARNINGS) return;
	warnings.push(bounded);
}

function safeTranscriptCache(
	cache: TranscriptCostCache | undefined,
	onFailure: (message: string) => void,
): TranscriptCostCache | undefined {
	if (!cache) return undefined;
	let usable = true;
	const fail = (error: unknown): void => {
		if (!usable) return;
		usable = false;
		const detail = error instanceof Error ? error.message : String(error);
		onFailure(detail ? `transcript cost cache unavailable; continuing uncached: ${detail}` : "transcript cost cache unavailable; continuing uncached");
	};
	return {
		get size(): number {
			if (!usable) return 0;
			try {
				return cache.size;
			} catch (error) {
				fail(error);
				return 0;
			}
		},
		get(key: string): CachedTranscriptCost | undefined {
			if (!usable) return undefined;
			try {
				return cache.get(key);
			} catch (error) {
				fail(error);
				return undefined;
			}
		},
		set(key: string, value: CachedTranscriptCost): void {
			if (!usable) return;
			try {
				cache.set(key, value);
			} catch (error) {
				fail(error);
			}
		},
		clear(): void {
			if (!usable) return;
			try {
				cache.clear();
			} catch (error) {
				fail(error);
			}
		},
	};
}

function addWarning(usage: RunUsage, warning: string): RunUsage {
	const normalized = normalizeRunUsage(usage) ?? unknownUsage(warning);
	const warnings = [...(normalized.warnings ?? [])];
	if (!warnings.includes(warning) && warnings.length < MAX_ACCOUNTING_WARNINGS) warnings.push(warning);
	normalized.warnings = warnings;
	normalized.incomplete = true;
	return normalized;
}

function mergeUsage(left: RunUsage | undefined, right: RunUsage | undefined): RunUsage | undefined {
	return sumUsage(left, right) ?? left ?? right;
}

const USAGE_METRICS = ["input", "output", "cacheRead", "cacheWrite", "totalTokens", "cost"] as const;

/**
 * Summarize main-session usage across the same four entry categories as Pi's
 * built-in footer. Nested advisor/tool-result work is included; standalone
 * subagent entries are excluded because their own run records account for them.
 * Provider fields remain independently nullable throughout aggregation.
 */
export function summarizeMainSessionUsage(entries: readonly unknown[]): MainSessionUsageSummary {
	const accumulator = createUsageAccumulator();
	let customTurns = 0;
	let hasUsage = false;
	let latestCacheHitRate: number | undefined;
	const piAdvisorUsage: { entry: Record<string, unknown>; usage: RunUsage; matched: boolean }[] = [];
	const add = (raw: unknown, turns: number, label = "provider usage"): RunUsage | undefined => {
		hasUsage = true;
		accumulator.add(raw, turns > 0, label);
		return isRecord(raw) ? usageFromProvider(raw, turns) : undefined;
	};

	if (Array.isArray(entries)) {
		// Collect Pi's numeric usage entries first so custom advisor records can
		// be deduplicated against them regardless of session entry order.
		for (const entry of entries) {
			if (!isRecord(entry)) continue;
			const type = entry.type;
			if (type === "usage") {
				if (entry.kind !== "subagent") {
					const next = add(entry.usage, 0, entry.kind === "advisor" ? "advisor usage" : "provider usage");
					if (entry.kind === "advisor" && next) piAdvisorUsage.push({ entry, usage: next, matched: false });
				}
			} else if (type === "message") {
				const message = entry.message;
				if (!isRecord(message)) continue;
				if (message.role === "assistant") {
					const next = add(message.usage, 1, "assistant usage");
					latestCacheHitRate = next?.cacheHitRate === null || next?.cacheHitRate === undefined
						? undefined
						: next.cacheHitRate * 100;
				} else if (message.role === "toolResult" && Object.hasOwn(message, "usage")) {
					add(message.usage, 0, "tool-result usage");
				}
			} else if ((type === "branch_summary" || type === "compaction") && Object.hasOwn(entry, "usage")) {
				add(entry.usage, 0, `${type} usage`);
			}
		}

		for (const entry of entries) {
			if (!isRecord(entry) || entry.type !== "custom" || entry.customType !== ADVISOR_ENTRY_TYPE) continue;
			const record = entry.data;
			if (!isRecord(record) || record.called !== true) continue;
			if (!isRecord(record.usage)) {
				hasUsage = true;
				accumulator.add(record.usage, false, "advisor call");
				continue;
			}
			const next = normalizeRunUsage(record.usage)!;
			const incomplete = Boolean(next.incomplete || USAGE_METRICS.some((name) => next[name] === null));
			if (incomplete) {
				// appendUsage rejects this record; the custom entry is the only
				// authoritative accounting surface for the called advisor.
				hasUsage = true;
				next.incomplete = true;
				accumulator.add(record.usage, false, "advisor call");
				accumulator.inheritDiagnostics(next);
				customTurns += next.turns;
				continue;
			}

			const model = isRecord(record.model) ? record.model : {};
			const provider = typeof model.provider === "string" ? model.provider : undefined;
			const modelId = typeof model.model === "string" ? model.model : undefined;
			const represented = piAdvisorUsage.find((candidate) => {
				if (candidate.matched) return false;
				const candidateProvider = typeof candidate.entry.provider === "string" ? candidate.entry.provider : undefined;
				const candidateModel = typeof candidate.entry.model === "string" ? candidate.entry.model : undefined;
				return (!provider || !candidateProvider || provider === candidateProvider) &&
					(!modelId || !candidateModel || modelId === candidateModel) &&
					USAGE_METRICS.every((name) => candidate.usage[name] === next[name]);
			});
			if (represented) {
				represented.matched = true;
				continue;
			}
			// A complete record still needs accounting when appendUsage was absent.
			hasUsage = true;
			accumulator.add(record.usage, false, "advisor call");
			accumulator.inheritDiagnostics(next);
			customTurns += next.turns;
		}
	}
	const total = accumulator.finish();
	total.turns += customTurns;
	return {
		...total,
		latestCacheHitRate,
		hasUsage,
	};
}

/** Return the known parent cost baseline, or null when any contributed cost is unknown. */
export function sumMainSessionCost(entries: readonly unknown[]): number | null {
	return summarizeMainSessionUsage(entries).cost;
}

export function createTranscriptCostCache(maxEntries = DEFAULT_CACHE_MAX_ENTRIES): TranscriptCostCache {
	const limit = Math.max(1, Math.floor(maxEntries));
	const store = new Map<string, CachedTranscriptCost>();
	return {
		get size(): number {
			return store.size;
		},
		get(key: string): CachedTranscriptCost | undefined {
			return store.get(key);
		},
		set(key: string, value: CachedTranscriptCost): void {
			if (store.has(key)) {
				store.delete(key);
			} else if (store.size >= limit) {
				const oldestKey = store.keys().next().value;
				if (oldestKey !== undefined) store.delete(oldestKey);
			}
			store.set(key, value);
		},
		clear(): void {
			store.clear();
		},
	};
}

function extractRunRecords(parsed: unknown): Record<string, unknown>[] {
	let rawList: unknown[] = [];
	if (Array.isArray(parsed)) {
		rawList = parsed;
	} else if (isRecord(parsed)) {
		if (Array.isArray(parsed.runs)) rawList = parsed.runs;
		else if (isRecord(parsed.runs)) rawList = Object.values(parsed.runs);
	}

	// Duplicate ids represent a replaced record, not another attempt.
	const byId = new Map<string, number>();
	const deduped: Record<string, unknown>[] = [];
	for (const item of rawList) {
		if (!isRecord(item)) continue;
		const id = typeof item.id === "string" && item.id.length > 0 ? item.id : undefined;
		if (id === undefined) {
			deduped.push(item);
			continue;
		}
		const existingIndex = byId.get(id);
		if (existingIndex !== undefined) deduped[existingIndex] = item;
		else {
			byId.set(id, deduped.length);
			deduped.push(item);
		}
	}
	return deduped;
}

const RUNS_DIR = "subagents";
const LEGACY_RUNS_DIR = "tmux-subagents";

async function discoverStandaloneSessionFile(
	run: Record<string, unknown>,
	agentDir: string,
	sessionId: string,
	preferredRoot: string = RUNS_DIR,
): Promise<string | undefined> {
	const runDir = typeof run.runDir === "string" && run.runDir.trim().length > 0 ? run.runDir.trim() : undefined;
	const runId = typeof run.id === "string" && run.id.trim().length > 0 ? run.id.trim() : undefined;
	const candidateDirs: string[] = [];
	if (runDir) {
		candidateDirs.push(path.join(runDir, "session"));
	} else if (runId) {
		const fallbackRoot = preferredRoot === RUNS_DIR ? LEGACY_RUNS_DIR : RUNS_DIR;
		candidateDirs.push(
			path.join(agentDir, preferredRoot, sessionId, runId, "session"),
			path.join(agentDir, fallbackRoot, sessionId, runId, "session"),
		);
	}
	for (const sessionDir of candidateDirs) {
		let entries: string[];
		try {
			entries = await readdir(sessionDir);
		} catch {
			continue;
		}
		const jsonl = entries.filter((name) => name.endsWith(".jsonl"));
		if (jsonl.length === 0) continue;
		const match =
			(runId ? jsonl.find((name) => name.endsWith(`_${runId}.jsonl`)) : undefined) ??
			(jsonl.length === 1 ? jsonl[0] : undefined);
		if (match) return path.join(sessionDir, match);
	}
	return undefined;
}

async function readRunsFile(runsPath: string): Promise<Record<string, unknown>[] | undefined> {
	let raw: string;
	try {
		raw = await readFile(runsPath, "utf8");
	} catch (err) {
		if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return undefined;
		return [];
	}
	if (!raw.trim()) return [];
	try {
		return extractRunRecords(JSON.parse(raw));
	} catch {
		return [];
	}
}

interface RunUsageEntry {
	run: Record<string, unknown>;
	index: number;
	usage: RunUsage | undefined;
}

interface TranscriptUsageRead {
	usage?: RunUsage;
	warning?: string;
	/** Actual finite coverage after open live suffixes are bounded by EOF. */
	coverage?: TranscriptRange[];
}

function runFromLine(run: Record<string, unknown>): number {
	return toNonNegInt(run.usageFromLine);
}

function hasUsageRange(usage: RunUsage): boolean {
	return (
		typeof usage.fromLine === "number" &&
		typeof usage.toLine === "number" &&
		usage.toLine >= usage.fromLine
	);
}

function recordedRunUsage(entry: RunUsageEntry): RunUsage | undefined {
	const usage = normalizeRunUsage(entry.run.usage);
	if (!usage) return undefined;
	if (usage.incomplete && (usage.warnings?.length ?? 0) === 0) {
		return addWarning(usage, `run ${entry.index + 1}: persisted usage has unknown fields; accounting incomplete`);
	}
	return usage;
}

async function readTranscriptUsage(
	filePath: string,
	fromLine: number,
	cache?: TranscriptCostCache,
): Promise<TranscriptUsageRead> {
	let st: { mtimeMs: number; size: number };
	try {
		st = await stat(filePath);
	} catch {
		return { warning: `transcript unavailable from line ${fromLine + 1}; accounting incomplete` };
	}

	const cacheKey = `${filePath}\0${fromLine}`;
	const cached = cache?.get(cacheKey);
	if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
		if (cached.usage) return { usage: cached.usage, ...(cached.warning ? { warning: cached.warning } : {}) };
		if (cached.warning) return { warning: cached.warning };
		// Compatibility with callers that populated the old numeric-only cache.
		const legacy = unknownUsage("legacy cached cost baseline; token usage unknown");
		legacy.cost = cached.cost;
		return { usage: legacy };
	}

	let usage: RunUsage | undefined;
	try {
		usage = await readSessionUsage(filePath, { fromLine });
	} catch {
		usage = undefined;
	}
	const result: TranscriptUsageRead = usage
		? { usage }
		: { warning: `transcript has no readable usage from line ${fromLine + 1}; accounting incomplete` };
	cache?.set(cacheKey, {
		mtimeMs: st.mtimeMs,
		size: st.size,
		cost: usage?.cost ?? null,
		...(usage ? { usage } : {}),
		...(result.warning ? { warning: result.warning } : {}),
	});
	return result;
}

interface TranscriptRange {
	fromLine: number;
	toLine: number;
}

function mergeTranscriptRanges(ranges: readonly { fromLine: number; toLine?: number }[]): TranscriptRange[] {
	const sorted = ranges
		.map((range) => ({
			fromLine: Math.max(0, Math.floor(range.fromLine)),
			toLine: range.toLine === undefined ? Number.POSITIVE_INFINITY : Math.max(0, Math.floor(range.toLine)),
		}))
		.sort((a, b) => a.fromLine - b.fromLine || a.toLine - b.toLine);
	const merged: TranscriptRange[] = [];
	for (const range of sorted) {
		const previous = merged.at(-1);
		if (previous && range.fromLine <= previous.toLine) {
			previous.toLine = Math.max(previous.toLine, range.toLine);
		} else {
			merged.push({ ...range });
		}
	}
	return merged;
}

interface SharedFileRange {
	fromLine: number;
	toLine?: number;
	entry: RunUsageEntry;
}

interface SharedFilePlan {
	/** Explicit settled ranges and genuinely live suffixes; never inferred settled ends. */
	ranges: SharedFileRange[];
	/** Unranged settled snapshots remain independent persisted contributions. */
	snapshots: RunUsageEntry[];
	missing: RunUsageEntry[];
	overlap: boolean;
}

/** Plan shared-file attribution from range evidence, not from whether a run is live. */
function planSharedFileRanges(entries: readonly RunUsageEntry[]): SharedFilePlan {
	const ranges: SharedFileRange[] = [];
	const snapshots: RunUsageEntry[] = [];
	const missing: RunUsageEntry[] = [];
	for (const entry of entries) {
		const isLive = LIVE_RUN_STATUSES.has(typeof entry.run.status === "string" ? entry.run.status : "");
		const ranged = entry.usage && hasUsageRange(entry.usage);
		if (isLive) {
			ranges.push({
				fromLine: ranged ? (entry.usage!.fromLine ?? 0) : runFromLine(entry.run),
				entry,
			});
		} else if (ranged) {
			ranges.push({
				fromLine: entry.usage!.fromLine ?? 0,
				toLine: entry.usage!.toLine,
				entry,
			});
		} else if (entry.usage) {
			snapshots.push(entry);
		} else {
			missing.push(entry);
		}
	}

	const uniqueRanges = new Map<string, TranscriptRange>();
	for (const range of ranges) {
		const normalized = { fromLine: range.fromLine, toLine: range.toLine ?? Number.POSITIVE_INFINITY };
		uniqueRanges.set(`${normalized.fromLine}\0${normalized.toLine}`, normalized);
	}
	let overlap = false;
	let groupEnd = Number.NEGATIVE_INFINITY;
	for (const range of [...uniqueRanges.values()].sort((a, b) => a.fromLine - b.fromLine || a.toLine - b.toLine)) {
		if (range.fromLine < groupEnd) overlap = true;
		groupEnd = Math.max(groupEnd, range.toLine);
	}
	return { ranges, snapshots, missing, overlap };
}

function usageAtLeast(left: RunUsage, right: RunUsage): boolean {
	return left.turns >= right.turns && USAGE_METRICS.every((name) => {
		const a = left[name];
		const b = right[name];
		// Null is an unobserved field, not evidence that the other baseline is
		// ahead. Known fields still determine whether the transcript is lagging.
		return a === null || b === null || a >= b;
	});
}

interface RecordedRangeUsage {
	recorded?: RunUsage;
	lagging: boolean;
}

/** Reconcile the readable union without discarding persisted ranges not yet flushed. */
function recordedUsageForReadCoverage(
	plan: SharedFilePlan,
	sessionFile: string,
	read: TranscriptUsageRead,
): RecordedRangeUsage {
	if (plan.overlap || !read.usage || !read.coverage) return { lagging: false };
	const recorded = sumUsageAttributions(plan.ranges.flatMap((range) =>
		range.entry.usage ? [{ sessionFile, usage: range.entry.usage }] : [],
	));
	// A strictly larger persisted baseline is transcript lag. A larger transcript
	// remains authoritative when a live run has added work since its RPC snapshot.
	const lagging = Boolean(
		recorded && usageAtLeast(recorded, read.usage) && !usageAtLeast(read.usage, recorded),
	);
	return { ...(recorded ? { recorded } : {}), lagging };
}

/** Diagnostics survive a transcript reread without adding a second set of metrics. */
function inheritPersistedDiagnostics(usage: RunUsage, entries: readonly RunUsageEntry[]): RunUsage {
	const inherited = normalizeRunUsage(usage) ?? zeroUsage();
	inherited.incomplete = Boolean(
		inherited.incomplete || entries.some((entry) => entry.usage?.incomplete),
	);
	inherited.warnings = [...new Set([
		...(inherited.warnings ?? []),
		...entries.flatMap((entry) => entry.usage?.warnings ?? []),
	])].slice(0, MAX_ACCOUNTING_WARNINGS);
	return inherited;
}

function persistedPlanFallback(
	plan: SharedFilePlan,
	entries: readonly RunUsageEntry[],
	sessionFile: string,
	warning: string,
): RunUsage {
	const persisted = sumUsageAttributions(entries.flatMap((entry) =>
		entry.usage ? [{ sessionFile, usage: entry.usage }] : [],
	));
	let fallback = persisted ?? unknownUsage(warning);
	if (persisted) fallback = addWarning(fallback, warning);
	for (const entry of plan.missing) {
		fallback = addWarning(fallback, `run ${entry.index + 1}: no persisted usage or explicit range; accounting incomplete`);
	}
	if (plan.overlap) fallback = addWarning(fallback, "ambiguous overlapping transcript ranges; accounting incomplete");
	return fallback;
}

/** Read exactly a union of half-open JSONL ranges, excluding inherited gaps. */
async function readTranscriptUsageRanges(
	filePath: string,
	ranges: readonly { fromLine: number; toLine?: number }[],
): Promise<TranscriptUsageRead> {
	const mergedRanges = mergeTranscriptRanges(ranges);
	if (mergedRanges.length === 0) return { warning: "no transcript ranges selected; accounting incomplete" };
	let content: string;
	try {
		content = await readFile(filePath, "utf8");
	} catch {
		return { warning: "transcript unavailable for shared ranges; accounting incomplete" };
	}

	const lines = content.split("\n");
	const physicalLineCount = lines.length > 0 && lines.at(-1) === "" ? lines.length - 1 : lines.length;
	const coverage = mergedRanges.map((range) => {
		const fromLine = Math.min(range.fromLine, physicalLineCount);
		const requestedToLine = range.toLine === Number.POSITIVE_INFINITY ? physicalLineCount : range.toLine;
		return { fromLine, toLine: Math.max(fromLine, Math.min(requestedToLine, physicalLineCount)) };
	});
	const accumulator = createUsageAccumulator();
	for (const range of mergedRanges) {
		if (range.fromLine > physicalLineCount || (Number.isFinite(range.toLine) && range.toLine > physicalLineCount)) {
			accumulator.warn(`transcript range ${range.fromLine + 1}-${range.toLine === Number.POSITIVE_INFINITY ? "EOF" : range.toLine} exceeds ${physicalLineCount} lines; accounting incomplete`);
		}
	}
	const contains = (index: number): boolean => mergedRanges.some((range) =>
		index >= range.fromLine && index < range.toLine,
	);
	for (const [index, line] of lines.entries()) {
		if (!contains(index) || !line.trim()) continue;
		let entry: unknown;
		try {
			entry = JSON.parse(line);
		} catch {
			accumulator.warn(`line ${index + 1}: corrupt JSON; usage line skipped`);
			continue;
		}
		if (!isRecord(entry)) continue;
		const label = `line ${index + 1}`;
		if (entry.type === "message" && isRecord(entry.message)) {
			const role = entry.message.role;
			if (role === "assistant" || (role === "toolResult" && Object.hasOwn(entry.message, "usage"))) {
				accumulator.add(entry.message.usage, role === "assistant", label);
			}
		} else if (entry.type === "usage" && entry.kind === "advisor") {
			accumulator.add(entry.usage, false, label);
		} else if ((entry.type === "branch_summary" || entry.type === "compaction") && Object.hasOwn(entry, "usage")) {
			accumulator.add(entry.usage, false, label);
		}
	}

	if (!accumulator.sawUsage && !accumulator.hasWarnings) {
		return { warning: "transcript has no readable usage in shared ranges; accounting incomplete" };
	}
	const fromLine = mergedRanges[0]!.fromLine;
	const toLine = mergedRanges.reduce((max, range) =>
		Math.max(max, range.toLine === Number.POSITIVE_INFINITY ? physicalLineCount : range.toLine),
		0,
	);
	return { usage: accumulator.finish({ fromLine, toLine: Math.max(fromLine, toLine) }), coverage };
}

function usageAfterTranscriptRead(read: TranscriptUsageRead, recorded: RunUsage | undefined): RunUsage {
	if (read.usage) return reconcileUsageSnapshots(recorded, read.usage) ?? read.usage;
	const warning = read.warning ?? "transcript usage unavailable; accounting incomplete";
	return recorded ? addWarning(recorded, warning) : unknownUsage(warning);
}

/** Legacy records have no toLine; retain the historical latest/max baseline fallback. */
function aggregateLegacyRanges(entries: readonly RunUsageEntry[]): RunUsage {
	const byFromLine = new Map<number, RunUsageEntry>();
	let total: RunUsage | undefined;
	for (const entry of entries) {
		if (!entry.usage) {
			total = mergeUsage(total, unknownUsage(`run ${entry.index + 1}: no persisted usage; accounting incomplete`));
			continue;
		}
		const fromLine = hasUsageRange(entry.usage) ? (entry.usage.fromLine ?? 0) : runFromLine(entry.run);
		const previous = byFromLine.get(fromLine);
		if (!previous) {
			byFromLine.set(fromLine, entry);
			continue;
		}
		const previousCost = previous.usage?.cost;
		const cost = entry.usage.cost;
		if (previousCost === null || previousCost === undefined || (cost !== null && cost !== undefined && cost >= previousCost)) {
			byFromLine.set(fromLine, entry);
		}
	}
	for (const [fromLine, entry] of [...byFromLine.entries()].sort(([a], [b]) => a - b)) {
		let usage = entry.usage ?? unknownUsage(`run ${entry.index + 1}: no persisted usage; accounting incomplete`);
		usage = addWarning(usage, `run ${entry.index + 1}: shared transcript unavailable; baseline at line ${fromLine + 1} retained`);
		total = mergeUsage(total, usage);
	}
	return total ?? zeroUsage();
}

function subagentResult(
	usage: RunUsage,
	runCount: number,
	hasLiveRuns: boolean,
	onWarning?: (warning: string) => void,
	degraded: readonly string[] = [],
): SubagentSessionCostResult {
	const result: SubagentSessionCostResult = {
		...usage,
		runCount,
		hasLiveRuns,
		...(degraded.length > 0 ? { degraded: [...degraded] } : {}),
	};
	if (onWarning) {
		for (const warning of result.warnings ?? []) onWarning(warning);
	}
	return result;
}

/**
 * Read per-session worker usage from canonical `<agentDir>/subagents` runs,
 * falling back to legacy `tmux-subagents` only when canonical runs.json is absent.
 * Shared transcript ranges are read as a deduplicated union; persisted
 * half-open ranges use the shared attribution contract as a fallback.
 * Missing data never becomes 0.
 */
export async function readSubagentSessionCost(
	agentDir: string,
	sessionId: string,
	cache?: TranscriptCostCache,
	onWarning?: (warning: string) => void,
): Promise<SubagentSessionCostResult> {
	if (!agentDir || !sessionId) return subagentResult(zeroUsage(), 0, false, onWarning);

	const degraded: string[] = [];
	const effectiveCache = safeTranscriptCache(cache, (message) => noteDegradation(degraded, message));

	const primaryRuns = await readRunsFile(path.join(agentDir, RUNS_DIR, sessionId, "runs.json"));
	const root = primaryRuns !== undefined ? RUNS_DIR : LEGACY_RUNS_DIR;
	const runs = primaryRuns ?? (await readRunsFile(path.join(agentDir, LEGACY_RUNS_DIR, sessionId, "runs.json"))) ?? [];
	if (runs.length === 0) return subagentResult(zeroUsage(), 0, false, onWarning, degraded);

	const entries: RunUsageEntry[] = runs.map((run, index) => {
		const entry: RunUsageEntry = { run, index, usage: undefined };
		entry.usage = recordedRunUsage(entry);
		return entry;
	});
	const hasLiveRuns = entries.some((entry) => LIVE_RUN_STATUSES.has(typeof entry.run.status === "string" ? entry.run.status : ""));
	const bySessionFile = new Map<string, { sessionFile: string; entries: RunUsageEntry[] }>();
	const withoutSessionFile: RunUsageEntry[] = [];

	for (const entry of entries) {
		const { run } = entry;
		const status = typeof run.status === "string" ? run.status : "";
		const isLive = LIVE_RUN_STATUSES.has(status);
		let sessionFile =
			typeof run.sessionFile === "string" && run.sessionFile.trim().length > 0 ? run.sessionFile : undefined;
		const isStandalone = !run.mode || run.mode === "standalone";
		if (!sessionFile && (isLive || entry.usage?.cost === null || entry.usage === undefined) && isStandalone) {
			sessionFile = await discoverStandaloneSessionFile(run, agentDir, sessionId, root);
		}
		if (!sessionFile) {
			withoutSessionFile.push(entry);
			continue;
		}
		const key = path.resolve(sessionFile);
		const group = bySessionFile.get(key);
		if (group) group.entries.push(entry);
		else bySessionFile.set(key, { sessionFile, entries: [entry] });
	}

	let total: RunUsage | undefined;
	for (const entry of withoutSessionFile) {
		// A queued run has not performed work yet; a running/settled run with no
		// telemetry is unknown rather than a fabricated zero.
		const usage = entry.usage ?? (entry.run.status === "queued"
			? zeroUsage()
			: unknownUsage(`run ${entry.index + 1}: transcript unavailable; accounting incomplete`));
		total = mergeUsage(total, usage);
	}

	for (const { sessionFile, entries: group } of bySessionFile.values()) {
		const hasRangeEvidence = group.some((entry) => entry.usage && hasUsageRange(entry.usage));
		if (group.length === 1) {
			const entry = group[0]!;
			const status = typeof entry.run.status === "string" ? entry.run.status : "";
			const isLive = LIVE_RUN_STATUSES.has(status);
			if (!isLive && entry.usage && entry.usage.cost !== null) {
				total = mergeUsage(total, entry.usage);
				continue;
			}
			if (!hasRangeEvidence) {
				const read = await readTranscriptUsage(sessionFile, runFromLine(entry.run), effectiveCache);
				total = mergeUsage(total, usageAfterTranscriptRead(read, entry.usage));
				continue;
			}
		}

		if (hasRangeEvidence) {
			const plan = planSharedFileRanges(group);
			const groupHasLive = group.some((entry) =>
				LIVE_RUN_STATUSES.has(typeof entry.run.status === "string" ? entry.run.status : ""),
			);
			const persisted = sumUsageAttributions(group.flatMap((entry) =>
				entry.usage ? [{ sessionFile, usage: entry.usage }] : [],
			));
			if (!groupHasLive && !plan.overlap && plan.missing.length === 0 && persisted && !persisted.incomplete) {
				total = mergeUsage(total, persisted);
				continue;
			}

			const read = await readTranscriptUsageRanges(sessionFile, plan.ranges);
			if (read.usage) {
				const recorded = recordedUsageForReadCoverage(plan, sessionFile, read);
				let usage = recorded.recorded
					? reconcileUsageSnapshots(recorded.recorded, read.usage) ?? read.usage
					: read.usage;
				if (recorded.lagging) {
					usage = addWarning(usage, "transcript coverage lags persisted usage; known baseline retained; accounting incomplete");
				}
				usage = inheritPersistedDiagnostics(usage, group);
				if (plan.overlap) usage = addWarning(usage, "ambiguous overlapping transcript ranges; accounting incomplete");
				for (const entry of plan.missing) {
					usage = addWarning(usage, `run ${entry.index + 1}: no persisted usage or explicit range; accounting incomplete`);
				}
				for (const entry of plan.snapshots) usage = mergeUsage(usage, entry.usage) ?? usage;
				total = mergeUsage(total, usage);
			} else {
				total = mergeUsage(total, persistedPlanFallback(
					plan,
					group,
					sessionFile,
					read.warning ?? "transcript usage unavailable; accounting incomplete",
				));
			}
			continue;
		}

		// Wholly legacy records have no explicit range evidence. Retain their
		// historical suffix/max-baseline contract; mixed groups never use it.
		const minFromLine = Math.min(...group.map((entry) => runFromLine(entry.run)));
		const read = await readTranscriptUsage(sessionFile, minFromLine, effectiveCache);
		if (read.usage) {
			total = mergeUsage(total, read.usage);
			continue;
		}
		let fallback = aggregateLegacyRanges(group);
		if (read.warning) fallback = addWarning(fallback, read.warning);
		total = mergeUsage(total, fallback);
	}

	return subagentResult(total ?? zeroUsage(), runs.length, hasLiveRuns, onWarning, degraded);
}

/**
 * Deterministic currency formatting:
 * - Clamp negative / NaN / non-finite to 0
 * - Strictly below $1.00 -> 3 decimal places ($0.000, $0.810)
 * - At or above $1.00 (including values that round to $1.000) -> 2 decimal places ($1.00, $4.55)
 */
export function formatCurrency(amount: number): string {
	const safe = toFiniteNonNegative(amount) ?? 0;
	const threeDec = safe.toFixed(3);
	if (Number(threeDec) < 1) {
		return `$${threeDec}`;
	}
	return `$${safe.toFixed(2)}`;
}

function sanitizeSingleLine(text: string): string {
	return text
		.replace(/[\x00-\x1f\x7f]/g, " ")
		.replace(/ +/g, " ")
		.trim();
}

type DisplayUsage = RunUsage & { latestCacheHitRate?: number; hasUsage?: boolean; degraded?: string[] };

function isKnownMetric(value: number | null | undefined): value is number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function displayMetric(value: number | null | undefined): string {
	return isKnownMetric(value) ? formatTokens(value) : "unknown";
}

function displayCost(value: number | null | undefined, digits = 3): string {
	return isKnownMetric(value) ? `$${value.toFixed(digits)}` : "cost unknown";
}

function hasExtendedUsage(usage: DisplayUsage): boolean {
	return (
		Object.hasOwn(usage, "promptTokens") ||
		Object.hasOwn(usage, "cacheHitRate") ||
		Object.hasOwn(usage, "incomplete") ||
		Object.hasOwn(usage, "warnings")
	);
}

function usageHasWork(usage: DisplayUsage): boolean {
	if (typeof usage.hasUsage === "boolean") return usage.hasUsage;
	return Boolean(
		usage.incomplete ||
		usage.latestCacheHitRate !== undefined ||
		[usage.input, usage.output, usage.cacheRead, usage.cacheWrite, usage.cost].some(
			(value) => isKnownMetric(value) && value > 0,
		),
	);
}

function derivedPromptForDisplay(usage: DisplayUsage): number | null {
	if (Object.hasOwn(usage, "promptTokens")) return usage.promptTokens ?? null;
	if (!isKnownMetric(usage.input) || !isKnownMetric(usage.cacheRead) || !isKnownMetric(usage.cacheWrite)) return null;
	return usage.input + usage.cacheRead + usage.cacheWrite;
}

function hitRatePercentForDisplay(usage: DisplayUsage): number | null {
	if (!hasExtendedUsage(usage)) return usage.latestCacheHitRate ?? null;
	const promptTokens = derivedPromptForDisplay(usage);
	if (!isKnownMetric(usage.cacheRead) || !isKnownMetric(promptTokens) || promptTokens <= 0) return null;
	return (usage.cacheRead / promptTokens) * 100;
}

function appendCompactUsage(parts: string[], usage: DisplayUsage): void {
	const extended = hasExtendedUsage(usage);
	const metric = (value: number | null | undefined, prefix: string): void => {
		if (isKnownMetric(value) && value === 0 && !extended) return;
		if (!isKnownMetric(value) && !extended) return;
		parts.push(`${prefix}${displayMetric(value)}`);
	};
	metric(usage.input, "↑");
	metric(usage.output, "↓");
	metric(usage.cacheRead, "R");
	metric(usage.cacheWrite, "W");
	const hitRate = hitRatePercentForDisplay(usage);
	if (extended) {
		parts.push(`CH${hitRate === null ? "unknown" : `${hitRate.toFixed(1)}%`}`);
	} else if ((isKnownMetric(usage.cacheRead) && usage.cacheRead > 0) || (isKnownMetric(usage.cacheWrite) && usage.cacheWrite > 0)) {
		if (hitRate !== null) parts.push(`CH${hitRate.toFixed(1)}%`);
	}
}

function formatDetailedUsage(usage: DisplayUsage): string {
	const hitRate = hitRatePercentForDisplay(usage);
	const parts = [
		`↑${displayMetric(usage.input)}`,
		`↓${displayMetric(usage.output)}`,
		`R${displayMetric(usage.cacheRead)}`,
		`W${displayMetric(usage.cacheWrite)}`,
		`prompt ${displayMetric(derivedPromptForDisplay(usage))}`,
		`CH${hitRate === null ? "unknown" : `${hitRate.toFixed(1)}%`}`,
		displayCost(usage.cost, 6).replace("$", "cost $"),
	];
	if (usage.incomplete) {
		const warningCount = usage.warnings?.length ?? 0;
		const firstWarning = usage.warnings?.[0];
		parts.push(`incomplete (${warningCount} warnings${firstWarning ? `: ${firstWarning}` : ""})`);
	}
	if (usage.degraded?.length) parts.push(`degraded (${usage.degraded.join("; ")})`);
	return parts.join(" ");
}

export function formatSessionCostStatus(params: SessionCostStatusInput, options: { width?: number } = {}): string {
	const { mainCost, subagentCost, runCount, mainUsage, subagentUsage } = params;
	const mainUnknown = mainCost === null || mainCost === undefined;
	const subUnknown = subagentCost === null || subagentCost === undefined;
	const safeMain = toFiniteNonNegative(mainCost) ?? 0;
	const safeSub = toFiniteNonNegative(subagentCost) ?? 0;
	const safeRunCount = toNonNegInt(runCount);
	const total = mainUnknown || subUnknown ? "cost unknown" : formatCurrency(safeMain + safeSub);
	const main = mainUnknown ? "cost unknown" : formatCurrency(safeMain);
	const sub = subUnknown ? "cost unknown" : formatCurrency(safeSub);
	let text = `Total ${total}`;
	if (safeRunCount > 0) {
		const runLabel = safeRunCount === 1 ? "1 run" : `${safeRunCount} runs`;
		text += ` (main ${main} + sub ${sub} · ${runLabel})`;
	}
	const details: string[] = [];
	if (mainUsage && (usageHasWork(mainUsage) || (mainUsage.degraded?.length ?? 0) > 0)) {
		details.push(`main ${formatDetailedUsage(mainUsage)}`);
	}
	if (subagentUsage && (safeRunCount > 0 || (subagentUsage.degraded?.length ?? 0) > 0 || subagentUsage.incomplete)) {
		details.push(`sub ${formatDetailedUsage(subagentUsage)}`);
	}
	if (params.limits && hasVisibleConfiguredLimits(params.limits)) {
		details.push(`limits: ${compactConfiguredLimits(params.limits)}`);
	}
	const line = sanitizeSingleLine(redactSecrets([text, ...details].join(" · ")));
	const width = typeof options.width === "number" && Number.isFinite(options.width) ? options.width : undefined;
	return (width ? wrapDisplayLines([line], width) : [line]).join("\n");
}

const DETAIL_LABEL_WIDTH = 32;
const DETAIL_MAX_LINE_CHARS = 240;
const DETAIL_MAX_LINES = 16;
const DETAIL_OPTION_MAX_CHARS = 32;
const DETAIL_OPTION_MAX_LINES = 20;

export interface SessionCostDetailsOptions {
	labelWidth?: number;
	maxChars?: number;
	maxLines?: number;
	/** Optional terminal width; every rendered line is wrapped to fit. */
	width?: number;
}

function detailMetricTokens(value: number | null | undefined): string {
	return isKnownMetric(value) ? `${Math.round(value)} tokens` : "unknown";
}

function detailUsageMetrics(usage: DisplayUsage, options: { includeRuns?: number } = {}): string {
	const hitRate = hitRatePercentForDisplay(usage);
	const parts: string[] = [];
	if (options.includeRuns !== undefined) parts.push(`runs ${options.includeRuns}`);
	parts.push(`cost ${isKnownMetric(usage.cost) ? `$${usage.cost.toFixed(6)} USD` : "unknown"}`);
	parts.push(`fresh input ${detailMetricTokens(usage.input)}`);
	parts.push(`output ${detailMetricTokens(usage.output)}`);
	parts.push(`cache read ${detailMetricTokens(usage.cacheRead)}`);
	parts.push(`cache write ${detailMetricTokens(usage.cacheWrite)}`);
	parts.push(`prompt total ${detailMetricTokens(derivedPromptForDisplay(usage))}`);
	parts.push(`cache hit ${hitRate === null ? "unknown" : `${hitRate.toFixed(1)}%`}`);
	parts.push(`total ${detailMetricTokens(usage.totalTokens)}`);
	if (usage.warnings?.length) parts.push(`warnings ${usage.warnings.length}`);
	if (usage.incomplete) parts.push("incomplete true");
	if (usage.degraded?.length) parts.push(`degraded ${usage.degraded.join("; ")}`);
	return parts.join(" · ");
}

function usageFreshness(usage: DisplayUsage): "fresh" | "partial" | "unknown" | "unavailable" {
	if (usage.degraded?.length) return "unavailable";
	if (usage.hasUsage === false) return "unknown";
	if (usage.incomplete) return "partial";
	return "fresh";
}

function packDetailValues(items: readonly string[], maxChars: number): string[] {
	const chunks: string[] = [];
	let current = "";
	for (const item of items) {
		const candidate = current ? `${current} · ${item}` : item;
		if (current && candidate.length > maxChars) {
			chunks.push(current);
			current = item;
		} else {
			current = candidate;
		}
	}
	if (current) chunks.push(current);
	return chunks.map((chunk) => boundSessionCostText(chunk, maxChars));
}

function formatLimitGroupDetails(
	name: string,
	group: ConfiguredLimitGroup,
	add: (label: string, value: string) => void,
	valueMaxChars: number,
): void {
	add(`${name} limits`, formatLimitGroupProvenance(group));
	const items = group.limits.map(formatLimitDetail);
	for (const chunk of packDetailValues(items, valueMaxChars)) {
		add(`${name} values`, chunk);
	}
}

/**
 * Read-only bounded details for footer/status drill-down and `/session-cost`.
 * Shows provider-reported usage with units/freshness, explicit unknown values,
 * and configured limits from real owners with source/scope/consumed/remaining.
 */
export function formatSessionCostDetails(
	params: SessionCostStatusInput,
	options: SessionCostDetailsOptions = {},
): string[] {
	const labelWidth = Math.max(
		4,
		Math.min(DETAIL_OPTION_MAX_CHARS, Math.trunc(options.labelWidth ?? DETAIL_LABEL_WIDTH)),
	);
	const maxChars = Math.max(
		labelWidth + 8,
		Math.min(DETAIL_MAX_LINE_CHARS, Math.trunc(options.maxChars ?? DETAIL_MAX_LINE_CHARS)),
	);
	const maxLines = Math.max(1, Math.min(DETAIL_OPTION_MAX_LINES, Math.trunc(options.maxLines ?? DETAIL_MAX_LINES)));
	const valueMaxChars = Math.max(4, maxChars - labelWidth - 1);
	const lines: string[] = [];
	const add = (label: string, value: string): void => {
		const safeLabel = boundSessionCostText(label, labelWidth).padEnd(labelWidth);
		const safeValue = boundSessionCostText(value, valueMaxChars);
		lines.push(`${safeLabel} ${safeValue}`);
	};

	const mainUsage: DisplayUsage = params.mainUsage ?? {
		...unknownUsage("main usage not observed"),
		cost: params.mainCost ?? null,
		latestCacheHitRate: undefined,
		hasUsage: params.mainCost !== null && params.mainCost !== undefined,
	};
	const mainFreshness = usageFreshness(mainUsage);
	if (mainUsage.hasUsage === false) {
		add("main usage", `${mainFreshness} · no main usage observed`);
	} else {
		add("main usage", `${mainFreshness} · ${detailUsageMetrics(mainUsage)}`);
	}

	const subUsage: (DisplayUsage & { runCount?: number }) | undefined =
		params.subagentUsage ??
		(params.subagentCost !== undefined
			? {
					...unknownUsage("subagent usage not observed"),
					cost: params.subagentCost,
					latestCacheHitRate: undefined,
					runCount: params.runCount,
				}
			: undefined);
	if (!subUsage) {
		add("subagent usage", "unknown · no subagent observation");
	} else {
		const subFreshness = usageFreshness(subUsage);
		const runs = subUsage.runCount ?? toNonNegInt(params.runCount);
		if (
			runs === 0 &&
			!subUsage.incomplete &&
			!(subUsage.degraded?.length) &&
			subUsage.hasUsage !== true &&
			isKnownMetric(subUsage.cost) &&
			subUsage.cost === 0
		) {
			add("subagent usage", `${subFreshness} · no subagent runs observed`);
		} else {
			add("subagent usage", `${subFreshness} · ${detailUsageMetrics(subUsage, { includeRuns: runs })}`);
		}
	}

	const mainKnown = isKnownMetric(params.mainCost ?? mainUsage.cost);
	const subKnown = isKnownMetric(params.subagentCost ?? subUsage?.cost);
	const subFreshness = subUsage ? usageFreshness(subUsage) : "unknown";
	const totalFreshness =
		mainFreshness === "unavailable" || subFreshness === "unavailable"
			? "unavailable"
			: mainFreshness === "fresh" && subFreshness === "fresh"
				? "fresh"
				: mainKnown && subKnown
					? "partial"
					: "unknown";
	if (mainKnown && subKnown) {
		const mainValue = params.mainCost ?? mainUsage.cost ?? 0;
		const subValue = params.subagentCost ?? subUsage?.cost ?? 0;
		add(
			"session total",
			`${totalFreshness} · $${(mainValue + subValue).toFixed(6)} USD (main $${mainValue.toFixed(6)} USD + sub $${subValue.toFixed(6)} USD)`,
		);
	} else {
		add("session total", `${totalFreshness} · cost unknown (never a fabricated zero)`);
	}
	add("cost basis", "provider-reported usage/cost only · informational only; no pricing model or provider call");

	const limits = params.limits;
	if (!limits) {
		add("configured limits", "unknown (not read)");
	} else {
		formatLimitGroupDetails("delegation", limits.delegation, add, valueMaxChars);
		formatLimitGroupDetails("gate", limits.gate, add, valueMaxChars);
		formatLimitGroupDetails("advisor", limits.advisor, add, valueMaxChars);
		if (limits.degraded.length > 0) add("degraded limits", limits.degraded.join("; "));
	}
	const authorizedGroup =
		limits?.authorizedRun ?? projectAuthorizedRunGroup(params.authorizedRunOutput);
	if (authorizedGroup) {
		formatLimitGroupDetails("authorized run", authorizedGroup, add, valueMaxChars);
	}
	const verifiedCost = formatAuthorizedVerifiedCostOutput(params.authorizedRunOutput);
	if (verifiedCost) add("verified cost", verifiedCost);

	const width = typeof options.width === "number" && Number.isFinite(options.width) ? Math.max(8, Math.trunc(options.width)) : undefined;
	const fitted = width ? wrapDisplayLines(lines, width) : lines;
	if (fitted.length > maxLines) {
		const kept = fitted.slice(0, maxLines - 1);
		const marker = boundSessionCostText(
			`… details truncated; showing ${kept.length} of ${fitted.length} lines`,
			width ? width : valueMaxChars,
		);
		kept.push(marker);
		return kept;
	}
	return fitted;
}

/**
 * Format token counts for compact footer display, matching Pi's FooterComponent.
 */
export function formatTokens(count: number): string {
	const safe = toFiniteNonNegative(count) ?? 0;
	if (safe < 1000) return safe.toString();
	if (safe < 10000) return `${(safe / 1000).toFixed(1)}k`;
	if (safe < 1000000) return `${Math.round(safe / 1000)}k`;
	if (safe < 10000000) return `${(safe / 1000000).toFixed(1)}M`;
	return `${Math.round(safe / 1000000)}M`;
}

/**
 * Replace home directory prefix with ~ for footer display, matching Pi's FooterComponent.
 */
export function formatCwdForFooter(cwd: string, home?: string): string {
	if (!home) return cwd;
	const resolvedCwd = path.resolve(cwd);
	const resolvedHome = path.resolve(home);
	const relativeToHome = path.relative(resolvedHome, resolvedCwd);
	const isInsideHome =
		relativeToHome === "" ||
		(relativeToHome !== ".." && !relativeToHome.startsWith(`..${path.sep}`) && !path.isAbsolute(relativeToHome));
	if (!isInsideHome) return cwd;
	return relativeToHome === "" ? "~" : `~${path.sep}${relativeToHome}`;
}

/**
 * Render the 2-to-3 footer lines matching Pi's built-in FooterComponent, with
 * combined session cost (`Σ$...`) placed inline next to main-agent `$cost` on line 2.
 */
export function renderSessionCostFooterLines(params: SessionCostFooterParams, width: number): string[] {
	const safeWidth = Math.max(0, Math.floor(Number.isFinite(width) ? width : 0));
	const theme = params.theme ?? IDENTITY_THEME;

	const home = params.home !== undefined ? params.home : process.env.HOME || process.env.USERPROFILE;
	let pwd = redactSecrets(formatCwdForFooter(params.cwd || "", home));
	if (params.branch) {
		pwd = `${pwd} (${params.branch})`;
	}
	if (params.sessionName) {
		pwd = `${pwd} • ${params.sessionName}`;
	}
	const pwdLine = truncateToWidth(theme.fg("dim", pwd), safeWidth, theme.fg("dim", "..."));

	const usage = params.usage;
	const subagentUsage = params.subagentUsage;
	const safeMainCost = toFiniteNonNegative(usage.cost) ?? 0;
	const safeSubCost = toFiniteNonNegative(params.subagentCost) ?? 0;
	const safeRunCount = toNonNegInt(params.runCount);
	const mainHasUsage = usageHasWork(usage) || (usage.degraded?.length ?? 0) > 0;
	const subHasUsage = Boolean(
		subagentUsage && (safeRunCount > 0 || (subagentUsage.degraded?.length ?? 0) > 0),
	);
	const mainCostUnknown = usage.cost === null || usage.cost === undefined;
	const subCostUnknown = params.subagentCost === null || params.subagentCost === undefined;

	const statsParts: string[] = [];
	if (mainHasUsage) appendCompactUsage(statsParts, usage);
	const showCosts =
		(mainHasUsage && hasExtendedUsage(usage)) ||
		subHasUsage ||
		safeMainCost > 0 ||
		safeSubCost > 0 ||
		safeRunCount > 0 ||
		mainCostUnknown ||
		subCostUnknown;
	if (showCosts) {
		statsParts.push(mainCostUnknown ? "cost unknown" : `$${safeMainCost.toFixed(3)}`);
		const total = mainCostUnknown || subCostUnknown ? "unknown" : formatCurrency(safeMainCost + safeSubCost);
		statsParts.push(`Σ${total}`);
	}
	if (subagentUsage && subHasUsage) {
		const subParts: string[] = [];
		appendCompactUsage(subParts, subagentUsage);
		subParts.push(displayCost(subagentUsage.cost, 6));
		if (subagentUsage.incomplete) subParts.push(`incomplete (${subagentUsage.warnings?.length ?? 0} warnings)`);
		if (subagentUsage.degraded?.length) {
			subParts.push(`degraded (${boundSessionCostText(subagentUsage.degraded.join("; "), 120)})`);
		}
		statsParts.push(`sub ${subParts.join(" ")}`);
	}
	if (mainHasUsage && usage.incomplete) {
		statsParts.push(`incomplete (${usage.warnings?.length ?? 0} warnings)`);
	}
	if (mainHasUsage && usage.degraded?.length) {
		statsParts.push(`degraded (${boundSessionCostText(usage.degraded.join("; "), 120)})`);
	}

	const contextUsage = params.contextUsage;
	const contextWindow = contextUsage?.contextWindow ?? params.model?.contextWindow ?? 0;
	const contextPercentValue = contextUsage?.percent ?? 0;
	const contextPercent = contextUsage?.percent !== null ? contextPercentValue.toFixed(1) : "?";
	const contextPercentDisplay =
		contextPercent === "?"
			? `?/${formatTokens(contextWindow)}`
			: `${contextPercent}%/${formatTokens(contextWindow)}`;
	let contextPercentStr: string;
	if (contextPercentValue > 90) {
		contextPercentStr = theme.fg("error", contextPercentDisplay);
	} else if (contextPercentValue > 70) {
		contextPercentStr = theme.fg("warning", contextPercentDisplay);
	} else {
		contextPercentStr = contextPercentDisplay;
	}
	statsParts.push(contextPercentStr);

	let statsLeft = statsParts.join(" ");
	let statsLeftWidth = visibleWidth(statsLeft);
	if (statsLeftWidth > safeWidth) {
		statsLeft = truncateToWidth(statsLeft, safeWidth, "...");
		statsLeftWidth = visibleWidth(statsLeft);
	}

	const minPadding = 2;
	const modelName = boundSessionCostText(params.model?.id || "no-model", 120);
	let rightSideWithoutProvider = modelName;
	if (params.model?.reasoning) {
		const thinkingLevel = params.thinkingLevel || "off";
		rightSideWithoutProvider =
			thinkingLevel === "off" ? `${modelName} • thinking off` : `${modelName} • ${thinkingLevel}`;
	}

	let rightSide = rightSideWithoutProvider;
	if ((params.availableProviderCount ?? 0) > 1 && params.model?.provider) {
		rightSide = `(${params.model.provider}) ${rightSideWithoutProvider}`;
		if (statsLeftWidth + minPadding + visibleWidth(rightSide) > safeWidth) {
			rightSide = rightSideWithoutProvider;
		}
	}

	// Extended accounting can be verbose. At narrow widths, preserve the model
	// selector and truncate the drill-down instead of truncating the model name.
	if ((hasExtendedUsage(usage) || subagentUsage) && statsLeftWidth + minPadding + visibleWidth(rightSide) > safeWidth) {
		const availableForStats = safeWidth - minPadding - visibleWidth(rightSide);
		if (availableForStats > 0) {
			statsLeft = truncateToWidth(statsLeft, availableForStats, "...");
			statsLeftWidth = visibleWidth(statsLeft);
		}
	}

	const rightSideWidth = visibleWidth(rightSide);
	const totalNeeded = statsLeftWidth + minPadding + rightSideWidth;
	let statsLine: string;
	if (totalNeeded <= safeWidth) {
		const padding = " ".repeat(safeWidth - statsLeftWidth - rightSideWidth);
		statsLine = statsLeft + padding + rightSide;
	} else {
		const availableForRight = safeWidth - statsLeftWidth - minPadding;
		if (availableForRight > 0) {
			const truncatedRight = truncateToWidth(rightSide, availableForRight, "");
			const truncatedRightWidth = visibleWidth(truncatedRight);
			const padding = " ".repeat(Math.max(0, safeWidth - statsLeftWidth - truncatedRightWidth));
			statsLine = statsLeft + padding + truncatedRight;
		} else {
			statsLine = statsLeft;
		}
	}

	const dimStatsLeft = theme.fg("dim", statsLeft);
	const remainder = statsLine.slice(statsLeft.length);
	const dimRemainder = theme.fg("dim", remainder);
	const lines = [pwdLine, dimStatsLeft + dimRemainder];

	if (params.limits && hasVisibleConfiguredLimits(params.limits)) {
		for (const groupLine of compactConfiguredLimitGroups(params.limits)) {
			const compact = `limits: ${groupLine}`;
			lines.push(truncateToWidth(theme.fg("dim", compact), safeWidth, theme.fg("dim", "...")));
		}
	}

	if (params.extensionStatuses && params.extensionStatuses.size > 0) {
		const sortedStatuses = Array.from(params.extensionStatuses.entries())
			.sort(([a], [b]) => a.localeCompare(b))
			.map(([, text]) => boundSessionCostText(sanitizeSingleLine(text), 240));
		const statusLine = sortedStatuses.join(" ");
		lines.push(truncateToWidth(statusLine, safeWidth, theme.fg("dim", "...")));
	}

	return lines;
}
