#!/usr/bin/env node
// Explicit local shadow verification experiment (Wave 4 W4-R1/R2).
//
// The full uncached quality gate alone decides verdict and exit status. This
// module runs that gate in an explicit write-free mode (no env-key, receipt,
// lock, or quarantine reads/writes in the candidate gitDir), and produces a
// minimal sanitized report with a pure deterministic proposal rank and
// simulated proposed hits that can never skip or replace execution.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
	computeTreeHash,
	loadQualityConfig,
	resolveSteps,
	runQualityGate,
} from "./quality-gate.mjs";
import { FULL_FALLBACK_TARGET, computeShadowImpact } from "./shadow-impact.mjs";
import {
	FAILURE_ASSERTION_CODES,
	FAILURE_ASSERTION_OPERATORS,
	FAILURE_DIAGNOSTIC_PREFIX,
	SHADOW_CAPTURE_KIND,
	SHADOW_CAPTURE_SCHEMA_VERSION,
} from "./shadow-reporter.mjs";
import {
	buildExactGroupCounts,
	collectSensitiveValues,
	computeExactCounts,
	redactText,
	sanitizeCommand,
	sanitizeEvidenceValue,
} from "./shadow-counts.mjs";
import { formatVerificationLines } from "./verification-view.mjs";

export const SHADOW_REPORT_SCHEMA_VERSION = 1;
export const SIMULATED_HIT_LABEL = "simulated-proposed-hit";
export const PRIORITY_BASIS = ["risk", "relevance", "failureHistory", "name"];
const RISK_SCORES = { critical: 4, high: 3, medium: 2, low: 1 };

function compareText(a, b) {
	if (a < b) return -1;
	if (a > b) return 1;
	return 0;
}

function normalizeRisk(value) {
	if (typeof value === "number" && Number.isFinite(value)) {
		return { label: String(value), score: value };
	}
	const key = typeof value === "string" ? value.trim().toLowerCase() : "";
	if (Object.hasOwn(RISK_SCORES, key)) {
		return { label: key, score: RISK_SCORES[key] };
	}
	return { label: "medium", score: RISK_SCORES.medium };
}

function normalizeNonNegative(value) {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

function metadataMap(rankMetadata) {
	const map = new Map();
	if (rankMetadata === undefined || rankMetadata === null) return map;
	if (Array.isArray(rankMetadata)) {
		for (const entry of rankMetadata) {
			if (!entry || typeof entry !== "object" || typeof entry.name !== "string" || !entry.name) {
				throw new Error("rankMetadata entries must be objects with a non-empty name");
			}
			map.set(entry.name, entry);
		}
		return map;
	}
	if (typeof rankMetadata !== "object") {
		throw new Error("rankMetadata must be an object keyed by name or an array of entries");
	}
	for (const [name, entry] of Object.entries(rankMetadata)) {
		if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
			throw new Error(`rankMetadata for "${name}" must be an object`);
		}
		map.set(name, entry);
	}
	return map;
}

// Pure deterministic ranker. Ordering uses only documented risk, relevance, and
// failure-history criteria with a stable name tie-break (then stage if present).
// Required/optional membership is preserved and never used for ordering.
export function buildShadowPlan(candidates, options = {}) {
	if (!Array.isArray(candidates)) {
		throw new Error("buildShadowPlan requires an array of candidate checks/groups");
	}
	const metadata = metadataMap(options.rankMetadata);
	const normalized = candidates.map((candidate) => {
		if (!candidate || typeof candidate !== "object" || typeof candidate.name !== "string" || !candidate.name) {
			throw new Error("shadow planner candidates must be objects with a non-empty name");
		}
		const meta = { ...candidate, ...(metadata.get(candidate.name) ?? {}) };
		const risk = normalizeRisk(meta.risk);
		return {
			name: candidate.name,
			stage: typeof candidate.stage === "string" ? candidate.stage : "",
			kind: typeof candidate.kind === "string" ? candidate.kind : "check",
			required: meta.required !== false,
			risk: risk.label,
			riskScore: risk.score,
			relevance: normalizeNonNegative(meta.relevance),
			failureHistory: normalizeNonNegative(
				meta.failureHistory !== undefined ? meta.failureHistory : meta.recentFailures,
			),
		};
	});

	const ranked = [...normalized].sort(
		(a, b) =>
			b.riskScore - a.riskScore ||
			b.relevance - a.relevance ||
			b.failureHistory - a.failureHistory ||
			compareText(a.name, b.name) ||
			compareText(a.stage, b.stage),
	);
	const entries = ranked.map((candidate, index) => ({
		name: candidate.name,
		...(candidate.stage ? { stage: candidate.stage } : {}),
		kind: candidate.kind,
		required: candidate.required,
		proposedRank: index + 1,
		risk: candidate.risk,
		relevance: candidate.relevance,
		failureHistory: candidate.failureHistory,
		rationale: `risk=${candidate.risk} relevance=${candidate.relevance} failureHistory=${candidate.failureHistory} tieBreak=name`,
	}));

	const knownNames = new Set(normalized.map((candidate) => candidate.name));
	const rawSimulated = options.simulatedHits ?? [];
	if (!Array.isArray(rawSimulated)) {
		throw new Error("simulatedHits must be an array");
	}
	const seenSimulated = new Set();
	const simulatedEntries = [];
	for (const raw of rawSimulated) {
		if (raw && typeof raw === "object") {
			for (const claim of ["cached", "fresh", "authoritative", "skipsExecution", "reuse"]) {
				if (raw[claim] === true) {
					throw new Error(
						`Simulated hit proposal for "${raw.name ?? ""}" cannot claim ${claim}=true`,
					);
				}
			}
		}
		const name = typeof raw === "string" ? raw : raw && typeof raw.name === "string" ? raw.name : "";
		if (!knownNames.has(name)) {
			throw new Error(`Simulated hit proposal refers to unknown candidate "${name}"`);
		}
		if (seenSimulated.has(name)) {
			throw new Error(`Duplicate simulated hit proposal for "${name}"`);
		}
		seenSimulated.add(name);
		const reason =
			raw && typeof raw === "object" && typeof raw.reason === "string" && raw.reason.trim()
				? raw.reason.trim()
				: "simulated proposal only; reuse disabled";
		simulatedEntries.push({
			name,
			label: SIMULATED_HIT_LABEL,
			reason,
			reuse: false,
			authoritative: false,
			executionImpact: "none",
		});
	}

	return {
		mode: "proposal-only",
		authoritative: false,
		canSkip: false,
		priority: {
			basis: [...PRIORITY_BASIS],
			order: entries.map((entry) => entry.name),
			entries,
		},
		selection: {
			enabled: false,
			decisions: [],
			note: "priority is a proposal only; selection/skipping is disabled",
		},
		cache: {
			reuseEnabled: false,
			simulatedProposedHits: {
				count: simulatedEntries.length,
				label: SIMULATED_HIT_LABEL,
				entries: simulatedEntries,
				note: "simulated proposals only; never cached, fresh, or reused",
			},
		},
	};
}

