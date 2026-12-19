import { readdir, readFile, stat } from "node:fs/promises";
import * as path from "node:path";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

const LIVE_RUN_STATUSES = new Set(["queued", "running"]);
const DEFAULT_CACHE_MAX_ENTRIES = 256;

export interface CachedTranscriptCost {
	mtimeMs: number;
	size: number;
	cost: number;
}

export interface TranscriptCostCache {
	readonly size: number;
	get(key: string): CachedTranscriptCost | undefined;
	set(key: string, value: CachedTranscriptCost): void;
	clear(): void;
}

export interface SubagentSessionCostResult {
	cost: number;
	runCount: number;
	hasLiveRuns: boolean;
}

export interface SessionCostStatusInput {
	mainCost: number;
	subagentCost: number;
	runCount: number;
}

export interface MainSessionUsageSummary {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: number;
	latestCacheHitRate: number | undefined;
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
	subagentCost: number;
	runCount: number;
	contextUsage?: FooterContextUsage;
	model?: FooterModelInfo;
	thinkingLevel?: string;
	availableProviderCount?: number;
	extensionStatuses?: ReadonlyMap<string, string>;
	theme?: FooterTheme;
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

function extractTotalCost(usage: unknown): number {
	if (!isRecord(usage)) return 0;
	const cost = usage.cost;
	if (!isRecord(cost)) return 0;
	return toFiniteNonNegative(cost.total) ?? 0;
}

function addUsageToSummary(summary: MainSessionUsageSummary, usage: unknown): void {
	if (!isRecord(usage)) return;
	summary.input += toFiniteNonNegative(usage.input) ?? 0;
	summary.output += toFiniteNonNegative(usage.output) ?? 0;
	summary.cacheRead += toFiniteNonNegative(usage.cacheRead) ?? 0;
	summary.cacheWrite += toFiniteNonNegative(usage.cacheWrite) ?? 0;
	summary.cost += extractTotalCost(usage);
}

/**
 * Summarize main-session token usage, cost, and latest cache hit rate across
 * the same four entry categories as Pi's built-in FooterComponent:
 * usage entries, assistant messages, toolResult messages with usage, and
 * branch_summary / compaction entries with usage.
 */
export function summarizeMainSessionUsage(entries: readonly unknown[]): MainSessionUsageSummary {
	const summary: MainSessionUsageSummary = {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		cost: 0,
		latestCacheHitRate: undefined,
	};
	if (!Array.isArray(entries)) return summary;
	for (const entry of entries) {
		if (!isRecord(entry)) continue;
		const type = entry.type;
		if (type === "usage") {
			if (entry.kind !== "subagent") {
				addUsageToSummary(summary, entry.usage);
			}
		} else if (type === "message") {
			const message = entry.message;
			if (!isRecord(message)) continue;
			if (message.role === "assistant") {
				addUsageToSummary(summary, message.usage);
				if (isRecord(message.usage)) {
					const input = toFiniteNonNegative(message.usage.input) ?? 0;
					const cacheRead = toFiniteNonNegative(message.usage.cacheRead) ?? 0;
					const cacheWrite = toFiniteNonNegative(message.usage.cacheWrite) ?? 0;
					const latestPromptTokens = input + cacheRead + cacheWrite;
					summary.latestCacheHitRate =
						latestPromptTokens > 0 ? (cacheRead / latestPromptTokens) * 100 : undefined;
				}
			} else if (message.role === "toolResult" && message.usage) {
				addUsageToSummary(summary, message.usage);
			}
		} else if ((type === "branch_summary" || type === "compaction") && entry.usage) {
			addUsageToSummary(summary, entry.usage);
		}
	}
	return summary;
}

/**
 * Sum main-session cost across the same four entry categories as Pi's built-in
 * FooterComponent: assistant messages, toolResult messages with usage,
 * branch_summary/compaction entries, and standalone usage entries.
 */
export function sumMainSessionCost(entries: readonly unknown[]): number {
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

function sumTranscriptLines(content: string, fromLine: number): number {
	let cost = 0;
	const lines = content.split("\n");
	for (let index = fromLine; index < lines.length; index++) {
		const line = lines[index];
		if (!line || !line.trim()) continue;
		let entry: unknown;
		try {
			entry = JSON.parse(line);
		} catch {
			// Tolerate partially-written or corrupt JSONL lines
			continue;
		}
		if (!isRecord(entry) || entry.type !== "message") continue;
		const message = entry.message;
		if (!isRecord(message)) continue;
		if (message.role === "assistant" || message.role === "toolResult") {
			cost += extractTotalCost(message.usage);
		}
	}
	return cost;
}

async function readTranscriptCost(
	filePath: string,
	fromLine: number,
	cache?: TranscriptCostCache,
): Promise<number | undefined> {
	let st: { mtimeMs: number; size: number };
	try {
		st = await stat(filePath);
	} catch {
		return undefined;
	}

	const cacheKey = `${filePath}\0${fromLine}`;
	const cached = cache?.get(cacheKey);
	if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
		return cached.cost;
	}

	let content: string;
	try {
		content = await readFile(filePath, "utf8");
	} catch {
		return undefined;
	}

	const cost = sumTranscriptLines(content, fromLine);
	cache?.set(cacheKey, { mtimeMs: st.mtimeMs, size: st.size, cost });
	return cost;
}

function extractRunRecords(parsed: unknown): Record<string, unknown>[] {
	let rawList: unknown[] = [];
	if (Array.isArray(parsed)) {
		rawList = parsed;
	} else if (isRecord(parsed)) {
		if (Array.isArray(parsed.runs)) {
			rawList = parsed.runs;
		} else if (isRecord(parsed.runs)) {
			rawList = Object.values(parsed.runs);
		}
	}

	// Deduplicate records that share the same non-empty string id, keeping the latest.
	const byId = new Map<string, number>();
	const deduped: Record<string, unknown>[] = [];
	for (const item of rawList) {
		if (!isRecord(item)) continue;
		const id = typeof item.id === "string" && item.id.length > 0 ? item.id : undefined;
		if (id !== undefined) {
			const existingIndex = byId.get(id);
			if (existingIndex !== undefined) {
				deduped[existingIndex] = item;
			} else {
				byId.set(id, deduped.length);
				deduped.push(item);
			}
		} else {
			deduped.push(item);
		}
	}
	return deduped;
}

function settledRunCost(run: Record<string, unknown>): number | undefined {
	if (!isRecord(run.usage)) return undefined;
	return toFiniteNonNegative(run.usage.cost);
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
	if (candidateDirs.length === 0) return undefined;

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
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return [];
	}
	return extractRunRecords(parsed);
}

