// Child session usage parsing for the subagent extension.
//
// Child Pi processes persist their transcript as JSONL under their session
// directory. We sum the usage reported on assistant messages (and any nested
// LLM work recorded on tool results) so `subagent_status`
// overlay can show tokens and cost per run.
//
// A forked child inherits its parent's transcript verbatim, and a resumed run
// keeps the entries written by its earlier attempts. Summing the whole file
// would report that inherited context as work this run did, double-counting
// every token across parent and child. Callers therefore pass `fromLine`, the
// number of leading lines the run inherited, and only the remainder is
// attributed to the run.
//
// Provider fields are independently nullable. In particular, an absent output
// or cost is not a zero, and a hit rate is derived only when all three Pi prompt
// buckets are known and their sum is positive. Corrupt JSONL is skipped with a
// warning: valid baselines survive, while `incomplete` prevents those baselines
// from being presented as a complete total.

import { readFile } from "node:fs/promises";

import { redactSecrets } from "../orchestrator/events.ts";

export type UsageMetric = number | null;

export interface RunUsage {
	/** Uncached input tokens (Pi's `input` bucket). */
	input: UsageMetric;
	output: UsageMetric;
	cacheRead: UsageMetric;
	cacheWrite: UsageMetric;
	/** Provider-reported total tokens; independent of the derived prompt total. */
	totalTokens: UsageMetric;
	cost: UsageMetric;
	turns: number;
	/** Derived as uncached input + cache read + cache write when all are known. */
	promptTokens?: UsageMetric;
	/** Derived ratio cacheRead / promptTokens, not a percentage. */
	cacheHitRate?: UsageMetric;
	/** True when a contributing prompt bucket was corrupt, making derived prompt metrics unknown. */
	promptMetricsUnknown?: boolean;
	/** True when any provider field or transcript line is missing/corrupt. */
	incomplete?: boolean;
	/** Stable, bounded diagnostics; volatile session and entry ids are excluded. */
	warnings?: string[];
	/** Half-open transcript range [fromLine, toLine), when read from JSONL. */
	fromLine?: number;
	toLine?: number;
}

export interface ReadSessionUsageOptions {
	fromLine?: number;
	onWarning?: (warning: string) => void;
}

interface RawUsage {
	input?: unknown;
	output?: unknown;
	cacheRead?: unknown;
	cacheWrite?: unknown;
	totalTokens?: unknown;
	cost?: unknown;
}

type MetricName = "input" | "output" | "cacheRead" | "cacheWrite" | "totalTokens" | "cost";
const METRICS: readonly MetricName[] = ["input", "output", "cacheRead", "cacheWrite", "totalTokens", "cost"];
const MAX_WARNINGS = 50;
const MAX_WARNING_CHARS = 240;

interface MetricBaseline {
	sum: number;
	valid: number;
	missing: boolean;
	invalid: boolean;
}

interface Accumulator {
	metrics: Record<MetricName, MetricBaseline>;
	turns: number;
	sawUsage: boolean;
	incomplete: boolean;
	warnings: string[];
	warningCount: number;
	onWarning?: (warning: string) => void;
}

