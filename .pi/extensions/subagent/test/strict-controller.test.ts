import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { test } from "node:test";

import { runStrictChange } from "../../orchestrator/strict-controller.ts";
import { DEFAULT_DELEGATION_CONFIG } from "../../orchestrator/delegation.ts";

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
