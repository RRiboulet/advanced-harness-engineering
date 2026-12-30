// Wave 6 W6-R2 synthetic report fixtures for verification transparency.
//
// Pure report data mirroring tools/quality-gate.mjs, tools/shadow-counts.mjs,
// and tools/shadow-verification.mjs shapes. No filesystem, store, cache, or
// execution; consumed only by focused tests and read-only views.

import { FULL_FALLBACK_TARGET } from "./shadow-impact.mjs";
import { COUNT_FIELDS, SIMULATED_HIT_LABEL } from "./shadow-counts.mjs";

const READY_COUNTS = { tests: 2, pass: 2, fail: 0, cancelled: 0, skipped: 0, todo: 0, suites: 0 };

function zeroCounts() {
	return { ...READY_COUNTS, tests: 0, pass: 0, steps: 0 };
}

function nullTotals() {
	return Object.fromEntries(COUNT_FIELDS.map((field) => [field, null]));
}

function completeCounts(overrides = {}) {
	return { ...READY_COUNTS, ...overrides };
}

function freshResult(name, overrides = {}) {
	return {
		name, stage: "wave6", required: true, status: "passed", execution: "executed", outcome: "pass",
		exitCode: 0, durationMs: 5, timeoutSeconds: 30, countsStatus: "complete", counts: completeCounts(),
		outputTruncated: false, stdoutTruncated: false, stderrTruncated: false, ...overrides,
	};
}

function cachedResult(name, overrides = {}) {
	return {
		...freshResult(name, { status: "hit", execution: "cached", durationMs: 0 }),
		...overrides,
	};
}

function stepProjection(result) {
	const category =
		{ cached: "cached", executed: "fresh", cancelled: "cancelled", not_run: "notRun" }[result.execution] ?? "unknownExecution";
	const honestStatus =
		{ cancelled: "cancelled", not_run: "not_run", timeout: "timeout", failed: "fail" }[result.status] ??
		(result.outputTruncated ? "incomplete" : result.outcome === "pass" && result.countsStatus === "complete" ? "pass" : "incomplete");
	return {
		name: result.name, category, honestStatus, required: result.required !== false,
		execution: result.execution, status: result.status, outcome: result.outcome,
		countsStatus: result.countsStatus, counts: result.counts ?? null,
		countsObserved: result.countsStatus === "complete" && Boolean(result.counts),
		outputTruncated: Boolean(result.outputTruncated),
		...(result.timeoutKind ? { timeoutKind: result.timeoutKind } : {}),
		...(result.cancelSignal ? { cancelSignal: result.cancelSignal } : {}),
		...(result.reason ? { reason: result.reason } : {}),
	};
}

function category(names, { totals = zeroCounts(), statusCounts = { pass: names.length }, observed = true } = {}) {
	return {
		steps: names.length, names, totals, observedSubtotal: totals ?? nullTotals(), observed,
		statusCounts: {
			pass: 0, incomplete: 0, fail: 0, timeout: 0, wrapper_timeout: 0,
			cancelled: 0, not_run: 0, unknown: 0, ...statusCounts,
		},
		passed: statusCounts.pass ?? 0, rawPassed: statusCounts.pass ?? 0,
	};
}

