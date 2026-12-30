import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, readlink, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { test } from "node:test";

import { captureCandidate, materializeCandidate } from "../../orchestrator/candidate.ts";

import { DEFAULT_GATE_CONFIG } from "../../orchestrator/config.ts";
import {
	DEFAULT_DELEGATION_CONFIG,
	clearDirtyState,
	createDelegationState,
	evaluateCompletionGate,
	recordChildSettled,
	recordRunStarted,
} from "../../orchestrator/delegation.ts";
import {
	REVIEW_FINDINGS_CONTRACT,
	REVIEW_FINDINGS_ENTRY_TYPE,
	REVIEW_FINDINGS_VERSION,
	acceptReviewFindingsByUser,
	formatReviewContinuityPrompt,
	hasUnaccountedBlockingFindings,
	mergeReviewFindings,
	mergeStrictReviewFindings,
	restoreReviewFindings,
	reviewChangeKey,
	reviewRevision,
	serializeReviewFindings,
	summarizeOpenFindings,
} from "../../orchestrator/review-findings.ts";
import { buildPlan } from "../plan.ts";
import { buildChildTaskPrompt } from "../report.ts";

const finding = (id: string, overrides: Record<string, unknown> = {}) => ({
	id,
	severity: "P1",
	summary: `${id} is broken`,
	evidence: `original evidence for ${id}`,
	revision: "rev-1",
	disposition: "open",
	...overrides,
});

test("R9: later passing review that omits earlier findings cannot erase them", () => {
	const changeKey = "change-a";
	let ledger = mergeReviewFindings([], {
		status: "blocked",
		summary: "three findings",
		findings: [finding("R2"), finding("R3"), finding("R4")],
	}, { changeKey, revision: "rev-1", now: 1 });
	assert.equal(ledger.length, 3);
	assert.match(summarizeOpenFindings(ledger, changeKey) ?? "", /R2.*R3.*R4/);
	// Duplicate delivery is idempotent.
	ledger = mergeReviewFindings(ledger, {
		status: "blocked",
		summary: "three findings",
		findings: [finding("R2"), finding("R3"), finding("R4")],
	}, { changeKey, revision: "rev-1", now: 2 });
	assert.equal(ledger.length, 3);
	// A later looking-good review that omits R2-R4 leaves all three open.
	ledger = mergeReviewFindings(ledger, { status: "ok", summary: "LGTM", findings: [] }, { changeKey, revision: "rev-2", now: 3 });
	assert.equal(hasUnaccountedBlockingFindings(ledger, changeKey), true);
	assert.equal(ledger.filter((f) => f.disposition === "open").length, 3);
	// A new revision with explicit verification closes fixed/disproved findings;
	// a deferred finding must not be self-accepted by the reviewer report.
	ledger = mergeReviewFindings(ledger, {
		status: "ok",
		summary: "verified",
		findings: [
			finding("R2", { disposition: "fixed", supportingEvidence: "node --test passed", revision: "rev-2" }),
			finding("R3", { disposition: "disproved", supportingEvidence: "not reproducible at rev-2", revision: "rev-2" }),
			finding("R4", { disposition: "deferred", supportingEvidence: "accepted by user", acceptedBy: "user", revision: "rev-2" }),
		],
	}, { changeKey, revision: "rev-2", now: 4 });
	assert.equal(ledger.find((f) => f.id === "R4")?.disposition, "open");
	assert.equal(hasUnaccountedBlockingFindings(ledger, changeKey), true);
	// Only trusted user acceptance can defer the remaining risk.
	ledger = acceptReviewFindingsByUser(ledger, changeKey, {
		reason: "--accept-findings R4 -- explicit user acceptance of R4",
		now: 5,
	});
	assert.equal(ledger.find((f) => f.id === "R4")?.disposition, "deferred");
	assert.equal(ledger.find((f) => f.id === "R4")?.acceptedBy, "user");
	assert.equal(hasUnaccountedBlockingFindings(ledger, changeKey), false);
	// Original evidence and revision survive.
	assert.equal(ledger.find((f) => f.id === "R2")?.evidence, "original evidence for R2");
	assert.equal(ledger.find((f) => f.id === "R2")?.revision, "rev-1");
});

test("R9: open blocking severity is preserved regardless of changed evidence or support", () => {
	const changeKey = "change-a";
	let ledger = mergeReviewFindings([], {
		status: "blocked",
		findings: [finding("R2", { severity: "P1" })],
	}, { changeKey, revision: "rev-1", now: 1 });
	// Relabeling the existing finding as P3 cannot turn it into a non-blocking
	// note, even when the later report adds changed evidence and supporting text.
	const downgradeAttempts: Record<string, unknown>[] = [
		{ severity: "P3", summary: "cosmetic nit" },
		{ severity: "P3", evidence: "original evidence for R2" },
		{ severity: "P3", evidence: "rewritten evidence claiming only cosmetic impact" },
		{ severity: "P3", supportingEvidence: "re-checked: impact is cosmetic only" },
		{ severity: "P3", verification: "manual review says docs-only" },
		{ severity: "P3", resolutionEvidence: "new analysis reclassified this as P3" },
		{ severity: "P3", reason: "downgraded to P3", disposition: "open" },
	];
	for (const [index, attempt] of downgradeAttempts.entries()) {
		ledger = mergeReviewFindings(ledger, {
			status: "ok",
			findings: [finding("R2", attempt)],
		}, { changeKey, revision: `rev-${index + 2}`, now: index + 2 });
		assert.equal(ledger[0]?.severity, "P1", `attempt ${index + 1} must keep blocking severity`);
		assert.equal(ledger[0]?.summary, "R2 is broken");
		assert.equal(ledger[0]?.evidence, "original evidence for R2");
		assert.equal(ledger[0]?.revision, "rev-1");
		assert.equal(ledger[0]?.disposition, "open");
		assert.equal(hasUnaccountedBlockingFindings(ledger, changeKey), true);
	}
	// Only an evidenced fix/disproof or explicit user acceptance removes blocking.
	ledger = mergeReviewFindings(ledger, {
		status: "ok",
		findings: [finding("R2", {
			severity: "P3",
			disposition: "fixed",
			supportingEvidence: "regression test passes at rev-10",
			revision: "rev-10",
		})],
	}, { changeKey, revision: "rev-10", now: 10 });
	assert.equal(ledger[0]?.disposition, "fixed");
	assert.equal(ledger[0]?.severity, "P1");
	assert.equal(hasUnaccountedBlockingFindings(ledger, changeKey), false);
});

test("R9: restored snapshots also preserve original blocking severity against downgrades", () => {
	const key = "change-a";
	const original = mergeReviewFindings([], {
		status: "blocked",
		findings: [finding("R2", { severity: "P1" })],
	}, { changeKey: key, revision: "rev-1", now: 1 });
	const downgraded = original.map((record) => ({
		...record,
		severity: "P3" as const,
		supportingEvidence: "later report reclassified as cosmetic",
		updatedAt: 2,
	}));
	const restored = restoreReviewFindings([
		{ type: "custom", customType: REVIEW_FINDINGS_ENTRY_TYPE, data: serializeReviewFindings(key, original) },
		{ type: "custom", customType: REVIEW_FINDINGS_ENTRY_TYPE, data: serializeReviewFindings(key, downgraded) },
	], key);
	assert.equal(restored[0]?.severity, "P1");
	assert.equal(restored[0]?.disposition, "open");
	assert.equal(hasUnaccountedBlockingFindings(restored, key), true);
});

test("R9: user finding acceptance requires explicit scoped syntax, not prose mentions", () => {
	const changeKey = "change-a";
	let ledger = mergeReviewFindings([], {
		status: "blocked",
		findings: [finding("R2"), finding("R3"), finding("R4")],
	}, { changeKey, revision: "rev-1", now: 1 });
	const assertAllOpen = () => {
		assert.deepEqual(
			ledger.filter((item) => item.disposition === "open").map((item) => item.id).sort(),
			["R2", "R3", "R4"],
		);
		assert.equal(hasUnaccountedBlockingFindings(ledger, changeKey), true);
		assert.equal(ledger.some((item) => item.acceptedBy === "user"), false);
	};
	for (const reason of [
		"accept risk and settle",
		"explicit user acceptance of R3 only",
		"accept deferred risk for R2 and R4",
		"R2 R3 R4",
		"please --accept-findings R2 -- accept deferred risk",
		"--accept-findings R2 accept risk",
		"--accept-findings R2 --",
		"--accept-findings -- accept risk",
	]) {
		ledger = acceptReviewFindingsByUser(ledger, changeKey, { reason, now: 2 });
		assertAllOpen();
	}
	// The explicit directive defers only the exact listed ids; ids mentioned in
	// the reason prose after -- are evidence, never additional acceptance.
	ledger = acceptReviewFindingsByUser(ledger, changeKey, {
		reason: "--accept-findings R3 -- accept R3 only; R2 and R4 remain open",
		now: 3,
	});
	assert.equal(ledger.find((item) => item.id === "R3")?.disposition, "deferred");
	assert.equal(ledger.find((item) => item.id === "R3")?.acceptedBy, "user");
	assert.equal(ledger.find((item) => item.id === "R2")?.disposition, "open");
	assert.equal(ledger.find((item) => item.id === "R4")?.disposition, "open");
	assert.equal(hasUnaccountedBlockingFindings(ledger, changeKey), true);
	// Explicit findingIds is the other trusted named-acceptance channel.
	ledger = acceptReviewFindingsByUser(ledger, changeKey, {
		reason: "explicit user acceptance of R2",
		findingIds: ["R2"],
		now: 4,
	});
	assert.equal(ledger.find((item) => item.id === "R2")?.disposition, "deferred");
	assert.equal(ledger.find((item) => item.id === "R4")?.disposition, "open");
	assert.equal(hasUnaccountedBlockingFindings(ledger, changeKey), true);
});

