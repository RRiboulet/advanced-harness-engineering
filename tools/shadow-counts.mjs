#!/usr/bin/env node
// Wave 4 W4-R7: exact step/group/test counts, honest statuses, reconciliation,
// sanitized shadow evidence, and cache-fixture reuse validation.
//
// Counts are derived from the actual results/results plan; anything that cannot
// be observed (unknown/partial/truncated/cancelled/unreadable/unavailable) is
// reported as unknown/null and never zero-filled or presented as a pass.
// Simulated proposed hits are labelled separately and are never counted as
// fresh or cached. No reuse is enabled or authorized here.

export const COUNT_SCHEMA_VERSION = 1;
export const COUNT_FIELDS = ["tests", "pass", "fail", "cancelled", "skipped", "todo", "suites"];
export const REQUIRED_COUNT_FIELDS = ["tests", "pass", "fail", "cancelled", "skipped", "todo"];
export const SIMULATED_HIT_LABEL = "simulated-proposed-hit";

const RAW_OUTPUT_KEYS = new Set([
	"stdout",
	"stderr",
	"stdouttail",
	"stderrtail",
	"raw",
	"rawstdout",
	"rawstderr",
	"rawoutput",
	"output",
	"outputs",
	"outputtail",
	"commandoutput",
	"combinedoutput",
	"resultoutput",
	"diagnostics",
	"env",
	"environment",
	"secret",
	"secrets",
	"token",
	"password",
	"credential",
	"credentials",
	"authorization",
]);
const SENSITIVE_PATTERN =
	/(?:secret|password|passwd|token|credential|authorization|cookie|api[-_]?key|private[-_]?key|access[-_]?key)/i;
const URL_USERINFO_PATTERN = /(?:[a-z][a-z0-9+.-]*:\/\/|\/\/)[^\s/@]+@/i;
const SAFE_CODE = /^[a-z0-9][a-z0-9_.:-]*$/i;