export function readHostLoad({ procPath = "/proc/loadavg", loadavg = () => os.loadavg() } = {}) {
	const unavailable = {
		recorded: false,
		source: null,
		loadavg: null,
		running: null,
		total: null,
	};
	try {
		const raw = fs.readFileSync(procPath, "utf8").trim();
		const parts = raw.split(/\s+/);
		const values = parts.slice(0, 3).map(Number);
		const [runningRaw, totalRaw] = (parts[3] ?? "").split("/");
		const running = Number(runningRaw);
		const total = Number(totalRaw);
		if (values.length === 3 && values.every(Number.isFinite)) {
			return {
				recorded: true,
				source: "/proc/loadavg",
				loadavg: values,
				running: Number.isFinite(running) ? running : null,
				total: Number.isFinite(total) ? total : null,
			};
		}
	} catch {
		// Fall through to os loadavg below.
	}
	try {
		const values = (loadavg() || []).slice(0, 3).map(Number);
		if (values.length === 3 && values.every(Number.isFinite)) {
			return { recorded: true, source: "os.loadavg", loadavg: values, running: null, total: null };
		}
	} catch {
		// Fall through to explicit unknown (never fake zero).
	}
	return unavailable;
}
function readHeadRevision(cwd) {
	const res = spawnSync(
		"git",
		[
			"-c", "core.fsmonitor=false",
			"-c", "core.hooksPath=/dev/null",
			"-c", "diff.external=",
			"--no-optional-locks",
			"rev-parse",
			"--verify",
			"HEAD",
		],
		{ cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
	);
	if (res.status !== 0) return null;
	const head = res.stdout.trim();
	return head || null;
}

function treesDiffer(a, b) {
	return (a?.hash ?? null) !== (b?.hash ?? null);
}

function safeCounts(counts) {
	if (!counts || typeof counts !== "object") return null;
	const safe = {};
	for (const key of ["tests", "pass", "fail", "cancelled", "skipped", "todo", "suites"]) {
		safe[key] = Number.isFinite(counts[key]) ? counts[key] : null;
	}
	if (Number.isFinite(counts.steps)) safe.steps = counts.steps;
	return safe;
}

function sanitizeResult(result) {
	return {
		name: result.name,
		stage: result.stage,
		required: result.required !== false,
		status: result.status,
		execution: result.execution,
		outcome: result.outcome,
		exitCode: result.exitCode,
		countsStatus: result.countsStatus,
		counts: safeCounts(result.counts),
		...(result.requireExecutedTests === true ? { requireExecutedTests: true } : {}),
		outputTruncated: Boolean(result.outputTruncated),
	};
}

function sanitizeSummary(summary) {
	return {
		ok: summary.ok,
		complete: summary.complete,
		outputTruncated: summary.outputTruncated,
		diagnosticsComplete: summary.diagnosticsComplete,
		wrapperExpired: summary.wrapperExpired,
		steps: { ...summary.steps },
		counts: {
			executed: safeCounts(summary.counts.executed) ?? {},
			cached: safeCounts(summary.counts.cached) ?? {},
			unknownSteps: [...summary.counts.unknownSteps],
			partialSteps: [...summary.counts.partialSteps],
			truncatedSteps: [...summary.counts.truncatedSteps],
			...(Array.isArray(summary.counts.cancelledSteps)
				? { cancelledSteps: [...summary.counts.cancelledSteps] }
				: {}),
		},
	};
}

function buildExplanations(names, plan) {
	const rankByName = new Map(plan.priority.entries.map((entry) => [entry.name, entry]));
	const simulatedNames = new Set(plan.cache.simulatedProposedHits.entries.map((entry) => entry.name));
	return names.map((name) => {
		const rank = rankByName.get(name);
		return {
			name,
			proposedRank: rank?.proposedRank ?? null,
			priorityRationale: rank?.rationale ?? "not-ranked",
			selection: "not-selected (selection disabled)",
			cacheDecision: simulatedNames.has(name)
				? "simulated-proposed-hit (no reuse; full gate still executes)"
				: "no-simulated-hit (full gate executes)",
		};
	});
}

const HARD_STOP_KINDS = new Set([
	"impact-planner-threw",
	"impact-planner-invalid",
	"planner-threw",
	"candidate-drift",
	"missed-failure",
	"unverifiable-result",
	"unexplained-skip",
	"unexpected-cached-execution",
	"environment-or-fingerprint-mismatch",
	"launcher-count-capture-unavailable",
	"launcher-count-capture-incomplete",
	"launcher-count-capture-malformed",
	"launcher-count-capture-mismatch",
]);

function unavailableHostLoad() {
	return { recorded: false, source: null, loadavg: null, running: null, total: null };
}

function buildImpactInput(cwd, options) {
	const raw = options.impactInput ?? options.impactOptions;
	if (raw !== undefined && (raw === null || typeof raw !== "object" || Array.isArray(raw))) {
		throw new Error("impactInput must be an object when provided");
	}
	const input = { ...(raw ?? {}) };
	const forwarded = [
		"base",
		"args",
		"testArgs",
		"groups",
		"plan",
		"oldGraph",
		"newGraph",
		"changedFiles",
		"configs",
		"fixtures",
		"generated",
		"unmodeled",
		"negativeDependencies",
		"security",
		"execution",
		"baselineFingerprints",
		"baseline",
		"maxFiles",
		"maxBytes",
		"repoRoot",
	];
	for (const key of forwarded) {
		if (raw && Object.hasOwn(raw, key)) continue;
		if (Object.hasOwn(options, key)) input[key] = options[key];
	}
	input.cwd = raw && typeof raw.cwd === "string" && raw.cwd ? raw.cwd : cwd;
	return input;
}

function isValidImpactResult(impact) {
	return Boolean(
		impact &&
			typeof impact === "object" &&
			impact.mode === "shadow-only" &&
			impact.proposalOnly === true &&
			impact.executeFullUncached === true &&
			impact.reuseAuthorized === false &&
			impact.cacheWrite === false &&
			impact.skipsExecution === false &&
			impact.fallback &&
			typeof impact.fallback === "object" &&
			impact.counts &&
			typeof impact.counts === "object",
	);
}

function emptyShadowPlan(note) {
	return {
		mode: "proposal-only",
		authoritative: false,
		canSkip: false,
		priority: { basis: [...PRIORITY_BASIS], order: [], entries: [] },
		selection: {
			enabled: false,
			decisions: [],
			note: note ?? "shadow planner unavailable; selection/skipping disabled",
		},
		cache: {
			reuseEnabled: false,
			simulatedProposedHits: {
				count: 0,
				label: SIMULATED_HIT_LABEL,
				entries: [],
				note: note ?? "shadow planner unavailable; no simulated proposals accepted",
			},
		},
	};
}

function isPassingResult(result) {
	return Boolean(
		result &&
			result.execution === "executed" &&
			result.outcome === "pass" &&
			result.status === "passed",
	);
}

function normalizeCapturedPlan(raw) {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
	if (
		!Array.isArray(raw.grouped) ||
		!Array.isArray(raw.isolated) ||
		!Number.isInteger(raw.inputCount) ||
		raw.inputCount < 0
	) {
		return null;
	}
	const grouped = [];
	for (const group of raw.grouped) {
		if (
			!group ||
			typeof group !== "object" ||
			Array.isArray(group) ||
			typeof group.name !== "string" ||
			!group.name ||
			group.name.length > 200 ||
			!Array.isArray(group.files) ||
			group.files.length === 0 ||
			group.files.some((file) => typeof file !== "string" || !file || file.length > 1000)
		) {
			return null;
		}
		grouped.push({ name: group.name, files: [...group.files] });
	}
	if (
		raw.isolated.some(
			(file) => typeof file !== "string" || !file || file.length > 1000,
		)
	) {
		return null;
	}
	return { grouped, isolated: [...raw.isolated], inputCount: raw.inputCount };
}

function normalizeCapturedResults(raw) {
	if (!Array.isArray(raw)) return null;
	const out = [];
	for (const result of raw) {
		if (!result || typeof result !== "object" || Array.isArray(result)) return null;
		const kind = result.kind;
		if (kind !== "group" && kind !== "isolated") return null;
		const name = kind === "group" ? result.name : result.file;
		if (typeof name !== "string" || !name || name.length > 1000) return null;
		const status = typeof result.status === "string" ? result.status : "unknown";
		const outcome = typeof result.outcome === "string" ? result.outcome : "unknown";
		const execution = typeof result.execution === "string" ? result.execution : "unknown";
		const countsStatus = typeof result.countsStatus === "string" ? result.countsStatus : "unknown";
		let counts = null;
		if (result.counts && typeof result.counts === "object" && !Array.isArray(result.counts)) {
			counts = {};
			for (const field of ["tests", "pass", "fail", "cancelled", "skipped", "todo", "suites"]) {
				const value = result.counts[field];
				counts[field] =
					typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
			}
		}
		out.push({
			kind,
			...(kind === "group" ? { name } : { file: name }),
			status,
			outcome,
			execution,
			countsStatus,
			counts,
			outputTruncated: result.outputTruncated === true,
			...(result.timeoutKind === "wrapper" || result.timeoutKind === "suite"
				? { timeoutKind: result.timeoutKind }
				: {}),
		});
	}
	return out;
}

function parseLauncherCaptures(captures, expectedSteps) {
	const allowed = new Set(expectedSteps);
	const payloads = [];
	const issues = [];
	for (const capture of Array.isArray(captures) ? captures : []) {
		if (!capture || typeof capture !== "object" || !allowed.has(capture.name)) continue;
		const step = capture.name;
		if (capture.truncated === true) {
			issues.push({ kind: "launcher-capture-truncated", step });
			continue;
		}
		const raw = typeof capture.raw === "string" ? capture.raw : "";
		if (!raw.trim()) continue;
		const lines = raw.split(/\r?\n/).filter((line) => line.trim().length > 0);
		if (lines.length > 1) issues.push({ kind: "launcher-capture-multiple-records", step });
		for (const line of lines) {
			let parsed;
			try {
				parsed = JSON.parse(line);
			} catch {
				issues.push({ kind: "launcher-capture-malformed-json", step });
				continue;
			}
			if (
				!parsed ||
				typeof parsed !== "object" ||
				Array.isArray(parsed) ||
				parsed.schemaVersion !== SHADOW_CAPTURE_SCHEMA_VERSION ||
				parsed.kind !== SHADOW_CAPTURE_KIND ||
				!["complete", "incomplete", "unavailable", "malformed"].includes(parsed.status)
			) {
				issues.push({ kind: "launcher-capture-invalid-shape", step });
				continue;
			}
			const plan = parsed.plan === null ? null : normalizeCapturedPlan(parsed.plan);
			if (parsed.plan !== null && plan === null) {
				issues.push({ kind: "launcher-capture-invalid-plan", step });
				continue;
			}
			const results = parsed.results === null ? null : normalizeCapturedResults(parsed.results);
			if (parsed.results !== null && results === null) {
				issues.push({ kind: "launcher-capture-invalid-results", step });
				continue;
			}
			if (parsed.status === "complete" && (!plan || !Array.isArray(results))) {
				issues.push({ kind: "launcher-capture-incomplete-shape", step });
				continue;
			}
			const payloadIssues = Array.isArray(parsed.issues)
				? parsed.issues
						.filter((issue) => issue && typeof issue === "object" && typeof issue.kind === "string")
						.map((issue) => ({
							kind: issue.kind.slice(0, 80),
							...(Number.isInteger(issue.count) ? { count: issue.count } : {}),
						}))
						.slice(0, 20)
				: [];
			payloads.push({ stepName: step, payload: { status: parsed.status, plan, results, issues: payloadIssues } });
		}
	}
	return { payloads, issues };
}

const SHADOW_FAILURE_DIAGNOSTIC_PREFIX = "[shadow-launcher-diagnostic]";
const REPORTER_FAILURE_LINE_RE =
	/^\[subagent-test-failure\] v=2 order=1 file_ref=([0-9a-f]{16}) test_ref=([0-9a-f]{16}|none) test=([1-9]\d{0,6}):([1-9]\d{0,6}) code=([A-Za-z0-9_]{1,40}) operator=([A-Za-z0-9_=!<>+-]{1,40}) frames=(none|(?:[1-9]\d{0,6}:[1-9]\d{0,6})(?:;[1-9]\d{0,6}:[1-9]\d{0,6}){0,2})$/;

function parseReporterFailureLine(line) {
	const m = REPORTER_FAILURE_LINE_RE.exec(line);
	if (!m) return null;
	const [fileRef, testRef, testLine, testColumn, code, operator, framesRaw] = m.slice(1);
	if ((code === "none") !== (operator === "none")) return null;
	if (code !== "none" && !FAILURE_ASSERTION_CODES.has(code)) return null;
	if (operator !== "none" && !FAILURE_ASSERTION_OPERATORS.has(operator)) return null;
	return {
		fileRef,
		testRef,
		testLine: Number(testLine),
		testColumn: Number(testColumn),
		code,
		operator,
		frames: framesRaw === "none" ? [] : framesRaw.split(";"),
	};
}

function failureDiagnosticLine(reason, hint) {
	const fields = hint
		? ` order=1 file_ref=${hint.fileRef} test_ref=${hint.testRef} test_at=${hint.testLine}:${hint.testColumn} assertion=${hint.code}/${hint.operator} frames=${hint.frames.length > 0 ? hint.frames.join(";") : "none"}`
		: "";
	const line = `${SHADOW_FAILURE_DIAGNOSTIC_PREFIX} complete=false reason=${reason}${fields}\n`;
	return Buffer.byteLength(line, "utf8") <= 800
		? line
		: `${SHADOW_FAILURE_DIAGNOSTIC_PREFIX} complete=false reason=diagnostic-too-large\n`;
}

// Stderr is untrusted candidate-writable transport. These fields are hints for
// offline correlation only: never read source files, never emit raw paths,
// test names, step names, or complete=true.
export function buildShadowLauncherFailureDiagnostic(results, { launcherStepNames = [] } = {}) {
	if (!Array.isArray(results)) return null;
	const allowedSteps = new Set(Array.isArray(launcherStepNames) ? launcherStepNames : []);
	if (allowedSteps.size === 0) return null;
	const result = results.find((entry) =>
		entry && allowedSteps.has(entry.name) &&
		(entry.status === "failed" || entry.status === "fail" || entry.outcome === "fail" ||
			(Number.isInteger(entry.exitCode) && entry.exitCode !== 0))
	);
	if (!result) return null;
	const lines = (typeof result.stderr === "string" ? result.stderr : "")
		.split(/\r?\n/)
		.filter((line) => line.startsWith(FAILURE_DIAGNOSTIC_PREFIX));
	const hint = lines.length === 1 ? parseReporterFailureLine(lines[0]) : null;
	let reason = "untrusted-hint";
	if (result.stderrTruncated === true) reason = "stderr-truncated";
	else if (lines.length === 0) reason = "missing";
	else if (lines.length > 1) reason = "multiple";
	else if (!hint) reason = "malformed";
	else if (hint.testRef === "none") reason = "test-reference-unavailable";
	else if (hint.code === "none" || hint.operator === "none") reason = "assertion-unavailable";
	return failureDiagnosticLine(reason, lines.length === 1 ? hint : null);
}

function reconcileCapturedGroupsWithGate(groupPlan, groupResults, gateStep) {
	const preliminary = buildExactGroupCounts({ plan: groupPlan, results: groupResults });
	if (!preliminary.complete || !preliminary.reconciliation.ok) {
		return {
			ok: false,
			mismatches: [
				...new Set([
					"group-counts-incomplete",
					...(preliminary.reconciliation.mismatches ?? []),
				]),
			],
			preliminary,
		};
	}
	if (!gateStep || gateStep.execution !== "executed") {
		return { ok: false, mismatches: ["gate-step-not-executed"], preliminary };
	}
	if (gateStep.countsStatus !== "complete" || !gateStep.counts) {
		return { ok: false, mismatches: ["gate-suite-counts-unavailable"], preliminary };
	}
	const mismatches = [];
	for (const field of ["tests", "pass", "fail", "cancelled", "skipped", "todo", "suites"]) {
		const gateValue = gateStep.counts[field];
		if (!Number.isFinite(gateValue)) continue;
		if (preliminary.actual.observedSubtotal[field] !== gateValue) {
			mismatches.push(`gate-suite-${field}-mismatch`);
		}
	}
	if (mismatches.length > 0) {
		return { ok: false, mismatches: [...new Set(mismatches)], preliminary };
	}
	return { ok: true, mismatches: [], preliminary };
}

// Explicit local shadow experiment. Runs the real uncached full gate in
// write-free mode over the recorded candidate; the gate alone sets the verdict.
// computeShadowImpact runs by default over the candidate worktree (or explicit
// impactInput) and its real launcher/group plan and simulated counts are
// reported separately. Planner exceptions, unknown/incomplete impact, candidate
// drift, unverifiable results, skipped checks, or a failure on a proposed hit
// stop the simulation and route to the full uncached gate, which always runs
// untouched.
export async function runShadowVerification(options = {}) {
	const {
		cwd = process.cwd(),
		configPath,
		stage,
		check,
		keepGoing = false,
		rankMetadata,
		simulatedHits,
		afterPlan = null,
		wrapperTimeoutMs = null,
		groupEvidence = null,
		closureEvidence = null,
		groupPlan = null,
		groupResults = null,
		groupSimulatedHits = [],
		hostLoadReader = readHostLoad,
		redactValues = [],
		impactPlanner = computeShadowImpact,
		onLauncherFailureDiagnostic = null,
	} = options;
	if (afterPlan !== null && typeof afterPlan !== "function") {
		throw new Error("afterPlan must be a function when provided");
	}
	const startedAt = Date.now();
	if (typeof hostLoadReader !== "function") throw new Error("hostLoadReader must be a function when provided");
	const config = loadQualityConfig(cwd, configPath);
	const steps = resolveSteps(config, { stage, check });
	// Declared check environments are caller-supplied values, not necessarily
	// named like secrets; redact them by value regardless of key name.
	const declaredEnvironmentValues = [];
	for (const step of steps) {
		if (step.environment && typeof step.environment === "object") {
			for (const value of Object.values(step.environment)) {
				if (typeof value === "string" && value.length > 0) declaredEnvironmentValues.push(value);
			}
		}
	}
	const sensitiveValues = collectSensitiveValues(process.env, [
		...declaredEnvironmentValues,
		...redactValues,
	]);
	let hostLoadBefore;
	try {
		hostLoadBefore = hostLoadReader();
	} catch {
		hostLoadBefore = unavailableHostLoad();
	}
	const snapshotInitial = computeTreeHash(cwd);

	const stopReasons = [];
	let impact = null;
	let impactError = null;
	try {
		if (typeof impactPlanner !== "function") {
			throw new Error("impactPlanner must be a function");
		}
		const computed = await impactPlanner(buildImpactInput(cwd, options));
		if (!isValidImpactResult(computed)) {
			impactError = { kind: "impact-planner-invalid", detail: "impact result failed safety shape validation" };
			stopReasons.push(impactError);
		} else {
			impact = computed;
		}
	} catch (error) {
		impactError = {
			kind: "impact-planner-threw",
			detail: redactText(error instanceof Error ? error.message : String(error), {
				redactValues: sensitiveValues,
			}),
		};
		stopReasons.push(impactError);
	}
	if (impact && impact.fallback?.required === true) {
		const reasonKinds = [...new Set(
			(Array.isArray(impact.fallback.reasons) ? impact.fallback.reasons : [])
				.map((reason) => (reason && typeof reason.kind === "string" ? reason.kind : "unknown")),
		)].sort(compareText);
		stopReasons.push({
			kind: "impact-fallback",
			target: FULL_FALLBACK_TARGET,
			reasonKinds,
		});
	}
	if (impact && Array.isArray(impact.groups?.groups)) {
		const mismatchGroups = impact.groups.groups
			.filter(
				(group) =>
					group &&
					group.status === "miss" &&
					Array.isArray(group.reasons) &&
					group.reasons.some((reason) => reason && reason.kind === "fingerprint-changed"),
			)
			.map((group) => group.id);
		if (mismatchGroups.length > 0) {
			stopReasons.push({
				kind: "environment-or-fingerprint-mismatch",
				groups: mismatchGroups,
			});
		}
	}

	let plan = null;
	let plannerError = null;
	try {
		plan = buildShadowPlan(steps, { rankMetadata, simulatedHits });
	} catch (error) {
		plannerError = {
			kind: "planner-threw",
			detail: redactText(error instanceof Error ? error.message : String(error), {
				redactValues: sensitiveValues,
			}),
		};
		stopReasons.push(plannerError);
		plan = emptyShadowPlan("shadow planner threw; full uncached gate remains authoritative");
	}
	for (const entry of plan.cache.simulatedProposedHits.entries) {
		entry.reason = redactText(entry.reason, { redactValues: sensitiveValues }) ?? "simulated proposal only";
	}
	if (afterPlan) {
		try {
			await afterPlan();
		} catch (error) {
			stopReasons.push({
				kind: "planner-threw",
				phase: "afterPlan",
				detail: redactText(error instanceof Error ? error.message : String(error), {
					redactValues: sensitiveValues,
				}),
			});
		}
	}
	const snapshotBeforeExecution = computeTreeHash(cwd);
	const liveLauncherCapture = groupPlan === null && groupResults === null;
	const launcherStepNames = liveLauncherCapture
		? steps
				.filter(
					(step) =>
						typeof step.command === "string" && step.command.includes("run-subagent-tests.mjs"),
				)
				.map((step) => step.name)
		: [];

	// The full uncached gate always runs with the exact same options regardless
	// of planner exceptions/unknown/drift; it alone decides verdict/exit status.
	const gate = await runQualityGate({
		cwd,
		configPath,
		stage,
		check,
		keepGoing,
		noCache: true,
		writeFree: true,
		json: true,
		wrapperTimeoutMs,
		...(liveLauncherCapture ? { captureLauncher: true } : {}),
	});
	const snapshotAfter = computeTreeHash(cwd);
	let hostLoadAfter;
	try {
		hostLoadAfter = hostLoadReader();
	} catch {
		hostLoadAfter = unavailableHostLoad();
	}
	const wallTimeMs = Date.now() - startedAt;

	const driftStages = [];
	if (treesDiffer(snapshotInitial, snapshotBeforeExecution)) {
		driftStages.push({
			stage: "between_snapshot_and_execution",
			before: snapshotInitial?.shortHash ?? null,
			after: snapshotBeforeExecution?.shortHash ?? null,
		});
	}
	if (treesDiffer(snapshotBeforeExecution, snapshotAfter)) {
		driftStages.push({
			stage: "during_execution",
			before: snapshotBeforeExecution?.shortHash ?? null,
			after: snapshotAfter?.shortHash ?? null,
		});
	}
	if (driftStages.length > 0) {
		stopReasons.push({
			kind: "candidate-drift",
			stages: driftStages.map((entry) => entry.stage),
		});
	}

	const results = gate.results.map(sanitizeResult);
	const order = results.map((result) => result.name);
	const executedNames = results.filter((result) => result.execution === "executed").map((result) => result.name);
	const skippedNames = results
		.filter((result) => result.execution === "not_run" || result.status === "not_run")
		.map((result) => result.name);
	if (skippedNames.length > 0) {
		stopReasons.push({ kind: "unexplained-skip", names: skippedNames });
	}
	const cachedNames = results.filter((result) => result.execution === "cached").map((result) => result.name);
	if (cachedNames.length > 0) {
		stopReasons.push({ kind: "unexpected-cached-execution", names: cachedNames });
	}
	const unverifiableNames = results
		.filter(
			(result) =>
				result.countsStatus !== "complete" ||
				result.outputTruncated === true ||
				!["executed", "not_run", "cached"].includes(result.execution),
		)
		.map((result) => result.name);
	if (unverifiableNames.length > 0) {
		stopReasons.push({ kind: "unverifiable-result", names: unverifiableNames });
	}
	const failedStepNames = results
		.filter((result) => !isPassingResult(result))
		.map((result) => result.name);
	if (!gate.ok) {
		stopReasons.push({ kind: "full-gate-failed", steps: failedStepNames });
	}

	let resolvedGroupPlan = groupPlan;
	let resolvedGroupResults = groupResults;
	let liveCaptureMetadata = null;
	if (liveLauncherCapture && launcherStepNames.length > 0) {
		const parsed = parseLauncherCaptures(gate.launcherCaptures, launcherStepNames);
		const expectedLauncherExecuted = launcherStepNames.some((name) => {
			const result = gate.results.find((entry) => entry.name === name);
			return result && result.execution === "executed";
		});
		if (parsed.issues.length > 0 || parsed.payloads.length > 1) {
			const issue = parsed.issues[0] ?? { kind: "launcher-capture-multiple-payloads" };
			const reason = issue.kind;
			stopReasons.push({
				kind: "launcher-count-capture-malformed",
				...(issue.step ? { step: issue.step } : {}),
			});
			liveCaptureMetadata = {
				source: "live-launcher",
				status: "malformed",
				step: issue.step ?? parsed.payloads[0]?.stepName ?? null,
				issues: sanitizeEvidenceValue(parsed.issues, { redactValues: sensitiveValues }),
				reconciliation: { ok: false, mismatches: [reason] },
			};
			resolvedGroupPlan = null;
			resolvedGroupResults = null;
		} else if (parsed.payloads.length === 0) {
			if (expectedLauncherExecuted) {
				stopReasons.push({ kind: "launcher-count-capture-unavailable" });
			}
			liveCaptureMetadata = {
				source: "live-launcher",
				status: "unavailable",
				step: expectedLauncherExecuted ? launcherStepNames[0] : null,
				issues: expectedLauncherExecuted ? [{ kind: "capture-missing" }] : [],
				reconciliation: {
					ok: false,
					mismatches: expectedLauncherExecuted ? ["capture-missing"] : [],
				},
			};
			resolvedGroupPlan = null;
			resolvedGroupResults = null;
		} else {
			const { stepName, payload } = parsed.payloads[0];
			const gateStep = gate.results.find((entry) => entry.name === stepName) ?? null;
			if (payload.status === "complete") {
				const recon = reconcileCapturedGroupsWithGate(payload.plan, payload.results, gateStep);
				if (recon.ok) {
					resolvedGroupPlan = payload.plan;
					resolvedGroupResults = payload.results;
					liveCaptureMetadata = {
						source: "live-launcher",
						status: "complete",
						step: stepName,
						issues: [],
						reconciliation: { ok: true, mismatches: [] },
					};
				} else {
					stopReasons.push({ kind: "launcher-count-capture-mismatch" });
					resolvedGroupPlan = payload.plan;
					resolvedGroupResults = null;
					liveCaptureMetadata = {
						source: "live-launcher",
						status: "mismatch",
						step: stepName,
						issues: [],
						reconciliation: {
							ok: false,
							mismatches: sanitizeEvidenceValue(recon.mismatches, {
								redactValues: sensitiveValues,
							}),
						},
					};
				}
			} else if (payload.status === "incomplete") {
				stopReasons.push({ kind: "launcher-count-capture-incomplete" });
				resolvedGroupPlan = payload.plan;
				resolvedGroupResults = payload.results ?? [];
				liveCaptureMetadata = {
					source: "live-launcher",
					status: "incomplete",
					step: stepName,
					issues: payload.issues,
					reconciliation: { ok: false, mismatches: ["capture-incomplete"] },
				};
			} else {
				const kind =
					payload.status === "unavailable"
						? "launcher-count-capture-unavailable"
						: "launcher-count-capture-malformed";
				stopReasons.push({ kind });
				resolvedGroupPlan = payload.plan;
				resolvedGroupResults = null;
				liveCaptureMetadata = {
					source: "live-launcher",
					status: payload.status,
					step: stepName,
					issues: payload.issues,
					reconciliation: {
						ok: false,
						mismatches: payload.issues.map((issue) => issue.kind).slice(0, 10),
					},
				};
			}
		}
	}

	const impactGroupHits = Array.isArray(impact?.groups?.groups)
		? impact.groups.groups.filter((group) => group && group.status === "simulated-hit")
		: [];
	const simulatedStepNames = plan.cache.simulatedProposedHits.entries.map((entry) => entry.name);
	const missedStepNames = simulatedStepNames.filter((name) => {
		const result = results.find((entry) => entry.name === name);
		return !isPassingResult(result);
	});
	const impactMissed = !gate.ok && impactGroupHits.length > 0;
	if (missedStepNames.length > 0 || impactMissed) {
		stopReasons.push({
			kind: "missed-failure",
			steps: missedStepNames,
			...(impactMissed ? { simulatedGroups: impactGroupHits.length } : {}),
		});
	}

	const hardStop = stopReasons.some((reason) => HARD_STOP_KINDS.has(reason.kind));
	const withheldStepHits = hardStop ? [...plan.cache.simulatedProposedHits.entries] : [];
	const withheldGroupHits = hardStop
		? impactGroupHits.map((group) => ({ id: group.id, reasons: group.reasons }))
		: [];
	const groupProposals = hardStop
		? []
		: impactGroupHits.map((group) => ({
				id: group.id,
				label: SIMULATED_HIT_LABEL,
				reasons: sanitizeEvidenceValue(group.reasons, { redactValues: sensitiveValues }),
				reuse: false,
				authoritative: false,
				skipsExecution: false,
				executionImpact: "none",
			}));
	plan = {
		...plan,
		cache: {
			...plan.cache,
			...(hardStop && withheldStepHits.length > 0
				? {
						simulatedProposedHits: {
							...plan.cache.simulatedProposedHits,
							count: 0,
							entries: [],
							withheldCount: withheldStepHits.length,
							note: "simulated proposals withheld after stop condition; full uncached gate remains authoritative",
						},
					}
				: {}),
			simulatedProposedGroups: {
				count: groupProposals.length,
				label: SIMULATED_HIT_LABEL,
				entries: groupProposals,
				...(hardStop && withheldGroupHits.length > 0 ? { withheldCount: withheldGroupHits.length } : {}),
				note: "group proposals are simulated only; never cached, fresh, reused, or skipped",
			},
		},
	};
	if (hardStop && (withheldStepHits.length > 0 || withheldGroupHits.length > 0)) {
		stopReasons.push({
			kind: "simulated-hits-withheld",
			steps: withheldStepHits.map((entry) => entry.name),
			groups: withheldGroupHits.map((entry) => entry.id),
		});
	}

	// Only accept group simulated-hit names that belong to the explicit plan;
	// arbitrary injected names cannot inflate simulated group counts.
	const groupPlanNames = new Set();
	if (resolvedGroupPlan && typeof resolvedGroupPlan === "object") {
		for (const group of Array.isArray(resolvedGroupPlan.grouped) ? resolvedGroupPlan.grouped : []) {
			if (group && typeof group.name === "string") groupPlanNames.add(group.name);
		}
		for (const file of Array.isArray(resolvedGroupPlan.isolated) ? resolvedGroupPlan.isolated : []) {
			if (typeof file === "string") groupPlanNames.add(file);
		}
	}
	const safeGroupSimulatedHits = [];
	for (const raw of Array.isArray(groupSimulatedHits) ? groupSimulatedHits : []) {
		const name = typeof raw === "string" ? raw : raw && typeof raw === "object" && typeof raw.name === "string" ? raw.name : null;
		if (!name || !groupPlanNames.has(name)) {
			stopReasons.push({ kind: "untrusted-group-simulated-hit" });
			continue;
		}
		safeGroupSimulatedHits.push(name);
	}

	const headRevision = readHeadRevision(cwd);
	const groupCountsBase = buildExactGroupCounts({
		plan: resolvedGroupPlan,
		results: resolvedGroupResults,
		simulatedHits: safeGroupSimulatedHits,
	});
	const groupCounts = liveCaptureMetadata
		? { ...groupCountsBase, capture: sanitizeEvidenceValue(liveCaptureMetadata, { redactValues: sensitiveValues }) }
		: groupCountsBase;
	const exactCounts = computeExactCounts({
		results: gate.results,
		simulatedHits: plan.cache.simulatedProposedHits.entries,
		groups: groupCounts,
		summary: gate.summary,
	});
	const impactCounts = impact?.groups?.counts ?? null;
	const counts = {
		...exactCounts,
		simulatedGroups: impactCounts
			? {
					totalEntries: impactCounts.totalEntries ?? null,
					proposedHits: hardStop ? 0 : impactCounts.simulatedHits ?? null,
					misses: impactCounts.misses ?? null,
					unknown: impactCounts.unknown ?? null,
					cached: 0,
					fresh: 0,
					label: SIMULATED_HIT_LABEL,
					countsAsFresh: false,
					countsAsCached: false,
				}
			: null,
	};
	const commands = steps.map((step) => ({
		name: step.name,
		stage: step.stage,
		command: sanitizeCommand(step.command, { redactValues: sensitiveValues }),
		timeoutSeconds: step.timeoutSeconds,
	}));
	const limitations = [
		"shadow planner is proposal-only; the full uncached gate alone decides verdict and exit status",
		"no selection/skipping or reusable cache is performed in this shadow slice",
		"write-free mode performs no env-key, receipt, lock, or quarantine reads or writes",
		"computeShadowImpact runs by default over the candidate worktree (or supplied impactInput) and reports real launcher/group plan and simulated counts separately",
		"planner exceptions, unknown impact, drift, unverifiable results, skipped checks, or failures on proposed hits stop simulation and route to the full uncached gate without altering it",
		"group and closure evidence are computed from real launcher test:summary capture only in opt-in shadow runs; unobservable/incomplete/malformed capture is unknown, never zero",
		"timings are not compared without comparable recorded host load",
		...(hostLoadBefore.recorded === false || hostLoadAfter.recorded === false
			? ["host load was unavailable and is reported as unknown, not zero"]
			: []),
	];

	const sanitizedStopReasons = sanitizeEvidenceValue(stopReasons, {
		redactValues: sensitiveValues,
	});
	const rawFallbackReasons = [
		...(impact && Array.isArray(impact.fallback?.reasons)
			? impact.fallback.reasons.map((reason) => ({ source: "impact", ...reason }))
			: []),
		...stopReasons.map((reason) => ({ source: "stop", ...reason })),
	];
	const fallbackRequired = Boolean(
		(impact && impact.fallback?.required === true) ||
			impact === null ||
			stopReasons.length > 0 ||
			!gate.ok,
	);
	const fallback = sanitizeEvidenceValue(
		{
			required: fallbackRequired,
			target: fallbackRequired ? FULL_FALLBACK_TARGET : null,
			reasons: rawFallbackReasons,
			fullGateExecuted: true,
			skippedChecks: false,
			usesCachedOrSimulatedProof: false,
		},
		{ redactValues: sensitiveValues },
	);
	const sanitizedImpact = impact
		? sanitizeEvidenceValue(impact, { redactValues: sensitiveValues })
		: null;
	const stopped = stopReasons.length > 0;
	const fullExitStatus = Number.isInteger(gate.cancellation?.exitCode)
		? gate.cancellation.exitCode
		: gate.ok
			? 0
			: 1;
	const cancellation = gate.cancellation
		? { signal: gate.cancellation.signal, exitCode: fullExitStatus }
		: null;
	if (
		!gate.ok &&
		liveLauncherCapture &&
		launcherStepNames.length > 0 &&
		typeof onLauncherFailureDiagnostic === "function"
	) {
		try {
			const failureDiagnostic = buildShadowLauncherFailureDiagnostic(gate.results, {
				launcherStepNames,
			});
			if (failureDiagnostic) onLauncherFailureDiagnostic(failureDiagnostic);
		} catch {
			// Diagnostic output must never affect the gate verdict or exit status.
		}
	}

	return {
		schemaVersion: SHADOW_REPORT_SCHEMA_VERSION,
		kind: "shadow-verification-report",
		mode: "local-shadow-experiment",
		verdictSource: "full-uncached-gate",
		authoritative: false,
		revision: {
			head: headRevision,
			treeHashBefore: snapshotInitial?.hash ?? null,
			shortHashBefore: snapshotInitial?.shortHash ?? null,
			treeHashAfter: snapshotAfter?.hash ?? null,
			shortHashAfter: snapshotAfter?.shortHash ?? null,
		},
		full: {
			ok: gate.ok,
			exitStatus: fullExitStatus,
			...(cancellation ? { cancellation } : {}),
			order,
			required: results.filter((result) => result.required).map((result) => result.name),
			executed: executedNames,
			notRun: results.filter((result) => result.execution === "not_run").map((result) => result.name),
			results,
			summary: sanitizeSummary(gate.summary),
		},
		shadow: {
			mode: plan.mode,
			authoritative: false,
			outcome: stopped ? "stopped_full_fallback" : "proposal_only",
			stopped,
			priority: plan.priority,
			selection: plan.selection,
			cache: plan.cache,
			explanations: buildExplanations(order, plan),
		},
		impact: sanitizedImpact,
		impactError: impactError
			? sanitizeEvidenceValue(impactError, { redactValues: sensitiveValues })
			: null,
		launcherPlan: sanitizedImpact?.launcherPlan ?? null,
		stop: {
			stopped,
			reasons: sanitizedStopReasons,
			fullGateExecuted: true,
			simulationWithheld: withheldStepHits.length > 0 || withheldGroupHits.length > 0,
			withheldSimulatedHits: {
				steps: withheldStepHits.map((entry) => entry.name),
				groups: withheldGroupHits.map((entry) => entry.id),
			},
		},
		fallback,
		counts,
		execution: {
			order,
			required: results.filter((result) => result.required).map((result) => result.name),
			executed: executedNames,
		},
		drift: {
			detected: driftStages.length > 0,
			stages: driftStages,
			snapshotBefore: snapshotInitial?.shortHash ?? null,
			snapshotBeforeExecution: snapshotBeforeExecution?.shortHash ?? null,
			snapshotAfter: snapshotAfter?.shortHash ?? null,
		},
		commands,
		groups: groupCounts,
		evidence: {
			revision: {
				head: headRevision,
				treeHashBefore: snapshotInitial?.hash ?? null,
				treeHashAfter: snapshotAfter?.hash ?? null,
			},
			commands,
			results,
			hostLoad: { before: hostLoadBefore, after: hostLoadAfter },
			limitations,
		},
		timing: {
			wallTimeMs,
			hostLoadBefore,
			hostLoadAfter,
			comparisonPerformed: false,
			comparisonNote: "wall times are not compared unless host load is recorded and comparable",
		},
		// Extension seams for later Wave 4 group/closure proposals; sanitized
		// structural evidence only (raw output/free text is never forwarded).
		extensions: {
			groups: sanitizeEvidenceValue(groupEvidence, { redactValues: sensitiveValues }),
			closure: sanitizeEvidenceValue(closureEvidence, { redactValues: sensitiveValues }),
		},
		limitations,
	};
}

function usage() {
	return `usage: node tools/shadow-verification.mjs [options]

Explicit local shadow experiment. Runs the uncached full quality gate in a
write-free boundary (no env-key/receipt/lock/quarantine reads or writes) and
prints a proposal-only shadow report; the full gate alone sets the exit status.

  --stage <name>     run all checks in a quality.yaml stage
  --check <name>     run specific check name(s), comma-separated or repeated
  --cwd <dir>        repository directory (default: current directory)
  --config <path>    path to quality.yaml
  --keep-going       continue running remaining checks after a failure
  --wrapper-timeout <seconds>  overall gate deadline (wrapper timeout)
  --verification-view  print the concise read-only fresh/cached verification view
  --json             emit machine-readable JSON report
  -h, --help         show this help
`;
}

function parseCliArgs(argv) {
	const args = {
		checks: [],
		cwd: process.cwd(),
		keepGoing: false,
		wrapperTimeoutMs: null,
		verificationView: false,
		json: false,
		help: false,
	};
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		const next = () => {
			const val = argv[++i];
			if (val === undefined) throw new Error(`${arg} requires a value`);
			return val;
		};
		switch (arg) {
			case "--stage": args.stage = next(); break;
			case "--check": args.checks.push(next()); break;
			case "--cwd": args.cwd = path.resolve(next()); break;
			case "--config": args.configPath = next(); break;
			case "--keep-going": args.keepGoing = true; break;
			case "--wrapper-timeout": {
				const raw = next();
				const seconds = Number(raw);
				if (!Number.isFinite(seconds) || seconds <= 0) {
					throw new Error("--wrapper-timeout requires a positive number of seconds");
				}
				args.wrapperTimeoutMs = seconds * 1000;
				break;
			}
			case "--verification-view": args.verificationView = true; break;
			case "--json": args.json = true; break;
			case "-h":
			case "--help": args.help = true; break;
			default:
				throw new Error(`Unknown argument: ${arg}`);
		}
	}
	return args;
}