function buildExact({ results, freshNames, cachedNames = [], cancelledNames = [], notRunNames = [], totals, ...overrides }) {
	const freshTotals = totals?.fresh ?? nullTotals();
	return {
		schemaVersion: 1,
		steps: {
			total: results.length, raw: results.length, fresh: freshNames.length, cached: cachedNames.length,
			cancelled: cancelledNames.length, notRun: notRunNames.length, unknownExecution: 0,
			unknownCounts: overrides.unknownCounts ?? 0,
		},
		fresh: category(freshNames, {
			totals: freshTotals,
			statusCounts: overrides.freshStatusCounts ?? { pass: freshNames.length },
			observed: overrides.freshObserved ?? (freshTotals !== null),
		}),
		cached: category(cachedNames, { totals: totals?.cached ?? zeroCounts() }),
		cancelled: {
			...category(cancelledNames, { totals: totals?.cancelled ?? nullTotals(), statusCounts: { cancelled: cancelledNames.length } }),
			pass: false, signals: cancelledNames.length > 0 ? ["SIGINT"] : [], unobservedSteps: cancelledNames,
		},
		notRun: { steps: notRunNames.length, names: notRunNames, reasons: notRunNames.length > 0 ? ["previous_failure"] : [] },
		unknownExecution: category([], { totals: zeroCounts(), statusCounts: {} }),
		unknown: {
			steps: overrides.unknownNames?.length ?? 0, names: overrides.unknownNames ?? [],
			partialSteps: overrides.partialSteps ?? [], truncatedSteps: overrides.truncatedSteps ?? [],
			notRunSteps: notRunNames.length, allUnobservableSteps: overrides.unknownNames?.length ?? 0,
			totals: nullTotals(), observed: false,
		},
		simulated: {
			proposedHitSteps: 0, names: [], label: SIMULATED_HIT_LABEL, countsAsFresh: false, countsAsCached: false,
		},
		timeouts: { suite: overrides.timeoutSteps ?? [], wrapper: overrides.wrapperTimeoutSteps ?? [] },
		perStep: results.map(stepProjection),
		groups: overrides.groups ?? null,
		stepsComplete: overrides.stepsComplete ?? (overrides.unknownNames?.length ?? 0) === 0,
		groupsComplete: true,
		complete: overrides.complete ?? (overrides.unknownNames?.length ?? 0) === 0,
		allPass: overrides.allPass ?? false,
		reconciliation: { ok: true, mismatches: [] },
	};
}

function makeGate({ results, freshNames, cachedNames = [], cancelledNames = [], notRunNames = [], totals, ok = true, complete, overrides = {} }) {
	const executedResults = results.filter((result) => result.execution === "executed");
	const cachedResults = results.filter((result) => result.execution === "cached");
	const exact = buildExact({
		results, freshNames, cachedNames, cancelledNames, notRunNames, totals, ...overrides.exact,
	});
	return {
		ok, treeHash: "a".repeat(64), shortHash: "aaaaaaaaaaaa", results,
		summary: {
			ok, complete: complete ?? ok,
			outputTruncated: results.some((result) => result.outputTruncated),
			diagnosticsComplete: !results.some((result) => result.outputTruncated),
			wrapperExpired: false,
			steps: {
				total: results.length,
				required: results.filter((result) => result.required !== false).length,
				executed: executedResults.length,
				cached: cachedResults.length,
				notRun: notRunNames.length,
				passed: results.filter((result) => result.outcome === "pass").length,
				failed: results.filter((result) => result.outcome === "fail").length,
				timeout: results.filter((result) => result.status === "timeout").length,
				wrapperTimeout: 0,
				...(cancelledNames.length > 0 ? { cancelled: cancelledNames.length } : {}),
			},
			counts: {
				executed: totals?.fresh ?? zeroCounts(),
				cached: totals?.cached ?? zeroCounts(),
				unknownSteps: overrides.exact?.unknownNames ?? [],
				partialSteps: overrides.exact?.partialSteps ?? [],
				truncatedSteps: overrides.exact?.truncatedSteps ?? [],
				cancelledSteps: cancelledNames,
			},
			...(cancelledNames.length > 0 ? { cancelled: { steps: cancelledNames.length, names: cancelledNames, signals: ["SIGINT"] } } : {}),
			...overrides.summary,
			exact,
		},
		wrapper: { budgetMs: null, elapsedMs: 12, expired: false },
		...overrides.extra,
	};
}