test("R9: acceptance syntax treats hostile ids as exact tokens, never prose or patterns", () => {
	const changeKey = "change-a";
	const ids = ["settle", "R2", "R20", "r2", "R2.*", "R2,R3", "R2--R3"];
	let ledger = mergeReviewFindings([], {
		status: "blocked",
		findings: ids.map((id) => finding(id)),
	}, { changeKey, revision: "rev-1", now: 1 });
	const openIds = () => ledger.filter((item) => item.disposition === "open").map((item) => item.id).sort();
	// Ordinary words, regex/glob patterns, prefix matches and prose id mentions
	// inside an override reason must not accept anything.
	for (const reason of [
		"settle anyway",
		"R2 R20 r2 R2.* R2,R3 R2--R3",
		"leave R2 settle R2.* open and settle",
		"accept findings for settle and R2 please",
	]) {
		ledger = acceptReviewFindingsByUser(ledger, changeKey, { reason, now: 2 });
		assert.deepEqual(openIds(), [...ids].sort(), `prose reason ${JSON.stringify(reason)} accepted a finding`);
		assert.equal(hasUnaccountedBlockingFindings(ledger, changeKey), true);
	}
	// Exact explicit tokens accept only the exact ids listed, case-sensitively.
	ledger = acceptReviewFindingsByUser(ledger, changeKey, {
		reason: "--accept-findings R2 settle -- accept R2 and ordinary word settle",
		now: 3,
	});
	assert.deepEqual(
		ledger.filter((item) => item.disposition === "deferred").map((item) => item.id).sort(),
		["R2", "settle"],
	);
	assert.ok(openIds().includes("R20"));
	assert.ok(openIds().includes("r2"));
	assert.ok(openIds().includes("R2.*"));
	// Regex/glob-looking and punctuation ids are matched literally, not as patterns.
	ledger = acceptReviewFindingsByUser(ledger, changeKey, {
		reason: "--accept-findings R2.* R2,R3 R2--R3 -- accept exact hostile ids",
		now: 4,
	});
	assert.ok(!openIds().includes("R2.*"));
	assert.ok(!openIds().includes("R2,R3"));
	assert.ok(!openIds().includes("R2--R3"));
	assert.deepEqual(openIds(), ["R20", "r2"]);
	// Lowercase r2 does not match uppercase R2; listing r2 accepts only r2.
	ledger = acceptReviewFindingsByUser(ledger, changeKey, {
		reason: "--accept-findings r2 -- accept lowercase id only",
		now: 5,
	});
	assert.deepEqual(openIds(), ["R20"]);
	assert.equal(hasUnaccountedBlockingFindings(ledger, changeKey), true);
});

test("R9: unsupported fix/deferred dispositions remain blocking and unrelated changes are isolated", () => {
	const changeKey = "change-a";
	let ledger = mergeReviewFindings([], {
		status: "blocked",
		findings: [finding("R2"), finding("R3")],
	}, { changeKey, revision: "rev-1", now: 1 });
	ledger = mergeReviewFindings(ledger, {
		status: "ok",
		findings: [
			finding("R2", { disposition: "fixed" }),
			finding("R3", { disposition: "deferred", supportingEvidence: "model chose to defer" }),
		],
	}, { changeKey, revision: "rev-2", now: 2 });
	assert.equal(hasUnaccountedBlockingFindings(ledger, changeKey), true);
	assert.equal(hasUnaccountedBlockingFindings(ledger, "change-b"), false);
});

test("R9: persistence restores ledger across restart and distinguishes legacy records", () => {
	const key = "change-a";
	const ledger = mergeReviewFindings([], {
		status: "blocked",
		findings: [finding("R2")],
	}, { changeKey: key, revision: "rev-1", now: 1 });
	const persisted = { type: "custom", customType: REVIEW_FINDINGS_ENTRY_TYPE, data: serializeReviewFindings(key, ledger) };
	const restored = restoreReviewFindings([persisted], key);
	assert.equal(restored.length, 1);
	assert.equal(restored[0]?.id, "R2");
	assert.equal(hasUnaccountedBlockingFindings(restored, key), true);
	// Legacy ok record with no evidence is not promoted to verified clean.
	const legacy = restoreReviewFindings([{
		type: "custom",
		customType: "subagent-review-result",
		data: { id: "old-run", reportStatus: "ok", summary: "looked fine" },
	}], key);
	assert.equal(legacy.length, 1);
	assert.equal(legacy[0]?.legacy, true);
	assert.equal(hasUnaccountedBlockingFindings(legacy, key), true);
});

test("R9: orchestrator settlement stays blocked until findings are accounted for", () => {
	const state = createDelegationState();
	const config = { ...DEFAULT_DELEGATION_CONFIG, mode: "enforce" as const };
	const cwd = "/tmp/review-continuity-change";
	state.reviewChangeKey = reviewChangeKey(cwd);
	state.mutatedFilesThisTurn = true;
	state.reviewRequired = true;
	state.reviewVerified = false;
	state.dirtyReviewFiles.add("src/a.ts");

	const base = { runId: "r1", status: "completed" as const, role: "reviewer", cwd, startedAt: 1, finishedAt: 2 };
	recordChildSettled(state, config, {
		...base,
		report: { status: "blocked", summary: "findings", findings: [finding("R2"), finding("R3"), finding("R4")] },
	});
	assert.ok(evaluateCompletionGate(state, config).pending.includes("code-review"));
	// New head: second review passes but omits the earlier findings.
	recordChildSettled(state, config, {
		...base,
		runId: "r2",
		startedAt: 3,
		finishedAt: 4,
		report: { status: "ok", summary: "Looks good", findings: [] },
	}, null, cwd);
	assert.ok(evaluateCompletionGate(state, config).pending.includes("code-review"));
	// Explanations close the loop without an extra review.
	recordChildSettled(state, config, {
		...base,
		runId: "r3",
		startedAt: 5,
		finishedAt: 6,
		report: {
			status: "ok",
			summary: "Verified on new head",
			findings: [
				finding("R2", { disposition: "fixed", supportingEvidence: "unit tests passed", revision: "head-2" }),
				finding("R3", { disposition: "fixed", supportingEvidence: "regression test passed", revision: "head-2" }),
				finding("R4", { disposition: "fixed", supportingEvidence: "integration test passed", revision: "head-2" }),
			],
		},
	}, null, cwd);
	assert.equal(evaluateCompletionGate(state, config).pending.includes("code-review"), false);
	clearDirtyState(state);
	assert.equal(hasUnaccountedBlockingFindings(state.reviewFindings, state.reviewChangeKey), false);
});


test("R9: duplicate delivery is idempotent, invalid fix evidence stays open, and new review-result records are not legacy", () => {
	const key = "change-a";
	const blocked = {
		status: "blocked",
		findings: [finding("R2")],
	};
	let ledger = mergeReviewFindings([], blocked, { changeKey: key, revision: "rev-1", now: 1, runId: "r1" });
	ledger = mergeReviewFindings(ledger, blocked, { changeKey: key, revision: "rev-1", now: 2, runId: "r1" });
	assert.equal(ledger.length, 1);
	ledger = mergeReviewFindings(ledger, {
		status: "ok",
		findings: [finding("R2", { disposition: "fixed", supportingEvidence: "tests pass", revision: "rev-2" })],
	}, { changeKey: key, revision: "rev-2", now: 3, runId: "r2" });
	assert.equal(ledger[0]?.disposition, "fixed");
	// Replaying the old blocked revision cannot reopen the fixed finding.
	ledger = mergeReviewFindings(ledger, blocked, { changeKey: key, revision: "rev-1", now: 4, runId: "r1" });
	assert.equal(ledger[0]?.disposition, "fixed");
	// A later review that omits supporting evidence cannot mark it fixed/disproved/deferred.
	ledger = mergeReviewFindings(ledger, {
		status: "ok",
		findings: [finding("R2", { disposition: "fixed", supportingEvidence: "", revision: "rev-3" })],
	}, { changeKey: key, revision: "rev-3", now: 5, runId: "r3" });
	assert.equal(ledger[0]?.disposition, "open");
	assert.equal(ledger[0]?.evidence, "original evidence for R2");
	// Persisted fixed evidence without support is invalidated on restore.
	const fixedLedger = mergeReviewFindings([], {
		status: "ok",
		findings: [finding("R2", { disposition: "fixed", supportingEvidence: "tests pass", revision: "rev-2" })],
	}, { changeKey: key, revision: "rev-2", now: 1 }).map((record) => {
		const { supportingEvidence: _dropped, ...withoutEvidence } = record;
		return { ...withoutEvidence, disposition: "fixed" as const };
	});
	const restored = restoreReviewFindings([{
		type: "custom",
		customType: REVIEW_FINDINGS_ENTRY_TYPE,
		data: serializeReviewFindings(key, fixedLedger),
	}], key);
	assert.equal(restored[0]?.disposition, "open");
	// New review-result entries with findings evidence are not legacy records.
	const cleanNew = restoreReviewFindings([{
		type: "custom",
		customType: "subagent-review-result",
		data: { id: "r-new", reportStatus: "ok", summary: "clean", findings: [], changeKey: key, revision: "rev-2" },
	}], key);
	assert.deepEqual(cleanNew, []);
	const older = restoreReviewFindings([{
		type: "custom",
		customType: "subagent-review-result",
		data: { id: "r-old", reportStatus: "ok", summary: "looked fine" },
	}], key);
	assert.equal(older[0]?.legacy, true);
});

