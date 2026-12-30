// Wave 6 W6-R2 (wave6-03): read-only fresh/cached verification transparency.
//
// Synthetic report fixtures plus a tiny isolated temp-repo integration run pin
// that the view separates fresh executed counts from cached reused counts and
// simulated proposals, keeps unknown/partial/timeout/truncated/cancelled/
// not-run/unavailable explicit, discloses full-uncached fallback reasons, and
// never changes JSON, verdicts, authority, side effects, flags, or receipts.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

import { runQualityGate } from "./quality-gate.mjs";
import { runShadowVerification } from "./shadow-verification.mjs";
import {
	VERIFICATION_VIEW_KIND,
	formatVerificationLines,
	readVerificationView,
	renderVerificationSummary,
} from "./verification-view.mjs";
import {
	SHADOW_SIMULATED_FIXTURE,
	makeFixture,
} from "./verification-view.fixtures.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const QUALITY_GATE_CLI = path.join(HERE, "quality-gate.mjs");
const SHADOW_CLI = path.join(HERE, "shadow-verification.mjs");
const SCRATCH = [];

after(() => {
	for (const dir of SCRATCH) fs.rmSync(dir, { recursive: true, force: true });
});

function scratchDir(prefix) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), `verification-view-${prefix}-`));
	SCRATCH.push(dir);
	return dir;
}

function isolatedEnv() {
	const env = {};
	for (const [key, value] of Object.entries(process.env)) {
		if (!key.startsWith("GIT_")) env[key] = value;
	}
	return {
		...env,
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_CONFIG_SYSTEM: "/dev/null",
		GIT_TERMINAL_PROMPT: "0",
		GIT_AUTHOR_NAME: "verification view test",
		GIT_AUTHOR_EMAIL: "verification-view@example.invalid",
		GIT_COMMITTER_NAME: "verification view test",
		GIT_COMMITTER_EMAIL: "verification-view@example.invalid",
	};
}

const ENV = isolatedEnv();

function git(cwd, ...args) {
	const res = spawnSync("git", args, { cwd, encoding: "utf8", env: ENV });
	assert.equal(res.status, 0, `git ${args.join(" ")} failed: ${res.stderr}`);
	return res.stdout.trim();
}

function createTinyRepo(prefix, { betaNoCounts = false } = {}) {
	const repo = scratchDir(prefix);
	git(repo, "init", "-q");
	fs.mkdirSync(path.join(repo, ".agent"), { recursive: true });
	fs.writeFileSync(path.join(repo, "README.md"), "# verification view fixture\n");
	fs.writeFileSync(
		path.join(repo, ".agent", "quality.yaml"),
		[
			'schema: "reusable-coding-quality"',
			"version: 1",
			"commands:",
			"  wave6:",
			"    - name: alpha",
			"      command: node alpha.mjs",
			"      require_executed_tests: true",
			"    - name: beta",
			"      command: node beta.mjs",
			"",
		].join("\n"),
	);
	const counts = [
		'console.log("# tests 2");',
		'console.log("# pass 2");',
		'console.log("# fail 0");',
		'console.log("# cancelled 0");',
		'console.log("# skipped 0");',
		'console.log("# todo 0");',
		'console.log("# suites 0");',
		"",
	].join("\n");
	fs.writeFileSync(path.join(repo, "alpha.mjs"), counts);
	fs.writeFileSync(path.join(repo, "beta.mjs"), betaNoCounts ? "" : counts);
	git(repo, "add", ".");
	git(repo, "commit", "-q", "-m", "verification view tiny fixture");
	return repo;
}

function createLintRepo(prefix, { alphaZeroCounts = false } = {}) {
	const repo = scratchDir(prefix);
	git(repo, "init", "-q");
	fs.mkdirSync(path.join(repo, ".agent"), { recursive: true });
	fs.writeFileSync(path.join(repo, "README.md"), "# verification view lint fixture\n");
	fs.writeFileSync(
		path.join(repo, ".agent", "quality.yaml"),
		[
			'schema: "reusable-coding-quality"',
			"version: 1",
			"commands:",
			"  wave6:",
			"    - name: lint-a",
			"      command: node lint-a.mjs",
			"    - name: lint-b",
			"      command: node lint-b.mjs",
			"",
		].join("\n"),
	);
	const zeroCounts = [
		'console.log("# tests 0");',
		'console.log("# pass 0");',
		'console.log("# fail 0");',
		'console.log("# cancelled 0");',
		'console.log("# skipped 0");',
		'console.log("# todo 0");',
		'console.log("# suites 0");',
		"",
	].join("\n");
	fs.writeFileSync(path.join(repo, "lint-a.mjs"), alphaZeroCounts ? zeroCounts : 'console.log("lint ok");\n');
	fs.writeFileSync(path.join(repo, "lint-b.mjs"), 'console.log("lint ok");\n');
	git(repo, "add", ".");
	git(repo, "commit", "-q", "-m", "verification view lint fixture");
	return repo;
}