function makeGateFixtures() {
	const fresh = makeGate({
		results: [freshResult("fresh-a"), freshResult("fresh-b")],
		freshNames: ["fresh-a", "fresh-b"],
		totals: { fresh: { ...completeCounts({ tests: 4, pass: 4 }), steps: 2 } },
		overrides: { exact: { freshStatusCounts: { pass: 2 }, stepsComplete: true, complete: true, allPass: true } },
	});
	const cached = makeGate({
		results: [freshResult("fresh-step"), cachedResult("cached-step", { requireExecutedTests: true, executedTests: 2 })],
		freshNames: ["fresh-step"],
		cachedNames: ["cached-step"],
		totals: {
			fresh: { ...completeCounts(), steps: 1 },
			cached: { ...completeCounts(), steps: 1 },
		},
		overrides: { exact: { freshStatusCounts: { pass: 1 }, stepsComplete: true, complete: true, allPass: true } },
	});
	const unknown = makeGate({
		results: [freshResult("unknown-step", { countsStatus: "unknown", counts: null })],
		freshNames: ["unknown-step"],
		totals: { fresh: nullTotals() },
		overrides: {
			exact: {
				freshStatusCounts: { incomplete: 1 }, freshObserved: false, unknownNames: ["unknown-step"],
				unknownCounts: 1, stepsComplete: false, complete: false,
			},
		},
	});
	const partial = makeGate({
		results: [freshResult("partial-step", { countsStatus: "partial", counts: { tests: 3, pass: 1, fail: null, cancelled: null, skipped: null, todo: null } })],
		freshNames: ["partial-step"],
		totals: { fresh: nullTotals() },
		overrides: {
			summary: { complete: false },
			exact: {
				freshStatusCounts: { incomplete: 1 }, freshObserved: false, partialSteps: ["partial-step"],
				stepsComplete: false, complete: false,
			},
		},
	});
	const timeout = makeGate({
		ok: false,
		complete: false,
		results: [freshResult("timeout-step", { status: "timeout", outcome: "timeout", exitCode: 124, timeoutKind: "suite", countsStatus: "unknown", counts: null })],
		freshNames: ["timeout-step"],
		totals: { fresh: nullTotals() },
		overrides: {
			exact: {
				freshStatusCounts: { timeout: 1 }, freshObserved: false, unknownNames: ["timeout-step"],
				timeoutSteps: ["timeout-step"], stepsComplete: false, complete: false,
			},
		},
	});
	const truncated = makeGate({
		results: [freshResult("truncated-step", { outputTruncated: true, stdoutTruncated: true })],
		freshNames: ["truncated-step"],
		totals: { fresh: { ...completeCounts(), steps: 1 } },
		overrides: { exact: { freshStatusCounts: { incomplete: 1 }, truncatedSteps: ["truncated-step"], stepsComplete: true, complete: true } },
	});
	const cancelled = makeGate({
		ok: false,
		complete: false,
		results: [freshResult("cancelled-step", { status: "cancelled", execution: "cancelled", outcome: "cancelled", cancelled: true, cancelSignal: "SIGINT", exitCode: 130, countsStatus: "unknown", counts: null })],
		freshNames: [],
		cancelledNames: ["cancelled-step"],
		totals: { fresh: zeroCounts(), cancelled: nullTotals() },
		overrides: { exact: { freshStatusCounts: {}, stepsComplete: false, complete: false } },
	});
	const notRun = makeGate({
		ok: false,
		complete: false,
		results: [freshResult("not-run-step", { status: "not_run", execution: "not_run", outcome: "not_run", reason: "previous_failure", exitCode: null, countsStatus: "unknown", counts: null })],
		freshNames: [],
		notRunNames: ["not-run-step"],
		totals: { fresh: zeroCounts() },
		overrides: { exact: { freshStatusCounts: {}, stepsComplete: false, complete: false } },
	});
	const cachedCountedFresh = makeGate({
		results: [freshResult("fresh-step"), cachedResult("cached-step")],
		freshNames: ["fresh-step", "cached-step"],
		cachedNames: ["cached-step"],
		totals: {
			fresh: { ...completeCounts({ tests: 4, pass: 4 }), steps: 2 },
			cached: { ...completeCounts(), steps: 1 },
		},
		overrides: { exact: { freshStatusCounts: { pass: 2 }, stepsComplete: true, complete: true, allPass: true } },
	});
	const rejectedCached = makeGate({
		results: [cachedResult("cached-step", { requireExecutedTests: true, countsStatus: "unknown", counts: null })],
		freshNames: [],
		cachedNames: ["cached-step"],
		totals: { fresh: zeroCounts(), cached: nullTotals() },
		overrides: { exact: { freshStatusCounts: {}, stepsComplete: true, complete: true } },
	});
	const staleFailingProof = makeGate({
		ok: false,
		complete: false,
		results: [cachedResult("failing-cached-step", {
			status: "failed", outcome: "fail", requireExecutedTests: true,
			counts: completeCounts({ tests: 2, pass: 1, fail: 1 }), failedCondition: "fail=1 (must be 0)",
		})],
		freshNames: [],
		cachedNames: ["failing-cached-step"],
		totals: { fresh: zeroCounts(), cached: nullTotals() },
		overrides: { exact: { freshStatusCounts: {}, stepsComplete: true, complete: false, allPass: false } },
	});
	const duplicateCounts = makeGate({
		results: [freshResult("dup-step"), freshResult("dup-step")],
		freshNames: ["dup-step", "dup-step"],
		totals: { fresh: { ...completeCounts({ tests: 4, pass: 4 }), steps: 2 } },
		overrides: { exact: { freshStatusCounts: { pass: 2 }, stepsComplete: true, complete: true, allPass: true } },
	});
	return {
		fresh, cached, unknown, partial, timeout, truncated, cancelled, notRun,
		unavailable: { kind: "incremental-verification", authorized: false },
		cachedCountedFresh, rejectedCached, staleFailingProof, duplicateCounts,
	};
}