/**
 * Read per-session subagent cost from `<agentDir>/subagents/<sessionId>/runs.json`,
 * falling back to legacy `<agentDir>/tmux-subagents/<sessionId>/runs.json` only when
 * canonical `runs.json` does not exist (`ENOENT`).
 * Never throws; returns zeros when files are missing, empty, or malformed.
 */
export async function readSubagentSessionCost(
	agentDir: string,
	sessionId: string,
	cache?: TranscriptCostCache,
): Promise<SubagentSessionCostResult> {
	if (!agentDir || !sessionId) {
		return { cost: 0, runCount: 0, hasLiveRuns: false };
	}

	const primaryRuns = await readRunsFile(path.join(agentDir, RUNS_DIR, sessionId, "runs.json"));
	const root = primaryRuns !== undefined ? RUNS_DIR : LEGACY_RUNS_DIR;
	const runs = primaryRuns ?? (await readRunsFile(path.join(agentDir, LEGACY_RUNS_DIR, sessionId, "runs.json"))) ?? [];

	if (runs.length === 0) {
		return { cost: 0, runCount: 0, hasLiveRuns: false };
	}

	let hasLiveRuns = false;
	const bySessionFile = new Map<string, Record<string, unknown>[]>();
	const standaloneRuns: Record<string, unknown>[] = [];

	for (const run of runs) {
		const status = typeof run.status === "string" ? run.status : "";
		const isLive = LIVE_RUN_STATUSES.has(status);
		if (isLive) {
			hasLiveRuns = true;
		}
		let sessionFile =
			typeof run.sessionFile === "string" && run.sessionFile.trim().length > 0 ? run.sessionFile : undefined;
		const isStandalone = !run.mode || run.mode === "standalone";
		if (!sessionFile && (isLive || settledRunCost(run) === undefined) && isStandalone) {
			sessionFile = await discoverStandaloneSessionFile(run, agentDir, sessionId, root);
		}
		if (sessionFile) {
			const group = bySessionFile.get(sessionFile);
			if (group) group.push(run);
			else bySessionFile.set(sessionFile, [run]);
		} else {
			standaloneRuns.push(run);
		}
	}

	let totalCost = 0;

	for (const run of standaloneRuns) {
		totalCost += settledRunCost(run) ?? 0;
	}

	for (const [sessionFile, group] of bySessionFile.entries()) {
		if (group.length === 1) {
			const run = group[0]!;
			const status = typeof run.status === "string" ? run.status : "";
			const isLive = LIVE_RUN_STATUSES.has(status);
			const recorded = settledRunCost(run);
			if (!isLive && recorded !== undefined) {
				totalCost += recorded;
				continue;
			}
			const fromLine = toNonNegInt(run.usageFromLine);
			const transcriptCost = await readTranscriptCost(sessionFile, fromLine, cache);
			if (transcriptCost !== undefined) {
				totalCost += transcriptCost;
			} else if (recorded !== undefined) {
				totalCost += recorded;
			}
			continue;
		}

		// Multiple runs share the same sessionFile (resume/fork chain).
		// Read the shared transcript once from the earliest starting offset so
		// overlapping line ranges are never double-counted.
		let minFromLine = Number.POSITIVE_INFINITY;
		for (const run of group) {
			const fromLine = toNonNegInt(run.usageFromLine);
			if (fromLine < minFromLine) minFromLine = fromLine;
		}
		const transcriptCost = await readTranscriptCost(sessionFile, minFromLine, cache);
		if (transcriptCost !== undefined) {
			totalCost += transcriptCost;
		} else {
			// Transcript is absent on disk; deduplicate settled run costs by fromLine
			// so overlapping runs with the same offset are not summed twice.
			const maxByFromLine = new Map<number, number>();
			for (const run of group) {
				const recorded = settledRunCost(run);
				if (recorded === undefined) continue;
				const fromLine = toNonNegInt(run.usageFromLine);
				const prev = maxByFromLine.get(fromLine) ?? 0;
				if (recorded > prev) maxByFromLine.set(fromLine, recorded);
			}
			for (const val of maxByFromLine.values()) {
				totalCost += val;
			}
		}
	}

	return {
		cost: totalCost,
		runCount: runs.length,
		hasLiveRuns,
	};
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

export function formatSessionCostStatus({ mainCost, subagentCost, runCount }: SessionCostStatusInput): string {
	const safeMain = toFiniteNonNegative(mainCost) ?? 0;
	const safeSub = toFiniteNonNegative(subagentCost) ?? 0;
	const safeRunCount = toNonNegInt(runCount);
	const total = safeMain + safeSub;

	if (safeRunCount === 0) {
		return sanitizeSingleLine(`Total ${formatCurrency(total)}`);
	}
	const runLabel = safeRunCount === 1 ? "1 run" : `${safeRunCount} runs`;
	return sanitizeSingleLine(
		`Total ${formatCurrency(total)} (main ${formatCurrency(safeMain)} + sub ${formatCurrency(safeSub)} · ${runLabel})`,
	);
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
	let pwd = formatCwdForFooter(params.cwd || "", home);
	if (params.branch) {
		pwd = `${pwd} (${params.branch})`;
	}
	if (params.sessionName) {
		pwd = `${pwd} • ${params.sessionName}`;
	}
	const pwdLine = truncateToWidth(theme.fg("dim", pwd), safeWidth, theme.fg("dim", "..."));

	const usage = params.usage;
	const safeMainCost = toFiniteNonNegative(usage.cost) ?? 0;
	const safeSubCost = toFiniteNonNegative(params.subagentCost) ?? 0;
	const safeRunCount = toNonNegInt(params.runCount);

	const statsParts: string[] = [];
	if (usage.input) statsParts.push(`↑${formatTokens(usage.input)}`);
	if (usage.output) statsParts.push(`↓${formatTokens(usage.output)}`);
	if (usage.cacheRead) statsParts.push(`R${formatTokens(usage.cacheRead)}`);
	if (usage.cacheWrite) statsParts.push(`W${formatTokens(usage.cacheWrite)}`);
	if ((usage.cacheRead > 0 || usage.cacheWrite > 0) && usage.latestCacheHitRate !== undefined) {
		statsParts.push(`CH${usage.latestCacheHitRate.toFixed(1)}%`);
	}
	if (safeMainCost > 0 || safeSubCost > 0 || safeRunCount > 0) {
		statsParts.push(`$${safeMainCost.toFixed(3)}`);
		statsParts.push(`Σ${formatCurrency(safeMainCost + safeSubCost)}`);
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
	const modelName = params.model?.id || "no-model";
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

	if (params.extensionStatuses && params.extensionStatuses.size > 0) {
		const sortedStatuses = Array.from(params.extensionStatuses.entries())
			.sort(([a], [b]) => a.localeCompare(b))
			.map(([, text]) => sanitizeSingleLine(text));
		const statusLine = sortedStatuses.join(" ");
		lines.push(truncateToWidth(statusLine, safeWidth, theme.fg("dim", "...")));
	}

	return lines;
}
