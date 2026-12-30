// Wave 6 W6-R2 read-only verification transparency view.
//
// Pure read-only projection and rendering over real owner outputs:
//   - tools/quality-gate.mjs summary/results/counts/receipts
//   - tools/shadow-verification.mjs explicit proposal-only report
//
// It never writes receipts/cache/config, never executes commands, never reads
// raw unbounded command output, never redacts owner verdicts or authority, and
// never invents a delta/reuse engine. Unknown/partial/truncated/timeout/
// cancelled/not-run/unavailable stay explicit; simulated proposals are always
// labelled `simulated-proposed-hit` and never counted as cached or fresh.

import { FULL_FALLBACK_TARGET } from "./shadow-impact.mjs";
import { COUNT_FIELDS, SIMULATED_HIT_LABEL, redactText } from "./shadow-counts.mjs";

export const VERIFICATION_VIEW_SCHEMA_VERSION = 1;
export const VERIFICATION_VIEW_KIND = "wave6-verification-view";
export const DEFAULT_VIEW_WIDTH = 80;
export const MIN_VIEW_WIDTH = 32;

const MAX_REASON_ITEMS = 12;
const MAX_LIST_ITEMS = 8;
const LIMITS_NOTE =
	"--no-cache is not write-free; only the explicit shadow CLI has a write-free gitDir boundary; no delta/reuse engine exists; supplemental tests are separate and never counted by a green gate";
const LIMITS_SUMMARY =
	"--no-cache is not write-free; only shadow CLI write-free gitDir boundary; no delta/reuse engine; supplemental tests are separate and never counted by a green gate";