function shadowCounts({ freshNames = ["fresh-a", "fresh-b"], cachedNames = [], totals, groups = null, ...overrides } = {}) {
	const exact = buildExact({
		results: [freshResult("fresh-a"), freshResult("fresh-b")],
		freshNames,
		cachedNames,
		totals: {
			fresh: totals?.fresh ?? { ...completeCounts({ tests: 4, pass: 4 }), steps: freshNames.length },
			cached: totals?.cached ?? zeroCounts(),
		},
		...overrides,
	});
	return { ...exact, ...(groups ? { groups } : {}), simulatedGroups: null };
}

function makeShadowReport({
	fullResults = [freshResult("fresh-a"), freshResult("fresh-b")],
	fullOk = true,
	fullExitStatus = 0,
	counts,
	shadow = {},
	stop = {},
	fallback = {},
	drift = {},
	extra = {},
} = {}) {
	const baseShadow = {
		mode: "proposal-only", authoritative: false, outcome: "proposal_only", stopped: false,
		priority: {
			basis: ["risk", "relevance", "failureHistory", "name"],
			order: ["fresh-a", "fresh-b"],
			entries: [
				{ name: "fresh-a", proposedRank: 1, rationale: "risk=medium relevance=0 failureHistory=0 tieBreak=name" },
				{ name: "fresh-b", proposedRank: 2, rationale: "risk=medium relevance=0 failureHistory=0 tieBreak=name" },
			],
		},
		selection: { enabled: false, decisions: [], note: "priority is a proposal only; selection/skipping is disabled" },
		cache: {
			reuseEnabled: false,
			simulatedProposedHits: {
				count: 0, label: SIMULATED_HIT_LABEL, entries: [],
				note: "simulated proposals only; never cached, fresh, or reused",
			},
		},
		explanations: [],
		...shadow,
	};
	const baseStop = {
		stopped: false, reasons: [], fullGateExecuted: true, simulationWithheld: false,
		withheldSimulatedHits: { steps: [], groups: [] }, ...stop,
	};
	const fallbackRequired = Boolean(baseStop.stopped || !fullOk || fallback.required === true);
	const baseFallback = {
		required: fallbackRequired, target: fallbackRequired ? FULL_FALLBACK_TARGET : null, reasons: [],
		fullGateExecuted: true, skippedChecks: false, usesCachedOrSimulatedProof: false, ...fallback,
	};
	return {
		schemaVersion: 1, kind: "shadow-verification-report", mode: "local-shadow-experiment",
		verdictSource: "full-uncached-gate", authoritative: false,
		revision: {
			head: "b".repeat(40), treeHashBefore: "c".repeat(64), shortHashBefore: "cccccccccccc",
			treeHashAfter: "c".repeat(64), shortHashAfter: "cccccccccccc",
		},
		full: {
			ok: fullOk, exitStatus: fullExitStatus,
			order: fullResults.map((result) => result.name),
			required: fullResults.map((result) => result.name),
			executed: fullResults.filter((result) => result.execution === "executed").map((result) => result.name),
			notRun: fullResults.filter((result) => result.execution === "not_run").map((result) => result.name),
			results: fullResults,
			summary: {
				ok: fullOk, complete: fullOk, outputTruncated: false, diagnosticsComplete: true, wrapperExpired: false,
				steps: {
					total: fullResults.length, required: fullResults.length, executed: fullResults.length, cached: 0,
					notRun: 0, passed: fullResults.filter((result) => result.outcome === "pass").length,
					failed: 0, timeout: 0, wrapperTimeout: 0,
				},
				counts: {
					executed: { ...completeCounts({ tests: 4, pass: 4 }), steps: fullResults.length },
					cached: zeroCounts(), unknownSteps: [], partialSteps: [], truncatedSteps: [], cancelledSteps: [],
				},
			},
		},
		shadow: baseShadow,
		stop: baseStop,
		fallback: baseFallback,
		counts: counts ?? shadowCounts(),
		execution: {
			order: fullResults.map((result) => result.name),
			required: fullResults.map((result) => result.name),
			executed: fullResults.map((result) => result.name),
		},
		drift: {
			detected: false, stages: [], snapshotBefore: "c".repeat(12), snapshotBeforeExecution: "c".repeat(12),
			snapshotAfter: "c".repeat(12), ...drift,
		},
		limitations: ["shadow planner is proposal-only; the full uncached gate alone decides verdict and exit status"],
		...extra,
	};
}

