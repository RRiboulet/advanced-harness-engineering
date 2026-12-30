// Wave 6 W6-R4: read-only configured-limit visibility.
//
// Limits are read through the actual owners (delegation/gate readers, branch
// state reconstruction, advisor state) and rendered for display only. This
// module never writes configuration, never enforces a limit, never reads
// credentials, never invents a default for an absent owner, and never shows a
// benchmark soft target outside an explicitly user-authorized strict run output.

import {
	DEFAULT_DELEGATION_CONFIG,
	DEFAULT_GATE_CONFIG,
	DELEGATION_CONFIG_BASENAME,
	DELEGATION_SECTION,
	GATE_CONFIG_BASENAME,
	STRICT_PROGRESS_CONTRACT_VERSION,
	STRICT_PROGRESS_LEDGER_KIND,
	readAdvisorState,
	readDelegationConfig,
	readGateConfig,
	reconstructGateState,
	redactSecrets,
	validateStrictBudget,
	type DelegationConfig,
} from "../orchestrator/events.ts";

const MAX_LIMIT_WARNINGS = 8;
const MAX_LIMIT_WARNING_CHARS = 240;
const MAX_COMPACT_LIMIT_CHARS = 480;

const ANSI_ESCAPE_RE =
	/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?|\x1b[PX^_][^\x1b]*(?:\x1b\\)?|\x1b\[[0-?]*[ -/]*[@-~]?|\x1b[ -/]+[@-~]|\x1b[0-Z\\^-~]|\x1b/g;

/** Bound, control-strip, and redact one display string using the shared orchestrator redactor. */
export function boundSessionCostText(text: string, maxChars: number): string {
	const cleaned = text.replace(ANSI_ESCAPE_RE, "").replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, " ");
	const normalized = redactSecrets(cleaned).replace(/\s+/g, " ").trim();
	if (maxChars <= 0) return "";
	if (normalized.length <= maxChars) return normalized;
	if (maxChars === 1) return "…";
	return `${normalized.slice(0, maxChars - 1)}…`;
}

export type LimitGroupStatus = "configured" | "default" | "not_configured" | "unknown";
export type LimitValueState = "configured" | "default" | "not configured" | "unknown";

export interface ConfiguredLimitEntry {
	key: string;
	value: number | null;
}

export interface ConfiguredLimitValue {
	key: string;
	label: string;
	unit: string;
	/** Numeric effective value, or null for a composite (entries) or unknown/not-config. */
	value: number | null;
	state: LimitValueState;
	/** Composite values such as delegation `discoveryBudgets`. */
	entries?: ConfiguredLimitEntry[];
	/** null means the owner has no observation (unknown), never zero. */
	consumed?: number | null;
	remaining?: number | null;
}

export interface ConfiguredLimitGroup {
	owner: string;
	source: string;
	scope: string;
	status: LimitGroupStatus;
	limits: ConfiguredLimitValue[];
	degraded: string[];
	note?: string;
}

export interface ConfiguredLimits {
	delegation: ConfiguredLimitGroup;
	gate: ConfiguredLimitGroup;
	advisor: ConfiguredLimitGroup;
	authorizedRun?: ConfiguredLimitGroup;
	degraded: string[];
}

