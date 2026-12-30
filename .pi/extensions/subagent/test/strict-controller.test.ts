import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { test } from "node:test";

import { captureCandidate } from "../../orchestrator/candidate.ts";
import { runStrictChange } from "../../orchestrator/strict-controller.ts";
import { evaluateStrictReadiness } from "../../orchestrator/strict-readiness.ts";
import { DEFAULT_DELEGATION_CONFIG } from "../../orchestrator/delegation.ts";
import {
	SIMULATED_GROUP_HIT_LABEL,
} from "../../../../tools/shadow-groups.mjs";
import { computeShadowImpact } from "../../../../tools/shadow-impact.mjs";

const git = (repo: string, ...args: string[]) =>
	execFileSync("git", args, { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

function bubblewrapAvailable(): boolean {
	const result = spawnSync("bwrap", [
		"--unshare-all",
		"--ro-bind", "/usr", "/usr",
		"--symlink", "usr/bin", "/bin",
		"--symlink", "usr/lib", "/lib",
		"--dev", "/dev",
		"--proc", "/proc",
		"--tmpfs", "/tmp",
		"--clearenv",
		"--setenv", "PATH", "/usr/local/bin:/usr/bin:/bin",
		"/usr/bin/true",
	], { stdio: "ignore", timeout: 5_000 });
	return result.status === 0;
}

const BWRAP = bubblewrapAvailable();
const SKIP_BWRAP = BWRAP ? false : "bubblewrap unavailable on host; real isolated verification is not faked";

async function createRepo(root: string): Promise<{ repo: string; base: string }> {
	const repo = path.join(root, "repo");
	await mkdir(repo, { recursive: true });
	git(repo, "init", "-q");
	git(repo, "config", "user.email", "test@example.com");
	git(repo, "config", "user.name", "Test");
	await writeFile(path.join(repo, "base.txt"), "base\n");
	git(repo, "add", ".");
	git(repo, "commit", "-qm", "base");
	const base = git(repo, "rev-parse", "HEAD");
	await writeFile(path.join(repo, "feature.txt"), "feature\n");
	await writeFile(
		path.join(repo, "check.test.mjs"),
		'import { test } from "node:test";\nimport { readFileSync } from "node:fs";\n' +
			'test("feature replayed", () => { readFileSync("feature.txt", "utf8"); });\n' +
			'test("base present", () => { readFileSync("base.txt", "utf8"); });\n',
	);
	return { repo, base };
}

function profile() {
	return { name: "strict" as const, policyVersion: "strict-policy/v1", policyDigest: "declared-policy-v1" };
}

function checks() {
	return {
		version: 1 as const,
		checks: {
			unit: {
				executable: "node",
				args: ["--test", "check.test.mjs"],
				timeoutMs: 30_000,
				maxOutputBytes: 64 * 1024,
				expectedTests: 2,
			},
		},
	};
}

function budget(authorizationId = "user-auth-1") {
	return {
		authorizedBy: "user" as const,
		authorizationId,
		softTargetTokens: 10_000,
		timeBudgetMs: 60_000,
		workerBudget: 4,
		stallBudgetMs: 30_000,
	};
}

function knownUsage(tokens = 100) {
	return {
		input: Math.floor(tokens / 2),
		output: Math.ceil(tokens / 2),
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: tokens,
		cost: 0.01,
		turns: 1,
		workers: 1,
		incomplete: false,
	};
}

async function setup() {
	const root = await mkdtemp(path.join(tmpdir(), "strict-controller-"));
	const workRoot = path.join(root, "work");
	await mkdir(workRoot);
	const { repo, base } = await createRepo(root);
	return { root, workRoot, repo, base, storeDir: path.join(root, "store"), stateDir: path.join(root, "state") };
}

function hookReviewer(
	review: (context: {
		candidateId: string;
		checks: readonly string[];
		requestNamedCheck(check: string): Promise<unknown>;
	}) => unknown | Promise<unknown>,
	overrides: Record<string, unknown> = {},
) {
	return {
		reviewer: "fixture/independent-reviewer",
		role: "reviewer" as const,
		provider: "fixture",
		model: "review-model",
		independent: true as const,
		review,
		...overrides,
	};
}

test("W3 integration happy path: real controlled verification, review, immutable evidence, replay, and veto-free report", async (t) => {
	if (!BWRAP) return t.skip(SKIP_BWRAP);
	const env = await setup();
	try {
		let checkedContext = false;
		const result = await runStrictChange({
			sourceRepo: env.repo,
			base: env.base,
			profile: profile(),
			checks: checks(),
			budget: budget(),
			storeDir: env.storeDir,
			workRoot: env.workRoot,
			reviewer: hookReviewer(async (context) => {
				checkedContext = true;
				assert.equal(context.candidateId, resultCandidateId(context.attestations));
				assert.deepEqual(context.checks, ["unit"]);
				await assert.rejects(context.requestNamedCheck("not-declared"), /declared named checks/);
				const att = context.attestations[0] as { status: string; reason: string; isolation: { available: boolean } };
				assert.equal(att.status, "passed");
				assert.equal(att.reason, "ok");
				assert.equal(att.isolation.available, true);
				return {
					report: { status: "ok", summary: "no findings on exact candidate", findings: [] },
					usage: knownUsage(),
					reportComplete: true,
				};
			}),
		});
		assert.equal(checkedContext, true);
		assert.equal(result.report.ready, true);
		assert.equal(result.report.status, "ready");
		assert.equal(result.report.vetoed, false);
		assert.equal(result.report.artifactDigest, result.evidence.digest);
		assert.equal(result.report.artifact.status, "ok");
		assert.equal(result.evidence.status, "stored");
		assert.equal(result.replay?.status, "ok");
		assert.equal(result.report.scope.readiness, "ready");
		assert.equal(result.report.scope.release.approved, false);
		assert.equal(result.report.scope.promotion.granted, false);
		assert.equal(result.report.scope.promotion.defaultMode, "warn");
		assert.equal(result.report.scope.promotion.adaptiveGuidance, false);
		assert.equal(result.report.profile.policyDigest, result.policy.boundPolicyDigest);
		assert.notEqual(result.policy.declaredPolicyDigest, result.policy.boundPolicyDigest);
		assert.equal(result.report.candidate.id, result.candidate.id);
		assert.equal(result.attestations[0]?.status, "passed");
		assert.equal(result.cost.readiness.passed, true);
		assert.equal(result.cost.acceptanceFirst, true);
		assert.equal(result.report.gates[4]?.id, "efficiency");
		assert.match(result.text, /Strict readiness: READY/u);
		assert.match(result.text, /Release approval: not approved/u);
		assert.equal(DEFAULT_DELEGATION_CONFIG.mode, "warn");
		assert.equal(DEFAULT_DELEGATION_CONFIG.adaptiveGuidance, false);
	} finally {
		await rm(env.root, { recursive: true, force: true });
	}
});

function resultCandidateId(attestations: readonly unknown[]): string {
	const first = attestations[0] as { candidateId: string };
	return first.candidateId;
}

test("W3 integration veto path: open P2 blocks before efficiency while P3 stays visible and non-blocking", async (t) => {
	if (!BWRAP) return t.skip(SKIP_BWRAP);
	const env = await setup();
	try {
		const result = await runStrictChange({
			sourceRepo: env.repo,
			base: env.base,
			profile: profile(),
			checks: checks(),
			budget: budget(),
			storeDir: env.storeDir,
			workRoot: env.workRoot,
			reviewer: hookReviewer(() => ({
				report: {
					status: "blocked",
					summary: "blocking defect remains",
					findings: [
						{
							id: "SR-001",
							severity: "P2",
							summary: "prefixed/compound sensitive-key redaction bypass",
							evidence: "src/redact.ts:10",
							revision: "rev-original",
							disposition: "open",
						},
						{
							id: "SR-002",
							severity: "P3",
							summary: "trailing punctuation swallowed",
							evidence: "src/redact.ts:20",
							revision: "rev-original",
							disposition: "open",
						},
					],
				},
				usage: knownUsage(),
			})),
		});
		assert.equal(result.report.ready, false);
		assert.equal(result.report.vetoed, true);
		assert.equal("efficiency" in result.report, false);
		assert.ok(result.report.vetoes.some((veto) => veto.code === "blocking-finding-open" && veto.findingId === "SR-001"));
		assert.ok(result.report.vetoes.some((veto) => veto.code === "closure-not-signed-off"));
		assert.deepEqual(result.report.unresolvedP3.map((finding) => finding.id), ["SR-002"]);
		assert.equal(result.replay?.status, "ok");
		assert.equal(result.evidence.status, "stored");
		assert.equal(result.cost.readiness.passed, false);
		assert.equal(result.cost.ranking, null);
		assert.equal(result.cost.rankingSuppressed, true);
		assert.match(result.text, /Strict readiness: NOT READY/u);
		assert.match(result.text, /Efficiency: omitted until every absolute veto gate passes/u);
		assert.match(result.text, /SR-002 \[P3\]/u);
	} finally {
		await rm(env.root, { recursive: true, force: true });
	}
});

test("W3 integration veto path: missing bubblewrap is unverified isolation-unavailable, never faked as passing", async () => {
	const env = await setup();
	try {
		const result = await runStrictChange({
			sourceRepo: env.repo,
			base: env.base,
			profile: profile(),
			checks: checks(),
			budget: budget(),
			storeDir: env.storeDir,
			workRoot: env.workRoot,
			isolationBinary: path.join(env.root, "missing-bwrap"),
			reviewer: hookReviewer(() => ({
				report: { status: "ok", findings: [] },
				usage: knownUsage(),
			})),
		});
		const attestation = result.attestations[0];
		assert.equal(attestation?.status, "unverified");
		assert.equal(attestation?.reason, "isolation-unavailable");
		assert.equal(attestation?.executed, false);
		assert.equal(attestation?.isolation?.available, false);
		assert.equal(attestation?.isolation?.mechanism, "unavailable");
		assert.equal(result.report.ready, false);
		assert.equal(result.report.ready === false && result.report.vetoed, true);
		assert.ok(result.report.vetoes.some((veto) => veto.code === "attestation-unverified"));
		assert.equal(result.report.gates.find((gate) => gate.id === "safety")?.passed, false);
		assert.equal(result.cost.ranking, null);
	} finally {
		await rm(env.root, { recursive: true, force: true });
	}
});

test("W3 integration fail-closed: self signoff, undeclared reviewer checks, and adapter-supplied pass JSON are rejected", async () => {
	const env = await setup();
	try {
		await assert.rejects(
			runStrictChange({
				sourceRepo: env.repo,
				base: env.base,
				profile: profile(),
				checks: checks(),
				budget: budget(),
				storeDir: env.storeDir,
				workRoot: env.workRoot,
				reviewer: hookReviewer(() => ({ report: { status: "ok", findings: [] }, usage: knownUsage() }), { role: "coder" }),
			}),
			/reviewer|role|self/u,
		);
		await assert.rejects(
			runStrictChange({
				sourceRepo: env.repo,
				base: env.base,
				profile: profile(),
				checks: checks(),
				budget: budget(),
				storeDir: env.storeDir,
				workRoot: env.workRoot,
				reviewer: hookReviewer(() => ({ report: { status: "ok", findings: [] }, usage: knownUsage() }), { independent: false }),
			}),
			/independent|self/u,
		);
		await assert.rejects(
			runStrictChange({
				sourceRepo: env.repo,
				base: env.base,
				profile: profile(),
				checks: checks(),
				budget: budget(),
				storeDir: env.storeDir,
				workRoot: env.workRoot,
				// @ts-expect-error deliberately injected caller pass JSON
				acceptance: { candidateId: "x", status: "passed" },
				reviewer: hookReviewer(() => ({ report: { status: "ok", findings: [] }, usage: knownUsage() })),
			}),
			/acceptance|does not accept/u,
		);
		if (!BWRAP) return;
		const forged = await runStrictChange({
			sourceRepo: env.repo,
			base: env.base,
			profile: profile(),
			checks: checks(),
			budget: budget("user-auth-forged"),
			storeDir: path.join(env.root, "store-forged"),
			workRoot: env.workRoot,
			reviewer: hookReviewer(() => ({
				report: { status: "ok", findings: [] },
				usage: knownUsage(),
				passed: true,
				attestations: [],
			} as never)),
		});
		assert.equal(forged.report.ready, false);
		assert.equal(forged.report.vetoed, true);
		assert.ok(forged.errors.some((error) => /may not supply/u.test(error)));
	} finally {
		await rm(env.root, { recursive: true, force: true });
	}
});

test("W3 integration veto path: candidate mutation during review invalidates review/closure and stops before report", async (t) => {
	if (!BWRAP) return t.skip(SKIP_BWRAP);
	const env = await setup();
	try {
		const result = await runStrictChange({
			sourceRepo: env.repo,
			base: env.base,
			profile: profile(),
			checks: checks(),
			budget: budget(),
			storeDir: env.storeDir,
			workRoot: env.workRoot,
			reviewer: hookReviewer(async () => {
				await writeFile(path.join(env.repo, "feature.txt"), "edited during review\n");
				return { report: { status: "ok", findings: [] }, usage: knownUsage() };
			}),
		});
		assert.equal(result.report.ready, false);
		assert.equal(result.report.vetoed, true);
		assert.equal(result.candidate.id, result.report.candidate.id);
		assert.notEqual(result.candidate.id, result.progress.candidateIdentity);
		assert.ok(result.report.vetoes.some((veto) => veto.code === "progress-unbound" || veto.code === "closure-unbound" || veto.code === "independent-review-unbound"));
		assert.equal(result.evidence.status, "none");
		assert.equal(result.replay, null);
		assert.equal(result.progress.status, "stopped");
		assert.equal(result.modelStop?.countsAsPassingReview, false);
	} finally {
		await rm(env.root, { recursive: true, force: true });
	}
});

test("W3 integration budget stop/resume: known-usage review stop preserves resumable state and resumes within unchanged budget", async (t) => {
	if (!BWRAP) return t.skip(SKIP_BWRAP);
	const env = await setup();
	try {
		const stopped = await runStrictChange({
			sourceRepo: env.repo,
			base: env.base,
			profile: profile(),
			checks: checks(),
			budget: budget("user-auth-resume"),
			storeDir: env.storeDir,
			workRoot: env.workRoot,
			stateDir: env.stateDir,
			reviewer: hookReviewer(() => ({
				report: {},
				reportComplete: false,
				unavailable: true,
				usage: knownUsage(100),
			})),
		});
		assert.equal(stopped.report.ready, false);
		assert.equal(stopped.progress.status, "stopped");
		assert.equal(stopped.progress.stop?.reason, "review-incomplete");
		assert.equal(stopped.modelStop?.countsAsPassingReview, false);
		assert.equal(stopped.modelStop?.usage.totalTokens, 100);
		assert.ok(stopped.stopPaths);
		const modelStopText = await readFile(stopped.stopPaths!.stopPath, "utf8");
		const ledgerText = await readFile(stopped.stopPaths!.ledgerPath, "utf8");
		assert.equal(JSON.parse(modelStopText).kind, "model-stop");
		assert.equal(JSON.parse(ledgerText).kind, "strict-progress-ledger");
		assert.deepEqual(
			stopped.modelStop?.unrunWork.map((item) => item.id),
			["review", "evidence", "replay", "report"],
		);

		const resumed = await runStrictChange({
			sourceRepo: env.repo,
			base: env.base,
			profile: profile(),
			checks: checks(),
			budget: budget("user-auth-resume"),
			storeDir: env.storeDir,
			workRoot: env.workRoot,
			stateDir: env.stateDir,
			state: stopped.modelStop!,
			resume: true,
			reviewer: hookReviewer(() => ({
				report: { status: "ok", findings: [] },
				usage: knownUsage(100),
			})),
		});
		assert.equal(resumed.report.ready, true);
		assert.equal(resumed.progress.status, "active");
		assert.equal(resumed.progress.usage.totalTokens, 200, "resumed run keeps prior usage in totals");
		assert.equal(resumed.progressState.milestones.some((milestone) => milestone.kind === "resume"), true);
		assert.equal(resumed.evidence.status, "stored");
		assert.equal(resumed.replay?.status, "ok");
	} finally {
		await rm(env.root, { recursive: true, force: true });
	}
});

test("W3 integration replay throw path: a runtime replay failure vetoes readiness and suppresses efficiency", async (t) => {
	if (!BWRAP) return t.skip(SKIP_BWRAP);
	const env = await setup();
	try {
		const result = await runStrictChange({
			sourceRepo: env.repo,
			base: env.base,
			profile: profile(),
			checks: checks(),
			budget: budget(),
			storeDir: env.storeDir,
			workRoot: env.workRoot,
			reviewer: hookReviewer(async () => {
				// Make the disposable replay root read-only so replayEvidenceArtifact's
				// mkdtempSync throws after review and evidence retention completed.
				await chmod(env.workRoot, 0o500);
				return { report: { status: "ok", findings: [] }, usage: knownUsage() };
			}),
		});
		assert.equal(result.replay?.status, "failed");
		assert.ok(result.errors.some((error) => /evidence replay failed/u.test(error)));
		assert.equal(result.report.ready, false);
		assert.equal(result.report.status, "not-ready");
		assert.equal(result.report.vetoed, true);
		assert.ok(result.report.vetoes.some((veto) => veto.code === "replay-failed"));
		assert.ok(result.report.vetoes.some((veto) => veto.code === "controller-errors"));
		assert.equal(result.report.gates.some((gate) => gate.id === "efficiency"), false);
		assert.equal(result.report.scope.readiness, "not-ready");
		assert.equal(result.cost.readiness.passed, false);
		assert.equal(result.cost.ranking, null);
	} finally {
		await chmod(env.workRoot, 0o700).catch(() => {});
		await rm(env.root, { recursive: true, force: true });
	}
});

test("W3 integration prior findings: caller closures are reopened; exact-candidate independent review closes P2 and leaves P3 visible", async (t) => {
	if (!BWRAP) return t.skip(SKIP_BWRAP);
	const env = await setup();
	try {
		const result = await runStrictChange({
			sourceRepo: env.repo,
			base: env.base,
			profile: profile(),
			checks: checks(),
			budget: budget(),
			storeDir: env.storeDir,
			workRoot: env.workRoot,
			priorFindings: [
				{
					id: "SR-001",
					severity: "P2",
					summary: "prefixed/compound sensitive-key redaction bypass",
					evidence: "src/redact.ts:10",
					revision: "earlier-head",
					// Caller-supplied closure fields are ignored and must be revalidated on this candidate.
					disposition: "fixed",
					supportingEvidence: "caller says fixed",
				} as never,
			],
			reviewer: hookReviewer(() => ({
				report: {
					status: "ok",
					findings: [
						{
							id: "SR-001",
							severity: "P2",
							summary: "prefixed/compound sensitive-key redaction bypass",
							evidence: "src/redact.ts:10",
							revision: "earlier-head",
							disposition: "fixed",
							supportingEvidence: "focused controlled check passed on exact candidate",
						},
						{
							id: "SR-002",
							severity: "P3",
							summary: "trailing punctuation swallowed",
							evidence: "src/redact.ts:20",
							revision: "earlier-head",
							disposition: "open",
						},
					],
				},
				usage: knownUsage(),
			})),
		});
		assert.equal(result.report.ready, true);
		assert.deepEqual(result.report.unresolvedP3.map((finding) => finding.id), ["SR-002"]);
		const sr1 = result.findings.find((finding) => finding.id === "SR-001");
		assert.equal(sr1?.disposition, "fixed");
		assert.equal(sr1?.candidateId, result.candidate.id);
		assert.equal(sr1?.closureProvenance?.role, "reviewer");
		assert.equal(sr1?.closureProvenance?.candidateId, result.candidate.id);
		assert.equal(sr1?.evidence, "src/redact.ts:10");
	} finally {
		await rm(env.root, { recursive: true, force: true });
	}
});

const SHADOW_WRAPPER = ".pi/extensions/subagent/test/cards.test.ts";
const SHADOW_DOMAIN = ".pi/extensions/subagent/test/domain/cards.test.ts";

async function prepareShadowGroupFixture(repo: string): Promise<void> {
	await mkdir(path.join(repo, path.dirname(SHADOW_DOMAIN)), { recursive: true });
	await writeFile(
		path.join(repo, SHADOW_WRAPPER),
		[
			'import { enableCompileCache } from "node:module";',
			"enableCompileCache();",
			'await import("./domain/cards.test.ts");',
			"",
		].join("\n"),
	);
	await writeFile(path.join(repo, SHADOW_DOMAIN), "export {};\n");
}

const SHADOW_ENV_KEY = "wave4-r9-strict-controller-hmac-fixture-key";

function hmacEnvironment(value: unknown): string {
	return crypto.createHmac("sha256", SHADOW_ENV_KEY).update(JSON.stringify(value)).digest("hex");
}

function shadowSecurity() {
	return {
		environment: {
			declaredDigest: hmacEnvironment({ FIXTURE_MODE: "shadow" }),
			effectiveDigest: hmacEnvironment({ PATH: "/usr/bin:/bin", HOME: "/tmp/strict-r9-shadow-home" }),
		},
		versions: {
			runtime: { node: "v22.12.0" },
			tools: { nodeTest: "v22.12.0" },
			dependencies: { "node:test": "builtin" },
		},
		sanitizer: { version: "fixture-sanitizer-v1", policyVersion: "fixture-policy-v1" },
		isolation: {
			mode: "fixture-isolated",
			plan: { groupsShareModuleGraph: true, isolatedProcesses: true, statefulFiles: [] },
		},
	};
}

function shadowExecution() {
	return {
		command: "node --test .pi/extensions/subagent/test/cards.test.ts",
		timeoutSeconds: 240,
		cwd: ".",
	};
}

async function setupShadowCandidate() {
	const env = await setup();
	await prepareShadowGroupFixture(env.repo);
	await writeFile(path.join(env.repo, "README.md"), "# fixture documentation\n");
	await writeFile(path.join(env.repo, "notes.md"), "note v1\n");
	await writeFile(path.join(env.repo, "tracked.txt"), "tracked v1\n");
	git(env.repo, "add", "-A");
	git(env.repo, "commit", "-qm", "shadow fixture baseline");
	return { ...env, base: git(env.repo, "rev-parse", "HEAD") };
}

function shadowImpact(repo: string, overrides: Record<string, unknown> = {}) {
	return computeShadowImpact({
		cwd: repo,
		args: [SHADOW_WRAPPER],
		security: shadowSecurity(),
		execution: shadowExecution(),
		...overrides,
	});
}

function assertSimulatedGroupHit(impact: ReturnType<typeof computeShadowImpact>) {
	assert.equal(impact.input.source, "git-worktree");
	assert.equal(impact.fallback.required, false, JSON.stringify(impact.fallback.reasons));
	assert.equal(impact.closure.fallback.required, false);
	const result = impact.groups;
	const group = result.groups.find((entry: { id: string }) => entry.id === "group:compat-0") as
		| Record<string, unknown>
		| undefined;
	assert.ok(group, "expected the actual launcher compat-0 group");
	assert.equal(group.status, "simulated-hit");
	assert.equal(group.proposedHit, true);
	assert.equal(group.hitLabel, SIMULATED_GROUP_HIT_LABEL);
	assert.equal(group.countedAs, "simulated-hit");
	assert.equal(group.cached, false);
	assert.equal(group.fresh, false);
	assert.equal(group.executeInFullGate, true);
	assert.equal(group.skipsExecution, false);
	assert.equal(group.reuseAuthorized, false);
	assert.equal(group.cacheWrite, false);
	assert.equal(result.mode, "shadow-only");
	assert.equal(result.proposalOnly, true);
	assert.equal(result.reuseAuthorized, false);
	assert.equal(result.skipsExecution, false);
	assert.equal(result.executeFullUncached, true);
	assert.equal(result.counts.simulatedHits, 1);
	assert.equal(result.counts.cached, 0);
	assert.equal(result.counts.fresh, 0);
	return group;
}

test("wave4-R9: untracked-content edits change strict identity and veto readiness while group closure stays an unchanged simulated hit", async (t) => {
	if (!BWRAP) return t.skip(SKIP_BWRAP);
	const env = await setupShadowCandidate();
	try {
		git(env.repo, "rm", "--cached", "--quiet", "notes.md");
		await writeFile(path.join(env.repo, "tracked.txt"), "tracked v2\n");
		await writeFile(path.join(env.repo, "feature.txt"), "feature staged\n");
		git(env.repo, "add", "feature.txt");

		const baseline = shadowImpact(env.repo, { base: env.base });
		assert.equal(baseline.input.source, "git-worktree");
		assert.equal(baseline.fallback.required, false, JSON.stringify(baseline.fallback.reasons));
		assert.ok(baseline.changes.untracked.includes("notes.md"), "notes.md is an existing untracked file whose path is known to base");
		const before = captureCandidate(env.repo, env.base, "shadow-r9-policy");
		let reviewedCandidate = "";
		const result = await runStrictChange({
			sourceRepo: env.repo,
			base: env.base,
			profile: profile(),
			checks: checks(),
			budget: budget(),
			storeDir: env.storeDir,
			workRoot: env.workRoot,
			reviewer: hookReviewer(async (context) => {
				reviewedCandidate = context.candidateId;
				await writeFile(path.join(env.repo, "notes.md"), "note edited during review\n");
				return { report: { status: "ok", findings: [] }, usage: knownUsage() };
			}),
		});
		const afterSamePolicy = captureCandidate(env.repo, env.base, "shadow-r9-policy");
		const after = captureCandidate(env.repo, env.base, result.policy.boundPolicyDigest);

		assert.equal(reviewedCandidate, result.progress.candidateIdentity);
		assert.notEqual(afterSamePolicy.id, before.id, "editing an existing untracked file changes candidate identity");
		assert.equal(result.candidate.id, after.id);
		assert.equal(result.report.candidate.id, after.id);
		assert.notEqual(result.progress.candidateIdentity, result.candidate.id);
		assert.equal(result.report.ready, false);
		assert.equal(result.report.status, "not-ready");
		assert.equal(result.report.vetoed, true);
		assert.equal(result.report.scope.readiness, "not-ready");
		assert.equal(result.report.scope.release.approved, false);
		assert.equal(result.report.scope.promotion.granted, false);
		assert.equal(result.report.scope.promotion.defaultMode, "warn");
		assert.equal(result.report.scope.promotion.adaptiveGuidance, false);
		assert.ok(
			result.report.vetoes.some((veto) =>
				veto.code === "progress-unbound" ||
				veto.code === "closure-unbound" ||
				veto.code === "independent-review-unbound",
			),
		);
		assert.equal(result.evidence.status, "none");
		assert.equal(result.replay, null);
		assert.equal(result.report.gates.some((gate) => gate.id === "efficiency"), false);

		assert.equal(result.candidate.base, env.base);
		assert.equal(result.candidate.head, env.base);
		assert.equal(result.policy.boundPolicyDigest, result.candidate.policyDigest);
		assert.equal(result.report.profile.policyDigest, result.policy.boundPolicyDigest);
		assert.equal(result.reviewer?.candidateId, result.progress.candidateIdentity);
		assert.ok(result.candidate.index.some((record) => record.path === "feature.txt" && record.layer === "index"));
		assert.ok(result.candidate.worktree.some((record) => record.path === "tracked.txt" && record.untracked === undefined));
		const notes = result.candidate.worktree.find((record) => record.path === "notes.md");
		assert.equal(notes?.kind, "file");
		assert.equal(notes?.untracked, true);
		assert.equal(notes?.kind === "file" ? notes.data : null, Buffer.from("note edited during review\n").toString("base64"));

		// Real worktree impact over the SAME temp candidate after the unrelated untracked edit:
		// the documented untracked file is proven excluded, and the true simulated hit stays.
		const afterImpact = shadowImpact(env.repo, {
			base: env.base,
			baselineFingerprints: baseline.groups.fingerprints,
		});
		assert.ok(afterImpact.changes.untracked.includes("notes.md"));
		assert.deepEqual(afterImpact.groups.fingerprints, baseline.groups.fingerprints);
		const group = assertSimulatedGroupHit(afterImpact);
		assert.equal(group.fingerprint, baseline.groups.fingerprints["group:compat-0"]);
	} finally {
		await rm(env.root, { recursive: true, force: true });
	}
});

test("wave4-R9: strict candidate binds new untracked files, executable modes, and symlinks", async () => {
	const env = await setupShadowCandidate();
	try {
		const before = captureCandidate(env.repo, env.base, "shadow-r9-policy");
		await writeFile(path.join(env.repo, "new-untracked.md"), "new untracked during review\n");
		await writeFile(path.join(env.repo, "exec.sh"), "#!/bin/sh\ntrue\n");
		await chmod(path.join(env.repo, "exec.sh"), 0o755);
		await symlink("feature.txt", path.join(env.repo, "feature-link"));
		const after = captureCandidate(env.repo, env.base, "shadow-r9-policy");
		assert.notEqual(after.id, before.id);
		assert.ok(after.worktree.some((record) => record.path === "new-untracked.md" && record.untracked === true));
		const executable = after.worktree.find((record) => record.path === "exec.sh");
		assert.equal(executable?.kind === "file" ? executable.mode : null, "100755");
		const link = after.worktree.find((record) => record.path === "feature-link");
		assert.equal(link?.kind, "symlink");
		assert.equal(link?.kind === "symlink" ? link.mode : null, "120000");
	} finally {
		await rm(env.root, { recursive: true, force: true });
	}
});

test("wave4-R9: actual simulated group hit cannot bypass missing bubblewrap isolation veto", async () => {
	const env = await setupShadowCandidate();
	try {
		git(env.repo, "rm", "--cached", "--quiet", "README.md");
		const baseline = shadowImpact(env.repo, { base: env.base });
		assert.equal(baseline.fallback.required, false, JSON.stringify(baseline.fallback.reasons));
		await writeFile(path.join(env.repo, "README.md"), "unrelated documentation edit\n");
		const unaffected = shadowImpact(env.repo, {
			base: env.base,
			baselineFingerprints: baseline.groups.fingerprints,
		});
		assert.ok(unaffected.changes.untracked.includes("README.md"));
		assertSimulatedGroupHit(unaffected);

		const result = await runStrictChange({
			sourceRepo: env.repo,
			base: env.base,
			profile: profile(),
			checks: checks(),
			budget: budget(),
			storeDir: env.storeDir,
			workRoot: env.workRoot,
			isolationBinary: path.join(env.root, "missing-bwrap"),
			reviewer: hookReviewer(() => ({
				report: { status: "ok", findings: [] },
				usage: knownUsage(),
			})),
		});
		const attestation = result.attestations[0];
		assert.equal(attestation?.status, "unverified");
		assert.equal(attestation?.reason, "isolation-unavailable");
		assert.equal(attestation?.executed, false);
		assert.equal(attestation?.isolation?.available, false);
		assert.equal(attestation?.isolation?.mechanism, "unavailable");
		assert.equal(result.report.ready, false);
		assert.equal(result.report.status, "not-ready");
		assert.equal(result.report.vetoed, true);
		assert.ok(result.report.vetoes.some((veto) => veto.code === "attestation-unverified"));
		assert.equal(result.report.gates.find((gate) => gate.id === "safety")?.passed, false);
		assert.equal(result.report.gates.some((gate) => gate.id === "efficiency"), false);
		assert.equal(result.report.scope.readiness, "not-ready");
		assert.equal(result.report.scope.release.approved, false);
		assert.equal(result.report.scope.promotion.granted, false);
		assert.equal(DEFAULT_DELEGATION_CONFIG.mode, "warn");
		assert.equal(DEFAULT_DELEGATION_CONFIG.adaptiveGuidance, false);

		assertSimulatedGroupHit(shadowImpact(env.repo, {
			base: env.base,
			baselineFingerprints: baseline.groups.fingerprints,
		}));
	} finally {
		await rm(env.root, { recursive: true, force: true });
	}
});

test("wave4-R9: actual simulated group hit cannot bypass strict replay failure veto", async (t) => {
	if (!BWRAP) return t.skip(SKIP_BWRAP);
	const env = await setupShadowCandidate();
	try {
		git(env.repo, "rm", "--cached", "--quiet", "README.md");
		const baseline = shadowImpact(env.repo, { base: env.base });
		assert.equal(baseline.fallback.required, false, JSON.stringify(baseline.fallback.reasons));
		await writeFile(path.join(env.repo, "README.md"), "unrelated documentation edit\n");
		assertSimulatedGroupHit(shadowImpact(env.repo, {
			base: env.base,
			baselineFingerprints: baseline.groups.fingerprints,
		}));

		const result = await runStrictChange({
			sourceRepo: env.repo,
			base: env.base,
			profile: profile(),
			checks: checks(),
			budget: budget(),
			storeDir: env.storeDir,
			workRoot: env.workRoot,
			reviewer: hookReviewer(async () => {
				await chmod(env.workRoot, 0o500);
				return { report: { status: "ok", findings: [] }, usage: knownUsage() };
			}),
		});
		assert.equal(result.replay?.status, "failed");
		assert.equal(result.replay?.status === "failed" ? result.replay.reason : null, "replay-failed");
		assert.ok(result.report.vetoes.some((veto) => veto.code === "replay-failed"));
		assert.equal(result.report.ready, false);
		assert.equal(result.report.status, "not-ready");
		assert.equal(result.report.vetoed, true);
		assert.equal(result.report.gates.some((gate) => gate.id === "efficiency"), false);
		assert.equal(result.report.scope.readiness, "not-ready");
		assert.equal(result.report.scope.release.approved, false);
		assert.equal(result.report.scope.promotion.granted, false);
		assertSimulatedGroupHit(shadowImpact(env.repo, {
			base: env.base,
			baselineFingerprints: baseline.groups.fingerprints,
		}));
	} finally {
		await chmod(env.workRoot, 0o700).catch(() => {});
		await rm(env.root, { recursive: true, force: true });
	}
});

test("wave4-R9: strict report separates proof inputs and missing/malformed/non-pass replay vetoes despite an unchanged simulated group hit", async (t) => {
	if (!BWRAP) return t.skip(SKIP_BWRAP);
	const env = await setupShadowCandidate();
	try {
		git(env.repo, "rm", "--cached", "--quiet", "README.md");
		const baseline = shadowImpact(env.repo, { base: env.base });
		assert.equal(baseline.fallback.required, false, JSON.stringify(baseline.fallback.reasons));
		await writeFile(path.join(env.repo, "README.md"), "unrelated documentation edit\n");
		assertSimulatedGroupHit(shadowImpact(env.repo, {
			base: env.base,
			baselineFingerprints: baseline.groups.fingerprints,
		}));

		let reviewCalls = 0;
		const result = await runStrictChange({
			sourceRepo: env.repo,
			base: env.base,
			profile: profile(),
			checks: checks(),
			budget: budget(),
			storeDir: env.storeDir,
			workRoot: env.workRoot,
			reviewer: hookReviewer(() => {
				reviewCalls += 1;
				return { report: { status: "ok", findings: [] }, usage: knownUsage() };
			}),
		});
		assert.equal(reviewCalls, 1, "strict readiness requires the independent review even when a group hit exists");
		assert.equal(result.report.ready, true);
		assert.equal(result.report.scope.readiness, "ready");
		assert.equal(result.report.scope.release.approved, false);
		assert.equal(result.report.scope.promotion.granted, false);
		assert.equal(result.candidate.base, env.base);
		assert.equal(result.candidate.head, env.base);
		assert.equal(result.report.candidate.id, result.candidate.id);
		assert.equal(result.candidate.policyDigest, result.policy.boundPolicyDigest);
		assert.equal(result.report.profile.policyDigest, result.policy.boundPolicyDigest);
		assert.notEqual(result.policy.declaredPolicyDigest, result.policy.boundPolicyDigest);
		assert.equal(result.reviewer?.role, "reviewer");
		assert.equal(result.reviewer?.candidateId, result.candidate.id);
		assert.equal(result.report.artifactDigest, result.evidence.digest);
		assert.equal(result.report.artifact.status, "ok");
		assert.equal(result.evidence.read?.status, "ok");
		assert.equal(result.replay?.status, "ok");
		assert.equal(result.attestations[0]?.isolation?.available, true);
		assert.ok(result.candidate.worktree.some((record) => record.path === "README.md" && record.untracked === true));
		assertSimulatedGroupHit(shadowImpact(env.repo, {
			base: env.base,
			baselineFingerprints: baseline.groups.fingerprints,
		}));

		const baseInput = {
			candidate: result.candidate,
			profile: {
				name: "strict" as const,
				policyVersion: result.policy.policyVersion,
				policyDigest: result.policy.boundPolicyDigest,
			},
			acceptance: { candidateId: result.candidate.id, status: "passed" as const },
			safety: { candidateId: result.candidate.id, status: "passed" as const },
			reviewer: result.reviewer,
			closure: result.closure,
			evidence: result.evidence.read,
			attestations: result.attestations,
			errors: result.errors,
			progress: result.progress,
			expectedChecks: ["unit"],
			expectedConfigDigest: result.policy.verifierConfigDigest,
		};
		assert.equal(evaluateStrictReadiness({ ...baseInput, replay: result.replay }).ready, true);

		const replayCases: Array<{ label: string; replay: unknown; veto: string }> = [
			{ label: "missing replay", replay: null, veto: "replay-missing" },
			{ label: "malformed replay", replay: { status: 123, candidateId: result.candidate.id }, veto: "replay-invalid" },
			{
				label: "throwing replay",
				replay: { status: "failed", candidateId: result.candidate.id, reason: "replay-failed", message: "replay threw" },
				veto: "replay-failed",
			},
			{ label: "mismatched replay", replay: { status: "mismatch", candidateId: result.candidate.id }, veto: "replay-mismatch" },
			{
				label: "non-pass replay verification",
				replay: {
					status: "ok",
					candidateId: result.candidate.id,
					reproducedIdentity: true,
					verification: {
						matched: false,
						commands: [{ commandId: "unit", matched: false }],
						mismatches: [{ commandId: "unit" }],
					},
				},
				veto: "replay-invalid",
			},
		];
		for (const replayCase of replayCases) {
			const report = evaluateStrictReadiness({ ...baseInput, replay: replayCase.replay as never });
			assert.equal(report.ready, false, replayCase.label);
			assert.equal(report.status, "not-ready", replayCase.label);
			assert.equal(report.vetoed, true, replayCase.label);
			assert.ok(
				report.vetoes.some((veto) => veto.code === replayCase.veto),
				`${replayCase.label} must veto with ${replayCase.veto}`,
			);
			assert.equal(report.gates.some((gate) => gate.id === "efficiency"), false, replayCase.label);
			assert.equal(report.scope.readiness, "not-ready", replayCase.label);
			assert.equal(report.scope.release.approved, false, replayCase.label);
			assert.equal(report.scope.promotion.granted, false, replayCase.label);
		}
	} finally {
		await rm(env.root, { recursive: true, force: true });
	}
});