function simulatedShadowFixture() {
	return makeShadowReport({
		counts: {
			...shadowCounts({
				freshNames: ["fresh-a", "fresh-b"],
				totals: { fresh: { ...completeCounts({ tests: 4, pass: 4 }), steps: 2 } },
			}),
			simulated: {
				proposedHitSteps: 1, names: ["fresh-a"], label: SIMULATED_HIT_LABEL,
				countsAsFresh: false, countsAsCached: false,
			},
		},
		shadow: {
			cache: {
				reuseEnabled: false,
				simulatedProposedHits: {
					count: 1, label: SIMULATED_HIT_LABEL,
					entries: [{
						name: "fresh-a", label: SIMULATED_HIT_LABEL, reason: "fixture simulated proposal",
						reuse: false, authoritative: false, executionImpact: "none",
					}],
					note: "simulated proposals only; never cached, fresh, or reused",
				},
			},
		},
	});
}

export const SHADOW_SIMULATED_FIXTURE = simulatedShadowFixture();

function shadowFixture(name) {
	switch (name) {
		case "shadowStopped":
			return makeShadowReport({
				counts: {
					...shadowCounts(),
					groups: {
						status: "partial", complete: false,
						expected: { grouped: 1, isolated: 0, executions: 1 },
						actual: {
							status: "partial", observed: false, groups: 1, isolated: 0, executions: 1,
							tests: nullTotals(), totals: nullTotals(), observedSubtotal: zeroCounts(),
							matched: { groups: 1, isolated: 0, executions: 1 }, missing: [], unexpected: [], duplicate: [],
							categories: { fresh: [], cached: [], cancelled: [], notRun: [], unknown: ["group-a"] }, perGroup: [],
						},
						simulated: { proposedHitGroups: 0, names: [], label: SIMULATED_HIT_LABEL, countsAsFresh: false, countsAsCached: false },
						reconciliation: { ok: false, mismatches: ["group-counts-incomplete"] },
					},
				},
				stop: {
					stopped: true, reasons: [{ kind: "candidate-drift", stages: ["during_execution"] }],
					fullGateExecuted: true, simulationWithheld: true, withheldSimulatedHits: { steps: [], groups: [] },
				},
				fallback: {
					required: true, target: FULL_FALLBACK_TARGET,
					reasons: [{ source: "impact", kind: "unmodeled-input" }, { source: "stop", kind: "candidate-drift", stages: ["during_execution"] }],
					fullGateExecuted: true, skippedChecks: false, usesCachedOrSimulatedProof: false,
				},
				drift: { detected: true, stages: [{ stage: "during_execution", before: "cccccccccccc", after: "dddddddddddd" }] },
				shadow: { outcome: "stopped_full_fallback", stopped: true },
			});
		case "shadowMissingFallbackReason":
			return makeShadowReport({
				stop: { stopped: true, reasons: [{ kind: "candidate-drift" }], fullGateExecuted: true },
				fallback: { required: true, target: FULL_FALLBACK_TARGET, reasons: [], fullGateExecuted: true },
			});
		case "shadowInventedFallback":
			return makeShadowReport({
				fallback: {
					required: true, target: "delta-cache",
					reasons: [{ source: "impact", kind: "unmodeled-input" }], fullGateExecuted: true,
				},
			});
		case "shadowMissingFullGateProof": {
			const report = makeShadowReport();
			delete report.stop.fullGateExecuted;
			delete report.fallback.fullGateExecuted;
			return report;
		}
		case "shadowPartialFullGateProof": {
			const report = makeShadowReport();
			delete report.stop.fullGateExecuted;
			return report;
		}
		case "shadowConflictingFullGateProof":
			return makeShadowReport({
				stop: { fullGateExecuted: true },
				fallback: { fullGateExecuted: false },
			});
		default:
			return null;
	}
}