test("W6-R2 fixture coverage spans fresh/cached/unknown/partial/timeout/truncated/cancelled/not-run/unavailable", () => {
	assert.deepEqual(
		["fresh", "cached", "unknown", "partial", "timeout", "truncated", "cancelled", "notRun", "unavailable"].map(
			(name) => makeFixture(name) !== null,
		),
		[true, true, true, true, true, true, true, true, true],
	);
});

test("fresh and cached gate views separate executed counts from reused receipts and hits", () => {
	const fresh = readVerificationView(makeFixture("fresh"));
	assert.equal(fresh.kind, VERIFICATION_VIEW_KIND);
	assert.equal(fresh.status, "available");
	assert.equal(fresh.sourceKind, "quality-gate");
	assert.equal(fresh.authoritative, true);
	assert.equal(fresh.fullGateAuthoritative, true);
	assert.equal(fresh.verdict.ok, true);
	assert.equal(fresh.verdict.complete, true);
	assert.equal(fresh.fresh.steps, 2);
	assert.equal(fresh.fresh.totals.tests, 4);
	assert.equal(fresh.cached.steps, 0);
	assert.equal(fresh.cached.hits, 0);
	assert.equal(fresh.simulated.label, "simulated-proposed-hit");
	assert.equal(fresh.simulated.countedInFresh, false);
	assert.equal(fresh.limits.noCacheWriteFree, false);
	assert.equal(fresh.limits.deltaReuseEngine, false);
	assert.equal(fresh.limits.supplementalInFinalGate, false);
	const freshText = renderVerificationSummary(makeFixture("fresh"));
	assert.match(freshText, /fresh:.*tests=4/);
	assert.match(freshText, /cached:.*hits=0/);
	assert.match(freshText, /full gate authoritative/);
	assert.match(freshText, /--no-cache is not write-free/);

	const cached = readVerificationView(makeFixture("cached"));
	assert.equal(cached.fresh.steps, 1);
	assert.equal(cached.fresh.totals.tests, 2);
	assert.equal(cached.cached.steps, 1);
	assert.equal(cached.cached.hits, 1);
	assert.equal(cached.cached.totals.tests, 2);
	assert.ok(cached.cached.names.includes("cached-step"));
	assert.equal(cached.fresh.names.includes("cached-step"), false);
	assert.equal(cached.steps.find((step) => step.name === "cached-step").accepted, true);
	const cachedText = renderVerificationSummary(makeFixture("cached"));
	assert.match(cachedText, /cached:.*hits=1.*tests=2.*reused; not fresh/);
	assert.match(cachedText, /step cached-step: cached/);
});

for (const [name, expectation] of [
	["unknown", { field: "unknownSteps", label: "unknown", step: "unknown-step" }],
	["partial", { field: "partialSteps", label: "partial", step: "partial-step" }],
	["timeout", { field: "timeoutSteps", label: "timeout", step: "timeout-step" }],
	["truncated", { field: "truncatedSteps", label: "truncated", step: "truncated-step" }],
	["cancelled", { field: "cancelledSteps", label: "cancelled", step: "cancelled-step" }],
	["notRun", { field: "notRunSteps", label: "not-run", step: "not-run-step" }],
]) {
	test(`W6-R2 ${name} is explicit and never fresh/pass/zero`, () => {
		const view = readVerificationView(makeFixture(name));
		assert.equal(view.status, "available");
		assert.ok(view.statuses[expectation.field].includes(expectation.step));
		const step = view.steps.find((entry) => entry.name === expectation.step);
		assert.ok(step);
		assert.notEqual(step.honestStatus, "pass");
		if (["unknown", "partial", "cancelled", "notRun"].includes(name)) {
			assert.equal(view.fresh.totals?.tests ?? null, null);
		}
		const text = renderVerificationSummary(makeFixture(name));
		assert.match(text, new RegExp(`${expectation.label}[^\\n]*${expectation.step}`));
		assert.doesNotMatch(text, /fresh:.*tests=0/);
	});
}