function isRecord(value) {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function hasOwn(record, key) {
	return isRecord(record) && Object.hasOwn(record, key);
}

function finiteOrNull(value) {
	return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function boolOrNull(value) {
	return typeof value === "boolean" ? value : null;
}

function sanitizeText(value, redactValues = [], maxLength = 120, fallback = "unknown") {
	if (typeof value !== "string") return fallback;
	const text = redactText(value, { redactValues, maxLength });
	return text && text.length > 0 ? text : fallback;
}

function sanitizeToken(value, redactValues = [], maxLength = 80, fallback = "unknown") {
	if (typeof value !== "string") return fallback;
	const trimmed = value.trim();
	if (!trimmed) return fallback;
	return sanitizeText(trimmed, redactValues, maxLength, fallback);
}

function sanitizeList(value, redactValues = [], maxLength = 80) {
	if (!Array.isArray(value)) return [];
	const out = [];
	for (const item of value) {
		if (out.length >= MAX_REASON_ITEMS) break;
		const text = sanitizeToken(item, redactValues, maxLength, "");
		if (text && !out.includes(text)) out.push(text);
	}
	return out;
}

function sanitizeCounts(counts) {
	if (!isRecord(counts)) return null;
	const out = {};
	for (const field of COUNT_FIELDS) out[field] = finiteOrNull(counts[field]);
	return out;
}

function totalsWith(fill) {
	const out = {};
	for (const field of COUNT_FIELDS) out[field] = fill;
	return out;
}

function zeroCountTotals() {
	return { ...totalsWith(0), steps: 0 };
}

function nullCountTotals() {
	return totalsWith(null);
}

function staticLimits() {
	return {
		noCacheWriteFree: false,
		deltaReuseEngine: false,
		supplementalInFinalGate: false,
		note: LIMITS_NOTE,
	};
}

function emptyStatuses() {
	return {
		unknownSteps: [],
		partialSteps: [],
		truncatedSteps: [],
		timeoutSteps: [],
		wrapperTimeoutSteps: [],
		cancelledSteps: [],
		notRunSteps: [],
		unknownExecutionSteps: [],
	};
}

function emptySimulated() {
	return {
		proposedHitSteps: null,
		proposedHitGroups: null,
		names: [],
		label: SIMULATED_HIT_LABEL,
		countsAsFresh: false,
		countsAsCached: false,
		countedInFresh: false,
		countedInCached: false,
		reuseEnabled: false,
	};
}

function emptyCategory() {
	return {
		steps: null,
		names: [],
		totals: nullCountTotals(),
		observedSubtotal: nullCountTotals(),
		observed: false,
		statusCounts: {},
	};
}

function unavailableView(reason, { issues = [], redactValues = [] } = {}) {
	const uniqueIssues = [...new Set(issues.map((issue) => sanitizeToken(issue, redactValues, 80, "issue")))];
	const baseReason = sanitizeText(reason, redactValues, 200, "verification input is unavailable");
	const combinedReason =
		uniqueIssues.length > 0 && !uniqueIssues.every((issue) => baseReason.includes(issue))
			? `${baseReason}: ${uniqueIssues.join(",")}`
			: baseReason;
	return {
		schemaVersion: VERIFICATION_VIEW_SCHEMA_VERSION, kind: VERIFICATION_VIEW_KIND, status: "unavailable",
		sourceKind: "unavailable", owner: "verification-view", source: "unavailable", reason: combinedReason, issues: uniqueIssues,
		authoritative: false, fullGateAuthoritative: false, verdictSource: "unavailable",
		verdict: { ok: null, complete: null, exitStatus: null },
		fresh: emptyCategory(), cached: { ...emptyCategory(), hits: null }, simulated: emptySimulated(), statuses: emptyStatuses(),
		requireExecutedTests: { enforcedSteps: 0, rejectedHits: 0, gateEnforced: true },
		steps: [], groups: null,
		fallback: {
			required: null, target: null, reasons: ["unavailable"], reasonOmitted: false,
			fullGateExecuted: null, skippedChecks: false, usesCachedOrSimulatedProof: false,
		},
		shadow: null, drift: null, limits: staticLimits(),
		provenance: { owner: "verification-view", source: "unavailable", scope: "verification", revision: "unknown", freshness: "unavailable" },
	};
}

function summarizeReason(reason, redactValues = []) {
	if (typeof reason === "string") {
		return sanitizeText(reason, redactValues, 160, "unknown-reason");
	}
	if (!isRecord(reason)) return "unknown-reason";
	const parts = [];
	if (reason.source !== undefined) parts.push(`source=${sanitizeToken(reason.source, redactValues, 40)}`);
	if (reason.kind !== undefined) parts.push(`kind=${sanitizeToken(reason.kind, redactValues, 60)}`);
	if (reason.target !== undefined) parts.push(`target=${sanitizeToken(reason.target, redactValues, 60)}`);
	for (const field of ["groups", "steps", "names", "stages"]) {
		if (Array.isArray(reason[field])) {
			const values = sanitizeList(reason[field], redactValues, 60);
			if (values.length > 0) parts.push(`${field}=${values.join(",")}`);
		}
	}
	return parts.length > 0 ? parts.join(" ") : "unknown-reason";
}

function readRejectedCachedReason(result, counts, countsStatus, requireExecutedTests) {
	const outcome = typeof result.outcome === "string" ? result.outcome : "";
	const status = typeof result.status === "string" ? result.status : "";
	if (outcome !== "pass" || !["hit", "pass", "passed"].includes(status)) return "non-pass-cached-proof";
	if (result.failedCondition !== undefined && result.failedCondition !== null) return "cached-proof-failed";
	if (!requireExecutedTests) return null;
	if (countsStatus !== "complete" || !counts) return "require_executed_tests-incomplete-counts";
	for (const field of ["tests", "pass", "fail", "cancelled", "skipped", "todo"]) {
		if (!Number.isFinite(counts[field])) return "require_executed_tests-missing-counts";
	}
	if (!(counts.tests > 0) || !(counts.pass > 0) || counts.fail !== 0 || counts.cancelled !== 0) {
		return "require_executed_tests-contract";
	}
	const executed = counts.tests - counts.skipped - counts.todo - counts.cancelled;
	if (!(executed > 0)) return "require_executed_tests-no-executed-tests";
	if (Number.isFinite(result.executedTests) && result.executedTests <= 0) {
		return "require_executed_tests-no-executed-count";
	}
	return null;
}

function projectStep(result, index, redactValues, issues) {
	const fallbackName = `unreadable-step-${index + 1}`;
	const name = sanitizeToken(result && typeof result.name === "string" && result.name.trim() ? result.name : fallbackName, redactValues, 80, fallbackName);
	const execution = sanitizeToken(result?.execution, redactValues, 40, "unknown");
	const status = sanitizeToken(result?.status ?? result?.outcome, redactValues, 40, "unknown");
	const outcome = sanitizeToken(result?.outcome ?? result?.status, redactValues, 40, "unknown");
	const countsStatus = sanitizeToken(result?.countsStatus, redactValues, 40, "unknown");
	const counts = sanitizeCounts(result?.counts);
	const outputTruncated = result?.outputTruncated === true;
	const requireExecutedTests = result?.requireExecutedTests === true;
	const isCancelled = result?.cancelled === true || execution === "cancelled" || status === "cancelled" || outcome === "cancelled";
	const isNotRun = execution === "not_run" || status === "not_run" || outcome === "not_run";
	const timeoutKind =
		result?.timeoutKind === "wrapper" || status === "wrapper_timeout"
			? "wrapper"
			: result?.timeoutKind === "suite" || status === "timeout"
				? "suite"
				: null;
	const isCached = execution === "cached" || status === "hit";
	const rejection = isCached ? readRejectedCachedReason(result, counts, countsStatus, requireExecutedTests) : null;
	if (rejection) issues.add("cached-receipt-rejected");
	let honestStatus;
	if (isCancelled) honestStatus = "cancelled";
	else if (isNotRun) honestStatus = "not_run";
	else if (timeoutKind === "wrapper") honestStatus = "wrapper_timeout";
	else if (timeoutKind === "suite") honestStatus = "timeout";
	else if (outcome === "fail" || status === "failed" || status === "fail") honestStatus = "fail";
	else if (isCached) honestStatus = rejection ? "rejected-cached" : "cached";
	else if (outcome === "pass") {
		honestStatus = outputTruncated ? "incomplete/truncated" : countsStatus !== "complete" || !counts ? "incomplete" : "pass";
	} else honestStatus = "unknown";
	const countsObserved = countsStatus === "complete" && counts !== null;
	return {
		name, required: result?.required !== false, execution, status, outcome, honestStatus, countsStatus,
		counts: countsObserved ? counts : null, countsObserved, outputTruncated,
		...(timeoutKind ? { timeoutKind } : {}),
		...(typeof result?.cancelSignal === "string" && result.cancelSignal ? { cancelSignal: sanitizeToken(result.cancelSignal, redactValues, 40) } : {}),
		...(typeof result?.reason === "string" && result.reason ? { reason: sanitizeToken(result.reason, redactValues, 80) } : {}),
		requireExecutedTests, accepted: !rejection,
		...(rejection ? { rejection } : {}),
	};
}

function projectSteps(resultsRaw, redactValues, issues) {
	if (!Array.isArray(resultsRaw)) return [];
	const steps = [];
	const seen = new Set();
	for (let index = 0; index < resultsRaw.length; index++) {
		const result = resultsRaw[index];
		if (!isRecord(result)) continue;
		const step = projectStep(result, index, redactValues, issues);
		if (seen.has(step.name)) {
			issues.add("duplicate-step-name");
			continue;
		}
		seen.add(step.name);
		steps.push(step);
	}
	return steps;
}

function hasFiniteCounts(counts) {
	return isRecord(counts) && COUNT_FIELDS.some((field) => Number.isFinite(counts[field]));
}

function categoryHasObservedCounts(names, steps) {
	if (!Array.isArray(names) || names.length === 0) return false;
	const nameSet = new Set(names);
	return steps.some(
		(step) => nameSet.has(step.name) && step.countsObserved === true && hasFiniteCounts(step.counts),
	);
}

function fallbackHasObservedCounts(fallback) {
	if (!hasFiniteCounts(fallback)) return false;
	if (Number.isFinite(fallback.steps)) return fallback.steps > 0;
	return COUNT_FIELDS.some((field) => Number.isFinite(fallback[field]) && fallback[field] !== 0);
}

function observedSubtotalFor(exactCategory, fallback, hasObservedCounts) {
	// shadow-counts initializes observedSubtotal to zero even when no step
	// counts were observed. Keep the subtotal unknown unless counts evidence
	// exists, so all-unknown lint-only runs never show tests=0; genuinely
	// observed zero counts stay zero.
	if (!hasObservedCounts && exactCategory?.observed !== true) {
		return fallbackHasObservedCounts(fallback) ? sanitizeCounts(fallback) : nullCountTotals();
	}
	if (hasFiniteCounts(exactCategory?.observedSubtotal)) return sanitizeCounts(exactCategory.observedSubtotal);
	if (hasFiniteCounts(fallback)) return sanitizeCounts(fallback);
	if (hasFiniteCounts(exactCategory?.totals)) return sanitizeCounts(exactCategory.totals);
	if (isRecord(exactCategory?.observedSubtotal)) return sanitizeCounts(exactCategory.observedSubtotal);
	return nullCountTotals();
}

function readCategory(
	exactCategory,
	names,
	{
		emptyAsUnknown = false,
		contaminated = false,
		observedSubtotalFallback = null,
		hasObservedCounts = false,
	} = {},
) {
	if (emptyAsUnknown && names.length === 0) {
		return {
			steps: 0,
			names,
			totals: nullCountTotals(),
			observedSubtotal: nullCountTotals(),
			observed: false,
			statusCounts: {},
		};
	}
	const totals = contaminated ? nullCountTotals() : sanitizeCounts(exactCategory?.totals) ?? nullCountTotals();
	const observedSubtotal = contaminated
		? nullCountTotals()
		: observedSubtotalFor(exactCategory, observedSubtotalFallback, hasObservedCounts);
	const statusCounts = isRecord(exactCategory?.statusCounts)
		? Object.fromEntries(
				Object.entries(exactCategory.statusCounts)
					.filter(([, value]) => Number.isFinite(value))
					.map(([key, value]) => [sanitizeToken(key, [], 30, "unknown"), value]),
			)
		: {};
	return {
		steps: names.length,
		names,
		totals,
		observedSubtotal,
		observed: exactCategory?.observed === true && !contaminated,
		statusCounts,
	};
}

function projectGroups(rawGroups, redactValues) {
	if (!isRecord(rawGroups)) {
		return { status: "unavailable", complete: false, expected: null, actual: null, simulated: null, perGroup: [], reconciliation: { ok: false, mismatches: [] } };
	}
	const actual = isRecord(rawGroups.actual) ? rawGroups.actual : null;
	const expected = isRecord(rawGroups.expected) ? rawGroups.expected : null;
	const perGroup = (Array.isArray(actual?.perGroup) ? actual.perGroup : [])
		.slice(0, 40)
		.filter((entry) => isRecord(entry) && typeof entry.name === "string")
		.map((entry) => ({
			kind: sanitizeToken(entry.kind, redactValues, 20, "group"),
			name: sanitizeToken(entry.name, redactValues, 80, "unnamed-group"),
			category: sanitizeToken(entry.category, redactValues, 30, "unknown"),
			honestStatus: sanitizeToken(entry.honestStatus, redactValues, 30, "unknown"),
			countsStatus: sanitizeToken(entry.countsStatus, redactValues, 30, "unknown"),
			counts: sanitizeCounts(entry.counts),
			outputTruncated: entry.outputTruncated === true,
		}));
	const categoryNames = isRecord(actual?.categories)
		? Object.fromEntries(
				["fresh", "cached", "cancelled", "notRun", "unknown"].map((key) => [key, sanitizeList(actual.categories[key], redactValues)]),
			)
		: null;
	return {
		status: sanitizeToken(rawGroups.status, redactValues, 30, "unknown"),
		complete: rawGroups.complete === true,
		expected: expected
			? { grouped: finiteOrNull(expected.grouped), isolated: finiteOrNull(expected.isolated), executions: finiteOrNull(expected.executions) }
			: null,
		actual: actual
			? {
					status: sanitizeToken(actual.status, redactValues, 30, "unknown"),
					observed: actual.observed === true,
					groups: finiteOrNull(actual.groups),
					isolated: finiteOrNull(actual.isolated),
					executions: finiteOrNull(actual.executions),
					categories: categoryNames,
				}
			: null,
		simulated: isRecord(rawGroups.simulated)
			? {
					proposedHitGroups: finiteOrNull(rawGroups.simulated.proposedHitGroups),
					names: sanitizeList(rawGroups.simulated.names, redactValues),
					label: SIMULATED_HIT_LABEL, countsAsFresh: false, countsAsCached: false,
				}
			: null,
		perGroup,
		reconciliation: isRecord(rawGroups.reconciliation)
			? { ok: rawGroups.reconciliation.ok === true, mismatches: sanitizeList(rawGroups.reconciliation.mismatches, redactValues) }
			: { ok: false, mismatches: [] },
	};
}

function deriveStatuses(steps, exact, summary, redactValues) {
	const statuses = emptyStatuses();
	const add = (key, names) => {
		for (const name of names) {
			if (name && !statuses[key].includes(name)) statuses[key].push(name);
		}
	};
	const exactUnknown = isRecord(exact?.unknown) ? exact.unknown : {};
	for (const [key, sources] of [
		["unknownSteps", [exactUnknown.names, summary?.counts?.unknownSteps]],
		["partialSteps", [exactUnknown.partialSteps, summary?.counts?.partialSteps]],
		["truncatedSteps", [exactUnknown.truncatedSteps, summary?.counts?.truncatedSteps]],
		["timeoutSteps", [exact?.timeouts?.suite]],
		["wrapperTimeoutSteps", [exact?.timeouts?.wrapper]],
		["cancelledSteps", [exact?.cancelled?.names, summary?.counts?.cancelledSteps, summary?.cancelled?.names]],
		["notRunSteps", [exact?.notRun?.names]],
		["unknownExecutionSteps", [exact?.unknownExecution?.names]],
	]) {
		for (const source of sources) add(key, sanitizeList(source, redactValues));
	}

	for (const step of steps) {
		const endedNormally = step.honestStatus !== "cancelled" && step.honestStatus !== "not_run";
		if (step.honestStatus === "cancelled") add("cancelledSteps", [step.name]);
		else if (step.honestStatus === "not_run") add("notRunSteps", [step.name]);
		else if (step.honestStatus === "timeout") add("timeoutSteps", [step.name]);
		else if (step.honestStatus === "wrapper_timeout") add("wrapperTimeoutSteps", [step.name]);
		if (endedNormally && step.countsStatus === "partial") add("partialSteps", [step.name]);
		if (step.outputTruncated) add("truncatedSteps", [step.name]);
		if (endedNormally && step.countsStatus !== "complete" && step.countsStatus !== "partial" && !["timeout", "wrapper_timeout"].includes(step.honestStatus)) {
			add("unknownSteps", [step.name]);
		}
		if (!["executed", "fresh", "cached", "cancelled", "not_run", "cancelled"].includes(step.execution)) {
			add("unknownExecutionSteps", [step.name]);
		}
	}
	return statuses;
}

function projectFallbackTarget(value, redactValues) {
	if (value === null || value === undefined) return null;
	return sanitizeToken(value, redactValues, 60, "");
}

function namesWhere(steps, predicate) {
	return steps.filter(predicate).map((step) => step.name);
}

function isCachedStep(step) {
	return step.execution === "cached" || step.status === "hit";
}

function rejectedCachedHits(steps) {
	return steps.filter((step) => isCachedStep(step) && step.accepted === false);
}

function cachedCategory(category, cachedNames, contaminated, observedSubtotalFallback = null, hasObservedCounts = false) {
	return {
		...(cachedNames.length === 0
			? {
					...emptyCategory(),
					steps: 0,
					names: [],
					totals: zeroCountTotals(),
					observedSubtotal: zeroCountTotals(),
					observed: true,
					statusCounts: {},
				}
			: readCategory(category, cachedNames, { contaminated, observedSubtotalFallback, hasObservedCounts })),
		hits: cachedNames.length,
	};
}

function availableView(fields) {
	const { shadow = null, drift = null, ...rest } = fields;
	return {
		schemaVersion: VERIFICATION_VIEW_SCHEMA_VERSION,
		kind: VERIFICATION_VIEW_KIND,
		status: "available",
		...rest,
		shadow,
		drift,
		limits: staticLimits(),
	};
}

function projectGate(input, options = {}) {
	const redactValues = Array.isArray(options.redactValues) ? options.redactValues : [];
	const summary = isRecord(input.summary) ? input.summary : {};
	const resultsRaw = Array.isArray(input.results) ? input.results : Array.isArray(summary.results) ? summary.results : null;
	if (!resultsRaw) {
		return unavailableView("quality-gate output has no results", { redactValues });
	}
	const issues = new Set();
	const steps = projectSteps(resultsRaw, redactValues, issues);
	const exact = isRecord(summary.exact) ? summary.exact : null;
	const freshNames = namesWhere(
		steps,
		(step) => ["executed", "fresh"].includes(step.execution) && !["cancelled", "not_run"].includes(step.honestStatus),
	);
	const cachedNames = namesWhere(steps, (step) => isCachedStep(step) && step.accepted);

	const exactFreshNames = sanitizeList(exact?.fresh?.names, redactValues);
	const exactCachedNames = sanitizeList(exact?.cached?.names, redactValues);
	const cachedNameSet = new Set(cachedNames);
	const freshNameSet = new Set(freshNames);
	let freshContaminated = false;
	let cachedContaminated = false;
	for (const name of exactFreshNames) {
		if (cachedNameSet.has(name) || steps.some((step) => step.name === name && step.execution === "cached")) {
			issues.add("cached-counted-as-fresh");
			freshContaminated = true;
		}
	}
	for (const name of exactCachedNames) {
		if (freshNameSet.has(name)) {
			issues.add("fresh-counted-as-cached");
			cachedContaminated = true;
		}
	}
	const simulatedNames = sanitizeList(exact?.simulated?.names, redactValues);
	if (exact?.simulated?.countsAsFresh === true) {
		issues.add("simulated-counted-as-fresh");
		freshContaminated = true;
	}
	if (exact?.simulated?.countsAsCached === true || simulatedNames.some((name) => cachedNameSet.has(name))) {
		issues.add("simulated-counted-as-cached");
		cachedContaminated = true;
	}
	if (!issues.has("duplicate-step-name") && finiteOrNull(exact?.fresh?.steps) !== null && exact.fresh.steps !== freshNames.length) {
		if (exact.fresh.steps > freshNames.length) {
			issues.add(simulatedNames.length > 0 ? "simulated-counted-as-fresh" : "fresh-step-count-mismatch");
			freshContaminated = true;
		}
	}
	if (!issues.has("duplicate-step-name") && finiteOrNull(exact?.cached?.steps) !== null && exact.cached.steps !== cachedNames.length) {
		issues.add("cached-receipt-rejected");
		cachedContaminated = true;
	}

	const rejectedHits = rejectedCachedHits(steps).length;
	const hasUnobservableSteps = steps.some(
		(step) =>
			["cancelled", "not_run"].includes(step.honestStatus) ||
			step.countsStatus === "partial" ||
			(step.countsStatus !== "complete" && !["timeout", "wrapper_timeout"].includes(step.honestStatus)),
	);
	const fresh = readCategory(exact?.fresh, freshNames, {
		emptyAsUnknown: freshNames.length === 0 && (hasUnobservableSteps || rejectedHits > 0),
		contaminated: freshContaminated || issues.has("duplicate-step-name") || issues.has("fresh-step-count-mismatch"),
		observedSubtotalFallback: summary?.counts?.executed,
		hasObservedCounts: categoryHasObservedCounts(freshNames, steps),
	});
	const cached = cachedCategory(
		exact?.cached,
		cachedNames,
		cachedContaminated,
		summary?.counts?.cached,
		categoryHasObservedCounts(cachedNames, steps),
	);
	const statuses = deriveStatuses(steps, exact, summary, redactValues);
	const groups = projectGroups(exact?.groups ?? input.groups ?? null, redactValues);
	const ok = boolOrNull(input.ok) ?? boolOrNull(summary.ok);
	const complete = boolOrNull(summary.complete) ?? boolOrNull(exact?.complete);
	const enforcedSteps = steps.filter((step) => step.requireExecutedTests).length;
	let fallbackReason;
	if (typeof options.fullUncachedReason === "string" && options.fullUncachedReason.trim()) {
		fallbackReason = sanitizeText(options.fullUncachedReason, redactValues, 160, "full uncached execution");
	} else if (cachedNames.length > 0) {
		fallbackReason = "not required: cached receipts reused; full gate authoritative";
	} else {
		fallbackReason = "full uncached execution: no cached receipts reused";
	}
	const simulated = {
		...emptySimulated(),
		proposedHitSteps: finiteOrNull(exact?.simulated?.proposedHitSteps) ?? 0,
		names: simulatedNames,
	};
	const revision = sanitizeToken(input.shortHash ?? input.treeHash, redactValues, 40, "unknown");
	return {
		...availableView({
			owner: "tools/quality-gate.mjs", source: "quality-gate summary/results/counts",
			reason: "read-only projection of quality-gate output", issues: [...issues].sort(),
			authoritative: true, fullGateAuthoritative: true, verdictSource: "quality-gate",
			verdict: { ok, complete, exitStatus: finiteOrNull(summary.exitStatus) },
			fresh, cached, simulated, statuses, requireExecutedTests: { enforcedSteps, rejectedHits, gateEnforced: true },
			steps, groups,
			fallback: {
				required: false, target: null, reasons: [fallbackReason], reasonOmitted: false,
				fullGateExecuted: true, skippedChecks: false, usesCachedOrSimulatedProof: false,
			},
			provenance: {
				owner: "tools/quality-gate.mjs", source: "quality-gate summary/results/counts",
				scope: "final_gate/verification", revision,
				freshness: freshNames.length > 0 ? "fresh" : cachedNames.length > 0 ? "cached" : "unknown",
			},
		}),
		sourceKind: "quality-gate",
	};
}

function shadowProposalViolations(input, shadow, selection, cache, counts, simCounts, fullResults, redactValues) {
	const issues = new Set();
	if (input.authoritative === true || shadow.authoritative === true) issues.add("shadow-authoritative-claimed");
	if (shadow.mode !== undefined && shadow.mode !== "proposal-only") issues.add("shadow-not-proposal-only");
	if (!selection || selection.enabled !== false) issues.add("shadow-selection-enabled");
	if (!cache || cache.reuseEnabled !== false) issues.add("shadow-reuse-enabled");
	if (input.verdictSource !== undefined && input.verdictSource !== "full-uncached-gate") {
		issues.add("shadow-verdict-source-not-full-gate");
	}
	if (input.fallback?.usesCachedOrSimulatedProof === true) issues.add("shadow-cached-or-simulated-proof");
	const stopFullGate = boolOrNull(input.stop?.fullGateExecuted);
	const fallbackFullGate = boolOrNull(input.fallback?.fullGateExecuted);
	if (stopFullGate === false || fallbackFullGate === false) issues.add("full-gate-not-executed");
	if (stopFullGate !== null && fallbackFullGate !== null && stopFullGate !== fallbackFullGate) {
		issues.add("full-gate-execution-conflict");
	}
	if (stopFullGate !== true || fallbackFullGate !== true) {
		if (stopFullGate === null || fallbackFullGate === null) issues.add("full-gate-execution-missing");
	}
	if (!simCounts) {
		issues.add("simulated-state-unknown");
		return issues;
	}
	if (simCounts.label !== undefined && simCounts.label !== SIMULATED_HIT_LABEL) issues.add("simulated-label-invalid");
	if (simCounts.countsAsFresh === true) issues.add("simulated-counted-as-fresh");
	if (simCounts.countsAsCached === true) issues.add("simulated-counted-as-cached");
	const entries = Array.isArray(cache?.simulatedProposedHits?.entries)
		? cache.simulatedProposedHits.entries
		: [];
	for (const entry of entries) {
		if (!isRecord(entry)) continue;
		if (entry.label !== undefined && entry.label !== SIMULATED_HIT_LABEL) issues.add("simulated-label-invalid");
		for (const claim of ["cached", "fresh", "authoritative", "skipsExecution", "reuse"]) {
			if (entry[claim] === true) {
				issues.add(claim === "fresh" ? "simulated-counted-as-fresh" : `simulated-claimed-${claim.toLowerCase()}`);
			}
		}
	}
	const derivedExecuted = (fullResults ?? [])
		.filter((result) => isRecord(result) && (result.execution === "executed" || result.execution === "fresh"))
		.map((result) => sanitizeToken(result.name, redactValues, 80, ""));
	const simulatedNames = sanitizeList(simCounts.names, redactValues);
	const simEntriesNames = entries.map((entry) => sanitizeToken(entry?.name, redactValues, 80, "")).filter(Boolean);
	const allSimNames = [...new Set([...simulatedNames, ...simEntriesNames])];
	const cachedNames = sanitizeList(counts?.cached?.names, redactValues);
	if (allSimNames.some((name) => cachedNames.includes(name))) issues.add("simulated-counted-as-cached");
	const freshNames = sanitizeList(counts?.fresh?.names, redactValues);
	if (Array.isArray(fullResults)) {
		const derivedFreshNames = derivedExecuted.filter(Boolean);
		const freshSteps = finiteOrNull(counts?.fresh?.steps);
		const extraFresh = freshNames.filter((name) => !derivedFreshNames.includes(name));
		const missingFresh = derivedFreshNames.filter((name) => !freshNames.includes(name));
		if (
			(freshSteps !== null && freshSteps !== derivedFreshNames.length) ||
			extraFresh.length > 0 ||
			missingFresh.length > 0
		) {
			issues.add(allSimNames.length > 0 || (freshSteps !== null && freshSteps > derivedFreshNames.length)
				? "simulated-counted-as-fresh"
				: "fresh-step-count-mismatch");
		}
	}
	return issues;
}

function projectShadow(input, options = {}) {
	const redactValues = Array.isArray(options.redactValues) ? options.redactValues : [];
	const full = isRecord(input.full) ? input.full : null;
	const shadow = isRecord(input.shadow) ? input.shadow : null;
	if (!full || !shadow) {
		return unavailableView("shadow report is missing full or shadow sections", { redactValues });
	}
	const selection = isRecord(shadow.selection) ? shadow.selection : null;
	const cache = isRecord(shadow.cache) ? shadow.cache : null;
	const counts = isRecord(input.counts) ? input.counts : {};
	const simCounts = isRecord(counts.simulated) ? counts.simulated : null;
	const fullResults = Array.isArray(full.results) ? full.results : null;
	const violations = shadowProposalViolations(input, shadow, selection, cache, counts, simCounts, fullResults, redactValues);
	if (violations.size > 0) {
		return unavailableView("shadow output violates proposal-only invariants", { issues: [...violations], redactValues });
	}
	const issues = new Set();
	const steps = projectSteps(fullResults ?? counts.perStep ?? [], redactValues, issues);
	const freshNames = namesWhere(
		steps,
		(step) => ["executed", "fresh"].includes(step.execution) && !["cancelled", "not_run"].includes(step.honestStatus),
	);
	const cachedNames = namesWhere(steps, (step) => isCachedStep(step) && step.accepted);
	const exact = counts;
	const freshContaminated = issues.has("duplicate-step-name");
	const fresh = readCategory(exact?.fresh, freshNames, {
		emptyAsUnknown: freshNames.length === 0,
		contaminated: freshContaminated,
		observedSubtotalFallback: full.summary?.counts?.executed,
		hasObservedCounts: categoryHasObservedCounts(freshNames, steps),
	});
	const cached = cachedCategory(
		exact?.cached,
		cachedNames,
		issues.has("cached-receipt-rejected"),
		full.summary?.counts?.cached,
		categoryHasObservedCounts(cachedNames, steps),
	);
	const statuses = deriveStatuses(steps, exact, full.summary, redactValues);
	const rawFallback = isRecord(input.fallback) ? input.fallback : null;
	const rawStop = isRecord(input.stop) ? input.stop : {};
	const stopped = rawStop.stopped === true;
	const stopReasons = Array.isArray(rawStop.reasons)
		? rawStop.reasons.slice(0, MAX_REASON_ITEMS).map((reason) => summarizeReason(reason, redactValues))
		: [];
	if (stopped && stopReasons.length === 0) {
		stopReasons.push("omitted/unknown");
		issues.add("stop-reason-omitted");
	}
	const rawFallbackReasons = Array.isArray(rawFallback?.reasons) ? rawFallback.reasons : [];
	const fallbackReasons = rawFallbackReasons.slice(0, MAX_REASON_ITEMS).map((reason) => summarizeReason(reason, redactValues));
	const fallbackRequired = boolOrNull(rawFallback?.required);
	let reasonOmitted = false;
	if (fallbackRequired === true && fallbackReasons.length === 0) {
		reasonOmitted = true;
		fallbackReasons.push("omitted/unknown");
		issues.add("fallback-reason-omitted");
	}
	const fallbackTarget = projectFallbackTarget(rawFallback?.target, redactValues);
	if (fallbackRequired === true && fallbackTarget && fallbackTarget !== FULL_FALLBACK_TARGET) {
		issues.add("invented-fallback-engine");
	}
	const stopFullGate = boolOrNull(rawStop.fullGateExecuted);
	const fallbackFullGate = boolOrNull(rawFallback?.fullGateExecuted);
	const fullGateExecuted =
		stopFullGate === true && fallbackFullGate === true
			? true
			: stopFullGate === false || fallbackFullGate === false
				? false
				: null;
	const simEntries = Array.isArray(cache?.simulatedProposedHits?.entries)
		? cache.simulatedProposedHits.entries
		: [];
	const simulatedNames = sanitizeList(
		[
			...(Array.isArray(simCounts?.names) ? simCounts.names : []),
			...simEntries.map((entry) => (isRecord(entry) ? entry.name : null)),
		],
		redactValues,
	);
	const simulatedGroups = isRecord(counts.simulatedGroups) ? counts.simulatedGroups : null;
	const groupSimulated = isRecord(counts.groups?.simulated) ? counts.groups.simulated : null;
	const simulated = {
		...emptySimulated(),
		proposedHitSteps: finiteOrNull(simCounts?.proposedHitSteps),
		proposedHitGroups: finiteOrNull(simulatedGroups?.proposedHits) ?? finiteOrNull(groupSimulated?.proposedHitGroups),
		names: simulatedNames,
	};
	const groups = projectGroups(input.groups ?? counts.groups ?? null, redactValues);
	const drift = isRecord(input.drift) ? input.drift : {};
	const driftStages = Array.isArray(drift.stages)
		? drift.stages
				.slice(0, MAX_REASON_ITEMS)
				.map((stage) => sanitizeToken(isRecord(stage) ? stage.stage : stage, redactValues, 80, "unknown-stage"))
		: [];
	const fullSummary = isRecord(full.summary) ? full.summary : {};
	const revision = sanitizeToken(input.revision?.head ?? input.revision?.shortHashBefore, redactValues, 40, "unknown");
	const ok = boolOrNull(full.ok);
	const complete = boolOrNull(fullSummary.complete);
	return {
		...availableView({
			owner: "tools/shadow-verification.mjs", source: "shadow-verification-report",
			reason: "read-only projection of explicit proposal-only shadow report", issues: [...issues].sort(),
			authoritative: false, fullGateAuthoritative: fullGateExecuted === true, verdictSource: "full-uncached-gate",
			verdict: { ok, complete, exitStatus: finiteOrNull(full.exitStatus) },
			fresh, cached, simulated, statuses,
			requireExecutedTests: {
				enforcedSteps: steps.filter((step) => step.requireExecutedTests).length,
				rejectedHits: rejectedCachedHits(steps).length, gateEnforced: true,
			},
			steps, groups,
			fallback: {
				required: fallbackRequired, target: fallbackTarget, reasons: fallbackReasons, reasonOmitted,
				fullGateExecuted, skippedChecks: rawFallback?.skippedChecks === true,
				usesCachedOrSimulatedProof: rawFallback?.usesCachedOrSimulatedProof === true,
			},
			shadow: {
				present: true, proposalOnly: true, mode: "proposal-only", authoritative: false,
				selectionEnabled: false, reuseEnabled: false,
				outcome: sanitizeToken(shadow.outcome, redactValues, 60, "unknown"),
				stopped, stopReasons, fullGateExecuted: fullGateExecuted === true,
				simulationWithheld: rawStop.simulationWithheld === true,
				withheldSteps: sanitizeList(rawStop.withheldSimulatedHits?.steps, redactValues),
				withheldGroups: sanitizeList(rawStop.withheldSimulatedHits?.groups, redactValues),
				proposedRank: sanitizeList(shadow.priority?.order, redactValues),
				simulatedLabel: SIMULATED_HIT_LABEL,
			},
			drift: { detected: drift.detected === true, stages: driftStages },
			provenance: {
				owner: "tools/shadow-verification.mjs", source: "shadow-verification-report",
				scope: "explicit shadow CLI proposal; full gate authoritative", revision,
				freshness: freshNames.length > 0 ? "fresh" : "unknown",
			},
		}),
		sourceKind: "shadow-verification",
	};
}

function projectCombined(input, options = {}) {
	const redactValues = Array.isArray(options.redactValues) ? options.redactValues : [];
	const gateInput = hasOwn(input, "gate") ? input.gate : hasOwn(input, "normalGate") ? input.normalGate : null;
	const shadowInput = hasOwn(input, "shadow") ? input.shadow : null;
	const gate =
		gateInput === null || gateInput === undefined
			? unavailableView("normal gate output is absent", { redactValues })
			: readVerificationView(gateInput, options);
	const shadowView =
		shadowInput === null || shadowInput === undefined
			? unavailableView("shadow/incremental output is absent; no delta/cache fallback; full gate authoritative", {
					redactValues,
				})
			: readVerificationView(shadowInput, options);
	const available = gate.status === "available" || shadowView.status === "available";
	const base = available ? gate.status === "available" ? gate : shadowView : unavailableView("combined verification output is unavailable", { redactValues });
	return {
		...base,
		sourceKind: "combined",
		owner: "verification-view",
		source: "combined quality-gate + shadow-verification read-only view",
		reason: available ? "combined read-only view; normal gate receipts and shadow proposal output stay distinct" : base.reason,
		status: available ? "available" : "unavailable",
		gate,
		shadowView,
	};
}

/**
 * Read-only projection over a quality-gate result, a shadow-verification
 * report, or a `{ gate, shadow }` envelope. Never mutates input.
 */
export function readVerificationView(input, options = {}) {
	const redactValues = Array.isArray(options.redactValues) ? options.redactValues : [];
	if (input === null || input === undefined) {
		return unavailableView("verification input is absent", { redactValues });
	}
	if (!isRecord(input)) {
		return unavailableView("verification input is malformed", { redactValues });
	}
	if (
		input.authorized === false ||
		input.unauthorized === true ||
		input.state === "unauthorized" ||
		input.state === "absent"
	) {
		return unavailableView("verification input is absent or unauthorized", { redactValues });
	}
	if (input.kind === "shadow-verification-report") {
		return projectShadow(input, options);
	}
	if (isRecord(input.summary) && Array.isArray(input.results)) {
		return projectGate(input, options);
	}
	if (hasOwn(input, "gate") || hasOwn(input, "normalGate") || hasOwn(input, "shadow")) {
		return projectCombined(input, options);
	}
	return unavailableView("verification input is unsupported", { redactValues });
}

function formatBool(value) {
	if (value === true) return "true";
	if (value === false) return "false";
	return "unknown";
}

function formatCount(value) {
	return Number.isFinite(value) ? String(value) : "unknown";
}

function formatList(values, max = MAX_LIST_ITEMS) {
	if (!Array.isArray(values) || values.length === 0) return "none";
	return values.length <= max ? values.join(",") : `${values.slice(0, max).join(",")},+${values.length - max} more`;
}

function categoryCountsLine(label, category, { cached = false } = {}) {
	const totals = isRecord(category?.totals) ? category.totals : nullCountTotals();
	const reused = cached ? " (reused; not fresh)" : "";
	return `${label}:${cached ? ` hits=${formatCount(category?.hits)}` : ""} steps=${formatCount(category?.steps)} tests=${formatCount(totals.tests)}${reused} pass=${formatCount(totals.pass)} fail=${formatCount(totals.fail)} cancelled=${formatCount(totals.cancelled)} skipped=${formatCount(totals.skipped)} todo=${formatCount(totals.todo)} names=${formatList(category?.names)}`;
}

function categoryObservedSubtotalLine(label, category) {
	const totals = isRecord(category?.totals) ? category.totals : nullCountTotals();
	const observed = isRecord(category?.observedSubtotal) ? category.observedSubtotal : nullCountTotals();
	if (!COUNT_FIELDS.some((field) => observed[field] !== totals[field])) return null;
	return `${label} observed_subtotal: tests=${formatCount(observed.tests)} pass=${formatCount(observed.pass)} fail=${formatCount(observed.fail)} cancelled=${formatCount(observed.cancelled)} skipped=${formatCount(observed.skipped)} todo=${formatCount(observed.todo)} suites=${formatCount(observed.suites)}`;
}

function stepTests(step) {
	const unavailable = ["cancelled", "not_run", "timeout", "wrapper_timeout"].includes(step.honestStatus);
	return unavailable || step.countsStatus !== "complete" || !isRecord(step.counts) ? "unknown" : formatCount(step.counts.tests);
}

function stepLines(steps) {
	const lines = ["steps:"];
	if (!Array.isArray(steps) || steps.length === 0) {
		lines.push("step: none");
		return lines;
	}
	for (const step of steps) {
		lines.push(
			`step ${step.name}: ${step.honestStatus}/${step.execution} required=${formatBool(step.required)} status=${step.status} outcome=${step.outcome} counts=${step.countsStatus} tests=${stepTests(step)}${step.requireExecutedTests ? " require_executed_tests=true" : ""}${step.accepted === false ? " accepted=false" : ""}`,
		);
	}
	return lines;
}

function groupLines(groups) {
	if (!isRecord(groups) || groups.status === "unavailable") {
		return ["groups: unavailable (no group evidence)"];
	}
	const expected = isRecord(groups.expected) ? groups.expected : {};
	const actual = isRecord(groups.actual) ? groups.actual : {};
	const lines = [
		`groups: status=${groups.status} complete=${formatBool(groups.complete)} expected_groups=${formatCount(expected.grouped)} expected_isolated=${formatCount(expected.isolated)} actual_groups=${formatCount(actual.groups)} actual_isolated=${formatCount(actual.isolated)} simulated_groups=${formatCount(groups.simulated?.proposedHitGroups)} reconciliation_ok=${formatBool(groups.reconciliation?.ok)}`,
	];
	if (isRecord(actual.categories)) {
		const categoryNames = [];
		for (const key of ["fresh", "cached", "cancelled", "notRun", "unknown"]) {
			const names = formatList(actual.categories[key]);
			categoryNames.push(`${key}=${names}`);
		}
		lines.push(`group-statuses: ${categoryNames.join(" ")}`);
	}
	for (const group of Array.isArray(groups.perGroup) ? groups.perGroup : []) {
		const tests = group.countsStatus === "complete" && isRecord(group.counts) ? formatCount(group.counts.tests) : "unknown";
		lines.push(`group ${group.name}: ${group.category}/${group.honestStatus} counts=${group.countsStatus} tests=${tests}${group.outputTruncated ? " truncated=true" : ""}`);
	}
	return lines;
}

function completenessLine(statuses) {
	return `completeness: unknown=${formatList(statuses.unknownSteps)} partial=${formatList(statuses.partialSteps)} truncated=${formatList(statuses.truncatedSteps)} timeout=${formatList(statuses.timeoutSteps)} wrapper_timeout=${formatList(statuses.wrapperTimeoutSteps)} cancelled=${formatList(statuses.cancelledSteps)} not-run=${formatList(statuses.notRunSteps)} unknown_execution=${formatList(statuses.unknownExecutionSteps)}`;
}

function limitsLine() {
	return `limits: ${LIMITS_SUMMARY}`;
}

function provenanceLine(view) {
	return `provenance: owner=${view.provenance.owner} source=${view.provenance.source} revision=${view.provenance.revision} freshness=${view.provenance.freshness}`;
}

function categoryLines(view) {
	return [
		categoryCountsLine("fresh", view.fresh),
		categoryObservedSubtotalLine("fresh", view.fresh),
		categoryCountsLine("cached", view.cached, { cached: true }),
		categoryObservedSubtotalLine("cached", view.cached),
	].filter(Boolean);
}

function detailLines(view) {
	return [
		completenessLine(view.statuses),
		`require_executed_tests: gate-enforced; rejected cached hits not accepted; verdict unchanged (rejected=${view.requireExecutedTests.rejectedHits}, enforced=${view.requireExecutedTests.enforcedSteps})`,
		...stepLines(view.steps),
		...groupLines(view.groups),
	];
}

function gateLogicalLines(view) {
	const lines = [
		"verification: quality-gate (read-only view)",
		`authority: full gate authoritative; verdict ok=${formatBool(view.verdict.ok)} complete=${formatBool(view.verdict.complete)}`,
		provenanceLine(view),
		...categoryLines(view),
		`simulated: proposedHits=${formatCount(view.simulated.proposedHitSteps)} ${SIMULATED_HIT_LABEL} names=${formatList(view.simulated.names)} (never counted fresh/cached/reused)`,
		...detailLines(view),
		`fallback: required=false target=none fullGateExecuted=true reason=${formatList(view.fallback.reasons)}`,
	];
	if (view.issues.length > 0) lines.push(`issues: ${formatList(view.issues)}`);
	lines.push(limitsLine());
	return lines;
}

function shadowLogicalLines(view) {
	const fallbackTargetText = view.fallback.target === null ? "none" : view.fallback.target;
	const fallbackReasons = view.fallback.reasonOmitted
		? "omitted/unknown"
		: formatList(view.fallback.reasons, 4);
	const invented = view.issues.includes("invented-fallback-engine");
	const authorityLine =
		view.fullGateAuthoritative === true
			? "authority: full gate authoritative; shadow proposal-only authoritative=false"
			: `authority: full gate authority unproven (fullGateExecuted=${formatBool(view.fallback.fullGateExecuted)}); shadow proposal-only authoritative=false`;
	const lines = [
		"verification: shadow-verification (read-only view)",
		authorityLine,
		provenanceLine(view),
		`verdict: ok=${formatBool(view.verdict.ok)} complete=${formatBool(view.verdict.complete)} exit=${formatCount(view.verdict.exitStatus)}`,
		...categoryLines(view),
		`simulated: proposedHits=${formatCount(view.simulated.proposedHitSteps)} groups=${formatCount(view.simulated.proposedHitGroups)} ${SIMULATED_HIT_LABEL} names=${formatList(view.simulated.names)} (never counted fresh/cached/reused)`,
		`shadow: mode=proposal-only authoritative=false selection.enabled=false reuseEnabled=false outcome=${view.shadow.outcome} stopped=${formatBool(view.shadow.stopped)} proposedRank=${formatList(view.shadow.proposedRank)}`,
		...detailLines(view),
		`fallback: required=${formatBool(view.fallback.required)} target=${fallbackTargetText} reasons=${fallbackReasons} fullGateExecuted=${formatBool(view.fallback.fullGateExecuted)} skippedChecks=${formatBool(view.fallback.skippedChecks)} usesCachedOrSimulatedProof=${formatBool(view.fallback.usesCachedOrSimulatedProof)}${invented ? " (only full-uncached-gate exists)" : ""}`,
	];
	for (const reason of view.fallback.reasons) lines.push(`fallback-reason: ${reason}`);
	lines.push(
		`stop: stopped=${formatBool(view.shadow.stopped)} fullGateExecuted=${formatBool(view.shadow.fullGateExecuted)} simulationWithheld=${formatBool(view.shadow.simulationWithheld)} withheldSteps=${formatList(view.shadow.withheldSteps)} withheldGroups=${formatList(view.shadow.withheldGroups)} reasons=${formatList(view.shadow.stopReasons, 4)}`,
	);
	for (const reason of view.shadow.stopReasons) lines.push(`stop-reason: ${reason}`);
	lines.push(
		`drift: detected=${formatBool(view.drift.detected)} stages=${formatList(view.drift.stages)}`,
	);
	if (view.issues.length > 0) lines.push(`issues: ${formatList(view.issues)}`);
	lines.push(limitsLine());
	return lines;
}

function unavailableLogicalLines(view) {
	return [
		"verification: unavailable",
		`reason: ${view.reason}`,
		"freshness: unavailable (not fresh/pass/zero)",
		"authority: full gate is the only authoritative path; no delta/cache fallback exists; --no-cache is not write-free",
		limitsLine(),
	];
}

function wrapLogicalLine(rawLine, width, prefix = "", redactValues = []) {
	const sanitized = redactText(String(rawLine), { redactValues, maxLength: 4000 }) ?? "";
	const safePrefix = prefix.length >= width ? prefix.slice(0, Math.max(0, width - 1)) : prefix;
	const available = Math.max(1, width - safePrefix.length);
	const tokens = sanitized.split(/\s+/).filter(Boolean);
	if (tokens.length === 0) return [safePrefix.trimEnd()];
	const out = [];
	let current = "";
	const pushCurrent = () => {
		if (current) {
			out.push(`${safePrefix}${current}`);
			current = "";
		}
	};
	for (const token of tokens) {
		const piece = token.length <= available ? token : `${token.slice(0, Math.max(0, available - 1))}…`;
		if (!current) {
			current = piece;
		} else if (current.length + 1 + piece.length <= available) {
			current += ` ${piece}`;
		} else {
			pushCurrent();
			current = piece;
		}
	}
	pushCurrent();
	return out.length > 0 ? out : [safePrefix.trimEnd()];
}

/**
 * Render bounded, redacted verification summary lines at a minimum width of
 * 32 columns. Existing gate/shadow JSON and CLI lines are never modified.
 */
export function formatVerificationLines(input, options = {}) {
	const width = Math.max(MIN_VIEW_WIDTH, Math.trunc(Number(options.width) || DEFAULT_VIEW_WIDTH));
	const prefix = typeof options.prefix === "string" ? options.prefix : "";
	const maxLines = Math.max(1, Math.trunc(Number(options.maxLines) || 80));
	const redactValues = Array.isArray(options.redactValues) ? options.redactValues : [];
	const view =
		input && input.kind === VERIFICATION_VIEW_KIND
			? input
			: readVerificationView(input, options);
	let logical;
	if (view.sourceKind === "combined") {
		const gateLines =
			view.gate.status === "available"
				? gateLogicalLines(view.gate).map((line) => `gate ${line}`)
				: [`gate: unavailable`, `gate reason: ${view.gate.reason}`];
		const shadowLines =
			view.shadowView.status === "available"
				? shadowLogicalLines(view.shadowView).map((line) => `shadow ${line}`)
				: [
						"shadow: unavailable",
						`shadow reason: ${view.shadowView.reason}`,
						"shadow fallback: full gate authoritative; no delta/cache fallback exists; --no-cache is not write-free",
					];
		logical = [...gateLines, ...shadowLines];
	} else if (view.status !== "available") {
		logical = unavailableLogicalLines(view);
	} else if (view.sourceKind === "shadow-verification") {
		logical = shadowLogicalLines(view);
	} else {
		logical = gateLogicalLines(view);
	}
	const lines = [];
	for (const line of logical) {
		lines.push(...wrapLogicalLine(line, width, prefix, redactValues));
	}
	if (lines.length > maxLines) {
		const truncated = lines.slice(0, Math.max(0, maxLines - 1));
		truncated.push(`${prefix}… lines truncated`);
		return truncated.map((line) => (line.length <= width ? line : line.slice(0, Math.max(0, width - 1)) + "…"));
	}
	return lines;
}

/** Render the bounded verification summary as one newline-joined string. */
export function renderVerificationSummary(input, options = {}) {
	return formatVerificationLines(input, options).join("\n");
}