test("R9: a review of an unrelated change is recorded but does not block the active change", () => {
	const state = createDelegationState();
	const config = { ...DEFAULT_DELEGATION_CONFIG, mode: "enforce" as const };
	const cwdA = "/tmp/review-change-a";
	const cwdB = "/tmp/review-change-b";
	const keyA = reviewChangeKey(cwdA);
	state.reviewChangeKey = keyA;
	state.mutatedFilesThisTurn = true;
	state.reviewRequired = true;
	state.reviewVerified = true;
	state.dirtyReviewFiles.add("src/a.ts");
	recordChildSettled(state, config, {
		runId: "r-b",
		status: "completed",
		role: "reviewer",
		cwd: cwdB,
		startedAt: 1,
		finishedAt: 2,
		report: { status: "blocked", findings: [finding("R2")] },
	}, null, cwdA);
	assert.equal(hasUnaccountedBlockingFindings(state.reviewFindings, keyA), false);
	assert.equal(hasUnaccountedBlockingFindings(state.reviewFindings, reviewChangeKey(cwdB)), true);
	const gate = evaluateCompletionGate(state, config);
	assert.equal(gate.pending.includes("code-review"), false);
});


test("R9: a mixed blocked report keeps textual unresolved blockers beside structured findings", () => {
	const changeKey = "change-mixed";
	const ledger = mergeReviewFindings([], {
		status: "blocked",
		findings: [
			finding("R2", { disposition: "fixed", supportingEvidence: "verified by tests", revision: "rev-2" }),
		],
		unresolved: ["New textual blocker still present"],
	}, { changeKey, revision: "rev-2", now: 1 });
	assert.equal(ledger.find((item) => item.id === "R2")?.disposition, "fixed");
	assert.ok(
		ledger.some((item) => item.disposition === "open" && /New textual blocker still present/.test(item.summary)),
		"a new textual blocker must not be dropped because the report also contains structured findings",
	);
	assert.equal(hasUnaccountedBlockingFindings(ledger, changeKey), true);
});

test("R9: empty or older snapshots cannot erase findings when restoring from the branch", () => {
	const key = "change-restore";
	const full = mergeReviewFindings([], {
		status: "blocked",
		findings: [finding("R2")],
	}, { changeKey: key, revision: "rev-1", now: 1 });
	const fixed = mergeReviewFindings(full, {
		status: "ok",
		findings: [finding("R2", { disposition: "fixed", supportingEvidence: "tests pass", revision: "rev-2" })],
	}, { changeKey: key, revision: "rev-2", now: 2 });
	const entry = (findings: typeof full) => ({
		type: "custom",
		customType: REVIEW_FINDINGS_ENTRY_TYPE,
		data: serializeReviewFindings(key, findings),
	});
	// A later snapshot that omits every finding (for example an empty write from
	// a session that did not track the dirty diff) must not erase history.
	const withEmpty = restoreReviewFindings([entry(full), entry([])], key);
	assert.equal(withEmpty.length, 1);
	assert.equal(withEmpty[0]?.id, "R2");
	assert.equal(withEmpty[0]?.disposition, "open");
	// A later update advances disposition while preserving original evidence/revision.
	const restored = restoreReviewFindings([entry(full), entry([]), entry(fixed)], key);
	assert.equal(restored.length, 1);
	assert.equal(restored[0]?.disposition, "fixed");
	assert.equal(restored[0]?.evidence, "original evidence for R2");
	assert.equal(restored[0]?.revision, "rev-1");
});

test("R9: a blocked review of a pre-existing diff is recorded without session dirty tracking", () => {
	const state = createDelegationState();
	const config = { ...DEFAULT_DELEGATION_CONFIG, mode: "enforce" as const };
	const cwd = "/tmp/review-preexisting-change";
	state.reviewChangeKey = reviewChangeKey(cwd);
	assert.equal(state.dirtyReviewFiles.size, 0);
	recordChildSettled(state, config, {
		runId: "rev-preexisting",
		status: "completed",
		role: "reviewer",
		cwd,
		startedAt: 100,
		finishedAt: 110,
		report: {
			status: "blocked",
			summary: "Pre-existing bug",
			findings: [finding("R2")],
		},
	}, null, cwd);
	assert.equal(
		state.reviewFindings.some((item) => item.id === "R2" && item.changeKey === state.reviewChangeKey),
		true,
		"review findings must be recorded for the change even when this session did not edit the diff",
	);
	assert.ok(evaluateCompletionGate(state, config).pending.includes("code-review"));
});

test("R9: missing report revision falls back to the change revision or run id, never a timestamp", () => {
	const state = createDelegationState();
	const config = { ...DEFAULT_DELEGATION_CONFIG, mode: "enforce" as const };
	const cwd = "/tmp/review-revision-fallback";
	state.reviewChangeKey = reviewChangeKey(cwd);
	recordChildSettled(state, config, {
		runId: "rev-run-1",
		status: "completed",
		role: "reviewer",
		cwd,
		startedAt: 123456789,
		finishedAt: 123456799,
		report: { status: "blocked", summary: "Bug", unresolved: ["Null check"] },
	}, null, cwd);
	const record = state.reviewFindings[0];
	assert.ok(record);
	assert.notEqual(record.revision, "123456789");
	assert.equal(record.revision, "rev-run-1");
});

test("R9: branch changes refresh the active change key and reviews stay pinned to dispatch identity", async () => {
	const repo = await mkdtemp(path.join(tmpdir(), "review-continuity-git-"));
	try {
		const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, stdio: "ignore" });
		git("init");
		git("config", "user.email", "test@example.com");
		git("config", "user.name", "Test");
		await writeFile(path.join(repo, "a.ts"), "export const a = 1;\n");
		git("add", "a.ts");
		git("commit", "-m", "init");
		git("checkout", "-b", "branch-a");
		const keyA = reviewChangeKey(repo);
		const config = { ...DEFAULT_DELEGATION_CONFIG, mode: "enforce" as const };
		const state = createDelegationState();
		state.reviewChangeKey = keyA;
		// Dispatch a reviewer while on branch-a.
		recordRunStarted(state, {
			runId: "rev-on-branch-a",
			status: "running",
			role: "reviewer",
			cwd: repo,
			at: 1,
		});
		// The user switches branches before the reviewer settles.
		git("checkout", "-b", "branch-b");
		const keyB = reviewChangeKey(repo);
		assert.notEqual(keyA, keyB);
		recordChildSettled(state, config, {
			runId: "rev-on-branch-a",
			status: "completed",
			role: "reviewer",
			cwd: repo,
			startedAt: 2,
			finishedAt: 3,
			report: { status: "blocked", summary: "Branch A bug", findings: [finding("R2")] },
		}, null, repo);
		assert.equal(hasUnaccountedBlockingFindings(state.reviewFindings, keyA), true);
		assert.equal(state.reviewChangeKey, keyB, "active change identity must refresh on branch switch");
		assert.equal(hasUnaccountedBlockingFindings(state.reviewFindings, keyB), false);
		assert.equal(state.reviewFindingsBlocking, false, "old branch findings must not block the new branch");
		assert.equal(evaluateCompletionGate(state, config).pending.includes("code-review"), false);
	} finally {
		await rm(repo, { recursive: true, force: true });
	}
});

test("R9: the child report prompt requests structured findings and revision", () => {
	const prompt = buildChildTaskPrompt("Please review the change.");
	assert.match(prompt, /findings/);
	assert.match(prompt, /supportingEvidence/);
	assert.match(prompt, /revision/);
});

