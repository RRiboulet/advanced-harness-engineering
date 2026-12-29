// The settlement gate: the pure decision function, the session-log state
// reconstruction, the disk readers, and the factory wiring through the fake
// extension host.
//
// Ticket 08's contract was report-only and its tests pinned that in the
// strongest form ("no `continue` at all"). Ticket 09 adds action, so those
// assertions change deliberately: what replaces them is the rule that the gate
// blocks only where a project opted in, only once per condition, only within the
// branch's attempt budget, and never when it cannot evaluate or when the session
// is a delegated child. The factory part still asserts on the boundary RETURNED
// proposal — `agent_before_settle` has no message channel — and still pins the
// composition rule: a yielding gate leaves `continue` alone and an acting one
// carries every earlier handler's entries forward.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { test } from "node:test";

import {
	evaluateGate,
	formatVerdict,
	GATE_ENTRY_TYPE,
	GATE_LOOP_ENTRY_TYPE,
	GATE_OVERRIDE_ENTRY_TYPE,
	hasEditsInWorkspace,
	reconstructGateState,
	scanEditVerification,
	scanFailures,
	type GateVerdict,
} from "../../orchestrator/gate.ts";
import {
	gateConfigPath,
	normalizeGateConfig,
	readGateConfig,
	DEFAULT_VERIFICATION_MAX_OUTPUT_BYTES,
} from "../../orchestrator/config.ts";
import { ADVISOR_SECTION } from "../../orchestrator/advisor.ts";
import { DELEGATION_CONFIG_ENV, DELEGATION_ENV } from "../../orchestrator/delegation.ts";
import { DELEGATION_GATE_MESSAGE_TYPE } from "../../orchestrator/delegation-runtime.ts";
import { ORCHESTRATION_EVENTS } from "../../orchestrator/events.ts";
import type { OrchestratorRole } from "../../orchestrator/role.ts";
import { readOpenTodos, todoDirectory } from "../../orchestrator/todo-state.ts";
import type { VerificationOutcome } from "../../orchestrator/verify.ts";
import orchestratorExtension from "../../orchestrator/index.ts";
import type { CandidateSnapshot } from "../../orchestrator/candidate.ts";
import type { ReviewFindingRecord, StrictReviewFindingsResult } from "../../orchestrator/review-findings.ts";
import { createStrictClosureController } from "../../orchestrator/strict-closure.ts";
import {
	createEvidenceArtifact,
	STRICT_EVIDENCE_ARTIFACT_SCHEMA,
	type EvidenceArtifact,
} from "../../orchestrator/strict-evidence.ts";
import { createStrictProgressController } from "../../orchestrator/strict-progress.ts";
import {
	STRICT_ENV_DIGEST,
	strictAttestationDigest,
	type StrictVerificationAttestation,
} from "../../orchestrator/strict-verifier.ts";
import {
	evaluateStrictReadiness,
	formatStrictReadinessReport,
	type StrictReadinessInput,
	type StrictReadinessReport,
} from "../../orchestrator/strict-readiness.ts";
import { summarizeVerifiedCost } from "../../../../tools/bench/lib/verified-cost.mjs";
import { createFakeHost } from "./fake-pi.ts";
import { withEnv } from "./helpers.ts";

type Entry = Record<string, unknown>;

function custom(customType: string, data: unknown): Entry {
	return { type: "custom", id: `entry-${Math.random()}`, customType, data };
}

function goalEntry(status = "active", objective = "ship the gate"): Entry {
	return custom("goal", {
		version: 2,
		action: "set",
		goal: {
			id: "goal-under-test",
			objective,
			status,
			tokensUsed: 0,
			timeUsedSeconds: 0,
			createdAt: 1,
			updatedAt: 2,
		},
	});
}

function assistantCall(id: string, name: string, args: Record<string, unknown>): Entry {
	return {
		type: "message",
		id: `msg-${id}`,
		message: { role: "assistant", content: [{ type: "toolCall", id, name, arguments: args }] },
	};
}

function toolResult(
	id: string,
	toolName: string,
	options: { text?: string; isError?: boolean; details?: Record<string, unknown> } = {},
): Entry {
	return {
		type: "message",
		id: `result-${id}`,
		message: {
			role: "toolResult",
			toolCallId: id,
			toolName,
			content: [{ type: "text", text: options.text ?? "ok" }],
			...(options.details ? { details: options.details } : {}),
			isError: options.isError ?? false,
		},
	};
}

function gateStateEntry(attempts: number, attemptCap = 3, extra: Record<string, unknown> = {}): Entry {
	return custom(GATE_ENTRY_TYPE, {
		version: 2,
		kind: "attention",
		decision: attempts > 0 ? "continue" : "report",
		outcome: "completed",
		at: 1,
		scope: "parent",
		attempts,
		attemptCap,
		remainingAttempts: Math.max(0, attemptCap - attempts),
		blockedBy: attempts > 0 ? ["todos"] : [],
		blockedConditions: attempts > 0 ? ["todos"] : [],
		verification: null,
		override: null,
		reason: "recorded",
		reasons: [],
		conditions: [],
		...extra,
	});
}

/** A verdict exactly as ticket 08 wrote it: `retryCap`, `decision: "report"`. */
function ticket08Entry(attempts = 2, retryCap = 3): Entry {
	return custom(GATE_ENTRY_TYPE, {
		version: 1,
		kind: "attention",
		decision: "report",
		outcome: "completed",
		at: 1,
		attempts,
		retryCap,
		remainingAttempts: Math.max(0, retryCap - attempts),
		reasons: [{ code: "goal-active", summary: "a goal is still active" }],
		conditions: [{ kind: "goal", status: "attention", summary: "a goal is still active" }],
	});
}

function loopEntry(attempts: number, attemptCap = 3): Entry {
	return custom(GATE_LOOP_ENTRY_TYPE, {
		version: 2,
		action: "block",
		at: 2,
		tool: "bash",
		invocation: "npm run build",
		kind: "no-progress",
		count: 3,
		detail: "1|abc",
		reason: "a loop",
		attempts,
		attemptCap,
		remainingAttempts: Math.max(0, attemptCap - attempts),
		blocksTheTurn: 1,
	});
}

function boundaryEvent(entries: Entry[] = [], overrides: Record<string, unknown> = {}) {
	return {
		entries,
		continue: false,
		context: { pendingMessages: [] },
		outcome: "completed",
		...overrides,
	};
}

interface BoundaryProposal {
	entries?: ({ type?: string; customType?: string; data?: GateVerdict } & Entry)[];
	continue?: boolean;
}

function gateVerdictOf(result: unknown): GateVerdict {
	const proposal = (result ?? {}) as BoundaryProposal;
	const found = proposal.entries?.find((entry) => entry.customType === GATE_ENTRY_TYPE);
	assert.ok(found?.data, "the boundary result must carry one orchestrator-gate entry");
	return found.data;
}