test("unknown/partial/truncated/cancelled/not-run counts are shown as unknown, never zero-filled pass", () => {
	for (const name of ["unknown", "partial", "cancelled", "notRun"]) {
		const text = renderVerificationSummary(makeFixture(name));
		assert.match(text, /tests=unknown/, `${name} must not zero-fill tests`);
	}
	const truncated = renderVerificationSummary(makeFixture("truncated"));
	assert.match(truncated, /truncated=truncated-step/);
	assert.match(truncated, /incomplete\/truncated/);
});

test("unavailable, absent, and unauthorized views are never optimization, delta, cache, or verdict", () => {
	for (const input of [
		null,
		undefined,
		{ state: "unauthorized" },
		{ kind: "incremental-verification", authorized: false },
	]) {
		const view = readVerificationView(input);
		assert.equal(view.status, "unavailable");
		assert.equal(view.verdict.ok, null);
		assert.equal(view.fresh.steps, null);
		assert.equal(view.cached.steps, null);
		const text = renderVerificationSummary(input);
		assert.match(text, /verification: unavailable/);
		assert.match(text, /not fresh\/pass\/zero/);
		assert.match(text, /full gate is the only authoritative path/);
		assert.equal(/delta hit|cache hit|optimized|reused cache/i.test(text), false);
	}
});

test("shadow proposal output is proposal-only, simulated hits are labelled and never counted cached/fresh", () => {
	const view = readVerificationView(SHADOW_SIMULATED_FIXTURE);
	assert.equal(view.status, "available");
	assert.equal(view.sourceKind, "shadow-verification");
	assert.equal(view.authoritative, false);
	assert.equal(view.fullGateAuthoritative, true);
	assert.equal(view.verdict.ok, true);
	assert.equal(view.shadow.proposalOnly, true);
	assert.equal(view.shadow.authoritative, false);
	assert.equal(view.shadow.selectionEnabled, false);
	assert.equal(view.shadow.reuseEnabled, false);
	assert.equal(view.simulated.label, "simulated-proposed-hit");
	assert.equal(view.simulated.proposedHitSteps, 1);
	assert.equal(view.simulated.countedInFresh, false);
	assert.equal(view.simulated.countedInCached, false);
	assert.equal(view.fresh.steps, 2, "simulated proposed hit is not an extra fresh step");
	assert.equal(view.cached.steps, 0);
	const text = renderVerificationSummary(SHADOW_SIMULATED_FIXTURE);
	assert.match(text, /shadow:.*proposal-only/);
	assert.match(text, /authoritative=false/);
	assert.match(text, /selection\.enabled=false/);
	assert.match(text, /reuseEnabled=false/);
	assert.match(text, /simulated-proposed-hit/);
	assert.match(text, /never counted fresh\/cached\/reused/);
});

test("shadow stop and fallback reasons are disclosed while the full gate stays authoritative", () => {
	const view = readVerificationView(makeFixture("shadowStopped"));
	assert.equal(view.status, "available");
	assert.equal(view.fullGateAuthoritative, true);
	assert.equal(view.shadow.stopped, true);
	assert.equal(view.shadow.authoritative, false);
	assert.equal(view.fallback.required, true);
	assert.equal(view.fallback.fullGateExecuted, true);
	assert.ok(view.fallback.reasons.some((reason) => reason.includes("unmodeled-input")));
	assert.ok(view.fallback.reasons.some((reason) => reason.includes("candidate-drift")));
	assert.equal(view.drift.detected, true);
	const text = renderVerificationSummary(makeFixture("shadowStopped"));
	assert.match(text, /fallback:.*required=true/);
	assert.match(text, /unmodeled-input/);
	assert.match(text, /candidate-drift/);
	assert.match(text, /stop:.*stopped=true/);
	assert.match(text, /full gate authoritative/);
});