test("R9 security: restored legacy and versioned findings redact secrets and bound text in gate, prompt and snapshot", () => {
	const key = "change-secrets";
	const secret = "SYNTHETIC_REVIEW_LEDGER_SECRET_7c1a";
	const huge = "X".repeat(120_000);
	const legacyEntries = [
		{
			type: "custom",
			customType: "subagent-review-result",
			data: {
				id: `legacy-id password=${secret}`,
				reportStatus: "blocked",
				summary: `legacy summary password=${secret} ${huge}`,
				revision: `legacy-rev password=${secret} ${huge}`,
			},
		},
		{
			type: "custom",
			customType: "subagent-review-result",
			data: {
				id: "legacy-ok password=" + secret,
				reportStatus: "ok",
				summary: `legacy ok summary password=${secret}`,
				revision: `rev-ok password=${secret}`,
			},
		},
		{
			type: "custom",
			customType: REVIEW_FINDINGS_ENTRY_TYPE,
			data: {
				version: 1,
				changeKey: key,
				findings: [
					{
						id: "R2",
						changeKey: key,
						severity: "P1",
						summary: `versioned summary password=${secret} ${huge}`,
						evidence: `src/app.ts api_key="${secret}" ${huge}`,
						revision: `rev-2 password=${secret} ${huge}`,
						disposition: "open",
						supportingEvidence: `support password=${secret}`,
						firstSeenAt: 1,
						updatedAt: 2,
					},
				],
			},
		},
	];
	const baselineLegacy = restoreReviewFindings([legacyEntries[0]!], key);
	const baselineVersioned = restoreReviewFindings([legacyEntries[2]!], key);
	const legacyFinding = baselineLegacy.find((f) => f.legacy);
	assert.ok(legacyFinding, "legacy record restores");
	assert.equal(legacyFinding.legacy, true);
	assert.equal(legacyFinding.disposition, "open");
	assert.equal(hasUnaccountedBlockingFindings(baselineLegacy, key), true);
	const versioned = baselineVersioned.find((f) => f.id === "R2");
	assert.ok(versioned, "versioned finding keeps its stable id");
	assert.equal(versioned.severity, "P1");
	assert.equal(versioned.disposition, "open");

	const restored = restoreReviewFindings(legacyEntries, key);
	assert.equal(restored.some((f) => f.id === "R2"), true);
	assert.equal(hasUnaccountedBlockingFindings(restored, key), true);
	const serialized = JSON.stringify(serializeReviewFindings(key, restored));
	assert.equal(serialized.includes(secret), false, "reserialized snapshot must not leak secrets");
	assert.ok(serialized.length < 20_000, `snapshot must stay bounded (got ${serialized.length})`);
	for (const item of restored) {
		assert.ok(item.summary.length <= 4000, "restored summary is bounded");
		assert.ok(item.evidence.length <= 8000, "restored evidence is bounded");
		assert.ok(item.revision.length <= 1000, "restored revision is bounded");
		assert.equal(JSON.stringify(item).includes(secret), false, "restored record must not carry a secret");
	}
	// Raw snapshot input directly serialized is sanitized too.
	const rawSnapshot = serializeReviewFindings(key, [{
		id: "R9",
		changeKey: key,
		severity: "P1",
		summary: `raw snapshot password=${secret} ${huge}`,
		evidence: `raw evidence password=${secret}`,
		revision: `raw rev password=${secret}`,
		disposition: "open",
		firstSeenAt: 1,
		updatedAt: 2,
	}]);
	assert.equal(JSON.stringify(rawSnapshot).includes(secret), false);

	// Continuity prompt built from restored findings: no secret, bounded, still names id.
	const allOpenPrompt = formatReviewContinuityPrompt(restored.filter((f) => f.disposition === "open"), { maxChars: 1200 });
	assert.equal(allOpenPrompt.includes(secret), false, "continuity prompt must not leak secrets");
	assert.ok(allOpenPrompt.length <= 1200, "continuity prompt respects its bound");
	const prompt = formatReviewContinuityPrompt([versioned], { maxChars: 2500 });
	assert.equal(prompt.includes(secret), false, "continuity prompt must not leak secrets");
	assert.ok(prompt.length <= 2500, "continuity prompt respects its bound");
	assert.match(prompt, /R2/);
	// Direct formatter calls also sanitize hostile objects.
	const directPrompt = formatReviewContinuityPrompt([{
		id: "R2",
		severity: "P1",
		summary: `direct summary password=${secret}`,
		evidence: `direct evidence api_key="${secret}"`,
		revision: `direct rev password=${secret}`,
	}]);
	assert.equal(directPrompt.includes(secret), false);

	// Real settlement gate uses the restored, sanitized ledger.
	const state = createDelegationState();
	const config = { ...DEFAULT_DELEGATION_CONFIG, mode: "enforce" as const };
	state.reviewChangeKey = key;
	state.mutatedFilesThisTurn = true;
	state.reviewRequired = true;
	state.reviewVerified = false;
	state.reviewFindings = restored;
	const gate = evaluateCompletionGate(state, config);
	assert.equal(gate.pending.includes("code-review"), true);
	assert.equal(gate.reason.includes(secret), false, "gate message must not leak secrets");
	assert.ok(gate.reason.length < 4000, "gate message stays bounded");
	assert.match(gate.reason, /legacy/);
	assert.equal(hasUnaccountedBlockingFindings(restored, key), true);
	const versionedState = createDelegationState();
	versionedState.reviewChangeKey = key;
	versionedState.mutatedFilesThisTurn = true;
	versionedState.reviewRequired = true;
	versionedState.reviewVerified = false;
	versionedState.reviewFindings = baselineVersioned;
	const versionedGate = evaluateCompletionGate(versionedState, config);
	assert.equal(versionedGate.reason.includes(secret), false);
	assert.match(versionedGate.reason, /R2/);
});

test("R9 security: a blocking report fallback summary is redacted before gate notices", () => {
	const secret = "SYNTHETIC_REVIEW_SUMMARY_SECRET_4b2e";
	const state = createDelegationState();
	const config = { ...DEFAULT_DELEGATION_CONFIG, mode: "enforce" as const };
	state.reviewRequired = true;
	state.reviewChangeKey = "change-secret-summary";
	recordChildSettled(state, config, {
		runId: "rev-secret",
		status: "completed",
		role: "reviewer",
		cwd: "/tmp/review-secret-change",
		startedAt: 1,
		finishedAt: 2,
		report: {
			status: "blocked",
			summary: `blocked summary password=${secret}`,
			unresolved: [`unresolved api_key="${secret}"`],
		},
	}, null, "/tmp/review-secret-change");
	const serialized = JSON.stringify(state);
	assert.equal(serialized.includes(secret), false, "state summary must not retain secrets");
	const gate = evaluateCompletionGate(state, config);
	assert.equal(gate.reason.includes(secret), false, "gate reason must not leak secrets");
});

test("R9 security: colliding long finding ids stay distinct with their dispositions through serialize and restore", () => {
	const key = "change-long-ids";
	const prefix = "L".repeat(300);
	const openId = `${prefix}-open`;
	const fixedId = `${prefix}-fixed`;
	// Both ids exceed the id bound and share the first bounded characters.
	let ledger = mergeReviewFindings([], {
		status: "blocked",
		findings: [
			finding(openId, { severity: "P1", disposition: "open" }),
			finding(fixedId, {
				severity: "P1",
				disposition: "fixed",
				supportingEvidence: "regression test passed at rev-2",
				revision: "rev-2",
			}),
		],
	}, { changeKey: key, revision: "rev-2", now: 1 });
	assert.equal(ledger.length, 2, "colliding long ids must not collapse into one ledger record");
	assert.notEqual(ledger[0]?.id, ledger[1]?.id);
	assert.equal(ledger.filter((item) => item.disposition === "open").length, 1);
	assert.equal(ledger.filter((item) => item.disposition === "fixed").length, 1);
	assert.equal(hasUnaccountedBlockingFindings(ledger, key), true);

	const snapshot = serializeReviewFindings(key, ledger);
	assert.ok(snapshot.findings.every((item) => item.id.length <= 256 && !item.id.includes("L".repeat(10))), "transformed ids must be bounded and secret-free");
	const restored = restoreReviewFindings([{
		type: "custom",
		customType: REVIEW_FINDINGS_ENTRY_TYPE,
		data: snapshot,
	}], key);
	assert.equal(restored.length, 2);
	assert.deepEqual(restored.map((item) => item.id).sort(), ledger.map((item) => item.id).sort());
	assert.equal(restored.filter((item) => item.disposition === "open").length, 1);
	assert.equal(restored.filter((item) => item.disposition === "fixed").length, 1);
	assert.equal(hasUnaccountedBlockingFindings(restored, key), true);

	// Reloading the serialized snapshot again keeps the same stable ids.
	const reloaded = restoreReviewFindings([{
		type: "custom",
		customType: REVIEW_FINDINGS_ENTRY_TYPE,
		data: serializeReviewFindings(key, restored),
	}], key);
	assert.deepEqual(reloaded.map((item) => item.id).sort(), ledger.map((item) => item.id).sort());
	assert.equal(hasUnaccountedBlockingFindings(reloaded, key), true);

	// An ordinary id equal to the old truncated form stays distinct and cannot
	// replace the still-open long finding when it is marked fixed.
	const craftedTruncatedId = `${prefix.slice(0, 253)}...`;
	ledger = mergeReviewFindings(reloaded, {
		status: "ok",
		findings: [finding(craftedTruncatedId, {
			disposition: "fixed",
			supportingEvidence: "crafted ordinary id was verified",
			revision: "rev-3",
		})],
	}, { changeKey: key, revision: "rev-3", now: 2 });
	assert.equal(ledger.length, 3);
	assert.ok(ledger.some((item) => item.id === craftedTruncatedId), "ordinary id must be retained unchanged");
	assert.equal(ledger.find((item) => item.id === craftedTruncatedId)?.disposition, "fixed");
	assert.equal(ledger.filter((item) => item.disposition === "open").length, 1);
	assert.equal(hasUnaccountedBlockingFindings(ledger, key), true);
});

test("R9 security: secret finding ids do not collapse or alias crafted ordinary ids across restore and reload", () => {
	const key = "change-secret-ids";
	const secretA = "SYNTHETIC_REVIEW_ID_SECRET_A_71c3";
	const secretB = "SYNTHETIC_REVIEW_ID_SECRET_B_9e42";
	const idA = `finding password=${secretA}`;
	const idB = `finding password=${secretB}`;
	const redactedOrdinaryId = "finding password=[redacted]";
	let ledger = mergeReviewFindings([], {
		status: "blocked",
		findings: [
			finding(idA, { severity: "P1", disposition: "open", summary: "open secret finding A" }),
			finding(idB, {
				severity: "P1",
				disposition: "fixed",
				summary: "fixed secret finding B",
				supportingEvidence: "unit test passed at rev-2",
				revision: "rev-2",
			}),
			finding(redactedOrdinaryId, {
				severity: "P1",
				disposition: "open",
				summary: "ordinary redacted-shaped finding",
			}),
		],
	}, { changeKey: key, revision: "rev-2", now: 1 });
	assert.equal(ledger.length, 3, "distinct secret ids must not collapse to one redacted id");
	assert.equal(new Set(ledger.map((item) => item.id)).size, 3);
	assert.equal(ledger.some((item) => item.id === redactedOrdinaryId), true, "ordinary id must be retained");
	assert.equal(ledger.filter((item) => item.disposition === "open").length, 2);
	assert.equal(ledger.filter((item) => item.disposition === "fixed").length, 1);
	assert.equal(hasUnaccountedBlockingFindings(ledger, key), true);
	for (const item of ledger) {
		assert.equal(item.id.includes(secretA), false);
		assert.equal(item.id.includes(secretB), false);
		assert.ok(item.id.length <= 256);
	}

	const serialized = serializeReviewFindings(key, ledger);
	const serializedJson = JSON.stringify(serialized);
	assert.equal(serializedJson.includes(secretA), false);
	assert.equal(serializedJson.includes(secretB), false);
	const restored = restoreReviewFindings([{
		type: "custom",
		customType: REVIEW_FINDINGS_ENTRY_TYPE,
		data: serialized,
	}], key);
	assert.equal(restored.length, 3);
	assert.deepEqual(restored.map((item) => item.id).sort(), ledger.map((item) => item.id).sort());
	assert.equal(restored.filter((item) => item.disposition === "open").length, 2);
	assert.equal(restored.filter((item) => item.disposition === "fixed").length, 1);
	assert.equal(hasUnaccountedBlockingFindings(restored, key), true);

	// A later report naming the original raw secret id targets only that record,
	// not the crafted ordinary id or the other secret id.
	ledger = mergeReviewFindings(restored, {
		status: "ok",
		findings: [finding(idA, {
			severity: "P1",
			disposition: "fixed",
			summary: "open secret finding A",
			supportingEvidence: "verified at rev-3",
			revision: "rev-3",
		})],
	}, { changeKey: key, revision: "rev-3", now: 2 });
	assert.equal(ledger.length, 3);
	const fixedA = ledger.find((item) => item.id === restored.find((entry) => entry.summary === "open secret finding A")?.id);
	assert.equal(fixedA?.disposition, "fixed");
	assert.equal(ledger.find((item) => item.id === redactedOrdinaryId)?.disposition, "open");
	assert.equal(ledger.find((item) => item.id === restored.find((entry) => entry.summary === "fixed secret finding B")?.id)?.disposition, "fixed");
	assert.equal(ledger.filter((item) => item.disposition === "open").length, 1);
	assert.equal(hasUnaccountedBlockingFindings(ledger, key), true);
});