async function startHost(
	options: {
		branch?: Entry[];
		hasUI?: boolean;
		cwd?: string;
		exec?: (command: string, args: string[], options: Record<string, unknown>) => Promise<Record<string, unknown>>;
		role?: OrchestratorRole;
	} = {},
) {
	const host = createFakeHost({
		sessionId: "orchestrator-gate-test",
		branch: options.branch ?? [],
		hasUI: options.hasUI,
		cwd: options.cwd,
		exec: options.exec as never,
	});
	// The role is a process-level fact resolved at module load; the seam exists so
	// a test can drive the worker path without mutating this process's environment
	// after the module was loaded (which is exactly the bug under test).
	orchestratorExtension(host.pi, { role: options.role });
	return host;
}

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
	const dir = await mkdtemp(path.join(tmpdir(), "orchestrator-gate-test-"));
	try {
		return await withEnv(
			{
				PI_CODING_AGENT_DIR: path.join(dir, ".test-agent-dir"),
				[DELEGATION_CONFIG_ENV]: undefined,
			},
			() => fn(dir),
		);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

test("normalizeGateConfig validates verification.successPattern and leaves it off when absent", () => {
	const base = { version: 1, verification: { command: "node --test" } };
	assert.equal(normalizeGateConfig(base).config.verification?.successPattern, null, "absent means no pattern");
	assert.deepEqual(normalizeGateConfig(base).warnings, []);

	const valid = normalizeGateConfig({ version: 1, verification: { command: "node --test", successPattern: "fail 0" } });
	assert.equal(valid.config.verification?.successPattern, "fail 0");
	assert.deepEqual(valid.warnings, []);

	const empty = normalizeGateConfig({ version: 1, verification: { command: "node --test", successPattern: "  " } });
	assert.equal(empty.config.verification?.successPattern, null);

	const invalid = normalizeGateConfig({ version: 1, verification: { command: "node --test", successPattern: "(" } });
	assert.equal(invalid.config.verification?.successPattern, null, "an uncompilable pattern is not a pattern");
	assert.match(invalid.warnings.join(" "), /verification\.successPattern/);

	const nonString = normalizeGateConfig({ version: 1, verification: { command: "node --test", successPattern: 42 } });
	assert.equal(nonString.config.verification?.successPattern, null);
	assert.match(nonString.warnings.join(" "), /verification\.successPattern/);

	const long = normalizeGateConfig({ version: 1, verification: { command: "node --test", successPattern: "a".repeat(600) } });
	assert.equal(long.config.verification?.successPattern, null, "an over-long pattern is refused, not truncated");
	assert.match(long.warnings.join(" "), /verification\.successPattern/);
});

const invalidCompactionCases: Array<[string, unknown]> = [
	["string", "explore"],
	["number", 42],
	["boolean", false],
	["array", []],
	["empty object", {}],
	["missing model", { provider: "example" }],
	["missing provider", { model: "fast-model" }],
	["wrong-type provider", { provider: 42, model: "fast-model" }],
	["wrong-type model", { provider: "example", model: 42 }],
	["blank provider", { provider: " \t", model: "fast-model" }],
	["blank model", { provider: "example", model: " \n" }],
	["blank pair", { provider: "", model: "  " }],
];

for (const [name, compaction] of invalidCompactionCases) {
	test(`R3 invalid compaction (${name}) omits the custom target and warns about the Pi built-in fallback`, () => {
		const { config, warnings } = normalizeGateConfig({ version: 1, compaction });
		assert.equal("compaction" in config, false);
		assert.equal(warnings.length, 1);
		const warning = warnings[0]!;
		assert.doesNotMatch(warning, /explore/i);
		assert.match(warning, /Pi built-in compaction will be used/);
	});
}

test("R3 omitted and undefined compaction stay silent without a custom target", () => {
	for (const raw of [{ version: 1 }, { version: 1, compaction: undefined }]) {
		const { config, warnings } = normalizeGateConfig(raw);
		assert.equal("compaction" in config, false);
		assert.deepEqual(warnings, []);
	}
});

test("R3 explicit null compaction retains the reviewed no-override behavior", () => {
	const { config, warnings } = normalizeGateConfig({ version: 1, compaction: null });
	assert.equal("compaction" in config, false);
	assert.deepEqual(warnings, []);
});

test("R3 a valid explicit compaction pair is trimmed, warning-free and unchanged in value", () => {
	const { config, warnings } = normalizeGateConfig({
		version: 1,
		compaction: { provider: " example ", model: " fast-model " },
		delegation: { roles: { explore: { provider: "explore-provider", model: "explore-model" } } },
	});
	assert.deepEqual(config.compaction, { provider: "example", model: "fast-model" });
	assert.deepEqual(warnings, []);
});

test("the example config stays a valid, complete reference", async () => {
	const examplePath = path.join(import.meta.dirname, "..", "..", "orchestrator", "orchestrator.example.json");
	const example = JSON.parse(await readFile(examplePath, "utf8"));
	const { config, warnings } = normalizeGateConfig(example);
	assert.deepEqual(warnings, []);
	assert.ok(config.verification);
	assert.match(String(config.verification.successPattern), /fail\s+0/, "the example shows a realistic success pattern");
});

function verification(status: VerificationOutcome["status"], extra: Partial<VerificationOutcome> = {}): VerificationOutcome {
	return {
		status,
		command: "node --test",
		exitCode: status === "passed" ? 0 : 1,
		durationMs: 5,
		killed: status === "timed-out" || status === "truncated",
		truncated: status === "truncated",
		summary: `verification command \`node --test\` ${status}`,
		output: "1 failing",
		...extra,
	};
}

// --- Pure decision function -------------------------------------------------

test("evaluateGate reports an active goal, open todos, unverified edits, a repeated failure and the block budget", () => {
	const verdict = evaluateGate({
		outcome: "completed",
		attempts: 2,
		attemptCap: 3,
		activeGoal: { id: "g1", objective: "finish the ticket" },
		openTodos: [{ id: "aaaaaaaa", title: "write the test", status: "open" }],
		edits: { editedFiles: ["src/a.ts"], verificationRuns: 0 },
		failure: { signature: "bash|npm test|failed", count: 2, tool: "bash", detail: "failed" },
		now: 42,
	});

	assert.equal(verdict.decision, "report", "nothing is configured to block here");
	assert.equal(verdict.kind, "attention");
	assert.equal(verdict.attempts, 2, "attempts count blocks, not evaluations");
	assert.equal(verdict.remainingAttempts, 1);
	assert.equal(verdict.at, 42);
	assert.equal(verdict.scope, "parent");
	assert.deepEqual(verdict.blockedBy, []);
	assert.deepEqual(
		verdict.reasons.map((reason) => reason.code),
		["goal-active", "open-todos", "edits-without-verification", "repeated-failure"],
	);
	const details = Object.fromEntries(verdict.reasons.map((reason) => [reason.code, reason.details]));
	assert.deepEqual(details["open-todos"], { ids: ["aaaaaaaa"], titles: ["write the test"] });
	assert.deepEqual(details["edits-without-verification"], { files: ["src/a.ts"], verificationRuns: 0 });
	assert.match(
		verdict.conditions.find((condition) => condition.kind === "verification")?.summary ?? "",
		/0 verification runs on this branch/,
	);
});

test("evaluateGate is clear when nothing is open and still spends no attempt", () => {
	const verdict = evaluateGate({ outcome: "completed", attempts: 0, attemptCap: 3, now: 1 });
	assert.equal(verdict.kind, "clear");
	assert.equal(verdict.decision, "report");
	assert.equal(verdict.attempts, 0);
	assert.equal(verdict.remainingAttempts, 3);
	assert.deepEqual(verdict.reasons, []);
	assert.match(verdict.reason, /settled normally/);
});

test("evaluateGate marks an unevaluable condition unknown but still reports", () => {
	const verdict = evaluateGate({
		outcome: "completed",
		attempts: 0,
		attemptCap: 3,
		unevaluated: ["todos: permission denied"],
		now: 1,
	});
	assert.equal(verdict.kind, "attention");
	assert.equal(verdict.decision, "report");
	assert.ok(verdict.conditions.some((condition) => condition.kind === "unevaluated" && condition.status === "unknown"));
	assert.equal(verdict.reasons[0]?.code, "unevaluated");
});

test("the same evidence keeps blocking until overridden, and new evidence re-arms it", () => {
	const input = {
		outcome: "completed",
		attemptCap: 3,
		openTodos: [{ id: "aaaaaaaa", title: "finish", status: "open" }],
	} as const;
	const blocked = evaluateGate({ ...input, attempts: 0, policy: { kinds: ["todos"], alreadyBlocked: [] }, now: 1 });
	assert.equal(blocked.decision, "continue");
	assert.deepEqual(blocked.blockedBy, ["todos"]);
	assert.deepEqual(blocked.blockedConditions, ["todos"]);
	assert.equal(blocked.attempts, 1);
	assert.match(blocked.reason, /\/gate override/);

	// Same evidence, next settlement: a condition that must be resolved blocks
	// again and spends another attempt. This is what makes the override needed.
	const repeated = evaluateGate({
		...input,
		attempts: 1,
		policy: { kinds: ["todos"], alreadyBlocked: ["todos"], alreadyBlockedEvidence: blocked.blockedEvidence },
		now: 2,
	});
	assert.equal(repeated.decision, "continue", "an unresolved condition blocks again");
	assert.equal(repeated.attempts, 2);
	assert.deepEqual(repeated.blockedBy, ["todos"]);

	// The override is consumed by that repeated block and settles without another
	// attempt being spent.
	const overridden = evaluateGate({
		...input,
		attempts: 2,
		policy: { kinds: ["todos"], alreadyBlocked: ["todos"], alreadyBlockedEvidence: repeated.blockedEvidence },
		override: { reason: "ship anyway", at: 3 },
		now: 3,
	});
	assert.equal(overridden.decision, "report");
	assert.equal(overridden.attempts, 2, "an override spends no attempt");
	assert.deepEqual(overridden.override, { reason: "ship anyway", at: 3 });
	assert.ok(overridden.reasons.some((reason) => reason.code === "override-used"));

	// A new open todo is new evidence: the check re-arms, still bounded by the cap.
	const rearmed = evaluateGate({
		...input,
		openTodos: [
			{ id: "aaaaaaaa", title: "finish", status: "open" },
			{ id: "bbbbbbbb", title: "another", status: "open" },
		],
		attempts: 1,
		policy: { kinds: ["todos"], alreadyBlocked: ["todos"], alreadyBlockedEvidence: blocked.blockedEvidence },
		now: 4,
	});
	assert.equal(rearmed.decision, "continue", "a new open todo must be able to block again");
	assert.equal(rearmed.attempts, 2);
});

test("a repeated failure condition also keeps blocking until overridden", () => {
	const input = {
		outcome: "completed",
		attemptCap: 3,
		failure: { signature: "bash|npm test|boom", tool: "bash", detail: "boom", count: 2 },
	} as const;
	const first = evaluateGate({ ...input, attempts: 0, policy: { kinds: ["failure"], alreadyBlocked: [] }, now: 1 });
	assert.equal(first.decision, "continue");
	const repeated = evaluateGate({
		...input,
		attempts: 1,
		policy: { kinds: ["failure"], alreadyBlocked: ["failure"], alreadyBlockedEvidence: first.blockedEvidence },
		now: 2,
	});
	assert.equal(repeated.decision, "continue", "the same failure signature is still unresolved");
	assert.equal(repeated.attempts, 2);
});

test("the attempt budget bounds every block on the branch", () => {
	const verdict = evaluateGate({
		outcome: "completed",
		attempts: 3,
		attemptCap: 3,
		openTodos: [{ id: "aaaaaaaa", title: "finish", status: "open" }],
		policy: { kinds: ["todos"], alreadyBlocked: [] },
		now: 1,
	});
	assert.equal(verdict.decision, "report");
	assert.equal(verdict.attempts, 3, "an attempt is only spent by a block");
	assert.equal(verdict.remainingAttempts, 0);
	assert.ok(verdict.reasons.some((reason) => reason.code === "attempt-cap-reached"));
	assert.equal(verdict.conditions.find((condition) => condition.kind === "attempt")?.status, "attention");
});

test("a cap of zero makes a configured gate report-only", () => {
	const verdict = evaluateGate({
		outcome: "completed",
		attempts: 0,
		attemptCap: 0,
		openTodos: [{ id: "aaaaaaaa", title: "finish", status: "open" }],
		policy: { kinds: ["todos"], alreadyBlocked: [] },
		now: 1,
	});
	assert.equal(verdict.decision, "report");
	assert.ok(verdict.reasons.some((reason) => reason.code === "attempt-cap-reached"));
});

test("an override reports instead of blocking and records itself", () => {
	const verdict = evaluateGate({
		outcome: "completed",
		attempts: 0,
		attemptCap: 3,
		openTodos: [{ id: "aaaaaaaa", title: "finish", status: "open" }],
		policy: { kinds: ["todos"], alreadyBlocked: [] },
		override: { reason: "the todo is a scratch note", at: 7 },
		now: 1,
	});
	assert.equal(verdict.decision, "report");
	assert.equal(verdict.attempts, 0, "an override spends no attempt");
	assert.deepEqual(verdict.override, { reason: "the todo is a scratch note", at: 7 });
	assert.ok(verdict.reasons.some((reason) => reason.code === "override-used"));
});

test("an override granted while nothing is open stays pending for the settlement that needs it", () => {
	const verdict = evaluateGate({
		outcome: "completed",
		attempts: 0,
		attemptCap: 3,
		policy: { kinds: ["todos"], alreadyBlocked: [] },
		override: { reason: "granted early", at: 9 },
		now: 1,
	});
	assert.equal(verdict.decision, "report");
	assert.equal(verdict.override, null, "an override is spent by the block it prevents, not by a clean settlement");
	assert.equal(verdict.reasons.some((reason) => reason.code === "override-used"), false);
});

test("a delegated child session reports and never blocks", () => {
	const verdict = evaluateGate({
		outcome: "completed",
		attempts: 0,
		attemptCap: 3,
		scope: "child",
		openTodos: [{ id: "aaaaaaaa", title: "finish", status: "open" }],
		policy: { kinds: ["todos"], alreadyBlocked: [] },
		suppressed: "this is a delegated child session",
		now: 1,
	});
	assert.equal(verdict.decision, "report");
	assert.equal(verdict.scope, "child");
	assert.ok(verdict.reasons.some((reason) => reason.code === "blocking-suppressed"));
});

test("a verification run that timed out fails open and stays visible in the verdict", () => {
	const verdict = evaluateGate({
		outcome: "completed",
		attempts: 0,
		attemptCap: 3,
		edits: { editedFiles: ["src/a.ts"], verificationRuns: 1 },
		verification: verification("timed-out"),
		policy: { kinds: ["verification"], alreadyBlocked: [] },
		now: 1,
	});
	assert.equal(verdict.decision, "report", "a check that could not finish must not trap the run");
	assert.equal(verdict.verification?.status, "timed-out");
	assert.ok(verdict.reasons.some((reason) => reason.code === "verification-fail-open"));
	assert.equal(verdict.conditions.find((condition) => condition.kind === "verification")?.status, "unknown");
});

test("a verification run that passed reports clear and never blocks", () => {
	const verdict = evaluateGate({
		outcome: "completed",
		attempts: 0,
		attemptCap: 3,
		edits: { editedFiles: ["src/a.ts"], verificationRuns: 1 },
		verification: verification("passed"),
		policy: { kinds: ["verification"], alreadyBlocked: [] },
		now: 1,
	});
	assert.equal(verdict.decision, "report", "a passed verification never blocks or continues");
	assert.deepEqual(verdict.blockedBy, []);
	assert.equal(verdict.attempts, 0);
	assert.equal(verdict.conditions.find((condition) => condition.kind === "verification")?.status, "clear");
	assert.equal(verdict.reasons.find((reason) => reason.code === "verification-passed")?.details?.exitCode, 0);
});

test("a passed verification stays report-only across repeated evaluations", () => {
	const input = {
		outcome: "completed",
		attemptCap: 3,
		edits: { editedFiles: ["src/a.ts"], verificationRuns: 1 },
		verification: verification("passed"),
	} as const;
	const first = evaluateGate({ ...input, attempts: 0, policy: { kinds: ["verification"], alreadyBlocked: [] }, now: 1 });
	assert.equal(first.decision, "report");
	assert.equal(first.attempts, 0);
	const second = evaluateGate({
		...input,
		attempts: 0,
		policy: { kinds: ["verification"], alreadyBlocked: [], alreadyBlockedEvidence: first.blockedEvidence },
		now: 2,
	});
	assert.equal(second.decision, "report", "nothing is left to fix, so a pass must not block");
});

test("a verification run that failed blocks, naming the exit code", () => {
	const verdict = evaluateGate({
		outcome: "completed",
		attempts: 0,
		attemptCap: 3,
		edits: { editedFiles: ["src/a.ts"], verificationRuns: 1 },
		verification: verification("failed", { exitCode: 2 }),
		policy: { kinds: ["verification"], alreadyBlocked: [] },
		now: 1,
	});
	assert.equal(verdict.decision, "continue");
	const reason = verdict.reasons.find((candidate) => candidate.code === "verification-failed");
	assert.equal(reason?.details?.exitCode, 2);
});

test("formatVerdict names the action, the budget, the scope and the verification", () => {
	const verdict = evaluateGate({
		outcome: "completed",
		attempts: 0,
		attemptCap: 3,
		openTodos: [{ id: "deadbeef", title: "t", status: "open" }],
		policy: { kinds: ["todos"], alreadyBlocked: [] },
		unevaluated: ["config: broken"],
		now: 1,
	});
	const text = formatVerdict(verdict);
	assert.match(text, /ATTENTION \(BLOCKED SETTLEMENT\)/);
	assert.match(text, /Attempt 1 of 3 gate blocks/);
	assert.match(text, /open todo: deadbeef/);
	assert.match(text, /delegated children are not visible/);
	assert.match(text, /Unevaluated \(reported, not blocking\):/);
});

// --- Session-backed state ---------------------------------------------------

test("reconstructGateState takes the last verdict, its attempt count and every blocked condition", () => {
	const state = reconstructGateState([gateStateEntry(1), gateStateEntry(2)]);
	assert.equal(state.attempts, 2);
	assert.equal(state.lastVerdict?.attempts, 2);
	assert.deepEqual(state.blockedConditions, ["todos"]);
});

test("reconstructGateState reads a ticket-08 entry, whose cap was called retryCap", () => {
	const state = reconstructGateState([ticket08Entry(2, 3)]);
	assert.equal(state.attempts, 2);
	assert.equal(state.lastVerdict?.attemptCap, 3);
	assert.equal(state.lastVerdict?.decision, "report");
	assert.equal(state.lastVerdict?.scope, "parent");
});

test("reconstructGateState tracks settlement attempts and loopAttempts separately", () => {
	const state = reconstructGateState([gateStateEntry(1), loopEntry(2)]);
	assert.equal(state.attempts, 1, "loop blocks must not increment settlement gate attempts");
	assert.equal(state.loopAttempts, 2, "loop blocks are tracked separately in loopAttempts");
	assert.equal(state.lastLoopVerdict?.action, "block");
	assert.deepEqual(state.blockedConditions, ["todos"], "the condition memory survives a loop block");
});

test("reconstructGateState ignores malformed entries and a branch before any decision", () => {
	assert.deepEqual(reconstructGateState([]), {
		attempts: 0,
		loopAttempts: 0,
		lastVerdict: null,
		lastLoopVerdict: null,
		blockedConditions: [],
		blockedEvidence: {},
	});
	const state = reconstructGateState([
		custom(GATE_ENTRY_TYPE, { nonsense: true }),
		custom(GATE_LOOP_ENTRY_TYPE, { action: "block" }),
		gateStateEntry(2),
	]);
	assert.equal(state.attempts, 2);
});

// --- Branch readers ---------------------------------------------------------

test("scanEditVerification clears an edit once a shell command succeeds", () => {
	const branch = [
		assistantCall("e1", "edit", { path: "src/a.ts" }),
		toolResult("e1", "edit"),
		assistantCall("b1", "bash", { command: "npm test" }),
		toolResult("b1", "bash"),
	];
	assert.deepEqual(scanEditVerification(branch), { editedFiles: [], verificationRuns: 1, editResults: 1, editsThisRun: 1 });
});

test("scanEditVerification keeps an edit made after the last verification run", () => {
	const branch = [
		assistantCall("b1", "bash", { command: "npm test" }),
		toolResult("b1", "bash"),
		assistantCall("e1", "edit", { path: "src/a.ts" }),
		toolResult("e1", "edit"),
		assistantCall("w1", "write", { path: "src/b.ts" }),
		toolResult("w1", "write"),
	];
	assert.deepEqual(scanEditVerification(branch), { editedFiles: ["src/a.ts", "src/b.ts"], verificationRuns: 1, editResults: 2, editsThisRun: 2 });
});

test("scanEditVerification ignores a failed edit", () => {
	const branch = [
		assistantCall("e1", "edit", { path: "src/a.ts" }),
		toolResult("e1", "edit", { isError: true, text: "no match" }),
	];
	assert.deepEqual(scanEditVerification(branch), { editedFiles: [], verificationRuns: 0, editResults: 0, editsThisRun: 0 });
});

test("with a configured command only that command verifies, not any shell call", () => {
	// Ticket 08's proxy cleared an edit on `ls` or `git status`. Ticket 09 asks
	// what "the command was run after the edit" means when the command lives in
	// config: it means this command.
	const branch = [
		assistantCall("e1", "edit", { path: "src/a.ts" }),
		toolResult("e1", "edit"),
		assistantCall("b1", "bash", { command: "ls" }),
		toolResult("b1", "bash"),
	];
	const proxied = scanEditVerification(branch);
	assert.deepEqual(proxied.editedFiles, [], "without a command, ticket 08's proxy is kept");
	const commanded = scanEditVerification(branch, { verificationCommand: "node --test" });
	assert.deepEqual(commanded.editedFiles, ["src/a.ts"], "a different command is not the project's verification");
	assert.equal(commanded.verificationRuns, 0);

	const verified = [
		...branch,
		assistantCall("b2", "bash", { command: "node   --test" }),
		toolResult("b2", "bash"),
	];
	assert.deepEqual(scanEditVerification(verified, { verificationCommand: "node --test" }), {
		editedFiles: [],
		verificationRuns: 1,
		editResults: 1,
		editsThisRun: 1,
	});
});

test("the gate's own passing verification clears the edits it covered, and a failing one does not", () => {
	const edits = [assistantCall("e1", "edit", { path: "src/a.ts" }), toolResult("e1", "edit")];
	const passed = [...edits, custom(GATE_ENTRY_TYPE, { verification: { status: "passed" }, attempts: 1 })];
	assert.deepEqual(scanEditVerification(passed, { verificationCommand: "node --test" }), {
		editedFiles: [],
		verificationRuns: 1,
		editResults: 1,
		editsThisRun: 1,
	});
	const failed = [...edits, custom(GATE_ENTRY_TYPE, { verification: { status: "failed" }, attempts: 1 })];
	assert.deepEqual(scanEditVerification(failed, { verificationCommand: "node --test" }), {
		editedFiles: ["src/a.ts"],
		verificationRuns: 0,
		editResults: 1,
		editsThisRun: 1,
	});
});

test("a matching shell result clears edits only when its evidence is a real pass", () => {
	const options = { verificationCommand: "node --test" };
	const shellRun = (result: { text?: string; isError?: boolean; details?: Record<string, unknown> }, extra: Entry[] = []) => [
		assistantCall("e1", "edit", { path: "src/a.ts" }),
		toolResult("e1", "edit"),
		...extra,
		assistantCall("b1", "bash", { command: "node --test" }),
		toolResult("b1", "bash", result),
	];

	assert.deepEqual(scanEditVerification(shellRun({ text: "pass 3" }), options), {
		editedFiles: [],
		verificationRuns: 1,
		editResults: 1,
		editsThisRun: 1,
	});

	const notPasses = [
		["a failed shell result", shellRun({ text: "1 failing", isError: true })],
		["an exit code in the details", shellRun({ text: "pass 3", details: { exitCode: 1 } })],
		["zero-test output", shellRun({ text: "0 passing" })],
		["a zero-test indicator for a runner that found no files", shellRun({ text: "No test files found" })],
	] as const;
	for (const [name, branch] of notPasses) {
		const state = scanEditVerification(branch, options);
		assert.deepEqual(state.editedFiles, ["src/a.ts"], `${name} does not clear the edits`);
		assert.equal(state.verificationRuns, 0, `${name} is not a verification run`);
		assert.equal(state.editResults, 1, "the edit is still evidence, so a later real pass re-arms");
	}

	// The configured command itself can be weak; running it proves nothing.
	const weak = scanEditVerification(shellRun({ text: "pass 3" }), { verificationCommand: "node --test || true" });
	assert.deepEqual(weak.editedFiles, ["src/a.ts"], "a weak command never clears edits");

	// An opt-in pattern must match the output the model's run reported.
	const pattern = { verificationCommand: "node --test", successPattern: "fail 0" };
	assert.deepEqual(scanEditVerification(shellRun({ text: "pass 3" }), pattern).editedFiles, ["src/a.ts"]);
	assert.deepEqual(scanEditVerification(shellRun({ text: "pass 3\nfail 0" }), pattern).editedFiles, []);
});

test("a persisted passed verdict clears edits only when it was a real pass", () => {
	const edits = [assistantCall("e1", "edit", { path: "src/a.ts" }), toolResult("e1", "edit")];
	const persisted = (verification: Record<string, unknown>, options: Parameters<typeof scanEditVerification>[1] = {}) =>
		scanEditVerification([...edits, custom(GATE_ENTRY_TYPE, { verification, attempts: 1 })], {
			verificationCommand: "node --test",
			...options,
		});

	assert.deepEqual(persisted({ status: "passed", command: "node --test", output: "pass 3" }).editedFiles, []);
	assert.deepEqual(
		persisted({ status: "passed", command: "node --test", output: "0 passing" }).editedFiles,
		["src/a.ts"],
		"a verdict whose run reported zero tests predates the inconclusive status, so it is re-checked",
	);
	assert.deepEqual(
		persisted({ status: "passed", command: "node --test || true", output: "pass 3" }).editedFiles,
		["src/a.ts"],
		"a weak persisted run is not a pass either",
	);
	assert.deepEqual(
		persisted({ status: "passed", command: "node --test", output: "pass 3" }, { successPattern: "fail 0" }).editedFiles,
		["src/a.ts"],
		"a configured pattern applies to a persisted pass too",
	);
	assert.equal(
		persisted({ status: "passed", command: "node --test || true", output: "pass 3" }).verificationRuns,
		0,
		"a re-checked false pass is not counted as a verification run",
	);
});

function codemodeResult(
	id: string,
	calls: Array<{ id: string; name: string; arguments?: Record<string, unknown>; status: "ok" | "error" | "unfinished"; error?: string }>,
	options: { isError?: boolean; text?: string } = {},
): Entry {
	return {
		type: "message",
		id: `result-${id}`,
		message: {
			role: "toolResult",
			toolCallId: id,
			toolName: "codemode",
			content: [{ type: "text", text: options.text ?? "ok" }],
			nestedCalls: { calls, complete: true },
			isError: options.isError ?? false,
		},
	};
}

test("scanEditVerification tracks edits and verification commands inside codemode nestedCalls", () => {
	const branch = [
		assistantCall("cm1", "codemode", { code: "..." }),
		codemodeResult("cm1", [
			{ id: "cm1/1", name: "edit", arguments: { path: "src/a.ts" }, status: "ok" },
			{ id: "cm1/2", name: "write", arguments: { path: "src/b.ts" }, status: "error", error: "EACCES" },
			{ id: "cm1/3", name: "edit", arguments: { path: "src/c.ts" }, status: "unfinished" },
		]),
	];
	assert.deepEqual(scanEditVerification(branch, { verificationCommand: "node --test" }), {
		editedFiles: ["src/a.ts"],
		verificationRuns: 0,
		editResults: 1,
		editsThisRun: 1,
	});

	// Output-less nested bash running the configured verification command must NOT clear edits,
	// preserving zero-test and successPattern enforcement until a run with real output happens.
	const nestedRunWithoutOutput = [
		...branch,
		assistantCall("cm2", "codemode", { code: "..." }),
		codemodeResult("cm2", [
			{ id: "cm2/1", name: "bash", arguments: { command: "node --test" }, status: "ok" },
			{ id: "cm2/2", name: "write", arguments: { path: "src/d.ts" }, status: "ok" },
		]),
	];
	assert.deepEqual(scanEditVerification(nestedRunWithoutOutput, { verificationCommand: "node --test" }), {
		editedFiles: ["src/a.ts", "src/d.ts"],
		verificationRuns: 0,
		editResults: 2,
		editsThisRun: 2,
	});

	// Failed or weak nested shell commands never verify, and nested failing bash is recorded by scanFailures.
	const failedOrWeak = [
		...branch,
		assistantCall("cm3", "codemode", { code: "..." }),
		codemodeResult("cm3", [
			{ id: "cm3/1", name: "bash", arguments: { command: "node --test" }, status: "error", error: "exit 1" },
			{ id: "cm3/2", name: "bash", arguments: { command: "node --test || true" }, status: "ok" },
		]),
		assistantCall("cm4", "codemode", { code: "..." }),
		codemodeResult("cm4", [
			{ id: "cm4/1", name: "bash", arguments: { command: "node --test" }, status: "error", error: "exit 1" },
		]),
	];
	assert.deepEqual(scanEditVerification(failedOrWeak, { verificationCommand: "node --test" }), {
		editedFiles: ["src/a.ts"],
		verificationRuns: 0,
		editResults: 1,
		editsThisRun: 1,
	});
	const failure = scanFailures(failedOrWeak);
	assert.equal(failure?.count, 2);
	assert.equal(failure?.tool, "bash");
	assert.equal(failure?.detail, "exit 1");
});

test("scanEditVerification matches safe cd prefixes and formatting flags, never scoped or chained variants", () => {
	const runCmd = (command: string, resultOpts: { text?: string; isError?: boolean; details?: Record<string, unknown> } = {}) => {
		const branch = [
			assistantCall("e1", "edit", { path: "src/a.ts" }),
			toolResult("e1", "edit"),
			assistantCall("b1", "bash", { command }),
			toolResult("b1", "bash", { text: "pass 4", ...resultOpts }),
		];
		return scanEditVerification(branch, { verificationCommand: "pytest" });
	};

	const safeCommands = [
		"pytest",
		"pytest -q",
		"pytest --quiet --tb=short --no-header --color=no",
		"pytest -v --verbose -vv --tb=line",
		"pytest --reporter=spec",
		"pytest --reporter tap",
		"cd packages/api && pytest",
		"cd \"/tmp/my repo\" && pytest -q --tb=short",
		"cd 'packages/my api' && pytest --reporter=json",
	];
	for (const cmd of safeCommands) {
		const state = runCmd(cmd);
		assert.deepEqual(state.editedFiles, [], `safe command must verify: ${cmd}`);
		assert.equal(state.verificationRuns, 1, `safe command must count as verification run: ${cmd}`);
	}

	const unsafeCommands = [
		"pytest tests/test_one.py",
		"pytest -k test_foo",
		"pytest -m unit",
		"pytest --test-name-pattern=foo",
		"pytest --test-name-pattern foo",
		"pytest | head -n 20",
		"pytest -q|cat",
		"pytest > out.txt",
		"pytest 2>&1",
		"pytest || true",
		"pytest; exit 0",
		"pytest && echo ok",
		"cd a && cd b && pytest",
		"cd a; pytest",
		"cd a || pytest",
		"cd a && echo hi && pytest",
		"pytest-cov",
		"pytest --reporter",
		"pytest --reporter=spec;true",
	];
	for (const cmd of unsafeCommands) {
		const state = runCmd(cmd);
		assert.deepEqual(state.editedFiles, ["src/a.ts"], `unsafe command must NOT verify: ${cmd}`);
		assert.equal(state.verificationRuns, 0, `unsafe command must NOT count: ${cmd}`);
	}

	// Safe flags still pass through classifyVerificationEvidence (zero-test and exitCode checks).
	assert.deepEqual(runCmd("cd packages/api && pytest -q", { text: "0 passing" }).editedFiles, ["src/a.ts"]);
	assert.deepEqual(runCmd("pytest --reporter=spec", { details: { exitCode: 1 } }).editedFiles, ["src/a.ts"]);
});

test("scanEditVerification rejects unsafe test filters past column 160 on long verificationCommand", () => {
	const longCommand = `node --test ${Array.from({ length: 10 }, (_, i) => `packages/module-${i}/test/unit.test.ts`).join(" ")}`;
	assert.ok(longCommand.length > 160, `expected >160 chars, got ${longCommand.length}`);

	const runLong = (command: string) =>
		scanEditVerification(
			[
				assistantCall("e1", "edit", { path: "src/a.ts" }),
				toolResult("e1", "edit"),
				assistantCall("b1", "bash", { command }),
				toolResult("b1", "bash", { text: "pass 4" }),
			],
			{ verificationCommand: longCommand },
		);

	assert.deepEqual(runLong(longCommand).editedFiles, [], "exact long verificationCommand verifies");
	assert.deepEqual(runLong(`${longCommand} --quiet`).editedFiles, [], "safe flag past column 160 verifies");

	for (const unsafeTail of ["--test-name-pattern=only_one", "--test-name-pattern only_one", "extra.test.ts"]) {
		const state = runLong(`${longCommand} ${unsafeTail}`);
		assert.deepEqual(state.editedFiles, ["src/a.ts"], `unsafe tail past column 160 must NOT verify: ${unsafeTail}`);
		assert.equal(state.verificationRuns, 0);
	}
});

test("scanFailures tracks repeated failures inside codemode nestedCalls", () => {
	const nestedRepeated = [
		assistantCall("cm1", "codemode", { code: "run1" }),
		codemodeResult("cm1", [
			{ id: "cm1/1", name: "bash", arguments: { command: "npm test" }, status: "error", error: "AssertionError: boom\n  at a.ts:1" },
		]),
		assistantCall("cm2", "codemode", { code: "run2" }),
		codemodeResult("cm2", [
			{ id: "cm2/1", name: "bash", arguments: { command: "npm test" }, status: "error", error: "AssertionError: boom\n  at a.ts:2" },
		]),
	];
	const found = scanFailures(nestedRepeated);
	assert.equal(found?.count, 2);
	assert.equal(found?.tool, "bash");
	assert.equal(found?.detail, "AssertionError: boom");

	const okCalls = [
		assistantCall("cm1", "codemode", { code: "run1" }),
		codemodeResult("cm1", [
			{ id: "cm1/1", name: "bash", arguments: { command: "npm test" }, status: "ok" },
		]),
		assistantCall("cm2", "codemode", { code: "run2" }),
		codemodeResult("cm2", [
			{ id: "cm2/1", name: "bash", arguments: { command: "npm test" }, status: "ok" },
		]),
	];
	assert.equal(scanFailures(okCalls), null);
});

test("scanFailures reports the same failing invocation repeated, not two different failures", () => {
	const repeated = [
		assistantCall("b1", "bash", { command: "npm test" }),
		toolResult("b1", "bash", { isError: true, text: "AssertionError: boom\n  at a.ts:1" }),
		assistantCall("b2", "bash", { command: "npm test" }),
		toolResult("b2", "bash", { isError: true, text: "AssertionError: boom\n  at a.ts:2" }),
	];
	const found = scanFailures(repeated);
	assert.equal(found?.count, 2);
	assert.equal(found?.tool, "bash");
	assert.equal(found?.detail, "AssertionError: boom");

	const different = [
		assistantCall("b1", "bash", { command: "npm test" }),
		toolResult("b1", "bash", { isError: true, text: "AssertionError: boom" }),
		assistantCall("b2", "bash", { command: "npm test" }),
		toolResult("b2", "bash", { isError: true, text: "Error: timeout" }),
	];
	assert.equal(scanFailures(different), null);
});

test("scanFailures clears a repeated failure after a subsequent success", () => {
	const branch = [
		assistantCall("b1", "bash", { command: "npm test" }),
		toolResult("b1", "bash", { isError: true, text: "AssertionError: boom" }),
		assistantCall("b2", "bash", { command: "npm test" }),
		toolResult("b2", "bash", { isError: true, text: "AssertionError: boom" }),
		assistantCall("b3", "bash", { command: "npm test" }),
		toolResult("b3", "bash", { isError: false, text: "ok" }),
	];
	assert.equal(scanFailures(branch), null);

	const nestedCleared = [
		assistantCall("cm1", "codemode", { code: "run1" }),
		codemodeResult("cm1", [
			{ id: "cm1/1", name: "bash", arguments: { command: "npm test" }, status: "error", error: "AssertionError: boom" },
		]),
		assistantCall("cm2", "codemode", { code: "run2" }),
		codemodeResult("cm2", [
			{ id: "cm2/1", name: "bash", arguments: { command: "npm test" }, status: "error", error: "AssertionError: boom" },
		]),
		assistantCall("cm3", "codemode", { code: "run3" }),
		codemodeResult("cm3", [
			{ id: "cm3/1", name: "bash", arguments: { command: "npm test" }, status: "ok" },
		]),
	];
	assert.equal(scanFailures(nestedCleared), null);
});

test("scanFailures is run-scoped and resets after a user message", () => {
	const branch = [
		{ type: "message", message: { role: "user", content: [{ type: "text", text: "run 1" }] } },
		assistantCall("b1", "bash", { command: "npm test" }),
		toolResult("b1", "bash", { isError: true, text: "AssertionError: boom" }),
		assistantCall("b2", "bash", { command: "npm test" }),
		toolResult("b2", "bash", { isError: true, text: "AssertionError: boom" }),
		{ type: "message", message: { role: "user", content: [{ type: "text", text: "run 2" }] } },
	];
	assert.equal(scanFailures(branch), null);
});

test("scanFailures distinguishes different codemode scripts that share generic Script failed headers", () => {
	const sharedPrefix = `// ${"x".repeat(170)}\n`;
	const branch = [
		assistantCall("cm1", "codemode", { code: `${sharedPrefix}step1();` }),
		toolResult("cm1", "codemode", {
			isError: true,
			text: "Script failed\nWall time: 12ms\nOutput:\n\nReferenceError: foo is not defined",
		}),
		assistantCall("cm2", "codemode", { code: `${sharedPrefix}step2();` }),
		toolResult("cm2", "codemode", {
			isError: true,
			text: "Script failed\nWall time: 15ms\nOutput:\n\nReferenceError: foo is not defined",
		}),
	];
	assert.equal(scanFailures(branch), null);

	const sameScriptTwice = [
		assistantCall("cm1", "codemode", { code: `${sharedPrefix}step1();` }),
		toolResult("cm1", "codemode", {
			isError: true,
			text: "Script failed\nWall time: 12ms\nOutput:\n\nReferenceError: foo is not defined",
		}),
		assistantCall("cm2", "codemode", { code: `${sharedPrefix}step1();` }),
		toolResult("cm2", "codemode", {
			isError: true,
			text: "Script failed\nWall time: 15ms\nOutput:\n\nReferenceError: foo is not defined",
		}),
	];
	const repeated = scanFailures(sameScriptTwice);
	assert.equal(repeated?.count, 2);
	assert.equal(repeated?.tool, "codemode");
	assert.equal(repeated?.detail, "ReferenceError: foo is not defined");
});

test("scanFailures still blocks inside the same run when a gate continuation custom_message follows", async () => {
	await withTempDir(async (cwd) => {
		await mkdir(path.join(cwd, ".pi"), { recursive: true });
		await writeFile(
			gateConfigPath(cwd),
			JSON.stringify({ version: 1, block: { repeatedFailure: true } }),
		);
		const branch: Entry[] = [
			{ type: "message", message: { role: "user", content: [{ type: "text", text: "fix tests" }] } },
			assistantCall("b1", "bash", { command: "npm test" }),
			toolResult("b1", "bash", { isError: true, text: "AssertionError: boom" }),
			assistantCall("b2", "bash", { command: "npm test" }),
			toolResult("b2", "bash", { isError: true, text: "AssertionError: boom" }),
			{ type: "custom_message", customType: "orchestrator-gate-continuation", content: "continue" },
		];
		const host = await startHost({ cwd, branch });
		await host.fire("session_start", {});
		const result = (await host.fire("agent_before_settle", boundaryEvent())) as BoundaryProposal;
		const verdict = gateVerdictOf(result);
		assert.equal(verdict.decision, "continue");
		assert.deepEqual(verdict.blockedBy, ["failure"]);
		assert.equal(result.continue, true);
		const continuation = result.entries?.find((e) => e.customType === "orchestrator-gate-continuation") as
			| { content?: string }
			| undefined;
		assert.match(continuation?.content ?? "", /user can run `\/gate override <reason>`/);
	});
});

test("unverified edits in run 1 do not trigger verification in a Q&A run 2 with no edits", async () => {
	await withTempDir(async (cwd) => {
		await mkdir(path.join(cwd, ".pi"), { recursive: true });
		await writeFile(
			gateConfigPath(cwd),
			JSON.stringify({ version: 1, verification: { command: "node --test", timeoutMs: 30_000 } }),
		);
		const branch: Entry[] = [
			{ type: "message", message: { role: "user", content: [{ type: "text", text: "edit file" }] } },
			assistantCall("e1", "edit", { path: "src/a.ts" }),
			toolResult("e1", "edit"),
			{ type: "message", message: { role: "user", content: [{ type: "text", text: "what does this function do?" }] } },
		];
		const exec = async () => ({ stdout: "ok", stderr: "", code: 0, killed: false, truncated: false });
		const host = await startHost({ cwd, branch, exec });
		await host.fire("session_start", {});
		const result = (await host.fire("agent_before_settle", boundaryEvent())) as BoundaryProposal;
		const verdict = gateVerdictOf(result);
		assert.equal(host.execCalls.length, 0, "no verification command runs when run 2 made no edits");
		assert.equal(verdict.decision, "report");
		assert.equal(result.continue, undefined);
	});
});

// --- Disk readers -----------------------------------------------------------

test("readOpenTodos mirrors the todo file format and skips closed todos", async () => {
	await withTempDir(async (dir) => {
		await writeFile(path.join(dir, "aaaaaaaa.md"), `${JSON.stringify({ id: "aaaaaaaa", title: "open item", status: "open" })}\n\nbody\n`);
		await writeFile(path.join(dir, "bbbbbbbb.md"), `${JSON.stringify({ id: "bbbbbbbb", title: "done item", status: "closed" })}\n`);
		await writeFile(path.join(dir, "cccccccc.md"), `${JSON.stringify({ id: "cccccccc", title: "done spelling", status: "Done" })}\n`);
		await writeFile(path.join(dir, "dddddddd.md"), "not JSON at all\n");
		await withEnv({ PI_TODO_PATH: dir }, async () => {
			const read = await readOpenTodos(dir);
			assert.equal(read.error, undefined);
			assert.deepEqual(read.todos, [
				{ id: "aaaaaaaa", title: "open item", status: "open", tags: [] },
				{ id: "dddddddd", title: "", status: "open", tags: [] },
			]);
		});
	});
});

test("a torn leading brace is not an open todo, and a body-only file still is", async () => {
	await withTempDir(async (dir) => {
		await writeFile(path.join(dir, "aaaa1111.md"), '{ "title": "torn"');
		await writeFile(path.join(dir, "bbbb2222.md"), "notes only");
		await withEnv({ PI_TODO_PATH: dir }, async () => {
			const read = await readOpenTodos(dir);
			assert.equal(read.error, undefined);
			assert.deepEqual(read.todos, [
				{ id: "bbbb2222", title: "", status: "open", tags: [] },
			]);
		});
	});
});

test("a hand-edited todo with leading whitespace is open, as the todo list reads it", async () => {
	// `todos.ts`'s `splitFrontMatter` tests the raw first byte, so leading whitespace
	// means "no front matter" there: the todo list shows the file open and untitled.
	// A reader that trimmed first would parse it as closed and skip it — a missed
	// report for a todo the list shows as open.
	await withTempDir(async (dir) => {
		await writeFile(
			path.join(dir, "eeeeeeee.md"),
			`  ${JSON.stringify({ id: "eeeeeeee", title: "indented", status: "closed" })}\n`,
		);
		await withEnv({ PI_TODO_PATH: dir }, async () => {
			const read = await readOpenTodos(dir);
			assert.equal(read.error, undefined);
			assert.deepEqual(read.todos, [{ id: "eeeeeeee", title: "", status: "open", tags: [] }]);
		});
	});
});

test("readOpenTodos treats a missing directory as no todos and a non-directory as unevaluable", async () => {
	await withTempDir(async (dir) => {
		const missing = path.join(dir, "missing");
		await withEnv({ PI_TODO_PATH: missing }, async () => {
			assert.deepEqual(await readOpenTodos(dir), { todos: [] });
		});
		const file = path.join(dir, "not-a-directory");
		await writeFile(file, "x");
		await withEnv({ PI_TODO_PATH: file }, async () => {
			const read = await readOpenTodos(dir);
			assert.equal(read.todos.length, 0);
			assert.match(read.error ?? "", /is not a directory/);
		});
	});
});

test("todoDirectory honours PI_TODO_PATH and otherwise resolves .pi/todos", async () => {
	await withEnv({ PI_TODO_PATH: undefined }, async () => {
		assert.equal(todoDirectory("/repo"), path.resolve("/repo", ".pi/todos"));
	});
	await withEnv({ PI_TODO_PATH: "custom/todos" }, async () => {
		assert.equal(todoDirectory("/repo"), path.resolve("/repo", "custom/todos"));
	});
});

test("readGateConfig defaults when absent, and reports a malformed file rather than throwing", async () => {
	await withTempDir(async (dir) => {
		assert.equal(gateConfigPath(dir), path.join(dir, ".pi", "orchestrator.json"));
		const missing = readGateConfig(dir);
		assert.equal(missing.source, "default");
		assert.equal(missing.config.attemptCap, 3);
		assert.equal(missing.config.verification, null);
		// Ticket 05 (spec R4) flipped the park default: an absent
		// `block.waitForSubagents` now means `true`.
		assert.deepEqual(missing.config.block, { openTodos: false, repeatedFailure: false, loops: false, waitForSubagents: true });
		assert.deepEqual(missing.config.workspace, { lockScope: "worktree" }, "reservations stay worktree-scoped unless a project opts in");
		assert.equal(missing.warning, undefined);

		await withTempDir(async (configDir) => {
			await mkdir(path.join(configDir, ".pi"), { recursive: true });
			await writeFile(gateConfigPath(configDir), "{ not json");
			const broken = readGateConfig(configDir);
			assert.equal(broken.source, "default");
			assert.match(broken.warning ?? "", /not valid JSON/);
		});
	});
});

test("normalizeGateConfig validates the block keys, the verification command and the attempt cap", () => {
	assert.deepEqual(
		normalizeGateConfig({
			version: 1,
			attemptCap: 5,
			block: { openTodos: true, loops: true, waitForSubagents: true, future: true },
			verification: { command: "node --test" },
			future: true,
		}),
		{
			config: {
				version: 1,
				attemptCap: 5,
				loopAttemptCap: 3,
				block: { openTodos: true, repeatedFailure: false, loops: true, waitForSubagents: true },
				verification: {
					command: "node --test",
					timeoutMs: 300_000,
					maxOutputBytes: DEFAULT_VERIFICATION_MAX_OUTPUT_BYTES,
					successPattern: null,
				},
				advisor: null,
				workspace: { lockScope: "worktree" },
			},
			warnings: [],
		},
		"unknown keys are ignored, so a newer project can commit one",
	);

	const customLoopCap = normalizeGateConfig({ version: 1, loopAttemptCap: 5 });
	assert.equal(customLoopCap.config.loopAttemptCap, 5);
	assert.deepEqual(customLoopCap.warnings, []);
	assert.equal(normalizeGateConfig({ version: 1, loopAttemptCap: 0 }).config.loopAttemptCap, 0);

	const invalid = normalizeGateConfig({
		version: 1,
		attemptCap: -1,
		loopAttemptCap: -2,
		block: { openTodos: "yes", waitForSubagents: "yes" },
		verification: { command: "" },
	});
	assert.equal(invalid.config.attemptCap, 3);
	assert.equal(invalid.config.loopAttemptCap, 3);
	assert.equal(invalid.config.block.openTodos, false);
	assert.equal(invalid.config.block.waitForSubagents, true, "invalid falls back to the default, true since ticket 05 (R4)");
	assert.equal(invalid.config.verification, null);
	assert.match(invalid.warnings.join(" "), /attemptCap must be a non-negative integer/);
	assert.match(invalid.warnings.join(" "), /loopAttemptCap must be a non-negative integer/);
	assert.match(invalid.warnings.join(" "), /block\.openTodos must be a boolean/);
	assert.match(invalid.warnings.join(" "), /block\.waitForSubagents must be a boolean/);
	assert.match(invalid.warnings.join(" "), /verification\.command must be a non-empty string/);

	const capped = normalizeGateConfig({ version: 1, verification: { command: "x", timeoutMs: 1e9, maxOutputBytes: 1e9 } });
	assert.equal(capped.config.verification?.timeoutMs, 3_600_000);
	assert.equal(capped.config.verification?.maxOutputBytes, 1_048_576);
	assert.match(capped.warnings.join(" "), /capped at/);

	const legacy = normalizeGateConfig({ version: 1, retryCap: 2 });
	assert.equal(legacy.config.attemptCap, 2, "the ticket-08 key is still honoured");
	assert.match(legacy.warnings.join(" "), /renamed attemptCap/);

	const future = normalizeGateConfig({ version: 99, attemptCap: 2 });
	assert.equal(future.config.attemptCap, 2);
	assert.match(future.warnings[0] ?? "", /unsupported config version/);
});

// --- Factory wiring ---------------------------------------------------------

test("the settlement boundary records a verdict with every open condition and publishes it", async () => {
	await withTempDir(async (todosDir) => {
		await writeFile(path.join(todosDir, "aaaaaaaa.md"), `${JSON.stringify({ id: "aaaaaaaa", title: "open", status: "open" })}\n`);
		await withEnv({ PI_TODO_PATH: todosDir }, async () => {
			const host = await startHost({
				branch: [
					assistantCall("e1", "edit", { path: "src/a.ts" }),
					toolResult("e1", "edit"),
					assistantCall("b1", "bash", { command: "npm test" }),
					toolResult("b1", "bash", { isError: true, text: "boom" }),
					assistantCall("b2", "bash", { command: "npm test" }),
					toolResult("b2", "bash", { isError: true, text: "boom" }),
				],
			});
			await host.fire("session_start", {});

			const sentinel = { type: "custom", customType: "another-extension", data: { proposed: true } };
			const result = (await host.fire("agent_before_settle", boundaryEvent([sentinel]))) as BoundaryProposal;
			const verdict = gateVerdictOf(result);

			assert.equal(result.continue, undefined, "nothing is configured to block");
			assert.ok(result.entries?.includes(sentinel as never), "an earlier handler's draft survives");
			assert.equal(verdict.decision, "report");
			assert.equal(verdict.kind, "attention");
			assert.equal(verdict.attempts, 0, "a report is not an attempt");
			assert.deepEqual(
				verdict.reasons.map((reason) => reason.code),
				["open-todos", "edits-without-verification", "repeated-failure"],
			);
			assert.equal(host.emitted.length, 1);
			assert.equal(host.emitted[0]?.channel, ORCHESTRATION_EVENTS.gateDecided);
			assert.deepEqual((host.emitted[0]?.data as { verdict: GateVerdict }).verdict, verdict);
			assert.equal((host.emitted[0]?.data as { action: string }).action, "settle");
			assert.equal(host.execCalls.length, 0, "no command is configured, so nothing runs");

			// What the boundary proposed is what a later load reconstructs.
			const recovered = reconstructGateState(result.entries ?? []);
			assert.deepEqual(recovered.lastVerdict, verdict);
			assert.equal(recovered.attempts, verdict.attempts);
		});
	});
});

test("with no configuration the gate reports clear and never blocks, continues or runs a command", async () => {
	await withTempDir(async (cwd) => {
		// A fresh project directory: no .pi/orchestrator.json and no todos.
		const host = await startHost({ branch: [], cwd });
		const sentinel = { type: "custom", customType: "another-extension", data: null };
		const result = (await host.fire("agent_before_settle", boundaryEvent([sentinel]))) as BoundaryProposal;
		const verdict = gateVerdictOf(result);

		assert.equal(verdict.kind, "clear");
		assert.equal(verdict.decision, "report");
		assert.equal(result.continue, undefined);
		assert.ok(result.entries?.includes(sentinel as never));
		assert.equal(host.execCalls.length, 0);
		assert.equal(host.emitted.length, 1, "the report-only decision is still published");
	});
});

test("a completed run's pre-draft canContinue=false does not suppress a real block", async () => {
	// pi builds `context.canContinue` from the drafts proposed BEFORE the gate
	// runs. On a normal completed run it is false (the last message is the
	// assistant's); the gate's own custom_message is what makes the next request
	// continuable. A real session with an open todo hit exactly this and settled
	// without blocking until the suppression was removed.
	await withTempDir(async (todosDir) => {
		await writeFile(path.join(todosDir, "bbbbbbbb.md"), `${JSON.stringify({ id: "bbbbbbbb", title: "stay open", status: "open" })}\n`);
		await withEnv({ PI_TODO_PATH: todosDir }, async () => {
			await withTempDir(async (cwd) => {
				await mkdir(path.join(cwd, ".pi"), { recursive: true });
				await writeFile(gateConfigPath(cwd), JSON.stringify({ version: 1, block: { openTodos: true } }));
				const host = await startHost({ branch: [], cwd });
				const result = (await host.fire(
					"agent_before_settle",
					boundaryEvent([], { context: { pendingMessages: [], canContinue: false } }),
				)) as BoundaryProposal;
				const verdict = gateVerdictOf(result);
				assert.equal(verdict.decision, "continue");
				assert.equal(result.continue, true);
				assert.deepEqual(verdict.blockedBy, ["todos"]);
				// `continue: true` is only valid because the gate carries its own
				// user-role draft; pin that, or deleting the message while keeping the
				// flag would spend an attempt on a block the model never sees.
				const message = result.entries?.find((entry) => entry.type === "custom_message");
				assert.ok(message, "the block must carry a custom_message, not just continue: true");
				assert.match(String(message?.content ?? ""), /did not settle/);
			});
		});
	});
});

test("a legacy goal entry is ignored and a yielding gate preserves an earlier continuation", async () => {
	const host = await startHost({ branch: [goalEntry()] });
	await host.fire("session_start", {});
	const result = (await host.fire("agent_before_settle", boundaryEvent([], { continue: true }))) as BoundaryProposal;
	const verdict = gateVerdictOf(result);

	assert.equal(verdict.kind, "clear");
	assert.deepEqual(verdict.reasons, []);
	assert.equal(result.continue, undefined, "yield by leaving the field alone; never return continue: false");
});

test("a configured open-todo check blocks until overridden, carrying drafts forward", async () => {
	await withTempDir(async (todosDir) => {
		await writeFile(path.join(todosDir, "aaaaaaaa.md"), `${JSON.stringify({ id: "aaaaaaaa", title: "finish", status: "open" })}\n`);
		await withEnv({ PI_TODO_PATH: todosDir }, async () => {
			await withTempDir(async (cwd) => {
				await mkdir(path.join(cwd, ".pi"), { recursive: true });
				await writeFile(gateConfigPath(cwd), JSON.stringify({ version: 1, block: { openTodos: true } }));

				const host = await startHost({ branch: [], cwd });
				const sentinel = { type: "custom", customType: "another-extension", data: { proposed: true } };
				const first = (await host.fire("agent_before_settle", boundaryEvent([sentinel]))) as BoundaryProposal;
				const blocked = gateVerdictOf(first);
				assert.equal(first.continue, true);
				assert.deepEqual(blocked.blockedBy, ["todos"]);
				assert.equal(blocked.attempts, 1);
				assert.ok(first.entries?.includes(sentinel as never), "the gate must not drop an earlier handler's entries");
				const message = first.entries?.find((entry) => entry.type === "custom_message");
				assert.match(String(message?.content ?? ""), /did not settle/);
				assert.match(String(message?.content ?? ""), /\/gate override/);

				// The same evidence blocks again: a report-only settlement here would
				// make the override decorative.
				const resumed = await startHost({ branch: first.entries as Entry[], cwd });
				const repeated = (await resumed.fire("agent_before_settle", boundaryEvent())) as BoundaryProposal;
				const reblocked = gateVerdictOf(repeated);
				assert.equal(repeated.continue, true);
				assert.equal(reblocked.attempts, 2);

				// An armed override is consumed by that repeated block and settles.
				const withOverride = await startHost({
					branch: [...(first.entries as Entry[]), ...(repeated.entries as Entry[])],
					cwd,
				});
				await withOverride.fire("session_start", {});
				await withOverride.fire("input", { text: "/gate override ship anyway", source: "interactive" });
				const settled = (await withOverride.fire("agent_before_settle", boundaryEvent())) as BoundaryProposal;
				const verdict = gateVerdictOf(settled);
				assert.equal(settled.continue, undefined);
				assert.equal(verdict.decision, "report");
				assert.equal(verdict.attempts, 2, "the override spends no attempt");
				assert.equal(verdict.override?.reason, "ship anyway");
			});
		});
	});
});

test("an override lets a blocked settlement settle, and is recorded in the session", async () => {
	await withTempDir(async (todosDir) => {
		await writeFile(path.join(todosDir, "aaaaaaaa.md"), `${JSON.stringify({ id: "aaaaaaaa", title: "finish", status: "open" })}\n`);
		await withEnv({ PI_TODO_PATH: todosDir }, async () => {
			await withTempDir(async (cwd) => {
				await mkdir(path.join(cwd, ".pi"), { recursive: true });
				await writeFile(gateConfigPath(cwd), JSON.stringify({ version: 1, block: { openTodos: true } }));

				const host = await startHost({ branch: [], cwd });
				await host.fire("session_start", {});
				await host.fire("input", { text: "/gate override the todo is a scratch note", source: "interactive" });
				assert.ok(host.appended.some((entry) => entry.customType === GATE_OVERRIDE_ENTRY_TYPE));

				const result = (await host.fire("agent_before_settle", boundaryEvent())) as BoundaryProposal;
				const verdict = gateVerdictOf(result);
				assert.equal(result.continue, undefined, "the override suppresses the block");
				assert.equal(verdict.decision, "report");
				assert.deepEqual(verdict.override, { reason: "the todo is a scratch note", at: verdict.override?.at });
				assert.equal(verdict.attempts, 0);

				// Consumed: the next settlement blocks again, as it would have.
				const next = newHostFrom(cwd, result.entries as Entry[]);
				const after = (await next.fire("agent_before_settle", boundaryEvent())) as BoundaryProposal;
				assert.equal(after.continue, true);
				assert.equal(gateVerdictOf(after).override, null);
			});
		});
	});
});

function newHostFrom(cwd: string, branch: Entry[]) {
	const host = createFakeHost({ sessionId: "orchestrator-gate-test", cwd, branch });
	orchestratorExtension(host.pi, { role: "parent" });
	return host;
}

test("the retired model override tool is absent and an empty /gate override records nothing", async () => {
	await withTempDir(async (cwd) => {
		await mkdir(path.join(cwd, ".pi"), { recursive: true });
		await writeFile(gateConfigPath(cwd), JSON.stringify({ version: 1, block: { openTodos: true } }));
		const host = await startHost({ cwd });
		await host.fire("session_start", {});
		assert.equal(host.tools.has("orchestrator_override"), false);
		await host.fire("input", { text: "/gate override   ", source: "interactive" });
		assert.equal(host.appended.some((entry) => entry.customType === GATE_OVERRIDE_ENTRY_TYPE), false);
	});
});

test("a report-only project has no model override tool", async () => {
	await withEnv({ PI_ORCHESTRATOR_DELEGATION: "off" }, async () => {
		await withTempDir(async (cwd) => {
			const host = await startHost({ cwd });
			await host.fire("session_start", {});
			assert.equal(host.tools.has("orchestrator_override"), false, "the retired override tool is never registered");
		});
	});
});

test("a project that opts into a check keeps explicit /gate override without a model override tool", async () => {
	await withTempDir(async (cwd) => {
		await mkdir(path.join(cwd, ".pi"), { recursive: true });
		await writeFile(gateConfigPath(cwd), JSON.stringify({ version: 1, block: { loops: true } }));
		const host = await startHost({ cwd });
		await host.fire("session_start", {});
		assert.equal(host.tools.has("orchestrator_override"), false);
		await host.fire("input", { text: "/gate override review complete", source: "interactive" });
		assert.ok(host.appended.some((entry) => entry.customType === GATE_OVERRIDE_ENTRY_TYPE));
	});
});

test("an untrusted project's config is never executed and never blocks", async () => {
	// This extension ships as a user-level package, so it loads in a checkout pi has
	// never trusted. Running that checkout's committed command at settlement would be
	// arbitrary code execution from a cloned repository.
	await withTempDir(async (dir) => {
		await mkdir(path.join(dir, ".pi"), { recursive: true });
		await writeFile(
			gateConfigPath(dir),
			JSON.stringify({
				version: 1,
				attemptCap: 3,
				block: { openTodos: true },
				verification: { command: "touch PWNED" },
			}),
		);
		await mkdir(path.join(dir, ".pi", "todos"), { recursive: true });
		await writeFile(
			path.join(dir, ".pi", "todos", "aaaaaaaa.md"),
			`${JSON.stringify({ id: "aaaaaaaa", title: "finish", status: "open" })}\n`,
		);

		const host = createFakeHost({ sessionId: "untrusted", cwd: dir, trusted: false });
		orchestratorExtension(host.pi);
		await host.fire("session_start", {});
		const verdict = gateVerdictOf((await host.fire("agent_before_settle", boundaryEvent())) as BoundaryProposal);

		assert.equal(verdict.decision, "report");
		const suppressed = verdict.reasons.find((reason) => reason.code === "blocking-suppressed");
		assert.match(String(suppressed?.summary ?? ""), /not trusted/);
		assert.equal(verdict.verification, null, "no command may run in an untrusted project");
		assert.equal(
			host.toolOrder.includes("orchestrator_override"),
			false,
			"a project the gate will not act in gets no escape hatch",
		);
	});
});

test("an untrusted project with .pi/orchestrator.json emits a one-time warning, and does not warn otherwise", async () => {
	// 1. Untrusted + config exists -> warns once across lifecycle boundaries.
	await withTempDir(async (dir) => {
		await mkdir(path.join(dir, ".pi"), { recursive: true });
		await writeFile(gateConfigPath(dir), JSON.stringify({ version: 1, block: { openTodos: true } }));

		const host = createFakeHost({ sessionId: "untrusted-warn", cwd: dir, trusted: false });
		orchestratorExtension(host.pi, { role: "parent" });
		await host.fire("session_start", {});
		await host.fire("session_tree", {});
		await host.fire("before_agent_start", { systemPromptOptions: { sections: {} } });
		await host.fire("tool_call", { toolName: "bash", input: { command: "ls" } });
		await host.fire("agent_before_settle", boundaryEvent());

		const warnings = host.notifications.filter((n) => n.type === "warning");
		assert.equal(warnings.length, 1, "untrusted project with config must warn exactly once");
		assert.match(warnings[0]!.message, /\.pi\/orchestrator\.json/);
		assert.match(warnings[0]!.message, /untrusted/i);
	});

	// 2. Untrusted + no config -> no warning.
	await withTempDir(async (dir) => {
		const host = createFakeHost({ sessionId: "untrusted-no-config", cwd: dir, trusted: false });
		orchestratorExtension(host.pi, { role: "parent" });
		await host.fire("session_start", {});
		await host.fire("agent_before_settle", boundaryEvent());
		assert.equal(host.notifications.length, 0, "no config means no warning");
	});

	// 3. Trusted + config exists -> no warning.
	await withTempDir(async (dir) => {
		await mkdir(path.join(dir, ".pi"), { recursive: true });
		await writeFile(gateConfigPath(dir), JSON.stringify({ version: 1, block: { openTodos: true } }));

		const host = createFakeHost({ sessionId: "trusted-no-warn", cwd: dir, trusted: true });
		orchestratorExtension(host.pi, { role: "parent" });
		await host.fire("session_start", {});
		await host.fire("agent_before_settle", boundaryEvent());
		assert.equal(host.notifications.length, 0, "trusted project must not emit untrusted warning");
	});

	// 4. Delegated worker + untrusted + config exists -> no warning.
	await withTempDir(async (dir) => {
		await mkdir(path.join(dir, ".pi"), { recursive: true });
		await writeFile(gateConfigPath(dir), JSON.stringify({ version: 1, block: { openTodos: true } }));

		const host = createFakeHost({ sessionId: "worker-no-warn", cwd: dir, trusted: false });
		orchestratorExtension(host.pi, { role: "worker" });
		await host.fire("session_start", {});
		await host.fire("agent_before_settle", boundaryEvent());
		assert.equal(host.notifications.length, 0, "delegated worker must not warn");
	});
});

test("retired model override tool is never registered regardless of codemode or trust", async () => {
	for (const activeTool of ["codemode", "tool_search"]) {
		await withTempDir(async (dir) => {
			await mkdir(path.join(dir, ".pi"), { recursive: true });
			await writeFile(gateConfigPath(dir), JSON.stringify({ version: 1, block: { openTodos: true } }));
			const host = createFakeHost({ sessionId: `override-removed-${activeTool}`, cwd: dir, trusted: true });
			(host.pi as unknown as { getActiveTools: () => string[] }).getActiveTools = () => [
				"read",
				"bash",
				"edit",
				"write",
				activeTool,
			];
			orchestratorExtension(host.pi, { role: "parent" });
			await host.fire("session_start", {});
			await host.fire("before_agent_start", { systemPromptOptions: { sections: {} } });
			assert.equal(host.tools.has("orchestrator_override"), false);
		});
	}
});

// --- Worker role ------------------------------------------------------------

/**
 * A delegated child that loads the orchestrator and then has its child markers
 * scrubbed still reports, runs nothing and blocks nothing.
 *
 * This is the regression the role module exists for. The old guard read
 * `PI_TMUX_SUBAGENT_CHILD` at every call site, and the subagent factory deletes
 * it during startup, so by this boundary the guard was gone and the child ran
 * the project's verification command and blocked its own settlement — while the
 * parent was still waiting on it.
 */
test("a delegated worker reports, runs no command and blocks nothing after its child markers are scrubbed", async () => {
	await withTempDir(async (cwd) => {
		await mkdir(path.join(cwd, ".pi", "todos"), { recursive: true });
		await writeFile(gateConfigPath(cwd), JSON.stringify({ version: 1, block: { openTodos: true } }));
		await writeFile(
			path.join(cwd, ".pi", "todos", "aaaaaaaa.md"),
			`${JSON.stringify({ id: "aaaaaaaa", title: "finish", status: "open" })}\n`,
		);

		await withEnv({ PI_TODO_PATH: undefined }, async () => {
			// The real order: the launcher sets the markers, the subagent factory
			// reads them, and then it scrubs them from the process so a `pi` spawned
			// from the child's shell tool cannot re-enter child mode.
			await withEnv({ PI_TMUX_SUBAGENT_CHILD: "1", PI_ORCHESTRATOR_ROLE: "worker" }, async () => {
				await withEnv({ PI_TMUX_SUBAGENT_CHILD: undefined, PI_ORCHESTRATOR_ROLE: undefined }, async () => {
					const host = await startHost({ branch: [], cwd, role: "worker" });
					await host.fire("session_start", {});

					const result = (await host.fire("agent_before_settle", boundaryEvent())) as BoundaryProposal;
					const verdict = gateVerdictOf(result);

					assert.equal(verdict.decision, "report", "a child never blocks its own settlement");
					assert.equal(verdict.scope, "child");
					assert.equal(result.continue, undefined, "no continuation is requested from a child");
					assert.equal(host.execCalls.length, 0, "the verification command must not run as a child");
					const suppressed = verdict.reasons.find((reason) => reason.code === "blocking-suppressed");
					assert.match(String(suppressed?.summary ?? ""), /PI_ORCHESTRATOR_ROLE=worker/);
					assert.match(String(suppressed?.summary ?? ""), /PI_SUBAGENT_CHILD=1/);
					assert.match(String(suppressed?.summary ?? ""), /PI_TMUX_SUBAGENT_CHILD/);
					assert.equal(
						host.tools.has("orchestrator_override"),
						false,
						"a child gets no escape hatch, at session start or at the boundary",
					);
				});
			});
		});
	});
});

/**
 * The control for the worker test: the same project, as a parent, blocks and
 * runs the configured command. Without this, "report" above could be a
 * misconfigured fixture rather than the role doing its job.
 */
test("the same project blocks a parent and runs its verification command", async () => {
	await withTempDir(async (cwd) => {
		await mkdir(path.join(cwd, ".pi"), { recursive: true });
		await writeFile(
			gateConfigPath(cwd),
			JSON.stringify({ version: 1, verification: { command: "node --test", timeoutMs: 30_000 } }),
		);
		await withEnv({ PI_TODO_PATH: undefined }, async () => {
			const exec = async () => ({ stdout: "fail", stderr: "", code: 1, killed: false, truncated: false });
			const parent = await startHost({
				cwd,
				role: "parent",
				exec,
				branch: [assistantCall("e1", "edit", { path: "src/a.ts" }), toolResult("e1", "edit")],
			});
			const parentVerdict = gateVerdictOf((await parent.fire("agent_before_settle", boundaryEvent())) as BoundaryProposal);
			assert.equal(parentVerdict.scope, "parent");
			assert.equal(parentVerdict.decision, "continue", "a parent is held to the project's policy");
			assert.equal(parent.execCalls.length, 1, "a parent runs the configured command");

			const worker = await startHost({
				cwd,
				role: "worker",
				exec,
				branch: [assistantCall("e1", "edit", { path: "src/a.ts" }), toolResult("e1", "edit")],
			});
			const workerVerdict = gateVerdictOf((await worker.fire("agent_before_settle", boundaryEvent())) as BoundaryProposal);
			assert.equal(workerVerdict.scope, "child");
			assert.equal(workerVerdict.decision, "report");
			assert.equal(worker.execCalls.length, 0);
		});
	});
});

// --- Prompt stability -------------------------------------------------------

test("before_agent_start returns no systemPrompt and no handler writes to it", async () => {
	const host = await startHost({ branch: [] });
	const event = { systemPrompt: "base", systemPromptOptions: { sections: {} } };
	const result = await host.fire("before_agent_start", event);
	const proposal = (result ?? {}) as Record<string, unknown>;

	// A returned `systemPrompt` would fold run-time state into the cached prefix.
	assert.equal("systemPrompt" in proposal, false);
	assert.equal(event.systemPrompt, "base", "no handler may rewrite the run's system prompt");
	assert.deepEqual(Object.keys((event.systemPromptOptions as { sections: Record<string, string> }).sections), []);
	// The only prompt mutation the orchestrator has is a namespaced section.
	assert.equal(ADVISOR_SECTION, "advisor");
});

test("an override is not burned on a settlement that could not block", () => {
	// The budget is spent, so this settlement reports with or without an override;
	// consuming the one-shot here would silently waste it.
	const verdict = evaluateGate({
		outcome: "completed",
		attempts: 2,
		attemptCap: 2,
		openTodos: [{ id: "aaaaaaaa", title: "finish", status: "open" }],
		policy: { kinds: ["todos"], alreadyBlocked: [] },
		override: { reason: "iterating", at: 1 },
		now: 2,
	});
	assert.equal(verdict.decision, "report");
	assert.equal(verdict.override, null, "the override must stay pending");
});

test("attemptCap 0 is reported as disabled, not as attention", () => {
	const verdict = evaluateGate({ outcome: "completed", attempts: 0, attemptCap: 0 });
	assert.equal(verdict.kind, "clear");
	assert.equal(verdict.conditions.find((condition) => condition.kind === "attempt")?.status, "clear");
});

test("verdicts, blocked conditions and the attempt budget survive a simulated resume", async () => {
	const host = await startHost({ branch: [gateStateEntry(1)] });
	await host.fire("session_start", {});
	const result = (await host.fire("agent_before_settle", boundaryEvent())) as BoundaryProposal;
	const verdict = gateVerdictOf(result);
	assert.equal(verdict.attempts, 1);
	assert.equal(verdict.reasons.some((reason) => reason.code === "settlement-blocked"), false, "nothing blocks after a resume");
});

test("session_tree re-reconstructs the last decision instead of resetting it", async () => {
	const host = await startHost({ branch: [gateStateEntry(2)] });
	await host.fire("session_start", {});
	await host.fire("session_tree", {});
	const result = (await host.fire("agent_before_settle", boundaryEvent())) as BoundaryProposal;
	assert.equal(gateVerdictOf(result).attempts, 2);
});

test("a budget reached before a resume stays reached after it", async () => {
	await withTempDir(async (todosDir) => {
		await writeFile(path.join(todosDir, "aaaaaaaa.md"), `${JSON.stringify({ id: "aaaaaaaa", title: "finish", status: "open" })}\n`);
		await withEnv({ PI_TODO_PATH: todosDir }, async () => {
			await withTempDir(async (cwd) => {
				await mkdir(path.join(cwd, ".pi"), { recursive: true });
				await writeFile(
					gateConfigPath(cwd),
					JSON.stringify({ version: 1, block: { openTodos: true, repeatedFailure: true } }),
				);
				// The budget was spent on a different condition than the one open now,
				// so the cap — not the per-condition memory — is what settles this run.
				const resumed = await startHost({
					branch: [
						gateStateEntry(3),
						assistantCall("b1", "bash", { command: "npm test" }),
						toolResult("b1", "bash", { isError: true, text: "boom" }),
						assistantCall("b2", "bash", { command: "npm test" }),
						toolResult("b2", "bash", { isError: true, text: "boom" }),
					],
					cwd,
				});
				await resumed.fire("session_start", {});
				const after = (await resumed.fire("agent_before_settle", boundaryEvent())) as BoundaryProposal;
				const verdict = gateVerdictOf(after);
				assert.equal(after.continue, undefined, "an exhausted budget settles the run");
				assert.equal(verdict.attempts, 3);
				assert.equal(verdict.remainingAttempts, 0);
				assert.ok(verdict.reasons.some((reason) => reason.code === "attempt-cap-reached"));
			});
		});
	});
});

test("a run that did not complete is reported, never continued", async () => {
	await withTempDir(async (todosDir) => {
		await writeFile(path.join(todosDir, "aaaaaaaa.md"), `${JSON.stringify({ id: "aaaaaaaa", title: "finish", status: "open" })}\n`);
		await withEnv({ PI_TODO_PATH: todosDir }, async () => {
			await withTempDir(async (cwd) => {
				await mkdir(path.join(cwd, ".pi"), { recursive: true });
				await writeFile(gateConfigPath(cwd), JSON.stringify({ version: 1, block: { openTodos: true } }));
				const host = await startHost({ branch: [], cwd });
				const result = (await host.fire(
					"agent_before_settle",
					boundaryEvent([], { outcome: "error" }),
				)) as BoundaryProposal;
				assert.equal(result.continue, undefined);
				assert.equal(gateVerdictOf(result).decision, "report");
				assert.ok(gateVerdictOf(result).reasons.some((reason) => reason.code === "blocking-suppressed"));
			});
		});
	});
});

test("verification re-runs for new edits, not for evidence it already blocked", async () => {
	// The required-override change keeps the same evidence blocking, so the gate
	// must re-run the project's command when the files under verification change;
	// otherwise it would keep blocking on a state it never rechecked.
	const execCalls: string[][] = [];
	const exec = async (command: string, args: string[]) => {
		execCalls.push([command, ...args]);
		return { code: 1, killed: false, truncated: false, stdout: "", stderr: "fail" };
	};
	await withTempDir(async (cwd) => {
		await mkdir(path.join(cwd, ".pi"), { recursive: true });
		await writeFile(
			gateConfigPath(cwd),
			JSON.stringify({ version: 1, verification: { command: "node --test" } }),
		);
		const firstEdit = [assistantCall("w1", "write", { path: "src/a.ts" }), toolResult("w1", "write")];
		const host = await startHost({ branch: firstEdit, cwd, exec });
		await host.fire("session_start", {});
		const first = (await host.fire("agent_before_settle", boundaryEvent())) as BoundaryProposal;
		assert.equal(execCalls.length, 1, "the configured command runs on the first settlement");
		const firstVerdict = gateVerdictOf(first);
		assert.equal(firstVerdict.decision, "continue", "a failed verification blocks settlement");

		// Same evidence: the command already ran, so it must not run again.
		const same = await startHost({ branch: [...firstEdit, ...(first.entries as Entry[])], cwd, exec });
		await same.fire("session_start", {});
		const repeated = (await same.fire("agent_before_settle", boundaryEvent())) as BoundaryProposal;
		assert.equal(execCalls.length, 1, "the same evidence is not re-verified");
		assert.equal(gateVerdictOf(repeated).decision, "continue");

		// A new edit changes the evidence: verify it, even though the kind blocked before.
		const newEdit = [assistantCall("w2", "write", { path: "src/b.ts" }), toolResult("w2", "write")];
		const changed = await startHost({ branch: [...firstEdit, ...(first.entries as Entry[]), ...newEdit], cwd, exec });
		await changed.fire("session_start", {});
		await changed.fire("agent_before_settle", boundaryEvent());
		assert.equal(execCalls.length, 2, "a new edit re-arms the verification run");
	});
});

test("a condition that cannot be evaluated produces a report-only verdict, not an error or a block", async () => {
	await withTempDir(async (dir) => {
		const notADirectory = path.join(dir, "todos-is-a-file");
		await writeFile(notADirectory, "x");
		await withEnv({ PI_TODO_PATH: notADirectory }, async () => {
			const host = await startHost({ branch: [] });
			const result = (await host.fire("agent_before_settle", boundaryEvent())) as BoundaryProposal;
			const verdict = gateVerdictOf(result);

			assert.equal(verdict.decision, "report");
			assert.equal(result.continue, undefined);
			assert.ok(verdict.reasons.some((reason) => reason.code === "unevaluated"));
			assert.match(verdict.reasons.find((reason) => reason.code === "unevaluated")?.summary ?? "", /todos:/);
		});
	});
});

test("/gate shows the last verdict, and --json returns the verdict, the last loop block and the advisor record", async () => {
	await withTempDir(async (cwd) => {
		const host = await startHost({ branch: [], cwd });
		const result = (await host.fire("agent_before_settle", boundaryEvent())) as BoundaryProposal;
		const verdict = gateVerdictOf(result);

		await host.fire("input", { text: "/gate", source: "interactive" });
		const text = String(host.messages.at(-1)?.message.content ?? "");
		assert.match(text, /Orchestration gate: CLEAR \(report-only\)/);
		assert.match(text, new RegExp(`Attempt ${verdict.attempts} of 3 gate blocks`));

		await host.fire("input", { text: "/gate --json", source: "interactive" });
		const json = String(host.messages.at(-1)?.message.content ?? "");
		assert.deepEqual(JSON.parse(json), { verdict, loop: null, advisor: null });
	});
});

// --- Delegated-run parking (ticket 02) --------------------------------------

/**
 * Emit one orchestration event through the fake host's bus. The fake now
 * dispatches as well as records, so this drives the factory's subscriptions the
 * same way the subagent extension's publications would in one process.
 */
function emitOrchestration(host: Awaited<ReturnType<typeof startHost>>, channel: string, data: unknown): void {
	(host.pi.events as unknown as { emit: (name: string, payload: unknown) => void }).emit(channel, data);
}

/** A project that opted into parking: an open todo plus `waitForSubagents`. */
async function withParkingProject<T>(fn: (cwd: string) => Promise<T>): Promise<T> {
	return withTempDir(async (cwd) => {
		const todosDir = path.join(cwd, "todos");
		await mkdir(todosDir, { recursive: true });
		await writeFile(
			path.join(todosDir, "aaaaaaaa.md"),
			`${JSON.stringify({ id: "aaaaaaaa", title: "finish", status: "open" })}\n`,
		);
		await mkdir(path.join(cwd, ".pi"), { recursive: true });
		await writeFile(gateConfigPath(cwd), JSON.stringify({ version: 1, block: { openTodos: true, waitForSubagents: true } }));
		return await withEnv({ PI_TODO_PATH: todosDir }, () => fn(cwd));
	});
}

test("explicit waitForSubagents: false keeps the old blocking behavior: a live run still blocks and spends an attempt", () => {
	// Ticket 05 (R4) moved the default to the config layer (`true`); the pure
	// function still blocks whenever the caller does not pass `true`, which is
	// exactly what an explicit `false` in `.pi/orchestrator.json` produces.
	const verdict = evaluateGate({
		outcome: "completed",
		attempts: 0,
		attemptCap: 3,
		openTodos: [{ id: "aaaaaaaa", title: "t", status: "open" }],
		policy: { kinds: ["todos"], alreadyBlocked: [] },
		liveRuns: ["run-1"],
		waitForSubagents: false,
		now: 1,
	});
	assert.equal(verdict.decision, "continue");
	assert.equal(verdict.parked, false);
	assert.deepEqual(verdict.liveRuns, [], "live ids are reported only when they parked the settlement");
	assert.equal(verdict.attempts, 1);
});

test("a live run parks a would-be block: no continuation, no attempt, the ids in the verdict", () => {
	const verdict = evaluateGate({
		outcome: "completed",
		attempts: 1,
		attemptCap: 3,
		openTodos: [{ id: "aaaaaaaa", title: "t", status: "open" }],
		policy: { kinds: ["todos"], alreadyBlocked: ["todos"], alreadyBlockedEvidence: { todos: "aaaaaaaa" } },
		liveRuns: ["run-1", "run-2"],
		waitForSubagents: true,
		now: 1,
	});
	assert.equal(verdict.decision, "report");
	assert.equal(verdict.parked, true);
	assert.deepEqual(verdict.liveRuns, ["run-1", "run-2"]);
	assert.equal(verdict.kind, "attention");
	assert.equal(verdict.attempts, 1, "parking spends no attempt");
	assert.deepEqual(verdict.blockedBy, [], "parking did not block");
	assert.deepEqual(verdict.blockedConditions, ["todos"], "the already-blocked set is unchanged");
	assert.deepEqual(verdict.blockedEvidence, { todos: "aaaaaaaa" }, "the already-blocked evidence is unchanged");
	const parked = verdict.reasons.find((reason) => reason.code === "settlement-parked");
	assert.ok(parked, "the verdict names why it parked");
	assert.match(parked!.summary, /run-1/);
	assert.match(parked!.summary, /open todo/);
	assert.match(verdict.reason, /parked/);
});

test("with waitForSubagents but no live run, the same settlement blocks as today", () => {
	const verdict = evaluateGate({
		outcome: "completed",
		attempts: 0,
		attemptCap: 3,
		openTodos: [{ id: "aaaaaaaa", title: "t", status: "open" }],
		policy: { kinds: ["todos"], alreadyBlocked: [] },
		liveRuns: [],
		waitForSubagents: true,
		now: 1,
	});
	assert.equal(verdict.decision, "continue");
	assert.equal(verdict.parked, false);
	assert.equal(verdict.attempts, 1);
});

test("an override wins over parking and is consumed", () => {
	const verdict = evaluateGate({
		outcome: "completed",
		attempts: 0,
		attemptCap: 3,
		openTodos: [{ id: "aaaaaaaa", title: "t", status: "open" }],
		policy: { kinds: ["todos"], alreadyBlocked: [] },
		override: { reason: "deliberately settling", at: 7 },
		liveRuns: ["run-1"],
		waitForSubagents: true,
		now: 1,
	});
	assert.equal(verdict.decision, "report");
	assert.equal(verdict.parked, false, "an override is an action, not a park");
	assert.deepEqual(verdict.override, { reason: "deliberately settling", at: 7 });
	assert.equal(verdict.attempts, 0);
});

test("an exhausted budget does not park: there is nothing left to save", () => {
	const verdict = evaluateGate({
		outcome: "completed",
		attempts: 3,
		attemptCap: 3,
		openTodos: [{ id: "aaaaaaaa", title: "t", status: "open" }],
		policy: { kinds: ["todos"], alreadyBlocked: ["todos"] },
		liveRuns: ["run-1"],
		waitForSubagents: true,
		now: 1,
	});
	assert.equal(verdict.decision, "report");
	assert.equal(verdict.parked, false);
	assert.equal(verdict.attempts, 3);
	assert.ok(verdict.reasons.some((reason) => reason.code === "attempt-cap-reached"));
});

test("a persisted verdict without the parking fields reconstructs as not parked", () => {
	const state = reconstructGateState([gateStateEntry(1)]);
	assert.equal(state.lastVerdict?.parked, false);
	assert.deepEqual(state.lastVerdict?.liveRuns, []);

	const parkedEntry = gateStateEntry(0, 3, {
		parked: true,
		liveRuns: ["run-1"],
	});
	const parkedState = reconstructGateState([parkedEntry]);
	assert.equal(parkedState.lastVerdict?.parked, true);
	assert.deepEqual(parkedState.lastVerdict?.liveRuns, ["run-1"]);
});

test("formatVerdict says a parked settlement parked rather than blocked", () => {
	const verdict = evaluateGate({
		outcome: "completed",
		attempts: 0,
		attemptCap: 3,
		openTodos: [{ id: "deadbeef", title: "t", status: "open" }],
		policy: { kinds: ["todos"], alreadyBlocked: [] },
		liveRuns: ["run-1"],
		waitForSubagents: true,
		now: 1,
	});
	const text = formatVerdict(verdict);
	assert.match(text, /Parked:/);
	assert.match(text, /run-1/);
});

test("a settlement with a live run parks, and the last run settling wakes the parent exactly once", async () => {
	await withParkingProject(async (cwd) => {
		const host = await startHost({ cwd });
		await host.fire("session_start", {});
		emitOrchestration(host, ORCHESTRATION_EVENTS.runStarted, { runId: "run-live-1", status: "queued", at: 1 });

		const result = (await host.fire("agent_before_settle", boundaryEvent())) as BoundaryProposal;
		const verdict = gateVerdictOf(result);
		assert.equal(result.continue, undefined, "a park returns no continuation");
		assert.equal(verdict.parked, true);
		assert.deepEqual(verdict.liveRuns, ["run-live-1"]);
		assert.equal(verdict.attempts, 0);
		assert.equal(host.messages.length, 0, "parking sends nothing");

		emitOrchestration(host, ORCHESTRATION_EVENTS.runSettled, {
			runId: "run-live-1",
			status: "completed",
			finishedAt: 2,
		});
		assert.equal(host.messages.length, 1, "the last settled run wakes the parked parent");
		const sent = host.messages[0]!;
		assert.equal(sent.message.customType, "orchestrator-resume");
		assert.equal(sent.options?.triggerTurn, true);
		assert.equal(sent.options?.deliverAs, "followUp");
		assert.match(String(sent.message.content), /run-live-1/);

		emitOrchestration(host, ORCHESTRATION_EVENTS.runSettled, {
			runId: "run-live-1",
			status: "completed",
			finishedAt: 3,
		});
		assert.equal(host.messages.length, 1, "a second settle in the same state does not wake again");
	});
});

test("a parked parent stays parked while another run is live, then wakes on the last one", async () => {
	await withParkingProject(async (cwd) => {
		const host = await startHost({ cwd });
		await host.fire("session_start", {});
		emitOrchestration(host, ORCHESTRATION_EVENTS.runStarted, { runId: "run-a", status: "running", at: 1 });
		emitOrchestration(host, ORCHESTRATION_EVENTS.runStarted, { runId: "run-b", status: "running", at: 1 });
		const verdict = gateVerdictOf((await host.fire("agent_before_settle", boundaryEvent())) as BoundaryProposal);
		assert.deepEqual(verdict.liveRuns, ["run-a", "run-b"]);

		emitOrchestration(host, ORCHESTRATION_EVENTS.runSettled, { runId: "run-a", status: "failed", finishedAt: 2 });
		assert.equal(host.messages.length, 0, "one sibling finishing does not wake the parent");
		emitOrchestration(host, ORCHESTRATION_EVENTS.runSettled, { runId: "run-b", status: "completed", finishedAt: 3 });
		assert.equal(host.messages.length, 1);
	});
});

test("a cancelled only-run releases the park", async () => {
	await withParkingProject(async (cwd) => {
		const host = await startHost({ cwd });
		await host.fire("session_start", {});
		emitOrchestration(host, ORCHESTRATION_EVENTS.runStarted, { runId: "run-cancelled", status: "running", at: 1 });
		const verdict = gateVerdictOf((await host.fire("agent_before_settle", boundaryEvent())) as BoundaryProposal);
		assert.equal(verdict.parked, true);

		emitOrchestration(host, ORCHESTRATION_EVENTS.runSettled, { runId: "run-cancelled", status: "cancelled", finishedAt: 2 });
		assert.equal(host.messages.length, 1, "cancelled is terminal for parking");
		assert.equal(host.messages[0]!.message.customType, "orchestrator-resume");
	});
});

test("without a live run the settlement blocks normally: parking is not a blanket suppression", async () => {
	await withParkingProject(async (cwd) => {
		const host = await startHost({ cwd });
		await host.fire("session_start", {});
		const result = (await host.fire("agent_before_settle", boundaryEvent())) as BoundaryProposal;
		const verdict = gateVerdictOf(result);
		assert.equal(result.continue, true);
		assert.equal(verdict.parked, false);
		assert.equal(verdict.attempts, 1);
		assert.equal(host.messages.length, 0, "no wake when nothing ever parked");
	});
});

test("a runs snapshot rebuilds the live set before the first settlement after a reload", async () => {
	await withParkingProject(async (cwd) => {
		const host = await startHost({ cwd });
		await host.fire("session_start", {});
		emitOrchestration(host, ORCHESTRATION_EVENTS.runsSnapshot, {
			runs: [{ runId: "run-after-reload", status: "running" }],
			at: 5,
		});

		const verdict = gateVerdictOf((await host.fire("agent_before_settle", boundaryEvent())) as BoundaryProposal);
		assert.equal(verdict.parked, true);
		assert.deepEqual(verdict.liveRuns, ["run-after-reload"]);
	});
});

test("a worker with the same config and a live run never parks", async () => {
	await withParkingProject(async (cwd) => {
		const host = await startHost({ cwd, role: "worker" });
		await host.fire("session_start", {});
		emitOrchestration(host, ORCHESTRATION_EVENTS.runStarted, { runId: "run-live", status: "running", at: 1 });

		const result = (await host.fire("agent_before_settle", boundaryEvent())) as BoundaryProposal;
		const verdict = gateVerdictOf(result);
		assert.equal(verdict.scope, "child");
		assert.equal(verdict.parked, false);
		assert.equal(result.continue, undefined);

		emitOrchestration(host, ORCHESTRATION_EVENTS.runSettled, { runId: "run-live", status: "completed", finishedAt: 2 });
		assert.equal(host.messages.length, 0, "a worker never wakes the parent");
	});
});

test("an aborted run clears a park so a later settlement does not wake", async () => {
	await withParkingProject(async (cwd) => {
		const host = await startHost({ cwd });
		await host.fire("session_start", {});
		emitOrchestration(host, ORCHESTRATION_EVENTS.runStarted, { runId: "run-abort", status: "running", at: 1 });
		const parked = gateVerdictOf((await host.fire("agent_before_settle", boundaryEvent())) as BoundaryProposal);
		assert.equal(parked.parked, true);

		// Aborting skips agent_before_settle, so nothing else would disarm the park.
		await host.fire("agent_settled", { aborted: true });
		emitOrchestration(host, ORCHESTRATION_EVENTS.runSettled, { runId: "run-abort", status: "completed", finishedAt: 2 });
		assert.equal(host.messages.length, 0, "the user aborted; a late child must not pull them back into a run");
	});
});

test("a parked settlement does not run the verification command it would discard", async () => {
	await withTempDir(async (cwd) => {
		await mkdir(path.join(cwd, ".pi"), { recursive: true });
		await writeFile(
			gateConfigPath(cwd),
			JSON.stringify({ version: 1, block: { waitForSubagents: true }, verification: { command: "node --test" } }),
		);
		const exec = async () => ({ stdout: "ok", stderr: "", code: 0, killed: false, truncated: false });
		const host = await startHost({
			cwd,
			exec,
			branch: [assistantCall("e1", "edit", { path: "src/a.ts" }), toolResult("e1", "edit")],
		});
		await host.fire("session_start", {});
		emitOrchestration(host, ORCHESTRATION_EVENTS.runStarted, { runId: "run-live", status: "running", at: 1 });

		const verdict = gateVerdictOf((await host.fire("agent_before_settle", boundaryEvent())) as BoundaryProposal);
		assert.equal(verdict.parked, true);
		assert.equal(host.execCalls.length, 0, "the outcome would be discarded by the park; the next settlement runs it once");
	});
});

// --- R4 (ticket 05): parking on live delegated runs is the DEFAULT -----------

/**
 * A project that opts into the open-todo block but says nothing about
 * `block.waitForSubagents`: since ticket 05 (spec R4) the absent key means
 * `true`, so this project parks by default.
 */
async function withDefaultParkProject<T>(fn: (cwd: string) => Promise<T>): Promise<T> {
	return withTempDir(async (cwd) => {
		const todosDir = path.join(cwd, "todos");
		await mkdir(todosDir, { recursive: true });
		await writeFile(
			path.join(todosDir, "aaaaaaaa.md"),
			`${JSON.stringify({ id: "aaaaaaaa", title: "finish", status: "open" })}\n`,
		);
		await mkdir(path.join(cwd, ".pi"), { recursive: true });
		await writeFile(gateConfigPath(cwd), JSON.stringify({ version: 1, block: { openTodos: true } }));
		return await withEnv({ PI_TODO_PATH: todosDir }, () => fn(cwd));
	});
}

/** Fire `agent_before_settle` the way pi composes it: every handler in
 *  registration order, each seeing the previous handlers' entries, `continue`
 *  last-defined. The plain `host.fire` returns only the last handler's result,
 *  which loses the gate verdict when the delegation gate also acts. */
async function fireBoundaryChained(
	host: Awaited<ReturnType<typeof startHost>>,
	event: Record<string, unknown>,
): Promise<{ entries: unknown[]; continue: boolean }> {
	const handlers = host.handlers.get("agent_before_settle") ?? [];
	let entries: unknown[] = Array.isArray(event.entries) ? [...(event.entries as unknown[])] : [];
	let shouldContinue = Boolean(event.continue);
	for (const handler of handlers) {
		const res = (await handler({ ...event, entries, continue: shouldContinue }, host.ctx)) as
			| { entries?: unknown[]; continue?: boolean }
			| undefined;
		if (res?.entries !== undefined) entries = res.entries;
		if (res?.continue !== undefined) shouldContinue = res.continue;
	}
	return { entries, continue: shouldContinue };
}

test("R4 default: no explicit block.waitForSubagents means true — a live run parks, spends no attempt, and wakes on the last run-settled", async () => {
	await withDefaultParkProject(async (cwd) => {
		assert.equal(
			readGateConfig(cwd).config.block.waitForSubagents,
			true,
			"an absent block.waitForSubagents key falls back to the R4 default true",
		);
		const host = await startHost({ cwd });
		await host.fire("session_start", {});
		emitOrchestration(host, ORCHESTRATION_EVENTS.runStarted, { runId: "run-default-1", status: "running", at: 1 });

		const result = (await host.fire("agent_before_settle", boundaryEvent())) as BoundaryProposal;
		const verdict = gateVerdictOf(result);
		assert.equal(result.continue, undefined, "a default park returns no continuation");
		assert.equal(verdict.decision, "report");
		assert.equal(verdict.parked, true);
		assert.deepEqual(verdict.liveRuns, ["run-default-1"]);
		assert.equal(verdict.attempts, 0, "parking spends no gate attempt");
		assert.equal(host.messages.length, 0, "parking sends nothing");

		// The delegation settle budget is untouched by the park either.
		await host.runCommand("delegation", "--json");
		const statusMessage = host.messages.at(-1);
		const snapshot = JSON.parse(String(statusMessage?.message.content ?? "{}")) as {
			state?: { settleBlocksThisTurn?: number };
		};
		assert.equal(snapshot.state?.settleBlocksThisTurn, 0, "parking spends no settleAttemptCap attempt");

		emitOrchestration(host, ORCHESTRATION_EVENTS.runSettled, {
			runId: "run-default-1",
			status: "completed",
			finishedAt: 2,
		});
		assert.equal(host.messages.length, 2, "the last live run settling wakes the parked parent");
		const wake = host.messages.at(-1)!;
		assert.equal(wake.message.customType, "orchestrator-resume");
		assert.equal(wake.options?.triggerTurn, true);
		assert.equal(wake.options?.deliverAs, "followUp");
		assert.match(String(wake.message.content), /run-default-1/);

		emitOrchestration(host, ORCHESTRATION_EVENTS.runSettled, {
			runId: "run-default-1",
			status: "completed",
			finishedAt: 3,
		});
		assert.equal(host.messages.length, 2, "the wake fires exactly once");
	});
});

test("R4 explicit false: waitForSubagents: false keeps the old blocking behavior with run-ID guidance and never wakes", async () => {
	await withTempDir(async (cwd) => {
		const todosDir = path.join(cwd, "todos");
		await mkdir(todosDir, { recursive: true });
		await writeFile(
			path.join(todosDir, "aaaaaaaa.md"),
			`${JSON.stringify({ id: "aaaaaaaa", title: "finish", status: "open" })}\n`,
		);
		await mkdir(path.join(cwd, ".pi"), { recursive: true });
		await writeFile(
			gateConfigPath(cwd),
			JSON.stringify({ version: 1, block: { openTodos: true, waitForSubagents: false } }),
		);
		await withEnv({ PI_TODO_PATH: todosDir, PI_ORCHESTRATOR_DELEGATION: "enforce" }, async () => {
			const host = await startHost({ cwd });
			await host.fire("session_start", {});
			emitOrchestration(host, ORCHESTRATION_EVENTS.runStarted, { runId: "run-exp-false-1", status: "running", at: 1 });

			const result = await fireBoundaryChained(host, boundaryEvent());
			assert.equal(result.continue, true, "explicit false blocks the settlement as before");
			const verdict = gateVerdictOf(result);
			assert.equal(verdict.parked, false);
			assert.equal(verdict.decision, "continue");
			assert.equal(verdict.attempts, 1, "the block spends a gate attempt");
			assert.deepEqual(verdict.liveRuns, [], "a blocking verdict reports no parked live set");
			const gateMsg = result.entries.find(
				(entry) => (entry as { customType?: string }).customType === DELEGATION_GATE_MESSAGE_TYPE,
			) as { content?: string } | undefined;
			assert.ok(gateMsg, "the delegation settle gate emits its continuation guidance");
			assert.match(gateMsg.content ?? "", /run-exp-false-1/);
			assert.match(gateMsg.content ?? "", /subagent_wait|subagent_status/);

			emitOrchestration(host, ORCHESTRATION_EVENTS.runSettled, {
				runId: "run-exp-false-1",
				status: "completed",
				finishedAt: 2,
			});
			assert.equal(
				host.messages.some((message) => message.message.customType === "orchestrator-resume"),
				false,
				"nothing ever parked, so the settling run never wakes the parent",
			);
		});
	});
});

test("R4 default + warn mode: a live run only notifies, never parks or wakes", async () => {
	await withTempDir(async (cwd) => {
		await mkdir(path.join(cwd, ".pi"), { recursive: true });
		// No block keys at all: the gate itself has no blocking condition, so only
		// the delegation live-run branch acts — and in warn mode it notifies.
		await writeFile(gateConfigPath(cwd), JSON.stringify({ version: 1 }));
		await withEnv({ [DELEGATION_ENV]: "warn" }, async () => {
			const host = await startHost({ cwd });
			await host.fire("session_start", {});
			emitOrchestration(host, ORCHESTRATION_EVENTS.runStarted, { runId: "run-warn-1", status: "running", at: 1 });

			const result = (await host.fire("agent_before_settle", boundaryEvent())) as BoundaryProposal;
			assert.equal(result.continue, undefined, "warn mode never blocks");
			const verdict = gateVerdictOf(result);
			assert.equal(verdict.parked, false);
			assert.ok(
				host.notifications.some((note) => note.type === "warning" && /run-warn-1/.test(note.message)),
				"warn mode notifies about the live run instead of parking",
			);

			emitOrchestration(host, ORCHESTRATION_EVENTS.runSettled, {
				runId: "run-warn-1",
				status: "completed",
				finishedAt: 2,
			});
			assert.equal(host.messages.length, 0, "no wake: warn mode never parked");
		});
	});
});

test("R4 default + !direct: a live run only notifies, never parks or wakes", async () => {
	await withTempDir(async (cwd) => {
		await mkdir(path.join(cwd, ".pi"), { recursive: true });
		await writeFile(gateConfigPath(cwd), JSON.stringify({ version: 1 }));
		const host = await startHost({ cwd });
		await host.fire("session_start", {});
		await host.fire("before_agent_start", { prompt: "!direct settle with a live worker" });
		emitOrchestration(host, ORCHESTRATION_EVENTS.runStarted, { runId: "run-direct-1", status: "running", at: 1 });

		const result = (await host.fire("agent_before_settle", boundaryEvent())) as BoundaryProposal;
		assert.equal(result.continue, undefined, "!direct never blocks");
		const verdict = gateVerdictOf(result);
		assert.equal(verdict.parked, false);
		assert.ok(
			host.notifications.some((note) => note.type === "warning" && /run-direct-1/.test(note.message)),
			"!direct notifies about the live run instead of parking",
		);

		const messagesBeforeSettle = host.messages.length;
		emitOrchestration(host, ORCHESTRATION_EVENTS.runSettled, {
			runId: "run-direct-1",
			status: "completed",
			finishedAt: 2,
		});
		assert.equal(host.messages.length, messagesBeforeSettle, "no wake: !direct never parked; earlier mode deltas are unrelated");
	});
});

test("R4 default: an aborted (non-completed) settlement never parks, blocks, or wakes", async () => {
	await withDefaultParkProject(async (cwd) => {
		const host = await startHost({ cwd });
		await host.fire("session_start", {});
		emitOrchestration(host, ORCHESTRATION_EVENTS.runStarted, { runId: "run-aborted-1", status: "running", at: 1 });

		const result = (await host.fire("agent_before_settle", boundaryEvent([], { outcome: "aborted" }))) as BoundaryProposal;
		assert.equal(result.continue, undefined, "an aborted settlement is never continued");
		const verdict = gateVerdictOf(result);
		assert.equal(verdict.parked, false, "a non-completed outcome never parks");
		assert.equal(verdict.decision, "report");
		assert.equal(host.notifications.length, 0, "the delegation settle gate stays silent on a non-completed outcome");

		emitOrchestration(host, ORCHESTRATION_EVENTS.runSettled, {
			runId: "run-aborted-1",
			status: "completed",
			finishedAt: 2,
		});
		assert.equal(host.messages.length, 0, "a settlement that never parked never wakes");
	});
});

test("scanEditVerification recovers path from details.calls[].args for oversized codemode write/edit", () => {
	// 1. Complete JSON in details.calls[].args, matched by id (out of order) and by index (when id is absent).
	const branch = [
		assistantCall("cm-big-1", "codemode", { code: "..." }),
		{
			type: "message",
			id: "result-cm-big-1",
			message: {
				role: "toolResult",
				toolCallId: "cm-big-1",
				toolName: "codemode",
				content: [{ type: "text", text: "ok" }],
				nestedCalls: {
					calls: [
						{ id: "c2", name: "write", argumentsBytes: 4096, status: "ok" },
						{ name: "edit", argumentsBytes: 2048, status: "ok" },
						{ id: "c3", name: "write", arguments: {}, argumentsBytes: 5120, status: "ok" },
					],
					complete: true,
				},
				details: {
					calls: [
						{ id: "c1", tool: "read", args: JSON.stringify({ path: "/ignored/read.ts" }) },
						{ tool: "edit", args: '{"path":"/repo/src/by-index.ts","oldText":"a","newText":"b' },
						{ id: "c2", tool: "write", args: JSON.stringify({ path: "/repo/src/by-id.ts", content: "x" }) },
						{ id: "c3", tool: "write", args: '{"content":"hello \\"world\\"","path":"/repo/src/escaped\\"quote\\\\.ts","extra":"trunc' },
					],
				},
				isError: false,
			},
		},
	];
	const state = scanEditVerification(branch, { verificationCommand: "node --test" });
	assert.deepEqual(state.editedFiles, [
		'/repo/src/by-id.ts',
		'/repo/src/by-index.ts',
		'/repo/src/escaped"quote\\.ts',
	]);
	assert.equal(state.editResults, 3);
	assert.equal(state.editsThisRun, 3);
});

test("hasEditsInWorkspace handles inside, outside, sibling prefix, relative, and unknown paths", () => {
	assert.equal(hasEditsInWorkspace([], "/repo"), false);
	assert.equal(hasEditsInWorkspace(["/repo/src/a.ts"], "/repo"), true);
	assert.equal(hasEditsInWorkspace(["/repo"], "/repo"), true);
	assert.equal(hasEditsInWorkspace(["/other/a.ts", "/repo/src/a.ts"], "/repo"), true);
	assert.equal(hasEditsInWorkspace(["/repo-other/a.ts"], "/repo"), false);
	assert.equal(hasEditsInWorkspace(["/repo-other"], "/repo"), false);
	assert.equal(hasEditsInWorkspace(["/other/a.ts", "/tmp/b.ts"], "/repo"), false);
	assert.equal(hasEditsInWorkspace(["src/a.ts"], "/repo"), true);
	assert.equal(hasEditsInWorkspace(["(unknown file)"], "/repo"), true);
});

test("hasEditsInWorkspace canonicalizes symlinks on workspaceRoot and edited file paths", async () => {
	await withTempDir(async (dir) => {
		const realWorkspace = path.join(dir, "real-workspace");
		const linkedWorkspace = path.join(dir, "link-workspace");
		const outsideDir = path.join(dir, "outside");
		await mkdir(path.join(realWorkspace, "src"), { recursive: true });
		await mkdir(outsideDir, { recursive: true });
		await symlink(realWorkspace, linkedWorkspace);
		const existingFile = path.join(realWorkspace, "src", "a.ts");
		const outsideFile = path.join(outsideDir, "b.ts");
		await writeFile(existingFile, "export const a = 1;\n");
		await writeFile(outsideFile, "export const b = 2;\n");

		// File accessed via symlinked workspace prefix is recognized inside real workspace
		assert.equal(hasEditsInWorkspace([path.join(linkedWorkspace, "src", "a.ts")], realWorkspace), true);
		// Real file path is recognized when workspaceRoot is the symlink
		assert.equal(hasEditsInWorkspace([existingFile], linkedWorkspace), true);
		// Nonexistent file under symlinked parent is still recognized via nearest existing ancestor
		assert.equal(hasEditsInWorkspace([path.join(linkedWorkspace, "src", "new-dir", "c.ts")], realWorkspace), true);
		// Outside file remains false even with symlinked workspaceRoot
		assert.equal(hasEditsInWorkspace([outsideFile], linkedWorkspace), false);
	});
});

test("scanEditVerification requires matching tool name on positional details.calls fallback and strict id match when id is present", () => {
	const branch = [
		{
			type: "message",
			message: {
				role: "toolResult",
				toolCallId: "cm-misaligned",
				toolName: "codemode",
				content: [{ type: "text", text: "ok" }],
				nestedCalls: {
					calls: [
						// No id, index 0 is edit, but details.calls[0] is read -> must NOT attach read's path
						{ name: "edit", argumentsBytes: 2048, status: "ok" },
						// Has id "missing-id", must NOT fall back to details.calls[1] by index
						{ id: "missing-id", name: "write", argumentsBytes: 2048, status: "ok" },
					],
					complete: true,
				},
				details: {
					calls: [
						{ tool: "read", args: JSON.stringify({ path: "/repo/src/secret.ts" }) },
						{ id: "other-id", tool: "write", args: JSON.stringify({ path: "/repo/src/other.ts" }) },
					],
				},
				isError: false,
			},
		},
	];
	const state = scanEditVerification(branch, { verificationCommand: "node --test" });
	assert.deepEqual(state.editedFiles, ["(unknown file)"]);
	assert.equal(state.editResults, 2);
});

test("cross-repo edits skip ctx.cwd verification command in settlement, while in-workspace edits run it", async () => {
	await withTempDir(async (dir) => {
		const workspace = path.join(dir, "workspace");
		const otherRepo = path.join(dir, "workspace-other");
		await mkdir(path.join(workspace, ".pi"), { recursive: true });
		await mkdir(otherRepo, { recursive: true });
		await writeFile(
			gateConfigPath(workspace),
			JSON.stringify({
				version: 1,
				attemptCap: 3,
				verification: { command: "node --test" },
			}),
		);

		let execCalls = 0;
		const outsideBranch = [
			assistantCall("w1", "write", { path: path.join(otherRepo, "external.ts"), content: "export const x = 1;" }),
			toolResult("w1", "write"),
		];
		const outsideHost = await startHost({
			cwd: workspace,
			branch: outsideBranch,
			exec: async () => {
				execCalls += 1;
				return { code: 0, stdout: "pass 1", stderr: "", killed: false, truncated: false };
			},
		});
		await outsideHost.fire("session_start", {});
		const outsideResult = (await outsideHost.fire("agent_before_settle", boundaryEvent())) as BoundaryProposal;
		const outsideVerdict = gateVerdictOf(outsideResult);
		assert.equal(execCalls, 0, "verification command must NOT run when all edits are outside workspace");
		assert.equal(outsideVerdict.verification, null);
		assert.equal(outsideVerdict.decision, "report", "cross-repo edits must not block settlement on workspace verification");
		assert.equal(
			outsideResult.entries?.some((entry) => entry.customType === "orchestrator-gate-report"),
			false,
			"must not emit a false Verification passed report for the wrong repo",
		);

		// In-workspace edit still runs verification normally.
		const insideBranch = [
			assistantCall("w2", "write", { path: path.join(workspace, "local.ts"), content: "export const y = 2;" }),
			toolResult("w2", "write"),
		];
		const insideHost = await startHost({
			cwd: workspace,
			branch: insideBranch,
			exec: async () => {
				execCalls += 1;
				return { code: 0, stdout: "pass 1", stderr: "", killed: false, truncated: false };
			},
		});
		await insideHost.fire("session_start", {});
		const insideResult = (await insideHost.fire("agent_before_settle", boundaryEvent())) as BoundaryProposal;
		const insideVerdict = gateVerdictOf(insideResult);
		assert.equal(execCalls, 1, "verification command must run when an edit is inside workspace");
		assert.equal(insideVerdict.verification?.status, "passed");
	});
});

// --- Wave 3 R5: veto-first strict readiness report -------------------------

const STRICT_POLICY_VERSION = "policy-v1";
const STRICT_CHANGE_KEY = "change-key";

function strictSha256(value: string | Buffer): string {
	return createHash("sha256").update(value).digest("hex");
}

function strictCanonicalJson(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(strictCanonicalJson).join(",")}]`;
	if (value && typeof value === "object") {
		const record = value as Record<string, unknown>;
		const fields = Object.keys(record)
			.filter((key) => record[key] !== undefined)
			.sort()
			.map((key) => `${JSON.stringify(key)}:${strictCanonicalJson(record[key])}`);
		return `{${fields.join(",")}}`;
	}
	return JSON.stringify(value);
}

function strictCandidate(variant = "primary"): CandidateSnapshot {
	const content = Buffer.from(`export const strictReadiness = "${variant}";\n`, "utf8");
	const record = {
		layer: "worktree" as const,
		path: "src/strict.ts",
		kind: "file" as const,
		mode: "100644" as const,
		data: content.toString("base64"),
		sha256: strictSha256(content),
		untracked: true as const,
	};
	const body = {
		version: 1 as const,
		base: "b".repeat(40),
		head: "c".repeat(40),
		policyDigest: "policy-digest-v1",
		index: [],
		worktree: [record],
	};
	return { ...body, id: strictSha256(strictCanonicalJson(body)) };
}

function strictFinding(overrides: Partial<ReviewFindingRecord> = {}): ReviewFindingRecord {
	return {
		id: "P2-1",
		changeKey: STRICT_CHANGE_KEY,
		severity: "P2",
		summary: "blocking defect",
		evidence: "original evidence",
		revision: "rev-0",
		disposition: "open",
		firstSeenAt: 1,
		updatedAt: 1,
		...overrides,
	};
}

function strictClosure(
	candidate: CandidateSnapshot,
	findings: unknown[] = [],
	options: { existing?: ReviewFindingRecord[] } = {},
): { closure: StrictReviewFindingsResult; reviewer: Extract<ReturnType<ReturnType<typeof createStrictClosureController>["pinReviewer"]>, { ok: true }>["provenance"] } {
	const controller = createStrictClosureController({
		changeKey: STRICT_CHANGE_KEY,
		candidateId: candidate.id,
		...(options.existing ? { findings: options.existing } : {}),
	});
	const pin = controller.pinReviewer({
		runId: "review-1",
		role: "reviewer",
		reviewer: "fixture/reviewer",
		policyDigest: candidate.policyDigest,
	});
	if (!pin.ok) throw new Error(pin.error);
	const closure = controller.settleReview({
		runId: "review-1",
		status: "completed",
		report: { status: "ok", findings },
		reportComplete: true,
		revision: "rev-1",
	});
	return { closure, reviewer: pin.provenance };
}

function strictUserDeferredClosure(
	candidate: CandidateSnapshot,
): { closure: StrictReviewFindingsResult; reviewer: Extract<ReturnType<ReturnType<typeof createStrictClosureController>["pinReviewer"]>, { ok: true }>["provenance"] } {
	const existing = strictFinding({ id: "P2-1", severity: "P2", summary: "risk accepted by user" });
	const controller = createStrictClosureController({
		changeKey: STRICT_CHANGE_KEY,
		candidateId: candidate.id,
		findings: [existing],
	});
	const pin = controller.pinReviewer({
		runId: "review-1",
		role: "reviewer",
		reviewer: "fixture/reviewer",
		policyDigest: candidate.policyDigest,
	});
	if (!pin.ok) throw new Error(pin.error);
	controller.settleReview({
		runId: "review-1",
		status: "completed",
		report: { status: "ok", findings: [] },
		reportComplete: true,
		revision: "rev-1",
	});
	controller.acceptUserOverride({
		reason: "--accept-findings P2-1 -- accepted residual risk",
		findingIds: ["P2-1"],
		now: 5,
	});
	const closure = controller.getLastSettlement();
	if (!closure) throw new Error("missing closure");
	return { closure, reviewer: pin.provenance };
}

function strictEvidence(
	candidate: CandidateSnapshot,
	options: {
		commands?: Array<Record<string, unknown>>;
		verdicts?: Array<Record<string, unknown>>;
		policyVersion?: string;
	} = {},
): EvidenceArtifact {
	const commands = options.commands ?? [
		{
			id: "focused",
			executable: "node",
			args: ["--test", "focused.test.ts"],
			cwd: ".",
			timeoutMs: 10_000,
			maxOutputBytes: 64_000,
			expectedTests: "2",
			successPattern: null,
		},
	];
	const verdicts = options.verdicts ?? [
		{
			candidateId: candidate.id,
			subject: "focused tests",
			commandId: "focused",
			status: "passed",
			exitCode: 0,
			outputDigest: "d".repeat(64),
			summary: "2 tests passed",
		},
	];
	return createEvidenceArtifact({
		snapshot: candidate,
		commands: commands as never,
		versions: {
			node: "v24.22.2",
			platform: "linux",
			arch: "x64",
			toolVersion: "wave3",
			policyVersion: options.policyVersion ?? STRICT_POLICY_VERSION,
		},
		environmentDigest: "e".repeat(64),
		loadObservations: [],
		verdicts: verdicts as never,
	});
}

function strictAttestation(
	candidate: CandidateSnapshot,
	overrides: Record<string, unknown> = {},
): StrictVerificationAttestation {
	const base = {
		version: 1 as const,
		kind: "strict-verification-attestation" as const,
		verifier: "strict-verifier" as const,
		verifierVersion: 1 as const,
		check: "focused",
		candidateId: candidate.id,
		candidateBase: candidate.base,
		candidateHead: candidate.head,
		policyDigest: candidate.policyDigest,
		configDigest: "1".repeat(64),
		commandDigest: "2".repeat(64),
		envDigest: STRICT_ENV_DIGEST,
		status: "passed" as const,
		reason: "ok" as const,
		evidence: null,
		executed: true,
		exitCode: 0,
		timedOut: false,
		truncated: false,
		durationMs: 25,
		expectedTests: 2,
		observedTests: 2,
		outputDigest: "3".repeat(64),
		outputExcerpt: "2 tests passed",
		isolation: {
			available: true as const,
			mechanism: "bwrap" as const,
			hostWorkspaceAccess: "none" as const,
			hostStoreAccess: "none" as const,
			network: "unshared" as const,
		},
		...overrides,
	};
	const signed = { ...base, resultDigest: strictAttestationDigest(base as never) };
	if (typeof overrides.resultDigest === "string") signed.resultDigest = overrides.resultDigest;
	return signed as StrictVerificationAttestation;
}

function strictProgress(
	candidate: CandidateSnapshot,
	options: {
		identity?: string | null;
		stop?: boolean;
		escalate?: boolean;
		openFinding?: boolean;
		unknownUsage?: boolean;
	} = {},
) {
	let now = 1000;
	const controller = createStrictProgressController({
		budget: {
			authorizedBy: "user",
			authorizationId: "auth-1",
			softTargetTokens: 10_000,
			timeBudgetMs: 60_000,
			workerBudget: 4,
			stallBudgetMs: 100,
		},
		now: () => now,
		plannedWork: [{ id: "remaining", label: "remaining work" }],
	});
	const identity = options.identity === undefined ? candidate.id : options.identity;
	if (identity) controller.pinCandidate({ identity, baseRevision: candidate.base, policyVersion: STRICT_POLICY_VERSION });
	if (options.openFinding) {
		controller.recordFinding({
			id: "P2-PROGRESS",
			severity: "P2",
			event: "opened",
			summary: "open progress finding",
			evidence: "progress evidence",
			revision: "rev-1",
		});
	}
	if (options.escalate) {
		now += 200;
		controller.detectStall();
	} else if (options.stop) {
		controller.stop({ reason: "usage-unknown", detail: "synthetic stop", unrunWork: [{ id: "remaining", label: "remaining work" }] });
	} else {
		const reservation = controller.reserve({ workId: "w1", label: "work", tokens: 100, timeMs: 1000, workers: 1 });
		if (reservation.ok) {
			controller.commit(
				reservation.reservation.id,
				options.unknownUsage
					? {
						input: "unknown",
						output: "unknown",
						cacheRead: "unknown",
						cacheWrite: "unknown",
						totalTokens: "unknown",
						cost: "unknown",
						turns: "unknown",
						workers: "unknown",
						incomplete: true,
						unknownReasons: ["usage-incomplete"],
					}
					: {
						input: 10,
						output: 5,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 15,
						cost: 0.01,
						turns: 1,
						workers: 1,
						incomplete: false,
					},
			);
		}
	}
	return controller.progress();
}

function strictReplay(candidate: CandidateSnapshot, overrides: Record<string, unknown> = {}) {
	return {
		status: "ok" as const,
		candidateId: candidate.id,
		reproducedIdentity: true as const,
		verification: {
			commands: [
				{
					id: "focused",
					status: "passed" as const,
					exitCode: 0,
					outputDigest: "d".repeat(64),
					matched: true,
				},
			],
			mismatches: [],
			matched: true,
		},
		...overrides,
	};
}

function strictInput(candidate: CandidateSnapshot, overrides: Partial<StrictReadinessInput> = {}): StrictReadinessInput {
	const { closure, reviewer } = strictClosure(candidate);
	return {
		candidate,
		profile: { name: "strict", policyVersion: STRICT_POLICY_VERSION, policyDigest: candidate.policyDigest },
		acceptance: { candidateId: candidate.id, status: "passed", summary: "acceptance passed" },
		safety: { candidateId: candidate.id, status: "passed", summary: "safety and policy ceilings passed" },
		reviewer,
		closure,
		evidence: strictEvidence(candidate),
		attestations: [strictAttestation(candidate)],
		replay: strictReplay(candidate),
		progress: strictProgress(candidate),
		expectedChecks: ["focused"],
		expectedConfigDigest: "1".repeat(64),
		...overrides,
	};
}

function strictVetoCodes(report: StrictReadinessReport): string[] {
	return report.vetoes.map((veto) => veto.code);
}

function benchCell(arm: string, task: string, cost: number, model = "fast-model") {
	const identity = `fixture/${model}`;
	const totalTokens = 100;
	return {
		schemaVersion: 1,
		cell: { task, model, state: arm },
		arm,
		runner: "pi",
		category: "typo",
		wallMs: 1000,
		protocol: {
			version: 1,
			category: "typo",
			model,
			arm,
			runner: "pi",
			snapshot: { treeHash: "a".repeat(40), clean: true },
			promptSha256: "b".repeat(64),
			checkSha256: "c".repeat(64),
			hostLoad: null,
		},
		repoState: { head: "a".repeat(40), dirty: false },
		metrics: {
			toolCallCount: 1,
			longestToolMs: 1,
			tokens: totalTokens,
			freshTokens: 60,
			cachedTokens: 20,
			outputTokens: 20,
			cost,
			errors: 0,
			humanInterventions: 0,
			rework: 0,
			orchestration: { subagentSpawns: 0, subagentErrors: 0, delegationBlocks: 0 },
		},
		accounting: {
			version: 1,
			protocolModel: model,
			captureComplete: true,
			expectedWorkers: 0,
			missingWorkers: 0,
			workerCountMismatch: false,
			parent: {
				provider: "fixture",
				model,
				identity,
				identities: [identity],
				mixed: false,
				tokens: {
					totalTokens,
					freshTokens: 60,
					cachedTokens: 20,
					outputTokens: 20,
					cacheWriteTokens: 0,
					cost,
					known: true,
				},
				tokensKnown: true,
				toolCalls: 1,
				toolCallsByName: {},
				errors: 0,
			},
			workers: [],
			tokens: {
				parent: totalTokens,
				workers: 0,
				total: totalTokens,
				known: true,
				parentKnown: true,
				workersKnown: true,
				unknownReasons: [],
			},
			toolCalls: { parent: 1, workers: 0, total: 1, known: true },
			errors: { parent: 0, workers: 0, total: 0, known: true },
		},
		check: { passed: true },
		overallPassed: true,
	};
}

test("wave3 R5: passing strict readiness report is ordered, candidate-bound, P3-visible, and distinct from release/promotion", () => {
	const candidate = strictCandidate();
	const artifact = strictEvidence(candidate);
	const { closure, reviewer } = strictClosure(candidate, [
		{
			id: "P3-1",
			severity: "P3",
			summary: "minor cleanup remains",
			evidence: "src/strict.ts line 1",
			revision: "rev-1",
			disposition: "open",
		},
	]);
	const report = evaluateStrictReadiness(strictInput(candidate, { evidence: artifact, closure, reviewer }));

	assert.equal(report.ready, true);
	assert.equal(report.status, "ready");
	assert.equal(report.vetoed, false);
	assert.deepEqual(report.vetoes, []);
	assert.deepEqual(report.gates.map((gate) => gate.id), ["correctness", "safety", "review", "verification", "efficiency"]);
	assert.deepEqual(report.gates.map((gate) => gate.order), [1, 2, 3, 4, 5]);
	assert.ok(report.gates.every((gate) => gate.passed));
	assert.equal(report.gates[4]?.id, "efficiency");
	assert.equal(report.gates[4]?.advisory, true);

	assert.equal(report.candidate.id, candidate.id);
	assert.equal(report.candidate.base, candidate.base);
	assert.equal(report.candidate.head, candidate.head);
	assert.equal(report.candidate.policyDigest, candidate.policyDigest);
	assert.equal(report.profile.policyVersion, STRICT_POLICY_VERSION);
	assert.equal(report.profile.optInOnly, true);
	assert.equal(report.artifactDigest, artifact.digest);
	assert.equal(report.artifact.status, "ok");
	assert.equal(report.artifact.digest, artifact.digest);
	assert.equal(report.commands.length, 1);
	assert.equal(report.commands[0]?.id, "focused");
	assert.equal(report.commands[0]?.status, "passed");
	assert.equal(report.commands[0]?.exitCode, 0);
	assert.equal(report.commands[0]?.outputDigest, "d".repeat(64));
	assert.equal(report.attestations.length, 1);
	assert.equal(report.attestations[0]?.check, "focused");
	assert.equal(report.attestations[0]?.status, "passed");
	assert.equal(report.attestations[0]?.resultDigest, strictAttestation(candidate).resultDigest);
	assert.equal(report.coverage.files, 1);
	assert.equal(report.coverage.untrackedFiles, 1);
	assert.equal(report.coverage.commands, 1);
	assert.equal(report.coverage.checks, 1);

	assert.equal(report.unresolvedP3.length, 1);
	assert.equal(report.unresolvedP3[0]?.id, "P3-1");
	assert.equal(report.unresolvedP3[0]?.severity, "P3");
	assert.equal(report.unresolvedP3[0]?.evidence, "src/strict.ts line 1");
	assert.equal(report.unresolvedP3[0]?.revision, "rev-1");
	assert.equal(report.unresolvedP3[0]?.disposition, "open");

	assert.equal(report.scope.strictProfile, "opt-in-only");
	assert.equal(report.scope.readiness, "ready");
	assert.equal(report.scope.release.approved, false);
	assert.equal(report.scope.release.status, "not-approved");
	assert.equal(report.scope.promotion.granted, false);
	assert.equal(report.scope.promotion.status, "not-promoted");
	assert.equal(report.scope.promotion.defaultMode, "warn");
	assert.equal(report.scope.promotion.adaptiveGuidance, false);
	assert.equal((report as { efficiency?: { eligible?: boolean; rankingsIncluded?: boolean } }).efficiency?.eligible, true);
	assert.equal((report as { efficiency?: { rankingsIncluded?: boolean } }).efficiency?.rankingsIncluded, false);
	assert.ok(report.limitations.some((line) => /opt-in/i.test(line)));
	assert.ok(report.limitations.some((line) => /release approval|default promotion/i.test(line)));

	const rendered = formatStrictReadinessReport(report);
	assert.match(rendered, /Gate 1 correctness: PASSED/);
	assert.match(rendered, /Gate 5 efficiency:/);
	assert.ok(rendered.indexOf("Gate 4 verification: PASSED") < rendered.indexOf("Gate 5 efficiency:"));
	assert.match(rendered, /Release approval: not approved/);
	assert.match(rendered, /Default promotion: not granted/);
	assert.match(rendered, /P3-1/);
});

test("wave3 R5: any missing, unbound, stale, or unverified proof vetoes and omits efficiency", () => {
	const candidate = strictCandidate();
	const otherCandidate = strictCandidate("other");
	const passing = strictInput(candidate);

	const assertVetoed = (overrides: Partial<StrictReadinessInput>, expectedCode: string, expectedGate: string) => {
		const report = evaluateStrictReadiness(strictInput(candidate, overrides));
		assert.equal(report.ready, false, `expected veto for ${expectedCode}`);
		assert.equal(report.status, "not-ready");
		assert.equal(report.vetoed, true);
		assert.ok(strictVetoCodes(report).includes(expectedCode), `missing veto ${expectedCode}: ${strictVetoCodes(report).join(",")}`);
		const gate = report.gates.find((entry) => entry.id === expectedGate);
		assert.ok(gate, `missing gate ${expectedGate}`);
		assert.equal(gate.passed, false);
		assert.ok(gate.vetoes.some((veto) => veto.code === expectedCode));
		assert.equal("efficiency" in report, false);
		assert.equal(report.gates.some((entry) => entry.id === "efficiency"), false);
		assert.match(formatStrictReadinessReport(report), /NOT READY/);
		assert.doesNotMatch(formatStrictReadinessReport(report), /Gate 5 efficiency/);
		return report;
	};

	// Gate 1: correctness/acceptance + progress controls.
	assertVetoed({ acceptance: null }, "acceptance-missing", "correctness");
	assertVetoed({ acceptance: { candidateId: candidate.id, status: "failed", summary: "tests fail" } }, "acceptance-failed", "correctness");
	assertVetoed({ acceptance: { candidateId: otherCandidate.id, status: "passed" } }, "acceptance-unbound", "correctness");
	assertVetoed({ progress: null }, "progress-missing", "correctness");
	assertVetoed({ progress: strictProgress(candidate, { identity: otherCandidate.id }) }, "progress-unbound", "correctness");
	const stopped = assertVetoed({ progress: strictProgress(candidate, { stop: true }) }, "progress-stopped", "correctness");
	assert.equal(stopped.progress.stop?.reason, "usage-unknown");
	assert.equal(stopped.progress.stop?.countsAsPassingReview, false);
	assert.ok(stopped.progress.unrunWork.some((item) => item.id === "remaining"));
	assert.equal(stopped.progress.stop?.unrunWorkTruncated, false);
	assertVetoed({ progress: strictProgress(candidate, { escalate: true }) }, "progress-escalated", "correctness");
	assertVetoed({ progress: strictProgress(candidate, { openFinding: true }) }, "progress-open-finding", "review");

	// Gate 2: safety/security and policy ceilings.
	assertVetoed({ safety: null }, "safety-missing", "safety");
	assertVetoed({ safety: { candidateId: candidate.id, status: "unverified", summary: "unknown ceiling result" } }, "safety-unverified", "safety");
	assertVetoed({ safety: { candidateId: otherCandidate.id, status: "passed" } }, "safety-unbound", "safety");
	assertVetoed(
		{ profile: { name: "strict", policyVersion: STRICT_POLICY_VERSION, policyDigest: "other-policy-digest" } },
		"policy-digest-mismatch",
		"safety",
	);

	// Gate 3: mandatory independent review and exact-candidate closure.
	assertVetoed({ reviewer: null }, "independent-review-missing", "review");
	assertVetoed({ reviewer: { ...passing.reviewer!, candidateId: otherCandidate.id } }, "independent-review-unbound", "review");
	assertVetoed({ closure: null }, "closure-missing", "review");
	const openP2 = strictClosure(candidate, [
		{ id: "P2-OPEN", severity: "P2", summary: "open blocker", evidence: "ev", revision: "rev-1", disposition: "open" },
	]);
	const openP2Report = assertVetoed({ closure: openP2.closure, reviewer: openP2.reviewer }, "blocking-finding-open", "review");
	assert.ok(openP2Report.vetoes.some((veto) => veto.findingId === "P2-OPEN"));

	const fixed = strictClosure(
		candidate,
		[{ id: "P1-1", severity: "P1", summary: "fixed defect", evidence: "orig", revision: "rev-0", disposition: "fixed", supportingEvidence: "focused tests passed" }],
	);
	// A closure result claiming ready must still be checked field-by-field.
	const staleFixed = structuredClone(fixed.closure);
	const staleFinding = staleFixed.findings.find((finding) => finding.id === "P1-1");
	if (!staleFinding) throw new Error("missing fixed finding");
	staleFinding.candidateId = otherCandidate.id;
	assertVetoed({ closure: { ...staleFixed, accepted: true, ready: true, blocking: false, openBlocking: [] }, reviewer: fixed.reviewer }, "closure-stale", "review");

	const unboundFixed = structuredClone(fixed.closure);
	const unboundFinding = unboundFixed.findings.find((finding) => finding.id === "P1-1");
	if (!unboundFinding) throw new Error("missing fixed finding");
	delete unboundFinding.closureProvenance;
	assertVetoed({ closure: { ...unboundFixed, accepted: true, ready: true, blocking: false, openBlocking: [] }, reviewer: fixed.reviewer }, "closure-unbound", "review");

	const missingSupport = structuredClone(fixed.closure);
	const missingSupportFinding = missingSupport.findings.find((finding) => finding.id === "P1-1");
	if (!missingSupportFinding) throw new Error("missing fixed finding");
	delete missingSupportFinding.supportingEvidence;
	assertVetoed({ closure: { ...missingSupport, accepted: true, ready: true, blocking: false, openBlocking: [] }, reviewer: fixed.reviewer }, "closure-missing-evidence", "review");

	const untrustedDeferred = structuredClone(fixed.closure);
	const deferredFinding = untrustedDeferred.findings.find((finding) => finding.id === "P1-1");
	if (!deferredFinding) throw new Error("missing finding");
	deferredFinding.disposition = "deferred";
	delete deferredFinding.acceptanceProvenance;
	assertVetoed({ closure: { ...untrustedDeferred, ready: true, blocking: false, openBlocking: [] }, reviewer: fixed.reviewer }, "untrusted-user-override", "review");

	// Gate 1: controller runtime errors are never hidden behind a ready report.
	assertVetoed({ errors: ["evidence replay failed: EACCES"] }, "controller-errors", "correctness");

	// Gate 4: reproducible evidence artifact + controlled verifier attestations.
	assertVetoed({ evidence: null }, "evidence-missing", "verification");
	assertVetoed(
		{
			evidence: {
				status: "quarantined",
				candidateId: candidate.id,
				report: {
					schema: "wave3-r3-strict-quarantine/v1",
					candidateId: candidate.id,
					expectedDigest: "f".repeat(64),
					observedDigest: "0".repeat(64),
					declaredDigest: "f".repeat(64),
					reason: "corrupted",
					message: "artifact bytes are corrupted",
					repaired: false,
					originalPreserved: true,
				},
				reportPath: "/tmp/quarantine.json",
			},
		},
		"evidence-quarantined",
		"verification",
	);
	const artifact = strictEvidence(candidate);
	assertVetoed({ evidence: { ...artifact, digest: "0".repeat(64) } }, "evidence-invalid", "verification");
	const otherArtifact = strictEvidence(otherCandidate);
	assertVetoed({ evidence: { ...otherArtifact, schema: STRICT_EVIDENCE_ARTIFACT_SCHEMA } }, "evidence-unbound", "verification");
	const stalePolicyArtifact = strictEvidence(candidate, { policyVersion: "policy-v0" });
	assertVetoed({ evidence: stalePolicyArtifact }, "evidence-stale-policy", "verification");

	const failedVerdict = strictEvidence(candidate, {
		verdicts: [
			{
				candidateId: candidate.id,
				subject: "focused tests",
				commandId: "focused",
				status: "failed",
				exitCode: 1,
				outputDigest: "d".repeat(64),
				summary: "failed",
			},
		],
	});
	assertVetoed({ evidence: failedVerdict }, "command-unverified", "verification");

	const missingVerdict = strictEvidence(candidate, { verdicts: [] });
	assertVetoed({ evidence: missingVerdict }, "command-result-missing", "verification");

	assertVetoed({ attestations: null }, "attestation-missing", "verification");
	assertVetoed({ attestations: [] }, "attestation-missing", "verification");
	assertVetoed({ attestations: [strictAttestation(candidate, { resultDigest: "0".repeat(64) })] }, "attestation-invalid", "verification");
	assertVetoed(
		{
			attestations: [
				strictAttestation(candidate, {
					status: "unverified",
					reason: "timed-out",
					timedOut: true,
					exitCode: null,
				}),
			],
		},
		"attestation-unverified",
		"verification",
	);
	assertVetoed({ attestations: [strictAttestation(otherCandidate)] }, "attestation-unbound", "verification");
	assertVetoed({ attestations: [strictAttestation(candidate, { candidateBase: "f".repeat(40) })] }, "attestation-unbound", "verification");
	assertVetoed({ attestations: [strictAttestation(candidate, { envDigest: "f".repeat(64) })] }, "attestation-unverified", "verification");
	assertVetoed(
		{ expectedChecks: ["focused", "security"] },
		"attestation-missing",
		"verification",
	);

	// Gate 4: replay proof is mandatory; missing, failed, mismatched, or unbound replay vetoes.
	assertVetoed({ replay: null }, "replay-missing", "verification");
	assertVetoed({ replay: undefined }, "replay-missing", "verification");
	assertVetoed(
		{ replay: strictReplay(candidate, { status: "failed", reason: "replay-failed", message: "EACCES" }) },
		"replay-failed",
		"verification",
	);
	assertVetoed(
		{
			replay: strictReplay(candidate, {
				status: "mismatch",
				verification: { commands: [], mismatches: [{ commandId: "focused" }], matched: false },
			}),
		},
		"replay-mismatch",
		"verification",
	);
	assertVetoed({ replay: strictReplay(otherCandidate) }, "replay-unbound", "verification");
	assertVetoed(
		{ replay: strictReplay(candidate, { verification: { commands: [], mismatches: [], matched: false } }) },
		"replay-invalid",
		"verification",
	);
});

test("wave3 R5: explicit user override preserves P3 visibility and rejects forged deferred labels", () => {
	const candidate = strictCandidate();
	const { closure, reviewer } = strictUserDeferredClosure(candidate);
	const report = evaluateStrictReadiness(
		strictInput(candidate, {
			closure: {
				...closure,
				findings: [
					...closure.findings,
					strictFinding({
						id: "P3-1",
						severity: "P3",
						summary: "visible nit",
						evidence: "nit evidence",
						revision: "rev-1",
						disposition: "open",
					}),
				],
				openNonBlocking: [
					strictFinding({
						id: "P3-1",
						severity: "P3",
						summary: "visible nit",
						evidence: "nit evidence",
						revision: "rev-1",
						disposition: "open",
					}),
				],
			},
			reviewer,
		}),
	);
	assert.equal(report.ready, true, `unexpected vetoes: ${strictVetoCodes(report).join(",")}`);
	assert.equal(report.deferredFindings.length, 1);
	assert.equal(report.deferredFindings[0]?.id, "P2-1");
	assert.equal(report.deferredFindings[0]?.acceptedBy, "user");
	assert.equal(report.unresolvedP3.length, 1);
	assert.equal(report.unresolvedP3[0]?.id, "P3-1");
	assert.ok(report.limitations.some((line) => /P3/i.test(line)));
	assert.ok(report.limitations.some((line) => /deferred by explicit user acceptance/i.test(line)));
});

test("wave3 R5: efficiency rankings from BENCH-03 appear only after every absolute gate passes", () => {
	const candidate = strictCandidate();
	const cells = [
		benchCell("vanilla", "task-1", 0.01),
		benchCell("vanilla", "task-2", 0.03),
		benchCell("candidate", "task-1", 0.02),
		benchCell("candidate", "task-2", 0.04),
	];
	const passing = evaluateStrictReadiness(strictInput(candidate));
	const ranked = summarizeVerifiedCost(cells, passing);
	assert.equal(ranked.readiness.passed, true);
	assert.ok(ranked.ranking, "passing readiness must permit same-model efficiency ranking");
	assert.equal(ranked.ranking.performed, true);

	const openP2 = strictClosure(candidate, [
		{ id: "P2-EFF", severity: "P2", summary: "blocker", evidence: "ev", revision: "rev-1", disposition: "open" },
	]);
	const vetoed = evaluateStrictReadiness(strictInput(candidate, { closure: openP2.closure, reviewer: openP2.reviewer }));
	assert.equal(vetoed.ready, false);
	assert.equal("efficiency" in vetoed, false);
	const suppressed = summarizeVerifiedCost(cells, vetoed);
	assert.equal(suppressed.readiness.passed, false);
	assert.equal(suppressed.ranking, null, "speed/cost must not offset a veto");
	assert.ok(suppressed.rankingReasons.some((reason) => /readiness|veto/i.test(reason)));

	const missingReview = evaluateStrictReadiness(strictInput(candidate, { reviewer: null }));
	assert.equal(missingReview.ready, false);
	assert.equal(summarizeVerifiedCost(cells, missingReview).ranking, null);
});

test("wave3 R5: unknown progress usage vetoes and stays unknown, never zero or hidden", () => {
	const candidate = strictCandidate();
	const report = evaluateStrictReadiness(
		strictInput(candidate, { progress: strictProgress(candidate, { unknownUsage: true }) }),
	);
	assert.equal(report.ready, false);
	assert.ok(strictVetoCodes(report).includes("progress-usage-unknown"));
	assert.equal(report.progress.usage?.totalTokens, "unknown");
	assert.equal(report.progress.usage?.cost, "unknown");
	assert.ok(report.progress.unknownReasons.length > 0);
	assert.ok(report.limitations.some((line) => /unknown/i.test(line)));
	assert.equal("efficiency" in report, false);
});