test("W6-R2 authority requires affirmative consistent full-gate execution proof", () => {
	for (const [caseName, expectedIssues] of [
		["shadowMissingFullGateProof", ["full-gate-execution-missing"]],
		["shadowPartialFullGateProof", ["full-gate-execution-missing"]],
		["shadowConflictingFullGateProof", ["full-gate-execution-conflict", "full-gate-not-executed"]],
	]) {
		const view = readVerificationView(makeFixture(caseName));
		assert.equal(view.status, "unavailable", caseName);
		assert.equal(view.authoritative, false, caseName);
		assert.equal(view.fullGateAuthoritative, false, caseName);
		assert.equal(view.fallback.fullGateExecuted, null, caseName);
		for (const issue of expectedIssues) {
			assert.ok(view.issues.includes(issue), `${caseName} missing ${issue}: ${view.issues.join(",")}`);
		}
		const text = renderVerificationSummary(makeFixture(caseName));
		assert.match(text, /verification: unavailable/);
		assert.doesNotMatch(text, /authority: full gate authoritative/);
	}

	const shadow = readVerificationView(SHADOW_SIMULATED_FIXTURE);
	assert.equal(shadow.status, "available");
	assert.equal(shadow.fullGateAuthoritative, true);
	assert.equal(shadow.fallback.fullGateExecuted, true);
	assert.equal(shadow.shadow.fullGateExecuted, true);
	assert.match(renderVerificationSummary(SHADOW_SIMULATED_FIXTURE), /authority: full gate authoritative/);

	const gate = readVerificationView(makeFixture("fresh"));
	assert.equal(gate.status, "available");
	assert.equal(gate.sourceKind, "quality-gate");
	assert.equal(gate.fullGateAuthoritative, true);
	assert.equal(gate.fallback.fullGateExecuted, true);
	assert.match(renderVerificationSummary(makeFixture("fresh")), /authority: full gate authoritative/);
});

test("omitted fallback reason and invented fallback target are rejected/explicit", () => {
	const omitted = readVerificationView(makeFixture("shadowMissingFallbackReason"));
	assert.equal(omitted.fallback.reasonOmitted, true);
	assert.ok(omitted.issues.includes("fallback-reason-omitted"));
	const omittedText = renderVerificationSummary(makeFixture("shadowMissingFallbackReason"));
	assert.match(omittedText, /fallback:.*omitted\/unknown/);
	assert.doesNotMatch(omittedText, /fallback:.*required=true.*reasons=\s*$/m);

	const invented = readVerificationView(makeFixture("shadowInventedFallback"));
	assert.ok(invented.issues.includes("invented-fallback-engine"));
	const inventedText = renderVerificationSummary(makeFixture("shadowInventedFallback"));
	assert.match(inventedText, /only full-uncached-gate exists/);
});

for (const [caseName, violation] of [
	["shadowAuthoritative", "shadow-authoritative-claimed"],
	["shadowSelection", "shadow-selection-enabled"],
	["shadowReuse", "shadow-reuse-enabled"],
	["shadowSimulatedAsFresh", "simulated-counted-as-fresh"],
	["shadowSimulatedFreshExtra", "simulated-counted-as-fresh"],
	["shadowMissingFullGate", "full-gate-not-executed"],
]) {
	test(`W6-R2 negative ${caseName} rejects proposal-only violation ${violation}`, () => {
		const view = readVerificationView(makeFixture(caseName));
		assert.equal(view.status, "unavailable");
		assert.ok(view.issues.includes(violation), view.issues.join(","));
		assert.equal(view.authoritative, false);
		const text = renderVerificationSummary(makeFixture(caseName));
		assert.match(text, /verification: unavailable/);
		assert.match(text, new RegExp(violation));
	});
}

test("W6-R2 negative cached-as-fresh, rejected cached hit, stale/failing proof, and duplicate counts are rejected", () => {
	const cachedAsFresh = readVerificationView(makeFixture("cachedCountedFresh"));
	assert.ok(cachedAsFresh.issues.includes("cached-counted-as-fresh"));
	assert.equal(cachedAsFresh.fresh.names.includes("cached-step"), false);
	assert.equal(cachedAsFresh.fresh.totals?.tests ?? null, null);

	const rejected = readVerificationView(makeFixture("rejectedCached"));
	assert.equal(rejected.status, "available");
	assert.ok(rejected.issues.includes("cached-receipt-rejected"));
	assert.equal(rejected.cached.steps, 0);
	assert.equal(rejected.cached.hits, 0);
	assert.equal(rejected.fresh.steps, 0);
	assert.equal(rejected.steps[0].accepted, false);
	assert.equal(rejected.verdict.ok, true, "presentation must never alter the gate verdict");
	const rejectedText = renderVerificationSummary(makeFixture("rejectedCached"));
	assert.match(rejectedText, /require_executed_tests: gate-enforced/);
	assert.match(rejectedText, /rejected=1/);

	const failing = readVerificationView(makeFixture("staleFailingProof"));
	assert.equal(failing.verdict.ok, false);
	assert.equal(failing.fresh.totals?.tests ?? null, null);
	assert.match(renderVerificationSummary(makeFixture("staleFailingProof")), /ok=false/);

	const duplicate = readVerificationView(makeFixture("duplicateCounts"));
	assert.ok(duplicate.issues.includes("duplicate-step-name"));
	assert.equal(duplicate.fresh.steps, 1, "duplicate suite step must not be counted twice");
	assert.equal(duplicate.fresh.totals?.tests ?? null, null, "duplicate counts are not trusted");
});