test("R9 security: valid ordinary finding ids are retained unchanged through serialize and restore", () => {
	const key = "change-ordinary-ids";
	const ids = ["R2", "finding-42", "finding with spaces", "F-0123456789ab", "id/with:punct.*", "x".repeat(256)];
	const ledger = mergeReviewFindings([], {
		status: "blocked",
		findings: ids.map((id) => finding(id)),
	}, { changeKey: key, revision: "rev-1", now: 1 });
	assert.deepEqual(ledger.map((item) => item.id).sort(), [...ids].sort());
	const restored = restoreReviewFindings([{
		type: "custom",
		customType: REVIEW_FINDINGS_ENTRY_TYPE,
		data: serializeReviewFindings(key, ledger),
	}], key);
	assert.deepEqual(restored.map((item) => item.id).sort(), [...ids].sort());
	assert.equal(hasUnaccountedBlockingFindings(restored, key), true);
});

test("R9: a fresh review reopens a fixed finding while preserving the original revision; replay cannot", () => {
	const key = "change-reopen";
	const roundTrip = (ledger: ReturnType<typeof mergeReviewFindings>) => restoreReviewFindings([{
		type: "custom",
		customType: REVIEW_FINDINGS_ENTRY_TYPE,
		data: serializeReviewFindings(key, ledger),
	}], key);
	const blockedReport = {
		status: "blocked" as const,
		findings: [finding("R2", { revision: "rev-1", evidence: "original evidence for R2" })],
	};
	let ledger = mergeReviewFindings([], blockedReport, {
		changeKey: key,
		revision: "rev-1",
		now: 1,
		runId: "review-r1",
	});
	ledger = roundTrip(ledger);
	ledger = mergeReviewFindings(ledger, {
		status: "ok",
		findings: [finding("R2", {
			disposition: "fixed",
			supportingEvidence: "regression test passed at rev-2",
			revision: "rev-1",
			evidence: "original evidence for R2",
		})],
	}, { changeKey: key, revision: "rev-2", now: 2, runId: "review-r2" });
	assert.equal(ledger[0]?.disposition, "fixed");
	assert.equal(ledger[0]?.revision, "rev-1");
	ledger = roundTrip(ledger);

	// Replaying the original blocked report (same run id) after persistence
	// cannot reopen the fixed record.
	ledger = mergeReviewFindings(ledger, blockedReport, {
		changeKey: key,
		revision: "rev-1",
		now: 3,
		runId: "review-r1",
	});
	assert.equal(ledger[0]?.disposition, "fixed", "replayed earlier review must not reopen a fixed finding");
	assert.equal(ledger[0]?.revision, "rev-1");

	// A genuinely fresh review run that follows the contract (original finding
	// revision preserved and explicit open) does reopen the finding.
	ledger = mergeReviewFindings(ledger, blockedReport, {
		changeKey: key,
		revision: "rev-3",
		now: 4,
		runId: "review-r3",
	});
	assert.equal(ledger[0]?.disposition, "open", "fresh review must reopen the fixed finding");
	assert.equal(ledger[0]?.revision, "rev-1", "original finding revision must be preserved");
	assert.equal(ledger[0]?.evidence, "original evidence for R2", "original evidence must be preserved");
	assert.equal(ledger[0]?.supportingEvidence, undefined, "stale fix evidence must be cleared on reopen");
	assert.equal(hasUnaccountedBlockingFindings(ledger, key), true);

	// Replaying the earlier fix report after a reopen cannot re-close it, even
	// after the reopened ledger has been persisted and restored.
	ledger = roundTrip(ledger);
	ledger = mergeReviewFindings(ledger, {
		status: "ok",
		findings: [finding("R2", {
			disposition: "fixed",
			supportingEvidence: "regression test passed at rev-2",
			revision: "rev-1",
		})],
	}, { changeKey: key, revision: "rev-2", now: 5, runId: "review-r2" });
	assert.equal(ledger[0]?.disposition, "open", "replayed fix report must not re-close a reopened finding");
	assert.equal(ledger[0]?.revision, "rev-1");

	// A later fresh review closes it; replaying the earlier open report after
	// another persistence round trip still cannot reopen it.
	ledger = mergeReviewFindings(ledger, {
		status: "ok",
		findings: [finding("R2", {
			disposition: "fixed",
			supportingEvidence: "regression test passed at rev-4",
			revision: "rev-1",
		})],
	}, { changeKey: key, revision: "rev-4", now: 6, runId: "review-r4" });
	assert.equal(ledger[0]?.disposition, "fixed");
	ledger = roundTrip(ledger);
	ledger = mergeReviewFindings(ledger, blockedReport, {
		changeKey: key,
		revision: "rev-3",
		now: 7,
		runId: "review-r3",
	});
	assert.equal(ledger[0]?.disposition, "fixed", "replayed open report must not reopen after persistence");
	assert.equal(ledger[0]?.revision, "rev-1");
});

test("R9: fresh review revision can reopen without a run id while preserving original revision", () => {
	const key = "change-reopen-revision";
	let ledger = mergeReviewFindings([], {
		status: "blocked",
		findings: [finding("R2", { revision: "rev-1" })],
	}, { changeKey: key, revision: "rev-1", now: 1 });
	ledger = mergeReviewFindings(ledger, {
		status: "ok",
		findings: [finding("R2", {
			disposition: "fixed",
			supportingEvidence: "verified at rev-2",
			revision: "rev-1",
		})],
	}, { changeKey: key, revision: "rev-2", now: 2 });
	assert.equal(ledger[0]?.disposition, "fixed");
	// Same report revision replay cannot reopen.
	ledger = mergeReviewFindings(ledger, {
		status: "blocked",
		findings: [finding("R2", { revision: "rev-1" })],
	}, { changeKey: key, revision: "rev-2", now: 3 });
	assert.equal(ledger[0]?.disposition, "fixed");
	// New report revision explicitly reporting open reopens with original revision.
	ledger = mergeReviewFindings(ledger, {
		status: "blocked",
		findings: [finding("R2", { revision: "rev-1" })],
	}, { changeKey: key, revision: "rev-3", now: 4 });
	assert.equal(ledger[0]?.disposition, "open");
	assert.equal(ledger[0]?.revision, "rev-1");
	assert.equal(ledger[0]?.evidence, "original evidence for R2");
});


test("R9: legacy deferred snapshots require renewed explicit acceptance provenance", () => {
	const key = "change-legacy-deferred";
	const deferredRecord = {
		id: "R2",
		changeKey: key,
		severity: "P1",
		summary: "R2 is broken",
		evidence: "original evidence for R2",
		revision: "rev-1",
		disposition: "deferred",
		supportingEvidence: "explicit user acceptance of R2",
		acceptedBy: "user",
		firstSeenAt: 1,
		updatedAt: 2,
	};
	for (const data of [
		{ version: 1, changeKey: key, findings: [deferredRecord] },
		{ changeKey: key, findings: [deferredRecord] },
	]) {
		const restored = restoreReviewFindings([{
			type: "custom",
			customType: REVIEW_FINDINGS_ENTRY_TYPE,
			data,
		}], key);
		assert.equal(restored[0]?.disposition, "open", "ambiguous legacy deferred label must renew");
		assert.equal(restored[0]?.acceptedBy, undefined);
		assert.equal(restored[0]?.supportingEvidence, undefined);
		assert.equal(hasUnaccountedBlockingFindings(restored, key), true);
	}
	const legacyRestored = restoreReviewFindings([{
		type: "custom",
		customType: REVIEW_FINDINGS_ENTRY_TYPE,
		data: { version: 1, changeKey: key, findings: [deferredRecord] },
	}], key);
	const renewed = acceptReviewFindingsByUser(legacyRestored, key, {
		reason: "--accept-findings R2 -- renewed explicit acceptance",
		now: 5,
	});
	assert.equal(renewed[0]?.disposition, "deferred");
	assert.equal(renewed[0]?.acceptedBy, "user");
	assert.equal(renewed[0]?.acceptanceProvenance, "explicit-user-acceptance");
	const serialized = serializeReviewFindings(key, renewed);
	assert.equal(serialized.version, REVIEW_FINDINGS_VERSION);
	assert.equal(serialized.version, 2);
	const roundTrip = restoreReviewFindings([{
		type: "custom",
		customType: REVIEW_FINDINGS_ENTRY_TYPE,
		data: serialized,
	}], key);
	assert.equal(roundTrip[0]?.disposition, "deferred");
	assert.equal(roundTrip[0]?.acceptedBy, "user");
	assert.match(roundTrip[0]?.supportingEvidence ?? "", /renewed explicit acceptance/);
	// A persisted deferred label without current explicit provenance is not trusted.
	const forgedData = {
		...serialized,
		findings: serialized.findings.map((record) => {
			const { acceptanceProvenance: _dropped, ...rest } = record;
			return rest;
		}),
	};
	const forged = restoreReviewFindings([{
		type: "custom",
		customType: REVIEW_FINDINGS_ENTRY_TYPE,
		data: forgedData,
	}], key);
	assert.equal(forged[0]?.disposition, "open");
	assert.equal(forged[0]?.acceptedBy, undefined);
	assert.equal(hasUnaccountedBlockingFindings(forged, key), true);
});