function mutatedShadowFixture(name) {
	const report = simulatedShadowFixture();
	switch (name) {
		case "shadowAuthoritative": report.shadow.authoritative = true; break;
		case "shadowSelection": report.shadow.selection.enabled = true; break;
		case "shadowReuse": report.shadow.cache.reuseEnabled = true; break;
		case "shadowSimulatedAsFresh": report.counts.simulated.countsAsFresh = true; break;
		case "shadowSimulatedFreshExtra":
			report.counts.fresh.steps = 3;
			report.counts.fresh.names = ["fresh-a", "fresh-b", "simulated-extra"];
			report.counts.fresh.totals.tests = 6;
			break;
		case "shadowMissingFullGate":
			report.stop.fullGateExecuted = false;
			report.fallback.fullGateExecuted = false;
			break;
		default: return null;
	}
	return report;
}

function seededSecretFixture(options = {}) {
	const secret = options.secret ?? "sk-live-fixture-secret-1234567890";
	const urlSecret = options.urlSecret ?? "https://alice:supersecret@example.invalid/repo.git";
	const rawMarker = options.rawMarker ?? "RAW_UNTRUSTED_OUTPUT_MARKER";
	const fixture = makeGate({
		results: [freshResult(`fresh-${secret}`, { stdout: rawMarker }), freshResult(`fresh-${urlSecret}`)],
		freshNames: [`fresh-${secret}`, `fresh-${urlSecret}`],
		totals: { fresh: { ...completeCounts({ tests: 4, pass: 4 }), steps: 2 } },
		overrides: { exact: { freshStatusCounts: { pass: 2 }, stepsComplete: true, complete: true, allPass: true } },
	});
	fixture.results[0].stderr = rawMarker;
	fixture.summary.stdout = rawMarker;
	return fixture;
}

export function makeFixture(name, options = {}) {
	const gates = makeGateFixtures();
	if (Object.hasOwn(gates, name)) return gates[name];
	if (name === "seededSecret") return seededSecretFixture(options);
	return shadowFixture(name) ?? mutatedShadowFixture(name) ?? (() => { throw new Error(`unknown verification-view fixture: ${name}`); })();
}

export const VERIFICATION_VIEW_FIXTURE_NAMES = [
	"fresh", "cached", "unknown", "partial", "timeout", "truncated", "cancelled", "notRun",
	"unavailable", "shadowStopped", "shadowMissingFallbackReason", "shadowInventedFallback",
	"shadowAuthoritative", "shadowSelection", "shadowReuse", "shadowSimulatedAsFresh",
	"shadowSimulatedFreshExtra", "shadowMissingFullGate", "shadowMissingFullGateProof",
	"shadowPartialFullGateProof", "shadowConflictingFullGateProof", "cachedCountedFresh",
	"rejectedCached", "staleFailingProof", "duplicateCounts", "seededSecret",
];