test("combined gate + shadow view keeps normal receipts and explicit proposal output distinct", () => {
	const combined = readVerificationView({
		gate: makeFixture("cached"),
		shadow: SHADOW_SIMULATED_FIXTURE,
	});
	assert.equal(combined.status, "available");
	assert.equal(combined.sourceKind, "combined");
	assert.equal(combined.gate.sourceKind, "quality-gate");
	assert.equal(combined.shadowView.sourceKind, "shadow-verification");
	const text = renderVerificationSummary({
		gate: makeFixture("cached"),
		shadow: SHADOW_SIMULATED_FIXTURE,
	});
	assert.match(text, /gate verification: quality-gate/);
	assert.match(text, /shadow verification: shadow-verification/);
	assert.match(text, /cached:.*hits=1/);
	assert.match(text, /simulated-proposed-hit/);

	const absentShadow = readVerificationView({ gate: makeFixture("fresh"), shadow: null });
	assert.equal(absentShadow.status, "available");
	assert.equal(absentShadow.shadowView.status, "unavailable");
	const absentText = renderVerificationSummary({ gate: makeFixture("fresh"), shadow: null });
	assert.match(absentText, /shadow: unavailable/);
	assert.match(absentText, /full gate authoritative/);
	assert.equal(/cache hit|delta hit/i.test(absentText), false);
});

test("view sanitizes and bounds secrets, raw output, and labels at 32 columns", async () => {
	const secret = "sk-live-verification-secret-1234567890";
	const urlSecret = "https://alice:supersecret@example.invalid/repo.git";
	const rawMarker = "RAW_UNTRUSTED_OUTPUT_MARKER";
	const fixture = makeFixture("seededSecret", { secret, urlSecret, rawMarker });
	const view = readVerificationView(fixture, { redactValues: [secret] });
	const serialized = JSON.stringify(view);
	const text = renderVerificationSummary(fixture, { redactValues: [secret] });
	for (const leaked of [secret, "supersecret", rawMarker]) {
		assert.equal(serialized.includes(leaked), false, `view state leaked ${leaked}`);
		assert.equal(text.includes(leaked), false, `view text leaked ${leaked}`);
	}
	assert.match(text, /\[REDACTED\]/);

	for (const caseName of ["fresh", "cached", "shadowStopped"]) {
		const lines = formatVerificationLines(makeFixture(caseName), {
			width: 32,
			prefix: "[view] ",
			redactValues: [secret],
		});
		assert.ok(lines.length > 0);
		for (const line of lines) {
			assert.ok(line.length <= 32, `line exceeds 32 columns: ${line}`);
		}
		const joined = lines.join(" ");
		assert.match(joined, /fresh:/);
		assert.match(joined, /cached:/);
		if (caseName === "shadowStopped") {
			assert.match(joined, /simulated-proposed-hit/);
			assert.match(joined, /fallback:/);
		}
	}
});

test("W6-R2 negative no parallel receipt/cache format, no writes, no network, no invented engine claims", async () => {
	const source = await fs.promises.readFile(path.join(HERE, "verification-view.mjs"), "utf8");
	for (const forbidden of [
		"writeFile",
		"appendFile",
		"createWriteStream",
		"node:fs",
		"child_process",
		"spawnSync",
		"fetch(",
		"quality-gate-receipts",
		"delta-cache",
	]) {
		assert.equal(source.includes(forbidden), false, `verification-view.mjs must not contain ${forbidden}`);
	}
	const input = { ...makeFixture("fresh"), cacheFormat: "parallel", receipts: [{ secret: "nope" }] };
	const view = readVerificationView(input);
	const serialized = JSON.stringify(view);
	assert.equal(serialized.includes("cacheFormat"), false);
	assert.equal(serialized.includes("parallel"), false);
	const text = renderVerificationSummary(input);
	assert.equal(text.includes("parallel"), false);
	assert.equal(view.limits.noCacheWriteFree, false);
	assert.equal(view.limits.deltaReuseEngine, false);
	assert.equal(view.limits.supplementalInFinalGate, false);
	assert.match(text, /--no-cache is not write-free/);
	assert.match(text, /no delta\/reuse engine/);
	assert.match(text, /supplemental tests are separate/);
});