test("R9: same-report duplicate finding ids preserve strongest severity and conflicting dispositions stay open", () => {
	const key = "change-duplicate-ids";
	const report = {
		status: "blocked",
		findings: [
			finding("R2", { severity: "P3" }),
			finding("R2", { severity: "P1" }),
		],
	};
	const ledger = mergeReviewFindings([], report, {
		changeKey: key,
		revision: "rev-1",
		now: 1,
		runId: "run-duplicate-ids",
	});
	assert.equal(ledger.length, 1);
	assert.equal(ledger[0]?.severity, "P1", "later blocking severity must not be dropped as replay");
	assert.equal(ledger[0]?.disposition, "open");
	assert.equal(hasUnaccountedBlockingFindings(ledger, key), true);
	// Duplicate delivery of the same report remains idempotent.
	const replayed = mergeReviewFindings(ledger, report, {
		changeKey: key,
		revision: "rev-1",
		now: 2,
		runId: "run-duplicate-ids",
	});
	assert.equal(replayed.length, 1);
	assert.equal(replayed[0]?.severity, "P1");
	assert.equal(replayed[0]?.evidence, "original evidence for R2");
	// Conflicting dispositions within one report stay conservatively open.
	const conflicting = mergeReviewFindings([], {
		status: "ok",
		findings: [
			finding("R3", { disposition: "fixed", supportingEvidence: "tests pass", revision: "rev-2" }),
			finding("R3", { disposition: "open", revision: "rev-2" }),
		],
	}, {
		changeKey: key,
		revision: "rev-2",
		now: 3,
		runId: "run-conflicting-ids",
	});
	assert.equal(conflicting.find((item) => item.id === "R3")?.disposition, "open");
	assert.equal(hasUnaccountedBlockingFindings(conflicting, key), true);
});

test("R9: branch switch during reviewer settlement restores destination persisted blockers", async () => {
	const repo = await mkdtemp(path.join(tmpdir(), "review-continuity-destination-"));
	try {
		const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, stdio: "ignore" });
		git("init");
		git("config", "user.email", "test@example.com");
		git("config", "user.name", "Test");
		await writeFile(path.join(repo, "a.ts"), "export const a = 1;\n");
		git("add", "a.ts");
		git("commit", "-m", "init");
		git("checkout", "-b", "branch-a");
		const keyA = reviewChangeKey(repo);
		git("checkout", "-b", "branch-b");
		const keyB = reviewChangeKey(repo);
		assert.notEqual(keyA, keyB);
		const persistedB = mergeReviewFindings([], {
			status: "blocked",
			findings: [finding("B1", { revision: "b-rev" })],
		}, { changeKey: keyB, revision: "b-rev", now: 10, runId: "run-b" });
		const destinationEntry = {
			type: "custom",
			customType: REVIEW_FINDINGS_ENTRY_TYPE,
			data: serializeReviewFindings(keyB, persistedB),
		};
		git("checkout", "branch-a");
		const config = { ...DEFAULT_DELEGATION_CONFIG, mode: "enforce" as const };
		const state = createDelegationState();
		state.reviewChangeKey = keyA;
		recordRunStarted(state, {
			runId: "rev-on-branch-a",
			status: "running",
			role: "reviewer",
			cwd: repo,
			at: 1,
		});
		git("checkout", "branch-b");
		recordChildSettled(state, config, {
			runId: "rev-on-branch-a",
			status: "completed",
			role: "reviewer",
			cwd: repo,
			startedAt: 2,
			finishedAt: 3,
			report: { status: "blocked", summary: "Branch A bug", findings: [finding("A1")] },
		}, null, repo, { branchEntries: [destinationEntry] });
		assert.equal(state.reviewChangeKey, keyB, "active change identity refreshes to destination");
		assert.equal(
			state.reviewFindings.some((item) => item.id === "B1" && item.changeKey === keyB),
			true,
			"destination branch persisted blockers must be restored on settlement",
		);
		assert.equal(hasUnaccountedBlockingFindings(state.reviewFindings, keyB), true);
		assert.equal(hasUnaccountedBlockingFindings(state.reviewFindings, keyA), true);
		assert.equal(state.reviewFindingsBlocking, true);
		assert.ok(evaluateCompletionGate(state, config).pending.includes("code-review"));
	} finally {
		await rm(repo, { recursive: true, force: true });
	}
});

test("R9: replayed reviewer settlement after a branch switch cannot alter the destination branch", async () => {
	const repo = await mkdtemp(path.join(tmpdir(), "review-continuity-replay-"));
	try {
		const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, stdio: "ignore" });
		git("init");
		git("config", "user.email", "test@example.com");
		git("config", "user.name", "Test");
		await writeFile(path.join(repo, "a.ts"), "export const a = 1;\n");
		git("add", "a.ts");
		git("commit", "-m", "init");
		git("checkout", "-b", "branch-a");
		const keyA = reviewChangeKey(repo);
		git("checkout", "-b", "branch-b");
		const keyB = reviewChangeKey(repo);
		assert.notEqual(keyA, keyB);
		const config = { ...DEFAULT_DELEGATION_CONFIG, mode: "enforce" as const };
		const state = createDelegationState();
		state.reviewChangeKey = keyA;
		const seededA = mergeReviewFindings([], {
			status: "blocked",
			findings: [finding("R2", { evidence: "branch A evidence" })],
		}, { changeKey: keyA, revision: "rev-a1", now: 10, runId: "run-a-open" });
		state.reviewFindings = mergeReviewFindings(seededA, {
			status: "blocked",
			findings: [finding("R2", { evidence: "branch B evidence" })],
		}, { changeKey: keyB, revision: "rev-b1", now: 11, runId: "run-b-open" });

		git("checkout", "branch-a");
		recordRunStarted(state, {
			runId: "rev-fix-a",
			status: "running",
			role: "reviewer",
			cwd: repo,
			at: 20,
		});
		const settlement = {
			runId: "rev-fix-a",
			status: "completed" as const,
			role: "reviewer",
			cwd: repo,
			startedAt: 21,
			finishedAt: 22,
			report: {
				status: "ok",
				summary: "fixed branch A",
				revision: "rev-a2",
				findings: [finding("R2", {
					disposition: "fixed",
					supportingEvidence: "regression test passes",
					revision: "rev-a2",
				})],
			},
		};
		git("checkout", "branch-b");
		recordChildSettled(state, config, settlement, null, repo);
		assert.equal(hasUnaccountedBlockingFindings(state.reviewFindings, keyA), false);
		assert.equal(hasUnaccountedBlockingFindings(state.reviewFindings, keyB), true);

		// Duplicate delivery of the branch-A settlement after the switch must be
		// rejected before it can apply branch A's fix to branch B's same-id finding.
		recordChildSettled(state, config, settlement, null, repo);
		const branchB = state.reviewFindings.find(
			(item) => item.changeKey === keyB && item.id === "R2",
		);
		assert.equal(branchB?.disposition, "open");
		assert.equal(branchB?.evidence, "branch B evidence");
		assert.equal(branchB?.updatedAt, 11);
		assert.equal(hasUnaccountedBlockingFindings(state.reviewFindings, keyB), true);
	} finally {
		await rm(repo, { recursive: true, force: true });
	}
});

test("R9: evidenced remediation restores review verification above threshold when no blockers remain", () => {
	const config = { ...DEFAULT_DELEGATION_CONFIG, mode: "enforce" as const };
	const cwd = "/tmp/review-remediate-threshold";
	const key = reviewChangeKey(cwd);
	const state = createDelegationState();
	state.reviewChangeKey = key;
	state.reviewRequired = true;
	state.reviewVerified = false;
	state.dirtyReviewFiles.add("src/app.ts");
	state.lastReviewEditAt = 100;
	state.reviewFindings = mergeReviewFindings([], {
		status: "blocked",
		findings: [finding("R2")],
	}, { changeKey: key, revision: "rev-1", now: 1, runId: "run-blocked" });
	state.reviewFindingsBlocking = true;
	const priorSnapshot = {
		type: "custom",
		customType: REVIEW_FINDINGS_ENTRY_TYPE,
		data: serializeReviewFindings(key, state.reviewFindings),
	};
	recordChildSettled(state, config, {
		runId: "run-remediate",
		status: "completed",
		role: "reviewer",
		cwd,
		startedAt: 200,
		finishedAt: 210,
		report: {
			status: "ok",
			summary: "fixed",
			revision: "rev-2",
			findings: [finding("R2", {
				disposition: "fixed",
				supportingEvidence: "regression test passes",
				revision: "rev-2",
			})],
		},
	}, null, cwd, { branchEntries: [priorSnapshot] });
	assert.equal(hasUnaccountedBlockingFindings(state.reviewFindings, key), false);
	assert.equal(state.reviewFindingsBlocking, false);
	assert.equal(state.reviewVerified, true, "successful evidenced remediation must restore verification");
	assert.deepEqual(evaluateCompletionGate(state, config).pending, []);
});