/** Shared stateful accounting seam for parent, transcript, and range readers. */
export interface UsageAccumulator {
	readonly sawUsage: boolean;
	readonly hasWarnings: boolean;
	/** Add a provider object, or record a wholly missing/corrupt object without changing metric sums. */
	add(usage: unknown, countTurn: boolean, label: string): void;
	/** Record an accounting warning without inferring metric state from its text. */
	warn(message: string): void;
	/** Preserve persisted diagnostics without replaying them as metric arithmetic. */
	inheritDiagnostics(usage: RunUsage | undefined): void;
	/** Finalize aggregate metrics and derive prompt tokens/cache hit rate once. */
	finish(range?: { fromLine: number; toLine: number }): RunUsage;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function finiteNonNegative(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function boundedWarning(value: string): string {
	const collapsed = redactSecrets(value).replace(/\s+/g, " ").trim();
	return collapsed.length <= MAX_WARNING_CHARS ? collapsed : `${collapsed.slice(0, MAX_WARNING_CHARS - 1)}…`;
}

function createAccumulator(onWarning?: (warning: string) => void): Accumulator {
	return {
		metrics: {
			input: { sum: 0, valid: 0, missing: false, invalid: false },
			output: { sum: 0, valid: 0, missing: false, invalid: false },
			cacheRead: { sum: 0, valid: 0, missing: false, invalid: false },
			cacheWrite: { sum: 0, valid: 0, missing: false, invalid: false },
			totalTokens: { sum: 0, valid: 0, missing: false, invalid: false },
			cost: { sum: 0, valid: 0, missing: false, invalid: false },
		},
		turns: 0,
		sawUsage: false,
		incomplete: false,
		warnings: [],
		warningCount: 0,
		...(onWarning ? { onWarning } : {}),
	};
}

function pushWarning(accumulator: Accumulator, message: string): void {
	accumulator.warningCount += 1;
	if (accumulator.warnings.length >= MAX_WARNINGS) return;
	const warning = accumulator.warnings.length === MAX_WARNINGS - 1 && accumulator.warningCount > MAX_WARNINGS
		? `${message} (additional warnings suppressed)`
		: message;
	const bounded = boundedWarning(warning);
	accumulator.warnings.push(bounded);
	accumulator.onWarning?.(bounded);
}

function warn(accumulator: Accumulator, message: string): void {
	accumulator.incomplete = true;
	pushWarning(accumulator, message);
}

function rawCost(usage: RawUsage): unknown {
	if (isRecord(usage.cost)) return usage.cost.total;
	return usage.cost;
}

function accumulate(
	accumulator: Accumulator,
	usage: RawUsage,
	countTurn: boolean,
	label: string,
): void {
	accumulator.sawUsage = true;
	if (countTurn) accumulator.turns += 1;
	for (const name of METRICS) {
		const baseline = accumulator.metrics[name];
		const raw = name === "cost" ? rawCost(usage) : usage[name];
		if (raw === undefined || raw === null) {
			baseline.missing = true;
			warn(accumulator, `${label}: missing usage.${name}; accounting incomplete`);
			continue;
		}
		if (!finiteNonNegative(raw)) {
			baseline.invalid = true;
			warn(accumulator, `${label}: corrupt usage.${name}; value skipped`);
			continue;
		}
		baseline.sum += raw;
		baseline.valid += 1;
	}
}

function accumulateMissingUsage(accumulator: Accumulator, countTurn: boolean, label: string): void {
	accumulator.sawUsage = true;
	if (countTurn) accumulator.turns += 1;
	warn(accumulator, `${label}: missing or corrupt usage object; accounting incomplete`);
}

function metricValue(baseline: MetricBaseline, incomplete: boolean): UsageMetric {
	if (baseline.missing) return null;
	if (baseline.valid > 0) return baseline.sum;
	// An entirely absent/invalid metric is unknown. A valid zero is retained as
	// zero only when at least one provider actually reported it.
	return baseline.invalid || incomplete ? null : 0;
}

function derivedPromptTokens(
	usage: Pick<RunUsage, "input" | "cacheRead" | "cacheWrite"> & { promptMetricsUnknown?: boolean },
): UsageMetric {
	if (usage.promptMetricsUnknown === true) return null;
	if (usage.input === null || usage.cacheRead === null || usage.cacheWrite === null) return null;
	if (usage.input === undefined || usage.cacheRead === undefined || usage.cacheWrite === undefined) return null;
	return usage.input + usage.cacheRead + usage.cacheWrite;
}

function derivedCacheHitRate(
	usage: Pick<RunUsage, "cacheRead" | "promptTokens"> & { promptMetricsUnknown?: boolean },
): UsageMetric {
	if (usage.promptMetricsUnknown === true) return null;
	const promptTokens = usage.promptTokens;
	if (usage.cacheRead === null || usage.cacheRead === undefined || promptTokens === null || promptTokens === undefined) {
		return null;
	}
	return promptTokens > 0 ? usage.cacheRead / promptTokens : null;
}

function finishAccumulator(accumulator: Accumulator, range?: { fromLine: number; toLine: number }): RunUsage {
	const incomplete = accumulator.incomplete || METRICS.some((name) => accumulator.metrics[name].missing);
	const promptMetricsUnknown = (["input", "cacheRead", "cacheWrite"] as const).some(
		(name) => accumulator.metrics[name].invalid,
	);
	const usage: RunUsage = {
		input: metricValue(accumulator.metrics.input, incomplete),
		output: metricValue(accumulator.metrics.output, incomplete),
		cacheRead: metricValue(accumulator.metrics.cacheRead, incomplete),
		cacheWrite: metricValue(accumulator.metrics.cacheWrite, incomplete),
		totalTokens: metricValue(accumulator.metrics.totalTokens, incomplete),
		cost: metricValue(accumulator.metrics.cost, incomplete),
		turns: accumulator.turns,
		incomplete,
		...(promptMetricsUnknown ? { promptMetricsUnknown: true } : {}),
		warnings: [...accumulator.warnings],
		...(range ? range : {}),
	};
	usage.promptTokens = derivedPromptTokens(usage);
	usage.cacheHitRate = derivedCacheHitRate(usage);
	return usage;
}

/** Create the same metric-state accumulator used by the canonical transcript reader. */
export function createUsageAccumulator(onWarning?: (warning: string) => void): UsageAccumulator {
	const accumulator = createAccumulator(onWarning);
	return {
		get sawUsage() {
			return accumulator.sawUsage;
		},
		get hasWarnings() {
			return accumulator.warnings.length > 0 || accumulator.warningCount > 0;
		},
		add(usage: unknown, countTurn: boolean, label: string): void {
			if (isRecord(usage)) accumulate(accumulator, usage as RawUsage, countTurn, label);
			else accumulateMissingUsage(accumulator, countTurn, label);
		},
		warn(message: string): void {
			warn(accumulator, message);
		},
		inheritDiagnostics(usage: RunUsage | undefined): void {
			if (!usage) return;
			accumulator.incomplete = Boolean(accumulator.incomplete || usage.incomplete);
			for (const warning of usage.warnings ?? []) pushWarning(accumulator, warning);
		},
		finish(range?: { fromLine: number; toLine: number }): RunUsage {
			return finishAccumulator(accumulator, range);
		},
	};
}

/** Normalize one provider/RPC usage object without turning absent fields into zero. */
export function usageFromProvider(raw: unknown, turns = 0): RunUsage | undefined {
	if (!isRecord(raw)) return undefined;
	const accumulator = createAccumulator();
	accumulate(accumulator, raw as RawUsage, false, "provider usage");
	accumulator.turns = Math.max(0, Number.isFinite(turns) ? Math.floor(turns) : 0);
	return finishAccumulator(accumulator);
}

/** Normalize persisted usage, including records written before Q28 fields existed. */
export function normalizeRunUsage(raw: unknown): RunUsage | undefined {
	if (!isRecord(raw)) return undefined;
	const usage: RunUsage = {
		input: finiteNonNegative(raw.input) ? raw.input : null,
		output: finiteNonNegative(raw.output) ? raw.output : null,
		cacheRead: finiteNonNegative(raw.cacheRead) ? raw.cacheRead : null,
		cacheWrite: finiteNonNegative(raw.cacheWrite) ? raw.cacheWrite : null,
		totalTokens: finiteNonNegative(raw.totalTokens) ? raw.totalTokens : null,
		cost: finiteNonNegative(raw.cost) ? raw.cost : null,
		turns: finiteNonNegative(raw.turns) ? Math.floor(raw.turns) : 0,
		incomplete: raw.incomplete === true,
		...(raw.promptMetricsUnknown === true ? { promptMetricsUnknown: true } : {}),
		warnings: Array.isArray(raw.warnings)
			? raw.warnings
				.filter((warning): warning is string => typeof warning === "string")
				.map(boundedWarning)
				.filter((warning) => warning.length > 0)
				.slice(0, MAX_WARNINGS)
			: [],
		...(finiteNonNegative(raw.fromLine) ? { fromLine: Math.floor(raw.fromLine) } : {}),
		...(finiteNonNegative(raw.toLine) ? { toLine: Math.floor(raw.toLine) } : {}),
	};
	const missingMetric = METRICS.some((name) => usage[name] === null);
	usage.incomplete = Boolean(usage.incomplete || missingMetric || usage.promptMetricsUnknown === true);
	usage.promptTokens = derivedPromptTokens(usage);
	usage.cacheHitRate = derivedCacheHitRate(usage);
	return usage;
}

export async function readSessionUsage(
	sessionFile: string | undefined,
	options: ReadSessionUsageOptions = {},
): Promise<RunUsage | undefined> {
	if (!sessionFile) return undefined;

	let content: string;
	try {
		content = await readFile(sessionFile, "utf8");
	} catch {
		return undefined;
	}

	const accumulator = createUsageAccumulator(options.onWarning);
	const fromLine = Math.max(0, Math.floor(options.fromLine ?? 0));
	const lines = content.split("\n");
	const physicalLineCount = lines.length > 0 && lines.at(-1) === "" ? lines.length - 1 : lines.length;
	for (const [index, line] of lines.entries()) {
		if (index < fromLine) continue;
		if (!line.trim()) continue;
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
			// Nested advisor calls are worker usage too, including an incomplete
			// call whose usage property is absent. Other standalone usage kinds
			// retain the child reader's historical exclusion; subagent entries are
			// accounted by their own run records, never re-added here.
			accumulator.add(entry.usage, false, label);
		} else if ((entry.type === "branch_summary" || entry.type === "compaction") && Object.hasOwn(entry, "usage")) {
			accumulator.add(entry.usage, false, label);
		}
	}

	if (!accumulator.sawUsage && !accumulator.hasWarnings) return undefined;
	return accumulator.finish({ fromLine, toLine: Math.max(fromLine, physicalLineCount) });
}

/** Add two usage baselines without coerced zeroes; optionally set RPC's current turn count. */
export function sumUsage(a: RunUsage | undefined, b: RunUsage | undefined, totalTurns?: number): RunUsage | undefined {
	if (!a) {
		const normalized = b ? normalizeRunUsage(b) : undefined;
		if (normalized && totalTurns !== undefined) normalized.turns = totalTurns;
		return normalized;
	}
	if (!b) {
		const normalized = normalizeRunUsage(a);
		if (normalized && totalTurns !== undefined) normalized.turns = totalTurns;
		return normalized;
	}
	const left = normalizeRunUsage(a)!;
	const right = normalizeRunUsage(b)!;
	const summed: RunUsage = {
		input: left.input === null || right.input === null ? null : (left.input ?? 0) + (right.input ?? 0),
		output: left.output === null || right.output === null ? null : (left.output ?? 0) + (right.output ?? 0),
		cacheRead: left.cacheRead === null || right.cacheRead === null ? null : (left.cacheRead ?? 0) + (right.cacheRead ?? 0),
		cacheWrite: left.cacheWrite === null || right.cacheWrite === null ? null : (left.cacheWrite ?? 0) + (right.cacheWrite ?? 0),
		totalTokens: left.totalTokens === null || right.totalTokens === null ? null : (left.totalTokens ?? 0) + (right.totalTokens ?? 0),
		cost: left.cost === null || right.cost === null ? null : (left.cost ?? 0) + (right.cost ?? 0),
		turns: totalTurns ?? left.turns + right.turns,
		incomplete: Boolean(left.incomplete || right.incomplete),
		...(left.promptMetricsUnknown === true || right.promptMetricsUnknown === true ? { promptMetricsUnknown: true } : {}),
		warnings: [...new Set([...(left.warnings ?? []), ...(right.warnings ?? [])])].slice(0, MAX_WARNINGS),
	};
	for (const name of METRICS) {
		if (summed[name] === null) summed.incomplete = true;
	}
	summed.promptTokens = derivedPromptTokens(summed);
	summed.cacheHitRate = derivedCacheHitRate(summed);
	return summed;
}

function inheritSnapshotDiagnostics(preferred: RunUsage, other: RunUsage): RunUsage {
	const merged = normalizeRunUsage(preferred)!;
	merged.incomplete = Boolean(merged.incomplete || other.incomplete);
	if (preferred.promptMetricsUnknown === true || other.promptMetricsUnknown === true) {
		merged.promptMetricsUnknown = true;
	}
	merged.warnings = [...new Set([...(merged.warnings ?? []), ...(other.warnings ?? [])])].slice(0, MAX_WARNINGS);
	return merged;
}

/**
 * Reconcile two cumulative views of ONE attempt; never add them as deltas.
 * Each metric independently retains its larger known value, and a known value
 * supersedes null. Range preference selects metadata only; conflicting known
 * values mark the result incomplete rather than double counting or silently
 * losing fields. Diagnostics from both observations survive either choice.
 */
export function reconcileUsageSnapshots(
	current: RunUsage | undefined,
	transcript: RunUsage | undefined,
): RunUsage | undefined {
	if (!current) return transcript ? normalizeRunUsage(transcript) : undefined;
	if (!transcript) return normalizeRunUsage(current);
	const left = normalizeRunUsage(current)!;
	const right = normalizeRunUsage(transcript)!;
	const dominates = (a: RunUsage, b: RunUsage): boolean =>
		a.turns >= b.turns && METRICS.every((name) => {
			const av = a[name];
			const bv = b[name];
			return av === null ? bv === null : bv === null || av >= bv;
		});
	const leftDominates = dominates(left, right);
	const rightDominates = dominates(right, left);
	const preserveTranscriptRange = (usage: RunUsage, transcript: RunUsage): RunUsage => {
		const range = transcriptRange(transcript);
		if (!range) return usage;
		return normalizeRunUsage({ ...usage, ...range })!;
	};
	if (leftDominates && !rightDominates) return preserveTranscriptRange(inheritSnapshotDiagnostics(left, right), right);
	if (rightDominates && !leftDominates) return preserveTranscriptRange(inheritSnapshotDiagnostics(right, left), right);
	const rightRange = transcriptRange(right);
	const leftRange = transcriptRange(left);
	const preferRight = Boolean(rightRange && (!leftRange || rightRange.toLine >= leftRange.toLine));
	const merged = mergeDuplicateRange(preferRight ? right : left, preferRight ? left : right);
	const mergedRange = rightRange ?? leftRange;
	if (mergedRange) {
		merged.fromLine = mergedRange.fromLine;
		merged.toLine = mergedRange.toLine;
	}
	// Range preference must not discard a larger known cumulative metric just
	// because another field is null or the snapshots disagree elsewhere.
	for (const name of METRICS) {
		const a = left[name];
		const b = right[name];
		merged[name] = a === null ? b : b === null ? a : Math.max(a, b);
	}
	merged.turns = Math.max(left.turns, right.turns);
	return normalizeRunUsage(merged);
}

export interface UsageAttribution {
	/** Transcript identity used only for deduplication; never emitted in canonical output. */
	sessionFile?: string;
	usage: RunUsage | undefined;
}

function transcriptRange(usage: RunUsage): { fromLine: number; toLine: number } | undefined {
	if (usage.fromLine === undefined || usage.toLine === undefined) return undefined;
	if (!finiteNonNegative(usage.fromLine) || !finiteNonNegative(usage.toLine)) return undefined;
	if (usage.toLine < usage.fromLine) return undefined;
	return { fromLine: usage.fromLine, toLine: usage.toLine };
}

function withUsageWarning(usage: RunUsage | undefined, warning: string): RunUsage | undefined {
	if (!usage) return undefined;
	const normalized = normalizeRunUsage(usage)!;
	normalized.incomplete = true;
	normalized.warnings = [...new Set([...(normalized.warnings ?? []), warning])].slice(0, MAX_WARNINGS);
	return normalized;
}

/** Merge two observations of the SAME range without adding either one's metrics. */
function mergeDuplicateRange(leftRaw: RunUsage, rightRaw: RunUsage): RunUsage {
	const left = normalizeRunUsage(leftRaw)!;
	const right = normalizeRunUsage(rightRaw)!;
	const merged: RunUsage = { ...left, warnings: [...(left.warnings ?? [])] };
	if (left.promptMetricsUnknown === true || right.promptMetricsUnknown === true) {
		merged.promptMetricsUnknown = true;
	}
	const range = transcriptRange(left) ?? transcriptRange(right);
	if (range) {
		merged.fromLine = range.fromLine;
		merged.toLine = range.toLine;
	}
	let conflict = left.turns !== right.turns;
	for (const name of METRICS) {
		const a = left[name];
		const b = right[name];
		if (a === null && b !== null) merged[name] = b;
		else if (a !== null && b !== null && a !== b) conflict = true;
	}
	merged.turns = Math.max(left.turns, right.turns);
	merged.incomplete = Boolean(left.incomplete || right.incomplete || conflict);
	merged.warnings = [...new Set([...(left.warnings ?? []), ...(right.warnings ?? [])])].slice(0, MAX_WARNINGS);
	const normalized = normalizeRunUsage(merged)!;
	return conflict
		? withUsageWarning(normalized, "conflicting usage baselines; accounting incomplete")!
		: normalized;
}

/**
 * Sum attempt usage while deduplicating shared transcript ranges.
 *
 * Exact `(sessionFile, fromLine, toLine)` duplicates are merged as alternative
 * observations, never added. Disjoint half-open ranges are independent work and
 * are summed. A partial overlap cannot be split from aggregate metrics, so the
 * later slice is withheld and the result is explicitly incomplete rather than
 * double counted or presented as a complete total. Unranged provider/RPC
 * snapshots remain independent inputs; callers should supply one per attempt.
 */
export function sumUsageAttributions(attributions: Iterable<UsageAttribution>): RunUsage | undefined {
	const accepted: RunUsage[] = [];
	const exactRanges = new Map<string, number>();
	const rangesBySession = new Map<string, Array<{ fromLine: number; toLine: number }>>();
	let overlapWarning = false;

	for (const attribution of attributions) {
		if (!attribution.usage) continue;
		const usage = normalizeRunUsage(attribution.usage)!;
		const range = transcriptRange(usage);
		const sessionFile = attribution.sessionFile?.trim();
		if (!sessionFile || !range) {
			accepted.push(usage);
			continue;
		}
		const key = `${sessionFile}\0${range.fromLine}\0${range.toLine}`;
		const duplicateIndex = exactRanges.get(key);
		if (duplicateIndex !== undefined) {
			accepted[duplicateIndex] = mergeDuplicateRange(accepted[duplicateIndex]!, usage);
			continue;
		}
		const overlaps = (rangesBySession.get(sessionFile) ?? []).some(
			(other) => range.fromLine < other.toLine && other.fromLine < range.toLine,
		);
		if (overlaps) {
			overlapWarning = true;
			continue;
		}
		exactRanges.set(key, accepted.length);
		accepted.push(usage);
		const ranges = rangesBySession.get(sessionFile) ?? [];
		ranges.push(range);
		rangesBySession.set(sessionFile, ranges);
	}

	let total: RunUsage | undefined;
	for (const usage of accepted) total = sumUsage(total, usage);
	return overlapWarning
		? withUsageWarning(total, "overlapping transcript ranges; later slice withheld; accounting incomplete")
		: total;
}

export type CompleteRunUsage = RunUsage & {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	totalTokens: number;
	cost: number;
};

/** Whether Pi's numeric-only appendUsage API can represent this without invention. */
export function isCompleteUsage(usage: RunUsage | undefined): usage is CompleteRunUsage {
	return Boolean(
		usage &&
			!usage.incomplete &&
			METRICS.every((name) => finiteNonNegative(usage[name])),
	);
}

export function formatUsage(usage: RunUsage | undefined): string | undefined {
	if (!usage) return undefined;
	const extended =
		Object.hasOwn(usage, "promptTokens") ||
		Object.hasOwn(usage, "cacheHitRate") ||
		Object.hasOwn(usage, "incomplete") ||
		Object.hasOwn(usage, "warnings") ||
		Object.hasOwn(usage, "fromLine") ||
		Object.hasOwn(usage, "toLine");
	const total = usage.totalTokens === null ? "unknown" : formatTokens(usage.totalTokens ?? 0);
	const parts = [`${total} tok`];
	if (usage.turns > 0) parts.push(`${usage.turns} turn${usage.turns === 1 ? "" : "s"}`);
	if (!extended) {
		if (usage.cost === null) parts.push("cost unknown");
		else if ((usage.cost ?? 0) > 0) parts.push(`$${(usage.cost ?? 0).toFixed(6)}`);
		return parts.join(" · ");
	}

	const metric = (value: UsageMetric | undefined): string =>
		value === null || value === undefined ? "unknown" : formatTokens(value);
	const promptTokens = usage.promptTokens === undefined ? derivedPromptTokens(usage) : usage.promptTokens;
	parts.push(
		`input ${metric(usage.input)}`,
		`output ${metric(usage.output)}`,
		`R${metric(usage.cacheRead)}`,
		`W${metric(usage.cacheWrite)}`,
		`prompt ${metric(promptTokens)}`,
	);
	const hitRate = usage.cacheHitRate === undefined ? derivedCacheHitRate({ cacheRead: usage.cacheRead, promptTokens }) : usage.cacheHitRate;
	parts.push(`CH${hitRate === null || hitRate === undefined ? "unknown" : `${(hitRate * 100).toFixed(1)}%`}`);
	parts.push(usage.cost === null || usage.cost === undefined ? "cost unknown" : `cost $${usage.cost.toFixed(6)}`);
	if (usage.incomplete) {
		const warningCount = usage.warnings?.length ?? 0;
		const firstWarning = usage.warnings?.[0] ? boundedWarning(usage.warnings[0]) : undefined;
		parts.push(
			`incomplete${warningCount > 0 || firstWarning ? ` (${warningCount} warning${warningCount === 1 ? "" : "s"}${firstWarning ? `: ${firstWarning}` : ""})` : ""}`,
		);
	}
	return parts.join(" · ");
}

/** Fixed-key canonical form used by deterministic offline fixtures. */
export function canonicalUsage(usage: RunUsage | undefined): Record<string, unknown> | undefined {
	if (!usage) return undefined;
	const normalized = normalizeRunUsage(usage)!;
	return {
		input: normalized.input,
		output: normalized.output,
		cacheRead: normalized.cacheRead,
		cacheWrite: normalized.cacheWrite,
		promptTokens: normalized.promptTokens,
		totalTokens: normalized.totalTokens,
		cost: normalized.cost,
		cacheHitRate: normalized.cacheHitRate,
		turns: normalized.turns,
		incomplete: Boolean(normalized.incomplete),
		warnings: [...(normalized.warnings ?? [])].sort(),
	};
}

function formatTokens(count: number): string {
	if (count < 1000) return count.toString();
	if (count < 10_000) return `${(count / 1000).toFixed(1)}k`;
	return `${Math.round(count / 1000)}k`;
}