export interface ReadConfiguredLimitsOptions {
	cwd: string;
	trusted?: boolean;
	env?: NodeJS.ProcessEnv;
	agentDir?: string;
	branch?: readonly unknown[];
	now?: number;
	/** Optional strict-controller output (StrictChangeResult); only its validated
	 * user-authorized ledger budget is projected. */
	authorizedRunOutput?: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isKnownNumber(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function sanitizeLimitText(value: unknown, maxChars = MAX_LIMIT_WARNING_CHARS): string {
	return boundSessionCostText(typeof value === "string" ? value : value === undefined ? "" : String(value), maxChars);
}

function boundedWarnings(values: readonly unknown[]): string[] {
	const warnings: string[] = [];
	for (const raw of values) {
		const safe = sanitizeLimitText(raw);
		if (!safe || warnings.includes(safe)) continue;
		if (warnings.length >= MAX_LIMIT_WARNINGS) break;
		warnings.push(safe);
	}
	return warnings;
}

function sanitizeGroup(group: ConfiguredLimitGroup): ConfiguredLimitGroup {
	return {
		...group,
		owner: sanitizeLimitText(group.owner, 120),
		source: sanitizeLimitText(group.source, 160),
		scope: sanitizeLimitText(group.scope, 120),
		degraded: boundedWarnings(group.degraded),
		...(group.note ? { note: sanitizeLimitText(group.note, 160) } : {}),
	};
}

function groupDegraded(groups: readonly ConfiguredLimitGroup[]): string[] {
	return boundedWarnings(groups.flatMap((group) => group.degraded));
}

function unknownLimit(
	key: string,
	label: string,
	unit: string,
	state: LimitValueState,
	options: { entries?: ConfiguredLimitEntry[]; consumed?: number | null } = {},
): ConfiguredLimitValue {
	return {
		key,
		label,
		unit,
		value: null,
		state,
		...(options.entries ? { entries: options.entries } : {}),
		...(options.consumed !== undefined ? { consumed: options.consumed, remaining: null } : {}),
	};
}

function delegationLimitValues(
	config: DelegationConfig,
	state: LimitValueState,
): ConfiguredLimitValue[] {
	const values = config.discoveryBudgets;
	const entries = (["qa", "debug", "review", "implement", "quick-fix", "security"] as const).map((mode) => ({
		key: mode,
		value: isKnownNumber(values?.[mode]) ? values[mode] : null,
	}));
	return [
		{
			key: "discoveryBudgets",
			label: "discovery budgets",
			unit: "calls/turn",
			value: null,
			state: entries.every((entry) => entry.value !== null) ? state : "unknown",
			entries,
			consumed: null,
			remaining: null,
		},
		{
			key: "maxEditLines",
			label: "max edit lines",
			unit: "lines",
			value: isKnownNumber(config.maxEditLines) ? config.maxEditLines : null,
			state: isKnownNumber(config.maxEditLines) ? state : "unknown",
			consumed: null,
			remaining: null,
		},
		{
			key: "maxEditedFilesPerTurn",
			label: "max edited files per turn",
			unit: "files/turn",
			value: isKnownNumber(config.maxEditedFilesPerTurn) ? config.maxEditedFilesPerTurn : null,
			state: isKnownNumber(config.maxEditedFilesPerTurn) ? state : "unknown",
			consumed: null,
			remaining: null,
		},
		{
			key: "settleAttemptCap",
			label: "settle attempt cap",
			unit: "blocks",
			value: isKnownNumber(config.settleAttemptCap) ? config.settleAttemptCap : null,
			state: isKnownNumber(config.settleAttemptCap) ? state : "unknown",
			consumed: null,
			remaining: null,
		},
	];
}

function delegationLimitSelection(config: DelegationConfig) {
	return {
		discoveryBudgets: { ...config.discoveryBudgets },
		maxEditLines: config.maxEditLines,
		maxEditedFilesPerTurn: config.maxEditedFilesPerTurn,
		settleAttemptCap: config.settleAttemptCap,
	};
}

function sameLimitSelection(left: DelegationConfig, right: DelegationConfig): boolean {
	return JSON.stringify(delegationLimitSelection(left)) === JSON.stringify(delegationLimitSelection(right));
}

function readDelegationGroup(options: ReadConfiguredLimitsOptions): ConfiguredLimitGroup {
	try {
		const readOptions = {
			trusted: options.trusted === true,
			...(options.env ? { env: options.env } : {}),
			...(options.agentDir ? { agentDir: options.agentDir } : {}),
		};
		const effective = readDelegationConfig(options.cwd, readOptions);
		// Read the global/default layer with the same owner reader only to label
		// the effective source truthfully. This is read-only and writes nothing.
		const lower = options.trusted === true
			? readDelegationConfig(options.cwd, { ...readOptions, trusted: false })
			: effective;
		const projectOverrides = !sameLimitSelection(lower.config, effective.config);
		const differsFromDefault = !sameLimitSelection(DEFAULT_DELEGATION_CONFIG, effective.config);
		const source = projectOverrides
			? `project .pi/${GATE_CONFIG_BASENAME}#${DELEGATION_SECTION}`
			: differsFromDefault
				? `global ${DELEGATION_CONFIG_BASENAME}`
				: "default";
		const scope = projectOverrides ? "project" : differsFromDefault ? "global" : "defaults";
		const state: LimitValueState = source === "default" ? "default" : "configured";
		return sanitizeGroup({
			owner: "orchestrator.delegation",
			source,
			scope,
			status: source === "default" ? "default" : "configured",
			limits: delegationLimitValues(effective.config, state),
			degraded: boundedWarnings(effective.warnings),
		});
	} catch (error) {
		const message = `delegation limits unavailable: ${error instanceof Error ? error.message : String(error)}`;
		return sanitizeGroup({
			owner: "orchestrator.delegation",
			source: "unavailable",
			scope: "unknown",
			status: "unknown",
			limits: delegationLimitValues(DEFAULT_DELEGATION_CONFIG, "unknown").map((limit) => ({
				...limit,
				value: null,
				state: "unknown",
				...(limit.entries ? { entries: limit.entries.map((entry) => ({ ...entry, value: null })) } : {}),
				consumed: null,
				remaining: null,
			})),
			degraded: [message],
		});
	}
}

function gateLimitValues(
	config: typeof DEFAULT_GATE_CONFIG,
	state: LimitValueState,
	branch: readonly unknown[] | undefined,
): ConfiguredLimitValue[] {
	const gateState = Array.isArray(branch) ? reconstructGateState(branch) : undefined;
	const consumedFor = (key: "attempts" | "loopAttempts"): number | null =>
		gateState ? gateState[key] : null;
	const withUsage = (
		key: string,
		label: string,
		unit: string,
		value: number | null,
		consumed: number | null,
	): ConfiguredLimitValue => ({
		key,
		label,
		unit,
		value,
		state: value === null ? "unknown" : state,
		consumed,
		remaining: value !== null && consumed !== null ? Math.max(0, value - consumed) : null,
	});
	return [
		withUsage(
			"attemptCap",
			"settlement attempt cap",
			"blocks",
			isKnownNumber(config?.attemptCap) ? config.attemptCap : null,
			consumedFor("attempts"),
		),
		withUsage(
			"loopAttemptCap",
			"loop attempt cap",
			"blocks",
			isKnownNumber(config?.loopAttemptCap) ? config.loopAttemptCap : null,
			consumedFor("loopAttempts"),
		),
	];
}

function advisorLimitValues(
	config: typeof DEFAULT_GATE_CONFIG,
	state: LimitValueState,
	branch: readonly unknown[] | undefined,
	now: number,
): ConfiguredLimitValue[] {
	const advisor = config?.advisor ?? null;
	if (!advisor) {
		return [
			unknownLimit("budget", "advisor budget", "attempts/branch", "not configured", { consumed: null }),
			unknownLimit("cooldownMs", "advisor cooldown", "ms", "not configured", { consumed: null }),
			unknownLimit("timeoutMs", "advisor timeout", "ms", "not configured"),
		];
	}
	const advisorState = Array.isArray(branch) ? readAdvisorState(branch) : undefined;
	const attempts = advisorState ? advisorState.attempts : null;
	const lastAt = advisorState ? advisorState.lastAt : null;
	const elapsed = lastAt !== null && Number.isFinite(now) ? Math.max(0, now - lastAt) : null;
	const budget = isKnownNumber(advisor.budget) ? advisor.budget : null;
	const cooldown = isKnownNumber(advisor.cooldownMs) ? advisor.cooldownMs : null;
	const timeout = isKnownNumber(advisor.timeoutMs) ? advisor.timeoutMs : null;
	return [
		{
			key: "budget",
			label: "advisor budget",
			unit: "attempts/branch",
			value: budget,
			state: budget === null ? "unknown" : state,
			consumed: attempts,
			remaining: budget !== null && attempts !== null ? Math.max(0, budget - attempts) : null,
		},
		{
			key: "cooldownMs",
			label: "advisor cooldown",
			unit: "ms",
			value: cooldown,
			state: cooldown === null ? "unknown" : state,
			consumed: elapsed,
			remaining: cooldown !== null && elapsed !== null ? Math.max(0, cooldown - elapsed) : null,
		},
		{
			key: "timeoutMs",
			label: "advisor timeout",
			unit: "ms",
			value: timeout,
			state: timeout === null ? "unknown" : state,
		},
	];
}

function readGateAndAdvisorGroups(
	options: ReadConfiguredLimitsOptions,
): { gate: ConfiguredLimitGroup; advisor: ConfiguredLimitGroup } {
	try {
		const trusted = options.trusted === true;
		const read = trusted
			? readGateConfig(options.cwd)
			: { config: DEFAULT_GATE_CONFIG, source: "default" as const };
		const source = read.source === "file" ? `project .pi/${GATE_CONFIG_BASENAME}` : "default";
		const scope = read.source === "file" ? "project" : "defaults";
		const state: LimitValueState = read.source === "file" ? "configured" : "default";
		const status: LimitGroupStatus = read.source === "file" ? "configured" : "default";
		const warnings = "warning" in read && read.warning ? [read.warning] : [];
		const delegate = (config: typeof DEFAULT_GATE_CONFIG, owner: string): ConfiguredLimitGroup =>
			sanitizeGroup({
				owner,
				source,
				scope,
				status,
				limits: gateLimitValues(config, state, options.branch),
				degraded: boundedWarnings(warnings),
			});
		const gate = delegate(read.config, "orchestrator.gate");
		const advisorConfig = read.config.advisor;
		const advisor = sanitizeGroup({
			owner: "orchestrator.advisor",
			source: read.source === "file" ? `${source}#advisor` : source,
			scope,
			status: advisorConfig ? status : "not_configured",
			limits: advisorLimitValues(read.config, state, options.branch, options.now ?? Date.now()),
			degraded: boundedWarnings(warnings),
		});
		return { gate, advisor };
	} catch (error) {
		const message = `gate/advisor limits unavailable: ${error instanceof Error ? error.message : String(error)}`;
		const unknownGate = sanitizeGroup({
			owner: "orchestrator.gate",
			source: "unavailable",
			scope: "unknown",
			status: "unknown",
			limits: gateLimitValues(DEFAULT_GATE_CONFIG, "unknown", undefined),
			degraded: [message],
		});
		const unknownAdvisor = sanitizeGroup({
			owner: "orchestrator.advisor",
			source: "unavailable",
			scope: "unknown",
			status: "unknown",
			limits: advisorLimitValues(DEFAULT_GATE_CONFIG, "unknown", undefined, options.now ?? Date.now()),
			degraded: [message],
		});
		return { gate: unknownGate, advisor: unknownAdvisor };
	}
}

function sanitizeNumberList(value: unknown): number | null {
	return isKnownNumber(value) ? value : null;
}

/**
 * Project an authorized strict run's own output. The benchmark soft target is
 * shown only when the strict-progress ledger carries a validated explicit
 * `authorizedBy: "user"` budget; absent/malformed/unauthorized input yields
 * `undefined` rather than a guessed or zero target.
 */
export function projectAuthorizedRunGroup(output: unknown): ConfiguredLimitGroup | undefined {
	if (!isRecord(output)) return undefined;
	const progress = output.progressState;
	if (!isRecord(progress)) return undefined;
	if (
		progress.kind !== STRICT_PROGRESS_LEDGER_KIND ||
		progress.schemaVersion !== 1 ||
		progress.contractVersion !== STRICT_PROGRESS_CONTRACT_VERSION ||
		progress.strictProfile !== "strict"
	) {
		return undefined;
	}
	const budgetCheck = validateStrictBudget(progress.budget);
	if (!budgetCheck.ok) return undefined;
	const budget = budgetCheck.budget;
	const usage = isRecord(progress.usage) ? progress.usage : {};
	const totalTokens = sanitizeNumberList(usage.totalTokens);
	const workers = sanitizeNumberList(usage.workers);
	const elapsedMs = sanitizeNumberList(progress.elapsedMs);
	return sanitizeGroup({
		owner: "orchestrator.strict-controller",
		source: "StrictChangeResult.progressState",
		scope: "authorized run",
		status: "configured",
		note: `authorizationId ${sanitizeLimitText(budget.authorizationId, 128)}`,
		limits: [
			{
				key: "softTargetTokens",
				label: "benchmark soft target",
				unit: "tokens",
				value: budget.softTargetTokens,
				state: "configured",
				consumed: totalTokens,
				remaining: totalTokens === null ? null : Math.max(0, budget.softTargetTokens - totalTokens),
			},
			{
				key: "timeBudgetMs",
				label: "run time budget",
				unit: "ms",
				value: budget.timeBudgetMs,
				state: "configured",
				consumed: elapsedMs,
				remaining: elapsedMs === null ? null : Math.max(0, budget.timeBudgetMs - elapsedMs),
			},
			{
				key: "workerBudget",
				label: "worker budget",
				unit: "workers",
				value: budget.workerBudget,
				state: "configured",
				consumed: workers,
				remaining: workers === null ? null : Math.max(0, budget.workerBudget - workers),
			},
			{
				key: "stallBudgetMs",
				label: "stall budget",
				unit: "ms",
				value: budget.stallBudgetMs,
				state: "configured",
			},
		],
		degraded: [],
	});
}

/** Project only the offline W3 verified-cost fields; never invent a price. */
export function formatAuthorizedVerifiedCostOutput(output: unknown): string | undefined {
	if (!isRecord(output)) return undefined;
	const cost = output.cost;
	if (!isRecord(cost) || cost.kind !== "bench-verified-cost") return undefined;
	const readiness = isRecord(cost.readiness) && typeof cost.readiness.status === "string"
		? cost.readiness.status
		: "unknown";
	const acceptance = isRecord(cost.acceptance) ? cost.acceptance : {};
	const acceptedVerified = isKnownNumber(acceptance.acceptedVerifiedCells)
		? acceptance.acceptedVerifiedCells
		: null;
	const perChange = isRecord(cost.perAcceptedVerifiedChange) ? cost.perAcceptedVerifiedChange : {};
	const costStats = isRecord(perChange.cost) ? perChange.cost : {};
	const medianCost = isKnownNumber(costStats.median) ? costStats.median : null;
	const unknownCount = isKnownNumber(costStats.unknown) ? costStats.unknown : null;
	const parts = [
		`offlineOnly ${cost.offlineOnly === true ? "true" : "unknown"}`,
		`readiness ${sanitizeLimitText(readiness, 40)}`,
		`accepted verified changes ${acceptedVerified === null ? "unknown" : acceptedVerified}`,
		`median cost ${medianCost === null ? "unknown" : `$${medianCost.toFixed(6)} USD`}`,
		`unknown median observations ${unknownCount === null ? "unknown" : unknownCount}`,
	];
	return sanitizeLimitText(parts.join(" · "), MAX_LIMIT_WARNING_CHARS);
}

/** Read read-only cost/limit owners; never writes config, reads credentials, or calls providers. */
export function readConfiguredLimits(options: ReadConfiguredLimitsOptions): ConfiguredLimits {
	const delegation = readDelegationGroup(options);
	const { gate, advisor } = readGateAndAdvisorGroups(options);
	const authorizedRun = projectAuthorizedRunGroup(options.authorizedRunOutput);
	const groups = [delegation, gate, advisor, ...(authorizedRun ? [authorizedRun] : [])];
	return {
		delegation,
		gate,
		advisor,
		...(authorizedRun ? { authorizedRun } : {}),
		degraded: groupDegraded(groups),
	};
}

/** Honest fallback when reading limits fails unexpectedly. */
export function createUnavailableConfiguredLimits(message: string): ConfiguredLimits {
	const safe = sanitizeLimitText(message) || "configured limits unavailable";
	const unknownGroup = (
		owner: string,
		limits: ConfiguredLimitValue[],
	): ConfiguredLimitGroup =>
		sanitizeGroup({
			owner,
			source: "unavailable",
			scope: "unknown",
			status: "unknown",
			limits: limits.map((limit) => ({
				...limit,
				value: null,
				state: "unknown",
				...(limit.entries ? { entries: limit.entries.map((entry) => ({ ...entry, value: null })) } : {}),
				...(limit.consumed !== undefined ? { consumed: null, remaining: null } : {}),
			})),
			degraded: [safe],
		});
	const delegation = unknownGroup(
		"orchestrator.delegation",
		delegationLimitValues(DEFAULT_DELEGATION_CONFIG, "unknown"),
	);
	const gate = unknownGroup(
		"orchestrator.gate",
		gateLimitValues(DEFAULT_GATE_CONFIG, "unknown", undefined),
	);
	const advisor = unknownGroup(
		"orchestrator.advisor",
		advisorLimitValues(DEFAULT_GATE_CONFIG, "unknown", undefined, 0),
	);
	return {
		delegation,
		gate,
		advisor,
		degraded: [safe],
	};
}

/** Whether footer/status should show a compact configured-limit line. Defaults alone keep legacy layout. */
export function hasVisibleConfiguredLimits(limits: ConfiguredLimits | undefined): boolean {
	if (!limits) return false;
	if (limits.degraded.length > 0) return true;
	return [limits.delegation, limits.gate, limits.advisor, limits.authorizedRun].some(
		(group) => group && (group.status === "configured" || group.status === "unknown"),
	);
}

function sourceTag(group: ConfiguredLimitGroup): string {
	if (group.source === "unavailable") return "unavailable";
	if (group.source === "default") return "default";
	if (group.source.startsWith("project")) return "project";
	if (group.source.startsWith("global")) return "global";
	return "read";
}

function formatCompactLimit(limit: ConfiguredLimitValue): string {
	if (limit.entries) {
		const entries = limit.entries
			.map((entry) => `${entry.key}=${entry.value === null ? "unknown" : entry.value}`)
			.join(" ");
		return `${limit.key} [${entries}] ${limit.unit}`;
	}
	if (limit.state === "not configured") return `${limit.key} not configured`;
	if (limit.value === null) return `${limit.key} unknown`;
	const usage = limit.consumed === undefined
		? ""
		: limit.consumed === null
			? " (used unknown)"
			: ` (${limit.consumed} used${limit.remaining === null ? ", remaining unknown" : `, ${limit.remaining} remaining`})`;
	return `${limit.key}=${limit.value} ${limit.unit}${usage}`;
}

/** Compact per-group limit summaries for bounded footer lines. */
export function compactConfiguredLimitGroups(limits: ConfiguredLimits): string[] {
	const groups: Array<[string, ConfiguredLimitGroup | undefined]> = [
		["delegation", limits.delegation],
		["gate", limits.gate],
		["advisor", limits.advisor],
		["authorized-run", limits.authorizedRun],
	];
	const parts: string[] = [];
	for (const [name, group] of groups) {
		if (!group) continue;
		const tag = sourceTag(group);
		if (group.status === "not_configured") {
			parts.push(`${name}[${tag}] not configured`);
			continue;
		}
		const values = group.limits.map(formatCompactLimit).join(", ");
		parts.push(`${name}[${tag}] ${values}`);
	}
	if (limits.degraded.length > 0) parts.push(`degraded: ${limits.degraded.join("; ")}`);
	return parts.map((part) => boundSessionCostText(part, MAX_COMPACT_LIMIT_CHARS));
}

/** Compact one-line limit summary for status; full provenance lives in details. */
export function compactConfiguredLimits(
	limits: ConfiguredLimits,
	maxChars = MAX_COMPACT_LIMIT_CHARS,
): string {
	return boundSessionCostText(
		compactConfiguredLimitGroups(limits).join("; "),
		Math.max(16, Math.trunc(maxChars)),
	);
}

function formatNumber(value: number): string {
	return String(value);
}

/** Format one limit value with explicit unit and consumed/remaining when observed. */
export function formatLimitDetail(limit: ConfiguredLimitValue): string {
	if (limit.entries) {
		const entries = limit.entries
			.map((entry) => `${entry.key}=${entry.value === null ? "unknown" : formatNumber(entry.value)}`)
			.join(" ");
		const usage = limit.consumed === undefined
			? ""
			: limit.consumed === null
				? " (consumed unknown, remaining unknown)"
				: ` (consumed ${formatNumber(limit.consumed)} ${limit.unit}, remaining ${limit.remaining === null ? "unknown" : `${formatNumber(limit.remaining)} ${limit.unit}`})`;
		return `${limit.key} [${entries}] ${limit.unit}${usage}`;
	}
	if (limit.state === "not configured") return `${limit.key} not configured`;
	if (limit.value === null) return `${limit.key} unknown`;
	let text = `${limit.key} ${formatNumber(limit.value)} ${limit.unit}`;
	if (limit.consumed !== undefined) {
		if (limit.consumed === null) {
			text += " (consumed unknown, remaining unknown)";
		} else {
			const remaining = limit.remaining === null || limit.remaining === undefined
				? "unknown"
				: `${formatNumber(limit.remaining)} ${limit.unit}`;
			text += ` (consumed ${formatNumber(limit.consumed)} ${limit.unit}, remaining ${remaining})`;
		}
	}
	return text;
}

export function formatLimitGroupProvenance(group: ConfiguredLimitGroup): string {
	const status = group.status === "not_configured" ? "not configured" : group.status;
	const note = group.note ? ` · ${group.note}` : "";
	return boundSessionCostText(
		`owner ${group.owner} · source ${group.source} · scope ${group.scope} · status ${status}${note}`,
		MAX_LIMIT_WARNING_CHARS,
	);
}