async function main() {
	const args = parseCliArgs(process.argv.slice(2));
	if (args.help) {
		process.stdout.write(usage());
		return;
	}
	const report = await runShadowVerification({
		cwd: args.cwd,
		configPath: args.configPath,
		stage: args.stage,
		check: args.checks,
		keepGoing: args.keepGoing,
		wrapperTimeoutMs: args.wrapperTimeoutMs,
		onLauncherFailureDiagnostic: (line) => process.stderr.write(line),
	});
	if (args.json) {
		console.log(JSON.stringify(report, null, 2));
	} else {
		console.log(
			`[full] ok=${report.full.ok} exit=${report.full.exitStatus} order=${report.full.order.join(",") || "none"}`,
		);
		console.log(
			`[shadow] proposal_only authoritative=false rank=${report.shadow.priority.order.join(",") || "none"} selection=enabled:${report.shadow.selection.enabled} reuse=${report.shadow.cache.reuseEnabled}`,
		);
		console.log(
			`[counts] fresh_steps=${report.counts.fresh.steps} cached_steps=${report.counts.cached.steps} simulated_hits=${report.counts.simulated.proposedHitSteps} unknown_steps=${report.counts.unknown.steps} cancelled_steps=${report.counts.cancelled.steps}`,
		);
		console.log(
			`[drift] detected=${report.drift.detected} wall_ms=${report.timing.wallTimeMs} host_load=${report.timing.hostLoadBefore.loadavg?.join(",") ?? "unknown"}`,
		);
		if (args.verificationView) {
			for (const line of formatVerificationLines(report, { prefix: "[view] " })) {
				console.log(line);
			}
		}
	}
	if (report.full.exitStatus !== 0) process.exitCode = report.full.exitStatus;
}

const isMain = (() => {
	if (!process.argv[1]) return false;
	try {
		return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
	} catch {
		return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
	}
})();

if (isMain) {
	main().catch((err) => {
		console.error(err instanceof Error ? err.message : String(err));
		process.exitCode = 1;
	});
}