test("W6-R2 real isolated temp repo gate fresh/cached and shadow views reconcile with owner output", async () => {
	const repo = createTinyRepo("real-gate");
	const freshGate = await runQualityGate({ cwd: repo, stage: "wave6", noCache: true, json: true });
	const freshView = readVerificationView(freshGate);
	assert.equal(freshView.status, "available");
	assert.equal(freshView.verdict.ok, freshGate.ok);
	assert.equal(freshView.verdict.complete, freshGate.summary.complete);
	assert.equal(freshView.fresh.steps, 2);
	assert.equal(freshView.fresh.totals.tests, freshGate.summary.counts.executed.tests);
	assert.equal(freshView.cached.steps, 0);

	const cachedGate = await runQualityGate({ cwd: repo, stage: "wave6", json: true });
	assert.equal(cachedGate.ok, true);
	const cachedView = readVerificationView(cachedGate);
	assert.equal(cachedView.sourceKind, "quality-gate");
	assert.equal(cachedView.fresh.steps, cachedGate.summary.exact.fresh.steps);
	assert.equal(cachedView.fresh.totals.tests, cachedGate.summary.counts.executed.tests);
	assert.equal(cachedView.cached.steps, 2);
	assert.equal(cachedView.cached.hits, cachedGate.summary.steps.cached);
	assert.equal(cachedView.cached.totals.tests, cachedGate.summary.counts.cached.tests);
	assert.equal(cachedView.cached.totals.tests > 0, true);

	const tree = freshGate.treeHash;
	assert.ok(tree);
	const gitDir = git(repo, "rev-parse", "--git-dir");
	const receiptsPath = path.join(repo, gitDir, "quality-gate-receipts.json");
	const receiptsBefore = fs.readFileSync(receiptsPath);

	const shadowRepo = createTinyRepo("real-shadow");
	const shadowReport = await runShadowVerification({
		cwd: shadowRepo,
		stage: "wave6",
		simulatedHits: [{ name: "alpha", reason: "fixture simulated proposal" }],
	});
	const shadowView = readVerificationView(shadowReport);
	assert.equal(shadowView.status, "available");
	assert.equal(shadowView.sourceKind, "shadow-verification");
	assert.equal(shadowView.authoritative, false);
	assert.equal(shadowView.fullGateAuthoritative, true);
	assert.equal(shadowView.verdict.ok, shadowReport.full.ok);
	assert.equal(shadowView.fresh.steps, shadowReport.counts.fresh.steps);
	assert.equal(shadowView.cached.steps, 0);
	assert.equal(shadowView.simulated.proposedHitSteps, 1);
	assert.equal(shadowView.simulated.label, shadowReport.counts.simulated.label);
	assert.equal(shadowView.shadow.selectionEnabled, false);
	assert.equal(shadowView.shadow.reuseEnabled, false);
	const shadowTree = shadowReport.revision;
	assert.ok(shadowTree.treeHashBefore);
	assert.equal(fs.existsSync(path.join(shadowRepo, git(shadowRepo, "rev-parse", "--git-dir"), "quality-gate-receipts.json")), false);

	const shadowAgain = await runShadowVerification({ cwd: repo, stage: "wave6" });
	const shadowAgainView = readVerificationView(shadowAgain);
	assert.equal(shadowAgainView.cached.steps, 0);
	assert.deepEqual(fs.readFileSync(receiptsPath), receiptsBefore, "shadow lane leaves receipts unchanged");
});