function isPlainObject(value) {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function safeCode(value, fallback = "unknown") {
	if (typeof value !== "string") return fallback;
	const trimmed = value.trim();
	return SAFE_CODE.test(trimmed) && trimmed.length <= 80 ? trimmed : fallback;
}

function nullCounts() {
	const out = {};
	for (const field of COUNT_FIELDS) out[field] = null;
	return out;
}

export function collectSensitiveValues(env = process.env, extra = []) {
	const values = new Set();
	for (const [key, value] of Object.entries(env || {})) {
		if (
			typeof value === "string" &&
			value.length >= 4 &&
			(SENSITIVE_PATTERN.test(key) || URL_USERINFO_PATTERN.test(value))
		) {
			values.add(value);
		}
	}
	for (const value of extra || []) {
		if (typeof value === "string" && value.length >= 4) values.add(value);
	}
	return [...values].sort((a, b) => b.length - a.length);
}

export function redactText(value, { redactValues = [], maxLength = 240 } = {}) {
	if (typeof value !== "string") return null;
	let text = value
		.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, " ")
		.replace(/\s+/g, " ")
		.trim();
	for (const secret of redactValues) {
		if (secret && text.includes(secret)) text = text.split(secret).join("[REDACTED]");
	}
	text = text.replace(/([a-z][a-z0-9+.-]*:\/\/|\/\/)([^\s/@]+)@/gi, "$1[REDACTED]@");
	text = text.replace(/Bearer\s+[A-Za-z0-9._~+/-]+=*/gi, "Bearer [REDACTED]");
	text = text.replace(
		/((?:[A-Za-z0-9_-]*(?:secret|password|passwd|token|credential|api[-_]?key|authorization)[A-Za-z0-9_-]*)\s*[=:]\s*)([^\s"',;]+)/gi,
		"$1[REDACTED]",
	);
	text = text.replace(/\b(?:sk|ghp|gho|ghu|github_pat|xox[abp])[-_][A-Za-z0-9_-]{8,}\b/g, "[REDACTED]");
	text = text.replace(/\S*(?:secret|password|passwd|token|credential|api[-_]?key)\S*/gi, "[REDACTED]");
	if (text.length > maxLength) text = text.slice(0, maxLength);
	return text;
}

export function sanitizeCommand(value, options = {}) {
	return redactText(value, { ...options, maxLength: options.maxLength ?? 300 });
}

export function sanitizeEvidenceValue(value, { redactValues = [], depth = 0 } = {}) {
	if (depth > 6) return "[truncated]";
	if (value === null || typeof value === "boolean") return value;
	if (typeof value === "number") return Number.isFinite(value) ? value : null;
	if (typeof value === "string") return redactText(value, { redactValues, maxLength: 240 });
	if (Array.isArray(value)) {
		return value
			.slice(0, 200)
			.map((item) => sanitizeEvidenceValue(item, { redactValues, depth: depth + 1 }));
	}
	if (isPlainObject(value)) {
		const out = {};
		let count = 0;
		for (const key of Object.keys(value).sort()) {
			if (count >= 200) break;
			const lower = String(key).toLowerCase();
			if (RAW_OUTPUT_KEYS.has(lower) || SENSITIVE_PATTERN.test(String(key))) continue;
			out[key] = sanitizeEvidenceValue(value[key], { redactValues, depth: depth + 1 });
			count += 1;
		}
		return out;
	}
	return null;
}

// ---------------------------------------------------------------------------
// Count normalization and exact step counts
// ---------------------------------------------------------------------------

export function normalizeObservedCounts(counts, countsStatus) {
	const source = isPlainObject(counts) ? counts : null;
	const normalized = {};
	for (const field of COUNT_FIELDS) {
		normalized[field] = source && Number.isFinite(source[field]) ? source[field] : null;
	}
	const requiredPresent = REQUIRED_COUNT_FIELDS.every((field) => Number.isFinite(normalized[field]));
	const observed = countsStatus === "complete" && requiredPresent;
	let effectiveStatus = observed ? "complete" : "unknown";
	if (!observed) {
		if (countsStatus === "partial") effectiveStatus = "partial";
		else if (countsStatus === "complete" && source) effectiveStatus = "partial";
	}
	return {
		counts: normalized,
		hasCounts: Boolean(source),
		status: typeof countsStatus === "string" ? countsStatus : "unknown",
		effectiveStatus,
		observed,
	};
}

function isCancelledResult(result) {
	return Boolean(
		result &&
			(result.cancelled === true ||
				result.status === "cancelled" ||
				result.outcome === "cancelled" ||
				result.execution === "cancelled"),
	);
}

function classifyResult(result) {
	if (isCancelledResult(result)) return "cancelled";
	const execution = result && typeof result.execution === "string" ? result.execution : "";
	if (execution === "cached") return "cached";
	if (execution === "executed") return "fresh";
	if (execution === "not_run" || result?.status === "not_run" || result?.outcome === "not_run") {
		return "notRun";
	}
	return "unknownExecution";
}

function buildStepEntry(result, index) {
	const hasValidName = Boolean(result && typeof result.name === "string" && result.name.length > 0);
	const name = hasValidName ? result.name : `unreadable-step-${index + 1}`;
	const normalized = normalizeObservedCounts(result?.counts, result?.countsStatus);
	const outputTruncated = Boolean(
		result?.outputTruncated === true || result?.stdoutTruncated === true || result?.stderrTruncated === true,
	);
	const category = classifyResult(result);
	const rawOutcome = safeCode(result?.outcome ?? result?.status, "unknown");
	const rawStatus = safeCode(result?.status ?? result?.outcome, "unknown");
	const timeoutKind =
		result?.timeoutKind === "wrapper" ||
		rawStatus === "wrapper_timeout" ||
		result?.status === "wrapper_timeout"
			? "wrapper"
			: result?.timeoutKind === "suite" || rawStatus === "timeout" || result?.timedOut === true
				? "suite"
				: null;
	let honestStatus;
	if (category === "notRun") honestStatus = "not_run";
	else if (category === "cancelled") honestStatus = "cancelled";
	else if (category === "unknownExecution") honestStatus = "unknown";
	else if (timeoutKind === "wrapper") honestStatus = "wrapper_timeout";
	else if (timeoutKind === "suite") honestStatus = "timeout";
	else if (rawOutcome === "fail" || rawStatus === "failed" || rawStatus === "fail") honestStatus = "fail";
	else if (rawOutcome === "pass" && normalized.observed && !outputTruncated) honestStatus = "pass";
	else if (rawOutcome === "pass") honestStatus = "incomplete";
	else honestStatus = "unknown";
	const cancelSignal = safeCode(result?.cancelSignal ?? result?.signal, null);
	const reason = safeCode(result?.reason, null);
	const countsForReport = normalized.hasCounts ? { ...normalized.counts } : null;
	return {
		name,
		validName: hasValidName,
		category,
		honestStatus,
		required: result?.required !== false,
		execution: safeCode(result?.execution, "unknown"),
		status: rawStatus,
		outcome: rawOutcome,
		countsStatus: normalized.effectiveStatus,
		counts: countsForReport,
		countsObserved: normalized.observed,
		outputTruncated,
		timeoutKind,
		cancelSignal,
		reason,
	};
}

function summarizeEntries(entries) {
	const names = entries.map((entry) => entry.name);
	const totals = {};
	const observedSubtotal = {};
	let observed = entries.length === 0 ? true : entries.every((entry) => entry.countsObserved);
	for (const field of COUNT_FIELDS) {
		if (entries.length === 0) {
			totals[field] = 0;
			observedSubtotal[field] = 0;
			continue;
		}
		let sum = 0;
		let allPresent = true;
		for (const entry of entries) {
			const value = entry.counts && Number.isFinite(entry.counts[field]) ? entry.counts[field] : null;
			if (entry.countsObserved && value !== null) sum += value;
			else {
				observedSubtotal[field] = sum;
			}
			if (!entry.countsObserved || value === null) allPresent = false;
		}
		observedSubtotal[field] = sum;
		totals[field] = allPresent ? sum : null;
	}
	if (entries.length === 0) observed = true;
	const statusCounts = {
		pass: 0,
		incomplete: 0,
		fail: 0,
		timeout: 0,
		wrapper_timeout: 0,
		cancelled: 0,
		not_run: 0,
		unknown: 0,
	};
	for (const entry of entries) statusCounts[entry.honestStatus] = (statusCounts[entry.honestStatus] ?? 0) + 1;
	return {
		steps: entries.length,
		names,
		totals,
		observedSubtotal,
		observed,
		statusCounts,
		passed: statusCounts.pass,
		rawPassed: entries.filter((entry) => entry.outcome === "pass").length,
	};
}

function sanitizePerStep(entry) {
	return {
		name: entry.name,
		category: entry.category,
		honestStatus: entry.honestStatus,
		required: entry.required,
		execution: entry.execution,
		status: entry.status,
		outcome: entry.outcome,
		countsStatus: entry.countsStatus,
		counts: entry.counts ? { ...entry.counts } : null,
		countsObserved: entry.countsObserved,
		outputTruncated: entry.outputTruncated,
		...(entry.timeoutKind ? { timeoutKind: entry.timeoutKind } : {}),
		...(entry.cancelSignal ? { cancelSignal: entry.cancelSignal } : {}),
		...(entry.reason ? { reason: entry.reason } : {}),
	};
}

function buildCore({ results, simulatedHits, groups }) {
	const mismatches = [];
	const rawResults = Array.isArray(results) ? results : [];
	if (!Array.isArray(results)) mismatches.push("results-not-array");
	const seen = new Set();
	const duplicateNames = [];
	const uniqueResults = [];
	for (const result of rawResults) {
		const name = result && typeof result.name === "string" && result.name ? result.name : null;
		if (name && seen.has(name)) {
			if (!duplicateNames.includes(name)) duplicateNames.push(name);
			continue;
		}
		if (name) seen.add(name);
		uniqueResults.push(result);
	}
	if (duplicateNames.length > 0) mismatches.push("duplicate-step-name");

	const entries = uniqueResults.map((result, index) => buildStepEntry(result, index));
	if (entries.some((entry) => !entry.validName)) mismatches.push("invalid-step-name");
	if (entries.some((entry) => entry.category === "unknownExecution")) mismatches.push("unclassified-step-execution");

	const byCategory = (category) => entries.filter((entry) => entry.category === category);
	const freshEntries = byCategory("fresh");
	const cachedEntries = byCategory("cached");
	const cancelledEntries = byCategory("cancelled");
	const notRunEntries = byCategory("notRun");
	const unknownExecutionEntries = byCategory("unknownExecution");

	const fresh = summarizeEntries(freshEntries);
	const cached = summarizeEntries(cachedEntries);
	const cancelled = {
		...summarizeEntries(cancelledEntries),
		pass: false,
		signals: [...new Set(cancelledEntries.map((entry) => entry.cancelSignal).filter(Boolean))].sort(),
		unobservedSteps: cancelledEntries
			.filter((entry) => !entry.countsObserved)
			.map((entry) => entry.name),
	};
	const notRun = {
		steps: notRunEntries.length,
		names: notRunEntries.map((entry) => entry.name),
		reasons: [...new Set(notRunEntries.map((entry) => entry.reason).filter(Boolean))].sort(),
	};
	const unknownExecution = summarizeEntries(unknownExecutionEntries);

	const unknownCountEntries = entries.filter(
		(entry) =>
			entry.category !== "notRun" && entry.category !== "cancelled" && entry.countsStatus !== "complete",
	);
	const partialEntries = unknownCountEntries.filter((entry) => entry.countsStatus === "partial");
	const unknownOnlyEntries = unknownCountEntries.filter((entry) => entry.countsStatus !== "partial");
	const truncatedEntries = entries.filter((entry) => entry.outputTruncated);
	const unknown = {
		steps: unknownOnlyEntries.length,
		names: unknownOnlyEntries.map((entry) => entry.name),
		partialSteps: partialEntries.map((entry) => entry.name),
		truncatedSteps: truncatedEntries.map((entry) => entry.name),
		notRunSteps: notRun.steps,
		allUnobservableSteps: unknownCountEntries.length,
		totals: nullCounts(),
		observed: false,
	};

	const rawSimulated = Array.isArray(simulatedHits) ? simulatedHits : [];
	const simulatedNames = [];
	const simulatedSeen = new Set();
	for (const raw of rawSimulated) {
		const name =
			typeof raw === "string"
				? raw
				: raw && typeof raw === "object" && typeof raw.name === "string"
					? raw.name
					: null;
		if (!name) {
			mismatches.push("invalid-simulated-hit");
			continue;
		}
		if (simulatedSeen.has(name)) {
			mismatches.push("duplicate-simulated-hit");
			continue;
		}
		simulatedSeen.add(name);
		simulatedNames.push(name);
	}
	const cachedNames = new Set(cachedEntries.map((entry) => entry.name));
	if (simulatedNames.some((name) => cachedNames.has(name))) {
		mismatches.push("simulated-hit-overlaps-cached");
	}
	const simulated = {
		proposedHitSteps: simulatedNames.length,
		names: simulatedNames,
		label: SIMULATED_HIT_LABEL,
		countsAsFresh: false,
		countsAsCached: false,
	};

	const timeouts = {
		suite: entries.filter((entry) => entry.honestStatus === "timeout").map((entry) => entry.name),
		wrapper: entries.filter((entry) => entry.honestStatus === "wrapper_timeout").map((entry) => entry.name),
	};

	const stepCounts = {
		total: entries.length,
		raw: rawResults.length,
		fresh: fresh.steps,
		cached: cached.steps,
		cancelled: cancelled.steps,
		notRun: notRun.steps,
		unknownExecution: unknownExecution.steps,
		unknownCounts: unknownCountEntries.length,
	};
	const duplicates = duplicateNames;
	const stepsComplete =
		duplicates.length === 0 &&
		entries.every((entry) => entry.validName) &&
		cancelled.steps === 0 &&
		notRun.steps === 0 &&
		unknownExecution.steps === 0 &&
		unknownCountEntries.length === 0 &&
		timeouts.suite.length === 0 &&
		timeouts.wrapper.length === 0 &&
		mismatches.length === 0;
	const allPass =
		entries.length > 0 && entries.every((entry) => entry.honestStatus === "pass") && stepsComplete;

	const counts = {
		schemaVersion: COUNT_SCHEMA_VERSION,
		steps: stepCounts,
		fresh,
		cached,
		cancelled,
		notRun,
		unknownExecution,
		unknown,
		simulated,
		timeouts,
		perStep: entries.map(sanitizePerStep),
		groups: groups ?? null,
		stepsComplete,
		groupsComplete: groups === null || groups?.complete === true,
		complete: false,
		allPass,
		reconciliation: { ok: false, mismatches: [] },
	};
	return { counts, entries, mismatches, rawResults, duplicateNames };
}

function compareSummary(summary, core) {
	const mismatches = [];
	const { counts, entries, rawResults } = core;
	if (!summary || typeof summary !== "object") return ["summary-missing"];
	const summarySteps = summary.steps;
	if (summarySteps && typeof summarySteps === "object") {
		if (summarySteps.total !== rawResults.length) mismatches.push("summary-step-total-mismatch");
		if (summarySteps.executed !== counts.steps.fresh) mismatches.push("summary-executed-steps-mismatch");
		if (summarySteps.cached !== counts.steps.cached) mismatches.push("summary-cached-steps-mismatch");
		if (summarySteps.notRun !== counts.steps.notRun) mismatches.push("summary-not-run-steps-mismatch");
		const summaryCancelled = summarySteps.cancelled ?? 0;
		if (summaryCancelled !== counts.steps.cancelled) mismatches.push("summary-cancelled-steps-mismatch");
		const rawPassed = entries.filter((entry) => entry.outcome === "pass").length;
		if (Number.isFinite(summarySteps.passed) && summarySteps.passed !== rawPassed) {
			mismatches.push("summary-passed-steps-mismatch");
		}
		const rawFailed = entries.filter((entry) => entry.outcome === "fail").length;
		if (Number.isFinite(summarySteps.failed) && summarySteps.failed !== rawFailed) {
			mismatches.push("summary-failed-steps-mismatch");
		}
		if (Number.isFinite(summarySteps.timeout) && summarySteps.timeout !== counts.timeouts.suite.length) {
			mismatches.push("summary-timeout-steps-mismatch");
		}
		if (
			Number.isFinite(summarySteps.wrapperTimeout) &&
			summarySteps.wrapperTimeout !== counts.timeouts.wrapper.length
		) {
			mismatches.push("summary-wrapper-timeout-steps-mismatch");
		}
	}
	const summaryCounts = summary.counts;
	if (summaryCounts && typeof summaryCounts === "object") {
		const compareTotals = (label, actual, expected) => {
			if (!isPlainObject(actual)) return;
			for (const field of COUNT_FIELDS) {
				if (Number.isFinite(actual[field]) && actual[field] !== expected[field]) {
					mismatches.push(`summary-${label}-${field}-mismatch`);
				}
			}
		};
		compareTotals("executed", summaryCounts.executed, counts.fresh.observedSubtotal);
		compareTotals("cached", summaryCounts.cached, counts.cached.observedSubtotal);
		const compareList = (label, actual, expected) => {
			if (!Array.isArray(actual)) return;
			if (actual.length !== expected.length || actual.some((item, index) => item !== expected[index])) {
				mismatches.push(`summary-${label}-mismatch`);
			}
		};
		compareList("unknown-steps", summaryCounts.unknownSteps, counts.unknown.names);
		compareList("partial-steps", summaryCounts.partialSteps, counts.unknown.partialSteps);
		compareList("truncated-steps", summaryCounts.truncatedSteps, counts.unknown.truncatedSteps);
		if (Array.isArray(summaryCounts.cancelledSteps)) {
			compareList("cancelled-steps", summaryCounts.cancelledSteps, counts.cancelled.names);
		}
	}
	if (
		summary.complete === true &&
		(counts.steps.notRun > 0 ||
			counts.unknown.partialSteps.length > 0 ||
			counts.timeouts.wrapper.length > 0 ||
			entries.some(
				(entry) =>
					entry.category !== "notRun" &&
					entry.outputTruncated &&
					entry.countsStatus !== "complete",
			))
	) {
		mismatches.push("summary-complete-overclaims");
	}
	return [...new Set(mismatches)];
}

function finalizeCounts(core, { summary = null, extraMismatches = [] } = {}) {
	const mismatches = [...core.mismatches, ...extraMismatches];
	const groups = core.counts.groups;
	if (groups && groups.reconciliation && groups.reconciliation.ok === false) {
		for (const code of groups.reconciliation.mismatches || []) mismatches.push(`groups:${code}`);
	}
	if (summary !== null) mismatches.push(...compareSummary(summary, core));
	// Reconciliation checks that reported counts match the raw results. An
	// incomplete observation (unknown/partial/cancelled/not-run) is reported
	// through `complete`/`stepsComplete` and honest statuses, not as a
	// reconciliation mismatch — it must never be zero-filled or hidden.
	const unique = [...new Set(mismatches)];
	core.counts.reconciliation = { ok: unique.length === 0, mismatches: unique };
	core.counts.complete =
		core.counts.stepsComplete && core.counts.groupsComplete && core.counts.reconciliation.ok;
	return core.counts;
}

export function computeExactCounts(options = {}) {
	const { results, simulatedHits, groups, summary = null } = options;
	const core = buildCore({ results, simulatedHits, groups });
	return finalizeCounts(core, { summary });
}

function pickCategory(category) {
	return {
		steps: category.steps,
		names: category.names,
		totals: category.totals,
		observedSubtotal: category.observedSubtotal,
		observed: category.observed,
		statusCounts: category.statusCounts,
		passed: category.passed,
		rawPassed: category.rawPassed,
	};
}

function comparableCounts(counts, includeGroups = true) {
	return {
		steps: counts.steps,
		fresh: pickCategory(counts.fresh),
		cached: pickCategory(counts.cached),
		cancelled: { ...pickCategory(counts.cancelled), pass: counts.cancelled.pass, signals: counts.cancelled.signals },
		notRun: counts.notRun,
		unknown: counts.unknown,
		simulated: {
			proposedHitSteps: counts.simulated.proposedHitSteps,
			names: counts.simulated.names,
			label: counts.simulated.label,
			countsAsFresh: counts.simulated.countsAsFresh,
			countsAsCached: counts.simulated.countsAsCached,
		},
		timeouts: counts.timeouts,
		perStep: counts.perStep,
		...(includeGroups
			? {
					groups: counts.groups
						? {
								status: counts.groups.status,
								complete: counts.groups.complete,
								expected: counts.groups.expected,
								actual: counts.groups.actual,
								simulated: counts.groups.simulated,
							}
						: null,
				}
			: {}),
	};
}

export function reconcileExactCounts({ results, counts, summary = null } = {}) {
	if (!counts || typeof counts !== "object") return { ok: false, mismatches: ["counts-missing"] };
	const expected = computeExactCounts({
		results,
		simulatedHits: counts.simulated?.names ?? [],
		groups: counts.groups ?? null,
		summary,
	});
	const mismatches = [...expected.reconciliation.mismatches];
	const actualComparable = JSON.stringify(comparableCounts(counts));
	const expectedComparable = JSON.stringify(comparableCounts(expected));
	if (actualComparable !== expectedComparable) mismatches.push("counts-do-not-match-results");
	return { ok: mismatches.length === 0, mismatches: [...new Set(mismatches)] };
}

// ---------------------------------------------------------------------------
// Exact group counts from the launcher plan
// ---------------------------------------------------------------------------

function normalizePath(value) {
	return String(value).replaceAll("\\", "/").replace(/^\.\//, "");
}

export function summarizeGroupPlan(plan) {
	if (!plan || typeof plan !== "object") {
		return {
			status: "unknown",
			observable: false,
			reason: "group-plan-missing",
			expected: null,
			mismatches: ["group-plan-missing"],
		};
	}
	const mismatches = [];
	if (!Array.isArray(plan.grouped)) mismatches.push("invalid-grouped");
	if (!Array.isArray(plan.isolated)) mismatches.push("invalid-isolated");
	if (!Number.isInteger(plan.inputCount) || plan.inputCount < 0) mismatches.push("invalid-input-count");
	if (mismatches.length > 0) {
		return {
			status: "unknown",
			observable: false,
			reason: "invalid-group-plan",
			expected: null,
			mismatches,
		};
	}
	const groupNames = [];
	const groupSet = new Set();
	const filesSeen = new Set();
	const filesByGroup = {};
	let totalFiles = 0;
	for (const group of plan.grouped) {
		if (
			!group ||
			typeof group !== "object" ||
			typeof group.name !== "string" ||
			!group.name ||
			!Array.isArray(group.files) ||
			group.files.length === 0
		) {
			mismatches.push("invalid-group-entry");
			continue;
		}
		if (groupSet.has(group.name)) mismatches.push("duplicate-group-name");
		else {
			groupSet.add(group.name);
			groupNames.push(group.name);
		}
		let groupFileCount = 0;
		for (const file of group.files) {
			if (typeof file !== "string" || !file) {
				mismatches.push("invalid-group-file");
				continue;
			}
			if (filesSeen.has(file)) mismatches.push("duplicate-group-file");
			else filesSeen.add(file);
			groupFileCount += 1;
			totalFiles += 1;
		}
		filesByGroup[group.name] = groupFileCount;
	}
	const isolated = [];
	for (const file of plan.isolated) {
		if (typeof file !== "string" || !file) {
			mismatches.push("invalid-isolated-file");
			continue;
		}
		if (filesSeen.has(file)) mismatches.push("duplicate-isolated-file");
		else filesSeen.add(file);
		isolated.push(file);
		totalFiles += 1;
	}
	if (plan.inputCount !== totalFiles) mismatches.push("input-count-mismatch");
	if (mismatches.length > 0) {
		return {
			status: "unknown",
			observable: false,
			reason: "invalid-group-plan",
			expected: null,
			mismatches: [...new Set(mismatches)],
		};
	}
	return {
		status: "complete",
		observable: true,
		reason: null,
		expected: {
			groups: plan.grouped.length,
			isolated: isolated.length,
			inputs: totalFiles,
			executions: plan.grouped.length + isolated.length,
			filesByGroup,
			groupNames: [...groupNames].sort(),
		},
		mismatches: [],
	};
}

function isolationEntryName(value) {
	return normalizePath(value);
}

export function buildExactGroupCounts({ plan = null, results = null, simulatedHits = [] } = {}) {
	const planSummary = summarizeGroupPlan(plan);
	const simulatedNames = [];
	const simulatedSeen = new Set();
	const simulatedMismatches = [];
	if (!Array.isArray(simulatedHits)) simulatedMismatches.push("invalid-simulated-hits");
	for (const raw of Array.isArray(simulatedHits) ? simulatedHits : []) {
		const name =
			typeof raw === "string"
				? raw
				: raw && typeof raw === "object" && typeof raw.name === "string"
					? raw.name
					: null;
		if (!name) {
			simulatedMismatches.push("invalid-simulated-hit");
			continue;
		}
		if (simulatedSeen.has(name)) {
			simulatedMismatches.push("duplicate-simulated-hit");
			continue;
		}
		simulatedSeen.add(name);
		simulatedNames.push(name);
	}
	const simulated = {
		proposedHitGroups: simulatedNames.length,
		names: simulatedNames,
		label: SIMULATED_HIT_LABEL,
		countsAsFresh: false,
		countsAsCached: false,
	};
	if (!planSummary.observable) {
		const mismatches = [...new Set([...planSummary.mismatches, ...simulatedMismatches])];
		return {
			schemaVersion: COUNT_SCHEMA_VERSION,
			kind: "exact-group-counts",
			status: "unknown",
			observable: false,
			complete: false,
			reason: planSummary.reason,
			expected: null,
			actual: {
				status: "unknown",
				observable: false,
				groups: null,
				isolated: null,
				executions: null,
				tests: null,
				totals: nullCounts(),
				observedSubtotal: nullCounts(),
				matched: { groups: null, isolated: null, executions: null },
				missing: [],
				unexpected: [],
				duplicate: [],
				categories: { fresh: [], cached: [], cancelled: [], notRun: [], unknown: [] },
				perGroup: [],
			},
			simulated,
			reconciliation: { ok: false, mismatches },
		};
	}

	const expected = planSummary.expected;
	if (!Array.isArray(results)) {
		const mismatches = [
			...new Set([
				"group-results-unavailable",
				...(results === null || results === undefined ? [] : ["invalid-group-results"]),
				...simulatedMismatches,
			]),
		];
		return {
			schemaVersion: COUNT_SCHEMA_VERSION,
			kind: "exact-group-counts",
			status: "unknown",
			observable: false,
			complete: false,
			reason: "group-results-unavailable",
			expected,
			actual: {
				status: "unknown",
				observable: false,
				groups: null,
				isolated: null,
				executions: null,
				tests: null,
				totals: nullCounts(),
				observedSubtotal: nullCounts(),
				matched: { groups: null, isolated: null, executions: null },
				missing: [],
				unexpected: [],
				duplicate: [],
				categories: { fresh: [], cached: [], cancelled: [], notRun: [], unknown: [] },
				perGroup: [],
			},
			simulated,
			reconciliation: { ok: false, mismatches },
		};
	}

	const expectedByKey = new Map();
	for (const group of plan.grouped) {
		expectedByKey.set(`group:${group.name}`, { kind: "group", name: group.name, key: `group:${group.name}` });
	}
	for (const file of plan.isolated) {
		const normalized = isolationEntryName(file);
		expectedByKey.set(`isolated:${normalized}`, {
			kind: "isolated",
			name: file,
			key: `isolated:${normalized}`,
		});
	}
	const mismatches = [...simulatedMismatches];
	const matched = new Map();
	const unexpected = [];
	const duplicate = [];
	for (const raw of results) {
		if (!raw || typeof raw !== "object") {
			mismatches.push("invalid-group-result");
			continue;
		}
		const declaredKind = raw.kind === "isolated" || raw.kind === "group" ? raw.kind : null;
		const candidateName =
			typeof raw.group === "string"
				? raw.group
				: typeof raw.name === "string"
					? raw.name
					: typeof raw.file === "string"
						? raw.file
						: typeof raw.path === "string"
							? raw.path
							: typeof raw.target === "string"
								? raw.target
								: null;
		let key = null;
		if (declaredKind === "group" || (!declaredKind && expectedByKey.has(`group:${candidateName}`))) {
			if (candidateName && expectedByKey.has(`group:${candidateName}`)) key = `group:${candidateName}`;
		} else if (declaredKind === "isolated" || (!declaredKind && candidateName)) {
			const normalized = isolationEntryName(candidateName ?? "");
			if (expectedByKey.has(`isolated:${normalized}`)) key = `isolated:${normalized}`;
			else if (typeof raw.file === "string" || typeof raw.path === "string" || typeof raw.target === "string") {
				const pathCandidates = [raw.file, raw.path, raw.target].filter((value) => typeof value === "string");
				for (const value of pathCandidates) {
					const normalizedValue = isolationEntryName(value);
					if (expectedByKey.has(`isolated:${normalizedValue}`)) {
						key = `isolated:${normalizedValue}`;
						break;
					}
				}
			}
		}
		if (!key) {
			unexpected.push(candidateName || "unidentified-result");
			mismatches.push("unexpected-group-result");
			continue;
		}
		if (matched.has(key)) {
			duplicate.push(key);
			mismatches.push("duplicate-group-execution");
			continue;
		}
		const descriptor = expectedByKey.get(key);
		const normalizedCounts = normalizeObservedCounts(raw.counts, raw.countsStatus);
		const cancelled = isCancelledResult(raw);
		const rawStatus = safeCode(raw.status ?? raw.outcome, "unknown");
		const rawOutcome = safeCode(raw.outcome ?? raw.status, "unknown");
		const execution = safeCode(raw.execution, "unknown");
		const timeoutKind =
			raw.timeoutKind === "wrapper" || rawStatus === "wrapper_timeout" ? "wrapper" : raw.timeoutKind === "suite" || rawStatus === "timeout" ? "suite" : null;
		let category = "fresh";
		if (cancelled) category = "cancelled";
		else if (execution === "cached") category = "cached";
		else if (execution === "not_run" || rawStatus === "not_run" || rawOutcome === "not_run") category = "notRun";
		let honestStatus;
		if (category === "cancelled") honestStatus = "cancelled";
		else if (category === "notRun") honestStatus = "not_run";
		else if (timeoutKind === "wrapper") honestStatus = "wrapper_timeout";
		else if (timeoutKind === "suite") honestStatus = "timeout";
		else if (rawOutcome === "fail" || rawStatus === "failed" || rawStatus === "fail") honestStatus = "fail";
		else if (rawOutcome === "pass" && normalizedCounts.observed && !raw.outputTruncated) honestStatus = "pass";
		else if (rawOutcome === "pass") honestStatus = "incomplete";
		else honestStatus = "unknown";
		matched.set(key, {
			key,
			kind: descriptor.kind,
			name: descriptor.name,
			category,
			honestStatus,
			status: rawStatus,
			outcome: rawOutcome,
			execution,
			countsStatus: normalizedCounts.effectiveStatus,
			counts: normalizedCounts.hasCounts ? { ...normalizedCounts.counts } : null,
			countsObserved: normalizedCounts.observed,
			outputTruncated: Boolean(raw.outputTruncated),
			timeoutKind,
		});
	}
	const missing = [];
	for (const key of expectedByKey.keys()) if (!matched.has(key)) missing.push(key);
	if (missing.length > 0) mismatches.push("missing-group-result");
	const expectedGroups = plan.grouped.length;
	const expectedIsolated = plan.isolated.length;
	const matchedValues = [...matched.values()];
	const allMatched = missing.length === 0 && unexpected.length === 0 && duplicate.length === 0;
	const matchedGroups = matchedValues.filter((entry) => entry.kind === "group").length;
	const matchedIsolated = matchedValues.filter((entry) => entry.kind === "isolated").length;
	const allExpectedMatched = allMatched && matched.size === expectedByKey.size;
	const allCountsObserved = matchedValues.every((entry) => entry.countsObserved);
	const categories = { fresh: [], cached: [], cancelled: [], notRun: [], unknown: [] };
	for (const entry of matchedValues) {
		if (entry.category === "unknownExecution") categories.unknown.push(entry.name);
		else categories[entry.category].push(entry.name);
	}
	const observedSubtotal = nullCounts();
	for (const field of COUNT_FIELDS) {
		let sum = 0;
		for (const entry of matchedValues) {
			if (entry.countsObserved && entry.counts && Number.isFinite(entry.counts[field])) sum += entry.counts[field];
		}
		observedSubtotal[field] = sum;
	}
	const totals = allExpectedMatched && allCountsObserved && matchedValues.every((entry) => entry.category !== "cancelled" && entry.category !== "notRun")
		? { ...observedSubtotal }
		: nullCounts();
	const cancelledCount = matchedValues.filter((entry) => entry.category === "cancelled").length;
	const notRunCount = matchedValues.filter((entry) => entry.category === "notRun").length;
	const timeoutCount = matchedValues.filter(
		(entry) => entry.honestStatus === "timeout" || entry.honestStatus === "wrapper_timeout",
	).length;
	const complete =
		allExpectedMatched &&
		allCountsObserved &&
		cancelledCount === 0 &&
		notRunCount === 0 &&
		timeoutCount === 0 &&
		mismatches.length === 0;
	const categoryNames = (name) => categories[name];
	const actual = {
		status: complete ? "complete" : "partial",
		observable: complete,
		groups: allExpectedMatched || matchedGroups === expectedGroups ? matchedGroups : null,
		isolated: allExpectedMatched || matchedIsolated === expectedIsolated ? matchedIsolated : null,
		executions: allExpectedMatched ? matched.size : null,
		// Complete counts are reported exactly; incomplete/missing group evidence
		// keeps the totals object with null fields rather than zero-filling.
		tests: complete ? { ...observedSubtotal } : nullCounts(),
		totals,
		observedSubtotal,
		matched: { groups: matchedGroups, isolated: matchedIsolated, executions: matched.size },
		missing,
		unexpected,
		duplicate,
		categories: {
			fresh: categoryNames("fresh"),
			cached: categoryNames("cached"),
			cancelled: categoryNames("cancelled"),
			notRun: categoryNames("notRun"),
			unknown: categoryNames("unknown"),
		},
		perGroup: matchedValues.map((entry) => ({
			kind: entry.kind,
			name: entry.name,
			category: entry.category,
			honestStatus: entry.honestStatus,
			status: entry.status,
			outcome: entry.outcome,
			execution: entry.execution,
			countsStatus: entry.countsStatus,
			counts: entry.counts,
			countsObserved: entry.countsObserved,
			outputTruncated: entry.outputTruncated,
			...(entry.timeoutKind ? { timeoutKind: entry.timeoutKind } : {}),
		})),
	};
	const cachedGroupNames = new Set(matchedValues.filter((entry) => entry.category === "cached").map((entry) => entry.name));
	if (simulatedNames.some((name) => cachedGroupNames.has(name))) mismatches.push("simulated-hit-overlaps-cached");
	const uniqueMismatches = [...new Set(mismatches)];
	return {
		schemaVersion: COUNT_SCHEMA_VERSION,
		kind: "exact-group-counts",
		status: complete && uniqueMismatches.length === 0 ? "complete" : "partial",
		observable: complete && uniqueMismatches.length === 0,
		complete: complete && uniqueMismatches.length === 0,
		reason: complete && uniqueMismatches.length === 0 ? null : uniqueMismatches[0] ?? "group-counts-incomplete",
		expected,
		actual,
		simulated,
		reconciliation: { ok: uniqueMismatches.length === 0, mismatches: uniqueMismatches },
	};
}

// ---------------------------------------------------------------------------
// Cache fixture / receipt reuse validation
// ---------------------------------------------------------------------------

export function validateReceiptForReuse(receipt, context = {}) {
	const {
		treeHash = null,
		checkName = null,
		commandHash = null,
		requireExecutedTests = false,
		contract = null,
	} = context;
	if (!isPlainObject(receipt)) return { reusable: false, reason: "missing-receipt", complete: false };
	if (treeHash !== null && receipt.treeHash !== treeHash) {
		return { reusable: false, reason: "tree-mismatch", complete: false };
	}
	if (checkName !== null && receipt.checkName !== checkName) {
		return { reusable: false, reason: "check-mismatch", complete: false };
	}
	if (commandHash !== null && receipt.commandHash !== commandHash) {
		return { reusable: false, reason: "command-mismatch", complete: false };
	}
	if (receipt.failed === true || receipt.rejected === true) {
		return { reusable: false, reason: "failed-receipt", complete: false };
	}
	if (receipt.flaky === true || receipt.previouslyFailing === true) {
		return { reusable: false, reason: "flaky-receipt", complete: false };
	}
	if (
		(Number.isFinite(receipt.failureHistory) && receipt.failureHistory > 0) ||
		(Number.isFinite(receipt.failures) && receipt.failures > 0)
	) {
		return { reusable: false, reason: "failure-history", complete: false };
	}
	if (receipt.missingProof === true || receipt.proof === "missing") {
		return { reusable: false, reason: "missing-proof", complete: false };
	}
	if (typeof receipt.outcome === "string" && receipt.outcome !== "pass") {
		return { reusable: false, reason: "non-pass-outcome", complete: false };
	}
	if (
		typeof receipt.status === "string" &&
		!["pass", "passed", "hit"].includes(receipt.status)
	) {
		return { reusable: false, reason: "non-pass-status", complete: false };
	}
	const normalized = normalizeObservedCounts(receipt.counts, receipt.countsStatus);
	if (normalized.counts.fail !== null && normalized.counts.fail !== 0) {
		return { reusable: false, reason: "failed-test-count", complete: false };
	}
	if (normalized.counts.cancelled !== null && normalized.counts.cancelled !== 0) {
		return { reusable: false, reason: "cancelled-test-count", complete: false };
	}
	if (receipt.outputTruncated === true && normalized.effectiveStatus !== "complete") {
		// Truncated output stays incomplete; existing non-contract receipts may
		// still be surfaced as cached with incomplete evidence, but never fresh.
		if (requireExecutedTests) return { reusable: false, reason: "truncated-output", complete: false };
	}
	if (requireExecutedTests) {
		if (receipt.countsStatus !== "complete" || !normalized.observed) {
			return { reusable: false, reason: "incomplete-proof", complete: false };
		}
		if (contract && contract.ok !== true) {
			return {
				reusable: false,
				reason: contract.condition ? `contract:${contract.condition}` : "contract-failed",
				complete: false,
			};
		}
		const executed =
			normalized.counts.tests -
			(normalized.counts.skipped ?? 0) -
			(normalized.counts.todo ?? 0) -
			(normalized.counts.cancelled ?? 0);
		if (!(normalized.counts.tests > 0) || !(normalized.counts.pass > 0) || !(executed > 0)) {
			return { reusable: false, reason: "no-executed-tests", complete: false };
		}
	}
	return { reusable: true, reason: null, complete: normalized.observed };
}