const candidateGit = (repo: string, ...args: string[]) =>
	execFileSync("git", args, { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

async function createCandidateRepo(repo: string) {
	await mkdir(repo, { recursive: true });
	candidateGit(repo, "init", "-q");
	candidateGit(repo, "config", "user.email", "test@example.com");
	candidateGit(repo, "config", "user.name", "Test");
	await writeFile(path.join(repo, "base.txt"), "base\n");
	await writeFile(path.join(repo, "staged.txt"), "old\n");
	await writeFile(path.join(repo, "worktree-delete.txt"), "gone\n");
	await writeFile(path.join(repo, "staged-delete.txt"), "remove\n");
	await writeFile(path.join(repo, "exec.sh"), "#!/bin/sh\necho old\n");
	await symlink("base.txt", path.join(repo, "link-base"));
	candidateGit(repo, "add", ".");
	candidateGit(repo, "commit", "-qm", "base");
	const base = candidateGit(repo, "rev-parse", "HEAD");
	await writeFile(path.join(repo, "head.txt"), "head\n");
	candidateGit(repo, "add", "head.txt");
	candidateGit(repo, "commit", "-qm", "head");
	const head = candidateGit(repo, "rev-parse", "HEAD");
	await writeFile(path.join(repo, "staged.txt"), "staged\n");
	candidateGit(repo, "add", "staged.txt");
	await writeFile(path.join(repo, "staged.txt"), "working\n");
	await rm(path.join(repo, "worktree-delete.txt"));
	candidateGit(repo, "rm", "-q", "staged-delete.txt");
	await chmod(path.join(repo, "exec.sh"), 0o755);
	candidateGit(repo, "add", "exec.sh");
	const binary = Buffer.from([0, 1, 2, 255, 10, 13]);
	await writeFile(path.join(repo, "new.bin"), binary);
	await writeFile(path.join(repo, "new-tool.sh"), "#!/bin/sh\n");
	await chmod(path.join(repo, "new-tool.sh"), 0o755);
	await symlink("staged.txt", path.join(repo, "new-link"));
	return { base, head, binary };
}

test("R1: candidate identity binds staged/unstaged/untracked bytes, modes, links, deletions and base/policy", async () => {
	const repo = await mkdtemp(path.join(tmpdir(), "candidate-identity-"));
	try {
		const { base, head, binary } = await createCandidateRepo(repo);
		const snapshot = captureCandidate(repo, base, "policy-v1");
		assert.deepEqual(Object.keys(snapshot).sort(), ["base", "head", "id", "index", "policyDigest", "version", "worktree"]);
		assert.equal(snapshot.version, 1);
		assert.equal(snapshot.base, base);
		assert.equal(snapshot.head, head);
		assert.equal(snapshot.policyDigest, "policy-v1");
		assert.match(snapshot.id, /^[0-9a-f]{64}$/);
		const indexRecord = (p: string) => snapshot.index.find((record) => record.path === p);
		const worktreeRecord = (p: string) => snapshot.worktree.find((record) => record.path === p);
		const bytes = (record: { data?: string } | undefined) =>
			Buffer.from(record?.data ?? "", "base64");

		assert.equal(snapshot.index.some((record) => record.path === "base.txt"), false);
		assert.equal(snapshot.worktree.some((record) => record.path === "base.txt"), false);
		assert.ok(snapshot.index.every((record) => record.layer === "index"));
		assert.ok(snapshot.worktree.every((record) => record.layer === "worktree"));

		const staged = indexRecord("staged.txt");
		assert.equal(staged?.kind, "file");
		assert.equal(staged?.mode, "100644");
		assert.equal(bytes(staged).toString(), "staged\n");
		const working = worktreeRecord("staged.txt");
		assert.equal(working?.kind, "file");
		assert.equal(working?.mode, "100644");
		assert.equal(bytes(working).toString(), "working\n");

		assert.equal(indexRecord("staged-delete.txt")?.kind, "deleted");
		assert.equal(worktreeRecord("worktree-delete.txt")?.kind, "deleted");
		assert.equal(indexRecord("exec.sh")?.mode, "100755");
		assert.equal(bytes(indexRecord("exec.sh")).toString(), "#!/bin/sh\necho old\n");

		const untrackedBinary = worktreeRecord("new.bin");
		assert.equal(untrackedBinary?.kind, "file");
		assert.equal(untrackedBinary?.untracked, true);
		assert.equal(untrackedBinary?.mode, "100644");
		assert.deepEqual(bytes(untrackedBinary), binary);
		assert.equal(worktreeRecord("new-tool.sh")?.mode, "100755");
		const untrackedLink = worktreeRecord("new-link");
		assert.equal(untrackedLink?.kind, "symlink");
		assert.equal(untrackedLink?.mode, "120000");
		assert.equal(untrackedLink?.untracked, true);
		assert.equal(bytes(untrackedLink).toString(), "staged.txt");

		const again = captureCandidate(repo, base, "policy-v1");
		assert.deepEqual(again, snapshot);
		assert.equal(again.id, snapshot.id);

		// Untracked bytes are bound even when porcelain status text is unchanged.
		const statusBefore = candidateGit(repo, "status", "--porcelain=v1", "--untracked-files=all");
		await writeFile(path.join(repo, "new.bin"), Buffer.from([0, 1, 3, 255, 10, 13]));
		const statusAfter = candidateGit(repo, "status", "--porcelain=v1", "--untracked-files=all");
		assert.equal(statusAfter, statusBefore);
		const mutated = captureCandidate(repo, base, "policy-v1");
		assert.notEqual(mutated.id, snapshot.id);
		assert.notDeepEqual(
			bytes(mutated.worktree.find((record) => record.path === "new.bin")).toString("hex"),
			bytes(untrackedBinary).toString("hex"),
		);
		assert.notEqual(captureCandidate(repo, base, "policy-v2").id, mutated.id);
		assert.notEqual(captureCandidate(repo, head, "policy-v1").id, mutated.id);
	} finally {
		await rm(repo, { recursive: true, force: true });
	}
});

test("R1: materializeCandidate replays identity into a fresh destination without mutating the source", async () => {
	const root = await mkdtemp(path.join(tmpdir(), "candidate-materialize-"));
	const repo = path.join(root, "source");
	const destination = path.join(root, "replayed");
	try {
		const { base, head, binary } = await createCandidateRepo(repo);
		const snapshot = captureCandidate(repo, base, "policy-v1");
		const sourceStatus = candidateGit(repo, "status", "--porcelain=v1", "-z", "--untracked-files=all");
		const sourceHead = candidateGit(repo, "rev-parse", "HEAD");
		const sourceIndex = await readFile(path.join(repo, ".git", "index"));
		const sourceUntracked = await readFile(path.join(repo, "new.bin"));
		const sourceObjects = candidateGit(repo, "count-objects", "-v");

		const replayed = materializeCandidate(snapshot, destination, repo);
		assert.equal(replayed.id, snapshot.id);
		assert.deepEqual(replayed, snapshot);
		assert.deepEqual(captureCandidate(destination, snapshot.base, snapshot.policyDigest), snapshot);
		assert.equal(candidateGit(destination, "rev-parse", "HEAD"), head);
		assert.equal(await readFile(path.join(destination, "staged.txt"), "utf8"), "working\n");
		assert.equal(candidateGit(destination, "show", ":staged.txt"), "staged");
		assert.deepEqual(await readFile(path.join(destination, "new.bin")), binary);
		assert.equal(await readlink(path.join(destination, "new-link")), "staged.txt");
		assert.equal(await readlink(path.join(destination, "link-base")), "base.txt");
		assert.equal((await stat(path.join(destination, "exec.sh"))).mode & 0o111, 0o111);
		assert.equal((await stat(path.join(destination, "new-tool.sh"))).mode & 0o111, 0o111);
		await assert.rejects(readFile(path.join(destination, "worktree-delete.txt")));
		await assert.rejects(readFile(path.join(destination, "staged-delete.txt")));

		// Source worktree, index, HEAD and object store remain untouched.
		assert.equal(candidateGit(repo, "status", "--porcelain=v1", "-z", "--untracked-files=all"), sourceStatus);
		assert.equal(candidateGit(repo, "rev-parse", "HEAD"), sourceHead);
		assert.deepEqual(await readFile(path.join(repo, ".git", "index")), sourceIndex);
		assert.deepEqual(await readFile(path.join(repo, "new.bin")), sourceUntracked);
		assert.equal(candidateGit(repo, "count-objects", "-v"), sourceObjects);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("R1: candidate capture/materialize reject unsupported, unsafe and tampered states", async () => {
	const root = await mkdtemp(path.join(tmpdir(), "candidate-reject-"));
	const repo = path.join(root, "source");
	try {
		await mkdir(repo, { recursive: true });
		candidateGit(repo, "init", "-q");
		candidateGit(repo, "config", "user.email", "test@example.com");
		candidateGit(repo, "config", "user.name", "Test");
		await writeFile(path.join(repo, "a.txt"), "base\n");
		candidateGit(repo, "add", "a.txt");
		candidateGit(repo, "commit", "-qm", "init");
		const base = candidateGit(repo, "rev-parse", "HEAD");
		const snapshot = captureCandidate(repo, base, "policy-v1");

		assert.throws(
			() => materializeCandidate({ ...snapshot, id: "0".repeat(64) }, path.join(root, "tampered"), repo),
			/identity|snapshot/i,
		);
		assert.equal(existsSync(path.join(root, "tampered")), false);
		assert.throws(
			() => materializeCandidate(snapshot, path.join(repo, "inside"), repo),
			/destination/i,
		);
		assert.equal(existsSync(path.join(repo, "inside")), false);

		// Untracked nested repository is an unsupported directory record.
		const nested = path.join(repo, "nested");
		await mkdir(nested);
		candidateGit(nested, "init", "-q");
		await writeFile(path.join(nested, "x.txt"), "x\n");
		assert.throws(() => captureCandidate(repo, base, "policy-v1"), /unsupported/i);
		await rm(nested, { recursive: true, force: true });

		// Intent-to-add and unmerged index entries are rejected.
		await writeFile(path.join(repo, "ita.txt"), "x\n");
		candidateGit(repo, "add", "-N", "ita.txt");
		assert.throws(() => captureCandidate(repo, base, "policy-v1"), /intent-to-add|unsupported/i);
		candidateGit(repo, "rm", "--cached", "-q", "ita.txt");
		await rm(path.join(repo, "ita.txt"));

		const branch = candidateGit(repo, "rev-parse", "--abbrev-ref", "HEAD");
		candidateGit(repo, "checkout", "-q", "-b", "side");
		await writeFile(path.join(repo, "a.txt"), "side\n");
		candidateGit(repo, "add", "a.txt");
		candidateGit(repo, "commit", "-qm", "side");
		candidateGit(repo, "checkout", "-q", branch);
		await writeFile(path.join(repo, "a.txt"), "main\n");
		candidateGit(repo, "add", "a.txt");
		candidateGit(repo, "commit", "-qm", "main");
		try {
			candidateGit(repo, "merge", "side");
		} catch {
			// Expected conflict leaves unmerged index entries.
		}
		assert.throws(() => captureCandidate(repo, base, "policy-v1"), /unmerged|unsupported/i);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("W5-R6: review continuity prompt requires independent read-only proof, separate unverified leads, and fail-closed findings", () => {
	assert.match(REVIEW_FINDINGS_CONTRACT, /stable `id`/);
	assert.match(REVIEW_FINDINGS_CONTRACT, /`severity`/);
	assert.match(REVIEW_FINDINGS_CONTRACT, /original `evidence`/);
	assert.match(REVIEW_FINDINGS_CONTRACT, /`revision`/);
	assert.match(REVIEW_FINDINGS_CONTRACT, /`disposition`/);
	assert.match(REVIEW_FINDINGS_CONTRACT, /--accept-findings <id>\.\.\. -- <reason>/);
	assert.match(REVIEW_FINDINGS_CONTRACT, /independent read-only/i);
	assert.match(REVIEW_FINDINGS_CONTRACT, /unverified leads/i);
	assert.match(REVIEW_FINDINGS_CONTRACT, /spawn (?:further|additional) reviewers/i);
	assert.match(REVIEW_FINDINGS_CONTRACT, /unchanged diff/i);
	assert.match(REVIEW_FINDINGS_CONTRACT, /timeout[\s\S]*truncation[\s\S]*unavailability|unavailable/i);
	assert.match(REVIEW_FINDINGS_CONTRACT, /never clear/i);
	const prompt = formatReviewContinuityPrompt([finding("R2")], { maxChars: 2500 });
	assert.match(prompt, /Earlier findings for this change/);
	assert.match(prompt, /R2/);
});

test("W5-R6: legacy reviewRevision omits untracked bytes while strict candidate identity binds and invalidates stale closures", async () => {
	const repo = await mkdtemp(path.join(tmpdir(), "review-revision-gap-"));
	try {
		await mkdir(repo, { recursive: true });
		candidateGit(repo, "init", "-q");
		candidateGit(repo, "config", "user.email", "test@example.com");
		candidateGit(repo, "config", "user.name", "Test");
		await writeFile(path.join(repo, "tracked.txt"), "base\n");
		candidateGit(repo, "add", "tracked.txt");
		candidateGit(repo, "commit", "-qm", "base");
		const base = candidateGit(repo, "rev-parse", "HEAD");

		await writeFile(path.join(repo, "untracked.txt"), "bytes-A\n");
		const revisionA = reviewRevision(repo);
		const candidateA = captureCandidate(repo, base, "policy-v1").id;
		assert.match(revisionA, /\+dirty-/);

		// Changing only untracked bytes leaves the legacy reviewRevision unchanged.
		await writeFile(path.join(repo, "untracked.txt"), "bytes-B\n");
		const revisionB = reviewRevision(repo);
		const candidateB = captureCandidate(repo, base, "policy-v1").id;
		assert.equal(revisionB, revisionA, "legacy reviewRevision omits untracked bytes (documented gap)");
		assert.notEqual(candidateB, candidateA, "strict candidate identity binds untracked bytes");

		await writeFile(path.join(repo, "tracked.txt"), "changed\n");
		assert.notEqual(reviewRevision(repo), revisionB, "tracked edits still move legacy reviewRevision");

		const provenanceA = {
			source: "strict-controller" as const,
			runId: "r1",
			candidateId: candidateA,
			role: "reviewer" as const,
			reviewer: "independent-reviewer",
			independent: true as const,
		};
		const seeded = mergeStrictReviewFindings([], {
			status: "ok",
			findings: [finding("F1", {
				disposition: "fixed",
				supportingEvidence: "regression test passed",
				revision: revisionA,
			})],
		}, {
			changeKey: "strict-gap",
			candidateId: candidateA,
			provenance: provenanceA,
			revision: revisionA,
			now: 1,
			settlementStatus: "completed",
			reportComplete: true,
		});
		assert.equal(seeded.ready, true);
		assert.equal(seeded.findings[0]?.disposition, "fixed");

		const stale = mergeStrictReviewFindings(seeded.findings, { status: "ok", findings: [] }, {
			changeKey: "strict-gap",
			candidateId: candidateB,
			provenance: { ...provenanceA, runId: "r2", candidateId: candidateB },
			revision: revisionB,
			now: 2,
			settlementStatus: "completed",
			reportComplete: true,
		});
		assert.equal(stale.ready, false);
		assert.equal(stale.blocking, true);
		assert.deepEqual(stale.invalidatedFindingIds, ["F1"]);
		const reopened = stale.findings.find((item) => item.id === "F1");
		assert.equal(reopened?.disposition, "open");
		assert.equal(reopened?.evidence, "original evidence for F1");
		assert.equal(reopened?.revision, revisionA);
		assert.equal(reopened?.supportingEvidence, undefined);
	} finally {
		await rm(repo, { recursive: true, force: true });
	}
});

test("W5-R6: strict closure timeouts, truncation, unavailability and attempt caps keep remaining findings and evidence", () => {
	const changeKey = "strict-r6";
	const candidateId = "candidate-r6";
	const provenance = {
		source: "strict-controller" as const,
		runId: "seed",
		candidateId,
		role: "reviewer" as const,
		reviewer: "independent-reviewer",
		independent: true as const,
	};
	const seeded = mergeStrictReviewFindings([], {
		status: "blocked",
		findings: [finding("F1", { evidence: "failing repro output at src/app.ts:10", revision: "rev-1" })],
	}, {
		changeKey,
		candidateId,
		provenance,
		revision: "rev-1",
		now: 1,
		settlementStatus: "completed",
		reportComplete: true,
	});
	assert.equal(seeded.blocking, true);
	assert.deepEqual(seeded.openBlocking.map((item) => item.id), ["F1"]);

	const fixedReport = {
		status: "ok",
		findings: [finding("F1", {
			disposition: "fixed",
			supportingEvidence: "regression test passes",
			revision: "rev-2",
		})],
	};
	const failCases: Array<[string, Record<string, unknown>, RegExp]> = [
		["incomplete report", { reportComplete: false }, /incomplete/],
		["timed out", { timedOut: true }, /incomplete/],
		["truncated", { truncated: true }, /incomplete/],
		["unavailable", { unavailable: true }, /incomplete/],
		["attempt cap exhausted flag", { attemptCapExhausted: true }, /incomplete/],
		["attempt over cap", { attempt: 2, maxAttempts: 1 }, /cap/],
	];
	for (const [index, [label, extra, reasonPattern]] of failCases.entries()) {
		const result = mergeStrictReviewFindings(seeded.findings, fixedReport, {
			changeKey,
			candidateId,
			provenance,
			revision: "rev-2",
			now: 10 + index,
			settlementStatus: "completed",
			reportComplete: true,
			...extra,
		});
		assert.equal(result.accepted, false, `${label} must fail closed`);
		assert.equal(result.ready, false, `${label} must not be ready`);
		assert.equal(result.blocking, true, `${label} must block`);
		assert.match(result.reason ?? "", reasonPattern, `${label} must report its stop reason`);
		assert.deepEqual(result.closedFindingIds, [], `${label} must not close findings`);
		assert.deepEqual(result.openBlocking.map((item) => item.id), ["F1"], `${label} must keep remaining blocking findings`);
		const remaining = result.findings.find((item) => item.id === "F1");
		assert.equal(remaining?.disposition, "open", `${label} must keep the finding open`);
		assert.equal(remaining?.evidence, "failing repro output at src/app.ts:10");
		assert.equal(remaining?.revision, "rev-1");
		assert.equal(remaining?.supportingEvidence, undefined);
	}
});

test("W5-R6: review and gate caps keep their bounded defaults", () => {
	assert.equal(DEFAULT_GATE_CONFIG.attemptCap, 3);
	assert.equal(DEFAULT_GATE_CONFIG.loopAttemptCap, 3);
	assert.equal(DEFAULT_DELEGATION_CONFIG.settleAttemptCap, 2);
	const built = buildPlan("plan-r6", [{
		id: "review",
		task: "review the change",
		cwd: "/tmp",
		provider: "p",
		model: "m",
		thinking: "off",
		handoff: "standalone",
		trusted: false,
		retries: 1,
	}], {}, 1);
	assert.equal(built.ok, true);
	if (built.ok) assert.equal(built.plan.steps[0]?.retries, 1);
});