test("W6-R2 incomplete fresh totals stay unknown while observed subtotal reconciles with real gate and shadow output", async () => {
	const repo = createTinyRepo("mixed-counts", { betaNoCounts: true });
	const gate = await runQualityGate({ cwd: repo, stage: "wave6", noCache: true, json: true });
	assert.equal(gate.summary.complete, true);
	assert.equal(gate.summary.counts.executed.tests, 2);
	const view = readVerificationView(gate);
	assert.equal(view.fresh.steps, 2);
	assert.equal(view.fresh.totals.tests, null, "incomplete fresh totals stay unknown");
	assert.equal(view.fresh.observedSubtotal.tests, 2);
	assert.equal(view.fresh.observedSubtotal.pass, 2);
	assert.equal(view.fresh.observedSubtotal.fail, 0);
	const gateText = renderVerificationSummary(gate, { width: 240 });
	assert.match(gateText, /fresh:.*tests=unknown/);
	assert.match(gateText, /fresh observed_subtotal:.*tests=2.*pass=2.*fail=0/);

	const shadowReport = await runShadowVerification({ cwd: repo, stage: "wave6" });
	const shadowView = readVerificationView(shadowReport);
	assert.equal(shadowView.fresh.totals.tests, null, "incomplete shadow fresh totals stay unknown");
	assert.equal(shadowView.fresh.observedSubtotal.tests, 2);
	assert.match(renderVerificationSummary(shadowReport, { width: 240 }), /fresh observed_subtotal:.*tests=2/);

	const synthetic = makeFixture("unknown");
	synthetic.summary.counts.executed = { tests: 2, pass: 2, fail: 0, cancelled: 0, skipped: 0, todo: 0, suites: 0, steps: 1 };
	const syntheticView = readVerificationView(synthetic);
	assert.equal(syntheticView.fresh.totals.tests, null);
	assert.equal(syntheticView.fresh.observedSubtotal.tests, 2);
});

test("W6-R2 all-unknown lint-only run never shows observed_subtotal tests=0 while genuinely observed zero stays visible", async () => {
	const repo = createLintRepo("lint-only");
	const gate = await runQualityGate({ cwd: repo, stage: "wave6", noCache: true, json: true });
	assert.equal(gate.summary.exact.fresh.totals.tests, null);
	const view = readVerificationView(gate);
	assert.equal(view.fresh.totals.tests, null, "all-unknown lint totals stay unknown");
	assert.equal(view.fresh.observedSubtotal.tests, null, "no observed counts means no observed subtotal");
	const gateText = renderVerificationSummary(gate, { width: 240 });
	assert.doesNotMatch(gateText, /fresh observed_subtotal:/);
	assert.doesNotMatch(gateText, /observed_subtotal:.*tests=0/);

	const shadowReport = await runShadowVerification({ cwd: repo, stage: "wave6" });
	const shadowView = readVerificationView(shadowReport);
	assert.equal(shadowView.fresh.totals.tests, null);
	assert.equal(shadowView.fresh.observedSubtotal.tests, null);
	assert.doesNotMatch(renderVerificationSummary(shadowReport, { width: 240 }), /fresh observed_subtotal:/);

	const zeroRepo = createLintRepo("observed-zero", { alphaZeroCounts: true });
	const zeroGate = await runQualityGate({ cwd: zeroRepo, stage: "wave6", noCache: true, json: true });
	const zeroView = readVerificationView(zeroGate);
	assert.equal(zeroView.fresh.totals.tests, null, "mixed complete-zero + unknown totals stay unknown");
	assert.equal(zeroView.fresh.observedSubtotal.tests, 0, "genuinely observed zero stays observed");
	assert.equal(zeroView.steps.find((step) => step.name === "lint-a").countsObserved, true);
	assert.match(
		renderVerificationSummary(zeroGate, { width: 240 }),
		/fresh observed_subtotal:.*tests=0.*pass=0.*fail=0/,
	);
});

test("W6-R2 real shadow report preserves require_executed_tests enforcement through the view", async () => {
	const repo = createTinyRepo("shadow-require");
	const report = await runShadowVerification({ cwd: repo, stage: "wave6" });
	const alpha = report.full.results.find((result) => result.name === "alpha");
	assert.equal(alpha.requireExecutedTests, true);
	const view = readVerificationView(report);
	assert.equal(view.requireExecutedTests.enforcedSteps, 1);
	assert.equal(view.steps.find((step) => step.name === "alpha").requireExecutedTests, true);
	const text = renderVerificationSummary(report, { width: 240 });
	assert.match(text, /require_executed_tests:.*enforced=1/);
	assert.match(text, /step alpha:.*require_executed_tests=true/);
});

test("W6-R2 CLI keeps default output and JSON unchanged; verification view is opt-in", () => {
	const repo = createTinyRepo("cli-view");
	const jsonRes = spawnSync(
		process.execPath,
		[QUALITY_GATE_CLI, "--cwd", repo, "--stage", "wave6", "--no-cache", "--json", "--verification-view"],
		{ encoding: "utf8", env: ENV, timeout: 20000 },
	);
	assert.equal(jsonRes.status, 0, jsonRes.stderr);
	const parsed = JSON.parse(jsonRes.stdout);
	assert.equal(Object.hasOwn(parsed, "verificationView"), false);
	assert.equal(Object.hasOwn(parsed, "view"), false);

	const defaultRes = spawnSync(
		process.execPath,
		[QUALITY_GATE_CLI, "--cwd", repo, "--stage", "wave6", "--no-cache"],
		{ encoding: "utf8", env: ENV, timeout: 20000 },
	);
	assert.equal(defaultRes.status, 0, defaultRes.stderr);
	assert.match(defaultRes.stdout, /\[summary\] ok=true/);
	assert.match(defaultRes.stdout, /\[counts\] executed /);
	assert.doesNotMatch(defaultRes.stdout, /\[view\]/, "default gate output stays free of a view wall");

	const viewRes = spawnSync(
		process.execPath,
		[QUALITY_GATE_CLI, "--cwd", repo, "--stage", "wave6", "--no-cache", "--verification-view"],
		{ encoding: "utf8", env: ENV, timeout: 20000 },
	);
	assert.equal(viewRes.status, 0, viewRes.stderr);
	assert.match(viewRes.stdout, /\[summary\] ok=true/);
	assert.match(viewRes.stdout, /\[counts\] executed /);
	assert.match(viewRes.stdout, /\[view\] verification: quality-gate/);
	assert.match(viewRes.stdout, /\[view\] fresh:/);
	assert.match(viewRes.stdout, /\[view\] cached:/);

	const shadowJson = spawnSync(
		process.execPath,
		[SHADOW_CLI, "--cwd", repo, "--stage", "wave6", "--json", "--verification-view"],
		{ encoding: "utf8", env: ENV, timeout: 20000 },
	);
	assert.equal(shadowJson.status, 0, shadowJson.stderr);
	const report = JSON.parse(shadowJson.stdout);
	assert.equal(report.kind, "shadow-verification-report");
	assert.equal(Object.hasOwn(report, "verificationView"), false);

	const shadowDefault = spawnSync(
		process.execPath,
		[SHADOW_CLI, "--cwd", repo, "--stage", "wave6"],
		{ encoding: "utf8", env: ENV, timeout: 20000 },
	);
	assert.equal(shadowDefault.status, 0, shadowDefault.stderr);
	assert.match(shadowDefault.stdout, /\[full\] ok=true exit=0/);
	assert.match(shadowDefault.stdout, /\[shadow\] proposal_only authoritative=false/);
	assert.match(shadowDefault.stdout, /\[counts\] fresh_steps=2 cached_steps=0 simulated_hits=0/);
	assert.match(shadowDefault.stdout, /\[drift\] detected=false/);
	assert.doesNotMatch(shadowDefault.stdout, /\[view\]/, "default shadow output stays free of a view wall");

	const shadowView = spawnSync(
		process.execPath,
		[SHADOW_CLI, "--cwd", repo, "--stage", "wave6", "--verification-view"],
		{ encoding: "utf8", env: ENV, timeout: 20000 },
	);
	assert.equal(shadowView.status, 0, shadowView.stderr);
	assert.match(shadowView.stdout, /\[full\] ok=true exit=0/);
	assert.match(shadowView.stdout, /\[shadow\] proposal_only authoritative=false/);
	assert.match(shadowView.stdout, /\[counts\] fresh_steps=2 cached_steps=0 simulated_hits=0/);
	assert.match(shadowView.stdout, /\[drift\] detected=false/);
	assert.match(shadowView.stdout, /\[view\] verification: shadow-verification/);
	assert.match(shadowView.stdout, /\[view\] simulated:.*simulated-proposed-hit/);
	assert.match(shadowView.stdout, /\[view\] fallback:/);
});

test("W6-R2 viewer module is read-only and leaves all fixture objects unmutated", () => {
	const fixture = makeFixture("cached");
	const before = JSON.stringify(fixture);
	readVerificationView(fixture);
	renderVerificationSummary(fixture);
	assert.equal(JSON.stringify(fixture), before);
	const shadowFixture = SHADOW_SIMULATED_FIXTURE;
	const shadowBefore = JSON.stringify(shadowFixture);
	readVerificationView(shadowFixture);
	renderVerificationSummary(shadowFixture);
	assert.equal(JSON.stringify(shadowFixture), shadowBefore);
});
